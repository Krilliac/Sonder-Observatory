import { describe, expect, it } from "vitest";
import { sessionPhase } from "../../src/renderer/sessionPhase";

describe("sessionPhase", () => {
    it("start: no source, no load, no connection", () => {
        expect(sessionPhase({ source: "none", loading: false, connectionCount: 0 })).toBe("start");
    });

    it("loading: a load is running and nothing is on screen yet", () => {
        expect(sessionPhase({ source: "none", loading: true, connectionCount: 0 })).toBe("loading");
    });

    it("waiting: connections (active or closed) that have not produced a source", () => {
        expect(sessionPhase({ source: "none", loading: false, connectionCount: 1 })).toBe("waiting");
        expect(sessionPhase({ source: "none", loading: false, connectionCount: 3 })).toBe("waiting");
    });

    it("session: any source", () => {
        for (const source of ["fixture", "file", "live"]) {
            expect(sessionPhase({ source, loading: false, connectionCount: 0 })).toBe("session");
        }
    });

    it("precedence: source beats loading beats connections", () => {
        // A recording loading over an existing session keeps that session on screen.
        expect(sessionPhase({ source: "file", loading: true, connectionCount: 0 })).toBe("session");
        expect(sessionPhase({ source: "live", loading: true, connectionCount: 2 })).toBe("session");
        expect(sessionPhase({ source: "fixture", loading: false, connectionCount: 2 })).toBe("session");
        expect(sessionPhase({ source: "none", loading: true, connectionCount: 2 })).toBe("loading");
    });
});
