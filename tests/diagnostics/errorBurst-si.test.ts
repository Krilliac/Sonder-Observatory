import { describe, expect, it } from "vitest";
import { isFailureEvent } from "../../src/diagnostics/detectors/errorBurst";
import { syntheticStream } from "../../src/diagnostics/fixtures";
import { detect } from "./helpers";

describe("error-burst detector: SI checkpoint failures count, stalls and rejections do not", () => {
    it("treats kv.checkpoint.*_failed as failures but not scheduler.stalled or scheduler.rejected", () => {
        const e = syntheticStream("si_err_cls");
        expect(isFailureEvent(e(0, "scheduler.rejected"))).toBe(false);
        expect(isFailureEvent(e(1, "scheduler.stalled"))).toBe(false);
        expect(isFailureEvent(e(2, "kv.checkpoint.save_failed"))).toBe(true);
        expect(isFailureEvent(e(3, "kv.checkpoint.restore_failed"))).toBe(true);
        expect(isFailureEvent(e(4, "kv.checkpoint.saved"))).toBe(false);
        expect(isFailureEvent(e(5, "retry.scheduled"))).toBe(false);
        expect(isFailureEvent(e(6, "guard.no_progress"))).toBe(false);
    });

    it("produces no error burst from repeated scheduler.stalled within 5 s", () => {
        const e = syntheticStream("si_stall_flow");
        const events = [0, 200, 400, 600, 800].map((ms) => e(ms, "scheduler.stalled"));
        expect(detect("error-burst", events)).toEqual([]);
    });

    it("counts a scheduler.rejected request and its terminal request.failed as one failure", () => {
        const e = syntheticStream("si_reject_once");
        const events = [e(0, "scheduler.rejected"), e(10, "request.failed")];
        expect(events.filter(isFailureEvent)).toHaveLength(1);
        expect(detect("error-burst", events)).toEqual([]);
    });

    it("detects an error burst composed of checkpoint failures and request failures, ignoring stalls and rejections", () => {
        const e = syntheticStream("si_err_burst");
        const events = [
            e(0, "scheduler.rejected"),
            e(100, "request.failed"),
            e(200, "scheduler.stalled"),
            e(400, "kv.checkpoint.save_failed"),
            e(600, "kv.checkpoint.restore_failed"),
        ];
        const findings = detect("error-burst", events);
        expect(findings).toHaveLength(1);
        expect(findings[0]!.facts).toMatchObject({ failures: 3 });
        expect(findings[0]!.evidenceEventIds).toHaveLength(3);
    });
});
