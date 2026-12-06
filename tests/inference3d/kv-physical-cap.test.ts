import { describe, expect, it } from "vitest";
import { derivePipeline, MAX_KV_PHYSICAL } from "../../src/inference3d/derive";
import { buildEntityRows } from "../../src/inference3d/panelEntities";
import { renderPipelineSummary } from "../../src/inference3d/panelViews";
import { at } from "../helpers";

const producer = {
    name: "sonder-inference",
    node_id: "n1",
    instance_id: "i1",
    version: "test",
    role: "inference",
};

describe("L06-2D: bounded kvPools.physical growth and panel overflow count", () => {
    it("caps kvPools.physical across thousands of distinct non-numeric model_ids and shows the overflow count in the panel", () => {
        const totalModels = 8_000;
        const events = Array.from({ length: totalModels }, (_, i) =>
            at(i + 1, "kv.usage", {
                producer,
                attributes: {
                    scope: "physical",
                    model_id: `hostile-model-${i}`,
                    model: `m-${i}.gguf`,
                    cells_used: 16,
                    cells_total: 256,
                    bytes_used: 1024,
                    bytes_total: 16384,
                    occupancy: 0.25,
                },
            }),
        );

        const started = performance.now();
        const model = derivePipeline(events);
        const elapsedMs = performance.now() - started;

        expect(model.kvPools).toHaveLength(1);
        const pool = model.kvPools[0]!;
        expect(pool.physical).toHaveLength(MAX_KV_PHYSICAL);
        const expectedOmitted = totalModels - MAX_KV_PHYSICAL;
        expect(pool.omittedPhysical).toBe(expectedOmitted);
        // Most recent distinct model_id remains present; 8,000 events complete in bounded linear time (previously >2s).
        expect(pool.physical.some((p) => p.modelId === `hostile-model-${totalModels - 1}`)).toBe(true);
        expect(elapsedMs).toBeLessThan(500);

        const row = [...buildEntityRows(model, events, () => "0s").values()].find((r) => r.kind === "KV pool")!;
        expect(row.measures).toContain(`${expectedOmitted} more physical model(s) not shown`);

        const summary = { textContent: "" };
        const canvas = { setAttribute() {} };
        renderPipelineSummary(summary as unknown as HTMLElement, canvas as unknown as HTMLCanvasElement, model);
        expect(summary.textContent).toContain(`${expectedOmitted} physical model(s) not shown`);
    });
});
