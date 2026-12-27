/**
 * Pure helpers for the virtualized (windowed) event table.
 *
 * `computeWindow` maps a scroll position to the slice of rows to put in the
 * DOM. Browsers cap element heights (about 17.8M px in Firefox, 33.5M px in
 * Chromium), so beyond `maxScrollHeight` the scroll range is compressed and
 * mapped proportionally onto the rows; 1M rows stay reachable.
 *
 * `FilteredRows` keeps the filtered row set as positions into the session's
 * events array. It is recomputed only when the events array or the filter
 * changes (and narrows the previous result when the filter text grows), so
 * scrubbing costs a binary search instead of a full filter pass. When the
 * events array only grew by in-order appends (the store's history
 * notifications say so), the new events are filtered and added to the end of
 * the existing positions instead of refiltering the whole session.
 */
import type { ObservatoryEvent } from "../protocol/events";
import { eventSearchText } from "../query/classify";
import { EventFilterIndex, type EventFilterClass } from "../query/eventFilterIndex";
import { isPureExtension, onPrefixExtended } from "../replay/lookup";

export const MAX_SCROLL_HEIGHT = 8_000_000;

export interface WindowInput {
    scrollTop: number;
    viewportHeight: number;
    rowHeight: number;
    rowCount: number;
    overscan?: number;
    maxScrollHeight?: number;
}

export interface RowWindow {
    /** First row index to render (inclusive). */
    start: number;
    /** Last row index to render (exclusive). */
    end: number;
    /** Spacer height before the first rendered row. */
    padTop: number;
    /** Spacer height after the last rendered row. */
    padBottom: number;
    /** Total scrollable content height used for the rows. */
    totalHeight: number;
    /** True when the scroll range is compressed (very large row counts). */
    scaled: boolean;
}

function finiteNonNeg(value: number): number {
    return Number.isFinite(value) && value > 0 ? value : 0;
}

