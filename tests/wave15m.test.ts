import { describe, expect, it, vi } from "vitest";
import { compareAnalyses, comparisonPanelWindow, ComparisonCursor } from "../src/compare/compare";
import { analyzeSessionAtImmutable, type AlignMode } from "../src/compare/summary";
import { assessExportSensitivityAt } from "../src/export/sensitivity";
import { LiveIngestClient } from "../src/ingest/live/client";
import {
    IGPU_SCHEDULE_PLAN_PROTOCOL,
    TASK_SCHEDULE_SUMMARY_SCHEMA,
    parseIgpuSchedulePlan,
    parseTaskScheduleSummary,
} from "../src/ingest/live/diagnosticsSchemas";
import {
    DIRTY_EVENT_TABLE,
    DIRTY_INFERENCE_3D,
    DIRTY_OVERVIEW_CARDS,
    decodeDirtyPaintMask,
} from "../src/ingest/live/frameCoalescer";
import { parseHealth, parseNode } from "../src/ingest/live/health";
import { LiveConnectionManager, type ProducerConnection } from "../src/ingest/live/manager";
import type { ObservatoryEvent } from "../src/protocol/events";
import { formatIgpuSchedulePlanBadge, producerBackendDiagnostics } from "../src/renderer/producersPanel";
import { LiveController } from "../src/renderer/liveController";
import { SessionStore } from "../src/replay/session";

const VALID_DIGEST = "a".repeat(64);
const POSITIVE_IGPU_PLAN = {
    breaker_open: false,
    cpu_fallback: "CPU_CCD1_BACKGROUND",
    dispatch_authorized: false,
    dry_run: true,
    mac: "4c0ee3fb70c75801b286fe470cf0c7ab6f23d50066b2c44d7e27404f0891c6d0",
    placement: "IGPU_RDNA2_AUX",
    protocol: IGPU_SCHEDULE_PLAN_PROTOCOL,
    reason: "IGPU_CANDIDATE",
    tick_id: 1,
    workload: "W2",
};

const THERMAL_TRIP_PLAN = {
    breaker_open: true,
    cpu_fallback: "CPU_CCD1_BACKGROUND",
    dispatch_authorized: false,
    dry_run: true,
    mac: "df3494149e415a89ff14f774c5392144f49468528dcbd1ca1d539b5f20c7eddd",
    placement: "CPU_CCD1_BACKGROUND",
    protocol: IGPU_SCHEDULE_PLAN_PROTOCOL,
    reason: "THERMAL_TRIP",
    tick_id: 2,
    workload: "W2",
};

const CCD0_W5_PLAN = {
    breaker_open: false,
    cpu_fallback: "CPU_CCD0_VCACHE",
    dispatch_authorized: false,
    dry_run: true,
    mac: "b".repeat(64),
    placement: "CPU_CCD0_VCACHE",
    protocol: IGPU_SCHEDULE_PLAN_PROTOCOL,
    reason: "LATENCY_CRITICAL",
    tick_id: 3,
    workload: "W5",
};

const VALID_TASK_SCHEDULE = {
    schema: TASK_SCHEDULE_SUMMARY_SCHEMA,
    ready_count: 1,
    blocked_count: 1,
    batch_count: 2,
    max_fanout: 4,
    schedule_digest: VALID_DIGEST,
};

function makeEvent(
    seq: number,
    eventType: string,
    attributes: Record<string, unknown>,
    extra: Partial<ObservatoryEvent> = {},
): ObservatoryEvent {
    return {
        schema: "sonder.observatory.event/1",
        event_id: `ev-${seq}`,
        sequence: seq,
        mono_ns: seq * 1_000_000,
        wall_time: "2026-12-27T00:00:00.000Z",
        session_id: "sess-15m",
        producer: {
            name: "sonder-runtime",
            version: "0.1.0",
            node_id: "local",
            instance_id: "inst-15m",
            role: "runtime",
            synthetic: true,
        },
        event_type: eventType,
        request_id: null,
        run_id: "run-1",
        agent_id: null,
        parent_request_id: null,
        turn_id: null,
        trace_id: null,
        span_id: null,
        status: "ok",
        severity: "info",
        attributes,
        ...extra,
    } as ObservatoryEvent;
}

