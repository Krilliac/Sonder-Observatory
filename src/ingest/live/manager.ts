/**
 * Multi-producer live connections (contract section 8.1, see
 * docs/integration/live-ingest.md).
 *
 * Observatory connects to each producer directly (Sonder Runtime,
 * Sonder-Inference, fixtures) and merges their events into one SessionStore,
 * where replay order (mono_ns, then sequence) and run_id / parent_request_id
 * correlation join them. Each producer gets its own LiveIngestClient.
 *
 * URL resolution per producer:
 * - http(s) URL with an empty path or "/": base URL -> fetch
 *   /.well-known/sonder-telemetry, then open sse, ndjson or websocket (in
 *   that order) unless a transport is forced;
 * - URL ending in /.well-known/sonder-telemetry: discovery URL, same flow;
 * - anything else: a stream URL, opened directly (the pre-discovery behaviour).
 *
 * Tokens: an optional bearer token per producer becomes
 * `Authorization: Bearer` on its HTTP requests only. It is kept in memory in
 * that producer's client, never put in a URL, never logged, never persisted,
 * and never exposed through list() (only `hasToken`). A token with a
 * ws(s) stream is refused.
 */
import type { ProducerDiscovery } from "../../protocol/discovery";
import type { ObservatoryEvent, ProducerRole } from "../../protocol/events";
import { producerInstance } from "../../query/attributes";
import type { SessionStore } from "../../replay/session";
import type { WebSocketFactory } from "../../transport/live";
import { Backoff, type BackoffOptions } from "./backoff";
import { LiveIngestClient, type LiveIngestStatus } from "./client";
import { DEFAULT_DISCOVERY_TIMEOUT_MS, classifyProducerUrl, corsHint, fetchDiscovery, selectStream } from "./discovery";
import { isLoopbackHost, resolveEndpoint, type TransportPreference } from "./endpoint";
import {
    fetchProducerHealth,
    fetchProducerModels,
    fetchProducerNode,
    healthUrl,
    mergeModelsCatalog,
    modelsUrl,
    nodeUrl,
    type HealthBackend,
    type HealthGpuDevice,
    type HealthGpuPool,
    type HealthModelSummary,
    type HealthMoeRoutingTelemetry,
    type HealthResidency,
    HEALTH_TIMEOUT_MS,
    type HealthScheduler,
    type PredictionRepromptStatus,
    type ProducerHealth,
    type ProducerNode,
    type RuntimeAccelerationStatus,
} from "./health";
import { NO_CREDENTIALS, NO_REDIRECTS, describeHttpFailure, isRedirect, type FetchLike, type SseCursorDiagnostic } from "./transports";
import { createCoalescedLiveSink, type CoalescedLiveSinkHandle } from "./session";
import { DIRTY_ALL, decodeDirtyPaintMask, type AdaptiveLiveFrameCoalescerOptions } from "./frameCoalescer";

export type { FetchLike } from "./transports";

export interface ProducerEndpointInput {
    url: string;
    /** Bearer token for this producer only (HTTP transports). */
    token?: string;
    transport?: TransportPreference;
    label?: string;
    /** When true (e.g. `?connect=` auto-connect), discovered streams must stay on the discovery origin. */
    sameOriginOnly?: boolean;
}

export interface ProducerIdentity {
    name: string;
    version: string;
    node_id: string;
    instance_id: string | null;
    role: string | null;
    synthetic: boolean;
}

export interface ProducerConnection {
    id: string;
    /** The URL as entered (base, discovery or stream URL). */
    url: string;
    label: string | null;
    hasToken: boolean;
    /** The stream actually opened, once known. */
    streamUrl: string | null;
    discovery: ProducerDiscovery | null;
    /** Discovery initially; then the latest wire-observed event's identity. */
    identity: ProducerIdentity | null;
    /**
     * Backends and capabilities from the discovery `links.health` document
     * (same origin only); null until fetched, or when there is none.
     */
    health: ProducerHealth | null;
    /**
     * Whether `health` is a current snapshot: set when a poll succeeds, cleared by a timer 3 polls later
     * (or when the connection dies). Owned by timers, not wall-clock arithmetic.
     */
    healthFresh?: boolean;
    /**
     * Node GPU inventory and hybrid VRAM pool summary from discovery `links.node`
     * (`/v1/sonder/node`, same-origin + loopback/private-host only); absent when
     * not advertised or not yet fetched.
     */
    node?: ProducerNode | null;
    /** Bounded internal SSE reconnect cursor diagnosis from the owned client (never exposes raw cursor IDs). */
    lastCursorDiagnostic?: SseCursorDiagnostic | null;
    status: LiveIngestStatus;
}

export interface ProbeResult {
    ok: boolean;
    discovery: ProducerDiscovery | null;
    streamUrl: string | null;
    error: string | null;
    corsSuspected: boolean;
    /** Optional `/v1/sonder/node` snapshot when advertised by `links.node` and policy-allowed. */
    node?: ProducerNode | null;
}

export interface ProbeOptions {
    token?: string;
    fetch?: FetchLike;
    timeoutMs?: number;
}

export interface LiveConnectionManagerOptions {
    /** Called after each batch lands in the store (e.g. to re-render). */
    onAppend?: (store: SessionStore) => void;
    fetch?: FetchLike;
    webSocketFactory?: WebSocketFactory;
    discoveryTimeoutMs?: number;
    /** Backoff schedule for retrying transient initial discovery failures. Defaults to Backoff defaults. */
    discoveryBackoff?: BackoffOptions;
    /** Passed to each LiveIngestClient (idle watchdog; 0 disables). Mainly for tests. */
    idleTimeoutMs?: number;
    /** Route multi-producer arrivals through one shared `AdaptiveLiveFrameCoalescer` per live session. */
    coalesceFrames?: boolean;
    /** Optional animation-frame scheduler overrides when `coalesceFrames` is enabled. */
    requestFrame?: AdaptiveLiveFrameCoalescerOptions["requestFrame"];
    cancelFrame?: AdaptiveLiveFrameCoalescerOptions["cancelFrame"];
    onCritical?: AdaptiveLiveFrameCoalescerOptions["onCritical"];
    maxBatch?: number;
    maxPendingBytes?: number;
}

/** Well-known local producers (contract section 6 default ports). */
export const LOCAL_PRESETS: readonly { label: string; url: string; role: ProducerRole }[] = [
    { label: "Sonder Runtime (local)", url: "http://127.0.0.1:11435", role: "runtime" },
    { label: "Sonder-Inference (local)", url: "http://127.0.0.1:11437", role: "inference" },
    { label: "Sonder X-ray (local)", url: "http://127.0.0.1:11439", role: "system" },
    { label: "Fake live producer (synthetic)", url: "http://127.0.0.1:8766/sse", role: "fixture" },
];

const TOKEN_REFUSED_WS = "a bearer token cannot be sent over WebSocket; use the producer's SSE or NDJSON stream";

/** A usable bearer token: printable ASCII without spaces, at most 4 KiB. */
function tokenProblem(token: string): string | null {
    if (token.length > 4096) {
        return "the token is longer than 4 KiB";
    }
    if (!/^[\x21-\x7e]+$/.test(token)) {
        return "the token must be printable ASCII without spaces";
    }
    return null;
}

/** Canonicalizes an endpoint URL for duplicate-endpoint matching (lowercased scheme/host, normalized root path). */
export function normalizeEndpointUrl(url: string): string {
    const trimmed = url.trim();
    try {
        return new URL(trimmed).toString();
    } catch {
        return trimmed;
    }
}

function normalizedToken(token: string | undefined): string | undefined {
    if (token === undefined) {
        return undefined;
    }
    const trimmed = token.trim();
    return trimmed === "" ? undefined : trimmed;
}

function loopbackOf(url: string): boolean {
    try {
        return isLoopbackHost(new URL(url).hostname);
    } catch {
        return false;
    }
}

function initialStatus(url: string): LiveIngestStatus {
    return {
        state: "connecting",
        url,
        transport: null,
        loopback: loopbackOf(url),
        warning: null,
        attempts: 0,
        reconnects: 0,
        retryInMs: null,
        lastEventId: null,
        resumeRequested: false,
        received: 0,
        appended: 0,
        dropped: 0,
        rejected: 0,
        buffered: 0,
        bufferCapacity: 0,
        batches: 0,
        lastError: null,
    };
}

