/**
 * Strict pure-JSON boundary validator and deep-frozen immutable snapshotter
 * for export inputs (Wave-24 Daybreak OBS-F01).
 *
 * Eliminates getter/mutation TOCTOU between sensitivity scanning and
 * serialization: `exportSession()` and `exportWithConfirmation()` read caller
 * objects exactly once via `Object.getOwnPropertyDescriptor`, reject accessors
 * and non-JSON mutable builtins, preserve own `"__proto__"` keys safely via
 * `Object.defineProperty`, and scan + serialize solely from the frozen copy.
 */
import { MAX_ATTRIBUTE_DEPTH, type ObservatoryEvent } from "../protocol/events";
import { isOrdered, markOrdered } from "../replay/lookup";
import { buildReportAt, type Report, type ReportInput } from "./report";

const MAX_EXPORT_SNAPSHOT_DEPTH = Math.max(MAX_ATTRIBUTE_DEPTH, 16) + 16;

export class InvalidExportInputError extends TypeError {
    constructor(message: string) {
        super(message);
        this.name = "InvalidExportInputError";
    }
}

function isPlainObject(value: object): value is Record<string, unknown> {
    const proto = Object.getPrototypeOf(value) as object | null;
    return proto === Object.prototype || proto === null;
}

function readOwnEnumerableDataEntries(value: object, path: string, skipArrayLength: boolean): [string, unknown][] {
    if (Object.getOwnPropertySymbols(value).length > 0) {
        throw new InvalidExportInputError(`Export input contains a symbol property at ${path}`);
    }
    const names = Object.getOwnPropertyNames(value);
    const entries: [string, unknown][] = [];
    for (let i = 0; i < names.length; i += 1) {
        const key = names[i]!;
        if (skipArrayLength && key === "length") {
            continue;
        }
        const desc = Object.getOwnPropertyDescriptor(value, key);
        if (desc === undefined) {
            continue;
        }
        if (desc.get !== undefined || desc.set !== undefined) {
            throw new InvalidExportInputError(`Export input contains an accessor property at ${path}.${key}`);
        }
        if (desc.enumerable) {
            entries.push([key, desc.value]);
        }
    }
    return entries;
}

function isArrayIndexKey(key: string, length: number): boolean {
    const n = Number(key);
    return Number.isInteger(n) && n >= 0 && n < length && String(n) === key;
}

function snapshotJsonValue(value: unknown, depth: number, ancestors: WeakSet<object>, path: string): unknown {
    if (value === null || value === undefined || typeof value === "boolean" || typeof value === "string") {
        return value;
    }
    if (typeof value === "number") {
        if (!Number.isFinite(value)) {
            throw new InvalidExportInputError(`Export input contains a non-finite number at ${path}`);
        }
        return value;
    }
    if (typeof value !== "object") {
        throw new InvalidExportInputError(`Export input contains non-JSON value (${typeof value}) at ${path}`);
    }
    if (ancestors.has(value)) {
        throw new InvalidExportInputError(`Export input contains a circular reference at ${path}`);
    }
    if (depth > MAX_EXPORT_SNAPSHOT_DEPTH) {
        throw new InvalidExportInputError(`Export input exceeds maximum nesting depth (${MAX_EXPORT_SNAPSHOT_DEPTH}) at ${path}`);
    }

    if (Array.isArray(value)) {
        const len = value.length;
        const ownEntries = readOwnEnumerableDataEntries(value, path, true);
        const copy = new Array<unknown>(len);
        ancestors.add(value);
        try {
            for (let i = 0; i < ownEntries.length; i += 1) {
                const [key, item] = ownEntries[i]!;
                if (!isArrayIndexKey(key, len)) {
                    throw new InvalidExportInputError(`Export input array contains unexpected property "${key}" at ${path}`);
                }
                const index = Number(key);
                copy[index] = snapshotJsonValue(item, depth + 1, ancestors, `${path}[${index}]`);
            }
            return Object.freeze(copy);
        } finally {
            ancestors.delete(value);
        }
    }

    if (!isPlainObject(value)) {
        const ctor = value.constructor?.name ?? "non-plain object";
        throw new InvalidExportInputError(`Export input contains unsupported non-JSON object (${ctor}) at ${path}`);
    }

    const entries = readOwnEnumerableDataEntries(value, path, false);
    const proto = Object.getPrototypeOf(value) as object | null;
    const copy: Record<string, unknown> = proto === null ? (Object.create(null) as Record<string, unknown>) : {};
    ancestors.add(value);
    try {
        for (let i = 0; i < entries.length; i += 1) {
            const [key, propValue] = entries[i]!;
            const cloned = snapshotJsonValue(propValue, depth + 1, ancestors, `${path}.${key}`);
            Object.defineProperty(copy, key, {
                value: cloned,
                enumerable: true,
                configurable: true,
                writable: true,
            });
        }
        return Object.freeze(copy);
    } finally {
        ancestors.delete(value);
    }
}

