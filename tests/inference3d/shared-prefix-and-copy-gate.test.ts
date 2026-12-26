/**
 * Fast, deterministic unit tests for Wave-7 Task 2A, 2B, and 2C:
 * - Bounded, prototype-pollution-safe validation of shared-prefix Multi-Agent GQA
 *   KV decode coalescing stats and optional `cplm_copy_gate` token attribution
 *   (`NaN`, `±Infinity`, negatives, non-integers, overflows, oversized/invalid
 *   `kv_tile_quant`, inherited prototype keys).
 * - Multi-agent shared-prefix KV savings aggregation (per-`model_id` gauges,
 *   multi-model summation, `kv.pool.configured` reload reset, `model.unload` drop,
 *   per-batch/decode delta accumulation with `MAX_SAFE_INTEGER` clamping,
 *   gauge+delta deduplication, `KVarN-Q8_0` tile mode surfacing, and zero-overhead
 *   absence parity on single-request traces).
 * - `cplm_copy_gate` token inspection (privacy invariant under `text_capture: "off"`,
 *   3D Inference Token probabilities bar + attribution text, entity/ridge state,
 *   and docked Inspector section).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { derivePipeline } from "../../src/inference3d/derive";
import { buildEntityRows, buildRidgeEntityRows, renderSelectionPanel } from "../../src/inference3d/panelEntities";
import { renderCapabilities, renderProbabilities } from "../../src/inference3d/panelViews";
import { chooseTokenRidge } from "../../src/inference3d/tokenRidge";
import { renderInspector } from "../../src/inspector/inspector";
import { SCHEMA_ID, type ObservatoryEvent } from "../../src/protocol/events";
import { validateEvent } from "../../src/protocol/validate";
import {
    MAX_COALESCED_AGENTS,
    MAX_CPLM_SPEC_TAU,
    MAX_SHARED_PREFIX_TOKENS,
    MAX_SUPPORT_TILT_ABS,
    MIN_CPLM_SPEC_TAU,
    SharedPrefixStreamState,
    activeEventSharedPrefix,
    cplmLexCompressionRatio,
    eventCopyGate,
    eventCplmExtendedTelemetry,
    eventCplmTelemetry,
    eventNovelLexAlpha,
    eventSupportTilt,
    fmtCompactBytes,
    formatCopyGateText,
    formatCplmLexFormatText,
    formatDirichletLamBiText,
    formatNovelLexAlphaText,
    formatSharedPrefixReadout,
    formatSpecAlphaText,
    formatSpecTauText,
    formatSupportTiltText,
    readCopyGate,
    readCplmExtendedTelemetry,
    readCplmLexFormat,
    readDirichletLamBi,
    readKvTileQuant,
    readNovelLexAlpha,
    readSharedPrefixReport,
    readSpecAlpha,
    readSpecTau,
    readSupportTilt,
} from "../../src/query/sharedPrefix";

const INSTANCE = "tel-wave7-1";

function ev(
    seq: number,
    type: string,
    attributes: Record<string, unknown> = {},
    opts: { requestId?: string | null; level?: "off" | "metrics" | "standard" | "deep"; modelInstanceId?: string | null } = {},
): ObservatoryEvent {
    return {
        schema: SCHEMA_ID,
        event_id: `${INSTANCE}-${seq}`,
        sequence: seq,
        event_type: type,
        wall_time: new Date(Date.UTC(2026, 11, 25, 18, 0, 0) + seq * 10).toISOString(),
        mono_ns: 10_000_000_000 + seq * 1_000_000,
        session_id: "sess-wave7",
        run_id: "run-wave7",
        request_id: opts.requestId ?? null,
        agent_id: null,
        task_id: null,
        model_instance_id: opts.modelInstanceId ?? "mdl-1",
        device_id: "gpu:0",
        producer: {
            name: "sonder-inference",
            version: "0.3.0",
            node_id: "node1",
            instance_id: INSTANCE,
            role: "inference",
            synthetic: false,
        },
        sampling: { level: opts.level ?? "standard", sampled: true },
        attributes,
    };
}

class FakeNode {
    parentNode: FakeElement | null = null;
    private text = "";

    get textContent(): string {
        return this.text;
    }

    set textContent(value: string) {
        this.text = value;
    }
}

class FakeText extends FakeNode {
    constructor(data: string) {
        super();
        this.textContent = data;
    }
}

class FakeElement extends FakeNode {
    readonly tagName: string;
    readonly childNodes: FakeNode[] = [];
    readonly attrs = new Map<string, string>();

    constructor(tagName: string) {
        super();
        this.tagName = tagName.toUpperCase();
    }

    override get textContent(): string {
        if (this.childNodes.length === 0) {
            return super.textContent;
        }
        return this.childNodes.map((c) => c.textContent).join("");
    }

    override set textContent(value: string) {
        this.childNodes.length = 0;
        super.textContent = value;
    }

    setAttribute(name: string, value: string): void {
        this.attrs.set(name, String(value));
    }

    getAttribute(name: string): string | null {
        return this.attrs.get(name) ?? null;
    }

    addEventListener(): void {}

    append(...items: (FakeNode | string)[]): void {
        for (const item of items) {
            const node = typeof item === "string" ? new FakeText(item) : item;
            node.parentNode = this;
            this.childNodes.push(node);
        }
    }

    replaceChildren(...items: (FakeNode | string)[]): void {
        this.childNodes.length = 0;
        this.append(...items);
    }

    findAll(pred: (el: FakeElement) => boolean): FakeElement[] {
        const out: FakeElement[] = [];
        for (const child of this.childNodes) {
            if (child instanceof FakeElement) {
                if (pred(child)) {
                    out.push(child);
                }
                out.push(...child.findAll(pred));
            }
        }
        return out;
    }

    byTestId(id: string): FakeElement | undefined {
        return this.findAll((el) => el.getAttribute("data-testid") === id)[0];
    }
}

describe("Bounded validation: NaN, Infinity, negatives, overflows, and prototype pollution", () => {
    it("validateEvent rejects NaN and ±Infinity in attributes, nested arrays, and unknown properties", () => {
        for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
            const attrRes = validateEvent(ev(0, "kv.usage", { kv_bytes_saved: bad }));
            expect(attrRes.ok).toBe(false);
            if (!attrRes.ok) {
                expect(attrRes.issues.map((i) => i.message).join(" ")).toContain("number must be finite");
            }

            const nestedRes = validateEvent(ev(1, "inference.token.generated", { meta: [0.5, bad] }));
            expect(nestedRes.ok).toBe(false);

            const unknownTop = validateEvent({ ...ev(2, "kv.usage", {}), extra_metric: bad });
            expect(unknownTop.ok).toBe(false);
        }
        expect(validateEvent(ev(3, "inference.token.generated", { cplm_copy_gate: 0.625 })).ok).toBe(true);
    });

    it("readCopyGate and eventCopyGate clamp tiny FP32 overshoot, normalize -0, and reject out-of-range / non-finite inputs", () => {
        expect(Object.is(readCopyGate(-0), 0)).toBe(true);
        expect(readCopyGate(0)).toBe(0);
        expect(readCopyGate(0.725)).toBe(0.725);
        expect(readCopyGate(1)).toBe(1);
        expect(readCopyGate(1 + 5e-7)).toBe(1);

        for (const invalid of [-1e-7, -1, 1.0001, 2, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "0.5", true, null, undefined, {}]) {
            expect(readCopyGate(invalid), String(invalid)).toBeNull();
        }

        // Ignored on unrelated event types and inherited prototype keys:
        expect(eventCopyGate(ev(0, "kv.usage", { cplm_copy_gate: 0.5 }))).toBeNull();
        const protoPoisoned = Object.create({ cplm_copy_gate: 0.8 }) as Record<string, unknown>;
        expect(eventCopyGate(ev(1, "inference.token.generated", protoPoisoned))).toBeNull();
    });

    it("readKvTileQuant enforces the closed allowlist, normalizes KVarN-Q8_0, and blocks prototype keys & oversized strings", () => {
        expect(readKvTileQuant("KVarN-Q8_0")).toBe("KVarN-Q8_0");
        expect(readKvTileQuant("  kvarn_q8_0 ")).toBe("KVarN-Q8_0");
        expect(readKvTileQuant("kvarn-q4_0")).toBe("KVarN-Q4_0");
        expect(readKvTileQuant("q8_0")).toBe("Q8_0");
        expect(readKvTileQuant("fp16")).toBe("FP16");

        for (const bad of ["", "   ", "KVarN-Q8_0-" + "x".repeat(30), "Q2_UNKNOWN", "__proto__", "constructor", "prototype", "toString", 8, null]) {
            expect(readKvTileQuant(bad), String(bad)).toBeNull();
        }
    });

    it("readSharedPrefixReport enforces upper bounds and ignores non-integers, negatives, and inherited prototype properties", () => {
        expect(
            readSharedPrefixReport({
                coalesced_agents: MAX_COALESCED_AGENTS,
                shared_prefix_tokens: MAX_SHARED_PREFIX_TOKENS,
                kv_bytes_saved: Number.MAX_SAFE_INTEGER,
                coalesced_steps: 12,
                kv_token_reads_saved: 36_864,
                kv_tile_quant: "KVarN-Q8_0",
            }),
        ).toEqual({
            coalescedAgents: MAX_COALESCED_AGENTS,
            sharedPrefixTokens: MAX_SHARED_PREFIX_TOKENS,
            kvBytesSaved: Number.MAX_SAFE_INTEGER,
            coalescedSteps: 12,
            kvTokenReadsSaved: 36_864,
            kvTileQuant: "KVarN-Q8_0",
        });

        // Out-of-bounds, negative, fractional, and non-finite fields all drop to null:
        expect(
            readSharedPrefixReport({
                coalesced_agents: MAX_COALESCED_AGENTS + 1,
                shared_prefix_tokens: MAX_SHARED_PREFIX_TOKENS + 1,
                kv_bytes_saved: Number.MAX_SAFE_INTEGER + 1,
                coalesced_steps: -1,
                kv_token_reads_saved: 3.5,
                kv_tile_quant: "constructor",
            }),
        ).toBeNull();

        expect(
            readSharedPrefixReport({
                coalesced_agents: Number.NaN,
                shared_prefix_tokens: Number.POSITIVE_INFINITY,
                kv_bytes_saved: -1024,
            }),
        ).toBeNull();

        // Inherited properties on prototype chain are never read:
        const inherited = Object.create({
            coalesced_agents: 4,
            shared_prefix_tokens: 1024,
            kv_bytes_saved: 524_288,
            kv_tile_quant: "KVarN-Q8_0",
        }) as Record<string, unknown>;
        expect(readSharedPrefixReport(inherited)).toBeNull();
        expect(activeEventSharedPrefix(ev(0, "kv.usage", inherited))).toBeNull();
    });
});

describe("Shared-Prefix Multi-Agent GQA KV Coalescing aggregation & UI surfacing", () => {
    const savedDocument = globalThis.document;

    beforeEach(() => {
        (globalThis as unknown as { document: unknown }).document = {
            createElement: (tag: string) => new FakeElement(tag),
            createTextNode: (text: string) => new FakeText(text),
            activeElement: null,
        };
    });

    afterEach(() => {
        (globalThis as unknown as { document: unknown }).document = savedDocument;
    });

    it("aggregates multi-agent gauges across models, tracks peaks, resets on reload/unload, and clamps delta sums", () => {
        const state = new SharedPrefixStreamState();
        // Model 1 gauge rises to 6 agents, then settles to 4 agents:
        state.note(
            ev(0, "kv.usage", {
                model_id: 1,
                model: "qwen3-coder",
                coalesced_agents: 6,
                shared_prefix_tokens: 2048,
                kv_bytes_saved: 6 * 1024 * 1024,
                coalesced_steps: 20,
                kv_token_reads_saved: 204_800,
                kv_tile_quant: "KVarN-Q8_0",
            }),
        );
        state.note(
            ev(1, "kv.usage", {
                model_id: 1,
                model: "qwen3-coder",
                coalesced_agents: 4,
                shared_prefix_tokens: 2048,
                kv_bytes_saved: 12 * 1024 * 1024,
                coalesced_steps: 40,
                kv_token_reads_saved: 409_600,
            }),
        );
        // Model 2 adds its own gauge:
        state.note(
            ev(2, "kv.usage", {
                model_id: 2,
                model: "deepseek-r1",
                coalesced_agents: 2,
                shared_prefix_tokens: 1024,
                kv_bytes_saved: 2 * 1024 * 1024,
                coalesced_steps: 10,
            }),
        );
        expect(state.summary()).toEqual({
            coalescedAgents: 6,
            // Simultaneous combined peak: Model 1 peaked at 6, settled to 4, then Model 2 added 2 (4 + 2 = 6):
            peakCoalescedAgents: 6,
            sharedPrefixTokens: 2048,
            kvBytesSaved: 14 * 1024 * 1024,
            coalescedSteps: 50,
            kvTokenReadsSaved: 409_600,
            kvTileQuant: "KVarN-Q8_0",
        });

        // Reloading qwen3-coder under model_id 3 clears model_id 1's stale gauge:
        state.resetModelById({ model_id: 3, model: "qwen3-coder" });
        expect(state.summary()?.kvBytesSaved).toBe(2 * 1024 * 1024);

        // Unloading deepseek-r1 clears model_id 2's gauge -> summary becomes null:
        state.unloadModelByName("deepseek-r1");
        expect(state.summary()).toBeNull();

        // Delta overflow clamp at Number.MAX_SAFE_INTEGER:
        state.note(ev(3, "inference.decode.completed", { fused_decode_agents: 4, kv_bytes_saved: Number.MAX_SAFE_INTEGER - 10 }));
        state.note(ev(4, "inference.decode.completed", { fused_decode_agents: 4, kv_bytes_saved: 100 }));
        expect(state.summary()?.kvBytesSaved).toBe(Number.MAX_SAFE_INTEGER);
    });

    it("surfaces Shared-Prefix Coalescing in KV pool rows, Selection badge, Capabilities pill, and Inspector; stays absent when zero", () => {
        const coalescedEvents: ObservatoryEvent[] = [
            ev(0, "session.created", { model: "qwen3-coder", backend: "llamacpp", text_capture: "off" }),
            ev(1, "kv.pool.configured", { scope: "physical", model_id: 1, model: "qwen3-coder", n_ctx: 8192, type_k: "q8_0", type_v: "q8_0" }),
            ev(2, "request.started", { kind: "generate", prompt_tokens: 2048 }, { requestId: "req-a1" }),
            ev(3, "request.started", { kind: "generate", prompt_tokens: 2048 }, { requestId: "req-a2" }),
            ev(
                4,
                "inference.decode.completed",
                {
                    shared_prefix_decode: {
                        fused_decode_agents: 4,
                        shared_prefix_tokens: 2048,
                        kv_bytes_saved: 8 * 1024 * 1024,
                        fused_decode_steps: 32,
                        kv_token_reads_saved: 196_608,
                        kv_tile_quant: "KVarN-Q8_0",
                    },
                },
                { requestId: "req-a1" },
            ),
            ev(
                5,
                "kv.usage",
                {
                    model_id: 1,
                    model: "qwen3-coder",
                    cells_used: 2304,
                    cells_total: 8192,
                    bytes_used: 18_874_368,
                    bytes_total: 67_108_864,
                    occupancy: 0.28125,
                    coalesced_agents: 4,
                    shared_prefix_tokens: 2048,
                    kv_bytes_saved: 12 * 1024 * 1024,
                    coalesced_steps: 48,
                    kv_token_reads_saved: 294_912,
                    kv_tile_quant: "KVarN-Q8_0",
                },
            ),
        ];

        const model = derivePipeline(coalescedEvents);
        expect(model.kvPools).toHaveLength(1);
        const pool = model.kvPools[0]!;
        expect(pool.sharedPrefix).toEqual({
            coalescedAgents: 4,
            peakCoalescedAgents: 4,
            cumulativeCoalescedAgentSteps: 4,
            sharedPrefixTokens: 2048,
            // Gauge (12 MiB) and earlier step delta (8 MiB) deduplicate via Math.max, never double-counting to 20 MiB:
            kvBytesSaved: 12 * 1024 * 1024,
            coalescedSteps: 48,
            kvTokenReadsSaved: 294_912,
            kvTileQuant: "KVarN-Q8_0",
        });

        const expectedReadout =
            "shared-prefix coalescing: 4 agents · 2048 prefix tokens · 12.00 MiB KV saved · 48 steps · 4 agent-steps · KVarN-Q8_0";
        expect(formatSharedPrefixReadout(pool.sharedPrefix!)).toBe(expectedReadout);
        expect(fmtCompactBytes(12 * 1024 * 1024)).toBe("12.00 MiB");

        const rows = buildEntityRows(model, coalescedEvents, () => "0s");
        const kvRow = rows.get(pool.id)!;
        expect(kvRow.measures).toContain(expectedReadout);
        expect(kvRow.sharedPrefixBadge).toBe(expectedReadout);

        const selEl = new FakeElement("div");
        renderSelectionPanel(selEl as unknown as HTMLElement, pool.id, rows, new Map(coalescedEvents.map((e) => [e.event_id, e])), () => undefined);
        expect(selEl.byTestId("kv-shared-prefix-badge")?.textContent).toBe(expectedReadout);

        const capsEl = new FakeElement("div");
        renderCapabilities(capsEl as unknown as HTMLElement, model);
        expect(capsEl.byTestId("shared-prefix-badge")?.textContent).toBe(expectedReadout);

        const inspRoot = new FakeElement("div");
        inspRoot.replaceChildren(
            ...(renderInspector(coalescedEvents[5], coalescedEvents, {
                relativeTime: () => "+5ms",
                onSelect: () => undefined,
                onClose: () => undefined,
            }) as unknown as FakeNode[]),
        );
        const inspSection = inspRoot.byTestId("shared-prefix-coalescing");
        expect(inspSection).toBeDefined();
        expect(inspSection!.textContent).toContain("KVarN-Q8_0");
        expect(inspSection!.textContent).toContain("12.00 MiB");

        // Single-request trace with 0 coalesced agents and 0 bytes saved keeps sharedPrefix completely absent:
        const singleEvents = [
            ev(0, "session.created", { model: "qwen3-coder", backend: "llamacpp", text_capture: "off" }),
            ev(1, "kv.usage", { model_id: 1, cells_used: 512, cells_total: 8192, coalesced_agents: 0, kv_bytes_saved: 0 }),
        ];
        const singleModel = derivePipeline(singleEvents);
        expect("sharedPrefix" in singleModel.kvPools[0]!).toBe(false);
        const singleCaps = new FakeElement("div");
        renderCapabilities(singleCaps as unknown as HTMLElement, singleModel);
        expect(singleCaps.byTestId("shared-prefix-badge")).toBeUndefined();
    });
});

describe("Optional cplm_copy_gate token attribution & privacy invariants", () => {
    const savedDocument = globalThis.document;

    beforeEach(() => {
        (globalThis as unknown as { document: unknown }).document = {
            createElement: (tag: string) => new FakeElement(tag),
            createTextNode: (text: string) => new FakeText(text),
            activeElement: null,
        };
    });

    afterEach(() => {
        (globalThis as unknown as { document: unknown }).document = savedDocument;
    });

    it("surfaces cplm_copy_gate cleanly with text_capture: off without leaking raw text or token IDs, and hides when absent", () => {
        const events: ObservatoryEvent[] = [
            ev(0, "backend.registered", { backend: "orrery-bifocal", capabilities: ["streaming", "logprobs"] }),
            ev(1, "session.created", { model: "bifocal-cplm-0.8b", backend: "orrery-bifocal", text_capture: "off" }),
            ev(2, "request.started", { kind: "generate", sampler: "backend" }, { requestId: "req-cplm-1" }),
            ev(3, "inference.decode.started", { ttft_ms: 4.2 }, { requestId: "req-cplm-1" }),
            ev(
                4,
                "inference.token.generated",
                {
                    index: 0,
                    unit: "token",
                    count: 1,
                    bytes: 6,
                    probability: 0.812,
                    probability_basis: "post_sampling",
                    cplm_copy_gate: 0.725,
                    // Untrusted text sent while text_capture is "off" MUST be withheld:
                    text: "SECRET_PROMPT_SUBSTRING",
                },
                { requestId: "req-cplm-1" },
            ),
            ev(
                5,
                "inference.sampling.candidates",
                {
                    index: 0,
                    probability_basis: "post_sampling",
                    candidates: [
                        { probability: 0.812, text: "SECRET_PROMPT_SUBSTRING" },
                        { probability: 0.125, text: "OTHER_SECRET" },
                    ],
                },
                { requestId: "req-cplm-1" },
            ),
        ];

        const model = derivePipeline(events);
        expect(model.chunks[0]!.text).toBeNull();
        expect(model.chunks[0]!.textWithheld).toBe(true);
        expect(model.chunks[0]!.cplmCopyGate).toBe(0.725);
        expect(model.tokens[0]!.text).toBeNull();
        expect(model.tokens[0]!.tokenId).toBeNull();
        expect(model.tokens[0]!.cplmCopyGate).toBe(0.725);
        expect(model.tokenRidge[0]!.cplmCopyGate).toBe(0.725);

        const probEl = new FakeElement("div");
        renderProbabilities(probEl as unknown as HTMLElement, model, () => undefined);
        expect(probEl.textContent).not.toContain("SECRET_PROMPT_SUBSTRING");
        expect(probEl.textContent).not.toContain("OTHER_SECRET");
        expect(probEl.byTestId("prob-copy-gate")?.textContent).toContain("0.725");
        expect(probEl.byTestId("prob-copy-gate-detail")?.textContent).toBe(
            "CPLM copy gate 72.5% pointer copy · 27.5% trunk vocab",
        );
        expect(formatCopyGateText(0.725)).toBe("CPLM copy gate 72.5% pointer copy · 27.5% trunk vocab");

        const entityRows = buildEntityRows(model, events, () => "0s");
        const tokRow = [...entityRows.values()].find((r) => r.kind === "token")!;
        expect(tokRow.state).toBe("p 0.812 · post-sampling · copy gate 0.725 (72.5% pointer)");
        expect(tokRow.measures).toBe("2 alternatives");

        const ridgeChoice = chooseTokenRidge(model, null);
        const ridgeRows = buildRidgeEntityRows(ridgeChoice.rows, new Map([[model.requests[0]!.id, "req-cplm-1"]]));
        const ridgeTok = [...ridgeRows.values()][0]!;
        expect(ridgeTok.state).toContain("copy gate 0.725 (72.5% pointer)");

        const inspRoot = new FakeElement("div");
        inspRoot.replaceChildren(
            ...(renderInspector(events[4], events, {
                relativeTime: () => "+4ms",
                onSelect: () => undefined,
                onClose: () => undefined,
            }) as unknown as FakeNode[]),
        );
        const gateSection = inspRoot.byTestId("token-copy-gate");
        expect(gateSection).toBeDefined();
        expect(gateSection!.textContent).toContain("0.725");
        expect(gateSection!.textContent).toContain("72.5% pointer copy · 27.5% trunk vocab");

        // Also supports copy-gate-only token streams where full probability is omitted:
        const gateOnlyModel = derivePipeline([
            ev(0, "session.created", { model: "bifocal-cplm-0.8b", text_capture: "off" }),
            ev(1, "request.started", { kind: "generate" }, { requestId: "req-gate-only" }),
            ev(2, "inference.token.generated", { index: 0, unit: "token", count: 1, cplm_copy_gate: 0.9 }, { requestId: "req-gate-only" }),
        ]);
        const probsPanel = gateOnlyModel.capabilities[0]!.panels.find((p) => p.panel === "probabilities")!;
        expect(probsPanel.status).toBe("available");
        expect(probsPanel.reason).toContain("`cplm_copy_gate`");

        // And completely omitted when cplm_copy_gate is absent:
        const plainEvents = [
            ev(0, "session.created", { model: "qwen3", text_capture: "off" }),
            ev(1, "request.started", { kind: "generate" }, { requestId: "req-plain" }),
            ev(2, "inference.token.generated", { index: 0, unit: "token", count: 1, probability: 0.5 }, { requestId: "req-plain" }),
        ];
        const plainModel = derivePipeline(plainEvents);
        expect("cplmCopyGate" in plainModel.tokens[0]!).toBe(false);
        expect("cplmCopyGate" in plainModel.chunks[0]!).toBe(false);
        const plainProbEl = new FakeElement("div");
        renderProbabilities(plainProbEl as unknown as HTMLElement, plainModel, () => undefined);
        expect(plainProbEl.byTestId("prob-copy-gate")).toBeUndefined();
        expect(plainProbEl.byTestId("prob-copy-gate-detail")).toBeUndefined();
    });

    it("validates and surfaces optional cplm_novel_lex_alpha and cplm_support_tilt alongside cplm_copy_gate in Inspector", () => {
        // readNovelLexAlpha bounds: [0, 1] with tiny FP32 overshoot clamp and -0 normalization:
        expect(Object.is(readNovelLexAlpha(-0), 0)).toBe(true);
        expect(readNovelLexAlpha(0)).toBe(0);
        expect(readNovelLexAlpha(0.35)).toBe(0.35);
        expect(readNovelLexAlpha(1)).toBe(1);
        expect(readNovelLexAlpha(1 + 5e-7)).toBe(1);
        for (const bad of [-1e-7, -0.5, 1.0001, 2, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "0.3", true, null, undefined, {}]) {
            expect(readNovelLexAlpha(bad), String(bad)).toBeNull();
        }

        // readSupportTilt bounds: [-2, 2] with tiny FP32 overshoot clamp and -0 normalization:
        expect(Object.is(readSupportTilt(-0), 0)).toBe(true);
        expect(readSupportTilt(-MAX_SUPPORT_TILT_ABS)).toBe(-2);
        expect(readSupportTilt(-MAX_SUPPORT_TILT_ABS - 5e-7)).toBe(-2);
        expect(readSupportTilt(-0.75)).toBe(-0.75);
        expect(readSupportTilt(0)).toBe(0);
        expect(readSupportTilt(0.75)).toBe(0.75);
        expect(readSupportTilt(MAX_SUPPORT_TILT_ABS)).toBe(2);
        expect(readSupportTilt(MAX_SUPPORT_TILT_ABS + 5e-7)).toBe(2);
        for (const bad of [-2.0001, 2.0001, 3, -5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "0.5", true, null, undefined, {}]) {
            expect(readSupportTilt(bad), String(bad)).toBeNull();
        }

        // Event type gate and prototype-pollution safety:
        expect(eventNovelLexAlpha(ev(0, "kv.usage", { cplm_novel_lex_alpha: 0.4 }))).toBeNull();
        expect(eventSupportTilt(ev(0, "kv.usage", { cplm_support_tilt: 0.4 }))).toBeNull();
        const proto = Object.create({ cplm_copy_gate: 0.5, cplm_novel_lex_alpha: 0.4, cplm_support_tilt: 0.6 }) as Record<string, unknown>;
        expect(eventCplmTelemetry(ev(1, "inference.token.generated", proto))).toBeNull();

        // Plain-language formatting checks:
        expect(formatNovelLexAlphaText(0.35)).toBe("CPLM novel lexical alpha 35.0% lexical memory · 65.0% trunk outside");
        expect(formatSupportTiltText(0)).toBe("CPLM support tilt neutral (1.00× novel-vs-seen odds)");
        expect(formatSupportTiltText(0.5)).toBe("CPLM support tilt +0.500 log-odds (1.65× toward novel tokens)");
        expect(formatSupportTiltText(-0.5)).toBe("CPLM support tilt -0.500 log-odds (1.65× toward seen tokens)");

        // All three present on inference.token.generated:
        const fullEv = ev(
            10,
            "inference.token.generated",
            {
                index: 0,
                unit: "token",
                count: 1,
                probability: 0.78,
                cplm_copy_gate: 0.625,
                cplm_novel_lex_alpha: 0.35,
                cplm_support_tilt: 0.5,
                text: "SECRET_NEVER_SHOWN",
            },
            { requestId: "req-cplm-full" },
        );
        expect(eventCplmTelemetry(fullEv)).toEqual({
            copyGate: 0.625,
            novelLexAlpha: 0.35,
            supportTilt: 0.5,
        });
        const fullRoot = new FakeElement("div");
        fullRoot.replaceChildren(
            ...(renderInspector(fullEv, [fullEv], {
                relativeTime: () => "+10ms",
                onSelect: () => undefined,
                onClose: () => undefined,
            }) as unknown as FakeNode[]),
        );
        const fullSection = fullRoot.byTestId("token-copy-gate")!;
        expect(fullSection).toBeDefined();
        expect(fullSection.textContent).not.toContain("SECRET_NEVER_SHOWN");
        expect(fullSection.byTestId("token-copy-gate-row")?.textContent).toContain("0.625");
        expect(fullSection.byTestId("token-novel-lex-alpha-row")?.textContent).toContain("0.350");
        expect(fullSection.byTestId("token-novel-lex-alpha-row")?.textContent).toContain("35.0% lexical memory");
        expect(fullSection.byTestId("token-support-tilt-row")?.textContent).toContain("+0.500");
        expect(fullSection.byTestId("token-support-tilt-row")?.textContent).toContain("1.65× toward novel tokens");
        const meters = fullSection.findAll((el) => el.getAttribute("role") === "meter");
        expect(meters).toHaveLength(3);
        expect(meters[0]!.getAttribute("aria-label")).toBe("CPLM pointer copy gate percentage");
        expect(meters[0]!.getAttribute("aria-valuemin")).toBe("0");
        expect(meters[0]!.getAttribute("aria-valuemax")).toBe("100");
        expect(meters[0]!.getAttribute("aria-valuenow")).toBe("62.5");
        expect(meters[1]!.getAttribute("aria-label")).toBe("CPLM novel lexical memory blend percentage");
        expect(meters[1]!.getAttribute("aria-valuemin")).toBe("0");
        expect(meters[1]!.getAttribute("aria-valuemax")).toBe("100");
        expect(meters[1]!.getAttribute("aria-valuenow")).toBe("35.0");
        expect(meters[2]!.getAttribute("aria-label")).toBe("CPLM support tilt toward seen (left) or novel (right) tokens");
        expect(meters[2]!.getAttribute("aria-valuemin")).toBe("-2");
        expect(meters[2]!.getAttribute("aria-valuemax")).toBe("2");
        expect(meters[2]!.getAttribute("aria-valuenow")).toBe("0.500");

        // Tiny negative tilt normalizing to -0.000 must display as 0.000 (never -0.000).
        const tinyNegEv = ev(13, "inference.token.generated", { index: 3, unit: "token", count: 1, cplm_support_tilt: -1e-6 });
        const tinyNegRoot = new FakeElement("div");
        tinyNegRoot.replaceChildren(
            ...(renderInspector(tinyNegEv, [tinyNegEv], {
                relativeTime: () => "+13ms",
                onSelect: () => undefined,
                onClose: () => undefined,
            }) as unknown as FakeNode[]),
        );
        expect(tinyNegRoot.byTestId("token-support-tilt-row")?.textContent).not.toContain("-0.000");
        expect(tinyNegRoot.byTestId("token-support-tilt-row")?.findAll((el) => el.getAttribute("role") === "meter")[0]?.getAttribute("aria-valuenow")).toBe("0.000");

        // Partial emission (only cplm_novel_lex_alpha) + negative/invalid sibling ignored cleanly:
        const partialEv = ev(11, "inference.sampling.candidates", {
            index: 1,
            cplm_copy_gate: Number.NaN,
            cplm_novel_lex_alpha: 0.2,
            cplm_support_tilt: 9.9,
        });
        const partialRoot = new FakeElement("div");
        partialRoot.replaceChildren(
            ...(renderInspector(partialEv, [partialEv], {
                relativeTime: () => "+11ms",
                onSelect: () => undefined,
                onClose: () => undefined,
            }) as unknown as FakeNode[]),
        );
        const partialSection = partialRoot.byTestId("token-copy-gate")!;
        expect(partialSection).toBeDefined();
        expect(partialSection.byTestId("token-copy-gate-row")).toBeUndefined();
        expect(partialSection.byTestId("token-novel-lex-alpha-row")?.textContent).toContain("0.200");
        expect(partialSection.byTestId("token-support-tilt-row")).toBeUndefined();

        // Completely absent when none emitted or all out of range:
        const absentEv = ev(12, "inference.token.generated", { index: 2, unit: "token", count: 1, probability: 0.5 });
        const absentRoot = new FakeElement("div");
        absentRoot.replaceChildren(
            ...(renderInspector(absentEv, [absentEv], {
                relativeTime: () => "+12ms",
                onSelect: () => undefined,
                onClose: () => undefined,
            }) as unknown as FakeNode[]),
        );
        expect(absentRoot.byTestId("token-copy-gate")).toBeUndefined();
    });

    it("validates and renders CPLM CSR resident-RAM, Dirichlet lambda_bi, and speculative tau/alpha telemetry", () => {
        // cplm_lex_format strict allowlist:
        expect(readCplmLexFormat("csr_v1")).toBe("csr_v1");
        expect(readCplmLexFormat("csr_u32")).toBe("csr_u32");
        expect(readCplmLexFormat("dense_v1")).toBe("dense_v1");
        expect(readCplmLexFormat("  csr_v1  ")).toBe("csr_v1");
        for (const bad of [
            "csr_v2",
            "CSR_V1",
            "dense_v2",
            "__proto__",
            "constructor",
            "prototype",
            "toString",
            "<script>alert(1)</script>",
            "",
            "   ",
            42,
            null,
            undefined,
            {},
        ]) {
            expect(readCplmLexFormat(bad), String(bad)).toBeNull();
        }

        // cplm_dirichlet_lam_bi strict [0, 1]:
        expect(Object.is(readDirichletLamBi(-0), 0)).toBe(true);
        expect(readDirichletLamBi(0)).toBe(0);
        expect(readDirichletLamBi(0.742)).toBe(0.742);
        expect(readDirichletLamBi(1)).toBe(1);
        for (const bad of [-0.1, -1e-7, 1.000001, 1.01, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "0.742", true, null, undefined]) {
            expect(readDirichletLamBi(bad), String(bad)).toBeNull();
        }

        // cplm_spec_tau strict [1.0, 64.0]:
        expect(readSpecTau(MIN_CPLM_SPEC_TAU)).toBe(1.0);
        expect(readSpecTau(2.82)).toBe(2.82);
        expect(readSpecTau(MAX_CPLM_SPEC_TAU)).toBe(64.0);
        for (const bad of [0.9999, 0, -1, 64.01, 100, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "2.82", null, undefined]) {
            expect(readSpecTau(bad), String(bad)).toBeNull();
        }

        // cplm_spec_alpha strict [0, 1]:
        expect(Object.is(readSpecAlpha(-0), 0)).toBe(true);
        expect(readSpecAlpha(0)).toBe(0);
        expect(readSpecAlpha(0.86)).toBe(0.86);
        expect(readSpecAlpha(1)).toBe(1);
        for (const bad of [-0.1, -1e-7, 1.000001, 1.01, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "0.86", false, null, undefined]) {
            expect(readSpecAlpha(bad), String(bad)).toBeNull();
        }

        // Compression ratio edge cases:
        expect(cplmLexCompressionRatio(6_060_769, 107_437_097)).toBeCloseTo(17.7266, 3);
        expect(cplmLexCompressionRatio(0, 1024)).toBeNull();
        expect(cplmLexCompressionRatio(1024, 0)).toBeNull();
        expect(cplmLexCompressionRatio(2048, 1024)).toBeNull();
        expect(cplmLexCompressionRatio(null, 1024)).toBeNull();
        expect(cplmLexCompressionRatio(1.5, 1024)).toBeNull();
        expect(cplmLexCompressionRatio(1024, Number.MAX_SAFE_INTEGER + 1)).toBeNull();
        expect(cplmLexCompressionRatio(Number.NaN, 1024)).toBeNull();

        // Format helpers (including non-finite direct-call guards):
        expect(formatDirichletLamBiText(0.742)).toBe("74.2% bi / 25.8% uni");
        expect(formatDirichletLamBiText(Number.NaN)).toBe("");
        expect(formatSpecTauText(2.82)).toBe("2.82 tok/fwd");
        expect(formatSpecTauText(Number.POSITIVE_INFINITY)).toBe("");
        expect(formatSpecAlphaText(0.86)).toBe("86.0% accepted");
        expect(formatSpecAlphaText(Number.NEGATIVE_INFINITY)).toBe("");
        expect(
            formatCplmLexFormatText({
                lexFormat: "csr_v1",
                lexResidentBytes: 6_060_769,
                lexDenseBytes: 107_437_097,
                lexCompressionRatio: 107_437_097 / 6_060_769,
            }),
        ).toBe("csr_v1 · 5.78 MiB (17.7x vs 102.46 MiB)");

        // Event-type gating & prototype-pollution resistance:
        expect(eventCplmExtendedTelemetry(ev(0, "kv.usage", { cplm_lex_format: "csr_v1", cplm_dirichlet_lam_bi: 0.5 }))).toBeNull();
        const protoOnly = Object.create({
            cplm_lex_format: "csr_v1",
            cplm_lex_resident_bytes: 5_000_000,
            cplm_lex_dense_bytes: 90_000_000,
            cplm_dirichlet_lam_bi: 0.7,
            cplm_spec_tau: 3.1,
            cplm_spec_alpha: 0.85,
        }) as Record<string, unknown>;
        expect(readCplmExtendedTelemetry(protoOnly)).toBeNull();
        expect(eventCplmExtendedTelemetry(ev(1, "inference.decode.step", protoOnly))).toBeNull();

        // Flat invalid value must NOT silently fall back to nested valid value (fail-closed).
        const shadowEv = ev(2, "inference.decode.step", {
            cplm_dirichlet_lam_bi: 1.01,
            cplm_lex_format: "csr_v99",
            cplm_sidecar: {
                cplm_dirichlet_lam_bi: 0.742,
                cplm_lex_format: "csr_v1",
                cplm_spec_tau: 2.82,
            },
        });
        expect(eventCplmExtendedTelemetry(shadowEv)).toEqual({
            lexFormat: null,
            lexResidentBytes: null,
            lexDenseBytes: null,
            lexCompressionRatio: null,
            dirichletLamBi: null,
            specTau: 2.82,
            specAlpha: null,
        });

        // Full emission nested under `cplm_sidecar` on `inference.decode.step`:
        const residentBytes = 6_060_769;
        const denseBytes = 107_437_097;
        const decodeEv = ev(3, "inference.decode.step", {
            cplm_sidecar: {
                cplm_lex_format: "csr_v1",
                cplm_lex_resident_bytes: residentBytes,
                cplm_lex_dense_bytes: denseBytes,
                cplm_dirichlet_lam_bi: 0.742,
                cplm_spec_tau: 2.82,
                cplm_spec_alpha: 0.86,
            },
        });
        const root = new FakeElement("div");
        root.replaceChildren(
            ...(renderInspector(decodeEv, [decodeEv], {
                relativeTime: () => "+3ms",
                onSelect: () => undefined,
                onClose: () => undefined,
            }) as unknown as FakeNode[]),
        );
        const sec = root.byTestId("cplm-sidecar-telemetry")!;
        expect(sec).toBeDefined();
        expect(root.byTestId("token-copy-gate")).toBeUndefined();
        expect(sec.byTestId("cplm-lex-ram-badge")?.textContent).toBe("csr_v1 · 5.78 MiB (17.7x vs 102.46 MiB)");
        expect(sec.byTestId("cplm-dirichlet-lam-bi-row")?.textContent).toContain("0.742");
        expect(sec.byTestId("cplm-dirichlet-lam-bi-row")?.textContent).toContain("74.2% bi / 25.8% uni");
        expect(sec.byTestId("cplm-spec-tau-row")?.textContent).toContain("2.82 tok/fwd");
        expect(sec.byTestId("cplm-spec-alpha-row")?.textContent).toContain("0.860");
        expect(sec.byTestId("cplm-spec-alpha-row")?.textContent).toContain("86.0% accepted");
        const meters = sec.findAll((el) => el.getAttribute("role") === "meter");
        expect(meters).toHaveLength(4);
        expect(meters[0]!.getAttribute("aria-label")).toBe("CPLM lexical RAM saved percentage");
        expect(meters[1]!.getAttribute("aria-valuenow")).toBe("74.2");
        expect(meters[2]!.getAttribute("aria-valuenow")).toBe("2.82");
        expect(meters[3]!.getAttribute("aria-valuenow")).toBe("86.0");

        // Flat emission on `cplm.sidecar.loaded` with `csr_u32` and invalid overflow bytes ignored:
        const partialEv = ev(4, "cplm.sidecar.loaded", {
            cplm_lex_format: "csr_u32",
            cplm_lex_resident_bytes: Number.MAX_SAFE_INTEGER + 1,
            cplm_lex_dense_bytes: -50,
            cplm_spec_tau: Number.POSITIVE_INFINITY,
            cplm_spec_alpha: -0.1,
            cplm_dirichlet_lam_bi: 0.5,
        });
        const partialRoot = new FakeElement("div");
        partialRoot.replaceChildren(
            ...(renderInspector(partialEv, [partialEv], {
                relativeTime: () => "+4ms",
                onSelect: () => undefined,
                onClose: () => undefined,
            }) as unknown as FakeNode[]),
        );
        const partialSec = partialRoot.byTestId("cplm-sidecar-telemetry")!;
        expect(partialSec.byTestId("cplm-lex-ram-badge")?.textContent).toBe("csr_u32");
        expect(partialSec.byTestId("cplm-dirichlet-lam-bi-row")?.textContent).toContain("50.0% bi / 50.0% uni");
        expect(partialSec.byTestId("cplm-spec-tau-row")).toBeUndefined();
        expect(partialSec.byTestId("cplm-spec-alpha-row")).toBeUndefined();

        // Completely absent when no extended fields exist:
        const plainEv = ev(5, "inference.decode.step", { step: 1 });
        const plainRoot = new FakeElement("div");
        plainRoot.replaceChildren(
            ...(renderInspector(plainEv, [plainEv], {
                relativeTime: () => "+5ms",
                onSelect: () => undefined,
                onClose: () => undefined,
            }) as unknown as FakeNode[]),
        );
        expect(plainRoot.byTestId("cplm-sidecar-telemetry")).toBeUndefined();

        // Token event nested under `cplm`:
        const nestedCplm = ev(6, "inference.token.generated", {
            index: 0,
            unit: "token",
            count: 1,
            cplm: {
                cplm_lex_format: "dense_v1",
                cplm_dirichlet_lam_bi: 0.25,
            },
        });
        expect(eventCplmExtendedTelemetry(nestedCplm)).toEqual({
            lexFormat: "dense_v1",
            lexResidentBytes: null,
            lexDenseBytes: null,
            lexCompressionRatio: null,
            dirichletLamBi: 0.25,
            specTau: null,
            specAlpha: null,
        });

        // Empty `cplm: {}` must NOT hide valid fields under `cplm_sidecar` (per-field fallback).
        const emptyCplmWithSidecar = ev(7, "inference.decode.step", {
            cplm: {},
            cplm_sidecar: {
                cplm_lex_format: "csr_v1",
                cplm_spec_tau: 3.5,
            },
        });
        expect(eventCplmExtendedTelemetry(emptyCplmWithSidecar)).toEqual({
            lexFormat: "csr_v1",
            lexResidentBytes: null,
            lexDenseBytes: null,
            lexCompressionRatio: null,
            dirichletLamBi: null,
            specTau: 3.5,
            specAlpha: null,
        });
    });
});
