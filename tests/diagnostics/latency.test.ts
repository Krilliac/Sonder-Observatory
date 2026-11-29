import { describe, expect, it } from "vitest";
import { syntheticStream } from "../../src/diagnostics/fixtures";
import { assertEvidence, detect, getCase } from "./helpers";

describe("latency-outlier detector", () => {
    it("flags the slow request against the rolling p95", () => {
        const c = getCase("latency-outlier", "positive");
        const f = detect("latency-outlier", c.events);
        assertEvidence(f, c.events);
        expect(f).toHaveLength(1);
        expect(f[0]!.facts).toMatchObject({ request_id: "req_7", duration_ms: 3200, baseline_p95_ms: 420, baseline_requests: 7, outcome: "completed" });
        expect(f[0]!.severity).toBe("critical");
    });

    it("minBaseline and factor are configurable", () => {
        const c = getCase("latency-outlier", "positive");
        expect(detect("latency-outlier", c.events, { latency: { minBaseline: 10 } })).toEqual([]);
        expect(detect("latency-outlier", c.events, { latency: { factor: 5 } })[0]!.severity).toBe("warning");
    });

    it("cancelled and unfinished requests are excluded; failed requests are evaluated", () => {
        const e = syntheticStream("lat_misc");
        const events = [];
        for (let i = 0; i < 5; i++) {
            events.push(e(i * 1000, "request.started", {}, { request_id: `r${i}` }), e(i * 1000 + 100, "request.completed", {}, { request_id: `r${i}` }));
        }
        events.push(e(6000, "request.started", {}, { request_id: "cx" }), e(16000, "request.cancelled", {}, { request_id: "cx" }));
        events.push(e(17000, "request.started", {}, { request_id: "open" }));
        events.push(e(18000, "request.started", {}, { request_id: "bad" }), e(19000, "request.failed", {}, { request_id: "bad" }));
        const f = detect("latency-outlier", events);
        expect(f).toHaveLength(1);
        expect(f[0]!.facts.outcome).toBe("failed");
    });

    it("negative case: no findings", () => {
        expect(detect("latency-outlier", getCase("latency-outlier", "negative").events)).toEqual([]);
    });

    it("scopes request_id tracking per producer stream so one producer cancelling does not clear another", () => {
        const e = syntheticStream("lat_multi");
        const infA = { name: "sonder-inference", version: "1", node_id: "n1", instance_id: "tel-a" };
        const infB = { name: "sonder-inference", version: "1", node_id: "n2", instance_id: "tel-b" };
        const events = [];
        for (let i = 0; i < 5; i += 1) {
            events.push(
                e(i * 1000, "request.started", {}, { request_id: `r${i}`, producer: infA }),
                e(i * 1000 + 100, "request.completed", {}, { request_id: `r${i}`, producer: infA }),
            );
        }
        // Producer A starts shared-id; Producer B starts & cancels the same request_id; Producer A finishes slow.
        events.push(
            e(6000, "request.started", {}, { request_id: "shared-id", producer: infA }),
            e(6010, "request.started", {}, { request_id: "shared-id", producer: infB }),
            e(6020, "request.cancelled", {}, { request_id: "shared-id", producer: infB }),
            e(9000, "request.completed", {}, { request_id: "shared-id", producer: infA }),
        );
        const f = detect("latency-outlier", events);
        expect(f).toHaveLength(1);
        expect(f[0]!.facts.request_id).toBe("shared-id");
        expect(f[0]!.facts.duration_ms).toBe(3000);
    });
});

describe("latency baseline per producer and request kind", () => {
    it("flags only the real outlier in a mixed embed and chat stream", () => {
        const e = syntheticStream("lat_mixed");
        const events: ReturnType<typeof e>[] = [];
        let t = 0;
        const span = (id: string, dur: number, kind: string) => {
            events.push(e(t, "request.started", { kind }, { request_id: id }), e(t + dur, "request.completed", { kind }, { request_id: id }));
            t += dur + 10;
        };
        for (let i = 0; i < 6; i += 1) {
            span(`emb${i}`, 20, "embed");
        }
        for (let i = 0; i < 6; i += 1) {
            span(`chat${i}`, 600, "chat");
        }
        span("chat_slow", 5000, "chat");
        const f = detect("latency-outlier", events);
        expect(f.map((x) => x.facts.request_id)).toEqual(["chat_slow"]);
        expect(f[0]!.facts.baseline_p95_ms).toBe(600);
    });

    it("keeps separate baselines per producer stream", () => {
        const e = syntheticStream("lat_prod");
        const pa = { name: "inf", version: "1", node_id: "n1", instance_id: "a" };
        const pb = { name: "inf", version: "1", node_id: "n2", instance_id: "b" };
        const events: ReturnType<typeof e>[] = [];
        let t = 0;
        const span = (id: string, dur: number, producer: typeof pa) => {
            events.push(e(t, "request.started", {}, { request_id: id, producer }), e(t + dur, "request.completed", {}, { request_id: id, producer }));
            t += dur + 10;
        };
        for (let i = 0; i < 6; i += 1) {
            span(`a${i}`, 50, pa);
        }
        for (let i = 0; i < 6; i += 1) {
            span(`b${i}`, 700, pb);
        }
        expect(detect("latency-outlier", events)).toEqual([]);
    });

    it("takes the kind from the queued or completed event when the start event lacks it", () => {
        const e = syntheticStream("lat_kindfb");
        const events: ReturnType<typeof e>[] = [];
        let t = 0;
        const span = (id: string, dur: number, kind: string, where: "queued" | "completed") => {
            if (where === "queued") {
                events.push(e(t, "request.queued", { kind }, { request_id: id }));
            }
            events.push(e(t, "request.started", {}, { request_id: id }), e(t + dur, "request.completed", where === "completed" ? { kind } : {}, { request_id: id }));
            t += dur + 10;
        };
        for (let i = 0; i < 6; i += 1) {
            span(`emb${i}`, 20, "embed", "queued");
        }
        for (let i = 0; i < 6; i += 1) {
            span(`chat${i}`, 600, "chat", "completed");
        }
        span("chat_slow", 5000, "chat", "completed");
        const f = detect("latency-outlier", events);
        expect(f.map((x) => x.facts.request_id)).toEqual(["chat_slow"]);
        expect(f[0]!.facts.baseline_p95_ms).toBe(600);
    });

    it("takes the kind from the completed event when a start event exists without one", () => {
        // Every span carries its kind only on request.completed, so a detector that
        // reads the start event alone puts both kinds in one "" group and judges the
        // first chat against the fast batch baseline.
        const e = syntheticStream("lat_kindcompleted");
        const events: ReturnType<typeof e>[] = [];
        let t = 0;
        const span = (id: string, dur: number, kind: string) => {
            events.push(e(t, "request.started", {}, { request_id: id }), e(t + dur, "request.completed", { kind }, { request_id: id }));
            t += dur + 10;
        };
        for (let i = 0; i < 6; i += 1) {
            span(`batch${i}`, 20, "batch");
        }
        for (let i = 0; i < 6; i += 1) {
            span(`chat${i}`, 600, "chat");
        }
        span("chat_slow", 5000, "chat");
        const f = detect("latency-outlier", events);
        expect(f.map((x) => x.facts.request_id)).toEqual(["chat_slow"]);
        expect(f[0]!.facts.baseline_p95_ms).toBe(600);
    });
});
