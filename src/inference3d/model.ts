/**
 * Data model of the 3D Inference view (docs/integration/inference3d.md).
 *
 * Everything here is derived from protocol events at the replay cursor.
 * The depth axis is the request pipeline that producers actually report
 * (Runtime route, Inference queue, prefill, decode, output), not transformer
 * layers. Layer planes and operator activity exist only when a producer
 * sends the reserved `backend.layer.*` / `backend.operator.*` events; token
 * probabilities only when it sends them. Nothing is estimated or invented.
 */
import type { KvSharedPrefixStats, KvTileQuant } from "../query/sharedPrefix";
export type { KvSharedPrefixStats, KvTileQuant };

/** Pipeline stages along the depth axis, in order. `layers` appears only with layer telemetry. */
export type StageId = "route" | "queue" | "prefill" | "layers" | "decode" | "output";

export interface StageDef {
    id: StageId;
    label: string;
    /** Which events place a request in this stage (shown in the legend and the stage rail). */
    evidence: string;
}

export const STAGES: readonly StageDef[] = [
    { id: "route", label: "Route", evidence: "Runtime request.started, route.selected, route.changed" },
    { id: "queue", label: "Queue", evidence: "request.queued, scheduler.enqueued, scheduler.preempted" },
    { id: "prefill", label: "Prefill", evidence: "request.started, scheduler.admitted, scheduler.prefill.*, kv.allocated, kv.reused" },
    { id: "layers", label: "Layers", evidence: "backend.layer.* (deep telemetry only)" },
    { id: "decode", label: "Decode", evidence: "inference.decode.started, inference.token.generated" },
    { id: "output", label: "Output", evidence: "request.completed, request.failed, request.cancelled" },
];

export const STAGE_ORDER: Record<StageId, number> = { route: 0, queue: 1, prefill: 2, layers: 3, decode: 4, output: 5 };

export type RequestState = "active" | "completed" | "failed" | "cancelled";

export interface StageSummary {
    id: StageId;
    label: string;
    /** Requests currently in this stage at the cursor (for `output`: finished requests). */
    requests: number;
    /** Cancelled requests counted in this stage (populated on `output`). */
    cancelledRequests?: number;
    /** Events of this stage up to the cursor. */
    events: number;
    /** Events of this stage per second over the trailing window ending at the cursor. */
    ratePerSec: number;
    /** Most recent evidence event ids (newest last, bounded). */
    evidence: string[];
}

export interface Lane {
    key: string;
    nodeId: string;
    model: string;
    /** How the model name was found. */
    modelSource: "route.selected" | "requested_model" | "session.created" | "model.load" | "model_instance_id" | "unknown";
    producers: string[];
    roles: string[];
    deviceIds: string[];
    /** Stable order: by node, then model. */
    index: number;
    /** Index of the node group the lane belongs to. */
    nodeIndex: number;
    requests: number;
}

export interface RequestEntity {
    /** Opaque canonical identity of (producer stream, request_id). */
    id: string;
    requestId: string;
    stream: string;
    producer: string;
    role: string | null;
    laneKey: string;
    nodeId: string;
    model: string;
    stage: StageId;
    state: RequestState;
    kind: string | null;
    /** Backend-reported completion tokens (request.completed/decode.completed), null until reported. */
    completionTokens: number | null;
    /** Prompt tokens (inference.prefill.completed / scheduler.enqueued / request outcome), null until reported. */
    promptTokens: number | null;
    /** Sampled output events (unit chunk or token). */
    outputEvents: number;
    startNs: number;
    lastNs: number;
    endNs: number | null;
    parentRequestId: string | null;
    /** Stage-entry times (mono_ns) actually observed. */
    stageEntries: Partial<Record<StageId, number>>;
    /** Last non-output stage observed before a terminal outcome (e.g. decode when cancelled mid-decode). */
    lastActiveStage?: StageId | null;
    /** Ordered per-request stage transitions observed (never mixes distinct request_ids). */
    transitions?: { stage: StageId; monoNs: number; eventType: string }[];
    evidence: string[];
    lastEventId: string;
    synthetic: boolean;
}

