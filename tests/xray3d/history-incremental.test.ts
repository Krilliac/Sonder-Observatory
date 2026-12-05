import { describe, expect, it } from "vitest";
import { xrayFixtureEvents } from "../../scripts/xray-fixture-events.mjs";
import type { ObservatoryEvent } from "../../src/protocol/events";
import { buildHistory, buildHistoryFresh, historyBins, historyWorkCounts, HISTORY_ROWS, type ModelHistory } from "../../src/xray3d/history";
import { allLayersText, cellFacts, faultsListText, historyLegend, historySummary, hoverCell, selectedCell, selectedSample, tableCount } from "../../src/xray3d/historyWords";
import { buildXray3dView } from "../../src/xray3d/model";

// SYNTHETIC: events are generated deterministically by scripts/xray-fixture-events.mjs or hand-constructed here.

const FILE = "synthetic-xray-12l.gguf";
const AUX_FILE = "synthetic-xray-aux.gguf";

/** Reference iterative binning algorithm (the original O(n) implementation) for checking closed-form `historyBins`. */
function referenceBins(n: number, cap = HISTORY_ROWS): { from: number; to: number }[] {
    const count = Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
    const limit = Math.max(1, Math.trunc(cap));
    if (count <= limit) {
        return Array.from({ length: count }, (_, i) => ({ from: i, to: i }));
    }
    const merge = (c: number, lim: number): { from: number; to: number }[] => {
        let bins = Array.from({ length: c }, (_, i) => ({ from: i, to: i }));
        let width = 1;
        while (bins.length > lim && width < c) {
            const merged: { from: number; to: number }[] = [];
            let left = bins.length;
            for (let i = 0; i < bins.length; i += 1) {
                const a = bins[i]!;
                const b = bins[i + 1];
                if (left > lim && b !== undefined && a.to - a.from + 1 === width && b.to - b.from + 1 === width && a.from % (2 * width) === 0) {
                    merged.push({ from: a.from, to: b.to });
                    left -= 1;
                    i += 1;
                } else {
                    merged.push(a);
                }
            }
            bins = merged;
            width *= 2;
        }
        return bins;
    };
    if (limit < 2) {
        return merge(count, limit);
    }
    return [...merge(count - 1, limit - 1), { from: count - 1, to: count - 1 }];
}

/** Collects every History words output for a snapshot (summary, count, legend, and selected rows' cell/row words). */
function historyWordsSnapshot(h: ModelHistory, file = FILE) {
    const sampleRows = h.rows.length === 0 ? [] : [...new Set([0, Math.floor(h.rows.length / 2), h.rows.length - 1])].map((idx) => h.rows[idx]!);
    return {
        summary: historySummary(h, file, ""),
        tableCount: tableCount(h),
        legend: historyLegend(h, true, ""),
        rows: sampleRows.map((row) => ({
            faultsList: faultsListText(h, row),
            allLayers: allLayersText(h, row),
            selectedSample: selectedSample(h, row),
            cells: Array.from({ length: h.slots }, (_, slot) => ({
                facts: cellFacts(row, slot),
                selected: selectedCell(h, row, slot),
                hover: hoverCell(h, row, slot),
            })),
        })),
    };
}

/**
 * Builds a compact, feature-rich synthetic recording with `ticks` samples: includes zero-fault ticks, faulting ticks,
 * an unknown oldest tick, periodic missing faults samples, periodic sequence gaps, a falling total (re-map),
 * null share entries, and periodic skipped (non-numeric) residency samples.
 */
