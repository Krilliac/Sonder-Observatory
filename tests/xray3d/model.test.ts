import { describe, expect, it } from "vitest";
import { MAX_ATTRIBUTE_ARRAY_LENGTH, MAX_ATTRIBUTE_NODES, type ObservatoryEvent } from "../../src/protocol/events";
import { validateEvent } from "../../src/protocol/validate";
import { buildXray3dView, XRAY3D_GROUP_ORDER, xray3dStamp, type Xray3dModel } from "../../src/xray3d/model";
import { TABLE_CHUNK, xrayFixtureEvents, xrayFixtureSession } from "../../scripts/xray-fixture-events.mjs";
import { at } from "../helpers";

const INSTANCE = "xr-0123456789ab";
const producer = { name: "sonder-xray", version: "0.2.0", node_id: "host", instance_id: INSTANCE, role: "system", synthetic: true };

/** A main-stream event at `ms`. `seq` gives it its sequence number and id. */
function xr(ms: number, type: string, attributes: Record<string, unknown>): ObservatoryEvent {
    return at(ms, type, { producer: { ...producer }, attributes: attributes as ObservatoryEvent["attributes"] });
}

/** A samples-stream event at `ms`. */
function sample(ms: number, type: string, attributes: Record<string, unknown>): ObservatoryEvent {
    return at(ms, type, { producer: { ...producer, stream: "samples" }, attributes: attributes as ObservatoryEvent["attributes"] });
}

/**
 * Numbers events as X-ray does: one contiguous sequence per producer instance
 * and stream, in array order, with ids `<instance>-<n>` (main) and
 * `<instance>-s<n>` (samples). Returns the same array.
 */
function seq(events: ObservatoryEvent[]): ObservatoryEvent[] {
    const next = new Map<string, number>();
    for (const e of events) {
        const samples = e.producer.stream === "samples";
        const key = `${e.producer.instance_id}|${samples}`;
        const n = next.get(key) ?? 0;
        next.set(key, n + 1);
        e.sequence = n;
        e.event_id = `${e.producer.instance_id}-${samples ? "s" : ""}${n}`;
    }
    return events;
}

const isMain = (e: ObservatoryEvent): boolean => e.producer.stream !== "samples";

const FILE = { model: "m", model_file: "m.gguf" };
const MAPPED = { ...FILE, architecture: "llama", layer_count: 2 };

function row(name: string, ratio: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return { tensor: name, layer: 0, group: "attn", type: "Q4_K", bytes: 1000, resident_ratio: ratio, ...extra };
}

/** A row of a table sent while hard-fault tracing is on. */
function traced(name: string, ratio: number, faults: number, bytes = faults * 4096): Record<string, unknown> {
    return row(name, ratio, { hard_faults_total: faults, hard_fault_bytes_total: bytes });
}

/** One part of a table; `total` is the table's `tensor_count` (the rows of this part when it is the only one). */
function table(ms: number, tableSeq: number, part: number, parts: number, rows: Record<string, unknown>[], total = rows.length, file = FILE): ObservatoryEvent {
    return xr(ms, "xray.model.tensors", { ...file, table_seq: tableSeq, part, parts, tensor_count: total, tensors: rows });
}

function residency(ms: number, layers: number[] = [1, 1], file = FILE): ObservatoryEvent {
    return sample(ms, "xray.residency.sample", { ...file, total_bytes: 3000, resident_bytes: 1500, resident_ratio: 0.5, layer_count: layers.length, layer_bucket: 1, layers });
}

function changed(ms: number, list: [string, number][], file = FILE): ObservatoryEvent {
    return xr(ms, "xray.tensors.changed", { ...file, changes: list.map(([tensor, to]) => ({ tensor, from: 0, to })) });
}

/** Entries of [tensor, hard_faults (since its previous report), hard_faults_total, hard_fault_bytes_total]. */
function faults(ms: number, list: [string, number, number, number][], file = FILE): ObservatoryEvent {
    return xr(ms, "xray.faults.tensors", {
        ...file,
        tensors: list.map(([tensor, n, total, bytes]) => ({ tensor, hard_faults: n, hard_faults_total: total, hard_fault_bytes_total: bytes })),
    });
}

/** The single model of already numbered events. */
function only(events: readonly ObservatoryEvent[]): Xray3dModel {
    const view = buildXray3dView(events);
    expect(view.models).toHaveLength(1);
    return view.models[0]!;
}

/** Numbers the events and returns their single model. */
function build(events: ObservatoryEvent[]): Xray3dModel {
    return only(seq(events));
}

function tensorOf(m: Xray3dModel, name: string) {
    const t = m.tensors.find((x) => x.name === name);
    expect(t).toBeDefined();
    return t!;
}

/** Every JSON value of an attributes object, the object itself included (how Sonder X-ray states its node counts). */
function jsonValues(v: unknown): number {
    if (v === null || typeof v !== "object") return 1;
    let n = 1;
    for (const child of Array.isArray(v) ? v : Object.values(v as Record<string, unknown>)) n += jsonValues(child);
    return n;
}

interface TableAttrs {
    model_file: string;
    table_seq: number;
    part: number;
    parts: number;
    tensor_count: number;
    tensors: Record<string, unknown>[];
}

const tableAttrs = (e: ObservatoryEvent): TableAttrs => e.attributes as unknown as TableAttrs;

