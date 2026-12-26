// @vitest-environment node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { validateThemeContrast } from "../src/design/tokens";
import { filterEvents } from "../src/export/filter";
import { renderExport } from "../src/export";
import { buildReport, buildReportAt } from "../src/export/report";
import { buildReportForExportRender } from "../src/export/reportSelection";
import { assessExportSensitivityAt } from "../src/export/sensitivity";
import { endpointPolicyViolation, resolveEndpoint } from "../src/ingest/live/endpoint";
import { DIRTY_ALL, DIRTY_OVERVIEW_CARDS } from "../src/ingest/live/frameCoalescer";
import {
    MOE_ROUTING_TELEMETRY_SCHEMA,
    TASK_SCHEDULE_SUMMARY_SCHEMA,
    parseBackendPreemptionDiagnostics,
    parseDynamicKvCapacity,
    parseHealth,
    parseMoeRoutingTelemetry,
    parseNode,
    parseTaskScheduleSummary,
    readDevicePolicy,
    readRichgateSchema,
    type ProducerNode,
} from "../src/ingest/live/health";
import type { LaunchInfo, OpenedRecording, RecordingManifestPreview } from "../src/integrations/desktop";
import { LiveConnectionManager, type ProducerConnection } from "../src/ingest/live/manager";
import { createCoalescedLiveSink } from "../src/ingest/live/session";
import type { DesktopBridge } from "../src/integrations/desktopUi";
import { DesktopIntegration, RECENT_CLEAR } from "../src/integrations/desktopUi";
import type { ObservatoryEvent } from "../src/protocol/events";
import { ReplayCursor } from "../src/replay/controller";
import { SessionStore } from "../src/replay/session";
import { LiveController } from "../src/renderer/liveController";
import { redactUrlSecrets } from "../src/renderer/params";
import { producerBackendDiagnostics, producerCardModel } from "../src/renderer/producersPanel";

const mockInvoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
    invoke: (...args: unknown[]) => mockInvoke(...args),
}));

const tokens = JSON.parse(readFileSync(fileURLToPath(new URL("../design/tokens.json", import.meta.url)), "utf8"));

function makeEvent(seq: number, overrides: Partial<ObservatoryEvent> = {}): ObservatoryEvent {
    return {
        schema: "sonder.observatory.event/1",
        event_id: `ev-${seq}`,
        sequence: seq,
        mono_ns: seq * 1_000_000,
        wall_time: new Date(1_700_000_000_000 + seq).toISOString(),
        session_id: "sess-15i",
        event_type: seq % 3 === 0 ? "request.completed" : "inference.token.generated",
        producer: {
            name: "sonder-inference",
            version: "0.9.0",
            node_id: "node-1",
            instance_id: "inst-1",
            role: "inference",
            synthetic: true,
        },
        request_id: `req-${Math.floor(seq / 2)}`,
        run_id: "run-1",
        agent_id: null,
        parent_request_id: null,
        attributes: seq % 3 === 0 ? { outcome: "ok", latency_ms: 12 } : { token_index: seq },
        ...overrides,
    };
}

function makeConnection(overrides: Partial<ProducerConnection> = {}): ProducerConnection {
    return {
        id: "conn-1",
        url: "http://127.0.0.1:11437",
        label: "SI",
        hasToken: false,
        streamUrl: "http://127.0.0.1:11437/sse",
        discovery: null,
        identity: {
            name: "sonder-inference",
            version: "0.9.0",
            node_id: "node-1",
            instance_id: "inst-1",
            role: "inference",
            synthetic: true,
        },
        health: null,
        healthFresh: true,
        node: null,
        status: {
            state: "open",
            url: "http://127.0.0.1:11437/sse",
            transport: "sse",
            loopback: true,
            warning: null,
            attempts: 1,
            reconnects: 0,
            retryInMs: null,
            lastEventId: null,
            resumeRequested: false,
            received: 1,
            appended: 1,
            dropped: 0,
            rejected: 0,
            buffered: 0,
            bufferCapacity: 64,
            batches: 1,
            lastError: null,
        },
        ...overrides,
    };
}

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function makeFakeElement(tag = "div") {
    const attrs = new Map<string, string>();
    const children: unknown[] = [];
    const el = {
        tagName: tag.toUpperCase(),
        id: "",
        className: "",
        textContent: "",
        hidden: false,
        disabled: false,
        value: "",
        children,
        setAttribute(k: string, v: string) {
            attrs.set(k, v);
        },
        getAttribute(k: string) {
            return attrs.get(k) ?? null;
        },
        removeAttribute(k: string) {
            attrs.delete(k);
        },
        replaceChildren(...nodes: unknown[]) {
            children.length = 0;
            children.push(...nodes);
        },
        addEventListener() {},
        after() {},
        append(...nodes: unknown[]) {
            children.push(...nodes);
        },
        remove() {},
    };
    return el;
}

