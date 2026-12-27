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

/** Closed TREE2 budget controller schema version (Wave-15L / lane07 Seam 1). */
export const TREE2_BUDGET_SCHEMA = "cplm_tree2_budget_controller_v1";
export type Tree2BudgetSchema = typeof TREE2_BUDGET_SCHEMA;

/** Closed KV rotation verdict vocabulary (Wave-15L / lane07 Seam 4). */
export const KV_ROTATION_SUPPORTS = new Set([
    "supported",
    "unsupported",
    "unknown",
] as const);
export type KvRotationSupport = "supported" | "unsupported" | "unknown";

/** Closed KV rotation reason vocabulary emitted by SI `kv_policy.cpp` (Wave-15L / lane07 Seam 4). */
export const KV_ROTATION_REASONS: ReadonlySet<string> = new Set([
    "supported",
    "heterogeneous_head_count",
    "zero_head_count",
    "non_attention_kv_architecture",
    "invalid_embedding_head_ratio",
    "swa_head_dim_not_multiple_of_64",
    "head_metadata_inconclusive",
    "metadata_unavailable",
    "disabled_by_env:LLAMA_ATTN_ROT_DISABLE",
    "model_attn_rot_unknown",
    "model_attn_rot_disabled",
    "missing_architecture",
    "head_dim_not_multiple_of_64",
]);

export interface KvRotationDiagnostics {
    support: KvRotationSupport;
    supported: boolean;
    reason: string;
}

/** Exact closed SI prefix checkpoint counter event projection (12 u64 counters). */
export interface LastPrefixCheckpointEvent {
    tokens: number | string | null;
    elapsedMs: number | null;
    detail: string | null;
    fields: Record<string, number | string>;
}

const MAX_UINT64 = 18446744073709551615n;
const CANONICAL_U64_DECIMAL_RE = /^(?:0|[1-9][0-9]{0,19})$/;
export const PREFIX_CHECKPOINT_DETAIL_RE = /^capture(?: [a-z_]+=[0-9]{1,20}){0,16}$/;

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

/** Canonical unsigned 64-bit decimal string check (no whitespace, signs, or leading zeros). */
export function isCanonicalU64DecimalString(value: unknown): value is string {
    return typeof value === "string" && CANONICAL_U64_DECIMAL_RE.test(value) && BigInt(value) <= MAX_UINT64;
}

/** Strict validator for a typed `prefix_checkpoint.*` field value (safe integer OR canonical u64 decimal string). */
export function isValidPrefixCheckpointFieldValue(value: unknown): value is number | string {
    if (typeof value === "number") {
        return Number.isFinite(value) && Number.isSafeInteger(value) && value >= 0;
    }
    return isCanonicalU64DecimalString(value);
}

/** Strict closed validator for CPLM `tree2_draft_schema`. */
export function readTree2DraftSchema(value: unknown): Tree2DraftSchema | null {
    if (typeof value !== "string") {
        return null;
    }
    return value.trim() === TREE2_DRAFT_SCHEMA ? TREE2_DRAFT_SCHEMA : null;
}

/** Strict exact closed validator for CPLM `tree2_budget_schema` (no trimming). */
export function readTree2BudgetSchema(value: unknown): Tree2BudgetSchema | null {
    return value === TREE2_BUDGET_SCHEMA ? TREE2_BUDGET_SCHEMA : null;
}

/** Strict closed parser for SI `kv_rotation` health diagnostics. */
export function parseKvRotation(value: unknown): KvRotationDiagnostics | null {
    if (!isObj(value)) {
        return null;
    }
    for (const key of Object.keys(value)) {
        if (key !== "support" && key !== "supported" && key !== "reason") {
            return null;
        }
    }
    const rawSupport = own(value, "support");
    const rawSupported = own(value, "supported");
    const rawReason = own(value, "reason");
    if (typeof rawReason !== "string" || !KV_ROTATION_REASONS.has(rawReason)) {
        return null;
    }
    let support: KvRotationSupport;
    if (typeof rawSupport === "string" && KV_ROTATION_SUPPORTS.has(rawSupport as KvRotationSupport)) {
        support = rawSupport as KvRotationSupport;
    } else if (rawSupport === undefined && typeof rawSupported === "boolean") {
        support = rawSupported ? "supported" : "unsupported";
    } else {
        return null;
    }
    if (rawSupported !== undefined && typeof rawSupported !== "boolean") {
        return null;
    }
    const supported = rawSupported !== undefined ? rawSupported : support === "supported";
    if (supported !== (support === "supported")) {
        return null;
    }
    return { support, supported, reason: rawReason };
}

/** Strict closed parser for SI `last_prefix_checkpoint_event` (exact 12-counter set, preserving u64 strings). */
const LAST_PREFIX_CHECKPOINT_OUTER_KEYS: ReadonlySet<string> = new Set([
    "fields",
    "tokens",
    "elapsed_ms",
    "detail",
]);

export function parseLastPrefixCheckpointEvent(value: unknown): LastPrefixCheckpointEvent | null {
    if (!isObj(value)) {
        return null;
    }
    for (const key of Object.keys(value)) {
        if (!LAST_PREFIX_CHECKPOINT_OUTER_KEYS.has(key)) {
            return null;
        }
    }
    const rawFields = own(value, "fields");
    if (!isObj(rawFields)) {
        return null;
    }
    const keys = Object.keys(rawFields);
    if (keys.length !== PREFIX_CHECKPOINT_KEYS.size) {
        return null;
    }
    const fields: Record<string, number | string> = {};
    for (const k of keys) {
        if (!PREFIX_CHECKPOINT_KEYS.has(k)) {
            return null;
        }
        const v = own(rawFields, k);
        if (!isValidPrefixCheckpointFieldValue(v)) {
            return null;
        }
        fields[k] = typeof v === "number" ? (v === 0 ? 0 : v) : v;
    }
    const rawTokens = own(value, "tokens");
    let tokens: number | string | null = null;
    if (rawTokens !== undefined && rawTokens !== null) {
        if (!isValidPrefixCheckpointFieldValue(rawTokens)) {
            return null;
        }
        tokens = typeof rawTokens === "number" ? (rawTokens === 0 ? 0 : rawTokens) : rawTokens;
    }
    const rawElapsed = own(value, "elapsed_ms");
    let elapsedMs: number | null = null;
    if (rawElapsed !== undefined && rawElapsed !== null) {
        if (typeof rawElapsed !== "number" || !Number.isFinite(rawElapsed) || rawElapsed < 0) {
            return null;
        }
        elapsedMs = rawElapsed === 0 ? 0 : rawElapsed;
    }
    const rawDetail = own(value, "detail");
    let detail: string | null = null;
    if (rawDetail !== undefined && rawDetail !== null) {
        if (typeof rawDetail !== "string" || rawDetail.length > 256 || !PREFIX_CHECKPOINT_DETAIL_RE.test(rawDetail)) {
            return null;
        }
        detail = rawDetail;
    }
    return { tokens, elapsedMs, detail, fields };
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
