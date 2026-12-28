/**
 * Optional producer health and node documents (Sonder-Inference
 * `GET /v1/sonder/health` and `GET /v1/sonder/node`, named by discovery
 * `links.health` and `links.node`).
 *
 * Reads backend capabilities, model lists, telemetry level, per-GPU inventory
 * (`gpus[]`), hybrid GPU pool summaries (`gpu_pool`, `combined_gpu_vram_mib`),
 * and node capabilities. Everything else is ignored.
 *
 * Security rules:
 * - Same-origin against the discovery URL (cross-origin links are refused).
 * - Endpoint policy enforced (no credentials or token query params; plain
 *   http:// only on loopback).
 * - `/v1/sonder/node` additionally enforces a strict loopback / private-host
 *   SSRF guard (allowing loopback, RFC 1918 private IPv4, RFC 4193 IPv6 ULA,
 *   and `.local` / `.home.arpa` LAN names; rejecting cloud metadata
 *   `169.254.0.0/16`, link-local `fe80::/10`, IPv4-mapped IPv6 bypasses, and
 *   public IPs/domains).
 * - Redirects are refused, credentials are omitted, bodies are byte-capped,
 *   and failures are silent.
 */
import {
    ACCELERATION_STATUS_SCHEMA,
    IGPU_SCHEDULE_PLAN_PROTOCOL,
    KV_PREFIX_INSPECT_RECEIPT_SCHEMA,
    MOE_ROUTING_TELEMETRY_SCHEMA,
    PREDICTION_REPROMPT_STATUS_SCHEMA,
    TASK_SCHEDULE_SUMMARY_SCHEMA,
    TREE2_BUDGET_SCHEMA,
    TREE2_DRAFT_SCHEMA,
    TREE2_LAZY_PREGATE_SCHEMA,
    W2_REPACK_BUNDLE_LINK_SCHEMA,
    W2_REPACK_PLAN_RECEIPT_SCHEMA,
    isLowerSha256Hex,
    parseAccelerationStatus,
    parseAccelerationStatusEnvelope,
    parseFusedQ8LmHeadDiagnostics,
    parseIgpuSchedulePlan,
    parseKvHintInspectReceipt,
    parseKvHintInspectReceiptEnvelope,
    parseKvRotation,
    parseLastPrefixCheckpointEvent,
    parseLazyTree2Diagnostics,
    parsePredictionRepromptEnvelope,
    parsePredictionRepromptStatus,
    parsePrefixCoalescerDiagnostics,
    parseTaskScheduleSummary,
    parseTreeDraftVerifyDiagnostics,
    parseW2RepackBundleStatus,
    parseW2RepackPlanReceipt,
    parseW2RepackPlanReceiptEnvelope,
    readDevicePolicy,
    readPreemptionVictimAction,
    readRichgateSchema,
    readSpecSuspendReason,
    readTree2BudgetSchema,
    readTree2DraftSchema,
    readTree2LazySchema,
    scrubDiagnosticReason,
    type DevicePolicy,
    type HealthFusedQ8LmHeadDiagnostics,
    type HealthLazyTree2Counters,
    type HealthPrefixCoalescerDiagnostics,
    type HealthTreeDraftVerifyDiagnostics,
    type IgpuSchedulePlan,
    type KvHintInspectReceipt,
    type KvRotationDiagnostics,
    type LastPrefixCheckpointEvent,
    type PredictionRepromptStatus,
    type PreemptionVictimAction,
    type RichgateSchema,
    type RuntimeAccelerationStatus,
    type TaskScheduleSummary,
    type Tree2BudgetSchema,
    type Tree2DraftSchema,
    type Tree2LazySchema,
    type W2RepackBundleStatus,
    type W2RepackPlanReceipt,
} from "./diagnosticsSchemas";
import { readBoundedText } from "./discovery";
import { endpointPolicyViolation } from "./endpoint";
import {
    parseNpuWarmup,
    type HealthNpuWarmup,
    type NpuWarmupErrorCategory,
    type NpuWarmupState,
    type NpuWarmupTarget,
} from "./npuWarmup";
import { NO_CREDENTIALS, NO_REDIRECTS, isRedirect, type FetchLike } from "./transports";

export {
    ACCELERATION_STATUS_SCHEMA,
    IGPU_SCHEDULE_PLAN_PROTOCOL,
    KV_PREFIX_INSPECT_RECEIPT_SCHEMA,
    MOE_ROUTING_TELEMETRY_SCHEMA,
    PREDICTION_REPROMPT_STATUS_SCHEMA,
    TASK_SCHEDULE_SUMMARY_SCHEMA,
    TREE2_BUDGET_SCHEMA,
    TREE2_DRAFT_SCHEMA,
    TREE2_LAZY_PREGATE_SCHEMA,
    W2_REPACK_BUNDLE_LINK_SCHEMA,
    W2_REPACK_PLAN_RECEIPT_SCHEMA,
    parseAccelerationStatus,
    parseAccelerationStatusEnvelope,
    parseFusedQ8LmHeadDiagnostics,
    parseIgpuSchedulePlan,
    parseKvHintInspectReceipt,
    parseKvHintInspectReceiptEnvelope,
    parseKvRotation,
    parseLastPrefixCheckpointEvent,
    parseLazyTree2Diagnostics,
    parseNpuWarmup,
    parsePredictionRepromptEnvelope,
    parsePredictionRepromptStatus,
    parsePrefixCoalescerDiagnostics,
    parseTaskScheduleSummary,
    parseTreeDraftVerifyDiagnostics,
    parseW2RepackBundleStatus,
    parseW2RepackPlanReceipt,
    parseW2RepackPlanReceiptEnvelope,
    readDevicePolicy,
    readPreemptionVictimAction,
    readRichgateSchema,
    readSpecSuspendReason,
    readTree2BudgetSchema,
    readTree2DraftSchema,
    readTree2LazySchema,
    scrubDiagnosticReason,
    type DevicePolicy,
    type HealthFusedQ8LmHeadDiagnostics,
    type HealthLazyTree2Counters,
    type HealthNpuWarmup,
    type HealthPrefixCoalescerDiagnostics,
    type HealthTreeDraftVerifyDiagnostics,
    type IgpuSchedulePlan,
    type KvHintInspectReceipt,
    type KvRotationDiagnostics,
    type LastPrefixCheckpointEvent,
    type NpuWarmupErrorCategory,
    type NpuWarmupState,
    type NpuWarmupTarget,
    type PredictionRepromptStatus,
    type PreemptionVictimAction,
    type RichgateSchema,
    type RuntimeAccelerationStatus,
    type TaskScheduleSummary,
    type Tree2BudgetSchema,
    type Tree2DraftSchema,
    type Tree2LazySchema,
    type W2RepackBundleStatus,
    type W2RepackPlanReceipt,
};

export interface HealthCplmDiagnostics {
    lexReceiptSha256: string | null;
    totalTouchedVocab: number | null;
    maxTouchedVocab: number | null;
    lastTouchedVocab: number | null;
    richgateActive?: boolean | null;
    richgateSchema?: RichgateSchema | null;
    /** Validated strict 64-char lowercase hex SHA-256 digest of the active richgate receipt. */
    richgateSha256?: string | null;
    tree2DraftActive?: boolean | null;
    tree2DraftSchema?: Tree2DraftSchema | null;
    /** Validated strict un-trimmed 64-char lowercase hex SHA-256 digest of the TREE2 draft gate. */
    tree2DraftSha256?: string | null;
    tree2BudgetActive?: boolean | null;
    tree2BudgetSchema?: Tree2BudgetSchema | null;
    /** Validated strict un-trimmed 64-char lowercase hex SHA-256 digest of the TREE2 budget controller. */
    tree2BudgetSha256?: string | null;
    tree2LazyActive?: boolean | null;
    tree2LazySchema?: Tree2LazySchema | null;
    /** Validated strict un-trimmed 64-char lowercase hex SHA-256 digest of the TREE2 lazy pre-gate. */
    tree2LazySha256?: string | null;
    /** Optional SI Wave-15T CPLM Q8 projection byte footprint (`cplm.q8_projection_bytes`). */
    q8ProjectionBytes?: number | null;
    /** Optional SI Wave-15W CPLM pointer key table byte cap (`cplm.max_pointer_key_bytes`). */
    maxPointerKeyBytes?: number | null;
    /** Optional SI Wave-15W CPLM resident payload byte footprint (`cplm.resident_payload_bytes`). */
    residentPayloadBytes?: number | null;
}

export interface HealthMoeTopExpert {
    expertId: number;
    activations: number | null;
    hits: number | null;
    misses: number | null;
    overestimateError: number | null;
    share: number | null;
}

export interface HealthMoeLayerTelemetry {
    layerId: number;
    totalRoutes: number | null;
    hits: number | null;
    misses: number | null;
    transferBytes: number | null;
    transferWaitMs: number | null;
    trackedExperts: number | null;
    tableEvictions: number | null;
    topExperts: HealthMoeTopExpert[];
}

export interface HealthMoeRoutingTelemetry {
    schema: typeof MOE_ROUTING_TELEMETRY_SCHEMA;
    offloadActive: boolean;
    totalRoutes: number | null;
    expertHits: number | null;
    expertMisses: number | null;
    transferCount: number | null;
    transferBytes: number | null;
    droppedLayerObservations: number | null;
    trackedLayers: number | null;
    maxLayers: number | null;
    maxExpertsPerLayer: number | null;
    hitRate: number | null;
    transferWaitMs: number | null;
    maxTransferWaitMs: number | null;
    truncated?: boolean;
    omittedLayers?: number | null;
    omittedExperts?: number | null;
    layers: HealthMoeLayerTelemetry[];
}

export interface HealthBackendPreemptionDiagnostics {
    activePreemptions: number | null;
    preemptionSpills: number | null;
    preemptionRecomputes: number | null;
    completedPreemptions?: number | null;
    preemptionBudgetExceeded: number | null;
    preemptionRequeueLimitHits: number | null;
    preemptionProtectedBypasses: number | null;
    lastPreemptionRecomputeCostUs: number | null;
    lastPreemptionSpillCostUs: number | null;
    lastPreemptionUsedSpill: boolean | null;
    lastVictimAction?: PreemptionVictimAction;
}

/** Closed read-only snapshot from SI `SuffixMatcher.cost_stats` (Wave-15K / lane07 orphan #13). */
export interface HealthSuffixCostDiagnostics {
    baselineMsPerTok: number | null;
    suffixMsPerTok: number | null;
    baselineSamples: number;
    suffixSamples: number;
    regressionCount: number;
    costPaused: boolean;
    /** Cumulative compactions in the latest matcher snapshot, when reported. */
    sessionRingCompactions?: number;
}

/** Closed read-only snapshot from SI `DeviceHealthTracker.GetDeviceState` (Wave-15K / lane07 orphan #5). */
export interface HealthDeviceHealthSnapshot {
    device: string;
    healthy: boolean;
    reason: string | null;
    rawStatus: number | null;
    faultCount: number;
    overflowLatched?: boolean;
}

export interface HealthDynamicKvCapacity {
    budgetBytes: number | null;
    blockSizeTokens: number | null;
    totalBlocks: number | null;
    usedBlocks: number | null;
    freeBlocks: number | null;
    overBudgetBlocks: number | null;
    resizeCount: number | null;
}

export interface HealthResidency {
    dynamicKvCapacity: HealthDynamicKvCapacity | null;
}

export interface HealthSwaRollbackDiagnostics {
    rollbackChecks: number | null;
    rollbackRejections: number | null;
}

export interface HealthBatchPlannerDiagnostics {
    plannedSteps: number | null;
    observedSteps: number | null;
    floorBoundSteps: number | null;
    starvationFloorSteps: number | null;
    minChunkFloorSteps: number | null;
    retrySteps: number | null;
    abortedPlans: number | null;
    lastPredictedStepMs: number | null;
    lastObservedStepMs: number | null;
    lastTargetItlMs: number | null;
    lastEffectiveBudget: number | null;
    lastPrefillBudget: number | null;
    lastUsedCostEstimator: boolean | null;
    lastUsedFallbackDefault: boolean | null;
    estimatorTotalSamples?: number | null;
    estimatorDecodeSamples?: number | null;
    estimatorMixedSamples?: number | null;
    estimatorLastObservedMs?: number | null;
    estimatorBaseMs?: number | null;
    estimatorMsPerDecodeToken?: number | null;
    estimatorMsPerKvKtoken?: number | null;
    specBatchSuspends?: number | null;
    specPermanentlyDisabled?: boolean | null;
    specPermanentlyDisabledSlots?: number | null;
    specLowConcurrencySteps?: number | null;
    specReactivationCount?: number | null;
    specLastSuspendReason?: string | null;
}

