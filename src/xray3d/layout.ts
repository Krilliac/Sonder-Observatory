/**
 * Layout of the 3D Memory scene: where each tensor block sits and how big it
 * is. Pure (no DOM, no three.js) and unit-tested; `scene.ts` only draws what
 * this module returns.
 *
 * World axes (y is up):
 *   x  embeddings cap | layer 0 ... layer N-1 | output cap
 *   y  one row per tensor group that occurs inside the layers; the first row
 *      is the highest
 *   z  the tensors of one layer and group side by side, in file order
 *
 * The two caps hold the tensors outside the layers (`layer` -1): group `embd`
 * in front of the first layer, every other one behind the last. They are
 * columns only and never add a row. A cap tensor whose group has a row sits on
 * that row; the others (`embd`, `output`, any group the layers do not use) are
 * stacked in the cap's cells, back row first, inside the depth the rows
 * already have (`placeTensors`).
 *
 * The rows form a terrace: each row is one step lower than the row before it
 * and starts where that row ends on z, so from the default view (in front and
 * above) the top face of every block is in sight and no block hides another.
 *
 * A block is a tile: its width along x and its thickness are fixed, and its
 * depth along z comes from the tensor's bytes on a compressed scale
 * (`blockDepth`). The tile's top face is therefore the "footprint from bytes".
 */
import type { XrayGpuAdapter } from "../xray/model";
import { XRAY3D_GROUP_ORDER, type Xray3dModel } from "./model";
import { placementAt } from "./placement";

/** Distance between two layer columns (x). */
export const LAYER_PITCH = 1;
/** Block size along x; the rest of the pitch is the gap between layers. */
export const BLOCK_WIDTH = 0.82;
/** Block size along y. */
export const BLOCK_THICKNESS = 0.3;
/** Height difference between two rows (y). */
export const ROW_STEP = 0.55;
/** Gap between two tensors of one cell (z). */
export const TENSOR_GAP = 0.1;
/** Gap between two rows (z). */
export const ROW_GAP = 0.3;
/** Extra distance between a cap and the layers (x). */
export const CAP_GAP = 0.7;

/** Depth of the smallest block: every tensor of DEPTH_FLOOR_BYTES or less. */
export const MIN_DEPTH = 0.35;
export const DEPTH_FLOOR_BYTES = 1024 * 1024;
export const DEPTH_CAP_BYTES = 1024 * 1024 * 1024;
/** Depth of the largest block: every tensor of DEPTH_CAP_BYTES or more. */
export const MAX_DEPTH = MIN_DEPTH * (DEPTH_CAP_BYTES / DEPTH_FLOOR_BYTES) ** 0.25;

/** A cap cell of its row's own group wraps into another cap column once it is deeper than this (and than the layers' deepest cell of that row). */
export const CAP_WRAP_DEPTH = 6;
/** Depth of a per-layer slab ("layers" mode: an X-ray that sends no tensor table). */
export const SLAB_DEPTH = 2.4;

/** GPU columns: footprint, least height, distance from the model and from each other. */
export const GPU_SIZE = 0.9;
export const GPU_MIN_HEIGHT = 2.2;
export const GPU_GAP = 1.5;
export const GPU_PITCH = 1.6;

export type Vec3 = readonly [number, number, number];

/**
 * Direction from the model to the default camera: in front and well above
 * (the top faces carry the colours), a little to the left. The terrace is
 * built for this view: seen along it, no block covers another block's top.
 */
export const VIEW_DIRECTION: Vec3 = [-0.16, 1.05, 1];

/** An axis-aligned box: centre and full size per axis. */
export interface Box {
    x: number;
    y: number;
    z: number;
    sx: number;
    sy: number;
    sz: number;
}

export interface BlockSlot extends Box {
    /** Position in `Xray3dModel.tensors` (tensors mode) or the layer slot (layers mode). */
    index: number;
    /** Index into `MemoryLayout.columns`. */
    column: number;
    /**
     * Index into `MemoryLayout.rows`; 0 in layers mode. For a cap tensor whose group has no row this is the
     * row whose height and band it is stacked in, not its group.
     */
    row: number;
}

export interface ColumnSlot {
    kind: "embd" | "layer" | "output";
    /** Layer number of a layer column (the first layer of the slot in layers mode); null for a cap. */
    layer: number | null;
    /** Short text for the scene: "L12", "embeddings", "output"; "" for the further columns of a wrapped cap. */
    label: string;
    x: number;
}

export interface RowSlot {
    group: string;
    /** Centre of the row's blocks on y. */
    y: number;
    /** Centre of the row's band on z. */
    z: number;
    /** Size of the row's band on z (its deepest cell). */
    depth: number;
}

export interface GpuSlot extends Box {
    luid: string;
    name: string;
    /** Only in a layout of several models (`layoutModels`): the key of the process the column belongs to (`ModelPart.process`). */
    process?: string;
}

export interface Bounds {
    min: Vec3;
    max: Vec3;
}

/** A text label of the scene and the point it is anchored to. */
export interface LabelAnchor {
    id: string;
    text: string;
    /**
     * "row": a tensor group, left of every block, at its row's height. "cap" and "layer": in front of a column. "gpu":
     * above a GPU column. "model" (only in a layout of several models): the name of a model, in the gap behind it,
     * ending above the model's back right corner.
     */
    kind: "row" | "cap" | "layer" | "gpu" | "model";
    x: number;
    y: number;
    z: number;
    /**
     * Row and layer labels: other points the label may be anchored to, in order of preference, when a label placed
     * before it (a cap's, the layer label next to it) is in the way at the first one.
     */
    alt?: Vec3[];
    /** A model's name with a note after it (`ModelPart.note`): the name alone, shown when the text with the note does not fit. */
    short?: string;
}

export type LayoutMode = "tensors" | "layers" | "empty";

/** One model of a layout: which blocks are its own and where they stand. */
export interface ModelSlot {
    /** `Xray3dModel.key`. */
    key: string;
    /** Its blocks are `MemoryLayout.blocks[first]` to `[first + count - 1]`, in the order of its own one-model layout. */
    first: number;
    count: number;
    mode: LayoutMode;
    /** Its row groups, back to front. */
    rows: string[];
    /** Bounds of its blocks where they stand in this layout; null when it has none. */
    bounds: Bounds | null;
}

