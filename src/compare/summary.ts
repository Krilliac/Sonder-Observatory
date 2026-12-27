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
import { diagnosticsAt } from "../diagnostics/indexed";
import type { ObservatoryEvent } from "../protocol/events";
import { outputTokenCount } from "../query/attributes";
import { classifyEvent, isErrorEvent } from "../query/classify";
import { type EventFilterRange } from "../query/eventFilterIndex";
import { isPrefillDecodeEvent } from "../query/prefillDecode";
import { type HistoryBookmarkIndex, type HistoryBookmarkStats } from "../query/historyBookmark";
import { createHistoryCheckpointQuery } from "../query/historyCheckpoint";
import { createIdentityKeys, tupleKey, type IdentityKeys } from "../query/identity";
import { registerIndexStatsGetter } from "../query/indexStatsRegistry";
import { deriveMetrics, type DecodeWindow } from "../query/metrics";
import { cachedMetrics } from "../query/metricsIndex";
import { isSyntheticProducer } from "../recording/sobs";
import { isOrdered, markOrdered } from "../replay/lookup";
import { compareEvents } from "../replay/order";
import { deriveTopology, topologyAt, type TopologyGraph } from "../topology";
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
    ttfts: number[] | null;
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
    const ttfts = acc.ttfts;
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

function buildRequestFacts(events: readonly ObservatoryEvent[]): {
    requests: RequestFacts[];
    lookupIndex: (stream: string, requestId: string) => number | undefined;
    idKeys: ReturnType<typeof createIdentityKeys>;
} {
    const spans = (cachedMetrics(events) ?? deriveMetrics(events)).requests;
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

interface AttributionBuckets {
    events: EventBucket;
    runs: Map<string | null, EventBucket>;
    turns: Map<string | null, EventBucket>;
}

interface RequestBucket extends AttributionBuckets {
    slot: number;
    stream: string;
    requestId: string;
    producer: ObservatoryEvent["producer"];
    input: ObservatoryEvent[];
    fact: RequestFacts | null;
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
        firstIndex: Number.POSITIVE_INFINITY,
        budgetPeakIndex: Number.POSITIVE_INFINITY,
    };
}

