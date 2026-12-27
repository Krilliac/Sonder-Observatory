/**
 * Recording hygiene for exports (docs/SECURITY_PRIVACY.md: "export warns when
 * full text/tool payloads are present"). exportSession() refuses to write a
 * sensitive export unless the caller passes an explicit acknowledgement, so
 * every save path (browser download and the desktop `save_export` command)
 * goes through the same check.
 */
import {
    MOE_ROUTING_TELEMETRY_SCHEMA,
    PREFIX_CHECKPOINT_KEYS,
    PROVIDER_BINDING_IDS,
    PROVIDER_BINDING_TIERS,
    PROVIDER_BINDING_TOKEN_RE,
    SHARED_SECRET_VALUE_PATTERNS,
    TASK_SCHEDULE_SUMMARY_KEYS,
    TASK_SCHEDULE_SUMMARY_SCHEMA,
    isCanonicalU64DecimalString,
    isLowerSha256Hex,
    isValidPrefixCheckpointFieldValue,
    parseAccelerationStatus,
    parseAccelerationStatusEnvelope,
    parseIgpuSchedulePlan,
    parseIgpuSchedulePlanEnvelope,
    parseKvHintInspectReceipt,
    parseKvHintInspectReceiptEnvelope,
    parseKvRotation,
    parseLastPrefixCheckpointEvent,
    parseLazyTree2Diagnostics,
    parsePredictionRepromptEnvelope,
    parsePredictionRepromptStatus,
    parsePrepackerStatus,
    parsePrepackerStatusEnvelope,
    parseTaskScheduleSummary,
    parseTaskScheduleSummaryEnvelope,
    parseW2RepackPlanReceipt,
    parseW2RepackPlanReceiptEnvelope,
    readDevicePolicy,
    readPreemptionVictimAction,
    readRichgateSchema,
    readSpecSuspendReason,
    readTree2BudgetSchema,
    readTree2DraftSchema,
    readTree2LazySchema,
} from "../ingest/live/diagnosticsSchemas";
import {
    isAllowedNpuWarmupErrorCategory,
    readNpuWarmupState,
    readNpuWarmupTarget,
} from "../ingest/live/npuWarmup";
import {
    KNOWN_EVENT_KEYS,
    KNOWN_PRODUCER_KEYS,
    KNOWN_SAMPLING_KEYS,
    MAX_ATTRIBUTE_DEPTH,
    MAX_ATTRIBUTE_NODES,
    NULLABLE_ID_FIELDS,
    type ObservatoryEvent,
} from "../protocol/events";
import { readEffectiveSpecMethod } from "../query/attributes";
import { createHistoryBookmarkQuery, type HistoryBookmarkIndex, type HistoryBookmarkStats } from "../query/historyBookmark";
import { registerIndexStatsGetter } from "../query/indexStatsRegistry";
import { readCplmLexFormat } from "../query/sharedPrefix";
import { getHistoryListenerCount, isOrdered } from "../replay/lookup";
import { filterEvents, isFullRange, type ExportRange } from "./filter";
import { stripUnsafeControls } from "./svg";

export interface ExportSensitivity {
    /** True when the export must not be written without an acknowledged warning. */
    sensitive: boolean;
    /** A session declared full text capture, or events carry plaintext token text. */
    fullText: boolean;
    /** Exported tool events carry unredacted arguments / results. */
    toolPayloads: boolean;
    /** Exported events carry credential/secret keys or secret-shaped token values. */
    secrets: boolean;
    /** True when any payload exceeded the scan depth or node budget (fail-closed). */
    unverifiedPayloads?: boolean;
    /** Number of exported events that exceeded the scan depth or node budget. */
    unverifiedPayloadEvents?: number;
    /** True when events carry unrecognized free-form/textual attributes outside the content-free allowlist. */
    unrecognizedText?: boolean;
    /** Number of exported events carrying unrecognized free-form/textual attributes. */
    unrecognizedTextEvents?: number;
    /** Declared capture policy of the source session(s); "unspecified" if absent. */
    capturePolicy: string;
    /** Number of exported events carrying plaintext prompt/output text. */
    fullTextEvents: number;
    /** Number of exported tool events with an unredacted payload. */
    toolPayloadEvents: number;
    /** Number of exported events with detected secret keys or values. */
    secretEvents: number;
}

/** `text_capture` values that mean plaintext is recorded (protocol: "full"; Sonder-Inference: "on"). */
const FULL_TEXT_POLICIES = new Set(["full", "on", "true"]);
/** `text_capture` values that explicitly promise content-free telemetry. */
const CAPTURE_OFF_POLICIES = new Set(["off", "none", "false"]);
const SESSION_DECLARATIONS = new Set(["session.started", "session.created"]);
const TOOL_PAYLOAD_KEYS: ReadonlySet<string> = new Set([
    "args",
    "arguments",
    "input",
    "result",
    "output",
    "payload",
    "content",
    "params",
    "parameters",
    "stdout",
    "stderr",
    "command",
    "body",
    "tool_input",
    "tool_output",
    "tool_result",
    "raw_args",
    "raw_input",
    "raw_output",
]);
/**
 * Attributes that carry prompt or output text on any event (checked at top level
 * and inside nested objects). `token_text` is this repo's fixture shape;
 * Sonder-Inference sends captured chunk text as `text` on inference.token.generated.
 */
const TEXT_KEYS: ReadonlySet<string> = new Set([
    "token_text",
    "prompt",
    "system_prompt",
    "user_prompt",
    "prompt_text",
    "response",
    "response_text",
    "completion",
    "completion_text",
    "messages",
    "input_text",
    "output_text",
    "reasoning_content",
    "thinking",
    "assistant_message",
    "user_message",
]);
const TEXT_FIELD_EVENTS: ReadonlySet<string> = new Set([
    "inference.token.generated",
    "inference.chunk.generated",
    "agent.message",
]);
const SECRET_KEYS: ReadonlySet<string> = new Set([
    "authorization",
    "proxy_authorization",
    "api_key",
    "apikey",
    "x_api_key",
    "x_auth_token",
    "access_token",
    "refresh_token",
    "id_token",
    "auth_token",
    "bearer_token",
    "session_token",
    "oauth_token",
    "jwt",
    "secret",
    "client_secret",
    "api_secret",
    "token_secret",
    "webhook_secret",
    "password",
    "passwd",
    "pwd",
    "private_key",
    "signing_key",
    "encryption_key",
    "master_key",
    "ssh_key",
    "credential",
    "credentials",
    "cookie",
    "set_cookie",
    "auth_header",
    "capability",
    "capability_token",
]);

