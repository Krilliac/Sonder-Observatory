import { describe, expect, it, vi } from "vitest";
import { analyzeSession, analyzeSessionAt, analysisIndexStats, CompareController } from "../src/compare";
import { analyzeSessionAtImmutable } from "../src/compare/summary";
import { diagnosticsAt, diagnosticsIndexStats } from "../src/diagnostics/indexed";
import { assessExportSensitivity } from "../src/export/sensitivity";
import { derivePipeline, derivePipelineAt, pipelineIndexStats } from "../src/inference3d/derive";
import { LiveIngestClient } from "../src/ingest/live/client";
import {
    MOE_ROUTING_TELEMETRY_SCHEMA,
    readRichgateSchema,
} from "../src/ingest/live/diagnosticsSchemas";
import {
    parseBackendPreemptionDiagnostics,
    parseDeviceHealthSnapshot,
    parseHealth,
    parseMoeRoutingTelemetry,
    parseNode,
    parseSuffixCostDiagnostics,
} from "../src/ingest/live/health";
import { LiveConnectionManager, type ProducerConnection } from "../src/ingest/live/manager";
import { openHttpStream, type SseCursorDiagnostic } from "../src/ingest/live/transports";
import type { OpenedRecording, RecentRecording } from "../src/integrations/desktop";
import { DesktopIntegration, type DesktopBridge } from "../src/integrations/desktopUi";
import type { ObservatoryEvent } from "../src/protocol/events";
import { metricsAt, verifyTokenMetricsParity } from "../src/query/metricsIndex";
import { createHistoryCheckpointQuery, type HistoryCheckpointStats } from "../src/query/historyCheckpoint";
import { ObservatoryApp } from "../src/renderer/app";
import { LiveController, type LiveTeardownDiagnostic } from "../src/renderer/liveController";
import { producerBackendDiagnostics } from "../src/renderer/producersPanel";
import { SVG_MAX_EVENTS, TimelineView } from "../src/renderer/timelineView";
import { SessionStore } from "../src/replay/session";

const LOWER_DIGEST = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const UPPER_DIGEST = "0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF";

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

class FakeElement {
    id = "";
    className = "";
    title = "";
    textContent: string | null = "";
    hidden = false;
    disabled = false;
    value = "";
    dataset: Record<string, string> = {};
    children: FakeElement[] = [];
    siblingsAfter: FakeElement[] = [];
    attrs: Record<string, string> = {};
    listeners: Record<string, ((ev: unknown) => void)[]> = {};
    constructor(readonly tag: string) {}
    setAttribute(k: string, v: string) {
        this.attrs[k] = v;
    }
    after(...els: FakeElement[]) {
        this.siblingsAfter.push(...els);
    }
    replaceChildren(...els: FakeElement[]) {
        this.children = els;
    }
    addEventListener(type: string, fn: (ev: unknown) => void) {
        (this.listeners[type] ??= []).push(fn);
    }
}

function fakeDesktopDoc() {
    const capture = new FakeElement("span");
    const label = new FakeElement("label");
    const input = new FakeElement("input");
    const byId: Record<string, FakeElement> = { "capture-badge": capture, "file-input": input };
    const doc = {
        createElement: (tag: string) => new FakeElement(tag),
        getElementById: (id: string) => byId[id] ?? null,
        querySelector: (sel: string) => (sel === 'label[for="file-input"]' ? label : null),
    };
    return { doc: doc as unknown as Document, capture, label, input };
}

function makeDesktopBridge(overrides: Partial<DesktopBridge> = {}): DesktopBridge {
    return {
        isDesktop: () => true,
        getLaunchInfo: async () => null,
        openRecordingNative: async () => null,
        listRecentRecordings: async () => [],
        openRecentRecordingText: async () => ({ label: "empty", text: "" }),
        clearRecentRecordings: async () => undefined,
        readGrantText: async () => ({ label: "empty", text: "" }),
        ...overrides,
    };
}

function makeEvent(
    seq: number,
    eventType = "request.started",
    attributes: Record<string, unknown> = {},
    overrides: Partial<ObservatoryEvent> = {},
): ObservatoryEvent {
    const ms = seq * 10;
    return {
        schema: "sonder.observatory.event/1",
        event_id: `w15k-${seq}-${eventType}`,
        sequence: seq,
        event_type: eventType,
        wall_time: new Date(Date.parse("2026-12-26T23:00:00.000Z") + ms).toISOString(),
        mono_ns: 1_000_000_000 + ms * 1_000_000,
        session_id: "w15k-session",
        producer: {
            name: "sonder-inference",
            version: "0.5.0",
            node_id: "node-a",
            instance_id: "inst-a",
            role: "inference",
            synthetic: true,
        },
        request_id: `req-${Math.max(1, Math.floor((seq + 1) / 2))}`,
        run_id: "run-1",
        model_instance_id: "model-a",
        attributes,
        ...overrides,
    };
}

