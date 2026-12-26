import { deepStrictEqual } from "node:assert/strict";
import { describe, expect, it } from "vitest";
import type { ObservatoryEvent } from "../src/protocol/events";
import { deriveRequestLifecycles, MAX_LIFECYCLE_TRANSITIONS, type RequestLifecycle } from "../src/replay/lifecycle";
import { markOrdered } from "../src/replay/lookup";
import { orderEvents } from "../src/replay/order";
import { SessionStore, snapshotBacking } from "../src/replay/session";
import {
    buildHistory,
    buildHistoryFresh,
    historyWorkCounts,
    HISTORY_ROWS,
    mergeSamples,
    updateHistory,
    type HistoryState,
    type ModelHistory,
} from "../src/xray3d/history";

// SYNTHETIC: deterministic Wave-13A parity, IEEE-754 zero-ULP, snapshot isolation, and persistent-vector tests.

const MODEL = { key: "xr-w13#1", hardFaultTracing: "on", layerCount: 8 } as const;
const OPTS = { session: "w13a" } as const;

function makeLcg(seed: number): () => number {
    let x = seed >>> 0;
    return () => {
        x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
        return x;
    };
}

function makeHistoryBatches(ticks: number, seed = 0x50de1301): ObservatoryEvent[][] {
    const nextRand = makeLcg(seed);
    const totals = [2, 0, 1, 0, 3, 1, 0, 2];
    let seq = 0;
    let id = 0;
    const batches: ObservatoryEvent[][] = new Array(ticks);
    for (let t = 0; t < ticks; t += 1) {
        if (t > 0 && t % 397 === 0) {
            seq += 2;
        }
        const shares: (number | null)[] = new Array(8);
        for (let s = 0; s < 8; s += 1) {
            const r = nextRand() % 100;
            shares[s] = (t + s) % 37 === 0 ? null : r / 100;
        }
        const e1 = {
            schema: "sonder.observatory.event/1",
            event_id: `w13r-${++id}`,
            sequence: seq++,
            event_type: "xray.residency.sample",
            wall_time: "2026-01-01T00:00:00.000Z",
            mono_ns: t * 1000 + 10,
            session_id: "w13-sess",
            run_id: null,
            request_id: null,
            model_instance_id: null,
            device_id: null,
            producer: {
                name: "sonder-xray",
                version: "0.2.0",
                node_id: "node-w13",
                instance_id: "xr-w13",
                role: "system",
                synthetic: true,
                stream: "samples",
            },
            sampling: { level: "standard", sampled: true },
            attributes: { model: "w13-model", model_file: "w13.gguf", mapping: 1, layer_count: 8, layer_bucket: 1, layers: shares },
        } as unknown as ObservatoryEvent;
        const hard = t % 5 === 0 ? 1 : 0;
        if (hard) {
            totals[t % 8]! += 1;
        }
        let sum = 0;
        for (let s = 0; s < 8; s += 1) {
            sum += totals[s]!;
        }
        const e2 = {
            schema: "sonder.observatory.event/1",
            event_id: `w13f-${++id}`,
            sequence: seq++,
            event_type: "xray.faults.sample",
            wall_time: "2026-01-01T00:00:00.000Z",
            mono_ns: t * 1000 + 20,
            session_id: "w13-sess",
            run_id: null,
            request_id: null,
            model_instance_id: null,
            device_id: null,
            producer: {
                name: "sonder-xray",
                version: "0.2.0",
                node_id: "node-w13",
                instance_id: "xr-w13",
                role: "system",
                synthetic: true,
                stream: "samples",
            },
            sampling: { level: "standard", sampled: true },
            attributes: {
                model: "w13-model",
                model_file: "w13.gguf",
                mapping: 1,
                hard_faults: hard,
                hard_faults_total: sum,
                layer_bucket: 1,
                layers_total: totals.slice(),
            },
        } as unknown as ObservatoryEvent;
        batches[t] = [e1, e2];
    }
    return batches;
}

