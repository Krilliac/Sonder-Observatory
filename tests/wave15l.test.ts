import { describe, expect, it, vi } from "vitest";
import tokens from "../design/tokens.json";
import { compareAnalyses, CompareController } from "../src/compare";
import { alignedRowDeltas, ComparisonCursor, hasAlignedMetric } from "../src/compare/compare";
import { analyzeSessionAtImmutable, type AlignMode } from "../src/compare/summary";
import {
    exportSession,
    exportWithConfirmation,
    InvalidExportInputError,
    snapshotExportableSession,
    type DownloadHost,
} from "../src/export";
import { assessExportSensitivity } from "../src/export/sensitivity";
import {
    isCanonicalU64DecimalString,
    isValidPrefixCheckpointFieldValue,
    parseKvRotation,
    parseLastPrefixCheckpointEvent,
    TREE2_BUDGET_SCHEMA,
    TREE2_DRAFT_SCHEMA,
} from "../src/ingest/live/diagnosticsSchemas";
import { parseHealth } from "../src/ingest/live/health";
import type { ProducerConnection } from "../src/ingest/live/manager";
import type { ObservatoryEvent } from "../src/protocol/events";
import {
    formatActiveRequestsSummary,
    projectActiveRequests,
} from "../src/renderer/activeRequests";
import { producerBackendDiagnostics } from "../src/renderer/producersPanel";
import {
    formatThemeContrastDiagnostics,
    ThemeController,
} from "../src/renderer/theme";
import { SessionStore } from "../src/replay/session";

const LOWER_DIGEST = "213a8cbddc4ee007e1c3f35ce2a31b4cab42bd4062f6836d1ddf238fdc0fb5df";
const BUDGET_DIGEST = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const UPPER_DIGEST = "213A8CBDDC4EE007E1C3F35CE2A31B4CAB42BD4062F6836D1DDF238FDC0FB5DF";

function makeEvent(
    seq: number,
    eventType: string,
    attributes: Record<string, unknown> = {},
    extra: Partial<ObservatoryEvent> = {},
): ObservatoryEvent {
    const ms = seq * 10;
    return {
        schema: "sonder.observatory.event/1",
        event_id: `w15l-${seq}`,
        sequence: seq,
        event_type: eventType,
        wall_time: new Date(Date.parse("2026-12-27T00:00:00.000Z") + ms).toISOString(),
        mono_ns: ms * 1_000_000,
        session_id: "w15l-ses",
        producer: { name: "sonder-inference", version: "1.0.0", node_id: "node-a" },
        attributes,
        ...extra,
    };
}

function captureDownload() {
    const blobs: Blob[] = [];
    const host: DownloadHost = {
        createObjectURL(blob: Blob) {
            blobs.push(blob);
            return "blob:w15l";
        },
        revokeObjectURL() {},
        clickDownload() {},
        setTimeout() {},
    };
    return { blobs, options: { desktop: false, host } };
}

function makeConnection(partial: Partial<ProducerConnection>): ProducerConnection {
    return {
        id: "c1",
        url: "http://127.0.0.1:8080/v1/sonder/events",
        streamUrl: "http://127.0.0.1:8080/v1/sonder/events",
        hasToken: false,
        identity: { name: "sonder-inference", version: "1.0.0", node_id: "node-a", role: "inference", instance_id: "inst-1" },
        health: null,
        node: null,
        status: {
            state: "live",
            transport: "sse",
            received: 1,
            appended: 1,
            dropped: 0,
            rejected: 0,
            buffered: 0,
            bufferCapacity: 1024,
            reconnects: 0,
            lastError: null,
            warning: null,
            url: "http://127.0.0.1:8080/v1/sonder/events",
        },
        ...partial,
    } as ProducerConnection;
}

