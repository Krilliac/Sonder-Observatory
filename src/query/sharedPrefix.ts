/**
 * Bounded, privacy-safe parsers, state aggregation, and readouts for:
 * 1. Wave-6/7/8B Shared-Prefix Multi-Agent GQA KV-Read Decode Coalescing telemetry
 *    (`active_coalesced_agents` / `coalesced_agents`, `shared_prefix_tokens`,
 *    `kv_bytes_saved`, `planned_saved_kv_bytes`, `executed_saved_kv_bytes`,
 *    `coalesced_steps`, `cumulative_coalesced_agent_steps` / `fused_decode_agents`,
 *    `kv_token_reads_saved`, `kv_tile_quant` incl. `KVarN-Q8_0`),
 * 2. Optional per-token Bifocal / CPLM pointer attribution scalars
 *    (`cplm_copy_gate` in `[0, 1]`, `cplm_novel_lex_alpha` in `[0, 1]`,
 *    and `cplm_support_tilt` in `[-2, 2]` — pure finite float scalars,
 *    zero raw text or token IDs),
 * 3. Optional CPLM sidecar & speculative pointer-tree telemetry
 *    (`cplm_lex_format` allowlisted enum, `cplm_lex_resident_bytes`,
 *    `cplm_lex_dense_bytes`, `cplm_dirichlet_lam_bi` in `[0, 1]`,
 *    `cplm_spec_tau` in `[1.0, 64.0]`, and `cplm_spec_alpha` in `[0, 1]`).
 *
 * Every untrusted object read uses `Object.hasOwn` and null-prototype maps so
 * prototype keys (`__proto__`, `constructor`, `prototype`) and non-finite /
 * out-of-bounds numbers (`NaN`, `±Infinity`, negatives, overflows) never leak.
 */
import type { ObservatoryEvent } from "../protocol/events";
import { readEffectiveSpecMethod, type EffectiveSpecMethod } from "./attributes";
import { createHistoryBookmarkQuery, type HistoryBookmarkStats } from "./historyBookmark";
import type { IdentityKeys } from "./identity";

export const MAX_COPY_GATE_OVERSHOOT = 1 + 1e-6;
export const MAX_NOVEL_LEX_ALPHA_OVERSHOOT = 1 + 1e-6;
export const MAX_SUPPORT_TILT_ABS = 2;
export const MAX_SUPPORT_TILT_OVERSHOOT = MAX_SUPPORT_TILT_ABS + 1e-6;
export const MIN_CPLM_SPEC_TAU = 1.0;
export const MAX_CPLM_SPEC_TAU = 64.0;
export const MAX_COALESCED_AGENTS = 4_096;
export const MAX_SHARED_PREFIX_TOKENS = 16_777_216;
export const MAX_KV_BYTES_SAVED = Number.MAX_SAFE_INTEGER;
export const MAX_KV_TILE_QUANT_LENGTH = 32;
const MAX_TRACKED_MODELS_PER_STREAM = 64;

export type CplmLexFormat = "csr_v1" | "csr_u32" | "dense_v1" | "rans_v1";

const CPLM_LEX_FORMATS: Readonly<Record<string, CplmLexFormat>> = Object.assign(
    Object.create(null) as Record<string, CplmLexFormat>,
    {
        csr_v1: "csr_v1",
        csr_u32: "csr_u32",
        dense_v1: "dense_v1",
        rans_v1: "rans_v1",
    },
);

export type KvTileQuant =
    | "KVarN-Q8_0"
    | "KVarN-Q4_0"
    | "Q8_0"
    | "Q4_0"
    | "Q4_1"
    | "Q5_0"
    | "Q5_1"
    | "Q4_K"
    | "Q5_K"
    | "Q6_K"
    | "Q8_K"
    | "IQ4_NL"
    | "BF16"
    | "F16"
    | "FP16"
    | "F32"
    | "FP32";

const TILE_QUANT_CANONICAL: Readonly<Record<string, KvTileQuant>> = Object.assign(
    Object.create(null) as Record<string, KvTileQuant>,
    {
        "kvarn-q8_0": "KVarN-Q8_0",
        kvarn_q8_0: "KVarN-Q8_0",
        "kvarn-q4_0": "KVarN-Q4_0",
        kvarn_q4_0: "KVarN-Q4_0",
        q8_0: "Q8_0",
        q4_0: "Q4_0",
        q4_1: "Q4_1",
        q5_0: "Q5_0",
        q5_1: "Q5_1",
        q4_k: "Q4_K",
        q5_k: "Q5_K",
        q6_k: "Q6_K",
        q8_k: "Q8_K",
        iq4_nl: "IQ4_NL",
        bf16: "BF16",
        f16: "F16",
        fp16: "FP16",
        f32: "F32",
        fp32: "FP32",
    },
);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

const UINT64_MAX = (1n << 64n) - 1n;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const DECIMAL_UINT64_RE = /^(?:0|[1-9][0-9]{0,19})$/;

function boundedNonNegInt(value: unknown, max: number): number | null {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max) {
        return null;
    }
    return value === 0 ? 0 : value;
}

/**
 * Accepts safe non-negative integers OR canonical unsigned decimal strings up
 * to `UINT64_MAX` (`2^64 - 1`), saturating strings above `MAX_SAFE_INTEGER` to
 * `Number.MAX_SAFE_INTEGER` (Wave-14 `lane08` Rank 18).
 * Out-of-range JS numbers (`>= 2^53`) remain rejected to avoid silently
 * accepting precision-corrupted IEEE-754 floats.
 */
function boundedSafeOrUint64String(value: unknown, max: number): number | null {
    if (typeof value === "number") {
        return boundedNonNegInt(value, max);
    }
    if (typeof value === "string" && DECIMAL_UINT64_RE.test(value)) {
        const parsed = BigInt(value);
        if (parsed <= UINT64_MAX) {
            const cap = BigInt(max) < MAX_SAFE_BIGINT ? BigInt(max) : MAX_SAFE_BIGINT;
            const saturated = parsed > cap ? Number(cap) : Number(parsed);
            return saturated === 0 ? 0 : saturated;
        }
    }
    return null;
}

function clampedSafeAdd(a: number, b: number): number {
    if (b <= 0) {
        return a;
    }
    if (a >= Number.MAX_SAFE_INTEGER - b) {
        return Number.MAX_SAFE_INTEGER;
    }
    return a + b;
}

function numericModelId(id: string): number | null {
    if (id === "" || id === "-") {
        return null;
    }
    const n = Number(id);
    return Number.isFinite(n) ? n : null;
}

/**
 * Validates optional per-token `cplm_copy_gate` (`g_t in [0, 1]`).
 * Allows tiny FP32 rounding overshoot up to `1 + 1e-6` (clamped to `1`),
 * normalizes `-0` to `0`, and rejects `NaN`, `±Infinity`, negatives, and
 * values `> 1 + 1e-6`.
 */
export function readCopyGate(value: unknown): number | null {
    if (typeof value !== "number" || !Number.isFinite(value)) {
        return null;
    }
    if (value < 0 || value > MAX_COPY_GATE_OVERSHOOT) {
        return null;
    }
    return value === 0 ? 0 : Math.min(1, value);
}

function isTokenAttributionEventType(eventType: string): boolean {
    return eventType === "inference.token.generated" || eventType === "inference.sampling.candidates";
}

/** Reads `attributes.cplm_copy_gate` from a token or sampling-candidates event, or null. */
export function eventCopyGate(event: Pick<ObservatoryEvent, "event_type" | "attributes">): number | null {
    if (!isTokenAttributionEventType(event.event_type) || !isPlainRecord(event.attributes)) {
        return null;
    }
    return readCopyGate(ownProp(event.attributes, "cplm_copy_gate"));
}

/**
 * Validates optional per-token `cplm_novel_lex_alpha` (`alpha_t in [0, 1]`,
 * blend weight for disjoint novel-token lexical memory within outside mass).
 * Allows tiny FP32 rounding overshoot up to `1 + 1e-6` (clamped to `1`),
 * normalizes `-0` to `0`, and rejects `NaN`, `±Infinity`, negatives, and
 * values `> 1 + 1e-6`.
 */
export function readNovelLexAlpha(value: unknown): number | null {
    if (typeof value !== "number" || !Number.isFinite(value)) {
        return null;
    }
    if (value < 0 || value > MAX_NOVEL_LEX_ALPHA_OVERSHOOT) {
        return null;
    }
    return value === 0 ? 0 : Math.min(1, value);
}