function assertObjectIsEqual(a: unknown, b: unknown, path = "root"): void {
    if (Object.is(a, b)) {
        return;
    }
    if (b === null || typeof b !== "object" || a === null || typeof a !== "object") {
        throw new Error(`Object.is mismatch at ${path}: ${String(a)} vs ${String(b)}`);
    }
    if (Array.isArray(a) || Array.isArray(b)) {
        expect(Array.isArray(a), `${path} isArray`).toBe(Array.isArray(b));
        const aa = a as unknown[];
        const bb = b as unknown[];
        expect(aa.length, `${path}.length`).toBe(bb.length);
        for (let i = 0; i < bb.length; i += 1) {
            assertObjectIsEqual(aa[i], bb[i], `${path}[${i}]`);
        }
        return;
    }
    const ao = a as Record<string, unknown>;
    const bo = b as Record<string, unknown>;
    expect(Object.keys(ao), `${path} keys`).toEqual(Object.keys(bo));
    for (const k of Object.keys(bo)) {
        assertObjectIsEqual(ao[k], bo[k], `${path}.${k}`);
    }
}

function assertHistoryBitEqual(actual: ModelHistory, expected: ModelHistory): void {
    expect(Object.keys(actual)).toEqual(Object.keys(expected));
    for (const k of Object.keys(expected) as (keyof ModelHistory)[]) {
        if (k !== "events") {
            assertObjectIsEqual(actual[k], expected[k], k);
        }
    }
    // Check ordered Map entries by exact reference identity.
    expect(actual.events instanceof Map).toBe(true);
    expect(actual.events.size).toBe(expected.events.size);
    const ait = actual.events.entries();
    for (const [k, v] of expected.events) {
        const next = ait.next();
        expect(next.done).toBe(false);
        expect(next.value![0]).toBe(k);
        expect(next.value![1]).toBe(v);
    }
    expect(ait.next().done).toBe(true);
    // Repeated reads return the cached materialized arrays/maps.
    expect(actual.rows).toBe(actual.rows);
    expect(actual.events).toBe(actual.events);
    deepStrictEqual(actual, expected);
}

const REQ_PRODUCER = {
    name: "synthetic-inference",
    version: "1.0.0",
    node_id: "node-r",
    instance_id: "infer-w13",
    role: "inference",
    synthetic: true,
};

function makeRequestEvent(i: number, type: string, rid: string, extra: Record<string, unknown> = {}): ObservatoryEvent {
    return {
        schema: "sonder.observatory.event/1",
        wall_time: "2026-01-01T00:00:00.000Z",
        event_id: `req-${i}`,
        event_type: type,
        mono_ns: i * 10,
        sequence: i,
        session_id: "w13-req-sess",
        run_id: null,
        request_id: rid,
        producer: REQ_PRODUCER,
        attributes: {},
        ...extra,
    } as unknown as ObservatoryEvent;
}

function freshLifecycles(events: readonly ObservatoryEvent[]): RequestLifecycle[] {
    const copy = Array.from(events);
    markOrdered(copy);
    return deriveRequestLifecycles(copy);
}

