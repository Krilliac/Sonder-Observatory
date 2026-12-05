import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { xrayFixtureEvents } from "../../scripts/xray-fixture-events.mjs";
import type { ObservatoryEvent } from "../../src/protocol/events";
import { buildXray3dView } from "../../src/xray3d/model";
import {
    buildRows,
    changeText,
    COLOUR_LABEL,
    COLOUR_STATUS_ID,
    colourKey,
    colourLegend,
    colourReasonId,
    colourReasonText,
    colourScale,
    colourUnavailable,
    FILE_ORDER,
    NEEDS_HARD_FAULTS,
    NEEDS_TENSOR_LIST,
    nextSort,
    NO_FAULT_TOTALS,
    resolveColourBy,
    rowFacts,
    rowTone,
    sortRows,
    summaryText,
} from "../../src/xray3d/readout";
import {
    COLOUR_MODES,
    FAULT_KEY,
    FAULT_KEY_UNKNOWN,
    FAULT_TEXT,
    FAULT_TEXT_UNKNOWN,
    faultTone,
    fmtAge,
    KEY_ORDER,
    RECENCY_KEY,
    RECENCY_TEXT,
    recencyTone,
    TONE_KEY,
    TONE_TEXT,
    toneIndex,
    TONES,
    type Xray3dColourBy,
} from "../../src/xray3d/tones";
import { KIB, layersModel, MIB, tensor, tensorModel } from "./support";

const read = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");

/** One second of mono_ns. */
const S = 1_000_000_000;
const NOW = 1000 * S;

describe("faultTone: hard faults against the model's busiest tensor, on the resident view's five tones", () => {
    it("zero is its own tone; the busiest tensors get the ramp's red (1) and the least faulted its green (4), with the resident view's edges", () => {
        const cases: [number | null, number, number][] = [
            [0, 4, 0],
            [1, 4, 3], // exactly 25%
            [1, 5, 4],
            [1, 1000, 4],
            [24, 100, 4],
            [25, 100, 3],
            [49, 100, 3],
            [2, 4, 2], // exactly 50%
            [50, 100, 2],
            [89, 100, 2],
            [9, 10, 1], // exactly 90%
            [90, 100, 1],
            [45, 50, 1],
            [4, 4, 1], // the maximum itself
            [1, 1, 1],
        ];
        for (const [total, max, tone] of cases) {
            expect(faultTone(total, max), `${total} of ${max}`).toBe(tone);
        }
    });

    it("a maximum of 0 puts every block in the none tone", () => {
        for (const total of [0, 1, 7, null]) expect(faultTone(total, 0), String(total)).toBe(0);
    });

    it("a total the events do not carry, or one that is no count, gets tone 0; a total above the maximum the red", () => {
        expect(faultTone(null, 40)).toBe(0);
        expect(faultTone(Number.NaN, 40)).toBe(0);
        expect(faultTone(-3, 40)).toBe(0);
        expect(faultTone(41, 40)).toBe(1);
        expect(faultTone(5, Number.NaN)).toBe(0);
        expect(faultTone(5, -1)).toBe(0);
    });

    it("the edges are the resident view's, on the ramp turned round: a share of the maximum gets the tone opposite the one that resident ratio gets", () => {
        for (let n = 1; n <= 1000; n += 1) {
            expect(faultTone(n, 1000), String(n)).toBe(5 - Math.max(1, toneIndex(n / 1000)));
        }
    });
});

describe("recencyTone: time since the last residency change, the ramp's red (1) for the newest and its green (4) for the settled", () => {
    it("has the edges 10 s, 1 min and 10 min, each belonging to the older side", () => {
        const cases: [number | null, number][] = [
            [null, 0],
            [0, 1],
            [9.9, 1],
            [10, 2],
            [59.9, 2],
            [60, 3],
            [599.9, 3],
            [600, 4],
            [601, 4],
            [86_400, 4],
        ];
        for (const [age, tone] of cases) {
            expect(recencyTone(age === null ? null : NOW - age * S, NOW), `${age} s`).toBe(tone);
        }
    });

    it("a change newer than the time it is measured from counts as just now; a time that is no number as none", () => {
        expect(recencyTone(NOW + 5 * S, NOW)).toBe(1);
        expect(recencyTone(Number.NaN, NOW)).toBe(0);
        expect(recencyTone(NOW - S, Number.NaN)).toBe(0);
    });

    it("fmtAge rounds down, so the number never contradicts its tone", () => {
        const text = (seconds: number): string => fmtAge(seconds * S);
        expect([-4, 0, 0.9, 1, 9.9, 10, 59.9, 60, 599.9, 600, 3599, 3600, 3660, 90_000].map(text)).toEqual([
            "<1 s",
            "<1 s",
            "<1 s",
            "1 s",
            "9 s",
            "10 s",
            "59 s",
            "1 min",
            "9 min",
            "10 min",
            "59 min",
            "1 h",
            "1 h 1 min",
            "25 h",
        ]);
        for (let tenths = 0; tenths <= 7000; tenths += 1) {
            const age = (tenths / 10) * S;
            const tone = recencyTone(NOW - age, NOW);
            const shown = fmtAge(age);
            const m = /^(\d+) (s|min)$/.exec(shown);
            const seconds = shown === "<1 s" ? 0 : m![2] === "s" ? Number(m![1]) : Number(m![1]) * 60;
            const expected = seconds < 10 ? 1 : seconds < 60 ? 2 : seconds < 600 ? 3 : 4;
            if (tone !== expected) expect.fail(`${tenths / 10} s prints ${shown} in tone ${tone}`);
        }
    });
});

