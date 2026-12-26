/**
 * Binds a live connection to the viewer's SessionStore through its public
 * API: reset("live", url) once, then batched append()/addRejected().
 */
import { sequenceStreamKey } from "../../query/identity";
import type { RejectedLine } from "../../recording/ndjson";
import type { SessionStore } from "../../replay/session";
import { LiveIngestClient, type LiveIngestOptions, type LiveIngestSink, type LiveIngestStatus, type LiveState } from "./client";
import {
    AdaptiveLiveFrameCoalescer,
    PartialCommitError,
    type AdaptiveLiveFrameCoalescerOptions,
} from "./frameCoalescer";

export interface LiveSessionOptions extends Omit<LiveIngestOptions, "sink"> {
    /** Called after each batch lands in the store (e.g. to re-render). */
    onAppend?: (store: SessionStore) => void;
}

export interface CoalescedLiveSinkOptions {
    /** Current store generation getter (reused by multi-producer owners without resetting). */
    generation?: () => number;
    /** Called once after each coalesced commit lands in the store (e.g. to re-render). */
    onAppend?: (store: SessionStore) => void;
    requestFrame?: AdaptiveLiveFrameCoalescerOptions["requestFrame"];
    cancelFrame?: AdaptiveLiveFrameCoalescerOptions["cancelFrame"];
    onCritical?: AdaptiveLiveFrameCoalescerOptions["onCritical"];
    onCommitError?: AdaptiveLiveFrameCoalescerOptions["onCommitError"];
    onPaintError?: AdaptiveLiveFrameCoalescerOptions["onPaintError"];
    maxBatch?: number;
    maxPendingBytes?: number;
    maxCommitRetries?: number;
    maxPaintRetries?: number;
}

export interface CoalescedLiveSinkHandle {
    readonly coalescer: AdaptiveLiveFrameCoalescer;
    readonly sink: LiveIngestSink;
    /** Enqueues events bound to a specific store generation. */
    enqueueEvents(events: readonly import("../../protocol/events").ObservatoryEvent[], generation?: number): number;
    /** Flushes pending events before forwarding rejected lines and notifying critical state. */
    addRejected(lines: readonly RejectedLine[], generation?: number): void;
    /** Wraps a status callback so connection transitions/reconnects/resume-gaps flush synchronously first. */
    wrapOnStatus(onStatus?: LiveIngestOptions["onStatus"], generation?: () => number): (status: LiveIngestStatus) => void;
    /** Registers a panel repaint callback for one dirty-subsystem bit. */
    mountPanel(bit: number, paint: (now: number) => void): void;
    /** Unregisters a panel repaint callback and clears its dirty/pause/failure state. */
    unmountPanel(bit: number): void;
    flushBeforeRead(): void;
    resetGeneration(generation?: number): number;
    close(): void;
}

export interface CoalescedLiveSessionOptions extends LiveSessionOptions {
    requestFrame?: AdaptiveLiveFrameCoalescerOptions["requestFrame"];
    cancelFrame?: AdaptiveLiveFrameCoalescerOptions["cancelFrame"];
    onCritical?: AdaptiveLiveFrameCoalescerOptions["onCritical"];
    onCommitError?: AdaptiveLiveFrameCoalescerOptions["onCommitError"];
    onPaintError?: AdaptiveLiveFrameCoalescerOptions["onPaintError"];
    maxBatch?: number;
    maxPendingBytes?: number;
    maxCommitRetries?: number;
    maxPaintRetries?: number;
}

export interface CoalescedLiveSessionHandle {
    readonly client: LiveIngestClient;
    readonly coalescer: AdaptiveLiveFrameCoalescer;
    flushBeforeRead(): void;
    flushBeforeReadAsync(): Promise<void>;
    close(): void;
}

function defaultRequestFrame(cb: (now: number) => void): unknown {
    if (typeof globalThis.requestAnimationFrame === "function") {
        return globalThis.requestAnimationFrame(cb);
    }
    const timer = setTimeout(() => cb(Date.now()), 16);
    (timer as { unref?: () => void }).unref?.();
    return timer;
}

