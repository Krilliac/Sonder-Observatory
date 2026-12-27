/**
 * Aligns the units (runs, requests or turns) of two sessions.
 *
 * - By id: when both sessions report keys for the mode and at least one key
 *   is shared, units with equal keys are paired; the rest are one-sided
 *   (only in A = removed, only in B = added).
 * - By position: otherwise (different run/request ids between recordings,
 *   or turn order inferred from request start order), the n-th unit of A is
 *   paired with the n-th unit of B.
 */
import { unitGroupChange, unitGroupRows, unitGroupsShareKey, type AlignMode, type UnitGroup, type UnitStats } from "./summary";

export type MatchedBy = "id" | "position";

export interface AlignedPair {
    /** Display key: the shared key, or "A-key ↔ B-key" when paired by position. */
    label: string;
    a: UnitStats | null;
    b: UnitStats | null;
    status: "matched" | "only-a" | "only-b";
}

export interface Alignment {
    mode: AlignMode;
    matchedBy: MatchedBy;
    pairs: AlignedPair[];
    /** True when either side's keys were inferred (turn order from request order). */
    inferred: boolean;
}

function pairOf(a: UnitStats | null, b: UnitStats | null): AlignedPair {
    const label = a && b ? (a.key === b.key ? a.label : `${a.label} ↔ ${b.label}`) : (a ?? b)!.label;
    return { label, a, b, status: a && b ? "matched" : a ? "only-a" : "only-b" };
}

export function alignUnits(a: UnitGroup, b: UnitGroup): Alignment {
    return alignWith(a, b, pairOf);
}

function alignWith(a: UnitGroup, b: UnitGroup, pair: typeof pairOf): Alignment {
    const mode = a.mode;
    const inferred = a.keySource === "inferred" || b.keySource === "inferred";
    const left = unitGroupRows(a);
    const right = unitGroupRows(b);
    if (!inferred && left.length > 0 && right.length > 0) {
        const firstA = new Map<string, number>();
        for (let i = 0; i < left.length; i += 1) {
            const key = left.get(i)!.key;
            if (!firstA.has(key)) {
                firstA.set(key, i);
            }
        }
        // Preserve the previous first-A anchor and last-B match for repeated keys.
        const matches = new Array<UnitStats | undefined>(left.length);
        const after = new Array<UnitStats[] | undefined>(left.length + 1);
        let anchor = 0;
        let shared = false;
        for (const u of right) {
            const at = firstA.get(u.key);
            if (at !== undefined) {
                anchor = at + 1;
                matches[at] = u;
                shared = true;
            } else {
                (after[anchor] ??= []).push(u);
            }
        }
        if (shared) {
            const pairs: AlignedPair[] = [];
            for (const u of after[0] ?? []) {
                pairs.push(pair(null, u));
            }
            for (let i = 0; i < left.length; i += 1) {
                const u = left.get(i)!;
                const at = firstA.get(u.key)!;
                pairs.push(pair(u, matches[at] ?? null));
                for (const added of after[i + 1] ?? []) {
                    pairs.push(pair(null, added));
                }
            }
            return { mode, matchedBy: "id", pairs, inferred };
        }
    }
    const n = Math.max(left.length, right.length);
    const pairs: AlignedPair[] = [];
    for (let i = 0; i < n; i += 1) {
        pairs.push(pair(left.get(i) ?? null, right.get(i) ?? null));
    }
    return { mode, matchedBy: "position", pairs, inferred };
}

interface AlignmentDelta {
    previous: WeakRef<Alignment>;
    indices: readonly number[];
    orderChanged: boolean;
}

const alignmentDeltas = new WeakMap<Alignment, AlignmentDelta>();

export function alignmentDelta(alignment: Alignment): AlignmentDelta | undefined {
    return alignmentDeltas.get(alignment);
}

const deferredOnlyB = new WeakSet<UnitStats>();

