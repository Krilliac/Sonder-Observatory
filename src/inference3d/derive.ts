/**
 * Derives the 3D Inference pipeline model from protocol events (pure; no DOM,
 * no three.js). Called with the events visible at the replay cursor, so the
 * model is the state at the cursor; live mode passes every event.
 *
 * Readings (Sonder-Inference docs/TELEMETRY.md, Sonder Runtime vocabulary v1,
 * docs/telemetry-schema.md): see STAGES in ./model for the stage rules.
 * `inference.prefill.completed` and `inference.decode.completed` are emitted
 * at request end, so they add facts (prompt/completion tokens) and count as
 * stage activity but never move a request backwards. A request moves back to
 * the queue only on `scheduler.preempted`.
 */
import { createHistoryCheckpointQuery } from "../query/historyCheckpoint";
import { registerIndexStatsGetter } from "../query/indexStatsRegistry";
import { getSharedHistoryOrdinals, type SharedHistoryOrdinalSidecar } from "../query/sharedOrdinals";
import { isOrdered } from "../replay/lookup";
import type { ObservatoryEvent } from "../protocol/events";
import { outputTokenCount, producerInstance } from "../query/attributes";
import { eventCopyGate, isSharedPrefixEventType, SharedPrefixStreamState } from "../query/sharedPrefix";
import { createIdentityKeys, scopedRequestKey, scopedSessionKey, streamNameAndNode, tupleKey } from "../query/identity";
import { createLoadedModels, createMemoryLinks, inferenceLinks, type LoadedModel } from "../focus/focus";
import { captureAllowsText, emptyFacts, higherLevel, isRuntime, producerCapabilities, type StreamFacts } from "./capabilities";
import {
    STAGE_ORDER,
    STAGES,
    type Alternative,
    type ChunkEntity,
    type HealthBackend,
    type HealthScheduler,
    type KvPhysical,
    type KvSequence,
    type KvSequenceSnapshot,
    type KvPool,
    type Lane,
    type LayerEntity,
    type ModelEntity,
    type OperatorEntity,
    type PipelineModel,
    type ProbabilityBasis,
    type RequestEntity,
    type RequestLink,
    type StageId,
    type StageSummary,
    type TokenCandidates,
    type TokenRidgeEntry,
    type TokenRidgeFacts,
    type TokenRidgeRow,
    type TokenRidgeSource,
    MAX_RIDGE_REQUESTS,
    TOKEN_RIDGE_ROWS,
} from "./model";
import { isStoreFrozenJson } from "../replay/session";
import { tokenRidgeRows } from "./tokenRidge";
import { PipelineOrder } from "./persistentOrder";
import { PipelineMembership } from "./persistentMembership";

export const RATE_WINDOW_MS = 5000;
/** Most recent output events kept as chunk particles / live output rows. */
export const MAX_CHUNKS = 160;
/** Most recent token-candidate events kept for the probability panels. */
export const MAX_TOKENS = 40;
/** Maximum alternative candidates kept per token after sorting by probability. */
export const MAX_ALTERNATIVES = 16;
/** Finished requests kept in the scene. */
export const MAX_FINISHED = 120;
/** Most recent active requests kept in the scene; older active ones are counted in omittedActive. */
export const MAX_ACTIVE_REQUESTS = 128;
/** Most distinct physical KV model_id entries retained per producer stream; older entries are evicted and counted. */
export const MAX_KV_PHYSICAL = 64;
const MAX_PROBABILITY = 1 + 1e-6;
const MAX_EVIDENCE = 60;
const EVIDENCE_HEAD = 5;
const MAX_STAGE_TRANSITIONS = 64;
/** Most layers a model's layer count alone is drawn as planes for; a larger count draws none (all are counted in omittedLayers). */
export const MAX_STRUCTURE_LAYERS = 512;
/**
 * Most total layer planes (reported + structure) kept in the scene. Reported planes past it are counted in
 * omittedLayers; a model's structure planes are drawn only when all of them fit (else all are counted).
 */
export const MAX_REPORTED_LAYERS = 512;
/** Most distinct operator entities kept in the scene. */
export const MAX_OPERATORS = 256;
/** Most distinct (node, model) lanes kept in the scene. */
export const MAX_LANES = 64;
/**
 * Most distinct left-out layer plane ids, and most distinct left-out operator ids, that are remembered. Past it
 * further ids are not told apart from repeats, so they are not counted: the count is then a lower bound
 * (omittedLayersAtLeast / omittedOperatorsAtLeast).
 */
export const MAX_OMITTED_ID_TRACK = 4096;

/** What is remembered of a reported layer plane that was left out: enough to drop, rename and match it like a drawn one. */
interface OmittedLayer {
    stream: string;
    model: string | null;
    modelInstanceId: string | null;
    layer: number;
    owner: LoadedModel | null;
}

/**
 * True when a layer plane belongs to a loaded model: on its stream, of its name and not of another model instance
 * ID, or, for a layer whose events name no model, of its model instance ID.
 */
export function layerOfModel(layer: Pick<LayerEntity, "stream" | "model" | "modelInstanceId">, model: Pick<ModelEntity, "stream" | "name" | "modelInstanceId">): boolean {
    if (layer.stream !== model.stream) {
        return false;
    }
    if (layer.model !== null) {
        // Another instance of the name (two can be loaded at once) has planes of its own, which are not this model's.
        const other = layer.modelInstanceId !== null && model.modelInstanceId !== null && layer.modelInstanceId !== model.modelInstanceId;
        return layer.model === model.name && !other;
    }
    return layer.modelInstanceId !== null && layer.modelInstanceId === model.modelInstanceId;
}

/** Two instances of one model name are two runs of planes: the named planes of one, then those of the other. */
function instanceOrder(a: LayerEntity, b: LayerEntity): number {
    return a.model === null || b.model === null ? 0 : (a.modelInstanceId ?? "").localeCompare(b.modelInstanceId ?? "");
}

/**
 * The one order of layer planes, for the model's list, the stage rail and the scene: by stream, then the model
 * the events name, then (two instances of a name) the model instance, then the layer.
 */
export function layerOrder(a: LayerEntity, b: LayerEntity): number {
    return a.stream.localeCompare(b.stream) || (a.model ?? "").localeCompare(b.model ?? "") || instanceOrder(a, b) || a.layer - b.layer;
}

/**
 * Where two runs of planes on a stream carry one model name (two instances of it), the number of each plane's
 * run, from 1 in `layerOrder`: what tells the runs apart in words. A plane of a name with one run is not in it.
 */
export function layerRunNumbers(layers: readonly LayerEntity[]): Map<string, number> {
    const runs = new PipelineTable<string[]>();
    const named = layers.filter((l) => l.model !== null).sort(layerOrder);
    for (const l of named) {
        const key = tupleKey(l.stream, l.model!);
        const ids = runs.get(key) ?? [];
        if (!ids.includes(l.modelInstanceId ?? "")) {
            ids.push(l.modelInstanceId ?? "");
        }
        runs.set(key, ids);
    }
    if (runs.keysInOrder().length === 0) {
        return new Map();
    }
    const out = new Map<string, number>();
    for (const l of named) {
        const ids = runs.get(tupleKey(l.stream, l.model!))!;
        if (ids.length > 1) {
            out.set(l.id, ids.indexOf(l.modelInstanceId ?? "") + 1);
        }
    }
    return out;
}

/**
 * True when numbered runs ("L0 · #2") are drawn for a model name whose listed model is linked to a model file of
 * 3D Memory (the readout's "Model link: by instance" or "by name"): then a pick on one run sets a focus and on the
 * others does not, which is what the legend's run line says. Runs of an unlinked name do not count. The listed
 * model of a run is found as `otherInstanceOf` (panelEntities.ts) finds it: same stream and name, first listed.
 */
export function hasLinkedRuns(model: {
    memoryPresent: boolean;
    models: readonly { stream: string; name: string }[];
    modelLinks: readonly unknown[];
    layers: readonly LayerEntity[];
}): boolean {
    if (!model.memoryPresent) {
        return false;
    }
    const runs = layerRunNumbers(model.layers);
    return model.layers.some((l) => {
        if (!runs.has(l.id)) {
            return false;
        }
        const listed = model.models.findIndex((m) => m.stream === l.stream && m.name === l.model);
        return listed >= 0 && model.modelLinks[listed] != null;
    });
}

export interface DeriveOptions {
    /** Replay cursor (mono_ns). Defaults to the last event. */
    nowNs?: number | null;
    /** Health backends per producer instance id (live client, `/v1/sonder/health`). */
    health?: ReadonlyMap<string, readonly HealthBackend[]>;
    /** Declared telemetry level per producer instance id (discovery `sampling_level`, else health `telemetry.level`). */
    declaredLevels?: ReadonlyMap<string, string>;
    /** Scheduler health snapshot per producer instance id; seeds the KV pool and wins over the event running sum. */
    schedulers?: ReadonlyMap<string, HealthScheduler>;
    /** True when the view follows the live end (cursor not scrubbed back); the health KV snapshot is used only then. */
    followLive?: boolean;
    /** Most recent finished requests to keep (default MAX_FINISHED). */
    maxFinished?: number;
    /** Most recent active requests to keep (default MAX_ACTIVE_REQUESTS). */
    maxActive?: number;
    /** Most total layer planes to keep (default MAX_REPORTED_LAYERS). */
    maxLayers?: number;
    /** Most distinct operator entities to keep (default MAX_OPERATORS). */
    maxOperators?: number;
    /** Most distinct (node, model) lanes to keep (default MAX_LANES). */
    maxLanes?: number;
}

