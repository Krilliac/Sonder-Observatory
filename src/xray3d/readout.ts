/**
 * Everything the 3D Memory panel says in text: the rows of its table, their
 * sort order, the summary of the scene, the hover and selection lines, which
 * model is shown and which scene labels fit. Pure (no DOM, no three.js) and
 * unit-tested. It only words what the read model (model.ts) carries.
 */
import { linkedBlocks, matchFocus, memoryLayerTarget, namesakes, type Focus, type FocusMatch, type FocusModel } from "../focus/focus";
import type { FocusLinkState, FocusTarget } from "../focus/words";
import { fmtBytes, residencyTone, xrayMappingSuffix } from "../xray/model";
import { historyColumn, type ModelHistory } from "./history";
import { slotLayers, type MemoryLayout } from "./layout";
import { MAX_XRAY3D_TABLE_PARTS, MAX_XRAY3D_TENSORS, type Xray3dModel } from "./model";
import { placementAt, tensorPlacement, type PlacementAt, type XrayLayerExecution } from "./placement";
import {
    FAULT_KEY,
    FAULT_KEY_UNKNOWN,
    FAULT_TEXT,
    FAULT_TEXT_SEVERAL,
    FAULT_TEXT_UNKNOWN,
    faultTone,
    fmtAge,
    fmtPercent,
    fmtResident,
    KEY_ORDER,
    RECENCY_KEY,
    RECENCY_TEXT,
    recencyTone,
    TONE_KEY,
    TONE_TEXT,
    toneIndex,
    TONES,
    type ToneIndex,
    type Xray3dColourBy,
} from "./tones";

/**
 * The flat "Memory (X-ray)" panel's hint, word for word (src/xray/panel.ts
 * keeps its copy private; tests/xray3d/readout.test.ts checks that the two
 * are the same text).
 */
export const XRAY3D_HINT =
    "No X-ray producer in this session. Run `sonder-xray attach` next to Sonder-Inference and add http://127.0.0.1:11439 as a producer.";

/** One line of the table and one block of the scene. */
export interface MemoryRow {
    /** Block index in the scene: position in `Xray3dModel.tensors`, or the layer slot in layers mode. */
    index: number;
    /** Stable across updates and tables: the tensor name, or `layer-slot:<n>`. */
    id: string;
    name: string;
    /** Layer number; -1 for a tensor outside the blocks. */
    layer: number;
    /** Number or bucket range, including NextN membership when reported. */
    layerText: string;
    /** "" in layers mode. */
    group: string;
    /** "" in layers mode. */
    type: string;
    /** null in layers mode: X-ray's layer samples carry no sizes. */
    bytes: number | null;
    ratio: number;
    /**
     * Cumulative hard faults; null when the events carry no total for this row (hard-fault tracing is off):
     * unknown, never shown as 0.
     */
    faults: number | null;
    /**
     * Set only on a layer cell whose `faults` is null although the model's per-layer fault totals exist: the
     * report has no entry for the cell. Such a cell reads "not reported", not "not traced" and not 0.
     */
    faultsUnreported?: true;
    faultBytes: number | null;
    /** True when the tensor took a hard fault since X-ray's latest residency sample at the cursor (`Xray3dTensor.faultedNow`). */
    faultedNow: boolean;
    /**
     * `mono_ns` of the tensor's newest residency change in view (`Xray3dTensor.lastChangeNs`); null when none is in
     * view, and always null for a layer cell (X-ray's layer samples carry no per-tensor changes).
     */
    lastChangeNs: number | null;
    /** Event to open for this row; "" when there is none. */
    evidenceId: string;
    /** Load-time placement and independently sampled execution of the layers represented by this row. */
    placement?: PlacementAt;
    load?: NonNullable<Xray3dModel["placement"]>;
    /**
     * Only in "Show: All models" (`showModels` in showAll.ts): the model the row belongs to, the name it is shown by
     * and its place among the models shown. The row's `id` then starts with the model's key, so it is unique among
     * the models, and `index` counts through all of them.
     */
    model?: { key: string; label: string; slot: number };
}

/**
 * True when the model's hard faults are traced (X-ray runs with --hard-faults): a tensor carries a fault total
 * (the table rows have the fields, or a fault entry followed the table), a tensor faulted since X-ray's latest
 * sample, or the per-layer fault totals are present. False means the totals are unknown, which is not 0.
 */
export function faultsTraced(model: Xray3dModel): boolean {
    return model.faultLayers !== null || model.tensors.some((t) => t.faultsTotal !== null || t.faultedNow);
}

/** The table rows of a model, in file order (tensors) or layer order (layers mode); none for an unmapped model. */
export function buildRows(model: Xray3dModel | null): MemoryRow[] {
    if (!model || model.unmapped) {
        return [];
    }
    const load = model.placement ?? undefined;
    const hasEvidence = !!load || !!model.execution?.size;
    if (model.mode === "tensors") {
        return model.tensors.map((t, index) => {
            const placement = hasEvidence ? tensorPlacement(model, t) : undefined;
            return {
                index,
                id: t.name,
                name: t.name,
                layer: t.layer >= 0 ? t.layer : -1,
                layerText: t.layer >= 0 ? String(t.layer) + nextnSuffix(placement) : "—",
                group: t.group,
                type: t.type,
                bytes: t.bytes,
                ratio: t.ratio,
                faults: t.faultsTotal,
                faultBytes: t.faultBytesTotal,
                faultedNow: t.faultedNow,
                lastChangeNs: t.lastChangeNs,
                evidenceId: t.evidenceId,
                placement,
                load,
            };
        });
    }
    if (model.mode === "layers") {
        return model.layers.map((ratio, index) => {
            const { from, to } = slotLayers(model, index);
            const placement = hasEvidence ? placementAt(model, { from, to }) : undefined;
            const range = (to > from ? `${from}-${to}` : String(from)) + nextnSuffix(placement);
            // A cell the per-layer report does not reach has no total: unknown, never a made-up 0.
            const faults = model.faultLayers ? (model.faultLayers[index] ?? null) : null;
            const row: MemoryRow = {
                index,
                id: `layer-slot:${index}`,
                name: to > from ? `layers ${range}` : `layer ${range}`,
                layer: from,
                layerText: range,
                group: "",
                type: "",
                bytes: null,
                ratio,
                faults,
                faultBytes: null,
                faultedNow: false,
                lastChangeNs: null,
                evidenceId: model.latestEventId,
                placement,
                load,
            };
            if (faults === null && model.faultLayers) {
                row.faultsUnreported = true;
            }
            return row;
        });
    }
    return [];
}

export type SortKey = "file" | "name" | "layer" | "group" | "type" | "bytes" | "ratio" | "faults" | "change" | "model" | "placement";

export interface SortState {
    key: SortKey;
    dir: "asc" | "desc";
}

export const FILE_ORDER: SortState = { key: "file", dir: "asc" };

/** Direction of the first click on a column: text ascending, sizes and faults largest first, residency coldest first, changes newest first. */
const FIRST_DIR: Record<SortKey, SortState["dir"]> = {
    file: "asc",
    name: "asc",
    layer: "asc",
    group: "asc",
    type: "asc",
    bytes: "desc",
    ratio: "asc",
    faults: "desc",
    change: "desc",
    model: "asc",
    placement: "asc",
};

/** The sort after a click on a column header: its first direction, or the other one when it is already the sort key. */
export function nextSort(current: SortState, key: SortKey): SortState {
    if (current.key !== key) {
        return { key, dir: FIRST_DIR[key] };
    }
    return { key, dir: current.dir === "asc" ? "desc" : "asc" };
}

/** Compares text with the numbers inside it as numbers, so "blk.2." sorts before "blk.10.". Locale-independent. */
export function naturalCompare(a: string, b: string): number {
    const pa = a.match(/\d+|\D+/g) ?? [];
    const pb = b.match(/\d+|\D+/g) ?? [];
    for (let i = 0; i < Math.min(pa.length, pb.length); i += 1) {
        const x = pa[i]!;
        const y = pb[i]!;
        if (x === y) {
            continue;
        }
        const nx = /^\d/.test(x);
        const ny = /^\d/.test(y);
        if (nx && ny) {
            const d = Number(x) - Number(y);
            if (d !== 0) {
                return d;
            }
            continue;
        }
        return x < y ? -1 : 1;
    }
    return pa.length - pb.length;
}

