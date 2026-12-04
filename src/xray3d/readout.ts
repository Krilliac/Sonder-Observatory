/**
 * Everything the 3D Memory panel says in text: the rows of its table, their
 * sort order, the summary of the scene, the hover and selection lines, which
 * model is shown and which scene labels fit. Pure (no DOM, no three.js) and
 * unit-tested. It only words what the read model (model.ts) carries.
 */
import { fmtBytes, residencyTone, xrayMappingSuffix } from "../xray/model";
import { slotLayers } from "./layout";
import type { Xray3dModel } from "./model";
import { fmtPercent, fmtResident, TONE_TEXT, toneIndex, TONES } from "./tones";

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
    /** Event to open for this row; "" when there is none. */
    evidenceId: string;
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
    if (model.mode === "tensors") {
        return model.tensors.map((t, index) => ({
            index,
            id: t.name,
            name: t.name,
            layer: t.layer >= 0 ? t.layer : -1,
            layerText: t.layer >= 0 ? String(t.layer) : "—",
            group: t.group,
            type: t.type,
            bytes: t.bytes,
            ratio: t.ratio,
            faults: t.faultsTotal,
            faultBytes: t.faultBytesTotal,
            faultedNow: t.faultedNow,
            evidenceId: t.evidenceId,
        }));
    }
    if (model.mode === "layers") {
        return model.layers.map((ratio, index) => {
            const { from, to } = slotLayers(model, index);
            const range = to > from ? `${from}-${to}` : String(from);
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
                evidenceId: model.latestEventId,
            };
            if (faults === null && model.faultLayers) {
                row.faultsUnreported = true;
            }
            return row;
        });
    }
    return [];
}

export type SortKey = "file" | "name" | "layer" | "group" | "type" | "bytes" | "ratio" | "faults";

export interface SortState {
    key: SortKey;
    dir: "asc" | "desc";
}

export const FILE_ORDER: SortState = { key: "file", dir: "asc" };