function identityFromDiscovery(discovery: ProducerDiscovery): ProducerIdentity {
    const p = discovery.producer;
    return {
        name: p.name,
        version: p.version,
        node_id: p.node_id,
        instance_id: p.instance_id,
        role: p.role,
        synthetic: p.synthetic,
    };
}

function identityFromEvent(event: ObservatoryEvent): ProducerIdentity {
    const p = event.producer;
    return {
        name: p.name,
        version: p.version,
        node_id: p.node_id,
        instance_id: producerInstance(event),
        role: typeof p.role === "string" ? p.role : null,
        synthetic: p.synthetic === true,
    };
}

/**
 * A restart is proven only when both sides state an instance id and the identity differs.
 * A null instance id means "not stated" and never counts as a change.
 */
function instanceDiffers(a: ProducerIdentity | null, b: ProducerIdentity): boolean {
    return a !== null && a.instance_id !== null && b.instance_id !== null
        && (a.instance_id !== b.instance_id || a.name !== b.name || a.node_id !== b.node_id);
}

/** URLs of connections that count as connected: neither failed nor closed. */
export function connectedProducerUrls(connections: readonly ProducerConnection[]): string[] {
    return connections
        .filter((c) => c.status.state !== "failed" && c.status.state !== "closed")
        .map((c) => c.url);
}

/** Minimum spacing between identity-triggered re-polls of one connection. */
const IDENTITY_REPOLL_MIN_MS = 3000;

/** Longest Retry-After the initial discovery retry will honour. */
const MAX_RETRY_AFTER_MS = 60_000;

/** Only a resolved instance with matching producer and node proves continuity. */
function sameInstance(a: ProducerIdentity | null, b: ProducerIdentity): boolean {
    return a !== null && b.instance_id !== null && a.instance_id === b.instance_id
        && a.name === b.name && a.node_id === b.node_id;
}

/**
 * Asks an http(s) stream URL for its response headers and hangs up: enough to
 * tell a reachable stream from a 401/403/404, a redirect or a network (CORS)
 * failure without consuming events.
 */
async function probeHttpStream(
    url: string,
    kind: "sse" | "ndjson",
    token: string | undefined,
    opts: ProbeOptions,
): Promise<{ error: string | null; corsSuspected: boolean }> {
    const fetchImpl: FetchLike = opts.fetch ?? ((input, init) => globalThis.fetch(input, init));
    const timeoutMs = opts.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const headers: Record<string, string> = {
        Accept: kind === "ndjson" ? "application/x-ndjson" : "text/event-stream",
        "Cache-Control": "no-store",
    };
    if (token !== undefined) {
        headers.Authorization = `Bearer ${token}`;
    }
    try {
        const response = await fetchImpl(url, {
            headers,
            signal: controller.signal,
            cache: "no-store",
            credentials: NO_CREDENTIALS,
            redirect: NO_REDIRECTS,
        });
        if (isRedirect(response)) {
            return { error: describeHttpFailure(response.type === "opaqueredirect" ? 0 : response.status), corsSuspected: false };
        }
        if (!response.ok) {
            return { error: describeHttpFailure(response.status), corsSuspected: false };
        }
        return { error: null, corsSuspected: false };
    } catch (error) {
        if ((error as { name?: string })?.name === "AbortError") {
            return { error: `no answer from ${url} within ${timeoutMs} ms`, corsSuspected: false };
        }
        return {
            error: `could not reach ${url} (${(error as Error)?.message ?? String(error)}); ${corsHint()}`,
            corsSuspected: true,
        };
    } finally {
        clearTimeout(timer);
        // Hang up once the headers are in: the probe never reads events.
        controller.abort();
    }
}

/**
 * Checks a producer URL without ingesting events: validates the URL policy,
 * fetches and validates the discovery document for base and discovery URLs
 * and reports the stream that would be opened. An http(s) stream URL is
 * requested and dropped as soon as its response headers arrive; a ws(s)
 * stream URL is only checked against the policy (it is not contacted).
 * Never throws.
 */
export async function probeProducer(url: string, opts: ProbeOptions = {}): Promise<ProbeResult> {
    const token = normalizedToken(opts.token);
    const fail = (error: string, corsSuspected = false, discovery: ProducerDiscovery | null = null): ProbeResult => ({
        ok: false,
        discovery,
        streamUrl: null,
        error,
        corsSuspected,
    });
    const problem = token !== undefined ? tokenProblem(token) : null;
    if (problem !== null) {
        return fail(problem);
    }
    const classified = classifyProducerUrl(url);
    if (!classified.ok || classified.kind === null) {
        return fail(classified.message ?? "invalid URL");
    }
    if (classified.kind === "stream") {
        const endpoint = resolveEndpoint(url);
        if (!endpoint.ok) {
            return fail(endpoint.message ?? "invalid stream URL");
        }
        if (endpoint.kind === "websocket" && token !== undefined) {
            return fail(TOKEN_REFUSED_WS);
        }
        if (endpoint.kind === "sse" || endpoint.kind === "ndjson") {
            const probed = await probeHttpStream(url, endpoint.kind, token, opts);
            if (probed.error !== null) {
                return fail(probed.error, probed.corsSuspected);
            }
        }
        return { ok: true, discovery: null, streamUrl: url, error: null, corsSuspected: false };
    }
    const fetched = await fetchDiscovery(classified.discoveryUrl!, { token, fetch: opts.fetch, timeoutMs: opts.timeoutMs });
    if (!fetched.ok || !fetched.discovery) {
        return fail(fetched.error ?? "discovery failed", fetched.corsSuspected);
    }
    const selected = selectStream(fetched.discovery, classified.discoveryUrl!, { hasToken: token !== undefined });
    if (!selected.ok) {
        return fail(selected.message ?? "no usable stream", false, fetched.discovery);
    }
    const resolvedNode = nodeUrl(classified.discoveryUrl!, fetched.discovery.links?.node);
    const node =
        resolvedNode !== null
            ? await fetchProducerNode(resolvedNode, { token, fetch: opts.fetch, timeoutMs: opts.timeoutMs })
            : null;
    return {
        ok: true,
        discovery: fetched.discovery,
        streamUrl: selected.url,
        error: null,
        corsSuspected: false,
        ...(node !== null ? { node } : {}),
    };
}

interface ChildMemo<T> {
    src: T;
    frozen: T;
}

interface Entry {
    connection: ProducerConnection;
    normalizedUrl: string;
    transport: TransportPreference;
    /** In-flight initial connect promise, awaited by duplicate add() calls so they observe the settled state. */
    connectPromise?: Promise<void>;
    client: LiveIngestClient | null;
    unsubscribe: (() => void) | null;
    removed: boolean;
    /** Originating `SessionStore.generation` bound when this producer's live stream opened. */
    storeGeneration?: number;
    /** Normalized bearer token this connection was created with. */
    token: string | undefined;
    /** Rate limit state for identity-triggered re-polls. */
    identityRepoll?: { lastAt: number; timer: ReturnType<typeof setTimeout> | null };
    /** Last frozen snapshot and the shallow field copy it was cloned from; reused while no field was replaced. */
    snapshotCache?: { source: ProducerConnection; frozen: ProducerConnection };
    /** Frozen copies of the large documents, keyed by the identity of the source object they were cloned from. */
    childCache?: {
        health?: ChildMemo<ProducerHealth>;
        node?: ChildMemo<ProducerNode>;
        discovery?: ChildMemo<NonNullable<ProducerConnection["discovery"]>>;
    };
    /** Pending retry state while initial discovery backs off after a transient failure. */
    discoveryRetry?: {
        timer: ReturnType<typeof setTimeout> | null;
        abort: AbortController | null;
        backoff: Backoff;
    };
    /** Discovery link + last matched document, used to refresh discovery on producer restart. */
    discoverySource?: {
        url: string;
        token: string | undefined;
        lastDoc: ProducerDiscovery;
        inFlight: boolean;
        repollPending: boolean;
    };
    /** Health re-poll state (live connections with a `links.health`); null until the first fetch is scheduled. */
    healthPoll?: {
        url: string;
        modelsUrl?: string;
        token: string | undefined;
        failures: number;
        inFlight: boolean;
        repollPending?: boolean;
        timer: ReturnType<typeof setTimeout> | null;
        /** One-shot notify when the last snapshot goes stale, so an idle view re-renders without it. */
        expiryTimer: ReturnType<typeof setTimeout> | null;
        /** True once a first document arrived (then only schedulers that reported one keep being polled). */
        decided: boolean;
        /** Date.now() of the last reconnect-triggered re-decide. */
        lastRedecideAt: number | null;
        /** Fingerprint of the last document, ignoring `receivedAtMs`. */
        lastKey: string;
    };
    /** Node refresh state (live connections with `links.node`); re-fetched on reconnect and periodic health polls. */
    nodeRefresh?: {
        url: string;
        token: string | undefined;
        inFlight: boolean;
        repollPending?: boolean;
        pollsSinceRefresh: number;
    };
}

