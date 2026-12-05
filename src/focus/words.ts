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
    /**
     * The layer is here and outlined: one layer (`from` = `to`) or the layer cell that contains it. `files`: in
     * 3D Memory, how many of the model files shown are linked to the model, when more than one is (the first is
     * the one outlined).
     */
    | { kind: "layer"; from: number; to: number; files?: number }
    /**
     * The model is here and the layer is at or beyond the layer count the telemetry reports for it (`total_layers`
     * of the load in 3D Inference, X-ray's `layer_count` in 3D Memory). `layers`: that reported count, never a
     * number of planes or blocks drawn.
     */
    | { kind: "no-layer"; layers: number }
    /**
     * The model is here and nothing is drawn for the layer, although no reported count rules the layer out: no
     * plane of the model for it (timing covers other layers only, or names no model, or the load reports no
     * count), no blocks for it in view (the tensor list has not arrived).
     */
    | { kind: "no-place" }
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

/** What tells two runs of planes of one model name apart, beside a plane's label: "#2". Never a model instance ID. */
export function instanceMark(number: number): string {
    return `#${number}`;
}

/**
 * In the selection panel of 3D Inference, when the plane selected is of another instance of a linked model's name
 * than the linked one: the pick set no focus. `number`: its run among the name's runs of planes; null when it has none.
 */
export function otherInstanceNote(other: { number: number | null }): string {
    return `Selected plane: ${other.number === null ? "another instance" : `instance ${instanceMark(other.number)}`}, not the linked model.`;
}

/**
 * The legend's entry for the run numbers ("L0 · #2") of planes, shown only where runs of one model name are drawn
 * and that name's listed model is linked (`hasLinkedRuns`), so a pick of one of its runs can set a focus.
 */
export const RUN_LEGEND = "#1, #2 …: separate loaded instances of one model name, each with its own planes; only the linked instance's planes set a focus";

/**
 * The readout line in three parts, `head + name + tail`: `name` is the model name(s) the line carries (the one part
 * that can be of any length), "" when it names none. Where the line has no room for all of it, only `name` is
 * shortened (`shortenMiddle`), so the kind of link and the side it is in are never cut.
 */
export interface ReadoutParts {
    head: string;
    name: string;
    tail: string;
}

export interface FocusWords {
    /** The chip's text, kept short (it shares two lines with the readout); "" for no chip. */
    chip: string;
    /**
     * The chip's compact form: the focus alone ("Focus: layer 14", "Focus: model"), without the reason or the model's
     * name. Shown where the row measures no room for `chip` beside the readout line (src/focus/focusRow.ts).
     */
    chipCompact: string;
    /** The focus in full: what the chip's accessible name and title say, whichever form the chip shows. */
    chipFull: string;
    /** The chip's accessible name: the focus in full (the model's name included) and what activating it does. */
    chipLabel: string;
    /** The chip's `title`: what activating it does, after the focus in full where the chip's text is the short form. */
    chipTitle: string;
    /**
     * The readout line above the scene: the standing link between the models ("Model link: by name, ..."), with
     * the kind of link first so that it is what stays when the line has little room. "" for none.
     */
    readout: string;
    /** `readout` in its parts; `head + name + tail === readout`. */
    readoutParts: ReadoutParts;
    /** The legend's entry for the outline; "" while none is drawn. */
    legend: string;
}

/**
 * Beside a table row of the layer the shared focus is on (3D Memory) and beside the plane's button and row
 * (3D Inference). The focus has its own words ("Focus", "in focus"); "Model link" is the standing link of models.
 */
export const LINKED_MARK = "in focus";
/** Announced (a polite live region) when the chip clears the focus: the readout line still names the model link. */
export const FOCUS_CLEARED = "Focus cleared";
/** The "Kind" of a model's row in the "Scene entities" table of 3D Inference. */
export const MODEL_KIND = "model";
/** The state of a layer plane that is drawn from the model's layer count alone. */
export const STRUCTURE_STATE = "structure only, no timing at this level";
/** The same, beside a layer's button in the stage rail. */
export const STRUCTURE_SHORT = "structure only";
/** The legend's entry for such planes. */
export const STRUCTURE_LEGEND = "Plane outline with no fill: a layer the loaded model has, from its layer count; no timing at this telemetry level";
/** The measures of such a plane's row in "Scene entities". */
export const STRUCTURE_MEASURES = "no layer events";

/** In the canvas summary of 3D Inference: how many of the layer planes are drawn from a layer count alone; "" for none. */
export function structureClause(planes: number): string {
    return planes === 0 ? "" : ` (${planes} from a model's layer count alone, without timing)`;
}
/** The chip's `title` in both tabs. */
export const CHIP_TITLE = "Clear the focus in 3D Inference and 3D Memory";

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

