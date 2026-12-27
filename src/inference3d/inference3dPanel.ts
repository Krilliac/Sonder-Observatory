/**
 * 3D Inference tab (lazy chunk: this module and three.js load on first use).
 *
 * Layout: stage rail + live output + token probabilities on the left, the
 * three.js scene with its legend and availability notices in the middle, and
 * the app's Inspector on the right (the app docks it beside every view).
 * Every scene entity is pickable (click in the scene, or the text-alternative
 * table) and opens its newest evidence event in the Inspector.
 */
import { sameFocus, type Focus } from "../focus/focus";
import { FocusRow } from "../focus/focusRow";
import { FOCUS_CLEARED, focusWords, otherInstanceNote, type FocusWords } from "../focus/words";
import type { ObservatoryEvent } from "../protocol/events";
import { h } from "../renderer/dom";
import { derivePipelineAt } from "./derive";
import { requestLabelsAt } from "./labels";
import type { HealthBackend, HealthScheduler, PipelineCore, PipelineModel, TokenRidgeRow } from "./model";
import {
    buildEntityRows,
    buildRidgeEntityRows,
    createTokenRidgeSection,
    focusOfEntity,
    focusPlace,
    inferenceLinkState,
    otherInstanceOf,
    renderEntityTable,
    renderFallbackTable,
    renderSelectionPanel,
    renderTokenRidge,
    ridgeReadoutRow,
    ridgeViewDraws,
    ridgeViewEntityRows,
    type EntityRow,
    type TokenRidgeSection,
} from "./panelEntities";
import {
    createCameraControls,
    forgetLayerLabelSizes,
    placeProjectedLabels,
    renderCapabilities,
    renderLegend,
    renderNotices,
    renderOutputFeed,
    renderPipelineSummary,
    renderProbabilities,
    renderStageRail,
} from "./panelViews";
import {
    createRenderer,
    InferenceScene,
    readPalette,
    type ProjectedLabel,
    type RidgeDrawn,
    type RidgeScreenBox,
    type RidgeViewInput,
    type ScenePalette,
} from "./scene";
import { chooseTokenRidge, ridgeToned, ridgeView, ridgeWords, ridgeWordsInput, type RidgeView, type RidgeWords } from "./tokenRidge";
import "./inference3d.css";

export interface Inference3DCallbacks {
    /** Opens an evidence event in the Inspector (no cursor move). */
    onInspect(event: ObservatoryEvent): void;
    /** Evidence ids of the selection, for highlighting in the timeline and table (empty = none). */
    onEvidence(ids: string[]): void;
    /**
     * Sets the focus shared with 3D Memory (null clears it in both tabs). Called for the user's own selection of
     * a model or a layer here and for the chip; never for a focus this panel was given.
     */
    onFocus?(focus: Focus | null): void;
}

export interface Inference3DInput {
    /** The focus shared with 3D Memory (`FocusLink` of the app shell); absent or null for none. */
    focus?: Focus | null;
    /** Every event of the session (for evidence lookup). */
    all: readonly ObservatoryEvent[];
    /** Events at or before the replay cursor, in replay order. */
    visible: readonly ObservatoryEvent[];
    /** Replay cursor (mono_ns); null when there are no events. */
    nowNs: number | null;
    /** Health backends per producer instance id (live connections). */
    health: ReadonlyMap<string, readonly HealthBackend[]>;
    /** Declared telemetry level per producer instance id (live connections). */
    declaredLevels?: ReadonlyMap<string, string>;
    /** Scheduler health snapshot per producer instance id (live connections). */
    schedulers?: ReadonlyMap<string, HealthScheduler>;
    /** The viewer's follow-latest state; when set, the health KV snapshot is used only while it is true. */
    follow?: boolean;
    /** Changes whenever `health` changes (cheap memo key). */
    healthStamp: string;
    /** Formats a mono_ns relative to the session start. */
    relativeTime(ns: number): string;
}

export interface InferenceGraphicsStatus {
    webgl: boolean;
    webglVersion: 1 | 2 | null;
    contextLost: boolean;
    label: string;
}

