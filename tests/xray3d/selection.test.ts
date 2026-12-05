/**
 * The selection of the 3D Memory tab across "One model" and "All models": one value (`Selection`: the row's own
 * id, the model whose row last carried the mark, whether it is of that model only, and then which mapping of which
 * file that model is) and the pure functions that resolve it against the models on screen. The truth table, the
 * sequences and the properties are the design's; the models here are hand-written (no recording).
 */
import { describe, expect, it } from "vitest";
import { xrayFixtureEvents } from "../../scripts/xray-fixture-events.mjs";
import type { ObservatoryEvent } from "../../src/protocol/events";
import { buildXray3dView } from "../../src/xray3d/model";
import {
    byName,
    mappingNameOf,
    mappingNameText,
    modelShortLabels,
    resolveSelection,
    selectionGoneText,
    selectionOf,
    settleSelection,
    shownRowId,
    type MappingName,
    type Selection,
    type SelectionModel,
    type SelectionOutcome,
    type Xray3dShow,
} from "../../src/xray3d/showAll";
import { mappedModel } from "./support";

/** What the model `key` is: mapping 1 of its own file, in its own X-ray instance. */
function nameOf(key: string): MappingName {
    return { file: `${key.toLowerCase()}.gguf`, mapping: 1, instance: `xr-${key.toLowerCase()}` };
}

function model(key: string, ids: readonly string[]): SelectionModel {
    return { key, of: nameOf(key), has: (id) => ids.includes(id) };
}

const A = model("A", ["x", "y"]);
const B = model("B", ["x", "z"]);
const C = model("C", ["w"]);
/** A model with y only. */
const D = model("D", ["y"]);
/** A model with no rows (mapped, nothing to draw yet). */
const E = model("E", []);

/** A selection of one model (pinned) knows which mapping it is of; a selection by name knows none. */
function sel(id: string, key: string, pinned: boolean): Selection {
    return { id, model: key, pinned, of: pinned ? nameOf(key) : null };
}

const row = (key: string, rowId: string): SelectionOutcome => ({ kind: "row", model: key, rowId, of: nameOf(key) });
/** Mapping 3 of model A's file in A's X-ray instance: the file mapped again. Another model, with the tensors of A. */
const A3: SelectionModel = { key: "A#3", of: { ...nameOf("A"), mapping: 3 }, has: (id) => ["x", "y"].includes(id) };
const NOT_IN_MODEL: SelectionOutcome = { kind: "not-in-model" };
const NOT_IN_MODELS: SelectionOutcome = { kind: "not-in-models" };

/** Resolve, then settle: what the panel does at every render and every click. */
function step(selection: Selection | null, mode: Xray3dShow, models: readonly SelectionModel[]): { outcome: SelectionOutcome; selection: Selection | null } {
    const outcome = resolveSelection(selection, mode, models);
    return { outcome, selection: settleSelection(selection, outcome, mode) };
}

