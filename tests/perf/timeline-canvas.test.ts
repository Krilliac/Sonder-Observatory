import { describe, expect, it } from "vitest";
import { deriveMetrics } from "../../src/query/metrics";
import { drawTimeline, timelineGeometry, type TimelineContext } from "../../src/renderer/timelineCanvas";
import { bucketize, getEventIndex, TRACKS } from "../../src/renderer/timelineModel";
import { TimelineView } from "../../src/renderer/timelineView";
import { at } from "../helpers";
import { largeEvents } from "./helpers";

/** Records draw calls instead of painting. */
function fakeContext(): TimelineContext & { calls: Record<string, number> } {
    const calls: Record<string, number> = {};
    const count = (name: string) => () => {
        calls[name] = (calls[name] ?? 0) + 1;
    };
    return {
        calls,
        fillStyle: "",
        strokeStyle: "",
        globalAlpha: 1,
        lineWidth: 1,
        font: "",
        textBaseline: "alphabetic",
        fillRect: count("fillRect"),
        strokeRect: count("strokeRect"),
        clearRect: count("clearRect"),
        fillText: count("fillText"),
        beginPath: count("beginPath"),
        moveTo: count("moveTo"),
        lineTo: count("lineTo"),
        stroke: count("stroke"),
        setLineDash: count("setLineDash"),
    };
}

describe("drawTimeline", () => {
    it("bounds draw calls by tracks x width, not by event count", () => {
        const events = largeEvents(10_000);
        const index = getEventIndex(events);
        const g = timelineGeometry(1200);
        const buckets = bucketize(index, g.plotW);
        const ctx = fakeContext();
        const selected = events[1234]!.event_id;
        const stats = drawTimeline(ctx, {
            geometry: g,
            index,
            buckets,
            cursorRel: index.durationNs / 2,
            requests: deriveMetrics(events).requests,
            selectedId: selected,
            highlighted: new Set(events.slice(0, 50).map((e) => e.event_id)),
        });
        expect(stats.tickRects).toBeGreaterThan(0);
        expect(stats.tickRects).toBeLessThanOrEqual(TRACKS.length * g.plotW);
        expect(stats.evidenceRects).toBe(50);
        expect(ctx.calls.fillText).toBe(TRACKS.length);
        expect(ctx.calls.fillRect!).toBeLessThan(TRACKS.length * g.plotW + stats.spanRects + 200);
    });

    it("draws nothing but chrome for an empty session", () => {
        const index = getEventIndex([]);
        const g = timelineGeometry(400);
        const stats = drawTimeline(fakeContext(), {
            geometry: g,
            index,
            buckets: bucketize(index, g.plotW),
            cursorRel: 0,
            requests: [],
            selectedId: null,
            highlighted: new Set(),
        });
        expect(stats).toEqual({ tickRects: 0, spanRects: 0, evidenceRects: 0 });
    });

    it("draws cancelled request spans with distinct warning colour and short-dash outline", () => {
        const events = [
            at(0, "request.started", { event_id: "e0", sequence: 0, request_id: "r-cancel" }),
            at(50, "request.cancelled", { event_id: "e1", sequence: 1, request_id: "r-cancel" }),
            at(154, "request.started", { event_id: "e2", sequence: 2, request_id: "r-open" }),
        ];
        const index = getEventIndex(events);
        const g = timelineGeometry(600);
        const strokes: { style: string; dash: number[] }[] = [];
        let lastDash: number[] = [];
        const ctx = fakeContext();
        ctx.setLineDash = (d) => {
            lastDash = [...d];
        };
        ctx.strokeRect = () => {
            strokes.push({ style: String(ctx.strokeStyle), dash: lastDash });
        };
        const stats = drawTimeline(ctx, {
            geometry: g,
            index,
            buckets: bucketize(index, g.plotW),
            cursorRel: index.durationNs,
            requests: deriveMetrics(events).requests,
            selectedId: null,
            highlighted: new Set(),
        });
        expect(stats.spanRects).toBe(2);
        expect(strokes).toEqual([
            { style: "#f59e0b", dash: [2, 2] },
            { style: "#3b82f6", dash: [3, 2] },
        ]);
    });

    it("coalesces overlapping multi-pixel and open request spans so spanRects and strokeRect stay O(plotW) at 131,072 open requests", () => {
        const count = 131_072;
        const producer = { name: "compare-minimum-synthetic", version: "1", node_id: "synthetic-node", instance_id: "fixed-instance", synthetic: true };
        const attrs = { turn_id: "compare_min_turn" };
        const events = Array.from({ length: count }, (_, i) => ({
            schema: "sonder.observatory.event/1" as const,
            event_id: `compare_min_evt_${i}`,
            sequence: i,
            event_type: "request.started",
            wall_time: "2026-10-06T00:00:00.000Z",
            mono_ns: 1000 + i,
            session_id: "compare_min_session",
            run_id: "compare_min_run",
            agent_id: null,
            task_id: null,
            request_id: `compare_min_req_${i}`,
            parent_request_id: null,
            model_instance_id: null,
            producer,
            attributes: attrs,
        }));
        const index = getEventIndex(events);
        const g = timelineGeometry(1440);
        const buckets = bucketize(index, g.plotW);
        const requests = deriveMetrics(events).requests;
        expect(requests).toHaveLength(count);
        const ctx = fakeContext();
        const stats = drawTimeline(ctx, {
            geometry: g,
            index,
            buckets,
            cursorRel: index.durationNs,
            requests,
            selectedId: null,
            highlighted: new Set(),
        });
        expect(stats.spanRects).toBeGreaterThan(0);
        expect(stats.spanRects).toBeLessThanOrEqual(g.plotW + 1);
        expect(ctx.calls.strokeRect!).toBeLessThanOrEqual(g.plotW + 1);
        expect(ctx.calls.fillRect!).toBeLessThanOrEqual(TRACKS.length * g.plotW + g.plotW + 20);
    });

    it("retains both shortest and widest spans when many completed requests start in the same pixel column", () => {
        const events = [];
        let seq = 0;
        // 40 completed requests all starting in column 0 with lengths 1..40, plus an anchor at 1000.
        for (let k = 1; k <= 40; k += 1) {
            events.push(at(0, "request.started", { event_id: `s_${k}`, sequence: seq++, request_id: `r_${k}` }));
            events.push(at(k * 10, "request.completed", { event_id: `e_${k}`, sequence: seq++, request_id: `r_${k}` }));
        }
        events.push(at(1000, "session.ended", { event_id: "end", sequence: seq }));
        const index = getEventIndex(events);
        const g = timelineGeometry(600);
        const widths: number[] = [];
        const ctx = fakeContext();
        ctx.strokeRect = (_x, _y, w) => {
            ctx.calls.strokeRect = (ctx.calls.strokeRect ?? 0) + 1;
            widths.push(Math.round(w));
        };
        const stats = drawTimeline(ctx, {
            geometry: g,
            index,
            buckets: bucketize(index, g.plotW),
            cursorRel: index.durationNs,
            requests: deriveMetrics(events).requests,
            selectedId: null,
            highlighted: new Set(),
        });
        expect(stats.spanRects).toBe(2);
        expect(widths[0]).toBeLessThan(widths[1]!);
        expect(widths[1]).toBe(Math.round(0.4 * g.plotW));
    });
});

