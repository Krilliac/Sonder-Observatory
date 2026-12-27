import { describe, expect, it, vi } from "vitest";
import { CompareController, analyzeSession } from "../src/compare";
import { analyzeSessionAtImmutable } from "../src/compare/summary";
import { derivePipeline, derivePipelineAt, pipelineIndexStats } from "../src/inference3d/derive";
import { tokenRidgeRows } from "../src/inference3d/tokenRidge";
import { parseHealth, parseW2RepackDiagnostics } from "../src/ingest/live/health";
import type { ProducerConnection } from "../src/ingest/live/manager";
import { relatedEvents } from "../src/inspector/related";
import { renderInspector } from "../src/inspector/inspector";
import type { ObservatoryEvent } from "../src/protocol/events";
import { readRegisteredIndexStats } from "../src/query/indexStatsRegistry";
import { getSharedHistoryOrdinals } from "../src/query/sharedOrdinals";
import { ProducersPanel, producerBackendDiagnostics, producerCardModel } from "../src/renderer/producersPanel";
import { ViewTabsController } from "../src/renderer/viewTabs";
import { ReplayCursor } from "../src/replay/controller";
import { markOrdered } from "../src/replay/lookup";
import { SessionStore } from "../src/replay/session";

interface FakeEl {
    tag: string;
    id: string;
    className: string;
    title: string;
    textContent: string | null;
    hidden: boolean;
    disabled: boolean;
    tabIndex: number;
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
    dispatchEvent(ev: { type: string }): boolean;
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
        parentNode: null,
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
                if (typeof n === "string") {
                    el.textContent = (el.textContent ?? "") + n;
                } else {
                    n.parentNode = el;
                    el.children.push(n);
                }
            }
        },
        insertBefore(node, ref) {
            node.parentNode = el;
            const idx = ref ? el.children.indexOf(ref) : -1;
            if (idx >= 0) el.children.splice(idx, 0, node);
            else el.children.push(node);
            return node;
        },
        replaceChildren(...nodes) {
            el.children = [];
            el.textContent = "";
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
        dispatchEvent(ev) {
            for (const fn of el.listeners[ev.type] ?? []) fn(ev);
            return true;
        },
        click() {
            el.dispatchEvent({ type: "click" });
        },
        focus() {},
        querySelector(sel) {
            return el.querySelectorAll(sel)[0] ?? null;
        },
        querySelectorAll(sel) {
            const out: FakeEl[] = [];
            const match = (node: FakeEl): boolean => {
                if (typeof node.getAttribute !== "function") return false;
                const attrMatch = /^\[([a-z0-9-]+)="([^"]+)"\]$/i.exec(sel);
                if (attrMatch) {
                    return node.getAttribute(attrMatch[1]!) === attrMatch[2]!;
                }
                if (sel.startsWith("#")) return node.id === sel.slice(1);
                return node.tag.toLowerCase() === sel.toLowerCase();
            };
            const visit = (node: FakeEl): void => {
                if (!Array.isArray(node.children)) return;
                for (const c of node.children) {
                    if (match(c)) out.push(c);
                    visit(c);
                }
            };
            visit(el);
            return out;
        },
    };
    return el;
}

function makeEvent(
    seq: number,
    eventType: string,
    attributes: Record<string, unknown> = {},
    overrides: Partial<ObservatoryEvent> = {},
): ObservatoryEvent {
    return {
        schema: "sonder.observatory.event/1",
        event_id: `w15o-${seq}`,
        sequence: seq,
        event_type: eventType,
        wall_time: new Date(Date.parse("2026-12-27T07:00:00.000Z") + seq * 10).toISOString(),
        mono_ns: 1_000_000_000 + seq * 10_000_000,
        session_id: "w15o-session",
        producer: {
            name: "sonder-inference",
            version: "0.5.0",
            node_id: "node-a",
            instance_id: "inst-a",
            role: "inference",
            synthetic: true,
        },
        request_id: `r-${Math.floor((seq - 1) / 4) + 1}`,
        run_id: "run-1",
        model_instance_id: "model-a",
        attributes,
        ...overrides,
    };
}

