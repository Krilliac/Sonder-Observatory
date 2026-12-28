/**
 * DOM-free state of the comparison view: what each side (A = baseline,
 * B = candidate) shows, the alignment mode, and cached analyses.
 *
 * A side is empty, a loaded recording (.sobs / NDJSON / JSONL, read with
 * loadRecording), or the viewer's current session (a fixture, an opened file
 * or a live connection; the host passes its events on every render). A live
 * current session keeps growing, so its re-analysis is throttled to one per
 * `liveThrottleMs`; the host asks `pendingRefreshMs()` when to render again.
 */
import type { ObservatoryEvent } from "../protocol/events";
import type { RecordingTruncation } from "../recording/limits";
import { loadRecording, type LoadedRecording } from "../recording/sobs";
import { isOrdered } from "../replay/lookup";
import { compareSessionsAt, ComparisonCursor, type Comparison } from "./compare";
import {
    analyzeSession,
    analyzeSessionAtImmutable,
    unitGroupDelta,
    type AlignMode,
    type SessionAnalysis,
} from "./summary";

export type SideId = "a" | "b";

export type SideSource =
    | { kind: "empty" }
    | { kind: "current" }
    | { kind: "recording"; label: string; events: readonly ObservatoryEvent[]; rejected: number; truncated: RecordingTruncation | null };

export interface SideView {
    id: SideId;
    title: string;
    kind: SideSource["kind"];
    label: string;
    events: number | null;
    rejected: number;
    truncated: RecordingTruncation | null;
    synthetic: boolean;
    error: string | null;
    /** Effective clipped event prefix count when bounded; null for full session. */
    prefixCount: number | null;
}

export interface ComparePrefixState {
    mode: AlignMode;
    aCount: number | null;
    bCount: number | null;
    bounded: boolean;
}

export interface LoadResult {
    ok: boolean;
    events: number;
    rejected: number;
    truncated: RecordingTruncation | null;
    error: string | null;
}

export interface CompareControllerOptions {
    /** Minimum time between re-analyses of a growing current session (default 1000 ms). */
    liveThrottleMs?: number;
    now?: () => number;
    mode?: AlignMode;
}

export const SIDE_TITLES: Record<SideId, string> = { a: "A · Baseline", b: "B · Candidate" };

/**
 * Content signal of the analysed current session. The host's SessionStore
 * replaces its events array on every append, so array identity says nothing:
 * the first event identifies the session (a reset or a different source
 * starts with another event object), and length + last event detect growth.
 */
const MAX_PREFIX_CACHE_ENTRIES = 4;
const MAX_LARGE_PREFIX_CACHE_ENTRIES = 1;
const LARGE_TRACE_THRESHOLD = 32_768;

function prefixCacheLimit(eventCount: number): number {
    return eventCount > LARGE_TRACE_THRESHOLD ? MAX_LARGE_PREFIX_CACHE_ENTRIES : MAX_PREFIX_CACHE_ENTRIES;
}

interface CurrentCache {
    first: ObservatoryEvent;
    last: ObservatoryEvent;
    length: number;
    at: number;
    fullAnalysis: SessionAnalysis | null;
    prefixes: Map<number, SessionAnalysis>;
}

function lruGet(cache: Map<number, SessionAnalysis>, key: number): SessionAnalysis | undefined {
    const hit = cache.get(key);
    if (hit !== undefined) {
        cache.delete(key);
        cache.set(key, hit);
    }
    return hit;
}

function lruSet(cache: Map<number, SessionAnalysis>, key: number, value: SessionAnalysis, maxEntries = MAX_PREFIX_CACHE_ENTRIES): void {
    cache.delete(key);
    cache.set(key, value);
    while (cache.size > maxEntries) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) {
            break;
        }
        cache.delete(oldest);
    }
}

function clipPrefixCount(length: number, count: number | undefined): number | undefined {
    if (count == null) {
        return undefined;
    }
    if (Number.isNaN(count)) {
        return 0;
    }
    return Math.max(0, Math.min(length, Math.floor(count)));
}

function normalizePrefixInput(count: number | undefined): number | undefined {
    if (count == null || !Number.isFinite(count)) {
        return undefined;
    }
    if (count <= 0) {
        return 0;
    }
    return Math.floor(count);
}

