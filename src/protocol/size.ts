/**
 * Retained-memory helpers shared by live ingest, recording loaders and
 * SessionStore: fast JS heap byte estimation (without JSON.stringify) and
 * bounded previews for rejected raw payloads.
 */
import {
    KNOWN_EVENT_KEYS,
    KNOWN_PRODUCER_KEYS,
    KNOWN_SAMPLING_KEYS,
    type ObservatoryEvent,
} from "./events";
import type { RejectedLine } from "../recording/ndjson";

/** Most UTF-16 characters retained for a rejected raw line/frame preview. */
export const MAX_REJECTED_RAW_CHARS = 256;

const BASE_EVENT_OVERHEAD_BYTES = 256;
const CONTAINER_OVERHEAD_BYTES = 64;
const STRING_HEADER_BYTES = 40;
const MAX_ESTIMATE_DEPTH = 16;

function estimateStringBytes(value: string): number {
    return STRING_HEADER_BYTES + value.length * 2;
}

/**
 * Iterative fallback for objects nested past MAX_ESTIMATE_DEPTH so deep
 * structures (e.g. unvalidated events or manifests) are still measured in full
 * without risking call-stack overflow or infinite loops on cyclic graphs.
 */
function estimateDeepValueBytes(root: object): number {
    let total = 0;
    const stack: object[] = [root];
    const seen = new Set<object>();
    while (stack.length > 0) {
        const cur = stack.pop()!;
        if (seen.has(cur)) {
            total += 8;
            continue;
        }
        seen.add(cur);
        if (Array.isArray(cur)) {
            total += CONTAINER_OVERHEAD_BYTES + cur.length * 8;
            for (let i = 0; i < cur.length; i += 1) {
                const elem = cur[i];
                if (elem === null || elem === undefined) {
                    total += 4;
                } else {
                    const kind = typeof elem;
                    if (kind === "string") {
                        total += estimateStringBytes(elem as string);
                    } else if (kind === "number" || kind === "boolean") {
                        total += 8;
                    } else if (kind === "object") {
                        stack.push(elem as object);
                    } else {
                        total += 16;
                    }
                }
            }
            continue;
        }
        total += CONTAINER_OVERHEAD_BYTES;
        const obj = cur as Record<string, unknown>;
        const keys = Object.keys(obj);
        for (let i = 0; i < keys.length; i += 1) {
            const key = keys[i]!;
            total += STRING_HEADER_BYTES + key.length * 2;
            const val = obj[key];
            if (val === null || val === undefined) {
                total += 4;
            } else {
                const kind = typeof val;
                if (kind === "string") {
                    total += estimateStringBytes(val as string);
                } else if (kind === "number" || kind === "boolean") {
                    total += 8;
                } else if (kind === "object") {
                    stack.push(val as object);
                } else {
                    total += 16;
                }
            }
        }
    }
    return total;
}

function estimateValueBytes(value: unknown, depth: number): number {
    if (value === null || value === undefined) {
        return 4;
    }
    const kind = typeof value;
    if (kind === "string") {
        return estimateStringBytes(value as string);
    }
    if (kind === "number" || kind === "boolean") {
        return 8;
    }
    if (kind !== "object") {
        return 16;
    }
    if (depth > MAX_ESTIMATE_DEPTH) {
        return estimateDeepValueBytes(value as object);
    }
    if (Array.isArray(value)) {
        let total = CONTAINER_OVERHEAD_BYTES + value.length * 8;
        for (let i = 0; i < value.length; i += 1) {
            total += estimateValueBytes(value[i], depth + 1);
        }
        return total;
    }
    let total = CONTAINER_OVERHEAD_BYTES;
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj);
    for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i]!;
        total += STRING_HEADER_BYTES + key.length * 2 + estimateValueBytes(obj[key], depth + 1);
    }
    return total;
}

/**
 * Estimates retained JS heap bytes for one validated event without allocating
 * or serializing. Used to bound live buffers, live session retention and
 * recording loads independently of raw event count.
 *
 * `minBytes` is an optional defense-in-depth floor (e.g. derived from the raw
 * serialized line/frame length) so the estimate can never drop far below the
 * wire input size.
 */