export interface HealthFusedQ4CpuMoeDiagnostics {
    requested: boolean | null;
    effective: boolean | null;
    executed: boolean | null;
    fallbackReason: string | null;
    /** Optional SI Wave-15W uint64 invocation counter (`fused_q4_cpu_moe_swiglu.executed` when numeric). */
    executedCount?: number | null;
    /** Optional SI Wave-15W resident byte footprint (`fused_q4_cpu_moe_swiglu.resident_bytes`). */
    residentBytes?: number | null;
    /** Optional SI Wave-15W down-projection Hadamard-32 flag (`fused_q4_cpu_moe_swiglu.down_had32`). */
    downHad32?: boolean | null;
    /** Optional SI Wave-15W closed-allowlist down-projection encoding (`fused_q4_cpu_moe_swiglu.down_encoding`). */
    downEncoding?: "native" | "already_had32_rotated" | "b5_had32" | null;
}

/** Bounded nonnegative RAM/VRAM byte footprint reported under `models[].footprint` (Wave-25 Seam 5). */
export interface HealthModelFootprint {
    ram: number | null;
    vram: number | null;
}

/** Exact tool-calling posture modes emitted by SI `/v1/models` (`sonder.tool_calling_posture.mode`). */
export const TOOL_CALLING_POSTURE_MODES = ["backend_native", "server_prompt_injected"] as const;
export type ToolCallingPostureMode = (typeof TOOL_CALLING_POSTURE_MODES)[number];

/** Bounded 5-key tool-calling posture summary reported under `sonder.tool_calling_posture`. */
export interface HealthModelToolCallingPosture {
    mode: ToolCallingPostureMode;
    nativeTools?: boolean;
    backendNativeTools?: boolean;
    serverPromptInjectedTools?: boolean;
    structuredGrammar: boolean | null;
}

export interface HealthModelSummary {
    id: string;
    backend: string | null;
    footprint?: HealthModelFootprint;
    resident?: boolean;
    contextLength?: number;
    configuredCtx?: number;
    fittedCtx?: number;
    promptInjectedToolsReady?: boolean;
    toolCallingPosture?: HealthModelToolCallingPosture;
}

/** Bounded speculative verifier distribution metrics (SI `llamacpp_core_backend.cpp:1263-1270`). */
export interface HealthSpeculativeDistribution {
    verifierMode: string;
    sampleCount: number;
    windowCapacity: number;
    meanExpectedAcceptance: number;
    meanTvDistance: number;
    observedAcceptRate: number;
    finite: boolean;
}

/** Closed read-only snapshot from SI `w2_repack` diagnostics (Wave-15O). */
export interface HealthW2RepackDiagnostics {
    calls: number;
    pq2Groups: number;
    q4Groups: number;
    groups: number;
    hasSubgroupCounts: boolean;
    ccd1Pinned: boolean;
    lastElapsedUs: number;
}

/** Read-only snapshot from SI `concurrent_spec_cost_gate` diagnostics (7 known keys validated; additive keys tolerated). */
export interface HealthConcurrentSpecCostGateDiagnostics {
    plainMsPerTokEma: number;
    specMsPerTokEma: number;
    plainSamples: number;
    specSamples: number;
    regressionTrips: number;
    cooldownRemaining: number;
    regressed: boolean;
}

export interface HealthBackendDiagnostics {
    cplm?: HealthCplmDiagnostics;
    batchPlanner?: HealthBatchPlannerDiagnostics;
    fusedQ4CpuMoeSwiglu?: HealthFusedQ4CpuMoeDiagnostics;
    fusedQ8LmHead?: HealthFusedQ8LmHeadDiagnostics;
    treeDraftVerify?: HealthTreeDraftVerifyDiagnostics;
    w2Repack?: HealthW2RepackDiagnostics;
    swaRollback?: HealthSwaRollbackDiagnostics;
    moeRoutingTelemetry?: HealthMoeRoutingTelemetry;
    preemption?: HealthBackendPreemptionDiagnostics;
    suffixCost?: HealthSuffixCostDiagnostics;
    concurrentSpecCostGate?: HealthConcurrentSpecCostGateDiagnostics;
    kvRotation?: KvRotationDiagnostics;
    lastPrefixCheckpointEvent?: LastPrefixCheckpointEvent;
    speculativeDistribution?: HealthSpeculativeDistribution;
    lazyTree2?: HealthLazyTree2Counters;
    prefixCoalescer?: HealthPrefixCoalescerDiagnostics;
}

export interface HealthBackendRuntime {
    diagnostics?: HealthBackendDiagnostics;
    context?: { configuredCtx: number | null; fittedCtx: number | null };
}

export interface HealthBackend {
    name: string;
    available: boolean | null;
    capabilities: string[];
    runtime?: HealthBackendRuntime;
}

export interface HealthGpuDevice {
    id: string;
    name: string;
    vendor: string | null;
    vendorId: number | null;
    deviceId: number | null;
    dedicatedTotalMib: number | null;
    dedicatedFreeMib: number | null;
    sharedTotalMib: number | null;
    effectiveVramMib: number | null;
    effectiveFreeVramMib: number | null;
    isIntegratedUma: boolean | null;
    backendHint: string | null;
    source: string | null;
}

export interface HealthGpuPool {
    discreteVramMib: number | null;
    integratedUmaVramMib: number | null;
    combinedGpuVramMib: number | null;
    discreteFreeVramMib: number | null;
    integratedUmaFreeVramMib: number | null;
    combinedFreeGpuVramMib: number | null;
    discreteGpuCount: number | null;
    integratedUmaGpuCount: number | null;
    hybridVulkanPoolAvailable: boolean | null;
    recommendedDevices: string[];
    llamaArgDevice: string | null;
}

/** Logical KV block pool snapshot (`scheduler.kv`); every field is null when the server omits or corrupts it. */
export interface HealthKvSnapshot {
    scope: string | null;
    blockSizeTokens: number | null;
    totalBlocks: number | null;
    freeBlocks: number | null;
    cachedBlocks: number | null;
    pinnedBlocks: number | null;
    sharedBlocks: number | null;
    sequences: number | null;
    prefixHitBlocks: number | null;
    avoidedPrefillTokens: number | null;
    evictions: number | null;
}

/** Scheduler snapshot from `/v1/sonder/health` `scheduler`; `kv`/`counters` are null when the mode is `off` or absent. */
export interface HealthScheduler {
    mode: string | null;
    active: boolean | null;
    kv: HealthKvSnapshot | null;
    counters: HealthSchedulerCounters | null;
}

/** Non-negative scheduler counters; `preemptions` stays nested so reasons cannot collide with top-level names. */
export interface HealthSchedulerCounters {
    values: Map<string, number>;
    preemptions: Map<string, number>;
}

export interface ProducerHealth {
    /** Optional producer instance identity reported on `/v1/sonder/health` (`instance_id` or `producer.instance_id`). */
    instanceId?: string | null;
    backends: HealthBackend[];
    /** Optional scheduler snapshot (newer servers only). */
    scheduler?: HealthScheduler;
    /** Wall-clock arrival time (ms since epoch) of this document; set by the live manager, never by the parser. */
    receivedAtMs?: number;
    models: HealthModelSummary[];
    telemetryLevel: string | null;
    /** Optional GPU inventory reported on `/v1/sonder/health` (`gpus[]`). */
    gpus?: HealthGpuDevice[];
    /** Optional GPU pool summary when reported alongside health. */
    gpuPool?: HealthGpuPool | null;
    /** Optional combined discrete + integrated UMA VRAM (MiB) when reported. */
    combinedGpuVramMib?: number | null;
    /** Optional NPU startup warmup status (`warmup` or `npu.warmup`). */
    warmup?: HealthNpuWarmup;
    /** Optional physical residency diagnostics (`residency.dynamic_kv_capacity`). */
    residency?: HealthResidency;
    /** Optional canonical placement policy (`device_policy`). */
    devicePolicy?: DevicePolicy;
    /** Optional bounded count-only task schedule summary (`sonder.task-schedule-summary.v1`). */
    taskScheduleSummary?: TaskScheduleSummary;
    /** Optional signed dry-run iGPU placement plan (`sonder.igpu.schedule_plan/1`). */
    igpuSchedulePlan?: IgpuSchedulePlan;
    /** Optional read-only device health snapshot from `DeviceHealthTracker.GetDeviceState`. */
    deviceHealth?: HealthDeviceHealthSnapshot;
    /** Optional content-free `sonder.runtime.acceleration_status/1` diagnostic report. */
    accelerationStatus?: RuntimeAccelerationStatus;
    /** Optional content-free `sonder.runtime.prediction_reprompt_status/1` diagnostic report. */
    predictionRepromptStatus?: PredictionRepromptStatus;
    /** Optional content-free `sonder.inference.kv_prefix_inspect_receipt/1` snapshot. */
    kvHintInspect?: KvHintInspectReceipt;
    /** Optional content-free `sonder.inference.w2_repack_plan_receipt/1` snapshot. */
    w2TierPlan?: W2RepackPlanReceipt;
    /** Optional forwarded top-level `fused_q8_lm_head` diagnostics (SI Wave-15S). */
    fusedQ8LmHead?: HealthFusedQ8LmHeadDiagnostics;
    /** Optional forwarded top-level `tree_draft_verify` diagnostics (SI Wave-15S). */
    treeDraftVerify?: HealthTreeDraftVerifyDiagnostics;
    /** Optional forwarded top-level `prefix_coalescer` diagnostics (SI Wave-15T). */
    prefixCoalescer?: HealthPrefixCoalescerDiagnostics;
}

export interface ProducerNode {
    schema: string | null;
    nodeId: string | null;
    instanceId: string | null;
    platform: string | null;
    version: string | null;
    synthetic: boolean;
    gpus: HealthGpuDevice[];
    combinedGpuVramMib: number | null;
    gpuPool: HealthGpuPool | null;
    capabilities: Record<string, boolean>;
    backends: HealthBackend[];
    models: HealthModelSummary[];
    /** Optional NPU startup warmup status (`warmup` or `npu.warmup`). */
    warmup?: HealthNpuWarmup;
    /** Optional physical residency diagnostics (`residency.dynamic_kv_capacity`). */
    residency?: HealthResidency;
    /** Optional canonical placement policy (`device_policy`). */
    devicePolicy?: DevicePolicy;
    /** Optional bounded count-only task schedule summary (`sonder.task-schedule-summary.v1`). */
    taskScheduleSummary?: TaskScheduleSummary;
    /** Optional signed dry-run iGPU placement plan (`sonder.igpu.schedule_plan/1`). */
    igpuSchedulePlan?: IgpuSchedulePlan;
    /** Optional read-only device health snapshot from `DeviceHealthTracker.GetDeviceState`. */
    deviceHealth?: HealthDeviceHealthSnapshot;
    /** Optional content-free `sonder.runtime.acceleration_status/1` diagnostic report. */
    accelerationStatus?: RuntimeAccelerationStatus;
    /** Optional content-free `sonder.runtime.prediction_reprompt_status/1` diagnostic report. */
    predictionRepromptStatus?: PredictionRepromptStatus;
    /** Optional content-free `sonder.inference.kv_prefix_inspect_receipt/1` snapshot. */
    kvHintInspect?: KvHintInspectReceipt;
    /** Optional content-free `sonder.inference.w2_repack_plan_receipt/1` snapshot. */
    w2TierPlan?: W2RepackPlanReceipt;
    /** Optional top-level `fused_q8_lm_head` diagnostics (SI Wave-15S). */
    fusedQ8LmHead?: HealthFusedQ8LmHeadDiagnostics;
    /** Optional top-level `tree_draft_verify` diagnostics (SI Wave-15S). */
    treeDraftVerify?: HealthTreeDraftVerifyDiagnostics;
    /** Optional top-level `prefix_coalescer` diagnostics (SI Wave-15T). */
    prefixCoalescer?: HealthPrefixCoalescerDiagnostics;
}

export const MAX_HEALTH_BYTES = 64 * 1024;
export const MAX_NODE_BYTES = 128 * 1024;
export const HEALTH_TIMEOUT_MS = 4000;
export const MAX_MODEL_CONTEXT_TOKENS = 16_777_216;
const MAX_MODELS = 64;
const MAX_GPUS = 64;
const MAX_RECOMMENDED_DEVICES = 32;
const MAX_CAPABILITIES = 64;
const MAX_MOE_LAYERS = 64;
const MAX_MOE_TOP_EXPERTS = 16;
const MAX_TEXT_LEN = 256;

function isObject(v: unknown): v is Record<string, unknown> {
    return typeof v === "object" && v !== null && !Array.isArray(v);
}

