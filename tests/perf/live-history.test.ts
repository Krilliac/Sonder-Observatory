import { describe, expect, it } from "vitest";
import { generateEvents } from "../../scripts/gen-large-fixture.mjs";
import { deepSyntheticFixture, ollamaPoolFixture } from "../../src/inference3d/fixtures";
import { relatedGroups } from "../../src/inspector/related";
import type { ObservatoryEvent } from "../../src/protocol/events";
import { deriveExecutionRoutes } from "../../src/query/executionRoute";
import { executionRouteAt } from "../../src/query/executionRouteIndex";
import { deriveGpuMemory, deriveNodeGpuMemory } from "../../src/query/gpuMemory";
import { gpuMemoryAt, nodeGpuMemoryAt } from "../../src/query/gpuMemoryIndex";
import { deriveMetrics } from "../../src/query/metrics";
import { getMetricsIndex, METRICS_REWIND_WINDOW, metricsAt } from "../../src/query/metricsIndex";
import { derivePrefillDecode } from "../../src/query/prefillDecode";
import { prefillDecodeAt } from "../../src/query/prefillDecodeIndex";
import { isSyntheticProducer } from "../../src/recording/sobs";
import { eventPosition, getEventIndex } from "../../src/renderer/timelineModel";
import { deriveRequestLifecycles } from "../../src/replay/lifecycle";
import { isOrdered, isPureExtension, onPrefixExtended, type HistoryChange } from "../../src/replay/lookup";
import { compareEvents, findSequenceGaps, orderEvents } from "../../src/replay/order";
import { SessionStore } from "../../src/replay/session";
import { deriveTopology, getTopologyTimeline } from "../../src/topology";
import { makeEvent } from "../helpers";

// The live path after the storage change (obs-ux TODO "Root theme", ING-1,
// ING-2, ING-4): every index that follows the store's history must give the
// same answers as a from-scratch derivation after any mix of in-order batches,
// batches merged into the tail and retention drops, and the work per batch
// must be bounded by the batch, not by the history. Cost is asserted with
// counters (events indexed, history copies, rebuilds), not wall-clock.

type Events = readonly ObservatoryEvent[];

/** Deterministic pseudo-random numbers in [0, 1). */
function lcg(seed: number): () => number {
    let x = seed >>> 0;
    return () => {
        x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
        return x / 4294967296;
    };
}

/** A generated producer stream (requests, tokens, tools, device samples) under its own producer identity. */
function producerStream(count: number, seed: number, name: string, offsetNs: number): ObservatoryEvent[] {
    return ([...generateEvents(count, seed)] as ObservatoryEvent[]).map((e) => ({
        ...e,
        mono_ns: e.mono_ns + offsetNs,
        producer: { ...e.producer, name, node_id: `node-${name}` },
    }));
}

/** Execution-route, GPU and prefill/decode telemetry (the 3D fixtures), spread over [startNs, startNs + spanNs]. */
function backendStream(startNs: number, spanNs: number): ObservatoryEvent[] {
    const source = [...ollamaPoolFixture(), ...deepSyntheticFixture()];
    const step = Math.max(1, Math.floor(spanNs / source.length));
    return source.map((e, i) => ({ ...e, event_id: `backend-${i}-${e.event_id}`, mono_ns: startNs + i * step + 7 }));
}

/**
 * Wire order of several producers flushing independently: each delivers its
 * own events in order, usually the producer that is furthest behind goes
 * next (batches interleave near the tail), sometimes a random one (a batch
 * lands further back).
 */
function wireBatches(streams: readonly ObservatoryEvent[][], seed: number, maxBatch = 120): ObservatoryEvent[][] {
    const rand = lcg(seed);
    const next = streams.map(() => 0);
    const batches: ObservatoryEvent[][] = [];
    for (;;) {
        const open = streams.map((_, i) => i).filter((i) => next[i]! < streams[i]!.length);
        if (open.length === 0) {
            return batches;
        }
        let pick = open[0]!;
        if (rand() < 0.2) {
            pick = open[Math.floor(rand() * open.length)]!;
        } else {
            for (const i of open) {
                if (streams[i]![next[i]!]!.mono_ns < streams[pick]![next[pick]!]!.mono_ns) {
                    pick = i;
                }
            }
        }
        const size = 1 + Math.floor(rand() * maxBatch);
        batches.push(streams[pick]!.slice(next[pick]!, next[pick]! + size));
        next[pick] = next[pick]! + size;
    }
}

