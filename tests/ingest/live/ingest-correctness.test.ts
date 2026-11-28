import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveIngestClient, type LiveIngestOptions, type LiveIngestStatus } from "../../../src/ingest/live/client";
import { MAX_LINE_CHARS } from "../../../src/ingest/live/sse";
import type { ObservatoryEvent } from "../../../src/protocol/events";
import type { WebSocketLike } from "../../../src/transport/live";
import { makeEvent } from "../../helpers";

/**
 * Ingest correctness batch (ING-3, ING-5, ING-8, report item 18). All drive
 * the client over a fake WebSocket with fake timers so no real network or
 * wall-clock waiting is involved.
 */
class Sock implements WebSocketLike {
    readyState = 0;
    onopen: WebSocketLike["onopen"] = null;
    onclose: WebSocketLike["onclose"] = null;
    onerror: WebSocketLike["onerror"] = null;
    onmessage: WebSocketLike["onmessage"] = null;
    closeCalls = 0;
    close(): void {
        this.closeCalls += 1;
        this.readyState = 3;
    }
    open(): void {
        this.readyState = 1;
        this.onopen?.({});
    }
    send(event: ObservatoryEvent): void {
        this.onmessage?.({ data: JSON.stringify(event) });
    }
    drop(): void {
        this.readyState = 3;
        this.onclose?.({ code: 1006, reason: "gone" });
    }
}

const clients: LiveIngestClient[] = [];

function make(extra: Partial<LiveIngestOptions> = {}) {
    const sockets: Sock[] = [];
    const client = new LiveIngestClient({
        url: "ws://127.0.0.1:8765/ws",
        discover: false,
        reconnect: true,
        flushIntervalMs: 1,
        backoff: { initialMs: 10, maxMs: 10, jitter: 0 },
        webSocketFactory: () => {
            const s = new Sock();
            sockets.push(s);
            return s;
        },
        sink: { append: () => undefined },
        ...extra,
    });
    clients.push(client);
    return { client, sockets };
}

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(async () => {
    for (const c of clients.splice(0)) {
        void c.stop().catch(() => undefined);
    }
    await vi.runOnlyPendingTimersAsync().catch(() => undefined);
    vi.useRealTimers();
});

describe("ING-3: limit violations are per connection", () => {
    it("does not disconnect a producer whose violations are spread across reconnects", async () => {
        const { client, sockets } = make({ maxLimitViolations: 2 });
        client.start();
        sockets[0]!.open();
        sockets[0]!.onmessage?.({ data: "x".repeat(MAX_LINE_CHARS + 1) });
        expect(client.status.state).toBe("open");
        sockets[0]!.drop();
        await vi.advanceTimersByTimeAsync(1000);
        expect(sockets).toHaveLength(2);
        sockets[1]!.open();
        // One violation on this connection: below the cap of 2.
        sockets[1]!.onmessage?.({ data: "x".repeat(MAX_LINE_CHARS + 1) });
        expect(client.status.state).toBe("open");
        expect(client.status.lastError).toBeNull();
    });

    it("still disconnects a producer that reaches the cap within one connection", () => {
        const { client, sockets } = make({ maxLimitViolations: 2 });
        client.start();
        sockets[0]!.open();
        sockets[0]!.onmessage?.({ data: "x".repeat(MAX_LINE_CHARS + 1) });
        sockets[0]!.onmessage?.({ data: "x".repeat(MAX_LINE_CHARS + 1) });
        expect(client.status.state).toBe("failed");
    });
});

describe("ING-5: idle watchdog and connect timeout", () => {
    it("abandons a half-open connection that stops delivering anything", async () => {
        const { client, sockets } = make();
        client.start();
        sockets[0]!.open();
        expect(client.status.state).toBe("open");
        // No frames, no close event: 3 minutes is well past 3x a 15 s keepalive.
        await vi.advanceTimersByTimeAsync(180_000);
        expect(sockets[0]!.closeCalls).toBeGreaterThan(0);
        expect(client.status.state).not.toBe("open");
        expect(sockets.length).toBeGreaterThan(1);
    });

    it("keeps a connection open while frames keep arriving", async () => {
        const { client, sockets } = make();
        client.start();
        sockets[0]!.open();
        for (let i = 0; i < 10; i += 1) {
            await vi.advanceTimersByTimeAsync(20_000);
            sockets[0]!.send(makeEvent());
        }
        expect(client.status.state).toBe("open");
        expect(sockets).toHaveLength(1);
    });

    it("gives up on a connection attempt that never opens", async () => {
        const { client, sockets } = make();
        client.start();
        expect(client.status.state).toBe("connecting");
        await vi.advanceTimersByTimeAsync(180_000);
        expect(sockets[0]!.closeCalls).toBeGreaterThan(0);
        expect(sockets.length).toBeGreaterThan(1);
    });
});

describe("ING-8: throwing listeners do not break recovery", () => {
    it("still schedules the retry when a status listener throws on reconnecting", async () => {
        const { client, sockets } = make({
            onStatus: (s: LiveIngestStatus) => {
                if (s.state === "reconnecting" && s.retryInMs !== null) {
                    throw new Error("listener boom");
                }
            },
        });
        client.start();
        sockets[0]!.open();
        try {
            sockets[0]!.drop();
        } catch {
            // the listener's throw may surface through the socket callback
        }
        await vi.advanceTimersByTimeAsync(1000);
        expect(sockets.length).toBeGreaterThan(1);
    });

    it("keeps flushing the rest of the buffer when a listener throws during a flush", async () => {
        const appended: string[] = [];
        let thrown = false;
        const { client, sockets } = make({
            batchSize: 1,
            sink: { append: (b) => void appended.push(...b.map((e) => e.event_id)) },
            onStatus: (s: LiveIngestStatus) => {
                if (s.batches === 1 && !thrown) {
                    thrown = true;
                    throw new Error("listener boom");
                }
            },
        });
        client.start();
        sockets[0]!.open();
        const events = [makeEvent(), makeEvent(), makeEvent()];
        for (const e of events) {
            sockets[0]!.send(e);
        }
        await vi.advanceTimersByTimeAsync(2000).catch(() => undefined);
        expect(thrown).toBe(true);
        expect(appended).toEqual(events.map((e) => e.event_id));
    });
});

describe("report 18: a failed sink.append does not silently lose the batch", () => {
    it("delivers the events once the sink recovers", async () => {
        const delivered: string[] = [];
        let calls = 0;
        const { client, sockets } = make({
            sink: {
                append: (batch) => {
                    calls += 1;
                    if (calls === 1) {
                        throw new Error("disk full");
                    }
                    delivered.push(...batch.map((e) => e.event_id));
                },
            },
        });
        client.start();
        sockets[0]!.open();
        const events = [makeEvent(), makeEvent()];
        for (const e of events) {
            sockets[0]!.send(e);
        }
        await vi.advanceTimersByTimeAsync(2000);
        await client.flush();
        expect(delivered).toEqual(events.map((e) => e.event_id));
        expect(client.status.appended).toBe(2);
    });
});
