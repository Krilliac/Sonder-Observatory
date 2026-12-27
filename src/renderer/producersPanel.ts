/**
 * Producers list (#producers): one card per live connection, with the stable
 * DOM hooks of contract section 8.6:
 *
 *   [data-testid=producer-card][data-producer=<producer.name>]
 *     [data-testid=producer-node]     producer.node_id (when known)
 *     [data-testid=producer-state]    connecting | live | reconnecting | failed | disconnected
 *     [data-testid=producer-counters] received / appended / dropped / rejected / buffered / reconnects (+ live rate)
 *
 * Everything is visible text (nothing hover-only). Cards are keyed by
 * connection id, built once and patched in place, so buttons stay the same
 * elements (focus and a slow mouse click survive) while counters change.
 */
import type {
    HealthFusedQ8LmHeadDiagnostics,
    HealthPrefixCoalescerDiagnostics,
    HealthTreeDraftVerifyDiagnostics,
    KvHintInspectReceipt,
    W2RepackPlanReceipt,
} from "../ingest/live/diagnosticsSchemas";
import {
    cloneBatchPlannerDiagnostics,
    cloneToolCallingPosture,
    positiveCtxInt,
    type HealthBatchPlannerDiagnostics,
    type HealthGpuDevice,
    type HealthModelToolCallingPosture,
    type HealthNpuWarmup,
    type IgpuSchedulePlan,
} from "../ingest/live/health";
import { describeStatus, producerState, type ProducerState, type StatusTone, type StatusView } from "../ingest/live/status";
import type { ProducerConnection } from "../ingest/live/manager";
import { connectionAdvice } from "./connectionPanel";
import { h } from "./dom";
import { fmtBytes } from "./format";
import { redactUrlSecrets } from "./params";
import "./routeBadges.css";

export const RATE_WINDOW_MS = 5_000;
const MIN_RATE_SPAN_MS = 1_000;
const SAMPLE_BUCKET_MS = 250;
const RATE_REFRESH_MS = 1_000;
const MAX_INLINE_GPUS = 4;
const MAX_INLINE_CAPS = 4;

export interface EventRateSnapshot {
    /** Recent valid events per second over the rolling window. */
    eventsPerSec: number;
    /** Milliseconds since the last observed event on this connection, or null if none yet. */
    lastEventAgeMs: number | null;
    /** True when at least one event arrived inside the rolling window. */
    active: boolean;
}

export interface ProducerGpuChip {
    id: string;
    name: string;
    gpuClass: "discrete" | "integrated-uma" | "unknown";
    backendHint: string | null;
    effectiveVramMib: number | null;
    effectiveFreeVramMib: number | null;
    dedicatedTotalMib: number | null;
    sharedTotalMib: number | null;
}

export interface ProducerNodeSummary {
    source: "node" | "health";
    platform: string | null;
    gpuCount: number;
    discreteCount: number;
    umaCount: number;
    hybridPoolAvailable: boolean;
    combinedVramMib: number | null;
    combinedFreeVramMib: number | null;
    recommendedDevices: string[];
    llamaArgDevice: string | null;
    gpus: ProducerGpuChip[];
    modelCount: number;
    modelNames: string[];
    availableBackends: number;
    totalBackends: number;
    activeCapabilities: string[];
    topologyLabel: string;
    residencyLabel: string | null;
}

export interface ProducerNpuWarmupView {
    attempted: boolean;
    state: HealthNpuWarmup["state"];
    errorCategory: HealthNpuWarmup["errorCategory"];
    targetCount: number | null;
    targets: readonly string[];
    label: string;
    tone: StatusTone;
    detail: string;
}

export interface ProducerCardModel {
    id: string;
    /** producer.name once known (discovery or first event), else "". */
    producer: string;
    /** producer.node_id once known (discovery, node snapshot, or first event), else null. */
    nodeId: string | null;
    title: string;
    role: string;
    version: string;
    instance: string;
    transport: string;
    url: string;
    state: ProducerState;
    /** Structured status badge/tooltip diagnostics from `describeStatus()`. */
    statusView?: StatusView;
    /** Optional NPU startup warmup pill view from `/v1/sonder/health` or `/v1/sonder/node`. */
    npuWarmup?: ProducerNpuWarmupView;
    /** Total valid events decoded from this producer (for rolling live rate). */
    received: number;
    counters: [string, string][];
    lastError: string | null;
    advice: string | null;
    synthetic: boolean;
    /** Optional hardware/hybrid-GPU topology and residency summary from `/v1/sonder/node` or `/v1/sonder/health`. */
    nodeHardware: ProducerNodeSummary | null;
    /** Optional compact backend diagnostics summary (`fused Q4`, `SWA rollback`, `planner`, `CPLM vocab`, `preemptions`). */
    backendDiagnostics?: [string, string][];
    /** Optional per-row `fused_q8_lm_head` payloads aligned 1:1 with `backendDiagnostics` (prevents cross-backend pill mixing). */
    backendDiagnosticFusedQ8?: (HealthFusedQ8LmHeadDiagnostics | null)[];
    /** Optional per-row `tree_draft_verify` payloads aligned 1:1 with `backendDiagnostics` (prevents cross-backend pill mixing). */
    backendDiagnosticTreeDraft?: (HealthTreeDraftVerifyDiagnostics | null)[];
    /** Optional per-row `prefix_coalescer` payloads aligned 1:1 with `backendDiagnostics` (prevents cross-backend pill mixing). */
    backendDiagnosticPrefixCoalescer?: (HealthPrefixCoalescerDiagnostics | null)[];
    /** Optional per-row `batch_planner` payloads aligned 1:1 with `backendDiagnostics` (for cost-model & spec-transition pills/tooltips). */
    backendDiagnosticBatchPlanner?: (HealthBatchPlannerDiagnostics | null)[];
    /** Optional displayed model tool-calling posture entries for 5-key flag pills & tooltips. */
    modelToolPostures?: { id: string; posture: HealthModelToolCallingPosture }[];
    /** Optional structured KV-hint (`DFT`/`MTP`) inspect receipt for rich operator badges. */
    kvHintInspect?: KvHintInspectReceipt | null;
    /** Optional structured W2 tier-plan receipt for execution-tier and isolation badges. */
    w2TierPlan?: W2RepackPlanReceipt | null;
    /** Optional structured `fused_q8_lm_head` diagnostics (including Wave-15S per-path pills). */
    fusedQ8LmHead?: HealthFusedQ8LmHeadDiagnostics | null;
    /** Optional structured `tree_draft_verify` diagnostics (Wave-15S relaxed atomics). */
    treeDraftVerify?: HealthTreeDraftVerifyDiagnostics | null;
    /** Optional structured `prefix_coalescer` diagnostics (Wave-15T role breakdown). */
    prefixCoalescer?: HealthPrefixCoalescerDiagnostics | null;
    /** Optional wall-clock receipt timestamp (ms) of the latest health document. */
    healthReceivedAtMs?: number | null;
    /** Card actions, by state. */
    actions: ("disconnect" | "reconnect" | "edit" | "remove")[];
    /**
     * Content version of this connection's card, assigned by LiveController: it moves only when the
     * model's content changes, so the panel can skip an unchanged card by comparing two numbers.
     * Absent on models built directly (tests): the panel then compares content.
     */
    cardVersion?: number;
}

function sameValue(a: unknown, b: unknown, skip?: string): boolean {
    if (a === b) {
        return true;
    }
    if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
        return false;
    }
    if (Array.isArray(a) || Array.isArray(b)) {
        return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => sameValue(v, b[i]));
    }
    const oa = a as Record<string, unknown>;
    const ob = b as Record<string, unknown>;
    const ka = Object.keys(oa).filter((k) => k !== skip);
    const kb = Object.keys(ob).filter((k) => k !== skip);
    return ka.length === kb.length && ka.every((k) => Object.hasOwn(ob, k) && sameValue(oa[k], ob[k]));
}

/** Content equality of two card models (their `cardVersion` aside). */
export function sameCardModel(a: ProducerCardModel, b: ProducerCardModel): boolean {
    return sameValue(a, b, "cardVersion");
}

/** "rt-0123456789abcdef" -> "rt-012345678…" */
export function shortInstance(instance: string | null | undefined, max = 12): string {
    if (!instance) {
        return "—";
    }
    return instance.length > max ? `${instance.slice(0, max)}…` : instance;
}

export function formatRelativeAge(ageMs: number): string {
    if (!Number.isFinite(ageMs) || ageMs <= 0) {
        return "just now";
    }
    const sec = Math.floor(ageMs / 1000);
    if (sec < 2) {
        return "just now";
    }
    if (sec < 60) {
        return `${sec}s ago`;
    }
    const min = Math.floor(sec / 60);
    if (min < 60) {
        return `${min}m ago`;
    }
    const hr = Math.floor(min / 60);
    return `${hr}h ago`;
}

export function formatRateNumber(eventsPerSec: number): string {
    if (!Number.isFinite(eventsPerSec) || eventsPerSec <= 0) {
        return "0.0";
    }
    if (eventsPerSec >= 100) {
        return String(Math.round(eventsPerSec));
    }
    return eventsPerSec.toFixed(1);
}

export function formatEventRate(snapshot: EventRateSnapshot): string {
    const rate = `${formatRateNumber(snapshot.eventsPerSec)} events/s`;
    if (snapshot.active) {
        return rate;
    }
    if (snapshot.lastEventAgeMs !== null) {
        return `${rate} · ${formatRelativeAge(snapshot.lastEventAgeMs)}`;
    }
    return rate;
}

interface RateSample {
    t: number;
    delta: number;
}

interface ProducerRateState {
    firstLiveAt: number | null;
    lastReceived: number;
    lastEventAt: number | null;
    samples: RateSample[];
}

/**
 * Tracks a bounded sliding-window event rate and last-event age per connection
 * id. Pure with respect to `now` so unit tests can drive it deterministically.
 */
export class ProducerRateTracker {
    private readonly entries = new Map<string, ProducerRateState>();

    constructor(private readonly windowMs = RATE_WINDOW_MS) {}

    observe(id: string, received: number, state: ProducerState, now: number): EventRateSnapshot | null {
        const safeReceived = Math.max(0, Math.floor(received));
        let entry = this.entries.get(id);
        if (state !== "live") {
            if (!entry) {
                this.entries.set(id, {
                    firstLiveAt: null,
                    lastReceived: safeReceived,
                    lastEventAt: safeReceived > 0 ? now : null,
                    samples: [],
                });
            } else {
                if (safeReceived > entry.lastReceived) {
                    entry.lastEventAt = now;
                }
                entry.firstLiveAt = null;
                entry.lastReceived = safeReceived;
                entry.samples = [];
            }
            return null;
        }
        if (!entry) {
            entry = {
                firstLiveAt: now,
                lastReceived: safeReceived,
                lastEventAt: safeReceived > 0 ? now : null,
                samples: [],
            };
            this.entries.set(id, entry);
            return this.snapshot(id, now);
        }
        if (entry.firstLiveAt === null) {
            entry.firstLiveAt = now;
        }
        if (safeReceived > entry.lastReceived) {
            const delta = safeReceived - entry.lastReceived;
            entry.lastReceived = safeReceived;
            entry.lastEventAt = now;
            const last = entry.samples[entry.samples.length - 1];
            if (last && now >= last.t && now - last.t < SAMPLE_BUCKET_MS) {
                last.delta += delta;
                last.t = now;
            } else {
                entry.samples.push({ t: now, delta });
            }
        } else if (safeReceived < entry.lastReceived) {
            entry.firstLiveAt = now;
            entry.lastReceived = safeReceived;
            entry.lastEventAt = safeReceived > 0 ? now : null;
            entry.samples = [];
        }
        return this.snapshot(id, now);
    }

    snapshot(id: string, now: number): EventRateSnapshot | null {
        const entry = this.entries.get(id);
        if (!entry || entry.firstLiveAt === null) {
            return null;
        }
        const cutoff = now - this.windowMs;
        let firstKept = 0;
        while (firstKept < entry.samples.length && entry.samples[firstKept]!.t <= cutoff) {
            firstKept += 1;
        }
        if (firstKept > 0) {
            entry.samples.splice(0, firstKept);
        }
        let total = 0;
        for (const sample of entry.samples) {
            total += sample.delta;
        }
        const lastEventAgeMs = entry.lastEventAt !== null ? Math.max(0, now - entry.lastEventAt) : null;
        if (total === 0) {
            return { eventsPerSec: 0, lastEventAgeMs, active: false };
        }
        const spanMs = Math.min(this.windowMs, Math.max(MIN_RATE_SPAN_MS, now - entry.firstLiveAt));
        return {
            eventsPerSec: total / (spanMs / 1000),
            lastEventAgeMs,
            active: true,
        };
    }

    delete(id: string): void {
        this.entries.delete(id);
    }

    clear(): void {
        this.entries.clear();
    }
}

function hostOf(url: string): string {
    try {
        return new URL(url).host;
    } catch {
        return url;
    }
}

function normalizeNodeId(nodeId: string | null | undefined): string | null {
    const trimmed = nodeId?.trim() ?? "";
    return trimmed !== "" ? trimmed : null;
}

function validMib(value: number | null | undefined): number | null {
    return typeof value === "number" &&
        Number.isFinite(value) &&
        value >= 0 &&
        Number.isSafeInteger(value * 1024 * 1024)
        ? value
        : null;
}

function formatMib(mib: number): string {
    return fmtBytes(mib * 1024 * 1024);
}

function gpuChipOf(g: HealthGpuDevice): ProducerGpuChip {
    const gpuClass: ProducerGpuChip["gpuClass"] =
        g.isIntegratedUma === true ? "integrated-uma" : g.isIntegratedUma === false ? "discrete" : "unknown";
    return {
        id: g.id,
        name: g.name,
        gpuClass,
        backendHint: g.backendHint,
        effectiveVramMib: validMib(g.effectiveVramMib),
        effectiveFreeVramMib: validMib(g.effectiveFreeVramMib),
        dedicatedTotalMib: validMib(g.dedicatedTotalMib),
        sharedTotalMib: validMib(g.sharedTotalMib),
    };
}

