/**
 * TypeScript view of protocol/observatory-events.schema.json (envelope v1).
 *
 * The JSON Schema file is the source of truth. This module mirrors it by hand
 * and tests/protocol-schema-drift.test.ts fails if the two diverge (required
 * fields, property names, const schema id, nullable correlation ids, sampling
 * levels). Do not add envelope fields here that the schema does not define.
 */

export const SCHEMA_ID = "sonder.observatory.event/1";

/**
 * Recursive structural bounds on `event.attributes`, mirrored from
 * `protocol/observatory-events.schema.json` (`properties.attributes.x-limits`).
 */
export const MAX_ATTRIBUTE_DEPTH = 8;
export const MAX_ATTRIBUTE_NODES = 256;
export const MAX_ATTRIBUTE_ARRAY_LENGTH = 128;
export const MAX_ATTRIBUTE_STRING_LENGTH = 16_384;

export const SAMPLING_LEVELS = ["off", "metrics", "standard", "deep"] as const;
export type SamplingLevel = (typeof SAMPLING_LEVELS)[number];

/** Required top-level envelope fields, in schema order. */
export const REQUIRED_FIELDS = [
    "schema",
    "event_id",
    "sequence",
    "event_type",
    "wall_time",
    "mono_ns",
    "session_id",
    "producer",
    "attributes",
] as const;

/** Optional correlation ids that the schema types as string | null. */
export const NULLABLE_ID_FIELDS = [
    "run_id",
    "request_id",
    "agent_id",
    "task_id",
    "model_instance_id",
    "device_id",
] as const;

export type NullableIdField = (typeof NULLABLE_ID_FIELDS)[number];

/** Required producer fields, in schema order. */
export const PRODUCER_REQUIRED_FIELDS = ["name", "version", "node_id"] as const;

/**
 * Optional producer fields the schema declares (additive, live producer
 * protocol v1): `instance_id` is a non-empty string, `role` a string
 * (known values in KNOWN_PRODUCER_ROLES), `synthetic` a boolean and `stream`
 * a non-empty string naming a sequence stream (absent or null is the default
 * stream). Each may also be null ("not stated"); any other type is rejected
 * (docs/DECISIONS.md, "Live producer protocol v1" and "Sequence streams").
 */
export const PRODUCER_OPTIONAL_FIELDS = {
    instance_id: "string",
    role: "string",
    synthetic: "boolean",
    stream: "string",
} as const;

/** Documented producer roles; other role strings are kept, not rejected. */
export const KNOWN_PRODUCER_ROLES = ["inference", "runtime", "fixture", "system"] as const;
export type ProducerRole = (typeof KNOWN_PRODUCER_ROLES)[number];

/** Schema-declared keys on root event, producer, and sampling objects. */
export const KNOWN_EVENT_KEYS: ReadonlySet<string> = new Set([
    ...REQUIRED_FIELDS,
    ...NULLABLE_ID_FIELDS,
    "sampling",
]);
export const KNOWN_PRODUCER_KEYS: ReadonlySet<string> = new Set([
    ...PRODUCER_REQUIRED_FIELDS,
    ...Object.keys(PRODUCER_OPTIONAL_FIELDS),
]);
export const KNOWN_SAMPLING_KEYS: ReadonlySet<string> = new Set(["level", "sampled"]);

export interface Producer {
    name: string;
    version: string;
    node_id: string;
    /** Producer process instance; event ids are `<instance_id>-<sequence>`. */
    instance_id?: string | null;
    /** "inference" | "runtime" | "fixture" | "system" (unknown strings allowed). */
    role?: string | null;
    /** True only for synthetic data (mock backends, fixtures). */
    synthetic?: boolean | null;
    /**
     * Sequence stream within `instance_id`; absent or null is the default
     * stream. `sequence` is contiguous per (instance_id, stream). The only
     * named stream today is "samples" (periodic samples, event ids
     * `<instance_id>-s<sequence>`).
     */
    stream?: string | null;
    /** Additional producer properties are allowed by the schema. */
    [extra: string]: unknown;
}

export interface Sampling {
    level?: SamplingLevel;
    sampled?: boolean;
    [extra: string]: unknown;
}

export interface ObservatoryEvent {
    schema: typeof SCHEMA_ID;
    event_id: string;
    sequence: number;
    event_type: string;
    /** RFC 3339 / ISO 8601 date-time (UTC recommended). */
    wall_time: string;
    /**
     * Monotonic producer timestamp in nanoseconds, 0 to 2^53 - 1 (the
     * schema's `maximum`). Parsed from JSON as a number; `validateEvent`
     * rejects a value above that (about 104 days of uptime on a since-boot
     * clock) instead of rounding it.
     */
    mono_ns: number;
    session_id: string;
    run_id?: string | null;
    request_id?: string | null;
    agent_id?: string | null;
    task_id?: string | null;
    model_instance_id?: string | null;
    device_id?: string | null;
    producer: Producer;
    sampling?: Sampling;
    attributes: Record<string, unknown>;
    /** Unknown additive fields are allowed and preserved. */
    [extra: string]: unknown;
}
