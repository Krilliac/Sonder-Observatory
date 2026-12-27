import { describe, expect, it } from "vitest";
import { clearExportFilterCache, filterEvents, hasExportFilterCache } from "../src/export/filter";
import { assessExportSensitivity } from "../src/export/sensitivity";
import { LiveIngestClient } from "../src/ingest/live/client";
import {
    ACCELERATION_STATUS_SCHEMA,
    KV_PREFIX_INSPECT_RECEIPT_SCHEMA,
    PREDICTION_REPROMPT_STATUS_SCHEMA,
    W2_REPACK_BUNDLE_LINK_SCHEMA,
    W2_REPACK_PLAN_RECEIPT_SCHEMA,
    parseAccelerationStatus,
    parseAccelerationStatusEnvelope,
    parseHealth,
    parseKvHintInspectReceipt,
    parseKvHintInspectReceiptEnvelope,
    parseNode,
    parsePredictionRepromptEnvelope,
    parsePredictionRepromptStatus,
    parseW2RepackPlanReceipt,
    parseW2RepackPlanReceiptEnvelope,
} from "../src/ingest/live/health";
import type { ProducerConnection } from "../src/ingest/live/manager";
import type { ObservatoryEvent } from "../src/protocol/events";
import { verifyTokenMetricsParity } from "../src/query/metricsIndex";
import { SharedPrefixStreamState, deriveSharedPrefixSummary } from "../src/query/sharedPrefix";
import { xray3dPreparationStats, xray3dAt } from "../src/query/xray3dScrubIndex";
import { ObservatoryApp } from "../src/renderer/app";
import { ExportDialog } from "../src/renderer/exportDialog";
import { ProducersPanel, producerBackendDiagnostics, producerCardModel } from "../src/renderer/producersPanel";
import { ViewTabsController } from "../src/renderer/viewTabs";
import { ReplayCursor } from "../src/replay/controller";
import { SessionStore } from "../src/replay/session";

const VALID_SHA_PREFIX = "0123456789ab";

interface FakeEl {
    tag: string;
    id: string;
    className: string;
    title: string;
    textContent: string | null;
    hidden: boolean;
    disabled: boolean;
    open: boolean;
    ownerDocument?: unknown;
    tabIndex: number;
    value: string;
    dataset: Record<string, string>;
    attrs: Record<string, string>;
    children: FakeEl[];
    siblingsAfter: FakeEl[];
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
    after(...nodes: FakeEl[]): void;
    insertBefore(node: FakeEl, ref: FakeEl | null): FakeEl;
    replaceChildren(...nodes: (FakeEl | string | null | undefined)[]): void;
    remove(): void;
    contains(node: FakeEl | null): boolean;
    addEventListener(type: string, fn: (ev?: unknown) => void): void;
    dispatchEvent(ev: { type: string; preventDefault?: () => void }): boolean;
    click(): void;
    focus(): void;
    showModal(): void;
    close(): void;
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
        open: false,
        tabIndex: 0,
        value: "",
        dataset: {},
        attrs: {},
        children: [],
        siblingsAfter: [],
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
                const child = typeof n === "string" ? makeFakeEl("#text") : n;
                if (typeof n === "string") child.textContent = n;
                child.parentNode = el;
                el.children.push(child);
            }
        },
        after(...nodes) {
            el.siblingsAfter.push(...nodes);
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
            el.children = [];
            el.append(...nodes);
        },
        remove() {
            if (el.parentNode) {
                const idx = el.parentNode.children.indexOf(el);
                if (idx >= 0) el.parentNode.children.splice(idx, 1);
                el.parentNode = null;
            }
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
        showModal() {
            el.open = true;
        },
        close() {
            el.open = false;
        },
        querySelector(sel) {
            return el.querySelectorAll(sel)[0] ?? null;
        },
        querySelectorAll(sel) {
            const out: FakeEl[] = [];
            const testIdMatch = /^\[data-testid="([^"]+)"\]$/.exec(sel);
            const visit = (node: FakeEl) => {
                for (const c of node.children) {
                    if (testIdMatch && c.attrs["data-testid"] === testIdMatch[1]) {
                        out.push(c);
                    }
                    visit(c);
                }
            };
            visit(el);
            return out;
        },
    };
    return el;
}

function withFakeDom<T>(fn: (byId: Map<string, FakeEl>, body: FakeEl) => T): T {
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
        createTextNode: (text: string) => {
            const node = makeFakeEl("#text");
            node.textContent = text;
            node.ownerDocument = fakeDoc;
            return node;
        },
        getElementById: (id: string) => byId.get(id) ?? null,
        querySelector: () => null,
    };
    (globalThis as unknown as { document: unknown }).document = fakeDoc;
    if (prevHtmlEl === undefined) {
        (globalThis as unknown as { HTMLElement: unknown }).HTMLElement = class FakeHTMLElement {};
    }
    try {
        return fn(byId, body);
    } finally {
        (globalThis as unknown as { document: unknown }).document = prevDoc;
        if (prevHtmlEl === undefined) {
            delete (globalThis as unknown as { HTMLElement?: unknown }).HTMLElement;
        }
    }
}