function makeConnection(health: ReturnType<typeof parseHealth>): ProducerConnection {
    return {
        id: "p-1",
        url: "http://127.0.0.1:7878",
        label: null,
        hasToken: false,
        streamUrl: null,
        discovery: null,
        identity: null,
        health,
        status: {
            state: "open",
            url: "http://127.0.0.1:7878",
            transport: "ndjson",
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
            bufferCapacity: 100,
            batches: 0,
            lastError: null,
        },
    };
}

function makeCompareTrace(count: number, offset = 0): ObservatoryEvent[] {
    const out: ObservatoryEvent[] = [];
    for (let i = 0; i < count; i += 1) {
        const n = i + offset + 1;
        out.push(
            makeEvent(
                n,
                "request.started",
                { text_capture: "none" },
                { request_id: `req-${n}`, run_id: `run-${Math.floor((n - 1) / 4) + 1}` },
            ),
        );
    }
    return out;
}

function decodeLineThroughClient(rawObj: unknown): { appended: ObservatoryEvent[]; rejected: number } {
    const appended: ObservatoryEvent[] = [];
    let rejected = 0;
    const client = new LiveIngestClient({
        url: "ws://127.0.0.1:7878/ws",
        sink: {
            append: (events) => {
                appended.push(...events);
            },
            addRejected: (lines) => {
                rejected += lines.length;
            },
        },
    });
    const gen = (
        client as unknown as {
            decodeLine(raw: string): Generator<{ event?: ObservatoryEvent }>;
        }
    ).decodeLine(JSON.stringify(rawObj));
    for (const item of gen) {
        if (item.event) {
            appended.push(item.event);
        }
    }
    void client.stop();
    return { appended, rejected };
}

describe("Wave-15M — Compare panel window guard & page-shared parity", () => {
    it("invalidates cached comparisonPanelWindow headers when alignment.pairs is replaced", () => {
        const storeA = new SessionStore();
        const storeB = new SessionStore();
        storeA.append(makeCompareTrace(6));
        storeB.append(makeCompareTrace(6));
        const cursor = new ComparisonCursor();

        for (const mode of ["run", "request", "turn"] as AlignMode[]) {
            const a = analyzeSessionAtImmutable(storeA.events);
            const b = analyzeSessionAtImmutable(storeB.events);
            const cmp = cursor.read(a, b, mode);
            const ref = compareAnalyses(a, b, mode);
            const win = comparisonPanelWindow(cmp, 0, 200);
            const refWin = comparisonPanelWindow(ref, 0, 200);
            expect(win.shownMetrics).toEqual(refWin.shownMetrics);
            expect(win.rows.length).toBe(refWin.rows.length);
        }

        const cmp = cursor.read(
            analyzeSessionAtImmutable(storeA.events),
            analyzeSessionAtImmutable(storeB.events),
            "request",
        );
        const before = comparisonPanelWindow(cmp, 0, 200);
        expect(before.shownMetrics).toContain("errors");

        // Replace alignment.pairs with an empty array — window must not reuse stale headers.
        cmp.alignment.pairs = [];
        const after = comparisonPanelWindow(cmp, 0, 200);
        expect(after.shownMetrics).toEqual([]);
    });
});

