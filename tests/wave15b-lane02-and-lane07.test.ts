/**
 * Wave-15B verification suite:
 * PART 1 — All 6 Daybreak `wave16/lane02` defects:
 *   Rank 1: `AdaptiveLiveFrameCoalescer.commit()` partial-commit / unapplied-unit preservation on throw
 *   Rank 2: `connectCoalescedLiveSession` / `SessionStore.retainedSequenceHighs()` bounds `highSequence` cardinality
 *   Rank 3: `sharedExportFilterIndex` cleared on full-range exports, non-snapshot inputs, and `SessionStore.reset()`
 *   Rank 4: Mounted panel dirty bit preserved with bounded auto-retry when RAF paint callback throws
 *   Rank 5: `onStatus` wrapper flushes `coalescer.critical()` before state transitions/reconnects/resume-gaps + transport drain
 *   Rank 6: `computeWindow` / `scrollTopForRow` normalize non-finite & negative inputs
 * PART 2 — All 4 `wave16/lane07` Observatory wired seams:
 *   Rank 5:  `createCoalescedLiveSink` in `LiveConnectionManager` (burst reduction, ordering & drop parity, fallback)
 *   Rank 8:  `FilteredRows.forEachWindow` single-pass traversal in `EventTable.paint` (0 per-row `positionOf` calls)
 *   Rank 17: `ReplayCursor.nextMatching` jump/cutoff/end-of-matches semantics
 *   Rank 20: `formatGpuWarningSpan` monotonic warning span (`lastSeenNs - firstSeenNs`) & fallback handling
 */
import { describe, expect, it, vi } from "vitest";
import { filterEvents, hasExportFilterCache } from "../src/export/filter";
import {
    AdaptiveLiveFrameCoalescer,
    DIRTY_EVENT_TABLE,
    DIRTY_OVERVIEW_CARDS,
    LiveConnectionManager,
    LiveIngestClient,
    PartialCommitError,
    connectCoalescedLiveSession,
    createCoalescedLiveSink,
    type LiveIngestStatus,
} from "../src/ingest/live";
import type { ObservatoryEvent } from "../src/protocol/events";
import { classifyEvent, eventSearchText } from "../src/query/classify";
import { deriveGpuMemory } from "../src/query/gpuMemory";
import { sequenceStreamKey } from "../src/query/identity";
import { ReplayCursor } from "../src/replay/controller";
import { SessionStore } from "../src/replay/session";
import { formatGpuWarningSpan } from "../src/renderer/gpuCards";
import { FilteredRows, computeWindow, scrollTopForRow } from "../src/renderer/virtualWindow";

function makeEv(
    i: number,
    eventType = "telemetry.note",
    opts: {
        monoNs?: number;
        sequence?: number;
        producerName?: string;
        instanceId?: string;
        requestId?: string | null;
        attributes?: Record<string, unknown>;
        wallTime?: string;
    } = {},
): ObservatoryEvent {
    return {
        schema: "sonder.observatory.event/1",
        event_id: `w15b-${opts.instanceId ?? "p0"}-${i}`,
        sequence: opts.sequence ?? i,
        event_type: eventType,
        wall_time: opts.wallTime ?? "2026-12-26T17:00:00Z",
        mono_ns: opts.monoNs ?? i * 1_000_000,
        session_id: "sess-w15b",
        producer: {
            name: opts.producerName ?? "sonder-inference",
            version: "1.0.0",
            node_id: "workstation",
            instance_id: opts.instanceId ?? "p0",
        },
        request_id: opts.requestId ?? null,
        run_id: "run-w15b",
        agent_id: "agent-0",
        attributes: opts.attributes ?? {},
    };
}

