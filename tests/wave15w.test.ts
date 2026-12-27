/**
 * Wave-15W integration tests:
 *   1. Live SI 7-key `fused_q4_cpu_moe_swiglu` parsing (`executed` uint64 counter +
 *      `resident_bytes` + `down_had32` + allowlisted `down_encoding`), legacy 4-key
 *      boolean `executed: false/true` backwards compatibility, and sensitivity.ts parity.
 *   2. `cplm.max_pointer_key_bytes` & `cplm.resident_payload_bytes` parsing, `cloneBackend`
 *      deep-cloning, `LiveController.healthByInstance().stamp` invalidation, and strict
 *      1:1 multi-backend `ProducersPanel` rendering (`fused Q4`, `CPLM ptr keys`, `CPLM lex CSR`).
 *   3. All 4 wired `occ == 1` exported constants: `HEALTH_SNAPSHOT_MAX_AGE_MS`,
 *      `DISCOVERY_OPTIONAL_FIELDS`, `RESUME_OPTIONAL_FIELDS`, and on-demand
 *      `diagnostics-builtin-selfcheck-btn` `DIAGNOSTIC_CASES` verification.
 */
import { describe, expect, it, vi } from "vitest";
import { DIAGNOSTIC_CASES } from "../src/diagnostics/fixtures";
import { assessExportSensitivity } from "../src/export/sensitivity";
import { HEALTH_TIMEOUT_MS, parseHealth } from "../src/ingest/live/health";
import {
    HEALTH_SNAPSHOT_MAX_AGE_MS,
    LiveConnectionManager,
    cloneBackend,
    healthSnapshotMaxAgeMs,
    type ProducerConnection,
} from "../src/ingest/live/manager";
import {
    CLOCK_MONO_NS,
    DISCOVERY_OPTIONAL_FIELDS,
    DISCOVERY_SCHEMA_ID,
    RESUME_HEADER,
    RESUME_OPTIONAL_FIELDS,
    RESUME_QUERY,
    parseDiscovery,
    validateDiscovery,
} from "../src/protocol/discovery";
import { SCHEMA_ID, type ObservatoryEvent } from "../src/protocol/events";
import { ObservatoryApp } from "../src/renderer/app";
import { fmtBytes } from "../src/renderer/format";
import { LiveController } from "../src/renderer/liveController";
import { producerBackendDiagnostics } from "../src/renderer/producersPanel";
import type { ViewTabsController } from "../src/renderer/viewTabs";
import { SessionStore } from "../src/replay/session";

const RECEIPT_HEX = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function makeEvent(ms: number, event_type: string, attributes: Record<string, unknown> = {}): ObservatoryEvent {
    const seq = Math.max(1, Math.floor(ms) + 1);
    return {
        schema: SCHEMA_ID,
        event_id: `w15w-${seq}-${event_type}`,
        sequence: seq,
        event_type,
        wall_time: new Date(Date.parse("2026-12-27T15:00:00.000Z") + ms).toISOString(),
        mono_ns: ms * 1_000_000,
        session_id: "sess-w15w",
        producer: {
            name: "sonder-inference",
            version: "0.9.0",
            node_id: "workstation",
            instance_id: "inst-w15w",
            role: "inference",
            synthetic: true,
        },
        request_id: "req-w15w-1",
        model_instance_id: null,
        attributes,
    };
}

function makeConnection(health: ReturnType<typeof parseHealth>, instanceId = "inst-w15w"): ProducerConnection {
    return {
        id: "c-w15w",
        url: "http://127.0.0.1:19437",
        streamUrl: "http://127.0.0.1:19437/v1/sonder/events",
        label: "inference",
        hasToken: false,
        status: {
            state: "live",
            received: 1,
            appended: 1,
            dropped: 0,
            rejected: 0,
            buffered: 0,
            bufferCapacity: 64,
            reconnects: 0,
            retryInMs: null,
            lastError: null,
            transport: "sse",
        },
        identity: {
            name: "sonder-inference",
            version: "0.9.0",
            node_id: "workstation",
            instance_id: instanceId,
            role: "inference",
            synthetic: true,
        },
        discovery: null,
        health,
        healthFresh: true,
        node: null,
    } as unknown as ProducerConnection;
}

