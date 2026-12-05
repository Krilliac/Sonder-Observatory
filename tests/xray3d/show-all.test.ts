/**
 * "Show: One model | All models" of the 3D Memory tab: the layout of several
 * models one behind another, GPU columns per process, each model on its own
 * colour scale, the names that tell models apart, and the state that follows
 * the replay cursor. The recordings are SYNTHETIC (scripts/xray-fixture-events.mjs
 * and the hand-written models of support.ts).
 */
import { describe, expect, it } from "vitest";
import type { ObservatoryEvent } from "../../src/protocol/events";
import {
    framePoints,
    GPU_GAP,
    GPU_PITCH,
    GPU_SIZE,
    layoutModel,
    layoutModels,
    layoutModelsKey,
    MAX_MODELS_SHOWN,
    MODEL_GAP,
    MODEL_GAP_STEP,
    MODEL_LABEL_MAX,
    modelGap,
    sceneModelLabels,
    type Bounds,
    type MemoryLayout,
    type ModelPart,
} from "../../src/xray3d/layout";
import { buildXray3dView, type Xray3dModel } from "../../src/xray3d/model";
import { cullLabels, FILE_ORDER, labelBox, NEEDS_HARD_FAULTS, NEEDS_TENSOR_LIST, nextSort, rowFacts, rowTone, sortRows, type ProjectedLabel } from "../../src/xray3d/readout";
import {
    modelShortLabels,
    modelsInView,
    resolveShow,
    SHOW_LABEL,
    SHOW_MODES,
    shownColourKey,
    shownColourLegend,
    shownColourReasons,
    shownCountText,
    gpuOwners,
    modelParts,
    shownGpu,
    shownModelLines,
    shownNotices,
    shownRowId,
    shownRowParts,
    shownSummary,
    showModels,
    showReasonText,
    TOO_MANY_MODELS,
} from "../../src/xray3d/showAll";
import { faultTone } from "../../src/xray3d/tones";
import { adapter, layersModel, mappedModel, mergedXraySessions, overlap, tensor, tensorModel } from "./support";

const NO_GPU = new Map<string, never[]>();

function parts(models: readonly Xray3dModel[]): ModelPart[] {
    const labels = modelShortLabels(models);
    // Hand-written models have no process events: the X-ray instance stands for the process, and is its key here.
    return models.map((model) => ({ model, label: labels.get(model.key)!, process: model.instance }));
}

/** `count` hand-written models of one process, with 12, 6, 9 and 4 layers and different file names. */
function family(count: number): Xray3dModel[] {
    const layers = [12, 6, 9, 4, 3];
    return Array.from({ length: count }, (_, i) => mappedModel("xr-a", i + 1, layers[i]!, { model: `m${i + 1}`, modelFile: `m${i + 1}.gguf` }));
}

function boxOf(b: Bounds): { x: number; y: number; z: number; sx: number; sy: number; sz: number } {
    return { x: (b.min[0] + b.max[0]) / 2, y: (b.min[1] + b.max[1]) / 2, z: (b.min[2] + b.max[2]) / 2, sx: b.max[0] - b.min[0], sy: b.max[1] - b.min[1], sz: b.max[2] - b.min[2] };
}

describe("sceneModelLabels: distinct names within the scene's length limit", () => {
    it("leaves short names and names exactly at the limit unchanged", () => {
        const names = ["m.gguf · mapping 1", "a".repeat(MODEL_LABEL_MAX)];
        expect(sceneModelLabels(names)).toEqual(names);
    });

    it("keeps the start and distinguishing mapping and node ends of long twins", () => {
        const file = `${"long-model-file-".repeat(8)}.gguf`;
        const names = [`${file} · mapping 1 · host-a`, `${file} · mapping 2 · host-b`];
        const labels = sceneModelLabels(names);
        expect(new Set(labels).size).toBe(names.length);
        labels.forEach((label, i) => {
            expect(label.startsWith("long-model-file-")).toBe(true);
            expect(label.endsWith(i === 0 ? "mapping 1 · host-a" : "mapping 2 · host-b")).toBe(true);
            expect(label).toContain("…");
            expect(label.length).toBeLessThanOrEqual(MODEL_LABEL_MAX);
        });
    });

    it("tells apart differences hidden in the middle and reserves literal short names", () => {
        const names = ["a", "b"].map((middle) => `${"p".repeat(35)}${middle}${"q".repeat(35)}`);
        const literal = sceneModelLabels([names[0]!])[0]!;
        const labels = sceneModelLabels([...names, literal]);
        expect(labels[2]).toBe(literal);
        expect(new Set(labels).size).toBe(labels.length);
        for (const label of labels) {
            expect(label.endsWith("q".repeat(20))).toBe(true);
            expect(label.length).toBeLessThanOrEqual(MODEL_LABEL_MAX);
        }
    });

    it("assigns each colliding full name the same label when input order is reversed", () => {
        const names = ["a", "b"].map((middle) => `${"p".repeat(35)}${middle}${"q".repeat(35)}`);
        const forward = sceneModelLabels(names);
        const reversed = sceneModelLabels([...names].reverse());
        expect(new Set(forward).size).toBe(names.length);
        expect(reversed).toEqual([...forward].reverse());
    });

    it("keeps surrogate pairs intact when a numbered collision cuts through both pairs", () => {
        const names = ["a", "b"].map((middle) => `${"a".repeat(22)}🪐${middle.repeat(40)}🧠${"z".repeat(21)}`);
        const labels = sceneModelLabels(names);
        expect(labels[0]).toBe(`${"a".repeat(22)}🪐…🧠${"z".repeat(21)}`);
        expect(labels[1]).toBe(`${"a".repeat(22)}…1…${"z".repeat(21)}`);
        for (const label of labels) {
            expect(label.length).toBeLessThanOrEqual(MODEL_LABEL_MAX);
            expect(Array.from(label).every((character) => character.length === 2 || !/[\uD800-\uDFFF]/.test(character))).toBe(true);
        }
    });

    it("never leaves half of an astral character at either cut boundary", () => {
        const name = `${"a".repeat(23)}🪐${"middle".repeat(10)}🧠${"z".repeat(22)}`;
        expect(sceneModelLabels([name])).toEqual([`${"a".repeat(23)}…${"z".repeat(22)}`]);
        const astral = sceneModelLabels([`${"🪐".repeat(40)} · mapping 1`])[0]!;
        expect(astral).toContain("🪐");
        expect(astral.endsWith(" · mapping 1")).toBe(true);
        expect(astral.length).toBeLessThanOrEqual(MODEL_LABEL_MAX);
        expect(Array.from(astral).every((character) => character.length === 2 || !/[\uD800-\uDFFF]/.test(character))).toBe(true);
    });
});