export class CompareController {
    private readonly comparisonCursor = new ComparisonCursor();
    private sources: Record<SideId, SideSource> = { a: { kind: "empty" }, b: { kind: "current" } };
    private prefixCounts: Record<SideId, number | undefined> = { a: undefined, b: undefined };
    private errors: Record<SideId, string | null> = { a: null, b: null };
    private recordingAnalyses = new WeakMap<object, SessionAnalysis>();
    private recordingPrefixAnalyses = new WeakMap<object, Map<number, SessionAnalysis>>();
    private analysisIds = new WeakMap<SessionAnalysis, number>();
    private nextAnalysisId = 1;
    private current: readonly ObservatoryEvent[] = [];
    private currentLabel = "current session";
    private currentCache: CurrentCache | null = null;
    private pendingSince: number | null = null;
    private cachedComparison: {
        a: SessionAnalysis;
        b: SessionAnalysis;
        mode: AlignMode;
        aCount: number | undefined;
        bCount: number | undefined;
        value: Comparison;
    } | null = null;
    private version = 0;
    private alignMode: AlignMode;
    private lastUnitDeltaState: { changedCount: number; orderChanged: boolean } | null = null;
    private readonly throttleMs: number;
    private readonly now: () => number;

    constructor(options: CompareControllerOptions = {}) {
        this.throttleMs = options.liveThrottleMs ?? 1000;
        this.now = options.now ?? (() => Date.now());
        this.alignMode = options.mode ?? "request";
    }

    get mode(): AlignMode {
        return this.alignMode;
    }

    /** Bounded read-only delta summary from the most recent current-session publication advance. */
    get lastUnitDelta(): { changedCount: number; orderChanged: boolean } | null {
        return this.lastUnitDeltaState;
    }

    /** Raw configured prefix count for a side, or undefined for full session. */
    prefixCount(id: SideId): number | undefined {
        return this.prefixCounts[id];
    }

    /** Effective clipped event prefix count for a side, or null when empty or full-session default. */
    effectiveCount(id: SideId): number | null {
        const src = this.sources[id];
        if (src.kind === "empty") {
            return null;
        }
        const len = src.kind === "current" ? this.current.length : src.events.length;
        const clipped = clipPrefixCount(len, this.prefixCounts[id]);
        return clipped ?? null;
    }

    /** Combined comparison alignment mode and selected A/B prefix bounds. */
    compareState(): ComparePrefixState {
        const aCount = this.effectiveCount("a");
        const bCount = this.effectiveCount("b");
        return {
            mode: this.alignMode,
            aCount,
            bCount,
            bounded: this.prefixCounts.a !== undefined || this.prefixCounts.b !== undefined,
        };
    }

    /** Bounds comparison on one side to its first `count` events (undefined restores full session). */
    setPrefixCount(side: SideId, count: number | undefined): void {
        const next = normalizePrefixInput(count);
        if (next === this.prefixCounts[side]) {
            return;
        }
        this.prefixCounts[side] = next;
        this.version += 1;
    }

    /** Sets both A and B prefix bounds together (undefined restores full session for that side). */
    setPrefixCounts(aCount: number | undefined, bCount: number | undefined): void {
        const nextA = normalizePrefixInput(aCount);
        const nextB = normalizePrefixInput(bCount);
        if (nextA === this.prefixCounts.a && nextB === this.prefixCounts.b) {
            return;
        }
        this.prefixCounts = { a: nextA, b: nextB };
        this.version += 1;
    }

    /** Clears both A and B prefix bounds back to full-session comparison. */
    clearPrefixCounts(): void {
        this.setPrefixCounts(undefined, undefined);
    }

    /** Called by the host on every render with the viewer's current session. */
    setCurrent(events: readonly ObservatoryEvent[], label = "current session"): void {
        if (events.length === 0 || (this.currentCache !== null && events[0] !== this.currentCache.first)) {
            this.lastUnitDeltaState = null;
        }
        this.current = events;
        if (events.length === 0) {
            // Nothing to analyse, so no throttled refresh can be pending.
            this.pendingSince = null;
        }
        if (label !== this.currentLabel) {
            this.currentLabel = label;
            this.version += 1;
        }
    }

    loadRecordingText(side: SideId, text: string, label: string): LoadResult {
        return this.applyLoadedRecording(side, loadRecording(text), label);
    }

    /** Applies the result of loadRecording / loadRecordingChunked / loadRecordingStream to a side. */
    applyLoadedRecording(side: SideId, loaded: LoadedRecording, label: string): LoadResult {
        const rejected = loaded.rejectedTotal;
        const truncated = loaded.truncated ?? null;
        if (loaded.events.length === 0) {
            const reason = loaded.rejected[0]?.reason;
            const more = loaded.rejectedOmitted > 0 ? ` (${loaded.rejectedOmitted} more not shown)` : "";
            const error = `No events could be read from ${label}${reason ? `: ${reason}` : ""}${more}.`;
            this.setError(side, error);
            return { ok: false, events: 0, rejected, truncated, error };
        }
        this.setRecording(side, loaded.events, label, rejected, truncated);
        return { ok: true, events: loaded.events.length, rejected, truncated, error: null };
    }