function validDiscovery(): Record<string, unknown> {
    return {
        schema: DISCOVERY_SCHEMA_ID,
        producer: {
            name: "sonder-runtime",
            version: "1.0.0",
            node_id: "host",
            instance_id: "rt-w15w",
            role: "runtime",
            synthetic: true,
        },
        event_schema: SCHEMA_ID,
        streams: [{ transport: "sse", url: "/v1/observability/events" }],
        resume: {
            header: RESUME_HEADER,
            query: RESUME_QUERY,
            retained_events: 0,
            oldest_sequence: null,
            next_sequence: 0,
        },
        auth: { required: false, schemes: ["bearer"] },
        clock: { mono_ns: CLOCK_MONO_NS },
    };
}

interface FakeEl {
    tag: string;
    id: string;
    className: string;
    title: string;
    textContent: string | null;
    hidden: boolean;
    disabled: boolean;
    tabIndex: number;
    ownerDocument?: unknown;
    dataset: Record<string, string>;
    attrs: Record<string, string>;
    children: FakeEl[];
    classList: {
        add(c: string): void;
        remove(c: string): void;
        toggle(c: string, force?: boolean): void;
        contains(c: string): boolean;
    };
    listeners: Record<string, ((ev?: unknown) => void)[]>;
    parentNode: FakeEl | null;
    setAttribute(k: string, v: string): void;
    getAttribute(k: string): string | null;
    removeAttribute(k: string): void;
    append(...nodes: (FakeEl | string | null | undefined)[]): void;
    insertBefore(node: FakeEl, ref: FakeEl | null): FakeEl;
    replaceChildren(...nodes: (FakeEl | string | null | undefined)[]): void;
    remove(): void;
    contains(node: FakeEl | null): boolean;
    addEventListener(type: string, fn: (ev?: unknown) => void): void;
    click(): void;
    focus(): void;
    querySelector(sel: string): FakeEl | null;
    querySelectorAll(sel: string): FakeEl[];
}

