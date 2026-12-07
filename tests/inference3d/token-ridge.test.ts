/**
 * Token alternatives ridge (3D Inference): which rows the read model keeps
 * for the scene and the "Token alternatives" table, which request they come
 * from, and what the text says when token identities are missing.
 *
 * Node environment (no jsdom): the DOM renderers run against the small fake
 * DOM below, like tests/inference3d/token-probabilities.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { derivePipeline } from "../../src/inference3d/derive";
import { ollamaPoolFixture, tokenRidgeFixture } from "../../src/inference3d/fixtures";
import { MAX_RIDGE_REQUESTS, TOKEN_RIDGE_ROWS, type PipelineModel, type TokenRidgeRow } from "../../src/inference3d/model";
import {
    buildEntityRows,
    buildRidgeEntityRows,
    createTokenRidgeSection,
    renderTokenRidge,
    ridgeReadoutRow,
    ridgeViewDraws,
    ridgeViewEntityRows,
} from "../../src/inference3d/panelEntities";
import { renderLegend } from "../../src/inference3d/panelViews";
import {
    chooseTokenRidge,
    ridgeCandidatesText,
    ridgeColumnLabel,
    ridgeRowTone,
    ridgeToned,
    ridgeView,
    ridgeWords,
    ridgeWordsInput,
    RIDGE_TONE_MAX,
    sampledRankText,
    TOKEN_RIDGE_COLUMNS,
    tokenRidgeRowId,
    type RidgeView,
    type RidgeWords,
} from "../../src/inference3d/tokenRidge";
import { SCHEMA_ID, type ObservatoryEvent } from "../../src/protocol/events";

const INSTANCE = "tel-ridge-1";

/** Builds one producer stream's events in order (1 ms apart). */
class Recording {
    readonly events: ObservatoryEvent[] = [];

    push(
        type: string,
        attributes: Record<string, unknown> = {},
        opts: { request?: string | null; session?: string; instance?: string } = {},
    ): ObservatoryEvent {
        const seq = this.events.length;
        const instance = opts.instance ?? INSTANCE;
        const event: ObservatoryEvent = {
            schema: SCHEMA_ID,
            event_id: `${instance}-${seq}`,
            sequence: seq,
            event_type: type,
            wall_time: new Date(Date.UTC(2026, 11, 4, 9, 0, 0) + seq).toISOString(),
            mono_ns: 5_000_000_000_000 + seq * 1_000_000,
            session_id: opts.session ?? "sess-on",
            run_id: null,
            request_id: opts.request ?? null,
            agent_id: null,
            task_id: null,
            model_instance_id: "model-1",
            device_id: "cpu:0",
            producer: { name: "sonder-inference", version: "0.1.0", node_id: "devbox", instance_id: instance, role: "inference", synthetic: true },
            sampling: { level: "standard", sampled: true },
            attributes,
        };
        this.events.push(event);
        return event;
    }

    /** Two sessions on the stream: `sess-on` allows text, `sess-off` does not. */
    start(): this {
        this.push("backend.registered", { backend: "llamacpp", capabilities: ["streaming", "logprobs"] });
        this.push("session.created", { model: "fake-model", backend: "llamacpp", text_capture: "on" }, { session: "sess-on" });
        this.push("session.created", { model: "fake-model", backend: "llamacpp", text_capture: "off" }, { session: "sess-off" });
        return this;
    }

    /** A session that declares the given text capture policy, or none at all. */
    session(id: string, policy: string | null): this {
        this.push("session.created", { model: "fake-model", backend: "llamacpp", ...(policy === null ? {} : { text_capture: policy }) }, { session: id });
        return this;
    }

    request(id: string, session = "sess-on"): this {
        this.push("request.started", { kind: "generate", sampler: "backend" }, { request: id, session });
        return this;
    }

    /** A sampled token without a candidates event (stride or cap skipped it). */
    tokenOnly(request: string, index: number, session = "sess-on"): ObservatoryEvent {
        return this.push("inference.token.generated", { index, unit: "token", count: 1, probability: 0.5 }, { request, session });
    }

    /**
     * A sampled token and its candidates event. Candidate `c` of token `index` has id `1000 + index * 10 + c`
     * and text `w<index>_<c>`. `sampled` is the rank of the sampled token, or "outside" for an id that is not
     * among the candidates.
     */
    token(
        request: string,
        index: number,
        o: { probabilities?: number[]; ids?: boolean; text?: boolean; sampled?: number | "outside"; session?: string } = {},
    ): { token: ObservatoryEvent; candidates: ObservatoryEvent } {
        const probabilities = o.probabilities ?? [0.5, 0.2, 0.1];
        const ids = o.ids ?? true;
        const text = o.text ?? false;
        const sampled = o.sampled ?? 0;
        const session = o.session ?? "sess-on";
        const idOf = (c: number) => 1000 + index * 10 + c;
        const sampledId = sampled === "outside" ? 99_999 : idOf(sampled);
        const token = this.push(
            "inference.token.generated",
            {
                index,
                unit: "token",
                count: 1,
                probability: sampled === "outside" ? 0.01 : probabilities[sampled]!,
                ...(ids ? { token_id: sampledId } : {}),
                ...(text ? { text: sampled === "outside" ? "zz" : `w${index}_${sampled}` } : {}),
            },
            { request, session },
        );
        const candidates = this.push(
            "inference.sampling.candidates",
            {
                index,
                ...(ids ? { sampled_token_id: sampledId } : {}),
                candidates: probabilities.map((probability, c) => ({
                    ...(ids ? { token_id: idOf(c) } : {}),
                    probability,
                    ...(text ? { text: `w${index}_${c}` } : {}),
                })),
            },
            { request, session },
        );
        return { token, candidates };
    }
}

const requestEntity = (m: PipelineModel, requestId: string) => m.requests.find((r) => r.requestId === requestId)!;
/** The ridge shown when the request is selected. */
const ridgeOf = (m: PipelineModel, requestId: string) => chooseTokenRidge(m, requestEntity(m, requestId).id).rows;
const indexes = (rows: readonly TokenRidgeRow[]) => rows.map((r) => r.index);
/** The words for the ridge a selection brings up, in a view. */
const wordsOf = (m: PipelineModel, view: RidgeView = "pipeline", selected: string | null = null, toned = true): RidgeWords =>
    ridgeWords(ridgeWordsInput(m, chooseTokenRidge(m, selected), view, selected, toned));
const factsOf = (m: PipelineModel, requestId: string) => m.tokenRidgeFacts.get(requestEntity(m, requestId).id);

describe("token ridge: rows kept by the read model", () => {
    it("keeps the last 32 of 40 candidate-bearing tokens, oldest first and newest last", () => {
        const rec = new Recording().start().request("r1");
        for (let i = 0; i < 40; i += 1) {
            rec.token("r1", i);
        }
        const m = derivePipeline(rec.events);
        expect(TOKEN_RIDGE_ROWS).toBe(32);
        expect(m.tokenRidge).toHaveLength(32);
        expect(indexes(m.tokenRidge)).toEqual(Array.from({ length: 32 }, (_, i) => i + 8));
        expect(m.tokenRidge.every((r) => r.requestId === "r1")).toBe(true);
        expect(m.tokenRidge.at(-1)!.index).toBe(39);
    });

    it("carries the candidates in the order given with their probabilities, and both evidence events", () => {
        const rec = new Recording().start().request("r1");
        const { token, candidates } = rec.token("r1", 0, { probabilities: [0.6, 0.25, 0.1, 0.04] });
        const row = derivePipeline(rec.events).tokenRidge[0]!;
        expect(row.probabilities).toEqual([0.6, 0.25, 0.1, 0.04]);
        expect(row.eventId).toBe(token.event_id);
        expect(row.candidatesEventId).toBe(candidates.event_id);
        expect(tokenRidgeRowId(row)).toBe(`tok:${token.event_id}`);
    });

    it("uses the candidates event as the row's event when no token event carries a probability", () => {
        const rec = new Recording().start().request("r1");
        const candidates = rec.push(
            "inference.sampling.candidates",
            { index: 0, sampled_token_id: 7, candidates: [{ token_id: 7, probability: 0.9 }] },
            { request: "r1" },
        );
        const row = derivePipeline(rec.events).tokenRidge[0]!;
        expect(row.eventId).toBe(candidates.event_id);
        expect(row.candidatesEventId).toBe(candidates.event_id);
        expect(row.sampledRank).toBe(0);
    });

    it("skips tokens without a candidates event instead of zero-filling them", () => {
        const rec = new Recording().start().request("r1");
        for (let i = 0; i < 8; i += 1) {
            if (i % 2 === 0) {
                rec.token("r1", i);
            } else {
                rec.tokenOnly("r1", i);
            }
        }
        const m = derivePipeline(rec.events);
        expect(indexes(m.tokenRidge)).toEqual([0, 2, 4, 6]);
        expect(m.tokenRidge.every((r) => r.probabilities.length === 3 && r.probabilities.every((p) => p > 0))).toBe(true);
    });

    it("has no ridge and throws nothing when the recording has no candidates events", () => {
        const m = derivePipeline(ollamaPoolFixture());
        expect(m.tokenRidge).toEqual([]);
        expect(m.tokenRidgeSources.size).toBe(0);
        expect(m.tokenRidgeKey).toBeNull();
        expect([...m.tokenRidgeFacts.values()].every((facts) => facts.events === 0)).toBe(true);
        expect(wordsOf(m)).toMatchObject({ sectionHidden: true, note: "", legend: [], summary: "", sceneLabel: "", button: { hidden: true, pressed: false } });
        expect(chooseTokenRidge(m, m.requests[0]!.id).rows).toEqual([]);
        expect(chooseTokenRidge(m, null).rows).toEqual([]);
        expect(derivePipeline([]).tokenRidge).toEqual([]);
    });

    it("follows the replay cursor backwards and forwards", () => {
        const rec = new Recording().start().request("r1");
        const marks: number[] = [];
        for (let i = 0; i < 5; i += 1) {
            marks.push(rec.token("r1", i).candidates.mono_ns);
        }
        const beforeAny = rec.events[3]!.mono_ns;
        expect(derivePipeline(rec.events, { nowNs: beforeAny }).tokenRidge).toEqual([]);
        expect(indexes(derivePipeline(rec.events, { nowNs: marks[2]! }).tokenRidge)).toEqual([0, 1, 2]);
        expect(indexes(derivePipeline(rec.events, { nowNs: marks[4]! }).tokenRidge)).toEqual([0, 1, 2, 3, 4]);
        expect(indexes(derivePipeline(rec.events, { nowNs: marks[0]! }).tokenRidge)).toEqual([0]);
    });

    it("keeps a full ridge per request although the token panel keeps only the last 40 tokens overall", () => {
        const rec = new Recording().start().request("r1").request("r2");
        for (let i = 0; i < 40; i += 1) {
            rec.token("r1", i);
            rec.token("r2", i);
        }
        const m = derivePipeline(rec.events);
        const r1 = ridgeOf(m, "r1");
        const r2 = ridgeOf(m, "r2");
        expect(r1).toHaveLength(32);
        expect(r2).toHaveLength(32);
        expect(indexes(r1)).toEqual(indexes(r2));
        expect(r1.at(-1)!.index).toBe(39);
    });
});

