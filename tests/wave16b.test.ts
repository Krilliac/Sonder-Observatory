/**
 * Wave-16B tests:
 *   1. Full 5-key SI `/v1/models` `sonder.tool_calling_posture` parsing
 *      (`mode`, `native_tools`, `backend_native_tools`,
 *      `server_prompt_injected_tools`, `structured_grammar`), strict boolean
 *      validation, prototype-pollution immunity (`Object.hasOwn`), and
 *      optional-key omission.
 *   2. Same-`id` `mergeModelsCatalog` null-safety (`toolCallingPosture: null`
 *      without crashing) and full 5-key override + deep-clone isolation.
 *   3. `cloneModelSummary` (via `cloneHealth`) and `cloneToolCallingPosture`
 *      omitting `undefined` / non-boolean optional booleans.
 *   4. `LiveController.healthByInstance().stamp` reactivity on each of the 3
 *      new boolean flags (`nativeTools`, `backendNativeTools`,
 *      `serverPromptInjectedTools`).
 *   5. `ProducersPanel` polish:
 *      - `"1 trip"` vs `"0 trips"` / `"2 trips"` singularization.
 *      - `fmtMsPerTok` overflow guard for `1e308` / `1e306` (both
 *        `concurrentSpecCostGate` and `suffixCost`).
 *      - 5-key posture DOM pill/tooltip rendering & diagnostics summary
 *        projection (preserving Wave-15Z/16A `model context` row text).
 */
import { describe, expect, it } from "vitest";
import {
    cloneToolCallingPosture,
    mergeModelsCatalog,
    parseHealth,
    parseModelsCatalog,
    type HealthModelSummary,
    type HealthModelToolCallingPosture,
} from "../src/ingest/live/health";
import { cloneHealth, type ProducerConnection } from "../src/ingest/live/manager";
import { LiveController } from "../src/renderer/liveController";
import {
    ProducersPanel,
    buildProducerDiagnosticsSummary,
    producerBackendDiagnostics,
    producerCardModel,
} from "../src/renderer/producersPanel";

function makeConnection(
    id: string,
    health: ReturnType<typeof parseHealth>,
    instanceId = `inst-${id}`,
): ProducerConnection {
    return {
        id,
        url: "http://127.0.0.1:19437",
        streamUrl: "http://127.0.0.1:19437/v1/sonder/events",
        label: "inference",
        hasToken: false,
        status: {
            state: "live",
            transport: "sse",
            attempt: 0,
            lastEventId: null,
            lastError: null,
            received: 0,
            appended: 0,
            dropped: 0,
            rejected: 0,
            buffered: 0,
            bufferCapacity: 1024,
            reconnects: 0,
            resumeRequested: false,
            lastMessageAt: null,
        },
        identity: {
            name: "sonder-inference",
            version: "0.9.0",
            node_id: "workstation",
            instance_id: instanceId,
            role: "inference",
            synthetic: true,
        },
        health,
        node: null,
        discovery: null,
    } as unknown as ProducerConnection;
}

function makeFakeEl(tag: string): FakeEl {
    return new FakeEl(tag);
}

class FakeEl {
    readonly tagName: string;
    readonly children: FakeEl[] = [];
    readonly attrs = new Map<string, string>();
    readonly dataset: Record<string, string> = {};
    hidden = false;
    className = "";
    id = "";
    textContentValue = "";
    title = "";
    parentElement: FakeEl | null = null;

    constructor(tag: string) {
        this.tagName = tag.toUpperCase();
    }

    get firstChild(): FakeEl | null {
        return this.children[0] ?? null;
    }

    get textContent(): string {
        if (this.children.length === 0) {
            return this.textContentValue;
        }
        return this.textContentValue + this.children.map((c) => c.textContent).join("");
    }

    set textContent(v: string) {
        this.children.length = 0;
        this.textContentValue = v;
    }

    setAttribute(name: string, value: string): void {
        this.attrs.set(name, value);
        if (name === "class") {
            this.className = value;
        } else if (name === "id") {
            this.id = value;
        } else if (name === "title") {
            this.title = value;
        } else if (name.startsWith("data-")) {
            const camel = name
                .slice(5)
                .replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
            this.dataset[camel] = value;
        }
    }

    getAttribute(name: string): string | null {
        if (name === "title") {
            return this.attrs.get("title") ?? (this.title || null);
        }
        return this.attrs.get(name) ?? null;
    }