describe("resolveSelection and settleSelection: the truth table", () => {
    const odd = model("a/b:1", ["1:a/x"]);
    // [number, mode, models in drawn order, selection, outcome, selection after settle ("same": unchanged)]
    const table: [number, Xray3dShow, SelectionModel[], Selection | null, SelectionOutcome, Selection | null | "same"][] = [
        [1, "one", [A], null, { kind: "none" }, "same"],
        [2, "one", [A], sel("x", "A", false), row("A", "x"), "same"],
        // Follows the name, as before the "Show" switch.
        [3, "one", [B], sel("x", "A", false), row("B", "x"), sel("x", "B", false)],
        // Route A, step 2: the model picked has no such tensor.
        [4, "one", [C], sel("x", "A", false), NOT_IN_MODEL, "same"],
        // Route A, step 3: all models; the model that has it, not the model that was shown last.
        [5, "all", [A, C], sel("x", "A", false), row("A", shownRowId("A", "x")), sel("x", "A", true)],
        // Route B, step 2: no model in view erases nothing.
        [6, "one", [], sel("x", "A", false), NOT_IN_MODEL, "same"],
        // Route B, step 3.
        [7, "all", [A, B], sel("x", "A", false), row("A", shownRowId("A", "x")), sel("x", "A", true)],
        // The model that last carried the mark beats the drawn order.
        [8, "all", [A, B], sel("x", "B", false), row("B", shownRowId("B", "x")), sel("x", "B", true)],
        // A key that is not shown: the first model in drawn order with a row of that name.
        [9, "all", [A, B], sel("x", "Z", false), row("A", shownRowId("A", "x")), sel("x", "A", true)],
        [10, "all", [B, A], sel("x", "Z", false), row("B", shownRowId("B", "x")), sel("x", "B", true)],
        [11, "all", [C, B], sel("x", "Z", false), row("B", shownRowId("B", "x")), sel("x", "B", true)],
        [12, "all", [C, D], sel("x", "Z", false), NOT_IN_MODELS, "same"],
        [13, "all", [A, B], sel("x", "B", true), row("B", shownRowId("B", "x")), "same"],
        // B is not shown; A's x is another tensor.
        [14, "all", [A, C], sel("x", "B", true), NOT_IN_MODELS, "same"],
        // B is shown without the row.
        [15, "all", [A, B], sel("y", "B", true), NOT_IN_MODELS, "same"],
        [16, "one", [B], sel("x", "B", true), row("B", "x"), "same"],
        // A selection of one model is not moved to a tensor of the same name in another model.
        [17, "one", [A], sel("x", "B", true), NOT_IN_MODEL, "same"],
        [18, "one", [], sel("x", "B", true), NOT_IN_MODEL, "same"],
        // A key left from another recording.
        [19, "one", [A], sel("x", "Z", false), row("A", "x"), sel("x", "A", false)],
        [20, "one", [E], sel("x", "A", false), NOT_IN_MODEL, "same"],
        // A key and an id that contain the separators of a row id.
        [21, "all", [odd], sel("1:a/x", "a/b:1", true), row("a/b:1", shownRowId("a/b:1", "1:a/x")), "same"],
        // A selection of one model does not follow a re-map: its key is no longer shown, and the file mapped again
        // (another model, which may have the same name on screen) has a tensor of that name.
        [22, "all", [C, A3], sel("x", "A", true), NOT_IN_MODELS, "same"],
        [23, "one", [A3], sel("x", "A", true), NOT_IN_MODEL, "same"],
        // Its model is shown, without that row (no table yet, or one that lost the tensor).
        [24, "all", [model("A", []), B], sel("x", "A", true), NOT_IN_MODELS, "same"],
        [25, "one", [model("A", ["y"])], sel("x", "A", true), NOT_IN_MODEL, "same"],
    ];

    it.each(table)("row %i", (_n, mode, models, selection, outcome, after) => {
        const got = step(selection, mode, models);
        expect(got.outcome).toEqual(outcome);
        expect(got.selection).toEqual(after === "same" ? selection : after);
        if (after === "same") {
            // Unchanged means the same object: the panel writes nothing.
            expect(got.selection).toBe(selection);
        }
    });

    it("has the 21 rows of the design and the 4 of a selection whose mapping is away or lacks the row", () => {
        expect(table.map((r) => r[0])).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
    });

    it("rows 22 to 25: one sentence, which names the mapping and is true in each of them", () => {
        for (const [n, , , selection, outcome] of table.filter((r) => r[0] >= 22)) {
            expect(outcome.kind === "not-in-model" || outcome.kind === "not-in-models", `row ${n}`).toBe(true);
            const kind = outcome.kind === "not-in-models" ? "not-in-models" : "not-in-model";
            expect(selectionGoneText({ name: "x", what: "tensor" }, kind, selection!.of), `row ${n}`).toBe("The selected tensor (x) of mapping 1 of a.gguf (X-ray xr-a) is not shown at the replay cursor.");
        }
    });

    it("a re-map of a file that keeps its name: the new mapping is named on screen as the first was, and the sentence uses neither name", () => {
        // Hand-written: the same file in one X-ray instance, as mapping 1 and, after a re-map, as mapping 3.
        const first = mappedModel("xr-a", 1, 2);
        const again = mappedModel("xr-a", 3, 2);
        const before = modelShortLabels([first]).get(first.key)!;
        const after = modelShortLabels([again]).get(again.key)!;
        expect(after).toBe(before);
        const id = first.tensors[0]!.name;
        const pinned: Selection = { id, model: first.key, pinned: true, of: mappingNameOf(first) };
        const shown: SelectionModel[] = [{ key: again.key, of: mappingNameOf(again), has: (name) => again.tensors.some((t) => t.name === name) }];
        expect(shown[0]!.has(id)).toBe(true);
        for (const mode of ["one", "all"] as const) {
            const got = step(pinned, mode, shown);
            expect(got.outcome).toEqual(mode === "all" ? NOT_IN_MODELS : NOT_IN_MODEL);
            expect(got.selection).toBe(pinned);
        }
        expect(mappingNameText(pinned.of!)).toBe(`mapping 1 of ${first.modelFile} (X-ray xr-a)`);
        expect(mappingNameText(pinned.of!)).not.toBe(after);
        expect(mappingNameText(mappingNameOf(again))).not.toBe(mappingNameText(pinned.of!));
        expect(selectionGoneText({ name: id, what: "tensor" }, "not-in-models", pinned.of)).toBe(`The selected tensor (${id}) of mapping 1 of ${first.modelFile} (X-ray xr-a) is not shown at the replay cursor.`);
    });
});

