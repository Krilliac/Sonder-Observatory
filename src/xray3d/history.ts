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

/** `count` samples merged oldest-first into at most `limit` aligned rows of power-of-two widths. */
function mergedBins(count: number, limit: number): { from: number; to: number }[] {
    let bins = Array.from({ length: count }, (_, i) => ({ from: i, to: i }));
    let width = 1;
    while (bins.length > limit && width < count) {
        const merged: { from: number; to: number }[] = [];
        let left = bins.length;
        for (let i = 0; i < bins.length; i += 1) {
            const a = bins[i]!;
            const b = bins[i + 1];
            if (left > limit && b !== undefined && a.to - a.from + 1 === width && b.to - b.from + 1 === width && a.from % (2 * width) === 0) {
                merged.push({ from: a.from, to: b.to });
                left -= 1;
                i += 1;
            } else {
                merged.push(a);
            }
        }
        bins = merged;
        width *= 2;
    }
    return bins;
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
 */
export function buildHistory(events: readonly ObservatoryEvent[], model: Pick<Xray3dModel, "key" | "hardFaultTracing" | "layerCount">): ModelHistory {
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
