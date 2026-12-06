import { describe, expect, it } from "vitest";
import { derivePipeline } from "../../src/inference3d/derive";
import { buildEntityRows } from "../../src/inference3d/panelEntities";
import type { KvPool } from "../../src/inference3d/model";
import { validateEvent } from "../../src/protocol/validate";
import { at } from "../helpers";

const p = { name: "sonder-inference", node_id: "n1", instance_id: "i1", version: "test", role: "inference" };
const ev = (ms: number, type: string, attributes: Record<string, unknown>) => at(ms, type, { producer: p, attributes });

type Seq = Record<string, unknown>;
const active = (seq_id: number, request_id: string | undefined, cells = 100): Seq => ({ seq_id, state: "active", cells, pos_min: 0, pos_max: cells - 1, ...(request_id ? { request_id } : {}) });
const idle = (seq_id: number, extra: Seq = {}, cells = 100): Seq => ({ seq_id, state: "idle", cells, pos_min: 0, pos_max: cells - 1, ...extra });
const empty = (seq_id: number): Seq => ({ seq_id, state: "empty", cells: 0 });

const usage = (ms: number, sequences: unknown[], extra: Seq = {}) =>
    ev(ms, "kv.sequence.usage", {
        scope: "physical", backend: "llamacpp", model_id: 1, model: "chat.gguf", observed_ms: ms * 1000,
        n_ctx: 4096, n_ctx_seq: 4096, n_seq: 1, kv_unified: true, shared_possible: false, delivery: "direct",
        sequences, sequences_truncated: false, ...extra,
    });

const pool = (events: ReturnType<typeof ev>[]): KvPool => derivePipeline(events).kvPools[0]!;
const rowOf = (events: ReturnType<typeof ev>[]) => [...buildEntityRows(derivePipeline(events), events, () => "0s").values()].find((r) => r.kind === "KV pool")!;
const lines = (events: ReturnType<typeof ev>[]) => rowOf(events).measures;
const configured = (ms: number, extra: Seq = {}) =>
    ev(ms, "kv.pool.configured", { scope: "physical", model_id: 1, model: "chat.gguf", n_ctx: 4096, type_k: "f16", type_v: "f16", total_bytes: 4096, bytes_per_token: 1, device: "gpu", ...extra });