describe("selectionOf and byName: what a click and a pick of a model make", () => {
    it("a click in One model is by name, with the model shown as where it was seen", () => {
        expect(selectionOf({ id: "x" }, "A", [A])).toEqual(sel("x", "A", false));
        // No model shown: there is no row to click.
        expect(selectionOf({ id: "x" }, null, [])).toBeNull();
    });

    it("a click in All models is of that row's model, by the row's own id, and takes which mapping it is of from that model", () => {
        expect(selectionOf({ id: shownRowId("B", "x"), model: { key: "B", label: "b.gguf", slot: 1 } }, null, [A, B])).toEqual({ id: "x", model: "B", pinned: true, of: nameOf("B") });
        const odd = model("a/b:1", ["1:a/x"]);
        expect(selectionOf({ id: shownRowId("a/b:1", "1:a/x"), model: { key: "a/b:1", label: "odd", slot: 0 } }, null, [odd])).toEqual(sel("1:a/x", "a/b:1", true));
        // A row of a model that is not among the models shown is no row on screen: nothing is selected.
        expect(selectionOf({ id: shownRowId("B", "x"), model: { key: "B", label: "b.gguf", slot: 1 } }, null, [A])).toBeNull();
    });

    it("a selection becomes of one model with that model's mapping: by a click there, or when all models first show it", () => {
        const shown = step(sel("x", "Z", false), "all", [B, A]).selection;
        expect(shown).toEqual({ id: "x", model: "B", pinned: true, of: nameOf("B") });
        // It keeps it while its row is away, and while it is shown again.
        expect(step(shown, "all", [A, C]).selection).toBe(shown);
        expect(step(shown, "one", [A]).selection).toBe(shown);
        expect(step(shown, "all", [A, B]).selection).toBe(shown);
    });

    it("byName unpins, drops the mapping and keeps the id and the model; a selection that is by name already is the same object", () => {
        expect(byName(sel("x", "B", true))).toEqual({ id: "x", model: "B", pinned: false, of: null });
        const free = sel("x", "B", false);
        expect(byName(free)).toBe(free);
        expect(byName(null)).toBeNull();
    });
});

describe("sequences", () => {
    it("route A: selected in One model, the picker goes to a model without the row, then All models", () => {
        let s = selectionOf({ id: "x" }, "A", [A]);
        s = step(s, "one", [A]).selection;
        s = byName(s);
        const picked = step(s, "one", [C]);
        expect(picked.outcome).toEqual(NOT_IN_MODEL);
        const all = step(picked.selection, "all", [A, C]);
        expect(all.outcome).toEqual(row("A", shownRowId("A", "x")));
        expect(all.selection).toEqual(sel("x", "A", true));
    });

    it("route B: selected in One model, a cursor with no model, then All models", () => {
        let s = selectionOf({ id: "x" }, "A", [A]);
        s = step(s, "one", [A]).selection;
        const none = step(s, "one", []);
        expect(none.outcome).toEqual(NOT_IN_MODEL);
        expect(none.selection).toBe(s);
        expect(step(none.selection, "all", [A, B]).outcome).toEqual(row("A", shownRowId("A", "x")));
    });

    it("a selection of model B: One model on A does not show it; the user's pick of A makes it by name; All models then shows it on A", () => {
        let s = selectionOf({ id: shownRowId("B", "x"), model: { key: "B", label: "b", slot: 1 } }, null, [A, B]);
        s = step(s, "all", [A, B]).selection;
        const fallback = step(s, "one", [A]);
        expect(fallback.outcome).toEqual(NOT_IN_MODEL);
        const picked = step(byName(fallback.selection), "one", [A]);
        expect(picked.outcome).toEqual(row("A", "x"));
        const all = step(picked.selection, "all", [A, B]);
        expect(all.outcome).toEqual(row("A", shownRowId("A", "x")));
        expect(all.selection).toEqual(sel("x", "A", true));
    });

    it("another recording: a selection of model B is by name again and is shown on the new recording's model", () => {
        let s = selectionOf({ id: shownRowId("B", "x"), model: { key: "B", label: "b", slot: 1 } }, null, [A, B]);
        s = step(s, "all", [A, B]).selection;
        const next = step(byName(s), "one", [model("A2", ["x"])]);
        expect(next.outcome).toEqual(row("A2", "x"));
        expect(next.selection).toEqual(sel("x", "A2", false));
    });
});

