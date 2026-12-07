import { describe, expect, it } from "vitest";
import type { ObservatoryEvent } from "../src/protocol/events";
import type { RejectedLine } from "../src/recording/ndjson";
import { findSequenceGaps, orderEvents } from "../src/replay/order";
import { SessionStore } from "../src/replay/session";
import { sequenceGapNotice } from "../src/renderer/statusChrome";
import { makeEvent } from "./helpers";

function ev(i: number, extra: Partial<ObservatoryEvent> = {}): ObservatoryEvent {
    return makeEvent({ event_id: `e${i}`, sequence: i, mono_ns: i * 1000, ...extra });
}

/** Deterministic shuffle (LCG) so the test does not depend on Math.random. */
function shuffled<T>(items: readonly T[], seed = 7): T[] {
    const out = [...items];
    let x = seed;
    for (let i = out.length - 1; i > 0; i -= 1) {
        x = (x * 1103515245 + 12345) % 2147483648;
        const j = x % (i + 1);
        [out[i], out[j]] = [out[j]!, out[i]!];
    }
    return out;
}

describe("live SessionStore retention", () => {
    it("bounds a live session and says how many older events it dropped", () => {
        const store = new SessionStore({ maxLiveEvents: 1000 });
        store.reset("live", "http://127.0.0.1:1/events");
        for (let b = 0; b < 30; b += 1) {
            store.append(Array.from({ length: 100 }, (_, i) => ev(b * 100 + i)));
        }
        expect(store.events.length).toBeLessThanOrEqual(1000);
        expect(store.droppedByRetention).toBe(3000 - store.events.length);
        expect(store.droppedByRetention).toBeGreaterThan(0);
        // The newest events are kept, in order.
        expect(store.events.at(-1)!.event_id).toBe("e2999");
        const seqs = store.events.map((e) => e.sequence);
        expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
        // Retention is not telemetry loss: no sequence gap is invented.
        expect(store.gaps).toEqual([]);
        // The viewer is told, with the count.
        expect(store.retentionNotice).toContain(`${store.droppedByRetention} older live event(s) dropped`);
    });

    it("drops (and counts) a late event older than the retained window instead of re-inserting it", () => {
        const store = new SessionStore({ maxLiveEvents: 10 });
        store.reset("live", "u");
        store.append(Array.from({ length: 20 }, (_, i) => ev(i)));
        const before = store.droppedByRetention;
        store.append([ev(0, { event_id: "late-old" })]);
        expect(store.events.some((e) => e.event_id === "late-old")).toBe(false);
        expect(store.droppedByRetention).toBe(before + 1);
    });

    it("bounds gap history to retained live events after repeated sequence skips", () => {
        const store = new SessionStore({ maxLiveEvents: 10 });
        store.reset("live", "u");
        for (let i = 0; i < 100; i += 1) {
            store.append([ev(i * 2)]);
        }
        expect(store.droppedByRetention).toBeGreaterThan(0);
        expect(store.gaps).toEqual(findSequenceGaps(store.events));
        expect(store.gaps.length).toBeLessThan(store.maxLiveEvents);
    });

    it("forgets gaps from streams with no retained live events", () => {
        const store = new SessionStore({ maxLiveEvents: 10 });
        store.reset("live", "u");
        for (let i = 0; i < 20; i += 1) {
            const producer = { name: `producer-${i}`, version: "1", node_id: "n" };
            store.append([ev(i * 2, { producer }), ev(i * 2 + 1, { producer, sequence: i * 2 + 2 })]);
        }
        expect(store.gaps).toEqual(findSequenceGaps(store.events));
    });

    it("keeps every event of a loaded recording", () => {
        const store = new SessionStore({ maxLiveEvents: 10 });
        store.reset("file", "rec.sobs");
        store.append(Array.from({ length: 50 }, (_, i) => ev(i)));
        expect(store.events).toHaveLength(50);
        expect(store.droppedByRetention).toBe(0);
        expect(store.retentionNotice).toBeNull();
    });

    it("caps kept rejected lines for a live session and bounds raw previews", () => {
        const store = new SessionStore({ maxLiveEvents: 10 });
        store.reset("live", "u");
        const bigRaw = "x".repeat(50_000);
        const lines: RejectedLine[] = Array.from({ length: 5000 }, (_, i) => ({ line: i + 1, reason: "bad", raw: i === 0 ? bigRaw : "" }));
        store.addRejected(lines);
        store.addRejected(lines);
        expect(store.rejected.length).toBeLessThanOrEqual(1000);
        expect(store.rejectedCount).toBe(10_000);
        expect(store.rejected[0]!.line).toBe(1);
        expect(store.rejected[0]!.raw.length).toBeLessThanOrEqual(256);
    });

    it("caps kept rejected lines for a loaded file too, keeps the first N and counts them all", () => {
        const store = new SessionStore();
        store.reset("file", "rec.sobs");
        const lines: RejectedLine[] = Array.from({ length: 2500 }, (_, i) => ({ line: i + 1, reason: "bad", raw: "r" }));
        store.addRejected(lines);
        expect(store.rejected).toHaveLength(1000);
        expect(store.rejected[0]!.line).toBe(1);
        expect(store.rejected[999]!.line).toBe(1000);
        expect(store.rejectedCount).toBe(2500);
    });

    it("evicts oldest live events when maxLiveBytes is exceeded even under maxLiveEvents", () => {
        const store = new SessionStore({ maxLiveEvents: 1000, maxLiveBytes: 20_000 });
        store.reset("live", "http://127.0.0.1:11437/events");
        for (let i = 0; i < 15; i += 1) {
            store.append([ev(i, { attributes: { payload: "p".repeat(1500) } })]);
        }
        expect(store.retainedBytes).toBeLessThanOrEqual(20_000);
        expect(store.events.length).toBeLessThan(15);
        expect(store.droppedByRetention).toBe(15 - store.events.length);
        expect(store.events.at(-1)!.event_id).toBe("e14");
        expect(store.retentionNotice).toContain(`${store.droppedByRetention} older live event(s) dropped`);
    });

    it("handles a single oversized live event exceeding maxLiveBytes and retains strict ordering watermark", () => {
        const store = new SessionStore({ maxLiveEvents: 100, maxLiveBytes: 1000 });
        store.reset("live", "http://127.0.0.1:11437/events");
        store.append([ev(10, { attributes: { payload: "x".repeat(1200) } })]);
        expect(store.events).toEqual([]);
        expect(store.retainedBytes).toBe(0);
        expect(store.droppedByRetention).toBe(1);
        // Earlier events remain rejected by the eviction watermark; newer small events are retained.
        store.append([ev(9, { event_id: "older-than-evicted" }), ev(11, { event_id: "small-new" })]);
        expect(store.events.map((e) => e.event_id)).toEqual(["small-new"]);
        expect(store.droppedByRetention).toBe(2);
    });
});

