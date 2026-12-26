/**
 * Wave-15E integration tests:
 *   1. OBS-REPORT-TYPED-FIELDS & TREE2/CPLM telemetry:
 *      - proposed_draft_tokens / accepted_draft_tokens (strict safe ints, 0 <= accepted <= proposed)
 *      - effective_spec_method closed allowlist ("cplm-tree2", "ngram", "draft", "mtp", "none")
 *      - sensitivity.ts allowlist sync (enum passes, free-text flagged)
 *      - health.ts diagnostics.cplm.{total_touched_vocab, max_touched_vocab, last_touched_vocab}
 *   2. W19-N08 CompareController prefix-bounded compareSessionsAt
 *   3. W19-N09 buildReportAt producer-scoped sharedPrefix typed section + mutation isolation
 *   4. W19-N12 Diagnostics bookmark reuse stats for reportIndexStats & analysisIndexStats
 */
import { describe, expect, it } from "vitest";
import { compareSessions, compareSessionsAt, CompareController } from "../src/compare";
import { analysisIndexStats, analyzeSessionAt } from "../src/compare/summary";
import { FindingsController, renderFindingsPanel, sanitizeDiagnosticIndexStat } from "../src/diagnostics";
import { assessExportSensitivity, buildReport, buildReportAt, renderJson, reportIndexStats, toJsonExportObject } from "../src/export";
import { parseHealth } from "../src/ingest/live/health";
import type { ObservatoryEvent } from "../src/protocol/events";
import { readEffectiveSpecMethod, speculationReport } from "../src/query/attributes";
import { producerStreamKey } from "../src/query/identity";
import { readRegisteredIndexStats } from "../src/query/indexStatsRegistry";
import { deriveMetrics } from "../src/query/metrics";
import { prefillDecodeIndexStats } from "../src/query/prefillDecodeIndex";
import { deriveSharedPrefixSummary, eventCplmExtendedTelemetry, sharedPrefixIndexStats } from "../src/query/sharedPrefix";
import { SessionStore } from "../src/replay/session";

const RECEIPT_HEX = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";

function makeEvent(
    ms: number,
    event_type: string,
    attributes: Record<string, unknown> = {},
    extra: Partial<ObservatoryEvent> = {},
): ObservatoryEvent {
    const baseWall = Date.parse("2026-12-26T19:00:00.000Z");
    const seq = extra.sequence ?? Math.max(1, Math.floor(ms) + 1);
    return {
        schema: "sonder.observatory.event/1",
        event_id: extra.event_id ?? `w15e-${seq}-${event_type}`,
        sequence: seq,
        event_type,
        wall_time: new Date(baseWall + ms).toISOString(),
        mono_ns: ms * 1_000_000,
        session_id: extra.session_id ?? "sess-w15e",
        producer: extra.producer ?? {
            name: "sonder-inference",
            version: "0.5.0",
            node_id: "node-a",
            instance_id: "inst-a",
            role: "inference",
            synthetic: true,
        },
        request_id: extra.request_id ?? null,
        model_instance_id: extra.model_instance_id ?? null,
        attributes,
    };
}

function makeCompareSession(tag: string, count: number, extraMs = 0): ObservatoryEvent[] {
    const out: ObservatoryEvent[] = [];
    for (let i = 0; i < count; i += 1) {
        const reqId = `req-${tag}-${Math.floor(i / 2)}`;
        const isStart = i % 2 === 0;
        out.push(
            makeEvent(
                i * 100 + extraMs,
                isStart ? "request.started" : "request.completed",
                isStart
                    ? { kind: "chat", prompt_tokens: 100 + i }
                    : {
                          outcome: "completed",
                          stop_reason: "stop",
                          prompt_tokens: 100 + i - 1,
                          completion_tokens: 10 + i,
                          ttft_ms: 20 + i,
                          total_ms: 80 + i,
                      },
                {
                    event_id: `${tag}-ev-${i}`,
                    sequence: i + 1,
                    session_id: `sess-${tag}`,
                    request_id: reqId,
                    producer: {
                        name: "sonder-inference",
                        version: "0.5.0",
                        node_id: "workstation",
                        instance_id: `inst-${tag}`,
                        role: "inference",
                        synthetic: true,
                    },
                },
            ),
        );
    }
    return out;
}

