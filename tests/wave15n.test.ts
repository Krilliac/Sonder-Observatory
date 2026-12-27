import { describe, expect, it, vi } from "vitest";
import { AlignmentCursor } from "../src/compare/align";
import { compareAnalyses } from "../src/compare/compare";
import { analyzeSessionAtImmutable, unitGroupDelta } from "../src/compare/summary";
import { FindingsController, renderFindingsPanel } from "../src/diagnostics";
import { assessExportSensitivityAt } from "../src/export/sensitivity";
import { derivePipeline, derivePipelineAt } from "../src/inference3d/derive";
import { PipelineMembership } from "../src/inference3d/persistentMembership";
import { PipelineOrder } from "../src/inference3d/persistentOrder";
import {
    PREFIX_CHECKPOINT_DETAIL_RE,
    PREPACKER_STATUS_SCHEMA,
    TREE2_BUDGET_SCHEMA,
    parseLastPrefixCheckpointEvent,
    parsePrepackerStatusEnvelope,
    readTree2BudgetSchema,
} from "../src/ingest/live/diagnosticsSchemas";
import { parseHealth, parseSpeculativeDistribution } from "../src/ingest/live/health";
import { LiveConnectionManager, type ProducerConnection } from "../src/ingest/live/manager";
import type { ObservatoryEvent } from "../src/protocol/events";
import { ViewTabsController } from "../src/renderer/viewTabs";
import { producerBackendDiagnostics, producerCardModel } from "../src/renderer/producersPanel";
import { SessionStore, isStoreFrozenJson } from "../src/replay/session";
import { ReplayCursor } from "../src/replay/controller";
import { updateHistory, verifyHistoryRowWithMerge } from "../src/xray3d/history";

const VALID_SHA = "a".repeat(64);
const BUDGET_SHA = "b".repeat(64);

function makeEvent(
    id: string,
    seq: number,
    monoNs: number,
    eventType: string,
    attributes: Record<string, unknown> = {},
    extra: Partial<ObservatoryEvent> = {},
): ObservatoryEvent {
    return {
        schema: "sonder.observatory.event/1",
        event_id: id,
        session_id: "sess-1",
        event_type: eventType,
        sequence: seq,
        mono_ns: monoNs,
        wall_time: "2026-12-27T00:00:00.000Z",
        producer: {
            name: "sonder-inference",
            version: "1.0.0",
            node_id: "node-a",
            instance_id: "inst-1",
            role: "inference",
            synthetic: false,
        },
        request_id: "req-1",
        run_id: null,
        agent_id: null,
        parent_request_id: null,
        turn_id: null,
        attributes,
        ...extra,
    } as ObservatoryEvent;
}

interface FakeEl {
    tagName: string;
    id: string;
    hidden: boolean;
    disabled: boolean;
    className: string;
    classList: { toggle(name: string, force?: boolean): void };
    tabIndex: number;
    textContent: string;
    dataset: Record<string, string>;
    attrs: Record<string, string>;
    children: FakeEl[];
    listeners: Record<string, (() => void)[]>;
    setAttribute(k: string, v: string): void;
    getAttribute(k: string): string | null;
    append(...nodes: unknown[]): void;
    replaceChildren(...nodes: unknown[]): void;
    addEventListener(type: string, cb: () => void): void;
    click(): void;
    contains(node: unknown): boolean;
    querySelector(selector: string): FakeEl | null;
    querySelectorAll(selector: string): FakeEl[];
}

