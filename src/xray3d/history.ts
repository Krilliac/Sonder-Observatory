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
import { isOrdered, isPureExtension, onPrefixExtended } from "../replay/lookup";
import { compareEvents } from "../replay/order";
import { snapshotBacking } from "../replay/session";
import { isXrayEvent, xrayMapping, xrayModelKey } from "../xray/model";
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
    if (!Array.isArray(v)) {
        return null;
    }
    const len = v.length;
    const out = new Array<number | null>(len);
    for (let i = 0; i < len; i += 1) {
        out[i] = num(v[i]);
    }
    return out;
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

function popCount32(x: number): number {
    let v = x | 0;
    v = v - ((v >>> 1) & 0x55555555);
    v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
    return Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}

const scratchBinFrom = new Int32Array(HISTORY_ROWS);
const scratchBinTo = new Int32Array(HISTORY_ROWS);
const scratchBinLevel = new Int32Array(HISTORY_ROWS);

/** Appends dyadic binary-decomposition bins covering `[start, start + rem - 1]`, widest first, into the scratch buffers. */
function pushBinaryTailFlat(writeIdx: number, start: number, rem: number): number {
    if (rem <= 0) {
        return writeIdx;
    }
    let idx = writeIdx;
    let level = 31 - Math.clz32(rem);
    let bit = 1 << level;
    let pos = start;
    let left = rem;
    while (left > 0) {
        if (left >= bit) {
            scratchBinFrom[idx] = pos;
            scratchBinTo[idx] = pos + bit - 1;
            scratchBinLevel[idx] = level;
            idx += 1;
            pos += bit;
            left -= bit;
        }
        bit >>>= 1;
        level -= 1;
    }
    return idx;
}

/**
 * Populates `scratchBinFrom`/`scratchBinTo`/`scratchBinLevel` with the exact same canonical dyadic
 * intervals as `historyBins(count, HISTORY_ROWS)` without allocating per-bin objects.
 * Returns the bin count, or -1 if `count` exceeds signed 32-bit range.
 */
