import { describe, expect, it } from "vitest";
import {
    createLoadedModels,
    createMemoryLinks,
    FocusLink,
    inferenceLinks,
    loadedModels,
    matchFocus,
    memoryLayerTarget,
    namesakes,
    sameFocus,
    type Focus,
    type FocusModel,
} from "../../src/focus/focus";
import type { ObservatoryEvent } from "../../src/protocol/events";
import { streamKey } from "../../src/replay/order";

// SYNTHETIC: every identity and event here is written out by hand; no recording is read.

function model(extra: Partial<FocusModel> = {}): FocusModel {
    return { node: "host", synthetic: true, instance: "si-1", modelInstanceId: "mi-1", name: "qwen", ...extra };
}

function focus(layer: number | null, from: Focus["from"] = "inference", extra: Partial<FocusModel> = {}): Focus {
    return { model: model(extra), layer, from };
}

let seq = 0;
function event(type: string, attributes: Record<string, unknown>, extra: Partial<ObservatoryEvent> = {}, producer: Partial<ObservatoryEvent["producer"]> = {}): ObservatoryEvent {
    seq += 1;
    const base = {
        schema_version: "1.0",
        event_id: `ev-${seq}`,
        event_type: type,
        timestamp_ns: seq * 1000,
        sequence: seq,
        producer: { name: "sonder-inference", version: "0.0.0", node_id: "host", instance_id: "si-1", synthetic: true, ...producer },
        attributes,
        ...extra,
    };
    return base as unknown as ObservatoryEvent;
}

const load = (name: string, attributes: Record<string, unknown> = {}, extra: Partial<ObservatoryEvent> = {}, producer: Partial<ObservatoryEvent["producer"]> = {}): ObservatoryEvent =>
    event("model.load.completed", { model: name, ...attributes }, extra, producer);

const xray = (type: string, attributes: Record<string, unknown>, extra: Partial<ObservatoryEvent> = {}): ObservatoryEvent =>
    event(type, attributes, extra, { name: "sonder-xray", instance_id: "xr-1" });

describe("matchFocus: which model a focus is on", () => {
    it("matches by the producer instance when both sides have one", () => {
        expect(matchFocus(model(), [model({ instance: "si-2" }), model()])).toEqual({ index: 1, match: "identity" });
    });

    it("matches by the model instance ID when a side has no producer instance", () => {
        expect(matchFocus(model({ instance: null }), [model({ modelInstanceId: "mi-9" }), model()])).toEqual({ index: 1, match: "identity" });
    });

    it("takes the same producer instance as the same model although the model instance IDs differ (a reload)", () => {
        // The producer instance decides where both sides have one; the rule of `resolveLoads` (src/xray3d/placement.ts).
        expect(matchFocus(model(), [model({ modelInstanceId: "mi-2" })])).toEqual({ index: 0, match: "identity" });
    });

    it("is a link by name when the IDs cannot be compared", () => {
        expect(matchFocus(model({ instance: null, modelInstanceId: null }), [model()])).toEqual({ index: 0, match: "name" });
    });

    it("never matches across nodes or across the synthetic flag", () => {
        const loose = model({ instance: null, modelInstanceId: null });
        expect(matchFocus(loose, [model({ node: "host-2" })])).toEqual({ index: -1, match: null });
        expect(matchFocus(loose, [model({ synthetic: false })])).toEqual({ index: -1, match: null });
    });

    it("is no match when the IDs both sides have differ, although the name is the same", () => {
        expect(matchFocus(model(), [model({ instance: "si-2" })])).toEqual({ index: -1, match: null });
        expect(matchFocus(model({ instance: null }), [model({ modelInstanceId: "mi-2" })])).toEqual({ index: -1, match: null });
    });

    it("is ambiguous, and links nothing, when two models carry the name and no ID decides", () => {
        const loose = model({ instance: null, modelInstanceId: null });
        const two = [model({ instance: "si-1" }), model({ instance: "si-2" })];
        expect(matchFocus(loose, two)).toEqual({ index: -1, match: "ambiguous" });
        expect(namesakes(loose, two)).toBe(2);
    });

    it("lets one match by ID win over a namesake that has no ID", () => {
        expect(matchFocus(model({ instance: null }), [model({ instance: null, modelInstanceId: null }), model()])).toEqual({ index: 1, match: "identity" });
    });

    it("finds nothing among no candidates and among other names", () => {
        expect(matchFocus(model(), [])).toEqual({ index: -1, match: null });
        expect(matchFocus(model(), [model({ name: "llama" })])).toEqual({ index: -1, match: null });
    });
});

