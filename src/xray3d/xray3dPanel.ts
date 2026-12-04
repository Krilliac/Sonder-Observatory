/**
 * 3D Memory tab (lazy chunk: this module and three.js load on first use).
 *
 * One block per GGUF tensor of the model Sonder X-ray watches, placed by
 * layer and tensor group, sized by bytes and coloured by how much of it is
 * resident in RAM at the replay cursor, or, by the "Colour by" switch, by its
 * cumulative hard faults or by the time since its residency last changed. The
 * scene is drawn by scene.ts from the layout of layout.ts; this module owns
 * the DOM around it: the model picker, the "Colour by" switch, the camera
 * buttons, the colour key inside the canvas frame, the
 * hover label, the selection readout under the canvas, the legend, the GPU
 * list and the tensor table (the text alternative of the canvas and the whole
 * view without WebGL).
 *
 * It displays only what the visible X-ray events carry (model.ts) and never
 * talks to X-ray itself.
 */
import type { ObservatoryEvent } from "../protocol/events";
import { h } from "../renderer/dom";
import { fmtBytes, xrayMappingSuffix, xrayMappingTitle, type XrayGpuAdapter } from "../xray/model";
// The tone classes (.xray-cold ... .xray-full) of the flat Memory panel colour the legend and the table here too.
import "../xray/xray.css";
import { layoutKey, layoutModel, type Bounds, type MemoryLayout } from "./layout";
import { buildXray3dView, xray3dStamp, type Xray3dModel, type Xray3dView } from "./model";
import {
    buildRows,
    canvasNoteText,
    chooseModel,
    COLOUR_LABEL,
    COLOUR_LEDE,
    COLOUR_STATUS_ID,
    colourKey,
    colourLegend,
    colourReasonId,
    colourReasonText,
    colourScale,
    colourUnavailable,
    cullLabels,
    faultLegendText,
    faultsTraced,
    FILE_ORDER,
    memoryNotices,
    modelFacts,
    modelOptionLabels,
    nextSort,
    resolveColourBy,
    rowFacts,
    rowTone,
    sortRows,
    summaryText,
    tableCountText,
    UNTRACED_TEXT,
    XRAY3D_HINT,
    type ColourScale,
    type MemoryRow,
    type ProjectedLabel,
    type SortState,
} from "./readout";
import {
    createMemoryRenderer,
    MemoryScene,
    readMemoryPalette,
    type CameraNudge,
    type MemoryPalette,
    type MemorySceneStats,
    type MemoryState,
    type SceneHit,
} from "./scene";
import { TensorTable } from "./tensorTable";
import { COLOUR_MODES, fmtPercent, TONES, type Xray3dColourBy } from "./tones";
import "./xray3d.css";

export interface Xray3dCallbacks {
    /** Opens an evidence event in the Inspector (no cursor move). */
    onInspect(event: ObservatoryEvent): void;
    /** Evidence ids of the selection, for highlighting in the timeline and the event table (empty = none). */
    onEvidence(ids: string[]): void;
}

export interface Xray3dInput {
    /** Events at or before the replay cursor, in replay order. */
    visible: readonly ObservatoryEvent[];
}

export interface Xray3dTestHook {
    webgl: boolean;
    /** What the tab shows: "hint" (no X-ray events), "tensors", "layers" or "empty". */
    mode(): string;
    modelKey(): string | null;
    /** Block instances the scene draws (0 without WebGL). */
    blockCount(): number;
    /** Rows of the table. */
    rowCount(): number;
    /** Row ids (tensor names) in block order. */
    blockIds(): string[];
    /** Client coordinates of the middle of a block's top face. */
    screenPoint(id: string): { x: number; y: number } | null;
    /** Client rectangle around a block as drawn (the bounds of its projected corners). */
    screenBox(id: string): { left: number; top: number; right: number; bottom: number } | null;
    /** Client rectangle around the GPU column at `index` as drawn (null when there is none). */
    gpuBox(index: number): { left: number; top: number; right: number; bottom: number } | null;
    selected(): string | null;
    /** Ids of the blocks marked as faulting since X-ray's latest sample at the cursor. */
    faulted(): string[];
    animating(): boolean;
    reducedMotion(): boolean;
    /** Last frame's WebGL draw calls and triangles (null without WebGL). */
    frameStats(): { calls: number; triangles: number; frames: number } | null;
    /** How often instance buffers were made, layouts applied and colours written (null without WebGL). */
    sceneStats(): MemorySceneStats | null;
    /** The colours the scene was last given (null without WebGL). */
    palette(): MemoryPalette | null;
    /** What the blocks are coloured by at the cursor: the user's choice, or "resident" while the choice's data is not in view. */
    colourBy(): Xray3dColourBy;
    /** The tone index (a position in TONES) the scene last drew each block in, in block order (empty without WebGL). */
    blockTones(): number[];
}

declare global {
    interface Window {
        /** Read-only hook for e2e tests of the 3D Memory tab. */
        __observatoryXray3d?: Xray3dTestHook;
    }
}

type CameraAction = CameraNudge | "reset";

const CAMERA_BUTTONS: readonly (readonly [CameraNudge, string, string])[] = [
    ["left", "Rotate left", "⟲"],
    ["right", "Rotate right", "⟳"],
    ["up", "Tilt up", "↑"],
    ["down", "Tilt down", "↓"],
    ["in", "Zoom in", "+"],
    ["out", "Zoom out", "−"],
];