describe("resolveShow: the control follows the number of models in view", () => {
    it("has two options, One model first, and One model is what a new tab shows", () => {
        expect(SHOW_MODES.map((m) => SHOW_LABEL[m])).toEqual(["One model", "All models"]);
        expect(resolveShow("one", 2)).toEqual({ present: true, mode: "one", disabled: null, fallback: "" });
    });

    it("is present only while more than one model is in view", () => {
        expect([0, 1, 2, 3, 4, 5].map((n) => resolveShow("one", n).present)).toEqual([false, false, true, true, true, true]);
        expect([0, 1, 2, 3, 4, 5].map((n) => resolveShow("all", n).present)).toEqual([false, false, true, true, true, true]);
    });

    it("shows all models for two to four of them", () => {
        for (const n of [2, 3, MAX_MODELS_SHOWN]) {
            expect(resolveShow("all", n)).toEqual({ present: true, mode: "all", disabled: null, fallback: "" });
        }
    });

    it("five models: All models is disabled with its reason, and a choice of it stays on one model and says so", () => {
        expect(MAX_MODELS_SHOWN).toBe(4);
        expect(TOO_MANY_MODELS).toBe("More than four models in view");
        expect(resolveShow("one", 5)).toEqual({ present: true, mode: "one", disabled: TOO_MANY_MODELS, fallback: "" });
        expect(resolveShow("all", 5)).toEqual({
            present: true,
            mode: "one",
            disabled: TOO_MANY_MODELS,
            fallback: "All models is not available at the replay cursor: more than four models in view. Showing One model until there are four or fewer.",
        });
        expect(showReasonText(TOO_MANY_MODELS)).toBe("All models: more than four models in view.");
    });

    it("falls back to one model when the models in view drop to one, says so, and returns with the second model", () => {
        const alone = resolveShow("all", 1);
        expect(alone).toEqual({
            present: false,
            mode: "one",
            disabled: null,
            fallback: "All models is not available at the replay cursor: only one model is in view. Showing One model until a second model returns.",
        });
        // The choice is the caller's and is not changed: with a second model it is shown again, and nothing is said.
        expect(resolveShow("all", 2)).toEqual({ present: true, mode: "all", disabled: null, fallback: "" });
        // With no model at all there is nothing to show either way, and nothing is said.
        expect(resolveShow("all", 0)).toEqual({ present: false, mode: "one", disabled: null, fallback: "" });
    });

    it("along a SYNTHETIC recording whose second producer starts later: one model, then two, and back when scrubbed back", () => {
        const first = mergedXraySessions([{ ticks: 12 }]);
        const start = first[0]!.mono_ns;
        const late = start + 6_500_000_000;
        const merged = mergedXraySessions([{ ticks: 12 }, { instanceId: "xr-0000000000b2", layers: 6, ticks: 5, startMonoNs: late }]);
        const at = (ns: number): ObservatoryEvent[] => merged.filter((e) => e.mono_ns <= ns);
        const counts = [start + 3_000_000_000, late + 3_000_000_000, start + 3_000_000_000].map((ns) => modelsInView(buildXray3dView(at(ns)).models).length);
        expect(counts).toEqual([1, 2, 1]);
        expect(counts.map((n) => resolveShow("all", n).mode)).toEqual(["one", "all", "one"]);
        expect(counts.map((n) => resolveShow("all", n).fallback !== "")).toEqual([true, false, true]);
    });
});

describe("modelsInView: mapped models in an order that does not change with the samples", () => {
    it("leaves out an unmapped model and orders by producer instance, then mapping number", () => {
        const models = [
            mappedModel("xr-b", 1, 4, { lastSampleNs: 9 }),
            mappedModel("xr-a", 2, 4, { lastSampleNs: 8 }),
            mappedModel("xr-a", 3, 4, { unmapped: true }),
            mappedModel("xr-a", 1, 4, { lastSampleNs: 1 }),
        ];
        expect(modelsInView(models).map((m) => m.key)).toEqual(["xr-a#1", "xr-a#2", "xr-b#1"]);
        // The read model lists the most recently sampled first; that order changes, this one does not.
        expect(modelsInView([...models].reverse()).map((m) => m.key)).toEqual(["xr-a#1", "xr-a#2", "xr-b#1"]);
    });

    it("keeps the same order at every cursor of a SYNTHETIC two-model recording", () => {
        const events = mergedXraySessions([{ models: 2, ticks: 10 }]);
        const orders = new Set<string>();
        for (let i = 40; i <= events.length; i += 25) {
            const keys = modelsInView(buildXray3dView(events.slice(0, i)).models).map((m) => m.key);
            if (keys.length === 2) {
                orders.add(keys.join(","));
            }
        }
        expect(orders.size).toBe(1);
    });
});