/** Canonical tail slots retain their unit and expose the ordinary pair on read. */
function publishPairs(backing: AlignedPair[], project: (unit: UnitStats) => AlignedPair): AlignedPair[] {
    const target = backing.slice();
    const ready = new Uint8Array(target.length);
    const indexOf = (key: PropertyKey): number => {
        if (typeof key !== "string") return -1;
        const index = Number(key);
        return Number.isInteger(index) && index >= 0 && index < target.length && String(index) === key ? index : -1;
    };
    const materialize = (index: number): void => {
        if (ready[index]) return;
        ready[index] = 1;
        const unit = target[index] as unknown as UnitStats;
        if (deferredOnlyB.has(unit)) target[index] = project(unit);
    };
    return new Proxy(target, {
        get(array, key, receiver) {
            const index = indexOf(key);
            if (index >= 0 && Object.hasOwn(array, key)) materialize(index);
            return Reflect.get(array, key, receiver);
        },
        getOwnPropertyDescriptor(array, key) {
            const index = indexOf(key);
            if (index >= 0 && Object.hasOwn(array, key)) materialize(index);
            return Reflect.getOwnPropertyDescriptor(array, key);
        },
        set(array, key, value) {
            const index = indexOf(key);
            if (index >= 0) ready[index] = 1;
            return Reflect.set(array, key, value);
        },
        defineProperty(array, key, descriptor) {
            const index = indexOf(key);
            if (index >= 0) {
                if (!Object.hasOwn(descriptor, "value") && !Object.hasOwn(descriptor, "get") && !Object.hasOwn(descriptor, "set") && Object.hasOwn(array, key)) materialize(index);
                ready[index] = 1;
            }
            return Reflect.defineProperty(array, key, descriptor);
        },
    });
}

/** The cursor keeps group slots aligned while their keys are stable. */
export class AlignmentCursor {
    private a: UnitGroup | undefined;
    private b: UnitGroup | undefined;
    private value: Alignment | undefined;
    private backing: AlignedPair[] = [];
    private readonly storedPair = (a: UnitStats | null, b: UnitStats | null): AlignedPair => {
        if (!a && b) {
            deferredOnlyB.add(b);
            return b as unknown as AlignedPair;
        }
        return this.sharedPair(a, b);
    };
    private aSlots = new Int32Array();
    private bSlots = new Int32Array();
    private aPositions = new Map<string, number>();
    private bPositions = new Map<string, number>();
    private tailAnchor = -1;
    private tailBOnly = 0;
    private readonly onlyA = new WeakMap<UnitStats, AlignedPair>();
    private readonly onlyB = new WeakMap<UnitStats, AlignedPair>();
    private readonly matched = new WeakMap<UnitStats, WeakMap<UnitStats, AlignedPair>>();
    private readonly sharedPair = (a: UnitStats | null, b: UnitStats | null): AlignedPair => {
        let cache: WeakMap<UnitStats, AlignedPair>;
        if (a && b) {
            cache = this.matched.get(a) ?? new WeakMap();
            if (!this.matched.has(a)) this.matched.set(a, cache);
        } else cache = a ? this.onlyA : this.onlyB;
        const key = b ?? a!;
        let pair = cache.get(key);
        if (!pair) {
            pair = pairOf(a, b);
            cache.set(key, pair);
        }
        return pair;
    };

    read(a: UnitGroup, b: UnitGroup): Alignment {
        if (a === this.a && b === this.b) return this.value!;
        const previous = this.value;
        const left = unitGroupRows(a);
        const right = unitGroupRows(b);
        const inferred = a.keySource === "inferred" || b.keySource === "inferred";
        const position = inferred || !unitGroupsShareKey(a, b);
        const length = Math.max(left.length, right.length);
        const da = a !== this.a && this.a ? unitGroupChange(this.a, a, position ? length : undefined) : undefined;
        const db = b !== this.b && this.b ? unitGroupChange(this.b, b, position ? length : right.length) : undefined;
        if (previous && (a === this.a || da) && (b === this.b || db)) {
            if (position && previous.matchedBy === "position") {
                const pairs = this.backing.slice(0, length);
                const dirty = new Set([...(da?.indices ?? []), ...(db?.indices ?? [])]);
                for (const index of dirty) {
                    if (index < length) pairs[index] = this.storedPair(left.get(index) ?? null, right.get(index) ?? null);
                }
                for (let i = previous.pairs.length; i < length; i += 1) {
                    if (!dirty.has(i)) pairs[i] = this.storedPair(left.get(i) ?? null, right.get(i) ?? null);
                }
                return this.publish(a, b, { mode: a.mode, matchedBy: "position", pairs, inferred }, [...dirty]);
            }
            if (!position && previous.matchedBy === "id" && !da?.orderChanged && !db?.orderChanged
                && left.length === this.aSlots.length) {
                const removed = Math.max(0, this.bSlots.length - right.length);
                const added = Math.max(0, right.length - this.bSlots.length);
                if (removed <= this.tailBOnly &&
                    (!added || (this.tailAnchor === left.length - 1 && this.canAppend(right)))) {
                    const pairs = this.backing.slice(0, previous.pairs.length - removed);
                    const dirty = new Set<number>();
                    for (const index of da?.indices ?? []) {
                        const slot = this.aSlots[index];
                        if (slot !== undefined && slot >= 0) dirty.add(slot);
                    }
                    for (const index of db?.indices ?? []) {
                        const slot = this.bSlots[index];
                        if (slot !== undefined && slot >= 0) dirty.add(slot);
                    }
                    for (const slot of dirty) {
                        const old = pairs[slot]!;
                        const oldB = deferredOnlyB.has(old as unknown as UnitStats) ? old as unknown as UnitStats : old.b;
                        const ua = old.a ? left.get(this.aPositions.get(old.a.key)!)! : null;
                        const ub = oldB ? right.get(this.bPositions.get(oldB.key)!)! : null;
                        pairs[slot] = this.storedPair(ua, ub);
                    }
                    if (removed) this.bSlots = this.bSlots.slice(0, right.length);
                    if (added) {
                        const slots = new Int32Array(right.length);
                        slots.set(this.bSlots);
                        for (let i = this.bSlots.length; i < right.length; i += 1) {
                            const unit = right.get(i)!;
                            slots[i] = pairs.length;
                            dirty.add(pairs.length);
                            pairs.push(this.storedPair(null, unit));
                            this.bPositions.set(unit.key, i);
                        }
                        this.bSlots = slots;
                    }
                    this.tailBOnly += added - removed;
                    return this.publish(a, b, { mode: a.mode, matchedBy: "id", pairs, inferred }, [...dirty]);
                }
            }
        }
        return this.rebuild(a, b, position, inferred);
    }

