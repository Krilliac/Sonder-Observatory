/**
 * "Show: All models", the cases the first review found: names that swap on an
 * unchanged layout, GPU columns per process (node and pid) and not per X-ray
 * instance, a table of tensors and layer cells in Last change, a recording
 * that never had a second model, the Resident tones of a model the mode has no
 * data for, names that would read the same, and row ids that cannot collide.
 * The recordings are SYNTHETIC (scripts/xray-fixture-events.mjs and the
 * hand-written models of support.ts).
 */
import { describe, expect, it } from "vitest";
import { xrayFixtureEvents } from "../../scripts/xray-fixture-events.mjs";
import type { ObservatoryEvent } from "../../src/protocol/events";
import { layoutModels, type MemoryLayout } from "../../src/xray3d/layout";
import { buildXray3dView, type Xray3dModel } from "../../src/xray3d/model";
import {
    canvasNoteText,
    CHANGE_NOT_REPORTED,
    CHANGE_NOT_REPORTED_TITLE,
    changeReported,
    changeText,
    COLOUR_LEDE,
    labelsStamp,
    naturalCompare,
    sortRows,
    summaryText,
    type ProjectedLabel,
} from "../../src/xray3d/readout";
import {
    gpuLegendText,
    gpuListTitle,
    gpuOwners,
    gpuOwnerText,
    modelParts,
    modelsListed,
    modelShortLabels,
    modelsInView,
    namesList,
    resolveShow,
    shownCountText,
    shownEmptyText,
    shownFactsText,
    shownGpu,
    shownLede,
    shownNotices,
    shownResidentTones,
    shownRowId,
    shownRowParts,
    shownSummary,
    shownTableOf,
    showModels,
} from "../../src/xray3d/showAll";
import { layersModel, mappedModel, tensor, tensorModel, withPid } from "./support";

const NO_GPU = new Map<string, never[]>();

/** Where a label would be on a screen that looks straight down: enough to tell whether an anchor moved. */
function project(layout: MemoryLayout): ProjectedLabel[] {
    return layout.labels.map((l) => ({ id: l.id, text: l.text, kind: l.kind, x: l.x * 10, y: l.z * 10 - l.y, visible: true }));
}

describe("labelsStamp: the labels on the page follow their text, not only their slot", () => {
    it("two models leave and enter in one step with the same shapes: the layout is unchanged, the names are not", () => {
        // Three mappings of one file, all of one shape. Mapping 1 is unmapped and mapping 3 mapped in one scrub step.
        const [one, two, three] = [1, 2, 3].map((n) => mappedModel("xr-a", n, 6));
        const before = [one!, two!];
        const after = [two!, three!];
        const listed = [one!, two!, three!];
        const names = modelShortLabels(listed);
        const parts = (models: readonly Xray3dModel[]) => models.map((model) => ({ model, label: names.get(model.key)!, process: model.instance }));
        const first = project(layoutModels(parts(before), NO_GPU));
        const second = project(layoutModels(parts(after), NO_GPU));
        // Same ids at the same places: the slots are numbered, not named.
        expect(second.map((l) => [l.id, l.x, l.y])).toEqual(first.map((l) => [l.id, l.x, l.y]));
        expect(first.filter((l) => l.kind === "model").map((l) => l.text)).toEqual(["m.gguf · mapping 1", "m.gguf · mapping 2"]);
        expect(second.filter((l) => l.kind === "model").map((l) => l.text)).toEqual(["m.gguf · mapping 2", "m.gguf · mapping 3"]);
        // So the stamp has to carry the text, or the page keeps "mapping 1" over the blocks of mapping 2.
        expect(labelsStamp(second)).not.toBe(labelsStamp(first));
        expect(labelsStamp(project(layoutModels(parts(before), NO_GPU)))).toBe(labelsStamp(first));
    });
});

const FIRST = { ticks: 6 };
const SECOND = { instanceId: "xr-0000000000b2", layers: 6, ticks: 6 };

