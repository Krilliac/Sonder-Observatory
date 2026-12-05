/**
 * The linked focus in 3D Inference: where a focus is among the entities (`focusPlace`), the focus a selection sets
 * (`focusOfEntity`), and the two frames the scene puts around the linked plane. SYNTHETIC: every event is written
 * out here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BufferGeometry, Material, Vector2, type Mesh, type Object3D, type PerspectiveCamera, type WebGLRenderer } from "three";
import { loadedModels, type Focus, type FocusModel } from "../../src/focus/focus";
import { focusWords, LINKED_MARK, otherInstanceNote, MODEL_KIND, STRUCTURE_MEASURES, STRUCTURE_STATE } from "../../src/focus/words";
import { derivePipeline, layerOfModel, layerRunNumbers } from "../../src/inference3d/derive";
import { deepSyntheticFixture } from "../../src/inference3d/fixtures";
import { UpdateMemo, type Inference3DInput } from "../../src/inference3d/inference3dPanel";
import type { PipelineModel } from "../../src/inference3d/model";
import { buildEntityRows, focusOfEntity, focusPlace, inferenceLinkState, modelFocus, otherInstanceOf } from "../../src/inference3d/panelEntities";
import { InferenceScene, layoutScene, type ScenePalette } from "../../src/inference3d/scene";
import type { ObservatoryEvent } from "../../src/protocol/events";
import { makeEvent } from "../helpers";

const SI: ObservatoryEvent["producer"] = { name: "sonder-inference", version: "0.3.0", node_id: "host", instance_id: "tel-a", role: "inference" };
const XRAY: ObservatoryEvent["producer"] = { name: "sonder-xray", version: "0.2.0", node_id: "host", instance_id: "xr-1", role: "system" };

let clock = 0;
function ev(type: string, producer: ObservatoryEvent["producer"], attributes: Record<string, unknown>, extra: Partial<ObservatoryEvent> = {}): ObservatoryEvent {
    clock += 1;
    return makeEvent({ event_id: `${producer.instance_id}-${clock}`, sequence: clock, mono_ns: clock * 1_000_000, event_type: type, producer, attributes, ...extra });
}

const load = (model: string, attributes: Record<string, unknown> = {}, id = `mdl-${model}`): ObservatoryEvent => ev("model.load.completed", SI, { model, ...attributes }, { model_instance_id: id });
const mapped = (siModel: string | null, mapping = 1): ObservatoryEvent =>
    ev("xray.model.mapped", XRAY, { model: `file-${mapping}`, model_file: `file-${mapping}.gguf`, mapping, ...(siModel === null ? {} : { si_model: siModel, si_instance_id: "tel-a" }) });
const timing = (layer: number, model: string): ObservatoryEvent => ev("backend.layer.timing", SI, { layer_index: layer, duration_ms: 1.5, model }, { model_instance_id: `mdl-${model}` });

/** A model of 28 layers that a model file of 3D Memory names: 28 structure planes. */
function linked(): PipelineModel {
    return derivePipeline([load("m", { total_layers: 28 }), mapped("m")]);
}

const focusOn = (model: PipelineModel, layer: number | null, from: Focus["from"] = "memory"): Focus => ({ model: modelFocus(model.models[0]!), layer, from });
const planeOf = (model: PipelineModel, layer: number): string => model.layers.find((l) => l.layer === layer)!.id;
/** Timing that does not name its model: by the model instance ID alone, or by nothing. */
const idTiming = (layer: number, id?: string): ObservatoryEvent => ev("backend.layer.timing", SI, { layer_index: layer, duration_ms: 1.5 }, id === undefined ? {} : { model_instance_id: id });
/** Timing that names the model "m", with or without the model instance ID. */
const named = (layer: number, id?: string): ObservatoryEvent => ev("backend.layer.timing", SI, { layer_index: layer, duration_ms: 1.5, model: "m" }, id === undefined ? {} : { model_instance_id: id });
/** A load of "m" that carries no model instance ID. */
const bareLoad = (): ObservatoryEvent => ev("model.load.completed", SI, { model: "m" });
/** The chip 3D Inference shows for a focus on a layer of the first loaded model. */
const chipOf = (model: PipelineModel, layer: number): string => {
    const focus = focusOn(model, layer);
    return focusWords({ tab: "inference", focus, target: focusPlace(model, focus).target, link: inferenceLinkState(model), outlined: false }).chip;
};