/**
 * A sorted copy. Ties keep file order in both directions; rows without a value (the size, group and type of a
 * layer cell, hard faults that are not traced, no residency change in view) sort last in both, in file order
 * among themselves.
 */
export function sortRows(rows: readonly MemoryRow[], sort: SortState): MemoryRow[] {
    const out = [...rows];
    if (sort.key === "file") {
        out.sort((a, b) => a.index - b.index);
        return sort.dir === "asc" ? out : out.reverse();
    }
    const sign = sort.dir === "asc" ? 1 : -1;
    const numeric = (a: number | null, b: number | null): number => {
        if (a === null || b === null) {
            return a === b ? 0 : a === null ? 1 : -1;
        }
        return sign * (a - b);
    };
    const text = (a: string, b: string): number => sign * naturalCompare(a, b);
    // A layer cell (the row without a size) has no group and no type: its cells read "not reported".
    const ofTensor = (a: MemoryRow, b: MemoryRow, of: (row: MemoryRow) => string): number => {
        if (a.bytes === null || b.bytes === null) {
            return a.bytes === b.bytes ? 0 : a.bytes === null ? 1 : -1;
        }
        return text(of(a), of(b));
    };
    const by: Record<Exclude<SortKey, "file">, (a: MemoryRow, b: MemoryRow) => number> = {
        name: (a, b) => text(a.name, b.name),
        layer: (a, b) => sign * (a.layer - b.layer),
        group: (a, b) => ofTensor(a, b, (row) => row.group),
        type: (a, b) => ofTensor(a, b, (row) => row.type),
        bytes: (a, b) => numeric(a.bytes, b.bytes),
        ratio: (a, b) => sign * (a.ratio - b.ratio),
        faults: (a, b) => numeric(a.faults, b.faults),
        change: (a, b) => numeric(a.lastChangeNs, b.lastChangeNs),
        placement: (a, b) => numeric(placementOrder(a), placementOrder(b)),
        // The models in the order they are shown; inside a model the file's order (the tie rule below).
        model: (a, b) => sign * ((a.model?.slot ?? 0) - (b.model?.slot ?? 0)),
    };
    const compare = by[sort.key];
    out.sort((a, b) => compare(a, b) || a.index - b.index);
    return out;
}

/** The model to show: the user's pick while it is among the models, else the first (most recently sampled). */
export function chooseModel(models: readonly Xray3dModel[], userKey: string | null): Xray3dModel | null {
    if (models.length === 0) {
        return null;
    }
    return (userKey !== null ? models.find((m) => m.key === userKey) : undefined) ?? models[0]!;
}

/**
 * Picker text of each model: the file and node, with " · mapping N" after the file where two models of one producer
 * share a name (`xrayMappingSuffix`), plus the producer instance where two models would still read the same.
 */
export function modelOptionLabels(models: readonly Xray3dModel[]): string[] {
    const base = models.map((m) => `${m.modelFile}${xrayMappingSuffix(m, models)} · ${m.node}`);
    return models.map((m, i) => {
        const twin = base.some((b, j) => j !== i && b === base[i]);
        return `${base[i]!}${twin ? ` · ${m.instance}` : ""}${m.unmapped ? " (unmapped)" : ""}`;
    });
}

/** How many rows are in each tone, in TONES order. */
export function toneCounts(rows: readonly MemoryRow[]): number[] {
    const counts = TONES.map(() => 0);
    for (const r of rows) {
        counts[toneIndex(r.ratio)]! += 1;
    }
    return counts;
}

/** The tones as they read after a count: "18 cold, 3 under 25%, 0 at 25% to under 50%, ...". */
const SUMMARY_TONE: Record<(typeof TONES)[number], string> = {
    cold: "cold",
    low: "under 25%",
    mid: "at 25% to under 50%",
    high: "at 50% to under 90%",
    full: "at 90% or more",
};

function plural(n: number, one: string, many: string): string {
    return `${n} ${n === 1 ? one : many}`;
}

const NO_PLACEMENT = "GPU placement not reported";

function nextnSuffix(placement: MemoryRow["placement"]): string {
    return placement?.nextn === "all" ? " NextN" : placement?.nextn === "some" ? " (some NextN)" : "";
}

/** Load facts apply to the matched SI model as a whole. A requested count alone never locates a layer. */
export function placementSummary(load: Xray3dModel["placement"]): string {
    if (!load) return NO_PLACEMENT;
    const facts: string[] = [];
    if (load.gpuLayers !== null && load.totalLayers !== null) {
        const count = `${load.tensorOverrides ? "Up to " : ""}${load.gpuLayers} of ${plural(load.totalLayers, "layer", "layers")} on a GPU`;
        facts.push(count);
    } else {
        facts.push(NO_PLACEMENT);
    }
    if (load.gpuLayersRequested !== null) {
        // What the load asked for, beside what it got: "8 of 12 layers on a GPU, 9 requested".
        const requested = load.gpuLayersRequested === -1 ? "all" : String(load.gpuLayersRequested);
        facts[0] += load.gpuLayers !== null && load.totalLayers !== null ? `, ${requested} requested` : `, ${requested} requested on a GPU`;
    }
    if (load.numericIssues?.length) {
        const issues = load.numericIssues.map((issue) => issue === "layer_range" ? "gpu_layers and first_gpu_layer disagree" : issue);
        facts.push(`inconsistent load report (${issues.join(", ")})`);
    }
    if (load.tensorOverrides) facts.push("approximate layer split");
    if (load.splitMode) facts.push(`split ${load.splitMode}`);
    if (load.offloadSource === "requested") facts.push("from the load options");
    if (load.earlierLoad) facts.push("last reported by an earlier load");
    if (load.adapterId) facts.push(`adapter ${load.adapterId}`);
    if (load.outputOnGpu !== null) facts.push(`output on ${load.outputOnGpu ? "GPU" : "CPU"}`);
    if (load.nameOnly) facts.push("load matched by model name only");
    return facts.join(", ");
}

function placementOrder(row: MemoryRow): number | null {
    switch (row.placement?.kind) {
        case "cpu": return 0;
        case "mixed": return 1;
        case "gpu": return 2;
        default: return null;
    }
}

export function hasPlacementColumn(rows: readonly MemoryRow[]): boolean {
    return rows.some((r) => placementOrder(r) !== null || !!r.placement?.execution.length);
}

function runText(run: XrayLayerExecution, load: Xray3dModel["placement"]): string {
    const nextn = load?.totalLayers != null && load.nextnLayers != null && run.layer >= load.totalLayers - load.nextnLayers && run.layer < load.totalLayers ? " NextN" : "";
    const devices = run.devices.length > 1 ? ` (sampled devices: ${run.devices.join(", ")})` : "";
    const several = run.severalProcesses ? " (newest of samples from several processes)" : "";
    return `L${run.layer}${nextn} ran on ${run.device}${devices}${several}`;
}

function loadKindText(kind: PlacementAt["kind"] | undefined, load: Xray3dModel["placement"]): string {
    if (!kind || kind === "unknown") return NOT_REPORTED;
    let text = kind === "mixed" ? "CPU and GPU" : kind.toUpperCase();
    if (load?.tensorOverrides) text += " (approximate)";
    if (load?.offloadSource === "requested") text += " from the load options";
    if (load?.earlierLoad) text += " (earlier load)";
    return text;
}

/**
 * Said once at the end of a cell, a selection line or a notice, whatever it lists: which of the load placement
 * and the execution in it were attributed by model name only. "" when an identity backs both.
 */
function nameOnlyText(load: boolean, execution: boolean): string {
    if (!load && !execution) return "";
    return ` (${load && execution ? "load and execution" : load ? "load" : "execution"} matched by model name only)`;
}

/**
 * The words of `placementCellText`. `loadSaid` is for the selection, whose line before this one
 * (`placementSummary`) already says the load was matched by name: the cell then says it of the execution only,
 * so the selection says each thing once.
 */
