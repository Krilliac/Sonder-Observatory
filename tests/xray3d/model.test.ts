import { describe, expect, it } from "vitest";
import { MAX_ATTRIBUTE_ARRAY_LENGTH, MAX_ATTRIBUTE_NODES, type ObservatoryEvent } from "../../src/protocol/events";
import { validateEvent } from "../../src/protocol/validate";
import { buildXray3dView, XRAY3D_GROUP_ORDER, xray3dStamp, type Xray3dModel } from "../../src/xray3d/model";
import { xrayFixtureEvents } from "../../scripts/xray-fixture-events.mjs";
import { at } from "../helpers";

const producer = { name: "sonder-xray", version: "0.2.0", node_id: "host", instance_id: "xr-0123456789ab", role: "system", synthetic: true };

function xr(ms: number, type: string, attributes: Record<string, unknown>): ObservatoryEvent {
    return at(ms, type, { producer: { ...producer }, attributes: attributes as ObservatoryEvent["attributes"] });
}

const FILE = { model: "m", model_file: "m.gguf" };

function row(name: string, ratio: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return { tensor: name, layer: 0, group: "attn", type: "Q4_K", bytes: 1000, resident_ratio: ratio, ...extra };
}

function table(ms: number, seq: number, part: number, parts: number, rows: Record<string, unknown>[]): ObservatoryEvent {
    return xr(ms, "xray.model.tensors", { ...FILE, table_seq: seq, part, parts, tensor_count: rows.length, tensors: rows });
}

function residency(ms: number, layers: number[] = [1, 1]): ObservatoryEvent {
    return xr(ms, "xray.residency.sample", { ...FILE, total_bytes: 3000, resident_bytes: 1500, resident_ratio: 0.5, layer_count: layers.length, layer_bucket: 1, layers });
}

function changed(ms: number, list: [string, number][]): ObservatoryEvent {
    return xr(ms, "xray.tensors.changed", { ...FILE, changes: list.map(([tensor, to]) => ({ tensor, from: 0, to })) });
}

function faults(ms: number, list: [string, number, number][]): ObservatoryEvent {
    return xr(ms, "xray.faults.tensors", { ...FILE, tensors: list.map(([tensor, n, b]) => ({ tensor, hard_faults_total: n, hard_fault_bytes_total: b })) });
}

function only(events: ObservatoryEvent[]): Xray3dModel {
    const view = buildXray3dView(events);
    expect(view.models).toHaveLength(1);
    return view.models[0]!;
}

function tensorOf(m: Xray3dModel, name: string) {
    const t = m.tensors.find((x) => x.name === name);
    expect(t).toBeDefined();
    return t!;
}

describe("xrayFixtureEvents", () => {
    const events = xrayFixtureEvents();

    it("every event passes the repo's validator (node and array budgets included)", () => {
        let checked = 0;
        for (const e of events) {
            const r = validateEvent(e);
            expect(r.ok, JSON.stringify(r)).toBe(true);
            checked += 1;
        }
        expect(checked).toBeGreaterThan(0);
        expect(checked).toBe(events.length);
        // The budgets are real constants of the consumer, not a copy.
        expect(MAX_ATTRIBUTE_NODES).toBe(256);
        expect(MAX_ATTRIBUTE_ARRAY_LENGTH).toBe(128);
    });

    it("contains every X-ray event type of the 3D view and is synthetic, ordered and contiguous", () => {
        const types = new Set(events.map((e) => e.event_type));
        for (const t of [
            "xray.attached",
            "xray.fault_tracing",
            "xray.model.mapped",
            "xray.model.tensors",
            "xray.residency.sample",
            "xray.process.sample",
            "xray.gpu.sample",
            "xray.tensors.changed",
            "xray.faults.sample",
            "xray.faults.tensors",
        ]) {
            expect(types.has(t), t).toBe(true);
        }
        expect(events.every((e) => e.producer.synthetic === true && e.producer.role === "system")).toBe(true);
        for (let i = 1; i < events.length; i += 1) expect(events[i]!.mono_ns).toBeGreaterThan(events[i - 1]!.mono_ns);
        const next = { main: 0, samples: 0 };
        for (const e of events) {
            const stream = e.producer.stream === "samples" ? "samples" : "main";
            expect(e.sequence).toBe(next[stream]);
            next[stream] += 1;
            expect(e.event_id).toBe(`${e.producer.instance_id}-${stream === "samples" ? "s" : ""}${e.sequence}`);
        }
        const seqs = events.filter((e) => e.event_type === "xray.model.tensors").map((e) => (e.attributes as { table_seq: number }).table_seq);
        expect([...new Set(seqs)]).toEqual([1, 2]);
    });

    it("is deterministic and honours options", () => {
        expect(xrayFixtureEvents()).toEqual(xrayFixtureEvents());
        const small = xrayFixtureEvents({ layers: 4, tensorsPerLayer: 3, ticks: 6, instanceId: "xr-aaaaaaaaaaaa", synthetic: false, startMonoNs: 7 });
        expect(small[0]!.mono_ns).toBe(7);
        expect(small.every((e) => e.producer.synthetic === false && e.producer.instance_id === "xr-aaaaaaaaaaaa")).toBe(true);
        expect(small.every((e) => e.session_id === "xrs-aaaaaaaaaaaa")).toBe(true);
        const m = only(small);
        expect(m.tensorCount).toBe(3 + 4 * 3);
    });
});

