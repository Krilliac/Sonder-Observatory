/**
 * Residency tones of the 3D Memory view. The five tones and their thresholds
 * are the flat "Memory (X-ray)" panel's (`residencyTone`, src/xray/model.ts),
 * and the scene colours are computed from the same design tokens as that
 * panel's CSS classes (`.xray-cold` ... `.xray-full`, src/xray/xray.css), so
 * a block and a cell of the flat panel with the same ratio look the same.
 * Pure: no DOM, no three.js.
 */
import { residencyTone } from "../xray/model";

export type ResidencyTone = ReturnType<typeof residencyTone>;

/** Coldest first; a tone's position is its index in the scene's colour table. */
export const TONES: readonly ResidencyTone[] = ["cold", "low", "mid", "high", "full"];

/** What each tone means, in words (legend, hover label, table). */
export const TONE_TEXT: Record<ResidencyTone, string> = {
    cold: "cold, not resident",
    low: "under 25% resident",
    mid: "25% to under 50% resident",
    high: "50% to under 90% resident",
    full: "90% or more resident",
};

/**
 * Each tone as briefly as it can be said, for the key inside the canvas frame (one line in a 440 px canvas). The
 * ranges are the whole percentages the tone prints (`fmtResident`), so "25–49%" is TONE_TEXT's "25% to under 50%".
 */
export const TONE_KEY: Record<ResidencyTone, string> = {
    cold: "cold",
    low: "<25%",
    mid: "25–49%",
    high: "50–89%",
    full: "90%+",
};

/**
 * The CSS variable of the hard-fault pin and its legend swatch: `semantic.attention` (purple). It is not one of the
 * tokens the five tones are made of, and red (`semantic.error`, the "under 25%" tone) means error in this app
 * (docs/UX.md). tests/xray3d/tones.test.ts checks its distance from every tone in both themes.
 */
export const FAULT_TOKEN = "--semantic-attention";

/** Index into TONES for a resident ratio. */
export function toneIndex(ratio: number): number {
    return TONES.indexOf(residencyTone(ratio));
}

/** "52%", as the flat panel prints a ratio. */
export function fmtPercent(ratio: number): string {
    return `${Math.round(ratio * 100)}%`;
}

/** The whole percentages a tone can print: its thresholds in src/xray/model.ts (`residencyTone`), as integers. */
const TONE_PERCENT: Record<ResidencyTone, readonly [number, number]> = {
    cold: [0, 0],
    low: [0, 24],
    mid: [25, 49],
    high: [50, 89],
    full: [90, 100],
};

/**
 * A resident ratio as a percentage that never contradicts the ratio's tone: rounded down and kept inside the
 * tone's range, so 0.896 is "89%" (50% to under 90%), not "90%". A tensor that is not cold but under 1% is "<1%".
 * For a number shown next to its tone (table, hover label, selection readout); `fmtPercent` is for the others.
 */
export function fmtResident(ratio: number): string {
    const [lo, hi] = TONE_PERCENT[residencyTone(ratio)];
    // The small addend keeps 0.29 * 100 (28.999999999999996) at 29.
    const percent = Math.min(hi, Math.max(lo, Math.floor(ratio * 100 + 1e-9)));
    return percent === 0 && hi > 0 ? "<1%" : `${percent}%`;
}

export type Rgb = readonly [number, number, number];

/** Parses `#rgb` or `#rrggbb` (the form of every colour token); null for anything else. */
export function parseHexColor(text: string): Rgb | null {
    const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(text.trim());
    if (!m) {
        return null;
    }
    const hex = m[1]!.length === 3 ? [...m[1]!].map((c) => c + c).join("") : m[1]!;
    return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
}

function toHex(rgb: Rgb): string {
    return `#${rgb.map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, "0")).join("")}`;
}

/**
 * `color` at `share` (0..1) over `under`, mixed per sRGB channel: what CSS
 * `color-mix(in srgb, color share%, transparent)` gives when painted on an
 * opaque `under`. Returns `color` unchanged when either one is not a hex colour.
 */
export function mixOver(color: string, under: string, share: number): string {
    const a = parseHexColor(color);
    const b = parseHexColor(under);
    if (!a || !b) {
        return color;
    }
    const t = Math.min(1, Math.max(0, share));
    return toHex([a[0] * t + b[0] * (1 - t), a[1] * t + b[1] * (1 - t), a[2] * t + b[2] * (1 - t)]);
}

/** The colour tokens the tones are made of (values of the CSS variables in the comments). */
export interface ToneSources {
    /** --color-elevated */
    elevated: string;
    /** --color-surface: what the flat panel's translucent tones are painted on. */
    surface: string;
    /** --semantic-error */
    error: string;
    /** --semantic-warning */
    warning: string;
    /** --semantic-healthy */
    healthy: string;
}

/** Opaque scene colour per tone, with the shares of src/xray/xray.css (70% error, 60% and 90% warning). */
export function toneColors(src: ToneSources): Record<ResidencyTone, string> {
    return {
        cold: src.elevated,
        low: mixOver(src.error, src.surface, 0.7),
        mid: mixOver(src.warning, src.surface, 0.6),
        high: mixOver(src.warning, src.surface, 0.9),
        full: src.healthy,
    };
}