describe("token ridge: bounds of the read model", () => {
    it("keeps indexes 68 to 99 of a 100-token request, and trims what it holds for it", () => {
        const rec = new Recording().start().request("r1");
        for (let i = 0; i < 100; i += 1) {
            rec.token("r1", i);
        }
        const m = derivePipeline(rec.events);
        expect(indexes(m.tokenRidge)).toEqual(Array.from({ length: 32 }, (_, i) => i + 68));
        const source = m.tokenRidgeSources.get(requestEntity(m, "r1").id)!;
        expect(source.entries.size).toBeLessThanOrEqual(TOKEN_RIDGE_ROWS * 2);
        expect(source.entries.size).toBeGreaterThanOrEqual(TOKEN_RIDGE_ROWS);
    });

    it("keeps the ridges of the 128 requests with the most recent candidates out of 130", () => {
        const rec = new Recording().start();
        for (let r = 0; r < 130; r += 1) {
            rec.request(`r${r}`);
            rec.token(`r${r}`, 0);
        }
        // All 130 requests are in flight; the scene bound on those (MAX_ACTIVE_REQUESTS) is lifted so that r0 can be selected.
        const m = derivePipeline(rec.events, { maxFinished: 200, maxActive: 200 });
        expect(m.omittedActive).toBeUndefined();
        expect(MAX_RIDGE_REQUESTS).toBe(128);
        expect(m.tokenRidgeSources.size).toBe(128);
        const kept = new Set([...m.tokenRidgeSources.values()].map((source) => source.requestId));
        expect(kept.has("r0")).toBe(false);
        expect(kept.has("r1")).toBe(false);
        expect(kept.has("r2")).toBe(true);
        expect(kept.has("r129")).toBe(true);
        // A request whose ridge was dropped falls back to the default when selected.
        expect(chooseTokenRidge(m, requestEntity(m, "r0").id).rows).toBe(m.tokenRidge);
        // Its counts are still known, so the text can say why its rows are not the ones shown.
        expect(factsOf(m, "r0")).toMatchObject({ events: 1, readable: 1 });
        expect(m.tokenRidge[0]!.requestId).toBe("r2");
        expect(wordsOf(m, "pipeline", requestEntity(m, "r0").id).note).toContain(
            "The candidates of the selected request r0 are no longer kept (the 128 requests with the newest candidates events are); the rows are those of request r2.",
        );
    });

    it("keeps the ridge of a request in flight that the scene bound left out, and words it without that request's entity", () => {
        const rec = new Recording().start();
        for (let r = 0; r < 130; r += 1) {
            rec.request(`r${r}`);
        }
        // r0 and r1 report candidates first and nothing after, so they are the two requests in flight left undrawn.
        for (let r = 0; r < 130; r += 1) {
            rec.token(`r${r}`, 0);
        }
        const all = derivePipeline(rec.events, { maxActive: 200 });
        const m = derivePipeline(rec.events);
        expect(m.omittedActive).toBe(2);
        expect(m.requests).toHaveLength(128);
        expect(m.requests.some((r) => r.requestId === "r0" || r.requestId === "r1")).toBe(false);
        // Ridge sources are kept by their own bound (the 128 requests with the newest candidates), not by what is
        // drawn: r2 started first of those, so its rows are the default.
        const r2 = requestEntity(all, "r2").id;
        expect(m.tokenRidgeKey).toBe(r2);
        expect(m.tokenRidge.map((row) => row.requestId)).toEqual(["r2"]);
        // Selecting the id of a request that is not in the model falls back to the default and builds no selection.
        const r0 = requestEntity(all, "r0").id;
        expect(chooseTokenRidge(m, r0).rows).toBe(m.tokenRidge);
        expect(ridgeWordsInput(m, chooseTokenRidge(m, r0), "pipeline", r0, true).selection).toBeNull();
        expect(wordsOf(m, "pipeline", r0).note).toContain("Request r2: 1 candidates event at the cursor");
        expect(m.tokenRidgeFacts.get(r0)).toMatchObject({ events: 1, readable: 1 });
        expect(() => buildEntityRows(m, rec.events, () => "0s")).not.toThrow();
    });

    it("counts every candidates event of a request although only 32 rows are kept", () => {
        const rec = new Recording().start().request("r1");
        for (let i = 0; i < 100; i += 1) {
            rec.token("r1", i);
        }
        const m = derivePipeline(rec.events);
        expect(factsOf(m, "r1")).toEqual({ events: 100, readable: 100, newestOutputIndex: 99, outputEventsAfter: 0 });
        expect(wordsOf(m).note).toContain("Request r1: 100 candidates events at the cursor; 32 rows shown, newest first (at most 32).");
        expect(wordsOf(m, "ridge").summary).toBe("; token alternatives view: 32 rows of request r1");
    });

    it("counts a candidates event without a readable candidate, and builds no row from it", () => {
        const rec = new Recording().start().request("r1").request("r2").request("r3");
        rec.token("r1", 0);
        rec.push("inference.sampling.candidates", { index: 1, candidates: [] }, { request: "r1" });
        rec.push("inference.sampling.candidates", { index: 0, candidates: "none" }, { request: "r2" });
        const m = derivePipeline(rec.events);
        expect(m.tokenRidge).toHaveLength(1);
        expect(factsOf(m, "r1")).toMatchObject({ events: 2, readable: 1 });
        expect(factsOf(m, "r2")).toMatchObject({ events: 1, readable: 0 });
        expect(wordsOf(m).note).toContain("Request r1: 2 candidates events (1 without a readable candidate) at the cursor; 1 row shown, newest first (at most 32).");
        // A selected request whose own rows are not the ones shown: the note says why.
        expect(wordsOf(m, "pipeline", requestEntity(m, "r2").id).note).toContain(
            "The selected request r2 has 1 candidates event at the cursor, none with a readable candidate; the rows are those of request r1.",
        );
        expect(wordsOf(m, "pipeline", requestEntity(m, "r3").id).note).toContain(
            "The selected request r3 has no candidates events at the cursor; the rows are those of request r1.",
        );
        expect(wordsOf(m, "pipeline", requestEntity(m, "r1").id).note).not.toContain("The selected request");
        expect(wordsOf(m, "pipeline", "stage:decode").note).not.toContain("The selected");
    });

    it("replaces a row in place when the candidates event of a token is sent again", () => {
        const rec = new Recording().start().request("r1");
        rec.token("r1", 0);
        rec.token("r1", 1, { probabilities: [0.5, 0.2] });
        rec.token("r1", 2);
        const again = rec.push(
            "inference.sampling.candidates",
            { index: 1, sampled_token_id: 1010, candidates: [{ token_id: 1010, probability: 0.9 }, { token_id: 1011, probability: 0.05 }, { token_id: 1012, probability: 0.01 }] },
            { request: "r1" },
        );
        const m = derivePipeline(rec.events);
        expect(indexes(m.tokenRidge)).toEqual([0, 1, 2]);
        expect(m.tokenRidge[1]!.probabilities).toEqual([0.9, 0.05, 0.01]);
        expect(m.tokenRidge[1]!.candidatesEventId).toBe(again.event_id);
    });

    it("builds a ridge's rows once and hands out the same array", () => {
        const rec = new Recording().start().request("r1").request("r2");
        rec.token("r1", 0);
        rec.token("r2", 0);
        const m = derivePipeline(rec.events);
        expect(ridgeOf(m, "r2")).toBe(ridgeOf(m, "r2"));
        expect(ridgeOf(m, "r1")).toBe(m.tokenRidge);
    });
});

