/**
 * Wave-15Z tests:
 *   1. SI `/v1/models` `sonder.tool_calling_posture` (`mode`, `structured_grammar`)
 *      parsing, strict allowlist validation, prototype-pollution & malformed-type
 *      rejection, Wave-15Y backwards compatibility, and `mergeModelsCatalog`.
 *   2. `cloneModelSummary` (via `cloneHealth`) explicit-`undefined` optional key
 *      omission and deep-clone isolation for `footprint` and `toolCallingPosture`.
 *   3. `LiveController.healthByInstance().stamp` invalidation on posture changes.
 *   4. `ProducersPanel` `"model context"` row rendering and additive
 *      `ProducerDiagnosticsSummaryEntry` / `ObservatoryApp.producerDiagnosticsSummary()`
 *      projections.
 *   5. On-demand invocation of the 4 newly wired exports (`exportSession`,
 *      `derivePrefillDecode`, `buildHistory`, `buildHistoryFresh`) via
 *      `diagnostics-builtin-selfcheck-btn` (preserving exact
 *      `diagnostics-builtin-selfcheck-result` text) plus strict comment-stripped
 *      TypeScript AST verification of `0` `occ <= 1` production exports in `src/`.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { DIAGNOSTIC_CASES } from "../src/diagnostics/fixtures";
import {
    TOOL_CALLING_POSTURE_MODES,
    mergeModelsCatalog,
    parseHealth,
    parseModelsCatalog,
    type HealthModelSummary,
    type ToolCallingPostureMode,
} from "../src/ingest/live/health";
import { cloneHealth, type ProducerConnection } from "../src/ingest/live/manager";
import { ObservatoryApp } from "../src/renderer/app";
import { LiveController } from "../src/renderer/liveController";
import { buildProducerDiagnosticsSummary, producerBackendDiagnostics } from "../src/renderer/producersPanel";
import type { ViewTabsController } from "../src/renderer/viewTabs";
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
        } else if (entry.isFile() && entry.name.endsWith(".ts")) {
            out.push(full);
        }
    }
    return out;
}

describe("Wave-15Z: tool_calling_posture parsing, validation & mergeModelsCatalog", () => {
    it("parses exact SI tool_calling_posture modes and structured_grammar booleans", () => {
        expect(TOOL_CALLING_POSTURE_MODES).toEqual(["backend_native", "server_prompt_injected"]);
        const models = parseModelsCatalog({
            object: "list",
            data: [
                {
                    id: "native-model",
                    sonder: {
                        backend: "llamacpp",
                        configured_ctx: 65_536,
                        fitted_ctx: 65_536,
                        tool_calling_posture: {
                            mode: "backend_native",
                            structured_grammar: true,
                            server_prompt_injected_tools: false,
                        },
                    },
                },
                {
                    id: "prompt-model",
                    sonder: {
                        backend: "llamacpp",
                        tool_calling_posture: {
                            mode: "server_prompt_injected",
                            structured_grammar: false,
                            server_prompt_injected_tools: true,
                        },
                    },
                },
                {
                    id: "no-grammar-bool",
                    sonder: {
                        backend: "ollama",
                        tool_calling_posture: {
                            mode: "backend_native",
                            structured_grammar: "yes",
                        },
                    },
                },
                {
                    id: "legacy-flag-only",
                    sonder: {
                        backend: "llamacpp",
                        tool_calling_posture: {
                            server_prompt_injected_tools: true,
                        },
                    },
                },
            ],
        });

        expect(models).toEqual([
            {
                id: "native-model",
                backend: "llamacpp",
                configuredCtx: 65_536,
                fittedCtx: 65_536,
                promptInjectedToolsReady: false,
                toolCallingPosture: {
                    mode: "backend_native",
                    serverPromptInjectedTools: false,
                    structuredGrammar: true,
                },
            },
            {
                id: "prompt-model",
                backend: "llamacpp",
                promptInjectedToolsReady: true,
                toolCallingPosture: {
                    mode: "server_prompt_injected",
                    serverPromptInjectedTools: true,
                    structuredGrammar: false,
                },
            },
            {
                id: "no-grammar-bool",
                backend: "ollama",
                toolCallingPosture: { mode: "backend_native", structuredGrammar: null },
            },
            {
                id: "legacy-flag-only",
                backend: "llamacpp",
                promptInjectedToolsReady: true,
            },
        ]);
        expect(Object.hasOwn(models[3]!, "toolCallingPosture")).toBe(false);
    });

    it("rejects prototype-inherited, unknown, control-char, and non-string posture modes", () => {
        const inheritedPosture = Object.create({
            mode: "backend_native",
            structured_grammar: true,
        }) as Record<string, unknown>;
        const inheritedGrammar = Object.create({
            structured_grammar: true,
        }) as Record<string, unknown>;
        inheritedGrammar.mode = "server_prompt_injected";
        const inheritedWrapper = Object.create({
            tool_calling_posture: { mode: "backend_native", structured_grammar: true },
        }) as Record<string, unknown>;

        const badModes: unknown[] = [
            "",
            " ",
            "native",
            "disabled",
            "none",
            "backend_native\n",
            " backend_native",
            "BACKEND_NATIVE",
            "__proto__",
            "constructor",
            123,
            true,
            null,
            ["backend_native"],
            { mode: "backend_native" },
        ];

        const models = parseModelsCatalog({
            object: "list",
            data: [
                { id: "inh-posture", backend: "llamacpp", sonder: { tool_calling_posture: inheritedPosture } },
                { id: "inh-grammar", backend: "llamacpp", sonder: { tool_calling_posture: inheritedGrammar } },
                { id: "inh-wrapper", backend: "llamacpp", sonder: inheritedWrapper },
                ...badModes.map((mode, idx) => ({
                    id: `bad-${idx}`,
                    backend: "llamacpp",
                    sonder: { tool_calling_posture: { mode, structured_grammar: true } },
                })),
            ],
        });

        expect(models[0]).toEqual({ id: "inh-posture", backend: "llamacpp" });
        expect(Object.hasOwn(models[0]!, "toolCallingPosture")).toBe(false);
        expect(models[1]).toEqual({
            id: "inh-grammar",
            backend: "llamacpp",
            toolCallingPosture: { mode: "server_prompt_injected", structuredGrammar: null },
        });
        expect(models[2]).toEqual({ id: "inh-wrapper", backend: "llamacpp" });
        for (let i = 0; i < badModes.length; i += 1) {
            expect(Object.hasOwn(models[3 + i]!, "toolCallingPosture")).toBe(false);
        }
    });

    it("merges and deep-clones toolCallingPosture in mergeModelsCatalog", () => {
        const base: HealthModelSummary[] = [
            {
                id: "m1",
                backend: "llamacpp",
                toolCallingPosture: { mode: "backend_native", structuredGrammar: false },
            },
            {
                id: "m2",
                backend: "ollama",
                toolCallingPosture: { mode: "server_prompt_injected", structuredGrammar: true },
            },
        ];
        const catalog: HealthModelSummary[] = [
            {
                id: "m1",
                backend: "llamacpp",
                toolCallingPosture: { mode: "server_prompt_injected", structuredGrammar: true },
            },
            {
                id: "m3",
                backend: "llamacpp",
                toolCallingPosture: { mode: "backend_native", structuredGrammar: null },
            },
        ];

        const merged = mergeModelsCatalog(base, catalog);
        expect(merged).toEqual([
            {
                id: "m1",
                backend: "llamacpp",
                toolCallingPosture: { mode: "server_prompt_injected", structuredGrammar: true },
            },
            {
                id: "m2",
                backend: "ollama",
                toolCallingPosture: { mode: "server_prompt_injected", structuredGrammar: true },
            },
            {
                id: "m3",
                backend: "llamacpp",
                toolCallingPosture: { mode: "backend_native", structuredGrammar: null },
            },
        ]);

        // Deep-clone isolation against catalog and base mutations.
        merged[0]!.toolCallingPosture!.mode = "backend_native";
        merged[1]!.toolCallingPosture!.structuredGrammar = false;
        merged[2]!.toolCallingPosture!.structuredGrammar = true;
        expect(catalog[0]!.toolCallingPosture!.mode).toBe("server_prompt_injected");
        expect(base[1]!.toolCallingPosture!.structuredGrammar).toBe(true);
        expect(catalog[1]!.toolCallingPosture!.structuredGrammar).toBeNull();
    });
});

describe("Wave-15Z: cloneModelSummary explicit-undefined omission & deep-clone isolation", () => {
    it("omits own keys whose optional values are explicitly undefined and clones nested objects", () => {
        const h = parseHealth({ instance_id: "inst-clone", backends: [], models: [] })!;
        const withUndefined = {
            ...h,
            models: [
                {
                    id: "sparse",
                    backend: "llamacpp",
                    footprint: undefined,
                    resident: undefined,
                    contextLength: undefined,
                    configuredCtx: undefined,
                    fittedCtx: undefined,
                    promptInjectedToolsReady: undefined,
                    toolCallingPosture: undefined,
                } as HealthModelSummary,
                {
                    id: "full",
                    backend: "llamacpp",
                    footprint: { ram: 1024, vram: 2048 },
                    resident: true,
                    contextLength: 131_072,
                    configuredCtx: 100_096,
                    fittedCtx: 84_992,
                    promptInjectedToolsReady: false,
                    toolCallingPosture: { mode: "backend_native" as ToolCallingPostureMode, structuredGrammar: true },
                },
            ],
        };

        const cloned = cloneHealth(withUndefined);
        expect(Object.keys(cloned.models[0]!)).toEqual(["id", "backend"]);
        expect(Object.hasOwn(cloned.models[0]!, "configuredCtx")).toBe(false);
        expect(Object.hasOwn(cloned.models[0]!, "toolCallingPosture")).toBe(false);
        expect(cloned.models[0]).toEqual({ id: "sparse", backend: "llamacpp" });

        expect(cloned.models[1]).toEqual(withUndefined.models[1]);
        cloned.models[1]!.footprint!.ram = 99;
        cloned.models[1]!.toolCallingPosture!.mode = "server_prompt_injected";
        cloned.models[1]!.toolCallingPosture!.structuredGrammar = false;
        expect(withUndefined.models[1]!.footprint!.ram).toBe(1024);
        expect(withUndefined.models[1]!.toolCallingPosture).toEqual({
            mode: "backend_native",
            structuredGrammar: true,
        });
    });
});

describe("Wave-15Z: LiveController stamp, ProducersPanel row, and diagnostics summary", () => {
    it("invalidates LiveController.healthByInstance().stamp on toolCallingPosture changes", () => {
        const makeCtrl = (health: ReturnType<typeof parseHealth>): LiveController => {
            const ctrl = Object.create(LiveController.prototype) as LiveController;
            Object.assign(ctrl, { activeConnections: [makeConnection("c1", health, "inst-c1")] });
            return ctrl;
        };

        const noPosture = parseHealth({
            instance_id: "inst-c1",
            backends: [{ name: "llamacpp", available: true, capabilities: ["chat"] }],
            models: [{ id: "orrery", backend: "llamacpp" }],
        });
        const nativeGrammar = parseHealth({
            instance_id: "inst-c1",
            backends: [{ name: "llamacpp", available: true, capabilities: ["chat"] }],
            models: [
                {
                    id: "orrery",
                    backend: "llamacpp",
                    sonder: { tool_calling_posture: { mode: "backend_native", structured_grammar: true } },
                },
            ],
        });
        const nativeNoGrammar = parseHealth({
            instance_id: "inst-c1",
            backends: [{ name: "llamacpp", available: true, capabilities: ["chat"] }],
            models: [
                {
                    id: "orrery",
                    backend: "llamacpp",
                    sonder: { tool_calling_posture: { mode: "backend_native", structured_grammar: false } },
                },
            ],
        });
        const promptInjected = parseHealth({
            instance_id: "inst-c1",
            backends: [{ name: "llamacpp", available: true, capabilities: ["chat"] }],
            models: [
                {
                    id: "orrery",
                    backend: "llamacpp",
                    sonder: { tool_calling_posture: { mode: "server_prompt_injected", structured_grammar: true } },
                },
            ],
        });

        const s0 = makeCtrl(noPosture).healthByInstance().stamp;
        const s1 = makeCtrl(nativeGrammar).healthByInstance().stamp;
        const s2 = makeCtrl(nativeNoGrammar).healthByInstance().stamp;
        const s3 = makeCtrl(promptInjected).healthByInstance().stamp;
        expect(s1).not.toBe(s0);
        expect(s2).not.toBe(s1);
        expect(s3).not.toBe(s2);
    });

    it("renders tool_calling_posture in model context row and projects it additively in diagnostics summary", () => {
        const postureHealth = parseHealth({
            backends: [{ name: "llamacpp", available: true, capabilities: ["chat"] }],
            models: [
                {
                    id: "orrery",
                    backend: "llamacpp",
                    sonder: {
                        configured_ctx: 100_096,
                        fitted_ctx: 84_992,
                        tool_calling_posture: {
                            mode: "server_prompt_injected",
                            structured_grammar: true,
                            server_prompt_injected_tools: true,
                        },
                    },
                },
                {
                    id: "qwen",
                    backend: "llamacpp",
                    sonder: {
                        tool_calling_posture: {
                            mode: "backend_native",
                            structured_grammar: false,
                        },
                    },
                },
                {
                    id: "legacy",
                    backend: "ollama",
                    sonder: {
                        context_length: 16_384,
                        prompt_injected_tools_ready: true,
                    },
                },
            ],
        });
        const conn = makeConnection("c-posture", postureHealth);
        const rows = producerBackendDiagnostics(conn) ?? [];
        const ctxRow = rows.find(([k]) => k === "model context");
        expect(ctxRow?.[1]).toBe(
            "orrery (84,992 fitted / 100,096 configured · tools: server_prompt_injected + grammar), qwen (tools: backend_native (no grammar)), legacy (16,384 ctx · prompt-tools ready)",
        );

        const summary = buildProducerDiagnosticsSummary([conn]);
        expect(summary[0]).toMatchObject({
            id: "c-posture",
            fittedCtx: 84_992,
            configuredCtx: 100_096,
            toolCallingPosture: {
                mode: "server_prompt_injected",
                serverPromptInjectedTools: true,
                structuredGrammar: true,
            },
        });
        // Deep-cloned summary entry.
        summary[0]!.toolCallingPosture!.mode = "backend_native";
        expect(postureHealth!.models[0]!.toolCallingPosture!.mode).toBe("server_prompt_injected");

        const appSummary = makeAppStub([conn]).producerDiagnosticsSummary();
        expect(appSummary[0]?.toolCallingPosture).toEqual({
            mode: "server_prompt_injected",
            serverPromptInjectedTools: true,
            structuredGrammar: true,
        });

        const noPostureHealth = parseHealth({
            backends: [{ name: "llamacpp", available: true, capabilities: [] }],
            models: [{ id: "plain", backend: "llamacpp", configured_ctx: 8192 }],
        });
        const noPostureSummary = buildProducerDiagnosticsSummary([makeConnection("c-plain", noPostureHealth)]);
        expect(Object.hasOwn(noPostureSummary[0]!, "toolCallingPosture")).toBe(false);
    });
});

describe("Wave-15Z: wired exports self-check & comment-stripped AST export audit", () => {
    it("invokes exportSession, derivePrefillDecode, buildHistory, and buildHistoryFresh on-demand", async () => {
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
            expect(diagEl.querySelector('[data-testid="diagnostics-builtin-selfcheck-result"]')).toBeNull();
            expect(diagEl.querySelector('[data-testid="diagnostics-builtin-selfcheck-parity"]')).toBeNull();

            btn!.click();
            await new Promise((r) => setTimeout(r, 80));

            const result = diagEl.querySelector('[data-testid="diagnostics-builtin-selfcheck-result"]');
            expect(result).not.toBeNull();
            expect(result!.dataset.ok).toBe("true");
            expect(result!.textContent).toBe(`Built-in rules: ${DIAGNOSTIC_CASES.length}/${DIAGNOSTIC_CASES.length} verified`);

            const parity = diagEl.querySelector('[data-testid="diagnostics-builtin-selfcheck-parity"]');
            expect(parity).not.toBeNull();
            expect({
                ok: parity!.dataset.ok,
                exportSession: parity!.dataset.exportSession,
                prefillDecode: parity!.dataset.prefillDecode,
                xrayHistory: parity!.dataset.xrayHistory,
            }).toEqual({
                ok: "true",
                exportSession: "true",
                prefillDecode: "true",
                xrayHistory: "true",
            });
        });
    });

    it("leaves 0 occ<=1 production exports in comment-stripped TypeScript AST over src/", () => {
        const srcRoot = path.resolve(process.cwd(), "src");
        const files = listTsFiles(srcRoot);
        const counts = new Map<string, number>();
        const exportsList: Array<[string, string]> = [];
        const expRx = /^\s*export\s+(?:async\s+)?(?:function|const|let|class|interface|type|enum)\s+([A-Za-z_][A-Za-z0-9_]*)/gm;

        for (const f of files) {
            const txt = readFileSync(f, "utf8");
            const sf = ts.createSourceFile(f, txt, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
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

        const allowedTestOrFixture = new Set([
            "dyadicCacheStatsForTest",
            "topologyFixtureEvents",
            "topologyFixtureTime",
            "ollamaPoolFixture",
            "deepSyntheticFixture",
            "tokenRidgeFixture",
        ]);
        const orphans = exportsList
            .filter(([, name]) => !allowedTestOrFixture.has(name) && (counts.get(name) ?? 0) <= 1)
            .map(([rel, name]) => `${rel}:${name}`);

        expect(orphans).toEqual([]);
        expect(counts.get("exportSession")).toBeGreaterThanOrEqual(2);
        expect(counts.get("derivePrefillDecode")).toBeGreaterThanOrEqual(2);
        expect(counts.get("buildHistory")).toBeGreaterThanOrEqual(2);
        expect(counts.get("buildHistoryFresh")).toBeGreaterThanOrEqual(2);
    });
});