function expectedCapturePolicy(events: Events): string {
    const policies = new Set<string>();
    for (const e of events) {
        if ((e.event_type === "session.started" || e.event_type === "session.created") && typeof e.attributes.text_capture === "string") {
            policies.add(e.attributes.text_capture);
        }
    }
    return policies.size > 0 ? [...policies].join(",") : "unspecified";
}

const gapKey = (g: { stream: string; from: number }) => `${g.stream}|${String(g.from).padStart(12, "0")}`;

/**
 * Every per-array view of `events` (a store snapshot, current or still held by
 * a view) equals its derivation over `plain`, an unmarked copy of what the
 * snapshot held when it was taken.
 */
function expectArrayViewsMatch(events: Events, plain: ObservatoryEvent[], probe: number): void {
    expect(isOrdered(events)).toBe(true);
    expect(events).toHaveLength(plain.length);
    for (let i = 0; i < plain.length; i += 1) {
        if (events[i] !== plain[i]) {
            throw new Error(`snapshot changed at ${i}`);
        }
        if (i > 0 && compareEvents(plain[i - 1]!, plain[i]!) > 0) {
            throw new Error(`history out of replay order at ${i}`);
        }
    }
    expect(metricsAt(events)).toEqual(deriveMetrics(plain));
    const k = Math.floor(plain.length * probe);
    expect(metricsAt(events, k)).toEqual(deriveMetrics(plain.slice(0, k)));
    expect(prefillDecodeAt(events)).toEqual(derivePrefillDecode(plain));
    expect(prefillDecodeAt(events, k)).toEqual(derivePrefillDecode(plain.slice(0, k)));
    expect(executionRouteAt(events)).toEqual(deriveExecutionRoutes(plain));
    expect(gpuMemoryAt(events)).toEqual(deriveGpuMemory(plain));
    expect(nodeGpuMemoryAt(events)).toEqual(deriveNodeGpuMemory(plain));
    const index = getEventIndex(events);
    const reference = getEventIndex(plain);
    expect(index.originNs).toBe(reference.originNs);
    expect(index.durationNs).toBe(reference.durationNs);
    expect(index.rel).toEqual(reference.rel);
    expect(index.cls).toEqual(reference.cls);
    if (plain.length > 0) {
        for (const at of [0, k % plain.length, plain.length - 1]) {
            expect(eventPosition(index, plain[at]!.event_id)).toBe(at);
        }
        const selected = plain[k % plain.length]!;
        expect(relatedGroups(selected, events)).toEqual(relatedGroups(selected, plain));
    }
    expect(deriveRequestLifecycles(events)).toEqual(deriveRequestLifecycles(plain));
    expect(getTopologyTimeline(events).graphAt(null)).toEqual(deriveTopology(plain));
}

/** Every history-following view of the store equals its derivation over a plain (unmarked) copy. */
function expectViewsMatch(store: SessionStore, probe: number): void {
    const events = store.events;
    // An unmarked copy: every derivation below takes its from-scratch path.
    const plain = [...events];
    expect(store.eventCount).toBe(plain.length);
    expectArrayViewsMatch(events, plain, probe);
    expect([...store.gaps].sort((a, b) => gapKey(a).localeCompare(gapKey(b)))).toEqual(
        [...findSequenceGaps(plain)].sort((a, b) => gapKey(a).localeCompare(gapKey(b))),
    );
    expect(store.synthetic).toBe(plain.some((e) => isSyntheticProducer(e.producer)));
    expect(store.capturePolicy).toBe(expectedCapturePolicy(plain));
}

/** Events per generated producer in the parity tests (each check derives everything from scratch). */
const STREAM_EVENTS = 3000;
/** The parity tests compare ~10 derivations per check: generous on a loaded machine. */
const PARITY_TIMEOUT_MS = 60_000;

function threeProducers(): ObservatoryEvent[][] {
    const a = producerStream(STREAM_EVENTS, 11, "alpha", 0);
    const b = producerStream(STREAM_EVENTS, 12, "beta", 137);
    const spanNs = a[a.length - 1]!.mono_ns - a[0]!.mono_ns;
    return [a, b, backendStream(a[0]!.mono_ns, spanNs)];
}