function cameraControls(onAction: (action: CameraAction) => void): HTMLElement {
    const group = h(
        "div",
        { class: "x3d-camera", role: "group", "aria-label": "Camera" },
        ...CAMERA_BUTTONS.map(([action, label, glyph]) =>
            h("button", { type: "button", class: "small x3d-cam-btn", "data-camera": action, "aria-label": label, title: label, text: glyph }),
        ),
        h("button", { type: "button", class: "small", "data-camera": "reset", text: "Reset view" }),
        // The scene also takes Cmd + wheel; this tab does not detect the platform, so the hint names Ctrl only.
        h("span", { class: "muted small x3d-cam-hint", text: "Drag to rotate · right-drag to pan · Ctrl+wheel to zoom" }),
    );
    group.addEventListener("click", (ev) => {
        const action = (ev.target as HTMLElement).closest<HTMLElement>("[data-camera]")?.dataset.camera as CameraAction | undefined;
        if (action) {
            onAction(action);
        }
    });
    return group;
}

/** Models whose last drawn extent is remembered (a re-map is a new model, so a long live session sees many). */
const EXTENTS_KEPT = 32;

function isSynthetic(view: Xray3dView, model: Xray3dModel): boolean {
    return view.events.get(model.latestEventId)?.producer.synthetic === true;
}

/** Share of an adapter's dedicated memory the process holds, or null when X-ray reports no total. */
function gpuShare(g: XrayGpuAdapter): number | null {
    return g.dedicatedTotal > 0 ? Math.min(1, Math.max(0, g.processDedicated / g.dedicatedTotal)) : null;
}

function gpuVramText(g: XrayGpuAdapter): string {
    const share = gpuShare(g);
    return share === null
        ? `process VRAM ${fmtBytes(g.processDedicated)} (adapter total not reported)`
        : `process VRAM ${fmtBytes(g.processDedicated)} of ${fmtBytes(g.dedicatedTotal)} (${fmtPercent(share)})`;
}

/**
 * Owns its DOM subtree, the scene (with the renderer and its WebGL context)
 * and the listeners it adds to `document`, `window` and the motion media
 * query; `dispose` releases them. Main thread only.
 */
export class Xray3dPanel {
    readonly element: HTMLElement;
    private readonly cb: Xray3dCallbacks;
    private readonly hint: HTMLElement;
    private readonly body: HTMLElement;
    private readonly pickerLabel: HTMLElement;
    private readonly picker: HTMLSelectElement;
    private readonly modelName: HTMLElement;
    private readonly syntheticTag: HTMLElement;
    private readonly unmappedTag: HTMLElement;
    private readonly facts: HTMLElement;
    private readonly lede: HTMLElement;
    /** The radio button of each mode of "Colour by". */
    private readonly colourInputs = new Map<Xray3dColourBy, HTMLInputElement>();
    /** Under the control, for everyone and always while an option is disabled: one line per disabled option saying why. Not a live region. */
    private readonly colourReasons: HTMLElement;
    /** Says once that a chosen mode's data went away and Resident is shown; empty otherwise. */
    private readonly colourStatus: HTMLElement;
    private readonly camera: HTMLElement;
    private readonly notices: HTMLElement;
    private readonly canvasWrap: HTMLElement;
    private readonly canvas: HTMLCanvasElement;
    private readonly labels: HTMLElement;
    private readonly key: HTMLElement;
    private readonly keyTitle: HTMLElement;
    /** The key's five entries in the order shown: each one's list item, swatch and text follow the mode (`renderKey`). */
    private readonly keyItems: { item: HTMLElement; swatch: HTMLElement; text: Text }[];
    private readonly keyNote: HTMLElement;
    private readonly hoverLabel: HTMLElement;
    private readonly canvasNote: HTMLElement;
    private readonly legend: HTMLElement;
    private readonly summary: HTMLElement;
    private readonly selection: HTMLElement;
    private readonly gpuSection: HTMLElement;
    private readonly gpuList: HTMLElement;
    private readonly tableTitle: HTMLElement;
    private readonly tableCount: HTMLElement;
    private readonly fileOrder: HTMLButtonElement;
    private readonly motionNote: HTMLElement;
    private readonly table: TensorTable;
    /** Reports when the table or its scroll box changes size; null where the browser has no ResizeObserver (the table is then measured after each render). */
    private readonly tableObserver: ResizeObserver | null;
    /** Whether the table is wider than its box (`TensorTable.overflowsSideways`), as last measured. */
    private tableOverflows = false;
    private scene: MemoryScene | null = null;
    private palette: MemoryPalette | null = null;
    private readonly webgl: boolean;
    private contextLost = false;
    private active = false;
    private readonly motion: MediaQueryList | null;

    private stamp: string | null = null;
    private firstVisible: ObservatoryEvent | null = null;
    private dirty = true;
    private view: Xray3dView = { present: false, models: [], gpu: [], events: new Map() };
    private model: Xray3dModel | null = null;
    /** The model the user picked; kept while absent, so it comes back when the cursor returns to it. */
    private userKey: string | null = null;
    private pickerStamp = "";
    private rows: MemoryRow[] = [];
    private readonly rowsById = new Map<string, MemoryRow>();
    private layout: MemoryLayout = layoutModel(null, []);
    /**
     * Per model key, the bounds its blocks had when they were last drawn: an unmapped model's scene is framed by
     * them, so the GPU columns stay where and as large as they were. At most `EXTENTS_KEPT` entries, oldest out.
     */
    private readonly extents = new Map<string, Bounds>();
    /**
     * The user's sort. A sort by "Last change" is kept while that column is away with its mode (the table is then in
     * file order, `shownSort`) and applies again when the mode returns, as the colour choice does.
     */
    private sort: SortState = FILE_ORDER;
    /** The user's choice of "Colour by". Kept as long as the panel lives (not across reloads), also while its data is not in view. */
    private colourChosen: Xray3dColourBy = "resident";
    /** What the blocks are coloured by at the cursor (the choice, or Resident while the choice's data is away) and the numbers its tones are fitted to. */
    private scale: ColourScale = colourScale("resident", null, []);
    private colourStamp = "";
    private keyStamp = "";
    private selectedId: string | null = null;
    /** How the selection reads when its row is no longer shown: the row's display name, never its id. */
    private selectedLabel: { name: string; what: "tensor" | "layer cell" } | null = null;
    private hover: SceneHit | null = null;
    private hoverStamp = "";
    private labelStamp = "";
    private legendStamp = "";
    private noticeStamp = "";
    private gpuStamp = "";
    private selectionStamp = "";

