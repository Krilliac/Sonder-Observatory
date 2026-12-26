/**
 * Bounded, privacy-safe parsers, state aggregation, and readouts for:
 * 1. Wave-6/7 Shared-Prefix Multi-Agent GQA KV-Read Decode Coalescing telemetry
 *    (`shared_prefix_tokens`, `coalesced_agents`, `kv_bytes_saved`,
 *    `coalesced_steps`, `kv_token_reads_saved`, `kv_tile_quant` incl. `KVarN-Q8_0`),
 * 2. Optional per-token Bifocal / CPLM pointer copy-gate attribution
 *    (`cplm_copy_gate` in `[0, 1]`, pure float scalar — zero raw text or token IDs).
 *
 * Every untrusted object read uses `Object.hasOwn` and null-prototype maps so
 * prototype keys (`__proto__`, `constructor`, `prototype`) and non-finite /
 * out-of-bounds numbers (`NaN`, `±Infinity`, negatives, overflows) never leak.
 */
import type { ObservatoryEvent } from "../protocol/events";

export const MAX_COPY_GATE_OVERSHOOT = 1 + 1e-6;
export const MAX_COALESCED_AGENTS = 4_096;
export const MAX_SHARED_PREFIX_TOKENS = 16_777_216;
export const MAX_KV_BYTES_SAVED = Number.MAX_SAFE_INTEGER;
export const MAX_KV_TILE_QUANT_LENGTH = 32;
const MAX_TRACKED_MODELS_PER_STREAM = 64;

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

function boundedNonNegInt(value: unknown, max: number): number | null {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max) {
        return null;
    }
    return value === 0 ? 0 : value;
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

/** Reads `attributes.cplm_copy_gate` from a token or sampling-candidates event, or null. */
export function eventCopyGate(event: Pick<ObservatoryEvent, "event_type" | "attributes">): number | null {
    if (event.event_type !== "inference.token.generated" && event.event_type !== "inference.sampling.candidates") {
        return null;
    }
    if (!isPlainRecord(event.attributes)) {
        return null;
    }
    return readCopyGate(ownProp(event.attributes, "cplm_copy_gate"));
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
    coalescedAgents: number | null;
    sharedPrefixTokens: number | null;
    kvBytesSaved: number | null;
    coalescedSteps: number | null;
    kvTokenReadsSaved: number | null;
    kvTileQuant: KvTileQuant | null;
}

/** Aggregated shared-prefix KV decode coalescing summary for one producer KV pool. */
export interface KvSharedPrefixStats {
    /** Latest non-zero coalesced agent count (or 0 if only byte savings were reported). */
    coalescedAgents: number;
    /** Peak coalesced agent count observed across coalesced decode steps/gauges. */
    peakCoalescedAgents: number;
    /** Latest shared prefix length in tokens (null when not reported). */
    sharedPrefixTokens: number | null;
    /** Cumulative KV bandwidth bytes saved by single-read shared-prefix GQA coalescing. */
    kvBytesSaved: number;
    /** Cumulative fused decode steps (0 when not reported). */
    coalescedSteps: number;
    /** Cumulative KV token reads saved (0 when not reported). */
    kvTokenReadsSaved: number;
    /** Bounded tile quantization mode (e.g. `KVarN-Q8_0`), null when not reported. */
    kvTileQuant: KvTileQuant | null;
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
        pickField(attributes, nested, "coalesced_agents", "fused_decode_agents"),
        MAX_COALESCED_AGENTS,
    );
    const sharedPrefixTokens = boundedNonNegInt(
        pickField(attributes, nested, "shared_prefix_tokens", "shared_prefix_len"),
        MAX_SHARED_PREFIX_TOKENS,
    );
    const kvBytesSaved = boundedNonNegInt(
        pickField(attributes, nested, "kv_bytes_saved"),
        MAX_KV_BYTES_SAVED,
    );
    const coalescedSteps = boundedNonNegInt(
        pickField(attributes, nested, "coalesced_steps", "fused_decode_steps"),
        Number.MAX_SAFE_INTEGER,
    );
    const kvTokenReadsSaved = boundedNonNegInt(
        pickField(attributes, nested, "kv_token_reads_saved"),
        Number.MAX_SAFE_INTEGER,
    );
    const kvTileQuant = readKvTileQuant(pickField(attributes, nested, "kv_tile_quant"));

    if (
        coalescedAgents === null &&
        sharedPrefixTokens === null &&
        kvBytesSaved === null &&
        coalescedSteps === null &&
        kvTokenReadsSaved === null &&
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
    };
}