function boundedText(v: unknown): string | null {
    if (typeof v !== "string") {
        return null;
    }
    const trimmed = v.trim();
    if (trimmed.length === 0) {
        return null;
    }
    return trimmed.length > MAX_TEXT_LEN ? trimmed.slice(0, MAX_TEXT_LEN) : trimmed;
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function nonNegInt(v: unknown): number | null {
    return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? (v === 0 ? 0 : v) : null;
}

function nonNegUint32(v: unknown): number | null {
    return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= 0xffff_ffff ? (v === 0 ? 0 : v) : null;
}

/** Strict positive safe-integer token context guard (`1..MAX_MODEL_CONTEXT_TOKENS`). */
export function positiveCtxInt(value: unknown): number | null {
    return typeof value === "number" &&
        Number.isFinite(value) &&
        Number.isSafeInteger(value) &&
        value > 0 &&
        value <= MAX_MODEL_CONTEXT_TOKENS
        ? value
        : null;
}

const SHA256_HEX_RE = /^(?:sha256:)?([0-9a-f]{64})$/i;

function optBool(v: unknown): boolean | null {
    return typeof v === "boolean" ? v : null;
}

function sha256Hex(v: unknown): string | null {
    if (typeof v !== "string") {
        return null;
    }
    const m = SHA256_HEX_RE.exec(v.trim());
    return m ? m[1]!.toLowerCase() : null;
}

function finiteNonNeg(v: unknown): number | null {
    return typeof v === "number" && Number.isFinite(v) && v >= 0 ? (v === 0 ? 0 : v) : null;
}

function finiteUnit(v: unknown): number | null {
    const n = finiteNonNeg(v);
    return n !== null && n <= 1 ? n : null;
}

/** Parses versioned `moe_routing_telemetry` (`sonder.inference.moe_routing_telemetry/1`). */
export function parseMoeRoutingTelemetry(value: unknown): HealthMoeRoutingTelemetry | null {
    if (!isObject(value)) {
        return null;
    }
    if (ownProp(value, "schema") !== MOE_ROUTING_TELEMETRY_SCHEMA) {
        return null;
    }
    const offloadActive = optBool(ownProp(value, "offload_active"));
    if (offloadActive === null) {
        return null;
    }
    const layers: HealthMoeLayerTelemetry[] = [];
    const rawLayers = ownProp(value, "layers");
    if (Array.isArray(rawLayers)) {
        for (const item of rawLayers) {
            if (layers.length >= MAX_MOE_LAYERS) {
                break;
            }
            if (!isObject(item)) {
                continue;
            }
            const layerId = nonNegInt(ownProp(item, "layer_id"));
            if (layerId === null) {
                continue;
            }
            const topExperts: HealthMoeTopExpert[] = [];
            const rawExperts = ownProp(item, "top_experts");
            if (Array.isArray(rawExperts)) {
                for (const exp of rawExperts) {
                    if (topExperts.length >= MAX_MOE_TOP_EXPERTS) {
                        break;
                    }
                    if (!isObject(exp)) {
                        continue;
                    }
                    const expertId = nonNegInt(ownProp(exp, "expert_id"));
                    if (expertId === null) {
                        continue;
                    }
                    const overestimate = ownProp(exp, "overestimate_error");
                    topExperts.push({
                        expertId,
                        activations: nonNegInt(ownProp(exp, "activations")),
                        hits: nonNegInt(ownProp(exp, "hits")),
                        misses: nonNegInt(ownProp(exp, "misses")),
                        overestimateError:
                            typeof overestimate === "number" && Number.isFinite(overestimate)
                                ? (overestimate === 0 ? 0 : overestimate)
                                : null,
                        share: finiteUnit(ownProp(exp, "share")),
                    });
                }
            }
            layers.push({
                layerId,
                totalRoutes: nonNegInt(ownProp(item, "total_routes")),
                hits: nonNegInt(ownProp(item, "hits")),
                misses: nonNegInt(ownProp(item, "misses")),
                transferBytes: nonNegInt(ownProp(item, "transfer_bytes")),
                transferWaitMs: finiteNonNeg(ownProp(item, "transfer_wait_ms")),
                trackedExperts: nonNegInt(ownProp(item, "tracked_experts")),
                tableEvictions: nonNegInt(ownProp(item, "table_evictions")),
                topExperts,
            });
        }
    }
    const rawHitRate = finiteNonNeg(ownProp(value, "hit_rate"));
    const truncated = optBool(ownProp(value, "truncated"));
    const omittedLayers = nonNegInt(ownProp(value, "omitted_layers"));
    const omittedExperts = nonNegInt(ownProp(value, "omitted_experts"));
    return {
        schema: MOE_ROUTING_TELEMETRY_SCHEMA,
        offloadActive,
        totalRoutes: nonNegInt(ownProp(value, "total_routes")),
        expertHits: nonNegInt(ownProp(value, "expert_hits")),
        expertMisses: nonNegInt(ownProp(value, "expert_misses")),
        transferCount: nonNegInt(ownProp(value, "transfer_count")),
        transferBytes: nonNegInt(ownProp(value, "transfer_bytes")),
        droppedLayerObservations: nonNegInt(ownProp(value, "dropped_layer_observations")),
        trackedLayers: nonNegInt(ownProp(value, "tracked_layers")),
        maxLayers: nonNegInt(ownProp(value, "max_layers")),
        maxExpertsPerLayer: nonNegInt(ownProp(value, "max_experts_per_layer")),
        hitRate: rawHitRate !== null && rawHitRate <= 1 ? rawHitRate : null,
        transferWaitMs: finiteNonNeg(ownProp(value, "transfer_wait_ms")),
        maxTransferWaitMs: finiteNonNeg(ownProp(value, "max_transfer_wait_ms")),
        ...(truncated !== null ? { truncated } : {}),
        ...(omittedLayers !== null ? { omittedLayers } : {}),
        ...(omittedExperts !== null ? { omittedExperts } : {}),
        layers,
    };
}

/** Parses optional closed `suffix_cost` snapshot from SI `SuffixMatcher.cost_stats`. */
export function parseSuffixCostDiagnostics(value: unknown): HealthSuffixCostDiagnostics | null {
    if (!isObject(value)) {
        return null;
    }
    const baselineSamples = nonNegInt(ownProp(value, "baseline_samples"));
    const suffixSamples = nonNegInt(ownProp(value, "suffix_samples"));
    const regressionCount = nonNegInt(ownProp(value, "regression_count"));
    const costPaused = optBool(ownProp(value, "cost_paused"));
    const sessionRingCompactions = nonNegIntAlias(
        value,
        "latest_matcher_session_ring_compactions",
        "session_ring_compactions",
    );
    if (baselineSamples === null || suffixSamples === null || regressionCount === null || costPaused === null) {
        return null;
    }
    return {
        baselineMsPerTok: finiteNonNeg(ownProp(value, "baseline_ms_per_tok")),
        suffixMsPerTok: finiteNonNeg(ownProp(value, "suffix_ms_per_tok")),
        baselineSamples,
        suffixSamples,
        regressionCount,
        costPaused,
        ...(sessionRingCompactions !== null ? { sessionRingCompactions } : {}),
    };
}

/**
 * Parses `concurrent_spec_cost_gate` snapshot from SI backend runtime diagnostics.
 * Strictly validates all 7 known keys via `ownProp` (`Object.hasOwn`) while
 * tolerating unknown future additive keys on the object.
 */
export function parseConcurrentSpecCostGateDiagnostics(value: unknown): HealthConcurrentSpecCostGateDiagnostics | null {
    if (!isObject(value)) {
        return null;
    }
    const plainMsPerTokEma = finiteNonNeg(ownProp(value, "plain_ms_per_tok_ema"));
    const specMsPerTokEma = finiteNonNeg(ownProp(value, "spec_ms_per_tok_ema"));
    const plainSamples = nonNegUint32(ownProp(value, "plain_samples"));
    const specSamples = nonNegUint32(ownProp(value, "spec_samples"));
    const regressionTrips = nonNegUint32(ownProp(value, "regression_trips"));
    const cooldownRemaining = nonNegUint32(ownProp(value, "cooldown_remaining"));
    const regressed = optBool(ownProp(value, "regressed"));
    if (
        plainMsPerTokEma === null ||
        specMsPerTokEma === null ||
        plainSamples === null ||
        specSamples === null ||
        regressionTrips === null ||
        cooldownRemaining === null ||
        regressed === null
    ) {
        return null;
    }
    return {
        plainMsPerTokEma,
        specMsPerTokEma,
        plainSamples,
        specSamples,
        regressionTrips,
        cooldownRemaining,
        regressed,
    };
}

/** Parses optional read-only `device_health` snapshot from SI `DeviceHealthTracker.GetDeviceState`. */
export function parseDeviceHealthSnapshot(value: unknown): HealthDeviceHealthSnapshot | null {
    if (!isObject(value)) {
        return null;
    }
    const device = boundedText(ownProp(value, "device"));
    const healthy = optBool(ownProp(value, "healthy"));
    const faultCount = nonNegInt(ownProp(value, "fault_count"));
    if (device === null || healthy === null || faultCount === null) {
        return null;
    }
    const rawStatusVal = ownProp(value, "raw_status");
    const rawStatus =
        typeof rawStatusVal === "number" && Number.isFinite(rawStatusVal) && Number.isSafeInteger(rawStatusVal)
            ? rawStatusVal === 0
                ? 0
                : rawStatusVal
            : null;
    const overflowLatched = optBool(ownProp(value, "overflow_latched"));
    return {
        device,
        healthy,
        reason: scrubDiagnosticReason(ownProp(value, "reason"), MAX_TEXT_LEN),
        rawStatus,
        faultCount,
        ...(overflowLatched !== null ? { overflowLatched } : {}),
    };
}

/** Parses optional backend physical preemption counters and nullable last-choice costs. */
export function parseBackendPreemptionDiagnostics(value: unknown): HealthBackendPreemptionDiagnostics | null {
    if (!isObject(value)) {
        return null;
    }
    const activePreemptions = nonNegInt(ownProp(value, "active_preemptions"));
    const preemptionSpills = nonNegInt(ownProp(value, "preemption_spills"));
    const preemptionRecomputes = nonNegInt(ownProp(value, "preemption_recomputes"));
    const completedPreemptions = nonNegInt(ownProp(value, "completed_preemptions"));
    const preemptionBudgetExceeded = nonNegInt(ownProp(value, "preemption_budget_exceeded"));
    const preemptionRequeueLimitHits = nonNegInt(ownProp(value, "preemption_requeue_limit_hits"));
    const preemptionProtectedBypasses = nonNegInt(ownProp(value, "preemption_protected_bypasses"));
    const lastPreemptionRecomputeCostUs = finiteNonNeg(ownProp(value, "last_preemption_recompute_cost_us"));
    const lastPreemptionSpillCostUs = finiteNonNeg(ownProp(value, "last_preemption_spill_cost_us"));
    const lastPreemptionUsedSpill = optBool(ownProp(value, "last_preemption_used_spill"));
    const lastVictimAction = readPreemptionVictimAction(ownProp(value, "last_victim_action"));
    const hasAny =
        activePreemptions !== null ||
        preemptionSpills !== null ||
        preemptionRecomputes !== null ||
        completedPreemptions !== null ||
        preemptionBudgetExceeded !== null ||
        preemptionRequeueLimitHits !== null ||
        preemptionProtectedBypasses !== null ||
        lastPreemptionRecomputeCostUs !== null ||
        lastPreemptionSpillCostUs !== null ||
        lastPreemptionUsedSpill !== null ||
        lastVictimAction !== null;
    if (!hasAny) {
        return null;
    }
    return {
        activePreemptions,
        preemptionSpills,
        preemptionRecomputes,
        ...(completedPreemptions !== null ? { completedPreemptions } : {}),
        preemptionBudgetExceeded,
        preemptionRequeueLimitHits,
        preemptionProtectedBypasses,
        lastPreemptionRecomputeCostUs,
        lastPreemptionSpillCostUs,
        lastPreemptionUsedSpill,
        ...(lastVictimAction !== null ? { lastVictimAction } : {}),
    };
}

/** Deep-clones `HealthBackendPreemptionDiagnostics`, omitting undefined or invalid optional fields. */
export function cloneBackendPreemptionDiagnostics(
    p: HealthBackendPreemptionDiagnostics,
): HealthBackendPreemptionDiagnostics {
    const completedPreemptions = nonNegInt(p.completedPreemptions);
    const lastVictimAction = readPreemptionVictimAction(p.lastVictimAction);
    return {
        activePreemptions: nonNegInt(p.activePreemptions),
        preemptionSpills: nonNegInt(p.preemptionSpills),
        preemptionRecomputes: nonNegInt(p.preemptionRecomputes),
        ...(completedPreemptions !== null ? { completedPreemptions } : {}),
        preemptionBudgetExceeded: nonNegInt(p.preemptionBudgetExceeded),
        preemptionRequeueLimitHits: nonNegInt(p.preemptionRequeueLimitHits),
        preemptionProtectedBypasses: nonNegInt(p.preemptionProtectedBypasses),
        lastPreemptionRecomputeCostUs: finiteNonNeg(p.lastPreemptionRecomputeCostUs),
        lastPreemptionSpillCostUs: finiteNonNeg(p.lastPreemptionSpillCostUs),
        lastPreemptionUsedSpill: optBool(p.lastPreemptionUsedSpill),
        ...(lastVictimAction !== null ? { lastVictimAction } : {}),
    };
}

function nonNegIntAlias(obj: Record<string, unknown>, primaryKey: string, aliasKey: string): number | null {
    const hasPrimary = Object.hasOwn(obj, primaryKey);
    const hasAlias = Object.hasOwn(obj, aliasKey);
    if (!hasPrimary && !hasAlias) {
        return null;
    }
    const primary = hasPrimary ? nonNegInt(ownProp(obj, primaryKey)) : null;
    const alias = hasAlias ? nonNegInt(ownProp(obj, aliasKey)) : null;
    if ((hasPrimary && primary === null) || (hasAlias && alias === null)) {
        return null;
    }
    if (hasPrimary && hasAlias && primary !== alias) {
        return null;
    }
    return (hasPrimary ? primary : alias)!;
}

/**
 * Parses SI `backends[].runtime.diagnostics.batch_planner` with strict
 * `Object.hasOwn` lookups, `-0 -> +0` normalization, strict `optBool`, and
 * closed enum validation for `spec_last_suspend_reason` while
 * preserving full backwards compatibility with legacy 14-key and Wave-15U
 * 18-key payloads.
 */
export function parseBatchPlannerDiagnostics(value: unknown): HealthBatchPlannerDiagnostics | null {
    if (!isObject(value)) {
        return null;
    }
    const bp = value;
    const estimatorTotalSamples = nonNegInt(ownProp(bp, "estimator_total_samples"));
    const estimatorDecodeSamples = nonNegInt(ownProp(bp, "estimator_decode_samples"));
    const estimatorMixedSamples = nonNegInt(ownProp(bp, "estimator_mixed_samples"));
    const estimatorLastObservedMs = finiteNonNeg(ownProp(bp, "estimator_last_observed_ms"));
    const estimatorBaseMs = finiteNonNeg(ownProp(bp, "estimator_base_ms"));
    const estimatorMsPerDecodeToken = finiteNonNeg(ownProp(bp, "estimator_ms_per_decode_token"));
    const estimatorMsPerKvKtoken = finiteNonNeg(ownProp(bp, "estimator_ms_per_kv_ktoken"));

    const specBatchSuspends = nonNegInt(ownProp(bp, "spec_batch_suspends"));
    const hasPermAlias = Object.hasOwn(bp, "spec_permanently_disabled");
    const hasPermSlots = Object.hasOwn(bp, "spec_permanently_disabled_slots");
    const rawPermAliasVal = hasPermAlias ? ownProp(bp, "spec_permanently_disabled") : undefined;
    const rawPermBool = hasPermAlias ? optBool(rawPermAliasVal) : null;
    const rawPermAliasSlots = hasPermAlias && rawPermBool === null ? nonNegInt(rawPermAliasVal) : null;
    const rawPermSlots = hasPermSlots ? nonNegInt(ownProp(bp, "spec_permanently_disabled_slots")) : null;
    let specPermanentlyDisabled: boolean | null = null;
    let specPermanentlyDisabledSlots: number | null = null;
    if (hasPermAlias && hasPermSlots) {
        if (rawPermBool !== null && rawPermSlots !== null && rawPermBool === (rawPermSlots > 0)) {
            specPermanentlyDisabled = rawPermBool;
            specPermanentlyDisabledSlots = rawPermSlots;
        } else if (rawPermAliasSlots !== null && rawPermSlots !== null && rawPermAliasSlots === rawPermSlots) {
            specPermanentlyDisabledSlots = rawPermSlots;
            specPermanentlyDisabled = rawPermSlots > 0;
        }
    } else if (hasPermAlias) {
        if (rawPermBool !== null) {
            specPermanentlyDisabled = rawPermBool;
        } else if (rawPermAliasSlots !== null) {
            specPermanentlyDisabledSlots = rawPermAliasSlots;
            specPermanentlyDisabled = rawPermAliasSlots > 0;
        }
    } else if (rawPermSlots !== null) {
        specPermanentlyDisabledSlots = rawPermSlots;
        specPermanentlyDisabled = rawPermSlots > 0;
    }

    const specLowConcurrencySteps = nonNegIntAlias(bp, "spec_max_low_concurrency_steps", "spec_low_concurrency_steps");
    const specReactivationCount = nonNegIntAlias(bp, "spec_reactivations", "spec_reactivation_count");
    const specLastSuspendReason = readSpecSuspendReason(ownProp(bp, "spec_last_suspend_reason"));

    return {
        plannedSteps: nonNegInt(ownProp(bp, "planned_steps")),
        observedSteps: nonNegInt(ownProp(bp, "observed_steps")),
        floorBoundSteps: nonNegInt(ownProp(bp, "floor_bound_steps")),
        starvationFloorSteps: nonNegInt(ownProp(bp, "starvation_floor_steps")),
        minChunkFloorSteps: nonNegInt(ownProp(bp, "min_chunk_floor_steps")),
        retrySteps: nonNegInt(ownProp(bp, "retry_steps")),
        abortedPlans: nonNegInt(ownProp(bp, "aborted_plans")),
        lastPredictedStepMs: finiteNonNeg(ownProp(bp, "last_predicted_step_ms")),
        lastObservedStepMs: finiteNonNeg(ownProp(bp, "last_observed_step_ms")),
        lastTargetItlMs: finiteNonNeg(ownProp(bp, "last_target_itl_ms")),
        lastEffectiveBudget: nonNegInt(ownProp(bp, "last_effective_budget")),
        lastPrefillBudget: nonNegInt(ownProp(bp, "last_prefill_budget")),
        lastUsedCostEstimator: optBool(ownProp(bp, "last_used_cost_estimator")),
        lastUsedFallbackDefault: optBool(ownProp(bp, "last_used_fallback_default")),
        ...(estimatorTotalSamples !== null ? { estimatorTotalSamples } : {}),
        ...(estimatorDecodeSamples !== null ? { estimatorDecodeSamples } : {}),
        ...(estimatorMixedSamples !== null ? { estimatorMixedSamples } : {}),
        ...(estimatorLastObservedMs !== null ? { estimatorLastObservedMs } : {}),
        ...(estimatorBaseMs !== null ? { estimatorBaseMs } : {}),
        ...(estimatorMsPerDecodeToken !== null ? { estimatorMsPerDecodeToken } : {}),
        ...(estimatorMsPerKvKtoken !== null ? { estimatorMsPerKvKtoken } : {}),
        ...(specBatchSuspends !== null ? { specBatchSuspends } : {}),
        ...(specPermanentlyDisabled !== null ? { specPermanentlyDisabled } : {}),
        ...(specPermanentlyDisabledSlots !== null ? { specPermanentlyDisabledSlots } : {}),
        ...(specLowConcurrencySteps !== null ? { specLowConcurrencySteps } : {}),
        ...(specReactivationCount !== null ? { specReactivationCount } : {}),
        ...(specLastSuspendReason !== null ? { specLastSuspendReason } : {}),
    };
}

/** Deep-clones `HealthBatchPlannerDiagnostics`, omitting undefined or invalid optional fields cleanly. */
export function cloneBatchPlannerDiagnostics(bp: HealthBatchPlannerDiagnostics): HealthBatchPlannerDiagnostics {
    const estimatorTotalSamples = nonNegInt(bp.estimatorTotalSamples);
    const estimatorDecodeSamples = nonNegInt(bp.estimatorDecodeSamples);
    const estimatorMixedSamples = nonNegInt(bp.estimatorMixedSamples);
    const estimatorLastObservedMs = finiteNonNeg(bp.estimatorLastObservedMs);
    const estimatorBaseMs = finiteNonNeg(bp.estimatorBaseMs);
    const estimatorMsPerDecodeToken = finiteNonNeg(bp.estimatorMsPerDecodeToken);
    const estimatorMsPerKvKtoken = finiteNonNeg(bp.estimatorMsPerKvKtoken);
    const specBatchSuspends = nonNegInt(bp.specBatchSuspends);
    const specPermanentlyDisabled = optBool(bp.specPermanentlyDisabled);
    const specPermanentlyDisabledSlots = nonNegInt(bp.specPermanentlyDisabledSlots);
    const specLowConcurrencySteps = nonNegInt(bp.specLowConcurrencySteps);
    const specReactivationCount = nonNegInt(bp.specReactivationCount);
    const specLastSuspendReason = readSpecSuspendReason(bp.specLastSuspendReason);
    return {
        plannedSteps: nonNegInt(bp.plannedSteps),
        observedSteps: nonNegInt(bp.observedSteps),
        floorBoundSteps: nonNegInt(bp.floorBoundSteps),
        starvationFloorSteps: nonNegInt(bp.starvationFloorSteps),
        minChunkFloorSteps: nonNegInt(bp.minChunkFloorSteps),
        retrySteps: nonNegInt(bp.retrySteps),
        abortedPlans: nonNegInt(bp.abortedPlans),
        lastPredictedStepMs: finiteNonNeg(bp.lastPredictedStepMs),
        lastObservedStepMs: finiteNonNeg(bp.lastObservedStepMs),
        lastTargetItlMs: finiteNonNeg(bp.lastTargetItlMs),
        lastEffectiveBudget: nonNegInt(bp.lastEffectiveBudget),
        lastPrefillBudget: nonNegInt(bp.lastPrefillBudget),
        lastUsedCostEstimator: optBool(bp.lastUsedCostEstimator),
        lastUsedFallbackDefault: optBool(bp.lastUsedFallbackDefault),
        ...(estimatorTotalSamples !== null ? { estimatorTotalSamples } : {}),
        ...(estimatorDecodeSamples !== null ? { estimatorDecodeSamples } : {}),
        ...(estimatorMixedSamples !== null ? { estimatorMixedSamples } : {}),
        ...(estimatorLastObservedMs !== null ? { estimatorLastObservedMs } : {}),
        ...(estimatorBaseMs !== null ? { estimatorBaseMs } : {}),
        ...(estimatorMsPerDecodeToken !== null ? { estimatorMsPerDecodeToken } : {}),
        ...(estimatorMsPerKvKtoken !== null ? { estimatorMsPerKvKtoken } : {}),
        ...(specBatchSuspends !== null ? { specBatchSuspends } : {}),
        ...(specPermanentlyDisabled !== null ? { specPermanentlyDisabled } : {}),
        ...(specPermanentlyDisabledSlots !== null ? { specPermanentlyDisabledSlots } : {}),
        ...(specLowConcurrencySteps !== null ? { specLowConcurrencySteps } : {}),
        ...(specReactivationCount !== null ? { specReactivationCount } : {}),
        ...(specLastSuspendReason !== null ? { specLastSuspendReason } : {}),
    };
}

/** Parses optional `residency.dynamic_kv_capacity` physical KV block counters (distinct from logical `scheduler.kv`). */
export function parseDynamicKvCapacity(value: unknown): HealthDynamicKvCapacity | null {
    if (!isObject(value)) {
        return null;
    }
    const budgetBytes = nonNegInt(ownProp(value, "budget_bytes"));
    const blockSizeTokens = nonNegInt(ownProp(value, "block_size_tokens"));
    const totalBlocks = nonNegInt(ownProp(value, "total_blocks"));
    const usedBlocks = nonNegInt(ownProp(value, "used_blocks"));
    const freeBlocks = nonNegInt(ownProp(value, "free_blocks"));
    const overBudgetBlocks = nonNegInt(ownProp(value, "over_budget_blocks"));
    const resizeCount = nonNegInt(ownProp(value, "resize_count"));
    const hasAny =
        budgetBytes !== null ||
        blockSizeTokens !== null ||
        totalBlocks !== null ||
        usedBlocks !== null ||
        freeBlocks !== null ||
        overBudgetBlocks !== null ||
        resizeCount !== null;
    if (!hasAny) {
        return null;
    }
    return {
        budgetBytes,
        blockSizeTokens,
        totalBlocks,
        usedBlocks,
        freeBlocks,
        overBudgetBlocks,
        resizeCount,
    };
}

const W2_REPACK_ALLOWED_KEYS = new Set([
    "calls",
    "pq2_groups",
    "q4_groups",
    "groups",
    "ccd1_pinned",
    "last_elapsed_us",
    "elapsed_us",
]);

/**
 * Closed-key validator for `backends[].runtime.diagnostics.w2_repack`.
 * Rejects unknown keys, negative/non-integer/unsafe floats, non-boolean
 * `ccd1_pinned`, mismatched elapsed aliases, and inconsistent group totals.
 */
export function parseW2RepackDiagnostics(value: unknown): HealthW2RepackDiagnostics | undefined {
    if (!isObject(value)) {
        return undefined;
    }
    const keys = Reflect.ownKeys(value);
    for (const key of keys) {
        if (
            typeof key !== "string" ||
            !W2_REPACK_ALLOWED_KEYS.has(key) ||
            !Object.prototype.propertyIsEnumerable.call(value, key)
        ) {
            return undefined;
        }
    }
    if (!Object.hasOwn(value, "calls") || !Object.hasOwn(value, "ccd1_pinned")) {
        return undefined;
    }
    const calls = nonNegInt(ownProp(value, "calls"));
    const ccd1Pinned = optBool(ownProp(value, "ccd1_pinned"));
    if (calls === null || ccd1Pinned === null) {
        return undefined;
    }
    const hasLastElapsed = Object.hasOwn(value, "last_elapsed_us");
    const hasElapsedAlias = Object.hasOwn(value, "elapsed_us");
    if (!hasLastElapsed && !hasElapsedAlias) {
        return undefined;
    }
    const lastElapsed = hasLastElapsed ? nonNegInt(ownProp(value, "last_elapsed_us")) : null;
    const aliasElapsed = hasElapsedAlias ? nonNegInt(ownProp(value, "elapsed_us")) : null;
    if ((hasLastElapsed && lastElapsed === null) || (hasElapsedAlias && aliasElapsed === null)) {
        return undefined;
    }
    if (hasLastElapsed && hasElapsedAlias && lastElapsed !== aliasElapsed) {
        return undefined;
    }
    const lastElapsedUs = (hasLastElapsed ? lastElapsed : aliasElapsed)!;

    const hasPq2 = Object.hasOwn(value, "pq2_groups");
    const hasQ4 = Object.hasOwn(value, "q4_groups");
    const hasGroups = Object.hasOwn(value, "groups");
    if (hasPq2 !== hasQ4) {
        return undefined;
    }
    let pq2Groups = 0;
    let q4Groups = 0;
    let hasSubgroupCounts = false;
    let groups: number;
    if (hasPq2 && hasQ4) {
        const pq2 = nonNegInt(ownProp(value, "pq2_groups"));
        const q4 = nonNegInt(ownProp(value, "q4_groups"));
        if (pq2 === null || q4 === null || !Number.isSafeInteger(pq2 + q4)) {
            return undefined;
        }
        const sum = pq2 + q4;
        if (hasGroups) {
            const declared = nonNegInt(ownProp(value, "groups"));
            if (declared === null || declared !== sum) {
                return undefined;
            }
        }
        pq2Groups = pq2;
        q4Groups = q4;
        hasSubgroupCounts = true;
        groups = sum;
    } else if (hasGroups) {
        const declared = nonNegInt(ownProp(value, "groups"));
        if (declared === null) {
            return undefined;
        }
        groups = declared;
    } else {
        return undefined;
    }

    return {
        calls,
        pq2Groups,
        q4Groups,
        groups,
        hasSubgroupCounts,
        ccd1Pinned,
        lastElapsedUs,
    };
}

/** Parses optional bounded nonnegative `models[].footprint` byte counts. */
export function parseModelFootprint(value: unknown): HealthModelFootprint | null {
    if (!isObject(value)) {
        return null;
    }
    const ram = nonNegInt(ownProp(value, "ram"));
    const vram = nonNegInt(ownProp(value, "vram"));
    if (ram === null && vram === null) {
        return null;
    }
    return { ram, vram };
}

/**
 * Parses SI `speculative_distribution` health metrics with exact closed keys.
 * Returns `null` when absent or malformed while preserving measured `0` values.
 */
export function parseSpeculativeDistribution(value: unknown): HealthSpeculativeDistribution | null {
    if (!isObject(value)) {
        return null;
    }
    const verifierMode = boundedText(ownProp(value, "verifier_mode"));
    const sampleCount = nonNegInt(ownProp(value, "sample_count"));
    const windowCapacity = nonNegInt(ownProp(value, "window_capacity"));
    const finite = optBool(ownProp(value, "finite"));
    if (verifierMode === null || sampleCount === null || windowCapacity === null || finite === null) {
        return null;
    }
    const rawExp = ownProp(value, "mean_expected_acceptance");
    const rawTvd = ownProp(value, "mean_tv_distance");
    const rawObs = ownProp(value, "observed_accept_rate");
    const parseRate = (raw: unknown): number | null => {
        if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
            return raw === 0 ? 0 : raw;
        }
        if (!finite && (raw === null || raw === undefined)) {
            return 0;
        }
        return null;
    };
    const meanExpectedAcceptance = parseRate(rawExp);
    const meanTvDistance = parseRate(rawTvd);
    const observedAcceptRate = parseRate(rawObs);
    if (meanExpectedAcceptance === null || meanTvDistance === null || observedAcceptRate === null) {
        return null;
    }
    return {
        verifierMode,
        sampleCount,
        windowCapacity,
        meanExpectedAcceptance,
        meanTvDistance,
        observedAcceptRate,
        finite,
    };
}

