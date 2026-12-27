/**
 * three.js scene of the 3D Memory view. Only this module (and the panel that
 * lazy-loads it) imports three, so three stays out of the main bundle.
 *
 * The scene draws a `MemoryLayout` (layout.ts decides every position and
 * size) and a `MemoryState` (tone per block, which blocks faulted, GPU fill).
 * All blocks of a layout (one model, or up to four drawn one behind another)
 * are one `InstancedMesh`; a second one draws their
 * outlines (the same boxes, slightly larger, back faces only). Geometries and
 * materials are created once in the constructor and shared; a state update
 * writes instance colours in place, a new layout writes instance matrices,
 * and an instanced mesh is replaced only when it has to hold more instances
 * than it was made for.
 */
import {
    BackSide,
    BoxGeometry,
    Color,
    EdgesGeometry,
    Float32BufferAttribute,
    Group,
    InstancedMesh,
    LineBasicMaterial,
    LineSegments,
    Matrix4,
    Mesh,
    MeshBasicMaterial,
    PerspectiveCamera,
    PlaneGeometry,
    Quaternion,
    Raycaster,
    Scene,
    Vector2,
    Vector3,
    WebGLRenderer,
    type Material,
} from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { historyFramePoints, type HistoryLayout } from "./historyLayout";
import { HistoryScene, type HistoryState } from "./historyScene";
import { fitCamera, framePoints, pickBox, VIEW_DIRECTION, type BlockSlot, type Box, type MemoryLayout, type Vec3 } from "./layout";
import type { ProjectedLabel } from "./readout";
import { FAULT_TOKEN, TONES, toneColors, type ResidencyTone } from "./tones";

// ------------------------------------------------------------------ palette

export interface MemoryPalette {
    /** Opaque colour per residency tone. */
    tones: Record<ResidencyTone, string>;
    /** Outline around every block. */
    outline: string;
    /** Plate under the model. */
    ground: string;
    /** Pin above a block that took a hard fault since X-ray's latest sample at the cursor. Not a tone colour and not the error red. */
    fault: string;
    /** Colour a faulting block flashes towards. */
    flash: string;
    selected: string;
    hover: string;
    gpuFill: string;
    gpuShell: string;
}

/**
 * Reads the theme's colours from the CSS variables on `el` (the tokens the
 * flat Memory panel's classes use). `el` has to be in the document: a
 * detached element computes no token values and would get the fallbacks.
 */
export function readMemoryPalette(el: Element): MemoryPalette {
    const css = getComputedStyle(el);
    const v = (name: string, fallback: string): string => css.getPropertyValue(name).trim() || fallback;
    return {
        tones: toneColors({
            elevated: v("--color-elevated", "#162238"),
            surface: v("--color-surface", "#0F1726"),
            error: v("--semantic-error", "#EF4444"),
            warning: v("--semantic-warning", "#F59E0B"),
            healthy: v("--semantic-healthy", "#10B981"),
        }),
        outline: v("--color-borderStrong", "#3A4D6B"),
        ground: v("--color-border", "#24334A"),
        fault: v(FAULT_TOKEN, "#A855F7"),
        flash: v("--color-text", "#E6EDF7"),
        selected: v("--color-markSelected", "#FFFFFF"),
        hover: v("--color-text", "#E6EDF7"),
        gpuFill: v("--semantic-token", "#3B82F6"),
        gpuShell: v("--color-borderStrong", "#3A4D6B"),
    };
}

// ------------------------------------------------------------------ scene

export interface MemoryState {
    /** Tone per block, as an index into TONES. */
    tones: ArrayLike<number>;
    /** Indices of the blocks that took a hard fault since X-ray's latest sample at the cursor. */
    faulted: readonly number[];
    /** Per GPU column: the share of the adapter's dedicated memory the process holds (0..1); null when the total is not reported. */
    gpuFill: readonly (number | null)[];
    /** Global block indices and the share of each cell's layers placed on GPU (one for an offloaded tensor). */
    gpuBlocks?: readonly { index: number; share: number }[];
    /** Global block indices where a layer's reported execution device disagrees with load-time placement. */
    disagreements?: readonly number[];
    /**
     * A tone whose blocks carry no finding in the mode shown ("none" of Hard faults): marks on them are drawn in a
     * quieter ink, so they do not outweigh the few blocks the mode colours. Absent or null: every mark in full ink.
     */
    quietTone?: number | null;
}

export type SceneHit = { kind: "block"; index: number } | { kind: "gpu"; index: number } | { kind: "cell"; row: number; slot: number };

/** Which of the two views of the scene is drawn: the map of blocks, or the History surface (`MemoryScene.setView`). */
export type SceneView = "map" | "history";

export type CameraNudge = "left" | "right" | "up" | "down" | "in" | "out";

export interface MemorySceneOptions {
    reducedMotion: boolean;
    /** A click: the block under it, or null for empty space. */
    onPick(index: number | null): void;
    /** A click in the History view: the cell under it, or null for empty space. */
    onPickCell?(cell: { row: number; slot: number } | null): void;
    /** The pointer is over `hit` at these client coordinates; null when it is over nothing or has left. */
    onHover(hit: SceneHit | null, clientX: number, clientY: number): void;
    /** New label positions (only when the camera, the size or the layout changed), with the canvas size in CSS pixels. */
    onLabels?(labels: ProjectedLabel[], width: number, height: number): void;
    /** The WebGL context was lost: nothing draws until it is restored. */
    onContextLost?(): void;
    onContextRestored?(): void;
}

/** Counters for tests: how often GPU-side instance buffers were (re)made, layouts applied and colours written. */
export interface MemorySceneStats {
    allocations: number;
    layouts: number;
    colorWrites: number;
}

const CAMERA_FOV = 32;
/** Air around the model when it is framed (also room for the labels beside it). */
const FIT_MARGIN = 1.2;
/** How far the outline box reaches past its block on each side. */
const OUTLINE = 0.022;
/** How far each of the two frames around the linked layer's blocks reaches past them, on every side. */
const LINK_FRAME_GROW: readonly number[] = [0.2, 0.42];
const PIN_WIDTH = 0.3;
const PIN_HEIGHT = 0.5;
const PIN_GAP = 0.14;
/** Flashes of a faulting block per second (well under the three-per-second limit of WCAG 2.3.1). */
const PULSE_HZ = 1.1;
/** Brightness of a box's faces relative to its top: the scene has no lights, so a block's top face is exactly its tone. */
const SHADE_FRONT = 0.62;
const SHADE_SIDE = 0.45;
const SHADE_BOTTOM = 0.3;

const IDENTITY = new Quaternion();
const CROSS_ARMS = [-1, 1].map((sign) => new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), (sign * Math.PI) / 4));
/** How far a quiet mark's ink is taken from its block's colour towards the full ink (`MemoryState.quietTone`). */
const QUIET_INK = 0.55;
/** Marks of several models, one per layer: the stripe's share of the column's width, and the X's span in column widths. */
const LAYER_STRIPE_WIDTH = 0.3;
/** Where that stripe begins, in column widths left of the column's middle. */
const LAYER_STRIPE_LEFT = 0.37;
const LAYER_CROSS_SPAN = 1.6;
/** How far a stripe's edge reaches past the stripe on each side, in column widths. */
const STRIPE_EDGE = 0.1;
/** How far the X over a column in the quiet tone is taken from the surface colour towards the text colour. */
const QUIET_CROSS = 0.6;
const tmp = new Vector3();
const tmpInk = new Color();
const tmpScale = new Vector3();
const tmpMatrix = new Matrix4();