function makeFakeWsFactory() {
    const sockets: {
        url: string;
        readyState: number;
        onopen: ((ev: unknown) => void) | null;
        onmessage: ((ev: { data: unknown }) => void) | null;
        onerror: ((ev: unknown) => void) | null;
        onclose: ((ev: { code?: number; reason?: string }) => void) | null;
        close: () => void;
        send: () => void;
    }[] = [];
    const factory = (url: string) => {
        const ws = {
            url,
            readyState: 1,
            onopen: null as ((ev: unknown) => void) | null,
            onmessage: null as ((ev: { data: unknown }) => void) | null,
            onerror: null as ((ev: unknown) => void) | null,
            onclose: null as ((ev: { code?: number; reason?: string }) => void) | null,
            close: () => {
                ws.readyState = 3;
            },
            send: () => undefined,
        };
        sockets.push(ws);
        queueMicrotask(() => ws.onopen?.({}));
        return ws;
    };
    return { sockets, factory };
}

describe("Wave-15B Part 1: Daybreak wave16/lane02 fixes", () => {
    it("Rank 1: commit() preserves unapplied arrival units on append exception without duplicating committed prefix", () => {
        const frames: ((now: number) => void)[] = [];
        const appliedIds: string[] = [];
        const commitErrors: Array<{ applied: number; remaining: number; attempt: number }> = [];
        let failOnce = true;

        const coalescer = new AdaptiveLiveFrameCoalescer({
            sequenceKey: sequenceStreamKey,
            requestFrame: (cb) => {
                frames.push(cb);
                return frames.length;
            },
            cancelFrame: () => undefined,
            onCritical: () => undefined,
            onCommitError: (_err, applied, remaining, attempt) => {
                commitErrors.push({ applied, remaining, attempt });
            },
            append: (batch) => {
                let applied = 0;
                for (const ev of batch) {
                    if (failOnce && ev.sequence === 2) {
                        failOnce = false;
                        throw new PartialCommitError(applied, new Error("disk full"));
                    }
                    appliedIds.push(ev.event_id);
                    applied += 1;
                }
                return { dropped: 0, applied };
            },
        });

        for (let i = 0; i < 4; i += 1) {
            coalescer.enqueue(makeEv(i));
        }
        expect(() => coalescer.flushBeforeRead()).toThrow(/disk full/);
        // Events 0, 1 were committed; events 2, 3 remain queued (no drop to 0, no duplicate retry).
        expect(appliedIds).toEqual(["w15b-p0-0", "w15b-p0-1"]);
        expect(coalescer.pendingCount).toBe(2);
        expect(commitErrors).toEqual([{ applied: 2, remaining: 2, attempt: 1 }]);
        // Recovery frame was scheduled automatically.
        expect(frames.length).toBeGreaterThanOrEqual(1);

        // Second flush retries ONLY events 2, 3.
        coalescer.flushBeforeRead();
        expect(coalescer.pendingCount).toBe(0);
        expect(appliedIds).toEqual(["w15b-p0-0", "w15b-p0-1", "w15b-p0-2", "w15b-p0-3"]);

        // Plain error without applied count preserves the full batch for retry.
        let plainThrow = true;
        const plainApplied: string[] = [];
        const plain = new AdaptiveLiveFrameCoalescer({
            sequenceKey: sequenceStreamKey,
            requestFrame: () => 1,
            cancelFrame: () => undefined,
            onCritical: () => undefined,
            append: (batch) => {
                if (plainThrow) {
                    plainThrow = false;
                    throw new Error("transient failure");
                }
                for (const ev of batch) {
                    plainApplied.push(ev.event_id);
                }
                return { dropped: 0 };
            },
        });
        plain.enqueue(makeEv(10));
        expect(() => plain.flushBeforeRead()).toThrow(/transient failure/);
        expect(plain.pendingCount).toBe(1);
        plain.flushBeforeRead();
        expect(plain.pendingCount).toBe(0);
        expect(plainApplied).toEqual(["w15b-p0-10"]);

        coalescer.close();
        plain.close();
    });

    it("Rank 1: bounds automatic RAF commit retries so a permanently failing append does not spin indefinitely", () => {
        const frames: ((now: number) => void)[] = [];
        const coalescer = new AdaptiveLiveFrameCoalescer({
            sequenceKey: sequenceStreamKey,
            maxCommitRetries: 2,
            requestFrame: (cb) => {
                frames.push(cb);
                return frames.length;
            },
            cancelFrame: () => undefined,
            onCritical: () => undefined,
            append: () => {
                throw new Error("always broken");
            },
        });
        coalescer.enqueue(makeEv(0));
        // Initial frame + 1 retry -> paused after 2 failures.
        expect(() => frames.shift()!(16)).toThrow(/always broken/);
        expect(frames.length).toBe(1);
        expect(() => frames.shift()!(32)).toThrow(/always broken/);
        expect(frames.length).toBe(0);
        expect(coalescer.pendingCount).toBe(1);
        expect(() => coalescer.close()).toThrow(/always broken/);
    });

    it("Rank 2: connectCoalescedLiveSession bounds highSequence cardinality to retained streams under maxLiveEvents=1", async () => {
        const { sockets, factory } = makeFakeWsFactory();
        const store = new SessionStore({ maxLiveEvents: 1, maxLiveBytes: 1024 * 1024 });
        const handle = connectCoalescedLiveSession(store, {
            url: "ws://127.0.0.1:1/ws",
            discover: false,
            transport: "websocket",
            webSocketFactory: factory,
            requestFrame: () => 1,
            cancelFrame: () => undefined,
        });
        await Promise.resolve();
        await Promise.resolve();
        const ws = sockets[0]!;

        for (let i = 0; i < 100; i += 1) {
            ws.onmessage?.({ data: JSON.stringify(makeEv(i, "telemetry.note", { instanceId: `ephem-${i}`, sequence: 0 })) });
            await handle.client.flush();
            handle.flushBeforeRead();
        }

        expect(store.eventCount).toBe(1);
        expect(store.droppedByRetention).toBe(99);
        const highs = (handle.coalescer as unknown as { highSequence: Map<string, number> }).highSequence;
        expect(highs.size).toBe(1);
        expect(store.retainedSequenceHighs().size).toBe(1);
        handle.close();
    });

    it("Rank 3: filterEvents clears sharedExportFilterIndex on full-range, non-snapshot, and SessionStore.reset()", () => {
        const store = new SessionStore({ maxLiveEvents: 100, maxLiveBytes: 1024 * 1024 });
        store.reset("live", "rank3");
        store.append([makeEv(0, "request.failed"), makeEv(1, "telemetry.note")]);
        const snap = store.events;

        // Populate singleton with a snapshot range export.
        const filtered = filterEvents(snap, { cls: "error" });
        expect(filtered.map((e) => e.event_id)).toEqual(["w15b-p0-0"]);
        expect(hasExportFilterCache()).toBe(true);

        // Full-range export clears singleton and returns input unchanged.
        expect(filterEvents(snap, {})).toBe(snap);
        expect(hasExportFilterCache()).toBe(false);

        // Re-populate then run non-snapshot array export -> must clear singleton directly.
        expect(filterEvents(snap, { cls: "error" })).toHaveLength(1);
        expect(hasExportFilterCache()).toBe(true);
        const plain = [makeEv(10, "request.failed"), makeEv(11, "telemetry.note")];
        expect(filterEvents(plain, { cls: "error" }).map((e) => e.event_id)).toEqual(["w15b-p0-10"]);
        expect(hasExportFilterCache()).toBe(false);

        // Re-populate then reset store; onSessionReset listener must release singleton WITHOUT manual clear.
        expect(filterEvents(store.events, { cls: "error" })).toHaveLength(1);
        expect(hasExportFilterCache()).toBe(true);
        store.reset("none", "");
        expect(hasExportFilterCache()).toBe(false);
        expect(filterEvents(store.events, { cls: "error" })).toEqual([]);
    });

    it("Rank 4: preserves failing panel dirty bit on RAF paint throw and caps automatic retries", () => {
        const frames: ((now: number) => void)[] = [];
        const paintErrors: Array<{ bit: number; attempt: number }> = [];
        let throwsLeft = 3;
        const painted: number[] = [];

        const coalescer = new AdaptiveLiveFrameCoalescer({
            sequenceKey: sequenceStreamKey,
            maxPaintRetries: 2,
            requestFrame: (cb) => {
                frames.push(cb);
                return frames.length;
            },
            cancelFrame: () => undefined,
            onCritical: () => undefined,
            onPaintError: (bit, _err, attempt) => {
                paintErrors.push({ bit, attempt });
            },
            append: () => ({ dropped: 0 }),
        });

        coalescer.mount(DIRTY_OVERVIEW_CARDS, () => {
            if (throwsLeft > 0) {
                throwsLeft -= 1;
                throw new Error("paint boom");
            }
            painted.push(DIRTY_OVERVIEW_CARDS);
        });
        coalescer.mount(DIRTY_EVENT_TABLE, () => painted.push(DIRTY_EVENT_TABLE));

        // Attempt 1: Overview throws -> BOTH dirty bits preserved, retry scheduled.
        expect(() => frames.shift()!(16)).toThrow(/paint boom/);
        expect(coalescer.currentPaintMask & DIRTY_OVERVIEW_CARDS).toBe(DIRTY_OVERVIEW_CARDS);
        expect(coalescer.currentPaintMask & DIRTY_EVENT_TABLE).toBe(DIRTY_EVENT_TABLE);
        expect(paintErrors).toEqual([{ bit: DIRTY_OVERVIEW_CARDS, attempt: 1 }]);
        expect(frames.length).toBe(1);

        // Attempt 2: Overview hits maxPaintRetries=2 -> dirty bit STILL preserved, Overview paused, EventTable runs next frame.
        expect(() => frames.shift()!(32)).toThrow(/paint boom/);
        expect(coalescer.currentPaintMask & DIRTY_OVERVIEW_CARDS).toBe(DIRTY_OVERVIEW_CARDS);
        expect(coalescer.currentPaintMask & DIRTY_EVENT_TABLE).toBe(DIRTY_EVENT_TABLE);
        expect(paintErrors).toHaveLength(2);
        expect(frames.length).toBe(1);

        // Next frame paints healthy EventTable without spinning Overview.
        frames.shift()!(48);
        expect(painted).toEqual([DIRTY_EVENT_TABLE]);
        expect(frames.length).toBe(0);
        // Dirty bit for Overview is still preserved until next invalidation.
        expect(coalescer.currentPaintMask & DIRTY_OVERVIEW_CARDS).toBe(DIRTY_OVERVIEW_CARDS);

        // Later invalidation clears pause; attempt 3 throws once, then attempt 4 succeeds.
        coalescer.invalidate(DIRTY_OVERVIEW_CARDS);
        expect(() => frames.shift()!(64)).toThrow(/paint boom/);
        frames.shift()!(80);
        expect(painted).toContain(DIRTY_OVERVIEW_CARDS);
        coalescer.close();
    });

    it("Rank 5: wraps onStatus to flush coalescer.critical() before reconnecting and resume-gap transitions", async () => {
        const { sockets, factory } = makeFakeWsFactory();
        const store = new SessionStore({ maxLiveEvents: 100, maxLiveBytes: 1024 * 1024 });
        const observed: Array<{ state: string; storeCount: number; pending: number; resumeGaps: number }> = [];
        let handleRef: ReturnType<typeof connectCoalescedLiveSession> | null = null;

        const handle = connectCoalescedLiveSession(store, {
            url: "ws://127.0.0.1:1/ws",
            discover: false,
            transport: "websocket",
            webSocketFactory: factory,
            reconnect: true,
            flushIntervalMs: 5000,
            requestFrame: () => 1,
            cancelFrame: () => undefined,
            onStatus: (status: LiveIngestStatus) => {
                observed.push({
                    state: status.state,
                    storeCount: store.eventCount,
                    pending: handleRef?.coalescer.pendingCount ?? -1,
                    resumeGaps: status.resumeGaps ?? 0,
                });
            },
        });
        handleRef = handle;
        await Promise.resolve();
        await Promise.resolve();
        const ws = sockets[0]!;

        // Send valid event (still buffered in client's 5s flushInterval!), then drop socket with reconnect=true.
        ws.onmessage?.({ data: JSON.stringify(makeEv(0, "telemetry.note", { sequence: 0 })) });
        expect(store.eventCount).toBe(0);
        ws.onclose?.({ code: 1006, reason: "dropped" });

        const reconn = observed.find((s) => s.state === "reconnecting");
        expect(reconn).toBeDefined();
        expect(reconn!.storeCount).toBe(1);
        expect(reconn!.pending).toBe(0);
        handle.close();
    });

    it("Rank 6: computeWindow and scrollTopForRow normalize NaN, Infinity, -Infinity, and negative inputs", () => {
        const badInputs = [
            { scrollTop: Number.NaN, viewportHeight: 100, rowHeight: 20, rowCount: 100 },
            { scrollTop: Number.POSITIVE_INFINITY, viewportHeight: 100, rowHeight: 20, rowCount: 100 },
            { scrollTop: Number.NEGATIVE_INFINITY, viewportHeight: Number.NaN, rowHeight: Number.NaN, rowCount: 100 },
            { scrollTop: -50, viewportHeight: -10, rowHeight: 0, rowCount: Number.POSITIVE_INFINITY },
            { scrollTop: Number.NaN, viewportHeight: 200, rowHeight: 20, rowCount: 1_000_000, maxScrollHeight: 8_000_000 },
            { scrollTop: Number.NaN, viewportHeight: 200, rowHeight: 20, rowCount: 1_000_000, overscan: Number.NaN },
        ];
        for (const input of badInputs) {
            const w = computeWindow(input);
            expect(Number.isInteger(w.start) && Number.isFinite(w.start) && w.start >= 0).toBe(true);
            expect(Number.isInteger(w.end) && Number.isFinite(w.end) && w.end >= w.start).toBe(true);
            expect(Number.isFinite(w.padTop) && w.padTop >= 0).toBe(true);
            expect(Number.isFinite(w.padBottom) && w.padBottom >= 0).toBe(true);
            expect(Number.isFinite(w.totalHeight) && w.totalHeight >= 0).toBe(true);
        }
        expect(Number.isFinite(scrollTopForRow(Number.NaN, { viewportHeight: 100, rowHeight: 20, rowCount: 100 }))).toBe(true);
        expect(Number.isFinite(scrollTopForRow(Number.POSITIVE_INFINITY, { viewportHeight: 100, rowHeight: 20, rowCount: 1_000_000 }))).toBe(true);
        expect(scrollTopForRow(-10, { viewportHeight: 100, rowHeight: Number.NaN, rowCount: Number.NaN })).toBe(0);
    });
});

