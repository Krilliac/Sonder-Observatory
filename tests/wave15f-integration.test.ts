/**
 * Wave-15F integration tests:
 *   1. health.ts swa_rollback parsing (own-property & -0 normalization) + manager cloneBackend +
 *      ProducersPanel backendDiagnostics strip + LiveController healthByInstance stamp
 *   2. readPreemptionCost on scheduler.preempted + sensitivity.ts check
 *   3. Per-event touched_vocab in eventCplmExtendedTelemetry
 *   4. All 6 registered bookmark index stats in indexStatsRegistry (diagnostics, topology, gpuReport, xray3dScrub, analysis, report)
 *   5. W19-N11 bounded previewRecordingManifest via fake grant invoke
 */
import { describe, expect, it, vi } from "vitest";
import { diagnosticsAt, diagnosticsIndexStats } from "../src/diagnostics/indexed";
import { assessExportSensitivity } from "../src/export";
import { parseHealth } from "../src/ingest/live/health";
import { previewRecordingManifest, readGrantText, type RecordingGrant } from "../src/integrations/desktop";
import { DesktopIntegration, type DesktopBridge } from "../src/integrations/desktopUi";
import type { ObservatoryEvent } from "../src/protocol/events";
import { readPreemptionCost } from "../src/query/attributes";
import { gpuReportProjectionAt, gpuReportProjectionStats } from "../src/query/gpuMemoryIndex";
import { readRegisteredIndexStats } from "../src/query/indexStatsRegistry";
import { eventCplmExtendedTelemetry } from "../src/query/sharedPrefix";
import { xray3dScrubStats, xray3dStampAt } from "../src/query/xray3dScrubIndex";
import { producerBackendDiagnostics, producerCardModel } from "../src/renderer/producersPanel";
import type { ProducerConnection } from "../src/ingest/live/manager";
import { SessionStore } from "../src/replay/session";
import { topologyAt, topologyBookmarkStats } from "../src/topology/derive";

const mockInvoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
    invoke: (...args: unknown[]) => mockInvoke(...args),
    isTauri: () => true,
}));

const RECEIPT_HEX = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function makeEvent(ms: number, event_type: string, attributes: Record<string, unknown> = {}): ObservatoryEvent {
    const seq = Math.max(1, Math.floor(ms) + 1);
    return {
        schema: "sonder.observatory.event/1",
        event_id: `w15f-${seq}-${event_type}`,
        sequence: seq,
        event_type,
        wall_time: new Date(Date.parse("2026-12-26T20:00:00.000Z") + ms).toISOString(),
        mono_ns: ms * 1_000_000,
        session_id: "sess-w15f",
        producer: {
            name: "sonder-inference",
            version: "0.5.0",
            node_id: "workstation",
            instance_id: "inst-w15f",
            role: "inference",
            synthetic: true,
        },
        request_id: "req-w15f-1",
        model_instance_id: null,
        attributes,
    };
}