    removeAttribute(name: string): void {
        this.attrs.delete(name);
        if (name === "title") {
            this.title = "";
        } else if (name.startsWith("data-")) {
            const camel = name
                .slice(5)
                .replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
            delete this.dataset[camel];
        }
    }

    append(...nodes: Array<FakeEl | string>): void {
        for (const n of nodes) {
            if (typeof n === "string") {
                const textNode = new FakeEl("#text");
                textNode.textContentValue = n;
                textNode.parentElement = this;
                this.children.push(textNode);
            } else {
                n.parentElement = this;
                this.children.push(n);
            }
        }
    }

    appendChild(node: FakeEl): FakeEl {
        node.parentElement = this;
        this.children.push(node);
        return node;
    }

    insertBefore(node: FakeEl, ref: FakeEl | null): FakeEl {
        node.parentElement = this;
        const idx = ref ? this.children.indexOf(ref) : -1;
        if (idx === -1) {
            this.children.push(node);
        } else {
            this.children.splice(idx, 0, node);
        }
        return node;
    }

    replaceChildren(...nodes: Array<FakeEl | string>): void {
        this.children.length = 0;
        this.textContentValue = "";
        this.append(...nodes);
    }

    remove(): void {
        if (this.parentElement) {
            const idx = this.parentElement.children.indexOf(this);
            if (idx >= 0) {
                this.parentElement.children.splice(idx, 1);
            }
            this.parentElement = null;
        }
    }

    contains(target: unknown): boolean {
        if (target === this) {
            return true;
        }
        return this.children.some((c) => c.contains(target));
    }

    addEventListener(): void {}
    removeEventListener(): void {}

    querySelectorAll(selector: string): FakeEl[] {
        const out: FakeEl[] = [];
        const match = (el: FakeEl): boolean => {
            const m = /^\[([a-z0-9-]+)(?:="([^"]*)")?\]$/i.exec(selector);
            if (!m) {
                return false;
            }
            const val = el.attrs.get(m[1]!);
            return m[2] === undefined ? val !== undefined : val === m[2];
        };
        const walk = (el: FakeEl): void => {
            for (const c of el.children) {
                if (match(c)) {
                    out.push(c);
                }
                walk(c);
            }
        };
        walk(this);
        return out;
    }

    querySelector(selector: string): FakeEl | null {
        return this.querySelectorAll(selector)[0] ?? null;
    }
}

function withFakeDom<T>(fn: () => T): T {
    const prevDoc = (globalThis as { document?: unknown }).document;
    const fakeDoc = {
        activeElement: null,
        createElement: (tag: string) => makeFakeEl(tag),
        createTextNode: (text: string) => {
            const el = makeFakeEl("#text");
            el.textContentValue = text;
            return el;
        },
        getElementById: () => null,
    };
    (globalThis as { document?: unknown }).document = fakeDoc;
    try {
        return fn();
    } finally {
        if (prevDoc === undefined) {
            delete (globalThis as { document?: unknown }).document;
        } else {
            (globalThis as { document?: unknown }).document = prevDoc;
        }
    }
}

const VALID_GATE = {
    plain_ms_per_tok_ema: 10.5,
    spec_ms_per_tok_ema: 12.25,
    plain_samples: 15,
    spec_samples: 11,
    regression_trips: 1,
    cooldown_remaining: 3,
    regressed: true,
};