function defaultCancelFrame(handle: unknown): void {
    if (typeof globalThis.cancelAnimationFrame === "function") {
        globalThis.cancelAnimationFrame(handle as number);
        return;
    }
    clearTimeout(handle as ReturnType<typeof setTimeout>);
}

/**
 * Existing-store coalescing sink shared by single-session and multi-producer
 * live owners. Never resets `store`; preserves exact singleton retention and
 * watermark semantics while bounding `highSequence` to retained streams and
 * flushing synchronously before connection/resume-gap status transitions.
 */
export function createCoalescedLiveSink(
    store: SessionStore,
    options: CoalescedLiveSinkOptions = {},
): CoalescedLiveSinkHandle {
    const readGen = options.generation ?? (() => store.generation);
    let boundGeneration = readGen();
    const isActive = (gen = boundGeneration): boolean =>
        store.source === "live" && store.generation === gen;

    const coalescer = new AdaptiveLiveFrameCoalescer({
        initialGeneration: boundGeneration,
        maxBatch: options.maxBatch,
        maxPendingBytes: options.maxPendingBytes,
        maxCommitRetries: options.maxCommitRetries,
        maxPaintRetries: options.maxPaintRetries,
        sequenceKey: sequenceStreamKey,
        retainedSequenceHighs: () => store.retainedSequenceHighs(),
        requestFrame: options.requestFrame ?? defaultRequestFrame,
        cancelFrame: options.cancelFrame ?? defaultCancelFrame,
        onCommitError: options.onCommitError,
        onPaintError: options.onPaintError,
        onCritical: (kind, detail) => {
            if (!isActive()) {
                return;
            }
            options.onCritical?.(kind, detail);
        },
        wouldCrossRetention: (pendingCount, pendingBytes) =>
            store.eventCount + pendingCount > store.maxLiveEvents ||
            store.retainedBytes + pendingBytes > store.maxLiveBytes,
        append: (batch) => {
            if (!isActive()) {
                return;
            }
            const beforeDropped = store.droppedByRetention;
            const beforeDuplicates = store.duplicates;
            let applied = 0;
            try {
                for (const event of batch) {
                    store.append([event]);
                    applied += 1;
                }
            } catch (error) {
                const dropped = store.droppedByRetention - beforeDropped;
                const rejected = store.duplicates - beforeDuplicates;
                if (applied > 0) {
                    try {
                        options.onAppend?.(store);
                    } catch {
                        // Preserve the original partial store commit error as primary.
                    }
                }
                throw new PartialCommitError(applied, error, dropped, rejected);
            }
            const dropped = store.droppedByRetention - beforeDropped;
            const rejected = store.duplicates - beforeDuplicates;
            try {
                options.onAppend?.(store);
            } catch (error) {
                throw new PartialCommitError(applied, error, dropped, rejected);
            }
            return { dropped, rejected, applied };
        },
    });

    const enqueueEvents: CoalescedLiveSinkHandle["enqueueEvents"] = (events, generation = boundGeneration) => {
        if (!isActive(generation)) {
            return 0;
        }
        let accepted = 0;
        for (const event of events) {
            if (coalescer.enqueue(event, generation)) {
                accepted += 1;
            }
        }
        return accepted;
    };

    const addRejected: CoalescedLiveSinkHandle["addRejected"] = (lines, generation = boundGeneration) => {
        if (!isActive(generation)) {
            return;
        }
        coalescer.flushBeforeRead();
        store.addRejected(lines);
        coalescer.critical("rejected-lines", lines.length);
    };

    const wrapOnStatus: CoalescedLiveSinkHandle["wrapOnStatus"] = (onStatus, genFn = readGen) => {
        let prevState: LiveState = "idle";
        let prevReconnects = 0;
        let prevResumeGaps = 0;
        let prevServerDropped = 0;
        return (status: LiveIngestStatus) => {
            const gen = genFn();
            if (isActive(gen)) {
                const stateChanged = status.state !== prevState;
                const reconnected = status.reconnects !== prevReconnects;
                const resumeGaps = status.resumeGaps ?? 0;
                const serverDropped = status.serverDropped ?? 0;
                const resumeGapChanged = resumeGaps !== prevResumeGaps;
                const serverDroppedChanged = serverDropped !== prevServerDropped;
                prevState = status.state;
                prevReconnects = status.reconnects;
                prevResumeGaps = resumeGaps;
                prevServerDropped = serverDropped;
                if (stateChanged || reconnected || resumeGapChanged || serverDroppedChanged) {
                    const kind = resumeGapChanged
                        ? "resume-gap"
                        : reconnected
                          ? "reconnect"
                          : serverDroppedChanged && !stateChanged
                            ? "server-dropped"
                            : `status:${status.state}`;
                    coalescer.critical(kind, {
                        state: status.state,
                        reconnects: status.reconnects,
                        resumeGaps,
                        serverDropped,
                    });
                }
            }
            onStatus?.(status);
        };
    };

    const resetGeneration = (nextGeneration?: number): number => {
        const target = nextGeneration ?? readGen();
        boundGeneration = target;
        const internal = coalescer.resetGeneration();
        coalescer.generation = target;
        return nextGeneration !== undefined ? target : internal;
    };

    const sink: LiveIngestSink = {
        get generation() {
            return boundGeneration;
        },
        append: (events) => {
            enqueueEvents(events, boundGeneration);
        },
        addRejected: (lines) => {
            addRejected(lines, boundGeneration);
        },
    };

    return {
        coalescer,
        sink,
        enqueueEvents,
        addRejected,
        wrapOnStatus,
        mountPanel: (bit, paint) => coalescer.mount(bit, paint),
        unmountPanel: (bit) => coalescer.unmount(bit),
        flushBeforeRead: () => coalescer.flushBeforeRead(),
        resetGeneration,
        close: () => coalescer.close(),
    };
}