/** Reads `attributes.cplm_novel_lex_alpha` from a token or sampling-candidates event, or null. */
export function eventNovelLexAlpha(event: Pick<ObservatoryEvent, "event_type" | "attributes">): number | null {
    if (!isTokenAttributionEventType(event.event_type) || !isPlainRecord(event.attributes)) {
        return null;
    }
    return readNovelLexAlpha(ownProp(event.attributes, "cplm_novel_lex_alpha"));
}

/**
 * Validates optional per-token `cplm_support_tilt` (`delta_t = 2*tanh(raw_d/2)` in `[-2, 2]`,
 * signed log-odds tilt toward novel tokens vs previously seen context tokens).
 * Allows tiny FP32 rounding overshoot up to `±(2 + 1e-6)` (clamped to `[-2, 2]`),
 * normalizes `-0` to `0`, and rejects `NaN`, `±Infinity`, and out-of-range values.
 */
export function readSupportTilt(value: unknown): number | null {
    if (typeof value !== "number" || !Number.isFinite(value)) {
        return null;
    }
    if (value < -MAX_SUPPORT_TILT_OVERSHOOT || value > MAX_SUPPORT_TILT_OVERSHOOT) {
        return null;
    }
    if (value === 0) {
        return 0;
    }
    return Math.min(MAX_SUPPORT_TILT_ABS, Math.max(-MAX_SUPPORT_TILT_ABS, value));
}

/** Reads `attributes.cplm_support_tilt` from a token or sampling-candidates event, or null. */
export function eventSupportTilt(event: Pick<ObservatoryEvent, "event_type" | "attributes">): number | null {
    if (!isTokenAttributionEventType(event.event_type) || !isPlainRecord(event.attributes)) {
        return null;
    }
    return readSupportTilt(ownProp(event.attributes, "cplm_support_tilt"));
}

/** Validated optional per-token CPLM attribution scalars (pure finite floats; zero raw text/token IDs). */
export interface CplmTokenTelemetry {
    copyGate: number | null;
    novelLexAlpha: number | null;
    supportTilt: number | null;
}

/** Reads all optional CPLM attribution scalars from a token or sampling-candidates event, or null if none are valid/present. */
export function eventCplmTelemetry(event: Pick<ObservatoryEvent, "event_type" | "attributes">): CplmTokenTelemetry | null {
    if (!isTokenAttributionEventType(event.event_type) || !isPlainRecord(event.attributes)) {
        return null;
    }
    const copyGate = readCopyGate(ownProp(event.attributes, "cplm_copy_gate"));
    const novelLexAlpha = eventNovelLexAlpha(event);
    const supportTilt = eventSupportTilt(event);
    if (copyGate === null && novelLexAlpha === null && supportTilt === null) {
        return null;
    }
    return { copyGate, novelLexAlpha, supportTilt };
}

/** Validates `cplm_lex_format` against the strict closed allowlist (`"csr_v1" | "csr_u32" | "dense_v1" | "rans_v1"`). */
export function readCplmLexFormat(value: unknown): CplmLexFormat | null {
    if (typeof value !== "string") {
        return null;
    }
    const trimmed = value.trim();
    return Object.hasOwn(CPLM_LEX_FORMATS, trimmed) ? CPLM_LEX_FORMATS[trimmed]! : null;
}

/** Validates `cplm_dirichlet_lam_bi` as a finite float strictly in `[0, 1]`, normalizing `-0` to `0`. */
export function readDirichletLamBi(value: unknown): number | null {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
        return null;
    }
    return value === 0 ? 0 : value;
}

/** Validates `cplm_spec_tau` as a finite float in `[1.0, 64.0]` (committed tokens per verify forward). */
export function readSpecTau(value: unknown): number | null {
    if (typeof value !== "number" || !Number.isFinite(value) || value < MIN_CPLM_SPEC_TAU || value > MAX_CPLM_SPEC_TAU) {
        return null;
    }
    return value;
}

/** Validates `cplm_spec_alpha` as a finite float strictly in `[0, 1]`, normalizing `-0` to `0`. */
export function readSpecAlpha(value: unknown): number | null {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
        return null;
    }
    return value === 0 ? 0 : value;
}

/** Computes `dense / resident` when both are finite positive safe integers and `dense >= resident`. */
export function cplmLexCompressionRatio(residentBytes: number | null, denseBytes: number | null): number | null {
    if (
        !Number.isSafeInteger(residentBytes) ||
        !Number.isSafeInteger(denseBytes) ||
        residentBytes! <= 0 ||
        denseBytes! <= 0 ||
        denseBytes! < residentBytes!
    ) {
        return null;
    }
    return denseBytes! / residentBytes!;
}

/** True for token, decode, CPLM, sidecar, session, model-load, and request-completed events. */
export function isCplmExtendedEventType(eventType: string): boolean {
    return (
        eventType === "inference.token.generated" ||
        eventType === "inference.sampling.candidates" ||
        eventType.startsWith("inference.decode.") ||
        eventType.startsWith("cplm.") ||
        eventType === "session.created" ||
        eventType === "session.started" ||
        eventType === "request.completed" ||
        eventType === "model.load.completed" ||
        eventType.includes("sidecar")
    );
}

/** Validated optional CPLM sidecar / lexical RAM / speculative pointer-tree telemetry. */
export interface CplmExtendedTelemetry {
    lexFormat: CplmLexFormat | null;
    lexResidentBytes: number | null;
    lexDenseBytes: number | null;
    lexCompressionRatio: number | null;
    dirichletLamBi: number | null;
    specTau: number | null;
    specAlpha: number | null;
    lexReceiptSha256?: string;
    touchedVocab?: number;
    effectiveSpecMethod?: EffectiveSpecMethod;
    proposedDraftTokens?: number;
    acceptedDraftTokens?: number;
}

const CPLM_RECEIPT_HEX_RE = /^(?:sha256:)?([0-9a-f]{64})$/i;

/** Validates a canonical 64-hex SHA-256 CPLM lexical receipt digest (optional `sha256:` prefix). */
export function readCplmLexReceiptSha256(value: unknown): string | null {
    if (typeof value !== "string") {
        return null;
    }
    const m = CPLM_RECEIPT_HEX_RE.exec(value.trim());
    return m ? m[1]!.toLowerCase() : null;
}

function pickCplmField(
    primary: Record<string, unknown>,
    subA: Record<string, unknown> | null,
    subB: Record<string, unknown> | null,
    key: string,
): unknown {
    if (Object.hasOwn(primary, key)) {
        return primary[key];
    }
    if (subA !== null && Object.hasOwn(subA, key)) {
        return subA[key];
    }
    if (subB !== null && Object.hasOwn(subB, key)) {
        return subB[key];
    }
    return undefined;
}

/**
 * Extracts bounded CPLM lexical RAM & speculative pointer-tree fields from an
 * event's `attributes` (flat or nested under `cplm` / `cplm_sidecar`, checked per
 * field in order flat -> `cplm` -> `cplm_sidecar` with fail-closed own-property lookup).
 * Returns `null` when no valid field is present.
 */