describe("Wave-15F Deliverable 1: swa_rollback + ProducersPanel backend diagnostics strip", () => {
    it("parses swa_rollback strictly with Object.hasOwn and -0 normalization, omitting when absent/invalid", () => {
        const parsed = parseHealth({
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: ["swa"],
                    runtime: {
                        diagnostics: {
                            swa_rollback: { rollback_checks: 12, rollback_rejections: -0 },
                            cplm: { lex_receipt_sha256: RECEIPT_HEX, total_touched_vocab: 2048, max_touched_vocab: 512, last_touched_vocab: -0 },
                            fused_q4_cpu_moe_swiglu: { requested: true, effective: false, executed: false, fallback_reason: "unsupported_model_layout" },
                            batch_planner: { planned_steps: 20, floor_bound_steps: 3, retry_steps: 1, aborted_plans: 0 },
                        },
                    },
                },
                {
                    name: "bad-swa",
                    available: true,
                    capabilities: [],
                    runtime: {
                        diagnostics: {
                            swa_rollback: { rollback_checks: 2.5, rollback_rejections: true },
                        },
                    },
                },
            ],
            scheduler: {
                mode: "continuous",
                active: true,
                kv: null,
                counters: { values: {}, preemptions: { memory: 3 } },
            },
            models: [],
        });
        expect(parsed).not.toBeNull();
        expect(parsed!.backends[0]!.runtime?.diagnostics?.swaRollback).toEqual({
            rollbackChecks: 12,
            rollbackRejections: 0,
        });
        expect(Object.is(parsed!.backends[0]!.runtime!.diagnostics!.swaRollback!.rollbackRejections, 0)).toBe(true);
        expect(parsed!.backends[1]!.runtime).toBeUndefined();

        const conn = {
            id: "c-1",
            url: "http://127.0.0.1:11437",
            streamUrl: "http://127.0.0.1:11437/v1/sonder/events",
            label: "inference",
            hasToken: false,
            status: { state: "live", received: 5, appended: 5, dropped: 0, rejected: 0, buffered: 0, bufferCapacity: 64, reconnects: 0, retryInMs: null, lastError: null, transport: "sse" },
            identity: { name: "sonder-inference", version: "0.5.0", node_id: "workstation", instance_id: "inst-w15f", role: "inference", synthetic: true },
            discovery: null,
            health: parsed,
            healthFresh: true,
            node: null,
        } as unknown as ProducerConnection;

        const diag = producerBackendDiagnostics(conn)!;
        expect(diag).toEqual([
            ["llamacpp fused Q4", "fallback: unsupported_model_layout"],
            ["llamacpp SWA rollback", "12 checks · 0 rejected"],
            ["llamacpp planner", "3 floor · 1 retry"],
            ["llamacpp CPLM vocab", "total 2048 · max 512 · last 0"],
            ["preemptions", "3 (memory=3)"],
        ]);
        expect(producerCardModel(conn).backendDiagnostics).toEqual(diag);

        // Connection without diagnostics cleanly omits backendDiagnostics.
        const plainConn = { ...conn, health: null } as unknown as ProducerConnection;
        expect(producerBackendDiagnostics(plainConn)).toBeUndefined();
        expect("backendDiagnostics" in producerCardModel(plainConn)).toBe(false);
    });
});

describe("Wave-15F Deliverables 2 & 3: Preemption cost model & per-event touched_vocab", () => {
    it("parses scheduler.preempted cost model fields including -1 uncalibrated age and passes sensitivity", () => {
        const uncal = makeEvent(10, "scheduler.preempted", {
            recompute_cost_us: 1250.5,
            spill_restore_cost_us: 0,
            estimated_spill_bytes: 65536,
            cost_model_age_us: -1,
            cost_model_updates: 0,
            cost_model_rejected_updates: 1,
        });
        expect(readPreemptionCost(uncal)).toEqual({
            recomputeCostUs: 1250.5,
            spillRestoreCostUs: 0,
            estimatedSpillBytes: 65536,
            costModelAgeUs: -1,
            costModelUpdates: 0,
            costModelRejectedUpdates: 1,
        });
        // Rejects wrong event types and invalid numbers.
        expect(readPreemptionCost(makeEvent(11, "request.completed", { recompute_cost_us: 100 }))).toBeNull();
        expect(
            readPreemptionCost(
                makeEvent(12, "scheduler.preempted", {
                    cost_model_age_us: -2,
                    estimated_spill_bytes: 12.5,
                    cost_model_updates: true,
                    recompute_cost_us: Number.NaN,
                }),
            ),
        ).toBeNull();
        const start = makeEvent(0, "session.started", { text_capture: "off" });
        expect(assessExportSensitivity([start, uncal]).sensitive).toBe(false);
    });

    it("parses per-event touched_vocab cleanly alongside lex_receipt_sha256", () => {
        const ev = makeEvent(20, "cplm.sidecar.loaded", {
            diagnostics: { cplm: { lex_receipt_sha256: RECEIPT_HEX, touched_vocab: 1024 } },
        });
        expect(eventCplmExtendedTelemetry(ev)).toMatchObject({
            lexReceiptSha256: RECEIPT_HEX,
            touchedVocab: 1024,
        });
        expect(eventCplmExtendedTelemetry(makeEvent(21, "cplm.sidecar.loaded", { touched_vocab: -1 }))).toBeNull();
        expect(eventCplmExtendedTelemetry(makeEvent(22, "cplm.sidecar.loaded", { touched_vocab: 4.2 }))).toBeNull();
    });
});