export interface MemoryLayout {
    /** `layoutKey` of the inputs: a new key means the instances have to be rebuilt. */
    key: string;
    /** Key of the model drawn ("" for none): the camera re-frames when it changes. */
    modelKey: string;
    mode: LayoutMode;
    blocks: BlockSlot[];
    columns: ColumnSlot[];
    rows: RowSlot[];
    gpu: GpuSlot[];
    /** The models drawn, in block order: one for `layoutModel` (none without a model), up to `MAX_MODELS_SHOWN` for `layoutModels`. */
    models: ModelSlot[];
    /** One plate under each model that has blocks: the bounds of its blocks. */
    plates: Bounds[];
    /** Scene labels, most important first (the panel drops the ones that would overlap an earlier one). */
    labels: LabelAnchor[];
    /** Bounds of the blocks alone (null when there are none). */
    blockBounds: Bounds | null;
    /** Bounds of everything drawn; a unit box around the origin when nothing is. */
    bounds: Bounds;
    /**
     * A box the camera keeps in view besides what is drawn, so GPU columns that stand alone are not blown up to
     * fill the picture: the extent the model's blocks had when they were last drawn, or `EMPTY_EXTENT` when that
     * is not known. Null when blocks are drawn, and when nothing is.
     */
    frame: Bounds | null;
}

/**
 * The room a scene without blocks is framed with when the model's own extent is not known: about the extent of
 * the blocks of a 12-layer model with three rows. An unmapped model's GPU columns stand beside it, as they
 * would beside the blocks; with no model at all the columns stand in its middle.
 */
export const EMPTY_EXTENT: Bounds = { min: [-8, -BLOCK_THICKNESS / 2, -3], max: [8, -BLOCK_THICKNESS / 2 + 2 * ROW_STEP + BLOCK_THICKNESS, 3] };

/**
 * Block depth (z) for a tensor size: the fourth root of the bytes, so a
 * tensor 16 times larger is twice as deep. Everything of 1 MiB or less gets
 * the floor (a 4 KiB norm tensor stays visible and clickable) and everything
 * of 1 GiB or more the cap (an embedding does not dwarf the rest).
 */
export function blockDepth(bytes: number): number {
    if (!(bytes > DEPTH_FLOOR_BYTES)) {
        return MIN_DEPTH;
    }
    if (bytes >= DEPTH_CAP_BYTES) {
        return MAX_DEPTH;
    }
    return MIN_DEPTH * (bytes / DEPTH_FLOOR_BYTES) ** 0.25;
}

/** Maximum distinct group rows in a 3D Memory layout; overflow unknown groups fold into "other". */
export const MAX_LAYOUT_GROUPS = 32;

const KNOWN_GROUP_SET: ReadonlySet<string> = new Set(XRAY3D_GROUP_ORDER);

/** Row order: the groups of XRAY3D_GROUP_ORDER first, then every other group in code-unit order (capped at maxGroups, folding overflow into "other"). */
export function orderGroups(groups: Iterable<string>, maxGroups: number = MAX_LAYOUT_GROUPS): string[] {
    const present = new Set(groups);
    const known = XRAY3D_GROUP_ORDER.filter((g) => present.has(g));
    const unknown = [...present].filter((g) => !KNOWN_GROUP_SET.has(g)).sort();
    const limit = Math.max(XRAY3D_GROUP_ORDER.length, Math.floor(maxGroups));
    if (known.length + unknown.length <= limit) {
        return [...known, ...unknown];
    }
    const withOther = present.has("other")
        ? known
        : XRAY3D_GROUP_ORDER.filter((g) => present.has(g) || g === "other");
    const keepUnknown = Math.max(0, limit - withOther.length);
    return [...withOther, ...unknown.slice(0, keepUnknown)];
}

/** Every `step`-th layer gets a label in the scene: the smallest power of two that leaves at most `max` labels. */
export function layerLabelStep(layers: number, max = 12): number {
    let step = 1;
    while (layers / step > max) {
        step *= 2;
    }
    return step;
}

/** Distance between a label's anchor and the block it belongs to. */
const LABEL_GAP = 0.28;
/** Distance between the end of a row label and the leftmost block: wider, so the text stays clear of a cap block's projected box. */
export const ROW_LABEL_GAP = 0.5;
/** How far inside its band's back or front edge a row label's other anchors are (a quarter of the band for a shallow one). */
export const ROW_LABEL_INSET = 0.3;
/**
 * How much further to the front a layer label's other anchors are: a second line of labels below the first on
 * screen. The nearer one is a label's height lower in a wide canvas; the farther one is for a narrow canvas,
 * where the same distance is fewer pixels.
 */
export const LAYER_LABEL_DROPS: readonly number[] = [0.8, 1.2];

function shortName(name: string): string {
    return name.length > 28 ? `${name.slice(0, 27)}…` : name;
}

/**
 * Label anchors, most important first: the two caps (in front of their
 * column), the group of each row, the GPU adapters (above their column), then
 * every `layerLabelStep`-th layer (in front of the layers): the first and the
 * last of those labels, which say where the layers start and end, then the
 * ones between them in order. A layer label has two more places to go
 * (`alt`), both further to the front: a label that would touch one placed
 * before it (in a narrow canvas, or "L10" beside "L11") is drawn on a second
 * line instead of dropped.
 *
 * A row label is anchored at its row's height, left of the leftmost block of
 * the whole layout: left of the front cap column when there is one, so its
 * text (which ends at the anchor) is never drawn over a cap block. The caps
 * come first, so where a cap label and a row label would touch, the cap keeps
 * its label: a cap block is then never read under a row's name. The row label
 * then has two more places to go (`alt`): towards the back of its row's band,
 * beside the cap block the cap label hangs in front of, and towards the front.
 */