export interface Inference3DTestHook {
    webgl: boolean;
    graphicsStatus(): InferenceGraphicsStatus;
    animating(): boolean;
    reducedMotion(): boolean;
    entities(): { id: string; kind: string; label: string }[];
    screenPoint(id: string): { x: number; y: number } | null;
    selected(): string | null;
    /** Last frame's WebGL draw calls and triangles (null without WebGL). */
    frameStats(): { calls: number; triangles: number; frames: number } | null;
    /** A copy of the theme colours the scene holds (null without WebGL). */
    palette(): ScenePalette | null;
    /** The ridge the "Token alternatives" section shows: its row count, the newest row's token index and its request id (nulls when there is none). */
    tokenRidge(): { rows: number; newestIndex: number | null; requestId: string | null };
    /**
     * What the scene drew of the token alternatives at its last update (view, rows and bars that have meshes,
     * marked sampled bars, row colours) and the client rectangle around the bars; null without WebGL.
     */
    ridgeScene(): (RidgeDrawn & { box: RidgeScreenBox | null }) | null;
}

/** Read-only hook for e2e tests of the linked focus (its own global: e2e specs redeclare `__observatory3d` by shape). */
export interface Inference3DFocusHook {
    /** The entity id of the plane the scene marks for the linked focus; null when it marks none (and without WebGL). */
    linkedPlane(): string | null;
    /** The entity the words mark as linked (a plane, or a model's row); null for none. */
    linkedEntity(): string | null;
}

declare global {
    interface Window {
        /** Read-only hook for e2e tests (entity ids and their screen positions). */
        __observatory3d?: Inference3DTestHook;
        __observatory3dFocus?: Inference3DFocusHook;
    }
}

/**
 * Skips re-deriving when `update` is called again with the same input. The
 * events array identity is part of the key: the store replaces the array on
 * every change and on every load, so another version of the same recording
 * (for example a redacted copy with the same ids, times and count) re-derives.
 */
export class UpdateMemo {
    private key = "";
    private source: readonly ObservatoryEvent[] | null = null;

    /** True when `input` differs from the last input seen (and records it). */
    changed(input: Pick<Inference3DInput, "all" | "visible" | "nowNs" | "healthStamp" | "follow">): boolean {
        const key = `${input.all.length}|${input.visible.length}|${input.nowNs}|${input.healthStamp}|${input.follow ?? ""}|${input.all[0]?.event_id ?? ""}`;
        if (key === this.key && input.all === this.source) {
            return false;
        }
        this.key = key;
        this.source = input.all;
        return true;
    }

    invalidate(): void {
        this.key = "";
        this.source = null;
    }
}

/**
 * The token alternatives as the page shows them: the rows of the chosen request, the view, the finished words
 * (`ridgeWords`) and the rows' entity rows. Worked out in one place (`Inference3DPanel.ridgeFor`) and handed on;
 * the pipeline's own output (bars beside Output, legend, summary, "Scene entities") is not made from it.
 */
interface RidgeShown {
    rows: readonly TokenRidgeRow[];
    view: RidgeView;
    words: RidgeWords;
    /** Entity rows of `rows`, by entity id. */
    entities: ReadonlyMap<string, EntityRow>;
}