describe("the words of the two new scales", () => {
    it("the modes, in the order of the control, with Resident first", () => {
        expect(COLOUR_MODES).toEqual(["resident", "faults", "recency"]);
        expect(COLOUR_MODES.map((m) => COLOUR_LABEL[m])).toEqual(["Resident", "Hard faults", "Last change"]);
    });

    it("the order a key lists the tones in: by value, so the two new modes go from the green tone to the red one", () => {
        expect(KEY_ORDER).toEqual({ resident: [0, 1, 2, 3, 4], faults: [0, 4, 3, 2, 1], recency: [0, 4, 3, 2, 1] });
        for (const by of COLOUR_MODES) expect([...KEY_ORDER[by]].sort()).toEqual([0, 1, 2, 3, 4]);
    });

    it("hard faults, by tone index: none, then the resident key's four ranges from the largest (red) to the smallest (green)", () => {
        expect(FAULT_KEY).toEqual(["none", "90%+", "50–89%", "25–49%", "<25%"]);
        expect(KEY_ORDER.faults.map((i) => FAULT_KEY[i])).toEqual(["none", ...TONES.slice(1).map((t) => TONE_KEY[t])]);
        expect(FAULT_TEXT).toEqual([
            "no hard faults",
            "90% or more of the model's maximum",
            "50% to under 90% of the model's maximum",
            "25% to under 50% of the model's maximum",
            "under 25% of the model's maximum",
        ]);
        // Each text is the one of the tone `faultTone` gives a share in its range.
        expect([0, 95, 60, 30, 5].map((n) => faultTone(n, 100))).toEqual([0, 1, 2, 3, 4]);
        expect(FAULT_KEY_UNKNOWN).toBe("none or no total");
        expect(FAULT_TEXT_UNKNOWN).toBe("no hard faults, or no total");
    });

    it("last change, by tone index: 'no change in view' (never 'never'), then from the newest (red) to the oldest (green)", () => {
        expect(RECENCY_TEXT).toEqual(["no change in view", "under 10 s", "10 s–1 min", "1–10 min", "10 min or more"]);
        expect(RECENCY_KEY).toEqual(["no change in view", "<10 s", "10 s–1 min", "1–10 min", "10 min+"]);
        expect([null, 5, 30, 300, 3000].map((age) => recencyTone(age === null ? null : NOW - age * S, NOW))).toEqual([0, 1, 2, 3, 4]);
        for (const list of [RECENCY_TEXT, RECENCY_KEY, FAULT_KEY, FAULT_TEXT]) {
            expect(list).toHaveLength(TONES.length);
            expect(new Set(list).size).toBe(TONES.length);
            for (const text of list) expect(text).not.toMatch(/never|no change seen/i);
        }
    });

    it("the oldest tone is named by its edge: an age of 10 min 0 s to 10 min 59 s prints '10 min' in the tone '10 min or more'", () => {
        for (const seconds of [600, 601, 659]) {
            expect(fmtAge(seconds * S), `${seconds} s`).toBe("10 min");
            const tone = recencyTone(NOW - seconds * S, NOW);
            expect(tone, `${seconds} s`).toBe(4);
            expect(RECENCY_TEXT[tone]).toBe("10 min or more");
            expect(RECENCY_KEY[tone]).toBe("10 min+");
        }
        // No word of the tone says the age must be past 10 minutes.
        for (const text of [RECENCY_TEXT[4], RECENCY_KEY[4]]) expect(text).not.toMatch(/over|>/i);
        // One second less is the tone before it, which prints "9 min".
        expect([fmtAge(599 * S), recencyTone(NOW - 599 * S, NOW)]).toEqual(["9 min", 3]);
    });
});

/** Four tensors: faults 0, 10, 40 and 20; no change, and changes 5 s, 30 s and 700 s before the latest sample. */
function traced() {
    const model = tensorModel(
        [
            tensor("a", 0, "attn", MIB, { ratio: 1, faultsTotal: 0, faultBytesTotal: 0 }),
            tensor("b", 0, "attn", MIB, { ratio: 0.3, faultsTotal: 10, faultBytesTotal: 40 * KIB, lastChangeNs: NOW - 5 * S }),
            tensor("c", 1, "ffn", MIB, { ratio: 0, faultsTotal: 40, faultBytesTotal: 160 * KIB, lastChangeNs: NOW - 30 * S }),
            tensor("d", 1, "ffn", MIB, { ratio: 0.6, faultsTotal: 20, faultBytesTotal: 80 * KIB, lastChangeNs: NOW - 700 * S }),
        ],
        { lastSampleNs: NOW },
    );
    return { model, rows: buildRows(model) };
}

describe("buildRows carries the change time", () => {
    it("a tensor row has its tensor's lastChangeNs; a layer cell has none", () => {
        expect(traced().rows.map((r) => r.lastChangeNs)).toEqual([null, NOW - 5 * S, NOW - 30 * S, NOW - 700 * S]);
        expect(buildRows(layersModel([1, 0.5])).map((r) => r.lastChangeNs)).toEqual([null, null]);
    });
});

