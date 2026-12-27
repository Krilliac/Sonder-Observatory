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
import { unitGroupDelta, type AlignMode, type UnitGroup, type UnitStats } from "./summary";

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
    const mode = a.mode;
    const inferred = a.keySource === "inferred" || b.keySource === "inferred";
    if (!inferred && a.units.length > 0 && b.units.length > 0) {
        const firstA = new Map<string, number>();
        for (let i = 0; i < a.units.length; i += 1) {
            const key = a.units[i]!.key;
            if (!firstA.has(key)) {
                firstA.set(key, i);
            }
        }
        // Preserve the previous first-A anchor and last-B match for repeated keys.
        const matches = new Array<UnitStats | undefined>(a.units.length);
        const after = new Array<UnitStats[] | undefined>(a.units.length + 1);
        let anchor = 0;
        let shared = false;
        for (const u of b.units) {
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
                pairs.push(pairOf(null, u));
            }
            for (let i = 0; i < a.units.length; i += 1) {
                const u = a.units[i]!;
                const at = firstA.get(u.key)!;
                pairs.push(pairOf(u, matches[at] ?? null));
                for (const added of after[i + 1] ?? []) {
                    pairs.push(pairOf(null, added));
                }
            }
            return { mode, matchedBy: "id", pairs, inferred };
        }
    }
    const n = Math.max(a.units.length, b.units.length);
    const pairs: AlignedPair[] = [];
    for (let i = 0; i < n; i += 1) {
        pairs.push(pairOf(a.units[i] ?? null, b.units[i] ?? null));
    }
    return { mode, matchedBy: "position", pairs, inferred };
}

/** Private alignment state for immutable summary publications from one controller. */
export class AlignmentCursor {
    private a: UnitGroup | undefined;
    private b: UnitGroup | undefined;
    private value: Alignment | undefined;
    private aSlots = new Int32Array();
    private bSlots = new Int32Array();
    private firstA = new Map<string, number>();
    private bPositions = new Map<string, number>();
    private tailAnchor = -1;

    read(a: UnitGroup, b: UnitGroup): Alignment {
        if (a === this.a && b === this.b) return this.value!;
        const da = a === this.a ? undefined : unitGroupDelta(a);
        const db = b === this.b ? undefined : unitGroupDelta(b);
        const previous = this.value;
        const continuesA = a === this.a || (da !== undefined && da.previous === this.a && !da.orderChanged);
        const continuesB = b === this.b || (db !== undefined && db.previous === this.b && !db.orderChanged);
        if (previous && continuesA && continuesB && a.keySource === this.a!.keySource && b.keySource === this.b!.keySource) {
            const sameA = a.units.length === this.a!.units.length;
            const sameB = b.units.length === this.b!.units.length;
            const position = previous.matchedBy === "position";
            let appendB = sameA && b.units.length >= this.b!.units.length && (position || this.tailAnchor === a.units.length - 1);
            if (appendB && !position) {
                for (let i = this.b!.units.length; i < b.units.length; i += 1) {
                    if (this.firstA.has(b.units[i]!.key)) appendB = false;
                }
            }
            // Position matching can become id matching when the first shared key arrives.
            const stablePosition = !position || previous.inferred || (sameA && sameB);
            if (stablePosition && ((sameA && sameB) || appendB)) {
                const pairs = previous.pairs.slice();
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
                    const ua = old.a === null ? null : a.units[this.firstA.get(old.a.key)!]!;
                    const ub = old.b === null ? null : b.units[this.bPositions.get(old.b.key)!]!;
                    pairs[slot] = pairOf(ua, ub);
                }
                if (!sameB) {
                    const slots = new Int32Array(b.units.length);
                    slots.fill(-1);
                    slots.set(this.bSlots);
                    for (let i = this.b!.units.length; i < b.units.length; i += 1) {
                        const slot = position ? i : pairs.length;
                        pairs[slot] = pairOf(position ? (a.units[i] ?? null) : null, b.units[i]!);
                        slots[i] = slot;
                        this.bPositions.set(b.units[i]!.key, i);
                    }
                    this.bSlots = slots;
                }
                this.a = a;
                this.b = b;
                return (this.value = { mode: a.mode, matchedBy: previous.matchedBy, pairs, inferred: previous.inferred });
            }
        }
        return this.rebuild(a, b);
    }

    private rebuild(a: UnitGroup, b: UnitGroup): Alignment {
        const value = alignUnits(a, b);
        this.firstA = new Map(a.units.map((unit, index) => [unit.key, index]));
        this.bPositions = new Map(b.units.map((unit, index) => [unit.key, index]));
        this.aSlots = new Int32Array(a.units.length);
        this.bSlots = new Int32Array(b.units.length);
        this.aSlots.fill(-1);
        this.bSlots.fill(-1);
        value.pairs.forEach((pair, index) => {
            if (pair.a) this.aSlots[this.firstA.get(pair.a.key)!] = index;
            if (pair.b) this.bSlots[this.bPositions.get(pair.b.key)!] = index;
        });
        this.tailAnchor = -1;
        for (const unit of b.units) {
            const at = this.firstA.get(unit.key);
            if (at !== undefined) this.tailAnchor = at;
        }
        this.a = a;
        this.b = b;
        this.value = value;
        return value;
    }
}
