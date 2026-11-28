/**
 * Time dock (UX redesign slice 4): the transport, the scrubber and the
 * timeline tracks sit in one dock above every view. The dock has two sizes:
 * "strip" (transport and scrubber) and "tracks" (the nine timeline tracks
 * under them). This module is the pure part: which size applies, how the
 * viewer's choice is stored, and what the scrubber says to assistive
 * technology. app.ts applies the result to the DOM.
 *
 * The choice is a per-viewer convenience kept in localStorage in the
 * splitter.ts style: two helpers that never throw, and a dock that still
 * works without storage.
 */
import type { ViewId } from "./appLayout";
import { fmtRelNs } from "./format";
import "./timeDock.css";

export type DockSize = "strip" | "tracks";

/** The viewer's stored choice per group of views; null means "use the default". */
export interface DockPref {
    /** Overview. */
    overview: DockSize | null;
    /** Events, 3D Inference, Diagnostics and Agents share one choice. */
    other: DockSize | null;
}

export const DOCK_STORAGE_KEY = "sonder-observatory.dock";

/** Below either bound Overview starts as the strip, so the cards keep the first screen. */
export const DOCK_TRACKS_MIN_WIDTH = 900;
export const DOCK_TRACKS_MIN_HEIGHT = 800;

function sizeOrNull(value: unknown): DockSize | null {
    return value === "strip" || value === "tracks" ? value : null;
}

/**
 * Reads a stored preference. Anything unreadable (null, not JSON, not an
 * object) is no choice at all; a field that is not a size is dropped on its
 * own, so one bad field does not discard the other group's choice.
 */
export function parseDockPref(raw: string | null): DockPref {
    if (raw === null) {
        return { overview: null, other: null };
    }
    let value: unknown;
    try {
        value = JSON.parse(raw);
    } catch {
        return { overview: null, other: null };
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return { overview: null, other: null };
    }
    const fields = value as Record<string, unknown>;
    return { overview: sizeOrNull(fields.overview), other: sizeOrNull(fields.other) };
}

export function serializeDockPref(pref: DockPref): string {
    return JSON.stringify({ overview: pref.overview, other: pref.other });
}

/**
 * `pref` with `size` chosen for the group `view` belongs to; the other group
 * is untouched. Compare has no group (its dock is always the strip), so it
 * returns an equal copy.
 */
export function withDockChoice(pref: DockPref, view: ViewId, size: DockSize): DockPref {
    if (view === "compare") {
        return { overview: pref.overview, other: pref.other };
    }
    return view === "overview" ? { overview: size, other: pref.other } : { overview: pref.overview, other: size };
}

/**
 * The size the dock has on `view`. First match wins: Compare is the strip (it
 * reads whole recordings, not the cursor); a stored choice for the view's
 * group; otherwise the tracks on Overview when the viewport is at least
 * 900 wide and 800 high, and the strip everywhere else.
 */
export function resolveDockSize(pref: DockPref, view: ViewId, viewport: { width: number; height: number }): DockSize {
    if (view === "compare") {
        return "strip";
    }
    const stored = view === "overview" ? pref.overview : pref.other;
    if (stored !== null) {
        return stored;
    }
    return view === "overview" && viewport.width >= DOCK_TRACKS_MIN_WIDTH && viewport.height >= DOCK_TRACKS_MIN_HEIGHT ? "tracks" : "strip";
}

/** aria-valuetext of #scrubber, for example "9.562 s of 17.043 s, 335 of 575 events". */
export function scrubberValueText(i: { cursorNs: number; durationNs: number; visible: number; total: number }): string {
    return `${fmtRelNs(i.cursorNs)} of ${fmtRelNs(i.durationNs)}, ${i.visible} of ${i.total} events`;
}

export function readDockPref(storage: Storage | null): DockPref {
    try {
        return parseDockPref(storage?.getItem(DOCK_STORAGE_KEY) ?? null);
    } catch {
        return { overview: null, other: null };
    }
}

export function writeDockPref(storage: Storage | null, pref: DockPref): void {
    try {
        storage?.setItem(DOCK_STORAGE_KEY, serializeDockPref(pref));
    } catch {
        // Not persisted; the choice still applies to this page.
    }
}
