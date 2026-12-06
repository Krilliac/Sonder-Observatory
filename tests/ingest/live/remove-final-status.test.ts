/**
 * remove() must report the status the client reaches after stop() flushed its buffer, so a closed card shows
 * the final counters rather than the ones captured before the flush.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { LiveIngestClient } from "../../../src/ingest/live/client";
import { LiveConnectionManager } from "../../../src/ingest/live/manager";
import { SessionStore } from "../../../src/replay/session";

const managers: LiveConnectionManager[] = [];

afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(managers.splice(0).map((m) => m.disconnectAll()));
});

function openFetch(_url: string, init?: RequestInit): Promise<Response> {
    const signal = init?.signal ?? undefined;
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            signal?.addEventListener("abort", () => {
                try {
                    controller.error(new DOMException("aborted", "AbortError"));
                } catch {
                    // already closed
                }
            });
        },
    });
    return Promise.resolve(new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }));
}

describe("LiveConnectionManager.remove final status", () => {
    it("returns the connection with the counters reached by the flush inside stop()", async () => {
        const originalStop = LiveIngestClient.prototype.stop;
        vi.spyOn(LiveIngestClient.prototype, "stop").mockImplementation(async function (this: LiveIngestClient) {
            await originalStop.call(this);
            const internal = this as unknown as { statusValue: Record<string, unknown> };
            internal.statusValue = { ...internal.statusValue, appended: 7, buffered: 0 };
        });
        const m = new LiveConnectionManager(new SessionStore(), { fetch: openFetch });
        managers.push(m);
        const conn = await m.add({ url: "http://127.0.0.1:1/events/sse" });
        const final = await m.remove(conn.id);
        expect(final?.id).toBe(conn.id);
        expect(final?.status.appended).toBe(7);
        expect(final?.status.state).toBe("closed");
        expect(await m.remove(conn.id)).toBeUndefined();
    });
});
