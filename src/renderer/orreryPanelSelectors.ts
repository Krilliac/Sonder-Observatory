/**
 * Replay-cursor event selectors and ObservatoryPanel registrations for SO-01:
 * - W33-L05 Three-Tier Expert Residency Panel (`three-tier-residency`)
 * - W34-L12 Orrery E0–E31 Training Fleet Dashboard Panel (`orrery-training-fleet`)
 *
 * Every selector is a pure function of `visible` (events at or before the
 * replay cursor) with `Object.hasOwn` guards, zero mutable cross-call state,
 * and zero network/device polling. Scrubbing backward re-derives the exact
 * historical state at that cursor.
 */
import type { ObservatoryEvent } from "../protocol/events";
import { XrayPanel } from "../xray/panel";
import {
    createOrreryTrainingFleetPanel,
    ORRERY_TRAINING_FLEET_PANEL_ID,
    type OrreryTrainingFleetPanelInput,
} from "./OrreryTrainingFleetPanel";
import type {
    ExpertTrainingTelemetry,
    GpuTemperatureReading,
    OrreryTrainingFleetSnapshot,
} from "./orreryTrainingFleetModel";
import type { ObservatoryPanel, PanelContext } from "./panels";
import {
    createThreeTierResidencyPanel,
    THREE_TIER_RESIDENCY_PANEL_ID,
    type ResidencyInputs,
} from "./ThreeTierResidencyPanel";

/** Default freshness limit (5 s) when a link probe event omits `max_age_ms`. */
export const DEFAULT_LAYER_LINK_MAX_AGE_MS = 5_000;

const MAX_DISPLAY_ID_LENGTH = 64;
const MAX_DISPLAY_LABEL_LENGTH = 128;

export const RESIDENCY_PLAN_EVENT_TYPES: ReadonlySet<string> = new Set([
    "orrery.residency.plan",
    "residency.three_tier.plan",
    "model.residency.plan",
]);

export const RESIDENCY_CLEAR_EVENT_TYPES: ReadonlySet<string> = new Set([
    "orrery.residency.cleared",
    "residency.three_tier.cleared",
]);

export const LAYER_LINK_EVENT_TYPES: ReadonlySet<string> = new Set([
    "orrery.link.sample",
    "node.link.sample",
    "device.link.sample",
]);

export const TRAINING_FLEET_SNAPSHOT_EVENT_TYPES: ReadonlySet<string> = new Set([
    "orrery.training.fleet",
    "orrery.fleet.snapshot",
    "training.fleet.snapshot",
]);

export const TRAINING_FLEET_RESET_EVENT_TYPES: ReadonlySet<string> = new Set([
    "orrery.training.reset",
    "orrery.fleet.reset",
    "training.fleet.reset",
]);

export const TRAINING_EXPERT_EVENT_TYPES: ReadonlySet<string> = new Set([
    "orrery.training.expert",
    "orrery.expert.progress",
    "training.expert.progress",
]);

export const TRAINING_GPU_EVENT_TYPES: ReadonlySet<string> = new Set([
    "orrery.training.gpu",
    "device.thermal.sample",
]);

const DEVICE_SAMPLE_EVENT_TYPES: ReadonlySet<string> = new Set([
    "device.compute.sample",
    "device.memory.sample",
]);

export const REGISTERED_PANEL_IDS = [
    "xray",
    THREE_TIER_RESIDENCY_PANEL_ID,
    ORRERY_TRAINING_FLEET_PANEL_ID,
] as const;

export type RegisteredPanelId = (typeof REGISTERED_PANEL_IDS)[number];

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function own(record: Record<string, unknown>, key: string): unknown {
    return Object.hasOwn(record, key) ? record[key] : undefined;
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
    return Object.hasOwn(record, key);
}