/**
 * Closed allowlist of content-free structural/telemetry string attribute keys
 * across Sonder-Inference, Sonder Runtime, Sonder X-ray, and Observatory schemas
 * (Daybreak #7: fail-closed warning for unrecognized free-form/prose string fields).
 */
const CONTENT_FREE_ATTRIBUTE_KEYS: ReadonlySet<string> = new Set([
    // Session / engine / producer / lifecycle
    "role",
    "version",
    "commit",
    "platform",
    "text_capture",
    "capture_policy",
    "default_generation_provider",
    "embedding_provider",
    "fallbacks",
    "host",
    "api_version",
    "capabilities",
    "region",
    "environment",
    "env",
    "stream",
    // Model / backend / hardware / device / X-ray
    "backend",
    "backend_hint",
    "model",
    "model_id",
    "model_file",
    "model_instance_id",
    "requested_model",
    "si_model",
    "si_instance_id",
    "gguf_name",
    "architecture",
    "family",
    "format",
    "quantization",
    "parameter_size",
    "chat_template",
    "split_mode",
    "offload_source",
    "main_gpu",
    "device",
    "device_id",
    "devices",
    "kind",
    "name",
    "vendor",
    "luid",
    "probe",
    "fit_outcome",
    "status",
    "engine",
    "process_name",
    "hard_fault_tracing",
    // Request / route / scheduler / KV / sampling / token / orchestration
    "surface",
    "workload",
    "priority",
    "sampler",
    "operation",
    "provider",
    "from_provider",
    "to_provider",
    "mode",
    "band",
    "recommended_tiers",
    "recommended_devices",
    "llama_arg_device",
    "fanout_scope",
    "outcome",
    "stop",
    "stop_reason",
    "terminal_status",
    "reason_code",
    "error_code",
    "code",
    "severity",
    "source",
    "scope",
    "action",
    "budget",
    "level",
    "unit",
    "probability_basis",
    "kv_tile_quant",
    "type_k",
    "type_v",
    "k_type",
    "v_type",
    "delivery",
    "state",
    "request_id",
    "parent_request_id",
    "run_id",
    "session_id",
    "agent_id",
    "child_id",
    "parent",
    "delegation_id",
    "compaction_id",
    "task_id",
    "task_hash",
    "args_hash",
    "tool",
    "tool_call_id",
    "target",
    "op_type",
    "operator",
    "layer",
    "ctx",
    "tensor",
    "tensors",
    "group",
    "type",
    "dedicated_bytes",
    "shared_bytes",
    "shared_baseline_bytes",
    "spill_threshold_bytes",
    "ignored_bytes",
]);

const ADDITIVE_STRUCTURAL_KEYS: ReadonlySet<string> = new Set([
    "region",
    "reason",
    "env",
    "environment",
    "cluster",
    "zone",
    "arch",
    "os",
    "host",
]);

const MAX_STRUCTURAL_STRING_LENGTH = 256;
const SHORT_STRUCTURAL_TOKEN = /^[A-Za-z0-9_.:/-]{1,32}$/;
const FUSED_Q4_FALLBACK_REASONS: ReadonlySet<string> = new Set([
    "disabled",
    "gpu_offload_active",
    "missing_avx2_fma_f16c",
    "unsupported_model_layout",
]);
const FUSED_Q4_DOWN_ENCODINGS: ReadonlySet<string> = new Set([
    "native",
    "already_had32_rotated",
    "b5_had32",
]);
const RECEIPT_DIGEST_KEYS: ReadonlySet<string> = new Set([
    "lex_receipt_sha256",
    "cplm_lex_receipt_sha256",
    "orrery_cplm_lex_receipt_sha256",
]);
const STRICT_CANONICAL_RECEIPT_DIGEST = /^(?:sha256:)?[0-9a-f]{64}$/i;

export const SECRET_VALUE_PATTERNS: readonly RegExp[] = SHARED_SECRET_VALUE_PATTERNS;

const SCAN_MAX_DEPTH = Math.max(MAX_ATTRIBUTE_DEPTH, 16);
const SCAN_MAX_NODES = Math.max(MAX_ATTRIBUTE_NODES, 1024);

const STRICT_REDACTED_MARKER = /^\s*(?:\[redacted(?::\s*[a-z0-9_.-]{1,32})?\]|<redacted(?::\s*[a-z0-9_.-]{1,32})?>|\*{3,})\s*$/i;
const STRICT_SHA256_HASH = /^\s*sha256:[0-9a-f]{8,64}\s*$/i;

/** Inference TELEMETRY.md defines this one field as a chat message count. */
function isInferenceChatMessageCount(e: ObservatoryEvent): boolean {
    const value = e.attributes.messages;
    return e.producer.name === "sonder-inference" && e.event_type === "request.queued" &&
        e.attributes.kind === "chat" && typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Null, empty, an exact "[redacted…]" marker or a strict sha256 hex digest count as no payload. */
function isRedacted(value: unknown): boolean {
    if (value === null || value === undefined || value === "") {
        return true;
    }
    return typeof value === "string" && (STRICT_REDACTED_MARKER.test(value) || STRICT_SHA256_HASH.test(value));
}

function normalizeKey(key: string): string {
    return key.trim().toLowerCase().replace(/-/g, "_");
}

function containsSecretValue(value: string): boolean {
    if (value.length < 9 || isRedacted(value)) {
        return false;
    }
    return SECRET_VALUE_PATTERNS.some((re) => re.test(value));
}

function isNonCountToolCalls(value: unknown): boolean {
    if (isRedacted(value)) {
        return false;
    }
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
        return false;
    }
    if (Array.isArray(value) && value.length === 0) {
        return false;
    }
    return true;
}

/** True when `normalizedKey` is an allowlisted structural/diagnostic string attribute on event `e`. */
function isAllowedAttributeStringKey(e: ObservatoryEvent, normalizedKey: string): boolean {
    if (CONTENT_FREE_ATTRIBUTE_KEYS.has(normalizedKey)) {
        return true;
    }
    const t = e.event_type;
    if (normalizedKey === "description") {
        return t === "backend.registered";
    }
    if (normalizedKey === "message") {
        return t === "backend.warning" || t.endsWith(".failed") || t.endsWith(".error");
    }
    if (normalizedKey === "error") {
        return t === "backend.warning" || t.endsWith(".failed") || t.endsWith(".error") || t === "error.raised";
    }
    if (normalizedKey === "reason") {
        return (
            t.startsWith("route.") ||
            t.startsWith("retry.") ||
            t.startsWith("kv.") ||
            t.startsWith("scheduler.") ||
            t === "telemetry.dropped" ||
            t.endsWith(".ended") ||
            t.endsWith(".cancelled") ||
            t.endsWith(".failed")
        );
    }
    if (normalizedKey === "note") {
        return t === "session.started" && e.producer?.synthetic === true;
    }
    return false;
}