function merged(...lists: (readonly ObservatoryEvent[])[]): ObservatoryEvent[] {
    return lists.flat().sort((a, b) => a.mono_ns - b.mono_ns);
}

/** What the panel derives for the GPU columns of all models in view at the end of `events`. */
function columnsOf(events: readonly ObservatoryEvent[]) {
    const view = buildXray3dView(events);
    const shown = showModels(modelsInView(view.models), modelShortLabels(view.models), "resident").shown;
    const owners = gpuOwners(shown, view.processOf);
    const layout = layoutModels(modelParts(shown, view.processOf), new Map(owners.map((o) => [o.key, o.gpu])));
    return { view, shown, owners, layout, columns: shownGpu(layout.gpu, owners) };
}

describe("GPU columns: one set per process (node and pid), per X-ray instance only when the pid is not reported", () => {
    const first = xrayFixtureEvents(FIRST) as ObservatoryEvent[];
    const second = xrayFixtureEvents(SECOND) as ObservatoryEvent[];

    it("SYNTHETIC: two X-ray instances watching two pids are two processes with a set of columns each", () => {
        const at = columnsOf(merged(first, second));
        expect(at.shown).toHaveLength(2);
        expect(at.view.processes.map((p) => p.instances)).toEqual(expect.arrayContaining([["xr-5f3a9c1d2e44"], ["xr-0000000000b2"]]));
        expect(new Set(at.view.processes.map((p) => p.pid)).size).toBe(2);
        expect(at.view.processes.every((p) => p.pid !== null && p.key === `pid:synthetic-host|${p.pid}`)).toBe(true);
        expect(at.layout.gpu).toHaveLength(2);
        expect(at.columns.map((c) => c.owner.models)).toEqual(at.shown.map((s) => [s.label]));
        expect(gpuListTitle(at.owners)).toBe("GPU memory per process");
        expect(gpuOwnerText(at.owners[0]!)).toBe(`process of ${at.shown[0]!.label}`);
        expect(gpuLegendText(at.owners)).toBe("Column beside a model: the VRAM of its process (fill) against the adapter's dedicated memory (outline); the models of one process share one set of columns");
    });

    it("SYNTHETIC: two X-ray instances attached to one pid on one node are one process: one set of columns, named for both models", () => {
        const at = columnsOf(merged(first, withPid(second, 4242)));
        expect(at.shown).toHaveLength(2);
        expect(at.view.processes).toHaveLength(1);
        expect(at.view.processes[0]).toMatchObject({ key: "pid:synthetic-host|4242", pid: 4242 });
        expect(at.view.processes[0]!.instances.slice().sort()).toEqual(["xr-0000000000b2", "xr-5f3a9c1d2e44"]);
        // One adapter of one process: one column, not one per instance that reports it.
        expect(at.view.processes[0]!.gpu).toHaveLength(1);
        expect(at.layout.gpu).toHaveLength(1);
        expect(at.owners).toHaveLength(1);
        expect(at.columns).toHaveLength(1);
        expect(at.columns[0]!.owner.models).toEqual(at.shown.map((s) => s.label));
        expect(gpuOwnerText(at.owners[0]!)).toBe(`process of ${at.shown.map((s) => s.label).join(" and ")}`);
        // The column stands beside both models: in the middle of their span on z.
        const z = at.layout.models.map((m) => m.bounds!);
        expect(at.layout.gpu[0]!.z).toBeCloseTo((Math.min(...z.map((b) => b.min[2])) + Math.max(...z.map((b) => b.max[2]))) / 2, 9);
    });

    it("SYNTHETIC: the same pid on another node is another process", () => {
        const elsewhere = withPid(second, 4242).map((e): ObservatoryEvent => ({ ...e, producer: { ...e.producer, node_id: "synthetic-host-2" } }));
        const at = columnsOf(merged(first, elsewhere));
        expect(at.view.processes.map((p) => p.key).sort()).toEqual(["pid:synthetic-host-2|4242", "pid:synthetic-host|4242"]);
        expect(at.layout.gpu).toHaveLength(2);
    });

    it("SYNTHETIC: no pid reported: grouped by X-ray instance, and the title, the entries and the legend say so", () => {
        const at = columnsOf(merged(withPid(first, null), withPid(second, null)));
        expect(at.view.processes.map((p) => [p.key, p.pid])).toEqual(expect.arrayContaining([["instance:xr-5f3a9c1d2e44", null], ["instance:xr-0000000000b2", null]]));
        expect(at.layout.gpu).toHaveLength(2);
        // "Not in view", not "not reported": only the events at the cursor are read, and a later one may carry the pid.
        expect(gpuListTitle(at.owners)).toBe("GPU memory per X-ray instance (process id not in view)");
        expect(gpuOwnerText(at.owners[0]!)).toBe(`X-ray instance of ${at.shown[0]!.label} (process id not in view)`);
        expect(gpuLegendText(at.owners)).toBe(
            "Column beside a model: the VRAM its X-ray instance reports (fill) against the adapter's dedicated memory (outline); one set of columns per X-ray instance (process id not in view)",
        );
    });

    it("SYNTHETIC: one instance reports its pid and one does not: each is worded as what it is", () => {
        const at = columnsOf(merged(first, withPid(second, null)));
        expect(at.owners.map((o) => o.pid).sort()).toEqual([4242, null]);
        expect(gpuListTitle(at.owners)).toBe("GPU memory per process, or per X-ray instance where the process id is not in view");
        expect(at.owners.map(gpuOwnerText).sort()).toEqual(at.owners.map((o) => (o.pid === null ? `X-ray instance of ${o.models[0]!} (process id not in view)` : `process of ${o.models[0]!}`)).sort());
        expect(gpuLegendText(at.owners)).toContain("one set of columns per process, or per X-ray instance where the process id is not in view");
    });

    it("a model whose instance has no process event in view is grouped by its instance", () => {
        const lone = mappedModel("xr-z", 1, 4);
        const shown = showModels([lone], modelShortLabels([lone]), "resident").shown;
        expect(gpuOwners(shown, new Map())).toEqual([{ key: "instance:xr-z", pid: null, gpu: [], models: ["m.gguf"] }]);
        expect(modelParts(shown, new Map()).map((p) => p.process)).toEqual(["instance:xr-z"]);
    });
});