/** Health re-poll period; errors back off exponentially up to HEALTH_POLL_MAX_MS. */
export const HEALTH_POLL_MS = 5000;
/** Re-fetch `/v1/sonder/node` after this many successful health polls (~30 s at default HEALTH_POLL_MS). */
export const NODE_REFRESH_POLL_STRIDE = 6;
const HEALTH_POLL_MAX_MS = 60_000;
/**
 * A health snapshot is flagged stale this long after the last successful poll. It must outlast one failed
 * poll plus its retry, so a single blip never flickers the panel: the next poll (HEALTH_POLL_MS), the
 * failed fetch (up to the timeout), the first back-off (2 x HEALTH_POLL_MS), the retry fetch (up to the
 * timeout again) and a 1 s margin. Repeated failures still expire it.
 */
export function healthSnapshotMaxAgeMs(timeoutMs: number = HEALTH_TIMEOUT_MS): number {
    // Clamp the timeout so a huge, negative or NaN option can neither keep a stale snapshot
    // on screen for minutes nor overflow setTimeout into an immediate expiry (32 s at most).
    const t = Number.isFinite(timeoutMs) ? Math.min(Math.max(timeoutMs, 0), 2 * HEALTH_TIMEOUT_MS) : HEALTH_TIMEOUT_MS;
    return HEALTH_POLL_MS + 2 * HEALTH_POLL_MS + 2 * t + 1000;
}
export const HEALTH_SNAPSHOT_MAX_AGE_MS = healthSnapshotMaxAgeMs();
/** A reconnect re-decides whether to poll an older server at most this often. */
const REDECIDE_COOLDOWN_MS = HEALTH_POLL_MAX_MS;

/** The connection's scheduler snapshot only while its freshness flag is set; undefined otherwise. */
export function freshScheduler(c: Pick<ProducerConnection, "health" | "healthFresh">): HealthScheduler | undefined {
    return c.healthFresh === true ? c.health?.scheduler : undefined;
}

function healthKey(h: ProducerHealth): string {
    return JSON.stringify({ ...h, receivedAtMs: undefined }, (_k, v: unknown) => (v instanceof Map ? [...v] : v));
}

function cloneGpu(g: HealthGpuDevice): HealthGpuDevice {
    return { ...g };
}

function cloneGpuPool(p: HealthGpuPool): HealthGpuPool {
    return { ...p, recommendedDevices: [...p.recommendedDevices] };
}

function cloneMoeRoutingTelemetry(m: HealthMoeRoutingTelemetry): HealthMoeRoutingTelemetry {
    return {
        ...m,
        layers: m.layers.map((l) => ({
            ...l,
            topExperts: l.topExperts.map((e) => ({ ...e })),
        })),
    };
}

function cloneModelSummary(m: HealthModelSummary): HealthModelSummary {
    return {
        id: m.id,
        backend: m.backend,
        ...(m.footprint != null
            ? { footprint: { ram: m.footprint.ram, vram: m.footprint.vram } }
            : m.footprint !== undefined
              ? { footprint: m.footprint }
              : {}),
        ...(m.resident !== undefined ? { resident: m.resident } : {}),
        ...(m.contextLength !== undefined ? { contextLength: m.contextLength } : {}),
        ...(m.configuredCtx !== undefined ? { configuredCtx: m.configuredCtx } : {}),
        ...(m.fittedCtx !== undefined ? { fittedCtx: m.fittedCtx } : {}),
        ...(m.promptInjectedToolsReady !== undefined ? { promptInjectedToolsReady: m.promptInjectedToolsReady } : {}),
        ...(m.toolCallingPosture != null
            ? {
                  toolCallingPosture: {
                      mode: m.toolCallingPosture.mode,
                      structuredGrammar: m.toolCallingPosture.structuredGrammar,
                  },
              }
            : {}),
    };
}

function cloneWarmup(w: NonNullable<ProducerHealth["warmup"]>): NonNullable<ProducerHealth["warmup"]> {
    return { ...w, targets: [...w.targets] };
}

function cloneResidency(r: HealthResidency): HealthResidency {
    return {
        dynamicKvCapacity: r.dynamicKvCapacity ? { ...r.dynamicKvCapacity } : null,
    };
}

function cloneAccelerationStatus(a: RuntimeAccelerationStatus): RuntimeAccelerationStatus {
    const si = a.sonderInference;
    return {
        ...a,
        prewarm: { ...a.prewarm },
        scheduler: {
            ...a.scheduler,
            w2Crossover2048Pq2: { ...a.scheduler.w2Crossover2048Pq2 },
            w2Crossover2048Q4: { ...a.scheduler.w2Crossover2048Q4 },
        },
        prepacker: { ...a.prepacker },
        sonderInference: {
            ...si,
            w2Repack: si.w2Repack ? { ...si.w2Repack } : null,
            cplm: si.cplm
                ? {
                      ...si.cplm,
                      lazyTree2: si.cplm.lazyTree2 ? { ...si.cplm.lazyTree2 } : null,
                  }
                : null,
            speculativeDistribution: si.speculativeDistribution ? { ...si.speculativeDistribution } : null,
            kvHintInspect: si.kvHintInspect ? { ...si.kvHintInspect } : null,
            w2TierPlan: si.w2TierPlan ? { ...si.w2TierPlan } : null,
        },
        poolCapabilities: [...a.poolCapabilities],
    };
}

function clonePredictionRepromptStatus(p: PredictionRepromptStatus): PredictionRepromptStatus {
    return {
        ...p,
        prediction: { ...p.prediction },
        kvPrefixHook: { ...p.kvPrefixHook },
        repromptHooks: { ...p.repromptHooks },
        w2Bundle: p.w2Bundle ? { ...p.w2Bundle } : null,
        kvHintInspect: p.kvHintInspect ? { ...p.kvHintInspect } : null,
        w2TierPlan: p.w2TierPlan ? { ...p.w2TierPlan } : null,
    };
}

export function cloneBackend(b: HealthBackend): HealthBackend {
    if (!b.runtime) {
        return { ...b, capabilities: [...b.capabilities] };
    }
    const diag = b.runtime.diagnostics;
    const ctx = b.runtime.context;
    return {
        ...b,
        capabilities: [...b.capabilities],
        runtime: {
            ...(diag
                ? {
                      diagnostics: {
                          ...(diag.cplm ? { cplm: { ...diag.cplm } } : {}),
                          ...(diag.batchPlanner ? { batchPlanner: { ...diag.batchPlanner } } : {}),
                          ...(diag.fusedQ4CpuMoeSwiglu ? { fusedQ4CpuMoeSwiglu: { ...diag.fusedQ4CpuMoeSwiglu } } : {}),
                          ...(diag.fusedQ8LmHead ? { fusedQ8LmHead: { ...diag.fusedQ8LmHead } } : {}),
                          ...(diag.treeDraftVerify ? { treeDraftVerify: { ...diag.treeDraftVerify } } : {}),
                          ...(diag.w2Repack ? { w2Repack: { ...diag.w2Repack } } : {}),
                          ...(diag.prefixCoalescer ? { prefixCoalescer: { ...diag.prefixCoalescer } } : {}),
                          ...(diag.swaRollback ? { swaRollback: { ...diag.swaRollback } } : {}),
                          ...(diag.moeRoutingTelemetry ? { moeRoutingTelemetry: cloneMoeRoutingTelemetry(diag.moeRoutingTelemetry) } : {}),
                          ...(diag.preemption ? { preemption: { ...diag.preemption } } : {}),
                          ...(diag.suffixCost ? { suffixCost: { ...diag.suffixCost } } : {}),
                          ...(diag.concurrentSpecCostGate
                              ? { concurrentSpecCostGate: { ...diag.concurrentSpecCostGate } }
                              : {}),
                          ...(diag.kvRotation ? { kvRotation: { ...diag.kvRotation } } : {}),
                          ...(diag.lastPrefixCheckpointEvent
                              ? {
                                    lastPrefixCheckpointEvent: {
                                        ...diag.lastPrefixCheckpointEvent,
                                        fields: { ...diag.lastPrefixCheckpointEvent.fields },
                                    },
                                }
                              : {}),
                          ...(diag.speculativeDistribution ? { speculativeDistribution: { ...diag.speculativeDistribution } } : {}),
                          ...(diag.lazyTree2 ? { lazyTree2: { ...diag.lazyTree2 } } : {}),
                      },
                  }
                : {}),
            ...(ctx ? { context: { ...ctx } } : {}),
        },
    };
}

