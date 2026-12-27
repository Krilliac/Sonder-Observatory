import { describe, expect, it, vi } from "vitest";
import {
    W2_REPACK_PLAN_RECEIPT_SCHEMA,
    parseFusedQ8LmHeadDiagnostics,
    parseTreeDraftVerifyDiagnostics,
} from "../src/ingest/live/diagnosticsSchemas";
import {
    parseFusedQ8LmHeadDiagnostics as parseFusedQ8FromHealth,
    parseHealth,
    parseNode,
    parseTreeDraftVerifyDiagnostics as parseTreeDraftFromHealth,
} from "../src/ingest/live/health";
import { LiveConnectionManager, type ProducerConnection } from "../src/ingest/live/manager";
import type { ObservatoryEvent } from "../src/protocol/events";
import { derivePrefillDecode } from "../src/query/prefillDecode";
import { ObservatoryApp } from "../src/renderer/app";
import { ProducersPanel, formatRelativeAge, producerCardModel } from "../src/renderer/producersPanel";
import { SessionStore } from "../src/replay/session";
import { buildHistory, historyParseCount } from "../src/xray3d/history";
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
            const tagMatch = /^[a-z]+$/i.exec(sel);
            const out: FakeEl[] = [];
            const walk = (n: FakeEl): void => {
                for (const c of n.children) {
                    if (testIdMatch && c.attrs["data-testid"] === testIdMatch[1]) out.push(c);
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

function withFakeDom<T>(fn: () => T): T {
    const prevDoc = globalThis.document;
    const prevHtmlEl = (globalThis as unknown as { HTMLElement?: unknown }).HTMLElement;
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
        getElementById: () => null,
        querySelector: () => null,
    };
    (globalThis as unknown as { document: unknown }).document = fakeDoc;
    if (prevHtmlEl === undefined) {
        (globalThis as unknown as { HTMLElement: unknown }).HTMLElement = class FakeHTMLElement {};
    }
    try {
        return fn();
    } finally {
        (globalThis as unknown as { document: unknown }).document = prevDoc;
        if (prevHtmlEl === undefined) {
            delete (globalThis as unknown as { HTMLElement?: unknown }).HTMLElement;
        }
    }
}

function makeConnection(
    health: ReturnType<typeof parseHealth>,
    node: ReturnType<typeof parseNode> = null,
): ProducerConnection {
    return {
        id: "conn-1",
        url: "ws://127.0.0.1:7878/ws",
        streamUrl: "ws://127.0.0.1:7878/ws",
        label: "inference-local",
        hasToken: false,
        identity: {
            name: "sonder-inference",
            role: "inference",
            version: "0.9.0",
            node_id: "node-a",
            instance_id: "inst-1",
            synthetic: false,
        },
        status: {
            state: "live",
            url: "ws://127.0.0.1:7878/ws",
            transport: "ws",
            received: 10,
            appended: 10,
            dropped: 0,
            rejected: 0,
            buffered: 0,
            bufferCapacity: 1024,
            reconnects: 0,
            lastError: null,
            lastEventId: null,
            resumeRequested: false,
        },
        health,
        node,
    } as unknown as ProducerConnection;
}

function makeW2TierPlan(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        schema: W2_REPACK_PLAN_RECEIPT_SCHEMA,
        format: "pq2_0",
        blocks: 512,
        had32_groups: 2048,
        execution_tier: "IGPU_RDNA2_AUX",
        meets_2048_floor: true,
        igpu_isolated_verified: true,
        training_active: false,
        estimated_ccd1_us: 320,
        estimated_igpu_us: 140,
        reason: "igpu_isolated_above_floor",
        ...overrides,
    };
}

function makeEvent(seq: number, eventType: string, attributes: Record<string, unknown> = {}): ObservatoryEvent {
    return {
        schema: "sonder.observatory.event/1",
        event_id: `ev-${seq}`,
        event_type: eventType,
        sequence: seq,
        mono_ns: seq * 1_000_000,
        wall_time: "2026-12-27T00:00:00.000Z",
        producer: {
            name: "sonder-inference",
            version: "0.9.0",
            node_id: "node-a",
            instance_id: "inst-1",
            role: "inference",
        },
        session_id: "sess-1",
        run_id: null,
        request_id: "req-1",
        agent_id: null,
        task_id: null,
        model_instance_id: "m-1",
        device_id: null,
        attributes,
    };
}

const VALID_PER_PATH_FUSED_Q8 = {
    enabled: true,
    calls: 100,
    hits: 88,
    fallbacks: 12,
    topk_gumbel_calls: 60,
    topk_gumbel_hits: 55,
    topk_gumbel_fallbacks: 5,
    wave15i_calls: 40,
    wave15i_hits: 33,
    wave15i_fallbacks: 7,
};