    /** Records an error on a side without discarding its previously loaded source. */
    setError(side: SideId, error: string | null): void {
        this.errors[side] = error;
        this.version += 1;
    }

    /** Uses already parsed events as a recording side. */
    setRecording(
        side: SideId,
        events: readonly ObservatoryEvent[],
        label: string,
        rejected = 0,
        truncated: RecordingTruncation | null = null,
    ): void {
        this.sources[side] = { kind: "recording", label, events, rejected, truncated };
        this.prefixCounts[side] = undefined;
        this.errors[side] = null;
        this.version += 1;
        this.dropPendingIfCurrentUnused();
    }

    useCurrent(side: SideId): void {
        this.sources[side] = { kind: "current" };
        this.prefixCounts[side] = undefined;
        this.errors[side] = null;
        this.version += 1;
    }

    clear(side: SideId): void {
        this.sources[side] = { kind: "empty" };
        this.prefixCounts[side] = undefined;
        this.errors[side] = null;
        this.version += 1;
        this.dropPendingIfCurrentUnused();
    }

    /** A pending refresh only means something while a side still shows the current session. */
    private dropPendingIfCurrentUnused(): void {
        if (this.sources.a.kind !== "current" && this.sources.b.kind !== "current") {
            this.pendingSince = null;
            this.lastUnitDeltaState = null;
        }
    }

    swap(): void {
        this.sources = { a: this.sources.b, b: this.sources.a };
        this.prefixCounts = { a: this.prefixCounts.b, b: this.prefixCounts.a };
        this.errors = { a: this.errors.b, b: this.errors.a };
        this.version += 1;
    }

    setMode(mode: AlignMode): void {
        if (mode !== this.alignMode) {
            this.alignMode = mode;
            this.lastUnitDeltaState = null;
            this.version += 1;
        }
    }

    side(id: SideId): SideView {
        const src = this.sources[id];
        const base = { id, title: SIDE_TITLES[id], kind: src.kind, error: this.errors[id] };
        if (src.kind === "empty") {
            return { ...base, label: "No session selected", events: null, rejected: 0, truncated: null, synthetic: false, prefixCount: null };
        }
        const analysis = this.analysis(id);
        const prefixCount = this.effectiveCount(id);
        if (src.kind === "current") {
            return { ...base, label: this.currentLabel, events: this.current.length, rejected: 0, truncated: null, synthetic: analysis?.synthetic ?? false, prefixCount };
        }
        return { ...base, label: src.label, events: src.events.length, rejected: src.rejected, truncated: src.truncated, synthetic: analysis?.synthetic ?? false, prefixCount };
    }

    /** Analysis shown for a side (possibly a throttled, slightly stale one for a growing live session). */
    analysis(id: SideId): SessionAnalysis | null {
        const src = this.sources[id];
        if (src.kind === "empty") {
            return null;
        }
        if (src.kind === "recording") {
            const count = clipPrefixCount(src.events.length, this.prefixCounts[id]);
            if (count === undefined) {
                let a = this.recordingAnalyses.get(src.events);
                if (!a) {
                    a = this.register(isOrdered(src.events) ? analyzeSessionAtImmutable(src.events) : analyzeSession(src.events));
                    this.recordingAnalyses.set(src.events, a);
                }
                return a;
            }
            let prefixMap = this.recordingPrefixAnalyses.get(src.events);
            if (!prefixMap) {
                prefixMap = new Map<number, SessionAnalysis>();
                this.recordingPrefixAnalyses.set(src.events, prefixMap);
            }
            const cached = lruGet(prefixMap, count);
            if (cached !== undefined) {
                return cached;
            }
            const a = this.register(
                isOrdered(src.events) ? analyzeSessionAtImmutable(src.events, count) : analyzeSession(src.events.slice(0, count)),
            );
            lruSet(prefixMap, count, a, prefixCacheLimit(src.events.length));
            return a;
        }
        if (this.current.length === 0) {
            this.pendingSince = null;
            return null;
        }
        const events = this.current;
        const first = events[0]!;
        const last = events[events.length - 1]!;
        const count = clipPrefixCount(events.length, this.prefixCounts[id]);
        const cache = this.currentCache;
        const sameSession = cache !== null && cache.first === first;
        const sameSnapshot = sameSession && cache.length === events.length && cache.last === last;
        if (sameSnapshot) {
            this.pendingSince = null;
            if (count === undefined) {
                if (cache.fullAnalysis !== null) {
                    return cache.fullAnalysis;
                }
                const analysis = this.register(isOrdered(events) ? analyzeSessionAtImmutable(events) : analyzeSession(events));
                cache.fullAnalysis = analysis;
                return analysis;
            }
            const hit = lruGet(cache.prefixes, count);
            if (hit !== undefined) {
                return hit;
            }
            const analysis = this.register(
                isOrdered(events) ? analyzeSessionAtImmutable(events, count) : analyzeSession(events.slice(0, count)),
            );
            const delta = unitGroupDelta(analysis.groups[this.alignMode]);
            if (delta !== undefined) {
                this.lastUnitDeltaState = { changedCount: delta.indices.length, orderChanged: delta.orderChanged };
            }
            lruSet(cache.prefixes, count, analysis, prefixCacheLimit(events.length));
            return analysis;
        }
        const now = this.now();
        if (sameSession && now - cache.at < this.throttleMs) {
            if (count === undefined && cache.fullAnalysis !== null) {
                this.pendingSince ??= cache.at;
                return cache.fullAnalysis;
            }
            if (count !== undefined) {
                const hit = lruGet(cache.prefixes, count);
                if (hit !== undefined) {
                    this.pendingSince ??= cache.at;
                    return hit;
                }
            }
        }
        const analysis = this.register(
            count === undefined
                ? isOrdered(events)
                    ? analyzeSessionAtImmutable(events)
                    : analyzeSession(events)
                : isOrdered(events)
                  ? analyzeSessionAtImmutable(events, count)
                  : analyzeSession(events.slice(0, count)),
        );
        const delta = unitGroupDelta(analysis.groups[this.alignMode]);
        if (delta !== undefined) {
            this.lastUnitDeltaState = { changedCount: delta.indices.length, orderChanged: delta.orderChanged };
        }
        if (sameSession && now - cache.at < this.throttleMs) {
            if (count === undefined) {
                cache.fullAnalysis = analysis;
            } else {
                lruSet(cache.prefixes, count, analysis, prefixCacheLimit(events.length));
            }
            this.pendingSince ??= cache.at;
            return analysis;
        }
        this.pendingSince = null;
        // Stamped after the analysis so a slow one cannot make the next call re-run immediately.
        const prefixes = new Map<number, SessionAnalysis>();
        if (count !== undefined) {
            prefixes.set(count, analysis);
        }
        this.currentCache = {
            first,
            last,
            length: events.length,
            at: this.now(),
            fullAnalysis: count === undefined ? analysis : null,
            prefixes,
        };
        return analysis;
    }

