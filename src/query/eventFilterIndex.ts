/**
 * Store-bookmark incremental event filter, virtual-window, and export index.
 *
 * - 2,048-event pages (64 x 32-bit words) with per-class bitsets for all 9
 *   `EventClass` categories + ALL, cumulative prefix counts, and 64-event
 *   min/max `mono_ns` block directories.
 * - 64-bit UTF-16 trigram signatures (`2 x Uint32` per event) + optional
 *   transposed 1,024-bucket directory, exact Latin-1 unit masks, bounded
 *   64-pair non-ASCII exact pair masks, and interned `event_type` /
 *   `producer.name` / `run_id` postings (Roaring-style `Uint16Array` ->
 *   `Uint32Array[64]` containers).
 * - Guarantees 0 false positives and 0 false negatives across `< 3`-char,
 *   multi-token, whitespace, and Unicode queries by verifying candidates
 *   against the canonical `eventSearchText(ev)` projection.
 * - Follows `SessionStore` pure-extension bookmarks via `onPrefixExtended` +
 *   `snapshotBacking` (`WeakRef`), rebuilds cold on rewinds / merges /
 *   retention drops / plain arrays, and discards partial state on error.
 */
import type { ObservatoryEvent } from "../protocol/events";
import { EVENT_CLASSES, classifyEvent, eventSearchText, type EventClass } from "./classify";
import { isPrefillDecodeEvent } from "./prefillDecode";
import { onPrefixExtended, type HistoryChange } from "../replay/lookup";
import { snapshotBacking } from "../replay/session";

/** Filter class accepted by replay/export event filtering (`prefill_decode` is a non-exclusive category backed by `isPrefillDecodeEvent`). */
export type EventFilterClass = EventClass | "all" | "prefill_decode";

const PAGE_SHIFT = 11;
const PAGE_SIZE = 1 << PAGE_SHIFT; // 2048
const PAGE_WORDS = PAGE_SIZE >>> 5; // 64
const BLOCK_COUNT = PAGE_SIZE >>> 6; // 32
const TRIGRAM_BINS = 1024;
const PREFILL_DECODE_CHANNEL = EVENT_CLASSES.length; // 9
const ALL_CLASS = EVENT_CLASSES.length + 1; // 10
const CHANNEL_COUNT = ALL_CLASS + 1; // 11
const DICT_LIMIT = 128;
const MAX_PAIR_KEYS = 64;

