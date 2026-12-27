import { describe, expect, it } from "vitest";
import { clearExportFilterCache, filterEvents } from "../src/export/filter";
import {
    SECRET_VALUE_PATTERNS,
    assessExportSensitivity,
    verifyExportSensitivityCacheParity,
} from "../src/export/sensitivity";
import {
    KV_PREFIX_INSPECT_RECEIPT_SCHEMA,
    PREDICTION_REPROMPT_STATUS_SCHEMA,
    SHARED_SECRET_VALUE_PATTERNS,
    W2_REPACK_BUNDLE_LINK_SCHEMA,
    W2_REPACK_PLAN_RECEIPT_SCHEMA,
    parsePredictionRepromptStatus,
    parseW2RepackPlanReceipt,
} from "../src/ingest/live/diagnosticsSchemas";
import { parseHealth } from "../src/ingest/live/health";
import type { ProducerConnection } from "../src/ingest/live/manager";
import type { ObservatoryEvent } from "../src/protocol/events";
import { ObservatoryApp } from "../src/renderer/app";
import { ExportDialog } from "../src/renderer/exportDialog";
import { ProducersPanel, producerCardModel } from "../src/renderer/producersPanel";
import { ViewTabsController } from "../src/renderer/viewTabs";
import { ReplayCursor } from "../src/replay/controller";
import { SessionStore } from "../src/replay/session";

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
    checked: boolean;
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
    dispatchEvent(ev: { type: string; preventDefault?: () => void }): boolean;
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
        checked: false,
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
        dispatchEvent(ev) {
            const list = el.listeners[ev.type] ?? [];
            for (const fn of list) fn(ev);
            return true;
        },
        focus() {
            if (el.ownerDocument) {
                (el.ownerDocument as { activeElement: FakeEl | null }).activeElement = el;
            }
        },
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

function withFakeDom<T>(fn: (byId: Map<string, FakeEl>, body: FakeEl, doc: Document) => T): T {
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
        return fn(byId, body, fakeDoc as unknown as Document);
    } finally {
        (globalThis as unknown as { document: unknown }).document = prevDoc;
        if (prevHtmlEl === undefined) {
            delete (globalThis as unknown as { HTMLElement?: unknown }).HTMLElement;
        }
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
        reuse_count: 3,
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
        estimated_ccd1_us: 320,
        estimated_igpu_us: 140,
        reason: "igpu_isolated_above_floor",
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
            scope_sha256_prefix: "0123456789ab",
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
        w2_bundle: {
            status: "verified",
            schema: W2_REPACK_BUNDLE_LINK_SCHEMA,
            format: "pq2_0",
            blocks: 512,
            had32_groups: 2048,
            wire_bytes: 17408,
            execution_tier: "IGPU_RDNA2_AUX",
        },
        ...overrides,
    };
}

function makeConnection(health: ReturnType<typeof parseHealth>): ProducerConnection {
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
        node: null,
    } as unknown as ProducerConnection;
}