export function readCplmExtendedTelemetry(attributes: unknown): CplmExtendedTelemetry | null {
    if (!isPlainRecord(attributes)) {
        return null;
    }
    const rawA = ownProp(attributes, "cplm");
    const rawB = ownProp(attributes, "cplm_sidecar");
    const subA = isPlainRecord(rawA) ? rawA : null;
    const subB = isPlainRecord(rawB) ? rawB : null;

    const lexFormat = readCplmLexFormat(pickCplmField(attributes, subA, subB, "cplm_lex_format"));
    const lexResidentBytes = boundedNonNegInt(
        pickCplmField(attributes, subA, subB, "cplm_lex_resident_bytes"),
        Number.MAX_SAFE_INTEGER,
    );
    const lexDenseBytes = boundedNonNegInt(
        pickCplmField(attributes, subA, subB, "cplm_lex_dense_bytes"),
        Number.MAX_SAFE_INTEGER,
    );
    const dirichletLamBi = readDirichletLamBi(pickCplmField(attributes, subA, subB, "cplm_dirichlet_lam_bi"));
    const specTau = readSpecTau(pickCplmField(attributes, subA, subB, "cplm_spec_tau"));
    const specAlpha = readSpecAlpha(pickCplmField(attributes, subA, subB, "cplm_spec_alpha"));
    const rawDiag = ownProp(attributes, "diagnostics");
    const diagCplm = isPlainRecord(rawDiag) && isPlainRecord(ownProp(rawDiag, "cplm")) ? (rawDiag.cplm as Record<string, unknown>) : null;
    const lexReceiptSha256 =
        readCplmLexReceiptSha256(pickCplmField(attributes, subA, subB, "cplm_lex_receipt_sha256")) ??
        readCplmLexReceiptSha256(pickCplmField(attributes, subA, subB, "lex_receipt_sha256")) ??
        readCplmLexReceiptSha256(pickCplmField(attributes, subA, subB, "orrery_cplm_lex_receipt_sha256")) ??
        (diagCplm !== null ? readCplmLexReceiptSha256(ownProp(diagCplm, "lex_receipt_sha256")) : null);
    const touchedVocab =
        boundedNonNegInt(pickCplmField(attributes, subA, subB, "touched_vocab"), Number.MAX_SAFE_INTEGER) ??
        (diagCplm !== null ? boundedNonNegInt(ownProp(diagCplm, "touched_vocab"), Number.MAX_SAFE_INTEGER) : null);
    const effectiveSpecMethod =
        readEffectiveSpecMethod(pickCplmField(attributes, subA, subB, "effective_spec_method")) ??
        (diagCplm !== null ? readEffectiveSpecMethod(ownProp(diagCplm, "effective_spec_method")) : null);
    const nativeProposed = boundedNonNegInt(
        pickCplmField(attributes, subA, subB, "proposed_draft_tokens"),
        Number.MAX_SAFE_INTEGER,
    );
    const nativeAccepted = boundedNonNegInt(
        pickCplmField(attributes, subA, subB, "accepted_draft_tokens"),
        Number.MAX_SAFE_INTEGER,
    );
    const legacyProposed = boundedNonNegInt(
        pickCplmField(attributes, subA, subB, "backend_draft_tokens"),
        Number.MAX_SAFE_INTEGER,
    );
    const legacyAccepted = boundedNonNegInt(
        pickCplmField(attributes, subA, subB, "backend_draft_accepted_tokens"),
        Number.MAX_SAFE_INTEGER,
    );
    const hasNativeDraft = nativeProposed !== null && nativeAccepted !== null && nativeAccepted <= nativeProposed;
    const hasLegacyDraft = !hasNativeDraft && legacyProposed !== null && legacyAccepted !== null && legacyAccepted <= legacyProposed;
    const proposedDraftTokens = hasNativeDraft ? nativeProposed : hasLegacyDraft ? legacyProposed : null;
    const acceptedDraftTokens = hasNativeDraft ? nativeAccepted : hasLegacyDraft ? legacyAccepted : null;

    if (
        lexFormat === null &&
        lexResidentBytes === null &&
        lexDenseBytes === null &&
        dirichletLamBi === null &&
        specTau === null &&
        specAlpha === null &&
        lexReceiptSha256 === null &&
        touchedVocab === null &&
        effectiveSpecMethod === null &&
        proposedDraftTokens === null &&
        acceptedDraftTokens === null
    ) {
        return null;
    }
    return {
        lexFormat,
        lexResidentBytes,
        lexDenseBytes,
        lexCompressionRatio: cplmLexCompressionRatio(lexResidentBytes, lexDenseBytes),
        dirichletLamBi,
        specTau,
        specAlpha,
        ...(lexReceiptSha256 !== null ? { lexReceiptSha256 } : {}),
        ...(touchedVocab !== null ? { touchedVocab } : {}),
        ...(effectiveSpecMethod !== null ? { effectiveSpecMethod } : {}),
        ...(proposedDraftTokens !== null && acceptedDraftTokens !== null
            ? { proposedDraftTokens, acceptedDraftTokens }
            : {}),
    };
}

/** Reads optional CPLM extended telemetry from a token, decode, sidecar, session, or request-completed event, or null. */
export function eventCplmExtendedTelemetry(
    event: Pick<ObservatoryEvent, "event_type" | "attributes">,
): CplmExtendedTelemetry | null {
    if (!isCplmExtendedEventType(event.event_type)) {
        return null;
    }
    return readCplmExtendedTelemetry(event.attributes);
}

/** Validates `kv_tile_quant` against the bounded closed allowlist (`<= 32` chars, prototype-safe). */
export function readKvTileQuant(value: unknown): KvTileQuant | null {
    if (typeof value !== "string") {
        return null;
    }
    const trimmed = value.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_KV_TILE_QUANT_LENGTH) {
        return null;
    }
    const key = trimmed.toLowerCase();
    return Object.hasOwn(TILE_QUANT_CANONICAL, key) ? TILE_QUANT_CANONICAL[key]! : null;
}

/** Validated per-event shared-prefix KV decode coalescing fields. */
export interface SharedPrefixEventReport {
    /** Instantaneous concurrent coalesced agents (`active_coalesced_agents` / `coalesced_agents`). */
    coalescedAgents: number | null;
    sharedPrefixTokens: number | null;
    kvBytesSaved: number | null;
    coalescedSteps: number | null;
    kvTokenReadsSaved: number | null;
    /** Planned shared-prefix KV token reads saved (`planned_kv_token_reads_saved`), omitted when not reported. */
    plannedKvTokenReadsSaved?: number;
    kvTileQuant: KvTileQuant | null;
    /** Cumulative agent-step participations (`cumulative_coalesced_agent_steps` / SI `fused_decode_agents`). */
    cumulativeCoalescedAgentSteps?: number;
    /** Planned shared-prefix KV byte savings (`planned_saved_kv_bytes`). */
    plannedSavedKvBytes?: number;
    /** Actually executed fused-kernel KV byte savings (`executed_saved_kv_bytes`). */
    executedSavedKvBytes?: number;
}

/** Aggregated shared-prefix KV decode coalescing summary for one producer KV pool. */
export interface KvSharedPrefixStats {
    /** Latest instantaneous active coalesced agent count (0 when only cumulative/byte metrics were reported). */
    coalescedAgents: number;
    /** Peak simultaneous combined active coalesced agent count observed across loaded models. */
    peakCoalescedAgents: number;
    /** Latest shared prefix length in tokens (null when not reported). */
    sharedPrefixTokens: number | null;
    /** Cumulative executed/reported KV bandwidth bytes saved (0 when only planned estimates were reported). */
    kvBytesSaved: number;
    /** Cumulative fused decode steps (0 when not reported). */
    coalescedSteps: number;
    /** Cumulative KV token reads saved (0 when not reported). */
    kvTokenReadsSaved: number;
    /** Planned KV token reads saved (`planned_kv_token_reads_saved`), omitted when not reported. */
    plannedKvTokenReadsSaved?: number;
    /** Bounded tile quantization mode (e.g. `KVarN-Q8_0`), null when not reported. */
    kvTileQuant: KvTileQuant | null;
    /** Cumulative agent-step participations (`cumulative_coalesced_agent_steps` / `fused_decode_agents`), omitted when not reported. */
    cumulativeCoalescedAgentSteps?: number;
    /** Planned shared-prefix KV byte savings (`planned_saved_kv_bytes`), omitted when not reported. */
    plannedSavedKvBytes?: number;
    /** Actually executed fused-attention KV byte savings (`executed_saved_kv_bytes`), omitted when not reported. */
    executedSavedKvBytes?: number;
}

/** True for `kv.*`, `inference.decode.*`, `scheduler.batch.*`, and `request.completed` events. */
export function isSharedPrefixEventType(eventType: string): boolean {
    return (
        eventType.startsWith("kv.") ||
        eventType.startsWith("inference.decode.") ||
        eventType.startsWith("scheduler.batch.") ||
        eventType === "request.completed"
    );
}

function pickField(primary: Record<string, unknown>, nested: Record<string, unknown> | null, key: string, alias?: string): unknown {
    const direct = ownProp(primary, key);
    if (direct !== undefined) {
        return direct;
    }
    if (alias !== undefined) {
        const directAlias = ownProp(primary, alias);
        if (directAlias !== undefined) {
            return directAlias;
        }
    }
    if (nested !== null) {
        const sub = ownProp(nested, key);
        if (sub !== undefined) {
            return sub;
        }
        if (alias !== undefined) {
            return ownProp(nested, alias);
        }
    }
    return undefined;
}

