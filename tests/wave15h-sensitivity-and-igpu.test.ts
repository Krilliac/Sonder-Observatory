/**
 * Wave-15H integration & parity tests:
 *   1. `assessExportSensitivityAt` incremental 2-branch `HistoryBookmarkQuery`:
 *      - exact recursive `Object.is` parity with `assessExportSensitivity`
 *      - empty, 2-event live ticks, 80-event bursts, late `session.created(text_capture="off")` flip
 *      - `tool.called`, secrets, `unrecognizedText`, `truncated`/`unverifiedPayloads`
 *      - non-full `ExportRange` fallback & unordered plain array fallback
 *      - bounded `count` cursor & rewind without clobbering live watermark
 *      - caller mutation isolation
 *      - `clearExportSensitivityCache()` invalidation + multi-store `SessionStore.reset()` isolation
 *      - `"sensitivity"` registered in `indexStatsRegistry`
 *      - `exportSession` / `exportWithConfirmation` hitting bookmark index
 *      - `assessExportSensitivityAt(events, {})` NOT clearing `sharedExportFilterIndex`
 *   2. `CompareController.comparison()` avoids redundant `compareSessionsAt` calls on bounded ordered snapshots
 *   3. `createRenderer` & `createMemoryRenderer` default `powerPreference` to `"low-power"` and allow overrides
 */
import { describe, expect, it, vi } from "vitest";
import * as compareModule from "../src/compare/compare";
import { CompareController } from "../src/compare/controller";
import {
    assessExportSensitivity,
    assessExportSensitivityAt,
    clearExportSensitivityCache,
    exportSensitivityIndexStats,
    exportSession,
    exportWithConfirmation,
    filterEvents,
    hasExportFilterCache,
    SensitiveExportError,
    type ExportSensitivity,
} from "../src/export";
import { createRenderer } from "../src/inference3d/scene";
import type { ObservatoryEvent } from "../src/protocol/events";
import { readRegisteredIndexStats } from "../src/query/indexStatsRegistry";
import { SessionStore } from "../src/replay/session";
import { createMemoryRenderer } from "../src/xray3d/scene";

function makeEvent(
    seq: number,
    event_type: string,
    attributes: Record<string, unknown> = {},
    extra: Partial<ObservatoryEvent> = {},
): ObservatoryEvent {
    const ms = seq * 10;
    return {
        schema: "sonder.observatory.event/1",
        event_id: `w15h-${seq}-${event_type}`,
        sequence: seq,
        event_type,
        wall_time: new Date(Date.parse("2026-12-26T22:00:00.000Z") + ms).toISOString(),
        mono_ns: ms * 1_000_000,
        session_id: "sess-w15h",
        producer: {
            name: "sonder-inference",
            version: "0.5.0",
            node_id: "workstation",
            instance_id: "inst-w15h",
            role: "inference",
            synthetic: true,
        },
        request_id: `req-w15h-${Math.floor(seq / 4) + 1}`,
        run_id: `run-w15h-${Math.floor(seq / 8) + 1}`,
        model_instance_id: null,
        attributes,
        ...extra,
    };
}

function makeDeepObject(depth: number): Record<string, unknown> {
    let cur: Record<string, unknown> = { ok: 1 };
    for (let i = 0; i < depth; i += 1) {
        cur = { nested: cur };
    }
    return cur;
}

function assertDeepObjectIs(actual: unknown, expected: unknown, label = "root"): void {
    if (Object.is(actual, expected)) {
        return;
    }
    if (typeof actual !== typeof expected || actual === null || expected === null || typeof actual !== "object") {
        throw new Error(`Object.is mismatch at ${label}: actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`);
    }
    const ak = Object.keys(actual as Record<string, unknown>);
    const ek = Object.keys(expected as Record<string, unknown>);
    expect(ak, `key order mismatch at ${label}`).toEqual(ek);
    for (const k of ak) {
        assertDeepObjectIs(
            (actual as Record<string, unknown>)[k],
            (expected as Record<string, unknown>)[k],
            `${label}.${k}`,
        );
    }
}