function richRecording(ticks: number): { events: ObservatoryEvent[]; cutAfterSample: number[]; model: { key: string; hardFaultTracing: string; layerCount: number } } {
    const events: ObservatoryEvent[] = [];
    const cutAfterSample: number[] = [];
    const totals = [5, 0, 2, 1];
    let seq = 0;
    let id = 0;
    const push = (eventType: "xray.residency.sample" | "xray.faults.sample", attributes: Record<string, unknown>, ns: number): void => {
        id += 1;
        events.push({
            schema: "sonder.observatory.event/1",
            event_id: `rich-${id}`,
            sequence: seq,
            event_type: eventType,
            wall_time: new Date(1_700_000_000_000 + ns / 1e6).toISOString(),
            mono_ns: ns,
            session_id: "rich",
            run_id: null,
            request_id: null,
            model_instance_id: null,
            device_id: null,
            producer: { name: "sonder-xray", version: "0.2.0", node_id: "n", instance_id: "xr-rich", role: "system", synthetic: true, stream: "samples" },
            sampling: { level: "standard", sampled: true },
            attributes: { model: "m", model_file: "m.gguf", mapping: 1, ...attributes },
        } as unknown as ObservatoryEvent);
        seq += 1;
    };

    for (let i = 0; i < ticks; i += 1) {
        // Periodic sequence gap every 317 ticks so unknown-after-gap marks are exercised.
        if (i > 0 && i % 317 === 0) {
            seq += 2;
        }
        // Periodic skipped residency sample with no numeric layers.
        if (i > 0 && i % 503 === 0) {
            push("xray.residency.sample", { layer_count: 4, layer_bucket: 1, layers: [null, null, null, null] }, i * 1000 + 1);
        }
        const shares: (number | null)[] = [
            ((i * 17) % 100) / 100,
            i % 29 === 0 ? null : ((i * 31 + 11) % 100) / 100,
            ((i * 7 + 50) % 100) / 100,
            1 - ((i * 13) % 100) / 100,
        ];
        push("xray.residency.sample", { layer_count: 4, layer_bucket: 1, layers: shares }, i * 1000 + 10);

        // Periodic missing faults sample (unpaired tick -> unknown marks).
        const dropFaults = i > 0 && i % 251 === 0;
        if (!dropFaults) {
            let hard = 0;
            if (i === 0) {
                // Non-zero oldest tick -> unknown marks on tick 0.
                hard = 3;
            } else if (i % 401 === 0) {
                // Falling total in slot 0 -> unknown in slot 0, known in others.
                totals[0] = Math.max(0, totals[0]! - 2);
                totals[1]! += 1;
                hard = 1;
            } else if (i % 7 === 0) {
                const slot = i % 4;
                const add = (i % 3) + 1;
                totals[slot]! += add;
                hard = add;
            }
            push(
                "xray.faults.sample",
                {
                    hard_faults: hard,
                    hard_faults_total: totals[0]! + totals[1]! + totals[2]! + totals[3]!,
                    layer_bucket: 1,
                    layers_total: totals.slice(),
                },
                i * 1000 + 20,
            );
        }
        cutAfterSample.push(events.length);
    }

    return { events, cutAfterSample, model: { key: "xr-rich#1", hardFaultTracing: "on", layerCount: 4 } };
}

function residencyCuts(events: readonly ObservatoryEvent[], file = FILE): number[] {
    const cuts: number[] = [];
    for (let i = 0; i < events.length; i += 1) {
        const e = events[i]!;
        const a = e.attributes as Record<string, unknown>;
        if (e.event_type === "xray.residency.sample" && a.model_file === file) {
            let end = i + 1;
            const next = events[end];
            if (next !== undefined && next.event_type === "xray.faults.sample" && (next.attributes as Record<string, unknown>).model_file === file) {
                end += 1;
            }
            cuts.push(end);
        }
    }
    return cuts;
}

describe("closed-form historyBins", () => {
    it("matches the reference iterative binning for n = 0..2500 and multiple caps", () => {
        for (let n = 0; n <= 2500; n += 1) {
            expect(historyBins(n), `cap=240 n=${n}`).toEqual(referenceBins(n));
        }
        for (const cap of [1, 2, 3, 4, 10]) {
            for (let n = 0; n <= 500; n += 1) {
                expect(historyBins(n, cap), `cap=${cap} n=${n}`).toEqual(referenceBins(n, cap));
            }
        }
        for (const n of [5000, 10_000, 16_384, 20_000]) {
            expect(historyBins(n), `cap=240 n=${n}`).toEqual(referenceBins(n));
        }
    });
});

