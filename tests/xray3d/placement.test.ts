import { describe, expect, it } from "vitest";
import type { ObservatoryEvent, Producer } from "../../src/protocol/events";
import { buildXray3dView, xray3dStamp } from "../../src/xray3d/model";
import { placementAt, tensorPlacement } from "../../src/xray3d/placement";
import { buildRows, memoryNotices, placementCellText, placementLegend, summaryText } from "../../src/xray3d/readout";
import { at, makeEvent } from "../helpers";

const si: Producer = { name: "sonder-inference", version: "test", node_id: "host", instance_id: "tel-one" };
const xr: Producer = { name: "sonder-xray", version: "0.2.0", node_id: "host", instance_id: "xr-one" };
const partial = {
    total_layers: 6,
    gpu_layers: 3,
    first_gpu_layer: 3,
    output_on_gpu: true,
    gpu_layers_requested: -1,
    offload_source: "requested",
};

function mapped(model = "demo", extra: Record<string, unknown> = {}, sequence = 0): ObservatoryEvent {
    return at(10 + sequence, "xray.model.mapped", {
        event_id: `xr-one-${sequence}`,
        sequence,
        producer: xr,
        attributes: { model, model_file: `${model}.gguf`, mapping: sequence + 1, si_model: model, layer_count: 6, ...extra },
    });
}

function load(pos: number, model: string, opt: Record<string, unknown> = partial, extra: Partial<ObservatoryEvent> = {}): ObservatoryEvent {
    return at(pos, "model.load.completed", { producer: si, attributes: { model, ...opt }, ...extra });
}

function timing(pos: number, attributes: Record<string, unknown>, modelInstanceId?: string): ObservatoryEvent {
    return at(pos, "backend.layer.timing", { producer: si, attributes, model_instance_id: modelInstanceId });
}

const block = (layer: number) => ({ from: layer, to: layer });

describe("3D Memory GPU placement at the cursor", () => {
    it("uses the latest reporting load of the linked model, including loads before X-ray attached", () => {
        const mapping = mapped();
        const first = load(1, "demo");
        const otherModel = load(11, "other", { total_layers: 4, gpu_layers: 4 });
        const reload = load(12, "demo", {
            total_layers: 6, gpu_layers: 1, first_gpu_layer: 5, output_on_gpu: false, offload_source: "observed",
        });
        const metadataOnly = load(13, "demo", {}, { attributes: { model: "demo", resident: false, total_layers: 1 } });
        const noPlacement = load(14, "demo", { duration_ms: 20 });
        const events = [first, mapping, otherModel, reload, metadataOnly, noPlacement];
        const cursor = buildXray3dView(events.slice(0, 3)).models[0]!;
        expect(cursor.placement).toMatchObject({ totalLayers: 6, gpuLayers: 3, gpuLayersRequested: -1, offloadSource: "requested" });
        expect(placementAt(cursor, block(3)).kind).toBe("gpu");
        const latest = buildXray3dView(events).models[0]!;
        expect(latest.placement).toMatchObject({ totalLayers: 6, gpuLayers: 1, gpuLayersRequested: null, offloadSource: "observed" });
        expect(placementAt(latest, block(3)).kind).toBe("cpu");
        expect(placementAt(latest, block(5)).kind).toBe("gpu");
    });

    it("keeps multiple models, SI instances and hosts separate", () => {
        const otherSI = { ...si, instance_id: "tel-two" };
        const otherHost = { ...si, node_id: "another-host" };
        const events = [
            load(1, "demo", partial),
            load(2, "other", { total_layers: 6, gpu_layers: 0 }),
            load(3, "demo", { total_layers: 6, gpu_layers: 6 }, { producer: otherSI }),
            load(4, "other", { total_layers: 6, gpu_layers: 6 }, { producer: otherHost }),
            load(5, "other", { total_layers: 6, gpu_layers: 6 }, { producer: { ...si, synthetic: true } }),
            mapped("demo", { si_instance_id: si.instance_id }),
            mapped("other", {}, 1),
        ];
        const models = buildXray3dView(events).models;
        expect(models.map((model) => [model.siModel, model.placement?.gpuLayers])).toEqual([["demo", 3], ["other", 0]]);
        expect(placementAt(models[1]!, block(5)).kind).toBe("cpu");
    });

    it("reports the known GPU fraction and NextN tail of a sampled layer bucket", () => {
        const mapping = mapped();
        const sample = at(11, "xray.residency.sample", {
            producer: { ...xr, stream: "samples" },
            attributes: { ...mapping.attributes, layer_bucket: 2, layers: [1, 1, 1], total_bytes: 3, resident_bytes: 3, resident_ratio: 1 },
        });
        const model = buildXray3dView([load(1, "demo", { ...partial, nextn_layers: 2 }), mapping, sample]).models[0]!;
        expect(model.mode).toBe("layers");
        expect(model.layerBucket).toBe(2);
        expect(placementAt(model, { from: 2, to: 3 })).toMatchObject({ kind: "mixed", gpuShare: 0.5, nextn: "none" });
        expect(placementAt(model, { from: 3, to: 4 })).toMatchObject({ kind: "gpu", gpuShare: 1, nextn: "some" });
        expect(placementAt(model, { from: 4, to: 5 }).nextn).toBe("all");
        expect(placementAt(model, { from: 4, to: 6 }).kind).toBe("unknown");
    });

    it("reports output independently of block count and leaves embeddings and unrelated cap tensors unknown", () => {
        const model = buildXray3dView([load(1, "demo", { ...partial, gpu_layers: 0, first_gpu_layer: 6 }), mapped()]).models[0]!;
        expect(placementAt(model, block(5)).gpuShare).toBe(0);
        expect(placementAt(model, "output").gpuShare).toBe(1);
        expect(placementAt(model, "embeddings").kind).toBe("unknown");
        expect(tensorPlacement(model, { layer: -1, group: "norm", name: "output_norm.weight" }).kind).toBe("gpu");
        expect(tensorPlacement(model, { layer: -1, group: "output", name: "output.weight" }).kind).toBe("gpu");
        expect(tensorPlacement(model, { layer: -1, group: "other", name: "rope_freqs.weight" }).kind).toBe("unknown");
    });

    it("keeps the reported upper bound and only exposes a pinned Inference adapter id", () => {
        const offload = { ...partial, tensor_overrides: true, split_mode: "none", main_gpu: "gpu:0", devices: ["gpu:0"] };
        const get = (options: Record<string, unknown>) => buildXray3dView([load(1, "demo", options), mapped()]).models[0]!.placement;
        expect(get(offload)).toMatchObject({ adapterId: "gpu:0", tensorOverrides: true, gpuLayers: 3 });
        expect(get({ ...offload, split_mode: "layer", main_gpu: undefined, devices: ["gpu:1"] })?.adapterId).toBe("gpu:1");
        expect(get({ ...offload, devices: ["gpu:1", "gpu:2"] })?.adapterId).toBeNull();
        expect(get({ ...offload, devices: ["gpu:1"] })?.adapterId).toBeNull();
        expect(get({ ...offload, main_gpu: "LUID-0x0", devices: ["CUDA0"] })?.adapterId).toBeNull();
    });

    it("infers a range only when a boundary field was omitted", () => {
        const get = (options: Record<string, unknown>) => buildXray3dView([load(1, "demo", options), mapped()]).models[0]!;
        expect(get({ duration_ms: 20 }).placement).toBeNull();
        expect(get({ total_layers: 6 }).placement?.numericIssues).toBeUndefined();
        expect(placementAt(get({ total_layers: 6 }), block(0)).kind).toBe("unknown");
        expect(placementAt(get({ total_layers: 6 }), "output").kind).toBe("unknown");
        expect(get({ total_layers: 6, gpu_layers: 3 }).placement).toMatchObject({ gpuLayers: 3, firstGpuLayer: 3 });
        expect(get({ total_layers: 6, first_gpu_layer: 3 }).placement).toMatchObject({ gpuLayers: 3, firstGpuLayer: 3 });
        const contradiction = get({ ...partial, first_gpu_layer: 5 });
        expect(contradiction.placement).toMatchObject({ gpuLayers: null, firstGpuLayer: null, numericIssues: ["layer_range"] });
        expect(placementAt(contradiction, block(5)).kind).toBe("unknown");
    });

    it.each([
        ["first_gpu_layer", [-1, 7, 3.5, "3", null]],
        ["gpu_layers", [-1, 7, 3.5, "3", null]],
    ] as const)("rejects a supplied invalid %s while keeping independent placement facts", (field, invalidValues) => {
        for (const value of invalidValues) {
            const model = buildXray3dView([load(1, "demo", {
                ...partial, [field]: value, offload_source: "observed", split_mode: "none", main_gpu: "gpu:0",
            }), mapped()]).models[0]!;
            expect(model.placement).toMatchObject({
                totalLayers: 6, gpuLayers: null, firstGpuLayer: null, numericIssues: [field],
                outputOnGpu: true, offloadSource: "observed", splitMode: "none", adapterId: "gpu:0",
            });
            expect(placementAt(model, block(3))).toMatchObject({ kind: "unknown", gpuShare: null });
            expect(placementAt(model, "output").kind).toBe("gpu");
        }
    });

    it("keeps an invalid supplied total from reviving an earlier load's placement", () => {
        for (const total of [-1, Number.MAX_SAFE_INTEGER + 1, 6.5, "6", null]) {
            const first = load(1, "demo", partial);
            const latest = load(2, "demo", {
                ...partial, total_layers: total, nextn_layers: 2, output_on_gpu: false, offload_source: "observed", devices: ["gpu:1"],
            });
            const model = buildXray3dView([first, latest, mapped()]).models[0]!;
            expect(model.placement).toMatchObject({
                totalLayers: null, gpuLayers: null, firstGpuLayer: null, nextnLayers: null, numericIssues: ["total_layers"],
                gpuLayersRequested: -1, outputOnGpu: false, offloadSource: "observed", adapterId: "gpu:1",
            });
            expect(placementAt(model, block(5))).toMatchObject({ kind: "unknown", nextn: "none" });
            expect(placementAt(model, "output").kind).toBe("cpu");
        }
    });

    it("ignores invalid NextN and requested counts while keeping a valid block range", () => {
        const get = (opts: Record<string, unknown>) => buildXray3dView([load(1, "demo", { ...partial, ...opts }), mapped()]).models[0]!;
        for (const nextn of [-1, 0, 7, 1.5, "2", null]) {
            const model = get({ nextn_layers: nextn });
            expect(model.placement).toMatchObject({ nextnLayers: null, numericIssues: ["nextn_layers"] });
            expect(placementAt(model, block(5))).toMatchObject({ kind: "gpu", nextn: "none" });
        }
        for (const request of [-2, Number.MAX_SAFE_INTEGER + 1, 1.5, "-1", null]) {
            const model = get({ gpu_layers_requested: request, nextn_layers: 2 });
            expect(model.placement).toMatchObject({ gpuLayersRequested: null, numericIssues: ["gpu_layers_requested"] });
            expect(placementAt(model, block(5))).toMatchObject({ kind: "gpu", nextn: "all" });
        }
        expect(get({ gpu_layers_requested: 7 }).placement).toMatchObject({ gpuLayersRequested: 7 });
    });
});

