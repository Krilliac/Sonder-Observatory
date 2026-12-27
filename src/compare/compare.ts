/**
 * Session comparison: A (baseline) vs B (candidate).
 */
import type { ObservatoryEvent } from "../protocol/events";
import { AlignmentCursor, alignUnits, type AlignedPair, type Alignment } from "./align";
import { METRICS, deltas, type MetricDelta, type MetricKey } from "./delta";
import { diffFindings, type FindingsDiff, type SubjectMap } from "./findings";
import { GraphDiffCursor, diffGraphs, type GraphDiff } from "./graphDiff";
import { analyzeSession, analyzeSessionAt, unitGroupDelta, type AlignMode, type SessionAnalysis, type UnitGroup, type UnitStats } from "./summary";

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

/** An ordinary mutable array whose entries are constructed when first observed. */
function lazyArray<S, T>(source: readonly S[], project: (item: S) => T, onMutation?: () => void): T[] {
    const target = source.slice() as unknown as T[];
    const ready = new Uint8Array(source.length);
    const indexOf = (property: PropertyKey): number => {
        if (typeof property !== "string") return -1;
        const index = Number(property);
        return Number.isInteger(index) && index >= 0 && index < ready.length && String(index) === property ? index : -1;
    };
    const materialize = (index: number): void => {
        if (!ready[index]) {
            ready[index] = 1;
            target[index] = project(source[index]!);
        }
    };
    return new Proxy(target, {
        get(array, property, receiver) {
            const index = indexOf(property);
            if (index >= 0 && Object.hasOwn(array, property)) materialize(index);
            return Reflect.get(array, property, receiver);
        },
        getOwnPropertyDescriptor(array, property) {
            const index = indexOf(property);
            if (index >= 0 && Object.hasOwn(array, property)) materialize(index);
            return Reflect.getOwnPropertyDescriptor(array, property);
        },
        set(array, property, value) {
            onMutation?.();
            const index = indexOf(property);
            if (index >= 0) ready[index] = 1;
            return Reflect.set(array, property, value);
        },
        defineProperty(array, property, descriptor) {
            onMutation?.();
            const index = indexOf(property);
            if (index >= 0) {
                if (!Object.hasOwn(descriptor, "value") && !Object.hasOwn(descriptor, "get") && !Object.hasOwn(descriptor, "set") && Object.hasOwn(array, property)) materialize(index);
                ready[index] = 1;
            }
            return Reflect.defineProperty(array, property, descriptor);
        },
        deleteProperty(array, property) {
            onMutation?.();
            const index = indexOf(property);
            if (index >= 0) ready[index] = 1;
            return Reflect.deleteProperty(array, property);
        },
    });
}

const presenceKeys = METRICS.map((metric) => metric.key);
const presenceSlots = new Map(presenceKeys.map((key, index) => [key, index]));

interface MetricPresence {
    counts: Int32Array;
    immutable: boolean;
}

class MetricPresenceCursor {
    private group: UnitGroup | undefined;
    private value: MetricPresence | undefined;

    read(group: UnitGroup): MetricPresence {
        if (group === this.group) return this.value!;
        const delta = unitGroupDelta(group);
        let counts: Int32Array;
        let immutable = true;
        if (delta !== undefined && delta.previous === this.group && !delta.orderChanged && this.value?.immutable) {
            counts = this.value.counts.slice();
            for (const index of delta.indices) {
                const previous = this.group!.units[index];
                const current = group.units[index];
                if (previous) this.add(counts, previous, -1);
                if (current) {
                    this.add(counts, current, 1);
                    immutable &&= Object.isFrozen(current);
                }
            }
        } else {
            counts = new Int32Array(presenceKeys.length);
            for (const unit of group.units) {
                this.add(counts, unit, 1);
                immutable &&= Object.isFrozen(unit);
            }
        }
        this.group = group;
        return (this.value = { counts, immutable });
    }

    private add(counts: Int32Array, unit: UnitStats, direction: number): void {
        for (let index = 0; index < presenceKeys.length; index += 1) {
            if (unit[presenceKeys[index]!] !== null) counts[index] = counts[index]! + direction;
        }
    }
}

interface AlignedMetricPresence {
    alignment: Alignment;
    pairs: Alignment["pairs"];
    valid: boolean;
    read: () => [MetricPresence, MetricPresence];
}

const alignedMetricPresence = new WeakMap<Comparison, AlignedMetricPresence>();

/** Whether the aligned table has a value for a metric, including caller edits. */
export function hasAlignedMetric(comparison: Comparison, key: MetricKey): boolean {
    const cached = alignedMetricPresence.get(comparison);
    const slot = presenceSlots.get(key);
    if (cached?.valid && slot !== undefined && comparison.alignment === cached.alignment && comparison.alignment.pairs === cached.pairs) {
        const [a, b] = cached.read();
        if (a.immutable && b.immutable) return a.counts[slot]! + b.counts[slot]! > 0;
    }
    return comparison.alignment.pairs.some((pair) =>
        (pair.a !== null && pair.a[key] !== null) || (pair.b !== null && pair.b[key] !== null));
}