describe("TimelineView canvas caching", () => {
    it("skips redundant canvas redraws when rendered again with unchanged state", () => {
        const events = largeEvents(5_000);
        const index = getEventIndex(events);
        const requests = deriveMetrics(events).requests;
        const ctx = {
            ...fakeContext(),
            setTransform: () => {},
        };
        const canvas = {
            width: 0,
            height: 0,
            style: { width: "", height: "" },
            dataset: {} as Record<string, string>,
            setAttribute: () => {},
            addEventListener: () => {},
            getContext: (kind: string) => (kind === "2d" ? ctx : null),
        };
        const container = {
            clientWidth: 1200,
            replaceChildren: () => {},
        };
        const origDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
        const origStyle = Object.getOwnPropertyDescriptor(globalThis, "getComputedStyle");
        Object.defineProperty(globalThis, "document", {
            configurable: true,
            value: { createElement: () => canvas },
        });
        Object.defineProperty(globalThis, "getComputedStyle", {
            configurable: true,
            value: () => ({ getPropertyValue: () => "" }),
        });
        try {
            const view = new TimelineView(container as unknown as HTMLElement, () => {});
            const highlighted = new Set<string>([events[2]!.event_id]);
            const state = { events, cursorRel: index.durationNs, requests, selectedId: null, highlighted };

            view.render(state);
            expect(ctx.calls.clearRect).toBe(1);

            // Identical re-render (e.g. TimeStripView ResizeObserver frame after unhiding #analysis): zero redraws.
            view.render(state);
            view.render({ ...state, highlighted: new Set([events[2]!.event_id]) });
            expect(ctx.calls.clearRect).toBe(1);

            // Cursor move redraws.
            view.render({ ...state, cursorRel: index.durationNs / 2 });
            expect(ctx.calls.clearRect).toBe(2);

            // In-place Set mutation or same-size Set replacement with a different id redraws.
            highlighted.add(events[5]!.event_id);
            view.render(state);
            expect(ctx.calls.clearRect).toBe(3);

            view.render({ ...state, highlighted: new Set([events[2]!.event_id, events[9]!.event_id]) });
            expect(ctx.calls.clearRect).toBe(4);

            // Theme change redraws.
            view.invalidatePalette();
            view.render({ ...state, highlighted: new Set([events[2]!.event_id, events[9]!.event_id]) });
            expect(ctx.calls.clearRect).toBe(5);

            // Large highlighted sets that differ only in their last member still redraw (no truncated stamp).
            const big = Array.from({ length: 2_500 }, (_, i) => `ev_${i}`);
            view.render({ ...state, highlighted: new Set(big) });
            expect(ctx.calls.clearRect).toBe(6);
            view.render({ ...state, highlighted: new Set([...big.slice(0, -1), "ev_other"]) });
            expect(ctx.calls.clearRect).toBe(7);
        } finally {
            if (origDoc) Object.defineProperty(globalThis, "document", origDoc);
            else Reflect.deleteProperty(globalThis, "document");
            if (origStyle) Object.defineProperty(globalThis, "getComputedStyle", origStyle);
            else Reflect.deleteProperty(globalThis, "getComputedStyle");
        }
    });
});
