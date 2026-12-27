/**
 * Incremental metrics over a session in replay order (docs/integration/perf.md).
 *
 * `metricsAt(events, count)` returns exactly `deriveMetrics(events.slice(0, count))`
 * without rescanning the prefix on every render of a replay cursor:
 *
 * - Request spans, per-token and chunk events, decode reports and errors are
 *   indexed once as append-only position lists, so the state of every span
 *   at any cursor is a few binary searches.
 * - The small remaining state (SessionCounters: active agents and tools,
 *   counters, resource samples, drop reports) is checkpointed every
 *   CHECKPOINT events; a query restores the nearest checkpoint and replays
 *   fewer than CHECKPOINT events.
 *
 * The summary statistics are computed by the same code as deriveMetrics
 * (assembleMetrics).
 *
 * The index follows the session store's history (replay/lookup.ts). After an
 * in-order append it moves to the new array and indexes only the new events.
 * After a batch merged into the tail (two producers interleaving) it rewinds
 * to the first changed position: every change the per-event step makes for
 * the newest events is recorded in a bounded undo journal (between one and two
 * METRICS_REWIND_WINDOW of events), the counters are restored from their
 * checkpoint, and only the tail is indexed again. A change older than the
 * journal, or a retention drop, gets a rebuilt index (retention drops are
 * amortised by the store).
 */
import type { ObservatoryEvent } from "../protocol/events";
import { HistoryIndexCache, isOrdered, type HistoryChange } from "../replay/lookup";
import { backendEvalMs, backendTokenCount, outputTokenCount } from "./attributes";
import { isErrorEvent } from "./classify";
import { isExecutionRouteEvent, mergeRecord, parseExecutionRoute, type ExecutionRouteRecord } from "./executionRoute";
import { createIdentityKeys } from "./identity";
import { snapshotBacking } from "../replay/session";
import { computeTokenMetrics, finalizeTokenSpan, type TokenMetrics } from "./tokenMetrics";
import {
    assembleMetrics,
    cloneCounters,
    deriveOrchestrationMetrics,
    freezeMetrics,
    EMPTY_SPAN_WORK,
    isEmbeddingRequestEvent,
    isOrchestrationEvent,
    mergeRequestExecutionRoute,
    newCounters,
    noteSpanReports,
    prepareMetricRequests,
    prepareMetricRoutes,
    reportedRequestDurationMs,
    requestKindOf,
    requestRouteFromRecord,
    sessionCreatedModel,
    stepCounters,
    type Metrics,
    type PromptCacheUse,
    type RequestExecutionRoute,
    type RequestSpan,
    type RequestStartSource,
    type SessionCounters,
    type SpanWork,
    type SpeculationUse,
    type TokenSeries,
} from "./metrics";

/** Events between counter checkpoints (bounds the replay per query). */
export const METRICS_CHECKPOINT = 2048;

/**
 * Newest events an index can always rewind over without rebuilding. The undo
 * journal holds between one and two windows of events (one closure per change
 * the indexing made for them); older events are settled.
 */
export const METRICS_REWIND_WINDOW = 8192;

/** Undo steps of the per-event indexing, oldest first; null for an event that is not journaled. */
type UndoLog = (() => void)[] | null;