function isSafeStructuralStringValue(value: string): boolean {
    return value.length <= MAX_STRUCTURAL_STRING_LENGTH && !/[\r\n]/.test(value);
}

const MAX_PROVIDER_FALLBACKS_PER_TIER = 8;

function isValidProviderBindingToken(value: unknown): boolean {
    if (isRedacted(value)) {
        return true;
    }
    return (
        typeof value === "string" &&
        PROVIDER_BINDING_TOKEN_RE.test(value) &&
        isSafeStructuralStringValue(value) &&
        !containsSecretValue(value)
    );
}

/**
 * Validates `session.started` (`text_capture === "none"`) root `provider_bindings`
 * against both Sonder-Runtime's nested shape (`default_generation_provider`,
 * `embedding_provider`, `tier_providers`, `fallbacks`) and flat tier maps.
 */
function isValidProviderBindingsObject(value: unknown): boolean {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        return false;
    }
    for (const [rawKey, entryVal] of Object.entries(value as Record<string, unknown>)) {
        const k = normalizeKey(rawKey);
        if (k === "default_generation_provider" || k === "embedding_provider") {
            if (!isValidProviderBindingToken(entryVal)) {
                return false;
            }
            continue;
        }
        if (k === "tier_providers") {
            if (entryVal === null || typeof entryVal !== "object" || Array.isArray(entryVal)) {
                return false;
            }
            for (const [tierKey, tierVal] of Object.entries(entryVal as Record<string, unknown>)) {
                if (!PROVIDER_BINDING_TIERS.has(normalizeKey(tierKey)) || !isValidProviderBindingToken(tierVal)) {
                    return false;
                }
            }
            continue;
        }
        if (k === "fallbacks") {
            if (entryVal === null || typeof entryVal !== "object" || Array.isArray(entryVal)) {
                return false;
            }
            for (const [fbKey, fbVal] of Object.entries(entryVal as Record<string, unknown>)) {
                const normFbKey = normalizeKey(fbKey);
                if (!PROVIDER_BINDING_TIERS.has(normFbKey) && !PROVIDER_BINDING_IDS.has(normFbKey)) {
                    return false;
                }
                if (Array.isArray(fbVal)) {
                    if (
                        fbVal.length > MAX_PROVIDER_FALLBACKS_PER_TIER ||
                        !fbVal.every((item) => isValidProviderBindingToken(item))
                    ) {
                        return false;
                    }
                } else if (!isValidProviderBindingToken(fbVal)) {
                    return false;
                }
            }
            continue;
        }
        if (k === "omitted_fallback_count") {
            if (typeof entryVal !== "number" || !Number.isFinite(entryVal) || !Number.isSafeInteger(entryVal) || entryVal < 0) {
                return false;
            }
            continue;
        }
        if (PROVIDER_BINDING_TIERS.has(k)) {
            if (!isValidProviderBindingToken(entryVal)) {
                return false;
            }
            continue;
        }
        return false;
    }
    return true;
}