describe("Last change in a table of tensors and layer cells", () => {
    it("a layer cell has no change time: its value is 'not reported', never 'no change in view'", () => {
        const slabs = layersModel([1, 0.2], { key: "xr-b|old.gguf", instance: "xr-b", modelFile: "old.gguf" });
        const models = [mappedModel("xr-a", 1, 2), slabs];
        const { shown, by } = showModels(models, modelShortLabels(models), "recency");
        expect(by).toBe("recency");
        const [tensors, cells] = shown as [typeof shown[number], typeof shown[number]];
        expect(tensors.rows.every((r) => changeReported(r, tensors.scale))).toBe(true);
        expect(cells.rows.some((r) => changeReported(r, cells.scale))).toBe(false);
        expect(CHANGE_NOT_REPORTED).toBe("not reported");
        expect(CHANGE_NOT_REPORTED_TITLE).toBe("X-ray reports no residency changes for this row: its model has no per-tensor list in view");
        // A tensor without a change in view still reads as that: it is known that none is in view.
        expect(changeText(tensors.rows[0]!, tensors.scale)).toBe("no change in view");
    });
});

describe("resolveShow: a recording that never had a second model", () => {
    it("says nothing and shows no control, whatever was chosen in an earlier recording", () => {
        expect(resolveShow("all", 1, false)).toEqual({ present: false, mode: "one", disabled: null, fallback: "" });
        // Once a second model was seen in this recording, the line says why one model is shown.
        expect(resolveShow("all", 1, true).fallback).toBe("All models is not available at the replay cursor: only one model is in view. Showing One model until a second model returns.");
        expect(resolveShow("all", 2, false).mode).toBe("all");
    });
});