describe("Wave-15F Deliverable 4: Remaining 4 bookmark index stats registered lazily", () => {
    it("exposes live stats for diagnostics, topology, gpuReport, and xray3dScrub via indexStatsRegistry", () => {
        const store = new SessionStore({ maxLiveEvents: 32 });
        store.reset("live", "w15f-reg");
        store.append([makeEvent(0, "session.started", {}), makeEvent(10, "request.started", {})]);

        diagnosticsAt(store.events);
        topologyAt(store.events);
        gpuReportProjectionAt(store.events);
        xray3dStampAt(store.events);

        expect(readRegisteredIndexStats("diagnostics")).toEqual(diagnosticsIndexStats());
        expect(readRegisteredIndexStats("topology")).toEqual({ ...topologyBookmarkStats });
        expect(readRegisteredIndexStats("gpuReport")).toEqual(gpuReportProjectionStats());
        expect(readRegisteredIndexStats("xray3dScrub")).toEqual({ ...xray3dScrubStats });
        expect(readRegisteredIndexStats("diagnostics").reads).toBeGreaterThanOrEqual(1);
        expect(readRegisteredIndexStats("topology").reads).toBeGreaterThanOrEqual(1);
        expect(readRegisteredIndexStats("gpuReport").reads).toBeGreaterThanOrEqual(1);
        expect(readRegisteredIndexStats("xray3dScrub").reads).toBeGreaterThanOrEqual(1);
    });
});