describe("which modes a model can be coloured by", () => {
    it("a traced model with a tensor list: all three", () => {
        const { model, rows } = traced();
        for (const by of COLOUR_MODES) {
            expect(colourUnavailable(by, model, rows), by).toBeNull();
            expect(resolveColourBy(by, model, rows)).toEqual({ by, fallback: "" });
        }
    });

    it("tensors without fault totals: Hard faults needs --hard-faults, and a choice of it falls back to Resident with one line", () => {
        const model = tensorModel([tensor("a", 0, "attn", MIB), tensor("b", 0, "attn", MIB)]);
        const rows = buildRows(model);
        expect(NEEDS_HARD_FAULTS).toBe("Needs X-ray started with --hard-faults");
        expect(colourUnavailable("faults", model, rows)).toBe(NEEDS_HARD_FAULTS);
        expect(colourUnavailable("recency", model, rows)).toBeNull();
        expect(colourUnavailable("resident", model, rows)).toBeNull();
        expect(resolveColourBy("faults", model, rows)).toEqual({
            by: "resident",
            fallback: "Hard faults is not available at the replay cursor: needs X-ray started with --hard-faults. Showing Resident until the data returns.",
        });
        expect(resolveColourBy("recency", model, rows)).toEqual({ by: "recency", fallback: "" });
        // The fixture without tracing, at every cursor that has rows.
        const untraced = buildXray3dView(xrayFixtureEvents({ hardFaultTracing: false })).models[0]!;
        expect(colourUnavailable("faults", untraced, buildRows(untraced))).toBe(NEEDS_HARD_FAULTS);
    });

    it("a fault entry after an untraced table makes Hard faults available: one tensor has a total", () => {
        const model = tensorModel([tensor("a", 0, "attn", MIB, { faultsTotal: 3 }), tensor("b", 0, "attn", MIB)]);
        expect(colourUnavailable("faults", model, buildRows(model))).toBeNull();
    });

    it("layers mode: Resident and Hard faults from the per-layer data, Last change needs the tensor list", () => {
        const withFaults = layersModel([1, 0.5, 0], { faultLayers: [4, 0] });
        const rows = buildRows(withFaults);
        expect(NEEDS_TENSOR_LIST).toBe("Needs the per-tensor list (X-ray 0.2.0 or newer)");
        expect(colourUnavailable("faults", withFaults, rows)).toBeNull();
        expect(colourUnavailable("recency", withFaults, rows)).toBe(NEEDS_TENSOR_LIST);
        expect(resolveColourBy("recency", withFaults, rows)).toEqual({
            by: "resident",
            fallback: "Last change is not available at the replay cursor: needs the per-tensor list (X-ray 0.2.0 or newer). Showing Resident until the data returns.",
        });
        // An X-ray 0.1.0 session without tracing: only Resident.
        const plain = layersModel([1, 1]);
        expect(colourUnavailable("faults", plain, buildRows(plain))).toBe(NEEDS_HARD_FAULTS);
        expect(colourUnavailable("recency", plain, buildRows(plain))).toBe(NEEDS_TENSOR_LIST);
        // Tracing is on but the per-layer report reaches no cell: the reason is not "start with --hard-faults".
        const unreported = layersModel([1, 1], { faultLayers: [] });
        expect(colourUnavailable("faults", unreported, buildRows(unreported))).toBe(NO_FAULT_TOTALS);
        expect(NO_FAULT_TOTALS).toBe("No hard-fault totals in view");
        expect(NO_FAULT_TOTALS).not.toContain("--hard-faults");
    });

    it("X-ray said tracing is on but no row has a total: the reason is that no totals are in view, not --hard-faults", () => {
        const model = tensorModel([tensor("a", 0, "attn", MIB), tensor("b", 0, "attn", MIB)], { hardFaultTracing: "on" });
        const rows = buildRows(model);
        expect(colourUnavailable("faults", model, rows)).toBe(NO_FAULT_TOTALS);
        // The status line says "at the replay cursor" once.
        expect(resolveColourBy("faults", model, rows)).toEqual({
            by: "resident",
            fallback: "Hard faults is not available at the replay cursor: no hard-fault totals in view. Showing Resident until the data returns.",
        });
        const layers = layersModel([1, 1], { hardFaultTracing: "on" });
        expect(colourUnavailable("faults", layers, buildRows(layers))).toBe(NO_FAULT_TOTALS);
    });

    it("X-ray said tracing is unavailable: the reason repeats X-ray's own, and never asks for --hard-faults (it was given)", () => {
        const model = tensorModel([tensor("a", 0, "attn", MIB)], { hardFaultTracing: "unavailable: access denied" });
        const rows = buildRows(model);
        expect(colourUnavailable("faults", model, rows)).toBe("Hard-fault tracing is unavailable (access denied)");
        expect(resolveColourBy("faults", model, rows).fallback).toBe(
            "Hard faults is not available at the replay cursor: hard-fault tracing is unavailable (access denied). Showing Resident until the data returns.",
        );
        // X-ray's own full stop does not double the sentence's.
        const dotted = tensorModel([tensor("a", 0, "attn", MIB)], { hardFaultTracing: "unavailable: no ETW session." });
        expect(colourUnavailable("faults", dotted, buildRows(dotted))).toBe("Hard-fault tracing is unavailable (no ETW session)");
        const layers = layersModel([1, 1], { hardFaultTracing: "unavailable: access denied" });
        expect(colourUnavailable("faults", layers, buildRows(layers))).toBe("Hard-fault tracing is unavailable (access denied)");
        // Totals in view win over what was said about tracing: the mode is available.
        const withTotals = tensorModel([tensor("a", 0, "attn", MIB, { faultsTotal: 2 })], { hardFaultTracing: "unavailable: stopped" });
        expect(colourUnavailable("faults", withTotals, buildRows(withTotals))).toBeNull();
    });

    it("X-ray's colon is not stacked on the line's own: each line that carries the reason has one colon", () => {
        const said = (hardFaultTracing: string) => {
            const model = tensorModel([tensor("a", 0, "attn", MIB)], { hardFaultTracing });
            const reason = colourUnavailable("faults", model, buildRows(model))!;
            return { reason, line: colourReasonText("faults", reason), fallback: resolveColourBy("faults", model, buildRows(model)).fallback };
        };
        const colons = (text: string): number => text.split(":").length - 1;
        const denied = said("unavailable: access denied");
        expect(denied.line).toBe("Hard faults: hard-fault tracing is unavailable (access denied).");
        expect([colons(denied.reason), colons(denied.line), colons(denied.fallback)]).toEqual([0, 1, 1]);
        // A reason with brackets of its own follows a comma, so no bracket stands inside another.
        const elevated = said("unavailable: access denied (run X-ray elevated)");
        expect(elevated.reason).toBe("Hard-fault tracing is unavailable, access denied (run X-ray elevated)");
        expect(elevated.fallback).toBe(
            "Hard faults is not available at the replay cursor: hard-fault tracing is unavailable, access denied (run X-ray elevated). Showing Resident until the data returns.",
        );
        expect([colons(elevated.reason), colons(elevated.line), colons(elevated.fallback)]).toEqual([0, 1, 1]);
        // A value without a colon is repeated as it is; one that ends in a colon loses it.
        expect(said("off").reason).toBe("Hard-fault tracing is off");
        expect(said("unavailable").reason).toBe("Hard-fault tracing is unavailable");
        expect(said("unavailable: ").reason).toBe("Hard-fault tracing is unavailable");
        expect(said(" unavailable :  no ETW session . ").reason).toBe("Hard-fault tracing is unavailable (no ETW session)");
    });

    it("colourReasonText: the line under the control names the option and says why, as one sentence", () => {
        expect(colourReasonText("faults", NEEDS_HARD_FAULTS)).toBe("Hard faults: needs X-ray started with --hard-faults.");
        expect(colourReasonText("recency", NEEDS_TENSOR_LIST)).toBe("Last change: needs the per-tensor list (X-ray 0.2.0 or newer).");
        expect(colourReasonText("faults", NO_FAULT_TOTALS)).toBe("Hard faults: no hard-fault totals in view.");
        expect(colourReasonText("faults", "Hard-fault tracing is unavailable (access denied)")).toBe("Hard faults: hard-fault tracing is unavailable (access denied).");
    });

    it("colourReasonId: a disabled option is described by its own line, or by the status line while that line gives its reason", () => {
        expect(COLOUR_STATUS_ID).toBe("x3d-colour-status");
        // Nothing fell back: every disabled option has its own line.
        for (const chosen of COLOUR_MODES) {
            expect(colourReasonId("faults", chosen, "")).toBe("x3d-colour-reason-faults");
            expect(colourReasonId("recency", chosen, "")).toBe("x3d-colour-reason-recency");
        }
        // Last change was chosen and fell back: the status line says why, so it is that option's description. Hard
        // faults, disabled beside it, keeps its own line.
        const layers = layersModel([1, 1]);
        const { fallback } = resolveColourBy("recency", layers, buildRows(layers));
        expect(fallback).toContain("needs the per-tensor list");
        expect(colourReasonId("recency", "recency", fallback)).toBe(COLOUR_STATUS_ID);
        expect(colourReasonId("faults", "recency", fallback)).toBe("x3d-colour-reason-faults");
        // The other way round.
        const lost = resolveColourBy("faults", layers, buildRows(layers)).fallback;
        expect(lost).toContain("needs X-ray started with --hard-faults");
        expect(colourReasonId("faults", "faults", lost)).toBe(COLOUR_STATUS_ID);
        expect(colourReasonId("recency", "faults", lost)).toBe("x3d-colour-reason-recency");
    });

    it("with nothing drawn no mode is judged: the choice stands and nothing is said", () => {
        const unmapped = tensorModel([tensor("a", 0, "attn", MIB)], { unmapped: true });
        const waiting = tensorModel([], { mode: "none" });
        for (const by of COLOUR_MODES) {
            expect(resolveColourBy(by, null, [])).toEqual({ by, fallback: "" });
            expect(resolveColourBy(by, unmapped, buildRows(unmapped))).toEqual({ by, fallback: "" });
            expect(resolveColourBy(by, waiting, buildRows(waiting))).toEqual({ by, fallback: "" });
        }
    });
});