function placementWords(row: MemoryRow, loadSaid: boolean): string {
    const at = row.placement;
    let text = loadKindText(at?.kind, row.load);
    if (at?.execution.length) text += ` · ${at.execution.map((run) => runText(run, row.load)).join("; ")}`;
    if (at?.disagreement) text += " · differs from load placement";
    const placed = !!at && at.kind !== "unknown";
    return text + nameOnlyText(placed && !loadSaid && !!row.load?.nameOnly, !!at?.execution.some((run) => run.nameOnly));
}

/** A row's "GPU / CPU" cell. Timings describe execution, independently of placement at load. One parameter: it is passed to `map`. */
export function placementCellText(row: MemoryRow): string {
    return placementWords(row, false);
}

/** The words of the two marks in the key inside the canvas frame (`placementKey`): short, the legend has the sentences. */
export const KEY_GPU_AT_LOAD = "GPU at load";
export const KEY_RAN_ELSEWHERE = "ran elsewhere";

/** Added to a model's name in the scene of several models when its load reported no placement while another's did. */
export const LABEL_NO_PLACEMENT = "placement not reported";

function striped(row: MemoryRow): boolean {
    return row.placement?.kind === "gpu" || row.placement?.kind === "mixed";
}

/**
 * The marks to explain in the key inside the canvas frame, beside the tones: the stripe, what a block without
 * one is (on the CPU at load, or its placement is not reported: the scene draws the two alike) and the X, each
 * only while the scene draws one. The swatch classes are the legend's.
 */
export function placementKey(rows: readonly MemoryRow[]): { what: string; text: string }[] {
    const marks = [];
    if (rows.some(striped)) {
        marks.push({ what: "x3d-sw-placement", text: KEY_GPU_AT_LOAD });
        // What a block without a stripe can be here; the legend names the models and says more.
        const plain = rows.filter((r) => !striped(r));
        const cpu = plain.some((r) => r.placement?.kind === "cpu");
        const unknown = plain.some((r) => r.placement?.kind !== "cpu");
        if (plain.length > 0) marks.push({ what: "x3d-sw-no-placement", text: `no stripe: ${[...(cpu ? ["CPU"] : []), ...(unknown ? ["not reported"] : [])].join(" or ")}` });
    }
    if (rows.some((r) => r.placement?.disagreement)) marks.push({ what: "x3d-sw-disagreement", text: KEY_RAN_ELSEWHERE });
    return marks;
}

/**
 * Text for marks that actually occur in the scene. RAM residency keeps its own colour scale.
 * A stripe drawn from an earlier load's report says so, as the summary does: a newer load of that model
 * reported no placement. Among several models (the rows carry their model) the ones it is true of are named,
 * unless it is true of every model with a stripe.
 * `perLayer`: the scene draws one mark per layer instead of one per block (several models, small blocks).
 * Where a stripe is drawn, a line says what a block without one means: it is either on the CPU or not reported,
 * and which of the two is in the model's own words (its line, its name in the scene, the table).
 */
export function placementLegend(rows: readonly MemoryRow[], perLayer = false): { what: string; text: string }[] {
    const marks = [];
    const withStripe = rows.filter(striped);
    if (withStripe.length > 0) {
        const mixed = withStripe.some((r) => r.placement?.kind === "mixed");
        const earlier = withStripe.filter((r) => r.load?.earlierLoad);
        const names = [...new Set(earlier.map((r) => r.model?.label ?? ""))].filter((label) => label !== "");
        const source = earlier.length === 0 ? ""
            : earlier.length === withStripe.length || names.length === 0 ? ", last reported by an earlier load"
            : ` (${names.join("; ")}: last reported by an earlier load)`;
        const where = perLayer ? "Raised stripe along the left of a layer" : "Raised stripe on the left";
        marks.push({ what: "x3d-sw-placement", text: `${where}: GPU placement at load${source}` + (mixed ? ". A shorter stripe covers the GPU share of a layer cell" : "") });
        // A block without a stripe is one of two things, and the scene draws them alike: say which can be the case here.
        const plain = rows.filter((r) => !striped(r));
        const unknown = plain.filter((r) => r.placement?.kind !== "cpu");
        if (plain.length > 0) {
            const whole = [...new Set(unknown.filter((r) => !r.load && r.model).map((r) => r.model!.label))];
            // A model whose load reported nothing is named; a block a reported load says nothing of (the embeddings) is "that block".
            const partly = unknown.some((r) => !!r.load || !r.model);
            const why = unknown.length === 0 ? ""
                : !partly ? `placement not reported for ${whole.join("; ")}`
                : `placement not reported for that block${whole.length > 0 ? ` (none reported for ${whole.join("; ")})` : ""}`;
            const cpu = unknown.length < plain.length ? "on the CPU at load" : "";
            marks.push({ what: "x3d-sw-no-placement", text: `No stripe: ${[cpu, why].filter((part) => part !== "").join(", or ")}` });
        }
    }
    if (rows.some((r) => r.placement?.disagreement)) {
        marks.push({ what: "x3d-sw-disagreement", text: `${perLayer ? "Raised X over a layer" : "Raised X on the right"}: execution differs from load placement` });
    }
    return marks;
}

/** "resident 3.1 GiB of 3.3 GiB (94%)", or null before the first residency sample. */
export function residentText(model: Xray3dModel): string | null {
    if (!(model.totalBytes > 0)) {
        return null;
    }
    return `resident ${fmtBytes(model.residentBytes)} of ${fmtBytes(model.totalBytes)} (${fmtPercent(model.residentRatio)})`;
}

/** The short facts beside the model name. */
export function modelFacts(model: Xray3dModel): string[] {
    const facts: string[] = [];
    if (model.architecture) {
        facts.push(model.architecture);
    }
    if (model.layerCount > 0) {
        facts.push(plural(model.layerCount, "layer", "layers"));
    }
    if (model.mode === "tensors" && !model.unmapped) {
        facts.push(plural(model.tensorCount, "tensor", "tensors"));
    }
    if (model.siModel) {
        facts.push(`SI model ${model.siModel}`);
    }
    const resident = residentText(model);
    if (resident && !model.unmapped) {
        facts.push(resident);
    }
    if (model.hardFaultTracing) {
        facts.push(`hard-fault tracing ${model.hardFaultTracing}`);
    }
    return facts;
}

/**
 * The scene in one paragraph, for the canvas's text alternative: the model,
 * how many tensors, the resident share X-ray last sampled, and how the
 * tensors spread over the five tones. With a `scale` of another mode than
 * Resident, one more sentence says what the blocks are coloured by and how
 * they spread over that mode's tones. `listed` false leaves out the last
 * sentence ("The table below lists every tensor."): several models are shown
 * and the table is filtered to another one, so this model's rows are not in it.
 * `name`: the model's name while several models are shown (`modelShortLabels`),
 * in place of the file name and `mapping`, so the summary calls it what the rest
 * of the page does; a model without rows then has "nothing to show", because
 * the sentence is also said where there is no scene to draw in.
 * `nameHasNode`: `modelShortLabels` added a node qualifier to `name`, so the
 * location is already shown. File-name contents alone never establish this.
 */
