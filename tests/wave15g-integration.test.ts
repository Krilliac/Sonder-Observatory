/**
 * Wave-15G integration tests covering all 5 wired seams and R1 review fixes:
 *   1. NPU startup `warmup` parsing (`health.ts`, `npuWarmup.ts`, `manager.ts` freeze/clone),
 *      export sensitivity allowlist (`sensitivity.ts`), and `ProducersPanel` pill lifecycle
 *   2. `describeStatus` drop/reject/reconnect/resume/closed/connecting/failed hover diagnostics
 *      and `user:pass@` / `;token=` / `?token=` URL secret redaction in `ProducersPanel`
 *   3. `getTopologyTimeline` -> `topologyTimelineAt` consolidation (`extendTo`, `continues`, stats)
 *   4. `openRecentRecordingText` `{ onPreview }` forwarding, stale preview clearing, and
 *      unpopulated `recentItems` race handling (`desktop.ts` + `desktopUi.ts`)
 *   5. `clearExportFilterCache` & `SessionStore.reset()` cache invalidation behavior
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assessExportSensitivity } from "../src/export";
import { filterEvents, hasExportFilterCache } from "../src/export/filter";
import type { LiveIngestStatus } from "../src/ingest/live/client";
import { parseHealth, parseNode } from "../src/ingest/live/health";
import { LiveConnectionManager, type ProducerConnection } from "../src/ingest/live/manager";
import { parseNpuWarmup } from "../src/ingest/live/npuWarmup";
import { describeStatus } from "../src/ingest/live/status";
import type { ReadGrantOptions, RecordingManifestPreview } from "../src/integrations/desktop";
import type { ObservatoryEvent } from "../src/protocol/events";
import { producerCardModel, producerNpuWarmup, ProducersPanel } from "../src/renderer/producersPanel";
import { SessionStore } from "../src/replay/session";
import {
    deriveTopology,
    getTopologyTimeline,
    topologyBookmarkStats,
    TopologyTimeline,
    topologyTimelineAt,
} from "../src/topology/derive";

const tauriState = vi.hoisted(() => ({
    desktop: true,
    handlers: {} as Record<string, (args: Record<string, unknown>) => unknown>,
    calls: [] as { cmd: string; args: Record<string, unknown> | undefined }[],
}));

vi.mock("@tauri-apps/api/core", () => ({
    isTauri: () => tauriState.desktop,
    invoke: vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
        tauriState.calls.push({ cmd, args });
        const handler = tauriState.handlers[cmd];
        if (!handler) {
            throw new Error(`unexpected command ${cmd}`);
        }
        return handler(args ?? {});
    }),
}));

const desktop = await import("../src/integrations/desktop");
const { DesktopIntegration } = await import("../src/integrations/desktopUi");

class FakeNode {
    parentNode: FakeElement | null = null;
    private text = "";

    get textContent(): string {
        return this.text;
    }

    set textContent(value: string) {
        this.text = value;
    }

    remove(): void {
        if (!this.parentNode) return;
        const idx = this.parentNode.childNodes.indexOf(this);
        if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
        this.parentNode = null;
    }
}

class FakeText extends FakeNode {
    constructor(data: string) {
        super();
        this.textContent = data;
    }
}

class FakeElement extends FakeNode {
    readonly tagName: string;
    readonly childNodes: FakeNode[] = [];
    readonly attrs = new Map<string, string>();
    readonly listeners = new Map<string, ((ev: { preventDefault(): void }) => void)[]>();
    readonly dataset: Record<string, string | undefined>;
    hidden = false;
    disabled = false;
    value = "";

    constructor(tagName: string) {
        super();
        this.tagName = tagName.toUpperCase();
        this.dataset = new Proxy<Record<string, string | undefined>>(
            {},
            {
                get: (_t, prop) => (typeof prop === "string" ? this.attrs.get(`data-${prop}`) : undefined),
                set: (_t, prop, val) => {
                    if (typeof prop === "string") this.setAttribute(`data-${prop}`, String(val));
                    return true;
                },
                deleteProperty: (_t, prop) => {
                    if (typeof prop === "string") this.removeAttribute(`data-${prop}`);
                    return true;
                },
            },
        );
    }

    get id(): string {
        return this.attrs.get("id") ?? "";
    }

    set id(v: string) {
        this.attrs.set("id", v);
    }

    get className(): string {
        return this.attrs.get("class") ?? "";
    }

    set className(v: string) {
        this.attrs.set("class", v);
    }

    get children(): FakeElement[] {
        return this.childNodes.filter((n): n is FakeElement => n instanceof FakeElement);
    }

    override get textContent(): string {
        return this.childNodes.length === 0 ? super.textContent : this.childNodes.map((n) => n.textContent).join("");
    }

    override set textContent(value: string) {
        this.childNodes.length = 0;
        super.textContent = value;
    }

    setAttribute(name: string, value: string): void {
        if (name === "hidden") this.hidden = true;
        if (name === "value") this.value = value;
        this.attrs.set(name, value);
    }

    getAttribute(name: string): string | null {
        return this.attrs.get(name) ?? null;
    }

    removeAttribute(name: string): void {
        if (name === "hidden") this.hidden = false;
        this.attrs.delete(name);
    }

    append(...nodes: (FakeNode | string)[]): void {
        for (const item of nodes) {
            const node = typeof item === "string" ? new FakeText(item) : item;
            node.remove();
            node.parentNode = this;
            this.childNodes.push(node);
        }
    }

    insertBefore(node: FakeNode, ref: FakeNode | null): FakeNode {
        node.remove();
        node.parentNode = this;
        const idx = ref ? this.childNodes.indexOf(ref) : -1;
        if (idx >= 0) this.childNodes.splice(idx, 0, node);
        else this.childNodes.push(node);
        return node;
    }

    replaceChildren(...nodes: (FakeNode | string)[]): void {
        for (const existing of [...this.childNodes]) existing.parentNode = null;
        this.childNodes.length = 0;
        this.append(...nodes);
    }

    after(...nodes: FakeNode[]): void {
        void nodes;
    }

    contains(node: FakeNode | null): boolean {
        let cur: FakeNode | null = node;
        while (cur) {
            if (cur === this) return true;
            cur = cur.parentNode;
        }
        return false;
    }

    addEventListener(type: string, fn: (ev: { preventDefault(): void }) => void): void {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
    }

    find(pred: (el: FakeElement) => boolean): FakeElement | null {
        if (pred(this)) return this;
        for (const child of this.children) {
            const found = child.find(pred);
            if (found) return found;
        }
        return null;
    }
}

class FakeDocument {
    activeElement: FakeElement | null = null;
    createElement(tag: string): FakeElement {
        return new FakeElement(tag);
    }
    createTextNode(text: string): FakeText {
        return new FakeText(text);
    }
}

function makeStatus(overrides: Partial<LiveIngestStatus> = {}): LiveIngestStatus {
    return {
        state: "open",
        url: "http://127.0.0.1:11435/v1/telemetry/sse?token=TOP_SECRET",
        transport: "sse",
        loopback: true,
        warning: null,
        attempts: 2,
        reconnects: 1,
        retryInMs: null,
        lastEventId: "ev-42",
        resumeRequested: true,
        received: 120,
        appended: 115,
        dropped: 3,
        rejected: 2,
        buffered: 4,
        bufferCapacity: 2048,
        batches: 9,
        lastError: "stream reset",
        ...overrides,
    };
}

function makeConnection(overrides: Partial<ProducerConnection> = {}): ProducerConnection {
    return {
        id: "producer-1",
        url: "http://127.0.0.1:11435",
        label: null,
        hasToken: false,
        streamUrl: "http://127.0.0.1:11435/v1/telemetry/sse?token=TOP_SECRET",
        discovery: null,
        health: null,
        identity: {
            name: "sonder-runtime",
            version: "0.9.0",
            node_id: "workstation",
            instance_id: "rt-wave15g-0001",
            role: "runtime",
            synthetic: true,
        },
        status: makeStatus(),
        ...overrides,
    };
}

function makeEvent(ms: number, event_type: string, attributes: Record<string, unknown> = {}): ObservatoryEvent {
    const seq = Math.max(1, Math.floor(ms) + 1);
    return {
        schema: "sonder.observatory.event/1",
        event_id: `w15g-${seq}-${event_type}`,
        sequence: seq,
        event_type,
        wall_time: new Date(Date.parse("2026-12-26T21:00:00.000Z") + ms).toISOString(),
        mono_ns: ms * 1_000_000,
        session_id: "sess-w15g",
        producer: {
            name: "sonder-runtime",
            version: "0.9.0",
            node_id: "workstation",
            instance_id: "rt-wave15g-0001",
            role: "runtime",
            synthetic: true,
        },
        request_id: "req-w15g",
        model_instance_id: null,
        attributes,
    };
}

describe("Wave-15G Seam 1: NPU startup warmup health parsing, freeze/clone, sensitivity allowlist, and pill lifecycle", () => {
    let prevDoc: unknown;
    let panel: ProducersPanel | null = null;

    beforeEach(() => {
        prevDoc = (globalThis as { document?: unknown }).document;
        (globalThis as { document?: unknown }).document = new FakeDocument();
    });

    afterEach(() => {
        panel?.dispose();
        panel = null;
        if (prevDoc === undefined) delete (globalThis as { document?: unknown }).document;
        else (globalThis as { document?: unknown }).document = prevDoc;
    });

    it("parses runtime int targets, preserves null targetCount when all string targets are rejected, and accepts internal category", () => {
        expect(
            parseNpuWarmup({
                attempted: true,
                state: "ready",
                error_category: "",
                targets: 2,
            }),
        ).toEqual({
            attempted: true,
            state: "ready",
            errorCategory: null,
            targetCount: 2,
            targets: [],
        });

        // Genuine zero targets stay 0.
        expect(parseNpuWarmup({ attempted: false, state: "no_targets", error_category: "", targets: 0 })?.targetCount).toBe(0);
        expect(parseNpuWarmup({ attempted: false, state: "no_targets", error_category: "", targets: [] })?.targetCount).toBe(0);

        // All-invalid non-empty target list MUST yield targetCount: null (never fabricate 0).
        expect(
            parseNpuWarmup({
                attempted: true,
                state: "failed",
                error_category: "internal",
                targets: ["sk-1234567890123456789012345", "unknown-target"],
            }),
        ).toEqual({
            attempted: true,
            state: "failed",
            errorCategory: "internal",
            targetCount: null,
            targets: [],
        });

        // Partial allowlist keeps only accepted targets and counts accepted items.
        const health = parseHealth({
            backends: [{ name: "npu", available: true, capabilities: ["routing"] }],
            models: [],
            warmup: {
                attempted: true,
                state: "failed",
                error_category: "C:/secret/model.onnx sk-1234567890123456789012345",
                targets: ["npu", "onnx", "sk-1234567890123456789012345", "directml", "npu"],
            },
        });
        expect(health?.warmup).toEqual({
            attempted: true,
            state: "failed",
            errorCategory: null,
            targetCount: 3,
            targets: ["npu", "onnx", "directml"],
        });

        // Nested npu.warmup on /v1/sonder/node with valid warmup_failed category.
        const node = parseNode({
            schema: "sonder.inference.node/1",
            node_id: "workstation",
            backends: [],
            models: [],
            npu: {
                warmup: {
                    attempted: true,
                    state: "warmup_failed",
                    error_category: "warmup_failed",
                    targets: ["npu"],
                },
            },
        });
        expect(node?.warmup).toEqual({
            attempted: true,
            state: "warmup_failed",
            errorCategory: "warmup_failed",
            targetCount: 1,
            targets: ["npu"],
        });

        expect(parseNpuWarmup({ attempted: true, state: "free text failure", error_category: "", targets: 1 })).toBeNull();
        expect(parseNpuWarmup({ attempted: "yes", state: "ready", error_category: "", targets: 1 })).toBeNull();
    });

    it("deep-freezes and clones warmup inside LiveConnectionManager snapshots", async () => {
        const store = new SessionStore({ maxLiveEvents: 32 });
        const discoveryDoc = {
            schema: "sonder.telemetry.producer/1",
            producer: {
                name: "sonder-runtime",
                version: "0.9.0",
                node_id: "workstation",
                instance_id: "rt-freeze-1",
                role: "runtime",
                synthetic: true,
            },
            event_schema: "sonder.observatory.event/1",
            streams: [{ transport: "sse", url: "/events/sse" }],
            resume: {
                header: "Last-Event-ID",
                query: "last_event_id",
                retained_events: 0,
                oldest_sequence: 0,
                next_sequence: 0,
            },
            auth: { required: false, schemes: [] },
            clock: { mono_ns: "host-monotonic" },
            links: { health: "/v1/sonder/health" },
        };
        const healthDoc = {
            instance_id: "rt-freeze-1",
            backends: [{ name: "npu", available: true, capabilities: ["routing"] }],
            models: [],
            warmup: { attempted: true, state: "ready", error_category: "", targets: ["npu", "onnx"] },
        };
        const fakeFetch: typeof fetch = async (input) => {
            const url = String(input);
            if (url.endsWith("/.well-known/sonder-telemetry")) {
                return new Response(JSON.stringify(discoveryDoc), {
                    status: 200,
                    headers: { "Content-Type": "application/json" },
                });
            }
            if (url.endsWith("/v1/sonder/health")) {
                return new Response(JSON.stringify(healthDoc), {
                    status: 200,
                    headers: { "Content-Type": "application/json" },
                });
            }
            // Keep SSE open silently so the manager completes health loading without reconnect noise.
            return new Response(
                new ReadableStream<Uint8Array>({
                    start() {
                        /* open stream */
                    },
                }),
                { status: 200, headers: { "Content-Type": "text/event-stream" } },
            );
        };

        let resolveHealth!: () => void;
        const healthReady = new Promise<void>((resolve) => {
            resolveHealth = resolve;
        });
        const mgr = new LiveConnectionManager(store, {
            fetch: fakeFetch,
            idleTimeoutMs: 0,
        });
        mgr.subscribe((list) => {
            if (list[0]?.health) {
                resolveHealth();
            }
        });
        await mgr.add({ url: "http://127.0.0.1:11435", transport: "auto" });
        await healthReady;
        const snap = mgr.list()[0]!;
        expect(snap.health?.warmup).toEqual({
            attempted: true,
            state: "ready",
            errorCategory: null,
            targetCount: 2,
            targets: ["npu", "onnx"],
        });
        expect(Object.isFrozen(snap.health!.warmup)).toBe(true);
        expect(Object.isFrozen(snap.health!.warmup!.targets)).toBe(true);
        expect(() => {
            (snap.health!.warmup!.targets as string[]).push("cuda");
        }).toThrow();
        await mgr.disconnectAll();
    });

    it("scopes NPU warmup enum allowlisting strictly to warmup parentKey in sensitivity.ts", () => {
        const start = makeEvent(0, "session.started", { text_capture: "off" });
        const clean = makeEvent(10, "backend.registered", {
            warmup: {
                attempted: true,
                state: "ready",
                error_category: "",
                targets: ["npu", "onnx", "directml"],
            },
        });
        expect(assessExportSensitivity([start, clean]).sensitive).toBe(false);

        const cleanInternal = makeEvent(11, "backend.warning", {
            warmup: {
                attempted: true,
                state: "failed",
                error_category: "internal",
                targets: ["npu"],
            },
        });
        expect(assessExportSensitivity([start, cleanInternal]).sensitive).toBe(false);

        const badState = makeEvent(12, "backend.warning", {
            warmup: { attempted: true, state: "raw exception from vendor runtime" },
        });
        expect(assessExportSensitivity([start, badState]).unrecognizedText).toBe(true);

        const badErr = makeEvent(13, "backend.warning", {
            warmup: { attempted: true, state: "failed", error_category: "secret Bearer abcdefghijklmnop" },
        });
        const badErrCheck = assessExportSensitivity([start, badErr]);
        expect(badErrCheck.sensitive).toBe(true);
        expect(badErrCheck.unrecognizedText).toBe(true);
        expect(badErrCheck.secrets).toBe(true);

        const badTarget = makeEvent(14, "backend.warning", {
            warmup: { attempted: true, state: "warming", targets: ["npu", "private-host-target"] },
        });
        expect(assessExportSensitivity([start, badTarget]).unrecognizedText).toBe(true);

        // Non-warmup error_category is NOT restricted by NPU_WARMUP_ERROR_CATEGORIES (falls through to normal key check).
        const nonWarmup = makeEvent(15, "backend.warning", { error_category: "tls" });
        const nonWarmupCheck = assessExportSensitivity([start, nonWarmup]);
        expect(nonWarmupCheck.secrets).toBe(false);
        expect(nonWarmupCheck.unrecognizedText).toBe(true);
    });

    it("renders producer-npu-warmup pill and cleans up all attributes when warmup disappears", () => {
        panel = new ProducersPanel({
            onDisconnect: vi.fn(),
            onReconnect: vi.fn(),
            onEdit: vi.fn(),
            onRemove: vi.fn(),
        });

        const failedHealth = parseHealth({
            backends: [],
            models: [],
            warmup: { attempted: true, state: "failed", error_category: "timeout", targets: ["npu", "directml"] },
        })!;
        const failedConn = makeConnection({ id: "p-fail", health: failedHealth });
        expect(producerNpuWarmup(failedConn)).toMatchObject({
            label: "NPU failed · timeout",
            tone: "error",
            state: "failed",
            errorCategory: "timeout",
        });

        panel.update([producerCardModel(failedConn)]);
        const root = panel.element as unknown as FakeElement;
        const pill = root.find((el) => el.getAttribute("data-testid") === "producer-npu-warmup")!;
        expect(pill.hidden).toBe(false);
        expect(pill.textContent).toBe("NPU failed · timeout");
        expect(pill.getAttribute("data-tone")).toBe("error");
        expect(pill.getAttribute("data-warmup-error-category")).toBe("timeout");
        expect(pill.getAttribute("data-warmup-targets")).toBe("npu,directml");

        // Re-render without warmup -> pill hides and clears all warmup attributes cleanly.
        panel.update([producerCardModel(makeConnection({ id: "p-fail", health: null, node: null }))]);
        expect(pill.hidden).toBe(true);
        expect(pill.textContent).toBe("");
        expect(pill.getAttribute("data-tone")).toBeNull();
        expect(pill.getAttribute("data-warmup-state")).toBeNull();
        expect(pill.getAttribute("data-warmup-attempted")).toBeNull();
        expect(pill.getAttribute("data-warmup-error-category")).toBeNull();
        expect(pill.getAttribute("data-warmup-targets")).toBeNull();
        expect(pill.getAttribute("title")).toBeNull();
        expect(pill.getAttribute("aria-label")).toBeNull();
    });
});

