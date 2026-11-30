/**
 * cx-obs-004: Bind cached health, discovery, and node snapshots to their producer instance.
 */
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseHealth, type ProducerHealth, type ProducerNode } from "../../../src/ingest/live/health";
import { LiveConnectionManager, type ProducerConnection } from "../../../src/ingest/live/manager";
import type { ProducerDiscovery } from "../../../src/protocol/discovery";
import type { ObservatoryEvent } from "../../../src/protocol/events";
import { SessionStore } from "../../../src/replay/session";
import { LiveController, liveNodeSnapshotOf } from "../../../src/renderer/liveController";

const BASE = "http://127.0.0.1:11437";

function makeEvent(instance: string, seq: number): ObservatoryEvent {
    return {
        schema: "sonder.observatory.event/1",
        event_id: `${instance}-${seq}`,
        sequence: seq,
        event_type: "request.started",
        wall_time: "2026-10-05T00:00:00.000Z",
        mono_ns: 1_000_000 + seq * 1_000,
        session_id: `ses-${instance}`,
        request_id: `req-${seq}`,
        producer: { name: "sonder-inference", version: "1.0.0", node_id: "node1", instance_id: instance, role: "inference", synthetic: false },
        attributes: {},
    };
}

function discoveryFor(instance: string, level: "metrics" | "standard" | "deep" = "standard"): ProducerDiscovery {
    return {
        schema: "sonder.telemetry.producer/1",
        producer: { name: "sonder-inference", version: "1.0.0", node_id: "node1", instance_id: instance, role: "inference", synthetic: false },
        event_schema: "sonder.observatory.event/1",
        sampling_level: level,
        streams: [{ transport: "sse", url: "/events/sse" }],
        resume: { header: "Last-Event-ID", query: "last_event_id", retained_events: 10, oldest_sequence: 0, next_sequence: 10 },
        auth: { required: false, schemes: ["bearer"] },
        clock: { mono_ns: "host-monotonic" },
        links: { health: "/v1/sonder/health", node: "/v1/sonder/node" },
    };
}

function healthFor(instance: string, backend: string, freeBlocks: number, level = "standard") {
    return {
        instance_id: instance,
        backends: [{ name: backend, available: true, capabilities: ["streaming"] }],
        models: [{ id: `model-${instance}`, backend }],
        telemetry: { level },
        scheduler: { mode: "automatic", active: true, kv: { total_blocks: 100, free_blocks: freeBlocks } },
    };
}

function nodeFor(instance: string, freeMib: number) {
    return {
        schema: "sonder.inference.node/1",
        node_id: "node1",
        instance_id: instance,
        platform: "windows",
        version: "1.0.0",
        synthetic: false,
        gpus: [
            {
                id: "Vulkan0",
                name: "RTX 5070 Ti",
                dedicated_total_mib: 16_384,
                dedicated_free_mib: freeMib,
                effective_vram_mib: 16_384,
                effective_free_vram_mib: freeMib,
                is_integrated_uma: false,
            },
        ],
        combined_gpu_vram_mib: 16_384,
        capabilities: { hybrid_gpu_spread: true },
        backends: [{ name: "llamaserver", available: true, capabilities: ["vulkan"] }],
        models: [{ id: `model-${instance}`, backend: "llamaserver" }],
    };
}

async function pump(): Promise<void> {
    for (let i = 0; i < 10; i += 1) {
        await nextTurn();
    }
}

const managers: LiveConnectionManager[] = [];

afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(managers.splice(0).map((m) => m.disconnectAll()));
});

