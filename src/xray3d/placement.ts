import type { ObservatoryEvent } from "../protocol/events";
import { producerInstance, tupleKey } from "../query/identity";
import type { Xray3dModel, Xray3dTensor } from "./model";

export type PlacementKind = "gpu" | "cpu" | "mixed" | "unknown";

type NumericPlacementField = "total_layers" | "gpu_layers" | "first_gpu_layer" | "nextn_layers" | "gpu_layers_requested";
export type NumericPlacementIssue = NumericPlacementField | "layer_range";

/** Load-time block placement. The output layer is reported separately. */
export interface Xray3dPlacement {
    totalLayers: number | null;
    gpuLayers: number | null;
    firstGpuLayer: number | null;
    /** Zero for an omitted count, null when the NextN tail cannot be established. */
    nextnLayers: number | null;
    outputOnGpu: boolean | null;
    gpuLayersRequested: number | null;
    tensorOverrides: boolean;
    offloadSource: "observed" | "requested" | null;
    splitMode: "none" | "layer" | "row" | null;
    /** Sonder Inference health id, with no implied correspondence to an X-ray LUID. */
    adapterId: string | null;
    /** A newer load of this model omitted placement. */
    earlierLoad?: boolean;
    /** The X-ray mapping and the load were joined only by their model name. */
    nameOnly?: true;
    /** Malformed numeric attributes and any contradiction between the two valid range fields. */
    numericIssues?: readonly NumericPlacementIssue[];
}

export interface XrayLayerExecution {
    layer: number;
    /** Primary ggml device on the newest matching sample. */
    device: string;
    /** Devices reported by samples in view for this load from the newest sample's process, newest sample first. */
    devices: readonly string[];
    kind: PlacementKind;
    /**
     * A sampled device differs from the placement shown. Only computed when the latest accepted load reported
     * that placement and the sample comes from that load's producer instance; false otherwise.
     */
    disagreement: boolean;
    /**
     * No identity backs the attribution: the timing matched by model name alone, or it matched a load that
     * was itself accepted by model name alone.
     */
    nameOnly?: true;
    /** Other producer instances also sampled this layer. Their devices are left out of `devices` and `kind`. */
    severalProcesses?: true;
}

type PlacementTarget = "embeddings" | "output" | { from: number; to: number };

export interface PlacementAt {
    kind: PlacementKind;
    /** Share of the block range reported as offloaded by the load event. */
    gpuShare: number | null;
    nextn: "all" | "some" | "none";
    execution: readonly XrayLayerExecution[];
    disagreement: boolean;
}

