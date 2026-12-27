/**
 * Session comparison: A (baseline) vs B (candidate).
 */
import type { ObservatoryEvent } from "../protocol/events";
import { AlignmentCursor, alignmentDelta, alignUnits, type AlignedPair, type Alignment } from "./align";
import { METRICS, deltas, type MetricDelta, type MetricKey } from "./delta";
import { diffFindings, type FindingsDiff, type SubjectMap } from "./findings";
import { GraphDiffCursor, diffGraphs, type GraphDiff } from "./graphDiff";
import { analyzeSession, analyzeSessionAt, hasPagedUnitGroup, unitGroupMetricMask, unitGroupsShareKey, type AlignMode, type SessionAnalysis, type UnitStats } from "./summary";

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
function requestSubjectMap(a: SessionAnalysis, b: SessionAnalysis, requestAlignment?: () => Alignment): SubjectMap {
    if (b.findings.length === 0) {
        return (id) => id;
    }
    const left = a.groups.request;
    const right = b.groups.request;
    // Indexed request keys encode the bare id, so id alignment can only
    // pair equal subjects.
    if (hasPagedUnitGroup(left) && hasPagedUnitGroup(right) && unitGroupsShareKey(left, right)) {
        return (id) => id;
    }
    const alignment = requestAlignment?.() ?? alignUnits(left, right);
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
        findings: diffFindings(a.findings, b.findings, requestSubjectMap(a, b, mode === "request" ? () => alignment : undefined)),
        graph: diffGraphs(a.topology, b.topology),
    };
}