function assertParity(events: readonly ObservatoryEvent[], label: string, range = {}, count?: number): ExportSensitivity {
    const actual = assessExportSensitivityAt(events, range, count);
    const sliced =
        count === undefined
            ? events
            : events.slice(0, Number.isNaN(count) ? 0 : Math.max(0, Math.min(events.length, Math.floor(count))));
    const expected = assessExportSensitivity(sliced, range);
    assertDeepObjectIs(actual, expected, label);
    return actual;
}

describe("Wave-15H 1: assessExportSensitivityAt incremental bookmark & hygiene wiring", () => {
    it("matches assessExportSensitivity with Object.is parity across empty, live ticks, bursts, and late policy flip", () => {
        const store = new SessionStore({ maxLiveEvents: 5000, maxLiveBytes: 16 * 1024 * 1024 });
        store.reset("live", "w15h-parity");

        // Empty ordered store and empty plain array
        assertParity(store.events, "empty-store");
        assertParity([], "empty-plain");

        // Build 1,000 lenient events including an additive envelope short structural token
        // (clean when strictCaptureOff=false, unrecognizedText when strictCaptureOff=true!).
        const initial: ObservatoryEvent[] = [];
        for (let i = 1; i <= 1000; i += 1) {
            const extra = i === 17 ? ({ extra_tag: "ok_token" } as Partial<ObservatoryEvent>) : {};
            initial.push(makeEvent(i, "request.started", { kind: "chat", model: "qwen3-8b" }, extra));
        }
        store.append(initial);
        const lenient = assertParity(store.events, "lenient-1000");
        expect(lenient.capturePolicy).toBe("unspecified");
        expect(lenient.unrecognizedText).toBeUndefined();
        expect(lenient.sensitive).toBe(false);

        // 2-event live tick must transfer bookmark cleanly with delta=2
        const beforeTick = exportSensitivityIndexStats();
        store.append([
            makeEvent(1001, "request.started", { kind: "chat" }),
            makeEvent(1002, "request.completed", { status: "ok" }),
        ]);
        assertParity(store.events, "tick-2");
        const afterTick = exportSensitivityIndexStats();
        expect(afterTick.transfers).toBe(beforeTick.transfers + 1);
        expect(afterTick.lastDelta).toBe(2);

        // 80-event burst
        const burst: ObservatoryEvent[] = [];
        for (let i = 1003; i <= 1082; i += 1) {
            burst.push(makeEvent(i, "inference.token.generated", { layer: "L0" }));
        }
        store.append(burst);
        assertParity(store.events, "burst-80");
        expect(exportSensitivityIndexStats().lastDelta).toBe(80);

        // Late session.created(text_capture="off") flips active branch from lenient -> strict in O(1)!
        const beforeFlip = exportSensitivityIndexStats();
        store.append([makeEvent(1083, "session.created", { text_capture: "off" })]);
        const flipped = assertParity(store.events, "late-policy-flip-off");
        const afterFlip = exportSensitivityIndexStats();
        expect(afterFlip.transfers).toBe(beforeFlip.transfers + 1);
        expect(afterFlip.lastDelta).toBe(1);
        expect(flipped.capturePolicy).toBe("off");
        expect(flipped.unrecognizedText).toBe(true);
        expect(flipped.unrecognizedTextEvents).toBe(1);
        expect(flipped.sensitive).toBe(true);

        // Inject tool payload, secret key, secret value, unrecognized text, and deep payload (truncated/unverified)
        store.append([
            makeEvent(1084, "tool.called", { tool: "shell", args: "echo hi" }),
            makeEvent(1085, "request.started", { api_key: "super-secret-value-1234" }),
            makeEvent(1086, "request.started", { prompt: "user text" }),
            makeEvent(1087, "request.started", { freeform_prose: "not on allowlist" }),
            makeEvent(1088, "request.started", { deep: makeDeepObject(24) }),
        ]);
        const rich = assertParity(store.events, "all-flags-set");
        expect(rich.sensitive).toBe(true);
        expect(rich.fullText).toBe(true);
        expect(rich.toolPayloads).toBe(true);
        expect(rich.toolPayloadEvents).toBe(1);
        expect(rich.secrets).toBe(true);
        expect(rich.secretEvents).toBe(1);
        expect(rich.unrecognizedText).toBe(true);
        expect(rich.unverifiedPayloads).toBe(true);
        expect(rich.capturePolicy).toBe("off");
    });

    it("falls back cleanly for non-full ExportRange, unordered arrays, and bounded count/rewind cursors", () => {
        const store = new SessionStore({ maxLiveEvents: 100, maxLiveBytes: 1024 * 1024 });
        store.reset("live", "w15h-fallback");
        store.append([
            makeEvent(1, "session.started", { text_capture: "off" }),
            makeEvent(2, "request.failed", { status: "err" }),
            makeEvent(3, "tool.called", { tool: "fs", args: "cat /etc/hosts" }),
            makeEvent(4, "request.completed", { status: "ok" }),
        ]);

        // Non-full ranges
        assertParity(store.events, "range-cls", { cls: "error" });
        assertParity(store.events, "range-text", { text: "tool" });
        assertParity(store.events, "range-time", { fromNs: 20_000_000, toNs: 30_000_000 });

        // Unordered plain array
        const plain = [
            makeEvent(10, "session.started", { text_capture: "full" }),
            makeEvent(11, "tool.called", { args: "rm" }),
        ];
        assertParity(plain, "unordered-plain");

        // Warm live watermark at length 4, then test bounded count edge cases and rewind
        const full = assertParity(store.events, "full-4");
        const beforeRewind = exportSensitivityIndexStats();
        expect(assertParity(store.events, "count-0", {}, 0).sensitive).toBe(false);
        expect(assertParity(store.events, "count-nan", {}, Number.NaN).sensitive).toBe(false);
        expect(assertParity(store.events, "count-neg", {}, -5).sensitive).toBe(false);
        expect(assertParity(store.events, "count-neginf", {}, Number.NEGATIVE_INFINITY).sensitive).toBe(false);
        expect(assertParity(store.events, "count-float", {}, 2.9).toolPayloads).toBe(false);
        expect(assertParity(store.events, "count-inf", {}, Number.POSITIVE_INFINITY)).toEqual(full);
        expect(exportSensitivityIndexStats().rewinds).toBeGreaterThan(beforeRewind.rewinds);

        // Appending after rewind must still reuse live watermark (lastDelta === 1, NOT full rescan)
        store.append([makeEvent(5, "request.completed", { status: "ok" })]);
        assertParity(store.events, "after-rewind-append");
        expect(exportSensitivityIndexStats().lastDelta).toBe(1);
    });

    it("isolates cached state from caller mutation, handles clearExportSensitivityCache(), and isolates concurrent stores", () => {
        const storeA = new SessionStore({ maxLiveEvents: 64, maxLiveBytes: 1024 * 1024 });
        storeA.reset("live", "w15h-store-a");
        storeA.append([
            makeEvent(1, "session.started", { text_capture: "off" }),
            makeEvent(2, "request.started", { status: "ok" }),
        ]);
        const snapA = storeA.events;

        const first = assessExportSensitivityAt(snapA);
        expect(first.sensitive).toBe(false);
        first.sensitive = true;
        first.secretEvents = 99;
        first.capturePolicy = "corrupted";
        const second = assessExportSensitivityAt(snapA);
        expect(second.sensitive).toBe(false);
        expect(second.secretEvents).toBe(0);
        expect(second.capturePolicy).toBe("off");

        // Concurrent store reset must NOT invalidate storeA's bookmark cache
        const storeB = new SessionStore({ maxLiveEvents: 64, maxLiveBytes: 1024 * 1024 });
        storeB.reset("live", "w15h-store-b");
        storeB.append([makeEvent(1, "request.started", { status: "ok" })]);
        assessExportSensitivityAt(storeB.events);
        const beforeResetB = exportSensitivityIndexStats();
        storeB.reset("live", "w15h-store-b2");
        storeA.append([makeEvent(3, "request.completed", { status: "ok" })]);
        assertParity(storeA.events, "storeA-survives-storeB-reset");
        expect(exportSensitivityIndexStats().transfers).toBe(beforeResetB.transfers + 1);
        expect(exportSensitivityIndexStats().lastDelta).toBe(1);

        // Explicit clearExportSensitivityCache() must rebuild once on a held snapshot,
        // keep subsequent reads cached, and immediately resume O(delta) transfers on append!
        const snapA2 = storeA.events;
        const beforeClear = exportSensitivityIndexStats();
        clearExportSensitivityCache();
        expect(exportSensitivityIndexStats().lastDelta).toBe(beforeClear.lastDelta);
        const rebuilt = assertParity(snapA2, "after-explicit-clear");
        const afterRebuild = exportSensitivityIndexStats();
        expect(rebuilt.sensitive).toBe(false);
        expect(afterRebuild.builds).toBe(beforeClear.builds + 1);
        expect(afterRebuild.faults).toBe(beforeClear.faults);

        // Second read of the same snapshot MUST hit cache (no extra build or event scan).
        assertParity(snapA2, "after-explicit-clear-cached-read");
        const afterCachedRead = exportSensitivityIndexStats();
        expect(afterCachedRead.builds).toBe(afterRebuild.builds);
        expect(afterCachedRead.events).toBe(afterRebuild.events);

        // Appending +1 event to storeA MUST resume O(1) incremental transfer (lastDelta === 1, no rebuild).
        storeA.append([makeEvent(4, "request.completed", { status: "ok" })]);
        assertParity(storeA.events, "after-explicit-clear-append");
        const afterPostClearAppend = exportSensitivityIndexStats();
        expect(afterPostClearAppend.builds).toBe(afterRebuild.builds);
        expect(afterPostClearAppend.transfers).toBe(afterRebuild.transfers + 1);
        expect(afterPostClearAppend.lastDelta).toBe(1);
    });

    it("registers 'sensitivity' in indexStatsRegistry, wires exportSession/exportWithConfirmation, and does not clear sharedExportFilterIndex", async () => {
        const store = new SessionStore({ maxLiveEvents: 64, maxLiveBytes: 1024 * 1024 });
        store.reset("live", "w15h-export");
        store.append([
            makeEvent(1, "session.started", { text_capture: "off" }),
            makeEvent(2, "request.failed", { status: "err" }),
            makeEvent(3, "tool.called", { tool: "shell", args: "ls" }),
        ]);

        // Populate sharedExportFilterIndex via a non-full range filter
        expect(filterEvents(store.events, { cls: "error" })).toHaveLength(1);
        expect(hasExportFilterCache()).toBe(true);

        // assessExportSensitivityAt(events, {}) MUST preserve sharedExportFilterIndex
        const beforeExport = exportSensitivityIndexStats();
        const assessment = assessExportSensitivityAt(store.events, {});
        expect(assessment.toolPayloads).toBe(true);
        expect(hasExportFilterCache()).toBe(true);

        // Registered stats match exportSensitivityIndexStats()
        expect(readRegisteredIndexStats("sensitivity")).toEqual(exportSensitivityIndexStats());
        expect(readRegisteredIndexStats("sensitivity").reads).toBeGreaterThan(beforeExport.reads);

        // Wave-15J OBS-01: exportSession and exportWithConfirmation MUST use the pure uncached
        // write-boundary assessExportSensitivity() scan (never trusting the bookmark cache).
        const beforeSession = exportSensitivityIndexStats();
        await expect(exportSession("json", { events: store.events, range: {} })).rejects.toBeInstanceOf(SensitiveExportError);
        expect(exportSensitivityIndexStats().reads).toBe(beforeSession.reads);

        const confirm = vi.fn(async () => false);
        const beforeConfirm = exportSensitivityIndexStats();
        const res = await exportWithConfirmation("json", { events: store.events, range: {} }, confirm);
        expect(res).toBeNull();
        expect(confirm).toHaveBeenCalledTimes(1);
        expect(exportSensitivityIndexStats().reads).toBe(beforeConfirm.reads);

        // Still preserve wave15b invariant: filterEvents(events, {}) clears sharedExportFilterIndex
        expect(filterEvents(store.events, { cls: "error" })).toHaveLength(1);
        expect(hasExportFilterCache()).toBe(true);
        expect(filterEvents(store.events, {})).toBe(store.events);
        expect(hasExportFilterCache()).toBe(false);
    });
});