export class Inference3DPanel {
    readonly element: HTMLElement;
    private readonly cb: Inference3DCallbacks;
    private readonly canvas: HTMLCanvasElement;
    private readonly labels: HTMLElement;
    private readonly fallback: HTMLElement;
    private readonly notices: HTMLElement;
    private readonly caps: HTMLElement;
    private readonly rail: HTMLElement;
    private readonly output: HTMLElement;
    private readonly probabilities: HTMLElement;
    private readonly legend: HTMLElement;
    private readonly selection: HTMLElement;
    /**
     * The shared focus and the model link, in one row above the scene (`linkRow`): the readout line of the model
     * link, the chip that shows the focus and clears it, and a live region that says when it was cleared.
     */
    private readonly focusRow: FocusRow;
    private readonly focusChip: HTMLButtonElement;
    private readonly linkLine: HTMLElement;
    private readonly linkRow: HTMLElement;
    private readonly focusStatus: HTMLElement;
    /** The focus last given (`Inference3DInput.focus`), where it is here (`focusPlace`) and its words. */
    private focus: Focus | null = null;
    private focusEntity: string | null = null;
    private focusPlane: string | null = null;
    private focusText: FocusWords = focusWords({ tab: "inference", focus: null, target: null, link: { kind: "hidden" }, outlined: false });
    private readonly table: HTMLElement;
    private readonly ridge: TokenRidgeSection;
    /** The camera row's "Token alternatives" button (the ridge view's control). */
    private readonly ridgeButton: HTMLElement | null;
    /** The camera row's "Reset view" button: it takes the focus when the focused "Token alternatives" button hides. */
    private readonly resetButton: HTMLElement | null;
    /** The user's wish for the "Token alternatives" view (its button). Whether the view is shown is `ridgeView`'s answer. */
    private ridgeWish = false;
    /** The WebGL context is lost: the canvas is hidden and the 2D summary stands in its place. */
    private contextLost = false;
    /** The token alternatives as last worked out for the page; null before the first model. */
    private ridgeShown: RidgeShown | null = null;
    /** Entity rows of the shown ridge's rows, reused while the same rows are shown (rows are built once per model). */
    private ridgeEntities: { rows: readonly TokenRidgeRow[]; entities: Map<string, EntityRow> } | null = null;
    private readonly summary: HTMLElement;
    private readonly motionNote: HTMLElement;
    private readonly graphicsStatusEl: HTMLElement;
    private scene: InferenceScene | null = null;
    private readonly webgl: boolean;
    private webglVersionValue: 1 | 2 | null = null;
    private model: PipelineModel | null = null;
    /** The last input's visible events, to label the requests of the ridge rows a selection brings up. */
    private visible: readonly ObservatoryEvent[] = [];
    private readonly memo = new UpdateMemo();
    private selected: string | null = null;
    private rows = new Map<string, EntityRow>();
    private readonly byId = new Map<string, ObservatoryEvent>();
    private byIdSource: readonly ObservatoryEvent[] | null = null;
    /** How many events of `byIdSource` are indexed, and the first and last of them (to recognise an append). */
    private byIdCount = 0;
    private byIdFirst: ObservatoryEvent | null = null;
    private byIdLast: ObservatoryEvent | null = null;
    private active = false;
    private readonly motion: MediaQueryList | null;
    private labelStamp = "";
    private readonly onMotionChange = (): void => {
        this.scene?.setReducedMotion(this.reducedMotion());
        this.renderMotionNote();
    };
    private readonly onVisibilityChange = (): void => this.scene?.setActive(this.active && !document.hidden);
    private readonly onWindowResize = (): void => {
        // Text zoom and OS text scaling arrive as a resize and change the label sizes: measure them again.
        forgetLayerLabelSizes(this.labels);
        this.labelStamp = "";
        this.scene?.resize();
        this.scene?.requestRender();
    };

