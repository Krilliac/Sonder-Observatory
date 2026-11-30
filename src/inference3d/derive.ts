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
import type { ObservatoryEvent } from "../protocol/events";
import { outputTokenCount, producerInstance } from "../query/attributes";
import { streamKey } from "../replay/order";
import { scopedRequestKey, scopedSessionKey, streamNameAndNode, tupleKey } from "../query/identity";
import { captureAllowsText, emptyFacts, higherLevel, isRuntime, producerCapabilities, type StreamFacts } from "./capabilities";
import {
    STAGE_ORDER,
    STAGES,
    type Alternative,
    type ChunkEntity,
    type HealthBackend,
    type HealthScheduler,
    type KvPhysical,
    type KvPool,
    type Lane,
    type LayerEntity,
    type OperatorEntity,
    type PipelineModel,
    type ProbabilityBasis,
    type RequestEntity,
    type RequestLink,
    type StageId,
    type StageSummary,
    type TokenCandidates,
} from "./model";

export const RATE_WINDOW_MS = 5000;
/** Most recent output events kept as chunk particles / live output rows. */
export const MAX_CHUNKS = 160;
/** Most recent token-candidate events kept for the probability panels. */
export const MAX_TOKENS = 40;
/** Maximum alternative candidates kept per token after sorting by probability. */
export const MAX_ALTERNATIVES = 16;
/** Finished requests kept in the scene; active ones are always kept. */
export const MAX_FINISHED = 120;
const MAX_PROBABILITY = 1 + 1e-6;
const MAX_EVIDENCE = 60;
const EVIDENCE_HEAD = 5;
const MAX_STAGE_TRANSITIONS = 64;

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

const TERMINAL: Record<string, RequestEntity["state"]> = {
    "request.completed": "completed",
    "request.failed": "failed",
    "request.cancelled": "cancelled",
};

/**
 * Stage an event belongs to, for request placement and stage activity.
 * `move` is false for facts reported at request end (they count as stage
 * activity but do not move the request).
 */
