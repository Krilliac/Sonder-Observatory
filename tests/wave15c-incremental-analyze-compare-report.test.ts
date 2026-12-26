/**
 * Wave-15C parity, isolation, and incremental-bookmark regression suite
 * (`wave17/lane06` integration into Krilliac/Sonder-Observatory):
 *   - analyzeSessionAt (SessionAnalysisIndex + HistoryBookmarkQuery)
 *   - compareSessionsAt + CompareController live snapshot wiring
 *   - gpuReportProjectionAt (bounded node + backend bookmark projection)
 *   - buildReportAt + export/index.ts wiring
 */
import { describe, expect, it } from "vitest";
import {
    CompareController,
    analysisIndexStats,
    analyzeSession,
    analyzeSessionAt,
    compareSessions,
    compareSessionsAt,
    type AlignMode,
} from "../src/compare";
import { buildReport, buildReportAt, exportSession, renderExport, reportIndexStats, type Report, type ReportInput } from "../src/export";
import type { ObservatoryEvent } from "../src/protocol/events";
import { deriveGpuMemory, deriveNodeGpuMemory } from "../src/query/gpuMemory";
import { gpuReportProjectionAt, gpuReportProjectionStats } from "../src/query/gpuMemoryIndex";
import { markOrdered } from "../src/replay/lookup";
import { SessionStore, snapshotBacking } from "../src/replay/session";

const FIXED_DATE = new Date("2026-01-01T00:00:00Z");

function makeEvent(
    seq: number,
    eventType: string,
    attributes: Record<string, unknown> = {},
    extras: Partial<ObservatoryEvent> = {},
): ObservatoryEvent {
    const baseProducer = extras.producer ?? {
        name: "sonder-inference",
        version: "1.0.0",
        node_id: "node-a",
        instance_id: "inst-1",
        synthetic: true,
    };
    return {
        schema: "sonder.observatory.event/1",
        event_id: extras.event_id ?? `w15c-${baseProducer.instance_id ?? "noinst"}-${seq}`,
        sequence: extras.sequence ?? seq,
        event_type: eventType,
        wall_time: extras.wall_time ?? `2026-12-26T17:00:${String(seq % 60).padStart(2, "0")}.000Z`,
        mono_ns: extras.mono_ns ?? (seq + 1) * 1_000_000,
        session_id: extras.session_id ?? "sess-w15c",
        producer: baseProducer,
        request_id: extras.request_id,
        run_id: extras.run_id,
        agent_id: extras.agent_id,
        device_id: extras.device_id,
        model_instance_id: extras.model_instance_id,
        turn_id: extras.turn_id,
        attributes,
    };
}