function placeLabels(placed: Placed, gpu: readonly GpuSlot[], model: Xray3dModel | null): LabelAnchor[] {
    const { blocks, columns, rows } = placed;
    let left = Infinity;
    const rowUsed = rows.map(() => false);
    const firstCapX = new Map<ColumnSlot["kind"], number>();
    for (let i = 0; i < columns.length; i += 1) {
        const c = columns[i]!;
        if (c.kind !== "layer" && !firstCapX.has(c.kind)) {
            firstCapX.set(c.kind, c.x);
        }
    }
    const capFront = new Map<ColumnSlot["kind"], { x: number; y: number; z: number }>();
    let layerFront: { y: number; z: number } | null = null;
    for (const b of blocks) {
        const column = columns[b.column]!;
        const front = b.z + b.sz / 2;
        left = Math.min(left, b.x - b.sx / 2);
        if (b.row < rowUsed.length) {
            rowUsed[b.row] = true;
        }
        if (column.kind === "layer") {
            if (!layerFront || front > layerFront.z) {
                layerFront = { y: b.y, z: front };
            }
        } else {
            const seen = capFront.get(column.kind);
            if (!seen || front > seen.z) {
                // The label goes under the cap's first column, in front of the cap's foremost block.
                capFront.set(column.kind, { x: firstCapX.get(column.kind)!, y: b.y, z: front });
            }
        }
    }
    const labels: LabelAnchor[] = [];
    for (const [kind, at] of capFront) {
        labels.push({ id: `cap:${kind}`, text: kind === "embd" ? "embeddings" : "output", kind: "cap", x: at.x, y: at.y, z: at.z + LABEL_GAP });
    }
    rows.forEach((r, i) => {
        if (rowUsed[i]) {
            const x = left - ROW_LABEL_GAP;
            // From the middle of the band to near its back edge, then near its front edge.
            const reach = r.depth / 2 - Math.min(r.depth / 4, ROW_LABEL_INSET);
            labels.push({ id: `row:${r.group}`, text: r.group, kind: "row", x, y: r.y, z: r.z, alt: [[x, r.y, r.z - reach], [x, r.y, r.z + reach]] });
        }
    });
    gpu.forEach((g, i) => {
        labels.push({ id: `gpu:${i}`, text: shortName(g.name), kind: "gpu", x: g.x, y: g.y + g.sy / 2 + LABEL_GAP / 2, z: g.z });
    });
    if (layerFront) {
        const layerColumns = columns.filter((c) => c.kind === "layer");
        const step = layerLabelStep(layerColumns.length);
        const { y } = layerFront;
        const z = layerFront.z + LABEL_GAP;
        const labelled = layerColumns.map((_, i) => i).filter((i) => i % step === 0);
        // The two ends first: they keep a place when a narrow canvas has no room for every label.
        for (const i of [...new Set([labelled[0]!, labelled[labelled.length - 1]!]), ...labelled.slice(1, -1)]) {
            const c = layerColumns[i]!;
            let text = c.label;
            if (model?.placement?.nextnLayers && c.layer !== null) {
                const layers = model.mode === "layers" ? slotLayers(model, i) : { from: c.layer, to: c.layer };
                const nextn = placementAt(model, layers).nextn;
                if (nextn !== "none") {
                    const range = layers.from === layers.to ? c.label : `${c.label}–${layers.to}`;
                    text = nextn === "all" ? `${range} NextN` : `${range} (some NextN)`;
                }
            }
            labels.push({ id: `layer:${i}`, text, kind: "layer", x: c.x, y, z, alt: LAYER_LABEL_DROPS.map((drop): Vec3 => [c.x, y, z + drop]) });
        }
    }
    return labels;
}

function hashInt(h: number, v: number): number {
    return Math.imul(h ^ (v | 0), 16777619) >>> 0;
}

function hashText(h: number, text: string): number {
    let out = h;
    for (let i = 0; i < text.length; i += 1) {
        out = Math.imul(out ^ text.charCodeAt(i), 16777619) >>> 0;
    }
    return hashInt(out, 0x1f);
}

/** FNV-1a over what places and sizes each tensor: name, layer, group and bytes. Residency and faults are not part of it. */
export function tableHash(model: Xray3dModel): number {
    let h = 2166136261;
    for (const t of model.tensors) {
        h = hashText(h, t.name);
        h = hashText(h, t.group);
        h = hashInt(h, t.layer);
        // Two 32-bit halves: tensor sizes pass 4 GiB.
        h = hashInt(h, t.bytes % 4294967296);
        h = hashInt(h, Math.floor(t.bytes / 4294967296));
    }
    return h;
}

/**
 * Identity of a layout. It changes when the model, the mode, the tensor count
 * or any tensor's name, layer, group or size changes, and when the GPU
 * adapters change; it does not change when only residency or faults do. A
 * repeated keyframe (a new `table_seq` carrying the same table) keeps the key,
 * so the scene and the table are not rebuilt every keyframe interval.
 */
export function layoutKey(model: Xray3dModel | null, gpu: readonly XrayGpuAdapter[]): string {
    const adapters = gpu.map((g) => g.luid).join(",");
    if (!model) {
        return `none|${adapters}`;
    }
    if (model.unmapped) {
        return `${model.key}|unmapped|${adapters}`;
    }
    // Only the NextN tail changes label text. GPU placement and execution marks update in place.
    const nextn = model.placement?.nextnLayers ? `|nextn:${model.placement.totalLayers},${model.placement.nextnLayers}` : "";
    if (model.mode === "tensors") {
        return `${model.key}|tensors|${model.tensors.length}|${tableHash(model).toString(16)}|${adapters}${nextn}`;
    }
    if (model.mode === "layers") {
        return `${model.key}|layers|${model.layers.length}|${model.layerBucket}|${model.layerCount}|${adapters}${nextn}`;
    }
    return `${model.key}|none|${adapters}`;
}

function boundsOf(boxes: readonly Box[]): Bounds | null {
    if (boxes.length === 0) {
        return null;
    }
    const min: [number, number, number] = [Infinity, Infinity, Infinity];
    const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
    for (const b of boxes) {
        min[0] = Math.min(min[0], b.x - b.sx / 2);
        min[1] = Math.min(min[1], b.y - b.sy / 2);
        min[2] = Math.min(min[2], b.z - b.sz / 2);
        max[0] = Math.max(max[0], b.x + b.sx / 2);
        max[1] = Math.max(max[1], b.y + b.sy / 2);
        max[2] = Math.max(max[2], b.z + b.sz / 2);
    }
    return { min, max };
}

interface Placed {
    blocks: BlockSlot[];
    columns: ColumnSlot[];
    rows: RowSlot[];
}

/** First and last layer of a layer slot ("layers" mode), as the flat Memory panel labels its cells. */
export function slotLayers(model: Pick<Xray3dModel, "layerBucket" | "layerCount">, slot: number): { from: number; to: number } {
    const bucket = Math.max(1, model.layerBucket);
    const from = slot * bucket;
    const to = Math.min(model.layerCount || from + bucket, from + bucket) - 1;
    return { from, to: Math.max(from, to) };
}

