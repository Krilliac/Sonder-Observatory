/**
 * Live producer lifecycle, remembered connection metadata (never tokens),
 * health + `/v1/sonder/node` snapshots, and unallowlisted query-endpoint
 * confirmation banner.
 */
import { isLoopbackHost, type TransportPreference } from "../ingest/live/endpoint";
import type { HealthBackend, HealthGpuDevice, HealthGpuPool, HealthScheduler, ProducerNode } from "../ingest/live/health";
import { LiveConnectionManager, connectedProducerUrls, freshScheduler, type ProducerConnection, type ProducerEndpointInput } from "../ingest/live/manager";
import { connectCoalescedLiveSession, connectLiveSession, type CoalescedLiveSessionHandle, type CoalescedLiveSessionOptions } from "../ingest/live/session";
import { producerState, type ProducerState } from "../ingest/live/status";
import { SessionStore } from "../replay/session";
import { byId, h } from "./dom";
import { redactUrlSecrets } from "./params";
import { producerCardModel, sameCardModel, type ProducerCardModel } from "./producersPanel";

/** Live hardware, hybrid-GPU pool, and residency snapshot for one connected producer. */
export interface LiveNodeSnapshot {
    connectionId: string;
    producer: string;
    nodeId: string;
    instanceId: string | null;
    platform: string | null;
    version: string | null;
    state: ProducerState;
    synthetic: boolean;
    source: "node" | "health";
    gpus: HealthGpuDevice[];
    gpuPool: HealthGpuPool | null;
    combinedGpuVramMib: number | null;
    capabilities: Record<string, boolean>;
    backends: HealthBackend[];
    models: { id: string; backend: string | null }[];
    modelCount: number;
    availableBackends: number;
    totalBackends: number;
}

const liveNodesByStore = new WeakMap<object, readonly LiveNodeSnapshot[]>();

function hostFallback(url: string): string {
    try {
        return new URL(url).host;
    } catch {
        return url;
    }
}

function trimNonEmpty(value: string | null | undefined): string | null {
    const trimmed = value?.trim() ?? "";
    return trimmed.length > 0 ? trimmed : null;
}

function instanceMatches(snapshotInstance: string | null | undefined, expectedInstance: string | null): boolean {
    const snap = trimNonEmpty(snapshotInstance);
    if (snap === null || expectedInstance === null) {
        return true;
    }
    return snap === expectedInstance;
}

/**
 * Extracts a merged live node hardware & residency snapshot from a connection's
 * `/v1/sonder/node` payload (or GPU-enriched `/v1/sonder/health` fallback).
 * Returns null when the producer has neither a node document nor GPU inventory.
 */
export function liveNodeSnapshotOf(c: ProducerConnection, closed = false): LiveNodeSnapshot | null {
    const identityInst = trimNonEmpty(c.identity?.instance_id);
    const node = c.node && instanceMatches(c.node.instanceId, identityInst) ? c.node : null;
    const health = c.health && instanceMatches(c.health.instanceId, identityInst) ? c.health : null;
    const freshHealth = c.healthFresh === true && health !== null ? health : null;
    const hasHealthHardware =
        health !== null &&
        ((health.gpus !== undefined && health.gpus.length > 0) ||
            health.gpuPool != null ||
            health.combinedGpuVramMib != null);
    if (!node && !hasHealthHardware) {
        return null;
    }
    const source: "node" | "health" = node ? "node" : "health";
    const gpus =
        freshHealth?.gpus !== undefined && freshHealth.gpus.length > 0
            ? freshHealth.gpus
            : node
                ? node.gpus
                : (health?.gpus ?? []);
    const gpuPool = freshHealth?.gpuPool ?? node?.gpuPool ?? health?.gpuPool ?? null;
    const combinedGpuVramMib =
        freshHealth?.combinedGpuVramMib ??
        freshHealth?.gpuPool?.combinedGpuVramMib ??
        node?.combinedGpuVramMib ??
        health?.combinedGpuVramMib ??
        gpuPool?.combinedGpuVramMib ??
        null;
    const backends =
        freshHealth && freshHealth.backends.length > 0
            ? freshHealth.backends
            : node && node.backends.length > 0
                ? node.backends
                : (health?.backends ?? []);
    const models =
        freshHealth !== null
            ? freshHealth.models
            : node && node.models.length > 0
                ? node.models
                : (health?.models ?? []);
    const capabilities = node ? node.capabilities : {};
    const availableBackends = backends.filter((b) => b.available !== false).length;

    const nodeId =
        trimNonEmpty(node?.nodeId) ??
        trimNonEmpty(c.identity?.node_id) ??
        hostFallback(c.url);

    return {
        connectionId: c.id,
        producer: trimNonEmpty(c.identity?.name) ?? trimNonEmpty(c.label) ?? hostFallback(c.url),
        nodeId,
        instanceId: trimNonEmpty(node?.instanceId) ?? trimNonEmpty(c.identity?.instance_id),
        platform: trimNonEmpty(node?.platform),
        version: trimNonEmpty(node?.version) ?? trimNonEmpty(c.identity?.version),
        state: closed ? "disconnected" : producerState(c.status),
        synthetic: node?.synthetic === true || c.identity?.synthetic === true,
        source,
        gpus,
        gpuPool,
        combinedGpuVramMib,
        capabilities,
        backends,
        models,
        modelCount: models.length,
        availableBackends,
        totalBackends: backends.length,
    };
}

/** Returns the active live node snapshots tracked for a SessionStore (empty when offline). */
export function liveNodesForStore(store: object): readonly LiveNodeSnapshot[] {
    return liveNodesByStore.get(store) ?? [];
}

