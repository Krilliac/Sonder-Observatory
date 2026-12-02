/**
 * cx-obs-015: a failed, closed or token-changed connection is replaced, not deduplicated.
 */
import { afterEach, describe, expect, it } from "vitest";
import { LiveConnectionManager } from "../../../src/ingest/live/manager";
import { SessionStore } from "../../../src/replay/session";
import { FULL_STACK_ENDPOINTS } from "../../../src/renderer/connectionPanel";

const TOKEN = "abcdefghijklmnop0123456789";

function makeFetch(status: () => number, auths: (string | null)[]) {
    return async (input: string, init?: RequestInit): Promise<Response> => {
        if (input.endsWith("/.well-known/sonder-telemetry")) {
            auths.push(new Headers(init?.headers).get("authorization"));
            return new Response("unauthorized", { status: status() });
        }
        return new Response("nf", { status: 404 });
    };
}

describe("cx-obs-015: failed connections can be retried", () => {
    let manager: LiveConnectionManager | null = null;
    afterEach(async () => {
        await manager?.disconnectAll();
        manager = null;
    });

    it("re-adding a URL after a 401 with a token sends a new discovery request carrying the token", async () => {
        const auths: (string | null)[] = [];
        manager = new LiveConnectionManager(new SessionStore(), { fetch: makeFetch(() => 401, auths), idleTimeoutMs: 0 });
        const first = await manager.add({ url: "https://node.example" });
        expect(first.status.state).toBe("failed");
        const second = await manager.add({ url: "https://node.example", token: TOKEN });
        expect(auths).toEqual([null, `Bearer ${TOKEN}`]);
        expect(second.id).not.toBe(first.id);
        expect(second.hasToken).toBe(true);
        expect(manager.list().map((c) => c.id)).toEqual([second.id]);
    });

    it("Connect stack after a failed stack retries every endpoint and leaves one entry each", async () => {
        const auths: (string | null)[] = [];
        manager = new LiveConnectionManager(new SessionStore(), { fetch: makeFetch(() => 401, auths), idleTimeoutMs: 0 });
        for (const url of FULL_STACK_ENDPOINTS) {
            await manager.add({ url });
        }
        expect(auths).toHaveLength(FULL_STACK_ENDPOINTS.length);
        for (const url of FULL_STACK_ENDPOINTS) {
            await manager.add({ url });
        }
        expect(auths).toHaveLength(FULL_STACK_ENDPOINTS.length * 2);
        expect(manager.list()).toHaveLength(FULL_STACK_ENDPOINTS.length);
    });

    it("a changed token on a non-failed connection replaces it", async () => {
        const auths: (string | null)[] = [];
        manager = new LiveConnectionManager(new SessionStore(), { fetch: makeFetch(() => 503, auths), idleTimeoutMs: 0 });
        const pending = manager.add({ url: "https://node.example" });
        await Promise.resolve();
        const replaced = await manager.add({ url: "https://node.example", token: TOKEN });
        void pending;
        expect(manager.list().filter((c) => c.url === "https://node.example")).toHaveLength(1);
        expect(replaced.hasToken).toBe(true);
    });

    it("re-adding a healthy connection with the same token still dedups", async () => {
        const auths: (string | null)[] = [];
        manager = new LiveConnectionManager(new SessionStore(), { fetch: makeFetch(() => 503, auths), idleTimeoutMs: 0 });
        const a = await manager.add({ url: "http://127.0.0.1:11437/events/sse" });
        const state = a.status.state;
        expect(state === "failed" || state === "closed").toBe(false);
        const b = await manager.add({ url: "http://127.0.0.1:11437/events/sse" });
        expect(b.id).toBe(a.id);
        expect(manager.list()).toHaveLength(1);
    });
});

describe("connectedProducerUrls", () => {
    it("excludes failed and closed connections", async () => {
        const { connectedProducerUrls } = await import("../../../src/ingest/live/manager");
        const mk = (url: string, state: string) => ({ url, status: { state } }) as never;
        expect(connectedProducerUrls([mk("a", "open"), mk("b", "failed"), mk("c", "closed"), mk("d", "reconnecting")])).toEqual(["a", "d"]);
    });
});