describe("kv.sequence.usage: owner text", () => {
    it("the fixture event is a valid envelope", () => {
        expect(validateEvent(usage(1, [active(0, "r1")])).ok).toBe(true);
    });

    it("0 sequences: says none were reported", () => {
        expect(lines([configured(1), usage(2, [])])).toContain("no sequences reported");
    });

    it("one active sequence names the request", () => {
        const m = lines([usage(1, [active(0, "req-7")])]);
        expect(m).toContain("Sequence 0: in use by request req-7");
    });

    it("one active sequence without a request id", () => {
        expect(lines([usage(1, [active(0, undefined)])])).toContain("Sequence 0: in use, request not reported");
    });

    it("one idle sequence says idle at last report, with the report's age and a long idle time scaled", () => {
        const rowAt = (ms: number, extra: Seq, nowMs?: number) => {
            const events = [usage(ms, [idle(0, extra)])];
            const m = derivePipeline(events, nowMs === undefined ? {} : { nowNs: nowMs * 1_000_000 });
            return [...buildEntityRows(m, events, () => "0s").values()].find((r) => r.kind === "KV pool")!.measures;
        };
        // At the report itself: no age, and a 0 s idle time is left out.
        expect(rowAt(1, { idle_ms: 0 })).toContain("Sequence 0: idle at last report");
        expect(rowAt(1, { idle_ms: 0 })).not.toContain(" ago");
        expect(rowAt(1, { idle_ms: 0 })).not.toContain("0 s");
        // The cursor 12 s later.
        expect(rowAt(1000, {}, 13000)).toContain("Sequence 0: idle at last report, 12 s ago");
        expect(rowAt(1000, {}, 1000 + 5 * 60_000)).toContain("idle at last report, 5 min ago");
        expect(rowAt(1000, {}, 1000 + 2 * 3600_000)).toContain("idle at last report, 2 h ago");
        // A real idle time stays, in a readable unit.
        expect(rowAt(1, { idle_ms: 42000 })).toContain("Sequence 0: idle 42 s at last report");
        expect(rowAt(1, { idle_ms: 7_200_000 })).toContain("idle 2 h at last report");
        expect(rowAt(1, { idle_ms: -3000 })).toContain("Sequence 0: idle at last report");
        // The producer no longer sends last_request_id: it is not read.
        expect(rowAt(1, { last_request_id: "req-secret" })).not.toContain("req-secret");
        expect(rowAt(1, { last_request_id: "req-secret" })).not.toContain("last request");
    });

    it("one empty sequence", () => {
        expect(lines([usage(1, [empty(0)])])).toContain("Sequence 0: empty");
    });

    it("several sequences: counts and at most 3 request ids, then 'and N more'", () => {
        const mixed = lines([usage(1, [active(0, "a"), active(1, "b"), idle(2), empty(3)])]);
        expect(mixed).toContain("4 sequences: 2 in use, 1 idle, 1 empty; in use by requests a, b");
        const many = lines([usage(1, [0, 1, 2, 3, 4].map((i) => active(i, `r${i}`, 10)))]);
        expect(many).toContain("5 sequences: 5 in use; in use by requests r0, r1, r2 and 2 more");
        expect(lines([usage(1, [active(0, "solo"), empty(1)])])).toContain("2 sequences: 1 in use, 1 empty; in use by request solo");
    });

    it("a cut list or dropped entries never read as the whole list", () => {
        const n = (count: number) => Array.from({ length: count }, (_, i) => empty(i));
        expect(lines([usage(1, n(65))])).toContain("at least 64 sequences: 64 empty");
        expect(lines([usage(1, n(65))])).not.toContain("; 64 sequences");
        expect(lines([usage(1, [empty(0), empty(1)], { sequences_truncated: true })])).toContain("at least 2 sequences: 2 empty");
        expect(lines([usage(1, [null, { seq_id: 0 }])])).toContain("no sequence could be read");
        expect(lines([usage(1, [null, { seq_id: 0 }])])).toContain("2 entries could not be read");
        expect(lines([usage(1, [null, { seq_id: 0 }])])).not.toContain("no sequences reported");
        const one = lines([usage(1, [active(0, "req-1"), null])]);
        expect(one).toContain("at least 1 sequence: 1 in use; in use by request req-1");
        expect(one).toContain("1 entry could not be read");
        expect(one).not.toContain("Sequence 0:");
    });

    it("a request id over 24 characters is cut in the middle, with the full id in the title", () => {
        const long = "req-" + "x".repeat(236);
        const events = [usage(1, [active(0, long)])];
        const row = rowOf(events);
        expect(row.measures).toContain("Sequence 0: in use by request req-xxxxxxxx…xxxxxxxxxxx");
        expect(row.measures).not.toContain(long);
        expect(row.title).toContain(long);
        const short = rowOf([usage(1, [active(0, "req-short")])]);
        expect(short.title).toBeUndefined();
        const many = rowOf([usage(1, [active(0, long), active(1, "b")])]);
        expect(many.measures).not.toContain(long);
        expect(many.title).toContain(long);
    });

    it("one entry per seq_id: the newest of a repeat wins", () => {
        const snap = pool([usage(1, [active(0, "a"), active(0, "b"), empty(1)])]).physical[0]!.sequences!;
        expect(snap.sequences.map((x) => [x.seqId, x.requestId])).toEqual([[0, "b"], [1, null]]);
    });

    it("batched delivery says updates are up to 10 s apart; direct does not", () => {
        expect(lines([usage(1, [empty(0)], { delivery: "batched" })])).toContain("updates up to 10 s apart");
        expect(lines([usage(1, [empty(0)])])).not.toContain("10 s apart");
    });

    it("sequences that share cells warn when their lengths exceed the pool", () => {
        const over = lines([usage(1, [active(0, "a", 3000), active(1, "b", 3000)], { n_seq: 2, shared_possible: true })]);
        expect(over).toContain("sequences share cells, so their lengths add up to more than the pool");
        expect(lines([usage(1, [active(0, "a", 2000), active(1, "b", 2000)])])).not.toContain("share cells");
    });

    it("the same text is on the row for the pool with no event in view: nothing new", () => {
        const base = [configured(1), ev(2, "kv.usage", { scope: "physical", model_id: 1, cells_used: 10, cells_total: 4096, bytes_used: 10, bytes_total: 4096, occupancy: 0.25 })];
        const before = lines(base);
        expect(before).not.toMatch(/Sequence|sequences/);
        expect(pool(base).physical[0]!.sequences).toBeNull();
        expect(lines([...base, usage(3, [active(0, "x")])]).startsWith(before)).toBe(true);
    });
});