describe("modelShortLabels: names that tell the models apart", () => {
    it("a main and a draft model of one process: the two file names", () => {
        const models = buildXray3dView(mergedXraySessions([{ models: 2, ticks: 4 }])).models;
        expect([...modelShortLabels(models).values()].sort()).toEqual(["synthetic-xray-12l.gguf", "synthetic-xray-aux.gguf"]);
    });

    it("two mappings of one file: the same file name with X-ray's mapping number", () => {
        const models = buildXray3dView(mergedXraySessions([{ models: 2, sameName: true, ticks: 4 }])).models;
        expect(new Set(models.map((m) => m.modelFile)).size).toBe(1);
        const labels = modelShortLabels(models);
        expect(models.map((m) => labels.get(m.key)).sort()).toEqual(["synthetic-xray-12l.gguf · mapping 1", "synthetic-xray-12l.gguf · mapping 2"]);
        expect(new Set(labels.values()).size).toBe(2);
    });

    it("two X-ray instances watching the same file on one node: the producer instance", () => {
        const models = buildXray3dView(mergedXraySessions([{ ticks: 4 }, { instanceId: "xr-0000000000b2", ticks: 4 }])).models;
        const labels = modelShortLabels(models);
        expect(models.map((m) => labels.get(m.key)).sort()).toEqual(["synthetic-xray-12l.gguf · xr-0000000000b2", "synthetic-xray-12l.gguf · xr-5f3a9c1d2e44"]);
    });

    it("the same file on two nodes: the node", () => {
        const labels = modelShortLabels([mappedModel("xr-a", 1, 4, { node: "alpha" }), mappedModel("xr-b", 1, 4, { node: "beta" })]);
        expect([...labels.values()]).toEqual(["m.gguf · alpha", "m.gguf · beta"]);
    });
});