    private readonly onMotionChange = (): void => {
        this.scene?.setReducedMotion(this.reducedMotion());
        this.renderMotionNote();
        this.legendStamp = "";
        this.renderLegend();
    };
    private readonly onVisibilityChange = (): void => this.scene?.setActive(this.active && !document.hidden);
    private readonly onWindowResize = (): void => {
        this.scene?.resize();
        if (!this.tableObserver) {
            this.measureTable();
        }
    };

    constructor(cb: Xray3dCallbacks) {
        this.cb = cb;
        this.motion = window.matchMedia?.("(prefers-reduced-motion: reduce)") ?? null;
        this.hint = h("p", { class: "muted x3d-hint", "data-testid": "x3d-hint", text: XRAY3D_HINT, hidden: true });
        this.picker = h("select", { id: "x3d-model" });
        this.pickerLabel = h("label", { class: "x3d-picker", hidden: true }, h("span", { text: "Model" }), this.picker);
        this.modelName = h("strong", { class: "x3d-model-name" });
        this.syntheticTag = h("span", { class: "tag tag-synthetic", hidden: true, text: "synthetic" });
        this.unmappedTag = h("span", { class: "tag x3d-unmapped", hidden: true, text: "unmapped" });
        this.facts = h("span", { class: "muted small x3d-facts" });
        // Native radio buttons: Tab reaches the group once and the arrow keys move the choice, skipping a disabled mode.
        const colourOptions = COLOUR_MODES.map((by) => {
            const input = h("input", { type: "radio", name: "x3d-colour-by", value: by, checked: by === this.colourChosen });
            this.colourInputs.set(by, input);
            // "change" covers the arrow keys and a click on another mode; "click" also a click on Resident while it
            // stands in for a mode whose data is away (it is already checked then, so nothing changes).
            const choose = (): void => {
                if (input.checked) {
                    this.setColourBy(by);
                }
            };
            input.addEventListener("change", choose);
            input.addEventListener("click", choose);
            return h("label", { class: "x3d-colour-option", "data-colour": by }, input, COLOUR_LABEL[by]);
        });
        this.colourReasons = h("p", { class: "muted small x3d-colour-reasons" });
        this.colourStatus = h("p", { id: COLOUR_STATUS_ID, class: "muted small x3d-colour-status", role: "status" });
        const colour = h(
            "div",
            { class: "x3d-colour" },
            h("div", { class: "x3d-colour-by", role: "radiogroup", "aria-labelledby": "x3d-colour-label" }, h("span", { id: "x3d-colour-label", class: "x3d-colour-label", text: "Colour by" }), ...colourOptions),
            this.colourReasons,
            this.colourStatus,
        );
        this.camera = cameraControls((action) => {
            if (action === "reset") {
                this.scene?.reset();
            } else {
                this.scene?.nudge(action);
            }
        });
        this.notices = h("div", { class: "x3d-notices" });
        this.canvas = h("canvas", { class: "x3d-canvas", role: "img", "aria-label": "3D memory map", "aria-describedby": "x3d-summary" });
        this.labels = h("div", { class: "x3d-labels", "aria-hidden": "true" });
        this.hoverLabel = h("div", { class: "x3d-hover", "aria-hidden": "true", hidden: true });
        this.canvasNote = h("p", { class: "muted x3d-canvas-note", hidden: true });
        // The five tones, inside the canvas frame so the colours are explained without scrolling. Text, not a picture:
        // it is the legend of the block colours for everyone. Pointer events pass through it to the canvas. Its name,
        // heading and entries follow "Colour by" (`renderKey`): the same five swatches in every mode, listed in the
        // order of the mode's values, each beside what it means there.
        const key = colourKey(this.scale);
        this.keyTitle = h("span", { class: "x3d-key-title", text: key.title });
        this.keyItems = key.entries.map((entry) => {
            const tone = TONES[entry.tone]!;
            const swatch = h("span", { class: `x3d-tone xray-${tone}`, "aria-hidden": "true" });
            const text = document.createTextNode(entry.text);
            return { item: h("li", { "data-tone": tone }, swatch, text), swatch, text };
        });
        this.keyNote = h("span", { class: "x3d-key-note", hidden: true });
        this.key = h(
            "div",
            { class: "x3d-key", role: "group", "aria-label": key.label, "data-colour": this.scale.by, hidden: true },
            this.keyTitle,
            h("ul", { class: "x3d-key-tones" }, ...this.keyItems.map((k) => k.item)),
            this.keyNote,
        );
        this.canvasWrap = h("div", { class: "x3d-canvas-wrap" }, this.canvas, this.labels, this.key, this.canvasNote, this.hoverLabel);
        this.legend = h("ul", { class: "legend x3d-legend", "aria-label": "3D Memory legend" });
        this.summary = h("p", { id: "x3d-summary", class: "muted small x3d-summary" });
        this.selection = h("div", { class: "x3d-selection", "aria-live": "polite" });
        this.gpuList = h("ul", { class: "x3d-gpu-list" });
        this.gpuSection = h("section", { class: "x3d-gpu", "aria-labelledby": "x3d-gpu-title", hidden: true }, h("h3", { id: "x3d-gpu-title", text: "GPU memory of the process" }), this.gpuList);
        this.tableTitle = h("h3", { id: "x3d-tensors-title", text: "Tensors" });
        this.tableCount = h("span", { class: "muted small x3d-table-count" });
        this.fileOrder = h("button", { type: "button", class: "small", text: "File order", title: "Sort the table in the order of the model file" });
        this.motionNote = h("span", { class: "muted small x3d-motion" });
        this.lede = h("p", { class: "muted small x3d-lede", text: COLOUR_LEDE[this.scale.by] });
        this.table = new TensorTable({
            onActivate: (row) => this.select(row.id, "table"),
            onSort: (key) => this.setSort(nextSort(this.shownSort(), key)),
        });
        // After layout, so measuring costs no extra one; it also fires when the tab is shown (the box gets its size).
        this.tableObserver = typeof ResizeObserver === "function" ? new ResizeObserver(() => this.measureTable()) : null;
        for (const el of this.table.sized) {
            this.tableObserver?.observe(el);
        }
        this.fileOrder.addEventListener("click", () => this.setSort(FILE_ORDER));
        this.picker.addEventListener("change", () => {
            this.userKey = this.picker.value;
            this.dirty = true;
            this.render();
        });

        this.body = h(
            "div",
            { class: "x3d-body" },
            h(
                "div",
                { class: "x3d-bar" },
                h("div", { class: "x3d-model" }, this.pickerLabel, this.modelName, this.syntheticTag, this.unmappedTag, this.facts),
                colour,
                this.camera,
            ),
            this.notices,
            this.canvasWrap,
            // Directly under the canvas: a click in the scene shows its result without scrolling.
            this.selection,
            this.legend,
            this.summary,
            this.gpuSection,
            h(
                "section",
                { class: "x3d-tensors", "aria-labelledby": "x3d-tensors-title" },
                h("div", { class: "x3d-tensors-head" }, this.tableTitle, this.tableCount, this.fileOrder),
                this.table.element,
            ),
        );
        this.element = h(
            "section",
            { class: "x3d", "aria-labelledby": "x3d-title", tabindex: -1 },
            h(
                "div",
                { class: "x3d-head" },
                h("h2", { id: "x3d-title", text: "3D Memory" }),
                this.lede,
                this.motionNote,
            ),
            this.hint,
            this.body,
        );
        this.element.addEventListener("keydown", (ev) => {
            if (ev.key === "Escape" && this.selectedId !== null) {
                this.select(null, "table");
            }
        });

        const renderer = createMemoryRenderer(this.canvas);
        this.webgl = renderer !== null;
        if (renderer) {
            this.scene = new MemoryScene(renderer, this.readPalette(), {
                reducedMotion: this.reducedMotion(),
                onPick: (index) => this.select(index === null ? null : (this.rows[index]?.id ?? null), "scene"),
                onHover: (hit, x, y) => this.showHover(hit, x, y),
                onLabels: (labels, width, height) => this.placeLabels(labels, width, height),
                onContextLost: () => this.setContextLost(true),
                onContextRestored: () => this.setContextLost(false),
            });
        } else {
            this.canvasWrap.hidden = true;
            this.camera.hidden = true;
        }
        this.motion?.addEventListener?.("change", this.onMotionChange);
        document.addEventListener("visibilitychange", this.onVisibilityChange);
        window.addEventListener("resize", this.onWindowResize);
        this.renderMotionNote();
        window.__observatoryXray3d = {
            webgl: this.webgl,
            mode: () => (!this.view.present ? "hint" : this.layout.mode),
            modelKey: () => this.model?.key ?? null,
            blockCount: () => this.scene?.instanceCounts.blocks ?? 0,
            rowCount: () => this.rows.length,
            blockIds: () => this.rows.map((r) => r.id),
            screenPoint: (id) => {
                const row = this.rowsById.get(id);
                return row ? (this.scene?.screenPoint(row.index) ?? null) : null;
            },
            screenBox: (id) => {
                const row = this.rowsById.get(id);
                return row ? (this.scene?.screenBox(row.index) ?? null) : null;
            },
            gpuBox: (index) => this.scene?.gpuBox(index) ?? null,
            selected: () => this.selectedId,
            faulted: () => this.rows.filter((r) => r.faultedNow).map((r) => r.id),
            animating: () => this.scene?.animating ?? false,
            reducedMotion: () => this.reducedMotion(),
            frameStats: () => this.scene?.frameStats ?? null,
            sceneStats: () => (this.scene ? { ...this.scene.stats } : null),
            palette: () => (this.palette ? { ...this.palette, tones: { ...this.palette.tones } } : null),
            colourBy: () => this.scale.by,
            blockTones: () => this.scene?.blockTones ?? [],
        };
    }

