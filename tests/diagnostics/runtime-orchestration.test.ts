import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runDiagnostics, type Finding, type FindingKind } from "../../src/diagnostics/index";
import type { ObservatoryEvent } from "../../src/protocol/events";
import { validateEvent } from "../../src/protocol/validate";
import { allDiagnostics, deriveTopology } from "../../src/topology/derive";

/**
 * Wire lines captured from Sonder-Runtime's real exporter (ObservatoryProducer
 * behind RedactingTelemetrySink, fed by RuntimeTelemetry, the tool loop and
 * EventSinkTelemetryBridge). Scenario: one turn with three same-provider
 * retries, one turn repeating an identical tool call, one turn that compacts
 * its context after an overflow, and five delegated children (two on the same
 * work and still active; three that complete, fail and are cancelled).
 */
const root = fileURLToPath(new URL("../..", import.meta.url));
const lines = readFileSync(join(root, "tests/fixtures/sonder-runtime-orchestration.ndjson"), "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0);

function load(): ObservatoryEvent[] {
    return lines.map((l) => {
        const value: unknown = JSON.parse(l);
        const result = validateEvent(value);
        expect(result.ok, l).toBe(true);
        return value as ObservatoryEvent;
    });
}

function ofKind(findings: Finding[], kind: FindingKind): Finding[] {
    return findings.filter((f) => f.kind === kind);
}

describe("runtime orchestration events feed the detectors and topology", () => {
    const events = load();
    const findings = runDiagnostics(events);

    it("every captured line validates against the v1 envelope", () => {
        expect(events.length).toBe(lines.length);
        const types = new Set(events.map((e) => e.event_type));
        for (const t of [
            "retry.scheduled",
            "guard.no_progress",
            "context.compaction.started",
            "context.compaction.completed",
            "agent.spawned",
            "agent.completed",
            "agent.failed",
            "agent.cancelled",
        ]) {
            expect(types.has(t), t).toBe(true);
        }
    });

    it("retry-storm fires on the runtime's retry.scheduled events", () => {
        const storms = ofKind(findings, "retry-storm");
        expect(storms).toHaveLength(1);
        expect(storms[0]!.facts).toMatchObject({ retries: 3, targets: "req-retry" });
    });

    it("no-progress restates the runtime's guard.no_progress", () => {
        const loops = ofKind(findings, "no-progress-loop");
        expect(loops).toHaveLength(1);
        expect(loops[0]!.provenance).toBe("producer-reported");
    });

    it("compaction pairs the runtime's started/completed by compaction_id and reports the characters saved", () => {
        const found = ofKind(findings, "compaction");
        expect(found).toHaveLength(1);
        expect(found[0]!.severity).toBe("info");
        expect(found[0]!.evidenceEventIds).toHaveLength(2);
        expect(found[0]!.facts.chars_saved).toBeGreaterThan(0);
        expect(found[0]!.summary).toContain("chars saved");
    });

    it("duplicate-worker fires for two children with the same task_hash and not for distinct work", () => {
        const dups = ofKind(findings, "duplicate-worker");
        expect(dups).toHaveLength(1);
        expect(dups[0]!.summary).toContain("child-1");
        expect(dups[0]!.summary).toContain("child-2");
        expect(dups[0]!.summary).not.toContain("child-3");
    });

    it("topology draws the delegated children with parent edges and terminal statuses", () => {
        const g = deriveTopology(events);
        const byId = new Map(g.nodes.map((n) => [n.id, n]));
        for (const child of ["child-1", "child-2", "child-3", "child-4", "child-5"]) {
            expect(byId.has(`agent:${child}`), child).toBe(true);
            expect(g.edges.some((e) => e.kind === "delegation" && e.source === "agent:root-1" && e.target === `agent:${child}`), child).toBe(true);
        }
        expect(byId.get("agent:child-1")!.role).toBe("editor");
        expect(byId.get("agent:child-3")!.status).toBe("completed");
        expect(byId.get("agent:child-4")!.status).toBe("failed");
        expect(byId.get("agent:child-5")!.status).toBe("cancelled");
        expect(allDiagnostics(g).some((d) => d.kind === "failure")).toBe(true);
    });
});
