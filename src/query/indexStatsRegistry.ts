/**
 * Zero-dependency registry allowing lazy-loaded modules (`src/compare/summary.ts`,
 * `src/export/report.ts`) to publish read-only bookmark index stats to the
 * Diagnostics tab without pulling those chunks into the eager main bundle.
 */
import type { HistoryBookmarkStats } from "./historyBookmark";

export type RegisteredIndexStatsKey =
    | "analysis"
    | "report"
    | "diagnostics"
    | "topology"
    | "gpuReport"
    | "xray3dScrub"
    | "sensitivity"
    | "pipeline";

export type IndexStatsGetter = () => Readonly<HistoryBookmarkStats>;

const EMPTY_STATS: Readonly<HistoryBookmarkStats> = Object.freeze({
    builds: 0,
    reads: 0,
    events: 0,
    transfers: 0,
    declined: 0,
    rewinds: 0,
    faults: 0,
    lastDelta: 0,
});

const getters = new Map<RegisteredIndexStatsKey, IndexStatsGetter>();

/** Registers (or replaces) the read-only stats accessor for a lazy bookmark index. */
export function registerIndexStatsGetter(key: RegisteredIndexStatsKey, getter: IndexStatsGetter): void {
    getters.set(key, getter);
}

/** Reads the latest stats for a lazy bookmark index, or zeroed counters if not loaded yet. */
export function readRegisteredIndexStats(key: RegisteredIndexStatsKey): Readonly<HistoryBookmarkStats> {
    const getter = getters.get(key);
    return getter ? getter() : EMPTY_STATS;
}
