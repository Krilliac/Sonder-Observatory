import { describe, expect, it } from "vitest";
import { latencyByProducer } from "../../src/query/latencyMetrics";
import { reuseMetrics, type ReuseSpanLike } from "../../src/query/reuseMetrics";
import { cloneCounters, newCounters, stepCounters } from "../../src/query/sessionCounters";
import { makeEvent } from "../helpers";

describe("Q-12: name-keyed records tolerate a __proto__ name", () => {
    it("latencyByProducer keeps a producer named __proto__ as an own key", () => {
        const out = latencyByProducer([{ producer: "__proto__", startNs: 0, endNs: 5_000_000 }]);
        expect(Object.keys(out)).toEqual(["__proto__"]);
        expect(Object.getOwnPropertyDescriptor(out, "__proto__")?.value).toMatchObject({ count: 1, maxMs: 5 });
    });

    it("reuseMetrics keeps model and session names of __proto__ as own keys", () => {
        const span = {
            outcome: "completed",
            sessionId: "__proto__",
            model: "__proto__",
            promptCache: { promptTokens: 10, cachedTokens: 5, evaluatedTokens: 5, source: "usage", hitRatio: 0.5, eventId: "e1" },
            speculation: { draftTokens: 4, acceptedTokens: 2, source: "usage", acceptanceRate: 0.5, eventId: "e2" },
        } as unknown as ReuseSpanLike;
        const m = reuseMetrics([span]);
        for (const rec of [m.promptCache.byModel, m.promptCache.bySession, m.speculation.byModel, m.speculation.bySession]) {
            expect(Object.keys(rec)).toEqual(["__proto__"]);
            expect(Object.getOwnPropertyDescriptor(rec, "__proto__")?.value).toMatchObject({ requests: 1 });
        }
    });
});

describe("Q-11: agent.failed is terminal in stepCounters", () => {
    const ev = (event_type: string, agent_id: string) => makeEvent({ event_type, agent_id });

    it("removes a failed agent from the active set", () => {
        const c = newCounters();
        stepCounters(c, ev("agent.spawned", "a1"));
        stepCounters(c, ev("agent.started", "a1"));
        expect(c.activeAgents.has("a1")).toBe(true);
        stepCounters(c, ev("agent.failed", "a1"));
        expect(c.activeAgents.has("a1")).toBe(false);
        expect(c.agentsCompleted).toBe(0);
        expect(cloneCounters(c).activeAgents.size).toBe(0);
    });

    it("leaves other active agents alone", () => {
        const c = newCounters();
        stepCounters(c, ev("agent.spawned", "a1"));
        stepCounters(c, ev("agent.spawned", "a2"));
        stepCounters(c, ev("agent.failed", "a1"));
        expect([...c.activeAgents]).toEqual(["a2"]);
    });
});
