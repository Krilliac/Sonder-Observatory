import type { ObservatoryEvent } from "../protocol/events";
import { createIdentityKeys, tupleKey } from "../query/identity";
import { isEmbeddingRequestEvent, requestKindOf } from "../query/metrics";
import type { DiagnosticsConfig, Finding } from "./types";
import { makeFinding, ms } from "./util";
import { DiagnosticMap, DiagnosticRows } from "./persistent";

/** The latency detector's end-ordered rolling baseline, preserved across forks. */
export class LatencyIndex {
    private starts = new DiagnosticMap<ObservatoryEvent>();
    private queuedKinds = new DiagnosticMap<string>();
    private groups = new DiagnosticMap<readonly number[]>();
    private findings = new DiagnosticRows<Finding>();

    fork(): LatencyIndex {
        const copy = new LatencyIndex();
        copy.starts = this.starts.fork();
        copy.queuedKinds = this.queuedKinds.fork();
        copy.groups = this.groups.fork();
        copy.findings = this.findings.fork();
        return copy;
    }

    extend(events: readonly ObservatoryEvent[], cfg: DiagnosticsConfig["latency"]): Finding[] {
        if (!Number.isFinite(cfg.baselineSize) || cfg.baselineSize < 1 ||
            !Number.isFinite(cfg.minBaseline) || cfg.minBaseline < 1 ||
            !Number.isFinite(cfg.factor) || cfg.factor <= 0 ||
            !Number.isFinite(cfg.minExcessMs) || cfg.minExcessMs < 0) return [];
        const baselineSize = Math.floor(cfg.baselineSize);
        const minBaseline = Math.ceil(cfg.minBaseline);
        const keys = createIdentityKeys();
        for (const event of events) {
            const rid = event.request_id;
            if (!rid) continue;
            const stream = keys.stream(event);
            const key = tupleKey("latency-open", stream, rid);
            const type = event.event_type;
            if (type === "request.queued") {
                const kind = requestKindOf(event);
                if (kind !== null) this.queuedKinds.set(key, kind);
                if (isEmbeddingRequestEvent(event) && this.starts.get(key) === undefined) this.starts.set(key, event);
            } else if (type === "request.started") {
                this.starts.set(key, event);
            } else if (type === "request.cancelled") {
                this.starts.delete(key);
                this.queuedKinds.delete(key);
            } else if (type === "request.completed" || type === "request.failed") {
                const start = this.starts.get(key);
                const kind = requestKindOf(start ?? event) ?? (start ? requestKindOf(event) : null) ?? this.queuedKinds.get(key) ?? "";
                this.queuedKinds.delete(key);
                if (start === undefined) continue;
                this.starts.delete(key);
                if (!Number.isFinite(start.mono_ns) || !Number.isFinite(event.mono_ns) || event.mono_ns < start.mono_ns) continue;
                const durationMs = (event.mono_ns - start.mono_ns) / 1e6;
                const group = tupleKey("latency-group", keys.stream(start), kind);
                const window = this.groups.get(group) ?? [];
                if (window.length >= minBaseline) {
                    const sorted = window.slice().sort((a, b) => a - b);
                    const rank = Math.min(Math.max(Math.ceil(0.95 * window.length), 1), window.length);
                    const p95 = sorted[rank - 1]!;
                    if (durationMs > p95 * cfg.factor && durationMs - p95 >= cfg.minExcessMs) {
                        const ratio = p95 > 0 ? durationMs / p95 : Infinity;
                        this.findings.push(makeFinding(
                            "latency-outlier",
                            durationMs > p95 * cfg.factor * 2 ? "critical" : "warning",
                            [start, event],
                            `Request ${rid} took ${Math.round(durationMs)} ms, ${Number.isFinite(ratio) ? `${ratio.toFixed(1)}x` : "far above"} the rolling p95 of ${Math.round(p95)} ms over the previous ${window.length} request(s).`,
                            { request_id: rid, duration_ms: ms(event.mono_ns - start.mono_ns), baseline_p95_ms: Math.round(p95), baseline_requests: window.length, outcome: type === "request.failed" ? "failed" : "completed" },
                        ));
                    }
                }
                // The reference rank table uses Set, which canonicalizes signed zero.
                this.groups.set(group, [...window.slice(Math.max(0, window.length - baselineSize + 1)), durationMs === 0 ? 0 : durationMs]);
            }
        }
        return this.findings.array();
    }
}