describe("Wave-15I OBS-01 URL fragment redaction & endpoint policy", () => {
    it("rejects non-empty URL fragments on live producer endpoints", () => {
        expect(endpointPolicyViolation(new URL("https://example.com/sse#frag-secret"))).toMatch(/fragment/i);
        expect(endpointPolicyViolation(new URL("http://127.0.0.1:11437/sse?x=1#tok=abc"))).toMatch(/fragment/i);
        expect(resolveEndpoint("http://127.0.0.1:11437/sse#tok=abc").ok).toBe(false);
        expect(endpointPolicyViolation(new URL("http://127.0.0.1:11437/sse"))).toBeNull();
    });

    it("strips URL fragments in redactUrlSecrets for valid and fallback strings and producer cards", () => {
        const marker = "FRAG_SECRET_991";
        expect(redactUrlSecrets(`http://127.0.0.1:11437/sse#${marker}`)).not.toContain(marker);
        expect(redactUrlSecrets(`http://127.0.0.1:11437/sse?a=1&token=xyz#${marker}`)).toBe("http://127.0.0.1:11437/sse?a=1");
        expect(redactUrlSecrets(`not a valid url#${marker}`)).toBe("not a valid url");

        const card = producerCardModel(
            makeConnection({
                url: `http://127.0.0.1:11437/sse#${marker}`,
                streamUrl: `http://127.0.0.1:11437/sse?token=xyz#${marker}`,
            }),
        );
        expect(card.url).not.toContain(marker);
        expect(card.statusView?.detail ?? "").not.toContain(marker);
    });
});

describe("Wave-15I OBS-03 exact 16 KiB manifest preview IPC cap", () => {
    afterEach(() => {
        mockInvoke.mockReset();
    });

    it("never requests more than maxBytes per IPC read and issues a 1-byte overflow read only at exact cap", async () => {
        const { readRecordingEntry } = await import("../src/integrations/desktop");
        const requested: number[] = [];

        // Case 1: shorter than 16 KiB -> single read requesting exactly 16384.
        mockInvoke.mockImplementation(async (_cmd: string, args: { maxBytes: number }) => {
            requested.push(args.maxBytes);
            return new Uint8Array(128).buffer;
        });
        const small = await readRecordingEntry("grant-1", "manifest.json", 16_384);
        expect(small.byteLength).toBe(128);
        expect(requested).toEqual([16_384]);

        // Case 2: exact 16 KiB -> 16384 read followed by 1-byte EOF check returning 0.
        requested.length = 0;
        let call = 0;
        mockInvoke.mockImplementation(async (_cmd: string, args: { maxBytes: number }) => {
            requested.push(args.maxBytes);
            call += 1;
            return new Uint8Array(call === 1 ? 16_384 : 0).buffer;
        });
        const exact = await readRecordingEntry("grant-1", "manifest.json", 16_384);
        expect(exact.byteLength).toBe(16_384);
        expect(requested).toEqual([16_384, 1]);

        // Case 3: 16 KiB + 1 -> 16384 read followed by 1-byte read returning 1 -> throws.
        requested.length = 0;
        call = 0;
        mockInvoke.mockImplementation(async (_cmd: string, args: { maxBytes: number }) => {
            requested.push(args.maxBytes);
            call += 1;
            return new Uint8Array(call === 1 ? 16_384 : 1).buffer;
        });
        await expect(readRecordingEntry("grant-1", "manifest.json", 16_384)).rejects.toThrow(/larger than/i);
        expect(requested).toEqual([16_384, 1]);
    });
});