interface RememberedInput {
    url: string;
    transport: TransportPreference;
    label?: string;
    sameOriginOnly?: boolean;
}

export type TeardownDiagnosticCategory = "none" | "teardown_failed";

export interface LiveTeardownDiagnostic {
    readonly generation: number;
    readonly category: TeardownDiagnosticCategory;
}

export interface LiveCoalescerDiagnostic {
    readonly paintMask: number;
    readonly mountedMask: number;
    readonly dirtyPanels: string[];
    readonly pendingCount: number;
    readonly generation: number;
}

export interface LiveDirectDiagnosticStatus {
    readonly active: boolean;
    readonly generation: number;
    readonly appended: number;
    readonly rejected: number;
    readonly url: string | null;
}

export interface LiveDirectDiagnosticOptions extends Omit<CoalescedLiveSessionOptions, "onAppend"> {
    /** Opt in to frame-coalesced diagnostic publication. Direct ingest remains the default. */
    coalesceFrames?: boolean;
    maxLiveEvents?: number;
    maxLiveBytes?: number;
}

export interface LiveControllerHooks {
    onAppend(): void;
    onBeforeAddProducer(): void;
    onEditFill(input: { url: string; transport: TransportPreference }, focus: "url" | "token"): void;
    onRender(): void;
    onQueueRender(): void;
    /** Notified whenever the connected producer URL set changes (connect, failure, closure, session replacement). */
    onConnectedUrlsChange?(urls: readonly string[]): void;
    /** Optional sink for async producer teardown/connect errors so faulted transports never reject unhandled. */
    onTeardownError?(message: string, error: unknown): void;
    /** Optional bounded generation-keyed teardown diagnostic (no raw transport text or connection IDs). */
    onTeardownDiagnostic?(diagnostic: LiveTeardownDiagnostic): void;
    /** Optional non-scheduling coalescer paint-mask diagnostic callback. */
    onCoalescerDiagnostic?(diagnostic: LiveCoalescerDiagnostic | null): void;
}

export class LiveController {
    private readonly store: SessionStore;
    private readonly manager: LiveConnectionManager;
    private readonly hooks: LiveControllerHooks;
    private activeConnections: ProducerConnection[] = [];
    /** Producers the user disconnected: kept as cards with their final counters. */
    private readonly closed = new Map<string, ProducerConnection>();
    /** URL/transport/label per connection id (never the token), for Reconnect and Edit. */
    private readonly inputs = new Map<string, RememberedInput>();
    /** Query-supplied ?connect= / ?ws= URLs outside the local Sonder allowlist awaiting confirmation. */
    private pendingQueryConnects: string[] = [];
    private pendingConnectStamp = "";
    /** Bumped by every addProducer: an afterLiveStopped that began earlier must not load over the new producer. */
    private connectEpoch = 0;
    /** Card model per connection id with a version that moves only when the model's content does (R-12). */
    private readonly cardVersions = new Map<string, { model: ProducerCardModel; version: number }>();
    /** Most recent async teardown/connect rejection message, surfaced cleanly instead of throwing unhandled. */
    private teardownError: string | null = null;
    private controllerGeneration = 0;
    private teardownOpSeq = 0;
    private teardownDiagnostic: LiveTeardownDiagnostic = { generation: 0, category: "none" };
    private directDiagnosticSession: {
        store: SessionStore;
        client: ReturnType<typeof connectLiveSession>;
        coalesced: CoalescedLiveSessionHandle | null;
        generation: number;
        url: string;
    } | null = null;
    private directDiagnosticSeq = 0;
    private directDiagnosticCounts: LiveDirectDiagnosticStatus = {
        active: false,
        generation: 0,
        appended: 0,
        rejected: 0,
        url: null,
    };

    constructor(store: SessionStore, hooks: LiveControllerHooks) {
        this.store = store;
        this.hooks = hooks;
        this.manager = new LiveConnectionManager(store, {
            onAppend: () => this.hooks.onAppend(),
            coalesceFrames: true,
        });
    }

    /** Non-scheduling snapshot of the shared coalescer's `currentPaintMask` and pending counts. */
    coalescerDiagnostics(): LiveCoalescerDiagnostic | null {
        return this.manager.coalescerDiagnostics();
    }

    private emitCoalescerDiagnostic(): void {
        this.hooks.onCoalescerDiagnostic?.(this.coalescerDiagnostics());
    }

