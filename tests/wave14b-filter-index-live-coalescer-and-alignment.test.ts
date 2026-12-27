/**
 * Wave-14B tests:
 * 1. `EventFilterIndex` (Wave-15 `lane05`): `Object.is` event-sequence parity
 *    across all 9 `EventClass` categories, time cutoffs, unsorted/non-finite
 *    timestamps, `< 3`-char, multi-token, Unicode, and 6-field queries, plus
 *    store-bookmark pure extensions, merges, retention drops, plain arrays,
 *    and exception recovery.
 * 2. `AdaptiveLiveFrameCoalescer` (Wave-15B `lane11`): retention-preserving
 *    exact singleton apply parity, burst coalescing reduction, immediate
 *    critical/discontinuity/hidden/barrier flushes, generation isolation, and
 *    fault-resilient panel painting.
 * 3. `lane08` Ranks 18 & 20: decimal-string uint64 byte saturation and
 *    `executed_kv_token_reads_saved` / `planned_kv_token_reads_saved` aliases.
 */
import { describe, expect, it, vi } from "vitest";
import * as classifyMod from "../src/query/classify";
import { filterEvents } from "../src/export/filter";
import {
    AdaptiveLiveFrameCoalescer,
    DIRTY_ALL,
    DIRTY_EVENT_TABLE,
    DIRTY_OVERVIEW_CARDS,
    DIRTY_XRAY_3D,
    classifyLiveEvent,
    connectCoalescedLiveSession,
} from "../src/ingest/live";
import type { ObservatoryEvent } from "../src/protocol/events";
import { EVENT_CLASSES, classifyEvent, eventSearchText, type EventClass } from "../src/query/classify";
import { EventFilterIndex, popcnt32 } from "../src/query/eventFilterIndex";
import { sequenceStreamKey } from "../src/query/identity";
import { SharedPrefixStreamState, readSharedPrefixReport } from "../src/query/sharedPrefix";
import { SessionStore } from "../src/replay/session";
import { FilteredRows } from "../src/renderer/virtualWindow";

function makeRng(seed: number) {
    let state = seed;
    const next = () => {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return state >>> 0;
    };
    return {
        next,
        pick<T>(xs: readonly T[]): T {
            return xs[next() % xs.length]!;
        },
    };
}

function makeEvent(
    i: number,
    eventType: string,
    opts: {
        monoNs?: number;
        requestId?: string | null;
        runId?: string | null;
        agentId?: string | null;
        producerName?: string;
        instanceId?: string;
        sequence?: number;
        attributes?: Record<string, unknown>;
    } = {},
): ObservatoryEvent {
    return {
        schema: "sonder.observatory.event/1",
        event_id: `w14b-${i}`,
        sequence: opts.sequence ?? i,
        event_type: eventType,
        wall_time: "2026-12-26T15:00:00Z",
        mono_ns: opts.monoNs ?? i * 1_000,
        session_id: "sess-w14b",
        producer: {
            name: opts.producerName ?? (i % 2 === 0 ? "sonder-inference" : "sonder-runtime"),
            version: "1.0.0",
            node_id: "workstation",
            instance_id: opts.instanceId ?? (i % 2 === 0 ? "si-0" : "rt-0"),
        },
        request_id: opts.requestId ?? (i % 4 === 0 ? `req-${i}` : null),
        run_id: opts.runId ?? `run-${i % 13}`,
        agent_id: opts.agentId ?? (i % 53 === 0 ? `agent-µs-${i % 7}` : `agent-${i % 7}`),
        attributes: opts.attributes ?? {},
    };
}

