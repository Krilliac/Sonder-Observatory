import { describe, expect, it, vi } from "vitest";
import { DiscardGuard, discardDialogText, unsavedLiveEvents, type GuardAnswer } from "../../src/renderer/sessionGuard";

describe("unsavedLiveEvents", () => {
    it("is 0 for every source that is not live, with or without a mark", () => {
        for (const source of ["file", "fixture", "none"]) {
            expect(unsavedLiveEvents({ source, ingested: 40 }, null), source).toBe(0);
            expect(unsavedLiveEvents({ source, ingested: 40 }, { ingested: 10 }), source).toBe(0);
        }
    });

    it("live with no mark: everything ingested is unsaved", () => {
        expect(unsavedLiveEvents({ source: "live", ingested: 40 }, null)).toBe(40);
        expect(unsavedLiveEvents({ source: "live", ingested: 0 }, null)).toBe(0);
    });

    it("live with a mark behind: only the events since the save", () => {
        expect(unsavedLiveEvents({ source: "live", ingested: 40 }, { ingested: 25 })).toBe(15);
    });

    it("live with a mark equal to the ingested count: nothing is unsaved", () => {
        expect(unsavedLiveEvents({ source: "live", ingested: 40 }, { ingested: 40 })).toBe(0);
    });

    it("live with a mark ahead (stale, from an earlier session): everything is unsaved", () => {
        expect(unsavedLiveEvents({ source: "live", ingested: 40 }, { ingested: 41 })).toBe(40);
        expect(unsavedLiveEvents({ source: "live", ingested: 3 }, { ingested: 900 })).toBe(3);
    });
});

describe("discardDialogText", () => {
    it("replace, plural", () => {
        expect(discardDialogText({ events: 12, producers: 2, closing: false })).toEqual({
            title: "Replace the live session?",
            body: "12 events from 2 producers have not been saved. Opening another source disconnects them and discards those events.",
            cancel: "Cancel",
            save: "Save, then replace",
            discard: "Replace without saving",
        });
    });

    it("replace, singular", () => {
        expect(discardDialogText({ events: 1, producers: 1, closing: false }).body).toBe(
            "1 event from 1 producer has not been saved. Opening another source disconnects it and discards that event.",
        );
    });

    it("close, plural", () => {
        expect(discardDialogText({ events: 12, producers: 2, closing: true })).toEqual({
            title: "Close the live session?",
            body: "12 events from 2 producers have not been saved. Closing disconnects them and discards those events.",
            cancel: "Cancel",
            save: "Save, then close",
            discard: "Close without saving",
        });
    });

    it("close, singular", () => {
        expect(discardDialogText({ events: 1, producers: 1, closing: true }).body).toBe(
            "1 event from 1 producer has not been saved. Closing disconnects it and discards that event.",
        );
    });

    it("events and producers agree independently", () => {
        expect(discardDialogText({ events: 5, producers: 1, closing: false }).body).toBe(
            "5 events from 1 producer have not been saved. Opening another source disconnects it and discards those events.",
        );
        expect(discardDialogText({ events: 1, producers: 3, closing: true }).body).toBe(
            "1 event from 3 producers has not been saved. Closing disconnects them and discards that event.",
        );
    });

    it("no producer card left: the events are still named, nothing is said to disconnect", () => {
        expect(discardDialogText({ events: 5, producers: 0, closing: false }).body).toBe(
            "5 events have not been saved. Opening another source discards those events.",
        );
        expect(discardDialogText({ events: 1, producers: 0, closing: true }).body).toBe("1 event has not been saved. Closing discards that event.");
    });
});

