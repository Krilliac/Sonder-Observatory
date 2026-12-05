/**
 * Token alternatives in the three.js scene: the pipeline view draws the
 * pipeline's own bars (its newest token with alternatives) and nothing of the
 * ridge; the ridge view, which the scene is handed as rows and a label, draws
 * every row, marks the sampled candidates and the selected row, and is a jump
 * cut. Which view is shown is not the scene's decision (`ridgeView`, tested in
 * token-ridge.test.ts); tests/inference3d/pipeline-parity.test.ts holds the
 * pipeline view to the rule it had before the ridge. Node
 * environment (no jsdom), with the canvas, renderer and rAF stand-ins of tests/inference3d/scene-churn.test.ts; the scene is observed
 * through its three.js object graph.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Vector2, Vector3, type LineSegments, type Mesh, type MeshStandardMaterial, type Object3D, type PerspectiveCamera, type WebGLRenderer } from "three";
import { derivePipeline } from "../../src/inference3d/derive";
import { deepSyntheticFixture, ollamaPoolFixture, tokenRidgeFixture } from "../../src/inference3d/fixtures";
import { TOKEN_RIDGE_ROWS, type PipelineModel, type TokenCandidates, type TokenRidgeRow } from "../../src/inference3d/model";
import { placeProjectedLabels } from "../../src/inference3d/panelViews";
import {
    InferenceScene,
    layoutScene,
    PLANE_DEPTH,
    RIDGE_BAR_HEIGHT,
    RIDGE_ROW_STEP,
    ridgeBlock,
    ridgeCell,
    type ProjectedLabel,
    type RidgeViewInput,
    type ScenePalette,
} from "../../src/inference3d/scene";
import { chooseTokenRidge, ridgeRowTone, ridgeWords, ridgeWordsInput, TOKEN_RIDGE_COLUMNS, tokenRidgeRowId } from "../../src/inference3d/tokenRidge";

class FakeCanvas {
    clientWidth = 800;
    clientHeight = 600;
    style: Record<string, string> = {};
    ownerDocument = { addEventListener: (): void => undefined, removeEventListener: (): void => undefined };
    addEventListener(): void {}
    removeEventListener(): void {}
    getBoundingClientRect() {
        return { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 };
    }
    setPointerCapture(): void {}
    releasePointerCapture(): void {}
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
        // Like the real renderer, a render brings the camera's world matrix up to date; the labels are projected with it.
        render: vi.fn((_scene: Object3D, camera: PerspectiveCamera) => camera.updateMatrixWorld()),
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

/** Stand-in for the label layer and its spans: only what `placeProjectedLabels` and `h` use. */
class FakeLabel {
    className = "";
    textContent = "";
    children: FakeLabel[] = [];
    private parent: FakeLabel | null = null;
    setAttribute(): void {}
    append(...items: FakeLabel[]): void {
        for (const item of items) {
            item.parent = this;
            this.children.push(item);
        }
    }
    replaceChildren(...items: FakeLabel[]): void {
        this.children = [];
        this.append(...items);
    }
    remove(): void {
        if (this.parent) {
            this.parent.children = this.parent.children.filter((c) => c !== this);
            this.parent = null;
        }
    }
    /** A probe of a layer label: any size that is not zero counts as measured. */
    getBoundingClientRect() {
        return { width: 12, height: 15 };
    }
}

interface Harness {
    scene: InferenceScene;
    frames: ProjectedLabel[][];
    root(): Object3D;
    camera(): PerspectiveCamera;
}

function makeScene(): Harness {
    const frames: ProjectedLabel[][] = [];
    const scene = new InferenceScene(fakeRenderer(new FakeCanvas()) as unknown as WebGLRenderer, PALETTE, {
        reducedMotion: true,
        onPick: () => undefined,
        onFrame: (labels) => frames.push(labels),
    });
    const inner = scene as unknown as { root: Object3D; camera: PerspectiveCamera };
    return { scene, frames, root: () => inner.root, camera: () => inner.camera };
}

interface Bar {
    object: Mesh;
    entityId: string;
}

/** The token alternatives' bar meshes: meshes whose pick target is a token entity. */
function bars(root: Object3D): Bar[] {
    return root.children
        .filter((o) => (o as Mesh).isMesh === true && typeof o.userData.entityId === "string" && (o.userData.entityId as string).startsWith("tok:"))
        .map((o) => ({ object: o as Mesh, entityId: o.userData.entityId as string }));
}

