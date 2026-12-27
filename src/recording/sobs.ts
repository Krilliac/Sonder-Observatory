/**
 * Milestone 1 recording container (".sobs").
 *
 * Decision (2026-09-26, see docs/RECORDING_FORMAT.md and docs/DECISIONS.md): a `.sobs` file is
 * UTF-8 NDJSON. Line 1 is a manifest record whose `format` is
 * RECORDING_FORMAT; every following line is one unmodified protocol event.
 * A later ZIP-compatible container can be distinguished by its leading
 * "PK" bytes, so this debuggable form stays loadable.
 *
 * The manifest is Observatory-owned recorder metadata, not part of the
 * producer protocol. Fields that the producer protocol does not yet carry
 * (for example a redaction policy) are recorded as "unspecified" rather than
 * invented.
 */
import type { ObservatoryEvent } from "../protocol/events";
import { totalDroppedEvents } from "../query/attributes";
import { tupleKey } from "../query/identity";
import {
    MAX_RECORDING_EVENTS,
    MAX_RECORDING_HEAP_BYTES,
    MAX_RECORDING_LINE_CHARS,
    MAX_REJECTED_KEPT,
    type RecordingTruncation,
} from "./limits";
import { parseNdjson, toNdjson, type RejectedLine } from "./ndjson";

export const RECORDING_FORMAT = "sonder.observatory.recording/1";
export const RECORDING_EXTENSION = ".sobs";

export interface RecordingManifest {
    format: typeof RECORDING_FORMAT;
    created_at: string;
    recorder: { name: string; version: string };
    /** true when the recording contains a session.ended event for every session. */
    complete: boolean;
    event_count: number;
    schema_versions: string[];
    /**
     * One entry per producer name/version/node. `role` is producer.role
     * ("inference" | "runtime" | "fixture") or null when no event declares it;
     * recordings written before roles existed omit the key.
     */
    producers: { name: string; version: string; node_id: string; role: string | null; synthetic: boolean }[];
    session_ids: string[];
    run_ids: string[];
    sampling_levels: string[];
    /** Redaction/capture policy as declared by producers; "unspecified" if absent. */
    capture_policy: string;
    /** Latest cumulative producer-reported drop count per producer instance, summed. */
    dropped_events: number;
    time_origin: { wall_time: string; mono_ns: number } | null;
    synthetic: boolean;
}

export interface LoadedRecording {
    manifest: RecordingManifest | null;
    events: ObservatoryEvent[];
    rejected: RejectedLine[];
    /** Total rejected lines encountered, including those omitted after `maxRejected`. */
    rejectedTotal: number;
    /** Number of rejected lines counted in `rejectedTotal` that were not kept in `rejected`. */
    rejectedOmitted: number;
    /** Set when loading stopped early to stay within the recording event/heap budget. */
    truncated?: RecordingTruncation;
}

export interface LoadRecordingOptions {
    /** Most events retained from the recording. Default MAX_RECORDING_EVENTS. */
    maxEvents?: number;
    /** Estimated JS heap byte budget for the recording. Default MAX_RECORDING_HEAP_BYTES. */
    maxHeapBytes?: number;
    /** Longest single line parsed (UTF-16 code units). Default MAX_RECORDING_LINE_CHARS. */
    maxLineChars?: number;
    /** Most rejected-line diagnostic entries kept in `rejected`. Default MAX_REJECTED_KEPT. */
    maxRejected?: number;
}

export function isSyntheticProducer(producer: ObservatoryEvent["producer"]): boolean {
    return producer.synthetic === true;
}

function unique<T>(values: Iterable<T>): T[] {
    return [...new Set(values)];
}

const SESSION_END_EVENTS = new Set(["session.ended", "session.closed", "engine.stopped"]);

