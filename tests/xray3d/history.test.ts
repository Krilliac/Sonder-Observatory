import { describe, expect, it } from "vitest";
import { xrayFixtureEvents } from "../../scripts/xray-fixture-events.mjs";
import type { ObservatoryEvent } from "../../src/protocol/events";
import { buildHistory, historyBins, historyParseCount, historyColumn, HISTORY_ROWS, mergeSamples, type HistorySample } from "../../src/xray3d/history";
import { cellFacts, faultsListText, hoverCell, selectedCell } from "../../src/xray3d/historyWords";
import { buildXray3dView } from "../../src/xray3d/model";

// SYNTHETIC: the events are the synthetic X-ray session of scripts/xray-fixture-events.mjs, or written out here.

const FILE = "synthetic-xray-12l.gguf";

function history(events: readonly ObservatoryEvent[], file = FILE) {
    const view = buildXray3dView(events);
    const model = view.models.find((m) => m.modelFile === file)!;
    expect(model, `a model of ${file}`).toBeDefined();
    return { model, h: buildHistory(events, model) };
}

const attrs = (e: ObservatoryEvent): Record<string, unknown> => e.attributes as Record<string, unknown>;
const ofType = (events: readonly ObservatoryEvent[], type: string, file = FILE): ObservatoryEvent[] => events.filter((e) => e.event_type === type && attrs(e).model_file === file);

/** What the raw events say per tick: the shares, and each slot's fault count as the difference of two totals. */
function truth(events: readonly ObservatoryEvent[]) {
    const residency = ofType(events, "xray.residency.sample");
    const faults = ofType(events, "xray.faults.sample");
    return residency.map((r, i) => {
        const f = faults[i]!;
        const totals = attrs(f).layers_total as number[];
        const before = i === 0 ? null : (attrs(faults[i - 1]!).layers_total as number[]);
        const delta = totals.map((t, slot) => (attrs(f).hard_faults === 0 ? 0 : before === null ? null : t - before[slot]!));
        return { id: r.event_id, faultsId: f.event_id, shares: attrs(r).layers as number[], delta };
    });
}

