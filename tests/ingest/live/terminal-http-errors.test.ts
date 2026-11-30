/**
 * ag-obs-009: Stop infinite reconnect retries on terminal HTTP stream errors (3xx redirects, 400, 401, 403, 404, 410),
 * while keeping transient statuses (408, 425, 429, 5xx) retryable.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { LiveIngestClient } from "../../../src/ingest/live/client";

function openSseResponse(signal: AbortSignal | undefined): Response {
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            signal?.addEventListener("abort", () => {
                try {
                    controller.error(new DOMException("aborted", "AbortError"));
                } catch {
                    // closed
                }
            });
        },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

describe("ag-obs-009: terminal vs retryable HTTP stream errors", () => {
    const clients: LiveIngestClient[] = [];

    afterEach(async () => {
        vi.useRealTimers();
        await Promise.all(clients.splice(0).map((c) => c.stop()));
    });

    it.each([
        [301, { location: "https://other.example/sse" }],
        [302, { location: "https://other.example/sse" }],
        [307, { location: "https://other.example/sse" }],
        [308, { location: "https://other.example/sse" }],
        [400, {}],
        [401, {}],
        [403, {}],
        [404, {}],
        [410, {}],
    ] as const)("fails immediately without retrying on terminal HTTP %i", async (status, headers) => {
        vi.useFakeTimers();
        let calls = 0;
        const client = new LiveIngestClient({
            url: "http://127.0.0.1:11437/events/sse",
            discover: false,
            backoff: { initialMs: 10, maxMs: 50, jitter: 0 },
            sink: { append: () => undefined },
            fetch: async () => {
                calls += 1;
                return new Response(null, { status, headers });
            },
        });
        clients.push(client);
        client.start();

        await vi.advanceTimersByTimeAsync(1_000);

        expect(calls).toBe(1);
        expect(client.status.state).toBe("failed");
        expect(client.status.retryInMs).toBeNull();
        expect(client.status.lastError).toMatch(new RegExp(`HTTP ${status}`));
    });

    it("fails immediately without retrying on an opaque manual redirect", async () => {
        vi.useFakeTimers();
        let calls = 0;
        const client = new LiveIngestClient({
            url: "http://127.0.0.1:11437/events/sse",
            discover: false,
            backoff: { initialMs: 10, maxMs: 50, jitter: 0 },
            sink: { append: () => undefined },
            fetch: async () => {
                calls += 1;
                return Object.defineProperty(new Response(null, { status: 200 }), "type", { value: "opaqueredirect" });
            },
        });
        clients.push(client);
        client.start();

        await vi.advanceTimersByTimeAsync(1_000);

        expect(calls).toBe(1);
        expect(client.status.state).toBe("failed");
        expect(client.status.retryInMs).toBeNull();
        expect(client.status.lastError).toMatch(/redirect, which is not followed/);
    });

    it.each([408, 425, 429, 500, 502, 503, 504])("keeps HTTP %i retryable and recovers on a subsequent 200", async (status) => {
        vi.useFakeTimers();
        let calls = 0;
        const states: string[] = [];
        const client = new LiveIngestClient({
            url: "http://127.0.0.1:11437/events/sse",
            discover: false,
            backoff: { initialMs: 25, maxMs: 100, jitter: 0 },
            sink: { append: () => undefined },
            fetch: async (_url, init) => {
                calls += 1;
                if (calls === 1) {
                    return new Response("retry later", { status });
                }
                return openSseResponse(init?.signal ?? undefined);
            },
        });
        clients.push(client);
        client.subscribe((s) => states.push(s.state));
        client.start();

        await vi.advanceTimersByTimeAsync(0);
        expect(client.status.state).toBe("reconnecting");
        expect(client.status.retryInMs).toBe(25);

        await vi.advanceTimersByTimeAsync(30);
        expect(calls).toBe(2);
        expect(client.status.state).toBe("open");
        expect(states).toContain("reconnecting");
    });
});