function makeConnection(overrides: Partial<ProducerConnection> = {}): ProducerConnection {
    return {
        id: "conn-1",
        url: "http://127.0.0.1:11437",
        label: "inference",
        hasToken: false,
        streamUrl: "http://127.0.0.1:11437/sse",
        discovery: null,
        identity: {
            name: "sonder-inference",
            version: "0.5.0",
            node_id: "node-a",
            instance_id: "inst-a",
            role: "inference",
            synthetic: true,
        },
        health: null,
        healthFresh: true,
        node: null,
        status: {
            state: "open",
            url: "http://127.0.0.1:11437/sse",
            transport: "sse",
            loopback: true,
            warning: null,
            attempts: 1,
            reconnects: 0,
            retryInMs: null,
            lastEventId: null,
            resumeRequested: false,
            received: 0,
            appended: 0,
            dropped: 0,
            rejected: 0,
            buffered: 0,
            bufferCapacity: 1000,
            batches: 0,
            lastError: null,
        },
        ...overrides,
    };
}

/** Strict recursive equality: checks Object.is, prototypes, own-key order, and Map insertion order. */
function assertStrictParity(actual: unknown, expected: unknown, path = "$"): void {
    if (Object.is(actual, expected)) {
        return;
    }
    expect(typeof actual, `${path} typeof`).toBe(typeof expected);
    if (actual === null || expected === null || typeof actual !== "object" || typeof expected !== "object") {
        throw new Error(`${path}: expected ${String(expected)}, got ${String(actual)}`);
    }
    expect(Object.getPrototypeOf(actual), `${path} prototype`).toBe(Object.getPrototypeOf(expected));
    if (actual instanceof Map && expected instanceof Map) {
        const ak = [...actual.keys()];
        const ek = [...expected.keys()];
        expect(ak, `${path} Map key order`).toEqual(ek);
        for (const k of ek) {
            assertStrictParity(actual.get(k), expected.get(k), `${path}.get(${String(k)})`);
        }
        return;
    }
    if (actual instanceof Set && expected instanceof Set) {
        expect([...actual], `${path} Set order`).toEqual([...expected]);
        return;
    }
    if (Array.isArray(actual) && Array.isArray(expected)) {
        expect(actual.length, `${path}.length`).toBe(expected.length);
        for (let i = 0; i < expected.length; i += 1) {
            assertStrictParity(actual[i], expected[i], `${path}[${i}]`);
        }
        return;
    }
    const ak = Object.keys(actual as Record<string, unknown>);
    const ek = Object.keys(expected as Record<string, unknown>);
    expect(ak, `${path} own-key order`).toEqual(ek);
    for (const k of ek) {
        assertStrictParity(
            (actual as Record<string, unknown>)[k],
            (expected as Record<string, unknown>)[k],
            `${path}.${k}`,
        );
    }
}

function makeRichSessionEvents(count: number): ObservatoryEvent[] {
    const events: ObservatoryEvent[] = [];
    for (let i = 1; i <= count; i += 1) {
        const reqIdx = Math.floor((i - 1) / 4) + 1;
        const phase = (i - 1) % 4;
        const rid = `r-${reqIdx}`;
        if (phase === 0) {
            events.push(
                makeEvent(i, "request.started", {
                    model: reqIdx % 2 === 0 ? "qwen-b" : "qwen-a",
                    prompt_tokens: 16,
                    text_capture: "none",
                }, { request_id: rid, run_id: `run-${(reqIdx % 3) + 1}` }),
            );
        } else if (phase === 1) {
            events.push(
                makeEvent(i, "inference.token.generated", {
                    index: 0,
                    tokens: 1,
                    probability: 0.75,
                    cplm_copy_gate: 0.42,
                }, { request_id: rid, run_id: `run-${(reqIdx % 3) + 1}` }),
            );
        } else if (phase === 2) {
            events.push(
                makeEvent(i, "inference.sampling.candidates", {
                    index: 0,
                    probability_basis: "softmax",
                    cplm_copy_gate: 0.42,
                    candidates: [
                        { token_id: 1, probability: 0.75 },
                        { token_id: 2, probability: 0.25 },
                    ],
                }, { request_id: rid, run_id: `run-${(reqIdx % 3) + 1}` }),
            );
        } else {
            events.push(
                makeEvent(i, "request.completed", {
                    model: reqIdx % 2 === 0 ? "qwen-b" : "qwen-a",
                    completion_tokens: 8,
                    total_ms: 40,
                    ttft_ms: 10,
                }, { request_id: rid, run_id: `run-${(reqIdx % 3) + 1}` }),
            );
        }
    }
    return events;
}