async function withFakeDomAsync<T>(fn: (byId: Map<string, FakeEl>, body: FakeEl) => Promise<T>): Promise<T> {
    const prevDoc = globalThis.document;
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
        createTextNode: (text: string) => {
            const node = makeFakeEl("#text");
            node.textContent = text;
            node.ownerDocument = fakeDoc;
            return node;
        },
        getElementById: (id: string) => byId.get(id) ?? null,
        querySelector: () => null,
    };
    (globalThis as unknown as { document: unknown }).document = fakeDoc;
    try {
        return await fn(byId, body);
    } finally {
        (globalThis as unknown as { document: unknown }).document = prevDoc;
    }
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
            name: "sonder-runtime",
            version: "0.9.0",
            node_id: "node-a",
            instance_id: "inst-1",
            role: "runtime",
        },
        session_id: "sess-1",
        run_id: null,
        request_id: null,
        agent_id: null,
        task_id: null,
        model_instance_id: null,
        device_id: null,
        attributes,
    };
}

function makeKvHintInspect(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        schema: KV_PREFIX_INSPECT_RECEIPT_SCHEMA,
        found: true,
        payload_bytes: 4096,
        dft_state_blob_bytes: 1024,
        mtp_pending_h_len: 128,
        token_count: 512,
        reuse_count: 7,
        soft_lease_active: true,
        pin_count: 2,
        pinned_entries: 4,
        ...overrides,
    };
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
        estimated_ccd1_us: 308.65,
        estimated_igpu_us: 142.1,
        reason: "igpu_isolated_above_floor",
        ...overrides,
    };
}

function makeW2Bundle(): Record<string, unknown> {
    return {
        status: "verified",
        schema: W2_REPACK_BUNDLE_LINK_SCHEMA,
        format: "pq2_0",
        blocks: 512,
        had32_groups: 2048,
        wire_bytes: 17408,
        execution_tier: "IGPU_RDNA2_AUX",
    };
}

function makePredictionRepromptPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        schema: PREDICTION_REPROMPT_STATUS_SCHEMA,
        headline: "prediction p6 active, kv prefix pinned, w2 bundle verified",
        authorized_scope_ok: true,
        prediction: {
            status: "ok",
            authorized: true,
            p6_passive_enabled: true,
            total_observations: 100,
            top1_hits: 82,
            top1_misses: 18,
            stale_revokes: 3,
            hit_rate: 0.82,
            p4_armed: true,
            p4_wilson_lcb: 0.75,
        },
        kv_prefix_hook: {
            status: "ok",
            lease_state: "pinned",
            active_generation: 7,
            revocations_emitted: 4,
            revocations_http_200: 3,
            revocations_failed: 1,
            last_revoke_generation: 6,
            fdr_upper_bound: 0.25,
            scope_sha256_prefix: VALID_SHA_PREFIX,
        },
        reprompt_hooks: {
            status: "ok",
            active_watches: 5,
            pending_wakeups: 2,
            delivered_wakeups: 14,
            expired_watches: 1,
            task_dag_nodes: 12,
            recipe_count: 6,
            dispatched_hooks: 19,
        },
        w2_bundle: makeW2Bundle(),
        ...overrides,
    };
}

function makeMaskedPredictionReprompt(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        schema: PREDICTION_REPROMPT_STATUS_SCHEMA,
        headline: "scope masked",
        authorized_scope_ok: false,
        prediction: {
            status: "unauthorized_scope",
            authorized: false,
            p6_passive_enabled: false,
            total_observations: 0,
            top1_hits: 0,
            top1_misses: 0,
            stale_revokes: 0,
            hit_rate: null,
            p4_armed: false,
            p4_wilson_lcb: null,
        },
        kv_prefix_hook: {
            status: "unauthorized_scope",
            lease_state: "masked",
            active_generation: 0,
            revocations_emitted: 0,
            revocations_http_200: 0,
            revocations_failed: 0,
            last_revoke_generation: 0,
            fdr_upper_bound: null,
            scope_sha256_prefix: null,
        },
        reprompt_hooks: {
            status: "unauthorized_scope",
            active_watches: 0,
            pending_wakeups: 0,
            delivered_wakeups: 0,
            expired_watches: 0,
            task_dag_nodes: 0,
            recipe_count: 0,
            dispatched_hooks: 0,
        },
        w2_bundle: null,
        ...overrides,
    };
}

function makeAccelerationPayload(
    overrides: Record<string, unknown> = {},
    siOverrides: Record<string, unknown> = {},
): Record<string, unknown> {
    return {
        schema: ACCELERATION_STATUS_SCHEMA,
        headline: "prewarm armed, ccd1 floor intact",
        authorized_scope_ok: true,
        prewarm: {
            status: "ok",
            authorized: true,
            enabled: true,
            armed: true,
            reason: "wilson_lcb_above_threshold",
            lower_bound: 0.8,
            fdr_upper_bound: 0.2,
            support: 50,
            successes: 45,
            fresh_support: 20,
            lease_state: "pinned",
            scope_sha256_prefix: VALID_SHA_PREFIX,
        },
        scheduler: {
            routing_target: "CPU_CCD1_BACKGROUND",
            foreground_tree2_target: "CPU_CCD0_VCACHE",
            training_active_guard: "active_zero_vram",
            breaker_open: false,
            w2_crossover_2048_pq2: {
                cpu_us: 309,
                crossover_blocks: 2048,
                meets_2048_floor: true,
            },
            w2_crossover_2048_q4: {
                cpu_us: 309,
                crossover_blocks: 2048,
                meets_2048_floor: true,
            },
        },
        prepacker: {
            status: "warm",
            dirty_blocks: 1,
            block_count: 8,
            clean_reuse_ratio: 0.875,
            cold_reads: 2,
            hot_reads: 14,
            link_domain_closed: true,
        },
        sonder_inference: {
            available: true,
            w2_repack: null,
            cplm: null,
            speculative_distribution: null,
            ...siOverrides,
        },
        npu_diagnostics: "npu idle",
        pool_capabilities: ["ccd1_avx2"],
        ...overrides,
    };
}