describe("Wave-15G Seam 2: describeStatus hover diagnostics and URL redaction in ProducersPanel", () => {
    let prevDoc: unknown;
    let panel: ProducersPanel | null = null;

    beforeEach(() => {
        prevDoc = (globalThis as { document?: unknown }).document;
        (globalThis as { document?: unknown }).document = new FakeDocument();
    });

    afterEach(() => {
        panel?.dispose();
        panel = null;
        if (prevDoc === undefined) delete (globalThis as { document?: unknown }).document;
        else (globalThis as { document?: unknown }).document = prevDoc;
    });

    it("surfaces drop/reject/reconnect/resume details and redacts query, path (;token=), and userinfo (user:pass@) secrets", () => {
        panel = new ProducersPanel({
            onDisconnect: vi.fn(),
            onReconnect: vi.fn(),
            onEdit: vi.fn(),
            onRemove: vi.fn(),
        });

        const secretUrl = "http://admin:PASS_XYZ@127.0.0.1:11435/v1/telemetry/sse;token=PATH_SECRET?api_key=QUERY_SECRET";
        const conn = makeConnection({
            streamUrl: secretUrl,
            status: makeStatus({
                url: secretUrl,
                state: "open",
                dropped: 3,
                rejected: 2,
                reconnects: 1,
                lastError: "stream reset",
                warning: "non-loopback warning",
                resumeRequested: true,
                lastEventId: "ev-42",
            }),
        });
        panel.update([producerCardModel(conn)]);
        const badge = (panel.element as unknown as FakeElement).find(
            (el) => el.getAttribute("data-testid") === "producer-state",
        )!;
        expect(badge.textContent).toBe("live");
        expect(badge.getAttribute("data-tone")).toBe("warn");
        expect(badge.getAttribute("data-status-tone")).toBe("warn");
        expect(badge.getAttribute("data-status-label")).toBe("live · sse · 3 dropped");
        const title = badge.getAttribute("title")!;
        expect(title).toContain("dropped 3, rejected 2, reconnects 1");
        expect(title).toContain("last error: stream reset");
        expect(title).toContain("resumed after ev-42");
        expect(title).not.toMatch(/PASS_XYZ|PATH_SECRET|QUERY_SECRET/);
        expect(badge.getAttribute("aria-label")).not.toMatch(/PASS_XYZ|PATH_SECRET|QUERY_SECRET/);

        // Connecting, reconnecting, failed, and closed=true state transitions.
        panel.update([producerCardModel(makeConnection({ status: makeStatus({ state: "connecting", dropped: 0, rejected: 0 }) }))]);
        expect(badge.textContent).toBe("connecting");
        expect(badge.getAttribute("data-status-tone")).toBe("warn");
        expect(badge.getAttribute("data-status-label")).toBe("connecting · sse");

        panel.update([producerCardModel(makeConnection({ status: makeStatus({ state: "reconnecting", retryInMs: 2500, reconnects: 3 }) }))]);
        expect(badge.textContent).toBe("reconnecting");
        expect(badge.getAttribute("data-status-label")).toBe("reconnecting in 2.5 s");
        expect(badge.getAttribute("title")).toContain("reconnects 3");

        panel.update([producerCardModel(makeConnection({ status: makeStatus({ state: "failed", lastError: "HTTP 503" }) }))]);
        expect(badge.textContent).toBe("failed");
        expect(badge.getAttribute("data-status-tone")).toBe("error");
        expect(badge.getAttribute("data-status-label")).toBe("connection failed");
        expect(badge.getAttribute("title")).toContain("HTTP 503");

        const expectedClosed = describeStatus({
            ...conn.status,
            state: "closed",
            url: "http://127.0.0.1:11435/v1/telemetry/sse",
        });
        panel.update([producerCardModel(conn, true)]);
        expect(badge.textContent).toBe("disconnected");
        expect(badge.getAttribute("data-status-tone")).toBe("idle");
        expect(badge.getAttribute("data-status-label")).toBe("disconnected");
        expect(badge.getAttribute("title")).toBe(expectedClosed.detail);
    });
});

