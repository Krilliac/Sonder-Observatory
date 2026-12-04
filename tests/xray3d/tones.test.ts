import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { themeVariables, THEME_NAMES } from "../../src/design/tokens";
import { residencyTone } from "../../src/xray/model";
import { FAULT_TOKEN, fmtPercent, fmtResident, mixOver, parseHexColor, toneColors, toneIndex, TONE_KEY, TONES, TONE_TEXT, type Rgb } from "../../src/xray3d/tones";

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

    it("the key names each tone in at most six characters, by the whole percentages the tone prints", () => {
        expect(Object.keys(TONE_KEY).sort()).toEqual([...TONES].sort());
        expect(TONES.map((t) => TONE_KEY[t])).toEqual(["cold", "<25%", "25\u201349%", "50\u201389%", "90%+"]);
        expect(new Set(Object.values(TONE_KEY)).size).toBe(TONES.length);
        for (const tone of TONES) expect(TONE_KEY[tone].length, tone).toBeLessThanOrEqual(6);
        // The ends of each range are percentages `fmtResident` prints for that tone, and the next whole percentage is the next tone's.
        expect([0.25, 0.4999].map(fmtResident)).toEqual(["25%", "49%"]);
        expect([0.5, 0.8999].map(fmtResident)).toEqual(["50%", "89%"]);
        expect([0.2499, 0.9].map(fmtResident)).toEqual(["24%", "90%"]);
        expect([0.2499, 0.25, 0.4999, 0.5, 0.8999, 0.9].map((r) => TONES[toneIndex(r)])).toEqual(["low", "mid", "mid", "high", "high", "full"]);
        // The long wording stays where there is room for it (legend without WebGL, hover label, table tooltip).
        expect(TONES.map((t) => TONE_TEXT[t])).toEqual(["cold, not resident", "under 25% resident", "25% to under 50% resident", "50% to under 90% resident", "90% or more resident"]);
    });

    it("fmtResident never prints a percentage outside the ratio's tone", () => {
        expect([0, 0.001, 0.004, 0.01, 0.2499, 0.25, 0.29, 0.4999, 0.5, 0.896, 0.8999, 0.9, 0.999, 1].map(fmtResident)).toEqual([
            "0%",
            "0%",
            "<1%",
            "1%",
            "24%",
            "25%",
            "29%",
            "49%",
            "50%",
            "89%",
            "89%",
            "90%",
            "99%",
            "100%",
        ]);
        // Rounding to the nearest would put these in the next tone's range.
        expect([0.896, 0.4999, 0.2499].map(fmtPercent)).toEqual(["90%", "50%", "25%"]);
        const range: Record<string, [number, number]> = { cold: [0, 0], low: [0, 24], mid: [25, 49], high: [50, 89], full: [90, 100] };
        for (let i = 0; i <= 10_000; i += 1) {
            const ratio = i / 10_000;
            const text = fmtResident(ratio);
            const tone = residencyTone(ratio);
            const [lo, hi] = range[tone]!;
            if (text === "<1%") {
                expect(tone, String(ratio)).toBe("low");
                continue;
            }
            const n = Number(text.slice(0, -1));
            if (n < lo || n > hi) expect.fail(`${ratio} prints ${text} in tone ${tone}`);
            // And it is the ratio rounded down, never up.
            if (n > ratio * 100 + 1e-6) expect.fail(`${ratio} prints ${text}`);
        }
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

/** CIE L*a*b* (D65) of an sRGB colour, for a perceptual distance between two colours. */
function lab(rgb: Rgb): [number, number, number] {
    const lin = rgb.map((v) => {
        const c = v / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    const x = (0.4124564 * lin[0]! + 0.3575761 * lin[1]! + 0.1804375 * lin[2]!) / 0.95047;
    const y = 0.2126729 * lin[0]! + 0.7151522 * lin[1]! + 0.072175 * lin[2]!;
    const z = (0.0193339 * lin[0]! + 0.119192 * lin[1]! + 0.9503041 * lin[2]!) / 1.08883;
    const f = (t: number): number => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116);
    return [116 * f(y) - 16, 500 * (f(x) - f(y)), 200 * (f(y) - f(z))];
}

/** CIE76 colour difference: about 2.3 is just noticeable; 25 and more reads as another colour. */
function deltaE(a: string, b: string): number {
    const p = lab(parseHexColor(a)!);
    const q = lab(parseHexColor(b)!);
    return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
}

describe("the fault pin's colour", () => {
    it("is a token outside the residency ramp, and not the error red", () => {
        expect(FAULT_TOKEN).toBe("--semantic-attention");
        // The tokens the five tones are made of (ToneSources).
        expect(["--color-elevated", "--color-surface", "--semantic-error", "--semantic-warning", "--semantic-healthy"]).not.toContain(FAULT_TOKEN);
        // The scene reads the pin's colour from it.
        expect(read("../../src/xray3d/scene.ts")).toContain("fault: v(FAULT_TOKEN,");
    });

    it("is far from every tone, the canvas background and the selection outline in both themes", () => {
        for (const theme of THEME_NAMES) {
            const vars = themeVariables(tokens, theme);
            const pin = vars[FAULT_TOKEN]!;
            expect(parseHexColor(pin), `${theme} ${FAULT_TOKEN}`).not.toBeNull();
            const colors = toneColors({
                elevated: vars["--color-elevated"]!,
                surface: vars["--color-surface"]!,
                error: vars["--semantic-error"]!,
                warning: vars["--semantic-warning"]!,
                healthy: vars["--semantic-healthy"]!,
            });
            const distances = TONES.map((tone) => deltaE(pin, colors[tone]));
            console.log(`fault pin ${pin} (${theme}): delta E to ${TONES.map((t, i) => `${t} ${distances[i]!.toFixed(0)}`).join(", ")}`);
            for (const [i, tone] of TONES.entries()) expect(distances[i]!, `${theme} ${tone}`).toBeGreaterThan(40);
            expect(deltaE(pin, vars["--color-background"]!), `${theme} background`).toBeGreaterThan(40);
            expect(deltaE(pin, vars["--color-markSelected"]!), `${theme} selection`).toBeGreaterThan(40);
            // The colour it replaced, the error red, is the source of the "under 25%" tone: far nearer to that tone than the pin is.
            const red = deltaE(vars["--semantic-error"]!, colors.low);
            expect(red, `${theme} error red against the low tone`).toBeLessThan(distances[TONES.indexOf("low")]! / 2);
            expect(deltaE(pin, vars["--semantic-error"]!), `${theme} error red`).toBeGreaterThan(40);
        }
    });
});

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
