/**
 * Internal exact order-statistic, occupancy-mask, and ordered binary64 left-fold
 * structures backing incremental query reducers (`prefillDecode.ts`).
 *
 * - `OrderedBinary64Sums`: preserves bit-exact sequential IEEE-754 `binary64`
 *   left-fold (`+=`) rounding across out-of-order slot replacements using 32-slot
 *   pages and exponent-interval / significand-parity translation tables
 *   (54 exponents x 2 parities). Nonnegative contributions only, starting at +0.
 * - `Binary64RankTrie`: counted path-compressed 64-bit binary radix trie over
 *   `(ms * 1e6) / 1e6` round-tripped durations (+0 normalized, canonical NaN
 *   last), providing exact `ceil(0.5n)`, `ceil(0.95n)`, and `n` order statistics.
 * - `BitOccupancyMask`: 7-level 32-bit hierarchical occupancy bitset for O(1)
 *   bounded predecessor lookup across request slots.
 */
import type { LatencyStats } from "./latencyMetrics";

const f64 = new Float64Array(1);
const words = new Uint32Array(f64.buffer);
f64[0] = 1;
const HI = words[0] ? 0 : 1;
const LO = 1 - HI;

function bitSide(bit: number, hi: number, lo: number): number {
    return ((bit >= 32 ? hi : lo) >>> (bit & 31)) & 1;
}

interface RankNode {
    bit: number;
    n: number;
    hi: number;
    lo: number;
    value: number;
    left: RankNode | null;
    right: RankNode | null;
}

function adjustRankNode(
    node: RankNode | null,
    bit: number,
    hi: number,
    lo: number,
    value: number,
    delta: number,
): RankNode | null {
    if (node === null || bit > node.bit) {
        if (delta !== 1) {
            throw new Error("Binary64RankTrie: attempted to remove missing duration");
        }
        const leaf: RankNode = { bit: -1, n: 1, hi, lo, value, left: null, right: null };
        if (node === null) {
            return leaf;
        }
        const goRight = bitSide(bit, hi, lo);
        return {
            bit,
            n: node.n + 1,
            hi: 0,
            lo: 0,
            value: 0,
            left: goRight ? node : leaf,
            right: goRight ? leaf : node,
        };
    }
    node.n += delta;
    if (node.bit < 0) {
        return node.n === 0 ? null : node;
    }
    if (bitSide(node.bit, hi, lo)) {
        node.right = adjustRankNode(node.right, bit, hi, lo, value, delta);
    } else {
        node.left = adjustRankNode(node.left, bit, hi, lo, value, delta);
    }
    return node.left !== null && node.right !== null ? node : (node.left ?? node.right);
}

/**
 * Exact counted 64-bit binary radix trie matching `latencyStats(valuesMs.map(ms => ms * 1e6))`.
 * Normalizes both zero signs to +0 and orders canonical NaN last (matching `Float64Array.sort`).
 */
export class Binary64RankTrie {
    private root: RankNode | null = null;

    change(ms: number, delta: 1 | -1): void {
        const roundTrip = (ms * 1e6) / 1e6;
        const value = roundTrip === 0 ? 0 : Number.isNaN(roundTrip) ? Number.NaN : roundTrip;
        f64[0] = value;
        const hi = Number.isNaN(value) ? 0x7ff80000 : words[HI]!;
        const lo = Number.isNaN(value) ? 0 : words[LO]!;
        let cur = this.root;
        while (cur !== null && cur.bit >= 0) {
            cur = bitSide(cur.bit, hi, lo) ? cur.right : cur.left;
        }
        const bit =
            cur === null
                ? -1
                : hi !== cur.hi
                  ? 63 - Math.clz32(hi ^ cur.hi)
                  : 31 - Math.clz32(lo ^ cur.lo);
        this.root = adjustRankNode(this.root, bit, hi, lo, value, delta);
    }