/** Number of values in the ascending `list` that are < limit. */
function countBelow(list: readonly number[], limit: number): number {
    const n = list.length;
    if (n === 0 || list[n - 1]! < limit) {
        return n;
    }
    let lo = 0;
    let hi = n;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (list[mid]! < limit) {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    return lo;
}

/** Per-token events with prefix sums; `sumAfter` is a binary search while their times do not decrease. */
class TokenList {
    readonly idx: number[] = [];
    readonly ns: number[] = [];
    readonly n: number[] = [];
    /** cum[j] = n[0] + ... + n[j]. */
    readonly cum: number[] = [];
    monotone = true;

    push(i: number, ns: number, n: number): void {
        if (this.ns.length > 0 && ns < this.ns[this.ns.length - 1]!) {
            this.monotone = false;
        }
        this.idx.push(i);
        this.ns.push(ns);
        this.n.push(n);
        this.cum.push((this.cum.length > 0 ? this.cum[this.cum.length - 1]! : 0) + n);
    }

    /** Undoes the last push; `monotone` is the flag's value before it. */
    pop(monotone: boolean): void {
        this.idx.pop();
        this.ns.pop();
        this.n.pop();
        this.cum.pop();
        this.monotone = monotone;
    }

    /** The first `k` events as a TokenSeries. */
    prefix(k: number): TokenSeries {
        const { ns, n, cum, monotone } = this;
        const sum = k > 0 ? cum[k - 1]! : 0;
        return {
            count: k,
            sum,
            firstNs: k > 0 ? ns[0]! : null,
            firstN: k > 0 ? n[0]! : 0,
            lastNs: k > 0 ? ns[k - 1]! : null,
            sumAfter(t: number): number {
                if (!monotone) {
                    let s = 0;
                    for (let j = 0; j < k; j += 1) {
                        if (ns[j]! > t) {
                            s += n[j]!;
                        }
                    }
                    return s;
                }
                // First event with ns > t.
                let lo = 0;
                let hi = k;
                while (lo < hi) {
                    const mid = (lo + hi) >>> 1;
                    if (ns[mid]! > t) {
                        hi = mid;
                    } else {
                        lo = mid + 1;
                    }
                }
                return sum - (lo > 0 ? cum[lo - 1]! : 0);
            },
        };
    }
}

/** One started (or fallback embed) instance of a span key, and everything deriveMetrics attributes to it. */
interface SpanInstance {
    startIdx: number;
    requestId: string;
    streamKey: string;
    producer: string;
    startNs: number;
    startSource: RequestStartSource;
    requestKind: string | null;
    endRequestKind: string | null;
    /** First outcome event (-1: none yet) and what it reported. */
    endIdx: number;
    endNs: number;
    outcome: RequestSpan["outcome"];
    backendTokens: number | null;
    totalMs: number | null;
    ttftMs: number | null;
    /** decode.completed reports with a backend eval time, in order (lazy: null when none). */
    evals: { idx: number[]; ms: number[]; ns: number[] } | null;
    tokens: TokenList | null;
    chunkIdx: number[] | null;
    /** First output event, token or chunk (-1: none). */
    firstOutIdx: number;
    firstOutNs: number;
    sessionId: string;
    /** request.started model_instance_id, and the session.created model key. */
    envModel: string | null;
    sessionKey: string;
    /** First event with a `model` attribute (-1: none) and that model. */
    attrModelIdx: number;
    attrModel: string | null;
    /** Prompt-cache and speculation reports, in order (lazy: null when none). */
    cache: { idx: number[]; items: PromptCacheUse[] } | null;
    spec: { idx: number[]; items: SpeculationUse[] } | null;
    /** Initial execution route inherited when this instance opened (pre-start route or upgraded queued embed span). */
    initialRoute: RequestExecutionRoute | null;
    /** Cumulative merged execution route reports arriving at or after startIdx (lazy: null when none). */
    routes: { idx: number[]; items: RequestExecutionRoute[] } | null;
}

interface SpanKeyEntry {
    slot: number;
    /** Instances in start order (usually exactly one). */
    instances: SpanInstance[];
}

function numberAttr(event: ObservatoryEvent, key: string): number | null {
    const v = event.attributes[key];
    return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export class MetricsIndex {
    events: readonly ObservatoryEvent[];
    /** Events indexed so far (prefix length). */
    processed = 0;
    private counters = newCounters();
    private readonly checkpoints: SessionCounters[] = [];
    private readonly keysByStream = new Map<string, Map<string, SpanKeyEntry>>();
    private readonly preStartRoutes = new Map<string, Map<string, RequestExecutionRoute>>();
    /** Span keys in order of their first start (the Map insertion order of deriveMetrics), with that position. */
    private readonly keyOrder: SpanKeyEntry[] = [];
    private readonly keyFirstIdx: number[] = [];
    private loose = new TokenList();
    private readonly chunkIdx: number[] = [];
    private readonly errorIdx: number[] = [];
    private readonly errorIds: string[] = [];
    private readonly errorTypes: string[] = [];
    /** Sparse execution_route and orchestration event positions and references. */
    private readonly routeEventIdx: number[] = [];
    private readonly routeEvents: ObservatoryEvent[] = [];
    private readonly orchEventIdx: number[] = [];
    private readonly orchEvents: ObservatoryEvent[] = [];
    /** First session.created model per stream and session, with its position. */
    private readonly sessionModels = new Map<string, { idx: number; model: string }>();
    /**
     * The two most recently queried prefixes, newest first. Two slots so two
     * callers that alternate between counts (the replay cursor's prefix and the
     * inspector's whole-session request lookup) do not evict each other.
     */
    private memo: { count: number; value: Metrics }[] = [];
    /** Events the last computed query replayed after its checkpoint (bounded-cost tests). */
    lastReplayed = 0;
    /** Full rebuilds after the first build, rewinds, and events indexed in total (bounded-cost tests). */
    rebuilds = 0;
    rewinds = 0;
    indexedEvents = 0;
    /**
     * Undo journal: `undoOps` are the undo steps of events
     * [journalFloor, processed) in order, and `undoStarts[p - journalFloor]`
     * is where event p's steps begin. Positions below `journalFloor` cannot be
     * rewound to.
     */
    private journalFloor = 0;
    private undoOps: (() => void)[] = [];
    private undoStarts: number[] = [];
    /** Indexed prefix a history change left valid; the rewind happens on the next query. */
    private validPrefix = Number.POSITIVE_INFINITY;

    // Counts in these caches describe only the indexed watermark. Historical reads
    // use independent projections and never move this publication window backwards.
    private publication = new MetricsPublication();
    private readonly dirtySpans = new Set<number>();
    private refreshAllSpans = false;
    readonly publicationStats = { projectedSpans: 0, requestArrays: 0, liveReads: 0 };

    private invalidatePublication(): void {
        this.publication = new MetricsPublication();
        this.dirtySpans.clear();
        this.refreshAllSpans = true;
    }

    constructor(events: readonly ObservatoryEvent[]) {
        this.events = events;
    }

    /**
     * Moves the index onto `next` after a store history change. Returns false,
     * leaving the index as it was, when it cannot follow (a retention drop:
     * the counters and spans of dropped events cannot be taken back out).
     */
    follow(next: readonly ObservatoryEvent[], change: HistoryChange): boolean {
        if (change.dropped > 0) {
            return false;
        }
        this.events = next;
        if (change.stable < this.validPrefix) {
            this.validPrefix = change.stable;
        }
        return true;
    }

    /** Applies a pending rewind: afterwards the indexed prefix matches `events`. */
    private settle(): void {
        const valid = this.validPrefix;
        if (valid === Number.POSITIVE_INFINITY) {
            return;
        }
        this.validPrefix = Number.POSITIVE_INFINITY;
        if (valid >= this.processed) {
            return;
        }
        if (valid < this.journalFloor) {
            this.clear();
            this.rebuilds += 1;
            return;
        }
        this.rewinds += 1;
        this.invalidatePublication();
        const rel = valid - this.journalFloor;
        const target = this.undoStarts[rel]!;
        while (this.undoOps.length > target) {
            this.undoOps.pop()!();
        }
        this.undoStarts.length = rel;
        // Counters: the checkpoint at or before `valid`, then the events up to it.
        const cp = Math.floor(valid / METRICS_CHECKPOINT);
        this.checkpoints.length = cp + 1;
        const counters = cloneCounters(this.checkpoints[cp]!);
        for (let i = cp * METRICS_CHECKPOINT; i < valid; i += 1) {
            stepCounters(counters, this.events[i]!);
        }
        this.counters = counters;
        this.processed = valid;
        this.memo = this.memo.filter((m) => m.count <= valid);
    }

    /** Back to an empty index over `events`. */
    private clear(): void {
        this.invalidatePublication();
        this.processed = 0;
        this.counters = newCounters();
        this.checkpoints.length = 0;
        this.keysByStream.clear();
        this.preStartRoutes.clear();
        this.keyOrder.length = 0;
        this.keyFirstIdx.length = 0;
        this.loose = new TokenList();
        this.chunkIdx.length = 0;
        this.errorIdx.length = 0;
        this.errorIds.length = 0;
        this.errorTypes.length = 0;
        this.routeEventIdx.length = 0;
        this.routeEvents.length = 0;
        this.orchEventIdx.length = 0;
        this.orchEvents.length = 0;
        this.sessionModels.clear();
        this.memo = [];
        this.journalFloor = 0;
        this.undoOps = [];
        this.undoStarts = [];
    }

    /** Indexes events up to `target`. */
    extendTo(target: number): void {
        this.settle();
        const end = Math.min(target, this.events.length);
        const events = snapshotBacking(this.events)?.backing ?? this.events;
        const idKeys = createIdentityKeys();
        // Journal only what could still be rewound over: of a bulk extension
        // (a loaded recording, a rebuild) that is its newest window.
        const journalFrom = Math.max(this.processed, end - METRICS_REWIND_WINDOW);
        if (journalFrom > this.processed) {
            this.undoOps = [];
            this.undoStarts = [];
            this.journalFloor = journalFrom;
        }
        const journal = this.undoOps;
        for (let i = this.processed; i < end; i += 1) {
            if (i % METRICS_CHECKPOINT === 0) {
                this.checkpoints[i / METRICS_CHECKPOINT] = cloneCounters(this.counters);
            }
            const e = events[i]!;
            const undo: UndoLog = i >= journalFrom ? journal : null;
            if (undo !== null) {
                this.undoStarts.push(undo.length);
            }
            this.index(e, i, idKeys, undo);
            stepCounters(this.counters, e);
        }
        if (end > this.processed) {
            this.indexedEvents += end - this.processed;
            this.processed = end;
        }
        if (this.undoStarts.length > 2 * METRICS_REWIND_WINDOW) {
            // Forget the oldest steps: positions before the new floor are settled.
            const cut = this.undoStarts.length - METRICS_REWIND_WINDOW;
            const opsCut = this.undoStarts[cut]!;
            this.undoOps.splice(0, opsCut);
            const kept = this.undoStarts.slice(cut);
            for (let k = 0; k < kept.length; k += 1) {
                kept[k] = kept[k]! - opsCut;
            }
            this.undoStarts = kept;
            this.journalFloor += cut;
        }
    }

    private lookupEntry(stream: string, rid: string): SpanKeyEntry | undefined {
        return this.keysByStream.get(stream)?.get(rid);
    }

    private takePreStartRoute(stream: string, rid: string, undo: UndoLog): RequestExecutionRoute | null {
        const byRid = this.preStartRoutes.get(stream);
        if (!byRid) {
            return null;
        }
        const route = byRid.get(rid) ?? null;
        if (route !== null) {
            byRid.delete(rid);
            undo?.push(() => {
                byRid.set(rid, route);
            });
        }
        return route;
    }

    private pushInstance(stream: string, rid: string, entry: SpanKeyEntry | undefined, inst: SpanInstance, i: number, undo: UndoLog): SpanInstance {
        if (entry) {
            entry.instances.push(inst);
            undo?.push(() => {
                entry.instances.pop();
            });
        } else {
            const created: SpanKeyEntry = { instances: [inst], slot: this.keyOrder.length };
            let byRid = this.keysByStream.get(stream);
            if (!byRid) {
                byRid = new Map<string, SpanKeyEntry>();
                this.keysByStream.set(stream, byRid);
            }
            byRid.set(rid, created);
            this.keyOrder.push(created);
            this.keyFirstIdx.push(i);
            const owner = byRid;
            undo?.push(() => {
                owner.delete(rid);
                if (owner.size === 0) {
                    this.keysByStream.delete(stream);
                }
                this.keyOrder.pop();
                this.keyFirstIdx.pop();
            });
        }
        return inst;
    }

    /**
     * Mirrors the span, token and error part of deriveMetrics' per-event loop.
     * Every change it makes to the index pushes its inverse on `undo` (when
     * the event is journaled), so the event can be taken back out by a rewind.
     */
    private index(e: ObservatoryEvent, i: number, idKeys: ReturnType<typeof createIdentityKeys>, undo: UndoLog): void {
        const t = e.event_type;
        const rid = e.request_id ?? null;
        const stream = rid ? idKeys.stream(e) : "";
        const entry = rid ? this.lookupEntry(stream, rid) : undefined;
        let current = entry?.instances[entry.instances.length - 1];

        if (t === "request.queued" && rid && isEmbeddingRequestEvent(e)) {
            if (!current || current.endIdx >= 0) {
                const initialRoute = !entry ? this.takePreStartRoute(stream, rid, undo) : null;
                const inst: SpanInstance = {
                    startIdx: i,
                    requestId: rid,
                    streamKey: stream,
                    producer: e.producer.name,
                    startNs: e.mono_ns,
                    startSource: "queued",
                    requestKind: "embed",
                    endRequestKind: null,
                    endIdx: -1,
                    endNs: 0,
                    outcome: "open",
                    backendTokens: null,
                    totalMs: null,
                    ttftMs: null,
                    evals: null,
                    tokens: null,
                    chunkIdx: null,
                    firstOutIdx: -1,
                    firstOutNs: 0,
                    sessionId: e.session_id,
                    envModel: typeof e.model_instance_id === "string" && e.model_instance_id !== "" ? e.model_instance_id : null,
                    sessionKey: idKeys.session(stream, e.session_id),
                    attrModelIdx: -1,
                    attrModel: null,
                    cache: null,
                    spec: null,
                    initialRoute,
                    routes: null,
                };
                current = this.pushInstance(stream, rid, entry, inst, i, undo);
            }
        } else if (t === "request.started" && rid) {
            const upgradedPrev = current !== undefined && current.startSource === "queued" && current.endIdx < 0 ? current : null;
            const prevRoute = upgradedPrev !== null
                ? (upgradedPrev.routes?.items.at(-1) ?? upgradedPrev.initialRoute)
                : !entry
                  ? this.takePreStartRoute(stream, rid, undo)
                  : null;
            const envModel =
                typeof e.model_instance_id === "string" && e.model_instance_id !== ""
                    ? e.model_instance_id
                    : upgradedPrev !== null
                      ? upgradedPrev.envModel
                      : null;
            const inst: SpanInstance = {
                startIdx: i,
                requestId: rid,
                streamKey: stream,
                producer: e.producer.name,
                startNs: e.mono_ns,
                startSource: "started",
                requestKind: requestKindOf(e) ?? (upgradedPrev !== null ? upgradedPrev.requestKind : null),
                endRequestKind: null,
                endIdx: -1,
                endNs: 0,
                outcome: "open",
                backendTokens: null,
                totalMs: null,
                ttftMs: null,
                evals: null,
                tokens: null,
                chunkIdx: null,
                firstOutIdx: -1,
                firstOutNs: 0,
                sessionId: e.session_id,
                envModel,
                sessionKey: idKeys.session(stream, e.session_id),
                attrModelIdx: upgradedPrev !== null ? upgradedPrev.attrModelIdx : -1,
                attrModel: upgradedPrev !== null ? upgradedPrev.attrModel : null,
                cache: null,
                spec: null,
                initialRoute: prevRoute,
                routes: null,
            };
            current = this.pushInstance(stream, rid, entry, inst, i, undo);
        } else if ((t === "request.completed" || t === "request.failed" || t === "request.cancelled") && rid) {
            const outcome: RequestSpan["outcome"] =
                t === "request.completed" ? "completed" : t === "request.failed" ? "failed" : "cancelled";
            if (current && current.endIdx < 0) {
                const ended = current;
                ended.endIdx = i;
                ended.endNs = e.mono_ns;
                ended.outcome = outcome;
                ended.backendTokens = backendTokenCount(e);
                ended.endRequestKind = requestKindOf(e);
                ended.totalMs = numberAttr(e, "total_ms");
                ended.ttftMs = numberAttr(e, "ttft_ms");
                undo?.push(() => {
                    // An open instance's values (see where instances are created).
                    ended.endIdx = -1;
                    ended.endNs = 0;
                    ended.outcome = "open";
                    ended.backendTokens = null;
                    ended.endRequestKind = null;
                    ended.totalMs = null;
                    ended.ttftMs = null;
                });
            } else if (!current && isEmbeddingRequestEvent(e)) {
                const reportedMs = reportedRequestDurationMs(e);
                const startNs = reportedMs !== null ? Math.max(0, e.mono_ns - Math.round(reportedMs * 1e6)) : e.mono_ns;
                const startSource: RequestStartSource = reportedMs !== null ? "reported-duration" : "outcome-only";
                const initialRoute = this.takePreStartRoute(stream, rid, undo);
                const inst: SpanInstance = {
                    startIdx: i,
                    requestId: rid,
                    streamKey: stream,
                    producer: e.producer.name,
                    startNs,
                    startSource,
                    requestKind: "embed",
                    endRequestKind: null,
                    endIdx: i,
                    endNs: e.mono_ns,
                    outcome,
                    backendTokens: backendTokenCount(e),
                    totalMs: numberAttr(e, "total_ms"),
                    ttftMs: numberAttr(e, "ttft_ms"),
                    evals: null,
                    tokens: null,
                    chunkIdx: null,
                    firstOutIdx: -1,
                    firstOutNs: 0,
                    sessionId: e.session_id,
                    envModel: typeof e.model_instance_id === "string" && e.model_instance_id !== "" ? e.model_instance_id : null,
                    sessionKey: idKeys.session(stream, e.session_id),
                    attrModelIdx: -1,
                    attrModel: null,
                    cache: null,
                    spec: null,
                    initialRoute,
                    routes: null,
                };
                current = this.pushInstance(stream, rid, entry, inst, i, undo);
            }
        } else if (t === "inference.decode.completed" && rid) {
            const evalMs = backendEvalMs(e);
            if (current && evalMs !== null) {
                const evals = (current.evals ??= { idx: [], ms: [], ns: [] });
                evals.idx.push(i);
                evals.ms.push(evalMs);
                evals.ns.push(e.mono_ns);
                undo?.push(() => {
                    evals.idx.pop();
                    evals.ms.pop();
                    evals.ns.pop();
                });
            }
        } else if (t === "inference.token.generated") {
            const n = outputTokenCount(e);
            if (n === null) {
                this.chunkIdx.push(i);
                undo?.push(() => {
                    this.chunkIdx.pop();
                });
            }
            if (current) {
                const inst = current;
                if (n === null) {
                    const chunks = (inst.chunkIdx ??= []);
                    chunks.push(i);
                    undo?.push(() => {
                        chunks.pop();
                    });
                } else {
                    const tokens = (inst.tokens ??= new TokenList());
                    const monotone = tokens.monotone;
                    tokens.push(i, e.mono_ns, n);
                    undo?.push(() => {
                        tokens.pop(monotone);
                    });
                }
                if (inst.firstOutIdx < 0) {
                    inst.firstOutIdx = i;
                    inst.firstOutNs = e.mono_ns;
                    undo?.push(() => {
                        inst.firstOutIdx = -1;
                        inst.firstOutNs = 0;
                    });
                }
            } else if (n !== null) {
                const loose = this.loose;
                const monotone = loose.monotone;
                loose.push(i, e.mono_ns, n);
                undo?.push(() => {
                    loose.pop(monotone);
                });
            }
        }

        if (isExecutionRouteEvent(e)) {
            this.routeEventIdx.push(i);
            this.routeEvents.push(e);
            undo?.push(() => {
                this.routeEventIdx.pop();
                this.routeEvents.pop();
            });
            if (rid) {
                const parsedRoute = parseExecutionRoute(e);
                if (parsedRoute) {
                    const reqRoute = requestRouteFromRecord(parsedRoute);
                    if (current) {
                        const inst = current;
                        const routes = (inst.routes ??= { idx: [], items: [] });
                        const prev = routes.items.at(-1) ?? inst.initialRoute;
                        routes.idx.push(i);
                        routes.items.push(mergeRequestExecutionRoute(prev, reqRoute));
                        undo?.push(() => {
                            routes.idx.pop();
                            routes.items.pop();
                        });
                    } else {
                        let byRid = this.preStartRoutes.get(stream);
                        if (!byRid) {
                            byRid = new Map<string, RequestExecutionRoute>();
                            this.preStartRoutes.set(stream, byRid);
                        }
                        const owner = byRid;
                        const before = owner.get(rid);
                        owner.set(rid, mergeRequestExecutionRoute(before ?? null, reqRoute));
                        undo?.push(() => {
                            if (before === undefined) {
                                owner.delete(rid);
                            } else {
                                owner.set(rid, before);
                            }
                        });
                    }
                }
            }
        }
        if (isOrchestrationEvent(e)) {
            this.orchEventIdx.push(i);
            this.orchEvents.push(e);
            undo?.push(() => {
                this.orchEventIdx.pop();
                this.orchEvents.pop();
            });
        }

        if (rid && t !== "inference.token.generated") {
            // After the chain: a request.started / embed fallback reports for the span it opened.
            const reports = current ? noteSpanReports(e) : null;
            if (current && reports) {
                const inst = current;
                if (inst.attrModelIdx < 0 && reports.model !== null) {
                    const before = inst.attrModel;
                    inst.attrModelIdx = i;
                    inst.attrModel = reports.model;
                    undo?.push(() => {
                        inst.attrModelIdx = -1;
                        inst.attrModel = before;
                    });
                }
                if (reports.cache) {
                    const cache = (inst.cache ??= { idx: [], items: [] });
                    cache.idx.push(i);
                    cache.items.push(reports.cache);
                    undo?.push(() => {
                        cache.idx.pop();
                        cache.items.pop();
                    });
                }
                if (reports.spec) {
                    const spec = (inst.spec ??= { idx: [], items: [] });
                    spec.idx.push(i);
                    spec.items.push(reports.spec);
                    undo?.push(() => {
                        spec.idx.pop();
                        spec.items.pop();
                    });
                }
            }
        }
        if (current && rid) {
            this.dirtySpans.add(this.lookupEntry(stream, rid)!.slot);
        }
        if (t === "session.created") {
            const model = sessionCreatedModel(e);
            if (model !== null) {
                const key = idKeys.session(idKeys.stream(e), e.session_id);
                if (!this.sessionModels.has(key)) {
                    this.sessionModels.set(key, { idx: i, model });
                    this.refreshAllSpans = true;
                    undo?.push(() => {
                        this.sessionModels.delete(key);
                    });
                }
            }
        }

        if (isErrorEvent(e)) {
            this.errorIdx.push(i);
            this.errorIds.push(e.event_id);
            this.errorTypes.push(t);
            undo?.push(() => {
                this.errorIdx.pop();
                this.errorIds.pop();
                this.errorTypes.pop();
            });
        }
    }

    /** Equal to deriveMetrics(events.slice(0, count)), memoized and deep-frozen against mutation. */
    at(count: number): Metrics {
        const c = Math.max(0, Math.min(Math.floor(count), this.events.length));
        this.settle();
        if (this.processed < c) {
            this.extendTo(c);
        }
        const hit = this.memo.findIndex((m) => m.count === c);
        if (hit >= 0) {
            const entry = this.memo[hit]!;
            if (hit > 0) {
                this.memo.splice(hit, 1);
                this.memo.unshift(entry);
            }
            return entry.value;
        }
        const value = freezeMetrics(this.compute(c));
        this.memo.unshift({ count: c, value });
        this.memo.length = Math.min(this.memo.length, 2);
        return value;
    }

    private project(inst: SpanInstance, c: number): { span: RequestSpan; work: SpanWork } {
        const ended = inst.endIdx >= 0 && inst.endIdx < c;
        const nTok = inst.tokens !== null ? countBelow(inst.tokens.idx, c) : 0;
        const nEval = inst.evals !== null ? countBelow(inst.evals.idx, c) : 0;
        const nCache = inst.cache !== null ? countBelow(inst.cache.idx, c) : 0;
        const nSpec = inst.spec !== null ? countBelow(inst.spec.idx, c) : 0;
        const nRoute = inst.routes !== null ? countBelow(inst.routes.idx, c) : 0;
        const sessionModel = this.sessionModels.get(inst.sessionKey);
        const span: RequestSpan = {
            requestId: inst.requestId,
            streamKey: inst.streamKey,
            producer: inst.producer,
            startNs: inst.startNs,
            endNs: ended ? inst.endNs : null,
            outcome: ended ? inst.outcome : "open",
            firstTokenNs: inst.firstOutIdx >= 0 && inst.firstOutIdx < c ? inst.firstOutNs : null,
            tokens: nTok > 0 ? inst.tokens!.cum[nTok - 1]! : 0,
            chunks: inst.chunkIdx !== null ? countBelow(inst.chunkIdx, c) : 0,
            backendTokens: ended ? inst.backendTokens : null,
            tokenCount: null,
            decode: null,
            sessionId: inst.sessionId,
            model:
                (inst.attrModelIdx >= 0 && inst.attrModelIdx < c ? inst.attrModel : null) ??
                (sessionModel && sessionModel.idx < c ? sessionModel.model : null) ??
                inst.envModel,
            promptCache: nCache > 0 ? inst.cache!.items[nCache - 1]! : null,
            speculation: nSpec > 0 ? inst.spec!.items[nSpec - 1]! : null,
            requestKind: inst.requestKind ?? (ended ? inst.endRequestKind : null),
            startSource: inst.startSource,
            executionRoute: nRoute > 0 ? inst.routes!.items[nRoute - 1]! : inst.initialRoute,
        };
        const totalMs = ended ? inst.totalMs : null;
        const ttftMs = ended ? inst.ttftMs : null;
        if (nTok > 0 || nEval > 0 || totalMs !== null || ttftMs !== null) {
            return {
                span,
                work: {
                    tokens: nTok > 0 ? inst.tokens!.prefix(nTok) : EMPTY_SPAN_WORK.tokens,
                    evalMs: nEval > 0 ? inst.evals!.ms[nEval - 1]! : null,
                    evalEndNs: nEval > 0 ? inst.evals!.ns[nEval - 1]! : null,
                    totalMs,
                    ttftMs,
                },
            };
        }
        return { span, work: EMPTY_SPAN_WORK };
    }

    private computeLive(c: number): Metrics {
        const live = this.publication;
        const events = snapshotBacking(this.events)?.backing ?? this.events;
        this.publicationStats.liveReads += 1;
        this.lastReplayed = 0;
        const update = (slot: number) => {
            const { span, work } = this.project(this.keyOrder[slot]!.instances.at(-1)!, c);
            finalizeTokenSpan(span, work);
            live.requests[slot] = span;
            live.work.set(span, work);
            this.publicationStats.projectedSpans += 1;
        };
        if (this.refreshAllSpans || this.dirtySpans.size > 0) {
            // A new output array is required when its contents change. All other
            // slots share finalized spans and avoid reallocation.
            live.requests = live.requests.slice();
            this.publicationStats.requestArrays += 1;
            if (this.refreshAllSpans) {
                for (let slot = 0; slot < this.keyOrder.length; slot += 1) update(slot);
            } else {
                for (const slot of this.dirtySpans) update(slot);
            }
            live.prepared = prepareMetricRequests(live.requests, live.workOf, true);
            this.refreshAllSpans = false;
            this.dirtySpans.clear();
        }
        if (live.errorCount !== this.errorIdx.length) {
            const byType = { ...live.errorsByType };
            for (let i = live.errorCount; i < this.errorIdx.length; i += 1) {
                const t = this.errorTypes[i]!;
                byType[t] = (byType[t] ?? 0) + 1;
            }
            live.errorCount = this.errorIdx.length;
            live.errorsByType = byType;
            live.errorIds = this.errorIds.slice();
        }
        if (live.routeCount !== this.routeEvents.length) {
            live.updateRoutes(this.routeEvents);
            live.routeCount = this.routeEvents.length;
        }
        if (live.orchestrationCount !== this.orchEvents.length) {
            live.orchestration = deriveOrchestrationMetrics(this.orchEvents);
            live.orchestrationCount = this.orchEvents.length;
        }
        return assembleMetrics(
            {
                eventCount: c,
                requests: live.requests,
                workOf: live.workOf,
                looseTokens: this.loose.prefix(this.loose.idx.length),
                chunkEvents: this.chunkIdx.length,
                firstNs: c > 0 ? events[0]!.mono_ns : null,
                lastNs: c > 0 ? events[c - 1]!.mono_ns : null,
                errorsByType: live.errorsByType,
                errorIds: live.errorIds,
                counters: this.counters,
            },
            live.prepared,
            live.routes,
            live.orchestration,
        );
    }

    private compute(c: number): Metrics {
        if (c === this.processed) {
            return this.computeLive(c);
        }
        const events = this.events;
        const cp = Math.floor(c / METRICS_CHECKPOINT);
        const counters = cloneCounters(this.checkpoints[cp]!);
        for (let i = cp * METRICS_CHECKPOINT; i < c; i += 1) {
            stepCounters(counters, events[i]!);
        }
        this.lastReplayed = c - cp * METRICS_CHECKPOINT;

        const requests: RequestSpan[] = [];
        const work = new Map<RequestSpan, SpanWork>();
        const nKeys = countBelow(this.keyFirstIdx, c);
        for (let r = 0; r < nKeys; r += 1) {
            const list = this.keyOrder[r]!.instances;
            // The latest start before c (the span deriveMetrics holds for this key).
            let k = list.length - 1;
            while (list[k]!.startIdx >= c) {
                k -= 1;
            }
            const inst = list[k]!;
            const projected = this.project(inst, c);
            requests.push(projected.span);
            work.set(projected.span, projected.work);
        }

        const nErr = countBelow(this.errorIdx, c);
        const errorsByType: Record<string, number> = {};
        for (let j = 0; j < nErr; j += 1) {
            const t = this.errorTypes[j]!;
            errorsByType[t] = (errorsByType[t] ?? 0) + 1;
        }

        const nRouteEv = countBelow(this.routeEventIdx, c);
        const nOrchEv = countBelow(this.orchEventIdx, c);

        return assembleMetrics({
            eventCount: c,
            requests,
            workOf: (span) => work.get(span) ?? EMPTY_SPAN_WORK,
            looseTokens: this.loose.prefix(countBelow(this.loose.idx, c)),
            chunkEvents: countBelow(this.chunkIdx, c),
            firstNs: c > 0 ? events[0]!.mono_ns : null,
            lastNs: c > 0 ? events[c - 1]!.mono_ns : null,
            errorsByType,
            errorIds: this.errorIds.slice(0, nErr),
            counters,
            routeEvents: nRouteEv > 0 ? this.routeEvents.slice(0, nRouteEv) : undefined,
            orchestrationEvents: nOrchEv > 0 ? this.orchEvents.slice(0, nOrchEv) : undefined,
        });
    }

    /** Fresh unfinalized request spans and loose-token inputs for off-hot-path token metrics parity checks. */
    tokenParityInputs(c: number): {
        requests: RequestSpan[];
        workOf: (span: RequestSpan) => SpanWork;
        looseTokens: TokenSeries;
        chunks: number;
        firstNs: number | null;
        lastNs: number | null;
    } {
        const events = snapshotBacking(this.events)?.backing ?? this.events;
        const limit = Math.max(0, Math.min(this.processed, c));
        const requests: RequestSpan[] = [];
        const work = new Map<RequestSpan, SpanWork>();
        const nKeys = countBelow(this.keyFirstIdx, limit);
        for (let r = 0; r < nKeys; r += 1) {
            const list = this.keyOrder[r]!.instances;
            let k = list.length - 1;
            while (list[k]!.startIdx >= limit) {
                k -= 1;
            }
            const projected = this.project(list[k]!, limit);
            requests.push(projected.span);
            work.set(projected.span, projected.work);
        }
        return {
            requests,
            workOf: (span) => work.get(span) ?? EMPTY_SPAN_WORK,
            looseTokens: this.loose.prefix(countBelow(this.loose.idx, limit)),
            chunks: countBelow(this.chunkIdx, limit),
            firstNs: limit > 0 ? events[0]!.mono_ns : null,
            lastNs: limit > 0 ? events[limit - 1]!.mono_ns : null,
        };
    }
}

class MetricsPublication {
    requests: RequestSpan[] = [];
    readonly work = new WeakMap<RequestSpan, SpanWork>();
    readonly workOf = (span: RequestSpan) => this.work.get(span) ?? EMPTY_SPAN_WORK;
    prepared = prepareMetricRequests(this.requests, this.workOf, true);
    errorsByType: Record<string, number> = {};
    errorIds: string[] = [];
    errorCount = 0;
    routes = prepareMetricRoutes([]);
    routeCount = 0;
    private readonly routeRecords = new Map<string, ExecutionRouteRecord>();
    orchestration = deriveOrchestrationMetrics([]);
    orchestrationCount = 0;

    updateRoutes(events: readonly ObservatoryEvent[]): void {
        const counts = { ...this.routes, byMode: { ...this.routes.byMode }, byBand: { ...this.routes.byBand } };
        const step = (record: ExecutionRouteRecord, amount: 1 | -1) => {
            counts.byMode[record.mode] += amount;
            if (record.band !== null) counts.byBand[record.band] += amount;
            if (record.autoSelected === true) counts.autoCount += amount;
            else if (record.autoSelected === false) counts.manualCount += amount;
        };
        for (let i = this.routeCount; i < events.length; i += 1) {
            const record = parseExecutionRoute(events[i]!);
            if (!record) continue;
            const prior = this.routeRecords.get(record.key);
            const merged = prior ? mergeRecord(prior, record) : record;
            if (prior) step(prior, -1);
            step(merged, 1);
            this.routeRecords.set(merged.key, merged);
        }
        counts.total = this.routeRecords.size;
        this.routes = counts;
    }
}

// A store change keeps the index: it follows an in-order append and rewinds
// past a batch merged into the tail (MetricsIndex.follow).
const indexes = new HistoryIndexCache<MetricsIndex>((index, next, change) => index.follow(next, change));

/**
 * The metrics index for an events array. Arrays from the session store or
 * orderEvents (never mutated) share a cached index; any other array gets a
 * fresh one.
 */
export function getMetricsIndex(events: readonly ObservatoryEvent[]): MetricsIndex {
    if (!isOrdered(events)) {
        return new MetricsIndex(events);
    }
    let index = indexes.get(events);
    if (!index) {
        index = new MetricsIndex(events);
        indexes.set(events, index);
    }
    return index;
}

/** Equal to deriveMetrics(events.slice(0, count)), incremental across calls on the same session. */
export function metricsAt(events: readonly ObservatoryEvent[], count = events.length): Metrics {
    return getMetricsIndex(events).at(Math.min(count, events.length));
}

/** Returns full-session Metrics if an ordered MetricsIndex is already cached for `events`, else null. */
export function cachedMetrics(events: readonly ObservatoryEvent[]): Metrics | null {
    if (!isOrdered(events)) {
        return null;
    }
    const index = indexes.get(events);
    return index ? index.at(events.length) : null;
}

export interface TokenMetricsParityResult {
    readonly ok: boolean;
    readonly eventCount: number;
    readonly mismatchedFields: string[];
}

const DEFAULT_TOKEN_PARITY_MAX_PREFIX = 8192;
const TOKEN_METRICS_FIELDS: readonly (keyof TokenMetrics)[] = [
    "total",
    "provenance",
    "fromBackend",
    "fromEvents",
    "chunks",
    "uncountedRequests",
    "overallRate",
    "activeDecodeMs",
    "recentRate",
    "windowMs",
    "backendReported",
];

/**
 * Opt-in bounded developer diagnostic (Wave-15K / lane07 orphan #11): compares
 * independent `computeTokenMetrics` over freshly cloned request span inputs
 * against indexed `publishTokenMetrics` on a capped recording prefix. Never
 * runs on hot ingest/render paths and never mutates input events or index state.
 */
export function verifyTokenMetricsParity(
    events: readonly ObservatoryEvent[],
    count?: number,
    maxPrefix: number = DEFAULT_TOKEN_PARITY_MAX_PREFIX,
): TokenMetricsParityResult {
    const cap = Number.isFinite(maxPrefix) && maxPrefix >= 0 ? Math.floor(maxPrefix) : DEFAULT_TOKEN_PARITY_MAX_PREFIX;
    const requested = count === undefined ? events.length : Number.isNaN(count) ? 0 : Math.max(0, Math.floor(count));
    const limit = Math.min(events.length, cap, requested);
    const snapshot = isOrdered(events) ? events : Object.freeze(events.slice(0, limit));
    const index = getMetricsIndex(snapshot);
    const indexed = index.at(limit).tokens;
    const inputs = index.tokenParityInputs(limit);
    // Clone fresh span objects before computeTokenMetrics finalizes span state.
    const workClones = new Map<RequestSpan, SpanWork>();
    const freshRequests = inputs.requests.map((span) => {
        const clone: RequestSpan = { ...span, tokenCount: null, decode: null };
        workClones.set(clone, inputs.workOf(span));
        return clone;
    });
    const direct = computeTokenMetrics(
        freshRequests,
        (span) => workClones.get(span) ?? EMPTY_SPAN_WORK,
        inputs.looseTokens,
        inputs.chunks,
        inputs.firstNs,
        inputs.lastNs,
    );
    const mismatchedFields: string[] = [];
    for (const field of TOKEN_METRICS_FIELDS) {
        if (!Object.is(direct[field], indexed[field])) {
            mismatchedFields.push(field);
        }
    }
    return {
        ok: mismatchedFields.length === 0,
        eventCount: limit,
        mismatchedFields,
    };
}
