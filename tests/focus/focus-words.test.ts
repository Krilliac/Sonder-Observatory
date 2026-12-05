import { describe, expect, it } from "vitest";
import type { Focus } from "../../src/focus/focus";
import {
    CHIP_TITLE,
    focusWords,
    layerRangeText,
    LINKED_MARK,
    MODEL_KIND,
    modelRowLink,
    modelRowState,
    STRUCTURE_LEGEND,
    STRUCTURE_MEASURES,
    structureClause,
    STRUCTURE_SHORT,
    STRUCTURE_STATE,
    type FocusLinkState,
    type FocusTarget,
    type FocusWordsInput,
} from "../../src/focus/words";

// SYNTHETIC: the identities below are written out by hand. The IDs are made unlike any word of a sentence so a
// sentence that carried one would be seen.
const IDS = ["node-zq7", "inst-zq7", "mi-zq7"];

function focus(layer: number | null, from: Focus["from"] = "inference"): Focus {
    return { model: { node: IDS[0]!, synthetic: true, instance: IDS[1]!, modelInstanceId: IDS[2]!, name: "qwen2.5:7b" }, layer, from };
}

const LINKED: FocusLinkState = { kind: "linked", names: ["qwen2.5:7b"], byName: false };

function words(tab: FocusWordsInput["tab"], f: Focus | null, target: FocusTarget | null, link: FocusLinkState = LINKED, outlined = true, several = false) {
    return focusWords({ tab, focus: f, target, link, outlined, several });
}

describe("the chip of the linked focus", () => {
    it("names the layer", () => {
        const w = words("memory", focus(12), { kind: "layer", from: 12, to: 12 });
        expect(w.chip).toBe("linked: layer 12");
        expect(w.chipLabel).toBe("linked: layer 12. Clear the link in both tabs.");
        expect(w.chipTitle).toBe(CHIP_TITLE);
    });

    it("names the layers of the cell that holds the layer", () => {
        expect(words("memory", focus(13), { kind: "layer", from: 12, to: 15 }).chip).toBe("linked: layers 12–15");
        expect(layerRangeText(12, 15)).toBe("layers 12–15");
        expect(layerRangeText(12, 12)).toBe("layer 12");
    });

    it("names the model for a focus on the model as a whole", () => {
        expect(words("memory", focus(null), { kind: "model" }).chip).toBe("linked: model qwen2.5:7b");
        expect(words("inference", focus(null, "memory"), { kind: "model" }).chip).toBe("linked: model qwen2.5:7b");
    });

    it("says that the model here does not have the layer, with the count the telemetry reports", () => {
        expect(words("memory", focus(40), { kind: "no-layer", layers: 32 }).chip).toBe("linked: layer 40 (not in this model: it has 32 layers)");
        expect(words("memory", focus(1), { kind: "no-layer", layers: 1 }).chip).toBe("linked: layer 1 (not in this model: it has 1 layer)");
    });

    it("says that nothing is drawn for the layer here, without saying the model lacks it", () => {
        const plane = words("inference", focus(12, "memory"), { kind: "no-place" }).chip;
        const blocks = words("memory", focus(12), { kind: "no-place" }).chip;
        expect(plane).toBe("linked: layer 12 (this model has no plane for it here)");
        expect(blocks).toBe("linked: layer 12 (no blocks for it in view)");
        for (const chip of [plane, blocks]) {
            expect(chip).not.toMatch(/not in this model|it has \d+ layers?/);
        }
    });

    it("says which model file is framed when two of the files shown are linked to the model", () => {
        expect(words("memory", focus(5), { kind: "layer", from: 5, to: 5, files: 2 }).chip).toBe("linked: layer 5 (framed in the first of 2 model files linked to this model)");
        expect(words("memory", focus(5), { kind: "layer", from: 5, to: 5, files: 1 }).chip).toBe("linked: layer 5");
    });

    it("says why nothing is outlined when the model is not shown or is unmapped", () => {
        expect(words("inference", focus(12, "memory"), { kind: "away" }).chip).toBe("linked: layer 12 of qwen2.5:7b (model not shown at the replay cursor)");
        expect(words("memory", focus(null), { kind: "away" }).chip).toBe("linked: model qwen2.5:7b (model not shown at the replay cursor)");
        expect(words("memory", focus(12), { kind: "unmapped" }).chip).toBe("linked: layer 12 (model file unmapped at the replay cursor)");
    });

    it("is absent without a focus", () => {
        const w = words("memory", null, null);
        expect(w.chip).toBe("");
        expect(w.chipLabel).toBe("");
        expect(w.legend).toBe("");
    });
});