describe("Wave-15S Group A: Shared zero-ReDoS secret patterns parity", () => {
    const SECRET_SAMPLES = [
        "tok_ghp_0123456789abcdefghij",
        "ghp_0123456789abcdefghij_ok",
        "err_github_pat_0123456789abcdefghij",
        "ci_glpat-0123456789abcdefghij",
        "key_sk-proj-0123456789abcdefghij",
        "aws_AKIA0123456789ABCDEF",
        "SK-PROJ-0123456789ABCDEFGHIJ",
        "GHP_0123456789ABCDEFGHIJ",
        "GITHUB_PAT_0123456789ABCDEFGHIJ",
        "GLPAT-0123456789ABCDEFGHIJ",
        "AIZA0123456789ABCDEFGHIJKLMNOPQRST",
        "XOXB-1234567890-abcdef",
        "tok_https://alice:hunter2@api.example.com/v1",
        "foo.https://alice:hunter2@api.example.com/v1",
        "1.https://u:p@h",
        "a://b:c@d",
        "postgres://admin:secret@db.internal/app",
        "ftp://u:p@h",
        "Bearer abcdefgh12345678",
        "Basic YWJjZGVmZ2hpamtsbW5v",
        "-----BEGIN PRIVATE KEY-----",
        "eyJabcdefghij.eyJklmnopqrst.uvwxyz01234",
    ];

    const SAFE_SAMPLES = [
        "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        "training_active_zero_vram",
        "cpu_ccd1_faster",
        "igpu_isolated_above_floor",
        "below_2048_floor",
        "node_plan_ready",
        "https://example.com/no-creds",
        "Bearer [redacted]",
    ];

    it("shares the exact canonical pattern array between sensitivity.ts and diagnosticsSchemas.ts", () => {
        expect(SECRET_VALUE_PATTERNS).toBe(SHARED_SECRET_VALUE_PATTERNS);
        expect(SECRET_VALUE_PATTERNS.length).toBe(12);
    });

    it("detects underscore-joined, uppercase, glpat-, and credentialed-URL secrets identically across export and live ingest", () => {
        // Positive controls: valid payloads pass before injecting secrets.
        expect(parseW2RepackPlanReceipt(makeW2TierPlan())).not.toBeNull();
        expect(parsePredictionRepromptStatus(makePredictionRepromptPayload())).not.toBeNull();

        const sessionStart = makeEvent(1, "session.started", { text_capture: "none" });
        for (let i = 0; i < SECRET_SAMPLES.length; i += 1) {
            const sample = SECRET_SAMPLES[i]!;
            // Live ingest rejects via isScrubbedSafeText -> parsePredictionRepromptStatus (headline) and parseW2RepackPlanReceipt (reason)
            expect(
                parsePredictionRepromptStatus(makePredictionRepromptPayload({ headline: sample })),
                `live-headline:${sample}`,
            ).toBeNull();
            expect(parseW2RepackPlanReceipt(makeW2TierPlan({ reason: sample })), `live-reason:${sample}`).toBeNull();
            expect(SECRET_VALUE_PATTERNS.some((re) => re.test(sample)), `shared-re:${sample}`).toBe(true);
            // Export sensitivity flags secret on structural/diagnostic field
            const report = assessExportSensitivity([
                sessionStart,
                makeEvent(i + 2, "route.selected", { reason: sample }),
            ]);
            expect(report.secrets, `export:${sample}`).toBe(true);
            expect(report.sensitive, `sensitive:${sample}`).toBe(true);
        }
    });

    it("never false-positives on canonical sha256 digests or closed W2 reason tokens", () => {
        const sessionStart = makeEvent(1, "session.started", { text_capture: "none" });
        const events: ObservatoryEvent[] = [sessionStart];
        for (let i = 0; i < SAFE_SAMPLES.length; i += 1) {
            const sample = SAFE_SAMPLES[i]!;
            expect(SECRET_VALUE_PATTERNS.some((re) => re.test(sample)), `regex:${sample}`).toBe(false);
            events.push(makeEvent(i + 2, "route.selected", { reason: sample }));
        }
        const report = assessExportSensitivity(events);
        expect(report.secrets).toBe(false);
        expect(report.sensitive).toBe(false);
    });

    it("maintains verifyExportSensitivityCacheParity on both clean and secret-bearing sessions", () => {
        const cleanStore = new SessionStore();
        cleanStore.append([
            makeEvent(1, "session.started", { text_capture: "none" }),
            makeEvent(2, "route.selected", { reason: "training_active_zero_vram" }),
            makeEvent(3, "route.selected", { reason: "cpu_ccd1_faster" }),
        ]);
        const cleanParity = verifyExportSensitivityCacheParity(cleanStore.events);
        expect(cleanParity.ok).toBe(true);
        expect(cleanParity.listenerDelta).toBe(0);
        expect(cleanParity.cached.secrets).toBe(false);

        const secretStore = new SessionStore();
        secretStore.append([
            makeEvent(1, "session.started", { text_capture: "none" }),
            makeEvent(2, "route.selected", { reason: "ci_glpat-0123456789abcdefghij" }),
        ]);
        const secretParity = verifyExportSensitivityCacheParity(secretStore.events);
        expect(secretParity.ok).toBe(true);
        expect(secretParity.listenerDelta).toBe(0);
        expect(secretParity.cached.secrets).toBe(true);
    });

    it("scans 50,000-char adversarial near-miss inputs in linear O(n) time (< 200 ms total)", () => {
        const adversarial = [
            "a.".repeat(25_000),
            "a-".repeat(25_000),
            "a+".repeat(25_000),
            "a1.".repeat(17_000),
            ("eyJ" + "a".repeat(12) + ".").repeat(3_125),
            "ghp_" + "a".repeat(19) + "_" + "ghp_".repeat(2000) + "a".repeat(19),
            ("ghp_" + "a".repeat(19) + "_").repeat(2_084),
            "eyJ" + "a".repeat(50_000),
            "http://user@" + "a".repeat(50_000),
            "http://" + "a:".repeat(25_000),
            "a://b@".repeat(8_400),
            "http://user:pass".repeat(3_200),
            "http://user@host/".repeat(3_000),
            "sk-proj-" + "a".repeat(15) + " ".repeat(49_970),
        ];
        // Warm regex compilation once
        for (const re of SECRET_VALUE_PATTERNS) re.test("warmup_token");

        const t0 = performance.now();
        for (const s of adversarial) {
            for (const re of SECRET_VALUE_PATTERNS) {
                re.test(s);
            }
        }
        const elapsedMs = performance.now() - t0;
        expect(elapsedMs).toBeLessThan(200);
    });
});

