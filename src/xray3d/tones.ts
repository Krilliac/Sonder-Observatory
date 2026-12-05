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

/** What the blocks are coloured by: the resident share (the default), cumulative hard faults, or the time since the last residency change. */
export type Xray3dColourBy = "resident" | "faults" | "recency";

/** The modes in the order of the "Colour by" control. */
export const COLOUR_MODES: readonly Xray3dColourBy[] = ["resident", "faults", "recency"];

/**
 * A position in TONES: the one ramp every colour mode draws with. Index 0 is the neutral tone (the elevated
 * surface), 1 the error red, 2 and 3 the two warning ambers, 4 the healthy green (`toneColors`). In Resident the
 * red is "nearly all paged out" and the green "resident"; the other two modes put what the reader should notice
 * at the red end too (the busiest tensor or layer cell, the newest change) and the settled end at the green.
 */
export type ToneIndex = 0 | 1 | 2 | 3 | 4;

type FiveTexts = readonly [string, string, string, string, string];

/**
 * The order in which a mode's key and legend list the tones, as tone indices: by value, smallest first. Resident
 * lists the ramp as it is; in the other two the red end is the largest value, so their four coloured tones are
 * listed from the green one to the red one.
 */
export const KEY_ORDER: Record<Xray3dColourBy, readonly ToneIndex[]> = {
    resident: [0, 1, 2, 3, 4],
    faults: [0, 4, 3, 2, 1],
    recency: [0, 4, 3, 2, 1],
};

/**
 * The tone of a cumulative hard-fault total against the largest total of the model (`modelMax`): 0 for no faults;
 * then 90% or more of the maximum is tone 1 (the ramp's red: the busiest rows), 50% to under 90% tone 2, 25%
 * to under 50% tone 3 and under 25% tone 4 (the green: few faults). The edges are the resident view's (25%, 50%
 * and 90% belong to the larger share). A total the events do not carry (null), one that is not a count, and any
 * total while the maximum is 0 get tone 0; the texts say when that tone also stands for "no total".
 */
export function faultTone(faultsTotal: number | null, modelMax: number): ToneIndex {
    if (faultsTotal === null || !(faultsTotal > 0) || !(modelMax > 0)) {
        return 0;
    }
    const share = faultsTotal / modelMax;
    return share < 0.25 ? 4 : share < 0.5 ? 3 : share < 0.9 ? 2 : 1;
}

/** The hard-fault tones as briefly as they can be said, for the key inside the canvas frame. By tone index. */
export const FAULT_KEY: FiveTexts = ["none", TONE_KEY.full, TONE_KEY.high, TONE_KEY.mid, TONE_KEY.low];

/** The hard-fault tones in words (hover label, selection readout, table tooltip, legend). By tone index. */
export const FAULT_TEXT: FiveTexts = [
    "no hard faults",
    "90% or more of the model's maximum",
    "50% to under 90% of the model's maximum",
    "25% to under 50% of the model's maximum",
    "under 25% of the model's maximum",
];

/**
 * The same while several models are shown ("Show: All models"): every row stands against the maximum of its own
 * model, and "the model" would be none of them. By tone index.
 */
export const FAULT_TEXT_SEVERAL: FiveTexts = [
    "no hard faults",
    "90% or more of its model's maximum",
    "50% to under 90% of its model's maximum",
    "25% to under 50% of its model's maximum",
    "under 25% of its model's maximum",
];

/** What tone 0 of Hard faults reads while a row in view has no fault total: unknown is not zero. */
export const FAULT_KEY_UNKNOWN = "none or no total";
export const FAULT_TEXT_UNKNOWN = "no hard faults, or no total";

const NS_PER_SECOND = 1_000_000_000;

/**
 * The tone of the time between a tensor's last residency change (`lastChangeNs`, a mono_ns) and `nowNs`: 0 for no
 * change in view (null); then under 10 seconds is tone 1 (the ramp's red: changing now), 10 seconds to under 1
 * minute tone 2, 1 to under 10 minutes tone 3, and 10 minutes or more tone 4 (the green: settled). A change newer
 * than `nowNs` counts as just now; a time that is not a number as none.
 */
export function recencyTone(lastChangeNs: number | null, nowNs: number): ToneIndex {
    if (lastChangeNs === null || !Number.isFinite(lastChangeNs) || !Number.isFinite(nowNs)) {
        return 0;
    }
    const age = nowNs - lastChangeNs;
    return age < 10 * NS_PER_SECOND ? 1 : age < 60 * NS_PER_SECOND ? 2 : age < 600 * NS_PER_SECOND ? 3 : 4;
}

/**
 * The last-change tones in words, by tone index. Tone 0 is "no change in view": the tab knows only the events at
 * or before the cursor that are in view, so it cannot say "never". Tone 4 is "10 min or more", not "over 10 min":
 * an age of exactly 10 minutes is in it (`recencyTone`), and `fmtAge` prints "10 min" for it.
 */
export const RECENCY_TEXT: FiveTexts = ["no change in view", "under 10 s", "10 s–1 min", "1–10 min", "10 min or more"];

/**
 * The last-change tones for the key inside the canvas frame, by tone index: the time ranges in short form.
 * "10 min+" is "10 min or more", as TONE_KEY's "90%+" is "90% or more".
 */
export const RECENCY_KEY: FiveTexts = [RECENCY_TEXT[0], "<10 s", RECENCY_TEXT[2], RECENCY_TEXT[3], "10 min+"];

/**
 * A time span in mono_ns as "<1 s", "9 s", "4 min" or "1 h 5 min", rounded down to the unit shown, so the number
 * never reads as the next tone of `recencyTone` (9.9 s is "9 s", 599.9 s is "9 min"). A negative span reads "<1 s".
 */
export function fmtAge(ageNs: number): string {
    const seconds = Math.floor(Math.max(0, ageNs) / NS_PER_SECOND);
    if (seconds < 1) {
        return "<1 s";
    }
    if (seconds < 60) {
        return `${seconds} s`;
    }
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) {
        return `${minutes} min`;
    }
    const rest = minutes % 60;
    return `${Math.floor(minutes / 60)} h${rest > 0 ? ` ${rest} min` : ""}`;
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
