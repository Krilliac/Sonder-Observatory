/**
 * The models 3D Inference derives for the linked focus, and the outline-only "structure" planes a linked model
 * gets from its layer count. SYNTHETIC: every event is written out here.
 *
 * The first block holds the derived model to what it was before the linked focus (commit 868b60a): the recordings
 * it reads have no `total_layers` and no X-ray events, and everything the view drew from them is the same.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { derivePipeline, layerOfModel, MAX_STRUCTURE_LAYERS } from "../../src/inference3d/derive";
import { deepSyntheticFixture, ollamaPoolFixture } from "../../src/inference3d/fixtures";
import type { PipelineModel } from "../../src/inference3d/model";
import { layoutScene } from "../../src/inference3d/scene";
import type { ObservatoryEvent } from "../../src/protocol/events";
import { tupleKey } from "../../src/query/identity";
import { streamKey } from "../../src/replay/order";
import { makeEvent } from "../helpers";

// ------------------------------------------------------------------ unchanged without total_layers

/** The fields the linked focus added: a list of loaded models and its links, and three fields per layer. */
const ADDED_MODEL_FIELDS = ["models", "modelLinks", "modelLinkAmbiguous", "memoryPresent"] as const;
const ADDED_LAYER_FIELDS = ["model", "modelInstanceId", "structure"] as const;

/** The model as JSON, as the baseline was written (maps as entry lists), without the added fields. */
function before(model: PipelineModel): unknown {
    const plain = JSON.parse(JSON.stringify(model, (_key, value: unknown) => (value instanceof Map ? [...value.entries()] : value))) as Record<string, unknown>;
    for (const field of ADDED_MODEL_FIELDS) {
        expect(plain, field).toHaveProperty(field);
        delete plain[field];
    }
    for (const layer of plain.layers as Record<string, unknown>[]) {
        for (const field of ADDED_LAYER_FIELDS) {
            expect(layer, field).toHaveProperty(field);
            delete layer[field];
        }
    }
    return plain;
}