/** One listener for the file: the registry has no removal. */
let onChange: ((previous: Events, next: Events, change: HistoryChange) => void) | null = null;
onPrefixExtended((previous, next, change) => onChange?.(previous, next, change));

describe("ING-1: history-following indexes equal a from-scratch derivation", () => {
    it("across in-order batches and batches merged into the tail (three producers)", () => {
        const streams = threeProducers();
        const wire = wireBatches(streams, 5);
        const store = new SessionStore();
        store.reset("live", "test");
        const rand = lcg(99);
        let merges = 0;
        onChange = (_previous, _next, change) => {
            merges += isPureExtension(change) ? 0 : 1;
        };
        for (const batch of wire) {
            store.append(batch);
            // Read (a render) after only some batches: both the copy-on-change
            // path and the in-place path between renders are exercised.
            if (rand() < 0.3) {
                expectViewsMatch(store, rand());
            }
        }
        onChange = null;
        expectViewsMatch(store, 0.5);
        expect(merges).toBeGreaterThan(20);
        expect(store.events.map((e) => e.event_id)).toEqual(orderEvents(wire.flat()).events.map((e) => e.event_id));
        // The metrics index followed the merges by rewinding, not by rebuilding each time.
        const metrics = getMetricsIndex(store.events);
        expect(metrics.rewinds).toBeGreaterThan(10);
        expect(metrics.rebuilds).toBeLessThan(metrics.rewinds);
    }, PARITY_TIMEOUT_MS);

    it("across retention drops (three producers, small window)", () => {
        const streams = threeProducers();
        const wire = wireBatches(streams, 6);
        const store = new SessionStore({ maxLiveEvents: 1000 });
        store.reset("live", "test");
        const rand = lcg(7);
        let drops = 0;
        onChange = (_previous, _next, change) => {
            drops += change.dropped > 0 ? 1 : 0;
        };
        for (const batch of wire) {
            store.append(batch);
            if (rand() < 0.3) {
                expectViewsMatch(store, rand());
            }
        }
        onChange = null;
        expectViewsMatch(store, 0.5);
        expect(drops).toBeGreaterThan(10);
        expect(store.droppedByRetention).toBeGreaterThan(STREAM_EVENTS);
        expect(store.eventCount).toBeLessThanOrEqual(1000);
    }, PARITY_TIMEOUT_MS);

    it("every change is reported with the prefix it left alone", () => {
        const wire = wireBatches(threeProducers(), 8, 60);
        const store = new SessionStore({ maxLiveEvents: 2000 });
        store.reset("live", "test");
        const rand = lcg(3);
        // What the history held after the previous change (a listener may copy without pinning a snapshot).
        let before: ObservatoryEvent[] = [];
        let reports = 0;
        let inPlace = 0;
        const kinds = { extension: 0, merge: 0, drop: 0 };
        onChange = (previous, next, change) => {
            reports += 1;
            inPlace += previous === next ? 1 : 0;
            expect(change.previousLength).toBe(before.length);
            expect(change.dropped).toBeGreaterThanOrEqual(0);
            expect(change.stable).toBeGreaterThanOrEqual(0);
            expect(change.stable).toBeLessThanOrEqual(next.length);
            expect(change.dropped + change.stable).toBeLessThanOrEqual(before.length);
            for (let i = 0; i < change.stable; i += 1) {
                if (next[i] !== before[i + change.dropped]) {
                    throw new Error(`stable prefix differs at ${i} (dropped ${change.dropped}, stable ${change.stable})`);
                }
            }
            if (isPureExtension(change)) {
                expect(next.length).toBeGreaterThan(before.length);
                kinds.extension += 1;
            } else if (change.dropped > 0) {
                kinds.drop += 1;
            } else {
                kinds.merge += 1;
            }
            before = [...next];
        };
        let changing = 0;
        for (const batch of wire) {
            const version = store.version;
            store.append(batch);
            changing += store.version !== version ? 1 : 0;
            if (rand() < 0.25) {
                // A consumer takes a snapshot: the next change must copy.
                expect(store.events.length).toBe(before.length);
            }
        }
        onChange = null;
        expect(reports).toBe(changing);
        expect(reports).toBeGreaterThan(100);
        expect(inPlace).toBeGreaterThan(0);
        expect(inPlace).toBeLessThan(reports);
        expect(kinds.extension).toBeGreaterThan(0);
        expect(kinds.merge).toBeGreaterThan(0);
        expect(kinds.drop).toBeGreaterThan(0);
    }, PARITY_TIMEOUT_MS);
});