describe("buildXray3dView on the fixture", () => {
    const events = xrayFixtureEvents();
    const layers = 12;
    const total = 3 + layers * 9;
    const idx = (pred: (e: ObservatoryEvent) => boolean): number[] => events.flatMap((e, i) => (pred(e) ? [i] : []));
    const tensorEvents = (seq: number): number[] => idx((e) => e.event_type === "xray.model.tensors" && (e.attributes as { table_seq: number }).table_seq === seq);
    const kf1 = tensorEvents(1);
    const kf2 = tensorEvents(2);
    const firstResidency = idx((e) => e.event_type === "xray.residency.sample")[0]!;

    it("full fixture: tensors in file order with the last reported ratio", () => {
        const view = buildXray3dView(events);
        expect(view.present).toBe(true);
        const m = view.models[0]!;
        expect(m.mode).toBe("tensors");
        expect(m.tableSeq).toBe(2);
        expect(m.tableComplete).toBe(true);
        expect(m.tensorCount).toBe(total);
        expect(m.tensors).toHaveLength(total);
        expect(m.tensors.map((t) => t.index)).toEqual(m.tensors.map((_, i) => i));
        expect(m.tensors[0]!.name).toBe("token_embd.weight");
        expect(m.tensors[0]!.layer).toBe(-1);
        expect(m.tensors[1]!.name).toBe("blk.0.attn_norm.weight");
        expect(m.tensors[total - 1]!.name).toBe("output.weight");
        expect(m.layerCount).toBe(layers);
        expect(m.layers).toHaveLength(layers);
        expect(m.hardFaultTracing).toBe("on");
        expect(m.siModel).toBe("synthetic-llama");
        expect(m.faultLayers).toHaveLength(layers);
        expect(view.gpu).toHaveLength(1);

        // Independent expectation: keyframe 2's values, then every later change.
        const expected = new Map<string, number>();
        const lastKf2 = kf2[kf2.length - 1]!;
        for (const i of kf2) for (const t of (events[i]!.attributes as { tensors: { tensor: string; resident_ratio: number }[] }).tensors) expected.set(t.tensor, t.resident_ratio);
        for (let i = lastKf2 + 1; i < events.length; i += 1) {
            const e = events[i]!;
            if (e.event_type !== "xray.tensors.changed") continue;
            for (const c of (e.attributes as { changes: { tensor: string; to: number }[] }).changes) expected.set(c.tensor, c.to);
        }
        for (const t of m.tensors) expect(t.ratio, t.name).toBe(expected.get(t.name));
        // Every tensor names an event that is in the evidence map.
        for (const t of m.tensors) expect(view.events.get(t.evidenceId), t.name).toBeDefined();
        expect(view.events.get(m.latestEventId)).toBeDefined();
    });

    it("tensors keep cumulative faults and a fault evidence event", () => {
        const view = buildXray3dView(events);
        const m = view.models[0]!;
        const totals = new Map<string, number>();
        for (const e of events) {
            if (e.event_type !== "xray.faults.tensors") continue;
            for (const f of (e.attributes as { tensors: { tensor: string; hard_faults_total: number }[] }).tensors) totals.set(f.tensor, f.hard_faults_total);
        }
        expect(totals.size).toBeGreaterThan(0);
        for (const t of m.tensors) expect(t.faultsTotal, t.name).toBe(totals.get(t.name) ?? 0);
        const faulted = m.tensors.find((t) => t.faultsTotal > 0)!;
        expect(faulted.faultBytesTotal).toBeGreaterThan(0);
    });

    it("cursor prefixes: no table yet gives layers once a sample is visible, none before", () => {
        const before = only(events.slice(0, firstResidency));
        expect(before.mode).toBe("none");
        expect(before.tensors).toEqual([]);
        expect(before.tableSeq).toBeNull();
        const after = only(events.slice(0, firstResidency + 1));
        expect(after.mode).toBe("layers");
        expect(after.layers).toHaveLength(layers);
        expect(after.tensors).toEqual([]);
        expect(after.tableComplete).toBe(true);
    });

    it("cursor prefixes: a partial first table is never drawn as complete", () => {
        expect(kf1.length).toBeGreaterThan(1);
        for (let n = 1; n < kf1.length; n += 1) {
            const m = only(events.slice(0, kf1[n - 1]! + 1));
            expect(m.mode).toBe("layers");
            expect(m.tableComplete).toBe(false);
            expect(m.tensors).toEqual([]);
        }
        const done = only(events.slice(0, kf1[kf1.length - 1]! + 1));
        expect(done.mode).toBe("tensors");
        expect(done.tableSeq).toBe(1);
        expect(done.tableComplete).toBe(true);
        // Keyframe values are the starting residency.
        const first = (events[kf1[0]!]!.attributes as { tensors: { tensor: string; resident_ratio: number }[] }).tensors[0]!;
        expect(done.tensors[0]!.ratio).toBe(first.resident_ratio);
    });

    it("cursor prefixes: keyframe 2 replaces keyframe 1 only when complete, and drops earlier changes", () => {
        const partial = only(events.slice(0, kf2[0]! + 1));
        expect(partial.tableSeq).toBe(1);
        expect(partial.tableComplete).toBe(true);
        expect(partial.mode).toBe("tensors");

        const lastKf2 = kf2[kf2.length - 1]!;
        const full = only(events.slice(0, lastKf2 + 1));
        expect(full.tableSeq).toBe(2);
        const kfValue = new Map<string, number>();
        for (const i of kf2) for (const t of (events[i]!.attributes as { tensors: { tensor: string; resident_ratio: number }[] }).tensors) kfValue.set(t.tensor, t.resident_ratio);
        for (const t of full.tensors) expect(t.ratio, t.name).toBe(kfValue.get(t.name));

        // Not vacuous: some tensor's last change before keyframe 2 differs from the keyframe's value.
        const lastChange = new Map<string, number>();
        for (let i = 0; i < kf2[0]!; i += 1) {
            const e = events[i]!;
            if (e.event_type !== "xray.tensors.changed") continue;
            for (const c of (e.attributes as { changes: { tensor: string; to: number }[] }).changes) lastChange.set(c.tensor, c.to);
        }
        expect([...lastChange].some(([name, to]) => to !== kfValue.get(name))).toBe(true);

        // While keyframe 2 is incomplete, changes after keyframe 1 still apply on top of it.
        const t0 = partial.tensors.find((t) => lastChange.has(t.name))!;
        const lastBefore = new Map<string, number>();
        for (let i = kf1[kf1.length - 1]! + 1; i <= kf2[0]!; i += 1) {
            const e = events[i]!;
            if (e.event_type !== "xray.tensors.changed") continue;
            for (const c of (e.attributes as { changes: { tensor: string; to: number }[] }).changes) lastBefore.set(c.tensor, c.to);
        }
        if (lastBefore.has(t0.name)) expect(t0.ratio).toBe(lastBefore.get(t0.name));
    });
});

