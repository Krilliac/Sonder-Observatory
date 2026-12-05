import { describe, expect, it } from "vitest";
import { PerspectiveCamera, Vector3 } from "three";
import { xrayFixtureEvents } from "../../scripts/xray-fixture-events.mjs";
import {
    BLOCK_THICKNESS,
    BLOCK_WIDTH,
    blockDepth,
    CAP_GAP,
    CAP_WRAP_DEPTH,
    DEPTH_CAP_BYTES,
    DEPTH_FLOOR_BYTES,
    fitCamera,
    EMPTY_EXTENT,
    framePoints,
    GPU_GAP,
    GPU_MIN_HEIGHT,
    GPU_PITCH,
    GPU_SIZE,
    LAYER_LABEL_DROPS,
    LAYER_PITCH,
    layerLabelStep,
    layoutKey,
    layoutModel,
    MAX_DEPTH,
    MIN_DEPTH,
    orderGroups,
    pickBox,
    ROW_GAP,
    ROW_LABEL_GAP,
    ROW_LABEL_INSET,
    ROW_STEP,
    SLAB_DEPTH,
    slotLayers,
    tableHash,
    TENSOR_GAP,
    VIEW_DIRECTION,
    type Box,
    type MemoryLayout,
    type Vec3,
} from "../../src/xray3d/layout";
import { buildXray3dView, XRAY3D_GROUP_ORDER } from "../../src/xray3d/model";
import { adapter, GIB, KIB, layersModel, MIB, overlappingPairs, tensor, tensorModel, transformer } from "./support";

function fixture() {
    const view = buildXray3dView(xrayFixtureEvents());
    expect(view.models).toHaveLength(1);
    const model = view.models[0]!;
    expect(model.mode).toBe("tensors");
    return { model, gpu: view.gpu, layout: layoutModel(model, view.gpu) };
}

const front = (b: Box): number => b.z + b.sz / 2;
const back = (b: Box): number => b.z - b.sz / 2;

describe("blockDepth: bytes on a compressed scale with a floor and a cap", () => {
    it("gives the floor to everything of 1 MiB or less, and to sizes that are not sizes", () => {
        for (const bytes of [0, 1, 4 * KIB, 512 * KIB, DEPTH_FLOOR_BYTES, -5, Number.NaN]) {
            expect(blockDepth(bytes), String(bytes)).toBe(MIN_DEPTH);
        }
    });

    it("gives the cap to everything of 1 GiB or more", () => {
        for (const bytes of [DEPTH_CAP_BYTES, 4 * GIB, 64 * GIB, Number.POSITIVE_INFINITY]) {
            expect(blockDepth(bytes), String(bytes)).toBe(MAX_DEPTH);
        }
        // The largest block is under six times the smallest: a 1 GiB embedding does not dwarf a 4 KiB norm.
        expect(MAX_DEPTH / MIN_DEPTH).toBeCloseTo(1024 ** 0.25, 10);
        expect(MAX_DEPTH / MIN_DEPTH).toBeLessThan(6);
    });

    it("is the fourth root in between: 16 times the bytes is twice the depth", () => {
        expect(blockDepth(16 * MIB)).toBeCloseTo(2 * MIN_DEPTH, 10);
        expect(blockDepth(256 * MIB)).toBeCloseTo(4 * MIN_DEPTH, 10);
        expect(blockDepth(32 * MIB) / blockDepth(2 * MIB)).toBeCloseTo(2, 10);
    });

    it("never gets smaller as the bytes grow, and grows between the floor and the cap", () => {
        let previous = 0;
        for (let bytes = 1; bytes <= 8 * GIB; bytes *= 2) {
            const d = blockDepth(bytes);
            expect(d).toBeGreaterThanOrEqual(previous);
            if (bytes > DEPTH_FLOOR_BYTES && bytes <= DEPTH_CAP_BYTES) {
                expect(d).toBeGreaterThan(previous);
            }
            previous = d;
        }
    });
});

describe("orderGroups and layerLabelStep", () => {
    it("puts the known groups in XRAY3D_GROUP_ORDER and every other group after them in name order", () => {
        expect(orderGroups(["zeta", "norm", "embd", "attn", "other", "ffn", "ssm", "alpha", "output"])).toEqual([
            "attn",
            "ffn",
            "ssm",
            "norm",
            "other",
            "alpha",
            "embd",
            "output",
            "zeta",
        ]);
        expect(orderGroups([...XRAY3D_GROUP_ORDER].reverse())).toEqual([...XRAY3D_GROUP_ORDER]);
    });

    it("lists only the groups present, each once", () => {
        expect(orderGroups(["norm", "attn", "norm", "attn"])).toEqual(["attn", "norm"]);
        expect(orderGroups([])).toEqual([]);
    });

    it("labels every layer up to 12, then every 2nd, 4th, 8th", () => {
        expect([0, 1, 12, 13, 24, 25, 48, 49, 96, 128].map((n) => layerLabelStep(n))).toEqual([1, 1, 1, 2, 2, 4, 4, 8, 8, 16]);
        expect(layerLabelStep(100, 5)).toBe(32);
    });
});