function makeFakeEl(tag: string, id = ""): FakeEl {
    const classes = new Set<string>();
    const el: FakeEl = {
        tag: tag.toUpperCase(),
        id,
        className: "",
        title: "",
        textContent: "",
        hidden: false,
        disabled: false,
        tabIndex: 0,
        dataset: {},
        attrs: {},
        children: [],
        classList: {
            add: (c: string) => {
                classes.add(c);
                el.className = [...classes].join(" ");
            },
            remove: (c: string) => {
                classes.delete(c);
                el.className = [...classes].join(" ");
            },
            toggle: (c: string, force?: boolean) => {
                const add = force ?? !classes.has(c);
                if (add) classes.add(c);
                else classes.delete(c);
                el.className = [...classes].join(" ");
            },
            contains: (c: string) => classes.has(c),
        },
        listeners: {},
        parentNode: null,
        setAttribute(k: string, v: string) {
            el.attrs[k] = v;
            if (k === "id") el.id = v;
            else if (k === "class") {
                el.className = v;
                classes.clear();
                for (const c of v.split(/\s+/)) if (c) classes.add(c);
            } else if (k === "title") el.title = v;
            else if (k.startsWith("data-")) {
                const key = k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
                el.dataset[key] = v;
            }
        },
        getAttribute(k: string) {
            if (k === "id") return el.id || null;
            if (k === "title") return el.title || null;
            return Object.hasOwn(el.attrs, k) ? el.attrs[k]! : null;
        },
        removeAttribute(k: string) {
            delete el.attrs[k];
            if (k === "title") el.title = "";
            else if (k.startsWith("data-")) {
                const key = k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
                delete el.dataset[key];
            }
        },
        append(...nodes) {
            for (const n of nodes) {
                if (n === null || n === undefined) continue;
                const child = typeof n === "string" ? makeFakeEl("#text") : n;
                if (typeof n === "string") child.textContent = n;
                child.parentNode = el;
                el.children.push(child);
            }
        },
        insertBefore(node, ref) {
            node.parentNode = el;
            const prevIdx = el.children.indexOf(node);
            if (prevIdx >= 0) el.children.splice(prevIdx, 1);
            if (ref === null) el.children.push(node);
            else {
                const idx = el.children.indexOf(ref);
                if (idx >= 0) el.children.splice(idx, 0, node);
                else el.children.push(node);
            }
            return node;
        },
        replaceChildren(...nodes) {
            for (const c of el.children) c.parentNode = null;
            el.children = [];
            el.append(...nodes);
        },
        remove() {
            if (!el.parentNode) return;
            const idx = el.parentNode.children.indexOf(el);
            if (idx >= 0) el.parentNode.children.splice(idx, 1);
            el.parentNode = null;
        },
        contains(node) {
            if (!node) return false;
            if (node === el) return true;
            return el.children.some((c) => c.contains(node));
        },
        addEventListener(type, fn) {
            (el.listeners[type] ??= []).push(fn);
        },
        click() {
            for (const fn of el.listeners.click ?? []) fn();
        },
        focus() {
            if (el.ownerDocument) {
                (el.ownerDocument as { activeElement: FakeEl | null }).activeElement = el;
            }
        },
        querySelector(sel) {
            return el.querySelectorAll(sel)[0] ?? null;
        },
        querySelectorAll(sel) {
            const testIdMatch = /^\[data-testid="([^"]+)"\]$/.exec(sel);
            const idMatch = /^#(.+)$/.exec(sel);
            const tagMatch = /^[a-z]+$/i.exec(sel);
            const out: FakeEl[] = [];
            const walk = (n: FakeEl): void => {
                for (const c of n.children) {
                    if (testIdMatch && c.attrs["data-testid"] === testIdMatch[1]) out.push(c);
                    else if (idMatch && c.id === idMatch[1]) out.push(c);
                    else if (tagMatch && c.tag === sel.toUpperCase()) out.push(c);
                    walk(c);
                }
            };
            walk(el);
            return out;
        },
    };
    return el;
}

async function withFakeDom<T>(fn: (byId: Map<string, FakeEl>) => Promise<T>): Promise<T> {
    const prevDoc = globalThis.document;
    const prevHtmlEl = (globalThis as unknown as { HTMLElement?: unknown }).HTMLElement;
    const byId = new Map<string, FakeEl>();
    const body = makeFakeEl("body");
    const fakeDoc = {
        activeElement: null as FakeEl | null,
        body,
        createElement: (tag: string) => {
            const node = makeFakeEl(tag);
            node.ownerDocument = fakeDoc;
            return node;
        },
        getElementById: (id: string) => byId.get(id) ?? null,
        querySelector: (sel: string) => body.querySelector(sel),
        querySelectorAll: (sel: string) => body.querySelectorAll(sel),
        addEventListener: () => {},
        removeEventListener: () => {},
    };
    Object.defineProperty(globalThis, "document", { value: fakeDoc, configurable: true, writable: true });
    Object.defineProperty(globalThis, "HTMLElement", { value: Object, configurable: true, writable: true });
    try {
        return await fn(byId);
    } finally {
        Object.defineProperty(globalThis, "document", { value: prevDoc, configurable: true, writable: true });
        Object.defineProperty(globalThis, "HTMLElement", { value: prevHtmlEl, configurable: true, writable: true });
    }
}

