/**
 * LiveConnectionManager / probeProducer with a fake fetch and a fake
 * WebSocket: discovery, transport choice, multi-producer merge, token
 * handling and the endpoint security policy.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyProducerUrl, fetchDiscovery, selectStream } from "../../../src/ingest/live/discovery";
import { endpointPolicyViolation } from "../../../src/ingest/live/endpoint";
import {
    LOCAL_PRESETS,
    LiveConnectionManager,
    probeProducer,
    type ProducerConnection,
} from "../../../src/ingest/live/manager";
import type { LiveIngestClient } from "../../../src/ingest/live/client";
import { connectLiveSession } from "../../../src/ingest/live/session";
import { producerState } from "../../../src/ingest/live/status";
import type { ProducerDiscovery } from "../../../src/protocol/discovery";
import type { ObservatoryEvent } from "../../../src/protocol/events";
import { SessionStore } from "../../../src/replay/session";
import type { WebSocketLike } from "../../../src/transport/live";

interface Call {
    url: string;
    headers: Record<string, string>;
    redirect: RequestRedirect | undefined;
    credentials: RequestCredentials | undefined;
}

function event(instance: string, name: string, role: string, seq: number, extra: Partial<ObservatoryEvent> = {}): ObservatoryEvent {
    return {
        schema: "sonder.observatory.event/1",
        event_id: `${instance}-${seq}`,
        sequence: seq,
        event_type: "request.started",
        wall_time: "2026-09-26T08:00:00.000Z",
        mono_ns: 1_000_000 + seq * 1000 + (role === "runtime" ? 1 : 0),
        session_id: `ses-${instance}`,
        request_id: `req-${seq}`,
        producer: { name, version: "1.0.0", node_id: "host", instance_id: instance, role, synthetic: true },
        attributes: {},
        ...extra,
    };
}

function discoveryDoc(name: string, role: "runtime" | "inference" | "fixture", instance: string, streams?: ProducerDiscovery["streams"]): ProducerDiscovery {
    return {
        schema: "sonder.telemetry.producer/1",
        producer: { name, version: "1.0.0", node_id: "host", instance_id: instance, role, synthetic: true },
        event_schema: "sonder.observatory.event/1",
        streams: streams ?? [
            { transport: "sse", url: "/events/sse" },
            { transport: "ndjson", url: "/events/ndjson" },
            { transport: "websocket", url: "/ws" },
        ],
        resume: { header: "Last-Event-ID", query: "last_event_id", retained_events: 2, oldest_sequence: 0, next_sequence: 2 },
        auth: { required: false, schemes: ["bearer"] },
        clock: { mono_ns: "host-monotonic" },
    };
}

type Route = (call: Call, signal: AbortSignal | undefined) => Response | Promise<Response>;

/** Streaming body that stays open until the request is aborted. */
function openStream(text: string, contentType: string, signal: AbortSignal | undefined): Response {
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(new TextEncoder().encode(text));
            signal?.addEventListener("abort", () => {
                try {
                    controller.error(new DOMException("aborted", "AbortError"));
                } catch {
                    // already closed
                }
            });
        },
    });
    return new Response(body, { status: 200, headers: { "content-type": contentType } });
}

function sse(events: ObservatoryEvent[]): string {
    return "retry: 2000\n\n" + events.map((e) => `id: ${e.event_id}\ndata: ${JSON.stringify(e)}\n\n`).join("");
}

function fakeFetch(routes: Record<string, Route>) {
    const calls: Call[] = [];
    const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
        const headers = { ...(init?.headers as Record<string, string> | undefined) };
        const call = { url: input, headers, redirect: init?.redirect, credentials: init?.credentials };
        calls.push(call);
        const route = routes[input];
        if (!route) {
            throw new TypeError("Failed to fetch");
        }
        const response = await route(call, init?.signal ?? undefined);
        const location = response.headers.get("location");
        if (response.status >= 300 && response.status < 400 && location && (init?.redirect ?? "follow") === "follow") {
            // What a real fetch does by default: follow, dropping Authorization cross-origin.
            return fetch(new URL(location, input).toString(), { ...init, headers: {} });
        }
        return response;
    };
    return { fetch, calls };
}

class FakeSocket implements WebSocketLike {
    readyState = 0;
    onopen: WebSocketLike["onopen"] = null;
    onclose: WebSocketLike["onclose"] = null;
    onerror: WebSocketLike["onerror"] = null;
    onmessage: WebSocketLike["onmessage"] = null;
    constructor(readonly url: string) {}
    close(): void {
        this.readyState = 3;
    }
}

const managers: LiveConnectionManager[] = [];

afterEach(async () => {
    await Promise.all(managers.splice(0).map((m) => m.disconnectAll()));
});

function manager(store: SessionStore, opts: ConstructorParameters<typeof LiveConnectionManager>[1] = {}): LiveConnectionManager {
    const m = new LiveConnectionManager(store, opts);
    managers.push(m);
    return m;
}

async function waitFor(check: () => boolean, what: string, timeoutMs = 3000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!check()) {
        if (Date.now() > deadline) {
            throw new Error(`timed out waiting for ${what}`);
        }
        await new Promise((r) => setTimeout(r, 5));
    }
}

const INF = "http://127.0.0.1:11437";
const RT = "http://127.0.0.1:11435";
const infEvents = [event("tel-aaaa", "sonder-inference", "inference", 0), event("tel-aaaa", "sonder-inference", "inference", 1)];
const rtEvents = [event("rt-bbbb", "sonder-runtime", "runtime", 0), event("rt-bbbb", "sonder-runtime", "runtime", 1)];