    constructor(cb: Inference3DCallbacks) {
        this.cb = cb;
        this.canvas = h("canvas", { class: "i3d-canvas", role: "img", "aria-label": "3D inference pipeline", "aria-describedby": "i3d-summary" });
        this.labels = h("div", { class: "i3d-labels", "aria-hidden": "true" });
        this.fallback = h("div", { class: "i3d-fallback", hidden: true });
        this.notices = h("div", { class: "i3d-notices" });
        this.caps = h("section", { class: "i3d-caps", "aria-labelledby": "i3d-caps-title" });
        this.rail = h("ol", { class: "i3d-stages", "aria-label": "Pipeline stages" });
        this.output = h("div", { class: "i3d-output" });
        this.probabilities = h("div", { class: "i3d-probs" });
        this.legend = h("ul", { class: "legend i3d-legend", "aria-label": "3D scene legend" });
        this.selection = h("div", { class: "i3d-selection", "aria-live": "polite" });
        // The row and its fit are shared with 3D Memory (src/focus/focusRow.ts).
        this.focusRow = new FocusRow("i3d");
        // The one control that clears the shared focus (Escape clears this tab's own selection only).
        this.focusChip = this.focusRow.chip;
        this.focusChip.addEventListener("click", () => this.clearFocus());
        // Focusable from script only: the keyboard lands here when the chip it was on goes away.
        this.linkLine = this.focusRow.readout;
        // Visually hidden and out of the flow: it moves nothing, and is read out when the chip clears the focus.
        this.focusStatus = this.focusRow.status;
        this.linkRow = this.focusRow.element;
        this.table = h("div", { class: "i3d-table-wrap", tabindex: 0, role: "region", "aria-label": "Scene entities (text alternative)" });
        this.ridge = createTokenRidgeSection();
        this.summary = h("p", { id: "i3d-summary", class: "muted small i3d-summary" });
        this.motionNote = h("span", { class: "i3d-motion muted small" });
        this.graphicsStatusEl = h("span", { class: "i3d-graphics-status muted small", role: "status", "data-testid": "i3d-graphics-status" });
        this.motion = window.matchMedia?.("(prefers-reduced-motion: reduce)") ?? null;

        const cameraButtons = createCameraControls((action) => {
            if (!this.scene) {
                return;
            }
            if (action === "reset") {
                this.scene.reset();
                // Reset view also leaves the token alternatives view.
                this.ridgeWish = false;
                this.applyRidge();
            } else if (action === "ridge") {
                this.ridgeWish = !this.ridgeWish;
                this.applyRidge();
            } else {
                this.scene.nudge(action);
            }
        });
        this.ridgeButton = cameraButtons.querySelector<HTMLElement>('[data-camera="ridge"]');
        this.resetButton = cameraButtons.querySelector<HTMLElement>('[data-camera="reset"]');

        this.element = h(
            "section",
            { class: "i3d", "aria-labelledby": "i3d-title", tabindex: -1 },
            h(
                "div",
                { class: "i3d-head" },
                h("h2", { id: "i3d-title", text: "3D Inference" }),
                h("p", { class: "muted small i3d-lede", text: "Requests moving through the pipeline the producers report, at the replay cursor." }),
                this.graphicsStatusEl,
                this.motionNote,
            ),
            h(
                "div",
                { class: "i3d-body" },
                h(
                    "aside",
                    { class: "i3d-rail", "aria-label": "Pipeline details" },
                    h(
                        "section",
                        { class: "i3d-block", "aria-labelledby": "i3d-stages-title" },
                        h("h3", { id: "i3d-stages-title", text: "Pipeline stages" }),
                        this.rail,
                    ),
                    h(
                        "section",
                        { class: "i3d-block", "aria-labelledby": "i3d-output-title" },
                        h("h3", { id: "i3d-output-title", text: "Live output" }),
                        this.output,
                    ),
                    h(
                        "section",
                        { class: "i3d-block", "aria-labelledby": "i3d-probs-title" },
                        h("h3", { id: "i3d-probs-title", text: "Token probabilities" }),
                        this.probabilities,
                    ),
                ),
                h(
                    "div",
                    { class: "i3d-stage" },
                    this.notices,
                    // Directly above the scene, one row high whatever it holds: the readout line of the link and,
                    // beside it, the chip. In sight without scrolling; the scene does not move when the chip comes or goes.
                    this.linkRow,
                    h("div", { class: "i3d-canvas-wrap" }, this.canvas, this.labels, this.fallback, cameraButtons),
                    this.legend,
                    this.summary,
                ),
            ),
            this.selection,
            this.caps,
            this.ridge.section,
            h(
                "section",
                { class: "i3d-entities", "aria-labelledby": "i3d-entities-title" },
                h("h3", { id: "i3d-entities-title", text: "Scene entities" }),
                this.table,
            ),
        );
        this.element.addEventListener("keydown", (ev) => {
            if (ev.key === "Escape" && this.selected) {
                this.select(null);
            }
        });

        const renderer = createRenderer(this.canvas);
        this.webgl = renderer !== null;
        if (renderer) {
            try {
                this.scene = new InferenceScene(renderer, this.readThemePalette(), {
                    reducedMotion: this.reducedMotion(),
                    onPick: (id) => this.select(id),
                    onFrame: (labels) => this.placeLabels(labels),
                    onContextLost: () => this.showFallback(true),
                    onContextRestored: () => this.showFallback(false),
                });
                const rawVersion = this.scene.webglVersion;
                this.webglVersionValue = rawVersion === 2 ? 2 : rawVersion === 1 ? 1 : null;
            } catch {
                this.scene = null;
                this.webglVersionValue = null;
                this.canvas.hidden = true;
                this.fallback.hidden = false;
            }
        } else {
            this.webglVersionValue = null;
            this.canvas.hidden = true;
            this.fallback.hidden = false;
        }
        this.motion?.addEventListener?.("change", this.onMotionChange);
        document.addEventListener("visibilitychange", this.onVisibilityChange);
        window.addEventListener("resize", this.onWindowResize);
        this.renderMotionNote();
        this.renderGraphicsStatus();
        window.__observatory3d = {
            webgl: this.webgl,
            graphicsStatus: () => this.graphicsStatusModel(),
            animating: () => this.scene?.animating ?? false,
            reducedMotion: () => this.reducedMotion(),
            entities: () => [...this.listedRows().values()].map((r) => ({ id: r.id, kind: r.kind, label: r.label })),
            screenPoint: (id) => this.scene?.screenPoint(id) ?? null,
            selected: () => this.selected,
            frameStats: () => this.scene?.frameStats ?? null,
            palette: () => {
                const palette = this.scene?.activePalette;
                return palette ? { ...palette } : null;
            },
            tokenRidge: () => {
                const rows = this.ridgeShown?.rows ?? [];
                const newest = rows.at(-1);
                return { rows: rows.length, newestIndex: newest?.index ?? null, requestId: newest?.requestId ?? null };
            },
            ridgeScene: () => (this.scene ? { ...this.scene.ridgeDrawn, box: this.scene.ridgeScreenBox() } : null),
        };
        window.__observatory3dFocus = {
            linkedPlane: () => this.scene?.linkedPlane ?? null,
            linkedEntity: () => this.focusEntity,
        };
    }