describe("incremental buildHistory", () => {
    it("reuses unchanged HistoryRow objects on forward steps without rebuilding all 240 rows", () => {
        const events = xrayFixtureEvents({ ticks: 520 }) as ObservatoryEvent[];
        const cuts = residencyCuts(events);
        const model = buildXray3dView(events.slice(0, cuts[9]!)).models[0]!;

        let prev = buildHistory(events.slice(0, cuts[499]!), model);
        for (let n = 501; n <= 510; n += 1) {
            const prevRows = new Set(prev.rows);
            const next = buildHistory(events.slice(0, cuts[n - 1]!), model);
            const reused = next.rows.filter((r) => prevRows.has(r)).length;
            expect(reused, `reused rows from ${n - 1} to ${n}`).toBeGreaterThanOrEqual(HISTORY_ROWS - 12);
            prev = next;
        }
    });

    it("scans only new events and computes only changed rows on forward steps", () => {
        const events = xrayFixtureEvents({ ticks: 1020 }) as ObservatoryEvent[];
        const cuts = residencyCuts(events);
        const model = buildXray3dView(events.slice(0, cuts[9]!)).models[0]!;

        buildHistory(events.slice(0, cuts[998]!), model);
        const before = historyWorkCounts();
        const next = buildHistory(events.slice(0, cuts[999]!), model);
        const after = historyWorkCounts();

        const newEvents = cuts[999]! - cuts[998]!;
        expect(after.eventsScanned - before.eventsScanned).toBe(newEvents);
        expect(after.rowsBuilt - before.rowsBuilt).toBeLessThanOrEqual(12);
        expect(next.samples).toBe(1000);
        expect(next).toEqual(buildHistoryFresh(events.slice(0, cuts[999]!), model));
    });

    it("deep-equals a fresh buildHistory (including fault marks, unknown counts and words) for every n from 1 to 3000", () => {
        const { events, cutAfterSample, model } = richRecording(3000);
        for (let n = 1; n <= 3000; n += 1) {
            const prefix = events.slice(0, cutAfterSample[n - 1]!);
            const inc = buildHistory(prefix, model);
            const fresh = buildHistoryFresh(prefix, model);
            expect(inc, `n=${n}`).toEqual(fresh);
            // Check words at key boundaries and every 50th sample to keep test fast while covering all regimes.
            if (n <= 10 || (n >= 239 && n <= 245) || (n >= 478 && n <= 484) || n % 50 === 0 || n === 3000) {
                expect(historyWordsSnapshot(inc, "m.gguf"), `words at n=${n}`).toEqual(historyWordsSnapshot(fresh, "m.gguf"));
            }
        }
    }, 30_000);

    it("deep-equals a fresh buildHistory up to 20,000 samples (including words)", () => {
        const { events, cutAfterSample, model } = richRecording(20_000);
        const checkpoints = [1, 240, 241, 480, 1000, 3000, 4096, 5000, 7500, 8192, 9999, 10_000, 10_001, 15_000, 16_384, 19_999, 20_000];
        for (const n of checkpoints) {
            const prefix = events.slice(0, cutAfterSample[n - 1]!);
            const inc = buildHistory(prefix, model);
            const fresh = buildHistoryFresh(prefix, model);
            expect(inc, `n=${n}`).toEqual(fresh);
            expect(historyWordsSnapshot(inc, "m.gguf"), `words at n=${n}`).toEqual(historyWordsSnapshot(fresh, "m.gguf"));
        }
    }, 30_000);

    it("matches a fresh build when a residency sample arrives unpaired and its faults sample arrives on the next event", () => {
        const { events, model } = richRecording(320);
        // Step one raw event at a time around the merge boundary (ticks 238..246) and at the start (ticks 0..5).
        for (let len = 1; len <= 16; len += 1) {
            const prefix = events.slice(0, len);
            expect(buildHistory(prefix, model), `start len=${len}`).toEqual(buildHistoryFresh(prefix, model));
        }
        const around240 = events.length - 160;
        for (let len = around240; len <= around240 + 40; len += 1) {
            const prefix = events.slice(0, len);
            const inc = buildHistory(prefix, model);
            const fresh = buildHistoryFresh(prefix, model);
            expect(inc, `merge-boundary len=${len}`).toEqual(fresh);
            expect(historyWordsSnapshot(inc, "m.gguf")).toEqual(historyWordsSnapshot(fresh, "m.gguf"));
        }
        // Scrub back one event at a time across the same boundary so a paired newest sample becomes unpaired again.
        for (let len = around240 + 39; len >= around240; len -= 1) {
            const prefix = events.slice(0, len);
            expect(buildHistory(prefix, model), `back len=${len}`).toEqual(buildHistoryFresh(prefix, model));
        }
    });

    it("handles scrubbing back then forward without mutating earlier snapshots", () => {
        const events = xrayFixtureEvents({ ticks: 1200 }) as ObservatoryEvent[];
        const cuts = residencyCuts(events);
        const model = buildXray3dView(events.slice(0, cuts[9]!)).models[0]!;

        const snap1000 = buildHistory(events.slice(0, cuts[999]!), model);
        const fresh1000 = buildHistoryFresh(events.slice(0, cuts[999]!), model);
        expect(snap1000).toEqual(fresh1000);

        const sequence = [500, 240, 10, 1, 241, 480, 600, 599, 601, 999, 1000, 1001, 1100, 1200, 300, 1200];
        for (const n of sequence) {
            const prefix = events.slice(0, cuts[n - 1]!);
            const inc = buildHistory(prefix, model);
            const fresh = buildHistoryFresh(prefix, model);
            expect(inc, `scrub n=${n}`).toEqual(fresh);
            expect(historyWordsSnapshot(inc), `scrub words n=${n}`).toEqual(historyWordsSnapshot(fresh));
        }

        // Earlier snapshot (including its `events` map and `rows`) must be untouched by subsequent scrubs.
        expect(snap1000).toEqual(fresh1000);
    });

    it("does not reuse stale state after a reload with new event objects or a mutated middle event", () => {
        const eventsA = xrayFixtureEvents({ ticks: 320, seed: 101 }) as ObservatoryEvent[];
        const cutsA = residencyCuts(eventsA);
        const modelA = buildXray3dView(eventsA.slice(0, cutsA[9]!)).models[0]!;
        const histA = buildHistory(eventsA, modelA);
        expect(histA).toEqual(buildHistoryFresh(eventsA, modelA));

        // Reload: brand-new event objects with a different seed (different shares/faults, same model key).
        const eventsB = xrayFixtureEvents({ ticks: 320, seed: 202 }) as ObservatoryEvent[];
        const modelB = buildXray3dView(eventsB.slice(0, 50)).models[0]!;
        expect(modelB.key).toBe(modelA.key);
        const histB = buildHistory(eventsB, modelB);
        expect(histB).toEqual(buildHistoryFresh(eventsB, modelB));
        expect(histB.rows).not.toEqual(histA.rows);

        // Same `events[0]` object reference, but a later event was replaced: must detect divergence and rebuild.
        const mutated = eventsA.slice();
        const firstResIdx = mutated.findIndex((e) => e.event_type === "xray.residency.sample");
        const origRes = mutated[firstResIdx]!;
        mutated[firstResIdx] = {
            ...origRes,
            attributes: { ...(origRes.attributes as Record<string, unknown>), layers: new Array(12).fill(0) },
        } as ObservatoryEvent;
        const histMut = buildHistory(mutated, modelA);
        expect(histMut).toEqual(buildHistoryFresh(mutated, modelA));
        expect(histMut.rows[0]!.shares).not.toEqual(histA.rows[0]!.shares);
    });

    it("keeps two models in one recording isolated across interleaved forward and backward scrubs", () => {
        const events = xrayFixtureEvents({ ticks: 360, models: 2 }) as ObservatoryEvent[];
        const view = buildXray3dView(events);
        const main = view.models.find((m) => m.modelFile === FILE)!;
        const aux = view.models.find((m) => m.modelFile === AUX_FILE)!;
        expect(main).toBeDefined();
        expect(aux).toBeDefined();

        const cutsMain = residencyCuts(events, FILE);
        const cutsAux = residencyCuts(events, AUX_FILE);

        for (const n of [10, 100, 240, 241, 300, 360, 200, 320]) {
            const pMain = events.slice(0, cutsMain[n - 1]!);
            const pAux = events.slice(0, cutsAux[n - 1]!);
            const hMain = buildHistory(pMain, main);
            const hAux = buildHistory(pAux, aux);
            expect(hMain, `main n=${n}`).toEqual(buildHistoryFresh(pMain, main));
            expect(hAux, `aux n=${n}`).toEqual(buildHistoryFresh(pAux, aux));
            expect(hMain.slots).toBe(12);
            expect(hAux.slots).toBe(6);
        }
    });

    it("handles hardFaultTracing flips and mid-stream slot/bucket schema changes identically to fresh builds", () => {
        const { events, cutAfterSample, model } = richRecording(280);
        // Toggle hardFaultTracing between on, off, and unavailable on the same recording.
        for (const [n, tracing] of [
            [100, "on"],
            [101, "off"],
            [250, "off"],
            [251, "on"],
            [260, "unavailable: no ETW"],
            [261, "on"],
        ] as const) {
            const prefix = events.slice(0, cutAfterSample[n - 1]!);
            const m = { ...model, hardFaultTracing: tracing };
            expect(buildHistory(prefix, m), `n=${n} tracing=${tracing}`).toEqual(buildHistoryFresh(prefix, m));
        }

        // Mid-stream schema change: append a sample with 6 slots instead of 4, then scrub back and forward.
        const extra = {
            ...events[cutAfterSample[0]! - 2]!,
            event_id: "schema-change-6",
            sequence: events[events.length - 1]!.sequence + 1,
            mono_ns: events[events.length - 1]!.mono_ns + 1000,
            attributes: { model: "m", model_file: "m.gguf", mapping: 1, layer_count: 6, layer_bucket: 1, layers: [1, 0.8, 0.6, 0.4, 0.2, 0] },
        } as unknown as ObservatoryEvent;
        const withChange = [...events, extra];
        expect(buildHistory(events, model)).toEqual(buildHistoryFresh(events, model));
        expect(buildHistory(withChange, model)).toEqual(buildHistoryFresh(withChange, model));
        expect(buildHistory(events, model)).toEqual(buildHistoryFresh(events, model));
    });
});
