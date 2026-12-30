/** A normalized, producer-supplied snapshot. No device or file access occurs here. */
export interface ExpertTrainingTelemetry {
    readonly id: string;
    readonly tokensProcessed: number | null;
    readonly targetTokens: number | null;
    readonly tokensPerSecond?: number | null;
}

export interface GpuTemperatureReading {
    readonly id: string;
    readonly label: string;
    readonly temperatureC: number | null;
}

export interface OrreryTrainingFleetSnapshot {
    readonly experts: readonly ExpertTrainingTelemetry[];
    readonly gpus?: readonly GpuTemperatureReading[];
}

export type ExpertTrainingState = "awaiting-data" | "no-rate" | "rate-reported" | "complete";

export interface ExpertTrainingView {
    readonly id: string;
    readonly tokensProcessed: number | null;
    readonly targetTokens: number | null;
    readonly tokensPerSecond: number | null;
    readonly progressPercent: number | null;
    readonly etaSeconds: number | null;
    readonly state: ExpertTrainingState;
}

export interface GpuTemperatureView {
    readonly id: string;
    readonly label: string;
    readonly temperature: string;
}

export interface OrreryTrainingFleetView {
    readonly experts: readonly ExpertTrainingView[];
    readonly gpus: readonly GpuTemperatureView[];
    readonly knownExpertCount: number;
    readonly completedExpertCount: number;
    /** Sum of reported valid E0–E31 counters, even with partial coverage; null on integer overflow. */
    readonly tokensProcessed: number | null;
    /** Available only when all 32 experts report valid counters and targets, without overflow. */
    readonly targetTokens: number | null;
    readonly progressPercent: number | null;
    /** Slowest expert at current per-expert rates; requires a rate for every incomplete expert. */
    readonly etaSeconds: number | null;
}

export const EXPERT_IDS: readonly string[] = Object.freeze(
    Array.from({ length: 32 }, (_, index) => `E${index}`),
);

export const EXPERT_ID_SET: ReadonlySet<string> = new Set(EXPERT_IDS);

/** Hard cap on distinct GPU thermal entries tracked or rendered from untrusted telemetry. */
export const MAX_FLEET_GPUS = 32;
export const MAX_DISPLAY_ID_LENGTH = 64;
export const MAX_DISPLAY_LABEL_LENGTH = 128;

/**
 * Strips ASCII/C1 control codes, lone UTF-16 surrogates, and Unicode BiDi
 * formatting/override characters (including U+061C Arabic Letter Mark),
 * collapses whitespace, and truncates safely on Unicode code-point boundaries.
 */
export function sanitizeDisplayText(value: unknown, maxLength = MAX_DISPLAY_LABEL_LENGTH): string | null {
    if (typeof value !== "string" || maxLength <= 0) {
        return null;
    }
    let cleaned = "";
    let pendingSpace = false;
    for (let i = 0; i < value.length; i += 1) {
        const first = value.charCodeAt(i);
        let cp = first;
        let charLen = 1;
        if (first >= 0xd800 && first <= 0xdbff) {
            if (i + 1 < value.length) {
                const second = value.charCodeAt(i + 1);
                if (second >= 0xdc00 && second <= 0xdfff) {
                    cp = ((first - 0xd800) << 10) + (second - 0xdc00) + 0x10000;
                    charLen = 2;
                } else {
                    continue; // Drop unpaired high surrogate.
                }
            } else {
                continue; // Drop trailing unpaired high surrogate.
            }
        } else if (first >= 0xdc00 && first <= 0xdfff) {
            continue; // Drop unpaired low surrogate.
        }

        if (cp === 0x0009 || cp === 0x000a || cp === 0x000d || cp === 0x0020) {
            if (cleaned.length > 0) {
                pendingSpace = true;
            }
            continue;
        }
        const isControl = (cp >= 0x0000 && cp <= 0x001f) || (cp >= 0x007f && cp <= 0x009f);
        const isBidi =
            cp === 0x061c ||
            cp === 0x200e ||
            cp === 0x200f ||
            (cp >= 0x202a && cp <= 0x202e) ||
            (cp >= 0x2066 && cp <= 0x2069);
        if (isControl || isBidi) {
            continue;
        }
        if (/\s/u.test(charLen === 2 ? value.slice(i, i + 2) : value[i]!)) {
            if (cleaned.length > 0) {
                pendingSpace = true;
            }
            if (charLen === 2) {
                i += 1;
            }
            continue;
        }
        if (pendingSpace) {
            cleaned += " ";
            pendingSpace = false;
        }
        cleaned += charLen === 2 ? value.slice(i, i + 2) : value[i]!;
        if (charLen === 2) {
            i += 1;
        }
    }
    if (cleaned.length === 0) {
        return null;
    }
    if (cleaned.length <= maxLength) {
        return cleaned;
    }
    const codePoints = Array.from(cleaned);
    return codePoints.length <= maxLength ? cleaned : codePoints.slice(0, maxLength).join("");
}