const VALID_TREE_DRAFT_VERIFY = {
    calls: 25,
    invalid_fallbacks: 2,
    accepted_draws: 18,
    resampled_draws: 5,
    total_attempts: 41,
};

function allText(el: FakeEl): string {
    return (el.textContent ?? "") + el.children.map((c) => allText(c)).join("");
}

describe("Wave-15T Deliverable A: Closed-key fused_q8_lm_head & tree_draft_verify validators", () => {
    it("re-exports identical parser functions from diagnosticsSchemas.ts and health.ts", () => {
        expect(parseFusedQ8FromHealth).toBe(parseFusedQ8LmHeadDiagnostics);
        expect(parseTreeDraftFromHealth).toBe(parseTreeDraftVerifyDiagnostics);
    });

    it("parseFusedQ8LmHeadDiagnostics supports legacy 3/4-key and Wave-15S 9/10-key payloads with relaxed-atomic tolerance", () => {
        // Legacy 3-key & 4-key
        expect(parseFusedQ8LmHeadDiagnostics({ calls: 10, hits: 9, fallbacks: 1 })).toEqual({
            enabled: null,
            calls: 10,
            hits: 9,
            fallbacks: 1,
        });
        expect(parseFusedQ8LmHeadDiagnostics({ enabled: false, calls: 0, hits: 0, fallbacks: 0 })).toEqual({
            enabled: false,
            calls: 0,
            hits: 0,
            fallbacks: 0,
        });
        expect(parseFusedQ8LmHeadDiagnostics({ enabled: null, attempts: 7, hits: 6, fallbacks: 1 })).toEqual({
            enabled: null,
            calls: 7,
            hits: 6,
            fallbacks: 1,
        });
        // Negative zero normalized to +0
        const negZero = parseFusedQ8LmHeadDiagnostics({ calls: -0, hits: -0, fallbacks: -0 });
        expect(Object.is(negZero?.calls, 0)).toBe(true);
        expect(Object.is(negZero?.hits, 0)).toBe(true);
        expect(Object.is(negZero?.fallbacks, 0)).toBe(true);

        // Wave-15S 9-key (no enabled) and 10-key (with enabled)
        const nineKey: Record<string, unknown> = { ...VALID_PER_PATH_FUSED_Q8 };
        delete nineKey.enabled;
        expect(parseFusedQ8LmHeadDiagnostics(nineKey)).toEqual({
            enabled: null,
            calls: 100,
            hits: 88,
            fallbacks: 12,
            topkGumbelCalls: 60,
            topkGumbelHits: 55,
            topkGumbelFallbacks: 5,
            wave15iCalls: 40,
            wave15iHits: 33,
            wave15iFallbacks: 7,
        });
        expect(parseFusedQ8LmHeadDiagnostics(VALID_PER_PATH_FUSED_Q8)).toEqual({
            enabled: true,
            calls: 100,
            hits: 88,
            fallbacks: 12,
            topkGumbelCalls: 60,
            topkGumbelHits: 55,
            topkGumbelFallbacks: 5,
            wave15iCalls: 40,
            wave15iHits: 33,
            wave15iFallbacks: 7,
        });

        // Relaxed-atomic non-additive counters must be accepted (no mutex across independent atomics)
        expect(
            parseFusedQ8LmHeadDiagnostics({
                enabled: true,
                calls: 10,
                hits: 9,
                fallbacks: 4,
                topk_gumbel_calls: 8,
                topk_gumbel_hits: 7,
                topk_gumbel_fallbacks: 3,
                wave15i_calls: 5,
                wave15i_hits: 4,
                wave15i_fallbacks: 2,
            }),
        ).not.toBeNull();
    });

    it("parseFusedQ8LmHeadDiagnostics rejects partial per-path groups, unknown/Symbol/non-enumerable/__proto__ keys, and bad types", () => {
        // Partial per-path group (1..5 of 6)
        expect(
            parseFusedQ8LmHeadDiagnostics({
                enabled: true,
                calls: 10,
                hits: 9,
                fallbacks: 1,
                topk_gumbel_calls: 5,
            }),
        ).toBeNull();
        expect(
            parseFusedQ8LmHeadDiagnostics({
                ...VALID_PER_PATH_FUSED_Q8,
                wave15i_fallbacks: undefined,
            }),
        ).toBeNull();
        const missingOne: Record<string, unknown> = { ...VALID_PER_PATH_FUSED_Q8 };
        delete missingOne.wave15i_fallbacks;
        expect(parseFusedQ8LmHeadDiagnostics(missingOne)).toBeNull();

        // Missing base counters when per-path keys are present
        expect(
            parseFusedQ8LmHeadDiagnostics({
                topk_gumbel_calls: 1,
                topk_gumbel_hits: 1,
                topk_gumbel_fallbacks: 0,
                wave15i_calls: 0,
                wave15i_hits: 0,
                wave15i_fallbacks: 0,
            }),
        ).toBeNull();

        // Hostile keys
        expect(parseFusedQ8LmHeadDiagnostics({ ...VALID_PER_PATH_FUSED_Q8, extra: 1 })).toBeNull();
        const withSym = { ...VALID_PER_PATH_FUSED_Q8, [Symbol("s")]: 1 };
        expect(parseFusedQ8LmHeadDiagnostics(withSym)).toBeNull();
        const withNonEnum = { ...VALID_PER_PATH_FUSED_Q8 };
        Object.defineProperty(withNonEnum, "calls", { value: 100, enumerable: false });
        expect(parseFusedQ8LmHeadDiagnostics(withNonEnum)).toBeNull();
        const withProto = JSON.parse(
            '{"enabled":true,"calls":1,"hits":1,"fallbacks":0,"__proto__":{"polluted":true}}',
        ) as unknown;
        expect(parseFusedQ8LmHeadDiagnostics(withProto)).toBeNull();

        // Invalid values
        expect(parseFusedQ8LmHeadDiagnostics({ ...VALID_PER_PATH_FUSED_Q8, enabled: "yes" })).toBeNull();
        expect(parseFusedQ8LmHeadDiagnostics({ ...VALID_PER_PATH_FUSED_Q8, topk_gumbel_calls: -1 })).toBeNull();
        expect(parseFusedQ8LmHeadDiagnostics({ ...VALID_PER_PATH_FUSED_Q8, wave15i_hits: 1.5 })).toBeNull();
        expect(parseFusedQ8LmHeadDiagnostics({ ...VALID_PER_PATH_FUSED_Q8, wave15i_fallbacks: Number.NaN })).toBeNull();
        expect(parseFusedQ8LmHeadDiagnostics({ ...VALID_PER_PATH_FUSED_Q8, calls: 100, attempts: 99 })).toBeNull();
        expect(parseFusedQ8LmHeadDiagnostics({ ...VALID_PER_PATH_FUSED_Q8, topk_gumbel_hits: null })).toBeNull();
        expect(parseFusedQ8LmHeadDiagnostics(null)).toBeNull();
        expect(parseFusedQ8LmHeadDiagnostics([])).toBeNull();
        expect(parseFusedQ8LmHeadDiagnostics({})).toBeNull();
    });

    it("parseTreeDraftVerifyDiagnostics enforces exact closed 5-key schema and tolerates relaxed atomics", () => {
        expect(parseTreeDraftVerifyDiagnostics(VALID_TREE_DRAFT_VERIFY)).toEqual({
            calls: 25,
            invalidFallbacks: 2,
            acceptedDraws: 18,
            resampledDraws: 5,
            totalAttempts: 41,
        });
        // Non-additive relaxed-atomic snapshot (accepted + resampled + invalid_fallbacks != calls)
        expect(
            parseTreeDraftVerifyDiagnostics({
                calls: 3,
                invalid_fallbacks: 4,
                accepted_draws: 9,
                resampled_draws: 7,
                total_attempts: 2,
            }),
        ).toEqual({
            calls: 3,
            invalidFallbacks: 4,
            acceptedDraws: 9,
            resampledDraws: 7,
            totalAttempts: 2,
        });
        // -0 normalized to +0
        const zeros = parseTreeDraftVerifyDiagnostics({
            calls: -0,
            invalid_fallbacks: 0,
            accepted_draws: -0,
            resampled_draws: 0,
            total_attempts: 0,
        });
        expect(Object.is(zeros?.calls, 0)).toBe(true);
        expect(Object.is(zeros?.acceptedDraws, 0)).toBe(true);

        // Missing key
        for (const k of Object.keys(VALID_TREE_DRAFT_VERIFY)) {
            const copy: Record<string, unknown> = { ...VALID_TREE_DRAFT_VERIFY };
            delete copy[k];
            expect(parseTreeDraftVerifyDiagnostics(copy), `missing:${k}`).toBeNull();
        }
        // Extra, Symbol, non-enumerable, __proto__
        expect(parseTreeDraftVerifyDiagnostics({ ...VALID_TREE_DRAFT_VERIFY, extra: 0 })).toBeNull();
        expect(parseTreeDraftVerifyDiagnostics({ ...VALID_TREE_DRAFT_VERIFY, [Symbol("k")]: 0 })).toBeNull();
        const nonEnum = { ...VALID_TREE_DRAFT_VERIFY };
        Object.defineProperty(nonEnum, "calls", { value: 1, enumerable: false });
        expect(parseTreeDraftVerifyDiagnostics(nonEnum)).toBeNull();
        const protoPayload = JSON.parse(
            '{"calls":1,"invalid_fallbacks":0,"accepted_draws":1,"resampled_draws":0,"total_attempts":1,"__proto__":{"x":1}}',
        ) as unknown;
        expect(parseTreeDraftVerifyDiagnostics(protoPayload)).toBeNull();

        // Hostile field values
        for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "5", true, false, null, Number.MAX_SAFE_INTEGER + 1]) {
            expect(parseTreeDraftVerifyDiagnostics({ ...VALID_TREE_DRAFT_VERIFY, total_attempts: bad }), `bad:${String(bad)}`).toBeNull();
        }
        expect(parseTreeDraftVerifyDiagnostics(null)).toBeNull();
        expect(parseTreeDraftVerifyDiagnostics([])).toBeNull();
    });

    it("parses fused_q8_lm_head and tree_draft_verify from both backend diagnostics and top-level health/node", () => {
        const backendHealth = parseHealth({
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: ["chat"],
                    runtime: {
                        diagnostics: {
                            fused_q8_lm_head: VALID_PER_PATH_FUSED_Q8,
                            tree_draft_verify: VALID_TREE_DRAFT_VERIFY,
                        },
                    },
                },
            ],
            models: [],
        });
        expect(backendHealth?.backends[0]?.runtime?.diagnostics?.fusedQ8LmHead?.topkGumbelHits).toBe(55);
        expect(backendHealth?.backends[0]?.runtime?.diagnostics?.treeDraftVerify?.acceptedDraws).toBe(18);
        expect(backendHealth?.fusedQ8LmHead).toBeUndefined();
        expect(backendHealth?.treeDraftVerify).toBeUndefined();

        const topLevelHealth = parseHealth({
            backends: [],
            models: [],
            fused_q8_lm_head: VALID_PER_PATH_FUSED_Q8,
            tree_draft_verify: VALID_TREE_DRAFT_VERIFY,
        });
        expect(topLevelHealth?.fusedQ8LmHead?.wave15iCalls).toBe(40);
        expect(topLevelHealth?.treeDraftVerify?.totalAttempts).toBe(41);

        const topLevelNode = parseNode({
            schema: "sonder.inference.node/1",
            gpus: [],
            backends: [],
            models: [],
            fused_q8_lm_head: VALID_PER_PATH_FUSED_Q8,
            tree_draft_verify: VALID_TREE_DRAFT_VERIFY,
        });
        expect(topLevelNode?.fusedQ8LmHead?.topkGumbelCalls).toBe(60);
        expect(topLevelNode?.treeDraftVerify?.resampledDraws).toBe(5);
    });

    it("renders ProducersPanel fused_q8_lm_head per-path & tree_draft_verify pills with screen-reader space nodes", () => {
        withFakeDom(() => {
            const health = parseHealth({
                backends: [
                    {
                        name: "llamacpp",
                        available: true,
                        capabilities: [],
                        runtime: {
                            diagnostics: {
                                fused_q8_lm_head: VALID_PER_PATH_FUSED_Q8,
                                tree_draft_verify: VALID_TREE_DRAFT_VERIFY,
                            },
                        },
                    },
                ],
                models: [],
            });
            const panel = new ProducersPanel({
                onDisconnect: () => {},
                onReconnect: () => {},
                onEdit: () => {},
                onRemove: () => {},
            });
            panel.update([producerCardModel(makeConnection(health))]);
            const root = panel.element as unknown as FakeEl;

            const fqEl = root.querySelector('[data-testid="producer-fused-q8-lm-head"]');
            expect(fqEl).not.toBeNull();
            expect(fqEl?.children[0]?.textContent).toBe(" ");
            const fqPills = fqEl?.children[1];
            expect(fqPills?.children.filter((c) => c.tag === "#TEXT").length).toBe(1);
            expect(fqPills?.children.filter((c) => c.tag === "#TEXT")[0]?.textContent).toBe(" ");
            expect(allText(fqEl!)).toContain("Gumbel 55/60 hits (5 fallbacks)");
            expect(allText(fqEl!)).toContain("W15I 33/40 hits (7 fallbacks)");

            const tdvEl = root.querySelector('[data-testid="producer-tree-draft-verify"]');
            expect(tdvEl).not.toBeNull();
            expect(tdvEl?.children[0]?.textContent).toBe(" ");
            const tdvPills = tdvEl?.children[1];
            expect(tdvPills?.children.filter((c) => c.tag === "#TEXT").length).toBe(3);
            expect(tdvPills?.children.filter((c) => c.tag === "#TEXT").every((t) => t.textContent === " ")).toBe(true);
            const tdvText = allText(tdvEl!);
            expect(tdvText).toContain("18 accepted");
            expect(tdvText).toContain("5 resampled");
            expect(tdvText).toContain("41 attempts");
            expect(tdvText).toContain("2 fallbacks");

            // Top-level-only health (no backend diagnostics) and legacy 4-key fused_q8_lm_head (no per-path pills)
            const topOnlyHealth = parseHealth({
                backends: [],
                models: [],
                fused_q8_lm_head: { enabled: true, calls: 12, hits: 10, fallbacks: 2 },
                tree_draft_verify: VALID_TREE_DRAFT_VERIFY,
            });
            const topPanel = new ProducersPanel({
                onDisconnect: () => {},
                onReconnect: () => {},
                onEdit: () => {},
                onRemove: () => {},
            });
            topPanel.update([producerCardModel(makeConnection(topOnlyHealth))]);
            const topRoot = topPanel.element as unknown as FakeEl;
            const topFq = topRoot.querySelector('[data-testid="producer-fused-q8-lm-head"]');
            expect(topFq).not.toBeNull();
            expect(topFq?.textContent).toBe("enabled · 12 calls · 10 hits · 2 fallbacks");
            expect(topFq?.children.length).toBe(0);
            expect(topRoot.querySelector('[data-testid="producer-tree-draft-verify"]')).not.toBeNull();
        });
    });
});