describe("Wave-15H 2: CompareController.comparison() removes redundant compareSessionsAt() call", () => {
    it("reuses already-computed side analyses across run/request/turn without calling compareSessionsAt", () => {
        const storeA = new SessionStore({ maxLiveEvents: 64, maxLiveBytes: 1024 * 1024 });
        const storeB = new SessionStore({ maxLiveEvents: 64, maxLiveBytes: 1024 * 1024 });
        storeA.reset("live", "cmp-a");
        storeB.reset("live", "cmp-b");

        const eventsA = [
            makeEvent(1, "session.started", { text_capture: "off" }),
            makeEvent(2, "request.started", { prompt_tokens: 10 }, { request_id: "r1", run_id: "run-1" }),
            makeEvent(3, "request.completed", { completion_tokens: 20 }, { request_id: "r1", run_id: "run-1" }),
            makeEvent(4, "request.started", { prompt_tokens: 12 }, { request_id: "r2", run_id: "run-1" }),
            makeEvent(5, "request.completed", { completion_tokens: 24 }, { request_id: "r2", run_id: "run-1" }),
        ];
        const eventsB = [
            makeEvent(1, "session.started", { text_capture: "off" }),
            makeEvent(2, "request.started", { prompt_tokens: 15 }, { request_id: "r1", run_id: "run-1" }),
            makeEvent(3, "request.completed", { completion_tokens: 30 }, { request_id: "r1", run_id: "run-1" }),
            makeEvent(4, "request.started", { prompt_tokens: 18 }, { request_id: "r2", run_id: "run-1" }),
            makeEvent(5, "request.completed", { completion_tokens: 36 }, { request_id: "r2", run_id: "run-1" }),
        ];
        storeA.append(eventsA);
        storeB.append(eventsB);

        const controller = new CompareController();
        controller.setRecording("a", storeA.events, "runA", 0, null);
        controller.setRecording("b", storeB.events, "runB", 0, null);
        controller.setPrefixCount("a", 3);
        controller.setPrefixCount("b", 5);

        const spy = vi.spyOn(compareModule, "compareSessionsAt");
        try {
            for (const mode of ["run", "request", "turn"] as const) {
                controller.setMode(mode);
                const actual = controller.comparison();
                expect(actual).not.toBeNull();
                expect(spy).not.toHaveBeenCalled();

                const expected = compareModule.compareSessionsAt(storeA.events, storeB.events, mode, 3, 5);
                spy.mockClear();
                expect(actual).toEqual(expected);
            }
        } finally {
            spy.mockRestore();
        }
    });
});

