import { describe, expect, it } from "vitest";
import { syntheticStream } from "../../src/diagnostics/fixtures";
import { assertEvidence, detect } from "./helpers";

describe("resource-pressure detector: kv.usage and kv.pressure utilization", () => {
    it("reads utilization fallback on kv.pressure events", () => {
        const e = syntheticStream("res_kv_util");
        const events = [
            e(100, "kv.pressure", { utilization: 0.97 }, { device_id: "gpu0" }),
            e(200, "kv.pressure", { scope: "physical", utilization: 0.88 }),
        ];
        const findings = detect("resource-pressure", events);
        assertEvidence(findings, events);
        expect(findings).toHaveLength(2);
        expect(findings[0]!.severity).toBe("critical");
        expect(findings[0]!.facts).toMatchObject({ occupancy: 0.97 });
        expect(findings[0]!.summary).toContain("97.0%");
        expect(findings[1]!.severity).toBe("warning");
        expect(findings[1]!.facts).toMatchObject({ occupancy: 0.88, scope: "physical" });
    });

    it("flags near-exhausted physical kv.usage episodes and ignores healthy occupancy", () => {
        const e = syntheticStream("res_kv_usage");
        const events = [
            e(100, "kv.usage", { scope: "physical", model_id: 1, cells_used: 1024, cells_total: 4096, occupancy: 0.25 }),
            e(200, "kv.usage", { scope: "physical", model_id: 1, cells_used: 3600, cells_total: 4096, occupancy: 0.88 }),
            e(300, "kv.usage", { scope: "physical", model_id: 1, cells_used: 3932, cells_total: 4096, occupancy: 0.96 }),
            e(400, "kv.usage", { scope: "physical", model_id: 1, cells_used: 1024, cells_total: 4096, occupancy: 0.25 }),
        ];
        const findings = detect("resource-pressure", events);
        assertEvidence(findings, events);
        expect(findings).toHaveLength(1);
        expect(findings[0]!.severity).toBe("warning");
        expect(findings[0]!.evidenceEventIds).toEqual([events[1]!.event_id, events[2]!.event_id]);
        expect(findings[0]!.facts).toMatchObject({ scope: "physical", occupancy: 0.96, samples: 2 });
    });

    it("caps physical kv.usage at warning even when fully occupied, while a non-physical scope can be critical", () => {
        const e = syntheticStream("res_kv_usage_cap");
        const physical = [e(100, "kv.usage", { scope: "physical", model_id: 1, occupancy: 1.0 })];
        const pf = detect("resource-pressure", physical);
        expect(pf).toHaveLength(1);
        expect(pf[0]!.severity).toBe("warning");
        const other = [e(200, "kv.usage", { scope: "logical", model_id: 1, occupancy: 0.99 })];
        expect(detect("resource-pressure", other)[0]!.severity).toBe("critical");
    });

    it("emits warning for kv.usage between warn and critical thresholds and supports utilization fallback", () => {
        const e = syntheticStream("res_kv_usage_warn");
        const events = [
            e(100, "kv.usage", { scope: "physical", model_id: 2, utilization: 0.86 }),
        ];
        const findings = detect("resource-pressure", events);
        assertEvidence(findings, events);
        expect(findings).toHaveLength(1);
        expect(findings[0]!.severity).toBe("warning");
        expect(findings[0]!.facts).toMatchObject({ scope: "physical", occupancy: 0.86 });
    });

    it("does not emit findings for healthy kv.usage samples below warnFraction", () => {
        const e = syntheticStream("res_kv_usage_ok");
        const events = [
            e(100, "kv.usage", { scope: "physical", model_id: 1, occupancy: 0.4 }),
            e(200, "kv.usage", { scope: "physical", model_id: 1, occupancy: 0.84 }),
        ];
        expect(detect("resource-pressure", events)).toEqual([]);
    });
});