describe("Wave-15L Part A — Daybreak OBS-F01, OBS-F02, OBS-F03", () => {
    it("OBS-F01 rejects accessor getters in both exportSession and exportWithConfirmation with zero Blob writes", async () => {
        for (const mode of ["direct", "confirm"] as const) {
            let reads = 0;
            let confirms = 0;
            const attrs: Record<string, unknown> = {};
            Object.defineProperty(attrs, "token_text", {
                enumerable: true,
                get() {
                    return ++reads === 1 ? null : "SECRET_MARKER_VALUE";
                },
            });
            const dl = captureDownload();
            const input = { events: [makeEvent(1, "model.loaded", attrs)], generatedAt: new Date("2026-12-27T00:00:00Z") };
            await expect(
                mode === "direct"
                    ? exportSession("sobs", input, dl.options)
                    : exportWithConfirmation("sobs", input, async () => {
                          confirms += 1;
                          return true;
                      }, dl.options),
            ).rejects.toBeInstanceOf(InvalidExportInputError);
            expect(dl.blobs).toHaveLength(0);
            expect(confirms).toBe(0);
            expect(reads).toBe(0);
        }
    });

    it("OBS-F01 rejects non-JSON builtins, non-finite numbers, cycles, and excessive depth at snapshot boundary", () => {
        const badValues: unknown[] = [
            new Map([["a", 1]]),
            new Set([1]),
            new Date(1000),
            /abc/,
            new Uint8Array([1, 2, 3]),
            new ArrayBuffer(4),
            () => 1,
            Symbol("x"),
            BigInt(5),
            Number.NaN,
            Number.POSITIVE_INFINITY,
        ];
        for (const bad of badValues) {
            expect(() => snapshotExportableSession([makeEvent(1, "model.loaded", { bad })])).toThrow(InvalidExportInputError);
        }
        const cyclic: Record<string, unknown> = { ok: 1 };
        cyclic.self = cyclic;
        expect(() => snapshotExportableSession([makeEvent(2, "model.loaded", cyclic)])).toThrow(InvalidExportInputError);

        let deep: Record<string, unknown> = {};
        const root = deep;
        for (let i = 0; i < 40; i += 1) {
            const next: Record<string, unknown> = {};
            deep.next = next;
            deep = next;
        }
        expect(() => snapshotExportableSession([makeEvent(3, "model.loaded", root)])).toThrow(InvalidExportInputError);
    });

    it("OBS-F01 snapshots post-confirm and serializes snapshot2 directly with zero second read", async () => {
        const events = [makeEvent(1, "inference.token.generated", { token_text: "initial-text" })];
        const dl = captureDownload();
        let confirms = 0;
        const result = await exportWithConfirmation(
            "sobs",
            { events, generatedAt: new Date("2026-12-27T00:00:00Z") },
            async () => {
                confirms += 1;
                // Replacing with a benign update (no escalation) succeeds and serializes snapshot2.
                events[0] = makeEvent(1, "inference.token.generated", { token_text: "updated-text" });
                return true;
            },
            dl.options,
        );
        expect(confirms).toBe(1);
        expect(result).not.toBeNull();
        expect(dl.blobs).toHaveLength(1);
        const text = await dl.blobs[0]!.text();
        expect(text).toContain("updated-text");
        expect(text).not.toContain("initial-text");
    });

    it("OBS-F01 safely preserves own __proto__ keys inside frozen export snapshot", () => {
        const attrs = JSON.parse('{"__proto__":{"admin":true},"ok":1}') as Record<string, unknown>;
        const snap = snapshotExportableSession([makeEvent(1, "model.loaded", attrs)]);
        const outAttrs = snap[0]!.attributes;
        expect(Object.isFrozen(outAttrs)).toBe(true);
        expect(Object.hasOwn(outAttrs, "__proto__")).toBe(true);
        expect(Object.getPrototypeOf(outAttrs)).toBe(Object.prototype);
        expect(({} as { admin?: boolean }).admin).toBeUndefined();
    });

    it("OBS-F02 rejects non-JSON mutable builtins and accessors at SessionStore.append atomically", () => {
        const store = new SessionStore();
        const cases: Record<string, unknown>[] = [
            { map: new Map([["a", 1]]) },
            { set: new Set([1]) },
            { bytes: new Uint8Array([1]) },
            { date: new Date(1000) },
            { re: /x/ },
            { fn: () => 1 },
            { sym: Symbol("x") },
            { big: BigInt(5) },
        ];
        const getterAttrs: Record<string, unknown> = {};
        Object.defineProperty(getterAttrs, "x", { enumerable: true, get: () => 42 });
        cases.push(getterAttrs);

        for (let i = 0; i < cases.length; i += 1) {
            const valid = makeEvent(100 + i, "model.loaded", { ok: true });
            const invalid = makeEvent(200 + i, "model.loaded", cases[i]!);
            expect(() => store.append([valid, invalid])).toThrow(TypeError);
            expect(store.events).toHaveLength(0);
            expect(store.duplicates).toBe(0);
        }
        // Valid event after rejected batch still appends cleanly (no poisoned `seen` set).
        store.append([makeEvent(100, "model.loaded", { ok: true })]);
        expect(store.events).toHaveLength(1);
    });

    it("OBS-F03 preserves own __proto__ key from JSON.parse without altering clone prototype", () => {
        const store = new SessionStore();
        const attrs = JSON.parse('{"__proto__":{"admin":true},"safe":1}') as Record<string, unknown>;
        store.append([makeEvent(1, "model.loaded", attrs)]);
        const stored = store.events[0]!.attributes;
        expect(Object.isFrozen(stored)).toBe(true);
        expect(Object.hasOwn(stored, "__proto__")).toBe(true);
        expect(Object.getPrototypeOf(stored)).toBe(Object.prototype);
        expect((stored as { admin?: boolean }).admin).toBeUndefined();
        expect(({} as { admin?: boolean }).admin).toBeUndefined();
        expect((stored as { safe: number }).safe).toBe(1);
    });
});