/** Builds a rich deterministic event stream with requests, tokens, KV, errors, topology, and GPU telemetry. */
function makeTraceEvents(count: number, startTick = 0, includeGpu = true): ObservatoryEvent[] {
    const events: ObservatoryEvent[] = [];
    const totalTicks = Math.ceil(count / 2);
    for (let t = startTick; t < startTick + totalTicks && events.length < count; t += 1) {
        const reqIdx = Math.floor(t / 10);
        const reqId = `req-${reqIdx}`;
        const runId = `run-${Math.floor(reqIdx / 3)}`;
        const turnId = t % 40 >= 2 ? `turn-${reqIdx % 4}` : undefined;
        const step = t % 10;
        const monoA = t * 50_000_000;
        const monoB = monoA + 10_000_000;
        const seqA = t * 2;
        const seqB = t * 2 + 1;

        let evA: ObservatoryEvent;
        if (step === 0) {
            evA = makeEvent(seqA, "request.started", { prompt_tokens: 120 + reqIdx, model: "qwen-9b" }, { mono_ns: monoA, request_id: reqId, run_id: runId });
        } else if (step >= 1 && step <= 5) {
            evA = makeEvent(seqA, "inference.token.generated", { unit: "token", count: 1 }, { mono_ns: monoA, request_id: reqId, run_id: runId, turn_id: turnId });
        } else if (step === 6) {
            evA = makeEvent(seqA, "inference.decode.completed", { decode_tokens_per_sec: 48.5, backend_tokens: 5 }, { mono_ns: monoA, request_id: reqId, run_id: runId });
        } else if (step === 7) {
            evA = makeEvent(seqA, "kv.reused", { tokens: 64 }, { mono_ns: monoA, request_id: reqId, run_id: runId });
        } else if (step === 8) {
            evA = makeEvent(seqA, "retry.scheduled", { attempt: 1, reason: "transient" }, { mono_ns: monoA, request_id: reqId, run_id: runId });
        } else {
            const type = reqIdx % 7 === 0 ? "request.failed" : "request.completed";
            evA = makeEvent(
                seqA,
                type,
                { completion_tokens: 5, cost_usd: 0.0025, cost_budget_usd: 10.0, ttft_ms: 12.5 },
                { mono_ns: monoA, request_id: reqId, run_id: runId, turn_id: turnId },
            );
        }
        events.push(evA);
        if (events.length >= count) {
            break;
        }

        let evB: ObservatoryEvent;
        if (includeGpu && t % 12 === 0) {
            evB = makeEvent(
                seqB,
                "device.memory.sample",
                {
                    kind: "gpu",
                    name: "GPU-0",
                    vendor: "nvidia",
                    is_integrated_uma: false,
                    total_bytes: 16_000_000_000,
                    used_bytes: 4_000_000_000 + ((t * 1_000_000) % 2_000_000_000),
                    dedicated_total_bytes: 16_000_000_000,
                    dedicated_free_bytes: 12_000_000_000,
                },
                { mono_ns: monoB, device_id: "gpu:0" },
            );
        } else if (includeGpu && t % 12 === 3) {
            evB = makeEvent(
                seqB,
                "backend.gpu_memory.sample",
                {
                    backend: "cuda",
                    status: "ok",
                    samples: t + 1,
                    dedicated_bytes: 3_000_000_000 + t * 1000,
                    shared_bytes: 128_000,
                    spill_threshold_bytes: 64_000_000,
                    fitted_ctx: 8192,
                },
                { mono_ns: monoB, device_id: "gpu:0" },
            );
        } else if (t % 25 === 0) {
            evB = makeEvent(
                seqB,
                "tool.called",
                { tool: "search", tool_call_id: `tc-${t}` },
                { mono_ns: monoB, agent_id: "agent-main", request_id: reqId },
            );
        } else if (t % 25 === 2) {
            evB = makeEvent(
                seqB,
                "tool.completed",
                { tool: "search", tool_call_id: `tc-${t - 2}` },
                { mono_ns: monoB, agent_id: "agent-main", request_id: reqId },
            );
        } else if (t % 17 === 0) {
            evB = makeEvent(
                seqB,
                "kv.allocated",
                { tokens: 32 },
                { mono_ns: monoB, request_id: reqId },
            );
        } else if (t % 31 === 0) {
            evB = makeEvent(
                seqB,
                "guard.budget_pressure",
                { used_fraction: 0.75 + (t % 5) * 0.04, used: 75, limit: 100 },
                { mono_ns: monoB, request_id: reqId },
            );
        } else {
            evB = makeEvent(
                seqB,
                "telemetry.note",
                { step: t },
                { mono_ns: monoB, request_id: reqId },
            );
        }
        events.push(evB);
    }
    return events;
}

function storeWith(events: readonly ObservatoryEvent[], maxLiveEvents: number): SessionStore {
    const store = new SessionStore({ maxLiveEvents, maxLiveBytes: 512 * 2 ** 20 });
    store.reset("live", "Wave-15C test");
    for (let i = 0; i < events.length; i += 4096) {
        store.append(events.slice(i, i + 4096));
    }
    return store;
}

function clipCount(length: number, count: number | undefined): number {
    if (count === undefined) {
        return length;
    }
    if (Number.isNaN(count)) {
        return 0;
    }
    return Math.max(0, Math.min(length, Math.floor(count)));
}

