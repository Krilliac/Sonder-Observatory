/**
 * Event-range selection for exports. Mirrors the renderer's event-table
 * filter (class + lower-case substring over type / id / request / run / agent / producer) and
 * adds an optional replay-time window, so "export what I am looking at" and
 * "export the whole session" use the same code path.
 */
import type { ObservatoryEvent } from "../protocol/events";
import { classifyEvent, eventSearchText } from "../query/classify";
import { EventFilterIndex, type EventFilterClass } from "../query/eventFilterIndex";
import { isPrefillDecodeEvent } from "../query/prefillDecode";
import { onSessionReset } from "../replay/lookup";
import { snapshotBacking } from "../replay/session";

const sharedExportFilterIndex = new EventFilterIndex();

onSessionReset(() => {
    sharedExportFilterIndex.clear();
});

/** Releases any backing array or snapshot retained by the shared export filter index. */
export function clearExportFilterCache(): void {
    sharedExportFilterIndex.clear();
}

/** @internal True while the shared export filter index retains a strong reference to a backing array or snapshot. */
export function hasExportFilterCache(): boolean {
    const idx = sharedExportFilterIndex as unknown as { data: unknown; events: unknown; followed: unknown };
    return idx.data !== null || idx.events !== null || idx.followed !== null;
}

export interface ExportRange {
    /** Event class, `"all"` (default), or `"prefill_decode"` (`isPrefillDecodeEvent`). */
    cls?: EventFilterClass;
    /** Case-insensitive substring over event type, id, request id, run id, agent id and producer name. */
    text?: string;
    /** Inclusive lower bound, producer mono_ns. */
    fromNs?: number | null;
    /** Inclusive upper bound, producer mono_ns (for example the replay cursor). */
    toNs?: number | null;
}

function finiteBound(ns: number | null | undefined): number | null {
    return typeof ns === "number" && Number.isFinite(ns) ? ns : null;
}

export function isFullRange(range: ExportRange = {}): boolean {
    return (
        (range.cls ?? "all") === "all" &&
        (range.text ?? "").trim() === "" &&
        finiteBound(range.fromNs) === null &&
        finiteBound(range.toNs) === null
    );
}

/**
 * Returns the events (in their given replay order) that fall inside `range`.
 * Never mutates or copies events; returns the input array itself for a full range.
 */
export function filterEvents(events: readonly ObservatoryEvent[], range: ExportRange = {}): readonly ObservatoryEvent[] {
    if (isFullRange(range)) {
        sharedExportFilterIndex.clear();
        return events;
    }
    if (snapshotBacking(events) !== null) {
        return sharedExportFilterIndex.filterEventsForExport(events, range);
    }
    sharedExportFilterIndex.clear();
    const cls = range.cls ?? "all";
    const text = (range.text ?? "").trim().toLowerCase();
    const from = finiteBound(range.fromNs) ?? -Infinity;
    const to = finiteBound(range.toNs) ?? Infinity;
    return events.filter(
        (e) =>
            Number.isFinite(e.mono_ns) &&
            e.mono_ns >= from &&
            e.mono_ns <= to &&
            (cls === "all" || (cls === "prefill_decode" ? isPrefillDecodeEvent(e) : classifyEvent(e) === cls)) &&
            (text === "" || eventSearchText(e).includes(text)),
    );
}

/** Human-readable description of a range, e.g. "class=error · text=\"tool\" · 1.000 s–4.000 s". */
export function describeRange(range: ExportRange, originNs: number): string {
    if (isFullRange(range)) {
        return "full session";
    }
    const origin = Number.isFinite(originNs) ? originNs : 0;
    const from = finiteBound(range.fromNs);
    const to = finiteBound(range.toNs);
    const parts: string[] = [];
    if ((range.cls ?? "all") !== "all") {
        parts.push(`class=${range.cls}`);
    }
    if ((range.text ?? "").trim() !== "") {
        parts.push(`text="${(range.text ?? "").trim()}"`);
    }
    if (from !== null || to !== null) {
        const f = from !== null ? `${((from - origin) / 1e9).toFixed(3)} s` : "start";
        const t = to !== null ? `${((to - origin) / 1e9).toFixed(3)} s` : "end";
        parts.push(`${f}–${t}`);
    }
    return parts.join(" · ");
}
