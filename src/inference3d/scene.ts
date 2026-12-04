/**
 * three.js scene of the 3D Inference view. Only this module (and the panel
 * that lazy-loads it) imports three, so three stays out of the main bundle.
 *
 * World axes: x = pipeline depth (stage planes), y = lanes (node x model,
 * nodes as bands), z = spread of requests inside a lane. Encodings are the
 * ones the panel legend lists; `layoutScene` is pure and unit-tested.
 */
import {
    AmbientLight,
    BoxGeometry,
    BufferGeometry,
    Color,
    DirectionalLight,
    DoubleSide,
    EdgesGeometry,
    Group,
    Line,
    LineBasicMaterial,
    LineSegments,
    Mesh,
    MeshBasicMaterial,
    MeshStandardMaterial,
    PerspectiveCamera,
    PlaneGeometry,
    Raycaster,
    Scene,
    SphereGeometry,
    Vector2,
    Vector3,
    WebGLRenderer,
    type Material,
    type Object3D,
} from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { streamLabel } from "./derive";
import { tupleKey } from "../query/identity";
import type { LayerEntity, PipelineModel, RequestEntity, StageId } from "./model";

// ------------------------------------------------------------------ layout

export const PLANE_DEPTH = 7;
const STAGE_GAP = 5;
const LAYER_GAP = 0.9;
const LANE_HEIGHT = 2.2;
const NODE_GAP = 1.4;
/** Age after which output events are fully faded (ms). */
export const CHUNK_FADE_MS = 8000;
/** Age over which finished requests fade to their floor opacity (ms). */
export const REQUEST_FADE_MS = 60000;

export interface PlaneSlot {
    /** Entity id: `stage:<id>` or the layer entity id. */
    id: string;
    stage: StageId;
    x: number;
    label: string;
    layer: number | null;
    /** Producer stream of a layer plane; null for stage planes. */
    stream: string | null;
}

export interface LaneSlot {
    key: string;
    y: number;
    label: string;
    nodeId: string;
}

export interface NodeBand {
    nodeId: string;
    yMin: number;
    yMax: number;
}

export interface SceneLayout {
    planes: PlaneSlot[];
    stageX: Partial<Record<StageId, number>>;
    lanes: LaneSlot[];
    bands: NodeBand[];
    height: number;
    xMin: number;
    xMax: number;
}

/** Positions of stage planes, layer planes, lanes and node bands. */
export function layoutScene(model: PipelineModel): SceneLayout {
    const planes: PlaneSlot[] = [];
    const stageX: SceneLayout["stageX"] = {};
    let x = 0;
    for (const s of model.stages) {
        if (s.id === "layers") {
            // One plane per layer entity: each producer stream keeps its own run of
            // layer planes (in layer order, one gap between streams), so layers that
            // two streams both report are not merged into one plane.
            const streams = [...new Set(model.layers.map((l) => l.stream))].sort();
            stageX.layers = x;
            let slot = 0;
            streams.forEach((stream, si) => {
                if (si > 0) {
                    slot += 1;
                }
                const own = model.layers.filter((l) => l.stream === stream).sort((a, b) => a.layer - b.layer);
                for (const l of own) {
                    const label = streams.length > 1 ? `L${l.layer} · ${streamLabel(stream)}` : `L${l.layer}`;
                    planes.push({ id: l.id, stage: "layers", x: x + slot * LAYER_GAP, label, layer: l.layer, stream });
                    slot += 1;
                }
            });
            x += Math.max(0, slot - 1) * LAYER_GAP + STAGE_GAP;
            continue;
        }
        stageX[s.id] = x;
        planes.push({ id: `stage:${s.id}`, stage: s.id, x, label: s.label, layer: null, stream: null });
        x += STAGE_GAP;
    }
    const lanes: LaneSlot[] = [];
    const bands: NodeBand[] = [];
    let y = 0;
    let node: string | null = null;
    for (const lane of model.lanes) {
        if (node !== null && lane.nodeId !== node) {
            y -= NODE_GAP;
        }
        if (lane.nodeId !== node) {
            bands.push({ nodeId: lane.nodeId, yMin: y - LANE_HEIGHT, yMax: y });
            node = lane.nodeId;
        }
        const center = y - LANE_HEIGHT / 2;
        lanes.push({ key: lane.key, y: center, label: lane.model, nodeId: lane.nodeId });
        bands[bands.length - 1]!.yMin = y - LANE_HEIGHT;
        y -= LANE_HEIGHT;
    }
    const height = Math.max(LANE_HEIGHT, -y);
    // Center vertically around 0.
    const shift = height / 2;
    for (const l of lanes) {
        l.y += shift;
    }
    for (const b of bands) {
        b.yMin += shift;
        b.yMax += shift;
    }
    let xMin = 0;
    let xMax = 0;
    for (const plane of planes) {
        xMin = Math.min(xMin, plane.x);
        xMax = Math.max(xMax, plane.x);
    }
    return { planes, stageX, lanes, bands, height, xMin, xMax };
}

/** Zero-seeded maximum of every reported layer RMS; null retains the existing zero fallback. */
export function maxLayerActivationRms(layers: readonly LayerEntity[]): number {
    let maximum = 0;
    for (const layer of layers) {
        maximum = Math.max(maximum, layer.activationRms ?? 0);
    }
    return maximum;
}

/** Zero-seeded maximum of every reported layer lastDurationMs (for SI `backend.layer.timing` without RMS). */
export function maxLayerDurationMs(layers: readonly LayerEntity[]): number {
    let maximum = 0;
    for (const layer of layers) {
        maximum = Math.max(maximum, layer.lastDurationMs ?? 0);
    }
    return maximum;
}

