import { deepStrictEqual } from "node:assert/strict";
import { describe, expect, it } from "vitest";
import type { ObservatoryEvent } from "../../src/protocol/events";
import { SessionStore } from "../../src/replay/session";
import { buildHistory, buildHistoryFresh, dyadicCacheStatsForTest, historyBins, historyWorkCounts, HISTORY_ROWS, updateHistory, type HistoryState } from "../../src/xray3d/history";
import { Xray3dPanel } from "../../src/xray3d/xray3dPanel";

// SYNTHETIC: deterministic X-ray residency & fault telemetry streams verifying finalized dyadic row caching,
// elimination of merge/unmerge oscillation rebuilds, exact IEEE-754 parity with buildHistoryFresh, and edge transitions.

const MODEL = { key: "xr-dyad#1", hardFaultTracing: "on", layerCount: 8 } as const;

function makeLcg(seed: number): () => number {
    let x = seed >>> 0;
    return () => {
        x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
        return x;
    };
}

function buildTicks(ticks: number, seed = 0x50de1101): ObservatoryEvent[][] {
    const nextRand = makeLcg(seed);
    const totals = [2, 0, 1, 0, 3, 1, 0, 2];
    let seq = 0;
    let id = 0;
    const batches: ObservatoryEvent[][] = new Array(ticks);
    for (let t = 0; t < ticks; t += 1) {
        if (t > 0 && t % 397 === 0) {
            seq += 2; // sequence gap
        }
        const shares: (number | null)[] = new Array(8);
        for (let s = 0; s < 8; s += 1) {
            const r = nextRand() % 100;
            shares[s] = (t + s) % 37 === 0 ? null : r / 100;
        }
        const e1 = {
            schema: "sonder.observatory.event/1",
            event_id: `dr-${++id}`,
            sequence: seq++,
            event_type: "xray.residency.sample",
            wall_time: "2026-01-01T00:00:00.000Z",
            mono_ns: t * 1000 + 10,
            session_id: "dyad-sess",
            run_id: null,
            request_id: null,
            model_instance_id: null,
            device_id: null,
            producer: {
                name: "sonder-xray",
                version: "0.2.0",
                node_id: "node-d",
                instance_id: "xr-dyad",
                role: "system",
                synthetic: true,
                stream: "samples",
            },
            sampling: { level: "standard", sampled: true },
            attributes: { model: "dyad-model", model_file: "dyad.gguf", mapping: 1, layer_count: 8, layer_bucket: 1, layers: shares },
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
            event_id: `df-${++id}`,
            sequence: seq++,
            event_type: "xray.faults.sample",
            wall_time: "2026-01-01T00:00:00.000Z",
            mono_ns: t * 1000 + 20,
            session_id: "dyad-sess",
            run_id: null,
            request_id: null,
            model_instance_id: null,
            device_id: null,
            producer: {
                name: "sonder-xray",
                version: "0.2.0",
                node_id: "node-d",
                instance_id: "xr-dyad",
                role: "system",
                synthetic: true,
                stream: "samples",
            },
            sampling: { level: "standard", sampled: true },
            attributes: { model: "dyad-model", model_file: "dyad.gguf", mapping: 1, hard_faults: hard, hard_faults_total: sum, layer_bucket: 1, layers_total: totals.slice() },
        } as unknown as ObservatoryEvent;
        batches[t] = [e1, e2];
    }
    return batches;
}

/** Exact count of distinct canonical dyadic intervals ever emitted by `historyBins(n, HISTORY_ROWS)` for `n = 1..ticks`. */
function countUniqueEmittedDyadicIntervals(ticks: number): number {
    const seen = new Set<string>();
    for (let n = 1; n <= ticks; n += 1) {
        for (const b of historyBins(n, HISTORY_ROWS)) {
            seen.add(`${b.from}-${b.to}`);
        }
    }
    return seen.size;
}

