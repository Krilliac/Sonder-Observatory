import { afterEach, describe, expect, it, vi } from "vitest";
import { buildExportReportAt, renderExport } from "../src/export";
import { reportIndexStats } from "../src/export/report";
import { assessExportSensitivity } from "../src/export/sensitivity";
import { LiveIngestClient } from "../src/ingest/live/client";
import {
    ACCELERATION_STATUS_SCHEMA,
    TREE2_LAZY_PREGATE_SCHEMA,
    parseAccelerationStatus,
    parseAccelerationStatusEnvelope,
    parseHealth,
    parseLazyTree2Diagnostics,
    parseNode,
    parseW2RepackDiagnostics,
    readTree2LazySchema,
} from "../src/ingest/live/health";
import type { ProducerConnection } from "../src/ingest/live/manager";
import { renderInspector } from "../src/inspector/inspector";
import { metricsAt } from "../src/query/metricsIndex";
import type { ObservatoryEvent } from "../src/protocol/events";
import { eventCplmTelemetry, eventNovelLexAlpha } from "../src/query/sharedPrefix";
import { ProducersPanel, producerBackendDiagnostics, producerCardModel } from "../src/renderer/producersPanel";
import { ViewTabsController } from "../src/renderer/viewTabs";
import { ReplayCursor } from "../src/replay/controller";
import { markOrdered } from "../src/replay/lookup";
import { SessionStore } from "../src/replay/session";