/** Reads active (`coalesced_agents > 0` or `kv_bytes_saved > 0`) shared-prefix stats from a single event, or null. */
export function activeEventSharedPrefix(event: Pick<ObservatoryEvent, "event_type" | "attributes">): KvSharedPrefixStats | null {
    if (!isSharedPrefixEventType(event.event_type)) {
        return null;
    }
    const r = readSharedPrefixReport(event.attributes);
    if (!r) {
        return null;
    }
    const agents = r.coalescedAgents ?? 0;
    const bytes = r.kvBytesSaved ?? 0;
    if (agents <= 0 && bytes <= 0) {
        return null;
    }
    return {
        coalescedAgents: agents,
        peakCoalescedAgents: agents,
        sharedPrefixTokens: r.sharedPrefixTokens,
        kvBytesSaved: bytes,
        coalescedSteps: r.coalescedSteps ?? 0,
        kvTokenReadsSaved: r.kvTokenReadsSaved ?? 0,
        kvTileQuant: r.kvTileQuant,
    };
}

interface ModelGaugeEntry {
    model: string | null;
    coalescedAgents: number;
    peakCoalescedAgents: number;
    sharedPrefixTokens: number | null;
    kvBytesSaved: number;
    coalescedSteps: number;
    kvTokenReadsSaved: number;
    kvTileQuant: KvTileQuant | null;
}

/**
 * Bounded per-stream aggregator for shared-prefix KV decode coalescing telemetry.
 * - Gauge events (`kv.usage`, `kv.sequence.usage`, or `attributes.cumulative === true`)
 *   replace the latest gauge for their `model_id` (and reset on `kv.pool.configured` / `model.unload`).
 * - Transition / step / batch events (`inference.decode.*`, `scheduler.batch.*`,
 *   `kv.reused`, `kv.allocated`, `kv.shared_prefix`, `kv.coalesced`, `request.completed`)
 *   accumulate byte/step/read deltas safely up to `Number.MAX_SAFE_INTEGER`.
 * - Final bytes/steps/reads take `Math.max(gaugeSum, deltaSum)` so streams emitting
 *   both per-batch events and periodic cumulative gauges never double-count.
 */
export class SharedPrefixStreamState {
    private readonly gauges = new Map<string, ModelGaugeEntry>();
    private deltaBytesSaved = 0;
    private deltaSteps = 0;
    private deltaTokenReadsSaved = 0;
    private latestDeltaAgents = 0;
    private peakDeltaAgents = 0;
    private latestDeltaPrefixTokens: number | null = null;
    private latestDeltaTileQuant: KvTileQuant | null = null;