function inspectEventSensitivity(
    e: ObservatoryEvent,
    strictCaptureOff: boolean,
): {
    text: boolean;
    toolPayload: boolean;
    secret: boolean;
    unrecognizedText: boolean;
    truncated: boolean;
} {
    const isToolEvent = e.event_type.startsWith("tool.");
    const isTextFieldEvent = TEXT_FIELD_EVENTS.has(e.event_type);
    const seen = new WeakSet<object>();
    let nodes = 0;
    let text = false;
    let toolPayload = false;
    let secret = false;
    let unrecognizedText = false;
    let truncated = false;

    const allFlagged = (): boolean => text && toolPayload && secret && unrecognizedText;

    const scanString = (value: unknown): void => {
        if (!secret && typeof value === "string" && containsSecretValue(value)) {
            secret = true;
        }
    };

    const checkStringUnderKey = (
        k: string,
        str: string,
        inAttributesTree: boolean,
        parentKey: string | null = null,
    ): void => {
        if (inAttributesTree && RECEIPT_DIGEST_KEYS.has(k)) {
            if (
                str === "" ||
                STRICT_REDACTED_MARKER.test(str) ||
                (STRICT_CANONICAL_RECEIPT_DIGEST.test(str.trim()) && isSafeStructuralStringValue(str))
            ) {
                return;
            }
            unrecognizedText = true;
            return;
        }
        if (isRedacted(str)) {
            return;
        }
        if (inAttributesTree) {
            if (k === "fallback_reason") {
                if (
                    parentKey !== "fused_q4_cpu_moe_swiglu" ||
                    !FUSED_Q4_FALLBACK_REASONS.has(str.trim().toLowerCase()) ||
                    !isSafeStructuralStringValue(str)
                ) {
                    unrecognizedText = true;
                }
                return;
            }
            if (k === "down_encoding") {
                if (
                    parentKey !== "fused_q4_cpu_moe_swiglu" ||
                    !FUSED_Q4_DOWN_ENCODINGS.has(str) ||
                    !isSafeStructuralStringValue(str)
                ) {
                    unrecognizedText = true;
                }
                return;
            }
            if (k === "spec_last_suspend_reason") {
                if (
                    parentKey !== "batch_planner" ||
                    readSpecSuspendReason(str) === null ||
                    !isSafeStructuralStringValue(str)
                ) {
                    unrecognizedText = true;
                }
                return;
            }
            if (k === "last_victim_action") {
                if (
                    (parentKey !== "batch_planner" && parentKey !== "preemption") ||
                    readPreemptionVictimAction(str) === null ||
                    !isSafeStructuralStringValue(str)
                ) {
                    unrecognizedText = true;
                }
                return;
            }
            if (k === "effective_spec_method") {
                if (readEffectiveSpecMethod(str) === null || !isSafeStructuralStringValue(str)) {
                    unrecognizedText = true;
                }
                return;
            }
            if (parentKey === "warmup") {
                if (k === "state") {
                    if (readNpuWarmupState(str) === null || !isSafeStructuralStringValue(str)) {
                        unrecognizedText = true;
                    }
                    return;
                }
                if (k === "error_category") {
                    if (!isAllowedNpuWarmupErrorCategory(str) || !isSafeStructuralStringValue(str)) {
                        unrecognizedText = true;
                    }
                    return;
                }
                if (k === "targets" || k === "target") {
                    if (readNpuWarmupTarget(str) === null || !isSafeStructuralStringValue(str)) {
                        unrecognizedText = true;
                    }
                    return;
                }
            }
            if (k === "device_policy") {
                if (readDevicePolicy(str) === null || !isSafeStructuralStringValue(str)) {
                    unrecognizedText = true;
                }
                return;
            }
            if (parentKey === "provider_bindings") {
                // Valid root provider_bindings subtrees return early in checkEntry; any string reaching here is unauthorized.
                unrecognizedText = true;
                return;
            }
            if (PREFIX_CHECKPOINT_KEYS.has(k)) {
                if (!isCanonicalU64DecimalString(str)) {
                    unrecognizedText = true;
                }
                return;
            }
            if (k === "tree2_draft_schema") {
                if (readTree2DraftSchema(str) === null || !isSafeStructuralStringValue(str)) {
                    unrecognizedText = true;
                }
                return;
            }
            if (k === "tree2_draft_sha256" || k === "tree2_budget_sha256" || k === "tree2_lazy_sha256") {
                if (parentKey !== "cplm" || !isLowerSha256Hex(str) || !isSafeStructuralStringValue(str)) {
                    unrecognizedText = true;
                }
                return;
            }
            if (k === "tree2_budget_schema") {
                if (parentKey !== "cplm" || readTree2BudgetSchema(str) === null || !isSafeStructuralStringValue(str)) {
                    unrecognizedText = true;
                }
                return;
            }
            if (k === "tree2_lazy_schema") {
                if (parentKey !== "cplm" || readTree2LazySchema(str) === null || !isSafeStructuralStringValue(str)) {
                    unrecognizedText = true;
                }
                return;
            }
            if (k === "richgate_schema") {
                if (readRichgateSchema(str) === null || !isSafeStructuralStringValue(str)) {
                    unrecognizedText = true;
                }
                return;
            }
            if (k === "richgate_sha256") {
                if (parentKey !== "cplm" || !isLowerSha256Hex(str) || !isSafeStructuralStringValue(str)) {
                    unrecognizedText = true;
                }
                return;
            }
            if (parentKey === "moe_routing_telemetry" && k === "schema") {
                if (str.trim() !== MOE_ROUTING_TELEMETRY_SCHEMA || !isSafeStructuralStringValue(str)) {
                    unrecognizedText = true;
                }
                return;
            }
            if (parentKey === "task_schedule_summary") {
                if (k === "schema") {
                    if (str.trim() !== TASK_SCHEDULE_SUMMARY_SCHEMA || !isSafeStructuralStringValue(str)) {
                        unrecognizedText = true;
                    }
                    return;
                }
                if (k === "schedule_digest") {
                    if (!isLowerSha256Hex(str.trim()) || !isSafeStructuralStringValue(str)) {
                        unrecognizedText = true;
                    }
                    return;
                }
                if (!TASK_SCHEDULE_SUMMARY_KEYS.has(k)) {
                    unrecognizedText = true;
                    return;
                }
            }
            if (k === "cplm_lex_format") {
                if (readCplmLexFormat(str) === null || !isSafeStructuralStringValue(str)) {
                    unrecognizedText = true;
                }
                return;
            }
            if (!isAllowedAttributeStringKey(e, k) || !isSafeStructuralStringValue(str)) {
                unrecognizedText = true;
            }
            return;
        }
        // Additive envelope properties on root, producer, or sampling:
        if (ADDITIVE_STRUCTURAL_KEYS.has(k) && isSafeStructuralStringValue(str)) {
            return;
        }
        if (strictCaptureOff || !SHORT_STRUCTURAL_TOKEN.test(str)) {
            unrecognizedText = true;
        }
    };

    const checkEntry = (
        rawKey: string,
        v: unknown,
        depth: number,
        inAttributesRoot: boolean,
        inAttributesTree: boolean,
        parentKey: string | null = null,
    ): void => {
        const k = normalizeKey(rawKey);
        if (!secret && SECRET_KEYS.has(k) && !isRedacted(v)) {
            secret = true;
        }
        let flaggedKnownTextOrTool = false;
        const exemptMessages = inAttributesRoot && depth === 0 && k === "messages" && isInferenceChatMessageCount(e);
        if (!exemptMessages && (TEXT_KEYS.has(k) || (depth === 0 && isTextFieldEvent && k === "text")) && !isRedacted(v)) {
            text = true;
            flaggedKnownTextOrTool = true;
        }
        if ((isToolEvent && TOOL_PAYLOAD_KEYS.has(k) && !isRedacted(v)) || (k === "tool_calls" && isNonCountToolCalls(v))) {
            toolPayload = true;
            flaggedKnownTextOrTool = true;
        }
        if (!unrecognizedText && !flaggedKnownTextOrTool && typeof v === "string") {
            checkStringUnderKey(k, v, inAttributesTree, parentKey);
        }
        if (
            !unrecognizedText &&
            !flaggedKnownTextOrTool &&
            inAttributesTree &&
            PREFIX_CHECKPOINT_KEYS.has(k) &&
            !isRedacted(v) &&
            !isValidPrefixCheckpointFieldValue(v)
        ) {
            unrecognizedText = true;
        }
        if (
            !unrecognizedText &&
            !flaggedKnownTextOrTool &&
            inAttributesTree &&
            (k === "tree2_draft_active" || k === "tree2_budget_active") &&
            !isRedacted(v) &&
            typeof v !== "boolean"
        ) {
            unrecognizedText = true;
        }
        if (
            !unrecognizedText &&
            !flaggedKnownTextOrTool &&
            inAttributesTree &&
            k === "tree2_lazy_active" &&
            !isRedacted(v) &&
            (parentKey !== "cplm" || typeof v !== "boolean")
        ) {
            unrecognizedText = true;
        }
        if (
            !unrecognizedText &&
            !flaggedKnownTextOrTool &&
            inAttributesTree &&
            (k === "down_encoding" || k === "fallback_reason") &&
            (v === null || (!isRedacted(v) && (parentKey !== "fused_q4_cpu_moe_swiglu" || typeof v !== "string")))
        ) {
            unrecognizedText = true;
        }
        if (
            !unrecognizedText &&
            !flaggedKnownTextOrTool &&
            inAttributesTree &&
            k === "spec_permanently_disabled" &&
            !isRedacted(v) &&
            (parentKey !== "batch_planner" ||
                (typeof v !== "boolean" &&
                    !(typeof v === "number" && Number.isFinite(v) && Number.isSafeInteger(v) && v >= 0)))
        ) {
            unrecognizedText = true;
        }
        if (
            !unrecognizedText &&
            !flaggedKnownTextOrTool &&
            inAttributesTree &&
            k === "spec_last_suspend_reason" &&
            v !== null &&
            !isRedacted(v) &&
            (parentKey !== "batch_planner" || readSpecSuspendReason(v) === null)
        ) {
            unrecognizedText = true;
        }
        if (
            !unrecognizedText &&
            !flaggedKnownTextOrTool &&
            inAttributesTree &&
            k === "last_victim_action" &&
            v !== null &&
            !isRedacted(v) &&
            ((parentKey !== "batch_planner" && parentKey !== "preemption") || readPreemptionVictimAction(v) === null)
        ) {
            unrecognizedText = true;
        }
        if (
            !flaggedKnownTextOrTool &&
            inAttributesTree &&
            k === "lazy_tree2" &&
            !isRedacted(v)
        ) {
            if (parseLazyTree2Diagnostics(v) !== null) {
                return;
            }
            unrecognizedText = true;
        }
        if (
            !flaggedKnownTextOrTool &&
            inAttributesTree &&
            k === "kv_rotation" &&
            !isRedacted(v)
        ) {
            if (parseKvRotation(v) !== null) {
                return;
            }
            unrecognizedText = true;
        }
        if (
            !flaggedKnownTextOrTool &&
            inAttributesTree &&
            k === "last_prefix_checkpoint_event" &&
            !isRedacted(v)
        ) {
            if (parseLastPrefixCheckpointEvent(v) !== null) {
                return;
            }
            unrecognizedText = true;
        }
        const enteringRootProviderBindings = inAttributesRoot && depth === 0 && k === "provider_bindings";
        if (
            !flaggedKnownTextOrTool &&
            inAttributesTree &&
            k === "provider_bindings" &&
            !isRedacted(v)
        ) {
            if (
                enteringRootProviderBindings &&
                e.event_type === "session.started" &&
                e.attributes.text_capture === "none" &&
                isValidProviderBindingsObject(v)
            ) {
                return;
            }
            unrecognizedText = true;
        }
        if (
            !flaggedKnownTextOrTool &&
            inAttributesTree &&
            k === "igpu_schedule_plan" &&
            !isRedacted(v)
        ) {
            if (parseIgpuSchedulePlan(v) !== null) {
                return;
            }
            unrecognizedText = true;
        }
        if (
            !flaggedKnownTextOrTool &&
            inAttributesTree &&
            k === "prepacker_status" &&
            !isRedacted(v)
        ) {
            if (parsePrepackerStatus(v) !== null) {
                return;
            }
            unrecognizedText = true;
        }
        if (
            !flaggedKnownTextOrTool &&
            inAttributesTree &&
            k === "acceleration_status" &&
            !isRedacted(v)
        ) {
            if (parseAccelerationStatus(v) !== null) {
                return;
            }
            unrecognizedText = true;
        }
        if (
            !flaggedKnownTextOrTool &&
            inAttributesTree &&
            k === "prediction_reprompt_status" &&
            !isRedacted(v)
        ) {
            if (parsePredictionRepromptStatus(v) !== null) {
                return;
            }
            unrecognizedText = true;
        }
        if (
            !flaggedKnownTextOrTool &&
            inAttributesTree &&
            k === "kv_hint_inspect" &&
            !isRedacted(v)
        ) {
            if (parseKvHintInspectReceipt(v) !== null) {
                return;
            }
            unrecognizedText = true;
        }
        if (
            !flaggedKnownTextOrTool &&
            inAttributesTree &&
            k === "w2_tier_plan" &&
            !isRedacted(v)
        ) {
            if (parseW2RepackPlanReceipt(v) !== null) {
                return;
            }
            unrecognizedText = true;
        }
        if (
            !unrecognizedText &&
            !flaggedKnownTextOrTool &&
            inAttributesTree &&
            k === "task_schedule_summary" &&
            !isRedacted(v) &&
            parseTaskScheduleSummary(v) === null
        ) {
            unrecognizedText = true;
        }
        visit(v, depth + 1, false, inAttributesTree, flaggedKnownTextOrTool ? null : k, parentKey);
    };

    const visit = (
        value: unknown,
        depth: number,
        inAttributesRoot: boolean,
        inAttributesTree: boolean,
        enclosingKey: string | null,
        parentKey: string | null = null,
    ): void => {
        if (allFlagged()) {
            return;
        }
        if (typeof value === "string") {
            if (!secret && containsSecretValue(value)) {
                secret = true;
            }
            if (!unrecognizedText && enclosingKey !== null) {
                checkStringUnderKey(enclosingKey, value, inAttributesTree, parentKey);
            }
            return;
        }
        if (value === null || typeof value !== "object") {
            return;
        }
        if (seen.has(value)) {
            return;
        }
        if (depth > SCAN_MAX_DEPTH || nodes >= SCAN_MAX_NODES) {
            truncated = true;
            return;
        }
        seen.add(value);
        nodes += 1;

        if (Array.isArray(value)) {
            const isScalarEnumAttrKey =
                inAttributesTree &&
                (enclosingKey === "down_encoding" ||
                    enclosingKey === "fallback_reason" ||
                    enclosingKey === "spec_last_suspend_reason" ||
                    enclosingKey === "last_victim_action");
            if (isScalarEnumAttrKey) {
                unrecognizedText = true;
            }
            const childParentKey = isScalarEnumAttrKey ? null : parentKey;
            for (let i = 0; i < value.length; i += 1) {
                visit(value[i], depth + 1, false, inAttributesTree, enclosingKey, childParentKey);
                if (allFlagged()) {
                    return;
                }
            }
            return;
        }

        if (e.event_type === "task.schedule.summary" && inAttributesRoot && depth === 0) {
            if (parseTaskScheduleSummaryEnvelope(value) !== null) {
                return;
            }
            unrecognizedText = true;
        }
        if (
            (e.event_type === "igpu.schedule_plan" || e.event_type === "igpu.schedule.plan") &&
            inAttributesRoot &&
            depth === 0
        ) {
            if (parseIgpuSchedulePlanEnvelope(value) !== null) {
                return;
            }
            unrecognizedText = true;
        }
        if (e.event_type === "runtime.prepacker.status" && inAttributesRoot && depth === 0) {
            if (parsePrepackerStatusEnvelope(value) !== null) {
                return;
            }
            unrecognizedText = true;
        }
        if (e.event_type === "runtime.acceleration.status" && inAttributesRoot && depth === 0) {
            if (parseAccelerationStatusEnvelope(value) !== null) {
                return;
            }
            unrecognizedText = true;
        }
        if (e.event_type === "runtime.prediction_reprompt.status" && inAttributesRoot && depth === 0) {
            if (parsePredictionRepromptEnvelope(value) !== null) {
                return;
            }
            unrecognizedText = true;
        }
        if (e.event_type === "kv.prefix.inspect" && inAttributesRoot && depth === 0) {
            if (parseKvHintInspectReceiptEnvelope(value) !== null) {
                return;
            }
            unrecognizedText = true;
        }
        if (e.event_type === "w2.repack.plan" && inAttributesRoot && depth === 0) {
            if (parseW2RepackPlanReceiptEnvelope(value) !== null) {
                return;
            }
            unrecognizedText = true;
        }
        for (const [rawKey, v] of Object.entries(value as Record<string, unknown>)) {
            checkEntry(rawKey, v, depth, inAttributesRoot, inAttributesTree, enclosingKey);
            if (allFlagged()) {
                return;
            }
        }
    };

    const visitAdditive = (obj: Record<string, unknown>, knownKeys: ReadonlySet<string>): void => {
        if (allFlagged() || seen.has(obj)) {
            return;
        }
        seen.add(obj);
        for (const [rawKey, v] of Object.entries(obj)) {
            if (knownKeys.has(rawKey)) {
                continue;
            }
            checkEntry(rawKey, v, 0, false, false);
            if (allFlagged()) {
                return;
            }
        }
    };

    // Scan envelope string fields that appear in HTML/Markdown/JSON/SOBS exports.
    scanString(e.event_id);
    scanString(e.event_type);
    scanString(e.session_id);
    scanString(e.wall_time);
    for (const field of NULLABLE_ID_FIELDS) {
        scanString(e[field]);
    }
    if (e.producer && typeof e.producer === "object") {
        scanString(e.producer.name);
        scanString(e.producer.version);
        scanString(e.producer.node_id);
        scanString(e.producer.instance_id);
        scanString(e.producer.role);
        scanString(e.producer.stream);
    }

    visit(e.attributes, 0, true, true, null);
    visitAdditive(e as Record<string, unknown>, KNOWN_EVENT_KEYS);
    if (e.producer && typeof e.producer === "object") {
        visitAdditive(e.producer as Record<string, unknown>, KNOWN_PRODUCER_KEYS);
    }
    if (e.sampling && typeof e.sampling === "object") {
        visitAdditive(e.sampling as Record<string, unknown>, KNOWN_SAMPLING_KEYS);
    }
    return { text, toolPayload, secret, unrecognizedText, truncated };
}