describe("ING-2: a snapshot is immutable and copied once per read, not once per batch", () => {
    function ev(producer: string, i: number, monoNs: number): ObservatoryEvent {
        return makeEvent({ event_id: `${producer}-${i}`, sequence: i, mono_ns: monoNs, producer: { name: producer, version: "0.0.0", node_id: producer } });
    }

    it("a snapshot a view holds never changes (in-order, merged and evicting batches)", () => {
        const store = new SessionStore({ maxLiveEvents: 60 });
        store.reset("live", "u");
        store.append(Array.from({ length: 40 }, (_, i) => ev("p0", i, i * 1000)));
        const held = store.events;
        const copy = [...held];
        store.append([ev("p0", 40, 40_000)]);
        store.append([ev("p1", 0, 20_500), ev("p1", 1, 39_500)]);
        store.append(Array.from({ length: 30 }, (_, i) => ev("p0", 41 + i, (41 + i) * 1000)));
        expect(store.droppedByRetention).toBeGreaterThan(0);
        expect(held).toHaveLength(40);
        expect(held.every((e, i) => e === copy[i])).toBe(true);
        expect(store.events).not.toBe(held);
        // And a second snapshot taken later is a different array from the first.
        const later = store.events;
        store.append([ev("p0", 100, 100_000)]);
        expect(store.events).not.toBe(later);
        expect(later.at(-1)!.event_id).toBe("p0-70");
    });

    it("the same array is returned while nothing changes", () => {
        const store = new SessionStore();
        store.reset("live", "u");
        store.append([ev("p0", 0, 0), ev("p0", 1, 1000)]);
        expect(store.events).toBe(store.events);
    });

    it("copies the history once per read-then-change cycle, however many batches arrive", () => {
        const store = new SessionStore({ maxLiveEvents: 10_000_000 });
        store.reset("live", "u");
        const n = 100_000;
        store.append(Array.from({ length: n }, (_, i) => ev("p0", i, i * 1000)));
        // 400 batches from two producers (in-order and merged) with no read: no copy at all.
        let seq = n;
        for (let r = 0; r < 200; r += 1) {
            store.append(Array.from({ length: 50 }, () => ev("p0", seq, seq++ * 1000)));
            store.append(Array.from({ length: 10 }, (_, i) => ev("p1", r * 10 + i, (seq - 30 + i) * 1000 + 500)));
        }
        expect(store.historyCopies).toBe(0);
        expect(store.eventCount).toBe(n + 200 * 60);
        // 20 renders, each followed by 10 batches: 0 backing-array copies and
        // 20 O(1) snapshot detaches (not 200).
        for (let render = 0; render < 20; render += 1) {
            expect(store.events.length).toBe(store.eventCount);
            for (let b = 0; b < 10; b += 1) {
                store.append(Array.from({ length: 50 }, () => ev("p0", seq, seq++ * 1000)));
            }
        }
        expect(store.historyCopies).toBe(0);
        expect(store.snapshotDetaches).toBe(20);
        // version counts every change; reading it or eventCount does not pin a snapshot.
        const version = store.version;
        store.append([ev("p0", seq, seq * 1000)]);
        expect(store.version).toBe(version + 1);
        expect(store.eventCount).toBe(n + 200 * 60 + 20 * 10 * 50 + 1);
        store.append([ev("p0", seq + 1, (seq + 1) * 1000)]);
        expect(store.historyCopies).toBe(0);
        expect(store.snapshotDetaches).toBe(20);
    });
});