describe("Wave-15E Deliverable 1: OBS-REPORT-TYPED-FIELDS & TREE2/CPLM telemetry", () => {
    it("reads native proposed_draft_tokens / accepted_draft_tokens strictly and rejects invalid shapes", () => {
        expect(
            speculationReport(
                makeEvent(1, "request.completed", {
                    proposed_draft_tokens: 12,
                    accepted_draft_tokens: 9,
                    effective_spec_method: "cplm-tree2",
                }),
            ),
        ).toEqual({
            draftTokens: 12,
            acceptedTokens: 9,
            source: "proposed_draft_tokens",
            effectiveSpecMethod: "cplm-tree2",
        });

        // Zero-draft exact boundary.
        expect(
            speculationReport(
                makeEvent(2, "request.completed", {
                    proposed_draft_tokens: 0,
                    accepted_draft_tokens: 0,
                    effective_spec_method: "none",
                }),
            ),
        ).toEqual({
            draftTokens: 0,
            acceptedTokens: 0,
            source: "proposed_draft_tokens",
            effectiveSpecMethod: "none",
        });

        // Invalid counts: accepted > proposed, booleans, floats, NaN, Infinity, strings, negatives, unsafe ints.
        const badPairs: Record<string, unknown>[] = [
            { proposed_draft_tokens: 4, accepted_draft_tokens: 5 },
            { proposed_draft_tokens: true, accepted_draft_tokens: 0 },
            { proposed_draft_tokens: 4, accepted_draft_tokens: false },
            { proposed_draft_tokens: 4.5, accepted_draft_tokens: 2 },
            { proposed_draft_tokens: 4, accepted_draft_tokens: 2.1 },
            { proposed_draft_tokens: Number.NaN, accepted_draft_tokens: 0 },
            { proposed_draft_tokens: Number.POSITIVE_INFINITY, accepted_draft_tokens: 0 },
            { proposed_draft_tokens: "4", accepted_draft_tokens: "2" },
            { proposed_draft_tokens: -1, accepted_draft_tokens: 0 },
            { proposed_draft_tokens: Number.MAX_SAFE_INTEGER + 1, accepted_draft_tokens: 0 },
        ];
        for (const attrs of badPairs) {
            expect(speculationReport(makeEvent(3, "request.completed", attrs))).toBeNull();
        }

        // Legacy backend_draft_* continues to work and accepts normalized effective_spec_method.
        expect(
            speculationReport(
                makeEvent(4, "request.completed", {
                    backend_draft_tokens: 6,
                    backend_draft_accepted_tokens: 4,
                    effective_spec_method: "  MTP ",
                }),
            ),
        ).toEqual({
            draftTokens: 6,
            acceptedTokens: 4,
            source: "backend_draft_tokens",
            effectiveSpecMethod: "mtp",
        });
    });

    it("validates closed effective_spec_method allowlist in attributes, sharedPrefix, reuseMetrics, and sensitivity", () => {
        for (const method of ["cplm-tree2", "ngram", "draft", "mtp", "none"] as const) {
            expect(readEffectiveSpecMethod(method)).toBe(method);
            expect(readEffectiveSpecMethod(`  ${method.toUpperCase()}  `)).toBe(method);
        }
        for (const bad of ["", "custom-tree", "cplm-tree3", "user prompt text", 42, true, null, {}]) {
            expect(readEffectiveSpecMethod(bad)).toBeNull();
        }

        // sharedPrefix.eventCplmExtendedTelemetry extracts native & legacy draft counts + method.
        const nativeEv = makeEvent(10, "request.completed", {
            effective_spec_method: "cplm-tree2",
            proposed_draft_tokens: 10,
            accepted_draft_tokens: 7,
        });
        expect(eventCplmExtendedTelemetry(nativeEv)).toMatchObject({
            effectiveSpecMethod: "cplm-tree2",
            proposedDraftTokens: 10,
            acceptedDraftTokens: 7,
        });

        const legacyEv = makeEvent(11, "request.completed", {
            cplm_sidecar: {
                effective_spec_method: "ngram",
                backend_draft_tokens: 8,
                backend_draft_accepted_tokens: 3,
            },
        });
        expect(eventCplmExtendedTelemetry(legacyEv)).toMatchObject({
            effectiveSpecMethod: "ngram",
            proposedDraftTokens: 8,
            acceptedDraftTokens: 3,
        });

        const badDraftEv = makeEvent(12, "request.completed", {
            proposed_draft_tokens: 3,
            accepted_draft_tokens: 4,
            effective_spec_method: "free-text-leak",
        });
        expect(eventCplmExtendedTelemetry(badDraftEv)).toBeNull();

        // reuseMetrics aggregates native proposed/accepted and byMethod.
        const metrics = deriveMetrics([
            makeEvent(0, "request.started", { kind: "chat" }, { request_id: "r1" }),
            makeEvent(
                5,
                "request.completed",
                {
                    outcome: "completed",
                    proposed_draft_tokens: 10,
                    accepted_draft_tokens: 8,
                    effective_spec_method: "cplm-tree2",
                },
                { request_id: "r1" },
            ),
            makeEvent(10, "request.started", { kind: "chat" }, { request_id: "r2" }),
            makeEvent(
                15,
                "request.completed",
                {
                    outcome: "completed",
                    backend_draft_tokens: 5,
                    backend_draft_accepted_tokens: 2,
                    effective_spec_method: "ngram",
                },
                { request_id: "r2" },
            ),
        ]);
        expect(metrics.speculation).toMatchObject({
            requests: 2,
            draftTokens: 15,
            acceptedTokens: 10,
            acceptanceRate: 10 / 15,
            acceptedPerRequest: 5,
        });
        expect(metrics.speculation.byMethod).toEqual({
            "cplm-tree2": { requests: 1, draftTokens: 10, acceptedTokens: 8, acceptanceRate: 0.8, acceptedPerRequest: 8 },
            ngram: { requests: 1, draftTokens: 5, acceptedTokens: 2, acceptanceRate: 0.4, acceptedPerRequest: 2 },
        });

        // sensitivity.ts allows all closed enum values and flags free-text prose.
        const start = makeEvent(0, "session.started", { text_capture: "off" });
        for (const method of ["cplm-tree2", "ngram", "draft", "mtp", "none"]) {
            const ev = makeEvent(1, "request.completed", { effective_spec_method: method });
            expect(assessExportSensitivity([start, ev]).unrecognizedText).toBeUndefined();
        }
        const badSens = makeEvent(2, "request.completed", { effective_spec_method: "secret user prompt" });
        const sens = assessExportSensitivity([start, badSens]);
        expect(sens.sensitive).toBe(true);
        expect(sens.unrecognizedText).toBe(true);
    });

    it("parses diagnostics.cplm touched_vocab fields strictly in health.ts and omits cplm when all invalid/absent", () => {
        const valid = parseHealth({
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: ["speculative"],
                    runtime: {
                        diagnostics: {
                            cplm: {
                                lex_receipt_sha256: `sha256:${RECEIPT_HEX.toUpperCase()}`,
                                total_touched_vocab: 4096,
                                max_touched_vocab: 512,
                                last_touched_vocab: 128,
                            },
                        },
                    },
                },
                {
                    name: "only-touched",
                    available: true,
                    capabilities: [],
                    runtime: {
                        diagnostics: {
                            cplm: {
                                total_touched_vocab: 0,
                                max_touched_vocab: 12.5,
                                last_touched_vocab: -3,
                            },
                        },
                    },
                },
                {
                    name: "all-invalid",
                    available: true,
                    capabilities: [],
                    runtime: {
                        diagnostics: {
                            cplm: {
                                lex_receipt_sha256: "not-a-hash",
                                total_touched_vocab: true,
                                max_touched_vocab: "512",
                                last_touched_vocab: Number.MAX_SAFE_INTEGER + 1,
                            },
                        },
                    },
                },
            ],
            models: [],
        });
        expect(valid).not.toBeNull();
        expect(valid!.backends[0]!.runtime?.diagnostics?.cplm).toEqual({
            lexReceiptSha256: RECEIPT_HEX,
            totalTouchedVocab: 4096,
            maxTouchedVocab: 512,
            lastTouchedVocab: 128,
        });
        expect(valid!.backends[1]!.runtime?.diagnostics?.cplm).toEqual({
            lexReceiptSha256: null,
            totalTouchedVocab: 0,
            maxTouchedVocab: null,
            lastTouchedVocab: null,
        });
        expect(valid!.backends[2]!.runtime).toBeUndefined();
    });
});