describe("properties, over every list of up to three models with every set of rows", () => {
    const ids = ["x", "y"];
    const keys = ["A", "B", "C"];
    const subsets: string[][] = [[], ["x"], ["y"], ["x", "y"]];
    /** Every ordered list of 0 to 3 different keys, each with every subset of the ids as its rows. */
    function lists(): { key: string; rows: string[] }[][] {
        let out: { key: string; rows: string[] }[][] = [[]];
        let grow = out;
        for (let length = 1; length <= 3; length += 1) {
            grow = grow.flatMap((list) => keys.filter((k) => !list.some((m) => m.key === k)).flatMap((key) => subsets.map((rows) => [...list, { key, rows }])));
            out = [...out, ...grow];
        }
        return out;
    }
    const cases = lists().flatMap((list) =>
        (["one", "all"] as const).flatMap((mode) => ids.flatMap((id) => [...keys, "Z"].flatMap((key) => [false, true].map((pinned) => ({ list, mode, selection: sel(id, key, pinned) }))))),
    );
    const has = (list: { key: string; rows: string[] }[], key: string, id: string): boolean => list.some((m) => m.key === key && m.rows.includes(id));

    it("covers every case", () => {
        // 1 + 3*4 + 6*16 + 6*64 lists, two modes, two ids, four keys, pinned or not.
        expect(lists()).toHaveLength(493);
        expect(cases).toHaveLength(493 * 2 * 2 * 4 * 2);
    });

    it("P1 to P8", () => {
        for (const { list, mode, selection } of cases) {
            const models = list.map((m) => model(m.key, m.rows));
            const { outcome, selection: settled } = step(selection, mode, models);
            const what = JSON.stringify({ list, mode, selection });
            const gone = outcome.kind === "not-in-model" || outcome.kind === "not-in-models";
            if (gone && !selection.pinned) {
                // P1: by name, the sentence means no model on screen has a row of that id.
                expect(list.some((m) => m.rows.includes(selection.id)), `P1 ${what}`).toBe(false);
            }
            if (gone && selection.pinned) {
                // P2: of one model, it means that model's row is not on screen.
                expect(has(list, selection.model, selection.id), `P2 ${what}`).toBe(false);
            }
            if (outcome.kind === "row") {
                // P3: a row is of a model on screen that has the id, under the id the mode gives its rows.
                expect(has(list, outcome.model, selection.id), `P3 ${what}`).toBe(true);
                expect(outcome.rowId, `P3 ${what}`).toBe(mode === "all" ? shownRowId(outcome.model, selection.id) : selection.id);
            }
            // P4: each sentence in its own mode only.
            expect(outcome.kind === "not-in-model" && mode !== "one", `P4 ${what}`).toBe(false);
            expect(outcome.kind === "not-in-models" && mode !== "all", `P4 ${what}`).toBe(false);
            expect(outcome.kind, `P4 ${what}`).not.toBe("none");
            // P5: resolving the settled selection gives the same outcome, and settling again changes nothing.
            const again = step(settled, mode, models);
            expect(again.outcome, `P5 ${what}`).toEqual(outcome);
            expect(again.selection, `P5 ${what}`).toBe(settled);
            if (!selection.pinned && mode === "one" && list.length <= 1) {
                // P6: the rule before the "Show" switch: marked exactly when the model shown has a row of that id.
                expect(outcome.kind === "row", `P6 ${what}`).toBe(list.some((m) => m.rows.includes(selection.id)));
            }
            if (mode === "one") {
                // P7: "One model" never makes a selection one model's own.
                expect(settled?.pinned, `P7 ${what}`).toBe(selection.pinned);
            }
            // P8: a selection knows which mapping it is of exactly while it is of one model, and it is that model's.
            expect(settled?.of !== null, `P8 ${what}`).toBe(settled?.pinned);
            if (settled?.pinned) {
                expect(settled.of, `P8 ${what}`).toEqual(nameOf(settled.model));
            }
            // The id never changes, and a model is only ever taken from a row that was found.
            expect(settled?.id, what).toBe(selection.id);
            expect(settled?.model, what).toBe(outcome.kind === "row" ? outcome.model : selection.model);
        }
    });
});

