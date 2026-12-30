/**
 * Wave-16A tests:
 *   1. SI `/v1/sonder/health` `concurrent_spec_cost_gate` 7-key parsing
 *      (`-0 -> +0`, prototype-pollution immunity, `NaN`/`Infinity`/negative/
 *      float-for-int/uint32-overflow/int-for-bool/partial rejection),
 *      `cloneBackend` deep-clone isolation, `LiveController` stamp reactivity
 *      on every one of the 7 fields, `ProducersPanel` 1:1 `"spec cost gate"`
 *      row rendering, and `ObservatoryApp.producerDiagnosticsSummary()`
 *      projections (`concurrentSpecRegressed`, `concurrentSpecTrips`).
 *   2. `copyModelSummary` / `mergeModelsCatalog` null-safety guards for
 *      `footprint: null`, `footprint: undefined`, `footprint: { ram: 1024, vram: null }`,
 *      and `toolCallingPosture: undefined` / runtime `null`.
 *   3. `diagnostics-builtin-selfcheck-btn` exercising `ollamaPoolFixture`,
 *      `deepSyntheticFixture`, and `tokenRidgeFixture` via `derivePipeline`,
 *      plus comment-stripped TypeScript AST audit confirming `>= 2` occurrences
 *      for all 3 exports and `0` comment-only exports left in `src/`.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { DIAGNOSTIC_CASES } from "../src/diagnostics/fixtures";
import {
    mergeModelsCatalog,
    parseConcurrentSpecCostGateDiagnostics,
    parseHealth,
    type HealthConcurrentSpecCostGateDiagnostics,
    type HealthModelSummary,
} from "../src/ingest/live/health";
import { cloneBackend, cloneHealth, type ProducerConnection } from "../src/ingest/live/manager";
import { ObservatoryApp } from "../src/renderer/app";
import { LiveController } from "../src/renderer/liveController";
import { buildProducerDiagnosticsSummary, producerBackendDiagnostics } from "../src/renderer/producersPanel";
import type { ViewTabsController } from "../src/renderer/viewTabs";
import { SessionStore } from "../src/replay/session";

const VALID_GATE_RAW = {
    plain_ms_per_tok_ema: 12.345,
    spec_ms_per_tok_ema: 9.876,
    plain_samples: 42,
    spec_samples: 37,
    regression_trips: 2,
    cooldown_remaining: 5,
    regressed: true,
};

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

function makeAppStub(connections: readonly ProducerConnection[]): ObservatoryApp {
    const appStub = Object.create(ObservatoryApp.prototype) as ObservatoryApp;
    Object.assign(appStub, {
        store: new SessionStore(),
        live: {
            flushBeforeRead: () => {},
            connections,
        },
    });
    return appStub;
}

function makeLiveControllerStub(connections: readonly ProducerConnection[]): LiveController {
    const ctrl = Object.create(LiveController.prototype) as LiveController;
    Object.assign(ctrl, { activeConnections: connections });
    return ctrl;
}

interface FakeEl {
    tag: string;
    id: string;
    className: string;
    textContent: string;
    title: string;
    hidden: boolean;
    disabled: boolean;
    classList: {
        add(...names: string[]): void;
        remove(...names: string[]): void;
        toggle(name: string, force?: boolean): boolean;
        contains(name: string): boolean;
    };
    attrs: Record<string, string>;
    dataset: Record<string, string>;
    children: FakeEl[];
    parentNode: FakeEl | null;
    ownerDocument: unknown;
    listeners: Record<string, Array<() => void>>;
    setAttribute(k: string, v: string): void;
    getAttribute(k: string): string | null;
    removeAttribute(k: string): void;
    append(...nodes: Array<FakeEl | string | null | undefined>): void;
    insertBefore(node: FakeEl, ref: FakeEl | null): FakeEl;
    replaceChildren(...nodes: Array<FakeEl | string | null | undefined>): void;
    remove(): void;
    contains(node: unknown): boolean;
    addEventListener(type: string, fn: () => void): void;
    click(): void;
    focus(): void;
    querySelector(sel: string): FakeEl | null;
    querySelectorAll(sel: string): FakeEl[];
}

function makeFakeEl(tag: string, id = ""): FakeEl {
    const classes = new Set<string>();
    const syncClass = (): void => {
        el.className = [...classes].join(" ");
    };
    const el: FakeEl = {
        tag: tag.toUpperCase(),
        id,
        className: "",
        textContent: "",
        title: "",
        hidden: false,
        disabled: false,
        classList: {
            add: (...names) => {
                for (const n of names) if (n) classes.add(n);
                syncClass();
            },
            remove: (...names) => {
                for (const n of names) classes.delete(n);
                syncClass();
            },
            toggle: (name, force) => {
                const next = force ?? !classes.has(name);
                if (next) classes.add(name);
                else classes.delete(name);
                syncClass();
                return next;
            },
            contains: (name) => classes.has(name),
        },
        attrs: id ? { id } : {},
        dataset: {},
        children: [],
        parentNode: null,
        ownerDocument: null,
        listeners: {},
        setAttribute(k, v) {
            el.attrs[k] = v;
            if (k === "id") el.id = v;
            else if (k === "class") el.className = v;
            else if (k === "title") el.title = v;
            else if (k.startsWith("data-")) {
                const key = k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
                el.dataset[key] = v;
            }
        },
        getAttribute(k) {
            if (k === "id") return el.id || null;
            if (k === "title") return el.title || null;
            return Object.hasOwn(el.attrs, k) ? el.attrs[k]! : null;
        },
        removeAttribute(k) {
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

async function withFakeDom<T>(fn: (byId: Map<string, FakeEl>) => Promise<T>): Promise<T> {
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
        getElementById: (id: string) => byId.get(id) ?? null,
        querySelector: (sel: string) => body.querySelector(sel),
        querySelectorAll: (sel: string) => body.querySelectorAll(sel),
        addEventListener: () => {},
    };
    (globalThis as unknown as { document: unknown }).document = fakeDoc;
    (globalThis as unknown as { HTMLElement: unknown }).HTMLElement = class {};
    try {
        return await fn(byId);
    } finally {
        (globalThis as unknown as { document: unknown }).document = prevDoc;
        (globalThis as unknown as { HTMLElement: unknown }).HTMLElement = prevHtmlEl;
    }
}

function listTsFiles(dir: string): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            out.push(...listTsFiles(full));
        } else if (entry.isFile() && (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx"))) {
            out.push(full);
        }
    }
    return out;
}

describe("Wave-16A: concurrent_spec_cost_gate end-to-end parity", () => {
    it("parses valid 7-key gate objects and normalizes -0 to +0", () => {
        const parsed = parseConcurrentSpecCostGateDiagnostics({
            plain_ms_per_tok_ema: -0,
            spec_ms_per_tok_ema: -0,
            plain_samples: -0,
            spec_samples: -0,
            regression_trips: -0,
            cooldown_remaining: -0,
            regressed: false,
        });
        expect(parsed).toEqual({
            plainMsPerTokEma: 0,
            specMsPerTokEma: 0,
            plainSamples: 0,
            specSamples: 0,
            regressionTrips: 0,
            cooldownRemaining: 0,
            regressed: false,
        });
        expect(Object.is(parsed!.plainMsPerTokEma, 0)).toBe(true);
        expect(Object.is(parsed!.specMsPerTokEma, 0)).toBe(true);
        expect(Object.is(parsed!.plainSamples, 0)).toBe(true);
        expect(Object.is(parsed!.specSamples, 0)).toBe(true);
        expect(Object.is(parsed!.regressionTrips, 0)).toBe(true);
        expect(Object.is(parsed!.cooldownRemaining, 0)).toBe(true);

        const health = parseHealth({
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: ["speculative"],
                    runtime: { diagnostics: { concurrent_spec_cost_gate: VALID_GATE_RAW } },
                },
            ],
        });
        expect(health?.backends[0]?.runtime?.diagnostics?.concurrentSpecCostGate).toEqual({
            plainMsPerTokEma: 12.345,
            specMsPerTokEma: 9.876,
            plainSamples: 42,
            specSamples: 37,
            regressionTrips: 2,
            cooldownRemaining: 5,
            regressed: true,
        });
    });

    it("rejects partial, malformed, non-finite, negative, float-for-int, uint32-overflow, and int-for-bool values", () => {
        const badCases: unknown[] = [
            null,
            undefined,
            "not-an-object",
            [],
            {},
            { ...VALID_GATE_RAW, plain_ms_per_tok_ema: NaN },
            { ...VALID_GATE_RAW, plain_ms_per_tok_ema: Infinity },
            { ...VALID_GATE_RAW, spec_ms_per_tok_ema: -Infinity },
            { ...VALID_GATE_RAW, plain_ms_per_tok_ema: -0.01 },
            { ...VALID_GATE_RAW, spec_ms_per_tok_ema: "9.8" },
            { ...VALID_GATE_RAW, plain_samples: 1.5 },
            { ...VALID_GATE_RAW, plain_samples: -1 },
            { ...VALID_GATE_RAW, spec_samples: 0x1_0000_0000 },
            { ...VALID_GATE_RAW, regression_trips: 2.2 },
            { ...VALID_GATE_RAW, cooldown_remaining: -3 },
            { ...VALID_GATE_RAW, cooldown_remaining: 0x1_0000_0000 },
            { ...VALID_GATE_RAW, regressed: 1 },
            { ...VALID_GATE_RAW, regressed: 0 },
            { ...VALID_GATE_RAW, regressed: "true" },
        ];
        for (const key of Object.keys(VALID_GATE_RAW)) {
            const copy = { ...VALID_GATE_RAW } as Record<string, unknown>;
            delete copy[key];
            badCases.push(copy);
        }
        for (const bad of badCases) {
            expect(parseConcurrentSpecCostGateDiagnostics(bad)).toBeNull();
        }
        const health = parseHealth({
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: [],
                    runtime: { diagnostics: { concurrent_spec_cost_gate: { plain_ms_per_tok_ema: 1 } } },
                },
            ],
        });
        expect(health?.backends[0]?.runtime).toBeUndefined();
    });

    it("is immune to Object.prototype pollution on concurrent_spec_cost_gate and fields", () => {
        const proto = Object.prototype as Record<string, unknown>;
        const addedKeys = ["concurrent_spec_cost_gate", ...Object.keys(VALID_GATE_RAW)];
        const prev = new Map<string, PropertyDescriptor | undefined>(
            addedKeys.map((k) => [k, Object.getOwnPropertyDescriptor(proto, k)]),
        );
        try {
            Object.defineProperty(proto, "concurrent_spec_cost_gate", {
                value: VALID_GATE_RAW,
                configurable: true,
            });
            for (const [k, v] of Object.entries(VALID_GATE_RAW)) {
                Object.defineProperty(proto, k, { value: v, configurable: true });
            }
            expect(parseConcurrentSpecCostGateDiagnostics({})).toBeNull();
            const health = parseHealth({
                backends: [{ name: "llamacpp", available: true, capabilities: [], runtime: { diagnostics: {} } }],
            });
            expect(health?.backends[0]?.runtime?.diagnostics?.concurrentSpecCostGate).toBeUndefined();
        } finally {
            for (const k of addedKeys) {
                const desc = prev.get(k);
                if (desc) Object.defineProperty(proto, k, desc);
                else delete proto[k];
            }
        }
    });

    it("deep-clones concurrentSpecCostGate in cloneBackend and cloneHealth", () => {
        const origHealth = parseHealth({
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: ["speculative"],
                    runtime: { diagnostics: { concurrent_spec_cost_gate: VALID_GATE_RAW } },
                },
            ],
        })!;
        const origBackend = origHealth.backends[0]!;
        const clonedBackend = cloneBackend(origBackend);
        const clonedHealth = cloneHealth(origHealth);

        clonedBackend.runtime!.diagnostics!.concurrentSpecCostGate!.regressed = false;
        clonedBackend.runtime!.diagnostics!.concurrentSpecCostGate!.regressionTrips = 99;
        clonedHealth.backends[0]!.runtime!.diagnostics!.concurrentSpecCostGate!.cooldownRemaining = 42;

        expect(origBackend.runtime!.diagnostics!.concurrentSpecCostGate).toEqual({
            plainMsPerTokEma: 12.345,
            specMsPerTokEma: 9.876,
            plainSamples: 42,
            specSamples: 37,
            regressionTrips: 2,
            cooldownRemaining: 5,
            regressed: true,
        });
    });

    it("invalidates LiveController.healthByInstance().stamp on each of the 7 fields", () => {
        const base: HealthConcurrentSpecCostGateDiagnostics = {
            plainMsPerTokEma: 10.5,
            specMsPerTokEma: 8.25,
            plainSamples: 20,
            specSamples: 18,
            regressionTrips: 1,
            cooldownRemaining: 3,
            regressed: false,
        };
        const stampFor = (gate: HealthConcurrentSpecCostGateDiagnostics): string => {
            const h = parseHealth({
                instance_id: "inst-csg",
                backends: [
                    {
                        name: "llamacpp",
                        available: true,
                        capabilities: [],
                        runtime: {
                            diagnostics: {
                                concurrent_spec_cost_gate: {
                                    plain_ms_per_tok_ema: gate.plainMsPerTokEma,
                                    spec_ms_per_tok_ema: gate.specMsPerTokEma,
                                    plain_samples: gate.plainSamples,
                                    spec_samples: gate.specSamples,
                                    regression_trips: gate.regressionTrips,
                                    cooldown_remaining: gate.cooldownRemaining,
                                    regressed: gate.regressed,
                                },
                            },
                        },
                    },
                ],
            });
            return makeLiveControllerStub([makeConnection("c-csg", h, "inst-csg")]).healthByInstance().stamp;
        };

        const baseStamp = stampFor(base);
        const mutations: Array<Partial<HealthConcurrentSpecCostGateDiagnostics>> = [
            { plainMsPerTokEma: 11.5 },
            { specMsPerTokEma: 9.25 },
            { plainSamples: 21 },
            { specSamples: 19 },
            { regressionTrips: 2 },
            { cooldownRemaining: 4 },
            { regressed: true },
        ];
        for (const mut of mutations) {
            expect(stampFor({ ...base, ...mut })).not.toBe(baseStamp);
        }
    });

    it("renders 'spec cost gate' row and projects concurrentSpecRegressed/Trips in producerDiagnosticsSummary", () => {
        const gateHealth = parseHealth({
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: ["speculative"],
                    runtime: { diagnostics: { concurrent_spec_cost_gate: VALID_GATE_RAW } },
                },
            ],
        });
        const conn = makeConnection("c-gate", gateHealth);
        const rows = producerBackendDiagnostics(conn);
        expect(rows).toEqual([
            ["spec cost gate", "regressed · plain 12.35ms/tok (n=42) · spec 9.88ms/tok (n=37) · 2 trips · cooldown 5"],
        ]);

        const okHealth = parseHealth({
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: ["speculative"],
                    runtime: {
                        diagnostics: {
                            concurrent_spec_cost_gate: { ...VALID_GATE_RAW, regression_trips: 0, cooldown_remaining: 0, regressed: false },
                        },
                    },
                },
            ],
        });
        const okRows = producerBackendDiagnostics(makeConnection("c-ok", okHealth));
        expect(okRows).toEqual([
            ["spec cost gate", "ok · plain 12.35ms/tok (n=42) · spec 9.88ms/tok (n=37) · 0 trips · cooldown 0"],
        ]);

        const appSummary = makeAppStub([conn]).producerDiagnosticsSummary();
        expect(appSummary).toHaveLength(1);
        expect(appSummary[0]?.concurrentSpecRegressed).toBe(true);
        expect(appSummary[0]?.concurrentSpecTrips).toBe(2);

        const multiSummary = buildProducerDiagnosticsSummary([
            makeConnection(
                "c-multi",
                parseHealth({
                    backends: [
                        {
                            name: "b0",
                            available: true,
                            capabilities: [],
                            runtime: {
                                diagnostics: {
                                    concurrent_spec_cost_gate: { ...VALID_GATE_RAW, regression_trips: 1, regressed: false },
                                },
                            },
                        },
                        {
                            name: "b1",
                            available: true,
                            capabilities: [],
                            runtime: {
                                diagnostics: {
                                    concurrent_spec_cost_gate: { ...VALID_GATE_RAW, regression_trips: 3, regressed: true },
                                },
                            },
                        },
                    ],
                }),
            ),
        ]);
        expect(multiSummary[0]?.concurrentSpecRegressed).toBe(true);
        expect(multiSummary[0]?.concurrentSpecTrips).toBe(4);

        const noGateSummary = buildProducerDiagnosticsSummary([
            makeConnection(
                "c-plain",
                parseHealth({
                    backends: [{ name: "llamacpp", available: true, capabilities: [] }],
                    models: [{ id: "plain", backend: "llamacpp", configured_ctx: 8192 }],
                }),
            ),
        ]);
        expect(Object.hasOwn(noGateSummary[0]!, "concurrentSpecRegressed")).toBe(false);
        expect(Object.hasOwn(noGateSummary[0]!, "concurrentSpecTrips")).toBe(false);
    });
});

describe("Wave-16A: copyModelSummary / mergeModelsCatalog null-safety guards", () => {
    it("handles footprint: null, undefined, object, and toolCallingPosture: undefined / runtime null", () => {
        const baseModels = [
            {
                id: "m-null-fp",
                backend: "llamacpp",
                footprint: null,
                toolCallingPosture: null,
            },
            {
                id: "m-undef-fp",
                backend: "llamacpp",
                footprint: undefined,
                toolCallingPosture: undefined,
            },
            {
                id: "m-obj-fp",
                backend: "llamacpp",
                footprint: { ram: 1024, vram: null },
                toolCallingPosture: { mode: "backend_native", structuredGrammar: true },
            },
        ] as unknown as HealthModelSummary[];

        const merged = mergeModelsCatalog(baseModels, []);
        expect(merged).toHaveLength(3);

        expect(Object.hasOwn(merged[0]!, "footprint")).toBe(true);
        expect(merged[0]!.footprint).toBeNull();
        expect(Object.hasOwn(merged[0]!, "toolCallingPosture")).toBe(false);

        expect(Object.hasOwn(merged[1]!, "footprint")).toBe(false);
        expect(Object.hasOwn(merged[1]!, "toolCallingPosture")).toBe(false);

        expect(merged[2]!.footprint).toEqual({ ram: 1024, vram: null });
        merged[2]!.footprint!.ram = 9999;
        expect(baseModels[2]!.footprint!.ram).toBe(1024);

        const catalogOnly = mergeModelsCatalog([], baseModels);
        expect(catalogOnly[0]!.footprint).toBeNull();
        expect(Object.hasOwn(catalogOnly[0]!, "toolCallingPosture")).toBe(false);
        expect(Object.hasOwn(catalogOnly[1]!, "footprint")).toBe(false);
        expect(catalogOnly[2]!.footprint).toEqual({ ram: 1024, vram: null });

        // Same-id merge paths for footprint: null vs undefined vs object.
        const sameIdBase = [
            { id: "base-null-cat-undef", backend: "llamacpp", footprint: null },
            { id: "base-undef-cat-null", backend: "llamacpp" },
            { id: "base-null-cat-null", backend: "llamacpp", footprint: null },
            { id: "base-null-cat-obj", backend: "llamacpp", footprint: null },
            { id: "base-obj-cat-null", backend: "llamacpp", footprint: { ram: 512, vram: 256 } },
            { id: "both-undef", backend: "llamacpp" },
        ] as unknown as HealthModelSummary[];
        const sameIdCat = [
            { id: "base-null-cat-undef", backend: "llamacpp" },
            { id: "base-undef-cat-null", backend: "llamacpp", footprint: null },
            { id: "base-null-cat-null", backend: "llamacpp", footprint: null },
            { id: "base-null-cat-obj", backend: "llamacpp", footprint: { ram: 2048, vram: null } },
            { id: "base-obj-cat-null", backend: "llamacpp", footprint: null },
            { id: "both-undef", backend: "llamacpp" },
        ] as unknown as HealthModelSummary[];
        const sameMerged = mergeModelsCatalog(sameIdBase, sameIdCat);
        expect(Object.hasOwn(sameMerged[0]!, "footprint")).toBe(true);
        expect(sameMerged[0]!.footprint).toBeNull();
        expect(Object.hasOwn(sameMerged[1]!, "footprint")).toBe(true);
        expect(sameMerged[1]!.footprint).toBeNull();
        expect(Object.hasOwn(sameMerged[2]!, "footprint")).toBe(true);
        expect(sameMerged[2]!.footprint).toBeNull();
        expect(sameMerged[3]!.footprint).toEqual({ ram: 2048, vram: null });
        sameMerged[3]!.footprint!.ram = 1;
        expect(sameIdCat[3]!.footprint!.ram).toBe(2048);
        expect(sameMerged[4]!.footprint).toEqual({ ram: 512, vram: 256 });
        sameMerged[4]!.footprint!.ram = 2;
        expect(sameIdBase[4]!.footprint!.ram).toBe(512);
        expect(Object.hasOwn(sameMerged[5]!, "footprint")).toBe(false);

        // Runtime null toolCallingPosture omitted in cloneHealth and ignored in ProducersPanel.
        const nullPostureHealth = {
            backends: [{ name: "llamacpp", available: true, capabilities: [] }],
            models: [{ id: "m-null-posture", backend: "llamacpp", configuredCtx: 4096, toolCallingPosture: null }],
            telemetryLevel: null,
        } as unknown as NonNullable<ReturnType<typeof parseHealth>>;
        const clonedNullPosture = cloneHealth(nullPostureHealth);
        expect(Object.hasOwn(clonedNullPosture.models[0]!, "toolCallingPosture")).toBe(false);
        const nullPostureConn = makeConnection("c-null-posture", nullPostureHealth);
        expect(producerBackendDiagnostics(nullPostureConn)).toEqual([["model context", "m-null-posture (4,096 configured)"]]);
        const nullPostureSummary = buildProducerDiagnosticsSummary([nullPostureConn]);
        expect(Object.hasOwn(nullPostureSummary[0]!, "toolCallingPosture")).toBe(false);
    });
});

describe("Wave-16A: 3D fixture exports wired into self-check & zero comment-only src/ exports", () => {
    it("exercises ollamaPoolFixture, deepSyntheticFixture, and tokenRidgeFixture on-demand", async () => {
        await withFakeDom(async (byId) => {
            for (const viewId of ["overview", "events", "3d", "xray3d", "diagnostics", "agents", "compare"]) {
                byId.set(`tab-${viewId}`, makeFakeEl("button", `tab-${viewId}`));
                const viewEl = makeFakeEl("div", `view-${viewId}`);
                viewEl.hidden = viewId !== "diagnostics";
                byId.set(`view-${viewId}`, viewEl);
            }
            byId.set("extra-panels", makeFakeEl("div", "extra-panels"));
            const diagEl = byId.get("view-diagnostics")!;

            const app = new ObservatoryApp(makeFakeEl("div", "app-root") as unknown as HTMLElement, [], { storage: null });
            const internals = app as unknown as {
                store: SessionStore;
                viewTabs: ViewTabsController;
            };
            internals.viewTabs.render("diagnostics", internals.store.events);

            const btn = diagEl.querySelector('[data-testid="diagnostics-builtin-selfcheck-btn"]');
            expect(btn).not.toBeNull();
            btn!.click();
            await vi.waitFor(() => {
                expect(diagEl.querySelector('[data-testid="diagnostics-builtin-selfcheck-result"]')).not.toBeNull();
                const currentBtn = diagEl.querySelector('[data-testid="diagnostics-builtin-selfcheck-btn"]');
                expect(currentBtn?.disabled).toBe(false);
            });

            const result = diagEl.querySelector('[data-testid="diagnostics-builtin-selfcheck-result"]');
            expect(result).not.toBeNull();
            expect(result!.dataset.ok).toBe("true");
            expect(result!.textContent).toBe(`Built-in rules: ${DIAGNOSTIC_CASES.length}/${DIAGNOSTIC_CASES.length} verified`);

            const parity = diagEl.querySelector('[data-testid="diagnostics-builtin-selfcheck-parity"]');
            expect(parity).not.toBeNull();
            expect({
                ok: parity!.getAttribute("data-ok"),
                exportSession: parity!.getAttribute("data-export-session"),
                prefillDecode: parity!.getAttribute("data-prefill-decode"),
                xrayHistory: parity!.getAttribute("data-xray-history"),
                fixtures3d: parity!.getAttribute("data-fixtures-3d"),
            }).toEqual({
                ok: "true",
                exportSession: "true",
                prefillDecode: "true",
                xrayHistory: "true",
                fixtures3d: "true",
            });
            expect(parity!.textContent).toContain("fixtures3d=ok");
        });
    });

    it("leaves >= 2 comment-stripped occurrences for all 3 3D fixtures and 0 comment-only exports in src/", () => {
        const srcRoot = path.resolve(process.cwd(), "src");
        const files = listTsFiles(srcRoot);
        const counts = new Map<string, number>();
        const exportsList: Array<[string, string]> = [];
        const expRx = /^\s*export\s+(?:async\s+)?(?:function|const|let|class|interface|type|enum)\s+([A-Za-z_][A-Za-z0-9_]*)/gm;

        for (const f of files) {
            const txt = readFileSync(f, "utf8");
            const sf = ts.createSourceFile(
                f,
                txt,
                ts.ScriptTarget.Latest,
                true,
                f.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
            );
            const visit = (node: ts.Node): void => {
                if (ts.isIdentifier(node)) {
                    counts.set(node.text, (counts.get(node.text) ?? 0) + 1);
                }
                ts.forEachChild(node, visit);
            };
            visit(sf);
            for (const m of txt.matchAll(expRx)) {
                exportsList.push([path.relative(srcRoot, f), m[1]!]);
            }
        }

        expect(counts.get("ollamaPoolFixture")).toBeGreaterThanOrEqual(2);
        expect(counts.get("deepSyntheticFixture")).toBeGreaterThanOrEqual(2);
        expect(counts.get("tokenRidgeFixture")).toBeGreaterThanOrEqual(2);

        const allowedTestOnly = new Set([
            "dyadicCacheStatsForTest",
            "topologyFixtureEvents",
            "topologyFixtureTime",
        ]);
        const orphans = exportsList
            .filter(([, name]) => !allowedTestOnly.has(name) && (counts.get(name) ?? 0) <= 1)
            .map(([rel, name]) => `${rel}:${name}`);
        expect(orphans).toEqual([]);
    });
});
