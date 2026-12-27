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
export const TREE2_BUDGET_SCHEMAS: ReadonlySet<string> = new Set([
    "cplm_tree2_budget_controller_v1",
    "cplm_tree2_budget_controller_2x12_v1",
    "cplm_tree2_budget_9f_v1",
]);
export type Tree2BudgetSchema =
    | "cplm_tree2_budget_controller_v1"
    | "cplm_tree2_budget_controller_2x12_v1"
    | "cplm_tree2_budget_9f_v1";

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
export const PREFIX_CHECKPOINT_DETAIL_RE = /^(?:capture|captured|hit_slot|hit_host|miss|evicted|spilled|restored)(?: [a-z_]+=[0-9]{1,20}){0,16}$/;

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
    return typeof value === "string" && TREE2_BUDGET_SCHEMAS.has(value) ? (value as Tree2BudgetSchema) : null;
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

/**
 * Validates `task.schedule.summary` event attributes in either Runtime's
 * canonical single-key wrapped envelope (`{ task_schedule_summary: {...6 fields...} }`)
 * or flat 6-field attributes. Rejects extra keys or malformed inner fields.
 */
export function parseTaskScheduleSummaryEnvelope(attrs: unknown): TaskScheduleSummary | null {
    if (!isObj(attrs)) {
        return null;
    }
    const keys = Object.keys(attrs);
    if (keys.length === 1 && keys[0] === "task_schedule_summary") {
        return parseTaskScheduleSummary(own(attrs, "task_schedule_summary"));
    }
    return parseTaskScheduleSummary(attrs);
}

/** Closed `sonder.igpu.schedule_plan/1` protocol constants (Wave-25 lane08). */
export const IGPU_SCHEDULE_PLAN_PROTOCOL = "sonder.igpu.schedule_plan/1";

export const IGPU_SCHEDULE_WORKLOADS = new Set([
    "W1",
    "W2",
    "W3",
    "W4",
    "W5",
    "W6",
] as const);
export type IgpuScheduleWorkload = "W1" | "W2" | "W3" | "W4" | "W5" | "W6";

export const IGPU_SCHEDULE_PLACEMENTS = new Set([
    "CPU_CCD0_VCACHE",
    "CPU_CCD1_BACKGROUND",
    "IGPU_RDNA2_AUX",
] as const);
export type IgpuSchedulePlacement = "CPU_CCD0_VCACHE" | "CPU_CCD1_BACKGROUND" | "IGPU_RDNA2_AUX";

export const IGPU_SCHEDULE_CPU_FALLBACKS = new Set([
    "CPU_CCD0_VCACHE",
    "CPU_CCD1_BACKGROUND",
] as const);
export type IgpuScheduleCpuFallback = "CPU_CCD0_VCACHE" | "CPU_CCD1_BACKGROUND";

export const IGPU_SCHEDULE_REASONS = new Set([
    "IGPU_CANDIDATE",
    "TRAINING_ACTIVE_OR_UNKNOWN",
    "LATENCY_CRITICAL",
    "TICK_STALE_OR_REPLAYED",
    "TELEMETRY_INVALID",
    "DEVICE_UNHEALTHY",
    "THERMAL_TRIP",
    "LATENCY_TRIP",
    "BREAKER_COOLDOWN",
    "WDDM_HEADROOM_LOW_OR_UNKNOWN",
    "UMA_PRESSURE_HIGH",
    "BELOW_LAUNCH_FLOOR",
    "MODEL_GAIN_INSUFFICIENT",
    "LEASE_NOT_GRANTED",
    "LEASE_UNVERIFIED",
    "LEASE_UMA_BUDGET_EXCEEDED",
] as const);
export type IgpuScheduleReason =
    | "IGPU_CANDIDATE"
    | "TRAINING_ACTIVE_OR_UNKNOWN"
    | "LATENCY_CRITICAL"
    | "TICK_STALE_OR_REPLAYED"
    | "TELEMETRY_INVALID"
    | "DEVICE_UNHEALTHY"
    | "THERMAL_TRIP"
    | "LATENCY_TRIP"
    | "BREAKER_COOLDOWN"
    | "WDDM_HEADROOM_LOW_OR_UNKNOWN"
    | "UMA_PRESSURE_HIGH"
    | "BELOW_LAUNCH_FLOOR"
    | "MODEL_GAIN_INSUFFICIENT"
    | "LEASE_NOT_GRANTED"
    | "LEASE_UNVERIFIED"
    | "LEASE_UMA_BUDGET_EXCEEDED";

