/**
 * Store-bookmark incremental query cache built on `HistoryIndexCache` and
 * `SessionStore.snapshotBacking`.
 *
 * - Transfers an index pointer on pure in-order extensions (`isPureExtension`)
 *   with zero events scanned inside the store notification callback.
 * - Scans only `[processed, limit)` bounded by the snapshot's pinned `len`.
 * - Falls back to isolated cold reductions for shorter cursors (preserving the
 *   live watermark), older snapshots, non-pure changes, and plain arrays.
 * - Poisons on exception and forces rebuild on the next read; commits the
 *   watermark only after successful publication.
 */
import type { ObservatoryEvent } from "../protocol/events";
import { HistoryIndexCache, isOrdered, isPureExtension } from "../replay/lookup";
import { snapshotBacking } from "../replay/session";
import { createIdentityKeys, type IdentityKeys } from "./identity";

export interface HistoryBookmarkIndex<TOption, TResult> {
    apply(event: ObservatoryEvent, keys: IdentityKeys): void;
    flush?(): void;
    report(option: TOption): TResult;
}

export interface HistoryBookmarkStats {
    builds: number;
    reads: number;
    events: number;
    transfers: number;
    declined: number;
    rewinds: number;
    faults: number;
    lastDelta: number;
}

interface BookmarkState<TIndex> {
    index: TIndex;
    processed: number;
    bad: boolean;
    busy: boolean;
}

export interface HistoryBookmarkQuery<TOption, TResult> {
    read(events: readonly ObservatoryEvent[], count: number | undefined, option: TOption): TResult;
    dispose(): void;
    readonly stats: HistoryBookmarkStats;
}

export function createHistoryBookmarkQuery<
    TOption,
    TResult,
    TIndex extends HistoryBookmarkIndex<TOption, TResult>,
>(createIndex: () => TIndex): HistoryBookmarkQuery<TOption, TResult> {
    const stats: HistoryBookmarkStats = {
        builds: 0,
        reads: 0,
        events: 0,
        transfers: 0,
        declined: 0,
        rewinds: 0,
        faults: 0,
        lastDelta: 0,
    };

    let disposed = false;

    const cache = new HistoryIndexCache<BookmarkState<TIndex>>((state, next, change) => {
        if (
            disposed ||
            state.bad ||
            state.busy ||
            !isPureExtension(change) ||
            state.processed > change.previousLength ||
            next.length < change.previousLength
        ) {
            if (!disposed) {
                stats.declined += 1;
            }
            return false;
        }
        stats.transfers += 1;
        return true;
    });

    return {
        stats,
        dispose() {
            if (disposed) {
                return;
            }
            disposed = true;
            cache.dispose();
        },
        read(events, count, option) {
            if (disposed) {
                throw new Error("HistoryBookmarkQuery is disposed");
            }
            const box = isOrdered(events) ? snapshotBacking(events) : null;
            const len = box !== null ? box.len : events.length;
            const limit =
                count === undefined
                    ? len
                    : Number.isNaN(count)
                      ? 0
                      : Math.max(0, Math.min(len, Math.floor(count)));
            const data = box !== null ? box.backing : events;

            let state = box !== null ? cache.get(events) : undefined;
            if (state?.busy) {
                throw new Error("Reentrant history read");
            }
            const rewind = state !== undefined && !state.bad && state.processed > limit;
            if (state === undefined || state.bad || rewind) {
                if (rewind) {
                    stats.rewinds += 1;
                }
                stats.builds += 1;
                state = {
                    index: createIndex(),
                    processed: 0,
                    bad: false,
                    busy: false,
                };
                if (box !== null && !rewind) {
                    cache.set(events, state);
                }
            }

            state.busy = true;
            try {
                const { index, processed } = state;
                if (processed < limit) {
                    const keys = createIdentityKeys();
                    for (let i = processed; i < limit; i += 1) {
                        index.apply(data[i]!, keys);
                    }
                    index.flush?.();
                }
                const result = index.report(option);
                state.processed = limit;
                stats.reads += 1;
                stats.events += limit - processed;
                stats.lastDelta = limit - processed;
                return result;
            } catch (err) {
                state.bad = true;
                stats.faults += 1;
                throw err;
            } finally {
                state.busy = false;
            }
        },
    };
}