describe("Wave-15I OBS-04 out-of-order folder preview epoch gate", () => {
    it("prevents slow folder A preview/status/refresh error from clobbering folder B or clear", async () => {
        const statusEl = makeFakeElement("span");
        const recentEl = makeFakeElement("select");
        const openA = deferred<OpenedRecording>();
        const openB = deferred<OpenedRecording>();
        const listA = deferred<never[]>();
        const listB = deferred<never[]>();
        const previews = new Map<string, (p: RecordingManifestPreview) => void>();
        let activeList: "a" | "b" = "b";
        const api: DesktopBridge = {
            isDesktop: () => true,
            getLaunchInfo: async () => null,
            openRecordingNative: async () => null,
            listRecentRecordings: () => (activeList === "a" ? listA.promise : listB.promise),
            openRecentRecordingText: (id, opts) => {
                if (opts?.onPreview) {
                    previews.set(id, opts.onPreview);
                }
                return id === "a" ? openA.promise : openB.promise;
            },
            clearRecentRecordings: async () => {},
            readGrantText: async () => ({ label: "grant", text: "" }),
        };
        const fakeDoc = {
            createElement: (tag: string) => makeFakeElement(tag),
            getElementById: () => null,
            querySelector: () => null,
        } as unknown as Document;

        const integration = new DesktopIntegration({ openRecordingText: vi.fn() }, fakeDoc, api);
        (integration as unknown as { status: unknown; recent: unknown }).status = statusEl;
        (integration as unknown as { status: unknown; recent: unknown }).recent = recentEl;

        const pA = integration.openRecent("a");
        const pB = integration.openRecent("b");

        previews.get("b")?.({
            status: "ok",
            entry: "manifest.json",
            format: "sobs",
            sessionId: "sess-B",
            eventCount: 42,
            capturePolicy: "off",
            createdAt: null,
            synthetic: false,
            error: null,
        });
        expect(statusEl.textContent).toBe("preview: sess-B · 42 events · off");

        // Stale preview from folder A finishes after B was selected: must NOT clobber B.
        previews.get("a")?.({
            status: "ok",
            entry: "manifest.json",
            format: "sobs",
            sessionId: "sess-A",
            eventCount: 7,
            capturePolicy: "off",
            createdAt: null,
            synthetic: false,
            error: null,
        });
        expect(statusEl.textContent).toBe("preview: sess-B · 42 events · off");

        activeList = "b";
        openB.resolve({ label: "B", text: "" });
        listB.resolve([]);
        await pB;

        // Stale error/refresh from A must NOT clobber B's status.
        activeList = "a";
        openA.reject(new Error("late failure A"));
        listA.reject(new Error("late list error A"));
        await pA;
        expect(statusEl.textContent).toBe("preview: sess-B · 42 events · off");

        // Clear bumps epoch so a subsequent late preview from B cannot paint.
        activeList = "b";
        const clearP = integration.openRecent(RECENT_CLEAR);
        previews.get("b")?.({
            status: "ok",
            entry: "manifest.json",
            format: "sobs",
            sessionId: "sess-B2",
            eventCount: 99,
            capturePolicy: "off",
            createdAt: null,
            synthetic: false,
            error: null,
        });
        expect(statusEl.textContent).not.toContain("sess-B2");
        await clearP;
    });

    it("ignores stale applyLaunch resolution and stale refreshRecent results after a newer selection starts", async () => {
        const statusEl = makeFakeElement("span");
        const recentEl = makeFakeElement("select");
        const launchDef = deferred<LaunchInfo | null>();
        const staleListDef = deferred<{ id: string; name: string; kind: "file" | "folder"; available: boolean }[]>();
        const freshListDef = deferred<{ id: string; name: string; kind: "file" | "folder"; available: boolean }[]>();
        let listCalls = 0;
        const readGrantText = vi.fn(async () => ({ label: "stale-launch", text: "" }));

        const api: DesktopBridge = {
            isDesktop: () => true,
            getLaunchInfo: () => launchDef.promise,
            openRecordingNative: async () => null,
            listRecentRecordings: () => (++listCalls === 1 ? staleListDef.promise : freshListDef.promise),
            openRecentRecordingText: async () => ({ label: "fresh", text: "" }),
            clearRecentRecordings: async () => {},
            readGrantText,
        };
        const fakeDoc = {
            createElement: (tag: string) => makeFakeElement(tag),
            getElementById: () => null,
            querySelector: () => null,
        } as unknown as Document;
        const integration = new DesktopIntegration({ openRecordingText: vi.fn() }, fakeDoc, api);
        (integration as unknown as { status: unknown; recent: unknown }).status = statusEl;
        (integration as unknown as { status: unknown; recent: unknown }).recent = recentEl;

        // Start a refresh and an applyLaunch while both IPC calls are pending.
        const staleRefresh = integration.refreshRecent();
        const launchPromise = (integration as unknown as { applyLaunch(): Promise<void> }).applyLaunch();

        // User starts openRecent while launch/refresh IPC are in flight.
        const recentPromise = integration.openRecent("fresh-id");
        statusEl.textContent = "preview: fresh-session";

        // Now stale launch & stale refresh resolve: neither may overwrite status or dropdown items.
        launchDef.resolve({
            connect: null,
            session: null,
            capability: null,
            open: { id: "tok-stale", kind: "folder", name: "stale" },
            warnings: ["stale launch warning"],
        });
        await launchPromise;
        expect(readGrantText).not.toHaveBeenCalled();
        expect(statusEl.textContent).toBe("preview: fresh-session");

        staleListDef.resolve([{ id: "stale-id", name: "stale", kind: "folder", available: true }]);
        await staleRefresh;
        expect(recentEl.children).toHaveLength(0);

        // Fresh refresh populates dropdown cleanly.
        freshListDef.resolve([{ id: "fresh-id", name: "fresh", kind: "folder", available: true }]);
        await recentPromise;
        expect(recentEl.children).toHaveLength(3);
    });
});

