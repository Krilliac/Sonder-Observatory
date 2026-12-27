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

/** Closed TREE2 lazy pre-gate schema version (Wave-15P / SI sidecar diagnostics). */
export const TREE2_LAZY_PREGATE_SCHEMA = "cplm_tree2_lazy_pregate_v1";
export type Tree2LazySchema = typeof TREE2_LAZY_PREGATE_SCHEMA;

/** Closed SI `lazy_tree2` conservation-sum counters (Wave-15P). */
export interface HealthLazyTree2Counters {
    calls: number;
    ordinaryB1: number;
    rootB2: number;
    previewEvals: number;
    greedyFixedB3Plus: number;
    fallbackUncalibrated: number;
}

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

/** Strict exact closed validator for CPLM `tree2_lazy_schema` (no trimming). */
export function readTree2LazySchema(value: unknown): Tree2LazySchema | null {
    return value === TREE2_LAZY_PREGATE_SCHEMA ? TREE2_LAZY_PREGATE_SCHEMA : null;
}

const LAZY_TREE2_ALLOWED_KEYS: ReadonlySet<string> = new Set([
    "calls",
    "ordinary_b1",
    "root_b2",
    "preview_evals",
    "greedy_fixed_b3_plus",
    "fallback_uncalibrated",
]);

function hasOnlyClosedEnumerableKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
    const keys = Reflect.ownKeys(value);
    for (const key of keys) {
        if (typeof key !== "string" || !allowed.has(key) || !Object.prototype.propertyIsEnumerable.call(value, key)) {
            return false;
        }
    }
    return true;
}

function hasExactClosedEnumerableKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
    const keys = Reflect.ownKeys(value);
    if (keys.length !== allowed.size) {
        return false;
    }
    for (const key of keys) {
        if (typeof key !== "string" || !allowed.has(key) || !Object.prototype.propertyIsEnumerable.call(value, key)) {
            return false;
        }
    }
    return true;
}

function hasClosedEnumerableKeysWithOptional(
    value: Record<string, unknown>,
    required: ReadonlySet<string>,
    allowed: ReadonlySet<string>,
): boolean {
    if (!hasOnlyClosedEnumerableKeys(value, allowed)) {
        return false;
    }
    for (const key of required) {
        if (!Object.hasOwn(value, key)) {
            return false;
        }
    }
    return true;
}

/**
 * Closed-key validator for SI `lazy_tree2` conservation-sum counters.
 * Rejects Symbol keys, non-enumerable own keys, unknown keys, negative or
 * non-safe integers, and mismatched conservation sums. `greedy_fixed_b3_plus`
 * is optional and defaults to `0` when omitted.
 */
export function parseLazyTree2Diagnostics(value: unknown): HealthLazyTree2Counters | null {
    if (!isObj(value) || !hasOnlyClosedEnumerableKeys(value, LAZY_TREE2_ALLOWED_KEYS)) {
        return null;
    }
    if (
        !Object.hasOwn(value, "calls") ||
        !Object.hasOwn(value, "ordinary_b1") ||
        !Object.hasOwn(value, "root_b2") ||
        !Object.hasOwn(value, "preview_evals") ||
        !Object.hasOwn(value, "fallback_uncalibrated")
    ) {
        return null;
    }
    const calls = nonNegSafeInt(own(value, "calls"));
    const ordinaryB1 = nonNegSafeInt(own(value, "ordinary_b1"));
    const rootB2 = nonNegSafeInt(own(value, "root_b2"));
    const previewEvals = nonNegSafeInt(own(value, "preview_evals"));
    const hasGreedy = Object.hasOwn(value, "greedy_fixed_b3_plus");
    const greedyFixedB3Plus = hasGreedy ? nonNegSafeInt(own(value, "greedy_fixed_b3_plus")) : 0;
    const fallbackUncalibrated = nonNegSafeInt(own(value, "fallback_uncalibrated"));
    if (
        calls === null ||
        ordinaryB1 === null ||
        rootB2 === null ||
        previewEvals === null ||
        greedyFixedB3Plus === null ||
        fallbackUncalibrated === null
    ) {
        return null;
    }
    const sum1 = ordinaryB1 + rootB2;
    const sum2 = sum1 + previewEvals;
    const sum3 = sum2 + greedyFixedB3Plus;
    const total = sum3 + fallbackUncalibrated;
    if (
        !Number.isSafeInteger(sum1) ||
        !Number.isSafeInteger(sum2) ||
        !Number.isSafeInteger(sum3) ||
        !Number.isSafeInteger(total) ||
        calls !== total
    ) {
        return null;
    }
    return {
        calls,
        ordinaryB1,
        rootB2,
        previewEvals,
        greedyFixedB3Plus,
        fallbackUncalibrated,
    };
}

/** Optional fused Q8_0 `lm_head` logits-summary diagnostics (legacy 3/4-key & Wave-15S 9/10-key per-path). */
export interface HealthFusedQ8LmHeadDiagnostics {
    enabled: boolean | null;
    calls: number | null;
    hits: number | null;
    fallbacks: number | null;
    topkGumbelCalls?: number;
    topkGumbelHits?: number;
    topkGumbelFallbacks?: number;
    wave15iCalls?: number;
    wave15iHits?: number;
    wave15iFallbacks?: number;
}

const FUSED_Q8_LM_HEAD_ALLOWED_KEYS: ReadonlySet<string> = new Set([
    "enabled",
    "calls",
    "attempts",
    "hits",
    "fallbacks",
    "topk_gumbel_calls",
    "topk_gumbel_hits",
    "topk_gumbel_fallbacks",
    "wave15i_calls",
    "wave15i_hits",
    "wave15i_fallbacks",
]);

const FUSED_Q8_LM_HEAD_PER_PATH_KEYS = [
    "topk_gumbel_calls",
    "topk_gumbel_hits",
    "topk_gumbel_fallbacks",
    "wave15i_calls",
    "wave15i_hits",
    "wave15i_fallbacks",
] as const;

/**
 * Closed-key validator for SI `fused_q8_lm_head` diagnostics.
 * Accepts legacy 3/4-key payloads (`enabled`, `calls`/`attempts`, `hits`, `fallbacks`)
 * and Wave-15S 9/10-key per-path payloads (adding the 6 `topk_gumbel_*` / `wave15i_*`
 * counters as an all-or-nothing group). Rejects unknown keys, Symbol keys,
 * non-enumerable own keys, `__proto__`, negative/float/non-safe values, and
 * mismatched `calls` vs `attempts`. Does NOT require cross-counter equality
 * because SI reads independent `std::memory_order_relaxed` atomics.
 */
export function parseFusedQ8LmHeadDiagnostics(value: unknown): HealthFusedQ8LmHeadDiagnostics | null {
    if (!isObj(value) || !hasOnlyClosedEnumerableKeys(value, FUSED_Q8_LM_HEAD_ALLOWED_KEYS)) {
        return null;
    }
    let enabled: boolean | null = null;
    if (Object.hasOwn(value, "enabled")) {
        const rawEnabled = own(value, "enabled");
        if (rawEnabled === null) {
            enabled = null;
        } else if (typeof rawEnabled === "boolean") {
            enabled = rawEnabled;
        } else {
            return null;
        }
    }
    const rawCallsVal = own(value, "calls");
    const rawAttemptsVal = own(value, "attempts");
    const hasCalls = rawCallsVal !== undefined && rawCallsVal !== null;
    const hasAttempts = rawAttemptsVal !== undefined && rawAttemptsVal !== null;
    if (Object.hasOwn(value, "calls") && rawCallsVal === undefined) {
        return null;
    }
    if (Object.hasOwn(value, "attempts") && rawAttemptsVal === undefined) {
        return null;
    }
    const rawCalls = hasCalls ? nonNegSafeInt(rawCallsVal) : null;
    const rawAttempts = hasAttempts ? nonNegSafeInt(rawAttemptsVal) : null;
    if ((hasCalls && rawCalls === null) || (hasAttempts && rawAttempts === null)) {
        return null;
    }
    if (rawCalls !== null && rawAttempts !== null && rawCalls !== rawAttempts) {
        return null;
    }
    const calls = rawCalls ?? rawAttempts;

    const rawHitsVal = own(value, "hits");
    const rawFallbacksVal = own(value, "fallbacks");
    if (Object.hasOwn(value, "hits") && rawHitsVal === undefined) {
        return null;
    }
    if (Object.hasOwn(value, "fallbacks") && rawFallbacksVal === undefined) {
        return null;
    }
    const hasHits = rawHitsVal !== undefined && rawHitsVal !== null;
    const hasFallbacks = rawFallbacksVal !== undefined && rawFallbacksVal !== null;
    const hits = hasHits ? nonNegSafeInt(rawHitsVal) : null;
    const fallbacks = hasFallbacks ? nonNegSafeInt(rawFallbacksVal) : null;
    if ((hasHits && hits === null) || (hasFallbacks && fallbacks === null)) {
        return null;
    }

    let perPathPresent = 0;
    for (const key of FUSED_Q8_LM_HEAD_PER_PATH_KEYS) {
        if (Object.hasOwn(value, key)) {
            perPathPresent += 1;
        }
    }
    if (perPathPresent > 0 && perPathPresent < FUSED_Q8_LM_HEAD_PER_PATH_KEYS.length) {
        return null;
    }
    if (perPathPresent === FUSED_Q8_LM_HEAD_PER_PATH_KEYS.length) {
        if (calls === null || hits === null || fallbacks === null) {
            return null;
        }
        const topkGumbelCalls = nonNegSafeInt(own(value, "topk_gumbel_calls"));
        const topkGumbelHits = nonNegSafeInt(own(value, "topk_gumbel_hits"));
        const topkGumbelFallbacks = nonNegSafeInt(own(value, "topk_gumbel_fallbacks"));
        const wave15iCalls = nonNegSafeInt(own(value, "wave15i_calls"));
        const wave15iHits = nonNegSafeInt(own(value, "wave15i_hits"));
        const wave15iFallbacks = nonNegSafeInt(own(value, "wave15i_fallbacks"));
        if (
            topkGumbelCalls === null ||
            topkGumbelHits === null ||
            topkGumbelFallbacks === null ||
            wave15iCalls === null ||
            wave15iHits === null ||
            wave15iFallbacks === null
        ) {
            return null;
        }
        return {
            enabled,
            calls,
            hits,
            fallbacks,
            topkGumbelCalls,
            topkGumbelHits,
            topkGumbelFallbacks,
            wave15iCalls,
            wave15iHits,
            wave15iFallbacks,
        };
    }

    if (enabled === null && calls === null && hits === null && fallbacks === null) {
        return null;
    }
    return { enabled, calls, hits, fallbacks };
}

