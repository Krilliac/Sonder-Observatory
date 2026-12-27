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