export const IGPU_SCHEDULE_PLAN_KEYS: ReadonlySet<string> = new Set([
    "protocol",
    "tick_id",
    "workload",
    "placement",
    "cpu_fallback",
    "reason",
    "breaker_open",
    "dry_run",
    "dispatch_authorized",
    "mac",
]);

export interface IgpuSchedulePlan {
    protocol: typeof IGPU_SCHEDULE_PLAN_PROTOCOL;
    tickId: number;
    workload: IgpuScheduleWorkload;
    placement: IgpuSchedulePlacement;
    cpuFallback: IgpuScheduleCpuFallback;
    reason: IgpuScheduleReason;
    breakerOpen: boolean;
    dryRun: true;
    dispatchAuthorized: false;
    mac: string;
}

/**
 * Closed validator for signed dry-run `sonder.igpu.schedule_plan/1` events.
 * Requires the exact 10 canonical fields emitted by `igpu_aux_scheduler.py`,
 * enforces `dry_run === true`, `dispatch_authorized === false`, workload-bound
 * `cpu_fallback`, closed enums, and a strict lowercase 64-hex `mac`.
 */
export function parseIgpuSchedulePlan(value: unknown): IgpuSchedulePlan | null {
    if (!isObj(value)) {
        return null;
    }
    const keys = Object.keys(value);
    if (keys.length !== IGPU_SCHEDULE_PLAN_KEYS.size) {
        return null;
    }
    for (const key of keys) {
        if (!IGPU_SCHEDULE_PLAN_KEYS.has(key)) {
            return null;
        }
    }
    if (own(value, "protocol") !== IGPU_SCHEDULE_PLAN_PROTOCOL) {
        return null;
    }
    const tickId = nonNegSafeInt(own(value, "tick_id"));
    const workload = own(value, "workload");
    const placement = own(value, "placement");
    const cpuFallback = own(value, "cpu_fallback");
    const reason = own(value, "reason");
    const breakerOpen = own(value, "breaker_open");
    const dryRun = own(value, "dry_run");
    const dispatchAuthorized = own(value, "dispatch_authorized");
    const mac = own(value, "mac");
    if (
        tickId === null ||
        typeof workload !== "string" ||
        !IGPU_SCHEDULE_WORKLOADS.has(workload as IgpuScheduleWorkload) ||
        typeof placement !== "string" ||
        !IGPU_SCHEDULE_PLACEMENTS.has(placement as IgpuSchedulePlacement) ||
        typeof cpuFallback !== "string" ||
        !IGPU_SCHEDULE_CPU_FALLBACKS.has(cpuFallback as IgpuScheduleCpuFallback) ||
        typeof reason !== "string" ||
        !IGPU_SCHEDULE_REASONS.has(reason as IgpuScheduleReason) ||
        typeof breakerOpen !== "boolean" ||
        dryRun !== true ||
        dispatchAuthorized !== false ||
        !isLowerSha256Hex(mac)
    ) {
        return null;
    }
    const expectedFallback: IgpuScheduleCpuFallback =
        workload === "W5" ? "CPU_CCD0_VCACHE" : "CPU_CCD1_BACKGROUND";
    if (cpuFallback !== expectedFallback) {
        return null;
    }
    if (placement === "IGPU_RDNA2_AUX") {
        if (workload === "W5" || breakerOpen !== false || reason !== "IGPU_CANDIDATE") {
            return null;
        }
    } else if (placement !== expectedFallback || reason === "IGPU_CANDIDATE") {
        return null;
    }
    return {
        protocol: IGPU_SCHEDULE_PLAN_PROTOCOL,
        tickId,
        workload: workload as IgpuScheduleWorkload,
        placement: placement as IgpuSchedulePlacement,
        cpuFallback: cpuFallback as IgpuScheduleCpuFallback,
        reason: reason as IgpuScheduleReason,
        breakerOpen,
        dryRun: true,
        dispatchAuthorized: false,
        mac,
    };
}

/**
 * Validates `igpu.schedule_plan` event attributes in either Runtime's
 * canonical single-key wrapped envelope (`{ igpu_schedule_plan: {...10 fields...} }`)
 * or flat 10-field attributes. Rejects extra keys or malformed inner fields.
 */