describe("layoutModel: the fixture's tensor table", () => {
    it("places one block per tensor, at the tensor's own index", () => {
        const { model, layout } = fixture();
        expect(layout.mode).toBe("tensors");
        expect(model.tensors).toHaveLength(111);
        expect(layout.blocks).toHaveLength(model.tensors.length);
        layout.blocks.forEach((b, i) => {
            expect(b.index).toBe(i);
            for (const v of [b.x, b.y, b.z, b.sx, b.sy, b.sz]) {
                expect(Number.isFinite(v)).toBe(true);
            }
        });
    });

    it("x: the embeddings cap, then layer 0 to N-1 one pitch apart, then the output cap", () => {
        const { model, layout } = fixture();
        expect(layout.columns.map((c) => c.kind)).toEqual(["embd", ...Array.from({ length: 12 }, () => "layer"), "output"]);
        expect(layout.columns.map((c) => c.label)).toEqual(["embeddings", ...Array.from({ length: 12 }, (_, i) => `L${i}`), "output"]);
        expect(layout.columns.map((c) => c.layer)).toEqual([null, ...Array.from({ length: 12 }, (_, i) => i), null]);
        const xs = layout.columns.map((c) => c.x);
        for (let i = 2; i <= 12; i += 1) {
            expect(xs[i]! - xs[i - 1]!).toBeCloseTo(LAYER_PITCH, 10);
        }
        expect(xs[1]! - xs[0]!).toBeCloseTo(LAYER_PITCH + CAP_GAP, 10);
        expect(xs[13]! - xs[12]!).toBeCloseTo(LAYER_PITCH + CAP_GAP, 10);
        // Centred on x = 0.
        expect(xs[0]! + xs[13]!).toBeCloseTo(0, 10);

        model.tensors.forEach((t, i) => {
            const column = layout.columns[layout.blocks[i]!.column]!;
            expect(layout.blocks[i]!.x).toBe(column.x);
            if (t.layer >= 0) {
                expect(column.kind).toBe("layer");
                expect(column.layer).toBe(t.layer);
            } else {
                // Layer -1: group embd in front of layer 0, every other tensor behind the last layer.
                expect(column.kind, t.name).toBe(t.group === "embd" ? "embd" : "output");
            }
        });
        const outside = model.tensors.filter((t) => t.layer < 0).map((t) => t.name);
        expect(outside).toEqual(["token_embd.weight", "output_norm.weight", "output.weight"]);
    });

    it("y: one row per group that occurs inside the layers, in group order, each one step lower", () => {
        const { model, layout } = fixture();
        // The fixture's table also has the groups embd and output, on tensors outside the layers only: no row for them.
        expect(new Set(model.tensors.map((t) => t.group))).toEqual(new Set(["attn", "ffn", "norm", "embd", "output"]));
        expect(layout.rows.map((r) => r.group)).toEqual(["attn", "ffn", "norm"]);
        layout.rows.forEach((r, i) => {
            expect(r.y).toBeCloseTo((layout.rows.length - 1 - i) * ROW_STEP, 10);
        });
        const rowGroups = new Set(layout.rows.map((r) => r.group));
        model.tensors.forEach((t, i) => {
            const b = layout.blocks[i]!;
            expect(b.row).toBeLessThan(layout.rows.length);
            expect(b.y).toBe(layout.rows[b.row]!.y);
            if (rowGroups.has(t.group)) {
                // In a layer or in a cap: a tensor whose group has a row is on it.
                expect(layout.rows[b.row]!.group, t.name).toBe(t.group);
            } else {
                expect(t.layer, t.name).toBe(-1);
                expect(layout.columns[b.column]!.kind, t.name).not.toBe("layer");
            }
        });
    });

    it("caps: the embeddings and the output tensor are stacked in their cap's back row, the output norm sits on the norm row", () => {
        const { model, layout } = fixture();
        const block = (name: string) => layout.blocks[model.tensors.findIndex((t) => t.name === name)]!;
        const rowOf = (name: string): string => layout.rows[block(name).row]!.group;
        expect([rowOf("token_embd.weight"), rowOf("output_norm.weight"), rowOf("output.weight")]).toEqual(["attn", "norm", "attn"]);
        for (const name of ["token_embd.weight", "output.weight"]) {
            const row = layout.rows[block(name).row]!;
            // At the back edge of the row's band, and inside it: the row did not have to grow.
            expect(back(block(name))).toBeCloseTo(row.z - row.depth / 2, 10);
            expect(front(block(name))).toBeLessThanOrEqual(row.z + row.depth / 2 + 1e-9);
        }
        // The rows are exactly as deep as the layers make them.
        const layerBlocks = layout.blocks.filter((b) => layout.columns[b.column]!.kind === "layer");
        layout.rows.forEach((r, i) => {
            const inRow = layerBlocks.filter((b) => b.row === i);
            expect(r.depth).toBeCloseTo(Math.max(...inRow.map(front)) - Math.min(...inRow.map(back)), 10);
        });
    });

    it("z: the tensors of one layer and group side by side in file order, a gap apart", () => {
        const { model, layout } = fixture();
        const cells = new Map<string, number[]>();
        model.tensors.forEach((t, i) => {
            const key = `${layout.blocks[i]!.column}|${t.group}`;
            cells.set(key, [...(cells.get(key) ?? []), i]);
        });
        let widest = 0;
        for (const ids of cells.values()) {
            widest = Math.max(widest, ids.length);
            const row = layout.rows[layout.blocks[ids[0]!]!.row]!;
            // The first tensor of a cell starts at the back edge of its row's band.
            expect(back(layout.blocks[ids[0]!]!)).toBeCloseTo(row.z - row.depth / 2, 10);
            for (let k = 1; k < ids.length; k += 1) {
                const a = layout.blocks[ids[k - 1]!]!;
                const b = layout.blocks[ids[k]!]!;
                expect(b.x).toBe(a.x);
                expect(b.y).toBe(a.y);
                expect(back(b) - front(a)).toBeCloseTo(TENSOR_GAP, 10);
            }
            expect(front(layout.blocks[ids[ids.length - 1]!]!)).toBeLessThanOrEqual(row.z + row.depth / 2 + 1e-9);
        }
        // The fixture has four attention tensors per layer: the case "side by side" exists for.
        expect(widest).toBe(4);
    });

    it("sizes: fixed width and thickness, depth from the tensor's bytes", () => {
        const { model, layout } = fixture();
        model.tensors.forEach((t, i) => {
            const b = layout.blocks[i]!;
            expect(b.sx).toBe(BLOCK_WIDTH);
            expect(b.sy).toBe(BLOCK_THICKNESS);
            expect(b.sz).toBe(blockDepth(t.bytes));
        });
        expect(BLOCK_WIDTH).toBeLessThan(LAYER_PITCH);
    });

    it("terrace: each row's band starts a gap in front of the row before it, so no block is under another", () => {
        const { layout } = fixture();
        for (let i = 1; i < layout.rows.length; i += 1) {
            const a = layout.rows[i - 1]!;
            const b = layout.rows[i]!;
            expect(b.z - b.depth / 2 - (a.z + a.depth / 2)).toBeCloseTo(ROW_GAP, 10);
        }
        expect(overlappingPairs([...layout.blocks, ...layout.gpu])).toBe(0);
    });

    it("bounds hold every block and GPU column; blockBounds hold the blocks", () => {
        const { layout } = fixture();
        expect(layout.gpu).toHaveLength(1);
        const inside = (b: Box, min: Vec3, max: Vec3): boolean =>
            b.x - b.sx / 2 >= min[0] - 1e-9 &&
            b.x + b.sx / 2 <= max[0] + 1e-9 &&
            b.y - b.sy / 2 >= min[1] - 1e-9 &&
            b.y + b.sy / 2 <= max[1] + 1e-9 &&
            b.z - b.sz / 2 >= min[2] - 1e-9 &&
            b.z + b.sz / 2 <= max[2] + 1e-9;
        const bb = layout.blockBounds!;
        expect(layout.blocks.every((b) => inside(b, bb.min, bb.max))).toBe(true);
        expect([...layout.blocks, ...layout.gpu].every((b) => inside(b, layout.bounds.min, layout.bounds.max))).toBe(true);
        expect(layout.gpu.every((g) => inside(g, bb.min, bb.max))).toBe(false);
    });
});

