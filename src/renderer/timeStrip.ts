/**
 * Whole-session strip under the scrubber (UX redesign slice 6, P2): the
 * session's shape, its errors, the selected event and the evidence of the
 * current finding, on every view, without opening the timeline tracks.
 *
 * `stripModel`, `stripMarks` and `drawTimeStrip` are pure and DOM-free, so
 * they are tested with hand-built buckets and a recording fake context
 * (tests/renderer/timeStrip.test.ts). `TimeStripView` owns the canvas and
 * redraws only when something it draws has changed: the scrubber thumb is the
 * cursor, so playback and scrubbing never repaint the strip.
 */
import type { ObservatoryEvent } from "../protocol/events";
import { DEFAULT_PALETTE, type TimelineContext } from "./timelineCanvas";
import { columnOf, eventPosition, getEventIndex, TimelineLod, TRACKS, type Buckets, type EventIndex } from "./timelineModel";

/** Per pixel column; density is 0..1. */
export interface StripModel {
    width: number;
    density: Float32Array;
    errors: Uint8Array;
}

/** Columns; at most MAX_EVIDENCE_MARKS evidence marks. */
export interface StripMarks {
    selectedX: number | null;
    evidenceXs: number[];
}

export interface StripPalette {
    density: string;
    error: string;
    selected: string;
    evidence: string;
}

/** A finding can cite thousands of events; past this many the marks are a solid band anyway. */
export const MAX_EVIDENCE_MARKS = 200;

/** Tallest density bar, CSS px. */
const BAR_MAX_PX = 16;
/** The density bars sit behind the marks, which keep full strength. */
const BAR_ALPHA = 0.6;
const ERROR_MARK_W = 2;
const ERROR_MARK_H = 8;
const EVIDENCE_MARK_PX = 4;
const SELECTED_MARK_W = 3;

/**
 * Collapses the per-track buckets to one density value and one error flag per
 * column. The density is the column's event count over the largest column's,
 * square-rooted so a quiet stretch still shows beside a burst.
 */
export function stripModel(buckets: Buckets, errorTrack: number): StripModel {
    const width = buckets.width;
    const { counts } = buckets;
    const tracks = width > 0 ? Math.floor(counts.length / width) : 0;
    const density = new Float32Array(width);
    const errors = new Uint8Array(width);
    let largest = 0;
    for (let c = 0; c < width; c += 1) {
        let sum = 0;
        for (let t = 0; t < tracks; t += 1) {
            sum += counts[t * width + c]!;
        }
        density[c] = sum;
        if (sum > largest) {
            largest = sum;
        }
    }
    if (largest > 0) {
        for (let c = 0; c < width; c += 1) {
            density[c] = Math.sqrt(density[c]! / largest);
        }
    }
    if (errorTrack >= 0 && errorTrack < tracks) {
        const base = errorTrack * width;
        for (let c = 0; c < width; c += 1) {
            errors[c] = counts[base + c]! > 0 ? 1 : 0;
        }
    }
    return { width, density, errors };
}

/** Columns of the selected event and of the evidence, on the same time scale as the buckets. */
export function stripMarks(index: EventIndex, width: number, selectedId: string | null, highlighted: ReadonlySet<string>): StripMarks {
    const w = Math.max(1, Math.floor(width));
    const duration = Math.max(index.durationNs, 1);
    const columnAt = (eventId: string): number | null => {
        const pos = eventPosition(index, eventId);
        return pos < 0 ? null : columnOf(index.rel[pos]!, 0, duration, w);
    };
    const evidenceXs: number[] = [];
    for (const id of highlighted) {
        if (evidenceXs.length >= MAX_EVIDENCE_MARKS) {
            break;
        }
        const x = columnAt(id);
        if (x !== null) {
            evidenceXs.push(x);
        }
    }
    return { selectedX: selectedId === null ? null : columnAt(selectedId), evidenceXs };
}

/**
 * Paints the strip, bottom to top: density bars, error marks, evidence
 * squares, the selected event. At most 2 x width + marks rectangles after one
 * clear, whatever the event count. Draws no text.
 */
export function drawTimeStrip(
    ctx: Pick<TimelineContext, "fillStyle" | "globalAlpha" | "fillRect" | "clearRect">,
    model: StripModel,
    marks: StripMarks,
    palette: StripPalette,
    size: { width: number; height: number },
): { columns: number; errorColumns: number } {
    const { width, height } = size;
    ctx.clearRect(0, 0, width, height);
    const n = Math.min(model.width, model.density.length, model.errors.length);
    const barMax = Math.min(BAR_MAX_PX, height);
    let columns = 0;
    let errorColumns = 0;

    ctx.fillStyle = palette.density;
    ctx.globalAlpha = BAR_ALPHA;
    for (let c = 0; c < n; c += 1) {
        const d = model.density[c]!;
        if (d > 0) {
            const barH = Math.max(1, Math.round(d * barMax));
            ctx.fillRect(c, height - barH, 1, barH);
            columns += 1;
        }
    }
    ctx.globalAlpha = 1;

    ctx.fillStyle = palette.error;
    for (let c = 0; c < n; c += 1) {
        if (model.errors[c]! !== 0) {
            ctx.fillRect(c, 0, ERROR_MARK_W, Math.min(ERROR_MARK_H, height));
            errorColumns += 1;
        }
    }

    if (marks.evidenceXs.length > 0) {
        ctx.fillStyle = palette.evidence;
        for (const x of marks.evidenceXs) {
            ctx.fillRect(x + 0.5 - EVIDENCE_MARK_PX / 2, height - EVIDENCE_MARK_PX, EVIDENCE_MARK_PX, EVIDENCE_MARK_PX);
        }
    }

    if (marks.selectedX !== null) {
        ctx.fillStyle = palette.selected;
        ctx.fillRect(marks.selectedX - (SELECTED_MARK_W - 1) / 2, 0, SELECTED_MARK_W, height);
    }
    return { columns, errorColumns };
}

