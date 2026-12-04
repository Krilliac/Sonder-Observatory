import { describe, expect, it } from "vitest";
import {
    DOCK_STORAGE_KEY,
    parseDockPref,
    readDockPref,
    resolveDockSize,
    scrubberValueText,
    serializeDockPref,
    withDockChoice,
    writeDockPref,
    type DockPref,
    type DockSize,
} from "../../src/renderer/timeDock";

const NONE: DockPref = { overview: null, other: null };
const WIDE = { width: 1440, height: 1000 };
const SHORT = { width: 1440, height: 700 };
const TALL_NARROW = { width: 800, height: 1000 };
const OTHER_VIEWS = ["events", "3d", "xray3d", "diagnostics", "agents"] as const;

/** A Storage that holds one map; `fail` makes every call throw, as a blocked localStorage does. */
function fakeStorage(fail = false): Storage {
    const map = new Map<string, string>();
    const guard = () => {
        if (fail) {
            throw new Error("storage blocked");
        }
    };
    return {
        get length() {
            return map.size;
        },
        clear: () => map.clear(),
        getItem: (key: string) => {
            guard();
            return map.get(key) ?? null;
        },
        key: (index: number) => [...map.keys()][index] ?? null,
        removeItem: (key: string) => void map.delete(key),
        setItem: (key: string, value: string) => {
            guard();
            map.set(key, value);
        },
    };
}

describe("resolveDockSize", () => {
    it("Compare is always the strip, whatever is stored and however large the viewport", () => {
        expect(resolveDockSize(NONE, "compare", WIDE)).toBe("strip");
        expect(resolveDockSize({ overview: "tracks", other: "tracks" }, "compare", WIDE)).toBe("strip");
    });

    it("a stored strip on Overview beats the large-viewport default", () => {
        expect(resolveDockSize({ overview: "strip", other: null }, "overview", WIDE)).toBe("strip");
    });

    it("a stored tracks on Overview beats the small-viewport default", () => {
        expect(resolveDockSize({ overview: "tracks", other: null }, "overview", SHORT)).toBe("tracks");
        expect(resolveDockSize({ overview: "tracks", other: null }, "overview", TALL_NARROW)).toBe("tracks");
    });

    it("a stored tracks on Events opens the tracks on every view of that group", () => {
        const pref: DockPref = { overview: null, other: "tracks" };
        for (const view of OTHER_VIEWS) {
            expect(resolveDockSize(pref, view, WIDE), view).toBe("tracks");
            expect(resolveDockSize(pref, view, SHORT), view).toBe("tracks");
        }
    });

    it("the two groups do not read each other's choice", () => {
        expect(resolveDockSize({ overview: "strip", other: "tracks" }, "overview", WIDE)).toBe("strip");
        expect(resolveDockSize({ overview: "tracks", other: null }, "events", WIDE)).toBe("strip");
        expect(resolveDockSize({ overview: null, other: "tracks" }, "overview", SHORT)).toBe("strip");
    });

    it("default at 1440x1000: tracks on Overview, strip everywhere else", () => {
        expect(resolveDockSize(NONE, "overview", WIDE)).toBe("tracks");
        for (const view of OTHER_VIEWS) {
            expect(resolveDockSize(NONE, view, WIDE), view).toBe("strip");
        }
    });

    it("default at 1440x700: strip on Overview (not 800 high)", () => {
        expect(resolveDockSize(NONE, "overview", SHORT)).toBe("strip");
        expect(resolveDockSize(NONE, "events", SHORT)).toBe("strip");
    });

    it("default at 800x1000: strip on Overview (not 900 wide)", () => {
        expect(resolveDockSize(NONE, "overview", TALL_NARROW)).toBe("strip");
        expect(resolveDockSize(NONE, "events", TALL_NARROW)).toBe("strip");
    });

    it("the Overview default starts at exactly 900 wide and 800 high", () => {
        expect(resolveDockSize(NONE, "overview", { width: 900, height: 800 })).toBe("tracks");
        expect(resolveDockSize(NONE, "overview", { width: 899, height: 800 })).toBe("strip");
        expect(resolveDockSize(NONE, "overview", { width: 900, height: 799 })).toBe("strip");
    });
});

