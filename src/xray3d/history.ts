/**
 * Residency over time ("History") of the 3D Memory tab: what X-ray's per-layer samples say, one row per sample
 * (merged oldest-first once there are more than `HISTORY_ROWS`), derived from the events at the replay cursor.
 * Pure: no DOM, no three.js.
 *
 * It reads the events itself (never the flat read model, which keeps 120 samples and turns a value that is not a
 * number into 0). A value that is not reported is `null` and is never drawn or averaged in. Hard faults per layer
 * are not sent per tick: X-ray sends cumulative totals per layer slot (`xray.faults.sample`, `layers_total`), so a
 * tick's faults are the difference of two consecutive totals, and "not known" wherever that difference cannot be
 * trusted (docs/integration/xray3d.md, "History").
 */
import type { ObservatoryEvent } from "../protocol/events";
import { sequenceStreamKey } from "../query/identity";
import { isXrayEvent, xrayModelKey } from "../xray/model";
import type { Xray3dModel } from "./model";

/** Rows the surface has at most: with more samples the oldest rows hold several. */
export const HISTORY_ROWS = 240;

/** What a cell or a row says about hard faults: some, none, not known for it, or not traced at all. */
export type FaultMark = "faults" | "none" | "unknown" | "untraced";

/** The tab's two views of a model. */
export type Xray3dView3d = "map" | "history";

export interface HistorySample {
    /** The `xray.residency.sample`. */
    eventId: string;
    /** The `xray.faults.sample` paired with it; null when none is. */
    faultsEventId: string | null;
    ns: number;
    /** Position among the samples in view, 0 for the oldest. */
    ordinal: number;
    /** Resident share per layer slot, clamped to 0..1; null where X-ray reports no number. */
    shares: (number | null)[];
    /**
     * Hard faults of this tick per layer slot (the difference of two cumulative totals); null where that is not
     * known. The whole array is null when the sample has no hard-fault data (tracing is off).
     */
    faults: (number | null)[] | null;
    /** `hard_faults` of the paired faults sample: the model-level count of the tick; null when none or not a number. */
    tickFaults: number | null;
}

export interface HistoryRow {
    /** The ordinals of its first and last sample. */
    from: number;
    to: number;
    /** How many samples it holds. */
    width: number;
    newestNs: number;
    oldestNs: number;
    /** Residency sample events of the row, newest first. */
    eventIds: string[];
    /** The paired `xray.faults.sample` events of those samples, newest first (samples with none are left out). */
    faultEventIds: string[];
    /** Per slot: the mean of the shares reported in the row; null when none is. */
    shares: (number | null)[];
    /** Per slot: the sum of the known per-tick fault counts; null when no tick of the row has a known count. */
    faults: (number | null)[];
    /** Per slot: how many samples of the row have no known count (so `faults` is a lower bound where this is above 0). */
    unknown: number[];
    marks: FaultMark[];
}

export interface ModelHistory {
    /** `Xray3dModel.key`. */
    key: string;
    /** Layer slots (columns), the count of the newest sample. */
    slots: number;
    /** Layers per slot and layer count, as the newest sample reports them. */
    layerBucket: number;
    layerCount: number;
    /** True when hard faults are traced: faults samples are in view and X-ray did not say tracing is off or unavailable. */
    traced: boolean;
    /** Samples that are rows (or inside one). */
    samples: number;
    /** Samples with a known hard-fault count above 0 in at least one layer. */
    faultedSamples: number;
    /** Residency samples of the model in view that are not: no per-layer value, or another slot count or bucket than the newest. */
    skipped: number;
    /** Oldest first; the last one is the newest sample alone. */
    rows: HistoryRow[];
    /** The residency and faults samples that rows name, by id. */
    events: Map<string, ObservatoryEvent>;
}