/** Layer plane fill opacity: scales by activation RMS when reported, else lastDurationMs, else a steady floor. */
export function layerFillOpacity(layer: LayerEntity | undefined, maxRms: number, maxDurationMs: number): number {
    const rms = layer?.activationRms ?? null;
    if (rms !== null && maxRms > 0) {
        return 0.05 + 0.22 * (rms / maxRms);
    }
    const dur = layer?.lastDurationMs ?? null;
    if (dur !== null && maxDurationMs > 0) {
        return 0.05 + 0.22 * (dur / maxDurationMs);
    }
    return 0.05 + 0.06;
}

/** Color encoding for both legacy (`attention`/`mlp`) and SI ggml (`FLASH_ATTN_EXT`, `MUL_MAT`, ...) operator names. */
export function operatorColor(operator: string, p: ScenePalette): string {
    if (/attention|attn|rope|soft_max/i.test(operator)) {
        return p.purple;
    }
    if (/mlp|ffn|feed|mul_mat|glu|gelu|silu/i.test(operator)) {
        return p.cyan;
    }
    return p.muted;
}

/** Particle radius from backend-reported tokens (completion, else prompt); base size when none reported. */
export function requestRadius(r: RequestEntity): number {
    const tokens = r.completionTokens ?? r.promptTokens ?? 0;
    return Math.min(0.62, 0.16 + 0.05 * Math.log2(1 + tokens));
}

/** Opacity from age: active requests are opaque; finished ones fade to a floor. */
export function ageOpacity(ageMs: number, fadeMs: number, floor: number): number {
    if (!(ageMs > 0)) {
        return 1;
    }
    return Math.max(floor, 1 - ageMs / fadeMs);
}

/** Pulse frequency (Hz) for an event rate (events/s): 0 when idle, capped for comfort. */
export function pulseHz(ratePerSec: number): number {
    return ratePerSec <= 0 ? 0 : Math.min(2.5, 0.35 + Math.log2(1 + ratePerSec) * 0.4);
}

// ------------------------------------------------------------------ palette

export interface ScenePalette {
    text: string;
    muted: string;
    border: string;
    surface: string;
    primary: string;
    cyan: string;
    purple: string;
    success: string;
    warning: string;
    error: string;
    selected: string;
}

export function readPalette(el: Element): ScenePalette {
    const css = getComputedStyle(el);
    const v = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback;
    return {
        text: v("--color-text", "#E6EDF7"),
        muted: v("--color-muted", "#94A3B8"),
        border: v("--color-borderStrong", "#3A4D6B"),
        surface: v("--color-surface", "#0F1726"),
        primary: v("--semantic-token", "#3B82F6"),
        cyan: v("--semantic-activation", "#22D3EE"),
        purple: v("--semantic-attention", "#A855F7"),
        success: v("--semantic-healthy", "#10B981"),
        warning: v("--semantic-warning", "#F59E0B"),
        error: v("--semantic-error", "#EF4444"),
        selected: v("--color-markSelected", "#FFFFFF"),
    };
}

export function requestColor(r: RequestEntity, p: ScenePalette, runtime: boolean): string {
    switch (r.state) {
        case "completed":
            return p.success;
        case "failed":
            return p.error;
        case "cancelled":
            return p.warning;
        default:
            return runtime ? p.purple : p.primary;
    }
}

// ------------------------------------------------------------------ scene

export interface ProjectedLabel {
    id: string;
    text: string;
    kind: "stage" | "layer" | "lane" | "node";
    x: number;
    y: number;
    visible: boolean;
    /** Layer labels only: the producer stream of the layer (colliding layer labels thin out per stream). */
    stream?: string;
}

export interface SceneOptions {
    reducedMotion: boolean;
    onPick(entityId: string | null): void;
    onFrame?(labels: ProjectedLabel[]): void;
    /** The WebGL context was lost: nothing draws until it is restored (the panel shows its 2D fallback). */
    onContextLost?(): void;
    /** The WebGL context is back and the scene draws again. */
    onContextRestored?(): void;
}

export interface RendererOptions {
    /**
     * GPU hint for the WebGL context. Unset (the browser default) on purpose: "high-performance" moves the view
     * to the discrete GPU, which has to be measured before it becomes the default.
     */
    powerPreference?: WebGLPowerPreference;
}

/** Shortest time between two scene updates (10 Hz); updates in between coalesce into the newest model. */
export const SCENE_UPDATE_INTERVAL_MS = 100;

interface Pulsing {
    material: LineBasicMaterial;
    hz: number;
    base: number;
}

/** Unit-sized geometries shared by every object of a shape; objects scale them. */
type GeometryKind = "plane" | "planeEdges" | "line" | "box" | "boxEdges" | "sphere" | "chunk";

const tmp = new Vector3();
const UNIT_X = new Vector3(1, 0, 0);

/** Opacity steps of shared materials: ages fade in buckets so entities of one colour share a material. */
const OPACITY_STEPS = 16;

function quantize(value: number, steps: number): number {
    return Math.round(value * steps) / steps;
}

function makeGeometry(kind: GeometryKind): BufferGeometry {
    // The source geometry of an EdgesGeometry never reaches the GPU, so it needs no dispose.
    switch (kind) {
        case "plane":
            return new PlaneGeometry(1, 1);
        case "planeEdges":
            return new EdgesGeometry(new PlaneGeometry(1, 1));
        case "line":
            return new BufferGeometry().setFromPoints([new Vector3(0, 0, 0), new Vector3(1, 0, 0)]);
        case "box":
            return new BoxGeometry(1, 1, 1);
        case "boxEdges":
            return new EdgesGeometry(new BoxGeometry(1, 1, 1));
        case "sphere":
            return new SphereGeometry(1, 20, 14);
        case "chunk":
            return new SphereGeometry(1, 10, 8);
    }
}

/** Creates the WebGL renderer, or returns null when WebGL is unavailable. */
export function createRenderer(canvas: HTMLCanvasElement, options: RendererOptions = {}): WebGLRenderer | null {
    try {
        // three.js r163+ renders with WebGL 2 only. The context is created here, so the GPU hint goes here too.
        const attributes: WebGLContextAttributes = { antialias: true, alpha: true };
        if (options.powerPreference !== undefined) {
            attributes.powerPreference = options.powerPreference;
        }
        const context = canvas.getContext("webgl2", attributes);
        if (!context) {
            return null;
        }
        return new WebGLRenderer({ canvas, context, antialias: true, alpha: true });
    } catch {
        return null;
    }
}