    private rebuild(a: UnitGroup, b: UnitGroup, position: boolean, inferred: boolean): Alignment {
        const left = unitGroupRows(a);
        const right = unitGroupRows(b);
        if (position) {
            const pairs: AlignedPair[] = [];
            const length = Math.max(left.length, right.length);
            for (let i = 0; i < length; i += 1) {
                pairs.push(this.storedPair(left.get(i) ?? null, right.get(i) ?? null));
            }
            return this.publish(a, b, { mode: a.mode, matchedBy: "position", pairs, inferred });
        }
        const value = alignWith(a, b, this.storedPair);
        this.aPositions = new Map();
        this.bPositions = new Map();
        for (let i = 0; i < left.length; i += 1) this.aPositions.set(left.get(i)!.key, i);
        for (let i = 0; i < right.length; i += 1) this.bPositions.set(right.get(i)!.key, i);
        this.aSlots = new Int32Array(left.length);
        this.bSlots = new Int32Array(right.length);
        this.aSlots.fill(-1);
        this.bSlots.fill(-1);
        value.pairs.forEach((pair, index) => {
            if (pair.a) this.aSlots[this.aPositions.get(pair.a.key)!] = index;
            const ub = deferredOnlyB.has(pair as unknown as UnitStats) ? pair as unknown as UnitStats : pair.b;
            if (ub) this.bSlots[this.bPositions.get(ub.key)!] = index;
        });
        this.tailAnchor = -1;
        for (const unit of right) {
            const at = this.aPositions.get(unit.key);
            if (at !== undefined) this.tailAnchor = at;
        }
        this.tailBOnly = 0;
        for (let i = right.length - 1; i >= 0; i -= 1) {
            const slot = this.bSlots[i]!;
            if (slot !== value.pairs.length - right.length + i || slot < 0 || value.pairs[slot]!.a) break;
            this.tailBOnly += 1;
        }
        return this.publish(a, b, value);
    }

    private canAppend(right: ReturnType<typeof unitGroupRows>): boolean {
        for (let i = this.bSlots.length; i < right.length; i += 1) {
            if (this.aPositions.has(right.get(i)!.key)) return false;
        }
        return true;
    }

    private publish(a: UnitGroup, b: UnitGroup, alignment: Alignment, indices?: number[]): Alignment {
        if (this.value && indices) {
            alignmentDeltas.set(alignment, { previous: new WeakRef(this.value), indices, orderChanged: false });
        }
        this.a = a;
        this.b = b;
        this.backing = alignment.pairs;
        this.value = { ...alignment, pairs: publishPairs(this.backing, (unit) => this.sharedPair(null, unit)) };
        const delta = alignmentDeltas.get(alignment);
        if (delta) alignmentDeltas.set(this.value, delta);
        return this.value;
    }
}
