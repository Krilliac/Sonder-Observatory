import { describe, expect, it } from "vitest";
import type { ObservatoryEvent } from "../../src/protocol/events";
import { validateEvent } from "../../src/protocol/validate";
import { buildXrayView, fmtBytes, residencyTone, XRAY_HISTORY } from "../../src/xray/model";
import { at } from "../helpers";

const producer = { name: "sonder-xray", version: "0.1.0", node_id: "host", instance_id: "xr-0123456789ab", role: "system", synthetic: false };

function xr(ms: number, type: string, attributes: Record<string, unknown>, extra: Partial<ObservatoryEvent> = {}): ObservatoryEvent {
    return at(ms, type, { producer: { ...producer }, attributes: attributes as ObservatoryEvent["attributes"], ...extra });
}

function residency(ms: number, layers: number[], extra: Record<string, unknown> = {}): ObservatoryEvent {
    return xr(
        ms,
        "xray.residency.sample",
        {
            model: "qwen",
            model_file: "qwen.gguf",
            total_bytes: 4 * 1024 ** 3,
            resident_bytes: 1024 ** 3,
            resident_ratio: 0.25,
            large_page_bytes: 0,
            locked_bytes: 0,
            shared_bytes: 0,
            numa: [{ node: 0, bytes: 1024 ** 3 }],
            groups: { ffn: 0.2, attn: 0.4 },
            layer_count: layers.length,
            layer_bucket: 1,
            layers,
            ...extra,
        },
        { model_instance_id: "mi-1", producer: { ...producer, stream: "samples" } },
    );
}