describe("Wave 15K — Pillar A: Daybreak lane02 fixes + lane07 wire polish", () => {
    it("OBS-OPEN-01: drops stale recording open and cancels stale stream after epoch advance", async () => {
        const openedLabels: string[] = [];
        const cancelSpy = vi.fn(async () => undefined);
        const openA = deferred<OpenedRecording>();
        const openB = deferred<OpenedRecording>();
        let call = 0;
        const { doc } = fakeDesktopDoc();
        const ui = new DesktopIntegration(
            {
                openRecordingText: (_text, label) => openedLabels.push(label),
                openRecordingStream: (_stream, label) => openedLabels.push(`stream:${label}`),
            },
            doc,
            makeDesktopBridge({
                openRecentRecordingText: () => (++call === 1 ? openA.promise : openB.promise),
            }),
        );
        await ui.mount();
        const pA = ui.openRecent("rec-a");
        const pB = ui.openRecent("rec-b");
        openB.resolve({ label: "B", text: "{}" });
        await pB;
        const staleStream = { cancel: cancelSpy } as unknown as ReadableStream<Uint8Array>;
        openA.resolve({ label: "A", stream: staleStream });
        await pA;
        expect(openedLabels).toEqual(["B"]);
        expect(cancelSpy).toHaveBeenCalledTimes(1);
    });

    it("OBS-OPEN-01: drops stale recording after stream text decoding if epoch advances mid-decode", async () => {
        const openedLabels: string[] = [];
        const gate = deferred<void>();
        const stream = new ReadableStream<Uint8Array>({
            async start(controller) {
                controller.enqueue(new TextEncoder().encode("{\"ok\":true}"));
                await gate.promise;
                controller.close();
            },
        });
        const { doc } = fakeDesktopDoc();
        const ui = new DesktopIntegration(
            { openRecordingText: (_text, label) => openedLabels.push(label) },
            doc,
            makeDesktopBridge({
                openRecentRecordingText: async (id) =>
                    id === "rec-a" ? { label: "A", stream } : { label: "B", text: "{}" },
            }),
        );
        await ui.mount();
        const pA = ui.openRecent("rec-a");
        await Promise.resolve();
        const pB = ui.openRecent("rec-b");
        await pB;
        gate.resolve();
        await pA;
        expect(openedLabels).toEqual(["B"]);
    });

    it("OBS-RECENT-01: rejects out-of-order refreshRecent response and catch status at same previewEpoch", async () => {
        const listA = deferred<RecentRecording[]>();
        const listB = deferred<RecentRecording[]>();
        let call = 0;
        const { doc } = fakeDesktopDoc();
        const ui = new DesktopIntegration(
            { openRecordingText: () => undefined },
            doc,
            makeDesktopBridge({
                listRecentRecordings: () => {
                    call += 1;
                    if (call === 1) return Promise.resolve([]);
                    return call === 2 ? listA.promise : listB.promise;
                },
            }),
        );
        await ui.mount();
        const pA = ui.refreshRecent();
        const pB = ui.refreshRecent();
        listB.resolve([{ id: "b", name: "Newer B", kind: "file", available: true }]);
        await pB;
        listA.reject(new Error("stale failure"));
        await pA;
        const statusEl = (doc.getElementById("capture-badge") as unknown as FakeElement | null);
        expect(statusEl).not.toBeNull();
        const select = (ui as unknown as { recent: FakeElement }).recent;
        expect(select.children.some((c) => c.value === "b")).toBe(true);
        const status = (ui as unknown as { status: FakeElement | null }).status;
        expect(status?.textContent ?? "").not.toContain("stale failure");
    });

    it("OBS-NODE-01: manager discards null-instanceId node across rollover and nodeByInstance refuses null key", async () => {
        const pendingNode = deferred<Response>();
        let nodeCalls = 0;
        const manager = new LiveConnectionManager(new SessionStore(), {
            fetch: async (url) => {
                const u = String(url);
                if (u.endsWith("/.well-known/sonder-telemetry")) {
                    return new Response(
                        JSON.stringify({
                            schema: "sonder.telemetry.discovery/1",
                            producer: { name: "sonder-inference", version: "0.5.0", node_id: "node-a", instance_id: "inst-a" },
                            streams: { sse: "http://127.0.0.1:11437/sse" },
                            links: { node: "http://127.0.0.1:11437/v1/sonder/node" },
                        }),
                        { status: 200, headers: { "content-type": "application/json" } },
                    );
                }
                if (u.endsWith("/v1/sonder/node")) {
                    nodeCalls += 1;
                    if (nodeCalls === 1) return pendingNode.promise;
                    return new Response(
                        JSON.stringify({ schema: "sonder.inference.node/1", node_id: "node-b", instance_id: "inst-b", gpus: [] }),
                        { status: 200, headers: { "content-type": "application/json" } },
                    );
                }
                return new Response("", { status: 200, headers: { "content-type": "text/event-stream" } });
            },
        });
        const entry = {
            removed: false,
            connection: makeConnection({ identity: { name: "sonder-inference", version: "0.5.0", node_id: "node-a", instance_id: "inst-a", role: "inference", synthetic: false }, node: null }),
            nodeRefresh: { url: "http://127.0.0.1:11437/v1/sonder/node", token: undefined, inFlight: false, pollsSinceRefresh: 0, repollPending: true },
        };
        const refreshPromise = (manager as unknown as { refreshNode(e: typeof entry): Promise<void> }).refreshNode(entry);
        // Rollover occurs while fetch is in flight.
        entry.connection.identity!.instance_id = "inst-b";
        pendingNode.resolve(
            new Response(
                JSON.stringify({ schema: "sonder.inference.node/1", node_id: "node-a", gpus: [] }),
                { status: 200, headers: { "content-type": "application/json" } },
            ),
        );
        await refreshPromise;
        await new Promise((r) => setTimeout(r, 10));
        expect(nodeCalls).toBe(2);
        expect(entry.connection.node?.instanceId).toBe("inst-b");

        const ctrl = new LiveController(new SessionStore(), {
            onAppend: () => undefined,
            onBeforeAddProducer: () => undefined,
            onEditFill: () => undefined,
            onRender: () => undefined,
            onQueueRender: () => undefined,
        });
        (ctrl as unknown as { activeConnections: ProducerConnection[] }).activeConnections = [
            makeConnection({
                identity: { name: "sonder-inference", version: "0.5.0", node_id: "node-b", instance_id: "inst-b", role: "inference", synthetic: false },
                node: {
                    schema: "sonder.inference.node/1",
                    nodeId: "node-a",
                    instanceId: null,
                    platform: null,
                    version: null,
                    synthetic: false,
                    gpus: [],
                    combinedGpuVramMib: null,
                    gpuPool: null,
                    capabilities: {},
                    backends: [],
                    models: [],
                },
            }),
        ];
        expect(ctrl.nodeByInstance().map.size).toBe(0);
    });

    it("lane07 wire polish: 12f_decl richgate + scoped richgate_sha256, MoE truncation, null/0µs preemption, suffix_cost, and device_health", () => {
        expect(readRichgateSchema("contextual_richgate_12f_decl_v1")).toBe("contextual_richgate_12f_decl_v1");
        const parsed = parseHealth({
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: ["chat"],
                    runtime: {
                        diagnostics: {
                            cplm: {
                                richgate_active: true,
                                richgate_schema: "contextual_richgate_12f_decl_v1",
                                richgate_sha256: LOWER_DIGEST,
                            },
                            moe_routing_telemetry: {
                                schema: MOE_ROUTING_TELEMETRY_SCHEMA,
                                offload_active: true,
                                total_routes: 100,
                                hit_rate: 0.75,
                                truncated: true,
                                omitted_layers: 6,
                                omitted_experts: 2,
                                layers: [],
                            },
                            preemption: {
                                active_preemptions: 0,
                                preemption_spills: 0,
                                preemption_recomputes: 0,
                                completed_preemptions: 0,
                                last_preemption_used_spill: false,
                                last_preemption_recompute_cost_us: 0,
                            },
                            suffix_cost: {
                                baseline_ms_per_tok: 12.5,
                                suffix_ms_per_tok: 9.25,
                                baseline_samples: 0,
                                suffix_samples: 4,
                                regression_count: 2,
                                cost_paused: true,
                            },
                        },
                    },
                },
            ],
            models: [],
            device_health: {
                device: "Vulkan0",
                healthy: false,
                reason: "timeout",
                raw_status: -3,
                fault_count: 2,
                overflow_latched: true,
            },
        })!;
        const diag = parsed.backends[0]!.runtime!.diagnostics!;
        expect(diag.cplm?.richgateSchema).toBe("contextual_richgate_12f_decl_v1");
        expect(diag.cplm?.richgateSha256).toBe(LOWER_DIGEST);
        expect(diag.moeRoutingTelemetry?.truncated).toBe(true);
        expect(diag.moeRoutingTelemetry?.omittedLayers).toBe(6);
        expect(diag.moeRoutingTelemetry?.omittedExperts).toBe(2);
        expect(diag.suffixCost).toEqual({
            baselineMsPerTok: 12.5,
            suffixMsPerTok: 9.25,
            baselineSamples: 0,
            suffixSamples: 4,
            regressionCount: 2,
            costPaused: true,
        });
        expect(parsed.deviceHealth?.overflowLatched).toBe(true);

        const badDigest = parseHealth({
            backends: [{ name: "llamacpp", available: true, capabilities: [], runtime: { diagnostics: { cplm: { richgate_sha256: UPPER_DIGEST } } } }],
            models: [],
        })!;
        expect(badDigest.backends[0]?.runtime?.diagnostics?.cplm?.richgateSha256).toBeUndefined();

        const rows = new Map(producerBackendDiagnostics(makeConnection({ health: parsed }))!);
        expect(rows.get("richgate")).toBe("12f_decl");
        expect(rows.get("richgate digest")).toBe(`${LOWER_DIGEST.slice(0, 12)}…`);
        expect(rows.get("MoE routing")).toContain("truncated (6L/2E)");
        expect(rows.get("phys preempt")).not.toContain("last recompute");
        expect(rows.get("suffix cost")).not.toContain("base ");
        expect(rows.get("suffix cost")).toContain("suffix 9.25ms/tok");
        expect(rows.get("suffix cost")).toContain("2 regress");
        expect(rows.get("suffix cost")).toContain("paused");
        expect(rows.get("device health")).toContain("Vulkan0 unhealthy · 2 faults · overflow latched · timeout");

        // Real measured 0µs when completed_preemptions > 0 MUST still be rendered.
        const realZero = parseHealth({
            backends: [{
                name: "llamacpp",
                available: true,
                capabilities: [],
                runtime: {
                    diagnostics: {
                        preemption: {
                            active_preemptions: 0,
                            preemption_spills: 0,
                            preemption_recomputes: 1,
                            completed_preemptions: 1,
                            last_preemption_used_spill: false,
                            last_preemption_recompute_cost_us: 0,
                        },
                    },
                },
            }],
            models: [],
        })!;
        expect(new Map(producerBackendDiagnostics(makeConnection({ health: realZero }))!).get("phys preempt")).toContain("last recompute 0µs");

        // Null last_preemption_* handled cleanly.
        expect(parseBackendPreemptionDiagnostics({ active_preemptions: 0, last_preemption_recompute_cost_us: null, last_preemption_spill_cost_us: null, last_preemption_used_spill: null })).not.toBeNull();
        expect(parseMoeRoutingTelemetry({ schema: MOE_ROUTING_TELEMETRY_SCHEMA, offload_active: false, truncated: true, omitted_layers: -1, omitted_experts: 3 })?.omittedLayers).toBeUndefined();
        expect(parseSuffixCostDiagnostics({ baseline_samples: 0, suffix_samples: 0, regression_count: 0, cost_paused: "no" })).toBeNull();
        expect(parseDeviceHealthSnapshot({ device: "", healthy: true, fault_count: 0 })).toBeNull();
        expect(parseNode({ schema: "sonder.inference.node/1", device_health: { device: "Vulkan0", healthy: true, fault_count: 0 } })?.deviceHealth?.device).toBe("Vulkan0");

        // Sensitivity scoping for richgate_sha256: lowercase 64-hex under cplm passes; outside cplm or malformed requires confirm.
        const baseDecl = makeEvent(0, "session.started", { text_capture: "none" });
        const validEvent = makeEvent(1, "inference.decode.completed", {
            cplm: { richgate_schema: "contextual_richgate_12f_decl_v1", richgate_sha256: LOWER_DIGEST },
        });
        expect(assessExportSensitivity([baseDecl, validEvent]).sensitive).toBe(false);
        const badScope = makeEvent(2, "inference.decode.completed", { richgate_sha256: LOWER_DIGEST });
        expect(assessExportSensitivity([baseDecl, badScope]).sensitive).toBe(true);
        const badHex = makeEvent(3, "inference.decode.completed", { cplm: { richgate_sha256: UPPER_DIGEST } });
        expect(assessExportSensitivity([baseDecl, badHex]).sensitive).toBe(true);
        const paddedHex = makeEvent(4, "inference.decode.completed", { cplm: { richgate_sha256: ` ${LOWER_DIGEST} ` } });
        expect(assessExportSensitivity([baseDecl, paddedHex]).sensitive).toBe(true);
    });
});