export function summaryText(model: Xray3dModel, rows: readonly MemoryRow[], synthetic: boolean, mapping = "", scale?: ColourScale, listed = true, name: string | null = null, nameHasNode = false): string {
    const label = name ?? `${model.modelFile}${mapping}`;
    const location = name !== null && nameHasNode ? "" : ` on ${model.node}`;
    const who = `${label}${location}${synthetic ? " (synthetic data)" : ""}`;
    if (model.unmapped) {
        return `${who}: unmapped at the replay cursor, so no tensors are drawn.`;
    }
    const resident = residentText(model);
    const share = resident ? `X-ray's last sample: ${resident}.` : "No residency sample at the replay cursor yet.";
    const runs = model.execution ? [...model.execution.values()] : [];
    const nameOnly = runs.some((run) => run.nameOnly);
    const several = runs.some((run) => run.severalProcesses);
    const placement = placementSummary(model.placement) + (nameOnly ? ". Execution matched by model name only." : ".") +
        (several ? " Execution samples came from several processes." : "") +
        (model.executionLeftOut ? " Execution samples from another process were left out." : "");
    if (rows.length === 0) {
        return `${who}: nothing to ${name === null ? "draw" : "show"} at the replay cursor. ${share} ${placement}`;
    }
    const counts = toneCounts(rows);
    const spread = TONES.map((tone, i) => `${counts[i]!} ${SUMMARY_TONE[tone]}`).join(", ");
    // In Resident the sentence above is what the colours show; in another mode one more sentence says what they show.
    const colour = scale && scale.by !== "resident" ? `${colourSummary(rows, scale)} ` : "";
    if (model.mode === "layers") {
        return `${who}: per-layer residency only, ${plural(rows.length, "layer cell", "layer cells")}. ${share} Resident share by cell: ${spread}. ${placement} ${colour}${listed ? "The table below lists every cell." : ""}`.trimEnd();
    }
    const layers = model.layerCount > 0 ? ` in ${plural(model.layerCount, "layer", "layers")}` : "";
    const faulted = rows.filter((r) => r.faultedNow).length;
    const faults = faultsTraced(model) ? `${plural(faulted, "tensor", "tensors")} faulted since X-ray's latest sample.` : UNTRACED_SUMMARY;
    return `${who}: ${plural(rows.length, "tensor", "tensors")}${layers}. ${share} Resident share by tensor: ${spread}. ${placement} ${faults} ${colour}${listed ? "The table below lists every tensor." : ""}`.trimEnd();
}

/**
 * What every text of the view says for a hard-fault total the events do not carry. The flat Memory panel
 * (src/xray/panel.ts) has no wording for this case: it leaves the fact out.
 */
export const NOT_TRACED = "not traced";

/** For a layer cell the model's per-layer fault totals have no entry for (`MemoryRow.faultsUnreported`). */
export const NOT_REPORTED = "not reported";

/** The legend entry of a model whose hard faults are not traced: what is missing and how to get it. */
export const UNTRACED_TEXT = `Hard faults: ${NOT_TRACED}. Start sonder-xray elevated with --hard-faults to mark faulting blocks.`;

/** The same fact in the summary, without the instruction (the legend entry above the summary has it). */
export const UNTRACED_SUMMARY = `Hard faults are ${NOT_TRACED}.`;

/** Appended to the table's count line while the tensor table is wider than its box: what is out of sight to the right. */
export const TABLE_SCROLL_CUE = " · scroll sideways for layer, group and type";

/** The same while the table has the "GPU / CPU" column, which is the last one and the first out of sight. */
export const TABLE_SCROLL_CUE_PLACEMENT = " · scroll sideways for layer, group, type and GPU / CPU";

/** The scroll cue of a table with these rows: it names the "GPU / CPU" column while the table has it. */
export function tableScrollCue(placement: boolean): string {
    return placement ? TABLE_SCROLL_CUE_PLACEMENT : TABLE_SCROLL_CUE;
}

/**
 * The line beside the table's title: how many rows, " · file order" while the table is in the file's order, and
 * the scroll cue while the tensor table overflows its box sideways (`overflows`; `placement`: it has the
 * "GPU / CPU" column, which the cue then names). "" for no rows.
 */
export function tableCountText(
    rows: number,
    mode: "tensors" | "layers",
    sorted: boolean,
    overflows: boolean,
    placement = false,
    tableSeq: number | null = null,
): string {
    if (rows === 0) {
        return "";
    }
    const count = mode === "layers" ? plural(rows, "layer cell", "layer cells") : plural(rows, "tensor", "tensors");
    const keyframe = mode === "tensors" && tableSeq !== null ? ` · keyframe #${tableSeq}` : "";
    return `${count}${keyframe}${sorted ? "" : " · file order"}${overflows && mode === "tensors" ? tableScrollCue(placement) : ""}`;
}

/** The note in the middle of the canvas of an unmapped model with no block drawn. */
export const UNMAPPED_NOTE = "Model file unmapped: no tensors to draw.";

/**
 * The note in the middle of the canvas, "" for none: the 3D context was lost; else, with no block drawn, that the
 * model is unmapped (its GPU columns may still stand beside the note) or that there is nothing at all to draw.
 * `filtered`: the name of the model the table is filtered to while several models are shown (absent or null: no
 * filter); the table then does not have the data of the other models, and the note says so.
 */
export function canvasNoteText(scene: { contextLost: boolean; blocks: number; gpu: number; unmapped: boolean; filtered?: string | null }): string {
    if (scene.contextLost) {
        if (scene.filtered != null) {
            return `The 3D context was lost. The table below is filtered to ${scene.filtered}; without the filter it has the same data. The scene returns when the browser restores the context.`;
        }
        return "The 3D context was lost. The table below has the same data; the scene returns when the browser restores the context.";
    }
    if (scene.blocks > 0) {
        return "";
    }
    if (scene.unmapped) {
        return UNMAPPED_NOTE;
    }
    return scene.gpu === 0 ? "Nothing to draw at the replay cursor." : "";
}

/** What a row that faulted since X-ray's latest sample is tagged with (hover label, selection readout, table). */
export const FAULTING_NOW = "faulting now";

export function latestSample(several: boolean): string {
    return several ? "its model's latest sample" : "X-ray's latest sample";
}

/**
 * The legend entry of the fault pin; the flash is named only while it is shown (not with reduced motion). `of`:
 * the names of the models whose blocks can have a pin, while several models are shown and not all of them can.
 */
export function faultLegendText(reducedMotion: boolean, of = "", several = false): string {
    return `Pin above a block${of === "" ? "" : ` of ${of}`}: hard page faults since ${latestSample(several)} at the cursor${reducedMotion ? "" : "; the block also flashes"}`;
}

/**
 * The tooltip of a row's "Hard faults" cell: why there is no total, or, beside the swatch (Hard faults), the tone
 * in words, as the Resident cell's tooltip has it. `scale` is the scale of the row's own model.
 */
export function faultsTitleText(row: MemoryRow, scale: ColourScale): string {
    if (row.faults === null) {
        return row.faultsUnreported ? "X-ray's per-layer fault totals have no entry for this cell" : "Hard-fault tracing is off: X-ray reports no total for this row";
    }
    if (scale.by !== "faults") {
        return "Cumulative hard faults";
    }
    return `Cumulative hard faults: ${faultToneText(row, scale)}${row.faults > 0 ? ` of ${scale.faultMax}` : ""}`;
}

/** A row's tone of Hard faults in words: against "the model's maximum", or "its model's" among several models. */
function faultToneText(row: MemoryRow, scale: ColourScale): string {
    return (row.model ? FAULT_TEXT_SEVERAL : FAULT_TEXT)[rowTone(row, scale)];
}

/** "12 (768.0 KiB)", "0", "not traced" or "not reported". */
export function faultsText(row: Pick<MemoryRow, "faults" | "faultBytes" | "faultsUnreported">): string {
    if (row.faults === null) {
        return row.faultsUnreported ? NOT_REPORTED : NOT_TRACED;
    }
    return row.faultBytes !== null && row.faultBytes > 0 ? `${row.faults} (${fmtBytes(row.faultBytes)})` : String(row.faults);
}

/**
 * The lines under a row's name in the hover label and the selection readout. With a `scale` (the panel always gives
 * one) a tensor's lines state all three measures in every mode: the resident share, the hard faults and the last
 * residency change, the last as its range of `RECENCY_TEXT` and not as a running number, so the readout (a live
 * region) changes a few times per change and not with every sample. In Hard faults the fault line also says where
 * the total stands against the model's maximum. A layer cell has no change line. A row of "Show: All models"
 * (`MemoryRow.model`) names its model in a first line, and `scale` is then that model's own.
 */