const baseline = JSON.parse(readFileSync(new URL("./golden/derive-868b60a.json", import.meta.url), "utf8")) as Record<string, unknown>;
const recording = readFileSync(new URL("../fixtures/sonder-inference-912503a.jsonl", import.meta.url), "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as ObservatoryEvent);

describe("derivePipeline without total_layers: the model of commit 868b60a", () => {
    it.each([
        ["ollamaPool", ollamaPoolFixture()],
        ["deepSynthetic", deepSyntheticFixture()],
        ["inferenceRecording", recording],
    ] as const)("%s is deep-equal to the baseline apart from the added fields", (name, events) => {
        const model = derivePipeline(events);
        expect(Object.keys(baseline)).toContain(name);
        expect(before(model)).toEqual(baseline[name]);
        // Nothing is linked and no plane is drawn from a layer count.
        expect(model.modelLinks.every((m) => m === null)).toBe(true);
        expect(model.modelLinkAmbiguous).toBeNull();
        expect(model.memoryPresent).toBe(false);
        expect(model.layers.some((l) => l.structure)).toBe(false);
    });

    it("the baseline is not empty: it has requests, layers and a loaded model's recording", () => {
        const deep = baseline.deepSynthetic as { layers: unknown[]; requests: unknown[]; stages: unknown[] };
        expect(deep.layers.length).toBe(8);
        expect(deep.requests.length).toBe(2);
        expect(deep.stages.length).toBe(6);
        expect((baseline.ollamaPool as { requests: unknown[] }).requests.length).toBeGreaterThan(4);
        expect(recording.some((e) => e.event_type === "model.load.completed")).toBe(true);
    });

    it("layer events that name no model keep the layer id of (stream, index)", () => {
        const events = deepSyntheticFixture();
        const model = derivePipeline(events);
        const stream = streamKey(events.find((e) => e.event_type.startsWith("backend.layer."))!);
        expect(model.layers.map((l) => l.id)).toEqual(Array.from({ length: 8 }, (_, i) => tupleKey("layer", stream, String(i))));
        // They are still told to belong to the loaded model, by the model instance ID they carry.
        expect(model.models.map((m) => m.name)).toEqual(["synthetic-tiny-8l"]);
        expect(model.layers.every((l) => l.model === null && layerOfModel(l, model.models[0]!))).toBe(true);
    });
});

// ------------------------------------------------------------------ hand-written events

const SI: ObservatoryEvent["producer"] = { name: "sonder-inference", version: "0.3.0", node_id: "host", instance_id: "tel-a", role: "inference" };
const XRAY: ObservatoryEvent["producer"] = { name: "sonder-xray", version: "0.2.0", node_id: "host", instance_id: "xr-1", role: "system" };

let clock = 0;
function ev(type: string, producer: ObservatoryEvent["producer"], attributes: Record<string, unknown>, extra: Partial<ObservatoryEvent> = {}): ObservatoryEvent {
    clock += 1;
    return makeEvent({ event_id: `${producer.instance_id}-${clock}`, sequence: clock, mono_ns: clock * 1_000_000, event_type: type, producer, attributes, ...extra });
}

const load = (model: string, attributes: Record<string, unknown> = {}, id: string | null = `mdl-${model}`, producer = SI): ObservatoryEvent =>
    ev("model.load.completed", producer, { model, ...attributes }, id === null ? {} : { model_instance_id: id });
const mapped = (siModel: string | null, extra: Record<string, unknown> = {}, id?: string, mapping = 1): ObservatoryEvent =>
    ev("xray.model.mapped", XRAY, { model: `file-${mapping}`, model_file: `file-${mapping}.gguf`, mapping, ...(siModel === null ? {} : { si_model: siModel }), ...extra }, id === undefined ? {} : { model_instance_id: id });
const timing = (layer: number, attributes: Record<string, unknown> = {}, id?: string, producer = SI): ObservatoryEvent =>
    ev("backend.layer.timing", producer, { layer_index: layer, duration_ms: 1.5, ...attributes }, id === undefined ? {} : { model_instance_id: id });

const structure = (m: PipelineModel) => m.layers.filter((l) => l.structure);

describe("derivePipeline: loaded models and structure planes", () => {
    it("a linked model with total_layers 28 gives 28 structure layers and a layers stage", () => {
        const events = [load("m", { total_layers: 28 }), mapped("m", { si_instance_id: "tel-a" })];
        const model = derivePipeline(events);
        expect(model.models).toHaveLength(1);
        expect(model.models[0]).toMatchObject({ name: "m", nodeId: "host", synthetic: false, instance: "tel-a", modelInstanceId: "mdl-m", totalLayers: 28, evidence: [events[0]!.event_id] });
        expect(model.modelLinks).toEqual(["identity"]);
        expect(model.memoryPresent).toBe(true);
        expect(model.hasLayers).toBe(true);
        expect(model.stages.map((s) => s.id)).toEqual(["route", "queue", "prefill", "layers", "decode", "output"]);
        expect(model.layers).toHaveLength(28);
        expect(model.layers.map((l) => l.layer)).toEqual(Array.from({ length: 28 }, (_, i) => i));
        const stream = model.models[0]!.stream;
        for (const l of model.layers) {
            expect(l).toMatchObject({ structure: true, model: "m", modelInstanceId: "mdl-m", stream, layerCount: 28, events: 0, lastDurationMs: null, totalDurationMs: 0, activationRms: null, ratePerSec: 0 });
            expect(l.id).toBe(tupleKey("layer", stream, "mdl-m", String(l.layer)));
            // A structure plane's evidence is the load that reported the layer count.
            expect(l.evidence).toEqual([events[0]!.event_id]);
        }
        // The layers stage has no events: nothing was timed.
        expect(model.stages.find((s) => s.id === "layers")).toMatchObject({ events: 0, ratePerSec: 0 });
    });

    it("draws nothing new for a model no model file names: the recording is as it was", () => {
        const withCount = derivePipeline([load("m", { total_layers: 28 })]);
        expect(withCount.layers).toEqual([]);
        expect(withCount.hasLayers).toBe(false);
        expect(withCount.stages.map((s) => s.id)).toEqual(["route", "queue", "prefill", "decode", "output"]);
        expect(withCount.modelLinks).toEqual([null]);
        expect(withCount.memoryPresent).toBe(false);
        // A model file that names no Sonder Inference model, or another one, links nothing either.
        for (const named of [null, "other"]) {
            const model = derivePipeline([load("m", { total_layers: 28 }), mapped(named)]);
            expect(model.layers).toEqual([]);
            expect(model.modelLinks).toEqual([null]);
            expect(model.memoryPresent).toBe(true);
        }
    });

    it("a load without total_layers gives the same model as before, also when it is linked", () => {
        const without = derivePipeline([load("m"), mapped("m")]);
        expect(without.models[0]).toMatchObject({ totalLayers: null });
        expect(without.modelLinks).toEqual(["name"]);
        expect(without.layers).toEqual([]);
        expect(without.hasLayers).toBe(false);
        expect(without.stages.map((s) => s.id)).toEqual(["route", "queue", "prefill", "decode", "output"]);
        // Not a count: zero, a fraction, a string and a count too large to draw give no planes.
        for (const total of [0, -3, 2.5, "28", MAX_STRUCTURE_LAYERS + 1]) {
            expect(derivePipeline([load("m", { total_layers: total }), mapped("m")]).layers, String(total)).toEqual([]);
        }
        expect(derivePipeline([load("m", { total_layers: MAX_STRUCTURE_LAYERS }), mapped("m")]).layers).toHaveLength(MAX_STRUCTURE_LAYERS);
    });

    it("timing that names the model replaces the structure planes of that model only", () => {
        const events = [
            load("a", { total_layers: 4 }),
            load("b", { total_layers: 3 }),
            mapped("a", {}, undefined, 1),
            mapped("b", {}, undefined, 2),
            timing(2, { model: "a" }, "mdl-a"),
        ];
        const model = derivePipeline(events);
        const stream = model.models[0]!.stream;
        const ofA = model.layers.filter((l) => layerOfModel(l, model.models.find((m) => m.name === "a")!));
        const ofB = model.layers.filter((l) => layerOfModel(l, model.models.find((m) => m.name === "b")!));
        expect(ofA.map((l) => [l.layer, l.structure, l.events])).toEqual([[2, false, 1]]);
        expect(ofA[0]!.id).toBe(tupleKey("layer", stream, "mdl-a", "2"));
        expect(ofB.map((l) => [l.layer, l.structure])).toEqual([[0, true], [1, true], [2, true]]);
        expect(model.layers).toHaveLength(4);
    });

    it("draws a model's structure planes only when all of them fit the layer bound, and counts the ones left out", () => {
        const events = [load("a", { total_layers: 3 }), load("b", { total_layers: 2 }), mapped("a", {}, undefined, 1), mapped("b", {}, undefined, 2)];
        // Four planes of room: all three of a, and none of b (not its first one, which would read as a 1-layer model).
        const model = derivePipeline(events, { maxLayers: 4 });
        expect(model.layers.map((l) => `${l.model}:${l.layer}`)).toEqual(["a:0", "a:1", "a:2"]);
        expect(model.omittedLayers).toBe(2);
        expect(model.models.map((m) => m.totalLayers)).toEqual([3, 2]);
        const none = derivePipeline(events, { maxLayers: 2 });
        expect(none.layers.map((l) => `${l.model}:${l.layer}`)).toEqual(["b:0", "b:1"]);
        expect(none.omittedLayers).toBe(3);
        const all = derivePipeline(events, { maxLayers: 5 });
        expect(all.layers).toHaveLength(5);
        expect(all.omittedLayers).toBeUndefined();
    });

    it("two models on one stream keep separate plane runs", () => {
        const events = [load("a", { total_layers: 3 }), load("b", { total_layers: 2 }), mapped("a", {}, undefined, 1), mapped("b", {}, undefined, 2)];
        const model = derivePipeline(events);
        expect(model.layers.map((l) => `${l.model}:${l.layer}`)).toEqual(["a:0", "a:1", "a:2", "b:0", "b:1"]);
        expect(new Set(model.layers.map((l) => l.id)).size).toBe(5);
        const planes = layoutScene(model).planes.filter((p) => p.stage === "layers");
        expect(planes.map((p) => p.label)).toEqual(["L0 · a", "L1 · a", "L2 · a", "L0 · b", "L1 · b"]);
        // One gap between the two runs.
        const xs = planes.map((p) => p.x);
        expect(xs[3]! - xs[2]!).toBeCloseTo(2 * (xs[1]! - xs[0]!), 9);
        // Timing that names each model keeps them apart as well, where the layer index is the same.
        const timed = derivePipeline([...events, timing(1, { model: "a" }, "mdl-a"), timing(1, { model: "b" }, "mdl-b")]);
        expect(timed.layers.map((l) => `${l.model}:${l.layer}:${l.structure}`)).toEqual(["a:1:false", "b:1:false"]);
    });

    it("timing without a model keeps the old layer id and leaves its stream's models without structure planes", () => {
        const events = [load("m", { total_layers: 6 }, null), mapped("m"), timing(3)];
        const model = derivePipeline(events);
        const stream = model.models[0]!.stream;
        expect(model.layers.map((l) => l.id)).toEqual([tupleKey("layer", stream, "3")]);
        expect(model.layers[0]).toMatchObject({ model: null, modelInstanceId: null, structure: false, events: 1 });
    });

    it("timing that carries the model instance ID alone belongs to the loaded model, under the old layer id", () => {
        const events = [load("m", { total_layers: 6 }), mapped("m"), timing(3, {}, "mdl-m")];
        const model = derivePipeline(events);
        expect(model.layers).toHaveLength(1);
        expect(model.layers[0]).toMatchObject({ model: null, modelInstanceId: "mdl-m", structure: false });
        expect(model.layers[0]!.id).toBe(tupleKey("layer", model.models[0]!.stream, "3"));
        expect(layerOfModel(model.layers[0]!, model.models[0]!)).toBe(true);
    });

    it("a reload (unload, then a load under another model instance ID) replaces the model and the planes its timing named", () => {
        const first = [load("m", { total_layers: 4 }, "mdl-1"), mapped("m"), timing(0, { model: "m" }, "mdl-1")];
        expect(derivePipeline(first).layers.map((l) => l.structure)).toEqual([false]);
        const unload = ev("model.unload", SI, { model: "m" }, { model_instance_id: "mdl-1" });
        const reloaded = derivePipeline([...first, unload, load("m", { total_layers: 5 }, "mdl-2")]);
        expect(reloaded.models.map((m) => [m.name, m.modelInstanceId, m.totalLayers])).toEqual([["m", "mdl-2", 5]]);
        expect(reloaded.layers.map((l) => [l.layer, l.structure, l.modelInstanceId])).toEqual([0, 1, 2, 3, 4].map((i) => [i, true, "mdl-2"]));
        // A repeated report of the same load changes nothing.
        const repeated = derivePipeline([...first, load("m", { total_layers: 4 }, "mdl-1")]);
        expect(repeated.models).toHaveLength(1);
        expect(repeated.layers.map((l) => l.structure)).toEqual([false]);
    });

    it("an unloaded model has no row and no planes", () => {
        const events = [load("m", { total_layers: 4 }), mapped("m"), ev("model.unload", SI, { model: "m" })];
        const model = derivePipeline(events);
        expect(model.models).toEqual([]);
        expect(model.layers).toEqual([]);
        // At a cursor before the unload it is there.
        expect(derivePipeline(events.slice(0, 2)).layers).toHaveLength(4);
    });

    it("a model whose load is not in view is known from the timing that names it", () => {
        const model = derivePipeline([timing(1, { model: "m" }, "mdl-m"), mapped("m", {}, "mdl-m")]);
        expect(model.models.map((m) => [m.name, m.totalLayers, m.modelInstanceId])).toEqual([["m", null, "mdl-m"]]);
        expect(model.modelLinks).toEqual(["identity"]);
        expect(model.layers.map((l) => l.structure)).toEqual([false]);
    });

    it("the same name twice: told apart by producer, ambiguous by name alone, never across nodes or the synthetic flag", () => {
        const other = { ...SI, instance_id: "tel-b" };
        const two = [load("m", { total_layers: 2 }), load("m", { total_layers: 3 }, "mdl-m-b", other)];
        // X-ray names the producer: one link.
        const told = derivePipeline([...two, mapped("m", { si_instance_id: "tel-b" })]);
        expect(told.modelLinks).toEqual([null, "identity"]);
        expect(structure(told)).toHaveLength(3);
        expect(told.modelLinkAmbiguous).toBeNull();
        // X-ray gives the name alone: no link, and the number of models of that name.
        const byName = derivePipeline([...two, mapped("m")]);
        expect(byName.modelLinks).toEqual([null, null]);
        expect(byName.modelLinkAmbiguous).toEqual({ name: "m", count: 2 });
        expect(byName.layers).toEqual([]);
        // Another node, and a synthetic producer beside a measured one, never link.
        const elsewhere = derivePipeline([load("m", { total_layers: 2 }, "mdl-m", { ...SI, node_id: "node-2" }), mapped("m")]);
        expect(elsewhere.modelLinks).toEqual([null]);
        const synthetic = derivePipeline([load("m", { total_layers: 2 }, "mdl-m", { ...SI, synthetic: true }), mapped("m")]);
        expect(synthetic.modelLinks).toEqual([null]);
        expect(synthetic.layers).toEqual([]);
    });

    it("the cursor decides: before the model file is linked nothing is drawn", () => {
        const events = [load("m", { total_layers: 4 }), mapped("m")];
        expect(derivePipeline(events, { nowNs: events[0]!.mono_ns }).layers).toEqual([]);
        expect(derivePipeline(events, { nowNs: events[1]!.mono_ns }).layers).toHaveLength(4);
    });
});
