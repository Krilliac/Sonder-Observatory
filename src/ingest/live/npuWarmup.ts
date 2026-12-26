/**
 * Closed-enum validation for optional Sonder Runtime NPU startup `warmup`
 * metadata (`attempted`, `state`, `error_category`, `targets`).
 *
 * Kept dependency-free so both live health/node parsing and export sensitivity
 * scanning can share the exact same allowlists without inflating lazy chunks.
 */

export const NPU_WARMUP_STATES = new Set([
    "not_attempted",
    "disabled",
    "no_targets",
    "warming",
    "started",
    "ready",
    "failed",
    "skipped",
    "warmup_failed",
] as const);

export type NpuWarmupState =
    | "not_attempted"
    | "disabled"
    | "no_targets"
    | "warming"
    | "started"
    | "ready"
    | "failed"
    | "skipped"
    | "warmup_failed";

export const NPU_WARMUP_ERROR_CATEGORIES = new Set([
    "none",
    "ort_unavailable",
    "provider_unavailable",
    "model_load",
    "worker_crash",
    "ram_insufficient",
    "timeout",
    "internal",
    "unknown",
    "warmup_failed",
    "warmup_deferred",
] as const);

export type NpuWarmupErrorCategory =
    | "none"
    | "ort_unavailable"
    | "provider_unavailable"
    | "model_load"
    | "worker_crash"
    | "ram_insufficient"
    | "timeout"
    | "internal"
    | "unknown"
    | "warmup_failed"
    | "warmup_deferred";

export const NPU_WARMUP_TARGETS = new Set([
    "npu",
    "onnx",
    "directml",
    "openvino",
    "qnn",
    "coreml",
    "rocm",
    "vulkan",
    "cuda",
    "cpu",
    "routing",
    "embedding",
    "embeddings",
] as const);

export type NpuWarmupTarget =
    | "npu"
    | "onnx"
    | "directml"
    | "openvino"
    | "qnn"
    | "coreml"
    | "rocm"
    | "vulkan"
    | "cuda"
    | "cpu"
    | "routing"
    | "embedding"
    | "embeddings";

export interface HealthNpuWarmup {
    attempted: boolean;
    state: NpuWarmupState;
    /** Closed error category enum, or null when empty / `"none"` / rejected. */
    errorCategory: Exclude<NpuWarmupErrorCategory, "none"> | null;
    /** Target count reported as a non-negative integer, or the accepted target-list length. */
    targetCount: number | null;
    /** Safe allowlisted target identifiers when reported as a string array. */
    targets: readonly NpuWarmupTarget[];
}

const MAX_WARMUP_TARGETS = 16;

function isObj(v: unknown): v is Record<string, unknown> {
    return typeof v === "object" && v !== null && !Array.isArray(v);
}

function own(obj: Record<string, unknown>, key: string): unknown {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

/** Validates a closed NPU warmup state token; returns null for prose, paths, or credentials. */
export function readNpuWarmupState(value: unknown): NpuWarmupState | null {
    if (typeof value !== "string") {
        return null;
    }
    const token = value.trim().toLowerCase();
    return NPU_WARMUP_STATES.has(token as NpuWarmupState) ? (token as NpuWarmupState) : null;
}

/** Validates a closed NPU warmup error category token; returns null for empty, `"none"`, or unknown text. */
export function readNpuWarmupErrorCategory(value: unknown): Exclude<NpuWarmupErrorCategory, "none"> | null {
    if (typeof value !== "string") {
        return null;
    }
    const token = value.trim().toLowerCase();
    if (token === "" || token === "none") {
        return null;
    }
    return NPU_WARMUP_ERROR_CATEGORIES.has(token as NpuWarmupErrorCategory)
        ? (token as Exclude<NpuWarmupErrorCategory, "none">)
        : null;
}

/** Returns true when `value` is an empty string or a valid closed NPU error category enum token. */
export function isAllowedNpuWarmupErrorCategory(value: unknown): boolean {
    if (typeof value !== "string") {
        return false;
    }
    const token = value.trim().toLowerCase();
    return token === "" || NPU_WARMUP_ERROR_CATEGORIES.has(token as NpuWarmupErrorCategory);
}

/** Validates a single safe NPU warmup target identifier; rejects free text, paths, or credentials. */
export function readNpuWarmupTarget(value: unknown): NpuWarmupTarget | null {
    if (typeof value !== "string") {
        return null;
    }
    const token = value.trim().toLowerCase();
    return NPU_WARMUP_TARGETS.has(token as NpuWarmupTarget) ? (token as NpuWarmupTarget) : null;
}

/**
 * Parses `/v1/sonder/health` or `/v1/sonder/node` NPU startup `warmup` object.
 * Supports both runtime's integer `targets` count and string-array target identifiers.
 * Rejects/scrubs non-allowlisted strings so raw error messages and secrets never pass through.
 */
export function parseNpuWarmup(value: unknown): HealthNpuWarmup | null {
    if (!isObj(value)) {
        return null;
    }
    const state = readNpuWarmupState(own(value, "state"));
    if (state === null) {
        return null;
    }
    const rawAttempted = own(value, "attempted");
    if (typeof rawAttempted !== "boolean") {
        return null;
    }
    const errorCategory = readNpuWarmupErrorCategory(own(value, "error_category"));
    const rawTargets = own(value, "targets");
    let targetCount: number | null = null;
    const targets: NpuWarmupTarget[] = [];
    if (typeof rawTargets === "number" && Number.isSafeInteger(rawTargets) && rawTargets >= 0) {
        targetCount = rawTargets === 0 ? 0 : rawTargets;
    } else if (Array.isArray(rawTargets)) {
        const seen = new Set<NpuWarmupTarget>();
        for (const item of rawTargets) {
            if (targets.length >= MAX_WARMUP_TARGETS) {
                break;
            }
            const t = readNpuWarmupTarget(item);
            if (t !== null && !seen.has(t)) {
                seen.add(t);
                targets.push(t);
            }
        }
        targetCount = rawTargets.length === 0 ? 0 : targets.length > 0 ? targets.length : null;
    }
    return {
        attempted: rawAttempted,
        state,
        errorCategory,
        targetCount,
        targets,
    };
}