describe("Wave-16B: full 5-key tool_calling_posture parsing & prototype-pollution immunity", () => {
    it("parses all 5 keys strictly and omits absent or non-boolean optional flags", () => {
        const models = parseModelsCatalog({
            object: "list",
            data: [
                {
                    id: "full-5key",
                    sonder: {
                        backend: "llamacpp",
                        tool_calling_posture: {
                            mode: "backend_native",
                            native_tools: true,
                            backend_native_tools: true,
                            server_prompt_injected_tools: false,
                            structured_grammar: true,
                        },
                    },
                },
                {
                    id: "mixed-bad-flags",
                    sonder: {
                        backend: "llamacpp",
                        tool_calling_posture: {
                            mode: "server_prompt_injected",
                            native_tools: "yes",
                            backend_native_tools: 1,
                            server_prompt_injected_tools: null,
                            structured_grammar: false,
                        },
                    },
                },
                {
                    id: "minimal-2key",
                    sonder: {
                        backend: "llamacpp",
                        tool_calling_posture: {
                            mode: "backend_native",
                            structured_grammar: true,
                        },
                    },
                },
            ],
        });

        expect(models[0]?.toolCallingPosture).toEqual({
            mode: "backend_native",
            nativeTools: true,
            backendNativeTools: true,
            serverPromptInjectedTools: false,
            structuredGrammar: true,
        });
        expect(models[1]?.toolCallingPosture).toEqual({
            mode: "server_prompt_injected",
            structuredGrammar: false,
        });
        expect(Object.hasOwn(models[1]!.toolCallingPosture!, "nativeTools")).toBe(false);
        expect(Object.hasOwn(models[1]!.toolCallingPosture!, "backendNativeTools")).toBe(false);
        expect(Object.hasOwn(models[1]!.toolCallingPosture!, "serverPromptInjectedTools")).toBe(false);

        expect(models[2]?.toolCallingPosture).toEqual({
            mode: "backend_native",
            structuredGrammar: true,
        });
        expect(Object.keys(models[2]!.toolCallingPosture!).sort()).toEqual(["mode", "structuredGrammar"]);
    });

    it("ignores prototype-inherited and __proto__-polluted posture boolean flags", () => {
        const proto = Object.prototype as Record<string, unknown>;
        const added = [
            "native_tools",
            "backend_native_tools",
            "server_prompt_injected_tools",
            "structured_grammar",
        ];
        const saved = added.map((k) => [k, Object.getOwnPropertyDescriptor(proto, k)] as const);
        try {
            for (const k of added) {
                Object.defineProperty(proto, k, { value: true, configurable: true, writable: true });
            }
            const rawPosture = JSON.parse(
                '{"mode":"backend_native","__proto__":{"native_tools":true,"backend_native_tools":true,"server_prompt_injected_tools":true}}',
            ) as Record<string, unknown>;
            const models = parseModelsCatalog({
                object: "list",
                data: [{ id: "proto-check", backend: "llamacpp", sonder: { tool_calling_posture: rawPosture } }],
            });
            expect(models[0]?.toolCallingPosture).toEqual({
                mode: "backend_native",
                structuredGrammar: null,
            });
            expect(Object.hasOwn(models[0]!.toolCallingPosture!, "nativeTools")).toBe(false);
            expect(Object.hasOwn(models[0]!.toolCallingPosture!, "backendNativeTools")).toBe(false);
            expect(Object.hasOwn(models[0]!.toolCallingPosture!, "serverPromptInjectedTools")).toBe(false);
            expect(Object.hasOwn(models[0]!, "promptInjectedToolsReady")).toBe(false);
        } finally {
            for (const [k, desc] of saved) {
                if (desc) {
                    Object.defineProperty(proto, k, desc);
                } else {
                    delete proto[k];
                }
            }
        }
    });
});