describe("FocusLink: the one shared focus", () => {
    it("starts empty at revision 0", () => {
        const link = new FocusLink();
        expect(link.get()).toBeNull();
        expect(link.revision).toBe(0);
    });

    it("raises the revision once per change and not for the same focus again", () => {
        const link = new FocusLink();
        link.set(focus(12));
        expect(link.revision).toBe(1);
        expect(link.get()).toEqual(focus(12));
        link.set(focus(12));
        expect(link.revision).toBe(1);
        link.set(focus(13));
        expect(link.revision).toBe(2);
        link.set(focus(13, "memory"));
        expect(link.revision).toBe(3);
        link.set(null);
        expect(link.revision).toBe(4);
        expect(link.get()).toBeNull();
        link.set(null);
        expect(link.revision).toBe(4);
    });

    it("tells two focuses apart by layer, by the tab that set them and by model", () => {
        expect(sameFocus(focus(1), focus(1))).toBe(true);
        expect(sameFocus(focus(1), focus(2))).toBe(false);
        expect(sameFocus(focus(1), focus(null))).toBe(false);
        expect(sameFocus(focus(1), focus(1, "memory"))).toBe(false);
        expect(sameFocus(focus(1), focus(1, "inference", { modelInstanceId: "mi-2" }))).toBe(false);
        expect(sameFocus(null, null)).toBe(true);
        expect(sameFocus(focus(1), null)).toBe(false);
    });
});

describe("memoryLayerTarget: where a layer of the linked model is in 3D Memory", () => {
    it("is the layer itself with a tensor list", () => {
        for (const n of [0, 12, 31]) {
            expect(memoryLayerTarget({ mode: "tensors", layerBucket: 1, layerCount: 32 }, n)).toEqual({ slot: n, from: n, to: n });
        }
    });

    it("is the layer cell that contains it when cells hold several layers", () => {
        const cells = { mode: "layers" as const, layerBucket: 4, layerCount: 32 };
        expect(memoryLayerTarget(cells, 13)).toEqual({ slot: 3, from: 12, to: 15 });
        expect(memoryLayerTarget(cells, 12)).toEqual({ slot: 3, from: 12, to: 15 });
        expect(memoryLayerTarget(cells, 0)).toEqual({ slot: 0, from: 0, to: 3 });
    });

    it("ends the last cell at the model's last layer", () => {
        expect(memoryLayerTarget({ mode: "layers", layerBucket: 4, layerCount: 30 }, 29)).toEqual({ slot: 7, from: 28, to: 29 });
        expect(memoryLayerTarget({ mode: "layers", layerBucket: 1, layerCount: 3 }, 2)).toEqual({ slot: 2, from: 2, to: 2 });
    });

    it("is nothing for a layer the model does not have", () => {
        expect(memoryLayerTarget({ mode: "tensors", layerBucket: 1, layerCount: 32 }, 32)).toBeNull();
        expect(memoryLayerTarget({ mode: "layers", layerBucket: 4, layerCount: 32 }, 40)).toBeNull();
        expect(memoryLayerTarget({ mode: "tensors", layerBucket: 1, layerCount: 32 }, -1)).toBeNull();
        expect(memoryLayerTarget({ mode: "tensors", layerBucket: 1, layerCount: 32 }, 1.5)).toBeNull();
    });

    it("is nothing for a model with nothing to show", () => {
        expect(memoryLayerTarget({ mode: "none", layerBucket: 1, layerCount: 0 }, 0)).toBeNull();
    });
});