describe("token ridge: output newer than the front row", () => {
    const REACHED = /The request's output has reached #/;
    const ARRIVED = /arrived after its newest candidates event/;

    it("says how far the request's output has reached when candidates stopped before it (cap or stride)", () => {
        const rec = new Recording().start().request("r1");
        for (let i = 0; i < 5; i += 1) {
            rec.token("r1", i);
        }
        for (let i = 5; i < 8; i += 1) {
            rec.tokenOnly("r1", i);
        }
        const m = derivePipeline(rec.events);
        expect(m.tokenRidge.at(-1)!.index).toBe(4);
        expect(factsOf(m, "r1")).toEqual({ events: 5, readable: 5, newestOutputIndex: 7, outputEventsAfter: 3 });
        const note = wordsOf(m).note;
        expect(note).toContain("The request's output has reached #7; the newest token shown is #4.");
        expect(note).not.toMatch(ARRIVED);
    });

    it("says nothing while the front row is the newest token, whichever of its two events came first", () => {
        const tokenFirst = new Recording().start().request("r1");
        tokenFirst.token("r1", 0);
        tokenFirst.token("r1", 1);
        const first = derivePipeline(tokenFirst.events);
        expect(factsOf(first, "r1")).toMatchObject({ newestOutputIndex: 1, outputEventsAfter: 0 });
        expect(wordsOf(first).note).not.toMatch(REACHED);
        expect(wordsOf(first).note).not.toMatch(ARRIVED);

        // The candidates event first, then its own token event: one output event arrived after it, and it is the
        // front row's own token, so nothing is said.
        const candidatesFirst = new Recording().start().request("r1");
        candidatesFirst.push("inference.sampling.candidates", { index: 0, candidates: [{ probability: 0.7 }] }, { request: "r1" });
        candidatesFirst.tokenOnly("r1", 0);
        const second = derivePipeline(candidatesFirst.events);
        expect(factsOf(second, "r1")).toMatchObject({ newestOutputIndex: 0, outputEventsAfter: 1 });
        expect(wordsOf(second).note).not.toMatch(REACHED);
        expect(wordsOf(second).note).not.toMatch(ARRIVED);
    });

    it("is true between a token event and its candidates event", () => {
        const rec = new Recording().start().request("r1");
        rec.token("r1", 0);
        const pending = rec.tokenOnly("r1", 1);
        rec.push("inference.sampling.candidates", { index: 1, candidates: [{ probability: 0.7 }] }, { request: "r1" });
        expect(wordsOf(derivePipeline(rec.events, { nowNs: pending.mono_ns })).note).toContain(
            "The request's output has reached #1; the newest token shown is #0.",
        );
        expect(wordsOf(derivePipeline(rec.events)).note).not.toMatch(REACHED);
    });

    it("without indexes only says how many output events arrived after the newest candidates event", () => {
        const rec = new Recording().start().request("r1");
        rec.push("inference.sampling.candidates", { candidates: [{ probability: 0.7 }] }, { request: "r1" });
        rec.push("inference.token.generated", { unit: "token", count: 1, probability: 0.5 }, { request: "r1" });
        rec.push("inference.token.generated", { unit: "token", count: 1, probability: 0.5 }, { request: "r1" });
        const m = derivePipeline(rec.events);
        expect(factsOf(m, "r1")).toEqual({ events: 1, readable: 1, newestOutputIndex: null, outputEventsAfter: 2 });
        const note = wordsOf(m).note;
        expect(note).toContain("2 output events of this request arrived after its newest candidates event.");
        // It does not claim that they are tokens, or that they have no candidates event.
        expect(note).not.toContain("newer token");
        expect(note).not.toContain("have no candidates event");
        expect(note).not.toMatch(REACHED);
    });

    it("counts a chunk-unit event as output, not as a token", () => {
        const rec = new Recording().start().request("r1");
        rec.token("r1", 0);
        rec.push("inference.token.generated", { index: 1, unit: "chunk", bytes: 12 }, { request: "r1" });
        const m = derivePipeline(rec.events);
        expect(factsOf(m, "r1")).toMatchObject({ newestOutputIndex: 1, outputEventsAfter: 1 });
        const note = wordsOf(m).note;
        expect(note).toContain("The request's output has reached #1; the newest token shown is #0.");
        expect(note).not.toContain("newest token is");
    });

    it("is not changed by a repeated candidates event for an older token", () => {
        const rec = new Recording().start().request("r1");
        rec.token("r1", 0);
        rec.token("r1", 1);
        rec.token("r1", 2);
        rec.tokenOnly("r1", 3);
        const before = wordsOf(derivePipeline(rec.events)).note;
        expect(before).toContain("The request's output has reached #3; the newest token shown is #2.");
        rec.push("inference.sampling.candidates", { index: 1, sampled_token_id: 1010, candidates: [{ token_id: 1010, probability: 0.9 }] }, { request: "r1" });
        const m = derivePipeline(rec.events);
        expect(indexes(m.tokenRidge)).toEqual([0, 1, 2]);
        expect(factsOf(m, "r1")).toEqual({ events: 4, readable: 4, newestOutputIndex: 3, outputEventsAfter: 0 });
        expect(wordsOf(m).note).toContain("The request's output has reached #3; the newest token shown is #2.");
    });

    it("comes with the selected request's ridge", () => {
        const rec = new Recording().start().request("r1").request("r2");
        rec.token("r1", 0);
        rec.token("r2", 0);
        rec.tokenOnly("r2", 1);
        const m = derivePipeline(rec.events);
        expect(wordsOf(m).note).not.toMatch(REACHED);
        expect(wordsOf(m, "pipeline", requestEntity(m, "r2").id).note).toContain("The request's output has reached #1; the newest token shown is #0.");
    });
});

describe("token ridge: the one view rule", () => {
    it("is the ridge view only with a scene, a live context, the wish and more than one row", () => {
        expect(ridgeView({ scene: true, contextLost: false, wanted: true, rows: 2 })).toBe("ridge");
        expect(ridgeView({ scene: true, contextLost: false, wanted: true, rows: 32 })).toBe("ridge");
        // One row or none: the pipeline view although the ridge view was asked for (the wish is kept by the caller).
        expect(ridgeView({ scene: true, contextLost: false, wanted: true, rows: 1 })).toBe("pipeline");
        expect(ridgeView({ scene: true, contextLost: false, wanted: true, rows: 0 })).toBe("pipeline");
        expect(ridgeView({ scene: true, contextLost: false, wanted: false, rows: 32 })).toBe("pipeline");
        // No canvas: no view of a scene at all, whatever was asked for.
        expect(ridgeView({ scene: false, contextLost: false, wanted: true, rows: 32 })).toBe("none");
        expect(ridgeView({ scene: true, contextLost: true, wanted: true, rows: 32 })).toBe("none");
        expect(ridgeView({ scene: true, contextLost: true, wanted: false, rows: 0 })).toBe("none");
    });
});