/**
 * Places the blocks of a tensor table.
 *
 * Rows: the groups that occur on tensors inside layers (`layer` >= 0), in
 * `orderGroups` order. A table with no layer tensor at all has no layer axis,
 * so there its groups are the rows.
 *
 * Caps (tensors with `layer` -1; group `embd` in front, the rest behind):
 * 1. A cap tensor whose group has a row goes to that row's cell of its cap,
 *    wrapping into a further cap column when the cell would get deeper than
 *    `CAP_WRAP_DEPTH` (or the layers' deepest cell of the row, if deeper).
 * 2. The other cap tensors are stacked in file order into the cap's cells,
 *    back row first: a cell takes tensors while they fit inside the depth its
 *    row already has (from the layers and from 1), then the next row, and
 *    after the last row a further cap column. So they add no row and do not
 *    make a row deeper.
 * 3. A tensor deeper than every row takes a cap column of its own, in the
 *    deepest row (that row then grows to hold it).
 */
function placeTensors(model: Xray3dModel): Placed {
    const tensors = model.tensors;
    const inLayers: string[] = [];
    for (let i = 0; i < tensors.length; i += 1) {
        const t = tensors[i]!;
        if (t.layer >= 0) {
            inLayers.push(t.group);
        }
    }
    const hasLayers = inLayers.length > 0;
    const groups = orderGroups(hasLayers ? inLayers : tensors.map((t) => t.group));
    const rowOf = new Map(groups.map((g, i) => [g, i]));
    const otherRow = rowOf.get("other");
    const rowCount = groups.length;
    const depth = new Float64Array(tensors.length);
    for (let i = 0; i < tensors.length; i += 1) {
        depth[i] = blockDepth(tensors[i]!.bytes);
    }
    const cellDepth = (ids: readonly number[]): number => {
        let sum = 0;
        for (let k = 0; k < ids.length; k += 1) {
            sum += depth[ids[k]!]!;
        }
        return sum + TENSOR_GAP * Math.max(0, ids.length - 1);
    };
    const pushCell = (column: Map<number, number[]>, row: number, index: number): void => {
        const existing = column.get(row);
        if (existing) {
            existing.push(index);
        } else {
            column.set(row, [index]);
        }
    };

    // Layer columns by rank: a layer number nobody reports gets no column, and a wild one cannot stretch the axis.
    // Each column stores only populated (row -> tensor indices) buckets so memory and traversal stay O(T), never O(L * G).
    const layerSet = new Set<number>();
    for (let i = 0; i < tensors.length; i += 1) {
        const layer = tensors[i]!.layer;
        if (layer >= 0) {
            layerSet.add(layer);
        }
    }
    const layerIds = [...layerSet].sort((a, b) => a - b);
    const rankOf = new Map(layerIds.map((l, i) => [l, i]));
    const layerCells: Map<number, number[]>[] = Array.from({ length: layerIds.length }, () => new Map());
    const front = new Map<number, number[]>();
    const back = new Map<number, number[]>();
    // Cap tensors whose group has no row, in file order.
    const frontLoose: number[] = [];
    const backLoose: number[] = [];
    for (let i = 0; i < tensors.length; i += 1) {
        const t = tensors[i]!;
        const directRow = rowOf.get(t.group);
        if (t.layer >= 0) {
            const row = directRow ?? otherRow!;
            pushCell(layerCells[rankOf.get(t.layer)!]!, row, i);
        } else if (directRow !== undefined) {
            pushCell(t.group === "embd" ? front : back, directRow, i);
        } else if (!hasLayers && otherRow !== undefined) {
            pushCell(t.group === "embd" ? front : back, otherRow, i);
        } else {
            (t.group === "embd" ? frontLoose : backLoose).push(i);
        }
    }

    // A cap cell deeper than the row allows continues in another cap column.
    const wrapLimit = new Float64Array(rowCount);
    wrapLimit.fill(CAP_WRAP_DEPTH);
    for (let c = 0; c < layerCells.length; c += 1) {
        for (const [row, ids] of layerCells[c]!) {
            const d = cellDepth(ids);
            if (d > wrapLimit[row]!) {
                wrapLimit[row] = d;
            }
        }
    }
    const wrapCap = (cap: Map<number, number[]>): Map<number, number[]>[] => {
        const cols: Map<number, number[]>[] = [];
        for (const [row, ids] of cap) {
            let column = 0;
            let used = 0;
            const limit = wrapLimit[row]!;
            for (let k = 0; k < ids.length; k += 1) {
                const i = ids[k]!;
                const add = (used > 0 ? TENSOR_GAP : 0) + depth[i]!;
                if (used > 0 && used + add > limit) {
                    column += 1;
                    used = 0;
                }
                while (cols.length <= column) {
                    cols.push(new Map());
                }
                pushCell(cols[column]!, row, i);
                used += used > 0 ? TENSOR_GAP + depth[i]! : depth[i]!;
            }
        }
        return cols;
    };
    const frontColumns = wrapCap(front);
    const backColumns = wrapCap(back);

    // The depth each row has before the loose cap tensors are stacked into it.
    const natural = new Float64Array(rowCount);
    natural.fill(MIN_DEPTH);
    for (const list of [layerCells, frontColumns, backColumns]) {
        for (let c = 0; c < list.length; c += 1) {
            for (const [row, ids] of list[c]!) {
                const d = cellDepth(ids);
                if (d > natural[row]!) {
                    natural[row] = d;
                }
            }
        }
    }
    let deepestRow = 0;
    for (let row = 1; row < rowCount; row += 1) {
        if (natural[row]! > natural[deepestRow]!) {
            deepestRow = row;
        }
    }
    const stackCap = (cols: Map<number, number[]>[], ids: readonly number[]): void => {
        let c = 0;
        let r = 0;
        let colDepths = new Map<number, number>();
        let loadedCol = -1;
        const maxNatural = rowCount > 0 ? natural[deepestRow]! : 0;
        // The cursor (cap column, row) only moves forward, so file order is kept along x, then down the rows, then along z.
        for (let k = 0; k < ids.length; k += 1) {
            const i = ids[k]!;
            const di = depth[i]!;
            if (di > maxNatural + 1e-9) {
                // Deeper than every row: move to the next empty cap column and place alone in the deepest row.
                while (c < cols.length && cols[c]!.size > 0) {
                    c += 1;
                }
                while (cols.length <= c) {
                    cols.push(new Map());
                }
                cols[c]!.set(deepestRow, [i]);
                c += 1;
                r = 0;
                loadedCol = -1;
                continue;
            }
            let placed = false;
            while (!placed) {
                while (cols.length <= c) {
                    cols.push(new Map());
                }
                const column = cols[c]!;
                if (loadedCol !== c) {
                    colDepths = new Map();
                    for (const [row, cell] of column) {
                        colDepths.set(row, cellDepth(cell));
                    }
                    loadedCol = c;
                }
                while (!placed && r < rowCount) {
                    const prev = colDepths.get(r);
                    const need = prev !== undefined ? prev + TENSOR_GAP + di : di;
                    if (need <= natural[r]! + 1e-9) {
                        pushCell(column, r, i);
                        colDepths.set(r, need);
                        placed = true;
                    } else {
                        r += 1;
                    }
                }
                if (!placed) {
                    if (column.size === 0) {
                        // Deeper than every row: alone in this column, in the deepest row.
                        column.set(deepestRow, [i]);
                        placed = true;
                    }
                    c += 1;
                    r = 0;
                    loadedCol = -1;
                }
            }
        }
    };
    stackCap(frontColumns, frontLoose);
    stackCap(backColumns, backLoose);

    const columns: ColumnSlot[] = [];
    const cells: Map<number, number[]>[] = [];
    let x = 0;
    const addColumns = (kind: ColumnSlot["kind"], list: Map<number, number[]>[], label: (i: number) => string, layer: (i: number) => number | null): void => {
        if (list.length === 0) {
            return;
        }
        if (columns.length > 0) {
            x += CAP_GAP;
        }
        list.forEach((column, i) => {
            columns.push({ kind, layer: layer(i), label: label(i), x });
            cells.push(column);
            x += LAYER_PITCH;
        });
    };
    addColumns("embd", frontColumns, (i) => (i === 0 ? "embeddings" : ""), () => null);
    addColumns("layer", layerCells, (i) => `L${layerIds[i]!}`, (i) => layerIds[i]!);
    addColumns("output", backColumns, (i) => (i === 0 ? "output" : ""), () => null);
    const xShift = columns.length > 0 ? (columns[0]!.x + columns[columns.length - 1]!.x) / 2 : 0;
    for (const c of columns) {
        c.x -= xShift;
    }

    // Terrace: row r starts on z where row r-1 ends, one step lower.
    const rowDepth = new Float64Array(rowCount);
    rowDepth.fill(MIN_DEPTH);
    for (let c = 0; c < cells.length; c += 1) {
        for (const [row, ids] of cells[c]!) {
            const d = cellDepth(ids);
            if (d > rowDepth[row]!) {
                rowDepth[row] = d;
            }
        }
    }
    let total = ROW_GAP * Math.max(0, rowCount - 1);
    for (let row = 0; row < rowCount; row += 1) {
        total += rowDepth[row]!;
    }
    const rowStart = new Float64Array(rowCount);
    let z = -total / 2;
    for (let row = 0; row < rowCount; row += 1) {
        rowStart[row] = z;
        z += rowDepth[row]! + ROW_GAP;
    }
    const rows: RowSlot[] = groups.map((group, row) => ({
        group,
        y: (rowCount - 1 - row) * ROW_STEP,
        z: rowStart[row]! + rowDepth[row]! / 2,
        depth: rowDepth[row]!,
    }));

    const blocks: BlockSlot[] = new Array<BlockSlot>(tensors.length);
    for (let c = 0; c < cells.length; c += 1) {
        const colX = columns[c]!.x;
        for (const [row, ids] of cells[c]!) {
            const rowY = rows[row]!.y;
            let at = rowStart[row]!;
            for (let k = 0; k < ids.length; k += 1) {
                const i = ids[k]!;
                const d = depth[i]!;
                blocks[i] = { index: i, column: c, row, x: colX, y: rowY, z: at + d / 2, sx: BLOCK_WIDTH, sy: BLOCK_THICKNESS, sz: d };
                at += d + TENSOR_GAP;
            }
        }
    }
    return { blocks, columns, rows };
}