/** From the default view no block or GPU column is between a block's top face and the camera. */
function hiddenTops(layout: MemoryLayout): number {
    const boxes: Box[] = [...layout.blocks, ...layout.gpu];
    let hidden = 0;
    for (const b of layout.blocks) {
        // Just above the middle of the top face, looking at the camera: the block itself is below the ray.
        const origin: Vec3 = [b.x, b.y + b.sy / 2 + 1e-6, b.z];
        if (pickBox(origin, VIEW_DIRECTION, boxes) !== null) {
            hidden += 1;
        }
    }
    return hidden;
}

describe("layoutModel: readable from 100 to 2000+ tensors", () => {
    const cases: [string, number, number][] = [
        ["about 100 tensors", 11, 9],
        ["about 440 tensors", 48, 9],
        ["about 1000 tensors", 62, 16],
        ["over 2000 tensors", 128, 16],
    ];
    for (const [name, layers, perLayer] of cases) {
        it(`${name}: no two blocks overlap, every top face is in sight, and the width follows the layer count`, () => {
            const model = tensorModel(transformer(layers, perLayer));
            const layout = layoutModel(model, [adapter("a"), adapter("b")]);
            expect(layout.blocks).toHaveLength(layers * perLayer + 3);
            expect(layout.blocks.every((b) => b !== undefined && b.sz >= MIN_DEPTH && b.sz <= MAX_DEPTH)).toBe(true);
            expect(overlappingPairs([...layout.blocks, ...layout.gpu])).toBe(0);
            expect(hiddenTops(layout)).toBe(0);
            const bb = layout.blockBounds!;
            // Two caps and the layers: the model is as wide as its columns, whatever the tensor count per layer.
            expect(bb.max[0] - bb.min[0]).toBeCloseTo((layers + 1) * LAYER_PITCH + 2 * CAP_GAP + BLOCK_WIDTH, 8);
            // No more than 12 layer labels, however many layers.
            expect(layout.labels.filter((l) => l.kind === "layer").length).toBeLessThanOrEqual(12);
        });
    }

    it("the fixture's default view hides no top face either", () => {
        expect(hiddenTops(fixture().layout)).toBe(0);
    });

    it("more layers make the model wider, not deeper or taller", () => {
        const short = layoutModel(tensorModel(transformer(12, 16)), []).blockBounds!;
        const long = layoutModel(tensorModel(transformer(128, 16)), []).blockBounds!;
        expect(long.max[2] - long.min[2]).toBeCloseTo(short.max[2] - short.min[2], 10);
        expect(long.max[1] - long.min[1]).toBeCloseTo(short.max[1] - short.min[1], 10);
        expect(long.max[0] - long.min[0]).toBeGreaterThan(short.max[0] - short.min[0]);
    });
});

describe("layoutModel: unusual tables", () => {
    it("gives layer columns by rank: missing layer numbers leave no hole and a wild one cannot stretch the axis", () => {
        const model = tensorModel([tensor("a", 0, "attn", MIB), tensor("b", 5, "attn", MIB), tensor("c", 1000, "attn", MIB), tensor("d", 5, "ffn", MIB)]);
        const layout = layoutModel(model, []);
        expect(layout.columns.map((c) => c.label)).toEqual(["L0", "L5", "L1000"]);
        expect(layout.columns.map((c) => c.layer)).toEqual([0, 5, 1000]);
        expect(layout.columns.map((c) => c.x)).toEqual([-LAYER_PITCH, 0, LAYER_PITCH]);
        expect(layout.blocks[1]!.x).toBe(layout.blocks[3]!.x);
        expect(layout.blocks[1]!.y).toBeGreaterThan(layout.blocks[3]!.y);
    });

    it("puts unknown groups in rows after the known ones", () => {
        const model = tensorModel([tensor("z", 0, "zeta", MIB), tensor("n", 0, "norm", MIB), tensor("a", 0, "alpha", MIB), tensor("q", 0, "attn", MIB)]);
        const layout = layoutModel(model, []);
        expect(layout.rows.map((r) => r.group)).toEqual(["attn", "norm", "alpha", "zeta"]);
        const ys = ["q", "n", "a", "z"].map((name) => layout.blocks[model.tensors.findIndex((t) => t.name === name)]!.y);
        expect(ys).toEqual([...ys].sort((p, q) => q - p));
        expect(new Set(ys).size).toBe(4);
    });

    it("wraps a deep cap into further cap columns instead of one long strip", () => {
        const embeddings = Array.from({ length: 40 }, (_, i) => tensor(`embd.${i}`, -1, "embd", GIB));
        const model = tensorModel([...embeddings, tensor("blk.0.attn_q.weight", 0, "attn", 8 * MIB), tensor("output.weight", -1, "output", GIB)]);
        const layout = layoutModel(model, []);
        const caps = layout.columns.filter((c) => c.kind === "embd");
        expect(caps.length).toBeGreaterThan(1);
        expect(caps.map((c) => c.label)).toEqual(["embeddings", ...caps.slice(1).map(() => "")]);
        const firstLayer = layout.columns.find((c) => c.kind === "layer")!;
        expect(caps.every((c) => c.x < firstLayer.x)).toBe(true);
        const perColumn = new Map<number, Box[]>();
        embeddings.forEach((_, i) => {
            const b = layout.blocks[i]!;
            perColumn.set(b.column, [...(perColumn.get(b.column) ?? []), b]);
        });
        for (const boxes of perColumn.values()) {
            const depth = Math.max(...boxes.map(front)) - Math.min(...boxes.map(back));
            expect(depth).toBeLessThanOrEqual(CAP_WRAP_DEPTH + 1e-9);
        }
        expect(overlappingPairs(layout.blocks)).toBe(0);
        expect(layout.labels.filter((l) => l.kind === "cap").map((l) => l.text)).toEqual(["embeddings", "output"]);
    });

    it("tensors outside the layers never add a row: they fill their cap's cells, back row first, inside the rows' depth", () => {
        // Rows attn (two 16 MiB tensors deep) and norm (one small tensor deep).
        const layerTensors = [0, 1].flatMap((l) => [tensor(`blk.${l}.q`, l, "attn", 16 * MIB), tensor(`blk.${l}.k`, l, "attn", 16 * MIB), tensor(`blk.${l}.n`, l, "norm", 4 * KIB)]);
        const cap = [
            tensor("out.0", -1, "output", 16 * MIB),
            tensor("out.1", -1, "output", 16 * MIB),
            tensor("out.2", -1, "output", 16 * MIB),
            tensor("out.3", -1, "cls", 4 * KIB),
            tensor("out.4", -1, "cls", 16 * MIB),
            tensor("out.5", -1, "cls", 4 * KIB),
        ];
        const model = tensorModel([tensor("token_embd.weight", -1, "embd", 16 * MIB), tensor("pos_embd.weight", -1, "embd", 4 * KIB), ...layerTensors, tensor("output_norm.weight", -1, "norm", 4 * KIB), ...cap]);
        const layout = layoutModel(model, []);
        expect(layout.rows.map((r) => r.group)).toEqual(["attn", "norm"]);
        expect(layout.rows[0]!.depth).toBeCloseTo(2 * blockDepth(16 * MIB) + TENSOR_GAP, 10);
        expect(layout.rows[1]!.depth).toBeCloseTo(MIN_DEPTH, 10);
        const place = (name: string): [string, number, string] => {
            const b = layout.blocks[model.tensors.findIndex((t) => t.name === name)]!;
            const kind = layout.columns[b.column]!.kind;
            const first = layout.columns.findIndex((c) => c.kind === kind);
            return [kind, b.column - first, layout.rows[b.row]!.group];
        };
        // Embeddings cap: both fit in the attn cell.
        expect(place("token_embd.weight")).toEqual(["embd", 0, "attn"]);
        expect(place("pos_embd.weight")).toEqual(["embd", 0, "attn"]);
        // Output cap, in file order: "out.0" and "out.1" fill the attn cell. "out.2" fits neither there nor in the
        // norm cell (which holds the output norm), so it starts a second cap column, where the small "out.3" fits
        // beside it. "out.4" is too deep for what is left of that cell and for the norm row: a third column.
        expect(place("output_norm.weight")).toEqual(["output", 0, "norm"]);
        expect(place("out.0")).toEqual(["output", 0, "attn"]);
        expect(place("out.1")).toEqual(["output", 0, "attn"]);
        expect(place("out.2")).toEqual(["output", 1, "attn"]);
        expect(place("out.3")).toEqual(["output", 1, "attn"]);
        expect(place("out.4")).toEqual(["output", 2, "attn"]);
        expect(place("out.5")).toEqual(["output", 2, "attn"]);
        expect(layout.columns.filter((c) => c.kind === "output").map((c) => c.label)).toEqual(["output", "", ""]);
        expect(overlappingPairs(layout.blocks)).toBe(0);
        expect(hiddenTops(layout)).toBe(0);
        // Only the rows are labelled as rows; the caps have their own labels.
        expect(layout.labels.filter((l) => l.kind === "row").map((l) => l.id)).toEqual(["row:attn", "row:norm"]);
        expect(layout.labels.filter((l) => l.kind === "cap").map((l) => l.id)).toEqual(["cap:embd", "cap:output"]);
    });

    it("a cap tensor deeper than every row takes a cap column of its own in the deepest row", () => {
        const model = tensorModel([
            tensor("token_embd.weight", -1, "embd", GIB),
            tensor("type_embd.weight", -1, "embd", 4 * KIB),
            tensor("blk.0.n", 0, "norm", 4 * KIB),
            tensor("blk.0.q", 0, "attn", 8 * MIB),
        ]);
        const layout = layoutModel(model, []);
        expect(layout.rows.map((r) => r.group)).toEqual(["attn", "norm"]);
        expect(layout.columns.map((c) => c.kind)).toEqual(["embd", "embd", "layer"]);
        const [big, small] = [layout.blocks[0]!, layout.blocks[1]!];
        expect([big.column, layout.rows[big.row]!.group]).toEqual([0, "attn"]);
        expect([small.column, layout.rows[small.row]!.group]).toEqual([1, "attn"]);
        // The attn row grew to hold it; the norm row did not.
        expect(layout.rows[0]!.depth).toBeCloseTo(MAX_DEPTH, 10);
        expect(layout.rows[1]!.depth).toBeCloseTo(MIN_DEPTH, 10);
        expect(overlappingPairs(layout.blocks)).toBe(0);
        expect(hiddenTops(layout)).toBe(0);
    });

    it("a table with one tensor still gives a block, a column and a row", () => {
        const layout = layoutModel(tensorModel([tensor("only", 0, "attn", 3 * MIB)]), []);
        expect(layout.blocks).toHaveLength(1);
        expect(layout.columns).toHaveLength(1);
        expect(layout.rows).toHaveLength(1);
        expect(layout.blocks[0]).toMatchObject({ x: 0, y: 0, z: 0, sz: blockDepth(3 * MIB) });
    });
});

