import { describe, expect, it } from "vitest";
import { MAX_ATTRIBUTE_ARRAY_LENGTH, MAX_ATTRIBUTE_NODES, type ObservatoryEvent } from "../../src/protocol/events";
import { validateEvent } from "../../src/protocol/validate";
import { buildXray3dView, XRAY3D_CHANGE_MIN, XRAY3D_GROUP_ORDER, xray3dStamp, xrayPredatesTables, type Xray3dModel } from "../../src/xray3d/model";
import { buildXrayView } from "../../src/xray/model";
import { DEFAULT_INSTANCE_ID, TABLE_CHUNK, xrayFixtureEvents, xrayFixtureSession } from "../../scripts/xray-fixture-events.mjs";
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
        // 24 rows of 8 fields, the rows, the array, 11 or 12 top-level fields (`mapping` among them) and the attributes object itself.
        const linked = full(two, "synthetic-xray-12l.gguf");
        expect(linked.attributes).toHaveProperty("si_model", "synthetic-llama");
        expect(linked.attributes).toHaveProperty("mapping", 1);
        expect(jsonValues(linked.attributes)).toBe(229);
        const unlinked = full(two, "synthetic-xray-aux.gguf");
        expect(unlinked.attributes).not.toHaveProperty("si_model");
        expect(unlinked.attributes).toHaveProperty("mapping", 2);
        expect(jsonValues(unlinked.attributes)).toBe(228);
        // Without the two totals per row: 48 fewer.
        expect(jsonValues(full(off, "synthetic-xray-12l.gguf").attributes)).toBe(181);
        expect(jsonValues(full(off, "synthetic-xray-aux.gguf").attributes)).toBe(180);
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

    const MODEL_EVENTS = ["xray.model.mapped", "xray.model.unmapped", "xray.model.tensors", "xray.tensors.changed", "xray.faults.tensors", "xray.residency.sample", "xray.faults.sample"];
    const mappingOf = (e: ObservatoryEvent): unknown => (e.attributes as { mapping?: unknown }).mapping;
    const fileOf = (e: ObservatoryEvent): unknown => (e.attributes as { model_file?: unknown }).model_file;

    it("every model event carries `mapping`: one id per mapping from 1, and a new one for a re-map", () => {
        const session = xrayFixtureSession({ layers: 5, ticks: 14, models: 2, keyframeTicks: [5, 11], remapTick: 7 });
        const list = session.events;
        const seen = new Set<string>();
        for (const e of list) {
            if (MODEL_EVENTS.includes(e.event_type)) {
                seen.add(e.event_type);
                expect(Number.isInteger(mappingOf(e)) && (mappingOf(e) as number) >= 1, e.event_type).toBe(true);
            } else {
                expect(e.attributes, e.event_type).not.toHaveProperty("mapping");
            }
        }
        expect([...seen].sort()).toEqual([...MODEL_EVENTS].sort());
        const announced = list.filter((e) => e.event_type === "xray.model.mapped" || e.event_type === "xray.model.unmapped").map((e) => [e.event_type, mappingOf(e), fileOf(e)]);
        expect(announced).toEqual([
            ["xray.model.mapped", 1, "synthetic-xray-12l.gguf"],
            ["xray.model.mapped", 2, "synthetic-xray-aux.gguf"],
            ["xray.model.unmapped", 1, "synthetic-xray-12l.gguf"],
            ["xray.model.mapped", 3, "synthetic-xray-12l.gguf"],
        ]);
        // An id is never reused and belongs to one file: nothing after the re-map carries 1, nothing before it 3.
        const remap = list.findIndex((e) => e.event_type === "xray.model.unmapped");
        expect(list.slice(remap + 1).some((e) => mappingOf(e) === 1)).toBe(false);
        expect(list.slice(0, remap).some((e) => mappingOf(e) === 3)).toBe(false);
        expect(new Set(list.filter((e) => mappingOf(e) === 2).map(fileOf))).toEqual(new Set(["synthetic-xray-aux.gguf"]));
        expect(session.ticks.map((t) => t.models.map((m) => m.mapping))).toEqual(Array.from({ length: 14 }, (_, tick) => [tick < 7 ? 1 : 3, 2]));
    });

    it("sameName: two mappings with one `model` and `model_file`, different tensor counts and residency", () => {
        const session = xrayFixtureSession({ layers: 6, ticks: 4, models: 2, sameName: true });
        for (const e of session.events) expect(validateEvent(e).ok, e.event_type).toBe(true);
        const named = session.events.filter((e) => MODEL_EVENTS.includes(e.event_type));
        expect(new Set(named.map((e) => `${(e.attributes as { model: string }).model}|${String(fileOf(e))}`))).toEqual(new Set(["synthetic-xray-12l|synthetic-xray-12l.gguf"]));
        expect(new Set(named.map(mappingOf))).toEqual(new Set([1, 2]));
        expect(session.ticks[3]!.models.map((m) => [m.model, m.modelFile, m.mapping, m.tensors.length])).toEqual([
            ["synthetic-xray-12l", "synthetic-xray-12l.gguf", 1, 3 + 6 * 9],
            ["synthetic-xray-12l", "synthetic-xray-12l.gguf", 2, 3 + 3 * 9],
        ]);
        const first = (mapping: number): number => (named.find((e) => e.event_type === "xray.residency.sample" && mappingOf(e) === mapping)!.attributes as { resident_ratio: number }).resident_ratio;
        expect(first(1)).toBeGreaterThan(0.9);
        expect(first(2)).toBeGreaterThan(0.5);
        expect(first(2)).toBeLessThan(0.7);
        // The option needs a second model, and the default fixture is the same as before it existed.
        expect(() => xrayFixtureEvents({ sameName: true })).toThrow(/sameName/);
        expect(xrayFixtureEvents({ models: 2, ticks: 3, sameName: false })).toEqual(xrayFixtureEvents({ models: 2, ticks: 3 }));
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
                // No usable row: the named one has no finite resident_ratio.
                tensors: [null, 7, "x", { tensor: 5 }, { tensor: "ok", resident_ratio: "high", bytes: -4, layer: "x", group: 3, type: null, hard_faults_total: "2" }],
            }),
            // One usable row: its ratio and size are finite numbers (out of range, so clamped); nothing else in it is.
            xr(6.5, "xray.model.tensors", {
                ...FILE,
                table_seq: 3,
                part: 0,
                parts: 1,
                tensor_count: 1,
                tensors: [{ tensor: "ok", resident_ratio: -0.5, bytes: -4, layer: "x", group: 3, type: null, hard_faults_total: "2" }],
            }),
            xr(7, "xray.tensors.changed", { ...FILE, changes: "x" }),
            xr(8, "xray.tensors.changed", { ...FILE, changes: [{ tensor: 1 }, { tensor: "ok", to: "x" }, { tensor: "ok", to: 7 }] }),
            xr(9, "xray.faults.tensors", { ...FILE, tensors: 4 }),
            xr(10, "xray.faults.tensors", { ...FILE, tensors: [null, { tensor: "ok" }, { tensor: "ok", hard_faults: "1", hard_faults_total: "3" }, { tensor: "ok", hard_faults_total: 3 }] }),
            sample(11, "xray.residency.sample", { ...FILE, layers: "x" }),
            sample(12, "xray.gpu.sample", { adapters: "x", engines: 3 }),
        ]);
        expect(() => buildXray3dView(events)).not.toThrow();
        // Up to table 2 (index 5): its only named row has no resident ratio, so it is not a row and the table is not complete.
        const unusable = only(events.slice(0, 6));
        expect([unusable.tensors.length, unusable.tableSeq, unusable.tableState]).toEqual([0, null, "interrupted"]);
        // Up to table 3 (index 6), before any change: the row's own values, clamped into range.
        const own = tensorOf(only(events.slice(0, 7)), "ok");
        expect([own.ratio, own.bytes, own.faultsTotal]).toEqual([0, 0, null]);
        // A change list that is not a list is ignored: the row's ratio stays.
        expect(tensorOf(only(events.slice(0, 8)), "ok").ratio).toBe(0);
        const m = only(events);
        expect(m.tableSeq).toBe(3);
        expect(m.architecture).toBeNull();
        expect(m.layerCount).toBe(0);
        const ok = tensorOf(m, "ok");
        // The last change entry (`to` 7, a finite number out of range) is clamped to 1 and replaces the row's 0.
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

    it("a row without a finite resident_ratio or bytes is not counted: its table never completes and nothing reads 0", () => {
        // The one-part case: one row is announced and the one sent has a name only.
        const bare = build([xr(1, "xray.model.mapped", MAPPED), xr(2, "xray.model.tensors", { ...FILE, table_seq: 1, part: 0, parts: 1, tensor_count: 1, tensors: [{ tensor: "a" }] }), residency(3)]);
        expect(bare.tensors).toEqual([]);
        expect([bare.mode, bare.tableSeq, bare.tableState, bare.tableComplete]).toEqual(["layers", null, "interrupted", false]);

        const unusable: [string, Record<string, unknown>][] = [
            ["ratio missing", { tensor: "b", layer: 0, group: "attn", type: "Q4_K", bytes: 1000 }],
            ["ratio a string", row("b", 0, { resident_ratio: "0.5" })],
            ["ratio null", row("b", 0, { resident_ratio: null })],
            ["ratio not finite", row("b", Number.NaN)],
            ["ratio infinite", row("b", Number.POSITIVE_INFINITY)],
            ["bytes missing", { tensor: "b", layer: 0, group: "attn", type: "Q4_K", resident_ratio: 0.5 }],
            ["bytes a string", row("b", 0.5, { bytes: "1000" })],
            ["bytes null", row("b", 0.5, { bytes: null })],
            ["bytes not finite", row("b", 0.5, { bytes: Number.NaN })],
        ];
        for (const [what, bad] of unusable) {
            // Two rows announced, one usable: the table does not add up, so not even the good row is shown.
            const m = build([xr(1, "xray.model.mapped", MAPPED), table(2, 1, 0, 1, [row("a", 0.4), bad], 2), residency(3)]);
            expect(m.tensors, what).toEqual([]);
            expect([m.mode, m.tableState, m.tableComplete], what).toEqual(["layers", "interrupted", false]);
        }
        // An earlier complete table stays in use while the newer one cannot complete.
        const kept = build([table(1, 1, 0, 1, [row("a", 0.3)]), table(2, 2, 0, 1, [{ tensor: "a", bytes: 1000 }])]);
        expect([kept.tableSeq, kept.tableState, tensorOf(kept, "a").ratio, tensorOf(kept, "a").bytes]).toEqual([1, "complete", 0.3, 1000]);
        // Finite values out of range are still usable: clamped, not dropped.
        const clamped = build([table(1, 1, 0, 1, [row("a", 1.5, { bytes: -1 }), row("b", -2)])]);
        expect(clamped.tensors.map((t) => [t.name, t.ratio, t.bytes])).toEqual([
            ["a", 1, 0],
            ["b", 0, 1000],
        ]);
    });

    it("a change entry whose `to` is not a finite number is ignored; a finite one out of range is clamped", () => {
        const head = [xr(1, "xray.model.mapped", MAPPED), table(2, 1, 0, 1, [row("a", 0.4), row("b", 0.4), row("c", 0.4)])];
        const ignored = xr(3, "xray.tensors.changed", {
            ...FILE,
            changes: [{ tensor: "a" }, { tensor: "a", to: null }, { tensor: "a", to: "0.9" }, { tensor: "a", to: Number.NaN }, { tensor: "a", to: Number.NEGATIVE_INFINITY }],
        });
        const m = build([...head, ignored]);
        expect(m.tensors.map((t) => t.ratio)).toEqual([0.4, 0.4, 0.4]);
        // Nothing was said about the tensor, so its evidence is still its table part.
        expect(tensorOf(m, "a").evidenceId).toBe(head[1]!.event_id);
        const out = build([...head, ignored, changed(4, [["b", 7], ["c", -3]])]);
        expect(out.tensors.map((t) => t.ratio)).toEqual([0.4, 1, 0]);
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

describe("buildXray3dView: why there is no tensor table (tableState)", () => {
    /** The same events as sent by a producer of another version. */
    const versioned = (events: ObservatoryEvent[], version: string): ObservatoryEvent[] => events.map((e) => ({ ...e, producer: { ...e.producer, version } }));
    const noTable = (): ObservatoryEvent[] => [xr(1, "xray.model.mapped", MAPPED), residency(2), changed(3, [["a", 0.5]]), residency(4)];

    it("reads the producer's version: only one that reads as a version below 0.2.0 predates tables", () => {
        for (const v of ["0.1.0", "0.1.99", "0.1", "0.0.9", "v0.1.9", "0.1.9-dev", "0.1.0+build.7", " 0.1.0 "]) expect(xrayPredatesTables(v), v).toBe(true);
        for (const v of ["0.2.0", "0.2", "v0.2.0", "0.2.1", "0.3.0", "0.10.0", "1.0.0", "12.0", "0.2.0-dev", "0.2.0+build.7", " 0.2.0 "]) expect(xrayPredatesTables(v), v).toBe(false);
        // What does not read as a version (a development build, a commit hash, nothing) is not known to be older.
        for (const v of ["", "dev", "unknown", "a1b2c3d", "0f3c9e1", "2", "x0.1.0", "0.x.0"]) expect(xrayPredatesTables(v), v).toBe(false);
        for (const v of [undefined, null, 0, 0.1, ["0.1.0"]]) expect(xrayPredatesTables(v), String(v)).toBe(false);
    });

    it("older producer (a version that reads as below 0.2.0): unsupported, whatever else happens", () => {
        for (const v of ["0.1.0", "0.1.9", "v0.1.2", "0.1.9-dev"]) {
            const m = build(versioned(noTable(), v));
            expect([m.mode, m.tableState, m.tableComplete, m.tensors.length], v).toEqual(["layers", "unsupported", true, 0]);
        }
        // An older producer has no table to lose: a re-map and a main-stream gap change nothing.
        const remapped = build(versioned([...noTable(), xr(5, "xray.model.unmapped", MAPPED), xr(6, "xray.model.mapped", MAPPED), residency(7)], "0.1.0"));
        expect(remapped.tableState).toBe("unsupported");
        const numbered = seq(versioned([...noTable(), changed(5, [["a", 0.6]]), changed(6, [["a", 0.7]])], "0.1.0"));
        expect(only(numbered.filter((_, i) => i !== 4)).tableState).toBe("unsupported");
        // Before the first residency sample too.
        expect(build(versioned([xr(1, "xray.model.mapped", MAPPED)], "0.1.0")).tableState).toBe("unsupported");
    });

    it("a version that does not read as one is not an older producer: awaited, and interrupted after a gap", () => {
        for (const v of ["dev", "a1b2c3d", "0f3c9e1", "", "unknown"]) {
            const m = build(versioned(noTable(), v));
            expect([m.mode, m.tableState, m.tableComplete, m.tensors.length], v).toEqual(["layers", "awaited", true, 0]);
            expect(build(versioned([xr(1, "xray.model.mapped", MAPPED)], v)).tableState, v).toBe("awaited");
            // Its table may be among what a main-stream gap dropped.
            const numbered = seq(versioned([...noTable(), changed(5, [["a", 0.6]]), changed(6, [["a", 0.7]])], v));
            expect(only(numbered).tableState, v).toBe("awaited");
            expect(only(numbered.filter((_, i) => i !== 4)).tableState, v).toBe("interrupted");
        }
    });

    it("0.2.0 or newer and no table in view yet: awaited", () => {
        for (const v of ["0.2.0", "0.3.1", "1.0.0"]) {
            const m = build(versioned(noTable(), v));
            expect([m.mode, m.tableState, m.tableComplete, m.tensors.length], v).toEqual(["layers", "awaited", true, 0]);
        }
        // Before any residency sample there is nothing to draw, and the table is awaited all the same.
        const early = build([xr(1, "xray.model.mapped", MAPPED)]);
        expect([early.mode, early.tableState]).toEqual(["none", "awaited"]);
        // A first mapping is not a reset: there was nothing to reset. Nor is a re-map while no table part was seen.
        const remapped = build([...noTable(), xr(5, "xray.model.unmapped", MAPPED), xr(6, "xray.model.mapped", MAPPED), residency(7)]);
        expect(remapped.tableState).toBe("awaited");
    });

    it("a 0.2.0 producer whose visible list starts after its last table: awaited, with the layers of its samples", () => {
        const events = xrayFixtureEvents();
        expect(new Set(events.map((e) => e.producer.version))).toEqual(new Set(["0.2.0"]));
        let lastPart = -1;
        events.forEach((e, i) => {
            if (e.event_type === "xray.model.tensors") lastPart = i;
        });
        expect(lastPart).toBeGreaterThan(0);
        // The main stream from just after the last table part (a contiguous suffix, as a resume window gives it); every sample.
        const suffix = events.filter((e, i) => !isMain(e) || i > lastPart);
        const main = suffix.filter(isMain);
        expect(main.length).toBeGreaterThan(5);
        expect(main.some((e) => e.event_type === "xray.model.tensors" || e.event_type === "xray.model.mapped")).toBe(false);
        expect(main.some((e) => e.event_type === "xray.tensors.changed")).toBe(true);
        main.forEach((e, i) => expect(e.sequence).toBe(main[0]!.sequence + i));
        const m = only(suffix);
        expect([m.mode, m.tableState, m.tableComplete, m.tensors.length, m.layers.length]).toEqual(["layers", "awaited", true, 0, 12]);
        // The whole history has the table.
        expect(only(events).tableState).toBe("complete");
    });

    it("0.2.0 or newer after a reset, or with a table partly in view: interrupted until the next complete table", () => {
        const t1 = (ms: number): ObservatoryEvent => table(ms, 1, 0, 1, [row("a", 0.4), row("b", 0.4)]);
        // A re-map after a table.
        const remap = [xr(1, "xray.model.mapped", MAPPED), t1(2), residency(3), xr(4, "xray.model.unmapped", MAPPED), xr(5, "xray.model.mapped", MAPPED), residency(6)];
        expect(build([...remap.slice(0, 3)]).tableState).toBe("complete");
        const afterRemap = build([...remap]);
        expect([afterRemap.mode, afterRemap.tableState, afterRemap.tableComplete]).toEqual(["layers", "interrupted", false]);
        expect(build([...remap, t1(7)]).tableState).toBe("complete");

        // A main-stream gap after a table (the event at index 3 is missing).
        const numbered = seq([xr(1, "xray.model.mapped", MAPPED), t1(2), residency(3), changed(4, [["a", 0.5]]), changed(5, [["a", 0.6]]), residency(6)]);
        expect(only(numbered).tableState).toBe("complete");
        const gap = only(numbered.filter((_, i) => i !== 3));
        expect([gap.mode, gap.tableState, gap.tableComplete]).toEqual(["layers", "interrupted", false]);

        // A main-stream gap in a list that never held a table: the table may be among what was dropped.
        const bare = seq([xr(1, "xray.model.mapped", MAPPED), residency(2), changed(3, [["a", 0.5]]), changed(4, [["a", 0.6]]), changed(5, [["a", 0.7]])]);
        expect(only(bare).tableState).toBe("awaited");
        const bareGap = only(bare.filter((_, i) => i !== 3));
        expect([bareGap.tableState, bareGap.tableComplete]).toEqual(["interrupted", false]);
        // The next complete table ends it.
        const recovered = seq([...bare, t1(6)]).filter((_, i) => i !== 3);
        expect(only(recovered).tableState).toBe("complete");

        // A table partly in view: a part is missing, and nothing was dropped from the sequence.
        const partial = build([xr(1, "xray.model.mapped", MAPPED), table(2, 1, 0, 2, [row("a", 0.4)], 2), residency(3)]);
        expect([partial.mode, partial.tableState, partial.tableComplete]).toEqual(["layers", "interrupted", false]);
        // Table parts in view show that the producer sends tables, whatever its version says.
        const mislabelled = build(versioned([xr(1, "xray.model.mapped", MAPPED), table(2, 1, 0, 2, [row("a", 0.4)], 2), residency(3)], "0.1.0"));
        expect(mislabelled.tableState).toBe("interrupted");
        expect(build(versioned([xr(1, "xray.model.mapped", MAPPED), t1(2)], "0.1.0")).tableState).toBe("complete");
    });
});

describe("buildXray3dView: mappings (`mapping`)", () => {
    const M1 = { ...FILE, mapping: 1 };
    const M2 = { ...FILE, mapping: 2 };
    const byMapping = (events: readonly ObservatoryEvent[], mapping: number | null): Xray3dModel => {
        const found = buildXray3dView(events).models.filter((m) => m.mapping === mapping);
        expect(found, `models with mapping ${mapping}`).toHaveLength(1);
        return found[0]!;
    };
    const cells = (m: Xray3dModel): unknown[] => m.tensors.map((t) => [t.name, t.ratio, t.faultsTotal, t.faultBytesTotal]);
    /** Two mappings of one file name, each with its own table, its own sample and its own totals. */
    const twoMappings = (): ObservatoryEvent[] => [
        xr(1, "xray.model.mapped", { ...MAPPED, mapping: 1 }),
        xr(2, "xray.model.mapped", { ...MAPPED, mapping: 2 }),
        table(3, 1, 0, 1, [traced("a", 0.4, 1, 1000), traced("b", 0.5, 2, 2000)], 2, M1),
        table(4, 1, 0, 1, [traced("a", 0.9, 7, 7000)], 1, M2),
        residency(5, [1, 1], M1),
        residency(6, [0.5], M2),
    ];

    it("two mappings with the same model and model_file keep separate tensors, ratios and fault totals", () => {
        const events = seq(twoMappings());
        const view = buildXray3dView(events);
        expect(view.models.map((m) => [m.key, m.model, m.modelFile, m.mapping]).sort()).toEqual([
            [`${INSTANCE}#1`, "m", "m.gguf", 1],
            [`${INSTANCE}#2`, "m", "m.gguf", 2],
        ]);
        const one = byMapping(events, 1);
        const two = byMapping(events, 2);
        expect(cells(one)).toEqual([
            ["a", 0.4, 1, 1000],
            ["b", 0.5, 2, 2000],
        ]);
        expect(cells(two)).toEqual([["a", 0.9, 7, 7000]]);
        expect([one.layers, two.layers]).toEqual([[1, 1], [0.5]]);
        expect([one.tableState, two.tableState]).toEqual(["complete", "complete"]);
        // The flat read model lists the same two models under the same keys.
        expect(buildXrayView(events).models.map((m) => m.key).sort()).toEqual(view.models.map((m) => m.key).sort());
    });

    it("a change or a fault entry for mapping 1 never alters mapping 2's tensor of the same name", () => {
        const events = seq([...twoMappings(), changed(7, [["a", 0.1]], M1), faults(8, [["a", 3, 4, 4000]], M1)]);
        const one = byMapping(events, 1);
        const two = byMapping(events, 2);
        expect(cells(one)).toEqual([
            ["a", 0.1, 4, 4000],
            ["b", 0.5, 2, 2000],
        ]);
        expect(tensorOf(one, "a").faultedNow).toBe(true);
        expect(tensorOf(one, "a").evidenceId).toBe(events[7]!.event_id);
        // Mapping 2's `a`: its own row, no pulse, and its own table part as evidence.
        expect(cells(two)).toEqual([["a", 0.9, 7, 7000]]);
        expect(tensorOf(two, "a").faultedNow).toBe(false);
        expect(tensorOf(two, "a").evidenceId).toBe(events[3]!.event_id);
        // And the other way round.
        const back = seq([...twoMappings(), changed(7, [["a", 0.2]], M2), faults(8, [["a", 1, 9, 9000]], M2)]);
        expect(cells(byMapping(back, 1))).toEqual([
            ["a", 0.4, 1, 1000],
            ["b", 0.5, 2, 2000],
        ]);
        expect(cells(byMapping(back, 2))).toEqual([["a", 0.2, 9, 9000]]);
        // A new table of mapping 2 leaves mapping 1's base and what was applied to it alone.
        const again = seq([...twoMappings(), changed(7, [["a", 0.1]], M1), table(8, 2, 0, 1, [traced("a", 0.3, 8, 8000)], 1, M2)]);
        expect(cells(byMapping(again, 1))[0]).toEqual(["a", 0.1, 1, 1000]);
        expect([byMapping(again, 2).tableSeq, cells(byMapping(again, 2))]).toEqual([2, [["a", 0.3, 8, 8000]]]);
    });

    it("events without `mapping` still key by the model file, and are not mixed with a mapping of that name", () => {
        const legacy = [xr(1, "xray.model.mapped", MAPPED), table(2, 1, 0, 1, [row("a", 0.4)]), changed(3, [["a", 0.6]]), residency(4)];
        const m = build([...legacy]);
        expect([m.key, m.mapping, tensorOf(m, "a").ratio]).toEqual([`${INSTANCE}|m.gguf`, null, 0.6]);
        // Only an integer from 1 is a mapping id: X-ray sends nothing else.
        for (const mapping of ["1", null, NaN, true, 0, -1, -2, 1.5, 0.5, Infinity]) {
            const odd = build([xr(1, "xray.model.mapped", { ...MAPPED, mapping }), table(2, 1, 0, 1, [row("a", 0.4)], 1, { ...FILE, mapping } as typeof FILE), residency(3)]);
            expect([odd.key, odd.mapping, odd.tensorCount], String(mapping)).toEqual([`${INSTANCE}|m.gguf`, null, 1]);
        }
        // The rule is per event: one with `mapping` and one without are two models, whatever their names.
        const M4 = { ...FILE, mapping: 4 };
        const mixed = seq([...legacy, xr(5, "xray.model.mapped", { ...MAPPED, mapping: 4 }), table(6, 1, 0, 1, [row("a", 0.9)], 1, M4)]);
        expect(tensorOf(byMapping(mixed, null), "a").ratio).toBe(0.6);
        expect(tensorOf(byMapping(mixed, 4), "a").ratio).toBe(0.9);
    });

    it("an unmapped model leaves the list when the same name is mapped again; without a successor it stays, unmapped", () => {
        const first = [xr(1, "xray.model.mapped", { ...MAPPED, mapping: 1 }), table(2, 1, 0, 1, [traced("a", 0.4, 5, 5000)], 1, M1), residency(3, [1, 1], M1)];
        const gone = [...first, xr(4, "xray.model.unmapped", M1)];
        const left = build([...gone]);
        expect([left.mapping, left.unmapped, left.tensors]).toEqual([1, true, []]);

        // Another file mapped meanwhile is no successor.
        const other = seq([...gone, xr(5, "xray.model.mapped", { model: "n", model_file: "n.gguf", mapping: 2 })]);
        expect(buildXray3dView(other).models.map((m) => [m.modelFile, m.mapping, m.unmapped]).sort()).toEqual([
            ["m.gguf", 1, true],
            ["n.gguf", 2, false],
        ]);
        // Nor is the same file name on another producer instance.
        const elsewhere = at(5, "xray.model.mapped", { producer: { ...producer, instance_id: "xr-ffffffffffff" }, attributes: { ...MAPPED, mapping: 2 } });
        expect(buildXray3dView(seq([...gone, elsewhere])).models.map((m) => [m.instance, m.unmapped]).sort()).toEqual([
            [INSTANCE, true],
            ["xr-ffffffffffff", false],
        ]);

        // The re-map: mapping 2 with the same model and model_file. Mapping 1 is gone from both read models.
        const remapped = [...gone, xr(5, "xray.model.mapped", { ...MAPPED, mapping: 2 }), residency(6, [0.5, 0.5], M2)];
        const numbered = seq([...remapped]);
        const next = only(numbered);
        expect([next.key, next.mapping, next.unmapped, next.mode, next.tensors, next.layers]).toEqual([`${INSTANCE}#2`, 2, false, "layers", [], [0.5, 0.5]]);
        expect(buildXrayView(numbered).models.map((m) => m.key)).toEqual([`${INSTANCE}#2`]);
        // Mapping 1's table showed that this producer sends tables: the wait reads as a re-map's, not as a first table's.
        expect(next.tableState).toBe("interrupted");
        // Its own table, and none of mapping 1's totals.
        const again = build([...remapped, table(7, 1, 0, 1, [traced("a", 0.1, 0, 0)], 1, M2)]);
        expect([again.tableState, tensorOf(again, "a").ratio, tensorOf(again, "a").faultsTotal]).toEqual(["complete", 0.1, 0]);

        // Two live mappings of one name: unmapping one leaves the other alone, and both stay listed.
        const pair = seq([...first, xr(4, "xray.model.mapped", { ...MAPPED, mapping: 2 }), table(5, 1, 0, 1, [traced("a", 0.9, 0, 0)], 1, M2), xr(6, "xray.model.unmapped", M1)]);
        expect(buildXray3dView(pair).models.map((m) => [m.mapping, m.unmapped, m.tensorCount]).sort()).toEqual([
            [1, true, 0],
            [2, false, 1],
        ]);
    });

    it("the fixture's re-map: one model before and after it, never two", () => {
        const session = xrayFixtureSession({ layers: 5, ticks: 14, keyframeTicks: [5, 11], remapTick: 7 });
        for (const tick of session.ticks) {
            const events = session.events.slice(0, tick.eventCount);
            const m = only(events);
            expect([m.mapping, m.unmapped], `tick ${tick.tick}`).toEqual([tick.models[0]!.mapping, false]);
            expect(buildXrayView(events).models.map((x) => x.key)).toEqual([m.key]);
        }
        // Between the two events of the re-map the old mapping is listed as unmapped; after the second it is gone.
        const unmappedAt = session.events.findIndex((e) => e.event_type === "xray.model.unmapped");
        const between = only(session.events.slice(0, unmappedAt + 1));
        expect([between.mapping, between.unmapped]).toEqual([1, true]);
        const after = only(session.events.slice(0, unmappedAt + 2));
        expect([after.mapping, after.unmapped, after.tableState]).toEqual([2, false, "interrupted"]);
    });

    it("a link without `mapping` is read for the mapped model of that name and adds no model", () => {
        const link = { ...FILE, si_model: "si-m" };
        const linked = seq([xr(1, "xray.model.mapped", { ...MAPPED, mapping: 1 }), residency(2, [1, 1], M1), xr(3, "xray.model.linked", link)]);
        const m = only(linked);
        expect([m.mapping, m.siModel, m.latestEventId]).toEqual([1, "si-m", linked[2]!.event_id]);
        expect(buildXrayView(linked).models.map((x) => [x.key, x.siModel])).toEqual([[`${INSTANCE}#1`, "si-m"]]);
        // With its own `mapping` it is read for that mapping only.
        const own = seq([...twoMappings(), xr(7, "xray.model.linked", { ...link, mapping: 2 })]);
        expect([byMapping(own, 1).siModel, byMapping(own, 2).siModel]).toEqual([null, "si-m"]);
        // Events without `mapping` throughout: as before.
        const legacy = build([xr(1, "xray.model.mapped", MAPPED), xr(2, "xray.model.linked", link), residency(3)]);
        expect([legacy.key, legacy.siModel]).toEqual([`${INSTANCE}|m.gguf`, "si-m"]);
    });

    it("a sample does not bring an unmapped mapping back: only its own xray.model.mapped makes a mapping live", () => {
        const gone = [xr(1, "xray.model.mapped", { ...MAPPED, mapping: 1 }), residency(2, [1, 1], M1), xr(3, "xray.model.unmapped", M1)];
        // A residency sample and a faults sample of mapping 1 after its unmap (the samples stream is replayed on its own).
        const lateFaults = sample(5, "xray.faults.sample", { ...M1, layers_total: [1, 0], hard_faults_total: 1, hard_fault_bytes_total: 4096 });
        const late = seq([...gone, residency(4, [0.5, 0.5], M1), lateFaults]);
        const m = only(late);
        expect([m.key, m.mapping, m.unmapped]).toEqual([`${INSTANCE}#1`, 1, true]);
        expect(buildXrayView(late).models.map((x) => [x.key, x.unmapped])).toEqual([[`${INSTANCE}#1`, true]]);
        for (const one of [residency(4, [0.5, 0.5], M1), lateFaults]) expect(build([...gone, { ...one }]).unmapped, one.event_type).toBe(true);
        // So the re-map still replaces it: one model, in both read models.
        const remapped = seq([...gone, residency(4, [0.5, 0.5], M1), xr(5, "xray.model.mapped", { ...MAPPED, mapping: 2 }), residency(6, [0.25, 0.25], M2)]);
        const next = only(remapped);
        expect([next.key, next.unmapped, next.layers]).toEqual([`${INSTANCE}#2`, false, [0.25, 0.25]]);
        expect(buildXrayView(remapped).models.map((x) => x.key)).toEqual([`${INSTANCE}#2`]);
        // Its own xray.model.mapped is what makes a mapping live.
        expect(build([...gone, xr(4, "xray.model.mapped", { ...MAPPED, mapping: 1 })]).unmapped).toBe(false);
        // Events without `mapping`: a sample after the unmap shows the model again, as before.
        const legacy = build([xr(1, "xray.model.mapped", MAPPED), residency(2), xr(3, "xray.model.unmapped", FILE), residency(4)]);
        expect([legacy.key, legacy.mapping, legacy.unmapped]).toEqual([`${INSTANCE}|m.gguf`, null, false]);
    });

    it("a link after the unmap adds no model keyed by the name and does not bring the mapping back", () => {
        const link = { ...FILE, si_model: "si-m" };
        const gone = [xr(1, "xray.model.mapped", { ...MAPPED, mapping: 1 }), residency(2, [1, 1], M1), xr(3, "xray.model.unmapped", M1)];
        for (const attributes of [link, { ...link, mapping: 1 }]) {
            const events = seq([...gone, xr(4, "xray.model.linked", attributes)]);
            const m = only(events);
            expect([m.key, m.mapping, m.unmapped, m.siModel, m.latestEventId]).toEqual([`${INSTANCE}#1`, 1, true, "si-m", events[3]!.event_id]);
            expect(buildXrayView(events).models.map((x) => [x.key, x.unmapped, x.siModel])).toEqual([[`${INSTANCE}#1`, true, "si-m"]]);
            // The re-map after it is still one model.
            const remapped = seq([...gone, xr(4, "xray.model.linked", attributes), xr(5, "xray.model.mapped", { ...MAPPED, mapping: 2 }), residency(6, [0.5, 0.5], M2)]);
            expect([only(remapped).key, only(remapped).unmapped]).toEqual([`${INSTANCE}#2`, false]);
            expect(buildXrayView(remapped).models.map((x) => x.key)).toEqual([`${INSTANCE}#2`]);
        }
    });

    it("the fixture's two same-named mappings are two models, each with exactly what the fixture last sent for it", () => {
        const session = xrayFixtureSession({ layers: 6, ticks: 12, models: 2, sameName: true });
        let faulted = 0;
        for (const tick of session.ticks) {
            const events = session.events.slice(0, tick.eventCount);
            const view = buildXray3dView(events);
            expect(view.models, `tick ${tick.tick}`).toHaveLength(2);
            for (const truth of tick.models) {
                const m = byMapping(events, truth.mapping);
                expect([m.key, m.model, m.modelFile]).toEqual([`${DEFAULT_INSTANCE_ID}#${truth.mapping}`, truth.model, truth.modelFile]);
                const want = truth.tensors.map((t) => [t.tensor, t.ratio, t.hardFaultsTotal, t.hardFaultBytesTotal]);
                if (JSON.stringify(cells(m)) !== JSON.stringify(want)) expect(cells(m), `mapping ${truth.mapping} tick ${tick.tick}`).toEqual(want);
                faulted += truth.tensors.filter((t) => (t.hardFaultsTotal ?? 0) > 0).length;
            }
        }
        expect(faulted).toBeGreaterThan(0);
        const end = buildXray3dView(session.events);
        const [one, two] = [1, 2].map((mapping) => end.models.find((m) => m.mapping === mapping)!);
        expect([one!.tensorCount, two!.tensorCount]).toEqual([3 + 6 * 9, 3 + 3 * 9]);
        expect(one!.layers).toHaveLength(6);
        expect(two!.layers).toHaveLength(3);
        // Different residency: the samples of the two were not merged into one model's.
        expect(one!.residentBytes).not.toBe(two!.residentBytes);
        expect(one!.totalBytes).toBeGreaterThan(two!.totalBytes);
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
        // The third history has two mappings with the same model and model_file (and the same re-map of the first).
        const twins = xrayFixtureSession({ layers: 5, ticks: 14, models: 2, sameName: true, keyframeTicks: [5, 11], remapTick: 7 });
        expect(new Set(twins.ticks[13]!.models.map((m) => m.modelFile)).size).toBe(1);
        for (const [source, tick] of [session, direct, twins].flatMap((h) => h.ticks.map((t) => [h, t] as const))) {
            const history = source.events.slice(0, tick.eventCount);
            const mainCount = history.filter(isMain).length;
            for (let i = 0; i <= mainCount; i += 1) {
                const view = buildXray3dView(cut(history, i, 0));
                for (const truth of tick.models) {
                    // By mapping: the file name alone does not say which model of the twins this is.
                    const m = view.models.find((x) => x.modelFile === truth.modelFile && x.mapping === truth.mapping);
                    const where = `${source === direct ? "direct re-map, " : source === twins ? "same names, " : ""}${truth.modelFile} mapping ${truth.mapping} tick ${tick.tick} main -${i}`;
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
        expect(truths).toBeGreaterThan(300);
        expect(nothing).toBeGreaterThan(150);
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

    it("counts the X-ray producer's other main-stream events, which the builder reads for its sequence", () => {
        const head = seq([table(1, 1, 0, 1, [row("a", 0.4)]), xr(2, "producer.heartbeat", {}), changed(3, [["a", 0.9]])]);
        const without = head.filter((_, i) => i !== 1);
        // Without the heartbeat the sequence has a gap and the view is another one, so the stamp has to differ.
        expect(only(head).tensors.length).toBe(1);
        expect(only(without).tensors.length).toBe(0);
        expect(xray3dStamp(head)).not.toBe(xray3dStamp(without));
        expect(xray3dStamp(head)).toBe(`${head[2]!.event_id}#3`);
        // Not read, so not counted: the same producer's non-X-ray events on the samples stream, such an event before
        // the producer's first X-ray event, and every event of a producer that sends no X-ray events.
        const offStream = sample(4, "producer.heartbeat", {});
        const early = xr(0, "producer.heartbeat", {});
        const stranger = at(5, "request.started");
        expect(xray3dStamp([early, ...head, offStream, stranger])).toBe(xray3dStamp(head));
        expect(xray3dStamp([early])).toBe(xray3dStamp([]));
    });

    it("two lists with the same stamp that differ by one event build the same view", () => {
        // The fixture with the producer's own non-X-ray events and another producer's events mixed in.
        const base = xrayFixtureEvents({ layers: 3, ticks: 8, keyframeTicks: [4] });
        const mixed: ObservatoryEvent[] = [];
        base.forEach((e, i) => {
            mixed.push(e);
            if (i % 3 === 1) mixed.push(at(e.mono_ns / 1_000_000, "request.started"));
            if (i % 11 === 5) mixed.push({ ...e, event_id: `${e.event_id}-hb`, event_type: "producer.heartbeat", attributes: {} });
        });
        // Renumber each stream of the X-ray producer so the mixed list is contiguous.
        const next = new Map<string, number>();
        for (const e of mixed) {
            if (e.producer.name !== "sonder-xray") continue;
            const key = e.producer.stream ?? "";
            const n = next.get(key) ?? 0;
            next.set(key, n + 1);
            e.sequence = n;
        }
        const shape = (list: readonly ObservatoryEvent[]): string => {
            const view = buildXray3dView(list);
            return JSON.stringify([view.present, view.models, view.gpu, [...view.events.keys()]]);
        };
        const whole = shape(mixed);
        const stamp = xray3dStamp(mixed);
        let same = 0;
        let differ = 0;
        for (let i = 0; i < mixed.length; i += 1) {
            const without = mixed.filter((_, j) => j !== i);
            if (xray3dStamp(without) === stamp) {
                same += 1;
                if (shape(without) !== whole) expect.fail(`leaving out ${mixed[i]!.event_type} (${mixed[i]!.event_id}) changes the view but not the stamp`);
            } else {
                differ += 1;
            }
        }
        // Both kinds occur: events the view does not depend on, and events it does.
        expect(same).toBeGreaterThan(10);
        expect(differ).toBeGreaterThan(base.length - 1);
    });
});

describe("buildXray3dView: the last residency change (lastChangeNs)", () => {
    const NS = 1_000_000;
    const times = (m: Xray3dModel): Record<string, number | null> => Object.fromEntries(m.tensors.map((t) => [t.name, t.lastChangeNs]));

    it("is the mono_ns of the newest change entry of the tensor, and null for a tensor without one", () => {
        const m = build([
            xr(1, "xray.model.mapped", MAPPED),
            table(10, 1, 0, 1, [row("a", 1), row("b", 1)]),
            changed(20, [["a", 0.5]]),
            changed(30, [["a", 0.7]]),
        ]);
        expect(times(m)).toEqual({ a: 30 * NS, b: null });
        expect(tensorOf(m, "a").ratio).toBe(0.7);
    });

    it("follows the cursor: null before the change, the first change between the two, the second after", () => {
        const events = seq([xr(1, "xray.model.mapped", MAPPED), table(10, 1, 0, 1, [row("a", 1), row("b", 1)]), changed(20, [["a", 0.5]]), changed(30, [["a", 0.7]])]);
        expect(times(only(events.slice(0, 2)))).toEqual({ a: null, b: null });
        expect(times(only(events.slice(0, 3)))).toEqual({ a: 20 * NS, b: null });
        expect(times(only(events))).toEqual({ a: 30 * NS, b: null });
    });

    it("a change, then a repeat of the table with the same ratio: the time is kept", () => {
        const m = build([
            xr(1, "xray.model.mapped", MAPPED),
            table(10, 1, 0, 1, [row("a", 1), row("b", 1)]),
            changed(20, [["a", 0.5]]),
            // X-ray repeats the full table (every 60 s by default); this one says what the change already said.
            table(70, 2, 0, 1, [row("a", 0.5), row("b", 1)]),
            table(130, 3, 0, 1, [row("a", 0.5), row("b", 1)]),
        ]);
        expect(m.tableSeq).toBe(3);
        expect(times(m)).toEqual({ a: 20 * NS, b: null });
    });

    it("two tables whose ratio differs with no change event between them: the time is the second table's", () => {
        const m = build([
            xr(1, "xray.model.mapped", MAPPED),
            table(10, 1, 0, 1, [row("a", 1), row("b", 1)]),
            // The tick that sends a table sends no xray.tensors.changed for the model: the difference is all there is.
            table(70, 2, 0, 1, [row("a", 0.6), row("b", 1)]),
        ]);
        expect(times(m)).toEqual({ a: 70 * NS, b: null });
        expect(tensorOf(m, "a").ratio).toBe(0.6);
    });

    it("a table that differs from the ratio the last change left is a newer change; one that differs only from the older table is not", () => {
        const moved = build([
            xr(1, "xray.model.mapped", MAPPED),
            table(10, 1, 0, 1, [row("a", 1), row("b", 1)]),
            changed(20, [["a", 0.5]]),
            table(70, 2, 0, 1, [row("a", 0.8), row("b", 1)]),
        ]);
        expect(times(moved)).toEqual({ a: 70 * NS, b: null });
        // Back at the first table's ratio by a change: the second table agrees with the change, so the change's time stands.
        const back = build([
            xr(1, "xray.model.mapped", MAPPED),
            table(10, 1, 0, 1, [row("a", 1)]),
            table(70, 2, 0, 1, [row("a", 0.5)]),
            changed(80, [["a", 1]]),
            table(130, 3, 0, 1, [row("a", 1)]),
        ]);
        expect(times(back)).toEqual({ a: 80 * NS });
    });

    it("a table in several parts: a row's time is its own part's", () => {
        const m = build([
            xr(1, "xray.model.mapped", MAPPED),
            table(10, 1, 0, 2, [row("a", 1)], 2),
            table(11, 1, 1, 2, [row("b", 1)], 2),
            table(70, 2, 0, 2, [row("a", 0.4)], 2),
            table(71, 2, 1, 2, [row("b", 0.3)], 2),
        ]);
        expect(times(m)).toEqual({ a: 70 * NS, b: 71 * NS });
        // The second table alone, not yet complete, changes nothing.
        const partial = build([xr(1, "xray.model.mapped", MAPPED), table(10, 1, 0, 2, [row("a", 1)], 2), table(11, 1, 1, 2, [row("b", 1)], 2), table(70, 2, 0, 2, [row("a", 0.4)], 2)]);
        expect(times(partial)).toEqual({ a: null, b: null });
        expect(tensorOf(partial, "a").ratio).toBe(1);
    });

    it("a re-map starts over: the new mapping's tensors have no change in view", () => {
        const m = build([
            xr(1, "xray.model.mapped", MAPPED),
            table(10, 1, 0, 1, [row("a", 1), row("b", 1)]),
            changed(20, [["a", 0.5]]),
            xr(30, "xray.model.unmapped", FILE),
            xr(40, "xray.model.mapped", MAPPED),
            // Another ratio than before the re-map: nothing is compared across it.
            table(50, 1, 0, 1, [row("a", 0.2), row("b", 0.9)]),
        ]);
        expect(m.mode).toBe("tensors");
        expect(times(m)).toEqual({ a: null, b: null });
        // And a change of the new mapping counts again.
        const after = build([
            xr(1, "xray.model.mapped", MAPPED),
            table(10, 1, 0, 1, [row("a", 1)]),
            changed(20, [["a", 0.5]]),
            xr(30, "xray.model.unmapped", FILE),
            xr(40, "xray.model.mapped", MAPPED),
            table(50, 1, 0, 1, [row("a", 0.2)]),
            changed(60, [["a", 0.3]]),
        ]);
        expect(times(after)).toEqual({ a: 60 * NS });
    });

    it("a re-map with mapping ids: the new mapping is a new model without the old one's times", () => {
        const one = { ...FILE, mapping: 1 };
        const two = { ...FILE, mapping: 2 };
        const m = build([
            xr(1, "xray.model.mapped", { ...MAPPED, mapping: 1 }),
            table(10, 1, 0, 1, [row("a", 1)], 1, one),
            changed(20, [["a", 0.5]], one),
            xr(30, "xray.model.unmapped", one),
            xr(40, "xray.model.mapped", { ...MAPPED, mapping: 2 }),
            table(50, 1, 0, 1, [row("a", 0.2)], 1, two),
        ]);
        expect(m.mapping).toBe(2);
        expect(times(m)).toEqual({ a: null });
    });

    it("a gap in the main-stream sequence starts over too", () => {
        const events = seq([
            xr(1, "xray.model.mapped", MAPPED),
            table(10, 1, 0, 1, [row("a", 1), row("b", 1)]),
            changed(20, [["a", 0.5]]),
            xr(30, "producer.heartbeat", {}),
            table(70, 2, 0, 1, [row("a", 0.9), row("b", 0.1)]),
        ]);
        expect(times(only(events))).toEqual({ a: 70 * NS, b: 70 * NS });
        // The same list without one main-stream event between the change and the table.
        const gapped = events.filter((_, i) => i !== 3);
        const m = only(gapped);
        expect(m.mode).toBe("tensors");
        expect(times(m)).toEqual({ a: null, b: null });
    });

    it("a change entry without a finite `to` is no change, and one for a tensor the table does not list is not shown", () => {
        const m = build([
            xr(1, "xray.model.mapped", MAPPED),
            table(10, 1, 0, 1, [row("a", 1), row("b", 1)]),
            xr(20, "xray.tensors.changed", { ...FILE, changes: [{ tensor: "a", from: 1 }, { tensor: "b", from: 1, to: "0.5" }, null, { tensor: "zz", from: 1, to: 0.5 }] }),
        ]);
        expect(times(m)).toEqual({ a: null, b: null });
    });

    it("a change in view before the first complete table still dates the tensor", () => {
        const m = build([xr(1, "xray.model.mapped", MAPPED), changed(5, [["a", 0.5]]), table(10, 1, 0, 1, [row("a", 0.5), row("b", 1)])]);
        expect(times(m)).toEqual({ a: 5 * NS, b: null });
        // The ratio is the table's, as before: a change before the table never counts towards it.
        expect(tensorOf(m, "a").ratio).toBe(0.5);
    });

    it("a drift of 1 point per table is dated at the table where it adds up to 5 points, and again 5 points later", () => {
        const ratios = [1, 0.99, 0.98, 0.97, 0.96, 0.95, 0.94, 0.93, 0.92, 0.91, 0.9];
        const events = seq([xr(1, "xray.model.mapped", MAPPED), ...ratios.map((ratio, i) => table(10 + 60 * i, i + 1, 0, 1, [row("a", ratio), row("b", 1)]))]);
        // After each table: nothing for the first five, then the sixth table (0.95, 5 points under the first row),
        // which stands until the eleventh (0.90, 5 points under the sixth).
        const dated = ratios.map((_, i) => only(events.slice(0, i + 2)).tensors[0]!.lastChangeNs);
        const sixth = (10 + 60 * 5) * NS;
        const eleventh = (10 + 60 * 10) * NS;
        expect(dated).toEqual([null, null, null, null, null, sixth, sixth, sixth, sixth, sixth, eleventh]);
        // The ratio shown is always the newest table's, dated or not.
        expect(only(events.slice(0, 4)).tensors[0]!.ratio).toBe(0.98);
        expect(times(only(events))).toEqual({ a: eleventh, b: null });
    });

    it("exactly 5 points counts, although 0.6 - 0.55 is a little under 0.05 in binary; 4.9 points does not", () => {
        expect(0.6 - 0.55).toBeLessThan(XRAY3D_CHANGE_MIN);
        const exact = build([xr(1, "xray.model.mapped", MAPPED), table(10, 1, 0, 1, [row("a", 0.55), row("b", 0.5)]), table(70, 2, 0, 1, [row("a", 0.6), row("b", 0.549)])]);
        expect(times(exact)).toEqual({ a: 70 * NS, b: null });
    });

    it("a wobble under 5 points around the first row is never dated", () => {
        const ratios = [0.5, 0.52, 0.49, 0.53, 0.47, 0.5, 0.54, 0.46];
        const m = build([xr(1, "xray.model.mapped", MAPPED), ...ratios.map((ratio, i) => table(10 + 60 * i, i + 1, 0, 1, [row("a", ratio)]))]);
        expect(m.tableSeq).toBe(ratios.length);
        expect(times(m)).toEqual({ a: null });
        expect(tensorOf(m, "a").ratio).toBe(0.46);
    });

    it("a change entry, then repeat tables within 5 points of its `to`: not dated again until a table is 5 points away", () => {
        const events = seq([
            xr(1, "xray.model.mapped", MAPPED),
            table(10, 1, 0, 1, [row("a", 1)]),
            changed(20, [["a", 0.5]]),
            // 2 points from the change's 0.5 (and 48 from the first table's 1, which no longer counts).
            table(70, 2, 0, 1, [row("a", 0.52)]),
            table(130, 3, 0, 1, [row("a", 0.54)]),
            // 6 points from 0.5: the entry's `to` is still the baseline, the two tables between did not move it.
            table(190, 4, 0, 1, [row("a", 0.56)]),
        ]);
        expect(times(only(events.slice(0, 4)))).toEqual({ a: 20 * NS });
        expect(only(events.slice(0, 4)).tensors[0]!.ratio).toBe(0.52);
        expect(times(only(events.slice(0, 5)))).toEqual({ a: 20 * NS });
        expect(times(only(events))).toEqual({ a: 190 * NS });
    });

    it("a change entry between the parts of a pending table: the entry dates the tensor, and the table's own row does not date it again", () => {
        const head = [xr(1, "xray.model.mapped", MAPPED), table(10, 1, 0, 2, [row("a", 1)], 2), table(11, 1, 1, 2, [row("b", 1)], 2)];
        // The second table's first part (with a's row) is sent, then the entry for a, then the last part.
        const agreeing = build([...head, table(70, 2, 0, 2, [row("a", 0.4)], 2), changed(71, [["a", 0.4]]), table(72, 2, 1, 2, [row("b", 1)], 2)]);
        expect(agreeing.tableSeq).toBe(2);
        expect(times(agreeing)).toEqual({ a: 71 * NS, b: null });
        expect(tensorOf(agreeing, "a").ratio).toBe(0.4);
        // The row and the entry disagree: the newest time in view (the entry's) stands, and the complete table's row
        // is the ratio shown and the new baseline, so the next table that repeats it dates nothing.
        const disagreeing = build([
            ...head,
            table(70, 2, 0, 2, [row("a", 0.4)], 2),
            changed(71, [["a", 0.7]]),
            table(72, 2, 1, 2, [row("b", 1)], 2),
            table(130, 3, 0, 2, [row("a", 0.4)], 2),
            table(131, 3, 1, 2, [row("b", 1)], 2),
        ]);
        expect(times(disagreeing)).toEqual({ a: 71 * NS, b: null });
        expect(tensorOf(disagreeing, "a").ratio).toBe(0.4);
        // While the table is still pending the entry already dates the tensor and sets its ratio over the old base.
        const pending = build([...head, table(70, 2, 0, 2, [row("a", 0.4)], 2), changed(71, [["a", 0.7]])]);
        expect(pending.tableSeq).toBe(1);
        expect(times(pending)).toEqual({ a: 71 * NS, b: null });
        expect(tensorOf(pending, "a").ratio).toBe(0.7);
    });

    it("the fixture: every change time is an event's mono_ns at or before the cursor, and the table repeats do not clear them", () => {
        const events = xrayFixtureEvents();
        const lastTable = events.map((e) => e.event_type).lastIndexOf("xray.model.tensors");
        const firstTable = events.findIndex((e) => e.event_type === "xray.model.tensors");
        expect(events.slice(firstTable, lastTable).some((e) => e.event_type === "xray.tensors.changed")).toBe(true);
        // Right after the last table repeat: the changes from before it are still dated.
        const m = buildXray3dView(events.slice(0, lastTable + 1)).models[0]!;
        const dated = m.tensors.filter((t) => t.lastChangeNs !== null);
        expect(dated.length).toBeGreaterThan(0);
        expect(dated.length).toBeLessThan(m.tensors.length);
        const stamps = new Set(events.slice(0, lastTable + 1).map((e) => e.mono_ns));
        for (const t of dated) {
            expect(stamps.has(t.lastChangeNs!), t.name).toBe(true);
        }
        // A layers-mode model has no tensors and so no change times at all.
        const older = buildXray3dView(events.filter((e) => e.event_type !== "xray.model.tensors").slice(0, 40)).models[0];
        expect(older?.tensors ?? []).toEqual([]);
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