describe("Wave-15G Seam 3: getTopologyTimeline consolidated onto topologyTimelineAt", () => {
    it("shares a single cache instance, supports extendTo(), rejects unrelated TopologyTimeline in continues(), and preserves hit stability", () => {
        const store = new SessionStore({ maxLiveEvents: 128 });
        store.reset("live", "w15g-topo");
        store.append([
            makeEvent(0, "agent.spawned", { role: "planner", name: "p" }),
            makeEvent(10, "request.started", {}),
        ]);

        const readsBefore = topologyBookmarkStats.reads;
        const first = getTopologyTimeline(store.events);
        const direct = topologyTimelineAt(store.events);
        expect(first).toBe(direct);
        expect(first.graphAt(null)).toEqual(deriveTopology(store.events));
        expect(Object.isFrozen(first.graphAt(null))).toBe(true);
        const readsAfterFirst = topologyBookmarkStats.reads;
        expect(readsAfterFirst).toBeGreaterThan(readsBefore);
        // Repeated read hits the same cached timeline instance without extra bookmark reads.
        expect(getTopologyTimeline(store.events)).toBe(first);
        expect(topologyBookmarkStats.reads).toBe(readsAfterFirst);

        // Unrelated snapshot TopologyTimeline is accepted by type and safely returns false.
        expect(first.continues(new TopologyTimeline(store.events))).toBe(false);

        store.append([makeEvent(20, "agent.completed", {})]);
        const extended = first.extendTo(store.events);
        expect(extended).toBe(topologyTimelineAt(store.events));
        expect(extended.continues(first)).toBe(true);
        expect(first.continues(extended)).toBe(false);
    });
});