describe("buildHistory on the synthetic session", () => {
    it("has one row per sample at 40 ticks, with the shares and the tick counts of the raw events", () => {
        const events = xrayFixtureEvents({ ticks: 40 }) as ObservatoryEvent[];
        const { h } = history(events);
        const expected = truth(events);
        expect(h.rows).toHaveLength(40);
        expect(h.samples).toBe(40);
        expect(h.skipped).toBe(0);
        expect(h.slots).toBe(12);
        expect(h.layerBucket).toBe(1);
        expect(h.layerCount).toBe(12);
        expect(h.traced).toBe(true);
        h.rows.forEach((row, i) => {
            const t = expected[i]!;
            expect(row.width).toBe(1);
            expect(row.eventIds).toEqual([t.id]);
            expect(row.faultEventIds).toEqual([t.faultsId]);
            expect(row.shares).toEqual(t.shares);
            expect(row.faults).toEqual(t.delta);
            expect(row.marks).toEqual(t.delta.map((d) => (d === null ? "unknown" : d > 0 ? "faults" : "none")));
        });
        // The first tick reports 0 hard faults: every slot is known to be 0, not unknown.
        expect(h.rows[0]!.marks.every((m) => m === "none")).toBe(true);
        // Some tick of the session faulted, so the test is about something.
        expect(h.faultedSamples).toBeGreaterThan(0);
        expect(h.rows.some((r) => r.marks.includes("faults"))).toBe(true);
        for (const id of [...h.rows.flatMap((r) => r.eventIds), ...h.rows.flatMap((r) => r.faultEventIds)]) {
            expect(h.events.has(id)).toBe(true);
        }
    });

    it("has 240 rows at 300 ticks: 60 pairs behind 180 singles, the newest row one sample", () => {
        const events = xrayFixtureEvents({ ticks: 300 }) as ObservatoryEvent[];
        const { h } = history(events);
        const widths = h.rows.map((r) => r.width);
        expect(h.rows).toHaveLength(240);
        expect(h.samples).toBe(300);
        expect(widths.filter((w) => w === 2)).toHaveLength(60);
        expect(widths.filter((w) => w === 1)).toHaveLength(180);
        expect(widths.slice(0, 60).every((w) => w === 2)).toBe(true);
        expect(widths[239]).toBe(1);
        const expected = truth(events);
        // A pair's share is the mean of its two samples' values, its count the sum of their known counts.
        const pair = h.rows[0]!;
        expect(pair.eventIds).toEqual([expected[1]!.id, expected[0]!.id]);
        pair.shares.forEach((s, slot) => expect(s).toBeCloseTo((expected[0]!.shares[slot]! + expected[1]!.shares[slot]!) / 2, 12));
        pair.faults.forEach((f, slot) => expect(f).toBe((expected[0]!.delta[slot] as number) + (expected[1]!.delta[slot] as number)));
        const last = h.rows[239]!;
        expect(last.eventIds).toEqual([expected[299]!.id]);
        expect(last.shares).toEqual(expected[299]!.shares);
    });

    it("keeps rows of a prefix as they were, so scrubbing back to 200 samples gives singles only", () => {
        const events = xrayFixtureEvents({ ticks: 300 }) as ObservatoryEvent[];
        const residency = ofType(events, "xray.residency.sample");
        const cut = events.indexOf(residency[199]!) + 1;
        const { h } = history(events.slice(0, cut));
        expect(h.rows).toHaveLength(200);
        expect(h.rows.every((r) => r.width === 1)).toBe(true);
        expect(h.rows[199]!.eventIds).toEqual([residency[199]!.event_id]);
    });

    it("does not mix two models of one session", () => {
        const events = xrayFixtureEvents({ ticks: 20, models: 2 }) as ObservatoryEvent[];
        const main = history(events);
        const aux = history(events, "synthetic-xray-aux.gguf");
        expect(main.h.rows).toHaveLength(20);
        expect(aux.h.rows).toHaveLength(20);
        expect(aux.h.slots).toBe(6);
        const own = new Set(ofType(events, "xray.residency.sample", "synthetic-xray-aux.gguf").map((e) => e.event_id));
        expect(aux.h.rows.every((r) => r.eventIds.every((id) => own.has(id)))).toBe(true);
        expect(main.h.rows.every((r) => r.eventIds.every((id) => !own.has(id)))).toBe(true);
    });

    it("works for X-ray 0.1.0, whose samples carry no mapping (the model is told by its file)", () => {
        const events = (xrayFixtureEvents({ ticks: 12 }) as ObservatoryEvent[])
            .filter((e) => e.event_type !== "xray.model.tensors" && e.event_type !== "xray.faults.tensors")
            .map((e) => {
                const rest = { ...attrs(e) };
                delete rest.mapping;
                return { ...e, producer: { ...e.producer, version: "0.1.0" }, attributes: rest } as ObservatoryEvent;
            });
        const { h, model } = history(events);
        expect(model.mapping).toBeNull();
        expect(h.rows).toHaveLength(12);
        expect(h.traced).toBe(true);
    });

    it("marks every cell untraced when hard-fault tracing is off", () => {
        const events = xrayFixtureEvents({ ticks: 15, hardFaultTracing: false }) as ObservatoryEvent[];
        const { h } = history(events);
        expect(h.traced).toBe(false);
        expect(h.rows).toHaveLength(15);
        expect(h.rows.every((r) => r.marks.every((m) => m === "untraced") && r.faults.every((f) => f === null))).toBe(true);
        expect(h.faultedSamples).toBe(0);
    });

    it("says untraced when X-ray reports tracing unavailable, whatever faults samples are in view", () => {
        const events = xrayFixtureEvents({ ticks: 6 }) as ObservatoryEvent[];
        const view = buildXray3dView(events);
        const model = { ...view.models[0]!, hardFaultTracing: "unavailable: no ETW session" };
        expect(buildHistory(events, model).traced).toBe(false);
    });
});

// ---------------------------------------------------------------- hand-written samples

let nextId = 0;