describe("parseDockPref and serializeDockPref", () => {
    it("round trip every combination", () => {
        const sizes: (DockSize | null)[] = ["strip", "tracks", null];
        for (const overview of sizes) {
            for (const other of sizes) {
                const pref: DockPref = { overview, other };
                expect(parseDockPref(serializeDockPref(pref))).toEqual(pref);
            }
        }
    });

    it("unreadable input is no choice at all", () => {
        for (const raw of [null, "", "tracks", "not json", "{", "null", "[]", '["tracks","strip"]', "42", '"strip"', "true"]) {
            expect(parseDockPref(raw), String(raw)).toEqual(NONE);
        }
    });

    it("a field that is not a size is dropped; the other field is kept", () => {
        expect(parseDockPref('{"overview":"tracks","other":"huge"}')).toEqual({ overview: "tracks", other: null });
        expect(parseDockPref('{"overview":1,"other":"strip"}')).toEqual({ overview: null, other: "strip" });
        expect(parseDockPref('{"other":"tracks"}')).toEqual({ overview: null, other: "tracks" });
        expect(parseDockPref("{}")).toEqual(NONE);
    });

    it("the serialized form holds exactly the two groups", () => {
        expect(JSON.parse(serializeDockPref({ overview: "tracks", other: null }))).toEqual({ overview: "tracks", other: null });
    });
});

describe("withDockChoice", () => {
    it("Overview changes only the overview group", () => {
        expect(withDockChoice({ overview: null, other: "tracks" }, "overview", "strip")).toEqual({ overview: "strip", other: "tracks" });
        expect(withDockChoice(NONE, "overview", "tracks")).toEqual({ overview: "tracks", other: null });
    });

    it("every other cursor view changes only the other group", () => {
        for (const view of OTHER_VIEWS) {
            expect(withDockChoice({ overview: "strip", other: null }, view, "tracks"), view).toEqual({ overview: "strip", other: "tracks" });
        }
    });

    it("Compare stores nothing: its dock is always the strip", () => {
        const pref: DockPref = { overview: "tracks", other: "tracks" };
        expect(withDockChoice(pref, "compare", "strip")).toEqual(pref);
    });

    it("does not modify its argument", () => {
        const pref: DockPref = { overview: null, other: null };
        withDockChoice(pref, "events", "tracks");
        expect(pref).toEqual(NONE);
    });
});

describe("scrubberValueText", () => {
    const durationNs = 17_043_000_000;

    it("at the start", () => {
        expect(scrubberValueText({ cursorNs: 0, durationNs, visible: 1, total: 575 })).toBe("0.000 s of 17.043 s, 1 of 575 events");
    });

    it("in the middle", () => {
        expect(scrubberValueText({ cursorNs: 9_562_000_000, durationNs, visible: 335, total: 575 })).toBe("9.562 s of 17.043 s, 335 of 575 events");
    });

    it("at the end", () => {
        expect(scrubberValueText({ cursorNs: durationNs, durationNs, visible: 575, total: 575 })).toBe("17.043 s of 17.043 s, 575 of 575 events");
    });

    it("an empty session", () => {
        expect(scrubberValueText({ cursorNs: 0, durationNs: 0, visible: 0, total: 0 })).toBe("0.000 s of 0.000 s, 0 of 0 events");
    });
});

describe("readDockPref and writeDockPref", () => {
    it("write then read through storage, under the documented key", () => {
        const storage = fakeStorage();
        expect(readDockPref(storage)).toEqual(NONE);
        writeDockPref(storage, { overview: null, other: "tracks" });
        expect(storage.getItem(DOCK_STORAGE_KEY)).toBe(serializeDockPref({ overview: null, other: "tracks" }));
        expect(readDockPref(storage)).toEqual({ overview: null, other: "tracks" });
    });

    it("no storage, or storage that throws, is no choice and no error", () => {
        expect(readDockPref(null)).toEqual(NONE);
        expect(() => writeDockPref(null, { overview: "strip", other: null })).not.toThrow();
        const blocked = fakeStorage(true);
        expect(readDockPref(blocked)).toEqual(NONE);
        expect(() => writeDockPref(blocked, { overview: "strip", other: null })).not.toThrow();
    });
});
