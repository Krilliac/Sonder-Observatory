import { afterEach, describe, expect, it, vi } from "vitest";
import { drawTimeStrip, MAX_EVIDENCE_MARKS, stripMarks, stripModel, TimeStripView, type StripMarks, type StripModel, type StripPalette } from "../../src/renderer/timeStrip";
import { columnOf, getEventIndex, TRACKS, type Buckets } from "../../src/renderer/timelineModel";
import { at } from "../helpers";
import { largeEvents } from "../perf/helpers";

const ERROR_TRACK = TRACKS.indexOf("error");
const PALETTE: StripPalette = { density: "density", error: "error", selected: "selected", evidence: "evidence" };

interface Rect {
    style: string;
    alpha: number;
    x: number;
    y: number;
    w: number;
    h: number;
}

/** Records draw calls instead of painting (the pattern in tests/perf/timeline-canvas.test.ts). */
function fakeContext() {
    const calls: Record<string, number> = {};
    const rects: Rect[] = [];
    const count = (name: string) => () => {
        calls[name] = (calls[name] ?? 0) + 1;
    };
    const ctx = {
        calls,
        rects,
        fillStyle: "" as string | CanvasGradient | CanvasPattern,
        globalAlpha: 1,
        fillRect(x: number, y: number, w: number, h: number): void {
            calls.fillRect = (calls.fillRect ?? 0) + 1;
            rects.push({ style: String(ctx.fillStyle), alpha: ctx.globalAlpha, x, y, w, h });
        },
        clearRect: count("clearRect"),
        fillText: count("fillText"),
        strokeText: count("strokeText"),
        setTransform: count("setTransform"),
    };
    return ctx;
}

/** Hand-built buckets: `cells` is [track, column, count]. */
function buckets(width: number, cells: readonly (readonly [number, number, number])[]): Buckets {
    const counts = new Uint32Array(TRACKS.length * width);
    const maxPerTrack = new Uint32Array(TRACKS.length);
    let total = 0;
    for (const [track, column, n] of cells) {
        counts[track * width + column] = n;
        maxPerTrack[track] = Math.max(maxPerTrack[track]!, n);
        total += n;
    }
    return { width, t0: 0, t1: 1, counts, maxPerTrack, total };
}

const NO_MARKS: StripMarks = { selectedX: null, evidenceXs: [] };

describe("stripModel", () => {
    it("sums each column across tracks, scales to the largest column and takes errors from the error track only", () => {
        expect(ERROR_TRACK).toBeGreaterThan(0);
        const requestTrack = TRACKS.indexOf("request");
        const otherTrack = TRACKS.indexOf("other");
        // column 0: 3 + 1 = 4 (no error); column 1: empty; column 2: 9 + 5 + 2 = 16, 2 of them errors.
        const model = stripModel(
            buckets(3, [
                [requestTrack, 0, 3],
                [otherTrack, 0, 1],
                [requestTrack, 2, 9],
                [otherTrack, 2, 5],
                [ERROR_TRACK, 2, 2],
            ]),
            ERROR_TRACK,
        );
        expect(model.width).toBe(3);
        expect(model.density).toBeInstanceOf(Float32Array);
        expect(model.errors).toBeInstanceOf(Uint8Array);
        expect(model.density[2]).toBe(1);
        expect(model.density[1]).toBe(0);
        // sqrt(4 / 16)
        expect(model.density[0]).toBeCloseTo(0.5, 6);
        expect(Array.from(model.errors)).toEqual([0, 0, 1]);
    });

    it("does not read errors from another track", () => {
        const requestTrack = TRACKS.indexOf("request");
        const b = buckets(3, [
            [requestTrack, 0, 7],
            [requestTrack, 1, 7],
            [ERROR_TRACK, 1, 1],
        ]);
        expect(Array.from(stripModel(b, ERROR_TRACK).errors)).toEqual([0, 1, 0]);
        expect(Array.from(stripModel(b, requestTrack).errors)).toEqual([1, 1, 0]);
    });

    it("is all zero for an empty session", () => {
        const model = stripModel(buckets(3, []), ERROR_TRACK);
        expect(Array.from(model.density)).toEqual([0, 0, 0]);
        expect(Array.from(model.errors)).toEqual([0, 0, 0]);
    });
});

