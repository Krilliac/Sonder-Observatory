/**
 * Pure helpers for stepping through a session: next/previous error, the
 * producers present, and the text alternative for the timeline.
 */
import type { ObservatoryEvent } from "../protocol/events";
import { isSyntheticProducer } from "../recording/sobs";
import { ReplayCursor } from "../replay/controller";
import { HistoryIndexCache, isPureExtension } from "../replay/lookup";
import { eventPosition, getEventIndex, TRACKS } from "./timelineModel";

/** The event with this id via the shared id->position map (timelineModel), not a scan of the session. */
export function eventById(events: readonly ObservatoryEvent[], id: string): ObservatoryEvent | undefined {
    const position = eventPosition(getEventIndex(events), id);
    return position >= 0 ? events[position] : undefined;
}

/**
 * A cursor over `events` that keeps the viewer's place: following lands on the end; otherwise the
 * paused instant is kept as an absolute time (origin + position), so a retention drop that moves
 * the session origin does not move the cursor along the session.
 */
export function rebuildReplayCursor(previous: ReplayCursor, events: readonly ObservatoryEvent[], follow: boolean): ReplayCursor {
    const absoluteNs = previous.originNs + previous.position;
    const cursor = new ReplayCursor(events);
    cursor.seek(follow ? cursor.durationNs : absoluteNs - cursor.originNs);
    return cursor;
}

/**
 * Index of the next (dir 1) or previous (dir -1) event matching `predicate`,
 * starting at `start` inclusive and moving in `dir`; -1 when there is none.
 */
export function findMatching(
    events: readonly ObservatoryEvent[],
    start: number,
    dir: 1 | -1,
    predicate: (e: ObservatoryEvent) => boolean,
): number {
    for (let i = start; i >= 0 && i < events.length; i += dir) {
        if (predicate(events[i]!)) {
            return i;
        }
    }
    return -1;
}

/**
 * Where error navigation starts: just after/before the selected event when
 * there is one, otherwise at the replay cursor (`visibleCount` events are at
 * or before it).
 */
export function errorSearchStart(selectedIndex: number, visibleCount: number, dir: 1 | -1): number {
    if (selectedIndex >= 0) {
        return selectedIndex + dir;
    }
    return dir === 1 ? visibleCount : visibleCount - 1;
}

export interface ProducerSummary {
    name: string;
    role: string | null;
    synthetic: boolean;
    events: number;
}

/** Per-name tallies of the first `built` events; extended in place along a session's in-order appends. */
interface ProducerTally {
    byName: Map<string, ProducerSummary>;
    built: number;
    /** Sorted copy handed to callers; rebuilt only when `built` moved past `outBuilt`. */
    out: ProducerSummary[];
    outBuilt: number;
}

function tallyFrom(events: readonly ObservatoryEvent[], tally: ProducerTally): void {
    for (let i = tally.built; i < events.length; i += 1) {
        const e = events[i]!;
        const name = e.producer.name;
        let s = tally.byName.get(name);
        if (!s) {
            s = { name, role: null, synthetic: false, events: 0 };
            tally.byName.set(name, s);
        }
        s.events += 1;
        if (s.role === null && typeof e.producer.role === "string") {
            s.role = e.producer.role;
        }
        if (isSyntheticProducer(e.producer)) {
            s.synthetic = true;
        }
    }
    tally.built = events.length;
}

const tallies = new HistoryIndexCache<ProducerTally>((tally, _next, change) => isPureExtension(change) && tally.built === change.previousLength);

/** Producers present in a session (by producer.name); extends incrementally along in-order store appends. */
export function producersInSession(events: readonly ObservatoryEvent[]): ProducerSummary[] {
    let tally = tallies.get(events);
    if (tally && tally.built > events.length) {
        tally = undefined;
    }
    if (!tally) {
        tally = { byName: new Map(), built: 0, out: [], outBuilt: -1 };
        tallyFrom(events, tally);
        tallies.set(events, tally);
    } else if (tally.built < events.length) {
        tallyFrom(events, tally);
    }
    if (tally.outBuilt !== tally.built) {
        tally.out = [...tally.byName.values()].map((s) => ({ ...s })).sort((a, b) => a.name.localeCompare(b.name));
        tally.outBuilt = tally.built;
    }
    return tally.out;
}

interface ClassTally {
    counts: number[];
    built: number;
    /** Copy handed to callers, rebuilt when `built` moved past `outBuilt`. */
    out: readonly number[];
    outBuilt: number;
}

const classTallies = new HistoryIndexCache<ClassTally>((tally, _next, change) => isPureExtension(change) && tally.built === change.previousLength);

/** Event count per class (track order); extends incrementally along in-order store appends. */
export function classCounts(events: readonly ObservatoryEvent[]): readonly number[] {
    let tally = classTallies.get(events);
    if (tally && tally.built > events.length) {
        tally = undefined;
    }
    if (!tally) {
        tally = { counts: new Array<number>(TRACKS.length).fill(0), built: 0, out: [], outBuilt: -1 };
        classTallies.set(events, tally);
    }
    if (tally.built < events.length) {
        const cls = getEventIndex(events).cls;
        for (let i = tally.built; i < events.length; i += 1) {
            const c = cls[i]!;
            tally.counts[c] = (tally.counts[c] ?? 0) + 1;
        }
        tally.built = events.length;
    }
    if (tally.outBuilt !== tally.built) {
        tally.out = tally.counts.slice();
        tally.outBuilt = tally.built;
    }
    return tally.out;
}

/** "a", "a and b", "a, b and c" */
export function listText(items: readonly string[]): string {
    if (items.length <= 1) {
        return items[0] ?? "";
    }
    return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

export function syntheticBannerText(syntheticProducers: readonly string[]): string {
    const who = syntheticProducers.length > 0 ? ` from ${listText(syntheticProducers)}` : "";
    return (
        `Synthetic data${who}: these events are labelled synthetic by their producer (a fixture script, ` +
        `a fake producer or a mock backend). They were not measured from a real model; values illustrate the viewer only.`
    );
}

export interface TimelineSummaryInput {
    total: number;
    visible: number;
    cursorSeconds: number;
    durationSeconds: number;
    /** Event count per class, in track order. */
    classCounts: readonly (readonly [string, number])[];
    errors: number;
    requests: number;
    selected: { eventType: string; producer: string; seconds: number } | null;
}

/** Text alternative for the canvas/SVG timeline (#timeline-summary). */
export function timelineSummaryText(s: TimelineSummaryInput): string {
    if (s.total === 0) {
        return "Timeline: no events yet.";
    }
    const classes = s.classCounts.filter(([, n]) => n > 0).map(([c, n]) => `${c} ${n}`);
    const parts = [
        `Timeline: ${s.total} events over ${s.durationSeconds.toFixed(3)} s; cursor at ${s.cursorSeconds.toFixed(3)} s with ${s.visible} events at or before it.`,
        `By class: ${classes.join(", ")}.`,
        `${s.requests} request span(s), ${s.errors} error event(s).`,
    ];
    if (s.selected) {
        parts.push(`Selected: ${s.selected.eventType} from ${s.selected.producer} at ${s.selected.seconds.toFixed(3)} s.`);
    }
    return parts.join(" ");
}
