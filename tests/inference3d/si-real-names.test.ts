import { describe, expect, it } from "vitest";
import { validateEvent } from "../../src/protocol/validate";
import { buildEntityRows } from "../../src/inference3d/panelEntities";
import { fmtBytes } from "../../src/inference3d/panelViews";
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
        expect(m.operators.map((o) => [o.operator, o.layer, o.events, o.totalDurationMs]).sort()).toEqual([["MUL_MAT", null, 1, 4.25], ["ROPE", null, 1, null]]);
        expect(m.kvPools).toHaveLength(1);
        expect(m.kvPools[0]!.physical).toEqual([{
            modelId: "-", model: null, evictions: 0, evictedTokens: 0, evictedBytes: 0, lastEvictReason: null,
            shifts: 0, shiftedTokens: 0, shiftedBytes: 0, sequences: null,
            nCtx: 4096, typeK: "f16", typeV: "q8_0", bytesPerToken: 1000, device: "gpu",
            cellsUsed: 1024, cellsTotal: 4096, bytesUsed: 1024000, bytesTotal: 4096000, occupancy: 0.25,
        }]);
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

    it("keeps untimed operator duration null and renders timing unavailable in entity rows", () => {
        const events = [
            opActivity(1, "ROPE"),
            opActivity(2, "MUL_MAT", { duration_ms: 1.5, timed_nodes: 16 }),
            opActivity(3, "MUL_MAT", { duration_ms: 2.25, timed_nodes: 16 }),
        ];
        const m = derivePipeline(events);
        const rows = [...buildEntityRows(m, events, () => "0s").values()].filter((r) => r.kind === "operator");
        const rope = rows.find((r) => r.label === "ROPE")!;
        const mulMat = rows.find((r) => r.label === "MUL_MAT")!;
        expect(m.operators.find((o) => o.operator === "ROPE")?.totalDurationMs).toBeNull();
        expect(rope.measures).toBe("1 events · timing unavailable");
        expect(mulMat.measures).toBe("2 events · 3.75 ms total");
    });

    it("guides non-layer_telemetry backends to llamacpp at deep", () => {
        const events = [
            ev(1, "backend.registered", { backend: "ollama", capabilities: ["streaming"] }),
            ev(2, "session.created", { model: "qwen", backend: "ollama" }),
            opActivity(3, "MUL_MAT", { duration_ms: 2 }),
        ];
        const m = derivePipeline(events);
        expect(m.operators[0]).toMatchObject({ operator: "MUL_MAT", layer: null, totalDurationMs: 2 });
        const layerPanel = m.capabilities[0]!.panels.find((x) => x.panel === "layers")!;
        expect(layerPanel.status).toBe("unavailable");
        expect(layerPanel.reason).not.toContain("no Sonder Inference backend advertises it yet");
        expect(layerPanel.reason).toContain("llamacpp");
        expect(layerPanel.reason).toContain("--telemetry-level deep");
    });
});

const kvRow = (events: ReturnType<typeof ev>[]) => [...buildEntityRows(derivePipeline(events), events, () => "0s").values()].find((r) => r.kind === "KV pool");