describe("3D Memory deep execution", () => {
    it("requires a reported nonnegative safe integer layer index for timing", () => {
        for (const layer_index of [undefined, null, -1, 3.5, "3", Number.MAX_SAFE_INTEGER + 1]) {
            const sample = timing(11, { model: "demo", layer_index, backend_device: "CPU" });
            expect(buildXray3dView([mapped(), sample]).models[0]!.execution?.size).toBe(0);
        }
    });

    it("rejects a second producer's name-only timing when the X-ray mapping identifies the model instance", () => {
        const map = { ...mapped(), model_instance_id: "known-model-instance" };
        const gpu = timing(11, { layer_index: 3, backend_device: "Vulkan0" }, "known-model-instance");
        const other = { ...timing(12, { model: "demo", layer_index: 3, backend_device: "CPU" }), producer: { ...si, instance_id: "tel-two" } };
        expect(buildXray3dView([map, gpu, other]).models[0]!.execution?.get(3)).toEqual({
            layer: 3, device: "Vulkan0", devices: ["Vulkan0"], kind: "gpu", disagreement: false,
        });
    });

    it("accepts name-only timings from the linked producer or the current load's producer, and discards the earlier stream after reload", () => {
        const gpu = timing(11, { model: "demo", layer_index: 3, backend_device: "Vulkan0" });
        const otherProducer = { ...si, instance_id: "tel-two" };
        const cpu = { ...timing(12, { model: "demo", layer_index: 3, backend_device: "CPU" }), producer: otherProducer };
        const linked = buildXray3dView([mapped("demo", { si_instance_id: "tel-one" }), gpu, cpu]).models[0]!;
        expect(linked.execution?.get(3)?.devices).toEqual(["Vulkan0"]);
        const initial = [load(1, "demo", partial, { model_instance_id: "first" }), mapped(), gpu, cpu];
        expect(buildXray3dView(initial).models[0]!.execution?.get(3)?.devices).toEqual(["Vulkan0"]);
        const reload = load(13, "demo", partial, { model_instance_id: "second", producer: otherProducer });
        const lateOld = timing(14, { model: "demo", layer_index: 3, backend_device: "Vulkan0" });
        const newTiming = { ...timing(15, { model: "demo", layer_index: 3, backend_device: "CPU" }), producer: otherProducer };
        const after = buildXray3dView([...initial, reload, lateOld, newTiming]).models[0]!;
        expect(after.execution?.get(3)).toEqual({ layer: 3, device: "CPU", devices: ["CPU"], kind: "cpu", disagreement: true, nameOnly: true });
    });

    it("an ID-less foreign load cannot establish a producer for a known model instance", () => {
        const map = { ...mapped(), model_instance_id: "known" };
        const producerB = { ...si, instance_id: "tel-two" };
        const anonymousLoad = load(11, "demo", partial, { producer: producerB });
        const exactTiming = timing(12, { layer_index: 3, backend_device: "Vulkan0" }, "known");
        const foreignTiming = { ...timing(13, { model: "demo", layer_index: 3, backend_device: "CPU" }), producer: producerB };
        const model = buildXray3dView([map, anonymousLoad, exactTiming, foreignTiming]).models[0]!;
        expect(model.execution?.get(3)).toEqual({
            layer: 3, device: "Vulkan0", devices: ["Vulkan0"], kind: "gpu", disagreement: false,
        });
        expect(model.placement).toBeNull();
    });

    it("keeps a known producer's load when ID-less foreign loads bracket it", () => {
        const producerB = { ...si, instance_id: "tel-two" };
        const foreignOptions = { total_layers: 6, gpu_layers: 0, output_on_gpu: false, offload_source: "observed" };
        const foreignBefore = load(1, "demo", foreignOptions, { producer: producerB });
        const exactLoad = load(2, "demo", partial, { model_instance_id: "known" });
        const map = { ...mapped(), model_instance_id: "known" };
        const foreignAfter = load(11, "demo", foreignOptions, { producer: producerB });
        const exactTiming = timing(12, { model: "demo", layer_index: 3, backend_device: "Vulkan0" });
        const foreignTiming = { ...timing(13, { model: "demo", layer_index: 3, backend_device: "CPU" }), producer: producerB };
        const model = buildXray3dView([foreignBefore, exactLoad, map, foreignAfter, exactTiming, foreignTiming]).models[0]!;
        expect(model.placement).toMatchObject({ gpuLayers: 3, outputOnGpu: true, offloadSource: "requested" });
        expect(model.placement?.earlierLoad).toBeUndefined();
        expect(model.execution?.get(3)?.devices).toEqual(["Vulkan0"]);
        expect(model.execution?.get(3)?.nameOnly).toBeFalsy();
    });

    it.each([true, false])("marks placement matched by name for two anonymous model loads (known producer IDs: %s)", (hasProducerId) => {
        const producerA = { ...si, instance_id: hasProducerId ? "tel-one" : undefined };
        const producerB = { ...si, instance_id: hasProducerId ? "tel-two" : undefined };
        const first = load(1, "demo", partial, { producer: producerA });
        const second = load(2, "demo", { total_layers: 6, gpu_layers: 0 }, { producer: producerB });
        const reload = load(3, "demo", { duration_ms: 10 }, { producer: producerB });
        const cpu = { ...timing(11, { model: "demo", layer_index: 3, backend_device: "CPU" }), producer: producerB };
        const gpu = { ...timing(12, { model: "demo", layer_index: 3, backend_device: "Vulkan0" }), producer: producerA };
        const events = [first, second, reload, mapped(), cpu, ...(hasProducerId ? [gpu] : [])];
        const model = buildXray3dView(events).models[0]!;
        expect(model.placement).toMatchObject({ gpuLayers: 0, earlierLoad: true, nameOnly: true });
        expect(model.execution?.get(3)).toMatchObject({ device: "CPU", devices: ["CPU"], disagreement: false });
        // The X-ray mapping carries neither identity, so every load here joined by name. A producer ID on the
        // sample ties it to that load's producer, and nothing ties that producer to the mapping but the name.
        expect(model.execution?.get(3)?.nameOnly).toBe(true);
    });

    it("requires the linked SI producer instance even for samples with the right model ID", () => {
        const map = { ...mapped("demo", { si_instance_id: "tel-one" }), model_instance_id: "known" };
        const foreign = { ...si, instance_id: "tel-two" };
        const legacy = { ...si, instance_id: undefined };
        const foreignLoad = load(1, "demo", partial, { producer: foreign, model_instance_id: "known" });
        const legacyLoad = load(2, "demo", partial, { producer: legacy, model_instance_id: "known" });
        const gpu = { ...timing(11, { model: "demo", layer_index: 3, backend_device: "Vulkan0" }), producer: legacy, event_id: "tel-one-11" };
        const wrong = { ...timing(12, { model: "demo", layer_index: 3, backend_device: "CPU" }, "known"), producer: foreign };
        const missing = { ...timing(13, { model: "demo", layer_index: 3, backend_device: "CPU" }, "known"), producer: legacy };
        const model = buildXray3dView([foreignLoad, legacyLoad, map, gpu, wrong, missing]).models[0]!;
        expect(model.placement).toBeNull();
        expect(model.execution?.get(3)?.devices).toEqual(["Vulkan0"]);
        expect(model.execution?.get(3)?.nameOnly).toBeFalsy();
    });

    it("a foreign same-name load cannot establish a producer for a known model instance", () => {
        const map = { ...mapped(), model_instance_id: "model-one" };
        const other = { ...si, instance_id: "tel-two" };
        const foreignLoad = load(11, "demo", partial, { model_instance_id: "another-model", producer: other });
        const foreignTiming = { ...timing(12, { model: "demo", layer_index: 3, backend_device: "CPU" }), producer: other };
        const exact = timing(13, { layer_index: 3, backend_device: "Vulkan0" }, "model-one");
        for (const prefix of [[], [load(1, "demo", partial, { model_instance_id: "model-one" })]]) {
            const model = buildXray3dView([...prefix, map, foreignLoad, foreignTiming, exact]).models[0]!;
            expect(model.execution?.get(3)?.devices).toEqual(["Vulkan0"]);
            expect(!!model.placement).toBe(prefix.length > 0);
        }
    });

    it("labels attribution by model name only when no producer link, model instance or load is known", () => {
        const gpu = timing(11, { model: "demo", layer_index: 3, backend_device: "Vulkan0" });
        const model = buildXray3dView([mapped(), gpu]).models[0]!;
        expect(model.execution?.get(3)).toMatchObject({ device: "Vulkan0", nameOnly: true });
    });

    it("does not establish a load's producer instance from a shared session label", () => {
        const legacy = { name: si.name, version: si.version, node_id: si.node_id };
        const first = load(1, "demo", partial, { producer: legacy, model_instance_id: "model-one" });
        const named = { ...timing(11, { model: "demo", layer_index: 3, backend_device: "CPU" }), producer: legacy };
        const exact = { ...timing(12, { layer_index: 3, backend_device: "Vulkan0" }, "model-one"), producer: legacy };
        expect(buildXray3dView([first, mapped(), named, exact]).models[0]!.execution?.get(3)?.devices).toEqual(["Vulkan0"]);
    });

    it("does not reuse a retired model ID when the new load omitted its own ID", () => {
        const map = { ...mapped(), model_instance_id: "retired" };
        const first = load(1, "demo", partial, { model_instance_id: "retired" });
        const reload = load(11, "demo");
        const lateOld = timing(12, { model: "demo", layer_index: 3, backend_device: "CPU" }, "retired");
        const current = timing(13, { model: "demo", layer_index: 3, backend_device: "Vulkan0" });
        const model = buildXray3dView([first, map, reload, lateOld, current]).models[0]!;
        expect(model.execution?.get(3)?.devices).toEqual(["Vulkan0"]);
    });

    it("does not restore the original X-ray ID after an identified replacement and an anonymous reload", () => {
        const map = { ...mapped("demo", { si_instance_id: "tel-one" }), model_instance_id: "xray-old" };
        const replacement = load(11, "demo", partial, { model_instance_id: "replacement" });
        const reload = load(12, "demo");
        const late = timing(13, { model: "demo", layer_index: 3, backend_device: "CPU" }, "xray-old");
        const current = timing(14, { model: "demo", layer_index: 3, backend_device: "Vulkan0" });
        const model = buildXray3dView([map, replacement, reload, late, current]).models[0]!;
        expect(model.execution?.get(3)).toEqual({ layer: 3, device: "Vulkan0", devices: ["Vulkan0"], kind: "gpu", disagreement: false });
    });

    it("an ID-less reload from the linked producer retires the linked ID even when the original load predates the recording", () => {
        const map = { ...mapped("demo", { si_instance_id: "tel-one" }), model_instance_id: "old" };
        const reload = load(11, "demo");
        const lateOld = timing(12, { model: "demo", layer_index: 3, backend_device: "CPU" }, "old");
        const current = timing(13, { model: "demo", layer_index: 3, backend_device: "Vulkan0" });
        const model = buildXray3dView([map, reload, lateOld, current]).models[0]!;
        expect(model.execution?.get(3)).toEqual({ layer: 3, device: "Vulkan0", devices: ["Vulkan0"], kind: "gpu", disagreement: false });
    });

    it("an ID-less load that came before the X-ray link may be the original, so it never claims a mixed or disagreeing layer", () => {
        const map = { ...mapped("demo", { si_instance_id: "tel-one" }), model_instance_id: "old" };
        const original = load(1, "demo", { duration_ms: 5 });
        const sample = timing(12, { model: "demo", layer_index: 3, backend_device: "CPU" }, "old");
        const model = buildXray3dView([original, map, sample]).models[0]!;
        // The load predates the link, so it cannot be a reload of "old": the sample stays attributed to it,
        // and with no placement reported there is nothing to disagree with.
        expect(model.execution?.get(3)).toEqual({ layer: 3, device: "CPU", devices: ["CPU"], kind: "cpu", disagreement: false });
    });

    it("an identified reload retires the linked ID, so a late sample for it is dropped", () => {
        const map = { ...mapped("demo", { si_instance_id: "tel-one" }), model_instance_id: "old" };
        const reload = load(11, "demo", partial, { model_instance_id: "new" });
        const lateOld = timing(12, { model: "demo", layer_index: 3, backend_device: "CPU" }, "old");
        const current = timing(13, { layer_index: 3, backend_device: "Vulkan0" }, "new");
        const model = buildXray3dView([map, reload, lateOld, current]).models[0]!;
        expect(model.execution?.get(3)).toEqual({ layer: 3, device: "Vulkan0", devices: ["Vulkan0"], kind: "gpu", disagreement: false });
    });

    it("uses declared model identities, describes mixed execution, and preserves earlier disagreement in the visible load", () => {
        const first = load(1, "demo", partial, { model_instance_id: "model-one" });
        const matches = timing(11, { layer_index: 3, backend_device: "Vulkan0", devices: ["Vulkan0"] }, "model-one");
        const disagrees = timing(12, { layer_index: 3, backend_device: "CPU", devices: ["CPU"] }, "model-one");
        const other = timing(13, { model: "another", layer_index: 4, backend_device: "CPU" });
        const unknown = timing(14, { model: "demo", layer_index: 4, backend_device: "some device" });
        const mixed = timing(15, { model: "demo", layer_index: 0, backend_device: "CPU", devices: ["CPU", "CUDA0"] });
        const latest = timing(16, { model: "demo", layer_index: 3, backend_device: "Vulkan0" });
        const wrongId = timing(17, { model: "demo", layer_index: 5, backend_device: "CPU" }, "not-model-one");
        const entries = [first, mapped(), matches, disagrees, other, unknown, mixed, latest, wrongId];
        const before = buildXray3dView(entries.slice(0, 3)).models[0]!;
        expect(placementAt(before, block(3))).toMatchObject({ disagreement: false, execution: [{ kind: "gpu" }] });
        const after = buildXray3dView(entries).models[0]!;
        expect(placementAt(after, block(3))).toMatchObject({
            disagreement: true, execution: [{ device: "Vulkan0", devices: ["Vulkan0", "CPU"], kind: "mixed" }],
        });
        expect(placementAt(after, { from: 0, to: 3 }).disagreement).toBe(true);
        expect(placementAt(after, block(0))).toMatchObject({ disagreement: true, execution: [{ devices: ["CPU", "CUDA0"], kind: "mixed" }] });
        expect(placementAt(after, block(4))).toMatchObject({ disagreement: false, execution: [{ device: "some device", kind: "unknown" }] });
        expect(placementAt(after, block(5)).execution).toEqual([]);
    });

    it("starts a new execution generation on reload and accepts attributable timing without a placement load", () => {
        const first = load(1, "demo", partial, { model_instance_id: "model-one" });
        const map = { ...mapped(), model_instance_id: "model-one" };
        const oldTiming = timing(11, { layer_index: 3, backend_device: "CPU" }, "model-one");
        const second = load(12, "demo", { ...partial, gpu_layers: 0, first_gpu_layer: 6 }, { model_instance_id: "model-two" });
        const lateOldTiming = timing(13, { model: "demo", layer_index: 3, backend_device: "Vulkan0" }, "model-one");
        const newTiming = timing(14, { layer_index: 3, backend_device: "CPU" }, "model-two");
        const beforeReload = buildXray3dView([first, map, oldTiming]).models[0]!;
        expect(placementAt(beforeReload, block(3))).toMatchObject({ kind: "gpu", disagreement: true });
        const model = buildXray3dView([first, map, oldTiming, second, lateOldTiming, newTiming]).models[0]!;
        expect(placementAt(model, block(3))).toMatchObject({
            kind: "cpu", disagreement: false, execution: [{ kind: "cpu", devices: ["CPU"] }],
        });
        expect(placementAt(buildXray3dView([map, oldTiming]).models[0]!, block(3))).toMatchObject({
            kind: "unknown", disagreement: false, execution: [{ kind: "cpu" }],
        });
    });

    it("invalidates the read model on load and attributable timing events without affecting the X-ray table", () => {
        const visible = [mapped()];
        const first = [...visible, load(11, "demo")];
        const identified = [...first, timing(12, { model: "demo", layer_index: 3, backend_device: "CPU" })];
        const unidentified = [...identified, timing(13, { layer_index: 3, backend_device: "Vulkan0" })];
        expect(xray3dStamp(visible)).not.toBe(xray3dStamp(first));
        expect(xray3dStamp(first)).not.toBe(xray3dStamp(identified));
        expect(xray3dStamp(identified)).toBe(xray3dStamp(unidentified));
        expect(placementAt(buildXray3dView(unidentified).models[0]!, block(3)).execution).toEqual([
            { layer: 3, device: "CPU", devices: ["CPU"], kind: "cpu", disagreement: true, nameOnly: true },
        ]);
    });

    it("shows current execution beside an earlier load's placement without comparing them, and identifies the older placement", () => {
        const prior = load(1, "demo", partial);
        const reload = load(11, "demo", { duration_ms: 10 });
        const cpu = timing(12, { model: "demo", layer_index: 3, backend_device: "CPU" });
        const model = buildXray3dView([prior, mapped(), reload, cpu]).models[0]!;
        expect(model.placement?.earlierLoad).toBe(true);
        // The reload reported no placement, so nothing says where it put layer 3: the sample is shown, not held against the old report.
        expect(placementAt(model, block(3))).toMatchObject({ kind: "gpu", disagreement: false, execution: [{ device: "CPU", kind: "cpu", disagreement: false }] });
        // Without the reload the reporting load is the latest one, and the same sample is compared.
        const before = buildXray3dView([prior, mapped(), cpu]).models[0]!;
        expect(before.placement?.earlierLoad).toBeUndefined();
        expect(placementAt(before, block(3))).toMatchObject({ kind: "gpu", disagreement: true });
    });
});