describe("layoutModels: the models one behind another", () => {
    for (const count of [2, 3, 4]) {
        it(`${count} models: no model's bounds touch another's, each has its name in the gap behind it, and each keeps its one-model layout`, () => {
            const models = family(count);
            const layout = layoutModels(parts(models), NO_GPU);
            expect(layout.models.map((m) => m.key)).toEqual(models.map((m) => m.key));
            expect(layout.plates).toHaveLength(count);
            expect(layout.mode).toBe("tensors");

            // No overlap, and a whole gap between each two neighbours, the first model furthest back.
            const bounds = layout.models.map((m) => m.bounds!);
            for (let i = 0; i < count; i += 1) {
                for (let j = i + 1; j < count; j += 1) {
                    expect(overlap(boxOf(bounds[i]!), boxOf(bounds[j]!)), `models ${i} and ${j}`).toBe(false);
                }
                if (i > 0) {
                    // Wider with three and four models: the picture is smaller then, and a name is not.
                    expect(bounds[i]!.min[2] - bounds[i - 1]!.max[2]).toBeCloseTo(modelGap(count), 9);
                    expect(modelGap(count)).toBe(MODEL_GAP + MODEL_GAP_STEP * (count - 2));
                }
            }
            // The whole is centred on z.
            expect(bounds[0]!.min[2] + bounds[count - 1]!.max[2]).toBeCloseTo(0, 9);

            // A label per model, in the gap behind it (above its back edge), most important of all labels.
            const names = layout.labels.filter((l) => l.kind === "model");
            expect(names.map((l) => l.text)).toEqual(models.map((m) => m.modelFile));
            expect(layout.labels.slice(0, count).every((l) => l.kind === "model")).toBe(true);
            names.forEach((l, i) => {
                expect(l.id).toBe(`model:${i}`);
                expect(l.z).toBeLessThan(bounds[i]!.min[2]);
                expect(l.x).toBeCloseTo(bounds[i]!.max[0], 9);
                expect(l.y).toBeCloseTo(bounds[i]!.max[1], 9);
                if (i > 0) {
                    expect(l.z, "inside the gap").toBeGreaterThan(bounds[i - 1]!.max[2]);
                }
            });

            // Each model's blocks, columns, rows and labels are those of its own one-model layout, moved along z only.
            let first = 0;
            models.forEach((model, i) => {
                const alone = layoutModel(model, []);
                const slot = layout.models[i]!;
                expect([slot.first, slot.count]).toEqual([first, alone.blocks.length]);
                const dz = slot.bounds!.min[2] - alone.blockBounds!.min[2];
                const mine = layout.blocks.slice(slot.first, slot.first + slot.count);
                const columnBase = mine[0]!.column - alone.blocks[0]!.column;
                const rowBase = mine[0]!.row - alone.blocks[0]!.row;
                mine.forEach((b, k) => {
                    const a = alone.blocks[k]!;
                    expect(b.index).toBe(first + k);
                    expect([b.x, b.y, b.sx, b.sy, b.sz]).toEqual([a.x, a.y, a.sx, a.sy, a.sz]);
                    expect(b.z).toBeCloseTo(a.z + dz, 9);
                    expect(layout.columns[b.column]).toEqual(alone.columns[b.column - columnBase]);
                    expect(layout.rows[b.row]!.group).toBe(alone.rows[b.row - rowBase]!.group);
                    expect(layout.rows[b.row]!.y).toBe(alone.rows[b.row - rowBase]!.y);
                });
                expect(slot.rows).toEqual(alone.rows.map((r) => r.group));
                const own = layout.labels.filter((l) => l.id.startsWith(`m${i}:`));
                expect(own.map((l) => [l.id.slice(`m${i}:`.length), l.text, l.x, l.y])).toEqual(alone.labels.map((l) => [l.id, l.text, l.x, l.y]));
                own.forEach((l, k) => expect(l.z).toBeCloseTo(alone.labels[k]!.z + dz, 9));
                // Row labels keep their other anchors. Layer numbers keep theirs only in the frontmost model: behind
                // another model's name a number of the model behind would read as one of the model in front.
                own.forEach((l, k) => {
                    const alt = alone.labels[k]!.alt;
                    if (l.kind === "layer" && i < count - 1) {
                        expect(alt?.length).toBeGreaterThan(0);
                        expect(l.alt).toBeUndefined();
                    } else {
                        expect(l.alt?.map((p) => [p[0], p[1]])).toEqual(alt?.map((p) => [p[0], p[1]]));
                        l.alt?.forEach((p, n) => expect(p[2]).toBeCloseTo(alt![n]![2] + dz, 9));
                    }
                });
                first += alone.blocks.length;
            });
            expect(layout.blocks).toHaveLength(first);
            expect(layout.blocks.every((b, i) => b.index === i)).toBe(true);
            // The camera frames every model: the points to fit reach from the first model's name to the last model's front labels.
            const zs = framePoints(layout).map((p) => p[2]);
            expect(Math.min(...zs)).toBeLessThan(bounds[0]!.min[2]);
            expect(Math.max(...zs)).toBeGreaterThan(bounds[count - 1]!.max[2]);
        });
    }

    it("the label kinds come in the order names, caps, rows, adapters, layer numbers, whatever model they belong to", () => {
        const layout = layoutModels(parts(family(3)), new Map([["xr-a", [adapter("gpu0")]]]));
        const rank = ["model", "cap", "row", "gpu", "layer"];
        const kinds = layout.labels.map((l) => rank.indexOf(l.kind));
        expect(kinds).toEqual([...kinds].sort((a, b) => a - b));
        expect(new Set(layout.labels.map((l) => l.id)).size).toBe(layout.labels.length);
    });

    it("a long name is cut in the scene label only", () => {
        const long = "a-very-long-model-file-name-that-would-cross-the-whole-canvas-at-any-size.gguf";
        const layout = layoutModels([{ model: family(1)[0]!, label: long, process: "xr-a" }, { model: family(2)[1]!, label: "b.gguf", process: "xr-a" }], NO_GPU);
        const text = layout.labels.find((l) => l.id === "model:0")!.text;
        expect(text).toHaveLength(MODEL_LABEL_MAX);
        expect(text).toBe(`${long.slice(0, 24)}…${long.slice(-23)}`);
    });

    it("two mappings of a long file have distinct scene labels with their mapping suffixes", () => {
        const modelFile = `${"long-file-name-".repeat(7)}.gguf`;
        const models = [1, 2].map((mapping) => mappedModel("xr-a", mapping, 4, { modelFile, model: "twins" }));
        const labels = layoutModels(parts(models), NO_GPU).labels.filter((label) => label.kind === "model").map((label) => label.text);
        expect(labels).toHaveLength(2);
        expect(new Set(labels).size).toBe(2);
        labels.forEach((label, i) => {
            expect(label.endsWith(` · mapping ${i + 1}`)).toBe(true);
            expect(label.length).toBeLessThanOrEqual(MODEL_LABEL_MAX);
        });
    });

    it("a model without blocks takes no room and has no name in the scene; the others stand as they would without it", () => {
        const waiting = tensorModel([], { key: "xr-a#9", instance: "xr-a", mapping: 9, mode: "none", modelFile: "late.gguf" });
        const [a, b] = family(2);
        const withIt = layoutModels(parts([a!, waiting, b!]), NO_GPU);
        const without = layoutModels(parts([a!, b!]), NO_GPU);
        expect(withIt.models.map((m) => [m.count, m.bounds === null])).toEqual([[without.models[0]!.count, false], [0, true], [without.models[1]!.count, false]]);
        expect(withIt.blocks).toEqual(without.blocks);
        expect(withIt.labels.filter((l) => l.kind === "model").map((l) => l.id)).toEqual(["model:0", "model:2"]);
    });

    it("an undrawn model with a colliding name does not rename a drawn model", () => {
        const [waitingName, visibleName] = ["a", "b"].map((middle) => `${"p".repeat(35)}${middle}${"q".repeat(35)}`);
        const waiting: ModelPart = {
            model: tensorModel([], { key: "xr-a#9", mode: "none" }),
            label: waitingName!,
            process: "xr-a",
        };
        const visible: ModelPart = { model: family(1)[0]!, label: visibleName!, process: "xr-a" };
        const alone = layoutModels([visible], NO_GPU).labels.filter((label) => label.kind === "model").map((label) => label.text);
        const withWaiting = layoutModels([waiting, visible], NO_GPU).labels.filter((label) => label.kind === "model").map((label) => label.text);
        expect(alone).toHaveLength(1);
        expect(withWaiting).toEqual(alone);
    });

    it("layers-mode and tensors-mode models stand in one layout; with no tensors model the mode is layers, with no block it is empty", () => {
        const slabs = layersModel([1, 0.5, 0], { key: "xr-b|old.gguf", instance: "xr-b", modelFile: "old.gguf" });
        const mixed = layoutModels(parts([family(1)[0]!, slabs]), NO_GPU);
        expect([mixed.mode, mixed.models.map((m) => m.mode)]).toEqual(["tensors", ["tensors", "layers"]]);
        expect(layoutModels(parts([slabs, layersModel([1, 1], { key: "xr-c|o.gguf", instance: "xr-c", modelFile: "o.gguf" })]), NO_GPU).mode).toBe("layers");
        const none = layoutModels(parts([tensorModel([], { mode: "none" }), tensorModel([], { key: "k2", mode: "none" })]), NO_GPU);
        expect([none.mode, none.blocks.length, none.plates.length, none.frame]).toEqual(["empty", 0, 0, null]);
    });

    it("the key changes with the models, their names and their tables, and not with residency", () => {
        const models = family(2);
        const key = layoutModelsKey(parts(models), NO_GPU);
        expect(layoutModels(parts(models), NO_GPU).key).toBe(key);
        const warmer = models.map((m) => ({ ...m, tensors: m.tensors.map((t) => ({ ...t, ratio: 0.2, faultsTotal: 3 })) }));
        expect(layoutModelsKey(parts(warmer), NO_GPU)).toBe(key);
        expect(layoutModelsKey(parts([...models].reverse()), NO_GPU)).not.toBe(key);
        expect(layoutModelsKey(parts(family(3)), NO_GPU)).not.toBe(key);
        expect(layoutModelsKey(parts(models).map((p) => ({ ...p, label: `${p.label} · x` })), NO_GPU)).not.toBe(key);
        // A note after a model's name is drawn too: the labels are written again when it comes or goes.
        const noted = parts(models).map((p, i) => (i === 1 ? { ...p, note: "placement not reported" } : p));
        expect(layoutModelsKey(noted, NO_GPU)).not.toBe(key);
        const names = (list: ModelPart[]) => layoutModels(list, NO_GPU).labels.filter((l) => l.kind === "model").map((l) => [l.text, l.short]);
        const plain = names(parts(models));
        expect(plain.map(([, short]) => short)).toEqual([undefined, undefined]);
        // The name with the note, and the name alone for a canvas the note has no room in.
        expect(names(noted)).toEqual([plain[0], [`${plain[1]![0]} · placement not reported`, plain[1]![0]]]);
        expect(layoutModelsKey(parts(models), new Map([["xr-a", [adapter("gpu0")]]]))).not.toBe(key);
        // Never the key of a one-model layout, so going from one to all always lays out again.
        expect(key.startsWith("all|")).toBe(true);
        expect(layoutModel(models[0]!, []).key.startsWith("all|")).toBe(false);
    });
});