    private select(rank: number): number {
        let cur = this.root!;
        let remaining = rank;
        while (cur.bit >= 0) {
            const left = cur.left!;
            if (remaining <= left.n) {
                cur = left;
            } else {
                remaining -= left.n;
                cur = cur.right!;
            }
        }
        return cur.value;
    }

    stats(): LatencyStats {
        const count = this.root?.n ?? 0;
        if (count === 0) {
            return { count: 0, p50Ms: null, p95Ms: null, maxMs: null };
        }
        return {
            count,
            p50Ms: this.select(Math.ceil(0.5 * count)),
            p95Ms: this.select(Math.ceil(0.95 * count)),
            maxMs: this.select(count),
        };
    }
}

/**
 * 7-level 32-bit hierarchical occupancy bitset for predecessor queries across
 * request slots without linear scans past ineligible suffixes.
 */
export class BitOccupancyMask {
    private readonly levels: number[][] = Array.from({ length: 7 }, () => []);

    set(index: number, on: boolean): void {
        let i = index;
        let active = on;
        for (const masks of this.levels) {
            const w = i >>> 5;
            const mask = 1 << (i & 31);
            const old = (masks[w] ?? 0) | 0;
            const next = active ? old | mask : old & ~mask;
            if (old === next) {
                break;
            }
            masks[w] = next;
            if (old !== 0 && next !== 0) {
                break;
            }
            i = w;
            active = next !== 0;
        }
    }

    last(limit: number, level = 0): number {
        if (limit < 0 || level >= this.levels.length) {
            return -1;
        }
        const masks = this.levels[level]!;
        let w = limit >>> 5;
        let bits = (masks[w] ?? 0) & (0xffffffff >>> (31 - (limit & 31)));
        if (bits === 0) {
            if (w === 0) {
                return -1;
            }
            w = this.last(w - 1, level + 1);
            if (w < 0) {
                return -1;
            }
            bits = masks[w] ?? 0;
        }
        return w * 32 + 31 - Math.clz32(bits);
    }
}

const PAGE_WIDTH = 32;
const EXPONENT_TABLE_ENTRIES = 54 * 2;
const exponentSeeds = new Float64Array(2047 * 2);
for (let e = 0; e < 2047; e += 1) {
    words[HI] = e << 20;
    words[LO] = 0;
    exponentSeeds[2 * e] = f64[0]!;
    words[LO] = 1;
    exponentSeeds[2 * e + 1] = f64[0]!;
}

function binary64Exponent(x: number): number {
    f64[0] = x;
    return words[HI]! >>> 20;
}

class FoldBlock {
    readonly offset = new Float64Array(EXPONENT_TABLE_ENTRIES);
    max = 0;
    exp = 0;
    readonly page: Float64Array | null;
    readonly left: FoldBlock | null;
    readonly right: FoldBlock | null;

    constructor(page: Float64Array | null, left: FoldBlock | null = null, right: FoldBlock | null = null) {
        this.page = page;
        this.left = left;
        this.right = right;
        this.rebuild();
    }

    translate(x: number): number {
        if (this.max === 0 || x === Number.POSITIVE_INFINITY) {
            return x;
        }
        const e = binary64Exponent(x);
        const d = e - this.exp;
        if (d < 0) {
            return Number.POSITIVE_INFINITY;
        }
        if (d >= 54) {
            return x;
        }
        const y = x + this.offset[d * 2 + (words[LO]! & 1)]!;
        return binary64Exponent(y) === e ? y : Number.POSITIVE_INFINITY;
    }

