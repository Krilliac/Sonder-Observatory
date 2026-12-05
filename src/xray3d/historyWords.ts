/**
 * Every sentence of the History view of the 3D Memory tab, for the control, the legend, the scene's labels, the
 * summary, the table, the selection line and the hover label. Pure (no DOM), like `shownWords`
 * (src/xray3d/showWords.ts): the panel and the scene write these strings and word nothing themselves.
 *
 * No sentence carries an internal id: layers are told by their number ("L3"), a model by its file, a sample by how
 * long before the newest one it was taken, and a value that is not reported by words ("not reported",
 * "not known"), never by an empty cell, a dash or a zero. tests/xray3d/history-words.test.ts holds every
 * sentence of a grid of states to those rules.
 */
import { fmtAge, fmtResident } from "./tones";
import type { HistoryRow, ModelHistory, Xray3dView3d } from "./history";
import { historySlotLayers, HISTORY_ROWS } from "./history";

// ------------------------------------------------------------------ the control

export const VIEW_LABEL = "View";
export const VIEW_OPTIONS: Record<Xray3dView3d, string> = { map: "Map", history: "History" };
export const VIEW_MODES: readonly Xray3dView3d[] = ["map", "history"];
export const VIEW_REASON_ID = "x3d-view-reason";
export const VIEW_STATUS_ID = "x3d-view-status";
export const VIEW_REASON_ONE_MODEL = "History shows one model at a time: choose One model under Show.";
export const VIEW_REASON_NO_SAMPLES = "History needs X-ray's per-layer samples; none of this model are in view.";
/** The status line while History is chosen and cannot be shown at the cursor. */
export const VIEW_STATUS_AWAY = "History is not available at the replay cursor, so the map is shown.";
/** Under "Colour by" while History is shown. */
export const COLOUR_IN_HISTORY = "In History, height and colour both show the resident share; hard faults are the purple ticks.";
export const COLOUR_IN_HISTORY_ID = "x3d-colour-history";

/** Why History cannot be shown now: null when it can. */
export type ViewDisabled = "all-models" | "no-samples" | null;

export function viewReasonText(why: Exclude<ViewDisabled, null>): string {
    return why === "all-models" ? VIEW_REASON_ONE_MODEL : VIEW_REASON_NO_SAMPLES;
}

// ------------------------------------------------------------------ small pieces

function plural(n: number, one: string, many: string): string {
    return `${n} ${n === 1 ? one : many}`;
}

/** "2", "2 or 4", "2, 4 or 8". */
function listOr(values: readonly number[]): string {
    return values.length <= 1 ? values.join("") : `${values.slice(0, -1).join(", ")} or ${values[values.length - 1]!}`;
}

/** The layer or layers of a slot: "L3", "L8-11". */
export function layerName(h: Pick<ModelHistory, "layerBucket" | "layerCount">, slot: number): string {
    const { from, to } = historySlotLayers(h, slot);
    return to > from ? `L${from}-${to}` : `L${from}`;
}

/** The first layer of a slot alone ("L8"), the short form of `layerName`. */
export function layerShort(h: Pick<ModelHistory, "layerBucket" | "layerCount">, slot: number): string {
    return `L${historySlotLayers(h, slot).from}`;
}

/** The newest row's `newestNs` and a row's: how long before the newest sample the row's newest sample was taken. */
export function ageOf(h: Pick<ModelHistory, "rows">, row: HistoryRow): number {
    const front = h.rows[h.rows.length - 1];
    return front ? Math.max(0, front.newestNs - row.newestNs) : 0;
}

/** "newest" for the front row, else "4 min earlier". */
export function whenText(h: Pick<ModelHistory, "rows">, row: HistoryRow): string {
    return row === h.rows[h.rows.length - 1] ? "newest" : `${fmtAge(ageOf(h, row))} earlier`;
}

// ------------------------------------------------------------------ the scene's labels

export interface HistoryLabelText {
    text: string;
    short: string;
}

export const FRONT_LABEL: HistoryLabelText = { text: "newest sample", short: "newest" };

/** The label of a row `age` (mono_ns) before the newest sample: "4 min earlier", and "−4 min" where that does not fit. */
export function ageLabel(ageNs: number): HistoryLabelText {
    const age = fmtAge(ageNs);
    return { text: `${age} earlier`, short: `−${age}` };
}

// ------------------------------------------------------------------ the legend

export interface HistoryLegendItem {
    /** "swatch": a mark drawn in the scene (`what` is its class); "text": a sentence only. */
    kind: "swatch" | "text";
    what: string;
    text: string;
}