/**
 * Owns the renderer it is given, the camera controls and every scene object, geometry and material; `dispose`
 * releases them all and loses the WebGL context. Main thread only.
 *
 * The scene is updated in place: one object per entity (keyed by entity id), unit geometries shared per shape
 * and materials shared per colour/opacity key, so an update with the same entities allocates and frees no GPU
 * resource and no shader program is released. Updates are throttled to `SCENE_UPDATE_INTERVAL_MS`, and nothing
 * runs (no scene work, timer or frame) while the scene is inactive or its context is lost.
 */
export class InferenceScene {
    private readonly renderer: WebGLRenderer;
    private readonly canvas: HTMLCanvasElement;
    private readonly scene = new Scene();
    private readonly camera = new PerspectiveCamera(42, 1, 0.1, 400);
    private readonly controls: OrbitControls;
    private readonly root = new Group();
    private readonly raycaster = new Raycaster();
    private readonly pickables: Object3D[] = [];
    private readonly positions = new Map<string, Vector3>();
    /** Scene objects by entity key; all are direct children of `root`. */
    private readonly objects = new Map<string, Object3D>();
    /** Keys used by the update in progress. */
    private readonly seen = new Set<string>();
    private readonly geometries = new Map<GeometryKind, BufferGeometry>();
    private readonly materials = new Map<string, Material>();
    private pulsing: Pulsing[] = [];
    private hasPulse = false;
    private labels: { id: string; text: string; kind: ProjectedLabel["kind"]; at: Vector3; stream?: string }[] = [];
    private selectionMarker: LineSegments | null = null;
    private selectionDirty = false;
    private palette: ScenePalette;
    private readonly options: SceneOptions;
    private reducedMotion: boolean;
    private active = false;
    private contextLost = false;
    private disposed = false;
    private frame = 0;
    private raf = 0;
    /** Newest model not yet in the scene (inactive, context lost, or inside the throttle interval). */
    private pending: PipelineModel | null = null;
    private cooldown: ReturnType<typeof setTimeout> | null = null;
    /** Shared resources may be unreferenced; they are disposed at the next throttle tick. */
    private sweepDue = false;
    private layout: SceneLayout | null = null;
    private selected: string | null = null;
    private home = { position: new Vector3(), target: new Vector3() };
    private downAt: { x: number; y: number } | null = null;
    private userMoved = false;
    private sizeDirty = true;
    private clientW = 0;
    private clientH = 0;
    /** Canvas box in CSS pixels, read when the size changes (not per frame). */
    private viewW = 0;
    private viewH = 0;
    private readonly resizeObserver: ResizeObserver | null;

    private readonly onWheel = (ev: WheelEvent): void => {
        if (ev.ctrlKey || ev.metaKey) {
            ev.preventDefault();
            this.nudge(ev.deltaY < 0 ? "in" : "out");
        }
    };
    private readonly onPointerDown = (ev: PointerEvent): void => {
        this.downAt = { x: ev.clientX, y: ev.clientY };
    };
    private readonly onPointerUp = (ev: PointerEvent): void => {
        // A drag orbits the camera; only a click (little movement) picks.
        const d = this.downAt;
        this.downAt = null;
        if (d && Math.hypot(ev.clientX - d.x, ev.clientY - d.y) < 5) {
            this.options.onPick(this.pickAt(ev.clientX, ev.clientY));
        }
    };
    private readonly onContextLost = (ev: Event): void => {
        // Without preventDefault the browser never restores the context.
        ev.preventDefault();
        this.contextLost = true;
        this.halt();
        this.options.onContextLost?.();
    };
    private readonly onContextRestored = (): void => {
        this.contextLost = false;
        this.sizeDirty = true;
        this.options.onContextRestored?.();
        this.resume();
    };
    private readonly onControlsChange = (): void => this.requestRender();
    private readonly onControlsStart = (): void => {
        this.userMoved = true;
    };

    constructor(renderer: WebGLRenderer, palette: ScenePalette, options: SceneOptions) {
        this.renderer = renderer;
        this.canvas = renderer.domElement;
        this.palette = palette;
        this.options = options;
        this.reducedMotion = options.reducedMotion;
        renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
        this.scene.add(this.root);
        this.scene.add(new AmbientLight(0xffffff, 0.75));
        const sun = new DirectionalLight(0xffffff, 0.9);
        sun.position.set(-6, 10, 12);
        this.scene.add(sun);
        this.controls = new OrbitControls(this.camera, this.canvas);
        this.controls.enableDamping = !this.reducedMotion;
        // The wheel scrolls the page; Ctrl/Cmd + wheel zooms (and the Zoom buttons), so the canvas never traps scrolling.
        this.controls.enableZoom = false;
        this.canvas.addEventListener("wheel", this.onWheel, { passive: false });
        // A moving camera (drag, damping) asks for its next frame itself; no render loop is needed for it.
        this.controls.addEventListener("change", this.onControlsChange);
        this.controls.addEventListener("start", this.onControlsStart);
        this.canvas.addEventListener("pointerdown", this.onPointerDown);
        this.canvas.addEventListener("pointerup", this.onPointerUp);
        this.canvas.addEventListener("webglcontextlost", this.onContextLost);
        this.canvas.addEventListener("webglcontextrestored", this.onContextRestored);
        if (typeof ResizeObserver === "function") {
            this.resizeObserver = new ResizeObserver(() => {
                this.sizeDirty = true;
                this.requestRender();
            });
            this.resizeObserver.observe(this.canvas);
        } else {
            this.resizeObserver = null;
        }
    }

