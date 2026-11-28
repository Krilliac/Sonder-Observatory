/**
 * Metric strip preference (UX redesign slice 5): the strip of six key metrics
 * is no longer permanent chrome. It is shown on Overview and off on the other
 * views unless the viewer asks for it with #metrics-toggle. This module is the
 * pure part: whether the strip is shown on a view and how the viewer's choice
 * is stored. app.ts applies the result to the DOM; the strip itself stays
 * rendered and current while it is not shown.
 *
 * The choice is a per-viewer convenience kept in localStorage in the
 * splitter.ts style: two helpers that never throw, and a strip that still
 * works without storage.
 */
import type { ViewId } from "./appLayout";

/** The viewer's stored choice per group of views; null means "use the default". */
export interface MetricsPref {
    /** Overview. */
    overview: boolean | null;
    /** Events, 3D Inference, Diagnostics and Agents share one choice. */
    other: boolean | null;
}

export const METRICS_STORAGE_KEY = "sonder-observatory.metrics";

function choiceOrNull(value: unknown): boolean | null {
    return typeof value === "boolean" ? value : null;
}

/**
 * Reads a stored preference. Anything unreadable (null, not JSON, not an
 * object) is no choice at all; a field that is not a boolean is dropped on its
 * own, so one bad field does not discard the other group's choice.
 */
export function parseMetricsPref(raw: string | null): MetricsPref {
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
    return { overview: choiceOrNull(fields.overview), other: choiceOrNull(fields.other) };
}

export function serializeMetricsPref(pref: MetricsPref): string {
    return JSON.stringify({ overview: pref.overview, other: pref.other });
}

/**
 * `pref` with `shown` chosen for the group `view` belongs to; the other group
 * is untouched. Compare has no group (its strip is never shown), so it
 * returns an equal copy.
 */
export function withMetricsChoice(pref: MetricsPref, view: ViewId, shown: boolean): MetricsPref {
    if (view === "compare") {
        return { overview: pref.overview, other: pref.other };
    }
    return view === "overview" ? { overview: shown, other: pref.other } : { overview: pref.overview, other: shown };
}

/**
 * Whether the strip is shown on `view`. First match wins: Compare never shows
 * it (the strip is scoped to the replay cursor and Compare reads whole
 * recordings); a stored choice for the view's group; otherwise shown on
 * Overview and hidden everywhere else.
 */
export function metricsShown(pref: MetricsPref, view: ViewId): boolean {
    if (view === "compare") {
        return false;
    }
    const stored = view === "overview" ? pref.overview : pref.other;
    return stored ?? view === "overview";
}

export function readMetricsPref(storage: Storage | null): MetricsPref {
    try {
        return parseMetricsPref(storage?.getItem(METRICS_STORAGE_KEY) ?? null);
    } catch {
        return { overview: null, other: null };
    }
}

export function writeMetricsPref(storage: Storage | null, pref: MetricsPref): void {
    try {
        storage?.setItem(METRICS_STORAGE_KEY, serializeMetricsPref(pref));
    } catch {
        // Not persisted; the choice still applies to this page.
    }
}
