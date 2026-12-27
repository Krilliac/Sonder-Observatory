/** Forkable store index with bounded prefix replay and an independent live watermark. */
import type { ObservatoryEvent } from "../protocol/events";
import { HistoryIndexCache, isOrdered, isPureExtension } from "../replay/lookup";
import { snapshotBacking } from "../replay/session";
import { createIdentityKeys } from "./identity";
import type { HistoryBookmarkIndex, HistoryBookmarkStats } from "./historyBookmark";

export interface HistoryCheckpointStats extends HistoryBookmarkStats {
    checkpoints: number;
    restores: number;
    stride: number;
    lastGap: number;
}

interface CheckpointState<TIndex> {
    index: TIndex;
    processed: number;
    checkpoints: { count: number; index: TIndex }[];
    checkpointsBuilt: boolean;
    cursor?: { count: number; index: TIndex } | null;
    stride: number;
    bad: boolean;
    busy: boolean;
}

export function createHistoryCheckpointQuery<
    TOption,
    TResult,
    TIndex extends HistoryBookmarkIndex<TOption, TResult> & { fork(): TIndex },
>(createIndex: () => TIndex, options: {
    stride?: number;
    maxCheckpoints?: number;
    lazyCheckpoints?: boolean;
    /** When both reductions agree, retain one live index after the lazy replay. */
    adoptLazyIndex?: (live: TIndex, rebuilt: TIndex) => boolean;
    /** Optional predicate allowing the live index to be released BEFORE the lazy checkpoint rebuild loop to avoid doubling peak heap. */
    dropLiveBeforeLazyRebuild?: (live: TIndex) => boolean;
    /** Optional hook binding the ordered backing array and snapshot identity to an index before `apply()`/`flush()`. */
    bindBacking?: (index: TIndex, backing: readonly ObservatoryEvent[], events: readonly ObservatoryEvent[], upTo: number) => void;
    /** Optional hook called on `builder` before lazy replay, given the soon-to-be-dropped `live` index for immutable value reuse. */
    prepareLazyRebuild?: (builder: TIndex, live: TIndex) => void;
    /** Optional hook called on `builder` after lazy replay completes (or fails) to release temporary reuse tables. */
    finishLazyRebuild?: (builder: TIndex) => void;
} = {}) {
    const stride = Math.max(1, Math.floor(options.stride ?? 1024));
    const maxCheckpoints = Math.max(2, Math.floor(options.maxCheckpoints ?? 256));
    const lazyCheckpoints = options.lazyCheckpoints === true;
    const stats: HistoryCheckpointStats = {
        builds: 0, reads: 0, events: 0, transfers: 0, declined: 0, rewinds: 0,
        faults: 0, lastDelta: 0, checkpoints: 0, restores: 0, stride, lastGap: 0,
    };
    let disposed = false;
    const cache = new HistoryIndexCache<CheckpointState<TIndex>>((state, next, change) => {
        if (disposed || state.bad || state.busy || !isPureExtension(change) ||
            state.processed > change.previousLength || next.length < change.previousLength) {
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
        dispose(): void {
            if (disposed) {
                return;
            }
            disposed = true;
            cache.dispose();
        },
        read(events: readonly ObservatoryEvent[], count: number | undefined, option: TOption): TResult {
            if (disposed) {
                throw new Error("HistoryCheckpointQuery is disposed");
            }
            const box = isOrdered(events) ? snapshotBacking(events) : null;
            const len = box?.len ?? events.length;
            const limit = count === undefined ? len : Number.isNaN(count) ? 0 : Math.max(0, Math.min(len, Math.floor(count)));
            const data = box?.backing ?? events;
            let state = isOrdered(events) ? cache.get(events) : undefined;
            if (state?.busy) {
                throw new Error("Reentrant checkpoint history read");
            }
            if (state === undefined || state.bad) {
                const index = createIndex();
                state = {
                    index,
                    processed: 0,
                    checkpoints: [{ count: 0, index: index.fork() }],
                    checkpointsBuilt: !lazyCheckpoints,
                    stride,
                    bad: false,
                    busy: false,
                };
                stats.builds += 1;
                if (isOrdered(events)) {
                    cache.set(events, state);
                }
            }
            state.busy = true;
            try {
                const rewind = limit < state.processed;
                if (rewind && !state.checkpointsBuilt) {
                    // Lazy checkpoint table build: cold single-shot loads and tail extensions
                    // skip intermediate forks until the first scrub/rewind needs them.
                    const prevLive = state.index;
                    const droppedLive = options.dropLiveBeforeLazyRebuild?.(prevLive) === true;
                    const builder = state.checkpoints[0]!.index.fork();
                    options.bindBacking?.(builder, data, events, state.processed);
                    options.prepareLazyRebuild?.(builder, prevLive);
                    if (droppedLive) {
                        state.index = undefined as unknown as TIndex;
                    }
                    try {
                        const buildKeys = createIdentityKeys();
                        let p = 0;
                        while (p < state.processed) {
                            builder.apply(data[p]!, buildKeys);
                            p += 1;
                            if (p % state.stride === 0) {
                                builder.flush?.();
                                state.checkpoints.push({ count: p, index: builder.fork() });
                                if (state.checkpoints.length > maxCheckpoints) {
                                    state.stride *= 2;
                                    state.checkpoints = state.checkpoints.filter((c) => c.count % state!.stride === 0);
                                }
                            }
                        }
                        if (droppedLive) {
                            if (options.adoptLazyIndex && !options.adoptLazyIndex(builder, builder)) {
                                state.bad = true;
                                throw new Error("Lazy checkpoint rebuild could not adopt replay index");
                            }
                            state.index = builder;
                        } else if (options.adoptLazyIndex?.(state.index, builder)) {
                            state.index = builder;
                        }
                        state.checkpointsBuilt = true;
                    } finally {
                        options.finishLazyRebuild?.(builder);
                    }
                }
                let index = state.index;
                let processed = state.processed;
                if (rewind) {
                    let lo = 0;
                    let hi = state.checkpoints.length;
                    while (lo + 1 < hi) {
                        const mid = (lo + hi) >>> 1;
                        if (state.checkpoints[mid]!.count <= limit) lo = mid;
                        else hi = mid;
                    }
                    const checkpoint = state.checkpoints[lo]!;
                    const cursor = state.cursor;
                    const anchor = cursor && cursor.count <= limit && cursor.count >= checkpoint.count
                        ? cursor : checkpoint;
                    index = anchor.index.fork();
                    processed = anchor.count;
                    stats.rewinds += 1;
                    stats.restores += 1;
                }
                options.bindBacking?.(index, data, events, limit);
                const start = processed;
                const keys = createIdentityKeys();
                while (processed < limit) {
                    index.apply(data[processed]!, keys);
                    processed += 1;
                    if (!rewind && state.checkpointsBuilt && processed % state.stride === 0) {
                        index.flush?.();
                        state.checkpoints.push({ count: processed, index: index.fork() });
                        if (state.checkpoints.length > maxCheckpoints) {
                            state.stride *= 2;
                            state.checkpoints = state.checkpoints.filter((c) => c.count % state!.stride === 0);
                        }
                    }
                }
                index.flush?.();
                const result = index.report(option);
                if (!rewind) {
                    state.processed = limit;
                    state.cursor = null;
                } else {
                    state.cursor = { count: limit, index };
                }
                stats.reads += 1;
                stats.events += limit - start;
                stats.lastDelta = limit - start;
                stats.lastGap = limit - start;
                stats.checkpoints = state.checkpoints.length;
                stats.stride = state.stride;
                return result;
            } catch (error) {
                state.bad = true;
                stats.faults += 1;
                throw error;
            } finally {
                state.busy = false;
            }
        },
    };
}
