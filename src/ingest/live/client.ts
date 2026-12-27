/**
 * Live ingest client: connects to a running producer, decodes and validates
 * events, buffers them in a bounded queue and appends them to a session sink
 * in batches. Reconnects with backoff and asks the producer to resume after
 * the last event it saw.
 *
 * Data flow:
 *   transport (WS | SSE | NDJSON) -> payload text -> JSON.parse -> adapter
 *   -> validateEvent -> BoundedBuffer -> batched sink.append()
 *
 * A producer base URL (http(s) with an empty path or "/") or discovery URL
 * is resolved through the producer's discovery document first
 * (/.well-known/sonder-telemetry, live producer protocol v1), so the
 * single-URL connect path accepts the same URLs as LiveConnectionManager.
 *
 * Duplicate delivery after a reconnect (a producer that ignores the resume
 * request and replays) is harmless: SessionStore.append deduplicates by
 * event_id and reports `duplicates`.
 */
import type { ObservatoryEvent } from "../../protocol/events";
import { boundRejectedLine, estimateEventBytes } from "../../protocol/size";
import { formatIssues, isLimitViolation, validateEvent } from "../../protocol/validate";
import type { RejectedLine } from "../../recording/ndjson";
import type { WebSocketFactory, WebSocketLike } from "../../transport/live";
import { normalizeAdapted, selectLiveAdapterForProfile, type EventAdapter } from "./adapter";
import { Backoff, type BackoffOptions } from "./backoff";
import { BoundedBuffer, type OverflowPolicy } from "./buffer";
import {
    parseAccelerationStatus,
    parseAccelerationStatusEnvelope,
    parseIgpuSchedulePlan,
    parseIgpuSchedulePlanEnvelope,
    parseKvHintInspectReceipt,
    parseKvHintInspectReceiptEnvelope,
    parsePredictionRepromptEnvelope,
    parsePredictionRepromptStatus,
    parsePrepackerStatus,
    parsePrepackerStatusEnvelope,
    parseTaskScheduleSummary,
    parseTaskScheduleSummaryEnvelope,
    parseW2RepackPlanReceipt,
    parseW2RepackPlanReceiptEnvelope,
} from "./diagnosticsSchemas";
import { classifyProducerUrl, fetchDiscovery, selectStream } from "./discovery";
import { resolveEndpoint, type LiveEndpoint, type TransportKind, type TransportPreference } from "./endpoint";
import {
    openHttpStream,
    openWebSocket,
    type FetchLike,
    type SseCursorDiagnostic,
    type TransportCallbacks,
    type TransportHandle,
} from "./transports";

/** Anything that accepts batches of validated events; SessionStore fits. */
export interface LiveIngestSink {
    append(events: readonly ObservatoryEvent[]): void | Promise<void>;
    addRejected?(lines: readonly RejectedLine[]): void;
    /** Optional session generation counter (e.g. `SessionStore.generation`) used to drop stale post-reset flushes. */
    readonly generation?: number;
}

function readSinkGeneration(sink: LiveIngestSink): number | null {
    const gen = sink.generation;
    return typeof gen === "number" && Number.isFinite(gen) ? gen : null;
}

export type LiveState = "idle" | "connecting" | "open" | "reconnecting" | "closed" | "failed";

export interface LiveIngestStatus {
    state: LiveState;
    url: string;
    /** Transport in use (after an HTTP response, the detected flavour). */
    transport: TransportKind | null;
    loopback: boolean;
    /** Security or configuration warning for the UI, if any. */
    warning: string | null;
    /** Connection attempts made so far (1 = first connect). */
    attempts: number;
    /** Successful re-opens after the first connection. */
    reconnects: number;
    /** Delay before the next attempt while `reconnecting`. */
    retryInMs: number | null;
    /** Last completed producer cursor; sent on reconnect to resume. */
    lastEventId: string | null;
    /** True when the current/last connection asked the producer to resume. */
    resumeRequested: boolean;
    /** Valid events decoded from the wire. */
    received: number;
    /** Events handed to the sink. */
    appended: number;
    /** Events discarded because the buffer was full or the sink kept failing. */
    dropped: number;
    /** Lines/frames that failed JSON parsing, adaptation or validation. */
    rejected: number;
    /** Events waiting in the buffer. */
    buffered: number;
    bufferCapacity: number;
    /** Number of sink.append calls. */
    batches: number;
    /** Cumulative per-subscriber drops announced by the producer (`: dropped <n>`). */
    serverDropped?: number;
    /** Count of `: resume-gap <from>-<to>` notices announced by the producer. */
    resumeGaps?: number;
    lastError: string | null;
}

export interface LiveIngestOptions {
    url: string;
    sink: LiveIngestSink;
    /** Force a transport; default picks by URL (ws(s) vs http(s)). */
    transport?: TransportPreference;
    /** Maps producer-specific shapes before validation (Inference adapter hook). */
    adapter?: EventAdapter;
    /** Opt-in named adapter profile (e.g. "normalized-v1"); ignored when `adapter` is provided. */
    adapterProfile?: string;
    /** Max events held between flushes. Default 20000. */
    bufferCapacity?: number;
    /** Max estimated bytes held between flushes. Default DEFAULT_BUFFER_MAX_BYTES (16 MiB). */
    bufferMaxBytes?: number;
    /** Disconnect a producer after this many size/complexity limit violations. Default DEFAULT_MAX_LIMIT_VIOLATIONS (10). */
    maxLimitViolations?: number;
    /** What to discard when full. Default "drop-oldest" (keep the live edge). */
    overflow?: OverflowPolicy;
    /** Max events per sink.append call. Default 1000. */
    batchSize?: number;
    /** Delay between flushes in ms. Default 50. */
    flushIntervalMs?: number;
    /**
     * HTTP streams: "pause" stops reading while the buffer is above its high
     * watermark (TCP backpressure, no drops); "drop" keeps reading. WebSocket
     * cannot be paused from a browser, so it always drops on overflow.
     * Default "pause".
     */
    httpBackpressure?: "pause" | "drop";
    /** Reconnect after the connection closes. Default true. */
    reconnect?: boolean;
    /** Give up after this many consecutive attempts without valid events. Default Infinity. */
    maxRetries?: number;
    /**
     * Abandon a connection attempt (discovery plus transport open) that has
     * not opened after this long, then retry with backoff. Default
     * DEFAULT_CONNECT_TIMEOUT_MS (30 s); 0 or Infinity disables it.
     */
    connectTimeoutMs?: number;
    /**
     * Abandon an open connection that delivered nothing (no frame, chunk or
     * heartbeat) for this long, then reconnect. Default
     * DEFAULT_IDLE_TIMEOUT_MS (45 s, three 15 s producer keepalives); 0 or
     * Infinity disables it, for a producer that sends no heartbeats.
     */
    idleTimeoutMs?: number;
    backoff?: BackoffOptions;
    /** Ask the producer to resume after lastEventId. Default true. */
    resume?: boolean;
    /** WebSocket resume query parameter. Default "last_event_id". */
    resumeParam?: string;
    webSocketFactory?: WebSocketFactory;
    fetch?: FetchLike;
    /**
     * Extra headers for HTTP transports, for example
     * `{ Authorization: "Bearer <token>" }`. Never logged or reported in
     * status. A WebSocket URL with an Authorization header is refused,
     * because a browser cannot send it on the handshake.
     */
    headers?: Readonly<Record<string, string>>;
    /**
     * Resolve a producer base URL or discovery URL through the discovery
     * document before streaming. Default true. LiveConnectionManager passes
     * false: it resolves discovery itself and hands over the stream URL.
     */
    discover?: boolean;
    onStatus?: (status: LiveIngestStatus) => void;
}