function getOrCreateIndexedAcc(map: Map<string, IndexedAccumulator>, key: string): IndexedAccumulator {
    let acc = map.get(key);
    if (!acc) {
        acc = createIndexedAccumulator();
        map.set(key, acc);
    }
    return acc;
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

function addToSubBucket(map: Map<string | null, EventBucket>, key: string | null, monoNs: number, index: number, values: EventValues): void {
    let piece = map.get(key);
    if (!piece) {
        piece = createEventBucket();
        map.set(key, piece);
    }
    addEventToBucket(piece, monoNs, index, values);
}

/**
 * Bookmark-backed incremental session analysis projection.
 * Groups events by canonical stream and request identity so live appends only
 * rerun `buildRequestFacts` on changed request buckets while preserving exact
 * cross-stream labeling, attribution fallback, tie-breaking, and `-0`/`+0` parity.
 */
class SessionAnalysisIndex implements HistoryBookmarkIndex<void, Omit<SessionAnalysis, "topology">> {
    private count = 0;
    private synthetic = false;
    private budget: number | null = null;
    private anyTurn = false;
    private readonly sessionIds = new Set<string>();
    private readonly streams = new Map<string, Map<string, RequestBucket>>();
    private readonly requests: RequestBucket[] = [];
    private readonly dirty = new Set<RequestBucket>();
    private readonly loose: AttributionBuckets = { events: createEventBucket(), runs: new Map(), turns: new Map() };
    private readonly totals = createEventBucket();
    private readonly owned = new Set<RequestBucket>();

    fork(): SessionAnalysisIndex {
        this.flush();
        const copy = new SessionAnalysisIndex();
        copy.count = this.count;
        copy.synthetic = this.synthetic;
        copy.budget = this.budget;
        copy.anyTurn = this.anyTurn;
        for (const id of this.sessionIds) copy.sessionIds.add(id);
        for (const [key, requests] of this.streams) copy.streams.set(key, new Map(requests));
        for (const request of this.requests) copy.requests.push(request);
        Object.assign(copy.loose.events, this.loose.events);
        for (const [key, value] of this.loose.runs) copy.loose.runs.set(key, { ...value });
        for (const [key, value] of this.loose.turns) copy.loose.turns.set(key, { ...value });
        Object.assign(copy.totals, this.totals);
        this.owned.clear();
        return copy;
    }

    flush(): void {
        for (const bucket of this.dirty) {
            markOrdered(bucket.input);
            bucket.fact = buildRequestFacts(bucket.input).requests[0] ?? null;
        }
        this.dirty.clear();
    }

    apply(event: ObservatoryEvent, keys: IdentityKeys): void {
        const index = this.count;
        this.count += 1;
        this.synthetic ||= isSyntheticProducer(event.producer);
        this.sessionIds.add(event.session_id);
        const budget = costBudgetUsd(event);
        if (budget !== null) {
            this.budget = budget;
        }
        const turn = turnId(event);
        this.anyTurn ||= turn !== null;
        const lookup = cacheLookup(event);
        const values: EventValues = {
            retry: isRetry(event) ? 1 : 0,
            hit: lookup === "hit" ? 1 : 0,
            miss: lookup === "miss" ? 1 : 0,
            error: isErrorEvent(event) ? 1 : 0,
            pressure: budgetPressureFraction(event),
        };
        addEventToBucket(this.totals, event.mono_ns, index, values);
        let bucket: AttributionBuckets = this.loose;
        const requestId = str(event.request_id);
        if (requestId !== null) {
            const stream = keys.stream(event);
            let streamMap = this.streams.get(stream);
            if (!streamMap) {
                streamMap = new Map();
                this.streams.set(stream, streamMap);
            }
            let reqBucket = streamMap.get(requestId);
            if (!reqBucket) {
                reqBucket = {
                    slot: this.requests.length,
                    stream,
                    requestId,
                    producer: event.producer,
                    input: [],
                    fact: null,
                    events: createEventBucket(),
                    runs: new Map(),
                    turns: new Map(),
                };
                streamMap.set(requestId, reqBucket);
                this.requests.push(reqBucket);
                this.owned.add(reqBucket);
            } else if (!this.owned.has(reqBucket)) {
                reqBucket = {
                    ...reqBucket,
                    input: reqBucket.input.slice(),
                    events: { ...reqBucket.events },
                    runs: new Map([...reqBucket.runs].map(([key, value]) => [key, { ...value }])),
                    turns: new Map([...reqBucket.turns].map(([key, value]) => [key, { ...value }])),
                };
                streamMap.set(requestId, reqBucket);
                this.requests[reqBucket.slot] = reqBucket;
                this.owned.add(reqBucket);
            }
            reqBucket.input.push(event);
            this.dirty.add(reqBucket);
            bucket = reqBucket;
        }
        addEventToBucket(bucket.events, event.mono_ns, index, values);
        addToSubBucket(bucket.runs, str(event.run_id), event.mono_ns, index, values);
        addToSubBucket(bucket.turns, turn, event.mono_ns, index, values);
    }

    report(): Omit<SessionAnalysis, "topology"> {
        this.flush();

        const buckets = this.requests.filter((bucket) => bucket.fact !== null);
        buckets.sort((a, b) => {
            const x = a.fact!;
            const y = b.fact!;
            if (x.startNs !== y.startNs) {
                return x.startNs < y.startNs ? -1 : 1;
            }
            if (x.requestId !== y.requestId) {
                return x.requestId < y.requestId ? -1 : 1;
            }
            const left = tupleKey("request", a.stream, x.requestId);
            const right = tupleKey("request", b.stream, y.requestId);
            return left === right ? 0 : left < right ? -1 : 1;
        });

        const facts = buckets.map((bucket) => ({ ...bucket.fact! }));
        const idCounts = new Map<string, number>();
        for (const fact of facts) {
            idCounts.set(fact.requestId, (idCounts.get(fact.requestId) ?? 0) + 1);
        }
        const occurrences = new Map<string, number>();
        for (let i = 0; i < facts.length; i += 1) {
            const fact = facts[i]!;
            const producer = buckets[i]!.producer;
            if (idCounts.get(fact.requestId) === 1) {
                continue;
            }
            const slot = tupleKey("req-slot", producer.name, producer.node_id, fact.requestId);
            const occurrence = occurrences.get(slot) ?? 0;
            occurrences.set(slot, occurrence + 1);
            fact.unitKey =
                occurrence === 0
                    ? tupleKey("req", producer.name, producer.node_id, fact.requestId)
                    : tupleKey("req", producer.name, producer.node_id, fact.requestId, String(occurrence));
            fact.label = `${fact.requestId} (${producer.name}@${producer.node_id}${occurrence === 0 ? "" : ` #${occurrence + 1}`})`;
        }

        const totalsAccumulator = createIndexedAccumulator();
        mergeBucketIntoAcc(totalsAccumulator, this.totals);
        const runs = new Map<string, IndexedAccumulator>();
        const turns = new Map<string, IndexedAccumulator>();
        const turnSource: UnitGroup["keySource"] = this.anyTurn ? "reported" : "inferred";
        const requestIndices = new Map<AttributionBuckets, number>();
        for (let i = 0; i < buckets.length; i += 1) {
            requestIndices.set(buckets[i]!, i);
        }
        let runUnattributed = 0;
        let requestUnattributed = this.loose.events.events;
        let turnUnattributed = 0;

        const foldAttribution = (bucket: AttributionBuckets): void => {
            const requestIndex = requestIndices.get(bucket);
            const fact = requestIndex === undefined ? null : facts[requestIndex]!;
            if (bucket !== this.loose && fact === null) {
                requestUnattributed += bucket.events.events;
            }
            for (const [explicit, piece] of bucket.runs) {
                const key = explicit ?? fact?.runId ?? null;
                if (key === null) {
                    runUnattributed += piece.events;
                } else {
                    mergeBucketIntoAcc(getOrCreateIndexedAcc(runs, key), piece);
                }
            }
            if (turnSource === "inferred") {
                if (requestIndex === undefined) {
                    turnUnattributed += bucket.events.events;
                } else {
                    mergeBucketIntoAcc(getOrCreateIndexedAcc(turns, `#${requestIndex + 1}`), bucket.events);
                }
            } else {
                for (const [explicit, piece] of bucket.turns) {
                    const key = explicit ?? fact?.turn ?? null;
                    if (key === null) {
                        turnUnattributed += piece.events;
                    } else {
                        mergeBucketIntoAcc(getOrCreateIndexedAcc(turns, key), piece);
                    }
                }
            }
        };
        foldAttribution(this.loose);
        for (let i = 0; i < this.requests.length; i += 1) {
            foldAttribution(this.requests[i]!);
        }

        const requestUnits = facts.map((fact, index) => {
            addRequestToAcc(totalsAccumulator, fact);
            if (fact.runId !== null) {
                addRequestToAcc(getOrCreateIndexedAcc(runs, fact.runId), fact);
            }
            const turnKey = turnSource === "inferred" ? `#${index + 1}` : fact.turn;
            if (turnKey !== null) {
                addRequestToAcc(getOrCreateIndexedAcc(turns, turnKey), fact);
            }
            const eventCounters = buckets[index]!.events;
            return buildRequestUnit(
                fact,
                Math.min(eventCounters.firstNs, fact.startNs),
                eventCounters.events,
                eventCounters.retries,
                eventCounters.hits,
                eventCounters.misses,
                eventCounters.errors,
                eventCounters.budgetPeak,
            );
        });

        const totals = finalizeUnit("session", "Session", totalsAccumulator);
        totals.costBudgetFraction = this.budget !== null && totals.costUsd !== null ? totals.costUsd / this.budget : null;
        const runUnits: UnitStats[] = [];
        for (const [key, acc] of runs) {
            runUnits.push(finalizeUnit(key, key, acc));
        }
        const turnUnits: UnitStats[] = [];
        for (const [key, acc] of turns) {
            turnUnits.push(finalizeUnit(key, turnSource === "reported" ? `turn ${key}` : key, acc));
        }
        return {
            eventCount: this.count,
            synthetic: this.synthetic,
            sessionIds: [...this.sessionIds],
            requests: facts,
            totals,
            costBudgetUsd: this.budget,
            groups: {
                run: { mode: "run", keySource: "reported", units: sortUnitsIfNeeded(runUnits), unattributedEvents: runUnattributed },
                request: { mode: "request", keySource: "reported", units: sortUnitsIfNeeded(requestUnits), unattributedEvents: requestUnattributed },
                turn: { mode: "turn", keySource: turnSource, units: sortUnitsIfNeeded(turnUnits), unattributedEvents: turnUnattributed },
            },
            findings: [],
        };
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

const analysisIndexQuery = createHistoryCheckpointQuery<void, Omit<SessionAnalysis, "topology">, SessionAnalysisIndex>(() => new SessionAnalysisIndex(), { stride: 4096, maxCheckpoints: 128 });
const analysisMemo = new WeakMap<readonly ObservatoryEvent[], { limit: number; result: SessionAnalysis }>();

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
    const limit = clipCount(events.length, count);
    const ordered = isOrdered(events);
    const previous = ordered ? analysisMemo.get(events) : undefined;
    if (previous?.limit === limit) {
        return cloneSessionAnalysis(previous.result);
    }
    let result: SessionAnalysis;
    if (!ordered) {
        result = analyzeSession(limit === events.length ? events : events.slice(0, limit));
    } else {
        const analysis = analysisIndexQuery.read(events, limit, undefined);
        result = { ...analysis, findings: diagnosticsAt(events, limit), topology: topologyAt(events, limit) };
    }
    if (ordered) {
        analysisMemo.set(events, { limit, result });
        return cloneSessionAnalysis(result);
    }
    return result;
}

/** Read-only snapshot of the incremental session analysis bookmark index counters. */
export function analysisIndexStats(): Readonly<HistoryBookmarkStats> {
    return { ...analysisIndexQuery.stats };
}

registerIndexStatsGetter("analysis", analysisIndexStats);