export const UNTRACED_LEGEND = "Hard faults: not traced, so there are no ticks. Start sonder-xray elevated with --hard-faults to mark them.";
export const UNKNOWN_LEGEND = "No tick where a layer's hard faults are not known: the oldest sample, after missing samples, a changed layer bucket or a falling total, and the newest until its faults arrive";

/**
 * The legend of the scene: what each direction, height, colour and mark means. `scene` is false without WebGL (no
 * scene: only what the table and the text say); `focus` is `focusWords(...).legend` ("" for none).
 */
export function historyLegend(h: Pick<ModelHistory, "layerBucket" | "rows" | "traced">, scene: boolean, focus: string): HistoryLegendItem[] {
    const items: HistoryLegendItem[] = [{ kind: "text", what: "colour", text: COLOUR_IN_HISTORY }];
    if (scene) {
        items.push({ kind: "swatch", what: "x3d-sw-axis", text: h.layerBucket > 1 ? `Left to right: one column per layer cell (${h.layerBucket} layers each), in order` : "Left to right: the layers in order" });
        items.push({ kind: "swatch", what: "x3d-sw-rows", text: "Front to back: X-ray's samples, the newest at the front" });
        const widths = [...new Set(h.rows.map((r) => r.width).filter((w) => w > 1))].sort((a, b) => a - b);
        if (widths.length > 0) {
            items.push({ kind: "text", what: "merged", text: `Rows further back average ${listOr(widths)} samples each, to keep at most ${HISTORY_ROWS} rows` });
        }
        items.push({ kind: "swatch", what: "x3d-sw-height", text: "Height and colour: the layer's resident share in that sample" });
    }
    if (h.traced) {
        if (scene) {
            items.push({ kind: "swatch", what: "x3d-sw-fault", text: "Purple tick on a cell: the layer took hard faults in that sample" });
            items.push({ kind: "text", what: "unknown", text: UNKNOWN_LEGEND });
        }
    } else {
        items.push({ kind: "text", what: "untraced", text: UNTRACED_LEGEND });
    }
    if (scene && focus !== "") {
        items.push({ kind: "swatch", what: "x3d-sw-linked", text: focus });
    }
    if (scene) {
        items.push({ kind: "swatch", what: "x3d-sw-selected", text: "Outline: the selected cell" });
    }
    return items;
}

// ------------------------------------------------------------------ summary

/** The line under the scene and the canvas's description. */
export function historySummary(h: Pick<ModelHistory, "rows" | "samples" | "skipped" | "traced" | "faultedSamples">, file: string, mapping: string): string {
    if (h.rows.length === 0) {
        return emptySummary(file);
    }
    const front = h.rows[h.rows.length - 1]!;
    const oldest = h.rows[0]!;
    const parts = [`History of ${file}${mapping}: ${plural(h.rows.length, "row", "rows")} from ${plural(h.samples, "sample", "samples")} over ${fmtAge(front.newestNs - oldest.oldestNs)}.`];
    if (h.traced) {
        parts.push(`${plural(h.faultedSamples, "sample", "samples")} with hard faults in a layer.`);
    }
    if (h.skipped > 0) {
        parts.push(`${plural(h.skipped, "sample", "samples")} carried no per-layer values and ${h.skipped === 1 ? "is" : "are"} left out.`);
    }
    return parts.join(" ");
}

export function emptySummary(file: string): string {
    return `No per-layer samples of ${file} are in view at the replay cursor.`;
}

export function canvasLabel(file: string, mapping: string): string {
    return `3D residency history of ${file}${mapping}`;
}

// ------------------------------------------------------------------ the table

export const TABLE_TITLE = "Samples";
export const TABLE_HEADS = { when: "When", samples: "Samples", mean: "Mean resident", lowest: "Lowest layer", faults: "Hard faults" } as const;
export const TABLE_LABEL = "Samples (text alternative of the 3D scene)";
export const NOT_REPORTED = "not reported";
export const NOT_TRACED = "not traced";
export const NOT_KNOWN_PER_LAYER = "not known per layer";

export function tableCaption(file: string, mapping: string): string {
    return `Samples of ${file}${mapping} at the replay cursor, newest first. Activate a row to open its sample event in the Inspector; Up and Down move between rows.`;
}

export function tableCount(h: Pick<ModelHistory, "rows" | "samples">): string {
    return h.rows.length === 0 ? "" : `${plural(h.rows.length, "row", "rows")} · ${plural(h.samples, "sample", "samples")}`;
}

export function tableEmpty(file: string): string {
    return emptySummary(file);
}

export function samplesText(row: HistoryRow): string {
    return row.width === 1 ? "1" : `${row.width}, averaged`;
}

/** The mean of the shares a row reports, or null when it reports none. */
export function meanShare(row: HistoryRow): number | null {
    const reported = row.shares.filter((s): s is number => s !== null);
    return reported.length === 0 ? null : reported.reduce((a, b) => a + b, 0) / reported.length;
}

