/**
 * Shared facts about event arrays that let derived views skip repeated work
 * on large sessions (docs/integration/perf.md).
 *
 * - Arrays produced by `orderEvents` and `SessionStore` are deduplicated by
 *   event_id and in replay order. An array a consumer has been handed is
 *   never mutated afterwards (the store copies before its next change). They
 *   are marked here so consumers (topology, diagnostics, the metrics and
 *   correlation indexes) can skip re-sorting and deduplicating, and can cache
 *   per array.
 * - History listeners: every store change (an in-order append, a batch merged
 *   into the tail, a retention drop) is reported with the part of the history
 *   it left alone, so incremental indexes extend, rewind to the changed
 *   position or rebase instead of rebuilding.
 */
import type { ObservatoryEvent } from "../protocol/events";

type Events = readonly ObservatoryEvent[];

const ordered = new WeakSet<Events>();

/** Marks an array as deduplicated (by event_id), in replay order and never mutated once handed out. */
export function markOrdered(events: Events): void {
    ordered.add(events);
}

/** True when `events` came from orderEvents / SessionStore (deduplicated, replay order, immutable). */
export function isOrdered(events: Events): boolean {
    return ordered.has(events);
}

/** What one store change did to the history, in terms of the array before it (`previous`) and after it (`next`). */
export interface HistoryChange {
    /** Length of `previous` before the change. */
    readonly previousLength: number;
    /**
     * Events of the unchanged prefix of `previous` that live retention removed
     * from the front. This is every removed event unless the drop reached past
     * that prefix into new or moved events (a batch that sorts ahead of the
     * retained history); then it is the prefix length, which is less than the
     * number removed, and `stable` is 0. Read `stable === 0` as "nothing
     * carried over", not `dropped` as the count that left the front.
     */
    readonly dropped: number;
    /**
     * Length of the prefix of `next` the change left alone: `next[i]` is the
     * event that was `previous[i + dropped]` for every `i < stable`. Events of
     * `next` from `stable` on are new or moved.
     */
    readonly stable: number;
}

/** True for a plain in-order append: `next` starts with every event of `previous`, in order. */
export function isPureExtension(change: HistoryChange): boolean {
    return change.dropped === 0 && change.stable === change.previousLength;
}

/**
 * `previous` and `next` are both marked ordered. They are the same array when
 * no consumer had been handed `previous` (the store then changes it in place):
 * only state a listener itself moved there can exist for it, and the events it
 * held past `change.stable` are gone. `change` is omitted by callers that only
 * report a plain in-order append.
 */
type HistoryListener = (previous: Events, next: Events, change: HistoryChange) => void;
const historyListeners: HistoryListener[] = [];

const resetListeners: (() => void)[] = [];

/** Registers a listener invoked whenever a `SessionStore` resets its backing history. */
export function onSessionReset(listener: () => void): void {
    resetListeners.push(listener);
}

/** Notifies registered reset listeners so module-level caches release previous store references. */
export function notifySessionReset(): void {
    for (const listener of resetListeners) {
        listener();
    }
}

/** Returns the number of currently registered history listeners (diagnostic). */
export function getHistoryListenerCount(): number {
    return historyListeners.length;
}

/**
 * Called on every store history change. The name is historical: it used to
 * fire only when `next` started with every event of `previous`; listeners now
 * read `change` (see `isPureExtension`) to tell that case from a tail merge or
 * a retention drop. Returns an idempotent unsubscribe function.
 */
export function onPrefixExtended(listener: HistoryListener): () => void {
    const entry: HistoryListener = (previous, next, change) => {
        listener(previous, next, change);
    };
    historyListeners.push(entry);
    let active = true;
    return () => {
        if (!active) {
            return;
        }
        active = false;
        const idx = historyListeners.indexOf(entry);
        if (idx !== -1) {
            historyListeners.splice(idx, 1);
        }
    };
}

export function notifyPrefixExtended(previous: Events, next: Events, change?: HistoryChange): void {
    const what = change ?? { previousLength: previous.length, dropped: 0, stable: previous.length };
    const snapshot = historyListeners.slice();
    for (const listener of snapshot) {
        listener(previous, next, what);
    }
}

/**
 * Per-array cache of an incremental index that follows a store's history.
 *
 * `rebase(index, next, change)` moves an index built for `previous` onto
 * `next`: it returns true when the index now describes `next` (it extended,
 * rewound to `change.stable` or shifted by `change.dropped`), or false,
 * leaving the index untouched, when it cannot follow; `next` then gets a new
 * index on first use.
 *
 * The arrays of a history share one index only across plain extensions (each
 * is a prefix of the next). After any other change the older arrays stop
 * sharing it, so a stale holder of one of them gets a new index instead of
 * answers about `next`:
 * - the index followed the change: it now describes `next` only;
 * - it could not follow and the array was changed in place (`previous ===
 *   next`): the index may read that array, which no longer starts with the
 *   older ones, so it is retired for every array.
 * When it could not follow and `next` is a copy, the index still describes
 * `previous` and the arrays before it, which keep it.
 *
 * Ownership: the cache holds indexes weakly, per array. Main thread only.
 */
export class HistoryIndexCache<T extends object> {
    private byArray = new WeakMap<Events, { index: T; epoch: number }>();
    private epochs = new WeakMap<T, number>();
    private unsubscribe: (() => void) | null;
    private disposed = false;

    constructor(rebase: (index: T, next: Events, change: HistoryChange) => boolean) {
        this.unsubscribe = onPrefixExtended((previous, next, change) => {
            if (this.disposed) {
                return;
            }
            const index = this.get(previous);
            if (index === undefined) {
                return;
            }
            if (!rebase(index, next, change)) {
                if (previous === next) {
                    // Retire the index: older arrays of the history map to it too.
                    this.epochs.set(index, (this.epochs.get(index) ?? 0) + 1);
                    this.byArray.delete(next);
                }
                return;
            }
            let epoch = this.epochs.get(index) ?? 0;
            if (!isPureExtension(change)) {
                epoch += 1;
                this.epochs.set(index, epoch);
            }
            this.byArray.set(next, { index, epoch });
        });
    }

    /** Idempotently unsubscribes from history notifications and releases retained index references. */
    dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        const unsub = this.unsubscribe;
        this.unsubscribe = null;
        unsub?.();
        this.byArray = new WeakMap();
        this.epochs = new WeakMap();
    }

    get(events: Events): T | undefined {
        if (this.disposed) {
            return undefined;
        }
        const entry = this.byArray.get(events);
        return entry !== undefined && this.epochs.get(entry.index) === entry.epoch ? entry.index : undefined;
    }

    set(events: Events, index: T): void {
        if (this.disposed) {
            return;
        }
        const epoch = this.epochs.get(index) ?? 0;
        this.epochs.set(index, epoch);
        this.byArray.set(events, { index, epoch });
    }
}