export function rowFacts(row: MemoryRow, scale?: ColourScale): string[] {
    const what: string[] = [];
    if (row.type) {
        what.push(row.type);
    }
    if (row.bytes !== null) {
        what.push(fmtBytes(row.bytes));
    }
    if (row.group) {
        what.push(row.layer >= 0 ? `layer ${row.layer}${nextnSuffix(row.placement)}` : "outside the layers", `group ${row.group}`);
    }
    const lines: string[] = [];
    if (row.model) {
        // Several models are shown: whose tensor this is comes first.
        lines.push(`model ${row.model.label}`);
    }
    if (what.length > 0) {
        lines.push(what.join(" · "));
    }
    // The percentage is the tone's own (fmtResident), so the number and the words in the brackets never disagree.
    lines.push(`resident ${fmtResident(row.ratio)} (${TONE_TEXT[residencyTone(row.ratio)]})`);
    const against = scale && scale.by === "faults" && row.faults !== null && row.faults > 0 ? `, ${(row.model ? FAULT_TEXT_SEVERAL : FAULT_TEXT)[faultTone(row.faults, scale.faultMax)]} of ${scale.faultMax}` : "";
    lines.push(`hard faults ${faultsText(row)}${against}${row.faultedNow ? ` · ${FAULTING_NOW}` : ""}`);
    if (scale && scale.perTensor) {
        const tone = recencyTone(row.lastChangeNs, scale.nowNs);
        lines.push(tone === 0 ? "no residency change in view" : `last residency change ${RECENCY_TEXT[tone]} ago`);
    }
    lines.push(placementSummary(row.load));
    if (row.load || row.placement?.execution.length) lines.push(`Load placement: ${placementWords(row, true)}`);
    return lines;
}

// ------------------------------------------------------------------ colour by

/** The options of the "Colour by" control, as the control names them. */
export const COLOUR_LABEL: Record<Xray3dColourBy, string> = { resident: "Resident", faults: "Hard faults", recency: "Last change" };

/** The sentence under the tab's title: what a block is and what its colour shows in each mode. Resident is the sentence the tab always had. */
export const COLOUR_LEDE: Record<Xray3dColourBy, string> = {
    resident: "One block per tensor of the model file, coloured by how much of it is resident in RAM at the replay cursor (Sonder X-ray).",
    faults: "One block per tensor of the model file, coloured by its cumulative hard faults at the replay cursor (Sonder X-ray).",
    recency: "One block per tensor of the model file, coloured by the time since its resident share last changed by 5 points or more, at the replay cursor (Sonder X-ray).",
};

/** Why Hard faults is disabled when nothing says that X-ray traces hard faults. */
export const NEEDS_HARD_FAULTS = "Needs X-ray started with --hard-faults";

/** Why Last change is disabled in layers mode. */
export const NEEDS_TENSOR_LIST = "Needs the per-tensor list (X-ray 0.2.0 or newer)";

/** Why Hard faults is disabled although tracing is on: no row in view has a total (none was sampled yet, or the per-layer report reaches no cell). */
export const NO_FAULT_TOTALS = "No hard-fault totals in view";

/**
 * What the block colours mean for one model at the cursor: the mode, and the numbers its tones are fitted to.
 * Plain data, made new by `colourScale` for every render.
 */
export interface ColourScale {
    by: Xray3dColourBy;
    /** The largest cumulative hard-fault total among the rows; 0 when none has one or all are 0. */
    faultMax: number;
    /** How many rows have no fault total (`faults` null): they are drawn in tone 0, which then reads "none or no total". */
    faultsUnknown: number;
    /**
     * The time ages are measured from: `mono_ns` of X-ray's newest sample of the model at the cursor
     * (`Xray3dModel.lastSampleNs`), or of the newest change among the rows when that is later (a change that
     * follows its sample, or no sample in view).
     */
    nowNs: number;
    /** True when the rows are tensors, which have change times; false for layer cells and for no model. */
    perTensor: boolean;
}

/** The scale of `rows` (the rows of `model`) in mode `by`. One pass over the rows. */
export function colourScale(by: Xray3dColourBy, model: Xray3dModel | null, rows: readonly MemoryRow[]): ColourScale {
    let faultMax = 0;
    let faultsUnknown = 0;
    let nowNs = model ? model.lastSampleNs : 0;
    for (const r of rows) {
        if (r.faults === null) {
            faultsUnknown += 1;
        } else if (r.faults > faultMax) {
            faultMax = r.faults;
        }
        if (r.lastChangeNs !== null && r.lastChangeNs > nowNs) {
            nowNs = r.lastChangeNs;
        }
    }
    return { by, faultMax, faultsUnknown, nowNs, perTensor: model !== null && model.mode === "tensors" };
}

/**
 * Why `rows` cannot be coloured by `by` (the reason shown for the disabled option), or null when they can.
 * Resident always can. With no rows nothing is coloured at all, so no mode is judged: the choice stands until rows
 * return.
 *
 * Hard faults needs a total on some row. Without one the reason follows what X-ray said about tracing
 * (`hardFaultTracing`, the fact shown beside the model's name), so the two never disagree: "on" means the totals
 * are only not in view; any other value ("unavailable: <reason>") is repeated (`tracingReason`); and only when
 * nothing was said and nothing else shows tracing is the reader told to start X-ray with --hard-faults.
 */
export function colourUnavailable(by: Xray3dColourBy, model: Xray3dModel | null, rows: readonly MemoryRow[]): string | null {
    if (by === "resident" || !model || rows.length === 0) {
        return null;
    }
    if (by === "faults") {
        if (rows.some((r) => r.faults !== null)) {
            return null;
        }
        const tracing = model.hardFaultTracing;
        if (tracing !== null && tracing !== "" && tracing !== "on") {
            return tracingReason(tracing);
        }
        return tracing === "on" || faultsTraced(model) ? NO_FAULT_TOTALS : NEEDS_HARD_FAULTS;
    }
    return model.mode === "tensors" ? null : NEEDS_TENSOR_LIST;
}

/**
 * X-ray's `hard_fault_tracing` value as a reason: "unavailable: access denied." reads "Hard-fault tracing is
 * unavailable (access denied)". X-ray's colon is not kept, because both lines that carry the reason put it after a
 * colon of their own ("Hard faults: ..."), and X-ray's full stop is dropped for the sentence's own. A reason that
 * has brackets itself follows a comma instead, so no bracket stands inside another. A value without a colon is
 * repeated as it is.
 */
function tracingReason(tracing: string): string {
    const said = tracing.trim().replace(/[.:\s]+$/, "");
    const m = /^([^:]+?)\s*:\s*(\S.*)$/.exec(said);
    if (!m) {
        return `Hard-fault tracing is ${said}`;
    }
    const state = m[1]!;
    const why = m[2]!;
    return /[()]/.test(why) ? `Hard-fault tracing is ${state}, ${why}` : `Hard-fault tracing is ${state} (${why})`;
}

export function lowerFirst(text: string): string {
    return text === "" ? text : `${text[0]!.toLowerCase()}${text.slice(1)}`;
}

/** The line under the control for a disabled option: "Hard faults: needs X-ray started with --hard-faults." */
export function colourReasonText(by: Xray3dColourBy, reason: string): string {
    return `${COLOUR_LABEL[by]}: ${lowerFirst(reason)}.`;
}

/** The id of the status line under the control (`role="status"`): the line that says a chosen mode fell back. */
export const COLOUR_STATUS_ID = "x3d-colour-status";

/**
 * The id of the element that says why the disabled option `mode` is disabled, for its `aria-describedby`. It is
 * the option's own line under the control, except while the status line is showing for it: `chosen` is the user's
 * choice and `fallback` the status line's text ("" when it is not showing), and that text gives the reason of the
 * chosen mode already. The option's own line is then left out, so the reason is on the page once.
 */
export function colourReasonId(mode: Xray3dColourBy, chosen: Xray3dColourBy, fallback: string): string {
    return fallback !== "" && mode === chosen ? COLOUR_STATUS_ID : `x3d-colour-reason-${mode}`;
}

/**
 * The mode to show for the user's choice: the choice itself where its data is, else Resident with the line that
 * says so (`fallback`, "" when the choice is shown). The choice is not changed by this: it is shown again as soon
 * as its data is back.
 */
export function resolveColourBy(chosen: Xray3dColourBy, model: Xray3dModel | null, rows: readonly MemoryRow[]): { by: Xray3dColourBy; fallback: string } {
    const reason = colourUnavailable(chosen, model, rows);
    if (reason === null) {
        return { by: chosen, fallback: "" };
    }
    return { by: "resident", fallback: `${COLOUR_LABEL[chosen]} is not available at the replay cursor: ${lowerFirst(reason)}. Showing ${COLOUR_LABEL.resident} until the data returns.` };
}