describe("colourScale and rowTone", () => {
    it("the scale: the busiest tensor's total, and the time ages are measured from", () => {
        const { model, rows } = traced();
        expect(colourScale("faults", model, rows)).toEqual({ by: "faults", faultMax: 40, faultsUnknown: 0, nowNs: NOW, perTensor: true });
        expect(colourScale("resident", null, [])).toEqual({ by: "resident", faultMax: 0, faultsUnknown: 0, nowNs: 0, perTensor: false });
        // The third layer cell is not in the fault report: one row without a total.
        const layers = layersModel([1, 0.5, 0], { faultLayers: [4, 0], lastSampleNs: 7 * S });
        expect(colourScale("faults", layers, buildRows(layers))).toEqual({ by: "faults", faultMax: 4, faultsUnknown: 1, nowNs: 7 * S, perTensor: false });
    });

    it("ages are measured from X-ray's newest sample, or from the newest change when that is later", () => {
        const model = tensorModel([tensor("a", 0, "attn", MIB, { lastChangeNs: 50 * S }), tensor("b", 0, "attn", MIB, { lastChangeNs: 20 * S })], { lastSampleNs: 0 });
        const scale = colourScale("recency", model, buildRows(model));
        expect(scale.nowNs).toBe(50 * S);
        expect(buildRows(model).map((r) => rowTone(r, scale))).toEqual([1, 2]);
    });

    it("the tone of a row in each mode", () => {
        const { model, rows } = traced();
        const tones = (by: Xray3dColourBy): number[] => rows.map((r) => rowTone(r, colourScale(by, model, rows)));
        expect(tones("resident")).toEqual(rows.map((r) => toneIndex(r.ratio)));
        expect(tones("resident")).toEqual([4, 2, 0, 3]);
        // 0, 10 (25%), 40 (the maximum) and 20 (50%) of 40.
        expect(tones("faults")).toEqual([0, 3, 1, 2]);
        // No change, 5 s, 30 s and 700 s.
        expect(tones("recency")).toEqual([0, 1, 2, 4]);
    });

    it("every tensor at zero faults: all none; one tensor holding all faults: it alone is red", () => {
        const zero = { faultsTotal: 0, faultBytesTotal: 0 };
        const quiet = tensorModel([tensor("a", 0, "attn", MIB, zero), tensor("b", 0, "attn", MIB, zero)]);
        const quietScale = colourScale("faults", quiet, buildRows(quiet));
        expect(quietScale.faultMax).toBe(0);
        expect(buildRows(quiet).map((r) => rowTone(r, quietScale))).toEqual([0, 0]);
        expect(colourUnavailable("faults", quiet, buildRows(quiet))).toBeNull();

        const one = tensorModel([tensor("a", 0, "attn", MIB, zero), tensor("b", 0, "attn", MIB, { faultsTotal: 9000, faultBytesTotal: 1 }), tensor("c", 0, "attn", MIB, zero)]);
        const oneScale = colourScale("faults", one, buildRows(one));
        expect(buildRows(one).map((r) => rowTone(r, oneScale))).toEqual([0, 1, 0]);
    });

    it("a layer cell the fault report does not reach, and a tensor without a total beside ones that have one: tone 0, counted as unknown", () => {
        const layers = layersModel([1, 0.5, 0], { faultLayers: [4, 0] });
        const rows = buildRows(layers);
        expect(rows.map((r) => rowTone(r, colourScale("faults", layers, rows)))).toEqual([1, 0, 0]);
        const mixed = tensorModel([tensor("a", 0, "attn", MIB, { faultsTotal: 3 }), tensor("b", 0, "attn", MIB)]);
        const mixedScale = colourScale("faults", mixed, buildRows(mixed));
        expect(buildRows(mixed).map((r) => rowTone(r, mixedScale))).toEqual([1, 0]);
        expect(mixedScale.faultsUnknown).toBe(1);
    });
});

