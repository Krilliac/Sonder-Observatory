import { describe, expect, it } from "vitest";
import { CompareController } from "../../src/compare/controller";
import { at } from "../helpers";

/** report low: CompareController.pendingSince must not outlive the pending refresh. */
describe("CompareController.pendingRefreshMs is cleared when nothing is pending", () => {
    function pendingController() {
        let now = 0;
        const c = new CompareController({ liveThrottleMs: 1000, now: () => now });
        const e1 = at(1, "request.started");
        const e2 = at(2, "request.completed");
        c.setCurrent([e1]);
        c.analysis("b");
        now = 100;
        c.setCurrent([e1, e2]);
        c.analysis("b"); // throttled: a refresh is pending
        expect(c.pendingRefreshMs()).toBe(900);
        return c;
    }

    it("clears after the current session is emptied", () => {
        const c = pendingController();
        c.setCurrent([]);
        expect(c.analysis("b")).toBeNull();
        expect(c.pendingRefreshMs()).toBeNull();
    });

    it("clears after the side is cleared", () => {
        const c = pendingController();
        c.clear("b");
        expect(c.analysis("b")).toBeNull();
        expect(c.pendingRefreshMs()).toBeNull();
    });

    it("clears after the side switches to a recording", () => {
        const c = pendingController();
        c.setRecording("b", [at(1, "request.started")], "rec");
        c.analysis("b");
        expect(c.pendingRefreshMs()).toBeNull();
    });
});
