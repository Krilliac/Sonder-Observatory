import { describe, expect, it } from "vitest";
import { findingsSignature } from "../../src/diagnostics/controller";
import { DIAGNOSTIC_CASES } from "../../src/diagnostics/fixtures";
import { runDiagnostics } from "./helpers";

// Q-4 / R-5: the Diagnostics tab re-runs the detectors while a live session
// grows; the panel (and keyboard focus in it) is only touched when the
// findings shown would differ.
describe("findingsSignature", () => {
    const events = DIAGNOSTIC_CASES.flatMap((c) => c.events);
    const findings = runDiagnostics(events);

    it("is the same for two runs over the same events", () => {
        expect(findings.length).toBeGreaterThan(3);
        expect(findingsSignature(runDiagnostics(events))).toBe(findingsSignature(findings));
    });

    it("changes when a finding is added, removed or reordered", () => {
        const base = findingsSignature(findings);
        expect(findingsSignature(findings.slice(1))).not.toBe(base);
        expect(findingsSignature([...findings, { ...findings[0]!, id: "extra:1" }])).not.toBe(base);
        expect(findingsSignature([...findings].reverse())).not.toBe(base);
        expect(findingsSignature([])).toBe("");
    });

    it("changes when what a finding shows changes", () => {
        const base = findingsSignature(findings);
        const first = findings[0]!;
        const variants = [
            { ...first, severity: first.severity === "critical" ? ("warning" as const) : ("critical" as const) },
            { ...first, summary: `${first.summary} (more)` },
            { ...first, startNs: first.startNs + 1 },
            { ...first, evidenceEventIds: [...first.evidenceEventIds, "another-event"] },
            { ...first, evidenceEventIds: ["other-first", ...first.evidenceEventIds.slice(1)] },
        ];
        for (const changed of variants) {
            expect(findingsSignature([changed, ...findings.slice(1)])).not.toBe(base);
        }
    });

    it("does not confuse field boundaries", () => {
        const first = findings[0]!;
        const a = findingsSignature([{ ...first, id: "x|y", summary: "z" }]);
        const b = findingsSignature([{ ...first, id: "x", summary: "y|z" }]);
        expect(a).not.toBe(b);
    });
});
