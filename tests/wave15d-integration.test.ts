/**
 * Wave-15D verification suite:
 *   1. Daybreak `wave18/lane01` OBS-1 (duplicate-ID highSequence cardinality leak)
 *      and OBS-2 (flushBeforeRead / flushBeforeReadAsync draining owned LiveIngestClient buffers)
 *   2. `wave18/lane06` incremental metricsAt, topologyAt / topologyTimelineAt,
 *      and sparse xray3dStampAt / xray3dAt / xray3dViewAt parity + mutation isolation + caps
 *   3. `wave18/lane08` cross-repo backend runtime diagnostics parsing (health.ts),
 *      sensitivity.ts closed fallback_reason & receipt digest allowlists,
 *      sharedPrefix / Inspector CPLM lex_receipt_sha256 rendering,
 *      Wave-3 Rank #7 connectedProducerUrls wiring,
 *      Wave-3 Rank #8 prefillDecodeIndexStats & sharedPrefixIndexStats diagnostics boundary
 */
import { describe, expect, it, vi } from "vitest";
import { renderFindingsPanel, sanitizeDiagnosticIndexStat } from "../src/diagnostics";
import { FindingsController } from "../src/diagnostics/controller";
import { buildReport, buildReportAt } from "../src/export/report";
import { assessExportSensitivity } from "../src/export/sensitivity";
import {
    LiveConnectionManager,
    connectCoalescedLiveSession,
    createCoalescedLiveSink,
} from "../src/ingest/live";
import { parseHealth } from "../src/ingest/live/health";
import { renderInspector } from "../src/inspector/inspector";
import type { ObservatoryEvent } from "../src/protocol/events";
import { deriveMetrics } from "../src/query/metrics";
import { getMetricsIndex, metricsAt } from "../src/query/metricsIndex";
import { prefillDecodeAt, prefillDecodeIndexStats } from "../src/query/prefillDecodeIndex";
import {
    deriveSharedPrefixSummary,
    eventCplmExtendedTelemetry,
    readCplmLexReceiptSha256,
    sharedPrefixIndexStats,
} from "../src/query/sharedPrefix";
import {
    xray3dAt,
    xray3dPreparationStats,
    xray3dStampAt,
    xray3dViewAt,
} from "../src/query/xray3dScrubIndex";
import { SessionStore } from "../src/replay/session";
import { LiveController } from "../src/renderer/liveController";
import {
    IndexedTopologyTimeline,
    deriveTopology,
    getTopologyTimeline,
    topologyAt,
    topologyBookmarkStats,
    topologyTimelineAt,
} from "../src/topology";
import { buildXray3dView, xray3dStamp } from "../src/xray3d/model";

const RECEIPT_HEX = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function makeEvent(
    i: number,
    eventType = "telemetry.note",
    attributes: Record<string, unknown> = {},
    overrides: Partial<ObservatoryEvent> = {},
): ObservatoryEvent {
    const producer = overrides.producer ?? {
        name: "sonder-inference",
        version: "1.0.0",
        node_id: "cpu",
        instance_id: "p0",
        synthetic: true,
    };
    return {
        schema: "sonder.observatory.event/1",
        event_id: overrides.event_id ?? `w15d-${producer.instance_id ?? "n"}-${i}`,
        sequence: overrides.sequence ?? i,
        event_type: eventType,
        wall_time: overrides.wall_time ?? "2026-12-26T18:00:00Z",
        mono_ns: overrides.mono_ns ?? (i + 1) * 1_000_000,
        session_id: overrides.session_id ?? "sess-w15d",
        producer,
        run_id: overrides.run_id ?? "run-w15d",
        request_id: overrides.request_id ?? null,
        agent_id: overrides.agent_id ?? "agent-0",
        attributes,
    };
}

