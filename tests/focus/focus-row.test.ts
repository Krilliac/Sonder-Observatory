import { describe, expect, it } from "vitest";
import type { Focus } from "../../src/focus/focus";
import { chipForms, fitKind, fitRow, type RowFit } from "../../src/focus/focusRow";
import { CHIP_TITLE, chipTitleFor, focusWords, shortenMiddle, type FocusLinkState, type FocusTarget, type FocusWordsInput } from "../../src/focus/words";

// SYNTHETIC: the model and its identities are written out by hand.
function focus(layer: number | null, name = "qwen2.5:7b"): Focus {
    return { model: { node: "node-zq7", synthetic: true, instance: "inst-zq7", modelInstanceId: "mi-zq7", name }, layer, from: "inference" };
}

function words(tab: FocusWordsInput["tab"], f: Focus | null, target: FocusTarget | null, link: FocusLinkState = { kind: "linked", names: ["qwen2.5:7b"], byName: true }) {
    return focusWords({ tab, focus: f, target, link, outlined: true });
}

const TARGETS: FocusTarget[] = [
    { kind: "model" },
    { kind: "layer", from: 12, to: 12 },
    { kind: "layer", from: 12, to: 15 },
    { kind: "layer", from: 5, to: 5, files: 2 },
    { kind: "no-layer", layers: 32 },
    { kind: "no-place" },
    { kind: "away" },
    { kind: "unmapped" },
];

describe("the chip's compact form", () => {
    it("is the focus alone: the layer, the layer cell or the word model, without a reason or a name", () => {
        expect(words("memory", focus(40), { kind: "no-layer", layers: 32 }).chipCompact).toBe("Focus: layer 40");
        expect(words("inference", focus(12), { kind: "no-place" }).chipCompact).toBe("Focus: layer 12");
        expect(words("memory", focus(12), { kind: "away" }).chipCompact).toBe("Focus: layer 12");
        expect(words("memory", focus(13), { kind: "layer", from: 12, to: 15 }).chipCompact).toBe("Focus: layers 12–15");
        expect(words("memory", focus(5), { kind: "layer", from: 5, to: 5, files: 2 }).chipCompact).toBe("Focus: layer 5");
        expect(words("memory", focus(null), { kind: "model" }).chipCompact).toBe("Focus: model");
        expect(words("memory", focus(null), { kind: "unmapped" }).chipCompact).toBe("Focus: model");
    });

    it("is no longer than the chip, starts as it does, and is empty exactly when there is no chip", () => {
        for (const tab of ["inference", "memory"] as const) {
            for (const layer of [null, 3]) {
                for (const target of TARGETS) {
                    const w = words(tab, focus(layer, "Qwen2.5-Coder-32B-Instruct-Q4_K_M"), target);
                    expect(w.chipCompact.length, `${tab} ${JSON.stringify(target)}`).toBeLessThanOrEqual(w.chip.length);
                    expect(w.chip.startsWith(w.chipCompact) || w.chipCompact === "Focus: model", `${w.chip} / ${w.chipCompact}`).toBe(true);
                    expect(w.chipFull.startsWith("Focus: ")).toBe(true);
                    // The accessible name says the focus in full, whatever form the chip draws.
                    expect(w.chipLabel).toBe(`${w.chipFull}. Clear the focus in both tabs.`);
                }
            }
        }
        const none = words("memory", null, null);
        expect([none.chip, none.chipCompact, none.chipFull]).toEqual(["", "", ""]);
    });

    it("gives a title that says the focus in full wherever the chip draws less of it", () => {
        expect(chipTitleFor("Focus: layer 12", "Focus: layer 12")).toBe(CHIP_TITLE);
        expect(chipTitleFor("Focus: layer 40 (not in this model: it has 32 layers)", "Focus: layer 40")).toBe(`Focus: layer 40 (not in this model: it has 32 layers). ${CHIP_TITLE}.`);
        const w = words("memory", focus(40), { kind: "no-layer", layers: 32 });
        expect(w.chipTitle).toBe(chipTitleFor(w.chipFull, w.chip));
    });
});

