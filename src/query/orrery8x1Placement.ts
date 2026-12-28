/**
 * Orrery-MoE-8x1 allocation estimates from the Wave-28 deployment matrix.
 * Pure metadata calculations for one slot, F16 KV, and 128-token batch/ubatch.
 * Estimates include runtime reserves and cold-load host copies. They do not
 * measure allocator usage or predict ClassLRU hit rates.
 */
export const ORRERY_8X1_TIERS = ["BF16", "Q8_0", "Q4_K_M", "Had32-Q4_0", "Q4_0+PQ2_0"] as const;
export const ORRERY_8X1_CONTEXTS = [4096, 16384, 32768] as const;

export type Orrery8x1Tier = typeof ORRERY_8X1_TIERS[number];
export type Orrery8x1Context = typeof ORRERY_8X1_CONTEXTS[number];
export type Orrery8x1Placement = "full" | "hybrid";

export interface Orrery8x1BudgetOptions {
    gpuBudgetGiB?: number;
    physicalRamGiB?: number;
    commitLimitGiB?: number;
    /** The smaller of currently free physical RAM and commit headroom. */
    hostHeadroomMiB?: number;
}

export interface Orrery8x1BudgetBadge {
    status: "ok" | "over-budget";
    estimatedBytes: number;
    budgetBytes: number;
    marginBytes: number;
    text: string;
}

export interface Orrery8x1PlacementPlan {
    tier: Orrery8x1Tier;
    context: Orrery8x1Context;
    placement: Orrery8x1Placement;
    gpuWeightBytes: number;
    kvBytes: number;
    gpuReserveBytes: number;
    cacheMiB: number;
    hybridCacheMiB: number;
    /** A hybrid-placement recommendation, including for a full-placement row. */
    cacheRecommendation: string;
    vramBytes: number;
    hostBackingBytes: number;
    hostColdImageBytes: number;
    hostSidecarBytes: number;
    hostSteadyBytes: number;
    hostPeakBytes: number;
    physicalRamBytes: number;
    commitLimitBytes: number;
    hostBudgetBytes: number;
    vramBadge: Orrery8x1BudgetBadge;
    commitBadge: Orrery8x1BudgetBadge;
    fits: boolean;
    modeledOnly: boolean;
    notes: readonly string[];
}

export interface ClassLruCacheBadge {
    status: "ok" | "unknown";
    hits: number | null;
    requests: number | null;
    hitRate: number | null;
    text: string;
}

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
const GPU_RESERVE_BYTES = 1280 * MIB;
const HOST_RESERVE_BYTES = 4 * GIB;
// Two 64 MiB turnkey file copies plus two 16 MiB decoded lexical copies.
const HOST_SIDECAR_BYTES = 160 * MIB;
const GGUF_HEADER_RESERVE_BYTES = 8 * MIB;
const TENSOR_ALIGNMENT_PADDING_BYTES = 532;

interface TierBytes {
    payload: number;
    routed: number;
    embedding: number;
    hybridCacheMiB: number;
    modeledOnly: boolean;
}

// Wave-28 lane08 weight_budget(BASE, ..., amplified_v_layers=all upper V).
// PQ2 backing uses Q4_0 hot-cache byte width, yielding the same 768 MiB pool.
const TIER_BYTES: Readonly<Record<Orrery8x1Tier, Readonly<TierBytes>>> = {
    BF16: { payload: 13012398796, routed: 11072962560, embedding: 134217728, hybridCacheMiB: 2688, modeledOnly: false },
    Q8_0: { payload: 6914601676, routed: 5882511360, embedding: 71303168, hybridCacheMiB: 1408, modeledOnly: false },
    Q4_K_M: { payload: 3978310348, routed: 3352166400, embedding: 55050240, hybridCacheMiB: 832, modeledOnly: false },
    "Had32-Q4_0": { payload: 3672404684, routed: 3114270720, embedding: 37748736, hybridCacheMiB: 768, modeledOnly: true },
    "Q4_0+PQ2_0": { payload: 2028761804, routed: 1470627840, embedding: 37748736, hybridCacheMiB: 768, modeledOnly: true },
};

function capacityBytes(value: number, unit: number, label: string): number {
    if (!Number.isFinite(value) || value < 0) {
        throw new RangeError(`${label} must be a nonnegative capacity resolving to safe integer bytes`);
    }
    const bytes = Math.round(value * unit);
    if (!Number.isSafeInteger(bytes)) {
        throw new RangeError(`${label} must be a nonnegative capacity resolving to safe integer bytes`);
    }
    return bytes === 0 ? 0 : bytes;
}

function budgetBadge(label: string, estimatedBytes: number, budgetBytes: number): Orrery8x1BudgetBadge {
    const marginBytes = budgetBytes - estimatedBytes;
    const status = marginBytes < 0 ? "over-budget" : "ok";
    const suffix = status === "over-budget" ? " over budget" : " within budget";
    return {
        status,
        estimatedBytes,
        budgetBytes,
        marginBytes,
        text: `${label} ${(estimatedBytes / GIB).toFixed(3)} / ${(budgetBytes / GIB).toFixed(3)} GiB${suffix}`,
    };
}