describe("Wave-15I lane06 search & incremental filtered export accelerators", () => {
    it("matches EventTable.findNextMatch on prepared rows and falls back when stale or diverged", async () => {
        const events = [makeEvent(1), makeEvent(2), makeEvent(3), makeEvent(4), makeEvent(5), makeEvent(6)];
        const cursor = new ReplayCursor(events);
        cursor.seek(1_000_000); // visibleCount = 1

        // Minimal stand-in for EventTable calling the real FilteredRows indexing logic.
        const { FilteredRows } = await import("../src/renderer/virtualWindow");
        const { EventTable } = await import("../src/renderer/eventTable");
        const rows = new FilteredRows();
        rows.update(events, { cls: "request", text: "" });
        const fakeTable = {
            rows,
            state: { events, visibleCount: 1, filterClass: "request" as const, filterText: "" },
        };
        const findNext = EventTable.prototype.findNextMatch;
        const fastMatch = findNext.call(fakeTable, events, 1, "request", "");
        const linearMatch = cursor.nextMatching((e) => e.event_type === "request.completed");
        expect(fastMatch).toBe(linearMatch);
        expect(fastMatch?.event_id).toBe("ev-3");

        // Filter mismatch triggers linear fallback accurately.
        const fallbackMatch = findNext.call(fakeTable, events, 1, "all", "ev-5");
        expect(fallbackMatch?.event_id).toBe("ev-5");

        // Events array mismatch triggers linear fallback accurately.
        const other = [makeEvent(10), makeEvent(11), makeEvent(12)];
        const staleMatch = findNext.call(fakeTable, other, 0, "request", "");
        expect(staleMatch?.event_id).toBe("ev-12");
    });

    it("maintains filtered Markdown export parity across append, seek, eviction, rewind, and reset", () => {
        const fixedDate = new Date("2026-12-26T00:00:00.000Z");
        const store = new SessionStore({ maxLiveEvents: 20 });
        store.reset("live", "test");
        const batch1 = Array.from({ length: 12 }, (_, i) => makeEvent(i + 1));
        store.append(batch1);

        const range = { cls: "request" as const, text: "ok", toNs: 9_000_000 };
        const checkParity = (label: string) => {
            const events = store.events;
            const fast = buildReportForExportRender({ events, range, generatedAt: fixedDate });
            const expected = buildReport({ events, range, generatedAt: fixedDate });
            expect(fast.source.totalEvents, `${label} totalEvents`).toBe(expected.source.totalEvents);
            expect(fast.source.exportedEvents, `${label} exportedEvents`).toBe(expected.source.exportedEvents);
            expect(fast.source.range, `${label} range`).toBe(expected.source.range);
            expect(fast.events.map((e) => e.event_id), `${label} event IDs`).toEqual(expected.events.map((e) => e.event_id));
            expect(fast.metrics.eventCount, `${label} metrics.eventCount`).toBe(expected.metrics.eventCount);
        };

        checkParity("initial");
        // Pure append tail.
        store.append(Array.from({ length: 4 }, (_, i) => makeEvent(13 + i)));
        checkParity("append");
        // Seek upper bound forward.
        range.toNs = 15_000_000;
        checkParity("seek-forward");
        // Retention eviction (total > maxLiveEvents = 20).
        store.append(Array.from({ length: 10 }, (_, i) => makeEvent(17 + i)));
        range.toNs = 26_000_000;
        checkParity("eviction");
        // Rewind upper bound.
        range.toNs = 15_000_000;
        checkParity("rewind");
        // Reset.
        store.reset("live", "test-2");
        store.append([makeEvent(100), makeEvent(101), makeEvent(102)]);
        range.toNs = 102_000_000;
        checkParity("reset");

        // renderExport produces valid Markdown using the accelerated path.
        const rendered = renderExport("markdown", { events: store.events, range, generatedAt: fixedDate });
        expect(rendered.content).toContain("# ");

        // Public buildReportAt still detaches top-level and nested metrics.
        const r1 = buildReportAt({ events: store.events, generatedAt: fixedDate });
        const origTotal = r1.metrics.eventCount;
        const origErrTotal = r1.metrics.errors.total;
        const origByTypeKeys = Object.keys(r1.metrics.errors.byType).length;
        r1.metrics.eventCount = 999_999;
        r1.metrics.errors.total = 777;
        r1.metrics.errors.byType["synthetic.mutated"] = 42;
        const r2 = buildReportAt({ events: store.events, generatedAt: fixedDate });
        expect(r2.metrics.eventCount).toBe(origTotal);
        expect(r2.metrics.errors.total).toBe(origErrTotal);
        expect(Object.keys(r2.metrics.errors.byType)).toHaveLength(origByTypeKeys);

        // Plain array fallback works without snapshotBacking.
        const plain = [makeEvent(1), makeEvent(2), makeEvent(3)];
        const plainFast = buildReportForExportRender({ events: plain, range: { cls: "request" }, generatedAt: fixedDate });
        expect(plainFast.events.map((e) => e.event_id)).toEqual(["ev-3"]);
    });
});