describe("DiscardGuard", () => {
    function request(answer: Promise<GuardAnswer>, saved = true, events = 5) {
        const calls = { proceed: vi.fn(), declined: vi.fn(), save: vi.fn(() => Promise.resolve(saved)) };
        return { calls, req: { events, producers: 1, closing: false, ask: () => answer, ...calls } };
    }
    const settle = () => new Promise((r) => setTimeout(r, 0));

    it("proceeds at once, without asking, when nothing is unsaved", () => {
        const ask = vi.fn();
        const { calls, req } = request(Promise.resolve("cancel"), true, 0);
        new DiscardGuard().run({ ...req, ask });
        expect(ask).not.toHaveBeenCalled();
        expect(calls.proceed).toHaveBeenCalledTimes(1);
        expect(calls.declined).not.toHaveBeenCalled();
    });

    it("Cancel declines and does not proceed", async () => {
        const { calls, req } = request(Promise.resolve("cancel"));
        new DiscardGuard().run(req);
        await settle();
        expect(calls.declined).toHaveBeenCalledTimes(1);
        expect(calls.proceed).not.toHaveBeenCalled();
    });

    it("a failed save declines; a successful save proceeds", async () => {
        const failed = request(Promise.resolve("save"), false);
        new DiscardGuard().run(failed.req);
        await settle();
        expect(failed.calls.save).toHaveBeenCalledTimes(1);
        expect(failed.calls.declined).toHaveBeenCalledTimes(1);
        expect(failed.calls.proceed).not.toHaveBeenCalled();
        const ok = request(Promise.resolve("save"), true);
        new DiscardGuard().run(ok.req);
        await settle();
        expect(ok.calls.proceed).toHaveBeenCalledTimes(1);
        expect(ok.calls.declined).not.toHaveBeenCalled();
    });

    it("discard proceeds without saving", async () => {
        const { calls, req } = request(Promise.resolve("discard"));
        new DiscardGuard().run(req);
        await settle();
        expect(calls.save).not.toHaveBeenCalled();
        expect(calls.proceed).toHaveBeenCalledTimes(1);
        expect(calls.declined).not.toHaveBeenCalled();
    });

    it("a request while a dialog is open is declined, and the first one still resolves; the guard then reopens", async () => {
        const guard = new DiscardGuard();
        let answer!: (a: GuardAnswer) => void;
        const first = request(new Promise<GuardAnswer>((r) => (answer = r)));
        guard.run(first.req);
        const second = request(Promise.resolve("discard"));
        guard.run(second.req);
        expect(second.calls.declined).toHaveBeenCalledTimes(1);
        expect(second.calls.proceed).not.toHaveBeenCalled();
        answer("discard");
        await settle();
        expect(first.calls.proceed).toHaveBeenCalledTimes(1);
        const third = request(Promise.resolve("discard"));
        guard.run(third.req);
        await settle();
        expect(third.calls.proceed).toHaveBeenCalledTimes(1);
    });

    it("a rejected dialog declines (so a stream is released) and frees the guard", async () => {
        const guard = new DiscardGuard();
        const bad = request(Promise.reject(new Error("dialog failed")));
        guard.run(bad.req);
        await settle();
        expect(bad.calls.declined).toHaveBeenCalledTimes(1);
        expect(bad.calls.proceed).not.toHaveBeenCalled();
        const next = request(Promise.resolve("discard"));
        guard.run(next.req);
        await settle();
        expect(next.calls.proceed).toHaveBeenCalledTimes(1);
    });
    it("an error thrown by proceed surfaces and never also runs declined; the guard is freed", async () => {
        const guard = new DiscardGuard();
        const { calls, req } = request(Promise.resolve("discard"));
        calls.proceed.mockImplementation(() => {
            throw new Error("load failed");
        });
        await expect(guard.run(req)).rejects.toThrow("load failed");
        expect(calls.declined).not.toHaveBeenCalled();
        const next = request(Promise.resolve("discard"));
        await guard.run(next.req);
        expect(next.calls.proceed).toHaveBeenCalledTimes(1);
    });

    it("an error thrown by declined surfaces and declined runs only once", async () => {
        const { calls, req } = request(Promise.resolve("cancel"));
        calls.declined.mockImplementation(() => {
            throw new Error("cancel failed");
        });
        await expect(new DiscardGuard().run(req)).rejects.toThrow("cancel failed");
        expect(calls.declined).toHaveBeenCalledTimes(1);
        expect(calls.proceed).not.toHaveBeenCalled();
    });
});