/** Builds a compact hardware, hybrid-GPU pool, and residency summary from `/v1/sonder/node` (or GPU-enriched health). */
export function producerNodeSummary(c: ProducerConnection): ProducerNodeSummary | null {
    const node = c.node ?? null;
    const health = c.health;
    const hasHealthHardware =
        health !== null &&
        ((health.gpus !== undefined && health.gpus.length > 0) ||
            health.gpuPool != null ||
            health.combinedGpuVramMib != null);
    if (!node && !hasHealthHardware) {
        return null;
    }

    const source: "node" | "health" = node ? "node" : "health";
    const gpus = (node ? node.gpus : (health?.gpus ?? [])).map(gpuChipOf);
    const pool = node?.gpuPool ?? health?.gpuPool ?? null;
    const discreteCount = pool?.discreteGpuCount ?? gpus.filter((g) => g.gpuClass === "discrete").length;
    const umaCount = pool?.integratedUmaGpuCount ?? gpus.filter((g) => g.gpuClass === "integrated-uma").length;
    const gpuCount = gpus.length > 0 ? gpus.length : discreteCount + umaCount;
    const combinedVramMib = validMib(node?.combinedGpuVramMib ?? health?.combinedGpuVramMib ?? pool?.combinedGpuVramMib);
    const combinedFreeVramMib = validMib(pool?.combinedFreeGpuVramMib);
    const hybridPoolAvailable = pool?.hybridVulkanPoolAvailable === true;
    const recommendedDevices = pool ? [...pool.recommendedDevices] : [];
    const llamaArgDevice = pool?.llamaArgDevice ?? null;

    const backends = node && node.backends.length > 0 ? node.backends : (health?.backends ?? []);
    const models = node && node.models.length > 0 ? node.models : (health?.models ?? []);
    const availableBackends = backends.filter((b) => b.available !== false).length;
    const totalBackends = backends.length;
    const modelCount = models.length;
    const modelNames = models.map((m) => m.id);
    const platform = node?.platform ?? null;

    const activeCapabilities = node
        ? Object.entries(node.capabilities)
              .filter(([, enabled]) => enabled === true)
              .map(([key]) => key)
              .sort((a, b) => a.localeCompare(b))
        : [];

    const mixParts: string[] = [];
    if (discreteCount > 0) {
        mixParts.push(`${discreteCount} discrete`);
    }
    if (umaCount > 0) {
        mixParts.push(`${umaCount} UMA`);
    }
    const topoParts: string[] = [];
    if (gpuCount === 0) {
        topoParts.push("CPU-only (0 GPUs)");
    } else {
        topoParts.push(`${gpuCount} GPU${gpuCount === 1 ? "" : "s"}${mixParts.length > 0 ? ` (${mixParts.join(" + ")})` : ""}`);
    }
    if (combinedVramMib !== null) {
        topoParts.push(`${formatMib(combinedVramMib)} VRAM`);
    }

    const resParts: string[] = [];
    if (modelCount > 0 || source === "node") {
        resParts.push(`${modelCount} ${modelCount === 1 ? "model" : "models"}`);
    }
    if (totalBackends > 0) {
        resParts.push(`${availableBackends}/${totalBackends} backend${totalBackends === 1 ? "" : "s"}`);
    }
    const deviceSpec = llamaArgDevice ?? (recommendedDevices.length > 0 ? recommendedDevices.join(",") : null);
    if (deviceSpec) {
        resParts.push(deviceSpec);
    }
    if (platform) {
        resParts.push(platform);
    }

    return {
        source,
        platform,
        gpuCount,
        discreteCount,
        umaCount,
        hybridPoolAvailable,
        combinedVramMib,
        combinedFreeVramMib,
        recommendedDevices,
        llamaArgDevice,
        gpus,
        modelCount,
        modelNames,
        availableBackends,
        totalBackends,
        activeCapabilities,
        topologyLabel: topoParts.join(" · "),
        residencyLabel: resParts.length > 0 ? resParts.join(" · ") : null,
    };
}

export function producerKvHintInspect(c: ProducerConnection): KvHintInspectReceipt | null {
    const pr = c.node?.predictionRepromptStatus;
    const accel = c.node?.accelerationStatus;
    return c.health?.kvHintInspect ?? c.node?.kvHintInspect ?? pr?.kvHintInspect ?? accel?.sonderInference.kvHintInspect ?? null;
}

export function producerW2TierPlan(c: ProducerConnection): W2RepackPlanReceipt | null {
    const pr = c.node?.predictionRepromptStatus;
    const accel = c.node?.accelerationStatus;
    return c.health?.w2TierPlan ?? c.node?.w2TierPlan ?? pr?.w2TierPlan ?? accel?.sonderInference.w2TierPlan ?? null;
}

export function producerFusedQ8LmHead(c: ProducerConnection): HealthFusedQ8LmHeadDiagnostics | null {
    const top = c.health?.fusedQ8LmHead ?? c.node?.fusedQ8LmHead ?? null;
    if (top && top.topkGumbelCalls !== undefined) {
        return top;
    }
    const backends = c.health?.backends ?? c.node?.backends ?? [];
    for (const b of backends) {
        const fq = b.runtime?.diagnostics?.fusedQ8LmHead;
        if (fq && fq.topkGumbelCalls !== undefined) {
            return fq;
        }
    }
    if (top) {
        return top;
    }
    for (const b of backends) {
        const fq = b.runtime?.diagnostics?.fusedQ8LmHead;
        if (fq) {
            return fq;
        }
    }
    return null;
}

export function producerTreeDraftVerify(c: ProducerConnection): HealthTreeDraftVerifyDiagnostics | null {
    const top = c.health?.treeDraftVerify ?? c.node?.treeDraftVerify ?? null;
    if (top) {
        return top;
    }
    const backends = c.health?.backends ?? c.node?.backends ?? [];
    for (const b of backends) {
        const tdv = b.runtime?.diagnostics?.treeDraftVerify;
        if (tdv) {
            return tdv;
        }
    }
    return null;
}

export function producerPrefixCoalescer(c: ProducerConnection): HealthPrefixCoalescerDiagnostics | null {
    const top = c.health?.prefixCoalescer ?? c.node?.prefixCoalescer ?? null;
    if (top && top.hasRoleBreakdown) {
        return top;
    }
    const backends = c.health?.backends ?? c.node?.backends ?? [];
    for (const b of backends) {
        const pc = b.runtime?.diagnostics?.prefixCoalescer;
        if (pc && pc.hasRoleBreakdown) {
            return pc;
        }
    }
    if (top) {
        return top;
    }
    for (const b of backends) {
        const pc = b.runtime?.diagnostics?.prefixCoalescer;
        if (pc) {
            return pc;
        }
    }
    return null;
}

function formatFusedQ8LmHeadSummary(fusedQ8: HealthFusedQ8LmHeadDiagnostics): string {
    const parts: string[] = [];
    if (fusedQ8.enabled !== null) {
        parts.push(fusedQ8.enabled ? "enabled" : "disabled");
    }
    if (fusedQ8.calls !== null) {
        parts.push(`${fusedQ8.calls} calls`);
    }
    if (fusedQ8.hits !== null) {
        parts.push(`${fusedQ8.hits} hits`);
    }
    if (fusedQ8.fallbacks !== null) {
        parts.push(`${fusedQ8.fallbacks} fallback${fusedQ8.fallbacks === 1 ? "" : "s"}`);
    }
    return parts.join(" · ");
}

function formatTreeDraftVerifySummary(tdv: HealthTreeDraftVerifyDiagnostics): string {
    return `${tdv.calls} calls · ${tdv.acceptedDraws} accepted · ${tdv.resampledDraws} resampled · ${tdv.totalAttempts} attempts · ${tdv.invalidFallbacks} fallbacks`;
}

function formatPrefixCoalescerSummary(pc: HealthPrefixCoalescerDiagnostics): string {
    const base = `${pc.coalescedGroups} groups · ${pc.coalescedFollowers} followers · ${pc.coalescedTokensSaved} tok saved · ${pc.coalescerActiveGroups} active`;
    if (pc.hasRoleBreakdown && pc.activeSlots !== null && pc.producerSlots !== null && pc.heldFollowerSlots !== null) {
        return `${base} · slots ${pc.activeSlots} (prod ${pc.producerSlots} / held ${pc.heldFollowerSlots})`;
    }
    if (pc.activeSlots !== null) {
        return `${base} · slots ${pc.activeSlots}`;
    }
    return base;
}

interface ModelToolPostureDisplay {
    id: string;
    posture: HealthModelToolCallingPosture;
}

interface CollectedBackendDiagnostics {
    rows: [string, string][];
    fusedQ8ByRow: (HealthFusedQ8LmHeadDiagnostics | null)[];
    treeDraftByRow: (HealthTreeDraftVerifyDiagnostics | null)[];
    prefixCoalescerByRow: (HealthPrefixCoalescerDiagnostics | null)[];
    batchPlannerByRow: (HealthBatchPlannerDiagnostics | null)[];
    modelToolPostures: ModelToolPostureDisplay[];
    hasFusedQ8Row: boolean;
    hasTreeDraftRow: boolean;
    hasPrefixCoalescerRow: boolean;
    hasBatchPlannerStructuredRow: boolean;
}

function fmtMsPerTok(n: number): string | null {
    if (!Number.isFinite(n) || n < 0 || n >= 1e305) {
        return null;
    }
    const rounded = Math.round(n * 100) / 100;
    return Number.isFinite(rounded) ? String(rounded) : null;
}

function fmtFixedMs(n: number): string | null {
    if (!Number.isFinite(n) || n < 0 || n >= 1e305) {
        return null;
    }
    return n.toFixed(2);
}

function fmtCostUs(us: number | null | undefined): string | null {
    return typeof us === "number" && Number.isFinite(us) && us >= 0 && us < 1e305 ? `${Math.round(us)}µs` : null;
}

interface SpecTransitionStatusView {
    isPermDisabled: boolean;
    isSuspended: boolean;
    badgeTone: "error" | "warn" | "ok";
    badgeText: "permanently disabled" | "suspended" | "active";
    rowStatusText: string | null;
}

function specTransitionStatus(bp: HealthBatchPlannerDiagnostics): SpecTransitionStatusView {
    const hasPermDisabledField =
        bp.specPermanentlyDisabled != null || bp.specPermanentlyDisabledSlots != null;
    const isPermDisabled =
        bp.specPermanentlyDisabled === true ||
        (bp.specPermanentlyDisabledSlots != null && bp.specPermanentlyDisabledSlots > 0);
    const suspends = bp.specBatchSuspends != null ? bp.specBatchSuspends : 0;
    const reactivations = bp.specReactivationCount != null ? bp.specReactivationCount : 0;
    const isSuspended = !isPermDisabled && bp.specBatchSuspends != null && suspends > reactivations;
    const hasStateSignal =
        hasPermDisabledField || bp.specBatchSuspends != null || bp.specReactivationCount != null;
    if (isPermDisabled) {
        const slots = bp.specPermanentlyDisabledSlots;
        const rowStatusText =
            slots != null && slots > 0
                ? `permanently disabled (${slots} ${slots === 1 ? "slot" : "slots"})`
                : "permanently disabled";
        return {
            isPermDisabled: true,
            isSuspended: false,
            badgeTone: "error",
            badgeText: "permanently disabled",
            rowStatusText,
        };
    }
    if (isSuspended) {
        return {
            isPermDisabled: false,
            isSuspended: true,
            badgeTone: "warn",
            badgeText: "suspended",
            rowStatusText: "suspended",
        };
    }
    return {
        isPermDisabled: false,
        isSuspended: false,
        badgeTone: "ok",
        badgeText: "active",
        rowStatusText: hasStateSignal ? "active" : null,
    };
}