    /** Milliseconds until a throttled current-session re-analysis is due, or null if none is pending. */
    pendingRefreshMs(): number | null {
        if (this.pendingSince === null) {
            return null;
        }
        return Math.max(0, this.pendingSince + this.throttleMs - this.now());
    }

    private sideEvents(id: SideId): readonly ObservatoryEvent[] | null {
        const src = this.sources[id];
        if (src.kind === "empty") {
            return null;
        }
        if (src.kind === "recording") {
            return src.events;
        }
        return this.current.length > 0 ? this.current : null;
    }

    /** Detached comparison of the selected prefixes, captured only on explicit request. */
    snapshot(): Comparison | null {
        const a = this.sideEvents("a");
        const b = this.sideEvents("b");
        if (a === null || b === null) {
            return null;
        }
        return compareSessionsAt(
            a,
            b,
            this.alignMode,
            clipPrefixCount(a.length, this.prefixCounts.a),
            clipPrefixCount(b.length, this.prefixCounts.b),
        );
    }

    /** The comparison, or null until both sides have events. */
    comparison(): Comparison | null {
        const a = this.analysis("a");
        const b = this.analysis("b");
        if (!a || !b) {
            this.cachedComparison = null;
            return null;
        }
        const eventsA = this.sideEvents("a");
        const eventsB = this.sideEvents("b");
        const aCount = eventsA ? clipPrefixCount(eventsA.length, this.prefixCounts.a) : undefined;
        const bCount = eventsB ? clipPrefixCount(eventsB.length, this.prefixCounts.b) : undefined;
        const c = this.cachedComparison;
        if (c && c.a === a && c.b === b && c.mode === this.alignMode && c.aCount === aCount && c.bCount === bCount) {
            return c.value;
        }
        const value = this.comparisonCursor.read(a, b, this.alignMode);
        this.cachedComparison = { a, b, mode: this.alignMode, aCount, bCount, value };
        return value;
    }

    /** Changes whenever anything the view shows changes. */
    stamp(): string {
        const id = (s: SideId) => {
            const a = this.analysis(s);
            return a ? this.analysisIds.get(a) : 0;
        };
        const aPref = this.prefixCounts.a ?? "all";
        const bPref = this.prefixCounts.b ?? "all";
        return `${this.version}|${this.alignMode}|${aPref}|${bPref}|${id("a")}|${id("b")}`;
    }

    private register(analysis: SessionAnalysis): SessionAnalysis {
        analysis = Object.freeze({ ...analysis });
        this.analysisIds.set(analysis, this.nextAnalysisId++);
        return analysis;
    }
}