function parseBackendDiagnostics(rawRuntime: unknown): HealthBackendRuntime | undefined {
    if (!isObject(rawRuntime)) {
        return undefined;
    }
    const rawCtx = ownProp(rawRuntime, "context");
    let context: { configuredCtx: number | null; fittedCtx: number | null } | undefined;
    if (isObject(rawCtx)) {
        const configuredCtx = positiveCtxInt(ownProp(rawCtx, "configured_ctx"));
        const fittedCtx = positiveCtxInt(ownProp(rawCtx, "fitted_ctx"));
        if (configuredCtx !== null || fittedCtx !== null) {
            context = { configuredCtx, fittedCtx };
        }
    }
    const rawDiag = ownProp(rawRuntime, "diagnostics");
    if (!isObject(rawDiag)) {
        return context ? { context } : undefined;
    }
    const raw = rawDiag;
    const diagnostics: HealthBackendDiagnostics = {};
    let hasAny = false;

    const rawCplm = ownProp(raw, "cplm");
    if (isObject(rawCplm)) {
        const lexReceiptSha256 = sha256Hex(ownProp(rawCplm, "lex_receipt_sha256"));
        const totalTouchedVocab = nonNegInt(ownProp(rawCplm, "total_touched_vocab"));
        const maxTouchedVocab = nonNegInt(ownProp(rawCplm, "max_touched_vocab"));
        const lastTouchedVocab = nonNegInt(ownProp(rawCplm, "last_touched_vocab"));
        const richgateActive = optBool(ownProp(rawCplm, "richgate_active"));
        const richgateSchema = readRichgateSchema(ownProp(rawCplm, "richgate_schema"));
        const rawRichgateSha = ownProp(rawCplm, "richgate_sha256");
        const richgateSha256 = isLowerSha256Hex(rawRichgateSha) ? rawRichgateSha : null;
        const tree2DraftActive = optBool(ownProp(rawCplm, "tree2_draft_active"));
        const tree2DraftSchema = readTree2DraftSchema(ownProp(rawCplm, "tree2_draft_schema"));
        const rawTree2DraftSha = ownProp(rawCplm, "tree2_draft_sha256");
        const tree2DraftSha256 = isLowerSha256Hex(rawTree2DraftSha) ? rawTree2DraftSha : null;
        const tree2BudgetActive = optBool(ownProp(rawCplm, "tree2_budget_active"));
        const tree2BudgetSchema = readTree2BudgetSchema(ownProp(rawCplm, "tree2_budget_schema"));
        const rawTree2BudgetSha = ownProp(rawCplm, "tree2_budget_sha256");
        const tree2BudgetSha256 = isLowerSha256Hex(rawTree2BudgetSha) ? rawTree2BudgetSha : null;
        const tree2LazyActive = optBool(ownProp(rawCplm, "tree2_lazy_active"));
        const tree2LazySchema = readTree2LazySchema(ownProp(rawCplm, "tree2_lazy_schema"));
        const rawTree2LazySha = ownProp(rawCplm, "tree2_lazy_sha256");
        const tree2LazySha256 = isLowerSha256Hex(rawTree2LazySha) ? rawTree2LazySha : null;
        const q8ProjectionBytes = nonNegInt(ownProp(rawCplm, "q8_projection_bytes"));
        const maxPointerKeyBytes = nonNegInt(ownProp(rawCplm, "max_pointer_key_bytes"));
        const residentPayloadBytes = nonNegInt(ownProp(rawCplm, "resident_payload_bytes"));
        if (
            lexReceiptSha256 !== null ||
            totalTouchedVocab !== null ||
            maxTouchedVocab !== null ||
            lastTouchedVocab !== null ||
            richgateActive !== null ||
            richgateSchema !== null ||
            richgateSha256 !== null ||
            tree2DraftActive !== null ||
            tree2DraftSchema !== null ||
            tree2DraftSha256 !== null ||
            tree2BudgetActive !== null ||
            tree2BudgetSchema !== null ||
            tree2BudgetSha256 !== null ||
            tree2LazyActive !== null ||
            tree2LazySchema !== null ||
            tree2LazySha256 !== null ||
            q8ProjectionBytes !== null ||
            maxPointerKeyBytes !== null ||
            residentPayloadBytes !== null
        ) {
            diagnostics.cplm = {
                lexReceiptSha256,
                totalTouchedVocab,
                maxTouchedVocab,
                lastTouchedVocab,
                ...(richgateActive !== null ? { richgateActive } : {}),
                ...(richgateSchema !== null ? { richgateSchema } : {}),
                ...(richgateSha256 !== null ? { richgateSha256 } : {}),
                ...(tree2DraftActive !== null ? { tree2DraftActive } : {}),
                ...(tree2DraftSchema !== null ? { tree2DraftSchema } : {}),
                ...(tree2DraftSha256 !== null ? { tree2DraftSha256 } : {}),
                ...(tree2BudgetActive !== null ? { tree2BudgetActive } : {}),
                ...(tree2BudgetSchema !== null ? { tree2BudgetSchema } : {}),
                ...(tree2BudgetSha256 !== null ? { tree2BudgetSha256 } : {}),
                ...(tree2LazyActive !== null ? { tree2LazyActive } : {}),
                ...(tree2LazySchema !== null ? { tree2LazySchema } : {}),
                ...(tree2LazySha256 !== null ? { tree2LazySha256 } : {}),
                ...(q8ProjectionBytes !== null ? { q8ProjectionBytes } : {}),
                ...(maxPointerKeyBytes !== null ? { maxPointerKeyBytes } : {}),
                ...(residentPayloadBytes !== null ? { residentPayloadBytes } : {}),
            };
            hasAny = true;
        }
    }

    const hasDiagLazy = Object.hasOwn(raw, "lazy_tree2");
    const hasCplmLazy = isObject(rawCplm) && Object.hasOwn(rawCplm, "lazy_tree2");
    if (hasDiagLazy || hasCplmLazy) {
        const diagLazy = hasDiagLazy ? parseLazyTree2Diagnostics(ownProp(raw, "lazy_tree2")) : null;
        const cplmLazy = hasCplmLazy ? parseLazyTree2Diagnostics(ownProp(rawCplm, "lazy_tree2")) : null;
        if (hasDiagLazy && hasCplmLazy) {
            if (
                diagLazy !== null &&
                cplmLazy !== null &&
                diagLazy.calls === cplmLazy.calls &&
                diagLazy.ordinaryB1 === cplmLazy.ordinaryB1 &&
                diagLazy.rootB2 === cplmLazy.rootB2 &&
                diagLazy.previewEvals === cplmLazy.previewEvals &&
                diagLazy.greedyFixedB3Plus === cplmLazy.greedyFixedB3Plus &&
                diagLazy.fallbackUncalibrated === cplmLazy.fallbackUncalibrated
            ) {
                diagnostics.lazyTree2 = diagLazy;
                hasAny = true;
            }
        } else {
            const single = hasDiagLazy ? diagLazy : cplmLazy;
            if (single !== null) {
                diagnostics.lazyTree2 = single;
                hasAny = true;
            }
        }
    }

    const rawSwa = ownProp(raw, "swa_rollback");
    if (isObject(rawSwa)) {
        const rollbackChecks = nonNegInt(ownProp(rawSwa, "rollback_checks"));
        const rollbackRejections = nonNegInt(ownProp(rawSwa, "rollback_rejections"));
        if (rollbackChecks !== null || rollbackRejections !== null) {
            diagnostics.swaRollback = { rollbackChecks, rollbackRejections };
            hasAny = true;
        }
    }

    const rawPlanner = ownProp(raw, "batch_planner");
    const batchPlanner = parseBatchPlannerDiagnostics(rawPlanner);
    if (batchPlanner !== null) {
        diagnostics.batchPlanner = batchPlanner;
        hasAny = true;
    }

    const preemption =
        parseBackendPreemptionDiagnostics(ownProp(raw, "preemption")) ??
        parseBackendPreemptionDiagnostics(rawPlanner);
    if (preemption !== null) {
        diagnostics.preemption = preemption;
        hasAny = true;
    }

    const moeRoutingTelemetry = parseMoeRoutingTelemetry(ownProp(raw, "moe_routing_telemetry"));
    if (moeRoutingTelemetry !== null) {
        diagnostics.moeRoutingTelemetry = moeRoutingTelemetry;
        hasAny = true;
    }

    const suffixCost = parseSuffixCostDiagnostics(ownProp(raw, "suffix_cost"));
    if (suffixCost !== null) {
        diagnostics.suffixCost = suffixCost;
        hasAny = true;
    }

    const concurrentSpecCostGate = parseConcurrentSpecCostGateDiagnostics(ownProp(raw, "concurrent_spec_cost_gate"));
    if (concurrentSpecCostGate !== null) {
        diagnostics.concurrentSpecCostGate = concurrentSpecCostGate;
        hasAny = true;
    }

    const kvRotation = parseKvRotation(ownProp(raw, "kv_rotation"));
    if (kvRotation !== null) {
        diagnostics.kvRotation = kvRotation;
        hasAny = true;
    }

    const lastPrefixCheckpointEvent = parseLastPrefixCheckpointEvent(ownProp(raw, "last_prefix_checkpoint_event"));
    if (lastPrefixCheckpointEvent !== null) {
        diagnostics.lastPrefixCheckpointEvent = lastPrefixCheckpointEvent;
        hasAny = true;
    }

    const rawFused = ownProp(raw, "fused_q4_cpu_moe_swiglu");
    if (isObject(rawFused)) {
        const fused = rawFused;
        const rawExec = ownProp(fused, "executed");
        let executed: boolean | null = null;
        let executedCount: number | null = null;
        if (typeof rawExec === "boolean") {
            executed = rawExec;
        } else {
            const execInt = nonNegInt(rawExec);
            if (execInt !== null) {
                executed = execInt > 0;
                executedCount = execInt;
            }
        }
        const residentBytes = nonNegInt(ownProp(fused, "resident_bytes"));
        const downHad32 = optBool(ownProp(fused, "down_had32"));
        const rawEnc = ownProp(fused, "down_encoding");
        const downEncoding =
            rawEnc === "native" || rawEnc === "already_had32_rotated" || rawEnc === "b5_had32" ? rawEnc : null;
        diagnostics.fusedQ4CpuMoeSwiglu = {
            requested: optBool(ownProp(fused, "requested")),
            effective: optBool(ownProp(fused, "effective")),
            executed,
            fallbackReason: boundedText(ownProp(fused, "fallback_reason")),
            ...(executedCount !== null ? { executedCount } : {}),
            ...(residentBytes !== null ? { residentBytes } : {}),
            ...(downHad32 !== null ? { downHad32 } : {}),
            ...(downEncoding !== null ? { downEncoding } : {}),
        };
        hasAny = true;
    }

    const fusedQ8LmHead = parseFusedQ8LmHeadDiagnostics(ownProp(raw, "fused_q8_lm_head"));
    if (fusedQ8LmHead !== null) {
        diagnostics.fusedQ8LmHead = fusedQ8LmHead;
        hasAny = true;
    }

    const treeDraftVerify = parseTreeDraftVerifyDiagnostics(ownProp(raw, "tree_draft_verify"));
    if (treeDraftVerify !== null) {
        diagnostics.treeDraftVerify = treeDraftVerify;
        hasAny = true;
    }

    const w2Repack = parseW2RepackDiagnostics(ownProp(raw, "w2_repack"));
    if (w2Repack !== undefined) {
        diagnostics.w2Repack = w2Repack;
        hasAny = true;
    }

    const speculativeDistribution = parseSpeculativeDistribution(ownProp(raw, "speculative_distribution"));
    if (speculativeDistribution !== null) {
        diagnostics.speculativeDistribution = speculativeDistribution;
        hasAny = true;
    }

    const prefixCoalescer = parsePrefixCoalescerDiagnostics(ownProp(raw, "prefix_coalescer"));
    if (prefixCoalescer !== null) {
        diagnostics.prefixCoalescer = prefixCoalescer;
        hasAny = true;
    }

    if (!hasAny && !context) {
        return undefined;
    }
    return {
        ...(hasAny ? { diagnostics } : {}),
        ...(context ? { context } : {}),
    };
}