function makeConnection(diagnostics: Record<string, unknown>): ProducerConnection {
    const health = parseHealth({
        instance_id: "inst-a",
        backends: [
            {
                name: "cpu",
                available: true,
                capabilities: [],
                runtime: { diagnostics },
            },
        ],
    });
    return {
        id: "conn-w2",
        url: "http://127.0.0.1:11437",
        label: "inference",
        hasToken: false,
        streamUrl: "http://127.0.0.1:11437/sse",
        discovery: null,
        identity: {
            name: "sonder-inference",
            version: "0.5.0",
            node_id: "node-a",
            instance_id: "inst-a",
            role: "inference",
            synthetic: true,
        },
        health,
        healthFresh: true,
        node: null,
        status: {
            state: "open",
            url: "http://127.0.0.1:11437/sse",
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
            bufferCapacity: 1000,
            batches: 0,
            lastError: null,
        },
    };
}

describe("Wave-15O Group A: SessionStore invariants, shared ordinals, lazy Pipeline & Compare parity", () => {
    it("preserves distinct frozen producer/attributes, intra-event aliases, Object.is(-0/NaN), sparse holes, cycle & accessor rejection", () => {
        const store = new SessionStore();
        store.reset("fixture", "synthetic");
        const shared = { name: "shared", zero: -0, nan: Number.NaN };
        const ev1 = makeEvent(1, "request.started");
        const ev2 = makeEvent(2, "request.started");
        const sparse = new Array(3);
        sparse[1] = shared;
        sparse[2] = undefined;
        ev1.attributes = { a: shared, b: shared, arr: sparse };
        ev2.attributes = ev1.attributes;
        ev2.producer = ev1.producer;
        store.append([ev1, ev2]);

        const snap = store.events;
        expect(snap[0]).not.toBe(ev1);
        expect(snap[0]!.producer).not.toBe(snap[1]!.producer);
        expect(snap[0]!.attributes).not.toBe(snap[1]!.attributes);
        expect(snap[0]!.attributes.a).toBe(snap[0]!.attributes.b);
        expect(snap[0]!.attributes.a).toBe((snap[0]!.attributes.arr as unknown[])[1]);
        expect(Object.is((snap[0]!.attributes.a as { zero: number }).zero, -0)).toBe(true);
        expect(Object.is((snap[0]!.attributes.a as { nan: number }).nan, Number.NaN)).toBe(true);
        expect(Object.isFrozen(snap[0]!.attributes.a)).toBe(true);
        expect(Reflect.ownKeys(snap[0]!.attributes.arr as object)).toEqual(["1", "2", "length"]);

        shared.name = "mutated";
        ev1.producer.name = "mutated-producer";
        expect((snap[0]!.attributes.a as { name: string }).name).toBe("shared");
        expect(snap[0]!.producer.name).toBe("sonder-inference");
        expect(Reflect.ownKeys(snap[0]!)).toEqual(Reflect.ownKeys(ev1));

        const poisoned = makeEvent(3, "request.started");
        Object.defineProperty(poisoned.attributes, "bad", {
            enumerable: true,
            get() {
                throw new Error("getter-accessed");
            },
        });
        expect(() => store.append([makeEvent(4, "request.started"), poisoned])).toThrow(/accessor/);
        expect(store.eventCount).toBe(2);

        const cyclic: Record<string, unknown> = {};
        cyclic.self = cyclic;
        expect(() => store.append([makeEvent(5, "request.started", { cyclic })])).toThrow(/circular/);
        expect(store.eventCount).toBe(2);

        // Snapshot length stability across subsequent append & reset.
        store.append([makeEvent(6, "request.completed")]);
        expect(snap.length).toBe(2);
        expect(store.events.length).toBe(3);
        store.reset("live", "fresh");
        store.append([makeEvent(1, "request.started")]);
        expect(store.eventCount).toBe(1);
        expect(snap.length).toBe(2);
    });

    it("transfers SharedHistoryOrdinalSidecar on pure extension and invalidates on non-pure merge/retention drop", () => {
        const store = new SessionStore({ maxLiveEvents: 4 });
        store.reset("live", "synth");
        store.append([makeEvent(1, "request.started"), makeEvent(2, "request.completed")]);
        const s1 = store.events;
        const o1 = getSharedHistoryOrdinals(s1);
        expect(o1).not.toBeNull();
        expect(o1!.processed).toBe(2);

        // Pure extension transfers the sidecar instance.
        store.append([makeEvent(3, "request.started"), makeEvent(4, "request.completed")]);
        const s2 = store.events;
        const o2 = getSharedHistoryOrdinals(s2);
        expect(o2).toBe(o1);
        expect(o2!.processed).toBe(4);

        // Out-of-order merge invalidates and creates a fresh sidecar.
        store.append([
            {
                ...makeEvent(10, "request.started"),
                event_id: "ooo-1",
                sequence: 0,
                mono_ns: 900_000_000,
                request_id: "r-ooo",
            },
        ]);
        const s3 = store.events;
        const o3 = getSharedHistoryOrdinals(s3);
        expect(o3).not.toBe(o2);
        expect(o3!.processed).toBe(s3.length);

        // Isolated in-order retention drop past maxLiveEvents invalidates and rebuilds cleanly.
        const retStore = new SessionStore({ maxLiveEvents: 4 });
        retStore.reset("live", "ret");
        retStore.append([
            makeEvent(1, "request.started", {}, { request_id: "ret-1" }),
            makeEvent(2, "request.completed", {}, { request_id: "ret-1" }),
            makeEvent(3, "request.started", {}, { request_id: "ret-2" }),
            makeEvent(4, "request.completed", {}, { request_id: "ret-2" }),
        ]);
        const rs1 = retStore.events;
        const ro1 = getSharedHistoryOrdinals(rs1);
        expect(ro1).not.toBeNull();
        expect(ro1!.processed).toBe(4);
        retStore.append([
            makeEvent(5, "request.started", {}, { request_id: "ret-3" }),
            makeEvent(6, "request.completed", {}, { request_id: "ret-3" }),
        ]);
        const rs2 = retStore.events;
        expect(rs2.length).toBe(3);
        expect(rs2[0]!.sequence).toBe(4);
        const ro2 = getSharedHistoryOrdinals(rs2);
        expect(ro2).not.toBe(ro1);
        expect(ro2!.processed).toBe(3);
        expect(ro2!.requestOrd[0]).toBe(1);
        expect(ro2!.requestOrd[1]).toBe(2);
        expect(ro2!.requestOrd[2]).toBe(2);
    });

    it("avoids per-event flush storm when laneCount > maxLanes with >600 finished requests", () => {
        const store = new SessionStore();
        store.reset("live", "synth");
        const batch: ObservatoryEvent[] = [];
        for (let i = 0; i < 650; i += 1) {
            const model = i % 2 === 0 ? "model-alpha" : "model-beta";
            batch.push(makeEvent(i * 2 + 1, "request.started", { model }, { request_id: `ml-${i}` }));
            batch.push(makeEvent(i * 2 + 2, "request.completed", { model, completion_tokens: 1 }, { request_id: `ml-${i}` }));
        }
        store.append(batch);
        const start = performance.now();
        const model = derivePipelineAt(store.events, undefined, { maxLanes: 1 });
        const elapsedMs = performance.now() - start;
        const ref = derivePipeline(store.events, { maxLanes: 1 });
        expect(model.lanes.length).toBe(1);
        expect(model.omittedLanes).toBe(1);
        expect(model.requests.map((r) => r.id)).toEqual(ref.requests.map((r) => r.id));
        expect(elapsedMs).toBeLessThan(2000);
    });

    it("keeps derivePipelineAt lazy checkpoints, repeat-read memo identity, ReadonlyMap rejection, and reopened ID parity across eviction", () => {
        const types = ["request.started", "inference.token.generated", "inference.sampling.candidates", "request.completed"];
        const attrs = [
            { model: "qwen-a", prompt_tokens: 16, text_capture: "none" },
            { index: 0, tokens: 1, probability: 0.75, token_id: 1 },
            {
                index: 0,
                probability_basis: "softmax",
                candidates: [
                    { token_id: 1, probability: 0.75 },
                    { token_id: 2, probability: 0.25 },
                ],
            },
            { model: "qwen-a", completion_tokens: 8, total_ms: 40, ttft_ms: 10 },
        ];
        const store = new SessionStore();
        store.reset("live", "synthetic");
        const batch: ObservatoryEvent[] = [];
        for (let i = 0; i < 6000; i += 1) {
            const reqNum = (i >>> 2) + 1;
            const rid = reqNum === 1 || reqNum === 1500 ? "reopened-req" : `r-${reqNum}`;
            batch.push(makeEvent(i + 1, types[i & 3]!, attrs[i & 3]!, { request_id: rid }));
        }
        store.append(batch);
        const events = store.events;

        const cold = derivePipelineAt(events);
        const statsCold = pipelineIndexStats();
        expect(statsCold?.checkpoints).toBe(1);
        expect(statsCold?.builds).toBe(1);

        const ord = getSharedHistoryOrdinals(store.events, events.length);
        expect(ord).not.toBeNull();
        expect(ord!.processed).toBe(events.length);
        expect(ord!.streamOrd[0]).toBeGreaterThan(0);
        expect(ord!.requestOrd[0]).toBeGreaterThan(0);

        const cut = 2400;
        const first = derivePipelineAt(events, cut);
        const again = derivePipelineAt(events, cut);
        expect(again).not.toBe(first);
        expect(again.tokenRidge).toBe(first.tokenRidge);
        if (first.tokenRidgeKey !== null) {
            const s1 = first.tokenRidgeSources.get(first.tokenRidgeKey)!;
            const s2 = again.tokenRidgeSources.get(first.tokenRidgeKey)!;
            expect(s1).toBe(s2);
            expect(tokenRidgeRows(s1)).toBe(tokenRidgeRows(s2));
        }

        // Verify read-only Map facade rejects direct and borrowed mutations.
        expect(() => (first.tokenRidgeSources as Map<string, unknown>).set("x", {})).toThrow(TypeError);
        expect(() => Map.prototype.set.call(first.tokenRidgeSources, "x", {})).toThrow(TypeError);

        // Verify parity against cold derivePipeline including reopened request ID after terminal eviction.
        const coldRef = derivePipeline(events);
        expect(cold.requests.length).toBe(coldRef.requests.length);
        expect(cold.requests.map((r) => r.id)).toEqual(coldRef.requests.map((r) => r.id));
        expect(cold.tokenRidgeFacts.size).toBe(coldRef.tokenRidgeFacts.size);

        // Verify Compare parity at full and rewound cuts.
        const cmpRef = analyzeSession(events.slice(0, cut));
        const cmpInc = analyzeSessionAtImmutable(events, cut);
        expect(cmpInc.requests.length).toBe(cmpRef.requests.length);
        expect(cmpInc.totals).toEqual(cmpRef.totals);
        expect(cmpInc.groups.request.units.length).toBe(cmpRef.groups.request.units.length);
    });

    it("handles first turn attribute arriving after stride 4096 without throwing on lazy checkpoint rewind", () => {
        const store = new SessionStore();
        store.reset("live", "turn-after-stride");
        const batch: ObservatoryEvent[] = [];
        for (let i = 0; i < 5000; i += 1) {
            const type = (i & 1) === 0 ? "request.started" : "request.completed";
            const attrs: Record<string, unknown> =
                type === "request.started"
                    ? { model: "qwen-a" }
                    : { model: "qwen-a", completion_tokens: 4, total_ms: 20 };
            if (i === 4500) {
                attrs.turn = "turn-1";
            }
            batch.push(makeEvent(i + 1, type, attrs, { request_id: `t-${Math.floor(i / 2) + 1}` }));
        }
        store.append(batch);
        const events = store.events;

        const cold5000 = analyzeSessionAtImmutable(events, 5000);
        const ref5000 = analyzeSession(events.slice(0, 5000));
        expect(cold5000.groups.turn.keySource).toBe("reported");
        expect(cold5000.totals).toEqual(ref5000.totals);
        expect(cold5000.groups.turn).toEqual(ref5000.groups.turn);

        const rewound2000 = analyzeSessionAtImmutable(events, 2000);
        const ref2000 = analyzeSession(events.slice(0, 2000));
        expect(rewound2000.groups.turn.keySource).toBe("inferred");
        expect(rewound2000.totals).toEqual(ref2000.totals);
        expect(rewound2000.groups.turn).toEqual(ref2000.groups.turn);

        const back5000 = analyzeSessionAtImmutable(events, 5000);
        expect(back5000.groups.turn.keySource).toBe("reported");
        expect(back5000.totals).toEqual(ref5000.totals);
        expect(back5000.groups.turn).toEqual(ref5000.groups.turn);
        expect(back5000.requests.length).toBe(ref5000.requests.length);
    });
});