describe("the readout line of the linked focus", () => {
    it("names the linked model in each tab", () => {
        expect(words("memory", null, null).readout).toBe("Linked to qwen2.5:7b in 3D Inference.");
        expect(words("inference", null, null).readout).toBe("Linked to 3D Memory: qwen2.5:7b.");
    });

    it("says so when the link is by the model's name alone", () => {
        const byName: FocusLinkState = { kind: "linked", names: ["qwen2.5:7b"], byName: true };
        expect(words("memory", null, null, byName).readout).toBe("Linked to qwen2.5:7b in 3D Inference (matched by model name only).");
        expect(words("inference", null, null, byName).readout).toBe("Linked to 3D Memory: qwen2.5:7b (matched by model name only).");
    });

    it("names every linked model of several", () => {
        expect(words("memory", null, null, { kind: "linked", names: ["a", "b"], byName: false }, false, true).readout).toBe("Linked to a; b in 3D Inference.");
    });

    it("says there is no linked model, and why", () => {
        expect(words("memory", null, null, { kind: "none", siModel: null }).readout).toBe("No linked model: X-ray names no Sonder Inference model for this model file.");
        expect(words("memory", null, null, { kind: "none", siModel: null }, false, true).readout).toBe("No linked model: X-ray names no Sonder Inference model for the model files shown.");
        expect(words("memory", null, null, { kind: "none", siModel: "qwen2.5:7b" }).readout).toBe("No linked model: no load of qwen2.5:7b by Sonder Inference is in view on this node.");
        expect(words("inference", null, null, { kind: "none", siModel: null }).readout).toBe("No linked model: no model file in 3D Memory names a model loaded here.");
    });

    it("says that a name two models carry links nothing", () => {
        const ambiguous: FocusLinkState = { kind: "ambiguous", name: "qwen2.5:7b", count: 2 };
        expect(words("memory", null, null, ambiguous).readout).toBe("No linked model: 2 models are named qwen2.5:7b.");
        expect(words("inference", null, null, ambiguous).readout).toBe("No linked model: 2 models are named qwen2.5:7b.");
    });

    it("is absent where the recording has no other side", () => {
        expect(words("inference", null, null, { kind: "hidden" }).readout).toBe("");
    });
});

describe("the legend entry of the linked focus", () => {
    it("is there only while the scene draws the frame", () => {
        expect(words("memory", focus(12), { kind: "layer", from: 12, to: 12 }).legend).toBe("Double frame: the linked layer, shared with 3D Inference");
        expect(words("memory", focus(13), { kind: "layer", from: 12, to: 15 }).legend).toBe("Double frame: the linked layer cell, shared with 3D Inference");
        expect(words("inference", focus(12, "memory"), { kind: "layer", from: 12, to: 12 }).legend).toBe("Double frame around a plane: the linked layer, shared with 3D Memory");
        expect(words("memory", focus(12), { kind: "layer", from: 12, to: 12 }, LINKED, false).legend).toBe("");
        expect(words("memory", focus(null), { kind: "model" }).legend).toBe("");
        expect(words("memory", focus(40), { kind: "no-layer", layers: 32 }).legend).toBe("");
    });
});