function parseBackends(value: unknown): HealthBackend[] {
    if (!Array.isArray(value)) {
        return [];
    }
    const backends: HealthBackend[] = [];
    for (const b of value) {
        if (!isObject(b) || typeof b.name !== "string" || b.name === "") {
            continue;
        }
        const runtime = parseBackendDiagnostics(b.runtime);
        backends.push({
            name: b.name,
            available: typeof b.available === "boolean" ? b.available : null,
            capabilities: Array.isArray(b.capabilities) ? b.capabilities.filter((c): c is string => typeof c === "string") : [],
            ...(runtime ? { runtime } : {}),
        });
    }
    return backends;
}

const TOOL_CALLING_POSTURE_MODE_SET: ReadonlySet<string> = new Set(TOOL_CALLING_POSTURE_MODES);

/** Deep-clones a `HealthModelToolCallingPosture`, omitting undefined or non-boolean optional flags. */
export function cloneToolCallingPosture(posture: HealthModelToolCallingPosture): HealthModelToolCallingPosture {
    return {
        mode: posture.mode,
        ...(typeof posture.nativeTools === "boolean" ? { nativeTools: posture.nativeTools } : {}),
        ...(typeof posture.backendNativeTools === "boolean" ? { backendNativeTools: posture.backendNativeTools } : {}),
        ...(typeof posture.serverPromptInjectedTools === "boolean"
            ? { serverPromptInjectedTools: posture.serverPromptInjectedTools }
            : {}),
        structuredGrammar: typeof posture.structuredGrammar === "boolean" ? posture.structuredGrammar : null,
    };
}