    private reducedMotion(): boolean {
        return this.motion?.matches ?? false;
    }

    /**
     * The theme tokens are read from the root (`<html data-theme>`), where the theme defines them, not from this
     * panel's element: the panel is built before it is mounted, and a detached element has no computed token
     * values, so every colour would fall back to the dark defaults.
     */
    private readThemePalette(): ScenePalette {
        return readPalette(document.documentElement);
    }

    /**
     * The token alternatives for a model, the selection, the view wish and the scene's state: which request's rows
     * are shown (`chooseTokenRidge`), in which view (`ridgeView`), and every word about them (`ridgeWords`). This
     * is the only place the panel reads the model's ridge fields.
     */
    private ridgeFor(model: PipelineModel): RidgeShown {
        const choice = chooseTokenRidge(model, this.selected);
        const view = ridgeView({ scene: this.scene !== null, contextLost: this.contextLost, wanted: this.ridgeWish, rows: choice.rows.length });
        const palette = this.scene?.activePalette ?? null;
        const toned = palette !== null && ridgeToned(palette.warning, palette.surface);
        const words = ridgeWords(ridgeWordsInput(model, choice, view, this.selected, toned));
        if (this.ridgeEntities?.rows !== choice.rows) {
            this.ridgeEntities = { rows: choice.rows, entities: buildRidgeEntityRows(choice.rows, requestLabelsAt(this.visible, choice.rows, model.nowNs)) };
        }
        return { rows: choice.rows, view, words, entities: this.ridgeEntities.entities };
    }

    /** The "Token alternatives" view for the scene; null in any other view, which makes the scene draw the pipeline view. */
    private sceneRidge(ridge: RidgeShown): RidgeViewInput | null {
        return ridge.view === "ridge" ? { rows: ridge.rows, label: ridge.words.sceneLabel } : null;
    }

    /** The legend's ridge entries; null in any view but "Token alternatives", which leaves the pipeline's legend as it is. */
    private legendRidge(ridge: RidgeShown): RidgeWords | null {
        return ridge.view === "ridge" ? ridge.words : null;
    }

    /**
     * Rows of "Scene entities" and of the test hook: every entity the scene draws. That is the pipeline's rows;
     * in the "Token alternatives" view, the rows of what that view draws (`ridgeViewEntityRows`): no token that is
     * only the pipeline's, and the ridge's rows.
     */
    private listedRows(): ReadonlyMap<string, EntityRow> {
        const ridge = this.ridgeShown;
        if (!ridge || ridge.view !== "ridge") {
            return this.rows;
        }
        return ridgeViewEntityRows(this.rows, ridge.entities);
    }

    /**
     * The row of an entity for the readout, the evidence highlight and the Inspector: a token of the shown ridge
     * (with its candidates and rank named), else the pipeline's row.
     */
    private entityRow(id: string | null): EntityRow | undefined {
        if (id === null) {
            return undefined;
        }
        const ridge = this.ridgeShown;
        return (ridge ? ridgeReadoutRow(id, this.rows, ridge.rows, ridge.entities) : undefined) ?? this.rows.get(id);
    }

    /** The rows the selection readout looks the selected entity up in. */
    private readoutRows(): ReadonlyMap<string, EntityRow> {
        const row = this.entityRow(this.selected);
        return row ? new Map([[row.id, row]]) : new Map();
    }

