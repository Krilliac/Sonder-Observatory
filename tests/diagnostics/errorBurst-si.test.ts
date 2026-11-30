import { describe, expect, it } from "vitest";
import { isFailureEvent } from "../../src/diagnostics/detectors/errorBurst";
import { syntheticStream } from "../../src/diagnostics/fixtures";
import { assertEvidence, detect } from "./helpers";

describe("error-burst detector for SI stalls, rejections, and checkpoint failures", () => {
    it("treats scheduler.rejected, scheduler.stalled, and kv.checkpoint.*_failed as failures", () => {
        const e = syntheticStream("si_err_cls");
        expect(isFailureEvent(e(0, "scheduler.rejected"))).toBe(true);
        expect(isFailureEvent(e(1, "scheduler.stalled"))).toBe(true);
        expect(isFailureEvent(e(2, "kv.checkpoint.save_failed"))).toBe(true);
        expect(isFailureEvent(e(3, "kv.checkpoint.restore_failed"))).toBe(true);
        expect(isFailureEvent(e(4, "kv.checkpoint.saved"))).toBe(false);
        expect(isFailureEvent(e(5, "retry.scheduled"))).toBe(false);
        expect(isFailureEvent(e(6, "guard.no_progress"))).toBe(false);
    });

    it("detects an error burst composed of SI rejections, stalls, and checkpoint failures", () => {
        const e = syntheticStream("si_err_burst");
        const events = [
            e(0, "scheduler.rejected"),
            e(200, "scheduler.stalled"),
            e(400, "kv.checkpoint.save_failed"),
            e(600, "kv.checkpoint.restore_failed"),
        ];
        const findings = detect("error-burst", events);
        assertEvidence(findings, events);
        expect(findings).toHaveLength(1);
        expect(findings[0]!.facts).toMatchObject({ failures: 4 });
    });
});
