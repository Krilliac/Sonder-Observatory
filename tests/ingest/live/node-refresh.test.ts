/**
 * cx-obs-003: Refresh `/v1/sonder/node` inventory/residency on reconnect and periodic health polls,
 * and prefer fresh `/v1/sonder/health` dynamic GPU/memory/model fields over a stale node document
 * in `liveNodeSnapshotOf`.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LiveIngestStatus } from "../../../src/ingest/live/client";
import type { HealthGpuDevice, HealthGpuPool, ProducerHealth, ProducerNode } from "../../../src/ingest/live/health";
import { HEALTH_POLL_MS, LiveConnectionManager, type ProducerConnection } from "../../../src/ingest/live/manager";
import type { ProducerDiscovery } from "../../../src/protocol/discovery";
import { SessionStore } from "../../../src/replay/session";
import { liveNodeSnapshotOf } from "../../../src/renderer/liveController";

const BASE = "http://127.0.0.1:11437";

function discoveryDoc(): ProducerDiscovery {
    return {
        schema: "sonder.telemetry.producer/1",
        producer: { name: "sonder-inference", version: "1.0.0", node_id: "node1", instance_id: "inf-1", role: "inference", synthetic: false },
        event_schema: "sonder.observatory.event/1",
        streams: [{ transport: "sse", url: "/events/sse" }],
        resume: { header: "Last-Event-ID", query: "last_event_id", retained_events: 0, oldest_sequence: 0, next_sequence: 0 },
        auth: { required: false, schemes: ["bearer"] },
        clock: { mono_ns: "host-monotonic" },
        links: { health: "/v1/sonder/health", node: "/v1/sonder/node" },
    };
}

function openEmptySse(signal: AbortSignal | undefined): Response {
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

function makeGpu(freeMib: number): HealthGpuDevice {
    return {
        id: "Vulkan0",
        name: "RTX 5070 Ti",
        vendor: "NVIDIA",
        vendorId: 0x10de,
        deviceId: 0x2c05,
        dedicatedTotalMib: 16_384,
        dedicatedFreeMib: freeMib,
        sharedTotalMib: null,
        effectiveVramMib: 16_384,
        effectiveFreeVramMib: freeMib,
        isIntegratedUma: false,
        backendHint: "vulkan",
        source: "vulkan",
    };
}

function makePool(freeMib: number): HealthGpuPool {
    return {
        discreteVramMib: 16_384,
        integratedUmaVramMib: 0,
        combinedGpuVramMib: 16_384,
        discreteFreeVramMib: freeMib,
        integratedUmaFreeVramMib: 0,
        combinedFreeGpuVramMib: freeMib,
        discreteGpuCount: 1,
        integratedUmaGpuCount: 0,
        hybridVulkanPoolAvailable: false,
        recommendedDevices: ["Vulkan0"],
        llamaArgDevice: "Vulkan0",
    };
}

function rawNodeDoc(freeMib: number, models: { id: string; backend: string }[]) {
    return {
        schema: "sonder.inference.node/1",
        node_id: "node1",
        instance_id: "inf-1",
        platform: "windows",
        version: "1.0.0",
        synthetic: false,
        gpus: [
            {
                id: "Vulkan0",
                name: "RTX 5070 Ti",
                vendor: "NVIDIA",
                dedicated_total_mib: 16_384,
                dedicated_free_mib: freeMib,
                effective_vram_mib: 16_384,
                effective_free_vram_mib: freeMib,
                is_integrated_uma: false,
            },
        ],
        gpu_pool: {
            discrete_vram_mib: 16_384,
            combined_gpu_vram_mib: 16_384,
            discrete_free_vram_mib: freeMib,
            combined_free_gpu_vram_mib: freeMib,
            discrete_gpu_count: 1,
            integrated_uma_gpu_count: 0,
            hybrid_vulkan_pool_available: false,
            recommended_devices: ["Vulkan0"],
            llama_arg_device: "Vulkan0",
        },
        combined_gpu_vram_mib: 16_384,
        capabilities: { hybrid_gpu_spread: true },
        backends: [{ name: "llamaserver", available: true, capabilities: ["vulkan"] }],
        models,
    };
}

function rawHealthDoc(freeMib: number, models: { id: string; backend: string }[]) {
    return {
        backends: [{ name: "llamaserver", available: true, capabilities: ["vulkan"] }],
        models,
        telemetry: { level: "standard" },
        scheduler: { mode: "automatic", active: true, kv: { total_blocks: 100, free_blocks: 80 } },
        gpus: rawNodeDoc(freeMib, models).gpus,
        gpu_pool: rawNodeDoc(freeMib, models).gpu_pool,
        combined_gpu_vram_mib: 16_384,
    };
}

function clientOf(m: LiveConnectionManager): { update: (patch: Partial<LiveIngestStatus>) => void } {
    const entries = (m as unknown as { entries: Map<string, { client: { update: (p: Partial<LiveIngestStatus>) => void } }> }).entries;
    return [...entries.values()][0]!.client;
}

const settle = async (): Promise<void> => {
    for (let i = 0; i < 6; i++) {
        await Promise.resolve();
    }
};

const managers: LiveConnectionManager[] = [];

afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(managers.splice(0).map((m) => m.disconnectAll()));
});

describe("cx-obs-003: node inventory refresh and fresh-health precedence", () => {
    it("re-fetches /v1/sonder/node when stream reconnects from reconnecting to open", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        let nodeCalls = 0;
        let currentFreeMib = 12_000;
        let currentModels = [{ id: "qwen3:14b", backend: "llamaserver" }];

        const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
            if (input === `${BASE}/.well-known/sonder-telemetry`) {
                return Response.json(discoveryDoc());
            }
            if (input === `${BASE}/v1/sonder/health`) {
                // Server without scheduler (no periodic health poll); reconnect must still refresh node.
                return Response.json({ backends: [{ name: "llamaserver", available: true, capabilities: ["vulkan"] }], models: currentModels });
            }
            if (input === `${BASE}/v1/sonder/node`) {
                nodeCalls += 1;
                return Response.json(rawNodeDoc(currentFreeMib, currentModels));
            }
            if (input === `${BASE}/events/sse`) {
                return openEmptySse(init?.signal ?? undefined);
            }
            return new Response("not found", { status: 404 });
        };

        const m = new LiveConnectionManager(new SessionStore(), { fetch, idleTimeoutMs: 0 });
        managers.push(m);
        await m.add({ url: BASE });
        await settle();

        expect(nodeCalls).toBe(1);
        expect(m.list()[0]!.node?.gpus[0]?.effectiveFreeVramMib).toBe(12_000);
        expect(m.list()[0]!.node?.models.map((x) => x.id)).toEqual(["qwen3:14b"]);

        currentFreeMib = 4_096;
        currentModels = [
            { id: "qwen3:14b", backend: "llamaserver" },
            { id: "qwen3:32b", backend: "llamaserver" },
        ];

        clientOf(m).update({ state: "reconnecting" });
        clientOf(m).update({ state: "open" });
        await settle();

        expect(nodeCalls).toBe(2);
        expect(m.list()[0]!.node?.gpus[0]?.effectiveFreeVramMib).toBe(4_096);
        expect(m.list()[0]!.node?.models.map((x) => x.id)).toEqual(["qwen3:14b", "qwen3:32b"]);
    });

    it("periodically refreshes /v1/sonder/node during active health polling", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        let nodeCalls = 0;
        let currentFreeMib = 14_000;
        let currentModels = [{ id: "qwen3:14b", backend: "llamaserver" }];

        const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
            if (input === `${BASE}/.well-known/sonder-telemetry`) {
                return Response.json(discoveryDoc());
            }
            if (input === `${BASE}/v1/sonder/health`) {
                return Response.json(rawHealthDoc(currentFreeMib, currentModels));
            }
            if (input === `${BASE}/v1/sonder/node`) {
                nodeCalls += 1;
                return Response.json(rawNodeDoc(currentFreeMib, currentModels));
            }
            if (input === `${BASE}/events/sse`) {
                return openEmptySse(init?.signal ?? undefined);
            }
            return new Response("not found", { status: 404 });
        };

        const m = new LiveConnectionManager(new SessionStore(), { fetch, idleTimeoutMs: 0 });
        managers.push(m);
        await m.add({ url: BASE });
        await settle();

        expect(nodeCalls).toBe(1);
        currentFreeMib = 7_500;
        currentModels = [];

        // Advance through 6 health poll intervals to trigger periodic node refresh.
        for (let i = 0; i < 6; i++) {
            await vi.advanceTimersByTimeAsync(HEALTH_POLL_MS);
            await settle();
        }

        expect(nodeCalls).toBeGreaterThanOrEqual(2);
        expect(m.list()[0]!.node?.gpus[0]?.effectiveFreeVramMib).toBe(7_500);
        expect(m.list()[0]!.node?.models).toEqual([]);
    });

    it("liveNodeSnapshotOf prefers fresh health gpus/pool/models over stale node while keeping static node metadata", () => {
        const staleNode: ProducerNode = {
            schema: "sonder.inference.node/1",
            nodeId: "node1",
            instanceId: "inf-1",
            platform: "windows",
            version: "1.0.0",
            synthetic: false,
            gpus: [makeGpu(14_000)],
            combinedGpuVramMib: 16_384,
            gpuPool: makePool(14_000),
            capabilities: { hybrid_gpu_spread: true },
            backends: [{ name: "llamaserver", available: true, capabilities: ["vulkan"] }],
            models: [{ id: "stale-model", backend: "llamaserver" }],
        };
        const freshHealth: ProducerHealth = {
            backends: [{ name: "llamaserver", available: true, capabilities: ["vulkan", "streaming"] }],
            models: [{ id: "loaded-now", backend: "llamaserver" }],
            telemetryLevel: "standard",
            gpus: [makeGpu(5_000)],
            gpuPool: makePool(5_000),
            combinedGpuVramMib: 16_384,
        };
        const conn: ProducerConnection = {
            id: "producer-1",
            url: BASE,
            label: "node1",
            hasToken: false,
            streamUrl: `${BASE}/events/sse`,
            discovery: null,
            identity: { name: "sonder-inference", version: "1.0.0", node_id: "node1", instance_id: "inf-1", role: "inference", synthetic: false },
            health: freshHealth,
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
                received: 0,
                appended: 0,
                dropped: 0,
                rejected: 0,
                buffered: 0,
                bufferCapacity: 100,
                batches: 0,
                lastError: null,
            },
        };

        const snap = liveNodeSnapshotOf(conn)!;
        // Dynamic inventory & residency come from fresh health.
        expect(snap.gpus[0]!.effectiveFreeVramMib).toBe(5_000);
        expect(snap.gpuPool?.combinedFreeGpuVramMib).toBe(5_000);
        expect(snap.models).toEqual([{ id: "loaded-now", backend: "llamaserver" }]);
        expect(snap.modelCount).toBe(1);
        // Static identity & capabilities stay from node.
        expect(snap.nodeId).toBe("node1");
        expect(snap.platform).toBe("windows");
        expect(snap.capabilities).toEqual({ hybrid_gpu_spread: true });

        // Unloading all models in fresh health overrides stale node.models even when empty.
        const unloadedSnap = liveNodeSnapshotOf({
            ...conn,
            health: { ...freshHealth, models: [] },
        })!;
        expect(unloadedSnap.models).toEqual([]);
        expect(unloadedSnap.modelCount).toBe(0);

        // When health is stale (healthFresh: false), node inventory is used.
        const staleSnap = liveNodeSnapshotOf({ ...conn, healthFresh: false })!;
        expect(staleSnap.gpus[0]!.effectiveFreeVramMib).toBe(14_000);
        expect(staleSnap.models).toEqual([{ id: "stale-model", backend: "llamaserver" }]);
    });
});
