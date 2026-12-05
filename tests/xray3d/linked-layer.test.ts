import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BufferGeometry, InstancedMesh, Material, Vector2, type Mesh, type Object3D, type PerspectiveCamera, type WebGLRenderer } from "three";
import { linkedBlocks, type Focus, type FocusModel } from "../../src/focus/focus";
import { focusWords } from "../../src/focus/words";
import { layoutModel, layoutModels, type MemoryLayout } from "../../src/xray3d/layout";
import type { Xray3dModel } from "../../src/xray3d/model";
import { focusOfMemoryPick, memoryFocusModel, memoryFocusPlace, memoryLink, memoryLinkState, type LinkedSide } from "../../src/xray3d/readout";
import { MemoryScene, type MemoryPalette, type MemoryState } from "../../src/xray3d/scene";
import { adapter, layersModel, mappedModel, tensorModel, transformer } from "./support";
import { buildCase, RULES, type Case } from "./words-grid";

// SYNTHETIC: every model here is written out by hand (tests/xray3d/support.ts); no recording is read.

const LOADED: FocusModel = { node: "host", synthetic: true, instance: "si-1", modelInstanceId: "mi-1", name: "qwen" };

/** A model file X-ray links to the loaded model. */
const linkedTo = (extra: Partial<Xray3dModel> = {}): Partial<Xray3dModel> => ({ siModel: "qwen", siInstanceId: "si-1", modelInstanceId: "mi-1", ...extra });
const side = (model: Xray3dModel): LinkedSide => ({ model, synthetic: true });
const focus = (layer: number | null, from: Focus["from"] = "inference"): Focus => ({ model: LOADED, layer, from });

/** The blocks of a layout in the column of `layer`, found the long way round. */
function inColumn(layout: MemoryLayout, layer: number, first = 0, count = layout.blocks.length): number[] {
    const out: number[] = [];
    layout.blocks.forEach((b, i) => {
        const column = layout.columns[b.column]!;
        if (i >= first && i < first + count && column.kind === "layer" && column.layer === layer) {
            out.push(i);
        }
    });
    return out;
}

describe("linkedBlocks: the blocks of the linked layer", () => {
    it("are the blocks whose column has that layer, with a tensor list", () => {
        const model = tensorModel(transformer(12, 9));
        const layout = layoutModel(model, []);
        for (const layer of [0, 5, 11]) {
            const blocks = linkedBlocks(layout, null, layer);
            expect(blocks).toHaveLength(9);
            expect(blocks).toEqual(inColumn(layout, layer));
            // Every one is a tensor of that layer, and no tensor of the layer is left out.
            expect(blocks.map((i) => model.tensors[layout.blocks[i]!.index]!.layer)).toEqual(Array.from({ length: 9 }, () => layer));
        }
    });

    it("are none for a layer no column has, and never an embedding or an output tensor", () => {
        const layout = layoutModel(tensorModel(transformer(12, 9)), []);
        expect(linkedBlocks(layout, null, 12)).toEqual([]);
        expect(linkedBlocks(layout, null, -1)).toEqual([]);
    });

    it("are the one cell of a model shown as layer cells, by the cell's first layer", () => {
        const layout = layoutModel(layersModel([1, 0.5, 0.2, 0.9], { layerBucket: 4, layerCount: 16 }), []);
        expect(linkedBlocks(layout, null, 12)).toEqual([3]);
        // A layer inside a cell is not a column's layer: `memoryLayerTarget` gives the cell's first.
        expect(linkedBlocks(layout, null, 13)).toEqual([]);
    });

    it("are offset by the model's first block in a layout of several models", () => {
        const a = mappedModel("xr-1", 1, 4);
        const b = mappedModel("xr-1", 2, 6);
        const layout = layoutModels(
            [
                { model: a, label: "a", process: "p" },
                { model: b, label: "b", process: "p" },
            ],
            new Map(),
        );
        const slotA = layout.models.find((m) => m.key === a.key)!;
        const slotB = layout.models.find((m) => m.key === b.key)!;
        expect(slotB.first).toBe(slotA.first + slotA.count);
        const own = linkedBlocks(layoutModel(b, []), null, 2);
        const blocks = linkedBlocks(layout, b.key, 2);
        expect(blocks).toEqual(own.map((i) => i + slotB.first));
        expect(blocks).toEqual(inColumn(layout, 2, slotB.first, slotB.count));
        // The other model has a layer 2 as well; its blocks are its own.
        expect(linkedBlocks(layout, a.key, 2)).toEqual(inColumn(layout, 2, slotA.first, slotA.count));
        expect(linkedBlocks(layout, a.key, 2).some((i) => blocks.includes(i))).toBe(false);
        // A layer only the second model has.
        expect(linkedBlocks(layout, a.key, 5)).toEqual([]);
        expect(linkedBlocks(layout, b.key, 5)).toHaveLength(9);
        expect(linkedBlocks(layout, "no-such-model", 2)).toEqual([]);
    });
});