describe("layoutModels: GPU columns are per process", () => {
    const gpuOf = (layout: MemoryLayout): [string | undefined, string][] => layout.gpu.map((g) => [g.process, g.luid]);

    it("two models of one process share one set of columns, beside both", () => {
        const models = family(2);
        const layout = layoutModels(parts(models), new Map([["xr-a", [adapter("gpu0"), adapter("gpu1")]]]));
        expect(gpuOf(layout)).toEqual([["xr-a", "gpu0"], ["xr-a", "gpu1"]]);
        const [back, front] = layout.models.map((m) => m.bounds!);
        const widest = Math.max(back!.max[0], front!.max[0]);
        expect(layout.gpu[0]!.x).toBeCloseTo(widest + GPU_GAP + GPU_SIZE / 2, 9);
        expect(layout.gpu[1]!.x - layout.gpu[0]!.x).toBeCloseTo(GPU_PITCH, 9);
        // In the middle of the two models' span on z, and over no block.
        expect(layout.gpu[0]!.z).toBeCloseTo((back!.min[2] + front!.max[2]) / 2, 9);
        expect(layout.blocks.some((b) => layout.gpu.some((g) => overlap(b, g)))).toBe(false);
        expect(layout.labels.filter((l) => l.kind === "gpu").map((l) => l.id)).toEqual(["gpu:0", "gpu:1"]);
    });

    it("two processes get a set each, also for the same adapter, each beside its own model", () => {
        const a = mappedModel("xr-a", 1, 12);
        const b = mappedModel("xr-b", 1, 6);
        const byInstance = new Map([
            ["xr-a", [adapter("gpu0", "GPU", { processDedicated: 1 })]],
            ["xr-b", [adapter("gpu0", "GPU", { processDedicated: 2 })]],
        ]);
        const layout = layoutModels(parts([a, b]), byInstance);
        expect(gpuOf(layout)).toEqual([["xr-a", "gpu0"], ["xr-b", "gpu0"]]);
        layout.gpu.forEach((g, i) => {
            const own = layout.models[i]!.bounds!;
            expect(g.z).toBeCloseTo((own.min[2] + own.max[2]) / 2, 9);
            expect(g.x).toBeCloseTo(own.max[0] + GPU_GAP + GPU_SIZE / 2, 9);
        });
        // Each column is where the one-model view has it beside that model.
        const alone = layoutModel(b, byInstance.get("xr-b")!);
        expect([layout.gpu[1]!.x, layout.gpu[1]!.y, layout.gpu[1]!.sy]).toEqual([alone.gpu[0]!.x, alone.gpu[0]!.y, alone.gpu[0]!.sy]);
        // The panel reads each column's own process numbers.
        const shown = showModels([a, b], modelShortLabels([a, b]), "resident").shown;
        const owners = ["xr-a", "xr-b"].map((key) => ({ key, pid: null, gpu: byInstance.get(key)!, models: shown.filter((s) => s.model.instance === key).map((s) => s.label) }));
        expect(shownGpu(layout.gpu, owners).map((g) => [g.owner.key, g.adapter.processDedicated, g.owner.models])).toEqual([
            ["xr-a", 1, ["m.gguf · xr-a"]],
            ["xr-b", 2, ["m.gguf · xr-b"]],
        ]);
    });

    it("three models of two processes: two sets; a process without a GPU sample or without a drawn model has none", () => {
        const models = [mappedModel("xr-a", 1, 6), mappedModel("xr-a", 2, 4), mappedModel("xr-b", 1, 4)];
        const both = layoutModels(parts(models), new Map([["xr-a", [adapter("gpu0")]], ["xr-b", [adapter("gpu0")]]]));
        expect(gpuOf(both)).toEqual([["xr-a", "gpu0"], ["xr-b", "gpu0"]]);
        expect(gpuOf(layoutModels(parts(models), new Map([["xr-b", [adapter("gpu0")]]])))).toEqual([["xr-b", "gpu0"]]);
        const waiting = tensorModel([], { key: "xr-c#1", instance: "xr-c", mapping: 1, mode: "none" });
        expect(gpuOf(layoutModels(parts([models[0]!, waiting]), new Map([["xr-c", [adapter("gpu0")]]])))).toEqual([]);
    });

    it("the SYNTHETIC fixtures: one process with a main and a draft model has one column, two instances have two", () => {
        const one = buildXray3dView(mergedXraySessions([{ models: 2, ticks: 6 }]));
        const oneModels = modelsInView(one.models);
        expect(oneModels).toHaveLength(2);
        const columns = (view: typeof one, models: readonly Xray3dModel[]) => {
            const shown = showModels(models, modelShortLabels(view.models), "resident").shown;
            return layoutModels(modelParts(shown, view.processOf), new Map(gpuOwners(shown, view.processOf).map((o) => [o.key, o.gpu]))).gpu;
        };
        expect(columns(one, oneModels)).toHaveLength(1);
        const two = buildXray3dView(mergedXraySessions([{ ticks: 6 }, { instanceId: "xr-0000000000b2", layers: 6, ticks: 6 }]));
        const twoModels = modelsInView(two.models);
        // The fixture gives every instance its own pid: two processes.
        expect(two.processes.map((p) => p.instances).flat().sort()).toEqual(["xr-0000000000b2", "xr-5f3a9c1d2e44"]);
        expect(columns(two, twoModels).map((g) => g.process)).toEqual(twoModels.map((m) => two.processOf.get(m.instance)!.key));
        // The one-model view's list is still one entry per adapter.
        expect(two.gpu).toHaveLength(1);
    });
});