/** A sample event of one producer's samples stream. */
function sample(type: "xray.residency.sample" | "xray.faults.sample", attributes: Record<string, unknown>, sequence: number, ns: number, extra: { instance?: string; mapping?: number | null } = {}): ObservatoryEvent {
    nextId += 1;
    const { mapping = 1 } = extra;
    return {
        schema: "sonder.observatory.event/1",
        event_id: `hand-${nextId}`,
        sequence,
        event_type: type,
        wall_time: new Date(1_700_000_000_000 + ns / 1e6).toISOString(),
        mono_ns: ns,
        session_id: "hand",
        run_id: null,
        request_id: null,
        model_instance_id: null,
        device_id: null,
        producer: { name: "sonder-xray", version: "0.2.0", node_id: "n", instance_id: extra.instance ?? "xr-hand", role: "system", synthetic: true, stream: "samples" },
        sampling: { level: "standard", sampled: true },
        attributes: { model: "m", model_file: "m.gguf", ...(mapping === null ? {} : { mapping }), ...attributes },
    } as unknown as ObservatoryEvent;
}

const residency = (layers: unknown, sequence: number, ns: number, more: Record<string, unknown> = {}, extra: Parameters<typeof sample>[4] = {}): ObservatoryEvent =>
    sample("xray.residency.sample", { layer_count: Array.isArray(layers) ? layers.length : 0, layer_bucket: 1, layers, ...more }, sequence, ns, extra);
const faults = (totals: number[], hard: number, sequence: number, ns: number, more: Record<string, unknown> = {}, extra: Parameters<typeof sample>[4] = {}): ObservatoryEvent =>
    sample("xray.faults.sample", { hard_faults: hard, hard_faults_total: totals.reduce((a, b) => a + b, 0), layer_bucket: 1, layers_total: totals, ...more }, sequence, ns, extra);

const MODEL = { key: "xr-hand#1", hardFaultTracing: "on", layerCount: 3 };
const NO_MAPPING = { mapping: null };
const modelNo = { ...MODEL, key: "xr-hand|m.gguf" };

describe("buildHistory fault ticks", () => {
    it("is unknown for the oldest faults sample in view when it reports hard faults, known 0 when it reports none", () => {
        const first = [residency([1, 1, 1], 0, 10), faults([5, 0, 2], 7, 1, 11), residency([1, 1, 1], 2, 12), faults([6, 0, 2], 1, 3, 13)];
        const h = buildHistory(first, MODEL);
        expect(h.rows[0]!.faults).toEqual([null, null, null]);
        expect(h.rows[0]!.marks).toEqual(["unknown", "unknown", "unknown"]);
        expect(h.rows[1]!.faults).toEqual([1, 0, 0]);
        expect(h.rows[1]!.marks).toEqual(["faults", "none", "none"]);
        const zero = buildHistory([residency([1, 1, 1], 0, 10), faults([5, 0, 2], 0, 1, 11)], MODEL);
        expect(zero.rows[0]!.faults).toEqual([0, 0, 0]);
        expect(zero.rows[0]!.marks).toEqual(["none", "none", "none"]);
    });

    it("is unknown where a total goes down (a re-map of a 0.1.0 file) and counts again after it", () => {
        const events = [
            residency([1, 1, 1], 0, 10, {}, NO_MAPPING), faults([5, 5, 5], 0, 1, 11, {}, NO_MAPPING),
            residency([1, 1, 1], 2, 12, {}, NO_MAPPING), faults([2, 9, 5], 5, 3, 13, {}, NO_MAPPING),
            residency([1, 1, 1], 4, 14, {}, NO_MAPPING), faults([3, 9, 6], 2, 5, 15, {}, NO_MAPPING),
        ];
        const h = buildHistory(events, modelNo);
        expect(h.rows[1]!.faults).toEqual([null, 4, 0]);
        expect(h.rows[1]!.marks).toEqual(["unknown", "faults", "none"]);
        expect(h.rows[2]!.faults).toEqual([1, 0, 1]);
    });

    it("is unknown for the first faults sample after samples of its stream are missing", () => {
        const events = [
            residency([1, 1, 1], 0, 10), faults([1, 1, 1], 0, 1, 11),
            // sequence 2 and 3 are missing
            residency([1, 1, 1], 4, 14), faults([4, 1, 1], 3, 5, 15),
            residency([1, 1, 1], 6, 16), faults([5, 1, 1], 1, 7, 17),
        ];
        const h = buildHistory(events, MODEL);
        expect(h.rows[1]!.faults).toEqual([null, null, null]);
        expect(h.rows[2]!.faults).toEqual([1, 0, 0]);
    });

    it("reads a total that moves only outside the layers as no faults in them", () => {
        const events = [residency([1, 1, 1], 0, 10), faults([2, 2, 2], 0, 1, 11), residency([1, 1, 1], 2, 12), faults([2, 2, 2], 40, 3, 13, { hard_faults_total: 100 })];
        const h = buildHistory(events, MODEL);
        expect(h.rows[1]!.faults).toEqual([0, 0, 0]);
        expect(h.rows[1]!.marks).toEqual(["none", "none", "none"]);
        expect(h.faultedSamples).toBe(0);
    });

    it("ignores a faults sample that comes before any residency sample, and one of another model", () => {
        const events = [
            faults([1, 1, 1], 0, 0, 9),
            residency([0.5, 0.5, 0.5], 1, 10), faults([1, 1, 1], 0, 2, 11),
            faults([9, 9, 9], 9, 3, 12, {}, { mapping: 2 }),
            residency([0.5, 0.5, 0.5], 4, 13), faults([3, 1, 1], 2, 5, 14),
        ];
        const h = buildHistory(events, MODEL);
        expect(h.rows).toHaveLength(2);
        expect(h.rows[0]!.faultEventIds).toHaveLength(1);
        expect(h.rows[1]!.faults).toEqual([2, 0, 0]);
    });

    it("pairs a faults sample with the latest residency sample that has none, and leaves a tick with no faults sample not known", () => {
        const events = [
            residency([1, 1, 1], 0, 10), faults([1, 0, 0], 0, 1, 11),
            residency([1, 1, 1], 2, 12),
            residency([1, 1, 1], 3, 13), faults([2, 0, 0], 1, 4, 14),
        ];
        const h = buildHistory(events, MODEL);
        expect(h.rows[1]!.faults).toEqual([null, null, null]);
        expect(h.rows[1]!.faultEventIds).toEqual([]);
        expect(h.rows[2]!.faults).toEqual([1, 0, 0]);
    });
});