function makeFakeEl(tag: string, id = ""): FakeEl {
    const el: FakeEl = {
        tagName: tag.toUpperCase(),
        id,
        hidden: false,
        disabled: false,
        className: "",
        classList: { toggle() {} },
        tabIndex: 0,
        textContent: "",
        dataset: {},
        attrs: {},
        children: [],
        listeners: {},
        setAttribute(k, v) {
            this.attrs[k] = v;
            if (k === "id") this.id = v;
            if (k.startsWith("data-")) {
                const key = k.slice(5).replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());
                this.dataset[key] = v;
            }
        },
        getAttribute(k) {
            return Object.hasOwn(this.attrs, k) ? this.attrs[k]! : null;
        },
        append(...nodes) {
            for (const n of nodes) {
                if (n && typeof n === "object") this.children.push(n as FakeEl);
            }
        },
        replaceChildren(...nodes) {
            this.children.length = 0;
            this.append(...nodes);
        },
        addEventListener(type, cb) {
            (this.listeners[type] ??= []).push(cb);
        },
        click() {
            for (const cb of this.listeners.click ?? []) cb();
        },
        contains(node) {
            if (node === this) return true;
            return this.children.some((c) => typeof c.contains === "function" && c.contains(node));
        },
        querySelector(selector) {
            const match = /^\[data-testid="([^"]+)"\]$/.exec(selector);
            if (!match) return null;
            const target = match[1];
            const walk = (cur: FakeEl): FakeEl | null => {
                if (cur.attrs["data-testid"] === target) return cur;
                for (const child of cur.children) {
                    const hit = walk(child);
                    if (hit) return hit;
                }
                return null;
            };
            return walk(this);
        },
        querySelectorAll() {
            return [];
        },
    };
    return el;
}