describe("memoryFocusPlace: a focus among the model files shown", () => {
    const model = tensorModel(transformer(12, 9), linkedTo());
    const layout = layoutModel(model, []);

    it("is nothing without a focus", () => {
        expect(memoryFocusPlace(null, [LOADED], [side(model)], [model], false, layout)).toEqual({ target: null, model: null, blocks: [] });
    });

    it("finds the layer's blocks in the linked model file", () => {
        const place = memoryFocusPlace(focus(7), [LOADED], [side(model)], [model], false, layout);
        expect(place.target).toEqual({ kind: "layer", from: 7, to: 7 });
        expect(place.model).toBe(model);
        expect(place.blocks).toEqual(inColumn(layout, 7));
    });

    it("says the cell's layers for a model shown as layer cells", () => {
        const cells = layersModel([1, 0.5, 0.2, 0.9], linkedTo({ layerBucket: 4, layerCount: 16 }));
        const place = memoryFocusPlace(focus(13), [LOADED], [side(cells)], [cells], false, layoutModel(cells, []));
        expect(place.target).toEqual({ kind: "layer", from: 12, to: 15 });
        expect(place.blocks).toEqual([3]);
    });

    it("outlines nothing for a layer at or beyond the count X-ray reports, and says that count", () => {
        for (const layer of [12, 40]) {
            const place = memoryFocusPlace(focus(layer), [LOADED], [side(model)], [model], false, layout);
            expect(place.target).toEqual({ kind: "no-layer", layers: 12 });
            expect(place.blocks).toEqual([]);
        }
    });

    it("does not say a mapped file lacks a layer it has when its tensor list is not in view (12 layers reported)", () => {
        // Mapped, 12 layers reported, no sample and no table yet: nothing to draw.
        const waiting = tensorModel([], linkedTo({ mode: "none", layerCount: 12, tableSeq: null, tableComplete: false, tableState: "awaited", lastSampleNs: 0 }));
        const empty = layoutModel(waiting, []);
        const place = memoryFocusPlace(focus(5), [LOADED], [side(waiting)], [waiting], false, empty);
        expect(place).toEqual({ target: { kind: "no-place" }, model: waiting, blocks: [] });
        const chip = focusWords({ tab: "memory", focus: focus(5), target: place.target, link: memoryLinkState([side(waiting)], [LOADED]), outlined: false }).chip;
        expect(chip).toBe("linked: layer 5 (no blocks for it in view)");
        // The count still rules out a layer beyond it.
        expect(memoryFocusPlace(focus(12), [LOADED], [side(waiting)], [waiting], false, empty).target).toEqual({ kind: "no-layer", layers: 12 });
    });

    it("does not give a count for a file that reports none", () => {
        const waiting = tensorModel([], linkedTo({ mode: "none", layerCount: 0, tableSeq: null, lastSampleNs: 0 }));
        expect(memoryFocusPlace(focus(400), [LOADED], [side(waiting)], [waiting], false, layoutModel(waiting, [])).target).toEqual({ kind: "no-place" });
    });

    it("frames the first of two model files shown that link to the one model, and says there are two", () => {
        const a = mappedModel("xr-1", 1, 12, linkedTo());
        const b = mappedModel("xr-1", 2, 12, linkedTo());
        const several = layoutModels(
            [
                { model: a, label: "a", process: "p" },
                { model: b, label: "b", process: "p" },
            ],
            new Map(),
        );
        const place = memoryFocusPlace(focus(7), [LOADED], [side(a), side(b)], [a, b], true, several);
        const slot = several.models.find((m) => m.key === a.key)!;
        expect(place.model).toBe(a);
        expect(place.target).toEqual({ kind: "layer", from: 7, to: 7, files: 2 });
        expect(place.blocks).toEqual(inColumn(several, 7, slot.first, slot.count));
        // One of them shown: nothing to say about a second.
        expect(memoryFocusPlace(focus(7), [LOADED], [side(a), side(b)], [b], false, layoutModel(b, [])).target).toEqual({ kind: "layer", from: 7, to: 7 });
    });

    it("outlines nothing for a focus on the model as a whole", () => {
        const place = memoryFocusPlace(focus(null), [LOADED], [side(model)], [model], false, layout);
        expect(place.target).toEqual({ kind: "model" });
        expect(place.model).toBe(model);
        expect(place.blocks).toEqual([]);
    });

    it("says the model is not shown when the linked model file is another one than the one shown", () => {
        const other = tensorModel(transformer(12, 9), { key: "xr-1|other.gguf", modelFile: "other.gguf" });
        const place = memoryFocusPlace(focus(7), [LOADED], [side(model), side(other)], [other], false, layoutModel(other, []));
        expect(place).toEqual({ target: { kind: "away" }, model: null, blocks: [] });
    });

    it("says the model file is unmapped", () => {
        const gone = tensorModel(transformer(12, 9), linkedTo({ unmapped: true }));
        expect(memoryFocusPlace(focus(7), [LOADED], [side(gone)], [gone], false, layoutModel(gone, [])).target).toEqual({ kind: "unmapped" });
        expect(memoryFocusPlace(focus(7), [LOADED], [side(gone)], [], false, layoutModel(null, [])).target).toEqual({ kind: "unmapped" });
    });

    it("links nothing across the synthetic flag, across nodes, or to a model X-ray does not name", () => {
        const measured: LinkedSide = { model, synthetic: false };
        expect(memoryFocusPlace(focus(7), [LOADED], [measured], [model], false, layout).target).toEqual({ kind: "away" });
        const elsewhere = tensorModel(transformer(12, 9), linkedTo({ node: "host-2" }));
        expect(memoryFocusPlace(focus(7), [LOADED], [side(elsewhere)], [elsewhere], false, layoutModel(elsewhere, [])).target).toEqual({ kind: "away" });
        const unnamed = tensorModel(transformer(12, 9));
        expect(memoryFocusPlace(focus(7), [LOADED], [side(unnamed)], [unnamed], false, layoutModel(unnamed, [])).target).toEqual({ kind: "away" });
    });

    it("outlines the layer in the linked model only, among several models shown", () => {
        const a = mappedModel("xr-1", 1, 12, { model: "other" });
        const b = mappedModel("xr-1", 2, 12, linkedTo());
        const several = layoutModels(
            [
                { model: a, label: "a", process: "p" },
                { model: b, label: "b", process: "p" },
            ],
            new Map(),
        );
        const place = memoryFocusPlace(focus(7), [LOADED], [side(a), side(b)], [a, b], true, several);
        const slot = several.models.find((m) => m.key === b.key)!;
        expect(place.model).toBe(b);
        expect(place.blocks).toEqual(inColumn(several, 7, slot.first, slot.count));
        expect(place.blocks).toHaveLength(9);
    });
});

