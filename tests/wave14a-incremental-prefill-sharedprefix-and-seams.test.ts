/**
 * Wave-14A tests:
 * 1. Exact IEEE-754 left-fold sums (`OrderedBinary64Sums`), 64-bit radix rank
 *    trie (`Binary64RankTrie`), and 7-level 32-bit occupancy masks (`BitOccupancyMask`).
 * 2. Ported Wave-14 `lane06` seeded `Object.is` differential suite (seed `0x1460ab`)
 *    verifying `prefillDecodeAt`, `prefillDecodeCardAt`, and `deriveSharedPrefixSummary`
 *    across pure appends, merges, retention drops, shorter cursors, older snapshots,
 *    duplicate batches, restarts, caller mutations, poison recovery, and plain arrays.
 * 3. `rans_v1` CPLM sidecar format allowlist + Inspector badge rendering.
 * 4. Wave-13 `lane04` Rank 9 (active tensor keyframe seq) & Rank 10 (qualified
 *    producer KV sharing capability note vs independent cell-sum overlap warning).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { groupByToMap } from "../vite.config";
import * as attributesMod from "../src/query/attributes";
import type { ObservatoryEvent } from "../src/protocol/events";
import { sequenceOwnerText } from "../src/inference3d/panelEntities";
import { renderInspector } from "../src/inspector/inspector";
import { createIdentityKeys } from "../src/query/identity";
import { Binary64RankTrie, BitOccupancyMask, OrderedBinary64Sums } from "../src/query/orderedFold";
import {
    derivePrefillDecode,
    type PrefillDecodeCardProjection,
    type PrefillDecodeMetrics,
} from "../src/query/prefillDecode";
import {
    prefillDecodeAt,
    prefillDecodeCardAt,
    prefillDecodeIndexStats,
} from "../src/query/prefillDecodeIndex";
import {
    SHARED_PREFIX_TELEMETRY_WINDOW,
    SharedPrefixStreamState,
    deriveSharedPrefixSummary,
    eventCplmExtendedTelemetry,
    eventCplmTelemetry,
    formatCplmLexFormatText,
    isSharedPrefixEventType,
    readCplmLexFormat,
    sharedPrefixIndexStats,
    type SharedPrefixSummary,
} from "../src/query/sharedPrefix";
import { markOrdered } from "../src/replay/lookup";
import { SessionStore } from "../src/replay/session";
import { prefillDecodeSplitModel, ttftBreakdownModel } from "../src/renderer/prefillDecodeCard";
import { buildXray3dView } from "../src/xray3d/model";
import { tableCountText } from "../src/xray3d/readout";

function assertExact(a: unknown, b: unknown, path = ""): void {
    if (a === null || typeof a !== "object" || b === null || typeof b !== "object") {
        if (!Object.is(a, b)) {
            throw new Error(
                `${path}: got ${String(a)} expected ${String(b)} (-0 flags ${String(Object.is(a, -0))}/${String(Object.is(b, -0))})`,
            );
        }
        return;
    }
    const isArr = Array.isArray(b);
    expect(Array.isArray(a), `${path} array mismatch`).toBe(isArr);
    if (isArr) {
        expect((a as unknown[]).length, `${path} length mismatch`).toBe((b as unknown[]).length);
    }
    const keys = Object.keys(b as Record<string, unknown>);
    expect(Object.keys(a as Record<string, unknown>).length, `${path} key count mismatch`).toBe(keys.length);
    for (const k of keys) {
        if (!Object.hasOwn(a as object, k)) {
            throw new Error(`missing key ${path}.${k}`);
        }
        assertExact(
            (a as Record<string, unknown>)[k],
            (b as Record<string, unknown>)[k],
            `${path}.${k}`,
        );
    }
}

function coldCard(pd: PrefillDecodeMetrics) {
    return {
        prefill: pd.prefill,
        decode: pd.decode,
        ttft: pd.ttft,
        split: prefillDecodeSplitModel(pd),
        breakdown: ttftBreakdownModel(pd),
    };
}

function fastCard(pd: PrefillDecodeCardProjection) {
    return {
        prefill: pd.prefill,
        decode: pd.decode,
        ttft: pd.ttft,
        split: prefillDecodeSplitModel(pd),
        breakdown: ttftBreakdownModel(pd),
    };
}

function coldShared(events: readonly ObservatoryEvent[]): SharedPrefixSummary {
    const keys = createIdentityKeys();
    const states = new Map<string, SharedPrefixStreamState>();
    const latest = new Map<
        string,
        [ReturnType<typeof eventCplmTelemetry>, ReturnType<typeof eventCplmExtendedTelemetry>]
    >();
    const tail: SharedPrefixSummary["recent"] = [];
    for (const event of events) {
        const t = event.event_type;
        const k = keys.stream(event);
        if (isSharedPrefixEventType(t)) {
            if (!latest.has(k)) {
                latest.set(k, [null, null]);
            }
            let s = states.get(k);
            if (!s) {
                s = new SharedPrefixStreamState();
                states.set(k, s);
            }
            if (t === "kv.pool.configured") {
                s.configureModel(event.attributes);
            }
            s.note(event);
        }
        if (t === "model.unload") {
            const name = event.attributes.model;
            states.get(k)?.unloadModelByName(typeof name === "string" && name !== "" ? name : null);
        }
        const token = eventCplmTelemetry(event);
        const extended = eventCplmExtendedTelemetry(event);
        if (token !== null || extended !== null) {
            const old = latest.get(k);
            latest.set(k, [token ?? old?.[0] ?? null, extended ?? old?.[1] ?? null]);
            tail.push({ eventId: event.event_id, streamKey: k, token, extended });
            if (tail.length > SHARED_PREFIX_TELEMETRY_WINDOW) {
                tail.shift();
            }
        }
    }
    const streams = Array.from(latest, ([streamKey, [latestToken, latestExtended]]) => ({
        streamKey,
        summary: states.get(streamKey)?.summary() ?? null,
        latestToken,
        latestExtended,
    }));
    return { streams, recent: tail };
}

function check(events: readonly ObservatoryEvent[], label: string, count?: number) {
    const prefix =
        count === undefined
            ? events
            : events.slice(0, Number.isNaN(count) ? 0 : Math.max(0, Math.min(events.length, Math.floor(count))));
    const pd = derivePrefillDecode(prefix);
    const sp = coldShared(prefix);
    const full = prefillDecodeAt(events, count);
    const small = prefillDecodeCardAt(events, count);
    const kv = deriveSharedPrefixSummary(events, count);
    expect(small.kind).toBe("card-projection");
    expect("requests" in small).toBe(false);
    expect(small.recentRequests.length).toBeLessThanOrEqual(4);
    assertExact(full, pd, `${label}.full`);
    assertExact(fastCard(small), coldCard(pd), `${label}.card`);
    assertExact(kv, sp, `${label}.shared`);
    if (sp.streams.length > 0) {
        const lastStream = sp.streams[sp.streams.length - 1]!;
        assertExact(
            deriveSharedPrefixSummary(events, count, lastStream.streamKey),
            { streams: [lastStream], recent: sp.recent },
            `${label}.stream`,
        );
    }
    return { full, small, kv };
}

function makeRng(seed: number) {
    let state = seed;
    const next = () => {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return state >>> 0;
    };
    return {
        next,
        pick<T>(xs: readonly T[]): T {
            return xs[next() % xs.length]!;
        },
    };
}

const PRODUCERS = [
    { name: "SI", version: "1", node_id: "n0", instance_id: "p0" },
    { name: "SI", version: "1", node_id: "n1", instance_id: "p1" },
    { name: "__proto__", version: "1", node_id: 'n\n"2' },
] as const;

function makeEvent(
    i: number,
    eventType: string,
    requestId: string | null,
    attributes: Record<string, unknown>,
    producer: ObservatoryEvent["producer"] = PRODUCERS[0]!,
    monoNs = i * 1_000_000,
    sessionId = "s",
): ObservatoryEvent {
    return {
        schema: "sonder.observatory.event/1",
        event_id: `e${i}`,
        sequence: i,
        event_type: eventType,
        wall_time: "2026-12-26T00:00:00Z",
        mono_ns: monoNs,
        session_id: sessionId,
        producer,
        request_id: requestId,
        attributes,
    };
}

function makeStore(limit = 250_000): SessionStore {
    const s = new SessionStore({ maxLiveEvents: limit, maxLiveBytes: 256 * 1024 * 1024 });
    s.reset("live", "wave14a");
    return s;
}

class FakeNode {
    children: FakeNode[] = [];
}
class FakeText extends FakeNode {
    constructor(public textContent: string) {
        super();
    }
}
class FakeElement extends FakeNode {
    attrs = new Map<string, string>();
    constructor(public tagName: string) {
        super();
    }
    setAttribute(k: string, v: string): void {
        this.attrs.set(k, v);
    }
    getAttribute(k: string): string | null {
        return this.attrs.get(k) ?? null;
    }
    append(...nodes: (FakeNode | string)[]): void {
        for (const n of nodes) {
            this.children.push(typeof n === "string" ? new FakeText(n) : n);
        }
    }
    replaceChildren(...nodes: (FakeNode | string)[]): void {
        this.children = [];
        this.append(...nodes);
    }
    addEventListener(): void {}
    set textContent(v: string) {
        this.children = [new FakeText(v)];
    }
    get textContent(): string {
        return this.children
            .map((c) => (c instanceof FakeText ? c.textContent : (c as FakeElement).textContent))
            .join("");
    }
    find(pred: (el: FakeElement) => boolean): FakeElement | undefined {
        if (pred(this)) {
            return this;
        }
        for (const c of this.children) {
            if (c instanceof FakeElement) {
                const hit = c.find(pred);
                if (hit) {
                    return hit;
                }
            }
        }
        return undefined;
    }
    byTestId(id: string): FakeElement | undefined {
        return this.find((el) => el.getAttribute("data-testid") === id);
    }
}

describe("Wave-14A exact ordered folds, rank tries, and occupancy masks", () => {
    it("preserves exact IEEE-754 left-fold rounding across 2^53 + 1 + 1 and subnormal boundaries", () => {
        const fold = new OrderedBinary64Sums();
        const slots = [2 ** 53, 1, 1];
        slots.forEach((v, i) => fold.put(i, v));
        // Left-fold: ((2^53 + 1) + 1) === 2^53 (NOT 2^53 + 2).
        expect(Object.is(fold.value(), 2 ** 53)).toBe(true);
        // Replace slot 0 across >1 page so translation tables execute.
        const big = new OrderedBinary64Sums();
        const arr: number[] = new Array<number>(64).fill(0);
        arr[0] = 2 ** 53;
        arr[40] = 1;
        arr[41] = 1;
        arr.forEach((v, i) => big.put(i, v));
        expect(Object.is(big.value(), arr.reduce((x, y) => x + y, 0))).toBe(true);
        arr[0] = 2 ** 53 + 2;
        big.put(0, arr[0]);
        expect(Object.is(big.value(), arr.reduce((x, y) => x + y, 0))).toBe(true);

        const rng = makeRng(0x1460ab);
        const sub = 2 ** -1022;
        const distributions = [
            [0, -0, 0.1, 0.2, 0.3, 1000 / 7, 1e-12],
            [0, 0.5, 1, 2, 3, 2 ** 53, 2 ** 53 - 1, 2 ** -53, 2 ** -52],
            [0, sub * 0.001, sub - Number.MIN_VALUE, Number.MIN_VALUE, 3 * Number.MIN_VALUE],
            [0, 1e-300, 1e-205, 1e-13, 1, 1e45, 1e200, 1e300],
            [0, Number.MAX_VALUE, Number.POSITIVE_INFINITY, -0, 2 ** 971],
        ];
        for (const dist of distributions) {
            const sum = new OrderedBinary64Sums();
            const a: number[] = [];
            for (let i = 0; i < 1057; i += 1) {
                a[i] = rng.pick(dist);
                sum.put(i, a[i]!);
                if (i > 0 && i % 32 === 0) {
                    a[2] = rng.pick(dist);
                    sum.put(2, a[2]!);
                }
            }
            for (let j = 0; j < 200; j += 1) {
                const i = rng.next() % a.length;
                a[i] = rng.pick(dist);
                sum.put(i, a[i]!);
                assertExact(sum.value(), a.reduce((x, y) => x + y, 0), `sum/${j}`);
            }
        }
        for (const k of [-1022, -900, -1, 0, 50, 900, 1023]) {
            const sum = new OrderedBinary64Sums();
            const a: number[] = [];
            const base = 2 ** k;
            const ulp = 2 ** (k - 52);
            for (let i = 0; i < 320; i += 1) {
                a[i] = i === 0 ? base : rng.pick([0, ulp / 2, ulp * 1.5, ulp, ulp * 2.5]);
                sum.put(i, a[i]!);
            }
            for (const x of [base + ulp, (base - 64 * ulp) * 2, base, 0, Number.POSITIVE_INFINITY, 0]) {
                sum.put(0, x);
                a[0] = x;
                assertExact(sum.value(), a.reduce((t, v) => t + v, 0), `tie/${k}`);
            }
        }
    });

    it("matches Float64Array.sort percentiles across 1,200 inserts/deletes including NaN, -0, Infinity, and MIN_VALUE", () => {
        const rng = makeRng(0x51a04);
        const ranks = new Binary64RankTrie();
        const xs: number[] = [];
        const special = [0, -0, 0.1, 0.2, 7, 1e-100, 1e200, 1e308, Number.POSITIVE_INFINITY, Number.NaN, Number.MIN_VALUE];
        for (let i = 0; i < 1200; i += 1) {
            if (xs.length > 0 && rng.next() % 3 === 0) {
                const [old] = xs.splice(rng.next() % xs.length, 1);
                ranks.change(old!, -1);
            } else {
                const x = rng.next() % 2 === 0 ? rng.pick(special) : rng.next() / 35;
                xs.push(x);
                ranks.change(x, 1);
            }
            const sorted = Float64Array.from(xs, (x) => (x * 1e6) / 1e6).sort();
            const pickPct = (p: number): number | null => {
                if (xs.length === 0) {
                    return null;
                }
                const v = sorted[Math.ceil(xs.length * p) - 1]!;
                return v === 0 ? 0 : v;
            };
            assertExact(
                ranks.stats(),
                { count: xs.length, p50Ms: pickPct(0.5), p95Ms: pickPct(0.95), maxMs: pickPct(1) },
                `rank/${i}`,
            );
        }
    });

    it("finds predecessors across 32-bit word and multi-level occupancy mask boundaries", () => {
        const mask = new BitOccupancyMask();
        expect(mask.last(1000)).toBe(-1);
        for (const i of [0, 31, 32, 1023, 1024, 40_000]) {
            mask.set(i, true);
        }
        expect(mask.last(40_000)).toBe(40_000);
        expect(mask.last(39_999)).toBe(1024);
        mask.set(40_000, false);
        expect(mask.last(50_000)).toBe(1024);
        expect(mask.last(1023)).toBe(1023);
        expect(mask.last(31)).toBe(31);
        expect(mask.last(0)).toBe(0);
        mask.set(0, false);
        expect(mask.last(0)).toBe(-1);
    });
});

describe("Wave-14A differential Object.is suite (prefillDecode + sharedPrefix)", () => {
    it("matches cold reference across 256 seeded histories (appends, merges, drops, rewinds, mutations, plain arrays, resets)", () => {
        const rng = makeRng(0x1460ab);
        const eventTypes = [
            "request.started", "request.started", "request.started", "request.completed", "request.failed",
            "request.cancelled", "inference.prefill.started", "inference.prefill.completed", "inference.decode.started",
            "inference.token.generated", "inference.decode.completed", "backend.timing.prefill", "backend.timing.decode",
            "model.load.completed", "backend.model.load.reported", "model.unload", "session.created", "backend.metrics.sample",
            "kv.pool.configured", "kv.usage", "kv.sequence.usage", "scheduler.batch.done", "inference.sampling.candidates",
            "cplm.report", "backend.sidecar.load", "irrelevant",
        ];
        const bad = [Number.NaN, -0, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, "1", null, undefined, [], {}, true];
        const numeric = (v: number) => (rng.next() % 3 ? v : rng.pick(bad));
        const models = ["m", "old", "constructor", "-", "β", null];
        const sidecar = () => ({
            cplm_lex_format: rng.pick(["csr_v1", " csr_u32 ", "dense_v1", "rans_v1", " rans_v1 ", "constructor", "bad", null]),
            cplm_lex_resident_bytes: numeric(240),
            cplm_lex_dense_bytes: numeric(rng.pick([0, 200, 4800])),
            cplm_dirichlet_lam_bi: numeric(0.01),
            cplm_spec_tau: numeric(rng.pick([0, 1, 64, 65, 1.125])),
            cplm_spec_alpha: numeric(0.925),
        });
        const randomEvent = (i: number) => {
            const type = rng.pick(eventTypes);
            const a: Record<string, unknown> = {
                model: rng.pick(models),
                model_id: rng.pick([0, "01", 2, 10, 3, "x", undefined]),
                queue_ms: numeric(12),
                admission: { queue_ms: numeric(2.5) },
                reloaded: rng.next() % 8 === 0,
                resident: Boolean(rng.next() % 3),
                load_duration_ns: numeric(323_000_000),
                load_ms: numeric(120),
                prompt_tokens: numeric(60),
                backend_cached_tokens: numeric(60),
                prompt_eval_count: numeric(43),
                prompt_eval_cached_count: numeric(2),
                prompt_eval_duration_ns: numeric(31_234_567),
                prefill_ms: numeric(7.3),
                ttft_ms: numeric(1001),
                prompt_tokens_per_sec: numeric(72.2),
                backend_prompt_eval_ms: numeric(0.2),
                count: numeric(3),
                unit: rng.pick([undefined, "token", "chunk"]),
                eval_count: numeric(11),
                eval_duration_ns: numeric(300_000),
                completion_tokens: numeric(12),
                token_counts_from_backend: true,
                backend_eval_ms: numeric(1.1),
                backend_tokens_per_sec: numeric(90),
                total_ms: numeric(2002),
                status: "ok",
                metrics: { prompt_tokens_seconds: numeric(8.2), predicted_tokens_seconds: numeric(11) },
                cplm_copy_gate: numeric(1.0000005),
                cplm_novel_lex_alpha: numeric(0.25),
                cplm_support_tilt: numeric(-2.0000005),
                cplm: sidecar(),
                cplm_sidecar: sidecar(),
                shared_prefix_decode: {
                    coalesced_agents: numeric(2),
                    shared_prefix_len: numeric(31),
                    kv_bytes_saved: numeric(rng.pick([120, Number.MAX_SAFE_INTEGER])),
                    fused_decode_agents: numeric(4),
                    executed_kv_bytes_saved: numeric(128),
                    planned_saved_kv_bytes: numeric(312),
                    kv_token_reads_saved: numeric(300),
                    kv_tile_quant: rng.pick(["Q4_K", "kvarn_q8_0", "__proto__"]),
                    fused_decode_steps: numeric(3),
                },
            };
            if (rng.next() % 2) {
                a.cplm_spec_alpha = numeric(-0);
            }
            if (rng.next() % 3 === 0) {
                a.cumulative = true;
            }
            return makeEvent(
                i,
                type,
                rng.pick(["a", "a", "b", "c", null, "", "__proto__"]),
                rng.next() % 9 ? a : {},
                rng.pick([PRODUCERS[0]!, PRODUCERS[0]!, ...PRODUCERS]),
                i * 1_000_000,
                rng.pick(["s", "s", "a|b"]),
            );
        };

        for (let trial = 0; trial < 256; trial += 1) {
            const label = `random/${trial}`;
            const limit = 44 + (rng.next() % 37);
            const s = makeStore(limit);
            let id = 1;
            const take = (n: number) => Array.from({ length: n }, () => randomEvent(id++));
            const side = {
                cplm_lex_format: "rans_v1",
                cplm_lex_resident_bytes: 25,
                cplm_lex_dense_bytes: 100,
                cplm_spec_tau: 1.75,
                cplm_spec_alpha: -0,
                cplm_dirichlet_lam_bi: 0.4,
            };
            const input = [
                makeEvent(id++, "request.started", "a", { prompt_tokens: 30, queue_ms: -0 }),
                makeEvent(id++, "inference.prefill.completed", "a", { prefill_ms: 3.7, ttft_ms: -0 }),
                makeEvent(id++, "inference.token.generated", "a", { cplm_copy_gate: Number.NaN, cplm_support_tilt: -0 }),
                makeEvent(id++, "inference.decode.completed", "a", { cplm_sidecar: side, kv_bytes_saved: 11 }),
                makeEvent(id++, "request.started", "b", { prompt_tokens: Number.NaN }),
                makeEvent(id++, "inference.prefill.completed", "b", { ttft_ms: -0, prefill_ms: Number.POSITIVE_INFINITY }),
            ];
            s.append(structuredClone(input));
            input[0]!.attributes.prompt_tokens = 9;
            side.cplm_spec_tau = 0;
            const pinned = s.events;
            const out = check(pinned, `${label}/malformed`);
            expect(out.full.requests[0]!.promptTokens).toBe(30);
            expect(out.kv.streams[0]!.latestExtended!.specTau).toBe(1.75);
            expect(out.kv.streams[0]!.latestExtended!.lexFormat).toBe("rans_v1");
            expect(Object.is(out.full.requests[1]!.ttftMs, -0)).toBe(true);

            // Mutate caller-owned outputs aggressively; index must stay uncorrupted.
            out.full.requests[0]!.promptTokens = rng.next();
            out.full.requests.reverse();
            out.full.ttft.all.count = -1;
            out.small.recentRequests[0]!.model = "edited";
            out.small.decode.latency.p95Ms = Number.NaN;
            out.kv.streams[0]!.summary!.kvBytesSaved = -1;
            out.kv.streams[0]!.latestExtended!.lexFormat = "dense_v1";
            out.kv.recent[0]!.token!.supportTilt = Number.POSITIVE_INFINITY;
            out.kv.recent.length = 0;
            const stable = check(s.events, `${label}/mutation`);
            const frozenCopy = structuredClone(stable);

            for (let j = 0; j < 4; j += 1) {
                const batch = take(2 + (rng.next() % 5));
                s.append(batch);
                const beforeP = prefillDecodeIndexStats().events;
                const beforeK = sharedPrefixIndexStats().events;
                check(s.events, `${label}/ext${j}`);
                expect(prefillDecodeIndexStats().events - beforeP).toBe(batch.length);
                expect(sharedPrefixIndexStats().events - beforeK).toBe(batch.length);
            }

            const tail = s.events;
            s.append([tail[tail.length - 1]!, tail[0]!]);
            expect(s.events).toBe(tail);
            check(s.events, `${label}/dup`);
            check(pinned, `${label}/pinned`);
            assertExact(stable, frozenCopy, `${label}/saved`);
            check(tail, `${label}/cursor`, rng.pick([Number.NaN, -1, 0, 3.9, tail.length - 1]));
            check(tail, `${label}/afterCursor`, Number.POSITIVE_INFINITY);

            const late = randomEvent(id++);
            late.mono_ns = (2 + (rng.next() % 4)) * 1_000_000 + 500;
            const copies = s.historyCopies;
            s.append([randomEvent(id++), late]);
            expect(s.historyCopies).toBe(copies + 1);
            check(s.events, `${label}/merge`);
            expect(sharedPrefixIndexStats().lastDelta).toBe(0);
            check(tail, `${label}/oldTail`);

            const beforeDrop = s.events;
            s.append(take(limit - beforeDrop.length + 1 + (rng.next() % 10)));
            expect(s.droppedByRetention).toBeGreaterThan(0);
            const buildsP = prefillDecodeIndexStats().builds;
            const buildsK = sharedPrefixIndexStats().builds;
            check(s.events, `${label}/drop`);
            expect(prefillDecodeIndexStats().builds).toBe(buildsP + 1);
            expect(sharedPrefixIndexStats().builds).toBe(buildsK + 1);
            check(beforeDrop, `${label}/oldWindow`);

            const raw = structuredClone(s.events.slice());
            if (trial % 2 === 0) {
                markOrdered(raw);
            }
            check(raw, `${label}/plain`);
            raw[2] = makeEvent(id++, "request.started", "mut", { prompt_tokens: rng.next() });
            raw[3]!.attributes.ttft_ms = -0;
            raw.length -= 1 + (rng.next() % 8);
            check(raw, `${label}/inPlace`);

            s.reset("live", "reset");
            check(s.events, `${label}/empty`);
            s.append(take(3));
            check(s.events, `${label}/reset`);
        }
    }, 30_000);

    it("provides ES2024 Map.groupBy fallback parity for legacy Node 20 Vitest error formatting", () => {
        const keyNaN = Number.NaN;
        const grouped = groupByToMap(
            [
                { k: "a", v: 1 },
                { k: -0, v: 2 },
                { k: 0, v: 3 },
                { k: keyNaN, v: 4 },
                { k: Number.NaN, v: 5 },
                { k: "a", v: 6 },
            ],
            (item, idx) => (idx === 5 ? item.k : item.k),
        );
        expect(grouped.get("a")?.map((x) => x.v)).toEqual([1, 6]);
        expect(grouped.get(0)?.map((x) => x.v)).toEqual([2, 3]);
        expect(grouped.get(Number.NaN)?.map((x) => x.v)).toEqual([4, 5]);
        expect(typeof (Map as { groupBy?: unknown }).groupBy).toBe("function");
    });

    it("poisons and rebuilds on injected read failures across both retry and transfer", () => {
        let seq = 0;
        const add = (type: string, rid: string | null, a: Record<string, unknown>) =>
            makeEvent(++seq, type, rid, a, PRODUCERS[0]!);
        const startFaultsP = prefillDecodeIndexStats().faults;
        const startFaultsK = sharedPrefixIndexStats().faults;
        for (const mode of ["retry", "transfer"] as const) {
            const s = makeStore();
            s.append([add("request.started", "p", { prompt_tokens: 9 })]);
            check(s.events, "before-fault");
            let armed = false;
            const trap = add("inference.decode.completed", "p", { backend_eval_ms: 2.25, completion_tokens: 8, kv_bytes_saved: 6 });
            const origEval = attributesMod.backendEvalMs;
            const evalSpy = vi.spyOn(attributesMod, "backendEvalMs").mockImplementation((ev) => {
                if (armed && ev.event_id === trap.event_id) {
                    throw new Error("injected read failure");
                }
                return origEval(ev);
            });
            const origNote = SharedPrefixStreamState.prototype.note;
            const spSpy = vi.spyOn(SharedPrefixStreamState.prototype, "note").mockImplementation(function (
                this: SharedPrefixStreamState,
                ev,
            ) {
                if (armed && ev.event_id === trap.event_id) {
                    throw new Error("injected read failure");
                }
                return origNote.call(this, ev);
            });
            s.append([add("inference.decode.completed", "p", { kv_bytes_saved: 14 }), trap]);
            armed = true;
            try {
                expect(() => prefillDecodeAt(s.events)).toThrow(/injected read failure/);
                expect(() => deriveSharedPrefixSummary(s.events)).toThrow(/injected read failure/);
            } finally {
                armed = false;
                evalSpy.mockRestore();
                spSpy.mockRestore();
            }
            if (mode === "transfer") {
                s.append([add("request.completed", "p", {})]);
            }
            const buildsP = prefillDecodeIndexStats().builds;
            const buildsK = sharedPrefixIndexStats().builds;
            const healed = check(s.events, `healed-${mode}`);
            expect(healed.kv.streams[0]!.summary!.kvBytesSaved).toBe(20);
            expect(prefillDecodeIndexStats().builds).toBe(buildsP + 1);
            expect(sharedPrefixIndexStats().builds).toBe(buildsK + 1);
        }
        expect(prefillDecodeIndexStats().faults - startFaultsP).toBe(2);
        expect(sharedPrefixIndexStats().faults - startFaultsK).toBe(2);
    });

    it("handles duplicate restarts, late session labels, and 1,080-request occupancy mask gaps", () => {
        const s = makeStore();
        let seq = 0;
        const add = (type: string, rid: string | null, a: Record<string, unknown>, ns?: number) =>
            makeEvent(++seq, type, rid, a, PRODUCERS[0]!, ns);
        const batch: ObservatoryEvent[] = [];
        for (let j = 0; j < 1080; j += 1) {
            const r = `r${j}`;
            batch.push(add("request.started", r, { prompt_tokens: j + 1 }));
            if (j < 73 || j === 1025) {
                batch.push(add("inference.prefill.completed", r, { prefill_ms: (j + 1) / 37, ttft_ms: j / 3 }));
                batch.push(add("inference.decode.completed", r, { backend_eval_ms: (j + 1) / 13, completion_tokens: j + 1 }));
            }
        }
        s.append(batch);
        check(s.events, "long-holes");
        s.append([
            add("request.started", "r1025", {}),
            add("request.started", "r72", {}),
            add("inference.prefill.completed", "r1", { prefill_ms: 1e15, ttft_ms: 0.1 }),
            add("inference.decode.completed", "r1", { backend_eval_ms: 8.01, completion_tokens: 777 }),
        ]);
        check(s.events, "early-replace");
        s.append([
            add("session.created", null, { model: "late-session-model" }),
            add("session.created", null, { model: "ignored-second-model" }),
        ]);
        const afterLate = check(s.events, "late-session");
        expect(afterLate.full.requests[0]!.model).toBe("late-session-model");
        expect(afterLate.small.recentRequests).toHaveLength(4);
    });
});

describe("Wave-14A rans_v1 CPLM badge and Wave-13 lane04 Rank 9 & Rank 10 seams", () => {
    const origDocument = (globalThis as { document?: unknown }).document;
    beforeEach(() => {
        (globalThis as { document?: unknown }).document = {
            createElement: (tag: string) => new FakeElement(tag),
            createTextNode: (text: string) => new FakeText(text),
        };
    });
    afterEach(() => {
        if (origDocument === undefined) {
            delete (globalThis as { document?: unknown }).document;
        } else {
            (globalThis as { document?: unknown }).document = origDocument;
        }
    });

    it("recognizes rans_v1 in CPLM sidecar allowlist and renders the Inspector badge", () => {
        expect(readCplmLexFormat("rans_v1")).toBe("rans_v1");
        expect(readCplmLexFormat("  rans_v1  ")).toBe("rans_v1");
        expect(readCplmLexFormat("rans_v2")).toBeNull();
        expect(readCplmLexFormat("constructor")).toBeNull();
        expect(
            formatCplmLexFormatText({
                lexFormat: "rans_v1",
                lexResidentBytes: 3_520_000,
                lexDenseBytes: 9_190_000,
                lexCompressionRatio: 9_190_000 / 3_520_000,
            }),
        ).toBe("rans_v1 · 3.36 MiB (2.6x vs 8.76 MiB)");

        const ev = makeEvent(1, "cplm.sidecar.loaded", null, {
            cplm_sidecar: {
                cplm_lex_format: "rans_v1",
                cplm_lex_resident_bytes: 3_520_000,
                cplm_lex_dense_bytes: 9_190_000,
                cplm_dirichlet_lam_bi: 0.35,
            },
        });
        const root = new FakeElement("div");
        root.replaceChildren(
            ...(renderInspector(ev, [ev], {
                relativeTime: () => "+1ms",
                onSelect: () => undefined,
                onClose: () => undefined,
            }) as unknown as FakeNode[]),
        );
        const badge = root.byTestId("cplm-lex-ram-badge");
        expect(badge?.textContent).toBe("rans_v1 · 3.36 MiB (2.6x vs 8.76 MiB)");
        expect(root.byTestId("cplm-sidecar-telemetry")?.textContent).toContain("61.7% resident RAM saved");
    });

    it("Rank 9: surfaces active tensor keyframe sequence on tensor table counts and resets cleanly on remap", () => {
        const file = { model: "m", model_file: "m.gguf" };
        const mapped = { ...file, architecture: "llama", layer_count: 2 };
        const tensorPart = (seq: number, tableSeq: number, ratio: number) =>
            makeEvent(seq, "xray.model.tensors", null, {
                ...file,
                table_seq: tableSeq,
                part: 0,
                parts: 1,
                tensor_count: 1,
                tensors: [{ tensor: "blk.0.attn_q.weight", layer: 0, group: "attn", type: "Q4_K", bytes: 4096, resident_ratio: ratio, hard_faults_total: 0, hard_fault_bytes_total: 0 }],
            });
        const events = [
            makeEvent(1, "xray.model.mapped", null, mapped),
            tensorPart(2, 7, 0.5),
            // Completion order wins: keyframe #5 completing after #7 becomes the active table.
            tensorPart(3, 5, 0.25),
        ];
        const first = buildXray3dView(events);
        expect(first.models[0]!.tableSeq).toBe(5);
        expect(tableCountText(1, "tensors", false, false, false, first.models[0]!.tableSeq)).toBe(
            "1 tensor · keyframe #5 · file order",
        );
        expect(tableCountText(12, "layers", false, true, true, first.models[0]!.tableSeq)).toBe(
            "12 layer cells · file order",
        );
        expect(tableCountText(1, "tensors", true, false, false, null)).toBe("1 tensor");

        // Unmap + remap resets keyframe sequence cleanly back to #1.
        const remapped = [
            ...events,
            makeEvent(4, "xray.model.unmapped", null, mapped),
            makeEvent(5, "xray.model.mapped", null, mapped),
            tensorPart(6, 1, 0.9),
        ];
        const second = buildXray3dView(remapped);
        expect(second.models[0]!.tableSeq).toBe(1);
        expect(tableCountText(1, "tensors", true, true, true, second.models[0]!.tableSeq)).toBe(
            "1 tensor · keyframe #1 · scroll sideways for layer, group, type and GPU / CPU",
        );
    });

    it("Rank 10: distinguishes qualified producer KV sharing capability note from independent cell-sum overlap warning", () => {
        const base = {
            observedMs: 10,
            atNs: 10_000_000,
            delivery: "direct" as const,
            nCtx: 4096,
            dropped: 0,
            truncated: false,
        };
        const belowCap = sequenceOwnerText(
            {
                ...base,
                sharedPossible: true,
                sequences: [
                    { seqId: 0, state: "active", cells: 1024, requestId: "r1", idleMs: null },
                    { seqId: 1, state: "active", cells: 1024, requestId: "r2", idleMs: null },
                ],
            },
            null,
        );
        expect(belowCap).toContain("producer reports sequences may share KV cells");
        expect(belowCap.join(" ")).not.toContain("lengths add up to more than the pool");

        const noShareFlag = sequenceOwnerText(
            {
                ...base,
                sharedPossible: false,
                sequences: [{ seqId: 0, state: "active", cells: 1024, requestId: "r1", idleMs: null }],
            },
            null,
        );
        expect(noShareFlag).toContain("producer reports sequences do not share KV cells");

        const unknownFlag = sequenceOwnerText(
            {
                ...base,
                sharedPossible: null,
                sequences: [{ seqId: 0, state: "active", cells: 1024, requestId: "r1", idleMs: null }],
            },
            null,
        );
        expect(unknownFlag.join(" ")).not.toContain("share KV cells");

        const overlap = sequenceOwnerText(
            {
                ...base,
                sharedPossible: null,
                sequences: [
                    { seqId: 0, state: "active", cells: 3000, requestId: "r1", idleMs: null },
                    { seqId: 1, state: "active", cells: 3000, requestId: "r2", idleMs: null },
                ],
            },
            null,
        );
        expect(overlap).toContain("sequences share cells, so their lengths add up to more than the pool");
    });
});
