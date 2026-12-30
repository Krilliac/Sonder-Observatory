/**
 * Replay-cursor event selectors and ObservatoryPanel registrations for SO-01:
 * - W33-L05 Three-Tier Expert Residency Panel (`three-tier-residency`)
 * - W34-L12 Orrery E0–E31 Training Fleet Dashboard Panel (`orrery-training-fleet`)
 *
 * Uses HistoryIndexCache + snapshotBacking sparse indexing over ordered session
 * histories so 200k-event scrubs and dense snapshot streams execute in O(log K)
 * without rescanning or re-sanitizing superseded history.
 */
import type { ObservatoryEvent } from "../protocol/events";
import { HistoryIndexCache, isOrdered, type HistoryChange } from "../replay/lookup";
import { snapshotBacking } from "../replay/session";
import { XrayPanel } from "../xray/panel";
import {
    createOrreryTrainingFleetPanel,
    ORRERY_TRAINING_FLEET_PANEL_ID,
    type OrreryTrainingFleetPanelInput,
} from "./OrreryTrainingFleetPanel";
import {
    EXPERT_ID_SET,
    MAX_DISPLAY_ID_LENGTH,
    MAX_DISPLAY_LABEL_LENGTH,
    MAX_FLEET_GPUS,
    sanitizeDisplayText,
    type ExpertTrainingTelemetry,
    type GpuTemperatureReading,
    type OrreryTrainingFleetSnapshot,
} from "./orreryTrainingFleetModel";
import type { ObservatoryPanel, PanelContext } from "./panels";
import {
    createThreeTierResidencyPanel,
    THREE_TIER_RESIDENCY_PANEL_ID,
    type ResidencyInputs,
} from "./ThreeTierResidencyPanel";

/** Default freshness limit (5 s) when a link probe event omits `max_age_ms`. */
export const DEFAULT_LAYER_LINK_MAX_AGE_MS = 5_000;

/** Compact Overview hint shown when a session carries no Orrery training fleet telemetry. */
export const ORRERY_TRAINING_FLEET_EMPTY_HINT =
    "No Orrery E0–E31 training fleet telemetry at this cursor.";

const FLEET_CHECKPOINT_STRIDE = 256;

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
    "node1.link.sample",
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

type Events = readonly ObservatoryEvent[];

let nextEventObjectToken = 1;
const eventObjectTokens = new WeakMap<ObservatoryEvent, number>();

/**
 * WeakMap-backed monotonic identity token per `ObservatoryEvent` reference so
 * replacing one session with another in the same container never collides even
 * when `session_id`, `event_id`, and array index match.
 */
function eventIdentityKey(event: ObservatoryEvent, position: number): string {
    let tok = eventObjectTokens.get(event);
    if (tok === undefined) {
        tok = nextEventObjectToken;
        nextEventObjectToken += 1;
        eventObjectTokens.set(event, tok);
    }
    return `${event.session_id}#${tok}:${event.event_id}@${position}`;
}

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

function clampLimit(totalLength: number, count?: number): number {
    if (count === undefined) {
        return totalLength;
    }
    if (Number.isNaN(count)) {
        return 0;
    }
    return Math.max(0, Math.min(totalLength, Math.floor(count)));
}

