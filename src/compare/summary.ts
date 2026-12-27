/**
 * Per-session analysis for the comparison view: one pass over a session's
 * events producing whole-session totals and per-unit stats for each
 * alignment mode (run, request, turn).
 *
 * Built only on public APIs: deriveMetrics() request spans (src/query),
 * runDiagnostics() (src/diagnostics), deriveTopology() (src/topology) and
 * the attribute readers (src/query/attributes.ts, ./readers.ts). Every
 * number is read from events or derived from them; a metric that no event
 * supports is null ("n/a"), never zero.
 */
import { runDiagnostics, type Finding } from "../diagnostics";
import { diagnosticsAtImmutable } from "../diagnostics/indexed";
import type { ObservatoryEvent } from "../protocol/events";
import { outputTokenCount } from "../query/attributes";
import { classifyEvent, isErrorEvent } from "../query/classify";
import type { EventFilterRange } from "../query/eventFilterIndex";
import { isPrefillDecodeEvent } from "../query/prefillDecode";
import { type HistoryBookmarkIndex, type HistoryBookmarkStats } from "../query/historyBookmark";
import { createHistoryCheckpointQuery } from "../query/historyCheckpoint";
import { createIdentityKeys, tupleKey, type IdentityKeys } from "../query/identity";
import { registerIndexStatsGetter } from "../query/indexStatsRegistry";
import { getSharedHistoryOrdinals, type SharedHistoryOrdinalSidecar } from "../query/sharedOrdinals";
import { deriveMetrics, type DecodeWindow } from "../query/metrics";
import { cachedMetrics } from "../query/metricsIndex";
import { isSyntheticProducer } from "../recording/sobs";
import { isOrdered, markOrdered } from "../replay/lookup";
import { compareEvents } from "../replay/order";
import { deriveTopology, topologyAt, type TopologyGraph } from "../topology";
import { METRICS } from "./delta";
import { OrderedPages, type OrderedRows } from "./orderedPages";
import {
    budgetPressureFraction,
    cacheLookup,
    costBudgetUsd,
    costUsd,
    isRequestOutcome,
    isRetry,
    promptTokens,
    reportedCompletionTokens,
    reportedDecodeRate,
    turnId,
} from "./readers";

export type AlignMode = "run" | "request" | "turn";

export const ALIGN_MODES: readonly AlignMode[] = ["run", "request", "turn"];

/** Facts about one request, in the order requests started. */
export interface RequestFacts {
    requestId: string;
    /**
     * Unit key: stable across sessions, scoped by producer (name, node) and the
     * ordinal of the producer instance within the session, then the request id.
     */
    unitKey: string;
    /** Display label: the request id, with a producer suffix only when the id collides in the session. */
    label: string;
    runId: string | null;
    /** Turn as reported by the producer, or null. */
    turn: string | null;
    startNs: number;
    outcome: "completed" | "failed" | "cancelled" | "open";
    /** Time to first token (first `inference.token.generated`), or the reported `ttft_ms`. */
    ttftMs: number | null;
    ttftSource: "derived" | "reported" | null;
    /** Tokens counted from per-token events (`unit: "chunk"` output is never counted). */
    streamedTokens: number;
    firstTokenNs: number | null;
    lastTokenNs: number | null;
    /** Reported decode rate, else streamed tokens after the first over the first..last token window. */
    decodeTokPerSec: number | null;
    decodeSource: "reported" | "derived" | null;
    promptTokens: number | null;
    completionTokens: number | null;
    costUsd: number | null;
}

/** Stats for a session or one aligned unit (run, request or turn). */
export interface UnitStats {
    key: string;
    label: string;
    /** Bare request id of a request unit (finding subjects use bare ids). */
    requestId?: string;
    firstNs: number;
    events: number;
    requests: number;
    failedRequests: number;
    ttftMs: number | null;
    ttftP95Ms: number | null;
    decodeTokPerSec: number | null;
    promptTokens: number | null;
    completionTokens: number | null;
    costUsd: number | null;
    /** Session totals only: cost / declared cost budget. */
    costBudgetFraction: number | null;
    /** Peak `used_fraction` over `guard.budget_pressure` events. */
    budgetPeakFraction: number | null;
    retries: number;
    cacheHits: number;
    cacheMisses: number;
    cacheHitRate: number | null;
    errors: number;
}

export interface UnitGroup {
    mode: AlignMode;
    /** "reported": keys come from producer ids; "inferred": turn order from request start order. */
    keySource: "reported" | "inferred";
    units: UnitStats[];
    /** Events that could not be attributed to a unit (still counted in totals). */
    unattributedEvents: number;
}

export interface UnitGroupDelta {
    previous: UnitGroup;
    indices: readonly number[];
    orderChanged: boolean;
}

const publishedGroupRows = new WeakMap<UnitGroup, OrderedPages<UnitStats>>();
const groupPredecessors = new WeakMap<UnitGroup, WeakRef<UnitGroup>>();

/** Compatibility metadata for callers following consecutive publications. */
export function unitGroupDelta(group: UnitGroup): UnitGroupDelta | undefined {
    const previous = groupPredecessors.get(group)?.deref();
    return previous ? unitGroupChange(previous, group) : undefined;
}
const pageMetricMasks = new WeakMap<readonly UnitStats[], number>();
const publishedMetricMasks = new WeakMap<UnitGroup, number>();
const groupKeyTests = new WeakMap<UnitGroup, { keys: Set<string>; pages: WeakMap<readonly UnitStats[], boolean> }>();

export function hasPagedUnitGroup(group: UnitGroup): boolean {
    return publishedGroupRows.has(group);
}

export function unitGroupsShareKey(a: UnitGroup, b: UnitGroup): boolean {
    const pages = publishedGroupRows.get(b);
    let tests = groupKeyTests.get(a);
    if (!tests) {
        const keys = new Set<string>();
        for (const unit of unitGroupRows(a)) keys.add(unit.key);
        tests = { keys, pages: new WeakMap() };
        if (hasPagedUnitGroup(a)) groupKeyTests.set(a, tests);
    }
    if (!tests.keys.size) return false;
    if (!pages) {
        for (const unit of unitGroupRows(b)) if (tests.keys.has(unit.key)) return true;
        return false;
    }
    for (const page of pages.pages()) {
        let hasShared = tests.pages.get(page);
        if (hasShared === undefined) {
            hasShared = page.some((unit) => tests.keys.has(unit.key));
            tests.pages.set(page, hasShared);
        }
        if (hasShared) return true;
    }
    return false;
}

/** The controller reads the shared pages without materializing a public array. */
export function unitGroupRows(group: UnitGroup): OrderedRows<UnitStats> {
    const pages = publishedGroupRows.get(group);
    if (pages) return pages;
    const units = group.units;
    return {
        length: units.length,
        get: (index) => units[index],
        [Symbol.iterator]: () => units[Symbol.iterator](),
    };
}

export function unitGroupMetricMask(group: UnitGroup): number | undefined {
    const pages = publishedGroupRows.get(group);
    if (!pages) return undefined;
    let mask = publishedMetricMasks.get(group);
    if (mask !== undefined) return mask;
    mask = 0;
    for (const page of pages.pages()) {
        let pageMask = pageMetricMasks.get(page);
        if (pageMask === undefined) {
            pageMask = 0;
            for (const unit of page) {
                for (let i = 0; i < METRICS.length; i += 1) {
                    if (unit[METRICS[i]!.key] !== null) pageMask |= 1 << i;
                }
            }
            pageMetricMasks.set(page, pageMask);
        }
        mask |= pageMask;
    }
    publishedMetricMasks.set(group, mask);
    return mask;
}

/** Compare any two publications, including independent checkpoint branches. */
export function unitGroupChange(previous: UnitGroup, current: UnitGroup, limit?: number): UnitGroupDelta | undefined {
    const before = publishedGroupRows.get(previous);
    const after = publishedGroupRows.get(current);
    if (!before || !after || previous.keySource !== current.keySource) return undefined;
    const indices: number[] = [];
    let orderChanged = false;
    after.changedIndices(before, (index) => {
        indices.push(index);
        const a = before.get(index);
        const b = after.get(index);
        if (a && b && a.key !== b.key) orderChanged = true;
    }, limit ?? Math.max(before.length, after.length));
    return { previous, indices, orderChanged };
}

function publishGroup(
    mode: AlignMode,
    keySource: UnitGroup["keySource"],
    pages: OrderedPages<UnitStats>,
    unattributedEvents: number,
): UnitGroup {
    const snapshot = pages.fork();
    const target: UnitGroup = { mode, keySource, units: [], unattributedEvents };
    const materialize = (): void => {
        if (!Object.isFrozen(target)) {
            target.units = snapshot.toArray();
            Object.freeze(target.units);
            Object.freeze(target);
        }
    };
    // The public shape is a frozen, plain record with a real frozen array.
    // Reflection on that record takes the same materialization path as a read.
    const group = new Proxy(target, {
        get(record, key, receiver) {
            if (key === "units") materialize();
            return Reflect.get(record, key, receiver);
        },
        getOwnPropertyDescriptor(record, key) {
            materialize();
            return Reflect.getOwnPropertyDescriptor(record, key);
        },
        isExtensible(record) {
            materialize();
            return Reflect.isExtensible(record);
        },
        preventExtensions(record) {
            materialize();
            return Reflect.preventExtensions(record);
        },
        defineProperty(record, key, descriptor) {
            materialize();
            return Reflect.defineProperty(record, key, descriptor);
        },
        setPrototypeOf(record, prototype) {
            materialize();
            return Reflect.setPrototypeOf(record, prototype);
        },
        set: () => false,
        deleteProperty(record, key) {
            return !Object.hasOwn(record, key);
        },
    });
    publishedGroupRows.set(group, snapshot);
    return group;
}

export interface SessionAnalysis {
    eventCount: number;
    synthetic: boolean;
    sessionIds: string[];
    requests: RequestFacts[];
    totals: UnitStats;
    costBudgetUsd: number | null;
    groups: Record<AlignMode, UnitGroup>;
    findings: Finding[];
    topology: TopologyGraph;
}

function str(value: unknown): string | null {
    return typeof value === "string" && value !== "" ? value : null;
}

function percentileSorted(sorted: readonly number[], p: number): number {
    const rank = Math.ceil((p / 100) * sorted.length);
    return sorted[Math.min(Math.max(rank, 1), sorted.length) - 1]!;
}

interface UnitAccumulator {
    firstNs: number;
    events: number;
    requests: number;
    failedRequests: number;
    ttfts: number[] | OrderedPages<number> | null;
    decodeTokens: number;
    decodeSeconds: number;
    promptSum: number;
    hasPrompt: boolean;
    completionSum: number;
    hasCompletion: boolean;
    costSum: number;
    hasCost: boolean;
    budgetPeak: number | null;
    retries: number;
    hits: number;
    misses: number;
    errors: number;
}

function createAccumulator(): UnitAccumulator {
    return {
        firstNs: Number.POSITIVE_INFINITY,
        events: 0,
        requests: 0,
        failedRequests: 0,
        ttfts: null,
        decodeTokens: 0,
        decodeSeconds: 0,
        promptSum: 0,
        hasPrompt: false,
        completionSum: 0,
        hasCompletion: false,
        costSum: 0,
        hasCost: false,
        budgetPeak: null,
        retries: 0,
        hits: 0,
        misses: 0,
        errors: 0,
    };
}