function nonnegativeTokenCount(value: number | null | undefined): number | null {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function positiveTokenCount(value: number | null | undefined): number | null {
    const count = nonnegativeTokenCount(value);
    return count !== null && count > 0 ? count : null;
}

function positiveRate(value: number | null | undefined): number | null {
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function addSafe(total: number | null, next: number): number | null {
    if (total === null) {
        return null;
    }
    const sum = total + next;
    return Number.isSafeInteger(sum) ? sum : null;
}

function estimatedSeconds(remainingTokens: number, tokensPerSecond: number): number | null {
    if (!Number.isSafeInteger(remainingTokens) || !Number.isFinite(tokensPerSecond) || tokensPerSecond <= 0) {
        return null;
    }
    const seconds = Math.ceil(remainingTokens / tokensPerSecond);
    return Number.isSafeInteger(seconds) ? Math.max(1, seconds) : null;
}

function decimal(value: number): string | null {
    const scaled = value * 10;
    if (!Number.isFinite(scaled)) {
        return null;
    }
    const rounded = Math.round(scaled) / 10;
    return String(Object.is(rounded, -0) ? 0 : rounded);
}

/** Formats a Celsius telemetry reading in both units; invalid readings stay unavailable. */
export function formatGpuTemperature(celsius: number | null | undefined): string {
    if (typeof celsius !== "number" || !Number.isFinite(celsius) || celsius < -273.15) {
        return "—";
    }
    const fahrenheit = celsius * 9 / 5 + 32;
    if (!Number.isFinite(fahrenheit)) {
        return "—";
    }
    const celsiusText = decimal(celsius);
    const fahrenheitText = decimal(fahrenheit);
    return celsiusText === null || fahrenheitText === null
        ? "—" : `${celsiusText}°C / ${fahrenheitText}°F`;
}

/** Formats a duration without turning missing or invalid estimates into zero. */
export function formatEta(seconds: number | null | undefined): string {
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) {
        return "—";
    }
    const whole = Math.ceil(seconds);
    if (!Number.isSafeInteger(whole)) {
        return "—";
    }
    if (whole < 60) {
        return `${whole}s`;
    }
    if (whole < 3_600) {
        return `${Math.floor(whole / 60)}m ${whole % 60}s`;
    }
    if (whole < 86_400) {
        return `${Math.floor(whole / 3_600)}h ${Math.floor(whole % 3_600 / 60)}m`;
    }
    return `${Math.floor(whole / 86_400)}d ${Math.floor(whole % 86_400 / 3_600)}h`;
}

/** Derives display data for the canonical E0–E31 roster from one immutable snapshot. */
export function deriveOrreryTrainingFleet(snapshot: OrreryTrainingFleetSnapshot): OrreryTrainingFleetView {
    // The latest entry in this snapshot wins. Never count duplicate experts twice.
    const byId = new Map<string, ExpertTrainingTelemetry>();
    for (const expert of snapshot.experts) {
        if (EXPERT_ID_SET.has(expert.id)) {
            byId.set(expert.id, expert);
        }
    }

    let knownExpertCount = 0;
    let completedExpertCount = 0;
    let tokensProcessed: number | null = 0;
    let targetTokens: number | null = 0;
    let cappedProcessed: number | null = 0;
    let maxEtaSeconds = 0;
    let everyIncompleteHasEta = true;

    const experts: ExpertTrainingView[] = EXPERT_IDS.map((id) => {
        const input = byId.get(id);
        const processed = nonnegativeTokenCount(input?.tokensProcessed);
        const target = positiveTokenCount(input?.targetTokens);
        const rate = positiveRate(input?.tokensPerSecond);
        const known = processed !== null && target !== null;
        if (processed !== null) {
            tokensProcessed = addSafe(tokensProcessed, processed);
        }
        if (!known) {
            return {
                id,
                tokensProcessed: processed,
                targetTokens: target,
                tokensPerSecond: rate,
                progressPercent: null,
                etaSeconds: null,
                state: "awaiting-data",
            };
        }

        // Narrowing through `known` does not narrow both nullable locals in TS.
        const validProcessed = processed as number;
        const validTarget = target as number;
        const complete = validProcessed >= validTarget;
        const remaining = Math.max(0, validTarget - validProcessed);
        knownExpertCount++;
        targetTokens = addSafe(targetTokens, validTarget);
        cappedProcessed = addSafe(cappedProcessed, Math.min(validProcessed, validTarget));
        const etaSeconds = complete ? 0 : rate === null ? null : estimatedSeconds(remaining, rate);
        if (complete) {
            completedExpertCount++;
        } else if (etaSeconds === null) {
            everyIncompleteHasEta = false;
        } else {
            maxEtaSeconds = Math.max(maxEtaSeconds, etaSeconds);
        }

        return {
            id,
            tokensProcessed: validProcessed,
            targetTokens: validTarget,
            tokensPerSecond: rate,
            progressPercent: Math.min(100, validProcessed / validTarget * 100),
            etaSeconds,
            state: complete ? "complete" : rate === null ? "no-rate" : "rate-reported",
        };
    });

    const fullCoverage = knownExpertCount === EXPERT_IDS.length;
    const progressPercent = fullCoverage && targetTokens !== null && cappedProcessed !== null
        ? Math.min(100, cappedProcessed / targetTokens * 100) : null;
    const etaSeconds = !fullCoverage || !everyIncompleteHasEta ? null : maxEtaSeconds;

    const gpusById = new Map<string, GpuTemperatureView>();
    for (const gpu of snapshot.gpus ?? []) {
        const id = sanitizeDisplayText(gpu.id, MAX_DISPLAY_ID_LENGTH);
        if (id === null) {
            continue;
        }
        if (!gpusById.has(id) && gpusById.size >= MAX_FLEET_GPUS) {
            continue;
        }
        const label = sanitizeDisplayText(gpu.label, MAX_DISPLAY_LABEL_LENGTH) ?? id;
        gpusById.set(id, {
            id,
            label,
            temperature: formatGpuTemperature(gpu.temperatureC),
        });
    }

    return {
        experts,
        gpus: Array.from(gpusById.values()),
        knownExpertCount,
        completedExpertCount,
        tokensProcessed,
        targetTokens: fullCoverage ? targetTokens : null,
        progressPercent,
        etaSeconds,
    };
}