export interface ChunkEntity {
    /** Entity id: `chunk:<event_id>`. */
    id: string;
    eventId: string;
    requestEntityId: string | null;
    laneKey: string | null;
    index: number | null;
    bytes: number | null;
    elapsedMs: number | null;
    unit: string;
    /** Tokens in this event when `unit` is token (never for chunks). */
    tokens: number | null;
    probability: number | null;
    /** Optional Bifocal / CPLM pointer copy-gate scalar in [0, 1] when reported; omitted when absent. */
    cplmCopyGate?: number;
    /** Text only when the event carries it and the session's capture policy allows it. */
    text: string | null;
    textWithheld: boolean;
    ns: number;
}

export interface KvPool {
    /** Opaque canonical producer-scoped KV identity. */
    id: string;
    stream: string;
    producer: string;
    nodeId: string;
    /**
     * Logical blocks in use: kv.allocated blocks minus kv.freed blocks. With no kv.* events, a live view
     * and an active scheduler, the health `scheduler.kv` snapshot (total minus free, else pinned) instead.
     */
    usedBlocks: number;
    /** From scheduler.configured kv_num_blocks or kv.pressure total_blocks. */
    totalBlocks: number | null;
    /** Latest kv.pressure occupancy (0..1), producer-reported only; null for snapshot-seeded pools (use usedBlocks / totalBlocks). */
    occupancy: number | null;
    level: string | null;
    reusedTokens: number;
    /** Physical backend KV from kv.pool.configured / kv.usage (Sonder Inference), null until reported. */
    physical: KvPhysical[];
    /** Physical model_id entries evicted past MAX_KV_PHYSICAL (present when > 0). */
    omittedPhysical?: number;
    /** Logical kv.evicted total (total_evictions), null until reported. */
    logicalEvictions: number | null;
    /** Shared-prefix Multi-Agent GQA KV decode coalescing summary when active; omitted when absent. */
    sharedPrefix?: KvSharedPrefixStats;
    evidence: string[];
}

/** Physical KV of one resident model (SI separates its events by `model_id`). */
export interface KvPhysical {
    /** SI `model_id` as a string, or "-" when the producer does not send one. */
    modelId: string;
    model: string | null;
    nCtx: number | null;
    typeK: string | null;
    typeV: string | null;
    bytesPerToken: number | null;
    device: string | null;
    cellsUsed: number | null;
    cellsTotal: number | null;
    bytesUsed: number | null;
    bytesTotal: number | null;
    /** kv.usage occupancy (0..1). */
    occupancy: number | null;
    /** Physical kv.evicted: events, tokens, bytes and the latest reason. */
    evictions: number;
    evictedTokens: number;
    evictedBytes: number;
    lastEvictReason: string | null;
    /** Physical kv.shifted: events, discarded tokens and bytes. */
    shifts: number;
    shiftedTokens: number;
    shiftedBytes: number;
    /** Newest `kv.sequence.usage` snapshot (who holds each sequence), null until reported or after a reconfigure. */
    sequences: KvSequenceSnapshot | null;
}

/** One sequence (slot) of a physical KV context, from `kv.sequence.usage`. */
export interface KvSequence {
    seqId: number;
    state: "active" | "idle" | "empty";
    cells: number;
    requestId: string | null;
    idleMs: number | null;
}

/** The newest `kv.sequence.usage` of one model: the sequences as reported (at most 64) and how the event arrived. */
export interface KvSequenceSnapshot {
    observedMs: number | null;
    /** `mono_ns` of the event, to age the report against the replay cursor. */
    atNs: number;
    delivery: "direct" | "batched" | null;
    nCtx: number | null;
    sharedPossible: boolean | null;
    sequences: KvSequence[];
    /** Entries of the newest event that were malformed and left out (entries past 64 are not counted here: see `truncated`). */
    dropped: number;
    /** The producer cut its list (`sequences_truncated`) or more than 64 entries came. */
    truncated: boolean;
}

/**
 * A model a producer has loaded at the cursor (`model.load.completed`, or a layer event that names a model whose
 * load is not in view). One per producer stream and model name; a reload under another model instance ID replaces it.
 */
export interface ModelEntity {
    /** Opaque canonical identity of (producer stream, model instance ID or name). */
    id: string;
    stream: string;
    /** `producer.node_id` and `producer.synthetic` of its events: a model links only within one node and one of the two. */
    nodeId: string;
    synthetic: boolean;
    /** Producer instance ID; null when the events reveal none. */
    instance: string | null;
    name: string;
    modelInstanceId: string | null;
    /** `total_layers` of the load; null when not reported. */
    totalLayers: number | null;
    evidence: string[];
}

