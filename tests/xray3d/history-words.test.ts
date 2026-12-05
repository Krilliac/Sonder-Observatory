import { describe, expect, it } from "vitest";
import { xrayFixtureEvents } from "../../scripts/xray-fixture-events.mjs";
import type { ObservatoryEvent } from "../../src/protocol/events";
import { buildHistory, mergeSamples, type HistoryRow, type HistorySample, type ModelHistory } from "../../src/xray3d/history";
import { layoutHistory } from "../../src/xray3d/historyLayout";
import * as words from "../../src/xray3d/historyWords";
import { buildXray3dView } from "../../src/xray3d/model";

// SYNTHETIC: the synthetic X-ray session of scripts/xray-fixture-events.mjs, and a hand-made bucket of four.
interface State {
    name: string;
    h: ModelHistory;
    keys: string[];
}

function state(name: string, ticks: number, options: Record<string, unknown> = {}, edit?: (events: ObservatoryEvent[]) => ObservatoryEvent[]): State {
    const events = edit ? edit(xrayFixtureEvents({ ticks, ...options }) as ObservatoryEvent[]) : (xrayFixtureEvents({ ticks, ...options }) as ObservatoryEvent[]);
    const model = buildXray3dView(events).models[0]!;
    return { name, h: buildHistory(events, model), keys: [model.key, model.instance, "layer-slot:"] };
}

const bucketed = (events: ObservatoryEvent[]): ObservatoryEvent[] =>
    events.map((e) => {
        const a = e.attributes as Record<string, unknown>;
        if (e.event_type === "xray.residency.sample") {
            return { ...e, attributes: { ...a, layer_bucket: 4, layer_count: 12, layers: (a.layers as number[]).slice(0, 3) } } as ObservatoryEvent;
        }
        if (e.event_type === "xray.faults.sample") {
            return { ...e, attributes: { ...a, layer_bucket: 4, layers_total: (a.layers_total as number[]).slice(0, 3) } } as ObservatoryEvent;
        }
        return e;
    });

const STATES: State[] = [
    state("40 ticks", 40),
    state("300 ticks", 300),
    state("untraced", 25, { hardFaultTracing: false }),
    state("bucket of four", 30, {}, bucketed),
    state("one sample", 1),
    state("with a sample left out", 12, {}, (events) => {
        const i = events.findIndex((e) => e.event_type === "xray.residency.sample");
        return events.map((e, n) => (n === i ? ({ ...e, attributes: { ...e.attributes, layers: [] } } as ObservatoryEvent) : e));
    }),
];

/** Merged rows with a sample whose hard-fault count is not known: the hedged sentences go through the same rules. */
function hedgedRows(h: ModelHistory): HistoryRow[] {
    const slots = h.slots;
    const sample = (ordinal: number, faults: (number | null)[] | null): HistorySample => ({ eventId: `e${ordinal}`, faultsEventId: `f${ordinal}`, ns: ordinal * 10, ordinal, shares: new Array<number | null>(slots).fill(0.5), faults, tickFaults: null });
    const unknown = new Array<number | null>(slots).fill(null);
    const some = (n: number): (number | null)[] => Array.from({ length: slots }, (_, i) => (i === 0 ? n : 0));
    const first = [mergeSamples([sample(0, unknown), sample(1, new Array<number | null>(slots).fill(0))], slots)];
    return slots === 0 ? [] : [...first, mergeSamples([sample(0, unknown), sample(1, some(3))], slots), mergeSamples([sample(0, some(2)), sample(1, some(3))], slots)];
}

