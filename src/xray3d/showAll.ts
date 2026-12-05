/**
 * "Show: One model | All models" of the 3D Memory tab: which models are in
 * view, whether all of them can be shown at once, the rows, colour scales and
 * names of the models shown together, and every text that differs from the
 * one-model view (key, legend, summary, table count). Pure (no DOM, no
 * three.js) and unit-tested; it only words what the read model (model.ts)
 * carries, through the one-model functions of readout.ts.
 */
import { xrayMappingSuffix, type XrayGpuAdapter } from "../xray/model";
import { MAX_MODELS_SHOWN, type GpuSlot } from "./layout";
import type { Xray3dModel } from "./model";
import {
    buildRows,
    COLOUR_LABEL,
    colourKey,
    colourLegend,
    colourScale,
    colourUnavailable,
    lowerFirst,
    memoryNotices,
    summaryText,
    type ColourKey,
    type ColourScale,
    type MemoryNotice,
    type MemoryRow,
    type ToneEntry,
} from "./readout";
import { COLOUR_MODES, FAULT_KEY_UNKNOWN, type Xray3dColourBy } from "./tones";

export type Xray3dShow = "one" | "all";

/** The options of the "Show" control, in the order shown. */
export const SHOW_MODES: readonly Xray3dShow[] = ["one", "all"];

/** The options as the control names them. */
export const SHOW_LABEL: Record<Xray3dShow, string> = { one: "One model", all: "All models" };

/** Why "All models" is disabled when more than `MAX_MODELS_SHOWN` models are in view. */
export const TOO_MANY_MODELS = "More than four models in view";

/** The id of the status line of "Show" (`role="status"`): the line that says "All models" fell back to one. */
export const SHOW_STATUS_ID = "x3d-show-status";

/** The id of the line under the control that says why "All models" is disabled. */
export const SHOW_REASON_ID = "x3d-show-reason";