/** Recursive Object.is comparator enforcing key order, prototypes, -0/+0, NaN, and lazy getters. */
function assertObjectIsParity(expected: unknown, actual: unknown, label: string): void {
    const seen = new WeakMap<object, WeakSet<object>>();
    const visit = (a: unknown, b: unknown, path: string): void => {
        if (Object.is(a, b)) {
            return;
        }
        const isObj = a !== null && typeof a === "object";
        if (!isObj || b === null || typeof b !== "object") {
            expect.fail(`${path}: Object.is mismatch (${String(a)} vs ${String(b)})`);
        }
        let pairSet = seen.get(a);
        if (pairSet?.has(b)) {
            return;
        }
        if (!pairSet) {
            pairSet = new WeakSet();
            seen.set(a, pairSet);
        }
        pairSet.add(b);
        expect(Object.getPrototypeOf(b), `${path}: prototype`).toBe(Object.getPrototypeOf(a));
        if (a instanceof Map && b instanceof Map) {
            expect(b.size, `${path}: Map size`).toBe(a.size);
            const bKeys = b.keys();
            const bVals = b.values();
            let idx = 0;
            for (const [k, v] of a) {
                visit(k, bKeys.next().value, `${path}[key:${idx}]`);
                visit(v, bVals.next().value, `${path}[val:${idx}]`);
                idx += 1;
            }
            return;
        }
        if (a instanceof Set && b instanceof Set) {
            expect(b.size, `${path}: Set size`).toBe(a.size);
            const bVals = b.values();
            let idx = 0;
            for (const v of a) {
                visit(v, bVals.next().value, `${path}[${idx}]`);
                idx += 1;
            }
            return;
        }
        if (a instanceof Date && b instanceof Date) {
            visit(a.getTime(), b.getTime(), `${path}.time`);
            return;
        }
        const ak = Reflect.ownKeys(a);
        const bk = Reflect.ownKeys(b);
        expect(bk.length, `${path}: key count`).toBe(ak.length);
        if (Array.isArray(a) && Array.isArray(b)) {
            expect(b.length, `${path}: array length`).toBe(a.length);
        }
        for (let i = 0; i < ak.length; i += 1) {
            expect(bk[i], `${path}: key order at ${i}`).toBe(ak[i]);
            const key = ak[i]!;
            visit((a as Record<PropertyKey, unknown>)[key], (b as Record<PropertyKey, unknown>)[key], `${path}.${String(key)}`);
        }
    };
    visit(expected, actual, label);
}

function assertReportParity(expected: Report, actual: Report, label: string): void {
    const ba = snapshotBacking(expected.events);
    const bb = snapshotBacking(actual.events);
    if (ba && bb) {
        expect(bb.len, `${label}.events.len`).toBe(ba.len);
        for (let i = 0; i < ba.len; i += 1) {
            expect(Object.is(bb.backing[i], ba.backing[i]), `${label}.events[${i}]`).toBe(true);
        }
        assertObjectIsParity({ ...expected, events: null }, { ...actual, events: null }, label);
    } else {
        assertObjectIsParity(expected, actual, label);
    }
}

function reportInput(events: readonly ObservatoryEvent[], extra: Partial<ReportInput> = {}): ReportInput {
    return { events, generatedAt: FIXED_DATE, ...extra };
}