describe("Wave-15N Group A: cycle guard, string pool, shared frozen reuse, 3D Pipeline & Compare", () => {
    it("rejects circular references atomically while preserving acyclic shared aliases and string pooling", () => {
        const store = new SessionStore();
        const good = makeEvent("ev-ok", 0, 1_000_000, "request.started", { tag: "alpha" });
        store.append([good]);
        const genBefore = store.generation;

        const circular: Record<string, unknown> = { label: "loop" };
        circular.self = circular;
        const badBatch = [
            makeEvent("ev-good-before-cycle", 1, 2_000_000, "request.started", { tag: "beta" }),
            makeEvent("ev-cycle", 2, 3_000_000, "request.started", { nested: circular }),
        ];
        expect(() => store.append(badBatch)).toThrow(TypeError);
        expect(store.events.length).toBe(1);
        expect(store.generation).toBe(genBefore);
        expect(store.events.map((e) => e.event_id)).toEqual(["ev-ok"]);

        const sharedLeaf = { role: "shared-leaf", count: 42 };
        const aliasedEvent = makeEvent("ev-alias", 1, 2_000_000, "request.started", {
            first: sharedLeaf,
            second: sharedLeaf,
            repeated: "same-token-value",
        });
        store.append([aliasedEvent]);
        const stored = store.events[1]!;
        expect(isStoreFrozenJson(stored)).toBe(true);
        expect(isStoreFrozenJson(stored.producer)).toBe(true);
        expect(isStoreFrozenJson(stored.attributes)).toBe(true);
        expect(stored.attributes.first).toBe(stored.attributes.second);
        expect(stored.attributes.first).not.toBe(sharedLeaf);
        expect(Object.isFrozen(stored.attributes.first)).toBe(true);
        expect(isStoreFrozenJson({ fake: true })).toBe(false);
        expect(Object.is(stored.attributes.repeated, "same-token-value")).toBe(true);
    });

    it("supports PipelineMembership bit pages and PipelineOrder AVL fork isolation", () => {
        const mem = new PipelineMembership();
        mem.add(0);
        mem.add(1025);
        mem.add(2049);
        const fork = mem.fork();
        mem.delete(0);
        expect(mem.size).toBe(2);
        expect(fork.size).toBe(3);
        expect(fork.first).toBe(0);
        expect(fork.last).toBe(2049);
        expect([...mem]).toEqual([1025, 2049]);

        const order = new PipelineOrder<number>((a, b) => a - b);
        order.add(30);
        order.add(10);
        order.add(20);
        const orderFork = order.fork();
        order.delete(10);
        expect([...order]).toEqual([20, 30]);
        expect([...orderFork]).toEqual([10, 20, 30]);
    });

    it("enforces ReadonlyMap mutation rejection on Pipeline publications and reuses store-frozen subtrees", () => {
        const store = new SessionStore();
        store.append([
            makeEvent("p-1", 0, 1_000_000, "request.started", { model: "m1" }),
            makeEvent("p-2", 1, 2_000_000, "inference.token.generated", { index: 0, token_id: 7, token_text: "hi", model: "m1" }),
            makeEvent("p-3", 2, 3_000_000, "inference.sampling.candidates", { index: 0, candidates: [{ token_id: 7, probability: 0.9, text: "hi" }] }),
            makeEvent("p-4", 3, 4_000_000, "request.completed", { model: "m1" }),
        ]);
        const model = derivePipeline(store.events, { nowNs: 5_000_000 });
        expect(model.tokenRidgeSources.size).toBeGreaterThan(0);
        const sources = model.tokenRidgeSources as unknown as Map<string, unknown>;
        expect(() => sources.set("evil", {})).toThrow(TypeError);
        expect(() => sources.delete("nope")).toThrow(TypeError);
        expect(() => sources.clear()).toThrow(TypeError);
        expect(() => Map.prototype.set.call(sources, "evil", {})).toThrow(TypeError);
        const facts = model.tokenRidgeFacts as unknown as Map<string, unknown>;
        expect(() => facts.set("evil", {})).toThrow(TypeError);
        expect(() => Map.prototype.clear.call(facts)).toThrow(TypeError);
        let seenMap: unknown = null;
        sources.forEach((_v, _k, map) => {
            seenMap = map;
        });
        expect(seenMap).toBe(sources);

        const eventsA = [
            makeEvent("a-1", 0, 1_000_000, "request.started", { model: "m1" }, { run_id: "run-1" }),
            makeEvent("a-2", 1, 2_000_000, "request.completed", { model: "m1" }, { run_id: "run-1" }),
        ];
        const eventsB = [
            ...eventsA,
            makeEvent("b-1", 2, 3_000_000, "request.started", { model: "m1" }, { request_id: "req-2", run_id: "run-2" }),
            makeEvent("b-2", 3, 4_000_000, "request.completed", { model: "m1" }, { request_id: "req-2", run_id: "run-2" }),
        ];
        const sa = new SessionStore();
        sa.append(eventsA);
        const sb = new SessionStore();
        sb.append(eventsB);
        const anaA = analyzeSessionAtImmutable(sa.events, sa.events.length);
        const anaB = analyzeSessionAtImmutable(sb.events, sb.events.length);
        const cmp = compareAnalyses(anaA, anaB, "request");
        expect(cmp.alignment.pairs.length).toBe(2);
        expect(cmp.alignment.pairs[1]?.a).toBeNull();
        expect(cmp.alignment.pairs[1]?.b?.key).toContain("req-2");
        const cursor = new AlignmentCursor();
        const aligned = cursor.read(anaA.groups.request, anaB.groups.request);
        expect(aligned.pairs.length).toBe(2);
        expect(aligned.pairs[1]?.b?.key).toContain("req-2");
        expect(anaB.groups.turn.units.length).toBe(2);
        expect(unitGroupDelta(anaB.groups.request)).toBeUndefined();
    });

    it("R1: recovers evicted active requests on completion (repairActive/repairFinished clear guard)", () => {
        const events = [
            makeEvent("r1-s", 0, 1_000_000, "request.started", { model: "m1" }, { request_id: "r1" }),
            makeEvent("r2-s", 1, 2_000_000, "request.started", { model: "m1" }, { request_id: "r2" }),
            makeEvent("r3-s", 2, 3_000_000, "request.started", { model: "m1" }, { request_id: "r3" }),
            makeEvent("r3-c", 3, 4_000_000, "request.completed", { model: "m1" }, { request_id: "r3" }),
            makeEvent("r2-c", 4, 5_000_000, "request.completed", { model: "m1" }, { request_id: "r2" }),
        ];
        const store = new SessionStore();
        store.append(events);
        const model = derivePipeline(store.events, { nowNs: 6_000_000, maxActive: 2, maxFinished: 2 });
        expect(model.omittedActive ?? 0).toBe(0);
        expect(model.requests.some((r) => r.requestId === "r1" && r.state === "active")).toBe(true);
    });

    it("R1: isolates repeated derivePipelineAt calls from caller mutation of returned model", () => {
        const store = new SessionStore();
        store.append([
            makeEvent("iso-1", 0, 1_000_000, "request.started", { model: "m1" }, { request_id: "iso-r1" }),
            makeEvent("iso-2", 1, 2_000_000, "request.completed", { model: "m1" }, { request_id: "iso-r1" }),
        ]);
        const first = derivePipelineAt(store.events, store.events.length, { nowNs: 3_000_000 });
        expect(first.requests.length).toBe(1);
        first.requests.length = 0;
        const second = derivePipelineAt(store.events, store.events.length, { nowNs: 3_000_000 });
        expect(second.requests.length).toBe(1);
        expect(second).not.toBe(first);
    });
});

