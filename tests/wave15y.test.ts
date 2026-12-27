/**
 * Wave-15Y tests:
 *   1. `positiveCtxInt`, `MAX_MODEL_CONTEXT_TOKENS`, `parseModelsCatalog`,
 *      `parseModels`, `parseHealth` (`backends[].runtime.context`), and
 *      `mergeModelsCatalog` across full SI `/v1/models` payloads, auto-fit
 *      context downgrades (`84992 < 100096`), strict safe-integer rejection,
 *      prototype-pollution immunity, and legacy `{ id, backend }` shape preservation.
 *   2. `modelsUrl` & `fetchProducerModels` same-origin/SSRF/redirect/size refusal
 *      plus `LiveConnectionManager` end-to-end `links.models` merge and silent 404 fallback.
 *   3. `cloneHealth` / `cloneNode` / `cloneBackend` deep-clone isolation,
 *      `LiveController.healthByInstance().stamp` invalidation, `ProducersPanel`
 *      `"model context"` row rendering, and `ObservatoryApp.producerDiagnosticsSummary()`
 *      / `capturePerformanceDiagnostics()` projections.
 *   4. Zero `occ == 1` production exports across `src/` TypeScript files.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
    MAX_HEALTH_BYTES,
    MAX_MODEL_CONTEXT_TOKENS,
    fetchProducerModels,
    mergeModelsCatalog,
    modelsUrl,
    parseHealth,
    parseModelsCatalog,
    parseNode,
    positiveCtxInt,
    type HealthModelSummary,
} from "../src/ingest/live/health";
import {
    LOCAL_PRESETS,
    LiveConnectionManager,
    cloneBackend,
    cloneHealth,
    cloneNode,
    type ProducerConnection,
} from "../src/ingest/live/manager";
import { DISCOVERY_SCHEMA_ID, RESUME_HEADER, RESUME_QUERY, CLOCK_MONO_NS } from "../src/protocol/discovery";
import { SCHEMA_ID, type NullableIdField, type ObservatoryEvent, type ProducerRole } from "../src/protocol/events";
import { validateEvent } from "../src/protocol/validate";
import { normalizeMetricProvenance, type Provenance } from "../src/query/metrics";
import { ObservatoryApp } from "../src/renderer/app";
import { LiveController } from "../src/renderer/liveController";
import { buildProducerDiagnosticsSummary, producerBackendDiagnostics } from "../src/renderer/producersPanel";
import { SessionStore } from "../src/replay/session";

function makeConnection(id: string, health: ReturnType<typeof parseHealth>, instanceId = `inst-${id}`): ProducerConnection {
    return {
        id,
        url: "http://127.0.0.1:19437",
        streamUrl: "http://127.0.0.1:19437/v1/sonder/events",
        label: "inference",
        hasToken: false,
        status: {
            state: "live",
            received: 1,
            appended: 1,
            dropped: 0,
            rejected: 0,
            buffered: 0,
            bufferCapacity: 64,
            reconnects: 0,
            retryInMs: null,
            lastError: null,
            transport: "sse",
        },
        identity: {
            name: "sonder-inference",
            version: "0.9.0",
            node_id: "workstation",
            instance_id: instanceId,
            role: "inference",
            synthetic: true,
        },
        discovery: null,
        health,
        healthFresh: true,
        node: null,
    } as unknown as ProducerConnection;
}

function makeAppStub(store: SessionStore, connections: readonly ProducerConnection[]): ObservatoryApp {
    const appStub = Object.create(ObservatoryApp.prototype) as ObservatoryApp;
    Object.assign(appStub, {
        store,
        live: {
            flushBeforeRead: () => {},
            connections,
        },
        timelineMode: "unrendered",
        timelineModeGeneration: 0,
        viewTabs: null,
    });
    return appStub;
}

function makeEvent(ms: number, event_type: string, attributes: Record<string, unknown> = {}): ObservatoryEvent {
    const seq = Math.max(1, Math.floor(ms) + 1);
    return {
        schema: SCHEMA_ID,
        event_id: `w15y-${seq}-${event_type}`,
        sequence: seq,
        event_type,
        wall_time: new Date(Date.parse("2026-12-27T17:00:00.000Z") + ms).toISOString(),
        mono_ns: ms * 1_000_000,
        session_id: "sess-w15y",
        producer: {
            name: "sonder-inference",
            version: "0.9.0",
            node_id: "workstation",
            instance_id: "inst-w15y",
            role: "inference",
            synthetic: true,
        },
        request_id: "req-w15y-1",
        model_instance_id: null,
        attributes,
    };
}

function listTsFiles(dir: string): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            out.push(...listTsFiles(full));
        } else if (entry.isFile() && entry.name.endsWith(".ts")) {
            out.push(full);
        }
    }
    return out;
}

describe("Wave-15Y: positiveCtxInt & SI /v1/models parsing/merging", () => {
    it("enforces strict positive safe-integer context bounds", () => {
        expect(MAX_MODEL_CONTEXT_TOKENS).toBe(16_777_216);
        expect(positiveCtxInt(1)).toBe(1);
        expect(positiveCtxInt(16_384)).toBe(16_384);
        expect(positiveCtxInt(84_992)).toBe(84_992);
        expect(positiveCtxInt(MAX_MODEL_CONTEXT_TOKENS)).toBe(MAX_MODEL_CONTEXT_TOKENS);

        const rejected: unknown[] = [
            0,
            -0,
            -1,
            -16_384,
            4096.5,
            Number.NaN,
            Number.POSITIVE_INFINITY,
            Number.NEGATIVE_INFINITY,
            Number.MAX_SAFE_INTEGER,
            MAX_MODEL_CONTEXT_TOKENS + 1,
            true,
            false,
            "16384",
            [16_384],
            { value: 16_384 },
            null,
            undefined,
        ];
        for (const bad of rejected) {
            expect(positiveCtxInt(bad), `expected null for ${String(bad)}`).toBeNull();
        }
    });

    it("parses full SI /v1/models payloads including auto-fit downgrades, tool posture, and runtime.context fallback", () => {
        const models = parseModelsCatalog({
            object: "list",
            data: [
                {
                    id: "orrery",
                    sonder: {
                        backend: "llamacpp",
                        resident: true,
                        context_length: 131_072,
                        configured_ctx: 100_096,
                        fitted_ctx: 84_992,
                        prompt_injected_tools_ready: true,
                    },
                },
                {
                    id: "coder-fallback",
                    sonder: {
                        backend: "ollama",
                        resident: false,
                        runtime: {
                            context: {
                                configured_ctx: 32_768,
                                fitted_ctx: 16_384,
                            },
                        },
                        tool_calling_posture: {
                            server_prompt_injected_tools: true,
                        },
                    },
                },
                {
                    id: "",
                    sonder: { configured_ctx: 8192 },
                },
            ],
        });

        expect(models).toEqual([
            {
                id: "orrery",
                backend: "llamacpp",
                resident: true,
                contextLength: 131_072,
                configuredCtx: 100_096,
                fittedCtx: 84_992,
                promptInjectedToolsReady: true,
            },
            {
                id: "coder-fallback",
                backend: "ollama",
                resident: false,
                configuredCtx: 32_768,
                fittedCtx: 16_384,
                promptInjectedToolsReady: true,
            },
        ]);

        // Non-object roots / non-array data return [].
        expect(parseModelsCatalog(null)).toEqual([]);
        expect(parseModelsCatalog("invalid")).toEqual([]);
        expect(parseModelsCatalog([])).toEqual([]);
        expect(parseModelsCatalog({ object: "list", data: "not-an-array" })).toEqual([]);
        expect(parseModelsCatalog(Object.create({ data: [{ id: "inherited" }] }))).toEqual([]);

        // Capped at 64 entries.
        const oversized = Array.from({ length: 80 }, (_, idx) => ({ id: `m-${idx}` }));
        expect(parseModelsCatalog({ object: "list", data: oversized })).toHaveLength(64);
    });

    it("rejects prototype-inherited and invalid context/boolean values and preserves legacy 2-key shape", () => {
        const polluted = Object.create({
            configured_ctx: 8192,
            fitted_ctx: 8192,
            context_length: 8192,
            resident: true,
            prompt_injected_tools_ready: true,
        }) as Record<string, unknown>;
        polluted.id = "legacy";
        polluted.backend = "llamacpp";

        const pollutedRuntime = Object.create({
            configured_ctx: 8192,
            fitted_ctx: 8192,
        }) as Record<string, unknown>;

        const pollutedSonder = Object.create({
            configured_ctx: 16_384,
            fitted_ctx: 16_384,
            prompt_injected_tools_ready: true,
        }) as Record<string, unknown>;
        pollutedSonder.configured_ctx = "16384";
        pollutedSonder.fitted_ctx = 4096.5;
        pollutedSonder.context_length = -0;
        pollutedSonder.resident = "yes";
        pollutedSonder.prompt_injected_tools_ready = [true];

        const h = parseHealth({
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: ["chat"],
                    runtime: { context: pollutedRuntime },
                },
                {
                    name: "ctx-only",
                    available: true,
                    capabilities: [],
                    runtime: { context: { configured_ctx: 100_096, fitted_ctx: 84_992 } },
                },
                {
                    name: "bad-ctx",
                    available: true,
                    capabilities: [],
                    runtime: { context: { configured_ctx: Number.MAX_SAFE_INTEGER, fitted_ctx: Number.POSITIVE_INFINITY } },
                },
            ],
            models: [
                polluted,
                { id: "bad", backend: null, sonder: pollutedSonder },
                { id: "plain", backend: "ollama" },
            ],
        });

        expect(h).not.toBeNull();
        expect(Object.keys(h!.models[0]!)).toEqual(["id", "backend"]);
        expect(h!.models[0]).toEqual({ id: "legacy", backend: "llamacpp" });
        expect(Object.keys(h!.models[1]!)).toEqual(["id", "backend"]);
        expect(Object.keys(h!.models[2]!)).toEqual(["id", "backend"]);
        expect(h!.backends[0]!.runtime).toBeUndefined();
        expect(h!.backends[1]!.runtime).toEqual({ context: { configuredCtx: 100_096, fittedCtx: 84_992 } });
        expect(h!.backends[2]!.runtime).toBeUndefined();
    });

    it("merges catalog models immutably without mutating inputs", () => {
        const base: HealthModelSummary[] = [
            { id: "orrery", backend: "llamacpp", footprint: { ram: 1024, vram: 2048 } },
            { id: "untouched", backend: "ollama" },
        ];
        const catalog: HealthModelSummary[] = [
            {
                id: "orrery",
                backend: "llamacpp",
                resident: true,
                contextLength: 131_072,
                configuredCtx: 100_096,
                fittedCtx: 84_992,
                promptInjectedToolsReady: true,
            },
            { id: "extra", backend: "vulkan", configuredCtx: 16_384, fittedCtx: 16_384 },
        ];

        const merged = mergeModelsCatalog(base, catalog);
        expect(merged).toHaveLength(3);
        expect(merged[0]).toEqual({
            id: "orrery",
            backend: "llamacpp",
            footprint: { ram: 1024, vram: 2048 },
            resident: true,
            contextLength: 131_072,
            configuredCtx: 100_096,
            fittedCtx: 84_992,
            promptInjectedToolsReady: true,
        });
        expect(Object.keys(merged[1]!)).toEqual(["id", "backend"]);
        expect(merged[2]).toEqual({ id: "extra", backend: "vulkan", configuredCtx: 16_384, fittedCtx: 16_384 });
        // Inputs untouched & nested footprint isolated.
        expect(base[0]!.configuredCtx).toBeUndefined();
        merged[0]!.footprint!.ram = 9999;
        expect(base[0]!.footprint!.ram).toBe(1024);
    });
});

describe("Wave-15Y: modelsUrl, fetchProducerModels SSRF guards, and LiveConnectionManager merge", () => {
    it("enforces same-origin, endpoint policy, redirects, and MAX_HEALTH_BYTES", async () => {
        const discovery = "http://127.0.0.1:19437/.well-known/sonder-telemetry";
        expect(modelsUrl(discovery, "/v1/models")).toBe("http://127.0.0.1:19437/v1/models");
        expect(modelsUrl(discovery, "http://127.0.0.1:19437/v1/models")).toBe("http://127.0.0.1:19437/v1/models");
        expect(modelsUrl(discovery, "http://evil.example/v1/models")).toBeNull();
        expect(modelsUrl(discovery, "http://user:pass@127.0.0.1:19437/v1/models")).toBeNull();
        expect(modelsUrl(discovery, "http://127.0.0.1:19437/v1/models?token=secret")).toBeNull();
        expect(modelsUrl(discovery, "")).toBeNull();
        expect(modelsUrl(discovery, 42)).toBeNull();

        const fetchCred = vi.fn();
        expect(
            await fetchProducerModels("http://user:pass@127.0.0.1:19437/v1/models", {
                fetch: fetchCred as unknown as typeof fetch,
            }),
        ).toBeNull();
        expect(fetchCred).not.toHaveBeenCalled();

        // 302 redirect refused.
        const fetchRedirect = vi.fn(async () => new Response(null, { status: 302, headers: { Location: "http://127.0.0.1:19437/other" } }));
        expect(
            await fetchProducerModels("http://127.0.0.1:19437/v1/models", {
                fetch: fetchRedirect as unknown as typeof fetch,
            }),
        ).toBeNull();

        // Oversized payload > MAX_HEALTH_BYTES refused.
        const bigBody = JSON.stringify({ object: "list", data: [{ id: "x".repeat(MAX_HEALTH_BYTES + 128) }] });
        const fetchBig = vi.fn(async () => new Response(bigBody, { status: 200, headers: { "Content-Type": "application/json" } }));
        expect(
            await fetchProducerModels("http://127.0.0.1:19437/v1/models", {
                fetch: fetchBig as unknown as typeof fetch,
            }),
        ).toBeNull();

        // Valid response returns parsed catalog.
        const okBody = JSON.stringify({
            object: "list",
            data: [{ id: "orrery", sonder: { configured_ctx: 100_096, fitted_ctx: 84_992, prompt_injected_tools_ready: true } }],
        });
        const fetchOk = vi.fn(async () => new Response(okBody, { status: 200, headers: { "Content-Type": "application/json" } }));
        expect(
            await fetchProducerModels("http://127.0.0.1:19437/v1/models", {
                fetch: fetchOk as unknown as typeof fetch,
            }),
        ).toEqual([
            { id: "orrery", backend: null, configuredCtx: 100_096, fittedCtx: 84_992, promptInjectedToolsReady: true },
        ]);
    });

    it("merges links.models in LiveConnectionManager.loadHealth and falls back silently on 404", async () => {
        const discoveryUrl = "http://127.0.0.1:19437/.well-known/sonder-telemetry";
        const disc = {
            schema: DISCOVERY_SCHEMA_ID,
            producer: {
                name: "sonder-inference",
                version: "1.0.0",
                node_id: "host",
                instance_id: "i1",
                role: "inference",
                synthetic: true,
            },
            event_schema: SCHEMA_ID,
            streams: [{ transport: "sse", url: "/v1/sonder/events" }],
            resume: {
                header: RESUME_HEADER,
                query: RESUME_QUERY,
                retained_events: 0,
                oldest_sequence: null,
                next_sequence: 0,
            },
            auth: { required: false, schemes: ["bearer"] },
            clock: { mono_ns: CLOCK_MONO_NS },
            links: { health: "/v1/sonder/health", models: "/v1/models" },
        };
        expect(disc.links.models).toBe("/v1/models");

        const healthBody = JSON.stringify({
            instance_id: "i1",
            backends: [{ name: "llamacpp", available: true, capabilities: ["chat"] }],
            models: [{ id: "orrery", backend: "llamacpp" }],
        });

        let modelsStatus = 200;
        const fakeFetch = vi.fn(async (input: string | URL) => {
            const url = String(input);
            if (url.endsWith("/v1/sonder/health")) {
                return new Response(healthBody, { status: 200, headers: { "Content-Type": "application/json" } });
            }
            if (url.endsWith("/v1/models")) {
                if (modelsStatus === 404) {
                    return new Response("not found", { status: 404 });
                }
                return new Response(
                    JSON.stringify({
                        object: "list",
                        data: [
                            {
                                id: "orrery",
                                sonder: {
                                    configured_ctx: 100_096,
                                    fitted_ctx: 84_992,
                                    prompt_injected_tools_ready: true,
                                },
                            },
                        ],
                    }),
                    { status: 200, headers: { "Content-Type": "application/json" } },
                );
            }
            return new Response("unexpected", { status: 500 });
        });

        const mgr = new LiveConnectionManager(new SessionStore(), { fetch: fakeFetch as unknown as typeof fetch });
        vi.spyOn(mgr as unknown as { isOwnedActive: () => boolean }, "isOwnedActive").mockReturnValue(true);
        const entry = {
            removed: false,
            connection: { identity: { instance_id: "i1" }, health: null as ReturnType<typeof parseHealth>, healthFresh: false },
            healthPoll: undefined as { expiryTimer?: ReturnType<typeof setTimeout> | null; timer?: ReturnType<typeof setTimeout> | null } | undefined,
            nodeRefresh: null,
        };

        await (
            mgr as unknown as {
                loadHealth: (e: unknown, d: string, l: unknown, t: string | undefined, ml?: unknown) => Promise<void>;
            }
        ).loadHealth(entry, discoveryUrl, disc.links.health, undefined, disc.links.models);
        expect(entry.connection.health?.models).toEqual([
            {
                id: "orrery",
                backend: "llamacpp",
                configuredCtx: 100_096,
                fittedCtx: 84_992,
                promptInjectedToolsReady: true,
            },
        ]);
        if (entry.healthPoll?.expiryTimer) {
            clearTimeout(entry.healthPoll.expiryTimer);
        }

        // Silent 404 fallback leaves health.models intact.
        modelsStatus = 404;
        const entry404 = {
            removed: false,
            connection: { identity: { instance_id: "i1" }, health: null as ReturnType<typeof parseHealth>, healthFresh: false },
            healthPoll: undefined as { expiryTimer?: ReturnType<typeof setTimeout> | null; timer?: ReturnType<typeof setTimeout> | null } | undefined,
            nodeRefresh: null,
        };
        await (
            mgr as unknown as {
                loadHealth: (e: unknown, d: string, l: unknown, t: string | undefined, ml?: unknown) => Promise<void>;
            }
        ).loadHealth(entry404, discoveryUrl, disc.links.health, undefined, disc.links.models);
        expect(entry404.connection.health?.models).toEqual([{ id: "orrery", backend: "llamacpp" }]);
        if (entry404.healthPoll?.expiryTimer) {
            clearTimeout(entry404.healthPoll.expiryTimer);
        }
    });
});

describe("Wave-15Y: clone isolation, stamp invalidation, ProducersPanel & ObservatoryApp summary", () => {
    it("deep-clones runtime.context and model summaries without shared references", () => {
        const h = parseHealth({
            instance_id: "inst-clone",
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: ["chat"],
                    runtime: { context: { configured_ctx: 100_096, fitted_ctx: 84_992 } },
                },
            ],
            models: [
                {
                    id: "orrery",
                    backend: "llamacpp",
                    footprint: { ram: 512, vram: 1024 },
                    configured_ctx: 100_096,
                    fitted_ctx: 84_992,
                    prompt_injected_tools_ready: true,
                },
            ],
        })!;
        const hc = cloneHealth(h);
        hc.backends[0]!.runtime!.context!.fittedCtx = 4096;
        hc.models[0]!.footprint!.ram = 9999;
        expect(h.backends[0]!.runtime!.context!.fittedCtx).toBe(84_992);
        expect(h.models[0]!.footprint!.ram).toBe(512);

        const bc = cloneBackend(h.backends[0]!);
        bc.runtime!.context!.configuredCtx = 8192;
        expect(h.backends[0]!.runtime!.context!.configuredCtx).toBe(100_096);

        const n = parseNode({
            schema: "sonder.inference.node/1",
            node_id: "n1",
            instance_id: "inst-clone",
            backends: [{ name: "llamacpp", available: true, runtime: { context: { configured_ctx: 16_384, fitted_ctx: 8192 } } }],
            models: [{ id: "orrery", backend: "llamacpp", configured_ctx: 16_384, fitted_ctx: 8192 }],
        })!;
        expect(n).not.toBeNull();
        const nc = cloneNode(n);
        nc.backends[0]!.runtime!.context!.fittedCtx = 1024;
        expect(n.backends[0]!.runtime!.context!.fittedCtx).toBe(8192);
    });

    it("invalidates LiveController.healthByInstance().stamp on model context and runtime.context changes", () => {
        const makeCtrl = (health: ReturnType<typeof parseHealth>): LiveController => {
            const ctrl = Object.create(LiveController.prototype) as LiveController;
            Object.assign(ctrl, { activeConnections: [makeConnection("c1", health, "inst-c1")] });
            return ctrl;
        };

        const base = parseHealth({
            instance_id: "inst-c1",
            backends: [{ name: "llamacpp", available: true, capabilities: ["chat"] }],
            models: [{ id: "orrery", backend: "llamacpp", configured_ctx: 100_096, fitted_ctx: 100_096 }],
        });
        const downgraded = parseHealth({
            instance_id: "inst-c1",
            backends: [{ name: "llamacpp", available: true, capabilities: ["chat"] }],
            models: [{ id: "orrery", backend: "llamacpp", configured_ctx: 100_096, fitted_ctx: 84_992 }],
        });
        const toolsReady = parseHealth({
            instance_id: "inst-c1",
            backends: [{ name: "llamacpp", available: true, capabilities: ["chat"] }],
            models: [
                {
                    id: "orrery",
                    backend: "llamacpp",
                    configured_ctx: 100_096,
                    fitted_ctx: 84_992,
                    prompt_injected_tools_ready: true,
                },
            ],
        });
        const runtimeCtxChanged = parseHealth({
            instance_id: "inst-c1",
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: ["chat"],
                    runtime: { context: { configured_ctx: 100_096, fitted_ctx: 65_536 } },
                },
            ],
            models: [
                {
                    id: "orrery",
                    backend: "llamacpp",
                    configured_ctx: 100_096,
                    fitted_ctx: 84_992,
                    prompt_injected_tools_ready: true,
                },
            ],
        });

        const s1 = makeCtrl(base).healthByInstance().stamp;
        const s2 = makeCtrl(downgraded).healthByInstance().stamp;
        const s3 = makeCtrl(toolsReady).healthByInstance().stamp;
        const s4 = makeCtrl(runtimeCtxChanged).healthByInstance().stamp;
        expect(s2).not.toBe(s1);
        expect(s3).not.toBe(s2);
        expect(s4).not.toBe(s3);
    });

    it("renders model context row (top 3, auto-fit, tools suffix, runtime fallback) and projects summary fields", () => {
        const autoFit = parseHealth({
            backends: [{ name: "llamacpp", available: true, capabilities: ["chat"] }],
            models: [
                {
                    id: "orrery",
                    backend: "llamacpp",
                    configured_ctx: 100_096,
                    fitted_ctx: 84_992,
                    prompt_injected_tools_ready: true,
                },
                { id: "m2", backend: "llamacpp", fitted_ctx: 16_384 },
                { id: "m3", backend: "llamacpp", configured_ctx: 32_768 },
                { id: "m4", backend: "llamacpp", context_length: 8192 },
            ],
        });
        const rows = producerBackendDiagnostics(makeConnection("c-fit", autoFit)) ?? [];
        const ctxRow = rows.find(([k]) => k === "model context");
        expect(ctxRow?.[1]).toBe(
            "orrery (84,992 fitted / 100,096 configured · prompt-tools ready), m2 (16,384 fitted), m3 (32,768 configured)",
        );

        const ctxLenOnly = parseHealth({
            backends: [{ name: "llamacpp", available: true, capabilities: [] }],
            models: [{ id: "embed", backend: "llamacpp", context_length: 16_384 }],
        });
        expect(producerBackendDiagnostics(makeConnection("c-len", ctxLenOnly))?.find(([k]) => k === "model context")?.[1]).toBe(
            "embed (16,384 ctx)",
        );

        const runtimeFallback = parseHealth({
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: [],
                    runtime: { context: { configured_ctx: 16_384, fitted_ctx: 16_384 } },
                },
            ],
            models: [{ id: "bare", backend: "llamacpp" }],
        });
        expect(producerBackendDiagnostics(makeConnection("c-rt", runtimeFallback))?.find(([k]) => k === "model context")?.[1]).toBe(
            "llamacpp (16,384 fitted / 16,384 configured)",
        );

        const legacyHealth = parseHealth({
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: [],
                    runtime: { diagnostics: { swa_rollback: { rollback_checks: 1, rollback_rejections: 0 } } },
                },
            ],
            models: [{ id: "bare", backend: "llamacpp" }],
        });
        const summary = buildProducerDiagnosticsSummary([
            makeConnection("c-fit", autoFit),
            makeConnection("c-rt", runtimeFallback),
            makeConnection("c-legacy", legacyHealth),
        ]);
        expect(summary[0]).toMatchObject({ id: "c-fit", fittedCtx: 84_992, configuredCtx: 100_096 });
        expect(summary[1]).toMatchObject({ id: "c-rt", fittedCtx: 16_384, configuredCtx: 16_384 });
        expect(Object.hasOwn(summary[2]!, "fittedCtx")).toBe(false);
        expect(Object.hasOwn(summary[2]!, "configuredCtx")).toBe(false);

        const store = new SessionStore();
        store.append([makeEvent(0, "session.started", { text_capture: "off" })]);
        const appStub = makeAppStub(store, [makeConnection("c-fit", autoFit)]);
        expect(appStub.producerDiagnosticsSummary()[0]).toMatchObject({
            id: "c-fit",
            fittedCtx: 84_992,
            configuredCtx: 100_096,
        });
        const perf = appStub.capturePerformanceDiagnostics(1);
        const provs: Provenance[] = [perf.prefillProvenance, perf.decodeProvenance];
        expect(provs).toEqual(["unavailable", "unavailable"]);
        expect(normalizeMetricProvenance("mixed")).toBe("derived");
        expect(normalizeMetricProvenance("backend-reported")).toBe("backend-reported");
    });
});

describe("Wave-15Y: wired types and zero occ==1 production exports in src/", () => {
    it("uses NullableIdField, ProducerRole, and Provenance and leaves 0 occ==1 production exports", () => {
        const idField: NullableIdField = "request_id";
        expect(validateEvent({ ...makeEvent(0, "session.started"), [idField]: null }).ok).toBe(true);
        const role: ProducerRole = LOCAL_PRESETS[0]!.role;
        expect(["inference", "runtime", "fixture", "system"]).toContain(role);

        const srcRoot = path.resolve(process.cwd(), "src");
        const files = listTsFiles(srcRoot);
        const idRx = /\b[A-Za-z_][A-Za-z0-9_]*\b/g;
        const counts = new Map<string, number>();
        const texts = new Map<string, string>();
        for (const f of files) {
            const txt = readFileSync(f, "utf8");
            texts.set(f, txt);
            for (const m of txt.matchAll(idRx)) {
                counts.set(m[0], (counts.get(m[0]) ?? 0) + 1);
            }
        }
        const expRx = /^\s*export\s+(?:async\s+)?(?:function|const|let|class|interface|type|enum)\s+([A-Za-z_][A-Za-z0-9_]*)/gm;
        const allowedTestOrFixture = new Set(["dyadicCacheStatsForTest", "topologyFixtureEvents", "topologyFixtureTime"]);
        const orphans: string[] = [];
        for (const [f, txt] of texts) {
            for (const m of txt.matchAll(expRx)) {
                const name = m[1]!;
                if (allowedTestOrFixture.has(name)) {
                    continue;
                }
                if ((counts.get(name) ?? 0) <= 1) {
                    orphans.push(`${path.relative(srcRoot, f)}:${name}`);
                }
            }
        }
        expect(orphans).toEqual([]);
        expect(counts.get("NullableIdField")).toBeGreaterThanOrEqual(2);
        expect(counts.get("ProducerRole")).toBeGreaterThanOrEqual(2);
        expect(counts.get("Provenance")).toBeGreaterThanOrEqual(2);
    });
});
