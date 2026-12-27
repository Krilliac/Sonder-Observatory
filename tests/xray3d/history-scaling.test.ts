import { deepStrictEqual } from "node:assert/strict";
import { describe, expect, it } from "vitest";
import type { ObservatoryEvent } from "../../src/protocol/events";
import { isOrdered } from "../../src/replay/lookup";
import { SessionStore } from "../../src/replay/session";
import { buildHistory, buildHistoryFresh, historyWorkCounts, HISTORY_ROWS, type ModelHistory } from "../../src/xray3d/history";
import { allLayersText, cellFacts, faultsListText, historyLegend, historySummary, hoverCell, selectedCell, selectedSample, tableCount } from "../../src/xray3d/historyWords";

// SYNTHETIC: deterministic X-ray residency & fault telemetry streams for incremental vs fresh equivalence and O(Delta) scaling verification.

const MODEL = { key: "xr-scale#1", hardFaultTracing: "on", layerCount: 8 } as const;

function makeXrayEvent(
    id: string,
    seq: number,
    ns: number,
    eventType: "xray.residency.sample" | "xray.faults.sample",
    attributes: Record<string, unknown>,
    instanceId = "xr-scale",
): ObservatoryEvent {
    return {
        schema: "sonder.observatory.event/1",
        event_id: id,
        sequence: seq,
        event_type: eventType,
        wall_time: new Date(1_700_000_000_000 + Math.floor(ns / 1e6)).toISOString(),
        mono_ns: ns,
        session_id: "scale-sess",
        run_id: null,
        request_id: null,
        model_instance_id: null,
        device_id: null,
        producer: {
            name: "sonder-xray",
            version: "0.2.0",
            node_id: "node-a",
            instance_id: instanceId,
            role: "system",
            synthetic: true,
            stream: "samples",
        },
        sampling: { level: "standard", sampled: true },
        attributes: { model: "scale-model", model_file: "scale.gguf", mapping: 1, ...attributes },
    } as unknown as ObservatoryEvent;
}

function buildTickBatch(tick: number, totals: number[], seqRef: { seq: number; id: number }): ObservatoryEvent[] {
    const out: ObservatoryEvent[] = [];
    // Periodic sequence gap to exercise unknown-after-gap fault marks.
    if (tick > 0 && tick % 397 === 0) {
        seqRef.seq += 2;
    }
    // Periodic non-numeric skipped residency sample.
    if (tick > 0 && tick % 613 === 0) {
        seqRef.id += 1;
        out.push(
            makeXrayEvent(
                `sk-${seqRef.id}`,
                seqRef.seq++,
                tick * 1000 + 1,
                "xray.residency.sample",
                { layer_count: 8, layer_bucket: 1, layers: new Array(8).fill(null) },
            ),
        );
    }
    const shares: (number | null)[] = new Array(8);
    for (let s = 0; s < 8; s += 1) {
        shares[s] = (tick + s) % 37 === 0 ? null : (((tick * (13 + s * 5) + s * 7) % 100) / 100);
    }
    seqRef.id += 1;
    out.push(
        makeXrayEvent(
            `res-${seqRef.id}`,
            seqRef.seq++,
            tick * 1000 + 10,
            "xray.residency.sample",
            { layer_count: 8, layer_bucket: 1, layers: shares },
        ),
    );
    if (!(tick > 0 && tick % 293 === 0)) {
        let hard = 0;
        if (tick === 0) {
            hard = 2;
        } else if (tick % 509 === 0) {
            totals[0] = Math.max(0, totals[0]! - 3);
            totals[1]! += 1;
            hard = 1;
        } else if (tick % 9 === 0) {
            const slot = tick % 8;
            const add = (tick % 4) + 1;
            totals[slot]! += add;
            hard = add;
        }
        let sumTotal = 0;
        for (let s = 0; s < 8; s += 1) {
            sumTotal += totals[s]!;
        }
        seqRef.id += 1;
        out.push(
            makeXrayEvent(
                `flt-${seqRef.id}`,
                seqRef.seq++,
                tick * 1000 + 20,
                "xray.faults.sample",
                {
                    hard_faults: hard,
                    hard_faults_total: sumTotal,
                    layer_bucket: 1,
                    layers_total: totals.slice(),
                },
            ),
        );
    }
    return out;
}