    /**
     * Starts an isolated diagnostic store on the renderer thread. The controller
     * owns its client and optional coalesced handle until stop or replacement.
     */
    startDirectDiagnosticSession(options: LiveDirectDiagnosticOptions): LiveDirectDiagnosticStatus {
        void this.stopDirectDiagnosticSession().catch(() => undefined);
        const mySeq = ++this.directDiagnosticSeq;
        const { maxLiveEvents, maxLiveBytes, coalesceFrames = false, onStatus, onCritical, ...sessionOptions } = options;
        const diagStore = new SessionStore({
            ...(maxLiveEvents !== undefined ? { maxLiveEvents } : {}),
            ...(maxLiveBytes !== undefined ? { maxLiveBytes } : {}),
        });
        const safeUrl = redactUrlSecrets(options.url);
        let boundGeneration = -1;
        const isCurrent = (): boolean =>
            mySeq === this.directDiagnosticSeq &&
            (boundGeneration < 0 || diagStore.generation === boundGeneration);
        const notifyStatus: NonNullable<CoalescedLiveSessionOptions["onStatus"]> = (status) => {
            if (isCurrent()) {
                try {
                    onStatus?.(status);
                } catch {
                    // Preserve LiveIngestClient's isolation of faulty diagnostic listeners.
                }
            }
        };
        const notifyCritical: NonNullable<CoalescedLiveSessionOptions["onCritical"]> = (kind, detail) => {
            if (isCurrent()) {
                try {
                    onCritical?.(kind, detail);
                } catch {
                    // Diagnostic observers cannot interrupt ingestion or lifecycle cleanup.
                }
            }
        };
        const liveOptions: CoalescedLiveSessionOptions = {
            ...sessionOptions,
            onCritical: (kind, detail) => {
                if (!onCritical) {
                    return;
                }
                if (boundGeneration < 0) {
                    // A startup observer may stop or replace this owner once it is assigned.
                    queueMicrotask(() => {
                        if (this.directDiagnosticSession?.store === diagStore) {
                            notifyCritical(kind, detail);
                        }
                    });
                    return;
                }
                notifyCritical(kind, detail);
            },
            onStatus: (status) => {
                if (boundGeneration < 0) {
                    // Startup can notify synchronously before the owned session is assigned.
                    queueMicrotask(() => {
                        if (this.directDiagnosticSession?.store === diagStore) {
                            notifyStatus(status);
                        }
                    });
                    return;
                }
                notifyStatus(status);
            },
            onAppend: (store) => {
                if (isCurrent() && this.directDiagnosticSession?.store === store) {
                    this.directDiagnosticCounts = {
                        active: true,
                        generation: store.generation,
                        appended: store.eventCount,
                        rejected: store.rejected.length,
                        url: safeUrl,
                    };
                }
            },
        };
        const coalesced = coalesceFrames ? connectCoalescedLiveSession(diagStore, liveOptions) : null;
        const client = coalesced?.client ?? connectLiveSession(diagStore, liveOptions);
        boundGeneration = diagStore.generation;
        this.directDiagnosticSession = { store: diagStore, client, coalesced, generation: boundGeneration, url: safeUrl };
        this.directDiagnosticCounts = {
            active: true,
            generation: boundGeneration,
            appended: diagStore.eventCount,
            rejected: diagStore.rejected.length,
            url: safeUrl,
        };
        return this.directDiagnosticStatus;
    }

    /** Flushes the owned diagnostic session before freezing its final bounded counters. */
    async stopDirectDiagnosticSession(): Promise<LiveDirectDiagnosticStatus> {
        const session = this.directDiagnosticSession;
        if (!session) {
            return this.directDiagnosticStatus;
        }
        const mySeq = ++this.directDiagnosticSeq;
        const controllerGeneration = this.controllerGeneration;
        this.directDiagnosticSession = null;
        this.directDiagnosticCounts = {
            active: false,
            generation: session.generation,
            appended: session.store.eventCount,
            rejected: session.store.rejected.length,
            url: session.url,
        };
        try {
            if (session.coalesced) {
                try {
                    await session.coalesced.flushBeforeReadAsync();
                } finally {
                    // close() releases the frame owner and stops its client exactly once.
                    session.coalesced.close();
                }
            } else {
                await session.client.stop();
            }
        } catch (error: unknown) {
            if (mySeq === this.directDiagnosticSeq && session.store.generation === session.generation) {
                this.recordTeardownError("stopDirectDiagnosticSession", error, controllerGeneration);
            }
            throw error;
        } finally {
            if (mySeq === this.directDiagnosticSeq && session.store.generation === session.generation) {
                this.directDiagnosticCounts = {
                    active: false,
                    generation: session.generation,
                    appended: session.store.eventCount,
                    rejected: session.store.rejected.length,
                    url: session.url,
                };
            }
        }
        return this.directDiagnosticStatus;
    }

    /** Bounded read-only status counters for the direct-ingest diagnostic session. */
    get directDiagnosticStatus(): LiveDirectDiagnosticStatus {
        const session = this.directDiagnosticSession;
        if (session) {
            return {
                active: true,
                generation: session.generation,
                appended: session.store.eventCount,
                rejected: session.store.rejected.length,
                url: session.url,
            };
        }
        return this.directDiagnosticCounts;
    }

    /** Registers a live panel repaint callback on the shared coalesced sink owner. */
    mountPanel(bit: number, paint: (now: number) => void): void {
        this.manager.mountPanel?.(bit, paint);
        this.emitCoalescerDiagnostic();
    }

    /** Unregisters a live panel repaint callback so removed panels clear state and never fire post-unmount. */
    unmountPanel(bit: number): void {
        this.manager.unmountPanel?.(bit);
        this.emitCoalescerDiagnostic();
    }

    /** Flushes any queued live coalescer events synchronously before cursor/export/state reads. */
    flushBeforeRead(): void {
        this.manager.flushBeforeRead?.();
        this.emitCoalescerDiagnostic();
    }

    /** Awaits every owned live client's in-flight flush, then flushes the shared coalescer into the store. */
    async flushBeforeReadAsync(): Promise<void> {
        if (this.manager.flushBeforeReadAsync) {
            await this.manager.flushBeforeReadAsync();
            this.emitCoalescerDiagnostic();
            return;
        }
        this.manager.flushBeforeRead?.();
        this.emitCoalescerDiagnostic();
    }

    /** URLs of active connections that count as connected (neither failed nor closed). */
    connectedUrls(): string[] {
        return connectedProducerUrls(this.activeConnections);
    }

    private emitConnectedUrls(): void {
        this.hooks.onConnectedUrlsChange?.(this.connectedUrls());
    }