describe("a snapshot a view still holds keeps its own answers", () => {
    // The indexes are shared along the store's history. A view that kept an
    // older snapshot and derives from it after later changes must get that
    // snapshot's answers, and must not disturb what the current history gets.

    it.each([
        { how: "done in place", holdBeforeDrop: false },
        { how: "that copies", holdBeforeDrop: true },
    ])("metrics of a held snapshot after a retention drop $how", ({ holdBeforeDrop }) => {
        const all = [...generateEvents(3000, 5)] as ObservatoryEvent[];
        const store = new SessionStore({ maxLiveEvents: 1000 });
        store.reset("live", "test");
        store.append(all.slice(0, 900));
        const held = store.events;
        const plain = [...held];
        // The index is built for the held snapshot.
        expect(metricsAt(held)).toEqual(deriveMetrics(plain));
        // In-order: the store copies, and the index follows onto the copy.
        store.append(all.slice(900, 950));
        // The metrics index cannot follow a drop. While nobody holds the copy the drop is done in
        // place, under the index; when a view holds it too, the store drops from another copy.
        const heldCopy = holdBeforeDrop ? store.events : null;
        const plainCopy = heldCopy === null ? null : [...heldCopy];
        let dropped = 0;
        let dropInPlace = false;
        onChange = (previous, next, change) => {
            dropped = change.dropped;
            dropInPlace = previous === next;
        };
        store.append(all.slice(950, 1200));
        onChange = null;
        expect(dropped).toBeGreaterThan(0);
        expect(dropInPlace).toBe(!holdBeforeDrop);
        expect(held.every((e, i) => e === plain[i])).toBe(true);
        expect(metricsAt(held, 500)).toEqual(deriveMetrics(plain.slice(0, 500)));
        expect(metricsAt(held)).toEqual(deriveMetrics(plain));
        expectArrayViewsMatch(held, plain, 0.3);
        if (heldCopy !== null && plainCopy !== null) {
            expectArrayViewsMatch(heldCopy, plainCopy, 0.7);
        }
        expectViewsMatch(store, 0.5);
        expectArrayViewsMatch(held, plain, 0.6);
    });

    it.each([
        { how: "in place", holdBeforeMerge: false },
        { how: "into a copy", holdBeforeMerge: true },
    ])("lifecycles of the current history after a held snapshot is derived past a batch merged $how", ({ holdBeforeMerge }) => {
        const all = [...generateEvents(2000, 6)] as ObservatoryEvent[];
        const late = ([...generateEvents(40, 7)] as ObservatoryEvent[]).map((e, i) => ({
            ...e,
            event_id: `late-${i}`,
            producer: { ...e.producer, name: "late", node_id: "late" },
            mono_ns: all[1900]!.mono_ns + i + 1,
        }));
        const store = new SessionStore();
        store.reset("live", "test");
        store.append(all.slice(0, 1000));
        // The accumulator has read the first 1000 events.
        deriveRequestLifecycles(store.events);
        store.append(all.slice(1000, 1950));
        const held = store.events;
        const plain = [...held];
        store.append(all.slice(1950, 2000));
        const heldCopy = holdBeforeMerge ? store.events : null;
        const plainCopy = heldCopy === null ? null : [...heldCopy];
        // Merged at about 1900: after what the accumulator has read, before the end of `held`.
        const merges: HistoryChange[] = [];
        let mergedInPlace = false;
        onChange = (previous, next, change) => {
            merges.push(change);
            mergedInPlace = previous === next;
        };
        store.append(late);
        onChange = null;
        expect(merges).toHaveLength(1);
        expect(mergedInPlace).toBe(!holdBeforeMerge);
        expect(isPureExtension(merges[0]!)).toBe(false);
        expect(merges[0]!.dropped).toBe(0);
        expect(merges[0]!.stable).toBeGreaterThan(1000);
        expect(merges[0]!.stable).toBeLessThan(held.length);
        // The stale holder first, then the current history.
        expect(deriveRequestLifecycles(held)).toEqual(deriveRequestLifecycles(plain));
        const current = store.events;
        expect(current).toHaveLength(2040);
        expect(deriveRequestLifecycles(current)).toEqual(deriveRequestLifecycles([...current]));
        expect(deriveRequestLifecycles(held)).toEqual(deriveRequestLifecycles(plain));
        if (heldCopy !== null && plainCopy !== null) {
            expect(deriveRequestLifecycles(heldCopy)).toEqual(deriveRequestLifecycles(plainCopy));
        }
        // More of the same session: the current history keeps following.
        store.append(all.slice(0, 2000).map((e, i) => ({ ...e, event_id: `more-${i}`, mono_ns: e.mono_ns + 60_000_000_000 })).slice(0, 300));
        expect(store.requestLifecycles).toEqual(deriveRequestLifecycles([...store.events]));
        expect(deriveRequestLifecycles(held)).toEqual(deriveRequestLifecycles(plain));
        expectArrayViewsMatch(held, plain, 0.4);
        expectViewsMatch(store, 0.5);
    });

    /**
     * Views take snapshots at random points; some derive from them at once,
     * some only later, after in-order batches, merged batches and drops.
     * Returns how many times a held snapshot was derived from after a change.
     */
    function deriveFromHeldSnapshots(store: SessionStore, wire: readonly ObservatoryEvent[][], seed: number): number {
        const rand = lcg(seed);
        const held: { events: Events; plain: ObservatoryEvent[]; version: number }[] = [];
        let staleChecks = 0;
        for (const batch of wire) {
            store.append(batch);
            const r = rand();
            if (r < 0.25) {
                const events = store.events;
                const plain = [...events];
                if (rand() < 0.6) {
                    expectArrayViewsMatch(events, plain, rand());
                }
                held.push({ events, plain, version: store.version });
                if (held.length > 4) {
                    held.shift();
                }
            } else if (r < 0.45 && held.length > 0) {
                const h = held[Math.floor(rand() * held.length)]!;
                staleChecks += h.version !== store.version ? 1 : 0;
                expectArrayViewsMatch(h.events, h.plain, rand());
                // What the stale holder did must not reach the current history's answers.
                if (rand() < 0.6) {
                    expectViewsMatch(store, rand());
                }
            }
        }
        for (const h of held) {
            expectArrayViewsMatch(h.events, h.plain, 0.5);
        }
        expectViewsMatch(store, 0.5);
        return staleChecks;
    }

    it("across in-order batches and batches merged into the tail (three producers)", () => {
        const wire = wireBatches(threeProducers(), 21);
        const store = new SessionStore();
        store.reset("live", "test");
        let merges = 0;
        onChange = (_previous, _next, change) => {
            merges += isPureExtension(change) ? 0 : 1;
        };
        const staleChecks = deriveFromHeldSnapshots(store, wire, 17);
        onChange = null;
        expect(merges).toBeGreaterThan(20);
        expect(staleChecks).toBeGreaterThan(10);
    }, PARITY_TIMEOUT_MS);

    it("across retention drops (three producers, small window)", () => {
        // Small batches: several in-order ones between two reads, so drops are often done in place
        // while an older snapshot still shares the indexes.
        const wire = wireBatches(threeProducers(), 25, 40);
        const store = new SessionStore({ maxLiveEvents: 1000 });
        store.reset("live", "test");
        let drops = 0;
        let dropsInPlace = 0;
        onChange = (previous, next, change) => {
            drops += change.dropped > 0 ? 1 : 0;
            dropsInPlace += change.dropped > 0 && previous === next ? 1 : 0;
        };
        const staleChecks = deriveFromHeldSnapshots(store, wire, 105);
        onChange = null;
        expect(drops).toBeGreaterThan(10);
        expect(dropsInPlace).toBeGreaterThan(0);
        expect(staleChecks).toBeGreaterThan(10);
    }, PARITY_TIMEOUT_MS);
});