describe("3D Memory deep execution: what backs an attribution and a comparison", () => {
    const siB: Producer = { ...si, instance_id: "tel-two" };
    const allGpu = { total_layers: 6, gpu_layers: 6, first_gpu_layer: 0, output_on_gpu: true, offload_source: "observed" };
    /** X-ray's layer sample, so the model has rows (layer cells) and a scene legend. */
    const residency = at(11, "xray.residency.sample", {
        event_id: "xr-one-1",
        sequence: 1,
        producer: { ...xr, stream: "samples" },
        attributes: { model: "demo", model_file: "demo.gguf", mapping: 1, layers: [1, 1, 1, 1, 1, 1], total_bytes: 6, resident_bytes: 6, resident_ratio: 1 },
    });
    const from = (producer: Producer, event: ObservatoryEvent): ObservatoryEvent => ({ ...event, producer });
    const disagreementNotices = (model: Parameters<typeof memoryNotices>[0]) => memoryNotices(model, true).filter((n) => n.id === "placement-disagreement");

    it("a sample attributed through a load that was accepted by name only is itself name-only, in data and in words", () => {
        // Neither link identity: the load joins by name, so the load's producer backs nothing more than the name does.
        for (const options of [{ duration_ms: 3 }, allGpu]) {
            const model = buildXray3dView([load(1, "demo", options), mapped(), residency, timing(12, { model: "demo", layer_index: 3, backend_device: "Vulkan0" })]).models[0]!;
            expect(model.execution?.get(3)).toMatchObject({ device: "Vulkan0", nameOnly: true });
            const rows = buildRows(model);
            expect(summaryText(model, rows, false)).toContain("Execution matched by model name only.");
            // Said once, of the load too when the cell words a placement from that name-matched load.
            const who = options === allGpu ? "load and execution" : "execution";
            expect(placementCellText(rows[3]!).endsWith(`L3 ran on Vulkan0 (${who} matched by model name only)`)).toBe(true);
            expect(placementCellText(rows[3]!).split("matched by model name only").length - 1).toBe(1);
        }
        // The same events with X-ray naming the SI producer: an identity backs the attribution, so the words are absent.
        const linked = buildXray3dView([
            load(1, "demo", allGpu), mapped("demo", { si_instance_id: "tel-one" }), residency, timing(12, { model: "demo", layer_index: 3, backend_device: "Vulkan0" }),
        ]).models[0]!;
        expect(linked.execution?.get(3)?.nameOnly).toBeUndefined();
        expect(linked.placement?.nameOnly).toBeUndefined();
        const words = summaryText(linked, buildRows(linked), false) + placementCellText(buildRows(linked)[3]!);
        expect(words).not.toContain("name only");
    });

    it("a model instance ID first seen on a name-only load does not turn its samples into identified ones", () => {
        const first = load(1, "demo", allGpu, { model_instance_id: "m1" });
        const sample = timing(12, { layer_index: 3, backend_device: "Vulkan0" }, "m1");
        expect(buildXray3dView([first, mapped(), sample]).models[0]!.execution?.get(3)).toMatchObject({ device: "Vulkan0", nameOnly: true });
        // X-ray reporting that ID is an identity.
        const known = buildXray3dView([first, { ...mapped(), model_instance_id: "m1" }, sample]).models[0]!;
        expect(known.execution?.get(3)?.nameOnly).toBeUndefined();
    });

    it("raises no disagreement against a placement that another producer's earlier load reported", () => {
        const model = buildXray3dView([
            load(1, "demo", allGpu), load(2, "demo", { duration_ms: 3 }, { producer: siB }), mapped(), residency,
            from(siB, timing(12, { model: "demo", layer_index: 3, backend_device: "CPU" })),
        ]).models[0]!;
        expect(model.placement).toMatchObject({ gpuLayers: 6, earlierLoad: true });
        expect(placementAt(model, block(3))).toMatchObject({ kind: "gpu", disagreement: false, execution: [{ device: "CPU", kind: "cpu", disagreement: false }] });
        expect(disagreementNotices(model)).toEqual([]);
        const rows = buildRows(model);
        expect(placementCellText(rows[3]!)).toBe("GPU (earlier load) · L3 ran on CPU (load and execution matched by model name only)");
        // Every block of the model is on a GPU at load, so there is no block without a stripe to explain.
        expect(placementLegend(rows).map((mark) => mark.what)).toEqual(["x3d-sw-placement"]);
    });

    it("raises no disagreement when the same producer reloaded without reporting placement, and the scene legend names the earlier load", () => {
        const model = buildXray3dView([
            load(1, "demo", allGpu), mapped("demo", { si_instance_id: "tel-one" }), residency, load(12, "demo", { duration_ms: 3 }),
            timing(13, { model: "demo", layer_index: 3, backend_device: "CPU" }),
        ]).models[0]!;
        expect(model.placement?.earlierLoad).toBe(true);
        expect(model.execution?.get(3)).toEqual({ layer: 3, device: "CPU", devices: ["CPU"], kind: "cpu", disagreement: false });
        expect(disagreementNotices(model)).toEqual([]);
        const rows = buildRows(model);
        expect(placementCellText(rows[3]!)).toBe("GPU (earlier load) · L3 ran on CPU");
        expect(summaryText(model, rows, false)).toContain("last reported by an earlier load");
        expect(placementLegend(rows)).toEqual([
            { what: "x3d-sw-placement", text: "Raised stripe on the left: GPU placement at load, last reported by an earlier load" },
        ]);
        // Among several models, only the ones drawn from an earlier load are named.
        const current = buildRows(buildXray3dView([load(1, "demo", allGpu), mapped("demo", { si_instance_id: "tel-one" }), residency]).models[0]!);
        const labelled = (list: typeof rows, label: string, slot: number) => list.map((row) => ({ ...row, model: { key: label, label, slot } }));
        expect(placementLegend([...labelled(rows, "A", 0), ...labelled(current, "B", 1)]).map((mark) => mark.text)).toEqual([
            "Raised stripe on the left: GPU placement at load (A: last reported by an earlier load)",
        ]);
        expect(placementLegend(labelled(current, "B", 1)).map((mark) => mark.text)).toEqual(["Raised stripe on the left: GPU placement at load"]);
    });

    it("keeps the disagreement when the latest load reported the placement and the sample is from its producer", () => {
        const model = buildXray3dView([
            load(1, "demo", allGpu, { model_instance_id: "m1" }), { ...mapped(), model_instance_id: "m1" }, residency,
            timing(12, { model: "demo", layer_index: 3, backend_device: "CPU" }),
        ]).models[0]!;
        expect(model.execution?.get(3)).toEqual({ layer: 3, device: "CPU", devices: ["CPU"], kind: "cpu", disagreement: true });
        expect(disagreementNotices(model)).toEqual([
            { id: "placement-disagreement", strong: "Execution differs from load placement. ", text: "L3 ran on CPU, load placement: GPU." },
        ]);
        const rows = buildRows(model);
        expect(placementLegend(rows).map((mark) => mark.text)).toEqual([
            "Raised stripe on the left: GPU placement at load",
            "Raised X on the right: execution differs from load placement",
        ]);
    });

    it("a load whose producer instance is unknown is never compared with samples", () => {
        const legacy = { name: si.name, version: si.version, node_id: si.node_id };
        const model = buildXray3dView([
            load(1, "demo", allGpu, { producer: legacy }), mapped(), from(legacy, timing(12, { model: "demo", layer_index: 3, backend_device: "CPU" })),
        ]).models[0]!;
        expect(model.execution?.get(3)).toMatchObject({ device: "CPU", disagreement: false });
    });

    it("with samples from several processes, a layer shows its newest sample's process and says so instead of merging devices", () => {
        const model = buildXray3dView([
            mapped(), residency,
            from(siB, timing(12, { model: "demo", layer_index: 3, backend_device: "CPU" })),
            timing(13, { model: "demo", layer_index: 3, backend_device: "Vulkan0" }),
            timing(14, { model: "demo", layer_index: 4, backend_device: "Vulkan0", devices: ["Vulkan0", "CPU"] }),
        ]).models[0]!;
        expect(model.execution?.get(3)).toEqual({
            layer: 3, device: "Vulkan0", devices: ["Vulkan0"], kind: "gpu", disagreement: false, nameOnly: true, severalProcesses: true,
        });
        // One process reporting two devices for a layer is still that layer's own mixed execution.
        expect(model.execution?.get(4)).toEqual({ layer: 4, device: "Vulkan0", devices: ["Vulkan0", "CPU"], kind: "mixed", disagreement: false, nameOnly: true });
        const rows = buildRows(model);
        expect(placementCellText(rows[3]!)).toBe("not reported · L3 ran on Vulkan0 (newest of samples from several processes) (execution matched by model name only)");
        expect(summaryText(model, rows, false)).toContain("Execution samples came from several processes.");
        expect(placementLegend(rows)).toEqual([]);
    });
});

