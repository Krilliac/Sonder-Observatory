import { describe, expect, it, vi } from "vitest";
import { assessExportSensitivity, verifyExportSensitivityCacheParity } from "../src/export/sensitivity";
import type { RecentRecording, RecordingManifestPreview } from "../src/integrations/desktop";
import { DesktopIntegration, RECENT_CLEAR, type DesktopBridge } from "../src/integrations/desktopUi";
import { LiveIngestClient } from "../src/ingest/live/client";
import {
    PREDICTION_REPROMPT_STATUS_SCHEMA,
    W2_REPACK_BUNDLE_LINK_SCHEMA,
    parseHealth,
    parseNode,
    parsePredictionRepromptEnvelope,
    parsePredictionRepromptStatus,
    parseW2RepackBundleStatus,
} from "../src/ingest/live/health";
import type { ProducerConnection } from "../src/ingest/live/manager";
import { renderInspector } from "../src/inspector/inspector";
import type { ObservatoryEvent } from "../src/protocol/events";
import { eventCplmTelemetry, eventSupportTilt } from "../src/query/sharedPrefix";
import type { ActiveRequestsSnapshot } from "../src/renderer/activeRequests";
import { ObservatoryApp } from "../src/renderer/app";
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

function withFakeDom<T>(fn: (byId: Map<string, FakeEl>) => T): T {
    const prevDoc = globalThis.document;
    const byId = new Map<string, FakeEl>();
    const fakeDoc = {
        activeElement: null as FakeEl | null,
        createElement: (tag: string) => makeFakeEl(tag),
        createTextNode: (text: string) => {
            const node = makeFakeEl("#text");
            node.textContent = text;
            return node;
        },
        getElementById: (id: string) => byId.get(id) ?? null,
        querySelector: () => null,
    };
    (globalThis as unknown as { document: unknown }).document = fakeDoc;
    try {
        return fn(byId);
    } finally {
        (globalThis as unknown as { document: unknown }).document = prevDoc;
    }
}

