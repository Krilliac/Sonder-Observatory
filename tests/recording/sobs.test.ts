import { describe, expect, it } from "vitest";
import { buildManifest } from "../../src/recording/sobs";
import { at } from "../helpers";

describe("buildManifest completeness scoping", () => {
    const runtime = { name: "sonder-runtime", version: "1.0.0", node_id: "node-a", role: "runtime" };
    const inference = { name: "sonder-inference", version: "1.0.0", node_id: "node-a", role: "inference" };

    it("marks recording incomplete when two producers share a session_id and only one ends", () => {
        const manifest = buildManifest([
            at(1, "session.started", { session_id: "ses_shared", producer: runtime }),
            at(2, "session.created", { session_id: "ses_shared", producer: inference }),
            at(3, "session.ended", { session_id: "ses_shared", producer: runtime }),
        ]);

        expect(manifest.complete).toBe(false);
        expect(manifest.session_ids).toEqual(["ses_shared"]);
        expect(manifest.producers).toHaveLength(2);
    });

    it("marks recording complete when every producer with substantive events in a shared session_id ends", () => {
        const manifest = buildManifest([
            at(1, "session.started", { session_id: "ses_shared", producer: runtime }),
            at(2, "session.created", { session_id: "ses_shared", producer: inference }),
            at(3, "session.ended", { session_id: "ses_shared", producer: runtime }),
            at(4, "session.closed", { session_id: "ses_shared", producer: inference }),
        ]);

        expect(manifest.complete).toBe(true);
        expect(manifest.session_ids).toEqual(["ses_shared"]);
    });

    it("ignores telemetry-only housekeeping for a producer without hiding another producer's unended session", () => {
        const endedWithTelemetryOnlyPeer = buildManifest([
            at(1, "session.started", { session_id: "ses_shared", producer: runtime }),
            at(2, "telemetry.dropped", { session_id: "ses_shared", producer: inference, attributes: { dropped_events: 1 } }),
            at(3, "session.ended", { session_id: "ses_shared", producer: runtime }),
        ]);
        expect(endedWithTelemetryOnlyPeer.complete).toBe(true);

        const unendedWithEndedTelemetryPeer = buildManifest([
            at(1, "session.started", { session_id: "ses_shared", producer: runtime }),
            at(2, "telemetry.dropped", { session_id: "ses_shared", producer: inference, attributes: { dropped_events: 1 } }),
            at(3, "session.ended", { session_id: "ses_shared", producer: inference }),
        ]);
        expect(unendedWithEndedTelemetryPeer.complete).toBe(false);
    });

    it("does not collide when producer fields contain literal NUL delimiters", () => {
        const p1 = { name: "a", version: "1", node_id: "b\u0000c" };
        const p2 = { name: "a\u0000b", version: "1", node_id: "c" };
        const manifest = buildManifest([
            at(1, "session.started", { session_id: "ses_shared", producer: p1 }),
            at(2, "session.started", { session_id: "ses_shared", producer: p2 }),
            at(3, "session.ended", { session_id: "ses_shared", producer: p1 }),
        ]);

        expect(manifest.complete).toBe(false);
        expect(manifest.producers).toHaveLength(2);
    });
});