    /** The selection the scene marks: an entity it draws (the pipeline's, and in the "Token alternatives" view the ridge's rows). */
    private sceneSelection(): string | null {
        const id = this.selected;
        if (id === null) {
            return null;
        }
        const ridge = this.ridgeShown;
        const drawn = ridge !== null && ridge.view === "ridge" ? ridgeViewDraws(id, this.rows, ridge.entities) : this.rows.has(id);
        return drawn ? id : null;
    }

    /** Pushes the token alternatives to their own places: the "Token alternatives" section and the camera row's button. */
    private showRidge(ridge: RidgeShown): void {
        renderTokenRidge(this.ridge, ridge.rows, ridge.words, this.selected, (id) => this.select(id));
        const button = this.ridgeButton;
        if (button) {
            const hadFocus = !button.hidden && document.activeElement === button;
            button.hidden = ridge.words.button.hidden;
            button.setAttribute("aria-pressed", ridge.words.button.pressed ? "true" : "false");
            if (hadFocus && button.hidden) {
                // The focused control went away: keep the keyboard in the camera row instead of dropping it to the page.
                this.resetButton?.focus();
            }
        }
    }

    /**
     * Brings the page in line with the token alternatives after a change that is not a new model: a selection, the
     * button, "Reset view", a lost or restored context. Works the ridge, the view and the words out once and
     * pushes them to the section and the button, and, when the "Token alternatives" view is shown or was, to
     * the legend, the summary, "Scene entities" and the scene. While the pipeline view stays, those four are not
     * touched here. Returns true when the scene was given a new drawing (which carries the selection).
     */
    private applyRidge(): boolean {
        const model = this.model;
        if (!model) {
            return false;
        }
        const before = this.ridgeShown;
        const ridge = this.ridgeFor(model);
        this.ridgeShown = ridge;
        let redrawn = false;
        if (ridge.view === "ridge" || before?.view === "ridge") {
            const core: PipelineCore = model;
            renderLegend(this.legend, core, this.legendRidge(ridge), this.focusText.legend);
            renderPipelineSummary(this.summary, this.canvas, core, ridge.words.summary);
            renderEntityTable(this.table, this.listedRows(), this.selected, (id) => this.select(id), this.focusEntity);
            if (this.scene && (ridge.view !== before?.view || ridge.rows !== before?.rows)) {
                // A view switch (a jump cut) or another request's rows: the scene draws again.
                this.scene.update(core, this.sceneSelection(), this.sceneRidge(ridge));
                redrawn = true;
            }
        }
        this.showRidge(ridge);
        return redrawn;
    }

    private graphicsStatusModel(): InferenceGraphicsStatus {
        const version = this.scene !== null ? this.webglVersionValue : null;
        const base = version === 2 ? "WebGL2" : version === 1 ? "WebGL1" : "2D fallback";
        const label = this.contextLost && version !== null ? `${base} (context lost)` : base;
        return {
            webgl: this.webgl && this.scene !== null,
            webglVersion: version,
            contextLost: this.contextLost,
            label,
        };
    }

    private renderGraphicsStatus(): void {
        const status = this.graphicsStatusModel();
        this.graphicsStatusEl.textContent = status.label;
        this.graphicsStatusEl.dataset.webglVersion = status.webglVersion !== null ? String(status.webglVersion) : "none";
        this.graphicsStatusEl.dataset.contextLost = status.contextLost ? "true" : "false";
    }

    private renderMotionNote(): void {
        this.motionNote.textContent = !this.webgl ? "" : this.reducedMotion() ? "Motion paused (reduced motion): pulses are shown as brightness." : "";
    }

    /** The tab became visible or hidden: the scene works only while visible. Called per app render; no-op when unchanged. */
    setActive(active: boolean): void {
        if (active === this.active) {
            return;
        }
        this.active = active;
        this.scene?.setActive(active && !document.hidden);
    }

    /**
     * WebGL context lost: the canvas would stay blank, so the 2D summary takes its place until the context is
     * back. The scene keeps its newest model and draws it on restore.
     */
    private showFallback(lost: boolean): void {
        this.canvas.hidden = lost;
        this.labels.hidden = lost;
        this.fallback.hidden = !lost;
        if (lost && this.model) {
            renderFallbackTable(this.fallback, this.model);
        }
        // Without the canvas no view of the token alternatives is shown; with it back, the view chosen before is.
        this.contextLost = lost;
        this.renderGraphicsStatus();
        this.applyRidge();
        // Nor is the linked plane outlined, so the legend does not explain an outline.
        this.showFocus(true);
    }

