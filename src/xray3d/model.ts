/**
 * Read model for the 3D Memory view: one block per GGUF tensor.
 *
 * Builds on src/xray/model.ts (which derives models, processes, GPU, layer
 * history and per-layer faults) and adds the tensor layer from the
 * `xray.model.tensors` keyframes, `xray.tensors.changed` and
 * `xray.faults.tensors` events (Sonder-Xray, docs/EVENTS.md). It only reads
 * what those events carry; nothing is estimated. Pure: no DOM, no three.js.
 */
import type { ObservatoryEvent } from "../protocol/events";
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
    /** Resident ratio 0..1 at the cursor: the keyframe value, then later xray.tensors.changed. */
    ratio: number;
    /** Cumulative hard faults (0 when never reported). */
    faultsTotal: number;
    faultBytesTotal: number;
    /** True when the tensor is in the newest xray.faults.tensors event and that event belongs to the cursor's tick. */
    faultedNow: boolean;
    /** Id of the newest visible event that says something about this tensor (table part, change, or fault report). */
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
    /** table_seq of the keyframe in use, null in "layers"/"none" mode. */
    tableSeq: number | null;
    /** False when the newest table seen has parts missing and no older complete one exists. */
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
    /** mono_ns of the newest X-ray sample for this model (0 when none). */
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

/** A faults.tensors event is "the cursor's tick" when it is at most this much older than the newest sample. */
const FAULT_TICK_NS = 1_500_000_000;

interface RawTensor {
    name: string;
    layer: number;
    group: string;
    type: string;
    bytes: number;
    ratio: number;
}

interface PartRec {
    ev: ObservatoryEvent;
    rows: RawTensor[];
}

interface TableRec {
    seq: number;
    parts: number;
    got: Map<number, PartRec>;
    /** Event index of the part that last completed this table. */
    lastPos: number;
}

interface ChangeRec {
    pos: number;
    name: string;
    to: number;
    ev: ObservatoryEvent;
}

interface FaultRec {
    pos: number;
    total: number;
    bytes: number;
    ev: ObservatoryEvent;
}

interface ModelState {
    key: string;
    instance: string;
    node: string;
    model: string;
    modelFile: string;
    tables: Map<number, TableRec>;
    best: TableRec | null;
    partsSeen: boolean;
    /** Changes since the best table's last part (or since the mapping began when none). */
    changes: ChangeRec[];
    faults: Map<string, FaultRec>;
    lastFaults: { ev: ObservatoryEvent; names: Set<string> } | null;
    residencyNs: number;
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

function instanceOf(e: ObservatoryEvent): string {
    return e.producer.instance_id ?? `${e.producer.name}@${e.producer.node_id}`;
}

function resetMapping(s: ModelState): void {
    s.tables.clear();
    s.best = null;
    s.partsSeen = false;
    s.changes = [];
    s.faults.clear();
    s.lastFaults = null;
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
        });
    }
    return rows;
}

/**
 * Builds the view from events in replay order. Only X-ray events are read; a
 * session without any gives `present: false`.
 */
