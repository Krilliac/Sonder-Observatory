/**
 * Deterministic unit tests for LiveController, LiveConnectionManager, and
 * LiveConnection async teardown error handling (Task 1A):
 * disconnecting a faulted WebSocket or aborting a live producer stream must
 * never trigger an unhandled promise rejection or leave session replacement hanging.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveConnectionManager, type ProducerConnection } from "../../src/ingest/live/manager";
import { LiveController, type LiveControllerHooks } from "../../src/renderer/liveController";
import { SessionStore } from "../../src/replay/session";
import { LiveConnection } from "../../src/transport/live";

async function flushMicrotasks(turns = 24): Promise<void> {
    for (let i = 0; i < turns; i += 1) {
        await Promise.resolve();
    }
}

function makeFakeConnection(id: string, url: string): ProducerConnection {
    return {
        id,
        url,
        label: null,
        hasToken: false,
        streamUrl: url,
        discovery: null,
        health: null,
        healthFresh: false,
        node: null,
        identity: null,
        status: {
            state: "open",
            url,
            transport: "websocket",
            loopback: true,
            warning: null,
            attempts: 1,
            reconnects: 0,
            retryInMs: null,
            lastEventId: null,
            resumeRequested: false,
            received: 7,
            appended: 7,
            dropped: 0,
            rejected: 0,
            buffered: 0,
            bufferCapacity: 4096,
            batches: 1,
            lastError: null,
        },
    };
}

describe("LiveController & live transport teardown rejection safety", () => {
    let unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
        unhandled.push(reason);
    };

    beforeEach(() => {
        unhandled = [];
        process.on("unhandledRejection", onUnhandled);
    });

    afterEach(async () => {
        await flushMicrotasks();
        process.off("unhandledRejection", onUnhandled);
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    function makeController(extraHooks: Partial<LiveControllerHooks> = {}) {
        const store = new SessionStore();
        const hooks: LiveControllerHooks = {
            onAppend: vi.fn(),
            onBeforeAddProducer: vi.fn(),
            onEditFill: vi.fn(),
            onRender: vi.fn(),
            onQueueRender: vi.fn(),
            onTeardownError: vi.fn(),
            ...extraHooks,
        };
        const ctrl = new LiveController(store, hooks);
        const manager = (ctrl as unknown as { manager: LiveConnectionManager }).manager;
        return { ctrl, store, hooks, manager };
    }

    it("afterLiveStopped catches async disconnectAll() rejections, records the error, and settles load()", async () => {
        const { ctrl, hooks, manager } = makeController();
        const conn = makeFakeConnection("live-1", "ws://127.0.0.1:17800/v1/telemetry/ws");
        vi.spyOn(manager, "list").mockReturnValue([conn]);
        vi.spyOn(manager, "disconnectAll").mockRejectedValueOnce(new Error("WebSocket teardown reset by peer"));

        const load = vi.fn();
        const abandoned = vi.fn();
        ctrl.afterLiveStopped(load, abandoned);
        await flushMicrotasks();

        expect(unhandled).toEqual([]);
        expect(load).toHaveBeenCalledTimes(1);
        expect(abandoned).not.toHaveBeenCalled();
        expect(ctrl.lastTeardownError).toContain("disconnectAll failed: WebSocket teardown reset by peer");
        expect(hooks.onTeardownError).toHaveBeenCalledTimes(1);
    });

    it("afterLiveStopped catches synchronous disconnectAll() throws and respects connectEpoch abandonment", async () => {
        const { ctrl, hooks, manager } = makeController();
        const conn = makeFakeConnection("live-1", "ws://127.0.0.1:17800/v1/telemetry/ws");
        vi.spyOn(manager, "list").mockReturnValue([conn]);
        vi.spyOn(manager, "disconnectAll").mockImplementationOnce(() => {
            throw new Error("Socket already destroyed");
        });
        vi.spyOn(manager, "add").mockResolvedValueOnce(makeFakeConnection("live-2", "http://127.0.0.1:17700"));

        const load = vi.fn();
        const abandoned = vi.fn();
        ctrl.afterLiveStopped(load, abandoned);
        // User connects a new producer while teardown is settling:
        ctrl.addProducer({ url: "http://127.0.0.1:17700" });
        await flushMicrotasks();

        expect(unhandled).toEqual([]);
        expect(load).not.toHaveBeenCalled();
        expect(abandoned).toHaveBeenCalledTimes(1);
        expect(ctrl.lastTeardownError).toContain("disconnectAll failed: Socket already destroyed");
        expect(hooks.onTeardownError).toHaveBeenCalledTimes(1);
    });

    it("fire-and-forget disconnectProducer, editProducer, removeProducer, and addProducer never reject unhandled", async () => {
        const { ctrl, hooks, manager } = makeController();
        const conn = makeFakeConnection("live-1", "ws://127.0.0.1:17800/v1/telemetry/ws");
        (ctrl as unknown as { activeConnections: ProducerConnection[] }).activeConnections = [conn];

        vi.spyOn(manager, "remove").mockRejectedValueOnce(new Error("close handshake fault"));
        void ctrl.disconnectProducer("live-1");
        await flushMicrotasks();

        expect(unhandled).toEqual([]);
        expect(ctrl.closedCount).toBe(1);
        expect(ctrl.lastTeardownError).toContain("disconnectProducer(live-1) failed: close handshake fault");
        const closedCard = ctrl.producerCardModels().find((c) => c.id === "live-1");
        expect(closedCard?.state).toBe("disconnected");
        expect(closedCard?.lastError).toContain("close handshake fault");

        // Active producer editProducer -> fire-and-forget void removeProducer(id) when manager.remove rejects:
        const conn2 = makeFakeConnection("live-2", "ws://127.0.0.1:17801/v1/telemetry/ws");
        (ctrl as unknown as { activeConnections: ProducerConnection[] }).activeConnections = [conn2];
        vi.spyOn(manager, "remove").mockRejectedValueOnce(new Error("remove stream fault"));
        ctrl.editProducer("live-2");
        await flushMicrotasks();

        expect(unhandled).toEqual([]);
        expect(hooks.onEditFill).toHaveBeenCalledWith({ url: "ws://127.0.0.1:17801/v1/telemetry/ws", transport: "auto" }, "url");
        expect(ctrl.lastTeardownError).toContain("removeProducer(live-2) failed: remove stream fault");

        // addProducer rejection:
        vi.spyOn(manager, "add").mockRejectedValueOnce(new Error("add transport fault"));
        ctrl.addProducer({ url: "http://127.0.0.1:17899" });
        await flushMicrotasks();

        expect(unhandled).toEqual([]);
        expect(ctrl.lastTeardownError).toContain("addProducer failed: add transport fault");
        expect(hooks.onQueueRender).toHaveBeenCalled();
    });

    it("LiveConnectionManager.disconnectAll stops every client via allSettled even if the first client rejects", async () => {
        const store = new SessionStore();
        const manager = new LiveConnectionManager(store, {
            webSocketFactory: () => ({
                readyState: 1,
                onopen: null,
                onclose: null,
                onerror: null,
                onmessage: null,
                close: () => undefined,
            }),
        });
        await manager.add({ url: "ws://127.0.0.1:17801/v1/telemetry/ws", transport: "websocket" });
        await manager.add({ url: "ws://127.0.0.1:17802/v1/telemetry/ws", transport: "websocket" });
        const entries = [
            ...(manager as unknown as { entries: Map<string, { client: { stop: () => Promise<void> } }> }).entries.values(),
        ];
        expect(entries).toHaveLength(2);
        const stop1 = vi.spyOn(entries[0]!.client, "stop").mockRejectedValueOnce(new Error("first transport exploded"));
        const stop2 = vi.spyOn(entries[1]!.client, "stop");

        await expect(manager.disconnectAll()).rejects.toThrow("first transport exploded");
        expect(stop1).toHaveBeenCalledTimes(1);
        expect(stop2).toHaveBeenCalledTimes(1);
        expect(manager.list()).toEqual([]);
        expect(unhandled).toEqual([]);
    });

    it("LiveConnection.disconnect tolerates synchronous WebSocket.close() throws on faulted sockets", () => {
        const states: string[] = [];
        const conn = new LiveConnection(
            {
                onEvents: () => undefined,
                onState: (state) => states.push(state),
            },
            () => ({
                readyState: 1,
                onopen: null,
                onclose: null,
                onerror: null,
                onmessage: null,
                close: () => {
                    throw new DOMException("InvalidStateError: socket faulted");
                },
            }),
        );
        conn.connect("ws://127.0.0.1:17800/v1/telemetry/ws");
        expect(() => conn.disconnect()).not.toThrow();
        expect(conn.state).toBe("disconnected");
        expect(states).toContain("disconnected");
    });
});