describe("the focus a pick in 3D Memory sets", () => {
    const model = tensorModel(transformer(12, 9), linkedTo());

    it("is the linked Sonder Inference model and the row's layer", () => {
        expect(focusOfMemoryPick(side(model), { layer: 7 }, [LOADED])).toEqual({ model: LOADED, layer: 7, from: "memory" });
    });

    it("is the model as a whole for a tensor outside the layers and for a pick of the model", () => {
        expect(focusOfMemoryPick(side(model), { layer: -1 }, [LOADED])).toEqual({ model: LOADED, layer: null, from: "memory" });
        expect(focusOfMemoryPick(side(model), null, [LOADED])).toEqual({ model: LOADED, layer: null, from: "memory" });
    });

    it("carries the identity Sonder Inference loaded the model under, not X-ray's", () => {
        const byName = tensorModel(transformer(12, 9), { siModel: "qwen" });
        expect(memoryFocusModel(side(byName))).toEqual({ node: "host", synthetic: true, instance: null, modelInstanceId: null, name: "qwen" });
        expect(memoryLink(side(byName), [LOADED])).toEqual({ index: 0, match: "name" });
        expect(focusOfMemoryPick(side(byName), { layer: 3 }, [LOADED])?.model).toEqual(LOADED);
    });

    it("is none, which clears the focus, for a model file that is not linked", () => {
        const unnamed = tensorModel(transformer(12, 9));
        expect(memoryFocusModel(side(unnamed))).toBeNull();
        expect(focusOfMemoryPick(side(unnamed), { layer: 7 }, [LOADED])).toBeNull();
        expect(focusOfMemoryPick(side(model), { layer: 7 }, [])).toBeNull();
        const two = [LOADED, { ...LOADED, instance: "si-2", modelInstanceId: "mi-2" }];
        const loose = tensorModel(transformer(12, 9), { siModel: "qwen" });
        expect(memoryLink(side(loose), two)).toEqual({ index: -1, match: "ambiguous" });
        expect(focusOfMemoryPick(side(loose), { layer: 7 }, two)).toBeNull();
    });
});

