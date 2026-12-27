import { MAX_ATTRIBUTE_DEPTH, type ObservatoryEvent } from "../protocol/events";
import { boundRejectedLine, estimateEventBytes, formatByteBudget } from "../protocol/size";
import {
    MAX_RECORDING_EVENTS,
    MAX_RECORDING_HEAP_BYTES,
    MAX_REJECTED_KEPT,
    describeRecordingTruncation,
    describeRejectedNotice,
    type RecordingTruncation,
} from "../recording/limits";
import type { RejectedLine } from "../recording/ndjson";
import { isSyntheticProducer, type RecordingManifest } from "../recording/sobs";
import { deriveRequestLifecycles, type RequestLifecycle } from "./lifecycle";
import { markOrdered, notifyPrefixExtended, notifySessionReset } from "./lookup";
import { createIdentityKeys, tupleKey } from "../query/identity";
import { compareEvents, type SequenceGap } from "./order";

export type SourceKind = "none" | "fixture" | "file" | "live";

/**
 * Most events a live session keeps. A live connection has no end, so the
 * oldest events are dropped past this count or past `DEFAULT_MAX_LIVE_BYTES`;
 * the store counts every one it drops (`droppedByRetention`) and the viewer
 * says so.
 */
export const DEFAULT_MAX_LIVE_EVENTS = 250_000;

/** Estimated JS heap byte ceiling retained for a live session (256 MiB). */
export const DEFAULT_MAX_LIVE_BYTES = 256 * 1024 * 1024;

/** Most rejected lines a session keeps for display, whatever the source; rejections beyond it are only counted. */
export const MAX_LIVE_REJECTED_KEPT = MAX_REJECTED_KEPT;

/**
 * Producer streams whose retention watermark is remembered. Stream identities
 * come from producer-supplied strings, so the map is bounded: past this many
 * the least recently evicted stream is forgotten (a replay of its evicted
 * events would then be re-admitted once and evicted again).
 */
export const MAX_EVICTION_WATERMARKS = 4096;

/** Maximum disjoint sequence gap intervals tracked per stream. */
export const MAX_SEQUENCE_GAPS_PER_STREAM = 4096;

/**
 * Threshold above which front/interior array mutations (`unshift`/`splice`)
 * defer to an O(N log N) sorted rebuild on `get gaps()`, avoiding O(N^2) shifts.
 */
const INLINE_GAP_SHIFT_LIMIT = 64;

export interface SessionStoreOptions {
    /** Event-count retention limit for live sessions. Default DEFAULT_MAX_LIVE_EVENTS. */
    maxLiveEvents?: number;
    /** Estimated-byte retention limit for live sessions. Default DEFAULT_MAX_LIVE_BYTES. */
    maxLiveBytes?: number;
    /** Event-count ceiling for loaded recording/fixture sessions. Default MAX_RECORDING_EVENTS. */
    maxRecordingEvents?: number;
    /** Estimated-byte ceiling for loaded recording/fixture sessions. Default MAX_RECORDING_HEAP_BYTES. */
    maxRecordingBytes?: number;
}

/** Per-stream sequence coverage, maintained incrementally for gap reports. */
interface StreamSequences {
    min: number;
    max: number;
    /** Missing ranges inside [min, max], ascending and disjoint, capped at MAX_SEQUENCE_GAPS_PER_STREAM. */
    gaps: { from: number; to: number }[];
    /** True when gaps past MAX_SEQUENCE_GAPS_PER_STREAM were omitted. */
    truncated: boolean;
}

/** Ordering key of an evicted event (never holds event attributes). */
interface EvictionWatermark {
    mono_ns: number;
    sequence: number;
    event_id: string;
}

function declaresCapturePolicy(e: ObservatoryEvent): boolean {
    return (
        (e.event_type === "session.started" || e.event_type === "session.created") &&
        typeof e.attributes.text_capture === "string"
    );
}

function capturePolicyOf(events: readonly ObservatoryEvent[]): string {
    const policies = new Set<string>();
    for (const e of events) {
        if (declaresCapturePolicy(e)) {
            policies.add(e.attributes.text_capture as string);
        }
    }
    return policies.size > 0 ? [...policies].join(",") : "unspecified";
}

const MAX_SEQUENCE_KEY_UNITS = 16_384;

/**
 * `sequenceStreamKey` cached across consecutive events from the same counter
 * (a live stream is nearly always one or a few producers), bounded to
 * `MAX_SEQUENCE_KEY_UNITS` summed UTF-16 code units so oversized producer
 * strings are never pinned.
 */
function createSequenceKeys(): (e: ObservatoryEvent) => string {
    const keys = createIdentityKeys();
    let lastBase = "";
    let lastNamed = "";
    let lastKey = "";
    return (e) => {
        const base = keys.stream(e);
        const named = e.producer.stream;
        if (typeof named !== "string" || named === "") {
            return base;
        }
        if (lastKey === "" || base !== lastBase || named !== lastNamed) {
            const key = tupleKey("stream-seq", base, named);
            if (base.length + named.length + key.length <= MAX_SEQUENCE_KEY_UNITS) {
                lastBase = base;
                lastNamed = named;
                lastKey = key;
            } else {
                lastBase = "";
                lastNamed = "";
                lastKey = "";
            }
            return key;
        }
        return lastKey;
    };
}