describe("Wave-15T Deliverable B: cpu_ccd1_faster W2 isolation badge refinement", () => {
    it("distinguishes CPU_CCD1_AVX2 (cpu-preferred) from IGPU_RDNA2_AUX (aux-eligible) and protected", () => {
        withFakeDom(() => {
            const makePanelBadge = (overrides: Record<string, unknown>) => {
                const health = parseHealth({
                    backends: [],
                    models: [],
                    w2_tier_plan: makeW2TierPlan(overrides),
                });
                const panel = new ProducersPanel({
                    onDisconnect: () => {},
                    onReconnect: () => {},
                    onEdit: () => {},
                    onRemove: () => {},
                });
                panel.update([producerCardModel(makeConnection(health))]);
                return (panel.element as unknown as FakeEl).querySelector('[data-testid="producer-w2-isolation-badge"]');
            };

            const cpuFaster = makePanelBadge({
                execution_tier: "CPU_CCD1_AVX2",
                meets_2048_floor: true,
                igpu_isolated_verified: true,
                training_active: false,
                estimated_ccd1_us: 90,
                estimated_igpu_us: 140,
                reason: "cpu_ccd1_faster",
            });
            expect(cpuFaster?.dataset.isolation).toBe("cpu-preferred");
            expect(cpuFaster?.dataset.tone).toBe("idle");
            expect(cpuFaster?.textContent).toBe("CCD1 faster (CPU)");

            const aux = makePanelBadge({
                execution_tier: "IGPU_RDNA2_AUX",
                meets_2048_floor: true,
                igpu_isolated_verified: true,
                training_active: false,
            });
            expect(aux?.dataset.isolation).toBe("aux-eligible");
            expect(aux?.dataset.tone).toBe("ok");
            expect(aux?.textContent).toBe("aux-eligible");

            const protectedBadge = makePanelBadge({
                execution_tier: "CPU_CCD1_AVX2",
                meets_2048_floor: true,
                igpu_isolated_verified: true,
                training_active: true,
                reason: "training_active_zero_vram",
            });
            expect(protectedBadge?.dataset.isolation).toBe("protected");
            expect(protectedBadge?.dataset.tone).toBe("warn");
            expect(protectedBadge?.textContent).toBe("0.0 MiB GPU protected");

            const fallback = makePanelBadge({
                execution_tier: "CPU_CCD1_AVX2",
                blocks: 128,
                had32_groups: 512,
                meets_2048_floor: false,
                igpu_isolated_verified: true,
                training_active: false,
                reason: "below_2048_floor",
            });
            expect(fallback?.dataset.isolation).toBe("cpu-only");
            expect(fallback?.dataset.tone).toBe("idle");
            expect(fallback?.textContent).toBe("CPU fallback");
        });
    });
});

