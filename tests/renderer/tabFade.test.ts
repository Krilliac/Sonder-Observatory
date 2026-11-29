import { describe, expect, it } from "vitest";
import { overflowSides } from "../../src/renderer/tabFade";

describe("overflowSides", () => {
    it("shows no fade when everything fits (also within a sub-pixel)", () => {
        expect(overflowSides(0, 400, 400)).toEqual({ start: false, end: false });
        expect(overflowSides(0, 400.5, 400)).toEqual({ start: false, end: false });
    });

    it("fades only the end at scroll position 0", () => {
        expect(overflowSides(0, 700, 400)).toEqual({ start: false, end: true });
    });

    it("fades both sides in the middle", () => {
        expect(overflowSides(120, 700, 400)).toEqual({ start: true, end: true });
    });

    it("fades only the start at the far end, tolerating fractional scroll positions", () => {
        expect(overflowSides(300, 700, 400)).toEqual({ start: true, end: false });
        expect(overflowSides(299.6, 700, 400)).toEqual({ start: true, end: false });
    });

    it("treats a negative (right-to-left) scroll offset by magnitude", () => {
        expect(overflowSides(-120, 700, 400)).toEqual({ start: true, end: true });
    });
});