describe("memoryLinkState: what the readout line says of the model files shown", () => {
    const model = tensorModel(transformer(2, 9), linkedTo());

    it("names the linked model", () => {
        expect(memoryLinkState([side(model)], [LOADED])).toEqual({ kind: "linked", names: ["qwen"], byName: false });
        expect(memoryLinkState([side(tensorModel(transformer(2, 9), { siModel: "qwen" }))], [LOADED])).toEqual({ kind: "linked", names: ["qwen"], byName: true });
    });

    it("says no model is linked when X-ray names none, and names the one X-ray gives when no load of it is in view", () => {
        expect(memoryLinkState([side(tensorModel(transformer(2, 9)))], [LOADED])).toEqual({ kind: "none", siModel: null });
        expect(memoryLinkState([side(model)], [])).toEqual({ kind: "none", siModel: "qwen" });
    });

    it("says a name two loaded models carry is ambiguous", () => {
        const loose = tensorModel(transformer(2, 9), { siModel: "qwen" });
        expect(memoryLinkState([side(loose)], [LOADED, { ...LOADED, instance: "si-2", modelInstanceId: "mi-2" }])).toEqual({ kind: "ambiguous", name: "qwen", count: 2 });
    });

    it("says nothing without a model file", () => {
        expect(memoryLinkState([], [LOADED])).toEqual({ kind: "hidden" });
    });
});

// ---------------------------------------------------------------------------------------------- the scene's frames
// Node environment (no jsdom): a canvas, a renderer and requestAnimationFrame stand in for the browser, as in
// tests/xray3d/scene.test.ts. Real WebGL drawing is covered by e2e/linked-focus.spec.ts.

class FakeCanvas {
    clientWidth = 800;
    clientHeight = 600;
    style: Record<string, string> = {};
    ownerDocument = { addEventListener: (): void => undefined, removeEventListener: (): void => undefined };
    addEventListener(): void {}
    removeEventListener(): void {}
    getBoundingClientRect() {
        return { left: 0, top: 0, right: this.clientWidth, bottom: this.clientHeight, width: this.clientWidth, height: this.clientHeight };
    }
    getRootNode(): unknown {
        return this.ownerDocument;
    }
    setPointerCapture(): void {}
    releasePointerCapture(): void {}
}

const PALETTE: MemoryPalette = {
    tones: { cold: "#162238", low: "#b23a40", mid: "#92680f", high: "#dd900d", full: "#10b981" },
    outline: "#3a4d6b",
    ground: "#24334a",
    fault: "#ef4444",
    flash: "#e6edf7",
    selected: "#ffffff",
    hover: "#e6edf7",
    gpuFill: "#3b82f6",
    gpuShell: "#3a4d6b",
};

interface Internals {
    scene: Object3D;
    camera: PerspectiveCamera;
    selectHull: Mesh;
    selectEdges: Object3D;
}

function makeScene() {
    const canvas = new FakeCanvas();
    const size = new Vector2(0, 0);
    const renderer = {
        domElement: canvas,
        capabilities: { isWebGL2: true },
        info: { render: { calls: 0, triangles: 0, frame: 0 }, memory: { geometries: 0, textures: 0 } },
        setPixelRatio: vi.fn(),
        setSize: vi.fn((w: number, h: number) => size.set(w, h)),
        getSize: (v: Vector2) => v.copy(size),
        render: vi.fn(),
        dispose: vi.fn(),
        forceContextLoss: vi.fn(),
    };
    const picks: (number | null)[] = [];
    const scene = new MemoryScene(renderer as unknown as WebGLRenderer, PALETTE, {
        reducedMotion: true,
        onPick: (index) => picks.push(index),
        onHover: () => undefined,
        onLabels: () => undefined,
        onContextLost: () => undefined,
        onContextRestored: () => undefined,
    });
    return { scene, renderer, picks, inner: scene as unknown as Internals };
}