function isNonNegSafeInt(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isEventSynthetic(event: ObservatoryEvent, payload?: Record<string, unknown> | null): boolean {
    if (event.producer?.synthetic === true) {
        return true;
    }
    const attrs = isRecord(event.attributes) ? event.attributes : null;
    if (attrs !== null && own(attrs, "synthetic") === true) {
        return true;
    }
    if (payload && own(payload, "synthetic") === true) {
        return true;
    }
    return false;
}

/**
 * Strips ASCII/C1 control codes and Unicode BiDi formatting/override characters
 * and bounds length. HTML metacharacters remain plain text because DOM writers
 * insert strictly via `textContent` / `Text` nodes.
 */
function sanitizeDisplayText(value: unknown, maxLength: number): string | null {
    if (typeof value !== "string") {
        return null;
    }
    let cleaned = "";
    for (let i = 0; i < value.length; i += 1) {
        const code = value.charCodeAt(i);
        const isControl = (code >= 0x0000 && code <= 0x001f) || (code >= 0x007f && code <= 0x009f);
        const isBidi =
            code === 0x200e ||
            code === 0x200f ||
            (code >= 0x202a && code <= 0x202e) ||
            (code >= 0x2066 && code <= 0x2069);
        if (!isControl && !isBidi) {
            cleaned += value[i];
        } else if (code === 0x0009 || code === 0x000a || code === 0x000d) {
            cleaned += " ";
        }
    }
    const normalized = cleaned.replace(/\s+/g, " ").trim();
    if (normalized.length === 0) {
        return null;
    }
    return normalized.length > maxLength ? normalized.slice(0, maxLength) : normalized;
}

export interface SelectedResidencyInputs extends ResidencyInputs {
    readonly signature: string;
}

function normalizeLinkSampleAtCursor(
    rawLink: unknown,
    event: ObservatoryEvent,
    cursorMonoNs: number | null,
): { link: unknown; ageKey: string } {
    if (!isRecord(rawLink)) {
        return { link: rawLink, ageKey: "non-record" };
    }
    const elapsedNs =
        cursorMonoNs !== null && isNonNegSafeInt(event.mono_ns) && cursorMonoNs >= event.mono_ns
            ? cursorMonoNs - event.mono_ns
            : 0;
    const deltaMs = Math.floor(elapsedNs / 1_000_000);

    let ageMs: unknown;
    if (hasOwn(rawLink, "age_ms")) {
        const rawAge = own(rawLink, "age_ms");
        if (isNonNegSafeInt(rawAge)) {
            const sum = rawAge + deltaMs;
            ageMs = Number.isSafeInteger(sum) ? sum : Number.MAX_SAFE_INTEGER;
        } else {
            ageMs = rawAge;
        }
    } else {
        ageMs = deltaMs;
    }

    const maxAgeMs = hasOwn(rawLink, "max_age_ms") ? own(rawLink, "max_age_ms") : DEFAULT_LAYER_LINK_MAX_AGE_MS;
    const rttMs = hasOwn(rawLink, "rtt_ms")
        ? own(rawLink, "rtt_ms")
        : hasOwn(rawLink, "rttMs")
          ? own(rawLink, "rttMs")
          : null;

    const producerSynthetic = isEventSynthetic(event, null);
    let synthetic: unknown;
    if (hasOwn(rawLink, "synthetic")) {
        const rawSyn = own(rawLink, "synthetic");
        synthetic = typeof rawSyn === "boolean" ? rawSyn || producerSynthetic : rawSyn;
    } else {
        synthetic = producerSynthetic;
    }

    return {
        link: {
            peer: own(rawLink, "peer"),
            state: own(rawLink, "state"),
            rtt_ms: rttMs,
            age_ms: ageMs,
            max_age_ms: maxAgeMs,
            synthetic,
        },
        ageKey: typeof ageMs === "number" && Number.isFinite(ageMs) ? String(ageMs) : "invalid-age",
    };
}

/**
 * Selects the three-tier residency preload plan and independent Node1
 * (`10.77.0.2`) layer-link health sample visible at the current replay cursor.
 */
export function selectThreeTierResidencySelection(visible: readonly ObservatoryEvent[]): SelectedResidencyInputs {
    if (visible.length === 0) {
        return { signature: "none|none|none|false" };
    }
    const lastEvent = visible[visible.length - 1];
    const cursorMonoNs = lastEvent !== undefined && isNonNegSafeInt(lastEvent.mono_ns) ? lastEvent.mono_ns : null;

    let planResolved = false;
    let plan: unknown = undefined;
    let planKey = "none";
    let planSynthetic = false;

    let linkResolved = false;
    let link: unknown = undefined;
    let linkKey = "none";
    let linkAgeKey = "none";
    let linkSynthetic = false;

    for (let i = visible.length - 1; i >= 0 && (!planResolved || !linkResolved); i -= 1) {
        const event = visible[i];
        if (event === undefined) {
            continue;
        }
        const attrs = isRecord(event.attributes) ? event.attributes : null;
        const type = event.event_type;
        const isDedicatedPlanEvent = RESIDENCY_PLAN_EVENT_TYPES.has(type);

        if (!linkResolved && attrs !== null) {
            if (LAYER_LINK_EVENT_TYPES.has(type)) {
                linkResolved = true;
                const raw = hasOwn(attrs, "layer_link")
                    ? own(attrs, "layer_link")
                    : hasOwn(attrs, "link")
                      ? own(attrs, "link")
                      : attrs;
                if (raw !== null) {
                    const normalized = normalizeLinkSampleAtCursor(raw, event, cursorMonoNs);
                    link = normalized.link;
                    linkKey = `${event.event_id}@${i}`;
                    linkAgeKey = normalized.ageKey;
                    linkSynthetic = isEventSynthetic(event, isRecord(raw) ? raw : null);
                } else {
                    linkKey = `cleared:${event.event_id}@${i}`;
                }
            } else if (hasOwn(attrs, "layer_link") || (isDedicatedPlanEvent && hasOwn(attrs, "link"))) {
                linkResolved = true;
                const raw = hasOwn(attrs, "layer_link") ? own(attrs, "layer_link") : own(attrs, "link");
                if (raw !== null) {
                    const normalized = normalizeLinkSampleAtCursor(raw, event, cursorMonoNs);
                    link = normalized.link;
                    linkKey = `${event.event_id}@${i}`;
                    linkAgeKey = normalized.ageKey;
                    linkSynthetic = isEventSynthetic(event, isRecord(raw) ? raw : null);
                } else {
                    linkKey = `cleared:${event.event_id}@${i}`;
                }
            }
        }

        if (!planResolved) {
            if (
                RESIDENCY_CLEAR_EVENT_TYPES.has(type) ||
                (type === "model.unload" && attrs !== null && own(attrs, "clear_residency_plan") === true)
            ) {
                planResolved = true;
                plan = undefined;
                planKey = `cleared:${event.event_id}@${i}`;
            } else if (isDedicatedPlanEvent) {
                planResolved = true;
                if (attrs === null) {
                    plan = event.attributes;
                } else if (hasOwn(attrs, "three_tier_residency_plan")) {
                    const candidate = own(attrs, "three_tier_residency_plan");
                    plan = candidate === null ? undefined : candidate;
                } else if (hasOwn(attrs, "residency_plan")) {
                    const candidate = own(attrs, "residency_plan");
                    plan = candidate === null ? undefined : candidate;
                } else if (hasOwn(attrs, "plan")) {
                    const candidate = own(attrs, "plan");
                    plan = candidate === null ? undefined : candidate;
                } else {
                    plan = attrs;
                }
                planKey = plan === undefined ? `cleared:${event.event_id}@${i}` : `${event.event_id}@${i}`;
                planSynthetic = plan !== undefined && isEventSynthetic(event, isRecord(plan) ? plan : attrs);
            } else if (
                attrs !== null &&
                (type === "model.load.completed" || type === "session.created") &&
                (hasOwn(attrs, "three_tier_residency_plan") || hasOwn(attrs, "residency_plan"))
            ) {
                planResolved = true;
                const candidate = hasOwn(attrs, "three_tier_residency_plan")
                    ? own(attrs, "three_tier_residency_plan")
                    : own(attrs, "residency_plan");
                plan = candidate === null ? undefined : candidate;
                planKey = plan === undefined ? `cleared:${event.event_id}@${i}` : `${event.event_id}@${i}`;
                planSynthetic = plan !== undefined && isEventSynthetic(event, isRecord(plan) ? plan : attrs);
            }
        }
    }

    const synthetic = planSynthetic || linkSynthetic;
    const signature = `${planKey}|${linkKey}|${linkAgeKey}|${synthetic}`;
    const result: SelectedResidencyInputs = {
        ...(plan !== undefined ? { plan } : {}),
        ...(link !== undefined ? { link } : {}),
        ...(synthetic ? { synthetic: true } : {}),
        signature,
    };
    return result;
}

/** Pure selector compatible directly with `createThreeTierResidencyPanel`. */
export function selectThreeTierResidencyInputs(visible: readonly ObservatoryEvent[]): ResidencyInputs {
    const { plan, link, synthetic } = selectThreeTierResidencySelection(visible);
    return {
        ...(plan !== undefined ? { plan } : {}),
        ...(link !== undefined ? { link } : {}),
        ...(synthetic !== undefined ? { synthetic } : {}),
    };
}

export interface OrreryTrainingFleetSelection extends OrreryTrainingFleetPanelInput {
    readonly hasTelemetry: boolean;
    readonly signature: string;
}

const EMPTY_FLEET_SNAPSHOT: OrreryTrainingFleetSnapshot = Object.freeze({
    experts: Object.freeze([]),
    gpus: Object.freeze([]),
});

const EMPTY_FLEET_SELECTION: OrreryTrainingFleetSelection = Object.freeze({
    snapshot: EMPTY_FLEET_SNAPSHOT,
    synthetic: false,
    hasTelemetry: false,
    signature: "empty",
});

function readNumericOrNull(record: Record<string, unknown>, camelKey: string, snakeKey: string): number | null {
    const present = hasOwn(record, camelKey) ? own(record, camelKey) : hasOwn(record, snakeKey) ? own(record, snakeKey) : null;
    if (present === null || present === undefined) {
        return null;
    }
    return typeof present === "number" ? present : Number.NaN;
}

function readOptionalRate(record: Record<string, unknown>): number | null | undefined {
    const hasCamel = hasOwn(record, "tokensPerSecond");
    const hasSnake = hasOwn(record, "tokens_per_second");
    if (!hasCamel && !hasSnake) {
        return undefined;
    }
    const raw = hasCamel ? own(record, "tokensPerSecond") : own(record, "tokens_per_second");
    if (raw === null || raw === undefined) {
        return null;
    }
    return typeof raw === "number" ? raw : Number.NaN;
}

function parseExpertTelemetry(raw: unknown): ExpertTrainingTelemetry | null {
    if (!isRecord(raw)) {
        return null;
    }
    const rawId = hasOwn(raw, "id") ? own(raw, "id") : own(raw, "expert_id");
    const id = sanitizeDisplayText(rawId, MAX_DISPLAY_ID_LENGTH);
    if (id === null) {
        return null;
    }
    const tokensProcessed = readNumericOrNull(raw, "tokensProcessed", "tokens_processed");
    const targetTokens = readNumericOrNull(raw, "targetTokens", "target_tokens");
    const tokensPerSecond = readOptionalRate(raw);
    return tokensPerSecond === undefined
        ? { id, tokensProcessed, targetTokens }
        : { id, tokensProcessed, targetTokens, tokensPerSecond };
}

function parseGpuReading(raw: unknown, fallbackDeviceId?: string | null): GpuTemperatureReading | null {
    if (!isRecord(raw)) {
        return null;
    }
    const rawId = hasOwn(raw, "id")
        ? own(raw, "id")
        : hasOwn(raw, "gpu_id")
          ? own(raw, "gpu_id")
          : fallbackDeviceId;
    const id = sanitizeDisplayText(rawId, MAX_DISPLAY_ID_LENGTH);
    if (id === null) {
        return null;
    }
    const rawLabel = hasOwn(raw, "label")
        ? own(raw, "label")
        : hasOwn(raw, "name")
          ? own(raw, "name")
          : id;
    const label = sanitizeDisplayText(rawLabel, MAX_DISPLAY_LABEL_LENGTH) ?? id;
    const hasTempCamel = hasOwn(raw, "temperatureC");
    const hasTempSnake = hasOwn(raw, "temperature_c");
    const rawTemp = hasTempCamel ? own(raw, "temperatureC") : hasTempSnake ? own(raw, "temperature_c") : null;
    const temperatureC =
        rawTemp === null || rawTemp === undefined
            ? null
            : typeof rawTemp === "number"
              ? rawTemp
              : Number.NaN;
    return { id, label, temperatureC };
}

function isFleetRelevantEvent(event: ObservatoryEvent): boolean {
    const type = event.event_type;
    if (
        TRAINING_FLEET_SNAPSHOT_EVENT_TYPES.has(type) ||
        TRAINING_FLEET_RESET_EVENT_TYPES.has(type) ||
        TRAINING_EXPERT_EVENT_TYPES.has(type) ||
        TRAINING_GPU_EVENT_TYPES.has(type)
    ) {
        return true;
    }
    const attrs = isRecord(event.attributes) ? event.attributes : null;
    if (attrs === null) {
        return false;
    }
    if (hasOwn(attrs, "orrery_training_fleet") || hasOwn(attrs, "training_fleet")) {
        return true;
    }
    if (DEVICE_SAMPLE_EVENT_TYPES.has(type) && (hasOwn(attrs, "temperature_c") || hasOwn(attrs, "temperatureC"))) {
        return true;
    }
    return false;
}

/**
 * Selects the normalized E0–E31 Orrery training fleet snapshot and GPU thermal
 * readings visible at the current replay cursor.
 */
export function selectOrreryTrainingFleetSelection(visible: readonly ObservatoryEvent[]): OrreryTrainingFleetSelection {
    let firstRelevantIndex = -1;
    for (let i = 0; i < visible.length; i += 1) {
        const event = visible[i];
        if (event !== undefined && isFleetRelevantEvent(event)) {
            firstRelevantIndex = i;
            break;
        }
    }
    if (firstRelevantIndex === -1) {
        return EMPTY_FLEET_SELECTION;
    }

    const expertsById = new Map<string, ExpertTrainingTelemetry>();
    const gpusById = new Map<string, GpuTemperatureReading>();
    let synthetic = false;
    let matchedCount = 0;
    let lastMatchedKey = "none";

    for (let i = firstRelevantIndex; i < visible.length; i += 1) {
        const event = visible[i];
        if (event === undefined || !isFleetRelevantEvent(event)) {
            continue;
        }
        matchedCount += 1;
        lastMatchedKey = `${event.event_id}@${i}`;
        const type = event.event_type;
        const attrs = isRecord(event.attributes) ? event.attributes : null;

        if (TRAINING_FLEET_RESET_EVENT_TYPES.has(type)) {
            expertsById.clear();
            gpusById.clear();
            synthetic = false;
            continue;
        }
        if (attrs === null) {
            continue;
        }

        const hasAdditiveFleet = hasOwn(attrs, "orrery_training_fleet") || hasOwn(attrs, "training_fleet");
        if (TRAINING_FLEET_SNAPSHOT_EVENT_TYPES.has(type) || hasAdditiveFleet) {
            const rawPayload = hasOwn(attrs, "orrery_training_fleet")
                ? own(attrs, "orrery_training_fleet")
                : hasOwn(attrs, "training_fleet")
                  ? own(attrs, "training_fleet")
                  : attrs;
            if (rawPayload === null) {
                expertsById.clear();
                gpusById.clear();
                synthetic = false;
                continue;
            }
            if (!isRecord(rawPayload)) {
                continue;
            }
            const replace = own(rawPayload, "replace") !== false;
            const resetAll = own(rawPayload, "reset") === true;
            const hasExpertsField = hasOwn(rawPayload, "experts");
            const hasGpusField = hasOwn(rawPayload, "gpus");

            if (resetAll || (replace && (hasExpertsField || !hasGpusField))) {
                expertsById.clear();
            }
            if (resetAll || (replace && hasGpusField)) {
                gpusById.clear();
            }
            if (resetAll || (replace && hasExpertsField && hasGpusField)) {
                synthetic = false;
            }
            if (isEventSynthetic(event, rawPayload)) {
                synthetic = true;
            }

            const rawExperts = own(rawPayload, "experts");
            if (Array.isArray(rawExperts)) {
                for (const item of rawExperts) {
                    const parsed = parseExpertTelemetry(item);
                    if (parsed !== null) {
                        expertsById.set(parsed.id, parsed);
                    }
                }
            }
            const rawGpus = own(rawPayload, "gpus");
            if (Array.isArray(rawGpus)) {
                for (const item of rawGpus) {
                    const parsed = parseGpuReading(item, event.device_id);
                    if (parsed !== null) {
                        gpusById.set(parsed.id, parsed);
                    }
                }
            }
            continue;
        }

        if (TRAINING_EXPERT_EVENT_TYPES.has(type)) {
            const rawExpert = isRecord(own(attrs, "expert")) ? (own(attrs, "expert") as Record<string, unknown>) : attrs;
            const parsed = parseExpertTelemetry(rawExpert);
            if (parsed !== null) {
                expertsById.set(parsed.id, parsed);
                if (isEventSynthetic(event, rawExpert)) {
                    synthetic = true;
                }
            }
            continue;
        }

        if (TRAINING_GPU_EVENT_TYPES.has(type) || DEVICE_SAMPLE_EVENT_TYPES.has(type)) {
            const rawGpu = isRecord(own(attrs, "gpu")) ? (own(attrs, "gpu") as Record<string, unknown>) : attrs;
            const parsed = parseGpuReading(rawGpu, event.device_id);
            if (parsed !== null) {
                gpusById.set(parsed.id, parsed);
                if (isEventSynthetic(event, rawGpu)) {
                    synthetic = true;
                }
            }
        }
    }

    return {
        snapshot: {
            experts: Array.from(expertsById.values()),
            gpus: Array.from(gpusById.values()),
        },
        synthetic,
        hasTelemetry: true,
        signature: `${lastMatchedKey}|${matchedCount}|${expertsById.size}|${gpusById.size}|${synthetic}`,
    };
}

/** Convenience pure snapshot selector returning `OrreryTrainingFleetSnapshot`. */
export function selectOrreryTrainingFleetSnapshot(visible: readonly ObservatoryEvent[]): OrreryTrainingFleetSnapshot {
    return selectOrreryTrainingFleetSelection(visible).snapshot;
}

/** Creates the Observatory Overview panel for W33-L05 Three-Tier Expert Residency. */
export function createObservatoryThreeTierResidencyPanel(): ObservatoryPanel & { readonly id: RegisteredPanelId } {
    let lastContainer: HTMLElement | null = null;
    let lastSignature = "";
    let currentInputs: ResidencyInputs | null = null;
    const inner = createThreeTierResidencyPanel<ObservatoryEvent>(
        (visible) => currentInputs ?? selectThreeTierResidencyInputs(visible),
    );
    return {
        id: THREE_TIER_RESIDENCY_PANEL_ID,
        title: inner.title,
        render(container: HTMLElement, ctx: PanelContext): void {
            const selected = selectThreeTierResidencySelection(ctx.visible);
            const signature = `${selected.signature}|ctx:${ctx.synthetic}`;
            if (container === lastContainer && container.childNodes.length > 0 && signature === lastSignature) {
                return;
            }
            lastContainer = container;
            lastSignature = signature;
            currentInputs = selected;
            inner.render(container, ctx);
        },
    };
}

/** Creates the Observatory Overview panel for W34-L12 Orrery E0–E31 Training Fleet. */
export function createObservatoryTrainingFleetPanel(): ObservatoryPanel & { readonly id: RegisteredPanelId } {
    let lastContainer: HTMLElement | null = null;
    let lastSignature = "";
    let currentSelection: OrreryTrainingFleetPanelInput | null = null;
    const inner = createOrreryTrainingFleetPanel<ObservatoryEvent>(
        (visible) => currentSelection ?? { snapshot: selectOrreryTrainingFleetSnapshot(visible) },
    );
    return {
        id: ORRERY_TRAINING_FLEET_PANEL_ID,
        title: inner.title,
        render(container: HTMLElement, ctx: PanelContext): void {
            const selected = selectOrreryTrainingFleetSelection(ctx.visible);
            const signature = `${selected.signature}|ctx:${ctx.synthetic}`;
            if (container === lastContainer && container.childNodes.length > 0 && signature === lastSignature) {
                return;
            }
            lastContainer = container;
            lastSignature = signature;
            currentSelection = selected;
            inner.render(container, ctx);
        },
    };
}

/** Authoritative list of Overview extra panels mounted by `src/renderer/main.ts`. */
export function createRegisteredPanels(): ObservatoryPanel[] {
    return [
        new XrayPanel(),
        createObservatoryThreeTierResidencyPanel(),
        createObservatoryTrainingFleetPanel(),
    ];
}