/** Exact closed 5-key SI `tree_draft_verify` relaxed-atomic diagnostics (Wave-15S). */
export interface HealthTreeDraftVerifyDiagnostics {
    calls: number;
    invalidFallbacks: number;
    acceptedDraws: number;
    resampledDraws: number;
    totalAttempts: number;
}

const TREE_DRAFT_VERIFY_KEYS: ReadonlySet<string> = new Set([
    "calls",
    "invalid_fallbacks",
    "accepted_draws",
    "resampled_draws",
    "total_attempts",
]);

/**
 * Exact closed 5-key validator for SI `tree_draft_verify` diagnostics.
 * Rejects missing keys, unknown keys, Symbol keys, non-enumerable own keys,
 * negatives, floats, `NaN`, booleans, strings, and unsafe integers.
 * Does NOT enforce cross-counter equality across the 5 relaxed atomics.
 */
export function parseTreeDraftVerifyDiagnostics(value: unknown): HealthTreeDraftVerifyDiagnostics | null {
    if (!isObj(value) || !hasExactClosedEnumerableKeys(value, TREE_DRAFT_VERIFY_KEYS)) {
        return null;
    }
    const calls = nonNegSafeInt(own(value, "calls"));
    const invalidFallbacks = nonNegSafeInt(own(value, "invalid_fallbacks"));
    const acceptedDraws = nonNegSafeInt(own(value, "accepted_draws"));
    const resampledDraws = nonNegSafeInt(own(value, "resampled_draws"));
    const totalAttempts = nonNegSafeInt(own(value, "total_attempts"));
    if (
        calls === null ||
        invalidFallbacks === null ||
        acceptedDraws === null ||
        resampledDraws === null ||
        totalAttempts === null
    ) {
        return null;
    }
    return {
        calls,
        invalidFallbacks,
        acceptedDraws,
        resampledDraws,
        totalAttempts,
    };
}

/**
 * Closed-key SI `prefix_coalescer` diagnostics (legacy 6-key, 7-key with
 * `active_slots`, and Wave-15T 9-key with `producer_slots`/`held_follower_slots`).
 */
export interface HealthPrefixCoalescerDiagnostics {
    coalescedGroups: number;
    coalescedFollowers: number;
    coalescedTokensSaved: number;
    coalesceFallbacksTimeout: number;
    coalesceFallbacksProducerFailed: number;
    coalescerActiveGroups: number;
    activeSlots: number | null;
    producerSlots: number | null;
    heldFollowerSlots: number | null;
    hasRoleBreakdown: boolean;
}

const PREFIX_COALESCER_REQUIRED_KEYS: ReadonlySet<string> = new Set([
    "coalesced_groups",
    "coalesced_followers",
    "coalesced_tokens_saved",
    "coalesce_fallbacks_timeout",
    "coalesce_fallbacks_producer_failed",
    "coalescer_active_groups",
]);

const PREFIX_COALESCER_ALLOWED_KEYS: ReadonlySet<string> = new Set([
    ...PREFIX_COALESCER_REQUIRED_KEYS,
    "active_slots",
    "producer_slots",
    "held_follower_slots",
]);

/**
 * Closed-key validator for SI `prefix_coalescer` diagnostics.
 * Rejects unknown keys, Symbol keys, non-enumerable own keys, `__proto__`,
 * negatives, floats, `NaN`, booleans, strings, and unsafe integers.
 *
 * Accepts:
 * - Legacy 6-key payloads (6 core counters only)
 * - Legacy 7-key payloads (6 core counters + `active_slots`)
 * - Wave-15T 9-key payloads (adds `active_slots`, `producer_slots`, and
 *   `held_follower_slots` as an all-or-nothing role group with `hasRoleBreakdown: true`)
 *
 * Does NOT enforce `producer_slots + held_follower_slots === active_slots`
 * because SI reads independent `std::memory_order_relaxed` atomics in
 * `SyncCoalescerStats()`, and independent prefillers carry role `kIndependent`.
 */
export function parsePrefixCoalescerDiagnostics(raw: unknown): HealthPrefixCoalescerDiagnostics | null {
    if (!isObj(raw) || !hasClosedEnumerableKeysWithOptional(raw, PREFIX_COALESCER_REQUIRED_KEYS, PREFIX_COALESCER_ALLOWED_KEYS)) {
        return null;
    }
    const coalescedGroups = nonNegSafeInt(own(raw, "coalesced_groups"));
    const coalescedFollowers = nonNegSafeInt(own(raw, "coalesced_followers"));
    const coalescedTokensSaved = nonNegSafeInt(own(raw, "coalesced_tokens_saved"));
    const coalesceFallbacksTimeout = nonNegSafeInt(own(raw, "coalesce_fallbacks_timeout"));
    const coalesceFallbacksProducerFailed = nonNegSafeInt(own(raw, "coalesce_fallbacks_producer_failed"));
    const coalescerActiveGroups = nonNegSafeInt(own(raw, "coalescer_active_groups"));
    if (
        coalescedGroups === null ||
        coalescedFollowers === null ||
        coalescedTokensSaved === null ||
        coalesceFallbacksTimeout === null ||
        coalesceFallbacksProducerFailed === null ||
        coalescerActiveGroups === null
    ) {
        return null;
    }
    const hasActiveSlots = Object.hasOwn(raw, "active_slots");
    const hasProducerSlots = Object.hasOwn(raw, "producer_slots");
    const hasHeldFollowerSlots = Object.hasOwn(raw, "held_follower_slots");
    const hasRoleBreakdown = hasProducerSlots || hasHeldFollowerSlots;
    if (hasRoleBreakdown && (!hasActiveSlots || !hasProducerSlots || !hasHeldFollowerSlots)) {
        return null;
    }
    const activeSlots = hasActiveSlots ? nonNegSafeInt(own(raw, "active_slots")) : null;
    const producerSlots = hasProducerSlots ? nonNegSafeInt(own(raw, "producer_slots")) : null;
    const heldFollowerSlots = hasHeldFollowerSlots ? nonNegSafeInt(own(raw, "held_follower_slots")) : null;
    if (
        (hasActiveSlots && activeSlots === null) ||
        (hasProducerSlots && producerSlots === null) ||
        (hasHeldFollowerSlots && heldFollowerSlots === null)
    ) {
        return null;
    }
    return {
        coalescedGroups,
        coalescedFollowers,
        coalescedTokensSaved,
        coalesceFallbacksTimeout,
        coalesceFallbacksProducerFailed,
        coalescerActiveGroups,
        activeSlots,
        producerSlots,
        heldFollowerSlots,
        hasRoleBreakdown,
    };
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
    const keys = Reflect.ownKeys(value);
    if (
        keys.length === 1 &&
        keys[0] === "prepacker_status" &&
        Object.prototype.propertyIsEnumerable.call(value, "prepacker_status")
    ) {
        return parsePrepackerStatus(own(value, "prepacker_status"));
    }
    return parsePrepackerStatus(value);
}

/** Closed `sonder.runtime.acceleration_status/1` diagnostic schema (Wave-15P). */
export const ACCELERATION_STATUS_SCHEMA = "sonder.runtime.acceleration_status/1";

export const ACCELERATION_STATUS_KEYS: ReadonlySet<string> = new Set([
    "schema",
    "headline",
    "authorized_scope_ok",
    "prewarm",
    "scheduler",
    "prepacker",
    "sonder_inference",
    "npu_diagnostics",
    "pool_capabilities",
]);

const ACCEL_PREWARM_KEYS: ReadonlySet<string> = new Set([
    "status",
    "authorized",
    "enabled",
    "armed",
    "reason",
    "lower_bound",
    "fdr_upper_bound",
    "support",
    "successes",
    "fresh_support",
    "lease_state",
    "scope_sha256_prefix",
]);

const ACCEL_PREWARM_STATUS_VALUES = new Set([
    "ok",
    "unauthorized_scope",
    "unbound",
    "owner_thread_unavailable",
] as const);
export type AccelerationPrewarmStatus =
    | "ok"
    | "unauthorized_scope"
    | "unbound"
    | "owner_thread_unavailable";

const ACCEL_PREWARM_LEASE_STATES = new Set([
    "pinned",
    "idle",
    "revoked",
    "masked",
] as const);
export type AccelerationPrewarmLeaseState = "pinned" | "idle" | "revoked" | "masked";

const ACCEL_SCHEDULER_KEYS: ReadonlySet<string> = new Set([
    "routing_target",
    "foreground_tree2_target",
    "training_active_guard",
    "breaker_open",
    "w2_crossover_2048_pq2",
    "w2_crossover_2048_q4",
]);

const ACCEL_TRAINING_GUARD_VALUES = new Set([
    "active_zero_vram",
    "inactive",
    "unknown",
] as const);
export type AccelerationTrainingActiveGuard = "active_zero_vram" | "inactive" | "unknown";

const ACCEL_W2_CROSSOVER_KEYS: ReadonlySet<string> = new Set([
    "cpu_us",
    "crossover_blocks",
    "meets_2048_floor",
]);

const ACCEL_PREPACKER_KEYS: ReadonlySet<string> = new Set([
    "status",
    "dirty_blocks",
    "block_count",
    "clean_reuse_ratio",
    "cold_reads",
    "hot_reads",
    "link_domain_closed",
]);

const ACCEL_SI_KEYS: ReadonlySet<string> = new Set([
    "available",
    "w2_repack",
    "cplm",
    "speculative_distribution",
]);

const ACCEL_SI_ALLOWED_KEYS: ReadonlySet<string> = new Set([
    ...ACCEL_SI_KEYS,
    "kv_hint_inspect",
    "w2_tier_plan",
]);