/** Caps on sampled candidates' bars, tagged with the ridge row they belong to. */
function lids(root: Object3D): Mesh[] {
    return root.children.filter((o) => (o as Mesh).isMesh === true && typeof o.userData.ridgeRow === "string") as Mesh[];
}

function selectionCaps(root: Object3D): Mesh[] {
    return root.children.filter((o) => o.userData.selectionCap === true) as Mesh[];
}

/** The token the pipeline view draws bars for: the newest token entry that has alternatives (the rule before the ridge). */
function pipelineToken(model: PipelineModel): TokenCandidates {
    return [...model.tokens].reverse().find((t) => t.alternatives && t.alternatives.length > 0)!;
}

/** The "Token alternatives" view as the panel hands it to the scene: the rows and the finished label. */
function ridgeOf(model: PipelineModel, rows?: readonly TokenRidgeRow[]): RidgeViewInput {
    const words = ridgeWords(ridgeWordsInput(model, chooseTokenRidge(model, null), "ridge", null, true));
    return { rows: rows ?? model.tokenRidge, label: words.sceneLabel };
}

function show(h: Harness, model: PipelineModel, selected: string | null = null, ridge: RidgeViewInput | null = null): void {
    h.scene.setActive(true);
    h.scene.update(model, selected, ridge);
    vi.advanceTimersByTime(250);
}