function collectBackendDiagnostics(c: ProducerConnection): CollectedBackendDiagnostics | undefined {
    const rows: [string, string][] = [];
    const fusedQ8ByRow: (HealthFusedQ8LmHeadDiagnostics | null)[] = [];
    const treeDraftByRow: (HealthTreeDraftVerifyDiagnostics | null)[] = [];
    const prefixCoalescerByRow: (HealthPrefixCoalescerDiagnostics | null)[] = [];
    const batchPlannerByRow: (HealthBatchPlannerDiagnostics | null)[] = [];
    const modelToolPostures: ModelToolPostureDisplay[] = [];
    let hasFusedQ8Row = false;
    let hasTreeDraftRow = false;
    let hasPrefixCoalescerRow = false;
    let hasBatchPlannerStructuredRow = false;
    const pushRow = (
        label: string,
        value: string,
        fusedQ8: HealthFusedQ8LmHeadDiagnostics | null = null,
        treeDraft: HealthTreeDraftVerifyDiagnostics | null = null,
        prefixCoalescer: HealthPrefixCoalescerDiagnostics | null = null,
        batchPlanner: HealthBatchPlannerDiagnostics | null = null,
    ): void => {
        rows.push([label, value]);
        fusedQ8ByRow.push(fusedQ8);
        treeDraftByRow.push(treeDraft);
        prefixCoalescerByRow.push(prefixCoalescer);
        batchPlannerByRow.push(batchPlanner);
        if (fusedQ8 !== null) {
            hasFusedQ8Row = true;
        }
        if (treeDraft !== null) {
            hasTreeDraftRow = true;
        }
        if (prefixCoalescer !== null) {
            hasPrefixCoalescerRow = true;
        }
        if (batchPlanner !== null) {
            hasBatchPlannerStructuredRow = true;
        }
    };
    const cursorDiag = c.lastCursorDiagnostic;
    if (cursorDiag !== undefined && cursorDiag !== null) {
        const hasCursor = cursorDiag !== "absent" || c.status.lastEventId !== null;
        pushRow(
            "cursor diag",
            `${cursorDiag} · cursor:${hasCursor ? "present" : "absent"} · resume:${c.status.resumeRequested ? "yes" : "no"}`,
        );
    }
    const appendPredictionRepromptRows = (pr: NonNullable<ProducerConnection["node"]>["predictionRepromptStatus"]): void => {
        if (!pr) {
            return;
        }
        const scopeLabel = pr.authorizedScopeOk ? "scope ok" : "scope masked";
        const hitLabel = pr.prediction.hitRate !== null ? `${(pr.prediction.hitRate * 100).toFixed(1)}% hit` : "hit —";
        const p4Label = pr.prediction.p4Armed
            ? pr.prediction.p4WilsonLcb !== null
                ? `P4 armed ${(pr.prediction.p4WilsonLcb * 100).toFixed(1)}%`
                : "P4 armed"
            : `P4 ${pr.prediction.status}${pr.prediction.p4WilsonLcb !== null ? ` ${(pr.prediction.p4WilsonLcb * 100).toFixed(1)}%` : ""}`;
        const kvLabel = `KV gen ${pr.kvPrefixHook.activeGeneration} (${pr.kvPrefixHook.revocationsHttp200}/${pr.kvPrefixHook.revocationsEmitted} HTTP 200)`;
        const rh = pr.repromptHooks;
        const hookLabel = `${rh.activeWatches}w/${rh.pendingWakeups}p/${rh.deliveredWakeups}d/${rh.recipeCount}r`;
        pushRow("prediction_reprompt", `${scopeLabel} · ${hitLabel} · ${p4Label} · ${kvLabel} · ${hookLabel}`);
        if (pr.w2Bundle) {
            const b = pr.w2Bundle;
            const fmt = b.format ?? "—";
            const tier = b.executionTier ?? "—";
            pushRow("w2_bundle", `${b.status} · ${fmt} · ${b.had32Groups} groups · ${b.wireBytes} B · ${tier}`);
        }
    };
    const appendKvHintAndW2TierRows = (): void => {
        const kv = producerKvHintInspect(c);
        if (kv) {
            const summary = kv.found
                ? `hit · ${kv.tokenCount} tok · ${kv.payloadBytes} B · DFT ${kv.dftStateBlobBytes} B · MTP ${kv.mtpPendingHLen} · reuse ${kv.reuseCount} · ${kv.softLeaseActive ? "lease active" : "no lease"} · pins ${kv.pinCount}/${kv.pinnedEntries}`
                : `miss · ${kv.pinnedEntries} pinned`;
            pushRow("kv_hint_inspect", summary);
        }
        const tp = producerW2TierPlan(c);
        if (tp) {
            pushRow(
                "w2_tier_plan",
                `${tp.executionTier} · ${tp.format} · ${tp.had32Groups} groups · ${tp.reason} · CCD1 ${tp.estimatedCcd1Us}µs / iGPU ${tp.estimatedIgpuUs}µs${tp.trainingActive ? " · training" : ""}`,
            );
        }
    };
    const appendTopLevelSiDiagnostics = (
        sawFusedQ8: boolean,
        sawTreeDraft: boolean,
        sawPrefixCoalescer: boolean,
    ): void => {
        if (!sawFusedQ8) {
            const topFusedQ8 = c.health?.fusedQ8LmHead ?? c.node?.fusedQ8LmHead ?? null;
            if (topFusedQ8) {
                const summary = formatFusedQ8LmHeadSummary(topFusedQ8);
                if (summary.length > 0) {
                    pushRow("fused Q8 head", summary, topFusedQ8, null, null);
                }
            }
        }
        if (!sawTreeDraft) {
            const topTreeDraft = c.health?.treeDraftVerify ?? c.node?.treeDraftVerify ?? null;
            if (topTreeDraft) {
                pushRow("tree_draft_verify", formatTreeDraftVerifySummary(topTreeDraft), null, topTreeDraft, null);
            }
        }
        if (!sawPrefixCoalescer) {
            const topPrefixCoalescer = c.health?.prefixCoalescer ?? c.node?.prefixCoalescer ?? null;
            if (topPrefixCoalescer) {
                pushRow(
                    "prefix_coalescer",
                    formatPrefixCoalescerSummary(topPrefixCoalescer),
                    null,
                    null,
                    topPrefixCoalescer,
                );
            }
        }
    };
    const finish = (): CollectedBackendDiagnostics | undefined =>
        rows.length > 0
            ? {
                  rows,
                  fusedQ8ByRow,
                  treeDraftByRow,
                  prefixCoalescerByRow,
                  batchPlannerByRow,
                  modelToolPostures,
                  hasFusedQ8Row,
                  hasTreeDraftRow,
                  hasPrefixCoalescerRow,
                  hasBatchPlannerStructuredRow,
              }
            : undefined;
    const health = c.health;
    if (!health) {
        appendPredictionRepromptRows(c.node?.predictionRepromptStatus);
        appendKvHintAndW2TierRows();
        appendTopLevelSiDiagnostics(false, false, false);
        return finish();
    }
    let sawBackendFusedQ8 = false;
    let sawBackendTreeDraft = false;
    let sawBackendPrefixCoalescer = false;
    for (const b of health.backends) {
        const d = b.runtime?.diagnostics;
        if (!d) {
            continue;
        }
        const prefix = health.backends.length > 1 ? `${b.name} ` : "";
        const fused = d.fusedQ4CpuMoeSwiglu;
        if (fused) {
            const state = fused.executed
                ? "executed"
                : fused.effective
                  ? "effective (idle)"
                  : fused.fallbackReason
                    ? `fallback: ${fused.fallbackReason}`
                    : fused.requested === false
                      ? "disabled"
                      : "not executed";
            const parts: string[] = [state];
            if (fused.executedCount !== undefined && fused.executedCount !== null) {
                parts.push(`${fused.executedCount} calls`);
            }
            if (fused.residentBytes !== undefined && fused.residentBytes !== null) {
                parts.push(fmtBytes(fused.residentBytes));
            }
            if (fused.downEncoding !== undefined && fused.downEncoding !== null) {
                parts.push(fused.downEncoding);
            } else if (fused.downHad32 === true) {
                parts.push("had32");
            }
            pushRow(`${prefix}fused Q4`, parts.join(" · "));
        }
        const fusedQ8 = d.fusedQ8LmHead;
        if (fusedQ8) {
            const summary = formatFusedQ8LmHeadSummary(fusedQ8);
            if (summary.length > 0) {
                pushRow(`${prefix}fused Q8 head`, summary, fusedQ8, null);
                sawBackendFusedQ8 = true;
            }
        }
        const treeDraft = d.treeDraftVerify;
        if (treeDraft) {
            pushRow(`${prefix}tree_draft_verify`, formatTreeDraftVerifySummary(treeDraft), null, treeDraft, null);
            sawBackendTreeDraft = true;
        }
        const prefixCoalescer = d.prefixCoalescer;
        if (prefixCoalescer) {
            pushRow(
                `${prefix}prefix_coalescer`,
                formatPrefixCoalescerSummary(prefixCoalescer),
                null,
                null,
                prefixCoalescer,
            );
            sawBackendPrefixCoalescer = true;
        }
        const w2 = d.w2Repack;
        if (w2) {
            const pinLabel = w2.ccd1Pinned ? "CCD1 pinned" : "OS affinity";
            const groupText = w2.hasSubgroupCounts
                ? `${w2.groups} groups (PQ2 ${w2.pq2Groups} / Q4 ${w2.q4Groups})`
                : `${w2.groups} groups`;
            pushRow(
                `${prefix}w2_repack`,
                `${w2.calls} calls · ${groupText} · ${pinLabel} · ${w2.lastElapsedUs} µs`,
            );
        }
        const swa = d.swaRollback;
        if (swa && (swa.rollbackChecks !== null || swa.rollbackRejections !== null)) {
            pushRow(
                `${prefix}SWA rollback`,
                `${swa.rollbackChecks ?? "—"} checks · ${swa.rollbackRejections ?? "—"} rejected`,
            );
        }
        const bp = d.batchPlanner;
        if (bp) {
            const parts: string[] = [];
            if (bp.floorBoundSteps !== null) {
                parts.push(`${bp.floorBoundSteps} floor`);
            }
            if (bp.retrySteps !== null) {
                parts.push(`${bp.retrySteps} retry`);
            }
            if (bp.abortedPlans !== null && bp.abortedPlans > 0) {
                parts.push(`${bp.abortedPlans} aborted`);
            }
            if (parts.length === 0 && bp.plannedSteps !== null) {
                parts.push(`${bp.plannedSteps} planned`);
            }
            if (bp.estimatorTotalSamples !== undefined && bp.estimatorTotalSamples !== null) {
                let msPart = "";
                if (bp.estimatorLastObservedMs !== undefined && bp.estimatorLastObservedMs !== null) {
                    const fmtObs = fmtFixedMs(bp.estimatorLastObservedMs);
                    msPart = fmtObs !== null ? ` · ${fmtObs} ms` : " · n/a";
                }
                parts.push(
                    `est ${bp.estimatorTotalSamples} (${bp.estimatorDecodeSamples ?? 0} dec / ${bp.estimatorMixedSamples ?? 0} mix${msPart})`,
                );
            }
            const hasCostModel =
                (bp.estimatorBaseMs !== undefined && bp.estimatorBaseMs !== null) ||
                (bp.estimatorMsPerDecodeToken !== undefined && bp.estimatorMsPerDecodeToken !== null) ||
                (bp.estimatorMsPerKvKtoken !== undefined && bp.estimatorMsPerKvKtoken !== null);
            if (hasCostModel) {
                const modelParts: string[] = [];
                if (bp.estimatorBaseMs !== undefined && bp.estimatorBaseMs !== null) {
                    const baseStr = fmtMsPerTok(bp.estimatorBaseMs);
                    modelParts.push(`base ${baseStr !== null ? `${baseStr}ms` : "n/a"}`);
                }
                if (bp.estimatorMsPerDecodeToken !== undefined && bp.estimatorMsPerDecodeToken !== null) {
                    const decStr = fmtMsPerTok(bp.estimatorMsPerDecodeToken);
                    modelParts.push(`dec ${decStr !== null ? `${decStr}ms/tok` : "n/a"}`);
                }
                if (bp.estimatorMsPerKvKtoken !== undefined && bp.estimatorMsPerKvKtoken !== null) {
                    const kvStr = fmtMsPerTok(bp.estimatorMsPerKvKtoken);
                    modelParts.push(`kv ${kvStr !== null ? `${kvStr}ms/ktok` : "n/a"}`);
                }
                parts.push(`model ${modelParts.join(" + ")}`);
            }
            const clonedBp = hasCostModel ? cloneBatchPlannerDiagnostics(bp) : null;
            if (parts.length > 0) {
                pushRow(`${prefix}planner`, parts.join(" · "), null, null, null, clonedBp);
            }
            const hasSpecTransitions =
                (bp.specBatchSuspends !== undefined && bp.specBatchSuspends !== null) ||
                (bp.specPermanentlyDisabled !== undefined && bp.specPermanentlyDisabled !== null) ||
                (bp.specPermanentlyDisabledSlots !== undefined && bp.specPermanentlyDisabledSlots !== null) ||
                (bp.specLowConcurrencySteps !== undefined && bp.specLowConcurrencySteps !== null) ||
                (bp.specReactivationCount !== undefined && bp.specReactivationCount !== null) ||
                (bp.specLastSuspendReason !== undefined && bp.specLastSuspendReason !== null);
            if (hasSpecTransitions) {
                const specParts: string[] = [];
                const status = specTransitionStatus(bp);
                if (status.rowStatusText !== null) {
                    specParts.push(status.rowStatusText);
                }
                if (bp.specBatchSuspends !== undefined && bp.specBatchSuspends !== null) {
                    specParts.push(
                        bp.specBatchSuspends === 1 ? "1 suspend" : `${bp.specBatchSuspends} suspends`,
                    );
                }
                if (bp.specReactivationCount !== undefined && bp.specReactivationCount !== null) {
                    specParts.push(
                        bp.specReactivationCount === 1
                            ? "1 reactivation"
                            : `${bp.specReactivationCount} reactivations`,
                    );
                }
                if (bp.specLowConcurrencySteps !== undefined && bp.specLowConcurrencySteps !== null) {
                    specParts.push(
                        bp.specLowConcurrencySteps === 1
                            ? "1 low-conc step"
                            : `${bp.specLowConcurrencySteps} low-conc steps`,
                    );
                }
                if (
                    bp.specLastSuspendReason !== undefined &&
                    bp.specLastSuspendReason !== null &&
                    (bp.specLastSuspendReason !== "none" || specParts.length === 0)
                ) {
                    specParts.push(`reason ${bp.specLastSuspendReason}`);
                }
                pushRow(
                    `${prefix}spec transitions`,
                    specParts.join(" · "),
                    null,
                    null,
                    null,
                    cloneBatchPlannerDiagnostics(bp),
                );
            }
        }
        const cplm = d.cplm;
        if (cplm) {
            const parts: string[] = [];
            if (cplm.totalTouchedVocab !== null) {
                parts.push(`total ${cplm.totalTouchedVocab}`);
            }
            if (cplm.maxTouchedVocab !== null) {
                parts.push(`max ${cplm.maxTouchedVocab}`);
            }
            if (cplm.lastTouchedVocab !== null) {
                parts.push(`last ${cplm.lastTouchedVocab}`);
            }
            if (parts.length > 0) {
                pushRow(`${prefix}CPLM vocab`, parts.join(" · "));
            } else if (cplm.lexReceiptSha256 !== null) {
                pushRow(`${prefix}CPLM receipt`, `${cplm.lexReceiptSha256.slice(0, 12)}…`);
            }
            if (cplm.richgateActive === true || cplm.richgateSchema != null) {
                const label = cplm.richgateSchema
                    ? cplm.richgateSchema.includes("12f_decl")
                        ? "12f_decl"
                        : cplm.richgateSchema.includes("10f")
                            ? "10f_noc3"
                            : "6f"
                    : "active";
                const state = cplm.richgateActive === false ? `off (${label})` : label;
                pushRow(`${prefix}richgate`, state);
            }
            if (cplm.richgateSha256 != null) {
                pushRow(`${prefix}richgate digest`, `${cplm.richgateSha256.slice(0, 12)}…`);
            }
            if (cplm.tree2DraftActive === true || cplm.tree2DraftSchema != null || cplm.tree2BudgetActive === true || cplm.tree2BudgetSchema != null) {
                const draftLabel = cplm.tree2DraftSchema
                    ? cplm.tree2DraftSchema.replace(/^cplm_tree2_draft_gate_/, "")
                    : cplm.tree2DraftActive != null
                      ? "active"
                      : null;
                const parts: string[] = [];
                if (draftLabel !== null) {
                    parts.push(cplm.tree2DraftActive === false ? `off (${draftLabel})` : draftLabel);
                }
                if (cplm.tree2BudgetActive === true || cplm.tree2BudgetSchema != null) {
                    parts.push(cplm.tree2BudgetActive === false ? "budget off" : "budget");
                }
                if (parts.length > 0) {
                    pushRow(`${prefix}TREE2`, parts.join(" · "));
                }
            }
            if (cplm.tree2DraftSha256 != null) {
                pushRow(`${prefix}TREE2 digest`, `${cplm.tree2DraftSha256.slice(0, 12)}…`);
            }
            if (cplm.tree2BudgetSha256 != null) {
                pushRow(`${prefix}TREE2 budget digest`, `${cplm.tree2BudgetSha256.slice(0, 12)}…`);
            }
            if (cplm.q8ProjectionBytes !== null && cplm.q8ProjectionBytes !== undefined) {
                pushRow(`${prefix}CPLM Q8 proj`, fmtBytes(cplm.q8ProjectionBytes));
            }
            if (cplm.maxPointerKeyBytes !== null && cplm.maxPointerKeyBytes !== undefined) {
                pushRow(`${prefix}CPLM ptr keys`, fmtBytes(cplm.maxPointerKeyBytes));
            }
            if (cplm.residentPayloadBytes !== null && cplm.residentPayloadBytes !== undefined) {
                pushRow(`${prefix}CPLM lex CSR`, fmtBytes(cplm.residentPayloadBytes));
            }
        }
        const hasTree2Lazy =
            (cplm?.tree2LazyActive !== undefined && cplm.tree2LazyActive !== null) ||
            (cplm?.tree2LazySchema !== undefined && cplm.tree2LazySchema !== null) ||
            (cplm?.tree2LazySha256 !== undefined && cplm.tree2LazySha256 !== null) ||
            d.lazyTree2 !== undefined;
        if (hasTree2Lazy) {
            const parts: string[] = [];
            if (cplm?.tree2LazyActive === false) {
                parts.push("off");
            } else if (cplm?.tree2LazyActive === true) {
                parts.push("active");
            }
            if (cplm?.tree2LazySchema != null) {
                parts.push(cplm.tree2LazySchema);
            }
            if (cplm?.tree2LazySha256 != null) {
                parts.push(`${cplm.tree2LazySha256.slice(0, 12)}…`);
            }
            if (d.lazyTree2) {
                const lt = d.lazyTree2;
                parts.push(
                    `${lt.calls} calls (b1 ${lt.ordinaryB1} / b2 ${lt.rootB2} / prev ${lt.previewEvals} / g3+ ${lt.greedyFixedB3Plus} / fb ${lt.fallbackUncalibrated})`,
                );
            }
            pushRow(`${prefix}TREE2 lazy`, parts.join(" · "));
        }
        const kvRot = d.kvRotation;
        if (kvRot) {
            pushRow(
                `${prefix}KV rotation`,
                kvRot.support === "supported" ? "supported" : `${kvRot.support} (${kvRot.reason})`,
            );
        }
        const cpEvent = d.lastPrefixCheckpointEvent;
        if (cpEvent) {
            const parts: string[] = [];
            const captured = cpEvent.fields["prefix_checkpoint.checkpoints_captured"];
            const planned = cpEvent.fields["prefix_checkpoint.checkpoints_planned"];
            const bytes = cpEvent.fields["prefix_checkpoint.captured_bytes"];
            if (captured !== undefined && planned !== undefined) {
                parts.push(`${captured}/${planned} captured`);
            } else if (captured !== undefined) {
                parts.push(`${captured} captured`);
            }
            if (bytes !== undefined) {
                parts.push(`${bytes} B`);
            }
            if (cpEvent.elapsedMs !== null) {
                parts.push(`${Math.round(cpEvent.elapsedMs * 10) / 10}ms`);
            }
            if (parts.length > 0) {
                pushRow(`${prefix}prefix ckpt`, parts.join(" · "));
            }
        }
        const specDist = d.speculativeDistribution;
        if (specDist) {
            const summary = specDist.finite
                ? `${specDist.verifierMode} · ${specDist.sampleCount}/${specDist.windowCapacity} samples · exp ${(specDist.meanExpectedAcceptance * 100).toFixed(1)}% vs obs ${(specDist.observedAcceptRate * 100).toFixed(1)}% · TVD ${specDist.meanTvDistance.toFixed(3)}`
                : `${specDist.verifierMode} · ${specDist.sampleCount}/${specDist.windowCapacity} samples · non-finite`;
            pushRow(`${prefix}speculative dist`, summary);
        }
        const moe = d.moeRoutingTelemetry;
        if (moe) {
            const parts: string[] = [];
            parts.push(moe.offloadActive ? "offload on" : "offload off");
            if (moe.hitRate !== null) {
                parts.push(`${Math.round(moe.hitRate * 1000) / 10}% hit`);
            }
            if (moe.totalRoutes !== null) {
                parts.push(`${moe.totalRoutes} routes`);
            }
            if (moe.transferCount !== null) {
                const bytes = moe.transferBytes !== null ? ` (${fmtBytes(moe.transferBytes)})` : "";
                parts.push(`${moe.transferCount} xfer${bytes}`);
            } else if (moe.transferBytes !== null) {
                parts.push(fmtBytes(moe.transferBytes));
            }
            if (moe.transferWaitMs !== null) {
                parts.push(`wait ${Math.round(moe.transferWaitMs * 10) / 10}ms`);
            }
            if (moe.truncated === true) {
                const omitted: string[] = [];
                if (moe.omittedLayers != null && moe.omittedLayers > 0) {
                    omitted.push(`${moe.omittedLayers}L`);
                }
                if (moe.omittedExperts != null && moe.omittedExperts > 0) {
                    omitted.push(`${moe.omittedExperts}E`);
                }
                parts.push(omitted.length > 0 ? `truncated (${omitted.join("/")})` : "truncated");
            }
            pushRow(`${prefix}MoE routing`, parts.join(" · "));
        }
        const suffix = d.suffixCost;
        if (suffix) {
            const parts: string[] = [];
            if (suffix.baselineSamples > 0 && suffix.baselineMsPerTok !== null) {
                const baseMs = fmtMsPerTok(suffix.baselineMsPerTok);
                if (baseMs !== null) {
                    parts.push(`base ${baseMs}ms/tok`);
                }
            }
            if (suffix.suffixSamples > 0 && suffix.suffixMsPerTok !== null) {
                const suffixMs = fmtMsPerTok(suffix.suffixMsPerTok);
                if (suffixMs !== null) {
                    parts.push(`suffix ${suffixMs}ms/tok`);
                }
            }
            if (suffix.regressionCount > 0) {
                parts.push(`${suffix.regressionCount} regress`);
            }
            if (suffix.costPaused) {
                parts.push("paused");
            }
            if (parts.length > 0) {
                pushRow(`${prefix}suffix cost`, parts.join(" · "));
            }
        }
        const specGate = d.concurrentSpecCostGate;
        if (specGate) {
            const plainMs = fmtMsPerTok(specGate.plainMsPerTokEma);
            const specMs = fmtMsPerTok(specGate.specMsPerTokEma);
            const tripsLabel = specGate.regressionTrips === 1 ? "1 trip" : `${specGate.regressionTrips} trips`;
            const parts: string[] = [
                specGate.regressed ? "regressed" : "ok",
                plainMs !== null
                    ? `plain ${plainMs}ms/tok (n=${specGate.plainSamples})`
                    : `plain n/a (n=${specGate.plainSamples})`,
                specMs !== null
                    ? `spec ${specMs}ms/tok (n=${specGate.specSamples})`
                    : `spec n/a (n=${specGate.specSamples})`,
                tripsLabel,
                `cooldown ${specGate.cooldownRemaining}`,
            ];
            pushRow(`${prefix}spec cost gate`, parts.join(" · "));
        }
        const pre = d.preemption;
        if (pre) {
            const parts: string[] = [];
            if (pre.activePreemptions !== null) {
                parts.push(`${pre.activePreemptions} active`);
            }
            if (pre.preemptionSpills !== null) {
                parts.push(`${pre.preemptionSpills} spills`);
            }
            if (pre.preemptionRecomputes !== null) {
                parts.push(`${pre.preemptionRecomputes} recomputes`);
            }
            if (pre.preemptionBudgetExceeded !== null && pre.preemptionBudgetExceeded > 0) {
                parts.push(`${pre.preemptionBudgetExceeded} budget exceeded`);
            }
            if (pre.preemptionRequeueLimitHits !== null && pre.preemptionRequeueLimitHits > 0) {
                parts.push(`${pre.preemptionRequeueLimitHits} requeue cap`);
            }
            if (pre.preemptionProtectedBypasses !== null && pre.preemptionProtectedBypasses > 0) {
                parts.push(`${pre.preemptionProtectedBypasses} protected bypass`);
            }
            const completedPreemptions =
                pre.completedPreemptions ??
                (pre.preemptionSpills !== null || pre.preemptionRecomputes !== null
                    ? (pre.preemptionSpills ?? 0) + (pre.preemptionRecomputes ?? 0)
                    : null);
            const showLastPreemption = completedPreemptions === null || completedPreemptions > 0;
            if (showLastPreemption && pre.lastPreemptionUsedSpill !== null) {
                const costStr = fmtCostUs(
                    pre.lastPreemptionUsedSpill ? pre.lastPreemptionSpillCostUs : pre.lastPreemptionRecomputeCostUs,
                );
                const mode = pre.lastPreemptionUsedSpill ? "spill" : "recompute";
                parts.push(costStr !== null ? `last ${mode} ${costStr}` : `last ${mode}`);
            } else if (showLastPreemption && pre.lastVictimAction !== undefined) {
                const costStr = fmtCostUs(
                    pre.lastVictimAction === "spill"
                        ? pre.lastPreemptionSpillCostUs
                        : pre.lastPreemptionRecomputeCostUs,
                );
                parts.push(
                    costStr !== null ? `last ${pre.lastVictimAction} ${costStr}` : `last ${pre.lastVictimAction}`,
                );
            } else if (showLastPreemption && (pre.lastPreemptionSpillCostUs !== null || pre.lastPreemptionRecomputeCostUs !== null)) {
                const costParts: string[] = [];
                const spillStr = fmtCostUs(pre.lastPreemptionSpillCostUs);
                if (spillStr !== null) {
                    costParts.push(`spill ${spillStr}`);
                }
                const recomputeStr = fmtCostUs(pre.lastPreemptionRecomputeCostUs);
                if (recomputeStr !== null) {
                    costParts.push(`recompute ${recomputeStr}`);
                }
                if (costParts.length > 0) {
                    parts.push(`last ${costParts.join("/")}`);
                }
            }
            if (parts.length > 0) {
                pushRow(`${prefix}phys preempt`, parts.join(" · "));
            }
        }
    }
    const kvCap = health.residency?.dynamicKvCapacity;
    if (kvCap) {
        const parts: string[] = [];
        if (kvCap.usedBlocks !== null && kvCap.totalBlocks !== null) {
            parts.push(`${kvCap.usedBlocks}/${kvCap.totalBlocks} blocks`);
        } else if (kvCap.totalBlocks !== null) {
            parts.push(`${kvCap.totalBlocks} blocks`);
        }
        if (kvCap.freeBlocks !== null) {
            parts.push(`${kvCap.freeBlocks} free`);
        }
        if (kvCap.budgetBytes !== null) {
            parts.push(fmtBytes(kvCap.budgetBytes));
        }
        if (kvCap.overBudgetBlocks !== null && kvCap.overBudgetBlocks > 0) {
            parts.push(`${kvCap.overBudgetBlocks} over budget`);
        }
        if (kvCap.resizeCount !== null && kvCap.resizeCount > 0) {
            parts.push(`${kvCap.resizeCount} resizes`);
        }
        if (parts.length > 0) {
            pushRow("KV capacity", parts.join(" · "));
        }
    }
    if (health.devicePolicy) {
        pushRow("device policy", health.devicePolicy);
    }
    const sched = health.taskScheduleSummary;
    if (sched) {
        pushRow(
            "task schedule",
            `${sched.readyCount} ready · ${sched.blockedCount} blocked · ${sched.batchCount} batches · fanout ${sched.maxFanout} · ${sched.scheduleDigest.slice(0, 12)}…`,
        );
    }
    const igpuPlan = health.igpuSchedulePlan ?? c.node?.igpuSchedulePlan;
    if (igpuPlan) {
        pushRow("iGPU schedule", formatIgpuSchedulePlanBadge(igpuPlan));
    }
    const accel = health.accelerationStatus ?? c.node?.accelerationStatus;
    if (accel) {
        const scopeLabel = accel.authorizedScopeOk ? "scope ok" : "scope masked";
        const p4Label = accel.prewarm.armed
            ? accel.prewarm.lowerBound !== null
                ? `P4 armed ${(accel.prewarm.lowerBound * 100).toFixed(1)}%`
                : "P4 armed"
            : `P4 ${accel.prewarm.status}${accel.prewarm.lowerBound !== null ? ` ${(accel.prewarm.lowerBound * 100).toFixed(1)}%` : ""}`;
        const pq2Floor = accel.scheduler.w2Crossover2048Pq2.meets2048Floor ? "PQ2>=2048" : "PQ2<2048";
        const q4Floor = accel.scheduler.w2Crossover2048Q4.meets2048Floor ? "Q4>=2048" : "Q4<2048";
        const routeLabel = `${accel.scheduler.routingTarget} · ${pq2Floor}/${q4Floor}`;
        const pp = accel.prepacker;
        const prepackLabel = `prepack ${pp.status} ${Math.round(pp.cleanReuseRatio * 100)}% clean (${pp.dirtyBlocks}/${pp.blockCount} dirty)`;
        pushRow("acceleration", `${scopeLabel} · ${p4Label} · ${routeLabel} · ${prepackLabel}`);
    }
    const predReprompt = health.predictionRepromptStatus ?? c.node?.predictionRepromptStatus;
    appendPredictionRepromptRows(predReprompt);
    appendKvHintAndW2TierRows();
    appendTopLevelSiDiagnostics(sawBackendFusedQ8, sawBackendTreeDraft, sawBackendPrefixCoalescer);
    const modelFootprints: string[] = [];
    for (const m of health.models) {
        const fp = m.footprint;
        if (!fp || (fp.ram === null && fp.vram === null)) {
            continue;
        }
        const parts: string[] = [];
        if (fp.ram !== null) {
            parts.push(`RAM ${fmtBytes(fp.ram)}`);
        }
        if (fp.vram !== null) {
            parts.push(`VRAM ${fmtBytes(fp.vram)}`);
        }
        modelFootprints.push(`${m.id} (${parts.join(" · ")})`);
    }
    if (modelFootprints.length > 0) {
        pushRow("model footprint", modelFootprints.slice(0, 3).join(", "));
    }
    const modelContexts: string[] = [];
    for (const m of health.models) {
        const fit = positiveCtxInt(m.fittedCtx);
        const cfg = positiveCtxInt(m.configuredCtx);
        const ctxLen = positiveCtxInt(m.contextLength);
        let ctxLabel: string | null = null;
        if (fit !== null && cfg !== null) {
            ctxLabel = `${fit.toLocaleString("en-US")} fitted / ${cfg.toLocaleString("en-US")} configured`;
        } else if (fit !== null) {
            ctxLabel = `${fit.toLocaleString("en-US")} fitted`;
        } else if (cfg !== null) {
            ctxLabel = `${cfg.toLocaleString("en-US")} configured`;
        } else if (ctxLen !== null) {
            ctxLabel = `${ctxLen.toLocaleString("en-US")} ctx`;
        }
        if (ctxLabel !== null || m.toolCallingPosture != null) {
            const parts: string[] = [];
            if (ctxLabel !== null) {
                parts.push(ctxLabel);
            }
            if (m.toolCallingPosture != null) {
                const grammarSuffix =
                    m.toolCallingPosture.structuredGrammar === true
                        ? " + grammar"
                        : m.toolCallingPosture.structuredGrammar === false
                          ? " (no grammar)"
                          : "";
                parts.push(`tools: ${m.toolCallingPosture.mode}${grammarSuffix}`);
                if (modelContexts.length < 3) {
                    modelToolPostures.push({
                        id: m.id,
                        posture: cloneToolCallingPosture(m.toolCallingPosture),
                    });
                }
            } else if (m.promptInjectedToolsReady === true) {
                parts.push("prompt-tools ready");
            }
            modelContexts.push(`${m.id} (${parts.join(" · ")})`);
        }
    }
    if (modelContexts.length === 0) {
        for (const b of health.backends) {
            const rctx = b.runtime?.context;
            if (!rctx) {
                continue;
            }
            const fit = positiveCtxInt(rctx.fittedCtx);
            const cfg = positiveCtxInt(rctx.configuredCtx);
            if (fit === null && cfg === null) {
                continue;
            }
            const ctxLabel =
                fit !== null && cfg !== null
                    ? `${fit.toLocaleString("en-US")} fitted / ${cfg.toLocaleString("en-US")} configured`
                    : fit !== null
                      ? `${fit.toLocaleString("en-US")} fitted`
                      : `${cfg!.toLocaleString("en-US")} configured`;
            modelContexts.push(`${b.name} (${ctxLabel})`);
        }
    }
    if (modelContexts.length > 0) {
        pushRow("model context", modelContexts.slice(0, 3).join(", "));
    }
    const dh = health.deviceHealth ?? c.node?.deviceHealth;
    if (dh) {
        const parts: string[] = [`${dh.device} ${dh.healthy ? "healthy" : "unhealthy"}`];
        if (dh.faultCount > 0) {
            parts.push(`${dh.faultCount} fault${dh.faultCount === 1 ? "" : "s"}`);
        }
        if (dh.overflowLatched) {
            parts.push("overflow latched");
        }
        if (dh.reason) {
            parts.push(dh.reason);
        }
        pushRow("device health", parts.join(" · "));
    }
    const preemptions = health.scheduler?.counters?.preemptions;
    if (preemptions && preemptions.size > 0) {
        let total = 0;
        const reasons: string[] = [];
        for (const [reason, count] of preemptions) {
            if (Number.isFinite(count) && count > 0) {
                total += count;
                if (reasons.length < 3) {
                    reasons.push(`${reason}=${count}`);
                }
            }
        }
        if (total > 0) {
            pushRow("preemptions", `${total}${reasons.length > 0 ? ` (${reasons.join(", ")})` : ""}`);
        }
    }
    return finish();
}