describe("3D Memory deep execution: review round 5", () => {
    const siB: Producer = { ...si, instance_id: "tel-two" };
    const allGpu = { total_layers: 6, gpu_layers: 6, first_gpu_layer: 0, output_on_gpu: true, offload_source: "observed" };
    const cpuOnly = { total_layers: 6, gpu_layers: 0, first_gpu_layer: 6, output_on_gpu: false, offload_source: "observed" };

    it("an ID-less reload does not retire the ID that X-ray reports after it", () => {
        const first = { ...mapped("demo", { si_instance_id: "tel-one" }), model_instance_id: "old" };
        const unmap = at(13, "xray.model.unmapped", { event_id: "xr-one-1", sequence: 1, producer: xr, attributes: { model: "demo", model_file: "demo.gguf", mapping: 1 } });
        const second = { ...mapped("demo", { si_instance_id: "tel-one", mapping: 2 }, 2), model_instance_id: "new" };
        const sample = timing(15, { model: "demo", layer_index: 3, backend_device: "CPU" }, "new");
        const events = [load(1, "demo", allGpu, { model_instance_id: "old" }), first, load(12, "demo", cpuOnly), unmap, second, sample];
        const model = buildXray3dView(events).models.find((m) => m.mapping === 2)!;
        expect(model.placement).toMatchObject({ gpuLayers: 0 });
        expect(model.execution?.get(3)).toEqual({ layer: 3, device: "CPU", devices: ["CPU"], kind: "cpu", disagreement: false });
        // A late sample for the ID the reload replaced is still dropped.
        const late = timing(16, { model: "demo", layer_index: 4, backend_device: "Vulkan0" }, "old");
        expect(buildXray3dView([...events, late]).models.find((m) => m.mapping === 2)!.execution?.has(4)).toBe(false);
    });

    it("does not merge samples of differently named producers that reveal no instance", () => {
        const one = { name: "sonder-inference", version: "t", node_id: "host" };
        const two = { name: "other-runtime", version: "t", node_id: "host" };
        const cpu = { ...timing(12, { model: "demo", layer_index: 3, backend_device: "CPU" }), producer: one };
        const gpu = { ...timing(13, { model: "demo", layer_index: 3, backend_device: "Vulkan0" }), producer: two };
        expect(buildXray3dView([mapped(), cpu, gpu]).models[0]!.execution?.get(3)).toEqual({
            layer: 3, device: "Vulkan0", devices: ["Vulkan0"], kind: "gpu", disagreement: false, nameOnly: true, severalProcesses: true,
        });
    });

    it("says that another process's samples were left out when a name-only link follows the latest load's producer", () => {
        const sample = timing(12, { model: "demo", layer_index: 3, backend_device: "CPU" });
        const model = buildXray3dView([load(1, "demo", allGpu), load(2, "demo", allGpu, { producer: siB }), mapped(), sample]).models[0]!;
        expect(model.execution?.size).toBe(0);
        expect(model.executionLeftOut).toBe(true);
        expect(summaryText(model, buildRows(model), false)).toContain("Execution samples from another process were left out.");
        // Nothing is left out when the samples are the latest load's, nor under an identity link, where another process is simply another model.
        const own = buildXray3dView([load(1, "demo", allGpu), mapped(), sample]).models[0]!;
        expect(own.executionLeftOut).toBeUndefined();
        expect(summaryText(own, buildRows(own), false)).not.toContain("left out");
        const linked = buildXray3dView([load(1, "demo", allGpu), load(2, "demo", allGpu, { producer: siB }), mapped("demo", { si_instance_id: "tel-two" }), sample]).models[0]!;
        expect(linked.execution?.size).toBe(0);
        expect(linked.executionLeftOut).toBeUndefined();
    });
});