describe("ING-1: per-batch index work is bounded by the batch, not by the history", () => {
    /**
     * A live session of `history` events from one producer, then `rounds` of:
     * an in-order batch, a batch of a second producer that lands among events
     * the previous render already showed, and a render. Returns the most
     * events the metrics index indexed for one render, and its counters.
     */
    function interleavedLive(history: number, rounds: number) {
        const primary = [...generateEvents(history + rounds * 50, 21)] as ObservatoryEvent[];
        const secondary = producerStream(rounds * 20 + 2, 22, "second", 0);
        const store = new SessionStore({ maxLiveEvents: 10_000_000 });
        store.reset("live", "test");
        for (let from = 0; from < history; from += 25_000) {
            store.append(primary.slice(from, Math.min(history, from + 25_000)));
        }
        const index = getMetricsIndex(store.events);
        metricsAt(store.events);
        const built = index.indexedEvents;
        expect(built).toBe(history);
        const copiesBefore = store.historyCopies;
        let worst = 0;
        let total = 0;
        for (let r = 0; r < rounds; r += 1) {
            const at = history + r * 50;
            store.append(primary.slice(at, at + 50));
            // Twenty events of the second producer, timed 30 events before the batch above:
            // inside what the index had already read at the last render.
            const anchor = primary[at - 30]!.mono_ns;
            store.append(secondary.slice(1 + r * 20, 1 + (r + 1) * 20).map((e, i) => ({ ...e, mono_ns: anchor + i * 3 + 1 })));
            const before = index.indexedEvents;
            const events = store.events;
            metricsAt(events);
            // The same index followed the history: no new one was built for the new array.
            expect(getMetricsIndex(events)).toBe(index);
            const work = index.indexedEvents - before;
            worst = Math.max(worst, work);
            total += work;
        }
        expect(store.eventCount).toBe(history + rounds * 70);
        expect(metricsAt(store.events)).toEqual(deriveMetrics([...store.events]));
        return { worst, total, rebuilds: index.rebuilds, rewinds: index.rewinds, copies: store.historyCopies - copiesBefore };
    }

    it("at 100k and 250k events, with a second producer interleaving near the tail", () => {
        const rounds = 60;
        const small = interleavedLive(100_000, rounds);
        const large = interleavedLive(250_000, rounds);
        for (const run of [small, large]) {
            // Every merge was followed by rewinding to it, never by rebuilding.
            expect(run.rebuilds).toBe(0);
            expect(run.rewinds).toBe(rounds);
            // One history copy per render.
            expect(run.copies).toBe(rounds);
            // Per render: the 70 new events plus the ~30 they interleave with.
            expect(run.worst).toBeLessThanOrEqual(200);
        }
        // Sub-linear: 2.5 times the history, the same work per batch (within 10%).
        expect(large.total).toBeLessThanOrEqual(small.total * 1.1);
    }, PARITY_TIMEOUT_MS);

    it("a prefix queried before a merge is not answered from the stale memo after it", () => {
        const primary = [...generateEvents(4000, 51)] as ObservatoryEvent[];
        const store = new SessionStore();
        store.reset("live", "test");
        store.append(primary.slice(0, 3000));
        const n = store.eventCount;
        const beforeFull = metricsAt(store.events);
        const beforeMid = metricsAt(store.events, n - 100);
        // Requests of a second producer land 40 events before the tail: the first
        // `n` events of the history are no longer the ones the memo answered for.
        const late = producerStream(60, 52, "late", 0).map((e, i) => ({ ...e, mono_ns: primary[2960]!.mono_ns + i + 1 }));
        store.append(late);
        const events = store.events;
        const plain = [...events];
        expect(metricsAt(events, n)).toEqual(deriveMetrics(plain.slice(0, n)));
        expect(metricsAt(events, n)).not.toEqual(beforeFull);
        // A prefix that ends before the merge is unchanged and still served.
        expect(metricsAt(events, n - 100)).toEqual(beforeMid);
        expect(metricsAt(events, n - 100)).toEqual(deriveMetrics(plain.slice(0, n - 100)));
        expect(getMetricsIndex(events).rewinds).toBe(1);
    });

    it("a batch older than the rewind window rebuilds once and stays correct", () => {
        const primary = [...generateEvents(3 * METRICS_REWIND_WINDOW, 31)] as ObservatoryEvent[];
        const store = new SessionStore({ maxLiveEvents: 10_000_000 });
        store.reset("live", "test");
        const index = getMetricsIndex(store.events);
        for (let from = 0; from < primary.length; from += 1000) {
            store.append(primary.slice(from, from + 1000));
            metricsAt(store.events);
        }
        expect(getMetricsIndex(store.events)).toBe(index);
        const late = producerStream(40, 32, "late", 0).map((e, i) => ({ ...e, mono_ns: primary[100]!.mono_ns + i + 1 }));
        const rebuilds = index.rebuilds;
        store.append(late);
        expect(metricsAt(store.events)).toEqual(deriveMetrics([...store.events]));
        expect(getMetricsIndex(store.events)).toBe(index);
        expect(index.rebuilds).toBe(rebuilds + 1);
        // A batch at the tail afterwards is a rewind again.
        const rewinds = index.rewinds;
        const tail = producerStream(40, 33, "tail", 0).map((e, i) => ({ ...e, mono_ns: primary[primary.length - 5]!.mono_ns + i + 1 }));
        store.append(tail);
        expect(metricsAt(store.events)).toEqual(deriveMetrics([...store.events]));
        expect(index.rewinds).toBe(rewinds + 1);
        expect(index.rebuilds).toBe(rebuilds + 1);
    }, PARITY_TIMEOUT_MS);

    it("retention drops are amortised: at most one per tenth of the window", () => {
        const cap = 20_000;
        const fed = 120_000;
        const primary = [...generateEvents(fed, 41)] as ObservatoryEvent[];
        const store = new SessionStore({ maxLiveEvents: cap });
        store.reset("live", "test");
        let drops = 0;
        onChange = (_previous, _next, change) => {
            drops += change.dropped > 0 ? 1 : 0;
        };
        for (let from = 0; from < fed; from += 250) {
            store.append(primary.slice(from, from + 250));
            metricsAt(store.events);
        }
        onChange = null;
        expect(drops).toBeGreaterThan(0);
        expect(drops).toBeLessThanOrEqual(Math.ceil((fed - cap) / (cap * 0.1)) + 1);
        expect(metricsAt(store.events)).toEqual(deriveMetrics([...store.events]));
    }, PARITY_TIMEOUT_MS);
});