    /**
     * Works out where the focus is at the cursor and its words (`focusWords`): which plane the scene marks, which
     * entity row says "linked", the chip and the readout line. Reads the model; draws nothing.
     */
    private placeFocus(): void {
        const model = this.model;
        const place = model ? focusPlace(model, this.focus) : { target: null, entity: null, plane: null };
        this.focusEntity = place.entity;
        this.focusPlane = place.plane;
        this.focusText = focusWords({
            tab: "inference",
            focus: model ? this.focus : null,
            target: place.target,
            link: model ? inferenceLinkState(model) : { kind: "hidden" },
            outlined: place.plane !== null && this.scene !== null && !this.contextLost,
        });
    }

    /** The words of the selection panel for the pick: which instance a plane is of when that is not the linked model. */
    private selectionNote(): string {
        const other = this.model ? otherInstanceOf(this.model, this.selected) : null;
        return other === null ? "" : otherInstanceNote(other);
    }

    /**
     * Shows the focus: the chip, the readout line and the mark on the scene's plane; with `lists`, also the
     * legend, the stage rail and "Scene entities" (a full render writes those itself). It never changes this
     * tab's selection, the Inspector, the evidence highlight or the camera, and gives the scene no new drawing.
     */
    /** The chip was activated: the focus is cleared in both tabs, and the keyboard stays in this tab. */
    private clearFocus(): void {
        const held = document.activeElement === this.focusChip;
        this.cb.onFocus?.(null);
        // The line the keyboard goes to names the model link, which stands: the clear itself is announced.
        this.focusStatus.textContent = FOCUS_CLEARED;
        // The chip is hidden now; a hidden control cannot keep the keyboard, which would fall to the page.
        if (held || document.activeElement === document.body) {
            (this.linkLine.hidden ? this.element : this.linkLine).focus({ preventScroll: true });
        }
    }

    private showFocus(lists: boolean): void {
        this.placeFocus();
        const words = this.focusText;
        if (words.chip !== "" && this.focusStatus.textContent !== "") {
            // A focus again: the next clear is announced anew.
            this.focusStatus.textContent = "";
        }
        // The chip and the readout line, fitted to the row by measure: neither is cut, the row keeps its height.
        this.focusRow.show(words);
        this.scene?.setLinked(this.focusPlane);
        const model = this.model;
        if (lists && model) {
            const onSelect = (id: string) => this.select(id);
            const core: PipelineCore = model;
            renderLegend(this.legend, core, this.ridgeShown ? this.legendRidge(this.ridgeShown) : null, words.legend);
            renderStageRail(this.rail, model, this.selected, onSelect, this.focusPlane);
            renderEntityTable(this.table, this.listedRows(), this.selected, onSelect, this.focusEntity);
        }
    }

    /**
     * Keeps the event-id index in step with the session. The store replaces its array on every change; an
     * in-order append keeps the indexed events (same objects) as a prefix, so only the new tail is added. Any
     * other change (another recording, eviction, an out-of-order merge, a redacted copy) rebuilds the index.
     */
    private indexEvents(all: readonly ObservatoryEvent[]): void {
        const n = this.byIdCount;
        if (all === this.byIdSource && all.length === n) {
            return;
        }
        const appended = n > 0 && all.length > n && all[0] === this.byIdFirst && all[n - 1] === this.byIdLast;
        if (!appended) {
            this.byId.clear();
        }
        for (let i = appended ? n : 0; i < all.length; i += 1) {
            const e = all[i]!;
            this.byId.set(e.event_id, e);
        }
        this.byIdSource = all;
        this.byIdCount = all.length;
        this.byIdFirst = all[0] ?? null;
        this.byIdLast = all[all.length - 1] ?? null;
    }

    /** Re-reads the theme colours (theme toggle). */
    invalidatePalette(): void {
        if (this.scene) {
            this.scene.setPalette(this.readThemePalette());
            this.memo.invalidate();
        }
    }

    update(input: Inference3DInput): void {
        const focus = input.focus ?? null;
        if (!this.memo.changed(input)) {
            if (!sameFocus(focus, this.focus)) {
                // Only the focus changed (it was set in 3D Memory, or cleared): nothing is derived or drawn again.
                this.focus = focus;
                this.showFocus(true);
            }
            return;
        }
        this.focus = focus;
        try {
            this.render(input);
        } catch (error) {
            // The memo already recorded this input; forget it so a failed update is retried, not skipped.
            this.memo.invalidate();
            throw error;
        }
    }