/**
 * Extracts and bounds shared-prefix KV decode coalescing attributes from an
 * event's `attributes` (flat or nested under `shared_prefix` / `shared_prefix_decode`).
 * Distinguishes instantaneous `active_coalesced_agents` / `coalesced_agents` from
 * cumulative `cumulative_coalesced_agent_steps` / `fused_decode_agents`, and
 * `planned_saved_kv_bytes` from `executed_saved_kv_bytes`.
 * Returns `null` when no valid shared-prefix field is present.
 */
export function readSharedPrefixReport(attributes: unknown): SharedPrefixEventReport | null {
    if (!isPlainRecord(attributes)) {
        return null;
    }
    const subA = ownProp(attributes, "shared_prefix");
    const subB = ownProp(attributes, "shared_prefix_decode");
    const nested = isPlainRecord(subA) ? subA : isPlainRecord(subB) ? subB : null;

    const coalescedAgents = boundedNonNegInt(
        pickField(attributes, nested, "active_coalesced_agents", "coalesced_agents"),
        MAX_COALESCED_AGENTS,
    );
    const cumulativeCoalescedAgentSteps = boundedSafeOrUint64String(
        pickField(attributes, nested, "cumulative_coalesced_agent_steps", "fused_decode_agents"),
        Number.MAX_SAFE_INTEGER,
    );
    const sharedPrefixTokens = boundedNonNegInt(
        pickField(attributes, nested, "shared_prefix_tokens", "shared_prefix_len"),
        MAX_SHARED_PREFIX_TOKENS,
    );
    const kvBytesSaved = boundedSafeOrUint64String(
        pickField(attributes, nested, "kv_bytes_saved"),
        MAX_KV_BYTES_SAVED,
    );
    const plannedSavedKvBytes = boundedSafeOrUint64String(
        pickField(attributes, nested, "planned_saved_kv_bytes", "planned_kv_bytes_saved"),
        MAX_KV_BYTES_SAVED,
    );
    const executedSavedKvBytes = boundedSafeOrUint64String(
        pickField(attributes, nested, "executed_saved_kv_bytes", "executed_kv_bytes_saved"),
        MAX_KV_BYTES_SAVED,
    );
    const coalescedSteps = boundedSafeOrUint64String(
        pickField(attributes, nested, "coalesced_steps", "fused_decode_steps"),
        Number.MAX_SAFE_INTEGER,
    );
    const kvTokenReadsSaved = boundedSafeOrUint64String(
        pickField(attributes, nested, "kv_token_reads_saved", "executed_kv_token_reads_saved"),
        Number.MAX_SAFE_INTEGER,
    );
    const plannedKvTokenReadsSaved = boundedSafeOrUint64String(
        pickField(attributes, nested, "planned_kv_token_reads_saved"),
        Number.MAX_SAFE_INTEGER,
    );
    const kvTileQuant = readKvTileQuant(pickField(attributes, nested, "kv_tile_quant"));

    if (
        coalescedAgents === null &&
        cumulativeCoalescedAgentSteps === null &&
        sharedPrefixTokens === null &&
        kvBytesSaved === null &&
        plannedSavedKvBytes === null &&
        executedSavedKvBytes === null &&
        coalescedSteps === null &&
        kvTokenReadsSaved === null &&
        plannedKvTokenReadsSaved === null &&
        kvTileQuant === null
    ) {
        return null;
    }
    return {
        coalescedAgents,
        sharedPrefixTokens,
        kvBytesSaved,
        coalescedSteps,
        kvTokenReadsSaved,
        kvTileQuant,
        ...(cumulativeCoalescedAgentSteps !== null ? { cumulativeCoalescedAgentSteps } : {}),
        ...(plannedSavedKvBytes !== null ? { plannedSavedKvBytes } : {}),
        ...(executedSavedKvBytes !== null ? { executedSavedKvBytes } : {}),
        ...(plannedKvTokenReadsSaved !== null ? { plannedKvTokenReadsSaved } : {}),
    };
}

/** Reads active shared-prefix stats from a single event, or null when all activity counters are zero/absent. */
export function activeEventSharedPrefix(event: Pick<ObservatoryEvent, "event_type" | "attributes">): KvSharedPrefixStats | null {
    if (!isSharedPrefixEventType(event.event_type)) {
        return null;
    }
    const r = readSharedPrefixReport(event.attributes);
    if (!r) {
        return null;
    }
    const agents = r.coalescedAgents ?? 0;
    const executedBytes = r.executedSavedKvBytes;
    const plannedBytes = r.plannedSavedKvBytes;
    const agentSteps = r.cumulativeCoalescedAgentSteps;
    const effectiveBytes = r.kvBytesSaved ?? executedBytes ?? 0;
    if (agents <= 0 && effectiveBytes <= 0 && (plannedBytes ?? 0) <= 0 && (agentSteps ?? 0) <= 0) {
        return null;
    }
    return {
        coalescedAgents: agents,
        peakCoalescedAgents: agents,
        sharedPrefixTokens: r.sharedPrefixTokens,
        kvBytesSaved: effectiveBytes,
        coalescedSteps: r.coalescedSteps ?? 0,
        kvTokenReadsSaved: r.kvTokenReadsSaved ?? 0,
        kvTileQuant: r.kvTileQuant,
        ...(agentSteps !== undefined ? { cumulativeCoalescedAgentSteps: agentSteps } : {}),
        ...(plannedBytes !== undefined ? { plannedSavedKvBytes: plannedBytes } : {}),
        ...(executedBytes !== undefined ? { executedSavedKvBytes: executedBytes } : {}),
        ...(r.plannedKvTokenReadsSaved !== undefined ? { plannedKvTokenReadsSaved: r.plannedKvTokenReadsSaved } : {}),
    };
}

interface ScopedModelBucket {
    model: string | null;
    activeAgents: number;
    ownPeakAgents: number;

    gaugeBytes: number;
    gaugeSteps: number;
    gaugeReads: number;
    gaugePlannedReads: number | null;
    gaugeAgentSteps: number | null;
    gaugePlannedBytes: number | null;
    gaugeExecutedBytes: number | null;
    gaugePrefixTokens: number | null;
    gaugeTileQuant: KvTileQuant | null;

    deltaBytes: number;
    deltaSteps: number;
    deltaReads: number;
    deltaPlannedReads: number | null;
    deltaAgentSteps: number | null;
    deltaPlannedBytes: number | null;
    deltaExecutedBytes: number | null;
    deltaPrefixTokens: number | null;
    deltaTileQuant: KvTileQuant | null;
}

function emptyBucket(model: string | null): ScopedModelBucket {
    return {
        model,
        activeAgents: 0,
        ownPeakAgents: 0,
        gaugeBytes: 0,
        gaugeSteps: 0,
        gaugeReads: 0,
        gaugePlannedReads: null,
        gaugeAgentSteps: null,
        gaugePlannedBytes: null,
        gaugeExecutedBytes: null,
        gaugePrefixTokens: null,
        gaugeTileQuant: null,
        deltaBytes: 0,
        deltaSteps: 0,
        deltaReads: 0,
        deltaPlannedReads: null,
        deltaAgentSteps: null,
        deltaPlannedBytes: null,
        deltaExecutedBytes: null,
        deltaPrefixTokens: null,
        deltaTileQuant: null,
    };
}