function shadedBox(): BoxGeometry {
    const geometry = new BoxGeometry(1, 1, 1);
    const normal = geometry.getAttribute("normal");
    const shade = new Float32Array(normal.count * 3);
    for (let i = 0; i < normal.count; i += 1) {
        const ny = normal.getY(i);
        const nz = normal.getZ(i);
        const s = ny > 0.5 ? 1 : ny < -0.5 ? SHADE_BOTTOM : Math.abs(nz) > 0.5 ? SHADE_FRONT : SHADE_SIDE;
        shade[i * 3] = s;
        shade[i * 3 + 1] = s;
        shade[i * 3 + 2] = s;
    }
    geometry.setAttribute("color", new Float32BufferAttribute(shade, 3));
    return geometry;
}

function sameHit(a: SceneHit, b: SceneHit): boolean {
    if (a.kind === "cell" || b.kind === "cell") {
        return a.kind === "cell" && b.kind === "cell" && a.row === b.row && a.slot === b.slot;
    }
    return a.kind === b.kind && a.index === b.index;
}

function capacityFor(count: number): number {
    return Math.max(64, 2 ** Math.ceil(Math.log2(Math.max(1, count))));
}

export interface MemoryRendererOptions {
    /**
     * GPU hint for the WebGL 2 context. Defaults to "low-power" so 3D Memory stays on the iGPU
     * unless a caller explicitly opts into another preference (e.g. "high-performance").
     */
    powerPreference?: WebGLPowerPreference;
}