    get connections(): readonly ProducerConnection[] {
        return this.activeConnections;
    }

    get closedCount(): number {
        return this.closed.size;
    }

    get lastTeardownError(): string | null {
        return this.teardownError;
    }

    /** Bounded generation-keyed teardown troubleshooting category (`none` | `teardown_failed`). */
    get teardownStatus(): LiveTeardownDiagnostic {
        return this.teardownDiagnostic;
    }

    /** Advances controller generation and clears any stale teardown diagnostic (e.g. on session reset). */
    resetTeardownDiagnostic(): void {
        this.controllerGeneration += 1;
        this.teardownError = null;
        void this.stopDirectDiagnosticSession().catch(() => undefined);
        this.publishTeardownDiagnostic(this.controllerGeneration, "none");
        this.emitCoalescerDiagnostic();
    }

    private publishTeardownDiagnostic(generation: number, category: TeardownDiagnosticCategory): void {
        if (generation !== this.controllerGeneration) {
            return;
        }
        this.teardownDiagnostic = { generation, category };
        this.hooks.onTeardownDiagnostic?.(this.teardownDiagnostic);
    }

    private settleTeardownOutcome(generation: number, op: number, failed: boolean): void {
        if (generation !== this.controllerGeneration) {
            return;
        }
        if (!failed && op === this.teardownOpSeq) {
            this.teardownError = null;
        }
        // Read `lastTeardownError` at outcome boundary to project a bounded category with no raw transport strings.
        const category: TeardownDiagnosticCategory = this.lastTeardownError !== null ? "teardown_failed" : "none";
        this.publishTeardownDiagnostic(generation, category);
    }

    private recordTeardownError(
        action: string,
        error: unknown,
        generation: number = this.controllerGeneration,
        isTeardown = true,
    ): string {
        const detail = error instanceof Error ? error.message : String(error);
        const message = `${action} failed: ${detail}`;
        if (generation === this.controllerGeneration) {
            this.teardownError = message;
            if (isTeardown) {
                this.publishTeardownDiagnostic(generation, "teardown_failed");
            }
            this.hooks.onTeardownError?.(message, error);
        }
        return message;
    }

    hasAny(): boolean {
        return this.activeConnections.length > 0 || this.closed.size > 0;
    }

    subscribe(): void {
        this.manager.subscribe((connections) => {
            this.activeConnections = [...connections];
            this.syncStoreNodes();
            this.emitConnectedUrls();
            this.hooks.onQueueRender();
        });
    }

    private syncStoreNodes(): void {
        liveNodesByStore.set(this.store, this.nodeSnapshots());
    }

    setPendingQueryConnects(urls: readonly string[]): void {
        this.pendingQueryConnects = [...urls];
    }

    /** Adds a live producer; its events merge into the current live session. */
    addProducer(input: ProducerEndpointInput): void {
        this.hooks.onBeforeAddProducer();
        this.connectEpoch += 1;
        const remembered: RememberedInput = {
            url: input.url,
            transport: input.transport ?? "auto",
            ...(input.label ? { label: input.label } : {}),
            ...(input.sameOriginOnly ? { sameOriginOnly: true } : {}),
        };
        const generation = this.controllerGeneration;
        let adding: Promise<ProducerConnection>;
        try {
            adding = Promise.resolve(this.manager.add(input));
        } catch (error: unknown) {
            this.recordTeardownError("addProducer", error, generation, false);
            this.hooks.onQueueRender();
            this.hooks.onRender();
            return;
        }
        void adding
            .then((connection) => {
                const live = new Set(this.manager.list().map((c) => c.id));
                for (const id of this.inputs.keys()) {
                    if (!live.has(id) && !this.closed.has(id)) {
                        this.inputs.delete(id);
                    }
                }
                // Removed while it connected (a disconnect-all, or Remove): nothing will ever delete this entry later.
                if (live.has(connection.id)) {
                    this.inputs.set(connection.id, remembered);
                }
                this.hooks.onQueueRender();
            })
            .catch((error: unknown) => {
                this.recordTeardownError("addProducer", error, generation, false);
                this.hooks.onQueueRender();
            });
        this.hooks.onRender();
    }

    connectProducers(inputs: readonly ProducerEndpointInput[]): void {
        for (const input of inputs) {
            this.addProducer(input);
        }
    }

    async disconnectProducer(id: string): Promise<void> {
        const generation = this.controllerGeneration;
        const op = ++this.teardownOpSeq;
        let failed = false;
        const connection = this.activeConnections.find((c) => c.id === id);
        if (connection) {
            this.closed.set(id, { ...connection, status: { ...connection.status, state: "closed", retryInMs: null } });
        }
        try {
            const final = await this.manager.remove(id);
            if (final) {
                this.closed.set(id, { ...final, status: { ...final.status, state: "closed", retryInMs: null } });
            }
        } catch (error: unknown) {
            failed = true;
            const message = this.recordTeardownError(`disconnectProducer(${id})`, error, generation, true);
            const existing = this.closed.get(id) ?? connection;
            if (existing) {
                this.closed.set(id, {
                    ...existing,
                    status: {
                        ...existing.status,
                        state: "closed",
                        retryInMs: null,
                        lastError: existing.status.lastError ?? message,
                    },
                });
            }
        } finally {
            this.settleTeardownOutcome(generation, op, failed);
            this.activeConnections = this.activeConnections.filter((c) => c.id !== id);
            this.syncStoreNodes();
            this.emitConnectedUrls();
            this.hooks.onRender();
        }
    }