async function withFakeDomAsync<T>(fn: (byId: Map<string, FakeEl>) => Promise<T>): Promise<T> {
    const prevDoc = globalThis.document;
    const byId = new Map<string, FakeEl>();
    const fakeDoc = {
        activeElement: null as FakeEl | null,
        createElement: (tag: string) => makeFakeEl(tag),
        createTextNode: (text: string) => {
            const node = makeFakeEl("#text");
            node.textContent = text;
            return node;
        },
        getElementById: (id: string) => byId.get(id) ?? null,
        querySelector: () => null,
    };
    (globalThis as unknown as { document: unknown }).document = fakeDoc;
    try {
        return await fn(byId);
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

function makeW2Bundle(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        status: "verified",
        schema: W2_REPACK_BUNDLE_LINK_SCHEMA,
        format: "pq2_0",
        blocks: 512,
        had32_groups: 2048,
        wire_bytes: 17408,
        execution_tier: "IGPU_RDNA2_AUX",
        ...overrides,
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

function makeMaskedPayload(): Record<string, unknown> {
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
    };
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

describe("Wave-15Q Group A: sonder.runtime.prediction_reprompt_status/1 & w2_bundle", () => {
    it("accepts valid flat and wrapped payloads (armed, disarmed, and masked scopes)", () => {
        const armed = parsePredictionRepromptStatus(makePredictionRepromptPayload());
        expect(armed).not.toBeNull();
        expect(armed?.schema).toBe(PREDICTION_REPROMPT_STATUS_SCHEMA);
        expect(armed?.prediction.hitRate).toBe(0.82);
        expect(armed?.w2Bundle?.executionTier).toBe("IGPU_RDNA2_AUX");

        const wrapped = parsePredictionRepromptEnvelope({
            prediction_reprompt_status: makePredictionRepromptPayload(),
        });
        expect(wrapped).toEqual(armed);

        const flatEnv = parsePredictionRepromptEnvelope(makePredictionRepromptPayload());
        expect(flatEnv).toEqual(armed);

        const disarmed = makePredictionRepromptPayload({
            prediction: {
                status: "disabled",
                authorized: true,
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
                status: "unbound",
                lease_state: "idle",
                active_generation: 0,
                revocations_emitted: 0,
                revocations_http_200: 0,
                revocations_failed: 0,
                last_revoke_generation: 0,
                fdr_upper_bound: null,
                scope_sha256_prefix: null,
            },
            w2_bundle: null,
        });
        expect(parsePredictionRepromptStatus(disarmed)).not.toBeNull();

        const masked = parsePredictionRepromptStatus(makeMaskedPayload());
        expect(masked).not.toBeNull();
        expect(masked?.authorizedScopeOk).toBe(false);
        expect(masked?.kvPrefixHook.leaseState).toBe("masked");
    });

    it("rejects Symbol own keys, non-enumerable own keys, missing keys, and extra keys", () => {
        const sym = Symbol("hidden");

        // Top-level Symbol & non-enumerable
        const symTop = makePredictionRepromptPayload();
        (symTop as Record<symbol, unknown>)[sym] = true;
        expect(parsePredictionRepromptStatus(symTop)).toBeNull();

        const nonEnumTop = makePredictionRepromptPayload();
        Object.defineProperty(nonEnumTop, "extra", { value: 1, enumerable: false });
        expect(parsePredictionRepromptStatus(nonEnumTop)).toBeNull();

        // Envelope Symbol & non-enumerable
        const symEnv = { prediction_reprompt_status: makePredictionRepromptPayload() };
        (symEnv as Record<symbol, unknown>)[sym] = 1;
        expect(parsePredictionRepromptEnvelope(symEnv)).toBeNull();

        const nonEnumEnv = {};
        Object.defineProperty(nonEnumEnv, "prediction_reprompt_status", {
            value: makePredictionRepromptPayload(),
            enumerable: false,
        });
        expect(parsePredictionRepromptEnvelope(nonEnumEnv)).toBeNull();

        // Nested objects Symbol & non-enumerable
        const badPred = makePredictionRepromptPayload();
        ((badPred.prediction as Record<symbol, unknown>)[sym]) = 1;
        expect(parsePredictionRepromptStatus(badPred)).toBeNull();

        const badKv = makePredictionRepromptPayload();
        Object.defineProperty(badKv.kv_prefix_hook, "active_generation", { value: 7, enumerable: false });
        expect(parsePredictionRepromptStatus(badKv)).toBeNull();

        const badHooks = makePredictionRepromptPayload();
        ((badHooks.reprompt_hooks as Record<symbol, unknown>)[sym]) = 1;
        expect(parsePredictionRepromptStatus(badHooks)).toBeNull();

        // w2_bundle Symbol & non-enumerable & missing/extra
        const symBundle = makeW2Bundle();
        (symBundle as Record<symbol, unknown>)[sym] = "x";
        expect(parseW2RepackBundleStatus(symBundle)).toBeNull();

        const nonEnumBundle = makeW2Bundle();
        Object.defineProperty(nonEnumBundle, "wire_bytes", { value: 17408, enumerable: false });
        expect(parseW2RepackBundleStatus(nonEnumBundle)).toBeNull();

        const extraBundle = makeW2Bundle({ extra: 1 });
        expect(parseW2RepackBundleStatus(extraBundle)).toBeNull();

        const missingKey = makePredictionRepromptPayload();
        delete missingKey.w2_bundle;
        expect(parsePredictionRepromptStatus(missingKey)).toBeNull();
    });

    it("enforces prediction, KV conservation, Wilson/FDR, masked scope, scrub, and w2_bundle invariants", () => {
        // top1_hits + top1_misses > total_observations
        const badObs = makePredictionRepromptPayload();
        (badObs.prediction as Record<string, unknown>).top1_hits = 60;
        (badObs.prediction as Record<string, unknown>).top1_misses = 41;
        expect(parsePredictionRepromptStatus(badObs)).toBeNull();

        // total_observations === 0 requires hit_rate === null
        const badZeroHit = makePredictionRepromptPayload();
        Object.assign(badZeroHit.prediction as object, {
            total_observations: 0,
            top1_hits: 0,
            top1_misses: 0,
            hit_rate: 0,
        });
        expect(parsePredictionRepromptStatus(badZeroHit)).toBeNull();

        // last_revoke_generation conservation
        const badRevokeGen0 = makePredictionRepromptPayload();
        Object.assign(badRevokeGen0.kv_prefix_hook as object, {
            revocations_emitted: 0,
            revocations_http_200: 0,
            revocations_failed: 0,
            last_revoke_generation: 1,
        });
        expect(parsePredictionRepromptStatus(badRevokeGen0)).toBeNull();

        const badRevokeGen1 = makePredictionRepromptPayload();
        Object.assign(badRevokeGen1.kv_prefix_hook as object, {
            revocations_emitted: 1,
            revocations_http_200: 1,
            revocations_failed: 0,
            last_revoke_generation: 0,
        });
        expect(parsePredictionRepromptStatus(badRevokeGen1)).toBeNull();

        // Wilson LCB + FDR mismatch
        const badFdr = makePredictionRepromptPayload();
        (badFdr.kv_prefix_hook as Record<string, unknown>).fdr_upper_bound = 0.2;
        expect(parsePredictionRepromptStatus(badFdr)).toBeNull();

        // Authorized scope cannot be masked
        const badLease = makePredictionRepromptPayload();
        (badLease.kv_prefix_hook as Record<string, unknown>).lease_state = "masked";
        expect(parsePredictionRepromptStatus(badLease)).toBeNull();

        // Unmasked counters on authorized_scope_ok: false
        const leakyMasked = makeMaskedPayload();
        (leakyMasked.reprompt_hooks as Record<string, unknown>).active_watches = 1;
        expect(parsePredictionRepromptStatus(leakyMasked)).toBeNull();

        const leakyMaskedPred = makeMaskedPayload();
        (leakyMaskedPred.prediction as Record<string, unknown>).stale_revokes = 1;
        expect(parsePredictionRepromptStatus(leakyMaskedPred)).toBeNull();

        // Raw URLs, Windows/POSIX paths, control chars, secrets rejected
        expect(parsePredictionRepromptStatus(makePredictionRepromptPayload({ headline: "https://leak.example/x" }))).toBeNull();
        expect(parsePredictionRepromptStatus(makePredictionRepromptPayload({ headline: "D:\\private\\model.gguf" }))).toBeNull();
        expect(parsePredictionRepromptStatus(makePredictionRepromptPayload({ headline: "file /var/log/secret.log" }))).toBeNull();
        const fakeSecret = ["sk", "proj", "0123456789abcdefghij1234"].join("-");
        expect(parsePredictionRepromptStatus(makePredictionRepromptPayload({ headline: `Bearer ${fakeSecret}` }))).toBeNull();

        // Watch/wakeup bounds
        const badWatches = makePredictionRepromptPayload();
        (badWatches.reprompt_hooks as Record<string, unknown>).active_watches = 65;
        expect(parsePredictionRepromptStatus(badWatches)).toBeNull();

        const badPending = makePredictionRepromptPayload();
        (badPending.reprompt_hooks as Record<string, unknown>).pending_wakeups = 65;
        expect(parsePredictionRepromptStatus(badPending)).toBeNull();

        // Authorized scope cannot report unauthorized_scope on any sub-section
        for (const section of ["prediction", "kv_prefix_hook", "reprompt_hooks"] as const) {
            const badAuthStatus = makePredictionRepromptPayload();
            (badAuthStatus[section] as Record<string, unknown>).status = "unauthorized_scope";
            expect(parsePredictionRepromptStatus(badAuthStatus)).toBeNull();
        }

        // KV revocation conservation: http_200 + failed > emitted
        const badKvSum = makePredictionRepromptPayload();
        Object.assign(badKvSum.kv_prefix_hook as object, {
            revocations_emitted: 3,
            revocations_http_200: 2,
            revocations_failed: 2,
            last_revoke_generation: 1,
        });
        expect(parsePredictionRepromptStatus(badKvSum)).toBeNull();

        // Invalid scope_sha256_prefix rejected
        for (const badPrefix of ["0123456789AB", "0123456789a", "0123456789abc", "zzzzzzzzzzzz"]) {
            const badSha = makePredictionRepromptPayload();
            (badSha.kv_prefix_hook as Record<string, unknown>).scope_sha256_prefix = badPrefix;
            expect(parsePredictionRepromptStatus(badSha)).toBeNull();
        }

        // Control char in headline rejected
        expect(parsePredictionRepromptStatus(makePredictionRepromptPayload({ headline: "line1\nline2" }))).toBeNull();
        expect(parsePredictionRepromptStatus(makePredictionRepromptPayload({ headline: "bad\u0000byte" }))).toBeNull();

        // total_observations > 0 with hit_rate: null rejected
        const badNullHitRate = makePredictionRepromptPayload();
        (badNullHitRate.prediction as Record<string, unknown>).hit_rate = null;
        expect(parsePredictionRepromptStatus(badNullHitRate)).toBeNull();

        // w2_bundle pq2_0 & q4_0 byte/group math + <2048 CPU_CCD1_AVX2 floor
        expect(parseW2RepackBundleStatus(makeW2Bundle({ format: "pq2_0", blocks: 256, had32_groups: 1024, wire_bytes: 256 * 34, execution_tier: "CPU_CCD1_AVX2" }))).not.toBeNull();
        expect(parseW2RepackBundleStatus(makeW2Bundle({ format: "q4_0", blocks: 2048, had32_groups: 2048, wire_bytes: 2048 * 18, execution_tier: "IGPU_RDNA2_AUX" }))).not.toBeNull();
        expect(parseW2RepackBundleStatus(makeW2Bundle({ format: "pq2_0", blocks: 256, had32_groups: 1024, wire_bytes: 256 * 34, execution_tier: "IGPU_RDNA2_AUX" }))).toBeNull();
        expect(parseW2RepackBundleStatus(makeW2Bundle({ status: "unlinked", schema: null, format: "pq2_0", blocks: 100, had32_groups: 400, wire_bytes: 3400, execution_tier: "IGPU_RDNA2_AUX" }))).toBeNull();
        expect(parseW2RepackBundleStatus(makeW2Bundle({ format: "q4_0", blocks: 2048, had32_groups: 2048, wire_bytes: 2048 * 18 + 1 }))).toBeNull();
        expect(parseW2RepackBundleStatus(makeW2Bundle({ format: "pq2_0", blocks: 512, had32_groups: 2047, wire_bytes: 512 * 34 }))).toBeNull();
    });

    it("enforces fail-closed LiveIngestClient validation and sensitivity capture-off / secret-scan fallthrough", async () => {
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

        const goodEv = makeEvent(1, "runtime.prediction_reprompt.status", {
            prediction_reprompt_status: makePredictionRepromptPayload(),
        });
        const goodParts = Array.from(decodeLine(JSON.stringify(goodEv)));
        expect(goodParts.filter((p) => typeof p === "object" && p !== null && "event" in p)).toHaveLength(1);
        await client.flush();
        expect(rejected).toHaveLength(0);

        const badEv = makeEvent(2, "runtime.prediction_reprompt.status", {
            prediction_reprompt_status: makePredictionRepromptPayload({ headline: "https://leak.example" }),
        });
        Array.from(decodeLine(JSON.stringify(badEv)));
        await client.flush();
        expect(rejected).toHaveLength(1);
        expect(rejected[0]).toContain("runtime.prediction_reprompt.status");

        const badAttrEv = makeEvent(3, "diagnostic.heartbeat", {
            prediction_reprompt_status: { schema: "wrong" },
        });
        Array.from(decodeLine(JSON.stringify(badAttrEv)));
        await client.flush();
        expect(rejected).toHaveLength(2);
        expect(rejected[1]).toContain("prediction_reprompt_status");

        // Sensitivity under capture-off
        const sessionStart = makeEvent(1, "session.started", { text_capture: "off" });
        const validWrapped = makeEvent(2, "runtime.prediction_reprompt.status", {
            prediction_reprompt_status: makePredictionRepromptPayload(),
        });
        const validFlat = makeEvent(3, "runtime.prediction_reprompt.status", makePredictionRepromptPayload());
        const clean = assessExportSensitivity([sessionStart, validWrapped, validFlat]);
        expect(clean.unrecognizedTextEvents ?? 0).toBe(0);
        expect(clean.secretEvents).toBe(0);
        expect(clean.sensitive).toBe(false);

        const fakeSecret = ["sk", "proj", "0123456789abcdefghij1234"].join("-");
        const malformedSecret = makeEvent(4, "runtime.prediction_reprompt.status", {
            prediction_reprompt_status: makePredictionRepromptPayload({ headline: `Bearer ${fakeSecret}` }),
        });
        const dirty = assessExportSensitivity([sessionStart, malformedSecret]);
        expect(dirty.unrecognizedText).toBe(true);
        expect(dirty.unrecognizedTextEvents).toBe(1);
        expect(dirty.secrets).toBe(true);
        expect(dirty.secretEvents).toBe(1);
    });

    it("renders [data-testid=\"producer-prediction-reprompt\"] and [data-testid=\"producer-w2-bundle\"] in ProducersPanel", () => {
        const health = parseHealth({
            backends: [],
            models: [],
            prediction_reprompt_status: makePredictionRepromptPayload(),
        });
        expect(health?.predictionRepromptStatus).toBeDefined();
        const node = parseNode({
            schema: "sonder.inference.node/1",
            gpus: [],
            prediction_reprompt_status: makePredictionRepromptPayload(),
        });
        expect(node?.predictionRepromptStatus).toBeDefined();

        const conn = makeConnection(health);
        const rows = producerBackendDiagnostics(conn);
        expect(rows?.some(([k]) => k === "prediction_reprompt")).toBe(true);
        expect(rows?.some(([k]) => k === "w2_bundle")).toBe(true);

        withFakeDom(() => {
            const panel = new ProducersPanel({
                onDisconnect: () => {},
                onReconnect: () => {},
                onEdit: () => {},
                onRemove: () => {},
            });
            panel.update([producerCardModel(conn)]);
            const root = panel.element as unknown as FakeEl;
            const prEl = root.querySelector('[data-testid="producer-prediction-reprompt"]');
            expect(prEl).not.toBeNull();
            expect(prEl?.textContent).toContain("scope ok");
            expect(prEl?.textContent).toContain("82.0% hit");
            expect(prEl?.textContent).toContain("P4 armed 75.0%");
            expect(prEl?.textContent).toContain("KV gen 7 (3/4 HTTP 200)");
            expect(prEl?.textContent).toContain("5w/2p/14d/6r");

            const w2El = root.querySelector('[data-testid="producer-w2-bundle"]');
            expect(w2El).not.toBeNull();
            expect(w2El?.textContent).toContain("verified");
            expect(w2El?.textContent).toContain("pq2_0");
            expect(w2El?.textContent).toContain("2048 groups");
            expect(w2El?.textContent).toContain("17408 B");
            expect(w2El?.textContent).toContain("IGPU_RDNA2_AUX");

            // Also renders when health is null and node carries predictionRepromptStatus
            const nodeOnlyConn = { ...makeConnection(null), node };
            const nodeOnlyRows = producerBackendDiagnostics(nodeOnlyConn);
            expect(nodeOnlyRows?.some(([k]) => k === "prediction_reprompt")).toBe(true);
            expect(nodeOnlyRows?.some(([k]) => k === "w2_bundle")).toBe(true);
            const nodePanel = new ProducersPanel({
                onDisconnect: () => {},
                onReconnect: () => {},
                onEdit: () => {},
                onRemove: () => {},
            });
            nodePanel.update([producerCardModel(nodeOnlyConn)]);
            const nodeRoot = nodePanel.element as unknown as FakeEl;
            expect(nodeRoot.querySelector('[data-testid="producer-prediction-reprompt"]')?.textContent).toContain("82.0% hit");
            expect(nodeRoot.querySelector('[data-testid="producer-w2-bundle"]')?.textContent).toContain("IGPU_RDNA2_AUX");
        });
    });
});

describe("Wave-15Q Group C: Wave-13 Observatory AST Orphans", () => {
    it("wires eventSupportTilt in eventCplmTelemetry and renderInspector [data-testid=\"inspector-cplm-tilt\"]", () => {
        const tokenEv = makeEvent(1, "inference.token.generated", {
            index: 0,
            tokens: 1,
            probability: 0.6,
            cplm_copy_gate: 0.5,
            cplm_novel_lex_alpha: 0.25,
            cplm_support_tilt: 0.375,
        });
        expect(eventSupportTilt(tokenEv)).toBe(0.375);
        expect(eventCplmTelemetry(tokenEv)?.supportTilt).toBe(0.375);

        withFakeDom(() => {
            const nodes = renderInspector(tokenEv, [tokenEv], {
                relativeTime: () => "0ms",
                onSelect: () => {},
                onClose: () => {},
            }) as unknown as FakeEl[];
            const container = makeFakeEl("div");
            container.append(...nodes);
            const tiltEl = container.querySelector('[data-testid="inspector-cplm-tilt"]');
            expect(tiltEl).not.toBeNull();
            expect(tiltEl?.textContent).toBe("+0.375");
        });
    });

    it("wires activeRequestsSnapshot and verifyExportSensitivityCacheParity into ViewTabsController Diagnostics", async () => {
        const events = [
            makeEvent(1, "session.started", { text_capture: "off" }),
            makeEvent(2, "request.started", { model: "qwen", prompt_tokens: 8 }),
        ];
        const store = new SessionStore();
        store.append(events);
        const cursor = new ReplayCursor(store.events);
        const snapshot: ActiveRequestsSnapshot = Object.freeze({
            storeGeneration: store.generation,
            storeVersion: store.version,
            cursorVisibleCount: 2,
            cursorMonoNs: 2_000_000,
            totalActive: 2,
            items: Object.freeze([
                {
                    key: "k1",
                    requestId: "r1",
                    producer: "sonder-runtime",
                    nodeId: "node-a",
                    restartGeneration: 1,
                    phase: "prefill" as const,
                    startNs: 1_000_000,
                    lastNs: 1_500_000,
                },
                {
                    key: "k2",
                    requestId: "r2",
                    producer: "sonder-inference",
                    nodeId: "node-a",
                    restartGeneration: 2,
                    phase: "decode" as const,
                    startNs: 1_200_000,
                    lastNs: 2_000_000,
                },
            ]),
            truncated: false,
        });

        await withFakeDomAsync(async (byId) => {
            for (const viewId of ["overview", "events", "3d", "xray3d", "diagnostics", "agents", "compare"]) {
                byId.set(`tab-${viewId}`, makeFakeEl("button", `tab-${viewId}`));
                const viewEl = makeFakeEl("div", `view-${viewId}`);
                viewEl.hidden = viewId !== "diagnostics";
                byId.set(`view-${viewId}`, viewEl);
            }
            byId.set("extra-panels", makeFakeEl("div", "extra-panels"));
            const diagView = byId.get("view-diagnostics")!;
            const paritySpy = vi.fn(() => verifyExportSensitivityCacheParity(store.events));

            const tabs = new ViewTabsController([], {
                getStore: () => store,
                getCursor: () => cursor,
                getSelectedId: () => null,
                isFollow: () => true,
                describeSource: () => "test",
                getActiveRequestsSnapshot: () => snapshot,
                runExportSensitivityParityCheck: paritySpy,
                healthByInstance: () => ({ map: new Map(), levels: new Map(), stamp: "" }),
                setHighlighted: () => {},
                selectEventById: () => {},
                selectEvent: () => {},
                seekTo: () => {},
                onRender: () => {},
                onLiveRender: () => {},
            });

            tabs.render("diagnostics", store.events);
            const activeReqEl = diagView.querySelector('[data-testid="diagnostics-active-requests"]');
            expect(activeReqEl).not.toBeNull();
            expect(activeReqEl?.dataset.activeCount).toBe("2");
            expect(activeReqEl?.dataset.producerCount).toBe("2");
            expect(activeReqEl?.dataset.maxRestartGeneration).toBe("2");
            expect(activeReqEl?.children[0]?.textContent).toContain("2 in-flight · 2 producers");

            const paritySection = diagView.querySelector('[data-testid="diagnostics-sensitivity-parity"]');
            expect(paritySection).not.toBeNull();
            const btn = diagView.querySelector('[data-testid="sensitivity-parity-check-btn"]');
            expect(btn).not.toBeNull();
            btn?.click();
            await new Promise((r) => setTimeout(r, 0));
            expect(paritySpy).toHaveBeenCalledTimes(1);

            const resultEl = diagView.querySelector('[data-testid="sensitivity-parity-result"]');
            expect(resultEl).not.toBeNull();
            expect(resultEl?.dataset.ok).toBe("true");
            expect(resultEl?.textContent).toContain("Parity: ok");
            expect(resultEl?.textContent).toContain("listenerDelta 0");

            // Rejected parity check promise produces safe fallback status without unhandled rejection
            const failingTabs = new ViewTabsController([], {
                getStore: () => store,
                getCursor: () => cursor,
                getSelectedId: () => null,
                isFollow: () => true,
                describeSource: () => "test",
                runExportSensitivityParityCheck: () => Promise.reject(new Error("boom")),
                healthByInstance: () => ({ map: new Map(), levels: new Map(), stamp: "" }),
                setHighlighted: () => {},
                selectEventById: () => {},
                selectEvent: () => {},
                seekTo: () => {},
                onRender: () => {},
                onLiveRender: () => {},
            });
            failingTabs.render("diagnostics", store.events);
            diagView.querySelector('[data-testid="sensitivity-parity-check-btn"]')?.click();
            await new Promise((r) => setTimeout(r, 0));
            const errEl = diagView.querySelector('[data-testid="sensitivity-parity-result"]');
            expect(errEl?.dataset.ok).toBe("false");
            expect(errEl?.textContent).toBe("Parity: unavailable (check failed)");

            // Direct ObservatoryApp.runExportSensitivityParityCheck() invocation
            const app = new ObservatoryApp(makeFakeEl("div") as unknown as HTMLElement, [], { storage: null });
            const appStore = (app as unknown as { store: SessionStore }).store;
            appStore.append(events);
            const appParity = await app.runExportSensitivityParityCheck();
            expect(appParity.ok).toBe(true);
            expect(appParity.listenerDelta).toBe(0);
            expect(diagView.querySelector('[data-testid="sensitivity-parity-result"]')?.textContent).toContain("Parity: ok");
        });
    });

    it("wires DesktopIntegration.previewManifest via previewRecentFolder without disturbing open flows", async () => {
        const recent: RecentRecording[] = [
            { id: "file-1", name: "a.sobs", kind: "file", available: true },
            { id: "dir-missing", name: "gone", kind: "folder", available: false },
            { id: "dir-ok", name: "session-folder", kind: "folder", available: true },
        ];
        const previewRecordingManifest = vi.fn(
            async (): Promise<RecordingManifestPreview> => ({
                status: "ok",
                entry: "manifest.json",
                format: "sobs",
                sessionId: "sess-dir",
                eventCount: 12,
                createdAt: null,
                capturePolicy: "off",
                synthetic: false,
                error: null,
            }),
        );
        const fakeApi: DesktopBridge = {
            isDesktop: () => true,
            getLaunchInfo: async () => null,
            openRecordingNative: async () => null,
            listRecentRecordings: async () => recent,
            openRecentRecordingText: async () => ({ text: "", label: "" }),
            clearRecentRecordings: async () => undefined,
            readGrantText: async () => ({ text: "", label: "" }),
            previewRecordingManifest,
        };

        await withFakeDomAsync(async (byId) => {
            const capture = makeFakeEl("span", "capture-badge");
            const input = makeFakeEl("input", "file-input");
            byId.set("capture-badge", capture);
            byId.set("file-input", input);

            const integration = new DesktopIntegration({ openRecordingText: vi.fn() }, globalThis.document, fakeApi);
            await integration.mount();

            // Focusing idle select must not call previewRecordingManifest
            const select = input.siblingsAfter[0]!;
            const status = input.siblingsAfter[1]!;
            select.dispatchEvent({ type: "focus" });
            await new Promise((r) => setTimeout(r, 0));
            expect(previewRecordingManifest).not.toHaveBeenCalled();

            // Non-folder & missing folder return null without invoking bridge
            expect(await integration.previewRecentFolder("file-1")).toBeNull();
            expect(await integration.previewRecentFolder("dir-missing")).toBeNull();
            expect(await integration.previewRecentFolder(RECENT_CLEAR)).toBeNull();
            expect(previewRecordingManifest).not.toHaveBeenCalled();

            // Pointerenter with data-preview-recent triggers folder preview
            select.dataset.previewRecent = "dir-ok";
            select.dispatchEvent({ type: "pointerenter" });
            await new Promise((r) => setTimeout(r, 0));
            expect(previewRecordingManifest).toHaveBeenCalledWith({
                id: "dir-ok",
                name: "session-folder",
                kind: "folder",
            });
            expect(status.textContent).toBe("preview: sess-dir · 12 events · off");
            expect(status.hidden).toBe(false);
        });
    });

    it("does not let focus/pointerenter passive previews cancel in-flight openNative, openRecent, or applyLaunch", async () => {
        const recent: RecentRecording[] = [
            { id: "dir-ok", name: "session-folder", kind: "folder", available: true },
        ];
        const deferred = <T,>() => {
            let resolve!: (v: T) => void;
            const promise = new Promise<T>((r) => {
                resolve = r;
            });
            return { promise, resolve };
        };

        const previewRecordingManifest = vi.fn(
            async (): Promise<RecordingManifestPreview> => ({
                status: "ok",
                entry: "manifest.json",
                format: "sobs",
                sessionId: "sess-passive",
                eventCount: 99,
                createdAt: null,
                capturePolicy: "off",
                synthetic: false,
                error: null,
            }),
        );

        // 1. openNative in flight
        const nativeOpen = deferred<{ text: string; label: string } | null>();
        const openedNative: string[] = [];
        await withFakeDomAsync(async (byId) => {
            byId.set("capture-badge", makeFakeEl("span", "capture-badge"));
            const input = makeFakeEl("input", "file-input");
            byId.set("file-input", input);
            const integration = new DesktopIntegration(
                { openRecordingText: (_t, label) => openedNative.push(label) },
                globalThis.document,
                {
                    isDesktop: () => true,
                    getLaunchInfo: async () => null,
                    openRecordingNative: () => nativeOpen.promise,
                    listRecentRecordings: async () => recent,
                    openRecentRecordingText: async () => ({ text: "", label: "" }),
                    clearRecentRecordings: async () => undefined,
                    readGrantText: async () => ({ text: "", label: "" }),
                    previewRecordingManifest,
                },
            );
            await integration.mount();
            const select = input.siblingsAfter[0]!;
            select.dataset.previewRecent = "dir-ok";

            const pending = integration.openNative();
            select.dispatchEvent({ type: "focus" });
            select.dispatchEvent({ type: "pointerenter" });
            expect(previewRecordingManifest).not.toHaveBeenCalled();
            nativeOpen.resolve({ text: "{}\n", label: "native.sobs" });
            await pending;
            expect(openedNative).toEqual(["native.sobs"]);
        });

        // 2. openRecent in flight
        const recentOpen = deferred<{ text: string; label: string }>();
        const openedRecent: string[] = [];
        await withFakeDomAsync(async (byId) => {
            byId.set("capture-badge", makeFakeEl("span", "capture-badge"));
            const input = makeFakeEl("input", "file-input");
            byId.set("file-input", input);
            const integration = new DesktopIntegration(
                { openRecordingText: (_t, label) => openedRecent.push(label) },
                globalThis.document,
                {
                    isDesktop: () => true,
                    getLaunchInfo: async () => null,
                    openRecordingNative: async () => null,
                    listRecentRecordings: async () => recent,
                    openRecentRecordingText: () => recentOpen.promise,
                    clearRecentRecordings: async () => undefined,
                    readGrantText: async () => ({ text: "", label: "" }),
                    previewRecordingManifest,
                },
            );
            await integration.mount();
            const select = input.siblingsAfter[0]!;
            select.dataset.previewRecent = "dir-ok";

            const pending = integration.openRecent("dir-ok");
            select.dispatchEvent({ type: "focus" });
            select.dispatchEvent({ type: "pointerenter" });
            expect(previewRecordingManifest).not.toHaveBeenCalled();
            recentOpen.resolve({ text: "{}\n", label: "recent.sobs" });
            await pending;
            expect(openedRecent).toEqual(["recent.sobs"]);
        });

        // 3. applyLaunch (--open) in flight
        const launchOpen = deferred<{ text: string; label: string }>();
        const openedLaunch: string[] = [];
        await withFakeDomAsync(async (byId) => {
            byId.set("capture-badge", makeFakeEl("span", "capture-badge"));
            const input = makeFakeEl("input", "file-input");
            byId.set("file-input", input);
            const integration = new DesktopIntegration(
                { openRecordingText: (_t, label) => openedLaunch.push(label) },
                globalThis.document,
                {
                    isDesktop: () => true,
                    getLaunchInfo: async () => ({
                        connect: null,
                        session: null,
                        capability: null,
                        open: { id: "dir-ok", name: "launch-dir", kind: "folder" },
                        warnings: [],
                    }),
                    openRecordingNative: async () => null,
                    listRecentRecordings: async () => recent,
                    openRecentRecordingText: async () => ({ text: "", label: "" }),
                    clearRecentRecordings: async () => undefined,
                    readGrantText: () => launchOpen.promise,
                    previewRecordingManifest,
                },
            );
            const mounting = integration.mount();
            await new Promise((r) => setTimeout(r, 0));
            const select = input.siblingsAfter[0]!;
            select.dataset.previewRecent = "dir-ok";
            select.dispatchEvent({ type: "focus" });
            select.dispatchEvent({ type: "pointerenter" });
            expect(previewRecordingManifest).not.toHaveBeenCalled();
            launchOpen.resolve({ text: "{}\n", label: "launch.sobs" });
            await mounting;
            expect(openedLaunch).toEqual(["launch.sobs"]);
        });
    });
});
