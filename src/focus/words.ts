/**
 * Every word of the linked focus, for both tabs: the chip, the readout line, the legend entry and the marks in
 * the tables. Pure (no DOM), like `shownWords` (src/xray3d/showWords.ts) and `ridgeWords`
 * (src/inference3d/tokenRidge.ts): the panels write these strings and word nothing themselves.
 *
 * No sentence here carries an internal id (a row id, a model key, an entity id): models are named by the name
 * Sonder Inference loaded them under, layers by their number.
 */
import type { Focus } from "./focus";

/** Where the focus is in the tab that shows it. */
export type FocusTarget =
    /** The model is here; a focus on the model as a whole outlines nothing. */
    | { kind: "model" }
    /** The layer is here and outlined: one layer (`from` = `to`) or the layer cell that contains it. */
    | { kind: "layer"; from: number; to: number }
    /** The model is here but has no such layer. `layers`: how many it has, when that is known. */
    | { kind: "no-layer"; layers: number | null }
    /** 3D Inference: the model is here but no layer planes are drawn for it. */
    | { kind: "no-planes" }
    /** The model is not shown in this tab at the replay cursor. */
    | { kind: "away" }
    /** 3D Memory: the model's file is unmapped at the replay cursor. */
    | { kind: "unmapped" };

/** How the models this tab shows stand to the other tab's. */
export type FocusLinkState =
    /** Nothing to say: the recording has no other side (3D Inference without X-ray events). */
    | { kind: "hidden" }
    /** No model here is linked. `siModel`: the name X-ray gives when no load of it is in view; null when it gives none. */
    | { kind: "none"; siModel: string | null }
    /** A name X-ray gives is carried by several loaded models. */
    | { kind: "ambiguous"; name: string; count: number }
    /** The linked models' names, as Sonder Inference loaded them; `byName` when a link is by the name alone. */
    | { kind: "linked"; names: readonly string[]; byName: boolean };

export interface FocusWordsInput {
    tab: "inference" | "memory";
    focus: Focus | null;
    /** Where the focus is in this tab; null without a focus. */
    target: FocusTarget | null;
    link: FocusLinkState;
    /** True while this tab's scene draws the outline (WebGL is up and the target is a layer). */
    outlined: boolean;
    /** 3D Memory, "Show: All models": the sentences are about the model files shown, not one of them. */
    several?: boolean;
}

export interface FocusWords {
    /** The chip's text; "" for no chip. */
    chip: string;
    /** The chip's accessible name: its text and what activating it does. */
    chipLabel: string;
    /** The chip's `title`. */
    chipTitle: string;
    /** The readout line under the scene; "" for none. */
    readout: string;
    /** The legend's entry for the outline; "" while none is drawn. */
    legend: string;
}

/** Beside a table row of the linked layer (3D Memory) and in the state of a linked entity row (3D Inference). */
export const LINKED_MARK = "linked";
/** The "Kind" of a model's row in the "Scene entities" table of 3D Inference. */
export const MODEL_KIND = "model";
/** The state of a layer plane that is drawn from the model's layer count alone. */
export const STRUCTURE_STATE = "structure only, no timing at this level";
/** The same, beside a layer's button in the stage rail. */
export const STRUCTURE_SHORT = "structure only";
/** The legend's entry for such planes. */
export const STRUCTURE_LEGEND = "Plane outline with no fill: a layer the loaded model has, from its layer count; no timing at this telemetry level";
/** The chip's `title` in both tabs. */
export const CHIP_TITLE = "Clear the link in 3D Inference and 3D Memory";

/** "layer 12", or "layers 12–15" for a layer cell of several layers. */
export function layerRangeText(from: number, to: number): string {
    return to > from ? `layers ${from}–${to}` : `layer ${from}`;
}

/** The state of a model's row in 3D Inference: its layer count as the load reports it. */
export function modelRowState(totalLayers: number | null): string {
    return totalLayers === null ? "layer count not reported" : `${totalLayers} ${totalLayers === 1 ? "layer" : "layers"}`;
}

/** The measures of a model's row in 3D Inference: whether a model file of 3D Memory names it. */
export function modelRowLink(match: "identity" | "name" | null): string {
    return match === "identity" ? "linked to 3D Memory" : match === "name" ? "linked to 3D Memory by model name only" : "no linked model file in 3D Memory";
}

function chipText(input: FocusWordsInput): string {
    const { focus, target } = input;
    if (focus === null || target === null) {
        return "";
    }
    const what = focus.layer === null ? `model ${focus.model.name}` : `layer ${focus.layer}`;
    switch (target.kind) {
        case "model":
            return `linked: ${what}`;
        case "layer":
            return `linked: ${layerRangeText(target.from, target.to)}`;
        case "no-layer":
            return `linked: ${what} (not in this model${target.layers === null ? "" : `: it has ${target.layers} ${target.layers === 1 ? "layer" : "layers"}`})`;
        case "no-planes":
            return `linked: ${what} (no layer planes for this model here)`;
        case "away":
            return `linked: ${focus.layer === null ? what : `${what} of ${focus.model.name}`} (model not shown at the replay cursor)`;
        case "unmapped":
            return `linked: ${what} (model file unmapped at the replay cursor)`;
    }
}

function readoutText(input: FocusWordsInput): string {
    const link = input.link;
    const other = input.tab === "memory" ? "3D Inference" : "3D Memory";
    switch (link.kind) {
        case "hidden":
            return "";
        case "ambiguous":
            return `No linked model: ${link.count} models are named ${link.name}.`;
        case "linked": {
            const by = link.byName ? " (matched by model name only)" : "";
            return input.tab === "memory" ? `Linked to ${link.names.join("; ")} in ${other}${by}.` : `Linked to ${other}: ${link.names.join("; ")}${by}.`;
        }
        case "none":
            if (input.tab === "inference") {
                return `No linked model: no model file in ${other} names a model loaded here.`;
            }
            if (link.siModel !== null) {
                return `No linked model: no load of ${link.siModel} by Sonder Inference is in view on this node.`;
            }
            return `No linked model: X-ray names no Sonder Inference model for ${input.several ? "the model files shown" : "this model file"}.`;
    }
}

/** Every word of the linked focus in the state `input`. */
export function focusWords(input: FocusWordsInput): FocusWords {
    const chip = chipText(input);
    const other = input.tab === "memory" ? "3D Inference" : "3D Memory";
    const cell = input.target?.kind === "layer" && input.target.to > input.target.from;
    const legend = !input.outlined || input.target?.kind !== "layer"
        ? ""
        : input.tab === "memory"
          ? `Double frame: the linked ${cell ? "layer cell" : "layer"}, shared with ${other}`
          : `Double frame around a plane: the linked layer, shared with ${other}`;
    return {
        chip,
        chipLabel: chip === "" ? "" : `${chip}. Clear the link in both tabs.`,
        chipTitle: CHIP_TITLE,
        readout: readoutText(input),
        legend,
    };
}