describe("layoutModel: layers mode, unmapped and empty", () => {
    it("layers mode: one slab per layer slot, all the same size (X-ray's layer samples carry no sizes)", () => {
        const model = layersModel([1, 0.5, 0, 0.2]);
        const layout = layoutModel(model, []);
        expect(layout.mode).toBe("layers");
        expect(layout.blocks).toHaveLength(4);
        expect(layout.rows).toEqual([]);
        expect(layout.columns.map((c) => c.label)).toEqual(["L0", "L1", "L2", "L3"]);
        expect(layout.blocks.map((b) => b.index)).toEqual([0, 1, 2, 3]);
        expect(new Set(layout.blocks.map((b) => b.sz))).toEqual(new Set([SLAB_DEPTH]));
        expect(layout.blocks.map((b) => b.x)).toEqual([-1.5, -0.5, 0.5, 1.5].map((v) => v * LAYER_PITCH));
        expect(overlappingPairs(layout.blocks)).toBe(0);
        // The two ends first, then the ones between them.
        expect(layout.labels.map((l) => l.id)).toEqual(["layer:0", "layer:3", "layer:1", "layer:2"]);
    });

    it("layers mode with bucketed slots: a column is named by the first layer of its slot", () => {
        const model = layersModel([1, 1, 1, 1], { layerBucket: 2, layerCount: 7 });
        expect(layoutModel(model, []).columns.map((c) => c.label)).toEqual(["L0", "L2", "L4", "L6"]);
        expect(slotLayers(model, 0)).toEqual({ from: 0, to: 1 });
        // The last slot holds one layer: 7 layers do not fill four slots of two.
        expect(slotLayers(model, 3)).toEqual({ from: 6, to: 6 });
        expect(slotLayers({ layerBucket: 0, layerCount: 0 }, 2)).toEqual({ from: 2, to: 2 });
    });

    it("an unmapped model gives no blocks, whatever it carried before", () => {
        const layout = layoutModel(layersModel([1, 1, 1], { unmapped: true }), [adapter("a")]);
        expect(layout.mode).toBe("empty");
        expect(layout.blocks).toEqual([]);
        expect(layout.blockBounds).toBeNull();
        // The GPU column stays: it is the process's VRAM, not the file's pages.
        expect(layout.gpu).toHaveLength(1);
        expect(layout.labels.map((l) => l.id)).toEqual(["gpu:0"]);
        // Where its blocks were is not known: the camera is given the fixed room, so the column is not fitted to the
        // whole picture, and the column stands beside that room as it would beside the blocks.
        expect(layout.frame).toEqual(EMPTY_EXTENT);
        expect(layout.gpu[0]!.x).toBeCloseTo(EMPTY_EXTENT.max[0] + GPU_GAP + GPU_SIZE / 2, 9);
        expect(layout.gpu[0]!.y - layout.gpu[0]!.sy / 2).toBeCloseTo(EMPTY_EXTENT.min[1], 9);
        expect(layout.gpu[0]!.z).toBe(0);
        // The room is as high as three rows of blocks, so the column is as high as beside a three-row model.
        const threeRows = layoutModel(tensorModel(transformer(12, 9)), [adapter("a")]);
        expect(threeRows.rows).toHaveLength(3);
        expect(layout.gpu[0]!.sy).toBeCloseTo(threeRows.gpu[0]!.sy, 9);
        // No model at all: the columns stand in the middle of the room.
        const none = layoutModel(null, [adapter("a")]);
        expect([none.gpu[0]!.x, none.frame]).toEqual([0, EMPTY_EXTENT]);
    });

    it("an unmapped model framed by the extent its blocks last had: the GPU column stands where it stood, at nearly the same size", () => {
        const model = tensorModel(transformer(12, 9));
        const gpu = [adapter("a")];
        const mapped = layoutModel(model, gpu);
        expect(mapped.frame).toBeNull();
        const gone = layoutModel({ ...model, unmapped: true }, gpu, mapped.blockBounds);
        expect([gone.mode, gone.blocks.length]).toEqual(["empty", 0]);
        expect(gone.gpu).toEqual(mapped.gpu);
        expect(gone.frame).toEqual(mapped.blockBounds);
        const corners = framePoints(gone);
        expect(corners).toContainEqual(mapped.blockBounds!.min);
        expect(corners).toContainEqual(mapped.blockBounds!.max);
        expect(corners).toHaveLength(8 + 8 + gone.labels.length);

        // The camera distance says how large the column is drawn. Scene values: 32 degrees, a 3:2 canvas, margin 1.2.
        const distance = (layout: Parameters<typeof framePoints>[0]): number => fitCamera(framePoints(layout), VIEW_DIRECTION, 32, 1.5, 1.2).distance;
        const ratio = distance(mapped) / distance(gone);
        expect(ratio).toBeGreaterThan(0.75);
        expect(ratio).toBeLessThan(1.25);
        // Without the extent the fixed room is used: still far from fitting the column alone to the picture.
        const alone = layoutModel({ ...model, unmapped: true }, gpu);
        expect(alone.frame).toEqual(EMPTY_EXTENT);
        const columnOnly = distance({ blocks: [], gpu: alone.gpu, labels: alone.labels });
        expect(distance(alone)).toBeGreaterThan(2 * columnOnly);
        expect(distance(mapped) / distance(alone)).toBeLessThan(1.5);
        expect(distance(mapped) / distance(alone)).toBeGreaterThan(0.6);
        // The extent is for a scene without blocks only, and frames nothing when nothing is drawn.
        expect(layoutModel(model, gpu, EMPTY_EXTENT)).toEqual(mapped);
        expect(layoutModel({ ...model, unmapped: true }, [], mapped.blockBounds).frame).toBeNull();
    });

    it("no model, a model without samples and an empty table give an empty layout with usable bounds", () => {
        for (const model of [null, tensorModel([], { mode: "none" }), tensorModel([]), layersModel([])]) {
            const layout = layoutModel(model, []);
            expect(layout.mode).toBe("empty");
            expect(layout.blocks).toEqual([]);
            expect(layout.labels).toEqual([]);
            expect(layout.bounds).toEqual({ min: [-1, -1, -1], max: [1, 1, 1] });
            expect(layout.frame).toBeNull();
        }
        expect(layoutModel(null, []).modelKey).toBe("");
    });
});