function fillHistoryBins(count: number): number {
    if (count <= 0) {
        return 0;
    }
    if (count > 0x7fffffff) {
        return -1;
    }
    const limit = HISTORY_ROWS;
    if (count <= limit) {
        for (let i = 0; i < count; i += 1) {
            scratchBinFrom[i] = i;
            scratchBinTo[i] = i;
            scratchBinLevel[i] = 0;
        }
        return count;
    }
    const mergeCount = count - 1;
    const mergeLimit = limit - 1;
    let width = 1;
    let level = 0;
    while (width < mergeCount) {
        const q = Math.floor(mergeCount / width);
        const rem = mergeCount - q * width;
        const total = q + popCount32(rem);
        if (total <= mergeLimit) {
            let idx = 0;
            for (let i = 0; i < q; i += 1) {
                const from = i * width;
                scratchBinFrom[idx] = from;
                scratchBinTo[idx] = from + width - 1;
                scratchBinLevel[idx] = level;
                idx += 1;
            }
            idx = pushBinaryTailFlat(idx, q * width, rem);
            scratchBinFrom[idx] = mergeCount;
            scratchBinTo[idx] = mergeCount;
            scratchBinLevel[idx] = 0;
            return idx + 1;
        }
        const avail = Math.floor(q / 2);
        const need = total - mergeLimit;
        if (need <= avail) {
            let idx = 0;
            const wide = width * 2;
            const wideLevel = level + 1;
            for (let i = 0; i < need; i += 1) {
                const from = i * wide;
                scratchBinFrom[idx] = from;
                scratchBinTo[idx] = from + wide - 1;
                scratchBinLevel[idx] = wideLevel;
                idx += 1;
            }
            for (let i = need * 2; i < q; i += 1) {
                const from = i * width;
                scratchBinFrom[idx] = from;
                scratchBinTo[idx] = from + width - 1;
                scratchBinLevel[idx] = level;
                idx += 1;
            }
            idx = pushBinaryTailFlat(idx, q * width, rem);
            scratchBinFrom[idx] = mergeCount;
            scratchBinTo[idx] = mergeCount;
            scratchBinLevel[idx] = 0;
            return idx + 1;
        }
        width *= 2;
        level += 1;
    }
    const idx = pushBinaryTailFlat(0, 0, mergeCount);
    scratchBinFrom[idx] = mergeCount;
    scratchBinTo[idx] = mergeCount;
    scratchBinLevel[idx] = 0;
    return idx + 1;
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
    let newestNs = -Infinity;
    let oldestNs = Infinity;
    const len = samples.length;
    const eventIds = new Array<string>(len);
    const faultEventIds: string[] = [];
    for (let i = len - 1, outIdx = 0; i >= 0; i -= 1, outIdx += 1) {
        const s = samples[i]!;
        if (s.ns > newestNs) {
            newestNs = s.ns;
        }
        if (s.ns < oldestNs) {
            oldestNs = s.ns;
        }
        eventIds[outIdx] = s.eventId;
        if (s.faultsEventId !== null) {
            faultEventIds.push(s.faultsEventId);
        }
    }
    return {
        from: first.ordinal,
        to: last.ordinal,
        width: len,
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
    stream: string;
    key: string;
    residency: boolean;
    shares: (number | null)[];
    hasNumeric: boolean;
    bucket: number;
    layerCount: number;
    totals: (number | null)[];
    tick: number | null;
}

const parsedEvents = new WeakMap<ObservatoryEvent, Parsed>();
const nonSampleStreams = new WeakMap<ObservatoryEvent, string>();
let parseCount = 0;

/** How many events `buildHistory` has read so far (a test hook: a second build over the same events reads none). */
export function historyParseCount(): number {
    return parseCount;
}

const MAX_MEMO_KEY_UNITS = 16_384;
let lastStreamName = "";
let lastStreamNode = "";
let lastStreamInst = "";
let lastStreamNamed: string | null | undefined;
let lastStreamKey = "";

function clearStreamKeyMemo(): void {
    lastStreamName = "";
    lastStreamNode = "";
    lastStreamInst = "";
    lastStreamNamed = undefined;
    lastStreamKey = "";
}

function sequenceStreamKeyFast(e: ObservatoryEvent): string {
    const prod = e.producer;
    const inst = prod.instance_id;
    if (typeof inst === "string" && inst !== "") {
        const named = prod.stream;
        if (
            lastStreamKey !== "" &&
            prod.name === lastStreamName &&
            prod.node_id === lastStreamNode &&
            inst === lastStreamInst &&
            named === lastStreamNamed
        ) {
            return lastStreamKey;
        }
        const key = sequenceStreamKey(e);
        const totalUnits = prod.name.length + prod.node_id.length + inst.length + (typeof named === "string" ? named.length : 0) + key.length;
        if (totalUnits <= MAX_MEMO_KEY_UNITS) {
            lastStreamName = prod.name;
            lastStreamNode = prod.node_id;
            lastStreamInst = inst;
            lastStreamNamed = named;
            lastStreamKey = key;
        } else {
            clearStreamKeyMemo();
        }
        return key;
    }
    return sequenceStreamKey(e);
}

function nonSampleStreamOf(e: ObservatoryEvent): string {
    let s = nonSampleStreams.get(e);
    if (s === undefined) {
        s = sequenceStreamKeyFast(e);
        nonSampleStreams.set(e, s);
    }
    return s;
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
    let shares: (number | null)[] = [];
    let hasNumeric = false;
    if (residency && Array.isArray(a.layers)) {
        const rawLayers = a.layers;
        const len = rawLayers.length;
        shares = new Array<number | null>(len);
        for (let i = 0; i < len; i += 1) {
            const n = num(rawLayers[i]);
            if (n === null) {
                shares[i] = null;
            } else {
                hasNumeric = true;
                shares[i] = Math.min(1, Math.max(0, n));
            }
        }
    }
    const parsed: Parsed = {
        stream: sequenceStreamKeyFast(e),
        key: xrayModelKey(e, a),
        residency,
        shares,
        hasNumeric,
        bucket: bucketOf(a.layer_bucket),
        layerCount: count !== null && count > 0 ? Math.trunc(count) : 0,
        totals: residency ? [] : (entries(a.layers_total) ?? []),
        tick: residency ? null : num(a.hard_faults),
    };
    parsedEvents.set(e, parsed);
    return parsed;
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

/** Minimal structural view of a residency sample shared by `buildHistory` and `updateHistory`. */
interface RowEntry {
    event: ObservatoryEvent;
    shares: readonly unknown[];
    paired: boolean;
    faultsEventIndex: number;
    faultsEvent: ObservatoryEvent | null;
    deltas: (number | null)[] | null;
}

/** One ingested residency sample of a model, with its pairing metadata kept independent of `traced` and cursor. */
interface RawEntry extends RowEntry {
    eventIndex: number;
    shares: (number | null)[];
    bucket: number;
    layerCount: number;
    hasFaults: boolean;
}

let scratchSum = new Float64Array(64);
let scratchReported = new Int32Array(64);
let scratchCount = new Float64Array(64);
let scratchKnown = new Int32Array(64);
let scratchUnknown = new Int32Array(64);
let scratchSome = new Uint8Array(64);

function ensureRowScratch(slots: number): void {
    if (slots <= scratchSum.length) {
        return;
    }
    let cap = scratchSum.length * 2;
    while (cap < slots) {
        cap *= 2;
    }
    scratchSum = new Float64Array(cap);
    scratchReported = new Int32Array(cap);
    scratchCount = new Float64Array(cap);
    scratchKnown = new Int32Array(cap);
    scratchUnknown = new Int32Array(cap);
    scratchSome = new Uint8Array(cap);
}

/** Builds one `HistoryRow` directly from `kept[start .. end - 1]` using the exact same left-to-right math as `mergeSamples`. */
function computeRowFromRange(kept: readonly RowEntry[], start: number, end: number, slots: number, traced: boolean, eventCount: number): HistoryRow {
    const width = end - start;
    if (width === 1) {
        const r = kept[start]!;
        const shares = new Array<number | null>(slots);
        const faults = new Array<number | null>(slots);
        const unknownCounts = new Array<number>(slots);
        const marks = new Array<FaultMark>(slots);
        const isPaired = traced && r.paired && r.faultsEventIndex < eventCount;
        const rShares = r.shares;
        const rDeltas = isPaired ? r.deltas : null;
        for (let slot = 0; slot < slots; slot += 1) {
            const share = rShares[slot];
            shares[slot] = typeof share === "number" ? share + 0 : null;
            if (!traced) {
                faults[slot] = null;
                unknownCounts[slot] = 0;
                marks[slot] = "untraced";
            } else {
                const delta = rDeltas !== null ? rDeltas[slot] : null;
                if (delta === undefined || delta === null) {
                    faults[slot] = null;
                    unknownCounts[slot] = 1;
                    marks[slot] = "unknown";
                } else {
                    faults[slot] = delta;
                    unknownCounts[slot] = 0;
                    marks[slot] = delta > 0 ? "faults" : "none";
                }
            }
        }
        const ns = r.event.mono_ns;
        return {
            from: start,
            to: start,
            width: 1,
            newestNs: ns,
            oldestNs: ns,
            eventIds: [r.event.event_id],
            faultEventIds: isPaired && r.faultsEvent !== null ? [r.faultsEvent.event_id] : [],
            shares,
            faults,
            unknown: unknownCounts,
            marks,
        };
    }
    ensureRowScratch(slots);
    const sum = scratchSum;
    const reported = scratchReported;
    const count = scratchCount;
    const known = scratchKnown;
    const unknown = scratchUnknown;
    const some = scratchSome;
    sum.fill(0, 0, slots);
    reported.fill(0, 0, slots);
    count.fill(0, 0, slots);
    known.fill(0, 0, slots);
    unknown.fill(0, 0, slots);
    some.fill(0, 0, slots);
    let newestNs = -Infinity;
    let oldestNs = Infinity;
    const eventIds = new Array<string>(width);
    const faultEventIds: string[] = [];
    // Single left-to-right pass over `kept[start .. end - 1]`: preserves exact IEEE-754
    // addition order per slot while reading each `RawEntry` and pairing check only once.
    // Non-strict forward comparisons match `mergeSamples`'s strict reverse scan (including ±0 and NaN ties).
    for (let i = start; i < end; i += 1) {
        const r = kept[i]!;
        const ns = r.event.mono_ns;
        if (ns >= newestNs) {
            newestNs = ns;
        }
        if (ns <= oldestNs) {
            oldestNs = ns;
        }
        eventIds[end - 1 - i] = r.event.event_id;
        const rShares = r.shares;
        const isPaired = traced && r.paired && r.faultsEventIndex < eventCount;
        if (isPaired && r.faultsEvent !== null) {
            faultEventIds.push(r.faultsEvent.event_id);
        }
        const rDeltas = isPaired ? r.deltas : null;
        if (!traced) {
            for (let slot = 0; slot < slots; slot += 1) {
                const share = rShares[slot];
                if (typeof share === "number") {
                    sum[slot] = sum[slot]! + share;
                    reported[slot] = reported[slot]! + 1;
                }
            }
        } else {
            for (let slot = 0; slot < slots; slot += 1) {
                const share = rShares[slot];
                if (typeof share === "number") {
                    sum[slot] = sum[slot]! + share;
                    reported[slot] = reported[slot]! + 1;
                }
                const delta = rDeltas !== null ? rDeltas[slot] : null;
                if (delta === undefined || delta === null) {
                    unknown[slot] = unknown[slot]! + 1;
                } else {
                    count[slot] = count[slot]! + delta;
                    known[slot] = known[slot]! + 1;
                    if (delta > 0) {
                        some[slot] = 1;
                    }
                }
            }
        }
    }
    if (faultEventIds.length > 1) {
        faultEventIds.reverse();
    }
    const shares = new Array<number | null>(slots);
    const faults = new Array<number | null>(slots);
    const unknownCounts = new Array<number>(slots);
    const marks = new Array<FaultMark>(slots);
    for (let slot = 0; slot < slots; slot += 1) {
        const rep = reported[slot]!;
        shares[slot] = rep > 0 ? sum[slot]! / rep : null;
        const kn = known[slot]!;
        faults[slot] = kn > 0 ? count[slot]! : null;
        const unk = unknown[slot]!;
        unknownCounts[slot] = traced ? unk : 0;
        marks[slot] = !traced ? "untraced" : some[slot] === 1 ? "faults" : unk > 0 ? "unknown" : "none";
    }
    return {
        from: start,
        to: end - 1,
        width,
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

function buildEventsFromKept(kept: readonly RowEntry[], keptLen: number, traced: boolean, eventCount: number): Map<string, ObservatoryEvent> {
    const byId = new Map<string, ObservatoryEvent>();
    for (let i = 0; i < keptLen; i += 1) {
        const r = kept[i]!;
        byId.set(r.event.event_id, r.event);
        if (traced && r.paired && r.faultsEventIndex < eventCount && r.faultsEvent !== null) {
            byId.set(r.faultsEvent.event_id, r.faultsEvent);
        }
    }
    return byId;
}

function makeLazyModelHistory(
    key: string,
    slots: number,
    layerBucket: number,
    layerCount: number,
    traced: boolean,
    samples: number,
    faultedSamples: number,
    skipped: number,
    rows: HistoryRow[],
    computeEvents: () => Map<string, ObservatoryEvent>,
): ModelHistory {
    let cachedEvents: Map<string, ObservatoryEvent> | undefined;
    return {
        key,
        slots,
        layerBucket,
        layerCount,
        traced,
        samples,
        faultedSamples,
        skipped,
        rows,
        get events(): Map<string, ObservatoryEvent> {
            if (cachedEvents === undefined) {
                cachedEvents = computeEvents();
            }
            return cachedEvents;
        },
    };
}

/**
 * Stateless reference builder for one model's history over `events`. Kept uncached so tests can verify incremental
 * `buildHistory` matches a fresh build bit-for-bit.
 */
export function buildHistoryFresh(events: readonly ObservatoryEvent[], model: Pick<Xray3dModel, "key" | "hardFaultTracing" | "layerCount">): ModelHistory {
    const eventCount = events.length;
    const numeric: RawEntry[] = [];
    let totalRaws = 0;
    let pending: RawEntry | null = null;
    let prevTotals: (number | null)[] | null = null;
    let prevBucket = 0;
    let prevStream = "";
    let prevGaps = -1;
    let faultSamples = 0;
    // Missing samples per sequence stream: a step other than +1 of `sequence` between two events of one stream.
    const streams = new Map<string, { seq: number; gaps: number }>();
    let lastKey = "";
    let lastState: { seq: number; gaps: number } | undefined;

    for (let i = 0; i < eventCount; i += 1) {
        const e = events[i]!;
        const t = e.event_type;
        const isSample = t === "xray.residency.sample" || t === "xray.faults.sample";
        if (!isSample) {
            if (!isXrayEvent(e)) {
                continue;
            }
            const stream = nonSampleStreamOf(e);
            let state = lastState !== undefined && lastKey === stream ? lastState : streams.get(stream);
            if (state === undefined) {
                state = { seq: e.sequence, gaps: 0 };
                streams.set(stream, state);
            } else if (e.sequence !== state.seq + 1) {
                state.gaps += 1;
            }
            state.seq = e.sequence;
            lastKey = stream;
            lastState = state;
            continue;
        }
        const p = parse(e);
        const stream = p.stream;
        let state = lastState !== undefined && lastKey === stream ? lastState : streams.get(stream);
        if (state === undefined) {
            state = { seq: e.sequence, gaps: 0 };
            streams.set(stream, state);
        } else if (e.sequence !== state.seq + 1) {
            state.gaps += 1;
        }
        state.seq = e.sequence;
        lastKey = stream;
        lastState = state;
        if (p.key !== model.key) {
            continue;
        }
        if (p.residency) {
            totalRaws += 1;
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
            if (p.hasNumeric) {
                numeric.push(raw);
            }
            pending = raw;
            continue;
        }
        faultSamples += 1;
        const totals = p.totals;
        const bucket = p.bucket;
        const gapsHere = state.gaps;
        const chainedTotals = prevTotals !== null && prevStream === stream && prevGaps === gapsHere && prevBucket === bucket ? prevTotals : null;
        const target = pending !== null && !pending.paired ? pending : null;
        if (target !== null) {
            const tick = p.tick;
            const slots = target.shares.length;
            const deltas = new Array<number | null>(slots);
            let hasFaults = false;
            for (let slot = 0; slot < slots; slot += 1) {
                if (tick === 0) {
                    deltas[slot] = 0;
                    continue;
                }
                const now = bucket === target.bucket ? totals[slot] : null;
                const was = chainedTotals !== null ? chainedTotals[slot] : undefined;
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
        prevTotals = totals;
        prevBucket = bucket;
        prevStream = stream;
        prevGaps = gapsHere;
    }

    const newest = numeric[numeric.length - 1];
    const slots = newest === undefined ? 0 : newest.shares.length;
    const bucket = newest?.bucket ?? 1;
    const traced = faultSamples > 0 && !tracingOff(model.hardFaultTracing);
    const kept: RawEntry[] = [];
    let faultedSamples = 0;
    if (newest !== undefined) {
        for (let i = 0; i < numeric.length; i += 1) {
            const r = numeric[i]!;
            if (r.shares.length === slots && r.bucket === bucket) {
                kept.push(r);
                if (traced && r.paired && r.hasFaults) {
                    faultedSamples += 1;
                }
            }
        }
    }
    const keptLen = kept.length;
    const bins = historyBins(keptLen);
    const rows = new Array<HistoryRow>(bins.length);
    for (let bi = 0; bi < bins.length; bi += 1) {
        const bin = bins[bi]!;
        rows[bi] = computeRowFromRange(kept, bin.from, bin.to + 1, slots, traced, eventCount);
    }
    return {
        key: model.key,
        slots,
        layerBucket: bucket,
        layerCount: newest !== undefined && newest.layerCount > 0 ? newest.layerCount : model.layerCount,
        traced,
        samples: keptLen,
        faultedSamples,
        skipped: totalRaws - keptLen,
        rows,
        events: keptLen === 0 ? new Map<string, ObservatoryEvent>() : buildEventsFromKept(kept, keptLen, traced, eventCount),
    };
}

// ------------------------------------------------------------------ incremental buildHistory cache

interface MaterializedEventsCache {
    map: Map<string, ObservatoryEvent>;
    keptRef: readonly RawEntry[];
    keptLen: number;
    eventCount: number;
    traced: boolean;
    lastPaired: boolean;
}

interface IncrementalState {
    /**
     * Exact event references ingested so far (indices `0 .. watermark - 1`).
     * `null` on trusted `SessionStore`-lineage or caller-asserted `pureAppend` streams
     * to avoid cloning the entire event array into a duplicate buffer.
     */
    ingested: ObservatoryEvent[] | null;
    /** Exact number of events ingested so far (append watermark). */
    watermark: number;
    /** Non-zero `SessionStore` pure-extension lineage id verified against the watermarked prefix, or 0 when unverified. */
    lineageId: number;
    /** Boundary identities for O(1) trim/eviction/replacement/watermark mismatch detection. */
    firstEvent: ObservatoryEvent | null;
    firstEventId: string;
    watermarkEvent: ObservatoryEvent | null;
    watermarkEventId: string;
    watermarkMonoNs: number;
    watermarkSequence: number;
    streams: Map<string, { seq: number; gaps: number }>;
    lastKey: string;
    lastState: { seq: number; gaps: number } | undefined;
    rawEventIndices: number[];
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
    /** Append-only on forward steps; copied-on-write on backward scrub or schema change so snapshots share prefixes safely. */
    kept: RawEntry[];
    lastKeptPaired: boolean;
    faultedSamples: number;
    /**
     * Cached finalized canonical dyadic rows for the active `(slots, bucket, traced)` view,
     * indexed by `[level][block]` (`width = 2^level`, `from = block * width`, `to = from + width - 1`).
     * Only rows with `to < finalizedBefore` are stored here, so each node is computed via
     * `computeRowFromRange` at most once across forward appends (100% IEEE-754 bit-for-bit identical).
     */
    dyadicCache: (HistoryRow | undefined)[][];
    /** Per-level lower-bound cursor of blocks already cleared after that level retired on forward growth. */
    dyadicPrunedUpTo: number[];
    rows: HistoryRow[];
    /** Optional delta-extendable cache when a caller actually reads `.events` across consecutive forward steps. */
    lastMatEvents: MaterializedEventsCache | null;
}

/**
 * Exact pure-extension lineage tracking for `SessionStore` event snapshots: two arrays share a non-zero lineage id
 * if and only if `SessionStore` reported `isPureExtension(change)` between them (no tail merge, no retention drop).
 */
let nextLineageId = 1;
const arrayLineage = new WeakMap<readonly ObservatoryEvent[], number>();
onPrefixExtended((previous, next, change) => {
    if (isPureExtension(change)) {
        let id = arrayLineage.get(previous);
        if (id === undefined) {
            id = nextLineageId;
            nextLineageId += 1;
            arrayLineage.set(previous, id);
        }
        if (next !== previous) {
            arrayLineage.set(next, id);
        }
    } else if (next === previous) {
        // In-place tail merge or retention drop: invalidate any state previously bound to this array's lineage.
        arrayLineage.set(next, nextLineageId);
        nextLineageId += 1;
    } else {
        // Copied tail merge or retention drop: `previous` keeps its lineage; `next` starts a fresh lineage.
        arrayLineage.set(next, nextLineageId);
        nextLineageId += 1;
    }
});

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

/** @internal Inspects cached dyadic block retention for a `buildHistory` entry (test hook). */
export function dyadicCacheStatsForTest(
    firstEvent: ObservatoryEvent,
    modelKey: string,
    level: number,
    belowBlock: number,
): { length: number; prunedUpTo: number; definedBelow: number } | null {
    const state = historyCache.get(firstEvent)?.get(modelKey);
    if (state === undefined) {
        return null;
    }
    const arr = state.dyadicCache[level];
    const prunedUpTo = state.dyadicPrunedUpTo[level] ?? 0;
    if (arr === undefined) {
        return { length: 0, prunedUpTo, definedBelow: 0 };
    }
    const upper = Math.min(belowBlock, arr.length);
    let definedBelow = 0;
    for (let i = 0; i < upper; i += 1) {
        if (arr[i] !== undefined) {
            definedBelow += 1;
        }
    }
    return { length: arr.length, prunedUpTo, definedBelow };
}

/** Per-recording (keyed by `events[0]`) and per-model incremental history state. Automatically GC'd with the recording. */
const historyCache = new WeakMap<ObservatoryEvent, Map<string, IncrementalState>>();

function emptyState(trackIngested: boolean): IncrementalState {
    return {
        ingested: trackIngested ? [] : null,
        watermark: 0,
        lineageId: 0,
        firstEvent: null,
        firstEventId: "",
        watermarkEvent: null,
        watermarkEventId: "",
        watermarkMonoNs: 0,
        watermarkSequence: 0,
        streams: new Map(),
        lastKey: "",
        lastState: undefined,
        rawEventIndices: [],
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
        dyadicCache: [],
        dyadicPrunedUpTo: [],
        rows: [],
        lastMatEvents: null,
    };
}

/** Fast check that `next` does not sort before `prev` in replay order (falls back to `compareEvents` on equal `mono_ns`). */
function isNonDecreasingEvent(prev: ObservatoryEvent, next: ObservatoryEvent): boolean {
    if (next.mono_ns > prev.mono_ns) {
        return true;
    }
    if (next.mono_ns < prev.mono_ns) {
        return false;
    }
    return compareEvents(prev, next) <= 0;
}

/** Checks that every event in `events[start .. end - 1]` stays in non-decreasing replay order starting from `anchor`. */
function isDeltaOrdered(anchor: ObservatoryEvent, events: readonly ObservatoryEvent[], start: number, end: number): boolean {
    let prev = anchor;
    for (let i = start; i < end; i += 1) {
        const cur = events[i]!;
        if (!isNonDecreasingEvent(prev, cur)) {
            return false;
        }
        prev = cur;
    }
    return true;
}

function recordWatermark(state: IncrementalState, events: readonly ObservatoryEvent[], end: number): void {
    state.watermark = end;
    if (end > 0) {
        const first = events[0]!;
        const last = events[end - 1]!;
        state.firstEvent = first;
        state.firstEventId = first.event_id;
        state.watermarkEvent = last;
        state.watermarkEventId = last.event_id;
        state.watermarkMonoNs = last.mono_ns;
        state.watermarkSequence = last.sequence;
    } else {
        state.firstEvent = null;
        state.firstEventId = "";
        state.watermarkEvent = null;
        state.watermarkEventId = "";
        state.watermarkMonoNs = 0;
        state.watermarkSequence = 0;
    }
}

/** Ingests `events[start .. end - 1]` into `state` for `modelKey`. */
function ingestRange(state: IncrementalState, events: readonly ObservatoryEvent[], modelKey: string, start: number, end: number): void {
    const ingested = state.ingested;
    for (let i = start; i < end; i += 1) {
        const e = events[i]!;
        if (ingested !== null) {
            ingested.push(e);
        }
        workEventsScanned += 1;
        const t = e.event_type;
        const isSample = t === "xray.residency.sample" || t === "xray.faults.sample";
        if (!isSample) {
            if (!isXrayEvent(e)) {
                continue;
            }
            const stream = nonSampleStreamOf(e);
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
            continue;
        }
        const p = parse(e);
        const stream = p.stream;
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
        if (p.key !== modelKey) {
            continue;
        }
        if (p.residency) {
            state.rawEventIndices.push(i);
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
            if (p.hasNumeric) {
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

/** Count of ascending numbers strictly less than `limit`. */
function countIndicesBefore(list: readonly number[], limit: number): number {
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (list[mid]! < limit) {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    return lo;
}

function mergeRawRange(kept: readonly RawEntry[], start: number, end: number, slots: number, traced: boolean, eventCount: number): HistoryRow {
    workRowsBuilt += 1;
    return computeRowFromRange(kept, start, end, slots, traced, eventCount);
}

/** Trims all cached dyadic blocks whose `to >= pruneFrom` on backward scrub. */
function pruneDyadicCache(cache: (HistoryRow | undefined)[][], prunedUpTo: number[], pruneFrom: number): void {
    for (let level = 0; level < cache.length; level += 1) {
        const arr = cache[level];
        if (arr === undefined) {
            continue;
        }
        const keepBlocks = Math.floor(pruneFrom / (1 << level));
        if (arr.length > keepBlocks) {
            arr.length = keepBlocks;
        }
        if ((prunedUpTo[level] ?? 0) > keepBlocks) {
            prunedUpTo[level] = keepBlocks;
        }
    }
}

/**
 * Releases cached dyadic blocks from levels mathematically guaranteed never to be selected as the
 * active merge width again for any `keptLen' >= keptLen`, keeping live memory O(HISTORY_ROWS * log N).
 */
function pruneRetiredDyadicLevels(state: IncrementalState, keptLen: number): void {
    if (keptLen <= HISTORY_ROWS) {
        return;
    }
    const mergeCount = keptLen - 1;
    const mergeLimit = HISTORY_ROWS - 1;
    const cache = state.dyadicCache;
    const prunedUpTo = state.dyadicPrunedUpTo;
    for (let level = 0; level < cache.length; level += 1) {
        const arr = cache[level];
        if (arr === undefined) {
            continue;
        }
        const q = mergeCount >>> level;
        if (((q + 1) >>> 1) <= mergeLimit) {
            break;
        }
        const keepFrom = (mergeCount >>> (level + 1)) << 1;
        const limit = Math.min(keepFrom, arr.length);
        let from = prunedUpTo[level] ?? 0;
        if (from < limit) {
            while (from < limit) {
                arr[from] = undefined;
                from += 1;
            }
            prunedUpTo[level] = limit;
        }
    }
}

/**
 * Rebuilds `rows` for `state.kept`, serving every finalized canonical dyadic interval (`to < finalizedBefore`)
 * from `state.dyadicCache` so each node is computed via `computeRowFromRange` at most once across forward growth.
 */
function updateRows(state: IncrementalState, prevRows: readonly HistoryRow[], dirtyFrom: number, slots: number, traced: boolean, eventCount: number): void {
    const kept = state.kept;
    const keptLen = kept.length;
    const finalizedBefore = state.lastKeptPaired ? keptLen : Math.max(0, keptLen - 1);
    const cache = state.dyadicCache;
    const prevLast = prevRows.length > 0 ? prevRows[prevRows.length - 1] : undefined;
    const binCount = fillHistoryBins(keptLen);
    if (binCount < 0) {
        const bins = historyBins(keptLen);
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
                nextRows[bi] = mergeRawRange(kept, bin.from, bin.to + 1, slots, traced, eventCount);
            }
        }
        state.rows = nextRows;
        return;
    }
    const nextRows: HistoryRow[] = new Array(binCount);
    let lastLevel = -1;
    let levelArr: (HistoryRow | undefined)[] | undefined;
    for (let bi = 0; bi < binCount; bi += 1) {
        const from = scratchBinFrom[bi]!;
        const to = scratchBinTo[bi]!;
        if (to < finalizedBefore) {
            const level = scratchBinLevel[bi]!;
            if (level !== lastLevel) {
                lastLevel = level;
                levelArr = cache[level];
                if (levelArr === undefined) {
                    levelArr = [];
                    cache[level] = levelArr;
                }
            }
            const block = from >>> level;
            let row = levelArr![block];
            if (row === undefined) {
                row = mergeRawRange(kept, from, to + 1, slots, traced, eventCount);
                levelArr![block] = row;
                const pruned = state.dyadicPrunedUpTo[level] ?? 0;
                if (block < pruned) {
                    state.dyadicPrunedUpTo[level] = block;
                }
            }
            nextRows[bi] = row;
        } else if (prevLast !== undefined && prevLast.from === from && prevLast.to === to && to < dirtyFrom) {
            nextRows[bi] = prevLast;
        } else {
            nextRows[bi] = mergeRawRange(kept, from, to + 1, slots, traced, eventCount);
        }
    }
    state.rows = nextRows;
    if ((keptLen & 63) === 0) {
        pruneRetiredDyadicLevels(state, keptLen);
    }
}

function countFaulted(kept: readonly RawEntry[], keptLen: number, traced: boolean, eventCount: number): number {
    if (!traced) {
        return 0;
    }
    let count = 0;
    for (let i = 0; i < keptLen; i += 1) {
        const r = kept[i]!;
        if (r.paired && r.faultsEventIndex < eventCount && r.hasFaults) {
            count += 1;
        }
    }
    return count;
}

/** Materializes the full view (`kept`, `faultedSamples`, `rows`) for `eventCount` when schema or `traced` changed. */
function rebuildView(state: IncrementalState, numericCount: number, slots: number, bucket: number, traced: boolean, eventCount: number): void {
    const kept: RawEntry[] = [];
    let faultedSamples = 0;
    if (numericCount > 0) {
        for (let i = 0; i < numericCount; i += 1) {
            const r = state.numeric[i]!;
            if (r.shares.length === slots && r.bucket === bucket) {
                kept.push(r);
                if (traced && r.paired && r.faultsEventIndex < eventCount && r.hasFaults) {
                    faultedSamples += 1;
                }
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
    state.faultedSamples = faultedSamples;
    state.dyadicCache = [];
    state.dyadicPrunedUpTo = [];
    state.lastMatEvents = null;
    updateRows(state, [], 0, slots, traced, eventCount);
}

function materializeStateEvents(
    state: IncrementalState,
    keptSnapshot: readonly RawEntry[],
    keptLen: number,
    traced: boolean,
    eventCount: number,
): Map<string, ObservatoryEvent> {
    if (keptLen === 0) {
        return new Map();
    }
    const prev = state.lastMatEvents;
    if (
        prev !== null &&
        prev.keptRef === keptSnapshot &&
        prev.traced === traced &&
        keptLen >= prev.keptLen &&
        eventCount >= prev.eventCount
    ) {
        // V8's `new Map(existingMap)` copies the backing hash table directly in C++ without re-hashing existing keys.
        const map = new Map(prev.map);
        const startIdx = prev.lastPaired ? prev.keptLen : Math.max(0, prev.keptLen - 1);
        for (let i = startIdx; i < keptLen; i += 1) {
            const r = keptSnapshot[i]!;
            map.set(r.event.event_id, r.event);
            if (traced && r.paired && r.faultsEventIndex < eventCount && r.faultsEvent !== null) {
                map.set(r.faultsEvent.event_id, r.faultsEvent);
            }
        }
        const last = keptSnapshot[keptLen - 1]!;
        state.lastMatEvents = {
            map,
            keptRef: keptSnapshot,
            keptLen,
            eventCount,
            traced,
            lastPaired: last.paired && last.faultsEventIndex < eventCount,
        };
        return map;
    }
    const map = buildEventsFromKept(keptSnapshot, keptLen, traced, eventCount);
    const last = keptSnapshot[keptLen - 1]!;
    state.lastMatEvents = {
        map,
        keptRef: keptSnapshot,
        keptLen,
        eventCount,
        traced,
        lastPaired: last.paired && last.faultsEventIndex < eventCount,
    };
    return map;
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
    const snap = snapshotBacking(events);
    const rawEvents = snap !== null ? snap.backing : events;
    const eventCount = snap !== null ? snap.len : events.length;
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

    const first = rawEvents[0]!;
    const orderedInput = isOrdered(events);
    const inputLineage = orderedInput ? arrayLineage.get(events) : undefined;
    let perRecording = historyCache.get(first);
    if (perRecording === undefined) {
        perRecording = new Map();
        historyCache.set(first, perRecording);
    }
    let state = perRecording.get(model.key);
    if (state !== undefined) {
        const ingested = state.ingested;
        const checkLen = Math.min(eventCount, state.watermark);
        let matches = true;
        if (inputLineage !== undefined && state.lineageId !== 0 && inputLineage === state.lineageId) {
            // `SessionStore` proved via `isPureExtension` that `events` shares its entire `checkLen` prefix with the watermarked state.
            matches = true;
        } else if (ingested !== null) {
            for (let i = 0; i < checkLen; i += 1) {
                if (rawEvents[i] !== ingested[i]) {
                    matches = false;
                    break;
                }
            }
        } else {
            // Previous state omitted `ingested` (trusted ordered lineage), and the new input lacks matching lineage: rebuild soundly.
            matches = false;
        }
        if (!matches) {
            state = undefined;
        }
    }
    if (state === undefined) {
        state = emptyState(!orderedInput);
        perRecording.set(model.key, state);
    }

    if (eventCount > state.watermark) {
        ingestRange(state, rawEvents, model.key, state.watermark, eventCount);
        recordWatermark(state, rawEvents, eventCount);
    }
    if (orderedInput && eventCount === state.watermark) {
        let lid = inputLineage;
        if (lid === undefined) {
            lid = nextLineageId;
            nextLineageId += 1;
            arrayLineage.set(events, lid);
        }
        state.lineageId = lid;
    }

    const rawsCount = eventCount === state.watermark ? state.rawEventIndices.length : countIndicesBefore(state.rawEventIndices, eventCount);
    const numericCount = eventCount === state.watermark ? state.numeric.length : countBefore(state.numeric, eventCount);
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
                if (traced && lastOld.hasFaults) {
                    state.faultedSamples += 1;
                }
                state.lastKeptPaired = true;
            }
        }
        for (let i = state.viewNumericCount; i < numericCount; i += 1) {
            const r = state.numeric[i]!;
            if (r.shares.length === slots && r.bucket === bucket) {
                state.kept.push(r);
                const isPaired = r.paired && r.faultsEventIndex < eventCount;
                if (traced && isPaired && r.hasFaults) {
                    state.faultedSamples += 1;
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
        // Scrubbing backward within the same recording: copy-on-write `kept` so earlier snapshots retain their prefix.
        const prevViewEventCount = state.viewEventCount;
        const oldKeptLen = state.kept.length;
        const newKeptLen = countBefore(state.kept, eventCount);
        let dirtyFrom = newKeptLen;
        if (oldKeptLen - newKeptLen > newKeptLen) {
            state.kept = state.kept.slice(0, newKeptLen);
            state.faultedSamples = countFaulted(state.kept, newKeptLen, traced, eventCount);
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
                const wasPaired = r.paired && r.faultsEventIndex < prevViewEventCount;
                if (traced && wasPaired && r.hasFaults) {
                    state.faultedSamples -= 1;
                }
            }
            state.kept = state.kept.slice(0, newKeptLen);
            if (newKeptLen > 0) {
                const last = state.kept[newKeptLen - 1]!;
                const wasPaired = last.paired && last.faultsEventIndex < prevViewEventCount;
                const nowPaired = last.paired && last.faultsEventIndex < eventCount;
                if (wasPaired && !nowPaired) {
                    dirtyFrom = newKeptLen - 1;
                    if (traced && last.hasFaults) {
                        state.faultedSamples -= 1;
                    }
                }
                state.lastKeptPaired = nowPaired;
            } else {
                state.lastKeptPaired = false;
            }
        }
        state.lastMatEvents = null;
        state.viewEventCount = eventCount;
        state.viewNumericCount = numericCount;
        if (newKeptLen !== oldKeptLen || dirtyFrom < newKeptLen) {
            const finalizedBefore = state.lastKeptPaired ? newKeptLen : Math.max(0, newKeptLen - 1);
            pruneDyadicCache(state.dyadicCache, state.dyadicPrunedUpTo, Math.min(dirtyFrom, finalizedBefore));
            updateRows(state, state.rows, dirtyFrom, slots, traced, eventCount);
        }
    }

    const activeState = state;
    const keptSnapshot = activeState.kept;
    const keptLen = keptSnapshot.length;
    return makeLazyModelHistory(
        model.key,
        slots,
        bucket,
        newest !== undefined && newest.layerCount > 0 ? newest.layerCount : model.layerCount,
        traced,
        keptLen,
        activeState.faultedSamples,
        rawsCount - keptLen,
        activeState.rows.slice(),
        () => materializeStateEvents(activeState, keptSnapshot, keptLen, traced, eventCount),
    );
}

// ------------------------------------------------------------------ explicit O(Delta E) lazy-spine append-watermark API

export interface HistoryUpdateOptions {
    /** Caller-owned session/recording identity. Any change triggers a clean full rebuild. */
    session?: string | number | null;
    /** Optional caller-tracked revision/generation. A decrease triggers a clean full rebuild. */
    revision?: number | null;
    /**
     * When true, caller asserts the incoming array is an append-only prefix extension (no
     * interior mutation strictly before `watermark`). First-event, watermark-boundary identity,
     * length, session, model key, revision, and appended-tail ordering are still validated on
     * every call; any mismatch cleanly triggers a full rebuild.
     */
    pureAppend?: boolean;
}

interface StreamCounter {
    seq: number;
    gaps: number;
}

interface FastRawEntry extends RowEntry {
    event: ObservatoryEvent;
    shares: readonly unknown[];
    layerCount: number;
    paired: boolean;
    faultsEventIndex: number;
    faultsEvent: ObservatoryEvent | null;
    deltas: (number | null)[] | null;
}

interface FastLevelCache {
    p: number;
    q: number;
    runs: (HistoryRow[] | undefined)[];
    rings: ((HistoryRow | undefined)[] | undefined)[];
}

interface FastSchemaGroup {
    slots: number;
    bucket: number;
    kept: FastRawEntry[];
    faulted: number;
    on: FastLevelCache;
    off: FastLevelCache;
    zeros: number[] | null;
    scratch: Float64Array | null;
}

export interface FastHistoryInternal {
    watermark: number;
    firstEvent: ObservatoryEvent | null;
    firstEventId: string;
    watermarkEvent: ObservatoryEvent | null;
    watermarkEventId: string;
    watermarkMonoNs: number;
    watermarkSequence: number;
    lineageId: number;
    ingested: ObservatoryEvent[] | null;
    streams: Map<string, StreamCounter>;
    stream: string;
    counter: StreamCounter | null;
    producer: ObservatoryEvent["producer"] | null;
    schemas: Map<number, Map<number, FastSchemaGroup>>;
    group: FastSchemaGroup;
    raws: number;
    pending: FastRawEntry | null;
    totals: readonly unknown[] | null;
    prevStream: string;
    prevGaps: number;
    prevBucket: number;
    modelInstance: string | null | undefined;
    mapping: number | null;
    matched: boolean;
}

export interface HistoryState {
    readonly modelKey: string;
    readonly session: string | number | null;
    readonly revision: number | null;
    readonly watermark: number;
    readonly firstEvent: ObservatoryEvent | null;
    readonly firstEventId: string;
    readonly watermarkEvent: ObservatoryEvent | null;
    readonly watermarkEventId: string;
    readonly watermarkMonoNs: number;
    readonly watermarkSequence: number;
    readonly lineageId: number;
    readonly incrementalUpdates: number;
    readonly fullRebuilds: number;
    readonly cacheHits: number;
    readonly _internal: FastHistoryInternal;
}

export type HistoryUpdateMode = "rebuild" | "append" | "hit";

export interface HistoryUpdateResult {
    state: HistoryState;
    history: ModelHistory;
    mode: HistoryUpdateMode;
}

class HistoryPin {
    readonly group: FastSchemaGroup;
    readonly n: number;
    readonly traced: boolean;
    readonly count: number;
    readonly paired: boolean;

    constructor(group: FastSchemaGroup, n: number, traced: boolean, count: number, paired: boolean) {
        this.group = group;
        this.n = n;
        this.traced = traced;
        this.count = count;
        this.paired = paired;
    }
}

interface LazyModelHistoryTarget {
    key: string;
    slots: number;
    layerBucket: number;
    layerCount: number;
    traced: boolean;
    samples: number;
    faultedSamples: number;
    skipped: number;
    rows: HistoryRow[] | HistoryPin;
    events: Map<string, ObservatoryEvent> | HistoryPin;
}

const EMPTY_LIST: readonly unknown[] = [];
const EMPTY_SHARES: (number | null)[] = [];
const RING_MASK = 511;

function createLevelCache(): FastLevelCache {
    return { p: -1, q: -1, runs: [], rings: [] };
}

function createSchemaGroup(slots: number, bucket: number): FastSchemaGroup {
    return {
        slots,
        bucket,
        kept: [],
        faulted: 0,
        on: createLevelCache(),
        off: createLevelCache(),
        zeros: null,
        scratch: null,
    };
}

function createFastState(trusted: boolean): FastHistoryInternal {
    return {
        watermark: 0,
        firstEvent: null,
        firstEventId: "",
        watermarkEvent: null,
        watermarkEventId: "",
        watermarkMonoNs: 0,
        watermarkSequence: 0,
        lineageId: 0,
        ingested: trusted ? null : [],
        streams: new Map(),
        stream: "",
        counter: null,
        producer: null,
        schemas: new Map(),
        group: createSchemaGroup(0, 1),
        raws: 0,
        pending: null,
        totals: null,
        prevStream: "",
        prevGaps: -1,
        prevBucket: 0,
        modelInstance: null,
        mapping: null,
        matched: false,
    };
}

function hasReading(values: readonly unknown[]): boolean {
    for (let j = 0; j < values.length; j += 1) {
        if (Number.isFinite(values[j])) {
            return true;
        }
    }
    return false;
}

function normalizeShares(a: readonly unknown[]): (number | null)[] {
    if (!Array.isArray(a)) {
        return EMPTY_SHARES;
    }
    let out: (number | null)[] | null = null;
    for (let i = 0; i < a.length; i += 1) {
        const x = a[i];
        // Both the singleton (+0) and wider (+0 seed) turn any -0 into +0.
        if (x === null || (typeof x === "number" && x >= 0 && x <= 1)) {
            continue;
        }
        if (out === null) {
            out = a.slice() as (number | null)[];
        }
        out[i] = typeof x === "number" && Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : null;
    }
    return out ?? (a as (number | null)[]);
}

function deltasFor(g: FastSchemaGroup, tick: unknown, totals: readonly unknown[], prev: readonly unknown[] | null): (number | null)[] {
    if (tick === 0) {
        return (g.zeros ??= new Array<number>(g.slots).fill(0));
    }
    const slots = g.slots;
    const deltas = new Array<number | null>(slots);
    let any = false;
    for (let k = 0; k < slots; k += 1) {
        const now = totals[k];
        const was = prev !== null ? prev[k] : undefined;
        const d = typeof now === "number" && Number.isFinite(now) && typeof was === "number" && Number.isFinite(was) ? now - was : -1;
        if (d >= 0) {
            deltas[k] = d;
            if (d > 0) {
                any = true;
            }
        } else {
            deltas[k] = null;
        }
    }
    if (any) {
        g.faulted += 1;
    }
    return deltas;
}

function bindLineage(events: readonly ObservatoryEvent[]): number {
    let id = arrayLineage.get(events);
    if (id === undefined) {
        id = nextLineageId;
        nextLineageId += 1;
        arrayLineage.set(events, id);
    }
    return id;
}

function fastBoundaryMatches(s: FastHistoryInternal, rawEvents: readonly ObservatoryEvent[], eventCount: number): boolean {
    const wmIdx = s.watermark - 1;
    if (wmIdx < 0 || wmIdx >= eventCount) {
        return false;
    }
    const first = rawEvents[0]!;
    if (first !== s.firstEvent || first.event_id !== s.firstEventId) {
        return false;
    }
    const wm = rawEvents[wmIdx]!;
    return (
        wm === s.watermarkEvent &&
        wm.event_id === s.watermarkEventId &&
        wm.mono_ns === s.watermarkMonoNs &&
        wm.sequence === s.watermarkSequence
    );
}

function fastRecordWatermark(s: FastHistoryInternal, events: readonly ObservatoryEvent[], end: number): void {
    s.watermark = end;
    if (end > 0) {
        const first = events[0]!;
        const last = events[end - 1]!;
        s.firstEvent = first;
        s.firstEventId = first.event_id;
        s.watermarkEvent = last;
        s.watermarkEventId = last.event_id;
        s.watermarkMonoNs = last.mono_ns;
        s.watermarkSequence = last.sequence;
    } else {
        s.firstEvent = null;
        s.firstEventId = "";
        s.watermarkEvent = null;
        s.watermarkEventId = "";
        s.watermarkMonoNs = 0;
        s.watermarkSequence = 0;
    }
}

function emitSpine(
    n: number,
    emit: (from: number, level: number) => void,
    cache: FastLevelCache,
    rows: { array: HistoryRow[] | null; pos: number },
): void {
    if (n <= HISTORY_ROWS) {
        for (let i = 0; i < n; i += 1) {
            emit(i, 0);
        }
        return;
    }
    if (n > 0x7fffffff) {
        for (const { from, to } of historyBins(n)) {
            emit(from, Math.log2(to - from + 1));
        }
        return;
    }
    const m = n - 1;
    const mergeLimit = HISTORY_ROWS - 1;
    let p = Math.max(0, 31 - Math.clz32(Math.floor(m / mergeLimit)));
    let q: number;
    let r: number;
    let wide: number;
    let w: number;
    for (;;) {
        w = 1 << p;
        q = m >>> p;
        r = m & (w - 1);
        wide = Math.max(0, q + popCount32(r) - mergeLimit);
        if (wide <= (q >>> 1)) {
            break;
        }
        p += 1;
    }
    const reuse = p >= 3;
    if (reuse && (cache.p !== p || cache.q !== q)) {
        cache.p = p;
        cache.q = q;
        cache.runs = [];
    }
    let from = 0;
    const cachedRun = reuse ? cache.runs[wide] : undefined;
    if (cachedRun !== undefined) {
        rows.array = cachedRun.slice();
        rows.pos = q - wide;
        from = q * w;
    } else {
        for (let i = 0; i < wide; i += 1, from += 2 * w) {
            emit(from, p + 1);
        }
        for (let i = wide * 2; i < q; i += 1, from += w) {
            emit(from, p);
        }
        if (reuse && rows.array !== null) {
            cache.runs[wide] = rows.array.slice();
        }
    }
    while (r !== 0) {
        const bit = 31 - Math.clz32(r);
        emit(from, bit);
        from += 1 << bit;
        r -= 1 << bit;
    }
    emit(m, 0);
}

/**
 * Walks raw entries once in strictly increasing ordinal order per slot, starting from `+0`
 * with a single division at the end so every row is 0-ULP bit-identical to `buildHistoryFresh`.
 */
function foldRow(group: FastSchemaGroup, start: number, end: number, traced: boolean, count: number): HistoryRow {
    const kept = group.kept;
    const slots = group.slots;
    const width = end - start;
    if (width === 1) {
        const r = kept[start]!;
        r.shares = normalizeShares(r.shares);
        return computeRowFromRange(kept, start, end, slots, traced, count);
    }
    const sums = (group.scratch ??= new Float64Array(slots * 4));
    sums.fill(0);
    const eventIds = new Array<string>(width);
    const faultEventIds: string[] = [];
    let newestNs = -Infinity;
    let oldestNs = Infinity;
    for (let i = start; i < end; i += 1) {
        const raw = kept[i]!;
        const ns = raw.event.mono_ns;
        // Reference scans backwards with strict comparisons; non-strict forward matches last tie (including ±0).
        if (ns >= newestNs) {
            newestNs = ns;
        }
        if (ns <= oldestNs) {
            oldestNs = ns;
        }
        eventIds[end - i - 1] = raw.event.event_id;
        const pair = traced && raw.paired && raw.faultsEventIndex < count && raw.faultsEvent !== null;
        if (pair) {
            faultEventIds.push(raw.faultsEvent!.event_id);
        }
        const deltas = pair ? raw.deltas : null;
        const rawShares = raw.shares;
        for (let k = 0, j = 0; k < slots; k += 1, j += 4) {
            const share = rawShares[k];
            if (typeof share === "number" && Number.isFinite(share)) {
                sums[j] = sums[j]! + (share < 0 ? 0 : share > 1 ? 1 : share);
                sums[j + 1] = sums[j + 1]! + 1;
            }
            if (deltas !== null) {
                const d = deltas[k];
                if (d !== undefined && d !== null) {
                    sums[j + 2] = sums[j + 2]! + d;
                    sums[j + 3] = sums[j + 3]! + 1;
                }
            }
        }
    }
    if (faultEventIds.length > 1) {
        faultEventIds.reverse();
    }
    const shares = new Array<number | null>(slots);
    const faults = new Array<number | null>(slots);
    const unknown = new Array<number>(slots);
    const marks = new Array<FaultMark>(slots);
    for (let k = 0, j = 0; k < slots; k += 1, j += 4) {
        const reported = sums[j + 1]!;
        const known = sums[j + 3]!;
        const faultSum = sums[j + 2]!;
        shares[k] = reported > 0 ? sums[j]! / reported : null;
        faults[k] = known > 0 ? faultSum : null;
        unknown[k] = traced ? width - known : 0;
        marks[k] = !traced ? "untraced" : faultSum > 0 ? "faults" : known < width ? "unknown" : "none";
    }
    return {
        from: start,
        to: end - 1,
        width,
        newestNs,
        oldestNs,
        eventIds,
        faultEventIds,
        shares,
        faults,
        unknown,
        marks,
    };
}

function readRows(pin: HistoryPin): HistoryRow[] {
    const { group, n, traced, count, paired } = pin;
    const rows: { array: HistoryRow[] | null; pos: number } = { array: null, pos: 0 };
    const levels = traced ? group.on : group.off;
    const finalized = !traced || paired ? n : n - 1;
    emitSpine(
        n,
        (from, level) => {
            if (rows.array === null) {
                rows.array = new Array<HistoryRow>(Math.min(n, HISTORY_ROWS));
            }
            const width = level < 31 ? 1 << level : 2 ** level;
            const end = from + width;
            let ring = levels.rings[level];
            if (ring === undefined) {
                ring = [];
                levels.rings[level] = ring;
            }
            const slot = (level < 31 ? from >>> level : from / width) & RING_MASK;
            let row = ring[slot];
            if (end > finalized || row === undefined || row.from !== from) {
                workRowsBuilt += 1;
                row = foldRow(group, from, end, traced, count);
                if (end <= finalized) {
                    ring[slot] = row;
                }
            }
            rows.array[rows.pos] = row;
            rows.pos += 1;
        },
        levels,
        rows,
    );
    return rows.array ?? [];
}

function forceHistoryField(target: LazyModelHistoryTarget, key: PropertyKey): unknown {
    if (key === "rows") {
        const value = target.rows;
        if (value instanceof HistoryPin) {
            const materialized = readRows(value);
            target.rows = materialized;
            return materialized;
        }
        return value;
    }
    if (key === "events") {
        const value = target.events;
        if (value instanceof HistoryPin) {
            const materialized = value.n === 0 ? new Map<string, ObservatoryEvent>() : buildEventsFromKept(value.group.kept, value.n, value.traced, value.count);
            target.events = materialized;
            return materialized;
        }
        return value;
    }
    return undefined;
}

const HISTORY_PROXY_HANDLER: ProxyHandler<LazyModelHistoryTarget> = {
    get(target, key, receiver) {
        if (key === "rows" || key === "events") {
            return forceHistoryField(target, key);
        }
        return Reflect.get(target, key, receiver);
    },
    getOwnPropertyDescriptor(target, key) {
        if (key === "rows" || key === "events") {
            forceHistoryField(target, key);
        }
        return Reflect.getOwnPropertyDescriptor(target, key);
    },
    defineProperty(target, key, descriptor) {
        if (key === "rows" || key === "events") {
            forceHistoryField(target, key);
        }
        return Reflect.defineProperty(target, key, descriptor);
    },
    preventExtensions(target) {
        forceHistoryField(target, "rows");
        forceHistoryField(target, "events");
        return Reflect.preventExtensions(target);
    },
};

function fastIngestPair(s: FastHistoryInternal, r: ObservatoryEvent, f: ObservatoryEvent, end: number): boolean {
    const prod = s.producer;
    const counter = s.counter;
    if (
        !s.matched ||
        s.mapping === null ||
        typeof s.modelInstance !== "string" ||
        !s.modelInstance ||
        prod === null ||
        counter === null ||
        r.event_type !== "xray.residency.sample" ||
        f.event_type !== "xray.faults.sample"
    ) {
        return false;
    }
    const a = r.attributes as Record<string, unknown>;
    const b = f.attributes as Record<string, unknown>;
    const g = s.group;
    const rp = r.producer;
    const fp = f.producer;
    if (
        a.mapping !== s.mapping ||
        b.mapping !== s.mapping ||
        prod.instance_id !== s.modelInstance ||
        rp.instance_id !== s.modelInstance ||
        fp.instance_id !== s.modelInstance ||
        rp.name !== prod.name ||
        fp.name !== prod.name ||
        rp.node_id !== prod.node_id ||
        fp.node_id !== prod.node_id ||
        rp.stream !== prod.stream ||
        fp.stream !== prod.stream ||
        a.layer_bucket !== g.bucket ||
        b.layer_bucket !== g.bucket ||
        !Array.isArray(a.layers) ||
        a.layers.length !== g.slots ||
        !hasReading(a.layers)
    ) {
        return false;
    }
    if (r.sequence !== counter.seq + 1) {
        counter.gaps += 1;
    }
    if (f.sequence !== r.sequence + 1) {
        counter.gaps += 1;
    }
    counter.seq = f.sequence;
    const totals = Array.isArray(b.layers_total) ? (b.layers_total as readonly unknown[]) : EMPTY_LIST;
    const prev = s.prevStream === s.stream && s.prevGaps === counter.gaps && s.prevBucket === g.bucket ? s.totals : null;
    const layers = a.layer_count;
    g.kept.push({
        event: r,
        shares: a.layers as readonly unknown[],
        layerCount: typeof layers === "number" && Number.isFinite(layers) && layers > 0 ? Math.trunc(layers) : 0,
        paired: true,
        faultsEventIndex: end - 1,
        faultsEvent: f,
        deltas: deltasFor(g, b.hard_faults, totals, prev),
    });
    s.raws += 1;
    s.pending = null;
    s.totals = totals;
    s.prevStream = s.stream;
    s.prevGaps = counter.gaps;
    s.prevBucket = g.bucket;
    workEventsScanned += 2;
    return true;
}

function fastIngest(s: FastHistoryInternal, data: readonly ObservatoryEvent[], start: number, end: number, key: string): void {
    const ingested = s.ingested;
    for (let i = start; i < end; i += 1) {
        const e = data[i]!;
        if (ingested !== null) {
            ingested.push(e);
        }
        workEventsScanned += 1;
        const t = e.event_type;
        const isRes = t === "xray.residency.sample";
        const isSample = isRes || t === "xray.faults.sample";
        if (!isSample && !isXrayEvent(e)) {
            continue;
        }
        const stream = sequenceStreamKeyFast(e);
        s.producer = e.producer;
        let counter = s.counter;
        if (stream !== s.stream || counter === null) {
            counter = s.streams.get(stream) ?? null;
            if (counter === null) {
                counter = { seq: e.sequence, gaps: 0 };
                s.streams.set(stream, counter);
            } else if (counter.seq + 1 !== e.sequence) {
                counter.gaps += 1;
            }
            s.stream = stream;
            s.counter = counter;
        } else if (counter.seq + 1 !== e.sequence) {
            counter.gaps += 1;
        }
        counter.seq = e.sequence;
        if (!isSample) {
            continue;
        }
        const a = e.attributes as Record<string, unknown>;
        const inst = e.producer.instance_id;
        const mapping = xrayMapping(a);
        if (inst == null || mapping === null || inst !== s.modelInstance || mapping !== s.mapping) {
            s.matched = xrayModelKey(e, a) === key;
            s.modelInstance = inst;
            s.mapping = mapping;
        }
        if (!s.matched) {
            continue;
        }
        const bucket = bucketOf(a.layer_bucket);
        if (isRes) {
            s.raws += 1;
            const shares = a.layers;
            if (!Array.isArray(shares) || !hasReading(shares)) {
                s.pending = null;
                continue;
            }
            const slots = shares.length;
            if (s.group.slots !== slots || s.group.bucket !== bucket) {
                let buckets = s.schemas.get(slots);
                if (buckets === undefined) {
                    buckets = new Map();
                    s.schemas.set(slots, buckets);
                }
                let group = buckets.get(bucket);
                if (group === undefined) {
                    group = createSchemaGroup(slots, bucket);
                    buckets.set(bucket, group);
                }
                s.group = group;
            }
            const layers = a.layer_count;
            const entry: FastRawEntry = {
                event: e,
                shares: shares as readonly unknown[],
                layerCount: typeof layers === "number" && Number.isFinite(layers) && layers > 0 ? Math.trunc(layers) : 0,
                paired: false,
                faultsEventIndex: -1,
                faultsEvent: null,
                deltas: null,
            };
            s.group.kept.push(entry);
            s.pending = entry;
        } else {
            const totals = Array.isArray(a.layers_total) ? (a.layers_total as readonly unknown[]) : EMPTY_LIST;
            const entry = s.pending;
            if (entry !== null) {
                const g = s.group;
                const prev = s.prevStream === stream && s.prevGaps === counter.gaps && s.prevBucket === bucket && bucket === g.bucket ? s.totals : null;
                entry.deltas = deltasFor(g, a.hard_faults, totals, prev);
                entry.faultsEventIndex = i;
                entry.faultsEvent = e;
                entry.paired = true;
                s.pending = null;
            }
            s.totals = totals;
            s.prevStream = stream;
            s.prevGaps = counter.gaps;
            s.prevBucket = bucket;
        }
    }
}

/**
 * Incremental O(Delta E * S) lazy-spine append-watermark history builder.
 *
 * Defers row materialization (`<= HISTORY_ROWS`) and `.events` map construction until accessed,
 * caches completed `(level, quotient, d)` main runs and per-level `mod 512` full-start-ordinal
 * checked block rings (isolated per schema & tracing state), and guarantees 0-ULP bit-identical
 * output with `buildHistoryFresh`.
 *
 * Cleanly triggers a full rebuild on any of:
 * - missing `prev`, session change, model key change, or decreasing `revision`
 * - empty view, array shrink / scrub-back (`events.length < prev.watermark`)
 * - trim / eviction / first-event replacement (`events[0]` identity mismatch)
 * - reference or identity mismatch at the watermark boundary (`events[prev.watermark - 1]`)
 * - out-of-order event in the newly appended tail (relative to the watermark or within the tail)
 * - untrusted plain array with any interior mutation or missing lineage proof
 * - stale or poisoned `_internal` state (watermark poisoned to `-1` before rethrowing on errors)
 */
const historyPins = new WeakMap<ModelHistory, HistoryPin>();

export interface HistoryRowMergeVerification {
    readonly from: number;
    readonly to: number;
    readonly sampleCount: number;
    readonly matches: boolean;
    readonly shareMismatches: number;
    readonly faultMismatches: number;
    readonly unknownMismatches: number;
    readonly markMismatches: number;
}

function sameNullableNumber(a: number | null | undefined, b: number | null | undefined): boolean {
    if (a === null || a === undefined || b === null || b === undefined) {
        return (a ?? null) === (b ?? null);
    }
    if (Object.is(a, b)) {
        return true;
    }
    return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 1e-12;
}

/**
 * On-demand verification of one cached History row by recomputing its oldest-first
 * sample slice through `mergeSamples`. Returns null when the row bounds are empty,
 * reversed, or do not belong to `history`. Ordinary scrubbing stays on the dyadic cache.
 */
export function verifyHistoryRowWithMerge(history: ModelHistory, row: HistoryRow): HistoryRowMergeVerification | null {
    const pin = historyPins.get(history);
    if (!pin || history.slots <= 0) {
        return null;
    }
    const from = row.from;
    const to = row.to;
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < from || to >= pin.n || to >= pin.group.kept.length) {
        return null;
    }
    const samples: HistorySample[] = [];
    for (let i = from; i <= to; i += 1) {
        const entry = pin.group.kept[i]!;
        if (entry.shares.length !== history.slots) {
            return null;
        }
        const paired = pin.traced && entry.paired && entry.faultsEventIndex < pin.count;
        const shares = new Array<number | null>(history.slots);
        for (let slot = 0; slot < history.slots; slot += 1) {
            const raw = entry.shares[slot];
            shares[slot] = typeof raw === "number" && Number.isFinite(raw) ? raw : null;
        }
        samples.push({
            eventId: entry.event.event_id,
            faultsEventId: paired && entry.faultsEvent ? entry.faultsEvent.event_id : null,
            ns: entry.event.mono_ns,
            ordinal: i,
            shares,
            faults: paired ? entry.deltas : null,
            tickFaults: null,
        });
    }
    if (samples.length === 0) {
        return null;
    }
    const recomputed = mergeSamples(samples, history.slots);
    let shareMismatches = 0;
    let faultMismatches = 0;
    let unknownMismatches = 0;
    let markMismatches = 0;
    for (let slot = 0; slot < history.slots; slot += 1) {
        if (!sameNullableNumber(recomputed.shares[slot], row.shares[slot])) {
            shareMismatches += 1;
        }
        if (!sameNullableNumber(recomputed.faults[slot], row.faults[slot])) {
            faultMismatches += 1;
        }
        if ((recomputed.unknown[slot] ?? 0) !== (row.unknown[slot] ?? 0)) {
            unknownMismatches += 1;
        }
        if (recomputed.marks[slot] !== row.marks[slot]) {
            markMismatches += 1;
        }
    }
    return {
        from,
        to,
        sampleCount: samples.length,
        matches: shareMismatches === 0 && faultMismatches === 0 && unknownMismatches === 0 && markMismatches === 0,
        shareMismatches,
        faultMismatches,
        unknownMismatches,
        markMismatches,
    };
}

export function updateHistory(
    prev: HistoryState | null,
    events: readonly ObservatoryEvent[],
    model: Pick<Xray3dModel, "key" | "hardFaultTracing" | "layerCount">,
    opts?: HistoryUpdateOptions,
): HistoryUpdateResult {
    const snap = snapshotBacking(events);
    const data = snap !== null ? snap.backing : events;
    const count = snap !== null ? snap.len : events.length;
    const session = opts?.session ?? null;
    const revision = opts?.revision ?? null;
    const key = model.key;
    const pure = opts?.pureAppend === true;
    const ordered = snap !== null || isOrdered(events);
    const lineage = ordered ? arrayLineage.get(events) : undefined;
    const wm = prev?.watermark ?? 0;
    let s = prev?._internal;
    let follow =
        prev !== null &&
        s !== undefined &&
        wm > 0 &&
        s.watermark === wm &&
        prev.modelKey === key &&
        session === prev.session &&
        count >= wm &&
        (revision === null || prev.revision === null || revision >= prev.revision) &&
        fastBoundaryMatches(s, data, count);
    if (follow && prev !== null && s !== undefined) {
        if (lineage !== undefined && prev.lineageId !== 0) {
            follow = lineage === prev.lineageId;
        } else {
            if (!pure) {
                const ingested = s.ingested;
                follow = ingested !== null && ingested.length === wm;
                for (let i = 0; follow && i < wm; i += 1) {
                    follow = ingested![i] === data[i];
                }
            }
            if (follow && count > wm && prev.watermarkEvent !== null) {
                follow = isDeltaOrdered(prev.watermarkEvent, data, wm, count);
            }
        }
    }
    const mode: HistoryUpdateMode = !follow ? "rebuild" : count === wm ? "hit" : "append";
    if (!follow || s === undefined) {
        s = createFastState(count === 0 || pure || ordered);
    }
    try {
        if (mode !== "hit" && count > 0) {
            if (s.ingested !== null || count !== s.watermark + 2 || !fastIngestPair(s, data[count - 2]!, data[count - 1]!, count)) {
                fastIngest(s, data, s.watermark, count, key);
            }
            fastRecordWatermark(s, data, count);
        }
        s.lineageId = ordered && count > 0 ? (lineage ?? bindLineage(events)) : 0;
        const g = s.group;
        const n = g.kept.length;
        const last = n > 0 ? g.kept[n - 1] : undefined;
        const traced = s.totals !== null && !tracingOff(model.hardFaultTracing);
        const pin = new HistoryPin(g, n, traced, count, last?.paired === true);
        const target: LazyModelHistoryTarget = {
            key,
            slots: g.slots,
            layerBucket: g.bucket,
            layerCount: last !== undefined && last.layerCount > 0 ? last.layerCount : model.layerCount,
            traced,
            samples: n,
            faultedSamples: traced ? g.faulted : 0,
            skipped: s.raws - n,
            rows: pin,
            events: pin,
        };
        const history = new Proxy(target, HISTORY_PROXY_HANDLER) as unknown as ModelHistory;
        historyPins.set(history, pin);
        const state: HistoryState = {
            modelKey: key,
            session,
            revision,
            watermark: count,
            firstEvent: s.firstEvent,
            firstEventId: s.firstEventId,
            watermarkEvent: s.watermarkEvent,
            watermarkEventId: s.watermarkEventId,
            watermarkMonoNs: s.watermarkMonoNs,
            watermarkSequence: s.watermarkSequence,
            lineageId: s.lineageId,
            incrementalUpdates: (prev?.incrementalUpdates ?? 0) + (mode === "append" ? 1 : 0),
            fullRebuilds: (prev?.fullRebuilds ?? 0) + (mode === "rebuild" ? 1 : 0),
            cacheHits: (prev?.cacheHits ?? 0) + (mode === "hit" ? 1 : 0),
            _internal: s,
        };
        return { state, mode, history };
    } catch (err) {
        s.watermark = -1;
        s.firstEvent = null;
        s.firstEventId = "";
        s.watermarkEvent = null;
        s.watermarkEventId = "";
        s.lineageId = 0;
        throw err;
    }
}