/** Every sentence a state says, as "where: text". */
function sentences(s: State): { where: string; text: string }[] {
    const { h } = s;
    const out: { where: string; text: string }[] = [];
    const add = (where: string, text: string): void => void out.push({ where, text });
    for (const scene of [true, false]) {
        for (const item of words.historyLegend(h, scene, "Double frame: the layer in focus, shared with 3D Inference")) add(`legend ${scene}`, item.text);
    }
    add("summary", words.historySummary(h, "synthetic-xray-12l.gguf", ""));
    add("summary mapping", words.historySummary(h, "synthetic-xray-12l.gguf", " · mapping 2"));
    add("canvas", words.canvasLabel("synthetic-xray-12l.gguf", ""));
    add("caption", words.tableCaption("synthetic-xray-12l.gguf", ""));
    add("count", words.tableCount(h));
    add("empty", words.tableEmpty("synthetic-xray-12l.gguf"));
    for (const label of layoutHistory(h).labels) add("scene label", label.text);
    for (const label of layoutHistory(h).labels) if (label.short) add("scene label short", label.short);
    for (const row of [...h.rows, ...(h.traced ? hedgedRows(h) : [])]) {
        add("when", words.whenText(h, row));
        add("samples", words.samplesText(row));
        add("mean", words.meanText(row));
        add("lowest", words.lowestText(h, row));
        add("faults", words.faultsListText(h, row));
        add("sample", `${words.selectedSample(h, row).head} ${words.selectedSample(h, row).facts.join(" ")}`);
        add("all layers", words.allLayersText(h, row));
        row.shares.forEach((_, slot) => {
            const c = words.selectedCell(h, row, slot);
            add("cell", `${c.head} ${c.facts.join(" ")}`);
            const hover = words.hoverCell(h, row, slot);
            add("hover", `${hover.name} ${hover.lines.join(" ")}`);
        });
    }
    return out;
}