export function estimateEventBytes(event: ObservatoryEvent, minBytes = 0): number {
    let total = BASE_EVENT_OVERHEAD_BYTES;
    total += event.schema.length * 2;
    total += event.event_id.length * 2;
    total += event.event_type.length * 2;
    total += event.wall_time.length * 2;
    total += event.session_id.length * 2;
    if (typeof event.run_id === "string") total += event.run_id.length * 2;
    if (typeof event.request_id === "string") total += event.request_id.length * 2;
    if (typeof event.agent_id === "string") total += event.agent_id.length * 2;
    if (typeof event.task_id === "string") total += event.task_id.length * 2;
    if (typeof event.model_instance_id === "string") total += event.model_instance_id.length * 2;
    if (typeof event.device_id === "string") total += event.device_id.length * 2;
    const p = event.producer;
    total += CONTAINER_OVERHEAD_BYTES + (p.name.length + p.version.length + p.node_id.length) * 2;
    if (typeof p.instance_id === "string") total += p.instance_id.length * 2;
    if (typeof p.role === "string") total += p.role.length * 2;
    if (typeof p.stream === "string") total += p.stream.length * 2;
    // The schema allows additional producer and sampling properties; they are
    // retained with the event, so they count toward the byte budget.
    const pKeys = Object.keys(p);
    for (let i = 0; i < pKeys.length; i += 1) {
        const key = pKeys[i]!;
        if (!KNOWN_PRODUCER_KEYS.has(key)) {
            total += STRING_HEADER_BYTES + key.length * 2 + estimateValueBytes(p[key], 0);
        }
    }
    const sampling = event.sampling;
    if (typeof sampling === "object" && sampling !== null) {
        if (typeof sampling.level === "string") total += sampling.level.length * 2;
        const sKeys = Object.keys(sampling);
        for (let i = 0; i < sKeys.length; i += 1) {
            const key = sKeys[i]!;
            if (!KNOWN_SAMPLING_KEYS.has(key)) {
                total += STRING_HEADER_BYTES + key.length * 2 + estimateValueBytes(sampling[key], 0);
            }
        }
    }
    total += estimateValueBytes(event.attributes, 0);
    // Include unknown additive top-level fields if present.
    const eKeys = Object.keys(event);
    for (let i = 0; i < eKeys.length; i += 1) {
        const key = eKeys[i]!;
        if (!KNOWN_EVENT_KEYS.has(key)) {
            total += STRING_HEADER_BYTES + key.length * 2 + estimateValueBytes(event[key], 0);
        }
    }
    return Number.isFinite(minBytes) && minBytes > total ? minBytes : total;
}

/** Truncates a rejected line's raw payload to a short bounded preview. */
export function boundRejectedLine(
    line: RejectedLine,
    maxRawChars: number = MAX_REJECTED_RAW_CHARS,
): RejectedLine {
    const cap = Math.max(0, Math.floor(maxRawChars));
    if (line.raw.length <= cap) {
        return line;
    }
    const preview = cap <= 1 ? line.raw.slice(0, cap) : `${line.raw.slice(0, cap - 1)}…`;
    return { line: line.line, reason: line.reason, raw: preview };
}

/** Estimates retained JS heap bytes for one kept RejectedLine diagnostic entry. */
export function estimateRejectedLineBytes(line: RejectedLine): number {
    return (
        CONTAINER_OVERHEAD_BYTES +
        8 +
        estimateStringBytes(line.reason) +
        estimateStringBytes(line.raw)
    );
}

/** Estimates retained JS heap bytes for an arbitrary decoded JSON record (e.g. manifest). */
export function estimateObjectBytes(value: Record<string, unknown>, minBytes = 0): number {
    const total = estimateValueBytes(value, 0);
    return Number.isFinite(minBytes) && minBytes > total ? minBytes : total;
}

/** Compact human-readable byte budget string (B, KiB, MiB, GiB). */
export function formatByteBudget(bytes: number): string {
    if (bytes >= 1024 ** 3) {
        return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
    }
    if (bytes >= 1024 ** 2) {
        return `${Math.round(bytes / 1024 ** 2)} MiB`;
    }
    if (bytes >= 1024) {
        return `${Math.round(bytes / 1024)} KiB`;
    }
    return `${bytes} B`;
}