const ACCEL_SI_W2_REPACK_KEYS: ReadonlySet<string> = new Set([
    "calls",
    "pq2_groups",
    "q4_groups",
    "groups",
    "ccd1_pinned",
    "last_elapsed_us",
]);

const ACCEL_SI_CPLM_KEYS: ReadonlySet<string> = new Set([
    "tree2_budget_active",
    "tree2_budget_schema",
    "tree2_draft_active",
    "richgate_schema",
    "tree2_lazy_active",
    "tree2_lazy_schema",
    "tree2_lazy_sha256",
    "lazy_tree2",
]);

const ACCEL_SI_SPEC_DIST_KEYS: ReadonlySet<string> = new Set([
    "verifier_mode",
    "sample_count",
    "mean_expected_acceptance",
    "observed_accept_rate",
    "mean_tv_distance",
    "finite",
]);

const LOWER_HEX_12_RE = /^[0-9a-f]{12}$/;
const RAW_URL_RE = /\b(?:https?|ftp|file|ssh|ws|wss):\/\//i;
const WINDOWS_DRIVE_PATH_RE = /[A-Za-z]:[\\/]/;
const POSIX_THREE_SEG_PATH_RE = /(?:^|[^A-Za-z0-9_])\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+/;
export const SHARED_SECRET_VALUE_PATTERNS: readonly RegExp[] = [
    /(?<![A-Za-z0-9])Bearer\s+(?!\[redacted\])[A-Za-z0-9._~+/=-]{8,}/i,
    /(?<![A-Za-z0-9])Basic\s+[A-Za-z0-9+/]{12,}={0,2}/,
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
    /(?<![A-Za-z0-9])sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}/i,
    /(?<![A-Za-z0-9])(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/i,
    /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{20,}/i,
    /(?<![A-Za-z0-9])glpat-[A-Za-z0-9_-]{20,}/i,
    /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{30,}/i,
    /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}/i,
    /(?<![A-Za-z0-9])xox[baprs]-[0-9A-Za-z-]{10,}/i,
    /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
    /(?<![A-Za-z0-9])[a-z][a-z0-9+.-]{0,31}:\/\/[^/\s:@]+:[^/\s@]+@[^\s/]+/i,
];
const ACCEL_SECRET_PATTERNS: readonly RegExp[] = SHARED_SECRET_VALUE_PATTERNS;
// eslint-disable-next-line no-control-regex
const UNSAFE_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex
const UNSAFE_C0_C1_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const UNICODE_BIDI_OVERRIDE_RE = /[\u202a-\u202e\u2066-\u2069]/;
const PROTOCOL_RELATIVE_URL_RE = /(?:^|\s)\/\/[A-Za-z0-9.-]+\//;
const BACKSLASH_PATH_RE = /^\\\\|\\[A-Za-z0-9._-]+/;
const TILDE_HOME_PATH_RE = /(?:^|\s)~[\\/]/;
const POSIX_ROOT_DIR_PATH_RE =
    /(?:^|[^A-Za-z0-9_])\/(?:home|Users|root|etc|var|tmp|opt|usr|mnt|proc|sys|dev|srv|private|Volumes)(?:\/|$)/i;
const POSIX_TWO_SEG_PATH_RE = /(?:^|[^A-Za-z0-9_])\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+/;
const INLINE_SECRET_ASSIGN_RE =
    /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|bearer[_-]?token|token|client[_-]?secret|private[_-]?key|password|passwd|secret)\s*[:=]/i;
const MAX_ACCEL_HEADLINE_LEN = 400;
const MAX_ACCEL_NPU_LEN = 240;
const MAX_ACCEL_REASON_LEN = 128;
const MAX_POOL_CAPABILITIES = 16;
const MAX_POOL_CAPABILITY_LEN = 200;

/**
 * Exact 12-value SI `SpecSuspendReason` enum table (`0..11` in
 * `src/backends/llamacpp/speculation_transition.hpp:50-81`).
 */
export const SPEC_SUSPEND_REASONS = [
    "none",
    "multi_request_batch",
    "pending_request",
    "exclusive_pending",
    "cancelled",
    "architecture_unsupported",
    "mtp_state_drifted",
    "budget_too_small",
    "cooldown_active",
    "verify_cost_regression",
    "slot_invalidated",
    "history_out_of_sync",
] as const;
export type SpecSuspendReason = (typeof SPEC_SUSPEND_REASONS)[number] | "unknown";
const SPEC_SUSPEND_REASON_SET: ReadonlySet<string> = new Set<string>([...SPEC_SUSPEND_REASONS, "unknown"]);

/** Strict closed validator for SI `SpecSuspendReason` (exact string or `0..11` uint8 code). */
export function readSpecSuspendReason(value: unknown): SpecSuspendReason | null {
    if (typeof value === "number") {
        if (Number.isSafeInteger(value) && value >= 0 && value < SPEC_SUSPEND_REASONS.length) {
            return SPEC_SUSPEND_REASONS[value === 0 ? 0 : value]!;
        }
        return null;
    }
    if (typeof value === "string" && SPEC_SUSPEND_REASON_SET.has(value)) {
        return value as SpecSuspendReason;
    }
    return null;
}

/** Exact SI `BuildBatchPlannerDiagnosticsJson` `last_victim_action` enum (`wave15k_diag_helpers.hpp:100-103`). */
export const PREEMPTION_VICTIM_ACTIONS = ["spill", "recompute"] as const;
export type PreemptionVictimAction = (typeof PREEMPTION_VICTIM_ACTIONS)[number];
const PREEMPTION_VICTIM_ACTION_SET: ReadonlySet<string> = new Set<string>(PREEMPTION_VICTIM_ACTIONS);

/** Strict closed validator for SI `last_victim_action` (`"spill" | "recompute"`). */
export function readPreemptionVictimAction(value: unknown): PreemptionVictimAction | null {
    return typeof value === "string" && PREEMPTION_VICTIM_ACTION_SET.has(value)
        ? (value as PreemptionVictimAction)
        : null;
}

/**
 * Scrubbed safe diagnostic reason validator (strictly string-only): trims valid
 * reason strings (`1..maxLen`) and rejects non-strings, C0/C1 control chars,
 * ANSI escapes, Unicode BiDi overrides, URLs, Windows/UNC/POSIX/tilde host
 * paths, and secret tokens/assignments.
 */
export function scrubDiagnosticReason(value: unknown, maxLen: number = MAX_ACCEL_REASON_LEN): string | null {
    if (
        typeof value !== "string" ||
        UNSAFE_C0_C1_CONTROL_RE.test(value) ||
        UNICODE_BIDI_OVERRIDE_RE.test(value)
    ) {
        return null;
    }
    const trimmed = value.trim();
    if (trimmed.length === 0 || trimmed.length > maxLen) {
        return null;
    }
    if (
        RAW_URL_RE.test(trimmed) ||
        PROTOCOL_RELATIVE_URL_RE.test(trimmed) ||
        WINDOWS_DRIVE_PATH_RE.test(trimmed) ||
        BACKSLASH_PATH_RE.test(trimmed) ||
        TILDE_HOME_PATH_RE.test(trimmed) ||
        POSIX_ROOT_DIR_PATH_RE.test(trimmed) ||
        POSIX_TWO_SEG_PATH_RE.test(trimmed) ||
        POSIX_THREE_SEG_PATH_RE.test(trimmed) ||
        INLINE_SECRET_ASSIGN_RE.test(trimmed) ||
        ACCEL_SECRET_PATTERNS.some((re) => re.test(trimmed))
    ) {
        return null;
    }
    return trimmed;
}

function isScrubbedSafeText(value: unknown, maxLen: number): value is string {
    if (typeof value !== "string" || value.length > maxLen) {
        return false;
    }
    if (
        UNSAFE_CONTROL_CHAR_RE.test(value) ||
        RAW_URL_RE.test(value) ||
        WINDOWS_DRIVE_PATH_RE.test(value) ||
        POSIX_THREE_SEG_PATH_RE.test(value) ||
        ACCEL_SECRET_PATTERNS.some((re) => re.test(value))
    ) {
        return false;
    }
    return true;
}

function unitFloatOrNull(value: unknown): { ok: true; value: number | null } | { ok: false } {
    if (value === null) {
        return { ok: true, value: null };
    }
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
        return { ok: false };
    }
    return { ok: true, value: value === 0 ? 0 : value };
}

function nonNegFloatOrNull(value: unknown): { ok: true; value: number | null } | { ok: false } {
    if (value === null) {
        return { ok: true, value: null };
    }
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        return { ok: false };
    }
    return { ok: true, value: value === 0 ? 0 : value };
}

function nonNegSafeIntOrNull(value: unknown): { ok: true; value: number | null } | { ok: false } {
    if (value === null) {
        return { ok: true, value: null };
    }
    const n = nonNegSafeInt(value);
    return n === null ? { ok: false } : { ok: true, value: n };
}

export interface AccelerationPrewarmStatusView {
    status: AccelerationPrewarmStatus;
    authorized: boolean;
    enabled: boolean;
    armed: boolean;
    reason: string;
    lowerBound: number | null;
    fdrUpperBound: number | null;
    support: number;
    successes: number;
    freshSupport: number;
    leaseState: AccelerationPrewarmLeaseState;
    scopeSha256Prefix: string | null;
}

export interface AccelerationW2Crossover {
    cpuUs: number | null;
    crossoverBlocks: number | null;
    meets2048Floor: boolean;
}

export interface AccelerationSchedulerStatus {
    routingTarget: IgpuSchedulePlacement;
    foregroundTree2Target: IgpuSchedulePlacement;
    trainingActiveGuard: AccelerationTrainingActiveGuard;
    breakerOpen: boolean;
    w2Crossover2048Pq2: AccelerationW2Crossover;
    w2Crossover2048Q4: AccelerationW2Crossover;
}

export interface AccelerationPrepackerStatus {
    status: PrepackerStatusValue;
    dirtyBlocks: number;
    blockCount: number;
    cleanReuseRatio: number;
    coldReads: number;
    hotReads: number;
    linkDomainClosed: boolean;
}

export interface AccelerationSiW2Repack {
    calls: number;
    pq2Groups: number;
    q4Groups: number;
    groups: number;
    ccd1Pinned: boolean;
    lastElapsedUs: number;
}

