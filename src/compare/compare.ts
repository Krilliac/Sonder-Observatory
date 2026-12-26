/**
 * Session comparison: A (baseline) vs B (candidate).
 */
import type { ObservatoryEvent } from "../protocol/events";
import { alignUnits, type Alignment } from "./align";
import { deltas, type MetricDelta } from "./delta";
import { diffFindings, type FindingsDiff, type SubjectMap } from "./findings";
import { diffGraphs, type GraphDiff } from "./graphDiff";
import { analyzeSession, analyzeSessionAt, type AlignMode, type SessionAnalysis } from "./summary";

export interface AlignedRow {
    label: string;
    status: "matched" | "only-a" | "only-b";
    deltas: MetricDelta[];
}

export interface Comparison {
    mode: AlignMode;
    a: SessionAnalysis;
    b: SessionAnalysis;
    /** Whole-session deltas. */
    totals: MetricDelta[];
    alignment: Alignment;
    rows: AlignedRow[];
    findings: FindingsDiff;
    graph: GraphDiff;
}

/**
 * Maps B request ids onto the A request they are aligned with, so findings
 * about "the same" request keep one signature even when the recordings use
 * different request ids (requests aligned by position). Uses the request
 * alignment whatever the view's mode, so the findings diff does not depend on it.
 */
function requestSubjectMap(a: SessionAnalysis, b: SessionAnalysis, requestAlignment?: Alignment): SubjectMap {
    if (b.findings.length === 0) {
        return (id) => id;
    }
    const alignment = requestAlignment ?? alignUnits(a.groups.request, b.groups.request);
    const map = new Map<string, string>();
    for (const p of alignment.pairs) {
        // Finding subjects carry bare request ids; unit keys are stream-scoped. Limitation: the
        // map is by bare id, so when position alignment pairs a reused id with different A ids,
        // the first pairing wins.
        const aId = p.a?.requestId ?? p.a?.key;
        const bId = p.b?.requestId ?? p.b?.key;
        if (aId !== undefined && bId !== undefined && aId !== bId && !map.has(bId)) {
            map.set(bId, aId);
        }
    }
    return (id) => map.get(id) ?? id;
}

/** Compares two analyses (see analyzeSession) aligned by `mode`. */
export function compareAnalyses(a: SessionAnalysis, b: SessionAnalysis, mode: AlignMode = "request"): Comparison {
    const alignment = alignUnits(a.groups[mode], b.groups[mode]);
    return {
        mode,
        a,
        b,
        totals: deltas(a.totals, b.totals),
        alignment,
        rows: alignment.pairs.map((p) => {
            let cached: MetricDelta[] | null = null;
            return {
                label: p.label,
                status: p.status,
                get deltas(): MetricDelta[] {
                    if (cached === null) {
                        cached = deltas(p.a, p.b);
                    }
                    return cached;
                },
            };
        }),
        findings: diffFindings(a.findings, b.findings, requestSubjectMap(a, b, mode === "request" ? alignment : undefined)),
        graph: diffGraphs(a.topology, b.topology),
    };
}

/** Convenience: analyze and compare two event lists. */
export function compareSessions(
    a: readonly ObservatoryEvent[],
    b: readonly ObservatoryEvent[],
    mode: AlignMode = "request",
): Comparison {
    return compareAnalyses(analyzeSession(a), analyzeSession(b), mode);
}

/** Convenience: incrementally analyze and compare two event lists (with optional prefix counts). */
export function compareSessionsAt(
    a: readonly ObservatoryEvent[],
    b: readonly ObservatoryEvent[],
    mode: AlignMode = "request",
    aCount?: number,
    bCount?: number,
): Comparison {
    return compareAnalyses(analyzeSessionAt(a, aCount), analyzeSessionAt(b, bCount), mode);
}