/** A two-tensor model with the given hard-fault totals (null: no total). */
function faulting(instance: string, totals: (number | null)[]): Xray3dModel {
    return tensorModel(
        totals.map((n, i) => tensor(`blk.${i}.attn_q.weight`, i, "attn", 8 * 1024 * 1024, { faultsTotal: n, faultBytesTotal: n === null ? null : n * 4096 })),
        { key: `${instance}#1`, instance, mapping: 1, modelFile: `${instance}.gguf`, model: instance },
    );
}

describe("a model drawn in the Resident tones beside models in another mode", () => {
    const models = [faulting("xr-a", [8, 0]), faulting("xr-b", [null, null])];

    it("the legend lists what the five tones mean for it", () => {
        const faults = showModels(models, modelShortLabels(models), "faults").shown;
        const tones = shownResidentTones(faults);
        expect(tones).not.toBeNull();
        expect(tones!.lead).toBe("Resident tones (xr-b.gguf): the same five colours, by the share that is resident in RAM");
        expect(tones!.entries.map((e) => e.text)).toEqual(["Cold, not resident", "Under 25% resident", "25% to under 50% resident", "50% to under 90% resident", "90% or more resident"]);
        expect(new Set(tones!.entries.map((e) => e.tone)).size).toBe(5);
    });

    it("no model in the Resident tones, or Resident shown for all: no such lines", () => {
        expect(shownResidentTones(showModels(models, modelShortLabels(models), "resident").shown)).toBeNull();
        const traced = [faulting("xr-a", [8, 0]), faulting("xr-c", [2, 1])];
        expect(shownResidentTones(showModels(traced, modelShortLabels(traced), "faults").shown)).toBeNull();
    });

    it("the sentence under the title speaks of every model file and of the model without the data", () => {
        const faults = showModels(models, modelShortLabels(models), "faults").shown;
        expect(shownLede("faults", faults)).toBe(
            "One block per tensor of each model file shown, coloured by its cumulative hard faults at the replay cursor (Sonder X-ray). A model without that data is coloured by its resident share (see the legend).",
        );
        const resident = showModels(models, modelShortLabels(models), "resident").shown;
        expect(shownLede("resident", resident)).toBe("One block per tensor of each model file shown, coloured by how much of it is resident in RAM at the replay cursor (Sonder X-ray).");
        // The one-model sentences are untouched.
        expect(COLOUR_LEDE.resident).toBe("One block per tensor of the model file, coloured by how much of it is resident in RAM at the replay cursor (Sonder X-ray).");
    });
});

describe("modelShortLabels: names that would read the same get the mapping number, then the key", () => {
    it("one file name under two model names in one process: the mapping number tells them apart", () => {
        const models = [mappedModel("xr-a", 1, 4, { model: "main", modelFile: "shared.gguf" }), mappedModel("xr-a", 2, 4, { model: "draft", modelFile: "shared.gguf" })];
        const labels = modelShortLabels(models);
        expect([...labels.values()]).toEqual(["shared.gguf · mapping 1", "shared.gguf · mapping 2"]);
    });

    it("without a mapping number the key is added, so no two names are the same", () => {
        const models = [
            tensorModel([tensor("a", 0, "attn", 1024)], { key: "xr-a|main", instance: "xr-a", model: "main", modelFile: "shared.gguf", mapping: null }),
            tensorModel([tensor("a", 0, "attn", 1024)], { key: "xr-a|draft", instance: "xr-a", model: "draft", modelFile: "shared.gguf", mapping: null }),
        ];
        const labels = [...modelShortLabels(models).values()];
        expect(labels).toEqual(["shared.gguf · xr-a|main", "shared.gguf · xr-a|draft"]);
        expect(new Set(labels).size).toBe(2);
    });

    it("names that already differ are left as they are", () => {
        const models = [mappedModel("xr-a", 1, 4, { model: "a", modelFile: "a.gguf" }), mappedModel("xr-a", 2, 4, { model: "b", modelFile: "b.gguf" })];
        expect([...modelShortLabels(models).values()]).toEqual(["a.gguf", "b.gguf"]);
    });
});

