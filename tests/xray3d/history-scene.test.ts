import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Vector2, type WebGLRenderer } from "three";
import { xrayFixtureEvents } from "../../scripts/xray-fixture-events.mjs";
import type { ObservatoryEvent } from "../../src/protocol/events";
import { focusOfMemoryPick, memoryFocusColumn } from "../../src/xray3d/readout";
import { buildHistory } from "../../src/xray3d/history";
import { layoutHistory } from "../../src/xray3d/historyLayout";
import { buildXray3dView } from "../../src/xray3d/model";
import { MemoryScene, type MemoryPalette, type SceneHit } from "../../src/xray3d/scene";
import type { FocusModel } from "../../src/focus/focus";
import { layoutModel } from "../../src/xray3d/layout";
import { tensorModel, transformer } from "./support";

// Node environment: a canvas, a renderer and requestAnimationFrame stand in for the browser (as in scene.test.ts).
// Real WebGL drawing is covered by e2e/xray3d-history.spec.ts.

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
    fault: "#a855f7",
    flash: "#e6edf7",
    selected: "#ffffff",
    hover: "#e6edf7",
    gpuFill: "#3b82f6",
    gpuShell: "#3a4d6b",
};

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
    const cells: ({ row: number; slot: number } | null)[] = [];
    const hovers: (SceneHit | null)[] = [];
    const scene = new MemoryScene(renderer as unknown as WebGLRenderer, PALETTE, {
        reducedMotion: false,
        onPick: (i) => picks.push(i),
        onPickCell: (c) => cells.push(c),
        onHover: (hit) => hovers.push(hit),
    });
    return { scene, canvas, picks, cells, hovers };
}

beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("window", { devicePixelRatio: 1 });
    vi.stubGlobal("requestAnimationFrame", (cb: (t: number) => void) => setTimeout(() => cb(performance.now()), 16) as unknown as number);
    vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

// SYNTHETIC: the synthetic X-ray session of scripts/xray-fixture-events.mjs.
const events = xrayFixtureEvents({ ticks: 40 }) as ObservatoryEvent[];
const model = buildXray3dView(events).models[0]!;
const history = buildHistory(events, model);
const layout = layoutHistory(history);
const NONE = { selected: null, linkedSlot: null };

describe("the History view of the scene", () => {
    it("leaves the map's layout, buffers and counters alone while the view is switched back and forth", () => {
        const { scene } = makeScene();
        scene.setActive(true);
        const map = layoutModel(tensorModel(transformer(12, 9)), []);
        scene.show(map, { tones: new Int8Array(map.blocks.length).fill(4), faulted: [], gpuFill: [] });
        const before = { ...scene.stats };
        const blocks = scene.instanceCounts.blocks;
        for (let i = 0; i < 5; i += 1) {
            scene.setView("history");
            scene.showHistory(layout, NONE);
            scene.setView("map");
        }
        expect(scene.stats).toEqual(before);
        expect(scene.instanceCounts.blocks).toBe(blocks);
        expect(scene.currentView).toBe("map");
        expect(scene.historyStats.layouts).toBe(1);
        expect(scene.historyStats.allocations).toBe(2);
    });

    it("makes nothing and writes no colour for 100 updates of the same layout, and does not animate", () => {
        const { scene } = makeScene();
        scene.setActive(true);
        scene.setView("history");
        scene.showHistory(layout, NONE);
        const first = scene.historyStats;
        expect(first).toEqual({ allocations: 2, layouts: 1, colorWrites: layout.cells.length });
        for (let i = 0; i < 100; i += 1) {
            scene.showHistory(layout, { selected: { row: i % 40, slot: i % 12 }, linkedSlot: i % 12 });
            vi.advanceTimersByTime(20);
        }
        expect(scene.historyStats).toEqual(first);
        expect(scene.animating).toBe(false);
        expect(scene.historyMarks).toBe(layout.ticks.length);
        expect(scene.historyTones).toEqual(layout.cells.map((c) => c.tone));
    });

    it("does not run the render loop for the map's faulting blocks while History is drawn", () => {
        const { scene } = makeScene();
        scene.setActive(true);
        const map = layoutModel(tensorModel(transformer(2, 9)), []);
        scene.show(map, { tones: new Int8Array(map.blocks.length).fill(1), faulted: [3], gpuFill: [] });
        expect(scene.animating).toBe(true);
        scene.setView("history");
        scene.showHistory(layout, NONE);
        expect(scene.animating).toBe(false);
        scene.setView("map");
        expect(scene.animating).toBe(true);
    });

    it("picks the cell under the pointer, and says so for empty space", () => {
        const { scene, cells } = makeScene();
        scene.setActive(true);
        scene.setView("history");
        scene.showHistory(layout, NONE);
        const point = scene.cellScreenPoint(39, 5)!;
        expect(point).not.toBeNull();
        const hit = scene.hitAt(point.x, point.y);
        expect(hit).toEqual({ kind: "cell", row: 39, slot: 5 });
        expect(scene.hitAt(1, 1)).toBeNull();
        expect(cells).toEqual([]);
    });

    it("frames the surface once: another history of the same model and slot count does not move the camera", () => {
        const { scene } = makeScene();
        scene.setActive(true);
        scene.setView("history");
        scene.showHistory(layout, NONE);
        const camera = (scene as unknown as { camera: { position: { toArray(): number[] } } }).camera;
        const at = camera.position.toArray();
        const longer = layoutHistory(buildHistory(xrayFixtureEvents({ ticks: 120 }) as ObservatoryEvent[], model));
        scene.showHistory(longer, NONE);
        expect(camera.position.toArray()).toEqual(at);
        expect(scene.historyStats.layouts).toBe(2);
    });
});

describe("a cell pick and the focus", () => {
    const loaded: FocusModel[] = [{ node: "host", synthetic: false, instance: null, modelInstanceId: null, name: "llama-x" }];
    const linked = { ...model, siModel: "llama-x", node: "host" };
    const unlinked = { ...model, siModel: null, node: "host" };

    it("sets {model, layer} for a linked model file and nothing for an unlinked one", () => {
        const focus = focusOfMemoryPick({ model: linked, synthetic: false }, { layer: 4 }, loaded);
        expect(focus).toMatchObject({ model: { name: "llama-x" }, layer: 4, from: "memory" });
        expect(focusOfMemoryPick({ model: unlinked, synthetic: false }, { layer: 4 }, loaded)).toBeNull();
    });

    it("finds a focus layer's column, and says why when there is none", () => {
        const side = { model: linked, synthetic: false };
        const at = (layer: number | null, h = history) => memoryFocusColumn({ model: loaded[0]!, layer, from: "inference" }, loaded, [side], [linked], h);
        expect(at(3)).toMatchObject({ slot: 3, target: { kind: "layer", from: 3, to: 3 } });
        expect(at(null)).toMatchObject({ slot: null, target: { kind: "model" } });
        expect(at(40)).toMatchObject({ slot: null, target: { kind: "no-layer", layers: 12 } });
        expect(at(3, { ...history, key: "another" })).toMatchObject({ slot: null, target: { kind: "no-place" } });
        const away = memoryFocusColumn({ model: loaded[0]!, layer: 3, from: "inference" }, loaded, [{ model: unlinked, synthetic: false }], [unlinked], history);
        expect(away).toMatchObject({ slot: null, model: null, target: { kind: "away" } });
    });
});