describe("Wave-15M — Seams 3, 5, 6 and sonder.igpu.schedule_plan/1", () => {
    it("projects fused_q8_lm_head (Seam 3), models[].footprint (Seam 5), and igpu_schedule_plan into health/node & producer badges", () => {
        const raw = {
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: ["chat"],
                    runtime: {
                        diagnostics: {
                            fused_q8_lm_head: {
                                enabled: true,
                                calls: 42,
                                hits: 38,
                                fallbacks: 4,
                            },
                        },
                    },
                },
            ],
            models: [
                {
                    id: "sonder-4b",
                    backend: "llamacpp",
                    footprint: { ram: 512, vram: 1024 },
                },
                {
                    id: "bad-footprint",
                    backend: "llamacpp",
                    footprint: { ram: -1, vram: "nope" },
                },
            ],
            igpu_schedule_plan: POSITIVE_IGPU_PLAN,
            task_schedule_summary: VALID_TASK_SCHEDULE,
        };
        const health = parseHealth(raw);
        expect(health).not.toBeNull();
        expect(health!.backends[0]!.runtime?.diagnostics?.fusedQ8LmHead).toEqual({
            enabled: true,
            calls: 42,
            hits: 38,
            fallbacks: 4,
        });
        expect(health!.models[0]!.footprint).toEqual({ ram: 512, vram: 1024 });
        expect(health!.models[1]!.footprint).toBeUndefined();
        expect(health!.igpuSchedulePlan?.placement).toBe("IGPU_RDNA2_AUX");

        const node = parseNode({
            schema: "sonder.inference.node/1",
            gpus: [],
            backends: raw.backends,
            models: raw.models,
            igpu_schedule_plan: THERMAL_TRIP_PLAN,
        });
        expect(node?.igpuSchedulePlan?.breakerOpen).toBe(true);
        expect(node?.models[0]!.footprint).toEqual({ ram: 512, vram: 1024 });

        // Both SI `calls` and Runtime `attempts` projections are accepted; mismatched values are rejected.
        const runtimeHealth = parseHealth({
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: ["chat"],
                    runtime: {
                        diagnostics: {
                            fused_q8_lm_head: {
                                attempts: 5,
                                hits: 3,
                                fallbacks: 2,
                            },
                        },
                    },
                },
            ],
            models: [],
        });
        expect(runtimeHealth?.backends[0]?.runtime?.diagnostics?.fusedQ8LmHead).toEqual({
            enabled: null,
            calls: 5,
            hits: 3,
            fallbacks: 2,
        });
        const mismatchHealth = parseHealth({
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: [],
                    runtime: {
                        diagnostics: {
                            fused_q8_lm_head: { calls: 5, attempts: 4, hits: 3, fallbacks: 1 },
                        },
                    },
                },
            ],
            models: [],
        });
        expect(mismatchHealth?.backends[0]?.runtime?.diagnostics?.fusedQ8LmHead).toBeUndefined();

        const badHitsFallbacks = parseHealth({
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: [],
                    runtime: {
                        diagnostics: {
                            fused_q8_lm_head: { calls: 5, hits: -1, fallbacks: 1.5 },
                        },
                    },
                },
            ],
            models: [],
        });
        expect(badHitsFallbacks?.backends[0]?.runtime?.diagnostics?.fusedQ8LmHead).toBeUndefined();

        const rows = producerBackendDiagnostics(makeConnection(health)) ?? [];
        const byLabel = new Map(rows);
        expect(byLabel.get("fused Q8 head")).toBe("enabled · 42 calls · 38 hits · 4 fallbacks");
        expect(byLabel.get("model footprint")).toContain("sonder-4b (RAM 512 B · VRAM 1.0 KiB)");
        expect(byLabel.get("iGPU schedule")).toBe("iGPU Dry-Run · breaker closed · W2 · IGPU_CANDIDATE");
        expect(formatIgpuSchedulePlanBadge(parseIgpuSchedulePlan(THERMAL_TRIP_PLAN)!)).toBe(
            "CCD1 Background · breaker open · W2 · THERMAL_TRIP",
        );
        expect(formatIgpuSchedulePlanBadge(parseIgpuSchedulePlan(CCD0_W5_PLAN)!)).toBe(
            "CCD0 V-Cache · breaker closed · W5 · LATENCY_CRITICAL",
        );
    });

    it("enforces closed live-ingest validation for task.schedule.summary (Seam 6) and igpu.schedule.plan", () => {
        const validSched = makeEvent(1, "task.schedule.summary", VALID_TASK_SCHEDULE);
        expect(decodeLineThroughClient(validSched).appended).toHaveLength(1);
        expect(assessExportSensitivityAt([validSched]).unrecognizedText ?? false).toBe(false);

        // Runtime's canonical wrapped envelope for task.schedule.summary
        const wrappedSched = makeEvent(100, "task.schedule.summary", {
            task_schedule_summary: VALID_TASK_SCHEDULE,
        });
        expect(decodeLineThroughClient(wrappedSched).appended).toHaveLength(1);
        expect(assessExportSensitivityAt([wrappedSched]).unrecognizedText ?? false).toBe(false);

        const wrappedSchedExtra = makeEvent(101, "task.schedule.summary", {
            task_schedule_summary: VALID_TASK_SCHEDULE,
            extra: "nope",
        });
        expect(decodeLineThroughClient(wrappedSchedExtra).rejected).toBe(1);
        expect(assessExportSensitivityAt([wrappedSchedExtra]).unrecognizedText).toBe(true);

        // Malformed task.schedule.summary with a secret must flag BOTH unrecognizedText and secrets.
        const malformedSchedWithSecret = makeEvent(102, "task.schedule.summary", {
            task_schedule_summary: {},
            api_key: "sk-1234567890abcdef1234567890abcdef",
        });
        const secretScan = assessExportSensitivityAt([malformedSchedWithSecret]);
        expect(secretScan.unrecognizedText).toBe(true);
        expect(secretScan.secrets).toBe(true);

        const malformedScheds = [
            makeEvent(2, "task.schedule.summary", { ...VALID_TASK_SCHEDULE, extra: "bad" }),
            makeEvent(3, "task.schedule.summary", { ...VALID_TASK_SCHEDULE, ready_count: "1" }),
            makeEvent(4, "task.schedule.summary", { ...VALID_TASK_SCHEDULE, max_fanout: 0 }),
            makeEvent(5, "task.schedule.summary", { ...VALID_TASK_SCHEDULE, schedule_digest: "BAD" }),
            makeEvent(6, "task.schedule.summary", { schema: TASK_SCHEDULE_SUMMARY_SCHEMA }),
            makeEvent(7, "task.schedule.summary", { ...VALID_TASK_SCHEDULE, blocked_count: -1 }),
        ];
        for (const ev of malformedScheds) {
            const res = decodeLineThroughClient(ev);
            expect(res.appended).toHaveLength(0);
            expect(res.rejected).toBe(1);
            expect(assessExportSensitivityAt([ev]).unrecognizedText).toBe(true);
        }

        const nestedBad = makeEvent(8, "telemetry.note", {
            task_schedule_summary: { ...VALID_TASK_SCHEDULE, extra_key: true },
        });
        expect(decodeLineThroughClient(nestedBad).rejected).toBe(1);

        const validPlan = makeEvent(9, "igpu.schedule_plan", {
            igpu_schedule_plan: POSITIVE_IGPU_PLAN,
        });
        expect(decodeLineThroughClient(validPlan).appended).toHaveLength(1);
        expect(assessExportSensitivityAt([validPlan]).unrecognizedText ?? false).toBe(false);

        const flatPlan = makeEvent(109, "igpu.schedule.plan", POSITIVE_IGPU_PLAN);
        expect(decodeLineThroughClient(flatPlan).appended).toHaveLength(1);
        expect(assessExportSensitivityAt([flatPlan]).unrecognizedText ?? false).toBe(false);

        const nestedValidPlan = makeEvent(10, "telemetry.note", {
            igpu_schedule_plan: THERMAL_TRIP_PLAN,
        });
        expect(decodeLineThroughClient(nestedValidPlan).appended).toHaveLength(1);
        expect(assessExportSensitivityAt([nestedValidPlan]).unrecognizedText ?? false).toBe(false);

        const badPlans = [
            { ...POSITIVE_IGPU_PLAN, mac: "Z".repeat(64) },
            { ...POSITIVE_IGPU_PLAN, dry_run: false },
            { ...POSITIVE_IGPU_PLAN, dispatch_authorized: true },
            { ...POSITIVE_IGPU_PLAN, cpu_fallback: "CPU_CCD0_VCACHE" },
            { ...POSITIVE_IGPU_PLAN, extra: 1 },
            { ...POSITIVE_IGPU_PLAN, reason: "UNKNOWN" },
            // Cross-field safety invariants from igpu_aux_scheduler.py:198-206
            { ...CCD0_W5_PLAN, placement: "IGPU_RDNA2_AUX", reason: "IGPU_CANDIDATE" },
            { ...POSITIVE_IGPU_PLAN, breaker_open: true },
            { ...POSITIVE_IGPU_PLAN, reason: "THERMAL_TRIP" },
            { ...THERMAL_TRIP_PLAN, reason: "IGPU_CANDIDATE" },
        ];
        badPlans.forEach((payload, i) => {
            expect(parseIgpuSchedulePlan(payload)).toBeNull();
            const ev = makeEvent(20 + i, "igpu.schedule_plan", { igpu_schedule_plan: payload });
            const res = decodeLineThroughClient(ev);
            expect(res.appended).toHaveLength(0);
            expect(res.rejected).toBe(1);
            expect(assessExportSensitivityAt([ev]).unrecognizedText).toBe(true);
        });

        expect(parseTaskScheduleSummary(VALID_TASK_SCHEDULE)?.maxFanout).toBe(4);
    });
});