export interface LayerEntity {
    /**
     * Opaque canonical identity of (producer stream, layer index) when the events name no model; of (producer
     * stream, model instance ID or model name, layer index) when they do.
     */
    id: string;
    stream: string;
    /** The model the layer belongs to, by the name it was loaded under; null when the events name none. */
    model: string | null;
    /** `model_instance_id` of the layer's events (for a structure plane: of the load); null when not reported. */
    modelInstanceId: string | null;
    /**
     * True for a plane drawn from the model's `total_layers` alone: the model is linked from 3D Memory and no
     * layer event of it is in view. It has no events, no timing and no rate.
     */
    structure: boolean;
    layer: number;
    layerCount: number | null;
    events: number;
    lastDurationMs: number | null;
    totalDurationMs: number;
    activationRms: number | null;
    attentionEntropy: number | null;
    ratePerSec: number;
    evidence: string[];
}

export interface OperatorEntity {
    /** Opaque canonical identity of (producer stream, operator name, layer). */
    id: string;
    stream: string;
    operator: string;
    layer: number | null;
    events: number;
    totalDurationMs: number | null;
    ratePerSec: number;
    evidence: string[];
}

export type ProbabilityBasis = "post_sampling" | "pre_sampling";

export interface Alternative {
    tokenId: number | null;
    probability: number;
    text: string | null;
}

export interface TokenCandidates {
    /** Entity id: `tok:<event_id>`. */
    id: string;
    /** The inference.token.generated event (or the candidates event when no token event carries a probability). */
    eventId: string;
    /** The inference.sampling.candidates event, if any. */
    candidatesEventId: string | null;
    requestEntityId: string | null;
    index: number | null;
    tokenId: number | null;
    probability: number | null;
    /** Distribution basis when reported (`post_sampling` or `pre_sampling`); null for older producers. */
    probabilityBasis: ProbabilityBasis | null;
    /** Optional Bifocal / CPLM pointer copy-gate scalar in [0, 1] when reported; omitted when absent. */
    cplmCopyGate?: number;
    text: string | null;
    alternatives: Alternative[] | null;
    ns: number;
}

/** Most tokens of one request kept for the token alternatives ridge (rows, oldest first). */
export const TOKEN_RIDGE_ROWS = 32;
/** Requests whose token ridge rows are kept: the ones with the most recent candidates events. */
export const MAX_RIDGE_REQUESTS = 128;

/**
 * Why a ridge row has no rank for its sampled token:
 * - `outside-top-k`: the sampled token id is reported, every candidate has an id, and none of them is it;
 * - `capture-off`: neither the sampled token nor any candidate carries an id, and the session's declared text
 *   capture policy (`capturePolicy` on the row) does not allow text (Sonder Inference sends token ids only when
 *   it does);
 * - `ids-missing`: ids are missing or incomplete for another reason, so the rank is unknown.
 * The rank is never inferred from equal probabilities.
 */
export type SampledRankGap = "outside-top-k" | "capture-off" | "ids-missing";

/**
 * One sampled token of the token alternatives ridge: a token that has an `inference.sampling.candidates` event.
 * Plain data, built by `tokenRidgeRows` (./tokenRidge) from a source that `derivePipeline` keeps; rows are never
 * shared between requests, and no two rows of a ridge have the same `eventId`.
 */
export interface TokenRidgeRow {
    /** The events' `request_id`; "" when they carry none. */
    requestId: string;
    /** Generated-token index; null when the producer sends none. */
    index: number | null;
    /** The inference.token.generated event (or the candidates event when no token event carries a probability). */
    eventId: string;
    /** The inference.sampling.candidates event. */
    candidatesEventId: string;
    /** Candidate probabilities, most probable first (at most MAX_ALTERNATIVES of ./derive). */
    probabilities: number[];
    /**
     * One display label per candidate: its text (quoted) when the capture policy allows text, else `token <id>`;
     * `#<rank>` for a candidate that has neither. Null when no candidate has text or an id.
     */
    labels: string[] | null;
    /** Position of the sampled token among the candidates (0 = most probable), matched by token id only; null when unknown or absent. */
    sampledRank: number | null;
    /** Why `sampledRank` is null; null when it is known. */
    sampledRankGap: SampledRankGap | null;
    /** Display label of the sampled token (text when allowed, else `token <id>`); null when neither is reported. */
    sampledLabel: string | null;
    /** The request entity the row belongs to; null when no request entity exists for its events. */
    requestEntityId: string | null;
    /** Probability of the sampled token from its inference.token.generated event; null when not reported. */
    probability: number | null;
    /** Distribution basis when reported. */
    probabilityBasis: ProbabilityBasis | null;
    /** Optional Bifocal / CPLM pointer copy-gate scalar in [0, 1] when reported; omitted when absent. */
    cplmCopyGate?: number;
    /** The session's declared text capture policy when the candidates event arrived; null when none was declared. */
    capturePolicy: string | null;
}