function makeFakeWsFactory() {
    const sockets: {
        url: string;
        readyState: number;
        onopen: ((ev: unknown) => void) | null;
        onmessage: ((ev: { data: unknown }) => void) | null;
        onerror: ((ev: unknown) => void) | null;
        onclose: ((ev: { code?: number; reason?: string }) => void) | null;
        close: () => void;
        send: () => void;
    }[] = [];
    const factory = (url: string) => {
        const ws = {
            url,
            readyState: 1,
            onopen: null as ((ev: unknown) => void) | null,
            onmessage: null as ((ev: { data: unknown }) => void) | null,
            onerror: null as ((ev: unknown) => void) | null,
            onclose: null as ((ev: { code?: number; reason?: string }) => void) | null,
            close() {
                this.readyState = 3;
            },
            send() {
                // noop
            },
        };
        sockets.push(ws);
        return ws;
    };
    return { sockets, factory };
}

function makeRichSession(count: number): ObservatoryEvent[] {
    const events: ObservatoryEvent[] = [];
    for (let i = 0; i < count; i += 1) {
        const reqIdx = Math.floor(i / 8);
        const rid = `req-${reqIdx}`;
        const step = i % 8;
        if (step === 0) {
            events.push(
                makeEvent(i, "request.started", { prompt_tokens: 32, execution_mode: "single", band: "quick" }, { request_id: rid }),
            );
        } else if (step === 1) {
            events.push(
                makeEvent(i, "inference.token.generated", { unit: "token", count: 2 }, { request_id: rid }),
            );
        } else if (step === 2) {
            events.push(
                makeEvent(i, "agent.spawned", { role: "coder", parent: "root" }, { agent_id: `a-${reqIdx % 4}` }),
            );
        } else if (step === 3) {
            events.push(
                makeEvent(
                    i,
                    "route.selected",
                    { to_provider: "local", model: "qwen", execution_route: { mode: "single", band: "standard", auto_selected: true } },
                    { request_id: rid, agent_id: `a-${reqIdx % 4}` },
                ),
            );
        } else if (step === 4) {
            events.push(
                makeEvent(i, "tool.called", { tool: "read_file", tool_call_id: `tc-${i}` }, { agent_id: `a-${reqIdx % 4}` }),
            );
        } else if (step === 5) {
            events.push(
                makeEvent(i, "tool.completed", { tool: "read_file", tool_call_id: `tc-${i - 1}` }, { agent_id: `a-${reqIdx % 4}` }),
            );
        } else if (step === 6) {
            events.push(
                makeEvent(i, "request.completed", { completion_tokens: 12, total_ms: 42, ttft_ms: 8 }, { request_id: rid }),
            );
        } else {
            events.push(
                makeEvent(i, "inference.token.generated", { unit: "token", count: 1 }),
            );
        }
    }
    return events;
}

describe("Wave-15D OBS-1: duplicate-ID highSequence cardinality bound", () => {
    it("resyncs coalescer highSequence on duplicate rejections without retention drops", () => {
        const store = new SessionStore({ maxLiveEvents: 8 });
        store.reset("live", "obs1");
        const handle = createCoalescedLiveSink(store, {
            requestFrame: () => 1,
            cancelFrame: () => undefined,
        });
        const original = makeEvent(1);
        handle.enqueueEvents([original]);
        handle.flushBeforeRead();

        for (let i = 0; i < 64; i += 1) {
            handle.enqueueEvents([
                {
                    ...original,
                    producer: { ...original.producer, instance_id: `unique-${i}` },
                },
            ]);
            handle.flushBeforeRead();
        }

        expect(store.eventCount).toBe(1);
        expect(store.duplicates).toBe(64);
        expect(store.droppedByRetention).toBe(0);
        expect(store.retainedSequenceHighs().size).toBe(1);
        const highs = (handle.coalescer as unknown as { highSequence: Map<string, number> }).highSequence;
        expect(highs.size).toBe(1);
        handle.close();
    });
});

