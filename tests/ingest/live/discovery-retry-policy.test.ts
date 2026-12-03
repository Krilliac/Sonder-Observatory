/**
 * Initial discovery retry policy: Retry-After is honoured (bounded) and a CORS-looking network
 * failure keeps retrying (it cannot be told from connection refused) with the CORS hint visible.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { LiveConnectionManager } from "../../../src/ingest/live/manager";
import { SessionStore } from "../../../src/replay/session";

const URL_ = "https://node.example";

describe("discovery retry policy", () => {
    let manager: LiveConnectionManager | null = null;
    afterEach(async () => {
        await manager?.disconnectAll();
        manager = null;
        vi.useRealTimers();
    });

    it("waits at least Retry-After on a 429 and caps it at 60 s", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        const retry = ["7", "86400"];
        const fetch = async (): Promise<Response> =>
            new Response("slow down", { status: 429, headers: { "retry-after": retry.shift() ?? "0" } });
        manager = new LiveConnectionManager(new SessionStore(), {
            fetch,
            discoveryBackoff: { initialMs: 10, maxMs: 40, factor: 2, jitter: 0 },
        });
        const first = await manager.add({ url: URL_ });
        expect(first.status.state).toBe("reconnecting");
        expect(first.status.retryInMs).toBe(7_000);
        await vi.advanceTimersByTimeAsync(7_000);
        expect(manager.list()[0]!.status.retryInMs).toBe(60_000);
    });

    it("keeps retrying CORS-looking network failures and keeps the CORS hint in lastError", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        let attempts = 0;
        const fetch = async (): Promise<Response> => {
            attempts += 1;
            throw new TypeError("Failed to fetch");
        };
        manager = new LiveConnectionManager(new SessionStore(), {
            fetch,
            discoveryBackoff: { initialMs: 10, maxMs: 40, factor: 2, jitter: 0 },
        });
        await manager.add({ url: URL_ });
        await vi.advanceTimersByTimeAsync(10_000);
        const conn = manager.list()[0]!;
        expect(conn.status.state).toBe("reconnecting");
        expect(conn.status.lastError).toMatch(/CORS|origin/i);
        const seen = attempts;
        expect(seen).toBeGreaterThan(6);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(attempts).toBeGreaterThan(seen);
    });
});