describe("Wave-15I lane07 cross-repo projections & sensitivity allowlists", () => {
    const digest = "a".repeat(64);

    it("parses and renders MoeRoutingTelemetry, DynamicKvCapacity, physical preemption, richgate, device_policy, and task schedule summary", () => {
        const rawHealth = {
            instance_id: "inst-1",
            device_policy: "igpu-only",
            task_schedule_summary: {
                schema: TASK_SCHEDULE_SUMMARY_SCHEMA,
                ready_count: 3,
                blocked_count: 1,
                batch_count: 2,
                max_fanout: 4,
                schedule_digest: digest,
            },
            residency: {
                dynamic_kv_capacity: {
                    budget_bytes: 1_048_576,
                    block_size_tokens: 16,
                    total_blocks: 64,
                    used_blocks: 48,
                    free_blocks: 16,
                    over_budget_blocks: 2,
                    resize_count: 1,
                },
            },
            scheduler: {
                mode: "continuous",
                active: true,
                kv: { total_blocks: 100, free_blocks: 90, block_size_tokens: 16 },
                counters: { preemptions: { pressure: 5 } },
            },
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: ["chat"],
                    runtime: {
                        diagnostics: {
                            cplm: {
                                lex_receipt_sha256: digest,
                                total_touched_vocab: 120,
                                richgate_active: true,
                                richgate_schema: "contextual_richgate_10f_noc3_v1",
                            },
                            batch_planner: {
                                planned_steps: 10,
                                active_preemptions: 1,
                                preemption_spills: 2,
                                preemption_recomputes: 3,
                                preemption_budget_exceeded: 1,
                                preemption_requeue_limit_hits: 0,
                                preemption_protected_bypasses: 1,
                                last_preemption_spill_cost_us: 1450,
                                last_preemption_recompute_cost_us: 900,
                                last_preemption_used_spill: true,
                            },
                            moe_routing_telemetry: {
                                schema: MOE_ROUTING_TELEMETRY_SCHEMA,
                                offload_active: true,
                                total_routes: 500,
                                expert_hits: 425,
                                expert_misses: 75,
                                transfer_count: 12,
                                transfer_bytes: 4096,
                                dropped_layer_observations: 0,
                                tracked_layers: 1,
                                max_layers: 32,
                                max_experts_per_layer: 8,
                                hit_rate: 0.85,
                                transfer_wait_ms: 2.4,
                                max_transfer_wait_ms: 4.1,
                                layers: [
                                    {
                                        layer_id: 0,
                                        total_routes: 500,
                                        hits: 425,
                                        misses: 75,
                                        transfer_bytes: 4096,
                                        transfer_wait_ms: 2.4,
                                        tracked_experts: 2,
                                        table_evictions: 0,
                                        top_experts: [
                                            {
                                                expert_id: 3,
                                                activations: 200,
                                                hits: 180,
                                                misses: 20,
                                                overestimate_error: -0.1,
                                                share: 0.4,
                                            },
                                        ],
                                    },
                                ],
                            },
                        },
                    },
                },
            ],
            models: [{ id: "m1", backend: "llamacpp" }],
            telemetry: { level: "standard" },
        };

        const parsed = parseHealth(rawHealth)!;
        expect(parsed).not.toBeNull();
        expect(parsed.devicePolicy).toBe("igpu-only");
        expect(parsed.taskScheduleSummary?.readyCount).toBe(3);
        expect(parsed.residency?.dynamicKvCapacity?.totalBlocks).toBe(64);
        expect(parsed.scheduler?.kv?.totalBlocks).toBe(100); // logical KV kept distinct
        const diag = parsed.backends[0]!.runtime!.diagnostics!;
        expect(diag.cplm?.richgateActive).toBe(true);
        expect(diag.cplm?.richgateSchema).toBe("contextual_richgate_10f_noc3_v1");
        expect(diag.moeRoutingTelemetry?.hitRate).toBe(0.85);
        expect(diag.moeRoutingTelemetry?.droppedLayerObservations).toBe(0);
        expect(diag.preemption?.preemptionSpills).toBe(2);
        expect(diag.preemption?.lastPreemptionUsedSpill).toBe(true);

        const rows = producerBackendDiagnostics(makeConnection({ health: parsed }))!;
        const byLabel = new Map(rows);
        expect(byLabel.get("richgate")).toBe("10f_noc3");
        expect(byLabel.get("MoE routing")).toContain("85% hit");
        expect(byLabel.get("phys preempt")).toContain("last spill 1450µs");
        expect(byLabel.get("KV capacity")).toContain("48/64 blocks");
        expect(byLabel.get("KV capacity")).toContain("2 over budget");
        expect(byLabel.get("device policy")).toBe("igpu-only");
        expect(byLabel.get("task schedule")).toContain("3 ready · 1 blocked");
        // Scheduler event preemption row stays strictly separate from backend phys preempt.
        expect(byLabel.get("preemptions")).toBe("5 (pressure=5)");
    });

    it("rejects invalid enums, raw task titles, out-of-range MoE hit_rate, and enforces sensitivity allowlists", () => {
        expect(readRichgateSchema("contextual_richgate_6f_v1")).toBe("contextual_richgate_6f_v1");
        expect(readRichgateSchema("unknown_gate")).toBeNull();
        expect(readDevicePolicy("dgpu-preferred")).toBe("dgpu-preferred");
        expect(readDevicePolicy("turbo-gpu")).toBeNull();
        expect(parseMoeRoutingTelemetry({ schema: "bad/1", offload_active: true })).toBeNull();
        expect(parseMoeRoutingTelemetry({ schema: MOE_ROUTING_TELEMETRY_SCHEMA, offload_active: false, hit_rate: 1.5 })?.hitRate).toBeNull();
        expect(
            parseMoeRoutingTelemetry({
                schema: MOE_ROUTING_TELEMETRY_SCHEMA,
                offload_active: true,
                layers: [{ layer_id: 0, top_experts: [{ expert_id: 1, share: 1.25 }, { expert_id: 2, share: 0.5 }] }],
            })?.layers[0]?.topExperts.map((e) => e.share),
        ).toEqual([null, 0.5]);
        expect(parseDynamicKvCapacity({ total_blocks: -1 })).toBeNull();
        expect(parseBackendPreemptionDiagnostics({ last_preemption_recompute_cost_us: NaN })).toBeNull();
        expect(
            parseTaskScheduleSummary({
                schema: TASK_SCHEDULE_SUMMARY_SCHEMA,
                ready_count: 1,
                blocked_count: 0,
                batch_count: 1,
                max_fanout: 1,
                schedule_digest: digest,
                raw_title: "must be rejected",
            }),
        ).toBeNull();
        expect(
            parseTaskScheduleSummary({
                schema: TASK_SCHEDULE_SUMMARY_SCHEMA,
                ready_count: 1,
                blocked_count: 0,
                batch_count: 1,
                max_fanout: 0,
                schedule_digest: digest,
            }),
        ).toBeNull();

        const validEv = makeEvent(1, {
            attributes: {
                device_policy: "cpu-only",
                richgate_schema: "contextual_richgate_6f_v1",
                moe_routing_telemetry: { schema: MOE_ROUTING_TELEMETRY_SCHEMA },
                task_schedule_summary: {
                    schema: TASK_SCHEDULE_SUMMARY_SCHEMA,
                    ready_count: 2,
                    blocked_count: 1,
                    batch_count: 1,
                    max_fanout: 4,
                    schedule_digest: digest,
                },
            },
        });
        expect(assessExportSensitivityAt([validEv]).unrecognizedText ?? false).toBe(false);

        const badPolicyEv = makeEvent(2, { attributes: { device_policy: "secret-policy" } });
        expect(assessExportSensitivityAt([badPolicyEv]).unrecognizedText).toBe(true);

        const badScheduleEv = makeEvent(3, {
            attributes: {
                task_schedule_summary: {
                    schema: TASK_SCHEDULE_SUMMARY_SCHEMA,
                    raw_title: "do not export",
                },
            },
        });
        expect(assessExportSensitivityAt([badScheduleEv]).unrecognizedText).toBe(true);

        const badScheduleNonStringEv = makeEvent(4, {
            attributes: {
                task_schedule_summary: {
                    schema: TASK_SCHEDULE_SUMMARY_SCHEMA,
                    ready_count: 1,
                    blocked_count: 0,
                    batch_count: 1,
                    max_fanout: 2,
                    schedule_digest: digest,
                    task_ids: [1, 2],
                },
            },
        });
        expect(assessExportSensitivityAt([badScheduleNonStringEv]).unrecognizedText).toBe(true);

        const badScheduleRangeEv = makeEvent(5, {
            attributes: {
                task_schedule_summary: {
                    schema: TASK_SCHEDULE_SUMMARY_SCHEMA,
                    ready_count: 1,
                    blocked_count: 0,
                    batch_count: 1,
                    max_fanout: 0,
                    schedule_digest: digest,
                },
            },
        });
        expect(assessExportSensitivityAt([badScheduleRangeEv]).unrecognizedText).toBe(true);

        const parsedNode = parseNode({
            schema: "sonder.inference.node/1",
            node_id: "node-1",
            instance_id: "inst-1",
            gpus: [],
            device_policy: "igpu-only",
            residency: { dynamic_kv_capacity: { total_blocks: 32, used_blocks: 8, free_blocks: 24 } },
            task_schedule_summary: {
                schema: TASK_SCHEDULE_SUMMARY_SCHEMA,
                ready_count: 2,
                blocked_count: 1,
                batch_count: 1,
                max_fanout: 4,
                schedule_digest: digest,
            },
        });
        expect(parsedNode?.devicePolicy).toBe("igpu-only");
        expect(parsedNode?.residency?.dynamicKvCapacity?.totalBlocks).toBe(32);
        expect(parsedNode?.taskScheduleSummary?.readyCount).toBe(2);
    });
});