const VALID_SHA = "a".repeat(64);
const VALID_SHA_PREFIX = "0123456789ab";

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
            const matches = (candidate: FakeEl): boolean => {
                const testIdMatch = /^\[data-testid="([^"]+)"\]$/.exec(sel);
                if (testIdMatch) return candidate.getAttribute("data-testid") === testIdMatch[1];
                if (sel.startsWith("#")) return candidate.id === sel.slice(1);
                if (sel.startsWith(".")) return candidate.classList.contains(sel.slice(1));
                return candidate.tag.toLowerCase() === sel.toLowerCase();
            };
            const out: FakeEl[] = [];
            const walk = (node: FakeEl): void => {
                for (const c of node.children) {
                    if (matches(c)) out.push(c);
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
    const byId = new Map<string, FakeEl>();
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    const fakeDoc = {
        activeElement: null as FakeEl | null,
        createElement: (tag: string) => makeFakeEl(tag),
        createTextNode: (text: string) => {
            const node = makeFakeEl("#text");
            node.textContent = text;
            return node;
        },
        getElementById: (id: string) => byId.get(id) ?? null,
    };
    (globalThis as unknown as { document: unknown }).document = fakeDoc;
    (globalThis as unknown as { window: unknown }).window = globalThis;
    try {
        return fn(byId);
    } finally {
        (globalThis as unknown as { document: unknown }).document = prevDoc;
        (globalThis as unknown as { window: unknown }).window = prevWin;
    }
}

function makeAccelerationPayload(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
    return {
        schema: ACCELERATION_STATUS_SCHEMA,
        headline: "P4 armed · PQ2/Q4 >= 2048 · prepack reused",
        authorized_scope_ok: true,
        prewarm: {
            status: "ok",
            authorized: true,
            enabled: true,
            armed: true,
            reason: "wilson_lcb_ready",
            lower_bound: 0.86,
            fdr_upper_bound: 0.14,
            support: 64,
            successes: 60,
            fresh_support: 32,
            lease_state: "pinned",
            scope_sha256_prefix: VALID_SHA_PREFIX,
        },
        scheduler: {
            routing_target: "CPU_CCD1_BACKGROUND",
            foreground_tree2_target: "CPU_CCD0_VCACHE",
            training_active_guard: "active_zero_vram",
            breaker_open: false,
            w2_crossover_2048_pq2: { cpu_us: 120, crossover_blocks: 2048, meets_2048_floor: true },
            w2_crossover_2048_q4: { cpu_us: 95, crossover_blocks: 3072, meets_2048_floor: true },
        },
        prepacker: {
            status: "reused",
            dirty_blocks: 1,
            block_count: 8,
            clean_reuse_ratio: 0.875,
            cold_reads: 2,
            hot_reads: 14,
            link_domain_closed: true,
        },
        sonder_inference: {
            available: true,
            w2_repack: {
                calls: 12,
                pq2_groups: 1024,
                q4_groups: 1024,
                groups: 2048,
                ccd1_pinned: true,
                last_elapsed_us: 410,
            },
            cplm: {
                tree2_budget_active: true,
                tree2_budget_schema: "cplm_tree2_budget_controller_v1",
                tree2_draft_active: true,
                richgate_schema: "contextual_richgate_12f_decl_v1",
                tree2_lazy_active: true,
                tree2_lazy_schema: TREE2_LAZY_PREGATE_SCHEMA,
                tree2_lazy_sha256: VALID_SHA,
                lazy_tree2: {
                    calls: 20,
                    ordinary_b1: 8,
                    root_b2: 5,
                    preview_evals: 3,
                    greedy_fixed_b3_plus: 2,
                    fallback_uncalibrated: 2,
                },
            },
            speculative_distribution: {
                verifier_mode: "tree2",
                sample_count: 48,
                mean_expected_acceptance: 0.72,
                observed_accept_rate: 0.7,
                mean_tv_distance: 0.04,
                finite: true,
            },
        },
        npu_diagnostics: "NPU idle: no active graph",
        pool_capabilities: [
            "cached model capabilities (healthy snapshots only):",
            "qwen-coder: origins=1 resident=1 max_context=32768 tools=yes active=0 (cached)",
            "(+2 more cached model(s))",
        ],
        ...overrides,
    };
}

function makeMaskedPayload(): Record<string, unknown> {
    return makeAccelerationPayload({
        headline: "scope masked",
        authorized_scope_ok: false,
        prewarm: {
            status: "unauthorized_scope",
            authorized: false,
            enabled: false,
            armed: false,
            reason: "scope_not_authorized",
            lower_bound: null,
            fdr_upper_bound: null,
            support: 0,
            successes: 0,
            fresh_support: 0,
            lease_state: "masked",
            scope_sha256_prefix: null,
        },
        prepacker: {
            status: "disabled",
            dirty_blocks: 0,
            block_count: 0,
            clean_reuse_ratio: 0,
            cold_reads: 0,
            hot_reads: 0,
            link_domain_closed: true,
        },
    });
}

function makeEvent(seq: number, eventType: string, attributes: Record<string, unknown> = {}): ObservatoryEvent {
    return {
        schema: "sonder.observatory.event/1",
        event_id: `ev-${seq}`,
        sequence: seq,
        event_type: eventType,
        mono_ns: 1_000_000_000 + seq * 1_000_000,
        wall_time: "2026-12-27T08:00:00.000Z",
        session_id: "sess-15p",
        producer: {
            name: "sonder-runtime",
            version: "0.9.0",
            node_id: "node-1",
            instance_id: "rt-1",
            role: "runtime",
            synthetic: true,
        },
        request_id: "req-1",
        run_id: "run-1",
        model_instance_id: null,
        attributes,
    };
}

function makeConnection(health: ReturnType<typeof parseHealth>, node?: ReturnType<typeof parseNode>): ProducerConnection {
    return {
        id: "conn-1",
        url: "http://127.0.0.1:9000",
        label: "Runtime",
        hasToken: false,
        streamUrl: "http://127.0.0.1:9000/events",
        discovery: null,
        identity: {
            name: "sonder-runtime",
            version: "0.9.0",
            node_id: "node-1",
            instance_id: "rt-1",
            role: "runtime",
            synthetic: true,
        },
        health,
        node: node ?? null,
        status: {
            state: "open",
            transport: "sse",
            loopback: true,
            warning: null,
            attempts: 1,
            retryInMs: null,
            batches: 1,
            received: 1,
            appended: 1,
            dropped: 0,
            rejected: 0,
            buffered: 0,
            bufferCapacity: 100,
            reconnects: 0,
            lastEventId: null,
            lastError: null,
            resumeRequested: false,
            url: "http://127.0.0.1:9000/events",
        },
    };
}

afterEach(() => {
    vi.restoreAllMocks();
});

describe("Wave-15P Group A: Reflect.ownKeys hardening", () => {
    it("rejects Symbol own keys and non-enumerable own keys on parseW2RepackDiagnostics", () => {
        const base = { calls: 4, pq2_groups: 2, q4_groups: 2, groups: 4, ccd1_pinned: true, last_elapsed_us: 10 };
        expect(parseW2RepackDiagnostics(base)).toBeDefined();

        const withSym = { ...base, [Symbol("hidden")]: "x" };
        expect(parseW2RepackDiagnostics(withSym)).toBeUndefined();

        const withNonEnum = { ...base };
        Object.defineProperty(withNonEnum, "extra", { value: 1, enumerable: false });
        expect(parseW2RepackDiagnostics(withNonEnum)).toBeUndefined();

        const shadowed = { pq2_groups: 2, q4_groups: 2, groups: 4, ccd1_pinned: true, last_elapsed_us: 10 };
        Object.defineProperty(shadowed, "calls", { value: 4, enumerable: false });
        expect(parseW2RepackDiagnostics(shadowed)).toBeUndefined();
    });

    it("rejects Symbol own keys on parseLazyTree2Diagnostics and parseAccelerationStatus", () => {
        const lazySym = {
            calls: 5,
            ordinary_b1: 2,
            root_b2: 1,
            preview_evals: 1,
            fallback_uncalibrated: 1,
            [Symbol("sneaky")]: true,
        };
        expect(parseLazyTree2Diagnostics(lazySym)).toBeNull();

        const accelSym = makeAccelerationPayload();
        (accelSym as Record<symbol, unknown>)[Symbol("sneaky")] = "bad";
        expect(parseAccelerationStatus(accelSym)).toBeNull();
        expect(parseAccelerationStatusEnvelope({ acceleration_status: accelSym })).toBeNull();

        const wrappedSym = { acceleration_status: makeAccelerationPayload(), [Symbol("outer")]: 1 };
        expect(parseAccelerationStatusEnvelope(wrappedSym)).toBeNull();

        const nestedSym = makeAccelerationPayload();
        ((nestedSym.scheduler as Record<string, unknown>) as Record<symbol, unknown>)[Symbol("sched")] = 1;
        expect(parseAccelerationStatus(nestedSym)).toBeNull();
    });
});

describe("Wave-15P Group A: sonder.runtime.acceleration_status/1", () => {
    it("accepts valid armed, disarmed, and masked payloads in flat and wrapped forms", () => {
        const armed = parseAccelerationStatus(makeAccelerationPayload());
        expect(armed).not.toBeNull();
        expect(armed?.authorizedScopeOk).toBe(true);
        expect(armed?.prewarm.armed).toBe(true);
        expect(armed?.scheduler.w2Crossover2048Pq2.meets2048Floor).toBe(true);

        const wrapped = parseAccelerationStatusEnvelope({ acceleration_status: makeAccelerationPayload() });
        expect(wrapped).toEqual(armed);

        const disarmed = makeAccelerationPayload();
        (disarmed.prewarm as Record<string, unknown>).armed = false;
        (disarmed.prewarm as Record<string, unknown>).lower_bound = null;
        (disarmed.prewarm as Record<string, unknown>).fdr_upper_bound = null;
        expect(parseAccelerationStatus(disarmed)?.prewarm.armed).toBe(false);

        const masked = parseAccelerationStatus(makeMaskedPayload());
        expect(masked).not.toBeNull();
        expect(masked?.authorizedScopeOk).toBe(false);
        expect(masked?.prewarm.leaseState).toBe("masked");
        expect(masked?.prepacker.status).toBe("disabled");
    });

    it("rejects scope mismatch, unmasked prepacker, Wilson/crossover/prepacker mismatches, and raw URLs/paths", () => {
        // authorized_scope_ok !== prewarm.authorized
        const mismatchAuth = makeMaskedPayload();
        mismatchAuth.authorized_scope_ok = true;
        expect(parseAccelerationStatus(mismatchAuth)).toBeNull();

        // unmasked prepacker on unauthorized_scope
        const unmaskedPrepacker = makeMaskedPayload();
        (unmaskedPrepacker.prepacker as Record<string, unknown>).status = "reused";
        (unmaskedPrepacker.prepacker as Record<string, unknown>).block_count = 1;
        expect(parseAccelerationStatus(unmaskedPrepacker)).toBeNull();

        // armed prewarm on unauthorized_scope
        const armedMasked = makeMaskedPayload();
        (armedMasked.prewarm as Record<string, unknown>).armed = true;
        expect(parseAccelerationStatus(armedMasked)).toBeNull();

        // Wilson LCB + FDR upper bound mismatch
        const badWilson = makeAccelerationPayload();
        (badWilson.prewarm as Record<string, unknown>).lower_bound = 0.8;
        (badWilson.prewarm as Record<string, unknown>).fdr_upper_bound = 0.35;
        expect(parseAccelerationStatus(badWilson)).toBeNull();

        // support invariants
        const badSupport = makeAccelerationPayload();
        (badSupport.prewarm as Record<string, unknown>).successes = 999;
        expect(parseAccelerationStatus(badSupport)).toBeNull();

        // 2,048-group crossover invariant
        const badCrossover = makeAccelerationPayload();
        ((badCrossover.scheduler as Record<string, unknown>).w2_crossover_2048_pq2 as Record<string, unknown>) = {
            cpu_us: 100,
            crossover_blocks: 1024,
            meets_2048_floor: true,
        };
        expect(parseAccelerationStatus(badCrossover)).toBeNull();

        // prepacker block bounds
        const badBlocks = makeAccelerationPayload();
        (badBlocks.prepacker as Record<string, unknown>).block_count = 17;
        expect(parseAccelerationStatus(badBlocks)).toBeNull();
        const badDirty = makeAccelerationPayload();
        (badDirty.prepacker as Record<string, unknown>).dirty_blocks = 12;
        expect(parseAccelerationStatus(badDirty)).toBeNull();

        // raw URLs and filesystem paths rejected (including ftp/ssh/ws/wss)
        expect(parseAccelerationStatus(makeAccelerationPayload({ headline: "see https://example.com/tok" }))).toBeNull();
        expect(parseAccelerationStatus(makeAccelerationPayload({ headline: "open file:///etc/passwd" }))).toBeNull();
        expect(parseAccelerationStatus(makeAccelerationPayload({ headline: "sync ftp://example.com/dump" }))).toBeNull();
        expect(parseAccelerationStatus(makeAccelerationPayload({ headline: "conn ssh://host/repo" }))).toBeNull();
        expect(parseAccelerationStatus(makeAccelerationPayload({ headline: "stream ws://127.0.0.1:9000" }))).toBeNull();
        expect(parseAccelerationStatus(makeAccelerationPayload({ headline: "stream wss://example.com/live" }))).toBeNull();
        expect(parseAccelerationStatus(makeAccelerationPayload({ npu_diagnostics: "Z:\\synthetic\\dir\\file.bin" }))).toBeNull();
        expect(parseAccelerationStatus(makeAccelerationPayload({ npu_diagnostics: "D:/models/model.gguf" }))).toBeNull();
        expect(parseAccelerationStatus(makeAccelerationPayload({ npu_diagnostics: "path /var/synthetic/secret.txt" }))).toBeNull();

        // Runtime R1 parity: 400-char headline cap, 240-char npu_diagnostics cap, <=16 pool_capabilities <=200 chars
        const longHeadline = "P4 armed · " + "ok ".repeat(120).trim();
        expect(longHeadline.length).toBeGreaterThan(300);
        expect(longHeadline.length).toBeLessThanOrEqual(400);
        expect(parseAccelerationStatus(makeAccelerationPayload({ headline: longHeadline }))).not.toBeNull();
        expect(parseAccelerationStatus(makeAccelerationPayload({ headline: "a".repeat(401) }))).toBeNull();
        expect(parseAccelerationStatus(makeAccelerationPayload({ npu_diagnostics: "n".repeat(240) }))).not.toBeNull();
        expect(parseAccelerationStatus(makeAccelerationPayload({ npu_diagnostics: "n".repeat(241) }))).toBeNull();
        expect(parseAccelerationStatus(makeAccelerationPayload({ pool_capabilities: Array(17).fill("ok line") }))).toBeNull();
        expect(parseAccelerationStatus(makeAccelerationPayload({ pool_capabilities: ["x".repeat(201)] }))).toBeNull();
        expect(parseAccelerationStatus(makeAccelerationPayload({ pool_capabilities: [""] }))).toBeNull();
        expect(parseAccelerationStatus(makeAccelerationPayload({ pool_capabilities: ["see wss://leak.example/stream"] }))).toBeNull();
    });

    it("enforces fail-closed LiveIngestClient rejection and capture-off sensitivity with secret fallthrough", async () => {
        const rejected: string[] = [];
        const appended: ObservatoryEvent[] = [];
        const client = new LiveIngestClient({
            url: "http://127.0.0.1:9999/events",
            sink: {
                append: (evs) => {
                    appended.push(...evs);
                },
                addRejected: (lines) => {
                    rejected.push(...lines.map((l) => l.reason));
                },
            },
        });
        const decodeLine = (client as unknown as { decodeLine(raw: string): Generator<unknown> }).decodeLine.bind(client);

        const goodEv = makeEvent(1, "runtime.acceleration.status", { acceleration_status: makeAccelerationPayload() });
        Array.from(decodeLine(JSON.stringify(goodEv)));
        await client.flush();
        expect(rejected).toHaveLength(0);

        const badPayload = makeAccelerationPayload({ headline: "https://leak.example" });
        const badEv = makeEvent(2, "runtime.acceleration.status", { acceleration_status: badPayload });
        Array.from(decodeLine(JSON.stringify(badEv)));
        await client.flush();
        expect(rejected).toHaveLength(1);
        expect(rejected[0]).toContain("runtime.acceleration.status");

        const badAttrEv = makeEvent(3, "diagnostic.heartbeat", { acceleration_status: { schema: "wrong" } });
        Array.from(decodeLine(JSON.stringify(badAttrEv)));
        await client.flush();
        expect(rejected).toHaveLength(2);
        expect(rejected[1]).toContain("acceleration_status");

        // Sensitivity under text_capture="off": valid -> 0 unrecognizedTextEvents
        const sessionStart = makeEvent(1, "session.started", { text_capture: "off" });
        const validWrapped = makeEvent(2, "runtime.acceleration.status", { acceleration_status: makeAccelerationPayload() });
        const validFlat = makeEvent(3, "runtime.acceleration.status", makeAccelerationPayload());
        const cleanResult = assessExportSensitivity([sessionStart, validWrapped, validFlat]);
        expect(cleanResult.unrecognizedTextEvents ?? 0).toBe(0);
        expect(cleanResult.secretEvents).toBe(0);
        expect(cleanResult.sensitive).toBe(false);

        // Malformed acceleration_status carrying a secret must fall through to secret scan
        const fakeSecret = ["sk", "proj", "0123456789abcdefghij1234"].join("-");
        const malformedSecret = makeEvent(4, "runtime.acceleration.status", {
            acceleration_status: makeAccelerationPayload({ headline: `Bearer ${fakeSecret}` }),
        });
        const dirtyResult = assessExportSensitivity([sessionStart, malformedSecret]);
        expect(dirtyResult.unrecognizedText).toBe(true);
        expect(dirtyResult.unrecognizedTextEvents).toBe(1);
        expect(dirtyResult.secrets).toBe(true);
        expect(dirtyResult.secretEvents).toBe(1);
    });

    it("renders [data-testid=\"producer-acceleration-status\"] in ProducersPanel", () => {
        const health = parseHealth({
            backends: [],
            models: [],
            acceleration_status: makeAccelerationPayload(),
        });
        expect(health?.accelerationStatus).toBeDefined();
        const conn = makeConnection(health);
        const rows = producerBackendDiagnostics(conn);
        expect(rows?.some(([k]) => k === "acceleration")).toBe(true);

        withFakeDom(() => {
            const panel = new ProducersPanel({
                onDisconnect: () => {},
                onReconnect: () => {},
                onEdit: () => {},
                onRemove: () => {},
            });
            panel.update([producerCardModel(conn)]);
            const root = panel.element as unknown as FakeEl;
            const accelEl = root.querySelector('[data-testid="producer-acceleration-status"]');
            expect(accelEl).not.toBeNull();
            expect(accelEl?.textContent).toContain("scope ok");
            expect(accelEl?.textContent).toContain("P4 armed 86.0%");
            expect(accelEl?.textContent).toContain("CPU_CCD1_BACKGROUND");
            expect(accelEl?.textContent).toContain("PQ2>=2048/Q4>=2048");
            expect(accelEl?.textContent).toContain("prepack reused 88% clean (1/8 dirty)");
        });
    });
});

describe("Wave-15P Group A: SI cplm.tree2_lazy_* & lazy_tree2 counters", () => {
    it("validates lazy_tree2 conservation sum and optional greedy_fixed_b3_plus", () => {
        expect(readTree2LazySchema(TREE2_LAZY_PREGATE_SCHEMA)).toBe(TREE2_LAZY_PREGATE_SCHEMA);
        expect(readTree2LazySchema(` ${TREE2_LAZY_PREGATE_SCHEMA} `)).toBeNull();

        const withGreedy = parseLazyTree2Diagnostics({
            calls: 15,
            ordinary_b1: 5,
            root_b2: 4,
            preview_evals: 3,
            greedy_fixed_b3_plus: 2,
            fallback_uncalibrated: 1,
        });
        expect(withGreedy).toEqual({
            calls: 15,
            ordinaryB1: 5,
            rootB2: 4,
            previewEvals: 3,
            greedyFixedB3Plus: 2,
            fallbackUncalibrated: 1,
        });

        const withoutGreedy = parseLazyTree2Diagnostics({
            calls: 10,
            ordinary_b1: 4,
            root_b2: 3,
            preview_evals: 2,
            fallback_uncalibrated: 1,
        });
        expect(withoutGreedy?.greedyFixedB3Plus).toBe(0);

        // Sum mismatch rejected
        expect(
            parseLazyTree2Diagnostics({
                calls: 11,
                ordinary_b1: 4,
                root_b2: 3,
                preview_evals: 2,
                fallback_uncalibrated: 1,
            }),
        ).toBeNull();

        // Safe integer overflow rejected
        expect(
            parseLazyTree2Diagnostics({
                calls: Number.MAX_SAFE_INTEGER,
                ordinary_b1: Number.MAX_SAFE_INTEGER,
                root_b2: 1,
                preview_evals: 0,
                fallback_uncalibrated: 0,
            }),
        ).toBeNull();
    });

    it("parses matching/mismatching diagnostics.lazy_tree2 and cplm.lazy_tree2 and renders [data-testid=\"producer-tree2-lazy\"]", () => {
        const lazyCounters = {
            calls: 10,
            ordinary_b1: 4,
            root_b2: 3,
            preview_evals: 1,
            greedy_fixed_b3_plus: 1,
            fallback_uncalibrated: 1,
        };
        const matchingHealth = parseHealth({
            backends: [
                {
                    name: "cpu",
                    available: true,
                    capabilities: [],
                    runtime: {
                        diagnostics: {
                            cplm: {
                                tree2_lazy_active: true,
                                tree2_lazy_schema: TREE2_LAZY_PREGATE_SCHEMA,
                                tree2_lazy_sha256: VALID_SHA,
                                lazy_tree2: lazyCounters,
                            },
                            lazy_tree2: lazyCounters,
                        },
                    },
                },
            ],
            models: [],
        });
        expect(matchingHealth?.backends[0]?.runtime?.diagnostics?.cplm?.tree2LazyActive).toBe(true);
        expect(matchingHealth?.backends[0]?.runtime?.diagnostics?.cplm?.tree2LazySha256).toBe(VALID_SHA);
        expect(matchingHealth?.backends[0]?.runtime?.diagnostics?.lazyTree2?.greedyFixedB3Plus).toBe(1);

        const mismatchingHealth = parseHealth({
            backends: [
                {
                    name: "cpu",
                    available: true,
                    capabilities: [],
                    runtime: {
                        diagnostics: {
                            cplm: {
                                tree2_lazy_active: true,
                                tree2_lazy_schema: TREE2_LAZY_PREGATE_SCHEMA,
                                tree2_lazy_sha256: ` ${VALID_SHA}`,
                                lazy_tree2: lazyCounters,
                            },
                            lazy_tree2: { ...lazyCounters, calls: 11, fallback_uncalibrated: 2 },
                        },
                    },
                },
            ],
            models: [],
        });
        expect(mismatchingHealth?.backends[0]?.runtime?.diagnostics?.cplm?.tree2LazySha256).toBeUndefined();
        expect(mismatchingHealth?.backends[0]?.runtime?.diagnostics?.lazyTree2).toBeUndefined();

        withFakeDom(() => {
            const panel = new ProducersPanel({
                onDisconnect: () => {},
                onReconnect: () => {},
                onEdit: () => {},
                onRemove: () => {},
            });
            panel.update([producerCardModel(makeConnection(matchingHealth))]);
            const root = panel.element as unknown as FakeEl;
            const lazyEl = root.querySelector('[data-testid="producer-tree2-lazy"]');
            expect(lazyEl).not.toBeNull();
            expect(lazyEl?.textContent).toContain("active");
            expect(lazyEl?.textContent).toContain(TREE2_LAZY_PREGATE_SCHEMA);
            expect(lazyEl?.textContent).toContain("10 calls");
            expect(lazyEl?.textContent).toContain("g3+ 1");
        });

        // Capture-off sensitivity passes for valid cplm.tree2_lazy_* & lazy_tree2
        const sessionStart = makeEvent(1, "session.started", { text_capture: "off" });
        const validDiag = makeEvent(2, "diagnostic.heartbeat", {
            cplm: {
                tree2_lazy_active: true,
                tree2_lazy_schema: TREE2_LAZY_PREGATE_SCHEMA,
                tree2_lazy_sha256: VALID_SHA,
                lazy_tree2: lazyCounters,
            },
        });
        expect(assessExportSensitivity([sessionStart, validDiag]).unrecognizedTextEvents ?? 0).toBe(0);

        // tree2_lazy_active outside cplm must be rejected under capture-off
        const wrongParent = makeEvent(3, "diagnostic.heartbeat", { tree2_lazy_active: true });
        expect(assessExportSensitivity([sessionStart, wrongParent]).unrecognizedTextEvents).toBe(1);
    });
});

describe("Wave-15P Group C: all 4 Wave-12 Observatory AST orphans wired", () => {
    it("wires buildReportAt via buildExportReportAt / renderExport(cursorCount) with detached metrics", () => {
        const events: ObservatoryEvent[] = [
            makeEvent(1, "request.started", { model: "qwen", prompt_tokens: 10 }),
            makeEvent(2, "inference.token.generated", { index: 0, tokens: 1, probability: 0.8 }),
            makeEvent(3, "request.completed", { model: "qwen", completion_tokens: 1, total_ms: 20, ttft_ms: 5 }),
            makeEvent(4, "request.started", { model: "qwen", prompt_tokens: 20 }),
        ];
        markOrdered(events);
        const beforeBuilds = reportIndexStats().builds;
        const report = buildExportReportAt({ events, generatedAt: new Date("2026-12-27T08:00:00.000Z") }, 3);
        expect(report.source.exportedEvents).toBe(3);
        expect(report.events).toHaveLength(3);
        expect(reportIndexStats().builds).toBeGreaterThanOrEqual(beforeBuilds + 1);

        // Detach check: mutating exported report.metrics must not mutate metricsAt publication.
        const published = metricsAt(events, 3);
        const originalCount = published.eventCount;
        (report.metrics as { eventCount: number }).eventCount = 9999;
        expect(metricsAt(events, 3).eventCount).toBe(originalCount);

        const rendered = renderExport("json", { events, generatedAt: new Date("2026-12-27T08:00:00.000Z") }, 2);
        const parsed = JSON.parse(rendered.content) as { source: { exportedEvents: number } };
        expect(parsed.source.exportedEvents).toBe(2);
    });

    it("wires teardownStatus category + generation onto ProducersPanel [data-testid=\"live-teardown-status\"]", () => {
        withFakeDom(() => {
            const panel = new ProducersPanel({
                onDisconnect: () => {},
                onReconnect: () => {},
                onEdit: () => {},
                onRemove: () => {},
            });
            panel.setTeardownCategory("teardown_failed", 7);
            const root = panel.element as unknown as FakeEl;
            const notice = root.querySelector('[data-testid="live-teardown-status"]');
            expect(notice).not.toBeNull();
            expect(notice?.hidden).toBe(false);
            expect(notice?.dataset.category).toBe("teardown_failed");
            expect(notice?.dataset.generation).toBe("7");

            panel.setTeardownCategory("none", 8);
            expect(notice?.hidden).toBe(true);
            expect(notice?.dataset.category).toBe("none");
            expect(notice?.dataset.generation).toBe("8");
        });
    });

    it("wires developerRenderDiagnostics into ViewTabsController Diagnostics [data-testid=\"diagnostics-render-mode\"]", () => {
        withFakeDom((byId) => {
            for (const viewId of ["overview", "events", "3d", "xray3d", "diagnostics", "agents", "compare"]) {
                byId.set(`tab-${viewId}`, makeFakeEl("button", `tab-${viewId}`));
                const viewEl = makeFakeEl("div", `view-${viewId}`);
                viewEl.hidden = viewId !== "diagnostics";
                byId.set(`view-${viewId}`, viewEl);
            }
            byId.set("extra-panels", makeFakeEl("div", "extra-panels"));
            const diagView = byId.get("view-diagnostics")!;
            const store = new SessionStore();
            store.append([makeEvent(1, "request.started", { model: "qwen", prompt_tokens: 8 })]);
            const cursor = new ReplayCursor(store.events);
            let mode = "canvas";
            let gen = 3;
            const tabs = new ViewTabsController([], {
                getStore: () => store,
                getCursor: () => cursor,
                getSelectedId: () => null,
                isFollow: () => true,
                describeSource: () => "test",
                getRenderDiagnostics: () => ({ generation: gen, timelineMode: mode }),
                healthByInstance: () => ({ map: new Map(), levels: new Map(), stamp: "" }),
                setHighlighted: () => {},
                selectEventById: () => {},
                selectEvent: () => {},
                seekTo: () => {},
                onRender: () => {},
                onLiveRender: () => {},
            });
            tabs.render("diagnostics", store.events);
            let el = diagView.querySelector('[data-testid="diagnostics-render-mode"]');
            expect(el).not.toBeNull();
            expect(el?.dataset.timelineMode).toBe("canvas");
            expect(el?.dataset.generation).toBe("3");
            expect(el?.children[0]?.textContent).toContain("canvas");

            mode = "svg";
            gen = 4;
            tabs.render("diagnostics", store.events);
            el = diagView.querySelector('[data-testid="diagnostics-render-mode"]');
            expect(el?.dataset.timelineMode).toBe("svg");
            expect(el?.dataset.generation).toBe("4");
        });
    });

    it("wires eventNovelLexAlpha inside eventCplmTelemetry and renderInspector [data-testid=\"inspector-cplm-alpha\"]", () => {
        const tokenEv = makeEvent(1, "inference.token.generated", {
            index: 0,
            tokens: 1,
            probability: 0.75,
            cplm_copy_gate: 0.4,
            cplm_novel_lex_alpha: 0.35,
            cplm_support_tilt: 0.25,
        });
        expect(eventNovelLexAlpha(tokenEv)).toBe(0.35);
        expect(eventCplmTelemetry(tokenEv)?.novelLexAlpha).toBe(0.35);

        withFakeDom(() => {
            const nodes = renderInspector(tokenEv, [tokenEv], {
                relativeTime: () => "0ms",
                onSelect: () => {},
                onClose: () => {},
            }) as unknown as FakeEl[];
            const container = makeFakeEl("div");
            container.append(...nodes);
            const alphaEl = container.querySelector('[data-testid="inspector-cplm-alpha"]');
            expect(alphaEl).not.toBeNull();
            expect(alphaEl?.textContent).toBe("0.350");
            const rowEl = container.querySelector('[data-testid="token-novel-lex-alpha-row"]');
            const rowText = [rowEl?.textContent ?? "", ...(rowEl?.children.map((c) => c.textContent ?? "") ?? [])].join(" ");
            expect(rowText).toContain("0.350");
        });
    });
});