describe("focusPlace: a focus among the entities of 3D Inference", () => {
    it("is nothing without a focus", () => {
        expect(focusPlace(linked(), null)).toEqual({ target: null, entity: null, plane: null });
    });

    it("is the plane of the layer", () => {
        const model = linked();
        const id = planeOf(model, 12);
        expect(focusPlace(model, focusOn(model, 12))).toEqual({ target: { kind: "layer", from: 12, to: 12 }, entity: id, plane: id });
    });

    it("is the model's row, and no plane, for a focus on the model as a whole", () => {
        const model = linked();
        expect(focusPlace(model, focusOn(model, null))).toEqual({ target: { kind: "model" }, entity: model.models[0]!.id, plane: null });
    });

    it("says the model does not have a layer beyond its count", () => {
        const model = linked();
        expect(focusPlace(model, focusOn(model, 40))).toEqual({ target: { kind: "no-layer", layers: 28 }, entity: null, plane: null });
    });

    it("says there is no plane for the layer when the load reports no layer count", () => {
        const model = derivePipeline([load("m"), mapped("m")]);
        expect(model.layers).toEqual([]);
        expect(focusPlace(model, focusOn(model, 12))).toEqual({ target: { kind: "no-place" }, entity: null, plane: null });
        expect(chipOf(model, 12)).toBe("Focus: layer 12 (this model has no plane for it here)");
    });

    it("does not say the model lacks a layer that its timing does not cover (28 reported, L0 to L5 timed)", () => {
        const model = derivePipeline([load("m", { total_layers: 28 }), mapped("m"), ...[0, 1, 2, 3, 4, 5].map((i) => timing(i, "m"))]);
        expect(model.layers).toHaveLength(6);
        expect(focusPlace(model, focusOn(model, 12))).toEqual({ target: { kind: "no-place" }, entity: null, plane: null });
        expect(chipOf(model, 12)).toBe("Focus: layer 12 (this model has no plane for it here)");
        // At or beyond the count the load reports, the model does not have the layer.
        expect(focusPlace(model, focusOn(model, 27)).target).toEqual({ kind: "no-place" });
        expect(focusPlace(model, focusOn(model, 28)).target).toEqual({ kind: "no-layer", layers: 28 });
        expect(chipOf(model, 28)).toBe("Focus: layer 28 (not in this model: it has 28 layers)");
    });

    it("never gives the number of planes drawn as the model's layer count (no total_layers, three planes)", () => {
        const model = derivePipeline([load("m"), mapped("m"), ...[0, 1, 2].map((i) => timing(i, "m"))]);
        expect(model.layers).toHaveLength(3);
        expect(model.models[0]!.totalLayers).toBeNull();
        for (const layer of [3, 12, 400]) {
            expect(focusPlace(model, focusOn(model, layer)).target).toEqual({ kind: "no-place" });
            expect(chipOf(model, layer)).not.toMatch(/not in this model|it has/);
        }
    });

    it("timing carried by the model instance ID alone: a layer it does not cover is not said to be missing (8 reported)", () => {
        const model = derivePipeline([load("m", { total_layers: 8 }), mapped("m"), idTiming(0, "mdl-m"), idTiming(1, "mdl-m")]);
        expect(model.layers).toHaveLength(2);
        expect(focusPlace(model, focusOn(model, 1)).target).toEqual({ kind: "layer", from: 1, to: 1 });
        expect(focusPlace(model, focusOn(model, 5)).target).toEqual({ kind: "no-place" });
        expect(chipOf(model, 5)).toBe("Focus: layer 5 (this model has no plane for it here)");
        expect(focusPlace(model, focusOn(model, 8)).target).toEqual({ kind: "no-layer", layers: 8 });
    });

    it("timing that names no model at all: planes are drawn, none is this model's, and the chip says only that", () => {
        const model = derivePipeline([load("m", { total_layers: 8 }), mapped("m"), idTiming(0), idTiming(1)]);
        // Two planes of the stream; no structure planes beside them.
        expect(model.layers.map((l) => [l.layer, l.structure, l.model, l.modelInstanceId])).toEqual([
            [0, false, null, null],
            [1, false, null, null],
        ]);
        for (const layer of [0, 5]) {
            expect(focusPlace(model, focusOn(model, layer))).toEqual({ target: { kind: "no-place" }, entity: null, plane: null });
            expect(chipOf(model, layer)).toBe(`Focus: layer ${layer} (this model has no plane for it here)`);
        }
        // A pick of such a plane is of no known model: the focus is left as it is.
        expect(focusOfEntity(model, model.layers[0]!.id, null)).toBeUndefined();
    });

    it("says the model is not shown for a model that is not loaded at the cursor", () => {
        const model = linked();
        const other: FocusModel = { ...modelFocus(model.models[0]!), name: "another" };
        expect(focusPlace(model, { model: other, layer: 12, from: "memory" })).toEqual({ target: { kind: "away" }, entity: null, plane: null });
        const elsewhere: FocusModel = { ...modelFocus(model.models[0]!), node: "host-2" };
        expect(focusPlace(model, { model: elsewhere, layer: 12, from: "memory" }).target).toEqual({ kind: "away" });
    });

    it("finds the timed plane of a model whose timing names it", () => {
        const model = derivePipeline([load("m", { total_layers: 4 }), mapped("m"), timing(0, "m"), timing(1, "m")]);
        const place = focusPlace(model, focusOn(model, 1));
        expect(place.target).toEqual({ kind: "layer", from: 1, to: 1 });
        expect(model.layers.find((l) => l.id === place.plane)).toMatchObject({ layer: 1, structure: false });
        // Timing replaced the structure planes. Layer 3 has no plane, and the model (4 layers reported) has it.
        expect(focusPlace(model, focusOn(model, 3)).target).toEqual({ kind: "no-place" });
        expect(focusPlace(model, focusOn(model, 4)).target).toEqual({ kind: "no-layer", layers: 4 });
    });
});