describe("colourKey: the key inside the canvas frame", () => {
    it("Resident is the key the tab always had", () => {
        const { model, rows } = traced();
        expect(colourKey(colourScale("resident", model, rows))).toEqual({
            label: "Block colour: resident share",
            title: "Resident",
            entries: [
                { tone: 0, text: "cold" },
                { tone: 1, text: "<25%" },
                { tone: 2, text: "25–49%" },
                { tone: 3, text: "50–89%" },
                { tone: 4, text: "90%+" },
            ],
            note: "",
        });
    });

    it("Hard faults names the maximum in its heading, lists the tones in value order with the red beside 90%+, and says so when nothing faulted", () => {
        const { model, rows } = traced();
        expect(colourKey(colourScale("faults", model, rows))).toEqual({
            label: "Block colour: hard faults against the model's busiest tensor",
            title: "Hard faults (max 40)",
            entries: [
                { tone: 0, text: "none" },
                { tone: 4, text: "<25%" },
                { tone: 3, text: "25–49%" },
                { tone: 2, text: "50–89%" },
                { tone: 1, text: "90%+" },
            ],
            note: "",
        });
        // Every entry's text is the one of the tone its swatch shows.
        for (const entry of colourKey(colourScale("faults", model, rows)).entries) expect(entry.text).toBe(FAULT_KEY[entry.tone]);
        const zero = { faultsTotal: 0, faultBytesTotal: 0 };
        const quiet = tensorModel([tensor("a", 0, "attn", MIB, zero)]);
        const key = colourKey(colourScale("faults", quiet, buildRows(quiet)));
        expect(key.title).toBe("Hard faults (max 0)");
        expect(key.note).toBe("no hard faults recorded");
    });

    it("Hard faults names the row the maximum belongs to: a tensor, or a layer cell in layers mode", () => {
        const { model, rows } = traced();
        const perTensor = colourScale("faults", model, rows);
        expect(perTensor.perTensor).toBe(true);
        expect(colourKey(perTensor).label).toBe("Block colour: hard faults against the model's busiest tensor");
        expect(colourLegend(perTensor).lead).toBe("Colour: hard faults against the model's busiest tensor (max 40)");
        // Layers mode (X-ray 0.1.0, no per-tensor table): the rows are layer cells and the maximum is the largest per-cell total.
        const layers = layersModel([1, 0.5, 0], { faultLayers: [4, 0] });
        const perCell = colourScale("faults", layers, buildRows(layers));
        expect(perCell.perTensor).toBe(false);
        expect(colourKey(perCell).label).toBe("Block colour: hard faults against the model's busiest layer cell");
        expect(colourKey(perCell).title).toBe("Hard faults (max 4)");
        expect(colourLegend(perCell).lead).toBe("Colour: hard faults against the model's busiest layer cell (max 4)");
        expect(`${colourKey(perCell).label} ${colourLegend(perCell).lead}`).not.toContain("tensor");
    });

    it("Hard faults: while a row in view has no total, tone 0 reads 'none or no total' (unknown is not zero)", () => {
        const layers = layersModel([1, 0.5, 0], { faultLayers: [4, 0] });
        const scale = colourScale("faults", layers, buildRows(layers));
        expect(colourKey(scale).entries.map((e) => e.text)).toEqual(["none or no total", "<25%", "25–49%", "50–89%", "90%+"]);
        expect(colourKey(scale).entries.map((e) => e.tone)).toEqual([0, 4, 3, 2, 1]);
        expect(colourLegend(scale).tones[0]).toEqual({ tone: 0, text: "No hard faults, or no total" });
        // With a total on every row the tone is "none" again.
        const { model, rows } = traced();
        expect(colourKey(colourScale("faults", model, rows)).entries[0]).toEqual({ tone: 0, text: "none" });
        expect(colourLegend(colourScale("faults", model, rows)).tones[0]).toEqual({ tone: 0, text: "No hard faults" });
        // The other modes never use the words.
        expect(colourKey(colourScale("resident", layers, buildRows(layers))).entries[0]).toEqual({ tone: 0, text: "cold" });
    });

    it("Last change lists the tones from the oldest (green) to the newest (red)", () => {
        const { model, rows } = traced();
        expect(colourKey(colourScale("recency", model, rows))).toEqual({
            label: "Block colour: time since the last residency change",
            title: "Last residency change",
            entries: [
                { tone: 0, text: "no change in view" },
                { tone: 4, text: "10 min+" },
                { tone: 3, text: "1–10 min" },
                { tone: 2, text: "10 s–1 min" },
                { tone: 1, text: "<10 s" },
            ],
            note: "",
        });
    });
});