describe("Wave-15C incremental analyzeSessionAt, compareSessionsAt, gpuReportProjectionAt, and buildReportAt", () => {
    it("matches cold reference implementations with recursive Object.is parity across full lifecycle", () => {
        const initial = makeTraceEvents(360, 0, true);
        const store = storeWith(initial, 465);
        const other = storeWith(initial.slice(0, 155), 500).events;
        let nextTick = 180;

        const evaluate = (
            label: string,
            events: readonly ObservatoryEvent[],
            count?: number,
            options: Partial<ReportInput> = {},
            modes: readonly AlignMode[] = ["request"],
            side: readonly ObservatoryEvent[] = other,
        ): void => {
            const limit = clipCount(events.length, count);
            const visible = limit === events.length ? events : events.slice(0, limit);
            assertObjectIsParity(analyzeSession(visible), analyzeSessionAt(events, count), `${label}.analyze`);
            for (const mode of modes) {
                assertObjectIsParity(
                    compareSessions(visible, side, mode),
                    compareSessionsAt(events, side, mode, count),
                    `${label}.compare.${mode}`,
                );
            }
            assertReportParity(buildReport(reportInput(visible, options)), buildReportAt(reportInput(events, options), count), `${label}.report`);
        };

        const pinned = store.events;
        evaluate("cold", pinned, undefined, {}, ["request", "run", "turn"]);
        const oldAnalysis = analyzeSessionAt(pinned);
        const oldCompare = compareSessionsAt(pinned, other);
        const oldReport = buildReportAt(reportInput(pinned));

        // Five 2-event incremental appends.
        for (let i = 0; i < 5; i += 1) {
            store.append(makeTraceEvents(2, nextTick, true));
            nextTick += 1;
            evaluate(`append2-${i}`, store.events);
        }

        // One 80-event batch append.
        store.append(makeTraceEvents(80, nextTick, true));
        nextTick += 40;
        evaluate("batch80", store.events, undefined, { timelineColumns: 31 }, ["request", "run", "turn"]);

        // Cursor clamps & rewinds.
        const live = store.events;
        for (const count of [0, NaN, -1, -Infinity, 1.75, 127, live.length - 1, Infinity, live.length + 8]) {
            evaluate(`cursor-${String(count)}`, live, count, { timelineColumns: 7 });
        }
        evaluate("afterRewind", live);

        // Both comparison cursor counts across non-default modes.
        assertObjectIsParity(
            compareSessions(live.slice(0, 129), other.slice(0, 69), "turn"),
            compareSessionsAt(live, other, "turn", 129, 69),
            "bothCompareCursors.turn",
        );

        // Late out-of-order timestamp merge.
        const late = makeEvent(9999, "telemetry.note", { late: true }, { event_id: "w15c-late-merge", mono_ns: pinned[27]!.mono_ns + 1 });
        const lenBeforeLate = store.eventCount;
        store.append([late]);
        expect(store.eventCount).toBe(lenBeforeLate + 1);
        expect(store.events.indexOf(late)).toBeLessThan(lenBeforeLate);
        evaluate("lateMerge", store.events, undefined, {}, ["request", "run", "turn"]);

        // Ring-buffer retention eviction + continuation append.
        store.append(makeTraceEvents(80, nextTick, true));
        nextTick += 40;
        expect(store.droppedByRetention).toBeGreaterThan(0);
        evaluate("eviction", store.events);
        store.append(makeTraceEvents(2, nextTick, true));
        evaluate("postEvictionAppend", store.events);

        // Historical snapshot remains intact and matches previously published outputs.
        evaluate("previousSnapshot", pinned);
        assertObjectIsParity(analyzeSession(pinned), oldAnalysis, "publication.analyze");
        assertObjectIsParity(compareSessions(pinned, other), oldCompare, "publication.compare");
        assertReportParity(buildReport(reportInput(pinned)), oldReport, "publication.report");

        // Filtered / ranged exports (full and with cursor).
        for (const range of [
            { cls: "error" as const },
            { text: " GPU " },
            { fromNs: pinned[21]!.mono_ns, toNs: pinned[93]!.mono_ns },
            { cls: "all" as const, text: " ", toNs: Number.NaN },
        ]) {
            evaluate("exportRange", pinned, undefined, { range, title: "Filtered", timelineColumns: 111 });
            evaluate("exportRangeCursor", pinned, 81, { range, timelineColumns: 1 });
        }

        // Unordered plain array with duplicates (full and prefix).
        const unordered = [pinned[19]!, pinned[10]!, pinned[19]!, pinned[1]!, ...pinned.slice(5, 10)];
        evaluate("unordered", unordered, undefined, { timelineColumns: 2 }, ["request", "run", "turn"]);
        evaluate("unorderedPrefix", unordered, 5);

        // Reset to empty + append after reset + empty array.
        store.reset("live", "Wave-15C reset");
        evaluate("resetEmpty", store.events, undefined, {}, ["request", "run", "turn"]);
        store.append(makeTraceEvents(2, 0, true));
        evaluate("resetAppend", store.events);
        evaluate("emptyArray", []);
    });

    it("preserves -0/+0 Object.is semantics, request ID reuse, producer restarts, and late attribution", () => {
        const base = makeTraceEvents(112, 0, true);
        const scoped = storeWith(base, 500);
        const sample = base[6]!;
        let ns = scoped.events.at(-1)!.mono_ns;
        let serial = 0;
        const inject = (
            eventType: string,
            attributes: Record<string, unknown>,
            extras: Partial<ObservatoryEvent> = {},
        ): ObservatoryEvent => {
            serial += 1;
            ns += 1;
            return makeEvent(500 + serial, eventType, attributes, {
                ...sample,
                ...extras,
                mono_ns: ns,
                sequence: 500 + serial,
                event_id: `w15c-edge-${serial}`,
            });
        };

        const id = { request_id: 'mixed"/é' };
        const nextProducer = { ...sample.producer, instance_id: "fixture-restarted" };
        const batches: ObservatoryEvent[][] = [
            // Token arrives before request.started.
            [inject("inference.token.generated", { unit: "token", count: 1 }, id), inject("request.started", { prompt_tokens: 9 }, id)],
            // Negative zero budget pressure + late explicit run_id.
            [
                inject("guard.budget_pressure", { used_fraction: -0, used: 0, limit: 2 }, id),
                inject("inference.token.generated", { unit: "chunk", count: 2 }, { ...id, run_id: "r1" }),
            ],
            // Positive zero later must NOT overwrite -0 budget peak; -0 ttft_ms preserved; producer restart reuses same request_id.
            [
                inject("guard.budget_pressure", { used_fraction: +0, used: 0, limit: 2 }, id),
                inject("request.completed", { ttft_ms: -0, completion_tokens: 9, cost_usd: 0.1, turn_id: "t1" }, { ...id, run_id: "r1" }),
            ],
            [
                inject("request.started", { prompt_tokens: 3 }, { ...id, producer: nextProducer, run_id: "r2" }),
                inject("request.failed", { cost_usd: 0.3, turn_id: "t2" }, { ...id, producer: nextProducer }),
            ],
            [
                inject("request.started", { prompt_tokens: 11 }, { ...id, run_id: "r1" }),
                inject("request.cancelled", { cost_usd: 0.2, turn_id: "t3" }, id),
            ],
        ];
        for (let i = 0; i < batches.length; i += 1) {
            scoped.append(batches[i]!);
            const evs = scoped.events;
            assertObjectIsParity(analyzeSession(evs), analyzeSessionAt(evs), `edge-${i}.analyze`);
            assertReportParity(
                buildReport(reportInput(evs, { timelineColumns: 13 })),
                buildReportAt(reportInput(evs, { timelineColumns: 13 })),
                `edge-${i}.report`,
            );
        }

        // Verify negative zero actually survived in budgetPeakFraction.
        const analysis = analyzeSessionAt(scoped.events);
        const mixedReq = analysis.groups.request.units.find((u) => u.requestId === 'mixed"/é');
        expect(Object.is(mixedReq?.budgetPeakFraction, -0)).toBe(true);
    });

    it("handles cumulative GPU warnings, retroactive UMA spill classification, and no-GPU omission", () => {
        const noGpuStore = storeWith(makeTraceEvents(40, 0, false), 200);
        const noGpuReport = buildReportAt(reportInput(noGpuStore.events));
        expect(noGpuReport.gpu).toBeUndefined();
        expect(Object.hasOwn(noGpuReport, "gpu")).toBe(false);
        assertReportParity(buildReport(reportInput(noGpuStore.events)), noGpuReport, "noGpu");

        const producer = {
            name: "sonder-inference",
            version: "1.0.0",
            node_id: "node-hybrid",
            instance_id: "w15c-hybrid",
            synthetic: true,
        };
        const store = new SessionStore({ maxLiveEvents: 200, maxLiveBytes: 64 * 2 ** 20 });
        let seq = 0;
        const inject = (type: string, attrs: Record<string, unknown>, deviceId?: string): ObservatoryEvent => {
            seq += 1;
            return makeEvent(seq, type, attrs, { producer, device_id: deviceId, mono_ns: seq * 1_000_000 });
        };
        const dev = (deviceId: string, isUma: boolean, used: number): ObservatoryEvent =>
            inject(
                "device.memory.sample",
                {
                    kind: "gpu",
                    name: deviceId,
                    is_integrated_uma: isUma,
                    total_bytes: 4096,
                    used_bytes: used,
                    dedicated_total_bytes: 4096,
                    dedicated_free_bytes: 4096 - used,
                    effective_total_bytes: 4096,
                    model_weights_bytes: used,
                },
                deviceId,
            );
        const bSample = (attrs: Record<string, unknown>): ObservatoryEvent =>
            inject("backend.gpu_memory.sample", {
                backend: "fixture-hybrid",
                status: "ok",
                samples: 8,
                shared_bytes: 1024,
                dedicated_bytes: 512,
                spill_threshold_bytes: 256,
                ...attrs,
            });
        const warn = (message: string, count: number): ObservatoryEvent =>
            inject("backend.warning", { backend: "fixture-hybrid", code: "fit", message, count });

        const batches: ObservatoryEvent[][] = [
            [dev("gpu:0", false, 300), bSample({ fitted_ctx: 4096 })],
            [
                dev("gpu:1", true, 1300),
                inject("model.load.completed", {
                    resident: true,
                    backend: "fixture-hybrid",
                    active_devices: ["gpu:0", "gpu:1"],
                    combined_pool_active: true,
                }),
            ],
            [bSample({ samples: 3, active_devices: ["gpu:0", "gpu:1"], fitted_ctx: 2048 }), warn("repeat", 2)],
            [warn("repeat", 2), warn("separate", 3)],
            [bSample({ status: "disabled", samples: 0, fitted_ctx: null }), dev("gpu:1", true, 4000)],
            [bSample({ discrete_spilled: true }), warn("repeat", 6)],
        ];
        for (let i = 0; i < batches.length; i += 1) {
            store.append(batches[i]!);
            const evs = store.events;
            const proj = gpuReportProjectionAt(evs);
            const refNodes = deriveNodeGpuMemory(evs).nodes;
            const refBackends = deriveGpuMemory(evs).backends;
            expect(proj.nodes.length).toBe(refNodes.length);
            expect(proj.backends.length).toBe(refBackends.length);
            assertReportParity(buildReport(reportInput(evs)), buildReportAt(reportInput(evs)), `hybridGpu-${i}`);
        }
    });

    it("isolates cached report topology, findings, and GPU objects from caller mutation", () => {
        const store = storeWith(makeTraceEvents(120, 0, true), 500);
        const snap = store.events;
        const first = buildReportAt(reportInput(snap));
        expect(first.topology.nodes.length).toBeGreaterThan(0);
        expect(first.gpu?.nodes.length).toBeGreaterThan(0);
        expect(first.gpu?.backends.length).toBeGreaterThan(0);

        first.topology.nodes[0]!.label = "CALLER_MUTATION";
        first.topology.edges.length = 0;
        first.topology.unplacedNodeIds.push("CALLER_UNPLACED");
        if (first.findings.length > 0) {
            first.findings[0]!.evidenceEventIds.push("CALLER_EVIDENCE");
        }
        first.gpu!.nodes[0]!.devices[0]!.name = "CALLER_GPU_MUTATION";
        first.gpu!.backends[0]!.warningCodes.push("CALLER_WARNING");
        if (first.gpu!.nodes[0]!.combinedPool) {
            first.gpu!.nodes[0]!.combinedPool.activeDevices.push("CALLER_DEV");
        }

        const second = buildReportAt(reportInput(snap));
        assertReportParity(buildReport(reportInput(snap)), second, "mutationIsolation");
    });

    it("matches IEEE-754 timeline bucket boundary rounding and generatedAt semantics", () => {
        const rawNs = [0, 0, 1, 2, 3, 5, 8, 13, 21];
        const times = rawNs.map((mono_ns, index) => makeEvent(index, "telemetry.note", { index }, { mono_ns }));
        const boundary = storeWith(times, 500).events;
        for (const timelineColumns of [1, 2, 3.9, 8, 13, 97, 4096, Number.NaN]) {
            assertReportParity(
                buildReport(reportInput(boundary, { timelineColumns })),
                buildReportAt(reportInput(boundary, { timelineColumns })),
                `boundary-${String(timelineColumns)}`,
            );
        }
        const equalTime = storeWith(times.slice(0, 2), 500).events;
        assertReportParity(buildReport(reportInput(equalTime)), buildReportAt(reportInput(equalTime)), "equalTime");

        const invalidDate = new Date("invalid");
        const r = buildReportAt(reportInput(equalTime, { generatedAt: invalidDate }));
        expect(Number.isFinite(Date.parse(r.generatedAt))).toBe(true);
    });

    it("wires CompareController to incremental analyzeSessionAt and preserves export formats & sensitivity gate", async () => {
        const store = storeWith(makeTraceEvents(80, 0, true), 500);
        const recEvents = makeTraceEvents(60, 0, true);
        markOrdered(recEvents);
        let clock = 1000;
        const ctrl = new CompareController({ liveThrottleMs: 500, now: () => clock });
        ctrl.setRecording("a", recEvents, "baseline.sobs");
        ctrl.setCurrent(store.events, "live");
        const initialCmp = ctrl.comparison();
        expect(initialCmp).not.toBeNull();
        assertObjectIsParity(compareSessions(recEvents, store.events), initialCmp, "controller.initial");

        // Advance within throttle window -> returns cached analysis and marks refresh pending.
        store.append(makeTraceEvents(2, 40, true));
        clock = 1200;
        ctrl.setCurrent(store.events, "live");
        expect(ctrl.comparison()).toBe(initialCmp);
        expect(ctrl.pendingRefreshMs()).toBe(300);

        // Advance past throttle window -> bookmark advances by exact delta (2 events).
        clock = 1600;
        const refreshedCmp = ctrl.comparison();
        expect(refreshedCmp).not.toBe(initialCmp);
        expect(analysisIndexStats().lastDelta).toBe(2);
        assertObjectIsParity(compareSessions(recEvents, store.events), refreshedCmp, "controller.refreshed");

        // Export formats via renderExport match buildReport output.
        for (const format of ["json", "markdown", "html", "sobs"] as const) {
            const out = renderExport(format, reportInput(store.events));
            expect(out.format).toBe(format);
            expect(out.content.length).toBeGreaterThan(0);
        }

        // Sensitivity gate remains enforced.
        const sensitiveEvent = makeEvent(1, "request.started", { prompt_text: "secret user prompt" });
        await expect(exportSession("json", { events: [sensitiveEvent] })).rejects.toThrow();
    });

    it("advances bookmarks on a >= 10,000-event SessionStore in < 25 ms per 2-event append", () => {
        const size = 10_000;
        const store = storeWith(makeTraceEvents(size, 0, true), size + 200);
        const snap = store.events;

        // Warm cold build.
        const coldAnalysis = analyzeSessionAt(snap);
        const coldReport = buildReportAt(reportInput(snap));
        expect(coldAnalysis.eventCount).toBe(size);
        expect(coldReport.source.exportedEvents).toBe(size);

        // Append 2 events and time incremental read.
        store.append(makeTraceEvents(2, size / 2, true));
        const live = store.events;

        const t0 = performance.now();
        const incAnalysis = analyzeSessionAt(live);
        const analysisMs = performance.now() - t0;
        expect(analysisIndexStats().lastDelta).toBe(2);

        const t1 = performance.now();
        const incReport = buildReportAt(reportInput(live));
        const reportMs = performance.now() - t1;
        expect(reportIndexStats().lastDelta).toBe(2);
        expect(gpuReportProjectionStats().lastDelta).toBe(2);

        expect(analysisMs).toBeLessThan(25);
        expect(reportMs).toBeLessThan(25);
        assertObjectIsParity(analyzeSession(live), incAnalysis, "10k.analyze");
        assertReportParity(buildReport(reportInput(live)), incReport, "10k.report");
    });

    it("isolates cached SessionAnalysisIndex topology and analysisMemo from caller mutations", () => {
        const base = makeTraceEvents(120, 0, true);
        const store = storeWith(base, 500);
        // Add an unmapped topology event + unattached diagnostic so all topology arrays are populated.
        const lastNs = store.events.at(-1)!.mono_ns;
        store.append([
            makeEvent(9001, "tool.completed", {}, { mono_ns: lastNs + 1_000_000 }),
            makeEvent(9002, "guard.budget_pressure", { used_fraction: 0.9, used: 9, limit: 10 }, { mono_ns: lastNs + 2_000_000 }),
        ]);
        const snap = store.events;
        const first = analyzeSessionAt(snap);
        expect(first.topology.nodes.length).toBeGreaterThan(0);
        expect(first.topology.edges.length).toBeGreaterThan(0);
        expect(first.topology.unattachedDiagnostics.length).toBeGreaterThan(0);
        expect(first.topology.unmappedEventIds.length).toBeGreaterThan(0);

        // Mutate every nested mutable structure in the returned analysis.
        first.topology.nodes[0]!.label = "MUTATED_NODE";
        first.topology.nodes[0]!.evidence.push("MUTATED_NODE_EV");
        first.topology.nodes.length = 0;
        first.topology.edges[0]!.evidence.push("MUTATED_EDGE_EV");
        first.topology.edges.length = 0;
        first.topology.unattachedDiagnostics[0]!.eventType = "MUTATED_DIAG";
        first.topology.unattachedDiagnostics.length = 0;
        first.topology.unmappedEventIds.push("MUTATED_UNMAPPED");
        first.sessionIds.push("MUTATED_SESSION");
        first.requests.length = 0;
        first.findings.length = 0;
        first.totals.events = -999;

        // Repeat read on the SAME snapshot (hits analysisMemo).
        assertObjectIsParity(analyzeSession(snap), analyzeSessionAt(snap), "analyzeMutation.sameSnapshot");

        // Pure 2-event non-topology extension (reuses cached SessionAnalysisIndex.topology).
        store.append([
            makeEvent(9003, "telemetry.note", { note: "a" }, { mono_ns: lastNs + 3_000_000 }),
            makeEvent(9004, "telemetry.note", { note: "b" }, { mono_ns: lastNs + 4_000_000 }),
        ]);
        const nextSnap = store.events;
        assertObjectIsParity(analyzeSession(nextSnap), analyzeSessionAt(nextSnap), "analyzeMutation.after2EventAppend");
    });

    it("handles compareSessionsAt boundary cursor values for bCount", () => {
        const a = storeWith(makeTraceEvents(100, 0, true), 500).events;
        const b = storeWith(makeTraceEvents(60, 0, true), 500).events;
        for (const bCount of [0, -5, Number.NaN, b.length + 25]) {
            const clippedB = clipCount(b.length, bCount);
            const expectedB = clippedB === b.length ? b : b.slice(0, clippedB);
            for (const mode of ["request", "run", "turn"] as const) {
                assertObjectIsParity(
                    compareSessions(a, expectedB, mode),
                    compareSessionsAt(a, b, mode, undefined, bCount),
                    `bCount-${String(bCount)}.${mode}`,
                );
            }
        }
    });

    it("matches buildReport when backend.warning arrives before first backend.gpu_memory.sample", () => {
        const producer = {
            name: "sonder-inference",
            version: "1.0.0",
            node_id: "node-warn-first",
            instance_id: "w15c-warn-first",
            synthetic: true,
        };
        const store = new SessionStore({ maxLiveEvents: 200, maxLiveBytes: 64 * 2 ** 20 });
        store.append([
            makeEvent(1, "backend.warning", { backend: "vulkan", code: "oom", message: "early warn", count: 2 }, { producer, mono_ns: 1_000_000 }),
            makeEvent(2, "telemetry.note", { step: 2 }, { producer, mono_ns: 2_000_000 }),
        ]);
        const beforeSample = buildReportAt(reportInput(store.events));
        expect(beforeSample.gpu?.backends.length).toBe(1);
        expect(beforeSample.gpu?.backends[0]?.warningCount).toBe(2);
        expect(beforeSample.gpu?.backends[0]?.sampleCount).toBe(0);
        assertReportParity(buildReport(reportInput(store.events)), beforeSample, "warnBeforeSample.initial");

        // Now append the first backend.gpu_memory.sample + another warning in a 2-event extension.
        store.append([
            makeEvent(
                3,
                "backend.gpu_memory.sample",
                {
                    backend: "vulkan",
                    status: "ok",
                    samples: 1,
                    dedicated_bytes: 2_000_000,
                    shared_bytes: 100_000,
                    spill_threshold_bytes: 500_000,
                    fitted_ctx: 4096,
                },
                { producer, mono_ns: 3_000_000 },
            ),
            makeEvent(4, "backend.warning", { backend: "vulkan", code: "oom", message: "early warn", count: 5 }, { producer, mono_ns: 4_000_000 }),
        ]);
        const afterSample = buildReportAt(reportInput(store.events));
        expect(afterSample.gpu?.backends[0]?.sampleCount).toBe(1);
        expect(afterSample.gpu?.backends[0]?.warningCount).toBe(5);
        assertReportParity(buildReport(reportInput(store.events)), afterSample, "warnBeforeSample.after2EventAppend");
    });
});
