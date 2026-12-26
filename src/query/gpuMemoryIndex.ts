/**
 * Sparse GPU-event indexes, following the session store's history
 * (sparseEventIndex.ts). After a retention drop the dropped reports leave the
 * index, so no evicted sample or warning survives in live state.
 */
import type { ObservatoryEvent } from "../protocol/events";
import {
    createGpuReportFold,
    deriveGpuMemory,
    deriveNodeGpuMemory,
    isGpuBackendIndexEvent,
    isNodeGpuDeviceEvent,
    type GpuMetrics,
    type GpuReportProjection,
    type MultiGpuMetrics,
} from "./gpuMemory";
import { createHistoryBookmarkQuery, type HistoryBookmarkStats } from "./historyBookmark";
import { registerIndexStatsGetter } from "./indexStatsRegistry";
import { sparseEventQuery } from "./sparseEventIndex";

const backendQuery = sparseEventQuery<GpuMetrics>(isGpuBackendIndexEvent, deriveGpuMemory, { backends: [] });
const nodeQuery = sparseEventQuery<MultiGpuMetrics>(isNodeGpuDeviceEvent, deriveNodeGpuMemory, { nodes: [] });
const reportProjectionQuery = createHistoryBookmarkQuery<
    void,
    GpuReportProjection,
    ReturnType<typeof createGpuReportFold>
>(createGpuReportFold);

/** Equal to deriveGpuMemory(events.slice(0, count)); events must be in replay order. */
export function gpuMemoryAt(events: readonly ObservatoryEvent[], count = events.length): GpuMetrics {
    return backendQuery(events, count);
}

/** Equal to deriveNodeGpuMemory(events.slice(0, count)); events must be in replay order. */
export function nodeGpuMemoryAt(events: readonly ObservatoryEvent[], count = events.length): MultiGpuMetrics {
    return nodeQuery(events, count);
}

/** Bounded incremental GPU projection for report generation; events must be in replay order. */
export function gpuReportProjectionAt(events: readonly ObservatoryEvent[], count = events.length): GpuReportProjection {
    return reportProjectionQuery.read(events, count, undefined);
}

/** Read-only snapshot of the report GPU projection bookmark index counters. */
export function gpuReportProjectionStats(): Readonly<HistoryBookmarkStats> {
    return { ...reportProjectionQuery.stats };
}

registerIndexStatsGetter("gpuReport", gpuReportProjectionStats);