export interface ProducerDiagnosticsSummaryEntry {
    id: string;
    rows: [string, string][];
    cplmResidentPayloadBytes?: number;
    fusedQ4ExecutedCount?: number;
    fittedCtx?: number;
    configuredCtx?: number;
    toolCallingPosture?: HealthModelToolCallingPosture;
    concurrentSpecRegressed?: boolean;
    concurrentSpecTrips?: number;
    estimatorBaseMs?: number;
    estimatorMsPerDecodeToken?: number;
    estimatorMsPerKvKtoken?: number;
    specBatchSuspends?: number;
    specReactivationCount?: number;
    specLowConcurrencySteps?: number;
    specPermanentlyDisabled?: boolean;
    specPermanentlyDisabledSlots?: number;
    specLastSuspendReason?: string;
}

function isNonNegativeSafeInt(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value) && Number.isSafeInteger(value) && value >= 0;
}

function isBoundedNonNegFloat(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 && value < 1e305;
}

/**
 * Builds compact `[label, value]` backend diagnostic rows from health snapshots
 * (fused Q4 MoE, SWA rollback, batch planner, CPLM touched vocab, and scheduler
 * preemptions). Returns `undefined` when no diagnostics are present.
 */
export function producerBackendDiagnostics(c: ProducerConnection): [string, string][] | undefined {
    return collectBackendDiagnostics(c)?.rows;
}