    reconnectProducer(id: string): void {
        const connection = this.closed.get(id);
        this.closed.delete(id);
        if (!connection) {
            return;
        }
        const input = this.inputs.get(id) ?? { url: connection.url, transport: "auto" as const };
        // The card is replaced by a new connection with a new id.
        this.inputs.delete(id);
        this.addProducer({
            url: input.url,
            transport: input.transport,
            ...(connection.label ? { label: connection.label } : {}),
            ...(input.sameOriginOnly ? { sameOriginOnly: true } : {}),
        });
    }

    editProducer(id: string): void {
        const connection = this.closed.get(id) ?? this.activeConnections.find((c) => c.id === id);
        if (!connection) {
            return;
        }
        const input = this.inputs.get(id) ?? { url: connection.url, transport: "auto" as const };
        const needsToken = connection.hasToken || /token/i.test(connection.status.lastError ?? "");
        this.hooks.onEditFill({ url: redactUrlSecrets(input.url), transport: input.transport }, needsToken ? "token" : "url");
        void this.removeProducer(id);
    }

    async removeProducer(id: string): Promise<void> {
        this.inputs.delete(id);
        if (this.closed.delete(id)) {
            this.inputs.delete(id);
            this.hooks.onRender();
            return;
        }
        const generation = this.controllerGeneration;
        const op = ++this.teardownOpSeq;
        let failed = false;
        try {
            await this.manager.remove(id);
        } catch (error: unknown) {
            failed = true;
            this.recordTeardownError(`removeProducer(${id})`, error, generation, true);
        } finally {
            this.settleTeardownOutcome(generation, op, failed);
            this.activeConnections = this.activeConnections.filter((c) => c.id !== id);
            this.syncStoreNodes();
            this.emitConnectedUrls();
            this.hooks.onRender();
        }
    }

    /**
     * Runs `load` once every live stream has stopped and flushed (so none appends into the new source).
     * If a producer is added while the streams are stopping, that later Connect wins: `load` is not run
     * (it would replace a store the new producer is appending to) and `abandoned` runs instead.
     * A failing disconnect does not leave the caller hanging: it logs/records the error via `.catch(...)`
     * and settles like a successful one.
     */
    /** Re-binds active live producer sinks after a live-preserving store reset. */
    rebindLiveGeneration(): void {
        this.manager.flushBeforeRead?.();
        this.manager.rebindLiveGeneration?.();
    }

    afterLiveStopped(load: () => void, abandoned?: () => void): void {
        this.manager.flushBeforeRead?.();
        this.closed.clear();
        this.inputs.clear();
        liveNodesByStore.set(this.store, []);
        this.controllerGeneration += 1;
        this.teardownError = null;
        this.publishTeardownDiagnostic(this.controllerGeneration, "none");
        void this.stopDirectDiagnosticSession().catch(() => undefined);
        if (this.manager.list().length === 0 && !(this.manager.hasPendingShutdowns?.() ?? false)) {
            this.activeConnections = [];
            this.emitConnectedUrls();
            load();
            return;
        }
        const epoch = this.connectEpoch;
        const generation = this.controllerGeneration;
        const op = ++this.teardownOpSeq;
        let failed = false;
        const settle = (): void => {
            this.settleTeardownOutcome(generation, op, failed);
            this.activeConnections = [...this.manager.list()];
            this.syncStoreNodes();
            this.emitConnectedUrls();
            if (epoch !== this.connectEpoch) {
                abandoned?.();
                return;
            }
            load();
        };
        let stopping: Promise<void>;
        try {
            stopping = Promise.resolve(this.manager.disconnectAll()).catch((error: unknown) => {
                failed = true;
                this.recordTeardownError("disconnectAll", error, generation, true);
            });
        } catch (error: unknown) {
            failed = true;
            this.recordTeardownError("disconnectAll", error, generation, true);
            stopping = Promise.resolve();
        }
        void stopping.then(settle);
    }

    confirmPendingQueryConnects(): void {
        const urls = this.pendingQueryConnects;
        this.pendingQueryConnects = [];
        if (urls.length > 0) {
            this.connectProducers(urls.map((url) => ({ url })));
        }
        this.hooks.onRender();
    }

    dismissPendingQueryConnects(): void {
        this.pendingQueryConnects = [];
        this.hooks.onRender();
    }

    producerCardModels(): ProducerCardModel[] {
        const models = [...this.activeConnections.map((c) => producerCardModel(c)), ...[...this.closed.values()].map((c) => producerCardModel(c, true))];
        const seen = new Set<string>();
        for (const m of models) {
            seen.add(m.id);
            const known = this.cardVersions.get(m.id);
            if (known && sameCardModel(known.model, m)) {
                m.cardVersion = known.version;
            } else {
                m.cardVersion = (known?.version ?? 0) + 1;
                this.cardVersions.set(m.id, { model: m, version: m.cardVersion });
            }
        }
        for (const id of this.cardVersions.keys()) {
            if (!seen.has(id)) {
                this.cardVersions.delete(id);
            }
        }
        return models.sort((a, b) => Number(a.id.replace(/\D+/g, "")) - Number(b.id.replace(/\D+/g, "")));
    }