describe("stripMarks", () => {
    const events = [
        at(0, "session.started"),
        at(100, "request.started"),
        at(250, "inference.failed"),
        at(600, "tool.call.started"),
        at(1000, "session.ended"),
    ];
    const index = getEventIndex(events);
    const width = 400;
    const col = (ms: number) => columnOf(ms * 1_000_000, 0, index.durationNs, width);

    it("puts the selected event and the evidence at columnOf of their relative times", () => {
        const marks = stripMarks(index, width, events[3]!.event_id, new Set([events[1]!.event_id, events[2]!.event_id, events[4]!.event_id]));
        expect(marks.selectedX).toBe(col(600));
        expect(marks.selectedX).toBe(240);
        expect(marks.evidenceXs).toEqual([col(100), col(250), col(1000)]);
        expect(marks.evidenceXs).toEqual([40, 100, 399]);
    });

    it("has no marks without a selection or evidence", () => {
        expect(stripMarks(index, width, null, new Set())).toEqual({ selectedX: null, evidenceXs: [] });
    });

    it("yields nothing for ids the session does not hold", () => {
        expect(stripMarks(index, width, "evt_missing", new Set(["evt_also_missing", "evt_nope"]))).toEqual({ selectedX: null, evidenceXs: [] });
    });

    it("stops at 200 evidence marks", () => {
        expect(MAX_EVIDENCE_MARKS).toBe(200);
        const many = Array.from({ length: 350 }, (_, i) => at(i, "request.started"));
        const manyIndex = getEventIndex(many);
        const marks = stripMarks(manyIndex, 1200, null, new Set(many.map((e) => e.event_id)));
        expect(marks.evidenceXs).toHaveLength(200);
        // One fewer than the cap is not cut.
        expect(stripMarks(manyIndex, 1200, null, new Set(many.slice(0, 199).map((e) => e.event_id))).evidenceXs).toHaveLength(199);
    });
});

describe("drawTimeStrip", () => {
    const width = 300;
    const size = { width, height: 28 };

    function model(): StripModel {
        const density = new Float32Array(width);
        const errors = new Uint8Array(width);
        for (let c = 0; c < width; c += 1) {
            density[c] = c % 3 === 0 ? 0 : (c % 10) / 10 + 0.1;
        }
        for (const c of [4, 17, 150, 299]) {
            errors[c] = 1;
        }
        return { width, density, errors };
    }

    it("clears once, draws a bounded number of rectangles and no text", () => {
        const ctx = fakeContext();
        const m = model();
        const marks: StripMarks = { selectedX: 120, evidenceXs: [10, 11, 200] };
        const stats = drawTimeStrip(ctx, m, marks, PALETTE, size);
        const markCount = marks.evidenceXs.length + 1;
        expect(ctx.calls.clearRect).toBe(1);
        expect(ctx.calls.fillRect!).toBeGreaterThan(0);
        expect(ctx.calls.fillRect!).toBeLessThanOrEqual(2 * width + markCount + 1);
        expect(ctx.calls.fillText).toBeUndefined();
        expect(ctx.calls.strokeText).toBeUndefined();
        expect(stats.errorColumns).toBe(4);
        expect(stats.errorColumns).toBe(m.errors.reduce((n, v) => n + v, 0));
        expect(stats.columns).toBe(Array.from(m.density).filter((d) => d > 0).length);
        expect(ctx.calls.fillRect).toBe(stats.columns + stats.errorColumns + markCount);
    });

    it("draws each layer in its colour and place: density bars, error marks, evidence squares, the selected bar", () => {
        const ctx = fakeContext();
        drawTimeStrip(ctx, model(), { selectedX: 120, evidenceXs: [10, 200] }, PALETTE, size);
        const by = (style: string) => ctx.rects.filter((r) => r.style === style);

        const bars = by("density");
        expect(bars.length).toBeGreaterThan(0);
        for (const r of bars) {
            expect(r.h).toBeGreaterThan(0);
            expect(r.h).toBeLessThanOrEqual(16);
            expect(r.y + r.h).toBe(size.height);
            expect(r.w).toBe(1);
        }
        // The fullest column is taller than the emptiest drawn one.
        expect(Math.max(...bars.map((r) => r.h))).toBeGreaterThan(Math.min(...bars.map((r) => r.h)));

        const errors = by("error");
        expect(errors.map((r) => r.x)).toEqual([4, 17, 150, 299]);
        for (const r of errors) {
            expect(r).toMatchObject({ y: 0, w: 2, h: 8, alpha: 1 });
        }

        const evidence = by("evidence");
        expect(evidence).toHaveLength(2);
        for (const r of evidence) {
            expect(r).toMatchObject({ w: 4, h: 4, y: size.height - 4, alpha: 1 });
        }
        expect(evidence.map((r) => r.x + 1.5)).toEqual([10, 200]);

        const selected = by("selected");
        expect(selected).toEqual([{ style: "selected", alpha: 1, x: 119, y: 0, w: 3, h: size.height }]);
        // Bottom to top: density, errors, evidence, selection.
        const order = ctx.rects.map((r) => r.style).filter((s, i, all) => i === 0 || all[i - 1] !== s);
        expect(order).toEqual(["density", "error", "evidence", "selected"]);
        expect(ctx.globalAlpha).toBe(1);
    });

    it("draws nothing but the clear for an empty model", () => {
        const ctx = fakeContext();
        const stats = drawTimeStrip(ctx, { width, density: new Float32Array(width), errors: new Uint8Array(width) }, NO_MARKS, PALETTE, size);
        expect(stats).toEqual({ columns: 0, errorColumns: 0 });
        expect(ctx.calls).toEqual({ clearRect: 1 });
    });
});

