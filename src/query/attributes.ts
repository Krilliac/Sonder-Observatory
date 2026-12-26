/**
 * Producer attribute conventions shared by metrics, diagnostics and replay.
 *
 * Observatory's own synthetic fixture and Sonder-Inference (b2170c0) name some
 * attributes differently. These readers accept both spellings so one reading
 * rule lives in one place. They never invent values: when neither spelling is
 * present the result is null. See docs/telemetry-schema.md.
 */
import type { ObservatoryEvent } from "../protocol/events";
import { producerStreamKey } from "./identity";

export { producerInstance } from "./identity";

const MIB = 1024 * 1024;

function finite(value: unknown): number | null {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function nonNegativeFinite(value: unknown): number | null {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function mibToSafeBytes(value: unknown): number | null {
    const mib = nonNegativeFinite(value);
    if (mib === null) {
        return null;
    }
    const bytes = mib * MIB;
    return Number.isFinite(bytes) && bytes <= Number.MAX_SAFE_INTEGER ? bytes : null;
}

export type MemorySource =
    | "used_bytes"
    | "available_bytes"
    | "effective_vram_mib"
    | "uma_bytes"
    | "dedicated_bytes"
    | "used_fraction";

export interface MemoryUsage {
    usedBytes: number | null;
    totalBytes: number | null;
    fraction: number;
    /** Which attribute convention the value was read from. */
    source: MemorySource;
}

/** Canonical memory kind attribute (`cpu`, `gpu`, `vram`, `ram`, …) of a `device.memory.sample`, or null. */
export function deviceMemoryKind(event: ObservatoryEvent): string | null {
    const k = event.attributes.kind;
    if (typeof k !== "string") {
        return null;
    }
    const trimmed = k.trim();
    return trimmed.length > 0 ? trimmed : null;
}

/**
 * Memory usage of a `device.memory.sample`, from (in order):
 * 1. `used_bytes` + `total_bytes` (Observatory fixture & discrete GPU samples),
 * 2. `total_bytes` + `available_bytes` (Sonder-Inference: used = total - available),
 * 3. `effective_vram_mib` + `effective_free_vram_mib` (Sonder-Inference integrated
 *    UMA iGPU e.g. Radeon 780M and discrete GPUs omitting generic byte fields),
 * 4. UMA byte fields (`is_integrated_uma: true` with `dedicated_total_bytes` +
 *    `shared_total_bytes` and unified `dedicated_free_bytes`),
 * 5. Discrete GPU `dedicated_total_bytes` + `dedicated_free_bytes`,
 * 6. `used_fraction`.
 *
 * Anomalous readings (free > total, zero total, missing free count) never
 * underflow or fabricate zero usage.
 */
export function memoryUsage(event: ObservatoryEvent): MemoryUsage | null {
    const a = event.attributes;
    const total = finite(a.total_bytes);
    const used = nonNegativeFinite(a.used_bytes);
    if (used !== null && total !== null && total > 0) {
        return { usedBytes: used, totalBytes: total, fraction: used / total, source: "used_bytes" };
    }
    const available = finite(a.available_bytes);
    if (available !== null && total !== null && total > 0 && available >= 0 && available <= total) {
        const u = total - available;
        return { usedBytes: u, totalBytes: total, fraction: u / total, source: "available_bytes" };
    }
    const effectiveTotal = mibToSafeBytes(a.effective_vram_mib);
    const effectiveFree = mibToSafeBytes(a.effective_free_vram_mib);
    if (effectiveTotal !== null && effectiveTotal > 0 && effectiveFree !== null && effectiveFree <= effectiveTotal) {
        const u = effectiveTotal - effectiveFree;
        return { usedBytes: u, totalBytes: effectiveTotal, fraction: u / effectiveTotal, source: "effective_vram_mib" };
    }
    const dedicatedTotal = nonNegativeFinite(a.dedicated_total_bytes);
    const dedicatedFree = nonNegativeFinite(a.dedicated_free_bytes);
    const sharedTotal = nonNegativeFinite(a.shared_total_bytes);
    if (a.is_integrated_uma === true) {
        // Integrated UMA free spans BIOS carveout (dedicated) + GTT (shared).
        const umaTotal =
            effectiveTotal ??
            (dedicatedTotal !== null && sharedTotal !== null
                ? dedicatedTotal + sharedTotal
                : (sharedTotal ?? dedicatedTotal));
        if (
            umaTotal !== null &&
            umaTotal > 0 &&
            Number.isFinite(umaTotal) &&
            umaTotal <= Number.MAX_SAFE_INTEGER &&
            dedicatedFree !== null &&
            dedicatedFree <= umaTotal
        ) {
            const u = umaTotal - dedicatedFree;
            return { usedBytes: u, totalBytes: umaTotal, fraction: u / umaTotal, source: "uma_bytes" };
        }
    } else if (dedicatedTotal !== null && dedicatedTotal > 0 && dedicatedFree !== null && dedicatedFree <= dedicatedTotal) {
        const u = dedicatedTotal - dedicatedFree;
        return { usedBytes: u, totalBytes: dedicatedTotal, fraction: u / dedicatedTotal, source: "dedicated_bytes" };
    }
    const fraction = finite(a.used_fraction);
    return fraction === null ? null : { usedBytes: null, totalBytes: null, fraction, source: "used_fraction" };
}

/**
 * Dropped-event count of a `telemetry.dropped` event: `dropped_count`
 * (Observatory fixture) or `dropped_events` (Sonder-Inference, Sonder
 * Runtime). Both are cumulative per producer instance; see
 * totalDroppedEvents for the aggregate.
 */
export function droppedCount(event: ObservatoryEvent): number | null {
    const n = finite(event.attributes.dropped_count) ?? finite(event.attributes.dropped_events);
    return n !== null && n > 0 ? n : null;
}

/**
 * Backend-reported completion token count on a request outcome event.
 * Sonder-Inference sets `token_counts_from_backend: true` when
 * `completion_tokens` comes from the backend (for example Ollama `eval_count`)
 * rather than from counting streamed chunks.
 */
export function backendTokenCount(event: ObservatoryEvent): number | null {
    if (event.attributes.token_counts_from_backend !== true) {
        return null;
    }
    const n = event.attributes.completion_tokens;
    return typeof n === "number" && Number.isInteger(n) && n >= 0 ? n : null;
}

/**
 * Tokens carried by an `inference.token.generated` event, or null when the
 * event is output that carries no token count.
 *
 * `attributes.unit` decides (Sonder-Inference 912503a+): `"token"` is exactly
 * `count` tokens (default 1); any other unit, notably `"chunk"` (a
 * backend-streamed piece of visible text whose token count is unknown, with
 * hidden thinking tokens producing no chunk at all), is never a token count.
 * An event with no `unit` is read as one token, or an integer `count`
 * (the synthetic fixture and pre-912503a producers).
 *
 * `sampling.sampled` is deliberately not consulted: every current producer
 * (Inference, Runtime, the synthetic fixture) sets `sampled: true` on every
 * event, per-token or not, so it does not distinguish chunks from tokens.
 */
export function outputTokenCount(event: ObservatoryEvent): number | null {
    const unit = event.attributes.unit;
    if (unit !== undefined && unit !== null && unit !== "token") {
        return null;
    }
    const n = event.attributes.count;
    return typeof n === "number" && Number.isInteger(n) && n > 0 ? n : 1;
}

/**
 * Backend decode (eval) time in ms on `inference.decode.completed`
 * (`backend_eval_ms`, Sonder-Inference from Ollama `eval_duration`). It covers
 * every generated token, including hidden thinking tokens that never appear
 * as chunks. Null when not reported.
 */
export function backendEvalMs(event: ObservatoryEvent): number | null {
    if (event.event_type !== "inference.decode.completed") {
        return null;
    }
    const n = finite(event.attributes.backend_eval_ms);
    return n !== null && n > 0 ? n : null;
}

/**
 * True for a `model.load.completed` that reports a backend load inside a
 * request (for example Sonder-Inference's Ollama timing helper, which emits it
 * with the request's context and `load_duration_ns`). Such reports are timing
 * facts, not model residency transitions.
 */
export function isRequestScopedLoadReport(event: ObservatoryEvent): boolean {
    return event.event_type === "model.load.completed" && typeof event.request_id === "string" && event.request_id !== "";
}

/**
 * Producer-reported dropped events across a session: for each producer
 * instance, the latest cumulative `dropped_events` / `dropped_count` of its
 * `telemetry.dropped` events (in the order given, normally replay order),
 * summed over instances. A report without a count adds nothing. Events
 * without an instance fall back to session + producer name + node.
 */
export function totalDroppedEvents(events: Iterable<ObservatoryEvent>): number {
    const latest = new Map<string, number>();
    for (const e of events) {
        noteDroppedReport(latest, e);
    }
    return sumDroppedReports(latest);
}

/**
 * One step of totalDroppedEvents: records the cumulative count of a
 * `telemetry.dropped` report in `latest`, keyed per producer instance.
 */
export function noteDroppedReport(latest: Map<string, number>, e: ObservatoryEvent): void {
    if (e.event_type !== "telemetry.dropped") {
        return;
    }
    const n = droppedCount(e);
    if (n === null) {
        return;
    }
    latest.set(producerStreamKey(e), n);
}

/** The total of the latest reports noted by noteDroppedReport. */
export function sumDroppedReports(latest: ReadonlyMap<string, number>): number {
    let total = 0;
    for (const n of latest.values()) {
        total += n;
    }
    return total;
}

function count(value: unknown): number | null {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? (value === 0 ? 0 : value) : null;
}

/** Closed allowlist of speculative-decoding methods reported by Sonder-Inference / Runtime. */
export type EffectiveSpecMethod = "cplm-tree2" | "ngram" | "draft" | "mtp" | "none";

const EFFECTIVE_SPEC_METHODS: ReadonlySet<string> = new Set<EffectiveSpecMethod>([
    "cplm-tree2",
    "ngram",
    "draft",
    "mtp",
    "none",
]);

/** Validates `effective_spec_method` against the closed allowlist; rejects free-text strings. */
export function readEffectiveSpecMethod(value: unknown): EffectiveSpecMethod | null {
    if (typeof value !== "string") {
        return null;
    }
    const normalized = value.trim().toLowerCase();
    return EFFECTIVE_SPEC_METHODS.has(normalized) ? (normalized as EffectiveSpecMethod) : null;
}

function ownAttr(attrs: Record<string, unknown>, key: string): unknown {
    return Object.hasOwn(attrs, key) ? attrs[key] : undefined;
}

/** Which attribute convention a prompt-cache report was read from. */
export type PromptCacheSource = "prompt_eval_cached_count" | "backend_cached_tokens" | "cache_n";

/** Prompt tokens a backend served from its prompt cache versus evaluated, for one request. */
export interface PromptCacheReport {
    /** All prompt tokens of the request (cached + evaluated). */
    promptTokens: number;
    cachedTokens: number;
    evaluatedTokens: number;
    source: PromptCacheSource;
}

/**
 * Backend prompt-cache reuse on an event, from (in order):
 * - `prompt_eval_count` + `prompt_eval_cached_count` (Sonder-Inference Ollama
 *   timing: `backend.timing.prefill` and the timing attributes; the cached
 *   count is the part of the prompt Ollama 0.33.3+ served from its cache).
 *   A present cached count, 0 included, is a report: Ollama 0.33.3+ always
 *   reports it, so 0 is a measured miss (nothing served from the cache). An
 *   event without the field reports nothing (unknown, not a miss);
 * - `prompt_tokens` + `backend_cached_tokens` (Sonder-Inference llamaserver
 *   backend on `request.completed` and `inference.prefill.completed`, where
 *   `prompt_tokens` already includes the cached tokens);
 * - `prompt_n` + `cache_n` (raw llama-server timings; `prompt_n` excludes the
 *   cache).
 * A report whose cached count exceeds the prompt it belongs to is not a
 * consistent reading and is ignored. Null when absent. Distinct from the
 * scheduler's logical `reused_prompt_tokens`, which is not read here.
 */
export function promptCacheReport(event: ObservatoryEvent): PromptCacheReport | null {
    const a = event.attributes;
    const evalCached = count(a.prompt_eval_cached_count);
    if (evalCached !== null) {
        const total = count(a.prompt_eval_count);
        if (total !== null && evalCached <= total) {
            return { promptTokens: total, cachedTokens: evalCached, evaluatedTokens: total - evalCached, source: "prompt_eval_cached_count" };
        }
    }
    const backendCached = count(a.backend_cached_tokens);
    if (backendCached !== null) {
        const total = count(a.prompt_tokens);
        if (total !== null && backendCached <= total) {
            return { promptTokens: total, cachedTokens: backendCached, evaluatedTokens: total - backendCached, source: "backend_cached_tokens" };
        }
    }
    const cacheN = count(a.cache_n);
    if (cacheN !== null) {
        const evaluated = count(a.prompt_n);
        if (evaluated !== null) {
            return { promptTokens: evaluated + cacheN, cachedTokens: cacheN, evaluatedTokens: evaluated, source: "cache_n" };
        }
    }
    return null;
}

/** Which attribute convention a speculative-decoding report was read from. */
export type SpeculationSource = "proposed_draft_tokens" | "backend_draft_tokens" | "draft_n";

/** Speculative-decoding draft tokens proposed and accepted for one request. */
export interface SpeculationReport {
    draftTokens: number;
    acceptedTokens: number;
    source: SpeculationSource;
    /** Present only when `effective_spec_method` matches the closed allowlist. */
    effectiveSpecMethod?: EffectiveSpecMethod;
}

/**
 * Speculative-decoding draft counts on an event: native Sonder-Inference /
 * Runtime `proposed_draft_tokens` + `accepted_draft_tokens`, legacy
 * llamaserver `backend_draft_tokens` + `backend_draft_accepted_tokens`, or raw
 * llama-server timings `draft_n` + `draft_n_accepted`. Both counts must be
 * finite non-negative safe integers and accepted <= proposed. Null when absent
 * (most backends do not speculate). `backend_draft_acceptance_ratio` is not
 * read: it is the same ratio, recomputed from the counts.
 */
export function speculationReport(event: ObservatoryEvent): SpeculationReport | null {
    const a = event.attributes;
    if (typeof a !== "object" || a === null || Array.isArray(a)) {
        return null;
    }
    const effectiveSpecMethod = readEffectiveSpecMethod(ownAttr(a, "effective_spec_method"));
    const methodField = effectiveSpecMethod !== null ? { effectiveSpecMethod } : {};
    const proposed = count(ownAttr(a, "proposed_draft_tokens"));
    const proposedAccepted = count(ownAttr(a, "accepted_draft_tokens"));
    if (proposed !== null && proposedAccepted !== null && proposedAccepted <= proposed) {
        return { draftTokens: proposed, acceptedTokens: proposedAccepted, source: "proposed_draft_tokens", ...methodField };
    }
    const draft = count(ownAttr(a, "backend_draft_tokens"));
    const accepted = count(ownAttr(a, "backend_draft_accepted_tokens"));
    if (draft !== null && accepted !== null && accepted <= draft) {
        return { draftTokens: draft, acceptedTokens: accepted, source: "backend_draft_tokens", ...methodField };
    }
    const draftN = count(ownAttr(a, "draft_n"));
    const acceptedN = count(ownAttr(a, "draft_n_accepted"));
    if (draftN !== null && acceptedN !== null && acceptedN <= draftN) {
        return { draftTokens: draftN, acceptedTokens: acceptedN, source: "draft_n", ...methodField };
    }
    return null;
}

/** One sampler setting of a `sampling` attribute object, for display. */
export interface SamplerSetting {
    key: string;
    /** Display text: the value, "model default" when the producer applied none, or "unset …". */
    text: string;
    modelDefault: boolean;
}

/**
 * The sampler fields Sonder-Inference records as null under `explicit_only`
 * when the caller did not set them (`SamplingConfig::Field`, written through
 * `sampling_json()`'s `field()` wrapper). Only for these does null mean the
 * model's own default.
 */
const EXPLICIT_ONLY_FIELDS: ReadonlySet<string> = new Set([
    "temperature",
    "top_p",
    "top_k",
    "min_p",
    "repeat_penalty",
    "repeat_last_n",
    "presence_penalty",
    "frequency_penalty",
]);

/**
 * The sampler settings of an event's `attributes.sampling` object
 * (Sonder-Inference `session.created` / `request.started`), in producer
 * order, or null when the event has none. A null explicit-only field
 * (EXPLICIT_ONLY_FIELDS) means "model default": the caller did not set it and
 * a model-default backend such as Ollama applied the model's own value.
 * `num_ctx: 0` is also the model default. A null `seed` is not a model
 * default: unset lets the backend choose (the native sampler draws an entropy
 * seed), so it reads "unset (backend chooses)". Any other null is shown as
 * "unset". `explicit_only` itself is not a sampler setting and is reported by
 * the caller. Nested objects are skipped.
 */
export function samplerSettings(event: ObservatoryEvent): SamplerSetting[] | null {
    const s = event.attributes.sampling;
    if (typeof s !== "object" || s === null || Array.isArray(s)) {
        return null;
    }
    const rows: SamplerSetting[] = [];
    for (const [key, value] of Object.entries(s as Record<string, unknown>)) {
        if (key === "explicit_only") {
            continue;
        }
        if ((value === null && EXPLICIT_ONLY_FIELDS.has(key)) || (key === "num_ctx" && value === 0)) {
            rows.push({ key, text: "model default", modelDefault: true });
        } else if (value === null) {
            rows.push({ key, text: key === "seed" ? "unset (backend chooses)" : "unset", modelDefault: false });
        } else if (typeof value !== "object") {
            rows.push({ key, text: String(value), modelDefault: false });
        }
    }
    return rows;
}

/** Validated preemption cost-model diagnostics emitted on `scheduler.preempted`. */
export interface PreemptionCostModel {
    recomputeCostUs: number | null;
    spillRestoreCostUs: number | null;
    estimatedSpillBytes: number | null;
    /** `-1` before first calibration update, or finite microseconds `>= 0`. */
    costModelAgeUs: number | null;
    costModelUpdates: number | null;
    costModelRejectedUpdates: number | null;
}

function ageUs(value: unknown): number | null {
    if (typeof value !== "number" || !Number.isFinite(value)) {
        return null;
    }
    if (value === -1) {
        return -1;
    }
    return value >= 0 ? (value === 0 ? 0 : value) : null;
}

function nonNegFiniteZero(value: unknown): number | null {
    const n = nonNegativeFinite(value);
    return n === null ? null : n === 0 ? 0 : n;
}

/**
 * Reads optional preemption cost-model fields emitted by Sonder-Inference
 * (`af5724ef`) on `scheduler.preempted` events. Returns `null` when absent or
 * on other event types.
 */
export function readPreemptionCost(
    event: Pick<ObservatoryEvent, "event_type" | "attributes">,
): PreemptionCostModel | null {
    if (event.event_type !== "scheduler.preempted") {
        return null;
    }
    const a = event.attributes;
    if (typeof a !== "object" || a === null || Array.isArray(a)) {
        return null;
    }
    const recomputeCostUs = nonNegFiniteZero(ownAttr(a, "recompute_cost_us"));
    const spillRestoreCostUs = nonNegFiniteZero(ownAttr(a, "spill_restore_cost_us"));
    const estimatedSpillBytes = count(ownAttr(a, "estimated_spill_bytes"));
    const costModelAgeUs = ageUs(ownAttr(a, "cost_model_age_us"));
    const costModelUpdates = count(ownAttr(a, "cost_model_updates"));
    const costModelRejectedUpdates = count(ownAttr(a, "cost_model_rejected_updates"));
    if (
        recomputeCostUs === null &&
        spillRestoreCostUs === null &&
        estimatedSpillBytes === null &&
        costModelAgeUs === null &&
        costModelUpdates === null &&
        costModelRejectedUpdates === null
    ) {
        return null;
    }
    return {
        recomputeCostUs,
        spillRestoreCostUs,
        estimatedSpillBytes,
        costModelAgeUs,
        costModelUpdates,
        costModelRejectedUpdates,
    };
}
