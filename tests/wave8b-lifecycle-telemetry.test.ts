/**
 * Wave-8B Lifecycle & Telemetry Integrity (`B1–B6`, `S9`, Daybreak `#7`) and
 * Priority 12 O(1) FIFO Token-Eviction / Stream-Indexed Capabilities regression tests.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assessExportSensitivity, exportSession, SensitiveExportError, sensitiveExportWarning } from "../src/export";
import type { DownloadHost } from "../src/export/save";
import { derivePipeline } from "../src/inference3d/derive";
import { renderCapabilities } from "../src/inference3d/panelViews";
import { LiveIngestClient } from "../src/ingest/live/client";
import { HEALTH_SNAPSHOT_MAX_AGE_MS, LiveConnectionManager } from "../src/ingest/live/manager";
import { SCHEMA_ID, type ObservatoryEvent } from "../src/protocol/events";
import type { ProducerDiscovery } from "../src/protocol/discovery";
import {
    SharedPrefixStreamState,
    activeEventSharedPrefix,
    formatSharedPrefixReadout,
    readSharedPrefixReport,
} from "../src/query/sharedPrefix";
import { LiveController, liveNodeSnapshotOf } from "../src/renderer/liveController";
import { SessionStore } from "../src/replay/session";
import type { WebSocketLike } from "../src/transport/live";
import { Xray3dPanel } from "../src/xray3d/xray3dPanel";

function makeEvent(
    seq: number,
    eventType: string,
    attributes: Record<string, unknown> = {},
    overrides: Partial<ObservatoryEvent> = {},
): ObservatoryEvent {
    const instance = (overrides.producer?.instance_id as string | undefined) ?? "inst-w8b";
    return {
        schema: SCHEMA_ID,
        event_id: overrides.event_id ?? `${instance}-${seq}`,
        sequence: seq,
        event_type: eventType,
        wall_time: "2026-12-26T00:00:00.000Z",
        mono_ns: 1_000_000 + seq * 1_000,
        session_id: "sess-w8b",
        run_id: "run-w8b",
        request_id: null,
        agent_id: null,
        task_id: null,
        model_instance_id: null,
        device_id: null,
        producer: {
            name: "sonder-inference",
            version: "0.4.0",
            node_id: "node1",
            instance_id: instance,
            role: "inference",
            synthetic: true,
        },
        sampling: { level: "standard", sampled: true },
        attributes,
        ...overrides,
    };
}

class FakeSocket implements WebSocketLike {
    readyState = 0;
    onopen: WebSocketLike["onopen"] = null;
    onclose: WebSocketLike["onclose"] = null;
    onerror: WebSocketLike["onerror"] = null;
    onmessage: WebSocketLike["onmessage"] = null;
    closed = false;

    constructor(readonly url: string) {}

    close(): void {
        this.closed = true;
        this.readyState = 3;
    }
}

class FakeDomNode {
    parentNode: FakeDomElement | null = null;
    private text = "";

    get textContent(): string {
        return this.text;
    }

    set textContent(v: string) {
        this.text = v;
    }

    get data(): string {
        return this.text;
    }

    set data(v: string) {
        this.text = v;
    }

    remove(): void {
        if (!this.parentNode) {
            return;
        }
        const i = this.parentNode.childNodes.indexOf(this);
        if (i >= 0) {
            this.parentNode.childNodes.splice(i, 1);
        }
        this.parentNode = null;
    }
}

class FakeDomText extends FakeDomNode {
    constructor(text: string) {
        super();
        this.textContent = text;
    }
}

class FakeDomElement extends FakeDomNode {
    readonly tagName: string;
    readonly childNodes: FakeDomNode[] = [];
    readonly attrs = new Map<string, string>();
    readonly dataset: Record<string, string | undefined>;
    readonly listeners = new Map<string, ((ev: unknown) => void)[]>();
    readonly style: Record<string, string> = {};
    readonly classList = {
        classes: new Set<string>(),
        toggle: (cls: string, force?: boolean) => {
            const add = force ?? !this.classList.classes.has(cls);
            if (add) {
                this.classList.classes.add(cls);
            } else {
                this.classList.classes.delete(cls);
            }
            return add;
        },
        add: (...cls: string[]) => cls.forEach((c) => this.classList.classes.add(c)),
        remove: (...cls: string[]) => cls.forEach((c) => this.classList.classes.delete(c)),
        contains: (cls: string) => this.classList.classes.has(cls),
    };
    id = "";
    className = "";
    hidden = false;
    disabled = false;
    checked = false;
    value = "";
    title = "";
    tabIndex = 0;
    scrollTop = 0;
    scrollWidth = 100;
    clientWidth = 100;
    clientHeight = 20;
    offsetWidth = 100;
    offsetHeight = 20;
    offsetLeft = 0;
    offsetTop = 0;

    constructor(tagName: string) {
        super();
        this.tagName = tagName.toUpperCase();
        this.dataset = new Proxy<Record<string, string | undefined>>(
            {},
            {
                get: (_t, prop) => (typeof prop === "string" ? this.attrs.get(`data-${prop}`) : undefined),
                set: (_t, prop, val) => {
                    if (typeof prop === "string") {
                        this.setAttribute(`data-${prop}`, String(val));
                    }
                    return true;
                },
                deleteProperty: (_t, prop) => {
                    if (typeof prop === "string") {
                        this.removeAttribute(`data-${prop}`);
                    }
                    return true;
                },
            },
        );
    }

    get parentElement(): FakeDomElement | null {
        return this.parentNode;
    }

    get children(): FakeDomElement[] {
        return this.childNodes.filter((n): n is FakeDomElement => n instanceof FakeDomElement);
    }

    override get textContent(): string {
        if (this.childNodes.length === 0) {
            return super.textContent;
        }
        return this.childNodes.map((n) => n.textContent).join("");
    }

    override set textContent(v: string) {
        this.childNodes.length = 0;
        super.textContent = v;
    }

    setAttribute(name: string, value: string): void {
        const str = String(value);
        this.attrs.set(name, str);
        if (name === "id") {
            this.id = str;
        } else if (name === "class") {
            this.className = str;
        } else if (name === "title") {
            this.title = str;
        } else if (name === "value") {
            this.value = str;
        } else if (name === "hidden") {
            this.hidden = true;
        }
    }

    getAttribute(name: string): string | null {
        return this.attrs.get(name) ?? null;
    }

    removeAttribute(name: string): void {
        this.attrs.delete(name);
        if (name === "title") {
            this.title = "";
        } else if (name === "hidden") {
            this.hidden = false;
        }
    }

    toggleAttribute(name: string, force?: boolean): boolean {
        const next = force ?? !this.attrs.has(name);
        if (next) {
            this.setAttribute(name, "");
        } else {
            this.removeAttribute(name);
        }
        return next;
    }

    scrollIntoView(): void {}

    closest(selector: string): FakeDomElement | null {
        const wantTag = selector.toUpperCase();
        if (this.tagName === wantTag) {
            return this;
        }
        return this.parentNode ? this.parentNode.closest(selector) : null;
    }

    addEventListener(type: string, fn: (ev: unknown) => void): void {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
    }

    removeEventListener(type: string, fn: (ev: unknown) => void): void {
        const list = this.listeners.get(type);
        if (!list) {
            return;
        }
        const idx = list.indexOf(fn);
        if (idx >= 0) {
            list.splice(idx, 1);
        }
    }

    dispatch(type: string): void {
        for (const fn of this.listeners.get(type) ?? []) {
            fn({ target: this, preventDefault: () => undefined });
        }
    }

    focus(): void {}

    getContext(): null {
        return null;
    }

    getBoundingClientRect() {
        return { left: 0, top: 0, right: 100, bottom: 20, width: 100, height: 20 };
    }

    append(...items: (FakeDomNode | string)[]): void {
        for (const item of items) {
            if (item instanceof FakeDomElement && item.tagName === "#DOCUMENT-FRAGMENT") {
                const moved = item.childNodes.splice(0);
                for (const child of moved) {
                    child.parentNode = this;
                    this.childNodes.push(child);
                }
                continue;
            }
            const node = typeof item === "string" ? new FakeDomText(item) : item;
            node.parentNode = this;
            this.childNodes.push(node);
        }
    }

    replaceChildren(...items: (FakeDomNode | string)[]): void {
        for (const c of this.childNodes) {
            c.parentNode = null;
        }
        this.childNodes.length = 0;
        this.append(...items);
    }

    contains(other: unknown): boolean {
        let cur = other as FakeDomNode | null | undefined;
        while (cur) {
            if (cur === this) {
                return true;
            }
            cur = cur.parentNode;
        }
        return false;
    }

    findAll(pred: (el: FakeDomElement) => boolean): FakeDomElement[] {
        const out: FakeDomElement[] = [];
        for (const child of this.childNodes) {
            if (child instanceof FakeDomElement) {
                if (pred(child)) {
                    out.push(child);
                }
                out.push(...child.findAll(pred));
            }
        }
        return out;
    }

    querySelector(selector: string): FakeDomElement | null {
        return this.querySelectorAll(selector)[0] ?? null;
    }

    querySelectorAll(selector: string): FakeDomElement[] {
        if (selector.startsWith(".")) {
            const cls = selector.slice(1);
            return this.findAll((el) => el.className.split(/\s+/).includes(cls));
        }
        if (selector.startsWith("#")) {
            const id = selector.slice(1);
            return this.findAll((el) => el.id === id);
        }
        return [];
    }
}

describe("B1: same-turn disconnect after add() never orphans a client or resets a loaded recording", () => {
    it("direct stream URL: add() followed by immediate disconnectAll() never opens transport or resets loaded recording", async () => {
        const store = new SessionStore();
        store.reset("file", "loaded-recording.sobs");
        const preserved = makeEvent(0, "session.started", { text_capture: "off" }, { event_id: "rec-0" });
        store.append([preserved]);
        const initialGen = store.generation;

        const sockets: FakeSocket[] = [];
        let httpCalls = 0;
        const manager = new LiveConnectionManager(store, {
            webSocketFactory: (url) => {
                const s = new FakeSocket(url);
                sockets.push(s);
                return s;
            },
            fetch: async () => {
                httpCalls += 1;
                return new Response("", { status: 200, headers: { "content-type": "text/event-stream" } });
            },
        });

        // Direct WebSocket stream URL (no discovery) + same-turn disconnectAll():
        const addingWs = manager.add({ url: "ws://127.0.0.1:17901/ws", transport: "websocket" });
        const disconnectingWs = manager.disconnectAll();
        await Promise.all([addingWs, disconnectingWs]);

        expect(sockets).toHaveLength(0);
        expect(manager.list()).toEqual([]);
        expect(store.source).toBe("file");
        expect(store.sourceLabel).toBe("loaded-recording.sobs");
        expect(store.generation).toBe(initialGen);
        expect(store.events).toEqual([preserved]);

        // Direct HTTP SSE stream URL (no discovery) + same-turn disconnectAll():
        const addingSse = manager.add({ url: "http://127.0.0.1:17902/events/sse", transport: "sse" });
        const disconnectingSse = manager.disconnectAll();
        await Promise.all([addingSse, disconnectingSse]);

        expect(httpCalls).toBe(0);
        expect(manager.list()).toEqual([]);
        expect(store.source).toBe("file");
        expect(store.generation).toBe(initialGen);
        expect(store.events).toEqual([preserved]);
    });
});

describe("B2: final ingestion flushes never contaminate a replacement recording", () => {
    it("awaits in-flight removed producer flushes in afterLiveStopped and binds sink writes to store generation", async () => {
        const sockets: FakeSocket[] = [];
        const store = new SessionStore();
        const ctrl = new LiveController(store, {
            onAppend: () => undefined,
            onBeforeAddProducer: () => undefined,
            onEditFill: () => undefined,
            onRender: () => undefined,
            onQueueRender: () => undefined,
        });
        const manager = (ctrl as unknown as { manager: LiveConnectionManager }).manager;
        (manager as unknown as { options: { webSocketFactory: (u: string) => WebSocketLike } }).options.webSocketFactory = (url) => {
            const s = new FakeSocket(url);
            sockets.push(s);
            return s;
        };

        const conn = await manager.add({ url: "ws://127.0.0.1:17910/ws", transport: "websocket" });
        const sock = sockets[0]!;
        sock.readyState = 1;
        sock.onopen?.({});

        // Queue 1,001 small events (default batchSize is 1,000 -> requires 2 async flush batches on stop()):
        for (let i = 0; i < 1_001; i += 1) {
            sock.onmessage?.({ data: JSON.stringify(makeEvent(i, "request.started", { kind: "chat" }, { event_id: `live-ev-${i}` })) });
        }

        // Initiate removal (synchronously deletes entry from manager.entries while async final flush is still running):
        const removing = manager.remove(conn.id);
        expect(manager.list()).toHaveLength(0);

        // Immediately replace the recording through afterLiveStopped:
        const replacementEvent = makeEvent(0, "session.started", { text_capture: "off" }, { event_id: "replacement-only-0" });
        let loaded = false;
        await new Promise<void>((resolve) => {
            ctrl.afterLiveStopped(() => {
                store.reset("file", "replacement.sobs");
                store.append([replacementEvent]);
                loaded = true;
                resolve();
            });
        });
        await removing;
        await new Promise((r) => setTimeout(r, 80));

        expect(loaded).toBe(true);
        expect(store.source).toBe("file");
        expect(store.sourceLabel).toBe("replacement.sobs");
        expect(store.events.map((e) => e.event_id)).toEqual(["replacement-only-0"]);
    });

    it("generation-binds direct LiveIngestClient sink writes so stale flushes drop when SessionStore resets directly", async () => {
        const sockets: FakeSocket[] = [];
        const store = new SessionStore();
        store.reset("live", "ws://127.0.0.1:17911/ws");
        const client = new LiveIngestClient({
            url: "ws://127.0.0.1:17911/ws",
            transport: "websocket",
            sink: store,
            batchSize: 500,
            flushIntervalMs: 50,
            webSocketFactory: (url) => {
                const s = new FakeSocket(url);
                sockets.push(s);
                return s;
            },
        });
        client.start();
        const sock = sockets[0]!;
        sock.readyState = 1;
        sock.onopen?.({});
        for (let i = 0; i < 1_001; i += 1) {
            sock.onmessage?.({ data: JSON.stringify(makeEvent(i, "request.started", {}, { event_id: `direct-live-${i}` })) });
        }

        // Start async stop() and immediately reset store to a replacement file before batch 2 flushes:
        const stopping = client.stop();
        const rep = makeEvent(0, "session.started", { text_capture: "off" }, { event_id: "direct-rep-0" });
        store.reset("file", "direct-replacement.sobs");
        store.append([rep]);
        await stopping;

        expect(store.source).toBe("file");
        expect(store.events.map((e) => e.event_id)).toEqual(["direct-rep-0"]);
    });
});

describe("B3: 3D Memory History invalidates across recordings with matching event IDs, counts, and stamps", () => {
    const savedWindow = globalThis.window;
    const savedDocument = globalThis.document;
    const savedGetComputedStyle = globalThis.getComputedStyle;
    const savedHTMLElement = globalThis.HTMLElement;

    beforeEach(() => {
        const docEl = new FakeDomElement("html");
        const bodyEl = new FakeDomElement("body");
        const fakeDoc = {
            documentElement: docEl,
            body: bodyEl,
            hidden: false,
            activeElement: bodyEl,
            createElement: (tag: string) => new FakeDomElement(tag),
            createDocumentFragment: () => new FakeDomElement("#document-fragment"),
            createTextNode: (text: string) => new FakeDomText(text),
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
        };
        const fakeWin = {
            document: fakeDoc,
            matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }),
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
        };
        (globalThis as unknown as { HTMLElement: unknown }).HTMLElement = FakeDomElement;
        (globalThis as unknown as { document: unknown }).document = fakeDoc;
        (globalThis as unknown as { window: unknown }).window = fakeWin;
        (globalThis as unknown as { getComputedStyle: unknown }).getComputedStyle = () => ({
            getPropertyValue: () => "",
            paddingTop: "0",
            paddingBottom: "0",
        });
    });

    afterEach(() => {
        (globalThis as unknown as { HTMLElement: unknown }).HTMLElement = savedHTMLElement;
        (globalThis as unknown as { window: unknown }).window = savedWindow;
        (globalThis as unknown as { document: unknown }).document = savedDocument;
        (globalThis as unknown as { getComputedStyle: unknown }).getComputedStyle = savedGetComputedStyle;
    });

    function xraySessionWithResidency(ratio: number): ObservatoryEvent[] {
        const producer = {
            name: "sonder-xray",
            version: "0.2.0",
            node_id: "host",
            instance_id: "xr-dup",
            role: "system",
            synthetic: true,
        };
        return [
            makeEvent(
                0,
                "xray.model.mapped",
                { model: "m", model_file: "m.gguf", mapping: 1, layer_count: 4 },
                { event_id: "xr-dup-0", producer },
            ),
            makeEvent(
                0,
                "xray.residency.sample",
                {
                    model: "m",
                    model_file: "m.gguf",
                    mapping: 1,
                    layer_count: 4,
                    layer_bucket: 1,
                    resident_bytes: Math.round(ratio * 1_000_000),
                    total_bytes: 1_000_000,
                    resident_ratio: ratio,
                    layers: [ratio, ratio, ratio, ratio],
                },
                { event_id: "xr-dup-s0", producer: { ...producer, stream: "samples" } },
            ),
        ];
    }

    it("invalidates cached History and serves new evidence when a second session has identical event IDs and counts", () => {
        const inspected: ObservatoryEvent[] = [];
        const panel = new Xray3dPanel({
            onInspect: (ev) => inspected.push(ev),
            onEvidence: () => undefined,
        });
        try {
            const sessionA = xraySessionWithResidency(0.2);
            const sessionB = xraySessionWithResidency(0.8);

            panel.update({ visible: sessionA, session: 1 });
            // Switch View to History:
            const root = panel.element as unknown as FakeDomElement;
            const historyRadio = root.findAll((el) => el.tagName === "INPUT" && el.value === "history")[0]!;
            historyRadio.checked = true;
            historyRadio.dispatch("change");

            const selectionEl = root.querySelector(".x3d-selection")!;

            // Select the sample row in Session A -> shows 20% residency and inspects Session A's residency event:
            (panel as unknown as { selectHistory: (pick: { eventId: string; slot: number | null }, from: "table") => void }).selectHistory(
                { eventId: "xr-dup-s0", slot: 0 },
                "table",
            );
            expect(selectionEl.textContent).toContain("20%");
            expect(inspected.at(-1)).toBe(sessionA[1]);

            // Load Session B (same event IDs, count, stamp, and model key, but 80% residency):
            panel.update({ visible: sessionB, session: 2 });
            expect(selectionEl.textContent).toContain("80%");
            expect(selectionEl.textContent).not.toContain("20%");

            // Clicking evidence in History must inspect Session B's event object, never Session A's stale event!
            (panel as unknown as { selectHistory: (pick: { eventId: string; slot: number | null }, from: "table") => void }).selectHistory(
                { eventId: "xr-dup-s0", slot: 0 },
                "table",
            );
            expect(inspected.at(-1)).toBe(sessionB[1]);
        } finally {
            panel.dispose();
        }
    });
});

describe("B4, B5 & S9: Shared-prefix model identity, per-model gauge/delta reconciliation, simultaneous peak, and active vs cumulative agents", () => {
    it("B4: associates model_id-only usage events with configured model name, clears on model.unload, and rejects stale model_id stragglers", () => {
        const events: ObservatoryEvent[] = [
            makeEvent(0, "kv.pool.configured", { scope: "physical", model: "model-A", model_id: 1, n_ctx: 4096 }),
            // Usage arrives with ONLY model_id=1 (no model name):
            makeEvent(1, "kv.usage", { model_id: 1, kv_bytes_saved: 100_000, active_coalesced_agents: 3 }),
        ];
        const beforeUnload = derivePipeline(events);
        expect(beforeUnload.kvPools[0]?.sharedPrefix?.kvBytesSaved).toBe(100_000);

        // Unload arrives with ONLY model="model-A" (no model_id):
        const afterUnload = derivePipeline([...events, makeEvent(2, "model.unload", { model: "model-A" })]);
        expect(afterUnload.kvPools[0]?.sharedPrefix).toBeUndefined();

        // Stale numeric model_id straggler rejection:
        const state = new SharedPrefixStreamState();
        state.note(makeEvent(0, "kv.pool.configured", { model: "model-A", model_id: 2 }));
        state.note(makeEvent(1, "kv.usage", { model_id: 2, kv_bytes_saved: 500_000, active_coalesced_agents: 4 }));
        // Stale straggler for model_id=1 < 2 must be rejected without resetting model_id=2:
        state.note(makeEvent(2, "kv.pool.configured", { model: "model-A", model_id: 1 }));
        state.note(makeEvent(3, "kv.usage", { model: "model-A", model_id: 1, kv_bytes_saved: 10_000 }));
        expect(state.summary()?.kvBytesSaved).toBe(500_000);
        expect(state.summary()?.coalescedAgents).toBe(4);

        // Reloading model-A from model_id=1 to model_id=2 must retain id->model mapping so late
        // model_id-only stragglers (no explicit model name) are rejected instead of creating an orphan bucket:
        const reloadState = new SharedPrefixStreamState();
        reloadState.note(makeEvent(0, "kv.pool.configured", { model: "model-A", model_id: 1 }));
        reloadState.note(makeEvent(1, "kv.pool.configured", { model: "model-A", model_id: 2 }));
        reloadState.note(makeEvent(2, "kv.usage", { model_id: 1, kv_bytes_saved: 77_777, active_coalesced_agents: 3 }));
        expect(reloadState.summary()).toBeNull();
        // Explicit reuse of model_id=1 by a different model name still works:
        reloadState.note(makeEvent(3, "kv.pool.configured", { model: "model-B", model_id: 1 }));
        reloadState.note(makeEvent(4, "kv.usage", { model_id: 1, kv_bytes_saved: 25_000, active_coalesced_agents: 2 }));
        expect(reloadState.summary()?.kvBytesSaved).toBe(25_000);
        reloadState.unloadModelByName("model-B");
        expect(reloadState.summary()).toBeNull();
    });

    it("B4: preserves ownPeakAgents when promoting an orphan model_id-only bucket into its named model bucket", () => {
        const state = new SharedPrefixStreamState();
        state.note(makeEvent(0, "kv.usage", { model_id: 1, active_coalesced_agents: 6 }));
        state.note(makeEvent(1, "kv.usage", { model_id: 1, active_coalesced_agents: 4 }));
        state.note(makeEvent(2, "kv.usage", { model_id: 1, model: "model-A", active_coalesced_agents: 4 }));
        expect(state.summary()?.coalescedAgents).toBe(4);
        expect(state.summary()?.peakCoalescedAgents).toBe(6);
    });

    it("B5: reconciles gauges vs deltas per model before summing across models, and tracks simultaneous combined peak concurrency", () => {
        const state = new SharedPrefixStreamState();
        // Model A reports cumulative gauge = 100 bytes; Model B reports independent delta = 40 bytes => 140 bytes!
        state.note(makeEvent(0, "kv.pool.configured", { model: "model-A", model_id: 1 }));
        state.note(makeEvent(1, "kv.usage", { model_id: 1, kv_bytes_saved: 100, active_coalesced_agents: 6 }));
        state.note(makeEvent(2, "kv.usage", { model_id: 1, kv_bytes_saved: 100, active_coalesced_agents: 4 }));
        state.note(makeEvent(3, "inference.decode.completed", { model: "model-B", kv_bytes_saved: 40, active_coalesced_agents: 2 }));

        const summary = state.summary();
        expect(summary).not.toBeNull();
        expect(summary!.kvBytesSaved).toBe(140);
        // Simultaneous active concurrency: A=6 (combined 6) -> A=4 (combined 4) -> A=4, B=2 (combined 6) => peak 6, NOT 8!
        expect(summary!.coalescedAgents).toBe(6);
        expect(summary!.peakCoalescedAgents).toBe(6);

        // Same-model delta <= gauge deduplicates per model (Model A delta=60 <= Model A gauge=100 -> still 100 + 40 = 140):
        state.note(makeEvent(4, "inference.decode.completed", { model: "model-A", kv_bytes_saved: 60 }));
        expect(state.summary()!.kvBytesSaved).toBe(140);
    });

    it("S9: distinguishes active_coalesced_agents from cumulative_coalesced_agent_steps / fused_decode_agents and planned vs executed KV bytes", () => {
        // Cumulative fused_decode_agents (4 agents x 100 steps = 400 participations) must NEVER be reported as 400 concurrent agents:
        const cumulativeOnly = readSharedPrefixReport({
            fused_decode_agents: 400,
            fused_decode_steps: 100,
            planned_saved_kv_bytes: 4_194_304,
            executed_saved_kv_bytes: 0,
        });
        expect(cumulativeOnly).not.toBeNull();
        expect(cumulativeOnly!.coalescedAgents).toBeNull();
        expect(cumulativeOnly!.cumulativeCoalescedAgentSteps).toBe(400);
        expect(cumulativeOnly!.plannedSavedKvBytes).toBe(4_194_304);
        expect(cumulativeOnly!.executedSavedKvBytes).toBe(0);

        const state = new SharedPrefixStreamState();
        state.note(
            makeEvent(0, "kv.usage", {
                model_id: 1,
                model: "orrery-coder",
                fused_decode_agents: 400,
                fused_decode_steps: 100,
                planned_saved_kv_bytes: 4_194_304,
                executed_saved_kv_bytes: 0,
            }),
        );
        const plannedSummary = state.summary();
        expect(plannedSummary).not.toBeNull();
        expect(plannedSummary!.coalescedAgents).toBe(0);
        expect(plannedSummary!.peakCoalescedAgents).toBe(0);
        expect(plannedSummary!.cumulativeCoalescedAgentSteps).toBe(400);
        expect(plannedSummary!.plannedSavedKvBytes).toBe(4_194_304);
        expect(plannedSummary!.executedSavedKvBytes).toBe(0);
        expect(plannedSummary!.kvBytesSaved).toBe(0);
        expect(formatSharedPrefixReadout(plannedSummary!)).toContain("4.00 MiB planned KV saved");
        expect(formatSharedPrefixReadout(plannedSummary!)).toContain("400 agent-steps");
        expect(formatSharedPrefixReadout(plannedSummary!)).not.toContain("400 agents");

        // Now with active_coalesced_agents + executed_saved_kv_bytes:
        const executedEv = makeEvent(1, "kv.usage", {
            model_id: 1,
            model: "orrery-coder",
            active_coalesced_agents: 4,
            cumulative_coalesced_agent_steps: 404,
            planned_saved_kv_bytes: 4_194_304,
            executed_saved_kv_bytes: 2_097_152,
        });
        expect(activeEventSharedPrefix(executedEv)).toMatchObject({
            coalescedAgents: 4,
            cumulativeCoalescedAgentSteps: 404,
            plannedSavedKvBytes: 4_194_304,
            executedSavedKvBytes: 2_097_152,
            kvBytesSaved: 2_097_152,
        });
    });
});

describe("B6: legacy scheduler-less health responses arm the 24s expiry timer", () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it("expires healthFresh after HEALTH_SNAPSHOT_MAX_AGE_MS (24s) on legacy scheduler-less health so model list falls back", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        vi.setSystemTime(1_000_000);
        const base = "http://127.0.0.1:11437";
        const disc: ProducerDiscovery = {
            schema: "sonder.telemetry.producer/1",
            producer: {
                name: "sonder-inference",
                version: "0.3.0",
                node_id: "node1",
                instance_id: "inf-legacy-1",
                role: "inference",
                synthetic: false,
            },
            event_schema: SCHEMA_ID,
            streams: [{ transport: "sse", url: "/events/sse" }],
            resume: { header: "Last-Event-ID", query: "last_event_id", retained_events: 0, oldest_sequence: 0, next_sequence: 0 },
            auth: { required: false, schemes: ["bearer"] },
            clock: { mono_ns: "host-monotonic" },
            links: { health: "/v1/sonder/health", node: "/v1/sonder/node" },
        };

        const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
            if (input === `${base}/.well-known/sonder-telemetry`) {
                return Response.json(disc);
            }
            if (input === `${base}/v1/sonder/health`) {
                // Legacy health response WITHOUT scheduler block:
                return Response.json({
                    status: "ready",
                    backends: [{ name: "ollama", available: true, capabilities: ["streaming"] }],
                    models: [{ id: "legacy-health-model", backend: "ollama" }],
                    telemetry: { level: "standard" },
                });
            }
            if (input === `${base}/v1/sonder/node`) {
                return Response.json({
                    schema: "sonder.inference.node/1",
                    node_id: "node1",
                    instance_id: "inf-legacy-1",
                    platform: "linux",
                    version: "0.3.0",
                    synthetic: false,
                    gpus: [{ id: "gpu:0", name: "RX 9060 XT", effective_vram_mib: 16384 }],
                    backends: [{ name: "ollama", available: true, capabilities: ["streaming"] }],
                    models: [{ id: "fallback-node-model", backend: "ollama" }],
                });
            }
            if (input === `${base}/events/sse`) {
                const body = new ReadableStream<Uint8Array>({
                    start(controller) {
                        controller.enqueue(new TextEncoder().encode(": connected\n\n"));
                        init?.signal?.addEventListener("abort", () => {
                            try {
                                controller.error(new DOMException("aborted", "AbortError"));
                            } catch {
                                // closed
                            }
                        });
                    },
                });
                return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
            }
            throw new Error(`unexpected ${input}`);
        };

        const manager = new LiveConnectionManager(new SessionStore(), { fetch, idleTimeoutMs: 0 });
        try {
            await manager.add({ url: base });
            for (let i = 0; i < 8; i += 1) {
                await Promise.resolve();
                await vi.advanceTimersByTimeAsync(0);
            }

            expect(manager.list()[0]!.healthFresh).toBe(true);
            expect(liveNodeSnapshotOf(manager.list()[0]!)?.models.map((m) => m.id)).toEqual(["legacy-health-model"]);

            // Before 24s expiry: still fresh
            await vi.advanceTimersByTimeAsync(HEALTH_SNAPSHOT_MAX_AGE_MS - 1);
            expect(manager.list()[0]!.healthFresh).toBe(true);

            // At 24s expiry: healthFresh flips to false and falls back cleanly to node.models!
            await vi.advanceTimersByTimeAsync(1);
            expect(manager.list()[0]!.healthFresh).toBe(false);
            expect(liveNodeSnapshotOf(manager.list()[0]!)?.models.map((m) => m.id)).toEqual(["fallback-node-model"]);
        } finally {
            await manager.disconnectAll();
        }
    });
});

describe("Daybreak #7: sensitive-export check fails closed on unrecognized free-form/prose string attributes under text_capture: off", () => {
    it("flags unrecognized prose attributes (e.g. attributes.memo) as sensitive and blocks unacknowledged .sobs exports", async () => {
        const events: ObservatoryEvent[] = [
            makeEvent(0, "session.created", { text_capture: "off", model: "qwen3-coder", backend: "llamacpp" }),
            makeEvent(1, "request.completed", {
                outcome: "completed",
                total_ms: 42,
                memo: "private customer note about internal project roadmap",
            }),
        ];
        const assessment = assessExportSensitivity(events);
        expect(assessment.capturePolicy).toBe("off");
        expect(assessment.sensitive).toBe(true);
        expect(assessment.unrecognizedText).toBe(true);
        expect(assessment.unrecognizedTextEvents).toBe(1);

        const warning = sensitiveExportWarning(assessment);
        expect(warning.items.join(" ")).toMatch(/unrecognized text|private prose/i);

        const blobs: Blob[] = [];
        const host: DownloadHost = {
            createObjectURL: (b) => {
                blobs.push(b);
                return "blob:test/sobs";
            },
            revokeObjectURL: () => undefined,
            clickDownload: () => undefined,
            setTimeout: () => undefined,
        };
        await expect(exportSession("sobs", { events }, { host })).rejects.toThrow(SensitiveExportError);
        expect(blobs).toHaveLength(0);

        // Once explicitly acknowledged, export succeeds:
        const saved = await exportSession("sobs", { events }, { host, acknowledgeSensitive: true });
        expect(saved?.via).toBe("download");
        expect(blobs).toHaveLength(1);
    });

    it("also flags nested unrecognized string attributes and string arrays while allowing content-free structural attributes", () => {
        const nestedUnknown = [
            makeEvent(0, "session.started", { text_capture: "off" }),
            makeEvent(1, "request.started", { kind: "chat", custom_meta: { customer_comment: "secret feedback" } }),
        ];
        expect(assessExportSensitivity(nestedUnknown).sensitive).toBe(true);

        const arrayUnknown = [
            makeEvent(0, "session.started", { text_capture: "off" }),
            makeEvent(1, "request.started", { kind: "chat", scratchpad_notes: ["private user thought"] }),
        ];
        expect(assessExportSensitivity(arrayUnknown).sensitive).toBe(true);

        const cleanStructural = [
            makeEvent(0, "session.created", { text_capture: "off", model: "orrery-3b", backend: "llamacpp", workload: "interactive_user" }),
            makeEvent(1, "kv.pool.configured", { scope: "physical", model_id: 1, model: "orrery-3b", type_k: "q8_0", type_v: "q8_0", device: "Vulkan0" }),
            makeEvent(2, "kv.usage", { model_id: 1, active_coalesced_agents: 4, kv_tile_quant: "KVarN-Q8_0", planned_saved_kv_bytes: 4096 }),
            makeEvent(3, "inference.token.generated", { index: 0, unit: "token", count: 1, probability: 0.9, probability_basis: "post_sampling", cplm_copy_gate: 0.5, text: "[redacted]" }),
            makeEvent(4, "request.completed", { outcome: "completed", stop_reason: "end_of_sequence", sampler: "backend", total_ms: 120 }),
        ];
        expect(assessExportSensitivity(cleanStructural).sensitive).toBe(false);
    });
});

describe("Priority 12: O(1) direct-key FIFO token eviction and stream-indexed KV capability lookups", () => {
    it("evicts 10,000 distinct tokens in O(1) per token with zero linear tokenByKey map scans and preserves exact last-40 output", () => {
        const events: ObservatoryEvent[] = [
            makeEvent(0, "session.created", { model: "orrery-3b", backend: "llamacpp", text_capture: "off" }),
            makeEvent(1, "request.started", { kind: "generate" }, { request_id: "req-p12" }),
        ];
        for (let i = 0; i < 10_000; i += 1) {
            events.push(
                makeEvent(
                    i + 2,
                    "inference.token.generated",
                    { index: i, unit: "token", count: 1, token_id: (i % 1000) + 1, probability: 0.75 },
                    { request_id: "req-p12" },
                ),
            );
        }

        let mapIteratorSteps = 0;
        const origIter = Map.prototype[Symbol.iterator];
        Map.prototype[Symbol.iterator] = function* (this: Map<unknown, unknown>) {
            for (const entry of origIter.call(this)) {
                mapIteratorSteps += 1;
                yield entry;
            }
        } as typeof origIter;
        let model;
        try {
            model = derivePipeline(events);
        } finally {
            Map.prototype[Symbol.iterator] = origIter;
        }

        expect(model.tokens).toHaveLength(40);
        expect(model.tokens[0]!.index).toBe(9_960);
        expect(model.tokens[39]!.index).toBe(9_999);
        // Before Priority 12 fix: 605,242 Map iterator steps! With O(1) direct-key FIFO eviction: < 100 post-pass steps.
        expect(mapIteratorSteps).toBeLessThan(100);
    });

    it("indexes kvPools by stream in renderCapabilities without linear Array.prototype.find per producer", () => {
        const savedDoc = globalThis.document;
        (globalThis as unknown as { document: unknown }).document = {
            createElement: (tag: string) => new FakeDomElement(tag),
            createTextNode: (t: string) => new FakeDomText(t),
        };
        try {
            const events: ObservatoryEvent[] = [];
            for (let p = 0; p < 16; p += 1) {
                const producer = {
                    name: "sonder-inference",
                    version: "0.4.0",
                    node_id: `node-${p}`,
                    instance_id: `inst-${p}`,
                    role: "inference",
                    synthetic: true,
                };
                events.push(
                    makeEvent(
                        p * 2,
                        "kv.usage",
                        { model_id: 1, coalesced_agents: 2, kv_bytes_saved: 4096, kv_tile_quant: "KVarN-Q8_0" },
                        { event_id: `inst-${p}-0`, sequence: 0, producer },
                    ),
                );
            }
            const model = derivePipeline(events);
            let kvFindCalls = 0;
            const origFind = model.kvPools.find;
            model.kvPools.find = function (...args: Parameters<typeof origFind>) {
                kvFindCalls += 1;
                return origFind.apply(this, args);
            };
            const container = new FakeDomElement("div");
            renderCapabilities(container as unknown as HTMLElement, model);
            expect(kvFindCalls).toBe(0);
            expect(container.findAll((el) => el.getAttribute("data-testid") === "shared-prefix-badge")).toHaveLength(16);
        } finally {
            (globalThis as unknown as { document: unknown }).document = savedDoc;
        }
    });
});
