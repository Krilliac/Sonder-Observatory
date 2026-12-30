/** One results[i].plan from the three-tier planner. All counts describe preload. */
export const NODE1_PEER = "10.77.0.2";
export const PLAN_LAYERS = 20;
const GIB = 1024 ** 3;
const DEVICES = { main: "Main RTX 5070 Ti", node1: "Node1 RX 9060 XT" } as const;
const QUANTS = ["BF16", "Q8_0", "Q6_K", "Q5_K_M", "Q4_K_M"] as const;

export interface ResidencyStage {
    device: string;
    start_layer: number;
    layers: number;
    shard_bytes: number;
    vram_gib: number;
    ram_gib: number;
    vram_slots: number;
    ram_slots: number;
    vram_count: number;
    ram_count: number;
    nvme_count: number;
}

export interface ResidencyPlan {
    experts: number;
    quant: (typeof QUANTS)[number];
    size_source: "roadmap" | "adapter";
    expert_bytes: number;
    main: ResidencyStage;
    node1: ResidencyStage;
    hot: number;
    warm: number;
    cold: number;
    library_bytes: number;
    overflow_bytes: number;
}

/** Optional panel input, separate from the planner's simulated link timing.
 * The caller supplies age at the replay cursor and its own freshness window. */
export interface LayerLinkSample {
    peer: typeof NODE1_PEER;
    state: "up" | "degraded" | "down";
    rtt_ms: number | null;
    age_ms: number;
    max_age_ms: number;
    synthetic: boolean;
}

export interface LayerLinkHealth {
    state: LayerLinkSample["state"] | "unknown" | "invalid" | "stale";
    synthetic: boolean;
    rttMs: number | null;
    ageMs: number | null;
}

export interface ShardUsage {
    host: "Main" | "Node1";
    device: string;
    shards: number;
    bytes: number;
    /** Net cache budget for VRAM/DDR5, full local library for NVMe. */
    referenceBytes: number;
}

export interface ResidencyTier {
    id: "vram" | "ram" | "nvme";
    experts: number;
    bytes: number;
    referenceBytes: number;
    devices: readonly [ShardUsage, ShardUsage];
}

function record(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function count(value: unknown, minimum = 0): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}

function validStage(value: unknown, host: keyof typeof DEVICES, experts: number): value is ResidencyStage {
    if (!record(value) || value.device !== DEVICES[host] || !count(value.start_layer) ||
        !count(value.layers, 1) || !count(value.shard_bytes, 1) ||
        !count(value.vram_gib, 1) || !count(value.ram_gib, 1)) {
        return false;
    }
    const vram = value.vram_gib * GIB;
    const ram = value.ram_gib * GIB;
    if (!count(vram) || !count(ram)) return false;
    const vramSlots = Math.floor(vram / value.shard_bytes);
    const ramSlots = Math.floor(ram / value.shard_bytes);
    const hot = Math.min(experts, vramSlots);
    const warm = Math.min(experts - hot, ramSlots);
    return value.vram_slots === vramSlots && value.ram_slots === ramSlots &&
        value.vram_count === hot && value.ram_count === warm && value.nvme_count === experts - hot - warm;
}

// The two stages preload the same low IDs first. The slower shard determines
// an ID's tier, whereas byte totals always use the actual local shard counts.
function checkedPlan(input: unknown): ResidencyPlan | "missing" | "invalid" | "invalid-split" {
    if (input == null) return "missing";
    if (!record(input) || !count(input.experts, 1) || !count(input.expert_bytes, 1) ||
        !count(input.library_bytes, 1) || input.library_bytes !== input.experts * input.expert_bytes ||
        (input.size_source !== "roadmap" && input.size_source !== "adapter") ||
        !validStage(input.main, "main", input.experts) || !validStage(input.node1, "node1", input.experts)) {
        return "invalid";
    }
    const quant = QUANTS.find((q) => q === input.quant);
    if (!quant) return "invalid";
    const { main, node1, experts, expert_bytes: size } = input;
    if (main.start_layer !== 0 || node1.start_layer !== main.layers || main.layers + node1.layers !== PLAN_LAYERS ||
        main.shard_bytes !== Number((BigInt(size) * BigInt(main.layers)) / BigInt(PLAN_LAYERS)) ||
        node1.shard_bytes !== size - main.shard_bytes) {
        return "invalid-split";
    }
    const hot = Math.min(main.vram_count, node1.vram_count);
    const cold = Math.max(main.nvme_count, node1.nvme_count);
    const warm = experts - hot - cold;
    const overflow = main.nvme_count * main.shard_bytes + node1.nvme_count * node1.shard_bytes;
    if (input.hot !== hot || input.cold !== cold || input.warm !== warm || input.overflow_bytes !== overflow ||
        !count((main.vram_gib + node1.vram_gib) * GIB) || !count((main.ram_gib + node1.ram_gib) * GIB)) {
        return "invalid";
    }
    return {
        experts, quant, size_source: input.size_source, expert_bytes: size,
        main, node1, hot, warm, cold, library_bytes: input.library_bytes, overflow_bytes: overflow,
    };
}

