/**
 * Binds a live connection to the viewer's SessionStore through its public
 * API: reset("live", url) once, then batched append()/addRejected().
 */
import { sequenceStreamKey } from "../../query/identity";
import type { SessionStore } from "../../replay/session";
import { LiveIngestClient, type LiveIngestOptions } from "./client";
import {
    AdaptiveLiveFrameCoalescer,
    type AdaptiveLiveFrameCoalescerOptions,
} from "./frameCoalescer";

export interface LiveSessionOptions extends Omit<LiveIngestOptions, "sink"> {
    /** Called after each batch lands in the store (e.g. to re-render). */
    onAppend?: (store: SessionStore) => void;
}

export interface CoalescedLiveSessionOptions extends LiveSessionOptions {
    requestFrame?: AdaptiveLiveFrameCoalescerOptions["requestFrame"];
    cancelFrame?: AdaptiveLiveFrameCoalescerOptions["cancelFrame"];
    onCritical?: AdaptiveLiveFrameCoalescerOptions["onCritical"];
    maxBatch?: number;
    maxPendingBytes?: number;
}

export interface CoalescedLiveSessionHandle {
    readonly client: LiveIngestClient;
    readonly coalescer: AdaptiveLiveFrameCoalescer;
    flushBeforeRead(): void;
    close(): void;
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
    const { onAppend, requestFrame, cancelFrame, onCritical, maxBatch, maxPendingBytes, ...rest } = options;
    store.reset("live", options.url);
    const generation = store.generation;
    const coalescer = new AdaptiveLiveFrameCoalescer({
        initialGeneration: generation,
        maxBatch,
        maxPendingBytes,
        sequenceKey: sequenceStreamKey,
        requestFrame:
            requestFrame ??
            ((cb) => globalThis.requestAnimationFrame(cb)),
        cancelFrame:
            cancelFrame ??
            ((handle) => globalThis.cancelAnimationFrame(handle as number)),
        onCritical: (kind, detail) => {
            if (store.source !== "live" || store.generation !== generation) {
                return;
            }
            onCritical?.(kind, detail);
        },
        wouldCrossRetention: (pendingCount, pendingBytes) =>
            store.eventCount + pendingCount > store.maxLiveEvents ||
            store.retainedBytes + pendingBytes > store.maxLiveBytes,
        append: (batch) => {
            if (store.source !== "live" || store.generation !== generation) {
                return;
            }
            const beforeDropped = store.droppedByRetention;
            for (const event of batch) {
                store.append([event]);
            }
            onAppend?.(store);
            return { dropped: store.droppedByRetention - beforeDropped };
        },
    });
    const client = new LiveIngestClient({
        ...rest,
        sink: {
            append: (events) => {
                if (store.source !== "live" || store.generation !== generation) {
                    return;
                }
                for (const event of events) {
                    coalescer.enqueue(event, generation);
                }
            },
            addRejected: (lines) => {
                if (store.source !== "live" || store.generation !== generation) {
                    return;
                }
                coalescer.flushBeforeRead();
                store.addRejected(lines);
                coalescer.critical("rejected-lines", lines.length);
            },
        },
    });
    client.start();
    return {
        client,
        coalescer,
        flushBeforeRead: () => coalescer.flushBeforeRead(),
        close: () => {
            coalescer.close();
            void client.stop();
        },
    };
}