export function stageOfEvent(e: ObservatoryEvent, runtime: boolean): { stage: StageId; move: boolean } | null {
    const t = e.event_type;
    if (t in TERMINAL) {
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

export function derivePipeline(events: readonly ObservatoryEvent[], options: DeriveOptions = {}): PipelineModel {
    const last = events[events.length - 1];
    const nowNs = options.nowNs ?? last?.mono_ns ?? null;
    const windowStart = nowNs === null ? 0 : nowNs - RATE_WINDOW_MS * 1e6;

    const facts = new Map<string, StreamFacts>();
    /** All request entities by canonical entity id (including distinct generations of a reused request_id). */
    const requests = new Map<string, RequestWork>();
    /** Latest entity id for each canonical (stream, request_id) base key. */
    const latestRequestByBase = new Map<string, { id: string; generation: number }>();
    const sessionModel = new Map<string, string>();
    const instanceModel = new Map<string, string>();
    /** Text capture policy per producer stream and session (a policy never crosses streams). */
    const streamPolicy = new Map<string, string>();
    const stageEvents = new Map<StageId, { count: number; recent: number; evidence: string[] }>();
    const kv = new Map<string, KvPool>();
    const layers = new Map<string, LayerEntity>();
    const operators = new Map<string, OperatorEntity>();
    const chunks: ChunkEntity[] = [];
    const tokens: TokenCandidates[] = [];
    let synthetic = false;
    /** Token candidates by request and generated-token index, so a token event and its candidates event meet. */
    const tokenByKey = new Map<string, TokenCandidates>();
    const tokenFor = (e: ObservatoryEvent, reqKey: string | null, requestEntityId: string | null): TokenCandidates => {
        const index = int(e.attributes.index);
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
            tokens.push(token);
            if (tokens.length > MAX_TOKENS * 2) {
                for (const old of tokens.splice(0, tokens.length - MAX_TOKENS)) {
                    for (const [k, v] of tokenByKey) {
                        if (v === old) {
                            tokenByKey.delete(k);
                        }
                    }
                }
            }
        }
        return token;
    };

    for (const s of STAGES) {
        stageEvents.set(s.id, { count: 0, recent: 0, evidence: [] });
    }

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

    for (const e of events) {
        if (nowNs !== null && e.mono_ns > nowNs) {
            break;
        }
        const t = e.event_type;
        const stream = streamKey(e);
        const f = factsFor(e, stream);
        synthetic ||= f.synthetic;
        f.level = higherLevel(f.level, e.sampling?.level);
        const runtime = isRuntime(f.role, f.producer);
        const recent = e.mono_ns > windowStart;

        const policy = str(e.attributes.text_capture);
        if (policy && (t === "session.created" || t === "session.started" || t === "engine.started")) {
            streamPolicy.set(scopedSessionKey(stream, e.session_id), policy);
            f.textCapture = f.textCapture && f.textCapture !== policy ? `${f.textCapture},${policy}` : policy;
        }
        if (t === "session.created") {
            const m = str(e.attributes.model);
            if (m) {
                sessionModel.set(scopedSessionKey(stream, e.session_id), m);
            }
            const b = str(e.attributes.backend);
            if (b) {
                f.usedBackends.add(b);
            }
        } else if (t.startsWith("model.load.") || t === "model.unload") {
            const m = str(e.attributes.model);
            if (m && e.model_instance_id) {
                instanceModel.set(tupleKey("model-instance", stream, e.model_instance_id), m);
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
            const isPhysicalKv = t === "kv.pool.configured" || t === "kv.usage" || t === "kv.shifted" || e.attributes.scope === "physical";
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
                // Sonder Inference physical KV: one event per context created (model load).
                const phys = physFor(pool, e);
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
            } else if (t === "kv.usage") {
                // Sonder Inference physical KV gauge (cells and bytes; occupancy 0..1).
                const phys = physFor(pool, e);
                phys.cellsUsed = int(e.attributes.cells_used) ?? phys.cellsUsed;
                phys.cellsTotal = int(e.attributes.cells_total) ?? phys.cellsTotal;
                phys.bytesUsed = int(e.attributes.bytes_used) ?? phys.bytesUsed;
                phys.bytesTotal = int(e.attributes.bytes_total) ?? phys.bytesTotal;
                phys.occupancy = num(e.attributes.occupancy) ?? phys.occupancy;
            } else if (t === "kv.evicted") {
                if (e.attributes.scope === "physical") {
                    // Physical: seq_id, tokens, bytes, reason (idle_lru, slot_reset, prefix_trim).
                    const phys = physFor(pool, e);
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
                const phys = physFor(pool, e);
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

        // ----- layers and operators (reserved event families, proposed shapes)
        if (t.startsWith("backend.layer.")) {
            f.layerEvents += 1;
            // SI emits `layer_index` (backend.layer.timing); `layer` is the legacy/proposed name.
            const index = int(e.attributes.layer_index) ?? int(e.attributes.layer);
            if (index !== null && index >= 0) {
                const id = tupleKey("layer", stream, String(index));
                let l = layers.get(id);
                if (!l) {
                    l = {
                        id,
                        stream,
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
                l.events += 1;
                l.layerCount = int(e.attributes.layer_count) ?? l.layerCount;
                const d = num(e.attributes.duration_ms);
                if (d !== null) {
                    l.lastDurationMs = d;
                    l.totalDurationMs += d;
                }
                l.activationRms = num(e.attributes.activation_rms) ?? l.activationRms;
                l.attentionEntropy = num(e.attributes.attention_entropy) ?? l.attentionEntropy;
                if (recent) {
                    l.ratePerSec += 1;
                }
                pushEvidence(l.evidence, e.event_id);
            }
        } else if (t.startsWith("backend.operator.")) {
            f.operatorEvents += 1;
            // SI emits `op_type` (backend.operator.activity); `operator` is the legacy/proposed name.
            const name = str(e.attributes.op_type) ?? str(e.attributes.operator);
            if (name) {
                const layer = int(e.attributes.layer);
                const id = tupleKey("operator", stream, name, String(layer ?? "-"));
                let o = operators.get(id);
                if (!o) {
                    o = { id, stream, operator: name, layer, events: 0, totalDurationMs: null, ratePerSec: 0, evidence: [] };
                    operators.set(id, o);
                }
                o.events += 1;
                const d = num(e.attributes.duration_ms);
                if (d !== null) {
                    o.totalDurationMs = (o.totalDurationMs ?? 0) + d;
                }
                if (recent) {
                    o.ratePerSec += 1;
                }
                pushEvidence(o.evidence, e.event_id);
            }
        }

        // ----- physical KV of an unloaded model (model.unload carries `model`, not `model_id`)
        if (t === "model.unload") {
            const unloaded = str(e.attributes.model);
            const pool = kv.get(stream);
            if (pool && unloaded !== null) {
                pool.physical = pool.physical.filter((p) => p.model !== unloaded);
            }
        }

        // ----- stage activity
        const staged = stageOfEvent(e, runtime);
        if (staged) {
            const s = stageEvents.get(staged.stage)!;
            s.count += 1;
            if (recent) {
                s.recent += 1;
            }
            pushEvidence(s.evidence, e.event_id);
        }

        // ----- requests
        const rid = e.request_id ?? null;
        const relevant = rid !== null && (staged !== null || t.startsWith("request.") || t.startsWith("kv.") || t.startsWith("scheduler."));
        let requestKey: string | null = null;
        if (relevant) {
            const baseKey = scopedRequestKey(stream, rid);
            const latest = latestRequestByBase.get(baseKey);
            let activeKey = latest ? latest.id : baseKey;
            let w = requests.get(activeKey);
            const startsFresh =
                (t === "request.started" || t === "request.queued" || t === "scheduler.enqueued") &&
                w !== undefined &&
                w.entity.state !== "active";
            if (startsFresh) {
                const nextGen = (latest?.generation ?? 0) + 1;
                activeKey = tupleKey("request-gen", stream, rid, String(nextGen));
                latestRequestByBase.set(baseKey, { id: activeKey, generation: nextGen });
                w = undefined;
            }
            requestKey = activeKey;
            // A request is born by a stage-moving event; facts and KV events alone do not create one.
            if (!w && staged?.move) {
                f.requests += 1;
                const initialState = t in TERMINAL ? TERMINAL[t]! : "active";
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
                if (!latest) {
                    latestRequestByBase.set(baseKey, { id: activeKey, generation: 0 });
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
            if (t in TERMINAL && r.state === "active") {
                r.state = TERMINAL[t]!;
                r.endNs = e.mono_ns;
                w.outcomeModel = str(e.attributes.model) ?? w.outcomeModel;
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
            const reqKey = rid ? (latestRequestByBase.get(scopedRequestKey(stream, rid!))?.id ?? scopedRequestKey(stream, rid!)) : null;
            const req = reqKey ? requests.get(reqKey) : undefined;
            if (req) {
                req.entity.outputEvents += 1;
            }
            const rawText = typeof e.attributes.text === "string" ? e.attributes.text : null;
            const policy = streamPolicy.get(scopedSessionKey(stream, e.session_id)) ?? f.textCapture;
            const allowed = rawText !== null && captureAllowsText(policy);
            if (allowed) {
                f.textEvents += 1;
            }
            const probability = prob(e.attributes.probability);
            chunks.push({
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
                text: allowed ? rawText : null,
                textWithheld: rawText !== null && !allowed,
                ns: e.mono_ns,
            });
            if (chunks.length > MAX_CHUNKS * 2) {
                chunks.splice(0, chunks.length - MAX_CHUNKS);
            }
            if (probability !== null) {
                f.probabilityEvents += 1;
                if (req) {
                    req.probabilityEvents += 1;
                }
                const token = tokenFor(e, reqKey, req?.entity.id ?? null);
                token.eventId = e.event_id;
                token.id = `tok:${e.event_id}`;
                const tokenId = int(e.attributes.token_id);
                if (tokenId !== null) {
                    token.tokenId = tokenId;
                }
                token.probability = probability;
                const basis = readProbabilityBasis(e.attributes.probability_basis);
                if (basis !== null) {
                    token.probabilityBasis = basis;
                }
                token.text = allowed ? rawText : null;
                token.ns = e.mono_ns;
            }
        } else if (t === "inference.sampling.candidates") {
            const policy = streamPolicy.get(scopedSessionKey(stream, e.session_id)) ?? f.textCapture;
            const alternatives = readAlternatives(e.attributes.candidates, captureAllowsText(policy));
            if (alternatives !== null) {
                f.alternativeEvents += 1;
                const reqKey = rid ? (latestRequestByBase.get(scopedRequestKey(stream, rid!))?.id ?? scopedRequestKey(stream, rid!)) : null;
                const req = reqKey ? requests.get(reqKey) : undefined;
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
            }
        }
    }

    // ----- lanes (node x model), resolved after the pass so late route/model facts apply
    const laneMap = new Map<string, Lane>();
    for (const w of requests.values()) {
        const { model, source } = modelFor(w, w.entity.stream, sessionModel, instanceModel);
        const node = w.entity.nodeId;
        const key = `${node}\u0000${model}`;
        let lane = laneMap.get(key);
        if (!lane) {
            lane = { key, nodeId: node, model, modelSource: source, producers: [], roles: [], deviceIds: [], index: 0, nodeIndex: 0, requests: 0 };
            laneMap.set(key, lane);
        }
        if (lane.modelSource === "unknown" || lane.modelSource === "model_instance_id") {
            lane.modelSource = source;
        }
        lane.requests += 1;
        if (!lane.producers.includes(w.entity.producer)) {
            lane.producers.push(w.entity.producer);
        }
        const role = w.entity.role ?? "unstated";
        if (!lane.roles.includes(role)) {
            lane.roles.push(role);
        }
        if (w.deviceId && !lane.deviceIds.includes(w.deviceId)) {
            lane.deviceIds.push(w.deviceId);
        }
        w.entity.laneKey = key;
        w.entity.model = model;
    }
    const lanes = [...laneMap.values()].sort((a, b) => a.nodeId.localeCompare(b.nodeId) || a.model.localeCompare(b.model));
    const nodes = [...new Set(lanes.map((l) => l.nodeId))];
    lanes.forEach((l, i) => {
        l.index = i;
        l.nodeIndex = nodes.indexOf(l.nodeId);
    });

    const allRequests = [...requests.values()].map((w) => w.entity).sort((a, b) => a.startNs - b.startNs || a.id.localeCompare(b.id));
    const finished = allRequests.filter((r) => r.state !== "active").sort((a, b) => (b.endNs ?? b.lastNs) - (a.endNs ?? a.lastNs));
    const keepFinished = new Set(finished.slice(0, options.maxFinished ?? MAX_FINISHED));
    const requestList = allRequests.filter((r) => r.state === "active" || keepFinished.has(r));
    for (const c of chunks) {
        if (c.requestEntityId) {
            c.laneKey = requests.get(c.requestEntityId)?.entity.laneKey ?? null;
        }
    }

    // ----- Runtime turn -> Inference request (parent_request_id = Runtime request_id)
    const runtimeByRequestId = new Map<string, RequestEntity[]>();
    for (const r of requestList) {
        if (isRuntime(r.role, r.producer)) {
            const candidates = runtimeByRequestId.get(r.requestId) ?? [];
            candidates.push(r);
            runtimeByRequestId.set(r.requestId, candidates);
        }
    }
    const links: RequestLink[] = [];
    for (const r of requestList) {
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

    // ----- stage summaries
    const inStage = new Map<StageId, number>();
    let cancelledTotal = 0;
    for (const r of allRequests) {
        inStage.set(r.stage, (inStage.get(r.stage) ?? 0) + 1);
        if (r.state === "cancelled") {
            cancelledTotal += 1;
        }
    }
    const hasLayers = layers.size > 0;
    const stages: StageSummary[] = STAGES.filter((s) => s.id !== "layers" || hasLayers).map((s) => {
        const ev = stageEvents.get(s.id)!;
        return {
            id: s.id,
            label: s.label,
            requests: inStage.get(s.id) ?? 0,
            ...(s.id === "output" && cancelledTotal > 0 ? { cancelledRequests: cancelledTotal } : {}),
            events: ev.count,
            ratePerSec: ev.recent / (RATE_WINDOW_MS / 1000),
            evidence: ev.evidence,
        };
    });
    for (const l of layers.values()) {
        l.ratePerSec /= RATE_WINDOW_MS / 1000;
    }
    for (const o of operators.values()) {
        o.ratePerSec /= RATE_WINDOW_MS / 1000;
    }

    for (const w of requests.values()) {
        if (w.entity.state === "completed") {
            const f = facts.get(w.entity.stream);
            if (f) {
                f.completedRequests += 1;
                if (w.probabilityEvents > 0 && w.alternativeEvents === 0) {
                    f.completedProbsWithoutAlts += 1;
                }
            }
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

    const capabilities = [...facts.values()]
        .sort((a, b) => a.nodeId.localeCompare(b.nodeId) || a.producer.localeCompare(b.producer) || a.stream.localeCompare(b.stream))
        .map((f) => {
            f.declaredLevel = (f.instanceId ? options.declaredLevels?.get(f.instanceId) : undefined) ?? null;
            return producerCapabilities(f, f.instanceId ? options.health?.get(f.instanceId) : undefined);
        });

    return {
        nowNs,
        stages,
        hasLayers,
        lanes,
        nodes,
        requests: requestList,
        omittedFinished: allRequests.length - requestList.length,
        chunks: chunks.slice(-MAX_CHUNKS),
        kvPools: [...kv.values()].sort((a, b) => a.nodeId.localeCompare(b.nodeId) || a.stream.localeCompare(b.stream)),
        layers: [...layers.values()].sort((a, b) => a.stream.localeCompare(b.stream) || a.layer - b.layer),
        operators: [...operators.values()].sort(
            (a, b) => a.stream.localeCompare(b.stream) || (a.layer ?? -1) - (b.layer ?? -1) || a.operator.localeCompare(b.operator),
        ),
        tokens: tokens.slice(-MAX_TOKENS),
        links,
        capabilities,
        synthetic,
        windowMs: RATE_WINDOW_MS,
    };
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

/**
 * Physical KV entry for the event's model_id. SI gives each load a new model_id, so per `model`
 * name only the highest numeric id is kept: a lower id arriving later is a stale straggler and
 * gets a detached entry that is not stored.
 */
function physFor(pool: KvPool, e: ObservatoryEvent): KvPhysical {
    const raw = e.attributes.model_id;
    const modelId = typeof raw === "number" || typeof raw === "string" ? String(raw) : "-";
    const name = str(e.attributes.model);
    let phys = pool.physical.find((p) => p.modelId === modelId);
    const created = !phys;
    if (!phys) {
        phys = {
            modelId, model: null, nCtx: null, typeK: null, typeV: null, bytesPerToken: null, device: null,
            cellsUsed: null, cellsTotal: null, bytesUsed: null, bytesTotal: null, occupancy: null,
            evictions: 0, evictedTokens: 0, evictedBytes: 0, lastEvictReason: null,
            shifts: 0, shiftedTokens: 0, shiftedBytes: 0,
        };
    }
    phys.model = name ?? phys.model;
    const id = numericId(modelId);
    if (phys.model !== null && id !== null) {
        if (pool.physical.some((p) => p !== phys && p.model === phys!.model && (numericId(p.modelId) ?? -Infinity) > id)) {
            return created ? phys : (pool.physical.splice(pool.physical.indexOf(phys), 1), phys);
        }
        pool.physical = pool.physical.filter((p) => p === phys || p.model !== phys!.model || (numericId(p.modelId) ?? Infinity) >= id);
    }
    if (created) {
        pool.physical.push(phys);
        pool.physical.sort(physicalOrder);
    }
    return phys;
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
