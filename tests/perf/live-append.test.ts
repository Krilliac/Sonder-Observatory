import { describe, expect, it } from "vitest";
import type { ObservatoryEvent } from "../../src/protocol/events";
import { validateEvent } from "../../src/protocol/validate";
import { onPrefixExtended } from "../../src/replay/lookup";
import { SessionStore } from "../../src/replay/session";
import { makeEvent } from "../helpers";

// Live-append cost (docs: obs-ux TODO "Root theme", ING-1/ING-2/ING-4).
// Perf assertions compare per-append cost at two history sizes (growth
// ratio), never an absolute wall-clock budget, so they hold on slow machines.

function ev(producer: string, i: number, monoNs: number): ObservatoryEvent {
    return makeEvent({
        event_id: `${producer}-${i}`,
        sequence: i,
        mono_ns: monoNs,
        producer: { name: producer, version: "0.0.0", node_id: producer },
    });
}

/** In-order single-producer fill of `n` events, in a few large batches. */
function filled(n: number, maxLiveEvents = 10_000_000): SessionStore {
    const store = new SessionStore({ maxLiveEvents });
    store.reset("live", "http://127.0.0.1:1/events");
    const batch = 25_000;
    for (let from = 0; from < n; from += batch) {
        const to = Math.min(n, from + batch);
        store.append(Array.from({ length: to - from }, (_, i) => ev("p0", from + i, (from + i) * 1000)));
    }
    return store;
}

function median(xs: number[]): number {
    const s = [...xs].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)]!;
}

/** Median ms per append of `batchSize` events built by `make(round)`. */
function timeAppends(store: SessionStore, rounds: number, make: (round: number) => ObservatoryEvent[]): number {
    const samples: number[] = [];
    for (let r = 0; r < rounds; r += 1) {
        const batch = make(r);
        const t0 = performance.now();
        store.append(batch);
        samples.push(performance.now() - t0);
    }
    return median(samples);
}

describe("per-live-append cost grows sub-linearly with history size", () => {
    const SMALL = 50_000;
    const LARGE = 250_000;
    const ROUNDS = 15;
    // Linear (full-history copy per batch) gives ~5x for a 5x larger history.
    const MAX_RATIO = 2.5;

    it("in-order single-producer batches (ING-2: no full-history copy per flush)", () => {
        const small = filled(SMALL);
        const large = filled(LARGE);
        const mk = (base: number) => (r: number) =>
            Array.from({ length: 50 }, (_, i) => ev("p0", base + r * 50 + i, (base + r * 50 + i) * 1000));
        const tSmall = timeAppends(small, ROUNDS, mk(SMALL));
        const tLarge = timeAppends(large, ROUNDS, mk(LARGE));
        expect(large.events.length).toBe(LARGE + ROUNDS * 50);
        expect(tLarge / Math.max(tSmall, 0.01)).toBeLessThan(MAX_RATIO);
    });

    it("out-of-order multi-producer batches that interleave near the tail", () => {
        const small = filled(SMALL);
        const large = filled(LARGE);
        // A second producer whose events land a little behind the tail, so
        // every batch takes the merge path instead of the plain-append path.
        const mk = (n: number) => (r: number) => {
            const tail = (n - 1) * 1000;
            return Array.from({ length: 50 }, (_, i) => ev("p1", r * 50 + i, tail - 500 + (r * 50 + i) * 10));
        };
        const tSmall = timeAppends(small, ROUNDS, mk(SMALL));
        const tLarge = timeAppends(large, ROUNDS, mk(LARGE));
        expect(large.events.length).toBe(LARGE + ROUNDS * 50);
        expect(tLarge / Math.max(tSmall, 0.01)).toBeLessThan(MAX_RATIO);
    });
});

describe("ING-1: incremental indexes are told about every kind of history change", () => {
    function spy(): { calls: number } {
        const state = { calls: 0 };
        onPrefixExtended(() => {
            state.calls += 1;
        });
        return state;
    }

    it("notifies on an in-order append (baseline behaviour)", () => {
        const s = spy();
        const store = filled(100);
        const before = s.calls;
        store.append([ev("p0", 1000, 1_000_000)]);
        expect(s.calls).toBeGreaterThan(before);
    });

    it("notifies on an out-of-order multi-producer batch", () => {
        const store = filled(1000);
        const s = spy();
        store.append([ev("p1", 0, 999 * 1000 - 500), ev("p1", 1, 999 * 1000 - 250)]);
        expect(store.events.length).toBe(1002);
        expect(s.calls).toBeGreaterThan(0);
    });

    it("notifies when retention evicts the oldest events", () => {
        const store = new SessionStore({ maxLiveEvents: 100 });
        store.reset("live", "u");
        store.append(Array.from({ length: 100 }, (_, i) => ev("p0", i, i * 1000)));
        const s = spy();
        store.append(Array.from({ length: 20 }, (_, i) => ev("p0", 100 + i, (100 + i) * 1000)));
        expect(store.droppedByRetention).toBeGreaterThan(0);
        expect(s.calls).toBeGreaterThan(0);
    });
});

describe("ING-4: eviction watermark is per producer and mono_ns must be a safe integer", () => {
    it("does not drop a slow producer's next event just because another producer's clock is far ahead", () => {
        const store = new SessionStore({ maxLiveEvents: 10 });
        store.reset("live", "u");
        // Producer b (clock origin near 0) emits a few events, then producer a
        // (a different monotonic origin, far ahead) floods the store and evicts them.
        store.append(Array.from({ length: 3 }, (_, i) => ev("b", i, 10 + i)));
        store.append(Array.from({ length: 20 }, (_, i) => ev("a", i, 1_000_000_000_000 + i)));
        expect(store.droppedByRetention).toBeGreaterThan(0);
        const before = store.droppedByRetention;
        // b's next event is newer than anything of b's that was evicted.
        store.append([ev("b", 3, 20)]);
        expect(store.events.some((e) => e.event_id === "b-3")).toBe(true);
        expect(store.droppedByRetention).toBe(before);
    });

    it.each([
        ["2^53", 2 ** 53],
        ["1e300", 1e300],
    ])("validateEvent rejects an unsafe integer mono_ns (%s)", (_label, value) => {
        const result = validateEvent({ ...makeEvent(), mono_ns: value });
        expect(result.ok).toBe(false);
    });

    it("validateEvent still accepts the largest safe integer", () => {
        expect(validateEvent({ ...makeEvent(), mono_ns: Number.MAX_SAFE_INTEGER }).ok).toBe(true);
    });
});