describe("cx-obs-004: bind cached snapshots to producer instance", () => {
    it("parses instance_id into ProducerHealth and omits it when absent", () => {
        const direct = parseHealth({
            instance_id: "inf-42",
            backends: [{ name: "ollama", available: true, capabilities: [] }],
            models: [],
        });
        expect(direct?.instanceId).toBe("inf-42");

        const nested = parseHealth({
            producer: { instance_id: "inf-99" },
            backends: [{ name: "ollama", available: true, capabilities: [] }],
            models: [],
        });
        expect(nested?.instanceId).toBe("inf-99");

        const legacy = parseHealth({
            backends: [{ name: "ollama", available: true, capabilities: [] }],
            models: [],
        });
        expect(legacy).not.toBeNull();
        expect("instanceId" in legacy!).toBe(false);
    });

    it("invalidates cached health/discovery/node when wire events switch to a restarted instance and re-polls", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        let activeInstance = "inst-1";
        let gateRepoll = false;
        const releaseRepolls: (() => void)[] = [];
        const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
        const calls = { discovery: 0, health: 0, node: 0 };

        const maybeGate = async <T>(make: () => T): Promise<T> => {
            if (gateRepoll) {
                await new Promise<void>((resolve) => releaseRepolls.push(resolve));
            }
            return make();
        };

        const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
            if (input === `${BASE}/.well-known/sonder-telemetry`) {
                calls.discovery += 1;
                return maybeGate(() => Response.json(discoveryFor(activeInstance, activeInstance === "inst-1" ? "metrics" : "deep")));
            }
            if (input === `${BASE}/v1/sonder/health`) {
                calls.health += 1;
                return maybeGate(() =>
                    Response.json(
                        activeInstance === "inst-1"
                            ? healthFor("inst-1", "ollama", 10, "metrics")
                            : healthFor("inst-2", "llamaserver", 95, "deep"),
                    ),
                );
            }
            if (input === `${BASE}/v1/sonder/node`) {
                calls.node += 1;
                return maybeGate(() => Response.json(nodeFor(activeInstance, activeInstance === "inst-1" ? 12_000 : 7_000)));
            }
            if (input === `${BASE}/events/sse`) {
                return new Response(
                    new ReadableStream<Uint8Array>({
                        start(controller) {
                            streams.push(controller);
                            init?.signal?.addEventListener("abort", () => {
                                try {
                                    controller.error(new DOMException("aborted", "AbortError"));
                                } catch {
                                    // closed
                                }
                            });
                        },
                    }),
                    { status: 200, headers: { "content-type": "text/event-stream" } },
                );
            }
            return new Response("not found", { status: 404 });
        };

        const m = new LiveConnectionManager(new SessionStore(), { fetch, idleTimeoutMs: 0 });
        managers.push(m);
        await m.add({ url: BASE });
        await pump();

        const before = m.list()[0]!;
        expect(before.identity?.instance_id).toBe("inst-1");
        expect(before.health?.instanceId).toBe("inst-1");
        expect(before.health?.backends[0]?.name).toBe("ollama");
        expect(before.node?.instanceId).toBe("inst-1");
        expect(before.discovery?.producer.instance_id).toBe("inst-1");

        // Producer restarts on the same endpoint with a new instance_id; hold the re-poll responses
        // so we can assert stale inst-1 snapshots are cleared immediately before re-poll settles.
        activeInstance = "inst-2";
        gateRepoll = true;
        const ev = makeEvent("inst-2", 0);
        streams.at(-1)!.enqueue(new TextEncoder().encode(`id: ${ev.event_id}\ndata: ${JSON.stringify(ev)}\n\n`));
        await pump();
        await vi.advanceTimersByTimeAsync(50);
        await pump();

        const mid = m.list()[0]!;
        expect(mid.identity?.instance_id).toBe("inst-2");
        expect(mid.health).toBeNull();
        expect(mid.healthFresh).toBe(false);
        expect(mid.node).toBeNull();
        expect(mid.discovery).toBeNull();

        // Release re-poll responses: inst-2 snapshots populate cleanly.
        gateRepoll = false;
        while (releaseRepolls.length > 0) {
            releaseRepolls.shift()!();
        }
        await pump();

        const after = m.list()[0]!;
        expect(after.identity?.instance_id).toBe("inst-2");
        expect(after.health?.instanceId).toBe("inst-2");
        expect(after.health?.backends[0]?.name).toBe("llamaserver");
        expect(after.health?.scheduler?.kv?.freeBlocks).toBe(95);
        expect(after.healthFresh).toBe(true);
        expect(after.node?.instanceId).toBe("inst-2");
        expect(after.node?.gpus[0]?.effectiveFreeVramMib).toBe(7_000);
        expect(after.discovery?.producer.instance_id).toBe("inst-2");
        expect(calls.health).toBeGreaterThanOrEqual(2);
        expect(calls.node).toBeGreaterThanOrEqual(2);
        expect(calls.discovery).toBeGreaterThanOrEqual(2);
    });

    it("rejects mismatched health, node, and discovery snapshots in LiveController", () => {
        const ctrl = new LiveController(new SessionStore(), {
            onAppend: vi.fn(),
            onBeforeAddProducer: vi.fn(),
            onEditFill: vi.fn(),
            onRender: vi.fn(),
            onQueueRender: vi.fn(),
        });
        const staleHealth: ProducerHealth = {
            instanceId: "inst-old",
            backends: [{ name: "ollama", available: true, capabilities: ["streaming"] }],
            models: [{ id: "old-model", backend: "ollama" }],
            telemetryLevel: "metrics",
            scheduler: { mode: "automatic", active: true, kv: null, counters: null },
        };
        const staleNode: ProducerNode = {
            schema: "sonder.inference.node/1",
            nodeId: "node1",
            instanceId: "inst-old",
            platform: "windows",
            version: "1.0.0",
            synthetic: false,
            gpus: [],
            combinedGpuVramMib: 16_384,
            gpuPool: null,
            capabilities: {},
            backends: [],
            models: [],
        };
        const mismatched: ProducerConnection = {
            id: "producer-1",
            url: BASE,
            label: null,
            hasToken: false,
            streamUrl: `${BASE}/events/sse`,
            discovery: discoveryFor("inst-old", "metrics"),
            identity: { name: "sonder-inference", version: "1.0.0", node_id: "node1", instance_id: "inst-new", role: "inference", synthetic: false },
            health: staleHealth,
            healthFresh: true,
            node: staleNode,
            status: {
                state: "open",
                url: `${BASE}/events/sse`,
                transport: "sse",
                loopback: true,
                warning: null,
                attempts: 1,
                reconnects: 0,
                retryInMs: null,
                lastEventId: null,
                resumeRequested: false,
                received: 1,
                appended: 1,
                dropped: 0,
                rejected: 0,
                buffered: 0,
                bufferCapacity: 100,
                batches: 1,
                lastError: null,
            },
        };
        (ctrl as unknown as { activeConnections: ProducerConnection[] }).activeConnections = [mismatched];

        const hbi = ctrl.healthByInstance();
        expect(hbi.map.has("inst-new")).toBe(false);
        expect(hbi.schedulers.has("inst-new")).toBe(false);
        expect(hbi.levels.has("inst-new")).toBe(false);
        expect(liveNodeSnapshotOf(mismatched)).toBeNull();
        expect(ctrl.nodeByInstance().map.size).toBe(0);

        // Matching instance snapshots are accepted.
        const matching: ProducerConnection = {
            ...mismatched,
            discovery: discoveryFor("inst-new", "deep"),
            health: { ...staleHealth, instanceId: "inst-new", telemetryLevel: "deep" },
            node: { ...staleNode, instanceId: "inst-new" },
        };
        (ctrl as unknown as { activeConnections: ProducerConnection[] }).activeConnections = [matching];
        const hbiOk = ctrl.healthByInstance();
        expect(hbiOk.map.get("inst-new")).toHaveLength(1);
        expect(hbiOk.schedulers.has("inst-new")).toBe(true);
        expect(hbiOk.levels.get("inst-new")).toBe("deep");
        expect(liveNodeSnapshotOf(matching)?.instanceId).toBe("inst-new");
        expect(ctrl.nodeByInstance().map.get("inst-new")?.instanceId).toBe("inst-new");
    });
});
