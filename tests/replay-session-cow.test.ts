import { deepStrictEqual } from "node:assert/strict";
import { describe, expect, it } from "vitest";
import type { ObservatoryEvent } from "../src/protocol/events";
import { estimateEventBytes } from "../src/protocol/size";
import { isOrdered, isPureExtension, onPrefixExtended, type HistoryChange } from "../src/replay/lookup";
import { SessionStore, snapshotBacking } from "../src/replay/session";
import { buildHistoryFresh, updateHistory, type HistoryState } from "../src/xray3d/history";
import { makeEvent } from "./helpers";

const MODEL = { key: "xr-cow#1", hardFaultTracing: "on", layerCount: 4 } as const;

function ev(id: string, seq: number, monoNs: number, producer = "p0", extra: Partial<ObservatoryEvent> = {}): ObservatoryEvent {
    return makeEvent({
        event_id: id,
        sequence: seq,
        mono_ns: monoNs,
        producer: { name: producer, version: "0.2.0", node_id: "node-cow", instance_id: "xr-cow", role: "system", synthetic: true, stream: "samples" },
        ...extra,
    });
}

function xrayTick(t: number, totals: number[]): ObservatoryEvent[] {
    const hard = t % 5 === 0 ? 1 : 0;
    if (hard) totals[t % 4]! += 1;
    const sum = totals.reduce((a, b) => a + b, 0);
    return [
        ev(`r-${t}`, t * 2, t * 1000 + 10, "sonder-xray", {
            event_type: "xray.residency.sample",
            attributes: { model: "cow", model_file: "cow.gguf", mapping: 1, layer_count: 4, layer_bucket: 1, layers: [0.25, 0.5, 0.75, 1] },
        }),
        ev(`f-${t}`, t * 2 + 1, t * 1000 + 20, "sonder-xray", {
            event_type: "xray.faults.sample",
            attributes: { model: "cow", model_file: "cow.gguf", mapping: 1, hard_faults: hard, hard_faults_total: sum, layer_bucket: 1, layers_total: totals.slice() },
        }),
    ];
}