describe("Wave-15L Part B — Incremental Compare dirty-index alignment & cached row-delta templates", () => {
    function buildTrace(count: number, offset = 0): ObservatoryEvent[] {
        const events: ObservatoryEvent[] = [];
        for (let i = 1; i <= count; i += 1) {
            const req = `req-${Math.ceil(i / 4)}`;
            const run = `run-${Math.ceil(i / 12)}`;
            const turn = `t-${Math.ceil(i / 8)}`;
            const mod = i % 4;
            const type = mod === 1 ? "request.started" : mod === 2 ? "inference.prefill.completed" : mod === 3 ? "inference.decode.completed" : "request.completed";
            events.push(
                makeEvent(
                    i + offset,
                    type,
                    mod === 3 ? { output_tokens: 16, latency_ms: 20 + (i % 7) } : { input_tokens: 64 },
                    { request_id: req, run_id: run, turn_id: turn },
                ),
            );
        }
        return events;
    }

    it("maintains exact parity with compareAnalyses across run, request, and turn modes on +2/+80 extensions and rewind", () => {
        const baseA = new SessionStore();
        baseA.append(buildTrace(40));
        const baseB = new SessionStore();
        baseB.append(buildTrace(40));
        const cursor = new ComparisonCursor();

        for (const mode of ["run", "request", "turn"] as AlignMode[]) {
            const a0 = analyzeSessionAtImmutable(baseA.events);
            const b0 = analyzeSessionAtImmutable(baseB.events);
            const c0 = cursor.read(a0, b0, mode);
            const r0 = compareAnalyses(a0, b0, mode);
            expect(c0.alignment).toEqual(r0.alignment);
            expect(c0.rows.map((r) => ({ label: r.label, status: r.status, deltas: alignedRowDeltas(r) }))).toEqual(
                r0.rows.map((r) => ({ label: r.label, status: r.status, deltas: r.deltas })),
            );
            expect(c0.graph).toEqual(r0.graph);
            expect(hasAlignedMetric(c0, "requests")).toBe(true);
        }

        // +2 forward extension
        baseB.append(buildTrace(2, 40));
        const a1 = analyzeSessionAtImmutable(baseA.events);
        const b1 = analyzeSessionAtImmutable(baseB.events);
        const c1 = cursor.read(a1, b1, "request");
        const r1 = compareAnalyses(a1, b1, "request");
        expect(c1.alignment).toEqual(r1.alignment);
        expect(c1.rows.map((r) => ({ label: r.label, status: r.status, deltas: alignedRowDeltas(r) }))).toEqual(
            r1.rows.map((r) => ({ label: r.label, status: r.status, deltas: r.deltas })),
        );

        // +80 forward extension
        baseB.append(buildTrace(80, 42));
        for (const mode of ["run", "request", "turn"] as AlignMode[]) {
            const a2 = analyzeSessionAtImmutable(baseA.events);
            const b2 = analyzeSessionAtImmutable(baseB.events);
            const c2 = cursor.read(a2, b2, mode);
            const r2 = compareAnalyses(a2, b2, mode);
            expect(c2.alignment).toEqual(r2.alignment);
            expect(c2.rows.map((r) => ({ label: r.label, status: r.status, deltas: alignedRowDeltas(r) }))).toEqual(
                r2.rows.map((r) => ({ label: r.label, status: r.status, deltas: r.deltas })),
            );
            expect(c2.graph).toEqual(r2.graph);
        }

        // Caller mutates pair before reading deltas and overrides descriptor on row 0
        c1.alignment.pairs[0]!.b = null;
        expect(hasAlignedMetric(c1, "requests")).toBe(true);
        const customDeltas = [{ key: "requests" as const, label: "x", unit: "count" as const, polarity: "neutral" as const, a: 1, b: 2, delta: 1, relative: 1, verdict: "changed" as const }];
        Object.defineProperty(c1.rows[0]!, "deltas", { value: customDeltas, configurable: true });
        expect(alignedRowDeltas(c1.rows[0]!)).toBe(customDeltas);

        // Rewind via CompareController still produces exact parity
        const ctrl = new CompareController();
        ctrl.setCurrent(baseB.events);
        ctrl.setRecording("a", baseA.events, "base");
        ctrl.setPrefixCount("b", 20);
        const rewound = ctrl.comparison()!;
        const refRewound = compareAnalyses(analyzeSessionAtImmutable(baseA.events), analyzeSessionAtImmutable(baseB.events, 20), "request");
        expect(rewound.alignment).toEqual(refRewound.alignment);
    });
});

