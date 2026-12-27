/**
 * Wave-15X tests:
 *   1. `sensitivity.ts` scalar enum array/non-string/null rejection on
 *      `fused_q4_cpu_moe_swiglu.down_encoding` and `fallback_reason`, while
 *      valid scalar strings, `"[REDACTED]"`, and array-typed `warmup.targets`
 *      continue to pass cleanly.
 *   2. `ObservatoryApp.producerDiagnosticsSummary()` & `buildProducerDiagnosticsSummary()`
 *      projecting `cplmResidentPayloadBytes` and `fusedQ4ExecutedCount` across
 *      single- and multi-backend connections while omitting both keys when absent.
 *   3. All 4 wired Wave-20 items: `DEFAULT_ENDPOINT` defaults on `checkEndpoint()`
 *      and `LiveConnection.connect()`, `ObservatoryApp.createWebSocketLiveConnection()`
 *      lifecycle, and on-demand `capturePerformanceDiagnostics()` reporting
 *      `reportIndex` (`reportIndexStats()`) + `exportSensitivityIndex`
 *      (`exportSensitivityIndexStats()`).
 */
import { describe, expect, it } from "vitest";
import { buildReportAt, reportIndexStats } from "../src/export/report";
import { assessExportSensitivity, assessExportSensitivityAt, exportSensitivityIndexStats } from "../src/export/sensitivity";
import { parseHealth } from "../src/ingest/live/health";
import type { ProducerConnection } from "../src/ingest/live/manager";
import { SCHEMA_ID, type ObservatoryEvent } from "../src/protocol/events";
import { ObservatoryApp } from "../src/renderer/app";
import { buildProducerDiagnosticsSummary, producerBackendDiagnostics } from "../src/renderer/producersPanel";
import { SessionStore } from "../src/replay/session";
import { checkEndpoint, DEFAULT_ENDPOINT, LiveConnection, type ConnectionState, type WebSocketLike } from "../src/transport/live";

function makeEvent(ms: number, event_type: string, attributes: Record<string, unknown> = {}): ObservatoryEvent {
    const seq = Math.max(1, Math.floor(ms) + 1);
    return {
        schema: SCHEMA_ID,
        event_id: `w15x-${seq}-${event_type}`,
        sequence: seq,
        event_type,
        wall_time: new Date(Date.parse("2026-12-27T16:00:00.000Z") + ms).toISOString(),
        mono_ns: ms * 1_000_000,
        session_id: "sess-w15x",
        producer: {
            name: "sonder-inference",
            version: "0.9.0",
            node_id: "workstation",
            instance_id: "inst-w15x",
            role: "inference",
            synthetic: true,
        },
        request_id: "req-w15x-1",
        model_instance_id: null,
        attributes,
    };
}

function makeConnection(id: string, health: ReturnType<typeof parseHealth>): ProducerConnection {
    return {
        id,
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
            instance_id: `inst-${id}`,
            role: "inference",
            synthetic: true,
        },
        discovery: null,
        health,
        healthFresh: true,
        node: null,
    } as unknown as ProducerConnection;
}

function makeAppStub(store: SessionStore, connections: readonly ProducerConnection[]): ObservatoryApp {
    const appStub = Object.create(ObservatoryApp.prototype) as ObservatoryApp;
    Object.assign(appStub, {
        store,
        live: {
            flushBeforeRead: () => {},
            connections,
        },
        timelineMode: "unrendered",
        timelineModeGeneration: 0,
        viewTabs: null,
    });
    return appStub;
}

class MockSocket implements WebSocketLike {
    readyState = 0;
    onopen: WebSocketLike["onopen"] = null;
    onclose: WebSocketLike["onclose"] = null;
    onerror: WebSocketLike["onerror"] = null;
    onmessage: WebSocketLike["onmessage"] = null;
    closed: { code?: number; reason?: string } | null = null;
    constructor(readonly url: string) {}
    close(code?: number, reason?: string): void {
        this.closed = { code, reason };
    }
}

