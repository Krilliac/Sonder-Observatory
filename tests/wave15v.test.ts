import { describe, expect, it, vi } from "vitest";
import { PipelineTable, layerRunNumbers } from "../src/inference3d/derive";
import { parseHealth, parseNode, type HealthModelSummary } from "../src/ingest/live/health";
import {
    LiveConnectionManager,
    cloneBackend,
    cloneHealth,
    cloneNode,
    type ProducerConnection,
} from "../src/ingest/live/manager";
import type { ObservatoryEvent } from "../src/protocol/events";
import { prefillDecodeIndexStats } from "../src/query/prefillDecodeIndex";
import { loadRecording } from "../src/recording/sobs";
import { ReplayCursor } from "../src/replay/controller";
import { SessionStore } from "../src/replay/session";
import { ObservatoryApp } from "../src/renderer/app";
import { producerBackendDiagnostics, producerCardModel } from "../src/renderer/producersPanel";
import type { ViewTabsController } from "../src/renderer/viewTabs";
import { buildHistory, historyWorkCounts } from "../src/xray3d/history";
import { buildXray3dView } from "../src/xray3d/model";
import { xrayFixtureEvents } from "../scripts/xray-fixture-events.mjs";

interface FakeEl {
    tag: string;
    id: string;
    className: string;
    title: string;
    textContent: string | null;
    hidden: boolean;
    disabled: boolean;
    tabIndex: number;
    ownerDocument?: unknown;
    dataset: Record<string, string>;
    attrs: Record<string, string>;
    children: FakeEl[];
    classList: {
        add(c: string): void;
        remove(c: string): void;
        toggle(c: string, force?: boolean): void;
        contains(c: string): boolean;
    };
    listeners: Record<string, ((ev?: unknown) => void)[]>;
    parentNode: FakeEl | null;
    setAttribute(k: string, v: string): void;
    getAttribute(k: string): string | null;
    removeAttribute(k: string): void;
    append(...nodes: (FakeEl | string | null | undefined)[]): void;
    insertBefore(node: FakeEl, ref: FakeEl | null): FakeEl;
    replaceChildren(...nodes: (FakeEl | string | null | undefined)[]): void;
    remove(): void;
    contains(node: FakeEl | null): boolean;
    addEventListener(type: string, fn: (ev?: unknown) => void): void;
    click(): void;
    focus(): void;
    querySelector(sel: string): FakeEl | null;
    querySelectorAll(sel: string): FakeEl[];
}

