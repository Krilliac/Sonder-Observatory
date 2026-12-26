import { deepStrictEqual } from "node:assert/strict";
import { describe, expect, it } from "vitest";
import type { ObservatoryEvent } from "../../src/protocol/events";
import { SessionStore } from "../../src/replay/session";
import { buildHistoryFresh, historyWorkCounts, updateHistory, type HistoryState } from "../../src/xray3d/history";

// SYNTHETIC: deterministic X-ray event streams for testing updateHistory append-watermark correctness & rebuild triggers.

const MODEL = { key: "xr-wm#1", hardFaultTracing: "on", layerCount: 4 } as const;

function makeXray(
    id: string,
    seq: number,
    ns: number,
    eventType: "xray.residency.sample" | "xray.faults.sample",
    attributes: Record<string, unknown>,
    modelKey = "xr-wm",
): ObservatoryEvent {
    return {
        schema: "sonder.observatory.event/1",
        event_id: id,
        sequence: seq,
        event_type: eventType,
        wall_time: new Date(1_700_000_000_000 + Math.floor(ns / 1e6)).toISOString(),
        mono_ns: ns,
        session_id: "wm-sess",
        run_id: null,
        request_id: null,
        model_instance_id: null,
        device_id: null,
        producer: {
            name: "sonder-xray",
            version: "0.2.0",
            node_id: "node-wm",
            instance_id: modelKey,
            role: "system",
            synthetic: true,
            stream: "samples",
        },
        sampling: { level: "standard", sampled: true },
        attributes: { model: "wm-model", model_file: "wm.gguf", mapping: 1, ...attributes },
    } as unknown as ObservatoryEvent;
}

function generateTicks(ticks: number, idPrefix = "wm", offsetNs = 0): ObservatoryEvent[][] {
    const totals = [2, 0, 1, 0];
    let seq = 0;
    let id = 0;
    const batches: ObservatoryEvent[][] = [];
    for (let t = 0; t < ticks; t += 1) {
        if (t > 0 && t % 17 === 0) {
            seq += 2; // sequence gap
        }
        const shares = [((t * 13) % 100) / 100, t % 11 === 0 ? null : ((t * 7 + 15) % 100) / 100, 0.5, 1 - ((t * 5) % 100) / 100];
        const e1 = makeXray(`${idPrefix}-r-${++id}`, seq++, offsetNs + t * 1000 + 10, "xray.residency.sample", {
            layer_count: 4,
            layer_bucket: 1,
            layers: shares,
        });
        if (t % 5 === 0) {
            totals[t % 4]! += 1;
        }
        const e2 = makeXray(`${idPrefix}-f-${++id}`, seq++, offsetNs + t * 1000 + 20, "xray.faults.sample", {
            hard_faults: t % 5 === 0 ? 1 : 0,
            hard_faults_total: totals.reduce((a, b) => a + b, 0),
            layer_bucket: 1,
            layers_total: totals.slice(),
        });
        batches.push([e1, e2]);
    }
    return batches;
}