describe("Wave-15X Deliverable A: sensitivity.ts scalar enum array/non-string rejection", () => {
    const sessionStart = makeEvent(0, "session.started", { text_capture: "off" });

    it("flags arrays, nested arrays, objects, numbers, booleans, and null on down_encoding and fallback_reason", () => {
        const badPayloads: Record<string, unknown>[] = [
            { fused_q4_cpu_moe_swiglu: { down_encoding: ["native"] } },
            { fused_q4_cpu_moe_swiglu: { down_encoding: ["native", 123] } },
            { fused_q4_cpu_moe_swiglu: { down_encoding: [["native"]] } },
            { fused_q4_cpu_moe_swiglu: { down_encoding: 42 } },
            { fused_q4_cpu_moe_swiglu: { down_encoding: null } },
            { fused_q4_cpu_moe_swiglu: { down_encoding: true } },
            { fused_q4_cpu_moe_swiglu: { down_encoding: { encoding: "native" } } },
            { fused_q4_cpu_moe_swiglu: { fallback_reason: ["unsupported_model_layout"] } },
            { fused_q4_cpu_moe_swiglu: { fallback_reason: ["gpu_offload_active"] } },
            { fused_q4_cpu_moe_swiglu: { fallback_reason: ["gpu_offload_active", 99, true] } },
            { fused_q4_cpu_moe_swiglu: { fallback_reason: true } },
            { fused_q4_cpu_moe_swiglu: { fallback_reason: null } },
            { fused_q4_cpu_moe_swiglu: { fallback_reason: 7 } },
            { other_block: { down_encoding: ["native"] } },
            { other_block: { fallback_reason: ["gpu_offload_active"] } },
            { down_encoding: ["native"] },
            { fallback_reason: ["unsupported_model_layout"] },
        ];

        for (let i = 0; i < badPayloads.length; i += 1) {
            const ev = makeEvent(i + 1, "telemetry.note", badPayloads[i]!);
            const assessment = assessExportSensitivity([sessionStart, ev]);
            expect(assessment.sensitive, `payload #${i}: ${JSON.stringify(badPayloads[i])}`).toBe(true);
            expect(assessment.unrecognizedText, `payload #${i}: ${JSON.stringify(badPayloads[i])}`).toBe(true);
        }
    });

    it("still accepts valid scalar enum strings, [REDACTED], and array-typed warmup.targets", () => {
        for (const enc of ["native", "already_had32_rotated", "b5_had32", "[REDACTED]"]) {
            const ev = makeEvent(10, "telemetry.note", {
                fused_q4_cpu_moe_swiglu: { down_encoding: enc },
            });
            expect(assessExportSensitivity([sessionStart, ev]).unrecognizedText).toBeUndefined();
        }
        for (const reason of ["", "gpu_offload_active", "unsupported_model_layout", "[REDACTED]"]) {
            const ev = makeEvent(11, "telemetry.note", {
                fused_q4_cpu_moe_swiglu: { fallback_reason: reason },
            });
            expect(assessExportSensitivity([sessionStart, ev]).unrecognizedText).toBeUndefined();
        }
        const warmupEv = makeEvent(12, "telemetry.note", {
            warmup: {
                state: "ready",
                targets: ["npu", "embedding"],
            },
        });
        expect(assessExportSensitivity([sessionStart, warmupEv]).unrecognizedText).toBeUndefined();
        const badWarmupEv = makeEvent(13, "telemetry.note", {
            warmup: {
                state: "ready",
                targets: ["npu", "not_a_target"],
            },
        });
        expect(assessExportSensitivity([sessionStart, badWarmupEv]).unrecognizedText).toBe(true);
    });
});