function showRidge(h: Harness, model: PipelineModel, selected: string | null = null, rows?: readonly TokenRidgeRow[]): void {
    show(h, model, selected, ridgeOf(model, rows));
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

describe("token ridge: geometry of the ridge view", () => {
    const block = ridgeBlock(20);

    it("runs candidates left to right, stands bars on one floor with the probability as their height, and puts older tokens further back", () => {
        const first = ridgeCell(block, 0, 0, 0.5);
        const second = ridgeCell(block, 0, 1, 0.25);
        expect(second.x).toBeGreaterThan(first.x + first.w / 2 + second.w / 2);
        expect(first.h).toBe(0.5 * RIDGE_BAR_HEIGHT);
        expect(second.h).toBe(0.25 * RIDGE_BAR_HEIGHT);
        expect(first.y - first.h / 2).toBeCloseTo(block.base, 10);
        expect(second.y - second.h / 2).toBeCloseTo(block.base, 10);
        expect(first.z).toBe(block.zFront);
        const older = ridgeCell(block, 1, 0, 0.5);
        expect(first.z - older.z).toBeCloseTo(RIDGE_ROW_STEP, 10);
        // Clear space between two rows.
        expect(RIDGE_ROW_STEP - first.d).toBeGreaterThan(0.05);
        // A probability of 0 still leaves a sliver to pick.
        expect(ridgeCell(block, 0, 0, 0).h).toBeGreaterThan(0);
    });

    it("holds 32 rows and 5 candidates inside the block", () => {
        const last = ridgeCell(block, TOKEN_RIDGE_ROWS - 1, TOKEN_RIDGE_COLUMNS - 1, 1);
        expect(last.x + last.w / 2).toBeLessThanOrEqual(block.x0 + block.width);
        expect(last.y + last.h / 2).toBeCloseTo(block.base + block.height, 10);
        expect(last.z - last.d / 2).toBeGreaterThanOrEqual(block.zFront - block.depth - 1e-9);
        expect(block.x0).toBeGreaterThan(20);
    });
});

describe("token alternatives: pipeline view (the default)", () => {
    it("draws a single token exactly as the bars of the latest token: place, size and material", () => {
        // One generated token per request.
        const model = derivePipeline(deepSyntheticFixture(2, 1));
        const latest = pipelineToken(model);
        const alternatives = latest.alternatives!;
        const h = makeScene();
        show(h, model);
        const layout = layoutScene(model);
        const halfH = Math.max(4.5, layout.height + 1.2) / 2;
        const outputX = layout.stageX.output!;
        const drawn = bars(h.root());
        expect(drawn).toHaveLength(Math.min(5, alternatives.length));
        drawn.forEach((bar, i) => {
            const len = Math.max(0.05, alternatives[i]!.probability * 3);
            expect(bar.entityId).toBe(latest.id);
            expect(bar.object.scale.toArray()).toEqual([len, 0.28, 0.28]);
            expect(bar.object.position.x).toBeCloseTo(outputX + 1.2 + len / 2, 10);
            expect(bar.object.position.y).toBeCloseTo(halfH - 0.6 - i * 0.45, 10);
            expect(bar.object.position.z).toBeCloseTo(PLANE_DEPTH / 2 - 0.6, 10);
            const material = bar.object.material as MeshStandardMaterial;
            expect(material.opacity).toBe(1);
            expect(material.transparent).toBe(false);
            expect(`#${material.color.getHexString()}`).toBe(PALETTE.warning.toLowerCase());
            expect(bar.object.userData.pickPriority).toBe(2);
        });
        expect(new Set(drawn.map((b) => b.object.material)).size).toBe(1);
        expect(lids(h.root())).toHaveLength(0);
    });

    it("draws only the pipeline's own token although the ridge has 32 rows: no ridge row has meshes, and no bar is marked", () => {
        const model = derivePipeline(tokenRidgeFixture());
        expect(model.tokenRidge).toHaveLength(32);
        const latest = pipelineToken(model);
        const h = makeScene();
        show(h, model);
        const drawn = bars(h.root());
        expect(drawn).toHaveLength(Math.min(5, latest.alternatives!.length));
        expect(new Set(drawn.map((b) => b.entityId))).toEqual(new Set([latest.id]));
        expect(lids(h.root())).toHaveLength(0);
        expect(h.scene.ridgeDrawn).toEqual({ view: "pipeline", rows: 1, bars: drawn.length, sampled: 0, tones: [PALETTE.warning] });
        // An older row selected from the table has nothing in this view to mark.
        h.scene.setSelected(tokenRidgeRowId(model.tokenRidge[10]!));
        expect(h.scene.screenPoint(tokenRidgeRowId(model.tokenRidge[10]!))).toBeNull();
        expect(selectionCaps(h.root())).toHaveLength(0);
    });

    it("draws no bars when the recording has no candidates events", () => {
        const model = derivePipeline(ollamaPoolFixture());
        const h = makeScene();
        show(h, model);
        expect(bars(h.root())).toHaveLength(0);
        expect(h.scene.ridgeDrawn).toEqual({ view: "pipeline", rows: 0, bars: 0, sampled: 0, tones: [] });
        expect(h.scene.ridgeScreenBox()).toBeNull();
    });

    it("picks the pipeline's token at its bars' screen point", () => {
        const model = derivePipeline(tokenRidgeFixture());
        const h = makeScene();
        show(h, model);
        h.camera().updateMatrixWorld();
        const front = pipelineToken(model).id;
        const at = h.scene.screenPoint(front);
        expect(at).not.toBeNull();
        expect(h.scene.pickAt(at!.x, at!.y)).toBe(front);
    });
});

describe("token alternatives: ridge view", () => {
    it("draws 32 rows for 40 tokens as standing bars: opaque, toned by age, newest in front", () => {
        const model = derivePipeline(tokenRidgeFixture());
        const h = makeScene();
        showRidge(h, model);
        const drawn = bars(h.root());
        const expected = model.tokenRidge.reduce((n, r) => n + Math.min(TOKEN_RIDGE_COLUMNS, r.probabilities.length), 0);
        expect(drawn).toHaveLength(expected);
        const block = ridgeBlock(layoutScene(model).stageX.output!);
        const byRow = new Map<string, Mesh[]>();
        for (const bar of drawn) {
            byRow.set(bar.entityId, [...(byRow.get(bar.entityId) ?? []), bar.object]);
            const material = bar.object.material as MeshStandardMaterial;
            expect(material.transparent).toBe(false);
            expect(material.opacity).toBe(1);
            // Standing on the floor.
            expect(bar.object.position.y - bar.object.scale.y / 2).toBeCloseTo(block.base, 10);
            expect(bar.object.userData.pickPriority).toBe(1);
        }
        expect(byRow.size).toBe(32);
        const ids = model.tokenRidge.map(tokenRidgeRowId);
        ids.forEach((id, r) => {
            const back = ids.length - 1 - r;
            const row = model.tokenRidge[r]!;
            const meshes = byRow.get(id)!;
            meshes.forEach((mesh, i) => {
                const cell = ridgeCell(block, back, i, row.probabilities[i]!);
                expect(mesh.position.toArray()).toEqual([cell.x, cell.y, cell.z]);
                expect(mesh.scale.toArray()).toEqual([cell.w, cell.h, cell.d]);
                expect(`#${(mesh.material as MeshStandardMaterial).color.getHexString()}`).toBe(ridgeRowTone(PALETTE.warning, PALETTE.surface, back).toLowerCase());
            });
        });
        const stats = h.scene.ridgeDrawn;
        expect(stats.view).toBe("ridge");
        expect(stats.rows).toBe(32);
        expect(stats.bars).toBe(expected);
        expect(stats.tones).toEqual(model.tokenRidge.map((_, r) => ridgeRowTone(PALETTE.warning, PALETTE.surface, 31 - r)));
        expect(new Set(stats.tones).size).toBe(32);
        expect(stats.tones.at(-1)).toBe(PALETTE.warning);
    });

    it("marks the sampled candidate of each row that has a rank among the five drawn, and none when ids are absent", () => {
        const model = derivePipeline(tokenRidgeFixture());
        const h = makeScene();
        showRidge(h, model);
        const ranked = model.tokenRidge.filter((r) => r.sampledRank !== null && r.sampledRank < TOKEN_RIDGE_COLUMNS);
        expect(ranked.length).toBeGreaterThan(0);
        expect(ranked.length).toBeLessThan(model.tokenRidge.length);
        expect(lids(h.root()).map((o) => o.userData.ridgeRow as string).sort()).toEqual(ranked.map(tokenRidgeRowId).sort());
        expect(h.scene.ridgeDrawn.sampled).toBe(ranked.length);
        // A cap sits on top of its bar.
        const block = ridgeBlock(layoutScene(model).stageX.output!);
        const newest = model.tokenRidge.at(-1)!;
        const lid = lids(h.root()).find((o) => o.userData.ridgeRow === tokenRidgeRowId(newest))!;
        const cell = ridgeCell(block, 0, newest.sampledRank!, newest.probabilities[newest.sampledRank!]!);
        expect(lid.position.x).toBe(cell.x);
        expect(lid.position.y).toBeGreaterThan(cell.y + cell.h / 2);

        const noIdsRequest = model.requests.find((r) => r.requestId === "req-ridge-noids")!;
        const noIds = chooseTokenRidge(model, noIdsRequest.id).rows;
        expect(noIds.length).toBeGreaterThan(1);
        showRidge(h, model, null, noIds);
        expect(h.scene.ridgeDrawn.view).toBe("ridge");
        expect(lids(h.root())).toHaveLength(0);
        expect(h.scene.ridgeDrawn.sampled).toBe(0);
        expect(new Set(bars(h.root()).map((b) => b.entityId))).toEqual(new Set(noIds.map(tokenRidgeRowId)));
    });

    it("marks no bar when the sampled candidate's rank is beyond the five drawn", () => {
        const model = derivePipeline(tokenRidgeFixture());
        const wide = model.tokenRidge.map((row) => ({ ...row, probabilities: [0.3, 0.2, 0.15, 0.1, 0.08, 0.06, 0.04], sampledRank: 5 }));
        const h = makeScene();
        showRidge(h, model, null, wide);
        expect(bars(h.root())).toHaveLength(32 * TOKEN_RIDGE_COLUMNS);
        expect(lids(h.root())).toHaveLength(0);
    });

    it("is a jump cut: the camera is placed at once on entering, and back at the pipeline framing on Reset view", () => {
        const model = derivePipeline(tokenRidgeFixture());
        const h = makeScene();
        show(h, model);
        const pipelineAt = h.camera().position.clone();
        h.scene.update(model, null, ridgeOf(model));
        // No frame has run since the call: the camera already stands at the ridge framing.
        const ridgeAt = h.camera().position.clone();
        expect(ridgeAt.distanceTo(pipelineAt)).toBeGreaterThan(5);
        expect(h.scene.ridgeDrawn.view).toBe("ridge");
        // From the front right and above: candidates run left to right, the newest row is nearest.
        const block = ridgeBlock(layoutScene(model).stageX.output!);
        expect(ridgeAt.x).toBeGreaterThan(block.x0 + block.width / 2);
        expect(ridgeAt.y).toBeGreaterThan(block.base + block.height);
        expect(ridgeAt.z).toBeGreaterThan(block.zFront);
        vi.advanceTimersByTime(250);
        expect(h.camera().position.distanceTo(ridgeAt)).toBe(0);
        // "Reset view" as the panel does it: the scene's own reset, then the pipeline view.
        h.scene.reset();
        h.scene.update(model, null, null);
        vi.advanceTimersByTime(250);
        expect(h.scene.ridgeDrawn.view).toBe("pipeline");
        expect(h.camera().position.distanceTo(pipelineAt)).toBeLessThan(1e-9);
        // The bars beside Output are back, and they are the pipeline's own token's.
        expect(new Set(bars(h.root()).map((b) => b.entityId))).toEqual(new Set([pipelineToken(model).id]));
    });

    it("keeps the camera where the user put it while the ridge view stays, and draws the pipeline's bars in neither row", () => {
        const model = derivePipeline(tokenRidgeFixture());
        const h = makeScene();
        showRidge(h, model);
        h.scene.nudge("left");
        const moved = h.camera().position.clone();
        showRidge(h, model);
        expect(h.camera().position.distanceTo(moved)).toBeLessThan(1e-9);
        // No horizontal pipeline bar (0.28 thick) is among the ridge's standing bars.
        expect(bars(h.root()).every((b) => b.object.userData.pickPriority === 1)).toBe(true);
    });

    it("labels the block with its request, and drops the label in the pipeline view", () => {
        const model = derivePipeline(tokenRidgeFixture());
        const h = makeScene();
        showRidge(h, model);
        const label = h.frames.at(-1)!.find((l) => l.kind === "ridge");
        // The id carries the text, so the label layer never keeps a text under an id that now means another one.
        expect(label).toMatchObject({ id: "ridge:Token alternatives · request req-ridge-ids", text: "Token alternatives · request req-ridge-ids" });
        // The label is the text the scene was given, whatever it is.
        show(h, model, null, { rows: model.tokenRidge, label: "a label made elsewhere" });
        expect(h.frames.at(-1)!.find((l) => l.kind === "ridge")).toMatchObject({ id: "ridge:a label made elsewhere", text: "a label made elsewhere" });
        show(h, model);
        expect(h.frames.at(-1)!.some((l) => l.kind === "ridge")).toBe(false);
    });

    it("the label layer shows the label of the rows shown now, also when nothing else about the labels changed", () => {
        // The labels are placed by `placeProjectedLabels`, which does nothing while its stamp (the selection, and each
        // label's id, rounded place and visibility) is unchanged. So this runs the scene's labels through it twice.
        vi.stubGlobal("document", { createElement: () => new FakeLabel() });
        const model = derivePipeline(tokenRidgeFixture());
        const h = makeScene();
        const layer = new FakeLabel();
        const place = (labels: ProjectedLabel[], stamp: string) => placeProjectedLabels(layer as unknown as HTMLElement, labels, stamp, null);
        const shown = () => layer.children.filter((c) => c.className.split(" ").includes("i3d-label-ridge")).map((c) => c.textContent);
        const placeOf = (labels: ProjectedLabel[]) => labels.filter((l) => l.kind === "ridge").map((l) => [Math.round(l.x), Math.round(l.y), l.visible]);

        showRidge(h, model);
        const first = h.frames.at(-1)!;
        const stamp = place(first, "");
        expect(stamp, "the labels were measured, so the stamp is kept").not.toBe("");
        expect(shown()).toEqual(["Token alternatives · request req-ridge-ids"]);

        // The same rows under another label: the label stays where it was, and nothing else moves.
        show(h, model, null, { rows: model.tokenRidge, label: "Token alternatives · request another" });
        const second = h.frames.at(-1)!;
        expect(placeOf(second)).toEqual(placeOf(first));
        expect(placeOf(second)).toEqual([[expect.any(Number), expect.any(Number), true]]);
        place(second, stamp);
        expect(shown()).toEqual(["Token alternatives · request another"]);
    });

    it("marks a selected row with a frame around that row only and a block at each end, apart from the sampled marks", () => {
        const model = derivePipeline(tokenRidgeFixture());
        const h = makeScene();
        showRidge(h, model);
        const picked = model.tokenRidge[20]!;
        const id = tokenRidgeRowId(picked);
        h.scene.setSelected(id);
        const block = ridgeBlock(layoutScene(model).stageX.output!);
        const z = ridgeCell(block, 31 - 20, 0, 0).z;
        const caps = selectionCaps(h.root());
        expect(caps).toHaveLength(2);
        for (const cap of caps) {
            expect(cap.position.z).toBeCloseTo(z, 10);
            // Outside the bars, at either end of the row.
            expect(cap.position.x < block.x0 || cap.position.x > block.x0 + block.width).toBe(true);
        }
        const frame = (h.scene as unknown as { selectionMarker: LineSegments }).selectionMarker;
        expect(frame.position.z).toBeCloseTo(z, 10);
        // It ends before the neighbouring rows begin.
        expect(frame.scale.z / 2).toBeLessThan(RIDGE_ROW_STEP - ridgeCell(block, 0, 0, 0).d / 2);
        expect(frame.scale.x).toBeGreaterThanOrEqual(block.width);
        // The same marks follow the selection, and go when it is cleared.
        h.scene.setSelected(tokenRidgeRowId(model.tokenRidge[5]!));
        expect(selectionCaps(h.root())).toHaveLength(2);
        expect(selectionCaps(h.root())[0]!.position.z).toBeCloseTo(ridgeCell(block, 31 - 5, 0, 0).z, 10);
        h.scene.setSelected(null);
        expect(selectionCaps(h.root())).toHaveLength(0);
    });

    it("reuses the same objects when the ridge moves on by one token", () => {
        const events = tokenRidgeFixture();
        const full = derivePipeline(events);
        // The cursor one token earlier: still 32 rows, each one token older.
        const earlier = derivePipeline(events, { nowNs: events.find((e) => e.event_id === full.tokenRidge.at(-2)!.candidatesEventId)!.mono_ns });
        expect(earlier.tokenRidge).toHaveLength(32);
        const h = makeScene();
        showRidge(h, earlier);
        const before = new Set(bars(h.root()).map((b) => b.object));
        showRidge(h, full);
        const after = bars(h.root()).map((b) => b.object);
        // Rows differ in how many candidates they have, so a few objects may come or go; the rest are kept.
        expect(after.filter((o) => before.has(o)).length).toBeGreaterThan(after.length - 2 * TOKEN_RIDGE_COLUMNS);
    });

    it("lets the nearer of an output point and a ridge bar be picked: a bar behind a point does not win", () => {
        // Without requests and KV pools nothing else that can be picked is near the ray.
        const model = { ...derivePipeline(tokenRidgeFixture()), requests: [], kvPools: [] };
        const h = makeScene();
        showRidge(h, model);
        const chunk = h.root().children.find((o) => typeof o.userData.entityId === "string" && (o.userData.entityId as string).startsWith("chunk:"))!;
        expect(chunk).toBeDefined();
        const bar = bars(h.root()).find((b) => b.entityId === tokenRidgeRowId(model.tokenRidge[20]!))!.object;
        // Look from behind the point straight at the bar's centre: the ray passes through both, the point first.
        const camera = h.camera();
        const away = new Vector3().subVectors(chunk.position, bar.position).normalize();
        camera.position.copy(chunk.position).addScaledVector(away, 3);
        camera.lookAt(bar.position);
        camera.updateMatrixWorld();
        const picked = h.scene.pickAt(400, 300);
        expect(picked).not.toBeNull();
        expect(picked!.startsWith("chunk:")).toBe(true);
        // The same ray from the other side meets the bar first.
        camera.position.copy(bar.position).addScaledVector(away, -3);
        camera.lookAt(chunk.position);
        camera.updateMatrixWorld();
        expect(h.scene.pickAt(400, 300)!.startsWith("tok:")).toBe(true);
    });

    it("gives the screen rectangle around the drawn bars", () => {
        const model = derivePipeline(tokenRidgeFixture());
        const h = makeScene();
        showRidge(h, model);
        const box = h.scene.ridgeScreenBox()!;
        expect(box).not.toBeNull();
        expect(box.right - box.left).toBeGreaterThan(100);
        expect(box.bottom - box.top).toBeGreaterThan(100);
        // The framing keeps the whole block inside the 800 x 600 canvas.
        expect(box.left).toBeGreaterThanOrEqual(0);
        expect(box.top).toBeGreaterThanOrEqual(0);
        expect(box.right).toBeLessThanOrEqual(800);
        expect(box.bottom).toBeLessThanOrEqual(600);
        // The framing is close (the bars take more than half of the canvas height) and leaves the strip of the
        // camera buttons at the top free.
        expect(box.bottom - box.top).toBeGreaterThan(300);
        expect(box.top).toBeGreaterThan(40);
        // Its front point lies on the newest row's first bar: picking there gives that row.
        h.camera().updateMatrixWorld();
        expect(h.scene.pickAt(box.front.x, box.front.y)).toBe(tokenRidgeRowId(model.tokenRidge.at(-1)!));
    });

    it("gives a front point on the pipeline's token's bars in the pipeline view too", () => {
        const model = derivePipeline(tokenRidgeFixture());
        const h = makeScene();
        show(h, model);
        h.camera().updateMatrixWorld();
        const box = h.scene.ridgeScreenBox()!;
        expect(h.scene.pickAt(box.front.x, box.front.y)).toBe(pipelineToken(model).id);
    });
});