function placeLayers(model: Xray3dModel): Placed {
    const n = model.layers.length;
    const columns: ColumnSlot[] = [];
    const blocks: BlockSlot[] = [];
    for (let i = 0; i < n; i += 1) {
        const x = (i - (n - 1) / 2) * LAYER_PITCH;
        const first = slotLayers(model, i).from;
        columns.push({ kind: "layer", layer: first, label: `L${first}`, x });
        blocks.push({ index: i, column: i, row: 0, x, y: 0, z: 0, sx: BLOCK_WIDTH, sy: BLOCK_THICKNESS, sz: SLAB_DEPTH });
    }
    return { blocks, columns, rows: [] };
}

/**
 * Lays out one model and the GPU columns beside it. "tensors" mode gives a
 * block per tensor, "layers" mode a slab per layer slot, and an unmapped
 * model, a model without samples or no model gives no blocks (only the GPU
 * columns, when there are adapters).
 *
 * `extent` is used only when no block is drawn: the `blockBounds` this model
 * had when its blocks were last drawn. The GPU columns then stand where they
 * stood beside those blocks and the camera keeps that extent in view
 * (`MemoryLayout.frame`), so unmapping a model does not move or enlarge them.
 * An unmapped model without a known extent is given `EMPTY_EXTENT` in its
 * place.
 */