export function buildManifest(
    events: readonly ObservatoryEvent[],
    createdAt: Date = new Date(),
): RecordingManifest {
    const producers = new Map<string, RecordingManifest["producers"][number]>();
    // Scope completeness by producer + session_id so two producers sharing a
    // session_id cannot mask each other's missing terminal event.
    // Terminal events: session.ended (protocol / Runtime), session.closed
    // (Sonder-Inference sessions) and engine.stopped (Inference's engine scope).
    // A (producer, session) holding only producer housekeeping (Inference
    // reports telemetry.dropped under its telemetry instance id) has no end to
    // wait for.
    const sessionScopes = new Set<string>();
    const ended = new Set<string>();
    const substantive = new Set<string>();
    for (const e of events) {
        const key = tupleKey("producer", e.producer.name, e.producer.version, e.producer.node_id);
        const role = typeof e.producer.role === "string" ? e.producer.role : null;
        const known = producers.get(key);
        if (!known) {
            producers.set(key, {
                name: e.producer.name,
                version: e.producer.version,
                node_id: e.producer.node_id,
                role,
                synthetic: isSyntheticProducer(e.producer),
            });
        } else {
            known.role ??= role;
            known.synthetic ||= isSyntheticProducer(e.producer);
        }
        const scopeKey = tupleKey("producer-session", key, e.session_id);
        sessionScopes.add(scopeKey);
        if (SESSION_END_EVENTS.has(e.event_type)) {
            ended.add(scopeKey);
        }
        if (!e.event_type.startsWith("telemetry.")) {
            substantive.add(scopeKey);
        }
    }
    const sessions = unique(events.map((e) => e.session_id));
    const judged = [...sessionScopes].filter((s) => substantive.has(s));
    const policies = unique(
        events
            .filter((e) => e.event_type === "session.started" || e.event_type === "session.created")
            .map((e) => e.attributes.text_capture)
            .filter((p): p is string => typeof p === "string"),
    );
    const first = events[0];
    return {
        format: RECORDING_FORMAT,
        created_at: createdAt.toISOString(),
        recorder: { name: "sonder-observatory", version: "0.1.0" },
        complete: judged.length > 0 && judged.every((s) => ended.has(s)),
        event_count: events.length,
        schema_versions: unique(events.map((e) => e.schema)),
        producers: [...producers.values()],
        session_ids: sessions,
        run_ids: unique(
            events.map((e) => e.run_id).filter((r): r is string => typeof r === "string"),
        ),
        sampling_levels: unique(
            events
                .map((e) => e.sampling?.level)
                .filter((l): l is NonNullable<typeof l> => typeof l === "string"),
        ),
        capture_policy: policies.length > 0 ? policies.join(",") : "unspecified",
        dropped_events: totalDroppedEvents(events),
        time_origin: first ? { wall_time: first.wall_time, mono_ns: first.mono_ns } : null,
        synthetic: [...producers.values()].some((p) => p.synthetic),
    };
}

export function serializeRecording(
    events: readonly ObservatoryEvent[],
    createdAt: Date = new Date(),
): string {
    return toNdjson([buildManifest(events, createdAt), ...events]);
}

