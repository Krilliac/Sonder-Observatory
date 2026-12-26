/**
 * Read model for the 3D Memory view: one block per GGUF tensor.
 *
 * Builds on src/xray/model.ts (which derives models, processes, GPU, layer
 * history and per-layer faults) and adds the tensor layer from the
 * `xray.model.tensors` keyframes, `xray.tensors.changed` and
 * `xray.faults.tensors` events (Sonder-Xray, docs/EVENTS.md). Linked models
 * also read Inference load placement and layer timing. Pure: no DOM, no three.js.
 *
 * Per-tensor ratios and fault totals come from X-ray's main stream only, in
 * main-stream order (docs/integration/xray3d.md, "Rebuilding per-tensor
 * state"): a subscriber receives the main and the samples stream as two
 * independent suffixes, and across streams only `mono_ns` orders events. The
 * samples stream is read for one thing here: the tick a fault pulse belongs to.
 */
import type { ObservatoryEvent } from "../protocol/events";
import { sequenceStreamKey } from "../query/identity";
import { createFlatXrayReducer, isXrayEvent, xrayMapping, xrayModelKey, xraySameName, type XrayGpuAdapter, type XrayModel } from "../xray/model";
import { createPlacementIndex, createPlacementStamp, type Xray3dPlacement, type XrayLayerExecution } from "./placement";

export type Xray3dMode = "tensors" | "layers" | "none";

/**
 * Where the model's tensor table stands at the cursor:
 * - "complete": a complete table is in use (mode "tensors").
 * - "unsupported": no table part is in view and the producer's version reads as a version below 0.2.0 (the
 *   first that sends tables).
 * - "awaited": the producer may send tables (its version is 0.2.0 or newer, or does not read as a version at
 *   all: a development build, a commit hash), no part of one is in view yet and nothing reset the model's
 *   per-tensor state. X-ray repeats the table.
 * - "interrupted": a table is partly in view (parts missing, rows that do not add up to `tensor_count`, or the
 *   first table still arriving), or the per-tensor state was reset (a new mapping or an unmap after table parts
 *   were seen, or a gap in the main-stream sequence of a producer that may send tables) and no complete table
 *   has followed.
 */
export type Xray3dTableState = "complete" | "unsupported" | "awaited" | "interrupted";

/**
 * The smallest move of a tensor's resident ratio that counts as a residency change: 5 points, the threshold from
 * which Sonder X-ray sends an xray.tensors.changed entry. A difference between two tensor tables is held to the
 * same threshold, so a slow drift is dated when it adds up to 5 points and a wobble below it never is.
 */
export const XRAY3D_CHANGE_MIN = 0.05;

/** Keeps a difference of exactly 5 points (0.6 - 0.55 is a little under 0.05 in binary) on the counting side. */
const CHANGE_EPSILON = 1e-9;

/** Maximum tensors accepted per model in `buildXray3dView` to keep 3D memory views bounded. */
export const MAX_XRAY3D_TENSORS = 16_384;
/** Maximum `xray.model.tensors` parts accepted per table in `buildXray3dView`. */
export const MAX_XRAY3D_TABLE_PARTS = 1_024;

export interface Xray3dTensorsTruncated {
    /** Tensors retained for display (0 when an oversized `parts` count caused the table to be skipped). */
    shown: number;
    /** Total `tensor_count` declared by X-ray, or null if not reported. */
    reported: number | null;
    /** Declared `parts` count when the table exceeded `MAX_XRAY3D_TABLE_PARTS`. */
    parts?: number;
}

/** The first Sonder X-ray version that sends xray.model.tensors (Sonder-Xray docs/EVENTS.md). */
export const XRAY_TABLE_MIN_VERSION: readonly [number, number, number] = [0, 2, 0];