describe("Wave-13A fast incremental history spine", () => {
    it("defers row and event materialization on updateHistory until accessed", () => {
        const store = new SessionStore({ maxLiveEvents: 50_000 });
        store.reset("live", "w13-lazy");
        const batches = makeHistoryBatches(600);
        const before = historyWorkCounts();
        let state: HistoryState | null = null;
        let last: ModelHistory | null = null;
        for (let t = 0; t < batches.length; t += 1) {
            store.append(batches[t]!);
            const res = updateHistory(state, store.events, MODEL, { session: "w13-lazy" });
            state = res.state;
            last = res.history;
        }
        const afterUpdateOnly = historyWorkCounts();
        expect(afterUpdateOnly.rowsBuilt - before.rowsBuilt).toBe(0);
        expect(afterUpdateOnly.eventsScanned - before.eventsScanned).toBe(batches.length * 2);

        const rows = last!.rows;
        const afterRows = historyWorkCounts();
        expect(rows.length).toBe(HISTORY_ROWS);
        expect(afterRows.rowsBuilt - before.rowsBuilt).toBe(HISTORY_ROWS);
        assertHistoryBitEqual(last!, buildHistoryFresh([...store.events], MODEL));
    });

    it("preserves exact IEEE-754 sequential accumulation, -0 fault deltas, NaN/Inf/null handling, and +-0 timestamp ties", () => {
        // Sequential cancellation witness in a real width-4 bin: [1, 0, 2^-53, 2^-53].
        const tricky = makeHistoryBatches(480, 123);
        const witnessVals = [1, 0, 2 ** -53, 2 ** -53];
        for (let i = 0; i < 4; i += 1) {
            ((tricky[i]![0]!.attributes as Record<string, unknown>).layers as number[])[0] = witnessVals[i]!;
        }
        const flat = tricky.flat();
        const res = updateHistory(null, flat, MODEL, OPTS);
        const row0 = res.history.rows[0]!;
        expect(row0.width).toBe(4);
        expect(Object.is(row0.shares[0], 0.25)).toBe(true);
        const wrongTree = (1 + (2 ** -53 + 2 ** -53)) / 4;
        expect(Object.is(wrongTree, 0.25)).toBe(false);
        assertHistoryBitEqual(res.history, buildHistoryFresh(flat, MODEL));

        // Signed zero, NaN, Infinity, clamping, fractional totals, schema switches, missing pairs, and gaps.
        const odd = makeHistoryBatches(28, 777);
        const attr = (i: number, j: number) => odd[i]![j]!.attributes as Record<string, unknown>;
        (odd[0]![0] as { mono_ns: number }).mono_ns = -0;
        attr(0, 0).layers = [-0, NaN, Infinity, -2, 1.1, null, 1e-320, undefined];
        (attr(0, 1).layers_total as number[])[0] = 0;
        attr(1, 1).hard_faults = 1;
        (attr(1, 1).layers_total as number[])[0] = -0;
        attr(2, 0).layers = [null, undefined, NaN];
        attr(3, 0).layers = [0.1, 0.3, 0.4];
        attr(4, 0).layer_bucket = 2;
        attr(5, 0).layers = Array.from({ length: 75 }, (_, i) => (i % 7) / 8);
        attr(6, 0).layer_count = NaN;
        attr(7, 1).layers_total = [0.125, 0.3, -2, Infinity];
        attr(8, 1).layers_total = [0.375, 0.7, NaN];
        attr(8, 1).hard_faults = 1;
        attr(9, 1).mapping = 2;
        (odd[10]![0]!.producer as { stream: string }).stream = "other";
        (odd[11]![1]!.producer as { node_id: string }).node_id = "other";
        (odd[13]![1] as { event_type: string }).event_type = "xray.status";
        (odd[16]![0]!.attributes as Record<string, unknown>).mapping = 3;
        attr(17, 1).layer_bucket = 2;
        attr(19, 1).layers_total = null;
        attr(20, 0).layers = false;
        attr(21, 0).mapping = null;
        (odd[22]![0]!.producer as { instance_id: string | null }).instance_id = null;

        let state: HistoryState | null = null;
        const stream: ObservatoryEvent[] = [];
        let sawNegZeroFault = false;
        for (const pair of odd) {
            stream.push(...pair);
            const r = updateHistory(state, stream, MODEL, { ...OPTS, pureAppend: true });
            state = r.state;
            if (stream.length === 4) {
                sawNegZeroFault = Object.is(r.history.rows.at(-1)!.faults[0], -0);
                expect(sawNegZeroFault).toBe(true);
            }
            assertHistoryBitEqual(r.history, buildHistoryFresh([...stream], MODEL));
        }
        expect(sawNegZeroFault).toBe(true);

        // NaN mono_ns and NaN model.layerCount.
        const nanEvent = { ...flat[0]!, mono_ns: NaN } as ObservatoryEvent;
        const nanRes = updateHistory(state, [nanEvent], MODEL, { ...OPTS, pureAppend: true });
        assertHistoryBitEqual(nanRes.history, buildHistoryFresh([nanEvent], MODEL));
        const emptyNan = updateHistory(null, [], { ...MODEL, layerCount: NaN }, OPTS);
        assertHistoryBitEqual(emptyNan.history, buildHistoryFresh([], { ...MODEL, layerCount: NaN }));
    });

    it("isolates unpaired -> paired snapshots, supports O(1) tracing toggles while counting hidden faults, and resists caller row-array mutation", () => {
        const store = new SessionStore({ maxLiveEvents: 50_000 });
        store.reset("live", "w13-iso");
        const batches = makeHistoryBatches(2000, 0x12345678);
        let state: HistoryState | null = null;
        const frozen: { history: ModelHistory; copy: ObservatoryEvent[] }[] = [];

        for (let t = 0; t < batches.length; t += 1) {
            const pair = batches[t]!;
            const split = t === 240 || t === 479 || t === 959 || t === 1919;
            if (split) {
                store.append([pair[0]!]);
                const snap = store.events;
                const r = updateHistory(state, snap, MODEL, { session: "w13-iso" });
                state = r.state;
                frozen.push({ history: r.history, copy: [...snap] });
                store.append([pair[1]!]);
            } else {
                store.append(pair);
            }
            // Deliver ticks while tracing is hidden on a middle window to prove hidden fault counting.
            const tracing = t >= 600 && t < 800 ? "off" : "on";
            const r = updateHistory(state, store.events, { ...MODEL, hardFaultTracing: tracing }, { session: "w13-iso" });
            state = r.state;
            if (t === 799) {
                expect(r.history.traced).toBe(false);
                expect(r.history.faultedSamples).toBe(0);
            }
            if (t % 250 === 249) {
                const rows = r.history.rows;
                expect(rows.at(-1)!.to).toBe(t);
                // Mutating the returned rows array must never affect cached d-run templates or rings.
                rows.length = 0;
            }
        }

        // Toggle tracing back on / unavailable / off / on on the same watermark.
        for (const tracing of ["on", "unavailable: cold", "off", "on"] as const) {
            const r = updateHistory(state, store.events, { ...MODEL, hardFaultTracing: tracing }, { session: "w13-iso" });
            state = r.state;
            expect(r.mode).toBe("hit");
            assertHistoryBitEqual(r.history, buildHistoryFresh([...store.events], { ...MODEL, hardFaultTracing: tracing }));
        }

        // Read all older unpaired snapshots AFTER the pairs completed in reverse order.
        for (const { history, copy } of frozen.reverse()) {
            assertHistoryBitEqual(history, buildHistoryFresh(copy, MODEL));
        }
    });

    it("handles retention drops, shrink, out-of-order merges, error poisoning, and Wave-12A snapshot invariants", () => {
        const store = new SessionStore({ maxLiveEvents: 600 });
        store.reset("live", "w13-drop");
        const batches = makeHistoryBatches(450, 0xabcdef12);
        let state: HistoryState | null = null;
        let drops = 0;
        for (let t = 0; t < batches.length; t += 1) {
            const prevDrops = store.droppedByRetention;
            store.append(batches[t]!);
            const dropped = store.droppedByRetention !== prevDrops;
            if (dropped) {
                drops += 1;
            }
            const r = updateHistory(state, store.events, MODEL, { session: "w13-drop", pureAppend: true });
            state = r.state;
            if (dropped) {
                expect(r.mode).toBe("rebuild");
                assertHistoryBitEqual(r.history, buildHistoryFresh([...store.events], MODEL));
            }
        }
        expect(drops).toBeGreaterThan(0);

        // Wave-12A snapshotBacking prototype-inheritance protection remains intact.
        const snap = store.events;
        expect(snapshotBacking(snap)).not.toBeNull();
        expect(snapshotBacking(Object.create(snap))).toBeNull();
        expect(snapshotBacking(new Proxy(snap, {}))).toBeNull();

        // Mid-ingest and view getter exceptions poison _internal.watermark to -1 before rethrowing.
        const base = batches.slice(0, 10).flat();
        const tail = batches.slice(10, 11).flat();
        const init = updateHistory(null, base, MODEL, { session: "w13-err", pureAppend: true });
        const badEvent = {
            ...batches[11]![0]!,
            get event_type(): string {
                throw new Error("boom-ev");
            },
        } as unknown as ObservatoryEvent;
        expect(() => updateHistory(init.state, [...base, ...tail, badEvent], MODEL, { session: "w13-err", pureAppend: true })).toThrow("boom-ev");
        expect(init.state._internal.watermark).toBe(-1);
        expect(init.state._internal.firstEvent).toBeNull();

        const recovered = updateHistory(init.state, [...base, ...tail], MODEL, { session: "w13-err", pureAppend: true });
        expect(recovered.mode).toBe("rebuild");
        assertHistoryBitEqual(recovered.history, buildHistoryFresh([...base, ...tail], MODEL));

        const badModel = {
            ...MODEL,
            get hardFaultTracing(): string {
                throw new Error("boom-trace");
            },
        };
        expect(() => updateHistory(recovered.state, [...base, ...tail], badModel, { session: "w13-err", pureAppend: true })).toThrow("boom-trace");
        expect(recovered.state._internal.watermark).toBe(-1);
        const recovered2 = updateHistory(recovered.state, [...base, ...tail], MODEL, { session: "w13-err", pureAppend: true });
        expect(recovered2.mode).toBe("rebuild");
        assertHistoryBitEqual(recovered2.history, buildHistoryFresh([...base, ...tail], MODEL));
    });

    it("matches Object.is +-0 mono_ns ties and -0 fault sums on width >= 2 merged bins across updateHistory, buildHistory, buildHistoryFresh, and mergeSamples", () => {
        // 242 ticks -> row 0 is a width-2 merged bin [0, 1]; row 1 is [2, 3].
        const negThenPos = makeHistoryBatches(241, 0x33445566);
        (negThenPos[0]![0] as { mono_ns: number }).mono_ns = -0;
        (negThenPos[1]![0] as { mono_ns: number }).mono_ns = 0;
        (negThenPos[0]![1]!.attributes as Record<string, unknown>).layers_total = [0, 0, 0, 0, 0, 0, 0, 0];
        (negThenPos[1]![1]!.attributes as Record<string, unknown>).hard_faults = 1;
        (negThenPos[1]![1]!.attributes as Record<string, unknown>).layers_total = [-0, 0, 0, 0, 0, 0, 0, 0];
        const flatNegPos = negThenPos.flat();

        const updNegPos = updateHistory(null, flatNegPos, MODEL, OPTS).history;
        const incNegPos = buildHistory(flatNegPos, MODEL);
        const freshNegPos = buildHistoryFresh(flatNegPos, MODEL);
        assertHistoryBitEqual(updNegPos, freshNegPos);
        assertHistoryBitEqual(incNegPos, freshNegPos);
        expect(updNegPos.rows[0]!.width).toBe(2);
        expect(Object.is(updNegPos.rows[0]!.newestNs, 0)).toBe(true);
        expect(Object.is(updNegPos.rows[0]!.oldestNs, 0)).toBe(true);
        expect(Object.is(freshNegPos.rows[0]!.newestNs, 0)).toBe(true);
        expect(Object.is(freshNegPos.rows[0]!.oldestNs, 0)).toBe(true);
        // On width >= 2, +0 + (-0) = +0 in IEEE-754 across all builders.
        expect(Object.is(updNegPos.rows[0]!.faults[0], 0)).toBe(true);
        expect(Object.is(freshNegPos.rows[0]!.faults[0], 0)).toBe(true);
        // Single-sample -0 fault delta stays -0 on width 1.
        const singleNeg = makeHistoryBatches(2, 0x11223344);
        (singleNeg[0]![1]!.attributes as Record<string, unknown>).layers_total = [0, 0, 0, 0, 0, 0, 0, 0];
        (singleNeg[1]![1]!.attributes as Record<string, unknown>).hard_faults = 1;
        (singleNeg[1]![1]!.attributes as Record<string, unknown>).layers_total = [-0, 0, 0, 0, 0, 0, 0, 0];
        const singleFlat = singleNeg.flat();
        const singleUpd = updateHistory(null, singleFlat, MODEL, OPTS).history;
        const singleFresh = buildHistoryFresh(singleFlat, MODEL);
        assertHistoryBitEqual(singleUpd, singleFresh);
        expect(Object.is(singleUpd.rows.at(-1)!.faults[0], -0)).toBe(true);

        // Verify [+0, -0] tie order gives -0 for both newestNs and oldestNs (matching mergeSamples).
        const posThenNeg = makeHistoryBatches(241, 0x66554433);
        (posThenNeg[0]![0] as { mono_ns: number }).mono_ns = 0;
        (posThenNeg[1]![0] as { mono_ns: number }).mono_ns = -0;
        const flatPosNeg = posThenNeg.flat();
        const updPosNeg = updateHistory(null, flatPosNeg, MODEL, OPTS).history;
        const incPosNeg = buildHistory(flatPosNeg, MODEL);
        const freshPosNeg = buildHistoryFresh(flatPosNeg, MODEL);
        assertHistoryBitEqual(updPosNeg, freshPosNeg);
        assertHistoryBitEqual(incPosNeg, freshPosNeg);
        expect(Object.is(updPosNeg.rows[0]!.newestNs, -0)).toBe(true);
        expect(Object.is(updPosNeg.rows[0]!.oldestNs, -0)).toBe(true);

        const msNegPos = mergeSamples(
            [
                { eventId: "a", faultsEventId: null, ns: -0, ordinal: 0, shares: [0.5], faults: [0], tickFaults: null },
                { eventId: "b", faultsEventId: null, ns: 0, ordinal: 1, shares: [0.5], faults: [-0], tickFaults: null },
            ],
            1,
        );
        const msPosNeg = mergeSamples(
            [
                { eventId: "a", faultsEventId: null, ns: 0, ordinal: 0, shares: [0.5], faults: [0], tickFaults: null },
                { eventId: "b", faultsEventId: null, ns: -0, ordinal: 1, shares: [0.5], faults: [-0], tickFaults: null },
            ],
            1,
        );
        expect(Object.is(msNegPos.newestNs, 0) && Object.is(msNegPos.oldestNs, 0)).toBe(true);
        expect(Object.is(msPosNeg.newestNs, -0) && Object.is(msPosNeg.oldestNs, -0)).toBe(true);
        expect(Object.is(msNegPos.faults[0], 0)).toBe(true);
    });

    it("materializes HISTORY_PROXY_HANDLER cleanly on defineProperty/freeze before first read, prototype inheritance, JSON.stringify, and spread", () => {
        const flat = makeHistoryBatches(16, 0x778899aa).flat();
        const fresh = buildHistoryFresh(flat, MODEL);

        // Object.defineProperty({ writable: false }) BEFORE first read of rows & events.
        const hDef = updateHistory(null, flat, MODEL, OPTS).history;
        Object.defineProperty(hDef, "rows", { writable: false });
        Object.defineProperty(hDef, "events", { writable: false });
        expect(Array.isArray(hDef.rows)).toBe(true);
        expect(hDef.events instanceof Map).toBe(true);
        assertHistoryBitEqual(hDef, fresh);

        // Object.freeze BEFORE first read of rows & events.
        const hFrozen = updateHistory(null, flat, MODEL, OPTS).history;
        Object.freeze(hFrozen);
        expect(Object.isFrozen(hFrozen)).toBe(true);
        assertHistoryBitEqual(hFrozen, fresh);

        // Object.create(h), Object.setPrototypeOf([own], h), JSON.stringify(h), and { ...h }.
        const hProto = updateHistory(null, flat, MODEL, OPTS).history;
        const child = Object.create(hProto) as ModelHistory & { extra: number };
        child.extra = 42;
        expect(child.rows.length).toBe(16);
        expect(child.extra).toBe(42);
        const ownArr = ["own"];
        Object.setPrototypeOf(ownArr, hProto);
        expect((ownArr as unknown as ModelHistory).samples).toBe(16);

        const hJson = updateHistory(null, flat, MODEL, OPTS).history;
        const parsed = JSON.parse(JSON.stringify(hJson)) as { rows: unknown[]; samples: number };
        expect(parsed.samples).toBe(16);
        expect(parsed.rows.length).toBe(16);

        const hSpread = updateHistory(null, flat, MODEL, OPTS).history;
        const spread = { ...hSpread };
        expect(Array.isArray(spread.rows)).toBe(true);
        expect(spread.events instanceof Map).toBe(true);
        assertHistoryBitEqual(spread, fresh);
    });
});