export function cloneHealth(h: ProducerHealth): ProducerHealth {
    return {
        ...(h.instanceId !== undefined ? { instanceId: h.instanceId } : {}),
        backends: h.backends.map(cloneBackend),
        models: h.models.map(cloneModelSummary),
        telemetryLevel: h.telemetryLevel,
        ...(h.scheduler !== undefined
            ? {
                  scheduler: {
                      ...h.scheduler,
                      kv: h.scheduler.kv ? { ...h.scheduler.kv } : null,
                      counters: h.scheduler.counters
                          ? {
                                values: new Map(h.scheduler.counters.values),
                                preemptions: new Map(h.scheduler.counters.preemptions),
                            }
                          : null,
                  },
              }
            : {}),
        ...(h.receivedAtMs !== undefined ? { receivedAtMs: h.receivedAtMs } : {}),
        ...(h.gpus !== undefined ? { gpus: h.gpus.map(cloneGpu) } : {}),
        ...(h.gpuPool !== undefined ? { gpuPool: h.gpuPool ? cloneGpuPool(h.gpuPool) : null } : {}),
        ...(h.combinedGpuVramMib !== undefined ? { combinedGpuVramMib: h.combinedGpuVramMib } : {}),
        ...(h.warmup !== undefined ? { warmup: cloneWarmup(h.warmup) } : {}),
        ...(h.residency !== undefined ? { residency: cloneResidency(h.residency) } : {}),
        ...(h.devicePolicy !== undefined ? { devicePolicy: h.devicePolicy } : {}),
        ...(h.taskScheduleSummary !== undefined ? { taskScheduleSummary: { ...h.taskScheduleSummary } } : {}),
        ...(h.igpuSchedulePlan !== undefined ? { igpuSchedulePlan: { ...h.igpuSchedulePlan } } : {}),
        ...(h.deviceHealth !== undefined ? { deviceHealth: { ...h.deviceHealth } } : {}),
        ...(h.accelerationStatus !== undefined ? { accelerationStatus: cloneAccelerationStatus(h.accelerationStatus) } : {}),
        ...(h.predictionRepromptStatus !== undefined ? { predictionRepromptStatus: clonePredictionRepromptStatus(h.predictionRepromptStatus) } : {}),
        ...(h.kvHintInspect !== undefined ? { kvHintInspect: { ...h.kvHintInspect } } : {}),
        ...(h.w2TierPlan !== undefined ? { w2TierPlan: { ...h.w2TierPlan } } : {}),
        ...(h.fusedQ8LmHead !== undefined ? { fusedQ8LmHead: { ...h.fusedQ8LmHead } } : {}),
        ...(h.treeDraftVerify !== undefined ? { treeDraftVerify: { ...h.treeDraftVerify } } : {}),
        ...(h.prefixCoalescer !== undefined ? { prefixCoalescer: { ...h.prefixCoalescer } } : {}),
    };
}

export function cloneNode(n: ProducerNode): ProducerNode {
    return {
        ...n,
        gpus: n.gpus.map(cloneGpu),
        gpuPool: n.gpuPool ? cloneGpuPool(n.gpuPool) : null,
        capabilities: { ...n.capabilities },
        backends: n.backends.map(cloneBackend),
        models: n.models.map(cloneModelSummary),
        ...(n.warmup !== undefined ? { warmup: cloneWarmup(n.warmup) } : {}),
        ...(n.residency !== undefined ? { residency: cloneResidency(n.residency) } : {}),
        ...(n.devicePolicy !== undefined ? { devicePolicy: n.devicePolicy } : {}),
        ...(n.taskScheduleSummary !== undefined ? { taskScheduleSummary: { ...n.taskScheduleSummary } } : {}),
        ...(n.igpuSchedulePlan !== undefined ? { igpuSchedulePlan: { ...n.igpuSchedulePlan } } : {}),
        ...(n.deviceHealth !== undefined ? { deviceHealth: { ...n.deviceHealth } } : {}),
        ...(n.accelerationStatus !== undefined ? { accelerationStatus: cloneAccelerationStatus(n.accelerationStatus) } : {}),
        ...(n.predictionRepromptStatus !== undefined ? { predictionRepromptStatus: clonePredictionRepromptStatus(n.predictionRepromptStatus) } : {}),
        ...(n.kvHintInspect !== undefined ? { kvHintInspect: { ...n.kvHintInspect } } : {}),
        ...(n.w2TierPlan !== undefined ? { w2TierPlan: { ...n.w2TierPlan } } : {}),
        ...(n.fusedQ8LmHead !== undefined ? { fusedQ8LmHead: { ...n.fusedQ8LmHead } } : {}),
        ...(n.treeDraftVerify !== undefined ? { treeDraftVerify: { ...n.treeDraftVerify } } : {}),
        ...(n.prefixCoalescer !== undefined ? { prefixCoalescer: { ...n.prefixCoalescer } } : {}),
    };
}

/** Frozen clone of `src`, rebuilt only when the connection now holds a different source object. */
function frozenChild<K extends keyof NonNullable<Entry["childCache"]>, T extends object>(
    entry: Entry,
    key: K,
    src: T,
    clone: (value: T) => T,
): T {
    const cache = (entry.childCache ??= {});
    const memo = cache[key] as ChildMemo<T> | undefined;
    if (memo && memo.src === src) {
        return memo.frozen;
    }
    const frozen = deepFreeze(clone(src));
    (cache as Record<string, ChildMemo<T>>)[key] = { src, frozen };
    return frozen;
}

function snapshot(entry: Entry): ProducerConnection {
    const connection = entry.connection;
    return {
        ...connection,
        discovery: connection.discovery ? frozenChild(entry, "discovery", connection.discovery, (d) => structuredClone(d)) : null,
        identity: connection.identity ? { ...connection.identity } : null,
        health: connection.health ? frozenChild(entry, "health", connection.health, cloneHealth) : null,
        ...(connection.node !== undefined ? { node: connection.node ? frozenChild(entry, "node", connection.node, cloneNode) : null } : {}),
        ...(connection.lastCursorDiagnostic !== undefined ? { lastCursorDiagnostic: connection.lastCursorDiagnostic } : {}),
        status: { ...connection.status },
    };
}

function refuseMutation(): never {
    throw new TypeError("connection snapshots are read-only");
}

/** Freezes plain objects and arrays; a Map (freeze alone does not stop set/delete) gets throwing mutators. */
function deepFreeze<T>(value: T): T {
    if (value === null || typeof value !== "object" || Object.isFrozen(value)) {
        return value;
    }
    if (value instanceof Map) {
        const map = value as Map<unknown, unknown>;
        map.set = refuseMutation;
        map.delete = refuseMutation;
        map.clear = refuseMutation;
        Object.freeze(map);
        return value;
    }
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
        deepFreeze(child);
    }
    return value;
}

/**
 * Immutable view of an entry. Every mutation of `entry.connection` replaces a field by reference, so a shallow
 * field comparison against the copy the cache was built from detects any change; an unchanged connection
 * returns the identical frozen object instead of being deep-cloned again.
 */