/** A two-tensor model with the given hard-fault totals (null: no total). */
function faulting(instance: string, totals: (number | null)[], extra: Partial<Xray3dModel> = {}): Xray3dModel {
    return tensorModel(
        totals.map((n, i) => tensor(`blk.${i}.attn_q.weight`, i, "attn", 8 * 1024 * 1024, { faultsTotal: n, faultBytesTotal: n === null ? null : n * 4096 })),
        { key: `${instance}#1`, instance, mapping: 1, modelFile: `${instance}.gguf`, model: instance, ...extra },
    );
}

describe("showModels: rows and colour scales of the models shown together", () => {
    it("rows count through the models, carry their model, and have ids that are unique among models with the same tensor names", () => {
        const models = [mappedModel("xr-a", 1, 2), mappedModel("xr-a", 2, 2)];
        const { shown, by, fallback } = showModels(models, modelShortLabels(models), "resident");
        expect([by, fallback]).toEqual(["resident", ""]);
        const rows = shown.flatMap((s) => s.rows);
        expect(rows.map((r) => r.index)).toEqual(rows.map((_, i) => i));
        expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
        expect(rows[0]!.id).toBe(shownRowId("xr-a#1", "token_embd.weight"));
        expect(shown[1]!.rows[0]!.id).toBe("6:xr-a#2/token_embd.weight");
        expect(shown.map((s) => s.rows[0]!.model)).toEqual([
            { key: "xr-a#1", label: "m.gguf · mapping 1", slot: 0 },
            { key: "xr-a#2", label: "m.gguf · mapping 2", slot: 1 },
        ]);
        // The rows line up with the layout's blocks.
        const layout = layoutModels(parts(models), NO_GPU);
        expect(layout.models.map((m) => [m.first, m.count])).toEqual(shown.map((s) => [s.rows[0]!.index, s.rows.length]));
    });

    it("Hard faults is relative to each model's own busiest tensor", () => {
        const models = [faulting("xr-a", [40, 10, 0]), faulting("xr-b", [4, 1, 0])];
        const { shown, by } = showModels(models, modelShortLabels(models), "faults");
        expect(by).toBe("faults");
        expect(shown.map((s) => [s.scale.by, s.scale.faultMax, s.reason])).toEqual([["faults", 40, null], ["faults", 4, null]]);
        // 4 faults are the red of the second model (its maximum) and would be the green of the first.
        expect(shown.map((s) => s.rows.map((r) => rowTone(r, s.scale)))).toEqual([[1, 3, 0], [1, 3, 0]]);
        expect(faultTone(4, 40)).toBe(4);
        const key = shownColourKey("faults", shown);
        expect([key.title, key.label, key.note]).toEqual(["Hard faults (max per model)", "Block colour: hard faults against each model's own maximum", ""]);
        expect(key.entries.map((e) => e.text)).toEqual(["none", "<25%", "25–49%", "50–89%", "90%+"]);
        expect(shownColourLegend("faults", shown).lead).toBe("Colour: hard faults against each model's own busiest tensor; the maximum of each model is listed with it below");
        // The legend names each model's maximum.
        expect(shownModelLines("faults", shown)).toEqual(["xr-a.gguf: 3 tensors, largest hard-fault total 40", "xr-b.gguf: 3 tensors, largest hard-fault total 4"]);
        // The readout says where a total stands against its own model's maximum.
        expect(rowFacts(shown[1]!.rows[0]!, shown[1]!.scale)).toContain("hard faults 4 (16.0 KiB), 90% or more of its model's maximum of 4");
    });

    it("a mode one model has no data for: that model is drawn in the Resident tones with its reason, and the key says so", () => {
        const untraced = faulting("xr-b", [null, null]);
        const models = [faulting("xr-a", [8, 0]), untraced];
        const { shown, by, fallback } = showModels(models, modelShortLabels(models), "faults");
        expect([by, fallback]).toEqual(["faults", ""]);
        expect(shown.map((s) => [s.scale.by, s.reason])).toEqual([["faults", null], ["resident", NEEDS_HARD_FAULTS]]);
        // Nothing of the second model is drawn from fault data it does not have: its tones are its resident shares.
        expect(shown[1]!.rows.map((r) => rowTone(r, shown[1]!.scale))).toEqual([4, 4]);
        expect(shownColourKey("faults", shown).note).toBe("1 model in the Resident tones (see the legend)");
        expect(shownModelLines("faults", shown)).toEqual([
            "xr-a.gguf: 2 tensors, largest hard-fault total 8",
            "xr-b.gguf: 2 tensors, in the Resident tones (Hard faults: needs X-ray started with --hard-faults)",
        ]);
        // The option stays enabled: one model has the data.
        expect(shownColourReasons(shown)).toEqual([null, null, null]);
    });

    it("Last change with a layers-mode model beside a tensors-mode one: the layers model is in the Resident tones", () => {
        const slabs = layersModel([1, 0.2], { key: "xr-b|old.gguf", instance: "xr-b", modelFile: "old.gguf" });
        const models = [mappedModel("xr-a", 1, 2), slabs];
        const { shown, by } = showModels(models, modelShortLabels(models), "recency");
        expect(by).toBe("recency");
        expect(shown.map((s) => [s.scale.by, s.reason])).toEqual([["recency", null], ["resident", NEEDS_TENSOR_LIST]]);
        expect(shownModelLines("recency", shown)[1]).toBe("old.gguf: per-layer residency only, 2 layer cells, in the Resident tones (Last change: needs the per-tensor list (X-ray 0.2.0 or newer))");
        expect(shownModelLines("resident", showModels(models, modelShortLabels(models), "resident").shown)).toEqual(["m.gguf: 21 tensors", "old.gguf: per-layer residency only, 2 layer cells"]);
    });

    it("a mode no model has data for falls back to Resident for all and says why, each reason once", () => {
        const models = [faulting("xr-a", [null]), faulting("xr-b", [null]), faulting("xr-c", [null], { hardFaultTracing: "on" })];
        const { shown, by, fallback } = showModels(models, modelShortLabels(models), "faults");
        expect(by).toBe("resident");
        expect(fallback).toBe("Hard faults is not available at the replay cursor: needs X-ray started with --hard-faults; no hard-fault totals in view. Showing Resident until the data returns.");
        expect(shown.every((s) => s.scale.by === "resident" && s.reason === null)).toBe(true);
        expect(shownColourReasons(shown)).toEqual([null, "Needs X-ray started with --hard-faults; no hard-fault totals in view", null]);
        expect(shownColourKey("resident", shown)).toMatchObject({ title: "Resident", note: "" });
    });

    it("all totals at zero, and a model with rows that have no total: the key says both", () => {
        const zero = [faulting("xr-a", [0, 0]), faulting("xr-b", [0, null])];
        const key = shownColourKey("faults", showModels(zero, modelShortLabels(zero), "faults").shown);
        expect(key.note).toBe("no hard faults recorded");
        expect(key.entries[0]!.text).toBe("none or no total");
        expect(shownColourLegend("faults", showModels(zero, modelShortLabels(zero), "faults").shown).note).toBe("No hard faults recorded");
    });

    it("an unmapped listed model is named in the legend as not shown", () => {
        const models = family(2);
        const shown = showModels(models, modelShortLabels(models), "resident").shown;
        expect(shownModelLines("resident", shown, ["gone.gguf"]).at(-1)).toBe("gone.gguf: unmapped, not shown");
    });
});