describe("token ridge: which request is shown", () => {
    function interleaved(): Recording {
        const rec = new Recording().start().request("r1").request("r2");
        for (let i = 0; i < 6; i += 1) {
            rec.token("r1", i);
            rec.token("r2", i, { probabilities: [0.9, 0.05] });
        }
        rec.request("r3");
        rec.tokenOnly("r3", 0);
        return rec;
    }

    it("defaults to the request in flight that started first, and never mixes interleaved requests", () => {
        const m = derivePipeline(interleaved().events);
        // r2 owns the newest candidates event; r1 started first.
        expect(m.tokenRidge.map((r) => r.requestId)).toEqual(Array.from({ length: 6 }, () => "r1"));
        expect(indexes(m.tokenRidge)).toEqual([0, 1, 2, 3, 4, 5]);
        const r2 = ridgeOf(m, "r2");
        expect(r2.map((r) => r.requestId)).toEqual(Array.from({ length: 6 }, () => "r2"));
        expect(r2.every((r) => r.probabilities.length === 2)).toBe(true);
        expect(chooseTokenRidge(m, null).rows).toBe(m.tokenRidge);
    });

    it("does not flip between two live requests as their tokens arrive", () => {
        const events = interleaved().events;
        const shown = events
            .filter((e) => e.event_type === "inference.sampling.candidates")
            .map((e) => derivePipeline(events, { nowNs: e.mono_ns }).tokenRidge[0]!.requestId);
        expect(shown).toHaveLength(12);
        expect(new Set(shown)).toEqual(new Set(["r1"]));
    });

    it("breaks a tie in start time by request id", () => {
        const rec = new Recording().start();
        const b = rec.push("request.started", { kind: "generate" }, { request: "r-b" });
        const a = rec.push("request.started", { kind: "generate" }, { request: "r-a" });
        a.mono_ns = b.mono_ns;
        rec.token("r-b", 0);
        rec.token("r-a", 0);
        rec.token("r-b", 1);
        expect(derivePipeline(rec.events).tokenRidge[0]!.requestId).toBe("r-a");
    });

    it("moves on to the next request in flight when the first one finishes, and back when the cursor does", () => {
        const rec = interleaved();
        const done = rec.push("request.completed", { outcome: "completed" }, { request: "r1" });
        expect(derivePipeline(rec.events).tokenRidge[0]!.requestId).toBe("r2");
        expect(derivePipeline(rec.events, { nowNs: done.mono_ns - 1 }).tokenRidge[0]!.requestId).toBe("r1");
    });

    it("falls back to the owner of the newest candidates event when no request with candidates is in flight", () => {
        const rec = interleaved();
        rec.push("request.completed", { outcome: "completed" }, { request: "r1" });
        rec.push("request.completed", { outcome: "completed" }, { request: "r2" });
        // r3 is in flight but has no candidates; r2 emitted the newest candidates event.
        expect(derivePipeline(rec.events).tokenRidge[0]!.requestId).toBe("r2");
    });

    it("shows the selected request when it has candidates at the cursor", () => {
        const m = derivePipeline(interleaved().events);
        expect(ridgeOf(m, "r2").map((r) => r.requestId)).toEqual(Array.from({ length: 6 }, () => "r2"));
    });

    it("falls back to the default when the selected request has no candidates, or the selection is something else", () => {
        const m = derivePipeline(interleaved().events);
        expect(ridgeOf(m, "r3")).toBe(m.tokenRidge);
        expect(chooseTokenRidge(m, "stage:decode").rows).toBe(m.tokenRidge);
        expect(chooseTokenRidge(m, "tok:not-a-row").rows).toBe(m.tokenRidge);
    });

    it("keeps the request of a selected ridge row, so picking a row does not jump to another request", () => {
        const m = derivePipeline(interleaved().events);
        const r2 = ridgeOf(m, "r2");
        expect(chooseTokenRidge(m, tokenRidgeRowId(r2[2]!)).rows).toBe(r2);
    });

    it("does not mix a request id that is used again with its earlier use", () => {
        const rec = new Recording().start().request("r1");
        rec.token("r1", 0);
        rec.token("r1", 1);
        rec.push("request.completed", { outcome: "completed" }, { request: "r1" });
        rec.request("r1");
        rec.token("r1", 0, { probabilities: [0.8, 0.1] });
        const m = derivePipeline(rec.events);
        expect(m.tokenRidge).toHaveLength(1);
        expect(m.tokenRidge[0]!.probabilities).toEqual([0.8, 0.1]);
        expect(m.tokenRidgeSources.size).toBe(2);
    });

    it("keeps candidates that carry no request id together, apart from every request", () => {
        const rec = new Recording().start().request("r1");
        rec.token("r1", 0);
        rec.push("request.completed", { outcome: "completed" }, { request: "r1" });
        rec.push("inference.sampling.candidates", { index: 0, candidates: [{ probability: 0.7 }, { probability: 0.2 }] });
        const m = derivePipeline(rec.events);
        expect(m.tokenRidge).toHaveLength(1);
        expect(m.tokenRidge[0]!).toMatchObject({ requestId: "", requestEntityId: null, probabilities: [0.7, 0.2] });
        expect(ridgeOf(m, "r1")).toHaveLength(1);
        expect(ridgeOf(m, "r1")[0]!.requestId).toBe("r1");
    });

    it("keeps a selected row of a requestless ridge when a request becomes the default", () => {
        const rec = new Recording().start();
        rec.push("inference.sampling.candidates", { index: 0, candidates: [{ probability: 0.7 }, { probability: 0.2 }] });
        const requestless = derivePipeline(rec.events).tokenRidge[0]!;
        rec.request("r1");
        rec.token("r1", 0);
        const m = derivePipeline(rec.events);
        expect(m.tokenRidge[0]!.requestId).toBe("r1");
        const kept = chooseTokenRidge(m, tokenRidgeRowId(requestless)).rows;
        expect(kept).toHaveLength(1);
        expect(kept[0]!.requestId).toBe("");
    });

    it("keeps both generations of a requestless stream whose token indexes start again at 0", () => {
        const rec = new Recording().start();
        const first = rec.push("inference.token.generated", { index: 0, unit: "token", count: 1, probability: 0.5 });
        rec.push("inference.sampling.candidates", { index: 0, candidates: [{ probability: 0.7 }] });
        const second = rec.push("inference.token.generated", { index: 0, unit: "token", count: 1, probability: 0.4 });
        rec.push("inference.sampling.candidates", { index: 0, candidates: [{ probability: 0.6 }, { probability: 0.3 }] });
        const m = derivePipeline(rec.events);
        expect(m.tokenRidge.map((r) => r.probabilities)).toEqual([[0.7], [0.6, 0.3]]);
        expect(m.tokenRidge.map((r) => r.eventId)).toEqual([first.event_id, second.event_id]);
        expect(m.tokenRidge.map((r) => r.probability)).toEqual([0.5, 0.4]);
        expect(new Set(m.tokenRidge.map(tokenRidgeRowId)).size).toBe(2);
        // The words speak of candidates events, not of a request or of tokens, and use only the arrival count.
        const facts = m.tokenRidgeFacts.get(m.tokenRidgeKey!)!;
        expect(facts).toEqual({ events: 2, readable: 2, newestOutputIndex: null, outputEventsAfter: 0 });
        const words = wordsOf(m, "ridge");
        expect(words.note).toContain("Events without a request id: 2 candidates events at the cursor; 2 rows shown, newest first (at most 32).");
        expect(words.caption).toContain("candidates events of one producer stream and session that carry no request id, one candidates event per row");
        expect(words.legend[0]!.text).toContain("rows of bars for events without a request id, one candidates event per row, the 2 newest rows");
        expect(words.sceneLabel).toBe("Token alternatives · events without a request id");
        rec.push("inference.token.generated", { index: 1, unit: "token", count: 1, probability: 0.4 });
        expect(wordsOf(derivePipeline(rec.events)).note).toContain("1 output event of this stream and session arrived after its newest candidates event.");
    });

    it("no request id, candidates before the token event: the row is made from what the token held then, so the first one is the candidates event alone and the later token event does not fill it in (a known limit)", () => {
        // Off-protocol for Sonder Inference, which sends the token event first and a request id. Documented in
        // docs/integration/inference3d.md ("Open points"); this pins it so that a change is a deliberate one.
        const candidatesFirst = (request: string | null) => {
            const rec = new Recording().start();
            if (request !== null) {
                rec.request(request);
            }
            const candidates = rec.push(
                "inference.sampling.candidates",
                { index: 0, sampled_token_id: 1001, candidates: [{ token_id: 1000, probability: 0.7 }, { token_id: 1001, probability: 0.2 }] },
                { request },
            );
            const before = derivePipeline(rec.events).tokenRidge;
            const token = rec.push("inference.token.generated", { index: 0, unit: "token", count: 1, probability: 0.2, token_id: 1001, text: "late" }, { request });
            return { candidates, token, before, after: derivePipeline(rec.events).tokenRidge };
        };
        const requestless = candidatesFirst(null);
        expect(requestless.after).toHaveLength(1);
        // The row after the token event is the row before it.
        expect(requestless.after).toEqual(requestless.before);
        expect(requestless.after[0]!).toMatchObject({
            requestId: "",
            eventId: requestless.candidates.event_id,
            candidatesEventId: requestless.candidates.event_id,
            probability: null,
            // From the candidates event's own `sampled_token_id`; the token event's text is not used.
            sampledRank: 1,
            sampledLabel: "token 1001",
        });
        // With a request id the same two events make a row that has the token event's probability and text.
        const withRequest = candidatesFirst("r1");
        expect(withRequest.after[0]!).toMatchObject({
            requestId: "r1",
            eventId: withRequest.token.event_id,
            candidatesEventId: withRequest.candidates.event_id,
            probability: 0.2,
            sampledRank: 1,
            sampledLabel: '"late"',
        });
    });

    it("keeps the requestless candidates of two producer streams apart although they share a session id", () => {
        const rec = new Recording().start();
        rec.push("inference.sampling.candidates", { index: 0, candidates: [{ probability: 0.7 }] }, { session: "shared" });
        rec.push("inference.sampling.candidates", { index: 1, candidates: [{ probability: 0.6 }] }, { session: "shared", instance: "tel-ridge-2" });
        const m = derivePipeline(rec.events);
        expect(m.tokenRidgeSources.size).toBe(2);
        expect([...m.tokenRidgeSources.values()].map((source) => source.entries.size)).toEqual([1, 1]);
        expect(m.tokenRidge).toHaveLength(1);
        expect(m.tokenRidge[0]!.probabilities).toEqual([0.6]);
    });
});