    get webglVersion(): number {
        return this.renderer.capabilities.isWebGL2 ? 2 : 1;
    }

    setPalette(palette: ScenePalette): void {
        this.palette = palette;
    }

    /** The theme colours the scene holds: the ones it was built with, or the last `setPalette` (drawn from the next `update`). */
    get activePalette(): ScenePalette {
        return this.palette;
    }

    setReducedMotion(reduced: boolean): void {
        this.reducedMotion = reduced;
        this.controls.enableDamping = !reduced;
        this.syncLoop();
        this.requestRender();
    }

    /** Starts or stops all scene work (the view is hidden, or the page is in the background). No-op when unchanged. */
    setActive(active: boolean): void {
        if (active === this.active || this.disposed) {
            return;
        }
        this.active = active;
        if (!active) {
            this.halt();
            return;
        }
        this.resize();
        this.resume();
    }

    /** Draw calls and triangles of the last rendered frame (renderer.info; tests use it to see that WebGL drew). */
    get frameStats(): { calls: number; triangles: number; frames: number } {
        const r = this.renderer.info.render;
        return { calls: r.calls, triangles: r.triangles, frames: r.frame };
    }

    /** True while the render loop runs (something pulses); a still scene draws single frames on demand. */
    get animating(): boolean {
        return this.raf !== 0;
    }

    /** True between a lost WebGL context and its restore. */
    get isContextLost(): boolean {
        return this.contextLost;
    }

    /** Re-reads the canvas size now (the canvas was shown, or the window was resized). */
    resize(): void {
        this.sizeDirty = true;
        this.syncSize();
    }

    /**
     * Applies a changed canvas size. With a ResizeObserver the size is read only after it reported a change;
     * without one the client size is compared each frame. The canvas rect is read only when the size changed.
     */
    private syncSize(): void {
        if (this.resizeObserver && !this.sizeDirty) {
            return;
        }
        const w = this.canvas.clientWidth;
        const h = this.canvas.clientHeight;
        if (w === 0 || h === 0) {
            return;
        }
        this.sizeDirty = false;
        if (w === this.clientW && h === this.clientH) {
            return;
        }
        this.clientW = w;
        this.clientH = h;
        const rect = this.canvas.getBoundingClientRect();
        this.viewW = rect.width;
        this.viewH = rect.height;
        this.renderer.setSize(w, h, false);
        this.camera.aspect = w / h;
        this.camera.updateProjectionMatrix();
    }

    private canWork(): boolean {
        return this.active && !this.contextLost && !this.disposed;
    }

    /** Stops the loop, the pending frame and the throttle timer; the pending model and sweep are kept. */
    private halt(): void {
        this.syncLoop();
        if (this.frame !== 0) {
            cancelAnimationFrame(this.frame);
            this.frame = 0;
        }
        if (this.cooldown !== null) {
            clearTimeout(this.cooldown);
            this.cooldown = null;
        }
    }

    /** Catches up after becoming active or getting the context back. */
    private resume(): void {
        if (!this.canWork()) {
            return;
        }
        if (this.pending) {
            this.flush();
        } else {
            if (this.selectionDirty) {
                this.drawSelection();
            }
            if (this.sweepDue) {
                this.arm();
            }
        }
        this.syncLoop();
        this.requestRender();
    }

    /**
     * Shows a new model. The newest model replaces any model still waiting; it reaches the scene at once when
     * the scene is active and the throttle interval has passed, else at the next tick or on activation.
     */
    update(model: PipelineModel, selected: string | null): void {
        if (this.disposed) {
            return;
        }
        this.pending = model;
        if (selected !== this.selected) {
            this.selected = selected;
            this.selectionDirty = true;
        }
        if (this.canWork() && this.cooldown === null) {
            this.flush();
        }
    }

    private flush(): void {
        const model = this.pending;
        if (!model) {
            return;
        }
        this.pending = null;
        this.apply(model);
        this.arm();
    }

    /** Starts the throttle interval. Its tick disposes what the last update left unused, then applies a waiting model. */
    private arm(): void {
        if (this.cooldown !== null) {
            return;
        }
        this.cooldown = setTimeout(() => {
            this.cooldown = null;
            if (!this.canWork()) {
                return;
            }
            // Deferred to here so the replacement materials have been drawn first: a shader program whose last
            // user is disposed before its successor is drawn would be deleted and compiled again.
            this.sweep();
            if (this.pending) {
                this.flush();
            }
        }, SCENE_UPDATE_INTERVAL_MS);
    }

    private geometry(kind: GeometryKind): BufferGeometry {
        let g = this.geometries.get(kind);
        if (!g) {
            g = makeGeometry(kind);
            this.geometries.set(kind, g);
        }
        return g;
    }

    /** Shared material for a key; `make` runs only for a key not seen yet. */
    private material<T extends Material>(key: string, make: () => T): T {
        let m = this.materials.get(key) as T | undefined;
        if (!m) {
            m = make();
            this.materials.set(key, m);
        }
        return m;
    }

    private lineMaterial(color: string, opacity: number): LineBasicMaterial {
        return this.material(`line|${color}|${opacity}`, () => new LineBasicMaterial({ color, transparent: opacity < 1, opacity }));
    }

    private standardMaterial(color: string, emissiveIntensity: number, opacity: number): MeshStandardMaterial {
        return this.material(
            `std|${color}|${emissiveIntensity}|${opacity}`,
            () =>
                new MeshStandardMaterial({
                    color,
                    ...(emissiveIntensity > 0 ? { emissive: new Color(color), emissiveIntensity } : {}),
                    transparent: opacity < 1,
                    opacity,
                }),
        );
    }

    /** The object of an entity key: the existing one, or a new one added to the scene. */
    private object<T extends Object3D>(key: string, make: () => T): T {
        let k = key;
        while (this.seen.has(k)) {
            // Two entities with one id in a model still get an object each.
            k += "+";
        }
        this.seen.add(k);
        let o = this.objects.get(k) as T | undefined;
        if (!o) {
            o = make();
            this.objects.set(k, o);
            this.root.add(o);
        }
        return o;
    }