describe("Wave-15W Deliverable A: live SI 7-key fused_q4_cpu_moe_swiglu & CPLM byte footprints", () => {
    it("parses live SI 7-key fused_q4_cpu_moe_swiglu and preserves legacy 4-key boolean fixtures", () => {
        const parsed = parseHealth({
            instance_id: "inst-w15w",
            backends: [
                {
                    name: "live-si",
                    available: true,
                    capabilities: ["moe"],
                    runtime: {
                        diagnostics: {
                            fused_q4_cpu_moe_swiglu: {
                                requested: true,
                                effective: true,
                                executed: 45008,
                                fallback_reason: "",
                                down_had32: false,
                                down_encoding: "native",
                                resident_bytes: 1557135360,
                            },
                            cplm: {
                                q8_projection_bytes: 0,
                                max_pointer_key_bytes: 2048,
                                resident_payload_bytes: 65536,
                            },
                        },
                    },
                },
                {
                    name: "legacy-bool-false",
                    available: true,
                    capabilities: [],
                    runtime: {
                        diagnostics: {
                            fused_q4_cpu_moe_swiglu: {
                                requested: true,
                                effective: false,
                                executed: false,
                                fallback_reason: "unsupported_model_layout",
                            },
                        },
                    },
                },
                {
                    name: "legacy-bool-true",
                    available: true,
                    capabilities: [],
                    runtime: {
                        diagnostics: {
                            fused_q4_cpu_moe_swiglu: {
                                requested: true,
                                effective: true,
                                executed: true,
                                fallback_reason: "",
                            },
                        },
                    },
                },
                {
                    name: "zero-and-had32",
                    available: true,
                    capabilities: [],
                    runtime: {
                        diagnostics: {
                            fused_q4_cpu_moe_swiglu: {
                                requested: true,
                                effective: true,
                                executed: -0,
                                fallback_reason: "",
                                down_had32: true,
                                down_encoding: "already_had32_rotated",
                                resident_bytes: -0,
                            },
                            cplm: {
                                max_pointer_key_bytes: -0,
                                resident_payload_bytes: 0,
                            },
                        },
                    },
                },
                {
                    name: "invalid-fields",
                    available: true,
                    capabilities: [],
                    runtime: {
                        diagnostics: {
                            fused_q4_cpu_moe_swiglu: {
                                requested: true,
                                effective: true,
                                executed: Number.MAX_SAFE_INTEGER + 1,
                                fallback_reason: "",
                                down_had32: "yes",
                                down_encoding: "native ",
                                resident_bytes: -1,
                            },
                            cplm: {
                                max_pointer_key_bytes: Number.NaN,
                                resident_payload_bytes: 12.5,
                            },
                        },
                    },
                },
            ],
            models: [],
        });

        expect(parsed).not.toBeNull();
        expect(parsed!.backends[0]!.runtime?.diagnostics?.fusedQ4CpuMoeSwiglu).toEqual({
            requested: true,
            effective: true,
            executed: true,
            fallbackReason: null,
            executedCount: 45008,
            residentBytes: 1557135360,
            downHad32: false,
            downEncoding: "native",
        });
        expect(parsed!.backends[0]!.runtime?.diagnostics?.cplm).toEqual({
            lexReceiptSha256: null,
            totalTouchedVocab: null,
            maxTouchedVocab: null,
            lastTouchedVocab: null,
            q8ProjectionBytes: 0,
            maxPointerKeyBytes: 2048,
            residentPayloadBytes: 65536,
        });

        expect(parsed!.backends[1]!.runtime?.diagnostics?.fusedQ4CpuMoeSwiglu).toEqual({
            requested: true,
            effective: false,
            executed: false,
            fallbackReason: "unsupported_model_layout",
        });
        expect(parsed!.backends[2]!.runtime?.diagnostics?.fusedQ4CpuMoeSwiglu).toEqual({
            requested: true,
            effective: true,
            executed: true,
            fallbackReason: null,
        });

        const zeroFused = parsed!.backends[3]!.runtime?.diagnostics?.fusedQ4CpuMoeSwiglu;
        expect(zeroFused).toEqual({
            requested: true,
            effective: true,
            executed: false,
            fallbackReason: null,
            executedCount: 0,
            residentBytes: 0,
            downHad32: true,
            downEncoding: "already_had32_rotated",
        });
        expect(Object.is(zeroFused!.executedCount, 0)).toBe(true);
        expect(Object.is(zeroFused!.residentBytes, 0)).toBe(true);
        expect(Object.is(parsed!.backends[3]!.runtime!.diagnostics!.cplm!.maxPointerKeyBytes, 0)).toBe(true);

        // Verify b5_had32 is also accepted verbatim.
        const b5Parsed = parseHealth({
            backends: [
                {
                    name: "b5",
                    available: true,
                    capabilities: [],
                    runtime: {
                        diagnostics: {
                            fused_q4_cpu_moe_swiglu: {
                                requested: true,
                                effective: true,
                                executed: 7,
                                fallback_reason: "",
                                down_had32: true,
                                down_encoding: "b5_had32",
                                resident_bytes: 4096,
                            },
                        },
                    },
                },
            ],
            models: [],
        })!;
        expect(b5Parsed.backends[0]!.runtime?.diagnostics?.fusedQ4CpuMoeSwiglu).toEqual({
            requested: true,
            effective: true,
            executed: true,
            fallbackReason: null,
            executedCount: 7,
            residentBytes: 4096,
            downHad32: true,
            downEncoding: "b5_had32",
        });
        expect(producerBackendDiagnostics(makeConnection(b5Parsed))).toEqual([
            ["fused Q4", `executed · 7 calls · ${fmtBytes(4096)} · b5_had32`],
        ]);

        // Verify legacy "had32" and arbitrary strings are rejected to omitted.
        for (const badEnc of ["had32", "had32_secret", "native ", "NATIVE"]) {
            const badEncParsed = parseHealth({
                backends: [
                    {
                        name: "bad-enc",
                        available: true,
                        capabilities: [],
                        runtime: {
                            diagnostics: {
                                fused_q4_cpu_moe_swiglu: {
                                    requested: true,
                                    effective: true,
                                    executed: 1,
                                    fallback_reason: "",
                                    down_encoding: badEnc,
                                },
                            },
                        },
                    },
                ],
                models: [],
            })!;
            expect(badEncParsed.backends[0]!.runtime?.diagnostics?.fusedQ4CpuMoeSwiglu).toEqual({
                requested: true,
                effective: true,
                executed: true,
                fallbackReason: null,
                executedCount: 1,
            });
        }

        // Invalid values are omitted rather than coerced.
        expect(parsed!.backends[4]!.runtime?.diagnostics?.fusedQ4CpuMoeSwiglu).toEqual({
            requested: true,
            effective: true,
            executed: null,
            fallbackReason: null,
        });
        expect(parsed!.backends[4]!.runtime?.diagnostics?.cplm).toBeUndefined();

        // Also reject negative, float, string, NaN on executed/resident_bytes/down_encoding.
        for (const badExec of [-1, Number.NaN, 3.14, "45008"]) {
            const p = parseHealth({
                backends: [
                    {
                        name: "b",
                        available: true,
                        capabilities: [],
                        runtime: {
                            diagnostics: {
                                fused_q4_cpu_moe_swiglu: {
                                    requested: true,
                                    effective: true,
                                    executed: badExec,
                                    fallback_reason: "",
                                    down_encoding: "secret_free_text",
                                    resident_bytes: Number.NaN,
                                },
                            },
                        },
                    },
                ],
                models: [],
            });
            expect(p!.backends[0]!.runtime?.diagnostics?.fusedQ4CpuMoeSwiglu).toEqual({
                requested: true,
                effective: true,
                executed: null,
                fallbackReason: null,
            });
        }
    });

    it("enforces sensitivity.ts closed allowlist on fused_q4_cpu_moe_swiglu.down_encoding", () => {
        const sessionStart = makeEvent(0, "session.started", { text_capture: "off" });
        for (const enc of ["native", "already_had32_rotated", "b5_had32"]) {
            const safe = makeEvent(1, "telemetry.note", {
                fused_q4_cpu_moe_swiglu: {
                    requested: true,
                    effective: true,
                    executed: 45008,
                    fallback_reason: "",
                    down_had32: enc !== "native",
                    down_encoding: enc,
                    resident_bytes: 1557135360,
                },
                cplm: {
                    q8_projection_bytes: 0,
                    max_pointer_key_bytes: 2048,
                    resident_payload_bytes: 65536,
                    lex_receipt_sha256: RECEIPT_HEX,
                },
            });
            expect(assessExportSensitivity([sessionStart, safe]).unrecognizedText).toBeUndefined();
        }

        for (const bad of ["had32", "had32_secret", "arbitrary_text", "native ", "NATIVE", "b5_had32\n"]) {
            const unsafe = makeEvent(2, "telemetry.note", {
                fused_q4_cpu_moe_swiglu: { down_encoding: bad },
            });
            expect(assessExportSensitivity([sessionStart, unsafe]).unrecognizedText).toBe(true);
        }

        const wrongParent = makeEvent(3, "telemetry.note", {
            other_block: { down_encoding: "native" },
        });
        expect(assessExportSensitivity([sessionStart, wrongParent]).unrecognizedText).toBe(true);
    });

    it("deep-clones cplm and fusedQ4CpuMoeSwiglu, invalidates LiveController stamp, and isolates multi-backend ProducersPanel rows", () => {
        const makeLiveHealth = (executed: number, maxPtrBytes: number, lexCsrBytes: number, q8Bytes = 0) =>
            parseHealth({
                instance_id: "inst-w15w",
                backends: [
                    {
                        name: "cpu-moe",
                        available: true,
                        capabilities: ["moe"],
                        runtime: {
                            diagnostics: {
                                fused_q4_cpu_moe_swiglu: {
                                    requested: true,
                                    effective: true,
                                    executed,
                                    fallback_reason: "",
                                    down_had32: false,
                                    down_encoding: "native",
                                    resident_bytes: 1557135360,
                                },
                                cplm: {
                                    q8_projection_bytes: q8Bytes,
                                    max_pointer_key_bytes: maxPtrBytes,
                                    resident_payload_bytes: lexCsrBytes,
                                },
                            },
                        },
                    },
                    {
                        name: "gpu-aux",
                        available: true,
                        capabilities: ["chat"],
                        runtime: {
                            diagnostics: {
                                fused_q4_cpu_moe_swiglu: {
                                    requested: true,
                                    effective: false,
                                    executed: false,
                                    fallback_reason: "gpu_offload_active",
                                },
                            },
                        },
                    },
                ],
                models: [],
            })!;

        const h1 = makeLiveHealth(45008, 2048, 65536, 0);
        const origBackend = h1.backends[0]!;
        const clonedBackend = cloneBackend(origBackend);
        expect(clonedBackend.runtime?.diagnostics?.cplm).toEqual(origBackend.runtime?.diagnostics?.cplm);
        expect(clonedBackend.runtime?.diagnostics?.cplm).not.toBe(origBackend.runtime?.diagnostics?.cplm);
        expect(clonedBackend.runtime?.diagnostics?.fusedQ4CpuMoeSwiglu).toEqual(origBackend.runtime?.diagnostics?.fusedQ4CpuMoeSwiglu);
        expect(clonedBackend.runtime?.diagnostics?.fusedQ4CpuMoeSwiglu).not.toBe(origBackend.runtime?.diagnostics?.fusedQ4CpuMoeSwiglu);
        clonedBackend.runtime!.diagnostics!.cplm!.maxPointerKeyBytes = 99999;
        clonedBackend.runtime!.diagnostics!.fusedQ4CpuMoeSwiglu!.executedCount = 1;
        expect(origBackend.runtime!.diagnostics!.cplm!.maxPointerKeyBytes).toBe(2048);
        expect(origBackend.runtime!.diagnostics!.fusedQ4CpuMoeSwiglu!.executedCount).toBe(45008);

        // Strict 1:1 multi-backend ProducersPanel isolation.
        const rows = producerBackendDiagnostics(makeConnection(h1))!;
        expect(rows).toEqual([
            ["cpu-moe fused Q4", `executed · 45008 calls · ${fmtBytes(1557135360)} · native`],
            ["cpu-moe CPLM Q8 proj", fmtBytes(0)],
            ["cpu-moe CPLM ptr keys", fmtBytes(2048)],
            ["cpu-moe CPLM lex CSR", fmtBytes(65536)],
            ["gpu-aux fused Q4", "fallback: gpu_offload_active"],
        ]);

        // LiveController healthByInstance stamp invalidation when counters/bytes change.
        const ctrl = new LiveController(new SessionStore(), {
            onAppend: () => undefined,
            onBeforeAddProducer: () => undefined,
            onEditFill: () => undefined,
            onRender: () => undefined,
            onQueueRender: () => undefined,
        });
        const conn = makeConnection(h1);
        Object.defineProperty(ctrl, "activeConnections", { get: () => [conn], configurable: true });

        const s1 = ctrl.healthByInstance().stamp;
        expect(s1).toContain("f:true/true/true//45008/1557135360/false/native");
        expect(s1).toContain("c:///////0/2048/65536");
        conn.health = makeLiveHealth(45120, 2048, 65536, 0);
        const s2 = ctrl.healthByInstance().stamp;
        expect(s2).not.toBe(s1);
        expect(s2).toContain("45120");

        conn.health = makeLiveHealth(45120, 4096, 65536, 0);
        const s3 = ctrl.healthByInstance().stamp;
        expect(s3).not.toBe(s2);

        conn.health = makeLiveHealth(45120, 4096, 131072, 0);
        const s4 = ctrl.healthByInstance().stamp;
        expect(s4).not.toBe(s3);

        conn.health = makeLiveHealth(45120, 4096, 131072, 4096);
        const s5 = ctrl.healthByInstance().stamp;
        expect(s5).not.toBe(s4);
    });
});