export interface AccelerationSiCplm {
    tree2BudgetActive: boolean | null;
    tree2BudgetSchema: Tree2BudgetSchema | null;
    tree2DraftActive: boolean | null;
    richgateSchema: RichgateSchema | null;
    tree2LazyActive: boolean | null;
    tree2LazySchema: Tree2LazySchema | null;
    tree2LazySha256: string | null;
    lazyTree2: HealthLazyTree2Counters | null;
}

export interface AccelerationSiSpeculativeDistribution {
    verifierMode: string;
    sampleCount: number;
    meanExpectedAcceptance: number | null;
    observedAcceptRate: number | null;
    meanTvDistance: number | null;
    finite: boolean;
}

export interface AccelerationSonderInferenceStatus {
    available: boolean;
    w2Repack: AccelerationSiW2Repack | null;
    cplm: AccelerationSiCplm | null;
    speculativeDistribution: AccelerationSiSpeculativeDistribution | null;
    kvHintInspect: KvHintInspectReceipt | null;
    w2TierPlan: W2RepackPlanReceipt | null;
}

export interface RuntimeAccelerationStatus {
    schema: typeof ACCELERATION_STATUS_SCHEMA;
    headline: string;
    authorizedScopeOk: boolean;
    prewarm: AccelerationPrewarmStatusView;
    scheduler: AccelerationSchedulerStatus;
    prepacker: AccelerationPrepackerStatus;
    sonderInference: AccelerationSonderInferenceStatus;
    npuDiagnostics: string;
    poolCapabilities: string[];
}

function parseAccelW2Crossover(value: unknown): AccelerationW2Crossover | null {
    if (!isObj(value) || !hasExactClosedEnumerableKeys(value, ACCEL_W2_CROSSOVER_KEYS)) {
        return null;
    }
    const cpuUs = nonNegSafeIntOrNull(own(value, "cpu_us"));
    const crossoverBlocks = nonNegSafeIntOrNull(own(value, "crossover_blocks"));
    const meets2048Floor = own(value, "meets_2048_floor");
    if (!cpuUs.ok || !crossoverBlocks.ok || typeof meets2048Floor !== "boolean") {
        return null;
    }
    const expectedFloor = crossoverBlocks.value !== null && crossoverBlocks.value >= 2048;
    if (meets2048Floor !== expectedFloor) {
        return null;
    }
    return {
        cpuUs: cpuUs.value,
        crossoverBlocks: crossoverBlocks.value,
        meets2048Floor,
    };
}

function parseAccelSiW2Repack(value: unknown): AccelerationSiW2Repack | null {
    if (!isObj(value) || !hasExactClosedEnumerableKeys(value, ACCEL_SI_W2_REPACK_KEYS)) {
        return null;
    }
    const calls = nonNegSafeInt(own(value, "calls"));
    const pq2Groups = nonNegSafeInt(own(value, "pq2_groups"));
    const q4Groups = nonNegSafeInt(own(value, "q4_groups"));
    const groups = nonNegSafeInt(own(value, "groups"));
    const ccd1Pinned = own(value, "ccd1_pinned");
    const lastElapsedUs = nonNegSafeInt(own(value, "last_elapsed_us"));
    if (
        calls === null ||
        pq2Groups === null ||
        q4Groups === null ||
        groups === null ||
        !Number.isSafeInteger(pq2Groups + q4Groups) ||
        groups !== pq2Groups + q4Groups ||
        typeof ccd1Pinned !== "boolean" ||
        lastElapsedUs === null
    ) {
        return null;
    }
    return { calls, pq2Groups, q4Groups, groups, ccd1Pinned, lastElapsedUs };
}

function parseAccelSiCplm(value: unknown): AccelerationSiCplm | null {
    if (!isObj(value) || !hasExactClosedEnumerableKeys(value, ACCEL_SI_CPLM_KEYS)) {
        return null;
    }
    const rawBudgetActive = own(value, "tree2_budget_active");
    const rawBudgetSchema = own(value, "tree2_budget_schema");
    const rawDraftActive = own(value, "tree2_draft_active");
    const rawRichgateSchema = own(value, "richgate_schema");
    const rawLazyActive = own(value, "tree2_lazy_active");
    const rawLazySchema = own(value, "tree2_lazy_schema");
    const rawLazySha = own(value, "tree2_lazy_sha256");
    const rawLazyTree2 = own(value, "lazy_tree2");

    if (rawBudgetActive !== null && typeof rawBudgetActive !== "boolean") {
        return null;
    }
    let tree2BudgetSchema: Tree2BudgetSchema | null = null;
    if (rawBudgetSchema !== null) {
        tree2BudgetSchema = readTree2BudgetSchema(rawBudgetSchema);
        if (tree2BudgetSchema === null) {
            return null;
        }
    }
    if (rawDraftActive !== null && typeof rawDraftActive !== "boolean") {
        return null;
    }
    let richgateSchema: RichgateSchema | null = null;
    if (rawRichgateSchema !== null) {
        richgateSchema = readRichgateSchema(rawRichgateSchema);
        if (richgateSchema === null) {
            return null;
        }
    }
    if (rawLazyActive !== null && typeof rawLazyActive !== "boolean") {
        return null;
    }
    let tree2LazySchema: Tree2LazySchema | null = null;
    if (rawLazySchema !== null) {
        tree2LazySchema = readTree2LazySchema(rawLazySchema);
        if (tree2LazySchema === null) {
            return null;
        }
    }
    let tree2LazySha256: string | null = null;
    if (rawLazySha !== null) {
        if (!isLowerSha256Hex(rawLazySha)) {
            return null;
        }
        tree2LazySha256 = rawLazySha;
    }
    let lazyTree2: HealthLazyTree2Counters | null = null;
    if (rawLazyTree2 !== null) {
        lazyTree2 = parseLazyTree2Diagnostics(rawLazyTree2);
        if (lazyTree2 === null) {
            return null;
        }
    }
    return {
        tree2BudgetActive: rawBudgetActive,
        tree2BudgetSchema,
        tree2DraftActive: rawDraftActive,
        richgateSchema,
        tree2LazyActive: rawLazyActive,
        tree2LazySchema,
        tree2LazySha256,
        lazyTree2,
    };
}

function parseAccelSiSpecDist(value: unknown): AccelerationSiSpeculativeDistribution | null {
    if (!isObj(value) || !hasExactClosedEnumerableKeys(value, ACCEL_SI_SPEC_DIST_KEYS)) {
        return null;
    }
    const verifierMode = own(value, "verifier_mode");
    const sampleCount = nonNegSafeInt(own(value, "sample_count"));
    const meanExp = nonNegFloatOrNull(own(value, "mean_expected_acceptance"));
    const obsAcc = nonNegFloatOrNull(own(value, "observed_accept_rate"));
    const meanTvd = nonNegFloatOrNull(own(value, "mean_tv_distance"));
    const finite = own(value, "finite");
    if (
        !isScrubbedSafeText(verifierMode, 64) ||
        sampleCount === null ||
        !meanExp.ok ||
        !obsAcc.ok ||
        !meanTvd.ok ||
        typeof finite !== "boolean"
    ) {
        return null;
    }
    return {
        verifierMode,
        sampleCount,
        meanExpectedAcceptance: meanExp.value,
        observedAcceptRate: obsAcc.value,
        meanTvDistance: meanTvd.value,
        finite,
    };
}

/**
 * Closed validator for content-free `sonder.runtime.acceleration_status/1` payloads.
 * Uses `Reflect.ownKeys` at every object level so Symbol keys and non-enumerable
 * own properties are rejected fail-closed. Enforces cross-field scope-masking,
 * Wilson 95% LCB + FDR bound, `2,048`-group W2 crossover, and prepacker bounds.
 */
