/**
 * Store-bookmark incremental Prefill/Decode + TTFT index.
 *
 * - `prefillDecodeAt(events, count)`: full `PrefillDecodeMetrics` with every
 *   request row copied (exact `Object.is` match with cold `derivePrefillDecode`).
 * - `prefillDecodeCardAt(events, count)`: bounded `PrefillDecodeCardProjection`
 *   with at most 4 recent eligible rows for Overview cards & the metric strip,
 *   avoiding O(R) row copying on hot live refreshes.
 */
import type { ObservatoryEvent } from "../protocol/events";
import { createHistoryBookmarkQuery, type HistoryBookmarkStats } from "./historyBookmark";
import {
    PrefillDecodePhaseIndex,
    type PrefillDecodeCardProjection,
    type PrefillDecodeMetrics,
} from "./prefillDecode";

const phaseQuery = createHistoryBookmarkQuery<
    boolean,
    PrefillDecodeMetrics | PrefillDecodeCardProjection,
    PrefillDecodePhaseIndex
>(() => new PrefillDecodePhaseIndex());

/** Equal to `derivePrefillDecode(events.slice(0, count))`; events must be in replay order. */
export function prefillDecodeAt(
    events: readonly ObservatoryEvent[],
    count?: number,
): PrefillDecodeMetrics {
    return phaseQuery.read(events, count, true) as PrefillDecodeMetrics;
}

/**
 * Bounded O(1)-publication card projection for Overview cards and the metric
 * strip. Returns at most 4 recent eligible rows under `recentRequests`.
 */
export function prefillDecodeCardAt(
    events: readonly ObservatoryEvent[],
    count?: number,
): PrefillDecodeCardProjection {
    return phaseQuery.read(events, count, false) as PrefillDecodeCardProjection;
}

/** Read-only snapshot of the incremental Prefill/Decode bookmark index counters. */
export function prefillDecodeIndexStats(): Readonly<HistoryBookmarkStats> {
    return { ...phaseQuery.stats };
}
