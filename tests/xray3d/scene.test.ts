import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BufferGeometry, InstancedMesh, Material, Vector2, Vector3, type Mesh, type Object3D, type PerspectiveCamera, type WebGLRenderer } from "three";
import { framePoints, layoutModel, layoutModels, type MemoryLayout } from "../../src/xray3d/layout";
import { buildXray3dView } from "../../src/xray3d/model";
import { cullLabels, labelBox, type ProjectedLabel } from "../../src/xray3d/readout";
import { xrayFixtureEvents } from "../../scripts/xray-fixture-events.mjs";
import { MemoryScene, type MemoryPalette, type MemoryState, type SceneHit } from "../../src/xray3d/scene";
import { adapter, mappedModel, tensorModel, transformer } from "./support";

// Node environment (no jsdom): a canvas, a renderer and requestAnimationFrame stand in for the browser, as in
// tests/inference3d/scene-churn.test.ts. The scene is observed through its three.js object graph, its counters
// and the renderer mock; real WebGL drawing is covered by e2e/xray3d.spec.ts.

type Handler = (ev: unknown) => void;

class FakeCanvas {
    clientWidth = 800;
    clientHeight = 600;
    style: Record<string, string> = {};
    added: { type: string; fn: Handler }[] = [];
    removed: { type: string; fn: Handler }[] = [];
    ownerDocument = { addEventListener: (): void => undefined, removeEventListener: (): void => undefined };
    addEventListener(type: string, fn: Handler): void {
        this.added.push({ type, fn });
    }
    removeEventListener(type: string, fn: Handler): void {
        this.removed.push({ type, fn });
    }
    getBoundingClientRect() {
        return { left: 0, top: 0, right: this.clientWidth, bottom: this.clientHeight, width: this.clientWidth, height: this.clientHeight };
    }
    getRootNode(): unknown {
        return this.ownerDocument;
    }
    setPointerCapture(): void {}
    releasePointerCapture(): void {}
    handlers(type: string): Handler[] {
        return this.added.filter((a) => a.type === type).map((a) => a.fn);
    }
}