describe("the readout line in parts", () => {
    it("puts every model name in the middle part, and the parts make the line", () => {
        const cases: [FocusWordsInput["tab"], FocusLinkState, string][] = [
            ["memory", { kind: "linked", names: ["m"], byName: true }, "m"],
            ["inference", { kind: "linked", names: ["a", "b"], byName: false }, "a; b"],
            ["memory", { kind: "none", siModel: "qwen2.5:7b" }, "qwen2.5:7b"],
            ["memory", { kind: "ambiguous", name: "q", count: 2 }, "q"],
            ["memory", { kind: "none", siModel: null }, ""],
            ["inference", { kind: "none", siModel: null }, ""],
            ["inference", { kind: "hidden" }, ""],
        ];
        for (const [tab, link, name] of cases) {
            const w = words(tab, null, null, link);
            expect(w.readoutParts.name, JSON.stringify(link)).toBe(name);
            expect(`${w.readoutParts.head}${w.readoutParts.name}${w.readoutParts.tail}`).toBe(w.readout);
        }
        // The kind of link is in the head, the tab in the tail: what a shortened name never takes.
        const linked = words("memory", null, null, { kind: "linked", names: ["m"], byName: true }).readoutParts;
        expect(linked).toEqual({ head: "Model link: by name, ", name: "m", tail: " in 3D Inference." });
    });
});

describe("shortenMiddle", () => {
    it("keeps both ends of the name around one ellipsis, the front half first", () => {
        expect(shortenMiddle("Qwen2.5-Coder-32B-Instruct-Q4_K_M", 12)).toBe("Qwen2.…Q4_K_M");
        expect(shortenMiddle("abcdefghij", 5)).toBe("abc…ij");
        expect(shortenMiddle("abcdefghij", 1)).toBe("a…");
        expect(shortenMiddle("abcdefghij", 0)).toBe("…");
    });

    it("leaves a name it has room for as it is", () => {
        expect(shortenMiddle("abc", 3)).toBe("abc");
        expect(shortenMiddle("abc", 10)).toBe("abc");
        expect(shortenMiddle("", 0)).toBe("");
    });

    it("counts characters, not UTF-16 units, so no character is split", () => {
        // 15 characters; the front half of 8 ends on the emoji, which is two UTF-16 units.
        const name = "模型-😀-名前-😀-model";
        const short = shortenMiddle(name, 8);
        expect(short).toBe("模型-😀…odel");
        expect(Array.from(short)).toHaveLength(9);
        expect(short).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    });
});

/** A row that fits while the chip is at least `chipAt` and at most `keepAt` characters of the name are kept. */
function row(chipAt: number, keepAt: number | null) {
    const applied: RowFit[] = [];
    let now: RowFit = { chip: 0, keep: null };
    const fits = (): boolean => now.chip >= chipAt && (keepAt === null || (now.keep !== null && now.keep <= keepAt));
    return {
        applied,
        apply: (fit: RowFit): void => {
            now = fit;
            applied.push(fit);
        },
        fits,
        now: (): RowFit => now,
    };
}

