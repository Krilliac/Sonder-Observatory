/**
 * Every sentence the token alternatives add to the page comes from one pure
 * function, `ridgeWords`. This file holds it to its invariants over a grid of
 * states (view, row count, request or no request id, event counts, indexes,
 * arrival count, tint, selection, unnamed candidates, wide rows), and pins the
 * exact wording with a few whole-string examples.
 *
 * The invariants are the ones of the wording spec: a view that draws no rows
 * says nothing about drawn rows; without a scene nothing mentions a scene, a
 * bar or a button; no sentence speaks about the bars beside Output, which
 * follow the pipeline's own rule and may belong to another request.
 */
import { describe, expect, it } from "vitest";
import { MAX_RIDGE_REQUESTS, TOKEN_RIDGE_ROWS, type TokenRidgeRow } from "../../src/inference3d/model";
import { ridgeWords, TOKEN_RIDGE_COLUMNS, tokenRidgeRowId, type RidgeView, type RidgeWords, type RidgeWordsInput } from "../../src/inference3d/tokenRidge";

type Selection = RidgeWordsInput["selection"];

/** `count` rows, oldest first; the newest has index `front` (all indexes null when `front` is null). */
function makeRows(count: number, front: number | null, unnamed: boolean, wide: boolean): TokenRidgeRow[] {
    const probabilities = wide ? [0.3, 0.2, 0.15, 0.1, 0.08, 0.06, 0.04] : [0.5, 0.3, 0.1];
    return Array.from({ length: count }, (_, i) => ({
        requestId: "req-9",
        index: front === null ? null : front - (count - 1 - i),
        eventId: `tok-${i}`,
        candidatesEventId: `cand-${i}`,
        probabilities,
        labels: unnamed ? null : probabilities.map((_p, c) => `"w${c}"`),
        sampledRank: unnamed ? null : 0,
        sampledRankGap: unnamed ? "capture-off" : null,
        sampledLabel: unnamed ? null : '"w0"',
        requestEntityId: "entity-9",
        probability: 0.5,
        probabilityBasis: null,
        capturePolicy: unnamed ? "off" : "on",
    }));
}

const SELECTIONS: Selection[] = [
    null,
    { kind: "request", label: "sel-1", events: 0, readable: 0 },
    { kind: "request", label: "sel-1", events: 2, readable: 0 },
    { kind: "runtime turn", label: "sel-1", events: 5, readable: 5 },
];
const VIEWS: RidgeView[] = ["pipeline", "ridge", "none"];
const INDEXES: [number | null, number | null][] = [
    [null, null],
    [4, null],
    [4, 4],
    [4, 7],
    [null, 7],
];

interface Case {
    input: RidgeWordsInput;
    words: RidgeWords;
    /** Every string of the output, for the checks that hold for all of them. */
    all: string[];
    name: string;
}