function wordsDigest(h: ModelHistory) {
    const idxs = h.rows.length === 0 ? [] : [...new Set([0, Math.floor(h.rows.length / 2), h.rows.length - 1])];
    return {
        summary: historySummary(h, "scale.gguf", ""),
        count: tableCount(h),
        legend: historyLegend(h, true, ""),
        rows: idxs.map((idx) => {
            const row = h.rows[idx]!;
            return {
                faults: faultsListText(h, row),
                layers: allLayersText(h, row),
                sample: selectedSample(h, row),
                slot0: cellFacts(row, 0),
                sel0: selectedCell(h, row, 0),
                hov0: hoverCell(h, row, 0),
            };
        }),
    };
}

describe("incremental buildHistory SessionStore lineage equivalence and O(Delta) linear scaling", () => {
    it("matches buildHistoryFresh across SessionStore ordered extensions, in-place and copied tail merges, retention drops, and held snapshots", () => {
        const store = new SessionStore({ maxLiveEvents: 640 });
        store.reset("live", "live-xray");
        const totals = [4, 0, 1, 2, 0, 3, 1, 0];
        const seqRef = { seq: 0, id: 0 };

        // 1. Pure ordered extensions (both single-event unpaired/paired delivery and multi-tick batches).
        for (let tick = 0; tick < 260; tick += 1) {
            const batch = buildTickBatch(tick, totals, seqRef);
            if (tick >= 238 && tick <= 244) {
                for (const ev of batch) {
                    store.append([ev]);
                    const snap = store.events;
                    expect(isOrdered(snap)).toBe(true);
                    const inc = buildHistory(snap, MODEL);
                    const fresh = buildHistoryFresh([...snap], MODEL);
                    deepStrictEqual(inc, fresh);
                }
            } else {
                store.append(batch);
                if (tick % 40 === 0 || tick === 259) {
                    const snap = store.events;
                    const inc = buildHistory(snap, MODEL);
                    const fresh = buildHistoryFresh([...snap], MODEL);
                    deepStrictEqual(inc, fresh);
                    expect(wordsDigest(inc)).toEqual(wordsDigest(fresh));
                }
            }
        }

        // Pin a snapshot before a copied tail merge from a second producer (and also keep its plain copy as ground truth).
        const heldBeforeCopiedMerge = store.events;
        const plainBeforeCopiedMerge = [...heldBeforeCopiedMerge];
        const lateCopied = makeXrayEvent(
            "late-copied-res",
            90_001,
            120 * 1000 + 5, // lands mid-history -> !isPureExtension(change) on a copied array
            "xray.residency.sample",
            { layer_count: 8, layer_bucket: 1, layers: [1, 0, 1, 0, 1, 0, 1, 0] },
        );
        store.append([lateCopied]);
        const afterCopiedMerge = store.events;
        deepStrictEqual(buildHistory(afterCopiedMerge, MODEL), buildHistoryFresh([...afterCopiedMerge], MODEL));
        // Stale held snapshot must still produce its own exact pre-merge answers.
        deepStrictEqual(buildHistory(heldBeforeCopiedMerge, MODEL), buildHistoryFresh(plainBeforeCopiedMerge, MODEL));

        // Unpinned append followed by an in-place tail merge (`previous === next` inside SessionStore).
        store.append(buildTickBatch(260, totals, seqRef));
        store.append([
            makeXrayEvent(
                "late-inplace-res",
                90_002,
                150 * 1000 + 5,
                "xray.residency.sample",
                { layer_count: 8, layer_bucket: 1, layers: [0.25, 0.25, 0.25, 0.25, 0.75, 0.75, 0.75, 0.75] },
            ),
        ]);
        const afterInPlaceMerge = store.events;
        deepStrictEqual(buildHistory(afterInPlaceMerge, MODEL), buildHistoryFresh([...afterInPlaceMerge], MODEL));

        // Push past maxLiveEvents (640) so SessionStore performs live retention drops; verify both current and held snapshots.
        for (let tick = 261; tick < 380; tick += 1) {
            store.append(buildTickBatch(tick, totals, seqRef));
        }
        expect(store.droppedByRetention).toBeGreaterThan(0);
        const afterDrop = store.events;
        const incAfterDrop = buildHistory(afterDrop, MODEL);
        const freshAfterDrop = buildHistoryFresh([...afterDrop], MODEL);
        deepStrictEqual(incAfterDrop, freshAfterDrop);
        expect(wordsDigest(incAfterDrop)).toEqual(wordsDigest(freshAfterDrop));
        deepStrictEqual(buildHistory(heldBeforeCopiedMerge, MODEL), buildHistoryFresh(plainBeforeCopiedMerge, MODEL));
    });

    it("scales linearly O(Delta) per live forward step up to 8,000 ticks without eager full-Map cloning", () => {
        const runLiveSteps = (ticks: number) => {
            const store = new SessionStore({ maxLiveEvents: 100_000 });
            store.reset("live", `scale-${ticks}`);
            const totals = [5, 0, 2, 1, 0, 4, 1, 2];
            const seqRef = { seq: 0, id: 0 };
            const batches: ObservatoryEvent[][] = new Array(ticks);
            for (let t = 0; t < ticks; t += 1) {
                batches[t] = buildTickBatch(t, totals, seqRef);
            }

            let maxEventsScannedPerTick = 0;
            let maxRowsBuiltPerTick = 0;
            let lastHistory: ModelHistory | null = null;

            const t0 = performance.now();
            for (let t = 0; t < ticks; t += 1) {
                const batch = batches[t]!;
                store.append(batch);
                const snap = store.events;
                const before = historyWorkCounts();
                const h = buildHistory(snap, MODEL);
                const after = historyWorkCounts();
                if (t > 0) {
                    const scanned = after.eventsScanned - before.eventsScanned;
                    const built = after.rowsBuilt - before.rowsBuilt;
                    if (scanned > maxEventsScannedPerTick) {
                        maxEventsScannedPerTick = scanned;
                    }
                    if (built > maxRowsBuiltPerTick) {
                        maxRowsBuiltPerTick = built;
                    }
                }
                // Exercise the live 3D panel's per-frame reads (.rows, .samples, .faultedSamples, .traced)
                // and periodic cell-click inspection (.events.get).
                if (h.rows.length > HISTORY_ROWS) {
                    throw new Error("exceeded HISTORY_ROWS");
                }
                if (t === ticks - 1 || t % 1000 === 999) {
                    const newestId = h.rows[h.rows.length - 1]!.eventIds[0]!;
                    if (h.events.get(newestId) === undefined) {
                        throw new Error(`missing event ${newestId}`);
                    }
                }
                lastHistory = h;
            }
            const elapsedMs = performance.now() - t0;
            return { store, lastHistory: lastHistory!, elapsedMs, maxEventsScannedPerTick, maxRowsBuiltPerTick };
        };

        // Warm JIT once on a small 300-tick stream so V8 compilation noise does not skew the scaling ratio.
        runLiveSteps(300);

        const r2000 = runLiveSteps(2000);
        const r8000 = runLiveSteps(8000);

        // Exact O(Delta) work bounds: each tick appends at most 3 events and rebuilds at most 12 of 240 rows.
        expect(r2000.maxEventsScannedPerTick).toBeLessThanOrEqual(3);
        expect(r8000.maxEventsScannedPerTick).toBeLessThanOrEqual(3);
        expect(r2000.maxRowsBuiltPerTick).toBeLessThanOrEqual(12);
        expect(r8000.maxRowsBuiltPerTick).toBeLessThanOrEqual(12);

        // Final 8,000-tick (~16,000-event) incremental snapshot must bit/deep-equal a stateless fresh build.
        const fresh8000 = buildHistoryFresh([...r8000.store.events], MODEL);
        deepStrictEqual(r8000.lastHistory, fresh8000);
        expect(wordsDigest(r8000.lastHistory)).toEqual(wordsDigest(fresh8000));

        // On HEAD (3205206), 8,000 steps cloned `new Map(state.byId)` (~64M Map entries) and rescanned `events[0..checkLen]`
        // (~64M element checks), taking >2,500 ms with ~16x quadratic growth. Amortized O(Delta) finishes well under 600 ms
        // (typically <120 ms) and scales ~4x linearly rather than ~16x quadratically.
        expect(r8000.elapsedMs).toBeLessThan(600);
        expect(r8000.elapsedMs / Math.max(5, r2000.elapsedMs)).toBeLessThan(8.5);
    });

    it("never leaks future paired fault events into earlier snapshots when lazy .events maps are read out of order", () => {
        const e0 = makeXrayEvent("e0", 0, 1000, "xray.residency.sample", {
            layer_count: 8,
            layer_bucket: 1,
            layers: [0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5],
        });
        const e1 = makeXrayEvent("e1", 1, 1010, "xray.faults.sample", {
            hard_faults: 0,
            hard_faults_total: 4,
            layer_bucket: 1,
            layers_total: [1, 0, 1, 0, 1, 0, 1, 0],
        });
        const e2 = makeXrayEvent("e2", 2, 2000, "xray.residency.sample", {
            layer_count: 8,
            layer_bucket: 1,
            layers: [0.8, 0.7, 0.6, 0.5, 0.4, 0.3, 0.2, 0.1],
        });
        const e3 = makeXrayEvent("e3", 3, 2010, "xray.faults.sample", {
            hard_faults: 2,
            hard_faults_total: 6,
            layer_bucket: 1,
            layers_total: [2, 0, 2, 0, 1, 0, 1, 0],
        });

        // Direct repro: snap1 has e2 unpaired (keptLen=2, eventCount=3); snap2 pairs e2 with e3 (keptLen=2, eventCount=4).
        const snap1 = [e0, e1, e2];
        const snap2 = [e0, e1, e2, e3];
        const h1 = buildHistory(snap1, MODEL);
        const h2 = buildHistory(snap2, MODEL);

        // Read the newer snapshot's lazy `.events` BEFORE the older snapshot's `.events`.
        expect([...h2.events.keys()]).toEqual(["e0", "e1", "e2", "e3"]);
        expect([...h1.events.keys()]).toEqual(["e0", "e1", "e2"]);
        deepStrictEqual(h2, buildHistoryFresh(snap2, MODEL));
        deepStrictEqual(h1, buildHistoryFresh(snap1, MODEL));

        // Multi-step out-of-order access across a 24-event stream (reverse & interleaved reads + forward continuation).
        const totals = [3, 0, 1, 2, 0, 1, 0, 1];
        const seqRef = { seq: 0, id: 0 };
        const stream: ObservatoryEvent[] = [];
        for (let t = 0; t < 12; t += 1) {
            stream.push(...buildTickBatch(t, totals, seqRef));
        }
        const prefixes = Array.from({ length: stream.length }, (_, idx) => stream.slice(0, idx + 1));
        const held = prefixes.map((p) => buildHistory(p, MODEL));

        // Materialize `.events` strictly from newest to oldest, then verify forward extension afterwards still matches fresh.
        for (let idx = held.length - 1; idx >= 0; idx -= 1) {
            deepStrictEqual(held[idx]!, buildHistoryFresh(prefixes[idx]!, MODEL));
        }
        const extra = [...stream, ...buildTickBatch(12, totals, seqRef)];
        const hExtra = buildHistory(extra, MODEL);
        deepStrictEqual(hExtra, buildHistoryFresh(extra, MODEL));
    });
});