    /**
     * The theme's colours, read from the document root where the theme defines
     * its tokens. Not from this panel's element: the scene is made in the
     * constructor, before the element is in the document, and a detached
     * element has no computed token values.
     */
    private readPalette(): MemoryPalette {
        this.palette = readMemoryPalette(document.documentElement);
        return this.palette;
    }

    private reducedMotion(): boolean {
        return this.motion?.matches ?? false;
    }

    private renderMotionNote(): void {
        this.motionNote.textContent = this.webgl && this.reducedMotion() ? "Reduced motion: a faulting block is marked but does not flash." : "";
    }

    /** The tab became visible or hidden: the scene renders only while visible. Called per app render; no-op when unchanged. */
    setActive(active: boolean): void {
        if (active === this.active) {
            return;
        }
        this.active = active;
        this.scene?.setActive(active && !document.hidden);
    }

    /** Re-reads the theme colours (theme toggle). */
    invalidatePalette(): void {
        this.scene?.setPalette(this.readPalette());
    }

    private setContextLost(lost: boolean): void {
        this.contextLost = lost;
        this.canvas.hidden = lost;
        this.labels.hidden = lost;
        if (lost) {
            this.hoverLabel.hidden = true;
        }
        this.renderCanvasNote();
    }

    /**
     * Shows the events at the replay cursor. Nothing is derived or drawn again
     * while the last visible X-ray event and the number of visible X-ray
     * events are the same (`xray3dStamp`); the first visible event's identity
     * is part of the check so another recording with the same ids is seen.
     */
    update(input: Xray3dInput): void {
        const stamp = xray3dStamp(input.visible);
        const first = input.visible[0] ?? null;
        if (!this.dirty && stamp === this.stamp && first === this.firstVisible) {
            return;
        }
        this.stamp = stamp;
        this.firstVisible = first;
        try {
            this.view = buildXray3dView(input.visible);
            this.render();
        } catch (error) {
            // Not shown: the same input is tried again at the next update instead of being skipped.
            this.dirty = true;
            throw error;
        }
    }