describe("Wave-16B: same-id mergeModelsCatalog null-safety & cloneModelSummary", () => {
    it("handles same-id toolCallingPosture: null without crashing and clones all 5 keys", () => {
        const fullA: HealthModelToolCallingPosture = {
            mode: "backend_native",
            nativeTools: true,
            backendNativeTools: false,
            serverPromptInjectedTools: false,
            structuredGrammar: true,
        };
        const fullB: HealthModelToolCallingPosture = {
            mode: "server_prompt_injected",
            nativeTools: false,
            backendNativeTools: false,
            serverPromptInjectedTools: true,
            structuredGrammar: false,
        };

        const base = [
            { id: "both-null", backend: "llamacpp", toolCallingPosture: null },
            { id: "base-null-cat-5", backend: "llamacpp", toolCallingPosture: null },
            { id: "base-5-cat-null", backend: "llamacpp", toolCallingPosture: fullA },
            { id: "override-5", backend: "llamacpp", toolCallingPosture: fullA },
        ] as unknown as HealthModelSummary[];
        const cat = [
            { id: "both-null", backend: "llamacpp", toolCallingPosture: null },
            { id: "base-null-cat-5", backend: "llamacpp", toolCallingPosture: fullB },
            { id: "base-5-cat-null", backend: "llamacpp", toolCallingPosture: null },
            { id: "override-5", backend: "llamacpp", toolCallingPosture: fullB },
        ] as unknown as HealthModelSummary[];

        const merged = mergeModelsCatalog(base, cat);
        expect(Object.hasOwn(merged[0]!, "toolCallingPosture")).toBe(false);
        expect(merged[1]!.toolCallingPosture).toEqual(fullB);
        expect(merged[2]!.toolCallingPosture).toEqual(fullA);
        expect(merged[3]!.toolCallingPosture).toEqual(fullB);

        // Deep-clone isolation on all 5 fields.
        merged[1]!.toolCallingPosture!.nativeTools = true;
        merged[2]!.toolCallingPosture!.backendNativeTools = true;
        merged[3]!.toolCallingPosture!.serverPromptInjectedTools = false;
        expect(fullB.nativeTools).toBe(false);
        expect(fullA.backendNativeTools).toBe(false);
        expect(fullB.serverPromptInjectedTools).toBe(true);
    });

    it("omits undefined and runtime non-boolean optional posture fields in cloneModelSummary / cloneToolCallingPosture", () => {
        const sparse = cloneToolCallingPosture({
            mode: "backend_native",
            nativeTools: undefined,
            backendNativeTools: "nope" as unknown as boolean,
            serverPromptInjectedTools: null as unknown as boolean,
            structuredGrammar: true,
        });
        expect(Object.keys(sparse).sort()).toEqual(["mode", "structuredGrammar"]);

        const h = parseHealth({ instance_id: "inst-w16b", backends: [], models: [] })!;
        const withFullAndSparse = {
            ...h,
            models: [
                {
                    id: "sparse",
                    backend: "llamacpp",
                    toolCallingPosture: {
                        mode: "backend_native" as const,
                        nativeTools: undefined,
                        backendNativeTools: undefined,
                        serverPromptInjectedTools: undefined,
                        structuredGrammar: false,
                    },
                },
                {
                    id: "full",
                    backend: "llamacpp",
                    toolCallingPosture: {
                        mode: "server_prompt_injected" as const,
                        nativeTools: false,
                        backendNativeTools: false,
                        serverPromptInjectedTools: true,
                        structuredGrammar: true,
                    },
                },
            ],
        };
        const cloned = cloneHealth(withFullAndSparse);
        expect(Object.keys(cloned.models[0]!.toolCallingPosture!).sort()).toEqual(["mode", "structuredGrammar"]);
        expect(cloned.models[1]!.toolCallingPosture).toEqual({
            mode: "server_prompt_injected",
            nativeTools: false,
            backendNativeTools: false,
            serverPromptInjectedTools: true,
            structuredGrammar: true,
        });
        cloned.models[1]!.toolCallingPosture!.serverPromptInjectedTools = false;
        expect(withFullAndSparse.models[1]!.toolCallingPosture!.serverPromptInjectedTools).toBe(true);
    });
});

describe("Wave-16B: LiveController stamp reactivity on all 3 new posture flags", () => {
    it("changes healthByInstance().stamp on undefined/false/true transitions for each flag", () => {
        const stampFor = (posture: Record<string, unknown>): string => {
            const h = parseHealth({
                instance_id: "inst-flag-stamp",
                backends: [{ name: "llamacpp", available: true, capabilities: ["chat"] }],
                models: [{ id: "qwen", backend: "llamacpp", sonder: { tool_calling_posture: posture } }],
            });
            const ctrl = Object.create(LiveController.prototype) as LiveController;
            Object.assign(ctrl, { activeConnections: [makeConnection("c1", h, "inst-flag-stamp")] });
            return ctrl.healthByInstance().stamp;
        };

        const base = { mode: "backend_native", structured_grammar: true };
        const baseStamp = stampFor(base);
        for (const flag of ["native_tools", "backend_native_tools", "server_prompt_injected_tools"] as const) {
            const falseStamp = stampFor({ ...base, [flag]: false });
            const trueStamp = stampFor({ ...base, [flag]: true });
            expect(falseStamp).not.toBe(baseStamp);
            expect(trueStamp).not.toBe(baseStamp);
            expect(trueStamp).not.toBe(falseStamp);
        }
    });
});

