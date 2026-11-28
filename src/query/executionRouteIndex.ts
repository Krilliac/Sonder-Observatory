/** Sparse execution_route / ensemble / fanout index, following the session store's history (sparseEventIndex.ts). */
import type { ObservatoryEvent } from "../protocol/events";
import { deriveExecutionRoutes, isExecutionRouteEvent, type ExecutionRouteMetrics } from "./executionRoute";
import { sparseEventQuery } from "./sparseEventIndex";

const query = sparseEventQuery<ExecutionRouteMetrics>(isExecutionRouteEvent, deriveExecutionRoutes, deriveExecutionRoutes([]));

/** Equal to deriveExecutionRoutes(events.slice(0, count)); events must be in replay order. */
export function executionRouteAt(events: readonly ObservatoryEvent[], count = events.length): ExecutionRouteMetrics {
    return query(events, count);
}
