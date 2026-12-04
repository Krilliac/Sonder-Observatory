/**
 * Read model for the 3D Memory view: one block per GGUF tensor.
 *
 * Builds on src/xray/model.ts (which derives models, processes, GPU, layer
 * history and per-layer faults) and adds the tensor layer from the
 * `xray.model.tensors` keyframes, `xray.tensors.changed` and
 * `xray.faults.tensors` events (Sonder-Xray, docs/EVENTS.md). It only reads
 * what those events carry; nothing is estimated. Pure: no DOM, no three.js.
 *
 * Per-tensor ratios and fault totals come from X-ray's main stream only, in
 * main-stream order (docs/integration/xray3d.md, "Rebuilding per-tensor
 * state"): a subscriber receives the main and the samples stream as two
 * independent suffixes, and across streams only `mono_ns` orders events. The
 * samples stream is read for one thing here: the tick a fault pulse belongs to.
 */
import type { ObservatoryEvent } from "../protocol/events";
import { sequenceStreamKey } from "../query/identity";
import { buildXrayView, isXrayEvent, type XrayGpuAdapter, type XrayModel } from "../xray/model";

export type Xray3dMode = "tensors" | "layers" | "none";

export interface Xray3dTensor {
    /** Position in the GGUF file order (0-based), stable across updates. */
    index: number;
    name: string;
    /** -1 for tensors outside the blocks. */
    layer: number;
    /** X-ray's group: attn, ffn, norm, embd, output, ssm, other. */
    group: string;
    type: string;
    bytes: number;
    /** Resident ratio 0..1 at the cursor: the table row's value, then `to` of each xray.tensors.changed entry after the table. */
    ratio: number;
    /**
     * Cumulative hard faults of this mapping: the table row's `hard_faults_total`, then the larger of that and
     * every xray.faults.tensors entry after the table. Null when neither carries one (hard-fault tracing is
     * off): unknown, which is not 0.
     */
    faultsTotal: number | null;
    /** Cumulative hard-fault bytes, by the same rule as `faultsTotal`; null when not reported. */
    faultBytesTotal: number | null;
    /**
     * True when an xray.faults.tensors event of the model lists this tensor with `hard_faults` > 0 and that
     * event's `mono_ns` is at or after the `mono_ns` of the model's newest xray.residency.sample (the cursor's
     * tick). Always false while no residency sample is visible.
     */
    faultedNow: boolean;
    /**
     * Id of the newest visible main-stream event that says something about this tensor since the table in use
     * began: its table part, a later change, or a later fault entry.
     */
    evidenceId: string;
}

export interface Xray3dModel {
    /** Same key as XrayModel.key in src/xray/model.ts (producer instance + model file). */
    key: string;
    instance: string;
    node: string;
    model: string;
    modelFile: string;
    siModel: string | null;
    architecture: string | null;
    layerCount: number;
    layerBucket: number;
    mode: Xray3dMode;
    /** table_seq of the keyframe in use, null in "layers"/"none" mode. Restarts at 1 for a new mapping. */
    tableSeq: number | null;
    /**
     * False when table parts of this model were seen but no complete table is in use: parts are missing, the
     * rows do not add up to `tensor_count`, or the per-tensor state was reset since (a new mapping, an unmap,
     * or a gap in the producer's main-stream sequence) and no complete table has followed.
     */
    tableComplete: boolean;
    tensorCount: number;
    /** File order. Empty unless mode is "tensors". */
    tensors: Xray3dTensor[];
    /** Latest resident ratio per layer slot (from xray.residency.sample.layers); empty when none. */
    layers: number[];
    /** Cumulative hard faults per layer slot, or null when tracing is off. */
    faultLayers: number[] | null;
    residentBytes: number;
    totalBytes: number;
    residentRatio: number;
    hardFaultTracing: string | null;
    unmapped: boolean;
    /** mono_ns of the newest xray.residency.sample or xray.faults.sample of this model (0 when none). */
    lastSampleNs: number;
    latestEventId: string;
}

export interface Xray3dView {
    /** True when any xray.* event is visible. */
    present: boolean;
    /** Most recently sampled first. */
    models: Xray3dModel[];
    /** GPU adapters of the X-ray target processes, deduplicated by luid. */
    gpu: XrayGpuAdapter[];
    /** Evidence events by id, for every evidenceId and latestEventId above. */
    events: Map<string, ObservatoryEvent>;
}

/** Row order of tensor groups in the scene; unknown groups sort last, alphabetically. */
export const XRAY3D_GROUP_ORDER: readonly string[] = ["attn", "ffn", "ssm", "norm", "other"];