function num(v: unknown): number | null {
    return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** A list of numbers where an entry that is not one is null; null for a value that is no list. */
function entries(v: unknown): (number | null)[] | null {
    return Array.isArray(v) ? v.map(num) : null;
}

function bucketOf(v: unknown): number {
    const n = num(v);
    return n !== null && n >= 1 ? Math.trunc(n) : 1;
}

/**
 * The rows of `n` samples as inclusive ordinal ranges, oldest first. One row per sample while there are at most
 * `cap`; then the newest sample stays a row of its own and the ones before it are merged: adjacent rows of the
 * smallest width that start on an ordinal that is a multiple of twice that width, oldest first, stopping as soon as
 * the count is `cap`, and the same again at double the width. 241 samples: one pair and 239 singles; 480: a group
 * of four, 237 pairs and two singles. Widths never grow towards the newest sample, and a sample that joins at the
 * newest end leaves every row behind the merged ones as it was. (A `cap` below 2 has no room for a row of its own
 * for the newest sample; the newest is then merged like the others.)
 */
export function historyBins(n: number, cap = HISTORY_ROWS): { from: number; to: number }[] {
    const count = Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
    const limit = Math.max(1, Math.trunc(cap));
    if (count <= limit) {
        return Array.from({ length: count }, (_, i) => ({ from: i, to: i }));
    }
    if (limit < 2) {
        return mergedBins(count, limit);
    }
    return [...mergedBins(count - 1, limit - 1), { from: count - 1, to: count - 1 }];
}

/** Number of 1-bits in a non-negative safe integer. */
function bitCount(n: number): number {
    let x = n;
    let c = 0;
    while (x > 0) {
        if (x % 2 === 1) {
            c += 1;
        }
        x = Math.floor(x / 2);
    }
    return c;
}

/** Appends dyadic binary-decomposition bins covering `[start, start + rem - 1]`, widest first. */
function pushBinaryTail(out: { from: number; to: number }[], start: number, rem: number): void {
    if (rem <= 0) {
        return;
    }
    let bit = 1;
    while (bit * 2 <= rem) {
        bit *= 2;
    }
    let pos = start;
    let left = rem;
    while (left > 0) {
        if (left >= bit) {
            out.push({ from: pos, to: pos + bit - 1 });
            pos += bit;
            left -= bit;
        }
        bit /= 2;
    }
}

/**
 * `count` samples merged oldest-first into at most `limit` aligned rows of power-of-two widths.
 * Closed-form O(limit): each pass `width = 2^k` starts with `floor(count / width)` aligned bins of `width` plus the
 * binary-decomposition bins of `count % width`, and stops on the first pass where merging `need` aligned pairs brings
 * the row count down to `limit`.
 */
function mergedBins(count: number, limit: number): { from: number; to: number }[] {
    if (count <= 0) {
        return [];
    }
    let width = 1;
    while (width < count) {
        const q = Math.floor(count / width);
        const rem = count - q * width;
        const total = q + bitCount(rem);
        if (total <= limit) {
            const out: { from: number; to: number }[] = [];
            for (let i = 0; i < q; i += 1) {
                const from = i * width;
                out.push({ from, to: from + width - 1 });
            }
            pushBinaryTail(out, q * width, rem);
            return out;
        }
        const avail = Math.floor(q / 2);
        const need = total - limit;
        if (need <= avail) {
            const out: { from: number; to: number }[] = [];
            const wide = width * 2;
            for (let i = 0; i < need; i += 1) {
                const from = i * wide;
                out.push({ from, to: from + wide - 1 });
            }
            for (let i = need * 2; i < q; i += 1) {
                const from = i * width;
                out.push({ from, to: from + width - 1 });
            }
            pushBinaryTail(out, q * width, rem);
            return out;
        }
        width *= 2;
    }
    const out: { from: number; to: number }[] = [];
    pushBinaryTail(out, 0, count);
    return out;
}

/**
 * One row from adjacent samples, oldest first. The share of a slot is the mean of the values reported (a slot no
 * sample reports stays null); its fault count is the sum of the known per-tick counts. The mark is "faults" when
 * any tick took one, else "unknown" when any tick's count is not known, else "none"; "untraced" when no sample has
 * hard-fault data.
 */
export function mergeSamples(samples: readonly HistorySample[], slots: number): HistoryRow {
    const first = samples[0]!;
    const last = samples[samples.length - 1]!;
    const shares: (number | null)[] = [];
    const faults: (number | null)[] = [];
    const unknownCounts: number[] = [];
    const marks: FaultMark[] = [];
    for (let slot = 0; slot < slots; slot += 1) {
        let sum = 0;
        let reported = 0;
        let count = 0;
        let known = 0;
        let some = false;
        let unknown = 0;
        let traced = false;
        for (const s of samples) {
            const share = s.shares[slot];
            if (share !== undefined && share !== null) {
                sum += share;
                reported += 1;
            }
            if (s.faults === null) {
                unknown += 1;
                continue;
            }
            traced = true;
            const delta = s.faults[slot];
            if (delta === undefined || delta === null) {
                unknown += 1;
            } else {
                count += delta;
                known += 1;
                some = some || delta > 0;
            }
        }
        shares.push(reported > 0 ? sum / reported : null);
        faults.push(known > 0 ? count : null);
        unknownCounts.push(traced ? unknown : 0);
        marks.push(!traced ? "untraced" : some ? "faults" : unknown > 0 ? "unknown" : "none");
    }
    const newest = [...samples].reverse();
    return {
        from: first.ordinal,
        to: last.ordinal,
        width: samples.length,
        newestNs: samples.reduce((m, s) => Math.max(m, s.ns), -Infinity),
        oldestNs: samples.reduce((m, s) => Math.min(m, s.ns), Infinity),
        eventIds: newest.map((s) => s.eventId),
        faultEventIds: newest.flatMap((s) => (s.faultsEventId === null ? [] : [s.faultsEventId])),
        shares,
        faults,
        unknown: unknownCounts,
        marks,
    };
}

/**
 * The column of a layer slot a layer number falls in: the slot and the first and last layer it holds. Null for a
 * layer the model does not have (negative, not an integer, at or beyond the layer count when that is known) and
 * for a layer past the last slot.
 */
export function historyColumn(h: Pick<ModelHistory, "layerBucket" | "layerCount" | "slots">, layer: number): { slot: number; from: number; to: number } | null {
    if (!Number.isInteger(layer) || layer < 0 || (h.layerCount > 0 && layer >= h.layerCount)) {
        return null;
    }
    const bucket = Math.max(1, h.layerBucket);
    const slot = Math.floor(layer / bucket);
    if (slot >= h.slots) {
        return null;
    }
    const from = slot * bucket;
    const to = Math.min(h.layerCount > 0 ? h.layerCount - 1 : from + bucket - 1, from + bucket - 1);
    return { slot, from, to: Math.max(from, to) };
}

/** The first and last layer of a slot, for the words ("L3", "L8-11"). */
export function historySlotLayers(h: Pick<ModelHistory, "layerBucket" | "layerCount">, slot: number): { from: number; to: number } {
    const bucket = Math.max(1, h.layerBucket);
    const from = slot * bucket;
    const to = Math.min(h.layerCount > 0 ? h.layerCount - 1 : from + bucket - 1, from + bucket - 1);
    return { from, to: Math.max(from, to) };
}

/** What one residency or faults event says, read once: events are not changed, so this is kept per event object. */
interface Parsed {
    key: string;
    residency: boolean;
    shares: (number | null)[];
    bucket: number;
    layerCount: number;
    totals: (number | null)[];
    tick: number | null;
}

const parsedEvents = new WeakMap<ObservatoryEvent, Parsed>();
let parseCount = 0;

/** How many events `buildHistory` has read so far (a test hook: a second build over the same events reads none). */
export function historyParseCount(): number {
    return parseCount;
}

function parse(e: ObservatoryEvent): Parsed {
    const cached = parsedEvents.get(e);
    if (cached !== undefined) {
        return cached;
    }
    parseCount += 1;
    const a = e.attributes as Record<string, unknown>;
    const residency = e.event_type === "xray.residency.sample";
    const count = num(a.layer_count);
    const parsed: Parsed = {
        key: xrayModelKey(e, a),
        residency,
        shares: residency
            ? (Array.isArray(a.layers) ? a.layers : []).map((x) => {
                  const n = num(x);
                  return n === null ? null : Math.min(1, Math.max(0, n));
              })
            : [],
        bucket: bucketOf(a.layer_bucket),
        layerCount: count !== null && count > 0 ? Math.trunc(count) : 0,
        totals: residency ? [] : (entries(a.layers_total) ?? []),
        tick: residency ? null : num(a.hard_faults),
    };
    parsedEvents.set(e, parsed);
    return parsed;
}

interface Raw {
    event: ObservatoryEvent;
    sample: HistorySample;
    bucket: number;
    layerCount: number;
    paired: boolean;
}

interface PrevFaults {
    totals: (number | null)[];
    bucket: number;
    stream: string;
    gaps: number;
}

/** True when tracing is said to be off or unavailable (`xray.fault_tracing`: "on", or "unavailable: <reason>"). */
function tracingOff(value: string | null): boolean {
    return value !== null && (value === "off" || value.startsWith("unavailable"));
}

/**
 * Stateless reference builder for one model's history over `events`. Kept uncached so tests can verify incremental
 * `buildHistory` matches a fresh build bit-for-bit.
 */
export function buildHistoryFresh(events: readonly ObservatoryEvent[], model: Pick<Xray3dModel, "key" | "hardFaultTracing" | "layerCount">): ModelHistory {
    const raws: Raw[] = [];
    const pairedEvents = new Map<string, ObservatoryEvent>();
    let pending: Raw | null = null;
    let prev: PrevFaults | null = null;
    let faultSamples = 0;
    // Missing samples per sequence stream: a step other than +1 of `sequence` between two events of one stream.
    const streams = new Map<string, { seq: number; gaps: number }>();
    let lastKey = "";
    let lastState: { seq: number; gaps: number } | undefined;
    let memo: { name: string; node: string; instance: string; stream: string; key: string } | null = null;
    const streamOf = (e: ObservatoryEvent): string => {
        const p = e.producer;
        const instance = typeof p.instance_id === "string" ? p.instance_id : "";
        const stream = typeof p.stream === "string" ? p.stream : "";
        if (memo !== null && instance !== "" && memo.instance === instance && memo.name === p.name && memo.node === p.node_id && memo.stream === stream) {
            return memo.key;
        }
        const key = sequenceStreamKey(e);
        memo = instance !== "" ? { name: p.name, node: p.node_id, instance, stream, key } : null;
        return key;
    };

    for (const e of events) {
        if (!isXrayEvent(e)) {
            continue;
        }
        const stream = streamOf(e);
        // One lookup per event, and none while a run of events comes from the same stream (as the samples do).
        let state: { seq: number; gaps: number } | undefined = lastState !== undefined && lastKey === stream ? lastState : streams.get(stream);
        if (state === undefined) {
            state = { seq: e.sequence, gaps: 0 };
            streams.set(stream, state);
        } else if (e.sequence !== state.seq + 1) {
            state.gaps += 1;
        }
        state.seq = e.sequence;
        lastKey = stream;
        lastState = state;
        if (e.event_type !== "xray.residency.sample" && e.event_type !== "xray.faults.sample") {
            continue;
        }
        const p = parse(e);
        if (p.key !== model.key) {
            continue;
        }
        if (p.residency) {
            const raw: Raw = {
                event: e,
                sample: { eventId: e.event_id, faultsEventId: null, ns: e.mono_ns, ordinal: 0, shares: p.shares, faults: null, tickFaults: null },
                bucket: p.bucket,
                layerCount: p.layerCount,
                paired: false,
            };
            raws.push(raw);
            pending = raw;
            continue;
        }
        faultSamples += 1;
        const totals = p.totals;
        const bucket = p.bucket;
        const gapsHere = state.gaps;
        const chained: PrevFaults | null = prev !== null && prev.stream === stream && prev.gaps === gapsHere && prev.bucket === bucket ? prev : null;
        const target: Raw | null = pending !== null && !pending.paired ? pending : null;
        if (target !== null) {
            const tick = p.tick;
            const slots = target.sample.shares.length;
            const deltas: (number | null)[] = [];
            for (let slot = 0; slot < slots; slot += 1) {
                if (tick === 0) {
                    deltas.push(0);
                    continue;
                }
                const now = bucket === target.bucket ? totals[slot] : null;
                const was = chained?.totals[slot];
                const delta = now !== null && now !== undefined && was !== null && was !== undefined ? now - was : null;
                deltas.push(delta !== null && delta >= 0 ? delta : null);
            }
            target.paired = true;
            target.sample.faults = deltas;
            target.sample.faultsEventId = e.event_id;
            target.sample.tickFaults = tick;
            pairedEvents.set(e.event_id, e);
        }
        prev = { totals, bucket, stream, gaps: gapsHere };
    }

    const numeric = raws.filter((r) => r.sample.shares.some((s) => s !== null));
    const newest = numeric[numeric.length - 1];
    const kept = newest === undefined ? [] : numeric.filter((r) => r.sample.shares.length === newest.sample.shares.length && r.bucket === newest.bucket);
    const slots = newest === undefined ? 0 : newest.sample.shares.length;
    const traced = faultSamples > 0 && !tracingOff(model.hardFaultTracing);
    const byId = new Map<string, ObservatoryEvent>();
    kept.forEach((r, ordinal) => {
        r.sample.ordinal = ordinal;
        if (traced) {
            // A tick whose faults sample is missing says nothing about its layers: not known, which is not 0.
            r.sample.faults ??= new Array<number | null>(slots).fill(null);
        } else {
            r.sample.faults = null;
        }
        byId.set(r.event.event_id, r.event);
        const faultsEvent = r.sample.faultsEventId === null ? undefined : pairedEvents.get(r.sample.faultsEventId);
        if (traced && faultsEvent) {
            byId.set(faultsEvent.event_id, faultsEvent);
        } else {
            r.sample.faultsEventId = null;
        }
    });
    const rows = historyBins(kept.length).map((bin) => mergeSamples(kept.slice(bin.from, bin.to + 1).map((r) => r.sample), slots));
    return {
        key: model.key,
        slots,
        layerBucket: newest?.bucket ?? 1,
        layerCount: newest !== undefined && newest.layerCount > 0 ? newest.layerCount : model.layerCount,
        traced,
        samples: kept.length,
        faultedSamples: kept.filter((r) => r.sample.faults?.some((d) => d !== null && d > 0) === true).length,
        skipped: raws.length - kept.length,
        rows,
        events: byId,
    };
}

// ------------------------------------------------------------------ incremental buildHistory cache

/** One ingested residency sample of a model, with its pairing metadata kept independent of `traced` and cursor. */
interface RawEntry {
    eventIndex: number;
    event: ObservatoryEvent;
    shares: (number | null)[];
    bucket: number;
    layerCount: number;
    paired: boolean;
    faultsEventIndex: number;
    faultsEvent: ObservatoryEvent | null;
    deltas: (number | null)[] | null;
    hasFaults: boolean;
}

interface IncrementalState {
    /** Exact event references ingested so far (indices `0 .. ingested.length - 1`). */
    ingested: ObservatoryEvent[];
    streams: Map<string, { seq: number; gaps: number }>;
    lastKey: string;
    lastState: { seq: number; gaps: number } | undefined;
    memo: { name: string; node: string; instance: string; stream: string; key: string } | null;
    raws: RawEntry[];
    numeric: RawEntry[];
    pending: RawEntry | null;
    prev: PrevFaults | null;
    /** Event index of the first `xray.faults.sample` for this model, or Infinity if none yet. */
    firstFaultEventIndex: number;

    /** Last cursor length (`events.length`) for which the view fields below were materialized. */
    viewEventCount: number;
    viewNumericCount: number;
    viewTraced: boolean;
    viewSlots: number;
    viewBucket: number;
    kept: RawEntry[];
    lastKeptPaired: boolean;
    faultedSamples: number;
    rows: HistoryRow[];
    byId: Map<string, ObservatoryEvent>;
    hasDuplicateId: boolean;
}

export interface HistoryWorkCounts {
    /** Events scanned during incremental ingestion. */
    eventsScanned: number;
    /** `HistoryRow`s computed from samples (not reused from the previous step). */
    rowsBuilt: number;
}

let workEventsScanned = 0;
let workRowsBuilt = 0;

/** Work done by incremental `buildHistory` so far (a test hook: forward steps scan only new events and rebuild only changed rows). */
export function historyWorkCounts(): HistoryWorkCounts {
    return { eventsScanned: workEventsScanned, rowsBuilt: workRowsBuilt };
}

/** Per-recording (keyed by `events[0]`) and per-model incremental history state. Automatically GC'd with the recording. */
const historyCache = new WeakMap<ObservatoryEvent, Map<string, IncrementalState>>();

function emptyState(): IncrementalState {
    return {
        ingested: [],
        streams: new Map(),
        lastKey: "",
        lastState: undefined,
        memo: null,
        raws: [],
        numeric: [],
        pending: null,
        prev: null,
        firstFaultEventIndex: Infinity,
        viewEventCount: 0,
        viewNumericCount: 0,
        viewTraced: false,
        viewSlots: 0,
        viewBucket: 1,
        kept: [],
        lastKeptPaired: false,
        faultedSamples: 0,
        rows: [],
        byId: new Map(),
        hasDuplicateId: false,
    };
}

function streamOfState(state: IncrementalState, e: ObservatoryEvent): string {
    const p = e.producer;
    const instance = typeof p.instance_id === "string" ? p.instance_id : "";
    const stream = typeof p.stream === "string" ? p.stream : "";
    const memo = state.memo;
    if (memo !== null && instance !== "" && memo.instance === instance && memo.name === p.name && memo.node === p.node_id && memo.stream === stream) {
        return memo.key;
    }
    const key = sequenceStreamKey(e);
    state.memo = instance !== "" ? { name: p.name, node: p.node_id, instance, stream, key } : null;
    return key;
}

/** Ingests `events[start .. end - 1]` into `state` for `modelKey`. */
function ingestRange(state: IncrementalState, events: readonly ObservatoryEvent[], modelKey: string, start: number, end: number): void {
    for (let i = start; i < end; i += 1) {
        const e = events[i]!;
        state.ingested.push(e);
        workEventsScanned += 1;
        if (!isXrayEvent(e)) {
            continue;
        }
        const stream = streamOfState(state, e);
        let streamState = state.lastState !== undefined && state.lastKey === stream ? state.lastState : state.streams.get(stream);
        if (streamState === undefined) {
            streamState = { seq: e.sequence, gaps: 0 };
            state.streams.set(stream, streamState);
        } else if (e.sequence !== streamState.seq + 1) {
            streamState.gaps += 1;
        }
        streamState.seq = e.sequence;
        state.lastKey = stream;
        state.lastState = streamState;
        if (e.event_type !== "xray.residency.sample" && e.event_type !== "xray.faults.sample") {
            continue;
        }
        const p = parse(e);
        if (p.key !== modelKey) {
            continue;
        }
        if (p.residency) {
            const raw: RawEntry = {
                eventIndex: i,
                event: e,
                shares: p.shares,
                bucket: p.bucket,
                layerCount: p.layerCount,
                paired: false,
                faultsEventIndex: -1,
                faultsEvent: null,
                deltas: null,
                hasFaults: false,
            };
            state.raws.push(raw);
            if (p.shares.some((s) => s !== null)) {
                state.numeric.push(raw);
            }
            state.pending = raw;
            continue;
        }
        if (state.firstFaultEventIndex === Infinity) {
            state.firstFaultEventIndex = i;
        }
        const totals = p.totals;
        const bucket = p.bucket;
        const gapsHere = streamState.gaps;
        const prev = state.prev;
        const chained: PrevFaults | null = prev !== null && prev.stream === stream && prev.gaps === gapsHere && prev.bucket === bucket ? prev : null;
        const target = state.pending !== null && !state.pending.paired ? state.pending : null;
        if (target !== null) {
            const tick = p.tick;
            const slots = target.shares.length;
            const deltas: (number | null)[] = new Array(slots);
            let hasFaults = false;
            for (let slot = 0; slot < slots; slot += 1) {
                if (tick === 0) {
                    deltas[slot] = 0;
                    continue;
                }
                const now = bucket === target.bucket ? totals[slot] : null;
                const was = chained?.totals[slot];
                const delta = now !== null && now !== undefined && was !== null && was !== undefined ? now - was : null;
                if (delta !== null && delta >= 0) {
                    deltas[slot] = delta;
                    if (delta > 0) {
                        hasFaults = true;
                    }
                } else {
                    deltas[slot] = null;
                }
            }
            target.paired = true;
            target.faultsEventIndex = i;
            target.faultsEvent = e;
            target.deltas = deltas;
            target.hasFaults = hasFaults;
        }
        state.prev = { totals, bucket, stream, gaps: gapsHere };
    }
}

/** Count of entries sorted ascending by `eventIndex` whose `eventIndex < limit`. */
function countBefore(list: readonly RawEntry[], limit: number): number {
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (list[mid]!.eventIndex < limit) {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    return lo;
}

/** Builds one `HistoryRow` directly from `kept[start .. end - 1]` using the exact same left-to-right math as `mergeSamples`. */
function mergeRawRange(kept: readonly RawEntry[], start: number, end: number, slots: number, traced: boolean, eventCount: number): HistoryRow {
    workRowsBuilt += 1;
    const shares: (number | null)[] = new Array(slots);
    const faults: (number | null)[] = new Array(slots);
    const unknownCounts: number[] = new Array(slots);
    const marks: FaultMark[] = new Array(slots);
    for (let slot = 0; slot < slots; slot += 1) {
        let sum = 0;
        let reported = 0;
        let count = 0;
        let known = 0;
        let some = false;
        let unknown = 0;
        let rowTraced = false;
        for (let i = start; i < end; i += 1) {
            const r = kept[i]!;
            const share = r.shares[slot];
            if (share !== undefined && share !== null) {
                sum += share;
                reported += 1;
            }
            if (!traced) {
                unknown += 1;
                continue;
            }
            rowTraced = true;
            const isPaired = r.paired && r.faultsEventIndex < eventCount;
            const delta = isPaired && r.deltas !== null ? r.deltas[slot] : null;
            if (delta === undefined || delta === null) {
                unknown += 1;
            } else {
                count += delta;
                known += 1;
                some = some || delta > 0;
            }
        }
        shares[slot] = reported > 0 ? sum / reported : null;
        faults[slot] = known > 0 ? count : null;
        unknownCounts[slot] = rowTraced ? unknown : 0;
        marks[slot] = !rowTraced ? "untraced" : some ? "faults" : unknown > 0 ? "unknown" : "none";
    }
    let newestNs = -Infinity;
    let oldestNs = Infinity;
    const eventIds: string[] = [];
    const faultEventIds: string[] = [];
    for (let i = end - 1; i >= start; i -= 1) {
        const r = kept[i]!;
        const ns = r.event.mono_ns;
        newestNs = Math.max(newestNs, ns);
        oldestNs = Math.min(oldestNs, ns);
        eventIds.push(r.event.event_id);
        if (traced && r.paired && r.faultsEventIndex < eventCount && r.faultsEvent !== null) {
            faultEventIds.push(r.faultsEvent.event_id);
        }
    }
    return {
        from: start,
        to: end - 1,
        width: end - start,
        newestNs,
        oldestNs,
        eventIds,
        faultEventIds,
        shares,
        faults,
        unknown: unknownCounts,
        marks,
    };
}

function addId(state: IncrementalState, e: ObservatoryEvent): void {
    if (state.byId.has(e.event_id)) {
        state.hasDuplicateId = true;
    }
    state.byId.set(e.event_id, e);
}

/** Rebuilds `rows` for `state.kept`, reusing unchanged `HistoryRow`s from `prevRows` whose ordinals are strictly below `dirtyFrom`. */
function updateRows(state: IncrementalState, prevRows: readonly HistoryRow[], dirtyFrom: number, slots: number, traced: boolean, eventCount: number): void {
    const bins = historyBins(state.kept.length);
    const nextRows: HistoryRow[] = new Array(bins.length);
    let pi = 0;
    for (let bi = 0; bi < bins.length; bi += 1) {
        const bin = bins[bi]!;
        while (pi < prevRows.length && prevRows[pi]!.from < bin.from) {
            pi += 1;
        }
        const prevRow = prevRows[pi];
        if (prevRow !== undefined && prevRow.from === bin.from && prevRow.to === bin.to && bin.to < dirtyFrom) {
            nextRows[bi] = prevRow;
            pi += 1;
        } else {
            nextRows[bi] = mergeRawRange(state.kept, bin.from, bin.to + 1, slots, traced, eventCount);
        }
    }
    state.rows = nextRows;
}

function rebuildByIdAndFaulted(state: IncrementalState, traced: boolean, eventCount: number): void {
    state.byId = new Map();
    state.hasDuplicateId = false;
    state.faultedSamples = 0;
    for (let i = 0; i < state.kept.length; i += 1) {
        const r = state.kept[i]!;
        const isPaired = r.paired && r.faultsEventIndex < eventCount;
        addId(state, r.event);
        if (traced && isPaired) {
            if (r.hasFaults) {
                state.faultedSamples += 1;
            }
            if (r.faultsEvent !== null) {
                addId(state, r.faultsEvent);
            }
        }
    }
}

/** Materializes the full view (`kept`, `byId`, `faultedSamples`, `rows`) for `eventCount` when schema or `traced` changed. */
function rebuildView(state: IncrementalState, numericCount: number, slots: number, bucket: number, traced: boolean, eventCount: number): void {
    const kept: RawEntry[] = [];
    if (numericCount > 0) {
        for (let i = 0; i < numericCount; i += 1) {
            const r = state.numeric[i]!;
            if (r.shares.length === slots && r.bucket === bucket) {
                kept.push(r);
            }
        }
    }
    state.kept = kept;
    state.viewEventCount = eventCount;
    state.viewNumericCount = numericCount;
    state.viewTraced = traced;
    state.viewSlots = slots;
    state.viewBucket = bucket;
    const last = kept[kept.length - 1];
    state.lastKeptPaired = last !== undefined && last.paired && last.faultsEventIndex < eventCount;
    rebuildByIdAndFaulted(state, traced, eventCount);
    updateRows(state, [], 0, slots, traced, eventCount);
}

/**
 * The history of one model from the events at the replay cursor (`events` in replay order, a prefix of the session).
 * A sample belongs to the model when `xrayModelKey` of the event is the model's key, so an X-ray without `mapping`
 * (0.1.0) is told by file. A sample with no per-layer value, or with another slot count or layer bucket than the
 * newest sample's, is not a row (`skipped`).
 *
 * Hard faults: each faults sample pairs with the latest residency sample of its model that has no faults sample yet.
 * A slot's tick count is its total minus the same slot of the model's previous faults sample, and null (not known)
 * when there is no previous one (the oldest in view, or the ring rotated), when samples of its stream are missing
 * between the two (a step other than +1 in `sequence`), when it is negative (a re-map restarts the totals), when
 * either total is missing, or when the two samples have another layer bucket. A faults sample whose `hard_faults` is
 * 0 knows every slot's count: 0.
 *
 * Incremental per (recording, model): extending the same prefix ingests only the new events and recomputes only the
 * rows that changed, while remaining deep-equal to `buildHistoryFresh`.
 */
export function buildHistory(events: readonly ObservatoryEvent[], model: Pick<Xray3dModel, "key" | "hardFaultTracing" | "layerCount">): ModelHistory {
    const eventCount = events.length;
    if (eventCount === 0) {
        return {
            key: model.key,
            slots: 0,
            layerBucket: 1,
            layerCount: model.layerCount,
            traced: false,
            samples: 0,
            faultedSamples: 0,
            skipped: 0,
            rows: [],
            events: new Map(),
        };
    }

    const first = events[0]!;
    let perRecording = historyCache.get(first);
    if (perRecording === undefined) {
        perRecording = new Map();
        historyCache.set(first, perRecording);
    }
    let state = perRecording.get(model.key);
    if (state !== undefined) {
        const checkLen = Math.min(eventCount, state.ingested.length);
        let matches = true;
        for (let i = 0; i < checkLen; i += 1) {
            if (events[i] !== state.ingested[i]) {
                matches = false;
                break;
            }
        }
        if (!matches) {
            state = undefined;
        }
    }
    if (state === undefined) {
        state = emptyState();
        perRecording.set(model.key, state);
    }

    if (eventCount > state.ingested.length) {
        ingestRange(state, events, model.key, state.ingested.length, eventCount);
    }

    const rawsCount = eventCount === state.ingested.length ? state.raws.length : countBefore(state.raws, eventCount);
    const numericCount = eventCount === state.ingested.length ? state.numeric.length : countBefore(state.numeric, eventCount);
    const newest = numericCount > 0 ? state.numeric[numericCount - 1] : undefined;
    const slots = newest === undefined ? 0 : newest.shares.length;
    const bucket = newest === undefined ? 1 : newest.bucket;
    const traced = state.firstFaultEventIndex < eventCount && !tracingOff(model.hardFaultTracing);

    if (state.viewEventCount === 0 || traced !== state.viewTraced || slots !== state.viewSlots || bucket !== state.viewBucket) {
        rebuildView(state, numericCount, slots, bucket, traced, eventCount);
    } else if (eventCount >= state.viewEventCount) {
        const prevKeptLen = state.kept.length;
        let dirtyFrom = prevKeptLen;
        if (prevKeptLen > 0) {
            const lastOld = state.kept[prevKeptLen - 1]!;
            const nowPaired = lastOld.paired && lastOld.faultsEventIndex < eventCount;
            if (!state.lastKeptPaired && nowPaired) {
                dirtyFrom = prevKeptLen - 1;
                if (traced) {
                    if (lastOld.hasFaults) {
                        state.faultedSamples += 1;
                    }
                    if (lastOld.faultsEvent !== null) {
                        addId(state, lastOld.faultsEvent);
                    }
                }
                state.lastKeptPaired = true;
            }
        }
        for (let i = state.viewNumericCount; i < numericCount; i += 1) {
            const r = state.numeric[i]!;
            if (r.shares.length === slots && r.bucket === bucket) {
                state.kept.push(r);
                const isPaired = r.paired && r.faultsEventIndex < eventCount;
                addId(state, r.event);
                if (traced && isPaired) {
                    if (r.hasFaults) {
                        state.faultedSamples += 1;
                    }
                    if (r.faultsEvent !== null) {
                        addId(state, r.faultsEvent);
                    }
                }
                state.lastKeptPaired = isPaired;
            }
        }
        state.viewEventCount = eventCount;
        state.viewNumericCount = numericCount;
        if (state.kept.length !== prevKeptLen || dirtyFrom < prevKeptLen) {
            updateRows(state, state.rows, dirtyFrom, slots, traced, eventCount);
        }
    } else {
        // Scrubbing backward within the same recording: truncate `kept` and reuse unchanged rows.
        const prevViewEventCount = state.viewEventCount;
        const oldKeptLen = state.kept.length;
        const newKeptLen = countBefore(state.kept, eventCount);
        let dirtyFrom = newKeptLen;
        if (state.hasDuplicateId || oldKeptLen - newKeptLen > newKeptLen) {
            state.kept.length = newKeptLen;
            rebuildByIdAndFaulted(state, traced, eventCount);
            if (newKeptLen > 0) {
                const last = state.kept[newKeptLen - 1]!;
                const wasPaired = last.paired && last.faultsEventIndex < prevViewEventCount;
                const nowPaired = last.paired && last.faultsEventIndex < eventCount;
                if (wasPaired && !nowPaired) {
                    dirtyFrom = newKeptLen - 1;
                }
                state.lastKeptPaired = nowPaired;
            } else {
                state.lastKeptPaired = false;
            }
        } else {
            for (let i = newKeptLen; i < oldKeptLen; i += 1) {
                const r = state.kept[i]!;
                state.byId.delete(r.event.event_id);
                const wasPaired = r.paired && r.faultsEventIndex < prevViewEventCount;
                if (traced && wasPaired) {
                    if (r.hasFaults) {
                        state.faultedSamples -= 1;
                    }
                    if (r.faultsEvent !== null) {
                        state.byId.delete(r.faultsEvent.event_id);
                    }
                }
            }
            state.kept.length = newKeptLen;
            if (newKeptLen > 0) {
                const last = state.kept[newKeptLen - 1]!;
                const wasPaired = last.paired && last.faultsEventIndex < prevViewEventCount;
                const nowPaired = last.paired && last.faultsEventIndex < eventCount;
                if (wasPaired && !nowPaired) {
                    dirtyFrom = newKeptLen - 1;
                    if (traced) {
                        if (last.hasFaults) {
                            state.faultedSamples -= 1;
                        }
                        if (last.faultsEvent !== null) {
                            state.byId.delete(last.faultsEvent.event_id);
                        }
                    }
                }
                state.lastKeptPaired = nowPaired;
            } else {
                state.lastKeptPaired = false;
            }
        }
        state.viewEventCount = eventCount;
        state.viewNumericCount = numericCount;
        if (newKeptLen !== oldKeptLen || dirtyFrom < newKeptLen) {
            updateRows(state, state.rows, dirtyFrom, slots, traced, eventCount);
        }
    }

    return {
        key: model.key,
        slots,
        layerBucket: bucket,
        layerCount: newest !== undefined && newest.layerCount > 0 ? newest.layerCount : model.layerCount,
        traced,
        samples: state.kept.length,
        faultedSamples: state.faultedSamples,
        skipped: rawsCount - state.kept.length,
        rows: state.rows.slice(),
        events: new Map(state.byId),
    };
}
