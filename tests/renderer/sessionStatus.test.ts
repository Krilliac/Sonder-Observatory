import { describe, expect, it } from "vitest";
import { sessionStatus, type SessionStatusInput } from "../../src/renderer/sessionStatus";

function input(over: Partial<SessionStatusInput> = {}): SessionStatusInput {
    return { source: "none", sourceLabel: "x", truncated: false, states: [], closedCount: 0, ...over };
}

describe("sessionStatus: conn (first match wins)", () => {
    it("no active connection, some closed: Disconnected", () => {
        expect(sessionStatus(input({ source: "live", closedCount: 2 })).conn).toEqual({ text: "Disconnected", tone: "idle" });
        // The closed row comes before the recording row.
        expect(sessionStatus(input({ source: "file", closedCount: 1 })).conn).toEqual({ text: "Disconnected", tone: "idle" });
    });

    it("no connection over a file or the fixture: Offline · recording", () => {
        expect(sessionStatus(input({ source: "file" })).conn).toEqual({ text: "Offline · recording", tone: "idle" });
        expect(sessionStatus(input({ source: "fixture" })).conn).toEqual({ text: "Offline · recording", tone: "idle" });
    });

    it("no connection and no recording: empty", () => {
        expect(sessionStatus(input()).conn).toEqual({ text: "", tone: "idle" });
        expect(sessionStatus(input({ source: "live" })).conn).toEqual({ text: "", tone: "idle" });
    });

    it("every connection live: Connected · N producer(s)", () => {
        expect(sessionStatus(input({ source: "live", states: ["live"] })).conn).toEqual({ text: "Connected · 1 producer", tone: "ok" });
        expect(sessionStatus(input({ source: "live", states: ["live", "live"] })).conn).toEqual({ text: "Connected · 2 producers", tone: "ok" });
        // Closed cards do not count against the connected set.
        expect(sessionStatus(input({ source: "live", states: ["live", "live"], closedCount: 1 })).conn.text).toBe("Connected · 2 producers");
    });

    it("some live: Connected · L of N producers, warn", () => {
        expect(sessionStatus(input({ source: "live", states: ["live", "failed"] })).conn).toEqual({ text: "Connected · 1 of 2 producers", tone: "warn" });
        expect(sessionStatus(input({ source: "live", states: ["connecting", "live", "live"] })).conn).toEqual({
            text: "Connected · 2 of 3 producers",
            tone: "warn",
        });
    });

    it("none live, any connecting or reconnecting: Connecting, even beside a failure", () => {
        expect(sessionStatus(input({ states: ["connecting"] })).conn).toEqual({ text: "Connecting", tone: "warn" });
        expect(sessionStatus(input({ source: "live", states: ["reconnecting"] })).conn).toEqual({ text: "Connecting", tone: "warn" });
        expect(sessionStatus(input({ states: ["failed", "connecting"] })).conn).toEqual({ text: "Connecting", tone: "warn" });
    });

    it("none live or connecting, any failed: Connection failed", () => {
        expect(sessionStatus(input({ states: ["failed"] })).conn).toEqual({ text: "Connection failed", tone: "error" });
        expect(sessionStatus(input({ states: ["disconnected", "failed"] })).conn).toEqual({ text: "Connection failed", tone: "error" });
    });

    it("otherwise: Disconnected", () => {
        expect(sessionStatus(input({ source: "live", states: ["disconnected"] })).conn).toEqual({ text: "Disconnected", tone: "idle" });
    });
});

describe("sessionStatus: source badge", () => {
    it("names a recording or the fixture, marking a partial one after the first word", () => {
        expect(sessionStatus(input({ source: "file", sourceLabel: "x" })).source).toBe("recording · x");
        expect(sessionStatus(input({ source: "file", sourceLabel: "x", truncated: true })).source).toBe("recording (partial) · x");
        expect(sessionStatus(input({ source: "fixture", sourceLabel: "synthetic" })).source).toBe("fixture · synthetic");
        expect(sessionStatus(input({ source: "fixture", sourceLabel: "synthetic", truncated: true })).source).toBe("fixture (partial) · synthetic");
    });

    it("counts the active producers of a live session", () => {
        expect(sessionStatus(input({ source: "live", states: ["live"] })).source).toBe("live · 1 producer");
        expect(sessionStatus(input({ source: "live", states: ["live", "failed"] })).source).toBe("live · 2 producers");
        expect(sessionStatus(input({ source: "live", closedCount: 2 })).source).toBe("live · disconnected");
    });

    it("says connecting only while a connection is connecting or reconnecting", () => {
        expect(sessionStatus(input()).source).toBe("no data");
        expect(sessionStatus(input({ states: ["failed"] })).source).toBe("no data");
        expect(sessionStatus(input({ closedCount: 1 })).source).toBe("no data");
        expect(sessionStatus(input({ states: ["connecting"] })).source).toBe("connecting…");
        expect(sessionStatus(input({ states: ["failed", "reconnecting"] })).source).toBe("connecting…");
    });
});