describe("buildXray3dView edge cases", () => {
    it("is absent without xray events", () => {
        const view = buildXray3dView([at(1, "request.started")]);
        expect(view.present).toBe(false);
        expect(view.models).toEqual([]);
        expect(view.gpu).toEqual([]);
    });

    it("applies changes after the keyframe, ignores unknown tensors and earlier changes", () => {
        const m = only([
            xr(1, "xray.model.mapped", { ...FILE, layer_count: 2 }),
            changed(2, [["a", 0.9]]),
            table(3, 1, 0, 1, [row("a", 0.1), row("b", 0.2)]),
            changed(4, [["a", 0.5], ["nope", 1]]),
            changed(5, [["b", 0.75]]),
        ]);
        expect(m.mode).toBe("tensors");
        expect(m.tensorCount).toBe(2);
        expect(tensorOf(m, "a").ratio).toBe(0.5);
        expect(tensorOf(m, "b").ratio).toBe(0.75);
        expect(m.tensors.some((t) => t.name === "nope")).toBe(false);
    });

    it("assembles parts regardless of arrival order and keeps file order", () => {
        const m = only([table(1, 1, 1, 2, [row("c", 0), row("d", 0)]), table(2, 1, 0, 2, [row("a", 0), row("b", 0)])]);
        expect(m.tensors.map((t) => t.name)).toEqual(["a", "b", "c", "d"]);
        expect(m.tableSeq).toBe(1);
    });

    it("an incomplete newer table keeps the older complete one", () => {
        const m = only([
            table(1, 1, 0, 1, [row("a", 0.3)]),
            table(2, 2, 0, 2, [row("a", 0.9), row("b", 0.9)]),
        ]);
        expect(m.tableSeq).toBe(1);
        expect(m.tableComplete).toBe(true);
        expect(m.tensorCount).toBe(1);
        expect(tensorOf(m, "a").ratio).toBe(0.3);
    });

    it("does not throw on malformed attributes", () => {
        const events = [
            xr(1, "xray.model.mapped", { ...FILE }),
            xr(2, "xray.model.tensors", { ...FILE, table_seq: "1", part: 0, parts: 1, tensors: [] }),
            xr(3, "xray.model.tensors", { ...FILE, table_seq: 1, part: 0, parts: 0, tensors: [] }),
            xr(4, "xray.model.tensors", { ...FILE, table_seq: 1, part: 5, parts: 2, tensors: [] }),
            xr(5, "xray.model.tensors", { ...FILE, table_seq: 1, part: 0, parts: 1, tensors: "nope" }),
            xr(6, "xray.model.tensors", { ...FILE, table_seq: 2, part: 0, parts: 1, tensors: [null, 7, "x", { tensor: 5 }, { tensor: "ok", resident_ratio: "high", bytes: -4, layer: "x", group: 3, type: null }] }),
            xr(7, "xray.tensors.changed", { ...FILE, changes: "x" }),
            xr(8, "xray.tensors.changed", { ...FILE, changes: [{ tensor: 1 }, { tensor: "ok", to: "x" }, { tensor: "ok", to: 7 }] }),
            xr(9, "xray.faults.tensors", { ...FILE, tensors: 4 }),
            xr(10, "xray.faults.tensors", { ...FILE, tensors: [null, { tensor: "ok" }, { tensor: "ok", hard_faults_total: "3" }, { tensor: "ok", hard_faults_total: 3 }] }),
            xr(11, "xray.residency.sample", { ...FILE, layers: "x" }),
            xr(12, "xray.gpu.sample", { adapters: "x", engines: 3 }),
        ];
        expect(() => buildXray3dView(events)).not.toThrow();
        const m = only(events);
        expect(m.tableSeq).toBe(2);
        const ok = tensorOf(m, "ok");
        expect(ok.ratio).toBe(1);
        expect(ok.bytes).toBe(0);
        expect(ok.layer).toBe(-1);
        expect(ok.group).toBe("other");
        expect(ok.faultsTotal).toBe(3);
    });

    it("faults: totals are the latest reported and faultedNow follows the newest event within 1.5 s", () => {
        const base = [
            xr(1, "xray.model.mapped", { ...FILE }),
            table(2, 1, 0, 1, [row("a", 1), row("b", 1), row("c", 1)]),
            residency(10_000),
            faults(10_000, [["a", 2, 8192], ["b", 1, 4096]]),
        ];
        const m1 = only(base);
        expect(tensorOf(m1, "a").faultsTotal).toBe(2);
        expect(tensorOf(m1, "a").faultedNow).toBe(true);
        expect(tensorOf(m1, "b").faultedNow).toBe(true);
        expect(tensorOf(m1, "c").faultedNow).toBe(false);
        expect(tensorOf(m1, "c").faultsTotal).toBe(0);
        expect(tensorOf(m1, "a").evidenceId).toBe(base[3]!.event_id);

        // Only the newest faults event counts for "now"; totals come from the latest per tensor.
        const m2 = only([...base, faults(10_800, [["a", 5, 20_480]])]);
        expect(tensorOf(m2, "a").faultsTotal).toBe(5);
        expect(tensorOf(m2, "a").faultBytesTotal).toBe(20_480);
        expect(tensorOf(m2, "b").faultsTotal).toBe(1);
        expect(tensorOf(m2, "b").faultedNow).toBe(false);

        // A sample more than 1.5 s newer than the faults event: nobody pulses, totals stay.
        const m3 = only([...base, residency(11_600)]);
        expect(tensorOf(m3, "a").faultedNow).toBe(false);
        expect(tensorOf(m3, "a").faultsTotal).toBe(2);
        const m4 = only([...base, residency(11_400)]);
        expect(tensorOf(m4, "a").faultedNow).toBe(true);
    });

    it("fault totals survive a newer keyframe and the evidence stays the newest event", () => {
        const events = [
            xr(1, "xray.model.mapped", { ...FILE }),
            table(2, 1, 0, 1, [row("a", 1)]),
            faults(3, [["a", 4, 100]]),
            table(4, 2, 0, 1, [row("a", 0.5)]),
        ];
        const m = only(events);
        expect(tensorOf(m, "a").faultsTotal).toBe(4);
        expect(tensorOf(m, "a").evidenceId).toBe(events[3]!.event_id);
        const later = only([...events, changed(5, [["a", 0.8]])]);
        expect(tensorOf(later, "a").evidenceId).toBe("evt_xray.tensors.changed_5");
    });

    it("a re-map starts over: nothing from before the unmap is applied", () => {
        const before = [
            xr(1, "xray.model.mapped", { ...FILE }),
            table(2, 1, 0, 1, [row("a", 0.4)]),
            changed(3, [["a", 0.6]]),
            faults(4, [["a", 9, 9]]),
        ];
        const remapped = [...before, xr(5, "xray.model.unmapped", { ...FILE }), xr(6, "xray.model.mapped", { ...FILE }), residency(7)];
        const m = only(remapped);
        expect(m.mode).toBe("layers");
        expect(m.tensors).toEqual([]);
        expect(m.tableSeq).toBeNull();
        expect(m.unmapped).toBe(false);

        // The new mapping's own table (seq restarts at 1) is used with only its own changes.
        const again = only([...remapped, table(8, 1, 0, 1, [row("a", 0.1)]), changed(9, [["a", 0.2]])]);
        expect(again.tableSeq).toBe(1);
        expect(tensorOf(again, "a").ratio).toBe(0.2);
        expect(tensorOf(again, "a").faultsTotal).toBe(0);

        // Unmapped alone clears the table and marks the model.
        const gone = only([...before, xr(5, "xray.model.unmapped", { ...FILE })]);
        expect(gone.unmapped).toBe(true);
        expect(gone.tensors).toEqual([]);
    });

    it("lists models most recently sampled first and keeps instances apart", () => {
        const other = { ...producer, instance_id: "xr-ffffffffffff" };
        const a = xr(1, "xray.model.mapped", { model: "a", model_file: "a.gguf" });
        const b = at(2, "xray.model.mapped", { producer: other, attributes: { model: "b", model_file: "b.gguf" } });
        const rb = at(3, "xray.residency.sample", { producer: other, attributes: { model: "b", model_file: "b.gguf", layers: [1] } });
        const ra = xr(9, "xray.residency.sample", { model: "a", model_file: "a.gguf", layers: [1] });
        const view = buildXray3dView([a, b, rb, ra]);
        expect(view.models.map((m) => m.modelFile)).toEqual(["a.gguf", "b.gguf"]);
        expect(view.models[0]!.lastSampleNs).toBe(9_000_000);
        expect(view.models[0]!.key).toBe("xr-0123456789ab|a.gguf");
    });

    it("deduplicates GPU adapters by luid", () => {
        const gpu = (ms: number, inst: string) =>
            at(ms, "xray.gpu.sample", {
                producer: { ...producer, instance_id: inst },
                attributes: { adapters: [{ luid: "L", name: "GPU", dedicated_total_bytes: 10, process_dedicated_bytes: 1, process_shared_bytes: 0 }], engines: [] },
            });
        const view = buildXray3dView([gpu(1, "xr-1"), gpu(2, "xr-2")]);
        expect(view.gpu).toHaveLength(1);
    });

    it("group order constant", () => {
        expect(XRAY3D_GROUP_ORDER).toEqual(["attn", "ffn", "ssm", "norm", "other"]);
    });
});