describe("Wave-15N Group B: wire seams 1, 3, 6, 7", () => {
    it("Seam 1: accepts closed TREE2 budget schema IDs including 2x12 and rejects untrimmed/unknown values", () => {
        expect(readTree2BudgetSchema(TREE2_BUDGET_SCHEMA)).toBe(TREE2_BUDGET_SCHEMA);
        expect(readTree2BudgetSchema("cplm_tree2_budget_controller_2x12_v1")).toBe("cplm_tree2_budget_controller_2x12_v1");
        expect(readTree2BudgetSchema("cplm_tree2_budget_9f_v1")).toBe("cplm_tree2_budget_9f_v1");
        expect(readTree2BudgetSchema(" cplm_tree2_budget_controller_2x12_v1")).toBeNull();
        expect(readTree2BudgetSchema("cplm_tree2_budget_unknown_v9")).toBeNull();

        const health = parseHealth({
            backends: [{
                name: "llamacpp",
                available: true,
                capabilities: ["chat"],
                runtime: {
                    diagnostics: {
                        cplm: {
                            tree2_budget_active: true,
                            tree2_budget_schema: "cplm_tree2_budget_controller_2x12_v1",
                            tree2_budget_sha256: BUDGET_SHA,
                        },
                    },
                },
            }],
        });
        expect(health?.backends[0]?.runtime?.diagnostics?.cplm?.tree2BudgetSchema).toBe("cplm_tree2_budget_controller_2x12_v1");

        const events = [
            makeEvent("s1-start", 0, 500_000, "session.started", { text_capture: "none" }),
            makeEvent("s1-ok", 1, 1_000_000, "backend.metrics.sample", {
                cplm: {
                    tree2_budget_active: true,
                    tree2_budget_schema: "cplm_tree2_budget_controller_2x12_v1",
                    tree2_budget_sha256: BUDGET_SHA,
                },
            }),
        ];
        const sens = assessExportSensitivityAt(events, {}, events.length);
        expect(sens.unrecognizedText ?? false).toBe(false);
        expect(sens.unrecognizedTextEvents ?? 0).toBe(0);
    });

    it("Seam 3: accepts native SI prefix checkpoint verbs and u64 decimal strings above 2^53-1", () => {
        for (const verb of ["capture", "captured", "hit_slot", "hit_host", "miss", "evicted", "spilled", "restored"]) {
            expect(PREFIX_CHECKPOINT_DETAIL_RE.test(`${verb} tokens=42 bytes=1024`)).toBe(true);
        }
        expect(PREFIX_CHECKPOINT_DETAIL_RE.test("hit_host secret=hunter2")).toBe(false);
        expect(PREFIX_CHECKPOINT_DETAIL_RE.test("arbitrary prose")).toBe(false);

        const cpPayload = {
            tokens: "9007199254740993",
            elapsed_ms: 1.5,
            detail: "hit_host tokens=16 bytes=4096",
            fields: {
                "prefix_checkpoint.checkpoints_planned": 1,
                "prefix_checkpoint.checkpoints_captured": 1,
                "prefix_checkpoint.captured_bytes": "18446744073709551615",
                "prefix_checkpoint.slot_hits": 0,
                "prefix_checkpoint.host_hits": "9007199254740993",
                "prefix_checkpoint.misses": 0,
                "prefix_checkpoint.restored_tokens": 16,
                "prefix_checkpoint.host_puts": 1,
                "prefix_checkpoint.host_evictions": 0,
                "prefix_checkpoint.host_rejected": 0,
                "prefix_checkpoint.host_bytes": 4096,
                "prefix_checkpoint.host_entries": 1,
            },
        };
        const parsed = parseLastPrefixCheckpointEvent(cpPayload);
        expect(parsed).not.toBeNull();
        expect(parsed?.tokens).toBe("9007199254740993");
        expect(parsed?.fields["prefix_checkpoint.captured_bytes"]).toBe("18446744073709551615");

        const events = [
            makeEvent("s3-start", 0, 500_000, "session.started", { text_capture: "none" }),
            makeEvent("s3-ok", 1, 1_000_000, "backend.metrics.sample", {
                last_prefix_checkpoint_event: cpPayload,
            }),
        ];
        const sens = assessExportSensitivityAt(events, {}, events.length);
        expect(sens.unrecognizedText ?? false).toBe(false);
        expect(sens.unrecognizedTextEvents ?? 0).toBe(0);
    });

    it("Seam 6: parses speculative_distribution distinguishing absent vs 0 and renders in Producers panel", () => {
        expect(parseSpeculativeDistribution(undefined)).toBeNull();
        expect(parseSpeculativeDistribution(null)).toBeNull();
        const zeroDist = parseSpeculativeDistribution({
            verifier_mode: "stochastic_rejection",
            sample_count: 0,
            window_capacity: 128,
            mean_expected_acceptance: 0,
            mean_tv_distance: 0,
            observed_accept_rate: 0,
            finite: true,
        });
        expect(zeroDist).toEqual({
            verifierMode: "stochastic_rejection",
            sampleCount: 0,
            windowCapacity: 128,
            meanExpectedAcceptance: 0,
            meanTvDistance: 0,
            observedAcceptRate: 0,
            finite: true,
        });

        const health = parseHealth({
            backends: [{
                name: "llamacpp",
                available: true,
                capabilities: ["speculative"],
                runtime: {
                    diagnostics: {
                        speculative_distribution: {
                            verifier_mode: "stochastic_rejection",
                            sample_count: 1000,
                            window_capacity: 1024,
                            mean_expected_acceptance: 0.7,
                            mean_tv_distance: 0.3,
                            observed_accept_rate: 0.5,
                            finite: true,
                        },
                    },
                },
            }],
        });
        expect(health?.backends[0]?.runtime?.diagnostics?.speculativeDistribution?.sampleCount).toBe(1000);
        const conn = {
            id: "c1",
            url: "http://127.0.0.1:8080/events",
            label: "local",
            hasToken: false,
            streamUrl: "http://127.0.0.1:8080/events",
            discovery: null,
            identity: null,
            health,
            healthFresh: true,
            status: {
                state: "open",
                url: "http://127.0.0.1:8080/events",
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
                serverDropped: 0,
                resumeGaps: 0,
                lastError: null,
            },
        } as ProducerConnection;
        const rows = producerBackendDiagnostics(conn);
        expect(rows?.some(([k, v]) => k.includes("speculative dist") && v.includes("1000/1024") && v.includes("70.0%") && v.includes("50.0%") && v.includes("0.300"))).toBe(true);

        const nonFiniteHealth = parseHealth({
            backends: [{
                name: "llamacpp",
                available: true,
                capabilities: ["speculative"],
                runtime: {
                    diagnostics: {
                        speculative_distribution: {
                            verifier_mode: "stochastic_rejection",
                            sample_count: 5,
                            window_capacity: 128,
                            mean_expected_acceptance: null,
                            mean_tv_distance: null,
                            observed_accept_rate: null,
                            finite: false,
                        },
                    },
                },
            }],
        });
        const nonFiniteRows = producerBackendDiagnostics({ ...conn, health: nonFiniteHealth });
        expect(nonFiniteRows?.some(([k, v]) => k.includes("speculative dist") && v.includes("5/128") && v.includes("non-finite") && !v.includes("NaN"))).toBe(true);
    });

    it("Seam 7: validates flat and wrapped prepacker status events cleanly and flags malformed/path leaks", () => {
        const valid = {
            schema: PREPACKER_STATUS_SCHEMA,
            status: "warm",
            file_count: 2,
            wire_bytes: 335,
            block_count: 4,
            dirty_blocks: 1,
            cold_reads: 2,
            hot_reads: 5,
            prefix_sha256: VALID_SHA,
            link_domain_closed: true,
        };
        expect(parsePrepackerStatusEnvelope(valid)?.wireBytes).toBe(335);
        expect(parsePrepackerStatusEnvelope({ prepacker_status: valid })?.status).toBe("warm");
        expect(parsePrepackerStatusEnvelope({ ...valid, prefix_sha256: null })?.prefixSha256).toBeNull();
        expect(parsePrepackerStatusEnvelope({ ...valid, block_count: 17 })).toBeNull();
        expect(parsePrepackerStatusEnvelope({ ...valid, block_count: 4, dirty_blocks: 5 })).toBeNull();
        expect(parsePrepackerStatusEnvelope({ ...valid, raw_path: "C:/secret/a.py" })).toBeNull();
        expect(parsePrepackerStatusEnvelope({ ...valid, prefix_sha256: "BAD" })).toBeNull();

        const cleanEvents = [
            makeEvent("pp-start", 0, 500_000, "session.started", { text_capture: "none" }),
            makeEvent("pp-flat", 1, 1_000_000, "runtime.prepacker.status", valid),
            makeEvent("pp-wrap", 2, 2_000_000, "backend.metrics.sample", {
                prepacker_status: valid,
            }),
        ];
        const cleanSens = assessExportSensitivityAt(cleanEvents, {}, cleanEvents.length);
        expect(cleanSens.unrecognizedText ?? false).toBe(false);
        expect(cleanSens.unrecognizedTextEvents ?? 0).toBe(0);

        const dirtyEvents = [
            makeEvent("pp-start-2", 0, 500_000, "session.started", { text_capture: "none" }),
            makeEvent("pp-leak", 1, 1_000_000, "runtime.prepacker.status", {
                ...valid,
                raw_path: "/home/user/private.py",
            }),
        ];
        const dirtySens = assessExportSensitivityAt(dirtyEvents, {}, dirtyEvents.length);
        expect(dirtySens.unrecognizedTextEvents).toBeGreaterThan(0);

        const dirtyBlockOverflow = [
            makeEvent("pp-start-3", 0, 500_000, "session.started", { text_capture: "none" }),
            makeEvent("pp-dirty", 1, 1_000_000, "runtime.prepacker.status", {
                ...valid,
                block_count: 4,
                dirty_blocks: 5,
            }),
        ];
        const overflowSens = assessExportSensitivityAt(dirtyBlockOverflow, {}, dirtyBlockOverflow.length);
        expect(overflowSens.unrecognizedTextEvents).toBeGreaterThan(0);
    });
});