/**
 * Projects backend diagnostic rows plus optional Wave-15W numeric totals
 * (`cplmResidentPayloadBytes`, `fusedQ4ExecutedCount`) across active live
 * producer connections, omitting those fields when absent so legacy `{ id, rows }`
 * summaries remain unchanged.
 */
export function buildProducerDiagnosticsSummary(
    connections: readonly ProducerConnection[],
): ProducerDiagnosticsSummaryEntry[] {
    const out: ProducerDiagnosticsSummaryEntry[] = [];
    for (const conn of connections) {
        const rows = producerBackendDiagnostics(conn);
        if (!rows || rows.length === 0) {
            continue;
        }
        let cplmResidentPayloadBytes = 0;
        let hasCplmResidentPayloadBytes = false;
        let fusedQ4ExecutedCount = 0;
        let hasFusedQ4ExecutedCount = false;
        let concurrentSpecRegressed = false;
        let concurrentSpecTrips = 0;
        let hasConcurrentSpecGate = false;
        let estimatorBaseMs: number | undefined;
        let estimatorMsPerDecodeToken: number | undefined;
        let estimatorMsPerKvKtoken: number | undefined;
        let specBatchSuspends = 0;
        let hasSpecBatchSuspends = false;
        let specReactivationCount = 0;
        let hasSpecReactivationCount = false;
        let specLowConcurrencySteps = 0;
        let hasSpecLowConcurrencySteps = false;
        let specPermanentlyDisabled = false;
        let hasSpecPermanentlyDisabled = false;
        let specPermanentlyDisabledSlots = 0;
        let hasSpecPermanentlyDisabledSlots = false;
        let specLastSuspendReason: string | undefined;
        for (const b of conn.health?.backends ?? []) {
            const d = b.runtime?.diagnostics;
            if (!d) {
                continue;
            }
            const bp = d.batchPlanner;
            if (bp) {
                if (isBoundedNonNegFloat(bp.estimatorBaseMs)) {
                    estimatorBaseMs = bp.estimatorBaseMs === 0 ? 0 : bp.estimatorBaseMs;
                }
                if (isBoundedNonNegFloat(bp.estimatorMsPerDecodeToken)) {
                    estimatorMsPerDecodeToken =
                        bp.estimatorMsPerDecodeToken === 0 ? 0 : bp.estimatorMsPerDecodeToken;
                }
                if (isBoundedNonNegFloat(bp.estimatorMsPerKvKtoken)) {
                    estimatorMsPerKvKtoken = bp.estimatorMsPerKvKtoken === 0 ? 0 : bp.estimatorMsPerKvKtoken;
                }
                if (isNonNegativeSafeInt(bp.specBatchSuspends)) {
                    const next = specBatchSuspends + (bp.specBatchSuspends === 0 ? 0 : bp.specBatchSuspends);
                    if (Number.isSafeInteger(next)) {
                        specBatchSuspends = next;
                        hasSpecBatchSuspends = true;
                    }
                }
                if (isNonNegativeSafeInt(bp.specReactivationCount)) {
                    const next =
                        specReactivationCount + (bp.specReactivationCount === 0 ? 0 : bp.specReactivationCount);
                    if (Number.isSafeInteger(next)) {
                        specReactivationCount = next;
                        hasSpecReactivationCount = true;
                    }
                }
                if (isNonNegativeSafeInt(bp.specLowConcurrencySteps)) {
                    const cur = bp.specLowConcurrencySteps === 0 ? 0 : bp.specLowConcurrencySteps;
                    if (!hasSpecLowConcurrencySteps || cur > specLowConcurrencySteps) {
                        specLowConcurrencySteps = cur;
                    }
                    hasSpecLowConcurrencySteps = true;
                }
                if (isNonNegativeSafeInt(bp.specPermanentlyDisabledSlots)) {
                    const cur = bp.specPermanentlyDisabledSlots === 0 ? 0 : bp.specPermanentlyDisabledSlots;
                    const next = specPermanentlyDisabledSlots + cur;
                    if (Number.isSafeInteger(next)) {
                        specPermanentlyDisabledSlots = next;
                        hasSpecPermanentlyDisabledSlots = true;
                    }
                    if (cur > 0) {
                        specPermanentlyDisabled = true;
                    }
                    hasSpecPermanentlyDisabled = true;
                }
                if (typeof bp.specPermanentlyDisabled === "boolean") {
                    if (bp.specPermanentlyDisabled) {
                        specPermanentlyDisabled = true;
                    }
                    hasSpecPermanentlyDisabled = true;
                }
                if (typeof bp.specLastSuspendReason === "string" && bp.specLastSuspendReason.length > 0) {
                    if (bp.specLastSuspendReason !== "none" || specLastSuspendReason === undefined) {
                        specLastSuspendReason = bp.specLastSuspendReason;
                    }
                }
            }
            const cplmBytes = d.cplm?.residentPayloadBytes;
            if (cplmBytes !== null && cplmBytes !== undefined && isNonNegativeSafeInt(cplmBytes)) {
                const next = cplmResidentPayloadBytes + (cplmBytes === 0 ? 0 : cplmBytes);
                if (Number.isSafeInteger(next)) {
                    cplmResidentPayloadBytes = next;
                    hasCplmResidentPayloadBytes = true;
                }
            }
            const fusedCount = d.fusedQ4CpuMoeSwiglu?.executedCount;
            if (fusedCount !== null && fusedCount !== undefined && isNonNegativeSafeInt(fusedCount)) {
                const next = fusedQ4ExecutedCount + (fusedCount === 0 ? 0 : fusedCount);
                if (Number.isSafeInteger(next)) {
                    fusedQ4ExecutedCount = next;
                    hasFusedQ4ExecutedCount = true;
                }
            }
            const specGate = d.concurrentSpecCostGate;
            if (specGate) {
                const trips = specGate.regressionTrips;
                if (isNonNegativeSafeInt(trips) && typeof specGate.regressed === "boolean") {
                    const next = concurrentSpecTrips + (trips === 0 ? 0 : trips);
                    if (Number.isSafeInteger(next)) {
                        concurrentSpecTrips = next;
                    }
                    if (specGate.regressed) {
                        concurrentSpecRegressed = true;
                    }
                    hasConcurrentSpecGate = true;
                }
            }
        }
        let fittedCtx: number | undefined;
        let configuredCtx: number | undefined;
        for (const m of conn.health?.models ?? []) {
            const mFit = positiveCtxInt(m.fittedCtx);
            const mCfg = positiveCtxInt(m.configuredCtx);
            if (mFit !== null || mCfg !== null) {
                if (mFit !== null) {
                    fittedCtx = mFit;
                }
                if (mCfg !== null) {
                    configuredCtx = mCfg;
                }
                break;
            }
        }
        if (fittedCtx === undefined && configuredCtx === undefined) {
            for (const b of conn.health?.backends ?? []) {
                const rctx = b.runtime?.context;
                if (!rctx) {
                    continue;
                }
                const bFit = positiveCtxInt(rctx.fittedCtx);
                const bCfg = positiveCtxInt(rctx.configuredCtx);
                if (bFit !== null || bCfg !== null) {
                    if (bFit !== null) {
                        fittedCtx = bFit;
                    }
                    if (bCfg !== null) {
                        configuredCtx = bCfg;
                    }
                    break;
                }
            }
        }
        let toolCallingPosture: HealthModelToolCallingPosture | undefined;
        for (const m of conn.health?.models ?? []) {
            if (m.toolCallingPosture != null) {
                toolCallingPosture = cloneToolCallingPosture(m.toolCallingPosture);
                break;
            }
        }
        out.push({
            id: conn.id,
            rows,
            ...(hasCplmResidentPayloadBytes ? { cplmResidentPayloadBytes } : {}),
            ...(hasFusedQ4ExecutedCount ? { fusedQ4ExecutedCount } : {}),
            ...(fittedCtx !== undefined ? { fittedCtx } : {}),
            ...(configuredCtx !== undefined ? { configuredCtx } : {}),
            ...(toolCallingPosture !== undefined ? { toolCallingPosture } : {}),
            ...(hasConcurrentSpecGate ? { concurrentSpecRegressed, concurrentSpecTrips } : {}),
            ...(estimatorBaseMs !== undefined ? { estimatorBaseMs } : {}),
            ...(estimatorMsPerDecodeToken !== undefined ? { estimatorMsPerDecodeToken } : {}),
            ...(estimatorMsPerKvKtoken !== undefined ? { estimatorMsPerKvKtoken } : {}),
            ...(hasSpecBatchSuspends ? { specBatchSuspends } : {}),
            ...(hasSpecReactivationCount ? { specReactivationCount } : {}),
            ...(hasSpecLowConcurrencySteps ? { specLowConcurrencySteps } : {}),
            ...(hasSpecPermanentlyDisabled ? { specPermanentlyDisabled } : {}),
            ...(hasSpecPermanentlyDisabledSlots ? { specPermanentlyDisabledSlots } : {}),
            ...(specLastSuspendReason !== undefined ? { specLastSuspendReason } : {}),
        });
    }
    return out;
}

/** Compact placement badge text for a signed dry-run `sonder.igpu.schedule_plan/1` event. */
export function formatIgpuSchedulePlanBadge(plan: IgpuSchedulePlan): string {
    const placementLabel =
        plan.placement === "CPU_CCD0_VCACHE"
            ? "CCD0 V-Cache"
            : plan.placement === "CPU_CCD1_BACKGROUND"
              ? "CCD1 Background"
              : "iGPU Dry-Run";
    const breakerLabel = plan.breakerOpen ? "breaker open" : "breaker closed";
    return `${placementLabel} · ${breakerLabel} · ${plan.workload} · ${plan.reason}`;
}

const NPU_WARMUP_TONE: Record<HealthNpuWarmup["state"], StatusTone> = {
    ready: "ok",
    warming: "warn",
    started: "warn",
    no_targets: "warn",
    failed: "error",
    warmup_failed: "error",
    disabled: "idle",
    skipped: "idle",
    not_attempted: "idle",
};

const NPU_WARMUP_LABEL: Record<HealthNpuWarmup["state"], string> = {
    ready: "NPU ready",
    warming: "NPU warming",
    started: "NPU warming",
    no_targets: "NPU no targets",
    failed: "NPU failed",
    warmup_failed: "NPU warmup failed",
    disabled: "NPU disabled",
    skipped: "NPU skipped",
    not_attempted: "NPU idle",
};

/** Formats optional NPU startup `warmup` metadata for the ProducersPanel pill. */
export function producerNpuWarmup(c: ProducerConnection): ProducerNpuWarmupView | undefined {
    const warmup = c.health?.warmup ?? c.node?.warmup ?? null;
    if (!warmup) {
        return undefined;
    }
    const tone = NPU_WARMUP_TONE[warmup.state];
    const baseLabel = NPU_WARMUP_LABEL[warmup.state];
    const label = warmup.errorCategory ? `${baseLabel} · ${warmup.errorCategory}` : baseLabel;
    const details: string[] = [
        `NPU warmup: ${warmup.state}`,
        `attempted: ${warmup.attempted ? "yes" : "no"}`,
    ];
    if (warmup.errorCategory) {
        details.push(`error: ${warmup.errorCategory}`);
    }
    if (warmup.targets.length > 0) {
        details.push(`targets: ${warmup.targets.join(", ")}`);
    } else if (warmup.targetCount !== null) {
        details.push(`targets: ${warmup.targetCount}`);
    }
    return {
        attempted: warmup.attempted,
        state: warmup.state,
        errorCategory: warmup.errorCategory,
        targetCount: warmup.targetCount,
        targets: [...warmup.targets],
        label,
        tone,
        detail: details.join(" · "),
    };
}

/**
 * Card model for a connection. `closed` marks a connection the user
 * disconnected (kept in the list with its final counters).
 */