describe("Wave 15K — Pillar B: Pipeline CoW + lazy-built Segmented Compare", () => {
    it("retains unchanged ridge memo identity and blocks mutation of published maps", () => {
        const store = new SessionStore();
        store.reset("live", "ridge-publication");
        store.append(makeRichSessionEvents(3));
        const first = derivePipelineAt(store.events);
        const firstStats = pipelineIndexStats()!;
        const key = first.tokenRidgeKey!;
        const source = first.tokenRidgeSources.get(key)!;
        const originalRows = JSON.stringify(first.tokenRidge);
        expect(first.tokenRidge).toHaveLength(1);

        store.append([makeEvent(4, "diagnostic.heartbeat", {}, { request_id: "r-1" })]);
        const second = derivePipelineAt(store.events);
        const secondStats = pipelineIndexStats()!;
        expect(secondStats.builds).toBe(firstStats.builds);
        expect(secondStats.transfers).toBeGreaterThan(firstStats.transfers);
        expect(second.tokenRidge).toBe(first.tokenRidge);
        expect(second.tokenRidgeSources.get(key)).toBe(source);

        const assertReadOnly = (map: ReadonlyMap<string, unknown>): void => {
            const writable = map as Map<string, unknown>;
            const size = map.size;
            expect(Object.getPrototypeOf(map)).toBe(Map.prototype);
            expect(Object.isFrozen(map)).toBe(true);
            expect(() => writable.set("mutation", {})).toThrow(TypeError);
            expect(() => writable.delete("mutation")).toThrow(TypeError);
            expect(() => writable.clear()).toThrow(TypeError);
            expect(() => Map.prototype.set.call(map, "borrowed", {})).toThrow(TypeError);
            map.forEach((value, entryKey, callbackMap) => {
                expect(callbackMap).toBe(map);
                expect(map.get(entryKey)).toBe(value);
                expect(Object.isFrozen(value)).toBe(true);
            });
            expect(map.size).toBe(size);
        };
        for (const map of [first.tokenRidgeSources, second.tokenRidgeSources,
            first.tokenRidgeFacts, second.tokenRidgeFacts, source.entries]) {
            assertReadOnly(map);
        }
        expect(() => { source.requestId = "changed"; }).toThrow(TypeError);

        store.append([makeEvent(5, "inference.sampling.candidates", {
            index: 0,
            probability_basis: "softmax",
            candidates: [{ token_id: 1, probability: 0.6 }, { token_id: 2, probability: 0.4 }],
        }, { request_id: "r-1" })]);
        const changed = derivePipelineAt(store.events);
        expect(changed.tokenRidgeSources.get(key)).not.toBe(source);
        expect(changed.tokenRidge).not.toBe(first.tokenRidge);
        expect(changed.tokenRidge[0]!.probabilities[0]).toBe(0.6);
        expect(JSON.stringify(first.tokenRidge)).toBe(originalRows);
        assertStrictParity(changed, derivePipeline(store.events));
    });

    it("maintains strict Object.is, key-order, prototype, and Map-order parity across cold, +2, +80, scrub, rewind, eviction, and reset", () => {
        const store = new SessionStore({ maxLiveEvents: 1000 });
        store.reset("live", "live-test");
        const initial = makeRichSessionEvents(600);
        store.append(initial);
        const coldPipe = derivePipeline(store.events);
        assertStrictParity(derivePipelineAt(store.events), coldPipe);
        assertStrictParity(analyzeSessionAt(store.events), analyzeSession(store.events));

        // +2 and +80 extensions
        store.append(makeRichSessionEvents(602).slice(600));
        assertStrictParity(derivePipelineAt(store.events), derivePipeline(store.events));
        assertStrictParity(analyzeSessionAt(store.events), analyzeSession(store.events));

        store.append(makeRichSessionEvents(682).slice(602));
        assertStrictParity(derivePipelineAt(store.events), derivePipeline(store.events));
        assertStrictParity(analyzeSessionAt(store.events), analyzeSession(store.events));

        // Scrub / rewind checks
        for (const prefix of [250, 12, 480, 682]) {
            assertStrictParity(derivePipelineAt(store.events, prefix), derivePipeline(store.events.slice(0, prefix)));
            assertStrictParity(analyzeSessionAt(store.events, prefix), analyzeSession(store.events.slice(0, prefix)));
            assertStrictParity(diagnosticsAt(store.events, prefix), analyzeSession(store.events.slice(0, prefix)).findings);
        }

        // Strict-mode freeze on published CoW pipeline records.
        const snap = derivePipelineAt(store.events);
        expect(Object.isFrozen(snap.requests[0])).toBe(true);
        expect(Object.isFrozen(snap.tokenRidge[0] ?? {})).toBe(true);

        // Retention eviction
        store.append(makeRichSessionEvents(1250).slice(682));
        expect(store.droppedByRetention).toBeGreaterThan(0);
        assertStrictParity(derivePipelineAt(store.events), derivePipeline(store.events));
        assertStrictParity(analyzeSessionAt(store.events), analyzeSession(store.events));

        // Reset
        store.reset("file", "fresh.ndjson");
        store.append(makeRichSessionEvents(40));
        assertStrictParity(derivePipelineAt(store.events), derivePipeline(store.events));
        assertStrictParity(analyzeSessionAt(store.events), analyzeSession(store.events));

        // CompareController immutable publication parity
        const cc = new CompareController();
        cc.setRecording("a", store.events, "base");
        cc.setCurrent(store.events);
        expect(cc.analysis("a")?.eventCount).toBe(40);
        expect(Object.isFrozen(cc.analysis("a"))).toBe(true);
        expect(Object.isFrozen(analyzeSessionAtImmutable(store.events))).toBe(true);
    });

    it("builds Compare/Diagnostics 64-checkpoint table lazily on first scrub/rewind, not on cold load or tail extensions", () => {
        const store = new SessionStore();
        const events = makeRichSessionEvents(4500);
        store.append(events);
        const diagBefore = diagnosticsIndexStats() as HistoryCheckpointStats;
        const analysisBefore = analysisIndexStats() as HistoryCheckpointStats;

        // Real analyzeSessionAt + diagnosticsAt cold load skips intermediate forks (checkpoints === 1).
        analyzeSessionAt(store.events, 4500);
        expect((analysisIndexStats() as HistoryCheckpointStats).checkpoints).toBe(1);
        expect((diagnosticsIndexStats() as HistoryCheckpointStats).checkpoints).toBe(1);

        // +2 tail extension before first scrub keeps checkpoint table empty (only slot 0).
        store.append(makeRichSessionEvents(4502).slice(4500));
        analyzeSessionAt(store.events, 4502);
        expect((analysisIndexStats() as HistoryCheckpointStats).checkpoints).toBe(1);
        expect((diagnosticsIndexStats() as HistoryCheckpointStats).checkpoints).toBe(1);

        // First scrub/rewind lazily builds checkpoints and restores from them.
        analyzeSessionAt(store.events, 2100);
        const analysisAfterScrub = analysisIndexStats() as HistoryCheckpointStats;
        const diagAfterScrub = diagnosticsIndexStats() as HistoryCheckpointStats;
        expect(analysisAfterScrub.checkpoints).toBeGreaterThan(1);
        expect(diagAfterScrub.checkpoints).toBeGreaterThan(1);
        expect(analysisAfterScrub.restores).toBeGreaterThan(analysisBefore.restores);
        expect(diagAfterScrub.restores).toBeGreaterThan(diagBefore.restores);

        interface CounterIndex {
            count: number;
            apply(): void;
            report(): number;
            fork(): CounterIndex;
        }
        const mk = (c: number): CounterIndex => ({
            count: c,
            apply() {
                this.count += 1;
            },
            report() {
                return this.count;
            },
            fork() {
                return mk(this.count);
            },
        });
        const q = createHistoryCheckpointQuery<void, number, CounterIndex>(
            () => mk(0),
            { stride: 2048, maxCheckpoints: 64, lazyCheckpoints: true },
        );
        expect(q.read(store.events, 4500, undefined)).toBe(4500);
        expect(q.stats.checkpoints).toBe(1);
        expect(q.read(store.events, 4502, undefined)).toBe(4502);
        expect(q.stats.checkpoints).toBe(1);
        expect(q.read(store.events, 2100, undefined)).toBe(2100);
        expect(q.stats.checkpoints).toBeGreaterThan(1);
        expect(q.stats.restores).toBe(1);
    });
});