describe("shownRowId: a row id of several models cannot be read two ways", () => {
    it("a key and a tensor name with the separator in them still give different ids, and the id splits back", () => {
        // With a plain "key/id" these two would be the same string.
        const a = shownRowId("xr-a|dir/m.gguf", "blk.0");
        const b = shownRowId("xr-a|dir", "m.gguf/blk.0");
        expect(a).not.toBe(b);
        expect(shownRowParts(a)).toEqual({ key: "xr-a|dir/m.gguf", id: "blk.0" });
        expect(shownRowParts(b)).toEqual({ key: "xr-a|dir", id: "m.gguf/blk.0" });
        expect(shownRowParts("blk.0.attn_q.weight")).toBeNull();
        expect(shownRowId("xr-a#2", "token_embd.weight")).toBe("6:xr-a#2/token_embd.weight");
    });
});

describe("what is counted as shown and as drawn", () => {
    const waiting = tensorModel([], { key: "xr-a#2", instance: "xr-a", mapping: 2, mode: "none", modelFile: "late.gguf", model: "late" });
    const models = [mappedModel("xr-a", 1, 2), waiting];
    const shown = showModels(models, modelShortLabels(models), "resident").shown;
    const both = [mappedModel("xr-a", 1, 2), mappedModel("xr-a", 2, 2)];
    const bothShown = showModels(both, modelShortLabels(both), "resident").shown;

    it("the line beside the picker counts the models with something to draw apart from those without", () => {
        expect(shownFactsText(bothShown)).toBe("2 models shown");
        expect(shownFactsText(shown)).toBe("1 of 2 models shown, 1 with nothing to show");
    });

    it("the summary says 'drawn' only where there is a scene, and only of the models that have blocks", () => {
        expect(shownSummary(bothShown, () => false).startsWith("2 models at the replay cursor, drawn one behind another. ")).toBe(true);
        expect(shownSummary(bothShown, () => false, false).startsWith("2 models at the replay cursor, listed together in the table. ")).toBe(true);
        expect(shownSummary(shown, () => false).startsWith("2 models at the replay cursor, 1 drawn (1 has nothing to draw). ")).toBe(true);
        // Without a scene the table is counted the same way: a model without rows is not "listed together" with the other.
        expect(shownSummary(shown, () => false, false).startsWith("2 models at the replay cursor, 1 listed in the table (1 has nothing to list). ")).toBe(true);
        expect(shownSummary(shown, () => false, false)).toContain("late.gguf on host: nothing to show at the replay cursor. No residency sample at the replay cursor yet.");
        const none = showModels([waiting, { ...waiting, key: "xr-a#3", mapping: 3 }], modelShortLabels([waiting, { ...waiting, key: "xr-a#3", mapping: 3 }]), "resident").shown;
        expect(shownSummary(none, () => false, false).startsWith("2 models at the replay cursor. late.gguf · mapping 2 on host: nothing to show")).toBe(true);
        expect(shownSummary(none, () => false).startsWith("2 models at the replay cursor, with nothing to draw yet. ")).toBe(true);
    });

    it("the summary calls a model what the rest of the page does", () => {
        // Two instances on one file and one node: the picker's name and mapping would read the same for both.
        const twins = [mappedModel("xr-a", 1, 2), mappedModel("xr-b", 1, 2)];
        const twinsShown = showModels(twins, modelShortLabels(twins), "resident").shown;
        expect(twinsShown.map((s) => s.label)).toEqual(["m.gguf · xr-a", "m.gguf · xr-b"]);
        const said = shownSummary(twinsShown, () => false, true, twinsShown[1]!);
        expect(said.startsWith("2 models at the replay cursor, drawn one behind another; the table is filtered to m.gguf · xr-b. m.gguf · xr-a on host: 21 tensors")).toBe(true);
        expect(said).toContain(" m.gguf · xr-b on host: 21 tensors");
    });

    it("names in a sentence: 'A', 'A and B', 'A, B and C'", () => {
        expect([namesList([]), namesList(["A"]), namesList(["A", "B"]), namesList(["A", "B", "C"]), namesList(["A", "B", "C", "D"])]).toEqual(["", "A", "A and B", "A, B and C", "A, B, C and D"]);
        expect(gpuOwnerText({ pid: 7, models: ["A", "B", "C"] })).toBe("process of A, B and C");
        expect(gpuOwnerText({ pid: null, models: ["A", "B", "C"] })).toBe("X-ray instance of A, B and C (process id not in view)");
    });

    it("a layer cell among tensors sorts last by group and by type, in both directions", () => {
        const slabs = layersModel([1, 0.2], { key: "xr-b|old.gguf", instance: "xr-b", modelFile: "old.gguf" });
        const mixed = [slabs, mappedModel("xr-a", 1, 2)];
        const rows = showModels(mixed, modelShortLabels(mixed), "resident").shown.flatMap((s) => s.rows);
        const cells = rows.filter((r) => r.bytes === null).map((r) => r.id);
        expect(cells.length).toBe(2);
        for (const key of ["group", "type"] as const) {
            for (const dir of ["asc", "desc"] as const) {
                const sorted = sortRows(rows, { key, dir });
                expect(sorted.slice(-2).map((r) => r.id)).toEqual(cells);
                const values = sorted.slice(0, -2).map((r) => r[key]);
                expect(values).toEqual([...values].sort((a, b) => (dir === "asc" ? 1 : -1) * naturalCompare(a, b)));
            }
        }
    });

    it("the table filtered to one model: the summary says so, and says 'lists every tensor' only of the model whose rows are in the table", () => {
        const listed = (text: string, what = "tensor"): number => text.split(`The table below lists every ${what}.`).length - 1;
        const only = bothShown[1]!;
        // No filter: as before.
        expect(listed(shownSummary(bothShown, () => false))).toBe(2);
        expect(shownSummary(bothShown, () => false, true, null)).toBe(shownSummary(bothShown, () => false));
        // With a scene.
        const drawn = shownSummary(bothShown, () => false, true, only);
        expect(drawn.startsWith(`2 models at the replay cursor, drawn one behind another; the table is filtered to ${only.label}. `)).toBe(true);
        expect(listed(drawn)).toBe(1);
        expect(drawn.endsWith(`${summaryText(only.model, only.rows, false, "", only.scale, true, only.label)}`)).toBe(true);
        expect(drawn).toContain(`${summaryText(bothShown[0]!.model, bothShown[0]!.rows, false, "", bothShown[0]!.scale, false, bothShown[0]!.label)} `);
        // The name among several models reads as the file and mapping did: nothing else of the sentence differs.
        expect(summaryText(only.model, only.rows, false, "", only.scale, true, only.label)).toBe(summaryText(only.model, only.rows, false, " · mapping 2", only.scale));
        // Without one (no WebGL 2, or a lost context): never "listed together in the table" above a table of one model.
        const flat = shownSummary(bothShown, () => false, false, only);
        expect(flat.startsWith(`2 models at the replay cursor; the table is filtered to ${only.label}. `)).toBe(true);
        expect(flat).not.toContain("listed together in the table");
        expect(listed(flat)).toBe(1);
        // Filtered to the first model: the sentence is the first model's, not the second's.
        const first = shownSummary(bothShown, () => false, true, bothShown[0]!);
        expect(listed(first)).toBe(1);
        expect(first.endsWith("The table below lists every tensor.")).toBe(false);
        // A model with nothing to draw beside the one the table is filtered to.
        expect(shownSummary(shown, () => false, true, shown[0]!).startsWith(`2 models at the replay cursor, 1 drawn (1 has nothing to draw); the table is filtered to ${shown[0]!.label}. `)).toBe(true);
        // A layers-mode model filtered away: "lists every cell" is not said of it.
        const slabs = layersModel([1, 0.2], { key: "xr-b|old.gguf", instance: "xr-b", modelFile: "old.gguf" });
        const mixed = [mappedModel("xr-a", 1, 2), slabs];
        const mixedShown = showModels(mixed, modelShortLabels(mixed), "resident").shown;
        expect(listed(shownSummary(mixedShown, () => false), "cell")).toBe(1);
        expect(listed(shownSummary(mixedShown, () => false, true, mixedShown[0]!), "cell")).toBe(0);
        expect(listed(shownSummary(mixedShown, () => false, true, mixedShown[1]!), "cell")).toBe(1);
        expect(listed(shownSummary(mixedShown, () => false, true, mixedShown[1]!), "tensor")).toBe(0);
    });

    it("summaryText without its last sentence is the same text less 'The table below lists every tensor.'", () => {
        const s = bothShown[0]!;
        const full = summaryText(s.model, s.rows, false, "", s.scale);
        expect(summaryText(s.model, s.rows, false, "", s.scale, true)).toBe(full);
        expect(`${summaryText(s.model, s.rows, false, "", s.scale, false)} The table below lists every tensor.`).toBe(full);
        const slabs = layersModel([1, 0.2]);
        const cells = showModels([slabs], modelShortLabels([slabs]), "resident").shown[0]!;
        expect(`${summaryText(cells.model, cells.rows, false, "", cells.scale, false)} The table below lists every cell.`).toBe(summaryText(cells.model, cells.rows, false, "", cells.scale));
    });

    it("the table filtered to one model: the no-WebGL notice, the lost-context note and the empty table say so", () => {
        const only = bothShown[1]!.label;
        // Not "the whole view: it lists every tensor": a model shown may have layer cells, or nothing to list.
        const whole = "The table below has the numbers the 3D scene would show.";
        expect(shownNotices(bothShown, false)[0]).toMatchObject({ id: "webgl", text: whole });
        expect(shownNotices(bothShown, false, null)[0]).toMatchObject({ id: "webgl", text: whole });
        expect(shownNotices(bothShown, false, only)[0]).toMatchObject({
            id: "webgl",
            strong: "WebGL 2 is unavailable in this browser. ",
            text: `The table below has the numbers the 3D scene would show. It is filtered to ${only}: choose "All" under "Table rows" to list every model.`,
        });
        expect(shownNotices(bothShown, true, only).some((n) => n.id === "webgl")).toBe(false);
        const lost = { contextLost: true, blocks: 42, gpu: 0, unmapped: false };
        expect(canvasNoteText(lost)).toBe("The 3D context was lost. The table below has the same data; the scene returns when the browser restores the context.");
        expect(canvasNoteText({ ...lost, filtered: null })).toBe(canvasNoteText(lost));
        expect(canvasNoteText({ ...lost, filtered: only })).toBe(
            `The 3D context was lost. The table below is filtered to ${only}; without the filter it has the same data. The scene returns when the browser restores the context.`,
        );
        // The filter says nothing while the context is there.
        expect(canvasNoteText({ ...lost, contextLost: false, filtered: only })).toBe("");
        expect(shownEmptyText(null)).toBe("No tensors or layers to list at the replay cursor.");
        expect(shownEmptyText(shown[1]!.label)).toBe(`No tensors or layers of ${shown[1]!.label} to list at the replay cursor.`);
    });

    it("the table's count and caption count the models that have rows, not the models shown", () => {
        const rows = shown.flatMap((s) => s.rows);
        expect(rows.length).toBeGreaterThan(0);
        expect(modelsListed(rows)).toBe(1);
        expect(shownCountText(rows, modelsListed(rows), false).endsWith(" of 1 model · model and file order")).toBe(true);
        expect(shownTableOf(rows, null)).toBe(shown[0]!.label);
        const both = bothShown.flatMap((s) => s.rows);
        expect(modelsListed(both)).toBe(2);
        expect(shownTableOf(both, null)).toBe("the 2 models shown");
        // Filtered to one model: its label, with or without rows.
        expect(shownTableOf(bothShown[1]!.rows, bothShown[1]!.label)).toBe(bothShown[1]!.label);
        expect(shownTableOf([], shown[1]!.label)).toBe(shown[1]!.label);
        expect(modelsListed([])).toBe(0);
        expect(shownTableOf([], null)).toBe("the models shown");
    });
});