describe("kv.sequence.usage: derive", () => {
    it("keeps 64 entries, drops the 65th and marks the list cut", () => {
        const n = (count: number) => Array.from({ length: count }, (_, i) => empty(i));
        expect(pool([usage(1, n(64))]).physical[0]!.sequences).toMatchObject({ dropped: 0, truncated: false });
        expect(pool([usage(1, n(64))]).physical[0]!.sequences!.sequences).toHaveLength(64);
        const cut = pool([usage(1, n(65))]).physical[0]!.sequences!;
        expect(cut.sequences).toHaveLength(64);
        expect(cut.truncated).toBe(true);
        expect(pool([usage(1, n(64), { sequences_truncated: true })]).physical[0]!.sequences!.truncated).toBe(true);
    });

    it("a slot reassigned between two events shows the newer owner", () => {
        const events = [usage(1, [active(0, "old")]), usage(2, [active(0, "new")])];
        expect(lines(events)).toContain("in use by request new");
        expect(lines(events)).not.toContain("request old");
    });

    it("all empty after a reset", () => {
        const events = [usage(1, [active(0, "a")]), usage(2, [empty(0)])];
        expect(lines(events)).toContain("Sequence 0: empty");
    });

    it("kv.pool.configured clears the snapshot and model.unload drops it", () => {
        const base = [usage(1, [active(0, "a")])];
        expect(pool(base).physical[0]!.sequences).not.toBeNull();
        const reconfigured = [...base, configured(2)];
        expect(pool(reconfigured).physical[0]!.sequences).toBeNull();
        expect(lines(reconfigured)).not.toContain("Sequence");
        const unloaded = [...base, ev(2, "model.unload", { model: "chat.gguf" })];
        expect(pool(unloaded).physical).toHaveLength(0);
    });

    it("a recording that starts mid-generation (no pool.configured) still shows the owner", () => {
        const m = lines([usage(1, [active(0, "mid")])]);
        expect(m).toContain("Sequence 0: in use by request mid");
    });

    it("two models keep their own snapshots, labelled by model", () => {
        const events = [
            usage(1, [active(0, "chat-req")]),
            usage(2, [idle(0, { idle_ms: 3000 })], { model_id: 2, model: "embed.gguf" }),
        ];
        const m = lines(events);
        expect(m).toContain("model chat.gguf: Sequence 0: in use by request chat-req");
        expect(m).toContain("model embed.gguf: Sequence 0: idle 3 s at last report");
    });

    it("a stale lower model_id of the same model is ignored", () => {
        const events = [usage(1, [active(0, "new")], { model_id: 2 }), usage(2, [active(0, "stale")], { model_id: 1 })];
        const phys = pool(events).physical;
        expect(phys.map((x) => x.modelId)).toEqual(["2"]);
        expect(lines(events)).toContain("request new");
        expect(lines(events)).not.toContain("stale");
    });

    it("a batched event older than the stored direct one does not overwrite it", () => {
        const direct = usage(1, [active(0, "direct-req")], { observed_ms: 5000 });
        const olderBatched = usage(2, [empty(0)], { delivery: "batched", observed_ms: 4000 });
        expect(lines([direct, olderBatched])).toContain("in use by request direct-req");
        expect(lines([direct, olderBatched])).not.toContain("10 s apart");
        const newerBatched = usage(3, [empty(0)], { delivery: "batched", observed_ms: 6000 });
        expect(lines([direct, newerBatched])).toContain("Sequence 0: empty");
        // A direct event always wins over a stored batched one.
        const batched = usage(1, [empty(0)], { delivery: "batched", observed_ms: 9000 });
        expect(lines([batched, usage(2, [active(0, "d")], { observed_ms: 8000 })])).toContain("in use by request d");
    });

    it("malformed entries are dropped and counted", () => {
        const snap = pool([usage(1, [active(0, "ok"), null, "x", { seq_id: 1, state: "weird", cells: 1 }, { seq_id: "2", state: "idle", cells: 1 }, { seq_id: 3, state: "idle" }, empty(4)])]).physical[0]!.sequences!;
        expect(snap.sequences.map((s) => s.seqId)).toEqual([0, 4]);
        expect(snap.dropped).toBe(5);
        expect(lines([usage(1, [active(0, "ok"), null])])).toContain("in use by request ok");
    });

    it("a missing sequences array is an empty snapshot, not a crash", () => {
        const e = usage(1, []);
        delete e.attributes.sequences;
        expect(pool([e]).physical[0]!.sequences!.sequences).toEqual([]);
    });

    it("a stream of only physical events still counts as physical (health snapshot rule unchanged)", () => {
        const events = [usage(1, [active(0, "a")])];
        const m = derivePipeline(events, {
            followLive: true,
            schedulers: new Map([["i1", { active: true, kv: { totalBlocks: 100, freeBlocks: 40, pinnedBlocks: null } }]]) as never,
        });
        expect(m.kvPools[0]).toMatchObject({ totalBlocks: 100, usedBlocks: 60 });
    });
});
