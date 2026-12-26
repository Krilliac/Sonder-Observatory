/**
 * Report model shared by every export format. Built only from public APIs:
 * deriveMetrics (query), runDiagnostics (diagnostics), deriveTopology /
 * layoutTopology / buildScene (topology) and the timeline LOD model. Pure and
 * deterministic for a given (events, range, generatedAt).
 */
import { runDiagnostics, type DiagnosticsConfigOverrides, type Finding } from "../diagnostics";
import { diagnosticsAt } from "../diagnostics/indexed";
import type { ObservatoryEvent } from "../protocol/events";
import { classifyEvent, type EventClass } from "../query/classify";
import {
    deriveGpuMemory,
    deriveNodeGpuMemory,
    type CombinedGpuPool,
    type GpuDeviceClass,
    type GpuReportProjection,
    type GpuWeightsEvidence,
} from "../query/gpuMemory";
import { gpuReportProjectionAt } from "../query/gpuMemoryIndex";
import { createHistoryBookmarkQuery, type HistoryBookmarkIndex, type HistoryBookmarkStats } from "../query/historyBookmark";
import { registerIndexStatsGetter } from "../query/indexStatsRegistry";
import { cloneMetrics, deriveMetrics, type Metrics } from "../query/metrics";
import { metricsAt } from "../query/metricsIndex";
import {
    deriveSharedPrefixSummary,
    SHARED_PREFIX_TELEMETRY_WINDOW,
    type CplmTelemetryEntry,
    type SharedPrefixStreamSummary,
    type SharedPrefixSummary,
} from "../query/sharedPrefix";
import { isOrdered, markOrdered } from "../replay/lookup";
import { bucketize, getEventIndex, TRACKS } from "../renderer/timelineModel";
import { buildScene, deriveTopology, isTopologyEvent, layoutTopology, topologyAt, type TopologyScene } from "../topology";
import { describeRange, filterEvents, isFullRange, type ExportRange } from "./filter";

export const EXPORT_FORMAT = "sonder.observatory.export/1";

const MAX_TIMELINE_COLUMNS = 2048;
const MAX_GPU_NODES = 64;
const MAX_GPU_DEVICES_PER_NODE = 64;
const MAX_GPU_BACKENDS = 64;
const MAX_GPU_WARNING_CODES = 32;
const MAX_SHARED_PREFIX_STREAMS = 64;

export interface EvidenceRef {
    eventId: string;
    eventType: string;
    /** Seconds relative to the first exported event; null if the id is not in the export. */
    relS: number | null;
    cls: EventClass | null;
}

export interface ReportFinding extends Finding {
    evidence: EvidenceRef[];
    startRelS: number;
    endRelS: number;
}

export interface TimelineSnapshot {
    tracks: readonly EventClass[];
    width: number;
    durationS: number;
    /** counts[track][column] */
    counts: number[][];
    maxPerTrack: number[];
    total: number;
}

/** Bounded per-device discrete / integrated-UMA GPU summary for exports. */
export interface ReportGpuDeviceSummary {
    deviceId: string;
    name: string;
    vendor: string | null;
    gpuClass: GpuDeviceClass;
    isIntegratedUma: boolean | null;
    dedicatedTotalBytes: number | null;
    sharedTotalBytes: number | null;
    effectiveTotalBytes: number | null;
    effectiveUsedBytes: number | null;
    effectiveFreeBytes: number | null;
    peakUsedBytes: number | null;
    usedFraction: number | null;
    carryingModelWeights: boolean;
    weightsEvidence: GpuWeightsEvidence;
    sampleCount: number;
}

export interface ReportGpuNodeSummary {
    nodeId: string;
    producer: string;
    instanceId: string | null;
    synthetic: boolean;
    devices: ReportGpuDeviceSummary[];
    combinedPool: CombinedGpuPool | null;
}

export interface ReportGpuBackendSummary {
    backend: string | null;
    producer: string;
    nodeId: string;
    instanceId: string | null;
    dedicatedBytes: number | null;
    sharedBytes: number | null;
    spillLimitBytes: number | null;
    spilled: boolean | null;
    fittedCtx: number | null;
    sampleCount: number;
    warningCount: number;
    warningCodes: string[];
}

export interface ReportGpuSummary {
    nodes: ReportGpuNodeSummary[];
    backends: ReportGpuBackendSummary[];
}

/** Bounded, producer-scoped shared-prefix KV coalescing & CPLM summary (no raw events or token text). */
export interface ReportSharedPrefixSummary {
    scope: string | null;
    streams: SharedPrefixStreamSummary[];
    recent: CplmTelemetryEntry[];
}