function parseToolCallingPosture(value: unknown): HealthModelToolCallingPosture | null {
    if (!isObject(value)) {
        return null;
    }
    const rawMode = ownProp(value, "mode");
    if (typeof rawMode !== "string" || !TOOL_CALLING_POSTURE_MODE_SET.has(rawMode)) {
        return null;
    }
    const nativeTools = optBool(ownProp(value, "native_tools"));
    const backendNativeTools = optBool(ownProp(value, "backend_native_tools"));
    const serverPromptInjectedTools = optBool(ownProp(value, "server_prompt_injected_tools"));
    return {
        mode: rawMode as ToolCallingPostureMode,
        ...(nativeTools !== null ? { nativeTools } : {}),
        ...(backendNativeTools !== null ? { backendNativeTools } : {}),
        ...(serverPromptInjectedTools !== null ? { serverPromptInjectedTools } : {}),
        structuredGrammar: optBool(ownProp(value, "structured_grammar")),
    };
}

function parseModelSummary(m: unknown, requireNonEmptyId: boolean): HealthModelSummary | null {
    if (!isObject(m)) {
        return null;
    }
    const rawId = ownProp(m, "id");
    if (typeof rawId !== "string" || (requireNonEmptyId && rawId.length === 0)) {
        return null;
    }
    const rawSonder = ownProp(m, "sonder");
    const sonder = isObject(rawSonder) ? rawSonder : null;
    const rawSonderRuntime = sonder ? ownProp(sonder, "runtime") : undefined;
    const rawSonderCtx = isObject(rawSonderRuntime) ? ownProp(rawSonderRuntime, "context") : undefined;
    const sonderCtx = isObject(rawSonderCtx) ? rawSonderCtx : null;
    const rawToolPosture = sonder ? ownProp(sonder, "tool_calling_posture") : undefined;
    const toolPosture = isObject(rawToolPosture) ? rawToolPosture : null;

    const rawBackend = ownProp(m, "backend") ?? (sonder ? ownProp(sonder, "backend") : undefined);
    const footprint = parseModelFootprint(ownProp(m, "footprint") ?? (sonder ? ownProp(sonder, "footprint") : undefined));
    const resident = optBool(ownProp(m, "resident")) ?? (sonder ? optBool(ownProp(sonder, "resident")) : null);
    const contextLength =
        positiveCtxInt(ownProp(m, "context_length")) ?? (sonder ? positiveCtxInt(ownProp(sonder, "context_length")) : null);
    const configuredCtx =
        positiveCtxInt(ownProp(m, "configured_ctx")) ??
        (sonder ? positiveCtxInt(ownProp(sonder, "configured_ctx")) : null) ??
        (sonderCtx ? positiveCtxInt(ownProp(sonderCtx, "configured_ctx")) : null);
    const fittedCtx =
        positiveCtxInt(ownProp(m, "fitted_ctx")) ??
        (sonder ? positiveCtxInt(ownProp(sonder, "fitted_ctx")) : null) ??
        (sonderCtx ? positiveCtxInt(ownProp(sonderCtx, "fitted_ctx")) : null);
    const promptInjectedToolsReady =
        optBool(ownProp(m, "prompt_injected_tools_ready")) ??
        (sonder ? optBool(ownProp(sonder, "prompt_injected_tools_ready")) : null) ??
        (toolPosture ? optBool(ownProp(toolPosture, "server_prompt_injected_tools")) : null);
    const toolCallingPosture = toolPosture ? parseToolCallingPosture(toolPosture) : null;

    return {
        id: rawId,
        backend: typeof rawBackend === "string" ? rawBackend : null,
        ...(footprint !== null ? { footprint } : {}),
        ...(resident !== null ? { resident } : {}),
        ...(contextLength !== null ? { contextLength } : {}),
        ...(configuredCtx !== null ? { configuredCtx } : {}),
        ...(fittedCtx !== null ? { fittedCtx } : {}),
        ...(promptInjectedToolsReady !== null ? { promptInjectedToolsReady } : {}),
        ...(toolCallingPosture !== null ? { toolCallingPosture } : {}),
    };
}

function parseModels(value: unknown): HealthModelSummary[] {
    if (!Array.isArray(value)) {
        return [];
    }
    const models: HealthModelSummary[] = [];
    for (const m of value) {
        if (models.length >= MAX_MODELS) {
            break;
        }
        const parsed = parseModelSummary(m, false);
        if (parsed !== null) {
            models.push(parsed);
        }
    }
    return models;
}

/** Parses an OpenAI/SI `GET /v1/models` catalog document (`{ object: "list", data: [...] }`). */
export function parseModelsCatalog(value: unknown): HealthModelSummary[] {
    if (!isObject(value)) {
        return [];
    }
    const data = ownProp(value, "data");
    if (!Array.isArray(data)) {
        return [];
    }
    const models: HealthModelSummary[] = [];
    for (const item of data) {
        if (models.length >= MAX_MODELS) {
            break;
        }
        const parsed = parseModelSummary(item, true);
        if (parsed !== null) {
            models.push(parsed);
        }
    }
    return models;
}

function copyModelSummary(m: HealthModelSummary): HealthModelSummary {
    return {
        id: m.id,
        backend: m.backend,
        ...(m.footprint != null
            ? { footprint: { ram: m.footprint.ram, vram: m.footprint.vram } }
            : m.footprint !== undefined
              ? { footprint: m.footprint }
              : {}),
        ...(m.resident !== undefined ? { resident: m.resident } : {}),
        ...(m.contextLength !== undefined ? { contextLength: m.contextLength } : {}),
        ...(m.configuredCtx !== undefined ? { configuredCtx: m.configuredCtx } : {}),
        ...(m.fittedCtx !== undefined ? { fittedCtx: m.fittedCtx } : {}),
        ...(m.promptInjectedToolsReady !== undefined ? { promptInjectedToolsReady: m.promptInjectedToolsReady } : {}),
        ...(m.toolCallingPosture != null ? { toolCallingPosture: cloneToolCallingPosture(m.toolCallingPosture) } : {}),
    };
}

/** Enriches `baseModels` with `/v1/models` catalog fields and appends unseen models (immutable, capped at `MAX_MODELS`). */
export function mergeModelsCatalog(
    baseModels: readonly HealthModelSummary[],
    catalogModels: readonly HealthModelSummary[],
): HealthModelSummary[] {
    const byId = new Map<string, HealthModelSummary>();
    for (const cat of catalogModels) {
        if (!byId.has(cat.id)) {
            byId.set(cat.id, cat);
        }
    }
    const out: HealthModelSummary[] = [];
    const seen = new Set<string>();
    for (const base of baseModels) {
        if (out.length >= MAX_MODELS) {
            break;
        }
        seen.add(base.id);
        const cat = byId.get(base.id);
        if (!cat) {
            out.push(copyModelSummary(base));
            continue;
        }
        const merged: HealthModelSummary = {
            id: base.id,
            backend: base.backend !== null ? base.backend : cat.backend,
        };
        const footprint = base.footprint ?? cat.footprint;
        if (footprint != null) {
            merged.footprint = { ram: footprint.ram, vram: footprint.vram };
        } else if (base.footprint !== undefined || cat.footprint !== undefined) {
            (merged as { footprint: HealthModelFootprint | null }).footprint = null;
        }
        const resident = cat.resident ?? base.resident;
        if (resident !== undefined) {
            merged.resident = resident;
        }
        const contextLength = cat.contextLength ?? base.contextLength;
        if (contextLength !== undefined) {
            merged.contextLength = contextLength;
        }
        const configuredCtx = cat.configuredCtx ?? base.configuredCtx;
        if (configuredCtx !== undefined) {
            merged.configuredCtx = configuredCtx;
        }
        const fittedCtx = cat.fittedCtx ?? base.fittedCtx;
        if (fittedCtx !== undefined) {
            merged.fittedCtx = fittedCtx;
        }
        const promptInjectedToolsReady = cat.promptInjectedToolsReady ?? base.promptInjectedToolsReady;
        if (promptInjectedToolsReady !== undefined) {
            merged.promptInjectedToolsReady = promptInjectedToolsReady;
        }
        const toolCallingPosture = cat.toolCallingPosture ?? base.toolCallingPosture;
        if (toolCallingPosture != null) {
            merged.toolCallingPosture = cloneToolCallingPosture(toolCallingPosture);
        }
        out.push(merged);
    }
    for (const cat of catalogModels) {
        if (out.length >= MAX_MODELS) {
            break;
        }
        if (seen.has(cat.id)) {
            continue;
        }
        seen.add(cat.id);
        out.push(copyModelSummary(cat));
    }
    return out;
}

