/**
 * Closed-enum validators and bounded content-free parsers for cross-repo
 * producer diagnostics projections (Wave-15I / `lane07`):
 * - CPLM richgate schema (`contextual_richgate_6f_v1` | `contextual_richgate_10f_noc3_v1` | `contextual_richgate_12f_decl_v1`)
 * - Device placement policy (`auto` | `dgpu-preferred` | `igpu-only` | `cpu-only`)
 * - MoE routing telemetry schema (`sonder.inference.moe_routing_telemetry/1`)
 * - Count-only task schedule summary (`sonder.task-schedule-summary.v1`)
 *
 * Kept dependency-free so both live health parsing and export sensitivity
 * scanning share the exact same closed allowlists without pulling DOM/fetch.
 */

export const RICHGATE_SCHEMAS = new Set([
    "contextual_richgate_6f_v1",
    "contextual_richgate_10f_noc3_v1",
    "contextual_richgate_12f_decl_v1",
] as const);

export type RichgateSchema =
    | "contextual_richgate_6f_v1"
    | "contextual_richgate_10f_noc3_v1"
    | "contextual_richgate_12f_decl_v1";

export const DEVICE_POLICIES = new Set([
    "auto",
    "dgpu-preferred",
    "igpu-only",
    "cpu-only",
] as const);

export type DevicePolicy = "auto" | "dgpu-preferred" | "igpu-only" | "cpu-only";

export const MOE_ROUTING_TELEMETRY_SCHEMA = "sonder.inference.moe_routing_telemetry/1";
export const TASK_SCHEDULE_SUMMARY_SCHEMA = "sonder.task-schedule-summary.v1";

/** Closed TREE2 draft gate schema version (Wave-15J / SI sidecar diagnostics). */
export const TREE2_DRAFT_SCHEMA = "cplm_tree2_draft_gate_2x16_v1";
export type Tree2DraftSchema = typeof TREE2_DRAFT_SCHEMA;

/** Closed tier vocabulary allowed under `session.started` `provider_bindings` (`text_capture === "none"`). */
export const PROVIDER_BINDING_TIERS: ReadonlySet<string> = new Set([
    "code",
    "fast",
    "general",
    "default",
    "reasoning",
    "vision",
    "security",
    "creative",
    "draft",
    "local",
    "planner",
    "verifier",
    "fallback",
]);

/** Closed canonical provider IDs allowed as `fallbacks` keys under `session.started` `provider_bindings`. */
export const PROVIDER_BINDING_IDS: ReadonlySet<string> = new Set([
    "sonder_inference",
    "openai_compatible",
    "openrouter",
    "anthropic",
    "ollama",
    "local",
    "local_q8",
    "llamacpp",
    "vllm",
]);

/** Safe bounded provider identifier token for `provider_bindings` values. */
export const PROVIDER_BINDING_TOKEN_RE = /^[a-z0-9_.:-]{1,64}$/i;

/** SI's 12 typed numeric `prefix_checkpoint.*` fields (`StatsToFields`). */
export const PREFIX_CHECKPOINT_KEYS: ReadonlySet<string> = new Set([
    "prefix_checkpoint.checkpoints_planned",
    "prefix_checkpoint.checkpoints_captured",
    "prefix_checkpoint.captured_bytes",
    "prefix_checkpoint.slot_hits",
    "prefix_checkpoint.host_hits",
    "prefix_checkpoint.misses",
    "prefix_checkpoint.restored_tokens",
    "prefix_checkpoint.host_puts",
    "prefix_checkpoint.host_evictions",
    "prefix_checkpoint.host_rejected",
    "prefix_checkpoint.host_bytes",
    "prefix_checkpoint.host_entries",
]);

/** Strict validator for a typed numeric `prefix_checkpoint.*` field value. */
export function isValidPrefixCheckpointFieldValue(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value) && Number.isSafeInteger(value) && value >= 0;
}

/** Strict closed validator for CPLM `tree2_draft_schema`. */
export function readTree2DraftSchema(value: unknown): Tree2DraftSchema | null {
    if (typeof value !== "string") {
        return null;
    }
    return value.trim() === TREE2_DRAFT_SCHEMA ? TREE2_DRAFT_SCHEMA : null;
}

export const TASK_SCHEDULE_SUMMARY_KEYS: ReadonlySet<string> = new Set([
    "schema",
    "ready_count",
    "blocked_count",
    "batch_count",
    "max_fanout",
    "schedule_digest",
]);

export interface TaskScheduleSummary {
    schema: typeof TASK_SCHEDULE_SUMMARY_SCHEMA;
    readyCount: number;
    blockedCount: number;
    batchCount: number;
    maxFanout: number;
    scheduleDigest: string;
}

const LOWER_SHA256_64_RE = /^[0-9a-f]{64}$/;

function isObj(v: unknown): v is Record<string, unknown> {
    return typeof v === "object" && v !== null && !Array.isArray(v);
}

function own(obj: Record<string, unknown>, key: string): unknown {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function nonNegSafeInt(v: unknown): number | null {
    return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? (v === 0 ? 0 : v) : null;
}

/** Strict closed validator for CPLM `richgate_schema`. */
export function readRichgateSchema(value: unknown): RichgateSchema | null {
    if (typeof value !== "string") {
        return null;
    }
    const token = value.trim();
    return RICHGATE_SCHEMAS.has(token as RichgateSchema) ? (token as RichgateSchema) : null;
}

/** Strict closed validator for canonical `device_policy` values. */
export function readDevicePolicy(value: unknown): DevicePolicy | null {
    if (typeof value !== "string") {
        return null;
    }
    const token = value.trim().toLowerCase();
    return DEVICE_POLICIES.has(token as DevicePolicy) ? (token as DevicePolicy) : null;
}

/** Strict lowercase 64-hex SHA-256 digest check (no prefix). */
export function isLowerSha256Hex(value: unknown): value is string {
    return typeof value === "string" && LOWER_SHA256_64_RE.test(value);
}

/**
 * Parses a bounded, count-only `sonder.task-schedule-summary.v1` payload.
 * Rejects unknown keys (such as raw task titles/IDs), non-integer or negative
 * counts, `max_fanout < 1`, and malformed digests.
 */
export function parseTaskScheduleSummary(value: unknown): TaskScheduleSummary | null {
    if (!isObj(value)) {
        return null;
    }
    for (const key of Object.keys(value)) {
        if (!TASK_SCHEDULE_SUMMARY_KEYS.has(key)) {
            return null;
        }
    }
    if (own(value, "schema") !== TASK_SCHEDULE_SUMMARY_SCHEMA) {
        return null;
    }
    const readyCount = nonNegSafeInt(own(value, "ready_count"));
    const blockedCount = nonNegSafeInt(own(value, "blocked_count"));
    const batchCount = nonNegSafeInt(own(value, "batch_count"));
    const maxFanout = nonNegSafeInt(own(value, "max_fanout"));
    const scheduleDigest = own(value, "schedule_digest");
    if (
        readyCount === null ||
        blockedCount === null ||
        batchCount === null ||
        maxFanout === null ||
        maxFanout < 1 ||
        !isLowerSha256Hex(scheduleDigest)
    ) {
        return null;
    }
    return {
        schema: TASK_SCHEDULE_SUMMARY_SCHEMA,
        readyCount,
        blockedCount,
        batchCount,
        maxFanout,
        scheduleDigest,
    };
}