describe("derivePipeline: one plane per layer of a model, and no model after its unload", () => {
    it("timing that names a model with and without the model instance ID lands on one plane", () => {
        const model = derivePipeline([
            load("m"),
            mapped("m"),
            ev("backend.layer.timing", SI, { layer_index: 3, duration_ms: 1.5, model: "m" }),
            timing(3, "m"),
            ev("backend.layer.timing", SI, { layer_index: 3, duration_ms: 1.5, model: "m" }),
        ]);
        expect(model.layers.map((l) => [l.layer, l.events, l.model, l.modelInstanceId])).toEqual([[3, 3, "m", "mdl-m"]]);
        expect(focusPlace(model, focusOn(model, 3)).target).toEqual({ kind: "layer", from: 3, to: 3 });
    });

    // Timing is dropped only for a model instance ID that a model.unload was seen for. O1 to O7 are the cases of
    // review round 3; T is two layers of timing that names "m" under the given ID.
    const T = (id: string): ObservatoryEvent[] => [named(0, id), named(1, id)];
    const runs = (model: PipelineModel): unknown[] => model.layers.map((l) => [l.layer, l.structure, l.modelInstanceId, l.events]);
    const unloadOf = (id: string): ObservatoryEvent => ev("model.unload", SI, { model: "m" }, { model_instance_id: id });

    it("O1: a reload with its unload: late timing of the unloaded instance draws nothing", () => {
        const model = derivePipeline([load("m", { total_layers: 2 }, "A"), mapped("m"), ...T("A"), unloadOf("A"), load("m", { total_layers: 2 }, "B"), ...T("B"), named(0, "A")]);
        expect(model.models.map((m) => m.modelInstanceId)).toEqual(["B"]);
        expect(runs(model)).toEqual([
            [0, false, "B", 1],
            [1, false, "B", 1],
        ]);
    });

    it("O2: a second load of the name with no unload unloads nothing: the first instance keeps its planes and its timing", () => {
        const model = derivePipeline([load("m", { total_layers: 2 }, "A"), mapped("m"), ...T("A"), load("m", { total_layers: 2 }, "B"), named(0, "A"), ...T("B")]);
        expect(model.models.map((m) => m.modelInstanceId)).toEqual(["B"]);
        expect(runs(model)).toEqual([
            [0, false, "A", 2],
            [1, false, "A", 1],
            [0, false, "B", 1],
            [1, false, "B", 1],
        ]);
    });

    it("O3: a reload whose load carries no ID does not take the unloaded instance's ID from its late timing", () => {
        const model = derivePipeline([load("m", { total_layers: 2 }, "A"), mapped("m"), ...T("A"), unloadOf("A"), ev("model.load.completed", SI, { model: "m", total_layers: 2 }), named(0, "A"), ...T("B")]);
        expect(model.models.map((m) => m.modelInstanceId)).toEqual(["B"]);
        expect(runs(model)).toEqual([
            [0, false, "B", 1],
            [1, false, "B", 1],
        ]);
    });

    it("O5: no load in view and timing under two IDs: both are drawn, each as its own run", () => {
        const events = [mapped("m"), ...T("A"), ...T("B"), ...T("B")];
        const model = derivePipeline(events);
        expect(model.models.map((m) => [m.name, m.modelInstanceId])).toEqual([["m", "A"]]);
        expect(runs(model)).toEqual([
            [0, false, "A", 1],
            [1, false, "A", 1],
            [0, false, "B", 2],
            [1, false, "B", 2],
        ]);
        // The focus of the listed model is on its own plane, and a plane of the other instance sets no focus.
        const [ownPlane, , otherPlane] = model.layers;
        expect(focusPlace(model, focusOn(model, 0)).plane).toBe(ownPlane!.id);
        expect(layerOfModel(otherPlane!, model.models[0]!)).toBe(false);
        expect(focusOfEntity(model, otherPlane!.id, null)).toBeUndefined();
    });

    it("O6: two loaded instances of one name: timing of both is drawn, interleaved or not", () => {
        const model = derivePipeline([load("m", { total_layers: 2 }, "A"), load("m", { total_layers: 2 }, "B"), mapped("m"), ...T("A"), ...T("B"), ...T("A")]);
        expect(model.models.map((m) => [m.name, m.modelInstanceId])).toEqual([["m", "B"]]);
        expect(runs(model)).toEqual([
            [0, false, "A", 2],
            [1, false, "A", 2],
            [0, false, "B", 1],
            [1, false, "B", 1],
        ]);
        expect(focusPlace(model, focusOn(model, 1)).plane).toBe(model.layers[3]!.id);
    });

    it("O6: timing of the other instance alone leaves the listed model its structure planes", () => {
        const model = derivePipeline([load("m", { total_layers: 2 }, "A"), load("m", { total_layers: 2 }, "B"), mapped("m"), ...T("A")]);
        expect(runs(model)).toEqual([
            [0, false, "A", 1],
            [1, false, "A", 1],
            [0, true, "B", 0],
            [1, true, "B", 0],
        ]);
    });

    it("O6: an unload of one of two instances of a name takes that instance's planes and leaves the other's", () => {
        const events = [load("m", { total_layers: 2 }, "A"), load("m", { total_layers: 2 }, "B"), mapped("m"), ...T("A"), ...T("B"), unloadOf("A"), named(0, "A"), named(0, "B")];
        const model = derivePipeline(events);
        expect(model.models.map((m) => m.modelInstanceId)).toEqual(["B"]);
        expect(loadedModels(events).map((m) => m.modelInstanceId)).toEqual(["B"]);
        expect(runs(model)).toEqual([
            [0, false, "B", 2],
            [1, false, "B", 1],
        ]);
    });

    it("O6: the two runs of one name read differently in the scene and in the table, and a pick in the other run is said to set no focus", () => {
        const model = derivePipeline([load("m", { total_layers: 2 }, "A"), load("m", { total_layers: 2 }, "B"), mapped("m"), ...T("A"), ...T("B")]);
        expect([...layerRunNumbers(model.layers).values()]).toEqual([1, 1, 2, 2]);
        const labels = layoutScene(model).planes.filter((p) => p.stage === "layers").map((p) => p.label);
        expect(labels).toEqual(["L0 · #1", "L1 · #1", "L0 · #2", "L1 · #2"]);
        const rows = buildEntityRows(model, [], (ns) => `${ns} ns`);
        const where = model.layers.map((l) => rows.get(l.id)!.where);
        expect(where.map((w) => w.split(" · ")[0])).toEqual(["m #1", "m #1", "m #2", "m #2"]);
        expect(JSON.stringify([labels, where])).not.toMatch(/"A"|"B"|mdl-/);
        // Instance A is not the listed model: its plane sets no focus, and the readout line says which run it is of.
        const [other, , own] = model.layers;
        expect(focusOfEntity(model, other!.id, null)).toBeUndefined();
        expect(otherInstanceOf(model, other!.id)).toEqual({ number: 1 });
        expect(otherInstanceOf(model, own!.id)).toBeNull();
        expect(otherInstanceOf(model, model.models[0]!.id)).toBeNull();
        expect(otherInstanceOf(model, null)).toBeNull();
        // The readout line is the model link alone; the sentence is the selection panel's.
        const readout = focusWords({ tab: "inference", focus: null, target: null, link: inferenceLinkState(model), outlined: false }).readout;
        expect(readout).toBe("Model link: by instance, m in 3D Memory.");
        expect(otherInstanceNote(otherInstanceOf(model, other!.id)!)).toBe("Selected plane: instance #1, not the linked model.");
    });

    it("one run of a name carries no run number, and neither do planes that name no model", () => {
        const one = derivePipeline([load("m", { total_layers: 2 }, "A"), mapped("m"), ...T("A"), idTiming(5, "A")]);
        expect(layerRunNumbers(one.layers).size).toBe(0);
        expect(layoutScene(one).planes.filter((p) => p.stage === "layers").map((p) => p.label)).toEqual(["L5", "L0 · m", "L1 · m"]);
    });

    it("the runs stand in one order in the list (the stage rail) and in the scene: IDs mdl-a and mdl-B", () => {
        const model = derivePipeline([load("m", {}, "mdl-a"), load("m", {}, "mdl-B"), mapped("m"), ...T("mdl-B"), ...T("mdl-a")]);
        const inList = model.layers.map((l) => l.id);
        const inScene = layoutScene(model)
            .planes.filter((p) => p.stage === "layers")
            .sort((a, b) => a.x - b.x)
            .map((p) => p.id);
        expect(inScene).toEqual(inList);
        expect(model.layers.map((l) => [l.modelInstanceId, layerRunNumbers(model.layers).get(l.id)])).toEqual([
            ["mdl-a", 1],
            ["mdl-a", 1],
            ["mdl-B", 2],
            ["mdl-B", 2],
        ]);
    });

    it("an unload takes the unloaded instance's planes that carry the ID alone too, and its later timing draws nothing", () => {
        const events = [load("m", { total_layers: 2 }, "A"), mapped("m"), idTiming(0, "A"), idTiming(1, "A"), idTiming(4), unloadOf("A"), idTiming(0, "A")];
        // The plane of timing that tells no model at all stays.
        expect(derivePipeline(events).layers.map((l) => [l.layer, l.modelInstanceId, l.events])).toEqual([[4, null, 1]]);
    });

    it("timing of an instance whose load comes after it is that model's once it is loaded", () => {
        const model = derivePipeline([mapped("m"), ...T("A"), ...T("B"), load("m", { total_layers: 2 }, "B")]);
        expect(model.models.map((m) => m.modelInstanceId)).toEqual(["B"]);
        expect(runs(model)).toEqual([
            [0, false, "A", 1],
            [1, false, "A", 1],
            [0, false, "B", 1],
            [1, false, "B", 1],
        ]);
        expect(focusPlace(model, focusOn(model, 0)).plane).toBe(model.layers[2]!.id);
    });

    // One plane per layer whichever comes first, and whatever the load says of the model instance ID.
    it.each([
        ["no load in view, without then with the ID", (): ObservatoryEvent[] => [mapped("m"), named(3), named(3, "id-1")]],
        ["no load in view, with then without the ID", (): ObservatoryEvent[] => [mapped("m"), named(3, "id-1"), named(3)]],
        ["a load without an ID, without then with the ID", (): ObservatoryEvent[] => [bareLoad(), mapped("m"), named(3), named(3, "id-1")]],
        ["a load without an ID, with then without the ID", (): ObservatoryEvent[] => [bareLoad(), mapped("m"), named(3, "id-1"), named(3)]],
        ["a load with the ID, without then with the ID", (): ObservatoryEvent[] => [load("m", {}, "id-1"), mapped("m"), named(3), named(3, "id-1")]],
    ])("timing that names the model lands on one plane: %s", (_name, events) => {
        const model = derivePipeline(events());
        expect(model.layers.map((l) => [l.layer, l.events, l.model, l.modelInstanceId])).toEqual([[3, 2, "m", "id-1"]]);
        expect(model.models.map((m) => [m.name, m.modelInstanceId])).toEqual([["m", "id-1"]]);
        expect(layerOfModel(model.layers[0]!, model.models[0]!)).toBe(true);
    });

    it("planes told by the name alone keep their timing when the ID becomes known, other layers included", () => {
        const model = derivePipeline([bareLoad(), mapped("m"), named(0), named(1), named(1), named(0, "id-1"), named(2, "id-1")]);
        expect(model.layers.map((l) => [l.layer, l.events, l.modelInstanceId])).toEqual([
            [0, 2, "id-1"],
            [1, 2, "id-1"],
            [2, 1, "id-1"],
        ]);
    });

    it("a late timing of the instance loaded before a reload leaves the reloaded model's structure planes", () => {
        const model = derivePipeline([load("m", { total_layers: 4 }, "id-1"), mapped("m"), ev("model.unload", SI, { model: "m" }), load("m", { total_layers: 4 }, "id-2"), named(0, "id-1")]);
        expect(model.models.map((m) => [m.name, m.modelInstanceId, m.totalLayers])).toEqual([["m", "id-2", 4]]);
        expect(model.layers.map((l) => [l.layer, l.structure, l.modelInstanceId, l.events])).toEqual([
            [0, true, "id-2", 0],
            [1, true, "id-2", 0],
            [2, true, "id-2", 0],
            [3, true, "id-2", 0],
        ]);
    });

    it("model.unload that carries the model instance ID alone unloads that model", () => {
        const events = [load("m", { total_layers: 4 }, "id-1"), mapped("m"), ev("model.unload", SI, {}, { model_instance_id: "id-1" }), named(0, "id-1")];
        const model = derivePipeline(events);
        expect(model.models).toEqual([]);
        expect(loadedModels(events)).toEqual([]);
        expect(model.layers.some((l) => l.structure)).toBe(false);
        // An unload of an ID no model here has unloads nothing.
        const kept = derivePipeline([load("m", { total_layers: 4 }, "id-1"), mapped("m"), ev("model.unload", SI, {}, { model_instance_id: "id-9" })]);
        expect(kept.models.map((m) => m.name)).toEqual(["m"]);
        expect(kept.layers).toHaveLength(4);
    });

    it("timing after model.unload does not bring the model back; a new load does", () => {
        const events = [load("m", { total_layers: 4 }), mapped("m"), ev("model.unload", SI, { model: "m" }), timing(0, "m")];
        const gone = derivePipeline(events);
        expect(gone.models).toEqual([]);
        expect(gone.modelLinks).toEqual([]);
        expect(loadedModels(events)).toEqual([]);
        // Timing of the unloaded instance draws nothing, with its ID or by the unloaded name alone.
        expect(gone.layers).toEqual([]);
        expect(derivePipeline([...events, named(0)]).layers).toEqual([]);
        const again = derivePipeline([...events, load("m", { total_layers: 4 }), timing(1, "m")]);
        expect(again.models.map((m) => [m.name, m.totalLayers])).toEqual([["m", 4]]);
        expect(again.modelLinks).toEqual(["identity"]);
        expect(focusPlace(again, focusOn(again, 1)).target).toEqual({ kind: "layer", from: 1, to: 1 });
    });
});