describe("Wave-15M — Wave-9 AST orphans (#8 connectLiveSession, #12 currentPaintMask)", () => {
    it("decodes mounted coalescer currentPaintMask without scheduling an extra RAF frame (Rank #12)", () => {
        const store = new SessionStore();
        store.reset("live", "ws://127.0.0.1:7878/ws");
        const scheduled: Array<(now: number) => void> = [];
        const manager = new LiveConnectionManager(store, {
            coalesceFrames: true,
            requestFrame: (cb) => {
                scheduled.push(cb);
                return scheduled.length;
            },
            cancelFrame: () => undefined,
        });
        expect(manager.coalescerDiagnostics()).toBeNull();

        const painted: number[] = [];
        manager.mountPanel(DIRTY_OVERVIEW_CARDS, () => painted.push(DIRTY_OVERVIEW_CARDS));
        manager.mountPanel(DIRTY_INFERENCE_3D, () => painted.push(DIRTY_INFERENCE_3D));
        // Force sink creation via ensureCoalescedSink without scheduling extra frames for diagnostics.
        const sink = (manager as unknown as { ensureCoalescedSink(): { coalescer: { invalidate(m: number): void } } }).ensureCoalescedSink();
        const framesBefore = scheduled.length;
        const diag1 = manager.coalescerDiagnostics()!;
        expect(scheduled.length).toBe(framesBefore);
        expect(diag1.dirtyPanels).toEqual(["overview", "inference-3d"]);
        expect(diag1.paintMask).toBe(DIRTY_OVERVIEW_CARDS | DIRTY_INFERENCE_3D);

        sink.coalescer.invalidate(DIRTY_EVENT_TABLE); // unmounted bit must be excluded
        const diag2 = manager.coalescerDiagnostics()!;
        expect(diag2.dirtyPanels).toEqual(["overview", "inference-3d"]);
        expect(decodeDirtyPaintMask(DIRTY_OVERVIEW_CARDS | DIRTY_EVENT_TABLE)).toEqual(["overview", "events"]);

        manager.unmountPanel(DIRTY_INFERENCE_3D);
        expect(manager.coalescerDiagnostics()!.dirtyPanels).toEqual(["overview"]);

        manager.flushBeforeRead();
        const afterFlush = manager.coalescerDiagnostics()!;
        expect(afterFlush.pendingCount).toBe(0);
        expect(scheduled.length).toBeGreaterThanOrEqual(framesBefore);
    });

    it("drives direct-ingest diagnostic sessions through connectLiveSession with clean stop & generation isolation (Rank #8)", async () => {
        const mainStore = new SessionStore();
        const controller = new LiveController(mainStore, {
            onAppend: vi.fn(),
            onBeforeAddProducer: vi.fn(),
            onEditFill: vi.fn(),
            onRender: vi.fn(),
            onQueueRender: vi.fn(),
        });

        let openSocket: {
            send(): void;
            close(): void;
        } | null = null;
        const secretStatus = controller.startDirectDiagnosticSession({
            url: "ws://127.0.0.1:7878/ws?token=super-secret-value",
            webSocketFactory: () => {
                const ws = {
                    readyState: 1,
                    send: () => undefined,
                    close: () => undefined,
                    onopen: null,
                    onmessage: null,
                    onerror: null,
                    onclose: null,
                };
                openSocket = ws;
                return ws;
            },
        });
        expect(secretStatus.url).not.toContain("super-secret-value");
        expect(openSocket).toBeNull();
        await controller.stopDirectDiagnosticSession();

        const status1 = controller.startDirectDiagnosticSession({
            url: "ws://127.0.0.1:7878/ws",
            webSocketFactory: () => {
                const ws = {
                    readyState: 1,
                    send: () => undefined,
                    close: () => undefined,
                    onopen: null,
                    onmessage: null,
                    onerror: null,
                    onclose: null,
                };
                openSocket = ws;
                return ws;
            },
        });
        expect(status1.active).toBe(true);
        expect(status1.generation).toBeGreaterThan(0);
        expect(status1.url).toBe("ws://127.0.0.1:7878/ws");
        expect(openSocket).not.toBeNull();
        expect(controller.directDiagnosticStatus.appended).toBe(0);

        const stopped = await controller.stopDirectDiagnosticSession();
        expect(stopped.active).toBe(false);
        expect(stopped.generation).toBe(status1.generation);

        // afterLiveStopped with only a direct diagnostic session active must still stop it.
        const status2 = controller.startDirectDiagnosticSession({
            url: "ws://127.0.0.1:7878/ws",
            webSocketFactory: () => ({
                readyState: 1,
                send: () => undefined,
                close: () => undefined,
                onopen: null,
                onmessage: null,
                onerror: null,
                onclose: null,
            }),
        });
        expect(status2.active).toBe(true);
        let loaded = false;
        controller.afterLiveStopped(() => {
            loaded = true;
        });
        expect(loaded).toBe(true);
        expect(controller.directDiagnosticStatus.active).toBe(false);

        // Replacing a direct session while the old stop() is settling must not overwrite the new session's status.
        const firstSession = controller.startDirectDiagnosticSession({
            url: "ws://127.0.0.1:7878/ws",
            webSocketFactory: () => ({
                readyState: 1,
                send: () => undefined,
                close: () => undefined,
                onopen: null,
                onmessage: null,
                onerror: null,
                onclose: null,
            }),
        });
        const secondSession = controller.startDirectDiagnosticSession({
            url: "ws://127.0.0.1:7878/ws",
            webSocketFactory: () => ({
                readyState: 1,
                send: () => undefined,
                close: () => undefined,
                onopen: null,
                onmessage: null,
                onerror: null,
                onclose: null,
            }),
        });
        expect(secondSession.active).toBe(true);
        expect(secondSession.generation).toBeGreaterThanOrEqual(firstSession.generation);
        await Promise.resolve();
        await Promise.resolve();
        expect(controller.directDiagnosticStatus.active).toBe(true);
        await controller.stopDirectDiagnosticSession();
    });

    it("captures ExportDialog previewGeneration before close on form submit (Rank #4)", async () => {
        const { ExportDialog } = await import("../src/renderer/exportDialog");
        const listeners = new Map<string, (ev: { preventDefault(): void }) => void>();
        const mkEl = (tag: string) => {
            const attrs = new Map<string, string>();
            return {
                tagName: tag.toUpperCase(),
                id: "",
                className: "",
                textContent: "",
                hidden: false,
                disabled: false,
                checked: false,
                value: "",
                open: false,
                ownerDocument: { activeElement: null },
                setAttribute: (k: string, v: string) => {
                    attrs.set(k, v);
                },
                getAttribute: (k: string) => attrs.get(k) ?? null,
                removeAttribute: (k: string) => {
                    attrs.delete(k);
                },
                append: () => undefined,
                addEventListener: (name: string, fn: (ev: { preventDefault(): void }) => void) => {
                    if (tag === "form" && name === "submit") {
                        listeners.set("submit", fn);
                    }
                },
                showModal() {
                    this.open = true;
                },
                close() {
                    this.open = false;
                },
                focus: () => undefined,
            };
        };
        const prevDoc = (globalThis as { document?: unknown }).document;
        const prevHTMLElement = (globalThis as { HTMLElement?: unknown }).HTMLElement;
        class FakeHTMLElement {}
        (globalThis as { HTMLElement?: unknown }).HTMLElement = FakeHTMLElement;
        const fakeDoc = {
            createElement: (tag: string) => mkEl(tag),
            createTextNode: (text: string) => ({ textContent: text }),
            body: { append: () => undefined },
        } as unknown as Document;
        (globalThis as { document?: unknown }).document = fakeDoc;

        try {
            let capturedGen: number | null = -1;
            const changes: Array<number | null> = [];
            const dialog = new ExportDialog(fakeDoc, {
                onExport: (_choice, previewGen) => {
                    capturedGen = previewGen;
                },
                onPreviewChange: (count) => changes.push(count),
            });
            const store = new SessionStore();
            store.append(makeCompareTrace(3));
            const openGen = store.generation;
            dialog.open("Current view", { events: store.events, range: {}, generation: openGen });
            expect(dialog.currentPreviewGeneration).toBe(openGen);

            // Simulate session reset advancing store.generation before submit fires.
            store.reset("live", "replaced");
            expect(store.generation).not.toBe(openGen);

            const submit = listeners.get("submit")!;
            expect(submit).toBeDefined();
            submit({ preventDefault: () => undefined });
            expect(capturedGen).toBe(openGen);
            expect(dialog.lastSubmittedPreviewGeneration).toBe(openGen);
            expect(dialog.currentPreviewGeneration).toBeNull();
            expect(changes.at(-1)).toBeNull();
            dialog.dispose();
        } finally {
            (globalThis as { document?: unknown }).document = prevDoc;
            (globalThis as { HTMLElement?: unknown }).HTMLElement = prevHTMLElement;
        }
    });
});