describe("Wave-15O Group B: w2_repack closed-key validator & ProducersPanel UI", () => {
    it("validates closed keys, group totals, elapsed aliases, and distinguishes 0 from absent", () => {
        expect(
            parseW2RepackDiagnostics({
                calls: 0,
                pq2_groups: 0,
                q4_groups: 0,
                ccd1_pinned: false,
                last_elapsed_us: 0,
            }),
        ).toEqual({
            calls: 0,
            pq2Groups: 0,
            q4Groups: 0,
            groups: 0,
            hasSubgroupCounts: true,
            ccd1Pinned: false,
            lastElapsedUs: 0,
        });

        expect(
            parseW2RepackDiagnostics({
                calls: 12,
                pq2_groups: 7,
                q4_groups: 5,
                groups: 12,
                ccd1_pinned: true,
                last_elapsed_us: 420,
                elapsed_us: 420,
            }),
        ).toEqual({
            calls: 12,
            pq2Groups: 7,
            q4Groups: 5,
            groups: 12,
            hasSubgroupCounts: true,
            ccd1Pinned: true,
            lastElapsedUs: 420,
        });

        expect(
            parseW2RepackDiagnostics({
                calls: 3,
                groups: 9,
                ccd1_pinned: true,
                elapsed_us: 99,
            }),
        ).toEqual({
            calls: 3,
            pq2Groups: 0,
            q4Groups: 0,
            groups: 9,
            hasSubgroupCounts: false,
            ccd1Pinned: true,
            lastElapsedUs: 99,
        });

        // Reject mismatches, unknown keys, missing required fields, bad types/numbers.
        expect(
            parseW2RepackDiagnostics({ calls: 1, pq2_groups: 2, q4_groups: 3, groups: 6, ccd1_pinned: true, last_elapsed_us: 10 }),
        ).toBeUndefined();
        expect(
            parseW2RepackDiagnostics({ calls: 1, pq2_groups: 2, ccd1_pinned: true, last_elapsed_us: 10 }),
        ).toBeUndefined();
        expect(
            parseW2RepackDiagnostics({ calls: 1, groups: 2, ccd1_pinned: true, last_elapsed_us: 10, elapsed_us: 11 }),
        ).toBeUndefined();
        expect(
            parseW2RepackDiagnostics({ calls: 1, groups: 2, ccd1_pinned: true, last_elapsed_us: 10, extra: true }),
        ).toBeUndefined();
        expect(
            parseW2RepackDiagnostics({ calls: -1, groups: 2, ccd1_pinned: true, last_elapsed_us: 10 }),
        ).toBeUndefined();
        expect(
            parseW2RepackDiagnostics({ calls: 1.5, groups: 2, ccd1_pinned: true, last_elapsed_us: 10 }),
        ).toBeUndefined();
        expect(
            parseW2RepackDiagnostics({ calls: 1, groups: 2, ccd1_pinned: "yes", last_elapsed_us: 10 }),
        ).toBeUndefined();
        expect(
            parseW2RepackDiagnostics({ calls: 1, ccd1_pinned: false, last_elapsed_us: 10 }),
        ).toBeUndefined();
    });

    it("surfaces w2Repack in producerBackendDiagnostics and ProducersPanel [data-testid='producer-w2-repack']", () => {
        const origDoc = globalThis.document;
        (globalThis as unknown as { document: unknown }).document = {
            createElement: (tag: string) => makeFakeEl(tag),
            createTextNode: (text: string) => ({ textContent: text }),
        };
        try {
            const conn = makeConnection({
                w2_repack: {
                    calls: 8,
                    pq2_groups: 3,
                    q4_groups: 5,
                    ccd1_pinned: true,
                    last_elapsed_us: 275,
                },
            });
            const rows = producerBackendDiagnostics(conn);
            expect(rows).toBeDefined();
            expect(rows).toContainEqual(["w2_repack", "8 calls · 8 groups (PQ2 3 / Q4 5) · CCD1 pinned · 275 µs"]);

            const panel = new ProducersPanel({
                onDisconnect: () => {},
                onReconnect: () => {},
                onEdit: () => {},
                onRemove: () => {},
            });
            panel.update([producerCardModel(conn)]);
            const w2El = (panel.element as unknown as FakeEl).querySelector('[data-testid="producer-w2-repack"]');
            expect(w2El?.textContent).toBe("8 calls · 8 groups (PQ2 3 / Q4 5) · CCD1 pinned · 275 µs");

            // groups-only omits "(PQ2 X / Q4 Y)" to distinguish omitted subgroup counts from measured 0.
            const groupsOnlyConn = makeConnection({
                w2_repack: {
                    calls: 4,
                    groups: 10,
                    ccd1_pinned: false,
                    elapsed_us: 150,
                },
            });
            const groupsOnlyRows = producerBackendDiagnostics(groupsOnlyConn);
            expect(groupsOnlyRows).toContainEqual(["w2_repack", "4 calls · 10 groups · OS affinity · 150 µs"]);
            panel.update([producerCardModel(groupsOnlyConn)]);
            const w2OnlyEl = (panel.element as unknown as FakeEl).querySelector('[data-testid="producer-w2-repack"]');
            expect(w2OnlyEl?.textContent).toBe("4 calls · 10 groups · OS affinity · 150 µs");
        } finally {
            (globalThis as unknown as { document: unknown }).document = origDoc;
        }
    });
});

