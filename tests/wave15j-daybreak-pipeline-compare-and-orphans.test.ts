import { afterEach, describe, expect, it } from "vitest";
import {
    CompareController,
    buildRangeRequestFacts,
    compareSessionsAt,
    analysisIndexStats,
} from "../src/compare";
import {
    EXPORT_FORMAT,
    SensitiveExportError,
    assessExportSensitivity,
    assessExportSensitivityAt,
    clearExportSensitivityCache,
    exportSensitivityIndexStats,
    exportSession,
    exportWithConfirmation,
    filterEvents,
    verifyExportSensitivityCacheParity,
    type DownloadHost,
} from "../src/export";
import { buildReportForExportRender } from "../src/export/reportSelection";
import { derivePipeline, derivePipelineAt } from "../src/inference3d/derive";
import {
    MAX_ADAPTER_FANOUT,
    NORMALIZED_ADAPTER_PROFILE,
    LiveIngestClient,
    capAdapterFanout,
    composeAdapters,
    createNormalizedLiveAdapter,
    dropHeartbeatControlFrames,
    normalizeLegacyEnvelopeFields,
    selectLiveAdapterForProfile,
} from "../src/ingest/live";
import { PREFIX_CHECKPOINT_KEYS, TREE2_DRAFT_SCHEMA } from "../src/ingest/live/diagnosticsSchemas";
import { parseHealth } from "../src/ingest/live/health";
import type { ObservatoryEvent } from "../src/protocol/events";
import { EventFilterIndex } from "../src/query/eventFilterIndex";
import { createHistoryBookmarkQuery, type HistoryBookmarkIndex } from "../src/query/historyBookmark";
import { isPrefillDecodeEvent } from "../src/query/prefillDecode";
import { loadRecording, serializeRecording } from "../src/recording/sobs";
import { loadRecordingChunked, loadRecordingStream } from "../src/renderer/chunkedLoad";
import { EventTable } from "../src/renderer/eventTable";
import { HistoryIndexCache, getHistoryListenerCount, onPrefixExtended } from "../src/replay/lookup";
import { SessionStore } from "../src/replay/session";
import { FilteredRows } from "../src/renderer/virtualWindow";

function makeEvent(
    seq: number,
    eventType = "request.started",
    attributes: Record<string, unknown> = {},
    overrides: Partial<ObservatoryEvent> = {},
): ObservatoryEvent {
    const ms = seq * 10;
    return {
        schema: "sonder.observatory.event/1",
        event_id: `w15j-${seq}-${eventType}`,
        sequence: seq,
        event_type: eventType,
        wall_time: new Date(Date.parse("2026-12-26T22:00:00.000Z") + ms).toISOString(),
        mono_ns: 1_000_000_000 + ms * 1_000_000,
        session_id: "w15j-session",
        producer: {
            name: "sonder-inference",
            version: "0.5.0",
            node_id: "node-a",
            instance_id: "inst-a",
            role: "inference",
            synthetic: true,
        },
        request_id: `req-${Math.max(1, Math.floor((seq + 1) / 2))}`,
        run_id: "run-1",
        model_instance_id: "model-a",
        attributes,
        ...overrides,
    };
}

function makeMemoryDownloadHost(): { host: DownloadHost; saved: Blob[] } {
    const saved: Blob[] = [];
    const host: DownloadHost = {
        createObjectURL(blob: Blob): string {
            saved.push(blob);
            return `blob:w15j-${saved.length}`;
        },
        revokeObjectURL(): void {},
        clickDownload(): void {},
        setTimeout(): void {},
    };
    return { host, saved };
}

function assertObjectIsParity(actual: unknown, expected: unknown, path = "$"): void {
    if (Object.is(actual, expected)) {
        return;
    }
    if (typeof actual !== "object" || actual === null || typeof expected !== "object" || expected === null) {
        throw new Error(`Parity mismatch at ${path}: actual=${String(actual)} expected=${String(expected)}`);
    }
    expect(Object.getPrototypeOf(actual), `prototype mismatch at ${path}`).toBe(Object.getPrototypeOf(expected));
    if (actual instanceof Map && expected instanceof Map) {
        expect(actual.size, `Map size mismatch at ${path}`).toBe(expected.size);
        const aEntries = [...actual.entries()];
        const eEntries = [...expected.entries()];
        for (let i = 0; i < aEntries.length; i += 1) {
            assertObjectIsParity(aEntries[i]![0], eEntries[i]![0], `${path}.mapKey[${i}]`);
            assertObjectIsParity(aEntries[i]![1], eEntries[i]![1], `${path}.mapVal[${i}]`);
        }
        return;
    }
    if (actual instanceof Set && expected instanceof Set) {
        expect(actual.size, `Set size mismatch at ${path}`).toBe(expected.size);
        const aItems = [...actual.values()];
        const eItems = [...expected.values()];
        for (let i = 0; i < aItems.length; i += 1) {
            assertObjectIsParity(aItems[i], eItems[i], `${path}.set[${i}]`);
        }
        return;
    }
    if (Array.isArray(actual) && Array.isArray(expected)) {
        expect(actual.length, `array length mismatch at ${path}`).toBe(expected.length);
        for (let i = 0; i < actual.length; i += 1) {
            assertObjectIsParity(actual[i], expected[i], `${path}[${i}]`);
        }
        return;
    }
    const aKeys = Object.keys(actual);
    const eKeys = Object.keys(expected);
    expect(aKeys, `own keys mismatch at ${path}`).toEqual(eKeys);
    for (const key of aKeys) {
        assertObjectIsParity(
            (actual as Record<string, unknown>)[key],
            (expected as Record<string, unknown>)[key],
            `${path}.${key}`,
        );
    }
}

