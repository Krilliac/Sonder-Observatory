import { describe, expect, it } from "vitest";
import { derivePipeline, MAX_CHUNKS } from "../../src/inference3d/derive";
import { buildEntityRows } from "../../src/inference3d/panelEntities";
import { at } from "../helpers";

const producer = { name: "sonder-inference", node_id: "n1", instance_id: "i1", version: "test", role: "inference" };

describe("3D entity selection registry", () => {
    it("resolves evidence rows for every chunk kept in model.chunks, including chunks older than the last 20", () => {
        const events = [
            at(1, "request.started", { producer, request_id: "req-many", attributes: { kind: "chat" } }),
        ];
        for (let i = 0; i < MAX_CHUNKS; i += 1) {
            events.push(
                at(2 + i, "inference.token.generated", {
                    producer,
                    request_id: "req-many",
                    attributes: { index: i, unit: "chunk", bytes: 8, elapsed_ms: 2 },
                }),
            );
        }
        const model = derivePipeline(events);
        expect(model.chunks).toHaveLength(MAX_CHUNKS);

        const rows = buildEntityRows(model, events, () => "0s");
        const oldest = model.chunks[0]!;
        const middle = model.chunks[Math.floor(MAX_CHUNKS / 2)]!;
        const newest = model.chunks[MAX_CHUNKS - 1]!;

        expect(rows.get(oldest.id)).toMatchObject({
            id: oldest.id,
            kind: "output",
            label: "#0",
            where: "req-many",
            evidence: [oldest.eventId],
        });
        expect(rows.get(middle.id)?.evidence).toEqual([middle.eventId]);
        expect(rows.get(newest.id)?.evidence).toEqual([newest.eventId]);
    });

    it("includes both the latest token and the latest token with alternatives when stride skips candidates", () => {
        const events = [
            at(1, "request.started", { producer, request_id: "req-tok" }),
            at(2, "inference.token.generated", {
                producer,
                request_id: "req-tok",
                attributes: { index: 0, unit: "token", count: 1, token_id: 10, probability: 0.7 },
            }),
            at(3, "inference.sampling.candidates", {
                producer,
                request_id: "req-tok",
                attributes: { index: 0, sampled_token_id: 10, candidates: [{ token_id: 10, probability: 0.7 }] },
            }),
            at(4, "inference.token.generated", {
                producer,
                request_id: "req-tok",
                attributes: { index: 1, unit: "token", count: 1, token_id: 11, probability: 0.8 },
            }),
        ];
        const model = derivePipeline(events);
        expect(model.tokens).toHaveLength(2);

        const rows = buildEntityRows(model, events, () => "0s");
        expect(rows.get(model.tokens[0]!.id)).toMatchObject({
            kind: "token",
            label: "#0",
            where: "req-tok",
        });
        expect(rows.get(model.tokens[1]!.id)).toMatchObject({
            kind: "token",
            label: "#1",
            where: "req-tok",
        });
    });
});
