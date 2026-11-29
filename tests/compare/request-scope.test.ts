import { describe, expect, it } from "vitest";
import { requestFacts } from "../../src/compare/summary";
import { makeEvent } from "../helpers";

describe("request facts are scoped by stream", () => {
    const pa = { name: "inf", version: "1", node_id: "n1", instance_id: "inst-a" };
    const pb = { name: "inf", version: "1", node_id: "n2", instance_id: "inst-b" };
    const ev = (ms: number, type: string, producer: typeof pa, attributes: Record<string, unknown> = {}) =>
        makeEvent({ mono_ns: ms * 1_000_000, sequence: ms, event_id: `evt_${producer.instance_id}_${ms}`, event_type: type, request_id: "r1", producer, attributes });

    it("keeps two streams that reuse a request_id separate", () => {
        const facts = requestFacts([
            ev(0, "request.started", pa),
            ev(50, "request.started", pb),
            ev(100, "request.completed", pa, { ttft_ms: 10 }),
            ev(400, "request.completed", pb, { ttft_ms: 99 }),
        ]);
        expect(facts).toHaveLength(2);
        expect(facts.map((f) => f.ttftMs)).toEqual([10, 99]);
    });
});
