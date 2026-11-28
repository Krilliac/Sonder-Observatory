/**
 * The one wording of the connection: #conn-chip, #source-badge, #live-status
 * and the onboarding status all read what sessionStatus() returns, so they
 * cannot contradict each other. Pure: plain strings in, plain strings out,
 * and no import from src/ingest.
 */
export type StatusTone = "ok" | "warn" | "error" | "idle";

export interface SessionStatusInput {
    source: "none" | "fixture" | "file" | "live";
    sourceLabel: string;
    truncated: boolean;
    /** producerCardModel(c).state of every connection that is not closed. */
    states: readonly string[];
    /** Connections the user disconnected; their cards stay in Sources. */
    closedCount: number;
}

export interface SessionStatus {
    /** #conn-chip */
    conn: { text: string; tone: StatusTone };
    /** #source-badge */
    source: string;
    /** #live-status */
    live: { text: string; tone: StatusTone };
    /** #onboarding-status; null whenever a session is on screen or nothing was tried. */
    waiting: { text: string; offerSources: boolean } | null;
}

function plural(n: number, word: string): string {
    return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function countWhere(states: readonly string[], test: (state: string) => boolean): number {
    let n = 0;
    for (const state of states) {
        if (test(state)) {
            n += 1;
        }
    }
    return n;
}

const isPending = (state: string): boolean => state === "connecting" || state === "reconnecting";

function connStatus(input: SessionStatusInput, live: number, pending: number, failed: number): SessionStatus["conn"] {
    const n = input.states.length;
    if (n === 0) {
        if (input.closedCount > 0) {
            return { text: "Disconnected", tone: "idle" };
        }
        if (input.source === "file" || input.source === "fixture") {
            return { text: "Offline · recording", tone: "idle" };
        }
        return { text: "", tone: "idle" };
    }
    if (live === n) {
        return { text: `Connected · ${plural(n, "producer")}`, tone: "ok" };
    }
    if (live > 0) {
        return { text: `Connected · ${live} of ${n} producers`, tone: "warn" };
    }
    if (pending > 0) {
        return { text: "Connecting", tone: "warn" };
    }
    if (failed > 0) {
        return { text: "Connection failed", tone: "error" };
    }
    return { text: "Disconnected", tone: "idle" };
}

function sourceText(input: SessionStatusInput, pending: number): string {
    switch (input.source) {
        case "file":
        case "fixture":
            return `${input.source === "file" ? "recording" : "fixture"}${input.truncated ? " (partial)" : ""} · ${input.sourceLabel}`;
        case "live":
            return input.states.length === 0 ? "live · disconnected" : `live · ${plural(input.states.length, "producer")}`;
        case "none":
            return pending > 0 ? "connecting…" : "no data";
    }
}

/** Counts per state word in first-seen order, e.g. "1 live · 1 failed". */
function liveSummary(input: SessionStatusInput): string {
    if (input.states.length === 0) {
        return input.closedCount > 0 ? "disconnected" : "not connected";
    }
    const counts = new Map<string, number>();
    for (const state of input.states) {
        counts.set(state, (counts.get(state) ?? 0) + 1);
    }
    return [...counts.entries()].map(([word, n]) => `${n} ${word}`).join(" · ");
}

function waitingStatus(input: SessionStatusInput, live: number, pending: number, failed: number): SessionStatus["waiting"] {
    if (input.source !== "none" || input.states.length + input.closedCount === 0) {
        return null;
    }
    if (pending > 0) {
        return { text: `Connecting to ${plural(pending, "producer")}…`, offerSources: false };
    }
    if (live > 0) {
        // Not reachable through the live manager (an open stream makes the source live); worded truthfully anyway.
        return { text: `Connected to ${plural(live, "producer")}. No events have arrived.`, offerSources: false };
    }
    if (failed > 0) {
        return { text: `${plural(failed, "connection")} failed. No events have arrived.`, offerSources: true };
    }
    return { text: `${plural(input.states.length + input.closedCount, "producer")} disconnected before any event arrived.`, offerSources: true };
}

export function sessionStatus(input: SessionStatusInput): SessionStatus {
    const live = countWhere(input.states, (s) => s === "live");
    const pending = countWhere(input.states, isPending);
    const failed = countWhere(input.states, (s) => s === "failed");
    const conn = connStatus(input, live, pending, failed);
    return {
        conn,
        source: sourceText(input, pending),
        live: { text: `live: ${liveSummary(input)}`, tone: conn.tone },
        waiting: waitingStatus(input, live, pending, failed),
    };
}
