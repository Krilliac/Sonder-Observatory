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
import type { AlignMode, UnitGroup, UnitStats } from "./summary";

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
        const bKeys = new Map<string, UnitStats>();
        for (let i = 0; i < b.units.length; i += 1) {
            const u = b.units[i]!;
            bKeys.set(u.key, u);
        }
        let shared = false;
        for (let i = 0; i < a.units.length; i += 1) {
            if (bKeys.has(a.units[i]!.key)) {
                shared = true;
                break;
            }
        }
        if (shared) {
            // Key -> first index in A (what findIndex would return), built once.
            const aIndex = new Map<string, number>();
            for (let i = 0; i < a.units.length; i += 1) {
                const k = a.units[i]!.key;
                if (!aIndex.has(k)) {
                    aIndex.set(k, i);
                }
            }
            let hasBOnly = false;
            for (let j = 0; j < b.units.length; j += 1) {
                if (!aIndex.has(b.units[j]!.key)) {
                    hasBOnly = true;
                    break;
                }
            }
            if (!hasBOnly) {
                const direct = new Array<AlignedPair>(a.units.length);
                for (let i = 0; i < a.units.length; i += 1) {
                    const u = a.units[i]!;
                    direct[i] = pairOf(u, bKeys.get(u.key) ?? null);
                }
                return { mode, matchedBy: "id", pairs: direct, inferred };
            }
            const pairs: { order: number; pair: AlignedPair }[] = a.units.map((u, i) => ({
                order: i,
                pair: pairOf(u, bKeys.get(u.key) ?? null),
            }));
            // B-only units go right after the last A unit that precedes them in B's order.
            let anchor = -1;
            b.units.forEach((u, j) => {
                const at = aIndex.get(u.key);
                if (at !== undefined) {
                    anchor = at;
                } else {
                    pairs.push({ order: anchor + 0.5 + j / (b.units.length + 1) / 2, pair: pairOf(null, u) });
                }
            });
            pairs.sort((x, y) => x.order - y.order);
            return { mode, matchedBy: "id", pairs: pairs.map((p) => p.pair), inferred };
        }
    }
    const n = Math.max(a.units.length, b.units.length);
    const pairs: AlignedPair[] = [];
    for (let i = 0; i < n; i += 1) {
        pairs.push(pairOf(a.units[i] ?? null, b.units[i] ?? null));
    }
    return { mode, matchedBy: "position", pairs, inferred };
}