/** The tone of a row in the scale's mode, as an index into TONES. */
export function rowTone(row: MemoryRow, scale: ColourScale): ToneIndex {
    if (scale.by === "faults") {
        return faultTone(row.faults, scale.faultMax);
    }
    if (scale.by === "recency") {
        return recencyTone(row.lastChangeNs, scale.nowNs);
    }
    return toneIndex(row.ratio) as ToneIndex;
}

/** One entry of a key or legend: the tone whose swatch it stands beside, and what that tone means in the mode. */
export interface ToneEntry {
    tone: ToneIndex;
    text: string;
}

/**
 * The key inside the canvas frame: its accessible name, its heading, the five tones in the order of the mode's
 * values (`KEY_ORDER`: smallest first, so Hard faults and Last change list the ramp's green before its red), and a
 * note ("" for none).
 */
export interface ColourKey {
    label: string;
    title: string;
    entries: ToneEntry[];
    note: string;
}

/**
 * What the row with the model's largest fault total is called: a tensor, or a layer cell where the rows are layer
 * cells (layers mode: no per-tensor table, so the maximum is the largest per-cell total).
 */
function busiestRow(scale: ColourScale): string {
    return scale.perTensor ? "busiest tensor" : "busiest layer cell";
}

export function colourKey(scale: ColourScale): ColourKey {
    const order = KEY_ORDER[scale.by];
    if (scale.by === "faults") {
        return {
            label: `Block colour: hard faults against the model's ${busiestRow(scale)}`,
            title: `Hard faults (max ${scale.faultMax})`,
            // Unknown is not zero: while a row has no total, the tone it shares with zero says so.
            entries: order.map((tone) => ({ tone, text: tone === 0 && scale.faultsUnknown > 0 ? FAULT_KEY_UNKNOWN : FAULT_KEY[tone] })),
            note: scale.faultMax === 0 ? "no hard faults recorded" : "",
        };
    }
    if (scale.by === "recency") {
        return { label: "Block colour: time since the last residency change", title: "Last residency change", entries: order.map((tone) => ({ tone, text: RECENCY_KEY[tone] })), note: "" };
    }
    return { label: "Block colour: resident share", title: "Resident", entries: order.map((tone) => ({ tone, text: TONE_KEY[TONES[tone]!] })), note: "" };
}

export function capital(text: string): string {
    return text === "" ? text : `${text[0]!.toUpperCase()}${text.slice(1)}`;
}

/**
 * The legend's words about the colour: `lead` says what the colour is and by which rule ("" in Resident, where the
 * tones name it themselves); `tones` are the five tones in words, in the key's order, for the legend without WebGL
 * (there is no canvas, so no key in its frame); `note` is an extra line ("" for none).
 */
export function colourLegend(scale: ColourScale, several = false): { lead: string; tones: ToneEntry[]; note: string } {
    const order = KEY_ORDER[scale.by];
    if (scale.by === "faults") {
        return {
            lead: `Colour: hard faults against the model's ${busiestRow(scale)} (max ${scale.faultMax})`,
            tones: order.map((tone) => ({ tone, text: capital(tone === 0 && scale.faultsUnknown > 0 ? FAULT_TEXT_UNKNOWN : FAULT_TEXT[tone]) })),
            note: scale.faultMax === 0 ? "No hard faults recorded" : "",
        };
    }
    if (scale.by === "recency") {
        return {
            lead: `Colour: time since the tensor's resident share last changed by 5 points or more, measured from ${latestSample(several)}`,
            tones: order.map((tone) => ({ tone, text: capital(RECENCY_TEXT[tone]) })),
            note: "",
        };
    }
    return { lead: "", tones: order.map((tone) => ({ tone, text: capital(TONE_TEXT[TONES[tone]!]) })), note: "" };
}

/** The "Last change" cell of a row whose model reports no change times (a layer cell beside a model with a tensor list). */
export const CHANGE_NOT_REPORTED = "not reported";

/** The tooltip of that cell. */
export const CHANGE_NOT_REPORTED_TITLE = "X-ray reports no residency changes for this row: its model has no per-tensor list in view";

/**
 * Whether the "Last change" column has a value for `row`, whose own model is on `scale`. Change times exist per
 * tensor only: a layer cell has none, and a model that cannot be coloured by the last change (its scale is another
 * mode's) has none either. "no change in view" is a value; for these rows nothing is known.
 */
export function changeReported(row: Pick<MemoryRow, "bytes">, scale: ColourScale): boolean {
    return scale.by === "recency" && row.bytes !== null;
}

/** Tooltip for a reported change time, relative to the sample named by the current view. */
export function changeTitleText(row: MemoryRow, tone: ToneIndex, sample = latestSample(false)): string {
    return row.lastChangeNs === null ? "No residency change of this tensor is in view" : `Last residency change, before ${sample}: ${RECENCY_TEXT[tone]}`;
}

/** The value of the table's "Last change" column: "12 s ago" (rounded down, `fmtAge`), or that no change is in view. */
export function changeText(row: Pick<MemoryRow, "lastChangeNs">, scale: ColourScale): string {
    return row.lastChangeNs === null ? RECENCY_TEXT[0] : `${fmtAge(scale.nowNs - row.lastChangeNs)} ago`;
}

/** The tones of Hard faults as they read before a count in the summary, by tone index. */
const SUMMARY_FAULTS: readonly string[] = ["none", "90% or more", "50% to under 90%", "25% to under 50%", "under 25%"];

/**
 * One sentence for the canvas's description in a mode other than Resident: what the colours show and how many rows
 * are in each tone, in the key's order. Rows without a fault total are counted on their own ("no total: 2"), never
 * with the zeros.
 */
function colourSummary(rows: readonly MemoryRow[], scale: ColourScale): string {
    const counts = [0, 0, 0, 0, 0];
    for (const r of rows) {
        counts[rowTone(r, scale)]! += 1;
    }
    if (scale.by === "faults") {
        const unknown = scale.faultsUnknown;
        if (scale.faultMax === 0) {
            return `Colour by hard faults: no hard faults recorded${unknown > 0 ? `; no total: ${unknown}` : ""}.`;
        }
        const parts = KEY_ORDER.faults.flatMap((tone) =>
            tone === 0 ? [`none: ${counts[0]! - unknown}`, ...(unknown > 0 ? [`no total: ${unknown}`] : [])] : [`${SUMMARY_FAULTS[tone]!}: ${counts[tone]!}`],
        );
        return `Colour by hard faults (max ${scale.faultMax}): ${parts.join("; ")}.`;
    }
    return `Colour by last residency change: ${KEY_ORDER.recency.map((tone) => `${RECENCY_TEXT[tone]}${tone === 0 ? "" : " ago"}: ${counts[tone]!}`).join("; ")}.`;
}

/** A line above the scene: what is missing or different at the replay cursor. `strong` is the lead sentence. */
export interface MemoryNotice {
    id: "webgl" | "no-model" | "unmapped" | "table-reset" | "table-waiting" | "table-truncated" | "layers" | "waiting" | "placement-disagreement";
    strong: string;
    text: string;
}

/**
 * The notices for the model shown (null: no model at the cursor). At most one describes the X-ray table:
 * - unmapped;
 * - "table-reset": no complete tensor table is in view: it was reset, or it is partial or still arriving
 *   (`tableState` "interrupted");
 * - "waiting": no residency sample yet, so there is nothing to draw at all;
 * - "table-waiting": the producer may send tables (0.2.0 or newer, or a version that does not read as one) and
 *   none is in view yet ("awaited"), layers are shown meanwhile;
 * - "layers": the producer's version reads as older than 0.2.0 ("unsupported"), layers are all it reports.
 * A complete table needs no table notice. Execution disagreements are reported independently of table state.
 */