describe("Wave-15W Deliverable B: 4 wired occ==1 exported constants", () => {
    it("uses HEALTH_SNAPSHOT_MAX_AGE_MS on default timeout and healthSnapshotMaxAgeMs on custom timeout", async () => {
        expect(HEALTH_SNAPSHOT_MAX_AGE_MS).toBe(healthSnapshotMaxAgeMs(HEALTH_TIMEOUT_MS));

        const timeouts: number[] = [];
        const realSetTimeout = globalThis.setTimeout;
        const timeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: TimerHandler, ms?: number, ...args: unknown[]) => {
            if (typeof ms === "number" && ms >= 10_000) {
                timeouts.push(ms);
            }
            return realSetTimeout(fn, 1000 * 60 * 60, ...args);
        }) as typeof setTimeout);
        try {
            const fakeFetch = vi.fn(async () => new Response(JSON.stringify({ backends: [], models: [] }), { status: 200 }));
            const mgrDefault = new LiveConnectionManager(new SessionStore(), { fetch: fakeFetch as unknown as typeof fetch });
            const entry = {
                removed: false,
                connection: { identity: { instance_id: "i1" }, health: null, healthFresh: false },
                healthPoll: {
                    url: "http://127.0.0.1:19438/v1/sonder/health",
                    token: undefined,
                    inFlight: false,
                    timer: null,
                    expiryTimer: null,
                    failures: 0,
                    lastKey: "",
                    decided: true,
                    repollPending: false,
                },
                nodeRefresh: null,
            };
            Object.assign(mgrDefault as unknown as { active: unknown[] }, {});
            vi.spyOn(mgrDefault as unknown as { isOwnedActive: () => boolean }, "isOwnedActive").mockReturnValue(true);
            await (mgrDefault as unknown as { pollHealth: (e: unknown) => Promise<void> }).pollHealth(entry);
            expect(timeouts).toContain(HEALTH_SNAPSHOT_MAX_AGE_MS);
            clearTimeout(entry.healthPoll.expiryTimer!);

            timeouts.length = 0;
            const customTimeout = 1500;
            const mgrCustom = new LiveConnectionManager(new SessionStore(), {
                fetch: fakeFetch as unknown as typeof fetch,
                discoveryTimeoutMs: customTimeout,
            });
            vi.spyOn(mgrCustom as unknown as { isOwnedActive: () => boolean }, "isOwnedActive").mockReturnValue(true);
            entry.healthPoll.expiryTimer = null;
            await (mgrCustom as unknown as { pollHealth: (e: unknown) => Promise<void> }).pollHealth(entry);
            expect(timeouts).toContain(healthSnapshotMaxAgeMs(customTimeout));
            expect(healthSnapshotMaxAgeMs(customTimeout)).not.toBe(HEALTH_SNAPSHOT_MAX_AGE_MS);
            clearTimeout(entry.healthPoll.expiryTimer!);
        } finally {
            timeoutSpy.mockRestore();
        }
    });

    it("drives optional field validation from DISCOVERY_OPTIONAL_FIELDS and RESUME_OPTIONAL_FIELDS without rejecting extras", () => {
        expect(DISCOVERY_OPTIONAL_FIELDS).toEqual(["sampling_level", "text_capture", "links", "vocabularies"]);
        expect(RESUME_OPTIONAL_FIELDS).toEqual(["streams"]);

        const doc = validDiscovery();
        doc.sampling_level = "standard";
        doc.text_capture = "off";
        doc.links = { health: "/v1/sonder/health" };
        doc.vocabularies = { "sonder.runtime.events": 1 };
        doc.future_additive_field = { ok: true };
        (doc.resume as Record<string, unknown>).streams = {
            samples: { retained_events: 10, oldest_sequence: 1, next_sequence: 11 },
        };
        (doc.resume as Record<string, unknown>).future_resume_ext = true;
        expect(parseDiscovery(doc).ok).toBe(true);

        const bad = validDiscovery();
        bad.sampling_level = "bogus";
        bad.text_capture = 42;
        bad.links = { health: "" };
        bad.vocabularies = { "sonder.runtime.events": 0 };
        (bad.resume as Record<string, unknown>).streams = { samples: { retained_events: -1, oldest_sequence: "x", next_sequence: 0 } };
        const issues = validateDiscovery(bad);
        expect(issues.map((i) => i.path)).toEqual([
            "resume.streams.samples.retained_events",
            "resume.streams.samples.oldest_sequence",
            "sampling_level",
            "text_capture",
            "links.health",
            "vocabularies.sonder.runtime.events",
        ]);
    });

    it("runs built-in DIAGNOSTIC_CASES self-check strictly on-demand via diagnostics-builtin-selfcheck-btn", async () => {
        await withFakeDom(async (byId) => {
            for (const viewId of ["overview", "events", "3d", "xray3d", "diagnostics", "agents", "compare"]) {
                byId.set(`tab-${viewId}`, makeFakeEl("button", `tab-${viewId}`));
                const viewEl = makeFakeEl("div", `view-${viewId}`);
                viewEl.hidden = viewId !== "diagnostics";
                byId.set(`view-${viewId}`, viewEl);
            }
            byId.set("extra-panels", makeFakeEl("div", "extra-panels"));
            const diagEl = byId.get("view-diagnostics")!;

            const app = new ObservatoryApp(makeFakeEl("div", "app-root") as unknown as HTMLElement, [], { storage: null });
            const internals = app as unknown as {
                store: SessionStore;
                viewTabs: ViewTabsController;
            };
            internals.viewTabs.render("diagnostics", internals.store.events);

            const btn = diagEl.querySelector('[data-testid="diagnostics-builtin-selfcheck-btn"]');
            expect(btn).not.toBeNull();
            // Passive render must NOT run or display built-in self-check results.
            expect(diagEl.querySelector('[data-testid="diagnostics-builtin-selfcheck-result"]')).toBeNull();

            btn!.click();
            await new Promise((r) => setTimeout(r, 30));

            const result = diagEl.querySelector('[data-testid="diagnostics-builtin-selfcheck-result"]');
            expect(result).not.toBeNull();
            expect(result!.dataset.ok).toBe("true");
            expect(Number(result!.dataset.total)).toBe(DIAGNOSTIC_CASES.length);
            expect(Number(result!.dataset.passed)).toBe(DIAGNOSTIC_CASES.length);
            expect(result!.textContent).toBe(`Built-in rules: ${DIAGNOSTIC_CASES.length}/${DIAGNOSTIC_CASES.length} verified`);
        });
    });
});