describe("layoutModel: GPU columns", () => {
    it("stand right of the model, one per adapter, on the model's base", () => {
        const model = tensorModel(transformer(12, 9));
        const layout = layoutModel(model, [adapter("a", "Card A"), adapter("b", "Card B")]);
        const bb = layout.blockBounds!;
        expect(layout.gpu.map((g) => g.luid)).toEqual(["a", "b"]);
        expect(layout.gpu.map((g) => g.name)).toEqual(["Card A", "Card B"]);
        expect(layout.gpu[0]!.x - GPU_SIZE / 2).toBeCloseTo(bb.max[0] + GPU_GAP, 10);
        expect(layout.gpu[1]!.x - layout.gpu[0]!.x).toBeCloseTo(GPU_PITCH, 10);
        for (const g of layout.gpu) {
            expect(g.y - g.sy / 2).toBeCloseTo(bb.min[1], 10);
            expect(g.sy).toBeGreaterThanOrEqual(GPU_MIN_HEIGHT);
            expect(g.sy).toBeGreaterThanOrEqual(bb.max[1] - bb.min[1]);
            expect(g.sx).toBe(GPU_SIZE);
            expect(g.sz).toBe(GPU_SIZE);
        }
        expect(GPU_PITCH).toBeGreaterThan(GPU_SIZE);
    });

    it("without a model the columns are centred", () => {
        const layout = layoutModel(null, [adapter("a"), adapter("b"), adapter("c")]);
        expect(layout.gpu.map((g) => g.x)).toEqual([-GPU_PITCH, 0, GPU_PITCH]);
        expect(overlappingPairs(layout.gpu)).toBe(0);
    });

    it("a long adapter name is shortened in the scene label only", () => {
        const name = "A Very Long Graphics Adapter Name With A Model Number 9000";
        const layout = layoutModel(null, [adapter("a", name)]);
        expect(layout.gpu[0]!.name).toBe(name);
        const label = layout.labels.find((l) => l.id === "gpu:0")!;
        expect(label.text).toHaveLength(28);
        expect(label.text.endsWith("…")).toBe(true);
        expect(name.startsWith(label.text.slice(0, -1))).toBe(true);
        expect(label.y).toBeGreaterThan(layout.gpu[0]!.y + layout.gpu[0]!.sy / 2);
    });
});