    /** Health backends per producer instance (live connections that fetched their health link). */
    healthByInstance(): {
        map: Map<string, readonly HealthBackend[]>;
        levels: Map<string, string>;
        schedulers: Map<string, HealthScheduler>;
        stamp: string;
    } {
        const map = new Map<string, readonly HealthBackend[]>();
        const levels = new Map<string, string>();
        const schedulers = new Map<string, HealthScheduler>();
        for (const c of this.activeConnections) {
            const instance = trimNonEmpty(c.identity?.instance_id);
            const healthOk = instance !== null && c.health !== null && instanceMatches(c.health.instanceId, instance);
            if (healthOk) {
                map.set(instance, c.health!.backends);
                // Only a fresh snapshot reaches derive; freshness is in the stamp, so a flip re-renders an idle view.
                const fresh = freshScheduler(c);
                if (fresh) {
                    schedulers.set(instance, fresh);
                }
            }
            const discoveryOk = instance !== null && c.discovery !== null && instanceMatches(c.discovery.producer.instance_id, instance);
            const declared = (discoveryOk ? c.discovery!.sampling_level : null) ?? (healthOk ? c.health!.telemetryLevel : null) ?? null;
            if (instance && declared) {
                levels.set(instance, declared);
            }
        }
        const stamp = [...map.entries()]
            .map(([k, v]) => {
                const parts = v.map((b) => {
                    const d = b.runtime?.diagnostics;
                    const diagKey = d
                        ? [
                              d.fusedQ4CpuMoeSwiglu
                                  ? `f:${d.fusedQ4CpuMoeSwiglu.requested}/${d.fusedQ4CpuMoeSwiglu.effective}/${d.fusedQ4CpuMoeSwiglu.executed}/${d.fusedQ4CpuMoeSwiglu.fallbackReason ?? ""}/${d.fusedQ4CpuMoeSwiglu.executedCount ?? ""}/${d.fusedQ4CpuMoeSwiglu.residentBytes ?? ""}/${d.fusedQ4CpuMoeSwiglu.downHad32 ?? ""}/${d.fusedQ4CpuMoeSwiglu.downEncoding ?? ""}`
                                  : "",
                              d.swaRollback ? `s:${d.swaRollback.rollbackChecks ?? ""}/${d.swaRollback.rollbackRejections ?? ""}` : "",
                              d.batchPlanner
                                  ? `p:${d.batchPlanner.plannedSteps ?? ""}/${d.batchPlanner.observedSteps ?? ""}/${d.batchPlanner.floorBoundSteps ?? ""}/${d.batchPlanner.starvationFloorSteps ?? ""}/${d.batchPlanner.minChunkFloorSteps ?? ""}/${d.batchPlanner.retrySteps ?? ""}/${d.batchPlanner.abortedPlans ?? ""}/${d.batchPlanner.lastPredictedStepMs ?? ""}/${d.batchPlanner.lastObservedStepMs ?? ""}/${d.batchPlanner.lastTargetItlMs ?? ""}/${d.batchPlanner.lastEffectiveBudget ?? ""}/${d.batchPlanner.lastPrefillBudget ?? ""}/${d.batchPlanner.lastUsedCostEstimator ?? ""}/${d.batchPlanner.lastUsedFallbackDefault ?? ""}/${d.batchPlanner.estimatorTotalSamples ?? ""}/${d.batchPlanner.estimatorDecodeSamples ?? ""}/${d.batchPlanner.estimatorMixedSamples ?? ""}/${d.batchPlanner.estimatorLastObservedMs ?? ""}/${d.batchPlanner.estimatorBaseMs ?? ""}/${d.batchPlanner.estimatorMsPerDecodeToken ?? ""}/${d.batchPlanner.estimatorMsPerKvKtoken ?? ""}/${d.batchPlanner.specBatchSuspends ?? ""}/${d.batchPlanner.specPermanentlyDisabled ?? ""}/${d.batchPlanner.specPermanentlyDisabledSlots ?? ""}/${d.batchPlanner.specLowConcurrencySteps ?? ""}/${d.batchPlanner.specReactivationCount ?? ""}/${d.batchPlanner.specLastSuspendReason ?? ""}`
                                  : "",
                              d.cplm
                                  ? `c:${d.cplm.totalTouchedVocab ?? ""}/${d.cplm.maxTouchedVocab ?? ""}/${d.cplm.lastTouchedVocab ?? ""}/${d.cplm.lexReceiptSha256 ?? ""}/${d.cplm.richgateActive ?? ""}/${d.cplm.richgateSchema ?? ""}/${d.cplm.richgateSha256 ?? ""}/${d.cplm.q8ProjectionBytes ?? ""}/${d.cplm.maxPointerKeyBytes ?? ""}/${d.cplm.residentPayloadBytes ?? ""}`
                                  : "",
                              d.moeRoutingTelemetry
                                  ? `m:${d.moeRoutingTelemetry.offloadActive}/${d.moeRoutingTelemetry.totalRoutes ?? ""}/${d.moeRoutingTelemetry.hitRate ?? ""}/${d.moeRoutingTelemetry.transferCount ?? ""}/${d.moeRoutingTelemetry.transferBytes ?? ""}/${d.moeRoutingTelemetry.transferWaitMs ?? ""}/${d.moeRoutingTelemetry.truncated ?? ""}/${d.moeRoutingTelemetry.omittedLayers ?? ""}/${d.moeRoutingTelemetry.omittedExperts ?? ""}`
                                  : "",
                              d.suffixCost
                                  ? `sc:${d.suffixCost.baselineMsPerTok ?? ""}/${d.suffixCost.suffixMsPerTok ?? ""}/${d.suffixCost.baselineSamples}/${d.suffixCost.suffixSamples}/${d.suffixCost.regressionCount}/${d.suffixCost.costPaused}/${d.suffixCost.sessionRingCompactions ?? ""}`
                                  : "",
                              d.concurrentSpecCostGate
                                  ? `csg:${d.concurrentSpecCostGate.plainMsPerTokEma}/${d.concurrentSpecCostGate.specMsPerTokEma}/${d.concurrentSpecCostGate.plainSamples}/${d.concurrentSpecCostGate.specSamples}/${d.concurrentSpecCostGate.regressionTrips}/${d.concurrentSpecCostGate.cooldownRemaining}/${d.concurrentSpecCostGate.regressed}`
                                  : "",
                              d.preemption
                                  ? `pr:${d.preemption.activePreemptions ?? ""}/${d.preemption.preemptionSpills ?? ""}/${d.preemption.preemptionRecomputes ?? ""}/${d.preemption.completedPreemptions ?? ""}/${d.preemption.preemptionBudgetExceeded ?? ""}/${d.preemption.preemptionRequeueLimitHits ?? ""}/${d.preemption.preemptionProtectedBypasses ?? ""}/${d.preemption.lastPreemptionUsedSpill ?? ""}/${d.preemption.lastPreemptionSpillCostUs ?? ""}/${d.preemption.lastPreemptionRecomputeCostUs ?? ""}/${d.preemption.lastVictimAction ?? ""}`
                                  : "",
                          ]
                              .filter(Boolean)
                              .join("&")
                        : "";
                    const rctx = b.runtime?.context;
                    const ctxKey = rctx ? `ctx:${rctx.fittedCtx ?? ""}/${rctx.configuredCtx ?? ""}` : "";
                    const combinedKey = [diagKey, ctxKey].filter(Boolean).join("&");
                    return `${b.name}=${b.capabilities.join("+")}${combinedKey ? `{${combinedKey}}` : ""}`;
                });
                return `${k}:${parts.join(",")}`;
            })
            .join(";");
        const kvStamp = [...schedulers.entries()]
            .map(([k, s]) => {
                const pre = s.counters?.preemptions
                    ? [...s.counters.preemptions.entries()]
                          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                          .map(([r, n]) => `${r}:${n}`)
                          .join(",")
                    : "";
                return `${k}:fresh/${s.active}/${s.kv?.totalBlocks}/${s.kv?.freeBlocks}/${s.kv?.pinnedBlocks}/${pre}`;
            })
            .join(";");
        const healthExtraStamp = this.activeConnections
            .map((c) => {
                const h = c.health;
                if (!h) {
                    return "";
                }
                const inst = trimNonEmpty(c.identity?.instance_id);
                if (!inst || !instanceMatches(h.instanceId, inst)) {
                    return "";
                }
                const kvCap = h.residency?.dynamicKvCapacity;
                const ts = h.taskScheduleSummary;
                const modelCtxStamp = h.models
                    .filter(
                        (m) =>
                            m.configuredCtx !== undefined ||
                            m.fittedCtx !== undefined ||
                            m.contextLength !== undefined ||
                            m.resident !== undefined ||
                            m.promptInjectedToolsReady !== undefined ||
                            m.toolCallingPosture != null,
                    )
                    .map(
                        (m) =>
                            `${m.id}:${m.resident ?? ""}/${m.contextLength ?? ""}/${m.configuredCtx ?? ""}/${m.fittedCtx ?? ""}/${m.promptInjectedToolsReady ?? ""}/${m.toolCallingPosture != null ? `${m.toolCallingPosture.mode}:${m.toolCallingPosture.nativeTools ?? ""}/${m.toolCallingPosture.backendNativeTools ?? ""}/${m.toolCallingPosture.serverPromptInjectedTools ?? ""}/${m.toolCallingPosture.structuredGrammar ?? ""}` : ""}`,
                    )
                    .join(",");
                return [
                    kvCap
                        ? `kv:${kvCap.usedBlocks ?? ""}/${kvCap.totalBlocks ?? ""}/${kvCap.freeBlocks ?? ""}/${kvCap.budgetBytes ?? ""}/${kvCap.overBudgetBlocks ?? ""}/${kvCap.resizeCount ?? ""}`
                        : "",
                    h.devicePolicy ? `dp:${h.devicePolicy}` : "",
                    ts ? `ts:${ts.readyCount}/${ts.blockedCount}/${ts.batchCount}/${ts.maxFanout}/${ts.scheduleDigest}` : "",
                    h.deviceHealth
                        ? `dh:${h.deviceHealth.device}/${h.deviceHealth.healthy}/${h.deviceHealth.faultCount}/${h.deviceHealth.overflowLatched ?? ""}/${h.deviceHealth.reason ?? ""}`
                        : "",
                    modelCtxStamp ? `mc:${modelCtxStamp}` : "",
                ]
                    .filter(Boolean)
                    .join(",");
            })
            .filter(Boolean)
            .join(";");
        return {
            map,
            levels,
            schedulers,
            stamp: `${stamp}|${[...levels.entries()].map(([k, v]) => `${k}=${v}`).join(";")}|${kvStamp}${healthExtraStamp ? `|${healthExtraStamp}` : ""}`,
        };
    }