/** An ordinary mutable array whose entries are constructed when first observed. */
function lazyArray<S, T>(source: readonly S[], project: (item: S, index: number) => T, onMutation?: () => void): T[] {
    const target = new Array<T>(source.length).fill(undefined as T);
    const ready = new Uint8Array(source.length);
    const indexOf = (property: PropertyKey): number => {
        if (typeof property !== "string") return -1;
        const index = Number(property);
        return Number.isInteger(index) && index >= 0 && index < ready.length && String(index) === property ? index : -1;
    };
    const materialize = (index: number): void => {
        if (!ready[index]) {
            ready[index] = 1;
            target[index] = project(source[index]!, index);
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

/** Metrics shown per aligned unit (the totals table shows all of METRICS). */
export const ROW_METRICS: readonly MetricKey[] = [
    "ttftMs",
    "decodeTokPerSec",
    "promptTokens",
    "completionTokens",
    "costUsd",
    "retries",
    "cacheHitRate",
    "errors",
];

const presenceKeys = METRICS.map((metric) => metric.key);
const rowPresenceKeys = presenceKeys.filter((key) => ROW_METRICS.includes(key));
const presenceSlots = new Map(presenceKeys.map((key, index) => [key, index]));

interface AlignedMetricPresence {
    alignment: Alignment;
    pairs: Alignment["pairs"];
    valid: boolean;
    readMask: () => number | undefined;
}

const alignedMetricPresence = new WeakMap<Comparison, AlignedMetricPresence>();

/** Whether the aligned table has a value for a metric, including caller edits. */
export function hasAlignedMetric(comparison: Comparison, key: MetricKey): boolean {
    const cached = alignedMetricPresence.get(comparison);
    const slot = presenceSlots.get(key);
    if (cached?.valid && slot !== undefined && comparison.alignment === cached.alignment && comparison.alignment.pairs === cached.pairs) {
        const mask = cached.readMask();
        if (mask !== undefined) return (mask & (1 << slot)) !== 0;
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

export interface ComparisonPanelRow {
    readonly label: string;
    readonly status: AlignedRow["status"];
    readonly deltas: readonly MetricDelta[];
}

export interface ComparisonPanelWindow {
    readonly rows: readonly ComparisonPanelRow[];
    readonly shownMetrics: readonly MetricKey[];
}

const panelWindowReaders = new WeakMap<Comparison, (start: number, count: number) => ComparisonPanelWindow | undefined>();

/** Reads the table's visible data and establishes the same lazy delta caches. */
export function comparisonPanelWindow(comparison: Comparison, start = 0, count = 200): ComparisonPanelWindow {
    const cached = panelWindowReaders.get(comparison)?.(start, count);
    if (cached) return cached;
    const shownMetrics = rowPresenceKeys.filter((key) => hasAlignedMetric(comparison, key));
    return {
        rows: comparison.rows.slice(start, start + count).map((row) => {
            const values = shownMetrics.length ? alignedRowDeltas(row) : [];
            return { label: row.label, status: row.status, deltas: values };
        }),
        shownMetrics,
    };
}

/** Controller-owned immutable windows, reused until an aligned slot changes. */
class PanelWindowCursor {
    private alignment: Alignment | undefined;
    private rows: readonly ComparisonPanelRow[] = [];
    private readonly pairs = new WeakMap<AlignedPair, ComparisonPanelRow>();

    read(alignment: Alignment): readonly ComparisonPanelRow[] {
        if (alignment === this.alignment) return this.rows;
        const end = Math.min(alignment.pairs.length, 200);
        const delta = alignmentDelta(alignment);
        let rows: ComparisonPanelRow[];
        if (delta !== undefined && delta.previous.deref() === this.alignment && !delta.orderChanged) {
            rows = this.rows.slice(0, end);
            for (let index = rows.length; index < end; index += 1) {
                rows.push(this.row(alignment.pairs[index]!));
            }
            for (const index of delta.indices) {
                if (index >= 0 && index < end) rows[index] = this.row(alignment.pairs[index]!);
            }
        } else {
            rows = alignment.pairs.slice(0, end).map((pair) => this.row(pair));
        }
        this.alignment = alignment;
        return (this.rows = Object.freeze(rows));
    }

    private row(pair: AlignedPair): ComparisonPanelRow {
        let row = this.pairs.get(pair);
        if (row === undefined) {
            row = Object.freeze({ label: pair.label, status: pair.status, deltas: frozenDeltas(pair.a, pair.b) });
            this.pairs.set(pair, row);
        }
        return row;
    }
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
    private readonly windows = {
        run: new PanelWindowCursor(),
        request: new PanelWindowCursor(),
        turn: new PanelWindowCursor(),
    };


    read(a: SessionAnalysis, b: SessionAnalysis, mode: AlignMode): Comparison {
        if (!hasPagedUnitGroup(a.groups[mode]) || !hasPagedUnitGroup(b.groups[mode])) {
            return compareAnalyses(a, b, mode);
        }
        const canonical = this.alignments[mode].read(a.groups[mode], b.groups[mode]);
        const rowDeltas = this.rowDeltas;
        const presenceRef: { current: AlignedMetricPresence | undefined } = { current: undefined };
        const invalidate = () => { if (presenceRef.current) presenceRef.current.valid = false; };
        let rowsEdited = false;
        const invalidateRows = () => { rowsEdited = true; };
        let readWindow: readonly ComparisonPanelRow[] | undefined;
        const visiblePairs = new WeakMap<AlignedPair, AlignedPair>();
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
        const rows = lazyArray(canonical.pairs, (pair, index): AlignedRow => {
            let cached: MetricDelta[] | null = null;
            let template: readonly MetricDelta[] | undefined;
            const readTemplate = (): readonly MetricDelta[] => {
                if (template === undefined) {
                    const cachedRow = readWindow?.[index];
                    if (cachedRow !== undefined) {
                        template = cachedRow.deltas;
                        return template;
                    }
                    const visible = visiblePairs.get(pair) ?? pair;
                    const actualA = visible.a;
                    const actualB = visible.b;
                    if (actualA !== pair.a || actualB !== pair.b) {
                        template = frozenDeltas(actualA, actualB);
                    } else {
                        template = rowDeltas.get(pair);
                        if (template === undefined) {
                            template = frozenDeltas(pair.a, pair.b);
                            rowDeltas.set(pair, template);
                        }
                    }
                }
                return template;
            };
            const getter = (): MetricDelta[] => {
                invalidateRows();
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
            const visible = new Proxy(row, {
                set(target, property, value) {
                    invalidateRows();
                    return Reflect.set(target, property, value);
                },
                defineProperty(target, property, descriptor) {
                    invalidateRows();
                    return Reflect.defineProperty(target, property, descriptor);
                },
                deleteProperty(target, property) {
                    invalidateRows();
                    return Reflect.deleteProperty(target, property);
                },
            });
            rowDeltaReaders.set(visible, {
                getter: Object.getOwnPropertyDescriptor(row, "deltas")!.get as () => MetricDelta[],
                read: () => cached ?? readTemplate(),
            });
            return visible;
        }, invalidateRows);
        const requestAlignment = mode === "request"
            ? () => canonical
            : () => this.alignments.request.read(a.groups.request, b.groups.request);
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
        let maskRead = false;
        let metricMask: number | undefined;
        const presence: AlignedMetricPresence = {
            alignment,
            pairs: alignment.pairs,
            valid: true,
            readMask: () => {
                if (!maskRead) {
                    maskRead = true;
                    const aMask = unitGroupMetricMask(a.groups[mode]);
                    const bMask = unitGroupMetricMask(b.groups[mode]);
                    if (aMask !== undefined && bMask !== undefined) metricMask = aMask | bMask;
                }
                return metricMask;
            },
        };
        presenceRef.current = presence;
        alignedMetricPresence.set(comparison, presence);
        const windowCursor = this.windows[mode];
        let shownMetrics: readonly MetricKey[] | undefined;
        panelWindowReaders.set(comparison, (start, count) => {
            if (rowsEdited || !presence.valid || comparison.rows !== rows
                || comparison.alignment !== alignment || comparison.alignment.pairs !== presence.pairs
                || start !== 0 || count !== 200) return undefined;
            const windowRows = readWindow ??= windowCursor.read(canonical);
            shownMetrics ??= Object.freeze(rowPresenceKeys.filter((key) => hasAlignedMetric(comparison, key)));
            return { rows: windowRows, shownMetrics };
        });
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
