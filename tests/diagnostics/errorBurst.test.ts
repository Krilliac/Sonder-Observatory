import { describe, expect, it } from "vitest";
import { isFailureEvent } from "../../src/diagnostics/detectors/errorBurst";
import { syntheticStream } from "../../src/diagnostics/fixtures";
import { assertEvidence, detect, getCase } from "./helpers";

describe("error-burst detector", () => {
    it("reports a burst with a per-type breakdown", () => {
        const c = getCase("error-burst", "positive");
        const f = detect("error-burst", c.events);
        assertEvidence(f, c.events);
        expect(f).toHaveLength(1);
        expect(f[0]!.facts).toMatchObject({ failures: 4, breakdown: "2x tool.failed, 1x backend.error, 1x request.failed" });
    });

    it("configurable window turns isolated failures into a burst", () => {
        const c = getCase("error-burst", "negative");
        expect(detect("error-burst", c.events, { errorBurst: { windowMs: 30_000 } })).toHaveLength(1);
    });

    it("classifies failures narrowly", () => {
        const e = syntheticStream("err_cls");
        expect(isFailureEvent(e(0, "tool.failed"))).toBe(true);
        expect(isFailureEvent(e(0, "backend.error"))).toBe(true);
        expect(isFailureEvent(e(0, "retry.scheduled"))).toBe(false);
        expect(isFailureEvent(e(0, "request.cancelled"))).toBe(false);
    });

    it("negative case: no findings", () => {
        expect(detect("error-burst", getCase("error-burst", "negative").events)).toEqual([]);
    });
});

describe("error-burst evidence bound", () => {
    it("caps a long burst at 50 evidence ids and reports the total", () => {
        const e = syntheticStream("err_long");
        const events = Array.from({ length: 200 }, (_, i) => e(i * 10, "tool.failed"));
        const f = detect("error-burst", events);
        expect(f).toHaveLength(1);
        expect(f[0]!.evidenceEventIds).toHaveLength(50);
        expect(f[0]!.evidenceEventIds).toEqual(events.slice(0, 50).map((x) => x.event_id));
        expect(f[0]!.facts).toMatchObject({ failures: 200, evidence_total: 200 });
        expect(JSON.stringify(f[0]).length).toBeLessThan(5_000);
    });

    it("leaves small bursts untouched", () => {
        const c = getCase("error-burst", "positive");
        const f = detect("error-burst", c.events);
        expect(f[0]!.facts.evidence_total).toBeUndefined();
    });
});