describe("selectionGoneText: what the readout says while the selection is not shown", () => {
    const tensor = { name: "blk.0.attn_q.weight", what: "tensor" as const };

    it("by name: the sentence of the one-model view, and its plural while all models are shown", () => {
        expect(selectionGoneText(tensor, "not-in-model", null)).toBe("The selected tensor (blk.0.attn_q.weight) is not in the model shown at the replay cursor.");
        expect(selectionGoneText(tensor, "not-in-models", null)).toBe("The selected tensor (blk.0.attn_q.weight) is not in the models shown at the replay cursor.");
        expect(selectionGoneText({ name: "layer 3", what: "layer cell" }, "not-in-model", null)).toBe("The selected layer cell (layer 3) is not in the model shown at the replay cursor.");
        expect(selectionGoneText(null, "not-in-model", null)).toBe("The selected block is not in the model shown at the replay cursor.");
    });

    it("of one model: the sentence says which mapping of which file in which X-ray instance, the same in One model and All models", () => {
        const of: MappingName = { file: "m.gguf", mapping: 1, instance: "xr-b" };
        const said = "The selected tensor (blk.0.attn_q.weight) of mapping 1 of m.gguf (X-ray xr-b) is not shown at the replay cursor.";
        expect(selectionGoneText(tensor, "not-in-models", of)).toBe(said);
        expect(selectionGoneText(tensor, "not-in-model", of)).toBe(said);
        expect(selectionGoneText({ name: "layer 3", what: "layer cell" }, "not-in-models", of)).toBe("The selected layer cell (layer 3) of mapping 1 of m.gguf (X-ray xr-b) is not shown at the replay cursor.");
        expect(selectionGoneText(null, "not-in-models", of)).toBe("The selected block of mapping 1 of m.gguf (X-ray xr-b) is not shown at the replay cursor.");
    });

    it("the mapping number is left out where the events carry none, and nothing is put in its place", () => {
        expect(mappingNameText({ file: "m.gguf", mapping: 2, instance: "xr-b" })).toBe("mapping 2 of m.gguf (X-ray xr-b)");
        // X-ray 0.1.0 and older recordings carry no mapping number.
        expect(mappingNameText({ file: "m.gguf", mapping: null, instance: "xr-b" })).toBe("m.gguf (X-ray xr-b)");
        expect(selectionGoneText(tensor, "not-in-model", { file: "m.gguf", mapping: null, instance: "xr-b" })).toBe("The selected tensor (blk.0.attn_q.weight) of m.gguf (X-ray xr-b) is not shown at the replay cursor.");
    });

    it("SYNTHETIC: a producer without an instance id: the sentence has the producer's name and node, which stand for the instance", () => {
        const events = (xrayFixtureEvents() as ObservatoryEvent[]).map((e): ObservatoryEvent => ({ ...e, producer: { ...e.producer, instance_id: null } }));
        const producer = events[0]!.producer;
        const model = buildXray3dView(events).models[0]!;
        // The read model never has an empty instance: there is always something to say in the brackets.
        expect(model.instance).toBe(`${producer.name}@${producer.node_id}`);
        expect(model.mapping).toBe(1);
        expect(mappingNameText(mappingNameOf(model))).toBe(`mapping 1 of ${model.modelFile} (X-ray ${producer.name}@${producer.node_id})`);
        expect(selectionGoneText(tensor, "not-in-models", mappingNameOf(model))).toBe(
            `The selected tensor (blk.0.attn_q.weight) of mapping 1 of ${model.modelFile} (X-ray ${producer.name}@${producer.node_id}) is not shown at the replay cursor.`,
        );
    });
});