describe("Wave-15T Deliverable C: 4 wired Wave-16 Observatory AST orphans", () => {
    it("1) renders & refreshes [data-testid=\"producer-health-age\"] using formatRelativeAge when health.receivedAtMs is finite", () => {
        withFakeDom(() => {
            let nowMs = 1_000_000;
            const panel = new ProducersPanel(
                { onDisconnect: () => {}, onReconnect: () => {}, onEdit: () => {}, onRemove: () => {} },
                { now: () => nowMs },
            );

            const health = parseHealth({ backends: [], models: [] })!;
            health.receivedAtMs = 985_000;
            const model = { ...producerCardModel(makeConnection(health)), cardVersion: 1 };
            panel.update([model]);
            const ageEl = (panel.element as unknown as FakeEl).querySelector('[data-testid="producer-health-age"]');
            expect(ageEl).not.toBeNull();
            expect(ageEl?.hidden).toBe(false);
            expect(ageEl?.textContent).toBe("health 15s ago");
            expect(ageEl?.dataset.receivedAtMs).toBe("985000");

            // Freshness advances even when cardVersion is unchanged
            nowMs = 1_105_000;
            panel.update([model]);
            expect(ageEl?.textContent).toBe("health 2m ago");

            // Non-finite or missing receivedAtMs hides the badge
            const noAgeHealth = parseHealth({ backends: [], models: [] })!;
            noAgeHealth.receivedAtMs = Number.NaN;
            panel.update([{ ...producerCardModel(makeConnection(noAgeHealth)), cardVersion: 2 }]);
            expect(ageEl?.hidden).toBe(true);
            expect(ageEl?.textContent).toBe("");
        });
    });

    it("2) routes LiveConnectionManager.coalescerDiagnostics() through the frameCoalescer getter", () => {
        const directManager = new LiveConnectionManager(new SessionStore());
        const directSpy = vi.spyOn(directManager, "frameCoalescer", "get");
        expect(directManager.coalescerDiagnostics()).toBeNull();
        expect(directSpy).toHaveBeenCalledTimes(1);

        const coalescedManager = new LiveConnectionManager(new SessionStore(), {
            coalesceFrames: true,
            requestFrame: () => 1,
            cancelFrame: () => {},
        });
        const coalescedSpy = vi.spyOn(coalescedManager, "frameCoalescer", "get");
        // getter returns null until a live producer activates the sink, and still routes through the getter
        expect(coalescedManager.coalescerDiagnostics()).toBeNull();
        expect(coalescedSpy).toHaveBeenCalledTimes(1);
    });

    it("3) exposes ObservatoryApp.prefillDecodeSnapshotAt(count?) matching derivePrefillDecode", () => {
        const store = new SessionStore();
        store.append([
            makeEvent(1, "request.started", { prompt_tokens: 12 }),
            makeEvent(2, "token.emitted", { phase: "prefill", tokens: 12 }),
            makeEvent(3, "token.emitted", { phase: "decode", tokens: 4 }),
            makeEvent(4, "request.completed", { output_tokens: 4 }),
        ]);
        const app = Object.create(ObservatoryApp.prototype) as {
            store: SessionStore;
            prefillDecodeSnapshotAt: ObservatoryApp["prefillDecodeSnapshotAt"];
        };
        app.store = store;

        expect(app.prefillDecodeSnapshotAt()).toEqual(derivePrefillDecode(store.events));
        expect(app.prefillDecodeSnapshotAt(2)).toEqual(derivePrefillDecode(store.events.slice(0, 2)));
    });

    it("4) exposes ObservatoryApp.developerRenderDiagnostics.xray3dHistoryParseCount wired to historyParseCount()", () => {
        const store = new SessionStore();
        const app = Object.create(ObservatoryApp.prototype) as {
            store: SessionStore;
            viewTabs: undefined;
            timelineMode: "unrendered";
            timelineModeGeneration: number;
            readonly developerRenderDiagnostics: ObservatoryApp["developerRenderDiagnostics"];
        };
        app.store = store;
        app.viewTabs = undefined;
        app.timelineMode = "unrendered";
        app.timelineModeGeneration = 0;

        const before = app.developerRenderDiagnostics.xray3dHistoryParseCount;
        expect(before).toBe(historyParseCount());

        const events = xrayFixtureEvents({ ticks: 4 }) as ObservatoryEvent[];
        const model = buildXray3dView(events).models[0]!;
        buildHistory(events, model);
        const after = app.developerRenderDiagnostics.xray3dHistoryParseCount;
        expect(after).toBe(historyParseCount());
        expect(after).toBeGreaterThan(before);
    });
});