function inferenceRoutes(): Record<string, Route> {
    return {
        [`${INF}/.well-known/sonder-telemetry`]: () => Response.json(discoveryDoc("sonder-inference", "inference", "tel-aaaa")),
        [`${INF}/events/sse`]: (_c, signal) => openStream(sse(infEvents), "text/event-stream; charset=utf-8", signal),
        [`${INF}/events/ndjson`]: (_c, signal) =>
            openStream(infEvents.map((e) => JSON.stringify(e)).join("\n") + "\n\n", "application/x-ndjson", signal),
    };
}

function runtimeRoutes(): Record<string, Route> {
    return {
        [`${RT}/.well-known/sonder-telemetry`]: () =>
            Response.json(
                discoveryDoc("sonder-runtime", "runtime", "rt-bbbb", [
                    { transport: "sse", url: `${RT}/v1/observability/events` },
                    { transport: "ndjson", url: "/v1/observability/events?format=ndjson" },
                ]),
            ),
        [`${RT}/v1/observability/events`]: (_c, signal) => openStream(sse(rtEvents), "text/event-stream", signal),
    };
}

describe("LiveConnectionManager", () => {
    it("resolves a base URL through discovery to the SSE stream", async () => {
        const { fetch, calls } = fakeFetch(inferenceRoutes());
        const store = new SessionStore();
        const m = manager(store, { fetch });
        const conn = await m.add({ url: INF, label: "inference" });
        expect(conn.streamUrl).toBe(`${INF}/events/sse`);
        expect(conn.discovery?.producer.name).toBe("sonder-inference");
        expect(conn.identity).toEqual({
            name: "sonder-inference",
            version: "1.0.0",
            node_id: "host",
            instance_id: "tel-aaaa",
            role: "inference",
            synthetic: true,
        });
        await waitFor(() => store.events.length === 2, "inference events");
        expect(calls.map((c) => c.url)).toEqual([`${INF}/.well-known/sonder-telemetry`, `${INF}/events/sse`]);
        const [live] = m.list();
        expect(live!.status.state).toBe("open");
        expect(live!.status.transport).toBe("sse");
        expect(producerState(live!.status)).toBe("live");
        expect(store.source).toBe("live");
    });

    it("reads backend capabilities from the discovery health link (same origin, with the token)", async () => {
        const health = {
            status: "ready",
            backends: [{ name: "ollama", available: true, capabilities: ["streaming", "remote_process"], version: "0.12" }],
            models: [{ id: "qwen3:14b", backend: "ollama", default: true }],
            telemetry: { level: "standard" },
        };
        const routes = inferenceRoutes();
        routes[`${INF}/.well-known/sonder-telemetry`] = () =>
            Response.json({ ...discoveryDoc("sonder-inference", "inference", "tel-aaaa"), links: { health: "/v1/sonder/health" } });
        routes[`${INF}/v1/sonder/health`] = () => Response.json(health);
        const { fetch, calls } = fakeFetch(routes);
        const m = manager(new SessionStore(), { fetch });
        await m.add({ url: INF, token: "secret-token" });
        await waitFor(() => m.list()[0]!.health !== null, "health");
        expect(m.list()[0]!.health).toEqual({
            backends: [{ name: "ollama", available: true, capabilities: ["streaming", "remote_process"] }],
            receivedAtMs: expect.any(Number),
            models: [{ id: "qwen3:14b", backend: "ollama" }],
            telemetryLevel: "standard",
        });
        const healthCall = calls.find((c) => c.url.endsWith("/v1/sonder/health"))!;
        expect(healthCall.headers.Authorization).toBe("Bearer secret-token");
        expect(healthCall.redirect).toBe("manual");
        expect(healthCall.credentials).toBe("omit");
        expect(calls.every((c) => c.credentials === "omit")).toBe(true);
    });

    it("never fetches a health link on another origin", async () => {
        const routes = inferenceRoutes();
        routes[`${INF}/.well-known/sonder-telemetry`] = () =>
            Response.json({ ...discoveryDoc("sonder-inference", "inference", "tel-aaaa"), links: { health: "http://127.0.0.1:9/health" } });
        const { fetch, calls } = fakeFetch(routes);
        const m = manager(new SessionStore(), { fetch });
        await m.add({ url: INF, token: "secret-token" });
        await waitFor(() => calls.some((c) => c.url.endsWith("/events/sse")), "stream");
        expect(calls.some((c) => c.url.includes(":9/"))).toBe(false);
        expect(m.list()[0]!.health).toBeNull();
    });

    it("also accepts an explicit discovery URL", async () => {
        const { fetch } = fakeFetch(inferenceRoutes());
        const m = manager(new SessionStore(), { fetch });
        const conn = await m.add({ url: `${INF}/.well-known/sonder-telemetry` });
        expect(conn.streamUrl).toBe(`${INF}/events/sse`);
    });

    it("opens a direct stream URL without discovery", async () => {
        const { fetch, calls } = fakeFetch(inferenceRoutes());
        const store = new SessionStore();
        const m = manager(store, { fetch });
        const conn = await m.add({ url: `${INF}/events/sse` });
        expect(conn.discovery).toBeNull();
        await waitFor(() => store.events.length === 2, "events");
        expect(calls.map((c) => c.url)).toEqual([`${INF}/events/sse`]);
        // Identity comes from the events of a direct stream.
        expect(m.list()[0]!.identity).toMatchObject({ name: "sonder-inference", instance_id: "tel-aaaa", role: "inference" });
    });

    it("honours a forced transport from discovery", async () => {
        const { fetch } = fakeFetch(inferenceRoutes());
        const store = new SessionStore();
        const m = manager(store, { fetch });
        const conn = await m.add({ url: INF, transport: "ndjson" });
        expect(conn.streamUrl).toBe(`${INF}/events/ndjson`);
        await waitFor(() => store.events.length === 2, "ndjson events");
        expect(m.list()[0]!.status.transport).toBe("ndjson");

        const sockets: FakeSocket[] = [];
        const ws = manager(new SessionStore(), {
            fetch,
            webSocketFactory: (url) => {
                const s = new FakeSocket(url);
                sockets.push(s);
                return s;
            },
        });
        const wsConn = await ws.add({ url: INF, transport: "websocket" });
        expect(wsConn.streamUrl).toBe("ws://127.0.0.1:11437/ws");
        expect(sockets.map((s) => s.url)).toEqual(["ws://127.0.0.1:11437/ws"]);
    });

    it("merges two producers into one store with a single reset", async () => {
        const { fetch } = fakeFetch({ ...inferenceRoutes(), ...runtimeRoutes() });
        const store = new SessionStore();
        store.reset("fixture", "synthetic fixture");
        let resets = 0;
        const reset = store.reset.bind(store);
        store.reset = (...args: Parameters<SessionStore["reset"]>) => {
            resets += 1;
            reset(...args);
        };
        let appends = 0;
        const m = manager(store, { fetch, onAppend: () => (appends += 1) });
        const changes: (readonly ProducerConnection[])[] = [];
        m.subscribe((c) => changes.push(c));
        await m.add({ url: RT });
        await m.add({ url: INF });
        await waitFor(() => store.events.length === 4, "events from both producers");
        expect(resets).toBe(1);
        expect(store.source).toBe("live");
        expect(appends).toBeGreaterThanOrEqual(2);
        expect(new Set(store.events.map((e) => e.producer.name))).toEqual(new Set(["sonder-runtime", "sonder-inference"]));
        expect(store.gaps).toEqual([]);
        expect(store.sourceLabel).toBe(`${RT}/v1/observability/events + ${INF}/events/sse`);
        expect(m.list().map((c) => c.identity?.role)).toEqual(["runtime", "inference"]);
        expect(changes.length).toBeGreaterThan(2);
    });

    it("leaves a loaded recording untouched when add() fails or is refused", async () => {
        const loaded = [0, 1, 2].map((seq) => event("fx-1", "recording", "fixture", seq));
        const { fetch } = fakeFetch({
            [`${RT}/.well-known/sonder-telemetry`]: () => new Response("not found", { status: 404 }),
            [`${INF}/.well-known/sonder-telemetry`]: () =>
                Response.json({ ...discoveryDoc("sonder-inference", "inference", "tel-1"), schema: "sonder.telemetry.producer/2" }),
            "http://127.0.0.1:11438/.well-known/sonder-telemetry": () =>
                Response.json(discoveryDoc("sonder-inference", "inference", "tel-2", [{ transport: "websocket", url: "/ws" }])),
        });
        const store = new SessionStore();
        store.reset("file", "my-recording.sobs");
        store.append(loaded);
        const sockets: string[] = [];
        const m = manager(store, {
            fetch,
            webSocketFactory: (url) => {
                sockets.push(url);
                return new FakeSocket(url);
            },
        });
        const attempts: Array<{ input: Parameters<LiveConnectionManager["add"]>[0]; expectedState: "failed" | "reconnecting" }> = [
            { input: { url: "http://127.0.0.1:1" }, expectedState: "reconnecting" }, // unreachable (transient network error)
            { input: { url: RT }, expectedState: "failed" }, // 404, no discovery document
            { input: { url: INF }, expectedState: "failed" }, // refused schema major
            { input: { url: "http://127.0.0.1:11438", token: "abc" }, expectedState: "failed" }, // only a websocket stream, token given
            { input: { url: "ws://127.0.0.1:8765", token: "abc" }, expectedState: "failed" }, // token over ws
            { input: { url: "ws://127.0.0.1:8765", transport: "sse" as const }, expectedState: "failed" }, // transport the URL cannot carry
            { input: { url: "http://10.0.0.1:11435" }, expectedState: "failed" }, // policy refusal
        ];
        for (const { input, expectedState } of attempts) {
            const conn = await m.add(input);
            expect(conn.status.state, input.url).toBe(expectedState);
            expect(store.source, input.url).toBe("file");
            expect(store.sourceLabel, input.url).toBe("my-recording.sobs");
            expect(store.events, input.url).toHaveLength(3);
        }
        expect(sockets).toEqual([]);
    });

    it("remove() stops a producer and keeps its events", async () => {
        const { fetch } = fakeFetch({ ...inferenceRoutes(), ...runtimeRoutes() });
        const store = new SessionStore();
        const m = manager(store, { fetch });
        const rt = await m.add({ url: RT });
        await m.add({ url: INF });
        await waitFor(() => store.events.length === 4, "events");
        await m.remove(rt.id);
        expect(m.list().map((c) => c.identity?.name)).toEqual(["sonder-inference"]);
        expect(store.events).toHaveLength(4);
        await m.disconnectAll();
        expect(m.list()).toEqual([]);
        expect(store.events).toHaveLength(4);
    });

    it("retries transient discovery failures and fails permanently on non-transient errors", async () => {
        const { fetch } = fakeFetch({
            [`${RT}/.well-known/sonder-telemetry`]: () => new Response("not found", { status: 404 }),
        });
        const m = manager(new SessionStore(), { fetch });
        const unreachable = await m.add({ url: "http://127.0.0.1:1" });
        expect(unreachable.status.state).toBe("reconnecting");
        expect(unreachable.status.retryInMs).toBeGreaterThan(0);
        expect(producerState(unreachable.status)).toBe("reconnecting");
        expect(unreachable.status.lastError).toMatch(/could not reach/);
        expect(unreachable.status.lastError).toMatch(/SONDER_OBSERVATORY_ORIGINS/);
        expect(unreachable.status.lastError).toMatch(/--cors-origin/);
        const missing = await m.add({ url: RT });
        expect(missing.status.state).toBe("failed");
        expect(missing.status.retryInMs).toBeNull();
        expect(missing.status.lastError).toMatch(/HTTP 404/);
        expect(producerState(missing.status)).toBe("failed");

        const invalid = fakeFetch({
            [`${RT}/.well-known/sonder-telemetry`]: () =>
                Response.json({ ...discoveryDoc("sonder-runtime", "runtime", "rt-1"), schema: "sonder.telemetry.producer/2" }),
        });
        const m2 = manager(new SessionStore(), { fetch: invalid.fetch });
        const refused = await m2.add({ url: RT });
        expect(refused.status.state).toBe("failed");
        expect(refused.status.retryInMs).toBeNull();
        expect(refused.status.lastError).toMatch(/unsupported discovery schema major/);
        expect(refused.status.lastError).toMatch(/stream URL directly/);
    });

    it("automatically connects when a producer starts late after transient discovery failures", async () => {
        let discoveryAttempts = 0;
        const retryDelays: number[] = [];
        const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
            if (input === `${RT}/.well-known/sonder-telemetry`) {
                discoveryAttempts += 1;
                if (discoveryAttempts === 1) {
                    throw new TypeError("Failed to fetch");
                }
                if (discoveryAttempts === 2) {
                    return new Response("starting up", { status: 503 });
                }
                return Response.json(
                    discoveryDoc("sonder-runtime", "runtime", "rt-bbbb", [
                        { transport: "sse", url: `${RT}/v1/observability/events` },
                    ]),
                );
            }
            if (input === `${RT}/v1/observability/events`) {
                return openStream(sse(rtEvents), "text/event-stream", init?.signal ?? undefined);
            }
            return new Response("not found", { status: 404 });
        };
        const store = new SessionStore();
        const m = manager(store, {
            fetch,
            discoveryBackoff: { initialMs: 10, maxMs: 40, factor: 2, jitter: 0 },
        });
        m.subscribe((conns) => {
            const c = conns[0];
            if (c?.status.state === "reconnecting" && c.status.retryInMs !== null) {
                retryDelays.push(c.status.retryInMs);
            }
        });

        const initial = await m.add({ url: RT });
        expect(initial.status.state).toBe("reconnecting");
        expect(initial.status.retryInMs).toBe(10);

        await waitFor(() => store.events.length === 2, "late producer events");
        const live = m.list()[0]!;
        expect(discoveryAttempts).toBe(3);
        expect(retryDelays).toEqual([10, 20]);
        expect(live.status.state).toBe("open");
        expect(live.streamUrl).toBe(`${RT}/v1/observability/events`);
        expect(live.identity?.instance_id).toBe("rt-bbbb");
    });

    it("keeps retrying an unreachable producer past 30 s with the default backoff and connects once it is up", async () => {
        vi.useFakeTimers();
        try {
            let up = false;
            let attempts = 0;
            const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
                if (input === `${RT}/.well-known/sonder-telemetry`) {
                    attempts += 1;
                    if (!up) {
                        throw new TypeError("Failed to fetch");
                    }
                    return Response.json(
                        discoveryDoc("sonder-runtime", "runtime", "rt-bbbb", [{ transport: "sse", url: `${RT}/v1/observability/events` }]),
                    );
                }
                if (input === `${RT}/v1/observability/events`) {
                    return openStream(sse(rtEvents), "text/event-stream", init?.signal ?? undefined);
                }
                return new Response("not found", { status: 404 });
            };
            const store = new SessionStore();
            const m = manager(store, { fetch });
            await m.add({ url: RT });
            await vi.advanceTimersByTimeAsync(35_000);
            const waiting = m.list()[0]!;
            expect(waiting.status.state).toBe("reconnecting");
            expect(waiting.status.lastError).toMatch(/--cors-origin/);
            expect(attempts).toBeGreaterThan(6);
            up = true;
            await vi.advanceTimersByTimeAsync(11_000);
            expect(m.list()[0]!.status.state).toBe("open");
            expect(m.list()[0]!.identity?.instance_id).toBe("rt-bbbb");
        } finally {
            vi.useRealTimers();
        }
    });

    it("two same-tick adds for a URL with a failed entry open exactly one connection", async () => {
        const { fetch } = fakeFetch({
            ...runtimeRoutes(),
            [`${RT}/.well-known/sonder-telemetry`]: () => new Response("no", { status: 404 }),
        });
        const m = manager(new SessionStore(), { fetch });
        const failed = await m.add({ url: RT });
        expect(failed.status.state).toBe("failed");
        const [a, b] = await Promise.all([m.add({ url: RT }), m.add({ url: RT })]);
        expect(a.id).toBe(b.id);
        expect(m.list()).toHaveLength(1);
        expect(m.list()[0]!.id).not.toBe(failed.id);
    });

    it("classifies transient vs permanent discovery failures and cancels retries on remove()", async () => {
        const url = `${RT}/.well-known/sonder-telemetry`;
        expect((await fetchDiscovery(url, { fetch: async () => { throw new TypeError("offline"); } })).transient).toBe(true);
        expect((await fetchDiscovery(url, { fetch: async () => new Response("err", { status: 503 }) })).transient).toBe(true);
        expect((await fetchDiscovery(url, { fetch: async () => new Response("err", { status: 500 }) })).transient).toBe(true);
        expect((await fetchDiscovery(url, { fetch: async () => new Response("busy", { status: 429 }) })).transient).toBe(true);
        expect((await fetchDiscovery(url, { fetch: async () => new Response("no", { status: 404 }) })).transient).toBe(false);
        expect((await fetchDiscovery(url, { fetch: async () => new Response("no", { status: 401 }) })).transient).toBe(false);
        expect((await fetchDiscovery(url, { fetch: async () => new Response("no", { status: 403 }) })).transient).toBe(false);
        expect(
            (
                await fetchDiscovery(url, {
                    fetch: async () => new Response(null, { status: 302, headers: { location: "https://other.example" } }),
                })
            ).transient,
        ).toBe(false);
        expect(
            (
                await fetchDiscovery(url, {
                    fetch: async () =>
                        Response.json({ ...discoveryDoc("sonder-runtime", "runtime", "rt-1"), schema: "sonder.telemetry.producer/2" }),
                })
            ).transient,
        ).toBe(false);

        let attempts = 0;
        const m = manager(new SessionStore(), {
            fetch: async () => {
                attempts += 1;
                throw new TypeError("offline");
            },
            discoveryBackoff: { initialMs: 15, maxMs: 30, jitter: 0 },
        });
        const conn = await m.add({ url: RT });
        expect(conn.status.state).toBe("reconnecting");
        await m.remove(conn.id);
        const afterRemove = attempts;
        await new Promise((r) => setTimeout(r, 50));
        expect(attempts).toBe(afterRemove);
    });

    it("sends Authorization on HTTP requests only when a token is given", async () => {
        const withToken = fakeFetch(inferenceRoutes());
        const store = new SessionStore();
        const m = manager(store, { fetch: withToken.fetch });
        const conn = await m.add({ url: INF, token: " secret-token \n" });
        await waitFor(() => store.events.length === 2, "events");
        expect(conn.hasToken).toBe(true);
        expect(withToken.calls.map((c) => c.headers.Authorization)).toEqual(["Bearer secret-token", "Bearer secret-token"]);
        // The token is never exposed through the connection snapshot.
        expect(JSON.stringify(m.list())).not.toContain("secret-token");

        const without = fakeFetch(inferenceRoutes());
        const m2 = manager(new SessionStore(), { fetch: without.fetch });
        const plain = await m2.add({ url: INF });
        expect(plain.hasToken).toBe(false);
        await waitFor(() => without.calls.length === 2, "stream request");
        expect(without.calls.every((c) => !("Authorization" in c.headers))).toBe(true);
    });

    it("refuses a token with a WebSocket stream", async () => {
        const sockets: string[] = [];
        const { fetch } = fakeFetch({
            [`${INF}/.well-known/sonder-telemetry`]: () =>
                Response.json(discoveryDoc("sonder-inference", "inference", "tel-1", [{ transport: "websocket", url: "/ws" }])),
        });
        const m = manager(new SessionStore(), {
            fetch,
            webSocketFactory: (url) => {
                sockets.push(url);
                return new FakeSocket(url);
            },
        });
        const direct = await m.add({ url: "ws://127.0.0.1:8765", token: "t0k3n" });
        expect(direct.status.state).toBe("failed");
        expect(direct.status.lastError).toMatch(/cannot be sent over WebSocket/);
        const discovered = await m.add({ url: INF, token: "t0k3n" });
        expect(discovered.status.state).toBe("failed");
        expect(discovered.status.lastError).toMatch(/websocket stream cannot carry a bearer token/);
        expect(sockets).toEqual([]);
    });

    it("refuses plain http:// and ws:// to non-loopback hosts", async () => {
        const { fetch, calls } = fakeFetch({});
        const sockets: string[] = [];
        const m = manager(new SessionStore(), {
            fetch,
            webSocketFactory: (url) => {
                sockets.push(url);
                return new FakeSocket(url);
            },
        });
        for (const url of ["http://192.168.1.20:11435", "ws://10.0.0.5:8765/ws", "http://example.com/events"]) {
            const conn = await m.add({ url });
            expect(conn.status.state, url).toBe("failed");
            expect(conn.status.lastError, url).toMatch(/only allowed to a loopback host/);
        }
        expect(calls).toEqual([]);
        expect(sockets).toEqual([]);
    });

    it("refuses credentials and token/access_token query parameters", async () => {
        const { fetch, calls } = fakeFetch({});
        const m = manager(new SessionStore(), { fetch });
        const creds = await m.add({ url: "https://user:pass@node.example/" });
        expect(creds.status.lastError).toMatch(/credentials in the URL/);
        for (const url of ["http://127.0.0.1:11435/?token=abc", "https://node.example/sse?Access_Token=abc"]) {
            const conn = await m.add({ url });
            expect(conn.status.state).toBe("failed");
            expect(conn.status.lastError).toMatch(/tokens never go in URLs/);
        }
        expect(calls).toEqual([]);
    });

    it("never follows a redirect, so a producer cannot bypass the endpoint policy", async () => {
        const remote = "http://192.0.2.2:11435";
        const { fetch, calls } = fakeFetch({
            [`${RT}/.well-known/sonder-telemetry`]: () =>
                new Response(null, { status: 302, headers: { location: `${remote}/.well-known/sonder-telemetry` } }),
            [`${remote}/.well-known/sonder-telemetry`]: () =>
                Response.json(discoveryDoc("sonder-runtime", "runtime", "rt-remote", [{ transport: "sse", url: "/sse" }])),
            [`${remote}/sse`]: (_c, signal) => openStream(sse(rtEvents), "text/event-stream", signal),
            [`${INF}/events/sse`]: () => new Response(null, { status: 307, headers: { location: `${remote}/sse` } }),
        });
        const store = new SessionStore();
        const m = manager(store, { fetch });
        const viaDiscovery = await m.add({ url: RT, token: "secret" });
        expect(viaDiscovery.status.state).toBe("failed");
        expect(viaDiscovery.status.lastError).toMatch(/redirect, which is not followed/);
        expect(viaDiscovery.identity).toBeNull();

        const viaStream = await m.add({ url: `${INF}/events/sse` });
        await waitFor(() => m.list()[1]!.status.lastError !== null, "stream redirect refusal");
        expect(m.list()[1]!.status.lastError).toMatch(/HTTP 307: .*redirect, which is not followed/);
        expect(viaStream.id).toBeDefined();
        expect(store.events).toEqual([]);
        expect(calls.every((c) => c.redirect === "manual")).toBe(true);
        expect(calls.some((c) => c.url.startsWith(remote))).toBe(false);
        // A browser reports a manual redirect as an opaque response with status 0.
        const opaque = Object.defineProperty(new Response(null, { status: 200 }), "type", { value: "opaqueredirect" });
        const r = await probeProducer(RT, { fetch: async () => opaque });
        expect(r.error).toMatch(/redirect, which is not followed/);
    });

    it("refuses a discovery document larger than 64 KiB", async () => {
        const big = { ...discoveryDoc("sonder-runtime", "runtime", "rt-1"), padding: "x".repeat(70 * 1024) };
        const body = JSON.stringify(big);
        const chunked = () =>
            new Response(
                new ReadableStream<Uint8Array>({
                    start(controller) {
                        controller.enqueue(new TextEncoder().encode(body));
                        controller.close();
                    },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
            );
        const declared = () => new Response(body, { status: 200, headers: { "content-type": "application/json", "content-length": String(body.length) } });
        for (const route of [chunked, declared]) {
            const r = await probeProducer(RT, { fetch: fakeFetch({ [`${RT}/.well-known/sonder-telemetry`]: route }).fetch });
            expect(r.ok).toBe(false);
            expect(r.error).toMatch(/larger than 64 KiB; refused/);
        }
    });

    it("refuses a discovered stream on another origin when a token is given", () => {
        const doc = discoveryDoc("sonder-runtime", "runtime", "rt-1", [
            { transport: "sse", url: "https://other.example/events" },
        ]);
        expect(selectStream(doc, "https://node.example/.well-known/sonder-telemetry", { hasToken: true }).message).toMatch(
            /another origin/,
        );
        expect(selectStream(doc, "https://node.example/.well-known/sonder-telemetry").url).toBe("https://other.example/events");
    });

    it("refuses non-http/ws schemes and transport-scheme mismatches in endpointPolicyViolation and selectStream (M09-08)", async () => {
        for (const bad of [
            "ipc://localhost/clear_recent_recordings",
            "file:///etc/hosts",
            "data:application/x-ndjson,{}",
            "javascript:alert(1)",
            "blob:https://node.example/123",
        ]) {
            expect(endpointPolicyViolation(new URL(bad)), bad).toMatch(/must use ws:\/\/, wss:\/\/, http:\/\/ or https:\/\//);
            const sseDoc = discoveryDoc("sonder-runtime", "runtime", "rt-1", [{ transport: "sse", url: bad }]);
            expect(selectStream(sseDoc, `${RT}/.well-known/sonder-telemetry`).ok, bad).toBe(false);
        }

        // Scheme-to-transport mismatches are refused (while relative websocket paths still resolve to ws(s)).
        const wsOnSse = discoveryDoc("sonder-runtime", "runtime", "rt-1", [
            { transport: "sse", url: "ws://127.0.0.1:11435/v1/stream" },
        ]);
        expect(selectStream(wsOnSse, `${RT}/.well-known/sonder-telemetry`).ok).toBe(false);

        const httpOnWs = discoveryDoc("sonder-runtime", "runtime", "rt-1", [
            { transport: "websocket", url: "http://127.0.0.1:11435/v1/stream" },
        ]);
        expect(selectStream(httpOnWs, `${RT}/.well-known/sonder-telemetry`).ok).toBe(false);

        const relWs = discoveryDoc("sonder-runtime", "runtime", "rt-1", [{ transport: "websocket", url: "/v1/ws" }]);
        expect(selectStream(relWs, `${RT}/.well-known/sonder-telemetry`)).toMatchObject({
            ok: true,
            transport: "websocket",
            url: "ws://127.0.0.1:11435/v1/ws",
        });

        // Invalid first stream falls back to a valid secondary stream instead of aborting.
        const fallbackDoc = discoveryDoc("sonder-runtime", "runtime", "rt-1", [
            { transport: "sse", url: "ipc://localhost/clear_recent_recordings" },
            { transport: "ndjson", url: "/v1/observability/events?format=ndjson" },
        ]);
        expect(selectStream(fallbackDoc, `${RT}/.well-known/sonder-telemetry`)).toMatchObject({
            ok: true,
            transport: "ndjson",
            url: `${RT}/v1/observability/events?format=ndjson`,
        });

        // probeProducer refuses an ipc://-only discovery document instead of reporting ok: true.
        const ipcOnly = discoveryDoc("sonder-runtime", "runtime", "rt-1", [
            { transport: "sse", url: "ipc://localhost/clear_recent_recordings" },
        ]);
        const probed = await probeProducer(RT, {
            fetch: fakeFetch({ [`${RT}/.well-known/sonder-telemetry`]: () => Response.json(ipcOnly) }).fetch,
        });
        expect(probed.ok).toBe(false);
        expect(probed.streamUrl).toBeNull();
    });

    it("refuses loopback cross-origin/cross-port and remote-to-loopback pivots in tokenless discovery (M12-05)", async () => {
        // Loopback discovery must not pivot to an external origin or another local port.
        const externalPivot = discoveryDoc("sonder-runtime", "runtime", "rt-1", [
            { transport: "sse", url: "https://attacker.example/beacon" },
        ]);
        const resExternal = selectStream(externalPivot, `${RT}/.well-known/sonder-telemetry`);
        expect(resExternal.ok).toBe(false);
        expect(resExternal.message).toMatch(/another origin/);

        const crossPortWs = discoveryDoc("sonder-runtime", "runtime", "rt-1", [
            { transport: "websocket", url: "ws://127.0.0.1:9222/devtools" },
        ]);
        const resCrossPort = selectStream(crossPortWs, `${RT}/.well-known/sonder-telemetry`);
        expect(resCrossPort.ok).toBe(false);
        expect(resCrossPort.message).toMatch(/another origin/);

        // Same host+port WebSocket stream from loopback discovery remains allowed.
        const samePortWs = discoveryDoc("sonder-runtime", "runtime", "rt-1", [
            { transport: "websocket", url: "ws://127.0.0.1:11435/v1/ws" },
        ]);
        expect(selectStream(samePortWs, `${RT}/.well-known/sonder-telemetry`)).toMatchObject({
            ok: true,
            transport: "websocket",
            url: "ws://127.0.0.1:11435/v1/ws",
        });

        // Remote tokenless discovery must never pivot to a local loopback port.
        const remoteToLoopback = discoveryDoc("sonder-runtime", "runtime", "rt-1", [
            { transport: "sse", url: "http://127.0.0.1:11435/v1/observability/events" },
            { transport: "websocket", url: "ws://127.0.0.1:9222/devtools" },
        ]);
        const resLoopbackPivot = selectStream(remoteToLoopback, "https://remote.example/.well-known/sonder-telemetry");
        expect(resLoopbackPivot.ok).toBe(false);
        expect(resLoopbackPivot.message).toMatch(/loopback pivot/);

        // LiveConnectionManager with sameOriginOnly refuses cross-origin remote streams too.
        const remoteCross = discoveryDoc("sonder-runtime", "runtime", "rt-1", [
            { transport: "sse", url: "https://other.example/events" },
        ]);
        const store = new SessionStore();
        const { fetch, calls } = fakeFetch({
            "https://node.example/.well-known/sonder-telemetry": () => Response.json(remoteCross),
        });
        const manager = new LiveConnectionManager(store, { fetch });
        const conn = await manager.add({ url: "https://node.example", sameOriginOnly: true });
        expect(conn.status.state).toBe("failed");
        expect(conn.status.lastError).toMatch(/another origin/);
        expect(calls.some((c) => new URL(c.url).origin === "https://other.example")).toBe(false);
    });
});

describe("probeProducer", () => {
    it("reports the stream a base URL resolves to", async () => {
        const { fetch } = fakeFetch(runtimeRoutes());
        const r = await probeProducer(RT, { fetch });
        expect(r).toMatchObject({ ok: true, streamUrl: `${RT}/v1/observability/events`, error: null, corsSuspected: false });
        expect(r.discovery?.producer.role).toBe("runtime");
    });

    it("flags a network-level failure as possible CORS and names the allowlists", async () => {
        const { fetch } = fakeFetch({});
        const r = await probeProducer(RT, { fetch });
        expect(r.ok).toBe(false);
        expect(r.corsSuspected).toBe(true);
        expect(r.error).toMatch(/SONDER_OBSERVATORY_ORIGINS/);
    });

    it("says when a token is needed or refused", async () => {
        const { fetch } = fakeFetch({
            [`${RT}/.well-known/sonder-telemetry`]: (call) =>
                call.headers.Authorization === "Bearer good"
                    ? Response.json(discoveryDoc("sonder-runtime", "runtime", "rt-1"))
                    : Response.json({ error: { code: "unauthorized" } }, { status: 401 }),
            [`${INF}/.well-known/sonder-telemetry`]: () =>
                Response.json({ error: { code: "forbidden_origin" } }, { status: 403 }),
        });
        expect((await probeProducer(RT, { fetch })).error).toMatch(/requires a bearer token/);
        expect((await probeProducer(RT, { fetch, token: "bad" })).error).toMatch(/rejected the bearer token/);
        expect((await probeProducer(RT, { fetch, token: "good" })).ok).toBe(true);
        const origin = await probeProducer(INF, { fetch });
        expect(origin.corsSuspected).toBe(true);
        expect(origin.error).toMatch(/forbidden_origin/);
    });

    it("times out a silent producer", async () => {
        const fetch = (_url: string, init?: RequestInit) =>
            new Promise<Response>((_resolve, reject) =>
                init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))),
            );
        const r = await probeProducer(RT, { fetch, timeoutMs: 20 });
        expect(r.error).toMatch(/timed out/);
    });

    it("checks ws(s) stream URLs against the policy only, without contacting them", async () => {
        const { fetch, calls } = fakeFetch({});
        expect(await probeProducer("ws://127.0.0.1:8765", { fetch })).toMatchObject({ ok: true, streamUrl: "ws://127.0.0.1:8765" });
        expect((await probeProducer("ws://127.0.0.1:8765", { fetch, token: "t" })).ok).toBe(false);
        expect((await probeProducer("http://10.1.1.1/sse", { fetch })).ok).toBe(false);
        expect((await probeProducer(RT, { fetch, token: "has space" })).error).toMatch(/printable ASCII/);
        expect(calls).toEqual([]);
    });

    it("contacts an http(s) stream URL and hangs up once its headers arrive", async () => {
        let aborted = false;
        const { fetch, calls } = fakeFetch({
            [`${INF}/events/sse`]: (_c, signal) => {
                signal?.addEventListener("abort", () => (aborted = true));
                return openStream(sse(infEvents), "text/event-stream", signal);
            },
            [`${INF}/missing`]: () => new Response("no", { status: 404 }),
        });
        const live = await probeProducer(`${INF}/events/sse`, { fetch, token: "tok" });
        expect(live).toMatchObject({ ok: true, streamUrl: `${INF}/events/sse`, error: null });
        expect(aborted).toBe(true);
        expect(calls[0]!.headers).toMatchObject({ Accept: "text/event-stream", Authorization: "Bearer tok" });
        expect(calls[0]!.credentials).toBe("omit");
        expect(await probeProducer(`${INF}/missing`, { fetch })).toMatchObject({ ok: false, corsSuspected: false });
        expect((await probeProducer(`${INF}/missing`, { fetch })).error).toMatch(/HTTP 404/);
        const dead = await probeProducer("http://127.0.0.1:9/sse", { fetch });
        expect(dead).toMatchObject({ ok: false, corsSuspected: true });
        expect(dead.error).toMatch(/could not reach/);
    });

    it("words stream selection failures plainly and warns about the global Runtime allowlist", async () => {
        const doc = discoveryDoc("sonder-runtime", "runtime", "rt-1", [{ transport: "ndjson", url: "/n" }]);
        const url = "http://127.0.0.1:11435/.well-known/sonder-telemetry";
        expect(selectStream(doc, url, { transport: "sse" }).message).toBe("the producer offers no sse stream");
        expect(selectStream({ ...doc, streams: [{ transport: "websocket", url: "/ws" }] }, url, { hasToken: true }).message).toBe(
            "the producer offers no usable stream (the websocket stream cannot carry a bearer token)",
        );
        const r = await probeProducer(RT, { fetch: fakeFetch({}).fetch });
        expect(r.error).toMatch(/SONDER_CORS_ORIGINS works too, but it also allows that origin to call admin routes/);
    });
});

