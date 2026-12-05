/**
 * Where the History view puts things: one cell per layer slot per row, layers left to right, the newest sample at the
 * front, rows evenly spaced by row number. Pure geometry (no DOM, no three.js), like layout.ts.
 *
 * A cell stands on the ground and is as high as the layer's resident share (twice the share, never lower than
 * `MIN_CELL_HEIGHT`, so a cold layer's cell can still be seen and picked). A slot a sample reports no number for
 * has no cell: nothing is drawn for what is not reported. A cell whose layer took hard faults in that sample (or in
 * one of the samples of a merged row) has a tick above it.
 *
 * The extent is fixed by the slot count alone (room for `HISTORY_ROWS` rows), so the camera frames the surface once
 * per model and view and a growing or scrubbed history never moves it.
 */
import type { Bounds, Box, LabelAnchor, Vec3 } from "./layout";
import { layerLabelStep } from "./layout";
import { HISTORY_ROWS, type FaultMark, type ModelHistory } from "./history";
import { ageLabel, ageOf, FRONT_LABEL, layerName, layerShort } from "./historyWords";
import { toneIndex, type ToneIndex } from "./tones";

/** Distance between two columns, and the width of a cell. */
export const COLUMN_PITCH = 1;
export const CELL_WIDTH = 0.82;
/** Distance between two rows, and the depth of a cell. */
export const ROW_PITCH = 0.16;
export const CELL_DEPTH = 0.13;
/** A cell is this high per unit of resident share, and never lower than the floor. */
export const HEIGHT_SCALE = 2;
export const MIN_CELL_HEIGHT = 0.04;
/** The tick above a cell: its distance from the cell, size and depth. */
export const TICK_GAP = 0.06;
export const TICK_WIDTH = 0.3;
export const TICK_HEIGHT = 0.42;
export const TICK_DEPTH = 0.2;
/** Every this many rows from the front a row has a time label (the panel keeps the ones that fit). */
export const TIME_LABEL_STEP = 8;
/** Where the labels stand: the time labels left of the surface, the layer labels and the front label in front of it. */
export const TIME_LABEL_GAP = 0.5;
export const LAYER_LABEL_DROP = 0.9;
export const FRONT_LABEL_DROP = 2.0;

export interface HistoryCell extends Box {
    /** Position in `ModelHistory.rows` (0 = the oldest) and the layer slot. */
    row: number;
    slot: number;
    tone: ToneIndex;
    mark: FaultMark;
}

export interface HistoryLayout {
    /** Changes whenever what is drawn does. */
    key: string;
    /** `ModelHistory.key`: the camera frames again when it changes. */
    modelKey: string;
    slots: number;
    cells: HistoryCell[];
    /** One tick per cell that has `mark` "faults", in cell order. */
    ticks: Box[];
    labels: LabelAnchor[];
    /** The fixed room of the surface: `HISTORY_ROWS` rows of `slots` columns, newest row at z = 0. */
    extent: Bounds;
}

/** x of a slot's column, the columns centred on 0. */
export function columnX(slots: number, slot: number): number {
    return (slot - (slots - 1) / 2) * COLUMN_PITCH;
}

/** z of a row of `rows`: the newest (the last) at 0, older ones behind it. */
export function rowZ(rows: number, row: number): number {
    return (row - (rows - 1)) * ROW_PITCH;
}

/** The fixed room for `slots` columns. */
export function historyExtent(slots: number): Bounds {
    const half = (Math.max(1, slots) * COLUMN_PITCH) / 2;
    return {
        min: [-half, 0, -(HISTORY_ROWS - 1) * ROW_PITCH - CELL_DEPTH / 2],
        max: [half, HEIGHT_SCALE + TICK_GAP + TICK_HEIGHT, CELL_DEPTH / 2],
    };
}

/** The points the camera keeps in view: the corners of the extent, widened to the labels' places. Fixed by the slot count. */
export function historyFramePoints(layout: Pick<HistoryLayout, "extent">): Vec3[] {
    const { min, max } = layout.extent;
    const points: Vec3[] = [];
    for (const x of [min[0] - TIME_LABEL_GAP, max[0]]) {
        for (const y of [min[1], max[1]]) {
            for (const z of [min[2], max[2] + FRONT_LABEL_DROP]) {
                points.push([x, y, z]);
            }
        }
    }
    return points;
}

function checksum(h: ModelHistory): string {
    let sum = 2166136261;
    const mix = (n: number): void => {
        sum = Math.imul(sum ^ (n | 0), 16777619) >>> 0;
    };
    for (const row of h.rows) {
        mix(row.width);
        row.shares.forEach((s, slot) => {
            mix(s === null ? -1 : Math.round(s * 1000));
            mix(row.marks[slot] === "faults" ? 1 : 0);
        });
    }
    return sum.toString(36);
}

/** The cells, ticks and labels of a history. Fewer rows than `HISTORY_ROWS` stand at the front of the same extent. */
export function layoutHistory(h: ModelHistory): HistoryLayout {
    const rows = h.rows.length;
    const cells: HistoryCell[] = [];
    const ticks: Box[] = [];
    h.rows.forEach((row, r) => {
        const z = rowZ(rows, r);
        row.shares.forEach((share, slot) => {
            if (share === null) {
                return;
            }
            const height = Math.max(MIN_CELL_HEIGHT, share * HEIGHT_SCALE);
            const x = columnX(h.slots, slot);
            const mark = row.marks[slot] ?? "unknown";
            cells.push({ x, y: height / 2, z, sx: CELL_WIDTH, sy: height, sz: CELL_DEPTH, row: r, slot, tone: toneIndex(share) as ToneIndex, mark });
            if (mark === "faults") {
                ticks.push({ x, y: height + TICK_GAP + TICK_HEIGHT / 2, z, sx: TICK_WIDTH, sy: TICK_HEIGHT, sz: TICK_DEPTH });
            }
        });
    });
    const extent = historyExtent(h.slots);
    const labels: LabelAnchor[] = [];
    if (rows > 0) {
        // The front label first: it is the one the panel keeps whatever else does not fit.
        labels.push({ id: "history:front", text: FRONT_LABEL.text, short: FRONT_LABEL.short, kind: "cap", x: 0, y: 0, z: CELL_DEPTH / 2 + FRONT_LABEL_DROP });
        const step = layerLabelStep(h.slots);
        for (let slot = 0; slot < h.slots; slot += step) {
            labels.push({ id: `history:layer:${slot}`, text: layerName(h, slot), short: layerShort(h, slot), kind: "layer", x: columnX(h.slots, slot), y: 0, z: CELL_DEPTH / 2 + LAYER_LABEL_DROP });
        }
        for (let k = TIME_LABEL_STEP; k < rows; k += TIME_LABEL_STEP) {
            const r = rows - 1 - k;
            const label = ageLabel(ageOf(h, h.rows[r]!));
            labels.push({ id: `history:time:${k}`, text: label.text, short: label.short, kind: "row", x: extent.min[0] - TIME_LABEL_GAP, y: 0, z: rowZ(rows, r) });
        }
    }
    return { key: `${h.key}|${h.slots}|${rows}|${h.samples}|${checksum(h)}`, modelKey: h.key, slots: h.slots, cells, ticks, labels, extent };
}