export interface ReportInput {
    /** Session events in replay order (e.g. SessionStore.events). */
    events: readonly ObservatoryEvent[];
    range?: ExportRange;
    /** Stamp written into the export; pass a fixed Date for reproducible output. */
    generatedAt?: Date;
    title?: string;
    diagnostics?: DiagnosticsConfigOverrides;
    /** Timeline snapshot resolution (columns). Default 96. */
    timelineColumns?: number;
    /** Optional producer stream key to scope the `sharedPrefix` report section. */
    sharedPrefixStream?: string;
}

export interface Report {
    format: typeof EXPORT_FORMAT;
    title: string;
    generatedAt: string;
    source: {
        sessionIds: string[];
        producers: string[];
        synthetic: boolean;
        totalEvents: number;
        exportedEvents: number;
        range: string;
        firstWallTime: string | null;
        lastWallTime: string | null;
        originMonoNs: number;
        durationS: number;
    };
    metrics: Metrics;
    findings: ReportFinding[];
    topology: TopologyScene;
    timeline: TimelineSnapshot;
    /** Present when exported events include GPU/UMA device or backend GPU telemetry (Wave 2+). */
    gpu?: ReportGpuSummary;
    /** Present when exported events include shared-prefix KV coalescing or CPLM telemetry. */
    sharedPrefix?: ReportSharedPrefixSummary;
    /** The events the report covers (the exported range), replay order. */
    events: readonly ObservatoryEvent[];
}

function unique<T>(values: Iterable<T>): T[] {
    return [...new Set(values)];
}

function safeIsoDate(d: Date | undefined): string {
    const candidate = d instanceof Date && Number.isFinite(d.getTime()) ? d : new Date();
    return candidate.toISOString();
}

function clampTimelineColumns(columns: number | undefined): number {
    if (typeof columns !== "number" || !Number.isFinite(columns)) {
        return 96;
    }
    return Math.max(1, Math.min(Math.floor(columns), MAX_TIMELINE_COLUMNS));
}

function mapGpuSummary(projection: GpuReportProjection): ReportGpuSummary | undefined {
    if (projection.nodes.length === 0 && projection.backends.length === 0) {
        return undefined;
    }
    const nodes: ReportGpuNodeSummary[] = projection.nodes.slice(0, MAX_GPU_NODES).map((node) => ({
        nodeId: node.nodeId,
        producer: node.producer,
        instanceId: node.instanceId,
        synthetic: node.synthetic,
        devices: node.devices.slice(0, MAX_GPU_DEVICES_PER_NODE).map((dev) => ({
            deviceId: dev.deviceId,
            name: dev.name,
            vendor: dev.vendor,
            gpuClass: dev.gpuClass,
            isIntegratedUma: dev.isIntegratedUma,
            dedicatedTotalBytes: dev.latest?.dedicatedTotalBytes ?? null,
            sharedTotalBytes: dev.latest?.sharedTotalBytes ?? null,
            effectiveTotalBytes: dev.latest?.effectiveTotalBytes ?? null,
            effectiveUsedBytes: dev.latest?.effectiveUsedBytes ?? null,
            effectiveFreeBytes: dev.latest?.effectiveFreeBytes ?? null,
            peakUsedBytes: dev.peakUsedBytes,
            usedFraction: dev.latest?.usedFraction ?? null,
            carryingModelWeights: dev.carryingModelWeights,
            weightsEvidence: dev.weightsEvidence,
            sampleCount: dev.sampleCount,
        })),
        combinedPool: node.combinedPool,
    }));
    const backends: ReportGpuBackendSummary[] = projection.backends.slice(0, MAX_GPU_BACKENDS).map((b) => ({
        backend: b.backend,
        producer: b.producer,
        nodeId: b.nodeId,
        instanceId: b.instanceId,
        dedicatedBytes: b.latest?.dedicatedBytes ?? null,
        sharedBytes: b.latest?.sharedBytes ?? null,
        spillLimitBytes: b.latest?.spillLimitBytes ?? null,
        spilled: b.latest?.spilled ?? null,
        fittedCtx: b.fittedCtx,
        sampleCount: b.sampleCount,
        warningCount: b.warnings.reduce((sum, w) => sum + w.count, 0),
        warningCodes: b.warnings.slice(0, MAX_GPU_WARNING_CODES).map((w) => w.code),
    }));
    return { nodes, backends };
}