function makeFakeEl(tag: string, id = ""): FakeEl {
    const classes = new Set<string>();
    const el: FakeEl = {
        tag: tag.toUpperCase(),
        id,
        className: "",
        title: "",
        textContent: "",
        hidden: false,
        disabled: false,
        tabIndex: 0,
        dataset: {},
        attrs: {},
        children: [],
        classList: {
            add: (c: string) => {
                classes.add(c);
                el.className = [...classes].join(" ");
            },
            remove: (c: string) => {
                classes.delete(c);
                el.className = [...classes].join(" ");
            },
            toggle: (c: string, force?: boolean) => {
                const add = force ?? !classes.has(c);
                if (add) classes.add(c);
                else classes.delete(c);
                el.className = [...classes].join(" ");
            },
            contains: (c: string) => classes.has(c),
        },
        listeners: {},
        parentNode: null,
        setAttribute(k: string, v: string) {
            el.attrs[k] = v;
            if (k === "id") el.id = v;
            else if (k === "class") {
                el.className = v;
                classes.clear();
                for (const c of v.split(/\s+/)) if (c) classes.add(c);
            } else if (k === "title") el.title = v;
            else if (k.startsWith("data-")) {
                const key = k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
                el.dataset[key] = v;
            }
        },
        getAttribute(k: string) {
            if (k === "id") return el.id || null;
            if (k === "title") return el.title || null;
            return Object.hasOwn(el.attrs, k) ? el.attrs[k]! : null;
        },
        removeAttribute(k: string) {
            delete el.attrs[k];
            if (k === "title") el.title = "";
            else if (k.startsWith("data-")) {
                const key = k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
                delete el.dataset[key];
            }
        },
        append(...nodes) {
            for (const n of nodes) {
                if (n === null || n === undefined) continue;
                const child = typeof n === "string" ? makeFakeEl("#text") : n;
                if (typeof n === "string") child.textContent = n;
                child.parentNode = el;
                el.children.push(child);
            }
        },
        insertBefore(node, ref) {
            node.parentNode = el;
            const prevIdx = el.children.indexOf(node);
            if (prevIdx >= 0) el.children.splice(prevIdx, 1);
            if (ref === null) el.children.push(node);
            else {
                const idx = el.children.indexOf(ref);
                if (idx >= 0) el.children.splice(idx, 0, node);
                else el.children.push(node);
            }
            return node;
        },
        replaceChildren(...nodes) {
            for (const c of el.children) c.parentNode = null;
            el.children = [];
            el.append(...nodes);
        },
        remove() {
            if (!el.parentNode) return;
            const idx = el.parentNode.children.indexOf(el);
            if (idx >= 0) el.parentNode.children.splice(idx, 1);
            el.parentNode = null;
        },
        contains(node) {
            if (!node) return false;
            if (node === el) return true;
            return el.children.some((c) => c.contains(node));
        },
        addEventListener(type, fn) {
            (el.listeners[type] ??= []).push(fn);
        },
        click() {
            for (const fn of el.listeners.click ?? []) fn();
        },
        focus() {
            if (el.ownerDocument) {
                (el.ownerDocument as { activeElement: FakeEl | null }).activeElement = el;
            }
        },
        querySelector(sel) {
            return el.querySelectorAll(sel)[0] ?? null;
        },
        querySelectorAll(sel) {
            const testIdMatch = /^\[data-testid="([^"]+)"\]$/.exec(sel);
            const idMatch = /^#(.+)$/.exec(sel);
            const tagMatch = /^[a-z]+$/i.exec(sel);
            const out: FakeEl[] = [];
            const walk = (n: FakeEl): void => {
                for (const c of n.children) {
                    if (testIdMatch && c.attrs["data-testid"] === testIdMatch[1]) out.push(c);
                    else if (idMatch && c.id === idMatch[1]) out.push(c);
                    else if (tagMatch && c.tag === sel.toUpperCase()) out.push(c);
                    walk(c);
                }
            };
            walk(el);
            return out;
        },
    };
    return el;
}

function withFakeDom<T>(fn: (byId: Map<string, FakeEl>) => T): T {
    const prevDoc = globalThis.document;
    const prevHtmlEl = (globalThis as unknown as { HTMLElement?: unknown }).HTMLElement;
    const byId = new Map<string, FakeEl>();
    const body = makeFakeEl("body");
    const fakeDoc = {
        activeElement: null as FakeEl | null,
        body,
        createElement: (tag: string) => {
            const node = makeFakeEl(tag);
            node.ownerDocument = fakeDoc;
            return node;
        },
        createTextNode: (text: string) => {
            const node = makeFakeEl("#text");
            node.textContent = text;
            node.ownerDocument = fakeDoc;
            return node;
        },
        getElementById: (id: string) => byId.get(id) ?? null,
        querySelector: () => null,
    };
    (globalThis as unknown as { document: unknown }).document = fakeDoc;
    if (prevHtmlEl === undefined) {
        (globalThis as unknown as { HTMLElement: unknown }).HTMLElement = class FakeHTMLElement {};
    }
    try {
        return fn(byId);
    } finally {
        (globalThis as unknown as { document: unknown }).document = prevDoc;
        if (prevHtmlEl === undefined) {
            delete (globalThis as unknown as { HTMLElement?: unknown }).HTMLElement;
        }
    }
}

function makeConnection(health: ReturnType<typeof parseHealth>): ProducerConnection {
    return {
        id: "conn-15v",
        url: "http://127.0.0.1:11437",
        streamUrl: "http://127.0.0.1:11437/v1/sonder/events",
        label: "inference-15v",
        hasToken: false,
        discovery: null,
        identity: {
            name: "sonder-inference",
            version: "0.9.0",
            node_id: "node-a",
            instance_id: "inst-15v",
            role: "inference",
            synthetic: true,
        },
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
        health,
        healthFresh: true,
        node: null,
    } as unknown as ProducerConnection;
}