describe("Wave-15E Deliverable 2: W19-N08 CompareController prefix-bounded compareSessionsAt", () => {
    it("matches manual slicing across empty, unequal, exact-boundary, clipping, swap, and full-session default", () => {
        const storeA = new SessionStore({ maxLiveEvents: 64 });
        const storeB = new SessionStore({ maxLiveEvents: 64 });
        storeA.reset("file", "a");
        storeB.reset("file", "b");
        storeA.append(makeCompareSession("a", 8));
        storeB.append(makeCompareSession("b", 6, 10));

        const ctl = new CompareController({ mode: "request" });
        ctl.setRecording("a", storeA.events, "a.ndjson");
        ctl.setRecording("b", storeB.events, "b.ndjson");

        // Full-session default matches compareSessions directly.
        expect(ctl.compareState()).toEqual({ mode: "request", aCount: null, bCount: null, bounded: false });
        expect(ctl.comparison()!.totals).toEqual(compareSessions(storeA.events, storeB.events, "request").totals);

        const cases: [number, number, number, number][] = [
            [0, 0, 0, 0],
            [2, 4, 2, 4],
            [6, 2, 6, 2],
            [8, 6, 8, 6],
            [-5, 999, 0, 6],
            [0, 3.9, 0, 3],
        ];
        for (const [rawA, rawB, expA, expB] of cases) {
            const stampBefore = ctl.stamp();
            ctl.setPrefixCounts(rawA, rawB);
            expect(ctl.compareState()).toEqual({ mode: "request", aCount: expA, bCount: expB, bounded: true });
            expect(ctl.side("a").prefixCount).toBe(expA);
            expect(ctl.side("b").prefixCount).toBe(expB);
            const expected = compareSessions(storeA.events.slice(0, expA), storeB.events.slice(0, expB), "request");
            const actual = ctl.comparison()!;
            expect(actual.a.eventCount).toBe(expA);
            expect(actual.b.eventCount).toBe(expB);
            expect(actual.totals).toEqual(expected.totals);
            expect(ctl.stamp()).not.toBe(stampBefore);
        }

        // Non-finite inputs (NaN, Infinity, -Infinity) clear back to unbounded full-session default.
        for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
            ctl.setPrefixCounts(bad, bad);
            expect(ctl.compareState()).toEqual({ mode: "request", aCount: null, bCount: null, bounded: false });
        }

        // null count passed directly to compareSessionsAt is treated as full-session default.
        expect(
            compareSessionsAt(storeA.events, storeB.events, "request", null as unknown as number, undefined).totals,
        ).toEqual(compareSessions(storeA.events, storeB.events, "request").totals);

        // Distinct prefix bounds on the SAME recording array must keep stamp() stable (no cache thrash).
        ctl.setRecording("a", storeA.events, "shared-a.ndjson");
        ctl.setRecording("b", storeA.events, "shared-b.ndjson");
        ctl.setPrefixCounts(2, 4);
        const recStamp1 = ctl.stamp();
        const recStamp2 = ctl.stamp();
        expect(recStamp1).toBe(recStamp2);
        expect(ctl.comparison()!.a.eventCount).toBe(2);
        expect(ctl.comparison()!.b.eventCount).toBe(4);

        // Distinct prefix bounds on BOTH sides pointing at `current` must keep stamp() stable (no cache thrash).
        ctl.setCurrent(storeA.events, "live-current");
        ctl.useCurrent("a");
        ctl.useCurrent("b");
        ctl.setPrefixCounts(2, 4);
        const curStamp1 = ctl.stamp();
        const curStamp2 = ctl.stamp();
        expect(curStamp1).toBe(curStamp2);
        expect(ctl.comparison()!.a.eventCount).toBe(2);
        expect(ctl.comparison()!.b.eventCount).toBe(4);

        // Restoring distinct recordings for swap / reset checks.
        ctl.setRecording("a", storeA.events, "a.ndjson");
        ctl.setRecording("b", storeB.events, "b.ndjson");

        // Swap swaps prefix bounds alongside sources.
        ctl.setPrefixCounts(2, 4);
        ctl.swap();
        expect(ctl.compareState()).toEqual({ mode: "request", aCount: 4, bCount: 2, bounded: true });
        expect(ctl.comparison()!.a.eventCount).toBe(4);
        expect(ctl.comparison()!.b.eventCount).toBe(2);

        // Clearing prefix counts returns to exact full-session default.
        ctl.clearPrefixCounts();
        expect(ctl.compareState()).toEqual({ mode: "request", aCount: null, bCount: null, bounded: false });
        expect(ctl.comparison()!.totals).toEqual(compareSessions(storeB.events, storeA.events, "request").totals);

        // setRecording, useCurrent, and clear each reset that side's stale prefix bound.
        ctl.setPrefixCounts(2, 2);
        ctl.setRecording("a", storeA.events, "a-reloaded.ndjson");
        expect(ctl.compareState()).toEqual({ mode: "request", aCount: null, bCount: 2, bounded: true });
        ctl.setPrefixCounts(2, 2);
        ctl.useCurrent("a");
        expect(ctl.compareState()).toEqual({ mode: "request", aCount: null, bCount: 2, bounded: true });
        ctl.setPrefixCounts(2, 2);
        ctl.clear("a");
        expect(ctl.compareState()).toEqual({ mode: "request", aCount: null, bCount: 2, bounded: true });
    });
});