function stateOf(layout: MemoryLayout): MemoryState {
    return { tones: Int8Array.from({ length: layout.blocks.length }, () => 4), faulted: [], gpuFill: layout.gpu.map(() => 0.25) };
}

const frames = (root: Object3D): Object3D[] => {
    const out: Object3D[] = [];
    root.traverse((o) => {
        if (o.userData.linkFrame === true) {
            out.push(o);
        }
    });
    return out;
};

const pose = (o: Object3D): number[] => [...o.position.toArray(), ...o.scale.toArray(), ...o.quaternion.toArray()];

beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("window", { devicePixelRatio: 1 });
    vi.stubGlobal("requestAnimationFrame", (cb: (t: number) => void) => setTimeout(() => cb(performance.now()), 16) as unknown as number);
    vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
    vi.spyOn(BufferGeometry.prototype, "dispose").mockImplementation(() => undefined);
    vi.spyOn(Material.prototype, "dispose").mockImplementation(() => undefined);
    vi.spyOn(InstancedMesh.prototype, "dispose").mockImplementation(function (this: InstancedMesh) {
        return this;
    });
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe("3D Memory scene: the frames around the linked layer", () => {
    function shown() {
        const h = makeScene();
        const layout = layoutModel(tensorModel(transformer(12, 9)), [adapter("gpu-0")]);
        h.scene.setActive(true);
        h.scene.show(layout, stateOf(layout));
        vi.advanceTimersByTime(100);
        return { ...h, layout };
    }

    it("draws nothing for the link until a layer is linked", () => {
        const h = shown();
        expect(frames(h.inner.scene)).toEqual([]);
        expect(h.scene.linkedBlocks).toEqual([]);
    });

    it("puts two frames around all the blocks of the layer together, one inside the other", () => {
        const h = shown();
        const blocks = linkedBlocks(h.layout, null, 7);
        h.scene.setLinked(blocks);
        expect(h.scene.linkedBlocks).toEqual(blocks);
        const drawn = frames(h.inner.scene);
        expect(drawn).toHaveLength(2);
        const boxes = blocks.map((i) => h.layout.blocks[i]!);
        const lo = (axis: "x" | "y" | "z", size: "sx" | "sy" | "sz"): number => Math.min(...boxes.map((b) => b[axis] - b[size] / 2));
        const hi = (axis: "x" | "y" | "z", size: "sx" | "sy" | "sz"): number => Math.max(...boxes.map((b) => b[axis] + b[size] / 2));
        const extent = [hi("x", "sx") - lo("x", "sx"), hi("y", "sy") - lo("y", "sy"), hi("z", "sz") - lo("z", "sz")];
        const centre = [(hi("x", "sx") + lo("x", "sx")) / 2, (hi("y", "sy") + lo("y", "sy")) / 2, (hi("z", "sz") + lo("z", "sz")) / 2];
        for (const frame of drawn) {
            expect(frame.visible).toBe(true);
            frame.position.toArray().forEach((v, axis) => expect(v).toBeCloseTo(centre[axis]!, 9));
            // Outside every block of the layer, on every side.
            frame.scale.toArray().forEach((v, axis) => expect(v).toBeGreaterThan(extent[axis]!));
        }
        // Two frames of different sizes: a shape the selection's single outline does not have.
        expect(drawn[1]!.scale.x).toBeGreaterThan(drawn[0]!.scale.x);
    });

    it("leaves the selection's outline, the camera and the picks as they were", () => {
        const h = shown();
        h.scene.setSelected(40);
        vi.advanceTimersByTime(100);
        const before = { hull: pose(h.inner.selectHull), edges: pose(h.inner.selectEdges), camera: pose(h.inner.camera), hullVisible: h.inner.selectHull.visible };
        expect(before.hullVisible).toBe(true);
        h.scene.setLinked(linkedBlocks(h.layout, null, 7));
        vi.advanceTimersByTime(100);
        expect(pose(h.inner.selectHull)).toEqual(before.hull);
        expect(pose(h.inner.selectEdges)).toEqual(before.edges);
        expect(h.inner.selectHull.visible).toBe(true);
        expect(pose(h.inner.camera)).toEqual(before.camera);
        expect(h.picks).toEqual([]);
        // And the other way: selecting again does not move the frames.
        const linked = frames(h.inner.scene).map(pose);
        h.scene.setSelected(3);
        expect(frames(h.inner.scene).map(pose)).toEqual(linked);
    });

    it("redraws no block: no new layout, no buffer and no colour write for a link", () => {
        const h = shown();
        const stats = { ...h.scene.stats };
        const counts = { ...h.scene.instanceCounts };
        h.scene.setLinked(linkedBlocks(h.layout, null, 7));
        h.scene.setLinked(linkedBlocks(h.layout, null, 3));
        h.scene.setLinked([]);
        vi.advanceTimersByTime(100);
        expect(h.scene.stats).toEqual(stats);
        expect(h.scene.instanceCounts).toEqual(counts);
    });

    it("asks for one frame per change and none for the same layer again", () => {
        const h = shown();
        const blocks = linkedBlocks(h.layout, null, 7);
        h.scene.setLinked(blocks);
        vi.advanceTimersByTime(100);
        const calls = h.renderer.render.mock.calls.length;
        h.scene.setLinked(blocks.slice());
        vi.advanceTimersByTime(100);
        expect(h.renderer.render.mock.calls.length).toBe(calls);
        h.scene.setLinked(linkedBlocks(h.layout, null, 8));
        vi.advanceTimersByTime(100);
        expect(h.renderer.render.mock.calls.length).toBe(calls + 1);
    });

    it("hides the frames when the link is cleared and keeps the two it made", () => {
        const h = shown();
        h.scene.setLinked(linkedBlocks(h.layout, null, 7));
        const made = frames(h.inner.scene);
        h.scene.setLinked([]);
        expect(frames(h.inner.scene).map((f) => f.visible)).toEqual([false, false]);
        h.scene.setLinked(linkedBlocks(h.layout, null, 2));
        expect(frames(h.inner.scene)).toEqual(made);
        expect(made.map((f) => f.visible)).toEqual([true, true]);
    });

    it("drops the link with the layout it was given for", () => {
        const h = shown();
        h.scene.setLinked(linkedBlocks(h.layout, null, 7));
        const next = layoutModel(tensorModel(transformer(4, 9), { key: "xr-1|other.gguf" }), [adapter("gpu-0")]);
        h.scene.show(next, stateOf(next));
        vi.advanceTimersByTime(200);
        expect(h.scene.linkedBlocks).toEqual([]);
        expect(frames(h.inner.scene).every((f) => !f.visible)).toBe(true);
    });
});