export function parseAccelerationStatus(value: unknown): RuntimeAccelerationStatus | null {
    if (!isObj(value) || !hasExactClosedEnumerableKeys(value, ACCELERATION_STATUS_KEYS)) {
        return null;
    }
    if (own(value, "schema") !== ACCELERATION_STATUS_SCHEMA) {
        return null;
    }
    const headline = own(value, "headline");
    const authorizedScopeOk = own(value, "authorized_scope_ok");
    const npuDiagnostics = own(value, "npu_diagnostics");
    const rawPoolCaps = own(value, "pool_capabilities");
    if (
        !isScrubbedSafeText(headline, MAX_ACCEL_HEADLINE_LEN) ||
        typeof authorizedScopeOk !== "boolean" ||
        !isScrubbedSafeText(npuDiagnostics, MAX_ACCEL_NPU_LEN) ||
        !Array.isArray(rawPoolCaps) ||
        rawPoolCaps.length > MAX_POOL_CAPABILITIES
    ) {
        return null;
    }
    const poolCapabilities: string[] = [];
    for (const cap of rawPoolCaps) {
        if (typeof cap !== "string" || cap.length === 0 || !isScrubbedSafeText(cap, MAX_POOL_CAPABILITY_LEN)) {
            return null;
        }
        poolCapabilities.push(cap);
    }

    const rawPrewarm = own(value, "prewarm");
    if (!isObj(rawPrewarm) || !hasExactClosedEnumerableKeys(rawPrewarm, ACCEL_PREWARM_KEYS)) {
        return null;
    }
    const pwStatus = own(rawPrewarm, "status");
    const pwAuth = own(rawPrewarm, "authorized");
    const pwEnabled = own(rawPrewarm, "enabled");
    const pwArmed = own(rawPrewarm, "armed");
    const pwReason = own(rawPrewarm, "reason");
    const pwLower = unitFloatOrNull(own(rawPrewarm, "lower_bound"));
    const pwFdr = unitFloatOrNull(own(rawPrewarm, "fdr_upper_bound"));
    const pwSupport = nonNegSafeInt(own(rawPrewarm, "support"));
    const pwSuccesses = nonNegSafeInt(own(rawPrewarm, "successes"));
    const pwFresh = nonNegSafeInt(own(rawPrewarm, "fresh_support"));
    const pwLease = own(rawPrewarm, "lease_state");
    const rawScopePrefix = own(rawPrewarm, "scope_sha256_prefix");
    if (
        typeof pwStatus !== "string" ||
        !ACCEL_PREWARM_STATUS_VALUES.has(pwStatus as AccelerationPrewarmStatus) ||
        typeof pwAuth !== "boolean" ||
        typeof pwEnabled !== "boolean" ||
        typeof pwArmed !== "boolean" ||
        !isScrubbedSafeText(pwReason, MAX_ACCEL_REASON_LEN) ||
        !pwLower.ok ||
        !pwFdr.ok ||
        pwSupport === null ||
        pwSuccesses === null ||
        pwFresh === null ||
        pwSuccesses > pwSupport ||
        pwFresh > pwSupport ||
        typeof pwLease !== "string" ||
        !ACCEL_PREWARM_LEASE_STATES.has(pwLease as AccelerationPrewarmLeaseState)
    ) {
        return null;
    }
    if (rawScopePrefix !== null && (typeof rawScopePrefix !== "string" || !LOWER_HEX_12_RE.test(rawScopePrefix))) {
        return null;
    }
    if (
        pwLower.value !== null &&
        pwFdr.value !== null &&
        Math.abs(pwLower.value + pwFdr.value - 1) > 1e-6
    ) {
        return null;
    }
    if (authorizedScopeOk !== pwAuth) {
        return null;
    }

    const rawScheduler = own(value, "scheduler");
    if (!isObj(rawScheduler) || !hasExactClosedEnumerableKeys(rawScheduler, ACCEL_SCHEDULER_KEYS)) {
        return null;
    }
    const routingTarget = own(rawScheduler, "routing_target");
    const fgTree2Target = own(rawScheduler, "foreground_tree2_target");
    const trainingGuard = own(rawScheduler, "training_active_guard");
    const breakerOpen = own(rawScheduler, "breaker_open");
    const pq2Crossover = parseAccelW2Crossover(own(rawScheduler, "w2_crossover_2048_pq2"));
    const q4Crossover = parseAccelW2Crossover(own(rawScheduler, "w2_crossover_2048_q4"));
    if (
        typeof routingTarget !== "string" ||
        !IGPU_SCHEDULE_PLACEMENTS.has(routingTarget as IgpuSchedulePlacement) ||
        typeof fgTree2Target !== "string" ||
        !IGPU_SCHEDULE_PLACEMENTS.has(fgTree2Target as IgpuSchedulePlacement) ||
        typeof trainingGuard !== "string" ||
        !ACCEL_TRAINING_GUARD_VALUES.has(trainingGuard as AccelerationTrainingActiveGuard) ||
        typeof breakerOpen !== "boolean" ||
        pq2Crossover === null ||
        q4Crossover === null
    ) {
        return null;
    }

    const rawPrepacker = own(value, "prepacker");
    if (!isObj(rawPrepacker) || !hasExactClosedEnumerableKeys(rawPrepacker, ACCEL_PREPACKER_KEYS)) {
        return null;
    }
    const ppStatus = own(rawPrepacker, "status");
    const ppDirty = nonNegSafeInt(own(rawPrepacker, "dirty_blocks"));
    const ppBlocks = nonNegSafeInt(own(rawPrepacker, "block_count"));
    const ppRatio = unitFloatOrNull(own(rawPrepacker, "clean_reuse_ratio"));
    const ppCold = nonNegSafeInt(own(rawPrepacker, "cold_reads"));
    const ppHot = nonNegSafeInt(own(rawPrepacker, "hot_reads"));
    const ppClosed = own(rawPrepacker, "link_domain_closed");
    if (
        typeof ppStatus !== "string" ||
        !PREPACKER_STATUS_VALUES.has(ppStatus as PrepackerStatusValue) ||
        ppDirty === null ||
        ppBlocks === null ||
        ppBlocks > 16 ||
        ppDirty > 16 ||
        ppDirty > ppBlocks ||
        !ppRatio.ok ||
        ppRatio.value === null ||
        ppCold === null ||
        ppHot === null ||
        typeof ppClosed !== "boolean"
    ) {
        return null;
    }

    if (!authorizedScopeOk) {
        if (
            pwStatus !== "unauthorized_scope" ||
            pwLease !== "masked" ||
            pwEnabled !== false ||
            pwArmed !== false ||
            pwLower.value !== null ||
            ppStatus !== "disabled" ||
            ppBlocks !== 0 ||
            ppDirty !== 0
        ) {
            return null;
        }
    }

    const rawSi = own(value, "sonder_inference");
    if (!isObj(rawSi) || !hasClosedEnumerableKeysWithOptional(rawSi, ACCEL_SI_KEYS, ACCEL_SI_ALLOWED_KEYS)) {
        return null;
    }
    const siAvailable = own(rawSi, "available");
    if (typeof siAvailable !== "boolean") {
        return null;
    }
    const rawSiW2 = own(rawSi, "w2_repack");
    let siW2: AccelerationSiW2Repack | null = null;
    if (rawSiW2 !== null) {
        siW2 = parseAccelSiW2Repack(rawSiW2);
        if (siW2 === null) {
            return null;
        }
    }
    const rawSiCplm = own(rawSi, "cplm");
    let siCplm: AccelerationSiCplm | null = null;
    if (rawSiCplm !== null) {
        siCplm = parseAccelSiCplm(rawSiCplm);
        if (siCplm === null) {
            return null;
        }
    }
    const rawSiSpec = own(rawSi, "speculative_distribution");
    let siSpec: AccelerationSiSpeculativeDistribution | null = null;
    if (rawSiSpec !== null) {
        siSpec = parseAccelSiSpecDist(rawSiSpec);
        if (siSpec === null) {
            return null;
        }
    }
    let siKvHintInspect: KvHintInspectReceipt | null = null;
    if (Object.hasOwn(rawSi, "kv_hint_inspect")) {
        const rawKvHint = own(rawSi, "kv_hint_inspect");
        if (rawKvHint !== null) {
            if (!pwAuth) {
                return null;
            }
            siKvHintInspect = parseKvHintInspectReceipt(rawKvHint);
            if (siKvHintInspect === null) {
                return null;
            }
        }
    }
    let siW2TierPlan: W2RepackPlanReceipt | null = null;
    if (Object.hasOwn(rawSi, "w2_tier_plan")) {
        const rawW2Plan = own(rawSi, "w2_tier_plan");
        if (rawW2Plan !== null) {
            siW2TierPlan = parseW2RepackPlanReceipt(rawW2Plan);
            if (siW2TierPlan === null) {
                return null;
            }
        }
    }

    return {
        schema: ACCELERATION_STATUS_SCHEMA,
        headline,
        authorizedScopeOk,
        prewarm: {
            status: pwStatus as AccelerationPrewarmStatus,
            authorized: pwAuth,
            enabled: pwEnabled,
            armed: pwArmed,
            reason: pwReason,
            lowerBound: pwLower.value,
            fdrUpperBound: pwFdr.value,
            support: pwSupport,
            successes: pwSuccesses,
            freshSupport: pwFresh,
            leaseState: pwLease as AccelerationPrewarmLeaseState,
            scopeSha256Prefix: rawScopePrefix,
        },
        scheduler: {
            routingTarget: routingTarget as IgpuSchedulePlacement,
            foregroundTree2Target: fgTree2Target as IgpuSchedulePlacement,
            trainingActiveGuard: trainingGuard as AccelerationTrainingActiveGuard,
            breakerOpen,
            w2Crossover2048Pq2: pq2Crossover,
            w2Crossover2048Q4: q4Crossover,
        },
        prepacker: {
            status: ppStatus as PrepackerStatusValue,
            dirtyBlocks: ppDirty,
            blockCount: ppBlocks,
            cleanReuseRatio: ppRatio.value,
            coldReads: ppCold,
            hotReads: ppHot,
            linkDomainClosed: ppClosed,
        },
        sonderInference: {
            available: siAvailable,
            w2Repack: siW2,
            cplm: siCplm,
            speculativeDistribution: siSpec,
            kvHintInspect: siKvHintInspect,
            w2TierPlan: siW2TierPlan,
        },
        npuDiagnostics,
        poolCapabilities,
    };
}

/**
 * Validates `runtime.acceleration.status` attributes in either wrapped form
 * (`{ acceleration_status: {...9 fields...} }`) or flat 9-field attributes.
 */
export function parseAccelerationStatusEnvelope(value: unknown): RuntimeAccelerationStatus | null {
    if (!isObj(value)) {
        return null;
    }
    const keys = Reflect.ownKeys(value);
    if (
        keys.length === 1 &&
        keys[0] === "acceleration_status" &&
        Object.prototype.propertyIsEnumerable.call(value, "acceleration_status")
    ) {
        return parseAccelerationStatus(own(value, "acceleration_status"));
    }
    return parseAccelerationStatus(value);
}

/** Closed `sonder.runtime.prediction_reprompt_status/1` diagnostic schema (Wave-15Q). */
export const PREDICTION_REPROMPT_STATUS_SCHEMA = "sonder.runtime.prediction_reprompt_status/1";

/** Closed `orrery_w2_repack_bundle_link_v1` bundle link schema (Wave-15Q). */
export const W2_REPACK_BUNDLE_LINK_SCHEMA = "orrery_w2_repack_bundle_link_v1";

export const PREDICTION_REPROMPT_STATUS_KEYS: ReadonlySet<string> = new Set([
    "schema",
    "headline",
    "authorized_scope_ok",
    "prediction",
    "kv_prefix_hook",
    "reprompt_hooks",
    "w2_bundle",
]);

const PREDICTION_REPROMPT_ALLOWED_KEYS: ReadonlySet<string> = new Set([
    ...PREDICTION_REPROMPT_STATUS_KEYS,
    "kv_hint_inspect",
    "w2_tier_plan",
]);

const PREDICTION_REPROMPT_PREDICTION_KEYS: ReadonlySet<string> = new Set([
    "status",
    "authorized",
    "p6_passive_enabled",
    "total_observations",
    "top1_hits",
    "top1_misses",
    "stale_revokes",
    "hit_rate",
    "p4_armed",
    "p4_wilson_lcb",
]);

