/**
 * Wave-16C tests:
 *   1. Legacy 14-key and Wave-15U 18-key `batch_planner` payload compatibility.
 *   2. Full additive SI `batch_planner` cost-model (`estimator_base_ms`,
 *      `estimator_ms_per_decode_token`, `estimator_ms_per_kv_ktoken`) and
 *      speculation-transition (`spec_batch_suspends`,
 *      `spec_permanently_disabled` / `spec_permanently_disabled_slots`,
 *      `spec_max_low_concurrency_steps` / `spec_low_concurrency_steps`,
 *      `spec_reactivations` / `spec_reactivation_count`,
 *      `spec_last_suspend_reason` string & uint8 `0..11`) + `last_victim_action`
 *      parsing with `-0 -> +0` normalization and strict `optBool`.
 *   3. Prototype-pollution immunity (`Object.prototype` and `__proto__`).
 *   4. Non-finite, negative, float-for-int, unsafe-integer, and `>= 1e305`
 *      overflow float handling across parser, `ProducersPanel`, and summary.
 *   5. Secret, host-path, URL, control-char, and ANSI-escape rejection in
 *      `scrubDiagnosticReason` (`spec_last_suspend_reason`, `device_health.reason`)
 *      plus `assessExportSensitivity` closed enum/scalar parity in `sensitivity.ts`.
 *   6. Deep-clone isolation & `undefined` optional-field omission across
 *      `cloneBatchPlannerDiagnostics`, `cloneBackend`, `cloneHealth`, and `cloneNode`.
 *   7. `LiveController.healthByInstance().stamp` reactivity on every new field.
 *   8. `ProducersPanel` singular/plural (`"1 suspend"` vs `"N suspends"`,
 *      `"1 reactivation"` vs `"N reactivations"`), structured badges/pills/tooltips,
 *      and `ObservatoryApp.producerDiagnosticsSummary()` projections.
 *   9. Comment-stripped TypeScript AST audit confirming `0` comment-only
 *      exports across all `src/` TypeScript files.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { assessExportSensitivity } from "../src/export/sensitivity";
import {
    PREEMPTION_VICTIM_ACTIONS,
    SPEC_SUSPEND_REASONS,
    readPreemptionVictimAction,
    readSpecSuspendReason,
    scrubDiagnosticReason,
    type SpecSuspendReason,
} from "../src/ingest/live/diagnosticsSchemas";
import {
    cloneBackendPreemptionDiagnostics,
    cloneBatchPlannerDiagnostics,
    parseBackendPreemptionDiagnostics,
    parseBatchPlannerDiagnostics,
    parseDeviceHealthSnapshot,
    parseHealth,
    parseNode,
    type HealthBatchPlannerDiagnostics,
} from "../src/ingest/live/health";
import { cloneBackend, cloneHealth, cloneNode, type ProducerConnection } from "../src/ingest/live/manager";
import type { ObservatoryEvent } from "../src/protocol/events";
import { ObservatoryApp } from "../src/renderer/app";
import { LiveController } from "../src/renderer/liveController";
import {
    ProducersPanel,
    buildProducerDiagnosticsSummary,
    producerBackendDiagnostics,
    producerCardModel,
} from "../src/renderer/producersPanel";
import { SessionStore } from "../src/replay/session";

const LEGACY_PLANNER_RAW = {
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
            received: 1,
            appended: 1,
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
        healthFresh: true,
        node: null,
        discovery: null,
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

function makeEvent(seq: number, eventType: string, attributes: Record<string, unknown>): ObservatoryEvent {
    return {
        schema: "sonder.observatory.event/1",
        event_id: `w16c-ev-${seq}`,
        sequence: seq,
        event_type: eventType,
        wall_time: new Date(Date.parse("2026-12-27T15:00:00.000Z") + seq * 10).toISOString(),
        mono_ns: seq * 10_000_000,
        session_id: "sess-w16c",
        producer: {
            name: "sonder-inference",
            version: "0.9.0",
            node_id: "workstation",
            instance_id: "inst-w16c",
            role: "inference",
            synthetic: true,
        },
        request_id: null,
        model_instance_id: null,
        attributes,
    };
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
        createElement: (tag: string) => new FakeEl(tag),
        createTextNode: (text: string) => {
            const el = new FakeEl("#text");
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

describe("Wave-16C: batch_planner cost-model & speculation-transition parsing", () => {
    it("preserves legacy 14-key and Wave-15U 18-key payloads with zero extra optional keys", () => {
        expect(parseBatchPlannerDiagnostics(null)).toBeNull();
        expect(parseBatchPlannerDiagnostics(undefined)).toBeNull();
        expect(parseBatchPlannerDiagnostics([])).toBeNull();
        expect(parseBatchPlannerDiagnostics("planner")).toBeNull();

        const legacy = parseBatchPlannerDiagnostics(LEGACY_PLANNER_RAW)!;
        expect(legacy).toEqual({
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
        for (const optKey of [
            "estimatorTotalSamples",
            "estimatorDecodeSamples",
            "estimatorMixedSamples",
            "estimatorLastObservedMs",
            "estimatorBaseMs",
            "estimatorMsPerDecodeToken",
            "estimatorMsPerKvKtoken",
            "specBatchSuspends",
            "specPermanentlyDisabled",
            "specPermanentlyDisabledSlots",
            "specLowConcurrencySteps",
            "specReactivationCount",
            "specLastSuspendReason",
        ]) {
            expect(Object.hasOwn(legacy, optKey)).toBe(false);
        }
    });

    it("parses full additive SI C++ struct keys, brief alias keys, uint8 SpecSuspendReason codes, and normalizes -0 to +0", () => {
        expect(SPEC_SUSPEND_REASONS).toHaveLength(12);
        expect(PREEMPTION_VICTIM_ACTIONS).toEqual(["spill", "recompute"]);
        expect(readSpecSuspendReason(0)).toBe("none");
        expect(readSpecSuspendReason(1)).toBe("multi_request_batch");
        expect(readSpecSuspendReason(11)).toBe("history_out_of_sync");
        expect(readSpecSuspendReason("unknown")).toBe("unknown");
        expect(readSpecSuspendReason(12)).toBeNull();
        expect(readSpecSuspendReason(-1)).toBeNull();
        expect(readPreemptionVictimAction("spill")).toBe("spill");
        expect(readPreemptionVictimAction("recompute")).toBe("recompute");
        expect(readPreemptionVictimAction("evict")).toBeNull();

        // 1:1 SI C++ struct member keys + uint8 reason code
        const fromCppStructKeys = parseBatchPlannerDiagnostics({
            ...LEGACY_PLANNER_RAW,
            estimator_total_samples: 42,
            estimator_decode_samples: 30,
            estimator_mixed_samples: 12,
            estimator_last_observed_ms: 14.375,
            estimator_base_ms: 1.25,
            estimator_ms_per_decode_token: 0.75,
            estimator_ms_per_kv_ktoken: 0.5,
            spec_batch_suspends: 3,
            spec_permanently_disabled_slots: 2,
            spec_max_low_concurrency_steps: 7,
            spec_reactivations: 1,
            spec_last_suspend_reason: 10, // kSlotInvalidated
        })!;
        expect(fromCppStructKeys).toMatchObject({
            estimatorTotalSamples: 42,
            estimatorDecodeSamples: 30,
            estimatorMixedSamples: 12,
            estimatorLastObservedMs: 14.375,
            estimatorBaseMs: 1.25,
            estimatorMsPerDecodeToken: 0.75,
            estimatorMsPerKvKtoken: 0.5,
            specBatchSuspends: 3,
            specPermanentlyDisabled: true,
            specPermanentlyDisabledSlots: 2,
            specLowConcurrencySteps: 7,
            specReactivationCount: 1,
            specLastSuspendReason: "slot_invalidated",
        });

        // Brief JSON keys + string reason + -0 normalization
        const fromAliasKeys = parseBatchPlannerDiagnostics({
            planned_steps: -0,
            observed_steps: -0,
            floor_bound_steps: -0,
            starvation_floor_steps: -0,
            min_chunk_floor_steps: -0,
            retry_steps: -0,
            aborted_plans: -0,
            last_predicted_step_ms: -0,
            last_observed_step_ms: -0,
            last_target_itl_ms: -0,
            last_effective_budget: -0,
            last_prefill_budget: -0,
            last_used_cost_estimator: false,
            last_used_fallback_default: true,
            estimator_last_observed_ms: -0,
            estimator_base_ms: -0,
            estimator_ms_per_decode_token: -0,
            estimator_ms_per_kv_ktoken: -0,
            spec_batch_suspends: -0,
            spec_permanently_disabled: false,
            spec_low_concurrency_steps: -0,
            spec_reactivation_count: -0,
            spec_last_suspend_reason: "multi_request_batch",
        })!;
        expect(Object.is(fromAliasKeys.plannedSteps, 0)).toBe(true);
        expect(Object.is(fromAliasKeys.lastPredictedStepMs, 0)).toBe(true);
        expect(Object.is(fromAliasKeys.lastObservedStepMs, 0)).toBe(true);
        expect(Object.is(fromAliasKeys.lastTargetItlMs, 0)).toBe(true);
        expect(Object.is(fromAliasKeys.estimatorLastObservedMs, 0)).toBe(true);
        expect(Object.is(fromAliasKeys.estimatorBaseMs, 0)).toBe(true);
        expect(Object.is(fromAliasKeys.estimatorMsPerDecodeToken, 0)).toBe(true);
        expect(Object.is(fromAliasKeys.estimatorMsPerKvKtoken, 0)).toBe(true);
        expect(Object.is(fromAliasKeys.specBatchSuspends, 0)).toBe(true);
        expect(Object.is(fromAliasKeys.specLowConcurrencySteps, 0)).toBe(true);
        expect(Object.is(fromAliasKeys.specReactivationCount, 0)).toBe(true);
        expect(fromAliasKeys.specPermanentlyDisabled).toBe(false);
        expect(Object.hasOwn(fromAliasKeys, "specPermanentlyDisabledSlots")).toBe(false);
        expect(fromAliasKeys.specLastSuspendReason).toBe("multi_request_batch");

        // u64 safe-integer alias on spec_permanently_disabled (board #5 parity)
        const fromU64PermAlias = parseBatchPlannerDiagnostics({
            ...LEGACY_PLANNER_RAW,
            spec_permanently_disabled: 2,
        })!;
        expect(fromU64PermAlias.specPermanentlyDisabled).toBe(true);
        expect(fromU64PermAlias.specPermanentlyDisabledSlots).toBe(2);

        const fromZeroU64PermAlias = parseBatchPlannerDiagnostics({
            ...LEGACY_PLANNER_RAW,
            spec_permanently_disabled: -0,
        })!;
        expect(fromZeroU64PermAlias.specPermanentlyDisabled).toBe(false);
        expect(Object.is(fromZeroU64PermAlias.specPermanentlyDisabledSlots, 0)).toBe(true);

        // Preemption last_victim_action parsed from batch_planner fallback
        const preemptHealth = parseHealth({
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: [],
                    runtime: {
                        diagnostics: {
                            batch_planner: {
                                ...LEGACY_PLANNER_RAW,
                                active_preemptions: 0,
                                preemption_spills: 1,
                                preemption_recomputes: 0,
                                last_preemption_spill_cost_us: 820,
                                last_preemption_used_spill: null,
                                last_victim_action: "spill",
                            },
                        },
                    },
                },
            ],
        })!;
        expect(preemptHealth.backends[0]?.runtime?.diagnostics?.preemption?.lastVictimAction).toBe("spill");
    });

    it("rejects non-finite, negative, float-for-int, unsafe-int, non-boolean optBool, and mismatched aliases", () => {
        const badBp = parseBatchPlannerDiagnostics({
            ...LEGACY_PLANNER_RAW,
            last_used_cost_estimator: 1,
            last_used_fallback_default: "false",
            estimator_base_ms: Number.NaN,
            estimator_ms_per_decode_token: Number.POSITIVE_INFINITY,
            estimator_ms_per_kv_ktoken: -0.001,
            spec_batch_suspends: 1.5,
            spec_permanently_disabled: "true",
            spec_low_concurrency_steps: -2,
            spec_reactivation_count: Number.MAX_SAFE_INTEGER + 1,
            spec_last_suspend_reason: 99,
        })!;
        expect(badBp.lastUsedCostEstimator).toBeNull();
        expect(badBp.lastUsedFallbackDefault).toBeNull();
        expect(Object.hasOwn(badBp, "estimatorBaseMs")).toBe(false);
        expect(Object.hasOwn(badBp, "estimatorMsPerDecodeToken")).toBe(false);
        expect(Object.hasOwn(badBp, "estimatorMsPerKvKtoken")).toBe(false);
        expect(Object.hasOwn(badBp, "specBatchSuspends")).toBe(false);
        expect(Object.hasOwn(badBp, "specPermanentlyDisabled")).toBe(false);
        expect(Object.hasOwn(badBp, "specLowConcurrencySteps")).toBe(false);
        expect(Object.hasOwn(badBp, "specReactivationCount")).toBe(false);
        expect(Object.hasOwn(badBp, "specLastSuspendReason")).toBe(false);

        // String "true" / "false" rejected by strict optBool, and mismatched alias pairs omitted.
        const mismatchBp = parseBatchPlannerDiagnostics({
            ...LEGACY_PLANNER_RAW,
            spec_permanently_disabled: false,
            spec_permanently_disabled_slots: 2,
            spec_max_low_concurrency_steps: 5,
            spec_low_concurrency_steps: 4,
            spec_reactivations: 3,
            spec_reactivation_count: 2,
        })!;
        expect(Object.hasOwn(mismatchBp, "specPermanentlyDisabled")).toBe(false);
        expect(Object.hasOwn(mismatchBp, "specPermanentlyDisabledSlots")).toBe(false);
        expect(Object.hasOwn(mismatchBp, "specLowConcurrencySteps")).toBe(false);
        expect(Object.hasOwn(mismatchBp, "specReactivationCount")).toBe(false);
    });

    it("is immune to Object.prototype and __proto__ pollution across all Wave-16C keys", () => {
        const proto = Object.prototype as Record<string, unknown>;
        const polluted: Record<string, unknown> = {
            estimator_base_ms: 9.9,
            estimator_ms_per_decode_token: 8.8,
            estimator_ms_per_kv_ktoken: 7.7,
            spec_batch_suspends: 6,
            spec_permanently_disabled: true,
            spec_permanently_disabled_slots: 2,
            spec_max_low_concurrency_steps: 5,
            spec_low_concurrency_steps: 5,
            spec_reactivations: 4,
            spec_reactivation_count: 4,
            spec_last_suspend_reason: "slot_invalidated",
            last_victim_action: "spill",
        };
        const saved = Object.keys(polluted).map((k) => [k, Object.getOwnPropertyDescriptor(proto, k)] as const);
        try {
            for (const [k, v] of Object.entries(polluted)) {
                Object.defineProperty(proto, k, { value: v, configurable: true, writable: true });
            }
            const rawBp = JSON.parse(
                JSON.stringify(LEGACY_PLANNER_RAW).replace(
                    /\}$/,
                    ',"__proto__":{"estimator_base_ms":1.1,"spec_batch_suspends":9,"spec_permanently_disabled":true,"spec_last_suspend_reason":"cancelled"}}',
                ),
            ) as Record<string, unknown>;
            const parsed = parseBatchPlannerDiagnostics(rawBp)!;
            expect(Object.hasOwn(parsed, "estimatorBaseMs")).toBe(false);
            expect(Object.hasOwn(parsed, "estimatorMsPerDecodeToken")).toBe(false);
            expect(Object.hasOwn(parsed, "estimatorMsPerKvKtoken")).toBe(false);
            expect(Object.hasOwn(parsed, "specBatchSuspends")).toBe(false);
            expect(Object.hasOwn(parsed, "specPermanentlyDisabled")).toBe(false);
            expect(Object.hasOwn(parsed, "specPermanentlyDisabledSlots")).toBe(false);
            expect(Object.hasOwn(parsed, "specLowConcurrencySteps")).toBe(false);
            expect(Object.hasOwn(parsed, "specReactivationCount")).toBe(false);
            expect(Object.hasOwn(parsed, "specLastSuspendReason")).toBe(false);
            expect(parseBackendPreemptionDiagnostics({})).toBeNull();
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

describe("Wave-16C: scrubbed reason validation & export sensitivity parity", () => {
    it("accepts safe reason identifiers and rejects non-strings, BiDi overrides, URLs, host paths, control chars, ANSI escapes, and secrets", () => {
        for (const reason of SPEC_SUSPEND_REASONS) {
            const typedReason: SpecSuspendReason = reason;
            expect(scrubDiagnosticReason(typedReason)).toBe(reason);
        }
        expect(scrubDiagnosticReason("  verify_cost_regression  ")).toBe("verify_cost_regression");
        expect(scrubDiagnosticReason(0)).toBeNull();
        expect(scrubDiagnosticReason(1)).toBeNull();

        const unsafeInputs: unknown[] = [
            "",
            "   ",
            "a".repeat(129),
            "https://internal.example.com/v1/sonder/health",
            "http://127.0.0.1:11435/secret",
            "ws://10.77.0.2:9000/events",
            "file:///etc/passwd",
            "//corp-fileserver/weights/model.gguf",
            "D:\\sonder-eco\\models\\qwen3.gguf",
            "C:/Users/admin/.ssh/id_ed25519",
            "\\\\server\\share\\private.bin",
            "/home/server/.ssh/authorized_keys",
            "/etc/shadow",
            "/Users/dev/project/secret.env",
            "~/models/checkpoint.pt",
            "reason\nwith-newline",
            "reason\rwith-cr",
            "reason\u0000null",
            "\u001b[31mansi-red\u001b[0m",
            "\u009b31mc1-csi",
            "spoof\u202eevil",
            "isolate\u2066hidden\u2069",
            "Bearer sk-live-abcdefghijklmnopqrstuvwx",
            "sk-proj-1234567890abcdefghijklmnopqrstuv",
            "ghp_1234567890abcdefghijklmnopqrstuv",
            "github_pat_1234567890abcdefghijklmnopqrstuv",
            "glpat-1234567890abcdefghijklmnopqrstuv",
            "AKIA1234567890ABCDEF",
            "api_key=super_secret_token_value",
            "token=my_secret_session_token",
            "token:my_secret_session_token",
            "password:mysecretpassword",
        ];
        for (const unsafe of unsafeInputs) {
            expect(scrubDiagnosticReason(unsafe)).toBeNull();
            const bp = parseBatchPlannerDiagnostics({
                ...LEGACY_PLANNER_RAW,
                spec_last_suspend_reason: unsafe,
            })!;
            expect(Object.hasOwn(bp, "specLastSuspendReason")).toBe(false);
        }

        // device_health.reason is strictly string-only (rejects numeric 0..11 codes) and scrubs unsafe strings.
        expect(
            parseDeviceHealthSnapshot({
                device: "Vulkan0",
                healthy: false,
                fault_count: 1,
                reason: 1,
            })?.reason,
        ).toBeNull();
        expect(
            parseDeviceHealthSnapshot({
                device: "Vulkan0",
                healthy: false,
                fault_count: 1,
                reason: "D:\\models\\secret.gguf",
            })?.reason,
        ).toBeNull();
        expect(
            parseDeviceHealthSnapshot({
                device: "Vulkan0",
                healthy: false,
                fault_count: 1,
                reason: "device_lost",
            })?.reason,
        ).toBe("device_lost");
    });

    it("enforces closed batch_planner enum/scalar rules in assessExportSensitivity under text_capture=none", () => {
        const decl = makeEvent(0, "session.started", { text_capture: "none" });
        const valid = makeEvent(1, "inference.decode.completed", {
            batch_planner: {
                estimator_base_ms: 1.25,
                estimator_ms_per_decode_token: 0.75,
                estimator_ms_per_kv_ktoken: 0.5,
                spec_batch_suspends: 2,
                spec_permanently_disabled: false,
                spec_low_concurrency_steps: 4,
                spec_reactivation_count: 1,
                spec_last_suspend_reason: "multi_request_batch",
                last_victim_action: "spill",
            },
        });
        expect(assessExportSensitivity([decl, valid]).sensitive).toBe(false);

        const validCodeAndNull = makeEvent(2, "inference.decode.completed", {
            batch_planner: {
                spec_permanently_disabled: 2,
                spec_last_suspend_reason: "unknown",
                last_victim_action: null,
            },
        });
        expect(assessExportSensitivity([decl, validCodeAndNull]).sensitive).toBe(false);

        const invalidCases: Array<Record<string, unknown>> = [
            { spec_last_suspend_reason: "multi_request_batch" }, // wrong parent
            { batch_planner: { spec_last_suspend_reason: " multi_request_batch " } }, // padded
            { batch_planner: { spec_last_suspend_reason: "free form prose explanation" } }, // non-enum prose
            { batch_planner: { spec_last_suspend_reason: ["multi_request_batch"] } }, // array
            { batch_planner: { spec_last_suspend_reason: 99 } }, // out-of-range code
            { batch_planner: { spec_permanently_disabled: "false" } }, // non-boolean
            { last_victim_action: "spill" }, // wrong parent
            { batch_planner: { last_victim_action: "evict" } }, // non-enum
            { batch_planner: { last_victim_action: ["spill"] } }, // array
        ];
        for (const attrs of invalidCases) {
            const res = assessExportSensitivity([decl, makeEvent(3, "inference.decode.completed", attrs)]);
            expect(res.sensitive).toBe(true);
            expect(res.unrecognizedText).toBe(true);
        }
    });
});

describe("Wave-16C: deep-clone isolation & LiveController stamp reactivity", () => {
    it("deep-clones all Wave-16C fields and omits undefined/invalid optional keys in cloneBackend/cloneHealth/cloneNode", () => {
        const sparseInput: HealthBatchPlannerDiagnostics = {
            ...parseBatchPlannerDiagnostics(LEGACY_PLANNER_RAW)!,
            estimatorBaseMs: undefined,
            estimatorMsPerDecodeToken: Number.NaN,
            estimatorMsPerKvKtoken: -1,
            specBatchSuspends: undefined,
            specPermanentlyDisabled: "nope" as unknown as boolean,
            specPermanentlyDisabledSlots: undefined,
            specLowConcurrencySteps: undefined,
            specReactivationCount: undefined,
            specLastSuspendReason: undefined,
        };
        const sparse = cloneBatchPlannerDiagnostics(sparseInput);
        expect(Object.hasOwn(sparse, "estimatorBaseMs")).toBe(false);
        expect(Object.hasOwn(sparse, "estimatorMsPerDecodeToken")).toBe(false);
        expect(Object.hasOwn(sparse, "estimatorMsPerKvKtoken")).toBe(false);
        expect(Object.hasOwn(sparse, "specBatchSuspends")).toBe(false);
        expect(Object.hasOwn(sparse, "specPermanentlyDisabled")).toBe(false);
        expect(Object.hasOwn(sparse, "specPermanentlyDisabledSlots")).toBe(false);
        expect(Object.hasOwn(sparse, "specLowConcurrencySteps")).toBe(false);
        expect(Object.hasOwn(sparse, "specReactivationCount")).toBe(false);
        expect(Object.hasOwn(sparse, "specLastSuspendReason")).toBe(false);

        const preemptSparse = cloneBackendPreemptionDiagnostics({
            activePreemptions: 0,
            preemptionSpills: 1,
            preemptionRecomputes: 0,
            completedPreemptions: undefined,
            preemptionBudgetExceeded: 0,
            preemptionRequeueLimitHits: 0,
            preemptionProtectedBypasses: 0,
            lastPreemptionRecomputeCostUs: null,
            lastPreemptionSpillCostUs: 500,
            lastPreemptionUsedSpill: true,
            lastVictimAction: undefined,
        });
        expect(Object.hasOwn(preemptSparse, "completedPreemptions")).toBe(false);
        expect(Object.hasOwn(preemptSparse, "lastVictimAction")).toBe(false);

        const rawBackend = {
            name: "llamacpp",
            available: true,
            capabilities: ["speculative"],
            runtime: {
                diagnostics: {
                    batch_planner: {
                        ...LEGACY_PLANNER_RAW,
                        estimator_base_ms: 1.5,
                        estimator_ms_per_decode_token: 0.85,
                        estimator_ms_per_kv_ktoken: 0.35,
                        spec_batch_suspends: 2,
                        spec_permanently_disabled: false,
                        spec_permanently_disabled_slots: 0,
                        spec_max_low_concurrency_steps: 4,
                        spec_reactivations: 2,
                        spec_last_suspend_reason: "pending_request",
                        active_preemptions: 0,
                        preemption_spills: 1,
                        last_victim_action: "spill",
                    },
                },
            },
        };
        const health = parseHealth({ backends: [rawBackend], models: [] })!;
        const node = parseNode({ schema: "sonder.inference.node/1", backends: [rawBackend], gpus: [] })!;

        const cb = cloneBackend(health.backends[0]!);
        const ch = cloneHealth(health);
        const cn = cloneNode(node);

        cb.runtime!.diagnostics!.batchPlanner!.estimatorBaseMs = 99;
        cb.runtime!.diagnostics!.batchPlanner!.specBatchSuspends = 99;
        ch.backends[0]!.runtime!.diagnostics!.batchPlanner!.specLastSuspendReason = "cancelled";
        cn.backends[0]!.runtime!.diagnostics!.batchPlanner!.specReactivationCount = 77;
        cb.runtime!.diagnostics!.preemption!.lastVictimAction = "recompute";

        const origBp = health.backends[0]!.runtime!.diagnostics!.batchPlanner!;
        expect(origBp.estimatorBaseMs).toBe(1.5);
        expect(origBp.specBatchSuspends).toBe(2);
        expect(origBp.specLastSuspendReason).toBe("pending_request");
        expect(origBp.specReactivationCount).toBe(2);
        expect(health.backends[0]!.runtime!.diagnostics!.preemption!.lastVictimAction).toBe("spill");
    });

    it("changes LiveController.healthByInstance().stamp on every new Wave-16C field", () => {
        const stampFor = (extra: Record<string, unknown>): string => {
            const h = parseHealth({
                instance_id: "inst-w16c-stamp",
                backends: [
                    {
                        name: "llamacpp",
                        available: true,
                        capabilities: ["speculative"],
                        runtime: {
                            diagnostics: {
                                batch_planner: {
                                    ...LEGACY_PLANNER_RAW,
                                    ...extra,
                                },
                            },
                        },
                    },
                ],
                models: [],
            });
            const ctrl = Object.create(LiveController.prototype) as LiveController;
            Object.assign(ctrl, { activeConnections: [makeConnection("c-stamp", h, "inst-w16c-stamp")] });
            return ctrl.healthByInstance().stamp;
        };

        const baseStamp = stampFor({});
        const fieldTransitions: Array<[Record<string, unknown>, Record<string, unknown>]> = [
            [{ estimator_base_ms: 0 }, { estimator_base_ms: 1.25 }],
            [{ estimator_ms_per_decode_token: 0 }, { estimator_ms_per_decode_token: 0.75 }],
            [{ estimator_ms_per_kv_ktoken: 0 }, { estimator_ms_per_kv_ktoken: 0.5 }],
            [{ spec_batch_suspends: 0 }, { spec_batch_suspends: 1 }],
            [{ spec_permanently_disabled: false }, { spec_permanently_disabled: true }],
            [{ spec_permanently_disabled_slots: 0 }, { spec_permanently_disabled_slots: 1 }],
            [{ spec_max_low_concurrency_steps: 0 }, { spec_max_low_concurrency_steps: 3 }],
            [{ spec_reactivations: 0 }, { spec_reactivations: 2 }],
            [{ spec_last_suspend_reason: "none" }, { spec_last_suspend_reason: "multi_request_batch" }],
            [
                { active_preemptions: 0, last_victim_action: "spill" },
                { active_preemptions: 0, last_victim_action: "recompute" },
            ],
        ];
        for (const [s1, s2] of fieldTransitions) {
            const stamp1 = stampFor(s1);
            const stamp2 = stampFor(s2);
            expect(stamp1).not.toBe(baseStamp);
            expect(stamp2).not.toBe(baseStamp);
            expect(stamp2).not.toBe(stamp1);
        }
    });
});

describe("Wave-16C: ProducersPanel formatting, overflow guard, badges/tooltips, and summary projections", () => {
    it("singularizes '1 suspend' vs 'N suspends' and '1 reactivation' vs 'N reactivations'", () => {
        const specRowFor = (suspends: number, reactivations: number, lowSteps: number): string => {
            const h = parseHealth({
                backends: [
                    {
                        name: "llamacpp",
                        available: true,
                        capabilities: ["speculative"],
                        runtime: {
                            diagnostics: {
                                batch_planner: {
                                    ...LEGACY_PLANNER_RAW,
                                    spec_batch_suspends: suspends,
                                    spec_reactivations: reactivations,
                                    spec_max_low_concurrency_steps: lowSteps,
                                    spec_permanently_disabled: false,
                                    spec_last_suspend_reason: "multi_request_batch",
                                },
                            },
                        },
                    },
                ],
            });
            const rows = producerBackendDiagnostics(makeConnection("c-sing", h)) ?? [];
            return rows.find(([k]) => k === "spec transitions")?.[1] ?? "";
        };

        expect(specRowFor(0, 0, 0)).toBe(
            "active · 0 suspends · 0 reactivations · 0 low-conc steps · reason multi_request_batch",
        );
        expect(specRowFor(1, 1, 1)).toBe(
            "active · 1 suspend · 1 reactivation · 1 low-conc step · reason multi_request_batch",
        );
        expect(specRowFor(2, 3, 4)).toBe(
            "active · 2 suspends · 3 reactivations · 4 low-conc steps · reason multi_request_batch",
        );
        expect(specRowFor(2, 1, 3)).toBe(
            "suspended · 2 suspends · 1 reactivation · 3 low-conc steps · reason multi_request_batch",
        );

        // Both row text and badge agree on "suspended" when specBatchSuspends > specReactivationCount.
        const suspendedHealth = parseHealth({
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: ["speculative"],
                    runtime: {
                        diagnostics: {
                            batch_planner: {
                                ...LEGACY_PLANNER_RAW,
                                spec_batch_suspends: 2,
                                spec_reactivations: 1,
                                spec_permanently_disabled: false,
                                spec_last_suspend_reason: "pending_request",
                            },
                        },
                    },
                },
            ],
        });
        const suspendedCard = producerCardModel(makeConnection("c-susp", suspendedHealth));
        withFakeDom(() => {
            const panel = new ProducersPanel({
                onDisconnect: () => {},
                onReconnect: () => {},
                onRemove: () => {},
                onEdit: () => {},
            });
            panel.update([suspendedCard]);
            const fakeRoot = panel.element as unknown as FakeEl;
            const specDd = fakeRoot.querySelector('[data-testid="producer-spec-transitions"]');
            expect(specDd!.textContent).toContain("suspended · 2 suspends · 1 reactivation · reason pending_request");
            const badge = fakeRoot.querySelector('[data-testid="producer-spec-status-badge"]');
            expect(badge!.getAttribute("data-tone")).toBe("warn");
            expect(badge!.getAttribute("data-disabled")).toBe("false");
            expect(badge!.textContent).toBe("suspended");
        });
    });

    it("guards >= 1e305 floats against overflow in planner cost-model UI and summary projections", () => {
        const hugeHealth = parseHealth({
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: ["speculative"],
                    runtime: {
                        diagnostics: {
                            batch_planner: {
                                ...LEGACY_PLANNER_RAW,
                                estimator_total_samples: 8,
                                estimator_decode_samples: 5,
                                estimator_mixed_samples: 3,
                                estimator_last_observed_ms: 1e308,
                                estimator_base_ms: 1e308,
                                estimator_ms_per_decode_token: 1e306,
                                estimator_ms_per_kv_ktoken: 1e305,
                                spec_batch_suspends: 1,
                                spec_reactivations: 1,
                                active_preemptions: 0,
                                preemption_spills: 1,
                                last_preemption_used_spill: null,
                                last_victim_action: "spill",
                                last_preemption_spill_cost_us: 1e308,
                            },
                        },
                    },
                },
            ],
        });
        const conn = makeConnection("c-huge-bp", hugeHealth);
        const rows = producerBackendDiagnostics(conn) ?? [];
        const plannerRow = rows.find(([k]) => k === "planner")?.[1] ?? "";
        const preemptRow = rows.find(([k]) => k === "phys preempt")?.[1] ?? "";
        expect(plannerRow).not.toContain("Infinity");
        expect(plannerRow).not.toContain("1e+");
        expect(plannerRow).toBe(
            "3 floor · 1 retry · est 8 (5 dec / 3 mix · n/a) · model base n/a + dec n/a + kv n/a",
        );
        expect(preemptRow).not.toContain("Infinity");
        expect(preemptRow).not.toContain("1e+");
        expect(preemptRow).toBe("0 active · 1 spills · last spill");

        const summary = buildProducerDiagnosticsSummary([conn]);
        expect(Object.hasOwn(summary[0]!, "estimatorBaseMs")).toBe(false);
        expect(Object.hasOwn(summary[0]!, "estimatorMsPerDecodeToken")).toBe(false);
        expect(Object.hasOwn(summary[0]!, "estimatorMsPerKvKtoken")).toBe(false);
        expect(summary[0]?.specBatchSuspends).toBe(1);
        expect(summary[0]?.specReactivationCount).toBe(1);
    });

    it("renders structured planner cost pills, spec-transition badges & tooltips, and aggregates producerDiagnosticsSummary", () => {
        const h = parseHealth({
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: ["speculative"],
                    runtime: {
                        diagnostics: {
                            batch_planner: {
                                ...LEGACY_PLANNER_RAW,
                                estimator_total_samples: 42,
                                estimator_decode_samples: 30,
                                estimator_mixed_samples: 12,
                                estimator_last_observed_ms: 14.376,
                                estimator_base_ms: 1.25,
                                estimator_ms_per_decode_token: 0.75,
                                estimator_ms_per_kv_ktoken: 0.5,
                                spec_batch_suspends: 1,
                                spec_permanently_disabled: true,
                                spec_permanently_disabled_slots: 1,
                                spec_max_low_concurrency_steps: 2,
                                spec_reactivations: 1,
                                spec_last_suspend_reason: "architecture_unsupported",
                            },
                        },
                    },
                },
            ],
        });
        const conn = makeConnection("c-full-w16c", h);
        const rows = producerBackendDiagnostics(conn) ?? [];
        expect(rows).toEqual([
            [
                "planner",
                "3 floor · 1 retry · est 42 (30 dec / 12 mix · 14.38 ms) · model base 1.25ms + dec 0.75ms/tok + kv 0.5ms/ktok",
            ],
            [
                "spec transitions",
                "permanently disabled (1 slot) · 1 suspend · 1 reactivation · 2 low-conc steps · reason architecture_unsupported",
            ],
        ]);

        const appSummary = makeAppStub([conn]).producerDiagnosticsSummary();
        expect(appSummary).toHaveLength(1);
        expect(appSummary[0]).toMatchObject({
            id: "c-full-w16c",
            estimatorBaseMs: 1.25,
            estimatorMsPerDecodeToken: 0.75,
            estimatorMsPerKvKtoken: 0.5,
            specBatchSuspends: 1,
            specReactivationCount: 1,
            specLowConcurrencySteps: 2,
            specPermanentlyDisabled: true,
            specPermanentlyDisabledSlots: 1,
            specLastSuspendReason: "architecture_unsupported",
        });

        // Multi-backend aggregation sums suspends/reactivations/disabled_slots, takes max low-conc steps, and preserves non-none reason.
        const multiSummary = buildProducerDiagnosticsSummary([
            makeConnection(
                "c-multi-bp",
                parseHealth({
                    backends: [
                        {
                            name: "b0",
                            available: true,
                            capabilities: [],
                            runtime: {
                                diagnostics: {
                                    batch_planner: {
                                        ...LEGACY_PLANNER_RAW,
                                        estimator_base_ms: 1.1,
                                        spec_batch_suspends: 2,
                                        spec_reactivations: 1,
                                        spec_max_low_concurrency_steps: 7,
                                        spec_permanently_disabled_slots: 0,
                                        spec_last_suspend_reason: "pending_request",
                                    },
                                },
                            },
                        },
                        {
                            name: "b1",
                            available: true,
                            capabilities: [],
                            runtime: {
                                diagnostics: {
                                    batch_planner: {
                                        ...LEGACY_PLANNER_RAW,
                                        estimator_base_ms: 2.2,
                                        spec_batch_suspends: 3,
                                        spec_reactivations: 2,
                                        spec_max_low_concurrency_steps: 4,
                                        spec_permanently_disabled_slots: 1,
                                        spec_last_suspend_reason: "none",
                                    },
                                },
                            },
                        },
                    ],
                }),
            ),
        ]);
        expect(multiSummary[0]).toMatchObject({
            estimatorBaseMs: 2.2,
            specBatchSuspends: 5,
            specReactivationCount: 3,
            specLowConcurrencySteps: 7,
            specPermanentlyDisabled: true,
            specPermanentlyDisabledSlots: 1,
            specLastSuspendReason: "pending_request",
        });

        // Legacy planner omits all 9 Wave-16C summary keys.
        const legacySummary = buildProducerDiagnosticsSummary([
            makeConnection(
                "c-legacy-bp",
                parseHealth({
                    backends: [
                        {
                            name: "llamacpp",
                            available: true,
                            capabilities: [],
                            runtime: { diagnostics: { batch_planner: LEGACY_PLANNER_RAW } },
                        },
                    ],
                }),
            ),
        ]);
        for (const k of [
            "estimatorBaseMs",
            "estimatorMsPerDecodeToken",
            "estimatorMsPerKvKtoken",
            "specBatchSuspends",
            "specReactivationCount",
            "specLowConcurrencySteps",
            "specPermanentlyDisabled",
            "specPermanentlyDisabledSlots",
            "specLastSuspendReason",
        ]) {
            expect(Object.hasOwn(legacySummary[0]!, k)).toBe(false);
        }

        // DOM badges, pills, and tooltips in ProducersPanel.
        const cardModel = producerCardModel(conn);
        withFakeDom(() => {
            const panel = new ProducersPanel({
                onDisconnect: () => {},
                onReconnect: () => {},
                onRemove: () => {},
                onEdit: () => {},
            });
            panel.update([cardModel]);
            const fakeRoot = panel.element as unknown as FakeEl;

            const plannerDd = fakeRoot.querySelector('[data-diag="planner"]');
            expect(plannerDd).not.toBeNull();
            expect(plannerDd!.getAttribute("title")).toBe(
                "StepCostEstimator: total_samples=42, decode_samples=30, mixed_samples=12, last_observed_ms=14.38, base_ms=1.25, ms_per_decode_token=0.75, ms_per_kv_ktoken=0.5",
            );
            const costPills = fakeRoot.querySelectorAll('[data-testid="producer-planner-cost-pill"]');
            expect(costPills.map((el) => [el.getAttribute("data-metric"), el.textContent])).toEqual([
                ["estimator_base_ms", "base 1.25ms"],
                ["estimator_ms_per_decode_token", "dec 0.75ms/tok"],
                ["estimator_ms_per_kv_ktoken", "kv 0.5ms/ktok"],
            ]);

            const specDd = fakeRoot.querySelector('[data-testid="producer-spec-transitions"]');
            expect(specDd).not.toBeNull();
            expect(specDd!.getAttribute("title")).toBe(
                "SpeculationTransitionState: permanently_disabled=true, permanently_disabled_slots=1, batch_suspends=1, reactivations=1, low_concurrency_steps=2, last_suspend_reason=architecture_unsupported",
            );
            const badge = fakeRoot.querySelector('[data-testid="producer-spec-status-badge"]');
            expect(badge).not.toBeNull();
            expect(badge!.getAttribute("data-tone")).toBe("error");
            expect(badge!.getAttribute("data-disabled")).toBe("true");
            expect(badge!.textContent).toBe("permanently disabled");

            const reasonPill = fakeRoot.querySelector('[data-testid="producer-spec-suspend-reason"]');
            expect(reasonPill).not.toBeNull();
            expect(reasonPill!.textContent).toBe("reason=architecture_unsupported");
        });
    });

    it("leaves 0 comment-only or zero-caller exports across all src/ TypeScript files", () => {
        const srcRoot = path.resolve(process.cwd(), "src");
        const files = listTsFiles(srcRoot);
        const counts = new Map<string, number>();
        const nonReexportCounts = new Map<string, number>();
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
            const reexportedInFile = new Set<string>();
            const collectReexports = (node: ts.Node): void => {
                if (ts.isExportSpecifier(node)) {
                    reexportedInFile.add((node.propertyName ?? node.name).text);
                }
                ts.forEachChild(node, collectReexports);
            };
            collectReexports(sf);
            const visit = (node: ts.Node): void => {
                if (ts.isIdentifier(node)) {
                    counts.set(node.text, (counts.get(node.text) ?? 0) + 1);
                    const inExportSpec = node.parent && ts.isExportSpecifier(node.parent);
                    const inPureReexportImport =
                        node.parent && ts.isImportSpecifier(node.parent) && reexportedInFile.has(node.text);
                    if (!inExportSpec && !inPureReexportImport) {
                        nonReexportCounts.set(node.text, (nonReexportCounts.get(node.text) ?? 0) + 1);
                    }
                }
                ts.forEachChild(node, visit);
            };
            visit(sf);
            for (const m of txt.matchAll(expRx)) {
                exportsList.push([path.relative(srcRoot, f), m[1]!]);
            }
        }

        for (const sym of [
            "SPEC_SUSPEND_REASONS",
            "SpecSuspendReason",
            "PREEMPTION_VICTIM_ACTIONS",
            "PreemptionVictimAction",
            "readSpecSuspendReason",
            "readPreemptionVictimAction",
            "scrubDiagnosticReason",
            "parseBatchPlannerDiagnostics",
            "cloneBatchPlannerDiagnostics",
            "cloneBackendPreemptionDiagnostics",
            "HealthBatchPlannerDiagnostics",
        ]) {
            expect(nonReexportCounts.get(sym)).toBeGreaterThanOrEqual(2);
        }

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