    private mesh(key: string, kind: GeometryKind, material: Material): Mesh {
        const m = this.object(`mesh:${key}`, () => new Mesh(this.geometry(kind), material));
        m.material = material;
        return m;
    }

    private segments(key: string, kind: GeometryKind, material: Material): LineSegments {
        const s = this.object(`segments:${key}`, () => new LineSegments(this.geometry(kind), material));
        s.material = material;
        return s;
    }

    /** A straight line from `a` to `b`: the shared unit line, moved, turned and stretched. */
    private line(key: string, a: Vector3, b: Vector3, material: Material): void {
        const l = this.object(`line:${key}`, () => new Line(this.geometry("line"), material));
        l.material = material;
        const length = a.distanceTo(b);
        l.visible = length > 1e-6;
        if (!l.visible) {
            return;
        }
        l.position.copy(a);
        l.scale.set(length, 1, 1);
        l.quaternion.setFromUnitVectors(UNIT_X, tmp.copy(b).sub(a).divideScalar(length));
    }

    private pickable(o: Object3D, entityId: string, priority: number): void {
        o.userData.entityId = entityId;
        o.userData.pickPriority = priority;
        this.pickables.push(o);
    }

    /**
     * Brings the scene to `model` in place: existing objects are moved and restyled, new entities get an object,
     * and objects of vanished entities are removed. The model is small and bounded, so the pass itself is cheap;
     * it allocates only small vectors and, for a new colour/opacity key, one material.
     */
    private apply(model: PipelineModel): void {
        const before = this.layout ? `${this.layout.planes.length}|${this.layout.lanes.length}` : "";
        this.seen.clear();
        this.pickables.length = 0;
        this.positions.clear();
        this.pulsing = [];
        this.labels = [];
        const layout = layoutScene(model);
        this.layout = layout;
        const p = this.palette;
        const now = model.nowNs ?? 0;
        const planeHeight = Math.max(4.5, layout.height + 1.2);
        const halfH = planeHeight / 2;

        // Node bands (behind the lanes).
        for (const b of layout.bands) {
            // Materials are looked up where they are used: one made for nothing would be created and swept per update.
            const bandMaterial = this.material(
                `band|${p.border}`,
                () => new MeshBasicMaterial({ color: p.border, transparent: true, opacity: 0.12, depthWrite: false }),
            );
            const band = this.mesh(`band:${b.nodeId}`, "plane", bandMaterial);
            band.scale.set(layout.xMax - layout.xMin + 7.5, b.yMax - b.yMin + 0.3, 1);
            band.position.set((layout.xMin - 6 + layout.xMax + 1.5) / 2, (b.yMin + b.yMax) / 2, -PLANE_DEPTH / 2 - 0.05);
            this.labels.push({ id: `node:${b.nodeId}`, text: b.nodeId, kind: "node", at: new Vector3(layout.xMin - 5.5, b.yMax, 0) });
        }
        // Lane guides.
        for (const lane of layout.lanes) {
            const from = new Vector3(layout.xMin - 5.5, lane.y, 0);
            this.line(`lane:${lane.key}`, from, new Vector3(layout.xMax + 1, lane.y, 0), this.lineMaterial(p.border, 0.55));
            this.labels.push({ id: `lane:${lane.key}`, text: lane.label, kind: "lane", at: from });
        }

        // Stage and layer planes: fill + outline; the outline pulses at the stage event rate.
        const stageRate = new Map(model.stages.map((s) => [`stage:${s.id}`, s.ratePerSec]));
        const layerById = new Map(model.layers.map((l) => [l.id, l]));
        const maxRms = maxLayerActivationRms(model.layers);
        const maxDur = maxLayerDurationMs(model.layers);
        for (const plane of layout.planes) {
            const layer = layerById.get(plane.id);
            const isLayer = plane.stage === "layers";
            const color = isLayer ? p.cyan : plane.stage === "route" ? p.purple : p.primary;
            const fillOpacity = quantize(isLayer ? layerFillOpacity(layer, maxRms, maxDur) : 0.07, 100);
            const fill = this.mesh(
                `plane:${plane.id}`,
                "plane",
                this.material(
                    `fill|${color}|${fillOpacity}`,
                    () => new MeshBasicMaterial({ color, transparent: true, opacity: fillOpacity, side: DoubleSide, depthWrite: false }),
                ),
            );
            fill.rotation.y = Math.PI / 2;
            fill.scale.set(PLANE_DEPTH, planeHeight, 1);
            fill.position.set(plane.x, 0, 0);
            this.pickable(fill, plane.id, 0);
            // The outline's opacity is animated per plane, so each plane keeps a material of its own.
            const edgeMaterial = this.material(`edge|${plane.id}`, () => new LineBasicMaterial({ transparent: true, opacity: 0.5 }));
            edgeMaterial.color.set(color);
            const edges = this.segments(`plane:${plane.id}`, "planeEdges", edgeMaterial);
            edges.rotation.y = Math.PI / 2;
            edges.scale.set(PLANE_DEPTH, planeHeight, 1);
            edges.position.set(plane.x, 0, 0);
            const rate = isLayer ? (layer?.ratePerSec ?? 0) : (stageRate.get(plane.id) ?? 0);
            this.pulsing.push({ material: edgeMaterial, hz: pulseHz(rate), base: rate > 0 ? 0.75 : 0.4 });
            this.positions.set(plane.id, new Vector3(plane.x, halfH, 0));
            this.labels.push({
                id: plane.id,
                text: plane.label,
                kind: isLayer ? "layer" : "stage",
                at: new Vector3(plane.x, halfH + 0.3, PLANE_DEPTH / 2),
                stream: isLayer ? (plane.stream ?? undefined) : undefined,
            });
        }
        this.hasPulse = this.pulsing.some((pulse) => pulse.hz > 0);

        // Operators: small boxes above their layer plane (only when reported).
        const planeX = new Map(layout.planes.map((pl) => [tupleKey("stream-layer", pl.stream ?? "", String(pl.layer ?? -1)), pl.x]));
        const fallbackOpX =
            layout.stageX.layers ??
            (layout.stageX.prefill !== undefined && layout.stageX.decode !== undefined
                ? (layout.stageX.prefill + layout.stageX.decode) / 2
                : layout.stageX.decode);
        const opsPerRow = Math.max(1, Math.floor((PLANE_DEPTH - 1.2) / 0.55));
        const opsByLayer = new Map<string, number>();
        for (const op of model.operators) {
            const x = op.layer !== null ? planeX.get(tupleKey("stream-layer", op.stream, String(op.layer))) : fallbackOpX;
            if (x === undefined) {
                continue;
            }
            const opKey = tupleKey("stream-layer", op.stream, String(op.layer ?? -1));
            const k = opsByLayer.get(opKey) ?? 0;
            opsByLayer.set(opKey, k + 1);
            const color = operatorColor(op.operator, p);
            const box = this.mesh(`operator:${op.id}`, "box", this.standardMaterial(color, 0.35, 1));
            box.scale.setScalar(0.35);
            const col = k % opsPerRow;
            const row = Math.floor(k / opsPerRow);
            box.position.set(x, halfH - 0.4 - row * 0.45, -PLANE_DEPTH / 2 + 0.6 + col * 0.55);
            this.pickable(box, op.id, 2);
            this.positions.set(op.id, box.position.clone());
        }

        // KV pools: a wire volume per producer instance, filled to logical blocks in use.
        const kvX = (layout.stageX.prefill ?? 0) + STAGE_GAP / 2;
        const bandOf = new Map(layout.bands.map((b) => [b.nodeId, b]));
        const poolsPerNode = new Map<string, number>();
        for (const pool of model.kvPools) {
            const band = bandOf.get(pool.nodeId) ?? { yMin: -layout.height / 2, yMax: layout.height / 2 };
            const k = poolsPerNode.get(pool.nodeId) ?? 0;
            poolsPerNode.set(pool.nodeId, k + 1);
            const h = Math.max(0.8, band.yMax - band.yMin - 0.3);
            const frac = pool.totalBlocks && pool.totalBlocks > 0 ? Math.min(1, pool.usedBlocks / pool.totalBlocks) : (pool.occupancy ?? Math.max(0, ...pool.physical.map((x) => x.occupancy ?? 0)));
            const tone = pool.level === "critical" ? p.error : pool.level === "high" ? p.warning : p.primary;
            const cx = kvX + k * 1.4;
            const cz = -PLANE_DEPTH / 2 + 0.8;
            const shell = this.segments(`kv:${pool.id}`, "boxEdges", this.lineMaterial(tone, 0.8));
            shell.scale.set(1, h, 1);
            shell.position.set(cx, (band.yMin + band.yMax) / 2, cz);
            const fillH = Math.max(0.02, h * frac);
            const fill = this.mesh(`kvfill:${pool.id}`, "box", this.standardMaterial(tone, 0, 0.55));
            fill.scale.set(0.96, fillH, 0.96);
            fill.position.set(cx, band.yMin + 0.15 + fillH / 2, cz);
            // The whole volume is the pick target.
            const hit = this.mesh(`kvhit:${pool.id}`, "box", this.material("hit", () => new MeshBasicMaterial({ visible: false })));
            hit.scale.set(1, h, 1);
            hit.position.copy(shell.position);
            this.pickable(hit, pool.id, 2);
            this.positions.set(pool.id, shell.position.clone());
        }

        // Requests.
        const laneY = new Map(layout.lanes.map((l) => [l.key, l.y]));
        const cellCount = new Map<string, number>();
        const cellIndex = new Map<string, number>();
        for (const r of model.requests) {
            const cell = `${r.laneKey}|${r.stage}`;
            cellCount.set(cell, (cellCount.get(cell) ?? 0) + 1);
        }
        for (const r of model.requests) {
            const cell = `${r.laneKey}|${r.stage}`;
            const n = cellCount.get(cell)!;
            const i = cellIndex.get(cell) ?? 0;
            cellIndex.set(cell, i + 1);
            const spread = Math.min(0.7, (PLANE_DEPTH - 1.2) / Math.max(1, n));
            const z = (i - (n - 1) / 2) * spread;
            const x = (layout.stageX[r.stage] ?? layout.stageX.decode ?? 0) + (r.stage === "output" ? 0 : 0.6);
            const y = (laneY.get(r.laneKey) ?? 0) + ((i % 3) - 1) * 0.18;
            const runtime = r.role === "runtime" || r.producer === "sonder-runtime";
            const color = requestColor(r, p, runtime);
            const active = r.state === "active";
            const opacity = active ? 1 : quantize(ageOpacity((now - (r.endNs ?? r.lastNs)) / 1e6, REQUEST_FADE_MS, 0.3), OPACITY_STEPS);
            const mesh = this.mesh(`request:${r.id}`, "sphere", this.standardMaterial(color, active ? 0.45 : 0.2, opacity));
            mesh.scale.setScalar(requestRadius(r));
            mesh.position.set(x, y, z);
            this.pickable(mesh, r.id, 3);
            this.positions.set(r.id, mesh.position.clone());
        }

        // Runtime turn -> Inference request links.
        for (const link of model.links) {
            const a = this.positions.get(link.from);
            const b = this.positions.get(link.to);
            if (a && b) {
                this.line(`link:${link.from}>${link.to}`, a, b, this.lineMaterial(p.purple, 0.55));
            }
        }

        // Output events (chunks/tokens): drift from decode toward output as they age, fading out.
        const decodeX = layout.stageX.decode ?? 0;
        const outputX = layout.stageX.output ?? decodeX + STAGE_GAP;
        model.chunks.forEach((c, i) => {
            const ageMs = (now - c.ns) / 1e6;
            if (ageMs > CHUNK_FADE_MS) {
                return;
            }
            const t = Math.min(1, Math.max(0, ageMs / CHUNK_FADE_MS));
            const y = (c.laneKey ? laneY.get(c.laneKey) : undefined) ?? 0;
            const opacity = quantize(ageOpacity(ageMs, CHUNK_FADE_MS, 0.12), OPACITY_STEPS);
            const m = this.mesh(
                `chunk:${c.id}`,
                "chunk",
                this.material(`chunk|${p.cyan}|${opacity}`, () => new MeshBasicMaterial({ color: p.cyan, transparent: true, opacity })),
            );
            m.scale.setScalar(Math.min(0.2, 0.05 + 0.012 * Math.sqrt(c.bytes ?? 1)));
            m.position.set(decodeX + 0.9 + (outputX - decodeX - 1.4) * t, y + (((i * 37) % 9) - 4) * 0.08, (((i * 53) % 11) - 5) * 0.28);
            this.pickable(m, c.id, 1);
            this.positions.set(c.id, m.position.clone());
        });

        // Output distribution: probability bars of the latest token with alternatives (only when reported).
        const latest = [...model.tokens].reverse().find((t) => t.alternatives && t.alternatives.length > 0) ?? null;
        if (latest?.alternatives) {
            const barMaterial = this.standardMaterial(p.warning, 0.3, 1);
            latest.alternatives.slice(0, 5).forEach((a, i) => {
                const len = Math.max(0.05, a.probability * 3);
                const bar = this.mesh(`bar:${i}`, "box", barMaterial);
                bar.scale.set(len, 0.28, 0.28);
                bar.position.set(outputX + 1.2 + len / 2, halfH - 0.6 - i * 0.45, PLANE_DEPTH / 2 - 0.6);
                this.pickable(bar, latest.id, 2);
            });
            this.positions.set(latest.id, new Vector3(outputX + 1.8, halfH - 0.6, PLANE_DEPTH / 2 - 0.6));
        }

        // Objects of entities that are gone.
        for (const [key, o] of this.objects) {
            if (!this.seen.has(key)) {
                this.root.remove(o);
                this.objects.delete(key);
            }
        }
        this.sweepDue = true;

        this.drawSelection();
        // Re-frame when the pipeline's shape changes (new lanes or layer planes), unless the user moved the camera.
        if (before !== `${layout.planes.length}|${layout.lanes.length}` && !this.userMoved) {
            this.frameCamera();
        }
        this.syncLoop();
        this.requestRender();
    }