function getOrCreateAcc(map: Map<string, UnitAccumulator>, key: string): UnitAccumulator {
    let acc = map.get(key);
    if (!acc) {
        acc = createAccumulator();
        map.set(key, acc);
    }
    return acc;
}

function addEventToAcc(
    acc: UnitAccumulator,
    monoNs: number,
    retry: number,
    hit: number,
    miss: number,
    err: number,
    budgetPressure: number | null,
): void {
    if (acc.events === 0) {
        acc.firstNs = monoNs;
    }
    acc.events += 1;
    acc.retries += retry;
    acc.hits += hit;
    acc.misses += miss;
    acc.errors += err;
    if (budgetPressure !== null && (acc.budgetPeak === null || budgetPressure > acc.budgetPeak)) {
        acc.budgetPeak = budgetPressure;
    }
}

function addRequestToAcc(acc: UnitAccumulator, r: RequestFacts): void {
    acc.requests += 1;
    acc.firstNs = Math.min(acc.firstNs, r.startNs);
    if (r.outcome === "failed") {
        acc.failedRequests += 1;
    }
    if (r.ttftMs !== null) {
        if (!acc.ttfts) {
            acc.ttfts = [r.ttftMs];
        } else if (acc.ttfts instanceof OrderedPages) {
            acc.ttfts.set(acc.ttfts.length, r.ttftMs);
        } else {
            acc.ttfts.push(r.ttftMs);
        }
    }
    if (r.decodeTokPerSec !== null) {
        const n = r.completionTokens ?? r.streamedTokens;
        if (n > 0) {
            acc.decodeTokens += n;
            acc.decodeSeconds += n / r.decodeTokPerSec;
        }
    }
    if (r.promptTokens !== null) {
        acc.hasPrompt = true;
        acc.promptSum += r.promptTokens;
    }
    if (r.completionTokens !== null) {
        acc.hasCompletion = true;
        acc.completionSum += r.completionTokens;
    }
    if (r.costUsd !== null) {
        acc.hasCost = true;
        acc.costSum += r.costUsd;
    }
}

function finalizeUnit(key: string, label: string, acc: UnitAccumulator): UnitStats {
    let ttftMs: number | null = null;
    let ttftP95Ms: number | null = null;
    const ttfts = acc.ttfts instanceof OrderedPages ? acc.ttfts.toArray() : acc.ttfts;
    if (ttfts !== null && ttfts.length > 0) {
        if (ttfts.length === 1) {
            ttftMs = ttfts[0]!;
            ttftP95Ms = ttfts[0]!;
        } else {
            ttfts.sort((a, b) => a - b);
            ttftMs = percentileSorted(ttfts, 50);
            ttftP95Ms = percentileSorted(ttfts, 95);
        }
    }
    return {
        key,
        label,
        firstNs: Number.isFinite(acc.firstNs) ? acc.firstNs : 0,
        events: acc.events,
        requests: acc.requests,
        failedRequests: acc.failedRequests,
        ttftMs,
        ttftP95Ms,
        decodeTokPerSec: acc.decodeSeconds > 0 ? acc.decodeTokens / acc.decodeSeconds : null,
        promptTokens: acc.hasPrompt ? acc.promptSum : null,
        completionTokens: acc.hasCompletion ? acc.completionSum : null,
        costUsd: acc.hasCost ? acc.costSum : null,
        costBudgetFraction: null,
        budgetPeakFraction: acc.budgetPeak,
        retries: acc.retries,
        cacheHits: acc.hits,
        cacheMisses: acc.misses,
        cacheHitRate: acc.hits + acc.misses > 0 ? acc.hits / (acc.hits + acc.misses) : null,
        errors: acc.errors,
    };
}

const inferredTurnUnits = new WeakMap<UnitStats, Map<number, UnitStats>>();
const inferredTurnLeaves = new WeakMap<readonly UnitStats[], readonly UnitStats[]>();

/** Inferred turns share request rows and construct their public record on observation. */
class InferredTurnPages extends OrderedPages<UnitStats> {
    constructor(private readonly facts: OrderedPages<RequestFacts>, private readonly rows: OrderedPages<UnitStats>) {
        super();
    }

    override get length(): number { return this.rows.length; }

    override get(index: number): UnitStats | undefined {
        const source = this.rows.get(index);
        if (!source) return undefined;
        let positions = inferredTurnUnits.get(source);
        const previous = positions?.get(index);
        if (previous) return previous;
        const acc = createAccumulator();
        acc.firstNs = source.firstNs;
        acc.events = source.events;
        acc.retries = source.retries;
        acc.hits = source.cacheHits;
        acc.misses = source.cacheMisses;
        acc.errors = source.errors;
        acc.budgetPeak = source.budgetPeakFraction;
        addRequestToAcc(acc, this.facts.get(index)!);
        const key = `#${index + 1}`;
        const unit = Object.freeze(finalizeUnit(key, key, acc));
        if (!positions) inferredTurnUnits.set(source, positions = new Map());
        positions.set(index, unit);
        return unit;
    }

    override fork(): OrderedPages<UnitStats> { return new InferredTurnPages(this.facts, this.rows); }

    override toArray(): UnitStats[] { return Array.from(this); }

    override *pages(): IterableIterator<readonly UnitStats[]> {
        let start = 0;
        for (const source of this.rows.pages()) {
            let leaf = inferredTurnLeaves.get(source);
            if (!leaf) {
                leaf = source.map((_, offset) => this.get(start + offset)!);
                inferredTurnLeaves.set(source, leaf);
            }
            yield leaf;
            start += source.length;
        }
    }

    override *[Symbol.iterator](): IterableIterator<UnitStats> {
        for (let index = 0; index < this.length; index += 1) yield this.get(index)!;
    }

    override changedIndices(previous: OrderedPages<UnitStats>, visit: (index: number) => void, limit = this.length): void {
        this.rows.changedIndices(previous instanceof InferredTurnPages ? previous.rows : previous, visit, limit);
    }
}