/** Resets `store` to a live source and starts streaming into it. */
export function connectLiveSession(store: SessionStore, options: LiveSessionOptions): LiveIngestClient {
    const { onAppend, ...rest } = options;
    store.reset("live", options.url);
    const generation = store.generation;
    const client = new LiveIngestClient({
        ...rest,
        sink: {
            append: (events) => {
                if (store.source !== "live" || store.generation !== generation) {
                    return;
                }
                store.append(events);
                onAppend?.(store);
            },
            addRejected: (lines) => {
                if (store.source !== "live" || store.generation !== generation) {
                    return;
                }
                store.addRejected(lines);
            },
        },
    });
    client.start();
    return client;
}

/**
 * Connects a live session through `AdaptiveLiveFrameCoalescer`, applying each
 * queued arrival unit sequentially to preserve exact singleton retention and
 * watermark semantics while coalescing subscriber/UI publications per frame.
 */
export function connectCoalescedLiveSession(
    store: SessionStore,
    options: CoalescedLiveSessionOptions,
): CoalescedLiveSessionHandle {
    const {
        onAppend,
        onStatus,
        requestFrame,
        cancelFrame,
        onCritical,
        onCommitError,
        onPaintError,
        maxBatch,
        maxPendingBytes,
        maxCommitRetries,
        maxPaintRetries,
        ...rest
    } = options;
    store.reset("live", options.url);
    const generation = store.generation;
    const handle = createCoalescedLiveSink(store, {
        generation: () => generation,
        onAppend,
        requestFrame,
        cancelFrame,
        onCritical,
        onCommitError,
        onPaintError,
        maxBatch,
        maxPendingBytes,
        maxCommitRetries,
        maxPaintRetries,
    });
    const client = new LiveIngestClient({
        ...rest,
        onStatus: handle.wrapOnStatus(onStatus, () => generation),
        sink: handle.sink,
    });
    client.start();
    return {
        client,
        coalescer: handle.coalescer,
        flushBeforeRead: () => {
            client.drainBufferedSync();
            handle.flushBeforeRead();
        },
        flushBeforeReadAsync: async () => {
            await client.flush();
            handle.flushBeforeRead();
        },
        close: () => {
            try {
                handle.close();
            } finally {
                void client.stop();
            }
        },
    };
}
