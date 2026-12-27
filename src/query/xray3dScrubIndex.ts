/**
 * Sparse 3D Memory scrub index built on `HistoryBookmarkQuery` and
 * `SessionStore.snapshotBacking`.
 *
 * Keeps only events observed by `xray3dReadFilter` and Inference placement
 * events. For bounded histories (<= 4,096 prepared prefixes and <= 160,000
 * counted view cells) prepares exact views once so scrubbing is O(log N).
 * Past either cap, falls back to `buildXray3dView` over the compressed sparse
 * prefix with a 2-entry memo.
 *
 * Event objects are borrowed immutable `SessionStore` events. `at()` returns
 * detached `cloneXray3dView` copies so caller mutations cannot poison cached
 * prepared prefixes or memo entries.
 */
import type { ObservatoryEvent } from "../protocol/events";
import { snapshotBacking } from "../replay/session";
import {
    buildXray3dView,
    cloneXray3dView,
    createXray3dReducer,
    xray3dReadFilter,
    xray3dStamp,
    type Xray3dView,
} from "../xray3d/model";
import { createPlacementStamp, isPlacementEvent } from "../xray3d/placement";
import { createHistoryBookmarkQuery } from "./historyBookmark";
import { registerIndexStatsGetter } from "./indexStatsRegistry";

export interface Xray3dScrubResult {
    readonly stamp: string;
    /** Detached copy produced via `cloneXray3dView` (borrowing immutable event objects). */
    readonly view: Xray3dView;
}

const MAX_PREPARED_PREFIXES = 4096;
const MAX_VIEW_CELLS = 160_000;
const preparationStats = { preparedViews: 0, readyHits: 0, sparseBuilds: 0, cappedHistories: 0 };

function viewCells(view: Xray3dView): number {
    let cells = 1 + view.events.size + view.processOf.size + view.gpu.length;
    for (const model of view.models) {
        cells +=
            1 +
            model.tensors.length +
            model.layers.length +
            (model.execution?.size ?? 0) +
            (model.faultLayers?.length ?? 0);
    }
    for (const process of view.processes) cells += 1 + process.instances.length + process.gpu.length;
    for (const adapter of view.gpu) cells += adapter.engines.length;
    return cells;
}

/** Owns one history's sparse projection. All access stays on the main thread. */
class SparseXrayIndex {
    private readonly reads = xray3dReadFilter();
    private readonly placement = createPlacementStamp();
    private readonly positions: number[] = [];
    private readonly events: ObservatoryEvent[] = [];
    private readonly stamps: string[] = [];
    private readonly memo: { length: number; result: Xray3dScrubResult }[] = [];
    private readonly prepared: Xray3dScrubResult[] = [];
    private reducer: ReturnType<typeof createXray3dReducer> | null = createXray3dReducer();
    private cells = 0;
    private processed = 0;
    private readCount = 0;
    private lastId = "";

    apply(event: ObservatoryEvent): void {
        const position = this.processed;
        this.processed += 1;
        const read = this.reads(event);
        if (read) {
            this.placement.link(event);
            this.readCount += 1;
            this.lastId = event.event_id;
        } else if (isPlacementEvent(event)) {
            this.placement.note(event, position);
        } else {
            return;
        }
        this.positions.push(position);
        this.events.push(event);
        const linked = this.placement.result();
        const prefix = `${this.lastId}#${this.readCount}`;
        const stamp = linked === "" ? prefix : `${prefix}|${linked}`;
        this.stamps.push(stamp);
        if (this.reducer !== null) {
            this.reducer.apply(event);
            const view = this.reducer.report();
            this.cells += viewCells(view);
            if (this.cells <= MAX_VIEW_CELLS && this.prepared.length < MAX_PREPARED_PREFIXES) {
                this.prepared.push({ stamp, view });
                preparationStats.preparedViews += 1;
            } else {
                this.reducer = null;
                preparationStats.cappedHistories += 1;
            }
        }
    }

    /** Return internal state only to the module's private bookmark adapter. */
    report(): SparseXrayIndex {
        return this;
    }

    /** Number of relevant events strictly below the clamped event count. */
    private prefixLength(count: number): number {
        const limit = Number.isNaN(count)
            ? 0
            : Math.max(0, Math.min(this.processed, Math.floor(count)));
        let lo = 0;
        let hi = this.positions.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (this.positions[mid]! < limit) lo = mid + 1;
            else hi = mid;
        }
        return lo;
    }

    stampAt(count: number): string {
        const length = this.prefixLength(count);
        return length === 0 ? "#0" : this.stamps[length - 1]!;
    }

    at(count: number): Xray3dScrubResult {
        const length = this.prefixLength(count);
        const ready = this.prepared[length - 1];
        if (ready !== undefined) {
            preparationStats.readyHits += 1;
            return { stamp: ready.stamp, view: cloneXray3dView(ready.view) };
        }
        const stamp = length === 0 ? "#0" : this.stamps[length - 1]!;
        const found = this.memo.findIndex((entry) => entry.length === length);
        if (found >= 0) {
            const hit = this.memo[found]!;
            if (found > 0) {
                this.memo.splice(found, 1);
                this.memo.unshift(hit);
            }
            return { stamp: hit.result.stamp, view: cloneXray3dView(hit.result.view) };
        }
        // All events observed by the builder survive this projection.
        // Its position tests use order and equality, which compression preserves.
        preparationStats.sparseBuilds += 1;
        const result = {
            stamp,
            view: buildXray3dView(this.events.slice(0, length)),
        };
        this.memo.unshift({ length, result });
        this.memo.length = Math.min(this.memo.length, 2);
        return { stamp: result.stamp, view: cloneXray3dView(result.view) };
    }
}

// Always advance the full history bookmark. A cursor read selects from the
// sparse positions afterwards, preserving the live watermark across rewinds.
// HistoryBookmarkQuery isolates old snapshots, late merges and retention drops.
const query = createHistoryBookmarkQuery<undefined, SparseXrayIndex, SparseXrayIndex>(
    () => new SparseXrayIndex(),
);

export const xray3dScrubStats = query.stats;
export const xray3dPreparationStats = preparationStats;

registerIndexStatsGetter("xray3dScrub", () => ({ ...xray3dScrubStats }));

function prefixOf(events: readonly ObservatoryEvent[], count: number): readonly ObservatoryEvent[] {
    return count === events.length ? events : events.slice(0, Math.max(0, count));
}

/** Exact `xray3dStamp` of the first `count` events, with O(log relevant events) seek. */
export function xray3dStampAt(
    events: readonly ObservatoryEvent[],
    count = events.length,
): string {
    if (snapshotBacking(events) === null) return xray3dStamp(prefixOf(events, count));
    return query.read(events, undefined, undefined).stampAt(Math.min(count, events.length));
}

/** Exact 3D Memory view and stamp over the selected prefix, published read-only. */
export function xray3dAt(
    events: readonly ObservatoryEvent[],
    count = events.length,
): Xray3dScrubResult {
    if (snapshotBacking(events) === null) {
        const prefix = prefixOf(events, count);
        return { stamp: xray3dStamp(prefix), view: buildXray3dView(prefix) };
    }
    return query.read(events, undefined, undefined).at(Math.min(count, events.length));
}

/** Convenience entry point for `Xray3dPanel`'s existing `view` field. */
export function xray3dViewAt(
    events: readonly ObservatoryEvent[],
    count = events.length,
): Xray3dView {
    return xray3dAt(events, count).view;
}