function sortUnitsIfNeeded(units: UnitStats[]): UnitStats[] {
    for (let i = 1; i < units.length; i += 1) {
        const a = units[i - 1]!;
        const b = units[i]!;
        if (a.firstNs > b.firstNs || (a.firstNs === b.firstNs && a.key > b.key)) {
            units.sort((x, y) => x.firstNs - y.firstNs || (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
            break;
        }
    }
    return units;
}

// Printable ASCII without `"` (0x22) or `\` (0x5c): JSON.stringify(s) === `"${s}"`.
const NEEDS_JSON_ESCAPE = /[^\x20-\x21\x23-\x5b\x5d-\x7e]/;

function buildRequestFacts(events: readonly ObservatoryEvent[], skipMetricsCache = false): {
    requests: RequestFacts[];
    lookupIndex: (stream: string, requestId: string) => number | undefined;
    idKeys: ReturnType<typeof createIdentityKeys>;
} {
    const spans = (skipMetricsCache ? deriveMetrics(events) : (cachedMetrics(events) ?? deriveMetrics(events))).requests;
    const idKeys = createIdentityKeys();
    // Stream -> producer (name, node) plus precomputed unit-key prefix. Instance ids are
    // deliberately not part of a unit key: a producer restart must not move later requests
    // onto different keys.
    const streamProducer = new Map<string, { name: string; node: string; reqPrefix: string }>();
    for (let i = 0; i < events.length; i += 1) {
        const e = events[i]!;
        const stream = idKeys.stream(e);
        if (!streamProducer.has(stream)) {
            const name = e.producer.name;
            const node = e.producer.node_id;
            streamProducer.set(stream, {
                name,
                node,
                reqPrefix: `obs-key/1:["req",${JSON.stringify(name)},${JSON.stringify(node)},"`,
            });
        }
    }
    // Requests are scoped by (stream, request_id): two streams, or a restarted
    // producer instance, may reuse a request_id and must stay separate.
    let requests: RequestFacts[] = [];
    let streams: string[] = [];
    const indexByStream = new Map<string, Map<string, number>>();
    let lastLookupStream = "";
    let lastLookupMap: Map<string, number> | undefined;
    const lookupIndex = (stream: string, requestId: string): number | undefined => {
        if (stream !== lastLookupStream) {
            lastLookupStream = stream;
            lastLookupMap = indexByStream.get(stream);
        }
        return lastLookupMap?.get(requestId);
    };
    const setIndex = (stream: string, requestId: string, idx: number): void => {
        let byReq = indexByStream.get(stream);
        if (!byReq) {
            byReq = new Map();
            indexByStream.set(stream, byReq);
        }
        byReq.set(requestId, idx);
        if (stream === lastLookupStream) {
            lastLookupMap = byReq;
        }
    };
    // Start time, then request id, then canonical scoped request key; 0 only for truly equal facts.
    const compareAt = (ia: number, ib: number): number => {
        const a = requests[ia]!;
        const b = requests[ib]!;
        if (a.startNs !== b.startNs) {
            return a.startNs < b.startNs ? -1 : 1;
        }
        if (a.requestId !== b.requestId) {
            return a.requestId < b.requestId ? -1 : 1;
        }
        const sa = idKeys.request(streams[ia]!, a.requestId);
        const sb = idKeys.request(streams[ib]!, b.requestId);
        return sa === sb ? 0 : sa < sb ? -1 : 1;
    };
    let spanDecode: Map<number, DecodeWindow> | null = null;
    for (let i = 0; i < spans.length; i += 1) {
        const s = spans[i]!;
        const fact: RequestFacts = {
            requestId: s.requestId,
            unitKey: "",
            label: s.requestId,
            runId: null,
            turn: null,
            startNs: s.startNs,
            outcome: s.outcome,
            ttftMs: s.firstTokenNs !== null ? (s.firstTokenNs - s.startNs) / 1e6 : null,
            ttftSource: s.firstTokenNs !== null ? "derived" : null,
            streamedTokens: s.tokens,
            firstTokenNs: s.firstTokenNs,
            lastTokenNs: null,
            decodeTokPerSec: null,
            decodeSource: null,
            promptTokens: null,
            completionTokens: null,
            costUsd: null,
        };
        const existingIdx = lookupIndex(s.streamKey, s.requestId);
        const idx = existingIdx ?? requests.length;
        if (existingIdx !== undefined) {
            requests[existingIdx] = fact;
            streams[existingIdx] = s.streamKey;
        } else {
            setIndex(s.streamKey, s.requestId, idx);
            requests.push(fact);
            streams.push(s.streamKey);
        }
        if (s.decode) {
            spanDecode ??= new Map();
            spanDecode.set(idx, s.decode);
        }
    }
    let reportedRate: Map<number, number> | null = null;
    let cost: Map<number, number> | null = null;
    for (let i = 0; i < events.length; i += 1) {
        const e = events[i]!;
        const rid = str(e.request_id);
        const idx = rid !== null ? lookupIndex(idKeys.stream(e), rid) : undefined;
        if (idx === undefined) {
            continue;
        }
        const r = requests[idx]!;
        r.runId ??= str(e.run_id);
        r.turn ??= turnId(e);
        const p = promptTokens(e);
        if (p !== null) {
            r.promptTokens = Math.max(r.promptTokens ?? 0, p);
        }
        if (e.event_type === "inference.token.generated" && outputTokenCount(e) !== null) {
            r.lastTokenNs = e.mono_ns;
        }
        const rate = reportedDecodeRate(e);
        if (rate !== null) {
            reportedRate ??= new Map();
            reportedRate.set(idx, rate);
        }
        if (isRequestOutcome(e)) {
            r.completionTokens ??= reportedCompletionTokens(e);
            const c = costUsd(e);
            if (c !== null) {
                cost ??= new Map();
                cost.set(idx, (cost.get(idx) ?? 0) + c);
            }
            const ttft = e.attributes.ttft_ms;
            if (r.ttftMs === null && typeof ttft === "number" && Number.isFinite(ttft) && ttft >= 0) {
                r.ttftMs = ttft;
                r.ttftSource = "reported";
            }
        }
    }
    let sorted = true;
    for (let i = 0; i < requests.length; i += 1) {
        const r = requests[i]!;
        r.costUsd = cost !== null ? (cost.get(i) ?? null) : null;
        if (r.completionTokens === null && r.streamedTokens > 0) {
            r.completionTokens = r.streamedTokens;
        }
        const reported = reportedRate !== null ? reportedRate.get(i) : undefined;
        if (reported !== undefined) {
            r.decodeTokPerSec = reported;
            r.decodeSource = "reported";
        } else if (r.firstTokenNs !== null && r.lastTokenNs !== null && r.streamedTokens >= 2 && r.lastTokenNs > r.firstTokenNs) {
            r.decodeTokPerSec = (r.streamedTokens - 1) / ((r.lastTokenNs - r.firstTokenNs) / 1e9);
            r.decodeSource = "derived";
        } else if (spanDecode !== null) {
            // Chunk-streamed output (no per-token events): the backend count over
            // the request's decode window (query/metrics.ts), never the chunk count.
            const d = spanDecode.get(i);
            if (d && d.tokens > 0 && d.ns > 0) {
                r.decodeTokPerSec = d.tokens / (d.ns / 1e9);
                r.decodeSource = "derived";
            }
        }
        if (sorted && i > 0 && compareAt(i - 1, i) > 0) {
            sorted = false;
        }
    }
    if (!sorted) {
        const order = Array.from({ length: requests.length }, (_, i) => i);
        order.sort(compareAt);
        const nextRequests = new Array<RequestFacts>(requests.length);
        const nextStreams = new Array<string>(streams.length);
        indexByStream.clear();
        lastLookupStream = "";
        lastLookupMap = undefined;
        for (let i = 0; i < order.length; i += 1) {
            const srcIdx = order[i]!;
            const req = requests[srcIdx]!;
            const stream = streams[srcIdx]!;
            nextRequests[i] = req;
            nextStreams[i] = stream;
            setIndex(stream, req.requestId, i);
        }
        requests = nextRequests;
        streams = nextStreams;
    }
    // Unit keys and labels, in start order: (name, node, request id), plus the occurrence
    // index only when that id repeats within the same (name, node) in this session.
    const idCount = new Map<string, number>();
    for (let i = 0; i < requests.length; i += 1) {
        const rid = requests[i]!.requestId;
        idCount.set(rid, (idCount.get(rid) ?? 0) + 1);
    }
    const emptyProd = { name: "", node: "", reqPrefix: 'obs-key/1:["req","","","' };
    let occurrence: Map<string, number> | null = null;
    for (let i = 0; i < requests.length; i += 1) {
        const r = requests[i]!;
        const prod = streamProducer.get(streams[i]!) ?? emptyProd;
        const count = idCount.get(r.requestId) ?? 0;
        if (count <= 1) {
            r.unitKey = NEEDS_JSON_ESCAPE.test(r.requestId)
                ? tupleKey("req", prod.name, prod.node, r.requestId)
                : `${prod.reqPrefix}${r.requestId}"]`;
            continue;
        }
        occurrence ??= new Map();
        const slot = tupleKey("req-slot", prod.name, prod.node, r.requestId);
        const n = occurrence.get(slot) ?? 0;
        occurrence.set(slot, n + 1);
        r.unitKey = n === 0 ? tupleKey("req", prod.name, prod.node, r.requestId) : tupleKey("req", prod.name, prod.node, r.requestId, String(n));
        r.label = `${r.requestId} (${prod.name}@${prod.node}${n === 0 ? "" : ` #${n + 1}`})`;
    }
    return { requests, lookupIndex, idKeys };
}

/** Request facts in request start order (events must be in replay order). */
export function requestFacts(events: readonly ObservatoryEvent[]): RequestFacts[] {
    return buildRequestFacts(events).requests;
}

export interface RangeRequestFactRow extends RequestFacts {
    streamKey: string;
    producerName: string;
    nodeId: string;
    incomplete: boolean;
}

export interface RangeRequestFactsReport {
    rows: RangeRequestFactRow[];
    totalMatching: number;
    truncated: boolean;
    maxRows: number;
}

export interface BuildRangeRequestFactsOptions {
    /** Maximum rows returned. Default 500. */
    maxRows?: number;
}

const DEFAULT_RANGE_REQUEST_FACTS_MAX_ROWS = 500;

function finiteRangeBound(value: number | null | undefined): number | null {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Bounded standalone range request-metrics projection backed directly by
 * `requestFacts` (Wave-6 Orphan #13). Preserves producer-stream scoping when
 * two producers share a `request_id`, includes complete lifecycles overlapping
 * `[fromNs, toNs]`, marks open/incomplete lifecycles explicitly, and caps
 * returned rows.
 */
export function buildRangeRequestFacts(
    events: readonly ObservatoryEvent[],
    range: EventFilterRange = {},
    options: BuildRangeRequestFactsOptions = {},
): RangeRequestFactsReport {
    const rawCap = options.maxRows ?? DEFAULT_RANGE_REQUEST_FACTS_MAX_ROWS;
    const maxRows = Number.isFinite(rawCap) ? Math.max(0, Math.floor(rawCap)) : DEFAULT_RANGE_REQUEST_FACTS_MAX_ROWS;
    const ordered = orderForAnalysis(events);
    if (ordered.length === 0) {
        return { rows: [], totalMatching: 0, truncated: false, maxRows };
    }
    const from = finiteRangeBound(range.fromNs) ?? Number.NEGATIVE_INFINITY;
    const to = finiteRangeBound(range.toNs) ?? Number.POSITIVE_INFINITY;
    const cls = range.cls ?? "all";
    const text = (range.text ?? "").trim().toLowerCase();
    const hasFilter = cls !== "all" || text.length > 0 || from !== Number.NEGATIVE_INFINITY || to !== Number.POSITIVE_INFINITY;

    const idKeys = createIdentityKeys();
    const overlappingKeys = new Set<string>();
    for (let i = 0; i < ordered.length; i += 1) {
        const e = ordered[i]!;
        const rid = str(e.request_id);
        if (rid === null) {
            continue;
        }
        const streamKey = idKeys.stream(e);
        const scopedKey = idKeys.request(streamKey, rid);
        if (!hasFilter) {
            overlappingKeys.add(scopedKey);
            continue;
        }
        if (
            Number.isFinite(e.mono_ns) &&
            e.mono_ns >= from &&
            e.mono_ns <= to &&
            (cls === "all" || (cls === "prefill_decode" ? isPrefillDecodeEvent(e) : classifyEvent(e) === cls)) &&
            (text === "" ||
                `${e.event_type} ${e.event_id} ${e.request_id ?? ""} ${e.run_id ?? ""} ${e.agent_id ?? ""} ${e.producer.name}`
                    .toLowerCase()
                    .includes(text))
        ) {
            overlappingKeys.add(scopedKey);
        }
    }
    if (overlappingKeys.size === 0) {
        return { rows: [], totalMatching: 0, truncated: false, maxRows };
    }
    const scopedEvents = hasFilter
        ? ordered.filter((e) => {
              const rid = str(e.request_id);
              return rid !== null && overlappingKeys.has(idKeys.request(idKeys.stream(e), rid));
          })
        : ordered;

    // Partition by streamKey so colliding request_ids across two producers keep
    // exact producer-stream attribution while delegating metric computation to `requestFacts`.
    const eventsByStream = new Map<string, ObservatoryEvent[]>();
    const streamMeta = new Map<string, { producerName: string; nodeId: string; instanceId: string | null }>();
    for (let i = 0; i < scopedEvents.length; i += 1) {
        const e = scopedEvents[i]!;
        const streamKey = idKeys.stream(e);
        let list = eventsByStream.get(streamKey);
        if (list === undefined) {
            list = [];
            eventsByStream.set(streamKey, list);
            streamMeta.set(streamKey, {
                producerName: e.producer.name,
                nodeId: e.producer.node_id,
                instanceId: str(e.producer.instance_id),
            });
        }
        list.push(e);
    }

    const allRows: RangeRequestFactRow[] = [];
    const instanceByStream = new Map<string, string | null>();
    const idCount = new Map<string, number>();
    for (const [streamKey, list] of eventsByStream) {
        const meta = streamMeta.get(streamKey)!;
        instanceByStream.set(streamKey, meta.instanceId);
        const facts = requestFacts(list);
        for (let i = 0; i < facts.length; i += 1) {
            const fact = facts[i]!;
            idCount.set(fact.requestId, (idCount.get(fact.requestId) ?? 0) + 1);
            allRows.push({
                ...fact,
                streamKey,
                producerName: meta.producerName,
                nodeId: meta.nodeId,
                incomplete: fact.outcome === "open",
            });
        }
    }
    // Disambiguate colliding request_ids across producers cleanly in start order.
    allRows.sort((a, b) => {
        if (a.startNs !== b.startNs) {
            return a.startNs < b.startNs ? -1 : 1;
        }
        if (a.requestId !== b.requestId) {
            return a.requestId < b.requestId ? -1 : 1;
        }
        return a.streamKey === b.streamKey ? 0 : a.streamKey < b.streamKey ? -1 : 1;
    });
    const occByProd = new Map<string, number>();
    for (let i = 0; i < allRows.length; i += 1) {
        const row = allRows[i]!;
        if ((idCount.get(row.requestId) ?? 0) <= 1) {
            continue;
        }
        const instanceId = instanceByStream.get(row.streamKey) ?? null;
        const prodTag = instanceId !== null ? `${row.producerName}@${row.nodeId}/${instanceId}` : `${row.producerName}@${row.nodeId}`;
        const slot = tupleKey("req-range", prodTag, row.requestId);
        const n = occByProd.get(slot) ?? 0;
        occByProd.set(slot, n + 1);
        row.label = `${row.requestId} (${prodTag}${n === 0 ? "" : ` #${n + 1}`})`;
    }
    const totalMatching = allRows.length;
    const truncated = totalMatching > maxRows;
    return {
        rows: truncated ? allRows.slice(0, maxRows) : allRows,
        totalMatching,
        truncated,
        maxRows,
    };
}

/**
 * Deduplicates by event_id (first occurrence wins) and sorts into replay order
 * without paying for findSequenceGaps (unused by SessionAnalysis).
 * Already-ordered immutable session arrays are reused directly.
 */
function orderForAnalysis(input: readonly ObservatoryEvent[]): readonly ObservatoryEvent[] {
    if (isOrdered(input)) {
        return input;
    }
    const len = input.length;
    if (len === 0) {
        const empty: ObservatoryEvent[] = [];
        markOrdered(empty);
        return empty;
    }
    const seen = new Set<string>();
    const events: ObservatoryEvent[] = [];
    let sorted = true;
    let prev: ObservatoryEvent | null = null;
    for (let i = 0; i < len; i += 1) {
        const event = input[i]!;
        if (seen.has(event.event_id)) {
            continue;
        }
        seen.add(event.event_id);
        if (sorted && prev !== null && compareEvents(prev, event) > 0) {
            sorted = false;
        }
        prev = event;
        events.push(event);
    }
    if (!sorted) {
        events.sort(compareEvents);
    }
    markOrdered(events);
    return events;
}

/** Analyzes one session (events in any order; ordered here with the replay order rules). */
export function analyzeSession(input: readonly ObservatoryEvent[]): SessionAnalysis {
    const events = orderForAnalysis(input);
    const { requests, lookupIndex, idKeys } = buildRequestFacts(events);
    const nReq = requests.length;

    let anyTurn = false;
    for (let i = 0; i < nReq; i += 1) {
        if (requests[i]!.turn !== null) {
            anyTurn = true;
            break;
        }
    }
    if (!anyTurn) {
        for (let i = 0; i < events.length; i += 1) {
            if (turnId(events[i]!) !== null) {
                anyTurn = true;
                break;
            }
        }
    }
    const turnKeySource: UnitGroup["keySource"] = anyTurn ? "reported" : "inferred";

    const totalsAcc = createAccumulator();
    const runAccs = new Map<string, UnitAccumulator>();
    const turnAccs = new Map<string, UnitAccumulator>();
    // Compact typed arrays for per-request event counters avoid allocating N intermediate
    // UnitAccumulator objects (each request unit has exactly one RequestFacts entry).
    const reqFirstNs = new Float64Array(nReq);
    reqFirstNs.fill(Number.POSITIVE_INFINITY);
    const reqEvents = new Int32Array(nReq);
    const reqRetries = new Int32Array(nReq);
    const reqHits = new Int32Array(nReq);
    const reqMisses = new Int32Array(nReq);
    const reqErrors = new Int32Array(nReq);
    let reqBudgetPeak: Map<number, number> | null = null;

    let runUnattributed = 0;
    let reqUnattributed = 0;
    let turnUnattributed = 0;
    let budget: number | null = null;
    let synthetic = false;
    const sessionIdsSet = new Set<string>();

    // Single pass over events builds session totals, metadata, and all three alignment groups.
    for (let i = 0; i < events.length; i += 1) {
        const e = events[i]!;
        const b = costBudgetUsd(e);
        if (b !== null) {
            budget = b;
        }
        if (!synthetic && isSyntheticProducer(e.producer)) {
            synthetic = true;
        }
        sessionIdsSet.add(e.session_id);

        const retry = isRetry(e) ? 1 : 0;
        const lookup = cacheLookup(e);
        const hit = lookup === "hit" ? 1 : 0;
        const miss = lookup === "miss" ? 1 : 0;
        const err = isErrorEvent(e) ? 1 : 0;
        const bp = budgetPressureFraction(e);

        addEventToAcc(totalsAcc, e.mono_ns, retry, hit, miss, err, bp);

        const rid = str(e.request_id);
        const rIdx = rid !== null ? lookupIndex(idKeys.stream(e), rid) : undefined;
        const r = rIdx !== undefined ? requests[rIdx]! : undefined;

        if (rIdx !== undefined) {
            if (reqEvents[rIdx] === 0) {
                reqFirstNs[rIdx] = e.mono_ns;
            }
            reqEvents[rIdx] = reqEvents[rIdx]! + 1;
            reqRetries[rIdx] = reqRetries[rIdx]! + retry;
            reqHits[rIdx] = reqHits[rIdx]! + hit;
            reqMisses[rIdx] = reqMisses[rIdx]! + miss;
            reqErrors[rIdx] = reqErrors[rIdx]! + err;
            if (bp !== null) {
                reqBudgetPeak ??= new Map();
                const prevBp = reqBudgetPeak.get(rIdx);
                if (prevBp === undefined || bp > prevBp) {
                    reqBudgetPeak.set(rIdx, bp);
                }
            }
        } else {
            reqUnattributed += 1;
        }

        const runKey = str(e.run_id) ?? (r ? r.runId : null);
        if (runKey !== null) {
            addEventToAcc(getOrCreateAcc(runAccs, runKey), e.mono_ns, retry, hit, miss, err, bp);
        } else {
            runUnattributed += 1;
        }

        const turnKey =
            turnKeySource === "reported"
                ? (turnId(e) ?? (r ? r.turn : null))
                : rIdx !== undefined
                  ? `#${rIdx + 1}`
                  : null;
        if (turnKey !== null) {
            addEventToAcc(getOrCreateAcc(turnAccs, turnKey), e.mono_ns, retry, hit, miss, err, bp);
        } else {
            turnUnattributed += 1;
        }
    }

    // Single pass over requests completes request-level stats for totals, run, turn, and builds request units directly.
    const reqUnits = new Array<UnitStats>(nReq);
    for (let i = 0; i < nReq; i += 1) {
        const r = requests[i]!;
        addRequestToAcc(totalsAcc, r);
        if (r.runId !== null) {
            addRequestToAcc(getOrCreateAcc(runAccs, r.runId), r);
        }
        const turnKey = turnKeySource === "inferred" ? `#${i + 1}` : r.turn;
        if (turnKey !== null) {
            addRequestToAcc(getOrCreateAcc(turnAccs, turnKey), r);
        }

        const firstNs = Math.min(reqFirstNs[i]!, r.startNs);
        reqUnits[i] = buildRequestUnit(
            r,
            firstNs,
            reqEvents[i]!,
            reqRetries[i]!,
            reqHits[i]!,
            reqMisses[i]!,
            reqErrors[i]!,
            reqBudgetPeak !== null ? (reqBudgetPeak.get(i) ?? null) : null,
        );
    }

    const totals = finalizeUnit("session", "Session", totalsAcc);
    totals.costBudgetFraction = budget !== null && totals.costUsd !== null ? totals.costUsd / budget : null;

    const runUnits: UnitStats[] = [];
    for (const [key, acc] of runAccs) {
        runUnits.push(finalizeUnit(key, key, acc));
    }
    const turnUnits: UnitStats[] = [];
    for (const [key, acc] of turnAccs) {
        const label = turnKeySource === "reported" ? `turn ${key}` : key;
        turnUnits.push(finalizeUnit(key, label, acc));
    }

    return {
        eventCount: events.length,
        synthetic,
        sessionIds: [...sessionIdsSet],
        requests,
        totals,
        costBudgetUsd: budget,
        groups: {
            run: { mode: "run", keySource: "reported", units: sortUnitsIfNeeded(runUnits), unattributedEvents: runUnattributed },
            request: { mode: "request", keySource: "reported", units: sortUnitsIfNeeded(reqUnits), unattributedEvents: reqUnattributed },
            turn: { mode: "turn", keySource: turnKeySource, units: sortUnitsIfNeeded(turnUnits), unattributedEvents: turnUnattributed },
        },
        findings: runDiagnostics(events),
        topology: deriveTopology(events),
    };
}

function buildRequestUnit(
    r: RequestFacts,
    firstNs: number,
    events: number,
    retries: number,
    hits: number,
    misses: number,
    errors: number,
    budgetPeakFraction: number | null,
): UnitStats {
    const decodeTok = r.decodeTokPerSec !== null && (r.completionTokens ?? r.streamedTokens) > 0 ? r.decodeTokPerSec : null;
    return {
        key: r.unitKey,
        label: r.label,
        requestId: r.requestId,
        firstNs: Number.isFinite(firstNs) ? firstNs : 0,
        events,
        requests: 1,
        failedRequests: r.outcome === "failed" ? 1 : 0,
        ttftMs: r.ttftMs,
        ttftP95Ms: r.ttftMs,
        decodeTokPerSec: decodeTok,
        promptTokens: r.promptTokens,
        completionTokens: r.completionTokens,
        costUsd: r.costUsd,
        costBudgetFraction: null,
        budgetPeakFraction,
        retries,
        cacheHits: hits,
        cacheMisses: misses,
        cacheHitRate: hits + misses > 0 ? hits / (hits + misses) : null,
        errors,
    };
}

interface EventBucket {
    events: number;
    firstNs: number;
    firstIndex: number;
    retries: number;
    hits: number;
    misses: number;
    errors: number;
    budgetPeak: number | null;
    budgetPeakIndex: number;
}

interface IndexedAccumulator extends UnitAccumulator {
    firstIndex: number;
    budgetPeakIndex: number;
}

interface EventValues {
    retry: number;
    hit: number;
    miss: number;
    error: number;
    pressure: number | null;
}

const EVENT_CHAIN_PAGE = 1024;
const EVENT_CHAIN_SHIFT = 10;
const EVENT_CHAIN_MASK = EVENT_CHAIN_PAGE - 1;

/**
 * Copy-on-write intrusive singly-linked list of event indices stored in 4 KiB
 * `Int32Array` pages (~0.8 MiB for 200k events instead of 50k JS arrays).
 * Each bucket stores `(inputHead, inputTail, inputLen)`; walking `inputLen`
 * nodes from `inputHead` always yields the exact events visible at that fork.
 */
class EventIndexChain {
    private owned = new Set<number>();
    constructor(private pages: (Int32Array | undefined)[] = []) {}

    private writablePage(pageIndex: number): Int32Array {
        let page = this.pages[pageIndex];
        if (!this.owned.has(pageIndex)) {
            if (page) {
                page = page.slice();
            } else {
                page = new Int32Array(EVENT_CHAIN_PAGE);
                page.fill(-1);
            }
            this.pages[pageIndex] = page;
            this.owned.add(pageIndex);
        }
        return page!;
    }

    setNext(index: number, nextIndex: number): void {
        const page = this.writablePage(index >>> EVENT_CHAIN_SHIFT);
        page[index & EVENT_CHAIN_MASK] = nextIndex;
    }

    getNext(index: number): number {
        const page = this.pages[index >>> EVENT_CHAIN_SHIFT];
        return page ? page[index & EVENT_CHAIN_MASK]! : -1;
    }

    fork(): EventIndexChain {
        this.owned.clear();
        return new EventIndexChain(this.pages.slice());
    }
}

function equalRequestFacts(a: RequestFacts, b: RequestFacts): boolean {
    return (
        a.requestId === b.requestId &&
        a.unitKey === b.unitKey &&
        a.label === b.label &&
        a.runId === b.runId &&
        a.turn === b.turn &&
        Object.is(a.startNs, b.startNs) &&
        a.outcome === b.outcome &&
        Object.is(a.ttftMs, b.ttftMs) &&
        a.ttftSource === b.ttftSource &&
        a.streamedTokens === b.streamedTokens &&
        Object.is(a.firstTokenNs, b.firstTokenNs) &&
        Object.is(a.lastTokenNs, b.lastTokenNs) &&
        Object.is(a.decodeTokPerSec, b.decodeTokPerSec) &&
        a.decodeSource === b.decodeSource &&
        a.promptTokens === b.promptTokens &&
        a.completionTokens === b.completionTokens &&
        Object.is(a.costUsd, b.costUsd)
    );
}

interface RequestBucket {
    published?: RequestFacts;
    unit?: UnitStats;
    slot: number;
    stream: string;
    requestId: string;
    producer: ObservatoryEvent["producer"];
    inputHead: number;
    inputTail: number;
    inputLen: number;
    fact: RequestFacts | null;
    // Inlined EventBucket scalars (eliminates 50k EventBucket objects per session).
    evCount: number;
    evFirstNs: number;
    evFirstIndex: number;
    evRetries: number;
    evHits: number;
    evMisses: number;
    evErrors: number;
    evBudgetPeak: number | null;
    evBudgetPeakIndex: number;
    // Inlined homogeneous AttributionParts (eliminates 100k AttributionParts objects per session).
    runKey: string | null | undefined;
    runParts: Map<string | null, EventBucket> | undefined;
    turnKey: string | null | undefined;
    turnParts: Map<string | null, EventBucket> | undefined;
}

function snapshotBucketEvents(b: RequestBucket): EventBucket {
    return {
        events: b.evCount,
        firstNs: b.evFirstNs,
        firstIndex: b.evFirstIndex,
        retries: b.evRetries,
        hits: b.evHits,
        misses: b.evMisses,
        errors: b.evErrors,
        budgetPeak: b.evBudgetPeak,
        budgetPeakIndex: b.evBudgetPeakIndex,
    };
}

function addEventToRequest(b: RequestBucket, monoNs: number, index: number, values: EventValues): void {
    if (b.evCount === 0) {
        b.evFirstNs = monoNs;
        b.evFirstIndex = index;
    }
    b.evCount += 1;
    b.evRetries += values.retry;
    b.evHits += values.hit;
    b.evMisses += values.miss;
    b.evErrors += values.error;
    if (values.pressure !== null && (b.evBudgetPeak === null || values.pressure > b.evBudgetPeak)) {
        b.evBudgetPeak = values.pressure;
        b.evBudgetPeakIndex = index;
    }
}

function addAttribution(b: RequestBucket, kind: "run" | "turn", key: string | null, monoNs: number, index: number, values: EventValues): void {
    if (kind === "run") {
        if (b.runKey === undefined) b.runKey = key;
        if (!b.runParts && key === b.runKey) return;
        if (!b.runParts) b.runParts = new Map([[b.runKey!, snapshotBucketEvents(b)]]);
        let piece = b.runParts.get(key);
        if (!piece) { piece = createEventBucket(); b.runParts.set(key, piece); }
        addEventToBucket(piece, monoNs, index, values);
    } else {
        if (b.turnKey === undefined) b.turnKey = key;
        if (!b.turnParts && key === b.turnKey) return;
        if (!b.turnParts) b.turnParts = new Map([[b.turnKey!, snapshotBucketEvents(b)]]);
        let piece = b.turnParts.get(key);
        if (!piece) { piece = createEventBucket(); b.turnParts.set(key, piece); }
        addEventToBucket(piece, monoNs, index, values);
    }
}

function mergeRequestEventsIntoAcc(acc: IndexedAccumulator, b: RequestBucket): void {
    if (b.evCount === 0) return;
    if (b.evFirstIndex < acc.firstIndex) {
        acc.firstIndex = b.evFirstIndex;
        acc.firstNs = b.evFirstNs;
    }
    acc.events += b.evCount;
    acc.retries += b.evRetries;
    acc.hits += b.evHits;
    acc.misses += b.evMisses;
    acc.errors += b.evErrors;
    if (
        b.evBudgetPeak !== null &&
        (acc.budgetPeak === null ||
            b.evBudgetPeak > acc.budgetPeak ||
            (b.evBudgetPeak === acc.budgetPeak && b.evBudgetPeakIndex < acc.budgetPeakIndex))
    ) {
        acc.budgetPeak = b.evBudgetPeak;
        acc.budgetPeakIndex = b.evBudgetPeakIndex;
    }
}

function createEventBucket(): EventBucket {
    return {
        events: 0,
        firstNs: Number.POSITIVE_INFINITY,
        firstIndex: Number.POSITIVE_INFINITY,
        retries: 0,
        hits: 0,
        misses: 0,
        errors: 0,
        budgetPeak: null,
        budgetPeakIndex: Number.POSITIVE_INFINITY,
    };
}

function createIndexedAccumulator(): IndexedAccumulator {
    return {
        ...createAccumulator(),
        ttfts: new OrderedPages<number>(),
        firstIndex: Number.POSITIVE_INFINITY,
        budgetPeakIndex: Number.POSITIVE_INFINITY,
    };
}


function addEventToBucket(bucket: EventBucket, monoNs: number, index: number, values: EventValues): void {
    if (bucket.events === 0) {
        bucket.firstNs = monoNs;
        bucket.firstIndex = index;
    }
    bucket.events += 1;
    bucket.retries += values.retry;
    bucket.hits += values.hit;
    bucket.misses += values.miss;
    bucket.errors += values.error;
    if (values.pressure !== null && (bucket.budgetPeak === null || values.pressure > bucket.budgetPeak)) {
        bucket.budgetPeak = values.pressure;
        bucket.budgetPeakIndex = index;
    }
}

function mergeBucketIntoAcc(acc: IndexedAccumulator, bucket: EventBucket): void {
    if (bucket.events === 0) {
        return;
    }
    if (bucket.firstIndex < acc.firstIndex) {
        acc.firstIndex = bucket.firstIndex;
        acc.firstNs = bucket.firstNs;
    }
    acc.events += bucket.events;
    acc.retries += bucket.retries;
    acc.hits += bucket.hits;
    acc.misses += bucket.misses;
    acc.errors += bucket.errors;
    if (
        bucket.budgetPeak !== null &&
        (acc.budgetPeak === null ||
            bucket.budgetPeak > acc.budgetPeak ||
            (bucket.budgetPeak === acc.budgetPeak && bucket.budgetPeakIndex < acc.budgetPeakIndex))
    ) {
        acc.budgetPeak = bucket.budgetPeak;
        acc.budgetPeakIndex = bucket.budgetPeakIndex;
    }
}

/** Segments are shared by checkpoints until their first write. */
class SegmentedMap<K, V> {
    private segments: (Map<K, V> | undefined)[];
    private owned = new Set<number>();

    constructor(segments?: (Map<K, V> | undefined)[]) {
        this.segments = segments ?? new Array<Map<K, V> | undefined>(256);
    }

    private segment(key: K): number {
        if (typeof key === "number") return key & 255;
        const value = String(key);
        let hash = 2166136261;
        for (let i = 0; i < value.length; i += 1) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
        return hash & 255;
    }

    get(key: K): V | undefined {
        return this.segments[this.segment(key)]?.get(key);
    }

    set(key: K, value: V): void {
        const index = this.segment(key);
        if (!this.owned.has(index)) {
            this.segments[index] = new Map(this.segments[index]);
            this.owned.add(index);
        }
        this.segments[index]!.set(key, value);
    }

    fork(): SegmentedMap<K, V> {
        this.owned.clear();
        return new SegmentedMap(this.segments.slice());
    }

    *entries(): IterableIterator<[K, V]> {
        for (const segment of this.segments) if (segment) yield* segment;
    }
}

class RequestTable {
    private chunks: RequestBucket[][];
    private owned = new Set<number>();
    length: number;

    constructor(chunks: RequestBucket[][] = [], length = 0) {
        this.chunks = chunks;
        this.length = length;
    }

    get(index: number): RequestBucket {
        return this.chunks[index >>> 6]![index & 63]!;
    }

    set(index: number, value: RequestBucket): void {
        const chunk = index >>> 6;
        if (!this.owned.has(chunk)) {
            this.chunks[chunk] = this.chunks[chunk]?.slice() ?? [];
            this.owned.add(chunk);
        }
        this.chunks[chunk]![index & 63] = value;
        this.length = Math.max(this.length, index + 1);
    }

    fork(): RequestTable {
        this.owned.clear();
        return new RequestTable(this.chunks.slice(), this.length);
    }
}

interface EventFold {
    runs: SegmentedMap<string, IndexedAccumulator>;
    turns: SegmentedMap<string, IndexedAccumulator>;
    runUnattributed: number;
    requestUnattributed: number;
    turnUnattributed: number;
}

interface FactFold {
    runs: SegmentedMap<string, IndexedAccumulator>;
    turns: SegmentedMap<string, IndexedAccumulator>;
    totals: IndexedAccumulator;
}

interface UnitMemo {
    loose: EventBucket | undefined;
    events: IndexedAccumulator | undefined;
    requests: IndexedAccumulator | undefined;
    unit: UnitStats;
}

function emptyEventFold(): EventFold {
    return { runs: new SegmentedMap(), turns: new SegmentedMap(), runUnattributed: 0, requestUnattributed: 0, turnUnattributed: 0 };
}

function emptyFactFold(): FactFold {
    return { runs: new SegmentedMap(), turns: new SegmentedMap(), totals: createIndexedAccumulator() };
}

function cloneAccumulator(acc: IndexedAccumulator): IndexedAccumulator {
    return { ...acc, ttfts: acc.ttfts instanceof OrderedPages ? acc.ttfts.fork() : acc.ttfts?.slice() ?? null };
}

function forkEventFold(fold: EventFold): EventFold {
    return { ...fold, runs: fold.runs.fork(), turns: fold.turns.fork() };
}

function forkFactFold(fold: FactFold): FactFold {
    return { runs: fold.runs.fork(), turns: fold.turns.fork(), totals: cloneAccumulator(fold.totals) };
}

function writableAccumulator(map: SegmentedMap<string, IndexedAccumulator>, key: string): IndexedAccumulator {
    const previous = map.get(key);
    const acc = previous ? cloneAccumulator(previous) : createIndexedAccumulator();
    map.set(key, acc);
    return acc;
}

/** Combines independently folded counters without changing request summation order. */
function combinedAccumulator(events: EventBucket | undefined, requests: IndexedAccumulator | undefined): IndexedAccumulator {
    const acc = requests ? cloneAccumulator(requests) : createIndexedAccumulator();
    if (events) {
        const firstNs = acc.firstNs;
        acc.events = events.events;
        acc.firstNs = requests ? Math.min(events.firstNs, firstNs) : events.firstNs;
        acc.retries = events.retries;
        acc.hits = events.hits;
        acc.misses = events.misses;
        acc.errors = events.errors;
        acc.budgetPeak = events.budgetPeak;
        acc.firstIndex = events.firstIndex;
        acc.budgetPeakIndex = events.budgetPeakIndex;
    }
    return acc;
}

/** Checkpointed request rows and report prefixes preserve the reducer's two fold orders. */
function equalUnit(a: UnitStats, b: UnitStats): boolean {
    return a.key === b.key && a.label === b.label && Object.is(a.firstNs, b.firstNs)
        && a.events === b.events && a.requests === b.requests && a.failedRequests === b.failedRequests
        && Object.is(a.ttftMs, b.ttftMs) && Object.is(a.ttftP95Ms, b.ttftP95Ms)
        && Object.is(a.decodeTokPerSec, b.decodeTokPerSec) && Object.is(a.promptTokens, b.promptTokens)
        && Object.is(a.completionTokens, b.completionTokens) && Object.is(a.costUsd, b.costUsd)
        && Object.is(a.costBudgetFraction, b.costBudgetFraction) && Object.is(a.budgetPeakFraction, b.budgetPeakFraction)
        && a.retries === b.retries && a.cacheHits === b.cacheHits && a.cacheMisses === b.cacheMisses
        && Object.is(a.cacheHitRate, b.cacheHitRate) && a.errors === b.errors && a.requestId === b.requestId;
}

class SessionAnalysisIndex implements HistoryBookmarkIndex<void, Omit<SessionAnalysis, "topology">> {
    private count = 0;
    private synthetic = false;
    private budget: number | null = null;
    private anyTurn = false;
    private sessionIds = new Set<string>();
    // Prefix branches share append-only identity metadata. Rows and their
    // mutable reductions remain owned by the bounded RequestTable prefix.
    private streamIds = new Map<string, number>();
    private requestSlotsByStream: (Map<string, number> | undefined)[] = [];
    private requestSlotByOrd: Int32Array | null = null;
    private ordinals: SharedHistoryOrdinalSidecar | null = null;
    private requests = new RequestTable();
    private eventChain = new EventIndexChain();
    private backing: readonly ObservatoryEvent[] = [];
    private scratchInput: ObservatoryEvent[] = [];
    private reuseFacts: Map<string, RequestFacts> | null = null;
    private reuseUnits: Map<string, UnitStats> | null = null;
    private dirty = new Set<number>();
    private looseEvents = createEventBucket();
    private looseRuns = new SegmentedMap<string | null, EventBucket>();
    private looseTurns = new SegmentedMap<string | null, EventBucket>();
    private totals = createEventBucket();
    private owned = new Set<number>();
    private order = new OrderedPages<number>();
    private positions = new OrderedPages<number>();
    private ids = new Map<string, number | number[]>();
    private eventPrefix = emptyEventFold();
    private factPrefix = emptyFactFold();
    private eventCount = 0;
    private factCount = 0;
    private eventDirty = 0;
    private factDirty = 0;
    private runMemo = new SegmentedMap<string, UnitMemo>();
    private turnMemo = new SegmentedMap<string, UnitMemo>();
    private runDirty = new Set<string>();
    private turnDirty = new Set<string>();
    private runUnits = new OrderedPages<UnitStats>();
    private turnUnits = new OrderedPages<UnitStats>();
    private groupsReset = false;
    private publishedRequests = new OrderedPages<RequestFacts>();
    private requestRows = new OrderedPages<UnitStats>();
    private sortedRequestRows = this.requestRows;
    private requestOrderSorted = true;
    private rowsStart = 0;
    private requestDirty = new Set<number>();
    private requestOrderChanged = false;
    private reportedAt = -1;
    private previousGroups: Record<AlignMode, UnitGroup> | undefined;
    private startedInferred = false;

    bindBacking(data: readonly ObservatoryEvent[], events: readonly ObservatoryEvent[], upTo = events.length): void {
        this.backing = data;
        this.ordinals = getSharedHistoryOrdinals(events, upTo);
    }

    prepareLazyRebuild(live: SessionAnalysisIndex): void {
        const facts = new Map<string, RequestFacts>();
        for (const f of live.publishedRequests) {
            facts.set(f.unitKey, f);
        }
        const units = new Map<string, UnitStats>();
        for (const u of live.requestRows) {
            units.set(u.key, u);
        }
        this.reuseFacts = facts;
        this.reuseUnits = units;
    }

    finishLazyRebuild(): void {
        this.reuseFacts = null;
        this.reuseUnits = null;
        this.scratchInput.length = 0;
    }

    canAdoptReplay(): boolean {
        return !this.startedInferred || !this.anyTurn;
    }

    canDropBeforeLazyRebuild(): boolean {
        return this.canAdoptReplay() && !this.anyTurn;
    }

    fork(): SessionAnalysisIndex {
        this.flush();
        // Finish group projection once per lazily constructed checkpoint.
        if (this.reportedAt !== this.count) this.update(false);
        const copy = new SessionAnalysisIndex();
        copy.count = this.count;
        copy.synthetic = this.synthetic;
        copy.budget = this.budget;
        copy.anyTurn = this.anyTurn;
        copy.sessionIds = new Set(this.sessionIds);
        copy.streamIds = this.streamIds;
        copy.requestSlotsByStream = this.requestSlotsByStream;
        copy.requestSlotByOrd = this.requestSlotByOrd;
        copy.ordinals = this.ordinals;
        copy.requests = this.requests.fork();
        copy.eventChain = this.eventChain.fork();
        copy.backing = this.backing;
        copy.reuseFacts = null;
        copy.reuseUnits = null;
        copy.ids = this.ids;
        copy.order = this.order.fork();
        copy.positions = this.positions.fork();
        copy.looseEvents = { ...this.looseEvents };
        copy.looseRuns = this.looseRuns.fork();
        copy.looseTurns = this.looseTurns.fork();
        copy.totals = { ...this.totals };
        copy.eventPrefix = forkEventFold(this.eventPrefix);
        copy.factPrefix = forkFactFold(this.factPrefix);
        copy.eventCount = this.eventCount;
        copy.factCount = this.factCount;
        copy.eventDirty = copy.requests.length;
        copy.factDirty = copy.order.length;
        copy.runMemo = this.runMemo.fork();
        copy.turnMemo = this.turnMemo.fork();
        copy.runUnits = this.runUnits.fork();
        copy.turnUnits = this.turnUnits.fork();
        copy.publishedRequests = this.publishedRequests.fork();
        copy.requestRows = this.requestRows.fork();
        copy.sortedRequestRows = this.requestOrderSorted ? copy.requestRows : this.sortedRequestRows.fork();
        copy.requestOrderSorted = this.requestOrderSorted;
        copy.rowsStart = this.rowsStart;
        copy.startedInferred = this.startedInferred;
        copy.reportedAt = this.reportedAt;
        copy.previousGroups = this.previousGroups;
        this.owned.clear();
        return copy;
    }

    private own(slot: number): RequestBucket {
        let bucket = this.requests.get(slot);
        if (!this.owned.has(slot)) {
            bucket = {
                ...bucket,
                runParts: bucket.runParts ? new Map([...bucket.runParts].map(([k, v]) => [k, { ...v }])) : undefined,
                turnParts: bucket.turnParts ? new Map([...bucket.turnParts].map(([k, v]) => [k, { ...v }])) : undefined,
            };
            this.requests.set(slot, bucket);
            this.owned.add(slot);
        }
        return bucket;
    }

    private compareSlots(left: number, right: number): number {
        const a = this.requests.get(left);
        const b = this.requests.get(right);
        const x = a.fact!;
        const y = b.fact!;
        if (x.startNs !== y.startNs) return x.startNs < y.startNs ? -1 : 1;
        if (x.requestId !== y.requestId) return x.requestId < y.requestId ? -1 : 1;
        const aKey = tupleKey("request", a.stream, x.requestId);
        const bKey = tupleKey("request", b.stream, y.requestId);
        return aKey === bKey ? 0 : aKey < bKey ? -1 : 1;
    }

    flush(): void {
        if (this.dirty.size === 0) return;
        const affectedIds = new Set<string>();
        let changedOrderAt = this.order.length;
        const input = this.scratchInput;
        try {
        for (const slot of this.dirty) {
            const bucket = this.own(slot);
            const previous = bucket.fact;
            input.length = bucket.inputLen;
            let idx = bucket.inputHead;
            const backing = this.backing;
            const chain = this.eventChain;
            for (let k = 0; k < bucket.inputLen; k += 1) {
                input[k] = backing[idx]!;
                idx = chain.getNext(idx);
            }
            const computed = buildRequestFacts(input, true).requests[0] ?? null;
            if (computed !== null && this.reuseFacts) {
                const reused = this.reuseFacts.get(computed.unitKey);
                bucket.fact = reused && equalRequestFacts(reused, computed) ? reused : computed;
            } else {
                bucket.fact = computed;
            }
            bucket.unit = undefined;
            affectedIds.add(bucket.requestId);
            const had = previous !== null;
            const has = bucket.fact !== null;
            const moved = had !== has || (had && has && !Object.is(previous.startNs, bucket.fact!.startNs));
            if (moved) {
                if (had) {
                    let old = this.positions.get(slot)!;
                    if (this.order.get(old) !== slot) {
                        old = 0;
                        while (old < this.order.length && this.order.get(old) !== slot) old += 1;
                        if (old === this.order.length) throw new Error("Request slot missing from sort order");
                    }
                    this.requestOrderChanged = true;
                    this.order.remove(old);
                    changedOrderAt = Math.min(changedOrderAt, old);
                    this.factDirty = Math.min(this.factDirty, old);
                    this.rowsStart = Math.min(this.rowsStart, old);
                }
                if (has) {
                    let lo = this.order.length;
                    if (lo > 0 && this.compareSlots(this.order.get(lo - 1)!, slot) >= 0) {
                        let hi = lo;
                        lo = 0;
                        while (lo < hi) {
                            const mid = (lo + hi) >>> 1;
                            if (this.compareSlots(this.order.get(mid)!, slot) < 0) lo = mid + 1;
                            else hi = mid;
                        }
                    }
                    if (lo !== this.order.length) this.requestOrderChanged = true;
                    this.order.insert(lo, slot);
                    changedOrderAt = Math.min(changedOrderAt, lo);
                    this.factDirty = Math.min(this.factDirty, lo);
                    this.rowsStart = Math.min(this.rowsStart, lo);
                    if (!had) {
                        const prevIds = this.ids.get(bucket.requestId);
                        if (prevIds === undefined) {
                            this.ids.set(bucket.requestId, slot);
                        } else if (typeof prevIds === "number") {
                            if (prevIds !== slot) this.ids.set(bucket.requestId, [prevIds, slot]);
                        } else if (!prevIds.includes(slot)) {
                            this.ids.set(bucket.requestId, [...prevIds, slot]);
                        }
                    }
                }
            } else if (has) {
                this.factDirty = Math.min(this.factDirty, this.positions.get(slot)!);
            }
        }
        if (changedOrderAt < this.order.length) {
            for (let i = changedOrderAt; i < this.order.length; i += 1) this.positions.set(this.order.get(i)!, i);
            // Inferred attribution keys incorporate the request's sorted position.
            if (!this.anyTurn) {
                for (let i = this.factDirty; i < this.order.length; i += 1) {
                    this.eventDirty = Math.min(this.eventDirty, this.order.get(i)!);
                }
            }
        }
        for (const id of affectedIds) {
            const rawIds = this.ids.get(id);
            const slots = rawIds === undefined
                ? []
                : typeof rawIds === "number"
                    ? (rawIds < this.requests.length && this.requests.get(rawIds).fact !== null ? [rawIds] : [])
                    : rawIds.filter((slot) => slot < this.requests.length && this.requests.get(slot).fact !== null);
            if (slots.length > 1) {
                slots.sort((a, b) => this.positions.get(a)! - this.positions.get(b)!);
            }
            const occurrences = slots.length > 1 ? new Map<string, number>() : null;
            for (const slot of slots) {
                const bucket = this.own(slot);
                const fact = slots.length > 1 ? { ...bucket.fact! } : bucket.fact!;
                if (slots.length > 1) {
                    const producer = bucket.producer;
                    const key = tupleKey("req-slot", producer.name, producer.node_id, id);
                    const occurrence = occurrences!.get(key) ?? 0;
                    occurrences!.set(key, occurrence + 1);
                    fact.unitKey = occurrence === 0
                        ? tupleKey("req", producer.name, producer.node_id, id)
                        : tupleKey("req", producer.name, producer.node_id, id, String(occurrence));
                    fact.label = `${id} (${producer.name}@${producer.node_id}${occurrence === 0 ? "" : ` #${occurrence + 1}`})`;
                }
                const position = this.positions.get(slot)!;
                this.rowsStart = Math.min(this.rowsStart, position);
                this.requestDirty.add(position);
                bucket.published = this.reuseFacts && slots.length > 1
                    ? (() => {
                        const r = this.reuseFacts!.get(fact.unitKey);
                        return r && equalRequestFacts(r, fact) ? r : Object.freeze(fact);
                    })()
                    : Object.isFrozen(fact) ? fact : Object.freeze(fact);
                bucket.unit = undefined;
            }
        }
        } finally {
            input.length = 0;
        }
        this.dirty.clear();
    }

    apply(event: ObservatoryEvent, keys: IdentityKeys): void {
        const index = this.count++;
        this.synthetic ||= isSyntheticProducer(event.producer);
        this.sessionIds.add(event.session_id);
        const budget = costBudgetUsd(event);
        if (budget !== null) this.budget = budget;
        const turn = turnId(event);
        if (turn !== null && !this.anyTurn) {
            this.anyTurn = true;
            this.eventDirty = 0;
            this.factDirty = 0;
            this.groupsReset = true;
        }
        const lookup = cacheLookup(event);
        const values: EventValues = {
            retry: isRetry(event) ? 1 : 0,
            hit: lookup === "hit" ? 1 : 0,
            miss: lookup === "miss" ? 1 : 0,
            error: isErrorEvent(event) ? 1 : 0,
            pressure: budgetPressureFraction(event),
        };
        addEventToBucket(this.totals, event.mono_ns, index, values);
        let bucket: RequestBucket | null = null;
        const requestId = str(event.request_id);
        if (requestId !== null) {
            const ord = this.ordinals;
            const hasOrd = ord !== null && index < ord.processed;
            const sOrd = hasOrd ? ord!.streamOrd[index]! : 0;
            const rOrd = hasOrd ? ord!.requestOrd[index]! : 0;
            const stream = sOrd !== 0 ? ord!.streams[sOrd]! : keys.stream(event);
            let request: RequestBucket | undefined;
            if (rOrd !== 0) {
                let byOrd = this.requestSlotByOrd;
                if (byOrd === null || rOrd >= byOrd.length) {
                    let cap = Math.max(1024, byOrd ? byOrd.length : 0);
                    while (cap <= rOrd) cap *= 2;
                    const next = new Int32Array(cap);
                    next.fill(-1);
                    if (byOrd !== null) next.set(byOrd);
                    this.requestSlotByOrd = next;
                    byOrd = next;
                }
                const knownSlot = byOrd[rOrd]!;
                request = knownSlot >= 0 && knownSlot < this.requests.length ? this.requests.get(knownSlot) : undefined;
                if (!request) {
                    request = {
                        slot: this.requests.length, stream, requestId, producer: event.producer,
                        inputHead: index, inputTail: index, inputLen: 1, fact: null,
                        evCount: 0, evFirstNs: Number.POSITIVE_INFINITY, evFirstIndex: Number.POSITIVE_INFINITY,
                        evRetries: 0, evHits: 0, evMisses: 0, evErrors: 0,
                        evBudgetPeak: null, evBudgetPeakIndex: Number.POSITIVE_INFINITY,
                        runKey: undefined, runParts: undefined,
                        turnKey: undefined, turnParts: undefined,
                    };
                    this.requests.set(request.slot, request);
                    byOrd[rOrd] = request.slot;
                    this.owned.add(request.slot);
                } else {
                    request = this.own(request.slot);
                    this.eventChain.setNext(request.inputTail, index);
                    request.inputTail = index;
                    request.inputLen += 1;
                }
            } else {
                let sIdx = this.streamIds.get(stream);
                if (sIdx === undefined) {
                    sIdx = this.requestSlotsByStream.length;
                    this.streamIds.set(stream, sIdx);
                    this.requestSlotsByStream.push(new Map<string, number>());
                }
                const slotMap = this.requestSlotsByStream[sIdx]!;
                const knownSlot = slotMap.get(requestId);
                request = knownSlot !== undefined && knownSlot < this.requests.length
                    ? this.requests.get(knownSlot) : undefined;
                if (!request) {
                    request = {
                        slot: this.requests.length, stream, requestId, producer: event.producer,
                        inputHead: index, inputTail: index, inputLen: 1, fact: null,
                        evCount: 0, evFirstNs: Number.POSITIVE_INFINITY, evFirstIndex: Number.POSITIVE_INFINITY,
                        evRetries: 0, evHits: 0, evMisses: 0, evErrors: 0,
                        evBudgetPeak: null, evBudgetPeakIndex: Number.POSITIVE_INFINITY,
                        runKey: undefined, runParts: undefined,
                        turnKey: undefined, turnParts: undefined,
                    };
                    this.requests.set(request.slot, request);
                    slotMap.set(requestId, request.slot);
                    this.owned.add(request.slot);
                } else {
                    request = this.own(request.slot);
                    this.eventChain.setNext(request.inputTail, index);
                    request.inputTail = index;
                    request.inputLen += 1;
                }
            }
            this.dirty.add(request.slot);
            this.eventDirty = Math.min(this.eventDirty, request.slot);
            bucket = request;
        }
        if (bucket) {
            addAttribution(bucket, "run", str(event.run_id), event.mono_ns, index, values);
            addAttribution(bucket, "turn", turn, event.mono_ns, index, values);
            addEventToRequest(bucket, event.mono_ns, index, values);
        } else {
            addEventToBucket(this.looseEvents, event.mono_ns, index, values);
            this.addLoose(this.looseRuns, str(event.run_id), event, index, values);
            const run = str(event.run_id);
            if (run !== null) this.runDirty.add(run);
            this.addLoose(this.looseTurns, turn, event, index, values);
            if (turn !== null) this.turnDirty.add(turn);
        }
    }

    private addLoose(map: SegmentedMap<string | null, EventBucket>, key: string | null, event: ObservatoryEvent, index: number, values: EventValues): void {
        const previous = map.get(key);
        const bucket = previous ? { ...previous } : createEventBucket();
        addEventToBucket(bucket, event.mono_ns, index, values);
        map.set(key, bucket);
    }

    private foldEvents(fold: EventFold, bucket: RequestBucket, slot?: number): void {
        const fact = slot === undefined ? null : this.requests.get(slot).fact;
        const position = fact === null ? undefined : this.positions.get(slot!);
        if (position === undefined) fold.requestUnattributed += bucket.evCount;
        if (bucket.runParts) {
            for (const [explicit, piece] of bucket.runParts) {
                const key = explicit ?? fact?.runId ?? null;
                if (key === null) fold.runUnattributed += piece.events;
                else {
                    mergeBucketIntoAcc(writableAccumulator(fold.runs, key), piece);
                    this.runDirty.add(key);
                }
            }
        } else if (bucket.runKey !== undefined) {
            const key = bucket.runKey ?? fact?.runId ?? null;
            if (key === null) fold.runUnattributed += bucket.evCount;
            else {
                mergeRequestEventsIntoAcc(writableAccumulator(fold.runs, key), bucket);
                this.runDirty.add(key);
            }
        }
        if (!this.anyTurn) {
            if (position === undefined) fold.turnUnattributed += bucket.evCount;
        } else if (bucket.turnParts) {
            for (const [explicit, piece] of bucket.turnParts) {
                const key = explicit ?? fact?.turn ?? null;
                if (key === null) fold.turnUnattributed += piece.events;
                else {
                    mergeBucketIntoAcc(writableAccumulator(fold.turns, key), piece);
                    this.turnDirty.add(key);
                }
            }
        } else if (bucket.turnKey !== undefined) {
            const key = bucket.turnKey ?? fact?.turn ?? null;
            if (key === null) fold.turnUnattributed += bucket.evCount;
            else {
                mergeRequestEventsIntoAcc(writableAccumulator(fold.turns, key), bucket);
                this.turnDirty.add(key);
            }
        }
    }

    private foldFact(fold: FactFold, position: number): void {
        const fact = this.requests.get(this.order.get(position)!).fact!;
        addRequestToAcc(fold.totals, fact);
        if (fact.runId !== null) {
            addRequestToAcc(writableAccumulator(fold.runs, fact.runId), fact);
            this.runDirty.add(fact.runId);
        }
        const key = this.anyTurn ? fact.turn : null;
        if (key !== null) {
            addRequestToAcc(writableAccumulator(fold.turns, key), fact);
            this.turnDirty.add(key);
        }
    }

    private units(events: SegmentedMap<string, IndexedAccumulator>, loose: SegmentedMap<string | null, EventBucket>, requests: SegmentedMap<string, IndexedAccumulator>, memo: SegmentedMap<string, UnitMemo>, turns: boolean): OrderedPages<UnitStats> {
        const prior = turns ? this.turnUnits : this.runUnits;
        const dirty = turns ? this.turnDirty : this.runDirty;
        const rebuilding = this.groupsReset;
        if (rebuilding) {
            for (const unit of prior) dirty.add(unit.key);
            for (const [key] of events.entries()) dirty.add(key);
            for (const [key] of requests.entries()) dirty.add(key);
            for (const [key] of loose.entries()) if (key !== null) dirty.add(key);
        }
        if (!dirty.size) return prior;
        const units = rebuilding ? new OrderedPages<UnitStats>() : prior;
        const compare = (a: UnitStats, b: UnitStats): number => a.firstNs - b.firstNs || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
        const locate = (unit: UnitStats): number => {
            let lo = 0;
            let hi = units.length;
            while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                if (compare(units.get(mid)!, unit) < 0) lo = mid + 1;
                else hi = mid;
            }
            return lo;
        };
        const rebuilt: UnitStats[] = [];
        for (const key of dirty) {
            const eventAcc = events.get(key);
            const looseAcc = loose.get(key);
            const requestAcc = requests.get(key);
            const previous = memo.get(key);
            if (!eventAcc && !looseAcc && !requestAcc) {
                if (previous && !rebuilding) {
                    const index = locate(previous.unit);
                    if (units.get(index)?.key === key) units.remove(index);
                }
                continue;
            }
            const label = turns && this.anyTurn ? "turn " + key : key;
            if (!rebuilding && previous && previous.events === eventAcc && previous.loose === looseAcc && previous.requests === requestAcc && previous.unit.label === label) continue;
            let merged = eventAcc;
            if (looseAcc) {
                merged = eventAcc ? cloneAccumulator(eventAcc) : createIndexedAccumulator();
                mergeBucketIntoAcc(merged, looseAcc);
            }
            let unit = finalizeUnit(key, label, combinedAccumulator(merged, requestAcc));
            if (previous && equalUnit(previous.unit, unit)) unit = previous.unit;
            else Object.freeze(unit);
            memo.set(key, { events: eventAcc, loose: looseAcc, requests: requestAcc, unit });
            if (rebuilding) rebuilt.push(unit);
            else if (previous?.unit !== unit) {
                if (previous) {
                    const index = locate(previous.unit);
                    if (units.get(index)?.key === key) {
                        if (compare(previous.unit, unit) === 0) {
                            units.set(index, unit);
                            continue;
                        }
                        units.remove(index);
                    }
                }
                units.insert(locate(unit), unit);
            }
        }
        if (rebuilding) {
            sortUnitsIfNeeded(rebuilt);
            for (const unit of rebuilt) units.set(units.length, unit);
        }
        dirty.clear();
        if (turns) this.turnUnits = units;
        else this.runUnits = units;
        return units;
    }

    private advancePrefixes(): void {
        if (this.eventDirty < this.eventCount) {
            this.eventCount = 0;
            this.eventPrefix = emptyEventFold();
            this.groupsReset = true;
        }
        if (this.factDirty < this.factCount) {
            this.factCount = 0;
            this.factPrefix = emptyFactFold();
            this.groupsReset = true;
        }
        const stableEvents = (Math.max(0, this.requests.length - 16) >>> 4) << 4;
        const stableFacts = (Math.max(0, this.order.length - 16) >>> 4) << 4;
        while (this.eventCount < stableEvents) {
            this.foldEvents(this.eventPrefix, this.requests.get(this.eventCount), this.eventCount);
            this.eventCount += 1;
        }
        while (this.factCount < stableFacts) {
            this.foldFact(this.factPrefix, this.factCount);
            this.factCount += 1;
        }
        this.eventDirty = this.requests.length;
        this.factDirty = this.order.length;
    }

    report(): Omit<SessionAnalysis, "topology"> {
        return this.update(true)!;
    }

    private update(publish: boolean): Omit<SessionAnalysis, "topology"> | undefined {
        this.flush();
        this.advancePrefixes();
        const events = forkEventFold(this.eventPrefix);
        for (let i = this.eventCount; i < this.requests.length; i += 1) this.foldEvents(events, this.requests.get(i), i);
        const facts = forkFactFold(this.factPrefix);
        for (let i = this.factCount; i < this.order.length; i += 1) this.foldFact(facts, i);
        this.eventDirty = this.requests.length;
        this.factDirty = this.order.length;
        const requestIndices = [...this.requestDirty];
        if (this.requestOrderChanged) {
            requestIndices.length = 0;
            for (let i = this.rowsStart; i < this.order.length; i += 1) requestIndices.push(i);
        }
        if (this.rowsStart < this.order.length || this.publishedRequests.length !== this.order.length) {
            const published = this.publishedRequests;
            const rows = this.requestRows;
            for (const i of requestIndices) {
                const bucket = this.requests.get(this.order.get(i)!);
                published.set(i, bucket.published!);
                if (!bucket.unit) {
                    const fact = bucket.published!;
                    const unit = buildRequestUnit(fact, Math.min(bucket.evFirstNs, fact.startNs), bucket.evCount,
                        bucket.evRetries, bucket.evHits, bucket.evMisses, bucket.evErrors, bucket.evBudgetPeak);
                    const old = rows.get(i);
                    const reused = old && equalUnit(old, unit) ? old : this.reuseUnits?.get(unit.key);
                    bucket.unit = reused && equalUnit(reused, unit) ? reused : Object.freeze(unit);
                }
                rows.set(i, bucket.unit);
            }
            while (rows.length > this.order.length) rows.remove(rows.length - 1);
            while (published.length > this.order.length) published.remove(published.length - 1);
            let ordered = this.requestOrderSorted;
            for (const index of requestIndices) {
                for (let i = Math.max(1, index); ordered && i <= Math.min(index + 1, rows.length - 1); i += 1) {
                    const a = rows.get(i - 1)!;
                    const b = rows.get(i)!;
                    if (a.firstNs > b.firstNs || (a.firstNs === b.firstNs && a.key > b.key)) ordered = false;
                }
            }
            if (ordered) this.sortedRequestRows = rows;
            else {
                const sorted = new OrderedPages<UnitStats>();
                for (const row of sortUnitsIfNeeded(Array.from(rows))) sorted.set(sorted.length, row);
                this.sortedRequestRows = sorted;
            }
            this.requestOrderSorted = ordered;
            this.rowsStart = this.order.length;
        }
        const runUnits = this.units(events.runs, this.looseRuns, facts.runs, this.runMemo, false);
        const turnUnits = this.anyTurn
            ? this.units(events.turns, this.looseTurns, facts.turns, this.turnMemo, true)
            : new InferredTurnPages(this.publishedRequests.fork(), this.requestRows.fork());
        this.requestDirty.clear();
        this.requestOrderChanged = false;
        this.groupsReset = false;
        this.reportedAt = this.count;
        this.startedInferred ||= !this.anyTurn && turnUnits.length > 0;
        if (!publish) return undefined;
        const totals = finalizeUnit("session", "Session", combinedAccumulator(this.totals, facts.totals));
        totals.costBudgetFraction = this.budget !== null && totals.costUsd !== null ? totals.costUsd / this.budget : null;
        const result = {
            eventCount: this.count, synthetic: this.synthetic, sessionIds: [...this.sessionIds],
            requests: this.publishedRequests.toArray(),
            totals, costBudgetUsd: this.budget,
            groups: {
                run: publishGroup("run", "reported", runUnits,
                    events.runUnattributed + (this.looseRuns.get(null)?.events ?? 0)),
                request: publishGroup("request", "reported", this.sortedRequestRows,
                    events.requestUnattributed + this.looseEvents.events),
                turn: publishGroup("turn", this.anyTurn ? "reported" : "inferred", turnUnits,
                    events.turnUnattributed + (this.anyTurn ? this.looseTurns.get(null)?.events ?? 0 : this.looseEvents.events)),
            },
            findings: [],
        };
        if (this.previousGroups) {
            for (const mode of ALIGN_MODES) groupPredecessors.set(result.groups[mode], new WeakRef(this.previousGroups[mode]));
        }
        this.previousGroups = result.groups;
        return result;
    }
}

function cloneTopologyGraph(g: TopologyGraph, consideredEvents: number): TopologyGraph {
    return {
        ...g,
        nodes: g.nodes.map((node) => ({
            ...node,
            evidence: node.evidence.slice(),
            diagnostics: node.diagnostics.map((d) => ({ ...d })),
        })),
        edges: g.edges.map((edge) => ({
            ...edge,
            evidence: edge.evidence.slice(),
        })),
        unattachedDiagnostics: g.unattachedDiagnostics.map((d) => ({ ...d })),
        consideredEvents,
        unmappedEventIds: g.unmappedEventIds.slice(),
    };
}

function cloneNestedValue(value: unknown): unknown {
    if (value === null || typeof value !== "object") {
        return value;
    }
    if (Array.isArray(value)) {
        return value.map(cloneNestedValue);
    }
    if (value instanceof Date) {
        return new Date(value.getTime());
    }
    const proto = Object.getPrototypeOf(value) as object | null;
    if (proto === Object.prototype || proto === null) {
        const out = proto === null ? (Object.create(null) as Record<string, unknown>) : ({} as Record<string, unknown>);
        for (const key of Object.keys(value)) {
            Object.defineProperty(out, key, {
                value: cloneNestedValue((value as Record<string, unknown>)[key]),
                enumerable: true,
                writable: true,
                configurable: true,
            });
        }
        return out;
    }
    return value;
}

function cloneFinding(finding: Finding): Finding {
    const facts = { ...finding.facts };
    for (const key of Object.keys(facts)) {
        const value: unknown = facts[key];
        if (value !== null && typeof value === "object") {
            Object.defineProperty(facts, key, {
                value: cloneNestedValue(value),
                enumerable: true,
                writable: true,
                configurable: true,
            });
        }
    }
    return {
        ...finding,
        evidenceEventIds: finding.evidenceEventIds.slice(),
        facts,
    };
}

function cloneUnitGroup(group: UnitGroup): UnitGroup {
    return {
        ...group,
        units: group.units.map((u) => ({ ...u })),
    };
}

function cloneSessionAnalysis(analysis: SessionAnalysis): SessionAnalysis {
    return {
        ...analysis,
        sessionIds: analysis.sessionIds.slice(),
        requests: analysis.requests.map((r) => ({ ...r })),
        totals: { ...analysis.totals },
        groups: {
            run: cloneUnitGroup(analysis.groups.run),
            request: cloneUnitGroup(analysis.groups.request),
            turn: cloneUnitGroup(analysis.groups.turn),
        },
        findings: analysis.findings.map(cloneFinding),
        topology: cloneTopologyGraph(analysis.topology, analysis.topology.consideredEvents),
    };
}

const analysisIndexQuery = createHistoryCheckpointQuery<void, Omit<SessionAnalysis, "topology">, SessionAnalysisIndex>(
    () => new SessionAnalysisIndex(),
    {
        stride: 4096, maxCheckpoints: 24, lazyCheckpoints: true,
        adoptLazyIndex: (live, built) => live.canAdoptReplay() && built.canAdoptReplay(),
        dropLiveBeforeLazyRebuild: (live) => live.canDropBeforeLazyRebuild(),
        bindBacking: (index, backing, events, upTo) => index.bindBacking(backing, events, upTo),
        prepareLazyRebuild: (builder, live) => builder.prepareLazyRebuild(live),
        finishLazyRebuild: (builder) => builder.finishLazyRebuild(),
    },
);
const analysisMemo = new WeakMap<readonly ObservatoryEvent[], Map<number, SessionAnalysis>>();

function clipCount(length: number, count: number | null | undefined): number {
    if (count == null) {
        return length;
    }
    if (Number.isNaN(count)) {
        return 0;
    }
    return Math.max(0, Math.min(length, Math.floor(count)));
}

/**
 * Equal to `analyzeSession(events.slice(0, count))`.
 * Uses the incremental store-bookmark index on ordered `SessionStore` snapshots,
 * memoizes immutable ordered snapshots by `(events, limit)`, defensively clones
 * published analyses for mutation isolation, and falls back cleanly to pure
 * `analyzeSession` on unordered arrays.
 */
export function analyzeSessionAt(events: readonly ObservatoryEvent[], count?: number): SessionAnalysis {
    const result = analyzeSessionAtImmutable(events, count);
    return isOrdered(events) ? cloneSessionAnalysis(result) : result;
}

function freezeSummary(analysis: Omit<SessionAnalysis, "topology">): Omit<SessionAnalysis, "topology"> {
    Object.freeze(analysis.sessionIds);
    Object.freeze(analysis.requests);
    Object.freeze(analysis.totals);
    Object.freeze(analysis.groups);
    return Object.freeze(analysis);
}

/** Cache-owned analysis for read-only consumers such as the comparison controller. */
export function analyzeSessionAtImmutable(events: readonly ObservatoryEvent[], count?: number): SessionAnalysis {
    const limit = clipCount(events.length, count);
    if (!isOrdered(events)) return analyzeSession(limit === events.length ? events : events.slice(0, limit));
    let memo = analysisMemo.get(events);
    const previous = memo?.get(limit);
    if (previous) {
        memo!.delete(limit);
        memo!.set(limit, previous);
        return previous;
    }
    if (limit > 0) {
        getSharedHistoryOrdinals(events, limit);
    }
    const analysis = analysisIndexQuery.read(events, limit, undefined);
    const result = Object.freeze({ ...freezeSummary(analysis), findings: diagnosticsAtImmutable(events, limit), topology: topologyAt(events, limit) });
    if (!memo) {
        memo = new Map();
        analysisMemo.set(events, memo);
    }
    memo.set(limit, result);
    const maxMemo = limit > 32_768 ? 1 : 8;
    while (memo.size > maxMemo) memo.delete(memo.keys().next().value!);
    return result;
}

/** Read-only snapshot of the incremental session analysis bookmark index counters. */
export function analysisIndexStats(): Readonly<HistoryBookmarkStats> {
    return { ...analysisIndexQuery.stats };
}

registerIndexStatsGetter("analysis", analysisIndexStats);