function recordEventCapturePolicy(e: ObservatoryEvent, policies: Set<string>): void {
    if (!SESSION_DECLARATIONS.has(e.event_type)) {
        return;
    }
    const attrs = e.attributes;
    if (!attrs || typeof attrs !== "object") {
        return;
    }
    const tc = attrs.text_capture;
    if (typeof tc === "string" && tc.trim() !== "") {
        policies.add(tc);
    } else if (tc === true) {
        policies.add("full");
    } else if (tc === false) {
        policies.add("off");
    } else if (typeof attrs.capture_policy === "string" && attrs.capture_policy.trim() !== "") {
        policies.add(attrs.capture_policy);
    }
}

/**
 * Capture policy declared by the session(s) in `events` (`session.started`, or
 * Sonder-Inference's `session.created`), comma-joined; "unspecified" if none.
 */
export function declaredCapturePolicy(events: readonly ObservatoryEvent[]): string {
    const policies = new Set<string>();
    for (const e of events) {
        recordEventCapturePolicy(e, policies);
    }
    return policies.size > 0 ? [...policies].join(",") : "unspecified";
}

function buildExportSensitivity(
    policies: ReadonlySet<string>,
    lenientCounts: readonly [number, number, number, number, number],
    strictCounts: readonly [number, number, number, number, number],
): ExportSensitivity {
    const capturePolicy = policies.size > 0 ? [...policies].join(",") : "unspecified";
    const policyParts = capturePolicy.split(",").map((p) => p.trim().toLowerCase());
    const strictCaptureOff = policyParts.some((p) => CAPTURE_OFF_POLICIES.has(p));
    const counts = strictCaptureOff ? strictCounts : lenientCounts;
    const fullTextEvents = counts[0];
    const fullText = policyParts.some((p) => FULL_TEXT_POLICIES.has(p)) || fullTextEvents > 0;
    const toolPayloadEvents = counts[1];
    const secretEvents = counts[2];
    const unrecognizedTextEvents = counts[3];
    const unverifiedPayloadEvents = counts[4];
    const unverifiedPayloads = unverifiedPayloadEvents > 0;
    const toolPayloads = toolPayloadEvents > 0;
    const secrets = secretEvents > 0;
    const unrecognizedText = unrecognizedTextEvents > 0;
    return {
        sensitive: fullText || toolPayloads || secrets || unrecognizedText || unverifiedPayloads,
        fullText,
        toolPayloads,
        secrets,
        ...(unrecognizedText ? { unrecognizedText: true, unrecognizedTextEvents } : {}),
        ...(unverifiedPayloads ? { unverifiedPayloads: true, unverifiedPayloadEvents } : {}),
        capturePolicy,
        fullTextEvents,
        toolPayloadEvents,
        secretEvents,
    };
}

