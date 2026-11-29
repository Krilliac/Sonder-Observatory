import { describe, expect, it } from "vitest";
import { alignUnits } from "../../src/compare/align";
import { analyzeSession, requestFacts } from "../../src/compare/summary";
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

describe("request unit alignment with a request_id reused across streams", () => {
    const prod = (node: string, instance: string) => ({ name: "inf", version: "1", node_id: node, instance_id: instance });
    const session = (tag: string, slowMs: number) => {
        const out = [];
        let seq = 0;
        for (const [node, offset] of [["n1", 0], ["n2", 1000]] as const) {
            const p = prod(node, `inst-${tag}-${node}`);
            const make = (ms: number, type: string) =>
                makeEvent({ mono_ns: (offset + ms) * 1_000_000, sequence: seq++, event_id: `evt_${tag}_${node}_${ms}`, event_type: type, request_id: "r1", producer: p, session_id: `sess_${tag}` });
            out.push(make(0, "request.started"), make(node === "n2" ? slowMs : 100, "request.completed"));
        }
        return out;
    };

    it("pairs each request by stream and loses no B unit", () => {
        const a = analyzeSession(session("a", 400));
        const b = analyzeSession(session("b", 900));
        expect(a.groups.request.units).toHaveLength(2);
        expect(new Set(a.groups.request.units.map((u) => u.key)).size).toBe(2);
        expect(a.groups.request.units.map((u) => u.label)).not.toEqual(["r1", "r1"]);
        const alignment = alignUnits(a.groups.request, b.groups.request);
        expect(alignment.matchedBy).toBe("id");
        expect(alignment.pairs).toHaveLength(2);
        expect(alignment.pairs.every((p) => p.status === "matched" && p.a!.key === p.b!.key)).toBe(true);
        expect(new Set(alignment.pairs.map((p) => p.b!.key)).size).toBe(2);
    });
});