const BASE_PLANNER = {
    planned_steps: 20,
    observed_steps: 19,
    floor_bound_steps: 3,
    starvation_floor_steps: 2,
    min_chunk_floor_steps: 1,
    retry_steps: 1,
    aborted_plans: 0,
    last_predicted_step_ms: 12.5,
    last_observed_step_ms: 13.1,
    last_target_itl_ms: 20.0,
    last_effective_budget: 256,
    last_prefill_budget: 128,
    last_used_cost_estimator: true,
    last_used_fallback_default: false,
};

function sampleEvent(id = "evt-15v-1", seq = 1): ObservatoryEvent {
    return {
        schema: "sonder.observatory.event/1",
        event_id: id,
        sequence: seq,
        mono_ns: seq * 1_000_000,
        wall_time: "2026-12-27T15:00:00.000Z",
        session_id: "sess-15v",
        request_id: "req-15v",
        event_type: "session.started",
        producer: {
            name: "sonder-inference",
            version: "0.9.0",
            node_id: "node-a",
            role: "inference",
            synthetic: true,
        },
        attributes: { text_capture: "off" },
    };
}

describe("Wave-15V Deliverable A: batch_planner cost-estimator telemetry", () => {
    it("parses valid estimator_* fields, omits them on legacy 14-key payloads, and rejects invalid values", () => {
        const legacy = parseHealth({
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: ["chat"],
                    runtime: { diagnostics: { batch_planner: BASE_PLANNER } },
                },
            ],
            models: [],
            telemetry: { level: "standard" },
        });
        const legacyBp = legacy!.backends[0]!.runtime!.diagnostics!.batchPlanner!;
        expect(legacyBp).toEqual({
            plannedSteps: 20,
            observedSteps: 19,
            floorBoundSteps: 3,
            starvationFloorSteps: 2,
            minChunkFloorSteps: 1,
            retrySteps: 1,
            abortedPlans: 0,
            lastPredictedStepMs: 12.5,
            lastObservedStepMs: 13.1,
            lastTargetItlMs: 20.0,
            lastEffectiveBudget: 256,
            lastPrefillBudget: 128,
            lastUsedCostEstimator: true,
            lastUsedFallbackDefault: false,
        });
        expect(Object.hasOwn(legacyBp, "estimatorTotalSamples")).toBe(false);
        expect(Object.hasOwn(legacyBp, "estimatorDecodeSamples")).toBe(false);
        expect(Object.hasOwn(legacyBp, "estimatorMixedSamples")).toBe(false);
        expect(Object.hasOwn(legacyBp, "estimatorLastObservedMs")).toBe(false);

        const withEstimator = parseHealth({
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: ["chat"],
                    runtime: {
                        diagnostics: {
                            batch_planner: {
                                ...BASE_PLANNER,
                                estimator_total_samples: 42,
                                estimator_decode_samples: 30,
                                estimator_mixed_samples: 12,
                                estimator_last_observed_ms: 14.375,
                            },
                        },
                    },
                },
            ],
            models: [],
        });
        const estBp = withEstimator!.backends[0]!.runtime!.diagnostics!.batchPlanner!;
        expect(estBp.estimatorTotalSamples).toBe(42);
        expect(estBp.estimatorDecodeSamples).toBe(30);
        expect(estBp.estimatorMixedSamples).toBe(12);
        expect(estBp.estimatorLastObservedMs).toBe(14.375);

        const zeroEst = parseHealth({
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: ["chat"],
                    runtime: {
                        diagnostics: {
                            batch_planner: {
                                ...BASE_PLANNER,
                                estimator_total_samples: 0,
                                estimator_decode_samples: 0,
                                estimator_mixed_samples: 0,
                                estimator_last_observed_ms: 0,
                            },
                        },
                    },
                },
            ],
            models: [],
        });
        const zeroBp = zeroEst!.backends[0]!.runtime!.diagnostics!.batchPlanner!;
        expect(zeroBp.estimatorTotalSamples).toBe(0);
        expect(zeroBp.estimatorDecodeSamples).toBe(0);
        expect(zeroBp.estimatorMixedSamples).toBe(0);
        expect(zeroBp.estimatorLastObservedMs).toBe(0);

        const invalid = parseHealth({
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: ["chat"],
                    runtime: {
                        diagnostics: {
                            batch_planner: {
                                ...BASE_PLANNER,
                                estimator_total_samples: -1,
                                estimator_decode_samples: 1.5,
                                estimator_mixed_samples: "12",
                                estimator_last_observed_ms: Number.NaN,
                            },
                        },
                    },
                },
            ],
            models: [],
        });
        const invBp = invalid!.backends[0]!.runtime!.diagnostics!.batchPlanner!;
        expect(Object.hasOwn(invBp, "estimatorTotalSamples")).toBe(false);
        expect(Object.hasOwn(invBp, "estimatorDecodeSamples")).toBe(false);
        expect(Object.hasOwn(invBp, "estimatorMixedSamples")).toBe(false);
        expect(Object.hasOwn(invBp, "estimatorLastObservedMs")).toBe(false);

        const negMs = parseHealth({
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: ["chat"],
                    runtime: {
                        diagnostics: {
                            batch_planner: {
                                ...BASE_PLANNER,
                                estimator_last_observed_ms: -0.01,
                            },
                        },
                    },
                },
            ],
            models: [],
        });
        expect(Object.hasOwn(negMs!.backends[0]!.runtime!.diagnostics!.batchPlanner!, "estimatorLastObservedMs")).toBe(false);

        const infMs = parseHealth({
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: ["chat"],
                    runtime: {
                        diagnostics: {
                            batch_planner: {
                                ...BASE_PLANNER,
                                estimator_last_observed_ms: Number.POSITIVE_INFINITY,
                            },
                        },
                    },
                },
            ],
            models: [],
        });
        expect(Object.hasOwn(infMs!.backends[0]!.runtime!.diagnostics!.batchPlanner!, "estimatorLastObservedMs")).toBe(false);

        const negZero = parseHealth({
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: ["chat"],
                    runtime: {
                        diagnostics: {
                            batch_planner: {
                                ...BASE_PLANNER,
                                estimator_last_observed_ms: -0,
                            },
                        },
                    },
                },
            ],
            models: [],
        });
        expect(Object.is(negZero!.backends[0]!.runtime!.diagnostics!.batchPlanner!.estimatorLastObservedMs, 0)).toBe(true);

        const protoBp = Object.assign(
            Object.create({
                estimator_total_samples: 9,
                estimator_decode_samples: 5,
                estimator_mixed_samples: 4,
                estimator_last_observed_ms: 3.5,
            }),
            BASE_PLANNER,
        );
        const protoHealth = parseHealth({
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: ["chat"],
                    runtime: { diagnostics: { batch_planner: protoBp } },
                },
            ],
            models: [],
        });
        const parsedProtoBp = protoHealth!.backends[0]!.runtime!.diagnostics!.batchPlanner!;
        expect(Object.hasOwn(parsedProtoBp, "estimatorTotalSamples")).toBe(false);
        expect(Object.hasOwn(parsedProtoBp, "estimatorDecodeSamples")).toBe(false);
        expect(Object.hasOwn(parsedProtoBp, "estimatorMixedSamples")).toBe(false);
        expect(Object.hasOwn(parsedProtoBp, "estimatorLastObservedMs")).toBe(false);
    });

    it("deep-clones estimator fields cleanly via cloneBackend and LiveConnectionManager snapshot", async () => {
        const health = parseHealth({
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: ["chat"],
                    runtime: {
                        diagnostics: {
                            batch_planner: {
                                ...BASE_PLANNER,
                                estimator_total_samples: 18,
                                estimator_decode_samples: 11,
                                estimator_mixed_samples: 7,
                                estimator_last_observed_ms: 9.5,
                            },
                        },
                    },
                },
            ],
            models: [],
        })!;

        const original = health.backends[0]!;
        const cloned = cloneBackend(original);
        expect(cloned.runtime!.diagnostics!.batchPlanner).not.toBe(original.runtime!.diagnostics!.batchPlanner);
        expect(cloned.runtime!.diagnostics!.batchPlanner).toEqual(original.runtime!.diagnostics!.batchPlanner);
        cloned.runtime!.diagnostics!.batchPlanner!.estimatorTotalSamples = 999;
        expect(original.runtime!.diagnostics!.batchPlanner!.estimatorTotalSamples).toBe(18);

        const healthDoc = {
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: ["chat"],
                    runtime: {
                        diagnostics: {
                            batch_planner: {
                                ...BASE_PLANNER,
                                estimator_total_samples: 18,
                                estimator_decode_samples: 11,
                                estimator_mixed_samples: 7,
                                estimator_last_observed_ms: 9.5,
                            },
                        },
                    },
                },
            ],
            models: [],
        };
        const discoveryDoc = {
            schema: "sonder.telemetry.producer/1",
            producer: {
                name: "sonder-inference",
                version: "0.9.0",
                node_id: "node-a",
                instance_id: "inst-15v",
                role: "inference",
                synthetic: true,
            },
            event_schema: "sonder.observatory.event/1",
            streams: [{ transport: "sse", url: "/events/sse" }],
            resume: { header: "Last-Event-ID", query: "last_event_id", retained_events: 0, oldest_sequence: 0, next_sequence: 0 },
            auth: { required: false, schemes: ["bearer"] },
            clock: { mono_ns: "host-monotonic" },
            links: { health: "/v1/sonder/health" },
        };
        const fakeFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (url.endsWith("/events/sse")) {
                const body = new ReadableStream<Uint8Array>({
                    start(controller) {
                        controller.enqueue(new TextEncoder().encode(": connected\n\n"));
                        init?.signal?.addEventListener("abort", () => {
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
            if (url.endsWith("/v1/sonder/health")) {
                return new Response(JSON.stringify(healthDoc), { status: 200, headers: { "Content-Type": "application/json" } });
            }
            return new Response(JSON.stringify(discoveryDoc), { status: 200, headers: { "Content-Type": "application/json" } });
        });
        const manager = new LiveConnectionManager(new SessionStore(), {
            fetch: fakeFetch as unknown as typeof fetch,
        });
        const conn = await manager.add({ url: "http://127.0.0.1:11437" });
        for (let i = 0; i < 20; i += 1) {
            await new Promise((r) => setTimeout(r, 10));
            if (manager.list()[0]?.health) break;
        }
        const snap = manager.list()[0]!;
        const bp = snap.health?.backends[0]?.runtime?.diagnostics?.batchPlanner;
        expect(bp?.estimatorTotalSamples).toBe(18);
        expect(bp?.estimatorDecodeSamples).toBe(11);
        expect(bp?.estimatorMixedSamples).toBe(7);
        expect(bp?.estimatorLastObservedMs).toBe(9.5);
        expect(Object.isFrozen(bp!)).toBe(true);
        await manager.remove(conn.id);
    });

    it("renders estimator summary in ProducersPanel while preserving legacy planner output", () => {
        const legacyHealth = parseHealth({
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: [],
                    runtime: { diagnostics: { batch_planner: BASE_PLANNER } },
                },
            ],
            models: [],
        });
        expect(producerBackendDiagnostics(makeConnection(legacyHealth))).toEqual([
            ["planner", "3 floor · 1 retry"],
        ]);

        const estHealth = parseHealth({
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: [],
                    runtime: {
                        diagnostics: {
                            batch_planner: {
                                ...BASE_PLANNER,
                                estimator_total_samples: 42,
                                estimator_decode_samples: 30,
                                estimator_mixed_samples: 12,
                                estimator_last_observed_ms: 14.376,
                            },
                        },
                    },
                },
            ],
            models: [],
        });
        const conn = makeConnection(estHealth);
        const rows = producerBackendDiagnostics(conn);
        expect(rows).toEqual([
            ["planner", "3 floor · 1 retry · est 42 (30 dec / 12 mix · 14.38 ms)"],
        ]);
        expect(producerCardModel(conn).backendDiagnostics).toEqual(rows);

        const estNoMsHealth = parseHealth({
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: [],
                    runtime: {
                        diagnostics: {
                            batch_planner: {
                                ...BASE_PLANNER,
                                estimator_total_samples: 0,
                            },
                        },
                    },
                },
            ],
            models: [],
        });
        expect(producerBackendDiagnostics(makeConnection(estNoMsHealth))).toEqual([
            ["planner", "3 floor · 1 retry · est 0 (0 dec / 0 mix)"],
        ]);

        const multiBackendHealth = parseHealth({
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: [],
                    runtime: {
                        diagnostics: {
                            batch_planner: {
                                ...BASE_PLANNER,
                                estimator_total_samples: 10,
                                estimator_decode_samples: 6,
                                estimator_mixed_samples: 4,
                                estimator_last_observed_ms: 5.5,
                            },
                        },
                    },
                },
                {
                    name: "ollama",
                    available: true,
                    capabilities: [],
                },
            ],
            models: [],
        });
        expect(producerBackendDiagnostics(makeConnection(multiBackendHealth))).toEqual([
            ["llamacpp planner", "3 floor · 1 retry · est 10 (6 dec / 4 mix · 5.50 ms)"],
        ]);
    });
});