describe("focusOfEntity: the focus a selection in 3D Inference sets", () => {
    it("is the model and the layer for a plane of a linked model", () => {
        const model = linked();
        expect(focusOfEntity(model, planeOf(model, 12), null)).toEqual({ model: modelFocus(model.models[0]!), layer: 12, from: "inference" });
    });

    it("is the model as a whole for the model's row", () => {
        const model = linked();
        expect(focusOfEntity(model, model.models[0]!.id, null)).toEqual({ model: modelFocus(model.models[0]!), layer: null, from: "inference" });
    });

    it("leaves the focus as it is for a model no model file names: a pick never clears", () => {
        const model = derivePipeline([load("m", { total_layers: 4 }), mapped(null), timing(0, "m")]);
        expect(model.modelLinks).toEqual([null]);
        expect(focusOfEntity(model, model.layers[0]!.id, focusOn(model, 2))).toBeUndefined();
        expect(focusOfEntity(model, model.models[0]!.id, focusOn(model, 2))).toBeUndefined();
    });

    it("two loaded models, one linked: a pick in the other one leaves a focus on the linked one", () => {
        const model = derivePipeline([load("m", { total_layers: 4 }), load("other", { total_layers: 4 }), mapped("m"), timing(0, "other")]);
        const linkedAt = model.models.findIndex((m) => m.name === "m");
        const other = model.models.find((m) => m.name === "other")!;
        expect(model.modelLinks[linkedAt]).toBe("identity");
        const current: Focus = { model: modelFocus(model.models[linkedAt]!), layer: 2, from: "inference" };
        expect(focusOfEntity(model, other.id, current)).toBeUndefined();
        expect(focusOfEntity(model, model.layers.find((l) => l.model === "other")!.id, current)).toBeUndefined();
        // No entity's pick gives null: nothing here clears the focus.
        for (const id of [...model.models.map((m) => m.id), ...model.layers.map((l) => l.id), ...model.stages.map((st) => st.id), "no-such-entity"]) {
            expect(focusOfEntity(model, id, current), id).not.toBeNull();
        }
    });

    it("leaves the focus as it is for a stage and for an entity that is not there", () => {
        const model = linked();
        const current = focusOn(model, 12);
        expect(focusOfEntity(model, model.stages[0]!.id, current)).toBeUndefined();
        expect(focusOfEntity(model, "no-such-entity", current)).toBeUndefined();
    });

    it("leaves the layers of a recording without X-ray out of it", () => {
        const model = derivePipeline(deepSyntheticFixture());
        expect(model.layers.length).toBe(8);
        expect(focusOfEntity(model, model.layers[0]!.id, null)).toBeUndefined();
        expect(inferenceLinkState(model)).toEqual({ kind: "hidden" });
    });
});

