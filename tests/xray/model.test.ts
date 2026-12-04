import { describe, expect, it } from "vitest";
import type { ObservatoryEvent } from "../../src/protocol/events";
import { validateEvent } from "../../src/protocol/validate";
import { buildXrayView, fmtBytes, residencyTone, XRAY_HISTORY, XRAY_MAPPING_TITLE, xrayMappingSuffix, xrayMappingTitle, xrayModelKey } from "../../src/xray/model";
import { xrayFixtureSession } from "../../scripts/xray-fixture-events.mjs";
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

describe("X-ray read model: mappings (`mapping`)", () => {
    const INSTANCE = producer.instance_id;
    const QWEN = { model: "qwen", model_file: "qwen.gguf" };
    const keys = (events: ObservatoryEvent[]): string[] => buildXrayView(events).models.map((m) => m.key);

    it("the key is the instance and the mapping id when the event has one (an integer from 1), else the instance and the model file", () => {
        const e = xr(1, "xray.model.mapped", { ...QWEN, mapping: 3 });
        expect(xrayModelKey(e, e.attributes as Record<string, unknown>)).toBe(`${INSTANCE}#3`);
        expect(xrayModelKey(e, { ...QWEN })).toBe(`${INSTANCE}|qwen.gguf`);
        expect(xrayModelKey(e, { model: "qwen" })).toBe(`${INSTANCE}|qwen`);
        expect(xrayModelKey(e, { ...QWEN, mapping: 1 })).toBe(`${INSTANCE}#1`);
        // Only an integer from 1 is a mapping id: 0, negatives, fractions, strings and the rest fall back to the name.
        for (const mapping of ["3", null, NaN, Infinity, true, {}, 0, -1, -3, 1.5, 0.5, -0.5]) {
            expect(xrayModelKey(e, { ...QWEN, mapping }), String(mapping)).toBe(`${INSTANCE}|qwen.gguf`);
            const odd = buildXrayView([xr(1, "xray.model.mapped", { ...QWEN, mapping }), residency(2, [1], { mapping })]);
            expect(odd.models.map((m) => [m.key, m.mapping, m.history.length]), String(mapping)).toEqual([[`${INSTANCE}|qwen.gguf`, null, 1]]);
        }
        // Events without `mapping` (X-ray 0.1.0, older recordings): one model per file, as before.
        const legacy = buildXrayView([xr(1, "xray.model.mapped", QWEN), residency(2, [1, 0]), residency(3, [1, 1])]);
        expect(legacy.models.map((m) => [m.key, m.mapping, m.history.length])).toEqual([[`${INSTANCE}|qwen.gguf`, null, 2]]);
    });

    it("two mappings with the same model and model_file are two models with separate samples, history and fault totals", () => {
        const view = buildXrayView([
            xr(1, "xray.model.mapped", { ...QWEN, mapping: 1, layer_count: 3 }),
            xr(2, "xray.model.mapped", { ...QWEN, mapping: 2, layer_count: 2 }),
            residency(3, [1, 0.5, 0], { mapping: 1, resident_bytes: 100, resident_ratio: 0.5 }),
            residency(4, [0.25, 0.75], { mapping: 2, resident_bytes: 7, resident_ratio: 0.1 }),
            residency(5, [1, 1, 1], { mapping: 1, resident_bytes: 200, resident_ratio: 1 }),
            xr(6, "xray.faults.sample", { ...QWEN, mapping: 1, layers_total: [3, 0, 1], hard_faults_total: 4, hard_fault_bytes_total: 16384 }),
            xr(7, "xray.faults.sample", { ...QWEN, mapping: 2, layers_total: [0, 9], hard_faults_total: 9, hard_fault_bytes_total: 36864 }),
        ]);
        expect(view.models.map((m) => [m.key, m.model, m.modelFile, m.mapping])).toEqual([
            [`${INSTANCE}#1`, "qwen", "qwen.gguf", 1],
            [`${INSTANCE}#2`, "qwen", "qwen.gguf", 2],
        ]);
        const [one, two] = view.models as [(typeof view.models)[0], (typeof view.models)[0]];
        expect(one.history.map((s) => s.layers)).toEqual([
            [1, 0.5, 0],
            [1, 1, 1],
        ]);
        expect(two.history.map((s) => s.layers)).toEqual([[0.25, 0.75]]);
        expect([one.residentBytes, one.residentRatio, one.layerCount]).toEqual([200, 1, 3]);
        expect([two.residentBytes, two.residentRatio, two.layerCount]).toEqual([7, 0.1, 2]);
        expect([one.faultLayers, one.faultsTotal, one.faultBytesTotal]).toEqual([[3, 0, 1], 4, 16384]);
        expect([two.faultLayers, two.faultsTotal, two.faultBytesTotal]).toEqual([[0, 9], 9, 36864]);
    });

    it("the fixture's two same-named mappings keep separate histories", () => {
        const session = xrayFixtureSession({ layers: 6, ticks: 5, models: 2, sameName: true });
        const view = buildXrayView(session.events);
        expect(view.models.map((m) => [m.modelFile, m.mapping, m.history.length, m.history[0]!.layers.length])).toEqual([
            ["synthetic-xray-12l.gguf", 1, 5, 6],
            ["synthetic-xray-12l.gguf", 2, 5, 3],
        ]);
        expect(view.models[0]!.totalBytes).toBeGreaterThan(view.models[1]!.totalBytes);
        expect(view.models[0]!.residentRatio).toBeGreaterThan(view.models[1]!.residentRatio + 0.1);
    });

    it("an unmapped model leaves the list when the same name is mapped again from the same instance, and only then", () => {
        const gone = [xr(1, "xray.model.mapped", { ...QWEN, mapping: 1 }), residency(2, [1], { mapping: 1 }), xr(3, "xray.model.unmapped", { ...QWEN, mapping: 1 })];
        expect(buildXrayView(gone).models.map((m) => [m.key, m.unmapped])).toEqual([[`${INSTANCE}#1`, true]]);
        // No successor: another file, or the same file name on another instance.
        expect(keys([...gone, xr(4, "xray.model.mapped", { model: "aux", model_file: "aux.gguf", mapping: 2 })])).toEqual([`${INSTANCE}#1`, `${INSTANCE}#2`]);
        const other = { ...producer, instance_id: "xr-ffffffffffff" };
        expect(keys([...gone, xr(4, "xray.model.mapped", { ...QWEN, mapping: 2 }, { producer: other })])).toEqual([`${INSTANCE}#1`, "xr-ffffffffffff#2"]);
        // The re-map: the same model and model_file under a new id.
        const remapped = buildXrayView([...gone, xr(4, "xray.model.mapped", { ...QWEN, mapping: 2 }), residency(5, [0.5], { mapping: 2 })]);
        expect(remapped.models.map((m) => [m.key, m.unmapped, m.history.map((s) => s.layers)])).toEqual([[`${INSTANCE}#2`, false, [[0.5]]]]);
        // A live model of the same name is not removed by a new mapping beside it.
        expect(keys([xr(1, "xray.model.mapped", { ...QWEN, mapping: 1 }), xr(2, "xray.model.mapped", { ...QWEN, mapping: 2 })])).toEqual([`${INSTANCE}#1`, `${INSTANCE}#2`]);
        // Events without `mapping`: unmapped then mapped is the same model again, as before.
        const legacy = buildXrayView([xr(1, "xray.model.mapped", QWEN), residency(2, [1]), xr(3, "xray.model.unmapped", QWEN), xr(4, "xray.model.mapped", QWEN)]);
        expect(legacy.models.map((m) => [m.key, m.unmapped, m.history.length])).toEqual([[`${INSTANCE}|qwen.gguf`, false, 1]]);
    });

    it("a link without `mapping` is read for the mapped model of that name and adds no model", () => {
        const view = buildXrayView([xr(1, "xray.model.mapped", { ...QWEN, mapping: 1 }), xr(2, "xray.model.linked", { ...QWEN, si_model: "qwen-coder" })]);
        expect(view.models.map((m) => [m.key, m.siModel])).toEqual([[`${INSTANCE}#1`, "qwen-coder"]]);
        const legacy = buildXrayView([xr(1, "xray.model.mapped", QWEN), xr(2, "xray.model.linked", { ...QWEN, si_model: "qwen-coder" })]);
        expect(legacy.models.map((m) => [m.key, m.siModel])).toEqual([[`${INSTANCE}|qwen.gguf`, "qwen-coder"]]);
    });

    it("a sample does not bring an unmapped mapping back: only its own xray.model.mapped makes a mapping live", () => {
        const gone = [xr(1, "xray.model.mapped", { ...QWEN, mapping: 1 }), residency(2, [1], { mapping: 1 }), xr(3, "xray.model.unmapped", { ...QWEN, mapping: 1 })];
        const lateResidency = residency(4, [0.5], { mapping: 1, resident_bytes: 5 });
        const lateFaults = xr(5, "xray.faults.sample", { ...QWEN, mapping: 1, layers_total: [2], hard_faults_total: 2, hard_fault_bytes_total: 8192 });
        for (const late of [[lateResidency], [lateFaults], [lateResidency, lateFaults]]) {
            expect(buildXrayView([...gone, ...late]).models.map((m) => [m.key, m.unmapped]), late.map((e) => e.event_type).join()).toEqual([[`${INSTANCE}#1`, true]]);
        }
        // The late sample is still read (it is what the producer measured); it only does not undo the unmap.
        expect(buildXrayView([...gone, lateResidency]).models[0]!.residentBytes).toBe(5);
        // So the re-map still replaces it.
        expect(keys([...gone, lateResidency, xr(6, "xray.model.mapped", { ...QWEN, mapping: 2 })])).toEqual([`${INSTANCE}#2`]);
        // Its own xray.model.mapped is what makes a mapping live.
        expect(buildXrayView([...gone, xr(4, "xray.model.mapped", { ...QWEN, mapping: 1 })]).models.map((m) => m.unmapped)).toEqual([false]);
        // Events without `mapping`: a residency sample after the unmap shows the model again, as before.
        const legacy = buildXrayView([xr(1, "xray.model.mapped", QWEN), xr(2, "xray.model.unmapped", QWEN), residency(3, [1])]);
        expect(legacy.models.map((m) => [m.key, m.unmapped])).toEqual([[`${INSTANCE}|qwen.gguf`, false]]);
    });

    it("a link after the unmap adds no model keyed by the name and does not bring the mapping back", () => {
        const gone = [xr(1, "xray.model.mapped", { ...QWEN, mapping: 1 }), xr(2, "xray.model.unmapped", { ...QWEN, mapping: 1 })];
        for (const link of [{ ...QWEN, si_model: "qwen-coder" }, { ...QWEN, si_model: "qwen-coder", mapping: 1 }]) {
            const view = buildXrayView([...gone, xr(3, "xray.model.linked", link)]);
            expect(view.models.map((m) => [m.key, m.unmapped, m.siModel]), JSON.stringify(link)).toEqual([[`${INSTANCE}#1`, true, "qwen-coder"]]);
        }
        // After the re-map (which removes the unmapped model) the link without `mapping` is read for the new mapping.
        const both = buildXrayView([...gone, xr(3, "xray.model.mapped", { model: "aux", model_file: "aux.gguf", mapping: 2 }), xr(4, "xray.model.mapped", { ...QWEN, mapping: 3 }), xr(5, "xray.model.linked", { ...QWEN, si_model: "qwen-coder" })]);
        expect(both.models.map((m) => [m.key, m.unmapped, m.siModel])).toEqual([
            [`${INSTANCE}#2`, false, null],
            [`${INSTANCE}#3`, false, "qwen-coder"],
        ]);
        // Events without `mapping` throughout: a link after the unmap shows the model again, as before.
        const legacy = buildXrayView([xr(1, "xray.model.mapped", QWEN), xr(2, "xray.model.unmapped", QWEN), xr(3, "xray.model.linked", { ...QWEN, si_model: "qwen-coder" })]);
        expect(legacy.models.map((m) => [m.key, m.unmapped, m.siModel])).toEqual([[`${INSTANCE}|qwen.gguf`, false, "qwen-coder"]]);
    });

    it("names: ' · mapping N' only where two listed models of one producer share model and model_file", () => {
        const model = (key: string, extra: Partial<{ instance: string; model: string; modelFile: string; mapping: number | null }> = {}) => ({ key, instance: INSTANCE, model: "qwen", modelFile: "qwen.gguf", mapping: 1 as number | null, ...extra });
        const one = model("a");
        const two = model("b", { mapping: 2 });
        expect(xrayMappingSuffix(one, [one])).toBe("");
        expect([xrayMappingSuffix(one, [one, two]), xrayMappingSuffix(two, [one, two])]).toEqual([" · mapping 1", " · mapping 2"]);
        // Another file, another model name or another producer instance is told apart without it.
        for (const other of [model("c", { modelFile: "aux.gguf" }), model("c", { model: "aux" }), model("c", { instance: "xr-ffffffffffff" })]) {
            expect(xrayMappingSuffix(one, [one, other])).toBe("");
        }
        // A model without a mapping id has no number to show.
        const legacy = model("d", { mapping: null });
        expect(xrayMappingSuffix(legacy, [legacy, one])).toBe("");
        expect(xrayMappingSuffix(one, [legacy, one])).toBe(" · mapping 1");
    });

    it("a name with ' · mapping N' has a title that says what the number is; a name without it has none", () => {
        expect(XRAY_MAPPING_TITLE).toBe("X-ray's number for this mapping; the process has mapped more than one file with this name.");
        const view = buildXrayView([xr(1, "xray.model.mapped", { ...QWEN, mapping: 1 }), xr(2, "xray.model.mapped", { ...QWEN, mapping: 2 }), xr(3, "xray.model.mapped", { model: "aux", model_file: "aux.gguf", mapping: 3 })]);
        expect(view.models.map((m) => [m.modelFile, xrayMappingSuffix(m, view.models), xrayMappingTitle(m, view.models)])).toEqual([
            ["qwen.gguf", " · mapping 1", XRAY_MAPPING_TITLE],
            ["qwen.gguf", " · mapping 2", XRAY_MAPPING_TITLE],
            ["aux.gguf", "", undefined],
        ]);
        const single = buildXrayView([xr(1, "xray.model.mapped", { ...QWEN, mapping: 1 })]);
        expect(xrayMappingTitle(single.models[0]!, single.models)).toBeUndefined();
    });
});