const sensitivityStatsOffset: HistoryBookmarkStats = {
    builds: 0,
    reads: 0,
    events: 0,
    transfers: 0,
    declined: 0,
    rewinds: 0,
    faults: 0,
    lastDelta: 0,
};

function hasCaptureOffPolicy(policies: ReadonlySet<string>): boolean {
    for (const policy of policies) {
        if (policy.split(",").some((p) => CAPTURE_OFF_POLICIES.has(p.trim().toLowerCase()))) {
            return true;
        }
    }
    return false;
}

class SensitivityIndex implements HistoryBookmarkIndex<void, ExportSensitivity> {
    private readonly policies = new Set<string>();
    private readonly lenientCounts: [number, number, number, number, number] = [0, 0, 0, 0, 0];
    private readonly strictCounts: [number, number, number, number, number] = [0, 0, 0, 0, 0];
    private hasCaptureOff = false;

    apply(ev: ObservatoryEvent): void {
        const prevPolicyCount = this.policies.size;
        recordEventCapturePolicy(ev, this.policies);
        if (!this.hasCaptureOff && this.policies.size !== prevPolicyCount) {
            this.hasCaptureOff = hasCaptureOffPolicy(this.policies);
        }
        // Fold both lenient (strictCaptureOff=false) and strict (strictCaptureOff=true) results once
        // per event so a late session.created(text_capture="off") switches branches in O(1).
        // Once a capture-off policy is seen (policies is append-only), lenientCounts can never be
        // selected again, so we skip the lenient scan for the remainder of the session.
        if (!this.hasCaptureOff) {
            const hLenient = inspectEventSensitivity(ev, false);
            if (hLenient.text) this.lenientCounts[0] += 1;
            if (hLenient.toolPayload) this.lenientCounts[1] += 1;
            if (hLenient.secret) this.lenientCounts[2] += 1;
            if (hLenient.unrecognizedText) this.lenientCounts[3] += 1;
            if (hLenient.truncated) this.lenientCounts[4] += 1;
        }

        const hStrict = inspectEventSensitivity(ev, true);
        if (hStrict.text) this.strictCounts[0] += 1;
        if (hStrict.toolPayload) this.strictCounts[1] += 1;
        if (hStrict.secret) this.strictCounts[2] += 1;
        if (hStrict.unrecognizedText) this.strictCounts[3] += 1;
        if (hStrict.truncated) this.strictCounts[4] += 1;
    }

