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
import { MAX_XRAY3D_TABLE_PARTS, MAX_XRAY3D_TENSORS, instanceProcessKey, type Xray3dModel, type Xray3dProcess } from "./model";
import {
    buildRows,
    capital,
    COLOUR_LABEL,
    COLOUR_LEDE,
    colourKey,
    colourLegend,
    colourScale,
    colourUnavailable,
    LABEL_NO_PLACEMENT,
    lowerFirst,
    memoryNotices,
    summaryText,
    type ColourKey,
    type ColourScale,
    type MemoryNotice,
    type MemoryRow,
    type ToneEntry,
} from "./readout";
import { COLOUR_MODES, FAULT_KEY_UNKNOWN, FAULT_TEXT_SEVERAL, FAULT_TEXT_UNKNOWN, KEY_ORDER, type Xray3dColourBy } from "./tones";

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

/** Short names and the model keys whose names include an added node qualifier. */
export interface ModelShortLabels extends Map<string, string> {
    readonly nodeQualified: ReadonlySet<string>;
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
export function modelShortLabels(models: readonly Xray3dModel[]): ModelShortLabels {
    const base = models.map((m) => `${m.modelFile}${xrayMappingSuffix(m, models)}`);
    const nodeQualified = new Set<string>();
    let labels = models.map((m, i) => {
        const twins = models.filter((_, j) => j !== i && base[j] === base[i]);
        if (twins.length === 0) {
            return base[i]!;
        }
        if (twins.every((t) => t.node !== m.node)) {
            nodeQualified.add(m.key);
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
    const out = Object.assign(new Map<string, string>(), { nodeQualified });
    models.forEach((m, i) => out.set(m.key, labels[i]!));
    return out;
}

/** One of the models shown together. */
export interface ShownModel {
    model: Xray3dModel;
    /** Its short name (`modelShortLabels`). */
    label: string;
    /** Whether `modelShortLabels` added the node to its name. */
    nodeQualified: boolean;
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

/**
 * Which mapping of which file a model is, as its producer reported it. Unlike a model's name on screen, which is
 * as short as the models listed with it allow, this does not depend on what else is listed: a file that is mapped
 * again is another mapping under the same name.
 */
export interface MappingName {
    /** The model file (`Xray3dModel.modelFile`). */
    file: string;
    /** X-ray's number of the mapping; null when the events carry none (X-ray 0.1.0, older recordings). */
    mapping: number | null;
    /**
     * The X-ray instance that watches it (`Xray3dModel.instance`): the producer's `instance_id`, or
     * "<name>@<node_id>" of the producer where it reports none. Never empty.
     */
    instance: string;
}

export function mappingNameOf(model: Pick<Xray3dModel, "modelFile" | "mapping" | "instance">): MappingName {
    return { file: model.modelFile, mapping: model.mapping, instance: model.instance };
}

/**
 * "mapping 1 of m.gguf (X-ray xr-1)". The mapping number is left out where the events carry none: "m.gguf (X-ray
 * xr-1)". The instance is always there (for a producer without an instance id it reads "X-ray
 * sonder-xray@host"). No model's name on screen reads like this (`modelShortLabels` writes "m.gguf · mapping 1").
 */
export function mappingNameText(of: MappingName): string {
    return `${of.mapping === null ? "" : `mapping ${of.mapping} of `}${of.file} (X-ray ${of.instance})`;
}

/** What is selected: one row, by its own id and the model whose row last carried the mark. */
export interface Selection {
    /** The row's own id as the one-model view names it (a tensor name, or `layer-slot:<n>`). Never a `shownRowId`. */
    readonly id: string;
    /**
     * The key of the model whose row last carried the mark. Only ever taken from a row that was on screen:
     * the row clicked (`selectionOf`) or the row the selection resolved to (`settleSelection`). Never guessed.
     */
    readonly model: string;
    /**
     * False: by name, as before the "Show" switch. The mark goes to the row of that id in whichever model is shown.
     * True: of `model` only. A row of the same id in another model is another tensor.
     * Set true only while all models are shown; set false only by `byName`.
     */
    readonly pinned: boolean;
    /**
     * Which mapping `model` is, taken from that model at the moment the selection became of it (`pinned`); null
     * exactly while the selection is by name. It is what the readout says while the row is away, so the sentence
     * does not depend on a model that may no longer be listed.
     */
    readonly of: MappingName | null;
}

/** A model whose rows are drawn and listed at the cursor. */
export interface SelectionModel {
    key: string;
    /** Which mapping this model is. */
    of: MappingName;
    /** Whether this model has a row with this own id among the rows drawn and listed. */
    has(id: string): boolean;
}

export type SelectionOutcome =
    | { kind: "none" }
    /** `rowId` is the id the row has among the rows shown: the own id in "one", `shownRowId(model, id)` in "all". */
    | { kind: "row"; model: string; rowId: string; of: MappingName }
    | { kind: "not-in-model" } // "one": "... is not in the model shown at the replay cursor."
    | { kind: "not-in-models" }; // "all": "... is not in the models shown at the replay cursor."

/**
 * Where the selection is among the rows shown. `models`: the models whose rows are drawn and listed, in drawn
 * order. In "all" every model shown; in "one" the one model shown, or none. `mode` decides the format of the row
 * id and which sentence a missing row gets; the search is the same in both.
 *
 * A "not in ..." outcome means: by name, no row of any of `models` has that id; of one model, that model is not
 * among `models` or has no row of that id. So the sentence is never said while the selected row is on screen.
 * A selection of one model does not follow a re-map: the file mapped again is another model (another key) with
 * its own residency numbers, and `selectionGoneText` says which mapping the selection is of.
 */
export function resolveSelection(selection: Selection | null, mode: Xray3dShow, models: readonly SelectionModel[]): SelectionOutcome {
    if (selection === null) {
        return { kind: "none" };
    }
    const own = models.find((m) => m.key === selection.model);
    const found = own?.has(selection.id) ? own : selection.pinned ? undefined : models.find((m) => m.has(selection.id));
    if (found) {
        return { kind: "row", model: found.key, rowId: mode === "all" ? shownRowId(found.key, selection.id) : selection.id, of: found.of };
    }
    return { kind: mode === "all" ? "not-in-models" : "not-in-model" };
}

/**
 * After a resolve: the selection remembers the model it was marked in, and is of that model once all models showed
 * it. Becoming of a model, it takes which mapping that model is (`of`) from the model it was found in.
 */
export function settleSelection(selection: Selection | null, outcome: SelectionOutcome, mode: Xray3dShow): Selection | null {
    if (selection === null || outcome.kind !== "row") {
        return selection;
    }
    const pinned = selection.pinned || mode === "all";
    // A selection that is of a model already resolves to that model only, so it is returned as it is.
    return outcome.model === selection.model && pinned === selection.pinned ? selection : { id: selection.id, model: outcome.model, pinned, of: pinned ? outcome.of : null };
}

/**
 * The selection a click on `row` makes. `shownAlone`: the key of the model "One model" shows (null in "all").
 * `models`: the models shown, as for `resolveSelection`; a row of several models shown is of the one among them
 * that it names, and takes which mapping it is of from there. Null (nothing selected) for a row of no model shown.
 */
export function selectionOf(row: Pick<MemoryRow, "id" | "model">, shownAlone: string | null, models: readonly SelectionModel[]): Selection | null {
    if (row.model) {
        const key = row.model.key;
        const of = models.find((m) => m.key === key)?.of;
        return of ? { id: shownRowParts(row.id)?.id ?? row.id, model: key, pinned: true, of } : null;
    }
    return shownAlone === null ? null : { id: row.id, model: shownAlone, pinned: false, of: null };
}

/** The user's own pick of a model in "One model", or another recording: the selection is by name again. */
export function byName(selection: Selection | null): Selection | null {
    return selection !== null && selection.pinned ? { id: selection.id, model: selection.model, pinned: false, of: null } : selection;
}

/**
 * What the readout says while the selection's row is not shown. `was`: the name the row had when it was selected
 * ("layer 3"), never its id. `of`: which mapping a selection of one model is of (`Selection.of`), null for a
 * selection by name.
 *
 * By name: "The selected tensor (X) is not in the model shown at the replay cursor." ("models" while all are
 * shown), as before the "Show" switch; no row on screen has that name then.
 * Of one model: "The selected tensor (X) of mapping 1 of m.gguf (X-ray xr-1) is not shown at the replay cursor."
 * It says which mapping, not the model's name on screen, because a tensor of that name of another model, or of the
 * same file mapped again under the same name, may be on screen and is not the selected one. The one sentence is
 * true both when that mapping is not shown and when it is shown without that row.
 */
export function selectionGoneText(was: { name: string; what: string } | null, kind: "not-in-model" | "not-in-models", of: MappingName | null): string {
    const what = was ? `The selected ${was.what} (${was.name})` : "The selected block";
    if (of !== null) {
        return `${what} of ${mappingNameText(of)} is not shown at the replay cursor.`;
    }
    return `${what} is not in the ${kind === "not-in-models" ? "models" : "model"} shown at the replay cursor.`;
}

/** "A", "A and B", "A, B and C": the names of models in a sentence. */
export function namesList(names: readonly string[]): string {
    return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]!}`;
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
export function showModels(models: readonly Xray3dModel[], labels: ReadonlyMap<string, string> & { readonly nodeQualified?: ReadonlySet<string> }, chosen: Xray3dColourBy): ShownModels {
    let first = 0;
    const parts = models.map((model, slot) => {
        const label = labels.get(model.key) ?? model.modelFile;
        const rows = buildRows(model).map((r): MemoryRow => ({ ...r, index: first + r.index, id: shownRowId(model.key, r.id), model: { key: model.key, label, slot } }));
        first += rows.length;
        return { model, label, nodeQualified: labels.nodeQualified?.has(model.key) ?? false, rows };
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
 * differs is said in words. In Hard faults every model is on its own scale: with every drawn model coloured by its
 * faults the heading reads "Hard faults (max per model)" and the legend names each maximum; where only some are
 * (the others have no totals and are drawn in the Resident tones) the key names the ones that are, and one model
 * alone has its maximum in the heading, as in the one-model view. A model the mode has no data for is drawn in the
 * Resident tones, and the note says how many are.
 */
export function shownColourKey(by: Xray3dColourBy, shown: readonly ShownModel[]): ColourKey {
    const resident = inResidentNote(shown);
    const base = colourKey({ by, faultMax: 0, faultsUnknown: 0, nowNs: 0, perTensor: true });
    if (by === "faults") {
        const coloured = colouredBy("faults", shown);
        const every = coloured.length === shown.filter((s) => s.rows.length > 0).length;
        const names = namesList(coloured.map((s) => s.label));
        const unknown = coloured.some((s) => s.scale.faultsUnknown > 0);
        const none = coloured.length > 0 && coloured.every((s) => s.scale.faultMax === 0) ? "no hard faults recorded" : "";
        const [label, title] =
            coloured.length === 0
                ? ["Block colour: hard faults", "Hard faults"]
                : coloured.length === 1
                  ? [`Block colour: hard faults against the maximum of ${names}`, `Hard faults (max ${coloured[0]!.scale.faultMax})`]
                  : every
                    ? ["Block colour: hard faults against each model's own maximum", "Hard faults (max per model)"]
                    : [`Block colour: hard faults of ${names}, each against its own maximum`, "Hard faults (each against its own max)"];
        return {
            label,
            title,
            entries: base.entries.map((e): ToneEntry => (e.tone === 0 && unknown ? { tone: 0, text: FAULT_KEY_UNKNOWN } : e)),
            note: [none, resident].filter((t) => t !== "").join("; "),
        };
    }
    return { ...base, note: resident };
}

/**
 * The legend's words about the colour while several models are shown (`colourLegend` for one). In Hard faults the
 * lead says "each model" only while every drawn model is coloured by its faults; otherwise it names the ones that
 * are. The tones stand against "its model's maximum": there is no one model.
 */
export function shownColourLegend(by: Xray3dColourBy, shown: readonly ShownModel[]): { lead: string; tones: ToneEntry[]; note: string } {
    if (by === "faults") {
        const coloured = colouredBy("faults", shown);
        const every = coloured.length === shown.filter((s) => s.rows.length > 0).length;
        const names = namesList(coloured.map((s) => s.label));
        const unknown = coloured.some((s) => s.scale.faultsUnknown > 0);
        const cells = coloured.some((s) => !s.scale.perTensor);
        const tensors = coloured.some((s) => s.scale.perTensor);
        const busiest = cells && tensors ? "busiest tensor or layer cell" : cells ? "busiest layer cell" : "busiest tensor";
        const lead =
            coloured.length === 0
                ? ""
                : coloured.length === 1
                  ? `Colour of ${names}: hard faults against its ${busiest} (max ${coloured[0]!.scale.faultMax})`
                  : every
                    ? `Colour: hard faults against each model's own ${busiest}; the maximum of each model is listed with it below`
                    : `Colour of ${names}: hard faults, each against its own ${busiest}; the maximum of each is listed with it below`;
        return {
            lead,
            tones: KEY_ORDER.faults.map((tone) => ({ tone, text: capital(tone === 0 && unknown ? FAULT_TEXT_UNKNOWN : FAULT_TEXT_SEVERAL[tone]) })),
            note: coloured.length > 0 && coloured.every((s) => s.scale.faultMax === 0) ? "No hard faults recorded" : "",
        };
    }
    return colourLegend({ by, faultMax: 0, faultsUnknown: 0, nowNs: 0, perTensor: true }, shown.length > 1);
}

function count(n: number, one: string, many: string): string {
    return `${n} ${n === 1 ? one : many}`;
}

/**
 * One line of the legend per model shown: its name, how much of it is shown and whatever differs from the others.
 * A layers-mode model says so, in Hard faults each model names its own maximum, and a model in the Resident tones
 * because the mode shown has no data for it gives the reason. Nothing here says "drawn": the lines are the same
 * where there is no scene. `unmapped` are the names of the listed models
 * that are not shown because their file is not mapped.
 */
export function shownModelLines(by: Xray3dColourBy, shown: readonly ShownModel[], unmapped: readonly string[] = []): string[] {
    const lines = shown.map((s) => {
        if (s.rows.length === 0) {
            return `${s.label}: nothing to show at the replay cursor`;
        }
        const parts = [s.model.mode === "layers" ? `per-layer residency only, ${count(s.rows.length, "layer cell", "layer cells")}` : count(s.rows.length, "tensor", "tensors")];
        if (s.reason !== null) {
            parts.push(`in the Resident tones (${COLOUR_LABEL[by]}: ${lowerFirst(s.reason)})`);
        } else if (by === "faults") {
            parts.push(`largest hard-fault total ${s.scale.faultMax}`);
        }
        return `${s.label}: ${parts.join(", ")}`;
    });
    return [...lines, ...unmapped.map((label) => `${label}: unmapped, not shown`)];
}

/**
 * The canvas's description while several models are shown: how many, then each model's own summary under the name
 * the rest of the page gives it (`ShownModel.label`). `webgl`: whether there is a scene. With one, the first
 * sentence says how many models are drawn; without one, how many the table lists. Both count the models that have
 * rows: "drawn one behind another" and "listed together in the table" are said only when every model has.
 *
 * `only`: the model the table is filtered to (null: the table lists every model). What is said of the table is
 * what the table lists: with a filter the first sentence says "the table is filtered to <name>" and nothing else
 * of the table, and "The table below lists every tensor." is said only of the model whose rows are in the table.
 */
export function shownSummary(shown: readonly ShownModel[], synthetic: (model: Xray3dModel) => boolean, webgl = true, only: Pick<ShownModel, "model" | "label"> | null = null): string {
    const each = shown.map((s) => summaryText(s.model, s.rows, synthetic(s.model), "", s.scale, only === null || only.model.key === s.model.key, s.label, s.nodeQualified));
    const n = shown.length;
    const drawn = shown.filter((s) => s.rows.length > 0).length;
    const without = `${n - drawn} ${n - drawn === 1 ? "has" : "have"} nothing to`;
    const scene = !webgl ? "" : drawn === n ? "drawn one behind another" : drawn === 0 ? "with nothing to draw yet" : `${drawn} drawn (${without} draw)`;
    const table =
        only !== null ? `the table is filtered to ${only.label}` : webgl || drawn === 0 ? "" : drawn === n ? "listed together in the table" : `${drawn} listed in the table (${without} list)`;
    // ", drawn one behind another; the table is filtered to X" with both, "; the table is filtered to X" with a filter alone.
    const how = scene !== "" && table !== "" ? `, ${scene}; ${table}` : scene !== "" ? `, ${scene}` : table === "" ? "" : only === null ? `, ${table}` : `; ${table}`;
    return `${n} models at the replay cursor${how}. ${each.join(" ")}`;
}

/**
 * The line beside the picker while several models are shown: how many. A mapped model that has nothing to show yet
 * (no sample, no table) is in view and listed in the legend, but it is not counted as shown. "Show" and not
 * "draw": the line is the same where there is no scene.
 */
export function shownFactsText(shown: readonly ShownModel[]): string {
    const n = shown.length;
    const drawn = shown.filter((s) => s.rows.length > 0).length;
    return drawn === n ? `${n} models shown` : `${drawn} of ${n} models shown, ${n - drawn} with nothing to show`;
}

/**
 * The sentence under the tab's title while several models are shown: the one-model sentence of the mode, about the
 * model files shown, and, where a model is drawn in the Resident tones because the mode has no data for it, that.
 * What a block is follows the models that have blocks: a tensor of each, a layer cell of each, or either.
 */
export function shownLede(by: Xray3dColourBy, shown: readonly ShownModel[]): string {
    const drawn = shown.filter((s) => s.rows.length > 0);
    const cells = drawn.filter((s) => s.model.mode !== "tensors").length;
    const block =
        cells === 0
            ? "One block per tensor of each model file shown"
            : cells === drawn.length
              ? "One block per layer cell of each model file shown"
              : "One block per tensor, or per layer cell of a model file with per-layer residency only";
    const lede = COLOUR_LEDE[by].replace("One block per tensor of the model file", block);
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

/** How many models the rows listed are of. A model shown that has no row is not one of them. */
export function modelsListed(rows: readonly MemoryRow[]): number {
    return new Set(rows.map((r) => r.model?.key ?? "")).size;
}

/**
 * Whose rows the table lists while several models are shown, for its caption: the model the table is filtered to
 * (`only`, its label), else the one model that has rows, else how many models have rows.
 */
export function shownTableOf(rows: readonly MemoryRow[], only: string | null): string {
    const n = modelsListed(rows);
    return only ?? (n === 1 ? (rows[0]?.model?.label ?? "the model shown") : n === 0 ? "the models shown" : `the ${n} models shown`);
}

/** What stands in place of the table while several models are shown and it has no rows; `only`: the name of the model it is filtered to. */
export function shownEmptyText(only: string | null): string {
    return only === null ? "No tensors or layers to list at the replay cursor." : `No tensors or layers of ${only} to list at the replay cursor.`;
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

/**
 * What a model's own notice says while several models are shown, by the id of its one-model notice: the same fact,
 * said of that model only ("it", "its X-ray") and of what is shown, not drawn, because the other models may be on
 * screen and there may be no scene. Null for a notice that is not about a model in view.
 */
function shownNoticeText(id: MemoryNotice["id"], model: Xray3dModel): Pick<MemoryNotice, "strong" | "text"> | null {
    switch (id) {
        case "table-reset":
            return {
                strong: "Waiting for a complete tensor list from X-ray. ",
                text: "It was re-mapped, events were dropped, or the list is still arriving, so its per-tensor detail is not shown until X-ray sends the full list (every 60 s by default; in a recording, move the cursor forward).",
            };
        case "waiting":
            return { strong: "No residency sample at the replay cursor yet. ", text: "It has nothing to show until X-ray reports one." };
        case "table-waiting":
            return { strong: "Waiting for X-ray's tensor list. ", text: "Its per-layer residency is shown until the list arrives (X-ray repeats the list every 60 s by default)." };
        case "table-truncated": {
            const trunc = model.tensorsTruncated;
            if (model.mode === "tensors" && trunc) {
                const reportedText = trunc.reported !== null ? trunc.reported.toLocaleString("en-US") : "more";
                return {
                    strong: `Tensor list capped at ${MAX_XRAY3D_TENSORS.toLocaleString("en-US")} tensors. `,
                    text: `Its X-ray reported ${reportedText} tensors; showing the first ${trunc.shown.toLocaleString("en-US")} to stay within memory and layout bounds.`,
                };
            }
            const partsText = trunc?.parts !== undefined ? ` (${trunc.parts.toLocaleString("en-US")} parts; limit ${MAX_XRAY3D_TABLE_PARTS.toLocaleString("en-US")})` : "";
            return {
                strong: "Tensor list exceeds the 3D Memory display limit. ",
                text: `Its per-tensor detail was skipped${partsText} to protect memory and UI responsiveness.`,
            };
        }
        case "layers":
            return {
                strong: "Per-tensor detail needs Sonder X-ray 0.2.0 or newer. ",
                text: `Its X-ray reports per-layer residency only: one layer cell per ${model.layerBucket > 1 ? `${model.layerBucket} layers` : "layer"}.`,
            };
        default:
            return null;
    }
}

/**
 * The notices above the scene while several models are shown: each model's own, led by its name. Which notice a
 * model has is the one-model rule (`memoryNotices`); the words are `shownNoticeText`.
 * `only`: the name of the model the table is filtered to (null: none). Without WebGL 2 the table has the numbers,
 * and the notice says when it is filtered.
 */
export function shownNotices(shown: readonly ShownModel[], webgl: boolean, only: string | null = null): (MemoryNotice & { model?: string })[] {
    const items: (MemoryNotice & { model?: string })[] = memoryNotices(null, webgl)
        .filter((n) => n.id === "webgl")
        .map((n) => ({
            ...n,
            text:
                only === null
                    ? "The table below has the numbers the 3D scene would show."
                    : `The table below has the numbers the 3D scene would show. It is filtered to ${only}: choose "All" under "Table rows" to list every model.`,
        }));
    for (const s of shown) {
        for (const n of memoryNotices(s.model, true)) {
            const words = n.id === "placement-disagreement" ? n : shownNoticeText(n.id, s.model);
            if (words) {
                items.push({ id: n.id, strong: `${s.label}: ${words.strong}`, text: words.text, model: s.model.key });
            }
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
    // A block without a stripe is on the CPU, or its model's load reported no placement. While some model shown
    // has a reported placement, the models that have none say so beside their name in the scene.
    const reported = shown.some((s) => s.rows.length > 0 && !!s.model.placement);
    return shown.map((s) => ({
        model: s.model,
        label: s.label,
        process: processOf.get(s.model.instance)?.key ?? instanceProcessKey(s.model.instance),
        ...(reported && !s.model.placement ? { note: LABEL_NO_PLACEMENT } : {}),
    }));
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

/**
 * "process of A and B" ("A, B and C"), or, where no event at the cursor carries the process id, "X-ray instance
 * of A and B (process id not in view)". "Not in view" and not "not reported": the pid is read from `xray.attached` and
 * `xray.process.sample`, and one of those may still come, or lie before a trimmed start.
 */
export function gpuOwnerText(owner: Pick<GpuOwner, "pid" | "models">): string {
    const models = namesList(owner.models);
    return owner.pid !== null ? `process of ${models}` : `X-ray instance of ${models} (process id not in view)`;
}

/** The title of the GPU list while several models are shown: what one entry is the memory of. */
export function gpuListTitle(owners: readonly Pick<GpuOwner, "pid">[]): string {
    const known = owners.filter((o) => o.pid !== null).length;
    if (known === owners.length) {
        return "GPU memory per process";
    }
    return known === 0 ? "GPU memory per X-ray instance (process id not in view)" : "GPU memory per process, or per X-ray instance where the process id is not in view";
}

/** The legend's line about the GPU columns while several models are shown. */
export function gpuLegendText(owners: readonly Pick<GpuOwner, "pid">[]): string {
    const known = owners.filter((o) => o.pid !== null).length;
    if (known === owners.length) {
        return "Column beside a model: the VRAM of its process (fill) against the adapter's dedicated memory (outline); the models of one process share one set of columns";
    }
    if (known === 0) {
        return "Column beside a model: the VRAM its X-ray instance reports (fill) against the adapter's dedicated memory (outline); one set of columns per X-ray instance (process id not in view)";
    }
    return "Column beside a model: the VRAM of its process (fill) against the adapter's dedicated memory (outline); one set of columns per process, or per X-ray instance where the process id is not in view";
}