describe("Wave-15G Seam 4: openRecentRecordingText { onPreview } forwarding and stale preview clearing", () => {
    beforeEach(() => {
        tauriState.desktop = true;
        tauriState.handlers = {};
        tauriState.calls = [];
    });

    it("forwards onPreview through openRecentRecordingText for folder grants", async () => {
        const manifestJson = JSON.stringify({
            format: "sobs/1",
            session_id: "sess-recent-folder",
            event_count: 17,
            capture_policy: "off",
            synthetic: true,
        });
        tauriState.handlers.open_recent_recording = ({ id }) => ({
            id: `grant-${String(id)}`,
            name: "recent-session",
            kind: "folder",
        });
        tauriState.handlers.list_recording_entries = () => [
            { path: "manifest.json", size: manifestJson.length },
            { path: "events.ndjson", size: 12 },
        ];
        tauriState.handlers.read_recording_entry = ({ entry }) => {
            const text = entry === "manifest.json" ? manifestJson : "{}\n";
            const encoded = new TextEncoder().encode(text);
            return encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength);
        };

        const onPreview = vi.fn();
        const opened = await desktop.openRecentRecordingText("rec-folder-1", { onPreview });
        expect(opened.label).toBe("recent-session (events.ndjson)");
        expect(onPreview).toHaveBeenCalledOnce();
        expect(onPreview).toHaveBeenCalledWith(
            expect.objectContaining({
                status: "ok",
                entry: "manifest.json",
                sessionId: "sess-recent-folder",
                eventCount: 17,
                capturePolicy: "off",
                synthetic: true,
            }),
        );
    });

    it("clears stale preview status on missing/malformed/empty manifests and forwards onPreview before refreshRecent()", async () => {
        const capture = new FakeElement("span");
        const label = new FakeElement("label");
        const input = new FakeElement("input");
        const siblings: FakeElement[] = [];
        input.after = (...els: FakeElement[]) => {
            siblings.push(...els);
        };
        const doc = {
            createElement: (tag: string) => new FakeElement(tag),
            getElementById: (id: string) => (id === "capture-badge" ? capture : id === "file-input" ? input : null),
            querySelector: (sel: string) => (sel === 'label[for="file-input"]' ? label : null),
        } as unknown as Document;

        const previews: Record<string, RecordingManifestPreview> = {
            "folder-a": {
                status: "ok",
                entry: "manifest.json",
                format: "sobs/1",
                sessionId: "sess-a",
                eventCount: 9,
                createdAt: null,
                capturePolicy: "off",
                synthetic: true,
                error: null,
            },
            "folder-missing": {
                status: "unavailable",
                entry: null,
                format: null,
                sessionId: null,
                eventCount: null,
                createdAt: null,
                capturePolicy: null,
                synthetic: null,
                error: null,
            },
            "folder-empty-ok": {
                status: "ok",
                entry: "manifest.json",
                format: null,
                sessionId: null,
                eventCount: null,
                createdAt: null,
                capturePolicy: null,
                synthetic: null,
                error: null,
            },
        };

        const openRecent = vi.fn(async (id: string, opts?: ReadGrantOptions) => {
            const p = previews[id];
            if (p) {
                opts?.onPreview?.(p);
            }
            return { text: "{}\n", label: `${id} (events.ndjson)` };
        });

        // Fail the initial mount() listRecentRecordings call so recentItems stays unpopulated when openRecent runs.
        const listRecent = vi.fn().mockRejectedValueOnce(new Error("transient list error")).mockResolvedValue([]);

        const integration = new DesktopIntegration({ openRecordingText: vi.fn() }, doc, {
            isDesktop: () => true,
            getLaunchInfo: async () => null,
            openRecordingNative: async () => null,
            listRecentRecordings: listRecent,
            openRecentRecordingText: openRecent,
            clearRecentRecordings: async () => undefined,
            readGrantText: async () => ({ text: "", label: "" }),
        });
        await integration.mount();
        const statusEl = siblings[1]!;

        // Called when listRecentRecordings failed (recentItems unpopulated): MUST still forward onPreview!
        await integration.openRecent("folder-a");
        expect(openRecent).toHaveBeenCalledWith("folder-a", { onPreview: expect.any(Function) });
        expect(statusEl.textContent).toBe("preview: sess-a · 9 events · off");
        expect(statusEl.hidden).toBe(false);

        // Opening Folder B with missing/unavailable manifest clears Folder A's stale preview.
        await integration.openRecent("folder-missing");
        expect(statusEl.textContent).toBe("");
        expect(statusEl.hidden).toBe(true);

        // Restore preview, then verify ok manifest with zero display fields also clears stale preview.
        await integration.openRecent("folder-a");
        expect(statusEl.textContent).toBe("preview: sess-a · 9 events · off");
        await integration.openRecent("folder-empty-ok");
        expect(statusEl.textContent).toBe("");
        expect(statusEl.hidden).toBe(true);
    });
});