    report(): ExportSensitivity {
        return buildExportSensitivity(this.policies, this.lenientCounts, this.strictCounts);
    }
}

let sensitivityIndexQuery = createHistoryBookmarkQuery<void, ExportSensitivity, SensitivityIndex>(
    () => new SensitivityIndex(),
);

function clipSensitivityCount(length: number, count: number | undefined): number {
    if (count === undefined) {
        return length;
    }
    if (Number.isNaN(count)) {
        return 0;
    }
    return Math.max(0, Math.min(length, Math.floor(count)));
}

/**
 * Invalidates all cached sensitivity bookmark indexes on explicit caller request
 * by rolling cumulative stats into the offset and replacing the bookmark query.
 * Rebuilds once on the next read and immediately resumes O(delta) incremental transfers.
 * Note: `HistoryBookmarkQuery` uses a `WeakMap` keyed per `SessionStore` snapshot
 * Proxy, so `SessionStore.reset()` already drops old sessions automatically without
 * penalizing unrelated live stores via a global `onSessionReset` listener.
 */
export function clearExportSensitivityCache(): void {
    const prevQuery = sensitivityIndexQuery;
    const prev = prevQuery.stats;
    sensitivityStatsOffset.builds += prev.builds;
    sensitivityStatsOffset.reads += prev.reads;
    sensitivityStatsOffset.events += prev.events;
    sensitivityStatsOffset.transfers += prev.transfers;
    sensitivityStatsOffset.declined += prev.declined;
    sensitivityStatsOffset.rewinds += prev.rewinds;
    sensitivityStatsOffset.faults += prev.faults;
    if (prev.reads > 0) {
        sensitivityStatsOffset.lastDelta = prev.lastDelta;
    }
    prevQuery.dispose();
    sensitivityIndexQuery = createHistoryBookmarkQuery<void, ExportSensitivity, SensitivityIndex>(
        () => new SensitivityIndex(),
    );
}

export interface ExportSensitivityParityCheck {
    ok: boolean;
    cached: ExportSensitivity;
    rebuilt: ExportSensitivity;
    statsDelta: HistoryBookmarkStats;
    listenerDelta: number;
}

function sameSensitivity(a: ExportSensitivity, b: ExportSensitivity): boolean {
    return (
        a.sensitive === b.sensitive &&
        a.fullText === b.fullText &&
        a.toolPayloads === b.toolPayloads &&
        a.secrets === b.secrets &&
        (a.unrecognizedText ?? false) === (b.unrecognizedText ?? false) &&
        (a.unrecognizedTextEvents ?? 0) === (b.unrecognizedTextEvents ?? 0) &&
        (a.unverifiedPayloads ?? false) === (b.unverifiedPayloads ?? false) &&
        (a.unverifiedPayloadEvents ?? 0) === (b.unverifiedPayloadEvents ?? 0) &&
        a.capturePolicy === b.capturePolicy &&
        a.fullTextEvents === b.fullTextEvents &&
        a.toolPayloadEvents === b.toolPayloadEvents &&
        a.secretEvents === b.secretEvents
    );
}

/**
 * Read-only developer diagnostic (Wave-6 Orphan #16): compares a cached
 * `assessExportSensitivityAt` result against a forced cold rebuild after
 * `clearExportSensitivityCache()`, verifying exact verdict agreement,
 * bounded build-count increment, and zero leaked history listeners.
 * Never writes any file or mutates event payloads.
 */
export function verifyExportSensitivityCacheParity(
    events: readonly ObservatoryEvent[],
    range: ExportRange = {},
): ExportSensitivityParityCheck {
    const frozen = isOrdered(events) ? events : Object.freeze(events.slice());
    const listenerBefore = getHistoryListenerCount();
    const cached = assessExportSensitivityAt(frozen, range);
    const beforeClear = exportSensitivityIndexStats();
    clearExportSensitivityCache();
    const rebuilt = assessExportSensitivityAt(frozen, range);
    const afterRebuild = exportSensitivityIndexStats();
    const listenerAfter = getHistoryListenerCount();
    const statsDelta: HistoryBookmarkStats = {
        builds: afterRebuild.builds - beforeClear.builds,
        reads: afterRebuild.reads - beforeClear.reads,
        events: afterRebuild.events - beforeClear.events,
        transfers: afterRebuild.transfers - beforeClear.transfers,
        declined: afterRebuild.declined - beforeClear.declined,
        rewinds: afterRebuild.rewinds - beforeClear.rewinds,
        faults: afterRebuild.faults - beforeClear.faults,
        lastDelta: afterRebuild.lastDelta,
    };
    const listenerDelta = listenerAfter - listenerBefore;
    const ok = sameSensitivity(cached, rebuilt) && listenerDelta === 0;
    return { ok, cached, rebuilt, statsDelta, listenerDelta };
}