function fakeRenderer(canvas: FakeCanvas) {
    const size = new Vector2(0, 0);
    return {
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
    blocks: InstancedMesh | null;
    outlines: InstancedMesh | null;
    pins: InstancedMesh | null;
    flashes: InstancedMesh | null;
    selectHull: Mesh;
    selectEdges: Object3D;
    hoverHull: Mesh;
    ground: Mesh;
    gpuObjects: { shell: Object3D; fill: Mesh }[];
    flashMaterial: Material;
    blockMaterial: Material & { color: { getHexString(): string } };
    outlineMaterial: Material & { color: { getHexString(): string } };
}

interface Harness {
    scene: MemoryScene;
    canvas: FakeCanvas;
    renderer: ReturnType<typeof fakeRenderer>;
    picks: (number | null)[];
    hovers: (SceneHit | null)[];
    labels: { labels: ProjectedLabel[]; width: number; height: number }[];
    lost: number;
    restored: number;
    inner: Internals;
}

function makeScene(opts: { reducedMotion?: boolean } = {}): Harness {
    const canvas = new FakeCanvas();
    const renderer = fakeRenderer(canvas);
    const h = { picks: [] as (number | null)[], hovers: [] as (SceneHit | null)[], labels: [] as Harness["labels"], lost: 0, restored: 0 };
    const scene = new MemoryScene(renderer as unknown as WebGLRenderer, PALETTE, {
        reducedMotion: opts.reducedMotion ?? false,
        onPick: (index) => h.picks.push(index),
        onHover: (hit) => h.hovers.push(hit),
        onLabels: (labels, width, height) => h.labels.push({ labels, width, height }),
        onContextLost: () => {
            h.lost += 1;
        },
        onContextRestored: () => {
            h.restored += 1;
        },
    });
    return Object.assign(h, { scene, canvas, renderer, inner: scene as unknown as Internals });
}

/** 111 blocks (12 layers of 9, an embedding and two output tensors) and one GPU column. */
function layoutOf(layers = 12, perLayer = 9, key = "xr-1|m.gguf", gpus = 1): MemoryLayout {
    return layoutModel(
        tensorModel(transformer(layers, perLayer), { key }),
        Array.from({ length: gpus }, (_, i) => adapter(`gpu-${i}`)),
    );
}

function stateOf(layout: MemoryLayout, extra: Partial<MemoryState> & { tone?: number } = {}): MemoryState {
    return {
        tones: Int8Array.from({ length: layout.blocks.length }, () => extra.tone ?? 4),
        faulted: [],
        gpuFill: layout.gpu.map(() => 0.25),
        ...extra,
    };
}

function resources(root: Object3D): { geometries: Set<BufferGeometry>; materials: Set<Material>; objects: Set<Object3D> } {
    const geometries = new Set<BufferGeometry>();
    const materials = new Set<Material>();
    const objects = new Set<Object3D>();
    root.traverse((o) => {
        if (o === root) {
            return;
        }
        objects.add(o);
        const mesh = o as Mesh;
        if (mesh.geometry) {
            geometries.add(mesh.geometry);
        }
        const m = mesh.material as Material | Material[] | undefined;
        for (const x of Array.isArray(m) ? m : m ? [m] : []) {
            materials.add(x);
        }
    });
    return { geometries, materials, objects };
}

let geometryDispose: ReturnType<typeof vi.spyOn>;
let materialDispose: ReturnType<typeof vi.spyOn>;
let instancedDispose: ReturnType<typeof vi.spyOn>;
let disposed: { geometries: Set<unknown>; materials: Set<unknown>; instanced: Set<unknown> };

beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("window", { devicePixelRatio: 1 });
    vi.stubGlobal("requestAnimationFrame", (cb: (t: number) => void) => setTimeout(() => cb(performance.now()), 16) as unknown as number);
    vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
    disposed = { geometries: new Set(), materials: new Set(), instanced: new Set() };
    geometryDispose = vi.spyOn(BufferGeometry.prototype, "dispose").mockImplementation(function (this: BufferGeometry) {
        disposed.geometries.add(this);
    });
    materialDispose = vi.spyOn(Material.prototype, "dispose").mockImplementation(function (this: Material) {
        disposed.materials.add(this);
    });
    instancedDispose = vi.spyOn(InstancedMesh.prototype, "dispose").mockImplementation(function (this: InstancedMesh) {
        disposed.instanced.add(this);
        return this;
    });
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe("3D Memory scene: one instanced mesh for all blocks", () => {
    it("draws every block of a layout with one InstancedMesh, and their outlines with a second", () => {
        const h = makeScene();
        const layout = layoutOf();
        h.scene.show(layout, stateOf(layout));
        expect(layout.blocks).toHaveLength(111);
        expect(h.scene.instanceCounts).toEqual({ blocks: 111, faults: 0 });
        expect(h.inner.blocks!.count).toBe(111);
        expect(h.inner.outlines!.count).toBe(111);
        const instanced = [...resources(h.inner.scene).objects].filter((o) => o instanceof InstancedMesh);
        expect(instanced).toHaveLength(2);
        expect(h.scene.stats).toEqual({ allocations: 2, layouts: 1, colorWrites: 111 });
        // Both share the one box geometry: no geometry per block.
        expect(h.inner.blocks!.geometry).toBe(h.inner.outlines!.geometry);
    });

    it("state updates create nothing, dispose nothing and write only the colours that changed", () => {
        const h = makeScene();
        h.scene.setActive(true);
        const layout = layoutOf();
        h.scene.show(layout, stateOf(layout));
        vi.advanceTimersByTime(50);
        const first = resources(h.inner.scene);
        const matrix = h.inner.blocks!.instanceMatrix.array.slice();
        geometryDispose.mockClear();
        materialDispose.mockClear();
        instancedDispose.mockClear();

        // The same tones again: nothing is written.
        h.scene.show(layout, stateOf(layout));
        expect(h.scene.stats.colorWrites).toBe(111);

        for (let tick = 0; tick < 20; tick += 1) {
            const state = stateOf(layout);
            (state.tones as Int8Array)[tick] = 0;
            (state.tones as Int8Array)[tick + 30] = 2;
            h.scene.show(layout, state);
            vi.advanceTimersByTime(100);
        }
        // Tick 0 writes two colours; every later tick writes two new ones and puts the two of the tick before back.
        expect(h.scene.stats.colorWrites).toBe(111 + 2 + 19 * 4);
        expect(h.scene.stats.allocations).toBe(2);
        expect(h.scene.stats.layouts).toBe(1);

        const after = resources(h.inner.scene);
        expect([...after.objects].filter((o) => !first.objects.has(o))).toEqual([]);
        expect([...after.geometries].filter((g) => !first.geometries.has(g))).toEqual([]);
        expect([...after.materials].filter((m) => !first.materials.has(m))).toEqual([]);
        expect(geometryDispose).not.toHaveBeenCalled();
        expect(materialDispose).not.toHaveBeenCalled();
        expect(instancedDispose).not.toHaveBeenCalled();
        // No block moved.
        expect(h.inner.blocks!.instanceMatrix.array).toEqual(matrix);
    });

    it("writes each block's tone colour into the instance colours", () => {
        const h = makeScene();
        const layout = layoutOf();
        const state = stateOf(layout);
        (state.tones as Int8Array)[5] = 0;
        (state.tones as Int8Array)[6] = 3;
        h.scene.show(layout, state);
        const colors = h.inner.blocks!.instanceColor!;
        const hex = (i: number): string =>
            [0, 1, 2]
                .map((c) => colors.array[i * 3 + c]!)
                .map((v) => v.toFixed(4))
                .join(",");
        expect(hex(5)).not.toBe(hex(4));
        expect(hex(6)).not.toBe(hex(4));
        expect(hex(6)).not.toBe(hex(5));
        expect(hex(7)).toBe(hex(4));
    });

    it("blockTones is the tone each block was last drawn in: two blocks have one colour exactly when they have one tone", () => {
        const h = makeScene();
        const layout = layoutOf();
        // Every tone of the ramp, in an order no mode's ramp has: the scene draws the index it is given.
        const given = Int8Array.from({ length: layout.blocks.length }, (_, i) => [0, 4, 3, 2, 1, 1, 4][i % 7]!);
        h.scene.show(layout, stateOf(layout, { tones: given }));
        expect(h.scene.blockTones).toEqual(Array.from(given));
        const colors = h.inner.blocks!.instanceColor!;
        const drawn = (i: number): string => [0, 1, 2].map((c) => colors.array[i * 3 + c]!.toFixed(4)).join(",");
        const colourOfTone = new Map<number, string>();
        given.forEach((tone, i) => {
            const seen = colourOfTone.get(tone);
            if (seen === undefined) colourOfTone.set(tone, drawn(i));
            else if (seen !== drawn(i)) expect.fail(`block ${i} of tone ${tone} is drawn ${drawn(i)}, another block of that tone ${seen}`);
        });
        expect(new Set(colourOfTone.values()).size).toBe(5);
        // The next state replaces them.
        h.scene.show(layout, stateOf(layout, { tone: 2 }));
        expect(new Set(h.scene.blockTones)).toEqual(new Set([2]));
    });

    it("a new layout that fits the buffers reuses them; one that does not replaces both meshes once", () => {
        const h = makeScene();
        const small = layoutOf(12, 9);
        h.scene.show(small, stateOf(small));
        const firstBlocks = h.inner.blocks!;
        const firstOutlines = h.inner.outlines!;

        // 120 blocks fit the 128 the first allocation made room for.
        const medium = layoutOf(13, 9);
        expect(medium.blocks).toHaveLength(120);
        h.scene.show(medium, stateOf(medium));
        expect(h.inner.blocks).toBe(firstBlocks);
        expect(h.scene.instanceCounts.blocks).toBe(120);
        expect(h.scene.stats).toMatchObject({ allocations: 2, layouts: 2 });
        expect(instancedDispose).not.toHaveBeenCalled();
        // Every colour is written again: instance i is another tensor now.
        expect(h.scene.stats.colorWrites).toBe(111 + 120);

        const large = layoutOf(128, 16);
        expect(large.blocks).toHaveLength(2051);
        h.scene.show(large, stateOf(large));
        expect(h.inner.blocks).not.toBe(firstBlocks);
        expect(h.scene.instanceCounts.blocks).toBe(2051);
        expect(h.scene.stats).toMatchObject({ allocations: 4, layouts: 3 });
        expect(disposed.instanced).toEqual(new Set([firstBlocks, firstOutlines]));
        const live = resources(h.inner.scene).objects;
        expect(live.has(firstBlocks)).toBe(false);
        expect(live.has(firstOutlines)).toBe(false);
        expect([...live].filter((o) => o instanceof InstancedMesh)).toHaveLength(2);

        // Back to the small model: the large buffers stay, only the count drops.
        const largeBlocks = h.inner.blocks!;
        h.scene.show(small, stateOf(small));
        expect(h.inner.blocks).toBe(largeBlocks);
        expect(h.scene.instanceCounts.blocks).toBe(111);
        expect(h.scene.stats.allocations).toBe(4);
        // The shared geometry and materials outlive the meshes that used them.
        expect(geometryDispose).not.toHaveBeenCalled();
        expect(materialDispose).not.toHaveBeenCalled();
    });

    it("an empty layout draws no blocks and hides the ground plate", () => {
        const h = makeScene();
        const layout = layoutOf();
        h.scene.show(layout, stateOf(layout));
        expect(h.inner.ground.visible).toBe(true);
        const empty = layoutModel(null, []);
        h.scene.show(empty, stateOf(empty));
        expect(h.scene.instanceCounts.blocks).toBe(0);
        expect(h.inner.blocks!.count).toBe(0);
        expect(h.inner.ground.visible).toBe(false);
        expect(h.inner.gpuObjects).toHaveLength(0);
    });

    it("setPalette recolours in place: every block's colour is written again and nothing is created", () => {
        const h = makeScene();
        const layout = layoutOf();
        h.scene.show(layout, stateOf(layout));
        const before = resources(h.inner.scene);
        const outline = h.inner.outlineMaterial.color.getHexString();
        h.scene.setPalette({ ...PALETTE, outline: "#ff00ff", tones: { ...PALETTE.tones, full: "#00ff00" } });
        expect(h.scene.stats.colorWrites).toBe(222);
        expect(h.scene.stats.allocations).toBe(2);
        expect(h.inner.outlineMaterial.color.getHexString()).toBe("ff00ff");
        expect(outline).toBe("3a4d6b");
        const after = resources(h.inner.scene);
        expect([...after.materials].filter((m) => !before.materials.has(m))).toEqual([]);
    });
});

describe("3D Memory scene: hard faults, the flash and reduced motion", () => {
    it("marks a faulting block with a marker and a flash, and runs the render loop only while one flashes", () => {
        const h = makeScene();
        h.scene.setActive(true);
        const layout = layoutOf();
        h.scene.show(layout, stateOf(layout));
        vi.advanceTimersByTime(100);
        expect(h.scene.animating).toBe(false);
        h.renderer.render.mockClear();
        vi.advanceTimersByTime(2000);
        // A still scene draws nothing on its own.
        expect(h.renderer.render).not.toHaveBeenCalled();

        h.scene.show(layout, stateOf(layout, { faulted: [3, 40] }));
        expect(h.scene.animating).toBe(true);
        expect(h.scene.instanceCounts.faults).toBe(2);
        expect(h.inner.pins!.count).toBe(2);
        expect(h.inner.flashes!.count).toBe(2);
        expect(h.inner.flashes!.visible).toBe(true);
        vi.advanceTimersByTime(1000);
        expect(h.renderer.render.mock.calls.length).toBeGreaterThan(30);
        expect(h.renderer.render.mock.calls.length).toBeLessThanOrEqual(63);

        // The flash is a change of opacity, never of the block's own colour.
        const seen = new Set<string>();
        for (let i = 0; i < 60; i += 1) {
            vi.advanceTimersByTime(16);
            seen.add(h.inner.flashMaterial.opacity.toFixed(2));
        }
        expect(seen.size).toBeGreaterThan(5);
        for (const o of seen) {
            expect(Number(o)).toBeGreaterThanOrEqual(0.06);
            expect(Number(o)).toBeLessThanOrEqual(0.48);
        }

        h.scene.show(layout, stateOf(layout));
        expect(h.scene.animating).toBe(false);
        expect(h.scene.instanceCounts.faults).toBe(0);
        vi.advanceTimersByTime(100);
        h.renderer.render.mockClear();
        vi.advanceTimersByTime(2000);
        expect(h.renderer.render).not.toHaveBeenCalled();
        expect(h.inner.flashMaterial.opacity).toBe(0);
    });

    it("with reduced motion nothing flashes and no loop runs: the marker alone shows the fault", () => {
        const h = makeScene({ reducedMotion: true });
        h.scene.setActive(true);
        const layout = layoutOf();
        h.scene.show(layout, stateOf(layout, { faulted: [3] }));
        expect(h.scene.animating).toBe(false);
        expect(h.scene.instanceCounts.faults).toBe(1);
        expect(h.inner.pins!.count).toBe(1);
        expect(h.inner.pins!.visible).toBe(true);
        expect(h.inner.flashes!.visible).toBe(false);
        vi.advanceTimersByTime(100);
        h.renderer.render.mockClear();
        vi.advanceTimersByTime(2000);
        expect(h.renderer.render).not.toHaveBeenCalled();
        expect(h.inner.flashMaterial.opacity).toBe(0);
    });

    it("follows the reduced-motion setting when it changes while a block faults", () => {
        const h = makeScene();
        h.scene.setActive(true);
        const layout = layoutOf();
        h.scene.show(layout, stateOf(layout, { faulted: [3] }));
        expect(h.scene.animating).toBe(true);
        h.scene.setReducedMotion(true);
        expect(h.scene.animating).toBe(false);
        expect(h.inner.flashes!.visible).toBe(false);
        vi.advanceTimersByTime(100);
        expect(h.inner.flashMaterial.opacity).toBe(0);
        h.scene.setReducedMotion(false);
        expect(h.scene.animating).toBe(true);
        expect(h.inner.flashes!.visible).toBe(true);
    });

    it("places the marker above its block and reuses the marker buffers between ticks", () => {
        const h = makeScene();
        const layout = layoutOf();
        h.scene.show(layout, stateOf(layout, { faulted: [3] }));
        expect(h.scene.stats.allocations).toBe(4);
        const pins = h.inner.pins!;
        const m = pins.instanceMatrix.array;
        const b = layout.blocks[3]!;
        // Column-major 4x4: translation in elements 12 to 14.
        expect(m[12]).toBeCloseTo(b.x, 5);
        expect(m[14]).toBeCloseTo(b.z, 5);
        expect(m[13]! - m[5]! / 2).toBeGreaterThan(b.y + b.sy / 2);
        for (let tick = 0; tick < 10; tick += 1) {
            h.scene.show(layout, stateOf(layout, { faulted: [tick, tick + 1, tick + 2] }));
        }
        expect(h.inner.pins).toBe(pins);
        expect(h.scene.stats.allocations).toBe(4);
        expect(h.scene.instanceCounts.faults).toBe(3);
        // A fault index the layout does not have is not drawn.
        h.scene.show(layout, stateOf(layout, { faulted: [5, 9999] }));
        expect(h.scene.instanceCounts.faults).toBe(1);
    });
});

describe("3D Memory scene: activity, context loss and teardown", () => {
    it("does not render and holds no timer while inactive, and draws once when activated", () => {
        const h = makeScene();
        const layout = layoutOf();
        for (let i = 0; i < 5; i += 1) {
            h.scene.show(layout, stateOf(layout, { faulted: [i] }));
            vi.advanceTimersByTime(200);
        }
        expect(h.renderer.render).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
        expect(h.scene.animating).toBe(false);
        h.scene.show(layout, stateOf(layout));
        h.scene.setActive(true);
        vi.advanceTimersByTime(200);
        // The first frame reads the canvas size and frames the camera, which asks for one frame more; then it is still.
        const frames = h.renderer.render.mock.calls.length;
        expect(frames).toBeGreaterThanOrEqual(1);
        expect(frames).toBeLessThanOrEqual(3);
        vi.advanceTimersByTime(2000);
        expect(h.renderer.render).toHaveBeenCalledTimes(frames);
        h.scene.setActive(false);
        h.scene.requestRender();
        vi.advanceTimersByTime(200);
        expect(h.renderer.render).toHaveBeenCalledTimes(frames);
        expect(vi.getTimerCount()).toBe(0);
    });

    it("draws at most once per frame however often a frame is requested", () => {
        const h = makeScene();
        const layout = layoutOf();
        h.scene.show(layout, stateOf(layout));
        h.scene.setActive(true);
        vi.advanceTimersByTime(100);
        h.renderer.render.mockClear();
        for (let i = 0; i < 10; i += 1) {
            h.scene.requestRender();
            h.scene.requestRender();
            h.scene.setActive(true);
            vi.advanceTimersByTime(16);
        }
        expect(h.renderer.render.mock.calls.length).toBeLessThanOrEqual(10);
        expect(h.renderer.render.mock.calls.length).toBeGreaterThanOrEqual(5);
    });

    it("projects the labels after the layout or the camera changed, not on every frame", () => {
        const h = makeScene();
        const layout = layoutOf();
        h.scene.setActive(true);
        h.scene.show(layout, stateOf(layout, { faulted: [3] }));
        vi.advanceTimersByTime(1000);
        expect(h.renderer.render.mock.calls.length).toBeGreaterThan(30);
        expect(h.labels).toHaveLength(1);
        expect(h.labels[0]!.width).toBe(800);
        expect(h.labels[0]!.height).toBe(600);
        expect(h.labels[0]!.labels.map((l) => l.id)).toEqual(layout.labels.map((l) => l.id));
        // The default view frames everything: every label anchor is inside the canvas.
        for (const l of h.labels[0]!.labels) {
            expect(l.visible).toBe(true);
            expect(l.x).toBeGreaterThanOrEqual(0);
            expect(l.x).toBeLessThanOrEqual(800);
            expect(l.y).toBeGreaterThanOrEqual(0);
            expect(l.y).toBeLessThanOrEqual(600);
        }
        h.scene.nudge("left");
        vi.advanceTimersByTime(100);
        expect(h.labels).toHaveLength(2);
        expect(h.labels[1]!.labels[0]!.x).not.toBeCloseTo(h.labels[0]!.labels[0]!.x, 0);
    });

    it("default view at the canvas sizes of 1024x768 and 1440x1000: the embeddings label, the row labels and the first and last layer label are kept, and no row label lies on the embeddings block", () => {
        // The fixture's own model (as the e2e test opens it), with its GPU column.
        const model = buildXray3dView(xrayFixtureEvents()).models[0]!;
        const layout = layoutModel(model, [adapter("gpu-0", "Synthetic GPU")]);
        const embd = model.tensors.findIndex((t) => t.name === "token_embd.weight");
        expect(embd).toBeGreaterThanOrEqual(0);
        for (const [width, height] of [
            [360, 300],
            [440, 353],
            [600, 420],
            [705, 458],
            [800, 600],
        ] as const) {
            const h = makeScene({ reducedMotion: true });
            h.canvas.clientWidth = width;
            h.canvas.clientHeight = height;
            h.scene.setActive(true);
            h.scene.show(layout, stateOf(layout));
            vi.advanceTimersByTime(50);
            const projected = h.labels.at(-1)!;
            expect([projected.width, projected.height]).toEqual([width, height]);
            const kept = cullLabels(projected.labels, width, height);
            const ids = kept.map((l) => l.id);
            const size = `${width}x${height}`;
            expect(ids, size).toContain("cap:embd");
            for (const row of ["row:attn", "row:ffn", "row:norm"]) expect(ids, size).toContain(row);
            // Where the layers start and end is always named: "L11" is not dropped for touching "L10" or "output".
            expect(ids, size).toContain("layer:0");
            expect(ids, size).toContain("layer:11");
            expect(ids, size).toContain("cap:output");
            const layerLabels = kept.filter((l) => l.kind === "layer");
            if (width >= 705) expect(layerLabels, size).toHaveLength(12);
            // A layer label that moved is on a second line: lower on screen than where it would have been.
            for (const l of layerLabels) {
                const at = projected.labels.find((p) => p.id === l.id)!;
                if (l.y !== at.y) expect(l.y, `${size} ${l.id}`).toBeGreaterThan(at.y + 8);
            }
            const block = h.scene.screenBox(embd)!;
            expect(block, size).not.toBeNull();
            expect(block.right - block.left, size).toBeGreaterThan(4);
            for (const l of kept.filter((x) => x.kind === "row")) {
                const box = labelBox(l);
                const apart = box.left + box.width <= block.left || block.right <= box.left || box.top + box.height <= block.top || block.bottom <= box.top;
                expect(apart, `${size} ${l.id}`).toBe(true);
                // The whole label is left of the block, not merely above or below it.
                expect(box.left + box.width, `${size} ${l.id}`).toBeLessThanOrEqual(block.left);
            }
            h.scene.dispose();
        }
        expect(makeScene().scene.screenBox(0)).toBeNull();
    });

    it("a lost WebGL context stops drawing until it is restored", () => {
        const h = makeScene();
        const layout = layoutOf();
        h.scene.show(layout, stateOf(layout, { faulted: [3] }));
        h.scene.setActive(true);
        const lost = h.canvas.handlers("webglcontextlost");
        const restored = h.canvas.handlers("webglcontextrestored");
        expect(lost).toHaveLength(1);
        expect(restored).toHaveLength(1);
        const preventDefault = vi.fn();
        lost[0]!({ preventDefault });
        expect(preventDefault).toHaveBeenCalled();
        expect(h.lost).toBe(1);
        expect(h.scene.isContextLost).toBe(true);
        expect(h.scene.animating).toBe(false);
        h.renderer.render.mockClear();
        h.scene.requestRender();
        vi.advanceTimersByTime(500);
        expect(h.renderer.render).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
        restored[0]!({});
        expect(h.restored).toBe(1);
        expect(h.scene.isContextLost).toBe(false);
        expect(h.scene.animating).toBe(true);
        vi.advanceTimersByTime(100);
        expect(h.renderer.render).toHaveBeenCalled();
    });

    it("dispose frees every instanced mesh, geometry and material, removes its listeners and gives the context back", () => {
        const h = makeScene();
        const layout = layoutOf(12, 9, "xr-1|m.gguf", 2);
        h.scene.setActive(true);
        h.scene.show(layout, stateOf(layout, { faulted: [3] }));
        h.scene.setSelected(7);
        vi.advanceTimersByTime(100);
        const before = resources(h.inner.scene);
        const instanced = [...before.objects].filter((o) => o instanceof InstancedMesh);
        expect(instanced).toHaveLength(4);
        expect(before.geometries.size).toBe(3);
        expect(before.materials.size).toBe(10);

        h.scene.dispose();
        expect(disposed.instanced).toEqual(new Set(instanced));
        for (const g of before.geometries) {
            expect(disposed.geometries.has(g)).toBe(true);
        }
        for (const m of before.materials) {
            expect(disposed.materials.has(m)).toBe(true);
        }
        expect(resources(h.inner.scene).objects.size).toBe(0);
        expect(h.renderer.dispose).toHaveBeenCalledTimes(1);
        expect(h.renderer.forceContextLoss).toHaveBeenCalledTimes(1);
        const own = h.canvas.added.filter((a) => ["wheel", "pointerdown", "pointerup", "pointermove", "pointerleave", "webglcontextlost", "webglcontextrestored"].includes(a.type));
        expect(own.length).toBeGreaterThanOrEqual(7);
        for (const a of h.canvas.added) {
            expect(h.canvas.removed.some((r) => r.type === a.type && r.fn === a.fn), a.type).toBe(true);
        }
        expect(h.scene.animating).toBe(false);
        expect(vi.getTimerCount()).toBe(0);

        // Nothing happens after dispose, and a second dispose frees nothing twice.
        h.renderer.render.mockClear();
        h.scene.show(layout, stateOf(layout, { faulted: [1] }));
        h.scene.setActive(true);
        h.scene.requestRender();
        vi.advanceTimersByTime(200);
        expect(h.renderer.render).not.toHaveBeenCalled();
        expect(h.scene.instanceCounts).toEqual({ blocks: 0, faults: 1 });
        h.scene.dispose();
        expect(h.renderer.dispose).toHaveBeenCalledTimes(1);
    });
});

describe("3D Memory scene: picking, selection and the camera", () => {
    function ready(): { h: Harness; layout: MemoryLayout } {
        const h = makeScene({ reducedMotion: true });
        const layout = layoutOf();
        h.scene.setActive(true);
        h.scene.show(layout, stateOf(layout));
        vi.advanceTimersByTime(50);
        return { h, layout };
    }

    it("the point a block's top face is drawn at picks that block, for every block of the default view", () => {
        const { h, layout } = ready();
        layout.blocks.forEach((_, i) => {
            const p = h.scene.screenPoint(i);
            expect(p, `block ${i}`).not.toBeNull();
            expect(p!.x).toBeGreaterThan(0);
            expect(p!.x).toBeLessThan(800);
            expect(p!.y).toBeGreaterThan(0);
            expect(p!.y).toBeLessThan(600);
            expect(h.scene.hitAt(p!.x, p!.y), `block ${i}`).toEqual({ kind: "block", index: i });
        });
        expect(h.scene.screenPoint(9999)).toBeNull();
        // A corner of the canvas is empty space.
        expect(h.scene.hitAt(2, 2)).toBeNull();
    });

    it("a click reports the block under it, a click on nothing reports null, and a drag reports nothing", () => {
        const { h } = ready();
        const p = h.scene.screenPoint(20)!;
        const down = h.canvas.handlers("pointerdown").at(-1)!;
        const up = h.canvas.handlers("pointerup").at(-1)!;
        down({ clientX: p.x, clientY: p.y });
        up({ clientX: p.x + 1, clientY: p.y });
        expect(h.picks).toEqual([20]);
        down({ clientX: 2, clientY: 2 });
        up({ clientX: 2, clientY: 2 });
        expect(h.picks).toEqual([20, null]);
        down({ clientX: p.x, clientY: p.y });
        up({ clientX: p.x + 40, clientY: p.y + 10 });
        expect(h.picks).toEqual([20, null]);
    });

    it("hover reports the block under the pointer once per frame, and null when the pointer leaves", () => {
        const { h } = ready();
        const p = h.scene.screenPoint(20)!;
        const move = h.canvas.handlers("pointermove").at(-1)!;
        for (let i = 0; i < 5; i += 1) {
            move({ clientX: p.x, clientY: p.y, buttons: 0 });
        }
        expect(h.hovers).toEqual([]);
        vi.advanceTimersByTime(20);
        expect(h.hovers).toEqual([{ kind: "block", index: 20 }]);
        expect(h.inner.hoverHull.visible).toBe(true);
        expect(h.canvas.style.cursor).toBe("pointer");
        // A drag (a button is down) orbits; it does not hover.
        move({ clientX: 2, clientY: 2, buttons: 1 });
        vi.advanceTimersByTime(20);
        expect(h.hovers).toHaveLength(1);
        h.canvas.handlers("pointerleave").at(-1)!({});
        expect(h.hovers.at(-1)).toBeNull();
        expect(h.inner.hoverHull.visible).toBe(false);
        expect(h.canvas.style.cursor).toBe("");
    });

    it("the GPU column can be hovered and is not a block", () => {
        const { h, layout } = ready();
        const g = layout.gpu[0]!;
        // Aim at the middle of the column's top through the camera the scene uses.
        const camera = h.inner.camera;
        camera.updateMatrixWorld();
        const v = h.inner.selectHull.position.clone().set(g.x, g.y + g.sy / 2, g.z).project(camera);
        const hit = h.scene.hitAt(((v.x + 1) / 2) * 800, ((1 - v.y) / 2) * 600);
        expect(hit).toEqual({ kind: "gpu", index: 0 });
    });

    it("shows the selection as an outline around the block, and drops it when the layout changes", () => {
        const { h, layout } = ready();
        expect(h.inner.selectHull.visible).toBe(false);
        h.scene.setSelected(7);
        const b = layout.blocks[7]!;
        expect(h.inner.selectHull.visible).toBe(true);
        expect(h.inner.selectEdges.visible).toBe(true);
        expect(h.inner.selectHull.position.toArray()).toEqual([b.x, b.y, b.z]);
        expect(h.inner.selectHull.scale.x).toBeGreaterThan(b.sx);
        expect(h.inner.selectHull.scale.z).toBeGreaterThan(b.sz);
        // The outline is drawn besides the block: the block's own colour (its tone) is not touched.
        expect(h.scene.stats.colorWrites).toBe(111);
        h.scene.setSelected(null);
        expect(h.inner.selectHull.visible).toBe(false);
        expect(h.inner.selectEdges.visible).toBe(false);
        h.scene.setSelected(7);
        const other = layoutOf(13, 9);
        h.scene.show(other, stateOf(other));
        expect(h.inner.selectHull.visible).toBe(false);
        // An index the layout does not have selects nothing.
        h.scene.setSelected(5000);
        expect(h.inner.selectHull.visible).toBe(false);
    });

    it("fills a GPU column by the share given, from its base, and hides the fill when the share is unknown or zero", () => {
        const { h, layout } = ready();
        const g = layout.gpu[0]!;
        const fill = h.inner.gpuObjects[0]!.fill;
        expect(fill.visible).toBe(true);
        expect(fill.scale.y).toBeCloseTo(g.sy * 0.25, 10);
        expect(fill.position.y - fill.scale.y / 2).toBeCloseTo(g.y - g.sy / 2, 10);
        h.scene.show(layout, stateOf(layout, { gpuFill: [null] }));
        expect(fill.visible).toBe(false);
        h.scene.show(layout, stateOf(layout, { gpuFill: [0] }));
        expect(fill.visible).toBe(false);
        // A share over 1 (the process holds more than the adapter reports) fills the column and no more.
        h.scene.show(layout, stateOf(layout, { gpuFill: [1.7] }));
        expect(fill.visible).toBe(true);
        expect(fill.scale.y).toBeCloseTo(g.sy, 10);
    });

    it("keeps the user's camera across updates of the same model, and frames a new model again", () => {
        const { h, layout } = ready();
        const home = h.inner.camera.position.clone();
        h.scene.nudge("left");
        h.scene.nudge("in");
        const moved = h.inner.camera.position.clone();
        expect(moved.distanceTo(home)).toBeGreaterThan(0.5);

        // The same model with another table shape (a layer more): the camera stays where the user put it.
        const grown = layoutOf(13, 9);
        h.scene.show(grown, stateOf(grown));
        vi.advanceTimersByTime(50);
        expect(h.inner.camera.position.distanceTo(moved)).toBeLessThan(1e-6);

        // Another model: framed from the default direction again.
        const other = layoutOf(24, 9, "xr-2|other.gguf");
        h.scene.show(other, stateOf(other));
        vi.advanceTimersByTime(50);
        expect(h.inner.camera.position.distanceTo(moved)).toBeGreaterThan(0.5);
        const framed = h.inner.camera.position.clone();

        h.scene.nudge("up");
        expect(h.inner.camera.position.distanceTo(framed)).toBeGreaterThan(0.1);
        h.scene.reset();
        expect(h.inner.camera.position.distanceTo(framed)).toBeLessThan(1e-6);
        expect(layout.modelKey).not.toBe(other.modelKey);
    });

    it("re-frames when the canvas changes shape, unless the user moved the camera", () => {
        const { h } = ready();
        const before = h.inner.camera.position.clone();
        h.canvas.clientWidth = 400;
        h.scene.resize();
        vi.advanceTimersByTime(50);
        expect(h.renderer.setSize).toHaveBeenLastCalledWith(400, 600, false);
        const narrow = h.inner.camera.position.clone();
        // A narrower canvas shows the same model from further away.
        expect(narrow.length()).toBeGreaterThan(before.length());

        h.scene.nudge("right");
        const moved = h.inner.camera.position.clone();
        h.canvas.clientWidth = 800;
        h.scene.resize();
        vi.advanceTimersByTime(50);
        expect(h.inner.camera.aspect).toBeCloseTo(800 / 600, 10);
        expect(h.inner.camera.position.distanceTo(moved)).toBeLessThan(1e-6);
    });

    it("Ctrl + wheel zooms and a plain wheel is left to the page", () => {
        const { h } = ready();
        const wheel = h.canvas.handlers("wheel").at(-1)!;
        const before = h.inner.camera.position.clone();
        const plain = { ctrlKey: false, metaKey: false, deltaY: -100, preventDefault: vi.fn() };
        wheel(plain);
        expect(plain.preventDefault).not.toHaveBeenCalled();
        expect(h.inner.camera.position.distanceTo(before)).toBe(0);
        const zoom = { ctrlKey: true, metaKey: false, deltaY: -100, preventDefault: vi.fn() };
        wheel(zoom);
        expect(zoom.preventDefault).toHaveBeenCalled();
        expect(h.inner.camera.position.distanceTo(before)).toBeGreaterThan(0.1);
    });
});

describe("3D Memory scene: several models in one layout", () => {
    /** Three models of two processes, one behind another, with a GPU column per process. */
    function layoutOfThree(): MemoryLayout {
        const models = [mappedModel("xr-a", 1, 12), mappedModel("xr-a", 2, 6), mappedModel("xr-b", 1, 4)];
        return layoutModels(
            models.map((model, i) => ({ model, label: `model ${i}`, process: model.instance })),
            new Map([["xr-a", [adapter("gpu-0")]], ["xr-b", [adapter("gpu-0")]]]),
        );
    }
    const plates = (h: Harness): Mesh[] => (h.inner as unknown as { grounds: Mesh[] }).grounds;

    it("draws all models with the same two instanced meshes and a plate per model, and frames every one of them", () => {
        const h = makeScene();
        h.scene.setActive(true);
        const one = layoutOf();
        h.scene.show(one, stateOf(one));
        vi.advanceTimersByTime(50);
        expect(plates(h).filter((p) => p.visible)).toHaveLength(1);

        const all = layoutOfThree();
        h.scene.show(all, stateOf(all));
        vi.advanceTimersByTime(50);
        expect(h.scene.instanceCounts.blocks).toBe(all.blocks.length);
        expect(h.scene.blockTones).toHaveLength(all.blocks.length);
        expect([...resources(h.inner.scene).objects].filter((o) => o instanceof InstancedMesh)).toHaveLength(2);
        // One plate under each model, where its blocks stand.
        expect(plates(h)).toHaveLength(3);
        expect(plates(h)[0]).toBe(h.inner.ground);
        plates(h).forEach((plate, i) => {
            const bb = all.plates[i]!;
            expect(plate.visible).toBe(true);
            expect(plate.position.z).toBeCloseTo((bb.min[2] + bb.max[2]) / 2, 9);
            expect(plate.scale.y).toBeCloseTo(bb.max[2] - bb.min[2] + 0.8, 9);
        });
        // A column per process.
        expect(h.inner.gpuObjects).toHaveLength(2);
        // Another set of models is another object: the camera frames all of it, also after the user moved it.
        h.inner.camera.updateMatrixWorld();
        for (const p of framePoints(all)) {
            const ndc = new Vector3(p[0], p[1], p[2]).project(h.inner.camera);
            expect(Math.abs(ndc.x)).toBeLessThanOrEqual(1);
            expect(Math.abs(ndc.y)).toBeLessThanOrEqual(1);
        }
        // The names of the models are labels like the others, and each fits in the 800x600 canvas.
        const last = h.labels[h.labels.length - 1]!;
        expect(last.labels.filter((l) => l.kind === "model").map((l) => l.text)).toEqual(["model 0", "model 1", "model 2"]);
        expect(cullLabels(last.labels, last.width, last.height).filter((l) => l.kind === "model")).toHaveLength(3);

        // "Reset view" after a move returns to that fit.
        const home = h.inner.camera.position.clone();
        h.scene.nudge("in");
        h.scene.nudge("left");
        expect(h.inner.camera.position.distanceTo(home)).toBeGreaterThan(0.1);
        h.scene.reset();
        expect(h.inner.camera.position.distanceTo(home)).toBeLessThan(1e-9);

        // Back to one model: the extra plates leave the scene.
        h.scene.show(one, stateOf(one));
        vi.advanceTimersByTime(50);
        expect(plates(h)).toHaveLength(1);
        expect([...resources(h.inner.scene).objects].filter((o) => (o as Mesh).material === h.inner.ground.material)).toHaveLength(1);
        expect(h.inner.gpuObjects).toHaveLength(1);
    });

    it("picks a block of the model behind by its index among all blocks", () => {
        const h = makeScene();
        h.scene.setActive(true);
        const all = layoutOfThree();
        h.scene.show(all, stateOf(all));
        vi.advanceTimersByTime(50);
        // A block of the second and of the third model: each is hit at the middle of its own top face.
        for (const slot of all.models.slice(1)) {
            const index = slot.first + Math.floor(slot.count / 2);
            const at = h.scene.screenPoint(index)!;
            expect(h.scene.hitAt(at.x, at.y)).toEqual({ kind: "block", index });
        }
    });
});
