import { describe, expect, it } from "vitest";
import { discardDialogText, unsavedLiveEvents } from "../../src/renderer/sessionGuard";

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