describe("SessionStore append-only snapshot view (no O(N) clone on pure append)", () => {
    it("preserves exact snapshot immutability, array semantics, and identity across pure appends and no-op appends", () => {
        const store = new SessionStore({ maxLiveEvents: 10_000 });
        store.reset("live", "cow-imm");

        const s0 = store.events;
        expect(Array.isArray(s0)).toBe(true);
        expect(s0).toHaveLength(0);
        expect(isOrdered(s0)).toBe(true);
        expect(store.events).toBe(s0);

        const e0 = ev("e0", 0, 1000);
        const e1 = ev("e1", 1, 2000);
        store.append([e0, e1]);
        const s1 = store.events;
        expect(s1).not.toBe(s0);
        expect(store.events).toBe(s1);
        expect(isOrdered(s1)).toBe(true);
        expect(s0).toHaveLength(0);
        expect(s0[0]).toBeUndefined();
        expect(0 in s0).toBe(false);

        // No-op append (empty and duplicate) must preserve snapshot identity.
        store.append([]);
        store.append([e0]);
        expect(store.events).toBe(s1);

        const e2 = ev("e2", 2, 3000);
        const e3 = ev("e3", 3, 4000);
        store.append([e2, e3]);
        const s2 = store.events;
        expect(s2).not.toBe(s1);
        expect(store.historyCopies).toBe(0);
        expect(store.snapshotDetaches).toBe(2);

        // Held s1 must never expose e2/e3 via any read surface (and events are cloned & frozen for OBS-01).
        expect(s1).toHaveLength(2);
        expect(s1[0]).toEqual(e0);
        expect(s1[1]).toEqual(e1);
        expect(Object.isFrozen(s1[0])).toBe(true);
        expect(Object.isFrozen(s1[1])).toBe(true);
        expect(s1[2]).toBeUndefined();
        expect(2 in s1).toBe(false);
        expect(1 in s1).toBe(true);
        expect("01" in s1).toBe(false);
        expect(s1.at(-1)).toEqual(e1);
        expect(Object.keys(s1)).toEqual(["0", "1"]);
        expect(s1.map((e) => e.event_id)).toEqual(["e0", "e1"]);
        expect([...s1]).toEqual([e0, e1]);
        expect(s1.concat([e2]).map((e) => e.event_id)).toEqual(["e0", "e1", "e2"]);
        expect(JSON.parse(JSON.stringify(s1)).map((e: ObservatoryEvent) => e.event_id)).toEqual(["e0", "e1"]);
        deepStrictEqual(s1, [e0, e1]);
        deepStrictEqual(s2, [e0, e1, e2, e3]);

        // Slice edge cases & detached .call()
        expect(s2.slice()).toEqual([e0, e1, e2, e3]);
        expect(s2.slice(-2)).toEqual([e2, e3]);
        expect(s2.slice(1, 3)).toEqual([e1, e2]);
        expect(s2.slice(3, 1)).toEqual([]);
        expect(s2.slice(Number.NaN, 1)).toEqual([e0]);
        expect(s2.slice(Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY)).toEqual([e0, e1, e2, e3]);
        expect(s2.slice.call([10, 20, 30], 1, 3)).toEqual([20, 30]);
        expect(Array.prototype.slice.call(s1, 0, 2)).toEqual([e0, e1]);

        // Mutation attempts fail closed.
        expect(() => (s1 as ObservatoryEvent[]).push(e3)).toThrow(TypeError);
        expect(() => {
            (s1 as ObservatoryEvent[])[0] = e3;
        }).toThrow(TypeError);
        expect(() => {
            delete (s1 as unknown as Record<string, unknown>)["0"];
        }).toThrow(TypeError);
        expect(() => {
            (s1 as ObservatoryEvent[]).length = 0;
        }).toThrow(TypeError);
        expect(() => Object.defineProperty(s1, "extra", { value: 1 })).toThrow(TypeError);
        expect(() => Object.setPrototypeOf(s1, null)).toThrow(TypeError);
        expect(() => Object.preventExtensions(s1)).toThrow(TypeError);
        expect(() => Object.freeze(s1)).toThrow(TypeError);
        expect(s1).toEqual([e0, e1]);
    });

    it("performs zero O(N) backing array copies across 1,000 live read-after-append cycles", () => {
        const store = new SessionStore({ maxLiveEvents: 100_000 });
        store.reset("live", "cow-zero-copy");
        const snaps: ObservatoryEvent[][] = [];
        for (let t = 0; t < 1_000; t += 1) {
            store.append([ev(`a-${t}`, t * 2, t * 1000), ev(`b-${t}`, t * 2 + 1, t * 1000 + 10)]);
            const snap = store.events;
            if (t % 250 === 0 || t === 999) {
                snaps.push(snap);
            }
        }
        expect(store.eventCount).toBe(2_000);
        expect(store.historyCopies).toBe(0);
        expect(store.snapshotDetaches).toBe(999);
        expect(snaps[0]).toHaveLength(2);
        expect(snaps[1]).toHaveLength(502);
        expect(snaps[2]).toHaveLength(1002);
        expect(snaps[3]).toHaveLength(1502);
        expect(snaps[4]).toHaveLength(2000);

        // Unread batches between reads coalesce without detaching or copying.
        const detachesBefore = store.snapshotDetaches;
        for (let b = 0; b < 10; b += 1) {
            store.append([ev(`u-${b}`, 5000 + b, 5_000_000 + b * 10)]);
        }
        expect(store.historyCopies).toBe(0);
        expect(store.snapshotDetaches).toBe(detachesBefore + 1);
        expect(store.events).toHaveLength(2_010);
    });

    it("isolates held snapshots on front/mid out-of-order merges, in-place and copied retention drops, oversized event, and reset", () => {
        const store = new SessionStore({ maxLiveEvents: 40 });
        store.reset("live", "cow-alias");

        store.append(Array.from({ length: 20 }, (_, i) => ev(`p-${i}`, i, (i + 1) * 1000)));
        const heldBase = store.events;
        const plainBase = [...heldBase];

        // 1. Out-of-order insert at front (at === 0) while heldBase is held.
        store.append([ev("front", 0, 100, "p1")]);
        const heldAfterFront = store.events;
        const plainAfterFront = [...heldAfterFront];
        expect(heldAfterFront[0]!.event_id).toBe("front");
        expect(heldAfterFront).toHaveLength(21);
        expect(store.historyCopies).toBe(1);
        expect(heldBase.every((e, i) => e === plainBase[i])).toBe(true);

        // 2. Out-of-order insert in middle while heldAfterFront is held.
        store.append([ev("mid", 0, 5_500, "p2")]);
        const heldAfterMid = store.events;
        const plainAfterMid = [...heldAfterMid];
        expect(heldAfterMid).toHaveLength(22);
        expect(store.historyCopies).toBe(2);
        expect(heldAfterFront.every((e, i) => e === plainAfterFront[i])).toBe(true);

        // 3. Unread pure append followed by an in-place retention drop (previous === next, but backing MUST still fork for heldAfterMid!).
        store.append(Array.from({ length: 10 }, (_, i) => ev(`q-${i}`, 20 + i, 30_000 + i * 1000)));
        expect(store.historyCopies).toBe(2);
        store.append(Array.from({ length: 15 }, (_, i) => ev(`r-${i}`, 30 + i, 50_000 + i * 1000)));
        expect(store.droppedByRetention).toBeGreaterThan(0);
        expect(store.historyCopies).toBe(3);
        const heldAfterDrop = store.events;
        const plainAfterDrop = [...heldAfterDrop];
        expect(heldAfterMid.every((e, i) => e === plainAfterMid[i])).toBe(true);
        expect(heldBase.every((e, i) => e === plainBase[i])).toBe(true);

        // 4. Retention drop triggered by an oversized event (drop > previousLength) while snapshot held.
        const byteStore = new SessionStore({ maxLiveEvents: 100, maxLiveBytes: 1000 });
        byteStore.reset("live", "cow-bytes");
        const small = ev("small", 0, 1000);
        byteStore.append([small]);
        const heldSmall = byteStore.events;
        byteStore.append([ev("huge", 1, 2000, "p0", { attributes: { payload: "x".repeat(2000) } })]);
        expect(byteStore.events).toHaveLength(0);
        expect(heldSmall).toHaveLength(1);
        expect(heldSmall[0]).toEqual(small);

        // 5. Reset clears store without disturbing any held snapshot.
        store.reset("live", "cow-reset");
        expect(store.events).toHaveLength(0);
        expect(store.events).not.toBe(heldAfterDrop);
        expect(heldAfterDrop.every((e, i) => e === plainAfterDrop[i])).toBe(true);
        expect(heldBase.every((e, i) => e === plainBase[i])).toBe(true);
    });

    it("keeps onPrefixExtended reactivity and updateHistory O(dE) lineage exact across appends, merges, drops, and reset", () => {
        const changes: { sameRef: boolean; pure: boolean; change: HistoryChange }[] = [];
        let active = true;
        onPrefixExtended((prev, next, change) => {
            if (!active) return;
            changes.push({ sameRef: prev === next, pure: isPureExtension(change), change });
        });

        try {
            const store = new SessionStore({ maxLiveEvents: 100 });
            store.reset("live", "cow-lineage");
            const totals = [1, 0, 2, 0];
            let state: HistoryState | null = null;

            // Pure live appends -> append mode after tick 0, 0 historyCopies.
            for (let t = 0; t < 25; t += 1) {
                store.append(xrayTick(t, totals));
                const snap = store.events;
                const res = updateHistory(state, snap, MODEL, { session: "cow-lineage" });
                expect(res.mode).toBe(t === 0 ? "rebuild" : "append");
                deepStrictEqual(res.history, buildHistoryFresh([...snap], MODEL));
                state = res.state;

                // Repeated read without append -> hit mode, same snapshot identity.
                const hit = updateHistory(state, store.events, MODEL, { session: "cow-lineage" });
                expect(hit.mode).toBe("hit");
                state = hit.state;
            }
            expect(store.historyCopies).toBe(0);

            // Out-of-order merge invalidates lineage -> clean full rebuild.
            const late = ev("late-xray", 999, 5_500, "sonder-xray", {
                event_type: "xray.residency.sample",
                attributes: { model: "cow", model_file: "cow.gguf", mapping: 1, layer_count: 4, layer_bucket: 1, layers: [1, 1, 1, 1] },
            });
            store.append([late]);
            const merged = updateHistory(state, store.events, MODEL, { session: "cow-lineage" });
            expect(merged.mode).toBe("rebuild");
            deepStrictEqual(merged.history, buildHistoryFresh([...store.events], MODEL));
            state = merged.state;

            // Unread append followed by in-place merge must still fire previous === next and invalidate lineage.
            store.append(xrayTick(25, totals));
            const beforeInPlace = changes.length;
            store.append([
                ev("late-inplace", 1000, 8_500, "sonder-xray", {
                    event_type: "xray.residency.sample",
                    attributes: { model: "cow", model_file: "cow.gguf", mapping: 1, layer_count: 4, layer_bucket: 1, layers: [0, 1, 0, 1] },
                }),
            ]);
            expect(changes.length).toBe(beforeInPlace + 1);
            expect(changes[beforeInPlace]!.sameRef).toBe(true);
            expect(changes[beforeInPlace]!.pure).toBe(false);
            const afterInPlace = updateHistory(state, store.events, MODEL, { session: "cow-lineage" });
            expect(afterInPlace.mode).toBe("rebuild");
            deepStrictEqual(afterInPlace.history, buildHistoryFresh([...store.events], MODEL));
            state = afterInPlace.state;

            // Retention drop -> clean rebuild matching fresh.
            for (let t = 26; t < 70; t += 1) {
                store.append(xrayTick(t, totals));
                const res = updateHistory(state, store.events, MODEL, { session: "cow-lineage" });
                deepStrictEqual(res.history, buildHistoryFresh([...store.events], MODEL));
                state = res.state;
            }
            expect(store.droppedByRetention).toBeGreaterThan(0);

            // Reset -> empty history rebuild.
            store.reset("live", "cow-lineage");
            const resetRes = updateHistory(state, store.events, MODEL, { session: "cow-lineage" });
            expect(resetRes.mode).toBe("rebuild");
            expect(resetRes.history.samples).toBe(0);
            expect(resetRes.history.rows).toEqual([]);
        } finally {
            active = false;
        }
    });

    it("evicts strictly in merged replay order on out-of-order inserts (prevents both under- and over-eviction)", () => {
        // Case 1 (under-eviction repro): `[huge, m1, m2]` then a small event inserted at `at = 0`.
        // Merged replay order is `[small, huge, m1, m2]`; evicting `[small, huge]` satisfies maxLiveBytes.
        const small0 = ev("small-0", 0, 100, "p1", { attributes: { payload: "a".repeat(20) } });
        const huge = ev("huge-1", 1, 1000, "p0", { attributes: { payload: "x".repeat(4000) } });
        const m1 = ev("m1", 2, 2000, "p0", { attributes: { payload: "b".repeat(500) } });
        const m2 = ev("m2", 3, 3000, "p0", { attributes: { payload: "c".repeat(500) } });
        const maxBytesUnder = estimateEventBytes(huge) + estimateEventBytes(m1) + estimateEventBytes(m2);
        const sUnder = new SessionStore({ maxLiveEvents: 100, maxLiveBytes: maxBytesUnder });
        sUnder.reset("live", "cow-ooo-under");
        sUnder.append([huge, m1, m2]);
        const heldUnder = sUnder.events;
        sUnder.append([small0]);
        expect(sUnder.retainedBytes).toBeLessThanOrEqual(maxBytesUnder);
        expect(sUnder.events.map((e) => e.event_id)).toEqual(["m1", "m2"]);
        expect(sUnder.droppedByRetention).toBe(2);
        expect(heldUnder.map((e) => e.event_id)).toEqual(["huge-1", "m1", "m2"]);

        // Case 2 (over-eviction repro): `[sA, sB, sC]` then a huge event inserted at `at = 0`.
        // Merged replay order is `[hugeEarly, sA, sB, sC]`; evicting ONLY `hugeEarly` leaves all 3 valid events!
        const hugeEarly = ev("huge-early", 0, 100, "p1", { attributes: { payload: "z".repeat(8000) } });
        const sA = ev("sA", 1, 1000, "p0", { attributes: { payload: "a".repeat(200) } });
        const sB = ev("sB", 2, 2000, "p0", { attributes: { payload: "b".repeat(200) } });
        const sC = ev("sC", 3, 3000, "p0", { attributes: { payload: "c".repeat(200) } });
        const sABCBytes = estimateEventBytes(sA) + estimateEventBytes(sB) + estimateEventBytes(sC);
        const maxBytesOver = Math.ceil(sABCBytes * 1.2);
        expect(estimateEventBytes(hugeEarly) + sABCBytes).toBeGreaterThan(maxBytesOver);
        expect(sABCBytes).toBeLessThanOrEqual(Math.floor(maxBytesOver * 0.9));
        const sOver = new SessionStore({ maxLiveEvents: 100, maxLiveBytes: maxBytesOver });
        sOver.reset("live", "cow-ooo-over");
        sOver.append([sA, sB, sC]);
        const heldOver = sOver.events;
        sOver.append([hugeEarly]);
        expect(sOver.retainedBytes).toBeLessThanOrEqual(maxBytesOver);
        expect(sOver.events.map((e) => e.event_id)).toEqual(["sA", "sB", "sC"]);
        expect(sOver.droppedByRetention).toBe(1);
        expect(heldOver.map((e) => e.event_id)).toEqual(["sA", "sB", "sC"]);
    });

    it("maintains continuous onPrefixExtended snapshot identity across the very first store.events read", () => {
        const seen: { prev: readonly ObservatoryEvent[]; next: readonly ObservatoryEvent[]; pure: boolean }[] = [];
        let active = true;
        onPrefixExtended((prev, next, change) => {
            if (!active) return;
            seen.push({ prev, next, pure: isPureExtension(change) });
        });
        try {
            const store = new SessionStore({ maxLiveEvents: 100 });
            store.reset("live", "cow-first-read");
            // Two unread appends before anyone reads `store.events`.
            store.append([ev("u0", 0, 1000)]);
            store.append([ev("u1", 1, 2000)]);
            const firstRead = store.events;
            // First two notifications updated `firstRead` in place; identity matches `store.events` directly!
            expect(seen).toHaveLength(2);
            expect(seen[0]!.next).toBe(firstRead);
            expect(seen[1]!.prev).toBe(firstRead);
            expect(seen[1]!.next).toBe(firstRead);

            // Next append after first read detaches cleanly from `firstRead` with zero discontinuity.
            store.append([ev("u2", 2, 3000)]);
            const secondRead = store.events;
            expect(seen).toHaveLength(3);
            expect(seen[2]!.prev).toBe(firstRead);
            expect(seen[2]!.next).toBe(secondRead);
            expect(seen[2]!.pure).toBe(true);
            expect(secondRead).not.toBe(firstRead);
            expect(firstRead.map((e) => e.event_id)).toEqual(["u0", "u1"]);
            expect(secondRead.map((e) => e.event_id)).toEqual(["u0", "u1", "u2"]);
        } finally {
            active = false;
        }
    });

    it("uses singleton Proxy handlers preserving ECMA-262 invariants, prototype inheritance, and bounded sequenceKey cache", () => {
        const store = new SessionStore({ maxLiveEvents: 100 });
        store.reset("live", "cow-proxy-invariants");
        const e0 = ev("p0-0", 0, 1000);
        const e1 = ev("p0-1", 1, 2000);
        store.append([e0, e1]);
        const s1 = store.events;

        const e2 = ev("p0-2", 3, 3000); // intentional gap at seq 2
        store.append([e2]);
        const s2 = store.events;

        // Singleton method identities prove zero per-detach closure creation.
        expect(s1.slice).toBe(s2.slice);
        expect(s1[Symbol.iterator]).toBe(s2[Symbol.iterator]);

        // ECMA-262 §10.5.5 own descriptors, ownKeys, and internal snapshotBacking.
        expect(Array.isArray(s1)).toBe(true);
        expect(Object.getOwnPropertyDescriptor(s1, "length")).toEqual({
            value: 2,
            writable: true,
            enumerable: false,
            configurable: false,
        });
        expect(Object.getOwnPropertyDescriptor(s1, "0")).toEqual({
            value: e0,
            writable: true,
            enumerable: true,
            configurable: true,
        });
        expect(Object.getOwnPropertyDescriptor(s1, "2")).toBeUndefined();
        expect(Reflect.ownKeys(s1)).toEqual(["0", "1", "length"]);
        expect(snapshotBacking(s1)).toMatchObject({ len: 2 });
        expect(snapshotBacking(s2)).toMatchObject({ len: 3 });
        expect(snapshotBacking([e0, e1])).toBeNull();

        // Exact Proxy identity: Object.setPrototypeOf([ownEv], snap) and new Proxy(snap, {}) MUST NOT expose snap's box.
        const ownEv = ev("own-ev", 9, 9000);
        const ownArr = [ownEv];
        Object.setPrototypeOf(ownArr, s1);
        expect(snapshotBacking(ownArr)).toBeNull();
        expect(ownArr.slice()).toEqual([ownEv]);
        expect(s1.slice.call(ownArr)).toEqual([ownEv]);
        expect([...ownArr]).toEqual([ownEv]);
        expect(Array.from(s1[Symbol.iterator].call(ownArr))).toEqual([ownEv]);
        expect(snapshotBacking(new Proxy(s1, {}))).toBeNull();

        // Prototype inheritance through Object.create(snap) still resolves the target's SnapshotBox.
        const child = Object.create(s1) as ObservatoryEvent[];
        expect(child.length).toBe(2);
        expect(child[0]).toEqual(e0);
        expect(child[1]).toEqual(e1);
        expect(child[2]).toBeUndefined();
        expect("1" in child).toBe(true);
        expect("2" in child).toBe(false);
        expect([...child]).toEqual([e0, e1]);
        expect(Array.prototype.slice.call(child, 0, 2)).toEqual([e0, e1]);

        // Persisted sequenceKey tracks gaps accurately across appends and oversized stream names.
        expect(store.gaps).toHaveLength(1);
        expect(store.gaps[0]).toMatchObject({ from: 2, to: 2 });
        const longStream = "s".repeat(20_000);
        store.append([
            ev("big-0", 0, 4000, "p-big", {
                producer: { name: "p-big", version: "0.2.0", node_id: "n-big", instance_id: "i-big", role: "system", synthetic: true, stream: longStream },
            }),
            ev("big-2", 2, 5000, "p-big", {
                producer: { name: "p-big", version: "0.2.0", node_id: "n-big", instance_id: "i-big", role: "system", synthetic: true, stream: longStream },
            }),
        ]);
        expect(store.gaps).toHaveLength(2);
        expect(store.gaps[1]).toMatchObject({ from: 1, to: 1 });
        // Back to original stream still works cleanly after oversized stream miss.
        store.append([ev("p0-3", 5, 6000)]);
        expect(store.gaps).toHaveLength(3);

        // Hostile getter during append is rejected before invocation, clearing scratch and releasing inAppend lock.
        let getterCalled = 0;
        const boom = ev("boom-ev", 10, 10_000);
        Object.defineProperty(boom.attributes, "bad", {
            enumerable: true,
            get() {
                getterCalled += 1;
                throw new Error("boom getter");
            },
        });
        expect(() => store.append([e0, ev("ok-before-boom", 4, 3500), boom])).toThrow(/accessor property "bad"/);
        expect(getterCalled).toBe(0);
        const afterBoom = ev("after-boom", 6, 7000);
        store.append([afterBoom]);
        expect(store.events.some((e) => e.event_id === "after-boom")).toBe(true);
    });
});