function projectSharedPrefix(
    summary: SharedPrefixSummary,
    scope: string | undefined,
): ReportSharedPrefixSummary | undefined {
    const filteredStreams = (
        scope === undefined ? summary.streams : summary.streams.filter((s) => s.streamKey === scope)
    ).filter((s) => s.summary !== null || s.latestToken !== null || s.latestExtended !== null);
    const filteredRecent =
        scope === undefined ? summary.recent : summary.recent.filter((r) => r.streamKey === scope);
    if (filteredStreams.length === 0 && filteredRecent.length === 0) {
        return undefined;
    }
    const streams: SharedPrefixStreamSummary[] = filteredStreams
        .slice(0, MAX_SHARED_PREFIX_STREAMS)
        .map((s) => ({
            streamKey: s.streamKey,
            summary: s.summary !== null ? { ...s.summary } : null,
            latestToken: s.latestToken !== null ? { ...s.latestToken } : null,
            latestExtended: s.latestExtended !== null ? { ...s.latestExtended } : null,
        }));
    const recent: CplmTelemetryEntry[] = filteredRecent
        .slice(-SHARED_PREFIX_TELEMETRY_WINDOW)
        .map((r) => ({
            eventId: r.eventId,
            streamKey: r.streamKey,
            token: r.token !== null ? { ...r.token } : null,
            extended: r.extended !== null ? { ...r.extended } : null,
        }));
    return {
        scope: scope ?? null,
        streams,
        recent,
    };
}

function buildGpuSummary(events: readonly ObservatoryEvent[]): ReportGpuSummary | undefined {
    const multiGpu = deriveNodeGpuMemory(events);
    const backendGpu = deriveGpuMemory(events);
    return mapGpuSummary({
        nodes: multiGpu.nodes.map((node) => ({
            key: node.key,
            nodeId: node.nodeId,
            producer: node.producer,
            instanceId: node.instanceId,
            synthetic: node.synthetic,
            devices: node.devices.map((dev) => ({
                deviceId: dev.deviceId,
                name: dev.name,
                vendor: dev.vendor,
                gpuClass: dev.gpuClass,
                isIntegratedUma: dev.isIntegratedUma,
                latest: dev.latest,
                peakUsedBytes: dev.peakUsedBytes,
                carryingModelWeights: dev.carryingModelWeights,
                weightsEvidence: dev.weightsEvidence,
                sampleCount: dev.samples.length,
            })),
            combinedPool: node.combinedPool,
        })),
        backends: backendGpu.backends.map((b) => ({
            backend: b.backend,
            producer: b.producer,
            nodeId: b.nodeId,
            instanceId: b.instanceId,
            latest: b.latest,
            fittedCtx: b.fittedCtx,
            sampleCount: b.samples.length,
            warnings: b.warnings.map(({ code, count }) => ({ code, count })),
        })),
    });
}

export function buildReport(input: ReportInput): Report {
    const range = input.range ?? {};
    const events = filterEvents(input.events, range);
    const rawOrigin = events[0]?.mono_ns;
    const originNs = typeof rawOrigin === "number" && Number.isFinite(rawOrigin) ? rawOrigin : 0;
    const relS = (ns: number): number => (Number.isFinite(ns) ? Math.round((ns - originNs) / 1e6) / 1e3 : 0);
    const byId = new Map<string, ObservatoryEvent>();
    for (const e of events) {
        if (!byId.has(e.event_id)) {
            byId.set(e.event_id, e);
        }
    }
    const findings: ReportFinding[] = runDiagnostics(events, { config: input.diagnostics }).map((f) => ({
        ...f,
        startRelS: relS(f.startNs),
        endRelS: relS(f.endNs),
        evidence: f.evidenceEventIds.map((id) => {
            const e = byId.get(id);
            return { eventId: id, eventType: e?.event_type ?? "unknown", relS: e ? relS(e.mono_ns) : null, cls: e ? classifyEvent(e) : null };
        }),
    }));
    const graph = deriveTopology(events);
    const topology = buildScene(graph, layoutTopology(graph));
    const index = getEventIndex(events);
    const b = bucketize(index, clampTimelineColumns(input.timelineColumns));
    const counts = TRACKS.map((_, t) => Array.from(b.counts.subarray(t * b.width, (t + 1) * b.width)));
    const last = events[events.length - 1];
    const gpu = buildGpuSummary(events);
    const sharedPrefix = projectSharedPrefix(
        deriveSharedPrefixSummary(events, events.length, input.sharedPrefixStream),
        input.sharedPrefixStream,
    );
    const inputOrigin = input.events[0]?.mono_ns;
    return {
        format: EXPORT_FORMAT,
        title: input.title ?? "Sonder Observatory session report",
        generatedAt: safeIsoDate(input.generatedAt),
        source: {
            sessionIds: unique(events.map((e) => e.session_id)),
            producers: unique(events.map((e) => `${e.producer.name} ${e.producer.version}`)),
            synthetic: events.some((e) => e.producer.synthetic === true),
            totalEvents: input.events.length,
            exportedEvents: events.length,
            range: describeRange(range, typeof inputOrigin === "number" && Number.isFinite(inputOrigin) ? inputOrigin : 0),
            firstWallTime: events[0]?.wall_time ?? null,
            lastWallTime: last?.wall_time ?? null,
            originMonoNs: originNs,
            durationS: last ? Math.max(0, relS(last.mono_ns)) : 0,
        },
        metrics: deriveMetrics(events),
        findings,
        topology,
        timeline: {
            tracks: TRACKS,
            width: b.width,
            durationS: Math.max(0, relS(originNs + index.durationNs)),
            counts,
            maxPerTrack: Array.from(b.maxPerTrack),
            total: b.total,
        },
        ...(gpu ? { gpu } : {}),
        ...(sharedPrefix ? { sharedPrefix } : {}),
        events,
    };
}