function mergeBuckets(into: ScopedModelBucket, from: ScopedModelBucket): void {
    into.model = into.model ?? from.model;
    into.gaugeBytes = Math.max(into.gaugeBytes, from.gaugeBytes);
    into.gaugeSteps = Math.max(into.gaugeSteps, from.gaugeSteps);
    into.gaugeReads = Math.max(into.gaugeReads, from.gaugeReads);
    if (from.gaugePlannedReads !== null) {
        into.gaugePlannedReads = Math.max(into.gaugePlannedReads ?? 0, from.gaugePlannedReads);
    }
    if (from.gaugeAgentSteps !== null) {
        into.gaugeAgentSteps = Math.max(into.gaugeAgentSteps ?? 0, from.gaugeAgentSteps);
    }
    if (from.gaugePlannedBytes !== null) {
        into.gaugePlannedBytes = Math.max(into.gaugePlannedBytes ?? 0, from.gaugePlannedBytes);
    }
    if (from.gaugeExecutedBytes !== null) {
        into.gaugeExecutedBytes = Math.max(into.gaugeExecutedBytes ?? 0, from.gaugeExecutedBytes);
    }
    into.gaugePrefixTokens = from.gaugePrefixTokens ?? into.gaugePrefixTokens;
    into.gaugeTileQuant = from.gaugeTileQuant ?? into.gaugeTileQuant;

    into.deltaBytes = clampedSafeAdd(into.deltaBytes, from.deltaBytes);
    into.deltaSteps = clampedSafeAdd(into.deltaSteps, from.deltaSteps);
    into.deltaReads = clampedSafeAdd(into.deltaReads, from.deltaReads);
    if (from.deltaPlannedReads !== null) {
        into.deltaPlannedReads = clampedSafeAdd(into.deltaPlannedReads ?? 0, from.deltaPlannedReads);
    }
    if (from.deltaAgentSteps !== null) {
        into.deltaAgentSteps = clampedSafeAdd(into.deltaAgentSteps ?? 0, from.deltaAgentSteps);
    }
    if (from.deltaPlannedBytes !== null) {
        into.deltaPlannedBytes = clampedSafeAdd(into.deltaPlannedBytes ?? 0, from.deltaPlannedBytes);
    }
    if (from.deltaExecutedBytes !== null) {
        into.deltaExecutedBytes = clampedSafeAdd(into.deltaExecutedBytes ?? 0, from.deltaExecutedBytes);
    }
    into.deltaPrefixTokens = from.deltaPrefixTokens ?? into.deltaPrefixTokens;
    into.deltaTileQuant = from.deltaTileQuant ?? into.deltaTileQuant;
    into.ownPeakAgents = Math.max(into.ownPeakAgents, from.ownPeakAgents);
}

/**
 * Bounded per-stream aggregator for shared-prefix KV decode coalescing telemetry.
 * - Maintains a shared `model_id <-> model` identity registry from `kv.pool.configured`
 *   and model-bearing events (rejecting stale lower numeric `model_id` stragglers) so
 *   `model_id`-only `kv.usage` events associate with `model` and drop cleanly on `model.unload`.
 * - Reconciles cumulative gauges vs incremental deltas **per model** first, then sums across models.
 * - Tracks `peakCoalescedAgents` as the peak of simultaneous combined active concurrency
 *   observed across loaded models as events arrive.
 */
export class SharedPrefixStreamState {
    private readonly modelById = new Map<string, string>();
    private readonly highestIdByModel = new Map<string, number>();
    private readonly models = new Map<string, ScopedModelBucket>();
    private unscoped: ScopedModelBucket = emptyBucket(null);
    private combinedActiveAgents = 0;
    private peakCombinedAgents = 0;