/** Parses `gpus[]` from `/v1/sonder/health` or `/v1/sonder/node` (`gpu_inventory_json`). */
export function parseGpuInventory(value: unknown): HealthGpuDevice[] {
    if (!Array.isArray(value)) {
        return [];
    }
    const gpus: HealthGpuDevice[] = [];
    for (const raw of value) {
        if (gpus.length >= MAX_GPUS) {
            break;
        }
        if (!isObject(raw)) {
            continue;
        }
        const id = boundedText(raw.id);
        const name = boundedText(raw.name) ?? id;
        if (id === null && name === null) {
            continue;
        }
        gpus.push({
            id: id ?? `gpu:${gpus.length}`,
            name: name ?? id!,
            vendor: boundedText(raw.vendor),
            vendorId: nonNegInt(raw.vendor_id),
            deviceId: nonNegInt(raw.device_id),
            dedicatedTotalMib: nonNegInt(raw.dedicated_total_mib),
            dedicatedFreeMib: nonNegInt(raw.dedicated_free_mib),
            sharedTotalMib: nonNegInt(raw.shared_total_mib),
            effectiveVramMib: nonNegInt(raw.effective_vram_mib),
            effectiveFreeVramMib: nonNegInt(raw.effective_free_vram_mib),
            isIntegratedUma: typeof raw.is_integrated_uma === "boolean" ? raw.is_integrated_uma : null,
            backendHint: boundedText(raw.backend_hint),
            source: boundedText(raw.source),
        });
    }
    return gpus;
}

/** Parses `gpu_pool` from `/v1/sonder/node` or `/v1/sonder/health` (`gpu_pool_summary_to_json`). */
export function parseGpuPool(value: unknown): HealthGpuPool | null {
    if (!isObject(value)) {
        return null;
    }
    const recommendedDevices: string[] = [];
    if (Array.isArray(value.recommended_devices)) {
        for (const item of value.recommended_devices) {
            if (recommendedDevices.length >= MAX_RECOMMENDED_DEVICES) {
                break;
            }
            const t = boundedText(item);
            if (t !== null) {
                recommendedDevices.push(t);
            }
        }
    }
    const parsed: HealthGpuPool = {
        discreteVramMib: nonNegInt(value.discrete_vram_mib),
        integratedUmaVramMib: nonNegInt(value.integrated_uma_vram_mib),
        combinedGpuVramMib: nonNegInt(value.combined_gpu_vram_mib),
        discreteFreeVramMib: nonNegInt(value.discrete_free_vram_mib),
        integratedUmaFreeVramMib: nonNegInt(value.integrated_uma_free_vram_mib),
        combinedFreeGpuVramMib: nonNegInt(value.combined_free_gpu_vram_mib),
        discreteGpuCount: nonNegInt(value.discrete_gpu_count),
        integratedUmaGpuCount: nonNegInt(value.integrated_uma_gpu_count),
        hybridVulkanPoolAvailable:
            typeof value.hybrid_vulkan_pool_available === "boolean" ? value.hybrid_vulkan_pool_available : null,
        recommendedDevices,
        llamaArgDevice: boundedText(value.llama_arg_device),
    };
    const hasAnyField =
        parsed.discreteVramMib !== null ||
        parsed.integratedUmaVramMib !== null ||
        parsed.combinedGpuVramMib !== null ||
        parsed.discreteFreeVramMib !== null ||
        parsed.integratedUmaFreeVramMib !== null ||
        parsed.combinedFreeGpuVramMib !== null ||
        parsed.discreteGpuCount !== null ||
        parsed.integratedUmaGpuCount !== null ||
        parsed.hybridVulkanPoolAvailable !== null ||
        parsed.recommendedDevices.length > 0 ||
        parsed.llamaArgDevice !== null;
    return hasAnyField ? parsed : null;
}

function nonNegNum(v: unknown): number | null {
    return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

function parseKvSnapshot(value: unknown): HealthKvSnapshot | null {
    if (!isObject(value)) {
        return null;
    }
    return {
        scope: boundedText(value.scope),
        blockSizeTokens: nonNegInt(value.block_size_tokens),
        totalBlocks: nonNegInt(value.total_blocks),
        freeBlocks: nonNegInt(value.free_blocks),
        cachedBlocks: nonNegInt(value.cached_blocks),
        pinnedBlocks: nonNegInt(value.pinned_blocks),
        sharedBlocks: nonNegInt(value.shared_blocks),
        sequences: nonNegInt(value.sequences),
        prefixHitBlocks: nonNegInt(value.prefix_hit_blocks),
        avoidedPrefillTokens: nonNegInt(value.avoided_prefill_tokens),
        evictions: nonNegInt(value.evictions),
    };
}

function numberMap(value: unknown): Map<string, number> {
    const out = new Map<string, number>();
    if (!isObject(value)) {
        return out;
    }
    for (const [k, v] of Object.entries(value)) {
        const n = nonNegNum(v);
        if (n !== null && k.length <= MAX_TEXT_LEN && out.size < MAX_CAPABILITIES) {
            out.set(k, n);
        }
    }
    return out;
}

function parseSchedulerCounters(value: unknown): HealthSchedulerCounters | null {
    if (!isObject(value)) {
        return null;
    }
    return { values: numberMap({ ...value, preemptions: undefined }), preemptions: numberMap(value.preemptions) };
}

/** Parses `scheduler` from `/v1/sonder/health`; null (treated as absent) unless it is an object. Never throws. */
export function parseScheduler(value: unknown): HealthScheduler | null {
    if (!isObject(value)) {
        return null;
    }
    return {
        mode: boundedText(value.mode),
        active: typeof value.active === "boolean" ? value.active : null,
        kv: parseKvSnapshot(value.kv),
        counters: parseSchedulerCounters(value.counters),
    };
}

/** Reads the fields Observatory uses from `/v1/sonder/health`; null when the document has no backend list. */
export function parseHealth(value: unknown): ProducerHealth | null {
    if (!isObject(value) || !Array.isArray(value.backends)) {
        return null;
    }
    const backends = parseBackends(value.backends);
    const models = parseModels(value.models);
    const telemetry = isObject(value.telemetry) ? value.telemetry : null;
    const out: ProducerHealth = {
        backends,
        models,
        telemetryLevel: telemetry && typeof telemetry.level === "string" ? telemetry.level : null,
    };
    const instanceId =
        boundedText(value.instance_id) ??
        (isObject(value.producer) ? boundedText(value.producer.instance_id) : null);
    if (instanceId !== null) {
        out.instanceId = instanceId;
    }
    if (Array.isArray(value.gpus)) {
        out.gpus = parseGpuInventory(value.gpus);
    }
    const gpuPool = parseGpuPool(value.gpu_pool);
    if (gpuPool !== null) {
        out.gpuPool = gpuPool;
    }
    const combined = nonNegInt(value.combined_gpu_vram_mib) ?? gpuPool?.combinedGpuVramMib ?? null;
    if (combined !== null) {
        out.combinedGpuVramMib = combined;
    }
    const scheduler = parseScheduler(value.scheduler);
    if (scheduler !== null) {
        out.scheduler = scheduler;
    }
    const rawWarmup = ownProp(value, "warmup") ?? (isObject(ownProp(value, "npu")) ? ownProp(ownProp(value, "npu") as Record<string, unknown>, "warmup") : undefined);
    const warmup = parseNpuWarmup(rawWarmup);
    if (warmup !== null) {
        out.warmup = warmup;
    }
    const rawResidency = ownProp(value, "residency");
    if (isObject(rawResidency)) {
        const dynamicKvCapacity = parseDynamicKvCapacity(ownProp(rawResidency, "dynamic_kv_capacity"));
        if (dynamicKvCapacity !== null) {
            out.residency = { dynamicKvCapacity };
        }
    }
    const devicePolicy = readDevicePolicy(ownProp(value, "device_policy"));
    if (devicePolicy !== null) {
        out.devicePolicy = devicePolicy;
    }
    const taskScheduleSummary = parseTaskScheduleSummary(ownProp(value, "task_schedule_summary"));
    if (taskScheduleSummary !== null) {
        out.taskScheduleSummary = taskScheduleSummary;
    }
    const igpuSchedulePlan = parseIgpuSchedulePlan(ownProp(value, "igpu_schedule_plan"));
    if (igpuSchedulePlan !== null) {
        out.igpuSchedulePlan = igpuSchedulePlan;
    }
    const deviceHealth = parseDeviceHealthSnapshot(ownProp(value, "device_health"));
    if (deviceHealth !== null) {
        out.deviceHealth = deviceHealth;
    }
    const accelerationStatus = parseAccelerationStatus(ownProp(value, "acceleration_status"));
    if (accelerationStatus !== null) {
        out.accelerationStatus = accelerationStatus;
    }
    const predictionRepromptStatus = parsePredictionRepromptStatus(ownProp(value, "prediction_reprompt_status"));
    if (predictionRepromptStatus !== null) {
        out.predictionRepromptStatus = predictionRepromptStatus;
    }
    const kvHintInspect = parseKvHintInspectReceipt(ownProp(value, "kv_hint_inspect"));
    if (kvHintInspect !== null) {
        out.kvHintInspect = kvHintInspect;
    }
    const w2TierPlan = parseW2RepackPlanReceipt(ownProp(value, "w2_tier_plan"));
    if (w2TierPlan !== null) {
        out.w2TierPlan = w2TierPlan;
    }
    const fusedQ8LmHead = parseFusedQ8LmHeadDiagnostics(ownProp(value, "fused_q8_lm_head"));
    if (fusedQ8LmHead !== null) {
        out.fusedQ8LmHead = fusedQ8LmHead;
    }
    const treeDraftVerify = parseTreeDraftVerifyDiagnostics(ownProp(value, "tree_draft_verify"));
    if (treeDraftVerify !== null) {
        out.treeDraftVerify = treeDraftVerify;
    }
    const prefixCoalescer = parsePrefixCoalescerDiagnostics(ownProp(value, "prefix_coalescer"));
    if (prefixCoalescer !== null) {
        out.prefixCoalescer = prefixCoalescer;
    }
    return out;
}

/** Parses `/v1/sonder/node` (`sonder.inference.node/1`); null when the payload is not a valid node object. */
export function parseNode(value: unknown): ProducerNode | null {
    if (!isObject(value)) {
        return null;
    }
    const schema = boundedText(value.schema);
    if (schema !== null && !schema.startsWith("sonder.inference.node/")) {
        return null;
    }
    const hasNodeShape =
        schema !== null ||
        Array.isArray(value.gpus) ||
        isObject(value.gpu_pool) ||
        nonNegInt(value.combined_gpu_vram_mib) !== null;
    if (!hasNodeShape) {
        return null;
    }
    const gpus = parseGpuInventory(value.gpus);
    const gpuPool = parseGpuPool(value.gpu_pool);
    const combinedGpuVramMib = nonNegInt(value.combined_gpu_vram_mib) ?? gpuPool?.combinedGpuVramMib ?? null;
    const capabilities: Record<string, boolean> = {};
    if (isObject(value.capabilities)) {
        let count = 0;
        for (const [k, v] of Object.entries(value.capabilities)) {
            if (count >= MAX_CAPABILITIES) {
                break;
            }
            if (typeof v === "boolean" && k.length > 0 && k.length <= MAX_TEXT_LEN) {
                capabilities[k] = v;
                count += 1;
            }
        }
    }
    const rawWarmup = ownProp(value, "warmup") ?? (isObject(ownProp(value, "npu")) ? ownProp(ownProp(value, "npu") as Record<string, unknown>, "warmup") : undefined);
    const warmup = parseNpuWarmup(rawWarmup);
    const rawResidency = ownProp(value, "residency");
    const dynamicKvCapacity = isObject(rawResidency) ? parseDynamicKvCapacity(ownProp(rawResidency, "dynamic_kv_capacity")) : null;
    const devicePolicy = readDevicePolicy(ownProp(value, "device_policy"));
    const taskScheduleSummary = parseTaskScheduleSummary(ownProp(value, "task_schedule_summary"));
    const igpuSchedulePlan = parseIgpuSchedulePlan(ownProp(value, "igpu_schedule_plan"));
    const deviceHealth = parseDeviceHealthSnapshot(ownProp(value, "device_health"));
    const accelerationStatus = parseAccelerationStatus(ownProp(value, "acceleration_status"));
    const predictionRepromptStatus = parsePredictionRepromptStatus(ownProp(value, "prediction_reprompt_status"));
    const kvHintInspect = parseKvHintInspectReceipt(ownProp(value, "kv_hint_inspect"));
    const w2TierPlan = parseW2RepackPlanReceipt(ownProp(value, "w2_tier_plan"));
    const fusedQ8LmHead = parseFusedQ8LmHeadDiagnostics(ownProp(value, "fused_q8_lm_head"));
    const treeDraftVerify = parseTreeDraftVerifyDiagnostics(ownProp(value, "tree_draft_verify"));
    const prefixCoalescer = parsePrefixCoalescerDiagnostics(ownProp(value, "prefix_coalescer"));
    return {
        schema,
        nodeId: boundedText(value.node_id),
        instanceId: boundedText(value.instance_id),
        platform: boundedText(value.platform),
        version: boundedText(value.version),
        synthetic: value.synthetic === true,
        gpus,
        combinedGpuVramMib,
        gpuPool,
        capabilities,
        backends: parseBackends(value.backends),
        models: parseModels(value.models),
        ...(warmup !== null ? { warmup } : {}),
        ...(dynamicKvCapacity !== null ? { residency: { dynamicKvCapacity } } : {}),
        ...(devicePolicy !== null ? { devicePolicy } : {}),
        ...(taskScheduleSummary !== null ? { taskScheduleSummary } : {}),
        ...(igpuSchedulePlan !== null ? { igpuSchedulePlan } : {}),
        ...(deviceHealth !== null ? { deviceHealth } : {}),
        ...(accelerationStatus !== null ? { accelerationStatus } : {}),
        ...(predictionRepromptStatus !== null ? { predictionRepromptStatus } : {}),
        ...(kvHintInspect !== null ? { kvHintInspect } : {}),
        ...(w2TierPlan !== null ? { w2TierPlan } : {}),
        ...(fusedQ8LmHead !== null ? { fusedQ8LmHead } : {}),
        ...(treeDraftVerify !== null ? { treeDraftVerify } : {}),
        ...(prefixCoalescer !== null ? { prefixCoalescer } : {}),
    };
}

// ---------------------------------------------------------------------------
// Strict SSRF host & URL guards for discovery links (`links.health` / `links.node`)
// ---------------------------------------------------------------------------

const BLOCKED_METADATA_HOSTS = new Set(["metadata.google.internal", "metadata", "instance-data"]);
const LOCAL_DOMAIN_RE =
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.(?:local|home\.arpa)$/;

function parseIpv4Octets(host: string): [number, number, number, number] | null {
    const parts = host.split(".");
    if (parts.length !== 4) {
        return null;
    }
    const nums: number[] = [];
    for (const part of parts) {
        if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) {
            return null;
        }
        const n = Number(part);
        if (!Number.isInteger(n) || n < 0 || n > 255) {
            return null;
        }
        nums.push(n);
    }
    return nums as [number, number, number, number];
}