    /** Disposes the shared geometries and materials that no object in the scene uses any more. */
    private sweep(): void {
        if (!this.sweepDue) {
            return;
        }
        this.sweepDue = false;
        const used = new Set<BufferGeometry | Material>();
        for (const o of this.root.children) {
            const mesh = o as Mesh;
            if (mesh.geometry) {
                used.add(mesh.geometry);
            }
            const m = mesh.material as Material | Material[] | undefined;
            if (Array.isArray(m)) {
                m.forEach((x) => used.add(x));
            } else if (m) {
                used.add(m);
            }
        }
        for (const [key, g] of this.geometries) {
            if (!used.has(g)) {
                g.dispose();
                this.geometries.delete(key);
            }
        }
        for (const [key, m] of this.materials) {
            if (!used.has(m)) {
                m.dispose();
                this.materials.delete(key);
            }
        }
    }

    setSelected(id: string | null): void {
        if (id !== this.selected) {
            this.selected = id;
            this.selectionDirty = true;
        }
        if (!this.canWork()) {
            // Drawn on activation (or with the next model).
            return;
        }
        this.drawSelection();
        if (this.sweepDue) {
            this.arm();
        }
        this.requestRender();
    }

    private drawSelection(): void {
        this.selectionDirty = false;
        const at = this.selected ? this.positions.get(this.selected) : undefined;
        if (!at) {
            if (this.selectionMarker) {
                this.root.remove(this.selectionMarker);
                this.selectionMarker = null;
                this.sweepDue = true;
            }
            return;
        }
        const material = this.lineMaterial(this.palette.selected, 1);
        let marker = this.selectionMarker;
        if (!marker) {
            marker = new LineSegments(this.geometry("boxEdges"), material);
            marker.scale.setScalar(1.1);
            this.selectionMarker = marker;
            this.root.add(marker);
        }
        if (marker.material !== material) {
            marker.material = material;
            this.sweepDue = true;
        }
        marker.position.copy(at);
    }