/** The whole grid, built once. */
const GRID: Case[] = (() => {
    const cases: Case[] = [];
    for (const view of VIEWS) {
        for (const count of [1, 2, TOKEN_RIDGE_ROWS]) {
            for (const requestless of [false, true]) {
                for (const events of [count, count + 1, 300]) {
                    for (const readable of [events, events - 1]) {
                        for (const [front, reached] of INDEXES) {
                            for (const after of [0, 1, 3]) {
                                for (const toned of [true, false]) {
                                    for (const selection of SELECTIONS) {
                                        for (const unnamed of [false, true]) {
                                            for (const wide of [false, true]) {
                                                const input: RidgeWordsInput = {
                                                    view,
                                                    rows: makeRows(count, front, unnamed, wide),
                                                    requestId: requestless ? "" : "req-9",
                                                    requestless,
                                                    events,
                                                    readable,
                                                    newestOutputIndex: reached,
                                                    outputEventsAfter: after,
                                                    toned,
                                                    selection,
                                                };
                                                const words = ridgeWords(input);
                                                cases.push({
                                                    input,
                                                    words,
                                                    all: [words.note, words.caption, words.rowHead, words.summary, words.sceneLabel, ...words.legend.map((l) => l.text)],
                                                    name: JSON.stringify({ view, count, requestless, events, readable, front, reached, after, toned, selection, unnamed, wide }),
                                                });
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    return cases;
})();

/** Runs `check` on every case and names the first case that fails. */
function everyCase(check: (c: Case) => void): void {
    for (const c of GRID) {
        try {
            check(c);
        } catch (error) {
            throw new Error(`${(error as Error).message}\n  case: ${c.name}\n  note: ${c.words.note}`, { cause: error });
        }
    }
}

const INDEX_FORM = /The request's output has reached #(\d+); the newest token shown is #(\d+)\./;
const COUNT_FORM = /(\d+) output events? of this (?:request|stream and session) arrived after its newest candidates event\./;
const SELECTION = /The (?:selected (?:request|runtime turn) sel-1 has|candidates of the selected (?:request|runtime turn) sel-1 are)[^.]*\./;

describe("ridgeWords: invariants over the state grid", () => {
    it("covers the grid", () => {
        expect(GRID).toHaveLength(3 * 3 * 2 * 3 * 2 * 5 * 3 * 2 * 4 * 2 * 2);
    });

    it("no two rows of a case share an entity id", () => {
        everyCase(({ input }) => {
            const ids = input.rows.map(tokenRidgeRowId);
            if (new Set(ids).size !== ids.length) {
                expect.fail(`rows share an id: ${ids.join(" ")}`);
            }
        });
    });

    it("the first column's head says what a row is: a token of a request, or a candidates event without a request id", () => {
        everyCase(({ input, words }) => {
            if (words.rowHead !== (input.requestless ? "Candidates event" : "Token")) {
                expect.fail(`rowHead is ${words.rowHead}`);
            }
        });
    });

    it("I1: outside the ridge view there is no legend entry, summary clause or scene label", () => {
        everyCase(({ input, words }) => {
            if (input.view !== "ridge") {
                expect(words.legend).toEqual([]);
                expect(words.summary).toBe("");
                expect(words.sceneLabel).toBe("");
            } else {
                expect(words.legend.length).toBeGreaterThanOrEqual(2);
                expect(words.summary).not.toBe("");
                expect(words.sceneLabel).not.toBe("");
            }
        });
    });

    it("I2: without a scene the note and the caption mention no scene, bar or button", () => {
        everyCase(({ input, words }) => {
            if (input.view === "none") {
                expect(words.note).not.toMatch(/scene|button|\bbars?\b|drawn|in front/i);
                expect(words.caption).not.toMatch(/scene|button|\bbars?\b|drawn|in front/i);
            }
        });
    });

    it("I3: no output uses the withdrawn wordings or speaks about the bars beside Output", () => {
        // Plain string checks, one assertion per case: an `expect` per text and wording over the whole grid took
        // more than the 5 s test limit on the CI runners.
        const BANNED = ["paler", "latest token", "beside Output", "newest token is", "have no candidates event"];
        everyCase(({ all }) => {
            const found = all.flatMap((text) => BANNED.filter((banned) => text.includes(banned)).map((banned) => `"${banned}" in: ${text}`));
            expect(found).toEqual([]);
        });
    });

    it("I4: the count sentence gives the real number of candidates events, the rows shown and the cap", () => {
        everyCase(({ input, words }) => {
            const group = input.requestless ? "Events without a request id" : "Request req-9";
            const first = words.note.slice(0, words.note.indexOf(".") + 1);
            expect(first.startsWith(`${group}: ${input.events} candidates event`)).toBe(true);
            expect(first).toContain(`; ${input.rows.length} row${input.rows.length === 1 ? "" : "s"} shown, newest first (at most ${TOKEN_RIDGE_ROWS}).`);
            // The unreadable ones are said, never silently dropped from the number.
            expect(first.includes("without a readable candidate")).toBe(input.events > input.readable);
        });
    });

    it("I5: the lag is the index form or the arrival count, never both, and each only where it is true", () => {
        everyCase(({ input, words }) => {
            const front = input.rows.at(-1)!.index;
            const reached = input.newestOutputIndex;
            const indexApplies = !input.requestless && front !== null && reached !== null;
            const index = INDEX_FORM.exec(words.note);
            const count = COUNT_FORM.exec(words.note);
            expect(index !== null).toBe(indexApplies && reached > front);
            expect(count !== null).toBe(!indexApplies && input.outputEventsAfter > 0);
            expect(index !== null && count !== null).toBe(false);
            if (index) {
                expect([Number(index[1]), Number(index[2])]).toEqual([reached, front]);
            }
            if (count) {
                expect(Number(count[1])).toBe(input.outputEventsAfter);
                expect(count[0]).toContain("output event");
                expect(count[0]).not.toContain("token");
            }
            // The ridge view's legend entry carries the same sentence, and only it does.
            const lag = index?.[0] ?? count?.[0] ?? null;
            if (input.view === "ridge" && lag !== null) {
                expect(words.legend[0]!.text).toContain(lag);
            }
            if (lag === null) {
                expect(words.legend.some((l) => INDEX_FORM.test(l.text) || COUNT_FORM.test(l.text))).toBe(false);
            }
        });
    });

    it("I6: a group without a request id is never called a request", () => {
        everyCase(({ input, all }) => {
            if (!input.requestless) {
                return;
            }
            for (const text of all) {
                // Outside the sentence about the selected request, "request" only appears in "request id".
                const rest = text.replace(SELECTION, "");
                expect(rest).not.toMatch(/\brequests?\b(?! id\b)/i);
                expect(rest).not.toContain("req-9");
            }
        });
    });

    it("a group without a request id: nothing claims a row for every candidates event, or that the rows are the newest events", () => {
        // A later candidates event for the same token takes the earlier one's row, so there can be fewer rows than
        // candidates events below the cap. What is always true: every row shows one candidates event.
        let fewerRows = 0;
        everyCase(({ input, words, all }) => {
            if (!input.requestless) {
                return;
            }
            fewerRows += input.rows.length < Math.min(input.readable, TOKEN_RIDGE_ROWS) ? 1 : 0;
            for (const text of all) {
                if (/rows? (?:of bars )?per candidates event|newest candidates events/.test(text.replace(SELECTION, ""))) {
                    expect.fail(`a row per candidates event is claimed: ${text}`);
                }
            }
            if (!words.caption.includes("one candidates event per row, newest row first")) {
                expect.fail(`caption: ${words.caption}`);
            }
            if (input.view === "ridge" && !words.legend[0]!.text.includes(`one candidates event per row, the ${input.rows.length} newest rows (at most ${TOKEN_RIDGE_ROWS})`)) {
                expect.fail(`legend: ${words.legend[0]!.text}`);
            }
        });
        expect(fewerRows).toBeGreaterThan(100);
    });

    it("I7: the selection sentence is there exactly when a selected request's rows are not the ones shown", () => {
        everyCase(({ input, words }) => {
            const inNote = SELECTION.exec(words.note);
            expect(inNote !== null).toBe(input.selection !== null);
            if (input.view === "ridge") {
                expect(SELECTION.test(words.legend[0]!.text)).toBe(input.selection !== null);
            }
            if (inNote && input.selection) {
                const group = input.requestless ? "events without a request id" : "request req-9";
                expect(inNote[0].endsWith(`; the rows are those of ${group}.`)).toBe(true);
                expect(inNote[0]).toContain(`The${input.selection.events > 0 && input.selection.readable > 0 ? " candidates of the" : ""} selected ${input.selection.kind} sel-1`);
            }
        });
    });

    it("I8: an untinted scene is not called tinted", () => {
        everyCase(({ input, all, words }) => {
            if (!input.toned) {
                for (const text of all) {
                    expect(text).not.toContain("tinted");
                }
            } else if (input.view === "ridge") {
                expect(words.legend[0]!.text).toContain("tinted toward the panel colour with age");
            }
        });
    });

    it("I9: the button is hidden without a scene or with a single row, and pressed only in the ridge view", () => {
        everyCase(({ input, words }) => {
            expect(words.button).toEqual({ hidden: input.view === "none" || input.rows.length <= 1, pressed: input.view === "ridge" });
            expect(words.sectionHidden).toBe(false);
        });
    });

    it("says what the ridge view draws only in the ridge view: columns, marked bars, the sampled entry", () => {
        everyCase(({ input, words }) => {
            const wide = input.rows.some((r) => r.probabilities.length > TOKEN_RIDGE_COLUMNS);
            const unnamed = input.rows.every((r) => r.labels === null);
            const ridge = input.view === "ridge";
            expect(words.note.includes(`The scene draws the ${TOKEN_RIDGE_COLUMNS} most probable candidates of each row.`)).toBe(ridge && wide);
            expect(words.note.includes("Candidates are labelled by rank (#1 is the most probable).")).toBe(unnamed);
            expect(words.note.includes("No bar is marked as sampled.")).toBe(ridge && unnamed);
            expect(words.legend.some((l) => l.swatch === "i3d-sw-chosen")).toBe(ridge && !unnamed);
            expect(words.note.includes("The scene shows these rows, the newest in front.")).toBe(ridge);
            expect(words.note.includes("The scene's Token alternatives button shows these rows close up.")).toBe(input.view === "pipeline" && input.rows.length > 1);
            expect(words.note.endsWith("Select a row to read its candidates.")).toBe(true);
        });
    });
});

describe("ridgeWords: the exact wording", () => {
    const base: RidgeWordsInput = {
        view: "pipeline",
        rows: makeRows(3, 4, false, false),
        requestId: "req-9",
        requestless: false,
        events: 3,
        readable: 3,
        newestOutputIndex: 4,
        outputEventsAfter: 0,
        toned: true,
        selection: null,
    };
    const COUNT = "Request req-9: 3 candidates events at the cursor; 3 rows shown, newest first (at most 32).";
    const SELECT = "Select a row to read its candidates.";
    const CAPTION = "The newest tokens of one request that have a candidates event, newest first, at most 32; select one to inspect its evidence";

    it("pipeline view: the note points at the button and nothing else is added to the page", () => {
        expect(ridgeWords(base)).toEqual({
            note: `${COUNT} The scene's Token alternatives button shows these rows close up. ${SELECT}`,
            caption: CAPTION,
            rowHead: "Token",
            legend: [],
            summary: "",
            sceneLabel: "",
            button: { hidden: false, pressed: false },
            sectionHidden: false,
        });
    });

    it("ridge view: the legend entries, the summary clause and the label", () => {
        expect(ridgeWords({ ...base, view: "ridge" })).toEqual({
            note: `${COUNT} The scene shows these rows, the newest in front. ${SELECT}`,
            caption: CAPTION,
            rowHead: "Token",
            legend: [
                {
                    swatch: "i3d-sw-ridge",
                    text: "Token alternatives view: one row of bars per token with a candidates event of request req-9, the 3 newest (at most 32), the newest in front and older rows behind it, tinted toward the panel colour with age; across a row up to 5 candidates, most probable on the left; bar height = probability.",
                },
                {
                    swatch: "i3d-sw-chosen",
                    text: "Bar with a cap and an outline: the candidate that was sampled (only where token ids are reported and it is among the 5 drawn)",
                },
                { swatch: "i3d-sw-rowsel", text: "Frame around one row with a block at each end: the selected token" },
            ],
            summary: "; token alternatives view: 3 rows of request req-9",
            sceneLabel: "Token alternatives · request req-9",
            button: { hidden: false, pressed: true },
            sectionHidden: false,
        });
    });

    it("no scene: the count and the way to read a row, and the button is hidden", () => {
        expect(ridgeWords({ ...base, view: "none" })).toEqual({
            note: `${COUNT} ${SELECT}`,
            caption: CAPTION,
            rowHead: "Token",
            legend: [],
            summary: "",
            sceneLabel: "",
            button: { hidden: true, pressed: false },
            sectionHidden: false,
        });
    });

    it("no request id, unnamed and wide rows, an unreadable event and an untinted scene, in the ridge view", () => {
        const lag = "2 output events of this stream and session arrived after its newest candidates event.";
        expect(
            ridgeWords({
                ...base,
                view: "ridge",
                rows: makeRows(3, 4, true, true),
                requestId: "",
                requestless: true,
                events: 4,
                readable: 3,
                newestOutputIndex: null,
                outputEventsAfter: 2,
                toned: false,
            }),
        ).toEqual({
            note:
                "Events without a request id: 4 candidates events (1 without a readable candidate) at the cursor; 3 rows shown, newest first (at most 32). " +
                `${lag} The scene shows these rows, the newest in front. The scene draws the 5 most probable candidates of each row. ` +
                `Candidates are labelled by rank (#1 is the most probable). No bar is marked as sampled. ${SELECT}`,
            caption:
                "Rows for the candidates events of one producer stream and session that carry no request id, one candidates event per row, newest row first, at most 32 rows; select one to inspect its evidence",
            rowHead: "Candidates event",
            legend: [
                {
                    swatch: "i3d-sw-ridge",
                    text: `Token alternatives view: rows of bars for events without a request id, one candidates event per row, the 3 newest rows (at most 32), the newest row in front and older rows behind it; across a row up to 5 candidates, most probable on the left; bar height = probability. ${lag}`,
                },
                { swatch: "i3d-sw-rowsel", text: "Frame around one row with a block at each end: the selected row" },
            ],
            summary: "; token alternatives view: 3 rows of events without a request id",
            sceneLabel: "Token alternatives · events without a request id",
            button: { hidden: false, pressed: true },
            sectionHidden: false,
        });
    });

    it("no request id and a token's candidates sent again: 3 rows for 4 candidates events, and each sentence is true of that", () => {
        const words = ridgeWords({ ...base, view: "ridge", requestId: "", requestless: true, events: 4, readable: 4 });
        expect(base.rows).toHaveLength(3);
        expect(words.note).toBe(
            `Events without a request id: 4 candidates events at the cursor; 3 rows shown, newest first (at most 32). The scene shows these rows, the newest in front. ${SELECT}`,
        );
        // Not "one row per candidates event": there are four of them and three rows.
        expect(words.legend[0]!.text).toBe(
            "Token alternatives view: rows of bars for events without a request id, one candidates event per row, the 3 newest rows (at most 32), the newest row in front and older rows behind it, tinted toward the panel colour with age; across a row up to 5 candidates, most probable on the left; bar height = probability.",
        );
        // Not "the newest candidates events": the older event of the repeated token is among the newest and has no row.
        expect(words.caption).toBe(
            "Rows for the candidates events of one producer stream and session that carry no request id, one candidates event per row, newest row first, at most 32 rows; select one to inspect its evidence",
        );
        expect(words.rowHead).toBe("Candidates event");
        expect(words.summary).toBe("; token alternatives view: 3 rows of events without a request id");
        expect(words.sceneLabel).toBe("Token alternatives · events without a request id");
        expect(words.legend.at(-1)!.text).toBe("Frame around one row with a block at each end: the selected row");
    });

    it("lag, index form: how far the output has reached against the newest token shown", () => {
        expect(ridgeWords({ ...base, newestOutputIndex: 9, outputEventsAfter: 5 }).note).toBe(
            `${COUNT} The request's output has reached #9; the newest token shown is #4. The scene's Token alternatives button shows these rows close up. ${SELECT}`,
        );
    });

    it("lag, count form: only what arrived after the newest candidates event", () => {
        expect(ridgeWords({ ...base, rows: makeRows(3, null, false, false), newestOutputIndex: null, outputEventsAfter: 1 }).note).toBe(
            `${COUNT} 1 output event of this request arrived after its newest candidates event. The scene's Token alternatives button shows these rows close up. ${SELECT}`,
        );
    });

    it("selection: a selected Runtime turn has no candidates events", () => {
        expect(
            ridgeWords({ ...base, view: "none", rows: makeRows(1, 4, false, false), events: 1, readable: 1, selection: { kind: "runtime turn", label: "turn-1", events: 0, readable: 0 } }).note,
        ).toBe(
            `Request req-9: 1 candidates event at the cursor; 1 row shown, newest first (at most 32). The selected runtime turn turn-1 has no candidates events at the cursor; the rows are those of request req-9. ${SELECT}`,
        );
    });

    it("selection: a selected request has candidates events, none readable (one row, so no button is offered)", () => {
        const words = ridgeWords({ ...base, rows: makeRows(1, 4, false, false), events: 1, readable: 1, selection: { kind: "request", label: "req-2", events: 2, readable: 0 } });
        expect(words.note).toBe(
            `Request req-9: 1 candidates event at the cursor; 1 row shown, newest first (at most 32). The selected request req-2 has 2 candidates events at the cursor, none with a readable candidate; the rows are those of request req-9. ${SELECT}`,
        );
        expect(words.button).toEqual({ hidden: true, pressed: false });
    });

    it("selection: a selected request's candidates are no longer kept, said in the note and in the ridge view's legend entry", () => {
        const sentence = `The candidates of the selected request req-2 are no longer kept (the ${MAX_RIDGE_REQUESTS} requests with the newest candidates events are); the rows are those of request req-9.`;
        expect(MAX_RIDGE_REQUESTS).toBe(128);
        const words = ridgeWords({ ...base, view: "ridge", selection: { kind: "request", label: "req-2", events: 7, readable: 7 } });
        expect(words.note).toBe(`${COUNT} ${sentence} The scene shows these rows, the newest in front. ${SELECT}`);
        expect(words.legend[0]!.text.endsWith(`bar height = probability. ${sentence}`)).toBe(true);
    });

    it("no rows: the section is hidden and nothing is said", () => {
        for (const view of VIEWS) {
            expect(ridgeWords({ ...base, view, rows: [], events: 0, readable: 0 })).toEqual({
                note: "",
                caption: CAPTION,
                rowHead: "Token",
                legend: [],
                summary: "",
                sceneLabel: "",
                button: { hidden: true, pressed: view === "ridge" },
                sectionHidden: true,
            });
        }
    });
});