describe("Wave-15F Deliverable 5: W19-N11 bounded desktop recording manifest preview", () => {
    it("handles present, absent, oversized, malformed, and file-grant manifests cleanly", async () => {
        const enc = new TextEncoder();
        const folderGrant: RecordingGrant = { id: "g-1", name: "run-1", kind: "folder" };

        // File grants skip preview.
        expect(await previewRecordingManifest({ id: "f-1", name: "a.ndjson", kind: "file" })).toMatchObject({
            status: "unavailable",
            entry: null,
        });

        // Absent manifest.json.
        mockInvoke.mockResolvedValueOnce([{ path: "events.sobs", size: 100 }]);
        expect(await previewRecordingManifest(folderGrant)).toMatchObject({ status: "unavailable", entry: null });

        // Present valid manifest.json — verifies IPC maxBytes is bounded to cap + 1 (not 16 MiB).
        const body = enc.encode(
            JSON.stringify({
                format: "sonder.observatory.recording/1",
                session_id: "sess-prev",
                event_count: 42,
                created_at: "2026-12-26T20:00:00Z",
                capture_policy: "off",
                synthetic: true,
            }),
        );
        mockInvoke.mockClear();
        mockInvoke.mockResolvedValueOnce(body.buffer);
        const ok = await previewRecordingManifest(folderGrant, [{ path: "manifest.json", size: body.byteLength }], 512);
        expect(mockInvoke).toHaveBeenCalledWith("read_recording_entry", {
            grant: "g-1",
            entry: "manifest.json",
            offset: 0,
            maxBytes: 513,
        });
        expect(ok).toEqual({
            status: "ok",
            entry: "manifest.json",
            format: "sonder.observatory.recording/1",
            sessionId: "sess-prev",
            eventCount: 42,
            createdAt: "2026-12-26T20:00:00Z",
            capturePolicy: "off",
            synthetic: true,
            error: null,
        });

        // Invalid maxBytes guarded cleanly.
        expect((await previewRecordingManifest(folderGrant, [{ path: "manifest.json", size: 10 }], 0)).status).toBe("oversized");
        expect((await previewRecordingManifest(folderGrant, [{ path: "manifest.json", size: 10 }], Number.NaN)).status).toBe("oversized");

        // Revoked grant / listRecordingEntries error returns unavailable instead of rejecting.
        mockInvoke.mockRejectedValueOnce(new Error("grant revoked"));
        expect(await previewRecordingManifest(folderGrant)).toMatchObject({
            status: "unavailable",
            entry: null,
            error: "grant revoked",
        });

        // Oversized rejected without reading content.
        mockInvoke.mockClear();
        const over = await previewRecordingManifest(folderGrant, [{ path: "manifest.json", size: 99999 }], 1024);
        expect(over.status).toBe("oversized");
        expect(mockInvoke).not.toHaveBeenCalled();

        // Malformed JSON handled cleanly.
        mockInvoke.mockResolvedValueOnce(enc.encode("{bad json").buffer);
        const bad = await previewRecordingManifest(folderGrant, [{ path: "manifest.json", size: 9 }]);
        expect(bad.status).toBe("malformed");

        // Real folder-grant open flow via DesktopIntegration.mount() -> applyLaunch() -> readGrantText(grant, { onPreview })
        // reuses listed entries (listRecordingEntries called exactly once) and updates #desktop-status without private-field pokes.
        mockInvoke.mockReset();
        const evLine = enc.encode('{"schema":"sonder.observatory.event/1"}\n');
        mockInvoke.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
            if (cmd === "list_recording_entries") {
                return [
                    { path: "manifest.json", size: body.byteLength },
                    { path: "events.sobs", size: evLine.byteLength },
                ];
            }
            if (cmd === "read_recording_entry" && args.entry === "manifest.json") {
                expect(args.maxBytes).toBe(16 * 1024 + 1);
                return body.buffer;
            }
            if (cmd === "read_recording_entry" && args.entry === "events.sobs") {
                return evLine.buffer;
            }
            return null;
        });

        const created = new Map<string, { id: string; textContent: string; hidden: boolean; value: string; disabled: boolean; setAttribute: () => void; addEventListener: () => void; replaceChildren: () => void; after: () => void; dataset: Record<string, string>; className: string; title: string }>();
        const makeNode = (tag: string) => {
            const node = {
                tag,
                id: "",
                className: "",
                textContent: "",
                hidden: false,
                value: "",
                disabled: false,
                title: "",
                dataset: {} as Record<string, string>,
                setAttribute: () => undefined,
                addEventListener: () => undefined,
                replaceChildren: () => undefined,
                after: (...kids: { id: string }[]) => {
                    for (const k of kids) {
                        if (k?.id) created.set(k.id, k as typeof node);
                    }
                },
            };
            return node;
        };
        const anchor = makeNode("input");
        const fakeDoc = {
            createElement: makeNode,
            getElementById: (id: string) => (id === "file-input" || id === "capture-badge" ? anchor : created.get(id) ?? null),
            querySelector: () => null,
        } as unknown as Document;
        const opened: string[] = [];
        const fakeApi: DesktopBridge = {
            isDesktop: () => true,
            getLaunchInfo: async () => ({
                connect: null,
                session: null,
                capability: null,
                open: folderGrant,
                warnings: [],
            }),
            openRecordingNative: async () => null,
            listRecentRecordings: async () => [],
            openRecentRecordingText: async () => ({ text: "", label: "" }),
            clearRecentRecordings: async () => undefined,
            readGrantText,
            previewRecordingManifest,
        };
        const integration = new DesktopIntegration(
            { openRecordingText: (_t, label) => opened.push(label) },
            fakeDoc,
            fakeApi,
        );
        await integration.mount();
        const listCalls = mockInvoke.mock.calls.filter(([cmd]) => cmd === "list_recording_entries");
        expect(listCalls).toHaveLength(1);
        expect(opened).toEqual(["run-1 (events.sobs)"]);
        expect(created.get("desktop-status")?.textContent).toBe("preview: sess-prev · 42 events · off");
        expect(created.get("desktop-status")?.hidden).toBe(false);
    });
});