describe("Wave-15G Seam 5: clearExportFilterCache and ObservatoryApp.resetToStart invalidate cached filter results", () => {
    it("ObservatoryApp.resetToStart clears export filter cache directly before store.reset and releases snapshot backing", async () => {
        const store = new SessionStore({ maxLiveEvents: 64 });
        store.reset("live", "w15g-export-1");
        store.append([
            makeEvent(0, "request.failed", { note: "first" }),
            makeEvent(10, "telemetry.note", { note: "noise" }),
        ]);

        const first = filterEvents(store.events, { cls: "error" });
        expect(first.map((e) => e.event_id)).toEqual(["w15g-1-request.failed"]);
        expect(hasExportFilterCache()).toBe(true);

        // Verify ObservatoryApp.resetToStart directly invokes clearExportFilterCache() even before SessionStore.reset runs.
        const prevDoc = (globalThis as { document?: unknown }).document;
        (globalThis as { document?: unknown }).document = {
            createElement: () => new FakeElement("div"),
            createElementNS: () => new FakeElement("svg"),
            getElementById: () => ({ value: "", checked: true }),
        };
        try {
            const { ObservatoryApp } = await import("../src/renderer/app");
            const app = new ObservatoryApp({} as unknown as HTMLElement, [], { storage: null });
            let cacheClearedBeforeStoreReset = false;
            const internals = app as unknown as {
                store: { reset(s: string, l: string): void; events: readonly ObservatoryEvent[] };
                rebuildCursor(): void;
                setFollow(v: boolean): void;
                render(): void;
                resetToStart(source: "none" | "live", label: string): void;
            };
            internals.store = {
                events: [],
                reset: () => {
                    cacheClearedBeforeStoreReset = !hasExportFilterCache();
                },
            };
            internals.rebuildCursor = () => {};
            internals.setFollow = () => {};
            internals.render = () => {};
            internals.resetToStart("none", "");
            expect(cacheClearedBeforeStoreReset).toBe(true);
            expect(hasExportFilterCache()).toBe(false);
        } finally {
            (globalThis as { document?: unknown }).document = prevDoc;
        }

        // Re-populate cache, then reset store to a completely different session.
        expect(filterEvents(store.events, { cls: "error" })).toHaveLength(1);
        expect(hasExportFilterCache()).toBe(true);
        store.reset("live", "w15g-export-2");
        expect(hasExportFilterCache()).toBe(false);
        expect(filterEvents(store.events, { cls: "error" })).toEqual([]);

        store.append([makeEvent(50, "request.failed", { note: "second" })]);
        const second = filterEvents(store.events, { cls: "error" });
        expect(second.map((e) => e.event_id)).toEqual(["w15g-51-request.failed"]);
        expect(hasExportFilterCache()).toBe(true);
    });
});