    /** Active live node hardware & residency snapshots for Overview and live panels. */
    nodeSnapshots(): LiveNodeSnapshot[] {
        const out: LiveNodeSnapshot[] = [];
        for (const c of this.activeConnections) {
            const snap = liveNodeSnapshotOf(c);
            if (snap) {
                out.push(snap);
            }
        }
        return out;
    }

    /** `/v1/sonder/node` snapshots keyed by producer instance id. */
    nodeByInstance(): { map: Map<string, ProducerNode>; stamp: string } {
        const map = new Map<string, ProducerNode>();
        for (const c of this.activeConnections) {
            const identityInst = trimNonEmpty(c.identity?.instance_id);
            if (!c.node) {
                continue;
            }
            const instance = trimNonEmpty(c.node.instanceId);
            if (!instance || (identityInst !== null && instance !== identityInst)) {
                continue;
            }
            map.set(instance, c.node);
        }
        return {
            map,
            stamp: [...map.entries()]
                .map(([k, n]) => {
                    const gpus = n.gpus
                        .map(
                            (g) =>
                                `${g.id}/${g.name}/${g.isIntegratedUma ?? ""}/${g.effectiveVramMib ?? ""}/${g.effectiveFreeVramMib ?? ""}/${g.dedicatedTotalMib ?? ""}/${g.sharedTotalMib ?? ""}/${g.backendHint ?? ""}`,
                        )
                        .join(",");
                    const pool = n.gpuPool
                        ? `${n.gpuPool.discreteGpuCount ?? ""}/${n.gpuPool.integratedUmaGpuCount ?? ""}/${n.gpuPool.combinedGpuVramMib ?? ""}/${n.gpuPool.combinedFreeGpuVramMib ?? ""}/${n.gpuPool.hybridVulkanPoolAvailable ?? ""}/${n.gpuPool.llamaArgDevice ?? ""}/${n.gpuPool.recommendedDevices.join("+")}`
                        : "";
                    const models = n.models.map((m) => `${m.id}@${m.backend ?? ""}`).join(",");
                    const backends = n.backends.map((b) => `${b.name}:${b.available ?? ""}:${b.capabilities.join("+")}`).join(",");
                    const caps = Object.entries(n.capabilities)
                        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                        .map(([ck, cv]) => `${ck}=${cv ? 1 : 0}`)
                        .join(",");
                    const warmup = n.warmup
                        ? `${n.warmup.state}:${n.warmup.attempted ? 1 : 0}:${n.warmup.errorCategory ?? ""}:${n.warmup.targetCount ?? ""}:${n.warmup.targets.join("+")}`
                        : "";
                    const kvCap = n.residency?.dynamicKvCapacity;
                    const kv = kvCap
                        ? `${kvCap.usedBlocks ?? ""}/${kvCap.totalBlocks ?? ""}/${kvCap.freeBlocks ?? ""}/${kvCap.budgetBytes ?? ""}/${kvCap.overBudgetBlocks ?? ""}/${kvCap.resizeCount ?? ""}`
                        : "";
                    const dp = n.devicePolicy ?? "";
                    const ts = n.taskScheduleSummary
                        ? `${n.taskScheduleSummary.readyCount}/${n.taskScheduleSummary.blockedCount}/${n.taskScheduleSummary.batchCount}/${n.taskScheduleSummary.maxFanout}/${n.taskScheduleSummary.scheduleDigest}`
                        : "";
                    const dh = n.deviceHealth
                        ? `${n.deviceHealth.device}/${n.deviceHealth.healthy}/${n.deviceHealth.faultCount}/${n.deviceHealth.overflowLatched ?? ""}/${n.deviceHealth.reason ?? ""}`
                        : "";
                    return `${k}|${n.nodeId ?? ""}|${n.platform ?? ""}|${n.version ?? ""}|${n.synthetic ? 1 : 0}|${n.combinedGpuVramMib ?? ""}|${gpus}|${pool}|${models}|${backends}|${caps}|${warmup}|${kv}|${dp}|${ts}|${dh}`;
                })
                .join(";"),
        };
    }