    private render(): void {
        this.dirty = false;
        const view = this.view;
        this.hint.hidden = view.present;
        this.body.hidden = !view.present;
        const model = view.present ? chooseModel(view.models, this.userKey) : null;
        this.model = model;
        this.rows = buildRows(model);
        this.rowsById.clear();
        for (const row of this.rows) {
            this.rowsById.set(row.id, row);
        }
        // The chosen mode where its data is, else Resident; the choice itself is kept and returns with the data.
        const colour = resolveColourBy(this.colourChosen, model, this.rows);
        this.scale = colourScale(colour.by, model, this.rows);
        const gpu = view.present ? view.gpu : [];
        if (layoutKey(model, gpu) !== this.layout.key) {
            this.layout = layoutModel(model, gpu, model ? (this.extents.get(model.key) ?? null) : null);
            if (model && this.layout.blockBounds) {
                this.extents.delete(model.key);
                this.extents.set(model.key, this.layout.blockBounds);
                if (this.extents.size > EXTENTS_KEPT) {
                    this.extents.delete(this.extents.keys().next().value!);
                }
            }
        }
        if (this.scene) {
            const tones = new Uint8Array(this.rows.length);
            const faulted: number[] = [];
            for (const row of this.rows) {
                tones[row.index] = rowTone(row, this.scale);
                if (row.faultedNow) {
                    faulted.push(row.index);
                }
            }
            const state: MemoryState = { tones, faulted, gpuFill: gpu.map(gpuShare) };
            this.scene.show(this.layout, state);
            this.scene.setSelected(this.selectedRow()?.index ?? null);
        }
        if (!view.present) {
            this.hoverLabel.hidden = true;
            return;
        }
        this.renderPicker();
        this.renderBar();
        this.renderColour(colour.fallback);
        this.renderKey();
        this.renderNotices();
        this.renderCanvasNote();
        this.renderLegend();
        this.renderSummary();
        this.renderGpu();
        this.renderTable();
        this.renderSelection();
        this.renderHover();
    }

    private selectedRow(): MemoryRow | undefined {
        return this.selectedId !== null ? this.rowsById.get(this.selectedId) : undefined;
    }

    private renderPicker(): void {
        const models = this.view.models;
        const labels = modelOptionLabels(models);
        const stamp = models.map((m, i) => `${m.key}\u0001${labels[i]!}`).join("\u0002");
        if (stamp !== this.pickerStamp) {
            // Rebuilt only when the list changes, so an open dropdown is not replaced under the user.
            this.pickerStamp = stamp;
            // An entry with " · mapping N" says what the number is (the labels, and so the stamp, carry the suffix).
            this.picker.replaceChildren(...models.map((m, i) => h("option", { value: m.key, text: labels[i]!, title: xrayMappingTitle(m, models) })));
        }
        this.pickerLabel.hidden = models.length < 2;
        if (this.model && this.picker.value !== this.model.key) {
            this.picker.value = this.model.key;
        }
        // The closed picker shows the chosen entry: the same title there.
        const title = this.model ? xrayMappingTitle(this.model, models) : undefined;
        if (title === undefined) {
            this.picker.removeAttribute("title");
        } else if (this.picker.title !== title) {
            this.picker.title = title;
        }
    }

    private renderBar(): void {
        const model = this.model;
        const several = this.view.models.length > 1;
        this.modelName.hidden = several || !model;
        this.modelName.textContent = model ? `${model.modelFile} · ${model.node}` : "";
        this.syntheticTag.hidden = !(model && isSynthetic(this.view, model));
        this.unmappedTag.hidden = !(model && model.unmapped);
        const facts = model ? modelFacts(model).join(" · ") : "";
        if (this.facts.textContent !== facts) {
            this.facts.textContent = facts;
        }
    }

    /** The user picked a mode of "Colour by": everything that follows the mode is drawn again from the events already read. */
    private setColourBy(by: Xray3dColourBy): void {
        if (by === this.colourChosen) {
            return;
        }
        this.colourChosen = by;
        if (by !== "recency" && this.sort.key === "change") {
            // The user left the mode of the "Last change" column: a sort by it has nothing to return to.
            this.sort = FILE_ORDER;
        }
        this.dirty = true;
        this.render();
    }

    /**
     * The sort the table shows: the user's, except that a sort by "Last change" reads as file order while the column
     * is away (its mode's data is not in view).
     */
    private shownSort(): SortState {
        return this.sort.key === "change" && !(this.scale.by === "recency" && this.scale.perTensor) ? FILE_ORDER : this.sort;
    }