describe("Wave-15D OBS-2: flushBeforeRead drains owned LiveIngestClient buffers", () => {
    it("drains single coalesced live session synchronously and asynchronously", async () => {
        const { sockets, factory } = makeFakeWsFactory();
        const store = new SessionStore();
        const live = connectCoalescedLiveSession(store, {
            url: "ws://127.0.0.1:19100/events",
            webSocketFactory: factory,
            reconnect: false,
            flushIntervalMs: 60_000,
            idleTimeoutMs: 0,
            requestFrame: () => 1,
            cancelFrame: () => undefined,
        });
        await Promise.resolve();
        await Promise.resolve();
        sockets[0]!.onopen?.({});
        sockets[0]!.onmessage?.({ data: JSON.stringify(makeEvent(5)) });

        live.flushBeforeRead();
        expect(live.client.status.received).toBe(1);
        expect(live.client.status.buffered).toBe(0);
        expect(store.eventCount).toBe(1);

        sockets[0]!.onmessage?.({ data: JSON.stringify(makeEvent(6)) });
        await live.flushBeforeReadAsync();
        expect(store.eventCount).toBe(2);

        await live.client.stop();
        live.close();
    });

    it("drains all owned manager producer buffers synchronously and via flushBeforeReadAsync", async () => {
        const { sockets, factory } = makeFakeWsFactory();
        const store = new SessionStore();
        const manager = new LiveConnectionManager(store, {
            coalesceFrames: true,
            webSocketFactory: factory,
            idleTimeoutMs: 0,
            requestFrame: () => 1,
            cancelFrame: () => undefined,
        });
        await manager.add({ url: "ws://127.0.0.1:19101/ws", transport: "websocket" });
        await manager.add({ url: "ws://127.0.0.1:19102/ws", transport: "websocket" });
        await Promise.resolve();
        await Promise.resolve();

        for (let i = 0; i < 2; i += 1) {
            sockets[i]!.onopen?.({});
            sockets[i]!.onmessage?.({
                data: JSON.stringify(makeEvent(20 + i, "telemetry.note", {}, { producer: { name: "sonder-inference", version: "1", node_id: "cpu", instance_id: `p${i}` } })),
            });
        }
        manager.flushBeforeRead();
        expect(store.eventCount).toBe(2);

        for (let i = 0; i < 2; i += 1) {
            sockets[i]!.onmessage?.({
                data: JSON.stringify(makeEvent(30 + i, "telemetry.note", {}, { producer: { name: "sonder-inference", version: "1", node_id: "cpu", instance_id: `p${i}` } })),
            });
        }
        await manager.flushBeforeReadAsync();
        expect(store.eventCount).toBe(4);

        await manager.disconnectAll();
    });
});

