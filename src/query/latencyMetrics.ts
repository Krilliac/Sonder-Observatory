/**
 * Percentile and request-latency statistics derived from measured durations.
 */

export interface LatencyStats {
    count: number;
    p50Ms: number | null;
    p95Ms: number | null;
    maxMs: number | null;
}

/** Nearest-rank percentile of a list of numbers. */
export function percentile(values: readonly number[], p: number): number | null {
    const n = values.length;
    if (n === 0) {
        return null;
    }
    const sorted = Float64Array.from(values);
    sorted.sort();
    const rank = Math.ceil((p / 100) * n);
    const val = sorted[Math.min(Math.max(rank, 1), n) - 1]!;
    return val === 0 ? 0 : val;
}

export function latencyStats(durationsNs: readonly number[]): LatencyStats {
    const n = durationsNs.length;
    if (n === 0) {
        return { count: 0, p50Ms: null, p95Ms: null, maxMs: null };
    }
    const sorted = new Float64Array(n);
    for (let i = 0; i < n; i += 1) {
        sorted[i] = durationsNs[i]! / 1e6;
    }
    sorted.sort();
    const rank50 = Math.min(Math.max(Math.ceil(0.5 * n), 1), n) - 1;
    const rank95 = Math.min(Math.max(Math.ceil(0.95 * n), 1), n) - 1;
    const p50 = sorted[rank50]!;
    const p95 = sorted[rank95]!;
    const maxVal = sorted[n - 1]!;
    return {
        count: n,
        p50Ms: p50 === 0 ? 0 : p50,
        p95Ms: p95 === 0 ? 0 : p95,
        maxMs: maxVal === 0 ? 0 : maxVal,
    };
}

export function latencyByProducer(
    finished: readonly { producer: string; startNs: number; endNs: number | null }[],
): Record<string, LatencyStats> {
    const durationsByProducer = new Map<string, number[]>();
    let lastProducer = "";
    let lastList: number[] | undefined;
    for (let i = 0; i < finished.length; i += 1) {
        const s = finished[i]!;
        let list: number[];
        if (lastList !== undefined && s.producer === lastProducer) {
            list = lastList;
        } else {
            let existing = durationsByProducer.get(s.producer);
            if (!existing) {
                existing = [];
                durationsByProducer.set(s.producer, existing);
            }
            lastProducer = s.producer;
            lastList = existing;
            list = existing;
        }
        list.push(s.endNs! - s.startNs);
    }
    // No prototype: a producer named "__proto__" must be an own key, not the prototype setter.
    const requestLatencyByProducer = Object.create(null) as Record<string, LatencyStats>;
    for (const [producer, durations] of durationsByProducer) {
        requestLatencyByProducer[producer] = latencyStats(durations);
    }
    return requestLatencyByProducer;
}
