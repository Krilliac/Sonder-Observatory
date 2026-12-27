import type { ObservatoryEvent } from "../protocol/events";
import { classifyEvent, eventSearchText } from "../query/classify";
import { isPrefillDecodeEvent } from "../query/prefillDecode";
import { upperBound } from "../replay/controller";
import { isPureExtension, onPrefixExtended, onSessionReset } from "../replay/lookup";
import { SessionStore, snapshotBacking } from "../replay/session";
import { describeRange, isFullRange, type ExportRange } from "./filter";
import type { Report, ReportInput } from "./report";
import { buildReportForRender } from "./report";

interface Selection {
    source: readonly ObservatoryEvent[];
    store: SessionStore;
    cls: NonNullable<ExportRange["cls"]>;
    text: string;
    from: number;
    processed: number;
}

// Only one active export predicate is pinned. A reset or non-prefix change
// drops its store before the next export. Time seeking is a read offset.
let selection: Selection | undefined;
onSessionReset(() => { selection = undefined; });
onPrefixExtended((previous, next, change) => {
    if (selection?.source !== previous) return;
    if (isPureExtension(change) && selection.processed <= change.previousLength) {
        selection.source = next;
    } else {
        selection = undefined;
    }
});

function finiteBound(value: number | null | undefined, fallback: number): number {
    return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function buildReportForExportRender(input: ReportInput): Report {
    const range = input.range;
    if (range === undefined || isFullRange(range)) {
        selection = undefined;
        return buildReportForRender(input);
    }
    const source = snapshotBacking(input.events);
    if (source === null) return buildReportForRender(input);
    const cls = range.cls ?? "all";
    const text = (range.text ?? "").trim().toLowerCase();
    const from = finiteBound(range.fromNs, -Infinity);
    if (selection?.source !== input.events || selection.cls !== cls ||
        selection.text !== text || selection.from !== from) {
        selection = { source: input.events, store: new SessionStore(), cls, text, from, processed: 0 };
    }
    const state = selection;
    try {
        for (let start = state.processed; start < source.len; start += 2048) {
            const batch: ObservatoryEvent[] = [];
            const end = Math.min(start + 2048, source.len);
            for (let i = start; i < end; i++) {
                const event = source.backing[i]!;
                if (Number.isFinite(event.mono_ns) && event.mono_ns >= from &&
                    (cls === "all" || (cls === "prefill_decode" ? isPrefillDecodeEvent(event) : classifyEvent(event) === cls)) &&
                    (text === "" || eventSearchText(event).includes(text))) {
                    batch.push(event);
                }
            }
            if (batch.length > 0) state.store.append(batch);
            state.processed = end;
        }
        const events = state.store.events;
        const to = finiteBound(range.toNs, Infinity);
        const count = to === Infinity ? events.length : upperBound(events, to);
        const report = buildReportForRender({ ...input, events, range: undefined }, count);
        const origin = input.events[0]?.mono_ns;
        report.source.totalEvents = source.len;
        report.source.range = describeRange(range, typeof origin === "number" && Number.isFinite(origin) ? origin : 0);
        return report;
    } catch (error) {
        // A partial projection must never be published on a retry.
        if (selection === state) selection = undefined;
        throw error;
    }
}