describe("the words 3D Inference has for a linked model", () => {
    it("says which model is linked, by name alone when no ID decides", () => {
        expect(inferenceLinkState(linked())).toEqual({ kind: "linked", names: ["m"], byName: false });
        const byName = derivePipeline([load("m", { total_layers: 4 }), ev("xray.model.mapped", XRAY, { model: "file", model_file: "file.gguf", mapping: 1, si_model: "m" })]);
        expect(inferenceLinkState(byName)).toEqual({ kind: "linked", names: ["m"], byName: true });
    });

    it("says no model is linked when X-ray names none of the loaded ones", () => {
        expect(inferenceLinkState(derivePipeline([load("m", { total_layers: 4 }), mapped(null)]))).toEqual({ kind: "none", siModel: null });
        expect(inferenceLinkState(derivePipeline([load("m", { total_layers: 4 }), mapped("another")]))).toEqual({ kind: "none", siModel: null });
    });

    it("lists the model and its structure planes among the scene entities, in words", () => {
        const model = linked();
        const rows = buildEntityRows(model, [], (ns) => `${ns} ns`);
        const row = rows.get(model.models[0]!.id)!;
        expect(row.kind).toBe(MODEL_KIND);
        expect(row.label).toBe("m");
        expect(row.state).toBe("28 layers");
        const plane = rows.get(planeOf(model, 12))!;
        expect(plane.state).toBe(STRUCTURE_STATE);
        expect(plane.measures).toBe(STRUCTURE_MEASURES);
        // No row's words carry the ids the rows are keyed by.
        for (const [id, r] of rows) {
            expect(`${r.label} ${r.kind} ${r.where} ${r.state} ${r.measures}`, id).not.toContain("mdl-m");
        }
        expect(LINKED_MARK).toBe("in focus");
    });

    it("lists no model row in a recording without X-ray events", () => {
        const model = derivePipeline(deepSyntheticFixture());
        expect(model.models).toHaveLength(1);
        expect(buildEntityRows(model, deepSyntheticFixture(), (ns) => `${ns} ns`).has(model.models[0]!.id)).toBe(false);
    });
});