export function layoutModel(model: Xray3dModel | null, gpu: readonly XrayGpuAdapter[], extent: Bounds | null = null): MemoryLayout {
    let placed: Placed = { blocks: [], columns: [], rows: [] };
    let mode: LayoutMode = "empty";
    if (model && !model.unmapped) {
        if (model.mode === "tensors" && model.tensors.length > 0) {
            placed = placeTensors(model);
            mode = "tensors";
        } else if (model.mode === "layers" && model.layers.length > 0) {
            placed = placeLayers(model);
            mode = "layers";
        }
    }
    const blockBounds = boundsOf(placed.blocks);
    // What the columns stand beside: the blocks, or where the blocks last were.
    const beside = blockBounds ?? (gpu.length > 0 ? (extent ?? (model?.unmapped ? EMPTY_EXTENT : null)) : null);
    const base = beside ? beside.min[1] : -BLOCK_THICKNESS / 2;
    const height = Math.max(GPU_MIN_HEIGHT, beside ? beside.max[1] - beside.min[1] + 1 : 0);
    const startX = beside ? beside.max[0] + GPU_GAP + GPU_SIZE / 2 : -((gpu.length - 1) * GPU_PITCH) / 2;
    const centerZ = beside ? (beside.min[2] + beside.max[2]) / 2 : 0;
    const frame = blockBounds || gpu.length === 0 ? null : (beside ?? EMPTY_EXTENT);
    const gpuSlots: GpuSlot[] = gpu.map((g, i) => ({
        luid: g.luid,
        name: g.name,
        x: startX + i * GPU_PITCH,
        y: base + height / 2,
        z: centerZ,
        sx: GPU_SIZE,
        sy: height,
        sz: GPU_SIZE,
    }));
    const bounds = boundsOf([...placed.blocks, ...gpuSlots]) ?? { min: [-1, -1, -1], max: [1, 1, 1] };
    return {
        key: layoutKey(model, gpu),
        modelKey: model?.key ?? "",
        mode,
        blocks: placed.blocks,
        columns: placed.columns,
        rows: placed.rows,
        gpu: gpuSlots,
        models: model ? [{ key: model.key, first: 0, count: placed.blocks.length, mode, rows: placed.rows.map((r) => r.group), bounds: blockBounds }] : [],
        plates: blockBounds ? [blockBounds] : [],
        labels: placeLabels(placed, gpuSlots, model),
        blockBounds,
        bounds,
        frame,
    };
}

/** The most models `layoutModels` is asked to draw at once ("Show: All models"). */
export const MAX_MODELS_SHOWN = 4;
/** Distance along z between two models drawn one behind another: room for the front labels of the one and the name of the other. */
export const MODEL_GAP = 4.5;
/** What every model after the second adds to the distance between two models. */
export const MODEL_GAP_STEP = 1.5;
/** Distance between a model's back edge and the anchor of its name. */
export const MODEL_LABEL_GAP = 0.5;

/**
 * The distance along z between two models when `drawn` models stand one behind
 * another. A name in the gap is text of a fixed size on screen, and the picture
 * is smaller the more models it has to hold, so the same distance in the scene
 * is fewer pixels: with three and four models the gap is wider, so that a name
 * still stands clear of the front row of the model behind it.
 */
export function modelGap(drawn: number): number {
    return MODEL_GAP + MODEL_GAP_STEP * Math.max(0, drawn - 2);
}
/** A model's name in the scene is cut to this many UTF-16 code units. */
export const MODEL_LABEL_MAX = 48;

/**
 * Scene names, shortened in the middle so mapping and node suffixes survive. Short names stay unchanged;
 * collisions after shortening get a number in the omitted middle, assigned in full-name order.
 * Both cut boundaries keep surrogate pairs intact. At most four names are used by a scene.
 */
export function sceneModelLabels(names: readonly string[]): string[] {
    const labels = new Map(names.filter((name) => name.length <= MODEL_LABEL_MAX).map((name) => [name, name]));
    const used = new Set(labels.values());
    const cut = (name: string, middle: string): string => {
        const keep = MODEL_LABEL_MAX - middle.length;
        const start = name.slice(0, Math.ceil(keep / 2)).replace(/[\uD800-\uDBFF]$/, "");
        const end = name.slice(-Math.floor(keep / 2)).replace(/^[\uDC00-\uDFFF]/, "");
        return `${start}${middle}${end}`;
    };
    for (const name of [...new Set(names)].sort()) {
        if (labels.has(name)) {
            continue;
        }
        let label = cut(name, "…");
        let number = 1;
        while (used.has(label)) {
            label = cut(name, `…${number++}…`);
        }
        used.add(label);
        labels.set(name, label);
    }
    return names.map((name) => labels.get(name)!);
}

/** One model of a layout of several: the model, the name its gap label carries and whose GPU columns it shares. */
export interface ModelPart {
    model: Xray3dModel;
    label: string;
    /**
     * The key of the model's process (`Xray3dProcess.key`): models with the same key share one set of GPU columns.
     * It is the caller's: by node and pid where X-ray reports the pid, else the X-ray instance.
     */
    process: string;
    /** Short words added to the model's name in the scene (" · " between them); absent or "" for none. */
    note?: string;
}

/**
 * Identity of a layout of several models (`layoutModels`): the names, which models share a process and, per model,
 * its own `layoutKey` with the adapters of its process. As for one model, it does not change when only residency
 * or faults do.
 */
export function layoutModelsKey(parts: readonly ModelPart[], gpuByProcess: ReadonlyMap<string, readonly XrayGpuAdapter[]>): string {
    let names = 2166136261;
    for (const p of parts) {
        names = hashText(hashText(names, p.label), `\u0001${p.process}\u0001${p.note ?? ""}\u0001`);
    }
    return `all|${names.toString(16)}|${parts.map((p) => layoutKey(p.model, gpuByProcess.get(p.process) ?? [])).join("||")}`;
}

/** Order of the label kinds in a layout of several models, most important first. */
const KIND_ORDER: readonly LabelAnchor["kind"][] = ["model", "cap", "row", "gpu", "layer"];

/**
 * Lays out several models one behind another along z ("Show: All models"):
 * the first one is the furthest back, as the first row of a model is. Each
 * model keeps the blocks, caps, rows and labels of its own one-model layout
 * (`layoutModel` without adapters), moved along z only, so nothing inside a
 * model differs from the one-model view. Two models are `modelGap` apart, and
 * each has its name (`ModelPart.label`) as a label in the gap behind it, above
 * its back right corner (the text ends there).
 *
 * GPU columns are per process, not per model, because X-ray reports VRAM per
 * process: `gpuByProcess` has the adapters of each process by its key, and the
 * models with one `ModelPart.process` share one set of columns, which stands
 * beside them (right of the widest, in the middle of their span on z) by the
 * rule `layoutModel` uses for one model. Models of another process get their
 * own set. A process none of whose models has blocks gets no column.
 *
 * The labels of a model are those of its one-model layout, with one
 * difference: the layer numbers of a model that has another model in front of
 * it have no second line to move to (see the comment where they are copied).
 *
 * A model without blocks (no sample yet, no complete table and no layers)
 * takes no room: it has a `ModelSlot` with `count` 0 and no label. Block
 * indices run through the models in the order given.
 */