describe("Wave-15I Orphans #12, #14, #15, #16", () => {
    it("Rank #12: unmountPanel clears dirty/pause/failure state and prevents post-unmount callbacks", () => {
        const store = new SessionStore();
        store.reset("live", "test");
        const frames: ((now: number) => void)[] = [];
        const sink = createCoalescedLiveSink(store, {
            requestFrame: (cb) => {
                frames.push(cb);
                return frames.length;
            },
            cancelFrame: () => {},
        });

        let calls = 0;
        let failOnce = true;
        sink.mountPanel(DIRTY_OVERVIEW_CARDS, () => {
            calls += 1;
            if (failOnce) {
                failOnce = false;
                throw new Error("boom");
            }
        });
        sink.enqueueEvents([makeEvent(1)]);
        expect(() => frames.shift()?.(1)).toThrow("boom");
        expect(calls).toBe(1);

        // Unmount clears dirty, pause, and failure state; subsequent invalidate/frame must not call removed callback.
        sink.unmountPanel(DIRTY_OVERVIEW_CARDS);
        sink.coalescer.invalidate(DIRTY_ALL);
        while (frames.length > 0) {
            frames.shift()?.(2);
        }
        expect(calls).toBe(1);

        // Remount repaints cleanly after prior throw.
        sink.mountPanel(DIRTY_OVERVIEW_CARDS, () => {
            calls += 1;
        });
        while (frames.length > 0) {
            frames.shift()?.(3);
        }
        expect(calls).toBe(2);

        // Manager forwards mountPanel/unmountPanel through the shared coalesced sink owner.
        const mgr = new LiveConnectionManager(store, { coalesceFrames: true });
        mgr.mountPanel(DIRTY_OVERVIEW_CARDS, () => {});
        mgr.unmountPanel(DIRTY_OVERVIEW_CARDS);
        sink.close();
    });

    it("Rank #14: validateThemeContrast passes built-in themes and reports low-contrast/invalid tokens without throwing", () => {
        expect(validateThemeContrast(tokens, "dark").ok).toBe(true);
        expect(validateThemeContrast(tokens, "light").ok).toBe(true);

        const badTokens = structuredClone(tokens);
        badTokens.color.text.$value = "#070B14";
        badTokens.color.muted.$value = "not-a-hex";
        const report = validateThemeContrast(badTokens, "dark");
        expect(report.ok).toBe(false);
        expect(report.failures.some((f) => f.reason === "low-contrast" && f.foreground === "--color-text")).toBe(true);
        expect(report.failures.some((f) => f.reason === "invalid-color" && f.foreground === "--color-muted")).toBe(true);
    });

    it("Rank #15: LiveController.nodeByInstance rejects stale rollovers and tracks displayed fields in stamp", () => {
        const store = new SessionStore();
        const ctrl = new LiveController(store, {
            onAppend: vi.fn(),
            onBeforeAddProducer: vi.fn(),
            onEditFill: vi.fn(),
            onRender: vi.fn(),
            onQueueRender: vi.fn(),
        });
        const nodeA: ProducerNode = {
            schema: "sonder.inference.node/1",
            nodeId: "node-1",
            instanceId: "inst-1",
            platform: "win32",
            version: "1.0.0",
            synthetic: false,
            gpus: [
                {
                    id: "gpu0",
                    name: "GPU 0",
                    vendor: "nvidia",
                    vendorId: 1,
                    deviceId: 2,
                    dedicatedTotalMib: 16384,
                    dedicatedFreeMib: 8192,
                    sharedTotalMib: 0,
                    effectiveVramMib: 16384,
                    effectiveFreeVramMib: 8192,
                    isIntegratedUma: false,
                    backendHint: "cuda",
                    source: "nvml",
                },
            ],
            combinedGpuVramMib: 16384,
            gpuPool: null,
            capabilities: { chat: true },
            backends: [{ name: "llamacpp", available: true, capabilities: ["chat"] }],
            models: [{ id: "m1", backend: "llamacpp" }],
        };
        const conn = makeConnection({ node: nodeA });
        (ctrl as unknown as { activeConnections: ProducerConnection[] }).activeConnections = [conn];
        const first = ctrl.nodeByInstance();
        expect(first.map.get("inst-1")?.nodeId).toBe("node-1");

        // Hardware-only update (free VRAM changed, count unchanged) must change stamp.
        const updatedNode: ProducerNode = {
            ...nodeA,
            gpus: [{ ...nodeA.gpus[0]!, effectiveFreeVramMib: 4096 }],
        };
        (ctrl as unknown as { activeConnections: ProducerConnection[] }).activeConnections = [
            makeConnection({ node: updatedNode }),
        ];
        const second = ctrl.nodeByInstance();
        expect(second.stamp).not.toBe(first.stamp);

        // Policy / residency / task schedule changes also invalidate the nodeByInstance stamp.
        const withPolicy: ProducerNode = {
            ...updatedNode,
            devicePolicy: "cpu-only",
        };
        (ctrl as unknown as { activeConnections: ProducerConnection[] }).activeConnections = [
            makeConnection({ node: withPolicy }),
        ];
        const third = ctrl.nodeByInstance();
        expect(third.stamp).not.toBe(second.stamp);

        // Instance rollover rejects stale node snapshot.
        const rolledOver = makeConnection({
            identity: { ...conn.identity!, instance_id: "inst-2" },
            node: nodeA,
        });
        (ctrl as unknown as { activeConnections: ProducerConnection[] }).activeConnections = [rolledOver];
        expect(ctrl.nodeByInstance().map.size).toBe(0);
    });

    it("Rank #16: ExportDialog previewCount uses EventFilterIndex.selectRange matching filterEvents and disposes on close", async () => {
        const { ExportDialog } = await import("../src/renderer/exportDialog");
        const store = new SessionStore();
        store.reset("live", "preview");
        store.append(Array.from({ length: 12 }, (_, i) => makeEvent(i + 1)));

        const prevDoc = (globalThis as { document?: unknown }).document;
        const prevHTMLElement = (globalThis as { HTMLElement?: unknown }).HTMLElement;
        class FakeHTMLElement {}
        (globalThis as { HTMLElement?: unknown }).HTMLElement = FakeHTMLElement;
        const mk = (tag: string) => ({
            ...makeFakeElement(tag),
            open: false,
            checked: false,
            ownerDocument: { activeElement: null },
            showModal() {
                this.open = true;
            },
            close() {
                this.open = false;
            },
            focus() {},
        });
        const fakeDoc = {
            createElement: (tag: string) => mk(tag),
            createTextNode: (text: string) => ({ textContent: text }),
            body: { append() {} },
        } as unknown as Document;
        (globalThis as { document?: unknown }).document = fakeDoc;

        try {
            const dialog = new ExportDialog(fakeDoc, { onExport: () => {} });
            const range = { cls: "request" as const, text: "request.completed", toNs: 9_000_000 };
            dialog.open("Current view", { events: store.events, range });
            expect(dialog.currentPreviewCount).toBe(filterEvents(store.events, range).length);
            expect(dialog.currentPreviewCount).toBe(3);

            // Replace history and re-query.
            store.reset("live", "preview-2");
            store.append([makeEvent(1), makeEvent(2), makeEvent(3), makeEvent(4), makeEvent(5), makeEvent(6)]);
            expect(dialog.previewCount(store.events, { cls: "request" })).toBe(2);

            dialog.close();
            expect(dialog.currentPreviewCount).toBeNull();
            dialog.dispose();
        } finally {
            (globalThis as { document?: unknown }).document = prevDoc;
            (globalThis as { HTMLElement?: unknown }).HTMLElement = prevHTMLElement;
        }
    });
});
