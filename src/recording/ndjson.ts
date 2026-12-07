import type { ObservatoryEvent } from "../protocol/events";
import {
    boundRejectedLine,
    estimateEventBytes,
    estimateObjectBytes,
    estimateRejectedLineBytes,
} from "../protocol/size";
import { formatIssues, validateEvent } from "../protocol/validate";
import {
    describeRecordingTruncation,
    MAX_REJECTED_KEPT,
    type RecordingTruncation,
} from "./limits";

/** True for printable ASCII (0x21-0x7E), which String.prototype.trim never strips; anything else takes the full trim. */
function isPlainEdge(c: number): boolean {
    return c > 32 && c < 127;
}

export interface RejectedLine {
    /** 1-based line number in the source text. */
    line: number;
    reason: string;
    raw: string;
}

export interface ParseResult {
    events: ObservatoryEvent[];
    rejected: RejectedLine[];
    /** Total rejected lines encountered in this parse call, including those past `maxRejected`. */
    rejectedCount: number;
    /** Number of rejected lines counted in `rejectedCount` that were omitted from `rejected`. */
    rejectedOmitted: number;
    /** Non-event JSON records (only allowed on line 1, for example a recording manifest line). */
    records: { line: number; value: Record<string, unknown> }[];
    /** Estimated heap bytes added by retained entries (tracked when event/heap budgets are configured). */
    estimatedBytes?: number;
    /** Present when parsing stopped early to stay within the event or heap budget. */
    truncated?: RecordingTruncation;
}

export interface ParseOptions {
    /**
     * Return true for decoded objects that are container records rather than
     * events (for example the .sobs manifest on line 1). Container records past
     * line 1 are converted immediately into counted rejections.
     */
    isRecord?: (value: Record<string, unknown>) => boolean;
    /** Rejection reason used when a container record appears past line 1. */
    lateRecordReason?: string;
    /** Longest line parsed, in UTF-16 code units; longer lines are rejected unread. */
    maxLineChars?: number;
    /** Maximum events (and maximum invalid lines) processed before stopping cleanly. */
    maxEvents?: number;
    /** Maximum estimated JS heap bytes retained across the recording; stops cleanly when reached. */
    maxHeapBytes?: number;
    /** Maximum rejected diagnostic entries kept in `rejected`; further rejections are counted only. Default MAX_REJECTED_KEPT. */
    maxRejected?: number;
    /** Prior event count already retained (used when parsing across slices). */
    initialEvents?: number;
    /** Prior estimated heap bytes already retained (used when parsing across slices). */
    initialBytes?: number;
    /** Prior rejected-line count already accumulated (used when parsing across slices). */
    initialRejected?: number;
    /** 0-based line offset added to line numbers (used when parsing across slices). */
    lineOffset?: number;
    /** True when line 1's container record was already seen in an earlier slice. */
    hasRecord?: boolean;
}

/**
 * Parses newline-delimited JSON (NDJSON / JSONL). Blank lines are skipped.
 * Invalid lines never abort the parse: up to `maxRejected` diagnostics are
 * returned in `rejected` (with bounded raw previews) and all of them are
 * counted in `rejectedCount` (`rejectedOmitted` holds the unkept remainder).
 * Event-count and heap-byte budgets apply to invalid lines and records too so
 * hostile files without valid events still stop cleanly with `truncated`.
 */