function isManifestRecord(value: Record<string, unknown>): boolean {
    return value.format === RECORDING_FORMAT;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isValidManifestProducer(value: unknown): boolean {
    if (!isPlainRecord(value)) {
        return false;
    }
    return (
        typeof value.name === "string" &&
        typeof value.version === "string" &&
        typeof value.node_id === "string" &&
        (value.role === undefined || value.role === null || typeof value.role === "string") &&
        typeof value.synthetic === "boolean"
    );
}

/**
 * Strictly validates a `.sobs` manifest record before trusting its fields
 * (Seam 8a: rejects non-boolean `complete` such as `"false"` so UI chrome
 * never misinterprets truthy strings as complete).
 */
export function validateRecordingManifest(
    value: unknown,
): { ok: true; manifest: RecordingManifest } | { ok: false; reason: string } {
    if (!isPlainRecord(value)) {
        return { ok: false, reason: "invalid recording manifest: expected object" };
    }
    if (value.format !== RECORDING_FORMAT) {
        return { ok: false, reason: `invalid recording manifest: expected format ${RECORDING_FORMAT}` };
    }
    if (typeof value.complete !== "boolean") {
        return { ok: false, reason: "invalid recording manifest: complete must be a boolean" };
    }
    if (typeof value.created_at !== "string" || value.created_at.trim() === "") {
        return { ok: false, reason: "invalid recording manifest: created_at must be a non-empty string" };
    }
    if (
        !isPlainRecord(value.recorder) ||
        typeof value.recorder.name !== "string" ||
        typeof value.recorder.version !== "string"
    ) {
        return { ok: false, reason: "invalid recording manifest: recorder must include string name and version" };
    }
    if (typeof value.event_count !== "number" || !Number.isSafeInteger(value.event_count) || value.event_count < 0) {
        return { ok: false, reason: "invalid recording manifest: event_count must be a non-negative integer" };
    }
    if (!isStringArray(value.schema_versions)) {
        return { ok: false, reason: "invalid recording manifest: schema_versions must be a string array" };
    }
    if (!Array.isArray(value.producers) || !value.producers.every(isValidManifestProducer)) {
        return { ok: false, reason: "invalid recording manifest: producers entries are malformed" };
    }
    if (!isStringArray(value.session_ids) || !isStringArray(value.run_ids) || !isStringArray(value.sampling_levels)) {
        return { ok: false, reason: "invalid recording manifest: session_ids, run_ids, and sampling_levels must be string arrays" };
    }
    if (typeof value.capture_policy !== "string") {
        return { ok: false, reason: "invalid recording manifest: capture_policy must be a string" };
    }
    if (typeof value.dropped_events !== "number" || !Number.isFinite(value.dropped_events) || value.dropped_events < 0) {
        return { ok: false, reason: "invalid recording manifest: dropped_events must be a finite non-negative number" };
    }
    if (value.time_origin !== null) {
        if (
            !isPlainRecord(value.time_origin) ||
            typeof value.time_origin.wall_time !== "string" ||
            typeof value.time_origin.mono_ns !== "number" ||
            !Number.isFinite(value.time_origin.mono_ns) ||
            value.time_origin.mono_ns < 0
        ) {
            return { ok: false, reason: "invalid recording manifest: time_origin must be null or { wall_time, mono_ns }" };
        }
    }
    if (typeof value.synthetic !== "boolean") {
        return { ok: false, reason: "invalid recording manifest: synthetic must be a boolean" };
    }
    return { ok: true, manifest: value as unknown as RecordingManifest };
}

/**
 * Loads a `.sobs` recording or a bare NDJSON/JSONL event log (no manifest),
 * stopping cleanly with `truncated` before exceeding event-count or heap
 * memory budgets.
 */
export function loadRecording(text: string, options: LoadRecordingOptions = {}): LoadedRecording {
    if (text.startsWith("PK")) {
        return {
            manifest: null,
            events: [],
            rejected: [
                {
                    line: 1,
                    reason: "ZIP-packaged .sobs containers are not supported yet (Milestone 1 reads NDJSON)",
                    raw: "",
                },
            ],
            rejectedTotal: 1,
            rejectedOmitted: 0,
        };
    }
    const maxRejected = options.maxRejected ?? MAX_REJECTED_KEPT;
    const parsed = parseNdjson(text, {
        isRecord: isManifestRecord,
        maxEvents: options.maxEvents ?? MAX_RECORDING_EVENTS,
        maxHeapBytes: options.maxHeapBytes ?? MAX_RECORDING_HEAP_BYTES,
        maxLineChars: options.maxLineChars ?? MAX_RECORDING_LINE_CHARS,
        maxRejected,
    });
    let manifest: RecordingManifest | null = null;
    const rejected = parsed.rejected;
    let rejectedTotal = parsed.rejectedCount;
    let rejectedOmitted = parsed.rejectedOmitted;
    const rawManifest = parsed.records[0];
    if (rawManifest) {
        const checked = validateRecordingManifest(rawManifest.value);
        if (checked.ok) {
            manifest = checked.manifest;
        } else {
            rejectedTotal += 1;
            if (rejected.length < maxRejected) {
                rejected.unshift({
                    line: rawManifest.line,
                    reason: checked.reason,
                    raw: "",
                });
            } else {
                rejectedOmitted += 1;
            }
        }
    }
    return {
        manifest,
        events: parsed.events,
        rejected,
        rejectedTotal,
        rejectedOmitted,
        ...(parsed.truncated ? { truncated: parsed.truncated } : {}),
    };
}