describe("KV readout", () => {
    it("shows physical KV in the KV pool entity measures, with the UTF-8 middle-dot separator", () => {
        const events = [
            ev(1, "kv.pool.configured", { n_ctx: 4096, type_k: "f16", type_v: "q8_0", bytes_per_token: 1000, total_bytes: 4096000, device: "gpu" }),
            ev(2, "kv.usage", { cells_used: 1024, cells_total: 4096, bytes_used: 1024000, bytes_total: 4096000, occupancy: 0.25 }),
        ];
        const row = kvRow(events);
        expect(row?.measures).toContain(" · physical 1024/4096 cells, 25% full, ");
        expect(row?.measures).toContain("K f16 / V q8_0, gpu");
        expect(row?.measures).toContain(fmtBytes(1024000) + " of " + fmtBytes(4096000));
        expect(row?.measures).not.toContain("\ufffd");
        expect([...(row?.measures ?? "")].filter((c) => c.charCodeAt(0) > 0x7f && c !== "\u00b7")).toEqual([]);
    });

    it("keeps physical KV separate per model_id and labels each", () => {
        const events = [
            ev(1, "kv.pool.configured", { model_id: 1, model: "chat.gguf", n_ctx: 8192, type_k: "f16", type_v: "f16", total_bytes: 800, bytes_per_token: 1, device: "gpu" }),
            ev(2, "kv.pool.configured", { model_id: 2, model: "embed.gguf", n_ctx: 512, type_k: "q8_0", type_v: "q8_0", total_bytes: 50, bytes_per_token: 1, device: "cpu" }),
            ev(3, "kv.usage", { model_id: 1, cells_used: 100, cells_total: 8192, bytes_used: 100, bytes_total: 800, occupancy: 0.5 }),
            ev(4, "kv.usage", { model_id: 2, cells_used: 5, cells_total: 512, bytes_used: 5, bytes_total: 50, occupancy: 0.1 }),
        ];
        const pool = derivePipeline(events).kvPools[0]!;
        expect(pool.physical.map((p) => [p.modelId, p.model, p.cellsUsed, p.cellsTotal, p.occupancy, p.typeK, p.device])).toEqual([
            ["1", "chat.gguf", 100, 8192, 0.5, "f16", "gpu"],
            ["2", "embed.gguf", 5, 512, 0.1, "q8_0", "cpu"],
        ]);
        const text = kvRow(events)!.measures;
        expect(text).toContain("model chat.gguf: physical 100/8192 cells, 50% full");
        expect(text).toContain("model embed.gguf: physical 5/512 cells, 10% full");
    });

    it("accepts kv.usage before kv.pool.configured", () => {
        const events = [ev(1, "kv.usage", { cells_used: 3, cells_total: 10, bytes_used: 0, bytes_total: 0, occupancy: 0.3 })];
        const phys = derivePipeline(events).kvPools[0]!.physical[0]!;
        expect([phys.cellsUsed, phys.nCtx, phys.typeK, phys.occupancy]).toEqual([3, null, null, 0.3]);
        expect(kvRow(events)!.measures).toContain("physical 3/10 cells, 30% full");
    });

    it("omits the bytes part when bytes_total is 0", () => {
        const events = [ev(1, "kv.usage", { cells_used: 3, cells_total: 10, bytes_used: 0, bytes_total: 0, occupancy: 0.3 })];
        const measures = kvRow(events)!.measures;
        expect(measures).not.toContain(" of ");
        expect(measures).not.toContain(fmtBytes(0));
    });

    it("ignores non-number and non-string values", () => {
        const events = [
            ev(1, "kv.usage", { cells_used: "many", cells_total: null, bytes_used: {}, bytes_total: [], occupancy: "0.5" }),
            ev(2, "kv.pool.configured", { n_ctx: "big", type_k: 7, device: false }),
        ];
        const phys = derivePipeline(events).kvPools[0]!.physical[0]!;
        expect([phys.cellsUsed, phys.cellsTotal, phys.bytesUsed, phys.bytesTotal, phys.occupancy, phys.nCtx, phys.typeK, phys.device]).toEqual([null, null, null, null, null, null, null, null]);
        expect(kvRow(events)!.measures).not.toContain("physical");
    });

    it("clears the stale gauge when kv.pool.configured repeats for the same model", () => {
        const events = [
            ev(1, "kv.pool.configured", { model_id: 1, n_ctx: 4096, total_bytes: 4000, type_k: "f16" }),
            ev(2, "kv.usage", { model_id: 1, cells_used: 900, cells_total: 4096, bytes_used: 900, bytes_total: 4000, occupancy: 0.9 }),
            ev(3, "kv.pool.configured", { model_id: 1, n_ctx: 2048, total_bytes: 2000, type_k: "q8_0" }),
        ];
        const phys = derivePipeline(events).kvPools[0]!.physical[0]!;
        expect([phys.cellsUsed, phys.cellsTotal, phys.bytesUsed, phys.occupancy]).toEqual([null, null, null, null]);
        expect([phys.nCtx, phys.typeK, phys.bytesTotal]).toEqual([2048, "q8_0", 2000]);
        expect(kvRow(events)!.measures).not.toContain("90%");
    });

    it("counts physical kv.evicted per model and logical kv.evicted separately", () => {
        const events = [
            ev(1, "kv.evicted", { scope: "physical", model_id: 1, seq_id: 0, tokens: 100, bytes: 4000, reason: "idle_lru" }),
            ev(2, "kv.evicted", { scope: "physical", model_id: 1, seq_id: 1, tokens: 50, bytes: 2000, reason: "prefix_trim" }),
            ev(3, "kv.evicted", { scope: "physical", model_id: 2, seq_id: 0, tokens: 7, bytes: 7, reason: "slot_reset" }),
            ev(4, "kv.evicted", { blocks: 2, trigger_scheduler_request_id: 1, total_evictions: 5 }),
        ];
        for (const e of events) expect(validateEvent(e).ok).toBe(true);
        const pool = derivePipeline(events).kvPools[0]!;
        expect(pool.physical.map((p) => [p.modelId, p.evictions, p.evictedTokens, p.evictedBytes, p.lastEvictReason])).toEqual([
            ["1", 2, 150, 6000, "prefix_trim"],
            ["2", 1, 7, 7, "slot_reset"],
        ]);
        expect(pool.logicalEvictions).toBe(5);
        const text = kvRow(events)!.measures;
        expect(text).toContain("2 evictions (150 tokens, " + fmtBytes(6000) + ", last prefix_trim)");
        expect(text).toContain("5 logical evictions");
    });

    it("accumulates physical kv.shifted counts, discarded tokens, and discarded bytes per model", () => {
        const events = [
            ev(1, "kv.shifted", { scope: "physical", model_id: 1, seq_id: 0, tokens_discarded: 100, bytes_discarded: 4000 }),
            ev(2, "kv.shifted", { scope: "physical", model_id: 1, seq_id: 0, tokens_discarded: 25, bytes_discarded: 1000 }),
            ev(3, "kv.shifted", { scope: "physical", model_id: 2, seq_id: 0, tokens_discarded: 10, bytes_discarded: 400 }),
        ];
        for (const e of events) expect(validateEvent(e).ok).toBe(true);
        const pool = derivePipeline(events).kvPools[0]!;
        expect(pool.physical.map((p) => [p.modelId, p.shifts, p.shiftedTokens, p.shiftedBytes])).toEqual([
            ["1", 2, 125, 5000],
            ["2", 1, 10, 400],
        ]);
        const text = kvRow(events)!.measures;
        expect(text).toContain("2 shifts (125 tokens discarded, " + fmtBytes(5000) + ")");
    });

    it("drops physical KV of an unloaded model by model name", () => {
        const events = [
            ev(1, "kv.pool.configured", { model_id: 1, model: "chat.gguf", n_ctx: 8192 }),
            ev(2, "kv.pool.configured", { model_id: 2, model: "embed.gguf", n_ctx: 512 }),
            ev(3, "model.unload", { backend: "llamacpp", model: "chat.gguf", outstanding_references: 0 }),
        ];
        const phys = derivePipeline(events).kvPools[0]!.physical;
        expect(phys.map((p) => p.model)).toEqual(["embed.gguf"]);
    });

    it("replaces an earlier entry when a reload gets a new model_id, and ignores stale stragglers", () => {
        const events = [
            ev(1, "kv.pool.configured", { model_id: 3, model: "chat.gguf", n_ctx: 4096, type_k: "f16" }),
            ev(2, "kv.usage", { model_id: 3, model: "chat.gguf", cells_used: 900, cells_total: 4096, occupancy: 0.9 }),
            ev(3, "kv.pool.configured", { model_id: 10, model: "chat.gguf", n_ctx: 2048, type_k: "q8_0" }),
            ev(4, "kv.usage", { model_id: 3, model: "chat.gguf", cells_used: 901, cells_total: 4096, occupancy: 0.91 }),
        ];
        const phys = derivePipeline(events).kvPools[0]!.physical;
        expect(phys.map((p) => [p.modelId, p.nCtx, p.typeK, p.occupancy])).toEqual([["10", 2048, "q8_0", null]]);
    });

    it("sorts physical entries by numeric model_id with non-numeric ids last", () => {
        const events = [
            ev(1, "kv.usage", { model_id: 10, model: "c", cells_used: 1, cells_total: 2, occupancy: 0.5 }),
            ev(2, "kv.usage", { model_id: "abc", model: "d", cells_used: 1, cells_total: 2, occupancy: 0.5 }),
            ev(3, "kv.usage", { model_id: 9, model: "b", cells_used: 1, cells_total: 2, occupancy: 0.5 }),
            ev(4, "kv.usage", { cells_used: 1, cells_total: 2, occupancy: 0.5 }),
        ];
        expect(derivePipeline(events).kvPools[0]!.physical.map((p) => p.modelId)).toEqual(["9", "10", "-", "abc"]);
    });

    it("labels physical-only, logical-only, and mixed KV streams accurately in Capabilities", () => {
        const kvPanelReason = (events: ReturnType<typeof ev>[]) => {
            const m = derivePipeline(events);
            const kvPanel = m.capabilities[0]!.panels.find((x) => x.panel === "kv")!;
            expect(kvPanel.status).toBe("available");
            return kvPanel.reason;
        };

        const physicalOnly = kvPanelReason([
            ev(1, "kv.pool.configured", { scope: "physical", n_ctx: 4096, total_bytes: 4096000 }),
            ev(2, "kv.usage", { scope: "physical", cells_used: 512, cells_total: 4096, bytes_used: 512000, bytes_total: 4096000, occupancy: 0.125 }),
        ]);
        expect(physicalOnly).not.toContain("logical blocks, not device memory");
        expect(physicalOnly).toContain("physical backend KV");
        expect(physicalOnly).not.toContain("logical blocks");

        const logicalOnly = kvPanelReason([
            ev(1, "kv.allocated", { blocks: 16 }),
        ]);
        expect(logicalOnly).toContain("logical blocks, not device memory");

        const mixed = kvPanelReason([
            ev(1, "kv.pool.configured", { scope: "physical", n_ctx: 4096, total_bytes: 4096000 }),
            ev(2, "kv.usage", { scope: "physical", cells_used: 512, cells_total: 4096, occupancy: 0.125 }),
            ev(3, "kv.allocated", { blocks: 16 }),
        ]);
        expect(mixed).not.toContain("not device memory");
        expect(mixed).toContain("1 logical event(s)");
        expect(mixed).toContain("2 physical");
    });
});