export function memoryNotices(model: Xray3dModel | null, webgl: boolean): MemoryNotice[] {
    const items: MemoryNotice[] = [];
    if (!webgl) {
        items.push({
            id: "webgl",
            strong: "WebGL 2 is unavailable in this browser. ",
            text: "The table below is the whole view: it lists every tensor with the numbers the 3D scene would show.",
        });
    }
    if (!model) {
        items.push({ id: "no-model", strong: "No model file is mapped at the replay cursor. ", text: "X-ray is connected; a model appears here once the process maps one." });
    } else if (model.unmapped) {
        items.push({
            id: "unmapped",
            strong: "The model file is no longer mapped. ",
            text: "There are no tensors to show at the replay cursor; they return when the process maps the file again.",
        });
    } else if (model.mode === "tensors") {
        // A complete table is drawn; surface a notice only if it exceeded the tensor/part cap.
        if (model.tensorsTruncated) {
            const { shown, reported } = model.tensorsTruncated;
            const reportedText = reported !== null ? reported.toLocaleString("en-US") : "more";
            items.push({
                id: "table-truncated",
                strong: `Tensor list capped at ${MAX_XRAY3D_TENSORS.toLocaleString("en-US")} tensors. `,
                text: `X-ray reported ${reportedText} tensors; showing the first ${shown.toLocaleString("en-US")} to stay within memory and layout bounds.`,
            });
        }
    } else if (model.tensorsTruncated) {
        const { reported, parts } = model.tensorsTruncated;
        const reportedText = reported !== null ? `${reported.toLocaleString("en-US")} tensors` : "an oversized tensor table";
        const partsText = parts !== undefined ? ` across ${parts.toLocaleString("en-US")} parts (limit ${MAX_XRAY3D_TABLE_PARTS.toLocaleString("en-US")})` : "";
        items.push({
            id: "table-truncated",
            strong: "Tensor list exceeds the 3D Memory display limit. ",
            text: `X-ray reported ${reportedText}${partsText}; per-tensor detail was skipped to protect memory and UI responsiveness.`,
        });
    } else if (model.tableState === "interrupted") {
        items.push({
            id: "table-reset",
            strong: "Waiting for a complete tensor list from X-ray. ",
            text: "The model was re-mapped, events were dropped, or the list is still arriving, so per-tensor blocks are hidden until X-ray sends the full list (every 60 s by default; in a recording, move the cursor forward).",
        });
    } else if (model.mode === "none") {
        items.push({ id: "waiting", strong: "No residency sample for this model at the replay cursor yet. ", text: "Nothing is drawn until X-ray reports one." });
    } else if (model.tableState === "awaited") {
        items.push({
            id: "table-waiting",
            strong: "Waiting for X-ray's tensor list. ",
            text: "Per-layer residency is shown until it arrives (X-ray repeats the list every 60 s by default).",
        });
    } else {
        items.push({
            id: "layers",
            strong: "Per-tensor detail needs Sonder X-ray 0.2.0 or newer. ",
            text: `This session carries per-layer residency only: one slab per layer${model.layerBucket > 1 ? ` cell (${model.layerBucket} layers each)` : ""}.`,
        });
    }
    if (model && !model.unmapped && model.execution) {
        const conflicts = [...model.execution.values()].filter((run) => run.disagreement).sort((a, b) => a.layer - b.layer);
        if (conflicts.length) {
            const text = conflicts.map((run) => {
                const at = placementAt(model, { from: run.layer, to: run.layer });
                return `${runText(run, model.placement)}, load placement: ${loadKindText(at.kind, model.placement)}`;
            }).join("; ");
            const byName = nameOnlyText(!!model.placement?.nameOnly, conflicts.some((run) => run.nameOnly));
            items.push({ id: "placement-disagreement", strong: "Execution differs from load placement. ", text: `${text}${byName}.` });
        }
    }
    return items;
}

/** A scene label projected to the canvas, in CSS pixels from the canvas's top left. */
export interface ProjectedLabel {
    id: string;
    text: string;
    kind: "row" | "cap" | "layer" | "gpu" | "model";
    x: number;
    y: number;
    /** False when the anchor is behind the camera. */
    visible: boolean;
    /** Other anchors the label may use, in order of preference, when it does not fit at `x`, `y` (`LabelAnchor.alt`). */
    alt?: { x: number; y: number; visible: boolean }[];
    /** The text to show instead when `text` does not fit anywhere: a model's name without the note after it. */
    short?: string;
}

/**
 * What the labels on the page are made from: the panel writes them again only when this changes. The text is part
 * of it: in a layout of several models an id names a slot ("model:0", "m0:row:attn"), not a model, so two models
 * of one shape that change places leave every id and every position as it was and only the names differ.
 */
export function labelsStamp(labels: readonly ProjectedLabel[]): string {
    return labels.map((l) => `${l.id}\u0001${Math.round(l.x)},${Math.round(l.y)}\u0001${l.text}`).join("\u0002");
}

/**
 * Estimated width of a label's text in CSS pixels. Row labels are set in the 11 px mono face without padding
 * (about 6.6 px a character in the widest of the stack's fonts); the others in the sans face, estimated wider.
 */
function labelWidth(label: Pick<ProjectedLabel, "kind" | "text">): number {
    return label.kind === "row" ? label.text.length * 6.7 + 2 : label.text.length * 7 + 10;
}

/** Where a label's box sits relative to its anchor: rows end at it, GPU names sit above it, a model's name ends at it and sits above it, the rest hang below it. */
const LABEL_ANCHOR: Record<ProjectedLabel["kind"], { dx: number; dy: number }> = {
    row: { dx: -1, dy: -0.5 },
    cap: { dx: -0.5, dy: 0 },
    layer: { dx: -0.5, dy: 0 },
    gpu: { dx: -0.5, dy: -1 },
    model: { dx: -1, dy: -1 },
};

/**
 * Box of a label, with a width estimated from its length (no text is measured; the estimate only decides what to
 * drop), or the width given (a width measured in the page).
 */
export function labelBox(label: ProjectedLabel, measured?: number): { left: number; top: number; width: number; height: number } {
    const width = measured ?? labelWidth(label);
    const height = 16;
    const a = LABEL_ANCHOR[label.kind];
    return { left: label.x + a.dx * width, top: label.y + a.dy * height, width, height };
}

/**
 * The labels that fit: in the given order (most important first), a label is
 * kept when its anchor is in front of the camera and inside the canvas, its
 * box is inside the canvas and it does not touch a label already kept. A
 * centred label (a cap or a GPU name) whose anchor is in the canvas but whose
 * text would cross the left or right edge is moved in along x instead of
 * dropped. A label that does not fit at its anchor is tried at its other
 * anchors (`alt`) in order before it is dropped. A label that moved is
 * returned as a copy carrying the `x` and `y` it was placed at. A model's
 * name (the views of several models) is moved in along x like a centred
 * label, and down when it would cross the top edge, so the model furthest
 * back keeps its name in a tight canvas. `avoid` are boxes over the canvas
 * that no label may touch (the colour key while several models are shown): a
 * label is kept clear of them as of a label placed before it. A label with a
 * `short` text that fits nowhere is tried again with that text, so a model
 * keeps its name where the note after it has no room. `measure` gives the width of a label as drawn (the History
 * view measures its labels in the page, so a font wider than the estimate never cuts or overlaps one); without it
 * the widths are estimated.
 */
export function cullLabels(
    labels: readonly ProjectedLabel[],
    width: number,
    height: number,
    avoid: readonly ReturnType<typeof labelBox>[] = [],
    measure?: (label: ProjectedLabel) => number,
): ProjectedLabel[] {
    const kept: ProjectedLabel[] = [];
    const boxes: ReturnType<typeof labelBox>[] = [...avoid];
    /** The label at this anchor, when it fits there. */
    const place = (source: ProjectedLabel): boolean => {
        if (!source.visible) {
            return false;
        }
        let label = source;
        let box = labelBox(label, measure?.(label));
        const centred = label.kind === "cap" || label.kind === "gpu" || label.kind === "model";
        if (centred && label.x >= 0 && label.x <= width && box.width <= width) {
            const shift = Math.max(0, -box.left) - Math.max(0, box.left + box.width - width);
            if (shift !== 0) {
                label = { ...label, x: label.x + shift };
                box = labelBox(label, measure?.(label));
            }
        }
        if (label.kind === "model" && box.top < 0 && label.y >= 0 && label.y <= height) {
            label = { ...label, y: label.y - box.top };
            box = labelBox(label);
        }
        if (box.left < 0 || box.top < 0 || box.left + box.width > width || box.top + box.height > height) {
            return false;
        }
        if (boxes.some((b) => box.left < b.left + b.width + 2 && b.left < box.left + box.width + 2 && box.top < b.top + b.height && b.top < box.top + box.height)) {
            return false;
        }
        kept.push(label);
        boxes.push(box);
        return true;
    };
    const placeAnywhere = (source: ProjectedLabel): boolean =>
        place(source) || (source.alt ?? []).some((at) => place({ ...source, x: at.x, y: at.y, visible: at.visible }));
    for (const source of labels) {
        if (source.text === "" || placeAnywhere(source)) {
            continue;
        }
        if (source.short !== undefined && source.short !== "") {
            placeAnywhere({ ...source, text: source.short });
        }
    }
    return kept;
}