describe("Wave-15S Group B: ProducersPanel KV-hint & W2 tier-plan UX badges", () => {
    it("renders residency badge (found vs miss) and isolation badge (protected vs aux-eligible vs CPU fallback)", () => {
        withFakeDom(() => {
            // Case 1: found KV hint + aux-eligible W2 tier plan (training_active=false)
            const auxHealth = parseHealth({
                backends: [],
                models: [],
                kv_hint_inspect: makeKvHintInspect({ found: true, soft_lease_active: true, pin_count: 2, pinned_entries: 4 }),
                w2_tier_plan: makeW2TierPlan({ training_active: false, meets_2048_floor: true, igpu_isolated_verified: true }),
            });
            const auxPanel = new ProducersPanel({ onDisconnect: () => {}, onReconnect: () => {}, onEdit: () => {}, onRemove: () => {} });
            auxPanel.update([producerCardModel(makeConnection(auxHealth))]);
            const auxRoot = auxPanel.element as unknown as FakeEl;
            const kvEl = auxRoot.querySelector('[data-testid="producer-kv-hint-inspect"]');
            expect(kvEl?.textContent).toContain("hit");
            expect(kvEl?.textContent).toContain("512 tok");
            expect(kvEl?.textContent).toContain("DFT 1024 B");
            expect(kvEl?.textContent).toContain("MTP 128");
            const residencyFound = auxRoot.querySelector('[data-testid="producer-kv-hint-residency-badge"]');
            expect(residencyFound?.textContent).toBe("found");
            expect(residencyFound?.dataset.residency).toBe("found");
            expect(kvEl?.children[0]?.textContent).toBe(" ");
            expect(kvEl?.children[1]?.children.filter((c) => c.tag === "#TEXT").length).toBe(4);
            const auxBadge = auxRoot.querySelector('[data-testid="producer-w2-isolation-badge"]');
            expect(auxBadge?.textContent).toBe("aux-eligible");
            expect(auxBadge?.dataset.isolation).toBe("aux-eligible");
            const auxW2El = auxRoot.querySelector('[data-testid="producer-w2-tier-plan"]');
            expect(auxW2El?.children[0]?.textContent).toBe(" ");
            expect(auxW2El?.children[1]?.children.filter((c) => c.tag === "#TEXT").length).toBe(3);

            // Case 2: miss KV hint + live-training protected W2 tier plan (training_active=true)
            const trainHealth = parseHealth({
                backends: [],
                models: [],
                kv_hint_inspect: makeKvHintInspect({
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
                w2_tier_plan: makeW2TierPlan({
                    execution_tier: "CPU_CCD1_AVX2",
                    training_active: true,
                    meets_2048_floor: true,
                    igpu_isolated_verified: true,
                    reason: "training_active_zero_vram",
                }),
            });
            const trainPanel = new ProducersPanel({ onDisconnect: () => {}, onReconnect: () => {}, onEdit: () => {}, onRemove: () => {} });
            trainPanel.update([producerCardModel(makeConnection(trainHealth))]);
            const trainRoot = trainPanel.element as unknown as FakeEl;
            const residencyMiss = trainRoot.querySelector('[data-testid="producer-kv-hint-residency-badge"]');
            expect(residencyMiss?.textContent).toBe("miss");
            expect(residencyMiss?.dataset.residency).toBe("miss");
            const protectedBadge = trainRoot.querySelector('[data-testid="producer-w2-isolation-badge"]');
            expect(protectedBadge?.textContent).toBe("0.0 MiB GPU protected");
            expect(protectedBadge?.dataset.isolation).toBe("protected");
            const w2El = trainRoot.querySelector('[data-testid="producer-w2-tier-plan"]');
            expect(w2El?.textContent).toContain("CPU_CCD1_AVX2");
            expect(w2El?.textContent).toContain("training_active_zero_vram");

            // Case 3: below floor -> CPU fallback
            const fallbackHealth = parseHealth({
                backends: [],
                models: [],
                w2_tier_plan: makeW2TierPlan({
                    execution_tier: "CPU_CCD1_AVX2",
                    blocks: 128,
                    had32_groups: 512,
                    meets_2048_floor: false,
                    training_active: false,
                    reason: "below_2048_floor",
                }),
            });
            const fbPanel = new ProducersPanel({ onDisconnect: () => {}, onReconnect: () => {}, onEdit: () => {}, onRemove: () => {} });
            fbPanel.update([producerCardModel(makeConnection(fallbackHealth))]);
            const fbRoot = fbPanel.element as unknown as FakeEl;
            const fbBadge = fbRoot.querySelector('[data-testid="producer-w2-isolation-badge"]');
            expect(fbBadge?.textContent).toBe("CPU fallback");
            expect(fbBadge?.dataset.isolation).toBe("cpu-only");
        });
    });
});

describe("Wave-15S Group C: 4 Wave-15 Observatory AST orphans wired via ObservatoryApp", () => {
    it("wires CompareController.lastUnitDelta, ExportDialog.lastSubmittedPreviewGeneration, ExportDialog.filterCacheWarm, and SessionStore.historyCopies into Diagnostics", () => {
        clearExportFilterCache();
        withFakeDom((byId, _body, fakeDoc) => {
            for (const viewId of ["overview", "events", "3d", "xray3d", "diagnostics", "agents", "compare"]) {
                byId.set(`tab-${viewId}`, makeFakeEl("button", `tab-${viewId}`));
                const el = makeFakeEl("div", `view-${viewId}`);
                el.hidden = viewId !== "diagnostics";
                byId.set(`view-${viewId}`, el);
            }
            byId.set("extra-panels", makeFakeEl("div", "extra-panels"));
            const diagEl = byId.get("view-diagnostics")!;

            const store = new SessionStore();
            store.reset("fixture", "wave15s");
            store.append([
                makeEvent(1, "session.started", { text_capture: "none" }),
                makeEvent(2, "request.started", { model: "qwen", prompt_tokens: 16 }),
            ]);
            const cursor = new ReplayCursor(store.events);
            const exportDialog = new ExportDialog(fakeDoc, { onExport: () => {} });

            // Warm shared export filter cache and submit export preview to record lastSubmittedPreviewGeneration
            filterEvents(store.events, { text: "request" });
            exportDialog.open("filtered", { events: store.events, range: { text: "request" }, generation: store.generation });
            const form = exportDialog.element.querySelector("form")!;
            form.dispatchEvent({ type: "submit", preventDefault() {} } as unknown as Event);
            expect(exportDialog.lastSubmittedPreviewGeneration).toBe(store.generation);
            expect(exportDialog.filterCacheWarm).toBe(true);

            const fakeCompareDelta = { changedCount: 3, orderChanged: true };
            const fakeComparePanel = { controller: { lastUnitDelta: fakeCompareDelta } };

            const app = Object.create(ObservatoryApp.prototype) as {
                store: SessionStore;
                exportDialog: ExportDialog;
                viewTabs: ViewTabsController;
                timelineMode: "svg" | "canvas" | "unrendered";
                timelineModeGeneration: number;
                readonly developerRenderDiagnostics: ObservatoryApp["developerRenderDiagnostics"];
                readonly exportFilterCacheWarm: ObservatoryApp["exportFilterCacheWarm"];
                readonly exportFilterDiagnostics: ObservatoryApp["exportFilterDiagnostics"];
            };
            app.store = store;
            app.exportDialog = exportDialog;
            app.timelineMode = "canvas";
            app.timelineModeGeneration = store.generation;

            const tabs = new ViewTabsController([], {
                getStore: () => store,
                getCursor: () => cursor,
                getSelectedId: () => null,
                isFollow: () => true,
                describeSource: () => "wave15s",
                getRenderDiagnostics: () => app.developerRenderDiagnostics,
                getExportFilterCacheWarm: () => app.exportFilterCacheWarm,
                getExportFilterDiagnostics: () => app.exportFilterDiagnostics,
                healthByInstance: () => ({ map: new Map(), levels: new Map(), stamp: "" }),
                setHighlighted: () => {},
                selectEventById: () => {},
                selectEvent: () => {},
                seekTo: () => {},
                onRender: () => {},
                onLiveRender: () => {},
            });
            // Inject loaded lazy ComparePanel to verify real ViewTabsController -> CompareController.lastUnitDelta chain
            (tabs as unknown as { compareLazy: { value: unknown } }).compareLazy = { value: fakeComparePanel };
            app.viewTabs = tabs;

            expect(app.developerRenderDiagnostics.compareUnitDelta).toEqual(fakeCompareDelta);
            expect(app.developerRenderDiagnostics.historyCopies).toBe(0);
            expect(app.exportFilterCacheWarm).toBe(true);
            expect(app.exportFilterDiagnostics).toEqual({
                cacheWarm: true,
                lastSubmittedPreviewGeneration: store.generation,
            });

            tabs.render("diagnostics", store.events);
            const deltaEl = diagEl.querySelector('[data-testid="diagnostics-compare-unit-delta"]');
            expect(deltaEl).not.toBeNull();
            expect(deltaEl?.dataset.changedCount).toBe("3");
            expect(deltaEl?.dataset.orderChanged).toBe("true");
            expect(deltaEl?.children[0]?.textContent).toContain("3 changed");

            const exportEl = diagEl.querySelector('[data-testid="diagnostics-export-filter"]');
            expect(exportEl).not.toBeNull();
            expect(exportEl?.dataset.filterCacheWarm).toBe("true");
            expect(exportEl?.dataset.lastSubmittedPreviewGeneration).toBe(String(store.generation));
            expect(exportEl?.children[0]?.textContent).toContain("cache warm");

            const copiesEl = diagEl.querySelector('[data-testid="diagnostics-history-copies"]');
            expect(copiesEl).not.toBeNull();
            expect(copiesEl?.dataset.historyCopies).toBe("0");
            expect(copiesEl?.children[0]?.textContent).toContain("History copies: 0");

            // Force an out-of-order merge while holding a snapshot -> historyCopies increments to 1
            const held = store.events;
            store.append([makeEvent(0, "request.started", { model: "qwen", prompt_tokens: 4 })]);
            expect(held.length).toBe(2);
            expect(store.historyCopies).toBe(1);
            clearExportFilterCache();
            expect(app.exportFilterCacheWarm).toBe(false);

            tabs.render("diagnostics", store.events);
            const copiesAfter = diagEl.querySelector('[data-testid="diagnostics-history-copies"]');
            expect(copiesAfter?.dataset.historyCopies).toBe("1");
            const exportAfter = diagEl.querySelector('[data-testid="diagnostics-export-filter"]');
            expect(exportAfter?.dataset.filterCacheWarm).toBe("false");
        });
    });
});