interface RawTensor {
    name: string;
    layer: number;
    group: string;
    type: string;
    bytes: number;
    ratio: number;
    /** Null when the row carries no total (tracing off). */
    faults: number | null;
    faultBytes: number | null;
}

interface PartRec {
    ev: ObservatoryEvent;
    pos: number;
    rows: RawTensor[];
}

interface TableRec {
    seq: number;
    parts: number;
    /** `tensor_count` of the parts; null when they carry none (such a table never completes). */
    count: number | null;
    got: Map<number, PartRec>;
}

interface ChangeRec {
    pos: number;
    to: number;
    ev: ObservatoryEvent;
}

interface FaultRec {
    pos: number;
    total: number;
    bytes: number | null;
    ev: ObservatoryEvent;
}

/** What the table parts say about the file itself (they repeat xray.model.mapped). */
interface TableMeta {
    architecture: string | null;
    layerCount: number | null;
    siModel: string | null;
}

/**
 * Per-model state while the events are read. `pending`, `best`, `changes`,
 * `faults`, `pulses` and `meta` are the per-tensor state a reset clears.
 */
interface ModelState {
    key: string;
    instance: string;
    node: string;
    model: string;
    modelFile: string;
    /** The table being assembled: the parts of the `table_seq` seen last. */
    pending: TableRec | null;
    /** The complete table in use (the base). */
    best: TableRec | null;
    /** True once any table part of this model was seen; a reset does not clear it. */
    partsSeen: boolean;
    /** Per tensor, the newest change after the base table. Empty while there is no base. */
    changes: Map<string, ChangeRec>;
    /** Per tensor, the largest totals of the fault entries after the base table. Empty while there is no base. */
    faults: Map<string, FaultRec>;
    /** Fault events since the last reset that are not older than the newest residency sample: mono_ns and the tensors with `hard_faults` > 0. */
    pulses: { ns: number; names: string[] }[];
    meta: TableMeta | null;
    /** mono_ns of the newest xray.residency.sample; null while none is visible. */
    residencyNs: number | null;
    sampleNs: number;
    latest: ObservatoryEvent;
}