describe("sessionStatus: live status", () => {
    it("summarises the states and takes the tone of the chip", () => {
        expect(sessionStatus(input({ source: "fixture" })).live).toEqual({ text: "live: not connected", tone: "idle" });
        expect(sessionStatus(input({ source: "live", closedCount: 1 })).live).toEqual({ text: "live: disconnected", tone: "idle" });
        expect(sessionStatus(input({ source: "live", states: ["live", "live"] })).live).toEqual({ text: "live: 2 live", tone: "ok" });
        expect(sessionStatus(input({ source: "live", states: ["live", "failed"] })).live).toEqual({ text: "live: 1 live · 1 failed", tone: "warn" });
        expect(sessionStatus(input({ states: ["failed"] })).live).toEqual({ text: "live: 1 failed", tone: "error" });
    });
});

describe("sessionStatus: waiting (onboarding status)", () => {
    it("is null with nothing tried", () => {
        expect(sessionStatus(input()).waiting).toBeNull();
    });

    it("reports connecting without an action", () => {
        expect(sessionStatus(input({ states: ["connecting"] })).waiting).toEqual({ text: "Connecting to 1 producer…", offerSources: false });
        expect(sessionStatus(input({ states: ["connecting", "reconnecting", "failed"] })).waiting).toEqual({
            text: "Connecting to 2 producers…",
            offerSources: false,
        });
    });

    it("reports failures and offers Sources", () => {
        expect(sessionStatus(input({ states: ["failed"] })).waiting).toEqual({ text: "1 connection failed. No events have arrived.", offerSources: true });
        expect(sessionStatus(input({ states: ["failed", "failed"], closedCount: 1 })).waiting).toEqual({
            text: "2 connections failed. No events have arrived.",
            offerSources: true,
        });
    });

    it("reports producers that disconnected before any event and offers Sources", () => {
        expect(sessionStatus(input({ closedCount: 1 })).waiting).toEqual({ text: "1 producer disconnected before any event arrived.", offerSources: true });
        expect(sessionStatus(input({ states: ["disconnected"], closedCount: 1 })).waiting).toEqual({
            text: "2 producers disconnected before any event arrived.",
            offerSources: true,
        });
    });

    it("never calls an open connection failed or disconnected", () => {
        expect(sessionStatus(input({ states: ["live", "failed"] })).waiting).toEqual({
            text: "Connected to 1 producer. No events have arrived.",
            offerSources: false,
        });
    });
});

describe("sessionStatus: the readouts cannot disagree (exhaustive matrix)", () => {
    const SOURCES = ["none", "fixture", "file", "live"] as const;
    const WORDS = ["connecting", "live", "reconnecting", "failed", "disconnected"] as const;

    /** Every multiset of 0..3 state words. */
    function multisets(): string[][] {
        const out: string[][] = [[]];
        for (let a = 0; a < WORDS.length; a += 1) {
            out.push([WORDS[a]!]);
            for (let b = a; b < WORDS.length; b += 1) {
                out.push([WORDS[a]!, WORDS[b]!]);
                for (let c = b; c < WORDS.length; c += 1) {
                    out.push([WORDS[a]!, WORDS[b]!, WORDS[c]!]);
                }
            }
        }
        return out;
    }

    it("holds for 4 sources x every multiset of up to 3 states x closedCount 0 or 1", () => {
        const sets = multisets();
        // 1 + 5 + 15 + 35 multisets of size 0..3 over 5 words.
        expect(sets).toHaveLength(56);
        let cases = 0;
        for (const source of SOURCES) {
            for (const states of sets) {
                for (const closedCount of [0, 1]) {
                    const where = `${source} [${states.join(",")}] closed=${closedCount}`;
                    const status = sessionStatus({ source, sourceLabel: "x", truncated: false, states, closedCount });
                    const anyLive = states.includes("live");
                    const anyPending = states.includes("connecting") || states.includes("reconnecting");
                    if (status.source.includes("connecting")) {
                        expect(anyPending, where).toBe(true);
                    }
                    expect(status.conn.text.startsWith("Connected"), where).toBe(anyLive);
                    if (anyLive || anyPending) {
                        expect(status.conn.text, where).not.toBe("Connection failed");
                    }
                    expect(status.live.tone, where).toBe(status.conn.tone);
                    expect(status.live.text.startsWith("live: "), where).toBe(true);
                    if (source !== "none") {
                        expect(status.waiting, where).toBeNull();
                    } else {
                        expect(status.waiting === null, where).toBe(states.length + closedCount === 0);
                    }
                    cases += 1;
                }
            }
        }
        expect(cases).toBe(4 * 56 * 2);
    });
});