describe("X-ray read model", () => {
    it("is absent without xray events", () => {
        const view = buildXrayView([at(1, "request.started")]);
        expect(view.present).toBe(false);
        expect(view.models).toEqual([]);
    });

    it("X-ray envelopes validate as Observatory events (role system, samples stream)", () => {
        const e = residency(5, [1, 0.5, 0]);
        expect(validateEvent(e).ok).toBe(true);
    });

    it("builds models, processes, GPU and history from events in order", () => {
        const events = [
            xr(1, "xray.attached", { pid: 4242, process_name: "sonder-infer.exe", platform: "windows", page_size: 4096 }),
            xr(2, "xray.model.mapped", { model: "qwen", model_file: "qwen.gguf", architecture: "qwen2", layer_count: 3, file_bytes: 4 * 1024 ** 3, si_model: "qwen-coder" }, { model_instance_id: "mi-1" }),
            residency(3, [1, 0.5, 0]),
            residency(4, [1, 1, 0.1]),
            xr(5, "xray.process.sample", { pid: 4242, page_faults: 120, working_set_bytes: 2 * 1024 ** 3, peak_working_set_bytes: 3 * 1024 ** 3, private_bytes: 512 * 1024 ** 2 }),
            xr(6, "xray.gpu.sample", {
                pid: 4242,
                adapters: [{ luid: "0x00000000_0x0000C3F2", name: "RTX", dedicated_total_bytes: 16 * 1024 ** 3, process_dedicated_bytes: 6 * 1024 ** 3, process_shared_bytes: 100 }],
                engines: [
                    { luid: "0x00000000_0x0000C3F2", engine: "Compute", utilization: 87.5 },
                    { luid: "other", engine: "3D", utilization: 5 },
                ],
            }),
            xr(7, "xray.faults.sample", { model: "qwen", model_file: "qwen.gguf", hard_faults: 2, layers_total: [0, 5, 9], hard_faults_total: 14, hard_fault_bytes_total: 57344 }),
            xr(8, "xray.tensors.changed", { model: "qwen", model_file: "qwen.gguf", changes: [{ tensor: "blk.1.ffn_up.weight", from: 0.5, to: 1 }] }),
        ];
        const view = buildXrayView(events);
        expect(view.present).toBe(true);
        expect(view.processes).toHaveLength(1);
        const p = view.processes[0]!;
        expect(p.pid).toBe(4242);
        expect(p.processName).toBe("sonder-infer.exe");
        expect(p.workingSet).toBe(2 * 1024 ** 3);
        expect(p.gpu).toHaveLength(1);
        expect(p.gpu[0]!.engines).toEqual([{ engine: "Compute", utilization: 87.5 }]);
        expect(view.models).toHaveLength(1);
        const m = view.models[0]!;
        expect(m.siModel).toBe("qwen-coder");
        expect(m.modelInstanceId).toBe("mi-1");
        expect(m.architecture).toBe("qwen2");
        expect(m.history.map((s) => s.layers)).toEqual([
            [1, 0.5, 0],
            [1, 1, 0.1],
        ]);
        expect(m.groups.map((g) => g.name)).toEqual(["attn", "ffn"]);
        expect(m.faultLayers).toEqual([0, 5, 9]);
        expect(m.faultsTotal).toBe(14);
        expect(view.changes).toEqual([{ eventId: events[7]!.event_id, model: "qwen", tensor: "blk.1.ffn_up.weight", from: 0.5, to: 1 }]);
        expect(view.changeEvents.get(events[7]!.event_id)).toBe(events[7]);
    });

    it("keeps a bounded history and clamps ratios", () => {
        const events: ObservatoryEvent[] = [];
        for (let i = 0; i < XRAY_HISTORY + 30; i += 1) events.push(residency(10 + i, [i % 2, 2, -1]));
        const m = buildXrayView(events).models[0]!;
        expect(m.history).toHaveLength(XRAY_HISTORY);
        expect(m.history[m.history.length - 1]!.layers).toEqual([1, 1, 0]);
    });

    it("marks unmapped models and exited processes", () => {
        const view = buildXrayView([
            xr(1, "xray.attached", { pid: 1 }),
            xr(2, "xray.model.mapped", { model: "a", model_file: "a.gguf" }),
            xr(3, "xray.model.unmapped", { model: "a", model_file: "a.gguf" }),
            xr(4, "xray.process.exited", { pid: 1 }),
        ]);
        expect(view.models[0]!.unmapped).toBe(true);
        expect(view.processes[0]!.exited).toBe(true);
    });

    it("keeps two X-ray instances apart", () => {
        const other = { ...producer, instance_id: "xr-ffffffffffff" };
        const view = buildXrayView([
            xr(1, "xray.model.mapped", { model: "a", model_file: "a.gguf" }),
            xr(2, "xray.model.mapped", { model: "a", model_file: "a.gguf" }, { producer: other }),
        ]);
        expect(view.models).toHaveLength(2);
    });

    it("skips non-object entries in event arrays instead of throwing", () => {
        const events = [
            residency(0, [0.5], { numa: [null, { node: 1, bytes: 7 }, 3] }),
            xr(10, "xray.tensors.changed", { model: "qwen", model_file: "qwen.gguf", changes: [null, "x", { tensor: "blk.0.attn_q.weight", from: 0.1, to: 0.9 }, 4] }),
            xr(20, "xray.gpu.sample", {
                pid: 1,
                adapters: [null, { luid: "a", name: "GPU", dedicated_total_bytes: 8, process_dedicated_bytes: 2, process_shared_bytes: 0 }],
                engines: [null, { luid: "a", engine: "3D", utilization: 0.5 }, "y"],
            }),
        ];
        const view = buildXrayView(events);
        expect(view.changes.map((c) => c.tensor)).toEqual(["blk.0.attn_q.weight"]);
        expect(view.models[0]!.numa).toEqual([{ node: 1, bytes: 7 }]);
        const gpu = view.processes.flatMap((p) => p.gpu);
        expect(gpu).toHaveLength(1);
        expect(gpu[0]!.engines).toEqual([{ engine: "3D", utilization: 0.5 }]);
    });

    it("tones and byte formatting", () => {
        expect(residencyTone(0)).toBe("cold");
        expect(residencyTone(0.1)).toBe("low");
        expect(residencyTone(0.4)).toBe("mid");
        expect(residencyTone(0.8)).toBe("high");
        expect(residencyTone(1)).toBe("full");
        expect(fmtBytes(512)).toBe("512 B");
        expect(fmtBytes(1536)).toBe("1.5 KiB");
        expect(fmtBytes(6 * 1024 ** 3)).toBe("6.0 GiB");
    });
});