function cachedSnapshot(entry: Entry): ProducerConnection {
    const connection = entry.connection;
    const cache = entry.snapshotCache;
    if (cache) {
        const a = cache.source as unknown as Record<string, unknown>;
        const b = connection as unknown as Record<string, unknown>;
        const keys = Object.keys(b);
        if (keys.length === Object.keys(a).length && keys.every((k) => a[k] === b[k])) {
            return cache.frozen;
        }
    }
    const frozen = deepFreeze(snapshot(entry));
    entry.snapshotCache = { source: { ...connection }, frozen };
    return frozen;
}

export class LiveConnectionManager {
    private readonly store: SessionStore;
    private readonly options: LiveConnectionManagerOptions;
    private readonly entries = new Map<string, Entry>();
    private readonly pendingRemovals = new Set<Promise<void>>();
    private readonly stoppingClients = new Set<LiveIngestClient>();
    private readonly listeners = new Set<(connections: readonly ProducerConnection[]) => void>();
    private coalescedSink: CoalescedLiveSinkHandle | null = null;
    private readonly mountedPanels = new Map<number, (now: number) => void>();
    private counter = 0;

    constructor(store: SessionStore, options: LiveConnectionManagerOptions = {}) {
        this.store = store;
        this.options = options;
    }

    /** Active frame coalescer when `coalesceFrames` is enabled, or null in direct-append mode. */
    get frameCoalescer(): CoalescedLiveSinkHandle["coalescer"] | null {
        return this.coalescedSink?.coalescer ?? null;
    }

    /**
     * Reads a non-scheduling diagnostics snapshot from the owned frame coalescer,
     * decoding `currentPaintMask` against mounted subsystem panel bits alongside
     * pending event count and frame generation.
     */
    coalescerDiagnostics(): {
        paintMask: number;
        mountedMask: number;
        dirtyPanels: string[];
        pendingCount: number;
        generation: number;
    } | null {
        const coalescer = this.frameCoalescer;
        if (coalescer === null) {
            return null;
        }
        let mountedMask = 0;
        for (const bit of this.mountedPanels.keys()) {
            mountedMask |= bit & DIRTY_ALL;
        }
        const paintMask = coalescer.currentPaintMask & mountedMask;
        return {
            paintMask,
            mountedMask,
            dirtyPanels: decodeDirtyPaintMask(paintMask),
            pendingCount: coalescer.pendingCount,
            generation: coalescer.generation,
        };
    }

    /** Registers a live panel repaint callback for one dirty-subsystem bit. */
    mountPanel(bit: number, paint: (now: number) => void): void {
        this.mountedPanels.set(bit, paint);
        this.coalescedSink?.mountPanel(bit, paint);
    }

    /** Unregisters a live panel repaint callback and clears its dirty/pause/failure state. */
    unmountPanel(bit: number): void {
        this.mountedPanels.delete(bit);
        this.coalescedSink?.unmountPanel(bit);
    }

    /** Drains every owned client's buffer synchronously, then flushes queued coalesced live events into `store`. */
    flushBeforeRead(): void {
        for (const entry of this.entries.values()) {
            entry.client?.drainBufferedSync();
        }
        this.coalescedSink?.flushBeforeRead();
    }

    /** Awaits every owned (and stopping) client's in-flight/buffered flush, then flushes the shared coalescer into `store`. */
    async flushBeforeReadAsync(): Promise<void> {
        const clients: LiveIngestClient[] = [];
        for (const entry of this.entries.values()) {
            if (entry.client !== null) {
                clients.push(entry.client);
            }
        }
        for (const client of this.stoppingClients) {
            clients.push(client);
        }
        try {
            await Promise.allSettled(clients.map((client) => client.flush()));
        } finally {
            this.coalescedSink?.flushBeforeRead();
        }
    }

    private ensureCoalescedSink(): CoalescedLiveSinkHandle | null {
        if (!this.options.coalesceFrames) {
            return null;
        }
        if (this.coalescedSink !== null) {
            if (this.coalescedSink.coalescer.generation !== this.store.generation) {
                this.coalescedSink.resetGeneration(this.store.generation);
            }
            return this.coalescedSink;
        }
        const handle = createCoalescedLiveSink(this.store, {
            generation: () => this.store.generation,
            onAppend: (store) => this.options.onAppend?.(store),
            requestFrame: this.options.requestFrame,
            cancelFrame: this.options.cancelFrame,
            onCritical: this.options.onCritical,
            maxBatch: this.options.maxBatch,
            maxPendingBytes: this.options.maxPendingBytes,
        });
        for (const [bit, paint] of this.mountedPanels) {
            handle.mountPanel(bit, paint);
        }
        this.coalescedSink = handle;
        return handle;
    }

    private closeCoalescedSink(): void {
        if (this.coalescedSink === null) {
            return;
        }
        const sink = this.coalescedSink;
        this.coalescedSink = null;
        for (const bit of this.mountedPanels.keys()) {
            sink.unmountPanel(bit);
        }
        sink.close();
    }

    private isOwnedActive(entry: Entry): boolean {
        return !entry.removed && this.entries.get(entry.connection.id) === entry;
    }

    /** True while any removed producer is still flushing and shutting down its client. */
    hasPendingShutdowns(): boolean {
        return this.pendingRemovals.size > 0;
    }

    /** Re-binds active, non-removed live producers to the store's current generation (e.g. `resetKeepLive`). */
    rebindLiveGeneration(): void {
        if (this.store.source !== "live") {
            return;
        }
        const gen = this.store.generation;
        this.coalescedSink?.resetGeneration(gen);
        for (const entry of this.entries.values()) {
            if (this.isOwnedActive(entry)) {
                entry.storeGeneration = gen;
                entry.client?.rebindSinkGeneration();
            }
        }
    }

    /**
     * Finds a live duplicate (same URL, transport and token). Failed or closed
     * entries and entries created with a different token are never duplicates;
     * they are returned in `stale` so the caller can replace them.
     */
    private findExistingEntry(
        normalizedUrl: string,
        transport: TransportPreference,
        token: string | undefined,
    ): { existing: Entry | null; stale: Entry[] } {
        const stale: Entry[] = [];
        let existing: Entry | null = null;
        for (const entry of this.entries.values()) {
            if (entry.removed || entry.normalizedUrl !== normalizedUrl || entry.transport !== transport) {
                continue;
            }
            const state = entry.connection.status.state;
            if (state === "failed" || state === "closed" || entry.token !== token) {
                stale.push(entry);
            } else if (existing === null) {
                existing = entry;
            }
        }
        return { existing, stale };
    }

    /**
     * Adds a producer: resolves the URL (discovery for base URLs), then opens
     * one LiveIngestClient streaming into the shared store. Resolves once the
     * stream is started (not necessarily open). If a non-removed connection
     * with the same normalized URL and transport already exists, returns that
     * existing connection instead of creating a duplicate. Network, policy and
     * discovery errors yield a connection in state "failed" with a readable
     * lastError; this method never throws.
     */
    async add(input: ProducerEndpointInput): Promise<ProducerConnection> {
        const normalizedUrl = normalizeEndpointUrl(input.url);
        const transport: TransportPreference = input.transport ?? "auto";
        const token = normalizedToken(input.token);
        const { existing, stale } = this.findExistingEntry(normalizedUrl, transport, token);
        if (existing !== null) {
            if (existing.connectPromise) {
                await existing.connectPromise;
            }
            return cachedSnapshot(existing);
        }
        // remove() drops the entry from the map synchronously; only the client stop is awaited, so
        // a same-tick add() for this URL sees the new entry below instead of the stale one.
        const removals = stale.map((old) => this.remove(old.connection.id));
        const id = `producer-${++this.counter}`;
        const entry: Entry = {
            connection: {
                id,
                url: input.url,
                label: input.label ?? null,
                hasToken: token !== undefined,
                streamUrl: null,
                discovery: null,
                identity: null,
                health: null,
                status: initialStatus(input.url),
            },
            normalizedUrl,
            transport,
            token,
            client: null,
            unsubscribe: null,
            removed: false,
        };
        this.entries.set(id, entry);
        this.notify();
        const connectPromise = (async () => {
            try {
                await Promise.all(removals);
                if (!this.isOwnedActive(entry)) {
                    return;
                }
                await this.connect(entry, input, token);
            } catch (error) {
                this.fail(entry, `unexpected error: ${(error as Error)?.message ?? String(error)}`);
            } finally {
                entry.connectPromise = undefined;
            }
        })();
        entry.connectPromise = connectPromise;
        await connectPromise;
        return cachedSnapshot(entry);
    }