/** Direction of the first click on a column: text ascending, sizes and faults largest first, residency coldest first. */
const FIRST_DIR: Record<SortKey, SortState["dir"]> = {
    file: "asc",
    name: "asc",
    layer: "asc",
    group: "asc",
    type: "asc",
    bytes: "desc",
    ratio: "asc",
    faults: "desc",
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
 * A sorted copy. Ties keep file order in both directions; rows without a value (bytes of a layer cell, hard
 * faults that are not traced) sort last in both, in file order among themselves.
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
    const by: Record<Exclude<SortKey, "file">, (a: MemoryRow, b: MemoryRow) => number> = {
        name: (a, b) => text(a.name, b.name),
        layer: (a, b) => sign * (a.layer - b.layer),
        group: (a, b) => text(a.group, b.group),
        type: (a, b) => text(a.type, b.type),
        bytes: (a, b) => numeric(a.bytes, b.bytes),
        ratio: (a, b) => sign * (a.ratio - b.ratio),
        faults: (a, b) => numeric(a.faults, b.faults),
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
 * tensors spread over the five tones.
 */
export function summaryText(model: Xray3dModel, rows: readonly MemoryRow[], synthetic: boolean, mapping = ""): string {
    const who = `${model.modelFile}${mapping} on ${model.node}${synthetic ? " (synthetic data)" : ""}`;
    if (model.unmapped) {
        return `${who}: unmapped at the replay cursor, so no tensors are drawn.`;
    }
    const resident = residentText(model);
    const share = resident ? `X-ray's last sample: ${resident}.` : "No residency sample at the replay cursor yet.";
    if (rows.length === 0) {
        return `${who}: nothing to draw at the replay cursor. ${share}`;
    }
    const counts = toneCounts(rows);
    const spread = TONES.map((tone, i) => `${counts[i]!} ${SUMMARY_TONE[tone]}`).join(", ");
    if (model.mode === "layers") {
        return `${who}: per-layer residency only, ${plural(rows.length, "layer cell", "layer cells")}. ${share} Resident share by cell: ${spread}. The table below lists every cell.`;
    }
    const layers = model.layerCount > 0 ? ` in ${plural(model.layerCount, "layer", "layers")}` : "";
    const faulted = rows.filter((r) => r.faultedNow).length;
    const faults = faultsTraced(model) ? `${plural(faulted, "tensor", "tensors")} faulted since X-ray's latest sample.` : UNTRACED_SUMMARY;
    return `${who}: ${plural(rows.length, "tensor", "tensors")}${layers}. ${share} Resident share by tensor: ${spread}. ${faults} The table below lists every tensor.`;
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

/**
 * The line beside the table's title: how many rows, " · file order" while the table is in the file's order, and
 * the scroll cue while the tensor table overflows its box sideways (`overflows`). "" for no rows.
 */
export function tableCountText(rows: number, mode: "tensors" | "layers", sorted: boolean, overflows: boolean): string {
    if (rows === 0) {
        return "";
    }
    const count = mode === "layers" ? plural(rows, "layer cell", "layer cells") : plural(rows, "tensor", "tensors");
    return `${count}${sorted ? "" : " · file order"}${overflows && mode === "tensors" ? TABLE_SCROLL_CUE : ""}`;
}

/** The note in the middle of the canvas of an unmapped model with no block drawn. */
export const UNMAPPED_NOTE = "Model file unmapped: no tensors to draw.";

/**
 * The note in the middle of the canvas, "" for none: the 3D context was lost; else, with no block drawn, that the
 * model is unmapped (its GPU columns may still stand beside the note) or that there is nothing at all to draw.
 */
export function canvasNoteText(scene: { contextLost: boolean; blocks: number; gpu: number; unmapped: boolean }): string {
    if (scene.contextLost) {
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

/** The legend entry of the fault pin; the flash is named only while it is shown (not with reduced motion). */
export function faultLegendText(reducedMotion: boolean): string {
    return `Pin above a block: hard page faults since X-ray's latest sample at the cursor${reducedMotion ? "" : "; the block also flashes"}`;
}

/** "12 (768.0 KiB)", "0", "not traced" or "not reported". */
export function faultsText(row: Pick<MemoryRow, "faults" | "faultBytes" | "faultsUnreported">): string {
    if (row.faults === null) {
        return row.faultsUnreported ? NOT_REPORTED : NOT_TRACED;
    }
    return row.faultBytes !== null && row.faultBytes > 0 ? `${row.faults} (${fmtBytes(row.faultBytes)})` : String(row.faults);
}

/** The lines under a row's name in the hover label and the selection readout. */
export function rowFacts(row: MemoryRow): string[] {
    const what: string[] = [];
    if (row.type) {
        what.push(row.type);
    }
    if (row.bytes !== null) {
        what.push(fmtBytes(row.bytes));
    }
    if (row.group) {
        what.push(row.layer >= 0 ? `layer ${row.layer}` : "outside the layers", `group ${row.group}`);
    }
    const lines: string[] = [];
    if (what.length > 0) {
        lines.push(what.join(" · "));
    }
    // The percentage is the tone's own (fmtResident), so the number and the words in the brackets never disagree.
    lines.push(`resident ${fmtResident(row.ratio)} (${TONE_TEXT[residencyTone(row.ratio)]})`);
    lines.push(`hard faults ${faultsText(row)}${row.faultedNow ? ` · ${FAULTING_NOW}` : ""}`);
    return lines;
}

/** A line above the scene: what is missing or different at the replay cursor. `strong` is the lead sentence. */
export interface MemoryNotice {
    id: "webgl" | "no-model" | "unmapped" | "table-reset" | "table-waiting" | "layers" | "waiting";
    strong: string;
    text: string;
}

/**
 * The notices for the model shown (null: no model at the cursor). At most one is about the model:
 * - unmapped;
 * - "table-reset": no complete tensor table is in view: it was reset, or it is partial or still arriving
 *   (`tableState` "interrupted");
 * - "waiting": no residency sample yet, so there is nothing to draw at all;
 * - "table-waiting": the producer may send tables (0.2.0 or newer, or a version that does not read as one) and
 *   none is in view yet ("awaited"), layers are shown meanwhile;
 * - "layers": the producer's version reads as older than 0.2.0 ("unsupported"), layers are all it reports.
 * A model in "tensors" mode has none.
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
        // A complete table is drawn: nothing is missing.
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
    return items;
}

/** A scene label projected to the canvas, in CSS pixels from the canvas's top left. */
export interface ProjectedLabel {
    id: string;
    text: string;
    kind: "row" | "cap" | "layer" | "gpu";
    x: number;
    y: number;
    /** False when the anchor is behind the camera. */
    visible: boolean;
    /** Other anchors the label may use, in order of preference, when it does not fit at `x`, `y` (`LabelAnchor.alt`). */
    alt?: { x: number; y: number; visible: boolean }[];
}

/**
 * Estimated width of a label's text in CSS pixels. Row labels are set in the 11 px mono face without padding
 * (about 6.6 px a character in the widest of the stack's fonts); the others in the sans face, estimated wider.
 */
function labelWidth(label: Pick<ProjectedLabel, "kind" | "text">): number {
    return label.kind === "row" ? label.text.length * 6.7 + 2 : label.text.length * 7 + 10;
}

/** Where a label's box sits relative to its anchor: rows end at it, GPU names sit above it, the rest hang below it. */
const LABEL_ANCHOR: Record<ProjectedLabel["kind"], { dx: number; dy: number }> = {
    row: { dx: -1, dy: -0.5 },
    cap: { dx: -0.5, dy: 0 },
    layer: { dx: -0.5, dy: 0 },
    gpu: { dx: -0.5, dy: -1 },
};

/** Box of a label, with a width estimated from its length (no text is measured; the estimate only decides what to drop). */
export function labelBox(label: ProjectedLabel): { left: number; top: number; width: number; height: number } {
    const width = labelWidth(label);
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
 * returned as a copy carrying the `x` and `y` it was placed at.
 */
export function cullLabels(labels: readonly ProjectedLabel[], width: number, height: number): ProjectedLabel[] {
    const kept: ProjectedLabel[] = [];
    const boxes: ReturnType<typeof labelBox>[] = [];
    /** The label at this anchor, when it fits there. */
    const place = (source: ProjectedLabel): boolean => {
        if (!source.visible) {
            return false;
        }
        let label = source;
        let box = labelBox(label);
        const centred = label.kind === "cap" || label.kind === "gpu";
        if (centred && label.x >= 0 && label.x <= width && box.width <= width) {
            const shift = Math.max(0, -box.left) - Math.max(0, box.left + box.width - width);
            if (shift !== 0) {
                label = { ...label, x: label.x + shift };
                box = labelBox(label);
            }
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
    for (const source of labels) {
        if (source.text === "" || place(source)) {
            continue;
        }
        for (const at of source.alt ?? []) {
            if (place({ ...source, x: at.x, y: at.y, visible: at.visible })) {
                break;
            }
        }
    }
    return kept;
}