export function producerCardModel(c: ProducerConnection, closed = false): ProducerCardModel {
    const s = c.status;
    const state: ProducerState = closed ? "disconnected" : producerState(s);
    const identity = c.identity;
    const actions: ProducerCardModel["actions"] =
        state === "failed"
            ? ["edit", "remove"]
            : state === "disconnected"
              ? [c.hasToken ? "edit" : "reconnect", "remove"]
              : ["disconnect"];
    const error = s.lastError;
    const safeUrl = redactUrlSecrets(c.streamUrl ?? c.url);
    const statusView = describeStatus({
        ...s,
        state: closed ? "closed" : s.state,
        url: safeUrl,
    });
    const npuWarmup = producerNpuWarmup(c);
    const collected = collectBackendDiagnostics(c);
    const backendDiagnostics = collected?.rows;
    const backendDiagnosticFusedQ8 = collected?.hasFusedQ8Row ? collected.fusedQ8ByRow : undefined;
    const backendDiagnosticTreeDraft = collected?.hasTreeDraftRow ? collected.treeDraftByRow : undefined;
    const backendDiagnosticPrefixCoalescer = collected?.hasPrefixCoalescerRow ? collected.prefixCoalescerByRow : undefined;
    const backendDiagnosticBatchPlanner = collected?.hasBatchPlannerStructuredRow
        ? collected.batchPlannerByRow
        : undefined;
    const modelToolPostures =
        collected && collected.modelToolPostures.length > 0 ? collected.modelToolPostures : undefined;
    const kvHintInspect = producerKvHintInspect(c);
    const w2TierPlan = producerW2TierPlan(c);
    const fusedQ8LmHead = producerFusedQ8LmHead(c);
    const treeDraftVerify = producerTreeDraftVerify(c);
    const prefixCoalescer = producerPrefixCoalescer(c);
    const healthReceivedAtMs =
        typeof c.health?.receivedAtMs === "number" && Number.isFinite(c.health.receivedAtMs)
            ? c.health.receivedAtMs
            : null;
    return {
        id: c.id,
        producer: identity?.name ?? "",
        nodeId: normalizeNodeId(identity?.node_id) ?? normalizeNodeId(c.node?.nodeId),
        title: identity?.name ?? c.label ?? hostOf(c.url),
        role: identity?.role ?? "role unknown",
        version: identity?.version ?? c.node?.version ?? "—",
        instance: shortInstance(identity?.instance_id ?? c.node?.instanceId),
        transport: s.transport ?? "—",
        url: safeUrl,
        state,
        statusView,
        ...(npuWarmup ? { npuWarmup } : {}),
        received: s.received,
        counters: [
            ["received", String(s.received)],
            ["appended", String(s.appended)],
            ["dropped", String(s.dropped)],
            ["rejected", String(s.rejected)],
            ["buffered", s.bufferCapacity > 0 ? `${s.buffered}/${s.bufferCapacity}` : String(s.buffered)],
            ["reconnects", String(s.reconnects)],
        ],
        lastError: error,
        advice: error && (state === "failed" || state === "reconnecting") ? connectionAdvice(error, c.hasToken) : null,
        synthetic: identity?.synthetic === true || c.node?.synthetic === true,
        nodeHardware: producerNodeSummary(c),
        ...(backendDiagnostics ? { backendDiagnostics } : {}),
        ...(backendDiagnosticFusedQ8 ? { backendDiagnosticFusedQ8 } : {}),
        ...(backendDiagnosticTreeDraft ? { backendDiagnosticTreeDraft } : {}),
        ...(backendDiagnosticPrefixCoalescer ? { backendDiagnosticPrefixCoalescer } : {}),
        ...(backendDiagnosticBatchPlanner ? { backendDiagnosticBatchPlanner } : {}),
        ...(modelToolPostures ? { modelToolPostures } : {}),
        ...(kvHintInspect ? { kvHintInspect } : {}),
        ...(w2TierPlan ? { w2TierPlan } : {}),
        ...(fusedQ8LmHead ? { fusedQ8LmHead } : {}),
        ...(treeDraftVerify ? { treeDraftVerify } : {}),
        ...(prefixCoalescer ? { prefixCoalescer } : {}),
        ...(healthReceivedAtMs !== null ? { healthReceivedAtMs } : {}),
        actions,
    };
}

const STATE_TONE: Record<ProducerState, string> = {
    connecting: "warn",
    live: "ok",
    reconnecting: "warn",
    failed: "error",
    disconnected: "idle",
};

export interface ProducersPanelCallbacks {
    onDisconnect(id: string): void;
    onReconnect(id: string): void;
    onEdit(id: string): void;
    onRemove(id: string): void;
}

export interface ProducersPanelOptions {
    /** Clock for live event-rate tracking; injectable for tests. */
    now?: () => number;
}

/** Element references of one card; everything else is patched in place. */
interface CardParts {
    root: HTMLLIElement;
    article: HTMLElement;
    title: HTMLHeadingElement;
    node: HTMLElement;
    synthetic: HTMLElement;
    npuWarmup: HTMLElement;
    healthAge: HTMLElement;
    state: HTMLElement;
    metaHead: Text;
    instance: HTMLElement;
    metaTail: Text;
    url: HTMLElement;
    hwBox: HTMLElement;
    hwTopology: HTMLElement;
    hwHybrid: HTMLElement;
    hwGpus: HTMLUListElement;
    hwResidency: HTMLElement;
    hwCaps: HTMLElement;
    diagBox: HTMLElement;
    counters: HTMLElement;
    counterValues: Map<string, HTMLElement>;
    rateRow: HTMLElement;
    rateValue: HTMLElement;
    error: HTMLElement;
    advice: HTMLElement;
    actions: HTMLElement;
    /** Actions and title the buttons were built for (rebuilt only when these change). */
    actionsKey: string;
    /** The model last applied, so unchanged cards are skipped cheaply. */
    last: ProducerCardModel | null;
}

const ACTION_TEXT = { disconnect: "Disconnect", reconnect: "Reconnect", edit: "Edit in Sources", remove: "Remove" } as const;

function setText(el: Node, text: string): void {
    if (el.textContent !== text) {
        el.textContent = text;
    }
}

function setAttr(el: HTMLElement, name: string, value: string): void {
    if (el.getAttribute(name) !== value) {
        el.setAttribute(name, value);
    }
}

export class ProducersPanel {
    readonly element: HTMLElement;
    private readonly list: HTMLUListElement;
    private readonly empty: HTMLElement;
    private readonly teardownNotice: HTMLElement;
    private readonly cards = new Map<string, CardParts>();
    private readonly rateTracker = new ProducerRateTracker();
    private readonly now: () => number;
    private rateTimer: ReturnType<typeof setInterval> | null = null;

    constructor(
        private readonly callbacks: ProducersPanelCallbacks,
        options: ProducersPanelOptions = {},
    ) {
        this.now = options.now ?? (() => Date.now());
        this.list = h("ul", { id: "producers", class: "producer-list", "aria-labelledby": "producers-title" });
        this.empty = h("p", { id: "producers-empty", class: "muted", text: "No live producers. Connect one in Sources." });
        this.teardownNotice = h("p", {
            class: "producer-error",
            "data-testid": "live-teardown-status",
            role: "status",
            hidden: true,
        });
        this.element = h(
            "section",
            { class: "side-section", role: "region", "aria-labelledby": "producers-title" },
            h("h2", { id: "producers-title", text: "Producers" }),
            this.teardownNotice,
            this.empty,
            this.list,
        );
    }

    /** Updates the bounded live teardown troubleshooting banner without exposing raw transport text or connection IDs. */
    setTeardownCategory(category: "none" | "teardown_failed", generation?: number): void {
        if (generation !== undefined) {
            this.teardownNotice.dataset.generation = String(generation);
        }
        if (category === "teardown_failed") {
            setText(this.teardownNotice, "Previous live teardown failed; reconnect remains available.");
            this.teardownNotice.dataset.category = category;
            this.teardownNotice.hidden = false;
            return;
        }
        setText(this.teardownNotice, "");
        this.teardownNotice.dataset.category = "none";
        this.teardownNotice.hidden = true;
    }

    /**
     * Each card is built once per connection and then patched: counter
     * updates change text nodes only, and the action buttons are replaced
     * only when the set of actions (or the title in their names) changes.
     * Buttons therefore stay the same elements while a producer streams, so a
     * press-and-release at human speed lands on the button it started on.
     */
    update(models: readonly ProducerCardModel[]): void {
        const now = this.now();
        const seen = new Set<string>();
        let hasLive = false;
        models.forEach((m, index) => {
            seen.add(m.id);
            if (m.state === "live") {
                hasLive = true;
            }
            let parts = this.cards.get(m.id);
            if (!parts) {
                parts = this.buildCard(m.id);
                this.cards.set(m.id, parts);
            }
            if (this.list.children[index] !== parts.root) {
                this.list.insertBefore(parts.root, this.list.children[index] ?? null);
            }
            this.patch(parts, m);
            this.patchHealthAge(parts, m.healthReceivedAtMs ?? null, now);
            const rate = this.rateTracker.observe(m.id, m.received, m.state, now);
            this.patchRate(parts, m.state, rate);
        });
        for (const [id, parts] of this.cards) {
            if (!seen.has(id)) {
                parts.root.remove();
                this.cards.delete(id);
                this.rateTracker.delete(id);
            }
        }
        this.empty.hidden = models.length > 0;
        this.syncRateTimer(hasLive);
    }

    dispose(): void {
        this.syncRateTimer(false);
    }

    private buildCard(id: string): CardParts {
        const titleId = `producer-title-${id}`;
        const title = h("h3", { id: titleId, class: "producer-name" });
        const node = h("span", { class: "tag producer-node mono", "data-testid": "producer-node", hidden: true });
        const synthetic = h("span", { class: "tag tag-synthetic", text: "SYNTHETIC", hidden: true });
        const npuWarmup = h("span", {
            class: "tag producer-npu-warmup",
            "data-testid": "producer-npu-warmup",
            hidden: true,
        });
        const healthAge = h("span", {
            class: "tag producer-health-age mono",
            "data-testid": "producer-health-age",
            hidden: true,
        });
        const state = h("span", { class: "state-word", "data-testid": "producer-state" });
        const metaHead = document.createTextNode("");
        const instance = h("span", { class: "mono" });
        const metaTail = document.createTextNode("");
        const url = h("p", { class: "producer-url mono" });
        const hwTopology = h("span", { class: "producer-hw-topology", "data-testid": "producer-hw-topology" });
        const hwHybrid = h("span", {
            class: "producer-hw-pill producer-hw-hybrid",
            "data-testid": "producer-hw-hybrid",
            text: "Hybrid Vulkan",
            hidden: true,
        });
        const hwGpus = h("ul", { class: "producer-hw-gpus", "data-testid": "producer-hw-gpus" });
        const hwResidency = h("p", { class: "producer-hw-meta", "data-testid": "producer-hw-residency", hidden: true });
        const hwCaps = h("div", { class: "producer-hw-caps", "data-testid": "producer-hw-caps", hidden: true });
        const hwBox = h(
            "div",
            { class: "producer-node-hw", "data-testid": "producer-node-hw", hidden: true },
            h("div", { class: "producer-hw-head" }, hwTopology, hwHybrid),
            hwGpus,
            hwResidency,
            hwCaps,
        );
        const diagBox = h("dl", {
            class: "counters producer-diag-strip",
            "data-testid": "producer-backend-diag",
            "aria-label": "Backend diagnostics",
            hidden: true,
        });
        const rateValue = h("dd", {
            class: "mono producer-rate",
            "data-testid": "producer-rate",
            "data-counter": "rate",
            "data-active": "false",
        });
        const rateRow = h("div", { class: "producer-rate-row", hidden: true }, h("dt", { text: "rate" }), rateValue);
        const counters = h("dl", { class: "counters", "data-testid": "producer-counters" }, rateRow);
        const error = h("p", { class: "producer-error", hidden: true });
        const advice = h("p", { class: "producer-advice", hidden: true });
        const actions = h("div", { class: "card-actions" });
        const article = h(
            "article",
            { class: "producer-card", "data-testid": "producer-card", "aria-labelledby": titleId },
            h("div", { class: "producer-head" }, title, node, synthetic, npuWarmup, healthAge, state),
            h("p", { class: "producer-meta" }, metaHead, instance, metaTail),
            url,
            hwBox,
            diagBox,
            counters,
            error,
            advice,
            actions,
        );
        return {
            root: h("li", {}, article),
            article,
            title,
            node,
            synthetic,
            npuWarmup,
            healthAge,
            state,
            metaHead,
            instance,
            metaTail,
            url,
            hwBox,
            hwTopology,
            hwHybrid,
            hwGpus,
            hwResidency,
            hwCaps,
            diagBox,
            counters,
            counterValues: new Map(),
            rateRow,
            rateValue,
            error,
            advice,
            actions,
            actionsKey: "",
            last: null,
        };
    }

    private patch(p: CardParts, m: ProducerCardModel): void {
        const last = p.last;
        if (last && (m.cardVersion !== undefined ? last.cardVersion === m.cardVersion : sameCardModel(last, m))) {
            return;
        }
        p.last = m;
        setAttr(p.article, "data-producer", m.producer);
        setAttr(p.article, "data-state", m.state);
        if (m.nodeId !== null) {
            setAttr(p.article, "data-node", m.nodeId);
            p.node.hidden = false;
            setText(p.node, m.nodeId);
            setAttr(p.node, "title", `Node: ${m.nodeId}`);
        } else {
            p.article.removeAttribute("data-node");
            p.node.hidden = true;
            setText(p.node, "");
            p.node.removeAttribute("title");
        }
        setText(p.title, m.title);
        p.synthetic.hidden = !m.synthetic;
        if (m.npuWarmup) {
            const w = m.npuWarmup;
            p.npuWarmup.hidden = false;
            setText(p.npuWarmup, w.label);
            setAttr(p.npuWarmup, "data-tone", w.tone);
            setAttr(p.npuWarmup, "data-warmup-state", w.state);
            setAttr(p.npuWarmup, "data-warmup-attempted", w.attempted ? "true" : "false");
            if (w.errorCategory) {
                setAttr(p.npuWarmup, "data-warmup-error-category", w.errorCategory);
            } else {
                p.npuWarmup.removeAttribute("data-warmup-error-category");
            }
            if (w.targets.length > 0) {
                setAttr(p.npuWarmup, "data-warmup-targets", w.targets.join(","));
            } else if (w.targetCount !== null) {
                setAttr(p.npuWarmup, "data-warmup-targets", String(w.targetCount));
            } else {
                p.npuWarmup.removeAttribute("data-warmup-targets");
            }
            setAttr(p.npuWarmup, "title", w.detail);
            setAttr(p.npuWarmup, "aria-label", w.detail);
        } else {
            p.npuWarmup.hidden = true;
            setText(p.npuWarmup, "");
            p.npuWarmup.removeAttribute("data-tone");
            p.npuWarmup.removeAttribute("data-warmup-state");
            p.npuWarmup.removeAttribute("data-warmup-attempted");
            p.npuWarmup.removeAttribute("data-warmup-error-category");
            p.npuWarmup.removeAttribute("data-warmup-targets");
            p.npuWarmup.removeAttribute("title");
            p.npuWarmup.removeAttribute("aria-label");
        }
        setText(p.state, m.state);
        const statusTone = m.statusView?.tone ?? STATE_TONE[m.state];
        setAttr(p.state, "data-tone", statusTone);
        setAttr(p.state, "data-status-tone", statusTone);
        if (m.statusView) {
            setAttr(p.state, "data-status-label", m.statusView.label);
            setAttr(p.state, "data-status-detail", m.statusView.detail);
            setAttr(p.state, "title", m.statusView.detail);
            const singleLineDetail = m.statusView.detail.replace(/\n+/g, " · ");
            setAttr(p.state, "aria-label", `${m.state} (${m.statusView.label}): ${singleLineDetail}`);
        } else {
            p.state.removeAttribute("data-status-label");
            p.state.removeAttribute("data-status-detail");
            p.state.removeAttribute("title");
            p.state.removeAttribute("aria-label");
        }
        setText(p.metaHead, `${m.role} · ${m.version} · instance `);
        setText(p.instance, m.instance);
        setText(p.metaTail, ` · ${m.transport}`);
        setText(p.url, m.url);
        setAttr(p.url, "title", m.url);
        this.patchNodeHardware(p, m.nodeHardware);
        this.patchBackendDiagnostics(
            p,
            m.backendDiagnostics,
            m.kvHintInspect ?? null,
            m.w2TierPlan ?? null,
            m.fusedQ8LmHead ?? null,
            m.treeDraftVerify ?? null,
            m.prefixCoalescer ?? null,
            m.backendDiagnosticFusedQ8,
            m.backendDiagnosticTreeDraft,
            m.backendDiagnosticPrefixCoalescer,
            m.backendDiagnosticBatchPlanner,
            m.modelToolPostures,
        );
        for (const [name, value] of m.counters) {
            let dd = p.counterValues.get(name);
            if (!dd) {
                dd = h("dd", { class: "mono producer-counter-value", "data-counter": name });
                p.counters.insertBefore(h("div", {}, h("dt", { text: name }), dd), p.rateRow);
                p.counterValues.set(name, dd);
            }
            setText(dd, value);
        }
        p.error.hidden = !m.lastError;
        setText(p.error, m.lastError ? `Last error: ${m.lastError}` : "");
        p.advice.hidden = !m.advice;
        setText(p.advice, m.advice ?? "");
        const actionsKey = `${m.actions.join(",")}\u0000${m.title}`;
        if (actionsKey !== p.actionsKey) {
            p.actionsKey = actionsKey;
            this.renderActions(p, m);
        }
    }