    /**
     * Stops a producer's stream. Events already received stay in the store. Resolves with the connection as it
     * stands after the final flush (counters included), or undefined when the id is unknown.
     */
    async remove(id: string): Promise<ProducerConnection | undefined> {
        const entry = this.entries.get(id);
        if (!entry) {
            return undefined;
        }
        entry.removed = true;
        this.stopIdentityRepoll(entry);
        this.stopDiscoveryRetry(entry);
        this.stopHealthPoll(entry, false);
        entry.nodeRefresh = undefined;
        entry.discoverySource = undefined;
        entry.unsubscribe?.();
        entry.unsubscribe = null;
        const client = entry.client;
        entry.client = null;
        if (client !== null) {
            this.stoppingClients.add(client);
        }
        this.entries.delete(id);
        const shutdown = (async () => {
            try {
                if (client) {
                    await client.stop();
                    this.flushBeforeRead();
                    // The status listener was detached before stop(), so take the post-flush status from the client.
                    entry.connection.status = client.status;
                    entry.connection.lastCursorDiagnostic = client.lastCursorDiagnostic;
                } else {
                    entry.connection.status = { ...entry.connection.status, state: "closed", retryInMs: null };
                }
            } finally {
                if (client !== null) {
                    this.stoppingClients.delete(client);
                }
                try {
                    if (this.entries.size === 0) {
                        this.closeCoalescedSink();
                    }
                } finally {
                    this.updateSourceLabel();
                    this.notify();
                }
            }
            return snapshot(entry);
        })();
        const settled = shutdown.then(
            () => undefined,
            () => undefined,
        );
        this.pendingRemovals.add(settled);
        void settled.finally(() => {
            this.pendingRemovals.delete(settled);
        });
        return shutdown;
    }

    async disconnectAll(): Promise<void> {
        const results = await Promise.allSettled([...this.entries.keys()].map((id) => this.remove(id)));
        while (this.pendingRemovals.size > 0) {
            await Promise.all([...this.pendingRemovals]);
        }
        this.closeCoalescedSink();
        const rejected = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
        if (rejected) {
            throw rejected.reason;
        }
    }

    list(): ProducerConnection[] {
        return [...this.entries.values()].map((e) => cachedSnapshot(e));
    }

    /** URLs of currently active connections that count as connected (neither failed nor closed). */
    connectedProducerUrls(): string[] {
        return connectedProducerUrls(this.list());
    }

    /** Subscribes to connection changes; the listener is called immediately. */
    subscribe(listener: (connections: readonly ProducerConnection[]) => void): () => void {
        this.listeners.add(listener);
        this.callListener(listener, this.list());
        return () => {
            this.listeners.delete(listener);
        };
    }

    // --- internals ------------------------------------------------------------

    private async connect(entry: Entry, input: ProducerEndpointInput, token: string | undefined): Promise<void> {
        if (!this.isOwnedActive(entry)) {
            return;
        }
        const problem = token !== undefined ? tokenProblem(token) : null;
        if (problem !== null) {
            this.fail(entry, problem);
            return;
        }
        const classified = classifyProducerUrl(input.url);
        if (!classified.ok || classified.kind === null) {
            this.fail(entry, classified.message ?? "invalid URL");
            return;
        }
        let streamUrl = input.url;
        let transport: TransportPreference = input.transport ?? "auto";
        if (classified.kind !== "stream") {
            const retry = (entry.discoveryRetry ??= {
                timer: null,
                abort: null,
                backoff: new Backoff(this.options.discoveryBackoff),
            });
            const abort = new AbortController();
            retry.abort = abort;
            const fetched = await fetchDiscovery(classified.discoveryUrl!, {
                token,
                fetch: this.options.fetch,
                timeoutMs: this.options.discoveryTimeoutMs,
                signal: abort.signal,
            });
            if (retry.abort === abort) {
                retry.abort = null;
            }
            if (!this.isOwnedActive(entry)) {
                return;
            }
            if (!fetched.ok || !fetched.discovery) {
                if (fetched.transient) {
                    const hinted = fetched.retryAfterMs ?? null;
                    const backoffDelay = retry.backoff.next();
                    const delay = hinted !== null && hinted > 0
                        ? Math.min(MAX_RETRY_AFTER_MS, Math.max(backoffDelay, hinted))
                        : backoffDelay;
                    entry.connection.status = {
                        ...entry.connection.status,
                        state: "reconnecting",
                        attempts: entry.connection.status.attempts + 1,
                        lastError: fetched.error ?? "discovery failed",
                        retryInMs: delay,
                    };
                    this.notify();
                    retry.timer = setTimeout(() => {
                        retry.timer = null;
                        if (this.isOwnedActive(entry)) {
                            void this.connect(entry, input, token).catch((error) => {
                                this.fail(entry, `unexpected error: ${(error as Error)?.message ?? String(error)}`);
                            });
                        }
                    }, delay);
                    (retry.timer as { unref?: () => void }).unref?.();
                    return;
                }
                this.fail(entry, fetched.error ?? "discovery failed");
                return;
            }
            this.stopDiscoveryRetry(entry);
            entry.discoverySource = {
                url: classified.discoveryUrl!,
                token,
                lastDoc: fetched.discovery,
                inFlight: false,
                repollPending: false,
            };
            entry.connection.discovery = fetched.discovery;
            entry.connection.identity = identityFromDiscovery(fetched.discovery);
            void this.loadHealth(
                entry,
                classified.discoveryUrl!,
                fetched.discovery.links?.health,
                token,
                fetched.discovery.links?.models,
            );
            void this.loadNode(entry, classified.discoveryUrl!, fetched.discovery.links?.node, token);
            const selected = selectStream(fetched.discovery, classified.discoveryUrl!, {
                transport: input.transport,
                hasToken: token !== undefined,
                sameOriginOnly: input.sameOriginOnly,
            });
            if (!selected.ok || selected.url === null || selected.transport === null) {
                this.fail(entry, selected.message ?? "no usable stream");
                return;
            }
            streamUrl = selected.url;
            transport = selected.transport;
        }
        if (!this.isOwnedActive(entry)) {
            return;
        }
        entry.connection.streamUrl = streamUrl;
        // Same checks the client applies in start(), made here so that a
        // refused stream fails before the store is touched.
        const endpoint = resolveEndpoint(streamUrl, transport);
        if (!endpoint.ok || endpoint.kind === null) {
            this.fail(entry, endpoint.message ?? "invalid stream URL");
            return;
        }
        if (endpoint.kind === "websocket" && token !== undefined) {
            this.fail(entry, TOKEN_REFUSED_WS);
            return;
        }
        if (!this.isOwnedActive(entry)) {
            return;
        }

        // Only now, with the stream validated and entry still owned & active,
        // does a non-live store give way to the live session and bind its generation.
        this.ensureLiveStore(streamUrl);
        entry.storeGeneration = this.store.generation;
        const coalesced = this.ensureCoalescedSink();

        const client = new LiveIngestClient({
            url: streamUrl,
            transport,
            headers: token !== undefined ? { Authorization: `Bearer ${token}` } : undefined,
            // Discovery (if any) already ran above; streamUrl is the stream itself.
            discover: false,
            idleTimeoutMs: this.options.idleTimeoutMs,
            fetch: this.options.fetch,
            webSocketFactory: this.options.webSocketFactory,
            sink: {
                append: (events) => {
                    if (this.store.source !== "live" || this.store.generation !== entry.storeGeneration) {
                        return;
                    }
                    if (this.isOwnedActive(entry)) {
                        this.observeIdentity(entry, events);
                    }
                    if (coalesced !== null) {
                        coalesced.enqueueEvents(events, entry.storeGeneration);
                        return;
                    }
                    this.store.append(events);
                    this.options.onAppend?.(this.store);
                },
                addRejected: (lines) => {
                    if (this.store.source !== "live" || this.store.generation !== entry.storeGeneration) {
                        return;
                    }
                    if (coalesced !== null) {
                        coalesced.addRejected(lines, entry.storeGeneration);
                        return;
                    }
                    this.store.addRejected(lines);
                },
            },
        });
        entry.client = client;
        entry.connection.lastCursorDiagnostic = null;
        let prevState: string = "idle";
        const handleStatus = (status: import("./client").LiveIngestStatus): void => {
            if (this.isOwnedActive(entry) && entry.client === client) {
                if (status.state === "failed" || status.state === "closed") {
                    this.stopHealthPoll(entry, true);
                    entry.nodeRefresh = undefined;
                    entry.discoverySource = undefined;
                }
                const reconnected = status.state === "open" && prevState === "reconnecting";
                const poll = entry.healthPoll;
                if (reconnected && poll && !poll.timer && !poll.inFlight) {
                    // A restarted server may now report a scheduler: decide again, at most once per cooldown.
                    const now = Date.now();
                    if (poll.lastRedecideAt === null || now < poll.lastRedecideAt || now - poll.lastRedecideAt >= REDECIDE_COOLDOWN_MS) {
                        poll.lastRedecideAt = now;
                        poll.decided = false;
                        void this.pollHealth(entry);
                    }
                }
                if (reconnected && entry.nodeRefresh) {
                    void this.refreshNode(entry);
                }
                prevState = status.state;
                entry.connection.status = status;
                entry.connection.lastCursorDiagnostic = client.lastCursorDiagnostic;
                this.notify();
            }
        };
        entry.unsubscribe = client.subscribe(
            coalesced !== null
                ? coalesced.wrapOnStatus(handleStatus, () => entry.storeGeneration ?? this.store.generation)
                : handleStatus,
        );
        if (!this.isOwnedActive(entry)) {
            entry.unsubscribe?.();
            entry.unsubscribe = null;
            entry.client = null;
            return;
        }
        this.updateSourceLabel();
        client.start();
    }