function hasAuthorization(headers: Readonly<Record<string, string>> | undefined): boolean {
    return headers !== undefined && Object.keys(headers).some((k) => k.toLowerCase() === "authorization");
}

const WS_TOKEN_REFUSED = "a bearer token cannot be sent over WebSocket; use the producer's SSE or NDJSON stream";

const MAX_REJECTED_KEPT = 1000;

/** Sequence stream a producer named for an event; "" is the default stream. */
function streamOfEvent(event: ObservatoryEvent): string {
    const named = event.producer.stream;
    return typeof named === "string" ? named : "";
}

/** Limits on producer-supplied cursor material (stream names and event ids). */
export const MAX_CURSOR_STREAMS = 8;
export const MAX_CURSOR_STREAM_NAME_CHARS = 64;
export const MAX_CURSOR_ID_CHARS = 256;
export const MAX_CURSOR_HEADER_CHARS = 1024;
const CURSOR_STREAM_NAME = /^[A-Za-z0-9._-]*$/;

/** True when a single resume cursor member is non-empty, bounded, and free of commas, whitespace, and control chars. */
function isValidCursorId(id: string): boolean {
    if (id.length === 0 || id.length > MAX_CURSOR_ID_CHARS) {
        return false;
    }
    for (let i = 0; i < id.length; i += 1) {
        const c = id.charCodeAt(i);
        if (c <= 0x20 || c === 0x7f || c === 0x2c) {
            return false;
        }
    }
    return !/\s/.test(id);
}

/** Producer instance an event id belongs to: the text before its last '-'. */
function cursorInstance(id: string): string {
    const dash = id.lastIndexOf("-");
    return dash > 0 ? id.slice(0, dash) : id;
}

/** Default estimated-byte cap for the in-flight live ingest queue (16 MiB). */
export const DEFAULT_BUFFER_MAX_BYTES = 16 * 1024 * 1024;

/** Default per-connection size/complexity limit violation cap before disconnecting. */
export const DEFAULT_MAX_LIMIT_VIOLATIONS = 10;

/** Default time a connection attempt may take before it is abandoned and retried. */
export const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;

/** Default silence on an open connection before it is treated as half-open (3 x the 15 s keepalive). */
export const DEFAULT_IDLE_TIMEOUT_MS = 45_000;

/** Retries of one batch after sink.append failed, before the batch is discarded and counted as dropped. */
export const MAX_SINK_RETRIES = 3;

/** Base delay between sink retries; retry n waits n times this (or the flush interval if longer). */
const SINK_RETRY_DELAY_MS = 250;

/** Largest delay setTimeout honours (2^31 - 1 ms). */
const MAX_TIMER_MS = 2_147_483_647;

/** A watchdog timeout in ms; 0 means disabled (0, negative or Infinity given). */
function watchdogTimeout(value: number | undefined, fallback: number): number {
    if (value === undefined || Number.isNaN(value)) {
        return fallback;
    }
    if (!Number.isFinite(value) || value <= 0) {
        return 0;
    }
    return Math.min(Math.max(1, Math.floor(value)), MAX_TIMER_MS);
}

/**
 * Upper bound for a producer's SSE `retry:` hint. setTimeout treats delays
 * above 2^31-1 ms as 0, so an unclamped hint could force a reconnect loop.
 */
export const MAX_SERVER_RETRY_MS = 60_000;

/** A server retry hint in [0, MAX_SERVER_RETRY_MS], or null when unusable. */
export function clampRetryHint(ms: number): number | null {
    return Number.isFinite(ms) && ms >= 0 ? Math.min(ms, MAX_SERVER_RETRY_MS) : null;
}

/** The bearer token in an Authorization header, if any. */
function bearerToken(headers: Readonly<Record<string, string>> | undefined): string | undefined {
    const entry = Object.entries(headers ?? {}).find(([k]) => k.toLowerCase() === "authorization");
    const match = entry ? /^Bearer (.+)$/.exec(entry[1]) : null;
    return match ? match[1] : undefined;
}

/** Where the discovery document lives when `options.url` needs discovery, else null. */
function discoveryUrlFor(options: LiveIngestOptions): string | null {
    if (options.discover === false) {
        return null;
    }
    const classified = classifyProducerUrl(options.url);
    return classified.ok && classified.kind !== "stream" ? classified.discoveryUrl : null;
}

/**
 * resolveEndpoint plus the rule that a token never travels over WebSocket.
 * A URL that needs discovery is checked against the policy only: its
 * transport is known once discovery picked a stream.
 */
function checkedEndpoint(options: LiveIngestOptions): LiveEndpoint {
    if (discoveryUrlFor(options) !== null) {
        const endpoint = resolveEndpoint(options.url, "auto");
        return { ...endpoint, kind: endpoint.ok ? endpoint.kind : null };
    }
    const endpoint = resolveEndpoint(options.url, options.transport ?? "auto");
    if (endpoint.ok && endpoint.kind === "websocket" && hasAuthorization(options.headers)) {
        return { ...endpoint, ok: false, kind: null, message: WS_TOKEN_REFUSED };
    }
    return endpoint;
}