describe("buildHistory shares", () => {
    it("turns entries that are not numbers into null, and clamps the ones that are", () => {
        const events = [residency([0.25, "x", null, Number.NaN, 7, -1], 0, 10, { layer_count: 6 })];
        const h = buildHistory(events, { ...MODEL, layerCount: 6 });
        expect(h.rows[0]!.shares).toEqual([0.25, null, null, null, 1, 0]);
        expect(h.slots).toBe(6);
    });

    it("leaves out a sample with no per-layer value, and one with another slot count or bucket than the newest", () => {
        const events = [
            residency([], 0, 10),
            residency([1, 1, 1], 1, 11),
            residency("not a list", 2, 12),
            residency([null, null, null], 3, 13),
            residency([0.5, 0.5], 4, 14),
            residency([0.5, 0.5, 0.5], 5, 15, { layer_bucket: 2 }),
            residency([0.2, 0.4, 0.6], 6, 16),
        ];
        const h = buildHistory(events, MODEL);
        expect(h.samples).toBe(2);
        expect(h.skipped).toBe(5);
        expect(h.rows.map((r) => r.eventIds[0])).toEqual([events[1]!.event_id, events[6]!.event_id]);
    });

    it("has no rows without any per-layer sample", () => {
        const h = buildHistory([residency([], 0, 10)], MODEL);
        expect(h.rows).toEqual([]);
        expect(h.slots).toBe(0);
        expect(h.skipped).toBe(1);
        expect(buildHistory([], MODEL).rows).toEqual([]);
    });

    it("takes the layer bucket and layer count of the newest sample", () => {
        const events = [residency([1, 1, 1], 0, 10, { layer_bucket: 4, layer_count: 12 })];
        const h = buildHistory(events, { ...MODEL, layerCount: 0 });
        expect(h.layerBucket).toBe(4);
        expect(h.layerCount).toBe(12);
    });

    it("keeps the rows of two interleaved models apart", () => {
        const events = [
            residency([1, 1, 1], 0, 10, {}, { mapping: 1 }),
            residency([0.1, 0.1], 1, 11, { layer_count: 2 }, { mapping: 2 }),
            residency([0.9, 0.9, 0.9], 2, 12, {}, { mapping: 1 }),
        ];
        const a = buildHistory(events, MODEL);
        const b = buildHistory(events, { ...MODEL, key: "xr-hand#2", layerCount: 2 });
        expect(a.rows.map((r) => r.shares[0])).toEqual([1, 0.9]);
        expect(b.rows.map((r) => r.shares)).toEqual([[0.1, 0.1]]);
    });
});

