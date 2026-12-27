import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BufferGeometry, Material, Vector2, type Mesh, type Object3D, type WebGLRenderer } from "three";
import { derivePipeline } from "../../src/inference3d/derive";
import { ollamaPoolFixture } from "../../src/inference3d/fixtures";
import type { PipelineModel, RequestEntity } from "../../src/inference3d/model";
import { InferenceScene, type ProjectedLabel, type ScenePalette } from "../../src/inference3d/scene";

// Node environment (no jsdom): minimal canvas, renderer and rAF stand-ins. The scene is observed through its
// three.js object graph and the renderer mock, so the tests hold for any in-place update strategy.

type Handler = (ev: unknown) => void;

class FakeCanvas {
    clientWidth = 800;
    clientHeight = 600;
    style: Record<string, string> = {};
    added: { type: string; fn: Handler }[] = [];
    removed: { type: string; fn: Handler }[] = [];
    rectCalls = 0;
    ownerDocument = { addEventListener: (): void => undefined, removeEventListener: (): void => undefined };
    addEventListener(type: string, fn: Handler): void {
        this.added.push({ type, fn });
    }
    removeEventListener(type: string, fn: Handler): void {
        this.removed.push({ type, fn });
    }
    getBoundingClientRect() {
        this.rectCalls += 1;
        return { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 };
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

const PALETTE: ScenePalette = {
    text: "#ffffff",
    muted: "#888888",
    border: "#333333",
    surface: "#111111",
    primary: "#3B82F6",
    cyan: "#22D3EE",
    purple: "#A855F7",
    success: "#10B981",
    warning: "#F59E0B",
    error: "#EF4444",
    selected: "#FFFFFF",
};

interface Harness {
    scene: InferenceScene;
    canvas: FakeCanvas;
    renderer: ReturnType<typeof fakeRenderer>;
    frames: ProjectedLabel[][];
    root(): Object3D;
}

function makeScene(opts: { reducedMotion?: boolean; onFrame?: boolean } = {}): Harness {
    const canvas = new FakeCanvas();
    const renderer = fakeRenderer(canvas);
    const frames: ProjectedLabel[][] = [];
    const scene = new InferenceScene(renderer as unknown as WebGLRenderer, PALETTE, {
        reducedMotion: opts.reducedMotion ?? false,
        onPick: () => undefined,
        onFrame: opts.onFrame ? (l) => frames.push(l) : undefined,
    });
    return { scene, canvas, renderer, frames, root: () => (scene as unknown as { root: Object3D }).root };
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

function baseModel(): PipelineModel {
    return derivePipeline(ollamaPoolFixture());
}

function withExtraRequest(model: PipelineModel, id: string): PipelineModel {
    const proto = model.requests[0]!;
    const extra: RequestEntity = { ...proto, id };
    return { ...model, requests: [...model.requests, extra] };
}

let geometryDispose: ReturnType<typeof vi.spyOn>;
let materialDispose: ReturnType<typeof vi.spyOn>;
let disposed: { geometries: Set<unknown>; materials: Set<unknown> };

beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("window", { devicePixelRatio: 1 });
    vi.stubGlobal("requestAnimationFrame", (cb: (t: number) => void) => setTimeout(() => cb(performance.now()), 16) as unknown as number);
    vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
    disposed = { geometries: new Set(), materials: new Set() };
    geometryDispose = vi.spyOn(BufferGeometry.prototype, "dispose").mockImplementation(function (this: BufferGeometry) {
        disposed.geometries.add(this);
    });
    materialDispose = vi.spyOn(Material.prototype, "dispose").mockImplementation(function (this: Material) {
        disposed.materials.add(this);
    });
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe("3D scene GPU churn: in-place update (3D-1)", () => {
    it("keeps every geometry and material and disposes none when the entity set is unchanged", () => {
        const h = makeScene();
        h.scene.setActive(true);
        const model = baseModel();
        h.scene.update(model, null);
        const first = resources(h.root());
        expect(first.objects.size).toBeGreaterThan(5);
        geometryDispose.mockClear();
        materialDispose.mockClear();
        const { tokenRidgeSources: _sources, tokenRidgeFacts: _facts, ...cloneableCore } = model;
        void _sources;
        void _facts;
        for (let i = 0; i < 20; i++) {
            h.scene.update(structuredClone(cloneableCore), null);
            vi.advanceTimersByTime(250);
        }
        const after = resources(h.root());
        const newGeometries = [...after.geometries].filter((g) => !first.geometries.has(g));
        const newMaterials = [...after.materials].filter((m) => !first.materials.has(m));
        expect(newGeometries.length).toBe(0);
        expect(newMaterials.length).toBe(0);
        expect(geometryDispose).not.toHaveBeenCalled();
        expect(materialDispose).not.toHaveBeenCalled();
    });

    it("adds only the new entity's objects and leaves every existing object in place", () => {
        const h = makeScene();
        h.scene.setActive(true);
        const model = baseModel();
        h.scene.update(model, null);
        const before = resources(h.root());
        h.scene.update(withExtraRequest(model, "request:extra-added"), null);
        vi.advanceTimersByTime(250);
        const after = resources(h.root());
        for (const o of before.objects) {
            expect(after.objects.has(o)).toBe(true);
        }
        const addedObjects = [...after.objects].filter((o) => !before.objects.has(o));
        expect(addedObjects.length).toBe(1);
        expect(addedObjects[0]!.userData.entityId).toBe("request:extra-added");
        expect([...after.geometries].filter((g) => !before.geometries.has(g)).length).toBe(0);
        expect([...after.materials].filter((m) => !before.materials.has(m)).length).toBeLessThanOrEqual(1);
        expect(disposed.geometries.size).toBe(0);
        expect(disposed.materials.size).toBe(0);
    });

    it("removes a vanished entity and disposes exactly the resources nothing references any more", () => {
        const h = makeScene();
        h.scene.setActive(true);
        const model = withExtraRequest(baseModel(), "request:extra-removed");
        h.scene.update(model, null);
        vi.advanceTimersByTime(250);
        const before = resources(h.root());
        const gone = [...before.objects].find((o) => o.userData.entityId === "request:extra-removed");
        expect(gone).toBeDefined();
        h.scene.update({ ...model, requests: model.requests.filter((r) => r.id !== "request:extra-removed") }, null);
        vi.advanceTimersByTime(250);
        const after = resources(h.root());
        expect(after.objects.has(gone!)).toBe(false);
        expect(after.objects.size).toBe(before.objects.size - 1);
        // Unreferenced resources are disposed; still-referenced (shared) ones are not.
        for (const g of before.geometries) {
            expect(disposed.geometries.has(g)).toBe(!after.geometries.has(g));
        }
        for (const m of before.materials) {
            expect(disposed.materials.has(m)).toBe(!after.materials.has(m));
        }
    });
});

describe("3D scene throttling and inactivity", () => {
    it("applies at most ~10 scene updates per second under a burst, and the last model still lands", () => {
        const h = makeScene();
        h.scene.setActive(true);
        let last = baseModel();
        let changes = 0;
        let prev = -1;
        for (let i = 0; i < 100; i++) {
            last = withExtraRequest(last, `request:burst-${i}`);
            h.scene.update(last, null);
            const n = resources(h.root()).objects.size;
            if (n !== prev) {
                changes += 1;
                prev = n;
            }
            vi.advanceTimersByTime(10);
        }
        // 100 updates over ~1 s: the scene may change at most once per 100 ms (plus the first).
        expect(changes).toBeLessThanOrEqual(11);
        vi.advanceTimersByTime(500);
        const ids = new Set([...resources(h.root()).objects].map((o) => o.userData.entityId));
        expect(ids.has("request:burst-99")).toBe(true);
    });

    it("does no scene work while inactive, and catches up when activated", () => {
        const h = makeScene();
        let m = baseModel();
        for (let i = 0; i < 10; i++) {
            m = withExtraRequest(m, `request:hidden-${i}`);
            h.scene.update(m, null);
            vi.advanceTimersByTime(250);
        }
        expect(resources(h.root()).objects.size).toBe(0);
        expect(h.renderer.render).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
        h.scene.setActive(true);
        vi.advanceTimersByTime(500);
        const ids = new Set([...resources(h.root()).objects].map((o) => o.userData.entityId));
        expect(ids.has("request:hidden-9")).toBe(true);
    });
});

describe("3D scene render loop (3D-2, 3D-3, 3D-4)", () => {
    it("draws at most once per frame even when requestRender and setActive(true) repeat", () => {
        const h = makeScene();
        h.scene.update(baseModel(), null);
        h.scene.setActive(true);
        vi.advanceTimersByTime(100);
        h.renderer.render.mockClear();
        for (let i = 0; i < 10; i++) {
            h.scene.requestRender();
            h.scene.setActive(true);
            vi.advanceTimersByTime(16);
        }
        expect(h.renderer.render.mock.calls.length).toBeLessThanOrEqual(10);
    });

    it("stops rendering when nothing animates", () => {
        const h = makeScene();
        h.scene.update(derivePipeline([]), null);
        h.scene.setActive(true);
        vi.advanceTimersByTime(1000);
        h.renderer.render.mockClear();
        vi.advanceTimersByTime(2000);
        expect(h.renderer.render.mock.calls.length).toBeLessThanOrEqual(2);
    });

    it("does not read the canvas rect per frame or per label", () => {
        const h = makeScene({ reducedMotion: true, onFrame: true });
        h.scene.update(baseModel(), null);
        h.scene.setActive(true);
        h.canvas.rectCalls = 0;
        for (let i = 0; i < 10; i++) {
            h.scene.requestRender();
            vi.advanceTimersByTime(20);
        }
        expect(h.frames.length).toBeGreaterThanOrEqual(5);
        expect(h.frames[0]!.length).toBeGreaterThan(3);
        expect(h.canvas.rectCalls).toBeLessThanOrEqual(2);
    });
});

describe("3D scene teardown and context loss (3D-5)", () => {
    it("dispose forces context loss and removes every canvas listener it added", () => {
        const h = makeScene();
        h.scene.update(baseModel(), null);
        h.scene.dispose();
        expect(h.renderer.forceContextLoss).toHaveBeenCalled();
        const own = h.canvas.added.filter((a) => a.type === "wheel" || a.type === "pointerdown" || a.type === "pointerup" || a.type.startsWith("webglcontext"));
        expect(own.length).toBeGreaterThanOrEqual(5);
        for (const a of own) {
            expect(h.canvas.removed.some((r) => r.type === a.type && r.fn === a.fn)).toBe(true);
        }
    });

    it("handles webglcontextlost by preventing default and not drawing, and resumes on restore", () => {
        const h = makeScene();
        h.scene.update(baseModel(), null);
        h.scene.setActive(true);
        const lost = h.canvas.handlers("webglcontextlost");
        const restored = h.canvas.handlers("webglcontextrestored");
        expect(lost.length).toBe(1);
        expect(restored.length).toBe(1);
        const preventDefault = vi.fn();
        lost[0]!({ preventDefault });
        expect(preventDefault).toHaveBeenCalled();
        h.renderer.render.mockClear();
        h.scene.requestRender();
        vi.advanceTimersByTime(200);
        expect(h.renderer.render).not.toHaveBeenCalled();
        restored[0]!({});
        vi.advanceTimersByTime(200);
        expect(h.renderer.render).toHaveBeenCalled();
    });
});