describe("the fit of the row", () => {
    it("keeps everything as written where it fits, and measures once", () => {
        const r = row(0, null);
        expect(fitRow(2, 33, r.apply, r.fits)).toEqual({ chip: 0, keep: null });
        expect(r.applied).toEqual([{ chip: 0, keep: null }]);
    });

    it("gives up the chip's usual form before any of the name", () => {
        const r = row(1, null);
        const fit = fitRow(2, 33, r.apply, r.fits);
        expect(fit).toEqual({ chip: 1, keep: null });
        expect(fitKind(fit)).toBe("compact-chip");
        expect(r.now()).toEqual(fit);
    });

    it("then keeps as much of the name as fits, and shows what it measured last", () => {
        for (const keepAt of [0, 1, 7, 16, 31, 32]) {
            const r = row(1, keepAt);
            const fit = fitRow(2, 33, r.apply, r.fits);
            expect(fit, `fits at ${keepAt}`).toEqual({ chip: 1, keep: keepAt });
            expect(fitKind(fit)).toBe("short-name");
            // The row is left in the state returned, which was measured to fit.
            expect(r.now()).toEqual(fit);
            expect(r.fits()).toBe(true);
            // A binary search: a handful of measures, not one per character.
            expect(r.applied.length).toBeLessThanOrEqual(2 + Math.ceil(Math.log2(33)) + 1);
        }
    });

    it("with no chip, shortens the name straight away", () => {
        const r = row(0, 10);
        expect(fitRow(0, 40, r.apply, r.fits)).toEqual({ chip: 0, keep: 10 });
    });

    it("where nothing fits, is left at its most compact: the compact chip and the ellipsis alone", () => {
        const never = row(99, null);
        expect(fitRow(2, 33, never.apply, () => false)).toEqual({ chip: 1, keep: 0 });
        expect(never.now()).toEqual({ chip: 1, keep: 0 });
        // A line with no name to shorten has nothing more to give.
        const nameless = row(99, null);
        expect(fitRow(2, 0, nameless.apply, () => false)).toEqual({ chip: 1, keep: null });
    });

    it("gives up no more than it has to: the state returned fits and the step before it does not, at every width", () => {
        // A measured row in miniature: the chip forms and the line (name kept to `keep` characters) take room side by side.
        const CHIPS = [30, 12];
        const NAME = 33;
        const FIXED = 20;
        const size = (fit: RowFit): number => CHIPS[fit.chip]! + FIXED + (fit.keep === null ? NAME : fit.keep + 1);
        let chipsTried = 0;
        for (let room = 0; room <= 90; room++) {
            let now: RowFit = { chip: 0, keep: null };
            const fits = (at: RowFit): boolean => size(at) <= room;
            const fit = fitRow(CHIPS.length, NAME, (f) => void (now = f), () => fits(now));
            const canFit = fits({ chip: 1, keep: 0 });
            if (!canFit) {
                // Nothing fits: the most compact state, said as such.
                expect(fit, `room ${room}`).toEqual({ chip: 1, keep: 0 });
                continue;
            }
            expect(fits(fit), `room ${room}: the state returned fits`).toBe(true);
            expect(now, `room ${room}: the row is left in it`).toEqual(fit);
            if (fit.keep === null) {
                // The chip's usual form is given up only where it did not fit with the whole line.
                if (fit.chip > 0) {
                    chipsTried++;
                    expect(fits({ chip: fit.chip - 1, keep: null }), `room ${room}: the fuller chip does not fit`).toBe(false);
                }
            } else {
                // Part of the name is given up only where the compact chip did not fit with the whole line,
                // and one more character of the name would not fit.
                expect(fits({ chip: 1, keep: null }), `room ${room}: the whole line with the compact chip does not fit`).toBe(false);
                if (fit.keep < NAME - 1) {
                    expect(fits({ chip: 1, keep: fit.keep + 1 }), `room ${room}: one more character does not fit`).toBe(false);
                }
            }
        }
        // The sweep reaches all three steps.
        expect(chipsTried).toBeGreaterThan(0);
    });

    it("lists the chip's forms fullest first, once each, and none for no chip", () => {
        expect(chipForms({ chip: "Focus: layer 40 (not in this model: it has 32 layers)", chipCompact: "Focus: layer 40" })).toEqual(["Focus: layer 40 (not in this model: it has 32 layers)", "Focus: layer 40"]);
        expect(chipForms({ chip: "Focus: layer 12", chipCompact: "Focus: layer 12" })).toEqual(["Focus: layer 12"]);
        expect(chipForms({ chip: "", chipCompact: "" })).toEqual([]);
        expect(fitKind({ chip: 0, keep: null })).toBe("full");
    });
});
