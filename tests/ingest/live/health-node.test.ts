/**
 * Producer health GPU inventory (`gpus[]`, `gpu_pool`, `combined_gpu_vram_mib`),
 * `/v1/sonder/node` (`links.node`) parsing, strict SSRF host/origin/redirect
 * guards, and LiveConnectionManager integration.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
    MAX_NODE_BYTES,
    fetchProducerNode,
    healthUrl,
    isAllowedNodeHost,
    nodeUrl,
    parseGpuInventory,
    parseGpuPool,
    parseHealth,
    parseNode,
} from "../../../src/ingest/live/health";
import { HEALTH_POLL_MS, HEALTH_SNAPSHOT_MAX_AGE_MS, LiveConnectionManager, freshScheduler, healthSnapshotMaxAgeMs } from "../../../src/ingest/live/manager";
import { LiveController } from "../../../src/renderer/liveController";
import type { ProducerDiscovery } from "../../../src/protocol/discovery";
import { SessionStore } from "../../../src/replay/session";

const NODE1_GPUS = [
    {
        id: "gpu:0",
        name: "AMD Radeon RX 9060 XT",
        vendor: "AMD",
        vendor_id: 0x1002,
        device_id: 0x7590,
        dedicated_total_mib: 16_384,
        dedicated_free_mib: 14_336,
        shared_total_mib: 16_384,
        effective_vram_mib: 16_384,
        effective_free_vram_mib: 14_336,
        is_integrated_uma: false,
        backend_hint: "Vulkan0",
        source: "dxgi",
    },
    {
        id: "gpu:1",
        name: "AMD Radeon 780M Graphics",
        vendor: "AMD",
        vendor_id: 0x1002,
        device_id: 0x15bf,
        dedicated_total_mib: 512,
        dedicated_free_mib: 14_000,
        shared_total_mib: 16_384,
        effective_vram_mib: 16_384,
        effective_free_vram_mib: 14_000,
        is_integrated_uma: true,
        backend_hint: "Vulkan1",
        source: "dxgi",
    },
];

const NODE1_POOL = {
    discrete_vram_mib: 16_384,
    integrated_uma_vram_mib: 16_384,
    combined_gpu_vram_mib: 32_768,
    discrete_free_vram_mib: 14_336,
    integrated_uma_free_vram_mib: 14_000,
    combined_free_gpu_vram_mib: 28_336,
    discrete_gpu_count: 1,
    integrated_uma_gpu_count: 1,
    hybrid_vulkan_pool_available: true,
    recommended_devices: ["Vulkan0", "Vulkan1"],
    llama_arg_device: "Vulkan0,Vulkan1",
};

const NODE1_DOC = {
    schema: "sonder.inference.node/1",
    node_id: "node1",
    instance_id: "inf-node1-001",
    platform: "windows",
    version: "0.4.0",
    synthetic: false,
    gpus: NODE1_GPUS,
    combined_gpu_vram_mib: 32_768,
    gpu_pool: NODE1_POOL,
    backends: [{ name: "llamaserver", available: true, capabilities: ["streaming", "vulkan"] }],
    models: [{ id: "qwen3:32b", backend: "llamaserver" }],
    capabilities: {
        hybrid_gpu_spread: true,
        multi_gpu: true,
        uma_telemetry: true,
    },
};

function discoveryDoc(links: Record<string, string>): ProducerDiscovery {
    return {
        schema: "sonder.telemetry.producer/1",
        producer: {
            name: "sonder-inference",
            version: "0.4.0",
            node_id: "node1",
            instance_id: "inf-node1-001",
            role: "inference",
            synthetic: false,
        },
        event_schema: "sonder.observatory.event/1",
        streams: [{ transport: "sse", url: "/events/sse" }],
        resume: { header: "Last-Event-ID", query: "last_event_id", retained_events: 0, oldest_sequence: 0, next_sequence: 0 },
        auth: { required: false, schemes: ["bearer"] },
        clock: { mono_ns: "host-monotonic" },
        links,
    };
}

function openEmptySse(signal: AbortSignal | undefined): Response {
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(new TextEncoder().encode(": connected\n\n"));
            signal?.addEventListener("abort", () => {
                try {
                    controller.error(new DOMException("aborted", "AbortError"));
                } catch {
                    // closed
                }
            });
        },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } });
}

const managers: LiveConnectionManager[] = [];

afterEach(async () => {
    await Promise.all(managers.splice(0).map((m) => m.disconnectAll()));
});

async function waitFor(check: () => boolean, what: string, timeoutMs = 3000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!check()) {
        if (Date.now() > deadline) {
            throw new Error(`timed out waiting for ${what}`);
        }
        await new Promise((r) => setTimeout(r, 5));
    }
}

describe("parseHealth / parseGpuInventory / parseGpuPool / parseNode", () => {
    it("omits optional GPU fields from legacy /v1/sonder/health responses without gpus[]", () => {
        const parsed = parseHealth({
            status: "ready",
            backends: [{ name: "ollama", available: true, capabilities: ["streaming"] }],
            models: [{ id: "qwen3:14b", backend: "ollama" }],
            telemetry: { level: "standard" },
        });
        expect(parsed).toEqual({
            backends: [{ name: "ollama", available: true, capabilities: ["streaming"] }],
            models: [{ id: "qwen3:14b", backend: "ollama" }],
            telemetryLevel: "standard",
        });
        expect("gpus" in parsed!).toBe(false);
        expect("gpuPool" in parsed!).toBe(false);
        expect("combinedGpuVramMib" in parsed!).toBe(false);
    });

    it("parses gpus[], gpu_pool, and combined_gpu_vram_mib from /v1/sonder/health", () => {
        const parsed = parseHealth({
            backends: [{ name: "llamaserver", available: true, capabilities: ["vulkan"] }],
            models: [{ id: "qwen3:32b", backend: "llamaserver" }],
            telemetry: { level: "full" },
            gpus: NODE1_GPUS,
            gpu_pool: NODE1_POOL,
            combined_gpu_vram_mib: 32_768,
        });
        expect(parsed).not.toBeNull();
        expect(parsed!.gpus).toHaveLength(2);
        expect(parsed!.gpus![0]).toMatchObject({
            id: "gpu:0",
            name: "AMD Radeon RX 9060 XT",
            effectiveVramMib: 16_384,
            isIntegratedUma: false,
            backendHint: "Vulkan0",
        });
        expect(parsed!.gpus![1]).toMatchObject({
            id: "gpu:1",
            name: "AMD Radeon 780M Graphics",
            dedicatedTotalMib: 512,
            sharedTotalMib: 16_384,
            effectiveVramMib: 16_384,
            effectiveFreeVramMib: 14_000,
            isIntegratedUma: true,
            backendHint: "Vulkan1",
        });
        expect(parsed!.gpuPool).toMatchObject({
            discreteVramMib: 16_384,
            integratedUmaVramMib: 16_384,
            combinedGpuVramMib: 32_768,
            hybridVulkanPoolAvailable: true,
            recommendedDevices: ["Vulkan0", "Vulkan1"],
            llamaArgDevice: "Vulkan0,Vulkan1",
        });
        expect(parsed!.combinedGpuVramMib).toBe(32_768);
    });

    it("parses full sonder.inference.node/1 documents and rejects invalid shapes/schemas", () => {
        const node = parseNode(NODE1_DOC);
        expect(node).not.toBeNull();
        expect(node!.schema).toBe("sonder.inference.node/1");
        expect(node!.nodeId).toBe("node1");
        expect(node!.instanceId).toBe("inf-node1-001");
        expect(node!.platform).toBe("windows");
        expect(node!.version).toBe("0.4.0");
        expect(node!.synthetic).toBe(false);
        expect(node!.gpus).toHaveLength(2);
        expect(node!.combinedGpuVramMib).toBe(32_768);
        expect(node!.gpuPool?.hybridVulkanPoolAvailable).toBe(true);
        expect(node!.capabilities).toEqual({
            hybrid_gpu_spread: true,
            multi_gpu: true,
            uma_telemetry: true,
        });

        expect(parseNode(null)).toBeNull();
        expect(parseNode({})).toBeNull();
        expect(parseNode({ schema: "other.service/1", gpus: NODE1_GPUS })).toBeNull();
        expect(parseGpuPool({})).toBeNull();
    });

    it("caps oversized GPU arrays, recommended_devices lists, and text fields cleanly", () => {
        const manyGpus = Array.from({ length: 100 }, (_, i) => ({
            id: `gpu:${i}`,
            name: "X".repeat(500),
            effective_vram_mib: 1024,
        }));
        const gpus = parseGpuInventory(manyGpus);
        expect(gpus).toHaveLength(64);
        expect(gpus[0]!.name.length).toBe(256);

        const pool = parseGpuPool({
            recommended_devices: Array.from({ length: 80 }, (_, i) => `Vulkan${i}`),
        });
        expect(pool?.recommendedDevices).toHaveLength(32);
    });
});

describe("parseHealth scheduler snapshot", () => {
    const base = { backends: [{ name: "ollama", available: true, capabilities: [] }] };
    const kv = {
        scope: "logical", block_size_tokens: 16, total_blocks: 4096, free_blocks: 4000, cached_blocks: 5, pinned_blocks: 7,
        shared_blocks: 2, sequences: 3, prefix_hit_blocks: 9, avoided_prefill_tokens: 144, evictions: 1,
    };

    it("parses a full scheduler block", () => {
        const counters = { steps: 10, queued_sequences: 2, batch_token_occupancy: 0.5, preemptions: { kv_pressure: 1, swap: 0 } };
        const s = parseHealth({ ...base, scheduler: { mode: "automatic", active: true, kv, counters } })!.scheduler!;
        expect(s.mode).toBe("automatic");
        expect(s.active).toBe(true);
        expect(s.kv).toEqual({
            scope: "logical", blockSizeTokens: 16, totalBlocks: 4096, freeBlocks: 4000, cachedBlocks: 5, pinnedBlocks: 7,
            sharedBlocks: 2, sequences: 3, prefixHitBlocks: 9, avoidedPrefillTokens: 144, evictions: 1,
        });
        expect(s.counters!.values).toEqual(new Map([["steps", 10], ["queued_sequences", 2], ["batch_token_occupancy", 0.5]]));
        expect(s.counters!.preemptions).toEqual(new Map([["kv_pressure", 1], ["swap", 0]]));
    });

    it("never throws on malformed input and nulls bad fields", () => {
        for (const bad of [null, 5, "x", [], true]) {
            expect(parseHealth({ ...base, scheduler: bad })!.scheduler).toBeUndefined();
        }
        const s = parseHealth({
            ...base,
            scheduler: { mode: 7, active: "yes", kv: { total_blocks: -1, free_blocks: "3", pinned_blocks: 1.5, evictions: 2 }, counters: { steps: -4, x: "a", preemptions: 3 } },
        })!.scheduler!;
        expect(s).toMatchObject({ mode: null, active: null });
        expect(s.kv).toMatchObject({ totalBlocks: null, freeBlocks: null, pinnedBlocks: null, evictions: 2 });
        expect(s.counters).toEqual({ values: new Map(), preemptions: new Map() });
        expect(parseHealth({ ...base, scheduler: { kv: [], counters: "no" } })!.scheduler).toEqual({ mode: null, active: null, kv: null, counters: null });
    });

    it("keeps a top-level key that looks like a flattened preemption separate and treats a __proto__ key as plain data", () => {
        const counters = JSON.parse('{"preemptions.swap": 4, "__proto__": 9, "preemptions": {"swap": 1}}');
        const s = parseHealth({ ...base, scheduler: { counters } })!.scheduler!;
        expect(s.counters!.values.get("preemptions.swap")).toBe(4);
        expect(s.counters!.preemptions.get("swap")).toBe(1);
        expect(Object.getPrototypeOf(s.counters!.values)).toBe(Map.prototype);
    });

    it("leaves scheduler absent on older servers", () => {
        expect("scheduler" in parseHealth(base)!).toBe(false);
    });

    it("mode off with null kv and counters", () => {
        const s = parseHealth({ ...base, scheduler: { mode: "off", active: false, kv: null, counters: null } })!.scheduler!;
        expect(s).toEqual({ mode: "off", active: false, kv: null, counters: null });
    });
});

describe("LiveConnectionManager health re-poll", () => {
    const base = "http://127.0.0.1:11437";
    const settle = async (): Promise<void> => {
        for (let i = 0; i < 8; i++) {
            await new Promise((r) => setImmediate(r));
            await vi.advanceTimersByTimeAsync(0);
        }
    };
    const advance = async (ms: number): Promise<void> => {
        await vi.advanceTimersByTimeAsync(ms);
        await settle();
    };
    const healthBody = (free: number) => ({
        backends: [{ name: "llamaserver", available: true, capabilities: [] }],
        scheduler: { mode: "automatic", active: true, kv: { total_blocks: 100, free_blocks: free }, counters: null },
    });
    function harness(healthReply: (n: number) => Response | Error) {
        const calls = { health: 0, auth: [] as (string | undefined)[], concurrent: 0, maxConcurrent: 0 };
        const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
            if (input === `${base}/.well-known/sonder-telemetry`) {
                return Response.json(discoveryDoc({ health: "/v1/sonder/health" }));
            }
            if (input === `${base}/v1/sonder/health`) {
                calls.health += 1;
                calls.auth.push(((init?.headers as Record<string, string> | undefined) ?? {}).Authorization);
                calls.concurrent += 1;
                calls.maxConcurrent = Math.max(calls.maxConcurrent, calls.concurrent);
                try {
                    const r = healthReply(calls.health);
                    if (r instanceof Error) {
                        throw r;
                    }
                    return r;
                } finally {
                    calls.concurrent -= 1;
                }
            }
            if (input === `${base}/events/sse`) {
                return openEmptySse(init?.signal ?? undefined);
            }
            throw new TypeError(`unexpected url ${input}`);
        };
        return { fetch, calls };
    }

    afterEach(() => {
        vi.useRealTimers();
    });

    it("re-polls every HEALTH_POLL_MS with the bearer token, records arrival time, and stops on disconnect", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        vi.setSystemTime(1_000_000);
        const h = harness((n) => Response.json(healthBody(100 - n)));
        const m = new LiveConnectionManager(new SessionStore(), { fetch: h.fetch });
        managers.push(m);
        await m.add({ url: base, token: "tok" });
        await settle();
        expect(h.calls.health).toBe(1);
        expect(m.list()[0]!.health!.scheduler!.kv!.freeBlocks).toBe(99);
        expect(m.list()[0]!.health!.receivedAtMs).toBe(1_000_000);

        await advance(HEALTH_POLL_MS - 1);
        expect(h.calls.health).toBe(1);
        await advance(1);
        expect(h.calls.health).toBe(2);
        expect(m.list()[0]!.health!.scheduler!.kv!.freeBlocks).toBe(98);
        expect(m.list()[0]!.health!.receivedAtMs).toBe(1_000_000 + HEALTH_POLL_MS);
        expect(h.calls.auth.every((a) => a === "Bearer tok")).toBe(true);
        expect(h.calls.maxConcurrent).toBe(1);

        await m.remove(m.list()[0]!.id);
        await advance(HEALTH_POLL_MS * 10);
        expect(h.calls.health).toBe(2);
    });

    it("backs off on errors and keeps the last good snapshot", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        const h = harness((n) => (n === 1 ? Response.json(healthBody(10)) : new TypeError("down")));
        const m = new LiveConnectionManager(new SessionStore(), { fetch: h.fetch });
        managers.push(m);
        await m.add({ url: base });
        await settle();
        await advance(HEALTH_POLL_MS); // call 2 fails
        expect(h.calls.health).toBe(2);
        await advance(HEALTH_POLL_MS); // next waits 2x
        expect(h.calls.health).toBe(2);
        await advance(HEALTH_POLL_MS); // 2x elapsed
        expect(h.calls.health).toBe(3);
        expect(m.list()[0]!.health!.scheduler!.kv!.freeBlocks).toBe(10);
    });

    const fresh = (m: LiveConnectionManager) => freshScheduler(m.list()[0]!);
    type Internals = { entries: Map<string, { client: { update(p: object): void; stop(): Promise<void> } }> };
    const clientOf = (m: LiveConnectionManager) => (m as unknown as Internals).entries.values().next().value!.client;
    const pollOf = (m: LiveConnectionManager) =>
        (m as unknown as { entries: Map<string, { healthPoll?: { timer: unknown } }> }).entries.values().next().value!.healthPoll;
    const countNotifies = (m: LiveConnectionManager) => {
        const c = { n: 0 };
        m.subscribe(() => {
            c.n += 1;
        });
        c.n = 0;
        return c;
    };

    it("a snapshot goes stale after 3 polls of failures: it is hidden and an idle view is notified once", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        const h = harness((n) => (n === 1 ? Response.json(healthBody(10)) : new TypeError("down")));
        const m = new LiveConnectionManager(new SessionStore(), { fetch: h.fetch });
        managers.push(m);
        await m.add({ url: base });
        await settle();
        const notified = countNotifies(m);
        expect(HEALTH_SNAPSHOT_MAX_AGE_MS).toBe(HEALTH_POLL_MS + 2 * HEALTH_POLL_MS + 2 * 4000 + 1000);
        expect(fresh(m)?.kv?.freeBlocks).toBe(10);
        await advance(HEALTH_SNAPSHOT_MAX_AGE_MS - 1);
        expect(fresh(m)).toBeDefined();
        await advance(1);
        expect(m.list()[0]!.health!.scheduler).toBeDefined(); // last good document is retained ...
        expect(fresh(m)).toBeUndefined(); // ... but flagged stale
        expect(notified.n).toBe(1);
    });

    it("expire then recover with an identical document: exactly one notify and the snapshot is back", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        const h = harness((n) => (n === 2 || n === 3 ? new TypeError("down") : Response.json(healthBody(10))));
        const m = new LiveConnectionManager(new SessionStore(), { fetch: h.fetch });
        managers.push(m);
        await m.add({ url: base });
        await settle();
        const notified = countNotifies(m);
        await advance(HEALTH_SNAPSHOT_MAX_AGE_MS); // call 2 at 5 s and call 3 at 15 s fail; expiry at 24 s
        expect(h.calls.health).toBe(3);
        expect(fresh(m)).toBeUndefined();
        expect(notified.n).toBe(1);
        await advance(11_000); // the backed-off call 4 (at 35 s) succeeds with the identical body
        expect(h.calls.health).toBe(4);
        expect(fresh(m)?.kv?.freeBlocks).toBe(10);
        expect(notified.n).toBe(2);
    });

    it("steady identical polls do not notify and keep the snapshot fresh past the expiry window", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        const h = harness(() => Response.json(healthBody(10)));
        const m = new LiveConnectionManager(new SessionStore(), { fetch: h.fetch });
        managers.push(m);
        await m.add({ url: base });
        await settle();
        const notified = countNotifies(m);
        for (let i = 0; i < 8; i++) {
            await advance(HEALTH_POLL_MS);
        }
        expect(h.calls.health).toBe(9);
        expect(notified.n).toBe(0);
        expect(fresh(m)).toBeDefined();
    });

    it("a slow success landing after the expiry flips the snapshot back with one notify", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        let release: (r: Response) => void = () => undefined;
        const slow = new Promise<Response>((r) => {
            release = r;
        });
        const h = harness(() => Response.json(healthBody(10)));
        let healthCalls = 0;
        const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
            if (input === `${base}/v1/sonder/health` && ++healthCalls === 2) {
                return slow;
            }
            return h.fetch(input, init);
        };
        const m = new LiveConnectionManager(new SessionStore(), { fetch });
        managers.push(m);
        await m.add({ url: base });
        await settle();
        const notified = countNotifies(m);
        await advance(HEALTH_SNAPSHOT_MAX_AGE_MS + 1_000); // second poll still in flight
        expect(fresh(m)).toBeUndefined();
        expect(notified.n).toBe(1);
        release(Response.json(healthBody(10)));
        await settle();
        expect(fresh(m)).toBeDefined();
        expect(notified.n).toBe(2);
    });

    it("healthByInstance carries only fresh schedulers and its stamp changes when freshness flips", () => {
        const ctrl = new LiveController(new SessionStore(), {
            onAppend: vi.fn(),
            onBeforeAddProducer: vi.fn(),
            onEditFill: vi.fn(),
            onRender: vi.fn(),
            onQueueRender: vi.fn(),
        });
        const sched = { mode: "automatic", active: true, kv: null, counters: null };
        const conn = {
            identity: { instance_id: "inst-1" },
            discovery: null,
            health: { backends: [], models: [], telemetryLevel: null, scheduler: sched },
            healthFresh: true,
        };
        (ctrl as unknown as { activeConnections: unknown[] }).activeConnections = [conn];
        const live = ctrl.healthByInstance();
        expect(live.schedulers.get("inst-1")).toBe(sched);
        conn.healthFresh = false;
        const stale = ctrl.healthByInstance();
        expect(stale.schedulers.size).toBe(0);
        expect(stale.stamp).not.toBe(live.stamp);
        conn.healthFresh = true;
        expect(ctrl.healthByInstance().stamp).toBe(live.stamp);
    });

    it("a closed client stops the poller and drops the snapshot (stopHealthPoll path)", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        const h = harness(() => Response.json(healthBody(10)));
        const m = new LiveConnectionManager(new SessionStore(), { fetch: h.fetch });
        managers.push(m);
        await m.add({ url: base });
        await settle();
        expect(fresh(m)).toBeDefined();
        await clientOf(m).stop(); // client status -> closed
        await settle();
        expect(m.list()[0]!.status.state).toBe("closed");
        expect(m.list()[0]!.health?.scheduler).toBeUndefined();
        expect(fresh(m)).toBeUndefined();
        const calls = h.calls.health;
        await advance(HEALTH_POLL_MS * 20);
        expect(h.calls.health).toBe(calls);
    });

    it("a failed client status likewise stops the poller and drops the snapshot", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        const h = harness(() => Response.json(healthBody(10)));
        const m = new LiveConnectionManager(new SessionStore(), { fetch: h.fetch });
        managers.push(m);
        await m.add({ url: base });
        await settle();
        clientOf(m).update({ state: "failed", lastError: "boom" });
        expect(m.list()[0]!.health?.scheduler).toBeUndefined();
        const calls = h.calls.health;
        await advance(HEALTH_POLL_MS * 20);
        expect(h.calls.health).toBe(calls);
    });

    it("a server that gains a scheduler after a reconnect starts being polled", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        let withScheduler = false;
        const h = harness(() => Response.json(withScheduler ? healthBody(10) : { backends: [{ name: "ollama", available: true, capabilities: [] }] }));
        const m = new LiveConnectionManager(new SessionStore(), { fetch: h.fetch });
        managers.push(m);
        await m.add({ url: base });
        await settle();
        await advance(HEALTH_POLL_MS * 5);
        expect(h.calls.health).toBe(1); // no scheduler: no re-polling
        withScheduler = true;
        clientOf(m).update({ state: "reconnecting" });
        clientOf(m).update({ state: "open" });
        await settle();
        expect(h.calls.health).toBe(2);
        expect(fresh(m)?.kv?.freeBlocks).toBe(10);
        await advance(HEALTH_POLL_MS);
        expect(h.calls.health).toBe(3);
    });

    it("does not re-poll a server whose first document has no scheduler, and retries until the first one arrives", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        const h = harness((n) => (n === 1 ? new TypeError("down") : Response.json({ backends: [{ name: "ollama", available: true, capabilities: [] }] })));
        const m = new LiveConnectionManager(new SessionStore(), { fetch: h.fetch, idleTimeoutMs: 0 });
        managers.push(m);
        await m.add({ url: base });
        await settle();
        expect(h.calls.health).toBe(1);
        await advance(HEALTH_POLL_MS * 2); // first failure backs off 2x
        expect(h.calls.health).toBe(2);
        expect(m.list()[0]!.health).not.toBeNull();
        await advance(120_000); // well past the 60 s back-off cap; no reconnect can happen (watchdog off)
        expect(h.calls.health).toBe(2);
        expect(pollOf(m)!.timer).toBeNull();
    });

    it("a flaky older server re-decides at most once per cooldown across reconnects", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        vi.setSystemTime(1_000);
        const h = harness(() => Response.json({ backends: [{ name: "ollama", available: true, capabilities: [] }] }));
        const m = new LiveConnectionManager(new SessionStore(), { fetch: h.fetch, idleTimeoutMs: 0 });
        managers.push(m);
        await m.add({ url: base });
        await settle();
        const reconnect = async (): Promise<void> => {
            clientOf(m).update({ state: "reconnecting" });
            clientOf(m).update({ state: "open" });
            await settle();
        };
        expect(h.calls.health).toBe(1);
        await reconnect();
        expect(h.calls.health).toBe(2);
        for (let i = 0; i < 5; i++) {
            await advance(10_000);
            await reconnect();
        }
        expect(h.calls.health).toBe(2); // 50 s of reconnects inside the cooldown
        await advance(10_000);
        await reconnect(); // 60 s after the first re-decide
        expect(h.calls.health).toBe(3);
    });

    it("one failed poll followed by a success never flickers the snapshot", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        const h = harness((n) => (n === 2 ? new TypeError("blip") : Response.json(healthBody(10))));
        const m = new LiveConnectionManager(new SessionStore(), { fetch: h.fetch, idleTimeoutMs: 0 });
        managers.push(m);
        await m.add({ url: base });
        await settle();
        const notified = countNotifies(m);
        for (let i = 0; i < 40; i++) {
            await advance(1000);
            expect(fresh(m), `stale at ${i + 1} s`).toBeDefined();
        }
        expect(h.calls.health).toBeGreaterThanOrEqual(4);
        expect(notified.n).toBe(0);
    });

    it("notifies only when the document changed, while still refreshing receivedAtMs", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        vi.setSystemTime(10_000);
        const h = harness((n) => Response.json(healthBody(n < 3 ? 50 : 40)));
        const m = new LiveConnectionManager(new SessionStore(), { fetch: h.fetch });
        managers.push(m);
        await m.add({ url: base });
        await settle();
        let notified = 0;
        m.subscribe(() => {
            notified += 1;
        });
        notified = 0;
        await advance(HEALTH_POLL_MS); // call 2: identical document
        expect(h.calls.health).toBe(2);
        expect(notified).toBe(0);
        expect(m.list()[0]!.health!.receivedAtMs).toBe(10_000 + HEALTH_POLL_MS);
        await advance(HEALTH_POLL_MS); // call 3: free_blocks changed
        expect(notified).toBe(1);
    });

    it("remove() during an in-flight fetch ignores the late response and schedules nothing", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        let release: (r: Response) => void = () => undefined;
        const gate = new Promise<Response>((r) => {
            release = r;
        });
        let health = 0;
        const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
            if (input === `${base}/.well-known/sonder-telemetry`) {
                return Response.json(discoveryDoc({ health: "/v1/sonder/health" }));
            }
            if (input === `${base}/v1/sonder/health`) {
                health += 1;
                return gate;
            }
            return openEmptySse(init?.signal ?? undefined);
        };
        const m = new LiveConnectionManager(new SessionStore(), { fetch });
        managers.push(m);
        await m.add({ url: base });
        await settle();
        expect(health).toBe(1);
        let notified = 0;
        m.subscribe(() => {
            notified += 1;
        });
        notified = 0;
        await m.remove(m.list()[0]!.id);
        notified = 0;
        release(Response.json(healthBody(1)));
        await settle();
        await advance(HEALTH_POLL_MS * 20);
        expect(health).toBe(1);
        expect(notified).toBe(0);
        expect(m.list()).toHaveLength(0);
    });

    it("fail() cancels the poller and a late health response does not survive on the failed connection", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        let release: (r: Response) => void = () => undefined;
        const gate = new Promise<Response>((r) => {
            release = r;
        });
        let health = 0;
        const fetch = async (input: string): Promise<Response> => {
            if (input === `${base}/.well-known/sonder-telemetry`) {
                return Response.json({ ...discoveryDoc({ health: "/v1/sonder/health" }), streams: [{ transport: "websocket", url: "/ws" }] });
            }
            if (input === `${base}/v1/sonder/health`) {
                health += 1;
                return gate;
            }
            throw new TypeError(`unexpected url ${input}`);
        };
        const m = new LiveConnectionManager(new SessionStore(), { fetch });
        managers.push(m);
        await m.add({ url: base, token: "tok" });
        await settle();
        expect(m.list()[0]!.status.state).toBe("failed");
        release(Response.json(healthBody(1)));
        await settle();
        await advance(HEALTH_POLL_MS * 20);
        expect(health).toBe(1);
        expect(m.list()[0]!.health?.scheduler).toBeUndefined();
    });

    it("shares read-only scheduler snapshots in connection snapshots (mutation throws and does not leak)", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        const h = harness(() => Response.json({ ...healthBody(5), scheduler: { mode: "automatic", active: true, kv: { total_blocks: 100, free_blocks: 5 }, counters: { steps: 1, preemptions: { swap: 2 } } } }));
        const m = new LiveConnectionManager(new SessionStore(), { fetch: h.fetch });
        managers.push(m);
        await m.add({ url: base });
        await settle();
        const a = m.list()[0]!.health!.scheduler!;
        expect(() => {
            a.kv!.freeBlocks = 99;
        }).toThrow(TypeError);
        expect(() => a.counters!.values.set("steps", 99)).toThrow(TypeError);
        expect(() => a.counters!.preemptions.delete("swap")).toThrow(TypeError);
        const b = m.list()[0]!.health!.scheduler!;
        expect(b.kv!.freeBlocks).toBe(5);
        expect(b.counters!.values.get("steps")).toBe(1);
        expect(b.counters!.preemptions.get("swap")).toBe(2);
    });
});

describe("SSRF host and URL guards (isAllowedNodeHost, nodeUrl, healthUrl, fetchProducerNode)", () => {
    it("allows loopback, RFC 1918 private IPv4, RFC 4193 IPv6 ULA, and .local / .home.arpa hosts", () => {
        const allowedHosts = [
            "localhost",
            "127.0.0.1",
            "127.255.255.254",
            "::1",
            "[::1]",
            "10.0.0.1",
            "10.77.0.2",
            "172.16.0.1",
            "172.31.255.254",
            "192.168.0.1",
            "192.168.1.50",
            "[fc00::1]",
            "[fd12:3456:789a::1]",
            "node1.local",
            "box.home.arpa",
        ];
        for (const host of allowedHosts) {
            expect(isAllowedNodeHost(host), `expected ${host} to be allowed`).toBe(true);
        }

        expect(nodeUrl("http://127.0.0.1:11437/.well-known/sonder-telemetry", "/v1/sonder/node")).toBe(
            "http://127.0.0.1:11437/v1/sonder/node",
        );
        expect(nodeUrl("http://localhost:11437/.well-known/sonder-telemetry", "/v1/sonder/node")).toBe(
            "http://localhost:11437/v1/sonder/node",
        );
        // Plain http to [::1] is refused by the endpoint policy (the webview CSP cannot allow IPv6 literals).
        expect(nodeUrl("http://[::1]:11437/.well-known/sonder-telemetry", "/v1/sonder/node")).toBeNull();
        expect(nodeUrl("https://10.77.0.2:8443/.well-known/sonder-telemetry", "/v1/sonder/node")).toBe(
            "https://10.77.0.2:8443/v1/sonder/node",
        );
        expect(nodeUrl("https://node1.local:8443/.well-known/sonder-telemetry", "/v1/sonder/node")).toBe(
            "https://node1.local:8443/v1/sonder/node",
        );
        expect(nodeUrl("https://[fd00::1]:8443/.well-known/sonder-telemetry", "/v1/sonder/node")).toBe(
            "https://[fd00::1]:8443/v1/sonder/node",
        );
    });

    it("rejects cloud IMDS, IPv4-mapped IPv6 bypasses, link-local, public IPs/domains, and malformed hosts", () => {
        const blockedHosts = [
            "",
            "169.254.169.254",
            "169.254.0.1",
            "metadata.google.internal",
            "metadata",
            "instance-data",
            "0.0.0.0",
            "0.1.2.3",
            "::",
            "[::]",
            "[fe80::1]",
            "[fe80::1%eth0]",
            "[fc00::1%eth0]",
            "[::ffff:169.254.169.254]",
            "[::ffff:a9fe:a9fe]",
            "[::ffff:8.8.8.8]",
            "[::ffff:0808:0808]",
            "[::ffff:0.0.0.0]",
            "8.8.8.8",
            "1.1.1.1",
            "172.15.255.255",
            "172.32.0.1",
            "192.169.0.1",
            "100.64.0.1",
            "example.com",
            "localhost.evil.com",
            "127.0.0.1.evil.com",
            "node1.internal",
            "node1.local.",
            ".local",
            "..local",
            "-bad.local",
            "127.999.0.1",
            "0177.0.0.1",
        ];
        for (const host of blockedHosts) {
            expect(isAllowedNodeHost(host), `expected ${host} to be rejected`).toBe(false);
        }
    });

    it("rejects cross-origin, plain-HTTP non-loopback, credential/token URLs, and IMDS links in nodeUrl/healthUrl", () => {
        const baseLoopback = "http://127.0.0.1:11437/.well-known/sonder-telemetry";
        const baseNode1 = "https://10.77.0.2:8443/.well-known/sonder-telemetry";

        // Cross-origin & protocol-relative links
        expect(nodeUrl(baseLoopback, "http://127.0.0.1:9/v1/sonder/node")).toBeNull();
        expect(nodeUrl(baseLoopback, "https://10.77.0.2:8443/v1/sonder/node")).toBeNull();
        expect(nodeUrl(baseLoopback, "//evil.example/v1/sonder/node")).toBeNull();
        expect(nodeUrl(baseLoopback, "file:///etc/passwd")).toBeNull();
        expect(nodeUrl(baseLoopback, "javascript:alert(1)")).toBeNull();

        // Plain HTTP to private non-loopback host violates endpoint policy
        expect(nodeUrl("http://10.77.0.2:8443/.well-known/sonder-telemetry", "/v1/sonder/node")).toBeNull();

        // Cloud IMDS & IPv4-mapped IPv6 even when same-origin with discovery URL
        expect(nodeUrl("https://169.254.169.254/.well-known/sonder-telemetry", "/latest/meta-data/")).toBeNull();
        expect(nodeUrl("https://[::ffff:169.254.169.254]/.well-known/sonder-telemetry", "/v1/sonder/node")).toBeNull();
        expect(nodeUrl("https://metadata.google.internal/.well-known/sonder-telemetry", "/v1/sonder/node")).toBeNull();
        expect(nodeUrl("https://example.com/.well-known/sonder-telemetry", "/v1/sonder/node")).toBeNull();

        // Credentials & secret query parameters (including semicolon separator)
        expect(nodeUrl(baseLoopback, "/v1/sonder/node?token=secret")).toBeNull();
        expect(nodeUrl(baseLoopback, "/v1/sonder/node?a=1;api_key=secret")).toBeNull();
        expect(nodeUrl("http://user:pass@127.0.0.1:11437/.well-known/sonder-telemetry", "/v1/sonder/node")).toBeNull();
        expect(healthUrl(baseLoopback, "/v1/sonder/health?access_token=secret")).toBeNull();
        expect(healthUrl(baseNode1, "https://other.local:8443/v1/sonder/health")).toBeNull();
    });

    it("fetchProducerNode makes 0 fetch calls on SSRF/policy-blocked URLs and enforces redirect/size/credential guards", async () => {
        const fetchedUrls: string[] = [];
        const blockedUrls = [
            "https://169.254.169.254/latest/meta-data/",
            "https://[::ffff:169.254.169.254]/v1/sonder/node",
            "https://[::ffff:8.8.8.8]/v1/sonder/node",
            "https://metadata.google.internal/computeMetadata/v1/",
            "https://8.8.8.8/v1/sonder/node",
            "https://example.com/v1/sonder/node",
            "http://10.77.0.2:8443/v1/sonder/node",
            "http://127.0.0.1:11437/v1/sonder/node?token=leak",
            "http://127.0.0.1:11437/v1/sonder/node?x=1;api_key=leak",
            "file:///etc/passwd",
        ];

        for (const bad of blockedUrls) {
            const res = await fetchProducerNode(bad, {
                token: "super-secret",
                fetch: async (input) => {
                    fetchedUrls.push(input);
                    return Response.json(NODE1_DOC);
                },
            });
            expect(res, `expected ${bad} to return null`).toBeNull();
        }
        expect(fetchedUrls).toEqual([]);

        // Refuses HTTP 302 redirect without following.
        const redirectResult = await fetchProducerNode("https://10.77.0.2:8443/v1/sonder/node", {
            token: "secret",
            fetch: async (_input, init) => {
                expect(init?.redirect).toBe("manual");
                expect(init?.credentials).toBe("omit");
                expect((init?.headers as Record<string, string>)?.Authorization).toBe("Bearer secret");
                return new Response(null, { status: 302, headers: { location: "https://169.254.169.254/latest" } });
            },
        });
        expect(redirectResult).toBeNull();

        // Refuses oversized response (> MAX_NODE_BYTES).
        const hugeResult = await fetchProducerNode("http://127.0.0.1:11437/v1/sonder/node", {
            fetch: async () => new Response(" ".repeat(MAX_NODE_BYTES + 64), { status: 200 }),
        });
        expect(hugeResult).toBeNull();

        // Succeeds on valid private HTTPS node endpoint.
        const okResult = await fetchProducerNode("https://10.77.0.2:8443/v1/sonder/node", {
            token: "node1-token",
            fetch: async () => Response.json(NODE1_DOC),
        });
        expect(okResult?.nodeId).toBe("node1");
        expect(okResult?.combinedGpuVramMib).toBe(32_768);
        expect(okResult?.gpuPool?.hybridVulkanPoolAvailable).toBe(true);
    });
});

describe("LiveConnectionManager — discovery links.health gpus[] and links.node integration", () => {
    it("populates health.gpus[] and connection.node from same-origin discovery links with bearer token", async () => {
        const base = "https://10.77.0.2:8443";
        const calls: { url: string; auth?: string; redirect?: RequestRedirect; credentials?: RequestCredentials }[] = [];
        const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
            const headers = (init?.headers as Record<string, string> | undefined) ?? {};
            calls.push({ url: input, auth: headers.Authorization, redirect: init?.redirect, credentials: init?.credentials });
            if (input === `${base}/.well-known/sonder-telemetry`) {
                return Response.json(discoveryDoc({ health: "/v1/sonder/health", node: "/v1/sonder/node" }));
            }
            if (input === `${base}/v1/sonder/health`) {
                return Response.json({
                    backends: [{ name: "llamaserver", available: true, capabilities: ["vulkan"] }],
                    models: [{ id: "qwen3:32b", backend: "llamaserver" }],
                    telemetry: { level: "standard" },
                    gpus: NODE1_GPUS,
                    gpu_pool: NODE1_POOL,
                    combined_gpu_vram_mib: 32_768,
                });
            }
            if (input === `${base}/v1/sonder/node`) {
                return Response.json(NODE1_DOC);
            }
            if (input === `${base}/events/sse`) {
                return openEmptySse(init?.signal ?? undefined);
            }
            throw new TypeError(`unexpected url ${input}`);
        };

        const m = new LiveConnectionManager(new SessionStore(), { fetch });
        managers.push(m);
        await m.add({ url: base, token: "node1-secret" });

        await waitFor(() => m.list()[0]?.health !== null && m.list()[0]?.node !== undefined, "health + node");
        const conn = m.list()[0]!;
        expect(conn.health?.gpus).toHaveLength(2);
        expect(conn.health?.combinedGpuVramMib).toBe(32_768);
        expect(conn.node?.nodeId).toBe("node1");
        expect(conn.node?.gpus[1]?.isIntegratedUma).toBe(true);
        expect(conn.node?.gpuPool?.recommendedDevices).toEqual(["Vulkan0", "Vulkan1"]);
        expect(conn.node?.capabilities.hybrid_gpu_spread).toBe(true);

        const nodeCall = calls.find((c) => c.url === `${base}/v1/sonder/node`);
        expect(nodeCall).toBeDefined();
        expect(nodeCall!.auth).toBe("Bearer node1-secret");
        expect(nodeCall!.redirect).toBe("manual");
        expect(nodeCall!.credentials).toBe("omit");
    });

    it("never fetches a cross-origin or SSRF links.node and never leaks the bearer token", async () => {
        const base = "http://127.0.0.1:11437";
        const calledUrls: string[] = [];
        const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
            calledUrls.push(input);
            if (input === `${base}/.well-known/sonder-telemetry`) {
                return Response.json(discoveryDoc({ node: "https://169.254.169.254/latest/meta-data/" }));
            }
            if (input === `${base}/events/sse`) {
                return openEmptySse(init?.signal ?? undefined);
            }
            throw new TypeError(`unexpected url ${input}`);
        };

        const m = new LiveConnectionManager(new SessionStore(), { fetch });
        managers.push(m);
        await m.add({ url: base, token: "do-not-leak" });
        await waitFor(() => calledUrls.includes(`${base}/events/sse`), "stream");

        expect(calledUrls.some((u) => u.includes("169.254.169.254"))).toBe(false);
        expect(m.list()[0]!.node).toBeUndefined();
    });
});

describe("healthSnapshotMaxAgeMs", () => {
    it("clamps a huge, negative or NaN timeout to a bounded expiry", () => {
        expect(healthSnapshotMaxAgeMs()).toBe(24_000);
        expect(healthSnapshotMaxAgeMs(1e12)).toBe(32_000);
        expect(healthSnapshotMaxAgeMs(-5)).toBe(16_000);
        expect(healthSnapshotMaxAgeMs(Number.NaN)).toBe(24_000);
        expect(healthSnapshotMaxAgeMs(Number.POSITIVE_INFINITY)).toBe(24_000);
    });
});