describe("Wave-15J Daybreak OBS-01/OBS-02, Seam 8, lane06 accelerators, and Orphans #8/#13/#15/#16", () => {
    afterEach(() => {
        clearExportSensitivityCache();
    });

    describe("OBS-01 (P1 privacy blocker)", () => {
        it("deeply clones and freezes ingested SessionStore events so caller mutations cannot alter stored history or poison caches", () => {
            const store = new SessionStore({ maxLiveEvents: 64, maxLiveBytes: 1024 * 1024 });
            store.reset("live", "obs01-store");
            const original = makeEvent(1, "request.started", {
                prompt_tokens: 10,
                capabilities: ["chat"],
                warmup: { targets: ["npu"] },
            });
            store.append([original]);
            const snap = store.events;

            expect(assessExportSensitivityAt(snap).sensitive).toBe(false);
            expect(Object.isFrozen(snap[0])).toBe(true);
            expect(Object.isFrozen(snap[0]!.attributes)).toBe(true);
            expect(Object.isFrozen(snap[0]!.attributes.capabilities)).toBe(true);
            expect(Object.isFrozen(snap[0]!.attributes.warmup)).toBe(true);
            expect(Object.isFrozen((snap[0]!.attributes.warmup as { targets: string[] }).targets)).toBe(true);
            expect(Object.isFrozen(snap[0]!.producer)).toBe(true);

            // Mutating caller object after append() has zero effect on stored history.
            original.attributes.prompt = "synthetic private text";
            (original.attributes.capabilities as string[]).push("mutated");
            (original.attributes.warmup as { targets: string[] }).targets.push("mutated");
            original.producer.node_id = "tampered";

            expect(snap[0]!.attributes.prompt).toBeUndefined();
            expect(snap[0]!.attributes.capabilities).toEqual(["chat"]);
            expect((snap[0]!.attributes.warmup as { targets: string[] }).targets).toEqual(["npu"]);
            expect(snap[0]!.producer.node_id).toBe("node-a");
            expect(assessExportSensitivityAt(snap).sensitive).toBe(false);
            expect(assessExportSensitivity(snap).sensitive).toBe(false);

            // Direct mutation of stored frozen event throws in strict mode.
            expect(() => {
                (snap[0]!.attributes as Record<string, unknown>).prompt = "inject";
            }).toThrow(TypeError);
        });

        it("runs pure uncached write-boundary sensitivity scan in exportSession and exportWithConfirmation", async () => {
            const plain = [makeEvent(1, "request.started", { prompt_tokens: 4 })];
            // Prime bookmark cache as clean (though plain arrays bypass it anyway, test both write paths).
            expect(assessExportSensitivityAt(plain).sensitive).toBe(false);

            // Mutate plain input after clean check.
            plain[0]!.attributes.prompt = "synthetic leaked prompt";
            const dl1 = makeMemoryDownloadHost();
            await expect(
                exportSession("sobs", { events: plain, range: {}, generatedAt: new Date("2026-12-26T22:00:00Z") }, { desktop: false, host: dl1.host }),
            ).rejects.toThrow(SensitiveExportError);
            expect(dl1.saved).toHaveLength(0);

            const dl2 = makeMemoryDownloadHost();
            let confirmCalls = 0;
            const res = await exportWithConfirmation(
                "sobs",
                { events: plain, range: {}, generatedAt: new Date("2026-12-26T22:00:00Z") },
                async () => {
                    confirmCalls += 1;
                    return false;
                },
                { desktop: false, host: dl2.host },
            );
            expect(res).toBeNull();
            expect(confirmCalls).toBe(1);
            expect(dl2.saved).toHaveLength(0);
        });

        it("re-scans synchronously after await confirm(...) and aborts with null if a new sensitive category or event appears", async () => {
            const events = [
                makeEvent(1, "request.started", { prompt: "initial text" }),
                makeEvent(2, "tool.called", { tool: "search" }),
            ];
            const dl = makeMemoryDownloadHost();
            const res = await exportWithConfirmation(
                "sobs",
                { events, range: {}, generatedAt: new Date("2026-12-26T22:00:00Z") },
                async (initial) => {
                    expect(initial.fullText).toBe(true);
                    expect(initial.secrets).toBe(false);
                    // Inject a new sensitive category while the user confirmation dialog is open.
                    events[1]!.attributes.api_key = "synthetic-secret-value-1234";
                    return true;
                },
                { desktop: false, host: dl.host },
            );
            expect(res).toBeNull();
            expect(dl.saved).toHaveLength(0);

            // Increasing affected event count for an already-flagged category also aborts.
            const events2 = [
                makeEvent(1, "tool.called", { args: { q: "first" } }),
                makeEvent(2, "tool.called", { tool: "safe" }),
            ];
            const dl2 = makeMemoryDownloadHost();
            const res2 = await exportWithConfirmation(
                "sobs",
                { events: events2, range: {}, generatedAt: new Date("2026-12-26T22:00:00Z") },
                async (initial) => {
                    expect(initial.toolPayloadEvents).toBe(1);
                    events2[1]!.attributes.result = "added during confirm";
                    return true;
                },
                { desktop: false, host: dl2.host },
            );
            expect(res2).toBeNull();
            expect(dl2.saved).toHaveLength(0);

            // Unchanged confirmed sensitive export still succeeds.
            const events3 = [makeEvent(1, "request.started", { prompt: "confirmed text" })];
            const dl3 = makeMemoryDownloadHost();
            const res3 = await exportWithConfirmation(
                "sobs",
                { events: events3, range: {}, generatedAt: new Date("2026-12-26T22:00:00Z") },
                async () => true,
                { desktop: false, host: dl3.host },
            );
            expect(res3?.via).toBe("download");
            expect(dl3.saved).toHaveLength(1);

            // Round-2: capturePolicy escalation during confirm aborts with null (even when fullText was already true).
            const events4 = [
                makeEvent(1, "session.started", { text_capture: "none" }),
                makeEvent(2, "request.started", { prompt: "initial text" }),
            ];
            const dl4 = makeMemoryDownloadHost();
            const res4 = await exportWithConfirmation(
                "sobs",
                { events: events4, range: {}, generatedAt: new Date("2026-12-26T22:00:00Z") },
                async (initial) => {
                    expect(initial.fullText).toBe(true);
                    expect(initial.capturePolicy).toBe("none");
                    events4[0]!.attributes.text_capture = "full";
                    return true;
                },
                { desktop: false, host: dl4.host },
            );
            expect(res4).toBeNull();
            expect(dl4.saved).toHaveLength(0);

            // Round-2: fullTextEvents count escalation during confirm aborts with null (even when fullText was already true).
            const events5 = [
                makeEvent(1, "request.started", { prompt: "initial text" }),
                makeEvent(2, "request.started", { prompt_tokens: 4 }),
            ];
            const dl5 = makeMemoryDownloadHost();
            const res5 = await exportWithConfirmation(
                "sobs",
                { events: events5, range: {}, generatedAt: new Date("2026-12-26T22:00:00Z") },
                async (initial) => {
                    expect(initial.fullText).toBe(true);
                    expect(initial.fullTextEvents).toBe(1);
                    events5[1]!.attributes.prompt = "added during confirm";
                    return true;
                },
                { desktop: false, host: dl5.host },
            );
            expect(res5).toBeNull();
            expect(dl5.saved).toHaveLength(0);
        });

        it("Round-2: does not freeze caller references beyond clone depth cap and clones Date instances", () => {
            const deepLeaf: Record<string, unknown> = { marker: "live" };
            let cur: Record<string, unknown> = deepLeaf;
            for (let d = 0; d < 40; d += 1) {
                cur = { child: cur };
            }
            const stamp = new Date("2026-12-26T22:00:00.000Z");
            const store = new SessionStore({ maxLiveEvents: 16, maxLiveBytes: 1024 * 1024 });
            store.reset("live", "deep-clone-cap");
            store.append([makeEvent(1, "request.started", { tree: cur, stamp })]);

            expect(Object.isFrozen(deepLeaf)).toBe(false);
            deepLeaf.marker = "caller-mutated";
            expect(deepLeaf.marker).toBe("caller-mutated");

            const storedStamp = store.events[0]!.attributes.stamp as Date;
            expect(storedStamp).toBeInstanceOf(Date);
            expect(storedStamp).not.toBe(stamp);
            expect(storedStamp.getTime()).toBe(stamp.getTime());
            stamp.setUTCFullYear(2000);
            expect(storedStamp.getUTCFullYear()).toBe(2026);
        });
    });

    describe("OBS-02 (P2 history listener leak)", () => {
        it("retains 0 extra history listeners across 32 clearExportSensitivityCache() calls and keeps stats monotonic", () => {
            const store = new SessionStore({ maxLiveEvents: 64, maxLiveBytes: 1024 * 1024 });
            store.reset("live", "obs02-store");
            store.append([makeEvent(1, "request.started", { prompt_tokens: 5 })]);

            const baseStats = exportSensitivityIndexStats();
            expect(assessExportSensitivityAt(store.events).sensitive).toBe(false);
            const afterFirstRead = exportSensitivityIndexStats();
            expect(afterFirstRead.reads - baseStats.reads).toBe(1);
            expect(afterFirstRead.builds - baseStats.builds).toBe(1);

            const beforeListeners = getHistoryListenerCount();
            for (let i = 0; i < 32; i += 1) {
                clearExportSensitivityCache();
            }
            const afterListeners = getHistoryListenerCount();
            expect(afterListeners - beforeListeners).toBe(0);

            // Subsequent appends must not double-count transfers/declined via disposed listeners.
            const beforeAppend = exportSensitivityIndexStats();
            store.append([makeEvent(2, "request.completed", { completion_tokens: 8 })]);
            const afterAppend = exportSensitivityIndexStats();
            expect(afterAppend.transfers - beforeAppend.transfers).toBe(0);
            expect(afterAppend.declined - beforeAppend.declined).toBe(0);

            expect(assessExportSensitivityAt(store.events).sensitive).toBe(false);
            const afterRebuild = exportSensitivityIndexStats();
            expect(afterRebuild.builds).toBe(beforeAppend.builds + 1);
            expect(afterRebuild.reads).toBe(beforeAppend.reads + 1);
        });

        it("supports idempotent unsubscribe and double dispose() on HistoryIndexCache and HistoryBookmarkQuery", () => {
            const start = getHistoryListenerCount();
            let calls = 0;
            const listener = (): void => {
                calls += 1;
            };
            const unsub1 = onPrefixExtended(listener);
            const unsub2 = onPrefixExtended(listener);
            expect(getHistoryListenerCount()).toBe(start + 2);
            unsub1();
            unsub1(); // idempotent
            expect(getHistoryListenerCount()).toBe(start + 1);

            const store = new SessionStore({ maxLiveEvents: 16, maxLiveBytes: 1024 * 1024 });
            store.reset("live", "unsub-test");
            store.append([makeEvent(1)]);
            expect(calls).toBe(1);
            unsub2();
            expect(getHistoryListenerCount()).toBe(start);

            const cache = new HistoryIndexCache<{ n: number }>(() => true);
            expect(getHistoryListenerCount()).toBe(start + 1);
            cache.dispose();
            cache.dispose();
            expect(getHistoryListenerCount()).toBe(start);

            class CounterIndex implements HistoryBookmarkIndex<void, number> {
                count = 0;
                apply(): void {
                    this.count += 1;
                }
                report(): number {
                    return this.count;
                }
            }
            const query = createHistoryBookmarkQuery<void, number, CounterIndex>(() => new CounterIndex());
            expect(getHistoryListenerCount()).toBe(start + 1);
            expect(query.read(store.events, undefined, undefined)).toBe(1);
            query.dispose();
            query.dispose();
            expect(getHistoryListenerCount()).toBe(start);
            expect(() => query.read(store.events, undefined, undefined)).toThrow(/disposed/i);
        });
    });

    describe("Seam 8 (.sobs manifest, provider_bindings, prefix_checkpoint.*, tree2_draft_*)", () => {
        it("rejects .sobs manifests with non-boolean complete across sync, chunked, and stream loaders", async () => {
            const events = [makeEvent(1, "session.started", { text_capture: "none" })];
            const validText = serializeRecording(events, new Date("2026-12-26T22:00:00.000Z"));
            const validLoaded = loadRecording(validText);
            expect(validLoaded.manifest?.complete).toBe(false);
            expect(validLoaded.rejectedTotal).toBe(0);

            const lines = validText.split("\n");
            const manifest = JSON.parse(lines[0]!) as Record<string, unknown>;
            manifest.complete = "false";
            const badText = [JSON.stringify(manifest), ...lines.slice(1)].join("\n");
            const badStringComplete = loadRecording(badText);
            expect(badStringComplete.manifest).toBeNull();
            expect(badStringComplete.rejectedTotal).toBe(1);
            expect(badStringComplete.rejected[0]!.reason).toMatch(/complete must be a boolean/i);

            // Round-2: chunked and stream loaders MUST enforce identical strict manifest validation.
            const badChunked = await loadRecordingChunked(badText, { chunkChars: 64 });
            expect(badChunked.manifest).toBeNull();
            expect(badChunked.rejectedTotal).toBe(1);
            expect(badChunked.rejected[0]!.reason).toMatch(/complete must be a boolean/i);

            const encoder = new TextEncoder();
            const makeStream = (input: string) =>
                new ReadableStream<Uint8Array>({
                    start(controller) {
                        controller.enqueue(encoder.encode(input));
                        controller.close();
                    },
                });
            const badStream = await loadRecordingStream(makeStream(badText), { chunkChars: 64 });
            expect(badStream.manifest).toBeNull();
            expect(badStream.rejectedTotal).toBe(1);
            expect(badStream.rejected[0]!.reason).toMatch(/complete must be a boolean/i);

            // Second manifest line after an invalid line-1 manifest is still rejected.
            const doubleBad = [JSON.stringify(manifest), lines[0]!, ...lines.slice(1)].join("\n");
            const doubleChunked = await loadRecordingChunked(doubleBad, { chunkChars: 64 });
            expect(doubleChunked.manifest).toBeNull();
            expect(doubleChunked.rejectedTotal).toBe(2);

            manifest.complete = 1;
            const badNumComplete = loadRecording([JSON.stringify(manifest), ...lines.slice(1)].join("\n"));
            expect(badNumComplete.manifest).toBeNull();
            expect(badNumComplete.rejectedTotal).toBe(1);

            const bareText = lines.slice(1).join("\n");
            const bareLoaded = loadRecording(bareText);
            expect(bareLoaded.manifest).toBeNull();
            expect(bareLoaded.events).toHaveLength(1);
            expect(bareLoaded.rejectedTotal).toBe(0);
            const bareChunked = await loadRecordingChunked(bareText, { chunkChars: 64 });
            expect(bareChunked.manifest).toBeNull();
            expect(bareChunked.events).toHaveLength(1);
            expect(bareChunked.rejectedTotal).toBe(0);
        });

        it("allowlists closed provider_bindings tiers on session.started(text_capture=none) and validates prefix_checkpoint.* and tree2_draft_*", () => {
            const cleanStarted = makeEvent(1, "session.started", {
                text_capture: "none",
                provider_bindings: {
                    code: "sonder_inference",
                    fast: "sonder_inference",
                    default: "node-1:8080",
                    reasoning: "reasoning_v2",
                    local: "llama.cpp",
                    planner: "planner_1",
                    verifier: "verifier-1",
                    fallback: "cpu_fallback",
                },
            });
            expect(assessExportSensitivity([cleanStarted]).sensitive).toBe(false);

            const secretBinding = makeEvent(2, "session.started", {
                text_capture: "none",
                provider_bindings: {
                    fast: "sk-secret-token value with spaces",
                },
            });
            expect(assessExportSensitivity([secretBinding]).unrecognizedText).toBe(true);

            const unknownTier = makeEvent(3, "session.started", {
                text_capture: "none",
                provider_bindings: {
                    mystery_tier: "sonder_inference",
                },
            });
            expect(assessExportSensitivity([unknownTier]).unrecognizedText).toBe(true);

            const wrongEvent = makeEvent(4, "request.started", {
                text_capture: "none",
                provider_bindings: { fast: "sonder_inference" },
            });
            expect(assessExportSensitivity([wrongEvent]).unrecognizedText).toBe(true);

            const wrongPolicy = makeEvent(5, "session.started", {
                text_capture: "full",
                provider_bindings: { fast: "sonder_inference" },
            });
            expect(assessExportSensitivity([wrongPolicy]).sensitive).toBe(true);

            // Round-3: canonical Sonder-Runtime nested provider_bindings shape passes clean scan.
            const runtimeNested = makeEvent(58, "session.started", {
                text_capture: "none",
                provider_bindings: {
                    default_generation_provider: "sonder_inference",
                    tier_providers: { code: "sonder_inference", fast: "sonder_inference" },
                    embedding_provider: "local_q8",
                    fallbacks: { code: ["ollama"] },
                },
            });
            expect(assessExportSensitivity([runtimeNested]).sensitive).toBe(false);

            const runtimeEmptyNested = makeEvent(59, "session.started", {
                text_capture: "none",
                provider_bindings: {
                    default_generation_provider: null,
                    tier_providers: {},
                    embedding_provider: null,
                    fallbacks: {},
                },
            });
            expect(assessExportSensitivity([runtimeEmptyNested]).sensitive).toBe(false);

            // Unknown key, free-text fallback, >8 fallback array, or secret token inside nested shape are flagged.
            expect(
                assessExportSensitivity([
                    makeEvent(60, "session.started", {
                        text_capture: "none",
                        provider_bindings: {
                            tier_providers: { code: "sonder_inference" },
                            extra_key: "nope",
                        },
                    }),
                ]).sensitive,
            ).toBe(true);
            expect(
                assessExportSensitivity([
                    makeEvent(61, "session.started", {
                        text_capture: "none",
                        provider_bindings: {
                            fallbacks: { code: ["free text with spaces"] },
                        },
                    }),
                ]).sensitive,
            ).toBe(true);
            expect(
                assessExportSensitivity([
                    makeEvent(62, "session.started", {
                        text_capture: "none",
                        provider_bindings: {
                            fallbacks: { code: ["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8", "p9"] },
                        },
                    }),
                ]).sensitive,
            ).toBe(true);
            expect(
                assessExportSensitivity([
                    makeEvent(63, "session.started", {
                        text_capture: "none",
                        provider_bindings: {
                            tier_providers: { fast: "sk-proj-1234567890abcdefghijklmnop" },
                        },
                    }),
                ]).secrets,
            ).toBe(true);

            // All 8 canonical Sonder-Runtime ProviderBindings.status_projection() tiers + provider-keyed fallbacks pass clean scan.
            const fullRuntimeProjection = makeEvent(64, "session.started", {
                text_capture: "none",
                provider_bindings: {
                    default_generation_provider: "sonder_inference",
                    tier_providers: {
                        fast: "sonder_inference",
                        general: "sonder_inference",
                        code: "sonder_inference",
                        reasoning: "sonder_inference",
                        vision: "openai_compatible",
                        security: "local_security",
                        creative: "sonder_inference",
                        draft: "sonder_inference",
                    },
                    embedding_provider: "local_q8",
                    fallbacks: {
                        sonder_inference: ["openai_compatible", "ollama"],
                        openai_compatible: ["ollama"],
                        code: ["ollama"],
                    },
                },
            });
            expect(assessExportSensitivity([fullRuntimeProjection]).sensitive).toBe(false);

            // R4 security regression: SECRET_KEYS, TEXT_KEYS, and empty string as fallbacks keys MUST be flagged.
            const apiKeyFallback = assessExportSensitivity([
                makeEvent(65, "session.started", {
                    text_capture: "none",
                    provider_bindings: { fallbacks: { api_key: "hunter2" } },
                }),
            ]);
            expect(apiKeyFallback.sensitive).toBe(true);
            expect(apiKeyFallback.secrets).toBe(true);

            const promptFallback = assessExportSensitivity([
                makeEvent(66, "session.started", {
                    text_capture: "none",
                    provider_bindings: { fallbacks: { prompt: "private_token" } },
                }),
            ]);
            expect(promptFallback.sensitive).toBe(true);
            expect(promptFallback.fullText).toBe(true);

            const emptyKeyFallback = assessExportSensitivity([
                makeEvent(67, "session.started", {
                    text_capture: "none",
                    provider_bindings: { fallbacks: { "": "ollama" } },
                }),
            ]);
            expect(emptyKeyFallback.sensitive).toBe(true);

            // Round-2: nested provider_bindings (not root depth=0) MUST be flagged.
            const nestedBindings = makeEvent(55, "session.started", {
                text_capture: "none",
                outer: { provider_bindings: { fast: "sonder_inference" } },
            });
            expect(assessExportSensitivity([nestedBindings]).unrecognizedText).toBe(true);

            // Round-2: non-boolean tree2_draft_active MUST be flagged.
            expect(
                assessExportSensitivity([
                    makeEvent(56, "backend.metrics.sample", { tree2_draft_active: "true" }),
                ]).unrecognizedText,
            ).toBe(true);
            expect(
                assessExportSensitivity([
                    makeEvent(57, "backend.metrics.sample", { tree2_draft_active: 1 }),
                ]).unrecognizedText,
            ).toBe(true);

            // All 12 SI StatsToFields prefix_checkpoint.* keys as finite non-negative integers pass clean scan.
            expect(PREFIX_CHECKPOINT_KEYS.size).toBe(12);
            const checkpointAttrs: Record<string, unknown> = { text_capture: "none" };
            let n = 0;
            for (const key of PREFIX_CHECKPOINT_KEYS) {
                checkpointAttrs[key] = n++;
            }
            const cpEvent = makeEvent(6, "backend.prefix_checkpoint", checkpointAttrs);
            expect(assessExportSensitivity([cpEvent]).sensitive).toBe(false);

            // String or negative value under prefix_checkpoint.* is flagged.
            expect(
                assessExportSensitivity([
                    makeEvent(7, "backend.prefix_checkpoint", { "prefix_checkpoint.host_hits": "not-a-number" }),
                ]).unrecognizedText,
            ).toBe(true);
            expect(
                assessExportSensitivity([
                    makeEvent(8, "backend.prefix_checkpoint", { "prefix_checkpoint.host_hits": -1 }),
                ]).unrecognizedText,
            ).toBe(true);

            // tree2_draft_active + closed tree2_draft_schema in sensitivity & health parser.
            const cplmEvent = makeEvent(9, "backend.metrics.sample", {
                tree2_draft_active: true,
                tree2_draft_schema: TREE2_DRAFT_SCHEMA,
            });
            expect(assessExportSensitivity([cplmEvent]).sensitive).toBe(false);
            expect(
                assessExportSensitivity([
                    makeEvent(10, "backend.metrics.sample", { tree2_draft_schema: "unknown_schema_v99" }),
                ]).unrecognizedText,
            ).toBe(true);

            const health = parseHealth({
                backends: [
                    {
                        name: "llamacpp",
                        available: true,
                        capabilities: ["chat"],
                        runtime: {
                            diagnostics: {
                                cplm: {
                                    tree2_draft_active: true,
                                    tree2_draft_schema: TREE2_DRAFT_SCHEMA,
                                },
                            },
                        },
                    },
                ],
                models: [],
            });
            expect(health?.backends[0]?.runtime?.diagnostics?.cplm?.tree2DraftActive).toBe(true);
            expect(health?.backends[0]?.runtime?.diagnostics?.cplm?.tree2DraftSchema).toBe(TREE2_DRAFT_SCHEMA);

            const badHealth = parseHealth({
                backends: [
                    {
                        name: "llamacpp",
                        available: true,
                        capabilities: [],
                        runtime: {
                            diagnostics: {
                                cplm: {
                                    tree2_draft_active: "yes",
                                    tree2_draft_schema: "bogus_schema",
                                },
                            },
                        },
                    },
                ],
                models: [],
            });
            expect(badHealth?.backends[0]?.runtime?.diagnostics?.cplm).toBeUndefined();
        });
    });

    describe("lane06 derivePipelineAt & Compare checkpointed scrub parity", () => {
        function makeBurst(startSeq: number, count: number): ObservatoryEvent[] {
            const out: ObservatoryEvent[] = [];
            for (let i = 0; i < count; i += 1) {
                const seq = startSeq + i;
                const phase = i % 4;
                const rid = `req-${Math.floor((seq + 1) / 4)}`;
                const type =
                    phase === 0
                        ? "request.started"
                        : phase === 1
                          ? "inference.prefill.completed"
                          : phase === 2
                            ? "inference.token.generated"
                            : "request.completed";
                const attrs =
                    phase === 0
                        ? { prompt_tokens: 16 + (seq % 7) }
                        : phase === 1
                          ? { prompt_tokens: 16 + (seq % 7), prefill_ms: 4 + (seq % 5) }
                          : phase === 2
                            ? { tokens: 1 }
                            : { completion_tokens: 12 + (seq % 9), ttft_ms: 8 + (seq % 3) };
                out.push(makeEvent(seq, type, attrs, { request_id: rid }));
            }
            return out;
        }

        it("matches cold derivePipeline with Object.is parity across +2, +80, scrub, rewind, eviction, and reset", () => {
            const store = new SessionStore({ maxLiveEvents: 2200, maxLiveBytes: 8 * 1024 * 1024 });
            store.reset("live", "pipeline-parity");
            store.append(makeBurst(1, 1200));

            const full = derivePipelineAt(store.events);
            assertObjectIsParity(full, derivePipeline(store.events));

            // +2 pure append
            store.append(makeBurst(1201, 2));
            assertObjectIsParity(derivePipelineAt(store.events), derivePipeline(store.events));

            // +80 burst
            store.append(makeBurst(1203, 80));
            const liveSnap = store.events;
            const liveModel = derivePipelineAt(liveSnap);
            assertObjectIsParity(liveModel, derivePipeline(liveSnap));

            // Caller mutation isolation (detached publication)
            liveModel.requests.length = 0;

            // Scrub & monotonic rewind (uses dyadic checkpoints)
            for (const cursor of [1050, 1024, 512, 128, 1282]) {
                assertObjectIsParity(
                    derivePipelineAt(liveSnap, cursor),
                    derivePipeline(liveSnap.slice(0, cursor)),
                );
            }

            // Retention eviction
            store.append(makeBurst(1283, 1000));
            assertObjectIsParity(derivePipelineAt(store.events), derivePipeline(store.events));

            // Reset with same size
            const len = store.eventCount;
            store.reset("live", "pipeline-reset");
            store.append(makeBurst(5000, len));
            assertObjectIsParity(derivePipelineAt(store.events), derivePipeline(store.events));

            // Round-2: cycling >4 distinct pipeline option keys disposes evicted LRU queries (0 listener leak).
            for (let k = 1; k <= 4; k += 1) {
                derivePipelineAt(store.events, undefined, { maxFinished: 200 + k });
            }
            const listenersAtFullLru = getHistoryListenerCount();
            for (let k = 5; k <= 12; k += 1) {
                derivePipelineAt(store.events, undefined, { maxFinished: 200 + k });
            }
            expect(getHistoryListenerCount()).toBe(listenersAtFullLru);
        });

        it("matches compareSessionsAt across run, request, and turn modes with checkpointed scrub and live watermark preserved", () => {
            let nowMs = 10_000;
            const baseline = new SessionStore({ maxLiveEvents: 4000, maxLiveBytes: 8 * 1024 * 1024 });
            baseline.reset("file", "cmp-base");
            baseline.append(makeBurst(1, 64));

            const current = new SessionStore({ maxLiveEvents: 5000, maxLiveBytes: 8 * 1024 * 1024 });
            current.reset("live", "cmp-cur");
            current.append(makeBurst(1, 160));

            const controller = new CompareController({ now: () => nowMs });
            controller.setRecording("a", baseline.events, "base", 0, null);
            controller.setRecording("b", current.events, "cur", 0, null);

            for (const mode of ["run", "request", "turn"] as const) {
                controller.setMode(mode);
                nowMs += 2000;
                const liveCmp = controller.comparison();
                assertObjectIsParity(liveCmp, compareSessionsAt(baseline.events, current.events, mode));
            }

            // +2 and +80 live updates
            current.append(makeBurst(161, 2));
            controller.setRecording("b", current.events, "cur", 0, null);
            nowMs += 2000;
            controller.setMode("request");
            assertObjectIsParity(controller.comparison(), compareSessionsAt(baseline.events, current.events, "request"));

            current.append(makeBurst(163, 80));
            controller.setRecording("b", current.events, "cur", 0, null);
            nowMs += 2000;
            assertObjectIsParity(controller.comparison(), compareSessionsAt(baseline.events, current.events, "request"));

            // Scrub & rewind across all modes
            for (const prefixB of [120, 64, 200, 242]) {
                controller.setPrefixCounts(64, prefixB);
                for (const mode of ["run", "request", "turn"] as const) {
                    controller.setMode(mode);
                    nowMs += 2000;
                    assertObjectIsParity(
                        controller.comparison(),
                        compareSessionsAt(baseline.events, current.events, mode, 64, prefixB),
                    );
                }
            }

            const stats = analysisIndexStats();
            expect(stats.reads).toBeGreaterThan(0);

            // Reset current store
            current.reset("live", "cmp-cur-reset");
            current.append(makeBurst(3000, 40));
            controller.setRecording("b", current.events, "cur-2", 0, null);
            controller.setPrefixCounts(64, 40);
            controller.setMode("request");
            nowMs += 2000;
            assertObjectIsParity(controller.comparison(), compareSessionsAt(baseline.events, current.events, "request", 64, 40));
        });
    });

    describe("Wave-6 Orphans #8, #13, #15, #16", () => {
        it("Orphan #8: composes opt-in normalized adapter with control drop, alias normalization, fan-out cap, and validator rejection", async () => {
            expect(selectLiveAdapterForProfile(undefined)).toBeUndefined();
            expect(selectLiveAdapterForProfile("unknown-profile")).toBeUndefined();
            const selected = selectLiveAdapterForProfile(NORMALIZED_ADAPTER_PROFILE);
            expect(selected).toBeDefined();

            expect(dropHeartbeatControlFrames({ type: "heartbeat" })).toBeNull();
            expect(dropHeartbeatControlFrames({ kind: "keepalive" })).toBeNull();
            expect(dropHeartbeatControlFrames({ control: true })).toBeNull();

            const legacy = {
                schema: "sonder.observatory.event/1",
                event_id: "leg-1",
                sequence: 1,
                type: "request.started",
                ts: "2026-12-26T22:00:00.000Z",
                mono_ns: 1_000_000,
                session_id: "leg-s",
                producer: { name: "p", version: "1", node_id: "n" },
                attrs: { prompt_tokens: 3 },
            };
            const out = normalizeLegacyEnvelopeFields(legacy) as Record<string, unknown>;
            expect(out.event_type).toBe("request.started");
            expect(out.wall_time).toBe("2026-12-26T22:00:00.000Z");
            expect(out.attributes).toEqual({ prompt_tokens: 3 });
            // Non-destructive: original untouched.
            expect(legacy.type).toBe("request.started");

            const chained = createNormalizedLiveAdapter();
            expect(chained({ type: "heartbeat" })).toEqual([]);
            expect((chained(legacy) as unknown[])).toHaveLength(1);

            const fanoutAdapter = capAdapterFanout(
                composeAdapters((v) => Array.from({ length: MAX_ADAPTER_FANOUT + 1 }, () => v)),
            );
            expect(() => fanoutAdapter({ x: 1 })).toThrow(/fan-out/i);

            // Feed through LiveIngestClient decode path and confirm validator still rejects malformed transformed output.
            const appended: ObservatoryEvent[] = [];
            const client = new LiveIngestClient({
                url: "http://127.0.0.1:9999/events",
                sink: {
                    append: (evs) => {
                        appended.push(...evs);
                    },
                },
                adapter: selected,
                discover: false,
                reconnect: false,
            });
            const gen = (client as unknown as {
                decodeLine(raw: string): Generator<{ event: ObservatoryEvent } | { cursor: string | null }>;
            }).decodeLine.bind(client);
            const emitted = [...gen(JSON.stringify(legacy))].filter((x): x is { event: ObservatoryEvent } => "event" in x);
            expect(emitted).toHaveLength(1);
            expect(emitted[0]!.event.event_type).toBe("request.started");

            const droppedCtrl = [...gen(JSON.stringify({ type: "heartbeat" }))].filter((x) => "event" in x);
            expect(droppedCtrl).toHaveLength(0);

            const malformed = [...gen(JSON.stringify({ type: "request.started", attrs: {} }))].filter((x) => "event" in x);
            expect(malformed).toHaveLength(0);
            expect(client.status.rejected).toBe(1);

            // Round-2: adapterProfile option resolves selectLiveAdapterForProfile cleanly.
            const profiledClient = new LiveIngestClient({
                url: "http://127.0.0.1:9999/events",
                sink: { append: () => undefined },
                adapterProfile: NORMALIZED_ADAPTER_PROFILE,
                discover: false,
                reconnect: false,
            });
            const pGen = (profiledClient as unknown as {
                decodeLine(raw: string): Generator<{ event: ObservatoryEvent } | { cursor: string | null }>;
            }).decodeLine.bind(profiledClient);
            const pEmitted = [...pGen(JSON.stringify(legacy))].filter((x): x is { event: ObservatoryEvent } => "event" in x);
            expect(pEmitted).toHaveLength(1);
            expect(pEmitted[0]!.event.event_type).toBe("request.started");
            expect([...pGen(JSON.stringify({ type: "heartbeat" }))].filter((x) => "event" in x)).toHaveLength(0);
        });

        it("Orphan #13: buildRangeRequestFacts scopes colliding request_ids across producers, marks incomplete, and caps rows", () => {
            const events: ObservatoryEvent[] = [
                makeEvent(1, "request.started", { prompt_tokens: 10 }, { request_id: "shared-1" }),
                makeEvent(2, "request.started", { prompt_tokens: 20 }, {
                    request_id: "shared-1",
                    producer: { name: "sonder-runtime", version: "0.5.0", node_id: "node-b", instance_id: "inst-b", role: "runtime", synthetic: true },
                }),
                makeEvent(3, "request.completed", { completion_tokens: 15 }, { request_id: "shared-1" }),
                makeEvent(4, "request.started", { prompt_tokens: 5 }, { request_id: "req-extra" }),
                makeEvent(5, "request.completed", { completion_tokens: 7 }, { request_id: "req-extra" }),
            ];

            const report = buildRangeRequestFacts(events, { fromNs: events[0]!.mono_ns, toNs: events[2]!.mono_ns }, { maxRows: 10 });
            expect(report.totalMatching).toBe(2);
            expect(report.truncated).toBe(false);
            const byProd = new Map(report.rows.map((r) => [r.producerName, r]));
            expect(byProd.get("sonder-inference")?.outcome).toBe("completed");
            expect(byProd.get("sonder-inference")?.incomplete).toBe(false);
            expect(byProd.get("sonder-runtime")?.outcome).toBe("open");
            expect(byProd.get("sonder-runtime")?.incomplete).toBe(true);
            expect(byProd.get("sonder-inference")?.label).not.toBe(byProd.get("sonder-runtime")?.label);

            const capped = buildRangeRequestFacts(events, {}, { maxRows: 2 });
            expect(capped.totalMatching).toBe(3);
            expect(capped.rows).toHaveLength(2);
            expect(capped.truncated).toBe(true);

            // Round-2: two instances of the same producer/node sharing a request_id are disambiguated by instance_id.
            const instEvents: ObservatoryEvent[] = [
                makeEvent(1, "request.started", { prompt_tokens: 4 }, { request_id: "dup-inst" }),
                makeEvent(2, "request.started", { prompt_tokens: 6 }, {
                    request_id: "dup-inst",
                    producer: { name: "sonder-inference", version: "0.5.0", node_id: "node-a", instance_id: "inst-b", role: "inference", synthetic: true },
                }),
            ];
            const instReport = buildRangeRequestFacts(instEvents);
            expect(instReport.rows).toHaveLength(2);
            expect(instReport.rows[0]!.label).toContain("inst-a");
            expect(instReport.rows[1]!.label).toContain("inst-b");
        });

        it("Orphan #15: prefill_decode filter category uses isPrefillDecodeEvent, updates cache key, resets cleanly, and scopes filtered exports", () => {
            const store = new SessionStore({ maxLiveEvents: 64, maxLiveBytes: 1024 * 1024 });
            store.reset("live", "pd-filter");
            const evs = [
                makeEvent(1, "request.started", { prompt_tokens: 10 }),
                makeEvent(2, "tool.called", { tool: "calc" }),
                makeEvent(3, "inference.token.generated", { tokens: 1 }),
                makeEvent(4, "telemetry.dropped", { dropped: 0 }),
                makeEvent(5, "request.completed", { completion_tokens: 1 }),
            ];
            store.append(evs);

            const expectedCount = evs.filter(isPrefillDecodeEvent).length;
            expect(expectedCount).toBe(3);

            const idx = new EventFilterIndex();
            expect(idx.update(store.events, { cls: "prefill_decode", text: "" })).toBe(expectedCount);
            expect(idx.update(store.events, { cls: "tool", text: "" })).toBe(1);
            expect(idx.update(store.events, { cls: "prefill_decode", text: "" })).toBe(expectedCount);

            const rows = new FilteredRows();
            expect(rows.update(store.events, { cls: "prefill_decode", text: "" })).toBe(expectedCount);
            expect(rows.update(store.events, { cls: "all", text: "" })).toBe(evs.length);

            // Recording replacement resets cleanly.
            store.reset("file", "pd-filter-2");
            store.append([makeEvent(10, "tool.called", { tool: "only" })]);
            expect(idx.update(store.events, { cls: "prefill_decode", text: "" })).toBe(0);
            expect(rows.update(store.events, { cls: "prefill_decode", text: "" })).toBe(0);

            // Filtered exports apply prefill_decode only when explicitly selected.
            expect(filterEvents(evs, { cls: "prefill_decode" }).map((e) => e.event_type)).toEqual([
                "request.started",
                "inference.token.generated",
                "request.completed",
            ]);
            expect(filterEvents(evs, {})).toHaveLength(evs.length);

            store.reset("file", "pd-export");
            store.append(evs);
            const report = buildReportForExportRender({
                events: store.events,
                range: { cls: "prefill_decode" },
                generatedAt: new Date("2026-12-26T22:00:00Z"),
            });
            expect(report.format).toBe(EXPORT_FORMAT);
            expect(report.source.exportedEvents).toBe(3);
            expect(report.source.totalEvents).toBe(5);

            // Round-2: EventTable.findNextMatch() stale-index linear fallback handles "prefill_decode".
            const fallbackMatch = EventTable.prototype.findNextMatch.call(
                { state: null },
                evs,
                1,
                "prefill_decode",
                "",
            );
            expect(fallbackMatch?.event_type).toBe("inference.token.generated");
        });

        it("Orphan #16: verifyExportSensitivityCacheParity checks cold vs cached agreement, +1 build delta, and 0 listener leaks", () => {
            const storeA = new SessionStore({ maxLiveEvents: 64, maxLiveBytes: 1024 * 1024 });
            const storeB = new SessionStore({ maxLiveEvents: 64, maxLiveBytes: 1024 * 1024 });
            storeA.reset("live", "parity-a");
            storeB.reset("live", "parity-b");
            storeA.append([makeEvent(1, "request.started", { prompt_tokens: 12 })]);
            storeB.append([makeEvent(2, "request.started", { prompt: "synthetic private" })]);

            const cleanCheck = verifyExportSensitivityCacheParity(storeA.events);
            expect(cleanCheck.ok).toBe(true);
            expect(cleanCheck.cached.sensitive).toBe(false);
            expect(cleanCheck.rebuilt).toEqual(cleanCheck.cached);
            expect(cleanCheck.statsDelta.builds).toBe(1);
            expect(cleanCheck.statsDelta.reads).toBe(1);
            expect(cleanCheck.listenerDelta).toBe(0);

            const sensitiveCheck = verifyExportSensitivityCacheParity(storeB.events);
            expect(sensitiveCheck.ok).toBe(true);
            expect(sensitiveCheck.cached.sensitive).toBe(true);
            expect(sensitiveCheck.rebuilt).toEqual(sensitiveCheck.cached);
            expect(sensitiveCheck.statsDelta.builds).toBe(1);
            expect(sensitiveCheck.listenerDelta).toBe(0);
        });
    });
});