    private modelIdOf(attributes: Record<string, unknown>): string | null {
        const raw = ownProp(attributes, "model_id");
        if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) {
            return String(raw);
        }
        if (typeof raw === "string" && raw.length > 0 && raw.length <= 64 && raw !== "-") {
            return raw;
        }
        return null;
    }

    private modelNameOf(attributes: Record<string, unknown>): string | null {
        const m = ownProp(attributes, "model");
        return typeof m === "string" && m.length > 0 && m.length <= 256 ? m : null;
    }

    private bindModelId(id: string, name: string): void {
        if (!this.modelById.has(id) && this.modelById.size >= MAX_TRACKED_MODELS_PER_STREAM) {
            const oldest = this.modelById.keys().next().value;
            if (oldest !== undefined) {
                this.modelById.delete(oldest);
            }
        }
        this.modelById.set(id, name);
    }

    private bindHighestNumericId(name: string, numId: number): void {
        if (!this.highestIdByModel.has(name) && this.highestIdByModel.size >= MAX_TRACKED_MODELS_PER_STREAM) {
            const oldest = this.highestIdByModel.keys().next().value;
            if (oldest !== undefined) {
                this.highestIdByModel.delete(oldest);
            }
        }
        this.highestIdByModel.set(name, numId);
    }

    private removeBucket(key: string): void {
        const existing = this.models.get(key);
        if (!existing) {
            return;
        }
        this.combinedActiveAgents = Math.max(0, this.combinedActiveAgents - existing.activeAgents);
        this.models.delete(key);
        this.clampPeakToRemaining();
    }

    private clampPeakToRemaining(): void {
        if (this.models.size === 0) {
            this.peakCombinedAgents = this.unscoped.ownPeakAgents;
            return;
        }
        let maxPossibleRemaining = 0;
        for (const b of this.models.values()) {
            maxPossibleRemaining = clampedSafeAdd(maxPossibleRemaining, b.ownPeakAgents);
        }
        maxPossibleRemaining = Math.max(maxPossibleRemaining, this.unscoped.ownPeakAgents);
        this.peakCombinedAgents = Math.max(
            this.combinedActiveAgents,
            Math.min(this.peakCombinedAgents, maxPossibleRemaining),
        );
    }

    private updateActiveConcurrency(bucket: ScopedModelBucket, isScoped: boolean, nextAgents: number): void {
        if (isScoped) {
            const prev = bucket.activeAgents;
            bucket.activeAgents = nextAgents;
            if (nextAgents > bucket.ownPeakAgents) {
                bucket.ownPeakAgents = nextAgents;
            }
            this.combinedActiveAgents = Math.max(0, this.combinedActiveAgents + (nextAgents - prev));
        } else {
            bucket.activeAgents = nextAgents;
            if (nextAgents > bucket.ownPeakAgents) {
                bucket.ownPeakAgents = nextAgents;
            }
        }
        const observed = this.combinedActiveAgents > 0 ? this.combinedActiveAgents : this.unscoped.activeAgents;
        if (observed > this.peakCombinedAgents) {
            this.peakCombinedAgents = observed;
        }
    }

    private getOrCreateScopedBucket(bucketKey: string, modelName: string | null): ScopedModelBucket {
        let bucket = this.models.get(bucketKey);
        if (!bucket) {
            if (this.models.size >= MAX_TRACKED_MODELS_PER_STREAM) {
                const oldest = this.models.keys().next().value;
                if (oldest !== undefined) {
                    this.removeBucket(oldest);
                }
            }
            bucket = emptyBucket(modelName);
            this.models.set(bucketKey, bucket);
        } else if (modelName !== null) {
            bucket.model = modelName;
        }
        return bucket;
    }

    /**
     * Resolves `(model_id, model)` identity, rejects stale lower numeric `model_id` stragglers,
     * and optionally resets the resolved model's state (`isReset = true` on `kv.pool.configured`).
     * Returns `null` when rejected as a stale straggler.
     */
    private resolveIdentity(
        attributes: Record<string, unknown>,
        isReset: boolean,
    ): { bucketKey: string | null; modelName: string | null } | null {
        const id = this.modelIdOf(attributes);
        const explicitName = this.modelNameOf(attributes);
        const knownName = explicitName ?? (id !== null ? (this.modelById.get(id) ?? null) : null);
        const numId = id !== null ? numericModelId(id) : null;

        if (knownName !== null && numId !== null) {
            const highest = this.highestIdByModel.get(knownName);
            if (highest !== undefined && highest > numId) {
                // Stale straggler from an older load of the same model name: reject before modifying state.
                return null;
            }
            if (highest === undefined || numId > highest) {
                for (const [k, mappedName] of [...this.modelById]) {
                    if (mappedName === knownName && (numericModelId(k) ?? Infinity) < numId) {
                        // Keep the old id -> model mapping so late model_id-only stragglers still
                        // resolve to knownName and hit the stale highest > numId rejection above.
                        this.removeBucket(`id:${k}`);
                    }
                }
                this.bindHighestNumericId(knownName, numId);
            }
        }

        if (id !== null && knownName !== null) {
            this.bindModelId(id, knownName);
            const idBucketKey = `id:${id}`;
            const nameBucketKey = `name:${knownName}`;
            if (isReset) {
                this.removeBucket(idBucketKey);
                this.removeBucket(nameBucketKey);
            } else {
                const orphanIdBucket = this.models.get(idBucketKey);
                if (orphanIdBucket) {
                    const target = this.getOrCreateScopedBucket(nameBucketKey, knownName);
                    const carryAgents = Math.max(target.activeAgents, orphanIdBucket.activeAgents);
                    // Merge before removing idBucketKey so clampPeakToRemaining sees the carried ownPeakAgents.
                    mergeBuckets(target, orphanIdBucket);
                    this.removeBucket(idBucketKey);
                    this.updateActiveConcurrency(target, true, carryAgents);
                }
            }
            return { bucketKey: nameBucketKey, modelName: knownName };
        }

        if (knownName !== null) {
            const nameBucketKey = `name:${knownName}`;
            if (isReset) {
                this.removeBucket(nameBucketKey);
            }
            return { bucketKey: nameBucketKey, modelName: knownName };
        }

        if (id !== null) {
            const idBucketKey = `id:${id}`;
            if (isReset) {
                this.removeBucket(idBucketKey);
            }
            return { bucketKey: idBucketKey, modelName: null };
        }

        if (isReset) {
            this.unscoped = emptyBucket(null);
            this.clampPeakToRemaining();
        }
        return { bucketKey: null, modelName: null };
    }

    /** Registers/resets a model pool configuration (`kv.pool.configured`), returning false if stale. */
    configureModel(attributes: unknown): boolean {
        if (!isPlainRecord(attributes)) {
            return false;
        }
        return this.resolveIdentity(attributes, true) !== null;
    }

    resetModelById(attributes: unknown): void {
        if (!isPlainRecord(attributes)) {
            return;
        }
        if (this.modelIdOf(attributes) === null && this.modelNameOf(attributes) === null) {
            return;
        }
        this.configureModel(attributes);
    }

    unloadModelByName(modelName: string | null): void {
        if (!modelName) {
            return;
        }
        this.highestIdByModel.delete(modelName);
        for (const [id, mapped] of [...this.modelById]) {
            if (mapped === modelName) {
                this.modelById.delete(id);
                this.removeBucket(`id:${id}`);
            }
        }
        this.removeBucket(`name:${modelName}`);
        for (const [k, b] of [...this.models]) {
            if (b.model === modelName) {
                this.removeBucket(k);
            }
        }
    }

    /** Ingests one event; returns true when active shared-prefix telemetry was observed. */
    note(event: ObservatoryEvent): boolean {
        const t = event.event_type;
        if (t === "model.unloaded" || t === "kv.model.reset") {
            if (isPlainRecord(event.attributes)) {
                this.resetModelById(event.attributes);
            }
            return false;
        }
        if (!isSharedPrefixEventType(t) || !isPlainRecord(event.attributes)) {
            return false;
        }
        const isConfigReset = t === "kv.pool.configured";
        const resolved = this.resolveIdentity(event.attributes, isConfigReset);
        if (resolved === null) {
            return false;
        }
        const report = readSharedPrefixReport(event.attributes);
        if (!report) {
            return false;
        }

        const isGauge =
            t === "kv.usage" ||
            t === "kv.sequence.usage" ||
            isConfigReset ||
            ownProp(event.attributes, "cumulative") === true;

        const isScoped = resolved.bucketKey !== null;
        const bucket = isScoped
            ? this.getOrCreateScopedBucket(resolved.bucketKey!, resolved.modelName)
            : this.unscoped;

        if (isGauge) {
            if (report.coalescedAgents !== null) {
                this.updateActiveConcurrency(bucket, isScoped, report.coalescedAgents);
            }
            if (report.sharedPrefixTokens !== null) {
                bucket.gaugePrefixTokens = report.sharedPrefixTokens;
            }
            if (report.kvBytesSaved !== null) {
                bucket.gaugeBytes = report.kvBytesSaved;
            }
            if (report.plannedSavedKvBytes !== undefined) {
                bucket.gaugePlannedBytes = report.plannedSavedKvBytes;
            }
            if (report.executedSavedKvBytes !== undefined) {
                bucket.gaugeExecutedBytes = report.executedSavedKvBytes;
            }
            if (report.coalescedSteps !== null) {
                bucket.gaugeSteps = report.coalescedSteps;
            }
            if (report.cumulativeCoalescedAgentSteps !== undefined) {
                bucket.gaugeAgentSteps = report.cumulativeCoalescedAgentSteps;
            }
            if (report.kvTokenReadsSaved !== null) {
                bucket.gaugeReads = report.kvTokenReadsSaved;
            }
            if (report.plannedKvTokenReadsSaved !== undefined) {
                bucket.gaugePlannedReads = report.plannedKvTokenReadsSaved;
            }
            if (report.kvTileQuant !== null) {
                bucket.gaugeTileQuant = report.kvTileQuant;
            }
        } else {
            if (report.coalescedAgents !== null && report.coalescedAgents > 0) {
                this.updateActiveConcurrency(bucket, isScoped, report.coalescedAgents);
            }
            if (report.sharedPrefixTokens !== null) {
                bucket.deltaPrefixTokens = report.sharedPrefixTokens;
            }
            if (report.kvBytesSaved !== null) {
                bucket.deltaBytes = clampedSafeAdd(bucket.deltaBytes, report.kvBytesSaved);
            }
            if (report.plannedSavedKvBytes !== undefined) {
                bucket.deltaPlannedBytes = clampedSafeAdd(bucket.deltaPlannedBytes ?? 0, report.plannedSavedKvBytes);
            }
            if (report.executedSavedKvBytes !== undefined) {
                bucket.deltaExecutedBytes = clampedSafeAdd(bucket.deltaExecutedBytes ?? 0, report.executedSavedKvBytes);
            }
            if (report.coalescedSteps !== null) {
                bucket.deltaSteps = clampedSafeAdd(bucket.deltaSteps, report.coalescedSteps);
            }
            if (report.cumulativeCoalescedAgentSteps !== undefined) {
                bucket.deltaAgentSteps = clampedSafeAdd(bucket.deltaAgentSteps ?? 0, report.cumulativeCoalescedAgentSteps);
            }
            if (report.kvTokenReadsSaved !== null) {
                bucket.deltaReads = clampedSafeAdd(bucket.deltaReads, report.kvTokenReadsSaved);
            }
            if (report.plannedKvTokenReadsSaved !== undefined) {
                bucket.deltaPlannedReads = clampedSafeAdd(bucket.deltaPlannedReads ?? 0, report.plannedKvTokenReadsSaved);
            }
            if (report.kvTileQuant !== null) {
                bucket.deltaTileQuant = report.kvTileQuant;
            }
        }

        return (
            (report.coalescedAgents ?? 0) > 0 ||
            (report.kvBytesSaved ?? 0) > 0 ||
            (report.plannedSavedKvBytes ?? 0) > 0 ||
            (report.executedSavedKvBytes ?? 0) > 0 ||
            (report.cumulativeCoalescedAgentSteps ?? 0) > 0
        );
    }

    private reconcileBucket(b: ScopedModelBucket) {
        const legacyBytes = Math.max(b.gaugeBytes, b.deltaBytes);
        const plannedBytes =
            b.gaugePlannedBytes !== null || b.deltaPlannedBytes !== null
                ? Math.max(b.gaugePlannedBytes ?? 0, b.deltaPlannedBytes ?? 0)
                : null;
        const executedBytes =
            b.gaugeExecutedBytes !== null || b.deltaExecutedBytes !== null
                ? Math.max(b.gaugeExecutedBytes ?? 0, b.deltaExecutedBytes ?? 0)
                : null;
        const effectiveBytes = legacyBytes > 0 ? legacyBytes : (executedBytes ?? 0);
        const steps = Math.max(b.gaugeSteps, b.deltaSteps);
        const reads = Math.max(b.gaugeReads, b.deltaReads);
        const plannedReads =
            b.gaugePlannedReads !== null || b.deltaPlannedReads !== null
                ? Math.max(b.gaugePlannedReads ?? 0, b.deltaPlannedReads ?? 0)
                : null;
        const agentSteps =
            b.gaugeAgentSteps !== null || b.deltaAgentSteps !== null
                ? Math.max(b.gaugeAgentSteps ?? 0, b.deltaAgentSteps ?? 0)
                : null;
        const prefixTokens = b.gaugePrefixTokens ?? b.deltaPrefixTokens;
        const tileQuant = b.gaugeTileQuant ?? b.deltaTileQuant;
        return { effectiveBytes, plannedBytes, executedBytes, steps, reads, plannedReads, agentSteps, prefixTokens, tileQuant };
    }

    /** Produces the bounded summary, or `null` when no active shared-prefix metric is above zero. */
    summary(): KvSharedPrefixStats | null {
        let scopedBytes = 0;
        let scopedSteps = 0;
        let scopedReads = 0;
        let scopedPlannedReads: number | null = null;
        let scopedPlanned: number | null = null;
        let scopedExecuted: number | null = null;
        let scopedAgentSteps: number | null = null;
        let scopedPrefixTokens: number | null = null;
        let scopedTileQuant: KvTileQuant | null = null;

        for (const b of this.models.values()) {
            const r = this.reconcileBucket(b);
            scopedBytes = clampedSafeAdd(scopedBytes, r.effectiveBytes);
            scopedSteps = clampedSafeAdd(scopedSteps, r.steps);
            scopedReads = clampedSafeAdd(scopedReads, r.reads);
            if (r.plannedReads !== null) {
                scopedPlannedReads = clampedSafeAdd(scopedPlannedReads ?? 0, r.plannedReads);
            }
            if (r.plannedBytes !== null) {
                scopedPlanned = clampedSafeAdd(scopedPlanned ?? 0, r.plannedBytes);
            }
            if (r.executedBytes !== null) {
                scopedExecuted = clampedSafeAdd(scopedExecuted ?? 0, r.executedBytes);
            }
            if (r.agentSteps !== null) {
                scopedAgentSteps = clampedSafeAdd(scopedAgentSteps ?? 0, r.agentSteps);
            }
            if (r.prefixTokens !== null) {
                scopedPrefixTokens =
                    scopedPrefixTokens === null ? r.prefixTokens : Math.max(scopedPrefixTokens, r.prefixTokens);
            }
            if (r.tileQuant !== null) {
                scopedTileQuant = r.tileQuant;
            }
        }

        const u = this.reconcileBucket(this.unscoped);
        const coalescedAgents = Math.min(
            MAX_COALESCED_AGENTS,
            this.combinedActiveAgents > 0 ? this.combinedActiveAgents : this.unscoped.activeAgents,
        );
        const peakCoalescedAgents = Math.min(
            MAX_COALESCED_AGENTS,
            Math.max(this.peakCombinedAgents, coalescedAgents),
        );
        const kvBytesSaved = Math.max(scopedBytes, u.effectiveBytes);
        const plannedSavedKvBytes =
            scopedPlanned !== null || u.plannedBytes !== null
                ? Math.max(scopedPlanned ?? 0, u.plannedBytes ?? 0)
                : undefined;
        const executedSavedKvBytes =
            scopedExecuted !== null || u.executedBytes !== null
                ? Math.max(scopedExecuted ?? 0, u.executedBytes ?? 0)
                : undefined;
        const plannedKvTokenReadsSaved =
            scopedPlannedReads !== null || u.plannedReads !== null
                ? Math.max(scopedPlannedReads ?? 0, u.plannedReads ?? 0)
                : undefined;
        const cumulativeCoalescedAgentSteps =
            scopedAgentSteps !== null || u.agentSteps !== null
                ? Math.max(scopedAgentSteps ?? 0, u.agentSteps ?? 0)
                : undefined;

        if (
            coalescedAgents <= 0 &&
            kvBytesSaved <= 0 &&
            (plannedSavedKvBytes ?? 0) <= 0 &&
            (executedSavedKvBytes ?? 0) <= 0 &&
            (plannedKvTokenReadsSaved ?? 0) <= 0 &&
            (cumulativeCoalescedAgentSteps ?? 0) <= 0
        ) {
            return null;
        }
        return {
            coalescedAgents,
            peakCoalescedAgents,
            sharedPrefixTokens: scopedPrefixTokens ?? u.prefixTokens,
            kvBytesSaved,
            coalescedSteps: Math.max(scopedSteps, u.steps),
            kvTokenReadsSaved: Math.max(scopedReads, u.reads),
            kvTileQuant: scopedTileQuant ?? u.tileQuant,
            ...(cumulativeCoalescedAgentSteps !== undefined ? { cumulativeCoalescedAgentSteps } : {}),
            ...(plannedSavedKvBytes !== undefined ? { plannedSavedKvBytes } : {}),
            ...(executedSavedKvBytes !== undefined ? { executedSavedKvBytes } : {}),
            ...(plannedKvTokenReadsSaved !== undefined ? { plannedKvTokenReadsSaved } : {}),
        };
    }
}