export class LiveIngestClient {
    private readonly options: LiveIngestOptions;
    private readonly resolvedAdapter?: EventAdapter;
    private readonly buffer: BoundedBuffer<ObservatoryEvent>;
    private readonly backoff: Backoff;
    private readonly batchSize: number;
    private readonly flushIntervalMs: number;
    private readonly highWater: number;
    private readonly lowWater: number;
    private readonly highWaterBytes: number;
    private readonly lowWaterBytes: number;
    private readonly maxLimitViolations: number;
    private readonly connectTimeoutMs: number;
    private readonly idleTimeoutMs: number;
    private readonly listeners = new Set<(s: LiveIngestStatus) => void>();
    private readonly statusValue: LiveIngestStatus;
    private handle: TransportHandle | null = null;
    private discoveryAbort: AbortController | null = null;
    private kind: TransportKind | null = null;
    /** Discovery URL for base/discovery URLs; null for stream URLs. */
    private readonly discoveryUrl: string | null;
    /** The stream discovery selected (kept across reconnects). */
    private streamUrl: string | null = null;
    private stopped = true;
    private everOpened = false;
    private failures = 0;
    private limitViolations = 0;
    private serverRetryMs: number | null = null;
    private retryTimer: ReturnType<typeof setTimeout> | null = null;
    private flushTimer: ReturnType<typeof setTimeout> | null = null;
    private flushing: Promise<void> | null = null;
    /** Connect-timeout timer until the transport opens, idle watchdog afterwards. */
    private watchdogTimer: ReturnType<typeof setTimeout> | null = null;
    private connectionOpen = false;
    /** Date.now() of the last frame, chunk or heartbeat on the open connection. */
    private lastActivityAt = 0;
    /** A drained batch whose sink.append failed; retried before anything new is drained. */
    private retryBatch: ObservatoryEvent[] | null = null;
    private sinkFailures = 0;
    /** Events discarded after sink.append failed MAX_SINK_RETRIES retries in a row. */
    private sinkDropped = 0;
    private capacityWaiters: (() => void)[] = [];
    private pendingRejected: RejectedLine[] = [];
    private lineCounter = 0;
    /** Last completed event id per sequence stream ("" is the default stream). */
    private readonly cursors = new Map<string, string>();
    /** Stream of the last valid source line seen in the current SSE message. */
    private messageStream = "";
    /** True only after at least one valid envelope line established `messageStream` for the current SSE message. */
    private messageHadValidCursor = false;
    /** Cursor stream names in header order ("" first, then sorted); null after the stream set changed. */
    private cursorOrder: string[] | null = null;
    private cursorDiagnosticValue: SseCursorDiagnostic | null = null;
    /** Size of the event most recently measured, so the buffer's sizeOf does not walk it again. */
    private memoEvent: ObservatoryEvent | null = null;
    private memoBytes = 0;
    /** False when the buffer has no byte budget (sizeOf is never called then, so nothing is measured). */
    private readonly measuresBytes: boolean;
    private gotDataSinceOpen = false;
    private generation = 0;
    private boundSinkGeneration: number | null;

    constructor(options: LiveIngestOptions) {
        this.options = options;
        this.resolvedAdapter = options.adapter ?? selectLiveAdapterForProfile(options.adapterProfile);
        this.boundSinkGeneration = readSinkGeneration(options.sink);
        const capacity = options.bufferCapacity ?? 20_000;
        const maxBytes = options.bufferMaxBytes ?? DEFAULT_BUFFER_MAX_BYTES;
        this.measuresBytes = Number.isFinite(maxBytes);
        this.buffer = new BoundedBuffer<ObservatoryEvent>(capacity, options.overflow ?? "drop-oldest", {
            maxBytes,
            sizeOf: (event) => this.memoEvent === event ? this.memoBytes : estimateEventBytes(event),
        });
        this.backoff = new Backoff(options.backoff);
        const rawBatch = options.batchSize ?? 1000;
        this.batchSize = Number.isFinite(rawBatch) ? Math.max(1, Math.floor(rawBatch)) : 1000;
        const rawFlush = options.flushIntervalMs ?? 50;
        this.flushIntervalMs = Number.isFinite(rawFlush) ? Math.max(0, rawFlush) : 50;
        this.highWater = Math.max(1, Math.floor(capacity * 0.75));
        this.lowWater = Math.floor(capacity * 0.25);
        this.highWaterBytes = Number.isFinite(maxBytes) ? Math.max(1, Math.floor(maxBytes * 0.75)) : Number.POSITIVE_INFINITY;
        this.lowWaterBytes = Number.isFinite(maxBytes) ? Math.floor(maxBytes * 0.25) : Number.POSITIVE_INFINITY;
        const rawViolations = options.maxLimitViolations ?? DEFAULT_MAX_LIMIT_VIOLATIONS;
        this.maxLimitViolations = Number.isFinite(rawViolations) ? Math.max(1, Math.floor(rawViolations)) : DEFAULT_MAX_LIMIT_VIOLATIONS;
        this.connectTimeoutMs = watchdogTimeout(options.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS);
        this.idleTimeoutMs = watchdogTimeout(options.idleTimeoutMs, DEFAULT_IDLE_TIMEOUT_MS);
        this.discoveryUrl = discoveryUrlFor(options);
        const endpoint = checkedEndpoint(options);
        this.kind = this.discoveryUrl === null ? endpoint.kind : null;
        this.statusValue = {
            state: "idle",
            url: options.url,
            transport: this.kind,
            loopback: endpoint.loopback,
            warning: endpoint.ok ? (endpoint.message ?? null) : null,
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
            bufferCapacity: capacity,
            batches: 0,
            serverDropped: 0,
            resumeGaps: 0,
            lastError: endpoint.ok ? null : (endpoint.message ?? "invalid endpoint"),
        };
        if (options.onStatus) {
            this.listeners.add(options.onStatus);
        }
    }

    /** Snapshot of the connection and accounting state. */
    get status(): LiveIngestStatus {
        return { ...this.statusValue };
    }

    /** Bounded internal SSE reconnect cursor diagnostic from the last attempt teardown (never exposes raw IDs). */
    get lastCursorDiagnostic(): SseCursorDiagnostic | null {
        return this.cursorDiagnosticValue;
    }

    /** Subscribes to status changes; the listener is called immediately. */
    subscribe(listener: (status: LiveIngestStatus) => void): () => void {
        this.listeners.add(listener);
        listener(this.status);
        return () => {
            this.listeners.delete(listener);
        };
    }

