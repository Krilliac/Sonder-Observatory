import { describe, expect, it } from "vitest";
import { classifyEvent, isErrorEvent } from "../../src/query/classify";
import { at } from "../helpers";

describe("classifyEvent and isErrorEvent for SI failures and stalls", () => {
    it.each([
        "scheduler.rejected",
        "scheduler.stalled",
        "kv.checkpoint.save_failed",
        "kv.checkpoint.restore_failed",
        "request.failed",
        "backend.error",
    ])("classifies %s as an error event", (eventType) => {
        const event = at(10, eventType);
        expect(isErrorEvent(event)).toBe(true);
        expect(classifyEvent(event)).toBe("error");
    });

    it.each([
        ["kv.checkpoint.saved", "resource"],
        ["kv.checkpoint.restored", "resource"],
        ["scheduler.admitted", "resource"],
        ["request.cancelled", "request"],
    ] as const)("keeps non-failure %s out of error class (%s)", (eventType, expectedClass) => {
        const event = at(10, eventType);
        expect(isErrorEvent(event)).toBe(false);
        expect(classifyEvent(event)).toBe(expectedClass);
    });
});