describe("TimeStripView", () => {
    function fakeCanvas(cssWidth: number, cssHeight: number) {
        const ctx = fakeContext();
        const canvas = {
            clientWidth: cssWidth,
            clientHeight: cssHeight,
            width: 300,
            height: 150,
            dataset: {} as Record<string, string>,
            getContext: (kind: string) => (kind === "2d" ? ctx : null),
        };
        return { ctx, canvas, element: canvas as unknown as HTMLCanvasElement };
    }

    it("draws a 100,000-event session once: the same state again issues no draw call", () => {
        const events = largeEvents(100_000);
        expect(events).toHaveLength(100_000);
        const { ctx, canvas, element } = fakeCanvas(1200, 28);
        const view = new TimeStripView(element);
        const highlighted = new Set(events.slice(10, 20).map((e) => e.event_id));
        const state = { events, selectedId: events[50_000]!.event_id, highlighted };

        view.render(state);
        const first = { ...ctx.calls };
        expect(first.clearRect).toBe(1);
        expect(first.fillRect!).toBeGreaterThan(0);
        expect(first.fillRect!).toBeLessThanOrEqual(2 * 1200 + 11 + 1);
        expect(first.fillText).toBeUndefined();
        expect(canvas.width).toBe(1200);
        expect(canvas.height).toBe(28);
        expect(Number(canvas.dataset.columns)).toBeGreaterThan(0);
        expect(canvas.dataset.errorColumns).toMatch(/^\d+$/);

        view.render(state);
        view.render({ events, selectedId: state.selectedId, highlighted });
        expect(ctx.calls).toEqual(first);
    });

    it("redraws when the selection, the evidence, the width, the events or the palette change", () => {
        const events = largeEvents(100_000);
        const { ctx, canvas, element } = fakeCanvas(800, 28);
        const view = new TimeStripView(element);
        const highlighted = new Set<string>();
        let expected = 0;
        const draws = () => ctx.calls.clearRect ?? 0;
        const step = (run: () => void) => {
            run();
            expected += 1;
            expect(draws()).toBe(expected);
        };

        step(() => view.render({ events, selectedId: null, highlighted }));
        step(() => view.render({ events, selectedId: events[7]!.event_id, highlighted }));
        // Same set object, one more id: the size is part of the stamp.
        highlighted.add(events[9]!.event_id);
        step(() => view.render({ events, selectedId: events[7]!.event_id, highlighted }));
        step(() => view.render({ events, selectedId: events[7]!.event_id, highlighted: new Set(highlighted) }));
        const sameSet = new Set(highlighted);
        step(() => view.render({ events, selectedId: events[7]!.event_id, highlighted: sameSet }));
        canvas.clientWidth = 640;
        step(() => view.render({ events, selectedId: events[7]!.event_id, highlighted: sameSet }));
        expect(canvas.width).toBe(640);
        step(() => view.render({ events: events.slice(0, 5_000), selectedId: events[7]!.event_id, highlighted: sameSet }));
        const last = { events: events.slice(0, 5_000), selectedId: events[7]!.event_id, highlighted: sameSet };
        step(() => view.render(last));
        view.render(last);
        expect(draws()).toBe(expected);
        view.invalidatePalette();
        step(() => view.render(last));
    });

    it("draws nothing while the canvas has no width, and draws once it has one", () => {
        const events = largeEvents(100_000);
        const { ctx, canvas, element } = fakeCanvas(0, 0);
        const view = new TimeStripView(element);
        const state = { events, selectedId: null, highlighted: new Set<string>() };
        view.render(state);
        expect(ctx.calls).toEqual({});
        canvas.clientWidth = 900;
        canvas.clientHeight = 28;
        view.render(state);
        expect(ctx.calls.clearRect).toBe(1);
    });

    it("reports no error column for a session without error-class events", () => {
        const events = Array.from({ length: 300 }, (_, i) => at(i, "request.started"));
        const { canvas, element } = fakeCanvas(400, 28);
        new TimeStripView(element).render({ events, selectedId: null, highlighted: new Set() });
        expect(Number(canvas.dataset.columns)).toBeGreaterThan(0);
        expect(canvas.dataset.errorColumns).toBe("0");
        const withError = [...events, at(300, "inference.failed")];
        new TimeStripView(element).render({ events: withError, selectedId: null, highlighted: new Set() });
        expect(canvas.dataset.errorColumns).toBe("1");
    });

    describe("with a ResizeObserver", () => {
        interface FakeObserver {
            callback: ResizeObserverCallback;
            observed: Element[];
        }
        const observers: FakeObserver[] = [];
        class FakeResizeObserver {
            readonly state: FakeObserver;
            constructor(callback: ResizeObserverCallback) {
                this.state = { callback, observed: [] };
                observers.push(this.state);
            }
            observe(target: Element): void {
                this.state.observed.push(target);
            }
            disconnect(): void {}
            unobserve(): void {}
        }
        const resize = (canvas: object, width: number, height: number) => {
            const entry = { target: canvas, contentRect: { width, height } } as unknown as ResizeObserverEntry;
            for (const o of observers) {
                o.callback([entry], o as unknown as ResizeObserver);
            }
        };

        afterEach(() => {
            observers.length = 0;
            vi.unstubAllGlobals();
        });

        it("does not read the layout size on every render, and follows the observer on resize", () => {
            vi.stubGlobal("ResizeObserver", FakeResizeObserver);
            const events = largeEvents(5_000);
            const ctx = fakeContext();
            let reads = 0;
            const canvas = {
                get clientWidth() {
                    reads += 1;
                    return 900;
                },
                get clientHeight() {
                    reads += 1;
                    return 28;
                },
                width: 300,
                height: 150,
                dataset: {} as Record<string, string>,
                getContext: (kind: string) => (kind === "2d" ? ctx : null),
            };
            const onResize = vi.fn();
            const view = new TimeStripView(canvas as unknown as HTMLCanvasElement, onResize);
            expect(observers).toHaveLength(1);
            expect(observers[0]!.observed).toEqual([canvas]);
            const state = { events, selectedId: null, highlighted: new Set<string>() };

            view.render(state);
            const afterFirst = reads;
            for (let i = 0; i < 20; i += 1) {
                view.render({ ...state, selectedId: events[i]!.event_id });
            }
            expect(reads).toBe(afterFirst);
            expect(canvas.width).toBe(900);

            resize(canvas, 600, 28);
            expect(onResize).toHaveBeenCalledTimes(1);
            view.render(state);
            expect(reads).toBe(afterFirst);
            expect(canvas.width).toBe(600);

            // Repeating the already-observed integer dimensions does not schedule another app render.
            resize(canvas, 600, 28);
            resize(canvas, 600.4, 28.2);
            expect(onResize).toHaveBeenCalledTimes(1);
        });
    });
});
