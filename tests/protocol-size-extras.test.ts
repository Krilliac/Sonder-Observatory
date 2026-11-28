import { describe, expect, it } from "vitest";
import { estimateEventBytes } from "../src/protocol/size";
import { makeEvent } from "./helpers";

/** Report item 17: fields the schema allows must count toward the byte budget. */
describe("estimateEventBytes covers producer extras, stream and sampling", () => {
    const BIG = "z".repeat(100_000);
    const producer = { name: "p", version: "1", node_id: "n" };

    it("counts additional producer properties", () => {
        const e = makeEvent({ producer: { ...producer, extra_blob: BIG } });
        const plain = estimateEventBytes(makeEvent({ producer }));
        expect(estimateEventBytes(e) - plain).toBeGreaterThanOrEqual(100_000);
    });

    it("counts a producer stream name", () => {
        const e = makeEvent({ producer: { ...producer, stream: BIG } });
        const plain = estimateEventBytes(makeEvent({ producer }));
        expect(estimateEventBytes(e) - plain).toBeGreaterThanOrEqual(100_000);
    });

    it("counts additional sampling properties", () => {
        const e = makeEvent({ sampling: { level: "standard", note: BIG } });
        const noExtra = estimateEventBytes(makeEvent({ sampling: { level: "standard" } }));
        expect(estimateEventBytes(e) - noExtra).toBeGreaterThanOrEqual(100_000);
    });
});
