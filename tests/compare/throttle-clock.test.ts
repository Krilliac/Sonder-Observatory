import { beforeEach, describe, expect, it, vi } from "vitest";
import { at } from "../helpers";

const state = vi.hoisted(() => ({ clock: 0, analyses: 0, slowMs: 1500 }));

vi.mock("../../src/compare/summary", async (importOriginal) => {
    const real = await importOriginal<typeof import("../../src/compare/summary")>();
    return {
        ...real,
        analyzeSession: (events: Parameters<typeof real.analyzeSession>[0]) => {
            state.analyses += 1;
            state.clock += state.slowMs; // a slow analysis consumes wall time
            return real.analyzeSession(events);
        },
    };
});

import { CompareController } from "../../src/compare/controller";

describe("CompareController live throttle under a slow analysis", () => {
    beforeEach(() => {
        state.clock = 0;
        state.analyses = 0;
    });

    it("measures the throttle from when the analysis finished, not when it started", () => {
        const c = new CompareController({ liveThrottleMs: 1000, now: () => state.clock });
        const e1 = at(1, "request.started");
        const e2 = at(2, "request.completed");
        c.setCurrent([e1]);
        c.analysis("b");
        expect(state.analyses).toBe(1);
        // The session grows right after the slow analysis returned: still inside the throttle.
        c.setCurrent([e1, e2]);
        c.analysis("b");
        expect(state.analyses).toBe(1);
        expect(c.pendingRefreshMs()).toBe(1000);
        state.clock += 1000;
        c.analysis("b");
        expect(state.analyses).toBe(2);
    });

    it("stamp does not change merely because the session grew while throttled", () => {
        const c = new CompareController({ liveThrottleMs: 1000, now: () => state.clock });
        const e1 = at(1, "request.started");
        c.setCurrent([e1]);
        c.analysis("b");
        const before = c.stamp();
        c.setCurrent([e1, at(2, "request.completed")]);
        expect(c.stamp()).toBe(before);
    });

    it("stamp changes on a growing session once the throttle window has expired", () => {
        const c = new CompareController({ liveThrottleMs: 1000, now: () => state.clock });
        const e1 = at(1, "request.started");
        c.setCurrent([e1]);
        c.analysis("b");
        const before = c.stamp();
        c.setCurrent([e1, at(2, "request.completed")]);
        expect(c.stamp()).toBe(before);
        state.clock += 1000;
        expect(c.stamp()).not.toBe(before);
    });
});