describe("3D Memory deep execution: review round 6", () => {
    const siB: Producer = { ...si, instance_id: "tel-two" };
    const allGpu = { total_layers: 6, gpu_layers: 6, first_gpu_layer: 0, output_on_gpu: true, offload_source: "observed" };

    it("says samples were left out when the name-matched latest load carries a model instance ID", () => {
        const sample = { ...timing(12, { model: "demo", layer_index: 3, backend_device: "CPU" }), producer: siB };
        const model = buildXray3dView([load(1, "demo", allGpu, { model_instance_id: "first" }), mapped(), sample]).models[0]!;
        expect(model.placement?.nameOnly).toBe(true);
        expect(model.execution?.size).toBe(0);
        expect(model.executionLeftOut).toBe(true);
        expect(summaryText(model, buildRows(model), false)).toContain("Execution samples from another process were left out.");
        // A sample that names another instance of the model would be refused from the load's own producer too.
        const foreign = { ...timing(12, { model: "demo", layer_index: 3, backend_device: "CPU" }, "second"), producer: siB };
        expect(buildXray3dView([load(1, "demo", allGpu, { model_instance_id: "first" }), mapped(), foreign]).models[0]!.executionLeftOut).toBeUndefined();
    });

    it("a load is an earlier generation once X-ray reports another model instance ID for the mapping after it", () => {
        const first = { ...mapped("demo", { si_instance_id: "tel-one" }), model_instance_id: "old" };
        const relink = at(12, "xray.residency.sample", {
            event_id: "xr-one-1", sequence: 1, producer: xr, model_instance_id: "new",
            attributes: { model: "demo", model_file: "demo.gguf", mapping: 1, layers: [1, 1, 1, 1, 1, 1], total_bytes: 6, resident_bytes: 6, resident_ratio: 1 },
        });
        const current = timing(14, { model: "demo", layer_index: 3, backend_device: "CPU" }, "new");
        const lateOld = timing(15, { model: "demo", layer_index: 4, backend_device: "CPU" }, "old");
        const events = [load(1, "demo", allGpu, { model_instance_id: "old" }), first, relink, current, lateOld];
        const model = buildXray3dView(events).models[0]!;
        // The stripes are the old instance's, and say so; the new instance's sample is shown and not held against them.
        expect(model.placement).toMatchObject({ gpuLayers: 6, earlierLoad: true });
        expect(model.execution?.get(3)).toEqual({ layer: 3, device: "CPU", devices: ["CPU"], kind: "cpu", disagreement: false });
        expect(model.execution?.has(4)).toBe(false);
        expect(memoryNotices(model, true).filter((n) => n.id === "placement-disagreement")).toEqual([]);
        expect(summaryText(model, buildRows(model), false)).toContain("last reported by an earlier load");
        // Before X-ray's re-report the load is the mapped instance, and its own sample is compared.
        const before = buildXray3dView([events[0]!, first, lateOld]).models[0]!;
        expect(before.placement?.earlierLoad).toBeUndefined();
        expect(before.execution?.get(4)).toMatchObject({ device: "CPU", disagreement: true });
    });
});