export interface TimeStripState {
    events: readonly ObservatoryEvent[];
    selectedId: string | null;
    highlighted: ReadonlySet<string>;
}

/** What the last frame was drawn from; a frame is skipped while all of it is unchanged. */
interface StripStamp {
    index: EventIndex;
    width: number;
    height: number;
    dpr: number;
    selectedId: string | null;
    highlighted: ReadonlySet<string>;
    highlightedSize: number;
    palette: StripPalette;
}

const ERROR_TRACK = TRACKS.indexOf("error");

/**
 * Owns `canvas#time-strip`. One column per CSS pixel; the buckets come from
 * this view's own `TimelineLod` (the class caches one key, and the tracks view
 * holds the other width).
 */
export class TimeStripView {
    private readonly lod = new TimelineLod();
    private palette: StripPalette | null = null;
    private stamp: StripStamp | null = null;

    /** CSS size from the ResizeObserver (or the first read); null until known. Avoids a layout read per frame. */
    private size: { width: number; height: number } | null = null;
    private observing = false;

    /**
     * `onResize` runs after the observed size changed, so the owner can schedule a render
     * (the next render picks the new size up). Without ResizeObserver the size is read per render.
     */
    constructor(
        private readonly canvas: HTMLCanvasElement,
        onResize?: () => void,
    ) {
        if (typeof ResizeObserver === "function") {
            // The strip has no padding or border (timeDock.css), so the content box is clientWidth x clientHeight.
            new ResizeObserver((entries) => {
                const entry = entries[entries.length - 1];
                if (!entry) {
                    return;
                }
                const prev = this.size;
                const next = { width: entry.contentRect.width, height: entry.contentRect.height };
                this.size = next;
                if (!prev || Math.floor(prev.width) !== Math.floor(next.width) || Math.floor(prev.height) !== Math.floor(next.height)) {
                    onResize?.();
                }
            }).observe(canvas);
            this.observing = true;
        }
    }

    /** Re-reads the colours on the next frame (after a theme change). */
    invalidatePalette(): void {
        this.palette = null;
    }

    render(state: TimeStripState): void {
        const canvas = this.canvas;
        // clientWidth/clientHeight force a synchronous layout (render runs right after the cursor label and
        // scrubber are written). With an observer, read them once and then use its reports.
        if (!this.observing || this.size === null) {
            this.size = { width: canvas.clientWidth, height: canvas.clientHeight };
        }
        const width = Math.floor(this.size.width);
        const height = Math.floor(this.size.height);
        if (width <= 0 || height <= 0) {
            // Not laid out (no session on screen): nothing to draw into, and nothing is stamped,
            // so the first render with a size draws.
            return;
        }
        const index = getEventIndex(state.events);
        const dpr = Math.max(1, Math.min(globalThis.devicePixelRatio || 1, 3));
        const palette = this.readPalette();
        const s = this.stamp;
        if (
            s &&
            s.index === index &&
            s.width === width &&
            s.height === height &&
            s.dpr === dpr &&
            s.selectedId === state.selectedId &&
            s.highlighted === state.highlighted &&
            s.highlightedSize === state.highlighted.size &&
            s.palette === palette
        ) {
            return;
        }
        const pxW = Math.round(width * dpr);
        const pxH = Math.round(height * dpr);
        if (canvas.width !== pxW || canvas.height !== pxH) {
            canvas.width = pxW;
            canvas.height = pxH;
        }
        const ctx = canvas.getContext("2d");
        if (!ctx) {
            return;
        }
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        const buckets = this.lod.get(index, width, 0, Math.max(index.durationNs, 1));
        const stats = drawTimeStrip(
            ctx,
            stripModel(buckets, ERROR_TRACK),
            stripMarks(index, width, state.selectedId, state.highlighted),
            palette,
            { width, height },
        );
        canvas.dataset.columns = String(stats.columns);
        canvas.dataset.errorColumns = String(stats.errorColumns);
        this.stamp = {
            index,
            width,
            height,
            dpr,
            selectedId: state.selectedId,
            highlighted: state.highlighted,
            highlightedSize: state.highlighted.size,
            palette,
        };
    }

    /** The custom properties TimelineView.readPalette() reads, once per theme; no new token. */
    private readPalette(): StripPalette {
        if (this.palette) {
            return this.palette;
        }
        const d = DEFAULT_PALETTE;
        const css = typeof getComputedStyle === "function" ? getComputedStyle(this.canvas) : null;
        const v = (name: string, fallback: string) => css?.getPropertyValue(name).trim() || fallback;
        this.palette = {
            density: v("--color-muted", d.label),
            error: v("--semantic-error", d.spanFailed),
            selected: v("--color-markSelected", d.selected),
            evidence: v("--semantic-warning", d.evidence),
        };
        return this.palette;
    }
}