function coldFilter(
    events: readonly ObservatoryEvent[],
    range: { cls?: EventClass | "all"; text?: string; fromNs?: number | null; toNs?: number | null },
    exportMode: boolean,
): ObservatoryEvent[] {
    const cls = range.cls ?? "all";
    const text = exportMode ? (range.text ?? "").trim().toLowerCase() : (range.text ?? "");
    const from = typeof range.fromNs === "number" && Number.isFinite(range.fromNs) ? range.fromNs : Number.NEGATIVE_INFINITY;
    const to = typeof range.toNs === "number" && Number.isFinite(range.toNs) ? range.toNs : Number.POSITIVE_INFINITY;
    const finite = exportMode && (text !== "" || cls !== "all" || from !== Number.NEGATIVE_INFINITY || to !== Number.POSITIVE_INFINITY);
    const out: ObservatoryEvent[] = [];
    for (const e of events) {
        if (finite && (!Number.isFinite(e.mono_ns) || e.mono_ns < from || e.mono_ns > to)) {
            continue;
        }
        if (cls !== "all" && classifyEvent(e) !== cls) {
            continue;
        }
        if (text !== "" && !eventSearchText(e).includes(text)) {
            continue;
        }
        out.push(e);
    }
    return out;
}

describe("Wave-14B EventFilterIndex (lane05)", () => {
    it("matches cold linear scan with Object.is identity across all 9 classes, cutoffs, Unicode, <3-char, and 6-field queries", () => {
        const types = [
            "session.created",
            "request.started",
            "inference.token.generated",
            "agent.spawned",
            "tool.called",
            "kv.usage",
            "request.failed",
            "telemetry.note",
            "cplm.sidecar.loaded",
            "xray.model.tensors",
        ];
        const rng = makeRng(0x5a17b19d);
        const store = new SessionStore({ maxLiveEvents: 10_000, maxLiveBytes: 64 * 1024 * 1024 });
        store.reset("live", "wave14b-filter");

        const batch: ObservatoryEvent[] = [];
        for (let i = 0; i < 4_600; i += 1) {
            const mono =
                i === 100
                    ? Number.NaN
                    : i === 200
                      ? Number.POSITIVE_INFINITY
                      : i % 97 === 0
                        ? (i - 5) * 1_000
                        : i * 1_000;
            batch.push(
                makeEvent(i, rng.pick(types), {
                    monoNs: mono,
                    agentId:
                        i % 41 === 0
                            ? "agent-µs-日本語-İ-ı-ß-🚀"
                            : `agent-${i % 7}`,
                    runId: i % 29 === 0 ? "RUN-MixCase-42" : `run-${i % 13}`,
                }),
            );
        }
        store.append(batch);
        const snap = store.events;

        const probes = [
            "",
            "   ",
            "x",
            "µ",
            "µs",
            "日本",
            "日本語",
            "İ",
            "i\u0307",
            "ı",
            "ß",
            "🚀",
            "run-mixcase-42",
            "sonder-infer",
            "req-400",
            "failed sonder",
            "cplm",
            "zzz-no-match",
        ];

        for (const directory of [true, false]) {
            const idx = new EventFilterIndex({ directory });
            try {
                for (const cls of ["all", ...EVENT_CLASSES] as const) {
                    for (const text of probes) {
                        const range = {
                            cls,
                            text,
                            fromNs: 500_000,
                            toNs: 3_500_000,
                        };
                        const expectedExport = coldFilter(snap, range, true);
                        const gotExport = idx.filterEventsForExport(snap, range);
                        expect(gotExport.length).toBe(expectedExport.length);
                        for (let k = 0; k < expectedExport.length; k += 1) {
                            expect(Object.is(gotExport[k], expectedExport[k])).toBe(true);
                        }

                        // Export wrapper parity against SessionStore snapshot.
                        if (directory) {
                            const viaFilterEvents = filterEvents(snap, range);
                            expect(viaFilterEvents.length).toBe(expectedExport.length);
                            for (let k = 0; k < expectedExport.length; k += 1) {
                                expect(Object.is(viaFilterEvents[k], expectedExport[k])).toBe(true);
                            }
                        }

                        // Renderer semantics (no finite range, literal text).
                        const renFilter = { cls, text: text.trim().toLowerCase() };
                        const expectedRen = coldFilter(snap, renFilter, false);
                        const count = idx.update(snap, renFilter);
                        expect(count).toBe(expectedRen.length);
                        const visited: ObservatoryEvent[] = [];
                        idx.forEachWindow(0, count, (pos) => {
                            visited.push(snap[pos]!);
                        });
                        expect(visited.length).toBe(expectedRen.length);
                        for (let k = 0; k < Math.min(visited.length, 32); k += 1) {
                            expect(Object.is(visited[k], expectedRen[k])).toBe(true);
                        }
                    }
                }
            } finally {
                idx.dispose();
            }
        }
        expect(popcnt32(0xffffffff)).toBe(32);
        expect(popcnt32(0x55555555)).toBe(16);
    });

    it("tracks pure extensions, FilteredRows integration, rewinds, merges, drops, plain arrays, and error recovery", () => {
        const store = new SessionStore({ maxLiveEvents: 30, maxLiveBytes: 1024 * 1024 });
        store.reset("live", "wave14b-life");
        const rows = new FilteredRows();
        const idx = new EventFilterIndex();

        store.append([
            makeEvent(1, "inference.token.generated", { sequence: 1 }),
            makeEvent(2, "tool.called", { sequence: 2 }),
        ]);
        expect(rows.update(store.events, { cls: "inference", text: "" })).toBe(1);
        expect(idx.update(store.events, { cls: "inference", text: "" })).toBe(1);
        expect(rows.recomputes).toBe(1);

        // Pure extension increments extensions without full rebuild.
        store.append([makeEvent(3, "inference.token.generated", { sequence: 3 })]);
        expect(rows.update(store.events, { cls: "inference", text: "" })).toBe(2);
        expect(rows.extensions).toBe(1);
        expect(idx.update(store.events, { cls: "inference", text: "" })).toBe(2);
        expect(idx.stats.lastDelta).toBe(1);
        expect(idx.stats.transfers).toBeGreaterThanOrEqual(1);

        // Retention drop triggers cold rebuild and stays exact.
        const burst = Array.from({ length: 35 }, (_, k) => makeEvent(10 + k, "inference.token.generated", { sequence: 10 + k }));
        store.append(burst);
        expect(store.droppedByRetention).toBeGreaterThan(0);
        expect(idx.update(store.events, { cls: "inference", text: "" })).toBe(
            coldFilter(store.events, { cls: "inference", text: "" }, false).length,
        );

        // Plain array rebuilds cleanly even with identical length.
        const raw = store.events.slice();
        expect(idx.filterEventsForExport(raw, { cls: "inference" }).length).toBe(
            coldFilter(raw, { cls: "inference" }, true).length,
        );

        // Injected read exception discards partial state and heals on next read (both index and FilteredRows).
        // 1) Recompute branch: re-querying prevSnap MUST rebuild and return prevCount (> 0), never stale 0.
        const prevSnap = store.events;
        const prevCount = rows.update(prevSnap, { cls: "inference", text: "" });
        expect(prevCount).toBeGreaterThan(0);

        const badEv = makeEvent(99, "inference.token.generated", { sequence: 99 });
        let armed = true;
        Object.defineProperty(badEv, "event_type", {
            enumerable: true,
            get() {
                if (armed) {
                    throw new Error("boom");
                }
                return "inference.token.generated";
            },
        });
        const badSnap = [badEv];
        expect(() => idx.update(badSnap, { cls: "all", text: "" })).toThrow(/boom/);
        expect(idx.stats.faults).toBe(1);
        expect(() => rows.update(badSnap, { cls: "inference", text: "" })).toThrow(/boom/);
        expect(rows.update(prevSnap, { cls: "inference", text: "" })).toBe(prevCount);
        armed = false;
        expect(idx.update(badSnap, { cls: "inference", text: "" })).toBe(1);
        expect(rows.update(badSnap, { cls: "inference", text: "" })).toBe(1);

        // 2) Pure-extension branch: append a throwing event onto a fresh store so this.followed === nextSnap.
        const extStore = new SessionStore({ maxLiveEvents: 30, maxLiveBytes: 1024 * 1024 });
        extStore.reset("live", "wave14b-ext-fault");
        extStore.append([makeEvent(1, "inference.token.generated", { sequence: 1, instanceId: "si-0", producerName: "sonder-inference" })]);
        const extPrevSnap = extStore.events;
        expect(rows.update(extPrevSnap, { cls: "inference", text: "" })).toBe(1);

        const extBadEv = makeEvent(2, "inference.token.generated", { sequence: 2, instanceId: "si-0", producerName: "sonder-inference" });
        let extArmed = false;
        const origClassify = classifyMod.classifyEvent;
        const classifySpy = vi.spyOn(classifyMod, "classifyEvent").mockImplementation((ev) => {
            if (extArmed && ev.event_id === extBadEv.event_id) {
                throw new Error("ext-boom");
            }
            return origClassify(ev);
        });
        extStore.append([extBadEv]);
        const extNextSnap = extStore.events;
        extArmed = true;
        try {
            expect(() => rows.update(extNextSnap, { cls: "inference", text: "" })).toThrow(/ext-boom/);
        } finally {
            extArmed = false;
            classifySpy.mockRestore();
        }
        // Re-querying extPrevSnap must NOT return stale 0; it must rebuild to 1.
        expect(rows.update(extPrevSnap, { cls: "inference", text: "" })).toBe(1);
        expect(rows.update(extNextSnap, { cls: "inference", text: "" })).toBe(2);
        idx.dispose();
    });
});