const KIB = 1024;
const MIB = 1024 * KIB;
const GIB = 1024 * MIB;
const TIB = 1024 * GIB;

/** Human-readable byte formatter for KV bandwidth savings (`640 B`, `512.0 KiB`, `8.75 MiB`, `1.25 GiB`). */
export function fmtCompactBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes < 0) {
        return "0 B";
    }
    if (bytes < KIB) {
        return `${Math.round(bytes)} B`;
    }
    if (bytes < MIB) {
        return `${(bytes / KIB).toFixed(1)} KiB`;
    }
    if (bytes < GIB) {
        return `${(bytes / MIB).toFixed(2)} MiB`;
    }
    if (bytes < TIB) {
        return `${(bytes / GIB).toFixed(2)} GiB`;
    }
    return `${(bytes / TIB).toFixed(2)} TiB`;
}

/** Concise Shared-Prefix Coalescing readout sentence for KV Cache Pool rows, badges, and selection panels. */
export function formatSharedPrefixReadout(stats: KvSharedPrefixStats): string {
    const parts: string[] = [];
    if (stats.coalescedAgents > 0) {
        const peakNote =
            stats.peakCoalescedAgents > stats.coalescedAgents ? ` (peak ${stats.peakCoalescedAgents})` : "";
        parts.push(`${stats.coalescedAgents} ${stats.coalescedAgents === 1 ? "agent" : "agents"}${peakNote}`);
    }
    if (stats.sharedPrefixTokens !== null && stats.sharedPrefixTokens > 0) {
        parts.push(`${stats.sharedPrefixTokens} prefix ${stats.sharedPrefixTokens === 1 ? "token" : "tokens"}`);
    }
    const hasPlanned = stats.plannedSavedKvBytes !== undefined && stats.plannedSavedKvBytes > 0;
    const hasExecuted = stats.executedSavedKvBytes !== undefined && stats.executedSavedKvBytes > 0;
    if (hasExecuted && hasPlanned) {
        parts.push(`${fmtCompactBytes(stats.executedSavedKvBytes!)} executed / ${fmtCompactBytes(stats.plannedSavedKvBytes!)} planned KV saved`);
    } else if (hasExecuted) {
        parts.push(`${fmtCompactBytes(stats.executedSavedKvBytes!)} KV saved`);
    } else if (stats.kvBytesSaved > 0) {
        parts.push(`${fmtCompactBytes(stats.kvBytesSaved)} KV saved`);
    } else if (hasPlanned) {
        parts.push(`${fmtCompactBytes(stats.plannedSavedKvBytes!)} planned KV saved`);
    }
    if (stats.coalescedSteps > 0) {
        parts.push(`${stats.coalescedSteps} ${stats.coalescedSteps === 1 ? "step" : "steps"}`);
    }
    if (stats.cumulativeCoalescedAgentSteps !== undefined && stats.cumulativeCoalescedAgentSteps > 0) {
        parts.push(
            `${stats.cumulativeCoalescedAgentSteps} ${stats.cumulativeCoalescedAgentSteps === 1 ? "agent-step" : "agent-steps"}`,
        );
    }
    if (stats.kvTileQuant !== null) {
        parts.push(stats.kvTileQuant);
    }
    return `shared-prefix coalescing: ${parts.join(" · ")}`;
}

/** Plain-language attribution readout for `cplm_copy_gate` (`g_t in [0, 1]`). */
export function formatCopyGateText(gate: number): string {
    const clamped = Math.min(1, Math.max(0, gate));
    const ptrPct = (clamped * 100).toFixed(1);
    const trunkPct = ((1 - clamped) * 100).toFixed(1);
    return `CPLM copy gate ${ptrPct}% pointer copy · ${trunkPct}% trunk vocab`;
}

/** Plain-language attribution readout for `cplm_novel_lex_alpha` (`alpha_t in [0, 1]`). */
export function formatNovelLexAlphaText(alpha: number): string {
    const clamped = Math.min(1, Math.max(0, alpha));
    const memPct = (clamped * 100).toFixed(1);
    const trunkPct = ((1 - clamped) * 100).toFixed(1);
    return `CPLM novel lexical alpha ${memPct}% lexical memory · ${trunkPct}% trunk outside`;
}