describe("Wave-15D lane06: incremental metricsAt, topologyAt/TimelineAt, and xray3d scrub index", () => {
    it("matches deriveMetrics on live updates, preserves memo identity and frozen immutability, and isolates buildReportAt via cloneMetrics", () => {
        const base = makeRichSession(40);
        const store = new SessionStore({ maxLiveEvents: 256 });
        store.reset("live", "metrics-lane06");
        store.append(base);

        const m0 = metricsAt(store.events);
        expect(m0).toEqual(deriveMetrics(store.events));
        expect(metricsAt(store.events)).toBe(m0);

        // Loose token update reuses the exact frozen requests array reference.
        store.append([makeEvent(999, "inference.token.generated", { unit: "token", count: 3 })]);
        const m1 = metricsAt(store.events);
        expect(m1.requests).toBe(m0.requests);
        expect(m1.tokens.total).toBe(m0.tokens.total + 3);
        expect(m1).toEqual(deriveMetrics(store.events));

        // metricsAt publications are deep-frozen so caller mutations throw and never poison cache.
        const snapshotBeforeMut = structuredClone(m1);
        expect(() => {
            m1.requests.push({} as typeof m1.requests[number]);
        }).toThrow();
        if (m1.requests[0]) {
            expect(() => {
                m1.requests[0]!.tokens = 999_999;
            }).toThrow();
        }
        expect(() => {
            m1.executionRoutes.byMode.single = 777;
        }).toThrow();
        expect(() => {
            m1.errors.eventIds.push("poison");
        }).toThrow();
        expect(metricsAt(store.events)).toEqual(snapshotBeforeMut);

        // buildReportAt returns detached mutable cloneMetrics copies.
        const fixedDate = new Date("2026-12-26T18:00:00Z");
        const r0 = buildReportAt({ events: store.events, generatedAt: fixedDate });
        const rLen = r0.metrics.requests.length;
        r0.metrics.requests.length = 0;
        expect(buildReportAt({ events: store.events, generatedAt: fixedDate }).metrics.requests.length).toBe(rLen);
        expect(metricsAt(store.events).requests.length).toBe(rLen);

        // Historical cursor read must match deriveMetrics and preserve live watermark.
        const idx = getMetricsIndex(store.events);
        const processedBefore = idx.processed;
        expect(metricsAt(store.events, 16)).toEqual(deriveMetrics(store.events.slice(0, 16)));
        expect(idx.processed).toBe(processedBefore);

        // Append more requests and route events; parity with deriveMetrics holds.
        store.append(makeRichSession(16).map((e, i) => ({ ...e, event_id: `ext-${i}`, sequence: 1000 + i, mono_ns: (1000 + i) * 1_000_000 })));
        expect(metricsAt(store.events)).toEqual(deriveMetrics(store.events));
    });

    it("keeps topologyAt and topologyTimelineAt in exact parity and isolates snapshots from mutation", () => {
        const store = new SessionStore({ maxLiveEvents: 512 });
        store.reset("live", "topo-lane06");
        store.append(makeRichSession(48));

        const initial = store.events;
        const t0 = topologyTimelineAt(initial);
        const g0 = t0.graphAt(null);
        expect(g0).toEqual(getTopologyTimeline(initial).graphAt(null));
        expect(g0).toEqual(deriveTopology(initial));
        expect(Object.isFrozen(g0)).toBe(true);
        expect(Object.isFrozen(g0.nodes)).toBe(true);
        expect(() => {
            (g0.nodes as unknown[]).push({});
        }).toThrow();
        if (g0.nodes[0]) {
            expect(() => {
                (g0.nodes[0]!.evidence as string[]).push("mutate");
            }).toThrow();
        }

        const beforeTransfers = topologyBookmarkStats.transfers;
        store.append([
            makeEvent(100, "agent.completed", {}, { agent_id: "a-0" }),
            makeEvent(101, "telemetry.note"),
        ]);
        const t1 = topologyTimelineAt(store.events);
        expect(t1.continues(t0)).toBe(true);
        expect(topologyBookmarkStats.transfers).toBeGreaterThan(beforeTransfers);
        // Earlier snapshot graph stays immutable and equal to initial derivation.
        expect(g0).toEqual(deriveTopology(initial));
        expect(t1.graphAt(null)).toEqual(deriveTopology(store.events));
        expect(topologyAt(store.events, 24)).toEqual(deriveTopology(store.events.slice(0, 24)));
        expect(new IndexedTopologyTimeline(initial).minMonoNs).toBe(t0.minMonoNs);

        // buildReportAt preserves parity and caller mutation isolation.
        const fixedDate = new Date("2026-12-26T18:00:00Z");
        const reportFast = buildReportAt({ events: store.events, generatedAt: fixedDate });
        const reportCold = buildReport({ events: store.events, generatedAt: fixedDate });
        expect(reportFast).toEqual(reportCold);
        reportFast.topology.nodes.length = 0;
        expect(buildReportAt({ events: store.events, generatedAt: fixedDate }).topology.nodes.length).toBe(
            reportCold.topology.nodes.length,
        );
    });

    it("matches xray3dStamp/buildXray3dView and falls back cleanly past preparation caps", () => {
        const xrayProducer = { name: "sonder-xray", version: "0.2.0", node_id: "cpu", instance_id: "x0", synthetic: true };
        const store = new SessionStore({ maxLiveEvents: 5000 });
        store.reset("live", "xray-lane06");
        store.append([
            makeEvent(0, "xray.attached", { pid: 42, process_name: "si", platform: "windows" }, { producer: xrayProducer }),
            makeEvent(1, "xray.model.mapped", { model: "qwen", model_file: "qwen.gguf", mapping: 1, layer_count: 2 }, { producer: xrayProducer }),
            makeEvent(
                2,
                "xray.model.tensors",
                {
                    model: "qwen",
                    model_file: "qwen.gguf",
                    mapping: 1,
                    table_seq: 1,
                    part: 0,
                    parts: 1,
                    tensor_count: 1,
                    tensors: [{ tensor: "blk.0.attn_q", layer: 0, group: "attn", type: "Q4_0", bytes: 4096, resident_ratio: 0.5 }],
                },
                { producer: xrayProducer },
            ),
            makeEvent(3, "telemetry.note", {}),
            makeEvent(4, "xray.residency.sample", { model: "qwen", model_file: "qwen.gguf", mapping: 1, total_bytes: 4096, resident_bytes: 4096, resident_ratio: 1, layers: [1, 1] }, { producer: xrayProducer }),
        ]);

        for (let count = 0; count <= store.eventCount; count += 1) {
            const prefix = store.events.slice(0, count);
            expect(xray3dStampAt(store.events, count)).toBe(xray3dStamp(prefix));
            expect(xray3dAt(store.events, count)).toEqual({
                stamp: xray3dStamp(prefix),
                view: buildXray3dView(prefix),
            });
            expect(xray3dViewAt(store.events, count)).toEqual(buildXray3dView(prefix));
        }

        // Mutating a returned xray3dViewAt snapshot must never poison cached prefixes.
        const v0 = xray3dViewAt(store.events, store.eventCount);
        const expectedV0 = buildXray3dView(store.events);
        if (v0.models[0]?.tensors[0]) {
            v0.models[0]!.tensors[0]!.ratio = -999;
        }
        v0.models[0]?.layers.push(42);
        v0.events.clear();
        expect(xray3dViewAt(store.events, store.eventCount)).toEqual(expectedV0);

        // Plain arrays bypass bookmark cache and still match exactly.
        const plain = store.events.slice(0, 3);
        expect(xray3dStampAt(plain, 2)).toBe(xray3dStamp(plain.slice(0, 2)));

        // Exceed 4,096 prepared prefixes cap -> fallback stays exact.
        const denseStore = new SessionStore({ maxLiveEvents: 4200 });
        denseStore.reset("live", "xray-cap");
        const capsBefore = xray3dPreparationStats.cappedHistories;
        denseStore.append(
            Array.from({ length: 4100 }, (_, i) =>
                makeEvent(i, "xray.process.sample", { pid: 42, page_faults: i }, { producer: xrayProducer }),
            ),
        );
        expect(xray3dStampAt(denseStore.events, 4098)).toBe(xray3dStamp(denseStore.events.slice(0, 4098)));
        expect(xray3dPreparationStats.cappedHistories).toBe(capsBefore + 1);
    });
});