describe("every word of the linked focus", () => {
    const targets: (FocusTarget | null)[] = [
        null,
        { kind: "model" },
        { kind: "layer", from: 12, to: 12 },
        { kind: "layer", from: 12, to: 15 },
        { kind: "no-layer", layers: 32 },
        { kind: "layer", from: 5, to: 5, files: 2 },
        { kind: "no-place" },
        { kind: "away" },
        { kind: "unmapped" },
    ];
    const links: FocusLinkState[] = [
        { kind: "hidden" },
        { kind: "none", siModel: null },
        { kind: "none", siModel: "qwen2.5:7b" },
        { kind: "ambiguous", name: "qwen2.5:7b", count: 2 },
        LINKED,
        { kind: "linked", names: ["qwen2.5:7b"], byName: true },
    ];
    const all: { where: string; text: string }[] = [];
    for (const tab of ["inference", "memory"] as const) {
        for (const target of targets) {
            for (const link of links) {
                for (const layer of [null, 12]) {
                    for (const outlined of [true, false]) {
                        const w = focusWords({ tab, focus: target === null ? null : focus(layer, tab === "memory" ? "inference" : "memory"), target, link, outlined });
                        const where = `${tab} ${target?.kind ?? "no focus"} ${link.kind} layer:${layer} outlined:${outlined}`;
                        all.push({ where, text: w.chip }, { where, text: w.chipLabel }, { where, text: w.chipTitle }, { where, text: w.readout }, { where, text: w.legend });
                    }
                }
            }
        }
    }
    const fixed = [LINKED_MARK, MODEL_KIND, STRUCTURE_STATE, STRUCTURE_SHORT, STRUCTURE_LEGEND, STRUCTURE_MEASURES, structureClause(0), structureClause(28), CHIP_TITLE, modelRowState(null), modelRowState(1), modelRowState(32), modelRowLink("identity"), modelRowLink("name"), modelRowLink(null)];

    it("carries no internal ID", () => {
        expect(all.length).toBeGreaterThan(1000);
        const carrying = [...all, ...fixed.map((text) => ({ where: "fixed", text }))].filter((t) => IDS.some((id) => t.text.includes(id)) || /\b(?:tupleKey|layer-slot|model_instance_id|si_model|undefined|null|NaN)\b/.test(t.text));
        expect(carrying).toEqual([]);
    });

    it("says in words what the frame and the chip show, never by colour alone", () => {
        for (const t of all) {
            expect(t.text, t.where).not.toMatch(/\b(?:white|blue|green|red|amber|yellow|grey|gray|purple|highlighted)\b/i);
        }
        const chips = all.filter((t, i) => i % 5 === 0 && t.text !== "");
        expect(chips.length).toBeGreaterThan(100);
        for (const chip of chips) {
            expect(chip.text, chip.where).toMatch(/^linked: (?:layer \d+|layers \d+–\d+|model \S+)/);
        }
    });

    it("says the same of a focus whichever tab set it", () => {
        const target: FocusTarget = { kind: "layer", from: 12, to: 12 };
        expect(words("memory", focus(12, "inference"), target)).toEqual(words("memory", focus(12, "memory"), target));
    });

    it("words the rows of a model and of a structure plane", () => {
        expect(modelRowState(32)).toBe("32 layers");
        expect(modelRowState(1)).toBe("1 layer");
        expect(modelRowState(null)).toBe("layer count not reported");
        expect(modelRowLink("identity")).toBe("linked to 3D Memory");
        expect(modelRowLink("name")).toBe("linked to 3D Memory by model name only");
        expect(modelRowLink(null)).toBe("no linked model file in 3D Memory");
        expect(STRUCTURE_STATE).toBe("structure only, no timing at this level");
        expect(LINKED_MARK).toBe("linked");
        expect(STRUCTURE_MEASURES).toBe("no layer events");
        expect(structureClause(0)).toBe("");
        expect(structureClause(28)).toBe(" (28 from a model's layer count alone, without timing)");
    });
});