describe("xrayFixtureEvents", () => {
    const events = xrayFixtureEvents();

    it("every event passes the repo's validator (node and array budgets included), with every option", () => {
        const variants = [
            events,
            xrayFixtureEvents({ hardFaultTracing: false }),
            xrayFixtureEvents({ models: 2, remapTick: 7, keyframeTicks: [5, 18, 20], ticks: 30 }),
            xrayFixtureEvents({ layers: 128, ticks: 3 }),
        ];
        let checked = 0;
        for (const list of variants) {
            for (const e of list) {
                const r = validateEvent(e);
                expect(r.ok, JSON.stringify(r)).toBe(true);
                checked += 1;
            }
        }
        expect(checked).toBe(variants.reduce((sum, list) => sum + list.length, 0));
        expect(checked).toBeGreaterThan(events.length);
        // The budgets are real constants of the consumer, not a copy.
        expect(MAX_ATTRIBUTE_NODES).toBe(256);
        expect(MAX_ATTRIBUTE_ARRAY_LENGTH).toBe(128);
    });

    it("contains every X-ray event type of the 3D view and is synthetic, ordered and contiguous per stream", () => {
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
        const seqs = events.filter((e) => e.event_type === "xray.model.tensors").map((e) => tableAttrs(e).table_seq);
        expect([...new Set(seqs)]).toEqual([1, 2]);
        // Which stream each type is on: only the periodic *.sample events are on the samples stream.
        for (const e of events) expect(e.producer.stream === "samples", e.event_type).toBe(e.event_type.endsWith(".sample"));
    });

    it("table parts hold at most 24 rows and a full part has the producer's node count", () => {
        expect(TABLE_CHUNK).toBe(24);
        const full = (list: ObservatoryEvent[], file: string): ObservatoryEvent => {
            const parts = list.filter((e) => e.event_type === "xray.model.tensors" && tableAttrs(e).model_file === file);
            expect(parts.length).toBeGreaterThan(1);
            for (const p of parts) {
                const a = tableAttrs(p);
                expect(a.tensors.length).toBeLessThanOrEqual(TABLE_CHUNK);
                expect(a.tensors.length).toBe(a.part < a.parts - 1 ? TABLE_CHUNK : a.tensor_count - TABLE_CHUNK * (a.parts - 1));
                expect(a.parts).toBe(Math.ceil(a.tensor_count / TABLE_CHUNK));
                expect(p.attributes).toMatchObject({ architecture: "llama", file_bytes: expect.any(Number), layer_count: expect.any(Number) });
            }
            return parts.find((p) => tableAttrs(p).tensors.length === TABLE_CHUNK)!;
        };
        const two = xrayFixtureEvents({ models: 2, ticks: 2 });
        const off = xrayFixtureEvents({ models: 2, ticks: 2, hardFaultTracing: false });
        // 24 rows of 8 fields, the rows, the array, 10 or 11 top-level fields and the attributes object itself.
        const linked = full(two, "synthetic-xray-12l.gguf");
        expect(linked.attributes).toHaveProperty("si_model", "synthetic-llama");
        expect(jsonValues(linked.attributes)).toBe(228);
        const unlinked = full(two, "synthetic-xray-aux.gguf");
        expect(unlinked.attributes).not.toHaveProperty("si_model");
        expect(jsonValues(unlinked.attributes)).toBe(227);
        // Without the two totals per row: 48 fewer.
        expect(jsonValues(full(off, "synthetic-xray-12l.gguf").attributes)).toBe(180);
        expect(jsonValues(full(off, "synthetic-xray-aux.gguf").attributes)).toBe(179);
        expect(Object.keys(tableAttrs(linked).tensors[0]!)).toEqual(["tensor", "layer", "group", "type", "bytes", "resident_ratio", "hard_faults_total", "hard_fault_bytes_total"]);
        expect(Object.keys(tableAttrs(full(off, "synthetic-xray-12l.gguf")).tensors[0]!)).toEqual(["tensor", "layer", "group", "type", "bytes", "resident_ratio"]);
    });

    it("fault entries are change-only on the main stream, before the table of a keyframe tick, which sends no changes", () => {
        // A keyframe in both ticks in which the cold layers fault back in (ticks 25 and 27 of 40).
        const list = xrayFixtureEvents({ keyframeTicks: [25, 27] });
        const faultEvents = list.filter((e) => e.event_type === "xray.faults.tensors");
        expect(faultEvents.length).toBeGreaterThanOrEqual(2);
        const lastTotal = new Map<string, number>();
        for (const e of faultEvents) {
            expect(e.producer.stream).toBeUndefined();
            const entries = (e.attributes as { tensors: { tensor: string; hard_faults: number; hard_faults_total: number; hard_fault_bytes_total: number }[] }).tensors;
            expect(entries.length).toBeGreaterThan(0);
            expect(entries.length).toBeLessThanOrEqual(32);
            for (const f of entries) {
                expect(f.hard_faults).toBeGreaterThanOrEqual(1);
                expect(f.hard_faults_total - f.hard_faults).toBe(lastTotal.get(f.tensor) ?? 0);
                expect(f.hard_fault_bytes_total).toBeGreaterThan(0);
                lastTotal.set(f.tensor, f.hard_faults_total);
            }
        }
        // Tick by tick (a tick starts at the model's residency sample).
        const starts = list.flatMap((e, i) => (e.event_type === "xray.residency.sample" ? [i] : []));
        let keyframeTicksWithFaults = 0;
        starts.forEach((from, k) => {
            const tick = list.slice(from, starts[k + 1] ?? list.length);
            const types = tick.filter(isMain).map((e) => e.event_type);
            if (!types.includes("xray.model.tensors")) return;
            expect(types.includes("xray.tensors.changed")).toBe(false);
            if (types.includes("xray.faults.tensors")) {
                keyframeTicksWithFaults += 1;
                expect(types.lastIndexOf("xray.faults.tensors")).toBeLessThan(types.indexOf("xray.model.tensors"));
                // The rows carry this tick's totals: the same numbers the entries just reported.
                const rows = new Map(tick.filter((e) => e.event_type === "xray.model.tensors").flatMap((e) => tableAttrs(e).tensors.map((r) => [r.tensor, r.hard_faults_total] as [string, number])));
                for (const e of tick.filter((x) => x.event_type === "xray.faults.tensors")) {
                    for (const f of (e.attributes as { tensors: { tensor: string; hard_faults_total: number }[] }).tensors) expect(rows.get(f.tensor), f.tensor).toBe(f.hard_faults_total);
                }
            }
        });
        expect(keyframeTicksWithFaults).toBe(2);
    });

    it("tracing off: no fault events at all and rows without the two totals", () => {
        const off = xrayFixtureEvents({ hardFaultTracing: false });
        const types = new Set(off.map((e) => e.event_type));
        for (const t of ["xray.fault_tracing", "xray.faults.sample", "xray.faults.tensors"]) expect(types.has(t), t).toBe(false);
        const rows = off.filter((e) => e.event_type === "xray.model.tensors").flatMap((e) => tableAttrs(e).tensors);
        expect(rows.length).toBe(2 * 111);
        expect(rows.some((r) => "hard_faults_total" in r || "hard_fault_bytes_total" in r)).toBe(false);
        const on = events.filter((e) => e.event_type === "xray.model.tensors").flatMap((e) => tableAttrs(e).tensors);
        expect(on.every((r) => typeof r.hard_faults_total === "number" && typeof r.hard_fault_bytes_total === "number")).toBe(true);
    });

    it("is deterministic and honours options", () => {
        expect(xrayFixtureEvents()).toEqual(xrayFixtureEvents());
        const small = xrayFixtureEvents({ layers: 4, tensorsPerLayer: 3, ticks: 6, instanceId: "xr-aaaaaaaaaaaa", synthetic: false, startMonoNs: 7 });
        expect(small[0]!.mono_ns).toBe(7);
        expect(small.every((e) => e.producer.synthetic === false && e.producer.instance_id === "xr-aaaaaaaaaaaa")).toBe(true);
        expect(small.every((e) => e.session_id === "xrs-aaaaaaaaaaaa")).toBe(true);
        const m = only(small);
        expect(m.tensorCount).toBe(3 + 4 * 3);
        expect(() => xrayFixtureEvents({ models: 3 })).toThrow(/models/);
        expect(() => xrayFixtureEvents({ remapTick: 40 })).toThrow(/remapTick/);
    });

    it("a re-map and a second model: unmapped then mapped, table_seq back to 1, and a truth per tick", () => {
        const session = xrayFixtureSession({ layers: 5, ticks: 14, models: 2, keyframeTicks: [5, 11], remapTick: 7 });
        const main = session.events.filter(isMain);
        const types = main.map((e) => e.event_type);
        const unmapped = types.indexOf("xray.model.unmapped");
        expect(unmapped).toBeGreaterThan(0);
        expect(types[unmapped + 1]).toBe("xray.model.mapped");
        expect(types.filter((t) => t === "xray.model.mapped")).toHaveLength(3);
        const seqsOf = (file: string): number[] => main.filter((e) => e.event_type === "xray.model.tensors" && tableAttrs(e).model_file === file && tableAttrs(e).part === 0).map((e) => tableAttrs(e).table_seq);
        expect(seqsOf("synthetic-xray-12l.gguf")).toEqual([1, 2, 1, 2]);
        expect(seqsOf("synthetic-xray-aux.gguf")).toEqual([1, 2, 3]);
        expect(session.ticks).toHaveLength(14);
        expect(session.ticks[13]!.eventCount).toBe(session.events.length);
        expect(session.ticks.map((t) => t.models.map((m) => m.tensors.length))).toEqual(Array.from({ length: 14 }, () => [48, 30]));
        // The re-map starts the totals over: what faulted before it is gone, what faults after it counts from 0.
        const total = (tick: number): number => session.ticks[tick]!.models[0]!.tensors.reduce((sum, t) => sum + (t.hardFaultsTotal ?? 0), 0);
        expect(total(7)).toBe(0);
        expect(total(13)).toBeGreaterThan(0);
    });
});