function makeMaskedAccelerationPayload(siOverrides: Record<string, unknown> = {}): Record<string, unknown> {
    return makeAccelerationPayload(
        {
            authorized_scope_ok: false,
            prewarm: {
                status: "unauthorized_scope",
                authorized: false,
                enabled: false,
                armed: false,
                reason: "scope_masked",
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
        },
        siOverrides,
    );
}

function makeConnection(health: ReturnType<typeof parseHealth>): ProducerConnection {
    return {
        id: "conn-1",
        url: "http://127.0.0.1:8787",
        streamUrl: "http://127.0.0.1:8787/events",
        label: "Runtime",
        hasToken: false,
        identity: {
            name: "sonder-runtime",
            version: "0.9.0",
            node_id: "node-a",
            instance_id: "inst-1",
            role: "runtime",
            synthetic: false,
        },
        health,
        node: null,
        status: {
            state: "open",
            url: "http://127.0.0.1:8787/events",
            transport: "sse",
            loopback: true,
            warning: null,
            attempts: 1,
            reconnects: 0,
            retryInMs: null,
            lastEventId: "ev-1",
            resumeRequested: true,
            received: 1,
            appended: 1,
            dropped: 0,
            rejected: 0,
            buffered: 0,
            bufferCapacity: 1000,
            batches: 1,
            lastError: null,
        },
    } as ProducerConnection;
}

describe("Wave-15R Group A: parseKvHintInspectReceipt & parseW2RepackPlanReceipt", () => {
    it("accepts valid 10-key and optional ok:true 11-key kv_hint_inspect receipts and miss receipts", () => {
        const hit = parseKvHintInspectReceipt(makeKvHintInspect());
        expect(hit).not.toBeNull();
        expect(hit?.schema).toBe(KV_PREFIX_INSPECT_RECEIPT_SCHEMA);
        expect(hit?.found).toBe(true);
        expect(hit?.dftStateBlobBytes).toBe(1024);
        expect(hit?.mtpPendingHLen).toBe(128);
        expect(hit?.ok).toBeUndefined();

        const withOk = parseKvHintInspectReceipt(makeKvHintInspect({ ok: true }));
        expect(withOk?.ok).toBe(true);
        expect(parseKvHintInspectReceiptEnvelope({ kv_hint_inspect: makeKvHintInspect({ ok: true }) })).toEqual(withOk);

        const miss = parseKvHintInspectReceipt(
            makeKvHintInspect({
                found: false,
                payload_bytes: 0,
                dft_state_blob_bytes: 0,
                mtp_pending_h_len: 0,
                token_count: 0,
                reuse_count: 0,
                soft_lease_active: false,
                pin_count: 0,
                pinned_entries: 3,
            }),
        );
        expect(miss).not.toBeNull();
        expect(miss?.found).toBe(false);
        expect(miss?.pinnedEntries).toBe(3);

        // Non-true ok fails closed
        expect(parseKvHintInspectReceipt(makeKvHintInspect({ ok: false }))).toBeNull();
        expect(parseKvHintInspectReceipt(makeKvHintInspect({ ok: 1 }))).toBeNull();
    });

    it("rejects Symbol keys, non-enumerable keys, proto keys, overflow, dft+mtp*4 > payload_bytes, and found=false leaks", () => {
        const sym = Symbol("hidden");
        const symObj = makeKvHintInspect();
        (symObj as Record<symbol, unknown>)[sym] = 1;
        expect(parseKvHintInspectReceipt(symObj)).toBeNull();

        const nonEnum = makeKvHintInspect();
        Object.defineProperty(nonEnum, "hidden", { value: 1, enumerable: false });
        expect(parseKvHintInspectReceipt(nonEnum)).toBeNull();

        const protoPolluted = JSON.parse(
            `{"__proto__":{"polluted":true},${JSON.stringify(makeKvHintInspect()).slice(1)}`,
        );
        expect(parseKvHintInspectReceipt(protoPolluted)).toBeNull();

        // Unknown extra key
        expect(parseKvHintInspectReceipt(makeKvHintInspect({ url: "https://leak.example" }))).toBeNull();

        // Exceeds 8 MiB / 65536 bounds
        expect(parseKvHintInspectReceipt(makeKvHintInspect({ payload_bytes: 16 * 1024 * 1024, dft_state_blob_bytes: 8 * 1024 * 1024 + 1 }))).toBeNull();
        expect(parseKvHintInspectReceipt(makeKvHintInspect({ payload_bytes: 16 * 1024 * 1024, mtp_pending_h_len: 65537 }))).toBeNull();

        // dft + mtp*4 > payload_bytes
        expect(parseKvHintInspectReceipt(makeKvHintInspect({ payload_bytes: 1024 + 128 * 4 - 1 }))).toBeNull();
        // Exact boundary passes
        expect(parseKvHintInspectReceipt(makeKvHintInspect({ payload_bytes: 1024 + 128 * 4 }))).not.toBeNull();

        // found=false non-zero leaks
        const missBase = {
            found: false,
            payload_bytes: 0,
            dft_state_blob_bytes: 0,
            mtp_pending_h_len: 0,
            token_count: 0,
            reuse_count: 0,
            soft_lease_active: false,
            pin_count: 0,
            pinned_entries: 0,
        };
        for (const leak of [
            { payload_bytes: 1 },
            { dft_state_blob_bytes: 1 },
            { mtp_pending_h_len: 1 },
            { token_count: 1 },
            { reuse_count: 1 },
            { pin_count: 1 },
            { soft_lease_active: true },
        ]) {
            expect(parseKvHintInspectReceipt(makeKvHintInspect({ ...missBase, ...leak }))).toBeNull();
        }
    });

    it("accepts valid 11-key and optional ok:true 12-key w2_repack_plan_receipt payloads", () => {
        const igpu = parseW2RepackPlanReceipt(makeW2TierPlan());
        expect(igpu).not.toBeNull();
        expect(igpu?.executionTier).toBe("IGPU_RDNA2_AUX");
        expect(igpu?.ok).toBeUndefined();

        const withOk = parseW2RepackPlanReceipt(makeW2TierPlan({ ok: true }));
        expect(withOk?.ok).toBe(true);
        expect(parseW2RepackPlanReceiptEnvelope({ w2_tier_plan: makeW2TierPlan({ ok: true }) })).toEqual(withOk);

        const q4Cpu = parseW2RepackPlanReceipt(
            makeW2TierPlan({
                format: "q4_0",
                blocks: 1024,
                had32_groups: 1024,
                execution_tier: "CPU_CCD1_AVX2",
                meets_2048_floor: false,
                reason: "below_2048_floor",
            }),
        );
        expect(q4Cpu).not.toBeNull();
        expect(q4Cpu?.executionTier).toBe("CPU_CCD1_AVX2");

        expect(parseW2RepackPlanReceipt(makeW2TierPlan({ ok: false }))).toBeNull();
    });

    it("rejects Symbol/non-enumerable keys, training_active+IGPU, <2048+IGPU, unverified iGPU, and unsafe reason tokens", () => {
        const sym = Symbol("hidden");
        const symObj = makeW2TierPlan();
        (symObj as Record<symbol, unknown>)[sym] = 1;
        expect(parseW2RepackPlanReceipt(symObj)).toBeNull();

        const nonEnum = makeW2TierPlan();
        Object.defineProperty(nonEnum, "reason", { value: "ok", enumerable: false });
        expect(parseW2RepackPlanReceipt(nonEnum)).toBeNull();

        // training_active=true + IGPU_RDNA2_AUX fails closed
        expect(parseW2RepackPlanReceipt(makeW2TierPlan({ training_active: true, execution_tier: "IGPU_RDNA2_AUX" }))).toBeNull();
        expect(parseW2RepackPlanReceipt(makeW2TierPlan({ training_active: true, execution_tier: "CPU_CCD1_AVX2", reason: "training_active" }))).not.toBeNull();

        // had32_groups < 2048 + IGPU_RDNA2_AUX fails closed
        expect(
            parseW2RepackPlanReceipt(
                makeW2TierPlan({ blocks: 256, had32_groups: 1024, meets_2048_floor: false, execution_tier: "IGPU_RDNA2_AUX" }),
            ),
        ).toBeNull();

        // igpu_isolated_verified=false + IGPU_RDNA2_AUX fails closed
        expect(
            parseW2RepackPlanReceipt(
                makeW2TierPlan({ igpu_isolated_verified: false, execution_tier: "IGPU_RDNA2_AUX" }),
            ),
        ).toBeNull();

        // Arithmetic mismatch & blocks cap
        expect(parseW2RepackPlanReceipt(makeW2TierPlan({ format: "pq2_0", blocks: 512, had32_groups: 2047, meets_2048_floor: false, execution_tier: "CPU_CCD1_AVX2" }))).toBeNull();
        expect(parseW2RepackPlanReceipt(makeW2TierPlan({ blocks: 16_777_217, had32_groups: 16_777_217 * 4 }))).toBeNull();

        // Negative or non-finite estimates
        expect(parseW2RepackPlanReceipt(makeW2TierPlan({ estimated_ccd1_us: -1 }))).toBeNull();
        expect(parseW2RepackPlanReceipt(makeW2TierPlan({ estimated_igpu_us: Number.NaN }))).toBeNull();

        // Unsafe reason tokens (URLs, paths, spaces, uppercase, secrets including underscore-joined ghp_/github_pat_ tokens)
        const fakeSecret = ["sk", "proj", "0123456789abcdefghij1234"].join("-");
        const fakeLowerGhp = ["ghp", "0123456789abcdefghij"].join("_");
        const fakeLowerPat = ["github_pat", "0123456789abcdefghij"].join("_");
        const errGhp = ["err", "ghp", "1234567890abcdef1234"].join("_");
        const ghpOk = ["ghp", "1234567890abcdef1234", "ok"].join("_");
        const errPat = ["err", "github_pat", "1234567890abcdef1234"].join("_");
        const tokGhp = ["tok", "ghp", "aaaaaaaaaaaaaaaaaaaa"].join("_");
        for (const badReason of [
            "",
            "https://leak.example/x",
            "D:\\secret\\model.gguf",
            "/var/log/secret",
            "space in reason",
            "UPPERCASE_REASON",
            fakeSecret,
            fakeLowerGhp,
            fakeLowerPat,
            errGhp,
            ghpOk,
            errPat,
            tokGhp,
            "a".repeat(65),
        ]) {
            expect(parseW2RepackPlanReceipt(makeW2TierPlan({ reason: badReason }))).toBeNull();
        }
        // Valid reasons still accepted
        for (const goodReason of ["training_active_zero_vram", "igpu_crossover_win", "below_2048_group_floor"]) {
            expect(parseW2RepackPlanReceipt(makeW2TierPlan({ reason: goodReason }))?.reason).toBe(goodReason);
        }
        // Propagates fail-closed into parsePredictionRepromptStatus & parseAccelerationStatus
        for (const badReason of [errGhp, ghpOk, errPat, tokGhp]) {
            expect(
                parsePredictionRepromptStatus(
                    makePredictionRepromptPayload({ w2_tier_plan: makeW2TierPlan({ reason: badReason }) }),
                ),
            ).toBeNull();
            expect(
                parseAccelerationStatus(
                    makeAccelerationPayload({}, { w2_tier_plan: makeW2TierPlan({ reason: badReason }) }),
                ),
            ).toBeNull();
        }
    });
});

describe("Wave-15R Group B: Backwards-compatible enrichment & scope masking", () => {
    it("preserves Wave-15Q 7-key prediction_reprompt_status and supports 8/9-key enrichment", () => {
        const legacy7 = parsePredictionRepromptStatus(makePredictionRepromptPayload());
        expect(legacy7).not.toBeNull();
        expect(legacy7?.kvHintInspect).toBeNull();
        expect(legacy7?.w2TierPlan).toBeNull();

        const enriched8 = parsePredictionRepromptStatus(
            makePredictionRepromptPayload({ kv_hint_inspect: makeKvHintInspect() }),
        );
        expect(enriched8?.kvHintInspect?.tokenCount).toBe(512);
        expect(enriched8?.w2TierPlan).toBeNull();

        const enriched9 = parsePredictionRepromptStatus(
            makePredictionRepromptPayload({
                kv_hint_inspect: makeKvHintInspect({ ok: true }),
                w2_tier_plan: makeW2TierPlan({ ok: true }),
            }),
        );
        expect(enriched9?.kvHintInspect?.ok).toBe(true);
        expect(enriched9?.w2TierPlan?.executionTier).toBe("IGPU_RDNA2_AUX");
        expect(parsePredictionRepromptEnvelope({ prediction_reprompt_status: makePredictionRepromptPayload({ w2_tier_plan: makeW2TierPlan() }) })?.w2TierPlan).not.toBeNull();

        // Unknown extra key still rejected
        expect(parsePredictionRepromptStatus(makePredictionRepromptPayload({ unexpected: true }))).toBeNull();

        // Scope-masking invariant: unauthorized_scope_ok=false rejects non-null kv_hint_inspect
        expect(parsePredictionRepromptStatus(makeMaskedPredictionReprompt())).not.toBeNull();
        expect(parsePredictionRepromptStatus(makeMaskedPredictionReprompt({ kv_hint_inspect: null }))).not.toBeNull();
        expect(parsePredictionRepromptStatus(makeMaskedPredictionReprompt({ kv_hint_inspect: makeKvHintInspect() }))).toBeNull();
        // w2_tier_plan is non-content-bearing tier math and allowed when null or valid
        expect(parsePredictionRepromptStatus(makeMaskedPredictionReprompt({ w2_tier_plan: makeW2TierPlan({ training_active: true, execution_tier: "CPU_CCD1_AVX2", reason: "training_active" }) }))).not.toBeNull();
    });

    it("preserves Wave-15P/15Q acceleration_status and supports optional sonder_inference enrichment with prewarm.authorized masking", () => {
        const legacy = parseAccelerationStatus(makeAccelerationPayload());
        expect(legacy).not.toBeNull();
        expect(legacy?.sonderInference.kvHintInspect).toBeNull();
        expect(legacy?.sonderInference.w2TierPlan).toBeNull();

        const enriched = parseAccelerationStatus(
            makeAccelerationPayload({}, { kv_hint_inspect: makeKvHintInspect(), w2_tier_plan: makeW2TierPlan() }),
        );
        expect(enriched?.sonderInference.kvHintInspect?.found).toBe(true);
        expect(enriched?.sonderInference.w2TierPlan?.executionTier).toBe("IGPU_RDNA2_AUX");
        expect(
            parseAccelerationStatusEnvelope({
                acceleration_status: makeAccelerationPayload({}, { kv_hint_inspect: makeKvHintInspect() }),
            })?.sonderInference.kvHintInspect?.payloadBytes,
        ).toBe(4096);

        // prewarm.authorized === false rejects non-null kv_hint_inspect
        expect(parseAccelerationStatus(makeMaskedAccelerationPayload())).not.toBeNull();
        expect(parseAccelerationStatus(makeMaskedAccelerationPayload({ kv_hint_inspect: null }))).not.toBeNull();
        expect(parseAccelerationStatus(makeMaskedAccelerationPayload({ kv_hint_inspect: makeKvHintInspect() }))).toBeNull();
        // Unknown key in sonder_inference still rejected
        expect(parseAccelerationStatus(makeAccelerationPayload({}, { rogue: 1 }))).toBeNull();
    });

    it("enforces fail-closed LiveIngestClient validation and sensitivity capture-off hygiene", async () => {
        const rejected: string[] = [];
        const client = new LiveIngestClient({
            url: "http://127.0.0.1:9999/events",
            sink: {
                append: () => {},
                addRejected: (lines) => rejected.push(...lines.map((l) => l.reason)),
            },
        });
        const decodeLine = (client as unknown as { decodeLine(raw: string): Generator<unknown> }).decodeLine.bind(client);

        Array.from(decodeLine(JSON.stringify(makeEvent(1, "kv.prefix.inspect", { kv_hint_inspect: makeKvHintInspect() }))));
        Array.from(decodeLine(JSON.stringify(makeEvent(2, "w2.repack.plan", { w2_tier_plan: makeW2TierPlan() }))));
        // Flat runtime.prediction_reprompt.status with null optional Wave-15R fields MUST be accepted
        Array.from(
            decodeLine(
                JSON.stringify(
                    makeEvent(
                        7,
                        "runtime.prediction_reprompt.status",
                        makePredictionRepromptPayload({ kv_hint_inspect: null, w2_tier_plan: null }),
                    ),
                ),
            ),
        );
        // Flat masked runtime.prediction_reprompt.status with null kv_hint_inspect / w2_tier_plan MUST be accepted
        Array.from(
            decodeLine(
                JSON.stringify(
                    makeEvent(
                        8,
                        "runtime.prediction_reprompt.status",
                        makeMaskedPredictionReprompt({ kv_hint_inspect: null, w2_tier_plan: null }),
                    ),
                ),
            ),
        );
        await client.flush();
        expect(rejected).toHaveLength(0);

        Array.from(decodeLine(JSON.stringify(makeEvent(3, "kv.prefix.inspect", { kv_hint_inspect: makeKvHintInspect({ found: false }) }))));
        Array.from(decodeLine(JSON.stringify(makeEvent(4, "w2.repack.plan", { w2_tier_plan: makeW2TierPlan({ training_active: true }) }))));
        Array.from(decodeLine(JSON.stringify(makeEvent(5, "diagnostic.heartbeat", { kv_hint_inspect: { schema: "bad" } }))));
        Array.from(decodeLine(JSON.stringify(makeEvent(6, "diagnostic.heartbeat", { w2_tier_plan: { schema: "bad" } }))));
        await client.flush();
        expect(rejected).toHaveLength(4);

        const sessionStart = makeEvent(1, "session.started", { text_capture: "off" });
        const clean = assessExportSensitivity([
            sessionStart,
            makeEvent(2, "kv.prefix.inspect", { kv_hint_inspect: makeKvHintInspect() }),
            makeEvent(3, "w2.repack.plan", makeW2TierPlan()),
            makeEvent(4, "runtime.prediction_reprompt.status", {
                prediction_reprompt_status: makePredictionRepromptPayload({
                    kv_hint_inspect: makeKvHintInspect(),
                    w2_tier_plan: makeW2TierPlan(),
                }),
            }),
        ]);
        expect(clean.unrecognizedTextEvents ?? 0).toBe(0);
        expect(clean.sensitive).toBe(false);

        const dirty = assessExportSensitivity([
            sessionStart,
            makeEvent(5, "w2.repack.plan", { w2_tier_plan: makeW2TierPlan({ reason: "https://leak.example" }) }),
        ]);
        expect(dirty.unrecognizedText).toBe(true);
    });
});

describe("Wave-15R Group C: ProducersPanel rendering", () => {
    it("renders [data-testid=\"producer-kv-hint-inspect\"] and [data-testid=\"producer-w2-tier-plan\"] from health, node, and enriched statuses", () => {
        const health = parseHealth({
            backends: [],
            models: [],
            kv_hint_inspect: makeKvHintInspect(),
            w2_tier_plan: makeW2TierPlan(),
        });
        expect(health?.kvHintInspect?.found).toBe(true);
        expect(health?.w2TierPlan?.executionTier).toBe("IGPU_RDNA2_AUX");

        const node = parseNode({
            schema: "sonder.inference.node/1",
            gpus: [],
            prediction_reprompt_status: makePredictionRepromptPayload({
                kv_hint_inspect: makeKvHintInspect({ token_count: 1024 }),
                w2_tier_plan: makeW2TierPlan({ reason: "node_plan_ready" }),
            }),
        });
        expect(node?.predictionRepromptStatus?.kvHintInspect?.tokenCount).toBe(1024);

        const conn = makeConnection(health);
        const rows = producerBackendDiagnostics(conn);
        expect(rows?.some(([k]) => k === "kv_hint_inspect")).toBe(true);
        expect(rows?.some(([k]) => k === "w2_tier_plan")).toBe(true);

        withFakeDom(() => {
            const panel = new ProducersPanel({
                onDisconnect: () => {},
                onReconnect: () => {},
                onEdit: () => {},
                onRemove: () => {},
            });
            panel.update([producerCardModel(conn)]);
            const root = panel.element as unknown as FakeEl;
            const kvEl = root.querySelector('[data-testid="producer-kv-hint-inspect"]');
            const w2El = root.querySelector('[data-testid="producer-w2-tier-plan"]');
            expect(kvEl?.textContent).toContain("hit");
            expect(kvEl?.textContent).toContain("512 tok");
            expect(kvEl?.textContent).toContain("DFT 1024 B");
            expect(kvEl?.textContent).toContain("MTP 128");
            expect(w2El?.textContent).toContain("IGPU_RDNA2_AUX");
            expect(w2El?.textContent).toContain("2048 groups");
            expect(w2El?.textContent).toContain("igpu_isolated_above_floor");

            // Node-only fallback via enriched prediction_reprompt_status
            const nodeOnlyPanel = new ProducersPanel({
                onDisconnect: () => {},
                onReconnect: () => {},
                onEdit: () => {},
                onRemove: () => {},
            });
            nodeOnlyPanel.update([producerCardModel({ ...makeConnection(null), node })]);
            const nodeRoot = nodeOnlyPanel.element as unknown as FakeEl;
            expect(nodeRoot.querySelector('[data-testid="producer-kv-hint-inspect"]')?.textContent).toContain("1024 tok");
            expect(nodeRoot.querySelector('[data-testid="producer-w2-tier-plan"]')?.textContent).toContain("node_plan_ready");
        });
    });
});

describe("Wave-15R Group D: 4 Net-New Wave-14 Observatory AST Orphans", () => {
    it("wires hasExportFilterCache through ExportDialog and ObservatoryApp.exportFilterCacheWarm", () => {
        clearExportFilterCache();
        withFakeDom(() => {
            const dialog = new ExportDialog(document, { onExport: () => {} });
            expect(dialog.filterCacheWarm).toBe(false);
            const store = new SessionStore();
            store.append([
                makeEvent(1, "session.started", { text_capture: "off" }),
                makeEvent(2, "request.started", { model: "qwen", prompt_tokens: 8 }),
            ]);
            filterEvents(store.events, { text: "request" });
            expect(hasExportFilterCache()).toBe(true);
            expect(dialog.filterCacheWarm).toBe(true);
            dialog.open("filtered view", { events: store.events, range: { text: "request" }, generation: store.generation });
            expect(dialog.element.getAttribute("data-filter-cache-warm")).toBe("true");
            const fakeApp = Object.create(ObservatoryApp.prototype) as ObservatoryApp;
            expect(fakeApp.exportFilterCacheWarm).toBe(true);
            clearExportFilterCache();
            expect(dialog.filterCacheWarm).toBe(false);
            dialog.close();
            expect(dialog.element.getAttribute("data-filter-cache-warm")).toBe("false");
        });
    });

    it("wires SharedPrefixStreamState.resetModelById on model.unloaded and kv.model.reset without touching sibling models", () => {
        const state = new SharedPrefixStreamState();
        state.note(
            makeEvent(1, "kv.usage", {
                model_id: "1",
                model: "alpha",
                active_coalesced_agents: 2,
                shared_prefix_tokens: 128,
                kv_bytes_saved: 4096,
            }),
        );
        state.note(
            makeEvent(2, "kv.usage", {
                model_id: "2",
                model: "beta",
                active_coalesced_agents: 3,
                shared_prefix_tokens: 256,
                kv_bytes_saved: 8192,
            }),
        );
        expect(state.summary()?.kvBytesSaved).toBe(12288);

        // Reset alpha by model_id only via kv.model.reset
        state.note(makeEvent(3, "kv.model.reset", { model_id: "1" }));
        expect(state.summary()?.kvBytesSaved).toBe(8192);
        expect(state.summary()?.coalescedAgents).toBe(3);

        // Reload alpha and clear via model.unloaded
        state.note(
            makeEvent(4, "kv.usage", {
                model_id: "3",
                model: "alpha",
                active_coalesced_agents: 1,
                shared_prefix_tokens: 64,
                kv_bytes_saved: 2048,
            }),
        );
        expect(state.summary()?.kvBytesSaved).toBe(10240);
        state.note(makeEvent(5, "model.unloaded", { model_id: "3" }));
        expect(state.summary()?.kvBytesSaved).toBe(8192);

        // Empty model reset/unload MUST NOT wipe unscoped state
        const unscopedState = new SharedPrefixStreamState();
        unscopedState.note(
            makeEvent(1, "kv.usage", {
                active_coalesced_agents: 2,
                shared_prefix_tokens: 64,
                kv_bytes_saved: 4096,
            }),
        );
        unscopedState.note(makeEvent(2, "kv.model.reset", {}));
        unscopedState.note(makeEvent(3, "model.unloaded", { model_id: "", model: "" }));
        expect(unscopedState.summary()?.kvBytesSaved).toBe(4096);

        // kv.model.reset on an empty stream MUST NOT allocate a stream entry
        const resetOnlySummary = deriveSharedPrefixSummary([
            makeEvent(1, "kv.model.reset", { model_id: "99" }),
            makeEvent(2, "model.unloaded", { model_id: "98" }),
        ]);
        expect(resetOnlySummary.streams).toHaveLength(0);

        // Incremental deriveSharedPrefixSummary handles model.unloaded and kv.model.reset too
        const events = [
            makeEvent(1, "kv.usage", {
                model_id: "10",
                model: "gamma",
                active_coalesced_agents: 2,
                shared_prefix_tokens: 64,
                kv_bytes_saved: 1024,
            }),
            makeEvent(2, "kv.usage", {
                model_id: "11",
                model: "delta",
                active_coalesced_agents: 1,
                shared_prefix_tokens: 64,
                kv_bytes_saved: 512,
            }),
            makeEvent(3, "model.unloaded", { model_id: "10" }),
        ];
        const summary = deriveSharedPrefixSummary(events);
        expect(summary.streams[0]?.summary?.kvBytesSaved).toBe(512);
    });

    it("wires verifyTokenMetricsParity and xray3dPreparationStats into ObservatoryApp and Diagnostics view", async () => {
        const store = new SessionStore();
        store.append([
            makeEvent(1, "session.started", { text_capture: "off" }),
            makeEvent(2, "request.started", { model: "qwen", prompt_tokens: 8 }),
            makeEvent(3, "inference.token.generated", { index: 0, tokens: 1, probability: 0.7 }),
            makeEvent(4, "request.completed", { output_tokens: 1 }),
        ]);
        const parity = verifyTokenMetricsParity(store.events);
        expect(parity.ok).toBe(true);
        // Trigger xray3dAt to exercise preparationStats
        xray3dAt(store.events);
        const prepSnapshot = { ...xray3dPreparationStats };
        expect(typeof prepSnapshot.preparedViews).toBe("number");

        await withFakeDomAsync(async (byId) => {
            const diagEl = makeFakeEl("div", "view-diagnostics");
            diagEl.hidden = false;
            byId.set("view-diagnostics", diagEl);
            for (const id of ["view-overview", "view-timeline", "view-agents", "view-compare", "view-inference3d", "view-xray3d"]) {
                const el = makeFakeEl("div", id);
                el.hidden = true;
                byId.set(id, el);
            }

            const cursor = new ReplayCursor(store.events);
            let calledParity = 0;
            const fakeTabs = new ViewTabsController([], {
                getStore: () => store,
                getCursor: () => cursor,
                getSelectedId: () => null,
                isFollow: () => true,
                describeSource: () => "test",
                getXray3dPrepStats: () => prepSnapshot,
                getExportFilterCacheWarm: () => false,
                runTokenMetricsParityCheck: () => {
                    calledParity += 1;
                    return verifyTokenMetricsParity(store.events);
                },
                healthByInstance: () => ({ map: new Map(), levels: new Map(), stamp: "" }),
                setHighlighted: () => {},
                selectEventById: () => {},
                selectEvent: () => {},
                seekTo: () => {},
                onRender: () => {},
                onLiveRender: () => {},
            });

            (fakeTabs as unknown as { renderDiagnostics(): void }).renderDiagnostics();
            const prepEl = diagEl.querySelector('[data-testid="diagnostics-xray3d-prep"]');
            expect(prepEl).not.toBeNull();
            const prepText = prepEl?.children.map((c) => c.textContent ?? "").join(" ") ?? "";
            expect(prepText).toContain("3D Memory prep:");
            expect(prepText).toContain("export cache cold");

            const paritySection = diagEl.querySelector('[data-testid="diagnostics-token-metrics-parity"]');
            expect(paritySection).not.toBeNull();

            // Exercise ObservatoryApp.runTokenMetricsParityCheck & developerXray3dPrepStats
            const fakeApp = Object.create(ObservatoryApp.prototype) as {
                store: SessionStore;
                viewTabs: ViewTabsController;
                runTokenMetricsParityCheck: ObservatoryApp["runTokenMetricsParityCheck"];
                developerXray3dPrepStats: ObservatoryApp["developerXray3dPrepStats"];
            };
            fakeApp.store = store;
            fakeApp.viewTabs = fakeTabs;
            const appReport = fakeApp.runTokenMetricsParityCheck();
            expect(appReport.ok).toBe(true);
            expect(fakeApp.developerXray3dPrepStats.preparedViews).toBe(prepSnapshot.preparedViews);

            const resultEl = diagEl.querySelector('[data-testid="token-metrics-parity-result"]');
            expect(resultEl).not.toBeNull();
            expect(resultEl?.getAttribute("data-ok")).toBe("true");
            expect(resultEl?.textContent).toContain("Token parity: ok");

            const btn = diagEl.querySelector('[data-testid="token-metrics-parity-check-btn"]');
            btn?.click();
            await Promise.resolve();
            await Promise.resolve();
            expect(calledParity).toBe(1);
        });
    });
});