describe("Wave-13A persistent 32-way vector request lifecycles", () => {
    it("matches fresh ordered derivation across 10,000+ multi-request transitions, preemptions, generations, and retention drops", () => {
        const store = new SessionStore({ maxLiveEvents: 50_000 });
        store.reset("live", "w13-life");
        let id = 0;
        const checkpoints: { view: RequestLifecycle[]; copy: ObservatoryEvent[] }[] = [];

        // 10,000+ transitions across 64 rotating active requests with periodic preemptions & restarts.
        for (let t = 0; t < 5_200; t += 1) {
            const rid = `req-${t % 64}`;
            const cycle = Math.floor(t / 64);
            let e1: ObservatoryEvent;
            let e2: ObservatoryEvent;
            if (cycle === 0) {
                e1 = makeRequestEvent(id++, "request.queued", rid);
                e2 = makeRequestEvent(id++, "request.started", rid);
            } else if (cycle % 25 === 0) {
                e1 = makeRequestEvent(id++, "request.cancelled", rid);
                e2 = makeRequestEvent(id++, "request.started", rid); // opens new generation
            } else if (cycle % 7 === 0) {
                e1 = makeRequestEvent(id++, "scheduler.preempted", rid);
                e2 = makeRequestEvent(id++, "scheduler.admitted", rid);
            } else {
                e1 = makeRequestEvent(id++, "inference.decode.started", rid);
                e2 = makeRequestEvent(id++, "inference.token.generated", rid);
            }
            store.append([e1, e2]);
            const view = deriveRequestLifecycles(store.events);
            expect(Array.isArray(view)).toBe(true);
            expect(view).toBe(deriveRequestLifecycles(store.events));
            if (t === 63 || t === 512 || t === 2048 || t === 5199) {
                checkpoints.push({ view, copy: [...store.events] });
            }
        }

        // Verify all saved snapshots remain bit-for-bit identical to fresh ordered derivation.
        for (const { view, copy } of checkpoints) {
            const expected = freshLifecycles(copy);
            expect(view.length).toBe(expected.length);
            deepStrictEqual([...view], expected);
            for (const rec of view) {
                expect(rec.transitions.length).toBeLessThanOrEqual(MAX_LIFECYCLE_TRANSITIONS);
            }
        }

        // Retention drops rebuild cleanly without carrying evicted records.
        const small = new SessionStore({ maxLiveEvents: 200 });
        small.reset("live", "w13-life-drop");
        let drops = 0;
        for (let i = 0; i < 350; i += 1) {
            const prev = small.droppedByRetention;
            small.append([makeRequestEvent(i, i % 3 === 0 ? "request.completed" : "request.started", `dr-${i % 80}`)]);
            if (small.droppedByRetention !== prev) {
                drops += 1;
            }
            if (i % 25 === 24) {
                const live = deriveRequestLifecycles(small.events);
                deepStrictEqual([...live], freshLifecycles(small.events));
            }
        }
        expect(drops).toBeGreaterThan(0);
    });

    it("crosses persistent-vector 32/1024 boundaries, isolates caller mutations, handles unordered fallback, and retries after failed extension", () => {
        const big = new SessionStore({ maxLiveEvents: 10_000 });
        big.reset("live", "w13-vec");
        big.append(Array.from({ length: 1_100 }, (_, i) => makeRequestEvent(i, "request.started", `id-${i}`)));

        const snap1 = deriveRequestLifecycles(big.events);
        const snap1Again = deriveRequestLifecycles(big.events);
        expect(snap1).toBe(snap1Again);
        expect(snap1.length).toBe(1_100);
        expect(snap1.at(-1)!.requestId).toBe("id-1099");
        expect(snap1.filter((r) => r.status === "active").length).toBe(1_100);

        // Caller mutates returned record, its transitions array, AND the outer array.
        const ref0 = snap1[0]!;
        expect(ref0).toBe(snap1[0]);
        ref0.phase = "cancelled";
        ref0.transitions[0]!.eventId = "mutated";
        ref0.transitions.push({
            from: "prefill",
            to: "cancelled",
            monoNs: 999,
            eventId: "evil",
            eventType: "request.cancelled",
        });
        const popped = snap1.pop();
        expect(popped?.requestId).toBe("id-1099");
        expect(snap1.length).toBe(1_099);

        // Subsequent append must NOT see any caller mutation on id-0 or missing id-1099!
        big.append([makeRequestEvent(1_100, "request.completed", "id-1099")]);
        const snap2 = deriveRequestLifecycles(big.events);
        expect(snap2.length).toBe(1_100);
        expect(snap2[0]!.phase).toBe("prefill");
        expect(snap2[0]!.transitions.length).toBe(1);
        expect(snap2[0]!.transitions[0]!.eventId).toBe("req-0");
        expect(snap2[1_099]!.status).toBe("completed");
        deepStrictEqual([...snap2], freshLifecycles(big.events));

        // Unordered input fallback with duplicates matches ordered+deduplicated derivation regardless of input order.
        const unordered = [
            makeRequestEvent(9, "request.completed", "r"),
            makeRequestEvent(4, "request.started", "r"),
            makeRequestEvent(4, "request.failed", "r"),
        ];
        const expectedUnordered = freshLifecycles(orderEvents(unordered).events);
        deepStrictEqual(deriveRequestLifecycles(unordered), expectedUnordered);
        unordered.reverse();
        const expectedReversed = freshLifecycles(orderEvents(unordered).events);
        deepStrictEqual(deriveRequestLifecycles(unordered), expectedReversed);

        // Failed extension poisons LiveLifecycleIndex so retry rebuilds cleanly.
        const failing = [makeRequestEvent(1, "request.started", "r"), makeRequestEvent(2, "request.failed", "r")];
        let shouldThrow = true;
        Object.defineProperty(failing[1]!, "request_id", {
            get() {
                if (shouldThrow) {
                    throw new Error("bad request");
                }
                return "r";
            },
            enumerable: true,
        });
        markOrdered(failing);
        expect(() => deriveRequestLifecycles(failing)).toThrow("bad request");
        shouldThrow = false;
        deepStrictEqual([...deriveRequestLifecycles(failing)], freshLifecycles(failing));
    });

    it("guards requestView receiver === view on set, supports freeze/JSON/splice/proto inheritance, and preserves snapshots across R = 0, 1, 32, 33, 1024, 1025", () => {
        const store = new SessionStore({ maxLiveEvents: 5_000 });
        store.reset("live", "w13-heights");
        const targets = [0, 1, 32, 33, 1024, 1025];
        const saved: { r: number; view: RequestLifecycle[]; copy: ObservatoryEvent[] }[] = [];
        let created = 0;

        for (const r of targets) {
            if (r > created) {
                store.append(Array.from({ length: r - created }, (_, k) => makeRequestEvent(created + k, "request.started", `h-${created + k}`)));
                created = r;
            }
            const view = deriveRequestLifecycles(store.events);
            saved.push({ r, view, copy: [...store.events] });
        }

        // Verify all retained snapshots across every persistent-vector height boundary.
        for (const { r, view, copy } of saved) {
            expect(view.length).toBe(r);
            deepStrictEqual([...view], freshLifecycles(copy));
        }

        // Prototype-inheriting writes must NOT corrupt or detach `view`.
        const view33 = deriveRequestLifecycles(store.events);
        const child = Object.create(view33) as RequestLifecycle[] & { foo?: number };
        child.foo = 1;
        expect(child.foo).toBe(1);
        expect((view33 as unknown as { foo?: number }).foo).toBeUndefined();
        expect(view33.length).toBe(1025);
        expect(view33[0]!.requestId).toBe("h-0");

        const otherArr: unknown[] = ["own"];
        Object.setPrototypeOf(otherArr, view33);
        (otherArr as unknown[] & { bar?: number }).bar = 2;
        expect(otherArr[0]).toBe("own");
        expect(view33[0]!.requestId).toBe("h-0");

        // JSON.stringify, Object.freeze, and splice work cleanly without polluting reducer state.
        const parsed = JSON.parse(JSON.stringify(view33)) as { requestId: string }[];
        expect(parsed.length).toBe(1025);
        expect(parsed[1024]!.requestId).toBe("h-1024");

        const spliced = deriveRequestLifecycles(store.events);
        // Copy snapshot via splice on a non-cached clone check: mutate `spliced` (it is detached on mutation).
        const removed = spliced.splice(0, 2);
        expect(removed.length).toBe(2);
        expect(spliced.length).toBe(1023);

        // Fresh snapshot after splice/freeze check remains complete and untouched.
        store.append([makeRequestEvent(1025, "request.completed", "h-0")]);
        const after = deriveRequestLifecycles(store.events);
        expect(after.length).toBe(1025);
        expect(after[0]!.status).toBe("completed");
        expect(after[1]!.requestId).toBe("h-1");

        const frozen = Object.freeze(after);
        expect(Object.isFrozen(frozen)).toBe(true);
        expect(frozen.length).toBe(1025);
        expect(frozen[0]!.status).toBe("completed");
    });
});