/**
 * True when `version` reads as `major.minor[.patch]` (an optional leading "v", anything after the numbers
 * ignored, so "0.1.9-dev" counts as 0.1.9) and is below XRAY_TABLE_MIN_VERSION: an X-ray that sends no tensor
 * table. False for 0.2.0 or newer, and for anything that does not read as a version ("dev", a commit hash, no
 * version at all): such a build is not known to be older.
 */
export function xrayPredatesTables(version: unknown): boolean {
    if (typeof version !== "string") return false;
    const m = /^v?(\d+)\.(\d+)(?:\.(\d+))?/.exec(version.trim());
    if (!m) return false;
    const got = [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
    for (let i = 0; i < 3; i += 1) {
        if (got[i]! !== XRAY_TABLE_MIN_VERSION[i]!) return got[i]! < XRAY_TABLE_MIN_VERSION[i]!;
    }
    return false;
}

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
     * `mono_ns` of the tensor's newest residency change in view at the cursor, by one rule for two sources. The
     * tensor has a baseline: the ratio at its last dated change, or the ratio of its first table row when it has
     * none. An xray.tensors.changed entry for it always dates it and makes its `to` the baseline. A complete table
     * dates it only when its `resident_ratio` is `XRAY3D_CHANGE_MIN` (5 points) or more away from the baseline; the
     * time is then that of the table part with the row, and the row's ratio becomes the baseline (when X-ray sends
     * a table it sends no change entries for the model). Kept across the table repeats. Null when no change of the
     * tensor is in view since the model's per-tensor state was last reset (a new mapping, an unmap, a gap in the
     * main stream): "no change in view", which is not "never changed".
     */
    lastChangeNs: number | null;
    /**
     * Id of the newest visible main-stream event that says something about this tensor since the table in use
     * began: its table part, a later change, or a later fault entry.
     */
    evidenceId: string;
}