describe("Wave-15O Group C: all 4 Wave-11 AST orphans wired to real production callers", () => {
    it("registers pipelineIndexStats and renders diag-index-stat-pipeline + on-demand contrast button", () => {
        const origDoc = globalThis.document;
        const elements = new Map<string, FakeEl>();
        for (const id of ["view-overview", "view-diagnostics", "view-agents", "view-compare", "view-3d", "view-xray3d", "extra-panels"]) {
            const el = makeFakeEl("div", id);
            el.hidden = id !== "view-diagnostics";
            elements.set(id, el);
        }
        for (const id of ["tab-overview", "tab-diagnostics", "tab-agents", "tab-compare", "tab-3d", "tab-xray3d"]) {
            elements.set(id, makeFakeEl("button", id));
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
            store.append([makeEvent(1, "request.started", { model: "qwen-a" })]);
            const cursor = new ReplayCursor(store.events);
            const validateContrast = vi.fn(() => ({
                theme: "dark",
                passes: true,
                checked: 10,
                failures: [],
            }));
            const onContrastClick = vi.fn(() => tabs.runContrastCheck());
            const tabs = new ViewTabsController([], {
                getStore: () => store,
                getCursor: () => cursor,
                getSelectedId: () => null,
                isFollow: () => true,
                describeSource: () => "test",
                getTheme: () => ({ validateContrast } as unknown as NonNullable<ReturnType<NonNullable<ConstructorParameters<typeof ViewTabsController>[1]["getTheme"]>>>),
                getDesignTokens: () => ({}),
                runThemeContrastCheck: onContrastClick,
                healthByInstance: () => ({ map: new Map(), levels: new Map(), stamp: "" }),
                setHighlighted: () => {},
                selectEventById: () => {},
                selectEvent: () => {},
                seekTo: () => {},
                onRender: () => {},
                onLiveRender: () => {},
            });

            // Diagnostics stats registry exposes live pipeline stats without pulling lazy chunks.
            derivePipelineAt(store.events);
            expect(readRegisteredIndexStats("pipeline").builds).toBeGreaterThanOrEqual(1);

            tabs.render("diagnostics", store.events);
            const diagEl = elements.get("view-diagnostics")!;
            expect(diagEl.querySelector('[data-testid="diag-index-stat-pipeline"]')?.textContent).toContain("pipeline:");

            // Contrast check must NOT run on render; only when the button is clicked.
            expect(validateContrast).toHaveBeenCalledTimes(0);
            const btn = diagEl.querySelector('[data-testid="theme-contrast-check-btn"]');
            expect(btn).not.toBeNull();
            btn!.click();
            expect(onContrastClick).toHaveBeenCalledTimes(1);
            expect(validateContrast).toHaveBeenCalledTimes(1);
            expect(diagEl.querySelector('[data-testid="theme-contrast-result"]')?.textContent).toContain("10");
        } finally {
            (globalThis as unknown as { document: unknown }).document = origDoc;
        }
    });

    it("wires relatedEvents into renderInspector [data-testid='inspector-primary-related']", () => {
        const origDoc = globalThis.document;
        (globalThis as unknown as { document: unknown }).document = {
            createElement: (tag: string) => makeFakeEl(tag),
        };
        try {
            const e1 = makeEvent(1, "request.started", { tool_call_id: "tc-1" }, { request_id: "r-1" });
            const e2 = makeEvent(2, "tool.completed", { tool_call_id: "tc-1" }, { request_id: "r-1" });
            const onSelect = vi.fn();
            const nodes = renderInspector(e1, [e1, e2], {
                relativeTime: () => "0ms",
                onSelect,
                onClose: () => {},
            }) as unknown as FakeEl[];
            const primary = nodes.find((n) => n.getAttribute("data-testid") === "inspector-primary-related");
            expect(primary).toBeDefined();
            const chip = primary!.querySelector('[data-testid="inspector-primary-related-chip"]');
            expect(chip).not.toBeNull();
            chip!.click();
            expect(onSelect).toHaveBeenCalledWith(e2);

            // Contract 8.4: request_id matching MUST be scoped to the same producer stream (both ordered & unordered).
            const pA1 = makeEvent(10, "request.started", {}, { request_id: "shared-req", producer: { name: "sonder-inference", version: "1", node_id: "n1", instance_id: "inst-a" } });
            const pA2 = makeEvent(11, "request.completed", {}, { request_id: "shared-req", producer: { name: "sonder-inference", version: "1", node_id: "n1", instance_id: "inst-a" } });
            const pB1 = makeEvent(12, "request.started", {}, { request_id: "shared-req", producer: { name: "sonder-runtime", version: "1", node_id: "n2", instance_id: "inst-b" } });
            const store = new SessionStore();
            store.append([pA1, pA2, pB1]);
            const indexedMatch = relatedEvents(pA1, store.events, 5);
            const scanMatch = relatedEvents(pA1, [pA1, pA2, pB1], 5);
            expect(indexedMatch?.by).toBe("request_id");
            expect(indexedMatch?.events.map((e) => e.event_id)).toEqual([pA2.event_id]);
            expect(scanMatch?.events.map((e) => e.event_id)).toEqual([pA2.event_id]);
            expect(relatedEvents(pB1, store.events, 5)).toBeNull();
            expect(relatedEvents(pA1, store.events, 0)).toBeNull();
            expect(relatedEvents(pA1, [pA1, pA2, pB1], 0)).toBeNull();
        } finally {
            (globalThis as unknown as { document: unknown }).document = origDoc;
        }
    });

    it("wires unitGroupDelta into CompareController.lastUnitDelta and resets on mode change / session reset", () => {
        const store = new SessionStore();
        store.reset("live", "synth");
        store.append([
            makeEvent(1, "request.started", { model: "qwen-a" }, { request_id: "r-1" }),
            makeEvent(2, "request.completed", { model: "qwen-a", completion_tokens: 4, total_ms: 20 }, { request_id: "r-1" }),
        ]);
        const other = [
            makeEvent(1, "request.started", { model: "qwen-a" }, { request_id: "r-1" }),
            makeEvent(2, "request.completed", { model: "qwen-a", completion_tokens: 4, total_ms: 20 }, { request_id: "r-1" }),
        ];
        markOrdered(other);
        const ctrl = new CompareController({ now: () => 1000, liveThrottleMs: 0, mode: "request" });
        ctrl.setRecording("a", other, "ref");
        ctrl.setCurrent(store.events, "current");
        expect(ctrl.lastUnitDelta).toBeNull();
        expect(ctrl.comparison()).not.toBeNull();

        store.append([
            makeEvent(3, "request.started", { model: "qwen-a" }, { request_id: "r-2" }),
            makeEvent(4, "request.completed", { model: "qwen-a", completion_tokens: 6, total_ms: 30 }, { request_id: "r-2" }),
        ]);
        ctrl.setCurrent(store.events, "current");
        expect(ctrl.comparison()).not.toBeNull();
        expect(ctrl.lastUnitDelta).not.toBeNull();
        expect(ctrl.lastUnitDelta!.changedCount).toBeGreaterThanOrEqual(1);

        ctrl.setMode("run");
        expect(ctrl.lastUnitDelta).toBeNull();

        store.reset("live", "next");
        ctrl.setCurrent(store.events, "empty");
        expect(ctrl.lastUnitDelta).toBeNull();
    });
});