describe("producer URL classification and presets", () => {
    it("classifies base, discovery and stream URLs", () => {
        expect(classifyProducerUrl("http://127.0.0.1:11435")).toMatchObject({
            kind: "base",
            discoveryUrl: "http://127.0.0.1:11435/.well-known/sonder-telemetry",
        });
        expect(classifyProducerUrl("https://node.example/")).toMatchObject({ kind: "base" });
        expect(classifyProducerUrl("http://127.0.0.1:1/.well-known/sonder-telemetry").kind).toBe("discovery");
        expect(classifyProducerUrl("http://127.0.0.1:8766/sse").kind).toBe("stream");
        // ws(s) URLs are always streams; the legacy default endpoint keeps working.
        expect(classifyProducerUrl("ws://127.0.0.1:8765").kind).toBe("stream");
        expect(classifyProducerUrl("ftp://127.0.0.1").ok).toBe(false);
    });

    it("lists the local Runtime, Inference, X-ray and fake producers", () => {
        expect(LOCAL_PRESETS.map((p) => [p.url, p.role])).toEqual([
            ["http://127.0.0.1:11435", "runtime"],
            ["http://127.0.0.1:11437", "inference"],
            ["http://127.0.0.1:11439", "system"],
            ["http://127.0.0.1:8766/sse", "fixture"],
        ]);
    });

    it("maps client states to producer card states", () => {
        expect(["idle", "connecting", "open", "reconnecting", "closed", "failed"].map((state) =>
            producerState({ state: state as Parameters<typeof producerState>[0]["state"] }),
        )).toEqual(["disconnected", "connecting", "live", "reconnecting", "disconnected", "failed"]);
    });
});