describe("one selection across the models: the readout and the hover label name the model", () => {
    const models = [mappedModel("xr-a", 1, 2), mappedModel("xr-a", 2, 2)];
    const { shown } = showModels(models, modelShortLabels(models), "resident");

    it("the first line of a row's facts is its model, and only while several models are shown", () => {
        const row = shown[1]!.rows.find((r) => r.name === "blk.1.attn_q.weight")!;
        const facts = rowFacts(row, shown[1]!.scale);
        expect(facts[0]).toBe("model m.gguf · mapping 2");
        expect(facts[1]).toBe("Q4_K · 8.0 MiB · layer 1 · group attn");
        // The same tensor in the one-model view has the same lines without the first.
        const alone = showModels([models[1]!], modelShortLabels(models), "resident").shown[0]!.rows.find((r) => r.name === row.name)!;
        expect(rowFacts({ ...alone, model: undefined }, shown[1]!.scale)).toEqual(facts.slice(1));
    });

    it("the same tensor name in two models is two rows, each found by its own id", () => {
        const ids = shown.map((s) => s.rows.find((r) => r.name === "blk.0.attn_q.weight")!.id);
        expect(ids).toEqual(["6:xr-a#1/blk.0.attn_q.weight", "6:xr-a#2/blk.0.attn_q.weight"]);
        // What the panel keeps of a selection: the model's key and the row's own id.
        const picked = shown[1]!.rows.find((r) => r.id === ids[1])!;
        expect([picked.model!.key, shownRowParts(picked.id)]).toEqual(["xr-a#2", { key: "xr-a#2", id: "blk.0.attn_q.weight" }]);
    });

    it("the table sorts by model in the order shown, the file's order inside a model", () => {
        const rows = shown.flatMap((s) => s.rows);
        expect(sortRows(rows, FILE_ORDER).map((r) => r.index)).toEqual(rows.map((r) => r.index));
        const byModel = nextSort(FILE_ORDER, "model");
        expect(byModel).toEqual({ key: "model", dir: "asc" });
        expect(sortRows(rows, byModel).map((r) => r.index)).toEqual(rows.map((r) => r.index));
        const turned = sortRows(rows, nextSort(byModel, "model"));
        expect(turned.map((r) => r.model!.slot)).toEqual([...shown[1]!.rows.map(() => 1), ...shown[0]!.rows.map(() => 0)]);
        expect(turned.slice(0, 3).map((r) => r.index)).toEqual(shown[1]!.rows.slice(0, 3).map((r) => r.index));
    });

    it("the count line, the summary and the notices name what is listed", () => {
        const rows = shown.flatMap((s) => s.rows);
        expect(shownCountText(rows, 2, false)).toBe("42 tensors of 2 models · model and file order");
        expect(shownCountText(shown[0]!.rows, 1, true)).toBe("21 tensors of 1 model");
        expect(shownCountText([], 2, false)).toBe("");
        const slabs = layersModel([1, 0.2], { key: "xr-b|old.gguf", instance: "xr-b", modelFile: "old.gguf" });
        const mixed = showModels([models[0]!, slabs], modelShortLabels([models[0]!, slabs]), "resident").shown;
        expect(shownCountText(mixed.flatMap((s) => s.rows), 2, false)).toBe("21 tensors and 2 layer cells of 2 models · model and file order");
        const summary = shownSummary(shown, () => true);
        expect(summary.startsWith("2 models at the replay cursor, drawn one behind another. m.gguf · mapping 1 on host (synthetic data): 21 tensors")).toBe(true);
        expect(summary).toContain("m.gguf · mapping 2 on host (synthetic data): 21 tensors");
        // Each model's own notice, led by its name; the WebGL note once.
        const notices = shownNotices(mixed, false);
        expect(notices.map((n) => n.id)).toEqual(["webgl", "layers"]);
        expect(notices[1]!.strong).toBe("old.gguf: Per-tensor detail needs Sonder X-ray 0.2.0 or newer. ");
        // Of that model's X-ray, not of "this session": the other model's tensors are on screen.
        expect(notices[1]!.text).toBe("Its X-ray reports per-layer residency only: one layer cell per layer.");
        expect(shownNotices(shown, true)).toEqual([]);
    });
});

