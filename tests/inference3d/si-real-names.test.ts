import { describe, expect, it } from "vitest";
import { validateEvent } from "../../src/protocol/validate";
import { buildEntityRows } from "../../src/inference3d/panelEntities";
import { derivePipeline } from "../../src/inference3d/derive";
import { at } from "../helpers";

const p = { name: "sonder-inference", node_id: "n1", instance_id: "i1", version: "test", role: "inference" };
const ev = (ms: number, type: string, attributes: Record<string, unknown>) => at(ms, type, { producer: p, attributes });

// Shapes from Sonder-Inference docs/TELEMETRY.md and src/backends/llamacpp/{graph,kv}_telemetry.
const layerTiming = (ms: number, layer_index: number, extra: Record<string, unknown> = {}) =>
    ev(ms, "backend.layer.timing", { backend: "llamacpp", eval_index: 1, sample_every_n: 1, layer_index, node_count: 12, backend_device: "Vulkan0", devices: ["Vulkan0"], op_count: 5, eval_kind: "decode", ...extra });
const opActivity = (ms: number, op_type: string, extra: Record<string, unknown> = {}) =>
    ev(ms, "backend.operator.activity", { backend: "llamacpp", eval_index: 1, sample_every_n: 1, op_type, op_id: 29, node_count: 64, total_eval_nodes: 900, backend_device: "Vulkan0", devices: [{ device: "Vulkan0", node_count: 64 }], eval_kind: "decode", ...extra });

describe("Sonder Inference real telemetry names", () => {
    it("populates layers, operators and physical KV from SI-shaped events", () => {
        const events = [
            ev(1, "kv.pool.configured", { scope: "physical", n_ctx: 4096, n_ctx_seq: 4096, n_seq: 1, kv_unified: true, type_k: "f16", type_v: "q8_0", bytes_per_token: 1000, bytes_per_token_source: "estimate", total_bytes: 4096000, device: "gpu" }),
            layerTiming(2, 0, { duration_ms: 1.5, timed_nodes: 12 }),
            layerTiming(3, 1),
            layerTiming(4, 1),
            opActivity(5, "MUL_MAT", { duration_ms: 4.25, timed_nodes: 64 }),
            opActivity(6, "ROPE"),
            ev(7, "kv.usage", { scope: "physical", cells_used: 1024, cells_total: 4096, bytes_used: 1024000, bytes_total: 4096000, occupancy: 0.25 }),
        ];
        for (const e of events) expect(validateEvent(e).ok).toBe(true);
        const m = derivePipeline(events);
        expect(m.hasLayers).toBe(true);
        expect(m.layers.map((l) => [l.layer, l.events, l.lastDurationMs])).toEqual([[0, 1, 1.5], [1, 2, null]]);
        expect(m.operators.map((o) => [o.operator, o.layer, o.events, o.totalDurationMs]).sort()).toEqual([["MUL_MAT", null, 1, 4.25], ["ROPE", null, 1, 0]]);
        expect(m.kvPools).toHaveLength(1);
        expect(m.kvPools[0]!.physical).toEqual({
            nCtx: 4096, typeK: "f16", typeV: "q8_0", bytesPerToken: 1000, device: "gpu",
            cellsUsed: 1024, cellsTotal: 4096, bytesUsed: 1024000, bytesTotal: 4096000, occupancy: 0.25,
        });
    });

    it("still accepts the legacy layer/operator names", () => {
        const events = [
            ev(1, "backend.layer.exited", { layer: 3, layer_count: 8, duration_ms: 2 }),
            ev(2, "backend.operator.completed", { operator: "attention", layer: 3, duration_ms: 1 }),
        ];
        const m = derivePipeline(events);
        expect(m.layers.map((l) => [l.layer, l.layerCount, l.lastDurationMs])).toEqual([[3, 8, 2]]);
        expect(m.operators.map((o) => [o.operator, o.layer])).toEqual([["attention", 3]]);
        expect(m.kvPools).toHaveLength(0);
    });
});

describe("KV readout", () => {
    it("shows physical KV in the KV pool entity measures", () => {
        const events = [
            ev(1, "kv.pool.configured", { n_ctx: 4096, type_k: "f16", type_v: "q8_0", bytes_per_token: 1000, total_bytes: 4096000, device: "gpu" }),
            ev(2, "kv.usage", { cells_used: 1024, cells_total: 4096, bytes_used: 1024000, bytes_total: 4096000, occupancy: 0.25 }),
        ];
        const model = derivePipeline(events);
        const row = [...buildEntityRows(model, events, () => "0s").values()].find((r) => r.kind === "KV pool");
        expect(row?.measures).toContain("physical 1024/4096 cells");
        expect(row?.measures).toContain("25% full");
        expect(row?.measures).toContain("K f16 / V q8_0");
    });
});