describe("Wave-15X Deliverable B: producerDiagnosticsSummary Wave-15W projections", () => {
    it("projects cplmResidentPayloadBytes and fusedQ4ExecutedCount on single- and multi-backend connections", () => {
        const single = makeConnection(
            "conn-single",
            parseHealth({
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
                                    executed: 45008,
                                    fallback_reason: "",
                                    down_encoding: "native",
                                    resident_bytes: 1557135360,
                                },
                                cplm: {
                                    resident_payload_bytes: 65536,
                                },
                            },
                        },
                    },
                ],
                models: [],
            }),
        );

        const multi = makeConnection(
            "conn-multi",
            parseHealth({
                backends: [
                    {
                        name: "moe-a",
                        available: true,
                        capabilities: ["moe"],
                        runtime: {
                            diagnostics: {
                                fused_q4_cpu_moe_swiglu: {
                                    requested: true,
                                    effective: true,
                                    executed: 120,
                                    fallback_reason: "",
                                },
                                cplm: {
                                    resident_payload_bytes: 1024,
                                },
                            },
                        },
                    },
                    {
                        name: "moe-b",
                        available: true,
                        capabilities: ["moe"],
                        runtime: {
                            diagnostics: {
                                fused_q4_cpu_moe_swiglu: {
                                    requested: true,
                                    effective: true,
                                    executed: 0,
                                    fallback_reason: "",
                                },
                                cplm: {
                                    resident_payload_bytes: 2048,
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
            }),
        );

        const appStub = makeAppStub(new SessionStore(), [single, multi]);
        const summary = appStub.producerDiagnosticsSummary();
        expect(summary).toHaveLength(2);
        expect(summary[0]).toEqual({
            id: "conn-single",
            rows: producerBackendDiagnostics(single)!,
            cplmResidentPayloadBytes: 65536,
            fusedQ4ExecutedCount: 45008,
        });
        expect(summary[1]).toEqual({
            id: "conn-multi",
            rows: producerBackendDiagnostics(multi)!,
            cplmResidentPayloadBytes: 3072,
            fusedQ4ExecutedCount: 120,
        });
    });

    it("omits cplmResidentPayloadBytes and fusedQ4ExecutedCount when absent or invalid so legacy { id, rows } holds", () => {
        const legacy = makeConnection(
            "conn-legacy",
            parseHealth({
                backends: [
                    {
                        name: "legacy-moe",
                        available: true,
                        capabilities: ["moe"],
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
                ],
                models: [],
            }),
        );

        const expectedRows = producerBackendDiagnostics(legacy)!;
        const summary = buildProducerDiagnosticsSummary([legacy]);
        expect(summary).toEqual([{ id: "conn-legacy", rows: expectedRows }]);
        expect(Object.hasOwn(summary[0]!, "cplmResidentPayloadBytes")).toBe(false);
        expect(Object.hasOwn(summary[0]!, "fusedQ4ExecutedCount")).toBe(false);
    });

    it("ignores invalid non-safe-integer values when projecting numeric totals", () => {
        const forged = makeConnection("conn-forged", {
            backends: [
                {
                    name: "bad",
                    available: true,
                    capabilities: [],
                    runtime: {
                        diagnostics: {
                            cplm: {
                                lexReceiptSha256: null,
                                totalTouchedVocab: null,
                                maxTouchedVocab: null,
                                lastTouchedVocab: null,
                                residentPayloadBytes: -5,
                            },
                            fusedQ4CpuMoeSwiglu: {
                                requested: true,
                                effective: true,
                                executed: true,
                                fallbackReason: null,
                                executedCount: Number.NaN,
                            },
                        },
                    },
                },
            ],
            models: [],
            telemetryLevel: null,
        });

        const summary = buildProducerDiagnosticsSummary([forged]);
        expect(summary).toHaveLength(1);
        expect(Object.hasOwn(summary[0]!, "cplmResidentPayloadBytes")).toBe(false);
        expect(Object.hasOwn(summary[0]!, "fusedQ4ExecutedCount")).toBe(false);
    });
});

describe("Wave-15X Deliverable C: 4 wired Wave-20 items", () => {
    it("defaults checkEndpoint() and LiveConnection.connect() to DEFAULT_ENDPOINT and runs mock WebSocket lifecycle", () => {
        expect(checkEndpoint()).toEqual({ ok: true, loopback: true, message: undefined });

        const urls: string[] = [];
        const sockets: MockSocket[] = [];
        const states: ConnectionState[] = [];
        const received: string[] = [];
        let rejected = 0;

        const appStub = makeAppStub(new SessionStore(), []);
        const conn = appStub.createWebSocketLiveConnection(
            {
                onEvents: (events) => received.push(...events.map((e) => e.event_id)),
                onRejected: (lines) => {
                    rejected += lines.length;
                },
                onState: (s) => states.push(s),
            },
            (url) => {
                urls.push(url);
                const s = new MockSocket(url);
                sockets.push(s);
                return s;
            },
        );
        expect(conn).toBeInstanceOf(LiveConnection);

        conn.connect();
        expect(urls).toEqual([DEFAULT_ENDPOINT]);
        expect(states).toEqual(["connecting"]);

        const socket = sockets[0]!;
        socket.onopen?.({});
        expect(conn.state).toBe("connected");

        const ev = makeEvent(1, "session.started", { text_capture: "none" });
        socket.onmessage?.({ data: `${JSON.stringify(ev)}\n{"invalid":true}` });
        expect(received).toEqual([ev.event_id]);
        expect(rejected).toBe(1);

        conn.disconnect();
        expect(socket.closed).toEqual({ code: 1000, reason: "client disconnect" });
        expect(conn.state).toBe("disconnected");
    });

    it("includes reportIndexStats() and exportSensitivityIndexStats() in on-demand capturePerformanceDiagnostics()", () => {
        const store = new SessionStore();
        store.append([
            makeEvent(0, "session.started", { text_capture: "none" }),
            makeEvent(5, "request.started", { model: "orrery-1" }),
        ]);
        const appStub = makeAppStub(store, []);

        const before = appStub.capturePerformanceDiagnostics(2);
        expect(before.reportIndex).toEqual(reportIndexStats());
        expect(before.exportSensitivityIndex).toEqual(exportSensitivityIndexStats());

        buildReportAt({ events: store.events, generatedAt: new Date("2026-12-27T16:00:00.000Z") });
        assessExportSensitivityAt(store.events);

        const after = appStub.capturePerformanceDiagnostics(2);
        expect(after.reportIndex).toEqual(reportIndexStats());
        expect(after.exportSensitivityIndex).toEqual(exportSensitivityIndexStats());
        expect(after.reportIndex.reads).toBeGreaterThanOrEqual(before.reportIndex.reads + 1);
        expect(after.exportSensitivityIndex.reads).toBeGreaterThanOrEqual(before.exportSensitivityIndex.reads + 1);
    });
});
