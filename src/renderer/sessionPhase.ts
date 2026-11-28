/**
 * What the main area shows. First match wins: a session beats a running
 * load, which beats connections that have not delivered a source yet.
 */
export type SessionPhase = "start" | "loading" | "waiting" | "session";

export function sessionPhase(input: { source: string; loading: boolean; connectionCount: number }): SessionPhase {
    if (input.source !== "none") {
        return "session";
    }
    if (input.loading) {
        return "loading";
    }
    if (input.connectionCount > 0) {
        return "waiting";
    }
    return "start";
}