describe("Wave-15T R1 regression suite", () => {
    it("(a) prevents cross-contaminating a legacy 4-key backend row with 10-key top-level fused_q8_lm_head", () => {
        withFakeDom(() => {
            const mixedHealth = parseHealth({
                backends: [
                    {
                        name: "llamacpp",
                        available: true,
                        capabilities: [],
                        runtime: {
                            diagnostics: {
                                fused_q8_lm_head: { enabled: true, calls: 12, hits: 10, fallbacks: 2 },
                            },
                        },
                    },
                ],
                models: [],
                fused_q8_lm_head: VALID_PER_PATH_FUSED_Q8,
            });
            const panel = new ProducersPanel({
                onDisconnect: () => {},
                onReconnect: () => {},
                onEdit: () => {},
                onRemove: () => {},
            });
            panel.update([producerCardModel(makeConnection(mixedHealth))]);
            const root = panel.element as unknown as FakeEl;
            const fqEls = root.querySelectorAll('[data-testid="producer-fused-q8-lm-head"]');
            expect(fqEls).toHaveLength(1);
            expect(fqEls[0]?.textContent).toBe("enabled · 12 calls · 10 hits · 2 fallbacks");
            expect(fqEls[0]?.children.length).toBe(0);
            expect(root.querySelector('[data-testid="producer-fused-q8-gumbel"]')).toBeNull();
            expect(root.querySelector('[data-testid="producer-fused-q8-wave15i"]')).toBeNull();
        });
    });

    it("(b) isolates distinct multi-backend fused_q8_lm_head & tree_draft_verify rows with unique data-testid attributes", () => {
        withFakeDom(() => {
            const multiHealth = parseHealth({
                backends: [
                    {
                        name: "backendA",
                        available: true,
                        capabilities: [],
                        runtime: {
                            diagnostics: {
                                fused_q8_lm_head: VALID_PER_PATH_FUSED_Q8,
                                tree_draft_verify: VALID_TREE_DRAFT_VERIFY,
                            },
                        },
                    },
                    {
                        name: "backendB",
                        available: true,
                        capabilities: [],
                        runtime: {
                            diagnostics: {
                                fused_q8_lm_head: {
                                    enabled: false,
                                    calls: 7,
                                    hits: 5,
                                    fallbacks: 2,
                                    topk_gumbel_calls: 4,
                                    topk_gumbel_hits: 3,
                                    topk_gumbel_fallbacks: 1,
                                    wave15i_calls: 3,
                                    wave15i_hits: 2,
                                    wave15i_fallbacks: 1,
                                },
                                tree_draft_verify: {
                                    calls: 9,
                                    invalid_fallbacks: 1,
                                    accepted_draws: 6,
                                    resampled_draws: 2,
                                    total_attempts: 11,
                                },
                            },
                        },
                    },
                ],
                models: [],
            });
            const panel = new ProducersPanel({
                onDisconnect: () => {},
                onReconnect: () => {},
                onEdit: () => {},
                onRemove: () => {},
            });
            panel.update([producerCardModel(makeConnection(multiHealth))]);
            const root = panel.element as unknown as FakeEl;

            // Exactly 1 unindexed primary testid per card (no duplicates)
            expect(root.querySelectorAll('[data-testid="producer-fused-q8-lm-head"]')).toHaveLength(1);
            expect(root.querySelectorAll('[data-testid="producer-fused-q8-gumbel"]')).toHaveLength(1);
            expect(root.querySelectorAll('[data-testid="producer-fused-q8-wave15i"]')).toHaveLength(1);
            expect(root.querySelectorAll('[data-testid="producer-tree-draft-verify"]')).toHaveLength(1);

            const fq1 = root.querySelector('[data-testid="producer-fused-q8-lm-head"]')!;
            const fq2 = root.querySelector('[data-testid="producer-fused-q8-lm-head-2"]')!;
            expect(allText(fq1)).toContain("Gumbel 55/60 hits (5 fallbacks)");
            expect(allText(fq1)).toContain("W15I 33/40 hits (7 fallbacks)");
            expect(allText(fq2)).toContain("disabled · 7 calls · 5 hits · 2 fallbacks");
            expect(allText(fq2)).toContain("Gumbel 3/4 hits (1 fallbacks)");
            expect(allText(fq2)).toContain("W15I 2/3 hits (1 fallbacks)");
            expect(root.querySelector('[data-testid="producer-fused-q8-gumbel-2"]')).not.toBeNull();
            expect(root.querySelector('[data-testid="producer-fused-q8-wave15i-2"]')).not.toBeNull();

            const tdv1 = root.querySelector('[data-testid="producer-tree-draft-verify"]')!;
            const tdv2 = root.querySelector('[data-testid="producer-tree-draft-verify-2"]')!;
            expect(allText(tdv1)).toContain("18 accepted");
            expect(allText(tdv1)).toContain("41 attempts");
            expect(allText(tdv2)).toContain("6 accepted");
            expect(allText(tdv2)).toContain("11 attempts");
        });
    });

    it("(c) guards formatRelativeAge against NaN, Infinity, -Infinity, and negative clock skew", () => {
        expect(formatRelativeAge(Number.NaN)).toBe("just now");
        expect(formatRelativeAge(Number.POSITIVE_INFINITY)).toBe("just now");
        expect(formatRelativeAge(Number.NEGATIVE_INFINITY)).toBe("just now");
        expect(formatRelativeAge(-5_000)).toBe("just now");

        withFakeDom(() => {
            const panel = new ProducersPanel(
                { onDisconnect: () => {}, onReconnect: () => {}, onEdit: () => {}, onRemove: () => {} },
                { now: () => 1_000_000 },
            );
            const futureHealth = parseHealth({ backends: [], models: [] })!;
            futureHealth.receivedAtMs = 1_050_000;
            panel.update([producerCardModel(makeConnection(futureHealth))]);
            const ageEl = (panel.element as unknown as FakeEl).querySelector('[data-testid="producer-health-age"]');
            expect(ageEl?.hidden).toBe(false);
            expect(ageEl?.textContent).toBe("health just now");
        });
    });

    it("(d) keeps cloneHealth, cloneNode, and cloneBackend snapshots immutable for fusedQ8LmHead and treeDraftVerify", async () => {
        const healthDoc = {
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: ["chat"],
                    runtime: {
                        diagnostics: {
                            fused_q8_lm_head: VALID_PER_PATH_FUSED_Q8,
                            tree_draft_verify: VALID_TREE_DRAFT_VERIFY,
                        },
                    },
                },
            ],
            models: [],
            fused_q8_lm_head: VALID_PER_PATH_FUSED_Q8,
            tree_draft_verify: VALID_TREE_DRAFT_VERIFY,
        };
        const nodeDoc = {
            schema: "sonder.inference.node/1",
            gpus: [],
            backends: healthDoc.backends,
            models: [],
            fused_q8_lm_head: VALID_PER_PATH_FUSED_Q8,
            tree_draft_verify: VALID_TREE_DRAFT_VERIFY,
        };
        const discoveryDoc = {
            schema: "sonder.telemetry.producer/1",
            producer: {
                name: "sonder-inference",
                version: "0.9.0",
                node_id: "node-a",
                instance_id: "inst-1",
                role: "inference",
                synthetic: false,
            },
            event_schema: "sonder.observatory.event/1",
            streams: [{ transport: "sse", url: "/events/sse" }],
            resume: { header: "Last-Event-ID", query: "last_event_id", retained_events: 0, oldest_sequence: 0, next_sequence: 0 },
            auth: { required: false, schemes: ["bearer"] },
            clock: { mono_ns: "host-monotonic" },
            links: {
                health: "/v1/sonder/health",
                node: "/v1/sonder/node",
            },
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
                return new Response(body, {
                    status: 200,
                    headers: { "content-type": "text/event-stream; charset=utf-8" },
                });
            }
            if (url.endsWith("/v1/sonder/health")) {
                return new Response(JSON.stringify(healthDoc), { status: 200, headers: { "Content-Type": "application/json" } });
            }
            if (url.endsWith("/v1/sonder/node")) {
                return new Response(JSON.stringify(nodeDoc), { status: 200, headers: { "Content-Type": "application/json" } });
            }
            return new Response(JSON.stringify(discoveryDoc), { status: 200, headers: { "Content-Type": "application/json" } });
        });
        const manager = new LiveConnectionManager(new SessionStore(), {
            fetch: fakeFetch as unknown as typeof fetch,
        });
        const conn = await manager.add({ url: "http://127.0.0.1:11437" });
        // Allow discovery + health + node microtasks to settle
        for (let i = 0; i < 20; i += 1) {
            await new Promise((r) => setTimeout(r, 10));
            const snap = manager.list()[0];
            if (snap?.health && snap?.node) {
                break;
            }
        }
        const snap1 = manager.list()[0]!;
        expect(snap1.health?.fusedQ8LmHead?.calls).toBe(100);
        expect(snap1.health?.treeDraftVerify?.calls).toBe(25);
        expect(snap1.health?.backends[0]?.runtime?.diagnostics?.fusedQ8LmHead?.calls).toBe(100);
        expect(snap1.health?.backends[0]?.runtime?.diagnostics?.treeDraftVerify?.calls).toBe(25);
        expect(snap1.node?.fusedQ8LmHead?.calls).toBe(100);
        expect(snap1.node?.treeDraftVerify?.calls).toBe(25);
        expect(Object.isFrozen(snap1.health!.fusedQ8LmHead!)).toBe(true);
        expect(Object.isFrozen(snap1.health!.treeDraftVerify!)).toBe(true);
        expect(Object.isFrozen(snap1.health!.backends[0]!.runtime!.diagnostics!.fusedQ8LmHead!)).toBe(true);
        expect(Object.isFrozen(snap1.health!.backends[0]!.runtime!.diagnostics!.treeDraftVerify!)).toBe(true);
        expect(Object.isFrozen(snap1.node!.fusedQ8LmHead!)).toBe(true);
        expect(Object.isFrozen(snap1.node!.treeDraftVerify!)).toBe(true);
        await manager.remove(conn.id);
    });
});
