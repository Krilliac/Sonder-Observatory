/**
 * "Show: One model | All models" of the 3D Memory tab: which models are in
 * view, whether all of them can be shown at once, the rows, colour scales and
 * names of the models shown together, and every text that differs from the
 * one-model view (key, legend, summary, table count). Pure (no DOM, no
 * three.js) and unit-tested; it only words what the read model (model.ts)
 * carries, through the one-model functions of readout.ts.
 */
import { xrayMappingSuffix, type XrayGpuAdapter } from "../xray/model";
import { MAX_MODELS_SHOWN, type GpuSlot, type ModelPart } from "./layout";
import { instanceProcessKey, type Xray3dModel, type Xray3dProcess } from "./model";
import {
    buildRows,
    COLOUR_LABEL,
    COLOUR_LEDE,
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
 *
 * `seenSeveral` is whether more than one model was in view at any cursor of this recording so far. Until then
 * there is no second model to wait for, so a choice of "all" says nothing: a recording that only ever has one
 * model reads as it did before the control existed.
 */
export function resolveShow(chosen: Xray3dShow, inView: number, seenSeveral = true): ShowState {
    const present = inView > 1;
    const disabled = inView > MAX_MODELS_SHOWN ? TOO_MANY_MODELS : null;
    if (chosen === "one" || inView === 0 || (inView === 1 && !seenSeveral)) {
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

/** `labels` with `add(i)` appended to every label that another entry also has; the others are left as they are. */
function apart(labels: readonly string[], add: (index: number) => string): string[] {
    const count = new Map<string, number>();
    for (const l of labels) {
        count.set(l, (count.get(l) ?? 0) + 1);
    }
    return labels.map((l, i) => ((count.get(l) ?? 0) > 1 ? `${l}${add(i)}` : l));
}

/**
 * A short name per listed model, by model key, for the gap labels of the scene, the table's Model column, the
 * legend and the readout: the file, " · mapping N" where two models of one producer share a name (as the picker
 * says it), and the node or, on one node, the producer instance where two names would still read the same (two
 * X-ray instances watching the same file).
 *
 * No two models get the same name. Names that still read the same after that (one `model_file` under two `model`
 * names in one process, which the picker tells apart by neither) get the mapping number, and where there is none,
 * or it does not help, the model's key.
 */
export function modelShortLabels(models: readonly Xray3dModel[]): Map<string, string> {
    const base = models.map((m) => `${m.modelFile}${xrayMappingSuffix(m, models)}`);
    let labels = models.map((m, i) => {
        const twins = models.filter((_, j) => j !== i && base[j] === base[i]);
        if (twins.length === 0) {
            return base[i]!;
        }
        if (twins.every((t) => t.node !== m.node)) {
            return `${base[i]!} · ${m.node}`;
        }
        // A twin in the same instance is not told apart by the instance: left to the mapping number below.
        return twins.every((t) => t.instance !== m.instance) ? `${base[i]!} · ${m.instance}` : base[i]!;
    });
    labels = apart(labels, (i) => {
        const m = models[i]!;
        return m.mapping !== null && xrayMappingSuffix(m, models) === "" ? ` · mapping ${m.mapping}` : "";
    });
    labels = apart(labels, (i) => ` · ${models[i]!.key}`);
    const out = new Map<string, string>();
    models.forEach((m, i) => out.set(m.key, labels[i]!));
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

/**
 * The id of a row of model `key` among several models: the length of the key, the key, and the row's own id
 * (`6:xr-a#2/token_embd.weight`). A key and a tensor name are any text a producer sends, so no separator is safe
 * between them; with the length in front the id reads one way only, whatever the two contain.
 */
export function shownRowId(key: string, id: string): string {
    return `${key.length}:${key}/${id}`;
}

/** The model key and the row's own id of a `shownRowId`; null for any other text (a row id of the one-model view). */
export function shownRowParts(rowId: string): { key: string; id: string } | null {
    const colon = rowId.indexOf(":");
    const length = colon > 0 && /^\d+$/.test(rowId.slice(0, colon)) ? Number(rowId.slice(0, colon)) : -1;
    const slash = colon + 1 + length;
    if (length < 0 || rowId[slash] !== "/") {
        return null;
    }
    return { key: rowId.slice(colon + 1, slash), id: rowId.slice(slash + 1) };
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

/**
 * The canvas's description while several models are shown: how many, then each model's own summary. "Drawn" is said
 * only where there is a scene (`webgl`), and only of the models that have something to draw.
 */
export function shownSummary(shown: readonly ShownModel[], synthetic: (model: Xray3dModel) => boolean, all: readonly Xray3dModel[], webgl = true): string {
    const each = shown.map((s) => summaryText(s.model, s.rows, synthetic(s.model), xrayMappingSuffix(s.model, all), s.scale));
    const n = shown.length;
    const drawn = shown.filter((s) => s.rows.length > 0).length;
    const how = !webgl ? "listed together in the table" : drawn === n ? "drawn one behind another" : `${drawn} drawn (${n - drawn} ${n - drawn === 1 ? "has" : "have"} nothing to draw)`;
    return `${n} models at the replay cursor, ${how}. ${each.join(" ")}`;
}

/**
 * The line beside the picker while several models are shown: how many. A mapped model that has nothing to draw yet
 * (no sample, no table) is in view and listed in the legend, but it is not counted as shown.
 */
export function shownFactsText(shown: readonly ShownModel[]): string {
    const n = shown.length;
    const drawn = shown.filter((s) => s.rows.length > 0).length;
    return drawn === n ? `${n} models shown` : `${drawn} of ${n} models shown, ${n - drawn} with nothing to draw`;
}

/**
 * The sentence under the tab's title while several models are shown: the one-model sentence of the mode, about
 * every model file, and, where a model is drawn in the Resident tones because the mode has no data for it, that.
 */
export function shownLede(by: Xray3dColourBy, shown: readonly ShownModel[]): string {
    const lede = COLOUR_LEDE[by].replace("of the model file", "of each model file shown");
    return shown.some((s) => s.reason !== null) ? `${lede} A model without that data is coloured by its resident share (see the legend).` : lede;
}

/**
 * What the five tones mean for the models drawn in the Resident tones while another mode is shown: the key in the
 * canvas frame and the legend's tones are the mode's, so these models would have no key. Null when no model is.
 */
export function shownResidentTones(shown: readonly ShownModel[]): { lead: string; entries: ToneEntry[] } | null {
    const names = shown.filter((s) => s.reason !== null && s.rows.length > 0).map((s) => s.label);
    if (names.length === 0) {
        return null;
    }
    return {
        lead: `Resident tones (${names.join("; ")}): the same five colours, by the share that is resident in RAM`,
        entries: colourLegend(colourScale("resident", null, [])).tones,
    };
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

/**
 * Whose GPU memory a set of columns shows: a process, with the models shown that it has mapped. X-ray reports VRAM
 * per process, so the models of one process share one set. A process is told by node and pid; where the pid is not
 * reported (`pid` null) the X-ray instance stands for it, and the words say that.
 */
export interface GpuOwner {
    /** `Xray3dProcess.key`. */
    key: string;
    /** The process id, or null when the owner is an X-ray instance whose process id is not reported. */
    pid: number | null;
    gpu: readonly XrayGpuAdapter[];
    /** Names of the models shown that it has mapped. */
    models: string[];
}

/** The owners of the GPU columns of the models shown, in the order of the models: one per process. */
export function gpuOwners(shown: readonly ShownModel[], processOf: ReadonlyMap<string, Xray3dProcess>): GpuOwner[] {
    const out = new Map<string, GpuOwner>();
    for (const s of shown) {
        const process = processOf.get(s.model.instance);
        const key = process?.key ?? instanceProcessKey(s.model.instance);
        const owner = out.get(key) ?? { key, pid: process?.pid ?? null, gpu: process?.gpu ?? [], models: [] };
        owner.models.push(s.label);
        out.set(key, owner);
    }
    return [...out.values()];
}

/** The models shown as `layoutModels` takes them: each with its name and the key of its process. */
export function modelParts(shown: readonly ShownModel[], processOf: ReadonlyMap<string, Xray3dProcess>): ModelPart[] {
    return shown.map((s) => ({ model: s.model, label: s.label, process: processOf.get(s.model.instance)?.key ?? instanceProcessKey(s.model.instance) }));
}

/** A GPU column of the scene with the adapter it shows and whose it is. */
export interface ShownGpu {
    adapter: XrayGpuAdapter;
    owner: GpuOwner;
}

/** Per GPU column of a layout of several models, in column order: its adapter and its owner. */
export function shownGpu(slots: readonly GpuSlot[], owners: readonly GpuOwner[]): ShownGpu[] {
    const out: ShownGpu[] = [];
    for (const slot of slots) {
        const owner = owners.find((o) => o.key === slot.process);
        const adapter = owner?.gpu.find((g) => g.luid === slot.luid);
        if (owner && adapter) {
            out.push({ adapter, owner });
        }
    }
    return out;
}

/** "process of A and B", or, where the process id is not reported, "X-ray instance of A and B (process id not reported)". */
export function gpuOwnerText(owner: Pick<GpuOwner, "pid" | "models">): string {
    const models = owner.models.join(" and ");
    return owner.pid !== null ? `process of ${models}` : `X-ray instance of ${models} (process id not reported)`;
}

/** The title of the GPU list while several models are shown: what one entry is the memory of. */
export function gpuListTitle(owners: readonly Pick<GpuOwner, "pid">[]): string {
    const known = owners.filter((o) => o.pid !== null).length;
    if (known === owners.length) {
        return "GPU memory per process";
    }
    return known === 0 ? "GPU memory per X-ray instance (process id not reported)" : "GPU memory per process, or per X-ray instance where the process id is not reported";
}

/** The legend's line about the GPU columns while several models are shown. */
export function gpuLegendText(owners: readonly Pick<GpuOwner, "pid">[]): string {
    const known = owners.filter((o) => o.pid !== null).length;
    if (known === owners.length) {
        return "Column beside a model: the VRAM of its process (fill) against the adapter's dedicated memory (outline); the models of one process share one set of columns";
    }
    if (known === 0) {
        return "Column beside a model: the VRAM its X-ray instance reports (fill) against the adapter's dedicated memory (outline); one set of columns per X-ray instance (process id not reported)";
    }
    return "Column beside a model: the VRAM of its process (fill) against the adapter's dedicated memory (outline); one set of columns per process, or per X-ray instance where the process id is not reported";
}
