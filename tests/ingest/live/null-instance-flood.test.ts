/**
 * cx-obs-004: an event that does not state its instance_id is not an instance change.
 */
import { setImmediate as nextTurn } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { LiveConnectionManager } from "../../../src/ingest/live/manager";
import { SessionStore } from "../../../src/replay/session";

const BASE = "http://127.0.0.1:11437";
async function pump(n = 20) { for (let i = 0; i < n; i += 1) { await nextTurn(); } }

function ev(seq: number) {
    return {
        schema: "sonder.observatory.event/1",
        event_id: `evt-${seq}-x`,
        sequence: seq,
        event_type: "request.started",
        wall_time: "2026-10-05T00:00:00.000Z",
        mono_ns: 1_000_000 + seq * 1_000,
        session_id: "ses",
        request_id: `req-${seq}`,
        producer: { name: "sonder-inference", version: "1.0.0", node_id: "node1", instance_id: null, role: "inference", synthetic: false },
        attributes: {},
    };
}

describe("cx-obs-004: events without instance_id do not flood the producer", () => {
    it("keeps health/node/discovery fetch counts flat and discovery attached", async () => {
        const calls = { discovery: 0, health: 0, node: 0 };
        const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
        const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
            if (input === `${BASE}/.well-known/sonder-telemetry`) {
                calls.discovery += 1;
                return Response.json({
                    schema: "sonder.telemetry.producer/1",
                    producer: { name: "sonder-inference", version: "1.0.0", node_id: "node1", instance_id: "inst-1", role: "inference", synthetic: false },
                    event_schema: "sonder.observatory.event/1",
                    sampling_level: "standard",
                    streams: [{ transport: "sse", url: "/events/sse" }],
                    resume: { header: "Last-Event-ID", query: "last_event_id", retained_events: 10, oldest_sequence: 0, next_sequence: 10 },
                    auth: { required: false, schemes: ["bearer"] },
                    clock: { mono_ns: "host-monotonic" },
                    links: { health: "/v1/sonder/health", node: "/v1/sonder/node" },
                });
            }
            if (input === `${BASE}/v1/sonder/health`) {
                calls.health += 1;
                return Response.json({ backends: [{ name: "ollama", available: true, capabilities: [] }], models: [], telemetry: { level: "standard" } });
            }
            if (input === `${BASE}/v1/sonder/node`) {
                calls.node += 1;
                return Response.json({ schema: "sonder.inference.node/1", node_id: "node1", platform: "windows", version: "1.0.0", synthetic: false, gpus: [], backends: [], models: [] });
            }
            if (input === `${BASE}/events/sse`) {
                return new Response(new ReadableStream<Uint8Array>({
                    start(c) { streams.push(c); init?.signal?.addEventListener("abort", () => { try { c.error(new DOMException("aborted", "AbortError")); } catch { /* */ } }); },
                }), { status: 200, headers: { "content-type": "text/event-stream" } });
            }
            return new Response("nf", { status: 404 });
        };
        const m = new LiveConnectionManager(new SessionStore(), { fetch, idleTimeoutMs: 0 });
        await m.add({ url: BASE });
        await pump();
        const baseline = { ...calls };
        for (let i = 0; i < 20; i += 1) {
            const e = ev(i);
            streams.at(-1)!.enqueue(new TextEncoder().encode(`id: ${e.event_id}\ndata: ${JSON.stringify(e)}\n\n`));
            await pump();
            await new Promise((r) => setTimeout(r, 60));
            await pump();
        }
        const after = m.list()[0]!;
        expect(after.discovery).not.toBeNull();
        expect(after.discovery?.producer.instance_id).toBe("inst-1");
        await m.disconnectAll();
        expect(calls.health - baseline.health).toBe(0);
        expect(calls.node - baseline.node).toBe(0);
        expect(calls.discovery - baseline.discovery).toBe(0);
    });
});