    start(): void {
        if (!this.stopped) {
            return;
        }
        const endpoint = checkedEndpoint(this.options);
        if (!endpoint.ok || endpoint.kind === null) {
            this.update({ state: "failed", lastError: endpoint.message ?? "invalid endpoint" });
            return;
        }
        if (this.discoveryUrl === null) {
            this.kind = endpoint.kind;
        }
        this.stopped = false;
        this.boundSinkGeneration = readSinkGeneration(this.options.sink);
        // An explicit start is a new retry run; automatic reconnects stay in connect().
        this.failures = 0;
        this.backoff.reset();
        this.connect();
    }

    /** Re-binds sink generation tracking after an intentional live-preserving store reset. */
    rebindSinkGeneration(): void {
        this.boundSinkGeneration = readSinkGeneration(this.options.sink);
    }

    private isSinkGenerationStale(): boolean {
        if (this.boundSinkGeneration === null) {
            return false;
        }
        const current = readSinkGeneration(this.options.sink);
        return current !== null && current !== this.boundSinkGeneration;
    }

    /** Closes the connection and stops reconnecting. Buffered events are flushed. */
    async stop(): Promise<void> {
        this.stopped = true;
        this.generation += 1;
        this.clearRetry();
        this.clearWatchdog();
        this.abortDiscovery();
        const handle = this.handle;
        this.handle = null;
        handle?.close();
        this.releaseWaiters();
        await this.flush();
        this.update({ state: "closed", retryInMs: null });
    }

    /** Appends everything currently buffered (in batches) and resolves when done. */
    async flush(): Promise<void> {
        if (this.flushTimer !== null) {
            clearTimeout(this.flushTimer);
            this.flushTimer = null;
        }
        while (this.flushing) {
            await this.flushing;
        }
        // Terminates even with a sink that always fails: a batch is retried
        // at most MAX_SINK_RETRIES times, then discarded and counted.
        while (this.hasPendingWork()) {
            await this.flushOnce();
        }
    }

    // --- connection lifecycle ------------------------------------------------

    private connect(): void {
        const needsDiscovery = this.discoveryUrl !== null && this.streamUrl === null;
        if (this.stopped || (this.kind === null && !needsDiscovery)) {
            return;
        }
        const generation = ++this.generation;
        const resume = this.options.resume !== false;
        const lastEventId = resume ? this.statusValue.lastEventId : null;
        this.gotDataSinceOpen = false;
        this.serverRetryMs = null;
        // The violation cap is per connection: a long-lived session must not
        // be cut off for good by violations spread over many reconnects.
        this.limitViolations = 0;
        this.connectionOpen = false;
        this.armWatchdog(this.connectTimeoutMs, generation);
        this.update({
            state: this.everOpened || this.statusValue.attempts > 0 ? "reconnecting" : "connecting",
            attempts: this.statusValue.attempts + 1,
            retryInMs: null,
            resumeRequested: lastEventId !== null,
        });
        if (needsDiscovery) {
            void this.discover(generation, lastEventId);
            return;
        }
        this.open(generation, lastEventId);
    }

    /**
     * Fetches the discovery document and picks the stream (SSE, then NDJSON,
     * then WebSocket unless a transport is forced). An unreachable producer
     * is retried like a failed stream; a refused document or a producer
     * without a usable stream is final.
     */
    private async discover(generation: number, lastEventId: string | null): Promise<void> {
        const discoveryUrl = this.discoveryUrl!;
        const token = bearerToken(this.options.headers);
        this.abortDiscovery();
        const controller = new AbortController();
        this.discoveryAbort = controller;
        const fetched = await fetchDiscovery(discoveryUrl, {
            token,
            fetch: this.options.fetch,
            signal: controller.signal,
        });
        if (this.discoveryAbort === controller) {
            this.discoveryAbort = null;
        }
        if (generation !== this.generation || this.stopped) {
            return;
        }
        if (!fetched.ok || !fetched.discovery) {
            const reason = fetched.error ?? "discovery failed";
            if (!fetched.transient) {
                this.stopped = true;
                this.clearWatchdog();
                this.update({ state: "failed", lastError: reason, retryInMs: null });
                return;
            }
            this.onDisconnected(reason, true);
            return;
        }
        const selected = selectStream(fetched.discovery, discoveryUrl, {
            transport: this.options.transport,
            hasToken: token !== undefined || hasAuthorization(this.options.headers),
        });
        if (!selected.ok || selected.url === null || selected.transport === null) {
            this.stopped = true;
            this.clearWatchdog();
            this.update({ state: "failed", lastError: selected.message ?? "no usable stream", retryInMs: null });
            return;
        }
        this.streamUrl = selected.url;
        this.kind = selected.transport;
        this.update({ transport: selected.transport });
        this.open(generation, lastEventId);
    }

    private open(generation: number, lastEventId: string | null): void {
        if (this.kind === null) {
            return;
        }
        const current = () => generation === this.generation && !this.stopped;
        const callbacks: TransportCallbacks = {
            onOpen: (kind) => {
                if (!current()) {
                    return;
                }
                const reopened = this.everOpened;
                this.everOpened = true;
                this.connectionOpen = true;
                this.lastActivityAt = Date.now();
                this.armWatchdog(this.idleTimeoutMs, generation);
                this.update({
                    state: "open",
                    transport: kind,
                    lastError: null,
                    reconnects: this.statusValue.reconnects + (reopened ? 1 : 0),
                });
            },
            onPayload: (text, id) => {
                if (!current()) {
                    return;
                }
                if (this.kind !== "websocket" && this.options.httpBackpressure !== "drop") {
                    return this.ingestHttp(text, id, current);
                }
                this.ingest(text, id, this.kind !== "websocket");
            },
            onInvalidFrame: (reason) => {
                if (current()) {
                    this.reject({ line: ++this.lineCounter, reason, raw: "" });
                    if (/exceeds.*limit/i.test(reason) && this.recordLimitViolation(reason)) {
                        return;
                    }
                    this.scheduleFlush();
                }
            },
            onRetryHint: (ms) => {
                if (current()) {
                    this.serverRetryMs = clampRetryHint(ms);
                }
            },
            onServerNotice: (notice) => {
                if (!current()) {
                    return;
                }
                if (notice.kind === "dropped") {
                    this.statusValue.serverDropped = (this.statusValue.serverDropped ?? 0) + notice.count;
                    this.drainBufferedSync();
                } else {
                    this.statusValue.resumeGaps = (this.statusValue.resumeGaps ?? 0) + 1;
                    this.drainBufferedSync();
                }
                this.emit();
            },
            getAcceptedLastEventId: () => this.statusValue.lastEventId,
            onCursorDiagnostic: (state) => {
                if (current()) {
                    this.cursorDiagnosticValue = state;
                }
            },
            onActivity: () => {
                if (current()) {
                    this.lastActivityAt = Date.now();
                }
            },
            onClose: (reason, failed, terminal = false) => {
                if (!current()) {
                    return;
                }
                this.handle = null;
                this.onDisconnected(reason, failed, terminal);
            },
            waitForCapacity: () => this.waitForCapacity(),
        };
        const request = {
            url: this.streamUrl ?? this.options.url,
            kind: this.kind,
            lastEventId,
            resumeParam: this.options.resumeParam ?? "last_event_id",
            headers: this.options.headers,
        };
        if (this.kind === "websocket") {
            const factory =
                this.options.webSocketFactory ??
                ((url: string) => new WebSocket(url) as unknown as WebSocketLike);
            this.handle = openWebSocket(request, callbacks, factory);
        } else {
            const fetchImpl: FetchLike =
                this.options.fetch ?? ((input, init) => globalThis.fetch(input, init));
            this.handle = openHttpStream(request, callbacks, fetchImpl);
        }
    }