describe("the models Sonder Inference has loaded, read from the events", () => {
    it("reads a load's identity and its layer count", () => {
        const e = load("qwen", { total_layers: 32 }, { model_instance_id: "mi-1" });
        expect(loadedModels([e])).toEqual([
            { stream: streamKey(e), node: "host", synthetic: true, instance: "si-1", modelInstanceId: "mi-1", name: "qwen", totalLayers: 32, evidence: [e.event_id] },
        ]);
    });

    it("has no layer count for a load that reports none, or one that is not a count", () => {
        expect(loadedModels([load("qwen")])[0]!.totalLayers).toBeNull();
        expect(loadedModels([load("qwen", { total_layers: 0 })])[0]!.totalLayers).toBeNull();
        expect(loadedModels([load("qwen", { total_layers: "32" })])[0]!.totalLayers).toBeNull();
        expect(loadedModels([load("qwen", { total_layers: 3.5 })])[0]!.totalLayers).toBeNull();
    });

    it("replaces a model when its name is loaded again under another model instance ID", () => {
        const first = load("qwen", { total_layers: 32 }, { model_instance_id: "mi-1" });
        const again = load("qwen", {}, { model_instance_id: "mi-2" });
        const models = createLoadedModels();
        models.load(first, streamKey(first));
        const change = models.load(again, streamKey(again));
        expect(change.dropped?.modelInstanceId).toBe("mi-1");
        expect(change.model?.modelInstanceId).toBe("mi-2");
        // The count was the other load's: the new one reported none.
        expect(models.list().map((m) => [m.modelInstanceId, m.totalLayers])).toEqual([["mi-2", null]]);
    });

    it("keeps one model for a load reported again, and bounds its evidence", () => {
        const events = Array.from({ length: 40 }, () => load("qwen", { total_layers: 8 }, { model_instance_id: "mi-1" }));
        const models = loadedModels(events);
        expect(models).toHaveLength(1);
        expect(models[0]!.evidence).toHaveLength(12);
        expect(models[0]!.evidence[0]).toBe(events[0]!.event_id);
        expect(models[0]!.evidence[11]).toBe(events[39]!.event_id);
    });

    it("drops a model on unload and reads nothing from a load that says it is not resident", () => {
        const a = load("qwen", {}, { model_instance_id: "mi-1" });
        const b = load("llama", { resident: false }, { model_instance_id: "mi-2" });
        const gone = event("model.unload", { model: "qwen" });
        expect(loadedModels([a, b]).map((m) => m.name)).toEqual(["qwen"]);
        expect(loadedModels([a, b, gone])).toEqual([]);
    });

    it("does not bring an unloaded model back for a late timing that names it; a new load does", () => {
        const a = load("qwen", { total_layers: 8 }, { model_instance_id: "mi-1" });
        const gone = event("model.unload", { model: "qwen" });
        const late = event("backend.layer.timing", { model: "qwen", layer_index: 3 }, { model_instance_id: "mi-1" });
        expect(loadedModels([a, gone, late])).toEqual([]);
        const models = createLoadedModels();
        models.load(a, streamKey(a));
        models.unload(gone, streamKey(gone));
        expect(models.of(late, streamKey(late))).toBeNull();
        const again = load("qwen", {}, { model_instance_id: "mi-2" });
        expect(loadedModels([a, gone, late, again, late]).map((m) => m.modelInstanceId)).toEqual(["mi-2"]);
    });

    it("keeps the models of two producers apart", () => {
        const a = load("qwen", {}, {}, { instance_id: "si-1" });
        const b = load("qwen", {}, {}, { instance_id: "si-2" });
        expect(loadedModels([a, b]).map((m) => m.instance).sort()).toEqual(["si-1", "si-2"]);
    });

    it("knows a model from a layer timing that names it when its load is out of view", () => {
        const timing = event("backend.layer.timing", { model: "qwen", layer: 3 }, { model_instance_id: "mi-1" });
        const models = loadedModels([timing]);
        expect(models.map((m) => [m.name, m.totalLayers, m.modelInstanceId])).toEqual([["qwen", null, "mi-1"]]);
    });

    it("finds the model of an event that names it by model instance ID alone", () => {
        const a = load("qwen", {}, { model_instance_id: "mi-1" });
        const models = createLoadedModels();
        models.load(a, streamKey(a));
        const byId = event("backend.layer.timing", { layer: 3 }, { model_instance_id: "mi-1" });
        const other = event("backend.layer.timing", { layer: 3 }, { model_instance_id: "mi-7" });
        const none = event("backend.layer.timing", { layer: 3 });
        expect(models.of(byId, streamKey(byId))?.name).toBe("qwen");
        expect(models.of(other, streamKey(other))).toBeNull();
        expect(models.of(none, streamKey(none))).toBeNull();
        expect(models.list()).toHaveLength(1);
    });
});

