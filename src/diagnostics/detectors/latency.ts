import type { ObservatoryEvent } from "../../protocol/events";
import { createIdentityKeys, tupleKey } from "../../query/identity";
import { isEmbeddingRequestEvent, requestKindOf } from "../../query/metrics";
import type { Detector, Finding } from "../types";
import { makeFinding, ms } from "../util";

interface Span {
    requestId: string;
    start: ObservatoryEvent;
    end: ObservatoryEvent;
    durationMs: number;
    /** Baseline group: producer stream + request kind. */
    group: string;
}

/**
 * Request latency outliers against a rolling baseline, kept separately per
 * (producer stream, request kind) so an embed and chat mix never judges one
 * kind by the other.
 *
 * Request spans run from `request.started` (or `request.queued` for embedding
 * servers that omit `request.started`) to `request.completed` or
 * `request.failed` (cancelled requests and negative/non-finite durations are
 * excluded). In end order, each span is compared with the p95 of the previous
 * `latency.baselineSize` spans; it is an outlier when at least `minBaseline`
 * prior spans exist, its duration exceeds p95 x `factor`, and the excess is at
 * least `minExcessMs`. Critical at 2x the factor.
 */
export const detectLatencyOutliers: Detector = (events, config) => {
    const cfg = config.latency;
    if (
        !Number.isFinite(cfg.baselineSize) ||
        cfg.baselineSize < 1 ||
        !Number.isFinite(cfg.minBaseline) ||
        cfg.minBaseline < 1 ||
        !Number.isFinite(cfg.factor) ||
        cfg.factor <= 0 ||
        !Number.isFinite(cfg.minExcessMs) ||
        cfg.minExcessMs < 0
    ) {
        return [];
    }
    const baselineSize = Math.floor(cfg.baselineSize);
    const minBaseline = Math.ceil(cfg.minBaseline);
    const idKeys = createIdentityKeys();
    const startsByStream = new Map<string, Map<string, ObservatoryEvent>>();
    // Kind reported by a queued event, used when the start event lacks one.
    let queuedKindsByStream: Map<string, Map<string, string>> | null = null;
    let lastGroupStream = "";
    let lastGroupKind = "";
    let lastGroupKey = "";
    const groupKeyOf = (stream: string, kind: string): string => {
        if (lastGroupKey !== "" && stream === lastGroupStream && kind === lastGroupKind) {
            return lastGroupKey;
        }
        const gk = tupleKey("latency-group", stream, kind);
        lastGroupStream = stream;
        lastGroupKind = kind;
        lastGroupKey = gk;
        return gk;
    };
    const spans: Span[] = [];
    for (const e of events) {
        const rid = e.request_id;
        if (!rid) {
            continue;
        }
        const t = e.event_type;
        if (
            t !== "request.started" &&
            t !== "request.queued" &&
            t !== "request.completed" &&
            t !== "request.failed" &&
            t !== "request.cancelled"
        ) {
            continue;
        }
        const stream = idKeys.stream(e);
        if (t === "request.queued") {
            const queuedKind = requestKindOf(e);
            if (queuedKind !== null) {
                queuedKindsByStream ??= new Map();
                let qByRid = queuedKindsByStream.get(stream);
                if (!qByRid) {
                    qByRid = new Map();
                    queuedKindsByStream.set(stream, qByRid);
                }
                qByRid.set(rid, queuedKind);
            }
        }
        if (t === "request.started") {
            let sByRid = startsByStream.get(stream);
            if (!sByRid) {
                sByRid = new Map();
                startsByStream.set(stream, sByRid);
            }
            sByRid.set(rid, e);
        } else if (t === "request.queued") {
            if (isEmbeddingRequestEvent(e)) {
                let sByRid = startsByStream.get(stream);
                if (!sByRid) {
                    sByRid = new Map();
                    startsByStream.set(stream, sByRid);
                }
                if (!sByRid.has(rid)) {
                    sByRid.set(rid, e);
                }
            }
        } else if (t === "request.completed" || t === "request.failed") {
            const sByRid = startsByStream.get(stream);
            const start = sByRid?.get(rid);
            const qByRid = queuedKindsByStream?.get(stream);
            // Start event first, then this completed/failed event, then a queued event.
            const kind = requestKindOf(start ?? e) ?? (start ? requestKindOf(e) : null) ?? qByRid?.get(rid) ?? "";
            qByRid?.delete(rid);
            if (start) {
                sByRid!.delete(rid);
                if (Number.isFinite(start.mono_ns) && Number.isFinite(e.mono_ns) && e.mono_ns >= start.mono_ns) {
                    spans.push({
                        requestId: rid,
                        start,
                        end: e,
                        durationMs: (e.mono_ns - start.mono_ns) / 1e6,
                        group: groupKeyOf(idKeys.stream(start), kind),
                    });
                }
            }
        } else if (t === "request.cancelled") {
            startsByStream.get(stream)?.delete(rid);
            queuedKindsByStream?.get(stream)?.delete(rid);
        }
    }

    if (spans.length === 0) {
        return [];
    }
    const groups = new Map<string, number[]>();
    for (let i = 0; i < spans.length; i += 1) {
        const g = spans[i]!.group;
        const list = groups.get(g);
        if (list) {
            list.push(i);
        } else {
            groups.set(g, [i]);
        }
    }
    const found: { order: number; finding: Finding }[] = [];
    for (const indices of groups.values()) {
        scanGroup(indices);
    }
    found.sort((x, y) => x.order - y.order);
    return found.map((f) => f.finding);

    // Coordinate-compress one group's durations and keep its rolling baseline in
    // a Fenwick tree: insert, eviction and exact p95 rank queries in O(log U).
    function scanGroup(indices: readonly number[]): void {
        const gs = indices.map((i) => spans[i]!);
        const uniqueDurations = Array.from(new Set(gs.map((x) => x.durationMs))).sort((x, y) => x - y);
        const uniqueCount = uniqueDurations.length;
        const rankByDuration = new Map<number, number>();
        for (let u = 0; u < uniqueCount; u += 1) {
            rankByDuration.set(uniqueDurations[u]!, u + 1);
        }
        const spanRanks = new Int32Array(gs.length);
        for (let i = 0; i < gs.length; i += 1) {
            spanRanks[i] = rankByDuration.get(gs[i]!.durationMs)!;
        }
        const bit = new Int32Array(uniqueCount + 1);
        let maxPow2 = 1;
        while (maxPow2 <= (uniqueCount >>> 1)) {
            maxPow2 <<= 1;
        }
        const addRank = (idx: number, delta: number): void => {
            for (let i = idx; i <= uniqueCount; i += i & -i) {
                bit[i] = bit[i]! + delta;
            }
        };
        const kthDuration = (k: number): number => {
            let pos = 0;
            let acc = 0;
            for (let step = maxPow2; step > 0; step >>>= 1) {
                const next = pos + step;
                if (next <= uniqueCount && acc + bit[next]! < k) {
                    pos = next;
                    acc += bit[next]!;
                }
            }
            return uniqueDurations[pos]!;
        };

        let windowSize = 0;
        for (let i = 0; i < gs.length; i += 1) {
            const span = gs[i]!;
            if (windowSize >= minBaseline) {
                const rank = Math.min(Math.max(Math.ceil(0.95 * windowSize), 1), windowSize);
                const p95 = kthDuration(rank);
                if (span.durationMs > p95 * cfg.factor && span.durationMs - p95 >= cfg.minExcessMs) {
                    const ratio = p95 > 0 ? span.durationMs / p95 : Infinity;
                    found.push({
                        order: indices[i]!,
                        finding: makeFinding(
                            "latency-outlier",
                            span.durationMs > p95 * cfg.factor * 2 ? "critical" : "warning",
                            [span.start, span.end],
                            `Request ${span.requestId} took ${Math.round(span.durationMs)} ms, ${Number.isFinite(ratio) ? `${ratio.toFixed(1)}x` : "far above"} the rolling p95 of ${Math.round(p95)} ms over the previous ${windowSize} request(s).`,
                            {
                                request_id: span.requestId,
                                duration_ms: ms(span.end.mono_ns - span.start.mono_ns),
                                baseline_p95_ms: Math.round(p95),
                                baseline_requests: windowSize,
                                outcome: span.end.event_type === "request.failed" ? "failed" : "completed",
                            },
                        ),
                    });
                }
            }
            addRank(spanRanks[i]!, 1);
            windowSize += 1;
            if (windowSize > baselineSize) {
                addRank(spanRanks[i - baselineSize]!, -1);
                windowSize -= 1;
            }
        }
    }
};