    private onDisconnected(reason: string, failed: boolean, terminal = false): void {
        this.clearWatchdog();
        this.connectionOpen = false;
        this.messageStream = "";
        this.messageHadValidCursor = false;
        this.releaseWaiters();
        if (this.stopped) {
            return;
        }
        if (terminal) {
            this.stopped = true;
            this.drainBufferedSync();
            this.update({ state: "failed", lastError: reason, retryInMs: null });
            return;
        }
        if (this.options.reconnect === false) {
            this.stopped = true;
            const prevError = this.statusValue.lastError;
            this.drainBufferedSync();
            const preservedError =
                this.retryBatch !== null || this.statusValue.lastError !== prevError
                    ? this.statusValue.lastError
                    : null;
            this.update({ state: failed ? "failed" : "closed", lastError: failed ? reason : preservedError });
            return;
        }
        if (!this.gotDataSinceOpen) {
            this.failures += 1;
        }
        const maxRetries = this.options.maxRetries ?? Number.POSITIVE_INFINITY;
        if (this.failures > maxRetries) {
            this.stopped = true;
            this.drainBufferedSync();
            this.update({ state: "failed", lastError: reason, retryInMs: null });
            return;
        }
        this.drainBufferedSync();
        const delay = Math.max(this.serverRetryMs ?? 0, this.backoff.next());
        this.update({ state: "reconnecting", lastError: reason, retryInMs: delay });
        this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            this.connect();
        }, delay);
    }

    private armWatchdog(ms: number, generation: number): void {
        this.clearWatchdog();
        if (ms <= 0) {
            return;
        }
        this.watchdogTimer = setTimeout(() => {
            this.watchdogTimer = null;
            this.onWatchdog(generation);
        }, ms);
    }

    private clearWatchdog(): void {
        if (this.watchdogTimer !== null) {
            clearTimeout(this.watchdogTimer);
            this.watchdogTimer = null;
        }
    }

    /**
     * One timer serves both phases, so the per-frame cost of the idle check
     * is a timestamp write, not a timer reset. Before the transport opens it
     * is the connect timeout; afterwards it re-arms for whatever is left of
     * the idle window since the last activity.
     */
    private onWatchdog(generation: number): void {
        if (generation !== this.generation || this.stopped) {
            return;
        }
        if (!this.connectionOpen) {
            this.abandon(`no connection after ${Math.round(this.connectTimeoutMs / 1000)} s`);
            return;
        }
        const now = Date.now();
        if (this.capacityWaiters.length > 0) {
            // HTTP pause mode: this client stopped reading, so the silence is its own.
            this.lastActivityAt = now;
        }
        const idle = now - this.lastActivityAt;
        if (idle >= this.idleTimeoutMs) {
            this.abandon(`no data or heartbeat for ${Math.round(this.idleTimeoutMs / 1000)} s`);
            return;
        }
        // Math.max guards a wall clock that was set backwards.
        this.armWatchdog(this.idleTimeoutMs - Math.max(0, idle), generation);
    }

    /** Drops a connection (or attempt) that produced no close event and reconnects with backoff. */
    private abandon(reason: string): void {
        // Late callbacks of the abandoned attempt (a discovery fetch, a socket close) are ignored.
        this.generation += 1;
        this.abortDiscovery();
        const handle = this.handle;
        this.handle = null;
        handle?.close();
        this.onDisconnected(reason, true);
    }

    private clearRetry(): void {
        if (this.retryTimer !== null) {
            clearTimeout(this.retryTimer);
            this.retryTimer = null;
        }
    }

    private abortDiscovery(): void {
        if (this.discoveryAbort !== null) {
            this.discoveryAbort.abort();
            this.discoveryAbort = null;
        }
    }

    // --- decoding --------------------------------------------------------------

    private *decodeLine(raw: string): Generator<{ event: ObservatoryEvent; rawChars: number } | { cursor: string | null; stream: string }> {
        const adapter = this.resolvedAdapter;
        const line = ++this.lineCounter;
        let value: unknown;
        try {
            value = JSON.parse(raw);
        } catch (error) {
            this.reject({ line, reason: `invalid JSON: ${(error as Error).message}`, raw });
            return;
        }
        // Capture producer identity before an adapter can rewrite or fan out the event.
        const source = validateEvent(value);
        const cursor = source.ok ? source.event.event_id : null;
        const cursorStream = source.ok ? streamOfEvent(source.event) : "";
        let values: unknown[];
        try {
            values = adapter ? normalizeAdapted(adapter(value)) : [value];
        } catch (error) {
            this.reject({ line, reason: `adapter error: ${(error as Error).message}`, raw });
            return;
        }
        for (const candidate of values) {
            const result = !adapter && candidate === value ? source : validateEvent(candidate);
            if (!result.ok) {
                const reason = formatIssues(result.issues);
                this.reject({ line, reason, raw });
                if (isLimitViolation(result.issues) && this.recordLimitViolation(reason)) {
                    return;
                }
                continue;
            }
            const ev = result.event;
            if (ev.event_type === "task.schedule.summary" && parseTaskScheduleSummaryEnvelope(ev.attributes) === null) {
                this.reject({ line, reason: "invalid task.schedule.summary attributes (closed schema required)", raw });
                continue;
            }
            if (Object.hasOwn(ev.attributes, "task_schedule_summary") && parseTaskScheduleSummary(ev.attributes.task_schedule_summary) === null) {
                this.reject({ line, reason: "invalid task_schedule_summary attribute (closed schema required)", raw });
                continue;
            }
            if (
                (ev.event_type === "igpu.schedule_plan" || ev.event_type === "igpu.schedule.plan") &&
                parseIgpuSchedulePlanEnvelope(ev.attributes) === null
            ) {
                this.reject({ line, reason: "invalid igpu.schedule_plan attributes (closed schema required)", raw });
                continue;
            }
            if (Object.hasOwn(ev.attributes, "igpu_schedule_plan") && parseIgpuSchedulePlan(ev.attributes.igpu_schedule_plan) === null) {
                this.reject({ line, reason: "invalid igpu_schedule_plan attribute (closed schema required)", raw });
                continue;
            }
            if (ev.event_type === "runtime.prepacker.status" && parsePrepackerStatusEnvelope(ev.attributes) === null) {
                this.reject({ line, reason: "invalid runtime.prepacker.status attributes (closed schema required)", raw });
                continue;
            }
            if (Object.hasOwn(ev.attributes, "prepacker_status") && parsePrepackerStatus(ev.attributes.prepacker_status) === null) {
                this.reject({ line, reason: "invalid prepacker_status attribute (closed schema required)", raw });
                continue;
            }
            if (ev.event_type === "runtime.acceleration.status" && parseAccelerationStatusEnvelope(ev.attributes) === null) {
                this.reject({ line, reason: "invalid runtime.acceleration.status attributes (closed schema required)", raw });
                continue;
            }
            if (Object.hasOwn(ev.attributes, "acceleration_status") && parseAccelerationStatus(ev.attributes.acceleration_status) === null) {
                this.reject({ line, reason: "invalid acceleration_status attribute (closed schema required)", raw });
                continue;
            }
            if (ev.event_type === "runtime.prediction_reprompt.status" && parsePredictionRepromptEnvelope(ev.attributes) === null) {
                this.reject({ line, reason: "invalid runtime.prediction_reprompt.status attributes (closed schema required)", raw });
                continue;
            }
            if (
                Object.hasOwn(ev.attributes, "prediction_reprompt_status") &&
                parsePredictionRepromptStatus(ev.attributes.prediction_reprompt_status) === null
            ) {
                this.reject({ line, reason: "invalid prediction_reprompt_status attribute (closed schema required)", raw });
                continue;
            }
            if (ev.event_type === "kv.prefix.inspect" && parseKvHintInspectReceiptEnvelope(ev.attributes) === null) {
                this.reject({ line, reason: "invalid kv.prefix.inspect attributes (closed schema required)", raw });
                continue;
            }
            if (
                ev.event_type !== "runtime.prediction_reprompt.status" &&
                Object.hasOwn(ev.attributes, "kv_hint_inspect") &&
                parseKvHintInspectReceipt(ev.attributes.kv_hint_inspect) === null
            ) {
                this.reject({ line, reason: "invalid kv_hint_inspect attribute (closed schema required)", raw });
                continue;
            }
            if (ev.event_type === "w2.repack.plan" && parseW2RepackPlanReceiptEnvelope(ev.attributes) === null) {
                this.reject({ line, reason: "invalid w2.repack.plan attributes (closed schema required)", raw });
                continue;
            }
            if (
                ev.event_type !== "runtime.prediction_reprompt.status" &&
                Object.hasOwn(ev.attributes, "w2_tier_plan") &&
                parseW2RepackPlanReceipt(ev.attributes.w2_tier_plan) === null
            ) {
                this.reject({ line, reason: "invalid w2_tier_plan attribute (closed schema required)", raw });
                continue;
            }
            yield { event: ev, rawChars: !adapter && values.length === 1 ? raw.length : 0 };
        }
        // Reaching this marker means every output of this source line was consumed.
        yield { cursor, stream: cursorStream };
    }

    private *decode(
        text: string,
        allowWholeJson = false,
    ): Generator<{ event: ObservatoryEvent; rawChars: number } | { cursor: string | null; stream: string }> {
        if (allowWholeJson && text.includes("\n")) {
            const whole = text.trim();
            if (whole.startsWith("{") && whole.endsWith("}")) {
                let parsedWhole = false;
                try {
                    const value: unknown = JSON.parse(whole);
                    parsedWhole = typeof value === "object" && value !== null && !Array.isArray(value);
                } catch {
                    // Multi-line SSE payload may be batched NDJSON; fall through to line-by-line decoding.
                }
                if (parsedWhole) {
                    yield* this.decodeLine(whole);
                    return;
                }
            }
        }
        let start = 0;
        while (start <= text.length) {
            let end = text.indexOf("\n", start);
            if (end === -1) {
                end = text.length;
            }
            const raw = text.slice(start, end).trim();
            start = end + 1;
            if (raw === "") {
                continue;
            }
            yield* this.decodeLine(raw);
            if (this.stopped) {
                return;
            }
        }
    }

    private accept(event: ObservatoryEvent, trackEventId = true, bytes?: number): void {
        if (this.measuresBytes) {
            this.memoEvent = event;
            this.memoBytes = bytes ?? estimateEventBytes(event);
        }
        try {
            this.buffer.push(event);
        } finally {
            this.memoEvent = null;
        }
        if (!this.gotDataSinceOpen) {
            this.gotDataSinceOpen = true;
            this.failures = 0;
            this.backoff.reset();
        }
        this.statusValue.received += 1;
        if (trackEventId) {
            this.recordCursor(event.event_id, streamOfEvent(event));
        }
        this.statusValue.dropped = this.buffer.dropped + this.sinkDropped;
        this.statusValue.buffered = this.buffer.size;
    }

    private finishPayload(sseId: string | null): void {
        if (sseId !== null && this.messageHadValidCursor) {
            // The stream of an SSE message is that of its last valid source line.
            this.recordCursor(sseId, this.messageStream);
        }
        this.messageStream = "";
        this.messageHadValidCursor = false;
        this.scheduleFlush();
    }

    /**
     * Stores the last completed event id of one sequence stream and rebuilds
     * the resume cursor sent on reconnect: the default stream's id first, then
     * the named streams sorted by name, separated by commas. Members of
     * another producer instance (the text before the last '-') are stale after
     * a producer restart and are dropped.
     */
    private recordCursor(id: string, stream: string): void {
        if (
            !isValidCursorId(id) ||
            stream.length > MAX_CURSOR_STREAM_NAME_CHARS ||
            !CURSOR_STREAM_NAME.test(stream)
        ) {
            return;
        }
        const instance = cursorInstance(id);
        for (const [name, held] of this.cursors) {
            if (cursorInstance(held) !== instance) {
                this.cursors.delete(name);
                this.cursorOrder = null;
            }
        }
        // The default stream is never refused; named streams leave it a slot.
        const namedLimit = this.cursors.has("") ? MAX_CURSOR_STREAMS : MAX_CURSOR_STREAMS - 1;
        if (stream !== "" && !this.cursors.has(stream) && this.cursors.size >= namedLimit) {
            return;
        }
        if (!this.cursors.has(stream)) {
            this.cursorOrder = null;
        }
        this.cursors.set(stream, id);
        if (this.cursors.size === 1) {
            this.statusValue.lastEventId = id;
            return;
        }
        if (this.cursorOrder === null) {
            const named = [...this.cursors.keys()].filter((name) => name !== "").sort();
            this.cursorOrder = this.cursors.has("") ? ["", ...named] : named;
        }
        const ordered = this.cursorOrder;
        const joined = ordered.map((name) => this.cursors.get(name)!).join(",");
        this.statusValue.lastEventId = joined.length <= MAX_CURSOR_HEADER_CHARS ? joined : this.cursors.get(ordered[0]!)!;
    }

    private ingest(text: string, sseId: string | null, trackSourceCursor: boolean): void {
        this.messageStream = "";
        this.messageHadValidCursor = false;
        for (const part of this.decode(text, sseId !== null || this.statusValue.transport === "sse")) {
            if (this.stopped) {
                return;
            }
            if ("event" in part) {
                const bytes = this.measuresBytes ? estimateEventBytes(part.event, part.rawChars * 2) : undefined;
                this.accept(part.event, !trackSourceCursor, bytes);
            } else if (part.cursor !== null) {
                this.messageStream = part.stream;
                this.messageHadValidCursor = true;
                if (trackSourceCursor && sseId === null) {
                    // HTTP drop mode consumes the whole line synchronously, including fanout.
                    this.recordCursor(part.cursor, part.stream);
                }
            }
        }
        if (this.stopped) {
            return;
        }
        this.finishPayload(sseId);
    }

    /** A single HTTP chunk or adapter result can exceed the whole queue. */
    private async ingestHttp(text: string, sseId: string | null, current: () => boolean): Promise<void> {
        this.messageStream = "";
        this.messageHadValidCursor = false;
        for (const part of this.decode(text, sseId !== null || this.statusValue.transport === "sse")) {
            if (!current()) {
                return;
            }
            if ("cursor" in part) {
                // SSE commits only at the message boundary; NDJSON at each full source line.
                if (part.cursor !== null) {
                    this.messageStream = part.stream;
                    this.messageHadValidCursor = true;
                    if (sseId === null) {
                        this.recordCursor(part.cursor, part.stream);
                    }
                }
                continue;
            }
            const eventBytes = estimateEventBytes(part.event, part.rawChars * 2);
            while (this.needsBackpressure(eventBytes)) {
                this.scheduleFlush();
                await this.waitForCapacity(eventBytes);
                if (!current()) {
                    return;
                }
            }
            this.accept(part.event, false, eventBytes);
        }
        if (!current()) {
            return;
        }
        this.finishPayload(sseId);
    }

    private reject(line: RejectedLine): void {
        this.statusValue.rejected += 1;
        if (this.pendingRejected.length < MAX_REJECTED_KEPT) {
            this.pendingRejected.push(boundRejectedLine(line));
        }
    }

    /** Disconnects an abusive producer that repeatedly exceeds size/complexity limits. */
    private recordLimitViolation(reason: string): boolean {
        this.limitViolations += 1;
        if (this.limitViolations < this.maxLimitViolations) {
            return false;
        }
        this.stopped = true;
        this.generation += 1;
        this.clearRetry();
        this.clearWatchdog();
        this.abortDiscovery();
        const handle = this.handle;
        this.handle = null;
        handle?.close();
        this.releaseWaiters();
        this.scheduleFlush();
        this.update({
            state: "failed",
            retryInMs: null,
            lastError: `disconnected producer after ${this.limitViolations} telemetry limit violations (last: ${reason})`,
        });
        return true;
    }

    private isAboveHighWater(): boolean {
        return this.buffer.size >= this.highWater || this.buffer.bytes >= this.highWaterBytes;
    }

    /** True when accepting `eventBytes` should pause first to avoid dropping in HTTP pause mode. */
    private needsBackpressure(eventBytes: number): boolean {
        if (this.isAboveHighWater()) {
            return true;
        }
        return (
            this.buffer.size > 0 &&
            Number.isFinite(this.buffer.maxBytes) &&
            eventBytes <= this.buffer.maxBytes &&
            this.buffer.bytes + eventBytes > this.buffer.maxBytes
        );
    }

    private isAtOrBelowLowWater(): boolean {
        return this.buffer.size <= this.lowWater && this.buffer.bytes <= this.lowWaterBytes;
    }

    // --- batching / backpressure ----------------------------------------------

    private scheduleFlush(): void {
        if (this.flushTimer !== null || this.flushing) {
            return;
        }
        // A batch waiting for a sink retry backs off instead of hammering a failing sink.
        const delay =
            this.retryBatch !== null
                ? Math.max(this.flushIntervalMs, SINK_RETRY_DELAY_MS * this.sinkFailures)
                : this.flushIntervalMs;
        const reschedule = () => {
            if (this.hasPendingWork()) {
                this.scheduleFlush();
            }
        };
        this.flushTimer = setTimeout(() => {
            this.flushTimer = null;
            // flushOnce is written not to reject; if it ever does, flushing must still go on.
            void this.flushOnce().then(reschedule, reschedule);
        }, delay);
    }

    private hasPendingWork(): boolean {
        return this.buffer.size > 0 || this.pendingRejected.length > 0 || this.retryBatch !== null;
    }

    /**
     * Best-effort synchronous drain used immediately before disconnect,
     * resume-gap status transitions, and synchronous read barriers so observers
     * do not see lagging counts for already-received events. Defers cleanly if
     * an async flush is already in flight or the sink returns a Promise.
     */
    drainBufferedSync(): void {
        if (this.flushing || this.retryBatch !== null || (!this.hasPendingWork())) {
            return;
        }
        if (this.flushTimer !== null) {
            clearTimeout(this.flushTimer);
            this.flushTimer = null;
        }
        const sinkStale = this.isSinkGenerationStale();
        if (this.pendingRejected.length > 0) {
            const rejected = this.pendingRejected;
            this.pendingRejected = [];
            if (!sinkStale) {
                try {
                    this.options.sink.addRejected?.(rejected);
                } catch (error) {
                    this.statusValue.lastError = `sink error: ${(error as Error).message}`;
                }
            }
        }
        while (this.buffer.size > 0) {
            const batch = this.buffer.drain(this.batchSize);
            if (batch.length === 0) {
                break;
            }
            if (sinkStale) {
                this.sinkFailures = 0;
                continue;
            }
            try {
                const result = this.options.sink.append(batch);
                if (result !== undefined && typeof (result as PromiseLike<void>).then === "function") {
                    const p = Promise.resolve(result).then(
                        () => {
                            this.statusValue.appended += batch.length;
                            this.statusValue.batches += 1;
                            this.sinkFailures = 0;
                        },
                        (error: unknown) => {
                            const message = error instanceof Error ? error.message : String(error);
                            this.sinkFailures += 1;
                            if (this.sinkFailures > MAX_SINK_RETRIES) {
                                this.sinkFailures = 0;
                                this.sinkDropped += batch.length;
                                this.statusValue.lastError = `sink error: ${message} (discarded ${batch.length} events after ${MAX_SINK_RETRIES} retries)`;
                            } else {
                                this.retryBatch = batch;
                                this.statusValue.lastError = `sink error: ${message}`;
                            }
                        },
                    ).finally(() => {
                        this.flushing = null;
                        this.statusValue.buffered = this.buffer.size;
                        this.statusValue.dropped = this.buffer.dropped + this.sinkDropped;
                        if (this.hasPendingWork()) {
                            this.scheduleFlush();
                        }
                        this.emit();
                    });
                    this.flushing = p;
                    break;
                }
                this.statusValue.appended += batch.length;
                this.statusValue.batches += 1;
                this.sinkFailures = 0;
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                this.sinkFailures += 1;
                if (this.sinkFailures > MAX_SINK_RETRIES) {
                    this.sinkFailures = 0;
                    this.sinkDropped += batch.length;
                    this.statusValue.lastError = `sink error: ${message} (discarded ${batch.length} events after ${MAX_SINK_RETRIES} retries)`;
                } else {
                    this.retryBatch = batch;
                    this.statusValue.lastError = `sink error: ${message}`;
                    this.scheduleFlush();
                }
                break;
            }
        }
        this.statusValue.buffered = this.buffer.size;
        this.statusValue.dropped = this.buffer.dropped + this.sinkDropped;
        if (this.isAtOrBelowLowWater() || this.buffer.size === 0) {
            this.releaseWaiters();
        }
    }

    private flushOnce(): Promise<void> {
        if (this.flushing) {
            return this.flushing;
        }
        const run = async () => {
            const rejected = this.pendingRejected;
            this.pendingRejected = [];
            const sinkStale = this.isSinkGenerationStale();
            if (rejected.length > 0 && !sinkStale) {
                try {
                    this.options.sink.addRejected?.(rejected);
                } catch (error) {
                    this.statusValue.lastError = `sink error: ${(error as Error).message}`;
                }
            }
            // A batch the sink refused goes first, so order is kept and nothing new is drained past it.
            const batch = this.retryBatch ?? this.buffer.drain(this.batchSize);
            this.retryBatch = null;
            if (batch.length > 0 && !this.isSinkGenerationStale()) {
                try {
                    await this.options.sink.append(batch);
                    this.statusValue.appended += batch.length;
                    this.statusValue.batches += 1;
                    this.sinkFailures = 0;
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    this.sinkFailures += 1;
                    if (this.sinkFailures > MAX_SINK_RETRIES) {
                        // Give up on this batch, but never silently: it is counted as dropped.
                        this.sinkFailures = 0;
                        this.sinkDropped += batch.length;
                        this.statusValue.lastError = `sink error: ${message} (discarded ${batch.length} events after ${MAX_SINK_RETRIES} retries)`;
                    } else {
                        this.retryBatch = batch;
                        this.statusValue.lastError = `sink error: ${message}`;
                    }
                }
            } else if (batch.length > 0) {
                this.sinkFailures = 0;
            }
            this.statusValue.buffered = this.buffer.size;
            this.statusValue.dropped = this.buffer.dropped + this.sinkDropped;
            if (this.isAtOrBelowLowWater() || this.buffer.size === 0) {
                this.releaseWaiters();
            }
            this.emit();
        };
        this.flushing = run().finally(() => {
            this.flushing = null;
        });
        return this.flushing;
    }

    private waitForCapacity(nextEventBytes = 0): Promise<void> {
        if (
            this.stopped ||
            this.options.httpBackpressure === "drop" ||
            !this.needsBackpressure(nextEventBytes)
        ) {
            return Promise.resolve();
        }
        return new Promise((resolve) => this.capacityWaiters.push(resolve));
    }

    private releaseWaiters(): void {
        const waiters = this.capacityWaiters;
        this.capacityWaiters = [];
        if (waiters.length > 0) {
            // Reading resumes now; the pause was not the producer's silence.
            this.lastActivityAt = Date.now();
        }
        for (const resolve of waiters) {
            resolve();
        }
    }

    // --- status ------------------------------------------------------------------

    private update(patch: Partial<LiveIngestStatus>): void {
        Object.assign(this.statusValue, patch);
        this.statusValue.buffered = this.buffer.size;
        this.statusValue.dropped = this.buffer.dropped + this.sinkDropped;
        this.emit();
    }

    private emit(): void {
        const snapshot = this.status;
        for (const listener of this.listeners) {
            try {
                listener(snapshot);
            } catch {
                // A faulty status listener must not break reconnects or flushing (callers
                // of emit include the retry scheduling and the flush loop), nor starve
                // the other listeners.
            }
        }
    }
}