    /** Cancels the health poller and its expiry timer; optionally drops the scheduler snapshot (dead connection). */
    private stopHealthPoll(entry: Entry, dropSnapshot: boolean): void {
        const poll = entry.healthPoll;
        if (poll?.timer) {
            clearTimeout(poll.timer);
        }
        if (poll?.expiryTimer) {
            clearTimeout(poll.expiryTimer);
        }
        entry.healthPoll = undefined;
        entry.connection.healthFresh = false;
        if (dropSnapshot && entry.connection.health?.scheduler) {
            const copy = { ...entry.connection.health };
            delete copy.scheduler;
            entry.connection.health = copy;
        }
    }

    /** Fetches the optional health document (and optional same-origin `/v1/models` catalog); failures are silent. */
    private async loadHealth(
        entry: Entry,
        discoveryUrl: string,
        link: unknown,
        token: string | undefined,
        modelsLink?: unknown,
    ): Promise<void> {
        const url = healthUrl(discoveryUrl, link);
        if (url === null) {
            return;
        }
        const resolvedModelsUrl = modelsUrl(discoveryUrl, modelsLink);
        entry.healthPoll = {
            url,
            ...(resolvedModelsUrl !== null ? { modelsUrl: resolvedModelsUrl } : {}),
            token,
            failures: 0,
            inFlight: false,
            timer: null,
            expiryTimer: null,
            decided: false,
            lastRedecideAt: null,
            lastKey: "",
        };
        await this.pollHealth(entry);
    }

    /**
     * One health fetch, then the next one HEALTH_POLL_MS later (exponential back-off while it fails).
     * The next poll is scheduled only after this one settles, so requests never overlap; remove() cancels it.
     */
    private async pollHealth(entry: Entry): Promise<void> {
        const poll = entry.healthPoll;
        if (!poll || entry.removed || poll.inFlight) {
            return;
        }
        poll.inFlight = true;
        poll.timer = null;
        let health: ProducerHealth | null;
        const fetchOpts = { token: poll.token, fetch: this.options.fetch, timeoutMs: this.options.discoveryTimeoutMs };
        try {
            const [fetchedHealth, catalogModels] = await Promise.all([
                fetchProducerHealth(poll.url, fetchOpts),
                poll.modelsUrl ? fetchProducerModels(poll.modelsUrl, fetchOpts) : Promise.resolve(null),
            ]);
            health = fetchedHealth;
            if (health !== null && catalogModels !== null && catalogModels.length > 0) {
                health.models = mergeModelsCatalog(health.models, catalogModels);
            }
        } finally {
            poll.inFlight = false;
        }
        if (entry.removed || entry.healthPoll !== poll) {
            return;
        }
        const repoll = poll.repollPending === true;
        poll.repollPending = false;
        const currentInst = entry.connection.identity?.instance_id ?? null;
        const healthMismatch =
            health !== null && health.instanceId != null && currentInst !== null && health.instanceId !== currentInst;
        if (health !== null && !healthMismatch) {
            health.receivedAtMs = Date.now();
            const key = healthKey(health);
            const wasFresh = entry.connection.healthFresh === true;
            const changed = key !== poll.lastKey || !wasFresh;
            poll.lastKey = key;
            entry.connection.healthFresh = true;
            entry.connection.health = health;
            poll.failures = 0;
            if (changed) {
                this.notify();
            }
            const nr = entry.nodeRefresh;
            if (nr && !nr.inFlight) {
                nr.pollsSinceRefresh += 1;
                if (nr.pollsSinceRefresh >= NODE_REFRESH_POLL_STRIDE) {
                    nr.pollsSinceRefresh = 0;
                    void this.refreshNode(entry);
                }
            }
            if (poll.expiryTimer) {
                clearTimeout(poll.expiryTimer);
            }
            const snapshotMaxAgeMs =
                this.options.discoveryTimeoutMs === undefined || this.options.discoveryTimeoutMs === HEALTH_TIMEOUT_MS
                    ? HEALTH_SNAPSHOT_MAX_AGE_MS
                    : healthSnapshotMaxAgeMs(this.options.discoveryTimeoutMs);
            poll.expiryTimer = setTimeout(() => {
                poll.expiryTimer = null;
                if (!this.isOwnedActive(entry) || entry.healthPoll !== poll) {
                    return;
                }
                if (entry.connection.healthFresh === true) {
                    entry.connection.healthFresh = false;
                    this.notify();
                }
            }, snapshotMaxAgeMs);
            (poll.expiryTimer as { unref?: () => void }).unref?.();
            if (repoll) {
                void this.pollHealth(entry);
                return;
            }
            if (!poll.decided) {
                poll.decided = true;
                if (health.scheduler === undefined) {
                    return; // older server: no scheduler block, so no re-polling
                }
            }
        } else {
            if (!healthMismatch) {
                poll.failures += 1;
            }
            if (repoll) {
                void this.pollHealth(entry);
                return;
            }
        }
        const delay = Math.min(HEALTH_POLL_MAX_MS, HEALTH_POLL_MS * 2 ** Math.min(poll.failures, 6));
        poll.timer = setTimeout(() => void this.pollHealth(entry), delay);
        (poll.timer as { unref?: () => void }).unref?.();
    }

    /** Fetches the optional `/v1/sonder/node` document and remembers its link for reconnect/periodic refresh. */
    private async loadNode(entry: Entry, discoveryUrl: string, link: unknown, token: string | undefined): Promise<void> {
        const url = nodeUrl(discoveryUrl, link);
        if (url === null) {
            return;
        }
        entry.nodeRefresh = { url, token, inFlight: false, pollsSinceRefresh: 0 };
        await this.refreshNode(entry);
    }

    /** Re-fetches `/v1/sonder/node` without overlapping in-flight requests; failures are silent. */
    private async refreshNode(entry: Entry): Promise<void> {
        const nr = entry.nodeRefresh;
        if (!nr || entry.removed || nr.inFlight) {
            return;
        }
        nr.inFlight = true;
        const requestInstance = entry.connection.identity?.instance_id ?? null;
        let node: ProducerNode | null;
        try {
            node = await fetchProducerNode(nr.url, { token: nr.token, fetch: this.options.fetch, timeoutMs: this.options.discoveryTimeoutMs });
        } finally {
            nr.inFlight = false;
        }
        if (entry.removed || entry.nodeRefresh !== nr) {
            return;
        }
        const repoll = nr.repollPending === true;
        nr.repollPending = false;
        const currentInst = entry.connection.identity?.instance_id ?? null;
        const nodeMismatch =
            node !== null && node.instanceId != null && currentInst !== null && node.instanceId !== currentInst;
        if (currentInst === requestInstance && node !== null && !nodeMismatch) {
            nr.pollsSinceRefresh = 0;
            entry.connection.node = node;
            this.notify();
        }
        if (repoll) {
            void this.refreshNode(entry);
        }
    }