export interface Xray3dModel {
    /** Same key as XrayModel.key in src/xray/model.ts: producer instance + mapping id, or + model file for events without one. */
    key: string;
    instance: string;
    node: string;
    model: string;
    modelFile: string;
    /** X-ray's id of this mapping (`mapping`); null when the events carry none (X-ray 0.1.0, older recordings). */
    mapping: number | null;
    siModel: string | null;
    /** The producer instance of Sonder Inference that X-ray says loaded the file (`si_instance_id`); absent when not reported. */
    siInstanceId?: string;
    /** The model instance ID X-ray reported for the mapping last (the envelope's `model_instance_id`); absent when not reported. */
    modelInstanceId?: string;
    /** Load-time placement of the linked Inference model, if reported in view. */
    placement?: Xray3dPlacement | null;
    /** Per-layer execution of the linked model from attributable timing events. */
    execution?: ReadonlyMap<number, XrayLayerExecution>;
    /** The link is by model name only and samples of the model from a process other than the latest load's were not attributed. */
    executionLeftOut?: true;
    architecture: string | null;
    layerCount: number;
    layerBucket: number;
    mode: Xray3dMode;
    /** table_seq of the keyframe in use, null in "layers"/"none" mode. Restarts at 1 for a new mapping. */
    tableSeq: number | null;
    /** Why there is or is not a tensor table in use; see Xray3dTableState. */
    tableState: Xray3dTableState;
    /** False exactly when `tableState` is "interrupted". */
    tableComplete: boolean;
    tensorCount: number;
    /** Present when a tensor table exceeded `MAX_XRAY3D_TENSORS` or `MAX_XRAY3D_TABLE_PARTS`. */
    tensorsTruncated?: Xray3dTensorsTruncated;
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

/** The key of the process of an X-ray instance whose process id is not known here: the instance stands for it. */
export function instanceProcessKey(instance: string): string {
    return `instance:${instance}`;
}

/**
 * A process X-ray watches, as far as the events in view tell it. A process is told by its node and its pid: two
 * X-ray instances attached to one pid on one node watch one process. An instance whose pid is not in view (no
 * `xray.attached` or `xray.process.sample` with a `pid`), or none of whose models is listed (its node is then not
 * known here), stands for its own process.
 */
export interface Xray3dProcess {
    /** `pid:<node>|<pid>`, or `instanceProcessKey` of the one instance. */
    key: string;
    /** The process id; null when the process is told by its X-ray instance only. */
    pid: number | null;
    /** The producer instances that watch it, in the order first seen. */
    instances: string[];
    /** Its adapters, each once: those of a live instance before those of an exited one. */
    gpu: XrayGpuAdapter[];
}

export interface Xray3dView {
    /** True when any xray.* event is visible. */
    present: boolean;
    /** Most recently sampled first. */
    models: Xray3dModel[];
    /** GPU adapters of the X-ray target processes, deduplicated by luid. */
    gpu: XrayGpuAdapter[];
    /**
     * The processes X-ray watches, in the order they were first seen. VRAM is reported per process, so the view of
     * several models draws one set of GPU columns per entry.
     */
    processes: Xray3dProcess[];
    /** The process of each producer instance that has a process event in view. */
    processOf: Map<string, Xray3dProcess>;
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
    /** Total valid rows parsed from this part before applying `MAX_XRAY3D_TENSORS`. */
    rawCount: number;
}

interface TableRec {
    seq: number;
    parts: number;
    /** `tensor_count` of the parts; null when they carry none (such a table never completes). */
    count: number | null;
    got: Map<number, PartRec>;
    /** Sum of `rawCount` across all received parts (checked against `count`). */
    rawRows: number;
    /** Sum of retained `rows.length` across all received parts (bounded by `MAX_XRAY3D_TENSORS`). */
    keptRows: number;
    /** True when one or more rows were dropped to stay within `MAX_XRAY3D_TENSORS`. */
    truncated: boolean;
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
 * `faults`, `pulses`, `meta`, `baseline` and `lastChange` are the per-tensor
 * state a reset clears.
 */
/** How many changes of a mapping's model instance ID are remembered (`ModelState.siModelInstanceChanges`). */
const LINK_CHANGES_KEPT = 32;

interface ModelState {
    key: string;
    instance: string;
    node: string;
    model: string;
    modelFile: string;
    mapping: number | null;
    siInstanceId: string | null;
    siModelInstanceId: string | null;
    /**
     * Each change of the model instance ID X-ray reported for the mapping, in replay order, with the replay
     * position of the event that first carried the new ID (repeats of an ID add nothing). The last entry is
     * `siModelInstanceId`. Only the newest `LINK_CHANGES_KEPT` are kept; `siModelInstanceDropped` says older ones were.
     */
    siModelInstanceChanges: { pos: number; id: string }[];
    siModelInstanceDropped: boolean;
    /** As `XrayModel.unmapped`, by the same events: an unmapped state leaves when the same name is mapped again. */
    unmapped: boolean;
    /** The table being assembled: the parts of the `table_seq` seen last. */
    pending: TableRec | null;
    /** The complete table in use (the base). */
    best: TableRec | null;
    /** Set when the latest accepted or skipped tensor table exceeded `MAX_XRAY3D_TENSORS` or `MAX_XRAY3D_TABLE_PARTS`. */
    tableTruncated: Xray3dTensorsTruncated | null;
    /** True once any table part of this model was seen; a reset does not clear it. */
    partsSeen: boolean;
    /** True from a main-stream gap of the producer until the model's next complete table. */
    gapped: boolean;
    /** Per tensor, the newest change after the base table. Empty while there is no base. */
    changes: Map<string, ChangeRec>;
    /** Per tensor, the largest totals of the fault entries after the base table. Empty while there is no base. */
    faults: Map<string, FaultRec>;
    /**
     * Per tensor name, the ratio its next table row is compared with: the ratio at its last dated change (`to` of a
     * change entry, or the row of the table that dated it), or its first table row since the last reset.
     */
    baseline: Map<string, number>;
    /**
     * Per tensor name, `mono_ns` of its newest residency change since the last reset: a change entry, or a complete
     * table whose ratio is 5 points or more away from `baseline`. Unlike `changes`, a complete table does not clear it.
     */
    lastChange: Map<string, number>;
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
    s.tableTruncated = null;
    s.changes.clear();
    s.faults.clear();
    s.baseline.clear();
    s.lastChange.clear();
    s.pulses = [];
    s.meta = null;
}

/** Records a residency change of `name` at `ns`; the newest one stands. */
function noteChange(s: ModelState, name: string, ns: number): void {
    const prev = s.lastChange.get(name);
    if (prev === undefined || ns > prev) s.lastChange.set(name, ns);
}

function parseRows(v: unknown): RawTensor[] {
    if (!Array.isArray(v)) return [];
    const rows: RawTensor[] = [];
    for (const item of v) {
        if (item === null || typeof item !== "object") continue;
        const t = item as Record<string, unknown>;
        const name = str(t.tensor);
        const bytes = num(t.bytes);
        const ratio = num(t.resident_ratio);
        // A row without a name, a size or a resident ratio cannot be shown as it is: it is not counted, so its
        // table never adds up to `tensor_count`. Unknown is never drawn as 0 B or 0%.
        if (name === null || bytes === null || ratio === null) continue;
        const layer = num(t.layer);
        rows.push({
            name,
            layer: layer === null ? -1 : Math.trunc(layer),
            group: str(t.group) ?? "other",
            type: str(t.type) ?? "?",
            bytes: Math.max(0, bytes),
            ratio: clamp01(ratio),
            faults: nonNegative(t.hard_faults_total),
            faultBytes: nonNegative(t.hard_fault_bytes_total),
        });
    }
    return rows;
}

/**
 * The events `buildXray3dView` reads, as a predicate to call once per event in
 * list order (it keeps state): every xray.* event, and every other main-stream
 * event of a producer name that has already sent an xray.* event on its main
 * stream (such an event uses the same `sequence` counter, so its absence is a
 * gap). `buildXray3dView` and `xray3dStamp` also read Inference loads and layer
 * timings (placement.ts), which don't affect the X-ray sequence-gap logic.
 */
function readFilter(): (e: ObservatoryEvent) => boolean {
    /** Producer names that sent an X-ray event on their main stream. */
    const xrayProducers = new Set<string>();
    return (e) => {
        if (isXrayEvent(e)) {
            if (onMainStream(e)) xrayProducers.add(e.producer.name);
            return true;
        }
        return xrayProducers.has(e.producer.name) && onMainStream(e);
    };
}

/**
 * Builds the view from events in replay order. `readFilter` identifies the X-ray
 * inputs and `createPlacementIndex` the Inference inputs. A session without any
 * X-ray event gives `present: false`.
 *
 * A model is one mapping: its key is the producer instance and the event's
 * `mapping`, or the instance and the model file for events without one
 * (`xrayModelKey`). An unmapped model leaves the list when a later
 * `xray.model.mapped` of the same instance carries the same `model` and
 * `model_file`, so re-maps do not pile up.
 *
 * The per-tensor rule, per model:
 * 1. `xray.model.mapped`, `xray.model.unmapped` and a gap in the `sequence`
 *    of the producer's main stream reset the model's tables, changes, fault
 *    totals and pulses. A gap in the samples stream resets nothing.
 * 2. A table is complete when parts 0..parts-1 of one `table_seq` are present
 *    and their rows add up to `tensor_count`. A row counts only with a name, a
 *    finite `bytes` and a finite `resident_ratio`. It then becomes the base, and
 *    changes and fault totals from before it are dropped. `table_seq` is never
 *    compared across tables: the table completed last is the base.
 * 3. Ratio: the row's value, then `to` of every change after the base.
 * 4. Fault totals: the row's fields (null when absent), then the larger of
 *    that and every fault entry after the base.
 * 5. Pulse: see `Xray3dTensor.faultedNow`.
 * 6. Last change: see `Xray3dTensor.lastChangeNs`. Unlike 3 and 4 it is kept
 *    across complete tables; only the resets of 1 clear it.
 * 7. Without a base there are no tensors (mode "layers" or "none").
 *
 * "After" is the position in `events`. Within one producer's main stream that
 * is the stream's own order, because any step of its `sequence` other than +1
 * resets the state.
 *
 * Cost: one pass over the events, a few map writes per table row, change and
 * fault entry (one more read per row when a table completes, for the
 * tensor's baseline), then one pass over the tensors of each model. Allocates the
 * per-model maps and the result; nothing is kept between calls.
 */
export function createXray3dReducer() {
    const flat = createFlatXrayReducer();
    let position = 0;
    const states = new Map<string, ModelState>();
    /** The model states of each producer instance: a gap in its main stream resets them all. */
    const byInstance = new Map<string, ModelState[]>();
    /** Last `sequence` seen per main sequence stream (`sequenceStreamKey`). */
    const lastMainSeq = new Map<string, number>();
    const reads = readFilter();
    const placements = createPlacementIndex();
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

    /** Replay position of the event being read. */
    let currentPos = 0;
    const noteLink = (state: ModelState, event: ObservatoryEvent): void => {
        state.siInstanceId = str(event.attributes.si_instance_id) || state.siInstanceId;
        if (event.model_instance_id && event.model_instance_id !== state.siModelInstanceId) {
            state.siModelInstanceChanges.push({ pos: currentPos, id: event.model_instance_id });
            if (state.siModelInstanceChanges.length > LINK_CHANGES_KEPT) {
                state.siModelInstanceChanges.shift();
                state.siModelInstanceDropped = true;
            }
        }
        state.siModelInstanceId = event.model_instance_id || state.siModelInstanceId;
        state.latest = event;
    };

    const stateFor = (e: ObservatoryEvent, a: Record<string, unknown>): ModelState => {
        const file = str(a.model_file) ?? str(a.model) ?? "model";
        const instance = instanceOf(e);
        const key = xrayModelKey(e, a);
        let s = states.get(key);
        if (!s) {
            s = {
                key,
                instance,
                node: e.producer.node_id,
                model: str(a.model) ?? file,
                modelFile: file,
                mapping: xrayMapping(a),
                siInstanceId: null,
                siModelInstanceId: null,
                siModelInstanceChanges: [],
                siModelInstanceDropped: false,
                unmapped: false,
                pending: null,
                best: null,
                tableTruncated: null,
                partsSeen: false,
                gapped: false,
                changes: new Map(),
                faults: new Map(),
                baseline: new Map(),
                lastChange: new Map(),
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
        noteLink(s, e);
        return s;
    };

    const apply = (e: ObservatoryEvent): void => {
        flat.apply(e);
        const pos = position;
        position += 1;
        currentPos = pos;
        placements.add(e, pos);
        if (!reads(e)) return;
        if (onMainStream(e)) {
            const key = mainKey(e);
            const last = lastMainSeq.get(key);
            if (last !== undefined && e.sequence !== last + 1) {
                // Main-stream events are missing (or out of order): what was built from the ones before cannot be continued.
                for (const s of byInstance.get(instanceOf(e)) ?? []) {
                    resetPerTensor(s);
                    s.gapped = true;
                }
            }
            lastMainSeq.set(key, e.sequence);
        }
        if (!isXrayEvent(e)) return;
        const a = e.attributes as Record<string, unknown>;
        switch (e.event_type) {
            case "xray.model.mapped": {
                const s = stateFor(e, a);
                resetPerTensor(s);
                s.unmapped = false;
                // A re-map has a new mapping id: the unmapped model of the same name it replaces leaves the list.
                const list = byInstance.get(s.instance)!;
                for (let i = list.length - 1; i >= 0; i -= 1) {
                    const o = list[i]!;
                    if (o === s || !o.unmapped || !xraySameName(o, s)) continue;
                    // Its table parts showed that this producer sends tables: the new mapping's table is awaited as a re-map's.
                    s.partsSeen = s.partsSeen || o.partsSeen;
                    states.delete(o.key);
                    list.splice(i, 1);
                }
                break;
            }
            case "xray.model.linked": {
                // As in src/xray/model.ts: a link without `mapping` is read for the models of that name which
                // have a mapping id (unmapped ones too), and adds no model keyed by the name beside them.
                const linked =
                    xrayMapping(a) === null
                        ? (byInstance.get(instanceOf(e)) ?? []).filter((o) => {
                              const file = str(a.model_file) ?? str(a.model) ?? "model";
                              return o.mapping !== null && o.modelFile === file && o.model === (str(a.model) ?? file);
                          })
                        : [];
                if (linked.length > 0) {
                    for (const s of linked) noteLink(s, e);
                } else {
                    const s = stateFor(e, a);
                    // A mapping id is never reused: only its own xray.model.mapped makes a mapping live.
                    if (s.mapping === null) s.unmapped = false;
                }
                break;
            }
            case "xray.model.unmapped": {
                const s = stateFor(e, a);
                resetPerTensor(s);
                s.unmapped = true;
                break;
            }
            case "xray.residency.sample": {
                const s = stateFor(e, a);
                // As in src/xray/model.ts: a sample does not bring an unmapped mapping back.
                if (s.mapping === null) s.unmapped = false;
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
                if (parts > MAX_XRAY3D_TABLE_PARTS) {
                    s.pending = null;
                    s.tableTruncated = {
                        shown: s.best ? s.best.keptRows : 0,
                        reported: total !== null && total >= 0 ? Math.trunc(total) : null,
                        parts,
                    };
                    break;
                }
                let t = s.pending;
                if (!t || t.seq !== seq || t.parts !== parts || t.count !== total) {
                    t = { seq, parts, count: total, got: new Map(), rawRows: 0, keptRows: 0, truncated: false };
                    s.pending = t;
                }
                const parsed = parseRows(a.tensors);
                const prevPart = t.got.get(part);
                if (prevPart) {
                    t.rawRows -= prevPart.rawCount;
                    t.keptRows -= prevPart.rows.length;
                }
                const room = Math.max(0, MAX_XRAY3D_TENSORS - t.keptRows);
                const kept = parsed.length <= room ? parsed : parsed.slice(0, room);
                if (kept.length < parsed.length) {
                    t.truncated = true;
                }
                t.rawRows += parsed.length;
                t.keptRows += kept.length;
                t.got.set(part, { ev: e, pos, rows: kept, rawCount: parsed.length });
                if (t.count !== null && t.got.size === parts && t.rawRows === t.count) {
                    // Complete: this part is the table's last. Everything recorded so far is before it.
                    // A row 5 points or more away from the tensor's baseline changed without a change entry
                    // (X-ray sends none for a model when it sends its table, and none for a smaller move): the
                    // table dates that change and its ratio is the new baseline. A tensor's first row since a
                    // reset only sets the baseline, so nothing is compared across a reset.
                    for (const p of t.got.values()) {
                        for (const r of p.rows) {
                            const was = s.baseline.get(r.name);
                            if (was === undefined) {
                                s.baseline.set(r.name, r.ratio);
                            } else if (Math.abs(r.ratio - was) >= XRAY3D_CHANGE_MIN - CHANGE_EPSILON) {
                                noteChange(s, r.name, p.ev.mono_ns);
                                s.baseline.set(r.name, r.ratio);
                            }
                        }
                    }
                    s.best = t;
                    s.pending = null;
                    s.gapped = false;
                    s.tableTruncated = t.truncated ? { shown: t.keptRows, reported: t.count } : null;
                    s.changes.clear();
                    s.faults.clear();
                }
                break;
            }
            case "xray.tensors.changed": {
                const s = stateFor(e, a);
                if (!Array.isArray(a.changes)) break;
                for (const item of a.changes as unknown[]) {
                    if (item === null || typeof item !== "object") continue;
                    const c = item as Record<string, unknown>;
                    const name = str(c.tensor);
                    const to = num(c.to);
                    if (name === null || to === null) continue;
                    const ratio = clamp01(to);
                    // When the tensor changed is known with or without a base table; an entry always dates it.
                    noteChange(s, name, e.mono_ns);
                    s.baseline.set(name, ratio);
                    // Without a base no change can count towards a ratio: any later table is positioned after it.
                    if (s.best === null) continue;
                    s.changes.set(name, { pos, to: ratio, ev: e });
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
    };

    const report = (): Xray3dView => {
    const base = flat.report();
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
                        lastChangeNs: s.lastChange.get(r.name) ?? null,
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
        // A table part in view shows that the producer sends tables, whatever its version string says.
        const older = !s.partsSeen && xrayPredatesTables(s.latest.producer.version);
        const tableState: Xray3dTableState = table !== null ? "complete" : older ? "unsupported" : s.partsSeen || s.gapped ? "interrupted" : "awaited";
        const siModel = b?.siModel ?? meta?.siModel ?? null;
        const placement = placements.forModel({
            siModel,
            siInstanceId: s.siInstanceId,
            modelInstanceId: s.siModelInstanceId ?? b?.modelInstanceId ?? null,
            producer: s.latest.producer,
            ...(s.siModelInstanceId !== null ? { idChanges: s.siModelInstanceChanges, idChangesDropped: s.siModelInstanceDropped } : {}),
        });
        return {
            key: s.key,
            instance: s.instance,
            node: s.node,
            model: s.model,
            modelFile: s.modelFile,
            mapping: s.mapping,
            siModel,
            ...(s.siInstanceId !== null ? { siInstanceId: s.siInstanceId } : {}),
            ...((s.siModelInstanceId ?? b?.modelInstanceId ?? null) !== null ? { modelInstanceId: (s.siModelInstanceId ?? b?.modelInstanceId)! } : {}),
            ...placement,
            architecture: b?.architecture ?? meta?.architecture ?? null,
            layerCount: b && b.layerCount > 0 ? b.layerCount : (meta?.layerCount ?? 0),
            layerBucket: b?.layerBucket ?? 1,
            mode,
            tableSeq,
            tableState,
            tableComplete: tableState !== "interrupted",
            tensorCount: tensors.length,
            ...(s.tableTruncated !== null ? { tensorsTruncated: s.tableTruncated } : {}),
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

    // One entry per process: by node and pid where the pid is in view, else by the instance that reports it.
    const nodeOf = new Map<string, string>();
    for (const m of out) if (!nodeOf.has(m.instance)) nodeOf.set(m.instance, m.node);
    const processes: Xray3dProcess[] = [];
    const processOf = new Map<string, Xray3dProcess>();
    const processByKey = new Map<string, Xray3dProcess>();
    for (const p of base.processes) {
        const node = nodeOf.get(p.instance);
        const known = p.pid !== null && node !== undefined;
        const key = known ? `pid:${node}|${p.pid}` : instanceProcessKey(p.instance);
        let process = processByKey.get(key);
        if (!process) {
            process = { key, pid: known ? p.pid : null, instances: [], gpu: [] };
            processByKey.set(key, process);
            processes.push(process);
        }
        process.instances.push(p.instance);
        processOf.set(p.instance, process);
    }
    for (const p of ordered) {
        const process = processOf.get(p.instance);
        for (const g of p.gpu) if (process && !process.gpu.some((x) => x.luid === g.luid)) process.gpu.push(g);
    }

    return { present: base.present, models: out, gpu: [...gpu.values()], processes, processOf, events: evidence };
    };
    return { apply, report };
}

export function buildXray3dView(events: readonly ObservatoryEvent[]): Xray3dView {
    const reducer = createXray3dReducer();
    for (const event of events) reducer.apply(event);
    return reducer.report();
}

function cloneXrayGpuAdapter(g: XrayGpuAdapter): XrayGpuAdapter {
    return { ...g, engines: g.engines.map((en) => ({ ...en })) };
}

/** Returns a detached deep copy of an `Xray3dView` (borrowing immutable event objects). */
export function cloneXray3dView(view: Xray3dView): Xray3dView {
    const gpuByOrig = new Map<XrayGpuAdapter, XrayGpuAdapter>();
    const cloneGpu = (g: XrayGpuAdapter): XrayGpuAdapter => {
        let copy = gpuByOrig.get(g);
        if (!copy) {
            copy = cloneXrayGpuAdapter(g);
            gpuByOrig.set(g, copy);
        }
        return copy;
    };
    const procByOrig = new Map<Xray3dProcess, Xray3dProcess>();
    const processes = view.processes.map((p) => {
        const copy: Xray3dProcess = {
            ...p,
            instances: p.instances.slice(),
            gpu: p.gpu.map(cloneGpu),
        };
        procByOrig.set(p, copy);
        return copy;
    });
    const processOf = new Map<string, Xray3dProcess>();
    for (const [inst, proc] of view.processOf) {
        processOf.set(inst, procByOrig.get(proc) ?? { ...proc, instances: proc.instances.slice(), gpu: proc.gpu.map(cloneGpu) });
    }
    const models = view.models.map((m): Xray3dModel => ({
        ...m,
        ...(m.placement !== undefined
            ? {
                  placement: m.placement
                      ? {
                            ...m.placement,
                            ...(m.placement.numericIssues !== undefined
                                ? { numericIssues: m.placement.numericIssues.slice() }
                                : {}),
                        }
                      : null,
              }
            : {}),
        ...(m.execution !== undefined
            ? {
                  execution: new Map(
                      [...m.execution].map(([k, v]) => [k, { ...v, devices: v.devices.slice() }]),
                  ),
              }
            : {}),
        ...(m.tensorsTruncated !== undefined ? { tensorsTruncated: { ...m.tensorsTruncated } } : {}),
        tensors: m.tensors.map((t) => ({ ...t })),
        layers: m.layers.slice(),
        faultLayers: m.faultLayers ? m.faultLayers.slice() : null,
    }));
    return {
        present: view.present,
        models,
        gpu: view.gpu.map(cloneGpu),
        processes,
        processOf,
        events: new Map(view.events),
    };
}

export { readFilter as xray3dReadFilter };

/**
 * Signature of the X-ray and Inference events `buildXray3dView` reads from
 * `events`: the id of the last one and how many there are, for X-ray's events
 * and for the Inference loads and layer timings of a model that some X-ray
 * event links to (`createPlacementStamp`; the timings of a model that is not
 * mapped never change the view, so they do not change the stamp). For the
 * prefixes of one event list (the replay cursor) and for a list that only
 * grows (live), two lists with the same stamp read the same events, so the
 * view is the same; an event that is not read never changes it. One pass; it
 * allocates the filter's set and one counter per model name and ID.
 */
export function xray3dStamp(events: readonly ObservatoryEvent[]): string {
    const reads = readFilter();
    const placements = createPlacementStamp();
    let count = 0;
    let lastId = "";
    for (let pos = 0; pos < events.length; pos += 1) {
        const e = events[pos]!;
        if (!reads(e)) {
            placements.note(e, pos);
            continue;
        }
        placements.link(e);
        count += 1;
        lastId = e.event_id;
    }
    const linked = placements.result();
    return linked === "" ? `${lastId}#${count}` : `${lastId}#${count}|${linked}`;
}