describe("ING-4: retention watermarks are per producer", () => {
    function ev(producer: string, i: number, monoNs: number): ObservatoryEvent {
        return makeEvent({ event_id: `${producer}-${i}`, sequence: i, mono_ns: monoNs, producer: { name: producer, version: "0.0.0", node_id: producer } });
    }

    it("a replay of evicted events is dropped for each producer, and counted", () => {
        const store = new SessionStore({ maxLiveEvents: 20 });
        store.reset("live", "u");
        const a = Array.from({ length: 30 }, (_, i) => ev("a", i, i * 1000));
        const b = Array.from({ length: 30 }, (_, i) => ev("b", i, i * 1000 + 500));
        for (let i = 0; i < 30; i += 5) {
            store.append(a.slice(i, i + 5));
            store.append(b.slice(i, i + 5));
        }
        const dropped = store.droppedByRetention;
        expect(dropped).toBe(60 - store.eventCount);
        const retained = new Set(store.events.map((e) => e.event_id));
        const evictedA = a.filter((e) => !retained.has(e.event_id));
        const evictedB = b.filter((e) => !retained.has(e.event_id));
        expect(evictedA.length).toBeGreaterThan(0);
        expect(evictedB.length).toBeGreaterThan(0);
        // A reconnect replays both producers from the start.
        const before = store.events.map((e) => e.event_id);
        const duplicates = store.duplicates;
        store.append(a);
        store.append(b);
        expect(store.events.map((e) => e.event_id)).toEqual(before);
        expect(store.droppedByRetention).toBe(dropped + evictedA.length + evictedB.length);
        expect(store.duplicates).toBe(duplicates + 60 - evictedA.length - evictedB.length);
    });

    it("a producer on another clock keeps arriving after the first one's events were evicted", () => {
        const store = new SessionStore({ maxLiveEvents: 50 });
        store.reset("live", "u");
        // Host A has been up for a long time; host B just booted.
        const far = 5_000_000_000_000;
        let kept = 0;
        for (let round = 0; round < 40; round += 1) {
            store.append(Array.from({ length: 10 }, (_, i) => ev("a", round * 10 + i, far + (round * 10 + i) * 1000)));
            store.append([ev("b", round, 1000 + round)]);
            kept += store.events.some((e) => e.event_id === `b-${round}`) ? 1 : 0;
        }
        // Every one of B's events was admitted when it arrived. With one global
        // watermark all of them after A's first eviction were dropped as "older
        // than retention". (B's event is the oldest in replay order, so the next
        // drop takes it: that is retention working, not the watermark.)
        expect(kept).toBe(40);
        const order = store.events.map((e) => e.mono_ns);
        expect(order).toEqual([...order].sort((x, y) => x - y));
    });

    it("an event at or before its own producer's watermark stays dropped", () => {
        const store = new SessionStore({ maxLiveEvents: 10 });
        store.reset("live", "u");
        store.append(Array.from({ length: 30 }, (_, i) => ev("a", i, i * 1000)));
        const first = store.events[0]!;
        const dropped = store.droppedByRetention;
        // Older than the last event evicted from "a" (which is 1000 ns before `first`).
        store.append([ev("a", 1000, first.mono_ns - 2000)]);
        expect(store.events[0]).toBe(first);
        expect(store.droppedByRetention).toBe(dropped + 1);
        // Another producer's event at that same time is new history, not a replay.
        store.append([ev("b", 0, first.mono_ns - 2000)]);
        expect(store.events[0]!.event_id).toBe("b-0");
        expect(store.droppedByRetention).toBe(dropped + 1);
    });
});