describe("colourLegend: the tones in words, for the legend without WebGL", () => {
    const cap = (s: string): string => `${s[0]!.toUpperCase()}${s.slice(1)}`;

    it("Resident: the five tones and nothing before them", () => {
        const { model, rows } = traced();
        expect(colourLegend(colourScale("resident", model, rows))).toEqual({ lead: "", tones: TONES.map((t, tone) => ({ tone, text: cap(TONE_TEXT[t]) })), note: "" });
    });

    it("Hard faults and Last change say first what the colour is (Last change: by which rule), then the tones in the key's order", () => {
        const { model, rows } = traced();
        expect(colourLegend(colourScale("faults", model, rows))).toEqual({
            lead: "Colour: hard faults against the model's busiest tensor (max 40)",
            tones: [
                { tone: 0, text: "No hard faults" },
                { tone: 4, text: "Under 25% of the model's maximum" },
                { tone: 3, text: "25% to under 50% of the model's maximum" },
                { tone: 2, text: "50% to under 90% of the model's maximum" },
                { tone: 1, text: "90% or more of the model's maximum" },
            ],
            note: "",
        });
        expect(colourLegend(colourScale("faults", model, rows)).tones.map((t) => t.text)).toEqual(KEY_ORDER.faults.map((i) => cap(FAULT_TEXT[i])));
        expect(colourLegend(colourScale("recency", model, rows))).toEqual({
            lead: "Colour: time since the tensor's resident share last changed by 5 points or more, measured from X-ray's latest sample",
            tones: [
                { tone: 0, text: "No change in view" },
                { tone: 4, text: "10 min or more" },
                { tone: 3, text: "1–10 min" },
                { tone: 2, text: "10 s–1 min" },
                { tone: 1, text: "Under 10 s" },
            ],
            note: "",
        });
        const quiet = tensorModel([tensor("a", 0, "attn", MIB, { faultsTotal: 0, faultBytesTotal: 0 })]);
        expect(colourLegend(colourScale("faults", quiet, buildRows(quiet))).note).toBe("No hard faults recorded");
    });
});