    /** Frames the whole pipeline from a front-left, slightly raised viewpoint. */
    frameCamera(): void {
        this.resize();
        const l = this.layout;
        // Bounds: planes plus the lane labels on the left and the probability bars on the right.
        const x0 = (l?.xMin ?? 0) - 6;
        const x1 = (l?.xMax ?? 20) + 4.5;
        const h = (l?.height ?? 4) + 2;
        const cx = (x0 + x1) / 2;
        const vFov = (this.camera.fov * Math.PI) / 180;
        const hFov = 2 * Math.atan(Math.tan(vFov / 2) * this.camera.aspect);
        // Fit the pipeline's width and height (plus the plane depth seen at an angle).
        const distance = Math.max((x1 - x0) / 2 / Math.tan(hFov / 2), (h + PLANE_DEPTH * 0.3) / 2 / Math.tan(vFov / 2)) + PLANE_DEPTH / 2;
        const dir = new Vector3(-0.32, 0.3, 1).normalize();
        this.home.target.set(cx, 0, 0);
        this.home.position.copy(this.home.target).addScaledVector(dir, distance);
        this.resetView();
    }

    /** Back to the framed view; the camera follows the pipeline's shape again. */
    reset(): void {
        this.userMoved = false;
        this.frameCamera();
    }

    resetView(): void {
        this.camera.position.copy(this.home.position);
        this.controls.target.copy(this.home.target);
        this.controls.update();
        this.requestRender();
    }