describe("layoutModel: scene labels", () => {
    it("names the reported NextN tail on tensor layers and on wholly or partly covered layer buckets", () => {
        const placement = {
            totalLayers: 6, nextnLayers: 3, gpuLayers: 4, firstGpuLayer: 2, outputOnGpu: false,
            gpuLayersRequested: 4, tensorOverrides: false, offloadSource: "observed" as const, splitMode: null, adapterId: null,
        };
        const tensors = tensorModel(transformer(6, 1), { placement });
        const buckets = layersModel([1, 1, 1], { layerCount: 6, layerBucket: 2, placement });
        const labels = (model: typeof tensors): string[] => layoutModel(model, []).labels.filter((l) => l.kind === "layer").map((l) => l.text);
        expect(labels(tensors)).toEqual(["L0", "L5 NextN", "L1", "L2", "L3 NextN", "L4 NextN"]);
        expect(labels(buckets)).toEqual(["L0", "L4–5 NextN", "L2–3 (some NextN)"]);
        for (const model of [tensors, buckets]) {
            const key = layoutKey(model, []);
            expect(layoutKey({ ...model, placement: { ...placement, gpuLayers: 2, firstGpuLayer: 4 } }, [])).toBe(key);
            expect(layoutKey({ ...model, placement: { ...placement, nextnLayers: 2 } }, [])).not.toBe(key);
            expect(layoutKey({ ...model, placement: null }, [])).not.toBe(key);
        }
    });

    it("the fixture: both caps, the group rows, the GPU, then the layers (the first and the last before the rest), most important first", () => {
        const { layout } = fixture();
        // The caps come before the rows: where the two would touch, the cap keeps its label.
        expect(layout.labels.map((l) => l.id)).toEqual([
            "cap:embd",
            "cap:output",
            "row:attn",
            "row:ffn",
            "row:norm",
            "gpu:0",
            // Where the layers start and end, then the ones between them in order.
            "layer:0",
            "layer:11",
            ...Array.from({ length: 10 }, (_, i) => `layer:${i + 1}`),
        ]);
        expect(layout.labels.filter((l) => l.kind === "layer").map((l) => [l.id, l.text])).toEqual([0, 11, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((i) => [`layer:${i}`, `L${i}`]));
        expect(layout.labels.filter((l) => l.kind === "cap").map((l) => l.text)).toEqual(["embeddings", "output"]);
    });

    it("a row label sits at the row's height, left of every block: clear of the embeddings cap", () => {
        const { model, layout } = fixture();
        const embd = layout.blocks[model.tensors.findIndex((t) => t.name === "token_embd.weight")]!;
        const firstLayerX = layout.columns.find((c) => c.kind === "layer")!.x;
        // The embeddings cap is left of the first layer; a label that ended at the first layer block would lie over it.
        expect(embd.x + embd.sx / 2).toBeLessThan(firstLayerX - BLOCK_WIDTH / 2);
        const leftmost = Math.min(...layout.blocks.map((b) => b.x - b.sx / 2));
        expect(leftmost).toBe(embd.x - embd.sx / 2);
        for (const group of ["attn", "ffn", "norm"]) {
            const label = layout.labels.find((l) => l.id === `row:${group}`)!;
            const row = layout.rows.find((r) => r.group === group)!;
            expect(label.text).toBe(group);
            expect(label.y).toBe(row.y);
            expect(label.z).toBe(row.z);
            // The text ends at the anchor, so everything of it is left of the leftmost block, with a gap.
            expect(label.x).toBeCloseTo(leftmost - ROW_LABEL_GAP, 10);
            expect(label.x).toBeLessThan(embd.x - embd.sx / 2);
        }
        // The caps are named by their own labels, never as rows.
        expect(layout.labels.some((l) => l.id === "row:embd" || l.id === "row:output")).toBe(false);
    });

    it("a row label has two more anchors: near the back and near the front of its band, at the same x and height", () => {
        const { layout } = fixture();
        for (const row of layout.rows) {
            const label = layout.labels.find((l) => l.id === `row:${row.group}`)!;
            expect(label.alt).toHaveLength(2);
            const [backward, forward] = label.alt!;
            const inset = Math.min(row.depth / 4, ROW_LABEL_INSET);
            expect(backward).toEqual([label.x, row.y, expect.closeTo(row.z - row.depth / 2 + inset, 10)]);
            expect(forward).toEqual([label.x, row.y, expect.closeTo(row.z + row.depth / 2 - inset, 10)]);
            // Both are inside the band, on either side of its middle.
            expect(backward![2]).toBeLessThan(row.z);
            expect(forward![2]).toBeGreaterThan(row.z);
        }
        // Cap and GPU labels have one place only.
        expect(layout.labels.filter((l) => l.kind === "cap" || l.kind === "gpu").some((l) => l.alt !== undefined)).toBe(false);
    });

    it("a layer label has two more anchors: further to the front of its own column, at the same x and height", () => {
        expect(LAYER_LABEL_DROPS).toHaveLength(2);
        expect(LAYER_LABEL_DROPS[0]!).toBeGreaterThan(0);
        expect(LAYER_LABEL_DROPS[1]!).toBeGreaterThan(LAYER_LABEL_DROPS[0]!);
        for (const layout of [fixture().layout, layoutModel(layersModel([1, 0.5, 0, 1]), []), layoutModel(tensorModel(transformer(48, 9)), [])]) {
            const layers = layout.labels.filter((l) => l.kind === "layer");
            expect(layers.length).toBeGreaterThan(2);
            for (const l of layers) {
                expect(l.alt, l.id).toEqual(LAYER_LABEL_DROPS.map((drop) => [l.x, l.y, expect.closeTo(l.z + drop, 10)]));
            }
        }
    });

    it("the first and the last layer label come before the ones between them, each layer once", () => {
        const ids = (layers: number): string[] =>
            layoutModel(layersModel(Array.from({ length: layers }, () => 1)), [])
                .labels.filter((l) => l.kind === "layer")
                .map((l) => l.id);
        expect(ids(1)).toEqual(["layer:0"]);
        expect(ids(2)).toEqual(["layer:0", "layer:1"]);
        expect(ids(3)).toEqual(["layer:0", "layer:2", "layer:1"]);
        expect(ids(12)).toEqual(["layer:0", "layer:11", ...Array.from({ length: 10 }, (_, i) => `layer:${i + 1}`)]);
        // With a stride the last label is the last labelled layer, not the last layer.
        expect(ids(24)).toEqual(["layer:0", "layer:22", ...Array.from({ length: 10 }, (_, i) => `layer:${(i + 1) * 2}`)]);
    });

    it("row labels stay left of a front cap that wrapped into several columns", () => {
        // Six embedding tensors of 1 GiB: deeper than one cap cell, so the front cap has more than one column.
        const model = tensorModel([...Array.from({ length: 6 }, (_, i) => tensor(`embd.${i}`, -1, "embd", GIB)), ...transformer(3, 9).slice(1)]);
        const layout = layoutModel(model, []);
        expect(layout.columns.filter((c) => c.kind === "embd").length).toBeGreaterThan(1);
        const leftmost = Math.min(...layout.blocks.map((b) => b.x - b.sx / 2));
        const rows = layout.labels.filter((l) => l.kind === "row");
        expect(rows.map((l) => l.id)).toEqual(["row:attn", "row:ffn", "row:norm"]);
        for (const l of rows) expect(l.x).toBeCloseTo(leftmost - ROW_LABEL_GAP, 10);
    });

    it("layers mode has no rows and so no row labels", () => {
        expect(layoutModel(layersModel([1, 0.5, 0]), []).labels.some((l) => l.kind === "row")).toBe(false);
    });

    it("cap and layer labels sit in front of their column's foremost block", () => {
        const { model, layout } = fixture();
        const embd = layout.blocks[model.tensors.findIndex((t) => t.name === "token_embd.weight")]!;
        const cap = layout.labels.find((l) => l.id === "cap:embd")!;
        expect(cap.x).toBe(embd.x);
        expect(cap.y).toBe(embd.y);
        expect(cap.z).toBeGreaterThan(front(embd));
        expect(cap.z).toBeLessThan(front(embd) + 0.5);

        const layerBlocks = layout.blocks.filter((b) => layout.columns[b.column]!.kind === "layer");
        const foremost = Math.max(...layerBlocks.map(front));
        const layerColumns = layout.columns.filter((c) => c.kind === "layer");
        layout.labels
            .filter((l) => l.kind === "layer")
            .forEach((l) => {
                expect(l.x, l.id).toBe(layerColumns[Number(l.id.slice("layer:".length))]!.x);
                expect(l.z).toBeGreaterThan(foremost);
                expect(l.z).toBeLessThan(foremost + 0.5);
            });
    });

    it("48 layers: every fourth layer is labelled", () => {
        const layout = layoutModel(tensorModel(transformer(48, 9)), []);
        const texts = layout.labels.filter((l) => l.kind === "layer").map((l) => l.text);
        expect(texts).toEqual(["L0", "L44", ...Array.from({ length: 10 }, (_, i) => `L${(i + 1) * 4}`)]);
    });

    it("a table with no layer tensors has no layer axis: its groups are the rows, labelled at the caps", () => {
        const model = tensorModel([tensor("token_embd.weight", -1, "embd", 64 * MIB), tensor("output.weight", -1, "output", 64 * MIB)]);
        const layout = layoutModel(model, []);
        expect(layout.rows.map((r) => r.group)).toEqual(["embd", "output"]);
        expect(layout.columns.map((c) => c.kind)).toEqual(["embd", "output"]);
        expect(layout.labels.map((l) => l.id)).toEqual(["cap:embd", "cap:output", "row:embd", "row:output"]);
    });
});

describe("layoutKey: a new key means the instances are rebuilt", () => {
    const base = (): ReturnType<typeof tensorModel> => tensorModel(transformer(4, 9));

    it("stays the same when only residency, faults, evidence or the keyframe number change", () => {
        const a = base();
        const b = tensorModel(
            transformer(4, 9).map((t, i) => ({ ...t, ratio: (i % 5) / 4, faultsTotal: i, faultBytesTotal: i * 4096, faultedNow: i % 7 === 0, evidenceId: `other:${i}` })),
            { tableSeq: 9, lastSampleNs: 99, latestEventId: "ev:newer", hardFaultTracing: "on", faultLayers: [1, 2, 3, 4] },
        );
        expect(layoutKey(b, [adapter("a")])).toBe(layoutKey(a, [adapter("a")]));
        expect(tableHash(b)).toBe(tableHash(a));
        // Same adapters with other numbers: still the same columns.
        expect(layoutKey(a, [adapter("a", "renamed", { processDedicated: 1 })])).toBe(layoutKey(a, [adapter("a")]));
    });

    it("changes with any tensor's name, layer, group or bytes, with the count, the model and the adapters", () => {
        const a = base();
        const key = layoutKey(a, [adapter("a")]);
        const edit = (change: (t: ReturnType<typeof tensor>) => ReturnType<typeof tensor>): string =>
            layoutKey(tensorModel(transformer(4, 9).map((t, i) => (i === 7 ? change(t) : t))), [adapter("a")]);
        const keys = [
            edit((t) => ({ ...t, name: `${t.name}x` })),
            edit((t) => ({ ...t, layer: t.layer + 1 })),
            edit((t) => ({ ...t, group: "other" })),
            edit((t) => ({ ...t, bytes: t.bytes + 1 })),
            layoutKey(tensorModel(transformer(4, 9).slice(0, -1)), [adapter("a")]),
            layoutKey(tensorModel(transformer(4, 9), { key: "xr-2|m.gguf" }), [adapter("a")]),
            layoutKey(a, []),
            layoutKey(a, [adapter("b")]),
            layoutKey(a, [adapter("a"), adapter("b")]),
            layoutKey(tensorModel(transformer(4, 9), { unmapped: true }), [adapter("a")]),
            layoutKey(null, [adapter("a")]),
        ];
        for (const k of keys) {
            expect(k).not.toBe(key);
        }
        expect(new Set(keys).size).toBe(keys.length);
    });

    it("tells apart sizes that differ only above 4 GiB", () => {
        const small = tensorModel([tensor("t", 0, "attn", 5)]);
        const large = tensorModel([tensor("t", 0, "attn", 4 * GIB + 5)]);
        expect(tableHash(large)).not.toBe(tableHash(small));
    });

    it("does not confuse where one name ends and the next field begins", () => {
        const a = tensorModel([tensor("ab", 0, "c", MIB)]);
        const b = tensorModel([tensor("a", 0, "bc", MIB)]);
        expect(tableHash(a)).not.toBe(tableHash(b));
    });

    it("layers mode: follows the slot count and bucket, not the ratios", () => {
        const key = layoutKey(layersModel([1, 0.5, 0]), []);
        expect(layoutKey(layersModel([0, 0, 0.25]), [])).toBe(key);
        expect(layoutKey(layersModel([1, 0.5, 0, 1]), [])).not.toBe(key);
        expect(layoutKey(layersModel([1, 0.5, 0], { layerBucket: 2 }), [])).not.toBe(key);
        expect(layoutKey(tensorModel(transformer(1, 1)), [])).not.toBe(key);
    });

    it("is the key the layout carries", () => {
        const model = base();
        const gpu = [adapter("a")];
        const layout = layoutModel(model, gpu);
        expect(layout.key).toBe(layoutKey(model, gpu));
        expect(layout.modelKey).toBe(model.key);
    });
});

/** Where three.js draws the points for a camera placed as `fitCamera` says: normalised device x and y, -1..1. */
function projected(points: readonly Vec3[], direction: Vec3, fov: number, aspect: number, fit: { target: readonly number[]; distance: number }): { x: number; y: number }[] {
    const camera = new PerspectiveCamera(fov, aspect, 0.01, 10000);
    const target = new Vector3(fit.target[0], fit.target[1], fit.target[2]);
    camera.position.set(direction[0], direction[1], direction[2]).normalize().multiplyScalar(fit.distance).add(target);
    camera.lookAt(target);
    camera.updateMatrixWorld();
    return points.map((p) => {
        const v = new Vector3(p[0], p[1], p[2]).project(camera);
        return { x: v.x, y: v.y };
    });
}

describe("fitCamera and framePoints", () => {
    it("framePoints: the eight corners of every block and GPU column and every label anchor", () => {
        const { layout } = fixture();
        const points = framePoints(layout);
        // Every anchor of every label: a row label and a layer label have their own and two more they may move to.
        const anchors = layout.labels.reduce((sum, l) => sum + 1 + (l.alt?.length ?? 0), 0);
        expect(anchors).toBe(layout.labels.length + 2 * layout.rows.length + 2 * layout.labels.filter((l) => l.kind === "layer").length);
        expect(points).toHaveLength(8 * (layout.blocks.length + layout.gpu.length) + anchors);
        for (const l of layout.labels) for (const p of l.alt ?? []) expect(points).toContainEqual(p);
        const b = layout.blocks[0]!;
        expect(points.slice(0, 8)).toContainEqual([b.x - b.sx / 2, b.y + b.sy / 2, b.z + b.sz / 2]);
        // In label order, each label's own anchor and then its others.
        const last = layout.labels[layout.labels.length - 1]!;
        expect(points.slice(-3)).toEqual([[last.x, last.y, last.z], ...last.alt!]);
    });

    for (const aspect of [0.6, 1, 1.52, 2.6]) {
        for (const [name, build] of [
            ["the fixture", () => fixture().layout],
            ["2000+ tensors", () => layoutModel(tensorModel(transformer(128, 16)), [adapter("a")])],
            ["layers mode", () => layoutModel(layersModel(Array.from({ length: 32 }, () => 1)), [])],
        ] as const) {
            it(`${name} at aspect ${aspect}: everything is in the picture, as large as the margin allows, and centred`, () => {
                const points = framePoints(build());
                const margin = 1.2;
                const fit = fitCamera(points, VIEW_DIRECTION, 32, aspect, margin);
                expect(fit.distance).toBeGreaterThan(0);
                const at = projected(points, VIEW_DIRECTION, 32, aspect, fit);
                const xs = at.map((p) => p.x);
                const ys = at.map((p) => p.y);
                const reach = Math.max(...xs.map(Math.abs), ...ys.map(Math.abs));
                // Inside the view with the margin left free, and not smaller than it has to be.
                expect(reach).toBeLessThanOrEqual(1 / margin + 1e-6);
                expect(reach).toBeGreaterThan(1 / margin - 0.01);
                // The middle of the picture is the middle of what is drawn, on both axes.
                expect((Math.min(...xs) + Math.max(...xs)) / 2).toBeCloseTo(0, 2);
                expect((Math.min(...ys) + Math.max(...ys)) / 2).toBeCloseTo(0, 2);
            });
        }
    }

    it("no margin: the outermost point touches the edge of the view", () => {
        const points = framePoints(fixture().layout);
        const fit = fitCamera(points, VIEW_DIRECTION, 32, 1.5);
        const at = projected(points, VIEW_DIRECTION, 32, 1.5, fit);
        const reach = Math.max(...at.map((p) => Math.max(Math.abs(p.x), Math.abs(p.y))));
        expect(reach).toBeLessThanOrEqual(1 + 1e-6);
        expect(reach).toBeGreaterThan(0.99);
    });

    it("a wider canvas brings a wide model closer", () => {
        const points = framePoints(layoutModel(tensorModel(transformer(48, 9)), []));
        const narrow = fitCamera(points, VIEW_DIRECTION, 32, 0.8, 1.2).distance;
        const wide = fitCamera(points, VIEW_DIRECTION, 32, 2, 1.2).distance;
        expect(wide).toBeLessThan(narrow);
    });

    it("no points: the origin at distance 0; one point: that point", () => {
        expect(fitCamera([], VIEW_DIRECTION, 32, 1.5)).toEqual({ target: [0, 0, 0], distance: 0 });
        const one = fitCamera([[3, 4, 5]], VIEW_DIRECTION, 32, 1.5);
        expect(one.target).toEqual([3, 4, 5]);
        expect(one.distance).toBe(0);
    });
});

describe("pickBox: the box a ray enters first", () => {
    const near: Box = { x: 0, y: 0, z: 2, sx: 1, sy: 1, sz: 1 };
    const far: Box = { x: 0, y: 0, z: -3, sx: 4, sy: 4, sz: 1 };

    it("returns the nearest box on the ray and the distance to its face", () => {
        expect(pickBox([0, 0, 10], [0, 0, -1], [far, near])).toEqual({ index: 1, distance: 7.5 });
        expect(pickBox([0, 0, 10], [0, 0, -1], [near, far])).toEqual({ index: 0, distance: 7.5 });
        // Past the small box's side the ray reaches the large one behind it.
        expect(pickBox([1.5, 0, 10], [0, 0, -1], [near, far])).toEqual({ index: 1, distance: 12.5 });
    });

    it("misses: beside every box, pointing away, or nothing to hit", () => {
        expect(pickBox([5, 0, 10], [0, 0, -1], [near, far])).toBeNull();
        expect(pickBox([0, 0, 10], [0, 0, 1], [near, far])).toBeNull();
        expect(pickBox([0, 0, 10], [0, 0, -1], [])).toBeNull();
    });

    it("a ray parallel to a face hits only when it runs inside the box's slab", () => {
        expect(pickBox([-10, 0.49, 2], [1, 0, 0], [near])).toEqual({ index: 0, distance: 9.5 });
        expect(pickBox([-10, 0.51, 2], [1, 0, 0], [near])).toBeNull();
    });

    it("a ray that starts inside a box hits it at distance 0", () => {
        expect(pickBox([0, 0, 2], [0.3, 0.2, -1], [near, far])).toEqual({ index: 0, distance: 0 });
    });

    it("measures the distance in units of the direction given", () => {
        expect(pickBox([0, 0, 10], [0, 0, -2], [near])).toEqual({ index: 0, distance: 3.75 });
    });

    it("a slanted ray enters through the face it reaches first", () => {
        const hit = pickBox([-4, 4, 2], [1, -1, 0], [near]);
        expect(hit?.index).toBe(0);
        expect(hit?.distance).toBeCloseTo(3.5, 10);
    });

    it("picks the block under a point of the default view: its own top face", () => {
        const { layout } = fixture();
        const length = Math.hypot(...VIEW_DIRECTION);
        const toScene: Vec3 = [-VIEW_DIRECTION[0] / length, -VIEW_DIRECTION[1] / length, -VIEW_DIRECTION[2] / length];
        layout.blocks.forEach((b, i) => {
            const origin: Vec3 = [b.x - toScene[0] * 50, b.y + b.sy / 2 - toScene[1] * 50, b.z - toScene[2] * 50];
            const hit = pickBox(origin, toScene, layout.blocks);
            expect(hit?.index, `block ${i}`).toBe(i);
            expect(hit?.distance).toBeCloseTo(50, 6);
        });
    });
});