describe("buildXray3dView on the fixture", () => {
    const session = xrayFixtureSession();
    const events = session.events;
    const layers = 12;
    const total = 3 + layers * 9;
    const idx = (pred: (e: ObservatoryEvent) => boolean): number[] => events.flatMap((e, i) => (pred(e) ? [i] : []));
    const tensorEvents = (tableSeq: number): number[] => idx((e) => e.event_type === "xray.model.tensors" && tableAttrs(e).table_seq === tableSeq);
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
        for (const i of kf2) for (const t of tableAttrs(events[i]!).tensors) expected.set(t.tensor as string, t.resident_ratio as number);
        for (let i = lastKf2 + 1; i < events.length; i += 1) {
            const e = events[i]!;
            if (e.event_type !== "xray.tensors.changed") continue;
            for (const c of (e.attributes as { changes: { tensor: string; to: number }[] }).changes) expected.set(c.tensor, c.to);
        }
        for (const t of m.tensors) expect(t.ratio, t.name).toBe(expected.get(t.name));
        // Every tensor names an event that is in the evidence map, and that event is on the main stream.
        for (const t of m.tensors) expect(view.events.get(t.evidenceId), t.name).toSatisfy((e: ObservatoryEvent | undefined) => e !== undefined && isMain(e));
        expect(view.events.get(m.latestEventId)).toBeDefined();
    });

    it("tensors carry the fixture's cumulative faults, zeros included", () => {
        const m = buildXray3dView(events).models[0]!;
        const truth = session.ticks[session.ticks.length - 1]!.models[0]!;
        expect(m.tensors.map((t) => [t.name, t.faultsTotal, t.faultBytesTotal])).toEqual(truth.tensors.map((t) => [t.tensor, t.hardFaultsTotal, t.hardFaultBytesTotal]));
        // Two layers of nine tensors faulted back in; every other tensor is a traced 0, not unknown.
        expect(m.tensors.filter((t) => (t.faultsTotal ?? 0) > 0)).toHaveLength(18);
        expect(m.tensors.filter((t) => t.faultsTotal === 0 && t.faultBytesTotal === 0)).toHaveLength(total - 18);
        const faulted = m.tensors.find((t) => (t.faultsTotal ?? 0) > 0)!;
        expect(faulted.faultBytesTotal).toBeGreaterThan(0);
        // Nothing faults in the last tick.
        expect(m.tensors.some((t) => t.faultedNow)).toBe(false);
    });

    it("the cursor just after a fault event: exactly its tensors pulse, and not one tick later", () => {
        const at0 = idx((e) => e.event_type === "xray.faults.tensors")[0]!;
        const names = (events[at0]!.attributes as { tensors: { tensor: string }[] }).tensors.map((t) => t.tensor);
        // Two cold layers of nine tensors come back.
        expect(names).toHaveLength(18);
        const now = only(events.slice(0, at0 + 1));
        expect(now.tensors.filter((t) => t.faultedNow).map((t) => t.name)).toEqual(names);
        // The next tick's residency sample ends the pulse; the second fault tick (two ticks on) pulses the same
        // tensors again, and the tick after that nobody.
        const samples = idx((e) => e.event_type === "xray.residency.sample").filter((i) => i > at0);
        const pulsingAt = (end: number): string[] => only(events.slice(0, end)).tensors.filter((t) => t.faultedNow).map((t) => t.name);
        expect(pulsingAt(samples[0]!)).toEqual(names);
        expect(pulsingAt(samples[0]! + 1)).toEqual([]);
        expect(pulsingAt(samples[1]!)).toEqual([]);
        expect(pulsingAt(samples[2]!)).toEqual(names);
        expect(pulsingAt(samples[3]!)).toEqual([]);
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
        expect(kf1.length).toBe(Math.ceil(total / TABLE_CHUNK));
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
        const first = tableAttrs(events[kf1[0]!]!).tensors[0]!;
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
        for (const i of kf2) for (const t of tableAttrs(events[i]!).tensors) kfValue.set(t.tensor as string, t.resident_ratio as number);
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
        for (const t of partial.tensors) {
            if (lastChange.has(t.name)) expect(t.ratio, t.name).toBe(lastChange.get(t.name));
        }
        expect(partial.tensors.some((t) => lastChange.has(t.name))).toBe(true);
    });

    it("a main-stream suffix without xray.model.mapped takes architecture, layer count and SI model from the table", () => {
        const mapped = idx((e) => e.event_type === "xray.model.mapped")[0]!;
        expect(mapped).toBeLessThan(kf1[0]!);
        const suffix = events.slice(mapped + 1);
        expect(suffix.some((e) => e.event_type === "xray.model.mapped")).toBe(false);
        // With the samples stream, and with the main stream alone (nothing else states the layer count).
        for (const list of [suffix, suffix.filter(isMain)]) {
            const m = only(list);
            expect([m.mode, m.tableSeq, m.tensorCount]).toEqual(["tensors", 2, total]);
            expect(m.architecture).toBe("llama");
            expect(m.layerCount).toBe(layers);
            expect(m.siModel).toBe("synthetic-llama");
            expect(m.unmapped).toBe(false);
            expect(m.modelFile).toBe("synthetic-xray-12l.gguf");
        }
        // The full history says the same through xray.model.mapped.
        const full = only(events);
        expect([full.architecture, full.layerCount, full.siModel]).toEqual(["llama", layers, "synthetic-llama"]);
    });
});