describe("3D panel update memo and the focus", () => {
    it("does not derive again for a focus change alone", () => {
        const memo = new UpdateMemo();
        const all = [load("m", { total_layers: 28 }), mapped("m")];
        const model = derivePipeline(all);
        const input = { all, visible: all, nowNs: all[all.length - 1]!.mono_ns, healthStamp: "" };
        expect(memo.changed(input)).toBe(true);
        // The panel's whole input, with a focus: the memo does not read it.
        const withFocus: Pick<Inference3DInput, "all" | "visible" | "nowNs" | "healthStamp" | "focus"> = { ...input, focus: focusOn(model, 12) };
        const cleared: Pick<Inference3DInput, "all" | "visible" | "nowNs" | "healthStamp" | "focus"> = { ...input, focus: null };
        expect(memo.changed(withFocus)).toBe(false);
        expect(memo.changed(cleared)).toBe(false);
    });
});

// ---------------------------------------------------------------------------------------------- the scene's frames
// Node environment (no jsdom), as in tests/inference3d/scene-churn.test.ts.

class FakeCanvas {
    clientWidth = 800;
    clientHeight = 600;
    style: Record<string, string> = {};
    ownerDocument = { addEventListener: (): void => undefined, removeEventListener: (): void => undefined };
    addEventListener(): void {}
    removeEventListener(): void {}
    getBoundingClientRect() {
        return { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 };
    }
    setPointerCapture(): void {}
    releasePointerCapture(): void {}
}