describe("Wave-15E Deliverable 3: W19-N09 producer-scoped sharedPrefix report section", () => {
    it("projects bounded producer-scoped sharedPrefix with parity, mutation isolation, and bookmark reuse", () => {
        const prodA = {
            name: "sonder-inference",
            version: "0.5.0",
            node_id: "node-a",
            instance_id: "inst-a",
            role: "inference",
            synthetic: true,
        };
        const prodB = {
            name: "sonder-inference",
            version: "0.5.0",
            node_id: "node-b",
            instance_id: "inst-b",
            role: "inference",
            synthetic: true,
        };
        const streamA = producerStreamKey({ producer: prodA } as ObservatoryEvent);
        const streamB = producerStreamKey({ producer: prodB } as ObservatoryEvent);

        const emptyStore = new SessionStore({ maxLiveEvents: 32 });
        emptyStore.reset("live", "empty");
        emptyStore.append([makeEvent(0, "session.started", { text_capture: "off" })]);
        const emptyReport = buildReportAt({ events: emptyStore.events, generatedAt: new Date("2026-12-26T19:00:00Z") });
        expect(emptyReport.sharedPrefix).toBeUndefined();
        expect("sharedPrefix" in toJsonExportObject(emptyReport)).toBe(false);

        const store = new SessionStore({ maxLiveEvents: 64 });
        store.reset("live", "multi-sp");
        store.append([
            makeEvent(0, "session.started", { text_capture: "off" }, { producer: prodA }),
            makeEvent(
                10,
                "kv.pool.configured",
                { active_coalesced_agents: 4, shared_prefix_tokens: 512, kv_bytes_saved: 4096, kv_tile_quant: "KVarN-Q8_0" },
                { producer: prodA },
            ),
            makeEvent(
                20,
                "cplm.sidecar.loaded",
                {
                    cplm_lex_format: "rans_v1",
                    cplm_lex_resident_bytes: 1000,
                    cplm_lex_dense_bytes: 4000,
                    effective_spec_method: "cplm-tree2",
                    proposed_draft_tokens: 8,
                    accepted_draft_tokens: 6,
                    diagnostics: { cplm: { lex_receipt_sha256: RECEIPT_HEX } },
                },
                { producer: prodA },
            ),
            makeEvent(
                30,
                "inference.token.generated",
                { unit: "token", count: 1, cplm_copy_gate: 0.5 },
                { producer: prodB, request_id: "rb-1" },
            ),
        ]);

        const fixedDate = new Date("2026-12-26T19:00:00.000Z");
        // All-stream parity & sensitivity.
        const rAllAt = buildReportAt({ events: store.events, generatedAt: fixedDate });
        const rAllBatch = buildReport({ events: store.events, generatedAt: fixedDate });
        expect(rAllAt.sharedPrefix).toEqual(rAllBatch.sharedPrefix);
        expect(rAllAt.sharedPrefix!.scope).toBeNull();
        expect(rAllAt.sharedPrefix!.streams.map((s) => s.streamKey).sort()).toEqual([streamA, streamB].sort());
        expect(assessExportSensitivity(store.events).sensitive).toBe(false);

        // Producer-scoped report filters both streams AND recent to streamA.
        const rScopedAt = buildReportAt({
            events: store.events,
            generatedAt: fixedDate,
            sharedPrefixStream: streamA,
        });
        const rScopedBatch = buildReport({
            events: store.events,
            generatedAt: fixedDate,
            sharedPrefixStream: streamA,
        });
        expect(rScopedAt.sharedPrefix).toEqual(rScopedBatch.sharedPrefix);
        expect(rScopedAt.sharedPrefix!.scope).toBe(streamA);
        expect(rScopedAt.sharedPrefix!.streams).toHaveLength(1);
        expect(rScopedAt.sharedPrefix!.streams[0]!.streamKey).toBe(streamA);
        expect(rScopedAt.sharedPrefix!.recent.every((r) => r.streamKey === streamA)).toBe(true);
        expect(rScopedAt.sharedPrefix!.streams[0]!.latestExtended).toMatchObject({
            lexFormat: "rans_v1",
            effectiveSpecMethod: "cplm-tree2",
            proposedDraftTokens: 8,
            acceptedDraftTokens: 6,
            lexReceiptSha256: RECEIPT_HEX,
        });

        // Partially retained prefix parity.
        const rPrefixAt = buildReportAt({ events: store.events, generatedAt: fixedDate }, 2);
        const rPrefixBatch = buildReport({ events: store.events.slice(0, 2), generatedAt: fixedDate });
        expect(rPrefixAt.sharedPrefix).toEqual(rPrefixBatch.sharedPrefix);

        // Bookmark reuse: repeated export increases reads without rebuilding.
        const spBefore = sharedPrefixIndexStats();
        const rAgain = buildReportAt({
            events: store.events,
            generatedAt: fixedDate,
            sharedPrefixStream: streamA,
        });
        const spAfter = sharedPrefixIndexStats();
        expect(spAfter.reads).toBeGreaterThan(spBefore.reads);
        expect(spAfter.builds).toBe(spBefore.builds);

        // Mutation isolation: mutating returned sharedPrefix never affects cache or subsequent exports.
        rScopedAt.sharedPrefix!.streams[0]!.summary!.kvBytesSaved = 999999;
        rScopedAt.sharedPrefix!.streams[0]!.latestExtended!.proposedDraftTokens = 1;
        rScopedAt.sharedPrefix!.recent[0]!.eventId = "MUTATED";
        expect(rAgain.sharedPrefix!.streams[0]!.summary!.kvBytesSaved).toBe(4096);
        expect(rAgain.sharedPrefix!.streams[0]!.latestExtended!.proposedDraftTokens).toBe(8);
        expect(rAgain.sharedPrefix!.recent[0]!.eventId).not.toBe("MUTATED");
        expect(deriveSharedPrefixSummary(store.events, undefined, streamA).streams[0]!.summary!.kvBytesSaved).toBe(4096);
    });
});