    /**
     * The "Colour by" control at the cursor: which mode is shown, which modes are disabled and why (the line under
     * the control, which the disabled radio button names as its description, and the `title`), and the status line
     * while the chosen mode's data is away. The status line gives the chosen mode's reason itself, so that mode has
     * no line of its own meanwhile and its radio button names the status line as its description
     * (`colourReasonId`). Written only when one of these changed, so the status line (`role="status"`) is
     * announced once per change.
     */
    private renderColour(fallback: string): void {
        const by = this.scale.by;
        const reasons = COLOUR_MODES.map((mode) => colourUnavailable(mode, this.model, this.rows));
        const stamp = `${by}\u0001${reasons.map((r) => r ?? "").join("\u0001")}\u0001${fallback}`;
        if (stamp === this.colourStamp) {
            return;
        }
        this.colourStamp = stamp;
        let refocus = false;
        const lines: HTMLElement[] = [];
        COLOUR_MODES.forEach((mode, i) => {
            const input = this.colourInputs.get(mode);
            const label = input?.parentElement;
            if (!input || !label) {
                return;
            }
            const reason = reasons[i] ?? null;
            // A disabled control cannot keep the focus: it moves to the mode that is shown instead.
            refocus = refocus || (reason !== null && document.activeElement === input);
            input.disabled = reason !== null;
            input.checked = mode === by;
            label.classList.toggle("disabled", reason !== null);
            if (reason === null) {
                input.removeAttribute("title");
                input.removeAttribute("aria-describedby");
                label.removeAttribute("title");
            } else {
                // The visible line is the radio button's description; the titles repeat it for a pointer. While the
                // status line says why the chosen mode is away, that line is the description and no second one is added.
                const id = colourReasonId(mode, this.colourChosen, fallback);
                if (id !== COLOUR_STATUS_ID) {
                    lines.push(h("span", { id, "data-colour": mode, text: colourReasonText(mode, reason) }));
                }
                input.setAttribute("aria-describedby", id);
                input.title = reason;
                label.title = reason;
            }
        });
        this.colourReasons.replaceChildren(...lines);
        if (refocus) {
            this.colourInputs.get(by)?.focus();
        }
        if (this.colourStatus.textContent !== fallback) {
            this.colourStatus.textContent = fallback;
        }
        const lede = COLOUR_LEDE[by];
        if (this.lede.textContent !== lede) {
            this.lede.textContent = lede;
        }
    }

    /** The key inside the canvas frame in the mode shown: its name, heading, five entries (swatch and text) and note. */
    private renderKey(): void {
        const key = colourKey(this.scale);
        const stamp = `${this.scale.by}\u0001${key.title}\u0001${key.note}\u0001${key.entries.map((e) => `${e.tone}:${e.text}`).join("\u0001")}`;
        if (stamp === this.keyStamp) {
            return;
        }
        this.keyStamp = stamp;
        this.key.setAttribute("aria-label", key.label);
        this.key.dataset.colour = this.scale.by;
        this.keyTitle.textContent = key.title;
        key.entries.forEach((entry, i) => {
            const shown = this.keyItems[i];
            if (!shown) {
                return;
            }
            const tone = TONES[entry.tone]!;
            shown.item.dataset.tone = tone;
            shown.swatch.className = `x3d-tone xray-${tone}`;
            shown.text.data = entry.text;
        });
        this.keyNote.textContent = key.note;
        this.keyNote.hidden = key.note === "";
    }

    private renderNotices(): void {
        const items = memoryNotices(this.model, this.webgl);
        const stamp = items.map((i) => `${i.id}|${i.text}`).join("\u0001");
        if (stamp === this.noticeStamp) {
            return;
        }
        this.noticeStamp = stamp;
        this.notices.replaceChildren(...items.map((i) => h("div", { class: "x3d-notice", role: "note", "data-notice": i.id }, h("strong", { text: i.strong }), i.text)));
    }

    private renderCanvasNote(): void {
        const text = canvasNoteText({
            contextLost: this.contextLost,
            blocks: this.layout.blocks.length,
            gpu: this.layout.gpu.length,
            unmapped: this.model?.unmapped ?? false,
        });
        this.canvasNote.hidden = text === "";
        if (this.canvasNote.textContent !== text) {
            this.canvasNote.textContent = text;
        }
    }

    private renderLegend(): void {
        const layout = this.layout;
        const reduced = this.reducedMotion();
        const rows = layout.rows.map((r) => r.group).join(", ");
        const traced = this.model !== null && faultsTraced(this.model);
        // The key of the five tones is in the canvas frame while something is drawn in them.
        this.key.hidden = layout.mode === "empty";
        // The legend follows "Colour by": in a mode other than Resident its first line says what the colour is and by
        // which rule, and without WebGL it lists the tones of the mode shown as well. The tones are listed whether
        // or not anything is drawn, as they were before the modes; the first line and the note are about rows that
        // are coloured, so an empty layout has neither.
        const words = colourLegend(this.scale);
        const coloured = layout.mode !== "empty";
        const stamp = `${this.webgl}|${layout.mode}|${rows}|${layout.gpu.length}|${reduced}|${this.model?.layerBucket ?? 1}|${traced}|${words.lead}|${words.note}|${words.tones.map((t) => `${t.tone}:${t.text}`).join("|")}`;
        if (stamp === this.legendStamp) {
            return;
        }
        this.legendStamp = stamp;
        const item = (swatch: string, text: string): HTMLElement => h("li", {}, h("span", { class: `swatch x3d-sw ${swatch}`, "aria-hidden": "true" }), text);
        const items: HTMLElement[] = [];
        if (coloured && words.lead !== "") {
            // With or without the canvas (the key in its frame takes no pointer, so it has no tooltip to say this).
            items.push(h("li", { class: "x3d-legend-text", "data-legend": "colour", text: words.lead }));
        }
        if (!this.webgl) {
            // Without the canvas there is no key in its frame: the tones (the table uses them) are listed here.
            items.push(...words.tones.map((t) => item(`xray-${TONES[t.tone]!}`, t.text)));
            if (coloured && words.note !== "") {
                items.push(h("li", { class: "x3d-legend-text", "data-legend": "colour-note", text: words.note }));
            }
        }
        if (this.webgl && layout.mode === "tensors") {
            items.push(
                item("x3d-sw-size", "Block length, front to back: tensor size (16× the bytes = 2× the length); 1 MiB or less is the shortest, 1 GiB or more the longest"),
                item("x3d-sw-axis", "Left to right: embeddings, then the layers in order, then output"),
                item("x3d-sw-rows", `Rows, back to front: ${rows}`),
            );
            if (traced) {
                items.push(item("x3d-sw-fault", faultLegendText(reduced)));
            }
        } else if (this.webgl && layout.mode === "layers") {
            const bucket = this.model?.layerBucket ?? 1;
            items.push(item("x3d-sw-axis", `Left to right: one slab per layer${bucket > 1 ? ` cell (${bucket} layers each)` : ""}, in order`));
        }
        if (layout.mode !== "empty" && !traced) {
            // Said with or without WebGL (the table's hard-faults column reads "not traced" too). No swatch: nothing is drawn for it.
            items.push(h("li", { class: "x3d-legend-text", "data-legend": "untraced", text: UNTRACED_TEXT }));
        }
        if (this.webgl && layout.gpu.length > 0) {
            // With no block drawn (an unmapped model) the column stands alone.
            const where = layout.blocks.length > 0 ? "Column beside the model" : "Column";
            items.push(item("x3d-sw-gpu", `${where}: the process's VRAM (fill) against the adapter's dedicated memory (outline)`));
        }
        if (this.webgl && layout.blocks.length > 0) {
            items.push(item("x3d-sw-selected", "Outline: the selected block"));
        }
        this.legend.hidden = items.length === 0;
        this.legend.replaceChildren(...items);
    }