describe("Wave-15L Part C — Seams 1, 4, and 7", () => {
    it("Seam 1: retains strict un-trimmed TREE2 digests scoped to cplm and renders TREE2 row beside richgate", () => {
        const health = parseHealth({
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    runtime: {
                        diagnostics: {
                            cplm: {
                                richgate_active: true,
                                richgate_schema: "contextual_richgate_10f_noc3_v1",
                                tree2_draft_active: true,
                                tree2_draft_schema: TREE2_DRAFT_SCHEMA,
                                tree2_draft_sha256: LOWER_DIGEST,
                                tree2_budget_active: true,
                                tree2_budget_schema: TREE2_BUDGET_SCHEMA,
                                tree2_budget_sha256: BUDGET_DIGEST,
                            },
                        },
                    },
                },
            ],
        });
        const cplm = health?.backends[0]?.runtime?.diagnostics?.cplm;
        expect(cplm?.tree2DraftSha256).toBe(LOWER_DIGEST);
        expect(cplm?.tree2BudgetActive).toBe(true);
        expect(cplm?.tree2BudgetSchema).toBe(TREE2_BUDGET_SCHEMA);
        expect(cplm?.tree2BudgetSha256).toBe(BUDGET_DIGEST);

        // Uppercase or padded digests are rejected.
        const badHealth = parseHealth({
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    runtime: {
                        diagnostics: {
                            cplm: {
                                tree2_draft_sha256: ` ${LOWER_DIGEST}`,
                                tree2_budget_sha256: UPPER_DIGEST,
                                tree2_budget_schema: ` ${TREE2_BUDGET_SCHEMA}`,
                            },
                        },
                    },
                },
            ],
        });
        expect(badHealth?.backends[0]?.runtime?.diagnostics?.cplm).toBeUndefined();

        const rows = new Map(producerBackendDiagnostics(makeConnection({ health }))!);
        expect(rows.get("richgate")).toBe("10f_noc3");
        expect(rows.get("TREE2")).toBe("2x16_v1 · budget");
        expect(rows.get("TREE2 digest")).toBe(`${LOWER_DIGEST.slice(0, 12)}…`);

        // Sensitivity: allowed ONLY under parentKey === "cplm"
        const clean = assessExportSensitivity([
            makeEvent(1, "session.started", { text_capture: "none" }),
            makeEvent(2, "backend.metrics.sample", {
                cplm: {
                    tree2_draft_active: true,
                    tree2_draft_schema: TREE2_DRAFT_SCHEMA,
                    tree2_draft_sha256: LOWER_DIGEST,
                    tree2_budget_active: true,
                    tree2_budget_schema: TREE2_BUDGET_SCHEMA,
                    tree2_budget_sha256: BUDGET_DIGEST,
                },
            }),
        ]);
        expect(clean.unrecognizedText ?? false).toBe(false);

        const outOfScope = assessExportSensitivity([
            makeEvent(1, "session.started", { text_capture: "none" }),
            makeEvent(2, "backend.metrics.sample", { tree2_draft_sha256: LOWER_DIGEST }),
        ]);
        expect(outOfScope.unrecognizedText).toBe(true);

        const badDigest = assessExportSensitivity([
            makeEvent(1, "session.started", { text_capture: "none" }),
            makeEvent(2, "backend.metrics.sample", { cplm: { tree2_draft_sha256: UPPER_DIGEST } }),
        ]);
        expect(badDigest.unrecognizedText).toBe(true);
    });

    it("Seam 4: preserves u64 decimal-string prefix checkpoint counters and projects closed kv_rotation", () => {
        expect(isCanonicalU64DecimalString("0")).toBe(true);
        expect(isCanonicalU64DecimalString("9007199254740993")).toBe(true);
        expect(isCanonicalU64DecimalString("18446744073709551615")).toBe(true);
        expect(isCanonicalU64DecimalString("18446744073709551616")).toBe(false);
        expect(isCanonicalU64DecimalString("04")).toBe(false);
        expect(isCanonicalU64DecimalString("+4")).toBe(false);
        expect(isCanonicalU64DecimalString(" 4")).toBe(false);
        const unsafeFloat = Number("9007199254740993");
        expect(isValidPrefixCheckpointFieldValue(unsafeFloat)).toBe(false);
        expect(isValidPrefixCheckpointFieldValue("9007199254740993")).toBe(true);

        const cpPayload = {
            tokens: 128,
            elapsed_ms: 1.5,
            detail: "capture slot_hits=0 host_hits=0 misses=0 captured=3",
            fields: {
                "prefix_checkpoint.checkpoints_planned": 4,
                "prefix_checkpoint.checkpoints_captured": 3,
                "prefix_checkpoint.captured_bytes": "9007199254740993",
                "prefix_checkpoint.slot_hits": 0,
                "prefix_checkpoint.host_hits": 0,
                "prefix_checkpoint.misses": 0,
                "prefix_checkpoint.restored_tokens": 0,
                "prefix_checkpoint.host_puts": 0,
                "prefix_checkpoint.host_evictions": 0,
                "prefix_checkpoint.host_rejected": 0,
                "prefix_checkpoint.host_bytes": 4096,
                "prefix_checkpoint.host_entries": 1,
            },
        };
        const parsedCp = parseLastPrefixCheckpointEvent(cpPayload);
        expect(parsedCp?.fields["prefix_checkpoint.captured_bytes"]).toBe("9007199254740993");

        const kvOk = parseKvRotation({ support: "supported", reason: "supported" });
        const kvUnknown = parseKvRotation({ support: "unknown", reason: "metadata_unavailable" });
        const kvDisabled = parseKvRotation({ support: "unsupported", reason: "disabled_by_env:LLAMA_ATTN_ROT_DISABLE" });
        expect(kvOk?.supported).toBe(true);
        expect(kvUnknown?.supported).toBe(false);
        expect(kvDisabled?.reason).toBe("disabled_by_env:LLAMA_ATTN_ROT_DISABLE");
        expect(parseKvRotation({ support: "supported", reason: "arbitrary_prose" })).toBeNull();

        const health = parseHealth({
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    runtime: {
                        diagnostics: {
                            kv_rotation: { support: "unsupported", reason: "disabled_by_env:LLAMA_ATTN_ROT_DISABLE" },
                            last_prefix_checkpoint_event: cpPayload,
                        },
                    },
                },
            ],
        });
        const rows = new Map(producerBackendDiagnostics(makeConnection({ health }))!);
        expect(rows.get("KV rotation")).toBe("unsupported (disabled_by_env:LLAMA_ATTN_ROT_DISABLE)");
        expect(rows.get("prefix ckpt")).toBe("3/4 captured · 9007199254740993 B · 1.5ms");

        // Sensitivity: exact u64 string passes cleanly; unsafe float number flags unrecognizedText
        const cleanSens = assessExportSensitivity([
            makeEvent(1, "session.started", { text_capture: "none" }),
            makeEvent(2, "backend.prefix_checkpoint", {
                "prefix_checkpoint.captured_bytes": "9007199254740993",
                kv_rotation: { support: "supported", reason: "supported" },
                last_prefix_checkpoint_event: cpPayload,
            }),
        ]);
        expect(cleanSens.unrecognizedText ?? false).toBe(false);

        const unsafeFloatSens = assessExportSensitivity([
            makeEvent(1, "session.started", { text_capture: "none" }),
            makeEvent(2, "backend.prefix_checkpoint", {
                "prefix_checkpoint.captured_bytes": Number("9007199254740993"),
            }),
        ]);
        expect(unsafeFloatSens.unrecognizedText).toBe(true);
    });

    it("Seam 7: recognizes provider_bindings omitted_fallback_count and rejects custom fallback keys", () => {
        const clean = assessExportSensitivity([
            makeEvent(1, "session.started", {
                text_capture: "none",
                provider_bindings: {
                    default_generation_provider: "sonder_inference",
                    tier_providers: { code: "sonder_inference", fast: "local_q8" },
                    fallbacks: { code: ["local_q8"], sonder_inference: ["ollama"] },
                    omitted_fallback_count: 2,
                },
            }),
        ]);
        expect(clean.unrecognizedText ?? false).toBe(false);

        const customFb = assessExportSensitivity([
            makeEvent(1, "session.started", {
                text_capture: "none",
                provider_bindings: {
                    fallbacks: { custom_vendor_xyz: ["local"] },
                },
            }),
        ]);
        expect(customFb.unrecognizedText).toBe(true);

        const badCount = assessExportSensitivity([
            makeEvent(1, "session.started", {
                text_capture: "none",
                provider_bindings: { omitted_fallback_count: -1 },
            }),
        ]);
        expect(badCount.unrecognizedText).toBe(true);
    });

    it("Round-1 BLOCKING #1: rejects extra unknown outer keys and partial fields on last_prefix_checkpoint_event", () => {
        const fullFields: Record<string, number | string> = {
            "prefix_checkpoint.checkpoints_planned": 4,
            "prefix_checkpoint.checkpoints_captured": 3,
            "prefix_checkpoint.captured_bytes": "9007199254740993",
            "prefix_checkpoint.slot_hits": 0,
            "prefix_checkpoint.host_hits": 0,
            "prefix_checkpoint.misses": 0,
            "prefix_checkpoint.restored_tokens": 0,
            "prefix_checkpoint.host_puts": 0,
            "prefix_checkpoint.host_evictions": 0,
            "prefix_checkpoint.host_rejected": 0,
            "prefix_checkpoint.host_bytes": 4096,
            "prefix_checkpoint.host_entries": 1,
        };
        const smuggledSecret = { fields: fullFields, api_key: "sk-live-1234567890abcdefghij" };
        expect(parseLastPrefixCheckpointEvent(smuggledSecret)).toBeNull();
        const secretSens = assessExportSensitivity([
            makeEvent(1, "session.started", { text_capture: "none" }),
            makeEvent(2, "backend.prefix_checkpoint", { last_prefix_checkpoint_event: smuggledSecret }),
        ]);
        expect(secretSens.sensitive).toBe(true);
        expect(secretSens.secrets).toBe(true);
        expect(secretSens.unrecognizedText).toBe(true);

        const smuggledPrompt = { fields: fullFields, prompt: "private user text" };
        expect(parseLastPrefixCheckpointEvent(smuggledPrompt)).toBeNull();
        const promptSens = assessExportSensitivity([
            makeEvent(1, "session.started", { text_capture: "none" }),
            makeEvent(2, "backend.prefix_checkpoint", { last_prefix_checkpoint_event: smuggledPrompt }),
        ]);
        expect(promptSens.fullText).toBe(true);
        expect(promptSens.unrecognizedText).toBe(true);

        const smuggledNote = { fields: fullFields, extra_note: "freeform prose" };
        expect(parseLastPrefixCheckpointEvent(smuggledNote)).toBeNull();
        expect(
            assessExportSensitivity([
                makeEvent(1, "session.started", { text_capture: "none" }),
                makeEvent(2, "backend.prefix_checkpoint", { last_prefix_checkpoint_event: smuggledNote }),
            ]).unrecognizedText,
        ).toBe(true);

        const partialFields = { ...fullFields };
        delete partialFields["prefix_checkpoint.host_entries"];
        expect(parseLastPrefixCheckpointEvent({ fields: partialFields })).toBeNull();
        expect(
            assessExportSensitivity([
                makeEvent(1, "session.started", { text_capture: "none" }),
                makeEvent(2, "backend.prefix_checkpoint", { last_prefix_checkpoint_event: { fields: partialFields } }),
            ]).unrecognizedText,
        ).toBe(true);

        const extraInFields = { ...fullFields, "prefix_checkpoint.unexpected": 1 };
        expect(parseLastPrefixCheckpointEvent({ fields: extraInFields })).toBeNull();
    });

    it("Round-1 BLOCKING #2: accepts all 4 additional SI kv_policy.cpp KV_ROTATION_REASONS in health and sensitivity", () => {
        const extraReasons = [
            { support: "unknown", reason: "model_attn_rot_unknown" },
            { support: "unsupported", reason: "model_attn_rot_disabled" },
            { support: "unknown", reason: "missing_architecture" },
            { support: "unsupported", reason: "head_dim_not_multiple_of_64" },
        ] as const;
        for (const kv of extraReasons) {
            expect(parseKvRotation(kv)?.reason).toBe(kv.reason);
            const health = parseHealth({
                backends: [{ name: "llamacpp", available: true, runtime: { diagnostics: { kv_rotation: kv } } }],
            });
            expect(health?.backends[0]?.runtime?.diagnostics?.kvRotation?.reason).toBe(kv.reason);
            const sens = assessExportSensitivity([
                makeEvent(1, "session.started", { text_capture: "none" }),
                makeEvent(2, "backend.metrics.sample", { kv_rotation: kv }),
            ]);
            expect(sens.unrecognizedText ?? false).toBe(false);
        }
    });

    it("Round-1 Hardening: OBS-F02 validates before duplicate-ID read, OBS-F01 validates outer events & single descriptor read", () => {
        // OBS-F02: duplicate event_id with hostile getter throws BEFORE dedup skips it.
        const store = new SessionStore();
        store.append([makeEvent(1, "model.loaded", { ok: true })]);
        let getterCalled = 0;
        const dupHostile = makeEvent(1, "model.loaded", {});
        Object.defineProperty(dupHostile.attributes, "bad", {
            enumerable: true,
            get() {
                getterCalled += 1;
                return "secret";
            },
        });
        expect(() => store.append([dupHostile])).toThrow(TypeError);
        expect(getterCalled).toBe(0);
        expect(store.duplicates).toBe(0);

        // OBS-F01: outer events array accessor property rejected.
        const arr = [makeEvent(1, "model.loaded", { ok: true })];
        Object.defineProperty(arr, "extra", { enumerable: true, get: () => "boom" });
        expect(() => snapshotExportableSession(arr)).toThrow(InvalidExportInputError);

        // OBS-F01: single descriptor read per property via Proxy counter.
        let descReads = 0;
        const rawEvent = makeEvent(1, "model.loaded", { ok: true });
        const trackedAttrs = new Proxy(rawEvent.attributes, {
            getOwnPropertyDescriptor(target, prop) {
                if (prop === "ok") descReads += 1;
                return Reflect.getOwnPropertyDescriptor(target, prop);
            },
        });
        const snap = snapshotExportableSession([{ ...rawEvent, attributes: trackedAttrs }]);
        expect(snap[0]!.attributes.ok).toBe(true);
        expect(descReads).toBe(1);
    });
});