/** First index in sorted `events` whose event sorts after `e`. */
function upperBound(events: readonly ObservatoryEvent[], e: ObservatoryEvent): number {
    let lo = 0;
    let hi = events.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (compareEvents(events[mid]!, e) <= 0) {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    return lo;
}

/**
 * Mutable backing slot for a `SessionStore` snapshot Proxy.
 * Once a snapshot is handed out via `store.events`, its slot is never mutated again;
 * an un-handed-out working snapshot updates `backing`/`len` in place so unread
 * appends, tail merges, and retention drops keep `previous === next`.
 */
interface SnapshotBox {
    backing: ObservatoryEvent[];
    len: number;
    proxy: ObservatoryEvent[] | null;
}

/** Parses a canonical ES array index (`"0"`, `"1"`, ..., `2^32 - 2`) without allocating. */
function parseArrayIndex(prop: string): number {
    const n = prop.length;
    if (n === 0) {
        return -1;
    }
    const first = prop.charCodeAt(0);
    if (first < 48 || first > 57) {
        return -1;
    }
    if (n === 1) {
        return first - 48;
    }
    if (first === 48) {
        return -1;
    }
    let value = first - 48;
    for (let i = 1; i < n; i += 1) {
        const ch = prop.charCodeAt(i);
        if (ch < 48 || ch > 57) {
            return -1;
        }
        value = value * 10 + (ch - 48);
    }
    return value < 4294967295 ? value : -1;
}

function normalizeSliceIndex(raw: number | undefined, len: number, fallback: number): number {
    if (raw === undefined) {
        return fallback;
    }
    const n = Math.trunc(Number(raw));
    if (Number.isNaN(n)) {
        return 0;
    }
    if (n < 0) {
        return Math.max(len + n, 0);
    }
    return Math.min(n, len);
}

/**
 * Module-private symbol storing a snapshot Proxy's pinned `SnapshotBox` directly
 * on its empty `[]` target. Never exported and omitted by `ownKeys` /
 * `getOwnPropertyDescriptor`, keeping `target` free of WeakMap/Ephemeron GC overhead.
 */
const SNAPSHOT_BOX_SYM = Symbol("snapshotBox");

type SnapshotTarget = ObservatoryEvent[] & { [SNAPSHOT_BOX_SYM]?: SnapshotBox };

function getSnapshotBox(value: unknown): SnapshotBox | undefined {
    return typeof value === "object" && value !== null
        ? (value as SnapshotTarget)[SNAPSHOT_BOX_SYM]
        : undefined;
}

function snapshotSlice(this: unknown, start?: number, end?: number): ObservatoryEvent[] {
    const box = getSnapshotBox(this);
    if (box === undefined) {
        return Array.prototype.slice.call(this, start, end) as ObservatoryEvent[];
    }
    const len = box.len;
    const s = normalizeSliceIndex(start, len, 0);
    const e = normalizeSliceIndex(end, len, len);
    return s >= e ? [] : box.backing.slice(s, e);
}

function snapshotIterator(this: unknown): IterableIterator<ObservatoryEvent> {
    const box = getSnapshotBox(this);
    if (box === undefined) {
        return Array.prototype[Symbol.iterator].call(this) as IterableIterator<ObservatoryEvent>;
    }
    const backing = box.backing;
    const len = box.len;
    let i = 0;
    const iter: IterableIterator<ObservatoryEvent> = {
        next(): IteratorResult<ObservatoryEvent> {
            if (i < len) {
                const value = backing[i]!;
                i += 1;
                return { value, done: false };
            }
            return { value: undefined, done: true };
        },
        [Symbol.iterator](): IterableIterator<ObservatoryEvent> {
            return iter;
        },
    };
    return iter;
}

const SNAPSHOT_PROXY_HANDLER: ProxyHandler<SnapshotTarget> = {
    get(target, prop, receiver) {
        if (prop === SNAPSHOT_BOX_SYM) {
            // Exact Proxy identity only: rejects Object.create(snap),
            // Object.setPrototypeOf([ev], snap), and new Proxy(snap, {}).
            const box = target[SNAPSHOT_BOX_SYM];
            return box !== undefined && receiver === box.proxy ? box : undefined;
        }
        const box = target[SNAPSHOT_BOX_SYM]!;
        if (prop === "length") {
            return box.len;
        }
        if (prop === Symbol.iterator) {
            return snapshotIterator;
        }
        if (prop === "slice") {
            return snapshotSlice;
        }
        if (typeof prop === "string") {
            const idx = parseArrayIndex(prop);
            if (idx >= 0) {
                return idx < box.len ? box.backing[idx] : undefined;
            }
        }
        return Reflect.get(target, prop, receiver);
    },
    has(target, prop) {
        if (prop === SNAPSHOT_BOX_SYM) {
            return false;
        }
        if (typeof prop === "string") {
            const idx = parseArrayIndex(prop);
            if (idx >= 0) {
                return idx < target[SNAPSHOT_BOX_SYM]!.len;
            }
        }
        return Reflect.has(target, prop);
    },
    getOwnPropertyDescriptor(target, prop) {
        if (prop === SNAPSHOT_BOX_SYM) {
            return undefined;
        }
        if (prop === "length") {
            return { value: target[SNAPSHOT_BOX_SYM]!.len, writable: true, enumerable: false, configurable: false };
        }
        if (typeof prop === "string") {
            const idx = parseArrayIndex(prop);
            if (idx >= 0) {
                const box = target[SNAPSHOT_BOX_SYM]!;
                if (idx >= box.len) {
                    return undefined;
                }
                return { value: box.backing[idx], writable: true, enumerable: true, configurable: true };
            }
        }
        return Reflect.getOwnPropertyDescriptor(target, prop);
    },
    ownKeys(target) {
        const len = target[SNAPSHOT_BOX_SYM]!.len;
        const keys = new Array<string>(len + 1);
        for (let i = 0; i < len; i += 1) {
            keys[i] = String(i);
        }
        keys[len] = "length";
        return keys;
    },
    set() {
        return false;
    },
    deleteProperty() {
        return false;
    },
    defineProperty() {
        return false;
    },
    setPrototypeOf() {
        return false;
    },
    preventExtensions() {
        return false;
    },
};

/**
 * @internal
 * Read-only backing view of a `SessionStore` snapshot Proxy, preserving its pinned `len`.
 * Callers MUST treat `backing` as immutable and never read at or past `len`.
 * Returns `null` for non-snapshot arrays.
 */
export function snapshotBacking(events: readonly ObservatoryEvent[]): { backing: readonly ObservatoryEvent[]; len: number } | null {
    const box = getSnapshotBox(events);
    if (box === undefined) {
        return null;
    }
    return { backing: box.backing, len: box.len };
}

/**
 * Creates an immutable `Array.isArray === true` read-only view over `box.backing[0 .. box.len - 1]`.
 *
 * ES Proxy invariants (ECMA-262 §10.5.5): the Proxy target is an empty, extensible `[]`
 * whose own `length` is writable and non-configurable and which has no numeric own properties.
 * That allows `get("length")` and `getOwnPropertyDescriptor("length")` to report a fixed
 * snapshot `len` (with `writable: true, configurable: false` as required by the invariant,
 * while `set`/`defineProperty` traps still reject mutation), and allows virtual numeric
 * indices `[0 .. len - 1]` to be exposed without ever contradicting a real array's length.
 * All mutating traps return `false` (throwing `TypeError` in strict mode).
 * Uses module-level `SNAPSHOT_PROXY_HANDLER`, shared `snapshotSlice`/`snapshotIterator`
 * functions, and a private configurable `SNAPSHOT_BOX_SYM` slot (hidden from `ownKeys` and
 * `getOwnPropertyDescriptor`) so detaching a snapshot allocates zero closures and zero
 * WeakMap entries.
 *
 * Retention note: snapshots share the store's append-only `backing` array across pure
 * in-order appends until a tail merge, retention drop, or `reset()`. In live mode,
 * `maxLiveEvents` / `maxLiveBytes` bounds each backing array to one retention window;
 * holding an early snapshot across unbounded non-evicting growth retains that backing
 * array until the snapshot itself is dropped.
 */
function createSnapshotProxy(box: SnapshotBox): ObservatoryEvent[] {
    const target: SnapshotTarget = [];
    target[SNAPSHOT_BOX_SYM] = box;
    const proxy = new Proxy(target, SNAPSHOT_PROXY_HANDLER);
    box.proxy = proxy;
    return proxy;
}

/** Maximum recursion depth when defensively cloning/freezing ingested event records. */
const MAX_INGEST_CLONE_DEPTH = Math.max(MAX_ATTRIBUTE_DEPTH, 16) + 16;

function isPlainRecord(value: object): value is Record<string, unknown> {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function validateOwnDataKeys(value: object, skipArrayLength: boolean): string[] {
    if (Object.getOwnPropertySymbols(value).length > 0) {
        throw new TypeError("Event payload contains a symbol property");
    }
    const names = Object.getOwnPropertyNames(value);
    const enumerableKeys: string[] = [];
    for (let i = 0; i < names.length; i += 1) {
        const k = names[i]!;
        if (skipArrayLength && k === "length") {
            continue;
        }
        const desc = Object.getOwnPropertyDescriptor(value, k);
        if (desc === undefined) {
            continue;
        }
        if (desc.get !== undefined || desc.set !== undefined) {
            throw new TypeError(`Event payload contains an accessor property "${k}"`);
        }
        if (desc.enumerable) {
            enumerableKeys.push(k);
        }
    }
    return enumerableKeys;
}

/**
 * Bounded canonical storage for repeated immutable primitive values. Each event
 * still owns its own cloned records and arrays. Sharing equal string primitives
 * preserves Object.is, descriptors and JSON values while avoiding duplicate
 * decoded request, producer and attribute strings across adjacent events.
 */
class IngestStringPool {
    private readonly values = new Map<string, string>();

    intern(value: string): string {
        if (value.length === 0 || value.length > 128) {
            return value;
        }
        const previous = this.values.get(value);
        if (previous !== undefined) {
            return previous;
        }
        if (this.values.size === 1024) {
            this.values.clear();
        }
        this.values.set(value, value);
        return value;
    }
}

const SEEN_SHARDS = 32;
const SEEN_SHARD_MASK = SEEN_SHARDS - 1;

function seenShardIndex(id: string): number {
    const len = id.length;
    let h = Math.imul(len, 0x9e3779b1) | 0;
    if (len > 0) {
        // Mix head, middle, and tail characters so IDs sharing a fixed suffix distribute evenly.
        const headEnd = len < 4 ? len : 4;
        for (let i = 0; i < headEnd; i += 1) {
            h = (Math.imul(h, 31) + id.charCodeAt(i)) | 0;
        }
        const mid = len >>> 1;
        h = (Math.imul(h, 31) + id.charCodeAt(mid)) | 0;
        const tailStart = len > 4 ? len - 4 : 0;
        for (let i = tailStart; i < len; i += 1) {
            h = (Math.imul(h, 31) + id.charCodeAt(i)) | 0;
        }
    }
    return h & SEEN_SHARD_MASK;
}

/** Sharded `Set<string>` avoiding a single multi-megabyte V8 `OrderedHashSet` resize spike at 200k+ IDs. */
class ShardedIdSet {
    private readonly buckets: Set<string>[] = Array.from({ length: SEEN_SHARDS }, () => new Set<string>());

    has(id: string): boolean {
        return this.buckets[seenShardIndex(id)]!.has(id);
    }

    add(id: string): void {
        this.buckets[seenShardIndex(id)]!.add(id);
    }

    delete(id: string): void {
        this.buckets[seenShardIndex(id)]!.delete(id);
    }
}

/** Growable compact `Uint32Array` storing per-event byte estimates without boxed JS array slots. */
class EventSizeVector {
    private data: Uint32Array;
    length = 0;

    constructor(initialCap = 64) {
        this.data = new Uint32Array(Math.max(16, initialCap));
    }

    private ensureCapacity(minCap: number): void {
        if (this.data.length >= minCap) {
            return;
        }
        let cap = this.data.length;
        while (cap < minCap) {
            cap *= 2;
        }
        const next = new Uint32Array(cap);
        if (this.length > 0) {
            next.set(this.data.subarray(0, this.length));
        }
        this.data = next;
    }

    at(index: number): number {
        return this.data[index]!;
    }

    push(value: number): void {
        this.ensureCapacity(this.length + 1);
        this.data[this.length++] = value >= 0xffffffff ? 0xffffffff : value <= 0 ? 0 : value;
    }

    shiftFront(count: number): void {
        if (count <= 0) {
            return;
        }
        if (count >= this.length) {
            this.length = 0;
            return;
        }
        this.data.copyWithin(0, count, this.length);
        this.length -= count;
    }

    spliceTail(from: number): Uint32Array {
        const tail = this.data.slice(from, this.length);
        this.length = from;
        return tail;
    }
}

/**
 * Unforgeable marker set of plain-JSON objects and arrays deep-frozen by
 * `SessionStore.append()`. Capped per store to avoid tens of MiB of V8
 * `EphemeronHashTable` overhead on 200k-event traces; untracked objects
 * conservatively return `false`.
 */
const MAX_STORE_FROZEN_TRACKED_EVENTS = 2048;
const storeFrozenJson = new WeakSet<object>();

/** Returns true iff `value` is a tracked pure-JSON object/array deep-frozen by `SessionStore`. */
export function isStoreFrozenJson(value: unknown): boolean {
    return value !== null && typeof value === "object" && storeFrozenJson.has(value);
}

function cloneAndFreezeValue<T>(
    value: T, depth: number, seen: WeakMap<object, unknown>, ancestors: WeakSet<object>, strings: IngestStringPool, trackFrozen: boolean,
): T {
    if (typeof value === "string") {
        return strings.intern(value) as T;
    }
    if (value === null || value === undefined || typeof value === "boolean" || typeof value === "number") {
        // Non-finite numbers (NaN, ±Infinity, -0) are immutable primitives exercised by
        // existing Object.is differential suites; OBS-F01 export snapshots still reject them.
        return value;
    }
    if (typeof value !== "object") {
        throw new TypeError(`Event payload contains unsupported non-JSON value (${typeof value})`);
    }
    if (ancestors.has(value)) {
        throw new TypeError("Event payload contains a circular reference");
    }
    const existing = seen.get(value);
    if (existing !== undefined) {
        return existing as T;
    }
    if (depth > MAX_INGEST_CLONE_DEPTH) {
        // Never freeze or retain the caller's live mutable reference beyond the depth cap.
        const cap = Object.freeze(Array.isArray(value) ? [] : Object.create(null));
        if (trackFrozen) {
            storeFrozenJson.add(cap);
        }
        return cap as T;
    }
    if (Array.isArray(value)) {
        const len = value.length;
        validateOwnDataKeys(value, true);
        const copy = new Array<unknown>(len);
        seen.set(value, copy);
        ancestors.add(value);
        try {
            for (let i = 0; i < len; i += 1) {
                const desc = Object.getOwnPropertyDescriptor(value, String(i));
                if (desc !== undefined) {
                    if (desc.get !== undefined || desc.set !== undefined) {
                        throw new TypeError(`Event payload contains an accessor property at index ${i}`);
                    }
                    copy[i] = cloneAndFreezeValue(desc.value, depth + 1, seen, ancestors, strings, trackFrozen);
                }
            }
            Object.freeze(copy);
            if (trackFrozen) {
                storeFrozenJson.add(copy);
            }
            return copy as T;
        } finally {
            ancestors.delete(value);
        }
    }
    if (isPlainRecord(value)) {
        const proto = Object.getPrototypeOf(value);
        const keys = validateOwnDataKeys(value, false);
        const copy: Record<string, unknown> = proto === null ? Object.create(null) : {};
        seen.set(value, copy);
        ancestors.add(value);
        try {
            for (let i = 0; i < keys.length; i += 1) {
                const k = keys[i]!;
                const desc = Object.getOwnPropertyDescriptor(value, k);
                if (desc === undefined) {
                    continue;
                }
                if (desc.get !== undefined || desc.set !== undefined) {
                    throw new TypeError(`Event payload contains an accessor property "${k}"`);
                }
                const cloned = cloneAndFreezeValue(desc.value, depth + 1, seen, ancestors, strings, trackFrozen);
                Object.defineProperty(copy, k, {
                    value: cloned,
                    enumerable: true,
                    configurable: true,
                    writable: true,
                });
            }
            Object.freeze(copy);
            if (trackFrozen) {
                storeFrozenJson.add(copy);
            }
            return copy as T;
        } finally {
            ancestors.delete(value);
        }
    }
    const ctor = value.constructor?.name ?? "non-plain object";
    throw new TypeError(`Event payload contains unsupported non-JSON object (${ctor})`);
}

/**
 * Defensively validates, deep-clones, and recursively freezes a pure-JSON event
 * record at ingestion so post-`append()` mutations to caller objects cannot alter
 * stored history or poison incremental bookmark caches (OBS-01, OBS-F02, OBS-F03).
 */
function cloneAndFreezeEvent(event: ObservatoryEvent, strings: IngestStringPool, trackFrozen: boolean): ObservatoryEvent {
    if (event === null || typeof event !== "object" || Array.isArray(event)) {
        throw new TypeError("Event must be a plain JSON object");
    }
    return cloneAndFreezeValue(event, 0, new WeakMap<object, unknown>(), new WeakSet<object>(), strings, trackFrozen);
}

/**
 * Holds the events of the currently viewed session (from a fixture, a
 * recording file or a live connection) in replay order.
 *
 * append() is incremental: new events are deduplicated against a persistent
 * id set, sorted among themselves and merged into the ordered history (an
 * in-order batch is a plain append), and sequence gaps are tracked per
 * stream as events arrive. The history is never re-sorted as a whole.
 *
 * Storage and cost. The history is one append-only backing array owned by the
 * store. On pure in-order appends with no retention drop, append() pushes onto
 * the backing array in O(|batch|) time without cloning the history — even when
 * consumers hold older snapshots. `events` hands out a lightweight immutable
 * array snapshot view pinned to the current length; its identity changes
 * exactly when the history changes. Out-of-order merges and retention drops
 * copy-on-write to a fresh backing array only when a snapshot shares the old
 * backing (one copy per non-pure mutation while pinned). `version` counts
 * changes without creating a snapshot, and every change is reported through
 * replay/lookup.ts with the prefix it left alone.
 *
 * Ownership: the store owns its backing history, per-event sizes, and deeply
 * cloned/frozen event records; caller mutations after append() cannot affect
 * stored history or cached indexes. Main thread only.
 */
export class SessionStore {
    source: SourceKind = "none";
    sourceLabel = "";
    manifest: RecordingManifest | null = null;
    rejected: RejectedLine[] = [];
    /** Every rejected line, including those not kept in `rejected`. */
    rejectedCount = 0;
    duplicates = 0;
    /**
     * Live events not kept because of the retention limit: the oldest events
     * evicted, plus late arrivals older than what is still retained.
     */
    droppedByRetention = 0;
    /** Present when a loaded recording/fixture was truncated to stay within memory budgets. */
    truncatedRecording: RecordingTruncation | null = null;
    readonly maxLiveEvents: number;
    readonly maxLiveBytes: number;
    readonly maxRecordingEvents: number;
    readonly maxRecordingBytes: number;
    /** The history backing array, in replay order. Pure appends only write past any pinned snapshot's length. */
    private items: ObservatoryEvent[] = [];
    /** True once the latest snapshot (`current`) was handed out by `events`. */
    private shared = false;
    /** True once any handed-out snapshot references the current `items` backing array. */
    private backingShared = false;
    /** Current snapshot Proxy (always matches `onPrefixExtended` identities; updated in place while unshared). */
    private current: ObservatoryEvent[];
    private currentBox: SnapshotBox;
    private changes = 0;
    private resets = 0;
    private copies = 0;
    private detaches = 0;
    private eventSizes = new EventSizeVector();
    private retainedBytesCount = 0;
    private seen = new ShardedIdSet();
    private trackedFrozenEvents = 0;
    private strings = new IngestStringPool();
    private streams = new Map<string, StreamSequences>();
    private sequenceKey = createSequenceKeys();
    private scratchFresh: ObservatoryEvent[] = [];
    private scratchSizes: number[] = [];
    private inAppend = false;
    private gapsCache: SequenceGap[] | null = [];
    /** True when `streams` must be rebuilt lazily in O(N log N) on the next `gaps` read. */
    private gapsDirty = false;
    /**
     * Per producer stream, the ordering key of its last event evicted by
     * retention, least recently evicted first. Per stream, not global:
     * `mono_ns` is each host's own monotonic clock, so one producer's clock
     * says nothing about another's events.
     */
    private evictedUpTo = new Map<string, EvictionWatermark>();
    /** null: unknown, recomputed from the history on the next read. */
    private syntheticKnown: boolean | null = false;
    private capturePolicyKnown: string | null = "unspecified";

    constructor(options: SessionStoreOptions = {}) {
        this.maxLiveEvents = Math.max(1, Math.floor(options.maxLiveEvents ?? DEFAULT_MAX_LIVE_EVENTS));
        this.maxLiveBytes = Math.max(1, Math.floor(options.maxLiveBytes ?? DEFAULT_MAX_LIVE_BYTES));
        this.maxRecordingEvents = Math.max(1, Math.floor(options.maxRecordingEvents ?? MAX_RECORDING_EVENTS));
        this.maxRecordingBytes = Math.max(1, Math.floor(options.maxRecordingBytes ?? MAX_RECORDING_HEAP_BYTES));
        this.currentBox = { backing: this.items, len: 0, proxy: null };
        this.current = createSnapshotProxy(this.currentBox);
        markOrdered(this.current);
    }

    /**
     * The history in replay order, as an immutable snapshot: the array a
     * caller gets is never changed afterwards (pure appends never mutate its
     * pinned prefix/length; tail merges and retention drops copy the backing
     * array before mutating), and its identity changes exactly when the
     * history does. Code that only needs the size or a change stamp should
     * read `eventCount` / `version`, which do not pin a snapshot.
     */
    get events(): ObservatoryEvent[] {
        this.shared = true;
        this.backingShared = true;
        return this.current;
    }

    /** Number of retained events (same as `events.length`, without taking a snapshot). */
    get eventCount(): number {
        return this.items.length;
    }

    /** Increases on every history change (append, retention drop, reset). */
    get version(): number {
        return this.changes;
    }

    /**
     * Times the backing history array was actually copied because a snapshot
     * was held across a non-pure change (out-of-order merge or retention drop).
     * Pure in-order appends with no retention drop never copy the backing array.
     */
    get historyCopies(): number {
        return this.copies;
    }

    /**
     * Times a new snapshot view identity was detached because a previous
     * snapshot was held: at most one per read-then-change cycle, never one
     * per unread batch.
     */
    get snapshotDetaches(): number {
        return this.detaches;
    }

    /** Increases on every reset(): a different session, not more of the same one. */
    get generation(): number {
        return this.resets;
    }

    /** Estimated JS heap bytes retained by `events`. */
    get retainedBytes(): number {
        return this.retainedBytesCount;
    }

    reset(
        source: SourceKind,
        label: string,
        manifest: RecordingManifest | null = null,
        truncated: RecordingTruncation | null = null,
    ): void {
        this.source = source;
        this.sourceLabel = label;
        this.manifest = manifest;
        this.truncatedRecording = truncated;
        this.rejected = [];
        this.rejectedCount = 0;
        this.items = [];
        this.shared = false;
        this.backingShared = false;
        this.currentBox = { backing: this.items, len: 0, proxy: null };
        this.current = createSnapshotProxy(this.currentBox);
        this.changes += 1;
        this.resets += 1;
        this.eventSizes = new EventSizeVector();
        this.retainedBytesCount = 0;
        markOrdered(this.current);
        this.duplicates = 0;
        this.droppedByRetention = 0;
        this.seen = new ShardedIdSet();
        this.trackedFrozenEvents = 0;
        this.strings = new IngestStringPool();
        this.streams = new Map();
        this.sequenceKey = createSequenceKeys();
        this.scratchFresh.length = 0;
        this.scratchSizes.length = 0;
        this.gapsCache = [];
        this.gapsDirty = false;
        this.evictedUpTo = new Map();
        this.syntheticKnown = false;
        this.capturePolicyKnown = "unspecified";
        notifySessionReset();
    }

    /**
     * Highest sequence number per currently retained stream key.
     * Rebuilds lazily from retained items if retention eviction invalidated the
     * incremental map, so cardinality stays bounded by currently retained streams.
     */
    retainedSequenceHighs(): Map<string, number> {
        if (this.gapsDirty) {
            this.rebuildStreamsFromItems();
        }
        const highs = new Map<string, number>();
        for (const [key, s] of this.streams) {
            highs.set(key, s.max);
        }
        return highs;
    }

    /** Per-stream sequence gaps among retained events (all events for files). */
    get gaps(): SequenceGap[] {
        if (this.gapsCache === null) {
            if (this.gapsDirty) {
                this.rebuildStreamsFromItems();
            }
            const gaps: SequenceGap[] = [];
            for (const [stream, s] of this.streams) {
                for (const g of s.gaps) {
                    gaps.push({ stream, from: g.from, to: g.to });
                }
            }
            this.gapsCache = gaps;
        }
        return this.gapsCache;
    }

    /**
     * True when a stream has more gaps than MAX_SEQUENCE_GAPS_PER_STREAM among the retained events, so `gaps`
     * holds only the first of them and a count made from it is a lower bound.
     */
    get gapsTruncated(): boolean {
        // Reading `gaps` first rebuilds the per-stream state when it is stale.
        void this.gaps;
        for (const s of this.streams.values()) {
            if (s.truncated) {
                return true;
            }
        }
        return false;
    }

    append(events: readonly ObservatoryEvent[]): void {
        const previous = this.items;
        const previousLength = previous.length;
        const useScratch = previousLength > 0 && !this.inAppend;
        if (useScratch) {
            this.inAppend = true;
        }
        let fresh: ObservatoryEvent[] = useScratch ? this.scratchFresh : [];
        let freshSizes: number[] = useScratch ? this.scratchSizes : [];
        let freshBytes = 0;
        let freshPolicy = false;
        let drop: number;
        let at: number;
        try {
            if (useScratch) {
                fresh.length = 0;
                freshSizes.length = 0;
            }
            const enforceRecordingBudget = this.source === "file" || this.source === "fixture";
            // Stream keys are only needed once retention has evicted something.
            const watermarkKeys = this.evictedUpTo.size > 0 ? createIdentityKeys() : null;
            // Buffer per-batch counters so a rejected non-JSON event leaves zero mutated store state (OBS-F02).
            const batchSeen = new Set<string>();
            let batchDuplicates = 0;
            let batchDropped = 0;
            let batchTruncated: RecordingTruncation | null = null;
            let batchSynthetic = false;
            // A loop, not push(...events): spreading overflows the call stack for
            // very large recordings (~120k+ items in Chromium).
            for (let idx = 0; idx < events.length; idx += 1) {
                const trackFrozen = this.trackedFrozenEvents + fresh.length < MAX_STORE_FROZEN_TRACKED_EVENTS;
                const owned = cloneAndFreezeEvent(events[idx]!, this.strings, trackFrozen);
                if (this.seen.has(owned.event_id) || batchSeen.has(owned.event_id)) {
                    batchDuplicates += 1;
                    continue;
                }
                if (watermarkKeys !== null) {
                    const mark = this.evictedUpTo.get(watermarkKeys.stream(owned));
                    if (mark !== undefined && compareEvents(owned, mark as ObservatoryEvent) <= 0) {
                        // At or before what retention already dropped from this
                        // producer: keeping it would reopen history that was
                        // already dropped from the view.
                        batchDropped += 1;
                        continue;
                    }
                }
                const size = estimateEventBytes(owned);
                if (enforceRecordingBudget) {
                    const countNow = previousLength + fresh.length;
                    const bytesNow = this.retainedBytesCount + freshBytes;
                    if (countNow >= this.maxRecordingEvents) {
                        batchTruncated =
                            this.truncatedRecording ??
                            describeRecordingTruncation("event-limit", this.maxRecordingEvents, countNow, bytesNow);
                        break;
                    }
                    if (bytesNow + size > this.maxRecordingBytes) {
                        batchTruncated =
                            this.truncatedRecording ??
                            describeRecordingTruncation("heap-budget", this.maxRecordingBytes, countNow, bytesNow);
                        break;
                    }
                }
                batchSeen.add(owned.event_id);
                fresh.push(owned);
                freshSizes.push(size);
                freshBytes += size;
                if (this.syntheticKnown === false && isSyntheticProducer(owned.producer)) {
                    batchSynthetic = true;
                }
                if (!freshPolicy && declaresCapturePolicy(owned)) {
                    freshPolicy = true;
                }
            }
            this.duplicates += batchDuplicates;
            this.droppedByRetention += batchDropped;
            if (batchTruncated !== null && this.truncatedRecording === null) {
                this.truncatedRecording = batchTruncated;
            }
            for (const id of batchSeen) {
                this.seen.add(id);
            }
            if (this.trackedFrozenEvents < MAX_STORE_FROZEN_TRACKED_EVENTS) {
                this.trackedFrozenEvents = Math.min(
                    MAX_STORE_FROZEN_TRACKED_EVENTS,
                    this.trackedFrozenEvents + fresh.length,
                );
            }
            if (batchSynthetic) {
                this.syntheticKnown = true;
            }
            const freshCount = fresh.length;
            if (freshCount === 0) {
                return;
            }
            let freshOrdered = true;
            for (let k = 1; k < freshCount; k += 1) {
                if (compareEvents(fresh[k - 1]!, fresh[k]!) > 0) {
                    freshOrdered = false;
                    break;
                }
            }
            if (!freshOrdered) {
                const order = Array.from({ length: freshCount }, (_, idx) => idx);
                order.sort((a, b) => compareEvents(fresh[a]!, fresh[b]!));
                const sortedEvents: ObservatoryEvent[] = new Array<ObservatoryEvent>(freshCount);
                const sortedSizes: number[] = new Array<number>(freshCount);
                for (let k = 0; k < order.length; k += 1) {
                    const idx = order[k]!;
                    sortedEvents[k] = fresh[idx]!;
                    sortedSizes[k] = freshSizes[idx]!;
                }
                fresh = sortedEvents;
                freshSizes = sortedSizes;
            }
            const last = previous[previousLength - 1];
            // First position the batch touches: everything before it stays as it is.
            at = last === undefined || compareEvents(last, fresh[0]!) <= 0 ? previousLength : upperBound(previous, fresh[0]!);
            const totalBytes = this.retainedBytesCount + freshBytes;
            let next: ObservatoryEvent[];
            const sizes = this.eventSizes;
            if (previousLength === 0) {
                // The batch is the history: adopt the events array and copy sizes into Uint32Array.
                next = fresh;
                for (let k = 0; k < freshCount; k += 1) {
                    sizes.push(freshSizes[k]!);
                }
                drop = this.retentionDrop(sizes, totalBytes);
            } else if (at === previousLength) {
                // Pure in-order append: `[...this.eventSizes, ...freshSizes]` is already
                // in replay order, so check retention BEFORE mutating `previous`.
                drop = this.retentionDropFor(sizes, freshSizes, totalBytes);
                if (drop > 0 && this.backingShared) {
                    // In-order append that also triggers a retention drop while a snapshot
                    // shares `previous`: fork a fresh backing array before evicting.
                    next = previous.concat(fresh);
                    for (let k = 0; k < freshCount; k += 1) {
                        sizes.push(freshSizes[k]!);
                    }
                } else {
                    // Either drop === 0 (push past any pinned snapshot's frozen `len` in
                    // O(|fresh|) time with 0 copies), or backing is unshared so evicting
                    // from `previous` cannot disturb any snapshot.
                    next = previous;
                    for (let k = 0; k < freshCount; k += 1) {
                        next.push(fresh[k]!);
                        sizes.push(freshSizes[k]!);
                    }
                }
            } else {
                // Out-of-order merge (`at < previousLength`): merge into replay order FIRST
                // (forking `backing` when shared), then compute `retentionDrop` against the
                // merged replay-ordered `sizes` array so byte eviction matches replay order.
                const tail = this.backingShared ? previous.slice(at) : previous.splice(at);
                const tailSizes = sizes.spliceTail(at);
                next = this.backingShared ? previous.slice(0, at) : previous;
                let i = 0;
                let j = 0;
                while (i < tail.length && j < freshCount) {
                    if (compareEvents(tail[i]!, fresh[j]!) <= 0) {
                        next.push(tail[i]!);
                        sizes.push(tailSizes[i]!);
                        i += 1;
                    } else {
                        next.push(fresh[j]!);
                        sizes.push(freshSizes[j]!);
                        j += 1;
                    }
                }
                while (i < tail.length) {
                    next.push(tail[i]!);
                    sizes.push(tailSizes[i]!);
                    i += 1;
                }
                while (j < freshCount) {
                    next.push(fresh[j]!);
                    sizes.push(freshSizes[j]!);
                    j += 1;
                }
                drop = this.retentionDrop(sizes, totalBytes);
            }
            const backingCopied = next !== previous;
            if (backingCopied) {
                // Backing array replaced; mark ordered and count real O(N) copies.
                markOrdered(next);
                if (previousLength > 0) {
                    this.copies += 1;
                }
            }
            // `next` is the store's backing array from here on.
            this.items = next;
            if (backingCopied) {
                this.backingShared = false;
            }
            this.changes += 1;
            if (drop > 0) {
                this.retainedBytesCount = this.evict(next, sizes, totalBytes, drop);
                // Live sequence history must follow the retained window, including
                // streams whose last event was evicted. Defer the rebuild to `get gaps()`
                // in O(N log N) sorted order instead of replaying trackSequence in mono_ns order.
                this.markGapsDirty();
                // What was evicted may have been the only synthetic or policy event.
                if (this.syntheticKnown === true) {
                    this.syntheticKnown = null;
                }
                this.capturePolicyKnown = null;
            } else {
                this.retainedBytesCount = totalBytes;
                if (!this.gapsDirty) {
                    const sequenceKey = this.sequenceKey;
                    for (let k = 0; k < freshCount; k += 1) {
                        const e = fresh[k]!;
                        this.trackSequence(e, sequenceKey(e));
                        if (this.gapsDirty) {
                            break;
                        }
                    }
                }
                if (freshPolicy) {
                    this.capturePolicyKnown = null;
                }
            }
        } finally {
            if (useScratch) {
                this.scratchFresh.length = 0;
                this.scratchSizes.length = 0;
                this.inAppend = false;
            }
        }
        const next = this.items;
        // Publish the snapshot identity matching `store.events` consistently from
        // the very first append (no raw-array-to-Proxy identity discontinuity):
        // - When `current` is pinned (`shared === true`), detach a new O(1) Proxy view.
        // - When `current` is unpinned (`shared === false`), update its box in place so
        //   listeners observe `previous === next`.
        let notifyPrev: ObservatoryEvent[];
        let notifyNext: ObservatoryEvent[];
        if (this.shared) {
            notifyPrev = this.current;
            const nextBox: SnapshotBox = { backing: next, len: next.length, proxy: null };
            const nextSnap = createSnapshotProxy(nextBox);
            markOrdered(nextSnap);
            this.current = nextSnap;
            this.currentBox = nextBox;
            this.shared = false;
            this.detaches += 1;
            notifyNext = nextSnap;
        } else {
            this.currentBox.backing = next;
            this.currentBox.len = next.length;
            notifyPrev = this.current;
            notifyNext = this.current;
        }
        // Tell incremental indexes what survived: they extend past an in-order
        // batch, rewind to `stable` for a merged one and rebase after a drop.
        // A drop that reaches past the unchanged prefix (drop > at) leaves
        // nothing stable; `dropped` then counts the prefix only (HistoryChange).
        const dropped = Math.min(drop, at);
        notifyPrefixExtended(notifyPrev, notifyNext, { previousLength, dropped, stable: at - dropped });
    }

    addRejected(lines: readonly RejectedLine[], totalCount?: number): void {
        const live = this.source === "live";
        // Every source keeps the first N lines; rejectedCount still counts all of them.
        const cap = MAX_LIVE_REJECTED_KEPT;
        for (const line of lines) {
            this.rejectedCount += 1;
            if (this.rejected.length < cap) {
                this.rejected.push(live ? boundRejectedLine(line) : line);
            }
        }
        if (totalCount !== undefined && totalCount > lines.length) {
            this.rejectedCount += totalCount - lines.length;
        }
    }

    /** Viewer warning for schema-rejected lines (with `N more not shown` when capped), else null. */
    get rejectedNotice(): string | null {
        return describeRejectedNotice(this.rejected, this.rejectedCount);
    }

    /** Viewer warning while live retention has dropped events, else null. */
    get retentionNotice(): string | null {
        if (this.droppedByRetention === 0) {
            return null;
        }
        return `${this.droppedByRetention} older live event(s) dropped to stay within ${this.maxLiveEvents} retained events (${formatByteBudget(this.maxLiveBytes)}): metrics, diagnostics and a saved recording cover only the retained events`;
    }

    /** Viewer warning when a loaded recording stopped early due to event or heap limits, else null. */
    get partialRecordingNotice(): string | null {
        return this.truncatedRecording?.message ?? null;
    }

    get synthetic(): boolean {
        if (this.manifest?.synthetic === true) {
            return true;
        }
        // The viewer asks on every render: kept per batch, rescanned only
        // after retention evicted events while a synthetic one was retained.
        this.syntheticKnown ??= this.items.some((e) => isSyntheticProducer(e.producer));
        return this.syntheticKnown;
    }

    /**
     * Per-request lifecycle snapshots over the retained events (keyed per
     * `(producer stream, request_id)` and terminal-restart generation so
     * cancelled and back-to-back active requests never blur together).
     */
    get requestLifecycles(): readonly RequestLifecycle[] {
        return deriveRequestLifecycles(this.events);
    }

    /** Currently active (non-terminal) requests in the retained window. */
    get activeRequests(): RequestLifecycle[] {
        return this.requestLifecycles.filter((r) => r.status === "active");
    }

    /** Requests terminated via `request.cancelled` in the retained window. */
    get cancelledRequests(): RequestLifecycle[] {
        return this.requestLifecycles.filter((r) => r.cancelled);
    }

    /**
     * Text capture policy declared at session start, if any
     * (`session.started` or Sonder-Inference's `session.created`).
     */
    get capturePolicy(): string {
        // The header shows it on every render: rescanned only after a batch
        // that declared a policy, or after retention evicted events.
        this.capturePolicyKnown ??= capturePolicyOf(this.items);
        return this.capturePolicyKnown;
    }

    /** Live sessions only: how many oldest events to evict over a merged replay-ordered `sizes` array. */
    private retentionDrop(nextSizes: EventSizeVector, totalBytes: number): number {
        if (this.source !== "live") {
            return 0;
        }
        const total = nextSizes.length;
        let drop = 0;
        if (total > this.maxLiveEvents) {
            drop = total - Math.max(1, Math.floor(this.maxLiveEvents * 0.9));
        }
        if (totalBytes > this.maxLiveBytes) {
            const targetBytes = Math.max(1, Math.floor(this.maxLiveBytes * 0.9));
            let remaining = totalBytes;
            let k = 0;
            while (k < total && (remaining > this.maxLiveBytes || (k < total - 1 && remaining > targetBytes))) {
                remaining -= nextSizes.at(k);
                k += 1;
            }
            if (k > drop) {
                drop = k;
            }
        }
        return drop;
    }

    /**
     * Live sessions only: same calculation as `retentionDrop` for a pure in-order append
     * (`at === previousLength`), where `[...prevSizes, ...freshSizes]` is already in replay order.
     */
    private retentionDropFor(prevSizes: EventSizeVector, freshSizes: readonly number[], totalBytes: number): number {
        if (this.source !== "live") {
            return 0;
        }
        const prevLen = prevSizes.length;
        const total = prevLen + freshSizes.length;
        let drop = 0;
        if (total > this.maxLiveEvents) {
            drop = total - Math.max(1, Math.floor(this.maxLiveEvents * 0.9));
        }
        if (totalBytes > this.maxLiveBytes) {
            const targetBytes = Math.max(1, Math.floor(this.maxLiveBytes * 0.9));
            let remaining = totalBytes;
            let k = 0;
            while (k < total && (remaining > this.maxLiveBytes || (k < total - 1 && remaining > targetBytes))) {
                remaining -= k < prevLen ? prevSizes.at(k) : freshSizes[k - prevLen]!;
                k += 1;
            }
            if (k > drop) {
                drop = k;
            }
        }
        return drop;
    }

    /**
     * Removes the `drop` oldest of `events` in place (the store's own array,
     * never a snapshot a view holds), records them as dropped by retention and
     * returns the retained byte estimate.
     */
    private evict(events: ObservatoryEvent[], sizes: EventSizeVector, totalBytes: number, drop: number): number {
        let removedBytes = 0;
        const keys = createIdentityKeys();
        for (let k = 0; k < drop; k += 1) {
            const e = events[k]!;
            this.seen.delete(e.event_id);
            removedBytes += sizes.at(k);
            // Replay order within a stream: the last one evicted is its watermark.
            const stream = keys.stream(e);
            this.evictedUpTo.delete(stream);
            this.evictedUpTo.set(stream, { mono_ns: e.mono_ns, sequence: e.sequence, event_id: e.event_id });
        }
        for (const stream of this.evictedUpTo.keys()) {
            if (this.evictedUpTo.size <= MAX_EVICTION_WATERMARKS) {
                break;
            }
            this.evictedUpTo.delete(stream);
        }
        events.splice(0, drop);
        sizes.shiftFront(drop);
        this.droppedByRetention += drop;
        return Math.max(0, totalBytes - removedBytes);
    }

    private markGapsDirty(): void {
        this.streams = new Map();
        this.sequenceKey = createSequenceKeys();
        this.gapsCache = null;
        this.gapsDirty = true;
    }

    /** Recomputes per-stream sequence gaps from `this.items` in O(N log N) time, capped per stream. */
    private rebuildStreamsFromItems(): void {
        const byStream = new Map<string, number[]>();
        const sequenceKey = createSequenceKeys();
        this.sequenceKey = sequenceKey;
        for (let i = 0; i < this.items.length; i += 1) {
            const e = this.items[i]!;
            const key = sequenceKey(e);
            const seqs = byStream.get(key);
            if (seqs === undefined) {
                byStream.set(key, [e.sequence]);
            } else {
                seqs.push(e.sequence);
            }
        }
        const streams = new Map<string, StreamSequences>();
        for (const [key, seqs] of byStream) {
            seqs.sort((a, b) => a - b);
            const gaps: { from: number; to: number }[] = [];
            let truncated = false;
            let prev = seqs[0]!;
            const min = prev;
            for (let i = 1; i < seqs.length; i += 1) {
                const cur = seqs[i]!;
                if (cur > prev + 1) {
                    if (gaps.length < MAX_SEQUENCE_GAPS_PER_STREAM) {
                        gaps.push({ from: prev + 1, to: cur - 1 });
                    } else {
                        truncated = true;
                    }
                }
                prev = cur;
            }
            streams.set(key, { min, max: prev, gaps, truncated });
        }
        this.streams = streams;
        this.gapsDirty = false;
    }

    /**
     * Same result as findSequenceGaps over the retained events (up to
     * MAX_SEQUENCE_GAPS_PER_STREAM per stream), kept incrementally on the fast
     * path and rebuilt in O(N log N) if front/interior array shifts would grow large.
     * `key` is the event's sequenceStreamKey.
     */
    private trackSequence(e: ObservatoryEvent, key: string): void {
        if (this.gapsDirty) {
            return;
        }
        const seq = e.sequence;
        const s = this.streams.get(key);
        if (s === undefined) {
            this.streams.set(key, { min: seq, max: seq, gaps: [], truncated: false });
            return;
        }
        if (seq > s.max) {
            if (seq > s.max + 1) {
                if (s.gaps.length < MAX_SEQUENCE_GAPS_PER_STREAM) {
                    s.gaps.push({ from: s.max + 1, to: seq - 1 });
                } else {
                    s.truncated = true;
                }
                this.gapsCache = null;
            }
            s.max = seq;
        } else if (seq < s.min) {
            if (seq < s.min - 1) {
                if (s.gaps.length >= INLINE_GAP_SHIFT_LIMIT) {
                    this.markGapsDirty();
                    return;
                }
                s.gaps.unshift({ from: seq + 1, to: s.min - 1 });
                this.gapsCache = null;
            }
            s.min = seq;
        } else {
            if (s.truncated) {
                this.markGapsDirty();
                return;
            }
            // Binary search: the last gap starting at or before seq.
            let lo = 0;
            let hi = s.gaps.length;
            while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                if (s.gaps[mid]!.from <= seq) {
                    lo = mid + 1;
                } else {
                    hi = mid;
                }
            }
            const i = lo - 1;
            const g = i >= 0 ? s.gaps[i]! : undefined;
            if (g === undefined || seq > g.to) {
                return; // already seen
            }
            const parts: { from: number; to: number }[] = [];
            if (g.from < seq) {
                parts.push({ from: g.from, to: seq - 1 });
            }
            if (seq < g.to) {
                parts.push({ from: seq + 1, to: g.to });
            }
            if (parts.length === 1) {
                s.gaps[i] = parts[0]!;
                this.gapsCache = null;
                return;
            }
            if (s.gaps.length >= INLINE_GAP_SHIFT_LIMIT) {
                this.markGapsDirty();
                return;
            }
            s.gaps.splice(i, 1, ...parts);
            this.gapsCache = null;
        }
    }
}