    private renderSummary(): void {
        const model = this.model;
        // " · mapping N" where another listed model has the same name, as in the picker.
        const mapping = model ? xrayMappingSuffix(model, this.view.models) : "";
        const text = model ? summaryText(model, this.rows, isSynthetic(this.view, model), mapping, this.scale) : "No model file is mapped at the replay cursor.";
        if (this.summary.textContent !== text) {
            this.summary.textContent = text;
            this.canvas.setAttribute("aria-label", model ? `3D memory map of ${model.modelFile}${mapping}` : "3D memory map");
        }
    }

    private renderGpu(): void {
        const gpu = this.view.gpu;
        this.gpuSection.hidden = gpu.length === 0;
        const stamp = gpu.map((g) => `${g.luid}|${g.name}|${g.processDedicated}|${g.dedicatedTotal}|${g.processShared}`).join("\u0001");
        if (stamp === this.gpuStamp) {
            return;
        }
        this.gpuStamp = stamp;
        this.gpuList.replaceChildren(
            ...gpu.map((g) => {
                const share = gpuShare(g);
                const vram = gpuVramText(g);
                const fill = h("span", { class: "x3d-meter-fill", style: `width:${share === null ? 0 : Math.round(share * 1000) / 10}%` });
                const meter =
                    share === null
                        ? null
                        : h("span", { class: "x3d-meter", role: "meter", "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": Math.round(share * 100), "aria-label": `${g.name}: ${vram}` }, fill);
                return h("li", { class: "x3d-gpu-item", "data-luid": g.luid }, h("strong", { text: g.name }), meter, h("span", { class: "muted", text: `${vram} · shared ${fmtBytes(g.processShared)}` }));
            }),
        );
    }

    private renderTable(): void {
        const layers = this.layout.mode === "layers";
        const n = this.rows.length;
        this.tableTitle.textContent = layers ? "Layers" : "Tensors";
        const sort = this.shownSort();
        const sorted = sort.key !== "file";
        this.fileOrder.hidden = !sorted || n === 0;
        const model = this.model;
        this.table.render({
            structureKey: this.layout.key,
            mode: layers ? "layers" : "tensors",
            rows: sortRows(this.rows, sort),
            sort,
            selectedId: this.selectedId,
            colour: this.scale,
            caption: `${layers ? "Layers" : "Tensors"} of ${model ? `${model.modelFile}${xrayMappingSuffix(model, this.view.models)}` : "the model"} at the replay cursor. Activate a row to open its evidence event in the Inspector; Up and Down move between rows.`,
            emptyText: !model
                ? "No model file is mapped at the replay cursor."
                : model.unmapped
                  ? "Unmapped at the replay cursor: there are no tensors to list."
                  : "No tensors or layers to list at the replay cursor.",
        });
        if (this.tableObserver) {
            this.renderTableCount();
        } else {
            this.measureTable(true);
        }
    }

    /** The count line beside the table's title, with the scroll cue while the tensor table is wider than its box. */
    private renderTableCount(): void {
        const text = tableCountText(this.rows.length, this.layout.mode === "layers" ? "layers" : "tensors", this.shownSort().key !== "file", this.tableOverflows);
        if (this.tableCount.textContent !== text) {
            this.tableCount.textContent = text;
        }
    }

    /** Reads whether the table overflows its box sideways; the count line is written again when that changed (or when `always`). */
    private measureTable(always = false): void {
        const overflows = this.table.overflowsSideways();
        if (overflows !== this.tableOverflows || always) {
            this.tableOverflows = overflows;
            this.renderTableCount();
        }
    }

    private setSort(sort: SortState): void {
        this.sort = sort;
        this.renderTable();
    }