describe("Wave-14B AdaptiveLiveFrameCoalescer (lane11)", () => {
    it("preserves exact singleton retention semantics (12 arrivals, cap 10: drops 2, len 10) vs raw batch (drops 3, len 9)", () => {
        const arrivals = Array.from({ length: 12 }, (_, i) =>
            makeEvent(i, "inference.token.generated", { sequence: i, instanceId: "si-0" }),
        );

        // Raw single-batch append (control demonstrating why per-unit apply is required).
        const rawStore = new SessionStore({ maxLiveEvents: 10, maxLiveBytes: 1024 * 1024 });
        rawStore.reset("live", "raw");
        rawStore.append(arrivals);
        expect(rawStore.droppedByRetention).toBe(3);
        expect(rawStore.events.length).toBe(9);

        // Singleton baseline.
        const singletonStore = new SessionStore({ maxLiveEvents: 10, maxLiveBytes: 1024 * 1024 });
        singletonStore.reset("live", "singleton");
        for (const ev of arrivals) {
            singletonStore.append([ev]);
        }
        expect(singletonStore.droppedByRetention).toBe(2);
        expect(singletonStore.events.length).toBe(10);

        // Coalescer applying arrival units sequentially inside commit().
        const coalescedStore = new SessionStore({ maxLiveEvents: 10, maxLiveBytes: 1024 * 1024 });
        coalescedStore.reset("live", "coalesced");
        const frames: ((now: number) => void)[] = [];
        let publications = 0;
        const coalescer = new AdaptiveLiveFrameCoalescer({
            initialGeneration: coalescedStore.generation,
            sequenceKey: sequenceStreamKey,
            requestFrame: (cb) => {
                frames.push(cb);
                return frames.length;
            },
            cancelFrame: () => undefined,
            onCritical: () => undefined,
            wouldCrossRetention: (pendingCount) => coalescedStore.eventCount + pendingCount > 10,
            append: (batch) => {
                publications += 1;
                const before = coalescedStore.droppedByRetention;
                for (const ev of batch) {
                    coalescedStore.append([ev]);
                }
                return { dropped: coalescedStore.droppedByRetention - before };
            },
        });
        for (const ev of arrivals) {
            coalescer.enqueue(ev);
        }
        coalescer.flushBeforeRead();
        expect(coalescedStore.droppedByRetention).toBe(singletonStore.droppedByRetention);
        expect(coalescedStore.events.length).toBe(singletonStore.events.length);
        for (let i = 0; i < singletonStore.events.length; i += 1) {
            expect(coalescedStore.events[i]).toEqual(singletonStore.events[i]);
        }
        expect(publications).toBeLessThan(arrivals.length);
        coalescer.close();
    });

    it("coalesces bursts, flushes immediately on gap/critical/hidden/barrier, isolates generations, and preserves dirty bits on paint error", () => {
        const scheduled: ((now: number) => void)[] = [];
        const criticals: string[] = [];
        const painted: number[] = [];
        let committed = 0;
        let throwOnce = true;

        const coalescer = new AdaptiveLiveFrameCoalescer({
            sequenceKey: sequenceStreamKey,
            requestFrame: (cb) => {
                scheduled.push(cb);
                return scheduled.length;
            },
            cancelFrame: () => undefined,
            onCritical: (kind) => criticals.push(kind),
            append: (batch) => {
                committed += batch.length;
                return { dropped: 0 };
            },
        });
        coalescer.mount(DIRTY_OVERVIEW_CARDS, () => {
            if (throwOnce) {
                throwOnce = false;
                throw new Error("panel paint fault");
            }
            painted.push(DIRTY_OVERVIEW_CARDS);
        });
        coalescer.mount(DIRTY_EVENT_TABLE, () => painted.push(DIRTY_EVENT_TABLE));
        coalescer.mount(DIRTY_XRAY_3D, () => painted.push(DIRTY_XRAY_3D));

        // Burst of 500 contiguous telemetry events -> 1 pending frame, 0 synchronous commits.
        for (let i = 0; i < 500; i += 1) {
            coalescer.enqueue(makeEvent(i, "telemetry.note", { sequence: i, instanceId: "p0", producerName: "sonder-inference" }));
        }
        expect(committed).toBe(0);
        expect(coalescer.pendingCount).toBe(500);
        expect(classifyLiveEvent({ event_type: "unknown.future.kind" })).toBe(DIRTY_ALL);

        // First frame throws on Overview; EventTable must remain queued for retry!
        expect(() => scheduled.shift()!(16)).toThrow(/panel paint fault/);
        expect(committed).toBe(500);
        expect(coalescer.currentPaintMask & DIRTY_EVENT_TABLE).toBe(DIRTY_EVENT_TABLE);
        scheduled.shift()!(32);
        expect(painted).toContain(DIRTY_EVENT_TABLE);

        // Sequence discontinuity triggers immediate synchronous flush + critical callback.
        coalescer.enqueue(makeEvent(505, "telemetry.note", { sequence: 505, instanceId: "p0", producerName: "sonder-inference" }));
        expect(committed).toBe(501);
        expect(criticals).toContain("sequence-check");

        // Hidden mode drains immediately without waiting for rAF.
        coalescer.setVisible(false);
        coalescer.enqueue(makeEvent(506, "telemetry.note", { sequence: 506, instanceId: "p0", producerName: "sonder-inference" }));
        expect(committed).toBe(502);

        // Generation reset rejects stale payloads.
        const oldGen = coalescer.generation;
        const newGen = coalescer.resetGeneration();
        expect(newGen).toBe(oldGen + 1);
        expect(coalescer.enqueue(makeEvent(507, "telemetry.note", { sequence: 507, instanceId: "p0", producerName: "sonder-inference" }), oldGen)).toBe(false);
        coalescer.close();
    });

    it("connectCoalescedLiveSession avoids pinning snapshots, avoids double onAppend on critical flush, and matches singleton retention", async () => {
        const frames: ((now: number) => void)[] = [];
        let onAppendCalls = 0;
        const store = new SessionStore({ maxLiveEvents: 10, maxLiveBytes: 1024 * 1024 });
        const events = Array.from({ length: 12 }, (_, i) =>
            makeEvent(i, "telemetry.note", { sequence: i, instanceId: "si-0", producerName: "sonder-inference" }),
        );
        let wsRef: { onmessage?: ((ev: { data: unknown }) => void) | null; onopen?: ((ev: unknown) => void) | null; close: () => void; readyState: number } | null = null;
        const handle = connectCoalescedLiveSession(store, {
            url: "ws://127.0.0.1:1/ws",
            discover: false,
            transport: "websocket",
            webSocketFactory: () => {
                const ws = {
                    readyState: 1,
                    onopen: null as ((ev: unknown) => void) | null,
                    onmessage: null as ((ev: { data: unknown }) => void) | null,
                    onerror: null as ((ev: unknown) => void) | null,
                    onclose: null as ((ev: unknown) => void) | null,
                    close: () => {
                        ws.readyState = 3;
                    },
                    send: () => undefined,
                };
                wsRef = ws;
                queueMicrotask(() => ws.onopen?.({}));
                return ws;
            },
            requestFrame: (cb) => {
                frames.push(cb);
                return frames.length;
            },
            cancelFrame: () => undefined,
            onAppend: () => {
                onAppendCalls += 1;
            },
        });
        await Promise.resolve();
        await Promise.resolve();
        expect(wsRef).not.toBeNull();
        // Send 9 contiguous events (no snapshot read yet) -> 0 detaches, 0 copies.
        for (let i = 0; i < 9; i += 1) {
            wsRef!.onmessage?.({ data: JSON.stringify(events[i]!) });
        }
        await handle.client.flush();
        handle.flushBeforeRead();
        expect(store.snapshotDetaches).toBe(0);
        expect(store.historyCopies).toBe(0);
        expect(store.eventCount).toBe(9);
        const beforeCritical = onAppendCalls;
        // Event 9..11 cross retention -> critical flush must call onAppend ONCE per critical commit (no duplicate onCritical->onAppend).
        wsRef!.onmessage?.({ data: JSON.stringify(events[9]!) });
        wsRef!.onmessage?.({ data: JSON.stringify(events[10]!) });
        wsRef!.onmessage?.({ data: JSON.stringify(events[11]!) });
        await handle.client.flush();
        handle.flushBeforeRead();
        expect(onAppendCalls - beforeCritical).toBeGreaterThanOrEqual(1);
        expect(onAppendCalls - beforeCritical).toBeLessThanOrEqual(3);
        expect(store.snapshotDetaches).toBe(0);
        expect(store.historyCopies).toBe(0);
        expect(store.droppedByRetention).toBe(2);
        expect(store.eventCount).toBe(10);
        handle.close();
    });
});

