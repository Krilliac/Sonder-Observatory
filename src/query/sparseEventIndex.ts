/**
 * Sparse index over the few events of a session that one derivation reads
 * (GPU reports, execution routes, prefill/decode facts).
 *
 * `at(count)` equals `derive(relevant events among events[0..count))`. The
 * index scans each event once, keeps the positions of the relevant ones, and
 * derives again only when the number of relevant events before `count`
 * changes. It follows the session store's history (replay/lookup.ts): past an
 * in-order append it scans only the new events, after a batch merged into the
 * tail it forgets what it held from the changed position on, and after a
 * retention drop it forgets the dropped events and shifts the rest.
 *
 * Ownership: holds references to the session's events (no copies), one index
 * per history, weakly cached per events array. Main thread only.
 */
import type { ObservatoryEvent } from "../protocol/events";
import { HistoryIndexCache, isOrdered, type HistoryChange } from "../replay/lookup";

type Events = readonly ObservatoryEvent[];

class SparseEventIndex<T> {
    private indexed = 0;
    private readonly positions: number[] = [];
    private readonly relevant: ObservatoryEvent[] = [];
    private lastCount = -1;
    private lastValue: T;

    constructor(
        public events: Events,
        private readonly predicate: (event: ObservatoryEvent) => boolean,
        private readonly derive: (events: ObservatoryEvent[]) => T,
        empty: T,
    ) {
        this.lastValue = empty;
    }

    /** Relevant events at positions below `limit`. */
    private countBelow(limit: number): number {
        let lo = 0;
        let hi = this.positions.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (this.positions[mid]! < limit) {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        return lo;
    }

    at(count: number): T {
        while (this.indexed < count) {
            const event = this.events[this.indexed]!;
            if (this.predicate(event)) {
                this.positions.push(this.indexed);
                this.relevant.push(event);
            }
            this.indexed += 1;
        }
        const lo = this.countBelow(count);
        // Events the derivation does not read never recompute it.
        if (lo !== this.lastCount) {
            this.lastValue = this.derive(this.relevant.slice(0, lo));
            this.lastCount = lo;
        }
        return this.lastValue;
    }

    /** Follows a store history change onto `next` (see replay/lookup.ts). */
    rebase(next: Events, change: HistoryChange): void {
        this.events = next;
        let invalid = false;
        if (change.dropped > 0) {
            const gone = this.countBelow(change.dropped);
            this.positions.splice(0, gone);
            this.relevant.splice(0, gone);
            for (let k = 0; k < this.positions.length; k += 1) {
                this.positions[k] = this.positions[k]! - change.dropped;
            }
            this.indexed = Math.max(0, this.indexed - change.dropped);
            // The same count now names other events.
            invalid = true;
        }
        if (this.indexed > change.stable) {
            const kept = this.countBelow(change.stable);
            invalid ||= this.lastCount > kept;
            this.positions.length = kept;
            this.relevant.length = kept;
            this.indexed = change.stable;
        }
        if (invalid) {
            this.lastCount = -1;
        }
    }
}

/**
 * Builds `at(events, count)`, equal to `derive` over the events among
 * `events.slice(0, count)` that satisfy `predicate`; `events` must be in
 * replay order. Session-store / orderEvents arrays share a cached index.
 */
export function sparseEventQuery<T>(
    predicate: (event: ObservatoryEvent) => boolean,
    derive: (events: ObservatoryEvent[]) => T,
    empty: T,
): (events: Events, count?: number) => T {
    const indexes = new HistoryIndexCache<SparseEventIndex<T>>((index, next, change) => {
        index.rebase(next, change);
        return true;
    });
    return (events, count = events.length) => {
        const limit = Number.isNaN(count) ? 0 : Math.max(0, Math.min(events.length, Math.floor(count)));
        if (!isOrdered(events)) {
            return derive(events.slice(0, limit));
        }
        let index = indexes.get(events);
        if (!index) {
            index = new SparseEventIndex(events, predicate, derive, empty);
            indexes.set(events, index);
        }
        return index.at(limit);
    };
}