    describeLiveSource(): string {
        const urls = this.activeConnections.map((c) => redactUrlSecrets(c.url));
        return `live: ${urls.join(", ") || "producers"}`;
    }

    /** Confirmation banner for query-supplied ?connect= / ?ws= endpoints outside the local Sonder allowlist. */
    renderConnectConfirm(): void {
        const stamp = this.pendingQueryConnects.join("\n");
        if (stamp === this.pendingConnectStamp) {
            return;
        }
        this.pendingConnectStamp = stamp;
        const box = byId("connect-confirm");
        const urls = this.pendingQueryConnects;
        if (urls.length === 0) {
            box.hidden = true;
            box.replaceChildren();
            return;
        }
        box.hidden = false;
        const n = urls.length;
        const describeScope = (rawUrl: string): string => {
            try {
                const parsed = new URL(rawUrl);
                return isLoopbackHost(parsed.hostname) ? "non-standard local port" : "remote host";
            } catch {
                return "unparsed URL";
            }
        };
        const confirmBtn = h("button", {
            id: "confirm-connect-btn",
            type: "button",
            class: "primary small",
            text: n === 1 ? "Connect endpoint" : `Connect ${n} endpoints`,
        });
        confirmBtn.addEventListener("click", () => this.confirmPendingQueryConnects());
        const dismissBtn = h("button", {
            id: "dismiss-connect-btn",
            type: "button",
            class: "small",
            text: "Dismiss",
        });
        dismissBtn.addEventListener("click", () => this.dismissPendingQueryConnects());
        box.replaceChildren(
            h("p", {
                class: "connect-confirm-text",
                text: `This link requests connecting to ${n} unallowlisted endpoint${n === 1 ? "" : "s"}. No network request has been sent yet:`,
            }),
            h(
                "ul",
                { class: "connect-confirm-list" },
                ...urls.map((url) =>
                    h(
                        "li",
                        {},
                        h("code", { class: "mono", text: redactUrlSecrets(url) }),
                        h("span", { text: ` (${describeScope(url)})` }),
                    ),
                ),
            ),
            h("div", { class: "connect-confirm-actions" }, confirmBtn, dismissBtn),
        );
    }
}