/** Count of ascending `positions` strictly below `limit`. */
function countPositionsBelow(positions: readonly number[], limit: number): number {
    let lo = 0;
    let hi = positions.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (positions[mid]! < limit) {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    return lo;
}

function resolvePanelTarget(ctx: {
    readonly visible: Events;
    readonly all?: Events;
}): { readonly source: Events; readonly count: number } {
    const { visible, all } = ctx;
    if (
        all !== undefined &&
        visible.length <= all.length &&
        (visible === all ||
            visible.length === 0 ||
            (visible[0] === all[0] && visible[visible.length - 1] === all[visible.length - 1]))
    ) {
        return { source: all, count: visible.length };
    }
    return { source: visible, count: visible.length };
}

// ---------------------------------------------------------------------------
// W33-L05 Three-Tier Expert Residency Selector & Sparse History Index
// ---------------------------------------------------------------------------

export interface SelectedResidencyInputs extends ResidencyInputs {
    readonly signature: string;
}

function isResidencyPlanEvent(event: ObservatoryEvent): boolean {
    const type = event.event_type;
    if (RESIDENCY_PLAN_EVENT_TYPES.has(type) || RESIDENCY_CLEAR_EVENT_TYPES.has(type)) {
        return true;
    }
    const attrs = isRecord(event.attributes) ? event.attributes : null;
    if (attrs === null) {
        return false;
    }
    if (type === "model.unload" && own(attrs, "clear_residency_plan") === true) {
        return true;
    }
    if (
        (type === "model.load.completed" || type === "session.created") &&
        (hasOwn(attrs, "three_tier_residency_plan") || hasOwn(attrs, "residency_plan"))
    ) {
        return true;
    }
    return false;
}

function isLayerLinkEvent(event: ObservatoryEvent): boolean {
    const type = event.event_type;
    const attrs = isRecord(event.attributes) ? event.attributes : null;
    if (attrs === null) {
        return false;
    }
    if (LAYER_LINK_EVENT_TYPES.has(type)) {
        return true;
    }
    if (hasOwn(attrs, "layer_link")) {
        return true;
    }
    if (RESIDENCY_PLAN_EVENT_TYPES.has(type) && hasOwn(attrs, "link")) {
        return true;
    }
    return false;
}

function extractPlanFromEvent(event: ObservatoryEvent, position: number): { plan: unknown; planKey: string } {
    const type = event.event_type;
    const attrs = isRecord(event.attributes) ? event.attributes : null;
    const idKey = eventIdentityKey(event, position);

    if (
        RESIDENCY_CLEAR_EVENT_TYPES.has(type) ||
        (type === "model.unload" && attrs !== null && own(attrs, "clear_residency_plan") === true)
    ) {
        return { plan: undefined, planKey: `cleared:${idKey}` };
    }
    if (RESIDENCY_PLAN_EVENT_TYPES.has(type)) {
        let plan: unknown;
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
        return {
            plan,
            planKey: plan === undefined ? `cleared:${idKey}` : idKey,
        };
    }
    const candidate =
        attrs !== null && hasOwn(attrs, "three_tier_residency_plan")
            ? own(attrs, "three_tier_residency_plan")
            : attrs !== null
              ? own(attrs, "residency_plan")
              : undefined;
    const plan = candidate === null ? undefined : candidate;
    return {
        plan,
        planKey: plan === undefined ? `cleared:${idKey}` : idKey,
    };
}

function normalizeLinkSampleAtCursor(
    rawLink: unknown,
    event: ObservatoryEvent,
    cursorMonoNs: number | null,
): { link: unknown; ageKey: string; linkSynthetic: boolean } {
    if (!isRecord(rawLink)) {
        return { link: rawLink, ageKey: "non-record", linkSynthetic: false };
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
    let linkSynthetic = producerSynthetic;
    if (hasOwn(rawLink, "synthetic")) {
        const rawSyn = own(rawLink, "synthetic");
        if (typeof rawSyn === "boolean") {
            linkSynthetic = rawSyn || producerSynthetic;
            synthetic = linkSynthetic;
        } else {
            synthetic = rawSyn;
        }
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
        linkSynthetic,
    };
}

function extractLinkFromEvent(
    event: ObservatoryEvent,
    position: number,
    cursorMonoNs: number | null,
): { link: unknown; linkKey: string; linkAgeKey: string; linkSynthetic: boolean } {
    const attrs = isRecord(event.attributes) ? event.attributes : null;
    const idKey = eventIdentityKey(event, position);
    if (attrs === null) {
        return { link: undefined, linkKey: `cleared:${idKey}`, linkAgeKey: "none", linkSynthetic: false };
    }
    const raw = LAYER_LINK_EVENT_TYPES.has(event.event_type)
        ? hasOwn(attrs, "layer_link")
            ? own(attrs, "layer_link")
            : hasOwn(attrs, "link")
              ? own(attrs, "link")
              : attrs
        : hasOwn(attrs, "layer_link")
          ? own(attrs, "layer_link")
          : own(attrs, "link");
    if (raw === null) {
        return { link: undefined, linkKey: `cleared:${idKey}`, linkAgeKey: "none", linkSynthetic: false };
    }
    const normalized = normalizeLinkSampleAtCursor(raw, event, cursorMonoNs);
    return {
        link: normalized.link,
        linkKey: idKey,
        linkAgeKey: normalized.ageKey,
        linkSynthetic: normalized.linkSynthetic,
    };
}

function buildResidencyResult(
    plan: unknown,
    planKey: string,
    link: unknown,
    linkKey: string,
    linkAgeKey: string,
    linkSynthetic: boolean,
): SelectedResidencyInputs {
    // Preload plan provenance and Node1 link-probe provenance are strictly independent:
    // planSynthetic must never turn a real live link probe into "Synthetic link".
    const signature = `${planKey}|${linkKey}|${linkAgeKey}|${linkSynthetic}`;
    return {
        ...(plan !== undefined ? { plan } : {}),
        ...(link !== undefined ? { link } : {}),
        ...(linkSynthetic ? { synthetic: true } : {}),
        signature,
    };
}

const EMPTY_RESIDENCY_SELECTION: SelectedResidencyInputs = Object.freeze({
    signature: "none|none|none|false",
});

class ResidencyHistoryIndex {
    private indexed = 0;
    private readonly planPositions: number[] = [];
    private readonly linkPositions: number[] = [];

    constructor(private data: Events) {}

    setBacking(data: Events): void {
        this.data = data;
    }

    at(limit: number): SelectedResidencyInputs {
        if (limit <= 0) {
            return EMPTY_RESIDENCY_SELECTION;
        }
        while (this.indexed < limit) {
            const event = this.data[this.indexed];
            if (event !== undefined) {
                if (isResidencyPlanEvent(event)) {
                    this.planPositions.push(this.indexed);
                }
                if (isLayerLinkEvent(event)) {
                    this.linkPositions.push(this.indexed);
                }
            }
            this.indexed += 1;
        }

        const planCount = countPositionsBelow(this.planPositions, limit);
        const linkCount = countPositionsBelow(this.linkPositions, limit);
        if (planCount === 0 && linkCount === 0) {
            return EMPTY_RESIDENCY_SELECTION;
        }

        const lastEvent = this.data[limit - 1];
        const cursorMonoNs = lastEvent !== undefined && isNonNegSafeInt(lastEvent.mono_ns) ? lastEvent.mono_ns : null;

        let plan: unknown = undefined;
        let planKey = "none";
        if (planCount > 0) {
            const pos = this.planPositions[planCount - 1]!;
            const ev = this.data[pos];
            if (ev !== undefined) {
                const extracted = extractPlanFromEvent(ev, pos);
                plan = extracted.plan;
                planKey = extracted.planKey;
            }
        }

        let link: unknown = undefined;
        let linkKey = "none";
        let linkAgeKey = "none";
        let linkSynthetic = false;
        if (linkCount > 0) {
            const pos = this.linkPositions[linkCount - 1]!;
            const ev = this.data[pos];
            if (ev !== undefined) {
                const extracted = extractLinkFromEvent(ev, pos, cursorMonoNs);
                link = extracted.link;
                linkKey = extracted.linkKey;
                linkAgeKey = extracted.linkAgeKey;
                linkSynthetic = extracted.linkSynthetic;
            }
        }

        return buildResidencyResult(plan, planKey, link, linkKey, linkAgeKey, linkSynthetic);
    }

    rebase(nextData: Events, change: HistoryChange): void {
        this.data = nextData;
        if (change.dropped > 0) {
            const gonePlans = countPositionsBelow(this.planPositions, change.dropped);
            this.planPositions.splice(0, gonePlans);
            for (let k = 0; k < this.planPositions.length; k += 1) {
                this.planPositions[k] = this.planPositions[k]! - change.dropped;
            }
            const goneLinks = countPositionsBelow(this.linkPositions, change.dropped);
            this.linkPositions.splice(0, goneLinks);
            for (let k = 0; k < this.linkPositions.length; k += 1) {
                this.linkPositions[k] = this.linkPositions[k]! - change.dropped;
            }
            this.indexed = Math.max(0, this.indexed - change.dropped);
        }
        if (this.indexed > change.stable) {
            this.planPositions.length = countPositionsBelow(this.planPositions, change.stable);
            this.linkPositions.length = countPositionsBelow(this.linkPositions, change.stable);
            this.indexed = change.stable;
        }
    }
}

const residencyIndexCache = new HistoryIndexCache<ResidencyHistoryIndex>((index, next, change) => {
    const box = snapshotBacking(next);
    index.rebase(box !== null ? box.backing : next, change);
    return true;
});

function selectResidencyCold(events: Events, limit: number): SelectedResidencyInputs {
    if (limit <= 0) {
        return EMPTY_RESIDENCY_SELECTION;
    }
    const lastEvent = events[limit - 1];
    const cursorMonoNs = lastEvent !== undefined && isNonNegSafeInt(lastEvent.mono_ns) ? lastEvent.mono_ns : null;

    let planResolved = false;
    let plan: unknown = undefined;
    let planKey = "none";

    let linkResolved = false;
    let link: unknown = undefined;
    let linkKey = "none";
    let linkAgeKey = "none";
    let linkSynthetic = false;

    for (let i = limit - 1; i >= 0 && (!planResolved || !linkResolved); i -= 1) {
        const event = events[i];
        if (event === undefined) {
            continue;
        }
        if (!linkResolved && isLayerLinkEvent(event)) {
            linkResolved = true;
            const extracted = extractLinkFromEvent(event, i, cursorMonoNs);
            link = extracted.link;
            linkKey = extracted.linkKey;
            linkAgeKey = extracted.linkAgeKey;
            linkSynthetic = extracted.linkSynthetic;
        }
        if (!planResolved && isResidencyPlanEvent(event)) {
            planResolved = true;
            const extracted = extractPlanFromEvent(event, i);
            plan = extracted.plan;
            planKey = extracted.planKey;
        }
    }

    if (!planResolved && !linkResolved) {
        return EMPTY_RESIDENCY_SELECTION;
    }
    return buildResidencyResult(plan, planKey, link, linkKey, linkAgeKey, linkSynthetic);
}

/**
 * Selects the three-tier residency preload plan and independent Node1
 * (`10.77.0.2`) layer-link health sample visible at `events[0..count)`.
 */
export function selectThreeTierResidencySelection(
    events: Events,
    count?: number,
): SelectedResidencyInputs {
    if (!isOrdered(events)) {
        return selectResidencyCold(events, clampLimit(events.length, count));
    }
    const box = snapshotBacking(events);
    const totalLen = box !== null ? box.len : events.length;
    const limit = clampLimit(totalLen, count);
    const data = box !== null ? box.backing : events;
    let index = residencyIndexCache.get(events);
    if (!index) {
        index = new ResidencyHistoryIndex(data);
        residencyIndexCache.set(events, index);
    } else {
        index.setBacking(data);
    }
    return index.at(limit);
}

/** Pure selector compatible directly with `createThreeTierResidencyPanel`. */
export function selectThreeTierResidencyInputs(
    events: Events,
    count?: number,
): ResidencyInputs {
    const { plan, link, synthetic } = selectThreeTierResidencySelection(events, count);
    return {
        ...(plan !== undefined ? { plan } : {}),
        ...(link !== undefined ? { link } : {}),
        ...(synthetic !== undefined ? { synthetic } : {}),
    };
}

// ---------------------------------------------------------------------------
// W34-L12 Orrery E0–E31 Training Fleet Selector & Sparse Barrier Index
// ---------------------------------------------------------------------------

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

interface RetainedExpertEntry {
    readonly telemetry: ExpertTrainingTelemetry;
    readonly synthetic: boolean;
}

interface RetainedGpuEntry {
    readonly id: string;
    readonly rawLabel: unknown;
    readonly temperatureC: number | null;
    readonly synthetic: boolean;
}

interface FleetFoldState {
    readonly expertsById: Map<string, RetainedExpertEntry>;
    readonly gpusById: Map<string, RetainedGpuEntry>;
    expertsBaseSynthetic: boolean;
    gpusBaseSynthetic: boolean;
}

interface FleetBarrierInfo {
    readonly wipesExperts: boolean;
    readonly wipesGpus: boolean;
    readonly isReset: boolean;
}

function createEmptyFoldState(): FleetFoldState {
    return {
        expertsById: new Map(),
        gpusById: new Map(),
        expertsBaseSynthetic: false,
        gpusBaseSynthetic: false,
    };
}

function cloneFoldState(state: FleetFoldState): FleetFoldState {
    return {
        expertsById: new Map(state.expertsById),
        gpusById: new Map(state.gpusById),
        expertsBaseSynthetic: state.expertsBaseSynthetic,
        gpusBaseSynthetic: state.gpusBaseSynthetic,
    };
}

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

function parseCanonicalExpertId(rawId: unknown): string | null {
    if (typeof rawId !== "string" || rawId.length === 0 || rawId.length > MAX_DISPLAY_ID_LENGTH) {
        return null;
    }
    if (EXPERT_ID_SET.has(rawId)) {
        return rawId;
    }
    const cleaned = sanitizeDisplayText(rawId, MAX_DISPLAY_ID_LENGTH);
    return cleaned !== null && EXPERT_ID_SET.has(cleaned) ? cleaned : null;
}

function parseExpertTelemetry(raw: unknown): ExpertTrainingTelemetry | null {
    if (!isRecord(raw)) {
        return null;
    }
    const rawId = hasOwn(raw, "id") ? own(raw, "id") : own(raw, "expert_id");
    const id = parseCanonicalExpertId(rawId);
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

function parseGpuEntry(
    raw: unknown,
    fallbackDeviceId: string | null | undefined,
    entrySynthetic: boolean,
): RetainedGpuEntry | null {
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
    const hasTempCamel = hasOwn(raw, "temperatureC");
    const hasTempSnake = hasOwn(raw, "temperature_c");
    const rawTemp = hasTempCamel ? own(raw, "temperatureC") : hasTempSnake ? own(raw, "temperature_c") : null;
    const temperatureC =
        rawTemp === null || rawTemp === undefined
            ? null
            : typeof rawTemp === "number"
              ? rawTemp
              : Number.NaN;
    return { id, rawLabel, temperatureC, synthetic: entrySynthetic };
}

function upsertBoundedGpu(gpusById: Map<string, RetainedGpuEntry>, entry: RetainedGpuEntry): void {
    if (!gpusById.has(entry.id) && gpusById.size >= MAX_FLEET_GPUS) {
        return;
    }
    gpusById.set(entry.id, entry);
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

const NON_BARRIER_INFO: FleetBarrierInfo = Object.freeze({
    wipesExperts: false,
    wipesGpus: false,
    isReset: false,
});

const FULL_RESET_BARRIER_INFO: FleetBarrierInfo = Object.freeze({
    wipesExperts: true,
    wipesGpus: true,
    isReset: true,
});

function classifyFleetBarrier(event: ObservatoryEvent): FleetBarrierInfo {
    const type = event.event_type;
    if (TRAINING_FLEET_RESET_EVENT_TYPES.has(type)) {
        return FULL_RESET_BARRIER_INFO;
    }
    const attrs = isRecord(event.attributes) ? event.attributes : null;
    if (attrs === null) {
        return NON_BARRIER_INFO;
    }
    const hasAdditiveFleet = hasOwn(attrs, "orrery_training_fleet") || hasOwn(attrs, "training_fleet");
    if (!TRAINING_FLEET_SNAPSHOT_EVENT_TYPES.has(type) && !hasAdditiveFleet) {
        return NON_BARRIER_INFO;
    }
    const rawPayload = hasOwn(attrs, "orrery_training_fleet")
        ? own(attrs, "orrery_training_fleet")
        : hasOwn(attrs, "training_fleet")
          ? own(attrs, "training_fleet")
          : attrs;
    if (rawPayload === null) {
        return FULL_RESET_BARRIER_INFO;
    }
    if (!isRecord(rawPayload)) {
        return NON_BARRIER_INFO;
    }
    if (own(rawPayload, "reset") === true) {
        return { wipesExperts: true, wipesGpus: true, isReset: false };
    }
    const replace = own(rawPayload, "replace") !== false;
    if (!replace) {
        return NON_BARRIER_INFO;
    }
    const hasExpertsField = hasOwn(rawPayload, "experts");
    const hasGpusField = hasOwn(rawPayload, "gpus");
    return {
        wipesExperts: hasExpertsField || !hasGpusField,
        wipesGpus: hasGpusField,
        isReset: false,
    };
}

function applyFleetEvent(
    state: FleetFoldState,
    event: ObservatoryEvent,
    applyExperts: boolean,
    applyGpus: boolean,
): void {
    const type = event.event_type;
    if (TRAINING_FLEET_RESET_EVENT_TYPES.has(type)) {
        if (applyExperts) {
            state.expertsById.clear();
            state.expertsBaseSynthetic = false;
        }
        if (applyGpus) {
            state.gpusById.clear();
            state.gpusBaseSynthetic = false;
        }
        return;
    }
    const attrs = isRecord(event.attributes) ? event.attributes : null;
    if (attrs === null) {
        return;
    }

    const hasAdditiveFleet = hasOwn(attrs, "orrery_training_fleet") || hasOwn(attrs, "training_fleet");
    if (TRAINING_FLEET_SNAPSHOT_EVENT_TYPES.has(type) || hasAdditiveFleet) {
        const rawPayload = hasOwn(attrs, "orrery_training_fleet")
            ? own(attrs, "orrery_training_fleet")
            : hasOwn(attrs, "training_fleet")
              ? own(attrs, "training_fleet")
              : attrs;
        if (rawPayload === null) {
            if (applyExperts) {
                state.expertsById.clear();
                state.expertsBaseSynthetic = false;
            }
            if (applyGpus) {
                state.gpusById.clear();
                state.gpusBaseSynthetic = false;
            }
            return;
        }
        if (!isRecord(rawPayload)) {
            return;
        }
        const replace = own(rawPayload, "replace") !== false;
        const resetAll = own(rawPayload, "reset") === true;
        const hasExpertsField = hasOwn(rawPayload, "experts");
        const hasGpusField = hasOwn(rawPayload, "gpus");
        const payloadSynthetic = isEventSynthetic(event, rawPayload);

        if (applyExperts) {
            if (resetAll || (replace && (hasExpertsField || !hasGpusField))) {
                state.expertsById.clear();
                state.expertsBaseSynthetic = payloadSynthetic;
            }
            const rawExperts = own(rawPayload, "experts");
            if (Array.isArray(rawExperts)) {
                for (const item of rawExperts) {
                    const parsed = parseExpertTelemetry(item);
                    if (parsed !== null) {
                        const itemSynthetic =
                            payloadSynthetic || (isRecord(item) && own(item, "synthetic") === true);
                        state.expertsById.set(parsed.id, { telemetry: parsed, synthetic: itemSynthetic });
                    }
                }
            }
        }

        if (applyGpus) {
            if (resetAll || (replace && hasGpusField)) {
                state.gpusById.clear();
                state.gpusBaseSynthetic = payloadSynthetic;
            }
            const rawGpus = own(rawPayload, "gpus");
            if (Array.isArray(rawGpus)) {
                for (const item of rawGpus) {
                    const itemSynthetic =
                        payloadSynthetic || (isRecord(item) && own(item, "synthetic") === true);
                    const parsed = parseGpuEntry(item, event.device_id, itemSynthetic);
                    if (parsed !== null) {
                        upsertBoundedGpu(state.gpusById, parsed);
                    }
                }
            }
        }
        return;
    }

    if (TRAINING_EXPERT_EVENT_TYPES.has(type)) {
        if (!applyExperts) {
            return;
        }
        const rawExpert = isRecord(own(attrs, "expert")) ? (own(attrs, "expert") as Record<string, unknown>) : attrs;
        const parsed = parseExpertTelemetry(rawExpert);
        if (parsed !== null) {
            state.expertsById.set(parsed.id, {
                telemetry: parsed,
                synthetic: isEventSynthetic(event, rawExpert),
            });
        }
        return;
    }

    if (TRAINING_GPU_EVENT_TYPES.has(type) || DEVICE_SAMPLE_EVENT_TYPES.has(type)) {
        if (!applyGpus) {
            return;
        }
        const rawGpu = isRecord(own(attrs, "gpu")) ? (own(attrs, "gpu") as Record<string, unknown>) : attrs;
        const parsed = parseGpuEntry(rawGpu, event.device_id, isEventSynthetic(event, rawGpu));
        if (parsed !== null) {
            upsertBoundedGpu(state.gpusById, parsed);
        }
    }
}

function finalizeFleetSelection(
    state: FleetFoldState,
    lastEvent: ObservatoryEvent,
    lastPos: number,
    matchedCount: number,
    barrierKey: string,
): OrreryTrainingFleetSelection {
    const experts: ExpertTrainingTelemetry[] = [];
    let anyExpertSynthetic = false;
    for (const entry of state.expertsById.values()) {
        experts.push(entry.telemetry);
        if (entry.synthetic) {
            anyExpertSynthetic = true;
        }
    }

    const gpus: GpuTemperatureReading[] = [];
    let anyGpuSynthetic = false;
    for (const entry of state.gpusById.values()) {
        // Sanitize labels only on the <= 32 winning retained GPUs.
        const label = sanitizeDisplayText(entry.rawLabel, MAX_DISPLAY_LABEL_LENGTH) ?? entry.id;
        gpus.push({
            id: entry.id,
            label,
            temperatureC: entry.temperatureC,
        });
        if (entry.synthetic) {
            anyGpuSynthetic = true;
        }
    }

    const expertsSynthetic = state.expertsById.size > 0 ? anyExpertSynthetic : state.expertsBaseSynthetic;
    const gpusSynthetic = state.gpusById.size > 0 ? anyGpuSynthetic : state.gpusBaseSynthetic;
    const synthetic = expertsSynthetic || gpusSynthetic;
    const lastIdKey = eventIdentityKey(lastEvent, lastPos);

    return {
        snapshot: { experts, gpus },
        synthetic,
        hasTelemetry: true,
        signature: `${lastIdKey}|m:${matchedCount}|b:${barrierKey}|e:${experts.length}|g:${gpus.length}|s:${synthetic}`,
    };
}

class FleetHistoryIndex {
    private indexed = 0;
    private readonly positions: number[] = [];
    private readonly barriers: (FleetBarrierInfo | undefined)[] = [];
    private readonly checkpoints = new Map<number, FleetFoldState>();
    private highestCheckpoint = 0;
    private lastLo = -1;
    private lastResult: OrreryTrainingFleetSelection = EMPTY_FLEET_SELECTION;

    constructor(private data: Events) {}

    setBacking(data: Events): void {
        this.data = data;
    }

    private barrierAt(k: number): FleetBarrierInfo {
        let info = this.barriers[k];
        if (info === undefined) {
            const ev = this.data[this.positions[k]!];
            info = ev !== undefined ? classifyFleetBarrier(ev) : NON_BARRIER_INFO;
            this.barriers[k] = info;
        }
        return info;
    }

    private ensureCheckpointsThrough(targetCp: number): FleetFoldState {
        const existing = this.checkpoints.get(targetCp);
        if (existing !== undefined) {
            return cloneFoldState(existing);
        }
        const start = this.highestCheckpoint;
        const state =
            start > 0
                ? cloneFoldState(this.checkpoints.get(start)!)
                : createEmptyFoldState();
        for (let k = start; k < targetCp; k += 1) {
            const ev = this.data[this.positions[k]!];
            if (ev !== undefined) {
                applyFleetEvent(state, ev, true, true);
            }
            const nextCount = k + 1;
            if (nextCount % FLEET_CHECKPOINT_STRIDE === 0) {
                this.checkpoints.set(nextCount, cloneFoldState(state));
                this.highestCheckpoint = nextCount;
            }
        }
        return state;
    }

    at(limit: number): OrreryTrainingFleetSelection {
        if (limit <= 0) {
            return EMPTY_FLEET_SELECTION;
        }
        while (this.indexed < limit) {
            const event = this.data[this.indexed];
            if (event !== undefined && isFleetRelevantEvent(event)) {
                this.positions.push(this.indexed);
                this.barriers.push(undefined);
            }
            this.indexed += 1;
        }

        const lo = countPositionsBelow(this.positions, limit);
        if (lo === 0) {
            return EMPTY_FLEET_SELECTION;
        }
        if (lo === this.lastLo) {
            return this.lastResult;
        }

        let expertsStart = 0;
        let gpusStart = 0;
        let expertsFound = false;
        let gpusFound = false;
        const scanFloor = Math.max(0, lo - FLEET_CHECKPOINT_STRIDE);

        for (let k = lo - 1; k >= scanFloor && (!expertsFound || !gpusFound); k -= 1) {
            const b = this.barrierAt(k);
            if (!expertsFound && b.wipesExperts) {
                expertsStart = b.isReset ? k + 1 : k;
                expertsFound = true;
            }
            if (!gpusFound && b.wipesGpus) {
                gpusStart = b.isReset ? k + 1 : k;
                gpusFound = true;
            }
        }

        let state: FleetFoldState;
        let barrierKey: string;
        if (expertsFound && gpusFound) {
            state = createEmptyFoldState();
            const foldStart = Math.min(expertsStart, gpusStart);
            for (let k = foldStart; k < lo; k += 1) {
                const ev = this.data[this.positions[k]!];
                if (ev !== undefined) {
                    applyFleetEvent(state, ev, k >= expertsStart, k >= gpusStart);
                }
            }
            const barrierPos = foldStart < lo ? this.positions[foldStart]! : this.positions[lo - 1]!;
            const barrierEv = this.data[barrierPos];
            barrierKey = barrierEv !== undefined ? eventIdentityKey(barrierEv, barrierPos) : String(foldStart);
        } else {
            const targetCp = Math.floor(lo / FLEET_CHECKPOINT_STRIDE) * FLEET_CHECKPOINT_STRIDE;
            state = targetCp > 0 ? this.ensureCheckpointsThrough(targetCp) : createEmptyFoldState();
            for (let k = targetCp; k < lo; k += 1) {
                const ev = this.data[this.positions[k]!];
                if (ev !== undefined) {
                    applyFleetEvent(state, ev, true, true);
                }
            }
            const firstPos = this.positions[0]!;
            const firstEv = this.data[firstPos];
            barrierKey = firstEv !== undefined ? eventIdentityKey(firstEv, firstPos) : "cp0";
        }

        const lastPos = this.positions[lo - 1]!;
        const lastEv = this.data[lastPos]!;
        const result = finalizeFleetSelection(state, lastEv, lastPos, lo, barrierKey);
        this.lastLo = lo;
        this.lastResult = result;
        return result;
    }

    rebase(nextData: Events, change: HistoryChange): void {
        this.data = nextData;
        let invalid = false;
        if (change.dropped > 0) {
            const gone = countPositionsBelow(this.positions, change.dropped);
            this.positions.splice(0, gone);
            this.barriers.splice(0, gone);
            for (let k = 0; k < this.positions.length; k += 1) {
                this.positions[k] = this.positions[k]! - change.dropped;
            }
            this.indexed = Math.max(0, this.indexed - change.dropped);
            this.checkpoints.clear();
            this.highestCheckpoint = 0;
            invalid = true;
        }
        if (this.indexed > change.stable) {
            const kept = countPositionsBelow(this.positions, change.stable);
            invalid ||= this.lastLo > kept;
            this.positions.length = kept;
            this.barriers.length = kept;
            this.indexed = change.stable;
            if (this.highestCheckpoint > kept) {
                for (const cp of this.checkpoints.keys()) {
                    if (cp > kept) {
                        this.checkpoints.delete(cp);
                    }
                }
                this.highestCheckpoint = Math.floor(kept / FLEET_CHECKPOINT_STRIDE) * FLEET_CHECKPOINT_STRIDE;
                while (this.highestCheckpoint > 0 && !this.checkpoints.has(this.highestCheckpoint)) {
                    this.highestCheckpoint -= FLEET_CHECKPOINT_STRIDE;
                }
            }
        }
        if (invalid) {
            this.lastLo = -1;
        }
    }
}

const fleetIndexCache = new HistoryIndexCache<FleetHistoryIndex>((index, next, change) => {
    const box = snapshotBacking(next);
    index.rebase(box !== null ? box.backing : next, change);
    return true;
});

/** Unmarked plain-array fallback using backward barrier discovery before folding. */
function selectFleetCold(events: Events, limit: number): OrreryTrainingFleetSelection {
    if (limit <= 0) {
        return EMPTY_FLEET_SELECTION;
    }
    let lastPos = -1;
    let matchedCount = 0;
    let expertsStart = 0;
    let gpusStart = 0;
    let expertsFound = false;
    let gpusFound = false;

    for (let i = limit - 1; i >= 0; i -= 1) {
        const ev = events[i];
        if (ev === undefined || !isFleetRelevantEvent(ev)) {
            continue;
        }
        if (lastPos === -1) {
            lastPos = i;
        }
        matchedCount += 1;
        if (!expertsFound || !gpusFound) {
            const b = classifyFleetBarrier(ev);
            if (!expertsFound && b.wipesExperts) {
                expertsStart = b.isReset ? i + 1 : i;
                expertsFound = true;
            }
            if (!gpusFound && b.wipesGpus) {
                gpusStart = b.isReset ? i + 1 : i;
                gpusFound = true;
            }
            if (expertsFound && gpusFound) {
                break;
            }
        }
    }

    if (lastPos === -1) {
        return EMPTY_FLEET_SELECTION;
    }

    const foldStart = Math.min(expertsStart, gpusStart);
    const state = createEmptyFoldState();
    let barrierEv: ObservatoryEvent | undefined;
    let barrierPos = foldStart;
    for (let i = foldStart; i <= lastPos; i += 1) {
        const ev = events[i];
        if (ev !== undefined && isFleetRelevantEvent(ev)) {
            if (barrierEv === undefined) {
                barrierEv = ev;
                barrierPos = i;
            }
            applyFleetEvent(state, ev, i >= expertsStart, i >= gpusStart);
        }
    }
    const lastEv = events[lastPos]!;
    const barrierKey = barrierEv !== undefined ? eventIdentityKey(barrierEv, barrierPos) : String(foldStart);
    return finalizeFleetSelection(state, lastEv, lastPos, matchedCount, barrierKey);
}

/**
 * Selects the normalized E0–E31 Orrery training fleet snapshot and GPU thermal
 * readings visible at `events[0..count)`.
 */
export function selectOrreryTrainingFleetSelection(
    events: Events,
    count?: number,
): OrreryTrainingFleetSelection {
    if (!isOrdered(events)) {
        return selectFleetCold(events, clampLimit(events.length, count));
    }
    const box = snapshotBacking(events);
    const totalLen = box !== null ? box.len : events.length;
    const limit = clampLimit(totalLen, count);
    const data = box !== null ? box.backing : events;
    let index = fleetIndexCache.get(events);
    if (!index) {
        index = new FleetHistoryIndex(data);
        fleetIndexCache.set(events, index);
    } else {
        index.setBacking(data);
    }
    return index.at(limit);
}

/** Convenience pure snapshot selector returning `OrreryTrainingFleetSnapshot`. */
export function selectOrreryTrainingFleetSnapshot(
    events: Events,
    count?: number,
): OrreryTrainingFleetSnapshot {
    return selectOrreryTrainingFleetSelection(events, count).snapshot;
}

// ---------------------------------------------------------------------------
// Registered Observatory Overview Panel Wrappers
// ---------------------------------------------------------------------------

function renderEmptyFleetHint(container: HTMLElement): void {
    const doc = container.ownerDocument;
    const section = doc.createElement("section");
    section.className = "orrery-fleet-panel orrery-fleet-panel-empty";
    section.setAttribute("data-testid", ORRERY_TRAINING_FLEET_PANEL_ID);
    section.setAttribute("data-state", "empty");
    section.setAttribute("aria-label", "Orrery training fleet");

    const hint = doc.createElement("p");
    hint.className = "orrery-fleet-empty";
    hint.textContent = ORRERY_TRAINING_FLEET_EMPTY_HINT;
    section.append(hint);

    container.replaceChildren(section);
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
            const target = resolvePanelTarget(ctx);
            const selected = selectThreeTierResidencySelection(target.source, target.count);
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
            const target = resolvePanelTarget(ctx);
            const selected = selectOrreryTrainingFleetSelection(target.source, target.count);
            const signature = `${selected.signature}|ctx:${ctx.synthetic}`;
            if (container === lastContainer && container.childNodes.length > 0 && signature === lastSignature) {
                return;
            }
            lastContainer = container;
            lastSignature = signature;
            if (!selected.hasTelemetry) {
                currentSelection = null;
                renderEmptyFleetHint(container);
                return;
            }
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