describe("3D Memory deep execution: review round 7", () => {
    const allGpu = { total_layers: 6, gpu_layers: 6, first_gpu_layer: 0, output_on_gpu: true, offload_source: "observed" };
    const relink = (ms: number, sequence: number, id: string): ObservatoryEvent => at(ms, "xray.residency.sample", {
        event_id: `xr-one-${sequence}`, sequence, producer: xr, model_instance_id: id,
        attributes: { model: "demo", model_file: "demo.gguf", mapping: 1, layers: [1, 1, 1, 1, 1, 1], total_bytes: 6, resident_bytes: 6, resident_ratio: 1 },
    });
    const shape = (events: ObservatoryEvent[]) => {
        const model = buildXray3dView(events).models[0]!;
        return {
            earlier: model.placement?.earlierLoad === true,
            runs: [...(model.execution?.values() ?? [])].map((run) => `L${run.layer}:${run.device}${run.disagreement ? "!" : ""}`).sort(),
            notices: memoryNotices(model, true).filter((n) => n.id === "placement-disagreement").length,
        };
    };

    it("an ID-less load is superseded once X-ray reports a second model instance ID after it, at every prefix", () => {
        const events = [
            load(1, "demo", allGpu),
            { ...mapped("demo", { si_instance_id: "tel-one" }), model_instance_id: "old" },
            timing(12, { model: "demo", layer_index: 3, backend_device: "CPU" }, "old"),
            relink(13, 1, "new"),
            timing(14, { model: "demo", layer_index: 4, backend_device: "CPU" }, "new"),
            timing(15, { model: "demo", layer_index: 5, backend_device: "CPU" }, "old"),
        ];
        // The first ID X-ray reports after the load is the load's: its sample is compared.
        expect(shape(events.slice(0, 2))).toEqual({ earlier: false, runs: [], notices: 0 });
        expect(shape(events.slice(0, 3))).toEqual({ earlier: false, runs: ["L3:CPU!"], notices: 1 });
        // A second ID is another instance, whose load is not in view: the load is an earlier generation.
        expect(shape(events.slice(0, 4))).toEqual({ earlier: true, runs: [], notices: 0 });
        expect(shape(events.slice(0, 5))).toEqual({ earlier: true, runs: ["L4:CPU"], notices: 0 });
        expect(shape(events)).toEqual({ earlier: true, runs: ["L4:CPU"], notices: 0 });
        const model = buildXray3dView(events).models[0]!;
        expect(summaryText(model, buildRows(model), false)).toContain("last reported by an earlier load");
    });

    it("X-ray repeating the same model instance ID after a load supersedes nothing", () => {
        for (const id of [undefined, "old"]) {
            const events = [
                load(1, "demo", allGpu, id ? { model_instance_id: id } : {}),
                { ...mapped("demo", { si_instance_id: "tel-one" }), model_instance_id: "old" },
                relink(12, 1, "old"),
                relink(13, 2, "old"),
                timing(14, { model: "demo", layer_index: 3, backend_device: "CPU" }, "old"),
            ];
            expect(shape(events)).toEqual({ earlier: false, runs: ["L3:CPU!"], notices: 1 });
        }
    });

    it("X-ray returning to the load's model instance ID brings the comparison back, for a load with or without an ID", () => {
        for (const id of [undefined, "old"]) {
            const events = [
                load(1, "demo", allGpu, id ? { model_instance_id: id } : {}),
                { ...mapped("demo", { si_instance_id: "tel-one" }), model_instance_id: "old" },
                relink(12, 1, "new"),
                timing(13, { model: "demo", layer_index: 4, backend_device: "CPU" }, "new"),
                relink(14, 2, "old"),
                timing(15, { model: "demo", layer_index: 3, backend_device: "CPU" }, "old"),
            ];
            expect(shape(events.slice(0, 4))).toEqual({ earlier: true, runs: ["L4:CPU"], notices: 0 });
            expect(shape(events)).toEqual({ earlier: false, runs: ["L3:CPU!"], notices: 1 });
        }
    });

    // Round 8: while an ID-less load's instance is unknown, samples that carry an ID are shown and not compared.
    const linked = mapped("demo", { si_instance_id: "tel-one" });
    const sample = (ms: number, layer: number, device: string, id?: string) => timing(ms, { model: "demo", layer_index: layer, backend_device: device }, id);

    it("samples of two instance IDs are not both held against an ID-less load whose ID X-ray never reports", () => {
        // E1: X-ray never reports an ID. Samples of two instances cannot both be this load's; the ID-less one is compared as before.
        const e1 = [load(1, "demo", allGpu), linked, sample(12, 3, "CPU", "A"), sample(13, 4, "CPU", "B"), sample(14, 5, "CPU"), sample(15, 3, "Vulkan0", "B")];
        expect(shape(e1.slice(0, 3))).toEqual({ earlier: false, runs: ["L3:CPU"], notices: 0 });
        expect(shape(e1.slice(0, 4))).toEqual({ earlier: false, runs: ["L3:CPU", "L4:CPU"], notices: 0 });
        expect(shape(e1)).toEqual({ earlier: false, runs: ["L3:Vulkan0", "L4:CPU", "L5:CPU!"], notices: 1 });
    });

    it("an ID-less load is compared with no ID-carrying sample until X-ray reports the load's ID", () => {
        // E2: the ID X-ray reported before the load is retired by it; other IDs are unknown until X-ray reports the load's.
        const e2 = [
            { ...linked, model_instance_id: "A" }, load(11, "demo", allGpu), sample(12, 3, "CPU", "B"), sample(13, 4, "CPU", "C"), sample(14, 5, "CPU", "A"),
            relink(15, 1, "B"),
        ];
        expect(shape(e2.slice(0, 5))).toEqual({ earlier: false, runs: ["L3:CPU", "L4:CPU"], notices: 0 });
        expect(shape(e2)).toEqual({ earlier: false, runs: ["L3:CPU!"], notices: 1 });
    });

    it("a sample of one instance is not held against an ID-less load that X-ray then reports as another's", () => {
        // E3: a sample of B is not held against the load, which X-ray then says is A's.
        const e3 = [load(1, "demo", allGpu), linked, sample(12, 3, "CPU", "B"), relink(13, 1, "A"), sample(14, 4, "CPU", "A")];
        expect(shape(e3.slice(0, 3))).toEqual({ earlier: false, runs: ["L3:CPU"], notices: 0 });
        expect(shape(e3.slice(0, 4))).toEqual({ earlier: false, runs: [], notices: 0 });
        expect(shape(e3)).toEqual({ earlier: false, runs: ["L4:CPU!"], notices: 1 });
    });

    it("an ID X-ray reported before an ID-less load is not that load's: the first ID after it is", () => {
        const events = [
            { ...mapped("demo", { si_instance_id: "tel-one" }), model_instance_id: "old" },
            load(11, "demo", allGpu),
            relink(12, 1, "new"),
            timing(13, { model: "demo", layer_index: 3, backend_device: "CPU" }, "new"),
        ];
        expect(shape(events)).toEqual({ earlier: false, runs: ["L3:CPU!"], notices: 1 });
        expect(shape([...events, relink(14, 2, "newer"), timing(15, { model: "demo", layer_index: 4, backend_device: "CPU" }, "newer")]))
            .toEqual({ earlier: true, runs: ["L4:CPU"], notices: 0 });
    });
});