describe("live SessionStore incremental ordering", () => {
    it("matches orderEvents for out-of-order, duplicated batches", () => {
        const all: ObservatoryEvent[] = [];
        for (let i = 0; i < 3000; i += 1) {
            // Two streams, some equal timestamps, and holes in the sequences.
            if (i % 97 === 5) {
                continue;
            }
            all.push(ev(i, { mono_ns: Math.floor(i / 3) * 1000, producer: { name: i % 2 ? "a" : "b", version: "1", node_id: "n" } }));
        }
        const wire = shuffled([...all, ...all.slice(100, 400)]);
        const store = new SessionStore();
        store.reset("live", "u");
        for (let i = 0; i < wire.length; i += 137) {
            store.append(wire.slice(i, i + 137));
        }
        const expected = orderEvents(wire);
        expect(store.events.map((e) => e.event_id)).toEqual(expected.events.map((e) => e.event_id));
        expect(store.duplicates).toBe(expected.duplicates);
        const byKey = (g: { stream: string; from: number }) => `${g.stream}|${String(g.from).padStart(8, "0")}`;
        expect([...store.gaps].sort((x, y) => byKey(x).localeCompare(byKey(y)))).toEqual(
            [...findSequenceGaps(expected.events)].sort((x, y) => byKey(x).localeCompare(byKey(y))),
        );
    });

    it("does not re-sort the whole history for each in-order batch", () => {
        const store = new SessionStore({ maxLiveEvents: 1_000_000 });
        store.reset("live", "u");
        const started = performance.now();
        for (let b = 0; b < 400; b += 1) {
            store.append(Array.from({ length: 1000 }, (_, i) => ev(b * 1000 + i)));
        }
        const elapsed = performance.now() - started;
        expect(store.events).toHaveLength(400_000);
        // Re-sorting 400 growing histories is ~80M comparisons (many seconds).
        expect(elapsed).toBeLessThan(4000);
    });
});

describe("live SessionStore array identity", () => {
    it("replaces events on every append (views cache per array identity)", () => {
        const store = new SessionStore({ maxLiveEvents: 50 });
        store.reset("live", "u");
        store.append([ev(1)]);
        const first = store.events;
        store.append([ev(2)]);
        expect(store.events).not.toBe(first);
        expect(first.map((e) => e.event_id)).toEqual(["e1"]);
        const second = store.events;
        store.append([ev(0, { event_id: "early", mono_ns: 500 })]);
        expect(store.events).not.toBe(second);
        expect(second).toHaveLength(2);
        store.append(Array.from({ length: 60 }, (_, i) => ev(10 + i)));
        expect(store.events.length).toBeLessThanOrEqual(50);
    });
});