    rebuild(): void {
        const a = this.page;
        let maxVal = a !== null ? 0 : Math.max(this.left!.max, this.right!.max);
        if (a !== null) {
            for (let j = 0; j < PAGE_WIDTH; j += 1) {
                const v = a[j]!;
                if (v > maxVal) {
                    maxVal = v;
                }
            }
        }
        this.max = maxVal;
        this.exp = binary64Exponent(maxVal);
        if (maxVal === 0 || this.exp === 2047) {
            return;
        }
        const end = Math.min(2047, this.exp + 54);
        for (let e = this.exp; e < end; e += 1) {
            const start = exponentSeeds[2 * e]!;
            const odd = exponentSeeds[2 * e + 1]!;
            let x = start;
            let y = odd;
            if (a !== null) {
                for (let j = 0; j < PAGE_WIDTH; j += 1) {
                    const v = a[j]!;
                    x += v;
                    y += v;
                }
            } else {
                x = this.right!.translate(this.left!.translate(x));
                y = this.right!.translate(this.left!.translate(y));
            }
            const k = 2 * (e - this.exp);
            this.offset[k] = binary64Exponent(x) === e ? x - start : Number.POSITIVE_INFINITY;
            this.offset[k + 1] = binary64Exponent(y) === e ? y - odd : Number.POSITIVE_INFINITY;
        }
    }

    fold(initial: number): number {
        let x = initial;
        if (x === Number.POSITIVE_INFINITY) {
            return x;
        }
        const translated = this.translate(x);
        if (translated !== Number.POSITIVE_INFINITY) {
            return translated;
        }
        if (this.page === null) {
            return this.right!.fold(this.left!.fold(x));
        }
        for (let j = 0; j < PAGE_WIDTH; j += 1) {
            x += this.page[j]!;
        }
        return x;
    }
}

/**
 * Exact ordered left-fold accumulator for nonnegative IEEE-754 binary64 values.
 * Matches `slots.reduce((acc, v) => acc + v, +0)` bit-for-bit (`Object.is`),
 * including after replacements in earlier slots across `2^53`, subnormals, and `Infinity`.
 */
export class OrderedBinary64Sums {
    private readonly pages: Float64Array[] = [];
    private readonly levels: FoldBlock[][] = [[]];
    private n = 0;
    private total = 0;
    private sealedPrefix = 0;
    private prefixDirty = false;
    private invalid = false;

    private seal(): void {
        this.sealedPrefix = this.value();
        this.levels[0]!.push(new FoldBlock(this.pages[this.pages.length - 1]!));
        for (let h = 0; this.levels[h]!.length % 2 === 0; h += 1) {
            const level = this.levels[h]!;
            let nextLevel = this.levels[h + 1];
            if (nextLevel === undefined) {
                nextLevel = [];
                this.levels[h + 1] = nextLevel;
            }
            nextLevel.push(new FoldBlock(null, level[level.length - 2]!, level[level.length - 1]!));
        }
    }

    put(index: number, value: number): void {
        if (!(value >= 0) || index > this.n) {
            throw new Error("OrderedBinary64Sums: invalid ordered contribution");
        }
        const b = index >>> 5;
        const k = index & 31;
        if (index === this.n) {
            if (k === 0) {
                if (index > 0) {
                    this.seal();
                }
                this.pages.push(new Float64Array(PAGE_WIDTH));
            }
            this.pages[b]![k] = value;
            this.n += 1;
            this.total += value;
        } else if (this.pages[b]![k] !== value) {
            this.pages[b]![k] = value;
            this.invalid = true;
            if (b === this.pages.length - 1) {
                return;
            }
            this.prefixDirty = true;
            for (let h = 0; h < this.levels.length; h += 1) {
                const node = this.levels[h]![b >>> h];
                if (node === undefined) {
                    break;
                }
                node.rebuild();
            }
        }
    }

    value(): number {
        if (this.prefixDirty) {
            let x = 0;
            let page = 0;
            for (let h = this.levels.length - 1; h >= 0; h -= 1) {
                const node = this.levels[h]![page >>> h];
                if (node !== undefined) {
                    x = node.fold(x);
                    page += 2 ** h;
                }
            }
            this.sealedPrefix = x;
            this.prefixDirty = false;
        }
        if (this.invalid) {
            let x = this.sealedPrefix;
            const tail = this.pages[this.pages.length - 1]!;
            const count = 1 + ((this.n - 1) & 31);
            for (let j = 0; j < count; j += 1) {
                x += tail[j]!;
            }
            this.total = x;
            this.invalid = false;
        }
        return this.total;
    }
}