describe("the model files X-ray links, read from the events", () => {
    it("lists a model file that names a Sonder Inference model, with the identity X-ray gives", () => {
        const links = createMemoryLinks();
        expect(links.present).toBe(false);
        links.note(xray("xray.model.mapped", { model: "qwen-file", model_file: "q.gguf", mapping: 1 }));
        expect(links.present).toBe(true);
        expect(links.list()).toEqual([]);
        links.note(xray("xray.model.linked", { model: "qwen-file", model_file: "q.gguf", mapping: 1, si_model: "qwen", si_instance_id: "si-1" }, { model_instance_id: "mi-1" }));
        expect(links.list()).toEqual([{ key: "xr-1#1", node: "host", synthetic: true, instance: "si-1", modelInstanceId: "mi-1", name: "qwen" }]);
    });

    it("reads a link event without a mapping number for the mappings of that file", () => {
        const links = createMemoryLinks();
        links.note(xray("xray.model.mapped", { model: "qwen-file", model_file: "q.gguf", mapping: 1 }));
        links.note(xray("xray.model.mapped", { model: "qwen-file", model_file: "q.gguf", mapping: 2 }));
        links.note(xray("xray.model.linked", { model: "qwen-file", model_file: "q.gguf", si_model: "qwen" }));
        expect(links.list().map((l) => [l.key, l.name, l.instance])).toEqual([
            ["xr-1#1", "qwen", null],
            ["xr-1#2", "qwen", null],
        ]);
    });

    it("reads no event of another producer family", () => {
        const links = createMemoryLinks();
        links.note(load("qwen"));
        expect(links.present).toBe(false);
        expect(links.list()).toEqual([]);
    });

    it("drops an unmapped model file when the same file is mapped again", () => {
        const links = createMemoryLinks();
        links.note(xray("xray.model.mapped", { model: "qwen-file", model_file: "q.gguf", mapping: 1, si_model: "qwen" }));
        links.note(xray("xray.model.unmapped", { model: "qwen-file", model_file: "q.gguf", mapping: 1 }));
        expect(links.list().map((l) => l.key)).toEqual(["xr-1#1"]);
        links.note(xray("xray.model.mapped", { model: "qwen-file", model_file: "q.gguf", mapping: 2, si_model: "qwen" }));
        expect(links.list().map((l) => l.key)).toEqual(["xr-1#2"]);
    });
});

describe("inferenceLinks: which loaded models a model file names", () => {
    it("says how each model is linked, and that an unnamed one is not", () => {
        const models = [model(), model({ name: "llama", instance: "si-1", modelInstanceId: "mi-2" })];
        expect(inferenceLinks(models, [model({ instance: null, modelInstanceId: null })])).toEqual({ matches: ["name", null], ambiguous: null });
        expect(inferenceLinks(models, [model()])).toEqual({ matches: ["identity", null], ambiguous: null });
        expect(inferenceLinks(models, [])).toEqual({ matches: [null, null], ambiguous: null });
    });

    it("keeps a link by ID when another model file names the same model by name alone", () => {
        expect(inferenceLinks([model()], [model(), model({ instance: null, modelInstanceId: null })]).matches).toEqual(["identity"]);
    });

    it("links nothing by a name two loaded models carry, and says how many", () => {
        const models = [model({ instance: "si-1" }), model({ instance: "si-2" })];
        expect(inferenceLinks(models, [model({ instance: null, modelInstanceId: null })])).toEqual({ matches: [null, null], ambiguous: { name: "qwen", count: 2 } });
    });
});