describe("Wave-16B: ProducersPanel polish (1 trip, fmtMs overflow, 5-key posture UI)", () => {
    it("singularizes '1 trip' vs '0 trips' and '2 trips'", () => {
        const rowForTrips = (trips: number): string => {
            const h = parseHealth({
                backends: [
                    {
                        name: "llamacpp",
                        available: true,
                        capabilities: ["speculative"],
                        runtime: { diagnostics: { concurrent_spec_cost_gate: { ...VALID_GATE, regression_trips: trips } } },
                    },
                ],
            });
            const rows = producerBackendDiagnostics(makeConnection("c-trip", h)) ?? [];
            return rows.find(([k]) => k === "spec cost gate")?.[1] ?? "";
        };

        expect(rowForTrips(0)).toContain("· 0 trips ·");
        expect(rowForTrips(1)).toContain("· 1 trip ·");
        expect(rowForTrips(2)).toContain("· 2 trips ·");
    });

    it("guards fmtMsPerTok against 1e308 and 1e306 float overflow in spec cost gate and suffix cost", () => {
        const hugeHealth = parseHealth({
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: ["speculative"],
                    runtime: {
                        diagnostics: {
                            concurrent_spec_cost_gate: {
                                plain_ms_per_tok_ema: 1e308,
                                spec_ms_per_tok_ema: 1e306,
                                plain_samples: 5,
                                spec_samples: 4,
                                regression_trips: 1,
                                cooldown_remaining: 2,
                                regressed: true,
                            },
                            suffix_cost: {
                                baseline_ms_per_tok: 1e308,
                                suffix_ms_per_tok: 1e306,
                                baseline_samples: 3,
                                suffix_samples: 3,
                                regression_count: 1,
                                cost_paused: true,
                            },
                        },
                    },
                },
            ],
        });
        const rows = producerBackendDiagnostics(makeConnection("c-huge", hugeHealth)) ?? [];
        const gateRow = rows.find(([k]) => k === "spec cost gate")?.[1] ?? "";
        const suffixRow = rows.find(([k]) => k === "suffix cost")?.[1] ?? "";

        expect(gateRow).not.toContain("Infinity");
        expect(gateRow).toBe("regressed · plain n/a (n=5) · spec n/a (n=4) · 1 trip · cooldown 2");
        expect(suffixRow).not.toContain("Infinity");
        expect(suffixRow).toBe("1 regress · paused");
    });

    it("renders 5-key posture flag pills & tooltip in ProducersPanel and deep-clones diagnostics summary", () => {
        const h = parseHealth({
            backends: [{ name: "llamacpp", available: true, capabilities: ["chat"] }],
            models: [
                {
                    id: "qwen3-30b",
                    backend: "llamacpp",
                    sonder: {
                        configured_ctx: 65536,
                        fitted_ctx: 32768,
                        tool_calling_posture: {
                            mode: "server_prompt_injected",
                            native_tools: false,
                            backend_native_tools: false,
                            server_prompt_injected_tools: true,
                            structured_grammar: true,
                        },
                    },
                },
            ],
        });
        const conn = makeConnection("c-5key", h);
        const rows = producerBackendDiagnostics(conn) ?? [];
        expect(rows.find(([k]) => k === "model context")?.[1]).toBe(
            "qwen3-30b (32,768 fitted / 65,536 configured · tools: server_prompt_injected + grammar)",
        );

        const summary = buildProducerDiagnosticsSummary([conn]);
        expect(summary[0]?.toolCallingPosture).toEqual({
            mode: "server_prompt_injected",
            nativeTools: false,
            backendNativeTools: false,
            serverPromptInjectedTools: true,
            structuredGrammar: true,
        });
        summary[0]!.toolCallingPosture!.nativeTools = true;
        expect(h!.models[0]!.toolCallingPosture!.nativeTools).toBe(false);

        const cardModel = producerCardModel(conn);
        expect(cardModel.modelToolPostures).toEqual([
            {
                id: "qwen3-30b",
                posture: {
                    mode: "server_prompt_injected",
                    nativeTools: false,
                    backendNativeTools: false,
                    serverPromptInjectedTools: true,
                    structuredGrammar: true,
                },
            },
        ]);

        withFakeDom(() => {
            const panel = new ProducersPanel({
                onDisconnect: () => {},
                onReconnect: () => {},
                onRemove: () => {},
                onEdit: () => {},
            });
            panel.update([cardModel]);
            const fakeRoot = panel.element as unknown as FakeEl;
            const dd = fakeRoot.querySelector('[data-diag="model context"]');
            expect(dd).not.toBeNull();
            expect(dd!.getAttribute("title")).toBe(
                "qwen3-30b: mode=server_prompt_injected, native_tools=false, backend_native_tools=false, server_prompt_injected_tools=true, structured_grammar=true",
            );
            const flags = fakeRoot.querySelectorAll('[data-testid="producer-tool-posture-flag"]');
            expect(flags).toHaveLength(3);
            expect(flags.map((el) => [el.getAttribute("data-flag"), el.getAttribute("data-value"), el.textContent])).toEqual([
                ["native_tools", "false", "native=off"],
                ["backend_native_tools", "false", "backend_native=off"],
                ["server_prompt_injected_tools", "true", "prompt_injected=on"],
            ]);
        });
    });
});