const PALETTE: ScenePalette = {
    text: "#ffffff",
    muted: "#888888",
    border: "#333333",
    surface: "#111111",
    primary: "#3B82F6",
    cyan: "#22D3EE",
    purple: "#A855F7",
    success: "#10B981",
    warning: "#F59E0B",
    error: "#EF4444",
    selected: "#FFFFFF",
};

function makeScene() {
    const canvas = new FakeCanvas();
    const size = new Vector2(0, 0);
    const renderer = {
        domElement: canvas,
        capabilities: { isWebGL2: true },
        info: { render: { calls: 0, triangles: 0, frame: 0 }, memory: { geometries: 0, textures: 0 } },
        setPixelRatio: vi.fn(),
        setSize: vi.fn((w: number, h: number) => size.set(w, h)),
        getSize: (v: Vector2) => v.copy(size),
        render: vi.fn(),
        dispose: vi.fn(),
        forceContextLoss: vi.fn(),
    };
    const picks: (string | null)[] = [];
    const scene = new InferenceScene(renderer as unknown as WebGLRenderer, PALETTE, { reducedMotion: true, onPick: (id) => picks.push(id) });
    const inner = scene as unknown as { root: Object3D; camera: PerspectiveCamera };
    return { scene, renderer, picks, root: () => inner.root, camera: () => inner.camera };
}

interface Seen {
    objects: Map<Object3D, string>;
    geometries: Set<BufferGeometry>;
    materials: Set<Material>;
}

/** Every object under the root that is not a frame of the link, with where it stands and whether it is drawn. */
function pipeline(root: Object3D): Seen {
    const seen: Seen = { objects: new Map(), geometries: new Set(), materials: new Set() };
    root.traverse((o) => {
        if (o === root || o.userData.linkFrame === true) {
            return;
        }
        seen.objects.set(o, JSON.stringify([o.position.toArray(), o.scale.toArray(), o.quaternion.toArray(), o.visible]));
        const mesh = o as Mesh;
        if (mesh.geometry) {
            seen.geometries.add(mesh.geometry);
        }
        const m = mesh.material as Material | Material[] | undefined;
        for (const x of Array.isArray(m) ? m : m ? [m] : []) {
            seen.materials.add(x);
        }
    });
    return seen;
}

const frames = (root: Object3D): Object3D[] => {
    const out: Object3D[] = [];
    root.traverse((o) => {
        if (o.userData.linkFrame === true) {
            out.push(o);
        }
    });
    return out;
};