    private render(input: Inference3DInput): void {
        this.indexEvents(input.all);
        const model = derivePipelineAt(input.all, input.visible.length, { nowNs: input.nowNs, health: input.health, declaredLevels: input.declaredLevels, schedulers: input.schedulers, followLive: input.visible.length === input.all.length && input.follow !== false });
        this.model = model;
        this.visible = input.visible;
        this.rows = buildEntityRows(model, input.visible, input.relativeTime);
        // The token alternatives are worked out once, before anything is drawn. The pipeline's calls below read
        // `core`, which has no ridge fields; they get the "Token alternatives" view's rows and words only while
        // that view is shown, and nothing of it otherwise.
        const ridge = this.ridgeFor(model);
        this.ridgeShown = ridge;
        this.placeFocus();
        const core: PipelineCore = model;
        if (this.selected && this.sceneSelection() === null) {
            // Keep the selection id: it comes back when the cursor returns to where the entity exists.
            this.scene?.setSelected(null);
        }
        const onSelect = (id: string) => this.select(id);
        renderCapabilities(this.caps, model);
        renderNotices(this.notices, model, this.webgl);
        renderStageRail(this.rail, model, this.selected, onSelect, this.focusPlane);
        renderOutputFeed(this.output, model, input.relativeTime, onSelect);
        renderProbabilities(this.probabilities, model, onSelect);
        renderLegend(this.legend, core, this.legendRidge(ridge), this.focusText.legend);
        renderEntityTable(this.table, this.listedRows(), this.selected, onSelect, this.focusEntity);
        renderSelectionPanel(this.selection, this.selected, this.readoutRows(), this.byId, this.cb.onInspect, this.selectionNote());
        renderPipelineSummary(this.summary, this.canvas, core, ridge.words.summary);
        if (this.scene) {
            this.scene.update(core, this.sceneSelection(), this.sceneRidge(ridge));
            if (this.scene.isContextLost) {
                renderFallbackTable(this.fallback, model);
            }
        } else {
            renderFallbackTable(this.fallback, model);
        }
        this.showRidge(ridge);
        this.showFocus(false);
    }

    select(id: string | null): void {
        this.selected = id;
        // The selection can change which request's rows the "Token alternatives" section and view show.
        const redrawn = this.applyRidge();
        const row = this.entityRow(id);
        if (!redrawn) {
            this.scene?.setSelected(this.sceneSelection());
        }
        const onSelect = (nextId: string) => this.select(nextId);
        renderEntityTable(this.table, this.listedRows(), this.selected, onSelect, this.focusEntity);
        renderSelectionPanel(this.selection, this.selected, this.readoutRows(), this.byId, this.cb.onInspect, this.selectionNote());
        renderStageRail(this.rail, this.model, this.selected, onSelect, this.focusPlane);
        this.showFocus(false);
        // The user's own pick of a model or a layer sets the shared focus; clearing the selection (Escape) does not touch it.
        const focus = id !== null && this.model ? focusOfEntity(this.model, id, this.focus) : undefined;
        if (focus !== undefined) {
            this.cb.onFocus?.(focus);
        }
        this.cb.onEvidence(row ? row.evidence : []);
        const newest = row
            ? [...row.evidence]
                  .reverse()
                  .map((e) => this.byId.get(e))
                  .find((e) => e !== undefined)
            : undefined;
        if (newest) {
            this.cb.onInspect(newest);
        }
    }

    private placeLabels(labels: ProjectedLabel[]): void {
        this.labelStamp = placeProjectedLabels(this.labels, labels, this.labelStamp, this.selected);
    }

    /** Removes the listeners this panel added and releases the scene with its WebGL context. */
    dispose(): void {
        this.motion?.removeEventListener?.("change", this.onMotionChange);
        document.removeEventListener("visibilitychange", this.onVisibilityChange);
        window.removeEventListener("resize", this.onWindowResize);
        this.focusRow.dispose();
        this.active = false;
        this.scene?.dispose();
        this.scene = null;
        this.webglVersionValue = null;
        this.renderGraphicsStatus();
        if (window.__observatory3d) {
            delete window.__observatory3d;
        }
        if (window.__observatory3dFocus) {
            delete window.__observatory3dFocus;
        }
    }
}