describe("Wave-15V Deliverable B: PipelineTable.keysInOrder early-exit & cloneModelSummary null guard", () => {
    it("returns [] immediately for empty table and stops scanning before tombstoned tail slots", () => {
        const empty = new PipelineTable<number>();
        const emptySpy = vi.spyOn(empty, "keyAt");
        expect(empty.keysInOrder()).toEqual([]);
        expect(emptySpy).not.toHaveBeenCalled();

        const table = new PipelineTable<number>();
        table.set("k0", 0);
        table.set("k1", 1);
        table.set("k2", 2);
        table.set("k3", 3);
        table.delete("k2");
        table.delete("k3");
        expect(table.size).toBe(2);

        const spy = vi.spyOn(table, "keyAt");
        expect(table.keysInOrder()).toEqual(["k0", "k1"]);
        expect(spy).toHaveBeenCalledTimes(2);
        expect(spy).toHaveBeenNthCalledWith(1, 0);
        expect(spy).toHaveBeenNthCalledWith(2, 1);

        spy.mockClear();
        expect([...table.keys()]).toEqual(["k0", "k1"]);
        // Lazy keys() iterates entries without eagerly materializing keysInOrder().
        expect(spy).not.toHaveBeenCalled();

        // fork() + middle-slot delete() ordering leaves parent table intact.
        const parent = new PipelineTable<number>();
        parent.set("a", 1).set("b", 2).set("c", 3);
        const child = parent.fork();
        child.delete("b");
        expect(parent.keysInOrder()).toEqual(["a", "b", "c"]);
        expect(child.keysInOrder()).toEqual(["a", "c"]);
        expect([...child.keys()]).toEqual(["a", "c"]);

        // layerRunNumbers exercises keysInOrder() on non-empty input.
        const makeLayer = (id: string, instance: string): Parameters<typeof layerRunNumbers>[0][number] =>
            ({ id, stream: "s", model: "m", modelInstanceId: instance, layer: 0 }) as unknown as Parameters<typeof layerRunNumbers>[0][number];
        const runNums = layerRunNumbers([makeLayer("l1", "inst-a"), makeLayer("l2", "inst-b")]);
        expect(runNums.get("l1")).toBe(1);
        expect(runNums.get("l2")).toBe(2);
    });

    it("does not fabricate {} when cloneModelSummary receives runtime footprint: null", () => {
        const nullFootprintModel = {
            id: "m-null",
            backend: "llamacpp",
            footprint: null as unknown as HealthModelSummary["footprint"],
        };
        const validFootprintModel: HealthModelSummary = {
            id: "m-valid",
            backend: "llamacpp",
            footprint: { ram: 1024, vram: 2048 },
        };
        const absentFootprintModel: HealthModelSummary = {
            id: "m-absent",
            backend: "llamacpp",
        };

        const clonedHealth = cloneHealth({
            backends: [],
            models: [nullFootprintModel, validFootprintModel, absentFootprintModel],
            telemetryLevel: "standard",
        });
        expect(clonedHealth.models[0]!.footprint).toBeNull();
        expect(clonedHealth.models[1]!.footprint).toEqual({ ram: 1024, vram: 2048 });
        expect(clonedHealth.models[1]!.footprint).not.toBe(validFootprintModel.footprint);
        expect(Object.hasOwn(clonedHealth.models[2]!, "footprint")).toBe(false);

        const parsedNode = parseNode({
            node_id: "node-a",
            models: [],
            gpus: [],
        })!;
        const clonedNode = cloneNode({
            ...parsedNode,
            models: [nullFootprintModel, validFootprintModel],
        });
        expect(clonedNode.models[0]!.footprint).toBeNull();
        expect(clonedNode.models[1]!.footprint).toEqual({ ram: 1024, vram: 2048 });
        expect(clonedNode.models[1]!.footprint).not.toBe(validFootprintModel.footprint);
    });
});