/**
 * Incremental bookmark-backed equivalent of `assessExportSensitivity`.
 * For ordered full-range queries, folds only newly appended events in O(delta)
 * without calling `filterEvents(events, {})` (preserving `sharedExportFilterIndex`
 * semantics). Falls back to pure `assessExportSensitivity` for unordered arrays
 * and non-full ranges.
 */
export function assessExportSensitivityAt(
    events: readonly ObservatoryEvent[],
    range: ExportRange = {},
    count?: number,
): ExportSensitivity {
    const limit = clipSensitivityCount(events.length, count);
    if (!isOrdered(events) || !isFullRange(range)) {
        return assessExportSensitivity(limit === events.length ? events : events.slice(0, limit), range);
    }
    return sensitivityIndexQuery.read(events, limit, undefined);
}

/** Read-only snapshot of the incremental export sensitivity bookmark index counters. */
export function exportSensitivityIndexStats(): Readonly<HistoryBookmarkStats> {
    const cur = sensitivityIndexQuery.stats;
    return {
        builds: sensitivityStatsOffset.builds + cur.builds,
        reads: sensitivityStatsOffset.reads + cur.reads,
        events: sensitivityStatsOffset.events + cur.events,
        transfers: sensitivityStatsOffset.transfers + cur.transfers,
        declined: sensitivityStatsOffset.declined + cur.declined,
        rewinds: sensitivityStatsOffset.rewinds + cur.rewinds,
        faults: sensitivityStatsOffset.faults + cur.faults,
        lastDelta: cur.reads > 0 ? cur.lastDelta : sensitivityStatsOffset.lastDelta,
    };
}

registerIndexStatsGetter("sensitivity", exportSensitivityIndexStats);

/**
 * Checks whether exporting `range` of `events` would carry full text, tool
 * payloads, unrecognized textual attributes, or embedded secrets. The capture
 * policy is session-wide, so it is read from all `events` even when the range
 * excludes the session-start event.
 */
export function assessExportSensitivity(events: readonly ObservatoryEvent[], range: ExportRange = {}): ExportSensitivity {
    const capturePolicy = declaredCapturePolicy(events);
    const policyParts = capturePolicy.split(",").map((p) => p.trim().toLowerCase());
    const strictCaptureOff = policyParts.some((p) => CAPTURE_OFF_POLICIES.has(p));
    const selected = filterEvents(events, range);
    let fullText = policyParts.some((p) => FULL_TEXT_POLICIES.has(p));
    let fullTextEvents = 0;
    let toolPayloadEvents = 0;
    let secretEvents = 0;
    let unrecognizedTextEvents = 0;
    let unverifiedPayloadEvents = 0;
    for (const e of selected) {
        const hit = inspectEventSensitivity(e, strictCaptureOff);
        if (hit.text) {
            fullText = true;
            fullTextEvents += 1;
        }
        if (hit.toolPayload) {
            toolPayloadEvents += 1;
        }
        if (hit.secret) {
            secretEvents += 1;
        }
        if (hit.unrecognizedText) {
            unrecognizedTextEvents += 1;
        }
        if (hit.truncated) {
            unverifiedPayloadEvents += 1;
        }
    }
    const toolPayloads = toolPayloadEvents > 0;
    const secrets = secretEvents > 0;
    const unrecognizedText = unrecognizedTextEvents > 0;
    const unverifiedPayloads = unverifiedPayloadEvents > 0;
    return {
        sensitive: fullText || toolPayloads || secrets || unrecognizedText || unverifiedPayloads,
        fullText,
        toolPayloads,
        secrets,
        ...(unrecognizedText ? { unrecognizedText: true, unrecognizedTextEvents } : {}),
        ...(unverifiedPayloads ? { unverifiedPayloads: true, unverifiedPayloadEvents } : {}),
        capturePolicy,
        fullTextEvents,
        toolPayloadEvents,
        secretEvents,
    };
}

export interface SensitiveExportWarning {
    title: string;
    items: string[];
    confirmLabel: string;
    cancelLabel: string;
}

function displayPolicy(policy: string): string {
    const clean = stripUnsafeControls(policy).replace(/[\t\r\n]+/g, " ").trim();
    return clean.length > 128 ? `${clean.slice(0, 127)}…` : clean;
}

/** Text for the confirmation dialog. Pure, so the wording is testable. */
export function sensitiveExportWarning(a: ExportSensitivity): SensitiveExportWarning {
    const items: string[] = [];
    const safePolicy = displayPolicy(a.capturePolicy);
    if (a.fullText) {
        items.push(
            a.capturePolicy === "unspecified"
                ? "Events contain plaintext prompt/output text."
                : a.capturePolicy.split(",").some((policy) => FULL_TEXT_POLICIES.has(policy.trim().toLowerCase()))
                  ? `The session was recorded with text capture "${safePolicy}": prompts and outputs may be included in full.`
                  : `The session declares text capture "${safePolicy}", but events contain plaintext prompt/output text.`,
        );
    }
    if (a.toolPayloads) {
        items.push(`${a.toolPayloadEvents} tool event${a.toolPayloadEvents === 1 ? "" : "s"} carry unredacted arguments or results.`);
    }
    if (a.secrets) {
        items.push(`${a.secretEvents} event${a.secretEvents === 1 ? "" : "s"} appear to contain credentials, tokens, or secret keys.`);
    }
    if (a.unrecognizedText) {
        const count = a.unrecognizedTextEvents ?? 1;
        items.push(
            a.capturePolicy !== "unspecified" &&
                !a.capturePolicy.split(",").some((policy) => FULL_TEXT_POLICIES.has(policy.trim().toLowerCase()))
                ? `The session declares text capture "${safePolicy}", but ${count} event${count === 1 ? "" : "s"} carry unrecognized text attributes that may contain private prose.`
                : `${count} event${count === 1 ? "" : "s"} carry unrecognized text attributes outside the content-free telemetry allowlist.`,
        );
    }
    if (a.unverifiedPayloads) {
        items.push("Some event payloads exceeded the sensitivity scan depth or node budget and could not be verified clean.");
    }
    items.push("Treat the exported file like user data: it may contain secrets or personal information.");
    return { title: "This export may contain sensitive data", items, confirmLabel: "Export anyway", cancelLabel: "Cancel" };
}

/** Thrown by exportSession() for a sensitive export without `acknowledgeSensitive`. Nothing was written. */
export class SensitiveExportError extends Error {
    constructor(readonly assessment: ExportSensitivity) {
        super("Export refused: the session contains sensitive data (full text, tool payloads, unrecognized text attributes, or secrets); confirm the warning first");
        this.name = "SensitiveExportError";
    }
}
