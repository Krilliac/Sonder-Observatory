import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { themeVariables, THEME_NAMES } from "../../src/design/tokens";
import { residencyTone } from "../../src/xray/model";
import { fmtPercent, mixOver, parseHexColor, toneColors, toneIndex, TONES, TONE_TEXT } from "../../src/xray3d/tones";

const read = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
const tokens = JSON.parse(read("../../design/tokens.json"));

describe("residency tones: the flat Memory panel's five tones", () => {
    it("lists the tones coldest first and indexes a ratio by the flat panel's thresholds", () => {
        expect(TONES).toEqual(["cold", "low", "mid", "high", "full"]);
        const cases: [number, number][] = [
            [0, 0],
            [0.001, 0],
            [0.002, 1],
            [0.2499, 1],
            [0.25, 2],
            [0.4999, 2],
            [0.5, 3],
            [0.8999, 3],
            [0.9, 4],
            [1, 4],
        ];
        for (const [ratio, index] of cases) {
            expect(toneIndex(ratio), String(ratio)).toBe(index);
            expect(TONES[toneIndex(ratio)]).toBe(residencyTone(ratio));
        }
    });

    it("words every tone, each differently", () => {
        expect(Object.keys(TONE_TEXT).sort()).toEqual([...TONES].sort());
        expect(new Set(Object.values(TONE_TEXT)).size).toBe(TONES.length);
        expect(TONE_TEXT.cold).toBe("cold, not resident");
        expect(TONE_TEXT.full).toBe("90% or more resident");
    });

    it("prints a ratio as the flat panel does", () => {
        expect([0, 0.004, 0.005, 0.524, 0.999, 1].map(fmtPercent)).toEqual(["0%", "0%", "1%", "52%", "100%", "100%"]);
    });
});

describe("parseHexColor and mixOver", () => {
    it("parses #rgb and #rrggbb in either case, with spaces around", () => {
        expect(parseHexColor("#EF4444")).toEqual([239, 68, 68]);
        expect(parseHexColor(" #ef4444 ")).toEqual([239, 68, 68]);
        expect(parseHexColor("#0f8")).toEqual([0, 255, 136]);
    });

    it("returns null for anything that is not a hex colour", () => {
        for (const text of ["", "red", "#12", "#12345", "#1234567", "rgb(1, 2, 3)", "#ggg", "var(--color-surface)"]) {
            expect(parseHexColor(text), text).toBeNull();
        }
    });

    it("mixes a share of one colour over another, per channel", () => {
        expect(mixOver("#ffffff", "#000000", 0.5)).toBe("#808080");
        expect(mixOver("#ff0000", "#0000ff", 0.25)).toBe("#4000bf");
        expect(mixOver("#102030", "#ffffff", 1)).toBe("#102030");
        expect(mixOver("#102030", "#abcdef", 0)).toBe("#abcdef");
    });

    it("clamps the share and leaves a colour it cannot parse alone", () => {
        expect(mixOver("#ffffff", "#000000", 7)).toBe("#ffffff");
        expect(mixOver("#ffffff", "#000000", -1)).toBe("#000000");
        expect(mixOver("tomato", "#000000", 0.5)).toBe("tomato");
        expect(mixOver("#ffffff", "black", 0.5)).toBe("#ffffff");
    });
});

/** The share of each tone's token in src/xray/xray.css: `color-mix(in srgb, var(--semantic-x) N%, transparent)`, or the bare token. */
function flatPanelTone(css: string, tone: string): { token: string; share: number } {
    const rule = new RegExp(`\\.xray-${tone}\\s*\\{([^}]*)\\}`).exec(css);
    expect(rule, `.xray-${tone} rule`).not.toBeNull();
    const mix = /background:\s*color-mix\(in srgb,\s*var\((--[\w-]+)\)\s+(\d+)%,\s*transparent\)/.exec(rule![1]!);
    if (mix) {
        return { token: mix[1]!, share: Number(mix[2]) / 100 };
    }
    const plain = /background:\s*var\((--[\w-]+)\)/.exec(rule![1]!);
    expect(plain, `.xray-${tone} background`).not.toBeNull();
    return { token: plain![1]!, share: 1 };
}

describe("toneColors: the scene's colours come from the flat panel's tokens", () => {
    it("uses the token and share of each .xray-<tone> class, painted on the surface colour", () => {
        const css = read("../../src/xray/xray.css").replace(/\/\*[\s\S]*?\*\//g, "");
        for (const theme of THEME_NAMES) {
            const vars = themeVariables(tokens, theme);
            const colors = toneColors({
                elevated: vars["--color-elevated"]!,
                surface: vars["--color-surface"]!,
                error: vars["--semantic-error"]!,
                warning: vars["--semantic-warning"]!,
                healthy: vars["--semantic-healthy"]!,
            });
            for (const tone of TONES) {
                const flat = flatPanelTone(css, tone);
                const expected = flat.share === 1 ? vars[flat.token]!.toLowerCase() : mixOver(vars[flat.token]!, vars["--color-surface"]!, flat.share);
                expect(colors[tone].toLowerCase(), `${theme} ${tone}`).toBe(expected);
            }
        }
    });

    it("gives five different opaque colours in both themes", () => {
        for (const theme of THEME_NAMES) {
            const vars = themeVariables(tokens, theme);
            const colors = toneColors({
                elevated: vars["--color-elevated"]!,
                surface: vars["--color-surface"]!,
                error: vars["--semantic-error"]!,
                warning: vars["--semantic-warning"]!,
                healthy: vars["--semantic-healthy"]!,
            });
            const list = TONES.map((t) => colors[t].toLowerCase());
            expect(new Set(list).size, theme).toBe(5);
            for (const c of list) {
                expect(parseHexColor(c), c).not.toBeNull();
            }
        }
    });
});