describe("Wave-15H 3: iGPU-safe powerPreference defaults on 3D WebGL renderers", () => {
    it("defaults both createRenderer and createMemoryRenderer to 'low-power' and respects overrides", () => {
        const calls: Array<{ type: string; attrs: WebGLContextAttributes | undefined }> = [];
        const fakeCanvas = {
            getContext(type: string, attrs?: WebGLContextAttributes) {
                calls.push({ type, attrs });
                return null;
            },
        } as unknown as HTMLCanvasElement;

        expect(createRenderer(fakeCanvas)).toBeNull();
        expect(createRenderer(fakeCanvas, { powerPreference: undefined })).toBeNull();
        expect(createRenderer(fakeCanvas, { powerPreference: "default" })).toBeNull();
        expect(createRenderer(fakeCanvas, { powerPreference: "high-performance" })).toBeNull();
        expect(createMemoryRenderer(fakeCanvas)).toBeNull();
        expect(createMemoryRenderer(fakeCanvas, { powerPreference: undefined })).toBeNull();
        expect(createMemoryRenderer(fakeCanvas, { powerPreference: "default" })).toBeNull();
        expect(createMemoryRenderer(fakeCanvas, { powerPreference: "high-performance" })).toBeNull();

        expect(calls).toEqual([
            { type: "webgl2", attrs: { antialias: true, alpha: true, powerPreference: "low-power" } },
            { type: "webgl2", attrs: { antialias: true, alpha: true, powerPreference: "low-power" } },
            { type: "webgl2", attrs: { antialias: true, alpha: true, powerPreference: "default" } },
            { type: "webgl2", attrs: { antialias: true, alpha: true, powerPreference: "high-performance" } },
            { type: "webgl2", attrs: { antialias: true, alpha: true, powerPreference: "low-power" } },
            { type: "webgl2", attrs: { antialias: true, alpha: true, powerPreference: "low-power" } },
            { type: "webgl2", attrs: { antialias: true, alpha: true, powerPreference: "default" } },
            { type: "webgl2", attrs: { antialias: true, alpha: true, powerPreference: "high-performance" } },
        ]);
    });
});