describe("historyBins", () => {
    const sizes = (n: number): number[] => historyBins(n).map((b) => b.to - b.from + 1);
    const count = (list: number[], w: number): number => list.filter((x) => x === w).length;

    it("is one row per sample up to the cap", () => {
        expect(historyBins(0)).toEqual([]);
        expect(historyBins(1)).toEqual([{ from: 0, to: 0 }]);
        expect(historyBins(240)).toHaveLength(240);
        expect(sizes(240).every((w) => w === 1)).toBe(true);
    });

    it("merges the oldest pair at 241 and keeps the newest sample a row of its own at every count", () => {
        const a = sizes(241);
        expect(a).toHaveLength(240);
        expect([count(a, 2), count(a, 1)]).toEqual([1, 239]);
        expect(a[0]).toBe(2);
        // 480: one group of four, 237 pairs and two singles (not 240 pairs: the newest sample is alone).
        const b = sizes(480);
        expect(b).toHaveLength(240);
        expect([count(b, 4), count(b, 2), count(b, 1)]).toEqual([1, 237, 2]);
        expect(b[0]).toBe(4);
        const c = sizes(481);
        expect(c).toHaveLength(240);
        expect([count(c, 4), count(c, 2), count(c, 1)]).toEqual([1, 238, 1]);
        expect(c[0]).toBe(4);
        expect(c[239]).toBe(1);
    });

    it("covers every ordinal once, aligned to its width, at most 240 rows, widths never growing towards the front, the newest alone", () => {
        for (const n of [1, 2, 239, 240, 241, 242, 300, 479, 480, 481, 482, 700, 959, 960, 961, 2048, 10_000]) {
            const bins = historyBins(n);
            expect(bins.length, `rows at ${n}`).toBeLessThanOrEqual(HISTORY_ROWS);
            let next = 0;
            let widest = Infinity;
            for (const b of bins) {
                expect(b.from).toBe(next);
                next = b.to + 1;
                const w = b.to - b.from + 1;
                expect(w, `width at ${n}`).toBeLessThanOrEqual(widest);
                widest = w;
                if (w > 1) {
                    expect(b.from % w, `alignment at ${n}`).toBe(0);
                }
            }
            expect(next).toBe(n);
            expect(bins[bins.length - 1], `front row at ${n}`).toEqual({ from: n - 1, to: n - 1 });
        }
    });

    it("has a single front row at 240, 241, 480, 481, 482, 960, 2048 and 10,000 samples", () => {
        for (const n of [240, 241, 480, 481, 482, 960, 2048, 10_000]) {
            const widths = sizes(n);
            expect(widths[widths.length - 1], `front width at ${n}`).toBe(1);
            expect(widths.length).toBeLessThanOrEqual(240);
            expect(widths.reduce((a, b) => a + b, 0)).toBe(n);
        }
    });

    it("changes only a few rows when one sample joins, up to groups of 8 or more", () => {
        const key = (x: { from: number; to: number }): string => `${x.from}-${x.to}`;
        let widest = 0;
        for (let n = 241; n <= 2100; n += 1) {
            const a = new Set(historyBins(n).map(key));
            const b = historyBins(n + 1);
            widest = Math.max(widest, ...b.map((x) => x.to - x.from + 1));
            const changed = b.filter((x) => !a.has(key(x)));
            // The rows of n + 1 that n did not have: the newest, the merge that made room and the groups it joined.
            expect(changed.length, `rows that change from ${n} to ${n + 1}`).toBeLessThanOrEqual(12);
            expect(b.length - changed.length, `rows kept from ${n} to ${n + 1}`).toBeGreaterThanOrEqual(HISTORY_ROWS - 12);
            // The oldest merged rows change and the newest sample is new; nothing newer than the first changed row but the newest is.
            const firstSingle = b.findIndex((x) => x.to === x.from);
            const tail = b.slice(firstSingle, -1);
            expect(tail.every((x) => a.has(key(x)) || x.from >= n - 2), `singles behind the merged rows, ${n} to ${n + 1}`).toBe(true);
        }
        expect(widest).toBeGreaterThanOrEqual(8);
    });

    it("keeps the singles behind the merge boundary when one sample joins, where there are several", () => {
        const lastMerged = (bins: { from: number; to: number }[]): number => bins.reduce((at, x, i) => (x.to > x.from ? i : at), -1);
        for (const n of [241, 242, 243, 300, 400]) {
            const a = historyBins(n);
            const b = historyBins(n + 1);
            const tail = b.slice(lastMerged(b) + 1, -1);
            expect(tail.length, `tail at ${n + 1}`).toBeGreaterThan(1);
            expect(tail.every((x) => a.some((y) => y.from === x.from && y.to === x.to)), `rows behind the merged ones, ${n} to ${n + 1}`).toBe(true);
        }
    });

    it("works at a smaller cap", () => {
        const bins = historyBins(10, 4);
        expect(bins.length).toBeLessThanOrEqual(4);
        expect(bins[bins.length - 1]!.to).toBe(9);
    });
});