describe("Wave 15K — Pillar C: All 4 Wave-7 Observatory orphans", () => {
    it("Orphan #6: LiveController.lastTeardownError projects bounded generation-keyed category without leaking raw text", async () => {
        const diagnostics: LiveTeardownDiagnostic[] = [];
        const ctrl = new LiveController(new SessionStore(), {
            onAppend: () => undefined,
            onBeforeAddProducer: () => undefined,
            onEditFill: () => undefined,
            onRender: () => undefined,
            onQueueRender: () => undefined,
            onTeardownDiagnostic: (d) => diagnostics.push(d),
        });
        const mgr = (ctrl as unknown as { manager: { remove(id: string): Promise<ProducerConnection | undefined> } }).manager;
        mgr.remove = async () => {
            throw new Error("SECRET_TRANSPORT_ERROR conn-secret-99");
        };
        await ctrl.disconnectProducer("conn-secret-99");
        expect(ctrl.lastTeardownError).toContain("SECRET_TRANSPORT_ERROR");
        expect(ctrl.teardownStatus.category).toBe("teardown_failed");
        expect(JSON.stringify(ctrl.teardownStatus)).not.toContain("SECRET_TRANSPORT_ERROR");
        expect(JSON.stringify(ctrl.teardownStatus)).not.toContain("conn-secret-99");

        // Subsequent clean teardown clears category back to "none".
        mgr.remove = async () => undefined;
        await ctrl.disconnectProducer("conn-clean");
        expect(ctrl.teardownStatus.category).toBe("none");

        // Reset advances generation and clears.
        const prevGen = ctrl.teardownStatus.generation;
        ctrl.resetTeardownDiagnostic();
        expect(ctrl.teardownStatus.generation).toBeGreaterThan(prevGen);
        expect(ctrl.teardownStatus.category).toBe("none");
        expect(diagnostics.length).toBeGreaterThanOrEqual(3);

        // Stale in-flight teardown rejection settling after resetTeardownDiagnostic must NOT re-dirty new generation.
        const staleRemove = deferred<ProducerConnection | undefined>();
        mgr.remove = () => staleRemove.promise;
        const staleDisconnect = ctrl.disconnectProducer("conn-stale");
        ctrl.resetTeardownDiagnostic();
        const freshGen = ctrl.teardownStatus.generation;
        staleRemove.reject(new Error("STALE_TEARDOWN_BOOM"));
        await staleDisconnect;
        expect(ctrl.teardownStatus).toEqual({ generation: freshGen, category: "none" });
        expect(ctrl.lastTeardownError).toBeNull();

        // Connect failure in addProducer must NOT stamp teardown_failed onto teardownStatus.
        const mgrAdd = mgr as unknown as { add(input: unknown): Promise<ProducerConnection> };
        mgrAdd.add = () => {
            throw new Error("CONNECT_FAIL");
        };
        ctrl.addProducer({ url: "http://127.0.0.1:11437/sse" });
        expect(ctrl.lastTeardownError).toContain("CONNECT_FAIL");
        expect(ctrl.teardownStatus.category).toBe("none");
    });

    it("Orphan #11: verifyTokenMetricsParity compares computeTokenMetrics against indexed publishTokenMetrics without mutating inputs", () => {
        const store = new SessionStore();
        store.append([
            makeEvent(1, "request.started", {}, { request_id: "backend-req" }),
            makeEvent(2, "inference.token.generated", { tokens: 1 }, { request_id: "backend-req" }),
            makeEvent(3, "request.completed", { completion_tokens: 12 }, { request_id: "backend-req" }),
            makeEvent(4, "request.started", {}, { request_id: "chunk-req" }),
            makeEvent(5, "inference.token.generated", { unit: "chunk", text: "hi" }, { request_id: "chunk-req" }),
            makeEvent(6, "request.started", {}, { request_id: "open-req" }),
            makeEvent(7, "inference.token.generated", { tokens: 2 }, { request_id: "open-req" }),
            makeEvent(8, "inference.token.generated", { tokens: 3 }, { request_id: null }),
        ]);
        const before = metricsAt(store.events);
        const full = verifyTokenMetricsParity(store.events);
        expect(full).toEqual({ ok: true, eventCount: 8, mismatchedFields: [] });
        const prefix = verifyTokenMetricsParity(store.events, 5, 5);
        expect(prefix).toEqual({ ok: true, eventCount: 5, mismatchedFields: [] });
        expect(metricsAt(store.events)).toEqual(before);
    });

    it("Orphan #15: openHttpStream reads SseParser.currentLastEventId and emits bounded cursor diagnostic before reset", async () => {
        const seen: SseCursorDiagnostic[] = [];
        const sseBody = "id: secret-opaque-42\n\n";
        openHttpStream(
            // Supply a prior request.lastEventId while getAcceptedLastEventId explicitly returns null:
            // must NOT coalesce null -> request.lastEventId via ??.
            { url: "http://127.0.0.1:9/sse", kind: "sse", lastEventId: "secret-opaque-42", resumeParam: "last_event_id" },
            {
                onOpen: () => undefined,
                onPayload: () => undefined,
                onInvalidFrame: () => undefined,
                onRetryHint: () => undefined,
                getAcceptedLastEventId: () => null,
                onCursorDiagnostic: (state) => seen.push(state),
                onClose: () => undefined,
                waitForCapacity: async () => undefined,
            },
            async () =>
                new Response(sseBody, {
                    status: 200,
                    headers: { "content-type": "text/event-stream" },
                }),
        );
        await new Promise((r) => setTimeout(r, 20));
        expect(seen).toEqual(["parser_ahead"]);

        const seenAgrees: SseCursorDiagnostic[] = [];
        const client = new LiveIngestClient({
            url: "http://127.0.0.1:9/sse",
            discover: false,
            transport: "sse",
            reconnect: false,
            sink: { append: () => undefined },
            fetch: async () =>
                new Response(`id: inst-1-5\ndata: ${JSON.stringify(makeEvent(1, "request.started"))}\n\n`, {
                    status: 200,
                    headers: { "content-type": "text/event-stream" },
                }),
        });
        expect(client.lastCursorDiagnostic).toBeNull();
        client.start();
        await new Promise((r) => setTimeout(r, 30));
        expect(client.lastCursorDiagnostic).toBe("agrees");
        client.stop();

        // Absent ID -> "absent"
        openHttpStream(
            { url: "http://127.0.0.1:9/sse", kind: "sse", lastEventId: null, resumeParam: "last_event_id" },
            {
                onOpen: () => undefined,
                onPayload: () => undefined,
                onInvalidFrame: () => undefined,
                onRetryHint: () => undefined,
                onCursorDiagnostic: (state) => seenAgrees.push(state),
                onClose: () => undefined,
                waitForCapacity: async () => undefined,
            },
            async () => new Response(": keepalive\n\n", { status: 200, headers: { "content-type": "text/event-stream" } }),
        );
        await new Promise((r) => setTimeout(r, 20));
        expect(seenAgrees).toEqual(["absent"]);
    });

    it("Orphan #16: TimelineView.currentMode and ObservatoryApp.developerRenderDiagnostics track SVG <-> Canvas threshold and reset", () => {
        const container = {
            clientWidth: 800,
            replaceChildren: () => undefined,
            querySelector: () => null,
        } as unknown as HTMLElement;
        const origDocument = globalThis.document;
        const origGetComputedStyle = globalThis.getComputedStyle;
        const timelineEl = { dataset: { timelineMode: "canvas" } };
        (globalThis as unknown as { getComputedStyle: unknown }).getComputedStyle = () => ({
            getPropertyValue: () => "",
        });
        (globalThis as unknown as { document: unknown }).document = {
            getElementById: (id: string) => (id === "timeline" ? timelineEl : null),
            createElement: () => ({
                addEventListener: () => undefined,
                setAttribute: () => undefined,
                append: () => undefined,
                replaceChildren: () => undefined,
                getContext: () => null,
                width: 0,
                height: 0,
                style: {},
                className: "",
            }),
            createElementNS: () => ({
                addEventListener: () => undefined,
                setAttribute: () => undefined,
                append: () => undefined,
                replaceChildren: () => undefined,
                textContent: "",
            }),
        };
        try {
            const view = new TimelineView(container, () => undefined);
            expect(view.currentMode).toBeNull();
            const small = makeRichSessionEvents(20);
            view.render({ events: small, cursorRel: 0, requests: [], selectedId: null, highlighted: new Set() });
            expect(view.currentMode).toBe("svg");

            const large = makeRichSessionEvents(SVG_MAX_EVENTS + 4);
            view.render({ events: large, cursorRel: 0, requests: [], selectedId: null, highlighted: new Set() });
            expect(view.currentMode).toBe("canvas");

            view.render({ events: small, cursorRel: 0, requests: [], selectedId: null, highlighted: new Set() });
            expect(view.currentMode).toBe("svg");

            const app = new ObservatoryApp(container);
            expect(app.developerRenderDiagnostics.timelineMode).toBe("unrendered");
            (app as unknown as { timelineMode: string }).timelineMode = "canvas";
            (app as unknown as { render: () => void }).render = () => undefined;
            (app as unknown as { rebuildCursor: () => void }).rebuildCursor = () => undefined;
            (app as unknown as { setFollow: () => void }).setFollow = () => undefined;
            (app as unknown as { cursor: { seek: () => void; durationNs: number } }).cursor = { seek: () => undefined, durationNs: 0 };
            (app as unknown as { applyLoaded: (l: unknown, s: string, label: string) => void }).applyLoaded(
                { events: small, manifest: null, truncated: null, rejected: [], rejectedTotal: 0 },
                "file",
                "replacement.ndjson",
            );
            expect(app.developerRenderDiagnostics.timelineMode).toBe("unrendered");
            expect(timelineEl.dataset.timelineMode).toBe("unrendered");
        } finally {
            (globalThis as unknown as { document: unknown }).document = origDocument;
            (globalThis as unknown as { getComputedStyle: unknown }).getComputedStyle = origGetComputedStyle;
        }
    });
});