const TRACK_INDEX = new Map<EventClass, number>(TRACKS.map((name, i) => [name, i]));

function firstTrue(values: readonly number[], predicate: (value: number) => boolean): number {
    let lo = 0;
    let hi = values.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (predicate(values[mid]!)) {
            hi = mid;
        } else {
            lo = mid + 1;
        }
    }
    return lo;
}

class ReportIndex implements HistoryBookmarkIndex<void, ReportIndex> {
    readonly byId = new Map<string, ObservatoryEvent>();
    readonly sessions = new Set<string>();
    readonly producers = new Set<string>();
    synthetic = false;
    first: ObservatoryEvent | undefined = undefined;
    last: ObservatoryEvent | undefined = undefined;
    readonly trackTimes: number[][] = TRACKS.map(() => []);
    validTimes = true;
    private topologyScene: TopologyScene | null = null;

    apply(event: ObservatoryEvent): void {
        this.first ??= event;
        const relativeTime = event.mono_ns - this.first.mono_ns;
        if (!Number.isFinite(relativeTime) || (this.last !== undefined && event.mono_ns < this.last.mono_ns)) {
            this.validTimes = false;
        }
        this.last = event;
        if (isTopologyEvent(event.event_type)) {
            this.topologyScene = null;
        }
        if (!this.byId.has(event.event_id)) {
            this.byId.set(event.event_id, event);
        }
        this.sessions.add(event.session_id);
        this.producers.add(`${event.producer.name} ${event.producer.version}`);
        this.synthetic ||= event.producer.synthetic === true;
        const track = TRACK_INDEX.get(classifyEvent(event)) ?? TRACKS.length - 1;
        this.trackTimes[track]!.push(relativeTime);
    }

    report(): ReportIndex {
        return this;
    }

    scene(sourceEvents: readonly ObservatoryEvent[], limit: number): TopologyScene {
        if (this.topologyScene === null) {
            const graph = topologyAt(sourceEvents, limit);
            this.topologyScene = buildScene(graph, layoutTopology(graph));
        }
        // Scene items contain scalar fields; return fresh arrays and items so caller edits cannot mutate cache.
        const scene = this.topologyScene;
        return {
            ...scene,
            nodes: scene.nodes.map((node) => ({ ...node })),
            edges: scene.edges.map((edge) => ({ ...edge })),
            columns: scene.columns.map((column) => ({ ...column })),
            legend: scene.legend.map((entry) => ({ ...entry })),
            unplacedNodeIds: scene.unplacedNodeIds.slice(),
        };
    }

    timeline(columns: number | undefined, relS: (ns: number) => number, originNs: number): TimelineSnapshot {
        const width = clampTimelineColumns(columns);
        const durationNs = this.last && this.first ? this.last.mono_ns - this.first.mono_ns : 0;
        const scale = width / Math.max(durationNs, 1);
        const counts: number[][] = [];
        const maxPerTrack: number[] = [];
        let total = 0;
        for (const times of this.trackTimes) {
            const row = new Array<number>(width);
            const start = firstTrue(times, (time) => time >= 0);
            const end = firstTrue(times, (time) => time > durationNs);
            let previous = start;
            let maximum = 0;
            for (let column = 0; column < width; column += 1) {
                // Reproduce bucketize's multiply-before-floor expression to match IEEE-754 rounding ties.
                const next =
                    column + 1 === width
                        ? end
                        : Math.min(end, firstTrue(times, (time) => Math.floor(time * scale) >= column + 1));
                const value = next - previous;
                row[column] = value;
                maximum = Math.max(maximum, value);
                previous = next;
            }
            counts.push(row);
            maxPerTrack.push(maximum);
            total += end - start;
        }
        return {
            tracks: TRACKS,
            width,
            durationS: Math.max(0, relS(originNs + durationNs)),
            counts,
            maxPerTrack,
            total,
        };
    }
}