describe("the grid's rule for the linked focus sees a sentence that breaks it", () => {
    const rule = RULES.find((r) => r.name.startsWith("the words of the linked focus"))!;
    const state = (): Case => {
        const c = buildCase({ modes: ["T", "L", "N"], names: "files", procs: "one", chosen: "resident", faults: "none", scene: "webgl", filter: "none", sorted: false });
        expect(c).not.toBeNull();
        return c!;
    };

    it("holds for a state of a tensor list, layer cells and a model without rows", () => {
        const c = state();
        expect(rule).toBeDefined();
        expect(c.shown.map((s) => s.model.mode)).toEqual(["tensors", "layers", "none"]);
        expect(rule.check(c)).toEqual([]);
    });

    it("refuses a sentence of the linked focus that carries a model's key", () => {
        const c = state();
        const key = c.shown[0]!.model.key;
        const broken = rule.check({ ...c, said: [...c.said, { where: "linked focus chip", text: `linked: layer 1 of ${key}` }] });
        expect(broken).toHaveLength(1);
        expect(broken[0]).toContain("it carries the key");
    });

    it("refuses a layout whose blocks of the layer are not all the model's own", () => {
        const c = state();
        // The first model's blocks are said to be half as many: the frame would leave blocks of the layer out, or take another model's.
        const first = c.layout.models[0]!;
        const cut = { ...c, layout: { ...c.layout, models: [{ ...first, count: Math.floor(first.count / 2) }, ...c.layout.models.slice(1)] } };
        expect(rule.check(cut).length).toBeGreaterThan(0);
    });
});