describe("Wave-15B Part 2: wave16/lane07 wired seams", () => {
    it("Rank 5: LiveConnectionManager coalesced mode matches direct append parity and cuts burst publications >=27x", async () => {
        const directStore = new SessionStore({ maxLiveEvents: 200, maxLiveBytes: 4 * 1024 * 1024 });
        const coalescedStore = new SessionStore({ maxLiveEvents: 200, maxLiveBytes: 4 * 1024 * 1024 });
        let directPubs = 0;
        let coalescedPubs = 0;
        const frames: ((now: number) => void)[] = [];

        const directWs = makeFakeWsFactory();
        const coalescedWs = makeFakeWsFactory();
        const directMgr = new LiveConnectionManager(directStore, {
            coalesceFrames: false,
            webSocketFactory: directWs.factory,
            idleTimeoutMs: 0,
            onAppend: () => {
                directPubs += 1;
            },
        });
        const coalescedMgr = new LiveConnectionManager(coalescedStore, {
            coalesceFrames: true,
            webSocketFactory: coalescedWs.factory,
            idleTimeoutMs: 0,
            requestFrame: (cb) => {
                frames.push(cb);
                return frames.length;
            },
            cancelFrame: () => undefined,
            onAppend: () => {
                coalescedPubs += 1;
            },
        });

        await directMgr.add({ url: "ws://127.0.0.1:1/ws", transport: "websocket" });
        await coalescedMgr.add({ url: "ws://127.0.0.1:1/ws", transport: "websocket" });
        await Promise.resolve();
        await Promise.resolve();

        // Deliver 50 separate arrivals in a single burst (direct appends 50 times; coalesced commits once).
        const burst = Array.from({ length: 50 }, (_, i) =>
            makeEv(i, "telemetry.note", { sequence: i, instanceId: "burst-0" }),
        );
        const directClient = (directMgr as unknown as { entries: Map<string, { client: { options: { sink: { append: (e: ObservatoryEvent[]) => void } } } }> }).entries.values().next().value!.client;
        const coalescedClient = (coalescedMgr as unknown as { entries: Map<string, { client: { options: { sink: { append: (e: ObservatoryEvent[]) => void } } } }> }).entries.values().next().value!.client;
        for (const ev of burst) {
            directClient.options.sink.append([ev]);
            coalescedClient.options.sink.append([ev]);
        }
        // Flush one animation frame for coalesced mode.
        expect(frames.length).toBe(1);
        frames.shift()!(16);

        expect(coalescedPubs).toBe(1);
        expect(directPubs).toBe(50);
        expect(directPubs / coalescedPubs).toBeGreaterThanOrEqual(27);
        expect(coalescedStore.eventCount).toBe(directStore.eventCount);
        expect(coalescedStore.droppedByRetention).toBe(directStore.droppedByRetention);
        expect(coalescedStore.events.map((e) => e.event_id)).toEqual(directStore.events.map((e) => e.event_id));

        await directMgr.disconnectAll();
        await coalescedMgr.disconnectAll();
    });

    it("Rank 8: FilteredRows.forEachWindow matches positionOf for dense, sparse, empty, and clipped ranges", () => {
        const events = Array.from({ length: 200 }, (_, i) =>
            makeEv(i, i % 5 === 0 ? "request.failed" : "telemetry.note", { sequence: i }),
        );
        const rows = new FilteredRows();
        const count = rows.update(events, { cls: "error", text: "" });
        expect(count).toBe(40);

        const spy = vi.spyOn(rows, "positionOf");
        const visited: Array<[number, number]> = [];
        rows.forEachWindow(10, 25, (pos, r) => visited.push([pos, r]));
        expect(spy).toHaveBeenCalledTimes(0);
        spy.mockRestore();

        const expected = Array.from({ length: 15 }, (_, k) => {
            const r = 10 + k;
            return [rows.positionOf(r), r] as [number, number];
        });
        expect(visited).toEqual(expected);

        // Empty and clipped windows.
        const empty: number[] = [];
        rows.forEachWindow(20, 20, (p) => empty.push(p));
        expect(empty).toEqual([]);
        const clipped: number[] = [];
        rows.forEachWindow(35, 999, (p) => clipped.push(p));
        expect(clipped).toHaveLength(5);
    });

    it("Rank 17: ReplayCursor.nextMatching enforces exact cursor cutoff, finds future match, and returns undefined at exhaustion", () => {
        const events = [
            makeEv(0, "session.started", { monoNs: 0 }),
            makeEv(1, "request.failed", { monoNs: 1_000_000, attributes: { note: "alpha" } }),
            makeEv(2, "telemetry.note", { monoNs: 2_000_000 }),
            makeEv(3, "request.failed", { monoNs: 3_000_000, attributes: { note: "beta" } }),
        ];
        const cursor = new ReplayCursor(events);
        const pred = (e: ObservatoryEvent) => classifyEvent(e) === "error" && eventSearchText(e).includes("request.failed");

        // At exact cursor = 1_000_000 (on first error), nextMatching skips it and jumps to event 3.
        cursor.seek(1_000_000);
        expect(cursor.nextMatching(pred)?.event_id).toBe("w15b-p0-3");

        // At event 3, no later match remains.
        cursor.seek(3_000_000);
        expect(cursor.nextMatching(pred)).toBeUndefined();
    });

    it("Rank 20: formatGpuWarningSpan reports monotonic duration across wall-clock skew and handles single/non-comparable rows", () => {
        // Equal endpoints, single occurrence -> null (table renders "—").
        expect(formatGpuWarningSpan({ count: 1, firstSeenNs: 1_000_000, lastSeenNs: 1_000_000 })).toBeNull();
        // Repeated burst at equal mono_ns -> "0.0 ms".
        expect(formatGpuWarningSpan({ count: 3, firstSeenNs: 1_000_000, lastSeenNs: 1_000_000 })).toBe("0.0 ms");
        // Increasing endpoints (2.5 s) even if wall clock jumped backwards -> "2.50 s".
        const metrics = deriveGpuMemory([
            makeEv(0, "backend.warning", {
                monoNs: 10_000_000,
                wallTime: "2026-12-26T17:05:00Z",
                attributes: { backend: "cuda", code: "vram_spill", count: 1, message: "spill" },
            }),
            makeEv(1, "backend.warning", {
                monoNs: 2_510_000_000,
                wallTime: "2026-12-26T17:00:00Z", // wall clock skew backward
                attributes: { backend: "cuda", code: "vram_spill", count: 4, message: "spill" },
            }),
        ]);
        const warning = metrics.backends[0]!.warnings[0]!;
        expect(warning.count).toBe(4);
        expect(formatGpuWarningSpan(warning)).toBe("2.50 s");
        // Non-comparable / reversed / non-finite endpoints on repeated warning -> "unknown".
        expect(formatGpuWarningSpan({ count: 2, firstSeenNs: 5_000, lastSeenNs: 1_000 })).toBe("unknown");
        expect(formatGpuWarningSpan({ count: 2, firstSeenNs: Number.NaN, lastSeenNs: 1_000 })).toBe("unknown");
    });

    it("R2: createCoalescedLiveSink wraps onAppend throws into PartialCommitError without duplicate re-queue or clobbering primary store error", () => {
        const store = new SessionStore({ maxLiveEvents: 100, maxLiveBytes: 1024 * 1024 });
        store.reset("live", "r2-onappend");
        let onAppendMode: "throw" | "ok" = "throw";
        const sink = createCoalescedLiveSink(store, {
            requestFrame: () => 1,
            cancelFrame: () => undefined,
            onAppend: () => {
                if (onAppendMode === "throw") {
                    throw new Error("ui render boom");
                }
            },
        });
        sink.enqueueEvents([makeEv(0), makeEv(1)]);
        try {
            sink.flushBeforeRead();
            throw new Error("expected throw");
        } catch (err) {
            expect(err).toBeInstanceOf(PartialCommitError);
            expect((err as PartialCommitError).applied).toBe(2);
            expect(String((err as PartialCommitError).cause)).toMatch(/ui render boom/);
        }
        // All 2 events committed and NONE re-queued (0 duplicates / 0 pending).
        expect(store.eventCount).toBe(2);
        expect(store.duplicates).toBe(0);
        expect(sink.coalescer.pendingCount).toBe(0);

        // Partial store error + secondary onAppend throw preserves the PRIMARY store error.
        onAppendMode = "throw";
        const origAppend = store.append.bind(store);
        let calls = 0;
        store.append = (batch) => {
            calls += 1;
            if (calls === 2) {
                throw new Error("primary store boom");
            }
            return origAppend(batch);
        };
        sink.enqueueEvents([makeEv(2), makeEv(3)]);
        try {
            sink.flushBeforeRead();
            throw new Error("expected throw");
        } catch (err) {
            expect(err).toBeInstanceOf(PartialCommitError);
            expect((err as PartialCommitError).applied).toBe(1);
            expect(String((err as PartialCommitError).cause)).toMatch(/primary store boom/);
        }
        store.append = origAppend;
        onAppendMode = "ok";
        expect(sink.coalescer.pendingCount).toBe(1);
        sink.flushBeforeRead();
        expect(store.eventCount).toBe(4);
        sink.close();
    });

    it("R2: connectCoalescedLiveSession.close() stops client even when coalescer.close()->commit() throws", async () => {
        const { sockets, factory } = makeFakeWsFactory();
        const store = new SessionStore({ maxLiveEvents: 100, maxLiveBytes: 1024 * 1024 });
        const commitErrors: number[] = [];
        const handle = connectCoalescedLiveSession(store, {
            url: "ws://127.0.0.1:1/ws",
            discover: false,
            transport: "websocket",
            webSocketFactory: factory,
            requestFrame: () => 1,
            cancelFrame: () => undefined,
            onAppend: () => {
                throw new Error("close commit boom");
            },
            onCommitError: (_err, applied) => {
                commitErrors.push(applied);
            },
        });
        await Promise.resolve();
        await Promise.resolve();
        const stopSpy = vi.spyOn(handle.client, "stop");
        sockets[0]!.onmessage?.({ data: JSON.stringify(makeEv(0)) });
        await handle.client.flush();
        expect(() => handle.close()).toThrow(/close commit boom/);
        expect(stopSpy).toHaveBeenCalledTimes(1);
        expect(commitErrors).toEqual([1]);
    });

    it("R2: onDisconnected(reconnect=false) preserves addRejected lastError and notice.kind='dropped' drains sync", async () => {
        const { sockets, factory } = makeFakeWsFactory();
        const received: string[] = [];
        const client = new LiveIngestClient({
            url: "ws://127.0.0.1:1/ws",
            discover: false,
            transport: "websocket",
            reconnect: false,
            flushIntervalMs: 5000,
            webSocketFactory: factory,
            sink: {
                append: (batch) => {
                    for (const ev of batch) {
                        received.push(ev.event_id);
                    }
                },
                addRejected: () => {
                    throw new Error("rejected boom");
                },
            },
        });
        client.start();
        await Promise.resolve();
        await Promise.resolve();
        const ws = sockets[0]!;
        ws.onmessage?.({ data: "{not-json" });
        ws.onmessage?.({ data: JSON.stringify(makeEv(0)) });
        ws.onclose?.({ code: 1000, reason: "normal" });
        expect(received).toEqual(["w15b-p0-0"]);
        expect(client.status.lastError).toMatch(/sink error: rejected boom/);
        await client.stop();
    });

    it("R2: frameCoalescer pauses auto-arm after repeated { applied: 0 } and manager.remove notifies even if closeCoalescedSink throws", async () => {
        const frames: ((now: number) => void)[] = [];
        const coalescer = new AdaptiveLiveFrameCoalescer({
            sequenceKey: sequenceStreamKey,
            maxCommitRetries: 2,
            requestFrame: (cb) => {
                frames.push(cb);
                return frames.length;
            },
            cancelFrame: () => undefined,
            onCritical: () => undefined,
            append: () => ({ applied: 0, dropped: 0 }),
        });
        coalescer.enqueue(makeEv(0));
        frames.shift()!(16);
        expect(frames.length).toBe(1);
        frames.shift()!(32);
        expect(frames.length).toBe(0);
        expect(coalescer.pendingCount).toBe(1);
        coalescer.close();

        // Overflow guard on huge finite vh + rowH = Infinity.
        const huge = computeWindow({ scrollTop: 0, viewportHeight: 1e308, rowHeight: 1e308, rowCount: 100 });
        expect(Number.isFinite(huge.totalHeight) && huge.totalHeight >= 0).toBe(true);
        expect(Number.isFinite(scrollTopForRow(10, { viewportHeight: 1e308, rowHeight: 1e308, rowCount: 100 }))).toBe(true);

        // manager.remove still calls notify() even if closeCoalescedSink throws.
        const store = new SessionStore({ maxLiveEvents: 100, maxLiveBytes: 1024 * 1024 });
        const ws = makeFakeWsFactory();
        let notifiedAfterRemove = false;
        const mgr = new LiveConnectionManager(store, {
            coalesceFrames: true,
            webSocketFactory: ws.factory,
            idleTimeoutMs: 0,
            requestFrame: () => 1,
            cancelFrame: () => undefined,
        });
        const conn = await mgr.add({ url: "ws://127.0.0.1:1/ws", transport: "websocket" });
        const origClose = mgr.frameCoalescer!.close.bind(mgr.frameCoalescer!);
        mgr.frameCoalescer!.close = () => {
            origClose();
            throw new Error("sink close boom");
        };
        mgr.subscribe((list) => {
            if (list.length === 0) {
                notifiedAfterRemove = true;
            }
        });
        await expect(mgr.remove(conn.id)).rejects.toThrow(/sink close boom/);
        expect(notifiedAfterRemove).toBe(true);
    });
});