describe("the texts follow the mode", () => {
    it("changeText: the age beside the swatch, rounded down, or that no change is in view", () => {
        const { model, rows } = traced();
        const scale = colourScale("recency", model, rows);
        expect(rows.map((r) => changeText(r, scale))).toEqual(["no change in view", "5 s ago", "30 s ago", "11 min ago"]);
    });

    it("rowFacts with a scale states all three facts of a tensor in every mode", () => {
        const { model, rows } = traced();
        const c = rows[2]!;
        expect(rowFacts(c, colourScale("resident", model, rows))).toEqual([
            "Q4_K · 1.0 MiB · layer 1 · group ffn",
            "resident 0% (cold, not resident)",
            "hard faults 40 (160.0 KiB)",
            "last residency change 10 s–1 min ago",
            "GPU placement not reported",
        ]);
        // In Hard faults the fault line also says where the total stands against the maximum.
        expect(rowFacts(c, colourScale("faults", model, rows))).toEqual([
            "Q4_K · 1.0 MiB · layer 1 · group ffn",
            "resident 0% (cold, not resident)",
            "hard faults 40 (160.0 KiB), 90% or more of the model's maximum of 40",
            "last residency change 10 s–1 min ago",
            "GPU placement not reported",
        ]);
        expect(rowFacts(rows[1]!, colourScale("faults", model, rows))[2]).toBe("hard faults 10 (40.0 KiB), 25% to under 50% of the model's maximum of 40");
        // A zero says it all; a tensor without a change says so.
        expect(rowFacts(rows[0]!, colourScale("faults", model, rows)).slice(2)).toEqual(["hard faults 0", "no residency change in view", "GPU placement not reported"]);
        expect(rowFacts(rows[3]!, colourScale("recency", model, rows))[3]).toBe("last residency change 10 min or more ago");
        expect(rowFacts(rows[1]!, colourScale("recency", model, rows))[3]).toBe("last residency change under 10 s ago");
    });

    it("rowFacts: the tag of a faulting tensor stays last on the fault line; an untraced tensor has no share", () => {
        const model = tensorModel([tensor("a", 0, "attn", MIB, { faultsTotal: 4, faultBytesTotal: 0, faultedNow: true }), tensor("b", 0, "attn", MIB)]);
        const rows = buildRows(model);
        const scale = colourScale("faults", model, rows);
        expect(rowFacts(rows[0]!, scale)[2]).toBe("hard faults 4, 90% or more of the model's maximum of 4 · faulting now");
        expect(rowFacts(rows[1]!, scale)[2]).toBe("hard faults not traced");
    });

    it("rowFacts of a layer cell has no change line: X-ray's layer samples carry no per-tensor changes", () => {
        const layers = layersModel([1, 0.5, 0], { faultLayers: [4, 0] });
        const rows = buildRows(layers);
        expect(rowFacts(rows[0]!, colourScale("resident", layers, rows))).toEqual(["resident 100% (90% or more resident)", "hard faults 4", "GPU placement not reported"]);
        expect(rowFacts(rows[0]!, colourScale("faults", layers, rows))).toEqual(["resident 100% (90% or more resident)", "hard faults 4, 90% or more of the model's maximum of 4", "GPU placement not reported"]);
        expect(rowFacts(rows[2]!, colourScale("faults", layers, rows))).toEqual(["resident 0% (cold, not resident)", "hard faults not reported", "GPU placement not reported"]);
        // Without a scale the lines are the ones the view had before the switch.
        expect(rowFacts(rows[0]!)).toEqual(["resident 100% (90% or more resident)", "hard faults 4", "GPU placement not reported"]);
    });

    it("summaryText: unchanged in Resident, and one more sentence in the other two", () => {
        const { model, rows } = traced();
        const plain = summaryText(model, rows, false);
        expect(summaryText(model, rows, false, "", colourScale("resident", model, rows))).toBe(plain);
        const byFaults = summaryText(model, rows, false, "", colourScale("faults", model, rows));
        expect(byFaults).toContain(" Colour by hard faults (max 40): none: 1; under 25%: 0; 25% to under 50%: 1; 50% to under 90%: 1; 90% or more: 1. The table below lists every tensor.");
        expect(byFaults.replace(/ Colour by hard faults[^.]*\./, "")).toBe(plain);
        const byChange = summaryText(model, rows, false, "", colourScale("recency", model, rows));
        expect(byChange).toContain(
            " Colour by last residency change: no change in view: 1; 10 min or more ago: 1; 1–10 min ago: 0; 10 s–1 min ago: 1; under 10 s ago: 1. The table below lists every tensor.",
        );
        const quiet = tensorModel([tensor("a", 0, "attn", MIB, { faultsTotal: 0, faultBytesTotal: 0 })]);
        expect(summaryText(quiet, buildRows(quiet), false, "", colourScale("faults", quiet, buildRows(quiet)))).toContain(" Colour by hard faults: no hard faults recorded. The table below");
    });

    it("summaryText in Hard faults counts a row without a total on its own, never as 'none'", () => {
        // Layer cells with 4 faults, 0 faults, and one the report does not reach.
        const layers = layersModel([1, 0.5, 0], { faultLayers: [4, 0] });
        expect(summaryText(layers, buildRows(layers), false, "", colourScale("faults", layers, buildRows(layers)))).toContain(
            " Colour by hard faults (max 4): none: 1; no total: 1; under 25%: 0; 25% to under 50%: 0; 50% to under 90%: 0; 90% or more: 1. The table below lists every cell.",
        );
        const mixed = tensorModel([tensor("a", 0, "attn", MIB, { faultsTotal: 3 }), tensor("b", 0, "attn", MIB), tensor("c", 0, "attn", MIB)]);
        expect(summaryText(mixed, buildRows(mixed), false, "", colourScale("faults", mixed, buildRows(mixed)))).toContain(
            " Colour by hard faults (max 3): none: 0; no total: 2; under 25%: 0; 25% to under 50%: 0; 50% to under 90%: 0; 90% or more: 1.",
        );
        // Nothing faulted, and one row has no total.
        const quiet = tensorModel([tensor("a", 0, "attn", MIB, { faultsTotal: 0, faultBytesTotal: 0 }), tensor("b", 0, "attn", MIB)]);
        expect(summaryText(quiet, buildRows(quiet), false, "", colourScale("faults", quiet, buildRows(quiet)))).toContain(" Colour by hard faults: no hard faults recorded; no total: 1. The table below");
    });

    it("no text of the two scales names a tick", () => {
        for (const text of [...FAULT_KEY, ...FAULT_TEXT, FAULT_KEY_UNKNOWN, FAULT_TEXT_UNKNOWN, ...RECENCY_KEY, ...RECENCY_TEXT, NEEDS_HARD_FAULTS, NEEDS_TENSOR_LIST, NO_FAULT_TOTALS]) expect(text).not.toMatch(/tick/i);
        const code = read("../../src/xray3d/tones.ts").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
        expect(code).not.toMatch(/tick/i);
    });
});