function num(v: unknown): number | null {
    return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function str(v: unknown): string | null {
    return typeof v === "string" ? v : null;
}

function clamp01(n: number): number {
    return Math.min(1, Math.max(0, n));
}

function nonNegative(v: unknown): number | null {
    const n = num(v);
    return n === null ? null : Math.max(0, n);
}

function instanceOf(e: ObservatoryEvent): string {
    return e.producer.instance_id ?? `${e.producer.name}@${e.producer.node_id}`;
}

/** True for an event of a producer's default (main) sequence stream. */
function onMainStream(e: ObservatoryEvent): boolean {
    const named = e.producer.stream;
    return typeof named !== "string" || named === "";
}

/**
 * Drops everything known per tensor: after this the model's per-tensor values
 * are unknown until the next complete table. The residency tick and
 * `partsSeen` are kept (they are not per-tensor state).
 */
function resetPerTensor(s: ModelState): void {
    s.pending = null;
    s.best = null;
    s.changes.clear();
    s.faults.clear();
    s.pulses = [];
    s.meta = null;
}

function parseRows(v: unknown): RawTensor[] {
    if (!Array.isArray(v)) return [];
    const rows: RawTensor[] = [];
    for (const item of v) {
        if (item === null || typeof item !== "object") continue;
        const t = item as Record<string, unknown>;
        const name = str(t.tensor);
        if (name === null) continue;
        const layer = num(t.layer);
        const bytes = num(t.bytes);
        const ratio = num(t.resident_ratio);
        rows.push({
            name,
            layer: layer === null ? -1 : Math.trunc(layer),
            group: str(t.group) ?? "other",
            type: str(t.type) ?? "?",
            bytes: bytes === null ? 0 : Math.max(0, bytes),
            ratio: ratio === null ? 0 : clamp01(ratio),
            faults: nonNegative(t.hard_faults_total),
            faultBytes: nonNegative(t.hard_fault_bytes_total),
        });
    }
    return rows;
}

/**
 * Builds the view from events in replay order. Only X-ray events are read; a
 * session without any gives `present: false`.
 *
 * The per-tensor rule, per model (key: producer instance + model file):
 * 1. `xray.model.mapped`, `xray.model.unmapped` and a gap in the `sequence`
 *    of the producer's main stream reset the model's tables, changes, fault
 *    totals and pulses. A gap in the samples stream resets nothing.
 * 2. A table is complete when parts 0..parts-1 of one `table_seq` are present
 *    and their rows add up to `tensor_count`. It then becomes the base, and
 *    changes and fault totals from before it are dropped. `table_seq` is never
 *    compared across tables: the table completed last is the base.
 * 3. Ratio: the row's value, then `to` of every change after the base.
 * 4. Fault totals: the row's fields (null when absent), then the larger of
 *    that and every fault entry after the base.
 * 5. Pulse: see `Xray3dTensor.faultedNow`.
 * 6. Without a base there are no tensors (mode "layers" or "none").
 *
 * "After" is the position in `events`. Within one producer's main stream that
 * is the stream's own order, because any step of its `sequence` other than +1
 * resets the state.
 *
 * Cost: one pass over the events, a few map writes per table row, change and
 * fault entry, then one pass over the tensors of each model. Allocates the
 * per-model maps and the result; nothing is kept between calls.
 */
export function buildXray3dView(events: readonly ObservatoryEvent[]): Xray3dView {
    const base = buildXrayView(events);
    const states = new Map<string, ModelState>();
    /** The model states of each producer instance: a gap in its main stream resets them all. */
    const byInstance = new Map<string, ModelState[]>();
    /** Last `sequence` seen per main sequence stream (`sequenceStreamKey`). */
    const lastMainSeq = new Map<string, number>();
    /** Producer names that sent an X-ray event: their other main-stream events use the same counter. */
    const xrayProducers = new Set<string>();
    // The key of the previous main-stream event, reused while the producer's name, node and instance are the same.
    let memo: { name: string; node: string; instance: string; key: string } | null = null;
    const mainKey = (e: ObservatoryEvent): string => {
        const p = e.producer;
        const instance = typeof p.instance_id === "string" ? p.instance_id : "";
        if (memo !== null && instance !== "" && memo.instance === instance && memo.name === p.name && memo.node === p.node_id) {
            return memo.key;
        }
        const key = sequenceStreamKey(e);
        // With an explicit instance the key depends on these three fields only; without one it can depend on the event id.
        memo = instance !== "" ? { name: p.name, node: p.node_id, instance, key } : null;
        return key;
    };

    const stateFor = (e: ObservatoryEvent, a: Record<string, unknown>): ModelState => {
        const file = str(a.model_file) ?? str(a.model) ?? "model";
        const instance = instanceOf(e);
        const key = `${instance}|${file}`;
        let s = states.get(key);
        if (!s) {
            s = {
                key,
                instance,
                node: e.producer.node_id,
                model: str(a.model) ?? file,
                modelFile: file,
                pending: null,
                best: null,
                partsSeen: false,
                changes: new Map(),
                faults: new Map(),
                pulses: [],
                meta: null,
                residencyNs: null,
                sampleNs: 0,
                latest: e,
            };
            states.set(key, s);
            const list = byInstance.get(instance);
            if (list) list.push(s);
            else byInstance.set(instance, [s]);
        }
        s.latest = e;
        return s;
    };

    for (let pos = 0; pos < events.length; pos += 1) {
        const e = events[pos]!;
        const xray = isXrayEvent(e);
        if (!xray && !xrayProducers.has(e.producer.name)) continue;
        if (onMainStream(e)) {
            if (xray) xrayProducers.add(e.producer.name);
            const key = mainKey(e);
            const last = lastMainSeq.get(key);
            if (last !== undefined && e.sequence !== last + 1) {
                // Main-stream events are missing (or out of order): what was built from the ones before cannot be continued.
                for (const s of byInstance.get(instanceOf(e)) ?? []) resetPerTensor(s);
            }
            lastMainSeq.set(key, e.sequence);
        }
        if (!xray) continue;
        const a = e.attributes as Record<string, unknown>;
        switch (e.event_type) {
            case "xray.model.mapped":
                resetPerTensor(stateFor(e, a));
                break;
            case "xray.model.linked":
                stateFor(e, a);
                break;
            case "xray.model.unmapped":
                resetPerTensor(stateFor(e, a));
                break;
            case "xray.residency.sample": {
                const s = stateFor(e, a);
                const ns = e.mono_ns;
                if (s.residencyNs === null || ns > s.residencyNs) {
                    s.residencyNs = ns;
                    // Fault events of earlier ticks can no longer pulse.
                    if (s.pulses.some((p) => p.ns < ns)) s.pulses = s.pulses.filter((p) => p.ns >= ns);
                }
                s.sampleNs = Math.max(s.sampleNs, ns);
                break;
            }
            case "xray.faults.sample": {
                const s = stateFor(e, a);
                s.sampleNs = Math.max(s.sampleNs, e.mono_ns);
                break;
            }
            case "xray.model.tensors": {
                const seq = num(a.table_seq);
                const part = num(a.part);
                const parts = num(a.parts);
                if (seq === null || part === null || parts === null) break;
                if (!Number.isInteger(part) || !Number.isInteger(parts) || part < 0 || parts < 1 || part >= parts) break;
                const total = num(a.tensor_count);
                const s = stateFor(e, a);
                s.partsSeen = true;
                const layerCount = num(a.layer_count);
                s.meta = {
                    architecture: str(a.architecture) ?? s.meta?.architecture ?? null,
                    layerCount: layerCount !== null && layerCount > 0 ? Math.trunc(layerCount) : (s.meta?.layerCount ?? null),
                    siModel: str(a.si_model) ?? s.meta?.siModel ?? null,
                };
                let t = s.pending;
                if (!t || t.seq !== seq || t.parts !== parts || t.count !== total) {
                    t = { seq, parts, count: total, got: new Map() };
                    s.pending = t;
                }
                t.got.set(part, { ev: e, pos, rows: parseRows(a.tensors) });
                if (t.count !== null && t.got.size === parts) {
                    let rows = 0;
                    for (const p of t.got.values()) rows += p.rows.length;
                    if (rows === t.count) {
                        // Complete: this part is the table's last. Everything recorded so far is before it.
                        s.best = t;
                        s.pending = null;
                        s.changes.clear();
                        s.faults.clear();
                    }
                }
                break;
            }
            case "xray.tensors.changed": {
                const s = stateFor(e, a);
                // Without a base no change can count: any later table is positioned after it.
                if (s.best === null || !Array.isArray(a.changes)) break;
                for (const item of a.changes as unknown[]) {
                    if (item === null || typeof item !== "object") continue;
                    const c = item as Record<string, unknown>;
                    const name = str(c.tensor);
                    const to = num(c.to);
                    if (name === null || to === null) continue;
                    s.changes.set(name, { pos, to: clamp01(to), ev: e });
                }
                break;
            }
            case "xray.faults.tensors": {
                const s = stateFor(e, a);
                if (!Array.isArray(a.tensors)) break;
                const pulsing: string[] = [];
                for (const item of a.tensors as unknown[]) {
                    if (item === null || typeof item !== "object") continue;
                    const f = item as Record<string, unknown>;
                    const name = str(f.tensor);
                    if (name === null) continue;
                    const delta = num(f.hard_faults);
                    if (delta !== null && delta > 0) pulsing.push(name);
                    const total = nonNegative(f.hard_faults_total);
                    // Without a base no total can count (see xray.tensors.changed above).
                    if (total === null || s.best === null) continue;
                    const bytes = nonNegative(f.hard_fault_bytes_total);
                    const prev = s.faults.get(name);
                    s.faults.set(name, {
                        pos,
                        total: prev ? Math.max(prev.total, total) : total,
                        bytes: bytes === null ? (prev?.bytes ?? null) : prev && prev.bytes !== null ? Math.max(prev.bytes, bytes) : bytes,
                        ev: e,
                    });
                }
                // Kept whether or not a base exists: in a keyframe's tick the fault events come before the table parts.
                if (pulsing.length > 0 && (s.residencyNs === null || e.mono_ns >= s.residencyNs)) {
                    s.pulses.push({ ns: e.mono_ns, names: pulsing });
                }
                break;
            }
            default:
                break;
        }
    }

    const evidence = new Map<string, ObservatoryEvent>();
    const tracing = new Map<string, string | null>();
    for (const p of base.processes) tracing.set(p.instance, p.hardFaultTracing);

    const buildOne = (s: ModelState, b: XrayModel | undefined): Xray3dModel => {
        const last = b ? b.history[b.history.length - 1] : undefined;
        const layers = last ? last.layers : [];
        let mode: Xray3dMode = layers.length > 0 ? "layers" : "none";
        let tableSeq: number | null = null;
        const tensors: Xray3dTensor[] = [];
        const table = s.best;
        if (table) {
            mode = "tensors";
            tableSeq = table.seq;
            const byName = new Map<string, number>();
            const evPos: number[] = [];
            const evRef: ObservatoryEvent[] = [];
            for (let p = 0; p < table.parts; p += 1) {
                const part = table.got.get(p);
                if (!part) continue;
                for (const r of part.rows) {
                    const index = tensors.length;
                    byName.set(r.name, index);
                    evPos.push(part.pos);
                    evRef.push(part.ev);
                    tensors.push({
                        index,
                        name: r.name,
                        layer: r.layer,
                        group: r.group,
                        type: r.type,
                        bytes: r.bytes,
                        ratio: r.ratio,
                        faultsTotal: r.faults,
                        faultBytesTotal: r.faultBytes,
                        faultedNow: false,
                        evidenceId: part.ev.event_id,
                    });
                }
            }
            // Both maps hold entries positioned after the base only (they are emptied when a table completes).
            for (const [name, c] of s.changes) {
                const i = byName.get(name);
                if (i === undefined) continue;
                tensors[i]!.ratio = c.to;
                if (c.pos > evPos[i]!) {
                    evPos[i] = c.pos;
                    evRef[i] = c.ev;
                }
            }
            for (const [name, f] of s.faults) {
                const i = byName.get(name);
                if (i === undefined) continue;
                const t = tensors[i]!;
                t.faultsTotal = t.faultsTotal === null ? f.total : Math.max(t.faultsTotal, f.total);
                if (f.bytes !== null) {
                    t.faultBytesTotal = t.faultBytesTotal === null ? f.bytes : Math.max(t.faultBytesTotal, f.bytes);
                }
                if (f.pos > evPos[i]!) {
                    evPos[i] = f.pos;
                    evRef[i] = f.ev;
                }
            }
            // The cursor's tick starts at the newest residency sample; compared by value, so a tie in mono_ns pulses.
            const tick = s.residencyNs;
            if (tick !== null) {
                for (const pulse of s.pulses) {
                    if (pulse.ns < tick) continue;
                    for (const name of pulse.names) {
                        const i = byName.get(name);
                        if (i !== undefined) tensors[i]!.faultedNow = true;
                    }
                }
            }
            for (let i = 0; i < tensors.length; i += 1) {
                const t = tensors[i]!;
                t.evidenceId = evRef[i]!.event_id;
                evidence.set(t.evidenceId, evRef[i]!);
            }
        }
        evidence.set(s.latest.event_id, s.latest);
        // The table parts repeat what xray.model.mapped says; they fill in when that event is not in view.
        const meta = s.meta;
        return {
            key: s.key,
            instance: s.instance,
            node: s.node,
            model: s.model,
            modelFile: s.modelFile,
            siModel: b?.siModel ?? meta?.siModel ?? null,
            architecture: b?.architecture ?? meta?.architecture ?? null,
            layerCount: b && b.layerCount > 0 ? b.layerCount : (meta?.layerCount ?? 0),
            layerBucket: b?.layerBucket ?? 1,
            mode,
            tableSeq,
            tableComplete: table !== null || !s.partsSeen,
            tensorCount: tensors.length,
            tensors,
            layers: layers.slice(),
            faultLayers: b?.faultLayers ?? null,
            residentBytes: b?.residentBytes ?? 0,
            totalBytes: b?.totalBytes ?? 0,
            residentRatio: b?.residentRatio ?? 0,
            hardFaultTracing: tracing.get(s.instance) ?? null,
            unmapped: b?.unmapped ?? false,
            lastSampleNs: s.sampleNs,
            latestEventId: s.latest.event_id,
        };
    };

    const baseByKey = new Map<string, XrayModel>();
    for (const b of base.models) baseByKey.set(b.key, b);
    const out: Xray3dModel[] = [];
    for (const b of base.models) {
        // Every event type that creates a flat model also creates a state here.
        const s = states.get(b.key);
        if (!s) continue;
        out.push(buildOne(s, b));
    }
    // A table can arrive before any other event names its model.
    for (const s of states.values()) {
        if (!baseByKey.has(s.key)) out.push(buildOne(s, undefined));
    }
    out.sort((x, y) => y.lastSampleNs - x.lastSampleNs);

    const gpu = new Map<string, XrayGpuAdapter>();
    const ordered = [...base.processes].sort((x, y) => Number(x.exited) - Number(y.exited));
    for (const p of ordered) for (const g of p.gpu) if (!gpu.has(g.luid)) gpu.set(g.luid, g);

    return { present: base.present, models: out, gpu: [...gpu.values()], events: evidence };
}

/** Signature that changes exactly when the view would draw differently: last visible xray event id + visible xray event count. */
export function xray3dStamp(events: readonly ObservatoryEvent[]): string {
    let count = 0;
    let lastId = "";
    for (const e of events) {
        if (!isXrayEvent(e)) continue;
        count += 1;
        lastId = e.event_id;
    }
    return `${lastId}#${count}`;
}