describe("buildXray3dView: tables, changes and totals", () => {
    it("is absent without xray events", () => {
        const view = buildXray3dView([at(1, "request.started")]);
        expect(view.present).toBe(false);
        expect(view.models).toEqual([]);
        expect(view.gpu).toEqual([]);
    });

    it("applies changes after the keyframe, ignores unknown tensors and earlier changes", () => {
        const m = build([
            xr(1, "xray.model.mapped", MAPPED),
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
        const m = build([table(1, 1, 1, 2, [row("c", 0), row("d", 0)], 4), table(2, 1, 0, 2, [row("a", 0), row("b", 0)], 4)]);
        expect(m.tensors.map((t) => t.name)).toEqual(["a", "b", "c", "d"]);
        expect(m.tableSeq).toBe(1);
        expect(m.tableComplete).toBe(true);
    });

    it("an incomplete newer table keeps the older complete one", () => {
        const m = build([table(1, 1, 0, 1, [row("a", 0.3)]), table(2, 2, 0, 2, [row("a", 0.9), row("b", 0.9)], 4)]);
        expect(m.tableSeq).toBe(1);
        expect(m.tableComplete).toBe(true);
        expect(m.tensorCount).toBe(1);
        expect(tensorOf(m, "a").ratio).toBe(0.3);
    });

    it("does not throw on malformed attributes", () => {
        const events = seq([
            xr(1, "xray.model.mapped", { ...FILE }),
            xr(2, "xray.model.tensors", { ...FILE, table_seq: "1", part: 0, parts: 1, tensors: [] }),
            xr(3, "xray.model.tensors", { ...FILE, table_seq: 1, part: 0, parts: 0, tensors: [] }),
            xr(4, "xray.model.tensors", { ...FILE, table_seq: 1, part: 5, parts: 2, tensors: [] }),
            xr(5, "xray.model.tensors", { ...FILE, table_seq: 1, part: 0, parts: 1, tensor_count: 1, tensors: "nope" }),
            xr(6, "xray.model.tensors", {
                ...FILE,
                table_seq: 2,
                part: 0,
                parts: 1,
                tensor_count: 1,
                architecture: 7,
                layer_count: "many",
                tensors: [null, 7, "x", { tensor: 5 }, { tensor: "ok", resident_ratio: "high", bytes: -4, layer: "x", group: 3, type: null, hard_faults_total: "2" }],
            }),
            xr(7, "xray.tensors.changed", { ...FILE, changes: "x" }),
            xr(8, "xray.tensors.changed", { ...FILE, changes: [{ tensor: 1 }, { tensor: "ok", to: "x" }, { tensor: "ok", to: 7 }] }),
            xr(9, "xray.faults.tensors", { ...FILE, tensors: 4 }),
            xr(10, "xray.faults.tensors", { ...FILE, tensors: [null, { tensor: "ok" }, { tensor: "ok", hard_faults: "1", hard_faults_total: "3" }, { tensor: "ok", hard_faults_total: 3 }] }),
            sample(11, "xray.residency.sample", { ...FILE, layers: "x" }),
            sample(12, "xray.gpu.sample", { adapters: "x", engines: 3 }),
        ]);
        expect(() => buildXray3dView(events)).not.toThrow();
        const m = only(events);
        expect(m.tableSeq).toBe(2);
        expect(m.architecture).toBeNull();
        expect(m.layerCount).toBe(0);
        const ok = tensorOf(m, "ok");
        expect(ok.ratio).toBe(1);
        expect(ok.bytes).toBe(0);
        expect(ok.layer).toBe(-1);
        expect(ok.group).toBe("other");
        // The row's total was not a number (unknown); the entry's total is known, its bytes are not.
        expect(ok.faultsTotal).toBe(3);
        expect(ok.faultBytesTotal).toBeNull();
        // An entry without a positive hard_faults does not pulse.
        expect(ok.faultedNow).toBe(false);
    });

    it("K1: totals come from the table rows when no fault event is visible", () => {
        const m = build([xr(1, "xray.model.mapped", MAPPED), table(2, 1, 0, 1, [traced("a", 1, 2, 8192), traced("b", 1, 7, 28_672)]), residency(3)]);
        expect([tensorOf(m, "a").faultsTotal, tensorOf(m, "a").faultBytesTotal]).toEqual([2, 8192]);
        expect([tensorOf(m, "b").faultsTotal, tensorOf(m, "b").faultBytesTotal]).toEqual([7, 28_672]);
        expect(m.tensors.some((t) => t.faultedNow)).toBe(false);
    });

    it("K2: a row without the total fields is unknown (null); a row with 0 is 0", () => {
        const m = build([xr(1, "xray.model.mapped", MAPPED), table(2, 1, 0, 1, [row("a", 1), traced("b", 1, 0, 0)])]);
        expect([tensorOf(m, "a").faultsTotal, tensorOf(m, "a").faultBytesTotal]).toEqual([null, null]);
        expect([tensorOf(m, "b").faultsTotal, tensorOf(m, "b").faultBytesTotal]).toEqual([0, 0]);
    });

    it("K3: an entry before the table never counts, an entry after it does (the larger of row and entry)", () => {
        const events = [
            xr(1, "xray.model.mapped", MAPPED),
            faults(2, [["a", 99, 99, 99_000], ["b", 99, 99, 99_000]]),
            table(3, 1, 0, 1, [traced("a", 1, 2, 2000), traced("b", 1, 4, 4000), row("c", 1)]),
        ];
        const before = build([...events]);
        expect([tensorOf(before, "a").faultsTotal, tensorOf(before, "a").faultBytesTotal]).toEqual([2, 2000]);
        expect(tensorOf(before, "a").evidenceId).toBe(events[2]!.event_id);

        const later = faults(4, [["a", 3, 5, 5000], ["b", 1, 3, 3000], ["c", 6, 6, 6000]]);
        const after = build([...events, later]);
        expect([tensorOf(after, "a").faultsTotal, tensorOf(after, "a").faultBytesTotal]).toEqual([5, 5000]);
        // An entry smaller than the row does not lower the total.
        expect([tensorOf(after, "b").faultsTotal, tensorOf(after, "b").faultBytesTotal]).toEqual([4, 4000]);
        // Rows without totals, then an entry: that tensor's total is known.
        expect([tensorOf(after, "c").faultsTotal, tensorOf(after, "c").faultBytesTotal]).toEqual([6, 6000]);
        expect(tensorOf(after, "a").evidenceId).toBe(later.event_id);
    });

    it("K4: unmapped then mapped starts over, and the new mapping's table_seq 1 is accepted after an old seq 7", () => {
        const old = [
            xr(1, "xray.model.mapped", MAPPED),
            table(2, 7, 0, 1, [traced("a", 0.4, 50, 50_000), traced("b", 0.4, 50, 50_000)]),
            changed(3, [["a", 0.6]]),
            faults(4, [["a", 10, 60, 60_000]]),
        ];
        const was = build([...old]);
        expect([was.tableSeq, tensorOf(was, "a").ratio, tensorOf(was, "a").faultsTotal]).toEqual([7, 0.6, 60]);

        const remapped = [...old, xr(5, "xray.model.unmapped", MAPPED), xr(6, "xray.model.mapped", MAPPED), residency(7)];
        const m = build([...remapped]);
        expect(m.mode).toBe("layers");
        expect(m.tensors).toEqual([]);
        expect(m.tableSeq).toBeNull();
        expect(m.tableComplete).toBe(false);
        expect(m.unmapped).toBe(false);

        // The new mapping's own table (seq restarts at 1) is used, with its own rows and only its own changes.
        const again = build([...remapped, table(8, 1, 0, 1, [traced("a", 0.1, 1, 1000), traced("b", 0.1, 0, 0)]), changed(9, [["b", 0.2]])]);
        expect(again.tableSeq).toBe(1);
        expect(again.tableComplete).toBe(true);
        expect([tensorOf(again, "a").ratio, tensorOf(again, "a").faultsTotal, tensorOf(again, "a").faultBytesTotal]).toEqual([0.1, 1, 1000]);
        expect([tensorOf(again, "b").ratio, tensorOf(again, "b").faultsTotal]).toEqual([0.2, 0]);

        // Unmapped alone clears the table and marks the model; mapped alone (a different file at the same address) clears it too.
        const gone = build([...old, xr(5, "xray.model.unmapped", MAPPED)]);
        expect(gone.unmapped).toBe(true);
        expect(gone.tensors).toEqual([]);
        expect(build([...old, xr(5, "xray.model.mapped", MAPPED)]).tensors).toEqual([]);
    });

    it("K5: a gap in the main-stream sequence makes per-tensor values unknown until the next complete table", () => {
        const numbered = seq([
            xr(1, "xray.model.mapped", MAPPED),
            table(2, 1, 0, 1, [traced("a", 0.4, 1), traced("b", 0.4, 1)]),
            residency(3),
            xr(4, "xray.tensors.changed", { ...FILE, changes: [] }),
            residency(5),
            changed(6, [["a", 0.9]]),
            faults(7, [["b", 4, 5, 20_480]]),
            residency(8),
            table(9, 2, 0, 1, [traced("a", 0.7, 3), traced("b", 0.7, 6)]),
            changed(10, [["b", 0.8]]),
        ]);
        // The whole history: table 2 and the change after it.
        const whole = only(numbered);
        expect([whole.tableSeq, tensorOf(whole, "a").ratio, tensorOf(whole, "b").ratio, tensorOf(whole, "b").faultsTotal]).toEqual([2, 0.7, 0.8, 6]);
        const upTo = (n: number, skip: number): ObservatoryEvent[] => numbered.slice(0, n).filter((_, i) => i !== skip);

        // Without a gap, before table 2: table 1 with the change and the entry on top.
        const contiguous = only(numbered.slice(0, 8));
        expect([contiguous.tableSeq, tensorOf(contiguous, "a").ratio, tensorOf(contiguous, "b").faultsTotal]).toEqual([1, 0.9, 5]);

        // The main event at index 3 is missing: the change and the entry after the gap have nothing to stand on.
        const gap = only(upTo(8, 3));
        expect(gap.tensors).toEqual([]);
        expect(gap.tableSeq).toBeNull();
        expect(gap.mode).toBe("layers");
        expect(gap.tableComplete).toBe(false);

        // The next complete table is the new base; nothing from before the gap comes back.
        const recovered = only(upTo(numbered.length, 3));
        expect([recovered.tableSeq, tensorOf(recovered, "a").ratio, tensorOf(recovered, "b").ratio]).toEqual([2, 0.7, 0.8]);
        expect([tensorOf(recovered, "a").faultsTotal, tensorOf(recovered, "b").faultsTotal]).toEqual([3, 6]);

        // A gap in the samples stream alone (the sample at index 4 is missing) resets nothing.
        const samplesGap = only(upTo(8, 4));
        expect([samplesGap.tableSeq, tensorOf(samplesGap, "a").ratio, tensorOf(samplesGap, "b").faultsTotal]).toEqual([1, 0.9, 5]);
        // Nor does the samples stream's own numbering, which runs beside the main one.
        expect(numbered.filter(isMain).map((e) => e.sequence)).toEqual([0, 1, 2, 3, 4, 5, 6]);
        expect(numbered.filter((e) => !isMain(e)).map((e) => e.sequence)).toEqual([0, 1, 2]);
    });

    it("a main-stream gap resets every model of that producer, and only that producer", () => {
        const other = { model: "n", model_file: "n.gguf" };
        const foreign = (ms: number, n: number, type: string, attributes: Record<string, unknown>): ObservatoryEvent =>
            at(ms, type, { producer: { ...producer, instance_id: "xr-ffffffffffff" }, sequence: n, event_id: `xr-ffffffffffff-${n}`, attributes: attributes as ObservatoryEvent["attributes"] });
        const numbered = seq([
            table(1, 1, 0, 1, [row("a", 0.4)]),
            table(2, 1, 0, 1, [row("x", 0.4)], 1, other),
            xr(3, "xray.attached", { pid: 1 }),
            changed(4, [["a", 0.9]]),
        ]);
        const theirs = [foreign(1, 0, "xray.model.tensors", { ...FILE, table_seq: 1, part: 0, parts: 1, tensor_count: 1, tensors: [row("z", 0.4)] }), foreign(5, 1, "xray.attached", { pid: 2 })];
        const all = [...numbered.filter((_, i) => i !== 2), ...theirs].sort((p, q) => p.mono_ns - q.mono_ns);
        const view = buildXray3dView(all);
        const count = (instance: string, file: string): number => view.models.find((m) => m.instance === instance && m.modelFile === file)!.tensors.length;
        expect([count(INSTANCE, "m.gguf"), count(INSTANCE, "n.gguf")]).toEqual([0, 0]);
        expect(count("xr-ffffffffffff", "m.gguf")).toBe(1);
        // With the missing event in place both models of the first producer are there.
        const whole = buildXray3dView([...numbered, ...theirs].sort((p, q) => p.mono_ns - q.mono_ns));
        expect(whole.models.map((m) => m.tensors.length).sort()).toEqual([1, 1, 1]);
    });

    it("an event of the X-ray producer that is not an xray.* event still counts in its main sequence", () => {
        const m = build([table(1, 1, 0, 1, [row("a", 0.4)]), xr(2, "producer.heartbeat", {}), changed(3, [["a", 0.9]])]);
        expect(tensorOf(m, "a").ratio).toBe(0.9);
    });

    it("K6: a suffix that starts in the middle of a table gives no tensors", () => {
        const parts = [
            table(1, 1, 0, 3, [row("a", 0.1), row("b", 0.1)], 6),
            table(2, 1, 1, 3, [row("c", 0.1), row("d", 0.1)], 6),
            table(3, 1, 2, 3, [row("e", 0.1), row("f", 0.1)], 6),
        ];
        expect(build([...parts]).tensors.map((t) => t.name)).toEqual(["a", "b", "c", "d", "e", "f"]);
        const numbered = seq([...parts, changed(4, [["c", 0.5]]), residency(5)]);
        const m = only(numbered.slice(1));
        expect(m.tensors).toEqual([]);
        expect(m.tableComplete).toBe(false);
        expect(m.mode).toBe("layers");
        expect(m.tableSeq).toBeNull();
    });

    it("K6: every part present but rows that do not add up to tensor_count is not a table", () => {
        const short = build([table(1, 1, 0, 2, [row("a", 0.1), row("b", 0.1)], 5), table(2, 1, 1, 2, [row("c", 0.1), row("d", 0.1)], 5), residency(3)]);
        expect(short.tensors).toEqual([]);
        expect(short.tableComplete).toBe(false);
        expect(short.mode).toBe("layers");
        // Parts that carry no tensor_count cannot be checked, so they never complete a table.
        const uncounted = build([xr(1, "xray.model.tensors", { ...FILE, table_seq: 1, part: 0, parts: 1, tensors: [row("a", 0.1)] })]);
        expect([uncounted.tensors.length, uncounted.tableComplete, uncounted.mode]).toEqual([0, false, "none"]);
        // A row that cannot be read (no name) is not counted either.
        const unreadable = build([table(1, 1, 0, 1, [row("a", 0.1), { layer: 0 }])]);
        expect([unreadable.tensors.length, unreadable.tableComplete]).toEqual([0, false]);
    });
});

describe("buildXray3dView: the fault pulse (faultedNow)", () => {
    const start = (): ObservatoryEvent[] => [xr(1, "xray.model.mapped", MAPPED), table(2, 1, 0, 1, [traced("a", 1, 0), traced("b", 1, 0), traced("c", 1, 0)])];
    const pulsing = (m: Xray3dModel): string[] => m.tensors.filter((t) => t.faultedNow).map((t) => t.name);

    it("K7a: two fault events in one tick pulse the union of their tensors", () => {
        const m = build([...start(), residency(1000), faults(1001, [["a", 2, 2, 8192]]), faults(1002, [["b", 1, 1, 4096]])]);
        expect(pulsing(m)).toEqual(["a", "b"]);
        expect([tensorOf(m, "a").faultsTotal, tensorOf(m, "b").faultsTotal, tensorOf(m, "c").faultsTotal]).toEqual([2, 1, 0]);
    });

    it("K7b: with 100 ms ticks, the next residency sample without a fault event ends the pulse", () => {
        const tick = [...start(), residency(1000), faults(1001, [["a", 2, 2, 8192]])];
        expect(pulsing(build([...tick]))).toEqual(["a"]);
        const next = build([...tick, residency(1100)]);
        expect(pulsing(next)).toEqual([]);
        // The total stays.
        expect(tensorOf(next, "a").faultsTotal).toBe(2);
        // And a fault in that next tick pulses only its own tensor.
        expect(pulsing(build([...tick, residency(1100), faults(1101, [["c", 1, 1, 4096]])]))).toEqual(["c"]);
    });

    it("K7c: a fault event with the residency sample's own mono_ns pulses, in either list order", () => {
        const head = seq(start());
        const s = seq([residency(1000)])[0]!;
        const f = faults(1000, [["a", 1, 1, 4096]]);
        f.sequence = 2;
        f.event_id = `${INSTANCE}-2`;
        expect(f.mono_ns).toBe(s.mono_ns);
        expect(pulsing(only([...head, s, f]))).toEqual(["a"]);
        expect(pulsing(only([...head, f, s]))).toEqual(["a"]);
        // One nanosecond earlier than the sample is the tick before: no pulse, in either order.
        const early = { ...f, mono_ns: s.mono_ns - 1 };
        expect(pulsing(only([...head, early, s]))).toEqual([]);
        expect(pulsing(only([...head, s, early]))).toEqual([]);
    });

    it("K7d: table parts after the fault event in the same tick keep the pulse", () => {
        const m = build([
            ...start(),
            residency(1000),
            faults(1001, [["a", 3, 3, 12_288]]),
            table(1002, 2, 0, 2, [traced("a", 1, 3, 12_288), traced("b", 1, 0, 0)], 3),
            table(1003, 2, 1, 2, [traced("c", 1, 0, 0)], 3),
        ]);
        expect(m.tableSeq).toBe(2);
        expect(pulsing(m)).toEqual(["a"]);
        expect(tensorOf(m, "a").faultsTotal).toBe(3);
    });

    it("K7e: no residency sample visible, no pulse", () => {
        const m = build([...start(), faults(1001, [["a", 2, 2, 8192]])]);
        expect(pulsing(m)).toEqual([]);
        expect(tensorOf(m, "a").faultsTotal).toBe(2);
        // Another model's residency sample is not this model's tick.
        const view = buildXray3dView(seq([...start(), residency(1000, [1], { model: "n", model_file: "n.gguf" }), faults(1001, [["a", 2, 2, 8192]])]));
        expect(view.models).toHaveLength(2);
        expect(pulsing(view.models.find((x) => x.key === `${INSTANCE}|m.gguf`)!)).toEqual([]);
    });

    it("an entry pulses only with hard_faults above 0, and a reset drops the pulse", () => {
        const zero = build([...start(), residency(1000), xr(1001, "xray.faults.tensors", { ...FILE, tensors: [{ tensor: "a", hard_faults: 0, hard_faults_total: 4, hard_fault_bytes_total: 1 }, { tensor: "b", hard_faults_total: 4 }] })]);
        expect(pulsing(zero)).toEqual([]);
        expect(tensorOf(zero, "a").faultsTotal).toBe(4);
        const remapped = build([...start(), residency(1000), faults(1001, [["a", 1, 1, 4096]]), xr(1002, "xray.model.mapped", MAPPED), table(1003, 1, 0, 1, [traced("a", 1, 0)])]);
        expect(pulsing(remapped)).toEqual([]);
    });

    it("evidence is the newest main-stream event about the tensor: its table part, then a change or a fault entry", () => {
        const events = seq([...start(), residency(1000), faults(1001, [["a", 1, 1, 4096]]), changed(1002, [["b", 0.5]]), residency(2000)]);
        const m = only(events);
        expect(tensorOf(m, "a").evidenceId).toBe(events[3]!.event_id);
        expect(tensorOf(m, "b").evidenceId).toBe(events[4]!.event_id);
        expect(tensorOf(m, "c").evidenceId).toBe(events[1]!.event_id);
        // A newer table is newer evidence for every tensor it lists.
        const next = seq([...events, table(2001, 2, 0, 1, [traced("a", 1, 1), traced("b", 0.5, 0), traced("c", 1, 0)])]);
        const kf = only(next);
        expect(new Set(kf.tensors.map((t) => t.evidenceId))).toEqual(new Set([next[next.length - 1]!.event_id]));
        expect(buildXray3dView(next).events.get(tensorOf(kf, "a").evidenceId)).toBe(next[next.length - 1]);
    });
});

describe("buildXray3dView: models and GPU", () => {
    it("lists models most recently sampled first and keeps instances apart", () => {
        const other = { ...producer, instance_id: "xr-ffffffffffff" };
        const a = xr(1, "xray.model.mapped", { model: "a", model_file: "a.gguf" });
        const b = at(2, "xray.model.mapped", { producer: other, attributes: { model: "b", model_file: "b.gguf" } });
        const rb = at(3, "xray.residency.sample", { producer: { ...other, stream: "samples" }, attributes: { model: "b", model_file: "b.gguf", layers: [1] } });
        const ra = sample(9, "xray.residency.sample", { model: "a", model_file: "a.gguf", layers: [1] });
        const view = buildXray3dView(seq([a, b, rb, ra]));
        expect(view.models.map((m) => m.modelFile)).toEqual(["a.gguf", "b.gguf"]);
        expect(view.models[0]!.lastSampleNs).toBe(9_000_000);
        expect(view.models[0]!.key).toBe("xr-0123456789ab|a.gguf");
    });

    it("deduplicates GPU adapters by luid", () => {
        const gpu = (ms: number, inst: string) =>
            at(ms, "xray.gpu.sample", {
                producer: { ...producer, instance_id: inst, stream: "samples" },
                attributes: { adapters: [{ luid: "L", name: "GPU", dedicated_total_bytes: 10, process_dedicated_bytes: 1, process_shared_bytes: 0 }], engines: [] },
            });
        const view = buildXray3dView(seq([gpu(1, "xr-1"), gpu(2, "xr-2")]));
        expect(view.gpu).toHaveLength(1);
    });

    it("group order constant", () => {
        expect(XRAY3D_GROUP_ORDER).toEqual(["attn", "ffn", "ssm", "norm", "other"]);
    });
});

describe("buildXray3dView: independent stream suffixes of one fixture history", () => {
    // Two models of one producer, a re-map of the first at tick 7, keyframes at ticks 5 and 11, faults at ticks 8 and 10.
    const session = xrayFixtureSession({ layers: 5, ticks: 14, models: 2, keyframeTicks: [5, 11], remapTick: 7 });
    const FILES = ["synthetic-xray-12l.gguf", "synthetic-xray-aux.gguf"];
    const values = (m: Xray3dModel | undefined): unknown[] => (m ? m.tensors.map((t) => [t.name, t.ratio, t.faultsTotal, t.faultBytesTotal]) : []);

    /** `history` without the first `mainCut` main events and the first `samplesCut` samples events, in the same order. */
    function cut(history: readonly ObservatoryEvent[], mainCut: number, samplesCut: number): ObservatoryEvent[] {
        let main = 0;
        let samples = 0;
        return history.filter((e) => (isMain(e) ? (main += 1) > mainCut : (samples += 1) > samplesCut));
    }

    /** Main-stream index of part 0 of each model's newest table in `history` (-1 when it has none). */
    function lastTableStart(history: readonly ObservatoryEvent[], file: string): number {
        let found = -1;
        history.filter(isMain).forEach((e, i) => {
            if (e.event_type === "xray.model.tensors" && tableAttrs(e).model_file === file && tableAttrs(e).part === 0) found = i;
        });
        return found;
    }

    it("the history has what the tests below rely on", () => {
        const main = session.events.filter(isMain);
        // Both models have tables of two parts, and after the re-map the first model has changes and fault entries on top of its table.
        for (const file of FILES) expect(main.filter((e) => e.event_type === "xray.model.tensors" && tableAttrs(e).model_file === file).every((e) => tableAttrs(e).parts === 2)).toBe(true);
        const afterRemap = main.slice(main.findIndex((e) => e.event_type === "xray.model.unmapped"));
        expect(afterRemap.some((e) => e.event_type === "xray.faults.tensors" && (e.attributes as { model_file: string }).model_file === FILES[0])).toBe(true);
        expect(afterRemap.some((e) => e.event_type === "xray.tensors.changed" && (e.attributes as { model_file: string }).model_file === FILES[0])).toBe(true);
        const t10 = session.ticks[10]!.models[0]!;
        expect(t10.tableSeq).toBe(1);
        expect(t10.tensors.some((t) => (t.hardFaultsTotal ?? 0) > 0)).toBe(true);
    });

    it("K8: cutting the main and the samples prefix independently never changes ratios or totals while main holds a complete table", () => {
        let held = 0;
        let lost = 0;
        // At the end of tick 10 (tables with changes and entries on top) and at the end (fresh keyframes).
        for (const count of [session.ticks[10]!.eventCount, session.events.length]) {
            const history = session.events.slice(0, count);
            const mainCount = history.filter(isMain).length;
            const samplesCount = history.length - mainCount;
            const whole = buildXray3dView(history);
            const full = FILES.map((file) => JSON.stringify(values(whole.models.find((m) => m.modelFile === file))));
            const start = FILES.map((file) => lastTableStart(history, file));
            for (const f of FILES.keys()) {
                expect(whole.models.find((m) => m.modelFile === FILES[f])!.tensors.length).toBeGreaterThan(24);
                expect(start[f]).toBeGreaterThan(0);
            }
            for (let i = 0; i <= mainCount; i += 1) {
                for (let j = 0; j <= samplesCount; j += 1) {
                    const view = buildXray3dView(cut(history, i, j));
                    for (const f of FILES.keys()) {
                        const got = JSON.stringify(values(view.models.find((m) => m.modelFile === FILES[f])));
                        const where = `${FILES[f]!}: ${count} events, main -${i}, samples -${j}`;
                        if (i <= start[f]!) {
                            held += 1;
                            if (got !== full[f]) expect(JSON.parse(got), where).toEqual(JSON.parse(full[f]!));
                        } else {
                            lost += 1;
                            if (got !== "[]") expect(JSON.parse(got), where).toEqual([]);
                        }
                    }
                }
            }
        }
        expect(held).toBeGreaterThan(1000);
        expect(lost).toBeGreaterThan(100);
    });

    it("K9: every main-stream suffix gives either no per-tensor data or exactly what the fixture last sent", () => {
        let truths = 0;
        let nothing = 0;
        // The second history re-maps while the first mapping still has only its table_seq 1: the new table has the same seq.
        const direct = xrayFixtureSession({ layers: 5, ticks: 14, models: 2, keyframeTicks: [11], remapTick: 7 });
        for (const [source, tick] of [session, direct].flatMap((h) => h.ticks.map((t) => [h, t] as const))) {
            const history = source.events.slice(0, tick.eventCount);
            const mainCount = history.filter(isMain).length;
            for (let i = 0; i <= mainCount; i += 1) {
                const view = buildXray3dView(cut(history, i, 0));
                for (const truth of tick.models) {
                    const m = view.models.find((x) => x.modelFile === truth.modelFile);
                    const where = `${source === direct ? "direct re-map, " : ""}${truth.modelFile} tick ${tick.tick} main -${i}`;
                    if (!m || m.tensors.length === 0) {
                        // The whole history always has every model's table.
                        expect(i, where).toBeGreaterThan(0);
                        expect(m?.tableSeq ?? null, where).toBeNull();
                        nothing += 1;
                        continue;
                    }
                    truths += 1;
                    expect(m.tableSeq, where).toBe(truth.tableSeq);
                    const want = truth.tensors.map((t) => [t.tensor, t.ratio, t.hardFaultsTotal, t.hardFaultBytesTotal]);
                    if (JSON.stringify(values(m)) !== JSON.stringify(want)) expect(values(m), where).toEqual(want);
                }
            }
        }
        expect(truths).toBeGreaterThan(200);
        expect(nothing).toBeGreaterThan(100);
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
    it("builds 2000 tensors (84 table parts) and 20,000 events well under a second", () => {
        const tensorCount = 2000;
        const names = Array.from({ length: tensorCount }, (_, i) => `blk.${Math.floor(i / 9)}.t${i}.weight`);
        const rows = names.map((n, i) => ({ ...traced(n, 0.5, 0, 0), layer: Math.floor(i / 9) }));
        const parts = Math.ceil(tensorCount / TABLE_CHUNK);
        expect(parts).toBe(84);
        const events: ObservatoryEvent[] = [xr(1, "xray.model.mapped", { ...FILE, layer_count: 223 })];
        for (let p = 0; p < parts; p += 1) events.push(table(2 + p, 1, p, parts, rows.slice(p * TABLE_CHUNK, (p + 1) * TABLE_CHUNK), tensorCount));
        let ms = 1000;
        while (events.length < 20_000) {
            ms += 1;
            const k = events.length % 3;
            const base = (events.length * 7) % (tensorCount - 32);
            if (k === 0) events.push(residency(ms, Array.from({ length: 223 }, () => 0.5)));
            else if (k === 1) events.push(changed(ms, names.slice(base, base + 32).map((n, i) => [n, (i % 10) / 10] as [string, number])));
            else events.push(faults(ms, names.slice(base, base + 32).map((n, i) => [n, 1, events.length + i, 4096] as [string, number, number, number])));
        }
        seq(events);
        const t0 = performance.now();
        const view = buildXray3dView(events);
        const elapsed = performance.now() - t0;
        console.log(`xray3d scale: ${events.length} events, ${tensorCount} tensors, ${parts} table parts -> ${elapsed.toFixed(1)} ms`);
        const m = view.models[0]!;
        expect(m.mode).toBe("tensors");
        expect(m.tensorCount).toBe(tensorCount);
        // The changes and entries were applied, not dropped by a false gap.
        expect(m.tensors.some((t) => (t.faultsTotal ?? 0) > 0)).toBe(true);
        expect(m.tensors.some((t) => t.ratio !== 0.5)).toBe(true);
        expect(elapsed).toBeLessThan(1500);
    });
});