describe("3D Memory deep execution: cost of a long run of layer timings", () => {
    const LAYERS = 48;
    const COUNT = 300_000;
    /** `models` above 1: that many models take turns event by event, the linked one first; the others are named as the events pass. */
    function recording(withDevice: boolean, model = "demo", models = 1): ObservatoryEvent[] {
        const events: ObservatoryEvent[] = [
            makeEvent({ event_type: "model.load.completed", producer: si, model_instance_id: "m1", attributes: { model: "demo", total_layers: LAYERS, gpu_layers: 40, first_gpu_layer: 8 } }),
            makeEvent({
                event_id: "xr-one-0", sequence: 0, event_type: "xray.model.mapped", producer: xr, model_instance_id: "m1",
                attributes: { model: "demo", model_file: "demo.gguf", mapping: 1, si_model: "demo", si_instance_id: "tel-one", layer_count: LAYERS },
            }),
        ];
        for (let i = 0; i < COUNT; i += 1) {
            const layer = i % LAYERS;
            const turn = i % models;
            events.push(makeEvent({
                event_type: "backend.layer.timing", producer: si, model_instance_id: turn > 0 ? `m-${turn}` : model === "demo" ? "m1" : "m-other",
                attributes: { model: turn > 0 ? `other-${turn}` : model, layer_index: layer, devices: ["CUDA0"], ...(withDevice ? { backend_device: layer < 8 ? "CPU" : "CUDA0" } : {}) },
            }));
        }
        return events;
    }
    /** Time one execution in milliseconds. */
    function timeOnce(run: () => void): number {
        const start = performance.now();
        run();
        return performance.now() - start;
    }
    /** Exact median of a non-empty list of numbers (robust to transient host CPU spikes). */
    function median(values: readonly number[]): number {
        const sorted = [...values].sort((a, b) => a - b);
        const mid = sorted.length >> 1;
        return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
    }

    it("300,000 attributable timings build in bounded linear ratio vs the same events without backend_device", () => {
        const baseline = recording(false);
        const timed = recording(true);
        const view = buildXray3dView(timed).models[0]!;
        expect(view.execution?.size).toBe(LAYERS);
        // Layers 0 to 7 were placed on the CPU and every sample lists CUDA0 beside it.
        expect(view.execution?.get(0)).toEqual({ layer: 0, device: "CPU", devices: ["CPU", "CUDA0"], kind: "mixed", disagreement: true });
        expect(view.execution?.get(47)).toEqual({ layer: 47, device: "CUDA0", devices: ["CUDA0"], kind: "gpu", disagreement: false });
        expect(buildXray3dView(baseline).models[0]!.execution?.size).toBe(0);
        // Two models taking turns event by event: every timing switches group. Built the same way as the
        // baseline, so the events have one shape and the ratio measures the lookup, not the engine's caches.
        const turns = recording(true, "demo", 2);
        expect(buildXray3dView(turns).models[0]!.execution?.size).toBe(LAYERS / 2);
        // Three models in rotation: more groups than a last-and-previous memory holds.
        const rotation = recording(true, "demo", 3);
        expect(buildXray3dView(rotation).models[0]!.execution?.size).toBe(LAYERS / 3);
        // Warm every path once so TurboFan compilation does not skew the first timed round.
        buildXray3dView(baseline);
        buildXray3dView(timed);
        buildXray3dView(turns);
        buildXray3dView(rotation);
        xray3dStamp(baseline);
        xray3dStamp(turns);
        xray3dStamp(rotation);
        // Paired per-round ratios across 7 rounds (alternating order so sustained drift cancels out):
        // taking the median ratio resists transient multi-lane CPU preemption while still catching
        // a real lookup or O(n^2) regression decisively (which pushes ratios far past 5x-100x).
        const ROUNDS = 7;
        const rCost: number[] = [];
        const rSwitch: number[] = [];
        const rRotate: number[] = [];
        const rStampSwitch: number[] = [];
        const rStampRotate: number[] = [];
        const baseSamples: number[] = [];
        const stampBaseSamples: number[] = [];
        for (let round = 0; round < ROUNDS; round += 1) {
            const forward = round % 2 === 0;
            if (forward) {
                const base = timeOnce(() => buildXray3dView(baseline));
                const cost = timeOnce(() => buildXray3dView(timed));
                const switching = timeOnce(() => buildXray3dView(turns));
                const rotating = timeOnce(() => buildXray3dView(rotation));
                const stamp = timeOnce(() => xray3dStamp(baseline));
                const stampSwitching = timeOnce(() => xray3dStamp(turns));
                const stampRotating = timeOnce(() => xray3dStamp(rotation));
                baseSamples.push(base);
                stampBaseSamples.push(stamp);
                rCost.push(cost / Math.max(0.5, base));
                rSwitch.push(switching / Math.max(0.5, base));
                rRotate.push(rotating / Math.max(0.5, base));
                rStampSwitch.push(stampSwitching / Math.max(0.5, stamp));
                rStampRotate.push(stampRotating / Math.max(0.5, stamp));
            } else {
                const stampRotating = timeOnce(() => xray3dStamp(rotation));
                const stampSwitching = timeOnce(() => xray3dStamp(turns));
                const stamp = timeOnce(() => xray3dStamp(baseline));
                const rotating = timeOnce(() => buildXray3dView(rotation));
                const switching = timeOnce(() => buildXray3dView(turns));
                const cost = timeOnce(() => buildXray3dView(timed));
                const base = timeOnce(() => buildXray3dView(baseline));
                baseSamples.push(base);
                stampBaseSamples.push(stamp);
                rCost.push(cost / Math.max(0.5, base));
                rSwitch.push(switching / Math.max(0.5, base));
                rRotate.push(rotating / Math.max(0.5, base));
                rStampSwitch.push(stampSwitching / Math.max(0.5, stamp));
                rStampRotate.push(stampRotating / Math.max(0.5, stamp));
            }
        }
        const medBase = median(baseSamples);
        const medStamp = median(stampBaseSamples);
        const medRotate = median(rRotate);
        const medStampRotate = median(rStampRotate);
        const medCost = median(rCost);
        const medSwitch = median(rSwitch);
        const medStampSwitch = median(rStampSwitch);
        // Honest margin (5.0x on paired median-of-7) absorbs brief OS scheduling jitter under parallel load
        // while still failing sharply on cache-miss regressions or super-linear behavior.
        const MAX_RATIO = 5.0;
        expect(medRotate, `median base ${medBase.toFixed(1)} ms, three models in rotation ratio ${medRotate.toFixed(2)}x`).toBeLessThan(MAX_RATIO);
        expect(medStampRotate, `median stamp base ${medStamp.toFixed(1)} ms, three models in rotation ratio ${medStampRotate.toFixed(2)}x`).toBeLessThan(MAX_RATIO);
        expect(medCost, `median base ${medBase.toFixed(1)} ms, with backend_device ratio ${medCost.toFixed(2)}x`).toBeLessThan(MAX_RATIO);
        expect(medSwitch, `median base ${medBase.toFixed(1)} ms, two models taking turns ratio ${medSwitch.toFixed(2)}x`).toBeLessThan(MAX_RATIO);
        expect(medStampSwitch, `median stamp base ${medStamp.toFixed(1)} ms, two models taking turns ratio ${medStampSwitch.toFixed(2)}x`).toBeLessThan(MAX_RATIO);
    }, 120_000);

    it("timings and loads of a model no X-ray mapping links to leave the stamp alone", () => {
        const linked = recording(true).slice(0, 50);
        const unlinked = recording(true, "elsewhere").slice(2, 50);
        const strangerLoad = makeEvent({ event_type: "model.load.completed", producer: si, model_instance_id: "m-other", attributes: { model: "elsewhere", total_layers: 4 } });
        expect(xray3dStamp([...linked, strangerLoad, ...unlinked])).toBe(xray3dStamp(linked));
        // Order does not matter: evidence that precedes the X-ray link still counts once the link is in view.
        const early = recording(true).slice(2, 10);
        expect(xray3dStamp([...early, ...linked])).not.toBe(xray3dStamp(linked));
        expect(xray3dStamp([...early, ...linked.slice(0, 1)])).toBe(xray3dStamp(linked.slice(0, 1)));
        // A timing that names no model reaches a mapping through the ID of a linked load, or of X-ray's own event.
        const byId = makeEvent({ event_type: "backend.layer.timing", producer: si, model_instance_id: "m1", attributes: { layer_index: 1, backend_device: "CPU" } });
        expect(xray3dStamp([...linked, byId])).not.toBe(xray3dStamp(linked));
        expect(xray3dStamp([linked[0]!, byId])).toBe(xray3dStamp([linked[0]!]));
        expect(xray3dStamp([linked[1]!, byId])).not.toBe(xray3dStamp([linked[1]!]));
    });
});