export function meanText(row: HistoryRow): string {
    const mean = meanShare(row);
    return mean === null ? NOT_REPORTED : fmtResident(mean);
}

/** The slot with the lowest share the row reports (the first of equals), or null. */
export function lowestSlot(row: HistoryRow): number | null {
    let best: number | null = null;
    row.shares.forEach((share, slot) => {
        if (share !== null && (best === null || share < row.shares[best]!)) {
            best = slot;
        }
    });
    return best;
}

export function lowestText(h: Pick<ModelHistory, "layerBucket" | "layerCount">, row: HistoryRow): string {
    const slot = lowestSlot(row);
    return slot === null ? NOT_REPORTED : `${layerName(h, slot)} ${fmtResident(row.shares[slot]!)}`;
}

/** The layers that took hard faults in a row: "L3, L7", "L3, L7 and 2 more", "none in the layers", "not traced", "not known per layer". */
export function faultsListText(h: Pick<ModelHistory, "layerBucket" | "layerCount" | "traced">, row: HistoryRow): string {
    if (!h.traced) {
        return NOT_TRACED;
    }
    const slots = row.marks.flatMap((m, slot) => (m === "faults" ? [slot] : []));
    if (slots.length > 0) {
        const shown = slots.slice(0, 2).map((slot) => layerName(h, slot));
        const list = slots.length > 2 ? `${shown.join(", ")} and ${slots.length - 2} more` : shown.join(", ");
        // A layer that is not listed may have taken faults in a sample whose count for it is not known.
        return row.marks.some((m) => m === "unknown") ? `${list}, others not known` : list;
    }
    return row.marks.some((m) => m === "unknown") ? NOT_KNOWN_PER_LAYER : "none in the layers";
}

// ------------------------------------------------------------------ selection and hover

export const SELECT_PROMPT = "Select a cell in the scene or a row of the table to open its sample event in the Inspector.";
export const SELECTION_GONE = "The selected sample is no longer in view at the replay cursor.";

/** What a cell says about hard faults, as a fact of the selection and the hover label. */
export function cellFaultsText(mark: HistoryRow["marks"][number], count: number | null, unknown = 0): string {
    if (mark === "untraced") {
        return `hard faults ${NOT_TRACED}`;
    }
    if (count === null || (unknown > 0 && count === 0)) {
        return "hard faults not known";
    }
    // A merged row with a sample whose count is not known: the known ones are a lower bound, never the count.
    return unknown > 0 ? `hard faults at least ${count}` : `hard faults ${count}`;
}

export function cellFacts(row: HistoryRow, slot: number): string[] {
    const share = row.shares[slot];
    const facts = [share === null || share === undefined ? `resident ${NOT_REPORTED}` : `resident ${fmtResident(share)}`];
    facts.push(cellFaultsText(row.marks[slot] ?? "unknown", row.faults[slot] ?? null, row.unknown[slot] ?? 0));
    return facts;
}

/** The selection line of a cell: its name and facts. */
export function selectedCell(h: Pick<ModelHistory, "layerBucket" | "layerCount" | "rows" | "traced">, row: HistoryRow, slot: number): { head: string; facts: string[] } {
    const facts = cellFacts(row, slot);
    if (row.width > 1) {
        facts.push(`average of ${row.width} samples`);
    }
    return { head: `Selected ${layerName(h, slot)}, ${whenText(h, row)}`, facts };
}

/** The selection line of a whole sample (a row of the table): its time and facts. */
export function selectedSample(h: Pick<ModelHistory, "layerBucket" | "layerCount" | "rows" | "traced">, row: HistoryRow): { head: string; facts: string[] } {
    const facts = [`mean resident ${meanText(row)}`, `lowest layer ${lowestText(h, row)}`, `hard faults ${faultsListText(h, row)}`];
    if (row.width > 1) {
        facts.push(`average of ${row.width} samples`);
    }
    return { head: `Selected ${whenText(h, row)}`, facts };
}

/** "All layers: L0 100% · L1 87% …" */
export function allLayersText(h: Pick<ModelHistory, "layerBucket" | "layerCount">, row: HistoryRow): string {
    return `All layers: ${row.shares.map((share, slot) => `${layerName(h, slot)} ${share === null ? NOT_REPORTED : fmtResident(share)}`).join(" · ")}`;
}

/** The hover label: a name line and fact lines. */
export function hoverCell(h: Pick<ModelHistory, "layerBucket" | "layerCount" | "rows" | "traced">, row: HistoryRow, slot: number): { name: string; lines: string[] } {
    return { name: `${layerName(h, slot)} · ${whenText(h, row)}`, lines: cellFacts(row, slot) };
}