describe("token ridge: rank of the sampled token and candidate labels", () => {
    it("gives the position of the sampled token among the candidates", () => {
        const rec = new Recording().start().request("r1");
        rec.token("r1", 0, { sampled: 0 });
        rec.token("r1", 1, { sampled: 2 });
        const [first, second] = derivePipeline(rec.events).tokenRidge;
        expect(first!.sampledRank).toBe(0);
        expect(first!.sampledRankGap).toBeNull();
        expect(sampledRankText(first!)).toBe("rank 1 of 3");
        expect(second!.sampledRank).toBe(2);
        expect(sampledRankText(second!)).toBe("rank 3 of 3");
    });

    it("is null and reads 'outside the top K' only when ids are present and the sampled id is not a candidate", () => {
        const rec = new Recording().start().request("r1");
        rec.token("r1", 0, { sampled: "outside", probabilities: [0.4, 0.3, 0.1, 0.05, 0.02] });
        const row = derivePipeline(rec.events).tokenRidge[0]!;
        expect(row.sampledRank).toBeNull();
        expect(row.sampledRankGap).toBe("outside-top-k");
        expect(sampledRankText(row)).toBe("sampled token outside the top 5");
        expect(row.sampledLabel).toBe("token 99999");
    });

    it("handles a single candidate: rank 1 when it was sampled, outside the top 1 when it was not", () => {
        const rec = new Recording().start().request("r1");
        rec.token("r1", 0, { probabilities: [1], sampled: 0 });
        rec.token("r1", 1, { probabilities: [0.3], sampled: "outside" });
        const [hit, miss] = derivePipeline(rec.events).tokenRidge;
        expect(hit!.probabilities).toEqual([1]);
        expect(hit!.sampledRank).toBe(0);
        expect(sampledRankText(hit!)).toBe("rank 1 of 1");
        expect(miss!.sampledRank).toBeNull();
        expect(sampledRankText(miss!)).toBe("sampled token outside the top 1");
    });

    it("ids absent (text capture off): no labels, no rank, and it says identities are not captured", () => {
        const rec = new Recording().start().request("r-off", "sess-off");
        // The sampled token has the same probability as the second candidate: that must not become a rank.
        rec.token("r-off", 0, { ids: false, probabilities: [0.5, 0.3, 0.3], sampled: 1, session: "sess-off" });
        const row = derivePipeline(rec.events).tokenRidge[0]!;
        expect(row.labels).toBeNull();
        expect(row.sampledRank).toBeNull();
        expect(row.sampledRankGap).toBe("capture-off");
        expect(row.sampledLabel).toBeNull();
        expect(sampledRankText(row)).toBe("token identities are not captured (text capture is off)");
        expect([0, 1, 2].map((i) => ridgeColumnLabel(row, i))).toEqual(["#1", "#2", "#3"]);
        expect(ridgeCandidatesText(row)).toBe("#1 0.500, #2 0.300, #3 0.300");
    });

    it("ids absent although the session allows text: it does not claim that text capture is off", () => {
        const rec = new Recording().start().request("r1");
        rec.token("r1", 0, { ids: false });
        const row = derivePipeline(rec.events).tokenRidge[0]!;
        expect(row.labels).toBeNull();
        expect(row.sampledRank).toBeNull();
        expect(row.sampledRankGap).toBe("ids-missing");
        expect(sampledRankText(row)).toBe("token ids are not reported, so the rank is unknown");
    });

    it("ids absent and no capture policy declared: it does not claim a policy", () => {
        const rec = new Recording();
        rec.session("sess-bare", null).request("r1", "sess-bare");
        rec.token("r1", 0, { ids: false, session: "sess-bare" });
        const row = derivePipeline(rec.events).tokenRidge[0]!;
        expect(row.capturePolicy).toBeNull();
        expect(row.sampledRankGap).toBe("ids-missing");
        expect(sampledRankText(row)).toBe("token ids are not reported, so the rank is unknown");
    });

    it("names the declared policy when it is neither on nor full", () => {
        const rec = new Recording();
        rec.session("sess-meta", "metadata").request("r1", "sess-meta");
        rec.token("r1", 0, { ids: false, session: "sess-meta" });
        const row = derivePipeline(rec.events).tokenRidge[0]!;
        expect(row.capturePolicy).toBe("metadata");
        expect(row.sampledRankGap).toBe("capture-off");
        expect(sampledRankText(row)).toBe("token identities are not captured (text capture is metadata)");
    });

    it("partial ids: a candidate without an id leaves the rank unknown instead of 'outside'", () => {
        const rec = new Recording().start().request("r1");
        rec.push("inference.token.generated", { index: 0, unit: "token", count: 1, probability: 0.2, token_id: 77 }, { request: "r1" });
        rec.push(
            "inference.sampling.candidates",
            { index: 0, sampled_token_id: 77, candidates: [{ token_id: 5, probability: 0.5 }, { probability: 0.2 }, { token_id: 9, probability: 0.1 }] },
            { request: "r1" },
        );
        const row = derivePipeline(rec.events).tokenRidge[0]!;
        expect(row.labels).toEqual(["token 5", "#2", "token 9"]);
        expect(row.sampledRank).toBeNull();
        expect(row.sampledRankGap).toBe("ids-missing");
        expect(row.sampledLabel).toBe("token 77");
    });

    it("more than five candidates: all are kept, and the rank may be beyond the five the scene draws", () => {
        const rec = new Recording().start().request("r1");
        rec.token("r1", 0, { probabilities: [0.3, 0.2, 0.15, 0.1, 0.08, 0.06, 0.04], sampled: 6 });
        const row = derivePipeline(rec.events).tokenRidge[0]!;
        expect(row.probabilities).toHaveLength(7);
        expect(row.sampledRank).toBe(6);
        expect(sampledRankText(row)).toBe("rank 7 of 7");
        expect(row.sampledRank).toBeGreaterThanOrEqual(TOKEN_RIDGE_COLUMNS);
    });

    it("ids present with text absent: columns are labelled by token id", () => {
        const rec = new Recording().start().request("r1");
        rec.token("r1", 3, { ids: true, text: false, sampled: 1 });
        const row = derivePipeline(rec.events).tokenRidge[0]!;
        expect(row.labels).toEqual(["token 1030", "token 1031", "token 1032"]);
        expect(row.sampledRank).toBe(1);
        expect(row.sampledLabel).toBe("token 1031");
        expect(ridgeCandidatesText(row)).toBe("token 1030 0.500, token 1031 0.200, token 1032 0.100");
    });

    it("ids and text present with text capture on: columns are labelled by candidate text", () => {
        const rec = new Recording().start().request("r1");
        rec.token("r1", 3, { ids: true, text: true, sampled: 2 });
        const row = derivePipeline(rec.events).tokenRidge[0]!;
        expect(row.labels).toEqual(['"w3_0"', '"w3_1"', '"w3_2"']);
        expect(row.sampledRank).toBe(2);
        expect(row.sampledLabel).toBe('"w3_2"');
    });

    it("withholds candidate text the session's capture policy does not allow, and falls back to ids", () => {
        const rec = new Recording().start().request("r-off", "sess-off");
        rec.token("r-off", 0, { ids: true, text: true, sampled: 0, session: "sess-off" });
        const row = derivePipeline(rec.events).tokenRidge[0]!;
        expect(row.labels).toEqual(["token 1000", "token 1001", "token 1002"]);
        expect(row.sampledLabel).toBe("token 1000");
    });
});

describe("token ridge: synthetic fixture", () => {
    it("ends on the request with ids: 32 rows of its 40 tokens, newest last", () => {
        const events = tokenRidgeFixture();
        expect(events.every((e) => e.producer.synthetic === true)).toBe(true);
        const m = derivePipeline(events);
        expect(m.synthetic).toBe(true);
        expect(m.tokenRidge).toHaveLength(32);
        expect(m.tokenRidge.at(-1)).toMatchObject({ requestId: "req-ridge-ids", index: 39 });
        expect(m.tokenRidge.some((r) => r.sampledRankGap === "outside-top-k")).toBe(true);
        expect(m.tokenRidge.some((r) => r.probabilities.length === 1)).toBe(true);
        expect(m.tokenRidge.every((r) => r.labels !== null)).toBe(true);
    });

    it("includes a request whose candidates carry no token ids", () => {
        const m = derivePipeline(tokenRidgeFixture());
        const noIds = ridgeOf(m, "req-ridge-noids");
        expect(noIds.length).toBeGreaterThan(1);
        expect(noIds.every((r) => r.requestId === "req-ridge-noids" && r.labels === null && r.sampledRank === null)).toBe(true);
        expect(noIds.every((r) => r.sampledRankGap === "capture-off")).toBe(true);
    });
});

// ---------------------------------------------------------------- fake DOM

class FakeNode {
    parentNode: FakeElement | null = null;
    private text = "";

    get textContent(): string {
        return this.text;
    }

    set textContent(value: string) {
        this.text = value;
    }
}

class FakeText extends FakeNode {
    constructor(data: string) {
        super();
        this.textContent = data;
    }
}

class FakeElement extends FakeNode {
    readonly tagName: string;
    readonly childNodes: FakeNode[] = [];
    readonly attrs = new Map<string, string>();
    readonly listeners = new Map<string, (() => void)[]>();
    className = "";
    hidden = false;

    constructor(tagName: string) {
        super();
        this.tagName = tagName.toUpperCase();
    }

    override get textContent(): string {
        if (this.childNodes.length === 0) {
            return super.textContent;
        }
        return this.childNodes.map((c) => c.textContent).join("");
    }

    override set textContent(value: string) {
        this.childNodes.length = 0;
        super.textContent = value;
    }

    setAttribute(name: string, value: string): void {
        this.attrs.set(name, String(value));
    }

    getAttribute(name: string): string | null {
        return this.attrs.get(name) ?? null;
    }

    addEventListener(type: string, fn: () => void): void {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
    }

    click(): void {
        for (const fn of this.listeners.get("click") ?? []) {
            fn();
        }
    }

    contains(node: unknown): boolean {
        return node instanceof FakeNode && (node === this || this.findAll((el) => el === node).length > 0);
    }

    get dataset(): Record<string, string | undefined> {
        return { entity: this.attrs.get("data-entity") };
    }