    private renderSelection(): void {
        const row = this.selectedRow();
        const event = row && row.evidenceId !== "" ? this.view.events.get(row.evidenceId) : undefined;
        const stamp = this.selectedId === null ? "none" : !row ? `gone|${this.selectedId}` : `${row.id}|${rowFacts(row, this.scale).join("|")}|${event?.event_id ?? ""}`;
        if (stamp === this.selectionStamp) {
            return;
        }
        this.selectionStamp = stamp;
        if (this.selectedId === null) {
            this.selection.replaceChildren(h("p", { class: "muted small", text: "Select a block in the scene or a row of the table to open its evidence event in the Inspector." }));
            return;
        }
        const clear = h("button", { type: "button", class: "small", text: "Clear selection", title: "Clear the selection (Escape)" });
        clear.addEventListener("click", () => this.select(null, "table"));
        if (!row) {
            // By the name the row had when it was selected ("layer 3"), never by its internal id ("layer-slot:3").
            const was = this.selectedLabel;
            const text = was ? `The selected ${was.what} (${was.name}) is not in the model shown at the replay cursor.` : "The selected block is not in the model shown at the replay cursor.";
            this.selection.replaceChildren(h("p", { class: "x3d-selection-actions" }, h("span", { class: "muted small x3d-selection-gone", text }), clear));
            return;
        }
        const open = h("button", { type: "button", class: "link", text: event ? `${event.event_type} · ${event.event_id}` : "no evidence event at the cursor" });
        if (event) {
            open.addEventListener("click", () => this.cb.onInspect(event));
        } else {
            open.disabled = true;
        }
        this.selection.replaceChildren(
            h("p", {}, h("strong", { class: "x3d-selected-name", text: `Selected ${row.name}` }), ` · ${rowFacts(row, this.scale).join(" · ")}`),
            h("p", { class: "x3d-selection-actions" }, h("span", { class: "muted small", text: "Evidence: " }), open, clear),
        );
    }

    /** Selects a block or row (null clears) and opens its evidence event in the Inspector without moving the cursor. */
    select(id: string | null, from: "scene" | "table"): void {
        this.selectedId = id;
        const row = this.selectedRow();
        this.selectedLabel = row ? { name: row.name, what: this.layout.mode === "layers" ? "layer cell" : "tensor" } : null;
        this.scene?.setSelected(row ? row.index : null);
        this.renderTable();
        this.renderSelection();
        if (row && from === "scene") {
            this.table.reveal(row.id);
        }
        const event = row && row.evidenceId !== "" ? this.view.events.get(row.evidenceId) : undefined;
        this.cb.onEvidence(event ? [event.event_id] : []);
        if (event) {
            this.cb.onInspect(event);
        }
    }

    // -------------------------------------------------------------- hover + labels

    private showHover(hit: SceneHit | null, clientX: number, clientY: number): void {
        this.hover = hit;
        this.renderHover();
        if (hit === null || this.hoverLabel.hidden) {
            return;
        }
        // Beside the pointer, kept inside the canvas box.
        const wrap = this.canvasWrap.getBoundingClientRect();
        const w = this.hoverLabel.offsetWidth;
        const hgt = this.hoverLabel.offsetHeight;
        let x = clientX - wrap.left + 14;
        let y = clientY - wrap.top + 14;
        if (x + w > wrap.width - 4) {
            x = clientX - wrap.left - w - 10;
        }
        if (y + hgt > wrap.height - 4) {
            y = clientY - wrap.top - hgt - 10;
        }
        this.hoverLabel.style.transform = `translate(${Math.round(Math.max(4, x))}px, ${Math.round(Math.max(4, y))}px)`;
    }

    /** Fills the hover label for the current hit (also after an update, so the numbers under a resting pointer stay current). */
    private renderHover(): void {
        const hit = this.hover;
        let name = "";
        let lines: string[] = [];
        let tone = "";
        if (hit?.kind === "block") {
            const row = this.rows[hit.index];
            if (row) {
                name = row.name;
                lines = rowFacts(row, this.scale);
                // The swatch beside the name is the block's colour in the mode shown.
                tone = TONES[rowTone(row, this.scale)] ?? "";
            }
        } else if (hit?.kind === "gpu") {
            const g = this.view.gpu[hit.index];
            if (g) {
                name = g.name;
                lines = [gpuVramText(g), `shared GPU memory ${fmtBytes(g.processShared)}`];
            }
        }
        if (name === "") {
            this.hoverLabel.hidden = true;
            this.hoverStamp = "";
            return;
        }
        const stamp = `${name}\u0001${tone}\u0001${lines.join("\u0001")}`;
        if (stamp !== this.hoverStamp) {
            this.hoverStamp = stamp;
            this.hoverLabel.replaceChildren(
                h("div", { class: "x3d-hover-name" }, tone ? h("span", { class: `x3d-tone xray-${tone}` }) : null, h("strong", { text: name })),
                ...lines.map((line) => h("div", { class: "x3d-hover-line", text: line })),
            );
        }
        this.hoverLabel.hidden = false;
    }

    private placeLabels(labels: ProjectedLabel[], width: number, height: number): void {
        const kept = cullLabels(labels, width, height);
        const stamp = kept.map((l) => `${l.id}:${Math.round(l.x)},${Math.round(l.y)}`).join("|");
        if (stamp === this.labelStamp) {
            return;
        }
        this.labelStamp = stamp;
        this.labels.replaceChildren(
            ...kept.map((l) => h("span", { class: `x3d-label x3d-label-${l.kind}`, "data-label": l.id, style: `transform: translate(${Math.round(l.x)}px, ${Math.round(l.y)}px)`, text: l.text })),
        );
    }

    /** Removes the listeners this panel added and releases the scene with its WebGL context. */
    dispose(): void {
        this.motion?.removeEventListener?.("change", this.onMotionChange);
        document.removeEventListener("visibilitychange", this.onVisibilityChange);
        window.removeEventListener("resize", this.onWindowResize);
        this.tableObserver?.disconnect();
        this.active = false;
        this.scene?.dispose();
        this.scene = null;
        if (window.__observatoryXray3d) {
            delete window.__observatoryXray3d;
        }
    }
}