export function layerLinkHealth(sample: unknown): LayerLinkHealth {
    const unavailable = { synthetic: false, rttMs: null, ageMs: null };
    if (sample == null) return { state: "unknown", ...unavailable };
    if (!record(sample) || sample.peer !== NODE1_PEER || typeof sample.synthetic !== "boolean" ||
        (sample.state !== "up" && sample.state !== "degraded" && sample.state !== "down") ||
        !count(sample.age_ms) || !count(sample.max_age_ms, 1) ||
        !(sample.rtt_ms === null || (typeof sample.rtt_ms === "number" && Number.isFinite(sample.rtt_ms) && sample.rtt_ms >= 0))) {
        return { state: "invalid", ...unavailable };
    }
    const state = sample.age_ms > sample.max_age_ms ? "stale" : sample.state;
    return {
        state,
        synthetic: sample.synthetic,
        ageMs: sample.age_ms,
        rttMs: state === "stale" || state === "down" ? null : sample.rtt_ms,
    };
}

function tier(plan: ResidencyPlan, id: ResidencyTier["id"], experts: number): ResidencyTier {
    function usage(stage: ResidencyStage, host: ShardUsage["host"]): ShardUsage {
        const shards = stage[`${id}_count`];
        const referenceBytes = id === "nvme" ? stage.shard_bytes * plan.experts : stage[`${id}_gib`] * GIB;
        return { host, device: stage.device, shards, bytes: shards * stage.shard_bytes, referenceBytes };
    }
    const a = usage(plan.main, "Main");
    const b = usage(plan.node1, "Node1");
    return { id, experts, bytes: a.bytes + b.bytes, referenceBytes: a.referenceBytes + b.referenceBytes, devices: [a, b] };
}

export type ThreeTierResidencyModel =
    | {
          readonly state: "missing" | "invalid" | "invalid-split";
          readonly link: LayerLinkHealth;
          readonly tiers: readonly [];
          readonly stages: readonly [];
      }
    | {
          readonly state: "ready";
          readonly link: LayerLinkHealth;
          readonly quant: ResidencyPlan["quant"];
          readonly sizeSource: ResidencyPlan["size_source"];
          readonly experts: number;
          readonly stages: readonly {
              readonly device: string;
              readonly layers: number;
              readonly first: number;
              readonly last: number;
          }[];
          readonly tiers: readonly [ResidencyTier, ResidencyTier, ResidencyTier];
      };

export function threeTierResidencyModel(input: unknown, sample?: unknown): ThreeTierResidencyModel {
    const plan = checkedPlan(input);
    const link = layerLinkHealth(sample);
    if (typeof plan === "string") return { state: plan, link, tiers: [], stages: [] } as const;
    return {
        state: "ready",
        link,
        quant: plan.quant,
        sizeSource: plan.size_source,
        experts: plan.experts,
        stages: [plan.main, plan.node1].map((s) => ({
            device: s.device,
            layers: s.layers,
            first: s.start_layer,
            last: s.start_layer + s.layers - 1,
        })),
        tiers: [tier(plan, "vram", plan.hot), tier(plan, "ram", plan.warm), tier(plan, "nvme", plan.cold)],
    } as const;
}