    private modelKey(attributes: Record<string, unknown>): string {
        const raw = ownProp(attributes, "model_id");
        if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) {
            return String(raw);
        }
        if (typeof raw === "string" && raw.length > 0 && raw.length <= 64) {
            return raw;
        }
        return "-";
    }

    private modelName(attributes: Record<string, unknown>): string | null {
        const m = ownProp(attributes, "model");
        return typeof m === "string" && m.length > 0 && m.length <= 256 ? m : null;
    }

    resetModelById(attributes: unknown): void {
        if (!isPlainRecord(attributes)) {
            return;
        }
        this.gauges.delete(this.modelKey(attributes));
        const name = this.modelName(attributes);
        if (name !== null) {
            for (const [k, entry] of this.gauges) {
                if (entry.model === name) {
                    this.gauges.delete(k);
                }
            }
        }
    }

    unloadModelByName(modelName: string | null): void {
        if (!modelName) {
            return;
        }
        for (const [k, entry] of this.gauges) {
            if (entry.model === modelName) {
                this.gauges.delete(k);
            }
        }
    }

    /** Ingests one event; returns true when active coalescing (`coalesced_agents > 0 || kv_bytes_saved > 0`) was observed. */
    note(event: ObservatoryEvent): boolean {
        const t = event.event_type;
        if (!isSharedPrefixEventType(t) || !isPlainRecord(event.attributes)) {
            return false;
        }
        const report = readSharedPrefixReport(event.attributes);
        if (!report) {
            return false;
        }
        const isGauge =
            t === "kv.usage" ||
            t === "kv.sequence.usage" ||
            t === "kv.pool.configured" ||
            ownProp(event.attributes, "cumulative") === true;

        if (isGauge) {
            const key = this.modelKey(event.attributes);
            let entry = this.gauges.get(key);
            if (!entry) {
                if (this.gauges.size >= MAX_TRACKED_MODELS_PER_STREAM) {
                    const oldest = this.gauges.keys().next().value;
                    if (oldest !== undefined) {
                        this.gauges.delete(oldest);
                    }
                }
                entry = {
                    model: this.modelName(event.attributes),
                    coalescedAgents: 0,
                    peakCoalescedAgents: 0,
                    sharedPrefixTokens: null,
                    kvBytesSaved: 0,
                    coalescedSteps: 0,
                    kvTokenReadsSaved: 0,
                    kvTileQuant: null,
                };
                this.gauges.set(key, entry);
            } else {
                entry.model = this.modelName(event.attributes) ?? entry.model;
            }
            if (report.coalescedAgents !== null) {
                entry.coalescedAgents = report.coalescedAgents;
                if (report.coalescedAgents > entry.peakCoalescedAgents) {
                    entry.peakCoalescedAgents = report.coalescedAgents;
                }
            }
            if (report.sharedPrefixTokens !== null) {
                entry.sharedPrefixTokens = report.sharedPrefixTokens;
            }
            if (report.kvBytesSaved !== null) {
                entry.kvBytesSaved = report.kvBytesSaved;
            }
            if (report.coalescedSteps !== null) {
                entry.coalescedSteps = report.coalescedSteps;
            }
            if (report.kvTokenReadsSaved !== null) {
                entry.kvTokenReadsSaved = report.kvTokenReadsSaved;
            }
            if (report.kvTileQuant !== null) {
                entry.kvTileQuant = report.kvTileQuant;
            }
        } else {
            if (report.coalescedAgents !== null && report.coalescedAgents > 0) {
                this.latestDeltaAgents = report.coalescedAgents;
                if (report.coalescedAgents > this.peakDeltaAgents) {
                    this.peakDeltaAgents = report.coalescedAgents;
                }
            }
            if (report.sharedPrefixTokens !== null) {
                this.latestDeltaPrefixTokens = report.sharedPrefixTokens;
            }
            if (report.kvBytesSaved !== null) {
                this.deltaBytesSaved = clampedSafeAdd(this.deltaBytesSaved, report.kvBytesSaved);
            }
            if (report.coalescedSteps !== null) {
                this.deltaSteps = clampedSafeAdd(this.deltaSteps, report.coalescedSteps);
            }
            if (report.kvTokenReadsSaved !== null) {
                this.deltaTokenReadsSaved = clampedSafeAdd(this.deltaTokenReadsSaved, report.kvTokenReadsSaved);
            }
            if (report.kvTileQuant !== null) {
                this.latestDeltaTileQuant = report.kvTileQuant;
            }
        }
        return (report.coalescedAgents ?? 0) > 0 || (report.kvBytesSaved ?? 0) > 0;
    }

    /** Produces the bounded summary, or `null` when neither `coalescedAgents > 0` nor `kvBytesSaved > 0`. */
    summary(): KvSharedPrefixStats | null {
        let gaugeAgents = 0;
        let gaugePeakAgents = 0;
        let gaugeBytes = 0;
        let gaugeSteps = 0;
        let gaugeReads = 0;
        let gaugePrefixTokens: number | null = null;
        let gaugeTileQuant: KvTileQuant | null = null;

        for (const g of this.gauges.values()) {
            gaugeAgents = clampedSafeAdd(gaugeAgents, g.coalescedAgents);
            gaugePeakAgents = clampedSafeAdd(gaugePeakAgents, g.peakCoalescedAgents);
            gaugeBytes = clampedSafeAdd(gaugeBytes, g.kvBytesSaved);
            gaugeSteps = clampedSafeAdd(gaugeSteps, g.coalescedSteps);
            gaugeReads = clampedSafeAdd(gaugeReads, g.kvTokenReadsSaved);
            if (g.sharedPrefixTokens !== null) {
                gaugePrefixTokens = gaugePrefixTokens === null ? g.sharedPrefixTokens : Math.max(gaugePrefixTokens, g.sharedPrefixTokens);
            }
            if (g.kvTileQuant !== null) {
                gaugeTileQuant = g.kvTileQuant;
            }
        }

        const coalescedAgents = Math.min(
            MAX_COALESCED_AGENTS,
            gaugeAgents > 0 ? gaugeAgents : this.latestDeltaAgents,
        );
        const peakCoalescedAgents = Math.min(
            MAX_COALESCED_AGENTS,
            Math.max(gaugePeakAgents, this.peakDeltaAgents, coalescedAgents),
        );
        const kvBytesSaved = Math.max(gaugeBytes, this.deltaBytesSaved);
        if (coalescedAgents <= 0 && kvBytesSaved <= 0) {
            return null;
        }
        return {
            coalescedAgents,
            peakCoalescedAgents,
            sharedPrefixTokens: gaugePrefixTokens ?? this.latestDeltaPrefixTokens,
            kvBytesSaved,
            coalescedSteps: Math.max(gaugeSteps, this.deltaSteps),
            kvTokenReadsSaved: Math.max(gaugeReads, this.deltaTokenReadsSaved),
            kvTileQuant: gaugeTileQuant ?? this.latestDeltaTileQuant,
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
    if (stats.kvBytesSaved > 0) {
        parts.push(`${fmtCompactBytes(stats.kvBytesSaved)} KV saved`);
    }
    if (stats.coalescedSteps > 0) {
        parts.push(`${stats.coalescedSteps} ${stats.coalescedSteps === 1 ? "step" : "steps"}`);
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