const PREDICTION_REPROMPT_PREDICTION_STATUS_VALUES = new Set([
    "ok",
    "unauthorized_scope",
    "unbound",
    "disabled",
] as const);
export type PredictionRepromptPredictionStatus =
    | "ok"
    | "unauthorized_scope"
    | "unbound"
    | "disabled";

const PREDICTION_REPROMPT_KV_KEYS: ReadonlySet<string> = new Set([
    "status",
    "lease_state",
    "active_generation",
    "revocations_emitted",
    "revocations_http_200",
    "revocations_failed",
    "last_revoke_generation",
    "fdr_upper_bound",
    "scope_sha256_prefix",
]);

const PREDICTION_REPROMPT_KV_STATUS_VALUES = new Set([
    "ok",
    "unauthorized_scope",
    "unbound",
    "owner_thread_unavailable",
] as const);
export type PredictionRepromptKvStatus =
    | "ok"
    | "unauthorized_scope"
    | "unbound"
    | "owner_thread_unavailable";

const PREDICTION_REPROMPT_KV_LEASE_STATES = new Set([
    "pinned",
    "idle",
    "revoked",
    "masked",
] as const);
export type PredictionRepromptKvLeaseState = "pinned" | "idle" | "revoked" | "masked";

const PREDICTION_REPROMPT_HOOKS_KEYS: ReadonlySet<string> = new Set([
    "status",
    "active_watches",
    "pending_wakeups",
    "delivered_wakeups",
    "expired_watches",
    "task_dag_nodes",
    "recipe_count",
    "dispatched_hooks",
]);

const PREDICTION_REPROMPT_HOOKS_STATUS_VALUES = new Set([
    "ok",
    "unauthorized_scope",
    "unbound",
] as const);
export type PredictionRepromptHooksStatus = "ok" | "unauthorized_scope" | "unbound";

const W2_REPACK_BUNDLE_KEYS: ReadonlySet<string> = new Set([
    "status",
    "schema",
    "format",
    "blocks",
    "had32_groups",
    "wire_bytes",
    "execution_tier",
]);

const W2_REPACK_BUNDLE_STATUS_VALUES = new Set([
    "verified",
    "unlinked",
    "invalid",
    "unconfigured",
] as const);
export type W2RepackBundleStatusValue = "verified" | "unlinked" | "invalid" | "unconfigured";

const W2_REPACK_BUNDLE_FORMATS = new Set(["pq2_0", "q4_0"] as const);
export type W2RepackBundleFormat = "pq2_0" | "q4_0";

const W2_REPACK_BUNDLE_EXECUTION_TIERS = new Set(["CPU_CCD1_AVX2", "IGPU_RDNA2_AUX"] as const);
export type W2RepackBundleExecutionTier = "CPU_CCD1_AVX2" | "IGPU_RDNA2_AUX";

const MAX_REPROMPT_WATCHES = 64;
const W2_BUNDLE_IGPU_GROUP_FLOOR = 2048;

export interface W2RepackBundleStatus {
    status: W2RepackBundleStatusValue;
    schema: typeof W2_REPACK_BUNDLE_LINK_SCHEMA | null;
    format: W2RepackBundleFormat | null;
    blocks: number;
    had32Groups: number;
    wireBytes: number;
    executionTier: W2RepackBundleExecutionTier | null;
}

export interface PredictionRepromptPredictionView {
    status: PredictionRepromptPredictionStatus;
    authorized: boolean;
    p6PassiveEnabled: boolean;
    totalObservations: number;
    top1Hits: number;
    top1Misses: number;
    staleRevokes: number;
    hitRate: number | null;
    p4Armed: boolean;
    p4WilsonLcb: number | null;
}

export interface PredictionRepromptKvHookView {
    status: PredictionRepromptKvStatus;
    leaseState: PredictionRepromptKvLeaseState;
    activeGeneration: number;
    revocationsEmitted: number;
    revocationsHttp200: number;
    revocationsFailed: number;
    lastRevokeGeneration: number;
    fdrUpperBound: number | null;
    scopeSha256Prefix: string | null;
}

export interface PredictionRepromptHooksView {
    status: PredictionRepromptHooksStatus;
    activeWatches: number;
    pendingWakeups: number;
    deliveredWakeups: number;
    expiredWatches: number;
    taskDagNodes: number;
    recipeCount: number;
    dispatchedHooks: number;
}

/** Closed `sonder.inference.kv_prefix_inspect_receipt/1` diagnostic schema (Wave-15R). */
export const KV_PREFIX_INSPECT_RECEIPT_SCHEMA = "sonder.inference.kv_prefix_inspect_receipt/1";

/** Closed `sonder.inference.w2_repack_plan_receipt/1` diagnostic schema (Wave-15R). */
export const W2_REPACK_PLAN_RECEIPT_SCHEMA = "sonder.inference.w2_repack_plan_receipt/1";

const KV_PREFIX_INSPECT_REQUIRED_KEYS: ReadonlySet<string> = new Set([
    "schema",
    "found",
    "payload_bytes",
    "dft_state_blob_bytes",
    "mtp_pending_h_len",
    "token_count",
    "reuse_count",
    "soft_lease_active",
    "pin_count",
    "pinned_entries",
]);

const KV_PREFIX_INSPECT_ALLOWED_KEYS: ReadonlySet<string> = new Set([
    ...KV_PREFIX_INSPECT_REQUIRED_KEYS,
    "ok",
]);

const W2_REPACK_PLAN_REQUIRED_KEYS: ReadonlySet<string> = new Set([
    "schema",
    "format",
    "blocks",
    "had32_groups",
    "execution_tier",
    "meets_2048_floor",
    "igpu_isolated_verified",
    "training_active",
    "estimated_ccd1_us",
    "estimated_igpu_us",
    "reason",
]);

const W2_REPACK_PLAN_ALLOWED_KEYS: ReadonlySet<string> = new Set([
    ...W2_REPACK_PLAN_REQUIRED_KEYS,
    "ok",
]);

const MAX_DFT_STATE_BLOB_BYTES = 8 * 1024 * 1024;
const MAX_MTP_PENDING_H_LEN = 65536;
const MAX_W2_PLAN_BLOCKS = 16_777_216;
const W2_PLAN_REASON_RE = /^[a-z0-9_]{1,64}$/;

export interface KvHintInspectReceipt {
    schema: typeof KV_PREFIX_INSPECT_RECEIPT_SCHEMA;
    found: boolean;
    payloadBytes: number;
    dftStateBlobBytes: number;
    mtpPendingHLen: number;
    tokenCount: number;
    reuseCount: number;
    softLeaseActive: boolean;
    pinCount: number;
    pinnedEntries: number;
    ok?: true;
}

export interface W2RepackPlanReceipt {
    schema: typeof W2_REPACK_PLAN_RECEIPT_SCHEMA;
    format: W2RepackBundleFormat;
    blocks: number;
    had32Groups: number;
    executionTier: W2RepackBundleExecutionTier;
    meets2048Floor: boolean;
    igpuIsolatedVerified: boolean;
    trainingActive: boolean;
    estimatedCcd1Us: number;
    estimatedIgpuUs: number;
    reason: string;
    ok?: true;
}

/**
 * Closed-key validator for `sonder.inference.kv_prefix_inspect_receipt/1` payloads.
 * Uses `Reflect.ownKeys` + enumerable checks so Symbol keys, non-enumerable own
 * keys, unknown keys, and prototype-pollution keys are rejected fail-closed.
 * Permits optional `"ok": true` (any other `"ok"` value fails closed).
 */
export function parseKvHintInspectReceipt(value: unknown): KvHintInspectReceipt | null {
    if (!isObj(value) || !hasClosedEnumerableKeysWithOptional(value, KV_PREFIX_INSPECT_REQUIRED_KEYS, KV_PREFIX_INSPECT_ALLOWED_KEYS)) {
        return null;
    }
    if (own(value, "schema") !== KV_PREFIX_INSPECT_RECEIPT_SCHEMA) {
        return null;
    }
    const hasOk = Object.hasOwn(value, "ok");
    if (hasOk && own(value, "ok") !== true) {
        return null;
    }
    const found = own(value, "found");
    const softLeaseActive = own(value, "soft_lease_active");
    const payloadBytes = nonNegSafeInt(own(value, "payload_bytes"));
    const dftStateBlobBytes = nonNegSafeInt(own(value, "dft_state_blob_bytes"));
    const mtpPendingHLen = nonNegSafeInt(own(value, "mtp_pending_h_len"));
    const tokenCount = nonNegSafeInt(own(value, "token_count"));
    const reuseCount = nonNegSafeInt(own(value, "reuse_count"));
    const pinCount = nonNegSafeInt(own(value, "pin_count"));
    const pinnedEntries = nonNegSafeInt(own(value, "pinned_entries"));
    if (
        typeof found !== "boolean" ||
        typeof softLeaseActive !== "boolean" ||
        payloadBytes === null ||
        dftStateBlobBytes === null ||
        mtpPendingHLen === null ||
        tokenCount === null ||
        reuseCount === null ||
        pinCount === null ||
        pinnedEntries === null
    ) {
        return null;
    }
    if (dftStateBlobBytes > MAX_DFT_STATE_BLOB_BYTES || mtpPendingHLen > MAX_MTP_PENDING_H_LEN) {
        return null;
    }
    const combinedStateBytes = dftStateBlobBytes + mtpPendingHLen * 4;
    if (!Number.isSafeInteger(combinedStateBytes) || combinedStateBytes > payloadBytes) {
        return null;
    }
    if (
        !found &&
        (payloadBytes !== 0 ||
            dftStateBlobBytes !== 0 ||
            mtpPendingHLen !== 0 ||
            tokenCount !== 0 ||
            reuseCount !== 0 ||
            pinCount !== 0 ||
            softLeaseActive !== false)
    ) {
        return null;
    }
    return {
        schema: KV_PREFIX_INSPECT_RECEIPT_SCHEMA,
        found,
        payloadBytes,
        dftStateBlobBytes,
        mtpPendingHLen,
        tokenCount,
        reuseCount,
        softLeaseActive,
        pinCount,
        pinnedEntries,
        ...(hasOk ? { ok: true as const } : {}),
    };
}