export function parseNdjson(text: string, options: ParseOptions = {}): ParseResult {
    const result: ParseResult = {
        events: [],
        rejected: [],
        rejectedCount: 0,
        rejectedOmitted: 0,
        records: [],
    };
    const maxLine = options.maxLineChars ?? Number.POSITIVE_INFINITY;
    const maxEvents = options.maxEvents ?? Number.POSITIVE_INFINITY;
    const maxHeapBytes = options.maxHeapBytes ?? Number.POSITIVE_INFINITY;
    const rawMaxRejected = options.maxRejected ?? MAX_REJECTED_KEPT;
    const maxRejected = Number.isFinite(rawMaxRejected)
        ? Math.max(0, Math.floor(rawMaxRejected))
        : Number.POSITIVE_INFINITY;
    const trackBytes = Number.isFinite(maxEvents) || Number.isFinite(maxHeapBytes);
    const baseLine = options.lineOffset ?? 0;
    let loadedEvents = options.initialEvents ?? 0;
    let loadedBytes = options.initialBytes ?? 0;
    let totalRejected = options.initialRejected ?? 0;
    let sawRecord = options.hasRecord === true;
    let addedBytes = 0;

    const recordRejection = (buildEntry: () => RejectedLine): boolean => {
        if (totalRejected >= maxEvents) {
            result.truncated = describeRecordingTruncation("event-limit", maxEvents, loadedEvents, loadedBytes, true);
            return false;
        }
        if (totalRejected < maxRejected) {
            const entry = buildEntry();
            if (trackBytes) {
                const rejBytes = estimateRejectedLineBytes(entry);
                if (loadedBytes + rejBytes > maxHeapBytes) {
                    result.truncated = describeRecordingTruncation("heap-budget", maxHeapBytes, loadedEvents, loadedBytes);
                    return false;
                }
                loadedBytes += rejBytes;
                addedBytes += rejBytes;
            }
            result.rejected.push(entry);
        }
        totalRejected += 1;
        result.rejectedCount += 1;
        return true;
    };

    let pos = 0;
    let localLine = 0;
    while (pos < text.length) {
        localLine += 1;
        const line = baseLine + localLine;
        let end = text.indexOf("\n", pos);
        const nextPos = end === -1 ? text.length : end + 1;
        if (end === -1) {
            end = text.length;
        }
        if (end > pos && text.charCodeAt(end - 1) === 13) {
            end -= 1;
        }
        const rawLen = end - pos;
        if (rawLen > maxLine) {
            if (
                !recordRejection(() => ({
                    line,
                    reason: `line exceeds the ${maxLine}-character limit; not parsed`,
                    raw: "",
                }))
            ) {
                break;
            }
            pos = nextPos;
            continue;
        }
        if (rawLen === 0) {
            pos = nextPos;
            continue;
        }
        const rawSlice = text.slice(pos, end);
        const trimmed =
            isPlainEdge(text.charCodeAt(pos)) && isPlainEdge(text.charCodeAt(end - 1)) ? rawSlice : rawSlice.trim();
        pos = nextPos;
        if (trimmed === "") {
            continue;
        }
        if (totalRejected >= maxEvents) {
            result.truncated = describeRecordingTruncation("event-limit", maxEvents, loadedEvents, loadedBytes, true);
            break;
        }
        if (
            totalRejected >= maxRejected &&
            (trimmed.charCodeAt(0) !== 123 || trimmed.charCodeAt(trimmed.length - 1) !== 125)
        ) {
            // Every valid event or container record is a JSON object `{...}`. Once the
            // diagnostic preview cap is full, non-object lines need only be counted,
            // avoiding hundreds of thousands of thrown SyntaxError allocations.
            totalRejected += 1;
            result.rejectedCount += 1;
            continue;
        }
        let value: unknown;
        try {
            value = JSON.parse(trimmed);
        } catch (error) {
            if (
                !recordRejection(() =>
                    boundRejectedLine({
                        line,
                        reason: `invalid JSON: ${(error as Error).message}`,
                        raw: trimmed,
                    }),
                )
            ) {
                break;
            }
            continue;
        }
        if (
            options.isRecord &&
            typeof value === "object" &&
            value !== null &&
            !Array.isArray(value) &&
            options.isRecord(value as Record<string, unknown>)
        ) {
            const rec = value as Record<string, unknown>;
            if (line === 1 && !sawRecord && result.records.length === 0) {
                if (trackBytes) {
                    const recBytes = estimateObjectBytes(rec, trimmed.length * 2);
                    if (loadedBytes + recBytes > maxHeapBytes) {
                        result.truncated = describeRecordingTruncation("heap-budget", maxHeapBytes, loadedEvents, loadedBytes);
                        break;
                    }
                    loadedBytes += recBytes;
                    addedBytes += recBytes;
                }
                sawRecord = true;
                result.records.push({ line, value: rec });
                continue;
            }
            const lateReason = options.lateRecordReason ?? "manifest record is only allowed on line 1";
            if (!recordRejection(() => boundRejectedLine({ line, reason: lateReason, raw: trimmed }))) {
                break;
            }
            continue;
        }
        const validation = validateEvent(value);
        if (!validation.ok) {
            if (
                !recordRejection(() =>
                    boundRejectedLine({ line, reason: formatIssues(validation.issues), raw: trimmed }),
                )
            ) {
                break;
            }
            continue;
        }
        if (loadedEvents >= maxEvents) {
            result.truncated = describeRecordingTruncation("event-limit", maxEvents, loadedEvents, loadedBytes);
            break;
        }
        if (trackBytes) {
            const eventBytes = estimateEventBytes(validation.event, trimmed.length * 2);
            if (loadedBytes + eventBytes > maxHeapBytes) {
                result.truncated = describeRecordingTruncation("heap-budget", maxHeapBytes, loadedEvents, loadedBytes);
                break;
            }
            loadedBytes += eventBytes;
            addedBytes += eventBytes;
        }
        loadedEvents += 1;
        result.events.push(validation.event);
    }
    result.rejectedOmitted = Math.max(0, result.rejectedCount - result.rejected.length);
    if (trackBytes) {
        result.estimatedBytes = addedBytes;
    }
    return result;
}

export function toNdjson(values: readonly unknown[]): string {
    return values.map((v) => JSON.stringify(v)).join("\n") + (values.length > 0 ? "\n" : "");
}