function finiteNonNegInt(value: number): number {
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

export function computeWindow(input: WindowInput): RowWindow {
    const rowH = Number.isFinite(input.rowHeight) ? Math.max(1, input.rowHeight) : 1;
    const rows = finiteNonNegInt(input.rowCount);
    const vh = finiteNonNeg(input.viewportHeight);
    const rawOverscan = input.overscan ?? 8;
    const overscan = Number.isFinite(rawOverscan) ? Math.max(0, Math.floor(rawOverscan)) : 0;
    const rawMaxH = input.maxScrollHeight ?? MAX_SCROLL_HEIGHT;
    const minMaxH = Number.isFinite(vh + rowH) ? vh + rowH : MAX_SCROLL_HEIGHT;
    const maxH = Number.isFinite(rawMaxH) ? Math.max(minMaxH, rawMaxH) : Math.max(minMaxH, MAX_SCROLL_HEIGHT);
    const rawScrollTop = finiteNonNeg(input.scrollTop);
    const natural = rows * rowH;
    if (rows === 0) {
        return { start: 0, end: 0, padTop: 0, padBottom: 0, totalHeight: 0, scaled: false };
    }
    if (!Number.isFinite(natural)) {
        const end = Math.min(rows, Math.ceil(vh / rowH) + 1 + overscan);
        return { start: 0, end, padTop: 0, padBottom: Math.max(0, maxH - end * rowH), totalHeight: maxH, scaled: true };
    }
    const visibleRows = Math.ceil(vh / rowH) + 1;
    if (natural <= maxH) {
        const top = Math.min(rawScrollTop, Math.max(0, natural - vh));
        const first = Math.floor(top / rowH);
        const start = Math.max(0, first - overscan);
        const end = Math.min(rows, first + visibleRows + overscan);
        return { start, end, padTop: start * rowH, padBottom: (rows - end) * rowH, totalHeight: natural, scaled: false };
    }
    // Compressed: map scrollTop in [0, maxH - vh] onto virtual offsets in [0, natural - vh].
    const scrollRange = Math.max(1, maxH - vh);
    const top = Math.min(rawScrollTop, scrollRange);
    const virtualTop = (top / scrollRange) * (natural - vh);
    const first = Math.min(rows - 1, Math.floor(virtualTop / rowH));
    const start = Math.max(0, first - overscan);
    const end = Math.min(rows, first + visibleRows + overscan);
    // Place row `first` so that it appears at the same viewport offset it would have unscaled.
    const offsetInFirst = virtualTop - first * rowH;
    const padTop = Math.max(0, top - offsetInFirst - (first - start) * rowH);
    const padBottom = Math.max(0, maxH - padTop - (end - start) * rowH);
    return { start, end, padTop, padBottom, totalHeight: maxH, scaled: true };
}

/**
 * scrollTop that brings `row` into view, top-aligned or centred in the
 * viewport (clamped to the scroll range). Inverse of computeWindow.
 */
export function scrollTopForRow(row: number, input: Omit<WindowInput, "scrollTop">, align: "start" | "center" = "start"): number {
    const rowH = Number.isFinite(input.rowHeight) ? Math.max(1, input.rowHeight) : 1;
    const rows = finiteNonNegInt(input.rowCount);
    const vh = finiteNonNeg(input.viewportHeight);
    const rawMaxH = input.maxScrollHeight ?? MAX_SCROLL_HEIGHT;
    const minMaxH = Number.isFinite(vh + rowH) ? vh + rowH : MAX_SCROLL_HEIGHT;
    const maxH = Number.isFinite(rawMaxH) ? Math.max(minMaxH, rawMaxH) : Math.max(minMaxH, MAX_SCROLL_HEIGHT);
    if (rows === 0) {
        return 0;
    }
    const natural = rows * rowH;
    if (!Number.isFinite(natural)) {
        return 0;
    }
    const safeRow = finiteNonNeg(row);
    const rowTop = Math.min(safeRow, Math.max(0, rows - 1)) * rowH;
    const wanted = align === "center" ? rowTop - (vh - rowH) / 2 : rowTop;
    const virtualTop = Math.min(Math.max(0, wanted), Math.max(0, natural - vh));
    if (natural <= maxH) {
        return virtualTop;
    }
    return (virtualTop / Math.max(1, natural - vh)) * Math.max(1, maxH - vh);
}

export interface RowFilter {
    cls: EventFilterClass;
    /** Lower-case substring; empty means no text filter. */
    text: string;
}

export { eventSearchText };

/** Live FilteredRows, weakly held, so the history listener can advance each along the store's arrays. */
const followers = new Set<WeakRef<FilteredRows>>();
let listening = false;

function followHistory(): void {
    if (listening) {
        return;
    }
    listening = true;
    onPrefixExtended((previous, next, change) => {
        for (const ref of followers) {
            const rows = ref.deref();
            if (!rows) {
                followers.delete(ref);
            } else {
                rows.onHistory(previous, next, isPureExtension(change));
            }
        }
    });
}

export class FilteredRows {
    private readonly index = new EventFilterIndex();
    private events: readonly ObservatoryEvent[] | null = null;
    private filter: RowFilter = { cls: "all", text: "" };
    /** Events of `events` already processed. */
    private processed = 0;
    /** The newest array the store handed out after `events` by plain appends only; null when that chain broke. */
    private followed: readonly ObservatoryEvent[] | null = null;
    recomputes = 0;
    /** Updates that only tested events appended since the last one. */
    extensions = 0;

    constructor() {
        followHistory();
        followers.add(new WeakRef(this));
    }

    /** @internal Called by the store history listener. */
    onHistory(previous: readonly ObservatoryEvent[], next: readonly ObservatoryEvent[], pure: boolean): void {
        if (this.followed !== previous) {
            return;
        }
        this.followed = pure ? next : null;
    }

    /** Updates the cached row set for `events` and `filter`; returns row count. */
    update(events: readonly ObservatoryEvent[], filter: RowFilter): number {
        const sameFilter = this.filter.cls === filter.cls && this.filter.text === filter.text;
        if (sameFilter && this.events !== null && this.followed === events && events.length >= this.processed) {
            if (events.length > this.processed) {
                this.extensions += 1;
            }
            try {
                this.index.update(events, filter);
            } catch (err) {
                this.events = null;
                this.followed = null;
                this.processed = 0;
                throw err;
            }
            this.events = events;
            this.processed = events.length;
            return this.index.length;
        }
        if (this.events === events && sameFilter) {
            return this.index.length;
        }
        this.recomputes += 1;
        try {
            this.index.update(events, filter);
        } catch (err) {
            this.events = null;
            this.followed = null;
            this.processed = 0;
            throw err;
        }
        this.events = events;
        this.followed = events;
        this.processed = events.length;
        this.filter = { ...filter };
        return this.index.length;
    }

    get length(): number {
        return this.index.length;
    }

    /** Position in the events array of filtered row `row`. */
    positionOf(row: number): number {
        return this.index.positionOf(row);
    }

    /** Single-pass bounded traversal of visible filtered rows in ascending row order. */
    forEachWindow(startRow: number, endRow: number, visit: (position: number, row: number) => void): void {
        this.index.forEachWindow(startRow, endRow, visit);
    }

    /** Number of filtered rows whose event position is < `visibleCount`. */
    countBefore(visibleCount: number): number {
        return this.index.countBefore(visibleCount);
    }

    /** Filtered row index for an event position, or -1 if filtered out. */
    rowOfPosition(position: number): number {
        return this.index.rowOfPosition(position);
    }
}