    private patchBackendDiagnostics(
        p: CardParts,
        rows: readonly [string, string][] | undefined,
        kvHintInspect: KvHintInspectReceipt | null,
        w2TierPlan: W2RepackPlanReceipt | null,
        fusedQ8LmHead: HealthFusedQ8LmHeadDiagnostics | null,
        treeDraftVerify: HealthTreeDraftVerifyDiagnostics | null,
        prefixCoalescer: HealthPrefixCoalescerDiagnostics | null,
        fusedQ8ByRow?: readonly (HealthFusedQ8LmHeadDiagnostics | null)[],
        treeDraftByRow?: readonly (HealthTreeDraftVerifyDiagnostics | null)[],
        prefixCoalescerByRow?: readonly (HealthPrefixCoalescerDiagnostics | null)[],
        batchPlannerByRow?: readonly (HealthBatchPlannerDiagnostics | null)[],
        modelToolPostures?: readonly ModelToolPostureDisplay[],
    ): void {
        if (!rows || rows.length === 0) {
            p.diagBox.hidden = true;
            p.diagBox.replaceChildren();
            return;
        }
        p.diagBox.hidden = false;
        let fusedQ8RowIndex = 0;
        let treeDraftRowIndex = 0;
        let prefixCoalescerRowIndex = 0;
        let specTransitionsRowIndex = 0;
        p.diagBox.replaceChildren(
            ...rows.map(([label, value], rowIdx) => {
                const isW2 = label === "w2_repack" || label.endsWith(" w2_repack");
                const isTree2Lazy = label === "TREE2 lazy" || label.endsWith(" TREE2 lazy");
                const isAccel = label === "acceleration";
                const isPredReprompt = label === "prediction_reprompt";
                const isW2Bundle = label === "w2_bundle";
                const isKvHintInspect = label === "kv_hint_inspect";
                const isW2TierPlan = label === "w2_tier_plan";
                const isFusedQ8 = label === "fused Q8 head" || label.endsWith(" fused Q8 head");
                const isTreeDraftVerify = label === "tree_draft_verify" || label.endsWith(" tree_draft_verify");
                const isPrefixCoalescer = label === "prefix_coalescer" || label.endsWith(" prefix_coalescer");
                const isPlanner = label === "planner" || label.endsWith(" planner");
                const isSpecTransitions = label === "spec transitions" || label.endsWith(" spec transitions");
                const isModelContext = label === "model context";
                const rowBatchPlanner =
                    (isPlanner || isSpecTransitions) && batchPlannerByRow !== undefined
                        ? (batchPlannerByRow[rowIdx] ?? null)
                        : null;
                const rowFusedQ8 = isFusedQ8
                    ? fusedQ8ByRow !== undefined
                        ? (fusedQ8ByRow[rowIdx] ?? null)
                        : fusedQ8RowIndex === 0
                          ? fusedQ8LmHead
                          : null
                    : null;
                const rowTreeDraft = isTreeDraftVerify
                    ? treeDraftByRow !== undefined
                        ? (treeDraftByRow[rowIdx] ?? null)
                        : treeDraftRowIndex === 0
                          ? treeDraftVerify
                          : null
                    : null;
                const rowPrefixCoalescer = isPrefixCoalescer
                    ? prefixCoalescerByRow !== undefined
                        ? (prefixCoalescerByRow[rowIdx] ?? null)
                        : prefixCoalescerRowIndex === 0
                          ? prefixCoalescer
                          : null
                    : null;
                const fusedOrd = isFusedQ8 ? fusedQ8RowIndex++ : -1;
                const treeDraftOrd = isTreeDraftVerify ? treeDraftRowIndex++ : -1;
                const prefixCoalescerOrd = isPrefixCoalescer ? prefixCoalescerRowIndex++ : -1;
                const specTransitionsOrd = isSpecTransitions ? specTransitionsRowIndex++ : -1;
                const testId = isW2
                    ? "producer-w2-repack"
                    : isTree2Lazy
                      ? "producer-tree2-lazy"
                      : isAccel
                        ? "producer-acceleration-status"
                        : isPredReprompt
                          ? "producer-prediction-reprompt"
                          : isW2Bundle
                            ? "producer-w2-bundle"
                            : isKvHintInspect
                              ? "producer-kv-hint-inspect"
                              : isW2TierPlan
                                ? "producer-w2-tier-plan"
                                : isFusedQ8
                                  ? fusedOrd === 0
                                      ? "producer-fused-q8-lm-head"
                                      : `producer-fused-q8-lm-head-${fusedOrd + 1}`
                                  : isTreeDraftVerify
                                    ? treeDraftOrd === 0
                                        ? "producer-tree-draft-verify"
                                        : `producer-tree-draft-verify-${treeDraftOrd + 1}`
                                    : isPrefixCoalescer
                                      ? prefixCoalescerOrd === 0
                                          ? "producer-prefix-coalescer"
                                          : `producer-prefix-coalescer-${prefixCoalescerOrd + 1}`
                                      : isSpecTransitions
                                        ? specTransitionsOrd === 0
                                            ? "producer-spec-transitions"
                                            : `producer-spec-transitions-${specTransitionsOrd + 1}`
                                        : undefined;
                const hasFusedPerPath = Boolean(
                    isFusedQ8 && rowFusedQ8 && rowFusedQ8.topkGumbelCalls !== undefined,
                );
                const hasTreeDraftPills = Boolean(isTreeDraftVerify && rowTreeDraft);
                const hasPrefixCoalescerPills = Boolean(isPrefixCoalescer && rowPrefixCoalescer);
                const hasPlannerCostPills = Boolean(isPlanner && rowBatchPlanner);
                const hasSpecTransitionPills = Boolean(isSpecTransitions && rowBatchPlanner);
                const hasModelPostureFlags = Boolean(
                    isModelContext &&
                        modelToolPostures &&
                        modelToolPostures.some(
                            (entry) =>
                                typeof entry.posture.nativeTools === "boolean" ||
                                typeof entry.posture.backendNativeTools === "boolean" ||
                                typeof entry.posture.serverPromptInjectedTools === "boolean",
                        ),
                );
                const dd = h("dd", {
                    class:
                        isKvHintInspect ||
                        isW2TierPlan ||
                        hasFusedPerPath ||
                        hasTreeDraftPills ||
                        hasPrefixCoalescerPills ||
                        hasPlannerCostPills ||
                        hasSpecTransitionPills ||
                        hasModelPostureFlags
                            ? "mono producer-diag-value producer-diag-structured"
                            : "mono producer-diag-value",
                    "data-diag": label,
                    ...(testId ? { "data-testid": testId } : {}),
                    text: value,
                });
                if (isPlanner && rowBatchPlanner) {
                    const kv: string[] = [];
                    if (rowBatchPlanner.estimatorTotalSamples !== undefined && rowBatchPlanner.estimatorTotalSamples !== null) {
                        kv.push(`total_samples=${rowBatchPlanner.estimatorTotalSamples}`);
                    }
                    if (rowBatchPlanner.estimatorDecodeSamples !== undefined && rowBatchPlanner.estimatorDecodeSamples !== null) {
                        kv.push(`decode_samples=${rowBatchPlanner.estimatorDecodeSamples}`);
                    }
                    if (rowBatchPlanner.estimatorMixedSamples !== undefined && rowBatchPlanner.estimatorMixedSamples !== null) {
                        kv.push(`mixed_samples=${rowBatchPlanner.estimatorMixedSamples}`);
                    }
                    if (rowBatchPlanner.estimatorLastObservedMs !== undefined && rowBatchPlanner.estimatorLastObservedMs !== null) {
                        kv.push(`last_observed_ms=${fmtFixedMs(rowBatchPlanner.estimatorLastObservedMs) ?? "n/a"}`);
                    }
                    const pillNodes: (HTMLElement | string)[] = [];
                    const pushCostPill = (metric: string, rawVal: number | null | undefined, labelPrefix: string, unit: string): void => {
                        if (rawVal === undefined || rawVal === null) {
                            return;
                        }
                        const fmt = fmtMsPerTok(rawVal);
                        kv.push(`${metric.replace(/^estimator_/, "")}=${fmt ?? "n/a"}`);
                        if (pillNodes.length > 0) {
                            pillNodes.push(" ");
                        }
                        pillNodes.push(
                            h("span", {
                                class: "producer-hw-pill mono",
                                "data-testid": "producer-planner-cost-pill",
                                "data-metric": metric,
                                "data-value": fmt ?? "n/a",
                                text: `${labelPrefix} ${fmt !== null ? `${fmt}${unit}` : "n/a"}`,
                            }),
                        );
                    };
                    pushCostPill("estimator_base_ms", rowBatchPlanner.estimatorBaseMs, "base", "ms");
                    pushCostPill(
                        "estimator_ms_per_decode_token",
                        rowBatchPlanner.estimatorMsPerDecodeToken,
                        "dec",
                        "ms/tok",
                    );
                    pushCostPill(
                        "estimator_ms_per_kv_ktoken",
                        rowBatchPlanner.estimatorMsPerKvKtoken,
                        "kv",
                        "ms/ktok",
                    );
                    if (kv.length > 0) {
                        dd.setAttribute("title", `StepCostEstimator: ${kv.join(", ")}`);
                    }
                    if (pillNodes.length > 0) {
                        dd.append(" ", h("div", { class: "producer-diag-pills" }, ...pillNodes));
                    }
                } else if (isSpecTransitions && rowBatchPlanner) {
                    const kv: string[] = [];
                    if (typeof rowBatchPlanner.specPermanentlyDisabled === "boolean") {
                        kv.push(`permanently_disabled=${rowBatchPlanner.specPermanentlyDisabled}`);
                    }
                    if (
                        rowBatchPlanner.specPermanentlyDisabledSlots !== undefined &&
                        rowBatchPlanner.specPermanentlyDisabledSlots !== null
                    ) {
                        kv.push(`permanently_disabled_slots=${rowBatchPlanner.specPermanentlyDisabledSlots}`);
                    }
                    if (rowBatchPlanner.specBatchSuspends !== undefined && rowBatchPlanner.specBatchSuspends !== null) {
                        kv.push(`batch_suspends=${rowBatchPlanner.specBatchSuspends}`);
                    }
                    if (rowBatchPlanner.specReactivationCount !== undefined && rowBatchPlanner.specReactivationCount !== null) {
                        kv.push(`reactivations=${rowBatchPlanner.specReactivationCount}`);
                    }
                    if (
                        rowBatchPlanner.specLowConcurrencySteps !== undefined &&
                        rowBatchPlanner.specLowConcurrencySteps !== null
                    ) {
                        kv.push(`low_concurrency_steps=${rowBatchPlanner.specLowConcurrencySteps}`);
                    }
                    if (rowBatchPlanner.specLastSuspendReason !== undefined && rowBatchPlanner.specLastSuspendReason !== null) {
                        kv.push(`last_suspend_reason=${rowBatchPlanner.specLastSuspendReason}`);
                    }
                    if (kv.length > 0) {
                        dd.setAttribute("title", `SpeculationTransitionState: ${kv.join(", ")}`);
                    }
                    const status = specTransitionStatus(rowBatchPlanner);
                    const pillNodes: (HTMLElement | string)[] = [
                        h("span", {
                            class: "producer-hw-pill producer-diag-badge",
                            "data-testid": "producer-spec-status-badge",
                            "data-tone": status.badgeTone,
                            "data-disabled": String(status.isPermDisabled),
                            text: status.badgeText,
                        }),
                    ];
                    if (
                        rowBatchPlanner.specLastSuspendReason !== undefined &&
                        rowBatchPlanner.specLastSuspendReason !== null &&
                        rowBatchPlanner.specLastSuspendReason !== "none"
                    ) {
                        pillNodes.push(
                            " ",
                            h("span", {
                                class: "producer-hw-pill mono",
                                "data-testid": "producer-spec-suspend-reason",
                                text: `reason=${rowBatchPlanner.specLastSuspendReason}`,
                            }),
                        );
                    }
                    dd.append(" ", h("div", { class: "producer-diag-pills" }, ...pillNodes));
                }
                if (isModelContext && modelToolPostures && modelToolPostures.length > 0) {
                    const tooltipLines = modelToolPostures.map((entry) => {
                        const p = entry.posture;
                        const kv: string[] = [`mode=${p.mode}`];
                        if (typeof p.nativeTools === "boolean") {
                            kv.push(`native_tools=${p.nativeTools}`);
                        }
                        if (typeof p.backendNativeTools === "boolean") {
                            kv.push(`backend_native_tools=${p.backendNativeTools}`);
                        }
                        if (typeof p.serverPromptInjectedTools === "boolean") {
                            kv.push(`server_prompt_injected_tools=${p.serverPromptInjectedTools}`);
                        }
                        if (typeof p.structuredGrammar === "boolean") {
                            kv.push(`structured_grammar=${p.structuredGrammar}`);
                        }
                        return `${entry.id}: ${kv.join(", ")}`;
                    });
                    dd.setAttribute("title", tooltipLines.join(" | "));
                    if (hasModelPostureFlags) {
                        const pillNodes: (HTMLElement | string)[] = [];
                        const showModelPrefix = modelToolPostures.length > 1;
                        for (const entry of modelToolPostures) {
                            const p = entry.posture;
                            const prefix = showModelPrefix ? `${entry.id} ` : "";
                            const flags: readonly [string, string, boolean | undefined][] = [
                                ["native_tools", "native", p.nativeTools],
                                ["backend_native_tools", "backend_native", p.backendNativeTools],
                                ["server_prompt_injected_tools", "prompt_injected", p.serverPromptInjectedTools],
                            ];
                            for (const [flagKey, flagLabel, flagVal] of flags) {
                                if (typeof flagVal !== "boolean") {
                                    continue;
                                }
                                if (pillNodes.length > 0) {
                                    pillNodes.push(" ");
                                }
                                pillNodes.push(
                                    h("span", {
                                        class: "producer-hw-pill mono",
                                        "data-testid": "producer-tool-posture-flag",
                                        "data-model": entry.id,
                                        "data-flag": flagKey,
                                        "data-value": String(flagVal),
                                        text: `${prefix}${flagLabel}=${flagVal ? "on" : "off"}`,
                                    }),
                                );
                            }
                        }
                        dd.append(
                            " ",
                            h(
                                "div",
                                { class: "producer-diag-pills", "data-testid": "producer-tool-posture-flags" },
                                ...pillNodes,
                            ),
                        );
                    }
                }
                if (isFusedQ8 && rowFusedQ8 && rowFusedQ8.topkGumbelCalls !== undefined) {
                    const pillSuffix = fusedOrd === 0 ? "" : `-${fusedOrd + 1}`;
                    const pills = h(
                        "div",
                        { class: "producer-diag-pills" },
                        h("span", {
                            class: "producer-hw-pill mono",
                            "data-testid": `producer-fused-q8-gumbel${pillSuffix}`,
                            text: `Gumbel ${rowFusedQ8.topkGumbelHits}/${rowFusedQ8.topkGumbelCalls} hits (${rowFusedQ8.topkGumbelFallbacks} fallbacks)`,
                        }),
                        " ",
                        h("span", {
                            class: "producer-hw-pill mono",
                            "data-testid": `producer-fused-q8-wave15i${pillSuffix}`,
                            text: `W15I ${rowFusedQ8.wave15iHits}/${rowFusedQ8.wave15iCalls} hits (${rowFusedQ8.wave15iFallbacks} fallbacks)`,
                        }),
                    );
                    dd.append(" ", pills);
                } else if (isPrefixCoalescer && rowPrefixCoalescer) {
                    const pillNodes: (HTMLElement | string)[] = [];
                    const pushPill = (text: string): void => {
                        if (pillNodes.length > 0) {
                            pillNodes.push(" ");
                        }
                        pillNodes.push(h("span", { class: "producer-hw-pill mono", text }));
                    };
                    if (
                        rowPrefixCoalescer.hasRoleBreakdown &&
                        rowPrefixCoalescer.activeSlots !== null &&
                        rowPrefixCoalescer.producerSlots !== null &&
                        rowPrefixCoalescer.heldFollowerSlots !== null
                    ) {
                        pushPill(`${rowPrefixCoalescer.activeSlots} active slots`);
                        pushPill(`${rowPrefixCoalescer.producerSlots} producer`);
                        pushPill(`${rowPrefixCoalescer.heldFollowerSlots} held`);
                    } else if (rowPrefixCoalescer.activeSlots !== null) {
                        pushPill(`${rowPrefixCoalescer.activeSlots} active slots`);
                    }
                    pushPill(`${rowPrefixCoalescer.coalesceFallbacksTimeout} timeout fb`);
                    pushPill(`${rowPrefixCoalescer.coalesceFallbacksProducerFailed} prod-fail fb`);
                    dd.append(" ", h("div", { class: "producer-diag-pills" }, ...pillNodes));
                } else if (isTreeDraftVerify && rowTreeDraft) {
                    const pills = h(
                        "div",
                        { class: "producer-diag-pills" },
                        h("span", {
                            class: "producer-hw-pill mono",
                            text: `${rowTreeDraft.acceptedDraws} accepted`,
                        }),
                        " ",
                        h("span", {
                            class: "producer-hw-pill mono",
                            text: `${rowTreeDraft.resampledDraws} resampled`,
                        }),
                        " ",
                        h("span", {
                            class: "producer-hw-pill mono",
                            text: `${rowTreeDraft.totalAttempts} attempts`,
                        }),
                        " ",
                        h("span", {
                            class: "producer-hw-pill mono",
                            text: `${rowTreeDraft.invalidFallbacks} fallbacks`,
                        }),
                    );
                    dd.append(" ", pills);
                } else if (isKvHintInspect && kvHintInspect) {
                    const residency = kvHintInspect.found ? "found" : "miss";
                    const pills = h(
                        "div",
                        { class: "producer-diag-pills" },
                        h("span", {
                            class: "producer-hw-pill producer-diag-badge",
                            "data-testid": "producer-kv-hint-residency-badge",
                            "data-residency": residency,
                            "data-tone": kvHintInspect.found ? "ok" : "warn",
                            text: residency,
                        }),
                        " ",
                        h("span", { class: "producer-hw-pill mono", text: `DFT ${kvHintInspect.dftStateBlobBytes} B` }),
                        " ",
                        h("span", { class: "producer-hw-pill mono", text: `MTP ${kvHintInspect.mtpPendingHLen}` }),
                        " ",
                        h("span", {
                            class: "producer-hw-pill",
                            text: kvHintInspect.softLeaseActive ? "soft-lease active" : "no soft-lease",
                        }),
                        " ",
                        h("span", {
                            class: "producer-hw-pill mono",
                            text: `pins ${kvHintInspect.pinCount}/${kvHintInspect.pinnedEntries}`,
                        }),
                    );
                    dd.append(" ", pills);
                } else if (isW2TierPlan && w2TierPlan) {
                    const isProtected = w2TierPlan.trainingActive === true;
                    const isAuxEligible =
                        !isProtected &&
                        w2TierPlan.executionTier === "IGPU_RDNA2_AUX" &&
                        w2TierPlan.meets2048Floor &&
                        w2TierPlan.igpuIsolatedVerified;
                    const isCpuPreferred =
                        !isProtected &&
                        w2TierPlan.executionTier === "CPU_CCD1_AVX2" &&
                        w2TierPlan.meets2048Floor &&
                        w2TierPlan.igpuIsolatedVerified;
                    const isolationState = isProtected
                        ? "protected"
                        : isAuxEligible
                          ? "aux-eligible"
                          : isCpuPreferred
                            ? "cpu-preferred"
                            : "cpu-only";
                    const isolationLabel = isProtected
                        ? "0.0 MiB GPU protected"
                        : isAuxEligible
                          ? "aux-eligible"
                          : isCpuPreferred
                            ? "CCD1 faster (CPU)"
                            : "CPU fallback";
                    const isolationTone = isProtected ? "warn" : isAuxEligible ? "ok" : "idle";
                    const floorText = w2TierPlan.meets2048Floor ? ">= 2,048 floor" : "< 2,048 floor";
                    const pills = h(
                        "div",
                        { class: "producer-diag-pills" },
                        h("span", {
                            class: "producer-hw-pill producer-diag-badge",
                            "data-testid": "producer-w2-isolation-badge",
                            "data-isolation": isolationState,
                            "data-tone": isolationTone,
                            text: isolationLabel,
                        }),
                        " ",
                        h("span", { class: "producer-hw-pill mono", text: w2TierPlan.executionTier }),
                        " ",
                        h("span", {
                            class: "producer-hw-pill mono",
                            text: `${w2TierPlan.format} · ${w2TierPlan.blocks} blk · ${w2TierPlan.had32Groups.toLocaleString("en-US")} Had32 (${floorText})`,
                        }),
                        " ",
                        h("span", {
                            class: "producer-hw-pill mono",
                            text: `CCD1 ${w2TierPlan.estimatedCcd1Us}µs / iGPU ${w2TierPlan.estimatedIgpuUs}µs`,
                        }),
                    );
                    dd.append(" ", pills);
                }
                return h(
                    "div",
                    { class: "producer-diag-item" },
                    h("dt", { text: label }),
                    dd,
                );
            }),
        );
    }