export function layoutModels(parts: readonly ModelPart[], gpuByProcess: ReadonlyMap<string, readonly XrayGpuAdapter[]>): MemoryLayout {
    const subs = parts.map((p) => layoutModel(p.model, []));
    const drawnNames = parts.filter((_, i) => subs[i]!.blockBounds !== null).map((p) => p.label);
    const shortNames = sceneModelLabels(drawnNames);
    const names = new Map(drawnNames.map((name, i) => [name, shortNames[i]!]));
    const depthOf = (b: Bounds): number => b.max[2] - b.min[2];
    const drawn = subs.filter((s) => s.blockBounds !== null);
    const gap = modelGap(drawn.length);
    const total = drawn.reduce((sum, s) => sum + depthOf(s.blockBounds!), 0) + gap * Math.max(0, drawn.length - 1);
    const blocks: BlockSlot[] = [];
    const columns: ColumnSlot[] = [];
    const rows: RowSlot[] = [];
    const models: ModelSlot[] = [];
    const plates: Bounds[] = [];
    const labels: LabelAnchor[] = [];
    let back = -total / 2;
    // The model nearest the viewer: the last one that has blocks.
    const frontmost = subs.map((s) => s.blockBounds !== null).lastIndexOf(true);
    subs.forEach((sub, i) => {
        const part = parts[i]!;
        const bb = sub.blockBounds;
        if (!bb) {
            models.push({ key: part.model.key, first: blocks.length, count: 0, mode: "empty", rows: [], bounds: null });
            return;
        }
        const dz = back - bb.min[2];
        back += depthOf(bb) + gap;
        const first = blocks.length;
        const columnBase = columns.length;
        const rowBase = rows.length;
        for (const b of sub.blocks) {
            blocks.push({ ...b, index: first + b.index, column: columnBase + b.column, row: rowBase + b.row, z: b.z + dz });
        }
        for (const c of sub.columns) {
            columns.push({ ...c });
        }
        for (const r of sub.rows) {
            rows.push({ ...r, z: r.z + dz });
        }
        const bounds: Bounds = { min: [bb.min[0], bb.min[1], bb.min[2] + dz], max: [bb.max[0], bb.max[1], bb.max[2] + dz] };
        models.push({ key: part.model.key, first, count: sub.blocks.length, mode: sub.mode, rows: sub.rows.map((r) => r.group), bounds });
        plates.push(bounds);
        // At the back right corner, where the text ends. From the default view (a little from the left) the back edge
        // of a model rises towards the right on screen, so a name that ends at its highest point is clear of all of it.
        const name = names.get(part.label)!;
        const noted = part.note ? { text: `${name} · ${part.note}`, short: name } : { text: name };
        labels.push({ id: `model:${i}`, ...noted, kind: "model", x: bounds.max[0], y: bounds.max[1], z: bounds.min[2] - MODEL_LABEL_GAP });
        for (const l of sub.labels) {
            const moved: LabelAnchor = { ...l, id: `m${i}:${l.id}`, z: l.z + dz };
            delete moved.alt;
            // A layer number's other anchors are further to the front, which behind another model is where that
            // model's name stands: a number of the model behind would then read as one of the model in front. So
            // only the frontmost model's layer numbers keep them; behind it a number that has no room is left out.
            if (l.alt && (l.kind !== "layer" || i === frontmost)) {
                moved.alt = l.alt.map((p): Vec3 => [p[0], p[1], p[2] + dz]);
            }
            labels.push(moved);
        }
    });

    // One set of columns per process, beside the models of that process.
    const gpu: GpuSlot[] = [];
    const besideOf = new Map<string, Bounds[]>();
    models.forEach((slot, i) => {
        if (slot.bounds) {
            const process = parts[i]!.process;
            besideOf.set(process, [...(besideOf.get(process) ?? []), slot.bounds]);
        }
    });
    for (const [process, list] of besideOf) {
        const adapters = gpuByProcess.get(process) ?? [];
        let minX = Number.POSITIVE_INFINITY;
        let minY = Number.POSITIVE_INFINITY;
        let minZ = Number.POSITIVE_INFINITY;
        let maxX = Number.NEGATIVE_INFINITY;
        let maxY = Number.NEGATIVE_INFINITY;
        let maxZ = Number.NEGATIVE_INFINITY;
        for (const b of list) {
            if (b.min[0] < minX) minX = b.min[0];
            if (b.min[1] < minY) minY = b.min[1];
            if (b.min[2] < minZ) minZ = b.min[2];
            if (b.max[0] > maxX) maxX = b.max[0];
            if (b.max[1] > maxY) maxY = b.max[1];
            if (b.max[2] > maxZ) maxZ = b.max[2];
        }
        const beside: Bounds = {
            min: [minX, minY, minZ],
            max: [maxX, maxY, maxZ],
        };
        const height = Math.max(GPU_MIN_HEIGHT, beside.max[1] - beside.min[1] + 1);
        adapters.forEach((g, k) => {
            const slot: GpuSlot = {
                luid: g.luid,
                name: g.name,
                process,
                x: beside.max[0] + GPU_GAP + GPU_SIZE / 2 + k * GPU_PITCH,
                y: beside.min[1] + height / 2,
                z: (beside.min[2] + beside.max[2]) / 2,
                sx: GPU_SIZE,
                sy: height,
                sz: GPU_SIZE,
            };
            labels.push({ id: `gpu:${gpu.length}`, text: shortName(g.name), kind: "gpu", x: slot.x, y: slot.y + slot.sy / 2 + LABEL_GAP / 2, z: slot.z });
            gpu.push(slot);
        });
    }

    // Every model's name, then every cap, row, adapter and layer number: a name is never lost to another model's layer number.
    const ordered = KIND_ORDER.flatMap((kind) => labels.filter((l) => l.kind === kind));
    const blockBounds = boundsOf(blocks);
    return {
        key: layoutModelsKey(parts, gpuByProcess),
        modelKey: `all:${parts.map((p) => p.model.key).join(",")}`,
        mode: blocks.length === 0 ? "empty" : subs.some((s) => s.mode === "tensors") ? "tensors" : "layers",
        blocks,
        columns,
        rows,
        gpu,
        models,
        plates,
        labels: ordered,
        blockBounds,
        bounds: boundsOf([...blocks, ...gpu]) ?? { min: [-1, -1, -1], max: [1, 1, 1] },
        frame: null,
    };
}