const reportIndexQuery = createHistoryBookmarkQuery<void, ReportIndex, ReportIndex>(() => new ReportIndex());

function clipCount(length: number, count: number | undefined): number {
    if (count === undefined) {
        return length;
    }
    if (Number.isNaN(count)) {
        return 0;
    }
    return Math.max(0, Math.min(length, Math.floor(count)));
}

/**
 * Equal to `buildReport({ ...input, events: input.events.slice(0, count) })`.
 * Uses store-bookmark incremental folds for metadata, evidence, timeline buckets,
 * topology scene caching, diagnostics, metrics, and bounded GPU summaries on
 * ordered full-range `SessionStore` snapshots.
 */
export function buildReportAt(input: ReportInput, count?: number): Report {
    return buildReportPublication(input, count, true);
}

/** Internal synchronous render path. Only strings may escape this report. */
export function buildReportForRender(input: ReportInput, count?: number): Report {
    return buildReportPublication(input, count, false);
}

function buildReportPublication(input: ReportInput, count: number | undefined, detachMetrics: boolean): Report {
    const limit = clipCount(input.events.length, count);
    const full = limit === input.events.length;
    const events = full ? input.events : input.events.slice(0, limit);
    if (!isOrdered(input.events) || !isFullRange(input.range)) {
        return buildReport({ ...input, events });
    }
    const index = reportIndexQuery.read(input.events, limit, undefined);
    if (!index.validTimes) {
        return buildReport({ ...input, events });
    }
    if (!full) {
        markOrdered(events);
    }
    const rawOrigin = index.first?.mono_ns;
    const originNs = typeof rawOrigin === "number" && Number.isFinite(rawOrigin) ? rawOrigin : 0;
    const relS = (ns: number): number => (Number.isFinite(ns) ? Math.round((ns - originNs) / 1e6) / 1e3 : 0);
    const findings: ReportFinding[] = diagnosticsAt(input.events, limit, { config: input.diagnostics }).map((f) => ({
        ...f,
        startRelS: relS(f.startNs),
        endRelS: relS(f.endNs),
        evidence: f.evidenceEventIds.map((id) => {
            const e = index.byId.get(id);
            return { eventId: id, eventType: e?.event_type ?? "unknown", relS: e ? relS(e.mono_ns) : null, cls: e ? classifyEvent(e) : null };
        }),
    }));
    const topology = index.scene(input.events, limit);
    const timeline = index.timeline(input.timelineColumns, relS, originNs);
    const gpu = mapGpuSummary(gpuReportProjectionAt(input.events, limit));
    const sharedPrefix = projectSharedPrefix(
        deriveSharedPrefixSummary(input.events, limit, input.sharedPrefixStream),
        input.sharedPrefixStream,
    );
    const publication = metricsAt(input.events, limit);
    const metrics = detachMetrics ? cloneMetrics(publication) : publication;
    return {
        format: EXPORT_FORMAT,
        title: input.title ?? "Sonder Observatory session report",
        generatedAt: safeIsoDate(input.generatedAt),
        source: {
            sessionIds: [...index.sessions],
            producers: [...index.producers],
            synthetic: index.synthetic,
            totalEvents: limit,
            exportedEvents: limit,
            range: describeRange(input.range ?? {}, originNs),
            firstWallTime: index.first?.wall_time ?? null,
            lastWallTime: index.last?.wall_time ?? null,
            originMonoNs: originNs,
            durationS: index.last ? Math.max(0, relS(index.last.mono_ns)) : 0,
        },
        metrics,
        findings,
        topology,
        timeline,
        ...(gpu ? { gpu } : {}),
        ...(sharedPrefix ? { sharedPrefix } : {}),
        events,
    };
}

/** Read-only snapshot of the incremental report bookmark index counters. */
export function reportIndexStats(): Readonly<HistoryBookmarkStats> {
    return { ...reportIndexQuery.stats };
}

registerIndexStatsGetter("report", reportIndexStats);