/** The focus in full, or (`short`) as the chip shows it: without the model's name where the model is not shown. */
function chipText(input: FocusWordsInput, short: boolean): string {
    const { focus, target } = input;
    if (focus === null || target === null) {
        return "";
    }
    const named = focus.layer === null ? `model ${focus.model.name}` : `layer ${focus.layer}`;
    // The chip shares two lines with the readout: beside a reason, a long model name would cut one of them, so the
    // short form says "model" and the chip's accessible name and title carry the name.
    const what = short && focus.layer === null ? "model" : named;
    switch (target.kind) {
        case "model":
            return `Focus: ${named}`;
        case "layer":
            return `Focus: ${layerRangeText(target.from, target.to)}${target.files !== undefined && target.files > 1 ? ` (first of ${target.files} linked model files framed)` : ""}`;
        case "no-layer":
            return `Focus: ${what} (not in this model: it has ${target.layers} ${target.layers === 1 ? "layer" : "layers"})`;
        case "no-place":
            // True whatever else is drawn: planes that name no model, or blocks of other layers, are not this layer's.
            return input.tab === "inference" ? `Focus: ${what} (this model has no plane for it here)` : `Focus: ${what} (no blocks for it in view)`;
        case "away":
            if (short) {
                return `Focus: ${what} · not at cursor`;
            }
            return `Focus: ${focus.layer === null ? named : `${named} of ${focus.model.name}`} (model not shown at the cursor)`;
        case "unmapped":
            return `Focus: ${what} (model file unmapped at the cursor)`;
    }
}

/** The focus alone, for a chip with little room: the layer (or layer cell) or "model", and no reason. */
function compactChipText(input: FocusWordsInput): string {
    const { focus, target } = input;
    if (focus === null || target === null) {
        return "";
    }
    if (target.kind === "layer") {
        return `Focus: ${layerRangeText(target.from, target.to)}`;
    }
    return `Focus: ${focus.layer === null ? "model" : `layer ${focus.layer}`}`;
}

/** The chip's `title` while it shows `shown`: what activating it does, after the focus in full where `shown` is less. */
export function chipTitleFor(full: string, shown: string): string {
    return full === shown ? CHIP_TITLE : `${full}. ${CHIP_TITLE}.`;
}

/**
 * `text` with only `keep` of its characters (code points) shown: the first half and the last half around an
 * ellipsis, so both ends of a model name stay ("Qwen2.5-Cod…Q4_K_M"). `text` itself where `keep` covers it.
 */
export function shortenMiddle(text: string, keep: number): string {
    const chars = Array.from(text);
    if (keep >= chars.length) {
        return text;
    }
    const kept = Math.max(0, Math.floor(keep));
    const front = Math.ceil(kept / 2);
    return `${chars.slice(0, front).join("")}…${chars.slice(chars.length - (kept - front)).join("")}`;
}

function linkParts(input: FocusWordsInput): ReadoutParts {
    const link = input.link;
    const other = input.tab === "memory" ? "3D Inference" : "3D Memory";
    switch (link.kind) {
        case "hidden":
            return { head: "", name: "", tail: "" };
        case "ambiguous":
            return { head: `Model link: none. ${link.count} models are named `, name: link.name, tail: "." };
        case "linked":
            // The kind of link first: by the model's name alone, or by a producer or model instance ID.
            return { head: `Model link: ${link.byName ? "by name" : "by instance"}, `, name: link.names.join("; "), tail: ` in ${other}.` };
        case "none":
            if (input.tab === "inference") {
                return { head: `Model link: none. ${other} names no model loaded here.`, name: "", tail: "" };
            }
            if (link.siModel !== null) {
                return { head: "Model link: none. No load of ", name: link.siModel, tail: " on this node." };
            }
            return { head: `Model link: none. X-ray names no model for ${input.several ? "these model files" : "this model file"}.`, name: "", tail: "" };
    }
}

/** Every word of the linked focus in the state `input`. */
export function focusWords(input: FocusWordsInput): FocusWords {
    const chip = chipText(input, true);
    const full = chipText(input, false);
    const other = input.tab === "memory" ? "3D Inference" : "3D Memory";
    const cell = input.target?.kind === "layer" && input.target.to > input.target.from;
    const legend = !input.outlined || input.target?.kind !== "layer"
        ? ""
        : input.tab === "memory"
          ? `Double frame: the ${cell ? "layer cell" : "layer"} in focus, shared with ${other}`
          : `Double frame around a plane: the layer in focus, shared with ${other}`;
    const readoutParts = linkParts(input);
    return {
        chip,
        chipCompact: compactChipText(input),
        chipFull: full,
        chipLabel: chip === "" ? "" : `${full}. Clear the focus in both tabs.`,
        chipTitle: chipTitleFor(full, chip),
        readout: `${readoutParts.head}${readoutParts.name}${readoutParts.tail}`,
        readoutParts,
        legend,
    };
}