function integer(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number | null {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max ? value : null;
}

/** Undefined means the field was omitted; null means it was supplied but invalid. */
function numericAttribute(a: ObservatoryEvent["attributes"], field: NumericPlacementField, min = 0, max?: number): number | null | undefined {
    return Object.hasOwn(a, field) ? integer(a[field], min, max) : undefined;
}

function name(value: unknown): string | null {
    if (typeof value !== "string") return null;
    // A printable ASCII first character settles it without scanning the string.
    const first = value.charCodeAt(0);
    return (first > 0x20 && first < 0x7f) || value.trim() !== "" ? value : null;
}

function healthGpu(value: unknown): string | null {
    return typeof value === "string" && /^gpu:\d+$/.test(value) ? value : null;
}

function loadPlacement(a: ObservatoryEvent["attributes"]): Xray3dPlacement | null {
    const totalLayers = numericAttribute(a, "total_layers");
    if (totalLayers === undefined) return null;
    const count = numericAttribute(a, "gpu_layers", 0, totalLayers ?? undefined);
    const first = numericAttribute(a, "first_gpu_layer", 0, totalLayers ?? undefined);
    const nextn = numericAttribute(a, "nextn_layers", 1, totalLayers ?? undefined);
    const requested = numericAttribute(a, "gpu_layers_requested", -1);
    const contradictoryRange = totalLayers !== null && typeof count === "number" && typeof first === "number" &&
        totalLayers - first !== count;
    const validRange = totalLayers !== null && count !== null && first !== null && !contradictoryRange;
    const numericIssues: NumericPlacementIssue[] = [];
    if (totalLayers === null) numericIssues.push("total_layers");
    if (count === null) numericIssues.push("gpu_layers");
    if (first === null) numericIssues.push("first_gpu_layer");
    if (nextn === null) numericIssues.push("nextn_layers");
    if (requested === null) numericIssues.push("gpu_layers_requested");
    if (contradictoryRange) numericIssues.push("layer_range");
    const splitMode = a.split_mode === "none" || a.split_mode === "layer" || a.split_mode === "row" ? a.split_mode : null;
    const main = a.split_mode === undefined || splitMode === "none" ? healthGpu(a.main_gpu) : null;
    const listed = Array.isArray(a.devices) && a.devices.length === 1 ? healthGpu(a.devices[0]) : null;
    const contradictory = Array.isArray(a.devices) && a.devices.length > 0 && main !== null && main !== listed;
    const adapterId = contradictory ? null : main ?? listed;
    return {
        totalLayers,
        gpuLayers: validRange ? count ?? (first === undefined ? null : totalLayers - first) : null,
        firstGpuLayer: validRange ? first ?? (count === undefined ? null : totalLayers - count) : null,
        nextnLayers: nextn === undefined ? 0 : totalLayers === null ? null : nextn,
        outputOnGpu: typeof a.output_on_gpu === "boolean" ? a.output_on_gpu : null,
        gpuLayersRequested: requested ?? null,
        tensorOverrides: a.tensor_overrides === true,
        offloadSource: a.offload_source === "observed" || a.offload_source === "requested" ? a.offload_source : null,
        splitMode,
        adapterId,
        ...(numericIssues.length > 0 ? { numericIssues } : {}),
    };
}

/** Recognize ggml CPU and GPU backend names without treating arbitrary device strings as GPU names. */
function executionKind(device: string): "gpu" | "cpu" | "unknown" {
    if (/^cpu(?::?\d+)?$/i.test(device)) return "cpu";
    if (/^(?:gpu(?::?\d+)?|cuda\d+|vulkan\d+|metal\d*|rocm\d+|hip\d+)$/i.test(device)) return "gpu";
    return "unknown";
}

function rangePlacement(placement: Xray3dPlacement | null | undefined, from: number, to: number): number | null {
    if (!placement || placement.totalLayers === null || placement.firstGpuLayer === null || integer(from, 0, placement.totalLayers - 1) === null ||
        integer(to, from, placement.totalLayers - 1) === null) return null;
    const onGpu = Math.max(0, to - Math.max(from, placement.firstGpuLayer) + 1);
    return onGpu / (to - from + 1);
}

function kindOf(share: number | null): PlacementKind {
    if (share === null) return "unknown";
    if (share === 0) return "cpu";
    return share === 1 ? "gpu" : "mixed";
}

/** Reads placement and execution for one block, one inclusive bucket or one cap. */
export function placementAt(model: Pick<Xray3dModel, "placement" | "execution">, target: PlacementTarget): PlacementAt {
    const p = model.placement;
    if (typeof target === "string") {
        const gpuShare = target === "output" && p?.outputOnGpu != null ? Number(p.outputOnGpu) : null;
        return { gpuShare, kind: kindOf(gpuShare), nextn: "none", execution: [], disagreement: false };
    }
    const { from, to } = target;
    const gpuShare = rangePlacement(p, from, to);
    let nextn: PlacementAt["nextn"] = "none";
    if (p && p.totalLayers !== null && p.nextnLayers !== null && p.nextnLayers > 0) {
        const firstNextn = p.totalLayers - p.nextnLayers;
        if (to >= firstNextn && from < p.totalLayers && from <= to) {
            nextn = from >= firstNextn && to < p.totalLayers ? "all" : "some";
        }
    }
    const execution: XrayLayerExecution[] = [];
    if (model.execution && from === to) {
        const item = model.execution.get(from);
        if (item) execution.push(item);
    } else if (model.execution) {
        for (const item of model.execution.values()) {
            if (item.layer >= from && item.layer <= to) execution.push(item);
        }
        execution.sort((a, b) => a.layer - b.layer);
    }
    return { gpuShare, kind: kindOf(gpuShare), nextn, execution, disagreement: execution.some((item) => item.disagreement) };
}

/** An out-of-block tensor only inherits output placement if the row identifies it as output. */
export function tensorPlacement(model: Pick<Xray3dModel, "placement" | "execution">, tensor: Pick<Xray3dTensor, "name" | "group" | "layer">): PlacementAt {
    if (tensor.layer >= 0) return placementAt(model, { from: tensor.layer, to: tensor.layer });
    const output = tensor.group === "output" || tensor.name === "output_norm.weight" || tensor.name === "output_norm.bias";
    return placementAt(model, output ? "output" : "embeddings");
}

interface ModelIdentity {
    siModel: string | null;
    siInstanceId: string | null;
    modelInstanceId: string | null;
    /** Available when a load established the SI producer. */
    producerName?: string;
    /** The identity itself was reached through a model name alone, so no match against it is better than that. */
    nameOnly?: true;
}

interface ModelLink extends ModelIdentity {
    producer: ObservatoryEvent["producer"];
    /**
     * The changes of the model instance ID X-ray reported for the mapping, oldest first, each with the replay
     * position where X-ray first reported it; the last is `modelInstanceId`. Absent or empty when that is not known.
     */
    idChanges?: readonly { pos: number; id: string }[];
    /** Changes older than `idChanges[0]` were not kept. */
    idChangesDropped?: boolean;
}

interface Load {
    event: ObservatoryEvent;
    pos: number;
    placement: Xray3dPlacement | null;
}

/** What one producer's samples said of one layer, kept as the events pass so no sample is read twice. */
interface LayerSeen {
    /** Replay position of the newest sample, and its primary device. */
    lastPos: number;
    primary: string;
    /** Each device the samples named, the replay position of the newest sample naming it, and its place in that sample. */
    devices: string[];
    seenAt: number[];
    order: number[];
}

/**
 * The timings of one producer instance, model name and model instance ID. Every event of a group has the same
 * host, synthetic flag, producer name and instance, `attributes.model` and `model_instance_id`, so ownership
 * is decided once for the group, on `first`.
 */
interface TimingGroup {
    node: string;
    synthetic: boolean;
    producerName: string;
    /** `producerInstance` of the events; null when they reveal none. */
    instance: string | null;
    model: string | null;
    modelId: string | null;
    first: ObservatoryEvent;
    /** The group of the timing that followed this group's last time; null before any did. Only a lookup hint. */
    next: TimingGroup | null;
    /** By layer index: a list for the indices a model has (a read with no hashing), a map for any index beyond. */
    near: LayerSeen[];
    far: Map<number, LayerSeen>;
}

/** Layer indices below this are kept in `TimingGroup.near`. No model has this many blocks; a larger index is still kept, in `far`. */
const NEAR_LAYERS = 4096;

function see(seen: LayerSeen, device: string, pos: number, order: number): void {
    // A layer names one or two devices: a plain scan is cheaper than a call.
    const devices = seen.devices;
    let at = devices.length - 1;
    while (at >= 0 && devices[at] !== device) at -= 1;
    if (at < 0) {
        seen.devices.push(device);
        seen.seenAt.push(pos);
        seen.order.push(order);
    } else if (seen.seenAt[at] !== pos) {
        // The first mention within one sample keeps its place.
        seen.seenAt[at] = pos;
        seen.order[at] = order;
    }
}

/**
 * One ownership rule for both loads and timings on the same host and synthetic/measured stream.
 * Honor an established producer and reject conflicting names or model IDs. Require a matching model
 * ID or the model's name on its established producer. Only an identity with neither ID can match by name alone,
 * and a match against an identity that was itself reached by name alone (`nameOnly`) is by name alone too.
 * `instance` is `producerInstance(event)`, for a caller that has it already.
 */
function matchModelEvent(expected: ModelIdentity, event: ObservatoryEvent, instance?: string | null): "identity" | "name" | null {
    const reportedName = name(event.attributes.model);
    const reportedId = name(event.model_instance_id);
    const backed = expected.nameOnly ? "name" : "identity";
    if (expected.siInstanceId !== null && (instance === undefined ? producerInstance(event) : instance) !== expected.siInstanceId) return null;
    if (expected.producerName !== undefined && event.producer.name !== expected.producerName) return null;
    if (reportedName !== null && expected.siModel !== null && reportedName !== expected.siModel) return null;
    if (expected.modelInstanceId !== null && reportedId !== null) {
        return reportedId === expected.modelInstanceId ? backed : null;
    }
    if (reportedName === null || reportedName !== expected.siModel) return null;
    if (expected.siInstanceId !== null) return backed;
    return expected.modelInstanceId === null ? "name" : null;
}

function resolveLoads(link: ModelLink, candidates: readonly Load[]) {
    // A linked producer owns same-name reloads even when each load assigns a new model instance ID.
    let expected: ModelIdentity = { ...link, modelInstanceId: link.siInstanceId === null ? link.modelInstanceId : null };
    let latest: Load | null = null;
    let latestMatch: "identity" | "name" | null = null;
    let reportingLoad: Load | null = null;
    let placementByName = false;
    const accepted: Load[] = [];
    for (const load of candidates) {
        const match = matchModelEvent(expected, load.event);
        if (match === null) continue;
        accepted.push(load);
        latest = load;
        latestMatch = match;
        if (load.placement) {
            reportingLoad = load;
            placementByName = match === "name";
        }
        // Only an exact match to X-ray's model ID can establish a producer for later loads.
        // With a name alone, the next reporting load can legitimately be from another producer.
        if (expected.modelInstanceId !== null) {
            const producerId = producerInstance(load.event);
            if (producerId !== null) {
                expected = { siModel: link.siModel, siInstanceId: producerId, producerName: load.event.producer.name, modelInstanceId: null };
            }
        }
    }
    const placement: Xray3dPlacement | null = reportingLoad?.placement ? {
        ...reportingLoad.placement,
        ...(placementByName ? { nameOnly: true } : {}),
        ...(reportingLoad !== latest ? { earlierLoad: true } : {}),
    } : null;
    return { latest, latestMatch, placement, accepted, reportedByLatest: reportingLoad !== null && reportingLoad === latest };
}

function scopedKey(producer: ObservatoryEvent["producer"], id: string): string {
    return tupleKey("xray3d-placement", producer.node_id, String(producer.synthetic === true), id);
}

/** How many recently used groups are checked before a lookup in the nested maps. */
const RECENT_GROUPS = 8;

/** Maps nested by one field of a tuple each, so a tuple is looked up without composing a string key. */
type KeyTree = Map<string | boolean | null, unknown>;

function branch(tree: KeyTree, key: string | boolean | null): KeyTree {
    let next = tree.get(key) as KeyTree | undefined;
    if (next === undefined) {
        next = new Map();
        tree.set(key, next);
    }
    return next;
}

function append<K, T>(index: Map<K, T[]>, key: K, item: T): void {
    const existing = index.get(key);
    if (existing) existing.push(item);
    else index.set(key, [item]);
}

export function isPlacementEvent(e: ObservatoryEvent): boolean {
    return (e.event_type === "model.load.completed" && name(e.attributes.model) !== null && e.attributes.resident !== false) ||
        (e.event_type === "backend.layer.timing" && integer(e.attributes.layer_index) !== null &&
            name(e.attributes.backend_device) !== null && (name(e.attributes.model) !== null || name(e.model_instance_id) !== null));
}

/**
 * Counts the loads and timings `buildXray3dView` can attribute to a model, for `xray3dStamp`: those whose model
 * name some X-ray event links to (`si_model`), and those carrying a model instance ID that an X-ray event or
 * such a load carries. Evidence may precede its link in replay order, so events are counted per name and ID as
 * they pass and the links are applied at the end. Host and synthetic scope are ignored: counting an event the
 * view does not use only costs a rebuild, missing one it uses would show a stale view.
 */
export function createPlacementStamp() {
    interface Group { load: boolean; model: string | null; id: string | null; count: number; lastPos: number; lastId: string; next: Group | null }
    const groups: Group[] = [];
    const tree: KeyTree = new Map();
    const models = new Set<string>();
    const ids = new Set<string>();
    // The group of the last event, and the few used most recently: a run of one model, or a few taking turns, looks nothing up.
    let last: Group | null = null;
    const recent: Group[] = [];
    let oldest = 0;
    return {
        /** A link an X-ray event states: its `si_model` and its `model_instance_id`. */
        link(event: ObservatoryEvent): void {
            const model = name(event.attributes.si_model);
            const id = name(event.model_instance_id);
            if (model !== null) models.add(model);
            if (id !== null) ids.add(id);
        },
        note(event: ObservatoryEvent, pos: number): void {
            if (!isPlacementEvent(event)) return;
            const load = event.event_type === "model.load.completed";
            const model = name(event.attributes.model);
            const id = name(event.model_instance_id);
            if (last === null || last.load !== load || last.model !== model || last.id !== id) {
                // Models taking turns repeat their order: the group that followed this one last time is tried first.
                const follower = last === null ? null : last.next;
                let group: Group | undefined = follower !== null && follower.model === model && follower.id === id && follower.load === load ? follower : undefined;
                for (let k = 0; group === undefined && k < recent.length; k += 1) {
                    const candidate = recent[k]!;
                    if (candidate.model === model && candidate.id === id && candidate.load === load) group = candidate;
                }
                if (group === undefined) {
                    const leaf = branch(branch(tree, load), model);
                    group = leaf.get(id) as Group | undefined;
                    if (group === undefined) {
                        group = { load, model, id, count: 0, lastPos: -1, lastId: "", next: null };
                        leaf.set(id, group);
                        groups.push(group);
                    }
                    recent[oldest] = group;
                    oldest = (oldest + 1) % RECENT_GROUPS;
                }
                if (last !== null) last.next = group;
                last = group;
            }
            last.count += 1;
            last.lastPos = pos;
            last.lastId = event.event_id;
        },
        /** How many attributable events there are and the ID of the last one; "" for none. */
        result(): string {
            const reached = new Set(ids);
            const counted: Group[] = [];
            for (const group of groups) {
                if (!group.load || group.model === null || !models.has(group.model)) continue;
                counted.push(group);
                if (group.id !== null) reached.add(group.id);
            }
            for (const group of groups) {
                if (!group.load && ((group.model !== null && models.has(group.model)) || (group.id !== null && reached.has(group.id)))) counted.push(group);
            }
            let count = 0;
            let lastPos = -1;
            let lastId = "";
            for (const group of counted) {
                count += group.count;
                if (group.lastPos > lastPos) {
                    lastPos = group.lastPos;
                    lastId = group.lastId;
                }
            }
            return count === 0 ? "" : `${lastId}#${count}`;
        },
    };
}

/**
 * Index only cursor-visible evidence, keyed by host, synthetic status and declared model identity.
 * `add` is called for every event of the session in replay order, so it stays light: a timing is validated and
 * folded into what its producer has said of that layer (`LayerSeen`), in the group of the previous timing while
 * producer and model are the same, with no allocation. `forModel` then reads a few entries per layer and never
 * returns to the events, so its cost does not grow with the number of samples.
 */
export function createPlacementIndex() {
    const loads = new Map<string, Load[]>();
    const tree: KeyTree = new Map();
    const byName = new Map<string, TimingGroup[]>();
    const byId = new Map<string, TimingGroup[]>();
    // The group of the last timing, and the few used most recently: a run of one model, or a few taking turns, looks nothing up.
    let last: TimingGroup | null = null;
    const recent: TimingGroup[] = [];
    let oldest = 0;
    const same = (group: TimingGroup, producer: ObservatoryEvent["producer"], synthetic: boolean, instance: string | null, model: string | null, modelId: string | null): boolean =>
        group.model === model && group.modelId === modelId && group.instance === instance && group.node === producer.node_id &&
        group.producerName === producer.name && group.synthetic === synthetic;
    return {
        add(event: ObservatoryEvent, pos: number): void {
            const a = event.attributes;
            if (event.event_type === "model.load.completed") {
                const model = name(a.model);
                if (model !== null && a.resident !== false) append(loads, scopedKey(event.producer, model), { event, pos, placement: loadPlacement(a) });
                return;
            }
            if (event.event_type !== "backend.layer.timing") return;
            const layer = integer(a.layer_index);
            const device = name(a.backend_device);
            if (layer === null || device === null) return;
            const model = name(a.model);
            const modelId = name(event.model_instance_id);
            if (model === null && modelId === null) return;
            const producer = event.producer;
            const synthetic = producer.synthetic === true;
            // Read `producer.instance_id` directly when present, as `producerInstance` would; without it the
            // event's own ID may still reveal the instance, event by event.
            const instance = typeof producer.instance_id === "string" && producer.instance_id !== "" ? producer.instance_id : producerInstance(event);
            if (last === null || !same(last, producer, synthetic, instance, model, modelId)) {
                // Models taking turns repeat their order: the group that followed this one last time is tried first.
                const follower = last === null ? null : last.next;
                let group: TimingGroup | undefined = follower !== null && same(follower, producer, synthetic, instance, model, modelId) ? follower : undefined;
                for (let k = 0; group === undefined && k < recent.length; k += 1) {
                    if (same(recent[k]!, producer, synthetic, instance, model, modelId)) group = recent[k];
                }
                if (group === undefined) {
                    const leaf = branch(branch(branch(branch(branch(tree, producer.node_id), synthetic), producer.name), instance), model);
                    group = leaf.get(modelId) as TimingGroup | undefined;
                    if (group === undefined) {
                        group = { node: producer.node_id, synthetic, producerName: producer.name, instance, model, modelId, first: event, next: null, near: [], far: new Map() };
                        leaf.set(modelId, group);
                        if (model !== null) append(byName, scopedKey(producer, model), group);
                        if (modelId !== null) append(byId, scopedKey(producer, modelId), group);
                    }
                    recent[oldest] = group;
                    oldest = (oldest + 1) % RECENT_GROUPS;
                }
                if (last !== null) last.next = group;
                last = group;
            }
            let seen = layer < NEAR_LAYERS ? last.near[layer] : last.far.get(layer);
            if (seen === undefined) {
                seen = { lastPos: pos, primary: device, devices: [], seenAt: [], order: [] };
                if (layer < NEAR_LAYERS) last.near[layer] = seen;
                else last.far.set(layer, seen);
            } else {
                seen.lastPos = pos;
                seen.primary = device;
            }
            see(seen, device, pos, 0);
            const listed = a.devices;
            if (Array.isArray(listed)) {
                for (let k = 0; k < listed.length; k += 1) {
                    const reported = name(listed[k]);
                    if (reported !== null) see(seen, reported, pos, k + 1);
                }
            }
        },
        forModel(link: ModelLink): { placement: Xray3dPlacement | null; execution: ReadonlyMap<number, XrayLayerExecution>; executionLeftOut?: true } {
            const modelKey = link.siModel === null ? null : scopedKey(link.producer, link.siModel);
            const candidates = modelKey === null ? [] : loads.get(modelKey) ?? [];
            const { latest: latestLoad, latestMatch, placement: reported, accepted, reportedByLatest } = resolveLoads(link, candidates);
            const loadProducer = latestLoad ? producerInstance(latestLoad.event) : null;
            const loadModelId = name(latestLoad?.event.model_instance_id);
            const linkedId = link.modelInstanceId;
            const idChanges = link.idChanges ?? [];
            /** Replay position where X-ray first reported `linkedId`; undefined when that is not known. */
            const linkedAt = idChanges.length > 0 ? idChanges[idChanges.length - 1]!.pos : undefined;
            // A reload can omit its new model ID. Earlier IDs on that producer still belong to the retired load.
            const retiredIds = new Set<string>();
            if (latestLoad && loadModelId === null && loadProducer !== null) {
                for (const prior of accepted) {
                    const id = name(prior.event.model_instance_id);
                    if (id === null || prior.pos >= latestLoad.pos || producerInstance(prior.event) !== loadProducer) continue;
                    retiredIds.add(id);
                    // An intervening identified load also superseded the ID from the original X-ray link,
                    // unless X-ray reported that ID after the load: then it is not the one the load replaced.
                    if (linkedId !== null && (linkedAt === undefined || linkedAt < prior.pos)) retiredIds.add(linkedId);
                }
                // The original load may predate the recording. An accepted ID-less load seen after X-ray reported
                // that ID starts a new generation. When its order against the link is unknown, or it is the only
                // load and follows the link, it cannot be told from a reload; retire the ID then, since dropping
                // a sample never draws a device or a disagreement the telemetry did not state. A load seen
                // before the link cannot be a reload of the linked ID, so that ID stays current.
                if (linkedId !== null && (linkedAt === undefined || latestLoad.pos > linkedAt)) retiredIds.add(linkedId);
            }
            // One load is the load of one model instance. Its ID is the one it carries, or else the first ID
            // X-ray reported for the mapping after it. Once X-ray reports, after the load, an ID that is not
            // that one, the load is not the mapped instance (the instance's own load is missing) and becomes an
            // earlier generation, as after a reload: its placement is shown as an earlier load's and compared
            // with nothing, its own ID is retired, and the samples of the ID X-ray reports are the current ones.
            // If the first report after the load was not kept, the load's ID is unknown and nothing is compared.
            let superseded = false;
            if (latestLoad !== null && linkedId !== null && linkedAt !== undefined && linkedAt > latestLoad.pos) {
                const firstAfter = idChanges.find((change) => change.pos > latestLoad.pos)!;
                const known = loadModelId !== null || !(link.idChangesDropped === true && firstAfter === idChanges[0]);
                superseded = !known || linkedId !== (loadModelId ?? firstAfter.id);
            }
            if (superseded && loadModelId !== null) retiredIds.add(loadModelId);
            const placement = superseded && reported ? { ...reported, earlierLoad: true as const } : reported;
            const modelId = superseded ? linkedId : loadModelId ?? (linkedId !== null && !retiredIds.has(linkedId) ? linkedId : null);
            const modelIdKey = modelId === null ? null : scopedKey(link.producer, modelId);
            const timingIdentity: ModelIdentity = {
                siModel: link.siModel,
                siInstanceId: loadProducer ?? link.siInstanceId,
                producerName: loadProducer !== null ? latestLoad?.event.producer.name : undefined,
                modelInstanceId: modelId,
                // The load is what ties these samples to the X-ray mapping. If only its name did, only a name ties them.
                ...(latestMatch === "name" ? { nameOnly: true as const } : {}),
            };
            // A device is compared with the placement only when the load that reported the placement is the
            // one these samples ran under: the latest accepted load, on a producer instance the samples share.
            // An earlier load's placement, or one from a producer that cannot be identified, is shown beside
            // the execution and never held against it.
            const comparable = placement !== null && reportedByLatest && !superseded && loadProducer !== null;
            // The load is the load of one model instance. While its ID is unknown (it carries none and X-ray has
            // reported no new one since), a sample that names an instance may be another instance's: it is
            // shown and not compared. Samples that carry no ID are compared, as they are once the ID is known.
            const instanceUnknown = modelId === null;
            // Samples at or before the latest load belong to an earlier generation.
            const floor = latestLoad ? latestLoad.pos : -1;
            // Per layer, what each owned group saw after the load. Groups carry the model's name or its current ID.
            const sampled = new Map<number, { seen: LayerSeen; instance: string | null; producerName: string; nameOnly: boolean; compared: boolean }[]>();
            // The same identity whatever the producer is called: asked with the load's own producer instance in
            // place of a group's, it tells whether the group is refused for its process alone.
            const anyName: ModelIdentity = { ...timingIdentity, producerName: undefined };
            let leftOut = false;
            const read = new Set<TimingGroup>();
            for (const group of [...(modelKey === null ? [] : byName.get(modelKey) ?? []), ...(modelIdKey === null ? [] : byId.get(modelIdKey) ?? [])]) {
                if (read.has(group)) continue;
                read.add(group);
                if (group.modelId !== null && retiredIds.has(group.modelId)) continue;
                const match = matchModelEvent(timingIdentity, group.first, group.instance);
                if (match === null) {
                    // Under a link by name the latest load's producer was chosen by name too. Samples of the
                    // model from another process are not attributed, and the view says they were left out.
                    if (timingIdentity.nameOnly && !leftOut && matchModelEvent(anyName, group.first, timingIdentity.siInstanceId) !== null) {
                        const after = (seen: LayerSeen): boolean => seen.lastPos > floor;
                        leftOut = group.near.some(after) || [...group.far.values()].some(after);
                    }
                    continue;
                }
                const part = (seen: LayerSeen, layer: number): void => {
                    if (seen.lastPos > floor) append(sampled, layer, { seen, instance: group.instance, producerName: group.producerName, nameOnly: match === "name", compared: !(instanceUnknown && group.modelId !== null) });
                };
                // `forEach` passes over the layers that were never sampled.
                group.near.forEach(part);
                group.far.forEach(part);
            }
            const runs: { newest: number; run: XrayLayerExecution }[] = [];
            for (const [layer, parts] of sampled) {
                let newest = parts[0]!;
                for (const part of parts) {
                    if (part.seen.lastPos > newest.seen.lastPos) newest = part;
                }
                // Another process's devices are not this process's execution: they are never merged into one layer.
                // Without an instance, the producer's name is all that tells two processes apart.
                const own = parts.filter((part) => part.instance === newest.instance && part.producerName === newest.producerName);
                const reports: { device: string; at: number; order: number; compared: boolean }[] = [];
                for (const part of own) {
                    part.seen.devices.forEach((device, k) => {
                        if (part.seen.seenAt[k]! > floor) reports.push({ device, at: part.seen.seenAt[k]!, order: part.seen.order[k]!, compared: part.compared });
                    });
                }
                // Newest sample first, and within a sample the primary device before the listed ones.
                reports.sort((x, y) => y.at - x.at || x.order - y.order);
                const devices = [...new Set(reports.map((report) => report.device))];
                const kinds = new Set(devices.map(executionKind));
                const cpu = kinds.has("cpu");
                const gpu = kinds.has("gpu");
                const expected = comparable && newest.instance === loadProducer ? rangePlacement(placement, layer, layer) : null;
                const held = new Set(reports.filter((report) => report.compared).map((report) => executionKind(report.device)));
                runs.push({
                    newest: newest.seen.lastPos,
                    run: {
                        layer,
                        device: newest.seen.primary,
                        devices,
                        kind: cpu && gpu ? "mixed" : kinds.has("unknown") ? "unknown" : cpu ? "cpu" : "gpu",
                        disagreement: (expected === 1 && held.has("cpu")) || (expected === 0 && held.has("gpu")),
                        ...(own.some((part) => part.nameOnly) ? { nameOnly: true as const } : {}),
                        ...(own.length < parts.length ? { severalProcesses: true as const } : {}),
                    },
                });
            }
            // Listed as the samples would be met from the cursor backwards: the layer sampled last comes first.
            runs.sort((x, y) => y.newest - x.newest);
            const execution = new Map<number, XrayLayerExecution>(runs.map((entry) => [entry.run.layer, entry.run]));
            return { placement, execution, ...(leftOut ? { executionLeftOut: true as const } : {}) };
        },
    };
}