function num(v: unknown): number | null {
    return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Valid probability in [0, 1] (allowing floating-point overshoot up to 1 + 1e-6, clamped to 1). */
function prob(v: unknown): number | null {
    const n = num(v);
    if (n === null || n < 0 || n > MAX_PROBABILITY) {
        return null;
    }
    return n === 0 ? 0 : Math.min(1, n);
}

function int(v: unknown): number | null {
    return typeof v === "number" && Number.isInteger(v) ? v : null;
}

function str(v: unknown): string | null {
    return typeof v === "string" && v !== "" ? v : null;
}

function readProbabilityBasis(v: unknown): ProbabilityBasis | null {
    return v === "post_sampling" || v === "pre_sampling" ? v : null;
}

/** Bounded evidence list: the first few ids (how it started) plus the most recent ones. */
function pushEvidence(list: string[], id: string): void {
    list.push(id);
    if (list.length > MAX_EVIDENCE) {
        list.splice(EVIDENCE_HEAD, 1);
    }
}

const TERMINAL: Record<string, RequestEntity["state"]> = Object.assign(
    Object.create(null) as Record<string, RequestEntity["state"]>,
    {
        "request.completed": "completed",
        "request.failed": "failed",
        "request.cancelled": "cancelled",
    },
);

/**
 * Stage an event belongs to, for request placement and stage activity.
 * `move` is false for facts reported at request end (they count as stage
 * activity but do not move the request).
 */
export function stageOfEvent(e: ObservatoryEvent, runtime: boolean): { stage: StageId; move: boolean } | null {
    const t = e.event_type;
    if (Object.hasOwn(TERMINAL, t)) {
        return { stage: "output", move: true };
    }
    if (runtime) {
        return t === "request.started" || t.startsWith("route.") ? { stage: "route", move: true } : null;
    }
    if (t.startsWith("route.")) {
        return { stage: "route", move: true };
    }
    if (t.startsWith("backend.layer.") || t.startsWith("backend.operator.")) {
        return { stage: "layers", move: false };
    }
    switch (t) {
        case "request.queued":
        case "scheduler.enqueued":
        case "scheduler.preempted":
            return { stage: "queue", move: true };
        case "request.started":
            return { stage: e.attributes.scheduled === true ? "queue" : "prefill", move: true };
        case "scheduler.admitted":
        case "scheduler.prefill.chunk":
        case "scheduler.prefill.completed":
        case "inference.prefill.started":
        case "inference.prefill.chunk":
        case "kv.allocated":
        case "kv.reused":
            return { stage: "prefill", move: true };
        case "inference.prefill.completed":
            return { stage: "prefill", move: false };
        case "inference.decode.started":
        case "inference.token.generated":
            return { stage: "decode", move: true };
        case "inference.decode.completed":
            return { stage: "decode", move: false };
        default:
            return null;
    }
}

/** Candidate-bearing tokens of one request (or of one stream's requestless session), in arrival order. */
interface RidgeGroup {
    /** The events' request_id; "" when they carry none. */
    requestId: string;
    /**
     * By generated-token index within a request (else the candidates event id), so a repeated candidates event
     * replaces its row in place. A requestless group is keyed by the event its token entity is named after
     * (`token.eventId`: the token event, or the first candidates event while no token event has given a
     * probability), not by the index: an index is an identity only within a request, and a second generation in
     * the same session starts again at 0. See `ridgeAdd`.
     */
    entries: Map<string, TokenRidgeEntry>;
    revision?: ObservatoryEvent;
    revisionCount?: number;
}

interface RequestWork {
    entity: RequestEntity;
    routeModel: string | null;
    requestedModel: string | null;
    outcomeModel: string | null;
    sessionId: string;
    modelInstanceId: string | null;
    deviceId: string | null;
    /** Original request-pipeline evidence; conflicts withhold derived links. */
    parentConflict: boolean;
    runId: string | null;
    runConflict: boolean;
    probabilityEvents: number;
    alternativeEvents: number;
}

function modelFor(
    w: RequestWork,
    stream: string,
    sessionModel: ReadonlyMap<string, string>,
    instanceModel: ReadonlyMap<string, string>,
): { model: string; source: Lane["modelSource"] } {
    if (w.routeModel) {
        return { model: w.routeModel, source: "route.selected" };
    }
    if (w.outcomeModel) {
        return { model: w.outcomeModel, source: "route.selected" };
    }
    if (w.requestedModel) {
        return { model: w.requestedModel, source: "requested_model" };
    }
    const s = sessionModel.get(scopedSessionKey(stream, w.sessionId));
    if (s) {
        return { model: s, source: "session.created" };
    }
    if (w.modelInstanceId) {
        const m = instanceModel.get(tupleKey("model-instance", stream, w.modelInstanceId));
        return m ? { model: m, source: "model.load" } : { model: w.modelInstanceId, source: "model_instance_id" };
    }
    return { model: "unknown model", source: "unknown" };
}


const PIPELINE_TABLE_PAGE = 128;
/** Lookup slots share a directory across checkpoint branches. Each branch owns its value pages on write. */
export class PipelineTable<T> {
    private owned = new Set<number>();
    constructor(
        private readonly directory = new Map<string, number>(),
        private pages: ([string, T] | undefined)[][] = [],
        private count = 0,
    ) {}
    get size(): number { return this.count; }
    get(key: string): T | undefined {
        const slot = this.directory.get(key);
        return slot === undefined ? undefined : this.pages[Math.floor(slot / PIPELINE_TABLE_PAGE)]?.[slot % PIPELINE_TABLE_PAGE]?.[1];
    }
    has(key: string): boolean { return this.get(key) !== undefined; }
    ordinal(key: string): number | undefined { return this.directory.get(key); }
    keyAt(slot: number): string | undefined { return this.pages[Math.floor(slot / PIPELINE_TABLE_PAGE)]?.[slot % PIPELINE_TABLE_PAGE]?.[0]; }
    /** On-demand ordered key snapshot backed by directory slots (zero hot-path overhead). */
    keysInOrder(): string[] {
        const out: string[] = [];
        if (this.count === 0) return out;
        for (let slot = 0; slot < this.directory.size; slot += 1) {
            const key = this.keyAt(slot);
            if (key !== undefined) {
                out.push(key);
                if (out.length === this.count) break;
            }
        }
        return out;
    }
    set(key: string, value: T): this {
        let slot = this.directory.get(key);
        if (slot === undefined) { slot = this.directory.size; this.directory.set(key, slot); }
        const pageIndex = Math.floor(slot / PIPELINE_TABLE_PAGE);
        let page = this.pages[pageIndex];
        if (!this.owned.has(pageIndex)) {
            page = page ? page.slice() : [];
            this.pages[pageIndex] = page;
            this.owned.add(pageIndex);
        }
        const offset = slot % PIPELINE_TABLE_PAGE;
        if (page![offset] === undefined) this.count += 1;
        page![offset] = [key, value];
        return this;
    }
    delete(key: string): boolean {
        const slot = this.directory.get(key);
        if (slot === undefined || this.get(key) === undefined) return false;
        const pageIndex = Math.floor(slot / PIPELINE_TABLE_PAGE);
        if (!this.owned.has(pageIndex)) {
            this.pages[pageIndex] = this.pages[pageIndex]!.slice();
            this.owned.add(pageIndex);
        }
        this.pages[pageIndex]![slot % PIPELINE_TABLE_PAGE] = undefined;
        this.count -= 1;
        return true;
    }
    *entries(): IterableIterator<[string, T]> {
        for (const page of this.pages) if (page) for (const entry of page) if (entry) yield [entry[0], entry[1]];
    }
    *keys(): IterableIterator<string> { for (const [key] of this.entries()) yield key; }
    *values(): IterableIterator<T> { for (const [, value] of this.entries()) yield value; }
    [Symbol.iterator](): IterableIterator<[string, T]> { return this.entries(); }
    forEach(callback: (value: T, key: string, map: PipelineTable<T>) => void, thisArg?: unknown): void {
        for (const [key, value] of this.entries()) callback.call(thisArg, value, key, this);
    }
    fork(): PipelineTable<T> {
        this.owned.clear();
        return new PipelineTable(this.directory, this.pages.slice(), this.count);
    }
}

const RIDGE_FACT_PAGE = 128;

interface RidgeFactPage {
    events: Uint32Array;
    readable: Uint32Array;
    newestOutputIndex: Int32Array;
    hasNewest: Uint8Array;
    outputEventsAfter: Uint32Array;
    overflowNewest: Map<number, number> | null;
}

function createRidgeFactPage(): RidgeFactPage {
    return {
        events: new Uint32Array(RIDGE_FACT_PAGE),
        readable: new Uint32Array(RIDGE_FACT_PAGE),
        newestOutputIndex: new Int32Array(RIDGE_FACT_PAGE),
        hasNewest: new Uint8Array(RIDGE_FACT_PAGE),
        outputEventsAfter: new Uint32Array(RIDGE_FACT_PAGE),
        overflowNewest: null,
    };
}

function cloneRidgeFactPage(page: RidgeFactPage): RidgeFactPage {
    return {
        events: page.events.slice(),
        readable: page.readable.slice(),
        newestOutputIndex: page.newestOutputIndex.slice(),
        hasNewest: page.hasNewest.slice(),
        outputEventsAfter: page.outputEventsAfter.slice(),
        overflowNewest: page.overflowNewest ? new Map(page.overflowNewest) : null,
    };
}

/**
 * Compact copy-on-write typed-array column store for `TokenRidgeFacts`.
 * Stores 50,000 requests in ~0.8 MiB of typed-array pages instead of ~22 MiB
 * of frozen JS objects and 115-char JSON Map keys, while preserving exact
 * insertion order and frozen `TokenRidgeFacts` publication values.
 */
class RidgeFactsStore {
    private owned = new Set<number>();
    private readonly frozenCache = new Map<number, TokenRidgeFacts>();
    constructor(
        private readonly directory = new Map<string, number>(),
        private readonly keyStreams: number[] = [],
        private readonly keyRaw: string[] = [],
        private readonly streamKeys: string[] = [""],
        private readonly streamIds = new Map<string, number>(),
        private readonly pages: RidgeFactPage[] = [],
        private count = 0,
    ) {}

    get size(): number {
        return this.count;
    }

    private ensureStreamId(stream: string): number {
        let id = this.streamIds.get(stream);
        if (id === undefined) {
            id = this.streamKeys.length;
            this.streamKeys.push(stream);
            this.streamIds.set(stream, id);
        }
        return id;
    }

    private compactKey(key: string): { compact: string; sId: number; raw: string } {
        // Parse obs-key/1:["request", stream, rid] without JSON.parse on the hot path.
        if (key.startsWith('obs-key/1:["request","')) {
            const sep = key.lastIndexOf('","');
            if (sep > 22 && key.endsWith('"]')) {
                const stream = JSON.parse(`"${key.slice(22, sep)}"`) as string;
                const rid = JSON.parse(`"${key.slice(sep + 3, -2)}"`) as string;
                const sId = this.ensureStreamId(stream);
                return { compact: `${sId}\u0000${rid}`, sId, raw: rid };
            }
        }
        return { compact: `\u0001${key}`, sId: 0, raw: key };
    }

    private fullKey(slot: number): string {
        const sId = this.keyStreams[slot]!;
        const raw = this.keyRaw[slot]!;
        return sId === 0 ? raw : scopedRequestKey(this.streamKeys[sId]!, raw);
    }

    private ensureSlot(key: string): number {
        const parsed = this.compactKey(key);
        let slot = this.directory.get(parsed.compact);
        if (slot === undefined) {
            slot = this.directory.size;
            this.directory.set(parsed.compact, slot);
            this.keyStreams[slot] = parsed.sId;
            this.keyRaw[slot] = parsed.raw;
        }
        return slot;
    }

    private writablePage(pageIndex: number): RidgeFactPage {
        let page = this.pages[pageIndex];
        if (!this.owned.has(pageIndex)) {
            page = page ? cloneRidgeFactPage(page) : createRidgeFactPage();
            this.pages[pageIndex] = page;
            this.owned.add(pageIndex);
        }
        return page!;
    }

    ordinalOf(key: string): number | undefined {
        return this.directory.get(this.compactKey(key).compact);
    }

    /** Fast compact lookup using already-known stream key and raw request id (avoids JSON key parsing). */
    ensureRequestSlot(stream: string, rid: string): number {
        const sId = this.ensureStreamId(stream);
        const compact = `${sId}\u0000${rid}`;
        let slot = this.directory.get(compact);
        if (slot === undefined) {
            slot = this.directory.size;
            this.directory.set(compact, slot);
            this.keyStreams[slot] = sId;
            this.keyRaw[slot] = rid;
        }
        return slot;
    }

    /** Records an output event against `key`, updating `outputEventsAfter` and optional `newestOutputIndex`. */
    recordOutput(key: string, outputIndex: number | null, stream?: string, rid?: string): void {
        const slot = stream !== undefined && rid !== undefined ? this.ensureRequestSlot(stream, rid) : this.ensureSlot(key);
        const pageIndex = Math.floor(slot / RIDGE_FACT_PAGE);
        const offset = slot % RIDGE_FACT_PAGE;
        const page = this.writablePage(pageIndex);
        if (slot >= this.count) this.count = slot + 1;
        page.outputEventsAfter[offset] = page.outputEventsAfter[offset]! + 1;
        if (outputIndex !== null) {
            const hasPrev = page.hasNewest[offset]!;
            const prev = hasPrev === 1 ? page.newestOutputIndex[offset]! : hasPrev === 2 ? page.overflowNewest!.get(offset)! : -Infinity;
            if (hasPrev === 0 || outputIndex > prev) {
                if (outputIndex >= -2147483648 && outputIndex <= 2147483647 && Number.isInteger(outputIndex)) {
                    page.hasNewest[offset] = 1;
                    page.newestOutputIndex[offset] = outputIndex;
                    page.overflowNewest?.delete(offset);
                } else {
                    page.hasNewest[offset] = 2;
                    page.overflowNewest ??= new Map();
                    page.overflowNewest.set(offset, outputIndex);
                }
            }
        }
        this.frozenCache.delete(slot);
    }

    /** Records a candidates event against `key`, incrementing `events` (and `readable`) and clearing `outputEventsAfter`. */
    recordCandidates(key: string, readable: boolean, stream?: string, rid?: string): void {
        const slot = stream !== undefined && rid !== undefined ? this.ensureRequestSlot(stream, rid) : this.ensureSlot(key);
        const pageIndex = Math.floor(slot / RIDGE_FACT_PAGE);
        const offset = slot % RIDGE_FACT_PAGE;
        const page = this.writablePage(pageIndex);
        if (slot >= this.count) this.count = slot + 1;
        page.events[offset] = page.events[offset]! + 1;
        page.outputEventsAfter[offset] = 0;
        if (readable) {
            page.readable[offset] = page.readable[offset]! + 1;
        }
        this.frozenCache.delete(slot);
    }

    private readSlot(slot: number): TokenRidgeFacts | undefined {
        if (slot >= this.count) return undefined;
        const cached = this.frozenCache.get(slot);
        if (cached !== undefined) return cached;
        const pageIndex = Math.floor(slot / RIDGE_FACT_PAGE);
        const page = this.pages[pageIndex];
        if (!page) return undefined;
        const offset = slot % RIDGE_FACT_PAGE;
        const ev = page.events[offset]!;
        const rd = page.readable[offset]!;
        const hasNewest = page.hasNewest[offset]!;
        const after = page.outputEventsAfter[offset]!;
        if (ev === 0 && rd === 0 && hasNewest === 0 && after === 0) return undefined;
        const newestOutputIndex =
            hasNewest === 1 ? page.newestOutputIndex[offset]! : hasNewest === 2 ? page.overflowNewest!.get(offset)! : null;
        const fact: TokenRidgeFacts = Object.freeze({ events: ev, readable: rd, newestOutputIndex, outputEventsAfter: after });
        if (this.frozenCache.size < 256) {
            this.frozenCache.set(slot, fact);
        }
        return fact;
    }

    get(key: string): TokenRidgeFacts | undefined {
        const slot = this.ordinalOf(key);
        return slot === undefined ? undefined : this.readSlot(slot);
    }

    has(key: string): boolean {
        return this.get(key) !== undefined;
    }

    *entries(): IterableIterator<[string, TokenRidgeFacts]> {
        for (let slot = 0; slot < this.count; slot += 1) {
            const fact = this.readSlot(slot);
            if (fact !== undefined) {
                yield [this.fullKey(slot), fact];
            }
        }
    }

    *keys(): IterableIterator<string> {
        for (let slot = 0; slot < this.count; slot += 1) {
            if (this.readSlot(slot) !== undefined) {
                yield this.fullKey(slot);
            }
        }
    }

    *values(): IterableIterator<TokenRidgeFacts> {
        for (let slot = 0; slot < this.count; slot += 1) {
            const fact = this.readSlot(slot);
            if (fact !== undefined) {
                yield fact;
            }
        }
    }

    [Symbol.iterator](): IterableIterator<[string, TokenRidgeFacts]> {
        return this.entries();
    }

    forEach(callback: (value: TokenRidgeFacts, key: string, map: RidgeFactsStore) => void, thisArg?: unknown): void {
        for (const [key, value] of this.entries()) {
            callback.call(thisArg, value, key, this);
        }
    }

    fork(): RidgeFactsStore {
        this.owned.clear();
        return new RidgeFactsStore(
            this.directory,
            this.keyStreams,
            this.keyRaw,
            this.streamKeys,
            this.streamIds,
            this.pages.slice(),
            this.count,
        );
    }
}

function freezePipelineValue(value: unknown): void {
    if (value === null || typeof value !== "object" || isStoreFrozenJson(value) || Object.isFrozen(value)) return;
    for (const child of Object.values(value)) freezePipelineValue(child);
    Object.freeze(value);
}

/** All immutable Map facades share readers; each source retains only its backing and proxy. */
const pipelineMapBackings = new WeakMap<object, ReadonlyMap<unknown, unknown>>();
const pipelineMapTarget = Object.freeze(new Map<unknown, unknown>());
function pipelineMapBacking(view: object): ReadonlyMap<unknown, unknown> {
    const backing = pipelineMapBackings.get(view);
    if (!backing) throw new TypeError("Invalid pipeline map receiver");
    return backing;
}
const rejectPipelineMapMutation = (): never => { throw new TypeError("Published pipeline map is read-only"); };
const pipelineMapReaders = {
    get(this: object, key: unknown): unknown { return pipelineMapBacking(this).get(key); },
    has(this: object, key: unknown): boolean { return pipelineMapBacking(this).has(key); },
    entries(this: object): MapIterator<[unknown, unknown]> { return pipelineMapBacking(this).entries(); },
    keys(this: object): MapIterator<unknown> { return pipelineMapBacking(this).keys(); },
    values(this: object): MapIterator<unknown> { return pipelineMapBacking(this).values(); },
    forEach(this: object, callback: (value: unknown, key: unknown, map: object) => void, thisArg?: unknown): void {
        pipelineMapBacking(this).forEach((value, key) => callback.call(thisArg, value, key, this));
    },
};
const pipelineMapHandler: ProxyHandler<Map<unknown, unknown>> = {
    get(target, key, receiver) {
        if (key === "size") return pipelineMapBacking(receiver).size;
        if (key === "set" || key === "delete" || key === "clear") return rejectPipelineMapMutation;
        if (key === Symbol.iterator) return pipelineMapReaders.entries;
        if (key === "get" || key === "has" || key === "entries" || key === "keys" || key === "values" || key === "forEach") return pipelineMapReaders[key];
        return Reflect.get(target, key, target);
    },
    set: rejectPipelineMapMutation, defineProperty: rejectPipelineMapMutation, deleteProperty: rejectPipelineMapMutation,
};
function readonlyPipelineMap<K, V>(backing: ReadonlyMap<K, V> | PipelineTable<V> | RidgeFactsStore): ReadonlyMap<K, V> {
    const view = new Proxy(pipelineMapTarget, pipelineMapHandler);
    pipelineMapBackings.set(view, backing as ReadonlyMap<unknown, unknown>);
    return view as ReadonlyMap<K, V>;
}

class RequestContribution {
    constructor(
        private readonly work: RequestWork,
        readonly order: number,
        readonly lane: string,
        readonly source: Lane["modelSource"],
    ) {}
    get entity(): RequestEntity { return this.work.entity; }
    get producer(): string { return this.entity.producer; }
    get role(): string { return this.entity.role ?? "unstated"; }
    get device(): string | null { return this.work.deviceId; }
    get active(): boolean { return this.entity.state === "active"; }
    get state(): RequestEntity["state"] { return this.entity.state; }
    get stage(): StageId { return this.entity.stage; }
    get start(): number { return this.entity.startNs; }
    get last(): number { return this.entity.lastNs; }
    get end(): number { return this.entity.endNs ?? this.entity.lastNs; }
    get completedWithoutAlternatives(): boolean { return this.work.probabilityEvents > 0 && this.work.alternativeEvents === 0; }
}
interface LaneContribution {
    lane: Lane;
    active: number;
    recent: PipelineOrder<RequestContribution>;
    producers: Map<string, PipelineMembership>;
    roles: Map<string, PipelineMembership>;
    devices: Map<string, PipelineMembership>;
    sources: Map<Lane["modelSource"], PipelineMembership>;
    repairRecent: boolean;
    repairRecentBound: RequestContribution | null;
}
const activeOrder = (a: RequestContribution, b: RequestContribution): number =>
    b.last - a.last || b.start - a.start || b.entity.id.localeCompare(a.entity.id);
const finishedOrder = (a: RequestContribution, b: RequestContribution): number =>
    b.end - a.end || a.start - b.start || a.entity.id.localeCompare(b.entity.id);
function changeMembership(map: Map<string, PipelineMembership>, value: string, order: number, add: boolean): void {
    let entries = map.get(value);
    if (add) {
        if (!entries) { entries = new PipelineMembership(); map.set(value, entries); }
        entries.add(order);
    } else if (entries) {
        entries.delete(order);
        if (entries.size === 0) map.delete(value);
    }
}
const recentOrder = (a: RequestContribution, b: RequestContribution): number => b.last - a.last || a.order - b.order;
/** Cursor-owned projections. Only the requests changed by a fold alter these indexes. */
class PipelineRequestProjection {
    private entries = new Map<string, RequestContribution>();
    private nextOrder = 0;
    private lanes = new Map<string, LaneContribution>();
    private active = new PipelineOrder(activeOrder);
    private finished = new PipelineOrder(finishedOrder);
    private activeTotal = 0;
    private finishedTotal = 0;
    private repairActive = false;
    private repairFinished = false;
    constructor(private readonly activeLimit: number, private readonly finishedLimit: number) {}
    readonly stages = new Map<StageId, number>();
    readonly completed = new Map<string, { requests: number; withoutAlternatives: number }>();
    cancelled = 0;
    get laneCount(): number { return this.lanes.size; }
    hasFinished(key: string): boolean {
        if (this.repairFinished) return true;
        const entry = this.entries.get(key);
        return entry !== undefined && !entry.active && this.finished.has(entry);
    }
    /** Drops a permanently evicted terminal request's contribution object while preserving aggregate lane/stage counts. */
    dropEvicted(key: string): void {
        this.entries.delete(key);
    }
    fork(): PipelineRequestProjection {
        const next = new PipelineRequestProjection(this.activeLimit, this.finishedLimit);
        next.entries = new Map(this.entries);
        next.nextOrder = this.nextOrder;
        next.active = this.active.fork();
        next.finished = this.finished.fork();
        next.activeTotal = this.activeTotal;
        next.finishedTotal = this.finishedTotal;
        next.repairActive = this.repairActive;
        next.repairFinished = this.repairFinished;
        for (const [key, value] of this.stages) next.stages.set(key, value);
        for (const [key, value] of this.completed) next.completed.set(key, { ...value });
        next.cancelled = this.cancelled;
        const copyMembers = <K>(map: Map<K, PipelineMembership>): Map<K, PipelineMembership> =>
            new Map([...map].map(([key, value]) => [key, value.fork()]));
        for (const [key, value] of this.lanes) next.lanes.set(key, {
            lane: { ...value.lane }, active: value.active, recent: value.recent.fork(), repairRecent: value.repairRecent,
            repairRecentBound: value.repairRecentBound,
            producers: copyMembers(value.producers), roles: copyMembers(value.roles),
            devices: copyMembers(value.devices), sources: copyMembers(value.sources),
        });
        return next;
    }
    note(work: RequestWork, model: string, source: Lane["modelSource"]): void {
        const entity = work.entity;
        const old = this.entries.get(entity.id);
        const order = old?.order ?? this.nextOrder++;
        if (old) this.change(old, false);
        const lane = `${entity.nodeId}\u0000${model}`;
        entity.laneKey = lane;
        entity.model = model;
        freezePipelineValue(entity);
        const entry = new RequestContribution(work, order, lane, source);
        this.entries.set(entity.id, entry);
        this.change(entry, true);
    }
    private change(entry: RequestContribution, add: boolean): void {
        const delta = add ? 1 : -1;
        const entity = entry.entity;
        let lane = this.lanes.get(entry.lane);
        if (!lane) {
            lane = {
                lane: { key: entry.lane, nodeId: entity.nodeId, model: entity.model, modelSource: entry.source,
                    producers: [], roles: [], deviceIds: [], index: 0, nodeIndex: 0, requests: 0 },
                active: 0, recent: new PipelineOrder(recentOrder), repairRecent: false, repairRecentBound: null,
                producers: new Map(), roles: new Map(), devices: new Map(), sources: new Map(),
            };
            this.lanes.set(entry.lane, lane);
        }
        lane.lane.requests += delta;
        lane.active += entry.active ? delta : 0;
        if (add) {
            lane.recent.add(entry);
            if (lane.recent.size > 1) lane.recent.delete(lane.recent.last!);
            if (lane.repairRecentBound && recentOrder(entry, lane.repairRecentBound) <= 0) {
                lane.repairRecent = false;
                lane.repairRecentBound = null;
            }
        } else if (lane.recent.has(entry)) {
            lane.recent.delete(entry);
            lane.repairRecent = true;
            if (!lane.repairRecentBound || recentOrder(entry, lane.repairRecentBound) < 0) lane.repairRecentBound = entry;
        }
        changeMembership(lane.producers, entry.producer, entry.order, add);
        changeMembership(lane.roles, entry.role, entry.order, add);
        if (entry.device) changeMembership(lane.devices, entry.device, entry.order, add);
        changeMembership(lane.sources, entry.source, entry.order, add);
        const list = entry.active ? this.active : this.finished;
        if (entry.active) this.activeTotal += delta;
        else this.finishedTotal += delta;
        if (add) {
            list.add(entry);
            const limit = entry.active ? this.activeLimit : this.finishedLimit;
            if (list.size > limit) list.delete(list.last!);
        } else if (list.has(entry)) {
            list.delete(entry);
            if (entry.active) this.repairActive = true;
            else this.repairFinished = true;
        }
        if (this.active.size === this.activeTotal) this.repairActive = false;
        if (this.finished.size === this.finishedTotal) this.repairFinished = false;
        this.stages.set(entry.stage, (this.stages.get(entry.stage) ?? 0) + delta);
        if (entry.state === "cancelled") this.cancelled += delta;
        if (entry.state === "completed") {
            let count = this.completed.get(entity.stream);
            if (!count) { count = { requests: 0, withoutAlternatives: 0 }; this.completed.set(entity.stream, count); }
            count.requests += delta;
            count.withoutAlternatives += entry.completedWithoutAlternatives ? delta : 0;
        }
    }
    publish(maxLanes: number, maxActive: number, maxFinished: number) {
        maxLanes = Number.isNaN(maxLanes) ? 0 : maxLanes;
        maxActive = Number.isNaN(maxActive) ? 0 : maxActive;
        maxFinished = Number.isNaN(maxFinished) ? 0 : maxFinished;
        const trim = (list: PipelineOrder<RequestContribution>, entry: RequestContribution, limit: number): void => {
            list.add(entry);
            if (list.size > limit) list.delete(list.last!);
        };
        if (this.repairActive || this.repairFinished || [...this.lanes.values()].some((lane) => lane.repairRecent)) {
            if (this.repairActive) this.active = new PipelineOrder(activeOrder);
            if (this.repairFinished) this.finished = new PipelineOrder(finishedOrder);
            for (const lane of this.lanes.values()) if (lane.repairRecent) lane.recent = new PipelineOrder(recentOrder);
            for (const entry of this.entries.values()) {
                if (entry.active && this.repairActive) trim(this.active, entry, this.activeLimit);
                if (!entry.active && this.repairFinished) trim(this.finished, entry, this.finishedLimit);
                const lane = this.lanes.get(entry.lane)!;
                if (lane.repairRecent) trim(lane.recent, entry, 1);
            }
            this.repairActive = false;
            this.repairFinished = false;
            for (const lane of this.lanes.values()) { lane.repairRecent = false; lane.repairRecentBound = null; }
        }
        const orderedKeys = (map: Map<string, PipelineMembership>): string[] =>
            [...map].sort((a, b) => a[1].first! - b[1].first!).map(([key]) => key);
        const candidates = [...this.lanes.values()].filter((value) => value.lane.requests > 0);
        let kept = candidates;
        if (kept.length > maxLanes) kept = candidates.slice().sort((a, b) =>
            (b.active > 0 ? 1 : 0) - (a.active > 0 ? 1 : 0) || b.active - a.active ||
            b.recent.first!.last - a.recent.first!.last || b.lane.requests - a.lane.requests ||
            a.lane.nodeId.localeCompare(b.lane.nodeId) || a.lane.model.localeCompare(b.lane.model)).slice(0, maxLanes);
        const lanes = kept.map((value) => {
            let source: Lane["modelSource"] = "unknown";
            let first = Infinity;
            let last = -1;
            for (const [key, entries] of value.sources) {
                if (key !== "unknown" && key !== "model_instance_id") {
                    if (entries.first! < first) { first = entries.first!; source = key; }
                } else if (first === Infinity && entries.last! > last) {
                    last = entries.last!; source = key;
                }
            }
            return { ...value.lane, modelSource: source, producers: orderedKeys(value.producers),
                roles: orderedKeys(value.roles), deviceIds: orderedKeys(value.devices) };
        }).sort((a, b) => a.nodeId.localeCompare(b.nodeId) || a.model.localeCompare(b.model));
        const nodes = [...new Set(lanes.map((lane) => lane.nodeId))];
        const keys = new Set(lanes.map((lane) => lane.key));
        lanes.forEach((lane, index) => { lane.index = index; lane.nodeIndex = nodes.indexOf(lane.nodeId); });
        const select = (list: PipelineOrder<RequestContribution>, limit: number): RequestEntity[] => {
            const selected: RequestEntity[] = [];
            for (const entry of list) {
                if (selected.length >= limit) break;
                if (keys.has(entry.lane)) selected.push(entry.entity);
            }
            return selected;
        };
        let activeOrderView = this.active;
        let finishedOrderView = this.finished;
        if (kept.length < candidates.length) {
            activeOrderView = new PipelineOrder(activeOrder);
            finishedOrderView = new PipelineOrder(finishedOrder);
            for (const entry of this.entries.values()) if (keys.has(entry.lane)) {
                trim(entry.active ? activeOrderView : finishedOrderView, entry, entry.active ? maxActive : maxFinished);
            }
        }
        const active = select(activeOrderView, maxActive);
        const finished = select(finishedOrderView, maxFinished);
        const requests = [...active, ...finished].sort((a, b) => a.startNs - b.startNs || a.id.localeCompare(b.id));
        return { lanes, nodes, requests, omittedLanes: candidates.length - lanes.length,
            omittedActive: this.activeTotal - active.length, omittedFinished: this.finishedTotal - finished.length };
    }
}

const RATE_PAGE = 128;
interface RateTimes { pages: number[][]; length: number; ordered: boolean; }

interface PipelineAccumulatorState {
    projection: PipelineRequestProjection;
    modelDependents: Map<string, Set<string>>;
    requestDependencies: Map<string, string[]>;
    dependencyLists: Map<string, Map<string, string[]>>;
    facts: Map<string, StreamFacts>;
    requests: Map<string, RequestWork>;
    evictedTerminalBits: PipelineMembership;
    evictedTerminalFallback: Set<string>;
    finishedQueue: string[];
    finishedQueuedSet: Set<string>;
    latestRequestByBase: PipelineTable<{ id: string; generation: number }>;
    sessionModel: Map<string,string>;
    instanceModel: Map<string,string>;
    streamPolicy: Map<string,string>;
    stageEvents: Map<StageId, { count: number; recent: number; evidence: string[] }>;
    kv: Map<string,KvPool>;
    physStates: Map<string,PhysicalPoolState>;
    sharedPrefixStates: Map<string,SharedPrefixStreamState>;
    layers: Map<string,LayerEntity>;
    omittedLayerIds: Map<string,OmittedLayer>;
    omittedLayerOverflow: boolean;
    omittedStructureLayers: number;
    operators: Map<string,OperatorEntity>;
    omittedOperatorIds: Set<string>;
    omittedOperatorOverflow: boolean;
    chunkRing: (ChunkEntity | undefined)[];
    chunkHead: number;
    chunkCount: number;
    tokenRing: (TokenCandidates | undefined)[];
    tokenKeyRing: (string | undefined)[];
    tokenHead: number;
    tokenCount: number;
    synthetic: boolean;
    tokenByKey: Map<string,TokenCandidates>;
    ridgeGroups: Map<string,RidgeGroup>;
    newestRidgeKey: string | null;
    ridgeFacts: RidgeFactsStore;
    ridgePublished: Map<string, TokenRidgeSource>;
    ridgeMemo: Map<ObservatoryEvent, { key: string; position: number; source: TokenRidgeSource }>;
    layerOwner: Map<string,LoadedModel>;
    nameKeyed: Set<LoadedModel>;
    loaded: ReturnType<ReturnType<typeof createLoadedModels>["checkpoint"]>;
    memory: ReturnType<ReturnType<typeof createMemoryLinks>["checkpoint"]>;
    memoryHasNamedLinks: boolean;
    rateTimes: Map<object, RateTimes>;
    lastNs: number | null;
    applied: number;
}

/** Clone graph values while retaining prototypes, Map order, internal aliases, and reusing SessionStore deep-frozen JSON. */
function copyPipelineValue<T>(value: T, seen = new Map<object, unknown>()): T {
    if (value === null || typeof value !== "object") return value;
    if (isStoreFrozenJson(value)) return value;
    const known = seen.get(value);
    if (known !== undefined) return known as T;
    if (value instanceof Map) {
        const out = new Map();
        seen.set(value, out);
        for (const [key, item] of value) out.set(copyPipelineValue(key, seen), copyPipelineValue(item, seen));
        return out as T;
    }
    if (value instanceof Set) {
        const out = new Set();
        seen.set(value, out);
        for (const item of value) out.add(copyPipelineValue(item, seen));
        return out as T;
    }
    if (Array.isArray(value)) {
        const out = new Array(value.length);
        seen.set(value, out);
        for (let i = 0; i < value.length; i += 1) {
            if (i in value) out[i] = copyPipelineValue(value[i], seen);
        }
        return out as T;
    }
    const out = Object.create(Object.getPrototypeOf(value));
    seen.set(value, out);
    for (const key of Object.keys(value)) out[key] = copyPipelineValue((value as Record<string, unknown>)[key], seen);
    return out;
}

function createPipelineAccumulator(options: DeriveOptions, held?: PipelineAccumulatorState) {
    let lastNs = held?.lastNs ?? null;
    let applied = held?.applied ?? 0;
    let boundOrdinals: SharedHistoryOrdinalSidecar | null = null;
    const identityKeys = createIdentityKeys();
    let facts = held ? held.facts : new Map<string, StreamFacts>();
    /** Retained request entities by canonical entity id (evicted terminal requests become compact tombstones). */
    const requests = held ? held.requests : new Map<string, RequestWork>();
    const evictedTerminalBits = held ? held.evictedTerminalBits : new PipelineMembership();
    const evictedTerminalFallback = held ? held.evictedTerminalFallback : new Set<string>();
    const finishedQueue = held ? held.finishedQueue : [];
    const finishedQueuedSet = held ? held.finishedQueuedSet : new Set<string>();
    const projection = held ? held.projection : new PipelineRequestProjection(
        Math.max(0, Math.floor(options.maxActive ?? MAX_ACTIVE_REQUESTS)),
        Math.max(0, Math.floor(options.maxFinished ?? MAX_FINISHED)));
    const dirtyRequests = new Set<string>();
    const modelDependents = held?.modelDependents ?? new Map<string, Set<string>>();
    const requestDependencies = held?.requestDependencies ?? new Map<string, string[]>();
    const dependencyLists = held?.dependencyLists ?? new Map<string, Map<string, string[]>>();
    const canonicalDependencies = (dependencies: string[]): string[] => {
        const first = dependencies[0]!;
        const second = dependencies[1] ?? "";
        let lists = dependencyLists.get(first);
        const known = lists?.get(second);
        if (known) return known;
        if (!lists) {
            lists = new Map();
            dependencyLists.set(first, lists);
            if (dependencyLists.size > 256) dependencyLists.delete(dependencyLists.keys().next().value!);
        }
        lists.set(second, dependencies);
        if (lists.size > 8) lists.delete(lists.keys().next().value!);
        return dependencies;
    };
    const dependencyKeys = new Map<string, string>();
    for (const key of modelDependents.keys()) dependencyKeys.set(key, key);
    const dependencyKey = (key: string): string => {
        const known = dependencyKeys.get(key);
        if (known !== undefined) return known;
        dependencyKeys.set(key, key);
        return key;
    };
    const dirtyModel = (key: string): void => {
        for (const request of modelDependents.get(key) ?? []) {
            if (requests.has(request)) dirtyRequests.add(request);
        }
    };
    /** Only reopened requests need an id distinct from their base key. */
    const latestRequestByBase = held ? held.latestRequestByBase : new PipelineTable<{ id: string; generation: number }>();
    const sessionModel = held ? held.sessionModel : new Map<string, string>();
    const instanceModel = held ? held.instanceModel : new Map<string, string>();
    /** Text capture policy per producer stream and session (a policy never crosses streams). */
    const streamPolicy = held ? held.streamPolicy : new Map<string, string>();
    const stageEvents = held ? held.stageEvents : new Map<StageId, { count: number; recent: number; evidence: string[] }>();
    let kv = held ? held.kv : new Map<string, KvPool>();
    const physStates = held ? held.physStates : new Map<string, PhysicalPoolState>();
    const sharedPrefixStates = held ? held.sharedPrefixStates : new Map<string, SharedPrefixStreamState>();
    const sharedPrefixStateFor = (stream: string): SharedPrefixStreamState => {
        let state = sharedPrefixStates.get(stream);
        if (!state) {
            state = new SharedPrefixStreamState();
            sharedPrefixStates.set(stream, state);
        }
        return state;
    };
    const maxFinished = Math.max(0, Math.floor(options.maxFinished ?? MAX_FINISHED));
    const maxActive = Math.max(0, Math.floor(options.maxActive ?? MAX_ACTIVE_REQUESTS));
    const maxLayers = Math.max(0, Math.floor(options.maxLayers ?? MAX_REPORTED_LAYERS));
    const maxOperators = Math.max(0, Math.floor(options.maxOperators ?? MAX_OPERATORS));
    const maxLanes = Math.max(0, Math.floor(options.maxLanes ?? MAX_LANES));
    let layers = held ? held.layers : new Map<string, LayerEntity>();
    /** Reported planes that are currently left out, by the id the plane would have. Never holds the id of a drawn plane. */
    let omittedLayerIds = held ? held.omittedLayerIds : new Map<string, OmittedLayer>();
    /** True once a left-out plane could not be remembered (MAX_OMITTED_ID_TRACK): the count is a lower bound from then on. */
    let omittedLayerOverflow = held ? held.omittedLayerOverflow : false;
    /** Structure planes left out (whole models), less those already counted as reported planes. */
    let omittedStructureLayers = held ? held.omittedStructureLayers : 0;
    let operators = held ? held.operators : new Map<string, OperatorEntity>();
    const omittedOperatorIds = held ? held.omittedOperatorIds : new Set<string>();
    /** True once a left-out operator could not be remembered (MAX_OMITTED_ID_TRACK): the count is a lower bound from then on. */
    let omittedOperatorOverflow = held ? held.omittedOperatorOverflow : false;
    const chunkRing = held ? held.chunkRing : new Array<ChunkEntity | undefined>(MAX_CHUNKS);
    let chunkHead = held ? held.chunkHead : 0;
    let chunkCount = held ? held.chunkCount : 0;
    const pushChunk = (chunk: ChunkEntity): void => {
        if (chunkCount < MAX_CHUNKS) {
            chunkRing[(chunkHead + chunkCount) % MAX_CHUNKS] = chunk;
            chunkCount += 1;
        } else {
            chunkRing[chunkHead] = chunk;
            chunkHead = (chunkHead + 1) % MAX_CHUNKS;
        }
    };

    const TOKEN_RING_CAP = MAX_TOKENS * 2 + 1;
    const tokenRing = held ? held.tokenRing : new Array<TokenCandidates | undefined>(TOKEN_RING_CAP);
    const tokenKeyRing = held ? held.tokenKeyRing : new Array<string | undefined>(TOKEN_RING_CAP);
    let tokenHead = held ? held.tokenHead : 0;
    let tokenCount = held ? held.tokenCount : 0;
    let synthetic = held ? held.synthetic : false;
    /** Token candidates by request and generated-token index, so a token event and its candidates event meet. */
    const tokenByKey = held ? held.tokenByKey : new Map<string, TokenCandidates>();
    const publishedTokens = new WeakMap<TokenCandidates, TokenCandidates>();
    const tokenFor = (e: ObservatoryEvent, reqKey: string | null, requestEntityId: string | null): TokenCandidates => {
        const index = int(e.attributes.index);
        if (reqKey !== null) dirtyRidgeGroups.add(reqKey);
        // Keep legacy requestless session/suffix equivalence, in a disjoint
        // domain. A request-present tuple can never capture that evidence.
        const suffix = String(index ?? e.event_id);
        const key = reqKey !== null
            ? tupleKey("token-request", reqKey, suffix)
            : tupleKey("token-legacy", `${e.session_id}|${suffix}`);
        let token = tokenByKey.get(key);
        if (!token) {
            token = {
                id: `tok:${e.event_id}`,
                eventId: e.event_id,
                candidatesEventId: null,
                requestEntityId,
                index,
                tokenId: null,
                probability: null,
                probabilityBasis: null,
                text: null,
                alternatives: null,
                ns: e.mono_ns,
            };
            tokenByKey.set(key, token);
            const writeIdx = (tokenHead + tokenCount) % TOKEN_RING_CAP;
            tokenRing[writeIdx] = token;
            tokenKeyRing[writeIdx] = key;
            tokenCount += 1;
            if (tokenCount > MAX_TOKENS * 2) {
                while (tokenCount > MAX_TOKENS) {
                    const oldKey = tokenKeyRing[tokenHead]!;
                    const oldTok = tokenRing[tokenHead]!;
                    tokenKeyRing[tokenHead] = undefined;
                    tokenRing[tokenHead] = undefined;
                    if (tokenByKey.get(oldKey) === oldTok) {
                        tokenByKey.delete(oldKey);
                    }
                    tokenHead = (tokenHead + 1) % TOKEN_RING_CAP;
                    tokenCount -= 1;
                }
            }
        }
        if (reqKey !== null) {
            const entry = ridgeGroups.get(reqKey)?.entries.get(suffix);
            if (entry && (entry.token === token || entry.token.eventId === token.eventId)) {
                const group = mutableRidgeGroup(reqKey)!;
                if (entry.token !== token) group.entries.set(suffix, { token, capturePolicy: entry.capturePolicy });
                group.revision = e;
                group.revisionCount = applied;
            }
        }
        publishedTokens.delete(token);
        return token;
    };

    /**
     * Token ridge rows per request key (a session key for requestless events), most recently updated last.
     * Kept apart from `tokens`, which is bounded across all requests: interleaved requests would otherwise push
     * each other's tokens out before a request has TOKEN_RIDGE_ROWS of its own.
     */
    const ridgeGroups = held ? held.ridgeGroups : new Map<string, RidgeGroup>();
    const ridgePublished = held ? held.ridgePublished : new Map<string, TokenRidgeSource>();
    const ridgeMemo = held?.ridgeMemo ?? new Map<ObservatoryEvent, { key: string; position: number; source: TokenRidgeSource }>();
    const dirtyRidgeGroups = new Set<string>();
    const ownedRidgeGroups = new Set<string>();
    const mutableRidgeGroup = (key: string): RidgeGroup | undefined => {
        const old = ridgeGroups.get(key);
        if (!old || ownedRidgeGroups.has(key)) return old;
        const next = { requestId: old.requestId, entries: new Map(old.entries), revision: old.revision, revisionCount: old.revisionCount };
        ridgeGroups.set(key, next);
        ownedRidgeGroups.add(key);
        return next;
    };
    /** Key of the group that got the newest candidates event. (Cast: it is assigned in `ridgeAdd`, which flow analysis does not see.) */
    let newestRidgeKey = held ? held.newestRidgeKey : null as string | null;
    /**
     * Ridge group of an event: its request, else its stream and session, so the requestless candidates of two
     * streams are grouped apart. That does not keep their token data apart: the requestless token of `tokenFor`
     * is keyed by session and index without the stream, so two streams that share a session id and send no
     * request id write into one token object, and their two groups can then hold an entry for the same entity.
     */
    const ridgeKeyOf = (e: ObservatoryEvent, stream: string, reqKey: string | null): string =>
        reqKey ?? tupleKey("token-ridge-requestless", stream, e.session_id);
    /**
     * Counts per ridge group, read off its events. Never evicted and never trimmed (unlike `ridgeGroups` and a
     * group's entries), so the text can give the real number of candidates events of a request past the row cap
     * and of a request whose rows are no longer kept. One small object per request or requestless session that
     * has output or candidates events.
     */
    const ridgeFacts = held ? held.ridgeFacts : new RidgeFactsStore();
    const isEvictedTerminal = (key: string): boolean => {
        const slot = ridgeFacts.ordinalOf(key);
        if (slot !== undefined && evictedTerminalBits.has(slot)) return true;
        return evictedTerminalFallback.has(key);
    };
    const markEvictedTerminal = (key: string): void => {
        const slot = ridgeFacts.ordinalOf(key);
        if (slot !== undefined) {
            evictedTerminalBits.add(slot);
        } else {
            evictedTerminalFallback.add(key);
        }
    };
    const ridgeAdd = (key: string, requestId: string, e: ObservatoryEvent, token: TokenCandidates, capturePolicy: string | null): void => {
        dirtyRidgeGroups.add(key);
        const group: RidgeGroup = mutableRidgeGroup(key) ?? { requestId, entries: new Map() };
        ownedRidgeGroups.add(key);
        group.revision = e;
        group.revisionCount = applied;
        // Re-inserted so the map's order is "least recently updated first".
        ridgeGroups.delete(key);
        ridgeGroups.set(key, group);
        if (requestId === "") {
            // No request id: one entry per token, keyed by the event the token entity is named after (its token
            // event, or its first candidates event while no token event has given a probability), with its own
            // copy of the token as it is now. A later candidates event for the same token (same session and
            // index, no token event at that index in between) has the same key and replaces the entry in place,
            // as it does with a request id: one token, one row, one entity id, showing the newer event. The token
            // panel's requestless tokens are keyed by session and index, so a later generation that starts again
            // at index 0 writes into the same token object: its token event renames the entity, which gives the
            // next entry a new key, and the copy keeps the earlier generation's row as it was. Without an index
            // every event is its own token (`tokenFor`), so every candidates event keeps its own entry.
            group.entries.set(token.eventId, { token: { ...token }, capturePolicy });
        } else {
            group.entries.set(String(int(e.attributes.index) ?? e.event_id), { token, capturePolicy });
        }
        if (group.entries.size > TOKEN_RIDGE_ROWS * 2) {
            let extra = group.entries.size - TOKEN_RIDGE_ROWS;
            for (const old of group.entries.keys()) {
                if (extra <= 0) {
                    break;
                }
                group.entries.delete(old);
                extra -= 1;
            }
        }
        if (ridgeGroups.size > MAX_RIDGE_REQUESTS) {
            for (const old of ridgeGroups.keys()) {
                ridgeGroups.delete(old);
                ridgePublished.delete(old);
                break;
            }
        }
        newestRidgeKey = key;
    };

    for (const s of held ? [] : STAGES) {
        stageEvents.set(s.id, { count: 0, recent: 0, evidence: [] });
    }

    // ----- loaded models, the model files 3D Memory links to them, and which loaded model owns a layer plane
    const loaded = createLoadedModels(held?.loaded);
    const memory = createMemoryLinks(held?.memory);
    let memoryHasNamedLinks = held?.memoryHasNamedLinks ?? false;
    const layerOwner = held ? held.layerOwner : new Map<string, LoadedModel>();
    /** Models whose planes are keyed by the name, no model instance ID being known yet. */
    const nameKeyed = held ? held.nameKeyed : new Set<LoadedModel>();
    /**
     * A model that was unloaded takes its planes with it: the planes it owns and those of its model instance
     * ID, whether their events name the model or carry the ID alone. Timing of an unloaded instance draws
     * nothing, before or after the unload. Planes of events that tell no model at all stay. Its planes that were
     * left out go the same way: they are no longer counted as left out.
     */
    const dropLayers = (stream: string, gone: LoadedModel | null, goneId: string | null): void => {
        for (const [id, o] of omittedLayerIds) {
            if ((gone !== null && o.owner === gone) || (goneId !== null && o.stream === stream && o.modelInstanceId === goneId)) {
                omittedLayerIds.delete(id);
            }
        }
        // omittedLayerOverflow stays set: an id past the cap was never remembered, so it
        // may belong to a model that is still loaded, and "at least" stays true.
        for (const [id, owner] of layerOwner) {
            if (owner === gone) {
                layerOwner.delete(id);
                rateTimes.delete(layers.get(id)!);
                layers.delete(id);
            }
        }
        if (goneId !== null) {
            for (const [id, l] of layers) {
                if (l.stream === stream && l.modelInstanceId === goneId) {
                    rateTimes.delete(layers.get(id)!);
                layers.delete(id);
                    layerOwner.delete(id);
                }
            }
        }
    };

    const factsFor = (e: ObservatoryEvent, stream: string): StreamFacts => {
        let f = facts.get(stream);
        if (!f) {
            f = emptyFacts(stream, e.producer.name, e.producer.node_id);
            f.instanceId = producerInstance(e);
            facts.set(stream, f);
        }
        if (typeof e.producer.role === "string") {
            f.role = e.producer.role;
        }
        if (e.producer.synthetic === true || e.attributes.synthetic === true) {
            f.synthetic = true;
        }
        return f;
    };

    const rateTimes = held?.rateTimes ?? new Map<object, RateTimes>();
    const ownedRequests = new Set<string>();
    const noteRate = (entity: object, ns: number): void => {
        let times = rateTimes.get(entity);
        if (!times) { times = { pages: [], length: 0, ordered: true }; rateTimes.set(entity, times); }
        let page = times.pages[times.pages.length - 1];
        if (page && ns < page[page.length - 1]!) times.ordered = false;
        if (!page || page.length === RATE_PAGE) { page = []; times.pages.push(page); }
        page.push(ns);
        times.length += 1;
    };
    const mutableRequest = (key: string): RequestWork | undefined => {
        const old = requests.get(key);
        if (!old) return undefined;
        dirtyRequests.add(key);
        if (ownedRequests.has(key)) return old;
        const next = copyPipelineValue(old);
        requests.set(key, next);
        ownedRequests.add(key);
        return next;
    };
    const apply = (e: ObservatoryEvent): void => {
        const t = e.event_type;
        const ord = boundOrdinals;
        const sOrd = ord !== null && applied < ord.processed ? ord.streamOrd[applied]! : 0;
        const stream = sOrd !== 0 ? ord!.streams[sOrd]! : identityKeys.stream(e);
        const f = factsFor(e, stream);
        synthetic ||= f.synthetic;
        f.level = higherLevel(f.level, e.sampling?.level);
        const runtime = isRuntime(f.role, f.producer);


        if (t.startsWith("xray.")) {
            memory.note(e);
            memoryHasNamedLinks ||= typeof e.attributes.si_model === "string" && e.attributes.si_model !== "";
        }
        const policy = str(e.attributes.text_capture);
        if (policy && (t === "session.created" || t === "session.started" || t === "engine.started")) {
            streamPolicy.set(identityKeys.session(stream, e.session_id), policy);
            f.textCapture = f.textCapture && f.textCapture !== policy ? `${f.textCapture},${policy}` : policy;
        }
        if (t === "session.created") {
            const m = str(e.attributes.model);
            if (m) {
                const key = identityKeys.session(stream, e.session_id);
                if (sessionModel.get(key) !== m) {
                    sessionModel.set(key, m);
                    dirtyModel(tupleKey("pipeline-session", key));
                }
            }
            const b = str(e.attributes.backend);
            if (b) {
                f.usedBackends.add(b);
            }
        } else if (t.startsWith("model.load.") || t === "model.unload") {
            const m = str(e.attributes.model);
            if (m && e.model_instance_id) {
                const key = tupleKey("model-instance", stream, e.model_instance_id);
                if (instanceModel.get(key) !== m) {
                    instanceModel.set(key, m);
                    dirtyModel(tupleKey("pipeline-instance", key));
                }
            }
            if (t === "model.load.completed") {
                // A load of a name under another model instance ID replaces the model in the list and unloads
                // nothing: the planes of the instance before it stay, as a run of their own that no model owns.
                const change = loaded.load(e, stream);
                if (change.dropped !== null) {
                    nameKeyed.delete(change.dropped);
                    for (const [id, owner] of layerOwner) {
                        if (owner === change.dropped) {
                            layerOwner.delete(id);
                        }
                    }
                }
                // Timing of this instance that came before its load (the model was known under another ID).
                const now = change.model;
                if (now !== null && now.modelInstanceId !== null) {
                    for (const l of layers.values()) {
                        if (l.stream === stream && l.model === now.name && l.modelInstanceId === now.modelInstanceId) {
                            layerOwner.set(l.id, now);
                        }
                    }
                }
            } else if (t === "model.unload") {
                const change = loaded.unload(e, stream);
                dropLayers(stream, change.dropped, change.goneId);
            }
            const b = str(e.attributes.backend);
            if (b) {
                f.usedBackends.add(b);
            }
        } else if (t === "backend.registered") {
            const b = str(e.attributes.backend);
            const caps = e.attributes.capabilities;
            if (b && Array.isArray(caps)) {
                f.registered.set(
                    b,
                    caps.filter((c): c is string => typeof c === "string"),
                );
            }
        } else if (t === "scheduler.configured") {
            f.schedulerConfigured = true;
            const total = int(e.attributes.kv_num_blocks);
            if (total !== null) {
                kvFor(kv, stream, e).totalBlocks = total;
            }
        }

        // ----- KV pool (logical blocks + physical backend KV)
        if (t.startsWith("kv.")) {
            f.kvEvents += 1;
            const isPhysicalKv = t === "kv.pool.configured" || t === "kv.usage" || t === "kv.sequence.usage" || t === "kv.shifted" || e.attributes.scope === "physical";
            if (isPhysicalKv) {
                f.kvPhysicalEvents += 1;
            } else if (!t.startsWith("kv.checkpoint.")) {
                f.kvLogicalEvents += 1;
            }
            const pool = kvFor(kv, stream, e);
            const blocks = int(e.attributes.blocks) ?? 0;
            if (t === "kv.allocated") {
                pool.usedBlocks += blocks;
            } else if (t === "kv.freed") {
                pool.usedBlocks = Math.max(0, pool.usedBlocks - blocks);
            } else if (t === "kv.reused") {
                pool.reusedTokens += int(e.attributes.tokens) ?? 0;
            } else if (t === "kv.pool.configured") {
                sharedPrefixStateFor(stream).configureModel(e.attributes);
                // Sonder Inference physical KV: one event per context created (model load).
                const phys = physFor(physStateFor(physStates, stream), e);
                phys.nCtx = int(e.attributes.n_ctx) ?? phys.nCtx;
                phys.typeK = str(e.attributes.type_k) ?? phys.typeK;
                phys.typeV = str(e.attributes.type_v) ?? phys.typeV;
                phys.bytesPerToken = int(e.attributes.bytes_per_token) ?? phys.bytesPerToken;
                phys.bytesTotal = int(e.attributes.total_bytes) ?? phys.bytesTotal;
                phys.device = str(e.attributes.device) ?? phys.device;
                // A reconfigure (model reload) empties the cache: drop the previous context's gauge.
                phys.cellsUsed = null;
                phys.cellsTotal = null;
                phys.bytesUsed = null;
                phys.occupancy = null;
                phys.sequences = null;
            } else if (t === "kv.sequence.usage") {
                // Sonder Inference: who holds each sequence. Physical, standard level; the newest snapshot per model_id.
                const phys = physFor(physStateFor(physStates, stream), e);
                phys.sequences = sequenceSnapshot(e, phys);
            } else if (t === "kv.usage") {
                // Sonder Inference physical KV gauge (cells and bytes; occupancy 0..1).
                const phys = physFor(physStateFor(physStates, stream), e);
                phys.cellsUsed = int(e.attributes.cells_used) ?? phys.cellsUsed;
                phys.cellsTotal = int(e.attributes.cells_total) ?? phys.cellsTotal;
                phys.bytesUsed = int(e.attributes.bytes_used) ?? phys.bytesUsed;
                phys.bytesTotal = int(e.attributes.bytes_total) ?? phys.bytesTotal;
                phys.occupancy = num(e.attributes.occupancy) ?? phys.occupancy;
            } else if (t === "kv.evicted") {
                if (e.attributes.scope === "physical") {
                    // Physical: seq_id, tokens, bytes, reason (idle_lru, slot_reset, prefix_trim).
                    const phys = physFor(physStateFor(physStates, stream), e);
                    phys.evictions += 1;
                    phys.evictedTokens += int(e.attributes.tokens) ?? 0;
                    phys.evictedBytes += int(e.attributes.bytes) ?? 0;
                    phys.lastEvictReason = str(e.attributes.reason) ?? phys.lastEvictReason;
                } else {
                    // Logical (scheduler): blocks, trigger_scheduler_request_id, total_evictions.
                    pool.logicalEvictions = int(e.attributes.total_evictions) ?? (pool.logicalEvictions ?? 0) + 1;
                }
            } else if (t === "kv.shifted") {
                // Physical context shift: seq_id, tokens_discarded, bytes_discarded.
                const phys = physFor(physStateFor(physStates, stream), e);
                phys.shifts += 1;
                phys.shiftedTokens += int(e.attributes.tokens_discarded) ?? 0;
                phys.shiftedBytes += int(e.attributes.bytes_discarded) ?? 0;
            } else if (t === "kv.pressure") {
                pool.occupancy = num(e.attributes.occupancy) ?? num(e.attributes.utilization) ?? pool.occupancy;
                pool.level = str(e.attributes.level) ?? pool.level;
                pool.totalBlocks = int(e.attributes.total_blocks) ?? pool.totalBlocks;
            }
            pushEvidence(pool.evidence, e.event_id);
        }
        if (isSharedPrefixEventType(t)) {
            const activeCoalesce = sharedPrefixStateFor(stream).note(e);
            if (!t.startsWith("kv.") && activeCoalesce) {
                f.kvEvents += 1;
                const pool = kvFor(kv, stream, e);
                pushEvidence(pool.evidence, e.event_id);
            }
        }

        // ----- layers and operators (reserved event families, proposed shapes)
        if (t.startsWith("backend.layer.")) {
            f.layerEvents += 1;
            // SI emits `layer_index` (backend.layer.timing); `layer` is the legacy/proposed name.
            const index = int(e.attributes.layer_index) ?? int(e.attributes.layer);
            // An event that names its model keeps that model's planes apart from another model's on the stream.
            const named = str(e.attributes.model);
            const eventInstanceId = str(e.model_instance_id);
            // Timing of a model instance that is known to be unloaded (a `model.unload` was seen for it) is late:
            // it draws nothing. A newer load of the name is no such proof, and neither is another model instance
            // ID than the listed model's: that timing is drawn, as a run of planes of its own.
            const stale = loaded.gone(e, stream);
            // The loaded model the event is about. A model known without a model instance ID takes the event's.
            const owner = stale ? null : loaded.of(e, stream);
            if (index !== null && index >= 0 && !stale) {
                // Timing that names a loaded model is that model's whether or not the event also carries the model
                // instance ID: both kinds land on one plane per layer, under the id a structure plane has.
                const modelInstanceId = named !== null && owner !== null ? owner.modelInstanceId : eventInstanceId;
                if (owner !== null && owner.modelInstanceId !== null && nameKeyed.delete(owner)) {
                    // Its planes so far were told by the name alone (no ID was known): they are the same planes.
                    for (const [oldId, o] of [...layerOwner]) {
                        const old = o === owner ? layers.get(oldId) : undefined;
                        if (old && old.model !== null && old.modelInstanceId === null) {
                            const newId = tupleKey("layer", stream, owner.modelInstanceId, String(old.layer));
                            layers.delete(oldId);
                            layerOwner.delete(oldId);
                            const renamed = { ...old, id: newId, modelInstanceId: owner.modelInstanceId };
                            const times = rateTimes.get(old);
                            rateTimes.delete(old);
                            if (times) rateTimes.set(renamed, times);
                            layers.set(newId, renamed);
                            layerOwner.set(newId, owner);
                            omittedLayerIds.delete(newId);
                        }
                    }
                    // The same for its planes that were left out: one plane is not counted under both ids.
                    for (const [oldId, o] of [...omittedLayerIds]) {
                        if (o.owner === owner && o.model !== null && o.modelInstanceId === null) {
                            const newId = tupleKey("layer", stream, owner.modelInstanceId, String(o.layer));
                            omittedLayerIds.delete(oldId);
                            if (!layers.has(newId)) {
                                omittedLayerIds.set(newId, { ...o, modelInstanceId: owner.modelInstanceId });
                            }
                        }
                    }
                }
                const id = named === null ? tupleKey("layer", stream, String(index)) : tupleKey("layer", stream, modelInstanceId ?? named, String(index));
                if (named !== null && owner !== null && modelInstanceId === null) {
                    nameKeyed.add(owner);
                }
                let l = layers.get(id);
                if (!l && layers.size >= maxLayers) {
                    if (!omittedLayerIds.has(id)) {
                        if (omittedLayerIds.size < MAX_OMITTED_ID_TRACK) {
                            omittedLayerIds.set(id, { stream, model: named, modelInstanceId, layer: index, owner });
                        } else {
                            omittedLayerOverflow = true;
                        }
                    }
                } else {
                    if (!l) {
                        // Left out before (the scene was full) and drawn now: no longer counted as left out.
                        omittedLayerIds.delete(id);
                        l = {
                            id,
                            stream,
                            model: named,
                            modelInstanceId,
                            structure: false,
                            layer: index,
                            layerCount: null,
                            events: 0,
                            lastDurationMs: null,
                            totalDurationMs: 0,
                            activationRms: null,
                            attentionEntropy: null,
                            ratePerSec: 0,
                            evidence: [],
                        };
                        layers.set(id, l);
                    }
                    if (owner) {
                        layerOwner.set(id, owner);
                    }
                    l.events += 1;
                    l.layerCount = int(e.attributes.layer_count) ?? l.layerCount;
                    const d = num(e.attributes.duration_ms);
                    if (d !== null) {
                        l.lastDurationMs = d;
                        l.totalDurationMs += d;
                    }
                    l.activationRms = num(e.attributes.activation_rms) ?? l.activationRms;
                    l.attentionEntropy = num(e.attributes.attention_entropy) ?? l.attentionEntropy;
                    noteRate(l, e.mono_ns);
                    pushEvidence(l.evidence, e.event_id);
                }
            }
        } else if (t.startsWith("backend.operator.")) {
            f.operatorEvents += 1;
            // SI emits `op_type` (backend.operator.activity); `operator` is the legacy/proposed name.
            const name = str(e.attributes.op_type) ?? str(e.attributes.operator);
            if (name) {
                const layer = int(e.attributes.layer);
                const id = tupleKey("operator", stream, name, String(layer ?? "-"));
                let o = operators.get(id);
                if (!o && operators.size >= maxOperators) {
                    if (!omittedOperatorIds.has(id)) {
                        if (omittedOperatorIds.size < MAX_OMITTED_ID_TRACK) {
                            omittedOperatorIds.add(id);
                        } else {
                            omittedOperatorOverflow = true;
                        }
                    }
                } else {
                    if (!o) {
                        o = { id, stream, operator: name, layer, events: 0, totalDurationMs: null, ratePerSec: 0, evidence: [] };
                        operators.set(id, o);
                    }
                    o.events += 1;
                    const d = num(e.attributes.duration_ms);
                    if (d !== null) {
                        o.totalDurationMs = (o.totalDurationMs ?? 0) + d;
                    }
                    noteRate(o, e.mono_ns);
                    pushEvidence(o.evidence, e.event_id);
                }
            }
        }

        // ----- physical KV of an unloaded model (model.unload carries `model`, not `model_id`)
        if (t === "model.unload") {
            const unloaded = str(e.attributes.model);
            sharedPrefixStates.get(stream)?.unloadModelByName(unloaded);
            const state = physStates.get(stream);
            if (state && unloaded !== null) {
                for (const [k, p] of state.byId) {
                    if (p.model === unloaded) {
                        state.byId.delete(k);
                    }
                }
            }
        }

        // ----- stage activity
        const staged = stageOfEvent(e, runtime);
        if (staged) {
            const s = stageEvents.get(staged.stage)!;
            s.count += 1;
            noteRate(s, e.mono_ns);
            pushEvidence(s.evidence, e.event_id);
        }

        // ----- requests
        const rid = e.request_id ?? null;
        const relevant = rid !== null && (staged !== null || t.startsWith("request.") || t.startsWith("kv.") || t.startsWith("scheduler."));
        let requestKey: string | null = null;
        if (relevant) {
            const baseKey = identityKeys.request(stream, rid);
            const latest = latestRequestByBase.get(baseKey);
            let activeKey = latest ? latest.id : baseKey;
            let w = mutableRequest(activeKey);
            const startsFresh =
                (t === "request.started" || t === "request.queued" || t === "scheduler.enqueued") &&
                ((w !== undefined && w.entity.state !== "active") || (w === undefined && isEvictedTerminal(activeKey)));
            if (startsFresh) {
                const nextGen = (latest?.generation ?? 0) + 1;
                activeKey = tupleKey("request-gen", stream, rid, String(nextGen));
                latestRequestByBase.set(baseKey, { id: activeKey, generation: nextGen });
                w = undefined;
            }
            requestKey = activeKey;
            // A request is born by a stage-moving event; facts and KV events alone do not create one.
            // Already-evicted terminal requests must never be resurrected by late stage events.
            if (!w && staged?.move && !isEvictedTerminal(activeKey)) {
                f.requests += 1;
                const initialState = Object.hasOwn(TERMINAL, t) ? TERMINAL[t]! : "active";
                const initialActiveStage = staged.stage === "output" ? null : staged.stage;
                w = {
                    entity: {
                        id: activeKey,
                        requestId: rid,
                        stream,
                        producer: e.producer.name,
                        role: f.role,
                        laneKey: "",
                        nodeId: e.producer.node_id,
                        model: "",
                        stage: staged.stage,
                        state: initialState,
                        kind: null,
                        completionTokens: null,
                        promptTokens: null,
                        outputEvents: 0,
                        startNs: e.mono_ns,
                        lastNs: e.mono_ns,
                        endNs: initialState === "active" ? null : e.mono_ns,
                        parentRequestId: null,
                        stageEntries: { [staged.stage]: e.mono_ns },
                        lastActiveStage: initialActiveStage,
                        transitions: [{ stage: staged.stage, monoNs: e.mono_ns, eventType: t }],
                        evidence: [],
                        lastEventId: e.event_id,
                        synthetic: f.synthetic,
                    },
                    routeModel: null,
                    requestedModel: null,
                    outcomeModel: initialState === "active" ? null : str(e.attributes.model),
                    sessionId: e.session_id,
                    modelInstanceId: e.model_instance_id ?? null,
                    deviceId: e.device_id ?? null,
                    parentConflict: false,
                    runId: null,
                    runConflict: false,
                    probabilityEvents: 0,
                    alternativeEvents: 0,
                };
                requests.set(activeKey, w);
                ownedRequests.add(activeKey);
                dirtyRequests.add(activeKey);
                if (initialState !== "active" && !finishedQueuedSet.has(activeKey)) {
                    finishedQueue.push(activeKey);
                    finishedQueuedSet.add(activeKey);
                }
            }
        }
        const rw = requestKey !== null ? requests.get(requestKey) : undefined;
        if (rw) {
            const w = rw;
            const r = w.entity;
            r.lastNs = e.mono_ns;
            r.lastEventId = e.event_id;
            pushEvidence(r.evidence, e.event_id);
            w.modelInstanceId ??= e.model_instance_id ?? null;
            w.deviceId ??= e.device_id ?? null;
            const parentId = str(e.attributes.parent_request_id);
            if (parentId && !w.parentConflict) {
                if (r.parentRequestId && r.parentRequestId !== parentId) {
                    w.parentConflict = true;
                    r.parentRequestId = null;
                } else {
                    r.parentRequestId = parentId;
                }
            }
            if (e.run_id) {
                if (w.runId && w.runId !== e.run_id) {
                    w.runConflict = true;
                }
                w.runId ??= e.run_id;
            }
            r.kind ??= str(e.attributes.kind);
            if (t === "route.selected") {
                w.routeModel = str(e.attributes.model) ?? w.routeModel;
            } else if (t === "request.started") {
                w.requestedModel = str(e.attributes.requested_model) ?? w.requestedModel;
                const sampler = str(e.attributes.sampler);
                if (sampler) {
                    f.samplers.add(sampler);
                }
            }
            const prompt = int(e.attributes.prompt_tokens);
            if (prompt !== null) {
                r.promptTokens = prompt;
            }
            const completion = int(e.attributes.completion_tokens);
            if (completion !== null && (t === "inference.decode.completed" || e.attributes.token_counts_from_backend === true || runtime)) {
                r.completionTokens = completion;
            }
            // Terminal states are sticky: a straggler request.completed/failed after
            // request.cancelled never overwrites the cancelled state or endNs.
            if (Object.hasOwn(TERMINAL, t) && r.state === "active") {
                r.state = TERMINAL[t]!;
                r.endNs = e.mono_ns;
                w.outcomeModel = str(e.attributes.model) ?? w.outcomeModel;
                if (!finishedQueuedSet.has(r.id)) {
                    finishedQueue.push(r.id);
                    finishedQueuedSet.add(r.id);
                }
                if (r.stage !== "output") {
                    r.stageEntries.output = e.mono_ns;
                    r.stage = "output";
                    r.transitions?.push({ stage: "output", monoNs: e.mono_ns, eventType: t });
                    if (r.transitions && r.transitions.length > MAX_STAGE_TRANSITIONS) {
                        r.transitions.splice(1, r.transitions.length - MAX_STAGE_TRANSITIONS);
                    }
                }
            } else if (staged && staged.move && r.state === "active" && r.stage !== "output") {
                if (STAGE_ORDER[staged.stage] >= STAGE_ORDER[r.stage] || t === "scheduler.preempted") {
                    if (r.stage !== staged.stage) {
                        r.stageEntries[staged.stage] = e.mono_ns;
                        r.stage = staged.stage;
                        if (staged.stage !== "output") {
                            r.lastActiveStage = staged.stage;
                        }
                        r.transitions?.push({ stage: staged.stage, monoNs: e.mono_ns, eventType: t });
                        if (r.transitions && r.transitions.length > MAX_STAGE_TRANSITIONS) {
                            r.transitions.splice(1, r.transitions.length - MAX_STAGE_TRANSITIONS);
                        }
                    }
                }
            }
        }

        // ----- output events (chunks / tokens)
        if (t === "inference.token.generated") {
            const unit = str(e.attributes.unit) ?? "token";
            const n = outputTokenCount(e);
            if (n === null) {
                f.chunkEvents += 1;
            } else {
                f.tokenUnitEvents += 1;
            }
            const reqKey = rid
                ? (requestKey ??
                  latestRequestByBase.get(identityKeys.request(stream, rid))?.id ??
                  identityKeys.request(stream, rid))
                : null;
            const req = rid ? (rw ?? (reqKey ? mutableRequest(reqKey) : undefined)) : undefined;
            if (req) {
                req.entity.outputEvents += 1;
            }
            const rawText = typeof e.attributes.text === "string" ? e.attributes.text : null;
            const policy = streamPolicy.get(identityKeys.session(stream, e.session_id)) ?? f.textCapture;
            const allowed = rawText !== null && captureAllowsText(policy);
            if (allowed) {
                f.textEvents += 1;
            }
            const probability = prob(e.attributes.probability);
            const copyGate = eventCopyGate(e);
            pushChunk({
                id: `chunk:${e.event_id}`,
                eventId: e.event_id,
                requestEntityId: req ? req.entity.id : null,
                laneKey: null,
                index: int(e.attributes.index),
                bytes: int(e.attributes.bytes),
                elapsedMs: num(e.attributes.elapsed_ms),
                unit,
                tokens: n,
                probability,
                ...(copyGate !== null ? { cplmCopyGate: copyGate } : {}),
                text: allowed ? rawText : null,
                textWithheld: rawText !== null && !allowed,
                ns: e.mono_ns,
            });
            // Ridge facts of the event's group: one more output event since its newest candidates event (arrival
            // order only, no index comparison), and, within a request, the highest index the output has reached.
            const outputIndex = reqKey !== null ? int(e.attributes.index) : null;
            const outKey = ridgeKeyOf(e, stream, reqKey);
            const isBaseReqKey = reqKey !== null && reqKey === identityKeys.request(stream, rid!);
            ridgeFacts.recordOutput(outKey, outputIndex, isBaseReqKey ? stream : undefined, isBaseReqKey ? rid! : undefined);
            if (copyGate !== null) {
                f.copyGateEvents += 1;
            }
            if (probability !== null || copyGate !== null) {
                if (probability !== null) {
                    f.probabilityEvents += 1;
                    if (req) {
                        req.probabilityEvents += 1;
                    }
                }
                const token = tokenFor(e, reqKey, req?.entity.id ?? null);
                token.eventId = e.event_id;
                token.id = `tok:${e.event_id}`;
                const tokenId = int(e.attributes.token_id);
                if (tokenId !== null) {
                    token.tokenId = tokenId;
                }
                if (probability !== null) {
                    token.probability = probability;
                }
                if (copyGate !== null) {
                    token.cplmCopyGate = copyGate;
                }
                const basis = readProbabilityBasis(e.attributes.probability_basis);
                if (basis !== null) {
                    token.probabilityBasis = basis;
                }
                token.text = allowed ? rawText : null;
                token.ns = e.mono_ns;
            }
        } else if (t === "inference.sampling.candidates") {
            const policy = streamPolicy.get(identityKeys.session(stream, e.session_id)) ?? f.textCapture;
            const alternatives = readAlternatives(e.attributes.candidates, captureAllowsText(policy));
            // Ridge facts count every candidates event of the group, readable or not (the lookup has no side effect).
            const candidatesReqKey = rid
                ? (requestKey ??
                  latestRequestByBase.get(identityKeys.request(stream, rid))?.id ??
                  identityKeys.request(stream, rid))
                : null;
            const ridgeKey = ridgeKeyOf(e, stream, candidatesReqKey);
            const isBaseCandKey = candidatesReqKey !== null && candidatesReqKey === identityKeys.request(stream, rid!);
            ridgeFacts.recordCandidates(ridgeKey, alternatives !== null, isBaseCandKey ? stream : undefined, isBaseCandKey ? rid! : undefined);
            if (alternatives !== null) {
                f.alternativeEvents += 1;
                const reqKey = candidatesReqKey;
                const req = rid ? (rw ?? (reqKey ? mutableRequest(reqKey) : undefined)) : undefined;
                if (req) {
                    req.alternativeEvents += 1;
                }
                const token = tokenFor(e, reqKey, req?.entity.id ?? null);
                token.alternatives = alternatives;
                token.candidatesEventId = e.event_id;
                if (token.tokenId === null) {
                    token.tokenId = int(e.attributes.sampled_token_id);
                }
                const basis = readProbabilityBasis(e.attributes.probability_basis);
                if (basis !== null) {
                    token.probabilityBasis = basis;
                }
                const candCopyGate = eventCopyGate(e);
                if (candCopyGate !== null && token.cplmCopyGate === undefined) {
                    f.copyGateEvents += 1;
                    token.cplmCopyGate = candCopyGate;
                }
                ridgeAdd(ridgeKey, rid ?? "", e, token, policy ?? null);
            }
        }
    };
    const finishedKeep = Math.max(maxFinished * 2 + 128, MAX_TOKENS * 4, MAX_CHUNKS * 2, 512);
    const evictOldFinished = (): void => {
        if (finishedQueue.length <= finishedKeep || projection.laneCount > maxLanes) {
            return;
        }
        const protectedIds = new Set<string>();
        for (let i = 0; i < chunkCount; i += 1) {
            const cid = chunkRing[(chunkHead + i) % MAX_CHUNKS]?.requestEntityId;
            if (cid) protectedIds.add(cid);
        }
        const keptTokens = Math.min(tokenCount, MAX_TOKENS * 2 + 1);
        for (let i = 0; i < keptTokens; i += 1) {
            const tid = tokenRing[(tokenHead + i) % TOKEN_RING_CAP]?.requestEntityId;
            if (tid) protectedIds.add(tid);
        }
        for (const key of ridgeGroups.keys()) protectedIds.add(key);
        let write = 0;
        let surplus = finishedQueue.length - finishedKeep;
        for (let read = 0; read < finishedQueue.length; read += 1) {
            const key = finishedQueue[read]!;
            if (surplus <= 0) {
                finishedQueue[write++] = key;
                continue;
            }
            const work = requests.get(key);
            if (!work || work.entity.state === "active") {
                finishedQueuedSet.delete(key);
                surplus -= 1;
                continue;
            }
            if (
                protectedIds.has(key) ||
                requestDependencies.has(key) ||
                projection.hasFinished(key)
            ) {
                finishedQueue[write++] = key;
                continue;
            }
            markEvictedTerminal(key);
            requests.delete(key);
            ownedRequests.delete(key);
            projection.dropEvicted(key);
            finishedQueuedSet.delete(key);
            surplus -= 1;
        }
        finishedQueue.length = write;
    };
    const flush = (): void => {
        const refresh = (key: string): void => {
            const work = mutableRequest(key);
            if (!work) return;
            const model = modelFor(work, work.entity.stream, sessionModel, instanceModel);
            projection.note(work, model.model, model.source);
            for (const dependency of requestDependencies.get(key) ?? []) {
                const users = modelDependents.get(dependency);
                if (users) {
                    users.delete(key);
                    if (users.size === 0) modelDependents.delete(dependency);
                }
            }
            const dependencies: string[] = [];
            if (!work.routeModel && !work.outcomeModel && !work.requestedModel) {
                const session = scopedSessionKey(work.entity.stream, work.sessionId);
                dependencies.push(dependencyKey(tupleKey("pipeline-session", session)));
                if (!sessionModel.has(session) && work.modelInstanceId) {
                    dependencies.push(dependencyKey(tupleKey("pipeline-instance", tupleKey("model-instance", work.entity.stream, work.modelInstanceId))));
                }
            }
            if (dependencies.length === 0) requestDependencies.delete(key);
            else requestDependencies.set(key, canonicalDependencies(dependencies));
            for (const dependency of dependencies) {
                let users = modelDependents.get(dependency);
                if (!users) { users = new Set<string>(); modelDependents.set(dependency, users); }
                users.add(key);
            }
        };
        for (const key of dirtyRequests) {
            refresh(key);
            if (ridgePublished.get(key)?.requestEntityId !== (requests.get(key)?.entity.id ?? null)) dirtyRidgeGroups.add(key);
        }
        dirtyRequests.clear();
        ownedRequests.clear();
        for (const key of dirtyRidgeGroups) {
            const group = ridgeGroups.get(key);
            if (!group) continue;
            const requestEntityId = requests.get(key)?.entity.id ?? null;
            const memo = group.revision ? ridgeMemo.get(group.revision) : undefined;
            if (memo?.key === key && memo.position === group.revisionCount && memo.source.requestEntityId === requestEntityId) {
                ridgePublished.set(key, memo.source);
                continue;
            }
            const entries = copyPipelineValue(group.entries);
            for (const entry of entries.values()) freezePipelineValue(entry);
            const source = Object.freeze({ requestId: group.requestId, requestEntityId, entries: readonlyPipelineMap(entries) });
            ridgePublished.set(key, source);
            if (group.revision) {
                ridgeMemo.set(group.revision, { key, position: group.revisionCount!, source });
                if (ridgeMemo.size > MAX_RIDGE_REQUESTS * 2) ridgeMemo.delete(ridgeMemo.keys().next().value!);
            }
        }
        dirtyRidgeGroups.clear();
        evictOldFinished();
    };
    const report = (options: DeriveOptions): PipelineModel => {
    flush();
    const nowNs = options.nowNs ?? lastNs;
    const windowStart = nowNs === null ? 0 : nowNs - RATE_WINDOW_MS * 1e6;
    const saved = { facts, layers, operators, kv, omittedLayerIds, omittedStructureLayers };
    // The cold renderer updates these containers while building its result.
    // Keep those updates in publication-owned copies.
    const owners = new Map<object, unknown>(loaded.list().map((model) => [model, model]));
    const copies = copyPipelineValue({ facts, layers, operators, kv, omittedLayerIds }, owners);
    facts = copies.facts;
    layers = copies.layers;
    operators = copies.operators;
    kv = copies.kv;
    omittedLayerIds = copies.omittedLayerIds;
    const rate = (entity: object): number => {
        if (Number.isNaN(windowStart)) return 0;
        const times = rateTimes.get(entity);
        if (!times) return 0;
        if (!times.ordered) {
            let recent = 0;
            for (const page of times.pages) for (const ns of page) if (ns > windowStart) recent += 1;
            return recent / (RATE_WINDOW_MS / 1000);
        }
        let lo = 0, hi = times.length;
        while (lo < hi) {
            const mid = lo + ((hi - lo) >>> 1);
            if (times.pages[Math.floor(mid / RATE_PAGE)]![mid % RATE_PAGE]! <= windowStart) lo = mid + 1;
            else hi = mid;
        }
        return (times.length - lo) / (RATE_WINDOW_MS / 1000);
    };
    for (const [id, layer] of layers) layer.ratePerSec = rate(saved.layers.get(id)!) * (RATE_WINDOW_MS / 1000);
    for (const [id, operator] of operators) operator.ratePerSec = rate(saved.operators.get(id)!) * (RATE_WINDOW_MS / 1000);
    try {
    const selection = projection.publish(maxLanes, maxActive, maxFinished);
    const { lanes, nodes, omittedLanes, omittedActive, omittedFinished } = selection;
    const requestList = selection.requests;
    const chunks: ChunkEntity[] = new Array(chunkCount);
    for (let i = 0; i < chunkCount; i += 1) {
        const c = { ...chunkRing[(chunkHead + i) % MAX_CHUNKS]! };
        if (c.requestEntityId) {
            c.laneKey = requests.get(c.requestEntityId)?.entity.laneKey ?? null;
        }
        chunks[i] = c;
    }

    const keptTokenCount = Math.min(tokenCount, MAX_TOKENS);
    const tokenStartOffset = tokenCount - keptTokenCount;
    const tokens: TokenCandidates[] = new Array(keptTokenCount);
    for (let i = 0; i < keptTokenCount; i += 1) {
        const token = tokenRing[(tokenHead + tokenStartOffset + i) % TOKEN_RING_CAP]!;
        let published = publishedTokens.get(token);
        if (!published) {
            published = copyPipelineValue(token);
            freezePipelineValue(published);
            publishedTokens.set(token, published);
        }
        tokens[i] = published;
    }

    // ----- Runtime turn -> Inference request (parent_request_id = Runtime request_id)
    const links: RequestLink[] = [];
    const children = requestList.filter((request) => request.parentRequestId !== null);
    if (children.length > 0) {
        const runtimeByRequestId = new Map<string, RequestEntity[]>();
        for (const r of requestList) {
            if (isRuntime(r.role, r.producer)) {
                const candidates = runtimeByRequestId.get(r.requestId) ?? [];
                candidates.push(r);
                runtimeByRequestId.set(r.requestId, candidates);
            }
        }
        for (const r of children) {
            const child = requests.get(r.id)!;
            const candidates = r.parentRequestId && !child.runConflict
                ? (runtimeByRequestId.get(r.parentRequestId) ?? []).filter((p) => {
                    const parent = requests.get(p.id)!;
                    return p !== r && !parent.runConflict && (!child.runId || !parent.runId || child.runId === parent.runId);
                })
                : [];
            // A bare parent id cannot distinguish compatible Runtime instances.
            // Keep ambiguous evidence inspectable instead of picking the last one.
            const parent = candidates.length === 1 ? candidates[0] : undefined;
            if (parent) {
                links.push({ from: parent.id, to: r.id });
            }
        }
    }

    // ----- stage summaries
    const inStage = projection.stages;
    const cancelledTotal = projection.cancelled;
    // ----- loaded models and their links from 3D Memory; structure planes of a linked model without layer events
    const loadedList = loaded.list();
    const modelLinks = inferenceLinks(loadedList, memoryHasNamedLinks ? memory.list() : []);
    const models: ModelEntity[] = loadedList.map((m) => ({
        id: tupleKey("model", m.stream, m.modelInstanceId ?? m.name),
        stream: m.stream,
        nodeId: m.node,
        synthetic: m.synthetic,
        instance: m.instance,
        name: m.name,
        modelInstanceId: m.modelInstanceId,
        totalLayers: m.totalLayers,
        evidence: m.evidence,
    }));
    const owners = new Set(layerOwner.values());
    const unowned = new Set<string>();
    for (const l of layers.values()) {
        // A plane that names its model and carries a model instance ID is known to be of that instance, not of
        // a listed model: only a plane that cannot be told apart keeps the stream as it is.
        if (!layerOwner.has(l.id) && (l.model === null || l.modelInstanceId === null)) {
            unowned.add(l.stream);
        }
    }
    loadedList.forEach((m, i) => {
        // Only where there is a layer to link and nothing reported to draw: a model no model file names, a model
        // with layer events of its own, and a stream whose layer events name no model keep what they have today.
        if (modelLinks.matches[i] === null || m.totalLayers === null || owners.has(m) || unowned.has(m.stream)) {
            return;
        }
        // All or nothing, for a count past MAX_STRUCTURE_LAYERS and for one that does not fit in what is left of
        // the scene: the first k planes of a model would read as a k-layer model. Either way the planes are counted.
        if (m.totalLayers > MAX_STRUCTURE_LAYERS || m.totalLayers > maxLayers - layers.size) {
            // Its reported planes that were left out are among these planes: each is counted once. Timing that
            // carries the model instance ID alone is the model's by its owner (its id is the stream's, not the name's).
            let counted = 0;
            for (const o of omittedLayerIds.values()) {
                const named = o.stream === m.stream && o.model !== null && (o.modelInstanceId ?? o.model) === (m.modelInstanceId ?? m.name);
                if ((o.owner === m || named) && o.layer < m.totalLayers) {
                    counted += 1;
                }
            }
            omittedStructureLayers += m.totalLayers - counted;
            return;
        }
        // Its planes are drawn: those of its reported planes that were left out under another id (timing that
        // carries the model instance ID alone) are among them and are no longer counted.
        for (const [oldId, o] of [...omittedLayerIds]) {
            if (o.owner === m && o.layer < m.totalLayers) {
                omittedLayerIds.delete(oldId);
            }
        }
        for (let index = 0; index < m.totalLayers; index += 1) {
            const id = tupleKey("layer", m.stream, m.modelInstanceId ?? m.name, String(index));
            omittedLayerIds.delete(id);
            layers.set(id, {
                id,
                stream: m.stream,
                model: m.name,
                modelInstanceId: m.modelInstanceId,
                structure: true,
                layer: index,
                layerCount: m.totalLayers,
                events: 0,
                lastDurationMs: null,
                totalDurationMs: 0,
                activationRms: null,
                attentionEntropy: null,
                ratePerSec: 0,
                evidence: m.evidence.slice(),
            });
        }
    });

    const hasLayers = layers.size > 0;
    const stages: StageSummary[] = STAGES.filter((s) => s.id !== "layers" || hasLayers).map((s) => {
        const ev = stageEvents.get(s.id)!;
        return {
            id: s.id,
            label: s.label,
            requests: inStage.get(s.id) ?? 0,
            ...(s.id === "output" && cancelledTotal > 0 ? { cancelledRequests: cancelledTotal } : {}),
            events: ev.count,
            ratePerSec: rate(ev),
            evidence: ev.evidence,
        };
    });
    for (const l of layers.values()) {
        l.ratePerSec /= RATE_WINDOW_MS / 1000;
    }
    for (const o of operators.values()) {
        o.ratePerSec /= RATE_WINDOW_MS / 1000;
    }

    for (const [stream, count] of projection.completed) {
        const streamFacts = facts.get(stream);
        if (streamFacts) {
            streamFacts.completedRequests += count.requests;
            streamFacts.completedProbsWithoutAlts += count.withoutAlternatives;
        }
    }

    // Health snapshot: only a stream with no logical kv.* events (physical kv.pool.configured / kv.usage / kv.shifted or scope "physical", and kv.checkpoint.*, don't count), viewed live (not scrubbed back), and an active scheduler.
    // Otherwise the event-derived numbers stand unchanged.
    if (options.followLive === true) {
        for (const f of facts.values()) {
            const sched = f.instanceId ? options.schedulers?.get(f.instanceId) : undefined;
            const snap = sched?.active === true ? sched.kv : null;
            if (f.kvLogicalEvents > 0 || !snap || snap.totalBlocks === null || snap.totalBlocks <= 0) {
                continue;
            }
            let used: number;
            if (snap.freeBlocks !== null) {
                used = Math.min(snap.totalBlocks, Math.max(0, snap.totalBlocks - snap.freeBlocks));
            } else if (snap.pinnedBlocks !== null) {
                used = Math.min(snap.totalBlocks, snap.pinnedBlocks);
            } else {
                continue;
            }
            let pool = kv.get(f.stream);
            if (!pool) {
                pool = {
                    id: tupleKey("kv", f.stream),
                    stream: f.stream,
                    producer: f.producer,
                    nodeId: f.nodeId,
                    usedBlocks: 0,
                    totalBlocks: null,
                    occupancy: null,
                    level: null,
                    reusedTokens: 0,
                    physical: [],
                    logicalEvictions: null,
                    evidence: [],
                };
                kv.set(f.stream, pool);
            }
            pool.totalBlocks = snap.totalBlocks;
            pool.usedBlocks = used;
            f.kvSnapshot = true;
        }
    }

    // ----- token alternatives ridge: one source per request, and the default request.
    // Default: of the requests in flight at the cursor that have candidates, the one that started first (ties by
    // request id, then key), so two live requests do not take turns. With none in flight, the owner of the newest
    // candidates event. Rows are built only for the default here; the others are built when they are shown.
    const tokenRidgeSources = new Map<string, TokenRidgeSource>();
    let defaultRidge: { key: string; startNs: number; requestId: string } | null = null;
    for (const key of ridgeGroups.keys()) {
        const entity = requests.get(key)?.entity ?? null;
        const published = ridgePublished.get(key)!;
        tokenRidgeSources.set(key, published);
        if (entity && entity.state === "active") {
            const earlier =
                defaultRidge === null ||
                entity.startNs < defaultRidge.startNs ||
                (entity.startNs === defaultRidge.startNs &&
                    (entity.requestId < defaultRidge.requestId || (entity.requestId === defaultRidge.requestId && key < defaultRidge.key)));
            if (earlier) {
                defaultRidge = { key, startNs: entity.startNs, requestId: entity.requestId };
            }
        }
    }
    const defaultKey = defaultRidge?.key ?? newestRidgeKey;
    const defaultSource = defaultKey !== null ? tokenRidgeSources.get(defaultKey) : undefined;
    const tokenRidge: TokenRidgeRow[] = defaultSource ? tokenRidgeRows(defaultSource) : [];
    freezePipelineValue(tokenRidge);

    const capabilities = [...facts.values()]
        .sort((a, b) => a.nodeId.localeCompare(b.nodeId) || a.producer.localeCompare(b.producer) || a.stream.localeCompare(b.stream))
        .map((f) => {
            f.declaredLevel = (f.instanceId ? options.declaredLevels?.get(f.instanceId) : undefined) ?? null;
            return producerCapabilities(f, f.instanceId ? options.health?.get(f.instanceId) : undefined);
        });

    for (const [stream, state] of physStates) {
        const pool = kv.get(stream);
        if (pool) {
            pool.physical = [...state.byId.values()].sort(physicalOrder);
            if (state.omitted > 0) {
                pool.omittedPhysical = state.omitted;
            }
        }
    }
    for (const [stream, spState] of sharedPrefixStates) {
        const summary = spState.summary();
        const pool = summary ? kv.get(stream) : undefined;
        if (summary && pool) {
            pool.sharedPrefix = summary;
        }
    }

    // Past MAX_OMITTED_ID_TRACK the left-out ids that were not remembered are not counted (a repeat cannot be told
    // from a new one): the count is then a lower bound, and the model says so.
    const omittedLayers = omittedLayerIds.size + omittedStructureLayers;
    const omittedOperators = omittedOperatorIds.size;

    const publication = copyPipelineValue<PipelineModel>({
        nowNs,
        stages,
        hasLayers,
        models,
        modelLinks: modelLinks.matches,
        modelLinkAmbiguous: modelLinks.ambiguous,
        memoryPresent: memory.present,
        lanes: undefined as unknown as Lane[],
        nodes: undefined as unknown as string[],
        requests: undefined as unknown as RequestEntity[],
        omittedFinished,
        ...(omittedActive > 0 ? { omittedActive } : {}),
        ...(omittedLayers > 0 ? { omittedLayers } : {}),
        ...(omittedLayers > 0 && omittedLayerOverflow ? { omittedLayersAtLeast: true } : {}),
        ...(omittedOperators > 0 ? { omittedOperators } : {}),
        ...(omittedOperators > 0 && omittedOperatorOverflow ? { omittedOperatorsAtLeast: true } : {}),
        ...(omittedLanes > 0 ? { omittedLanes } : {}),
        chunks: undefined as unknown as ChunkEntity[],
        kvPools: [...kv.values()].sort((a, b) => a.nodeId.localeCompare(b.nodeId) || a.stream.localeCompare(b.stream)),
        layers: undefined as unknown as LayerEntity[],
        operators: undefined as unknown as OperatorEntity[],
        tokens: undefined as unknown as TokenCandidates[],
        tokenRidge: undefined as unknown as TokenRidgeRow[],
        tokenRidgeKey: defaultSource ? defaultKey : null,
        tokenRidgeSources: undefined as unknown as Map<string, TokenRidgeSource>,
        tokenRidgeFacts: undefined as unknown as Map<string, TokenRidgeFacts>,
        links,
        capabilities,
        synthetic,
        windowMs: RATE_WINDOW_MS,
    });
    const detachedFacts = readonlyPipelineMap<string, TokenRidgeFacts>(ridgeFacts.fork());
    publication.lanes = lanes;
    publication.nodes = nodes;
    publication.chunks = chunks;
    publication.layers = [...layers.values()].sort(layerOrder);
    publication.operators = [...operators.values()].sort(
        (a, b) => a.stream.localeCompare(b.stream) || (a.layer ?? -1) - (b.layer ?? -1) || a.operator.localeCompare(b.operator),
    );
    publication.requests = requestList;
    publication.tokens = tokens;
    publication.tokenRidge = tokenRidge;
    publication.tokenRidgeFacts = detachedFacts;
    publication.tokenRidgeSources = readonlyPipelineMap(tokenRidgeSources);
    return publication;
    } finally {
        facts = saved.facts;
        layers = saved.layers;
        operators = saved.operators;
        kv = saved.kv;
        omittedLayerIds = saved.omittedLayerIds;
        omittedStructureLayers = saved.omittedStructureLayers;
    }
    };
    const checkpoint = (): PipelineAccumulatorState => {
        flush();
        const sharedRequests = new Map(requests);
        ownedRequests.clear();
        const sharedFacts = ridgeFacts.fork();
        const sharedLatest = latestRequestByBase.fork();
        const memoryState = memory.checkpoint();
        const memoryEntries = new Map(memoryState.states);
        const sharedPages = new Map<object, unknown>();
        for (const times of rateTimes.values()) {
            for (const page of times.pages) {
                if (page.length === RATE_PAGE) sharedPages.set(page, page);
            }
        }
        const rest = copyPipelineValue({
            facts,
            sessionModel,
            instanceModel,
            streamPolicy,
            stageEvents,
            kv,
            physStates,
            sharedPrefixStates,
            layers,
            omittedLayerIds,
            omittedLayerOverflow,
            omittedStructureLayers,
            operators,
            omittedOperatorIds,
            omittedOperatorOverflow,
            chunkRing,
            chunkHead,
            chunkCount,
            tokenRing,
            tokenKeyRing,
            tokenHead,
            tokenCount,
            synthetic,
            tokenByKey,
            newestRidgeKey,
            layerOwner,
            nameKeyed,
            loaded: loaded.checkpoint(),
            memory: { ...memoryState, states: new Map() as typeof memoryState.states },
            memoryHasNamedLinks,
            rateTimes,
            lastNs,
            applied,
        }, sharedPages);
        rest.memory.states = memoryEntries;
        return {
            ...rest,
            projection: projection.fork(),
            requests: sharedRequests,
            evictedTerminalBits: evictedTerminalBits.fork(),
            evictedTerminalFallback: new Set(evictedTerminalFallback),
            finishedQueue: finishedQueue.slice(),
            finishedQueuedSet: new Set(finishedQueuedSet),
            ridgeFacts: sharedFacts,
            latestRequestByBase: sharedLatest,
            ridgePublished: new Map(ridgePublished),
            ridgeMemo,
            ridgeGroups: new Map([...ridgeGroups].map(([key, group]) => [key, {
                requestId: group.requestId,
                entries: ridgePublished.get(key)!.entries as Map<string, TokenRidgeEntry>,
                revision: group.revision,
                revisionCount: group.revisionCount,
            }])),
            modelDependents: new Map([...modelDependents].map(([key, value]) => [key, new Set(value)])),
            requestDependencies: new Map(requestDependencies),
            dependencyLists,
        };
    };
    return {
        bindOrdinals(ordinals: SharedHistoryOrdinalSidecar | null): void {
            boundOrdinals = ordinals;
        },
        apply(event: ObservatoryEvent): void {
            apply(event);
            lastNs = event.mono_ns;
            applied += 1;
            if (projection.laneCount <= maxLanes && finishedQueue.length >= finishedKeep + 512) {
                flush();
            }
        },
        flush,
        report,
        checkpoint,
    };
}

export class Inference3dPipelineIndex {
    private readonly accumulator;
    private readonly options: DeriveOptions;
    constructor(options: DeriveOptions = {}, held?: PipelineAccumulatorState) {
        this.options = { maxFinished: options.maxFinished, maxActive: options.maxActive,
            maxLayers: options.maxLayers, maxOperators: options.maxOperators, maxLanes: options.maxLanes };
        this.accumulator = createPipelineAccumulator(this.options, held);
    }
    bindOrdinals(ordinals: SharedHistoryOrdinalSidecar | null): void { this.accumulator.bindOrdinals(ordinals); }
    apply(event: ObservatoryEvent): void { this.accumulator.apply(event); }
    flush(): void { this.accumulator.flush(); }
    report(options: DeriveOptions = {}): PipelineModel { return this.accumulator.report(options); }
    fork(): Inference3dPipelineIndex { return new Inference3dPipelineIndex(this.options, this.accumulator.checkpoint()); }
}

/** Cold reduction retained for callers holding ordinary event arrays. */
export function derivePipeline(events: readonly ObservatoryEvent[], options: DeriveOptions = {}): PipelineModel {
    const index = new Inference3dPipelineIndex(options);
    const nowNs = options.nowNs ?? events[events.length - 1]?.mono_ns ?? null;
    for (const event of events) {
        if (nowNs !== null && event.mono_ns > nowNs) break;
        index.apply(event);
    }
    return index.report({ ...options, nowNs });
}

const pipelineQueries = new Map<string, ReturnType<typeof createHistoryCheckpointQuery<DeriveOptions, PipelineModel, Inference3dPipelineIndex>>>();
let lastPipelineQuery: ReturnType<typeof createHistoryCheckpointQuery<DeriveOptions, PipelineModel, Inference3dPipelineIndex>> | undefined;

const EMPTY_PIPELINE_STATS = Object.freeze({
    builds: 0,
    reads: 0,
    events: 0,
    transfers: 0,
    declined: 0,
    rewinds: 0,
    faults: 0,
    lastDelta: 0,
});

export function pipelineIndexStats() {
    return lastPipelineQuery ? { ...lastPipelineQuery.stats } : null;
}

registerIndexStatsGetter("pipeline", () => pipelineIndexStats() ?? EMPTY_PIPELINE_STATS);

interface PipelineMemoEntry {
    limit: number;
    key: string;
    followLive: boolean;
    nowNs: number | null;
    health: DeriveOptions["health"];
    declaredLevels: DeriveOptions["declaredLevels"];
    schedulers: DeriveOptions["schedulers"];
    result: PipelineModel;
}

const pipelineReadMemo = new WeakMap<readonly ObservatoryEvent[], PipelineMemoEntry[]>();

function cloneMemoPublication(snapshot: PipelineModel): PipelineModel {
    return {
        ...snapshot,
        stages: snapshot.stages.map((s) => ({ ...s, evidence: s.evidence.slice() })),
        models: snapshot.models.map((m) => ({ ...m, evidence: m.evidence.slice() })),
        modelLinks: snapshot.modelLinks.slice(),
        lanes: snapshot.lanes.map((l) => ({
            ...l,
            producers: l.producers.slice(),
            roles: l.roles.slice(),
            deviceIds: l.deviceIds.slice(),
        })),
        nodes: snapshot.nodes.slice(),
        requests: snapshot.requests.slice(),
        chunks: snapshot.chunks.map((c) => ({ ...c })),
        kvPools: snapshot.kvPools.map((p) => ({ ...p, physical: p.physical.slice(), evidence: p.evidence.slice() })),
        layers: snapshot.layers.map((l) => ({ ...l, evidence: l.evidence.slice() })),
        operators: snapshot.operators.map((o) => ({ ...o, evidence: o.evidence.slice() })),
        tokens: snapshot.tokens.slice(),
        links: snapshot.links.map((lk) => ({ ...lk })),
        capabilities: snapshot.capabilities.map((c) => ({ ...c })),
        // Immutable/read-only frozen publications preserve exact reference identity on repeat reads.
        tokenRidge: snapshot.tokenRidge,
        tokenRidgeKey: snapshot.tokenRidgeKey,
        tokenRidgeSources: snapshot.tokenRidgeSources,
        tokenRidgeFacts: snapshot.tokenRidgeFacts,
    };
}

/** Store-aware incremental fold with bounded-gap historical checkpoints. */
export function derivePipelineAt(events: readonly ObservatoryEvent[], count?: number, options: DeriveOptions = {}): PipelineModel {
    const len = count === undefined ? events.length : Number.isNaN(count) ? 0 : Math.max(0, Math.min(events.length, Math.floor(count)));
    if (!isOrdered(events)) {
        lastPipelineQuery = undefined;
        return derivePipeline(events.slice(0, len), options);
    }
    const key = JSON.stringify([options.maxFinished ?? MAX_FINISHED, options.maxActive ?? MAX_ACTIVE_REQUESTS,
        options.maxLayers ?? MAX_REPORTED_LAYERS, options.maxOperators ?? MAX_OPERATORS, options.maxLanes ?? MAX_LANES].map(String));
    // A caller may supply a cursor earlier than the requested prefix.
    let limit = len;
    if (options.nowNs !== undefined && options.nowNs !== null && !Number.isNaN(options.nowNs)) {
        let lo = 0, hi = len;
        while (lo < hi) {
            const mid = lo + ((hi - lo) >>> 1);
            if (events[mid]!.mono_ns <= options.nowNs) lo = mid + 1;
            else hi = mid;
        }
        limit = lo;
    }
    const followLive = options.followLive === true;
    const nowNs = options.nowNs ?? null;
    let memo = pipelineReadMemo.get(events);
    if (memo) {
        for (let i = memo.length - 1; i >= 0; i -= 1) {
            const entry = memo[i]!;
            if (
                entry.limit === limit &&
                entry.key === key &&
                entry.followLive === followLive &&
                Object.is(entry.nowNs, nowNs) &&
                entry.health === options.health &&
                entry.declaredLevels === options.declaredLevels &&
                entry.schedulers === options.schedulers
            ) {
                return cloneMemoPublication(entry.result);
            }
        }
    }
    let query = pipelineQueries.get(key);
    if (!query) {
        const limits = { maxFinished: options.maxFinished, maxActive: options.maxActive,
            maxLayers: options.maxLayers, maxOperators: options.maxOperators, maxLanes: options.maxLanes };
        query = createHistoryCheckpointQuery(
            () => new Inference3dPipelineIndex(limits),
            {
                stride: 4096,
                maxCheckpoints: 24,
                lazyCheckpoints: true,
                bindBacking: (index, _backing, sourceEvents, upTo) => index.bindOrdinals(getSharedHistoryOrdinals(sourceEvents, upTo)),
            },
        );
        pipelineQueries.set(key, query);
        if (pipelineQueries.size > 4) {
            const oldestKey = pipelineQueries.keys().next().value;
            if (oldestKey !== undefined) {
                pipelineQueries.get(oldestKey)?.dispose();
                pipelineQueries.delete(oldestKey);
            }
        }
    }
    if (limit > 0) {
        getSharedHistoryOrdinals(events, limit);
    }
    lastPipelineQuery = query;
    const result = query.read(events, limit, options);
    if (!memo) {
        memo = [];
        pipelineReadMemo.set(events, memo);
    }
    memo.push({
        limit,
        key,
        followLive,
        nowNs,
        health: options.health,
        declaredLevels: options.declaredLevels,
        schedulers: options.schedulers,
        result: cloneMemoPublication(result),
    });
    if (memo.length > 2) {
        memo.shift();
    }
    return result;
}

/** Numeric SI model_id, or null for a non-numeric / absent id (sorts last, never supersedes). */
function numericId(id: string): number | null {
    const n = id === "" || id === "-" ? Number.NaN : Number(id);
    return Number.isFinite(n) ? n : null;
}

function physicalOrder(x: KvPhysical, y: KvPhysical): number {
    const a = numericId(x.modelId);
    const b = numericId(y.modelId);
    if (a !== null && b !== null) {
        return a - b || x.modelId.localeCompare(y.modelId);
    }
    return a !== null ? -1 : b !== null ? 1 : x.modelId.localeCompare(y.modelId);
}

interface PhysicalPoolState {
    byId: Map<string, KvPhysical>;
    omitted: number;
}

function physStateFor(map: Map<string, PhysicalPoolState>, stream: string): PhysicalPoolState {
    let state = map.get(stream);
    if (!state) {
        state = { byId: new Map(), omitted: 0 };
        map.set(stream, state);
    }
    return state;
}

/**
 * Physical KV entry for the event's model_id, bounded at MAX_KV_PHYSICAL entries per stream.
 * SI gives each load a new model_id, so per `model` name only the highest numeric id is kept:
 * a lower id arriving later is a stale straggler and gets a detached entry that is not stored.
 */
function physFor(state: PhysicalPoolState, e: ObservatoryEvent): KvPhysical {
    const raw = e.attributes.model_id;
    const modelId = typeof raw === "number" || typeof raw === "string" ? String(raw) : "-";
    const name = str(e.attributes.model);
    let phys = state.byId.get(modelId);
    const created = !phys;
    if (!phys) {
        phys = {
            modelId, model: null, nCtx: null, typeK: null, typeV: null, bytesPerToken: null, device: null,
            cellsUsed: null, cellsTotal: null, bytesUsed: null, bytesTotal: null, occupancy: null,
            evictions: 0, evictedTokens: 0, evictedBytes: 0, lastEvictReason: null,
            shifts: 0, shiftedTokens: 0, shiftedBytes: 0, sequences: null,
        };
    }
    phys.model = name ?? phys.model;
    const id = numericId(modelId);
    if (phys.model !== null && id !== null) {
        for (const p of state.byId.values()) {
            if (p !== phys && p.model === phys.model && (numericId(p.modelId) ?? -Infinity) > id) {
                if (!created) {
                    state.byId.delete(modelId);
                }
                return phys;
            }
        }
        for (const [k, p] of state.byId) {
            if (p !== phys && p.model === phys.model && (numericId(p.modelId) ?? Infinity) < id) {
                state.byId.delete(k);
            }
        }
    }
    if (created) {
        state.byId.set(modelId, phys);
        while (state.byId.size > MAX_KV_PHYSICAL) {
            const oldest = state.byId.keys().next().value;
            if (oldest === undefined) {
                break;
            }
            state.byId.delete(oldest);
            state.omitted += 1;
        }
    }
    return phys;
}

const MAX_SEQUENCES = 64;

function nonNegative(n: number | null): number | null {
    return n !== null && n >= 0 ? n : null;
}

/** The snapshot an event gives, or the stored one when a batched event is older than a direct one already held. */
function sequenceSnapshot(e: ObservatoryEvent, phys: KvPhysical): KvSequenceSnapshot | null {
    const a = e.attributes;
    const observedMs = num(a.observed_ms);
    const delivery = a.delivery === "direct" || a.delivery === "batched" ? a.delivery : null;
    const held = phys.sequences;
    if (held && delivery === "batched" && held.delivery === "direct" && observedMs !== null && held.observedMs !== null && observedMs < held.observedMs) {
        return held;
    }
    const raw = Array.isArray(a.sequences) ? (a.sequences as unknown[]) : [];
    const sequences = new Map<number, KvSequence>();
    let dropped = 0;
    let past = false;
    for (const item of raw) {
        const o = item !== null && typeof item === "object" && !Array.isArray(item) ? (item as Record<string, unknown>) : null;
        const seqId = o ? int(o.seq_id) : null;
        const cells = o ? int(o.cells) : null;
        const state = o?.state;
        if (!o || seqId === null || seqId < 0 || cells === null || cells < 0 || (state !== "active" && state !== "idle" && state !== "empty")) {
            dropped += 1;
        } else if (!sequences.has(seqId) && sequences.size >= MAX_SEQUENCES) {
            past = true;
        } else {
            // One entry per seq_id: a repeat replaces the earlier one.
            sequences.set(seqId, {
                seqId,
                state,
                cells,
                requestId: state === "active" ? str(o.request_id) : null,
                idleMs: state === "idle" ? nonNegative(int(o.idle_ms)) : null,
            });
        }
    }
    return {
        observedMs,
        atNs: e.mono_ns,
        delivery,
        nCtx: int(a.n_ctx),
        sharedPossible: typeof a.shared_possible === "boolean" ? a.shared_possible : null,
        sequences: [...sequences.values()].sort((x, y) => x.seqId - y.seqId),
        dropped,
        truncated: a.sequences_truncated === true || past,
    };
}

function kvFor(kv: Map<string, KvPool>, stream: string, e: ObservatoryEvent): KvPool {
    let pool = kv.get(stream);
    if (!pool) {
        pool = {
            id: tupleKey("kv", stream),
            stream,
            producer: e.producer.name,
            nodeId: e.producer.node_id,
            usedBlocks: 0,
            totalBlocks: null,
            occupancy: null,
            level: null,
            reusedTokens: 0,
            physical: [],
            logicalEvictions: null,
            evidence: [],
        };
        kv.set(stream, pool);
    }
    return pool;
}

/** `inference.sampling.candidates` `candidates`: [{token_id, probability, text?}]; sorted most probable first, capped at MAX_ALTERNATIVES. */
function readAlternatives(value: unknown, textAllowed: boolean): Alternative[] | null {
    if (!Array.isArray(value)) {
        return null;
    }
    const out: Alternative[] = [];
    for (const item of value) {
        if (typeof item !== "object" || item === null) {
            continue;
        }
        const o = item as Record<string, unknown>;
        const p = prob(o.probability);
        if (p === null) {
            continue;
        }
        out.push({ tokenId: int(o.token_id), probability: p, text: textAllowed && typeof o.text === "string" ? o.text : null });
    }
    return out.length > 0 ? out.sort((a, b) => b.probability - a.probability).slice(0, MAX_ALTERNATIVES) : null;
}

/** Human label of a producer stream key (name @ node). */
export function streamLabel(stream: string): string {
    const source = streamNameAndNode(stream);
    return source ? `${source.name} @ ${source.nodeId}` : "unknown producer stream";
}