describe("cullLabels: a model's name", () => {
    const name = (x: number, y: number, text = "synthetic-xray-12l.gguf · mapping 2"): ProjectedLabel => ({ id: "model:0", text, kind: "model", x, y, visible: true });

    it("ends at its anchor and sits above it", () => {
        const box = labelBox(name(300, 200));
        expect([box.left + box.width, box.top + box.height]).toEqual([300, 200]);
    });

    it("wins over a layer number placed after it, and is moved in from the left and the top edge instead of dropped", () => {
        const layer: ProjectedLabel = { id: "m0:layer:0", text: "L0", kind: "layer", x: 270, y: 186, visible: true };
        expect(cullLabels([name(300, 200), layer], 600, 400).map((l) => l.id)).toEqual(["model:0"]);
        const width = labelBox(name(0, 0)).width;
        // A name longer than the room left of its anchor is moved in from the left edge, and from the top edge.
        const moved = cullLabels([name(100, 6)], 600, 400)[0]!;
        expect(moved.x).toBeCloseTo(width, 9);
        expect(labelBox(moved).left).toBeCloseTo(0, 9);
        expect(labelBox(moved).top).toBe(0);
    });

    it("keeps clear of a box over the canvas (the colour key): a label under it goes to its other anchor, or is left out", () => {
        const key = { left: 8, top: 360, width: 320, height: 28 };
        const under: ProjectedLabel = { id: "m1:layer:0", text: "L0", kind: "layer", x: 100, y: 370, visible: true };
        const clear: ProjectedLabel = { id: "m1:layer:5", text: "L5", kind: "layer", x: 420, y: 370, visible: true };
        expect(cullLabels([under, clear], 600, 400).map((l) => l.id)).toEqual(["m1:layer:0", "m1:layer:5"]);
        expect(cullLabels([under, clear], 600, 400, [key]).map((l) => l.id)).toEqual(["m1:layer:5"]);
        const moved = cullLabels([{ ...under, alt: [{ x: 100, y: 330, visible: true }] }], 600, 400, [key]);
        expect(moved.map((l) => [l.id, l.y])).toEqual([["m1:layer:0", 330]]);
    });
});