/** Returns a fresh, caller-owned plan. No global state, I/O, or device access. */
export function planOrrery8x1Placement(
    tier: Orrery8x1Tier,
    context: Orrery8x1Context,
    placement: Orrery8x1Placement,
    options: Orrery8x1BudgetOptions = {},
): Orrery8x1PlacementPlan {
    if (!ORRERY_8X1_TIERS.includes(tier) || !ORRERY_8X1_CONTEXTS.includes(context)
        || (placement !== "full" && placement !== "hybrid")) {
        throw new RangeError("Unsupported Orrery-MoE-8x1 tier, context, or placement");
    }
    const gpuBudgetBytes = capacityBytes(options.gpuBudgetGiB ?? 14.5, GIB, "GPU budget");
    const physicalRamBytes = capacityBytes(options.physicalRamGiB ?? 31, GIB, "Physical RAM");
    const commitLimitBytes = capacityBytes(options.commitLimitGiB ?? 36, GIB, "Commit limit");
    const hostCapacityBytes = Math.min(physicalRamBytes, commitLimitBytes);
    const hostBudgetBytes = options.hostHeadroomMiB === undefined ? hostCapacityBytes
        : Math.min(hostCapacityBytes, capacityBytes(options.hostHeadroomMiB, MIB, "Host headroom"));
    const weights = TIER_BYTES[tier];
    const hybrid = placement === "hybrid";
    const cacheMiB = hybrid ? weights.hybridCacheMiB : 0;
    const gpuWeightBytes = weights.payload - (hybrid ? weights.routed : 0) + weights.embedding;
    // Two F16 K/V tensors, twenty layers, four KV heads, head dimension 128.
    const kvBytes = 40960 * context;
    const vramBytes = gpuWeightBytes + kvBytes + GPU_RESERVE_BYTES + cacheMiB * MIB;
    const hostBackingBytes = hybrid ? weights.routed : 0;
    const hostColdImageBytes = weights.payload + TENSOR_ALIGNMENT_PADDING_BYTES + GGUF_HEADER_RESERVE_BYTES;
    const hostSteadyBytes = HOST_RESERVE_BYTES + hostBackingBytes + HOST_SIDECAR_BYTES;
    const hostPeakBytes = hostSteadyBytes + hostColdImageBytes;
    const vramBadge = budgetBadge("VRAM estimate", vramBytes, gpuBudgetBytes);
    const commitBadge = budgetBadge("Cold host estimate", hostPeakBytes, hostBudgetBytes);
    const notes = [
        "Planning estimate for one slot, F16 KV, batch/ubatch 128, with 1280 MiB runtime and 4 GiB host reserves.",
        "Host peak includes the complete cold file image, hybrid routed backing, and conservative CPLM sidecar copies.",
        "Capacity totals require current headroom and runtime allocator checks before deployment.",
    ];
    if (weights.modeledOnly) {
        notes.push("Modeled layout requires a compatible Had32/PQ2 export and runtime before serving.");
    }
    return {
        tier, context, placement, gpuWeightBytes, kvBytes, gpuReserveBytes: GPU_RESERVE_BYTES,
        cacheMiB, hybridCacheMiB: weights.hybridCacheMiB,
        cacheRecommendation: `Hybrid --moe-cache-mib ${weights.hybridCacheMiB}`,
        vramBytes, hostBackingBytes, hostColdImageBytes, hostSidecarBytes: HOST_SIDECAR_BYTES,
        hostSteadyBytes, hostPeakBytes, physicalRamBytes, commitLimitBytes, hostBudgetBytes,
        vramBadge, commitBadge, fits: vramBadge.status === "ok" && commitBadge.status === "ok",
        modeledOnly: weights.modeledOnly, notes,
    };
}

/** All five tiers, three contexts, and both placements, in stable display order. */
export function orrery8x1PlacementMatrix(options: Orrery8x1BudgetOptions = {}): Orrery8x1PlacementPlan[] {
    return ORRERY_8X1_TIERS.flatMap(tier => ORRERY_8X1_CONTEXTS.flatMap(context => [
        planOrrery8x1Placement(tier, context, "full", options),
        planOrrery8x1Placement(tier, context, "hybrid", options),
    ]));
}

/** Observed counters only. Missing, invalid, or zero-request samples have no ratio. */
export function classLruCacheBadge(hits: unknown, requests: unknown): ClassLruCacheBadge {
    if (typeof hits !== "number" || typeof requests !== "number"
        || !Number.isSafeInteger(hits) || !Number.isSafeInteger(requests)
        || hits < 0 || requests < 0 || hits > requests) {
        return { status: "unknown", hits: null, requests: null, hitRate: null, text: "ClassLRU unreported" };
    }
    const cleanHits = hits === 0 ? 0 : hits;
    const cleanRequests = requests === 0 ? 0 : requests;
    if (cleanRequests === 0) {
        return { status: "unknown", hits: cleanHits, requests: cleanRequests, hitRate: null, text: "ClassLRU no requests" };
    }
    const hitRate = cleanHits / cleanRequests;
    return {
        status: "ok",
        hits: cleanHits,
        requests: cleanRequests,
        hitRate,
        text: `ClassLRU ${(100 * hitRate).toFixed(1)}% (${cleanHits}/${cleanRequests})`,
    };
}