export function buildXray3dView(events: readonly ObservatoryEvent[]): Xray3dView {
    const base = buildXrayView(events);
    const states = new Map<string, ModelState>();

    const stateFor = (e: ObservatoryEvent, a: Record<string, unknown>): ModelState => {
        const file = str(a.model_file) ?? str(a.model) ?? "model";
        const key = `${instanceOf(e)}|${file}`;
        let s = states.get(key);
        if (!s) {
            s = {
                key,
                instance: instanceOf(e),
                node: e.producer.node_id,
                model: str(a.model) ?? file,
                modelFile: file,
                tables: new Map(),
                best: null,
                partsSeen: false,
                changes: [],
                faults: new Map(),
                lastFaults: null,
                residencyNs: 0,
                sampleNs: 0,
                latest: e,
            };
            states.set(key, s);
        }
        s.latest = e;
        return s;
    };

    for (let pos = 0; pos < events.length; pos += 1) {
        const e = events[pos]!;
        if (!isXrayEvent(e)) continue;
        const a = e.attributes as Record<string, unknown>;
        switch (e.event_type) {
            case "xray.model.mapped":
                resetMapping(stateFor(e, a));
                break;
            case "xray.model.linked":
                stateFor(e, a);
                break;
            case "xray.model.unmapped":
                resetMapping(stateFor(e, a));
                break;
            case "xray.residency.sample": {
                const s = stateFor(e, a);
                s.residencyNs = Math.max(s.residencyNs, e.mono_ns);
                s.sampleNs = Math.max(s.sampleNs, e.mono_ns);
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
                const s = stateFor(e, a);
                if (s.best !== null && seq < s.best.seq) break;
                s.partsSeen = true;
                let t = s.tables.get(seq);
                if (!t || t.parts !== parts) {
                    t = { seq, parts, got: new Map(), lastPos: -1 };
                    s.tables.set(seq, t);
                }
                t.got.set(part, { ev: e, rows: parseRows(a.tensors) });
                if (t.got.size === parts) {
                    t.lastPos = pos;
                    s.best = t;
                    for (const k of [...s.tables.keys()]) if (k < seq) s.tables.delete(k);
                    if (s.changes.length > 0) s.changes = s.changes.filter((c) => c.pos > pos);
                }
                break;
            }
            case "xray.tensors.changed": {
                const list = Array.isArray(a.changes) ? (a.changes as unknown[]) : [];
                const s = stateFor(e, a);
                for (const item of list) {
                    if (item === null || typeof item !== "object") continue;
                    const c = item as Record<string, unknown>;
                    const name = str(c.tensor);
                    const to = num(c.to);
                    if (name === null || to === null) continue;
                    s.changes.push({ pos, name, to: clamp01(to), ev: e });
                }
                break;
            }
            case "xray.faults.tensors": {
                const list = Array.isArray(a.tensors) ? (a.tensors as unknown[]) : [];
                const s = stateFor(e, a);
                const names = new Set<string>();
                for (const item of list) {
                    if (item === null || typeof item !== "object") continue;
                    const f = item as Record<string, unknown>;
                    const name = str(f.tensor);
                    const total = num(f.hard_faults_total);
                    if (name === null || total === null) continue;
                    names.add(name);
                    s.faults.set(name, {
                        pos,
                        total: Math.max(0, total),
                        bytes: Math.max(0, num(f.hard_fault_bytes_total) ?? s.faults.get(name)?.bytes ?? 0),
                        ev: e,
                    });
                }
                s.lastFaults = { ev: e, names };
                s.sampleNs = Math.max(s.sampleNs, e.mono_ns);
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
                    evPos.push(-1);
                    evRef.push(part.ev);
                    tensors.push({
                        index,
                        name: r.name,
                        layer: r.layer,
                        group: r.group,
                        type: r.type,
                        bytes: r.bytes,
                        ratio: r.ratio,
                        faultsTotal: 0,
                        faultBytesTotal: 0,
                        faultedNow: false,
                        evidenceId: part.ev.event_id,
                    });
                }
            }
            for (const c of s.changes) {
                if (c.pos <= table.lastPos) continue;
                const i = byName.get(c.name);
                if (i === undefined) continue;
                tensors[i]!.ratio = c.to;
                evPos[i] = c.pos;
                evRef[i] = c.ev;
            }
            for (const [name, f] of s.faults) {
                const i = byName.get(name);
                if (i === undefined) continue;
                const t = tensors[i]!;
                t.faultsTotal = f.total;
                t.faultBytesTotal = f.bytes;
                if (f.pos > Math.max(evPos[i]!, table.lastPos)) {
                    evPos[i] = f.pos;
                    evRef[i] = f.ev;
                }
            }
            const lf = s.lastFaults;
            const now = lf !== null && lf.ev.mono_ns >= s.residencyNs - FAULT_TICK_NS;
            if (lf !== null && now) {
                for (const name of lf.names) {
                    const i = byName.get(name);
                    if (i !== undefined) tensors[i]!.faultedNow = true;
                }
            }
            for (let i = 0; i < tensors.length; i += 1) {
                const t = tensors[i]!;
                t.evidenceId = evRef[i]!.event_id;
                evidence.set(t.evidenceId, evRef[i]!);
            }
        }
        evidence.set(s.latest.event_id, s.latest);
        return {
            key: s.key,
            instance: s.instance,
            node: s.node,
            model: s.model,
            modelFile: s.modelFile,
            siModel: b?.siModel ?? null,
            architecture: b?.architecture ?? null,
            layerCount: b?.layerCount ?? 0,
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