/**
 * Validates and deep-clones an array of events into a deeply frozen plain-JSON
 * snapshot, rejecting accessors, non-plain builtins, non-finite numbers,
 * functions/symbols/bigints, cycles, and excessive nesting depth.
 */
export function snapshotExportableSession(events: readonly ObservatoryEvent[]): readonly ObservatoryEvent[] {
    if (!Array.isArray(events)) {
        throw new InvalidExportInputError("Export input events must be an array");
    }
    const len = events.length;
    const ownEntries = readOwnEnumerableDataEntries(events, "events", true);
    const seenIndices = new Uint8Array(len);
    const out = new Array<ObservatoryEvent>(len);
    const ancestors = new WeakSet<object>();
    for (let i = 0; i < ownEntries.length; i += 1) {
        const [key, raw] = ownEntries[i]!;
        if (!isArrayIndexKey(key, len)) {
            throw new InvalidExportInputError(`Export input events array contains unexpected property "${key}"`);
        }
        const index = Number(key);
        seenIndices[index] = 1;
        if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
            throw new InvalidExportInputError(`Export input event at events[${index}] must be a plain object`);
        }
        out[index] = snapshotJsonValue(raw, 0, ancestors, `events[${index}]`) as ObservatoryEvent;
    }
    for (let i = 0; i < len; i += 1) {
        if (seenIndices[i] !== 1) {
            throw new InvalidExportInputError(`Export input events array contains a hole at events[${i}]`);
        }
    }
    return Object.freeze(out);
}

/**
 * Produces a single-read, validated, deep-frozen `ReportInput` snapshot for
 * `exportSession()` / `exportWithConfirmation()`.
 * `generatedAt` retains the existing finite-Date normalization rule.
 */
export function snapshotAndValidateExportInput(input: ReportInput): ReportInput {
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
        throw new InvalidExportInputError("Export input must be an object");
    }
    const inputMap = new Map<string, unknown>(readOwnEnumerableDataEntries(input, "input", false));
    const rawEvents = inputMap.get("events");
    const events = snapshotExportableSession(rawEvents as readonly ObservatoryEvent[]);

    const rawRange = inputMap.get("range");
    const range =
        rawRange === undefined
            ? undefined
            : (snapshotJsonValue(rawRange, 0, new WeakSet<object>(), "input.range") as ReportInput["range"]);

    const rawAt = inputMap.get("generatedAt");
    const generatedAt = rawAt instanceof Date && Number.isFinite(rawAt.getTime()) ? new Date(rawAt.getTime()) : new Date();

    const rawTitle = inputMap.get("title");
    if (rawTitle !== undefined && typeof rawTitle !== "string") {
        throw new InvalidExportInputError("Export input title must be a string");
    }

    const rawDiagnostics = inputMap.get("diagnostics");
    const diagnostics =
        rawDiagnostics === undefined
            ? undefined
            : (snapshotJsonValue(rawDiagnostics, 0, new WeakSet<object>(), "input.diagnostics") as ReportInput["diagnostics"]);

    const rawTimelineColumns = inputMap.get("timelineColumns");
    if (rawTimelineColumns !== undefined && (typeof rawTimelineColumns !== "number" || !Number.isFinite(rawTimelineColumns))) {
        throw new InvalidExportInputError("Export input timelineColumns must be a finite number");
    }

    const rawSharedPrefixStream = inputMap.get("sharedPrefixStream");
    if (rawSharedPrefixStream !== undefined && typeof rawSharedPrefixStream !== "string") {
        throw new InvalidExportInputError("Export input sharedPrefixStream must be a string");
    }

    const out: ReportInput = {
        events,
        ...(range !== undefined ? { range } : {}),
        generatedAt,
        ...(rawTitle !== undefined ? { title: rawTitle } : {}),
        ...(diagnostics !== undefined ? { diagnostics } : {}),
        ...(rawTimelineColumns !== undefined ? { timelineColumns: rawTimelineColumns } : {}),
        ...(rawSharedPrefixStream !== undefined ? { sharedPrefixStream: rawSharedPrefixStream } : {}),
    };
    return Object.freeze(out);
}

/**
 * Produces a validated, detached export `Report` scoped to the first `cursorCount`
 * events via `buildReportAt` (bookmark folds with `detachMetrics = true`).
 * Preserves ordering metadata on the frozen snapshot so the bookmark index path
 * engages instead of falling back to unindexed `buildReport`.
 */
export function buildExportReportAt(input: ReportInput, cursorCount?: number): Report {
    const ordered = isOrdered(input.events);
    const snapshot = snapshotAndValidateExportInput(input);
    if (ordered) {
        markOrdered(snapshot.events);
    }
    return buildReportAt(snapshot, cursorCount);
}