    /** Re-fetches the discovery document after a producer instance change; only attaches if it matches the current instance. */
    private async refreshDiscovery(entry: Entry): Promise<void> {
        const ds = entry.discoverySource;
        if (!ds || entry.removed || ds.inFlight) {
            return;
        }
        ds.inFlight = true;
        let fetched: Awaited<ReturnType<typeof fetchDiscovery>>;
        try {
            fetched = await fetchDiscovery(ds.url, {
                token: ds.token,
                fetch: this.options.fetch,
                timeoutMs: this.options.discoveryTimeoutMs,
            });
        } finally {
            ds.inFlight = false;
        }
        if (entry.removed || entry.discoverySource !== ds) {
            return;
        }
        const repoll = ds.repollPending;
        ds.repollPending = false;
        if (fetched.ok && fetched.discovery) {
            const discIdentity = identityFromDiscovery(fetched.discovery);
            const current = entry.connection.identity;
            if (current === null || sameInstance(discIdentity, current)) {
                ds.lastDoc = fetched.discovery;
                entry.connection.discovery = fetched.discovery;
                this.notify();
            }
        }
        if (repoll) {
            void this.refreshDiscovery(entry);
        }
    }

    private stopIdentityRepoll(entry: Entry): void {
        const timer = entry.identityRepoll?.timer ?? null;
        if (timer !== null) {
            clearTimeout(timer);
        }
        entry.identityRepoll = undefined;
    }

    /** Cancels any pending or in-flight initial discovery retry for an entry. */
    private stopDiscoveryRetry(entry: Entry): void {
        const retry = entry.discoveryRetry;
        if (!retry) {
            return;
        }
        entry.discoveryRetry = undefined;
        if (retry.timer !== null) {
            clearTimeout(retry.timer);
            retry.timer = null;
        }
        retry.abort?.abort();
        retry.abort = null;
    }

    private fail(entry: Entry, message: string): void {
        if (entry.removed) {
            return;
        }
        this.stopIdentityRepoll(entry);
        this.stopDiscoveryRetry(entry);
        this.stopHealthPoll(entry, true);
        entry.nodeRefresh = undefined;
        entry.discoverySource = undefined;
        entry.connection.status = { ...entry.connection.status, state: "failed", lastError: message, retryInMs: null };
        this.notify();
    }

    /**
     * Resets the store to a live source once, when the first producer's
     * stream is about to open over a non-live source.
     */
    private ensureLiveStore(url: string): void {
        if (this.store.source !== "live") {
            this.store.reset("live", url);
        }
    }

    private updateSourceLabel(): void {
        if (this.store.source !== "live") {
            return;
        }
        const urls = [...this.entries.values()]
            .map((e) => e.connection.streamUrl)
            .filter((u): u is string => u !== null);
        if (urls.length > 0) {
            this.store.sourceLabel = urls.join(" + ");
        }
    }

    /** Observe original wire order, independently of store sorting, dedup and retention. */
    private observeIdentity(entry: Entry, events: readonly ObservatoryEvent[]): void {
        const last = events[events.length - 1];
        if (!last) {
            return;
        }
        const seen = identityFromEvent(last);
        const current = entry.connection.identity;
        const cachedDiscoveryDoc = entry.connection.discovery ?? entry.discoverySource?.lastDoc ?? null;
        const cachedDiscoveryId = cachedDiscoveryDoc === null ? null : identityFromDiscovery(cachedDiscoveryDoc);
        const previous = sameInstance(current, seen) ? current : null;
        const matchingDiscovery = sameInstance(cachedDiscoveryId, seen) ? cachedDiscoveryId : null;
        if (seen.instance_id !== null) {
            seen.synthetic ||= previous?.synthetic === true || matchingDiscovery?.synthetic === true
                || events.some((event) => event.producer.synthetic === true
                    && event.producer.name === seen.name && event.producer.node_id === seen.node_id
                    && producerInstance(event) === seen.instance_id);
            // A missing role is not a new role declaration; carry it only within a proven key.
            seen.role ??= previous?.role ?? matchingDiscovery?.role ?? null;
        }

        const instanceChanged =
            instanceDiffers(current, seen) ||
            (seen.instance_id !== null && entry.connection.health?.instanceId != null && entry.connection.health.instanceId !== seen.instance_id) ||
            (seen.instance_id !== null && entry.connection.node?.instanceId != null && entry.connection.node.instanceId !== seen.instance_id) ||
            (entry.connection.discovery !== null && instanceDiffers(identityFromDiscovery(entry.connection.discovery), seen));

        entry.connection.identity = seen;

        if (!instanceChanged) {
            return;
        }

        let invalidated = false;
        if (entry.connection.health !== null || entry.connection.healthFresh === true) {
            entry.connection.health = null;
            entry.connection.healthFresh = false;
            invalidated = true;
        }
        if (entry.connection.node !== undefined && entry.connection.node !== null) {
            entry.connection.node = null;
            invalidated = true;
        }
        if (matchingDiscovery !== null && cachedDiscoveryDoc !== null) {
            if (entry.connection.discovery !== cachedDiscoveryDoc) {
                entry.connection.discovery = cachedDiscoveryDoc;
                invalidated = true;
            }
        } else if (entry.connection.discovery !== null) {
            entry.connection.discovery = null;
            invalidated = true;
        }

        this.scheduleIdentityRepoll(entry);
        if (invalidated) {
            this.notify();
        }
    }

    /** Re-polls health, node and discovery after a proven restart, at most once per IDENTITY_REPOLL_MIN_MS. */
    private scheduleIdentityRepoll(entry: Entry): void {
        const state = (entry.identityRepoll ??= { lastAt: -Infinity, timer: null });
        if (state.timer !== null) {
            return;
        }
        const wait = state.lastAt + IDENTITY_REPOLL_MIN_MS - Date.now();
        if (wait > 0) {
            state.timer = setTimeout(() => {
                state.timer = null;
                if (!entry.removed) {
                    this.runIdentityRepoll(entry);
                }
            }, wait);
            (state.timer as { unref?: () => void }).unref?.();
            return;
        }
        this.runIdentityRepoll(entry);
    }

    private runIdentityRepoll(entry: Entry): void {
        if (entry.identityRepoll) {
            entry.identityRepoll.lastAt = Date.now();
        }
        if (entry.healthPoll) {
            const poll = entry.healthPoll;
            if (poll.expiryTimer) {
                clearTimeout(poll.expiryTimer);
                poll.expiryTimer = null;
            }
            if (poll.timer) {
                clearTimeout(poll.timer);
                poll.timer = null;
            }
            poll.lastKey = "";
            poll.decided = false;
            poll.failures = 0;
            if (poll.inFlight) {
                poll.repollPending = true;
            } else {
                void this.pollHealth(entry);
            }
        }
        if (entry.nodeRefresh) {
            const nr = entry.nodeRefresh;
            nr.pollsSinceRefresh = 0;
            if (nr.inFlight) {
                nr.repollPending = true;
            } else {
                void this.refreshNode(entry);
            }
        }
        if (entry.discoverySource && entry.connection.discovery === null) {
            const ds = entry.discoverySource;
            if (ds.inFlight) {
                ds.repollPending = true;
            } else {
                void this.refreshDiscovery(entry);
            }
        }
    }

    /** One throwing listener must not stop the others (or the producer path that triggered the notify). */
    private callListener(listener: (connections: readonly ProducerConnection[]) => void, connections: readonly ProducerConnection[]): void {
        try {
            listener(connections);
        } catch (error) {
            // Isolated: a listener's failure is its own, but it must leave a trace.
            console.error("[LiveConnectionManager] connection listener threw:", error);
        }
    }

    private notify(): void {
        if (this.listeners.size === 0) {
            return;
        }
        const connections = this.list();
        for (const listener of [...this.listeners]) {
            this.callListener(listener, connections);
        }
    }
}