export function popcnt32(value: number): number {
    let x = value | 0;
    x -= (x >>> 1) & 0x55555555;
    x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
    return Math.imul((x + (x >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}

function hashTrigram(s: string, i: number): number {
    let h = Math.imul((s.charCodeAt(i) << 16) | s.charCodeAt(i + 1), 0x9e3779b1);
    h = Math.imul(h ^ s.charCodeAt(i + 2) ^ (h >>> 16), 0x85ebca6b);
    return h ^ (h >>> 13);
}

interface CompiledQuery {
    text: string;
    bloom: boolean;
    lo: number;
    hi: number;
    slots: number[];
}

function compileQuery(text: string, directory: Uint32Array | null): CompiledQuery {
    // eslint-disable-next-line no-control-regex -- intentionally checks 7-bit ASCII range
    const bloom = text.length >= 3 && !/[^\x00-\x7f]/.test(text);
    let lo = 0;
    let hi = 0;
    const slots: number[] = [];
    if (bloom) {
        for (let k = 0; k + 2 < text.length; k += 1) {
            const h = hashTrigram(text, k);
            if ((h & 32) !== 0) {
                hi |= 1 << h;
            } else {
                lo |= 1 << h;
            }
            const offset = (h >>> 22) * PAGE_WORDS;
            if (slots.length < 16 && !slots.includes(offset)) {
                slots.push(offset);
            }
        }
    }
    if (directory !== null && slots.length > 1) {
        let best = 0;
        let fewest = PAGE_SIZE + 1;
        for (let k = slots.length - 1; k >= 0; k -= 1) {
            let count = 0;
            const slotOffset = slots[k]!;
            for (let w = 0; w < PAGE_WORDS && count < fewest; w += 1) {
                count += popcnt32(directory[slotOffset + w]!);
            }
            if (count < fewest) {
                best = k;
                fewest = count;
            }
        }
        const first = slots[best]!;
        slots[best] = slots[0]!;
        slots[0] = first;
    }
    return { text, bloom, lo, hi, slots };
}

class TermDictionary {
    private readonly keys = new Map<string, number>();
    readonly terms: string[] = [];

    intern(value: string | null | undefined): number {
        if (typeof value !== "string" || value.length === 0 || value.length > 256) {
            return -1;
        }
        const existing = this.keys.get(value);
        if (existing !== undefined) {
            return existing;
        }
        if (this.terms.length >= DICT_LIMIT) {
            return -1;
        }
        const id = this.terms.length;
        this.keys.set(value, id);
        this.terms.push(value.toLowerCase());
        return id;
    }
}

/**
 * Roaring-style hybrid array/bitmap container inside one 2,048-position page.
 * Starts as sorted 16-bit local offsets and promotes to a 64-word dense bitmap
 * at 128 entries (where both occupy exactly 256 bytes).
 */
class PagePosting {
    private list: Uint16Array | null = new Uint16Array(8);
    private words: Uint32Array | null = null;
    private count = 0;

    add(localIndex: number): void {
        if (this.words !== null) {
            this.words[localIndex >>> 5] = this.words[localIndex >>> 5]! | (1 << localIndex);
            return;
        }
        const list = this.list!;
        if (this.count > 0 && list[this.count - 1] === localIndex) {
            return;
        }
        if (this.count === list.length) {
            const grown = new Uint16Array(this.count * 2);
            grown.set(list);
            this.list = grown;
        }
        this.list![this.count++] = localIndex;
        if (this.count === 128) {
            const dense = new Uint32Array(PAGE_WORDS);
            this.orInto(dense);
            this.words = dense;
            this.list = null;
        }
    }

    orInto(out: Uint32Array): void {
        if (this.words !== null) {
            for (let w = 0; w < PAGE_WORDS; w += 1) {
                out[w] = out[w]! | this.words[w]!;
            }
            return;
        }
        const list = this.list!;
        for (let k = 0; k < this.count; k += 1) {
            const i = list[k]!;
            out[i >>> 5] = out[i >>> 5]! | (1 << i);
        }
    }
}

function addPosting(map: Map<number, PagePosting>, id: number, localIndex: number, cap: number): void {
    let posting = map.get(id);
    if (posting === undefined) {
        if (map.size >= cap) {
            return;
        }
        posting = new PagePosting();
        map.set(id, posting);
    }
    posting.add(localIndex);
}

export interface EventFilterSearchWork {
    exact: number;
    dictionary: number;
    signatureTests: number;
    unitRows: number;
    pairRows: number;
}

class FilterPage {
    readonly prefix = new Uint32Array(CHANNEL_COUNT);
    n = 0;
    min = Number.POSITIVE_INFINITY;
    max = Number.NEGATIVE_INFINITY;
    invalid = 0;
    readonly blockMin = new Float64Array(BLOCK_COUNT).fill(Number.POSITIVE_INFINITY);
    readonly blockMax = new Float64Array(BLOCK_COUNT).fill(Number.NEGATIVE_INFINITY);
    readonly times: Float64Array;
    readonly classes: Uint32Array[] = Array.from({ length: CHANNEL_COUNT }, () => new Uint32Array(PAGE_WORDS));
    readonly totals = new Uint16Array(CHANNEL_COUNT);
    readonly finite = new Uint32Array(PAGE_WORDS);
    readonly lo: Uint32Array;
    readonly hi: Uint32Array;
    readonly texts: string[];
    readonly directory: Uint32Array | null;
    readonly units: Uint32Array | null;
    readonly postings = new Map<number, PagePosting>();
    readonly pairs = new Map<number, PagePosting>();
    readonly textMask = new Uint32Array(PAGE_WORDS);
    textCount = 0;
    private readonly scratch = new Uint32Array(PAGE_WORDS);
    mask: Uint32Array | null = null;
    before = 0;
    end = 0;

    constructor(capacity: number, withDirectory: boolean, previous: FilterPage | undefined) {
        if (previous !== undefined) {
            for (let c = 0; c <= ALL_CLASS; c += 1) {
                this.prefix[c] = previous.prefix[c]! + previous.totals[c]!;
            }
        }
        this.times = new Float64Array(capacity);
        this.lo = new Uint32Array(capacity);
        this.hi = new Uint32Array(capacity);
        this.texts = new Array<string>(capacity);
        this.directory = withDirectory ? new Uint32Array(TRIGRAM_BINS * PAGE_WORDS) : null;
        this.units = withDirectory ? new Uint32Array(256 * PAGE_WORDS) : null;
    }

    add(event: ObservatoryEvent, cls: number, text: string, dict: TermDictionary): void {
        const i = this.n++;
        const w = i >>> 5;
        const bit = 1 << i;
        this.classes[cls]![w] = this.classes[cls]![w]! | bit;
        this.classes[ALL_CLASS]![w] = this.classes[ALL_CLASS]![w]! | bit;
        this.totals[cls] = this.totals[cls]! + 1;
        this.totals[ALL_CLASS] = this.totals[ALL_CLASS]! + 1;
        if (isPrefillDecodeEvent(event)) {
            this.classes[PREFILL_DECODE_CHANNEL]![w] = this.classes[PREFILL_DECODE_CHANNEL]![w]! | bit;
            this.totals[PREFILL_DECODE_CHANNEL] = this.totals[PREFILL_DECODE_CHANNEL]! + 1;
        }

        const t = event.mono_ns;
        this.times[i] = t;
        if (Number.isFinite(t)) {
            this.finite[w] = this.finite[w]! | bit;
            if (t < this.min) this.min = t;
            if (t > this.max) this.max = t;
            const b = i >>> 6;
            if (t < this.blockMin[b]!) this.blockMin[b] = t;
            if (t > this.blockMax[b]!) this.blockMax[b] = t;
        } else {
            this.invalid += 1;
        }
        this.texts[i] = text;

        const typeId = dict.intern(event.event_type);
        const producerId = dict.intern(event.producer.name);
        const runId = dict.intern(event.run_id);
        if (typeId >= 0) addPosting(this.postings, typeId, i, DICT_LIMIT);
        if (producerId >= 0) addPosting(this.postings, producerId, i, DICT_LIMIT);
        if (runId >= 0) addPosting(this.postings, runId, i, DICT_LIMIT);

        let lo = 0;
        let hi = 0;
        const dir = this.directory;
        const units = this.units;
        if (units !== null) {
            let prev = 0;
            for (let k = 0; k < text.length; k += 1) {
                const code = text.charCodeAt(k);
                if (code < 256) {
                    const idx = code * PAGE_WORDS + w;
                    units[idx] = units[idx]! | bit;
                }
                if (k > 0 && ((code | prev) >= 128)) {
                    addPosting(this.pairs, (prev << 16) | code, i, MAX_PAIR_KEYS);
                }
                prev = code;
            }
        }
        for (let k = 0; k + 2 < text.length; k += 1) {
            const h = hashTrigram(text, k);
            if ((h & 32) !== 0) {
                hi |= 1 << h;
            } else {
                lo |= 1 << h;
            }
            if (dir !== null) {
                const idx = (h >>> 22) * PAGE_WORDS + w;
                dir[idx] = dir[idx]! | bit;
            }
        }
        this.lo[i] = lo;
        this.hi[i] = hi;
    }

    search(q: CompiledQuery, hits: readonly number[], start: number, work: EventFilterSearchWork, scanUnits: boolean): void {
        const out = this.textMask;
        if (start === 0) {
            out.fill(0);
            this.textCount = 0;
        }
        if (!q.bloom && start === 0 && scanUnits && this.units !== null) {
            if (q.text.length === 2) {
                const pair = this.pairs.get((q.text.charCodeAt(0) << 16) | q.text.charCodeAt(1));
                if (pair !== undefined) {
                    pair.orInto(out);
                    let count = 0;
                    for (let w = 0; w < PAGE_WORDS; w += 1) {
                        count += popcnt32(out[w]!);
                    }
                    this.textCount = count;
                    work.pairRows += this.n;
                    return;
                }
            }
            if (q.text.charCodeAt(0) < 256) {
                this.scanFirstUnit(q.text, out, work);
                return;
            }
        }
        if (!q.bloom || start > 0) {
            this.scanStrings(q.text, out, work, start);
            return;
        }
        this.scanGrams(q, out, work, hits);
    }

    private scanFirstUnit(text: string, out: Uint32Array, work: EventFilterSearchWork): void {
        const offset = text.charCodeAt(0) * PAGE_WORDS;
        const single = text.length === 1;
        const units = this.units!;
        let count = 0;
        let exact = 0;
        for (let w = 0; w * 32 < this.n; w += 1) {
            let bits = units[offset + w]!;
            let accepted = bits;
            if (!single) {
                accepted = 0;
                while (bits !== 0) {
                    const bit = bits & -bits;
                    const i = w * 32 + 31 - Math.clz32(bit);
                    if (this.texts[i]!.includes(text)) {
                        accepted |= bit;
                    }
                    exact += 1;
                    bits ^= bit;
                }
            }
            out[w] = accepted;
            count += popcnt32(accepted);
        }
        work.unitRows += this.n;
        work.exact += exact;
        this.textCount = count;
    }

    private scanStrings(text: string, out: Uint32Array, work: EventFilterSearchWork, start: number): void {
        for (let i = start; i < this.n; i += 1) {
            if (this.texts[i]!.includes(text)) {
                out[i >>> 5] = out[i >>> 5]! | (1 << i);
                this.textCount += 1;
            }
        }
        work.exact += this.n - start;
    }

    private scanGrams(q: CompiledQuery, out: Uint32Array, work: EventFilterSearchWork, hits: readonly number[]): void {
        const wordCount = (this.n + 31) >>> 5;
        for (let k = 0; k < hits.length; k += 1) {
            const posting = this.postings.get(hits[k]!);
            if (posting !== undefined) {
                posting.orInto(out);
            }
        }
        const dir = this.directory;
        const slots = q.slots;
        const first = slots[0]!;
        const lowArr = this.lo;
        const highArr = this.hi;
        const lo = q.lo;
        const hi = q.hi;
        const allMask = this.classes[ALL_CLASS]!;
        let exact = 0;
        let positives = 0;
        let tested = 0;
        let count = 0;
        for (let w = 0; w < wordCount; w += 1) {
            let accepted = out[w]! | 0;
            positives += popcnt32(accepted);
            let pending = (dir !== null ? dir[first + w]! : allMask[w]!) & ~accepted;
            if (pending !== 0 && dir !== null) {
                for (let k = 1; pending !== 0 && k < slots.length; k += 1) {
                    pending &= dir[slots[k]! + w]!;
                }
            }
            while (pending !== 0) {
                const bit = pending & -pending;
                const i = (w << 5) + 31 - Math.clz32(bit);
                pending ^= bit;
                tested += 1;
                if ((lowArr[i]! & lo) !== lo || (highArr[i]! & hi) !== hi) {
                    continue;
                }
                exact += 1;
                if (this.texts[i]!.includes(q.text)) {
                    accepted |= bit;
                }
            }
            out[w] = accepted;
            count += popcnt32(accepted);
        }
        this.textCount = count;
        work.dictionary += positives;
        work.signatureTests += tested;
        work.exact += exact;
    }

    select(cls: number, hasText: boolean, finite: boolean, from: number, to: number, before: number): number {
        this.before = before;
        this.mask = null;
        if (
            cls < 0 ||
            this.totals[cls]! === 0 ||
            (hasText && this.textCount === 0) ||
            (finite && (from > to || this.min > to || this.max < from))
        ) {
            this.end = before;
            return before;
        }
        const inside = !finite || (this.min >= from && this.max <= to && this.invalid === 0);
        const base = this.classes[cls]!;
        if (inside && (!hasText || cls === ALL_CLASS)) {
            this.mask = hasText ? this.textMask : base;
            this.end = before + (hasText ? this.textCount : this.totals[cls]!);
            return this.end;
        }
        const out = this.scratch;
        this.mask = out;
        let total = 0;
        for (let i = 0; i < this.n; i += 64) {
            const w = i >>> 5;
            const b = i >>> 6;
            let a = base[w]!;
            let c = base[w + 1]!;
            if (hasText) {
                a &= this.textMask[w]!;
                c &= this.textMask[w + 1]!;
            }
            if (!inside) {
                const low = this.blockMin[b]!;
                const high = this.blockMax[b]!;
                if (low > to || high < from) {
                    a = 0;
                    c = 0;
                } else {
                    a &= this.finite[w]!;
                    c &= this.finite[w + 1]!;
                    if (low < from || high > to) {
                        a = this.restrict(a, i, from, to);
                        c = this.restrict(c, i + 32, from, to);
                    }
                }
            }
            out[w] = a;
            out[w + 1] = c;
            total += popcnt32(a) + popcnt32(c);
        }
        this.end = before + total;
        return this.end;
    }

    private restrict(initialBits: number, base: number, from: number, to: number): number {
        let bits = initialBits;
        let kept = 0;
        while (bits !== 0) {
            const bit = bits & -bits;
            const time = this.times[base + 31 - Math.clz32(bit)]!;
            if (time >= from && time <= to) {
                kept |= bit;
            }
            bits ^= bit;
        }
        return kept;
    }
}

interface FilterSpec {
    cls: EventFilterClass;
    text: string;
    finite: boolean;
    from: number;
    to: number;
}

export interface EventFilterRange {
    cls?: EventFilterClass;
    text?: string;
    fromNs?: number | null;
    toNs?: number | null;
}

export interface EventFilterIndexStats {
    builds: number;
    indexed: number;
    lastDelta: number;
    transfers: number;
    declined: number;
    faults: number;
    lastPages: number;
}

export interface EventFilterIndexOptions {
    /** Enable the transposed 1,024-bucket trigram directory and exact unit masks. Default: true. */
    directory?: boolean;
    /** Enable exact unit/pair mask fast-paths for < 3-char and non-ASCII queries. Default: true. */
    scanUnits?: boolean;
}

function buildExportSpec(range: EventFilterRange): FilterSpec {
    const text = (range.text ?? "").trim().toLowerCase();
    const cls = range.cls ?? "all";
    const from = typeof range.fromNs === "number" && Number.isFinite(range.fromNs) ? range.fromNs : Number.NEGATIVE_INFINITY;
    const to = typeof range.toNs === "number" && Number.isFinite(range.toNs) ? range.toNs : Number.POSITIVE_INFINITY;
    return {
        cls,
        text,
        from,
        to,
        finite: text.length > 0 || cls !== "all" || from !== Number.NEGATIVE_INFINITY || to !== Number.POSITIVE_INFINITY,
    };
}

const activeFilterRefs = new Set<WeakRef<EventFilterIndex>>();
let historyAttached = false;

function ensureHistoryListener(): void {
    if (historyAttached) {
        return;
    }
    historyAttached = true;
    onPrefixExtended((previous, next, change) => {
        for (const ref of activeFilterRefs) {
            const live = ref.deref();
            if (live === undefined) {
                activeFilterRefs.delete(ref);
            } else {
                live.onHistory(previous, next, change);
            }
        }
    });
}

const CLASS_TO_ID = new Map<EventClass, number>(EVENT_CLASSES.map((c, idx) => [c, idx]));

/**
 * Store-bookmark incremental filter & export index.
 * One mutable active view per consumer; re-select renderer filters after
 * running a different export range query against the same instance.
 */
export class EventFilterIndex {
    readonly stats: EventFilterIndexStats = {
        builds: 0,
        indexed: 0,
        lastDelta: 0,
        transfers: 0,
        declined: 0,
        faults: 0,
        lastPages: 0,
    };
    searchWork: EventFilterSearchWork = {
        exact: 0,
        dictionary: 0,
        signatureTests: 0,
        unitRows: 0,
        pairRows: 0,
    };

    private readonly directory: boolean;
    private readonly scanUnits: boolean;
    private readonly weakSelf: WeakRef<EventFilterIndex>;
    private events: readonly ObservatoryEvent[] | null = null;
    private followed: readonly ObservatoryEvent[] | null = null;
    private data: readonly ObservatoryEvent[] | null = null;
    private pages: FilterPage[] = [];
    private dictionary = new TermDictionary();
    private processed = 0;
    private viewLength = 0;
    private spec: FilterSpec | null = null;
    private query: CompiledQuery | null = null;
    private all = false;
    private direct = -1;
    private offset = 0;
    private start = 0;
    private stop = 0;
    private ordered = true;
    private lastTime = Number.NEGATIVE_INFINITY;
    private busy = false;

    constructor(options: EventFilterIndexOptions = {}) {
        this.directory = options.directory ?? true;
        this.scanUnits = options.scanUnits ?? true;
        ensureHistoryListener();
        this.weakSelf = new WeakRef(this);
        activeFilterRefs.add(this.weakSelf);
    }

    get length(): number {
        return this.viewLength;
    }

    clear(): void {
        this.events = null;
        this.followed = null;
        this.data = null;
        this.pages = [];
        this.dictionary = new TermDictionary();
        this.processed = 0;
        this.viewLength = 0;
        this.spec = null;
        this.query = null;
        this.all = false;
        this.direct = -1;
        this.offset = 0;
        this.start = 0;
        this.stop = 0;
        this.ordered = true;
        this.lastTime = Number.NEGATIVE_INFINITY;
    }

    dispose(): void {
        activeFilterRefs.delete(this.weakSelf);
        this.clear();
    }

    /** @internal Called synchronously by `onPrefixExtended`. Performs O(1) pointer transfer only. */
    onHistory(previous: readonly ObservatoryEvent[], next: readonly ObservatoryEvent[], change: HistoryChange): void {
        if (this.followed !== previous) {
            return;
        }
        if (
            this.busy ||
            change.dropped !== 0 ||
            change.stable !== change.previousLength ||
            this.processed > change.previousLength ||
            next.length < change.previousLength
        ) {
            this.followed = null;
            this.stats.declined += 1;
        } else {
            this.followed = next;
            this.stats.transfers += 1;
        }
    }

    /** Renderer semantics: `filter.text` is already lowercased/prepared by the caller. */
    update(events: readonly ObservatoryEvent[], filter: { cls: EventFilterClass; text: string }): number {
        return this.apply(events, {
            cls: filter.cls,
            text: filter.text,
            finite: false,
            from: Number.NEGATIVE_INFINITY,
            to: Number.POSITIVE_INFINITY,
        });
    }

    /** Export semantics: trims/lowercases `text`, enforces finite `mono_ns` when non-full range. */
    selectRange(events: readonly ObservatoryEvent[], range: EventFilterRange = {}): number {
        return this.apply(events, buildExportSpec(range));
    }

    private apply(events: readonly ObservatoryEvent[], spec: FilterSpec): number {
        if (this.busy) {
            throw new Error("Reentrant EventFilterIndex read");
        }
        this.busy = true;
        try {
            const box = snapshotBacking(events);
            const n = box !== null ? box.len : events.length;
            if (box === null || (events !== this.followed && events !== this.events) || n < this.processed) {
                this.clear();
                this.stats.builds += 1;
            }
            const data = box !== null ? box.backing : events;
            const old = this.processed;
            const pages = this.pages;
            const prev = this.spec;
            const textChanged = prev === null || spec.text !== prev.text;
            const changed =
                textChanged ||
                spec.cls !== prev.cls ||
                spec.from !== prev.from ||
                spec.to !== prev.to ||
                spec.finite !== prev.finite;
            const sameTextView =
                old === n &&
                this.ordered &&
                spec.text.length > 0 &&
                !textChanged &&
                prev !== null &&
                prev.cls === spec.cls &&
                prev.from === spec.from &&
                prev.to === spec.to &&
                (spec.cls === "all" || spec.cls === "prefill_decode" || CLASS_TO_ID.has(spec.cls));

            this.stats.lastDelta = n - old;
            this.stats.lastPages = 0;
            if ((old === n && !changed) || sameTextView) {
                this.spec = spec;
                this.events = events;
                return this.viewLength;
            }

            for (let i = old; i < n; i += 1) {
                const p = i >>> PAGE_SHIFT;
                let page = pages[p];
                if (page === undefined) {
                    const capacity = box !== null ? PAGE_SIZE : Math.min(PAGE_SIZE, n - i);
                    page = new FilterPage(capacity, this.directory && capacity >= 512, pages[p - 1]);
                    pages[p] = page;
                }
                const ev = data[i]!;
                if (!Number.isFinite(ev.mono_ns) || ev.mono_ns < this.lastTime) {
                    this.ordered = false;
                }
                this.lastTime = ev.mono_ns;
                const clsId = CLASS_TO_ID.get(classifyEvent(ev)) ?? EVENT_CLASSES.length - 1;
                page.add(ev, clsId, eventSearchText(ev), this.dictionary);
            }

            const rawCls =
                spec.cls === "all"
                    ? ALL_CLASS
                    : spec.cls === "prefill_decode"
                      ? PREFILL_DECODE_CHANNEL
                      : (CLASS_TO_ID.get(spec.cls) ?? -1);
            const want = !spec.finite && rawCls < 0 ? ALL_CLASS : rawCls;
            this.all = want === ALL_CLASS && spec.text.length === 0 && !spec.finite;
            const wasDirect = this.direct >= 0;
            this.stats.indexed += n - old;
            this.processed = n;
            this.spec = spec;
            this.data = data;
            if (events !== this.events) {
                this.followed = box !== null ? events : null;
            }
            this.events = events;
            this.offset = 0;
            this.start = 0;
            this.stop = n;

            if (spec.text.length === 0 && want >= 0 && (!spec.finite || this.ordered)) {
                this.direct = want;
                this.stats.lastPages = n === old ? 0 : pages.length - (old >>> PAGE_SHIFT);
                if (spec.from !== Number.NEGATIVE_INFINITY) {
                    this.start = this.bound(spec.from, false);
                }
                if (spec.to !== Number.POSITIVE_INFINITY) {
                    this.stop = this.bound(spec.to, true);
                }
                this.offset = this.rank(this.start);
                this.viewLength = Math.max(0, this.rank(this.stop) - this.offset);
                return this.viewLength;
            }

            this.direct = -1;
            if (textChanged) {
                this.query = compileQuery(spec.text, pages[0]?.directory ?? null);
            }
            const work: EventFilterSearchWork = {
                exact: 0,
                dictionary: 0,
                signatureTests: 0,
                unitRows: 0,
                pairRows: 0,
            };
            this.searchWork = work;
            const hits: number[] = [];
            if (spec.text.length > 0 && this.query!.bloom && (textChanged || n !== old)) {
                const terms = this.dictionary.terms;
                for (let id = 0; id < terms.length; id += 1) {
                    if (terms[id]!.includes(spec.text)) {
                        hits.push(id);
                    }
                }
            }
            const first = changed || wasDirect ? 0 : old >>> PAGE_SHIFT;
            let count = first > 0 ? pages[first - 1]!.end : 0;
            for (let p = first; p < pages.length; p += 1) {
                const page = pages[p]!;
                const pageOffset = p * PAGE_SIZE;
                if (spec.text.length > 0 && (textChanged || pageOffset + page.n > old)) {
                    page.search(this.query!, hits, textChanged ? 0 : Math.max(0, old - pageOffset), work, this.scanUnits);
                }
                count = page.select(want, spec.text.length > 0, spec.finite, spec.from, spec.to, count);
            }
            this.stats.lastPages = pages.length - first;
            this.viewLength = count;
            return this.viewLength;
        } catch (err) {
            this.stats.faults += 1;
            this.clear();
            throw err;
        } finally {
            this.busy = false;
        }
    }

    private bound(target: number, upper: boolean): number {
        let lo = 0;
        let hi = Math.ceil(this.processed / 64);
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            const end = this.pages[mid >>> 5]!.blockMax[mid & 31]!;
            if (upper ? end <= target : end < target) {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        lo *= 64;
        if (lo >= this.processed) {
            return this.processed;
        }
        const page = this.pages[lo >>> PAGE_SHIFT]!;
        hi = Math.min(lo + 64, this.processed);
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            const v = page.times[mid & (PAGE_SIZE - 1)]!;
            if (upper ? v <= target : v < target) {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        return lo;
    }

    private pageBefore(page: FilterPage): number {
        return this.direct < 0 ? page.before : page.prefix[this.direct]!;
    }

    private pageAfter(page: FilterPage): number {
        return this.direct < 0 ? page.end : page.prefix[this.direct]! + page.totals[this.direct]!;
    }

    private pageMask(page: FilterPage): Uint32Array | null {
        return this.direct < 0 ? page.mask : page.classes[this.direct]!;
    }

    private pageOf(row: number): number {
        let lo = 0;
        let hi = this.pages.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (this.pageAfter(this.pages[mid]!) <= row) {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        return lo;
    }

    countBefore(position: number): number {
        if (this.all) {
            return Math.min(position, this.viewLength);
        }
        if (!(position > this.start)) {
            return 0;
        }
        if (position >= this.stop) {
            return this.viewLength;
        }
        return this.rank(Math.ceil(position)) - this.offset;
    }

    private rank(stop: number): number {
        if (stop === 0) {
            return 0;
        }
        if (stop >= this.processed) {
            const lastPage = this.pages[this.pages.length - 1];
            return lastPage !== undefined ? this.pageAfter(lastPage) : 0;
        }
        const page = this.pages[stop >>> PAGE_SHIFT]!;
        const mask = this.pageMask(page);
        let count = this.pageBefore(page);
        if (mask === null) {
            return count;
        }
        const last = (stop & (PAGE_SIZE - 1)) >>> 5;
        for (let w = 0; w < last; w += 1) {
            count += popcnt32(mask[w]!);
        }
        return count + popcnt32(mask[last]! & ((1 << stop) - 1));
    }

    rowOfPosition(position: number): number {
        if (position < this.start || position >= this.stop) {
            return -1;
        }
        if (this.all) {
            return position;
        }
        if (!Number.isInteger(position)) {
            return -1;
        }
        const page = this.pages[position >>> PAGE_SHIFT];
        if (page === undefined) {
            return -1;
        }
        const mask = this.pageMask(page);
        if (mask === null || ((mask[(position >>> 5) & 63]! & (1 << position)) === 0)) {
            return -1;
        }
        return this.countBefore(position);
    }

    positionOf(row: number): number {
        if (this.all) {
            return row;
        }
        if (!Number.isInteger(row) || row < 0 || row >= this.viewLength) {
            return -1;
        }
        const target = row + this.offset;
        const p = this.pageOf(target);
        const page = this.pages[p]!;
        const mask = this.pageMask(page)!;
        let skip = target - this.pageBefore(page);
        for (let w = 0; w < PAGE_WORDS; w += 1) {
            let bits = mask[w]!;
            const count = popcnt32(bits);
            if (count <= skip) {
                skip -= count;
                continue;
            }
            while (skip > 0) {
                bits &= bits - 1;
                skip -= 1;
            }
            return p * PAGE_SIZE + w * 32 + 31 - Math.clz32(bits & -bits);
        }
        throw new Error("EventFilterIndex: invalid rank");
    }

    /** Zero-allocation window traversal in ascending row order. */
    forEachWindow(startRow: number, endRow: number, visit: (position: number, row: number) => void): void {
        let row = Math.max(0, Math.trunc(startRow));
        let stop = Math.min(this.viewLength, Math.trunc(endRow));
        if (!(row < stop)) {
            return;
        }
        if (this.all) {
            for (; row < stop; row += 1) {
                visit(row, row);
            }
            return;
        }
        const offset = this.offset;
        row += offset;
        stop += offset;
        for (let p = this.pageOf(row); row < stop; p += 1) {
            const page = this.pages[p]!;
            if (this.pageAfter(page) <= row) {
                continue;
            }
            const mask = this.pageMask(page)!;
            let skip = row - this.pageBefore(page);
            for (let w = 0; row < stop && w < PAGE_WORDS; w += 1) {
                let bits = mask[w]!;
                if (bits === 0) {
                    continue;
                }
                if (skip > 0) {
                    const count = popcnt32(bits);
                    if (count <= skip) {
                        skip -= count;
                        continue;
                    }
                    while (skip > 0) {
                        bits &= bits - 1;
                        skip -= 1;
                    }
                }
                while (bits !== 0 && row < stop) {
                    const bit = bits & -bits;
                    visit(p * PAGE_SIZE + w * 32 + 31 - Math.clz32(bit), row - offset);
                    row += 1;
                    bits ^= bit;
                }
            }
        }
    }

    /**
     * Export helper matching `src/export/filter.ts` (`filterEvents`) bit-for-bit:
     * returns the input array itself for a full range, otherwise preserves exact
     * replay order and original object references.
     */
    filterEventsForExport(events: readonly ObservatoryEvent[], range: EventFilterRange = {}): readonly ObservatoryEvent[] {
        const spec = buildExportSpec(range);
        if (!spec.finite) {
            return events;
        }
        this.apply(events, spec);
        const data = this.data!;
        if (this.direct === ALL_CLASS) {
            return data.slice(this.start, this.stop);
        }
        const result = new Array<ObservatoryEvent>(this.viewLength);
        if (this.viewLength === 0) {
            return result;
        }
        const first = this.start >>> 5;
        const last = (this.stop - 1) >>> 5;
        let at = 0;
        for (let p = first >>> 6; p <= last >>> 6; p += 1) {
            const page = this.pages[p]!;
            if (this.pageBefore(page) === this.pageAfter(page)) {
                continue;
            }
            const mask = this.pageMask(page)!;
            const endWord = Math.min(last, (p + 1) * PAGE_WORDS - 1);
            for (let w = Math.max(first, p * PAGE_WORDS); w <= endWord; w += 1) {
                let bits = mask[w & 63]!;
                if (w === first) {
                    bits &= -1 << this.start;
                }
                if (w === last) {
                    bits &= -1 >>> (-this.stop & 31);
                }
                const base = w * 32 + 31;
                while (bits !== 0) {
                    const bit = bits & -bits;
                    result[at++] = data[base - Math.clz32(bit)]!;
                    bits ^= bit;
                }
            }
        }
        return result;
    }
}