/** Creates the WebGL 2 renderer (three r163+ has no WebGL 1 path), or returns null when WebGL 2 is unavailable. */
export function createMemoryRenderer(canvas: HTMLCanvasElement, options: MemoryRendererOptions = {}): WebGLRenderer | null {
    try {
        const attributes: WebGLContextAttributes = {
            antialias: true,
            alpha: true,
            powerPreference: options.powerPreference ?? "low-power",
        };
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
 * Owns the renderer it is given, the camera controls and every scene object,
 * geometry and material; `dispose` releases them all and gives the WebGL
 * context back. Main thread only.
 *
 * Nothing renders while the scene is inactive or its context is lost. A still
 * scene draws single frames on demand; the render loop runs only while a
 * faulting block flashes (never with reduced motion). Per frame: no
 * allocation and no layout read; labels are projected only after the camera,
 * the canvas size or the layout changed.
 */
export class MemoryScene {
    private readonly renderer: WebGLRenderer;
    private readonly canvas: HTMLCanvasElement;
    private readonly scene = new Scene();
    /** Everything of the map (blocks, plates, GPU columns, marks, selection and frames): hidden as a whole in the History view. */
    private readonly mapRoot = new Group();
    private readonly camera = new PerspectiveCamera(CAMERA_FOV, 1, 0.1, 400);
    private readonly controls: OrbitControls;
    private readonly raycaster = new Raycaster();
    private readonly options: MemorySceneOptions;

    private readonly box = shadedBox();
    private readonly edges = new EdgesGeometry(new BoxGeometry(1, 1, 1));
    private readonly plane = new PlaneGeometry(1, 1);
    private readonly blockMaterial = new MeshBasicMaterial({ vertexColors: true });
    private readonly outlineMaterial = new MeshBasicMaterial({ side: BackSide });
    private readonly pinMaterial = new MeshBasicMaterial({ vertexColors: true });
    private readonly markMaterial = new MeshBasicMaterial();
    private readonly flashMaterial = new MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false });
    private readonly selectMaterial = new MeshBasicMaterial({ side: BackSide });
    private readonly selectEdgeMaterial = new LineBasicMaterial({ depthTest: false });
    private readonly linkMaterial = new LineBasicMaterial({ depthTest: false });
    private readonly hoverMaterial = new MeshBasicMaterial({ side: BackSide });
    private readonly groundMaterial = new MeshBasicMaterial({ transparent: true, opacity: 0.16, depthWrite: false });
    private readonly gpuShellMaterial = new LineBasicMaterial();
    private readonly gpuFillMaterial = new MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.85 });
    private readonly materials: readonly Material[] = [
        this.blockMaterial,
        this.outlineMaterial,
        this.pinMaterial,
        this.markMaterial,
        this.flashMaterial,
        this.selectMaterial,
        this.selectEdgeMaterial,
        this.linkMaterial,
        this.hoverMaterial,
        this.groundMaterial,
        this.gpuShellMaterial,
        this.gpuFillMaterial,
    ];

    private readonly ground = new Mesh(this.plane, this.groundMaterial);
    /** One plate per model drawn (`MemoryLayout.plates`): `ground` first, the others made when a layout of several models needs them. */
    private readonly grounds: Mesh[] = [this.ground];
    private readonly selectHull = new Mesh(this.box, this.selectMaterial);
    private readonly selectEdges = new LineSegments(this.edges, this.selectEdgeMaterial);
    private readonly hoverHull = new Mesh(this.box, this.hoverMaterial);
    private blocks: InstancedMesh | null = null;
    private outlines: InstancedMesh | null = null;
    private blockCapacity = 0;
    private pins: InstancedMesh | null = null;
    private flashes: InstancedMesh | null = null;
    private marks: InstancedMesh | null = null;
    private stripeCount = 0;
    private crossCount = 0;
    /** The theme's text colour: the ink of an X that stands over a layer (`placeMarks`). */
    private readonly textInk = new Color();
    private pinCapacity = 0;
    private readonly gpuObjects: { shell: LineSegments; fill: Mesh }[] = [];

    private readonly toneColor: Color[] = TONES.map(() => new Color());
    private readonly markInk: Color[] = TONES.map(() => new Color());
    /** Tone last written per block (-1: none yet). */
    private toneOf = new Int8Array(0);
    private layout: MemoryLayout | null = null;
    /** What the camera frames: the corners and label anchors of the layout shown (computed once per layout). */
    private framed: Vec3[] = [];
    /** The map's own frame points and labels, kept while the History view is shown. */
    private mapFramed: Vec3[] = [];
    private mapLabels: MemoryScene["labels"] = [];
    private view: SceneView = "map";
    private history: HistoryScene | null = null;
    private palette: MemoryPalette;
    /** The History surface framed last (a model and a slot count): it is framed again only when this changes, or when the view is switched to. */
    private historyFramedFor = "";
    private state: MemoryState = { tones: [], faulted: [], gpuFill: [] };
    private faultKey = "";
    private faultCount = 0;
    private labels: { id: string; text: string; short?: string; kind: ProjectedLabel["kind"]; at: Vector3; alt: Vector3[] }[] = [];
    private labelsDirty = true;
    private selected: number | null = null;
    /** The blocks of the linked layer (`setLinked`) and the two frames around them, made when first needed. */
    private linked: readonly number[] = [];
    private linkFrames: LineSegments[] = [];
    private hover: SceneHit | null = null;
    private pointer: { x: number; y: number } | null = null;
    private hoverFrame = 0;
    private downAt: { x: number; y: number } | null = null;

    private reducedMotion: boolean;
    private active = false;
    private contextLost = false;
    private disposed = false;
    private frame = 0;
    private raf = 0;
    private userMoved = false;
    private readonly home = { position: new Vector3(), target: new Vector3(), distance: 10 };
    private sizeDirty = true;
    private clientW = 0;
    private clientH = 0;
    /** CSS pixels at the bottom of the canvas left out of the frame (`setBottomInset`). */
    private bottomInset = 0;
    private readonly resizeObserver: ResizeObserver | null;
    readonly stats: MemorySceneStats = { allocations: 0, layouts: 0, colorWrites: 0 };

    private readonly onWheel = (ev: WheelEvent): void => {
        // The wheel scrolls the page; Ctrl/Cmd + wheel zooms, so the canvas never traps scrolling.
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
        if (!d || Math.hypot(ev.clientX - d.x, ev.clientY - d.y) >= 5) {
            return;
        }
        const hit = this.hitAt(ev.clientX, ev.clientY);
        if (hit === null) {
            if (this.view === "history") {
                this.options.onPickCell?.(null);
            } else {
                this.options.onPick(null);
            }
        } else if (hit.kind === "block") {
            this.options.onPick(hit.index);
        } else if (hit.kind === "cell") {
            this.options.onPickCell?.({ row: hit.row, slot: hit.slot });
        }
    };
    private readonly onPointerMove = (ev: PointerEvent): void => {
        if (ev.buttons !== 0) {
            return;
        }
        this.pointer = { x: ev.clientX, y: ev.clientY };
        if (this.hoverFrame === 0) {
            // At most one pick per frame, however many move events arrive.
            this.hoverFrame = requestAnimationFrame(() => {
                this.hoverFrame = 0;
                this.updateHover();
            });
        }
    };
    private readonly onPointerLeave = (): void => {
        this.pointer = null;
        this.setHover(null, 0, 0);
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
        this.syncLoop();
        this.requestRender();
    };
    private readonly onControlsChange = (): void => {
        this.labelsDirty = true;
        this.requestRender();
    };
    private readonly onControlsStart = (): void => {
        this.userMoved = true;
    };

    constructor(renderer: WebGLRenderer, palette: MemoryPalette, options: MemorySceneOptions) {
        this.renderer = renderer;
        this.canvas = renderer.domElement;
        this.options = options;
        this.reducedMotion = options.reducedMotion;
        this.palette = palette;
        renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));

        this.ground.rotation.x = -Math.PI / 2;
        this.ground.visible = false;
        this.selectHull.visible = false;
        this.selectEdges.visible = false;
        this.selectEdges.renderOrder = 2;
        this.hoverHull.visible = false;
        this.scene.add(this.mapRoot);
        this.mapRoot.add(this.ground, this.selectHull, this.selectEdges, this.hoverHull);
        this.applyPalette(palette);

        this.controls = new OrbitControls(this.camera, this.canvas);
        this.controls.enableDamping = !this.reducedMotion;
        this.controls.enableZoom = false;
        this.canvas.addEventListener("wheel", this.onWheel, { passive: false });
        // A moving camera (drag, damping) asks for its next frame itself; no render loop is needed for it.
        this.controls.addEventListener("change", this.onControlsChange);
        this.controls.addEventListener("start", this.onControlsStart);
        this.canvas.addEventListener("pointerdown", this.onPointerDown);
        this.canvas.addEventListener("pointerup", this.onPointerUp);
        this.canvas.addEventListener("pointermove", this.onPointerMove);
        this.canvas.addEventListener("pointerleave", this.onPointerLeave);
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

    // -------------------------------------------------------------- state in

    private applyPalette(palette: MemoryPalette): void {
        TONES.forEach((tone, i) => this.toneColor[i]!.set(palette.tones[tone]));
        // Both inks come from the theme. Select the one with higher contrast against each block's top face.
        const text = this.textInk.set(palette.hover);
        const surface = this.toneColor[0]!;
        const luminance = (c: Color): number => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
        const contrast = (a: number, b: number): number => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        this.toneColor.forEach((color, i) => {
            const l = luminance(color);
            this.markInk[i]!.copy(contrast(l, luminance(text)) >= contrast(l, luminance(surface)) ? text : surface);
        });
        this.outlineMaterial.color.set(palette.outline);
        this.pinMaterial.color.set(palette.fault);
        this.flashMaterial.color.set(palette.flash);
        this.selectMaterial.color.set(palette.selected);
        this.selectEdgeMaterial.color.set(palette.selected);
        // The theme's text colour: it reads on the blocks and the ground of either theme.
        this.linkMaterial.color.set(palette.hover);
        this.hoverMaterial.color.set(palette.hover);
        this.groundMaterial.color.set(palette.ground);
        this.gpuShellMaterial.color.set(palette.gpuShell);
        this.gpuFillMaterial.color.set(palette.gpuFill);
        this.palette = palette;
        this.history?.applyPalette(palette, this.toneColor);
    }

    /** The tone index last written to each block's instance colour, in block order (-1: none yet). For tests. */
    get blockTones(): number[] {
        return Array.from(this.toneOf);
    }

    /** New theme colours: materials are recoloured in place and every block's colour is written again. */
    setPalette(palette: MemoryPalette): void {
        if (this.disposed) {
            return;
        }
        this.applyPalette(palette);
        this.toneOf.fill(-1);
        this.applyState(this.state);
        this.requestRender();
    }

    setReducedMotion(reduced: boolean): void {
        this.reducedMotion = reduced;
        this.controls.enableDamping = !reduced;
        if (this.flashes) {
            this.flashes.visible = !reduced;
        }
        this.syncLoop();
        this.requestRender();
    }

    /** Starts or stops all rendering (the tab is hidden, or the page is in the background). No-op when unchanged. */
    setActive(active: boolean): void {
        if (active === this.active || this.disposed) {
            return;
        }
        this.active = active;
        if (!active) {
            this.halt();
            return;
        }
        this.sizeDirty = true;
        this.syncLoop();
        this.requestRender();
    }

    /**
     * Shows a layout and the state of its blocks. The same layout object again
     * (the usual case: only residency moved) touches no instance matrix and
     * creates nothing; a different one rewrites the matrices.
     */
    show(layout: MemoryLayout, state: MemoryState): void {
        if (this.disposed) {
            return;
        }
        const moved = layout !== this.layout;
        if (moved) {
            this.applyLayout(layout);
        }
        this.applyState(state, moved);
        this.syncLoop();
        this.requestRender();
    }


    // -------------------------------------------------------------- the History view

    /** The view drawn. */
    get currentView(): SceneView {
        return this.view;
    }

    /**
     * Draws the map or the History surface. The map's meshes are only hidden: its layout, its instance buffers and
     * its counters stay as they are, so coming back writes nothing (`stats` of the map do not move). The camera is
     * framed on the view switched to.
     */
    setView(view: SceneView): void {
        if (this.disposed || view === this.view) {
            return;
        }
        this.view = view;
        this.mapRoot.visible = view === "map";
        this.history?.setVisible(view === "history");
        this.setHover(null, 0, 0);
        this.framed = view === "map" ? this.mapFramed : this.history?.current ? historyFramePoints(this.history.current) : [];
        this.labels = view === "map" ? this.mapLabels : this.historyLabels();
        this.userMoved = false;
        this.syncLoop();
        this.frameCamera();
    }

    private historyLabels(): MemoryScene["labels"] {
        const layout = this.history?.current;
        return layout ? layout.labels.map((l) => ({ id: l.id, text: l.text, ...(l.short !== undefined ? { short: l.short } : {}), kind: l.kind, at: new Vector3(l.x, l.y, l.z), alt: (l.alt ?? []).map((p) => new Vector3(p[0], p[1], p[2])) })) : [];
    }

    /**
     * Shows a History layout and its state while the History view is drawn. The same layout object again touches no
     * instance matrix and makes nothing; another one rewrites them. The camera is framed again only for another
     * model or slot count (the surface has a fixed extent), never for a history that grows or is scrubbed.
     */
    showHistory(layout: HistoryLayout, state: HistoryState): void {
        if (this.disposed) {
            return;
        }
        if (!this.history) {
            this.history = new HistoryScene(this.box, this.edges);
            this.scene.add(this.history.root);
            this.history.applyPalette(this.palette, this.toneColor);
            this.history.setVisible(this.view === "history");
        }
        const moved = this.history.show(layout, state);
        if (moved) {
            this.setHover(null, 0, 0);
            this.labels = this.historyLabels();
            this.framed = historyFramePoints(layout);
            this.labelsDirty = true;
            const framedFor = `${layout.modelKey}|${layout.slots}`;
            if (this.view === "history" && framedFor !== this.historyFramedFor) {
                this.userMoved = false;
                this.frameCamera();
            }
            this.historyFramedFor = framedFor;
        }
        this.requestRender();
    }

    /** Counters of the History view's instance buffers, layouts and colour writes (zeros before it was first shown). */
    get historyStats(): { allocations: number; layouts: number; colorWrites: number } {
        return this.history ? { ...this.history.stats } : { allocations: 0, layouts: 0, colorWrites: 0 };
    }

    /** The tone index each History cell was drawn in, in cell order. */
    get historyTones(): number[] {
        return this.history?.cellTones ?? [];
    }

    /** Marks drawn in the History view: one above each cell whose layer took hard faults. */
    get historyMarks(): number {
        return this.history?.tickCount ?? 0;
    }

    /** The column the History view frames as the linked layer's (tests). */
    get historyLinkedSlot(): number | null {
        return this.history?.linkedFrameSlot ?? null;
    }

    /** Client coordinates of the middle of a History cell's top face (tests; reads the canvas rect). */
    cellScreenPoint(row: number, slot: number): { x: number; y: number } | null {
        const b = this.history?.boxOf(row, slot);
        if (!b) {
            return null;
        }
        this.camera.updateMatrixWorld();
        tmp.set(b.x, b.y + b.sy / 2, b.z).project(this.camera);
        if (tmp.z > 1 || tmp.z < -1) {
            return null;
        }
        const rect = this.canvas.getBoundingClientRect();
        return { x: rect.left + ((tmp.x + 1) / 2) * rect.width, y: rect.top + ((1 - tmp.y) / 2) * rect.height };
    }

    private instanced(material: Material, capacity: number): InstancedMesh {
        const mesh = new InstancedMesh(this.box, material, capacity);
        mesh.count = 0;
        // One draw call either way; culling would need the bounding sphere recomputed after every layout.
        mesh.frustumCulled = false;
        this.mapRoot.add(mesh);
        this.stats.allocations += 1;
        return mesh;
    }

    private release(mesh: InstancedMesh | null): void {
        if (mesh) {
            this.mapRoot.remove(mesh);
            // Frees the instance matrix and colour buffers; the shared geometry and material stay.
            mesh.dispose();
        }
    }

    private setInstance(mesh: InstancedMesh, i: number, b: Box, grow: number): void {
        tmpMatrix.compose(tmp.set(b.x, b.y, b.z), IDENTITY, tmpScale.set(b.sx + grow, b.sy + grow, b.sz + grow));
        mesh.setMatrixAt(i, tmpMatrix);
    }

    private applyLayout(layout: MemoryLayout): void {
        const previous = this.layout;
        this.layout = layout;
        this.stats.layouts += 1;
        const n = layout.blocks.length;
        if (n > this.blockCapacity) {
            this.release(this.blocks);
            this.release(this.outlines);
            this.blockCapacity = capacityFor(n);
            this.outlines = this.instanced(this.outlineMaterial, this.blockCapacity);
            this.blocks = this.instanced(this.blockMaterial, this.blockCapacity);
        }
        if (this.blocks && this.outlines) {
            for (let i = 0; i < n; i += 1) {
                const b = layout.blocks[i]!;
                this.setInstance(this.blocks, i, b, 0);
                this.setInstance(this.outlines, i, b, OUTLINE * 2);
            }
            this.blocks.count = n;
            this.outlines.count = n;
            this.blocks.instanceMatrix.needsUpdate = true;
            this.outlines.instanceMatrix.needsUpdate = true;
        }
        // Instance i may now be another tensor: every colour is written again by the state that follows.
        if (this.toneOf.length !== n) {
            this.toneOf = new Int8Array(n);
        }
        this.toneOf.fill(-1);
        this.faultKey = "\u0000";

        // A plate under each model. The first plate stays in the scene (hidden when nothing is drawn); the others
        // exist only while a layout of several models is shown.
        while (this.grounds.length < layout.plates.length) {
            const plate = new Mesh(this.plane, this.groundMaterial);
            plate.rotation.x = -Math.PI / 2;
            this.mapRoot.add(plate);
            this.grounds.push(plate);
        }
        while (this.grounds.length > Math.max(1, layout.plates.length)) {
            this.mapRoot.remove(this.grounds.pop()!);
        }
        this.grounds.forEach((plate, i) => {
            const bb = layout.plates[i];
            plate.visible = bb !== undefined;
            if (bb) {
                plate.scale.set(bb.max[0] - bb.min[0] + 0.8, bb.max[2] - bb.min[2] + 0.8, 1);
                plate.position.set((bb.min[0] + bb.max[0]) / 2, bb.min[1] - 0.04, (bb.min[2] + bb.max[2]) / 2);
            }
        });

        while (this.gpuObjects.length < layout.gpu.length) {
            const pair = { shell: new LineSegments(this.edges, this.gpuShellMaterial), fill: new Mesh(this.box, this.gpuFillMaterial) };
            this.mapRoot.add(pair.shell, pair.fill);
            this.gpuObjects.push(pair);
        }
        while (this.gpuObjects.length > layout.gpu.length) {
            const pair = this.gpuObjects.pop()!;
            this.mapRoot.remove(pair.shell, pair.fill);
        }
        layout.gpu.forEach((g, i) => {
            const shell = this.gpuObjects[i]!.shell;
            shell.position.set(g.x, g.y, g.z);
            shell.scale.set(g.sx, g.sy, g.sz);
        });

        this.mapFramed = framePoints(layout);
        this.mapLabels = layout.labels.map((l) => ({ id: l.id, text: l.text, ...(l.short !== undefined ? { short: l.short } : {}), kind: l.kind, at: new Vector3(l.x, l.y, l.z), alt: (l.alt ?? []).map((p) => new Vector3(p[0], p[1], p[2])) }));
        if (this.view === "map") {
            this.framed = this.mapFramed;
            this.labels = this.mapLabels;
        }
        this.labelsDirty = true;

        // The indices of the old layout mean nothing in the new one; the panel selects again after `show`.
        this.selected = null;
        this.placeSelection();
        this.linked = [];
        this.placeLinked();
        this.setHover(null, 0, 0);

        const shape = (l: MemoryLayout): string => `${l.mode}|${l.columns.length}|${l.rows.length}|${l.gpu.length}`;
        if (!previous || previous.modelKey !== layout.modelKey) {
            // Another model is another object: frame it, whatever the user did to the camera before.
            this.userMoved = false;
            this.frameCamera();
        } else if (!this.userMoved && shape(previous) !== shape(layout)) {
            this.frameCamera();
        }
    }

    private applyState(state: MemoryState, moved = false): void {
        const previous = this.state;
        this.state = state;
        const layout = this.layout;
        const n = layout ? layout.blocks.length : 0;
        let changed = false;
        if (this.blocks && n > 0) {
            for (let i = 0; i < n; i += 1) {
                const tone = state.tones[i] ?? 0;
                if (tone !== this.toneOf[i]) {
                    this.blocks.setColorAt(i, this.toneColor[tone] ?? this.toneColor[0]!);
                    this.toneOf[i] = tone;
                    this.stats.colorWrites += 1;
                    changed = true;
                }
            }
            if (changed && this.blocks.instanceColor) {
                this.blocks.instanceColor.needsUpdate = true;
            }
        }

        const faultKey = state.faulted.join(",");
        if (faultKey !== this.faultKey) {
            this.faultKey = faultKey;
            this.placeFaults(state.faulted);
        }

        if (layout) {
            const gpu = state.gpuBlocks ?? [];
            const crosses = state.disagreements ?? [];
            const replace = moved
                || gpu.length !== (previous.gpuBlocks?.length ?? 0)
                || crosses.length !== (previous.disagreements?.length ?? 0)
                || gpu.some((g, i) => g.index !== previous.gpuBlocks?.[i]?.index || g.share !== previous.gpuBlocks?.[i]?.share)
                || crosses.some((index, i) => index !== previous.disagreements?.[i]);
            if (replace || changed || (state.quietTone ?? null) !== (previous.quietTone ?? null)) this.placeMarks(layout, state, gpu, crosses, replace);
            layout.gpu.forEach((g, i) => {
                const fill = this.gpuObjects[i]?.fill;
                if (!fill) {
                    return;
                }
                const share = state.gpuFill[i];
                const used = share === null || share === undefined ? 0 : Math.min(1, Math.max(0, share));
                fill.visible = used > 0;
                if (fill.visible) {
                    const h = g.sy * used;
                    fill.scale.set(g.sx * 0.94, h, g.sz * 0.94);
                    fill.position.set(g.x, g.y - g.sy / 2 + h / 2, g.z);
                }
            });
        }
    }

    /**
     * One draw call for all static stripes and crosses, regardless of how many models or tensors are shown.
     *
     * One model: a stripe and an X per block. Several models stand one behind another and the camera frames them
     * all, so a block is a few pixels wide and a mark on it a speck: there the marks are drawn per layer, at the
     * size of a layer's column. A stripe runs along the left of the column through each row's blocks (one piece per
     * row, at that row's height, across the gaps between its tensors, with a sliver of the blocks left of it so it
     * is not taken for the gap between two columns). One X stands over the column, wider than it, on a plate of
     * the surface colour in the text colour: it reaches past the blocks, so it has to read on the canvas behind
     * them as on any tone. `placementMarkCounts` then counts those pieces and Xs.
     */
    private placeMarks(layout: MemoryLayout, state: MemoryState, gpu: NonNullable<MemoryState["gpuBlocks"]>, crosses: readonly number[], moved: boolean): void {
        const perLayer = layout.models.filter((m) => m.count > 0).length > 1;
        const quiet = state.quietTone ?? null;
        const inkOfTone = (tone: number): Color => {
            const full = this.markInk[tone] ?? this.markInk[0]!;
            return tone === quiet ? tmpInk.copy(this.toneColor[tone] ?? full).lerp(full, QUIET_INK) : full;
        };
        const ink = (block: number): Color => inkOfTone(state.tones[block] ?? 0);
        // The tone most of a group's blocks have: one mark over several blocks takes the ink that reads on most of them.
        const commonTone = (blocks: readonly number[]): number => {
            const seen = [0, 0, 0, 0, 0];
            let best = 0;
            for (const index of blocks) {
                const tone = state.tones[index] ?? 0;
                seen[tone] = (seen[tone] ?? 0) + 1;
                if ((seen[tone] ?? 0) > (seen[best] ?? 0)) best = tone;
            }
            return best;
        };
        // Per layer: the offloaded blocks of each row of a column, and the blocks of each column with a disagreement.
        const bands = new Map<string, { blocks: number[]; share: number }>();
        const columns = new Map<number, number[]>();
        if (perLayer) {
            for (const { index, share } of gpu) {
                const b = layout.blocks[index];
                if (!b || !(share > 0 && share <= 1)) continue;
                const key = `${b.column}:${b.row}`;
                const band = bands.get(key);
                if (band) band.blocks.push(index);
                else bands.set(key, { blocks: [index], share });
            }
            for (const index of crosses) {
                const b = layout.blocks[index];
                if (!b) continue;
                const list = columns.get(b.column);
                if (list) list.push(index);
                else columns.set(b.column, [index]);
            }
        }
        // Every stripe has an edge under it, a little wider and longer: where the stripe's ink is the surface colour
        // (a dark stripe on a bright block in the dark theme, the colour of the gaps between blocks) the edge is in
        // the text colour, so the stripe cannot be taken for a gap. Elsewhere the edge has the stripe's own ink. The
        // edges come after every stripe and X, so their places do not depend on the tones.
        const edgeInk = (tone: number): Color => {
            const full = this.markInk[tone] ?? this.markInk[0]!;
            return tone !== quiet && full.equals(this.toneColor[0]!) && !full.equals(this.textInk) ? this.textInk : inkOfTone(tone);
        };
        const stripes = perLayer ? bands.size : gpu.filter(({ index, share }) => !!layout.blocks[index] && share > 0 && share <= 1).length;
        const edgeBase = perLayer ? stripes + columns.size * 3 : stripes + crosses.filter((index) => !!layout.blocks[index]).length * 2;
        const count = edgeBase + stripes;
        if (count > (this.marks?.instanceMatrix.count ?? 0)) {
            this.release(this.marks);
            this.marks = this.instanced(this.markMaterial, capacityFor(count));
            // After the selection's edges (renderOrder 2, no depth test): a mark on the selected block stays in sight.
            if (this.marks) this.marks.renderOrder = 3;
            moved = true;
        }
        const mesh = this.marks;
        if (!mesh) return;
        let k = 0;
        if (perLayer) {
            for (const { blocks, share } of bands.values()) {
                if (moved) {
                    let x = 0;
                    let sx = 0;
                    let top = -Infinity;
                    let back = Infinity;
                    let front = -Infinity;
                    for (const index of blocks) {
                        const b = layout.blocks[index]!;
                        x = b.x;
                        sx = b.sx;
                        top = Math.max(top, b.y + b.sy / 2);
                        back = Math.min(back, b.z - b.sz / 2);
                        front = Math.max(front, b.z + b.sz / 2);
                    }
                    // A lone cell that is partly offloaded keeps its shorter stripe, from the front as for one model.
                    const length = (front - back) * (blocks.length === 1 ? share : 1);
                    const width = sx * LAYER_STRIPE_WIDTH;
                    tmp.set(x - sx * LAYER_STRIPE_LEFT + width / 2, top + 0.02, front - length / 2);
                    mesh.setMatrixAt(k, tmpMatrix.compose(tmp, IDENTITY, tmpScale.set(width, 0.04, length)));
                    tmp.y -= 0.01;
                    mesh.setMatrixAt(edgeBase + k, tmpMatrix.compose(tmp, IDENTITY, tmpScale.set(width + sx * STRIPE_EDGE * 2, 0.02, length + sx * STRIPE_EDGE * 2)));
                }
                const tone = commonTone(blocks);
                mesh.setColorAt(edgeBase + k, edgeInk(tone));
                mesh.setColorAt(k++, inkOfTone(tone));
            }
            this.stripeCount = k;
            for (const marked of columns.values()) {
                // Over the whole column: every block of it, marked or not, is under the X.
                const column = layout.blocks[marked[0]!]!.column;
                const model = layout.models.find((m) => marked[0]! >= m.first && marked[0]! < m.first + m.count)!;
                const all: number[] = [];
                let top = -Infinity;
                let back = Infinity;
                let front = -Infinity;
                let x = 0;
                let sx = 0;
                for (let index = model.first; index < model.first + model.count; index += 1) {
                    const b = layout.blocks[index]!;
                    if (b.column !== column) continue;
                    all.push(index);
                    x = b.x;
                    sx = b.sx;
                    top = Math.max(top, b.y + b.sy / 2);
                    back = Math.min(back, b.z - b.sz / 2);
                    front = Math.max(front, b.z + b.sz / 2);
                }
                const span = sx * LAYER_CROSS_SPAN;
                if (moved) {
                    tmp.set(x, top + 0.3, (back + front) / 2);
                    mesh.setMatrixAt(k, tmpMatrix.compose(tmp, IDENTITY, tmpScale.set(span, 0.04, span)));
                }
                mesh.setColorAt(k++, this.toneColor[0]!);
                // On a column in the quiet tone the X is drawn softer, like the stripes there.
                const colour = commonTone(all) === quiet ? tmpInk.copy(this.toneColor[0]!).lerp(this.textInk, QUIET_CROSS) : this.textInk;
                for (const arm of CROSS_ARMS) {
                    if (moved) {
                        tmp.set(x, top + 0.35, (back + front) / 2);
                        mesh.setMatrixAt(k, tmpMatrix.compose(tmp, arm, tmpScale.set(span * 0.2, 0.06, span * 1.12)));
                    }
                    mesh.setColorAt(k++, colour);
                }
            }
            this.crossCount = columns.size;
        } else {
            for (const { index, share } of gpu) {
                const b = layout.blocks[index];
                if (!b || !(share > 0 && share <= 1)) continue;
                if (moved) {
                    const length = b.sz * 0.92 * share;
                    tmp.set(b.x - b.sx * 0.33, b.y + b.sy / 2 + 0.02, b.z + b.sz * 0.46 - length / 2);
                    mesh.setMatrixAt(k, tmpMatrix.compose(tmp, IDENTITY, tmpScale.set(b.sx * 0.23, 0.04, length)));
                    tmp.y -= 0.01;
                    mesh.setMatrixAt(edgeBase + k, tmpMatrix.compose(tmp, IDENTITY, tmpScale.set(b.sx * (0.23 + STRIPE_EDGE), 0.02, length + b.sx * STRIPE_EDGE)));
                }
                mesh.setColorAt(edgeBase + k, edgeInk(state.tones[index] ?? 0));
                mesh.setColorAt(k++, ink(index));
            }
            this.stripeCount = k;
            for (const index of crosses) {
                const b = layout.blocks[index];
                if (!b) continue;
                const span = Math.min(b.sx * 0.55, b.sz * 0.96);
                for (const arm of CROSS_ARMS) {
                    if (moved) {
                        tmp.set(b.x + b.sx * 0.19, b.y + b.sy / 2 + 0.02, b.z);
                        mesh.setMatrixAt(k, tmpMatrix.compose(tmp, arm, tmpScale.set(span * 0.27, 0.04, span * 1.08)));
                    }
                    mesh.setColorAt(k++, ink(index));
                }
            }
            this.crossCount = (k - this.stripeCount) / 2;
        }
        k = edgeBase + this.stripeCount;
        mesh.count = k;
        mesh.visible = k > 0;
        if (moved) mesh.instanceMatrix.needsUpdate = true;
        if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    }

    /** A pin above each faulting block (always), and a shell around it whose opacity is the flash (hidden with reduced motion). */
    private placeFaults(faulted: readonly number[]): void {
        const layout = this.layout;
        const boxes = layout ? faulted.map((i) => layout.blocks[i]).filter((b): b is NonNullable<typeof b> => b !== undefined) : [];
        if (boxes.length > this.pinCapacity) {
            this.release(this.pins);
            this.release(this.flashes);
            this.pinCapacity = capacityFor(boxes.length);
            this.pins = this.instanced(this.pinMaterial, this.pinCapacity);
            this.flashes = this.instanced(this.flashMaterial, this.pinCapacity);
            this.flashes.visible = !this.reducedMotion;
        }
        this.faultCount = boxes.length;
        if (!this.pins || !this.flashes) {
            return;
        }
        boxes.forEach((b, k) => {
            const pin: Box = { x: b.x, y: b.y + b.sy / 2 + PIN_GAP + PIN_HEIGHT / 2, z: b.z, sx: PIN_WIDTH, sy: PIN_HEIGHT, sz: Math.min(PIN_WIDTH, b.sz) };
            this.setInstance(this.pins!, k, pin, 0);
            this.setInstance(this.flashes!, k, b, 0.05);
        });
        this.pins.count = boxes.length;
        this.flashes.count = boxes.length;
        this.pins.instanceMatrix.needsUpdate = true;
        this.flashes.instanceMatrix.needsUpdate = true;
    }

    /** Marks a block as selected (null: none). Indices are those of the layout shown last. */
    setSelected(index: number | null): void {
        if (index === this.selected) {
            return;
        }
        this.selected = index;
        this.placeSelection();
        this.requestRender();
    }

    /**
     * Marks the blocks of the linked layer (none: no mark) with two frames around all of them together. Indices
     * are positions in the blocks of the layout shown last. Like the selection it moves no block and no camera,
     * and it leaves the selection's own outline as it is.
     */
    setLinked(indices: readonly number[]): void {
        if (this.disposed || (indices.length === this.linked.length && indices.every((v, i) => v === this.linked[i]))) {
            return;
        }
        this.linked = indices.slice();
        this.placeLinked();
        this.requestRender();
    }

    /** The positions `setLinked` was last given that the layout has a block for. */
    get linkedBlocks(): number[] {
        return this.linked.filter((i) => this.layout?.blocks[i] !== undefined);
    }

    private placeLinked(): void {
        const boxes = this.linked.map((i) => this.layout?.blocks[i]).filter((b): b is BlockSlot => b !== undefined);
        if (boxes.length === 0) {
            for (const frame of this.linkFrames) {
                frame.visible = false;
            }
            return;
        }
        const min = [Infinity, Infinity, Infinity];
        const max = [-Infinity, -Infinity, -Infinity];
        for (const b of boxes) {
            const centre = [b.x, b.y, b.z];
            const size = [b.sx, b.sy, b.sz];
            for (let axis = 0; axis < 3; axis += 1) {
                min[axis] = Math.min(min[axis]!, centre[axis]! - size[axis]! / 2);
                max[axis] = Math.max(max[axis]!, centre[axis]! + size[axis]! / 2);
            }
        }
        LINK_FRAME_GROW.forEach((grow, i) => {
            let frame = this.linkFrames[i];
            if (!frame) {
                frame = new LineSegments(this.edges, this.linkMaterial);
                // With the selection's edges: over the blocks, so a frame behind a nearer block stays in sight.
                frame.renderOrder = 2;
                frame.userData.linkFrame = true;
                this.linkFrames[i] = frame;
                this.mapRoot.add(frame);
            }
            frame.visible = true;
            frame.position.set((min[0]! + max[0]!) / 2, (min[1]! + max[1]!) / 2, (min[2]! + max[2]!) / 2);
            frame.scale.set(max[0]! - min[0]! + grow, max[1]! - min[1]! + grow, max[2]! - min[2]! + grow);
        });
    }

    private placeSelection(): void {
        const b = this.selected !== null ? this.layout?.blocks[this.selected] : undefined;
        this.selectHull.visible = b !== undefined;
        this.selectEdges.visible = b !== undefined;
        if (b) {
            this.selectHull.position.set(b.x, b.y, b.z);
            this.selectHull.scale.set(b.sx + 0.14, b.sy + 0.14, b.sz + 0.14);
            this.selectEdges.position.copy(this.selectHull.position);
            this.selectEdges.scale.copy(this.selectHull.scale);
        }
    }

    // -------------------------------------------------------------- pointer

    private boxOf(hit: SceneHit | null): Box | undefined {
        if (!hit || !this.layout) {
            return undefined;
        }
        return hit.kind === "block" ? this.layout.blocks[hit.index] : hit.kind === "gpu" ? this.layout.gpu[hit.index] : undefined;
    }

    private setHover(hit: SceneHit | null, clientX: number, clientY: number): void {
        const same = hit === this.hover || (hit !== null && this.hover !== null && sameHit(hit, this.hover));
        if (!same) {
            this.hover = hit;
            const b = hit?.kind === "block" ? this.boxOf(hit) : undefined;
            this.hoverHull.visible = b !== undefined;
            if (b) {
                this.hoverHull.position.set(b.x, b.y, b.z);
                this.hoverHull.scale.set(b.sx + 0.09, b.sy + 0.09, b.sz + 0.09);
            }
            this.history?.setHover(hit?.kind === "cell" ? hit : null);
            this.canvas.style.cursor = hit?.kind === "block" || hit?.kind === "cell" ? "pointer" : "";
            this.requestRender();
        }
        if (hit !== null || !same) {
            // A hit that stays the same still reports the pointer, so the label follows it.
            this.options.onHover(hit, clientX, clientY);
        }
    }

    private updateHover(): void {
        if (!this.pointer || !this.canWork()) {
            return;
        }
        this.setHover(this.hitAt(this.pointer.x, this.pointer.y), this.pointer.x, this.pointer.y);
    }

    /** What is under a client point: the nearest block or GPU column, or null. */
    hitAt(clientX: number, clientY: number): SceneHit | null {
        const layout = this.layout;
        if (this.view === "history" ? this.history?.current == null : !layout) {
            return null;
        }
        // Per click or hover frame, never per rendered frame: the rect is read fresh so a scrolled page picks correctly.
        const rect = this.canvas.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) {
            return null;
        }
        const ndc = new Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
        this.camera.updateMatrixWorld();
        this.raycaster.setFromCamera(ndc, this.camera);
        const o = this.raycaster.ray.origin;
        const d = this.raycaster.ray.direction;
        const origin: Vec3 = [o.x, o.y, o.z];
        const direction: Vec3 = [d.x, d.y, d.z];
        if (this.view === "history") {
            const cell = this.history!.hit(origin, direction);
            return cell ? { kind: "cell", row: cell.row, slot: cell.slot } : null;
        }
        if (!layout) {
            return null;
        }
        const block = pickBox(origin, direction, layout.blocks);
        const gpu = pickBox(origin, direction, layout.gpu);
        if (block && (!gpu || block.distance <= gpu.distance)) {
            return { kind: "block", index: block.index };
        }
        return gpu ? { kind: "gpu", index: gpu.index } : null;
    }

    /** Client coordinates of the middle of a block's top face (tests; reads the canvas rect, so not for per-frame use). */
    screenPoint(index: number): { x: number; y: number } | null {
        const b = this.layout?.blocks[index];
        if (!b) {
            return null;
        }
        this.camera.updateMatrixWorld();
        tmp.set(b.x, b.y + b.sy / 2, b.z).project(this.camera);
        if (tmp.z > 1 || tmp.z < -1) {
            return null;
        }
        const rect = this.canvas.getBoundingClientRect();
        return { x: rect.left + ((tmp.x + 1) / 2) * rect.width, y: rect.top + ((1 - tmp.y) / 2) * rect.height };
    }

    /**
     * Client rectangle around a block as drawn: the bounds of its eight projected corners (tests; reads the canvas
     * rect, so not for per-frame use). Null when the block does not exist or a corner is outside the depth range.
     */
    screenBox(index: number): { left: number; top: number; right: number; bottom: number } | null {
        return this.projectedBox(this.layout?.blocks[index]);
    }

    /** As `screenBox`, for the GPU column at `index` of the layout. */
    gpuBox(index: number): { left: number; top: number; right: number; bottom: number } | null {
        return this.projectedBox(this.layout?.gpu[index]);
    }

    private projectedBox(b: Box | undefined): { left: number; top: number; right: number; bottom: number } | null {
        if (!b) {
            return null;
        }
        this.camera.updateMatrixWorld();
        const rect = this.canvas.getBoundingClientRect();
        let left = Infinity;
        let top = Infinity;
        let right = -Infinity;
        let bottom = -Infinity;
        for (let corner = 0; corner < 8; corner += 1) {
            tmp.set(b.x + (corner & 1 ? 0.5 : -0.5) * b.sx, b.y + (corner & 2 ? 0.5 : -0.5) * b.sy, b.z + (corner & 4 ? 0.5 : -0.5) * b.sz).project(this.camera);
            if (tmp.z > 1 || tmp.z < -1) {
                return null;
            }
            const x = rect.left + ((tmp.x + 1) / 2) * rect.width;
            const y = rect.top + ((1 - tmp.y) / 2) * rect.height;
            left = Math.min(left, x);
            right = Math.max(right, x);
            top = Math.min(top, y);
            bottom = Math.max(bottom, y);
        }
        return { left, top, right, bottom };
    }

    // -------------------------------------------------------------- camera

    /**
     * Leaves `px` CSS pixels at the bottom of the canvas out of the frame: what is drawn is fitted into the part
     * above them and the picture is moved up by half of them. The panel gives the height of the key's rows after
     * its first (the frame's own air is enough for one row), so a key that wraps does not cover the nearest model.
     * A camera the user moved keeps its place and is only shifted. Main thread, like every call here.
     */
    setBottomInset(px: number): boolean {
        const inset = Number.isFinite(px) ? Math.max(0, Math.round(px)) : 0;
        if (inset === this.bottomInset) {
            return false;
        }
        this.bottomInset = inset;
        this.applyInset();
        if (!this.userMoved) {
            this.frameCamera();
        } else {
            this.labelsDirty = true;
            this.requestRender();
        }
        return true;
    }

    /** The share of the canvas height that is framed: all of it without an inset. */
    private framedShare(): number {
        return this.bottomInset > 0 && this.clientH > this.bottomInset * 2 ? (this.clientH - this.bottomInset) / this.clientH : 1;
    }

    /** Moves the picture up by half the inset (a view offset: picking and the labels project through the same matrix). */
    private applyInset(): void {
        if (this.framedShare() < 1) {
            this.camera.setViewOffset(this.clientW, this.clientH, 0, this.bottomInset / 2, this.clientW, this.clientH);
        } else if (this.camera.view?.enabled) {
            this.camera.clearViewOffset();
        }
    }

    /** Frames everything drawn from in front and above, at the smallest distance that shows all of it. */
    private frameCamera(): void {
        // With an inset the frame is shorter: the same horizontal view, a smaller vertical one.
        const share = this.framedShare();
        const fov = share === 1 ? this.camera.fov : (Math.atan(Math.tan((this.camera.fov * Math.PI) / 360) * share) * 360) / Math.PI;
        const fit = fitCamera(this.framed, VIEW_DIRECTION, fov, this.camera.aspect / share, FIT_MARGIN);
        const distance = Math.max(4, fit.distance);
        this.home.distance = distance;
        this.home.target.set(fit.target[0], fit.target[1], fit.target[2]);
        this.home.position.set(VIEW_DIRECTION[0], VIEW_DIRECTION[1], VIEW_DIRECTION[2]).normalize().multiplyScalar(distance).add(this.home.target);
        // The clip planes follow the model: a deep model is far away, a small one close.
        this.camera.near = Math.max(0.05, distance / 400);
        this.camera.far = distance * 8 + 50;
        this.camera.updateProjectionMatrix();
        this.camera.position.copy(this.home.position);
        this.controls.target.copy(this.home.target);
        this.controls.update();
        this.labelsDirty = true;
        this.requestRender();
    }

    /** Back to the framed view; the camera follows the model's shape and the canvas size again. */
    reset(): void {
        this.userMoved = false;
        this.sizeDirty = true;
        this.syncSize();
        this.frameCamera();
    }

    /** Camera buttons (and Ctrl/Cmd + wheel): rotate around the target, tilt, or move closer or away. */
    nudge(action: CameraNudge): void {
        this.userMoved = true;
        const offset = this.camera.position.clone().sub(this.controls.target);
        if (action === "in" || action === "out") {
            const length = Math.min(this.home.distance * 5, Math.max(this.home.distance * 0.04, offset.length() * (action === "in" ? 0.85 : 1 / 0.85)));
            offset.setLength(length);
        } else {
            const axis = action === "left" || action === "right" ? new Vector3(0, 1, 0) : new Vector3().crossVectors(offset, new Vector3(0, 1, 0)).normalize();
            const angle = (action === "left" || action === "up" ? 1 : -1) * (Math.PI / 12);
            offset.applyAxisAngle(axis, angle);
        }
        this.camera.position.copy(this.controls.target).add(offset);
        this.controls.update();
        this.labelsDirty = true;
        this.requestRender();
    }

    // -------------------------------------------------------------- rendering

    /** Draw calls and triangles of the last rendered frame (renderer.info; tests use it to see that WebGL drew). */
    get frameStats(): { calls: number; triangles: number; frames: number } {
        const r = this.renderer.info.render;
        return { calls: r.calls, triangles: r.triangles, frames: r.frame };
    }

    /** True while the render loop runs (a faulting block flashes); a still scene draws single frames on demand. */
    get animating(): boolean {
        return this.raf !== 0;
    }

    /** True between a lost WebGL context and its restore. */
    get isContextLost(): boolean {
        return this.contextLost;
    }

    /** Instances drawn: blocks, and fault markers. */
    get instanceCounts(): { blocks: number; faults: number } {
        return { blocks: this.blocks?.count ?? 0, faults: this.faultCount };
    }

    /** Stripes drawn and crosses drawn (two instances per cross). */
    get placementMarkCounts(): { gpu: number; disagreements: number } {
        return { gpu: this.stripeCount, disagreements: this.crossCount };
    }

    /** Projects the labels again at the next frame: something over the canvas that they keep clear of changed its size. */
    invalidateLabels(): void {
        this.labelsDirty = true;
        this.requestRender();
    }

    /** Re-reads the canvas size at the next frame (the window was resized). */
    resize(): void {
        this.sizeDirty = true;
        this.requestRender();
    }

    /** Applies a changed canvas size; true when it changed. With a ResizeObserver the size is read only after it reported a change. */
    private syncSize(): boolean {
        if (this.resizeObserver && !this.sizeDirty) {
            return false;
        }
        const w = this.canvas.clientWidth;
        const h = this.canvas.clientHeight;
        if (w === 0 || h === 0) {
            return false;
        }
        this.sizeDirty = false;
        if (w === this.clientW && h === this.clientH) {
            return false;
        }
        this.clientW = w;
        this.clientH = h;
        this.renderer.setSize(w, h, false);
        this.camera.aspect = w / h;
        this.camera.updateProjectionMatrix();
        this.applyInset();
        this.labelsDirty = true;
        return true;
    }

    private canWork(): boolean {
        return this.active && !this.contextLost && !this.disposed;
    }

    /** Stops the loop and any pending frame. */
    private halt(): void {
        this.syncLoop();
        if (this.frame !== 0) {
            cancelAnimationFrame(this.frame);
            this.frame = 0;
        }
        if (this.hoverFrame !== 0) {
            cancelAnimationFrame(this.hoverFrame);
            this.hoverFrame = 0;
        }
    }

    /** Asks for one frame. No-op while a frame is already coming (requested, or the render loop runs). */
    requestRender(): void {
        if (this.frame !== 0 || this.raf !== 0 || !this.canWork()) {
            return;
        }
        this.frame = requestAnimationFrame((t) => {
            this.frame = 0;
            this.draw(t);
        });
    }

    /** The render loop runs only while something animates on its own: the flash of a faulting block. */
    private syncLoop(): void {
        // Only the map flashes; nothing of the History view animates.
        const want = this.canWork() && !this.reducedMotion && this.faultCount > 0 && this.view === "map";
        if (want && this.raf === 0) {
            if (this.frame !== 0) {
                // The loop draws the next frame; a single frame on top of it would draw twice.
                cancelAnimationFrame(this.frame);
                this.frame = 0;
            }
            const loop = (t: number): void => {
                this.raf = requestAnimationFrame(loop);
                this.draw(t);
            };
            this.raf = requestAnimationFrame(loop);
        } else if (!want && this.raf !== 0) {
            cancelAnimationFrame(this.raf);
            this.raf = 0;
        }
    }

    private draw(t: number): void {
        if (!this.canWork()) {
            return;
        }
        if (this.syncSize() && !this.userMoved) {
            // Keep the model framed when the canvas changes shape (window, inspector splitter).
            this.frameCamera();
        }
        if (!this.reducedMotion) {
            // With damping a still-moving camera dispatches "change", which requests the next frame.
            this.controls.update();
        }
        this.flashMaterial.opacity = this.reducedMotion || this.faultCount === 0 ? 0 : 0.06 + 0.42 * (0.5 + 0.5 * Math.sin((t / 1000) * PULSE_HZ * Math.PI * 2));
        this.renderer.render(this.scene, this.camera);
        if (this.labelsDirty && this.options.onLabels) {
            this.labelsDirty = false;
            const w = this.clientW;
            const h = this.clientH;
            const project = (at: Vector3): { x: number; y: number; visible: boolean } => {
                tmp.copy(at).project(this.camera);
                const inFront = tmp.z >= -1 && tmp.z <= 1;
                return { x: inFront ? ((tmp.x + 1) / 2) * w : 0, y: inFront ? ((1 - tmp.y) / 2) * h : 0, visible: inFront };
            };
            this.options.onLabels(
                this.labels.map((l) => {
                    const label: ProjectedLabel = { id: l.id, text: l.text, kind: l.kind, ...project(l.at) };
                    if (l.alt.length > 0) {
                        label.alt = l.alt.map(project);
                    }
                    if (l.short !== undefined) {
                        label.short = l.short;
                    }
                    return label;
                }),
                w,
                h,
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
        this.canvas.removeEventListener("wheel", this.onWheel);
        this.canvas.removeEventListener("pointerdown", this.onPointerDown);
        this.canvas.removeEventListener("pointerup", this.onPointerUp);
        this.canvas.removeEventListener("pointermove", this.onPointerMove);
        this.canvas.removeEventListener("pointerleave", this.onPointerLeave);
        this.canvas.removeEventListener("webglcontextlost", this.onContextLost);
        this.canvas.removeEventListener("webglcontextrestored", this.onContextRestored);
        this.resizeObserver?.disconnect();
        this.controls.removeEventListener("change", this.onControlsChange);
        this.controls.removeEventListener("start", this.onControlsStart);
        this.controls.dispose();
        this.release(this.blocks);
        this.release(this.outlines);
        this.release(this.pins);
        this.release(this.flashes);
        this.release(this.marks);
        this.history?.dispose();
        this.history = null;
        this.blocks = null;
        this.outlines = null;
        this.pins = null;
        this.flashes = null;
        this.marks = null;
        this.stripeCount = 0;
        this.crossCount = 0;
        this.blockCapacity = 0;
        this.pinCapacity = 0;
        this.gpuObjects.length = 0;
        this.grounds.length = 0;
        this.linkFrames = [];
        this.linked = [];
        this.scene.clear();
        this.labels = [];
        this.framed = [];
        this.layout = null;
        this.box.dispose();
        this.edges.dispose();
        this.plane.dispose();
        for (const m of this.materials) {
            m.dispose();
        }
        this.renderer.dispose();
        // Dropping the last reference does not free a WebGL context promptly; browsers also cap live contexts.
        this.renderer.forceContextLoss();
    }
}