    focus(): void {
        (globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement = this;
    }

    /** Only the selector the renderers use: `[data-entity="<id>"]`. */
    querySelector(selector: string): FakeElement | null {
        const id = /^\[data-entity="(.*)"\]$/.exec(selector)?.[1];
        return id === undefined ? null : (this.findAll((el) => el.attrs.get("data-entity") === id)[0] ?? null);
    }

    append(...items: (FakeNode | string)[]): void {
        for (const item of items) {
            const node = typeof item === "string" ? new FakeText(item) : item;
            node.parentNode = this;
            this.childNodes.push(node);
        }
    }

    replaceChildren(...items: (FakeNode | string)[]): void {
        this.childNodes.length = 0;
        this.append(...items);
    }

    findAll(pred: (el: FakeElement) => boolean): FakeElement[] {
        const out: FakeElement[] = [];
        for (const child of this.childNodes) {
            if (child instanceof FakeElement) {
                if (pred(child)) {
                    out.push(child);
                }
                out.push(...child.findAll(pred));
            }
        }
        return out;
    }

    tags(tag: string): FakeElement[] {
        return this.findAll((el) => el.tagName === tag);
    }
}

describe("token ridge: row tones", () => {
    it("keeps the bar colour for the newest row and mixes older rows toward the surface colour, never past the limit", () => {
        expect(ridgeRowTone("#F59E0B", "#0F1726", 0)).toBe("#F59E0B");
        expect(ridgeRowTone("#ff0000", "#000000", 31)).toBe("#660000");
        expect(RIDGE_TONE_MAX).toBe(0.6);
        const reds = Array.from({ length: 40 }, (_, back) => parseInt(ridgeRowTone("#ff0000", "#000000", back).slice(1, 3), 16));
        for (let back = 1; back < 32; back += 1) {
            expect(reds[back]!).toBeLessThan(reds[back - 1]!);
        }
        // Rows beyond the ridge's length get the oldest tone.
        expect(reds[39]).toBe(reds[31]);
        expect(ridgeRowTone("#f00", "#000", 31)).toBe("#660000");
    });

    it("returns the bar colour unmixed when a colour is not a hex colour", () => {
        expect(ridgeRowTone("rgb(245, 158, 11)", "#0F1726", 10)).toBe("rgb(245, 158, 11)");
        expect(ridgeRowTone("#F59E0B", "white", 10)).toBe("#F59E0B");
    });
});

describe("token ridge: table, entity rows and legend (text equivalents)", () => {
    const savedDocument = globalThis.document;
    const savedCss = (globalThis as unknown as { CSS: unknown }).CSS;

    beforeEach(() => {
        (globalThis as unknown as { document: unknown }).document = {
            createElement: (tag: string) => new FakeElement(tag),
            createTextNode: (text: string) => new FakeText(text),
            activeElement: null,
        };
        // Ids here hold no character that needs escaping in a selector.
        (globalThis as unknown as { CSS: unknown }).CSS = { escape: (value: string) => value };
    });

    afterEach(() => {
        (globalThis as unknown as { document: unknown }).document = savedDocument;
        (globalThis as unknown as { CSS: unknown }).CSS = savedCss;
    });

    function mixed(): { model: PipelineModel; events: ObservatoryEvent[] } {
        const rec = new Recording().start().request("r1");
        rec.token("r1", 0, { text: true, sampled: 0, probabilities: [0.61, 0.2, 0.1] });
        rec.token("r1", 1, { text: true, sampled: "outside", probabilities: [0.4, 0.3, 0.1, 0.05, 0.02] });
        rec.token("r1", 2, { sampled: 1, probabilities: [0.5, 0.25] });
        return { model: derivePipeline(rec.events), events: rec.events };
    }

    interface Section {
        section: FakeElement;
        note: FakeElement;
        region: FakeElement;
        caption: FakeElement;
        body: FakeElement;
    }

    /** Renders the section as the panel does: the shown ridge's rows with the words made for them. */
    function table(
        model: PipelineModel,
        selected: string | null = null,
        onSelect: (id: string) => void = () => {},
        into?: Section,
        view: RidgeView = "pipeline",
    ): Section {
        const parts = into ?? (createTokenRidgeSection() as unknown as Section);
        const rows = chooseTokenRidge(model, selected).rows;
        renderTokenRidge(parts as unknown as Parameters<typeof renderTokenRidge>[0], rows, wordsOf(model, view, selected), selected, onSelect);
        return parts;
    }

    const cells = (parts: Section) => parts.body.tags("TR").map((tr) => tr.tags("TD").map((td) => td.textContent));

    const legendText = (model: PipelineModel, ridge: RidgeWords | null = null): string => {
        const root = new FakeElement("ul");
        renderLegend(root as unknown as HTMLElement, model, ridge);
        return root.textContent;
    };

    const activeElement = (): FakeElement | null => (globalThis.document as unknown as { activeElement: FakeElement | null }).activeElement;

    it("lists one row per token, newest first, with the sampled token, top probability and rank", () => {
        const { model } = mixed();
        const parts = table(model);
        expect(parts.section.hidden).toBe(false);
        expect(parts.section.tags("H3")[0]!.textContent).toBe("Token alternatives");
        expect(parts.section.tags("TH").filter((th) => th.getAttribute("scope") === "col").map((th) => th.textContent)).toEqual([
            "Token",
            "Sampled token",
            "Top probability",
            "Rank of the sampled token",
        ]);
        expect(cells(parts)).toEqual([
            ["#2", "token 1021", "0.500", "rank 2 of 2"],
            ["#1", '"zz"', "0.400", "sampled token outside the top 5"],
            ["#0", '"w0_0"', "0.610", "rank 1 of 3"],
        ]);
        // The note and the caption are the words, whole: the section adds nothing of its own.
        expect(parts.note.textContent).toBe(
            "Request r1: 3 candidates events at the cursor; 3 rows shown, newest first (at most 32). The scene's Token alternatives button shows these rows close up. Select a row to read its candidates.",
        );
        expect(parts.caption.textContent).toBe(
            "The newest tokens of one request that have a candidates event, newest first, at most 32; select one to inspect its evidence",
        );
        expect(parts.section.tags("CAPTION")[0]).toBe(parts.caption);
    });

    it("words the note for the view: nothing about a scene without one, and no button once the view is on", () => {
        const { model } = mixed();
        expect(table(model, null, () => {}, undefined, "none").note.textContent).toBe(
            "Request r1: 3 candidates events at the cursor; 3 rows shown, newest first (at most 32). Select a row to read its candidates.",
        );
        expect(table(model, null, () => {}, undefined, "ridge").note.textContent).toBe(
            "Request r1: 3 candidates events at the cursor; 3 rows shown, newest first (at most 32). The scene shows these rows, the newest in front. Select a row to read its candidates.",
        );
    });

    it("keeps the heading, the note and the scrolling region and replaces only the rows", () => {
        const { model } = mixed();
        const parts = table(model);
        const before = { region: parts.region, note: parts.note, body: parts.body, children: [...parts.section.childNodes], rows: parts.body.tags("TR") };
        table(model, tokenRidgeRowId(model.tokenRidge[0]!), () => {}, parts);
        expect(parts.section.childNodes).toEqual(before.children);
        expect(parts.region).toBe(before.region);
        expect(parts.region.tags("TBODY")[0]).toBe(before.body);
        expect(parts.body.tags("TR")).toHaveLength(3);
        expect(parts.body.tags("TR")[0]).not.toBe(before.rows[0]);
    });

    it("keeps the focus on a row's button when the rows are replaced", () => {
        const { model } = mixed();
        const parts = table(model);
        const middle = tokenRidgeRowId(model.tokenRidge[1]!);
        const focused = parts.body.tags("BUTTON").find((b) => b.getAttribute("data-entity") === middle)!;
        focused.focus();
        expect(activeElement()).toBe(focused);
        table(model, middle, () => {}, parts);
        const now = activeElement()!;
        // A new button, for the same row.
        expect(now).not.toBe(focused);
        expect(now.getAttribute("data-entity")).toBe(middle);
        expect(parts.body.contains(now)).toBe(true);
        // Focus elsewhere is left alone.
        const outside = new FakeElement("button");
        outside.focus();
        table(model, null, () => {}, parts);
        expect(activeElement()).toBe(outside);
    });

    it("selects a row's token through its button and marks the selected row", () => {
        const { model } = mixed();
        const picked: string[] = [];
        const middle = tokenRidgeRowId(model.tokenRidge[1]!);
        const parts = table(model, middle, (id) => picked.push(id));
        const buttons = parts.body.tags("BUTTON");
        expect(buttons.map((b) => b.getAttribute("data-entity"))).toEqual([...model.tokenRidge].reverse().map(tokenRidgeRowId));
        expect(buttons.map((b) => b.getAttribute("aria-pressed"))).toEqual(["false", "true", "false"]);
        buttons[2]!.click();
        expect(picked).toEqual([tokenRidgeRowId(model.tokenRidge[0]!)]);
    });

    it("says that token identities are not captured when the request carries no ids", () => {
        const rec = new Recording().start().request("r-off", "sess-off");
        rec.token("r-off", 0, { ids: false, session: "sess-off" });
        rec.token("r-off", 1, { ids: false, session: "sess-off" });
        const model = derivePipeline(rec.events);
        const parts = table(model);
        expect(cells(parts)).toEqual([
            ["#1", "not captured", "0.500", "token identities are not captured (text capture is off)"],
            ["#0", "not captured", "0.500", "token identities are not captured (text capture is off)"],
        ]);
        expect(parts.section.textContent).not.toContain("outside the top");
        expect(parts.note.textContent).toContain("Candidates are labelled by rank (#1 is the most probable).");
        // Only the view that draws the rows speaks of marked bars.
        expect(parts.note.textContent).not.toContain("No bar is marked as sampled.");
        expect(wordsOf(model, "none").note).not.toContain("No bar is marked as sampled.");
        expect(wordsOf(model, "ridge").note).toContain("Candidates are labelled by rank (#1 is the most probable). No bar is marked as sampled.");
    });

    it("says how far the output has reached in the note and in the ridge view's legend entry, not in the pipeline legend", () => {
        const rec = new Recording().start().request("r1");
        rec.token("r1", 0);
        rec.token("r1", 1);
        rec.tokenOnly("r1", 2);
        rec.tokenOnly("r1", 3);
        const model = derivePipeline(rec.events);
        const lag = "The request's output has reached #3; the newest token shown is #1.";
        expect(table(model).note.textContent).toContain(lag);
        expect(legendText(model, wordsOf(model, "ridge"))).toContain(lag);
        expect(legendText(model)).not.toContain("has reached");
    });

    it("says that the scene draws five candidates when a row has more, only in the view that draws the rows", () => {
        const rec = new Recording().start().request("r1");
        rec.token("r1", 0, { probabilities: [0.3, 0.2, 0.15, 0.1, 0.08, 0.06, 0.04], sampled: 6 });
        rec.token("r1", 1);
        const model = derivePipeline(rec.events);
        const sentence = `The scene draws the ${TOKEN_RIDGE_COLUMNS} most probable candidates of each row.`;
        expect(wordsOf(model, "ridge").note).toContain(sentence);
        expect(wordsOf(model, "pipeline").note).not.toContain("most probable candidates of each");
        expect(wordsOf(model, "none").note).not.toContain("most probable candidates of each");
        expect(wordsOf(mixed().model, "ridge").note).not.toContain("most probable candidates of each");
    });

    it("is hidden and has no rows when there are no candidates events, and comes back", () => {
        const { model } = mixed();
        const parts = table(model);
        table(derivePipeline(ollamaPoolFixture()), null, () => {}, parts);
        expect(parts.section.hidden).toBe(true);
        expect(parts.body.childNodes).toHaveLength(0);
        expect(parts.note.textContent).toBe("");
        table(model, null, () => {}, parts);
        expect(parts.section.hidden).toBe(false);
        expect(parts.body.tags("TR")).toHaveLength(3);
    });

    it("keeps the ridge's token entities apart from the pipeline's entity rows", () => {
        const { model, events } = mixed();
        // The pipeline's rows: the token panel's token only, with its own measures.
        const pipeline = buildEntityRows(model, events, () => "0s");
        const pipelineTokens = [...pipeline.values()].filter((r) => r.kind === "token");
        expect(pipelineTokens).toHaveLength(1);
        expect(pipelineTokens[0]!).toMatchObject({ id: tokenRidgeRowId(model.tokenRidge[2]!), measures: "2 alternatives" });

        // The ridge's rows: every row a token entity in the token panel's format, with both evidence events.
        const labels = new Map([[requestEntity(model, "r1").id, "r1"]]);
        const ridge = buildRidgeEntityRows(model.tokenRidge, labels);
        expect([...ridge.keys()]).toEqual(model.tokenRidge.map(tokenRidgeRowId));
        for (const row of model.tokenRidge) {
            const entity = ridge.get(tokenRidgeRowId(row))!;
            expect(entity).toMatchObject({ kind: "token", label: `#${row.index}`, where: "r1" });
            expect(entity.evidence).toEqual([row.eventId, row.candidatesEventId]);
        }
        const first = ridge.get(tokenRidgeRowId(model.tokenRidge[0]!))!;
        expect(first.measures).toBe('3 alternatives: "w0_0" 0.610, "w0_1" 0.200, "w0_2" 0.100 · rank 1 of 3');
        // The same state format as the token panel's row: the sampled token's probability.
        expect(first.state).toBe("p 0.610");
        expect(ridge.get(tokenRidgeRowId(model.tokenRidge[1]!))!.state).toBe("p 0.010");
        expect(ridge.get(tokenRidgeRowId(model.tokenRidge[1]!))!.measures).toContain("sampled token outside the top 5");
        expect(ridge.get(tokenRidgeRowId(model.tokenRidge[2]!))!.measures).toBe("2 alternatives: token 1020 0.500, token 1021 0.250 · rank 2 of 2");
    });

    it("names the candidates and the rank in the readout of a selected ridge row, and leaves the pipeline's row as it is", () => {
        const { model, events } = mixed();
        const pipeline = buildEntityRows(model, events, () => "0s");
        const ridge = buildRidgeEntityRows(model.tokenRidge, new Map([[requestEntity(model, "r1").id, "r1"]]));
        // The newest row is also the token panel's token: the pipeline's row with the detail added.
        const newest = tokenRidgeRowId(model.tokenRidge[2]!);
        const readout = ridgeReadoutRow(newest, pipeline, model.tokenRidge, ridge)!;
        expect(readout.measures).toBe(`${pipeline.get(newest)!.measures}: token 1020 0.500, token 1021 0.250 · rank 2 of 2`);
        expect(readout).toMatchObject({ id: newest, kind: "token", state: pipeline.get(newest)!.state, evidence: pipeline.get(newest)!.evidence });
        expect(pipeline.get(newest)!.measures).toBe("2 alternatives");
        // An older row is not one of the pipeline's rows: the ridge's own row.
        const older = tokenRidgeRowId(model.tokenRidge[0]!);
        expect(pipeline.has(older)).toBe(false);
        expect(ridgeReadoutRow(older, pipeline, model.tokenRidge, ridge)).toBe(ridge.get(older));
        // Anything that is not a row of the shown ridge is left to the pipeline's rows.
        expect(ridgeReadoutRow("stage:decode", pipeline, model.tokenRidge, ridge)).toBeUndefined();
    });

    it("names in the legend what each view draws, and nothing when there are no candidates", () => {
        const none = legendText(derivePipeline(ollamaPoolFixture()));
        expect(none).not.toContain("Bars beside Output");
        expect(none).not.toContain("Token alternatives view");

        const { model } = mixed();
        const pipeline = legendText(model);
        expect(pipeline).toContain("Bars beside Output: top alternatives of the newest token that has a candidates event (length = probability)Outline cube");
        expect(pipeline).not.toContain("latest token");
        expect(pipeline).not.toContain("of the request named");
        expect(pipeline).not.toContain("Token alternatives view");
        expect(pipeline).not.toContain("cap and an outline");

        const ridge = legendText(model, wordsOf(model, "ridge"));
        expect(ridge).not.toContain("Bars beside Output");
        expect(ridge).toContain(
            "Token alternatives view: one row of bars per token with a candidates event of request r1, the 3 newest (at most 32), the newest in front and older rows behind it, tinted toward the panel colour with age; across a row up to 5 candidates, most probable on the left; bar height = probability.",
        );
        expect(ridge).toContain("Bar with a cap and an outline: the candidate that was sampled (only where token ids are reported and it is among the 5 drawn)");
        expect(ridge).toContain("Frame around one row with a block at each end: the selected token");
        expect(ridge).not.toContain("paler");
        // Colours that cannot be mixed: the rows are not tinted, and the legend does not say they are.
        expect(ridgeToned("#F59E0B", "#0F1726")).toBe(true);
        expect(ridgeToned("rgb(245, 158, 11)", "#0F1726")).toBe(false);
        expect(ridgeToned("#F59E0B", "#f59e0b")).toBe(false);
        expect(legendText(model, wordsOf(model, "ridge", null, false))).not.toContain("tinted");
    });

    it("leaves the sampled-bar entry out of the legend when no drawn bar is marked: ids absent, or a rank beyond the five drawn", () => {
        const off = new Recording().start().request("r-off", "sess-off");
        off.token("r-off", 0, { ids: false, session: "sess-off" });
        off.token("r-off", 1, { ids: false, session: "sess-off" });
        const offModel = derivePipeline(off.events);
        expect(legendText(offModel, wordsOf(offModel, "ridge"))).toContain("Token alternatives view");
        expect(legendText(offModel, wordsOf(offModel, "ridge"))).not.toContain("cap and an outline");

        const wide = new Recording().start().request("r1");
        wide.token("r1", 0, { probabilities: [0.3, 0.2, 0.15, 0.1, 0.08, 0.06, 0.04], sampled: 6 });
        wide.token("r1", 1, { probabilities: [0.3, 0.2, 0.15, 0.1, 0.08, 0.06, 0.04], sampled: 5 });
        const wideModel = derivePipeline(wide.events);
        expect(legendText(wideModel, wordsOf(wideModel, "ridge"))).not.toContain("cap and an outline");
    });

    /**
     * A stream without request ids: three tokens with a candidates event each, then the candidates of the newest
     * token (same session and index) again with a longer list. That token is also the pipeline's bars token.
     */
    function requestlessRepeated() {
        const rec = new Recording().start();
        const send = (index: number, probabilities: number[]) =>
            rec.push("inference.sampling.candidates", {
                index,
                sampled_token_id: 1000 + index * 10,
                candidates: probabilities.map((probability, c) => ({ token_id: 1000 + index * 10 + c, probability })),
            });
        const tokens: ObservatoryEvent[] = [];
        for (let index = 0; index < 3; index += 1) {
            tokens.push(rec.push("inference.token.generated", { index, unit: "token", count: 1, probability: 0.5, token_id: 1000 + index * 10 }));
            send(index, [0.5, 0.2]);
        }
        const newer = send(2, [0.5, 0.25, 0.125, 0.0625]);
        const model = derivePipeline(rec.events);
        return { rec, model, rows: model.tokenRidge, id: `tok:${tokens[2]!.event_id}`, newer };
    }

    it("no request id, a token's candidates sent again: the token has one row, and it shows the newer event", () => {
        const { model, rows, id, newer } = requestlessRepeated();
        expect(rows.map(tokenRidgeRowId)).toEqual([...new Set(rows.map(tokenRidgeRowId))]);
        expect(rows).toHaveLength(3);
        expect(rows.filter((r) => tokenRidgeRowId(r) === id)).toHaveLength(1);
        expect(rows.at(-1)!).toMatchObject({ requestId: "", index: 2, candidatesEventId: newer.event_id, probabilities: [0.5, 0.25, 0.125, 0.0625], sampledRank: 0 });
        // The count of candidates events stays the number sent; the rows are one per token.
        expect(model.tokenRidgeFacts.get(model.tokenRidgeKey!)).toMatchObject({ events: 4, readable: 4 });
        expect(wordsOf(model).note).toContain("Events without a request id: 4 candidates events at the cursor; 3 rows shown, newest first (at most 32).");
        // Four events and three rows: the legend and the caption say what a row is, not that every event has one.
        const words = wordsOf(model, "ridge");
        expect(words.legend[0]!.text).toContain("rows of bars for events without a request id, one candidates event per row, the 3 newest rows (at most 32)");
        expect(words.legend[0]!.text).not.toContain("per candidates event");
        expect(words.caption).toContain("one candidates event per row, newest row first, at most 32 rows");
        expect(new Set(rows.map((r) => r.candidatesEventId)).size).toBe(rows.length);
    });

    it("no request id, a token's candidates sent again: the readout's count and its list come from the same event", () => {
        const { rec, rows, id, newer } = requestlessRepeated();
        const pipeline = buildEntityRows(derivePipeline(rec.events), rec.events, (ns) => `${ns}`);
        const entities = buildRidgeEntityRows(rows, new Map());
        const shown = rows.find((r) => r.candidatesEventId === newer.event_id)!;
        const detail = `${ridgeCandidatesText(shown)} · ${sampledRankText(shown)}`;
        expect(detail).toContain("token 1023");
        // The pipeline's row has the newer event's count; the list after it is the newer event's too.
        expect(pipeline.get(id)!.measures).toBe("4 alternatives");
        expect(ridgeReadoutRow(id, pipeline, rows, entities)!.measures).toBe(`4 alternatives: ${detail}`);
        expect(entities.get(id)!.measures).toBe(`4 alternatives: ${detail}`);
    });

    it("no request id, a token's candidates sent again: the table has one row for the token and marks one row as selected", () => {
        const { model, id } = requestlessRepeated();
        const parts = table(model, id);
        const trs = parts.body.tags("TR");
        expect(trs.filter((tr) => tr.getAttribute("data-ridge-row") === id)).toHaveLength(1);
        expect(trs.filter((tr) => tr.className === "selected")).toHaveLength(1);
        expect(parts.body.findAll((el) => el.getAttribute("aria-pressed") === "true")).toHaveLength(1);
        expect(cells(parts)[0]).toEqual(["#2", "token 1020", "0.500", "rank 1 of 4"]);
        // Without a request id a row is a candidates event, and the first column's head says so, like the note.
        const heads = () => parts.section.tags("TH").filter((th) => th.getAttribute("scope") === "col").map((th) => th.textContent);
        expect(heads()).toEqual(["Candidates event", "Sampled token", "Top probability", "Rank of the sampled token"]);
        // The same section showing a request's rows again.
        table(mixed().model, null, () => {}, parts);
        expect(heads()).toEqual(["Token", "Sampled token", "Top probability", "Rank of the sampled token"]);
    });

    it("lists in the Token alternatives view only what that view draws: no token that is only the pipeline's", () => {
        // r1 is in flight and started first, so its rows are shown. The pipeline's two token entities are r2's:
        // its newest token with a candidates event (the bars beside Output) and its newest token.
        const rec = new Recording().start().request("r1").request("r2");
        for (let i = 0; i < 3; i += 1) {
            rec.token("r1", i);
        }
        const bars = rec.token("r2", 0).token;
        const latest = rec.tokenOnly("r2", 1);
        const model = derivePipeline(rec.events);
        const pipeline = buildEntityRows(model, rec.events, (ns) => `${ns}`);
        const rows = chooseTokenRidge(model, null).rows;
        expect(rows.map((r) => r.requestId)).toEqual(["r1", "r1", "r1"]);
        const entities = buildRidgeEntityRows(rows, new Map());
        const tokensOf = (map: ReadonlyMap<string, { kind: string }>) => [...map].filter(([, row]) => row.kind === "token").map(([id]) => id);
        expect(tokensOf(pipeline).sort()).toEqual([`tok:${bars.event_id}`, `tok:${latest.event_id}`].sort());

        const listed = ridgeViewEntityRows(pipeline, entities);
        // The tokens listed are the three rows drawn; the pipeline's own two are not drawn in this view.
        expect(tokensOf(listed)).toEqual(rows.map(tokenRidgeRowId));
        expect(ridgeViewDraws(`tok:${bars.event_id}`, pipeline, entities)).toBe(false);
        expect(ridgeViewDraws(`tok:${latest.event_id}`, pipeline, entities)).toBe(false);
        // Everything else is listed as in the pipeline view, in the same order and with the same rows.
        const others = (map: ReadonlyMap<string, { kind: string }>) => [...map].filter(([, row]) => row.kind !== "token");
        expect(others(listed)).toEqual(others(pipeline));
        expect(others(listed).length).toBeGreaterThan(2);
        expect(others(pipeline).every(([id]) => ridgeViewDraws(id, pipeline, entities))).toBe(true);

        // A token both list keeps the pipeline's row (its measures without the candidates).
        const own = chooseTokenRidge(model, `tok:${bars.event_id}`).rows;
        expect(own.map((r) => r.requestId)).toEqual(["r2"]);
        const ownListed = ridgeViewEntityRows(pipeline, buildRidgeEntityRows(own, new Map()));
        expect(ownListed.get(`tok:${bars.event_id}`)).toBe(pipeline.get(`tok:${bars.event_id}`));
        expect(tokensOf(ownListed)).toEqual([`tok:${bars.event_id}`]);
    });

    it("two rows under one id (the read model makes none): the entity row and the readout describe the same row", () => {
        const { rec, rows, id } = requestlessRepeated();
        const pipeline = buildEntityRows(derivePipeline(rec.events), rec.events, (ns) => `${ns}`);
        const newest = rows.at(-1)!;
        expect(tokenRidgeRowId(newest)).toBe(id);
        const twice: TokenRidgeRow[] = [{ ...newest, candidatesEventId: "an-older-event", probabilities: [0.9], labels: ["token 1"], sampledRank: null }, newest];
        const entities = buildRidgeEntityRows(twice, new Map());
        const detail = `${ridgeCandidatesText(newest)} · ${sampledRankText(newest)}`;
        expect(entities.get(id)!.measures).toBe(`4 alternatives: ${detail}`);
        expect(ridgeReadoutRow(id, pipeline, twice, entities)!.measures).toBe(`${pipeline.get(id)!.measures}: ${detail}`);
        expect(ridgeReadoutRow(id, new Map(), twice, entities)).toBe(entities.get(id));
    });

    it("no request id and no index: nothing says two candidates events are one token, so each is its own row with its own id", () => {
        const rec = new Recording().start();
        rec.push("inference.token.generated", { unit: "token", count: 1, probability: 0.5 });
        const first = rec.push("inference.sampling.candidates", { candidates: [{ probability: 0.7 }, { probability: 0.2 }] });
        rec.push("inference.token.generated", { unit: "token", count: 1, probability: 0.4 });
        const second = rec.push("inference.sampling.candidates", { candidates: [{ probability: 0.7 }, { probability: 0.2 }] });
        const rows = derivePipeline(rec.events).tokenRidge;
        expect(rows.map((r) => ({ index: r.index, eventId: r.eventId, candidatesEventId: r.candidatesEventId, probability: r.probability }))).toEqual([
            { index: null, eventId: first.event_id, candidatesEventId: first.event_id, probability: null },
            { index: null, eventId: second.event_id, candidatesEventId: second.event_id, probability: null },
        ]);
        expect(new Set(rows.map(tokenRidgeRowId)).size).toBe(2);
    });

    it("no request id: a token event at the same index between two candidates events makes the second one a new token (a known limit)", () => {
        // That is how a second generation whose indexes start again is told apart. It also means: candidates
        // first, then the token event, then the candidates again gives two rows for what was one token.
        const rec = new Recording().start();
        const first = rec.push("inference.sampling.candidates", { index: 0, candidates: [{ probability: 0.7 }, { probability: 0.2 }] });
        const token = rec.push("inference.token.generated", { index: 0, unit: "token", count: 1, probability: 0.7 });
        rec.push("inference.sampling.candidates", { index: 0, candidates: [{ probability: 0.6 }, { probability: 0.3 }] });
        const rows = derivePipeline(rec.events).tokenRidge;
        expect(rows.map((r) => r.eventId)).toEqual([first.event_id, token.event_id]);
        expect(rows.map((r) => r.probabilities)).toEqual([
            [0.7, 0.2],
            [0.6, 0.3],
        ]);
    });

    it("no request id, candidates first, then a second generation at the same index: its row carries the first generation's token event (a known limit)", () => {
        // Events C0, T0, C'0, T'0. Off-protocol twice: no request id, and the candidates event before its token
        // event. The token entity of the session and index still holds T0 when C'0 arrives, so the row made for
        // C'0 is named after T0 and has T0's probability, text and token id beside C'0's candidates.
        const rec = new Recording().start();
        rec.push("inference.sampling.candidates", { index: 0, sampled_token_id: 1000, candidates: [{ token_id: 1000, probability: 0.7 }, { token_id: 1001, probability: 0.2 }] });
        const firstToken = rec.push("inference.token.generated", { index: 0, unit: "token", count: 1, probability: 0.7, token_id: 1000, text: "first" });
        const second = rec.push("inference.sampling.candidates", {
            index: 0,
            sampled_token_id: 2000,
            candidates: [{ token_id: 2000, probability: 0.6 }, { token_id: 1000, probability: 0.3 }],
        });
        const rows = derivePipeline(rec.events).tokenRidge;
        expect(rows).toHaveLength(2);
        expect(rows[1]!).toMatchObject({
            index: 0,
            // Named after the first generation's token event, with the second generation's candidates.
            eventId: firstToken.event_id,
            candidatesEventId: second.event_id,
            probabilities: [0.6, 0.3],
            // The first generation's probability and text.
            probability: 0.7,
            sampledLabel: '"first"',
            // The rank is matched from the first generation's token id (1000), not from C'0's `sampled_token_id` (2000).
            sampledRank: 1,
        });
        // The second generation's own token event does not correct the row.
        rec.push("inference.token.generated", { index: 0, unit: "token", count: 1, probability: 0.6, token_id: 2000, text: "second" });
        expect(derivePipeline(rec.events).tokenRidge).toEqual(rows);
    });

    it("no request id: candidates sent again after the token panel dropped the token make a second row with its own id (a known limit)", () => {
        // The token panel keeps the last 40 to 80 token entities (MAX_TOKENS); a dropped token is a new entity when
        // an event names its session and index again. So the words never say that a repeat always takes the row.
        const rec = new Recording().start();
        const token = rec.push("inference.token.generated", { index: 0, unit: "token", count: 1, probability: 0.5 });
        rec.push("inference.sampling.candidates", { index: 0, candidates: [{ probability: 0.7 }] });
        for (let index = 1; index <= 85; index += 1) {
            rec.push("inference.token.generated", { index, unit: "token", count: 1, probability: 0.5 });
        }
        const again = rec.push("inference.sampling.candidates", { index: 0, candidates: [{ probability: 0.6 }, { probability: 0.2 }] });
        const model = derivePipeline(rec.events);
        expect(model.tokenRidge.map((r) => [r.index, r.eventId, r.probabilities.length])).toEqual([
            [0, token.event_id, 1],
            [0, again.event_id, 2],
        ]);
        expect(wordsOf(model, "ridge").legend[0]!.text).toContain("one candidates event per row, the 2 newest rows (at most 32)");
    });
});