function isPrivateOrLoopbackIpv4(octets: readonly [number, number, number, number]): boolean {
    const [a, b] = octets;
    if (a === 127) {
        return true; // 127.0.0.0/8 loopback
    }
    if (a === 10) {
        return true; // 10.0.0.0/8 RFC 1918
    }
    if (a === 172 && b >= 16 && b <= 31) {
        return true; // 172.16.0.0/12 RFC 1918
    }
    if (a === 192 && b === 168) {
        return true; // 192.168.0.0/16 RFC 1918
    }
    // Explicitly rejects 0.0.0.0/8, 169.254.0.0/16 (link-local / cloud IMDS), multicast, and all public IPv4.
    return false;
}

function extractMappedIpv4FromIpv6(ip6: string): [number, number, number, number] | null {
    // Dotted form: ::ffff:a.b.c.d
    const dotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(ip6);
    if (dotted) {
        return parseIpv4Octets(dotted[1]!);
    }
    // Canonical WHATWG URL hex-pair form: ::ffff:xxxx:yyyy
    const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip6);
    if (hex) {
        const hi = parseInt(hex[1]!, 16);
        const lo = parseInt(hex[2]!, 16);
        return [(hi >>> 8) & 0xff, hi & 0xff, (lo >>> 8) & 0xff, lo & 0xff];
    }
    return null;
}

/**
 * Strict SSRF host allowlist for `/v1/sonder/node` fetches:
 * - Loopback (`localhost`, `127.0.0.0/8`, `[::1]`)
 * - Private RFC 1918 IPv4 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`)
 * - Private RFC 4193 IPv6 ULA (`fc00::/7`, excluding link-local `fe80::/10` and unspecified `::`)
 * - Local LAN domains (`.local`, `.home.arpa`)
 *
 * Explicitly rejects cloud metadata endpoints (`169.254.169.254`,
 * `metadata.google.internal`), IPv4-mapped IPv6 bypasses (`[::ffff:169.254.169.254]`,
 * `[::ffff:8.8.8.8]`), link-local addresses, and public hosts.
 */
export function isAllowedNodeHost(hostname: string): boolean {
    const raw = hostname.trim().toLowerCase();
    if (raw.length === 0 || raw.endsWith(".")) {
        return false;
    }
    const bare = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
    if (bare.length === 0 || BLOCKED_METADATA_HOSTS.has(bare)) {
        return false;
    }
    if (bare === "localhost" || bare === "::1") {
        return true;
    }
    if (bare.includes(":")) {
        const mapped = extractMappedIpv4FromIpv6(bare);
        if (mapped !== null) {
            return isPrivateOrLoopbackIpv4(mapped);
        }
        // Strict IPv6 hex/colon syntax only (no zone IDs `%eth0` or non-hex suffixes).
        if (!/^[0-9a-f:]+$/.test(bare) || bare.includes(":::")) {
            return false;
        }
        // RFC 4193 Unique Local Address fc00::/7 (first 16-bit group fc00..fdff), never fe80::/10 link-local or ::.
        const firstGroup = bare.split(":")[0] ?? "";
        if (/^[0-9a-f]{1,4}$/.test(firstGroup)) {
            const val = parseInt(firstGroup, 16);
            if (val >= 0xfc00 && val <= 0xfdff) {
                return true;
            }
        }
        return false;
    }
    const ipv4 = parseIpv4Octets(bare);
    if (ipv4 !== null) {
        return isPrivateOrLoopbackIpv4(ipv4);
    }
    // Only explicit RFC-valid mDNS/LAN suffixes; never `.internal` or public domains.
    return LOCAL_DOMAIN_RE.test(bare);
}

function isHttpUrl(url: URL): boolean {
    return url.protocol === "http:" || url.protocol === "https:";
}

function validateNodeFetchUrl(rawUrl: string): URL | null {
    try {
        const url = new URL(rawUrl);
        if (!isHttpUrl(url)) {
            return null;
        }
        if (endpointPolicyViolation(url) !== null) {
            return null;
        }
        if (!isAllowedNodeHost(url.hostname)) {
            return null;
        }
        return url;
    } catch {
        return null;
    }
}

function sameOriginPolicyUrl(discoveryUrl: string, link: unknown): string | null {
    if (typeof link !== "string" || link === "") {
        return null;
    }
    try {
        const base = new URL(discoveryUrl);
        const url = new URL(link, base);
        if (!isHttpUrl(url) || url.origin !== base.origin) {
            return null;
        }
        if (endpointPolicyViolation(url) !== null) {
            return null;
        }
        return url.href;
    } catch {
        return null;
    }
}

/** Resolves a discovery `links.health` against the discovery URL; null unless same-origin and policy-valid. */
export function healthUrl(discoveryUrl: string, link: unknown): string | null {
    return sameOriginPolicyUrl(discoveryUrl, link);
}

/** Resolves a discovery `links.models` against the discovery URL; null unless same-origin and policy-valid. */
export function modelsUrl(discoveryUrl: string, link: unknown): string | null {
    return sameOriginPolicyUrl(discoveryUrl, link);
}

/**
 * Resolves a discovery `links.node` (`/v1/sonder/node`) against the discovery URL;
 * null unless it stays strictly on the same origin, passes endpoint policy (no
 * credentials/secret query params; HTTPS for non-loopback), and targets an
 * allowlisted loopback or private-network host.
 */
export function nodeUrl(discoveryUrl: string, link: unknown): string | null {
    if (typeof link !== "string" || link === "") {
        return null;
    }
    try {
        const base = new URL(discoveryUrl);
        const url = new URL(link, base);
        if (!isHttpUrl(url) || url.origin !== base.origin) {
            return null;
        }
        if (endpointPolicyViolation(url) !== null) {
            return null;
        }
        if (!isAllowedNodeHost(url.hostname)) {
            return null;
        }
        return url.href;
    } catch {
        return null;
    }
}

export async function fetchProducerHealth(
    url: string,
    options: { token?: string; fetch?: FetchLike; timeoutMs?: number } = {},
): Promise<ProducerHealth | null> {
    const fetchImpl: FetchLike = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? HEALTH_TIMEOUT_MS);
    const headers: Record<string, string> = { Accept: "application/json", "Cache-Control": "no-store" };
    if (options.token !== undefined) {
        headers.Authorization = `Bearer ${options.token}`;
    }
    try {
        const response = await fetchImpl(url, {
            headers,
            signal: controller.signal,
            cache: "no-store",
            credentials: NO_CREDENTIALS,
            redirect: NO_REDIRECTS,
        });
        // Health answers 503 while starting or draining but still describes the backends.
        if (isRedirect(response) || (!response.ok && response.status !== 503)) {
            await response.body?.cancel().catch(() => undefined);
            return null;
        }
        const read = await readBoundedText(response, MAX_HEALTH_BYTES);
        return read.ok ? parseHealth(JSON.parse(read.text)) : null;
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

/** Fetches `links.models` (`GET /v1/models`) with strict policy validation, no redirects, no credentials, bounded size, and silent failure. */
export async function fetchProducerModels(
    url: string,
    options: { token?: string; fetch?: FetchLike; timeoutMs?: number } = {},
): Promise<HealthModelSummary[] | null> {
    let validatedHref: string;
    try {
        const parsed = new URL(url);
        if (!isHttpUrl(parsed) || endpointPolicyViolation(parsed) !== null) {
            return null;
        }
        validatedHref = parsed.href;
    } catch {
        return null;
    }
    const fetchImpl: FetchLike = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? HEALTH_TIMEOUT_MS);
    const headers: Record<string, string> = { Accept: "application/json", "Cache-Control": "no-store" };
    if (options.token !== undefined) {
        headers.Authorization = `Bearer ${options.token}`;
    }
    try {
        const response = await fetchImpl(validatedHref, {
            headers,
            signal: controller.signal,
            cache: "no-store",
            credentials: NO_CREDENTIALS,
            redirect: NO_REDIRECTS,
        });
        if (isRedirect(response) || !response.ok) {
            await response.body?.cancel().catch(() => undefined);
            return null;
        }
        const read = await readBoundedText(response, MAX_HEALTH_BYTES);
        return read.ok ? parseModelsCatalog(JSON.parse(read.text)) : null;
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Fetches `links.node` (`/v1/sonder/node`) with defense-in-depth SSRF validation,
 * no redirects, no credentials, bounded response size, and silent failure.
 */
export async function fetchProducerNode(
    url: string,
    options: { token?: string; fetch?: FetchLike; timeoutMs?: number } = {},
): Promise<ProducerNode | null> {
    const validated = validateNodeFetchUrl(url);
    if (validated === null) {
        return null;
    }
    const fetchImpl: FetchLike = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? HEALTH_TIMEOUT_MS);
    const headers: Record<string, string> = { Accept: "application/json", "Cache-Control": "no-store" };
    if (options.token !== undefined) {
        headers.Authorization = `Bearer ${options.token}`;
    }
    try {
        const response = await fetchImpl(validated.href, {
            headers,
            signal: controller.signal,
            cache: "no-store",
            credentials: NO_CREDENTIALS,
            redirect: NO_REDIRECTS,
        });
        if (isRedirect(response) || !response.ok) {
            await response.body?.cancel().catch(() => undefined);
            return null;
        }
        const read = await readBoundedText(response, MAX_NODE_BYTES);
        return read.ok ? parseNode(JSON.parse(read.text)) : null;
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}