describe("sorting by the last change", () => {
    it("newest first on the first click; rows without a change last in both directions", () => {
        const { rows } = traced();
        expect(nextSort(FILE_ORDER, "change")).toEqual({ key: "change", dir: "desc" });
        expect(sortRows(rows, { key: "change", dir: "desc" }).map((r) => r.name)).toEqual(["b", "c", "d", "a"]);
        expect(sortRows(rows, { key: "change", dir: "asc" }).map((r) => r.name)).toEqual(["d", "c", "b", "a"]);
    });
});

describe("scrubbing the fixture with a mode chosen", () => {
    const sweep = (events: readonly ObservatoryEvent[], step: number): void => {
        for (const chosen of COLOUR_MODES) {
            for (let end = 0; end <= events.length; end += step) {
                const view = buildXray3dView(events.slice(0, end));
                const model = view.models[0] ?? null;
                const rows = buildRows(model);
                const { by, fallback } = resolveColourBy(chosen, model, rows);
                expect(by === chosen ? fallback === "" : fallback !== "" && by === "resident").toBe(true);
                const scale = colourScale(by, model, rows);
                for (const r of rows) {
                    const tone = rowTone(r, scale);
                    if (!(tone >= 0 && tone <= 4)) expect.fail(`tone ${tone} of ${r.name} at ${end}`);
                    rowFacts(r, scale);
                    changeText(r, scale);
                }
                expect(colourKey(scale).entries).toHaveLength(5);
                if (model) summaryText(model, rows, true, "", scale);
            }
        }
    };

    it("every cursor of the traced fixture, forwards: a chosen mode is shown wherever its data is, and nothing throws", () => {
        const events = xrayFixtureEvents();
        sweep(events, 7);
        // With the tensor list in view all three modes are available, and some tensor has changed.
        const model = buildXray3dView(events).models[0]!;
        const rows = buildRows(model);
        for (const by of COLOUR_MODES) expect(colourUnavailable(by, model, rows)).toBeNull();
        const scale = colourScale("recency", model, rows);
        expect(scale.nowNs).toBeGreaterThanOrEqual(model.lastSampleNs);
        expect(rows.some((r) => rowTone(r, scale) > 0)).toBe(true);
        expect(colourScale("faults", model, rows).faultMax).toBeGreaterThan(0);
    });

    it("the fixture without tracing, an X-ray 0.1.0 recording and one with a re-map", () => {
        sweep(xrayFixtureEvents({ hardFaultTracing: false }), 11);
        const older = xrayFixtureEvents()
            .filter((e) => e.event_type !== "xray.model.tensors" && e.event_type !== "xray.faults.tensors" && e.event_type !== "xray.tensors.changed")
            .map((e) => ({ ...e, producer: { ...e.producer, version: "0.1.0" } }));
        sweep(older, 5);
        sweep(xrayFixtureEvents({ models: 2, remapTick: 7, keyframeTicks: [5, 18, 20], ticks: 30 }), 13);
        // Hard faults chosen, the data goes away (the untraced session), the mode falls back; in the traced one it is shown.
        const untraced = buildXray3dView(xrayFixtureEvents({ hardFaultTracing: false })).models[0]!;
        expect(resolveColourBy("faults", untraced, buildRows(untraced)).by).toBe("resident");
        const traced = buildXray3dView(xrayFixtureEvents()).models[0]!;
        expect(resolveColourBy("faults", traced, buildRows(traced)).by).toBe("faults");
    });
});