describe("SessionStore sequence gap scaling and bounds (M09-07)", () => {
    it("bounds per-stream tracked gaps and avoids O(N^2) shifts on descending and interior-split sequences", () => {
        // Small out-of-order descending + interior-split workload must remain exact vs findSequenceGaps.
        const smallStore = new SessionStore();
        smallStore.reset("file", "small-desc.sobs");
        const smallEvents: ObservatoryEvent[] = [];
        for (let i = 0; i < 200; i += 1) {
            smallEvents.push(ev(i, { event_id: `sd-${i}`, mono_ns: i * 1000, sequence: (200 - i) * 2 }));
        }
        // Fill some interior gaps out of order.
        for (let i = 0; i < 50; i += 1) {
            smallEvents.push(ev(200 + i, { event_id: `si-${i}`, mono_ns: (200 + i) * 1000, sequence: i * 4 + 3 }));
        }
        smallStore.append(smallEvents);
        expect(smallStore.gaps).toEqual(findSequenceGaps(smallStore.events));

        // Large descending gapped stream (increasing mono_ns, descending even sequences) must stay bounded and fast.
        const n = 20_000;
        const descEvents: ObservatoryEvent[] = Array.from({ length: n }, (_, i) =>
            ev(i, { event_id: `d-${i}`, mono_ns: i * 1000, sequence: (n - i) * 2 }),
        );
        const descStore = new SessionStore();
        descStore.reset("file", "desc.sobs");
        descStore.append(descEvents);
        expect(descStore.gaps.length).toBeLessThanOrEqual(4096);
        expect(descStore.gaps.length).toBeGreaterThan(0);
        // The cut is reported, and the warning text says its numbers are lower bounds.
        expect(smallStore.gapsTruncated).toBe(false);
        expect(sequenceGapNotice(smallStore)).toMatch(/^\d+ sequence number\(s\) missing across \d+ gap\(s\): possible dropped telemetry$/);
        expect(descStore.gaps).toHaveLength(4096);
        expect(descStore.gapsTruncated).toBe(true);
        expect(sequenceGapNotice(descStore)).toBe(
            "at least 4096 sequence number(s) missing across at least 4096 gap(s) (only the first 4096 gaps of a stream are counted): possible dropped telemetry",
        );
        expect(sequenceGapNotice(new SessionStore())).toBeNull();
        // Reported gaps are sorted ascending and disjoint.
        for (let i = 1; i < descStore.gaps.length; i += 1) {
            expect(descStore.gaps[i]!.from).toBeGreaterThan(descStore.gaps[i - 1]!.to);
        }

        // Large interior-split stream (0, 2*n, then 2, 4, 6, ... splitting gap[0] repeatedly).
        const splitEvents: ObservatoryEvent[] = [
            ev(0, { event_id: "sp-lo", mono_ns: 0, sequence: 0 }),
            ev(1, { event_id: "sp-hi", mono_ns: 1000, sequence: n * 2 }),
            ...Array.from({ length: n - 2 }, (_, i) =>
                ev(i + 2, { event_id: `sp-${i}`, mono_ns: (i + 2) * 1000, sequence: (i + 1) * 2 }),
            ),
        ];
        const splitStore = new SessionStore();
        splitStore.reset("file", "split.sobs");
        splitStore.append(splitEvents);
        expect(splitStore.gaps.length).toBeLessThanOrEqual(4096);
        expect(splitStore.gaps[0]).toMatchObject({ from: 1, to: 1 });

        // Live retention eviction over descending gapped sequences stays bounded and matches retained window up to cap.
        const liveStore = new SessionStore({ maxLiveEvents: 6000 });
        liveStore.reset("live", "http://127.0.0.1:11437/events");
        for (let b = 0; b < 8; b += 1) {
            const batch = Array.from({ length: 1000 }, (_, j) => {
                const idx = b * 1000 + j;
                return ev(idx, { event_id: `ld-${idx}`, mono_ns: idx * 1000, sequence: (20_000 - idx) * 2 });
            });
            liveStore.append(batch);
        }
        expect(liveStore.droppedByRetention).toBeGreaterThan(0);
        expect(liveStore.gaps.length).toBeLessThanOrEqual(4096);
        expect(liveStore.gaps.length).toBeGreaterThan(0);
    });
});