describe("Wave-14B lane08 Ranks 18 & 20 (uint64 saturation & executed/planned token read aliases)", () => {
    it("Rank 20: accepts executed_kv_token_reads_saved and planned_kv_token_reads_saved while preserving explicit 0", () => {
        const nativeDiag = readSharedPrefixReport({
            shared_prefix_decode: {
                executed_saved_kv_bytes: 0,
                planned_saved_kv_bytes: 8192,
                executed_kv_token_reads_saved: 0,
                planned_kv_token_reads_saved: 512,
            },
        });
        expect(nativeDiag).toMatchObject({
            executedSavedKvBytes: 0,
            plannedSavedKvBytes: 8192,
            kvTokenReadsSaved: 0,
            plannedKvTokenReadsSaved: 512,
        });

        const state = new SharedPrefixStreamState();
        state.note(
            makeEvent(1, "inference.decode.completed", {
                attributes: {
                    model_id: 1,
                    shared_prefix_decode: {
                        executed_saved_kv_bytes: 4096,
                        executed_kv_token_reads_saved: 256,
                        planned_kv_token_reads_saved: 512,
                    },
                },
            }),
        );
        const summary = state.summary();
        expect(summary?.kvTokenReadsSaved).toBe(256);
        expect(summary?.plannedKvTokenReadsSaved).toBe(512);
    });

    it("Rank 18: saturates canonical decimal-string uint64 byte counters at MAX_SAFE_INTEGER while rejecting invalid values", () => {
        const report = readSharedPrefixReport({
            kv_bytes_saved: "9007199254740992", // 2^53 (exceeds MAX_SAFE_INTEGER)
            executed_saved_kv_bytes: "18446744073709551615", // UINT64_MAX
            planned_saved_kv_bytes: "12345",
            kv_token_reads_saved: "999999999999999999",
        });
        expect(report).toMatchObject({
            kvBytesSaved: Number.MAX_SAFE_INTEGER,
            executedSavedKvBytes: Number.MAX_SAFE_INTEGER,
            plannedSavedKvBytes: 12345,
            kvTokenReadsSaved: Number.MAX_SAFE_INTEGER,
        });

        // Invalid uint64 strings and precision-lost JS numbers drop to null.
        expect(
            readSharedPrefixReport({
                kv_bytes_saved: Number.MAX_SAFE_INTEGER + 1,
                executed_saved_kv_bytes: "18446744073709551616", // UINT64_MAX + 1
                planned_saved_kv_bytes: "0123", // leading zero
                kv_token_reads_saved: "-10",
            }),
        ).toBeNull();
    });
});
