/**
 * 3D Inference tab (lazy chunk: this module and three.js load on first use).
 *
 * Layout: stage rail + live output + token probabilities on the left, the
 * three.js scene with its legend and availability notices in the middle, and
 * the app's Inspector on the right (the app docks it beside every view).
 * Every scene entity is pickable (click in the scene, or the text-alternative
 * table) and opens its newest evidence event in the Inspector.
 */
import type { ObservatoryEvent } from "../protocol/events";
import { h } from "../renderer/dom";
import { derivePipeline } from "./derive";
import type { HealthBackend, HealthScheduler, PipelineModel } from "./model";
import {
    buildEntityRows,
    renderEntityTable,
    renderFallbackTable,
    renderSelectionPanel,
    type EntityRow,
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
import { createRenderer, InferenceScene, readPalette, type ProjectedLabel, type ScenePalette } from "./scene";
import "./inference3d.css";

export interface Inference3DCallbacks {
    /** Opens an evidence event in the Inspector (no cursor move). */
    onInspect(event: ObservatoryEvent): void;
    /** Evidence ids of the selection, for highlighting in the timeline and table (empty = none). */
    onEvidence(ids: string[]): void;
}

export interface Inference3DInput {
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

export interface Inference3DTestHook {
    webgl: boolean;
    animating(): boolean;
    reducedMotion(): boolean;
    entities(): { id: string; kind: string; label: string }[];
    screenPoint(id: string): { x: number; y: number } | null;
    selected(): string | null;
    /** Last frame's WebGL draw calls and triangles (null without WebGL). */
    frameStats(): { calls: number; triangles: number; frames: number } | null;
    /** A copy of the theme colours the scene holds (null without WebGL). */
    palette(): ScenePalette | null;
}

declare global {
    interface Window {
        /** Read-only hook for e2e tests (entity ids and their screen positions). */
        __observatory3d?: Inference3DTestHook;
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
    private readonly table: HTMLElement;
    private readonly summary: HTMLElement;
    private readonly motionNote: HTMLElement;
    private scene: InferenceScene | null = null;
    private readonly webgl: boolean;
    private model: PipelineModel | null = null;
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
        this.table = h("div", { class: "i3d-table-wrap", tabindex: 0, role: "region", "aria-label": "Scene entities (text alternative)" });
        this.summary = h("p", { id: "i3d-summary", class: "muted small i3d-summary" });
        this.motionNote = h("span", { class: "i3d-motion muted small" });
        this.motion = window.matchMedia?.("(prefers-reduced-motion: reduce)") ?? null;

        const cameraButtons = createCameraControls((action) => {
            if (!this.scene) {
                return;
            }
            if (action === "reset") {
                this.scene.reset();
            } else {
                this.scene.nudge(action);
            }
        });

        this.element = h(
            "section",
            { class: "i3d", "aria-labelledby": "i3d-title", tabindex: -1 },
            h(
                "div",
                { class: "i3d-head" },
                h("h2", { id: "i3d-title", text: "3D Inference" }),
                h("p", { class: "muted small i3d-lede", text: "Requests moving through the pipeline the producers report, at the replay cursor." }),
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
                    h("div", { class: "i3d-canvas-wrap" }, this.canvas, this.labels, this.fallback, cameraButtons),
                    this.legend,
                    this.summary,
                ),
            ),
            this.selection,
            this.caps,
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
            this.scene = new InferenceScene(renderer, this.readThemePalette(), {
                reducedMotion: this.reducedMotion(),
                onPick: (id) => this.select(id),
                onFrame: (labels) => this.placeLabels(labels),
                onContextLost: () => this.showFallback(true),
                onContextRestored: () => this.showFallback(false),
            });
        } else {
            this.canvas.hidden = true;
            this.fallback.hidden = false;
        }
        this.motion?.addEventListener?.("change", this.onMotionChange);
        document.addEventListener("visibilitychange", this.onVisibilityChange);
        window.addEventListener("resize", this.onWindowResize);
        this.renderMotionNote();
        window.__observatory3d = {
            webgl: this.webgl,
            animating: () => this.scene?.animating ?? false,
            reducedMotion: () => this.reducedMotion(),
            entities: () => [...this.rows.values()].map((r) => ({ id: r.id, kind: r.kind, label: r.label })),
            screenPoint: (id) => this.scene?.screenPoint(id) ?? null,
            selected: () => this.selected,
            frameStats: () => this.scene?.frameStats ?? null,
            palette: () => {
                const palette = this.scene?.activePalette;
                return palette ? { ...palette } : null;
            },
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
        if (!this.memo.changed(input)) {
            return;
        }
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
        const model = derivePipeline(input.visible, { nowNs: input.nowNs, health: input.health, declaredLevels: input.declaredLevels, schedulers: input.schedulers, followLive: input.visible.length === input.all.length && input.follow !== false });
        this.model = model;
        this.rows = buildEntityRows(model, input.visible, input.relativeTime);
        if (this.selected && !this.rows.has(this.selected)) {
            // Keep the selection id: it comes back when the cursor returns to where the entity exists.
            this.scene?.setSelected(null);
        }
        const onSelect = (id: string) => this.select(id);
        renderCapabilities(this.caps, model);
        renderNotices(this.notices, model, this.webgl);
        renderStageRail(this.rail, model, this.selected, onSelect);
        renderOutputFeed(this.output, model, input.relativeTime, onSelect);
        renderProbabilities(this.probabilities, model, onSelect);
        renderLegend(this.legend, model);
        renderEntityTable(this.table, this.rows, this.selected, onSelect);
        renderSelectionPanel(this.selection, this.selected, this.rows, this.byId, this.cb.onInspect);
        renderPipelineSummary(this.summary, this.canvas, model);
        if (this.scene) {
            this.scene.update(model, this.rows.has(this.selected ?? "") ? this.selected : null);
            if (this.scene.isContextLost) {
                renderFallbackTable(this.fallback, model);
            }
        } else {
            renderFallbackTable(this.fallback, model);
        }
    }

    select(id: string | null): void {
        this.selected = id;
        const row = id ? this.rows.get(id) : undefined;
        this.scene?.setSelected(row ? id : null);
        const onSelect = (nextId: string) => this.select(nextId);
        renderEntityTable(this.table, this.rows, this.selected, onSelect);
        renderSelectionPanel(this.selection, this.selected, this.rows, this.byId, this.cb.onInspect);
        renderStageRail(this.rail, this.model, this.selected, onSelect);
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
        this.active = false;
        this.scene?.dispose();
        this.scene = null;
        if (window.__observatory3d) {
            delete window.__observatory3d;
        }
    }
}