describe("finalized dyadic row cache", () => {
    it("computes every finalized canonical dyadic interval at most once across 10,000 live ticks (zero merge/unmerge oscillation rebuilds)", () => {
        const ticks = 10_000;
        const batches = buildTicks(ticks);
        const store = new SessionStore({ maxLiveEvents: 100_000, maxLiveBytes: 512 * 1024 * 1024 });
        store.reset("live", "dyad-osc");

        const before = historyWorkCounts();
        let state: HistoryState | null = null;
        let lastHistory = null;
        for (let t = 0; t < ticks; t += 1) {
            store.append(batches[t]!);
            const res = updateHistory(state, store.events, MODEL, { session: "dyad-osc" });
            state = res.state;
            lastHistory = res.history;
        }
        const after = historyWorkCounts();
        const rowsBuilt = after.rowsBuilt - before.rowsBuilt;
        const uniqueIntervals = countUniqueEmittedDyadicIntervals(ticks);

        // On base 7ed1f07, merge/unmerge oscillation rebuilt 27,224 rows for only 16,028 unique dyadic intervals.
        // With finalized dyadic row caching, every finalized paired interval is computed strictly at most once.
        expect(rowsBuilt).toBeLessThanOrEqual(uniqueIntervals);
        expect(lastHistory!.rows.length).toBe(HISTORY_ROWS);
        deepStrictEqual(lastHistory, buildHistoryFresh([...store.events], MODEL));
    }, 30_000);

    it("maintains exact IEEE-754 bit-for-bit equality with buildHistoryFresh across binary carries, unpaired/paired transitions, schema flips, and backward scrubs", () => {
        const ticks = 2_000;
        const batches = buildTicks(ticks, 0x12345678);
        const store = new SessionStore({ maxLiveEvents: 50_000 });
        store.reset("live", "dyad-eq");

        let state: HistoryState | null = null;
        const checkpoints = new Set([1, 239, 240, 241, 242, 479, 480, 481, 719, 720, 959, 960, 961, 1024, 1500, 1919, 1920, 1921, 2000]);

        // 1. Live unpaired -> paired delivery around key power-of-2 boundaries + full checkpoints.
        for (let t = 0; t < ticks; t += 1) {
            const batch = batches[t]!;
            if (t === 240 || t === 479 || t === 959 || t === 1919) {
                // Deliver residency alone first (unpaired), then its faults sample.
                store.append([batch[0]!]);
                const r1 = updateHistory(state, store.events, MODEL, { session: "dyad-eq" });
                state = r1.state;
                deepStrictEqual(r1.history, buildHistoryFresh([...store.events], MODEL));

                store.append([batch[1]!]);
                const r2 = updateHistory(state, store.events, MODEL, { session: "dyad-eq" });
                state = r2.state;
                deepStrictEqual(r2.history, buildHistoryFresh([...store.events], MODEL));
            } else {
                store.append(batch);
                const res = updateHistory(state, store.events, MODEL, { session: "dyad-eq" });
                state = res.state;
                if (checkpoints.has(t + 1)) {
                    deepStrictEqual(res.history, buildHistoryFresh([...store.events], MODEL));
                }
            }
        }

        // 2. Hard-fault tracing flip on the same watermark invalidates dyadic cache cleanly.
        const offRes = updateHistory(state, store.events, { ...MODEL, hardFaultTracing: "off" }, { session: "dyad-eq" });
        deepStrictEqual(offRes.history, buildHistoryFresh([...store.events], { ...MODEL, hardFaultTracing: "off" }));
        const onAgain = updateHistory(offRes.state, store.events, MODEL, { session: "dyad-eq" });
        deepStrictEqual(onAgain.history, buildHistoryFresh([...store.events], MODEL));

        // 3. Backward & forward scrub sequence via buildHistory (including landing mid-pair on an unpaired residency sample).
        const all = [...store.events];
        const snap2000 = buildHistory(all, MODEL);
        deepStrictEqual(snap2000, buildHistoryFresh(all, MODEL));

        for (const cut of [
            all.length - 1, // unpaired last sample
            1920 * 2 - 1,
            1920 * 2,
            960 * 2,
            480 * 2 - 1,
            241 * 2 - 1,
            240 * 2,
            50,
            1,
            480 * 2 + 1,
            1024 * 2,
            all.length,
        ]) {
            const prefix = all.slice(0, cut);
            deepStrictEqual(buildHistory(prefix, MODEL), buildHistoryFresh(prefix, MODEL));
        }

        // Earlier snapshot stays untouched.
        deepStrictEqual(snap2000, buildHistoryFresh(all, MODEL));
    }, 30_000);

    it("invalidates cached dyadic rows cleanly on mid-stream slot/bucket change and rebuilds on out-of-order merge", () => {
        const store = new SessionStore({ maxLiveEvents: 10_000 });
        store.reset("live", "dyad-schema");
        const batches = buildTicks(520, 0xabcdef01);
        let state: HistoryState | null = null;
        for (let t = 0; t < batches.length; t += 1) {
            store.append(batches[t]!);
            const res = updateHistory(state, store.events, MODEL, { session: "dyad-schema" });
            state = res.state;
        }
        deepStrictEqual(updateHistory(state, store.events, MODEL, { session: "dyad-schema" }).history, buildHistoryFresh([...store.events], MODEL));

        // Mid-stream slots-count change (8 -> 4) with same bucket = 1.
        const slotsEvent = {
            ...batches[0]![0]!,
            event_id: "slots-4-ev",
            sequence: 49_999,
            mono_ns: 550 * 1000,
            attributes: { model: "dyad-model", model_file: "dyad.gguf", mapping: 1, layer_count: 4, layer_bucket: 1, layers: [1, 0.75, 0.5, 0.25] },
        } as unknown as ObservatoryEvent;
        store.append([slotsEvent]);
        const slotsRes = updateHistory(state, store.events, MODEL, { session: "dyad-schema" });
        state = slotsRes.state;
        expect(slotsRes.history.slots).toBe(4);
        deepStrictEqual(slotsRes.history, buildHistoryFresh([...store.events], MODEL));

        // Mid-stream bucket change from 1 to 2.
        const bucketEvent = {
            ...batches[0]![0]!,
            event_id: "bucket-2-ev",
            sequence: 50_000,
            mono_ns: 600 * 1000,
            attributes: { model: "dyad-model", model_file: "dyad.gguf", mapping: 1, layer_count: 8, layer_bucket: 2, layers: [1, 0.5, 0.25, 0] },
        } as unknown as ObservatoryEvent;
        store.append([bucketEvent]);
        const bucketRes = updateHistory(state, store.events, MODEL, { session: "dyad-schema" });
        state = bucketRes.state;
        expect(bucketRes.history.layerBucket).toBe(2);
        deepStrictEqual(bucketRes.history, buildHistoryFresh([...store.events], MODEL));

        // Out-of-order merge into the middle forces clean full rebuild.
        const lateEvent = {
            ...batches[0]![0]!,
            event_id: "ooo-mid-ev",
            sequence: 50_001,
            mono_ns: 100 * 1000 + 5,
            attributes: { model: "dyad-model", model_file: "dyad.gguf", mapping: 1, layer_count: 8, layer_bucket: 2, layers: [0, 0.25, 0.5, 1] },
        } as unknown as ObservatoryEvent;
        store.append([lateEvent]);
        const oooRes = updateHistory(state, store.events, MODEL, { session: "dyad-schema" });
        expect(oooRes.mode).toBe("rebuild");
        deepStrictEqual(oooRes.history, buildHistoryFresh([...store.events], MODEL));
    });

    it("sweeps all retired level-0 blocks below keepFrom after grow(1100) -> scrub(50) -> grow(100) -> grow(1100)", () => {
        const all = buildTicks(1100, 0x2468ace0).flat();
        const prefix = (ticks: number) => all.slice(0, ticks * 2);
        const first = all[0]!;

        // Grow to 1100 (pruneRetiredDyadicLevels runs at keptLen = 1088 where keepFrom = 1086).
        buildHistory(prefix(1088), MODEL);
        buildHistory(prefix(1100), MODEL);
        // Scrub back to 50, re-populate [0..48] via grow(100), then regrow past 1088 to 1100.
        deepStrictEqual(buildHistory(prefix(50), MODEL), buildHistoryFresh(prefix(50), MODEL));
        deepStrictEqual(buildHistory(prefix(100), MODEL), buildHistoryFresh(prefix(100), MODEL));
        buildHistory(prefix(1088), MODEL);
        const finalHist = buildHistory(prefix(1100), MODEL);
        deepStrictEqual(finalHist, buildHistoryFresh(prefix(1100), MODEL));

        // At keptLen = 1088, mergeCount = 1087, keepFrom = (1087 >>> 1) << 1 = 1086.
        const stats = dyadicCacheStatsForTest(first, MODEL.key, 0, 1086);
        expect(stats).not.toBeNull();
        expect(stats!.definedBelow).toBe(0);
    });

    it("preserves History bottomInset when keyBox is invalidated (e.g. font load) and computed History inset is unchanged", () => {
        const calls: number[] = [];
        let currentInset = 44; // height (400) - key.offsetTop (360) + 4 = 44
        const mockPanel = {
            viewNow: "history",
            key: { hidden: false, offsetLeft: 16, offsetTop: 360, offsetWidth: 200, offsetHeight: 32, clientHeight: 32 },
            keyBox: null,
            keyBoxFor: "",
            keyItems: [{ item: { offsetHeight: 16 } }],
            showState: { mode: "one" },
            labelStamp: "same",
            labels: { replaceChildren() {} },
            scene: {
                setBottomInset(px: number): boolean {
                    calls.push(px);
                    if (px === currentInset) {
                        return false;
                    }
                    currentInset = px;
                    return true;
                },
            },
            measureLabel: () => 40,
        };
        const placeLabels = (Xray3dPanel.prototype as unknown as { placeLabels(labels: unknown[], width: number, height: number): void }).placeLabels;
        const originalGetComputedStyle = globalThis.getComputedStyle;
        // Stub getComputedStyle to prove the Map key-wrapping branch is never entered while in History view.
        (globalThis as unknown as { getComputedStyle: typeof getComputedStyle }).getComputedStyle = (() => {
            throw new Error("Map key-wrapping branch must not execute in History view");
        }) as unknown as typeof getComputedStyle;
        try {
            placeLabels.call(mockPanel, [], 640, 400);
        } finally {
            (globalThis as unknown as { getComputedStyle: typeof getComputedStyle }).getComputedStyle = originalGetComputedStyle;
        }
        expect(calls).toEqual([44]);
        expect(currentInset).toBe(44);
    });
});