/**
 * Validates `kv.prefix.inspect` event attributes in either wrapped form
 * (`{ kv_hint_inspect: {...} }`) or flat receipt attributes.
 */
export function parseKvHintInspectReceiptEnvelope(value: unknown): KvHintInspectReceipt | null {
    if (!isObj(value)) {
        return null;
    }
    const keys = Reflect.ownKeys(value);
    if (
        keys.length === 1 &&
        keys[0] === "kv_hint_inspect" &&
        Object.prototype.propertyIsEnumerable.call(value, "kv_hint_inspect")
    ) {
        return parseKvHintInspectReceipt(own(value, "kv_hint_inspect"));
    }
    return parseKvHintInspectReceipt(value);
}

/**
 * Closed-key validator for `sonder.inference.w2_repack_plan_receipt/1` payloads.
 * Uses `Reflect.ownKeys` + enumerable checks so Symbol keys, non-enumerable own
 * keys, unknown keys, and prototype-pollution keys are rejected fail-closed.
 * Permits optional `"ok": true` (any other `"ok"` value fails closed).
 */
export function parseW2RepackPlanReceipt(value: unknown): W2RepackPlanReceipt | null {
    if (!isObj(value) || !hasClosedEnumerableKeysWithOptional(value, W2_REPACK_PLAN_REQUIRED_KEYS, W2_REPACK_PLAN_ALLOWED_KEYS)) {
        return null;
    }
    if (own(value, "schema") !== W2_REPACK_PLAN_RECEIPT_SCHEMA) {
        return null;
    }
    const hasOk = Object.hasOwn(value, "ok");
    if (hasOk && own(value, "ok") !== true) {
        return null;
    }
    const format = own(value, "format");
    const blocks = nonNegSafeInt(own(value, "blocks"));
    const had32Groups = nonNegSafeInt(own(value, "had32_groups"));
    const executionTier = own(value, "execution_tier");
    const meets2048Floor = own(value, "meets_2048_floor");
    const igpuIsolatedVerified = own(value, "igpu_isolated_verified");
    const trainingActive = own(value, "training_active");
    const rawCcd1Us = own(value, "estimated_ccd1_us");
    const rawIgpuUs = own(value, "estimated_igpu_us");
    const reason = own(value, "reason");
    if (
        typeof format !== "string" ||
        !W2_REPACK_BUNDLE_FORMATS.has(format as W2RepackBundleFormat) ||
        blocks === null ||
        blocks > MAX_W2_PLAN_BLOCKS ||
        had32Groups === null ||
        typeof executionTier !== "string" ||
        !W2_REPACK_BUNDLE_EXECUTION_TIERS.has(executionTier as W2RepackBundleExecutionTier) ||
        typeof meets2048Floor !== "boolean" ||
        typeof igpuIsolatedVerified !== "boolean" ||
        typeof trainingActive !== "boolean" ||
        typeof rawCcd1Us !== "number" ||
        !Number.isFinite(rawCcd1Us) ||
        rawCcd1Us < 0 ||
        typeof rawIgpuUs !== "number" ||
        !Number.isFinite(rawIgpuUs) ||
        rawIgpuUs < 0 ||
        typeof reason !== "string" ||
        !W2_PLAN_REASON_RE.test(reason) ||
        !isScrubbedSafeText(reason, 64)
    ) {
        return null;
    }
    const expectedGroups = format === "pq2_0" ? blocks * 4 : blocks;
    if (!Number.isSafeInteger(expectedGroups) || had32Groups !== expectedGroups) {
        return null;
    }
    if (meets2048Floor !== (had32Groups >= W2_BUNDLE_IGPU_GROUP_FLOOR)) {
        return null;
    }
    if ((trainingActive || !meets2048Floor || !igpuIsolatedVerified) && executionTier !== "CPU_CCD1_AVX2") {
        return null;
    }
    return {
        schema: W2_REPACK_PLAN_RECEIPT_SCHEMA,
        format: format as W2RepackBundleFormat,
        blocks,
        had32Groups,
        executionTier: executionTier as W2RepackBundleExecutionTier,
        meets2048Floor,
        igpuIsolatedVerified,
        trainingActive,
        estimatedCcd1Us: rawCcd1Us === 0 ? 0 : rawCcd1Us,
        estimatedIgpuUs: rawIgpuUs === 0 ? 0 : rawIgpuUs,
        reason,
        ...(hasOk ? { ok: true as const } : {}),
    };
}

/**
 * Validates `w2.repack.plan` event attributes in either wrapped form
 * (`{ w2_tier_plan: {...} }`) or flat receipt attributes.
 */
export function parseW2RepackPlanReceiptEnvelope(value: unknown): W2RepackPlanReceipt | null {
    if (!isObj(value)) {
        return null;
    }
    const keys = Reflect.ownKeys(value);
    if (
        keys.length === 1 &&
        keys[0] === "w2_tier_plan" &&
        Object.prototype.propertyIsEnumerable.call(value, "w2_tier_plan")
    ) {
        return parseW2RepackPlanReceipt(own(value, "w2_tier_plan"));
    }
    return parseW2RepackPlanReceipt(value);
}

export interface PredictionRepromptStatus {
    schema: typeof PREDICTION_REPROMPT_STATUS_SCHEMA;
    headline: string;
    authorizedScopeOk: boolean;
    prediction: PredictionRepromptPredictionView;
    kvPrefixHook: PredictionRepromptKvHookView;
    repromptHooks: PredictionRepromptHooksView;
    w2Bundle: W2RepackBundleStatus | null;
    kvHintInspect: KvHintInspectReceipt | null;
    w2TierPlan: W2RepackPlanReceipt | null;
}

/**
 * Closed 7-key validator for deployable `orrery_w2_repack_bundle_link_v1` status.
 * Rejects Symbol own keys, non-enumerable own keys, missing/extra keys, mismatched
 * `pq2_0`/`q4_0` group/wire-byte arithmetic, and `IGPU_RDNA2_AUX` below 2,048 groups.
 */
export function parseW2RepackBundleStatus(value: unknown): W2RepackBundleStatus | null {
    if (!isObj(value) || !hasExactClosedEnumerableKeys(value, W2_REPACK_BUNDLE_KEYS)) {
        return null;
    }
    const status = own(value, "status");
    const rawSchema = own(value, "schema");
    const rawFormat = own(value, "format");
    const blocks = nonNegSafeInt(own(value, "blocks"));
    const had32Groups = nonNegSafeInt(own(value, "had32_groups"));
    const wireBytes = nonNegSafeInt(own(value, "wire_bytes"));
    const rawTier = own(value, "execution_tier");

    if (
        typeof status !== "string" ||
        !W2_REPACK_BUNDLE_STATUS_VALUES.has(status as W2RepackBundleStatusValue) ||
        blocks === null ||
        had32Groups === null ||
        wireBytes === null
    ) {
        return null;
    }
    let schema: typeof W2_REPACK_BUNDLE_LINK_SCHEMA | null = null;
    if (rawSchema !== null) {
        if (rawSchema !== W2_REPACK_BUNDLE_LINK_SCHEMA) {
            return null;
        }
        schema = W2_REPACK_BUNDLE_LINK_SCHEMA;
    }
    let format: W2RepackBundleFormat | null = null;
    if (rawFormat !== null) {
        if (typeof rawFormat !== "string" || !W2_REPACK_BUNDLE_FORMATS.has(rawFormat as W2RepackBundleFormat)) {
            return null;
        }
        format = rawFormat as W2RepackBundleFormat;
    }
    let executionTier: W2RepackBundleExecutionTier | null = null;
    if (rawTier !== null) {
        if (typeof rawTier !== "string" || !W2_REPACK_BUNDLE_EXECUTION_TIERS.has(rawTier as W2RepackBundleExecutionTier)) {
            return null;
        }
        executionTier = rawTier as W2RepackBundleExecutionTier;
    }

    if (status === "verified") {
        if (schema !== W2_REPACK_BUNDLE_LINK_SCHEMA || format === null || executionTier === null) {
            return null;
        }
        const expectedGroups = format === "pq2_0" ? blocks * 4 : blocks;
        const expectedBytes = format === "pq2_0" ? blocks * 34 : blocks * 18;
        if (
            !Number.isSafeInteger(expectedGroups) ||
            !Number.isSafeInteger(expectedBytes) ||
            had32Groups !== expectedGroups ||
            wireBytes !== expectedBytes
        ) {
            return null;
        }
        if (had32Groups < W2_BUNDLE_IGPU_GROUP_FLOOR && executionTier !== "CPU_CCD1_AVX2") {
            return null;
        }
    } else if (had32Groups < W2_BUNDLE_IGPU_GROUP_FLOOR && executionTier === "IGPU_RDNA2_AUX") {
        return null;
    }

    return {
        status: status as W2RepackBundleStatusValue,
        schema,
        format,
        blocks,
        had32Groups,
        wireBytes,
        executionTier,
    };
}

/**
 * Closed validator for content-free `sonder.runtime.prediction_reprompt_status/1` payloads.
 * Uses `Reflect.ownKeys` + enumerable checks at every object level so Symbol keys,
 * non-enumerable own keys, missing keys, and extra keys are rejected fail-closed.
 */