describe("Wave-15N Group C: Wave-10 AST orphans wired through real production owners", () => {
    it("Rank #4: surfaces LiveIngestClient.lastCursorDiagnostic through LiveConnectionManager & producerCardModel without leaking raw IDs", async () => {
        const store = new SessionStore();
        const encoder = new TextEncoder();
        const fetchMock = vi.fn(async () => {
            const body = new ReadableStream<Uint8Array>({
                start(controller) {
                    const ev = JSON.stringify(makeEvent("sse-1", 0, 1_000_000, "request.started"));
                    controller.enqueue(encoder.encode(`id: secret-cursor-id-999\ndata: ${ev}\n\n`));
                    controller.close();
                },
            });
            return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
        });
        const mgr = new LiveConnectionManager(store, { fetch: fetchMock as unknown as typeof fetch });
        const added = await mgr.add({ url: "http://127.0.0.1:18080/events", transport: "sse" });
        await new Promise((r) => setTimeout(r, 40));
        const closed = await mgr.remove(added.id);
        expect(closed).not.toBeNull();
        expect(closed?.lastCursorDiagnostic).toBeDefined();
        const card = producerCardModel(closed!, true);
        if (closed?.lastCursorDiagnostic) {
            const diagText = (card.backendDiagnostics ?? []).map(([k, v]) => `${k}:${v}`).join(" ");
            expect(diagText).toContain("cursor diag");
            expect(diagText).not.toContain("secret-cursor-id-999");
        }
    });

    it("Rank #8: tracks SessionStore.snapshotDetaches generation-locally in ViewTabsController.renderDiagnostics", () => {
        const origDoc = globalThis.document;
        const elements = new Map<string, FakeEl>();
        for (const id of [
            "view-diagnostics",
            "view-topology",
            "view-compare",
            "view-inference3d",
            "view-xray3d",
            "view-overview",
            "view-timeline",
            "view-replay",
            "tab-diagnostics",
            "tab-topology",
            "tab-compare",
            "tab-inference3d",
            "tab-xray3d",
            "tab-overview",
            "tab-timeline",
            "tab-replay",
        ]) {
            const el = makeFakeEl("div", id);
            el.hidden = true;
            elements.set(id, el);
        }
        (globalThis as unknown as { document: unknown }).document = {
            activeElement: null,
            createElement: (tag: string) => makeFakeEl(tag),
            getElementById: (id: string) => {
                let el = elements.get(id);
                if (!el) {
                    el = makeFakeEl("div", id);
                    el.hidden = true;
                    elements.set(id, el);
                }
                return el;
            },
            querySelectorAll: () => [],
        };
        try {
            const store = new SessionStore();
            store.append([makeEvent("d-1", 0, 1_000_000, "request.started")]);
            const cursor = new ReplayCursor(store.events);
            const tabs = new ViewTabsController([], {
                getStore: () => store,
                getCursor: () => cursor,
                getSelectedId: () => null,
                isFollow: () => true,
                describeSource: () => "test",
                healthByInstance: () => ({ map: new Map(), levels: new Map(), stamp: "" }),
                setHighlighted: () => {},
                selectEventById: () => {},
                selectEvent: () => {},
                seekTo: () => {},
                onRender: () => {},
                onLiveRender: () => {},
            });

            const detachesBeforeHidden = store.snapshotDetaches;
            tabs.render("overview", store.events);
            expect(store.snapshotDetaches).toBe(detachesBeforeHidden);

            const diagEl = elements.get("view-diagnostics")!;
            tabs.render("diagnostics", store.events);
            const initialText = diagEl.querySelector('[data-testid="diag-index-stat-snapshotDetaches"]')?.textContent ?? "";
            expect(initialText).toContain("events=0");

            const held = store.events;
            store.append([makeEvent("d-2", 1, 2_000_000, "request.completed")]);
            expect(held.length).toBe(1);
            tabs.render("diagnostics", store.events);
            const afterDetachText = diagEl.querySelector('[data-testid="diag-index-stat-snapshotDetaches"]')?.textContent ?? "";
            expect(afterDetachText).toContain("events=1");

            store.reset("fixture", "replacement");
            store.append([makeEvent("d-3", 0, 3_000_000, "request.started")]);
            tabs.render("diagnostics", store.events);
            const resetText = diagEl.querySelector('[data-testid="diag-index-stat-snapshotDetaches"]')?.textContent ?? "";
            expect(resetText).toContain("events=0");
        } finally {
            (globalThis as unknown as { document: unknown }).document = origDoc;
        }
    });

    it("Rank #12: wires findBursts into FindingsController.verifySelectedBursts and renderFindingsPanel", () => {
        const origDoc = globalThis.document;
        (globalThis as unknown as { document: unknown }).document = {
            createElement: (tag: string) => makeFakeEl(tag),
        };
        try {
            const events = [
                makeEvent("eb-1", 0, 1_000_000, "tool.failed"),
                makeEvent("eb-2", 1, 2_000_000, "tool.failed"),
                makeEvent("eb-3", 2, 3_000_000, "tool.failed"),
                makeEvent("eb-4", 3, 100_000_000_000, "tool.failed"),
            ];
            const ctrl = new FindingsController({ highlightEvents: () => {}, selectEvent: () => {} });
            ctrl.setFindings([{
                id: "error-burst:1",
                kind: "error-burst",
                severity: "warning",
                startNs: 1_000_000,
                endNs: 3_000_000,
                summary: "3 failures",
                evidenceEventIds: ["eb-1", "eb-2", "eb-3", "eb-4"],
                facts: { failures: 4 },
                provenance: "derived",
            }]);
            ctrl.select("error-burst:1");
            const nodes = renderFindingsPanel(ctrl, {
                relativeTime: (ns) => `${ns}`,
                onChange: () => {},
                getEvents: () => events,
            });
            const host = makeFakeEl("div");
            host.append(...nodes);
            const btn = host.querySelector('[data-testid="diag-verify-bursts"]');
            expect(btn).not.toBeNull();
            btn!.click();
            const result = ctrl.burstVerification();
            expect(result).not.toBeNull();
            expect(result?.burstCount).toBe(1);
            expect(result?.matchedCount).toBe(3);
            expect(result?.mismatchCount).toBe(1);
            expect(result?.mismatchedIds).toEqual(["eb-4"]);

            // Growing evidence under the same selected finding invalidates stale burst verification
            ctrl.setFindings([{
                id: "error-burst:1",
                kind: "error-burst",
                severity: "warning",
                startNs: 1_000_000,
                endNs: 4_000_000,
                summary: "4 failures",
                evidenceEventIds: ["eb-1", "eb-2", "eb-3", "eb-4", "eb-5"],
                facts: { failures: 5 },
                provenance: "derived",
            }]);
            expect(ctrl.burstVerification()).toBeNull();
        } finally {
            (globalThis as unknown as { document: unknown }).document = origDoc;
        }
    });

    it("Rank #16: wires mergeSamples into verifyHistoryRowWithMerge matching dyadic cached rows", () => {
        const events = [
            makeEvent("x-1", 0, 1_000_000, "xray.residency.sample", {
                model: "m1",
                layer_count: 2,
                layer_bucket: 1,
                layers: [0.4, 0.8],
            }),
            makeEvent("x-2", 1, 2_000_000, "xray.residency.sample", {
                model: "m1",
                layer_count: 2,
                layer_bucket: 1,
                layers: [0.6, 0.2],
            }),
        ];
        const model = {
            key: "inst-1|m1",
            layerCount: 2,
            hardFaultTracing: "off" as string | null,
        };
        const { history } = updateHistory(null, events, model, { session: "s1", revision: 1 });
        expect(history.rows.length).toBeGreaterThan(0);
        const row = history.rows[0]!;
        const check = verifyHistoryRowWithMerge(history, row);
        expect(check).not.toBeNull();
        expect(check?.matches).toBe(true);
        expect(check?.sampleCount).toBe(row.width);
        expect(verifyHistoryRowWithMerge(history, { ...row, from: 2, to: 0 })).toBeNull();
    });
});
