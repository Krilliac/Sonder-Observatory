import { describe, expect, it } from "vitest";
import { syntheticStream } from "../../src/diagnostics/fixtures";
import { assertEvidence, detect } from "./helpers";

describe("no-progress-loop guard.no_progress attributes", () => {
    it("carries tool, repeats, and args_hash from guard.no_progress into facts and summary", () => {
        const e = syntheticStream("guard_np_attrs");
        const events = [
            e(100, "guard.no_progress", { tool: "fs.read", repeats: 4, args_hash: "abc123def" }, { agent_id: "agt-1" }),
        ];
        const findings = detect("no-progress-loop", events);
        assertEvidence(findings, events);
        expect(findings).toHaveLength(1);
        expect(findings[0]!.provenance).toBe("producer-reported");
        expect(findings[0]!.facts).toEqual({ tool: "fs.read", repeats: 4, args_hash: "abc123def" });
        expect(findings[0]!.summary).toContain("repeated fs.read x4");
        expect(findings[0]!.summary).toContain("agt-1");
    });

    it("handles partial or missing attributes gracefully", () => {
        const e = syntheticStream("guard_np_partial");
        const events = [
            e(100, "guard.no_progress", { tool: "web.search" }),
            e(200, "guard.no_progress", { repeats: 3, args_hash: "[redacted]" }),
            e(300, "guard.no_progress", {}),
        ];
        const findings = detect("no-progress-loop", events);
        expect(findings).toHaveLength(3);
        expect(findings[0]!.facts).toEqual({ tool: "web.search" });
        expect(findings[0]!.summary).toContain("repeated web.search");
        expect(findings[1]!.facts).toEqual({ repeats: 3 });
        expect(findings[1]!.summary).toContain("3 repeats");
        expect(findings[2]!.facts).toEqual({});
        expect(findings[2]!.summary).toBe("Producer guard reported no progress.");
    });
});