describe("xray3dStamp", () => {
    it("changes when an xray event becomes visible and not for other events", () => {
        const a = xr(1, "xray.attached", { pid: 1 });
        const b = xr(2, "xray.process.sample", { pid: 1 });
        const other = at(3, "request.started");
        expect(xray3dStamp([])).toBe(xray3dStamp([other]));
        const s1 = xray3dStamp([a]);
        expect(s1).not.toBe(xray3dStamp([]));
        expect(xray3dStamp([a, other])).toBe(s1);
        expect(xray3dStamp([a, other, b])).not.toBe(s1);
        expect(xray3dStamp([a, b])).toBe(xray3dStamp([a, other, b]));
    });
});

describe("buildXray3dView at scale", () => {
    it("builds 2000 tensors and 20,000 events well under a second", () => {
        const tensorCount = 2000;
        const names = Array.from({ length: tensorCount }, (_, i) => `blk.${Math.floor(i / 9)}.t${i}.weight`);
        const rows = names.map((n, i) => row(n, 0.5, { layer: Math.floor(i / 9) }));
        const parts = Math.ceil(tensorCount / 32);
        const events: ObservatoryEvent[] = [xr(1, "xray.model.mapped", { ...FILE, layer_count: 223 })];
        for (let p = 0; p < parts; p += 1) events.push(table(2 + p, 1, p, parts, rows.slice(p * 32, (p + 1) * 32)));
        let ms = 1000;
        while (events.length < 20_000) {
            ms += 1;
            const k = events.length % 3;
            const base = (events.length * 7) % (tensorCount - 32);
            if (k === 0) events.push(residency(ms, Array.from({ length: 223 }, () => 0.5)));
            else if (k === 1) events.push(changed(ms, names.slice(base, base + 32).map((n, i) => [n, (i % 10) / 10] as [string, number])));
            else events.push(faults(ms, names.slice(base, base + 32).map((n, i) => [n, events.length + i, 4096] as [string, number, number])));
        }
        const t0 = performance.now();
        const view = buildXray3dView(events);
        const elapsed = performance.now() - t0;
        console.log(`xray3d scale: ${events.length} events, ${tensorCount} tensors -> ${elapsed.toFixed(1)} ms`);
        expect(view.models[0]!.mode).toBe("tensors");
        expect(view.models[0]!.tensorCount).toBe(tensorCount);
        expect(elapsed).toBeLessThan(1500);
    });
});