describe("Wave-15L Part D — Wave-8 Observatory AST orphans", () => {
    it("Rank #4: projects SessionStore.activeRequests scoped by producer, restart generation, cursor, retention, and reset", () => {
        const store = new SessionStore({ maxLiveEvents: 6, maxLiveBytes: 1024 * 1024 });
        store.reset("live", "w15l-active");
        store.append([
            makeEvent(1, "request.started", {}, { request_id: "r1", producer: { name: "p1", version: "1", node_id: "n1" } }),
            makeEvent(2, "request.started", {}, { request_id: "r1", producer: { name: "p2", version: "1", node_id: "n2" } }),
            makeEvent(3, "request.cancelled", {}, { request_id: "r1", producer: { name: "p1", version: "1", node_id: "n1" } }),
            makeEvent(4, "request.started", {}, { request_id: "r1", producer: { name: "p1", version: "1", node_id: "n1" } }),
        ]);

        const full = projectActiveRequests(store, null, store.events.length);
        expect(full.totalActive).toBe(2);
        expect(full.items.map((i) => ({ id: i.requestId, p: i.producer, g: i.restartGeneration }))).toEqual([
            { id: "r1", p: "p2", g: 0 },
            { id: "r1", p: "p1", g: 1 },
        ]);
        expect(formatActiveRequestsSummary(full)).toContain("r1#1 (p1@n1:");

        // Cursor before restart shows only p2@n2 active
        const early = projectActiveRequests(store, 25_000_000, 2);
        expect(early.totalActive).toBe(1);
        expect(early.items[0]?.producer).toBe("p2");

        // Terminal event clears restarted request
        store.append([makeEvent(5, "request.completed", {}, { request_id: "r1", producer: { name: "p1", version: "1", node_id: "n1" } })]);
        const afterDone = projectActiveRequests(store, null, store.events.length);
        expect(afterDone.totalActive).toBe(1);
        expect(afterDone.items[0]?.producer).toBe("p2");

        // Pre-first-event scrub (empty visible window) returns 0 active requests.
        const preStart = projectActiveRequests(store, -1, 0);
        expect(preStart.totalActive).toBe(0);
        expect(preStart.items).toEqual([]);

        // Reset clears everything cleanly
        store.reset("none", "");
        expect(projectActiveRequests(store, null, 0).totalActive).toBe(0);
    });

    it("Rank #8: ThemeController.validateContrast formats failing tokens and handles blocked storage", () => {
        const doc = { documentElement: { dataset: {} as Record<string, string> } } as unknown as Document;
        const win = {
            get localStorage(): Storage {
                throw new Error("blocked");
            },
            matchMedia: () => ({ matches: true, addEventListener: vi.fn() }),
        } as unknown as Window;
        const ctrl = new ThemeController(doc, win, null);
        expect(ctrl.current).toBe("dark");
        const darkReport = ctrl.validateContrast(tokens);
        const darkFmt = formatThemeContrastDiagnostics(darkReport);
        expect(darkFmt.checked).toBeGreaterThan(0);
        expect(darkFmt.ok).toBe(true);

        // Deliberately broken token pair reports failure cleanly
        const broken = structuredClone(tokens) as { color: { text: { $value: string }; background: { $value: string } } };
        broken.color.text.$value = "#101010";
        broken.color.background.$value = "#121212";
        const badFmt = formatThemeContrastDiagnostics(ctrl.validateContrast(broken), 2);
        expect(badFmt.ok).toBe(false);
        expect(badFmt.items.length).toBeLessThanOrEqual(2);
        expect(badFmt.summary).toContain("failed WCAG targets");
    });

    it("Rank #12: ViewTabsController inspects published TopologyPanel.getGraph and discards stale async actions", async () => {
        const { ViewTabsController } = await import("../src/renderer/viewTabs");
        const { ReplayCursor } = await import("../src/replay/controller");
        const origDocument = globalThis.document;
        const fakeStatusEl = { textContent: "", dataset: {} as Record<string, string>, removeAttribute() {} };
        const fakeEl = {
            hidden: false,
            textContent: "",
            dataset: {} as Record<string, string>,
            className: "",
            children: [] as unknown[],
            setAttribute() {},
            getAttribute: () => null,
            removeAttribute() {},
            addEventListener() {},
            append(...args: unknown[]) {
                this.children.push(...args);
            },
            prepend() {},
            replaceChildren() {},
            remove() {},
            contains: () => false,
            querySelectorAll: () => [],
            classList: { toggle() {}, add() {}, remove() {} },
        };
        (globalThis as { document?: unknown }).document = {
            activeElement: null,
            createElement: () => ({ ...fakeEl, dataset: {}, children: [] }),
            createElementNS: () => ({ ...fakeEl, dataset: {}, children: [] }),
            createTextNode: (t: string) => ({ textContent: t }),
            getElementById: () => fakeEl,
        };
        try {
            const store = new SessionStore();
            const cursor = new ReplayCursor([]);
            let follow = true;
            const ctrl = new ViewTabsController([], {
                getStore: () => store,
                getCursor: () => cursor,
                getSelectedId: () => null,
                isFollow: () => follow,
                describeSource: () => "test",
                healthByInstance: () => ({ map: new Map(), levels: new Map(), stamp: "" }),
                setHighlighted() {},
                selectEventById() {},
                selectEvent() {},
                seekTo() {},
                onRender() {},
                onLiveRender() {},
            });
            // Initial null graph handled cleanly.
            expect(ctrl.inspectPublishedTopology()).toBeNull();
            expect(await ctrl.runTopologySnapshotAction(async () => "nope")).toBeNull();

            // Inject a real published graph + selection onto the controller's topology panel double.
            const topology = (ctrl as unknown as {
                topology: { getGraph: () => unknown; getSelection: () => unknown };
                topologySnapshotStatusEl: typeof fakeStatusEl;
            });
            topology.topologySnapshotStatusEl = fakeStatusEl;
            let publishedGraph: { nodes: { id: string }[]; edges: { id: string }[]; unmappedEventIds: string[] } | null = {
                nodes: [{ id: "agent:a" }],
                edges: [{ id: "e1" }],
                unmappedEventIds: ["u1"],
            };
            let publishedSel: { kind: "node"; id: string } | null = { kind: "node", id: "agent:a" };
            topology.topology = {
                getGraph: () => publishedGraph,
                getSelection: () => publishedSel,
            };

            const snap = ctrl.inspectPublishedTopology();
            expect(snap).toEqual({
                generation: store.generation,
                cursorTimeNs: null,
                nodeCount: 1,
                edgeCount: 1,
                unmappedEventCount: 1,
                selectionKey: "node:agent:a",
            });
            expect(fakeStatusEl.textContent).toContain("1 node(s), 1 edge(s)");
            expect(fakeStatusEl.textContent).toContain("sel node:agent:a");

            // Fresh async action resolves.
            expect(await ctrl.runTopologySnapshotAction(async (s) => `${s.nodeCount}:${s.edgeCount}`)).toBe("1:1");

            // Stale async action across cursor change is discarded.
            let resolveStale!: (v: string) => void;
            const stalePromise = ctrl.runTopologySnapshotAction(
                () =>
                    new Promise<string>((res) => {
                        resolveStale = res;
                    }),
            );
            follow = false;
            resolveStale("stale-result");
            expect(await stalePromise).toBeNull();

            // Stale async action across store reset (generation bump) is discarded.
            follow = true;
            let resolveGen!: (v: string) => void;
            const genPromise = ctrl.runTopologySnapshotAction(
                () =>
                    new Promise<string>((res) => {
                        resolveGen = res;
                    }),
            );
            store.reset("live", "next-gen");
            resolveGen("old-gen-result");
            expect(await genPromise).toBeNull();

            // Vanished selection clears selectionKey cleanly.
            publishedSel = null;
            expect(ctrl.inspectPublishedTopology()?.selectionKey).toBeNull();

            // Returning null graph reports unavailable cleanly.
            publishedGraph = null;
            expect(ctrl.inspectPublishedTopology()).toBeNull();
            expect(fakeStatusEl.textContent).toContain("unavailable");
        } finally {
            (globalThis as { document?: unknown }).document = origDocument;
        }
    });

    it("Rank #16: Xray3dPanel synchronizes Map/History controls and History gating from MemoryScene.currentView across refused setView and dispose/remount", async () => {
        const { Xray3dPanel } = await import("../src/xray3d/xray3dPanel");
        const makeNode = () => {
            const attrs = new Map<string, string>();
            return {
                checked: false,
                disabled: false,
                hidden: false,
                dataset: {} as Record<string, string>,
                textContent: "",
                title: "",
                parentElement: null as unknown,
                setAttribute(k: string, v: string) {
                    attrs.set(k, v);
                },
                getAttribute(k: string) {
                    return attrs.get(k) ?? null;
                },
                removeAttribute(k: string) {
                    attrs.delete(k);
                },
                classList: { toggle() {}, add() {}, remove() {} },
                focus() {},
            };
        };
        const mapLabel = makeNode();
        const historyLabel = makeNode();
        const mapInput = makeNode();
        const historyInput = makeNode();
        mapInput.parentElement = mapLabel;
        historyInput.parentElement = historyLabel;
        const viewGroup = makeNode();
        const viewReason = makeNode();
        const viewStatus = makeNode();
        const historyTable = makeNode();
        let sceneView: "map" | "history" = "map";
        let allowSwitch = true;
        const fakeScene = {
            get currentView() {
                return sceneView;
            },
            setView(next: "map" | "history") {
                if (allowSwitch) sceneView = next;
            },
            invalidateLabels() {},
            dispose() {},
        };
        const origDoc = globalThis.document;
        (globalThis as { document?: unknown }).document = { activeElement: null };
        try {
            const panel = Object.create(Xray3dPanel.prototype) as {
                scene: typeof fakeScene | null;
                viewNow: "map" | "history";
                viewChosen: "map" | "history";
                viewStamp: string;
                keyBox: unknown;
                keyStamp: string;
                labelStamp: string;
                viewGroup: typeof viewGroup;
                viewReason: typeof viewReason;
                viewStatus: typeof viewStatus;
                historyTable: typeof historyTable;
                viewInputs: Map<string, typeof mapInput>;
                renderMotionNote: () => void;
                renderView: (disabled: null | "no-samples") => void;
            };
            panel.scene = fakeScene;
            panel.viewNow = "history";
            panel.viewChosen = "history";
            panel.viewStamp = "";
            panel.keyBox = null;
            panel.keyStamp = "";
            panel.labelStamp = "";
            panel.viewGroup = viewGroup;
            panel.viewReason = viewReason;
            panel.viewStatus = viewStatus;
            panel.historyTable = historyTable;
            panel.viewInputs = new Map([
                ["map", mapInput],
                ["history", historyInput],
            ]);
            panel.renderMotionNote = () => {};

            // Refused setView: scene stays "map", panel syncs to scene.currentView ("map") & hides historyTable.
            allowSwitch = false;
            fakeScene.setView("history");
            panel.renderView(null);
            expect(mapInput.checked).toBe(true);
            expect(historyInput.checked).toBe(false);
            expect(viewGroup.dataset.sceneView).toBe("map");
            expect(viewGroup.getAttribute("aria-description")).toBe("Map view active");
            expect(mapLabel.getAttribute("data-active-view")).toBe("true");
            expect(historyLabel.getAttribute("data-active-view")).toBe("false");
            expect(historyTable.hidden).toBe(true);

            // Allowed switch to "history": panel follows scene.currentView ("history").
            allowSwitch = true;
            historyTable.hidden = false;
            fakeScene.setView("history");
            panel.renderView(null);
            expect(mapInput.checked).toBe(false);
            expect(historyInput.checked).toBe(true);
            expect(viewGroup.dataset.sceneView).toBe("history");
            expect(viewGroup.getAttribute("aria-description")).toBe("History view active");
            expect(historyTable.hidden).toBe(false);

            // Dispose resets scene/viewStamp; remounting a fresh "map" scene re-syncs cleanly.
            panel.scene = null;
            panel.viewStamp = "";
            sceneView = "map";
            panel.scene = fakeScene;
            panel.renderView(null);
            expect(mapInput.checked).toBe(true);
            expect(historyInput.checked).toBe(false);
            expect(viewGroup.dataset.sceneView).toBe("map");
            expect(historyTable.hidden).toBe(true);
        } finally {
            (globalThis as { document?: unknown }).document = origDoc;
        }
    });
});