describe("Wave-15D lane08: backend diagnostics, sensitivity allowlists, CPLM receipt, connectedProducerUrls, and index stats", () => {
    it("parses optional backends[].runtime.diagnostics (cplm, batch_planner, fused_q4_cpu_moe_swiglu)", () => {
        const parsed = parseHealth({
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: ["streaming"],
                    runtime: {
                        diagnostics: {
                            cplm: { lex_receipt_sha256: RECEIPT_HEX.toUpperCase() },
                            batch_planner: {
                                planned_steps: 10,
                                observed_steps: 9,
                                floor_bound_steps: 2,
                                starvation_floor_steps: 1,
                                min_chunk_floor_steps: 1,
                                retry_steps: 0,
                                aborted_plans: 0,
                                last_predicted_step_ms: 12.5,
                                last_observed_step_ms: 13.1,
                                last_target_itl_ms: 20.0,
                                last_effective_budget: 256,
                                last_prefill_budget: 128,
                                last_used_cost_estimator: true,
                                last_used_fallback_default: false,
                            },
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
                    name: "plain",
                    available: true,
                    capabilities: [],
                },
            ],
            models: [],
            telemetry: { level: "standard" },
        });
        expect(parsed).not.toBeNull();
        expect(parsed!.backends[0]!.runtime?.diagnostics?.cplm?.lexReceiptSha256).toBe(RECEIPT_HEX);
        expect(parsed!.backends[0]!.runtime?.diagnostics?.batchPlanner).toEqual({
            plannedSteps: 10,
            observedSteps: 9,
            floorBoundSteps: 2,
            starvationFloorSteps: 1,
            minChunkFloorSteps: 1,
            retrySteps: 0,
            abortedPlans: 0,
            lastPredictedStepMs: 12.5,
            lastObservedStepMs: 13.1,
            lastTargetItlMs: 20.0,
            lastEffectiveBudget: 256,
            lastPrefillBudget: 128,
            lastUsedCostEstimator: true,
            lastUsedFallbackDefault: false,
        });
        expect(parsed!.backends[0]!.runtime?.diagnostics?.fusedQ4CpuMoeSwiglu).toEqual({
            requested: true,
            effective: false,
            executed: false,
            fallbackReason: "unsupported_model_layout",
        });
        // Backend without runtime diagnostics stays clean (no empty runtime property).
        expect(parsed!.backends[1]).toEqual({ name: "plain", available: true, capabilities: [] });
    });

    it("allowlists known fused_q4 fallback_reason enums and 64-hex receipt digests while flagging unknown free-form text", () => {
        const sessionStart = makeEvent(0, "session.started", { text_capture: "off" });
        const safeEvent = makeEvent(1, "telemetry.note", {
            cplm: { lex_receipt_sha256: RECEIPT_HEX },
            fused_q4_cpu_moe_swiglu: {
                requested: true,
                effective: false,
                executed: false,
                fallback_reason: "unsupported_model_layout",
            },
        });
        expect(assessExportSensitivity([sessionStart, safeEvent]).unrecognizedText).toBeUndefined();

        const unsafeFallback = makeEvent(2, "telemetry.note", {
            fused_q4_cpu_moe_swiglu: { fallback_reason: "user secret prose spilled here" },
        });
        expect(assessExportSensitivity([sessionStart, unsafeFallback]).unrecognizedText).toBe(true);

        const unsafeReceipt = makeEvent(3, "telemetry.note", {
            cplm: { lex_receipt_sha256: "not-a-sha256-digest" },
        });
        expect(assessExportSensitivity([sessionStart, unsafeReceipt]).unrecognizedText).toBe(true);

        // Truncated sha256: prefix under a receipt digest key must NOT bypass via STRICT_SHA256_HASH.
        const truncatedReceipt = makeEvent(4, "telemetry.note", {
            cplm: { lex_receipt_sha256: "sha256:deadbeef" },
        });
        expect(assessExportSensitivity([sessionStart, truncatedReceipt]).unrecognizedText).toBe(true);

        // fallback_reason is only allowlisted directly under fused_q4_cpu_moe_swiglu.
        const unrelatedFallback = makeEvent(5, "telemetry.note", {
            other_block: { fallback_reason: "unsupported_model_layout" },
        });
        expect(assessExportSensitivity([sessionStart, unrelatedFallback]).unrecognizedText).toBe(true);

        // All verbatim SI EvaluateFusedQ4CpuMoeEligibility strings are accepted under fused_q4_cpu_moe_swiglu.
        for (const reason of ["", "disabled", "gpu_offload_active", "missing_avx2_fma_f16c", "unsupported_model_layout"]) {
            const ev = makeEvent(6, "telemetry.note", {
                fused_q4_cpu_moe_swiglu: { fallback_reason: reason },
            });
            expect(assessExportSensitivity([sessionStart, ev]).unrecognizedText).toBeUndefined();
        }
    });

    it("omits malformed cplm block in parseHealth when lex_receipt_sha256 is invalid", () => {
        const parsed = parseHealth({
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: [],
                    runtime: { diagnostics: { cplm: { lex_receipt_sha256: "not-hex" } } },
                },
            ],
            models: [],
        });
        expect(parsed!.backends[0]!.runtime).toBeUndefined();
    });

    it("parses and renders CPLM lex_receipt_sha256 in Inspector", () => {
        expect(readCplmLexReceiptSha256(RECEIPT_HEX.toUpperCase())).toBe(RECEIPT_HEX);
        expect(readCplmLexReceiptSha256(`sha256:${RECEIPT_HEX}`)).toBe(RECEIPT_HEX);
        expect(readCplmLexReceiptSha256("bad")).toBeNull();

        const ev = makeEvent(0, "model.load.completed", {
            cplm_lex_format: "rans_v1",
            cplm_lex_resident_bytes: 1024,
            cplm_lex_dense_bytes: 4096,
            diagnostics: { cplm: { lex_receipt_sha256: RECEIPT_HEX } },
        });
        expect(eventCplmExtendedTelemetry(ev)?.lexReceiptSha256).toBe(RECEIPT_HEX);

        // Minimal DOM shim for Inspector node rendering in Node Vitest.
        const origDoc = globalThis.document;
        const makeEl = (tag: string) => {
            const children: unknown[] = [];
            const attrs: Record<string, string> = {};
            return {
                tagName: tag.toUpperCase(),
                children,
                attrs,
                className: "",
                textContent: "",
                setAttribute(k: string, v: string) {
                    attrs[k] = v;
                },
                append(...nodes: unknown[]) {
                    children.push(...nodes);
                },
                addEventListener() {
                    // noop
                },
            };
        };
        (globalThis as unknown as { document: unknown }).document = { createElement: makeEl };
        try {
            const nodes = renderInspector(ev, [ev], {
                relativeTime: () => "0ms",
                onSelect: () => undefined,
                onClose: () => undefined,
            }) as unknown[];
            const flat = JSON.stringify(nodes);
            expect(flat).toContain("cplm-lex-receipt-value");
            expect(flat).toContain(RECEIPT_HEX);
        } finally {
            (globalThis as unknown as { document: unknown }).document = origDoc;
        }
    });

    it("propagates connectedProducerUrls through LiveController across connect, open, failure, remove, and disconnectAll", async () => {
        const seen: string[][] = [];
        const store = new SessionStore();
        const ctrl = new LiveController(store, {
            onAppend: () => undefined,
            onBeforeAddProducer: () => undefined,
            onEditFill: () => undefined,
            onRender: () => undefined,
            onQueueRender: () => undefined,
            onConnectedUrlsChange: (urls) => seen.push([...urls]),
        });
        ctrl.subscribe();
        expect(seen[0]).toEqual([]);

        // Trigger a guaranteed-failed invalid URL connection.
        ctrl.addProducer({ url: "ftp://invalid-scheme.example/stream" });
        await new Promise((r) => setTimeout(r, 20));
        expect(ctrl.connectedUrls()).toEqual([]);
        expect(seen.at(-1)).toEqual([]);

        // Session replacement hook removes the failed entry and reports empty connected URLs.
        const loaded = vi.fn();
        await new Promise<void>((resolve) => {
            ctrl.afterLiveStopped(() => {
                loaded();
                resolve();
            });
        });
        expect(loaded).toHaveBeenCalledTimes(1);
        expect(seen.at(-1)).toEqual([]);

        // Full manager open -> close/fail -> remove -> disconnectAll lifecycle.
        const { sockets, factory } = makeFakeWsFactory();
        const mgrStore = new SessionStore();
        const mgr = new LiveConnectionManager(mgrStore, {
            coalesceFrames: true,
            webSocketFactory: factory,
            idleTimeoutMs: 0,
            requestFrame: () => 1,
            cancelFrame: () => undefined,
        });
        const connA = await mgr.add({ url: "ws://127.0.0.1:19201/ws", transport: "websocket" });
        const connB = await mgr.add({ url: "ws://127.0.0.1:19202/ws", transport: "websocket" });
        await Promise.resolve();
        await Promise.resolve();
        sockets[0]!.onopen?.({});
        sockets[1]!.onopen?.({});
        expect(mgr.connectedProducerUrls()).toEqual(["ws://127.0.0.1:19201/ws", "ws://127.0.0.1:19202/ws"]);
        sockets[0]!.onclose?.({ code: 1006, reason: "dropped" });
        await mgr.remove(connA.id);
        expect(mgr.connectedProducerUrls()).toEqual(["ws://127.0.0.1:19202/ws"]);
        await mgr.remove(connB.id);
        expect(mgr.connectedProducerUrls()).toEqual([]);
        await mgr.disconnectAll();
        expect(mgr.connectedProducerUrls()).toEqual([]);
    });

    it("distinguishes extension from rebuild in prefillDecodeIndexStats and sharedPrefixIndexStats and sanitizes panel display", () => {
        const store = new SessionStore({ maxLiveEvents: 64 });
        store.reset("live", "idx-stats");
        store.append(makeRichSession(8));
        prefillDecodeAt(store.events);
        deriveSharedPrefixSummary(store.events);

        const pd0 = prefillDecodeIndexStats();
        const sp0 = sharedPrefixIndexStats();
        expect(Number.isInteger(pd0.builds) && pd0.builds >= 1).toBe(true);
        expect(Number.isInteger(sp0.builds) && sp0.builds >= 1).toBe(true);

        // Pure extension increments transfers without incrementing builds.
        store.append([makeEvent(99, "inference.token.generated", { unit: "token", count: 1 }, { request_id: "req-0" })]);
        prefillDecodeAt(store.events);
        deriveSharedPrefixSummary(store.events);
        const pd1 = prefillDecodeIndexStats();
        const sp1 = sharedPrefixIndexStats();
        expect(pd1.transfers).toBeGreaterThan(pd0.transfers);
        expect(pd1.builds).toBe(pd0.builds);
        expect(sp1.transfers).toBeGreaterThan(sp0.transfers);
        expect(sp1.builds).toBe(sp0.builds);

        // Sanitizer clamps non-finite/negative values to 0 integers.
        const sanitized = sanitizeDiagnosticIndexStat("prefillDecode", {
            builds: Number.NaN,
            reads: 3.9,
            events: -5,
            transfers: 2,
            declined: Number.POSITIVE_INFINITY,
            rewinds: 1,
            faults: 0,
            lastDelta: 4,
        });
        expect(sanitized).toEqual({
            id: "prefillDecode",
            builds: 0,
            reads: 3,
            events: 0,
            transfers: 2,
            declined: 0,
            rewinds: 1,
            faults: 0,
            lastDelta: 4,
        });

        const origDoc = globalThis.document;
        const makeEl = (tag: string) => {
            const children: unknown[] = [];
            const attrs: Record<string, string> = {};
            return {
                tagName: tag.toUpperCase(),
                children,
                attrs,
                className: "",
                textContent: "",
                setAttribute(k: string, v: string) {
                    attrs[k] = v;
                },
                append(...nodes: unknown[]) {
                    children.push(...nodes);
                },
                addEventListener() {
                    // noop
                },
            };
        };
        (globalThis as unknown as { document: unknown }).document = { createElement: makeEl };
        try {
            const fc = new FindingsController({
                highlightEvents: () => undefined,
                selectEvent: () => undefined,
            });
            const nodes = renderFindingsPanel(fc, {
                relativeTime: () => "0ms",
                onChange: () => undefined,
                indexStats: [
                    sanitizeDiagnosticIndexStat("prefillDecode", pd1),
                    sanitizeDiagnosticIndexStat("sharedPrefix", sp1),
                ],
            });
            const flat = JSON.stringify(nodes);
            expect(flat).toContain("diag-index-stat-prefillDecode");
            expect(flat).toContain("diag-index-stat-sharedPrefix");
        } finally {
            (globalThis as unknown as { document: unknown }).document = origDoc;
        }
    });
});