describe("Wave-15E Deliverable 4: W19-N12 reportIndexStats & analysisIndexStats diagnostics", () => {
    it("tracks build, extension, prefix reuse, and reset without leaking internal stats into exported JSON", () => {
        const store = new SessionStore({ maxLiveEvents: 64 });
        store.reset("live", "w15e-stats");
        store.append(makeCompareSession("st", 6));

        const rp0 = reportIndexStats();
        const an0 = analysisIndexStats();
        const report = buildReportAt({ events: store.events, generatedAt: new Date("2026-12-26T19:00:00Z") });
        analyzeSessionAt(store.events);
        const rp1 = reportIndexStats();
        const an1 = analysisIndexStats();

        expect(rp1.builds).toBe(rp0.builds + 1);
        expect(an1.builds).toBe(an0.builds + 1);

        // Append triggers extension (transfers increment, builds flat).
        store.append(makeCompareSession("st", 2, 1000).map((e, i) => ({ ...e, sequence: 7 + i, event_id: `st-ext-${i}` })));
        buildReportAt({ events: store.events, generatedAt: new Date("2026-12-26T19:00:00Z") });
        analyzeSessionAt(store.events);
        const rp2 = reportIndexStats();
        const an2 = analysisIndexStats();
        expect(rp2.transfers).toBeGreaterThan(rp1.transfers);
        expect(rp2.builds).toBe(rp1.builds);
        expect(an2.transfers).toBeGreaterThan(an1.transfers);
        expect(an2.builds).toBe(an1.builds);

        // Prefix re-read hits cached bookmark (lastDelta === 0 on report re-read at same count).
        buildReportAt({ events: store.events, generatedAt: new Date("2026-12-26T19:00:00Z") });
        expect(reportIndexStats().lastDelta).toBe(0);

        // Default JSON export omits internal bookmark index stats completely.
        const exportedJson = renderJson(report);
        for (const forbidden of ["reportIndexStats", "analysisIndexStats", "lastDelta", "rewinds", "transfers"]) {
            expect(exportedJson).not.toContain(forbidden);
        }

        // Registry exposes live analysis & report bookmark index stats without eager renderer imports.
        expect(readRegisteredIndexStats("analysis")).toEqual(an2);
        expect(readRegisteredIndexStats("report")).toEqual(reportIndexStats());

        // Diagnostics panel renders all 4 sanitized stat rows.
        const origDoc = globalThis.document;
        const makeEl = (tag: string) => {
            const children: unknown[] = [];
            const attrs: Record<string, string> = {};
            return {
                tagName: tag.toUpperCase(),
                children,
                attrs,
                className: "",
                textContent: "",
                setAttribute(k: string, v: string) {
                    attrs[k] = v;
                },
                append(...nodes: unknown[]) {
                    children.push(...nodes);
                },
                addEventListener() {
                    // noop
                },
            };
        };
        (globalThis as unknown as { document: unknown }).document = { createElement: makeEl };
        try {
            const fc = new FindingsController({
                highlightEvents: () => undefined,
                selectEvent: () => undefined,
            });
            const nodes = renderFindingsPanel(fc, {
                relativeTime: () => "0ms",
                onChange: () => undefined,
                indexStats: [
                    sanitizeDiagnosticIndexStat("prefillDecode", prefillDecodeIndexStats()),
                    sanitizeDiagnosticIndexStat("sharedPrefix", sharedPrefixIndexStats()),
                    sanitizeDiagnosticIndexStat("analysis", an2),
                    sanitizeDiagnosticIndexStat("report", rp2),
                ],
            });
            const flat = JSON.stringify(nodes);
            expect(flat).toContain("diag-index-stat-prefillDecode");
            expect(flat).toContain("diag-index-stat-sharedPrefix");
            expect(flat).toContain("diag-index-stat-analysis");
            expect(flat).toContain("diag-index-stat-report");
        } finally {
            (globalThis as unknown as { document: unknown }).document = origDoc;
        }
    });
});