describe("connectLiveSession with a producer base URL (single-URL and desktop --connect path)", () => {
    const clients: LiveIngestClient[] = [];
    afterEach(async () => {
        await Promise.all(clients.splice(0).map((c) => c.stop()));
    });
    const connect = (store: SessionStore, url: string, fetch: ReturnType<typeof fakeFetch>["fetch"], headers?: Record<string, string>) => {
        const client = connectLiveSession(store, { url, fetch, headers, backoff: { initialMs: 5, maxMs: 10 } });
        clients.push(client);
        return client;
    };

    it("resolves the base URL through discovery and streams from the SSE stream", async () => {
        const { fetch, calls } = fakeFetch(runtimeRoutes());
        const store = new SessionStore();
        const client = connect(store, RT, fetch, { Authorization: "Bearer tok" });
        await waitFor(() => store.events.length === 2, "events");
        expect(calls.map((c) => c.url)).toEqual([`${RT}/.well-known/sonder-telemetry`, `${RT}/v1/observability/events`]);
        expect(calls.every((c) => c.headers.Authorization === "Bearer tok")).toBe(true);
        expect(client.status).toMatchObject({ state: "open", transport: "sse", url: RT });
    });

    it("retries an unreachable producer and fails on a refused discovery document", async () => {
        const down = fakeFetch({});
        const retrying = connect(new SessionStore(), RT, down.fetch);
        await waitFor(() => down.calls.length >= 2, "a discovery retry");
        expect(retrying.status.state).not.toBe("failed");
        expect(retrying.status.lastError).toMatch(/could not reach/);

        const refused = fakeFetch({
            [`${RT}/.well-known/sonder-telemetry`]: () =>
                Response.json({ ...discoveryDoc("sonder-runtime", "runtime", "rt-1"), schema: "sonder.telemetry.producer/2" }),
        });
        const client = connect(new SessionStore(), RT, refused.fetch);
        await waitFor(() => client.status.state === "failed", "failed");
        expect(client.status.lastError).toMatch(/unsupported discovery schema major/);
        expect(refused.calls).toHaveLength(1);
    });

    it("opens a stream URL directly, as before", async () => {
        const { fetch, calls } = fakeFetch(inferenceRoutes());
        const store = new SessionStore();
        connect(store, `${INF}/events/sse`, fetch);
        await waitFor(() => store.events.length === 2, "events");
        expect(calls.map((c) => c.url)).toEqual([`${INF}/events/sse`]);
    });
});