describe("Wave-15V Deliverable C: live ViewTabs wiring for all 5 remaining production orphans", () => {
    it("wires real ObservatoryApp hooks into ViewTabsController, preserves diagStamp cache hits, and streams NDJSON metrics", () => {
        // Trigger non-zero xray3d history work counts for the performance snapshot assertion.
        const xrayEvents = xrayFixtureEvents({ ticks: 4 }) as ObservatoryEvent[];
        const xrayModel = buildXray3dView(xrayEvents).models[0]!;
        buildHistory(xrayEvents, xrayModel);
        expect(historyWorkCounts().eventsScanned).toBeGreaterThan(0);
        expect(historyWorkCounts().rowsBuilt).toBeGreaterThan(0);

        const conn = makeConnection(
            parseHealth({
                backends: [
                    {
                        name: "llamacpp",
                        available: true,
                        capabilities: ["chat"],
                        runtime: {
                            diagnostics: {
                                batch_planner: {
                                    ...BASE_PLANNER,
                                    estimator_total_samples: 5,
                                    estimator_decode_samples: 4,
                                    estimator_mixed_samples: 1,
                                    estimator_last_observed_ms: 8.25,
                                },
                            },
                        },
                    },
                ],
                models: [],
            }),
        );

        withFakeDom((byId) => {
            for (const viewId of ["overview", "events", "3d", "xray3d", "diagnostics", "agents", "compare"]) {
                byId.set(`tab-${viewId}`, makeFakeEl("button", `tab-${viewId}`));
                const viewEl = makeFakeEl("div", `view-${viewId}`);
                viewEl.hidden = viewId !== "diagnostics";
                byId.set(`view-${viewId}`, viewEl);
            }
            byId.set("extra-panels", makeFakeEl("div", "extra-panels"));
            const diagEl = byId.get("view-diagnostics")!;

            // Construct a real ObservatoryApp so src/renderer/app.ts hook wiring is tested directly.
            const rootEl = makeFakeEl("div", "app-root");
            const app = new ObservatoryApp(rootEl as unknown as HTMLElement, [], { storage: null });
            const internals = app as unknown as {
                store: SessionStore;
                cursor: ReplayCursor;
                viewTabs: ViewTabsController;
                live: { flushBeforeRead: () => void; connections: readonly ProducerConnection[] };
            };
            internals.store.append([
                sampleEvent("evt-w15v-1", 1),
                {
                    ...sampleEvent("evt-w15v-2", 2),
                    event_type: "request.started",
                    attributes: { model: "qwen3-8b", note: "héllo 🚀" },
                },
            ]);
            internals.cursor = new ReplayCursor(internals.store.events);
            internals.live = {
                flushBeforeRead: () => {},
                connections: [conn],
            };

            const perfSpy = vi.spyOn(app, "capturePerformanceDiagnostics");
            const exportSpy = vi.spyOn(app, "exportRecordingNdjson");
            const prodSpy = vi.spyOn(app, "producerDiagnosticsSummary");

            const readsBefore = prefillDecodeIndexStats().reads;
            internals.viewTabs.render("diagnostics", internals.store.events);
            const firstChildren = [...diagEl.children];
            expect(firstChildren.length).toBeGreaterThan(0);

            // Second passive render with unchanged data must hit diagStamp cache and NOT touch DOM or prefillDecodeIndexStats.reads.
            internals.viewTabs.render("diagnostics", internals.store.events);
            const readsAfter = prefillDecodeIndexStats().reads;
            expect(readsAfter).toBe(readsBefore);
            expect(diagEl.children.length).toBe(firstChildren.length);
            expect(diagEl.children[0]).toBe(firstChildren[0]);

            // Neither heavy snapshot hook may run during passive Diagnostics renders.
            expect(perfSpy).not.toHaveBeenCalled();
            expect(exportSpy).not.toHaveBeenCalled();
            expect(prodSpy).toHaveBeenCalledTimes(2);

            const prodEl = diagEl.querySelector('[data-testid="diagnostics-producer-summary"]');
            expect(prodEl).not.toBeNull();
            expect(prodEl?.dataset.producerCount).toBe("1");
            expect(prodEl?.dataset.rowCount).toBe("1");

            // On-demand performance snapshot button invokes ObservatoryApp.capturePerformanceDiagnostics once.
            expect(diagEl.querySelector('[data-testid="diagnostics-performance-snapshot"]')).toBeNull();
            const perfBtn = diagEl.querySelector('[data-testid="performance-snapshot-capture-btn"]');
            expect(perfBtn).not.toBeNull();
            perfBtn!.click();
            expect(perfSpy).toHaveBeenCalledTimes(1);
            const perfEl = diagEl.querySelector('[data-testid="diagnostics-performance-snapshot"]');
            expect(perfEl).not.toBeNull();
            expect(perfEl?.dataset.ok).toBe("true");
            const hw = historyWorkCounts();
            expect(Number(perfEl?.dataset.eventsScanned)).toBeGreaterThan(0);
            expect(Number(perfEl?.dataset.rowsBuilt)).toBeGreaterThan(0);
            expect(perfEl?.dataset.eventsScanned).toBe(String(hw.eventsScanned));
            expect(perfEl?.dataset.rowsBuilt).toBe(String(hw.rowsBuilt));
            expect(perfEl?.dataset.requests).toBe("1");

            // On-demand NDJSON snapshot button streams exact UTF-8 byte & line counts (including multi-byte + surrogate pair).
            const verifyBtn = diagEl.querySelector('[data-testid="ndjson-snapshot-verify-btn"]');
            expect(verifyBtn).not.toBeNull();
            expect(diagEl.querySelector('[data-testid="ndjson-snapshot-result"]')).toBeNull();

            verifyBtn!.click();
            expect(exportSpy).toHaveBeenCalledTimes(1);
            const ndjsonResult = diagEl.querySelector('[data-testid="ndjson-snapshot-result"]');
            expect(ndjsonResult).not.toBeNull();
            expect(ndjsonResult?.dataset.ok).toBe("true");
            const exported = exportSpy.mock.results[0]!.value as string;
            expect(Number(ndjsonResult?.dataset.bytes)).toBe(new TextEncoder().encode(exported).byteLength);
            expect(Number(ndjsonResult?.dataset.lines)).toBe(exported.trimEnd().split("\n").length);
            const parsed = loadRecording(exported);
            expect(parsed.events).toHaveLength(2);

            // Verify error handling when exportRecordingNdjson or capturePerformanceDiagnostics throws on demand.
            exportSpy.mockImplementationOnce(() => {
                throw new Error("export failed");
            });
            diagEl.querySelector('[data-testid="ndjson-snapshot-verify-btn"]')!.click();
            const failResult = diagEl.querySelector('[data-testid="ndjson-snapshot-result"]');
            expect(failResult?.dataset.ok).toBe("false");
            expect(failResult?.textContent).toContain("unavailable");

            perfSpy.mockImplementationOnce(() => {
                throw new Error("perf failed");
            });
            diagEl.querySelector('[data-testid="performance-snapshot-capture-btn"]')!.click();
            const perfFailResult = diagEl.querySelector('[data-testid="diagnostics-performance-snapshot"]');
            expect(perfFailResult?.dataset.ok).toBe("false");
            expect(perfFailResult?.textContent).toContain("unavailable");
        });
    });
});