    private patchNodeHardware(p: CardParts, hw: ProducerNodeSummary | null): void {
        if (!hw) {
            p.hwBox.hidden = true;
            p.hwGpus.replaceChildren();
            p.hwCaps.replaceChildren();
            return;
        }
        p.hwBox.hidden = false;
        setAttr(p.hwBox, "data-source", hw.source);
        setText(p.hwTopology, hw.topologyLabel);
        p.hwHybrid.hidden = !hw.hybridPoolAvailable;
        if (hw.hybridPoolAvailable) {
            const devTip = hw.llamaArgDevice ?? hw.recommendedDevices.join(",");
            setAttr(p.hwHybrid, "title", devTip ? `Hybrid discrete + UMA Vulkan pool (${devTip})` : "Hybrid discrete + UMA Vulkan pool available");
        } else {
            p.hwHybrid.removeAttribute("title");
        }

        const shownGpus = hw.gpus.slice(0, MAX_INLINE_GPUS);
        const gpuItems = shownGpus.map((gpu) => {
            const clsTag = gpu.gpuClass === "integrated-uma" ? "UMA" : gpu.gpuClass === "discrete" ? "dGPU" : "GPU";
            const vramText =
                gpu.effectiveVramMib !== null
                    ? gpu.effectiveFreeVramMib !== null && gpu.effectiveFreeVramMib <= gpu.effectiveVramMib
                        ? `${formatMib(gpu.effectiveFreeVramMib)} free / ${formatMib(gpu.effectiveVramMib)}`
                        : formatMib(gpu.effectiveVramMib)
                    : gpu.dedicatedTotalMib !== null
                      ? formatMib(gpu.dedicatedTotalMib)
                      : null;
            const tipParts = [gpu.name, gpu.id, clsTag];
            if (gpu.backendHint) {
                tipParts.push(gpu.backendHint);
            }
            if (gpu.gpuClass === "integrated-uma" && gpu.dedicatedTotalMib !== null && gpu.sharedTotalMib !== null) {
                tipParts.push(`${formatMib(gpu.dedicatedTotalMib)} carveout + ${formatMib(gpu.sharedTotalMib)} shared`);
            } else if (vramText) {
                tipParts.push(vramText);
            }
            return h(
                "li",
                { class: "producer-hw-gpu", "data-gpu-class": gpu.gpuClass, title: tipParts.join(" · ") },
                h("span", { class: "producer-hw-gpu-name", text: gpu.name }),
                h("span", { class: `producer-hw-pill producer-hw-class-${gpu.gpuClass}`, text: clsTag }),
                gpu.backendHint ? h("span", { class: "producer-hw-pill mono", text: gpu.backendHint }) : null,
                vramText ? h("span", { class: "producer-hw-vram mono", text: vramText }) : null,
            );
        });
        if (hw.gpus.length > MAX_INLINE_GPUS) {
            gpuItems.push(h("li", { class: "producer-hw-more muted", text: `+${hw.gpus.length - MAX_INLINE_GPUS} more GPUs` }));
        }
        p.hwGpus.hidden = gpuItems.length === 0;
        p.hwGpus.replaceChildren(...gpuItems);

        p.hwResidency.hidden = !hw.residencyLabel;
        setText(p.hwResidency, hw.residencyLabel ?? "");
        if (hw.modelNames.length > 0) {
            setAttr(p.hwResidency, "title", `Models: ${hw.modelNames.slice(0, 8).join(", ")}${hw.modelNames.length > 8 ? ` (+${hw.modelNames.length - 8} more)` : ""}`);
        } else {
            p.hwResidency.removeAttribute("title");
        }

        const shownCaps = hw.activeCapabilities.slice(0, MAX_INLINE_CAPS);
        p.hwCaps.hidden = shownCaps.length === 0;
        if (shownCaps.length > 0) {
            const capEls = shownCaps.map((cap) => h("span", { class: "producer-hw-pill mono", text: cap }));
            if (hw.activeCapabilities.length > MAX_INLINE_CAPS) {
                capEls.push(h("span", { class: "producer-hw-pill", text: `+${hw.activeCapabilities.length - MAX_INLINE_CAPS}` }));
            }
            p.hwCaps.replaceChildren(...capEls);
        } else {
            p.hwCaps.replaceChildren();
        }
    }

    private patchHealthAge(p: CardParts, receivedAtMs: number | null, now: number): void {
        if (typeof receivedAtMs === "number" && Number.isFinite(receivedAtMs)) {
            const ageText = formatRelativeAge(Math.max(0, now - receivedAtMs));
            p.healthAge.hidden = false;
            setText(p.healthAge, `health ${ageText}`);
            setAttr(p.healthAge, "data-received-at-ms", String(receivedAtMs));
            setAttr(p.healthAge, "title", `Health snapshot received ${ageText}`);
            return;
        }
        p.healthAge.hidden = true;
        setText(p.healthAge, "");
        p.healthAge.removeAttribute("data-received-at-ms");
        p.healthAge.removeAttribute("title");
    }

    private patchRate(p: CardParts, state: ProducerState, rate: EventRateSnapshot | null): void {
        const visible = state === "live" && rate !== null;
        p.rateRow.hidden = !visible;
        if (!visible) {
            setAttr(p.rateValue, "data-active", "false");
            p.rateValue.removeAttribute("title");
            return;
        }
        setText(p.rateValue, formatEventRate(rate));
        setAttr(p.rateValue, "data-active", rate.active ? "true" : "false");
        const detail =
            rate.lastEventAgeMs !== null
                ? `${formatRateNumber(rate.eventsPerSec)} events/s over the last 5s (last event ${formatRelativeAge(rate.lastEventAgeMs)})`
                : `${formatRateNumber(rate.eventsPerSec)} events/s over the last 5s (waiting for events)`;
        setAttr(p.rateValue, "title", detail);
    }

    private syncRateTimer(hasLive: boolean): void {
        if (hasLive && this.rateTimer === null) {
            this.rateTimer = setInterval(() => this.refreshRates(), RATE_REFRESH_MS);
            (this.rateTimer as unknown as { unref?: () => void }).unref?.();
        } else if (!hasLive && this.rateTimer !== null) {
            clearInterval(this.rateTimer);
            this.rateTimer = null;
        }
    }

    private refreshRates(): void {
        const now = this.now();
        let hasLive = false;
        for (const [id, parts] of this.cards) {
            if (parts.last?.state === "live") {
                hasLive = true;
                this.patchHealthAge(parts, parts.last.healthReceivedAtMs ?? null, now);
                this.patchRate(parts, "live", this.rateTracker.snapshot(id, now));
            }
        }
        if (!hasLive) {
            this.syncRateTimer(false);
        }
    }

    private renderActions(p: CardParts, m: ProducerCardModel): void {
        const focused = p.actions.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.action : undefined;
        const buttons = m.actions.map((action) => {
            const btn = h("button", {
                type: "button",
                class: "small",
                "data-action": action,
                text: ACTION_TEXT[action],
                "aria-label": `${ACTION_TEXT[action]} ${m.title}`,
            });
            btn.addEventListener("click", () => {
                if (action === "disconnect") {
                    this.callbacks.onDisconnect(m.id);
                } else if (action === "reconnect") {
                    this.callbacks.onReconnect(m.id);
                } else if (action === "edit") {
                    this.callbacks.onEdit(m.id);
                } else {
                    this.callbacks.onRemove(m.id);
                }
            });
            return btn;
        });
        p.actions.replaceChildren(...buttons);
        if (focused !== undefined) {
            (buttons.find((b) => b.dataset.action === focused) ?? buttons[0])?.focus();
        }
    }
}