function dot(a: Vec3, b: Vec3): number {
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross(a: Vec3, b: Vec3): [number, number, number] {
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function unit(a: Vec3): [number, number, number] {
    const len = Math.hypot(a[0], a[1], a[2]) || 1;
    return [a[0] / len, a[1] / len, a[2] / len];
}

export interface CameraFit {
    /** Point the camera looks at. */
    target: [number, number, number];
    /** Distance from the target along `direction`. */
    distance: number;
}

/**
 * The points a camera has to keep in view to show a whole layout: the corners
 * of every block and GPU column, every anchor of every label, and the corners
 * of `frame` when the layout has one. Fitting these instead of the bounding
 * box frames the terrace tightly (its bounding box is mostly air above the
 * front rows and below the back ones).
 */
export function framePoints(layout: Pick<MemoryLayout, "blocks" | "gpu" | "labels"> & { frame?: Bounds | null }): Vec3[] {
    const points: Vec3[] = [];
    if (layout.frame) {
        const { min, max } = layout.frame;
        for (const x of [min[0], max[0]]) {
            for (const y of [min[1], max[1]]) {
                for (const z of [min[2], max[2]]) {
                    points.push([x, y, z]);
                }
            }
        }
    }
    for (const b of [...layout.blocks, ...layout.gpu]) {
        for (const dx of [-0.5, 0.5]) {
            for (const dy of [-0.5, 0.5]) {
                for (const dz of [-0.5, 0.5]) {
                    points.push([b.x + dx * b.sx, b.y + dy * b.sy, b.z + dz * b.sz]);
                }
            }
        }
    }
    for (const l of layout.labels) {
        points.push([l.x, l.y, l.z]);
        if (l.alt) {
            points.push(...l.alt);
        }
    }
    return points;
}

/**
 * Frames a set of points for a camera that looks from `direction` (target to
 * camera) with the given vertical field of view and aspect: the smallest
 * distance at which every point is inside the view, with the look-at point
 * moved so the points sit in the middle of the picture (in perspective the
 * near end of a long model is larger, so its centre is not the picture's
 * centre). `margin` (1 = none) leaves that much air around them. `direction`
 * must not be vertical. No points: the origin, at distance 0.
 */
export function fitCamera(points: readonly Vec3[], direction: Vec3, verticalFovDeg: number, aspect: number, margin = 1): CameraFit {
    const min: [number, number, number] = [Infinity, Infinity, Infinity];
    const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
    for (const p of points) {
        for (let axis = 0; axis < 3; axis += 1) {
            min[axis] = Math.min(min[axis]!, p[axis]!);
            max[axis] = Math.max(max[axis]!, p[axis]!);
        }
    }
    if (points.length === 0) {
        return { target: [0, 0, 0], distance: 0 };
    }
    const target: [number, number, number] = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
    const dir = unit(direction);
    const forward: Vec3 = [-dir[0], -dir[1], -dir[2]];
    const right = unit(cross(forward, [0, 1, 0]));
    const up = cross(right, forward);
    const tanV = Math.tan((verticalFovDeg * Math.PI) / 360) / margin;
    const tanH = (Math.tan((verticalFovDeg * Math.PI) / 360) * Math.max(aspect, 1e-6)) / margin;
    // Each point in camera axes relative to the target: along the view direction, to the right, up.
    const n = points.length;
    const along = new Float64Array(n);
    const side = new Float64Array(n);
    const rise = new Float64Array(n);
    let distance = 0;
    for (let pass = 0; pass < 6; pass += 1) {
        distance = 0;
        for (let i = 0; i < n; i += 1) {
            const c = points[i]!;
            const p: Vec3 = [c[0] - target[0], c[1] - target[1], c[2] - target[2]];
            along[i] = dot(p, dir);
            side[i] = dot(p, right);
            rise[i] = dot(p, up);
            distance = Math.max(distance, along[i]! + Math.abs(side[i]!) / tanH, along[i]! + Math.abs(rise[i]!) / tanV);
        }
        // Where the points land in the picture (-1..1 on both axes) from that distance.
        let minX = Infinity;
        let maxX = -Infinity;
        let minY = Infinity;
        let maxY = -Infinity;
        for (let i = 0; i < n; i += 1) {
            const depth = Math.max(1e-9, distance - along[i]!);
            const px = side[i]! / (depth * tanH);
            const py = rise[i]! / (depth * tanV);
            minX = Math.min(minX, px);
            maxX = Math.max(maxX, px);
            minY = Math.min(minY, py);
            maxY = Math.max(maxY, py);
        }
        const offX = (minX + maxX) / 2;
        const offY = (minY + maxY) / 2;
        if (pass === 5 || (Math.abs(offX) < 1e-4 && Math.abs(offY) < 1e-4)) {
            break;
        }
        const shiftX = offX * tanH * distance;
        const shiftY = offY * tanV * distance;
        target[0] += right[0] * shiftX + up[0] * shiftY;
        target[1] += right[1] * shiftX + up[1] * shiftY;
        target[2] += right[2] * shiftX + up[2] * shiftY;
    }
    return { target, distance };
}

/**
 * The box a ray enters first, with the distance to that point, or null when
 * it hits none. `direction` need not be unit length (the distance is then in
 * its units). A ray that starts inside a box hits it at distance 0.
 */
export function pickBox(origin: Vec3, direction: Vec3, boxes: readonly Box[]): { index: number; distance: number } | null {
    let best: { index: number; distance: number } | null = null;
    for (let i = 0; i < boxes.length; i += 1) {
        const b = boxes[i];
        if (!b) {
            continue;
        }
        const center = [b.x, b.y, b.z] as const;
        const half = [b.sx / 2, b.sy / 2, b.sz / 2] as const;
        let near = -Infinity;
        let far = Infinity;
        let miss = false;
        for (let axis = 0; axis < 3 && !miss; axis += 1) {
            const lo = center[axis]! - half[axis]!;
            const hi = center[axis]! + half[axis]!;
            const o = origin[axis]!;
            const d = direction[axis]!;
            if (Math.abs(d) < 1e-12) {
                miss = o < lo || o > hi;
                continue;
            }
            const t1 = (lo - o) / d;
            const t2 = (hi - o) / d;
            near = Math.max(near, Math.min(t1, t2));
            far = Math.min(far, Math.max(t1, t2));
            miss = near > far;
        }
        if (miss || far < 0) {
            continue;
        }
        const distance = Math.max(0, near);
        if (!best || distance < best.distance) {
            best = { index: i, distance };
        }
    }
    return best;
}