function compareText(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The models in view at the cursor: the listed models whose file is mapped. An unmapped model stays in the picker
 * but has nothing to show, so it does not count. The order is fixed (producer instance, then X-ray's mapping number,
 * then the key), not the read model's "most recently sampled first", which changes with every sample: models drawn
 * one behind another must not swap places while the recording plays.
 */
export function modelsInView(models: readonly Xray3dModel[]): Xray3dModel[] {
    return models
        .filter((m) => !m.unmapped)
        .sort((a, b) => compareText(a.instance, b.instance) || (a.mapping ?? Number.MAX_SAFE_INTEGER) - (b.mapping ?? Number.MAX_SAFE_INTEGER) || compareText(a.key, b.key));
}

/** What the "Show" control is at the cursor. */
export interface ShowState {
    /** Whether the control is on the page: only while more than one model is in view. */
    present: boolean;
    /** What is shown: the user's choice, or "one" while "all" cannot be shown. */
    mode: Xray3dShow;
    /** Why "All models" is disabled; null when it can be chosen. */
    disabled: string | null;
    /** The status line while the choice "all" is not shown; "" otherwise. */
    fallback: string;
}

/**
 * The state of "Show" for the user's choice and the number of models in view. "All models" needs two to
 * `MAX_MODELS_SHOWN` models. The choice is not changed by this: while it cannot be shown the view is "one" and
 * `fallback` says so, and "all" is shown again as soon as the cursor is where it can be. With no model in view
 * nothing is said (there is nothing to show either way).
 */
export function resolveShow(chosen: Xray3dShow, inView: number): ShowState {
    const present = inView > 1;
    const disabled = inView > MAX_MODELS_SHOWN ? TOO_MANY_MODELS : null;
    if (chosen === "one" || inView === 0) {
        return { present, mode: "one", disabled, fallback: "" };
    }
    const away = `${SHOW_LABEL.all} is not available at the replay cursor`;
    if (disabled !== null) {
        return { present, mode: "one", disabled, fallback: `${away}: ${lowerFirst(disabled)}. Showing ${SHOW_LABEL.one} until there are four or fewer.` };
    }
    if (inView === 1) {
        return { present, mode: "one", disabled, fallback: `${away}: only one model is in view. Showing ${SHOW_LABEL.one} until a second model returns.` };
    }
    return { present, mode: "all", disabled: null, fallback: "" };
}

/** The line under the control for the disabled option: "All models: more than four models in view." */
export function showReasonText(reason: string): string {
    return `${SHOW_LABEL.all}: ${lowerFirst(reason)}.`;
}

/**
 * A short name per listed model, by model key, for the gap labels of the scene, the table's Model column, the
 * legend and the readout: the file, " · mapping N" where two models of one producer share a name (as the picker
 * says it), and the node or, on one node, the producer instance where two names would still read the same (two
 * X-ray instances watching the same file).
 */
export function modelShortLabels(models: readonly Xray3dModel[]): Map<string, string> {
    const base = models.map((m) => `${m.modelFile}${xrayMappingSuffix(m, models)}`);
    const out = new Map<string, string>();
    models.forEach((m, i) => {
        const twins = models.filter((_, j) => j !== i && base[j] === base[i]);
        const apart = twins.length === 0 ? "" : twins.every((t) => t.node !== m.node) ? ` · ${m.node}` : ` · ${m.instance}`;
        out.set(m.key, `${base[i]!}${apart}`);
    });
    return out;
}

/** One of the models shown together. */
export interface ShownModel {
    model: Xray3dModel;
    /** Its short name (`modelShortLabels`). */
    label: string;
    /** Its rows: `index` is the block index in the whole scene, `id` starts with the model's key, `model` names it. */
    rows: MemoryRow[];
    /** Its own scale: the mode shown, or Resident when the mode shown has no data for this model. */
    scale: ColourScale;
    /** Why this model is drawn in the Resident tones although another mode is shown; null otherwise. */
    reason: string | null;
}

/** The models shown together and what they are coloured by. */
export interface ShownModels {
    shown: ShownModel[];
    /** The mode shown: the user's choice while some model has its data, else Resident. */
    by: Xray3dColourBy;
    /** The status line while the choice is not shown for any model; "" otherwise. */
    fallback: string;
}

/** The id of a row of model `key` among several models. */
export function shownRowId(key: string, id: string): string {
    return `${key}/${id}`;
}

function distinct(reasons: readonly string[]): string {
    return [...new Set(reasons)].map((r, i) => (i === 0 ? r : lowerFirst(r))).join("; ");
}

/**
 * Why none of `shown` can be coloured by `by` (the reason of the disabled option), or null when at least one can.
 * Models without rows are not judged, as in the one-model view. Different reasons are all given, each once.
 */
export function shownColourUnavailable(by: Xray3dColourBy, models: readonly { model: Xray3dModel; rows: readonly MemoryRow[] }[]): string | null {
    const judged = models.filter((s) => s.rows.length > 0);
    const reasons = judged.map((s) => colourUnavailable(by, s.model, s.rows));
    return judged.length > 0 && reasons.every((r) => r !== null) ? distinct(reasons as string[]) : null;
}

/**
 * The rows and scales of the models shown together, in the order given (`modelsInView`). Every model keeps the rows
 * of its one-model view; only their `index` (it counts through the models, as the scene's blocks do), their `id`
 * (`shownRowId`) and `model` differ.
 *
 * "Colour by" applies to all of them, each on its own scale: Hard faults is relative to each model's own largest
 * total. A model the chosen mode has no data for is drawn in the Resident tones and carries the reason; when no
 * model has the data, Resident is shown for all and `fallback` says so, as in the one-model view.
 */
export function showModels(models: readonly Xray3dModel[], labels: ReadonlyMap<string, string>, chosen: Xray3dColourBy): ShownModels {
    let first = 0;
    const parts = models.map((model, slot) => {
        const label = labels.get(model.key) ?? model.modelFile;
        const rows = buildRows(model).map((r): MemoryRow => ({ ...r, index: first + r.index, id: shownRowId(model.key, r.id), model: { key: model.key, label, slot } }));
        first += rows.length;
        return { model, label, rows };
    });
    const none = shownColourUnavailable(chosen, parts);
    const by = none === null ? chosen : "resident";
    const fallback = none === null ? "" : `${COLOUR_LABEL[chosen]} is not available at the replay cursor: ${lowerFirst(none)}. Showing ${COLOUR_LABEL.resident} until the data returns.`;
    const shown = parts.map((p): ShownModel => {
        const reason = by === "resident" ? null : colourUnavailable(by, p.model, p.rows);
        return { ...p, scale: colourScale(reason === null ? by : "resident", p.model, p.rows), reason };
    });
    return { shown, by, fallback };
}

/** Per mode of "Colour by", why it is disabled for the models shown together (null: it can be chosen). */
export function shownColourReasons(shown: readonly ShownModel[]): (string | null)[] {
    return COLOUR_MODES.map((mode) => shownColourUnavailable(mode, shown));
}

function inResidentNote(shown: readonly ShownModel[]): string {
    const n = shown.filter((s) => s.reason !== null).length;
    return n === 0 ? "" : `${n} ${n === 1 ? "model" : "models"} in the Resident tones (see the legend)`;
}

/** The models that are drawn in the mode `by` (they have rows, and the mode's data). */
function colouredBy(by: Xray3dColourBy, shown: readonly ShownModel[]): ShownModel[] {
    return shown.filter((s) => s.rows.length > 0 && s.scale.by === by);
}

/**
 * The key inside the canvas frame while several models are shown. The five tones are the one-model key's; what
 * differs is said in words: in Hard faults every model is on its own scale, so the heading reads "Hard faults (max
 * per model)" and the legend names each maximum; a model the mode has no data for is drawn in the Resident tones,
 * and the note says how many are.
 */
export function shownColourKey(by: Xray3dColourBy, shown: readonly ShownModel[]): ColourKey {
    const resident = inResidentNote(shown);
    const base = colourKey({ by, faultMax: 0, faultsUnknown: 0, nowNs: 0, perTensor: true });
    if (by === "faults") {
        const coloured = colouredBy("faults", shown);
        const unknown = coloured.some((s) => s.scale.faultsUnknown > 0);
        const none = coloured.length > 0 && coloured.every((s) => s.scale.faultMax === 0) ? "no hard faults recorded" : "";
        return {
            label: "Block colour: hard faults against each model's own maximum",
            title: "Hard faults (max per model)",
            entries: base.entries.map((e): ToneEntry => (e.tone === 0 && unknown ? { tone: 0, text: FAULT_KEY_UNKNOWN } : e)),
            note: [none, resident].filter((t) => t !== "").join("; "),
        };
    }
    return { ...base, note: resident };
}

/** The legend's words about the colour while several models are shown (`colourLegend` for one). */
export function shownColourLegend(by: Xray3dColourBy, shown: readonly ShownModel[]): { lead: string; tones: ToneEntry[]; note: string } {
    if (by === "faults") {
        const coloured = colouredBy("faults", shown);
        const words = colourLegend({ by, faultMax: 0, faultsUnknown: coloured.some((s) => s.scale.faultsUnknown > 0) ? 1 : 0, nowNs: 0, perTensor: true });
        const cells = coloured.some((s) => !s.scale.perTensor);
        const tensors = coloured.some((s) => s.scale.perTensor);
        const busiest = cells && tensors ? "busiest tensor or layer cell" : cells ? "busiest layer cell" : "busiest tensor";
        return {
            lead: `Colour: hard faults against each model's own ${busiest}; the maximum of each model is listed with it below`,
            tones: words.tones,
            note: coloured.length > 0 && coloured.every((s) => s.scale.faultMax === 0) ? "No hard faults recorded" : "",
        };
    }
    return colourLegend({ by, faultMax: 0, faultsUnknown: 0, nowNs: 0, perTensor: true });
}

function count(n: number, one: string, many: string): string {
    return `${n} ${n === 1 ? one : many}`;
}

/**
 * One line of the legend per model shown: its name, how much of it is drawn and whatever differs from the others.
 * A layers-mode model says so, in Hard faults each model names its own maximum, and a model drawn in the Resident
 * tones because the mode shown has no data for it gives the reason. `unmapped` are the names of the listed models
 * that are not shown because their file is not mapped.
 */
export function shownModelLines(by: Xray3dColourBy, shown: readonly ShownModel[], unmapped: readonly string[] = []): string[] {
    const lines = shown.map((s) => {
        if (s.rows.length === 0) {
            return `${s.label}: nothing to draw at the replay cursor`;
        }
        const parts = [s.model.mode === "layers" ? `per-layer residency only, ${count(s.rows.length, "layer cell", "layer cells")}` : count(s.rows.length, "tensor", "tensors")];
        if (s.reason !== null) {
            parts.push(`drawn in the Resident tones (${COLOUR_LABEL[by]}: ${lowerFirst(s.reason)})`);
        } else if (by === "faults") {
            parts.push(`largest hard-fault total ${s.scale.faultMax}`);
        }
        return `${s.label}: ${parts.join(", ")}`;
    });
    return [...lines, ...unmapped.map((label) => `${label}: unmapped, not shown`)];
}

/** The canvas's description while several models are shown: how many, then each model's own summary. */
export function shownSummary(shown: readonly ShownModel[], synthetic: (model: Xray3dModel) => boolean, all: readonly Xray3dModel[]): string {
    const each = shown.map((s) => summaryText(s.model, s.rows, synthetic(s.model), xrayMappingSuffix(s.model, all), s.scale));
    return `${shown.length} models at the replay cursor, drawn one behind another. ${each.join(" ")}`;
}

/** The line beside the table's title while several models are shown; `rows` are the rows listed (after the filter). "" for no rows. */
export function shownCountText(rows: readonly MemoryRow[], models: number, sorted: boolean): string {
    if (rows.length === 0) {
        return "";
    }
    // A layer cell is the row without a size (X-ray's layer samples carry none).
    const cells = rows.filter((r) => r.bytes === null).length;
    const tensors = rows.length - cells;
    const what = [tensors > 0 ? count(tensors, "tensor", "tensors") : "", cells > 0 ? count(cells, "layer cell", "layer cells") : ""].filter((t) => t !== "").join(" and ");
    return `${what} of ${count(models, "model", "models")}${sorted ? "" : " · model and file order"}`;
}

/** The notices above the scene while several models are shown: each model's own (`memoryNotices`), led by its name. */
export function shownNotices(shown: readonly ShownModel[], webgl: boolean): (MemoryNotice & { model?: string })[] {
    const items: (MemoryNotice & { model?: string })[] = memoryNotices(null, webgl).filter((n) => n.id === "webgl");
    for (const s of shown) {
        for (const n of memoryNotices(s.model, true)) {
            items.push({ ...n, strong: `${s.label}: ${n.strong}`, model: s.model.key });
        }
    }
    return items;
}

/** A GPU column of the scene with the adapter it shows and whose process it is. */
export interface ShownGpu {
    adapter: XrayGpuAdapter;
    /** Producer instance of the process. */
    instance: string;
    /** Names of the models shown that this process has mapped. */
    models: string[];
}

/** Per GPU column of a layout of several models, in column order: its adapter and the models of its process. */
export function shownGpu(slots: readonly GpuSlot[], shown: readonly ShownModel[], gpuByInstance: ReadonlyMap<string, readonly XrayGpuAdapter[]>): ShownGpu[] {
    const out: ShownGpu[] = [];
    for (const slot of slots) {
        const instance = slot.instance ?? "";
        const adapter = (gpuByInstance.get(instance) ?? []).find((g) => g.luid === slot.luid);
        if (adapter) {
            out.push({ adapter, instance, models: shown.filter((s) => s.model.instance === instance).map((s) => s.label) });
        }
    }
    return out;
}
