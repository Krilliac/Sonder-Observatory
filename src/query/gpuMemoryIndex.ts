/**
 * Sparse GPU-event indexes, following the session store's history
 * (sparseEventIndex.ts). After a retention drop the dropped reports leave the
 * index, so no evicted sample or warning survives in live state.
 */
import type { ObservatoryEvent } from "../protocol/events";
import {
    deriveGpuMemory,
    deriveNodeGpuMemory,
    isGpuBackendIndexEvent,
    isNodeGpuDeviceEvent,
    type GpuMetrics,
    type MultiGpuMetrics,
} from "./gpuMemory";
import { sparseEventQuery } from "./sparseEventIndex";

const backendQuery = sparseEventQuery<GpuMetrics>(isGpuBackendIndexEvent, deriveGpuMemory, { backends: [] });
const nodeQuery = sparseEventQuery<MultiGpuMetrics>(isNodeGpuDeviceEvent, deriveNodeGpuMemory, { nodes: [] });

/** Equal to deriveGpuMemory(events.slice(0, count)); events must be in replay order. */
export function gpuMemoryAt(events: readonly ObservatoryEvent[], count = events.length): GpuMetrics {
    return backendQuery(events, count);
}

/** Equal to deriveNodeGpuMemory(events.slice(0, count)); events must be in replay order. */
export function nodeGpuMemoryAt(events: readonly ObservatoryEvent[], count = events.length): MultiGpuMetrics {
    return nodeQuery(events, count);
}