let geometryDispose: ReturnType<typeof vi.spyOn>;
let materialDispose: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("window", { devicePixelRatio: 1 });
    vi.stubGlobal("requestAnimationFrame", (cb: (t: number) => void) => setTimeout(() => cb(performance.now()), 16) as unknown as number);
    vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
    geometryDispose = vi.spyOn(BufferGeometry.prototype, "dispose").mockImplementation(() => undefined);
    materialDispose = vi.spyOn(Material.prototype, "dispose").mockImplementation(() => undefined);
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe("3D Inference scene: the frames around the linked plane", () => {
    function shown() {
        const h = makeScene();
        const model = linked();
        h.scene.setActive(true);
        h.scene.update(model, null);
        vi.advanceTimersByTime(300);
        return { ...h, model };
    }

    it("marks nothing until a plane is linked", () => {
        const h = shown();
        expect(frames(h.root())).toEqual([]);
        expect(h.scene.linkedPlane).toBeNull();
    });

    it("puts two frames of different sizes around the linked plane", () => {
        const h = shown();
        const id = planeOf(h.model, 12);
        h.scene.setLinked(id);
        expect(h.scene.linkedPlane).toBe(id);
        const drawn = frames(h.root());
        expect(drawn).toHaveLength(2);
        expect(drawn[0]!.position.toArray()).toEqual(drawn[1]!.position.toArray());
        expect(drawn[1]!.scale.x).toBeGreaterThan(drawn[0]!.scale.x);
        expect(drawn[1]!.scale.y).toBeGreaterThan(drawn[0]!.scale.y);
        // Another plane: the same two frames, moved along the row of planes.
        const x = drawn[0]!.position.x;
        h.scene.setLinked(planeOf(h.model, 20));
        expect(frames(h.root())).toEqual(drawn);
        expect(drawn[0]!.position.x).not.toBe(x);
    });

    it("a focus change alone redraws no pipeline geometry", () => {
        const h = shown();
        const before = pipeline(h.root());
        const camera = JSON.stringify([h.camera().position.toArray(), h.camera().quaternion.toArray()]);
        expect(before.objects.size).toBeGreaterThan(28);
        geometryDispose.mockClear();
        materialDispose.mockClear();
        for (const layer of [12, 3, 27]) {
            h.scene.setLinked(planeOf(h.model, layer));
            vi.advanceTimersByTime(300);
        }
        h.scene.setLinked(null);
        vi.advanceTimersByTime(300);
        h.scene.setLinked(planeOf(h.model, 5));
        vi.advanceTimersByTime(300);
        const after = pipeline(h.root());
        // The same objects, where they were, with the geometries and materials they had.
        expect([...after.objects.keys()]).toEqual([...before.objects.keys()]);
        expect([...after.objects.values()]).toEqual([...before.objects.values()]);
        expect([...after.geometries].filter((g) => !before.geometries.has(g))).toEqual([]);
        expect([...after.materials].filter((m) => !before.materials.has(m))).toEqual([]);
        expect(geometryDispose).not.toHaveBeenCalled();
        // The camera did not move and nothing was picked.
        expect(JSON.stringify([h.camera().position.toArray(), h.camera().quaternion.toArray()])).toBe(camera);
        expect(h.picks).toEqual([]);
    });

    it("leaves the selection where it is, and the selection leaves the frames", () => {
        const h = shown();
        const selected = planeOf(h.model, 4);
        h.scene.update(h.model, selected);
        vi.advanceTimersByTime(300);
        const before = pipeline(h.root());
        h.scene.setLinked(planeOf(h.model, 12));
        vi.advanceTimersByTime(300);
        expect([...pipeline(h.root()).objects.values()]).toEqual([...before.objects.values()]);
        const linkedAt = frames(h.root()).map((f) => f.position.toArray());
        h.scene.update(h.model, planeOf(h.model, 9));
        vi.advanceTimersByTime(300);
        expect(frames(h.root()).map((f) => f.position.toArray())).toEqual(linkedAt);
        expect(h.scene.linkedPlane).toBe(planeOf(h.model, 12));
    });

    it("draws a structure plane as its outline only, and still picks it", () => {
        const h = shown();
        const fills: Mesh[] = [];
        h.root().traverse((o) => {
            if ((o as Mesh).isMesh && h.model.layers.some((l) => l.id === o.userData.entityId)) {
                fills.push(o as Mesh);
            }
        });
        expect(fills).toHaveLength(28);
        expect(fills.every((f) => !f.visible)).toBe(true);
    });

    it("removes the frames when the link is cleared and when its plane goes away", () => {
        const h = shown();
        h.scene.setLinked(planeOf(h.model, 12));
        h.scene.setLinked(null);
        expect(frames(h.root())).toEqual([]);
        expect(h.scene.linkedPlane).toBeNull();
        h.scene.setLinked(planeOf(h.model, 12));
        expect(frames(h.root())).toHaveLength(2);
        // The model file is no longer in view: no structure planes, no plane to frame.
        h.scene.update(derivePipeline([load("m", { total_layers: 28 })]), null);
        vi.advanceTimersByTime(300);
        expect(frames(h.root())).toEqual([]);
        expect(h.scene.linkedPlane).toBeNull();
    });

    it("draws the frames on activation when the link was set while the tab was hidden", () => {
        const h = makeScene();
        const model = linked();
        h.scene.update(model, null);
        h.scene.setLinked(planeOf(model, 12));
        expect(frames(h.root())).toEqual([]);
        h.scene.setActive(true);
        vi.advanceTimersByTime(300);
        expect(frames(h.root())).toHaveLength(2);
        expect(h.scene.linkedPlane).toBe(planeOf(model, 12));
    });
});