describe("mergeSamples", () => {
    const s = (ordinal: number, shares: (number | null)[], faults: (number | null)[] | null, ns = ordinal * 10): HistorySample => ({ eventId: `e${ordinal}`, faultsEventId: faults === null ? null : `f${ordinal}`, ns, ordinal, shares, faults, tickFaults: null });

    it("averages the values reported and leaves a slot that no sample reports null", () => {
        const row = mergeSamples([s(4, [1, null, null], [0, 0, 0]), s(5, [0.5, 0.25, null], [0, 0, 0])], 3);
        expect(row.shares).toEqual([0.75, 0.25, null]);
        expect(row).toMatchObject({ from: 4, to: 5, width: 2, newestNs: 50, oldestNs: 40, eventIds: ["e5", "e4"], faultEventIds: ["f5", "f4"] });
    });

    it("combines marks: faults over unknown over none", () => {
        const row = mergeSamples([s(0, [1, 1, 1, 1], [0, null, 2, 0]), s(1, [1, 1, 1, 1], [0, 0, null, null])], 4);
        expect(row.marks).toEqual(["none", "unknown", "faults", "unknown"]);
        expect(row.faults).toEqual([0, 0, 2, 0]);
    });

    it("sums only the counts that are known, and is null for a slot with none", () => {
        const row = mergeSamples([s(0, [1, 1], [3, null]), s(1, [1, 1], [4, null])], 2);
        expect(row.faults).toEqual([7, null]);
    });

    it("is untraced when no sample has hard-fault data", () => {
        const row = mergeSamples([s(0, [1], null), s(1, [1], null)], 1);
        expect(row.marks).toEqual(["untraced"]);
    });
});

describe("historyColumn", () => {
    it("is the layer's own slot with one layer per slot", () => {
        const h = { layerBucket: 1, layerCount: 12, slots: 12 };
        expect(historyColumn(h, 0)).toEqual({ slot: 0, from: 0, to: 0 });
        expect(historyColumn(h, 11)).toEqual({ slot: 11, from: 11, to: 11 });
    });

    it("is the slot that holds the layer with four layers per slot, the last one shorter", () => {
        const h = { layerBucket: 4, layerCount: 10, slots: 3 };
        expect(historyColumn(h, 0)).toEqual({ slot: 0, from: 0, to: 3 });
        expect(historyColumn(h, 6)).toEqual({ slot: 1, from: 4, to: 7 });
        expect(historyColumn(h, 9)).toEqual({ slot: 2, from: 8, to: 9 });
    });

    it("is null for a layer the model does not have", () => {
        const h = { layerBucket: 4, layerCount: 10, slots: 3 };
        expect(historyColumn(h, 10)).toBeNull();
        expect(historyColumn(h, -1)).toBeNull();
        expect(historyColumn(h, 1.5)).toBeNull();
        expect(historyColumn({ layerBucket: 1, layerCount: 0, slots: 3 }, 3)).toBeNull();
        expect(historyColumn({ layerBucket: 1, layerCount: 0, slots: 0 }, 0)).toBeNull();
    });
});

