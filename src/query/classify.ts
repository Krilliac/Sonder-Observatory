import type { ObservatoryEvent } from "../protocol/events";

/** Timeline track / colour class for an event. Unknown types stay visible as "other". */
export type EventClass =
    | "session"
    | "request"
    | "inference"
    | "agent"
    | "tool"
    | "resource"
    | "error"
    | "telemetry"
    | "other";

export const EVENT_CLASSES: readonly EventClass[] = [
    "session",
    "request",
    "inference",
    "agent",
    "tool",
    "resource",
    "error",
    "telemetry",
    "other",
];

/**
 * Failure event types: `*.failed`, `*.*_failed`, `*.error`. `scheduler.rejected` is not counted (its request
 * ends with a terminal `request.failed`) and `scheduler.stalled` is routine flow control, not a failure.
 */
export function isFailureEvent(event: ObservatoryEvent): boolean {
    const t = event.event_type;
    return t !== "scheduler.rejected" && (t.endsWith(".failed") || (t.includes(".") && t.endsWith("_failed")) || t.endsWith(".error"));
}

export function isErrorEvent(event: ObservatoryEvent): boolean {
    const t = event.event_type;
    return (
        isFailureEvent(event) ||
        t === "retry.scheduled" ||
        t === "recovery.action" ||
        t.startsWith("guard.")
    );
}

export function classifyEvent(event: ObservatoryEvent): EventClass {
    if (isErrorEvent(event)) {
        return "error";
    }
    const prefix = event.event_type.split(".")[0];
    switch (prefix) {
        case "session":
        case "engine":
            return "session";
        case "request":
            return "request";
        case "inference":
        case "model":
        case "backend":
        case "context":
            return "inference";
        case "agent":
        case "route":
        case "memory":
            return "agent";
        case "tool":
            return "tool";
        case "device":
        case "kv":
        case "scheduler":
            return "resource";
        case "telemetry":
        case "recording":
            return "telemetry";
        default:
            return "other";
    }
}

/**
 * Canonical text projection matched by both the Events table filter (#filter-text)
 * and Current-view export filters: event type, event id, request id, run id,
 * agent id, and producer name (contract section 8.6).
 */
export function eventSearchText(e: ObservatoryEvent): string {
    return `${e.event_type} ${e.event_id} ${e.request_id ?? ""} ${e.run_id ?? ""} ${e.agent_id ?? ""} ${e.producer.name}`.toLowerCase();
}