function editablePair(pair: AlignedPair, onMutation: () => void): AlignedPair {
    return new Proxy({ ...pair }, {
        set(target, property, value) {
            onMutation();
            return Reflect.set(target, property, value);
        },
        defineProperty(target, property, descriptor) {
            onMutation();
            return Reflect.defineProperty(target, property, descriptor);
        },
        deleteProperty(target, property) {
            onMutation();
            return Reflect.deleteProperty(target, property);
        },
    });
}

const rowDeltaReaders = new WeakMap<AlignedRow, {
    getter: () => MetricDelta[];
    read: () => readonly MetricDelta[];
}>();

/** Panel reads share a frozen template until a caller exposes writable deltas. */
export function alignedRowDeltas(row: AlignedRow): readonly MetricDelta[] {
    const internal = rowDeltaReaders.get(row);
    if (internal && Object.getOwnPropertyDescriptor(row, "deltas")?.get === internal.getter) return internal.read();
    return row.deltas;
}

function frozenDeltas(a: UnitStats | null, b: UnitStats | null): readonly MetricDelta[] {
    const values = deltas(a, b);
    for (const metric of values) Object.freeze(metric);
    return Object.freeze(values);
}

/** Incremental private templates with detached, writable publications for callers. */
export class ComparisonCursor {
    private readonly alignments = {
        run: new AlignmentCursor(),
        request: new AlignmentCursor(),
        turn: new AlignmentCursor(),
    };
    private readonly graphs = new GraphDiffCursor();
    private readonly rowDeltas = new WeakMap<AlignedPair, readonly MetricDelta[]>();
    private readonly presence = {
        run: { a: new MetricPresenceCursor(), b: new MetricPresenceCursor() },
        request: { a: new MetricPresenceCursor(), b: new MetricPresenceCursor() },
        turn: { a: new MetricPresenceCursor(), b: new MetricPresenceCursor() },
    };

    read(a: SessionAnalysis, b: SessionAnalysis, mode: AlignMode): Comparison {
        const canonical = this.alignments[mode].read(a.groups[mode], b.groups[mode]);
        const rowDeltaCache = this.rowDeltas;
        const visiblePairs = new WeakMap<AlignedPair, AlignedPair>();
        let counts: [MetricPresence, MetricPresence] | undefined;
        const cursors = this.presence[mode];
        const alignment: Alignment = {
            mode: canonical.mode,
            matchedBy: canonical.matchedBy,
            pairs: lazyArray(canonical.pairs, (pair) => {
                const visible = editablePair(pair, invalidate);
                visiblePairs.set(pair, visible);
                return visible;
            }, invalidate),
            inferred: canonical.inferred,
        };
        const presence: AlignedMetricPresence = {
            alignment,
            pairs: alignment.pairs,
            valid: true,
            read: () => (counts ??= [cursors.a.read(a.groups[mode]), cursors.b.read(b.groups[mode])]),
        };
        function invalidate(): void {
            presence.valid = false;
        }
        const rows = lazyArray(canonical.pairs, (pair): AlignedRow => {
            let cached: MetricDelta[] | null = null;
            let template: readonly MetricDelta[] | undefined;
            const readTemplate = (): readonly MetricDelta[] => {
                if (template === undefined) {
                    const visible = visiblePairs.get(pair) ?? pair;
                    const actualA = visible.a;
                    const actualB = visible.b;
                    if (actualA !== pair.a || actualB !== pair.b) {
                        template = frozenDeltas(actualA, actualB);
                    } else {
                        template = rowDeltaCache.get(pair);
                        if (template === undefined) {
                            template = frozenDeltas(pair.a, pair.b);
                            rowDeltaCache.set(pair, template);
                        }
                    }
                }
                return template;
            };
            const getter = (): MetricDelta[] => {
                if (cached === null) cached = readTemplate().map((metric) => ({ ...metric }));
                return cached;
            };
            const row: AlignedRow = {
                label: pair.label,
                status: pair.status,
                get deltas(): MetricDelta[] {
                    return getter();
                },
            };
            rowDeltaReaders.set(row, {
                getter: Object.getOwnPropertyDescriptor(row, "deltas")!.get as () => MetricDelta[],
                read: () => cached ?? readTemplate(),
            });
            return row;
        });
        const requestAlignment = mode === "request"
            ? canonical
            : this.alignments.request.read(a.groups.request, b.groups.request);
        const comparison: Comparison = {
            mode,
            a,
            b,
            totals: deltas(a.totals, b.totals),
            alignment,
            rows,
            findings: diffFindings(a.findings, b.findings, requestSubjectMap(a, b, requestAlignment)),
            graph: this.graphs.read(a.topology, b.topology),
        };
        alignedMetricPresence.set(comparison, presence);
        return comparison;
    }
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