describe("a merged row's fault count", () => {
    /** `count` ticks; the first faults sample reports 3 hard faults (so its tick is not known), the others none. */
    const session = (count: number): ObservatoryEvent[] =>
        Array.from({ length: count }, (_, i) => [residency([1, 1, 1], 2 * i, 10 + 2 * i), faults([5, 0, 2], i === 0 ? 3 : 0, 2 * i + 1, 11 + 2 * i)]).flat();

    it("says 'not known' for the row that averages an unknown first sample with a known 0, at 241 samples", () => {
        const h = buildHistory(session(241), MODEL);
        const row = h.rows[0]!;
        expect(row.width).toBe(2);
        expect(row.marks).toEqual(["unknown", "unknown", "unknown"]);
        // The second sample of the pair is a known 0 in every layer; the first is unknown.
        expect(row.faults).toEqual([0, 0, 0]);
        expect(row.unknown).toEqual([1, 1, 1]);
        expect(cellFacts(row, 0)).toContain("hard faults not known");
        expect(selectedCell(h, row, 0).facts).toContain("hard faults not known");
        expect(hoverCell(h, row, 0).lines).toContain("hard faults not known");
        expect(faultsListText(h, row)).toBe("not known per layer");
        expect(cellFacts(h.rows[1]!, 0)).toContain("hard faults 0");
    });

    it("says 'at least N' for a row with faults and an unknown sample", () => {
        const events = [residency([1, 1, 1], 0, 10), faults([1, 0, 0], 4, 1, 11), residency([1, 1, 1], 2, 12), faults([4, 0, 0], 3, 3, 13), residency([1, 1, 1], 4, 14), faults([4, 0, 0], 0, 5, 15)];
        const h = buildHistory(events, MODEL);
        // The first sample's count is not known, the second took 3 in L0.
        const merged = mergeSamples(
            [0, 1].map((i) => ({ eventId: `e${i}`, faultsEventId: `f${i}`, ns: i, ordinal: i, shares: [1, 1, 1], faults: i === 0 ? [null, null, null] : [3, 0, 0], tickFaults: null })),
            3,
        );
        expect(h.rows[1]!.faults).toEqual([3, 0, 0]);
        expect(merged.marks).toEqual(["faults", "unknown", "unknown"]);
        expect(cellFacts(merged, 0)).toContain("hard faults at least 3");
        expect(cellFacts(merged, 1)).toContain("hard faults not known");
        expect(faultsListText(h, merged)).toBe("L0, others not known");
        // Only the listed layer has an unknown sample; every other layer is a known 0, so nothing is hedged.
        const listedOnly = mergeSamples(
            [0, 1].map((i) => ({ eventId: `g${i}`, faultsEventId: `k${i}`, ns: i, ordinal: i, shares: [1, 1, 1], faults: i === 0 ? [null, 0, 0] : [3, 0, 0], tickFaults: null })),
            3,
        );
        expect(listedOnly.marks).toEqual(["faults", "none", "none"]);
        expect(cellFacts(listedOnly, 0)).toContain("hard faults at least 3");
        expect(faultsListText(h, listedOnly)).toBe("L0");
    });
});

describe("parsing", () => {
    it("reads an event once: a second build over the same events parses nothing new", () => {
        const events = xrayFixtureEvents({ ticks: 60 }) as ObservatoryEvent[];
        const model = buildXray3dView(events).models[0]!;
        const before = historyParseCount();
        const first = buildHistory(events, model);
        const parsed = historyParseCount() - before;
        expect(parsed).toBe(120);
        const again = buildHistory(events, model);
        expect(historyParseCount() - before).toBe(parsed);
        // A prefix of the same events parses nothing new either (scrubbing back).
        buildHistory(events.slice(0, 200), model);
        expect(historyParseCount() - before).toBe(parsed);
        expect(again.rows).toEqual(first.rows);
    });
});