/** One candidate-bearing token of a ridge source: the token and the capture policy its candidates arrived under. */
export interface TokenRidgeEntry {
    token: TokenCandidates;
    capturePolicy: string | null;
}

/**
 * Counts read off the events of one ridge group (a request, or one producer stream's requestless session) at the
 * cursor. Kept for every group, also for one whose rows are trimmed or no longer kept, so the text can give the
 * real number of candidates events and say what a ridge's front row leaves out. Nothing here is inferred.
 */
export interface TokenRidgeFacts {
    /** `inference.sampling.candidates` events of the group. */
    events: number;
    /** Those of them that carry at least one readable candidate (a row can be built from them). */
    readable: number;
    /**
     * Highest `index` on the group's `inference.token.generated` events; null when none carries one, and always
     * null for a requestless group (an index is an identity only within a request).
     */
    newestOutputIndex: number | null;
    /** The group's `inference.token.generated` events (any unit) that arrived after its newest candidates event. */
    outputEventsAfter: number;
}

/**
 * The candidate-bearing tokens of one request (or of one producer stream's requestless session), from which its
 * ridge rows are built on demand (`tokenRidgeRows` in ./tokenRidge). Plain data owned by the model.
 */
export interface TokenRidgeSource {
    /** The events' `request_id`; "" when they carry none. */
    requestId: string;
    /** The request entity, when one exists for these events. */
    requestEntityId: string | null;
    /**
     * In arrival order; at most 2 x TOKEN_RIDGE_ROWS. Keyed by generated-token index within a request (else the
     * candidates event id), so a repeated candidates event replaces its row in place. A requestless group is
     * keyed by the event its token entity is named after (the token's `eventId` when the candidates event
     * arrived), and each entry holds its own copy of the token as it was then.
     */
    entries: ReadonlyMap<string, TokenRidgeEntry>;
}

export interface RequestLink {
    /** Runtime turn entity id. */
    from: string;
    /** Inference request entity id. */
    to: string;
}

export type PanelId = "pipeline" | "layers" | "operators" | "probabilities" | "alternatives" | "kv" | "output-text";
export type Availability = "available" | "unavailable" | "waiting" | "not-applicable";

export const PANEL_LABELS: Record<PanelId, string> = {
    pipeline: "Stage pipeline",
    layers: "Layer internals",
    operators: "Operator activity",
    probabilities: "Token probabilities",
    alternatives: "Top alternatives",
    kv: "KV cache pool",
    "output-text": "Output text",
};

export const PANEL_ORDER: readonly PanelId[] = ["pipeline", "layers", "operators", "probabilities", "alternatives", "kv", "output-text"];

export interface PanelAvailability {
    panel: PanelId;
    label: string;
    status: Availability;
    reason: string;
}

export interface ProducerCapabilities {
    stream: string;
    producer: string;
    nodeId: string;
    role: string | null;
    synthetic: boolean;
    instanceId: string | null;
    /** Backends the producer's sessions or models use (ollama, llamacpp, mock, …). */
    backends: string[];
    /** Advertised capabilities per backend and where they came from. */
    backendCapabilities: Record<string, { capabilities: string[]; source: "backend.registered" | "health" }>;
    /** `request.started.sampler` values seen (`sonder` or `backend`). */
    samplers: string[];
    /** Telemetry level: the producer's declared level (discovery `sampling_level`, then health `telemetry.level`) when known, else the highest `sampling.level` seen on this stream. */
    level: string | null;
    textCapture: string | null;
    panels: PanelAvailability[];
}