export function parsePredictionRepromptStatus(value: unknown): PredictionRepromptStatus | null {
    if (!isObj(value) || !hasClosedEnumerableKeysWithOptional(value, PREDICTION_REPROMPT_STATUS_KEYS, PREDICTION_REPROMPT_ALLOWED_KEYS)) {
        return null;
    }
    if (own(value, "schema") !== PREDICTION_REPROMPT_STATUS_SCHEMA) {
        return null;
    }
    const headline = own(value, "headline");
    const authorizedScopeOk = own(value, "authorized_scope_ok");
    if (!isScrubbedSafeText(headline, MAX_ACCEL_HEADLINE_LEN) || typeof authorizedScopeOk !== "boolean") {
        return null;
    }

    const rawPrediction = own(value, "prediction");
    if (!isObj(rawPrediction) || !hasExactClosedEnumerableKeys(rawPrediction, PREDICTION_REPROMPT_PREDICTION_KEYS)) {
        return null;
    }
    const predStatus = own(rawPrediction, "status");
    const predAuthorized = own(rawPrediction, "authorized");
    const predP6Enabled = own(rawPrediction, "p6_passive_enabled");
    const predTotal = nonNegSafeInt(own(rawPrediction, "total_observations"));
    const predHits = nonNegSafeInt(own(rawPrediction, "top1_hits"));
    const predMisses = nonNegSafeInt(own(rawPrediction, "top1_misses"));
    const predStaleRevokes = nonNegSafeInt(own(rawPrediction, "stale_revokes"));
    const predHitRate = unitFloatOrNull(own(rawPrediction, "hit_rate"));
    const predP4Armed = own(rawPrediction, "p4_armed");
    const predWilsonLcb = unitFloatOrNull(own(rawPrediction, "p4_wilson_lcb"));
    if (
        typeof predStatus !== "string" ||
        !PREDICTION_REPROMPT_PREDICTION_STATUS_VALUES.has(predStatus as PredictionRepromptPredictionStatus) ||
        typeof predAuthorized !== "boolean" ||
        predAuthorized !== authorizedScopeOk ||
        typeof predP6Enabled !== "boolean" ||
        predTotal === null ||
        predHits === null ||
        predMisses === null ||
        predStaleRevokes === null ||
        predHits > predTotal ||
        predMisses > predTotal - predHits ||
        !predHitRate.ok ||
        typeof predP4Armed !== "boolean" ||
        !predWilsonLcb.ok
    ) {
        return null;
    }
    if (predTotal === 0 ? predHitRate.value !== null : predHitRate.value === null) {
        return null;
    }

    const rawKv = own(value, "kv_prefix_hook");
    if (!isObj(rawKv) || !hasExactClosedEnumerableKeys(rawKv, PREDICTION_REPROMPT_KV_KEYS)) {
        return null;
    }
    const kvStatus = own(rawKv, "status");
    const kvLeaseState = own(rawKv, "lease_state");
    const kvActiveGen = nonNegSafeInt(own(rawKv, "active_generation"));
    const kvEmitted = nonNegSafeInt(own(rawKv, "revocations_emitted"));
    const kvHttp200 = nonNegSafeInt(own(rawKv, "revocations_http_200"));
    const kvFailed = nonNegSafeInt(own(rawKv, "revocations_failed"));
    const kvLastRevokeGen = nonNegSafeInt(own(rawKv, "last_revoke_generation"));
    const kvFdr = unitFloatOrNull(own(rawKv, "fdr_upper_bound"));
    const rawScopePrefix = own(rawKv, "scope_sha256_prefix");
    if (
        typeof kvStatus !== "string" ||
        !PREDICTION_REPROMPT_KV_STATUS_VALUES.has(kvStatus as PredictionRepromptKvStatus) ||
        typeof kvLeaseState !== "string" ||
        !PREDICTION_REPROMPT_KV_LEASE_STATES.has(kvLeaseState as PredictionRepromptKvLeaseState) ||
        (authorizedScopeOk ? kvLeaseState === "masked" : kvLeaseState !== "masked") ||
        kvActiveGen === null ||
        kvEmitted === null ||
        kvHttp200 === null ||
        kvFailed === null ||
        kvLastRevokeGen === null ||
        kvHttp200 > kvEmitted ||
        kvFailed > kvEmitted - kvHttp200 ||
        (kvEmitted === 0 ? kvLastRevokeGen !== 0 : kvLastRevokeGen < 1) ||
        !kvFdr.ok
    ) {
        return null;
    }
    if (rawScopePrefix !== null && (typeof rawScopePrefix !== "string" || !LOWER_HEX_12_RE.test(rawScopePrefix))) {
        return null;
    }
    if (
        predWilsonLcb.value !== null &&
        kvFdr.value !== null &&
        Math.abs(predWilsonLcb.value + kvFdr.value - 1) > 1e-6
    ) {
        return null;
    }

    const rawHooks = own(value, "reprompt_hooks");
    if (!isObj(rawHooks) || !hasExactClosedEnumerableKeys(rawHooks, PREDICTION_REPROMPT_HOOKS_KEYS)) {
        return null;
    }
    const rhStatus = own(rawHooks, "status");
    const rhActiveWatches = nonNegSafeInt(own(rawHooks, "active_watches"));
    const rhPendingWakeups = nonNegSafeInt(own(rawHooks, "pending_wakeups"));
    const rhDeliveredWakeups = nonNegSafeInt(own(rawHooks, "delivered_wakeups"));
    const rhExpiredWatches = nonNegSafeInt(own(rawHooks, "expired_watches"));
    const rhTaskDagNodes = nonNegSafeInt(own(rawHooks, "task_dag_nodes"));
    const rhRecipeCount = nonNegSafeInt(own(rawHooks, "recipe_count"));
    const rhDispatchedHooks = nonNegSafeInt(own(rawHooks, "dispatched_hooks"));
    if (
        typeof rhStatus !== "string" ||
        !PREDICTION_REPROMPT_HOOKS_STATUS_VALUES.has(rhStatus as PredictionRepromptHooksStatus) ||
        rhActiveWatches === null ||
        rhActiveWatches > MAX_REPROMPT_WATCHES ||
        rhPendingWakeups === null ||
        rhPendingWakeups > MAX_REPROMPT_WATCHES ||
        rhDeliveredWakeups === null ||
        rhExpiredWatches === null ||
        rhTaskDagNodes === null ||
        rhRecipeCount === null ||
        rhDispatchedHooks === null
    ) {
        return null;
    }

    if (authorizedScopeOk) {
        if (
            predStatus === "unauthorized_scope" ||
            kvStatus === "unauthorized_scope" ||
            rhStatus === "unauthorized_scope"
        ) {
            return null;
        }
    } else {
        if (
            predStatus !== "unauthorized_scope" ||
            predP6Enabled !== false ||
            predTotal !== 0 ||
            predHits !== 0 ||
            predMisses !== 0 ||
            predStaleRevokes !== 0 ||
            predHitRate.value !== null ||
            predP4Armed !== false ||
            predWilsonLcb.value !== null ||
            kvStatus !== "unauthorized_scope" ||
            kvLeaseState !== "masked" ||
            kvActiveGen !== 0 ||
            kvEmitted !== 0 ||
            kvHttp200 !== 0 ||
            kvFailed !== 0 ||
            kvLastRevokeGen !== 0 ||
            kvFdr.value !== null ||
            rawScopePrefix !== null ||
            rhStatus !== "unauthorized_scope" ||
            rhActiveWatches !== 0 ||
            rhPendingWakeups !== 0 ||
            rhDeliveredWakeups !== 0 ||
            rhExpiredWatches !== 0 ||
            rhTaskDagNodes !== 0 ||
            rhRecipeCount !== 0 ||
            rhDispatchedHooks !== 0
        ) {
            return null;
        }
    }

    const rawW2Bundle = own(value, "w2_bundle");
    let w2Bundle: W2RepackBundleStatus | null = null;
    if (rawW2Bundle !== null) {
        w2Bundle = parseW2RepackBundleStatus(rawW2Bundle);
        if (w2Bundle === null) {
            return null;
        }
    }

    let kvHintInspect: KvHintInspectReceipt | null = null;
    if (Object.hasOwn(value, "kv_hint_inspect")) {
        const rawKvHint = own(value, "kv_hint_inspect");
        if (rawKvHint !== null) {
            if (!authorizedScopeOk) {
                return null;
            }
            kvHintInspect = parseKvHintInspectReceipt(rawKvHint);
            if (kvHintInspect === null) {
                return null;
            }
        }
    }

    let w2TierPlan: W2RepackPlanReceipt | null = null;
    if (Object.hasOwn(value, "w2_tier_plan")) {
        const rawW2TierPlan = own(value, "w2_tier_plan");
        if (rawW2TierPlan !== null) {
            w2TierPlan = parseW2RepackPlanReceipt(rawW2TierPlan);
            if (w2TierPlan === null) {
                return null;
            }
        }
    }

    return {
        schema: PREDICTION_REPROMPT_STATUS_SCHEMA,
        headline,
        authorizedScopeOk,
        prediction: {
            status: predStatus as PredictionRepromptPredictionStatus,
            authorized: predAuthorized,
            p6PassiveEnabled: predP6Enabled,
            totalObservations: predTotal,
            top1Hits: predHits,
            top1Misses: predMisses,
            staleRevokes: predStaleRevokes,
            hitRate: predHitRate.value,
            p4Armed: predP4Armed,
            p4WilsonLcb: predWilsonLcb.value,
        },
        kvPrefixHook: {
            status: kvStatus as PredictionRepromptKvStatus,
            leaseState: kvLeaseState as PredictionRepromptKvLeaseState,
            activeGeneration: kvActiveGen,
            revocationsEmitted: kvEmitted,
            revocationsHttp200: kvHttp200,
            revocationsFailed: kvFailed,
            lastRevokeGeneration: kvLastRevokeGen,
            fdrUpperBound: kvFdr.value,
            scopeSha256Prefix: rawScopePrefix,
        },
        repromptHooks: {
            status: rhStatus as PredictionRepromptHooksStatus,
            activeWatches: rhActiveWatches,
            pendingWakeups: rhPendingWakeups,
            deliveredWakeups: rhDeliveredWakeups,
            expiredWatches: rhExpiredWatches,
            taskDagNodes: rhTaskDagNodes,
            recipeCount: rhRecipeCount,
            dispatchedHooks: rhDispatchedHooks,
        },
        w2Bundle,
        kvHintInspect,
        w2TierPlan,
    };
}

/**
 * Validates `runtime.prediction_reprompt.status` attributes in either wrapped form
 * (`{ prediction_reprompt_status: {...7 fields...} }`) or flat 7-field attributes.
 */
export function parsePredictionRepromptEnvelope(value: unknown): PredictionRepromptStatus | null {
    if (!isObj(value)) {
        return null;
    }
    const keys = Reflect.ownKeys(value);
    if (
        keys.length === 1 &&
        keys[0] === "prediction_reprompt_status" &&
        Object.prototype.propertyIsEnumerable.call(value, "prediction_reprompt_status")
    ) {
        return parsePredictionRepromptStatus(own(value, "prediction_reprompt_status"));
    }
    return parsePredictionRepromptStatus(value);
}