export function parseIgpuSchedulePlanEnvelope(attrs: unknown): IgpuSchedulePlan | null {
    if (!isObj(attrs)) {
        return null;
    }
    const keys = Object.keys(attrs);
    if (keys.length === 1 && keys[0] === "igpu_schedule_plan") {
        return parseIgpuSchedulePlan(own(attrs, "igpu_schedule_plan"));
    }
    return parseIgpuSchedulePlan(attrs);
}

/** Closed `sonder.runtime.prepacker_status/1` diagnostic schema (Wave-15N / lane07 Seam 7). */
export const PREPACKER_STATUS_SCHEMA = "sonder.runtime.prepacker_status/1";

export const PREPACKER_STATUS_VALUES = new Set([
    "cold",
    "warm",
    "reused",
    "invalidated",
    "disabled",
    "error",
] as const);
export type PrepackerStatusValue = "cold" | "warm" | "reused" | "invalidated" | "disabled" | "error";

export const PREPACKER_STATUS_KEYS: ReadonlySet<string> = new Set([
    "schema",
    "status",
    "file_count",
    "wire_bytes",
    "block_count",
    "dirty_blocks",
    "cold_reads",
    "hot_reads",
    "prefix_sha256",
    "link_domain_closed",
]);

export interface PrepackerStatus {
    schema: typeof PREPACKER_STATUS_SCHEMA;
    status: PrepackerStatusValue;
    fileCount: number;
    wireBytes: number;
    blockCount: number;
    dirtyBlocks: number;
    coldReads: number;
    hotReads: number;
    prefixSha256: string | null;
    linkDomainClosed: boolean;
}

/**
 * Closed validator for content-free `sonder.runtime.prepacker_status/1` payloads.
 * Rejects any unknown key (including raw file paths), counts outside bounds
 * (`block_count <= 16`, `dirty_blocks <= 16`), and invalid SHA-256 digests.
 */
export function parsePrepackerStatus(value: unknown): PrepackerStatus | null {
    if (!isObj(value)) {
        return null;
    }
    const keys = Object.keys(value);
    if (keys.length !== PREPACKER_STATUS_KEYS.size) {
        return null;
    }
    for (const key of keys) {
        if (!PREPACKER_STATUS_KEYS.has(key)) {
            return null;
        }
    }
    if (own(value, "schema") !== PREPACKER_STATUS_SCHEMA) {
        return null;
    }
    const status = own(value, "status");
    if (typeof status !== "string" || !PREPACKER_STATUS_VALUES.has(status as PrepackerStatusValue)) {
        return null;
    }
    const fileCount = nonNegSafeInt(own(value, "file_count"));
    const wireBytes = nonNegSafeInt(own(value, "wire_bytes"));
    const blockCount = nonNegSafeInt(own(value, "block_count"));
    const dirtyBlocks = nonNegSafeInt(own(value, "dirty_blocks"));
    const coldReads = nonNegSafeInt(own(value, "cold_reads"));
    const hotReads = nonNegSafeInt(own(value, "hot_reads"));
    const rawSha = own(value, "prefix_sha256");
    const linkDomainClosed = own(value, "link_domain_closed");
    if (
        fileCount === null ||
        wireBytes === null ||
        blockCount === null ||
        blockCount > 16 ||
        dirtyBlocks === null ||
        dirtyBlocks > 16 ||
        dirtyBlocks > blockCount ||
        coldReads === null ||
        hotReads === null ||
        typeof linkDomainClosed !== "boolean"
    ) {
        return null;
    }
    let prefixSha256: string | null;
    if (rawSha === null) {
        prefixSha256 = null;
    } else if (isLowerSha256Hex(rawSha)) {
        prefixSha256 = rawSha;
    } else {
        return null;
    }
    return {
        schema: PREPACKER_STATUS_SCHEMA,
        status: status as PrepackerStatusValue,
        fileCount,
        wireBytes,
        blockCount,
        dirtyBlocks,
        coldReads,
        hotReads,
        prefixSha256,
        linkDomainClosed,
    };
}

/**
 * Validates `runtime.prepacker.status` attributes in either wrapped form
 * (`{ prepacker_status: {...10 fields...} }`) or flat 10-field attributes.
 */
export function parsePrepackerStatusEnvelope(value: unknown): PrepackerStatus | null {
    if (!isObj(value)) {
        return null;
    }
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === "prepacker_status") {
        return parsePrepackerStatus(own(value, "prepacker_status"));
    }
    return parsePrepackerStatus(value);
}