describe("updateHistory O(Delta E) append-watermark correctness", () => {
    it("uses pure append mode without cloning ingested array on pureAppend and SessionStore streams", () => {
        const batches = generateTicks(40);
        const live: ObservatoryEvent[] = [];
        let state: HistoryState | null = null;

        for (let t = 0; t < batches.length; t += 1) {
            const b = batches[t]!;
            live.push(...b);
            const before = historyWorkCounts();
            const res = updateHistory(state, live, MODEL, { session: "s-pure", revision: t + 1, pureAppend: true });
            const after = historyWorkCounts();
            state = res.state;

            expect(state._internal.ingested).toBeNull();
            expect(res.mode).toBe(t === 0 ? "rebuild" : "append");
            if (t > 0) {
                expect(after.eventsScanned - before.eventsScanned).toBe(b.length);
            }
            deepStrictEqual(res.history, buildHistoryFresh([...live], MODEL));
        }

        // Cache hit when called again with identical watermark & revision.
        const beforeHit = historyWorkCounts();
        const hit = updateHistory(state, live, MODEL, { session: "s-pure", revision: 40, pureAppend: true });
        const afterHit = historyWorkCounts();
        expect(hit.mode).toBe("hit");
        expect(afterHit.eventsScanned - beforeHit.eventsScanned).toBe(0);
        deepStrictEqual(hit.history, buildHistoryFresh([...live], MODEL));
        expect(hit.state.fullRebuilds).toBe(1);
        expect(hit.state.incrementalUpdates).toBe(39);
        expect(hit.state.cacheHits).toBe(1);
    });

    it("detects and cleanly full-rebuilds on trim/eviction, array shrink, replacement, out-of-order tail, revision rewind, and watermark boundary mismatch", () => {
        const batches = generateTicks(30);
        const base = batches.flat();
        const initial = updateHistory(null, base, MODEL, { session: "s-mut", revision: 10, pureAppend: true });
        expect(initial.mode).toBe("rebuild");
        deepStrictEqual(initial.history, buildHistoryFresh(base, MODEL));

        // 1. Trim / eviction (front removed, still longer via extra tail events).
        const extra = generateTicks(3, "ex", 50_000).flat();
        const trimmed = [...base.slice(2), ...extra];
        const rTrim = updateHistory(initial.state, trimmed, MODEL, { session: "s-mut", revision: 11, pureAppend: true });
        expect(rTrim.mode).toBe("rebuild");
        deepStrictEqual(rTrim.history, buildHistoryFresh(trimmed, MODEL));

        // 2. Array shrink / scrub-back.
        const shrunk = base.slice(0, 20);
        const rShrink = updateHistory(initial.state, shrunk, MODEL, { session: "s-mut", revision: 11, pureAppend: true });
        expect(rShrink.mode).toBe("rebuild");
        deepStrictEqual(rShrink.history, buildHistoryFresh(shrunk, MODEL));

        // 3. Reference / prefix replacement (same length, brand-new objects at index 0).
        const replaced = generateTicks(30, "alt").flat();
        const rReplace = updateHistory(initial.state, replaced, MODEL, { session: "s-mut", revision: 11, pureAppend: true });
        expect(rReplace.mode).toBe("rebuild");
        deepStrictEqual(rReplace.history, buildHistoryFresh(replaced, MODEL));

        // 4. Identity mismatch at watermark boundary (last event of previous prefix replaced with a clone/different event).
        const wmMismatch = [...base, ...extra];
        const lastIdx = base.length - 1;
        wmMismatch[lastIdx] = {
            ...wmMismatch[lastIdx]!,
            attributes: { ...(wmMismatch[lastIdx]!.attributes as Record<string, unknown>), hard_faults: 99 },
        } as ObservatoryEvent;
        const rWm = updateHistory(initial.state, wmMismatch, MODEL, { session: "s-mut", revision: 11, pureAppend: true });
        expect(rWm.mode).toBe("rebuild");
        deepStrictEqual(rWm.history, buildHistoryFresh(wmMismatch, MODEL));

        // 5. Out-of-order event appended past the watermark (mono_ns < watermark.mono_ns).
        const oooTail = makeXray("ooo-r", 999, 500, "xray.residency.sample", {
            layer_count: 4,
            layer_bucket: 1,
            layers: [0.1, 0.2, 0.3, 0.4],
        });
        const withOoo = [...base, oooTail];
        const rOoo = updateHistory(initial.state, withOoo, MODEL, { session: "s-mut", revision: 11, pureAppend: true });
        expect(rOoo.mode).toBe("rebuild");
        deepStrictEqual(rOoo.history, buildHistoryFresh(withOoo, MODEL));

        // 6. Session identity change.
        const rSess = updateHistory(initial.state, base, MODEL, { session: "s-other", revision: 10, pureAppend: true });
        expect(rSess.mode).toBe("rebuild");
        deepStrictEqual(rSess.history, buildHistoryFresh(base, MODEL));

        // 7. Revision decrease (scrub/rewind signal).
        const rRev = updateHistory(initial.state, base, MODEL, { session: "s-mut", revision: 9, pureAppend: true });
        expect(rRev.mode).toBe("rebuild");
        deepStrictEqual(rRev.history, buildHistoryFresh(base, MODEL));

        // 8. Empty array reset.
        const rEmpty = updateHistory(initial.state, [], MODEL, { session: "s-mut", revision: 12, pureAppend: true });
        expect(rEmpty.mode).toBe("rebuild");
        expect(rEmpty.state.watermark).toBe(0);
        expect(rEmpty.history.samples).toBe(0);
        expect(rEmpty.history.rows).toEqual([]);
    });

    it("detects interior mutation on untrusted arrays without pureAppend", () => {
        const base = generateTicks(20).flat();
        const s0 = updateHistory(null, base, MODEL, { session: "s-untrusted" });
        expect(s0.mode).toBe("rebuild");
        expect(s0.state._internal.ingested).not.toBeNull();

        const extra = generateTicks(1, "u", 30_000).flat();
        const mutated = [...base, ...extra];
        const origMid = mutated[6]!;
        mutated[6] = {
            ...origMid,
            attributes: { ...(origMid.attributes as Record<string, unknown>), layers: [0, 0, 0, 0] },
        } as ObservatoryEvent;
        const s1 = updateHistory(s0.state, mutated, MODEL, { session: "s-untrusted" });
        expect(s1.mode).toBe("rebuild");
        deepStrictEqual(s1.history, buildHistoryFresh(mutated, MODEL));
    });

    it("handles SessionStore pure appends, tail merges, and live retention eviction with zero divergence", () => {
        const store = new SessionStore({ maxLiveEvents: 120 });
        store.reset("live", "wm-live");
        const batches = generateTicks(100);
        let state: HistoryState | null = null;

        for (let t = 0; t < batches.length; t += 1) {
            store.append(batches[t]!);
            const snap = store.events;
            const res = updateHistory(state, snap, MODEL, { session: "wm-live" });
            state = res.state;
            expect(state._internal.ingested).toBeNull();
            deepStrictEqual(res.history, buildHistoryFresh([...snap], MODEL));
        }
        expect(store.droppedByRetention).toBeGreaterThan(0);
        expect(state!.incrementalUpdates).toBeGreaterThan(0);
        expect(state!.fullRebuilds).toBeGreaterThan(1);

        // Late out-of-order merge into the middle of SessionStore forces a clean rebuild.
        const beforeMerge = state!.fullRebuilds;
        store.append([
            makeXray("late-mid", 5000, store.events[10]!.mono_ns + 5, "xray.residency.sample", {
                layer_count: 4,
                layer_bucket: 1,
                layers: [0.9, 0.8, 0.7, 0.6],
            }),
        ]);
        const afterMerge = updateHistory(state, store.events, MODEL, { session: "wm-live" });
        expect(afterMerge.mode).toBe("rebuild");
        expect(afterMerge.state.fullRebuilds).toBe(beforeMerge + 1);
        deepStrictEqual(afterMerge.history, buildHistoryFresh([...store.events], MODEL));
    });

    it("handles model key changes and hardFaultTracing flips cleanly", () => {
        const events = generateTicks(15).flat();
        const s1 = updateHistory(null, events, MODEL, { session: "s-m", pureAppend: true });
        expect(s1.history.traced).toBe(true);

        // Flip hardFaultTracing to off on same watermark -> cache hit path still rebuilds view accurately.
        const s2 = updateHistory(s1.state, events, { ...MODEL, hardFaultTracing: "off" }, { session: "s-m", pureAppend: true });
        expect(s2.mode).toBe("hit");
        expect(s2.history.traced).toBe(false);
        deepStrictEqual(s2.history, buildHistoryFresh(events, { ...MODEL, hardFaultTracing: "off" }));

        // Different model key -> clean full rebuild.
        const s3 = updateHistory(s2.state, events, { ...MODEL, key: "other#1" }, { session: "s-m", pureAppend: true });
        expect(s3.mode).toBe("rebuild");
        expect(s3.history.samples).toBe(0);

        // Flip hardFaultTracing on an incremental APPEND (not just cache hit).
        const extra = generateTicks(2, "tr", 40_000).flat();
        const extended = [...events, ...extra];
        const s4 = updateHistory(s1.state, extended, { ...MODEL, hardFaultTracing: "off" }, { session: "s-m", pureAppend: true });
        expect(s4.mode).toBe("append");
        expect(s4.history.traced).toBe(false);
        deepStrictEqual(s4.history, buildHistoryFresh(extended, { ...MODEL, hardFaultTracing: "off" }));
    });

    it("poisons _internal on mid-append throw and rejects stale HistoryState reuse cleanly", () => {
        const base = generateTicks(10).flat();
        const s0 = updateHistory(null, base, MODEL, { session: "s-err", pureAppend: true });
        expect(s0.mode).toBe("rebuild");

        // Inject a throwing event_type getter past the watermark to simulate mid-ingest failure.
        const okTail = generateTicks(1, "ok", 20_000).flat();
        const poison = {
            ...okTail[0]!,
            event_id: "poison-ev",
        } as ObservatoryEvent;
        Object.defineProperty(poison, "event_type", {
            get() {
                throw new Error("boom-ingest");
            },
            enumerable: true,
        });
        const failing = [...base, okTail[0]!, poison];
        expect(() => updateHistory(s0.state, failing, MODEL, { session: "s-err", pureAppend: true })).toThrow("boom-ingest");
        // `_internal` must be poisoned so a retry with clean data rebuilds instead of duplicating okTail[0].
        expect(s0.state._internal.watermark).toBe(-1);

        const cleanRetry = [...base, ...okTail];
        const recovered = updateHistory(s0.state, cleanRetry, MODEL, { session: "s-err", pureAppend: true });
        expect(recovered.mode).toBe("rebuild");
        deepStrictEqual(recovered.history, buildHistoryFresh(cleanRetry, MODEL));

        // Stale HistoryState reuse: advancing with s0 -> s1 mutates s1._internal.watermark; calling again with s0 must rebuild.
        const a0 = updateHistory(null, base, MODEL, { session: "s-stale", pureAppend: true });
        const a1 = updateHistory(a0.state, cleanRetry, MODEL, { session: "s-stale", pureAppend: true });
        expect(a1.mode).toBe("append");
        const replayWithStale = updateHistory(a0.state, cleanRetry, MODEL, { session: "s-stale", pureAppend: true });
        expect(replayWithStale.mode).toBe("rebuild");
        deepStrictEqual(replayWithStale.history, buildHistoryFresh(cleanRetry, MODEL));
    });

    it("never lets pureAppend override authoritative SessionStore lineage mismatch, and catches tail ordering & transition edge cases", () => {
        // 1. SessionStore late interior merge WITH { pureAppend: true } MUST still full rebuild.
        const store = new SessionStore({ maxLiveEvents: 500 });
        store.reset("live", "s-lin");
        const batches = generateTicks(25);
        for (const b of batches) store.append(b);
        const s0 = updateHistory(null, store.events, MODEL, { session: "s-lin", pureAppend: true });
        expect(s0.mode).toBe("rebuild");

        const lateMid = makeXray("late-lin-mid", 9001, store.events[8]!.mono_ns + 5, "xray.residency.sample", {
            layer_count: 4,
            layer_bucket: 1,
            layers: [0.2, 0.4, 0.6, 0.8],
        });
        store.append([lateMid]);
        const sAfterMerge = updateHistory(s0.state, store.events, MODEL, { session: "s-lin", pureAppend: true });
        expect(sAfterMerge.mode).toBe("rebuild");
        deepStrictEqual(sAfterMerge.history, buildHistoryFresh([...store.events], MODEL));

        // 2. Out-of-order event INSIDE the appended tail (first tail event >= watermark, second < first).
        const base = batches.flat();
        const b0 = updateHistory(null, base, MODEL, { session: "s-tail", pureAppend: true });
        const tailGood = makeXray("tg-1", 100, 50_000, "xray.residency.sample", {
            layer_count: 4,
            layer_bucket: 1,
            layers: [0.1, 0.2, 0.3, 0.4],
        });
        const tailBack = makeXray("tb-2", 101, 40_000, "xray.residency.sample", {
            layer_count: 4,
            layer_bucket: 1,
            layers: [0.5, 0.5, 0.5, 0.5],
        });
        const withInnerOoo = [...base, tailGood, tailBack];
        const rInnerOoo = updateHistory(b0.state, withInnerOoo, MODEL, { session: "s-tail", pureAppend: true });
        expect(rInnerOoo.mode).toBe("rebuild");
        deepStrictEqual(rInnerOoo.history, buildHistoryFresh(withInnerOoo, MODEL));

        // 3. Equal-mono_ns tie-break inversion (smaller sequence at identical mono_ns).
        const eqNs = base[base.length - 1]!.mono_ns;
        const eqSeq = base[base.length - 1]!.sequence;
        const eqInv = makeXray("eq-inv", eqSeq - 1, eqNs, "xray.residency.sample", {
            layer_count: 4,
            layer_bucket: 1,
            layers: [0.3, 0.3, 0.3, 0.3],
        });
        const withEqInv = [...base, eqInv];
        const rEqInv = updateHistory(b0.state, withEqInv, MODEL, { session: "s-tail", pureAppend: true });
        expect(rEqInv.mode).toBe("rebuild");
        deepStrictEqual(rEqInv.history, buildHistoryFresh(withEqInv, MODEL));

        // 4. Transition from pureAppend -> non-pureAppend cleanly rebuilds (since ingested was omitted).
        const extra = generateTicks(2, "tr2", 80_000).flat();
        const rTrans = updateHistory(b0.state, [...base, ...extra], MODEL, { session: "s-tail" });
        expect(rTrans.mode).toBe("rebuild");
        expect(rTrans.state._internal.ingested).not.toBeNull();
        deepStrictEqual(rTrans.history, buildHistoryFresh([...base, ...extra], MODEL));
    });
});