/** Backend facts from a producer's health document (`/v1/sonder/health`), keyed by producer instance. */
export type { HealthBackend, HealthScheduler } from "../ingest/live/health";

export interface PipelineModel {
    /** mono_ns the model describes (the replay cursor); null when there are no events. */
    nowNs: number | null;
    stages: StageSummary[];
    /** True when layer telemetry exists, or a linked model's layer count gives structure planes, so the `layers` stage is shown. */
    hasLayers: boolean;
    /** The models the producers have loaded at the cursor, by stream and name. */
    models: ModelEntity[];
    /**
     * How each of `models` (same order) is named by a model file of 3D Memory (`inferenceLinks` in ../focus/focus):
     * by ID, by name alone, or not (null).
     */
    modelLinks: ("identity" | "name" | null)[];
    /** A name a model file of 3D Memory gives that several of `models` carry (no link), with how many; null when none. */
    modelLinkAmbiguous: { name: string; count: number } | null;
    /** True when the events in view include any of Sonder X-ray's: the recording has a 3D Memory view to link to. */
    memoryPresent: boolean;
    lanes: Lane[];
    nodes: string[];
    /** Active requests plus the most recent finished ones (see omittedFinished / omittedActive). */
    requests: RequestEntity[];
    /** Finished requests left out of `requests` to bound the scene (still counted in stages). */
    omittedFinished: number;
    /** Active requests left out of `requests` to bound the scene (present when > 0; still counted in stages). */
    omittedActive?: number;
    /** Layer planes currently left out of `layers` to bound the scene (present when > 0). Planes of an unloaded model are not counted. */
    omittedLayers?: number;
    /** True when `omittedLayers` is a lower bound: more distinct planes were left out than are remembered (derive.ts MAX_OMITTED_ID_TRACK). */
    omittedLayersAtLeast?: true;
    /** Operator entities left out of `operators` to bound the scene (present when > 0). */
    omittedOperators?: number;
    /** True when `omittedOperators` is a lower bound: more distinct operators were left out than are remembered (derive.ts MAX_OMITTED_ID_TRACK). */
    omittedOperatorsAtLeast?: true;
    /** Lanes left out of `lanes` to bound the scene (present when > 0). */
    omittedLanes?: number;
    chunks: ChunkEntity[];
    kvPools: KvPool[];
    layers: LayerEntity[];
    operators: OperatorEntity[];
    tokens: TokenCandidates[];
    /**
     * Token alternatives ridge of the default request: its last tokens that have a candidates event, oldest first
     * and newest last, at most TOKEN_RIDGE_ROWS. The default is, of the requests in flight at the cursor that have
     * candidates, the one that started first (ties by request id); when none is in flight, the owner of the
     * newest candidates event. Empty when there are no candidates events. Only the "Token alternatives" section
     * and view read it (`chooseTokenRidge` in ./tokenRidge); the pipeline view never does (`PipelineCore`).
     */
    tokenRidge: TokenRidgeRow[];
    /** Key of the default request's group in `tokenRidgeSources` and `tokenRidgeFacts`; null when `tokenRidge` is empty. */
    tokenRidgeKey: string | null;
    /**
     * Every kept ridge source by its key: the request entity id, or a stream-and-session key for requestless
     * events (the MAX_RIDGE_REQUESTS sources with the most recent candidates events).
     */
    tokenRidgeSources: ReadonlyMap<string, TokenRidgeSource>;
    /** Counts per ridge group, by the same keys. Never trimmed: a group dropped from `tokenRidgeSources` keeps its counts. */
    tokenRidgeFacts: ReadonlyMap<string, TokenRidgeFacts>;
    links: RequestLink[];
    capabilities: ProducerCapabilities[];
    synthetic: boolean;
    /** Window used for rates (ms). */
    windowMs: number;
}

/**
 * The model as the pipeline (default) view reads it: everything except the token alternatives ridge. The scene's
 * pipeline drawing, the legend and the canvas summary are typed on it, so the compiler refuses a read of ridge
 * state there. The ridge reaches the view only as finished rows and strings (./tokenRidge `ridgeWords`).
 */
export type PipelineCore = Omit<PipelineModel, "tokenRidge" | "tokenRidgeKey" | "tokenRidgeSources" | "tokenRidgeFacts">;