    /** Keyboard camera controls (buttons): rotate around the target or dolly. */
    nudge(action: "left" | "right" | "up" | "down" | "in" | "out"): void {
        this.userMoved = true;
        const offset = this.camera.position.clone().sub(this.controls.target);
        if (action === "in" || action === "out") {
            offset.multiplyScalar(action === "in" ? 0.85 : 1 / 0.85);
        } else {
            const axis = action === "left" || action === "right" ? new Vector3(0, 1, 0) : new Vector3().crossVectors(offset, new Vector3(0, 1, 0)).normalize();
            const angle = (action === "left" || action === "up" ? 1 : -1) * (Math.PI / 12);
            offset.applyAxisAngle(axis, angle);
        }
        this.camera.position.copy(this.controls.target).add(offset);
        this.controls.update();
        this.requestRender();
    }

    /** Topmost pickable entity under a client point. */
    pickAt(clientX: number, clientY: number): string | null {
        // Per click, not per frame: the rect is read fresh so a scrolled page picks correctly.
        const rect = this.canvas.getBoundingClientRect();
        const ndc = new Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
        // Objects moved by an update have no world matrix until the next frame draws them.
        this.root.updateMatrixWorld();
        this.raycaster.setFromCamera(ndc, this.camera);
        const hits = this.raycaster.intersectObjects(this.pickables, false);
        if (hits.length === 0) {
            return null;
        }
        // Prefer particles over the planes they sit in; then the nearest.
        hits.sort((a, b) => (b.object.userData.pickPriority as number) - (a.object.userData.pickPriority as number) || a.distance - b.distance);
        return (hits[0]!.object.userData.entityId as string) ?? null;
    }

    /** Client coordinates of an entity (tests; reads the canvas rect, so not for per-frame use). */
    screenPoint(id: string): { x: number; y: number } | null {
        const at = this.positions.get(id);
        if (!at) {
            return null;
        }
        tmp.copy(at).project(this.camera);
        if (tmp.z > 1) {
            return null;
        }
        const rect = this.canvas.getBoundingClientRect();
        return { x: rect.left + ((tmp.x + 1) / 2) * rect.width, y: rect.top + ((1 - tmp.y) / 2) * rect.height };
    }

    /** Asks for one frame. No-op while a frame is already coming (requested, or the render loop runs). */
    requestRender(): void {
        if (this.frame !== 0 || this.raf !== 0 || !this.canWork()) {
            return;
        }
        this.frame = requestAnimationFrame(() => {
            this.frame = 0;
            this.draw(performance.now());
        });
    }

    /** The render loop runs only while something animates on its own: a pulsing plane outline. */
    private syncLoop(): void {
        const want = this.canWork() && !this.reducedMotion && this.hasPulse;
        if (want && this.raf === 0) {
            if (this.frame !== 0) {
                // The loop draws the next frame; a single frame on top of it would draw twice.
                cancelAnimationFrame(this.frame);
                this.frame = 0;
            }
            const loop = (t: number) => {
                this.raf = requestAnimationFrame(loop);
                this.draw(t);
            };
            this.raf = requestAnimationFrame(loop);
        } else if (!want && this.raf !== 0) {
            cancelAnimationFrame(this.raf);
            this.raf = 0;
        }
    }

    /**
     * One frame. Per frame: no allocation besides the label array handed to `onFrame`, and no layout read here.
     * (The panel's label placement reads layout once when a layer label text is new, to measure it.)
     */
    private draw(t: number): void {
        if (!this.canWork()) {
            return;
        }
        this.syncSize();
        if (!this.reducedMotion) {
            // With damping a still-moving camera dispatches "change", which requests the next frame.
            this.controls.update();
        }
        for (const pulse of this.pulsing) {
            pulse.material.opacity =
                this.reducedMotion || pulse.hz === 0 ? pulse.base : pulse.base * (0.65 + 0.35 * Math.sin((t / 1000) * pulse.hz * Math.PI * 2));
        }
        this.renderer.render(this.scene, this.camera);
        if (this.options.onFrame) {
            const w = this.viewW;
            const h = this.viewH;
            this.options.onFrame(
                this.labels.map((l) => {
                    tmp.copy(l.at).project(this.camera);
                    const inFront = tmp.z <= 1;
                    const x = inFront ? ((tmp.x + 1) / 2) * w : 0;
                    const y = inFront ? ((1 - tmp.y) / 2) * h : 0;
                    return { id: l.id, text: l.text, kind: l.kind, x, y, visible: inFront && x >= 0 && x <= w && y >= 0 && y <= h, stream: l.stream };
                }),
            );
        }
    }

    /** Stops everything, removes every listener, frees every GPU resource and gives the WebGL context back. */
    dispose(): void {
        if (this.disposed) {
            return;
        }
        this.active = false;
        this.halt();
        this.disposed = true;
        this.pending = null;
        this.canvas.removeEventListener("wheel", this.onWheel);
        this.canvas.removeEventListener("pointerdown", this.onPointerDown);
        this.canvas.removeEventListener("pointerup", this.onPointerUp);
        this.canvas.removeEventListener("webglcontextlost", this.onContextLost);
        this.canvas.removeEventListener("webglcontextrestored", this.onContextRestored);
        this.resizeObserver?.disconnect();
        this.controls.removeEventListener("change", this.onControlsChange);
        this.controls.removeEventListener("start", this.onControlsStart);
        this.controls.dispose();
        this.root.clear();
        this.objects.clear();
        this.pickables.length = 0;
        this.selectionMarker = null;
        this.pulsing = [];
        for (const g of this.geometries.values()) {
            g.dispose();
        }
        this.geometries.clear();
        for (const m of this.materials.values()) {
            m.dispose();
        }
        this.materials.clear();
        this.renderer.dispose();
        // Dropping the last reference does not free a WebGL context promptly; browsers also cap live contexts.
        this.renderer.forceContextLoss();
    }
}