/** Plain-language attribution readout for `cplm_support_tilt` (`delta_t in [-2, 2]`). */
export function formatSupportTiltText(tilt: number): string {
    const clamped = Math.min(MAX_SUPPORT_TILT_ABS, Math.max(-MAX_SUPPORT_TILT_ABS, tilt));
    if (Math.abs(clamped) < 1e-4) {
        return `CPLM support tilt neutral (1.00× novel-vs-seen odds)`;
    }
    if (clamped > 0) {
        const odds = Math.exp(clamped);
        return `CPLM support tilt +${clamped.toFixed(3)} log-odds (${odds.toFixed(2)}× toward novel tokens)`;
    }
    const towardSeenOdds = Math.exp(-clamped);
    return `CPLM support tilt ${clamped.toFixed(3)} log-odds (${towardSeenOdds.toFixed(2)}× toward seen tokens)`;
}

/** Concise badge text for `cplm_lex_format` and resident-vs-dense RAM savings. */
export function formatCplmLexFormatText(ext: Pick<CplmExtendedTelemetry, "lexFormat" | "lexResidentBytes" | "lexDenseBytes" | "lexCompressionRatio">): string {
    const parts: string[] = [];
    if (ext.lexFormat !== null) {
        parts.push(ext.lexFormat);
    }
    if (ext.lexResidentBytes !== null && ext.lexCompressionRatio !== null && ext.lexDenseBytes !== null) {
        parts.push(`${fmtCompactBytes(ext.lexResidentBytes)} (${ext.lexCompressionRatio.toFixed(1)}x vs ${fmtCompactBytes(ext.lexDenseBytes)})`);
    } else if (ext.lexResidentBytes !== null) {
        parts.push(fmtCompactBytes(ext.lexResidentBytes));
    } else if (ext.lexDenseBytes !== null) {
        parts.push(`dense ${fmtCompactBytes(ext.lexDenseBytes)}`);
    }
    return parts.join(" · ");
}

/** Plain-language readout for `cplm_dirichlet_lam_bi` (`lam_bi in [0, 1]`). */
export function formatDirichletLamBiText(lamBi: number): string {
    if (!Number.isFinite(lamBi)) {
        return "";
    }
    const clamped = Math.min(1, Math.max(0, lamBi));
    const biPct = (clamped * 100).toFixed(1);
    const uniPct = ((1 - clamped) * 100).toFixed(1);
    return `${biPct}% bi / ${uniPct}% uni`;
}

/** Plain-language readout for `cplm_spec_tau` (`tau in [1.0, 64.0]`). */
export function formatSpecTauText(tau: number): string {
    if (!Number.isFinite(tau)) {
        return "";
    }
    const clamped = Math.min(MAX_CPLM_SPEC_TAU, Math.max(MIN_CPLM_SPEC_TAU, tau));
    return `${clamped.toFixed(2)} tok/fwd`;
}

/** Plain-language readout for `cplm_spec_alpha` (`alpha in [0, 1]`). */
export function formatSpecAlphaText(alpha: number): string {
    if (!Number.isFinite(alpha)) {
        return "";
    }
    const clamped = Math.min(1, Math.max(0, alpha));
    return `${(clamped * 100).toFixed(1)}% accepted`;
}

/** Fixed ring length for recent valid CPLM telemetry records in `SharedPrefixSummary`. */
export const SHARED_PREFIX_TELEMETRY_WINDOW = 8;

export interface CplmTelemetryEntry {
    eventId: string;
    streamKey: string;
    token: CplmTokenTelemetry | null;
    extended: CplmExtendedTelemetry | null;
}

export interface SharedPrefixStreamSummary {
    streamKey: string;
    summary: KvSharedPrefixStats | null;
    latestToken: CplmTokenTelemetry | null;
    latestExtended: CplmExtendedTelemetry | null;
}

export interface SharedPrefixSummary {
    streams: SharedPrefixStreamSummary[];
    recent: CplmTelemetryEntry[];
}

interface StreamSharedPrefixEntry {
    state: SharedPrefixStreamState | null;
    latestToken: CplmTokenTelemetry | null;
    latestExtended: CplmExtendedTelemetry | null;
}

function copyTelemetryEntry(entry: CplmTelemetryEntry): CplmTelemetryEntry {
    return {
        eventId: entry.eventId,
        streamKey: entry.streamKey,
        token: entry.token !== null ? { ...entry.token } : null,
        extended: entry.extended !== null ? { ...entry.extended } : null,
    };
}

class SharedPrefixSummaryIndex {
    private readonly streams = new Map<string, StreamSharedPrefixEntry>();
    private readonly ring: (CplmTelemetryEntry | undefined)[] = new Array<CplmTelemetryEntry | undefined>(
        SHARED_PREFIX_TELEMETRY_WINDOW,
    );
    private cursor = 0;
    private size = 0;

    apply(event: ObservatoryEvent, keys: IdentityKeys): void {
        const t = event.event_type;
        const isKv = isSharedPrefixEventType(t);
        const token = eventCplmTelemetry(event);
        const extended = eventCplmExtendedTelemetry(event);
        if (!isKv && token === null && extended === null && t !== "model.unload" && t !== "model.unloaded") {
            return;
        }
        const key = keys.stream(event);
        let entry = this.streams.get(key);
        if (t === "model.unload") {
            const rawModel = isPlainRecord(event.attributes) ? ownProp(event.attributes, "model") : undefined;
            entry?.state?.unloadModelByName(typeof rawModel === "string" && rawModel.length > 0 ? rawModel : null);
            return;
        }
        if (t === "model.unloaded" || t === "kv.model.reset") {
            if (isPlainRecord(event.attributes)) {
                entry?.state?.resetModelById(event.attributes);
            }
            return;
        }
        if (entry === undefined) {
            entry = { state: null, latestToken: null, latestExtended: null };
            this.streams.set(key, entry);
        }
        if (isKv) {
            const state = (entry.state ??= new SharedPrefixStreamState());
            if (t === "kv.pool.configured") {
                state.configureModel(event.attributes);
            }
            state.note(event);
        }
        if (token !== null || extended !== null) {
            if (token !== null) {
                entry.latestToken = token;
            }
            if (extended !== null) {
                entry.latestExtended = extended;
            }
            this.ring[this.cursor] = { eventId: event.event_id, streamKey: key, token, extended };
            this.cursor = (this.cursor + 1) % SHARED_PREFIX_TELEMETRY_WINDOW;
            if (this.size < SHARED_PREFIX_TELEMETRY_WINDOW) {
                this.size += 1;
            }
        }
    }

    report(onlyStream: string | undefined): SharedPrefixSummary {
        const streams: SharedPrefixStreamSummary[] = [];
        const emit = (streamKey: string, entry: StreamSharedPrefixEntry): void => {
            streams.push({
                streamKey,
                summary: entry.state?.summary() ?? null,
                latestToken: entry.latestToken !== null ? { ...entry.latestToken } : null,
                latestExtended: entry.latestExtended !== null ? { ...entry.latestExtended } : null,
            });
        };
        if (onlyStream === undefined) {
            for (const [streamKey, entry] of this.streams) {
                emit(streamKey, entry);
            }
        } else {
            const entry = this.streams.get(onlyStream);
            if (entry !== undefined) {
                emit(onlyStream, entry);
            }
        }
        const recent: CplmTelemetryEntry[] = [];
        for (let j = this.size; j > 0; j -= 1) {
            const slot = (this.cursor - j + SHARED_PREFIX_TELEMETRY_WINDOW) % SHARED_PREFIX_TELEMETRY_WINDOW;
            recent.push(copyTelemetryEntry(this.ring[slot]!));
        }
        return { streams, recent };
    }
}

const sharedPrefixQuery = createHistoryBookmarkQuery<
    string | undefined,
    SharedPrefixSummary,
    SharedPrefixSummaryIndex
>(() => new SharedPrefixSummaryIndex());

/**
 * Incremental store-bookmark summary of per-stream shared-prefix KV coalescing
 * plus the global 8-event ring of recent valid CPLM telemetry records.
 * Returns caller-owned copies on every call.
 */
export function deriveSharedPrefixSummary(
    events: readonly ObservatoryEvent[],
    count?: number,
    onlyStream?: string,
): SharedPrefixSummary {
    return sharedPrefixQuery.read(events, count, onlyStream);
}

/** Read-only snapshot of the incremental shared-prefix bookmark index counters. */
export function sharedPrefixIndexStats(): Readonly<HistoryBookmarkStats> {
    return { ...sharedPrefixQuery.stats };
}