describe("the words of the History view", () => {
    it.each(STATES.map((s) => [s.name, s] as const))("no sentence of %s names a model, an id or a value that is not there", (_name, s) => {
        const said = sentences(s);
        expect(said.length).toBeGreaterThan(5);
        for (const t of said) {
            expect(t.text, `${t.where}: ${t.text}`).not.toMatch(/\bnull\b|undefined|NaN|Infinity|layer-slot:|\bxr-|#\d/);
            for (const key of s.keys) expect(t.text, `${t.where}: ${t.text}`).not.toContain(key);
            expect(t.text.trim(), t.where).toBe(t.text);
        }
    });

    it("says what a value that is not reported is, in words", () => {
        const s = state("40 ticks", 40);
        const row = { ...s.h.rows[5]!, shares: [null, null, null, null, null, null, null, null, null, null, null, null], marks: s.h.rows[5]!.marks.map(() => "unknown" as const), faults: s.h.rows[5]!.faults.map(() => null) };
        expect(words.meanText(row)).toBe("not reported");
        expect(words.lowestText(s.h, row)).toBe("not reported");
        expect(words.faultsListText(s.h, row)).toBe("not known per layer");
        expect(words.cellFaultsText("unknown", null)).toBe("hard faults not known");
        expect(words.cellFaultsText("untraced", null)).toBe("hard faults not traced");
        expect(words.cellFaultsText("faults", 4)).toBe("hard faults 4");
    });

    it("words the table as the plan does", () => {
        const s = state("300 ticks", 300);
        const front = s.h.rows[s.h.rows.length - 1]!;
        expect(words.whenText(s.h, front)).toBe("newest");
        expect(words.whenText(s.h, s.h.rows[0]!)).toMatch(/ earlier$/);
        expect(words.samplesText(s.h.rows[0]!)).toBe("2, averaged");
        expect(words.samplesText(front)).toBe("1");
        expect(words.tableCount(s.h)).toBe("240 rows · 300 samples");
        expect(words.historyLegend(s.h, true, "").map((t) => t.text)).toContain("Rows further back average 2 samples each, to keep at most 240 rows");
        expect(words.historySummary(s.h, "f.gguf", "")).toMatch(/^History of f\.gguf: 240 rows from 300 samples over /);
    });

    it("lists the layers that faulted, two and then 'and k more'", () => {
        const s = state("40 ticks", 40);
        const row = { ...s.h.rows[0]!, marks: s.h.rows[0]!.marks.map((_, i) => (i === 3 || i === 7 || i === 9 || i === 11 ? ("faults" as const) : ("none" as const))) };
        expect(words.faultsListText(s.h, row)).toBe("L3, L7 and 2 more");
        expect(words.faultsListText(s.h, { ...row, marks: row.marks.map((m, i) => (i === 3 || i === 7 ? m : "none")) })).toBe("L3, L7");
        expect(words.faultsListText(s.h, { ...row, marks: row.marks.map(() => "none" as const) })).toBe("none in the layers");
        expect(words.faultsListText({ ...s.h, traced: false }, row)).toBe("not traced");
    });

    it("names a bucket's layers as a range and says the bucket in the legend", () => {
        const s = STATES.find((x) => x.name === "bucket of four")!;
        expect(words.layerName(s.h, 1)).toBe("L4-7");
        expect(words.historyLegend(s.h, true, "").map((t) => t.text)).toContain("Left to right: one column per layer cell (4 layers each), in order");
    });
});

describe("a merged row says what its fault counts know", () => {
    const sample = (ordinal: number, faults: (number | null)[] | null): HistorySample => ({ eventId: `e${ordinal}`, faultsEventId: `f${ordinal}`, ns: ordinal * 10, ordinal, shares: [0.5, 0.5], faults, tickFaults: null });
    const h = { layerBucket: 1, layerCount: 2, traced: true, rows: [] as ModelHistory["rows"] };

    it("reads 'at least N' for a row of faults and an unknown sample", () => {
        const row = mergeSamples([sample(0, [3, 0]), sample(1, [null, null]), sample(2, [2, 0])], 2);
        expect(row.marks).toEqual(["faults", "unknown"]);
        expect(row.faults).toEqual([5, 0]);
        expect(row.unknown).toEqual([1, 1]);
        expect(words.cellFacts(row, 0)).toContain("hard faults at least 5");
        expect(words.cellFacts(row, 1)).toContain("hard faults not known");
        expect(words.faultsListText(h, row)).toBe("L0, others not known");
        // Nothing unknown: the count is exact.
        const exact = mergeSamples([sample(0, [3, 0]), sample(1, [2, 0])], 2);
        expect(words.cellFacts(exact, 0)).toContain("hard faults 5");
        expect(words.faultsListText(h, exact)).toBe("L0");
    });

    it("words the three unknown cases and a bucket change and the newest sample in the legend, short", () => {
        expect(words.UNKNOWN_LEGEND).toMatch(/oldest sample/);
        expect(words.UNKNOWN_LEGEND).toMatch(/missing samples/);
        expect(words.UNKNOWN_LEGEND).toMatch(/bucket/);
        expect(words.UNKNOWN_LEGEND).toMatch(/falling total/);
        expect(words.UNKNOWN_LEGEND).toMatch(/newest/);
        expect(words.UNKNOWN_LEGEND.length).toBeLessThan(180);
    });
});

describe("the front row is the newest sample", () => {
    it("shows a newest sample whose L0 is 0 as 0% in the front cell, the hover and the selection, at 480 samples", () => {
        const events = xrayFixtureEvents({ ticks: 480 }) as ObservatoryEvent[];
        const last = events.map((e) => e.event_type).lastIndexOf("xray.residency.sample");
        const edited = events.map((e, i) => (i === last ? ({ ...e, attributes: { ...e.attributes, layers: [0, ...(e.attributes.layers as number[]).slice(1)] } } as ObservatoryEvent) : e));
        const model = buildXray3dView(edited).models[0]!;
        const h = buildHistory(edited, model);
        const front = h.rows[h.rows.length - 1]!;
        expect(front.width).toBe(1);
        expect(front.shares[0]).toBe(0);
        expect(front.eventIds).toEqual([edited[last]!.event_id]);
        const layout = layoutHistory(h);
        const cell = layout.cells.find((c) => c.row === h.rows.length - 1 && c.slot === 0);
        expect(cell, "a cell for L0 of the front row").toBeDefined();
        expect(words.cellFacts(front, 0)[0]).toBe("resident 0%");
        expect(words.hoverCell(h, front, 0)).toMatchObject({ name: "L0 · newest" });
        expect(words.hoverCell(h, front, 0).lines[0]).toBe("resident 0%");
        expect(words.selectedCell(h, front, 0).facts[0]).toBe("resident 0%");
    });
});