// ------------------------------------------------------------------ linked focus (pure)

/** A model file of 3D Memory with the synthetic flag of its X-ray producer (the panel reads it off the model's newest event). */
export interface LinkedSide {
    model: Xray3dModel;
    synthetic: boolean;
}

/** The Sonder Inference model a model file names, as X-ray reports it; null when X-ray names none (`si_model`). */
export function memoryFocusModel(side: LinkedSide): FocusModel | null {
    const m = side.model;
    return m.siModel ? { node: m.node, synthetic: side.synthetic, instance: m.siInstanceId ?? null, modelInstanceId: m.modelInstanceId ?? null, name: m.siModel } : null;
}

/** Which of the loaded models of Sonder Inference a model file links to (`matchFocus`): index -1 and no match without a link. */
export function memoryLink(side: LinkedSide, loaded: readonly FocusModel[]): { index: number; match: FocusMatch } {
    const named = memoryFocusModel(side);
    return named ? matchFocus(named, loaded) : { index: -1, match: null };
}

/** The readout line's state for the model files shown: one in "One model", every model shown in "All models". */
export function memoryLinkState(shown: readonly LinkedSide[], loaded: readonly FocusModel[]): FocusLinkState {
    if (shown.length === 0) {
        return { kind: "hidden" };
    }
    const names: string[] = [];
    let byName = false;
    let ambiguous: FocusLinkState | null = null;
    let unloaded: string | null = null;
    for (const side of shown) {
        const named = memoryFocusModel(side);
        if (!named) {
            continue;
        }
        const link = matchFocus(named, loaded);
        if (link.index >= 0 && link.match !== null) {
            const name = loaded[link.index]!.name;
            if (!names.includes(name)) {
                names.push(name);
            }
            byName = byName || link.match === "name";
        } else if (link.match === "ambiguous") {
            ambiguous ??= { kind: "ambiguous", name: named.name, count: namesakes(named, loaded) };
        } else {
            unloaded ??= named.name;
        }
    }
    if (names.length > 0) {
        return { kind: "linked", names, byName };
    }
    return ambiguous ?? { kind: "none", siModel: unloaded };
}

/** Where a focus is in 3D Memory: the model file it is on (when one is shown), the blocks of its layer and the target the words are made from. */
export interface MemoryFocusPlace {
    target: FocusTarget | null;
    /** The model file shown that the focus is on; null when none of the models shown is linked to the focus's model. */
    model: Xray3dModel | null;
    /** Positions in `layout.blocks` of the blocks in the layer's column; empty unless `target.kind` is "layer". */
    blocks: number[];
}

/**
 * Finds a focus in the view. `listed`: every model file in view (the picker's); `shown`: the ones the view shows
 * (one, or every model of "All models"), a subset of `listed`. `several` says the layout is of several models
 * (`layoutModels`), where a model's blocks are told by its key.
 *
 * The layer is outlined in the model file linked to the focus's model only. A layer that model file does not
 * have, a model file that is unmapped and a model that is not shown at the cursor give no blocks and say why.
 */
export function memoryFocusPlace(
    focus: Focus | null,
    loaded: readonly FocusModel[],
    listed: readonly LinkedSide[],
    shown: readonly Xray3dModel[],
    several: boolean,
    layout: Pick<MemoryLayout, "blocks" | "columns" | "models">,
): MemoryFocusPlace {
    if (focus === null) {
        return { target: null, model: null, blocks: [] };
    }
    const at = matchFocus(focus.model, loaded).index;
    const linked = at < 0 ? [] : listed.filter((side) => memoryLink(side, loaded).index === at).map((side) => side.model);
    const model = shown.find((m) => linked.includes(m) && !m.unmapped) ?? shown.find((m) => linked.includes(m)) ?? null;
    if (model === null) {
        return { target: { kind: linked.length > 0 && linked.every((m) => m.unmapped) ? "unmapped" : "away" }, model: null, blocks: [] };
    }
    if (model.unmapped) {
        return { target: { kind: "unmapped" }, model, blocks: [] };
    }
    if (focus.layer === null) {
        return { target: { kind: "model" }, model, blocks: [] };
    }
    // "Not in this model" only against the layer count X-ray reports for the file.
    if (model.layerCount > 0 && focus.layer >= model.layerCount) {
        return { target: { kind: "no-layer", layers: model.layerCount }, model, blocks: [] };
    }
    const cell = memoryLayerTarget(model, focus.layer);
    const blocks = cell ? linkedBlocks(layout, several ? model.key : null, cell.from) : [];
    if (cell === null || blocks.length === 0) {
        // The file may well have the layer: its tensor list is not in view, or nothing is drawn for the layer.
        return { target: { kind: "no-place" }, model, blocks: [] };
    }
    // Two mapped model files shown can link to the one model: the first is framed, and the chip says so.
    const files = shown.filter((m) => linked.includes(m) && !m.unmapped).length;
    return { target: files > 1 ? { kind: "layer", from: cell.from, to: cell.to, files } : { kind: "layer", from: cell.from, to: cell.to }, model, blocks };
}

/**
 * The focus a pick in 3D Memory sets. A row of a linked model file: the Sonder Inference model it links to, and
 * the row's layer (a tensor inside the blocks, or a layer cell: its first layer); the model as a whole for a
 * tensor outside the blocks, and for `row` null (the user's own pick of a model). A model file that is not
 * linked: null. The panel clears the focus with it for a model chosen in the picker, and leaves the focus as it
 * is for a row picked in such a file.
 */
export function focusOfMemoryPick(side: LinkedSide, row: Pick<MemoryRow, "layer"> | null, loaded: readonly FocusModel[]): Focus | null {
    const link = memoryLink(side, loaded);
    const model = link.index >= 0 && link.match !== null ? loaded[link.index] : undefined;
    if (!model) {
        return null;
    }
    return {
        model: { node: model.node, synthetic: model.synthetic, instance: model.instance, modelInstanceId: model.modelInstanceId, name: model.name },
        layer: row !== null && row.layer >= 0 ? row.layer : null,
        from: "memory",
    };
}

/** Where a focus is in the History view: the model file it is on, the target the words are made from and the column of its layer. */
export interface HistoryFocusPlace {
    target: FocusTarget | null;
    model: Xray3dModel | null;
    /** The layer slot (column) to frame; null unless `target.kind` is "layer". */
    slot: number | null;
}

/**
 * Finds a focus in the History view, which has columns and no blocks: the model file it is on (the same rule as
 * `memoryFocusPlace` with `listed` and `shown`) and, for a layer, its column in `history` (`historyColumn`).
 * `history` is the one model shown; null while it has none (the layer then has no place).
 */
export function memoryFocusColumn(
    focus: Focus | null,
    loaded: readonly FocusModel[],
    listed: readonly LinkedSide[],
    shown: readonly Xray3dModel[],
    history: Pick<ModelHistory, "key" | "layerBucket" | "layerCount" | "slots"> | null,
): HistoryFocusPlace {
    // The model and the targets that need no layout are found by the one rule, with nothing to place blocks in.
    const place = memoryFocusPlace(focus, loaded, listed, shown, false, { blocks: [], columns: [], models: [] });
    if (focus === null || place.model === null || place.target?.kind !== "no-place" || focus.layer === null) {
        return { target: place.target, model: place.model, slot: null };
    }
    // "no-place" here only says there are no blocks: the column decides.
    const column = history !== null && history.key === place.model.key ? historyColumn(history, focus.layer) : null;
    if (column === null) {
        return { target: { kind: "no-place" }, model: place.model, slot: null };
    }
    return { target: { kind: "layer", from: column.from, to: column.to }, model: place.model, slot: column.slot };
}
