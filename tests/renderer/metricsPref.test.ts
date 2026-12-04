import { describe, expect, it } from "vitest";
import {
    METRICS_STORAGE_KEY,
    metricsShown,
    parseMetricsPref,
    readMetricsPref,
    serializeMetricsPref,
    withMetricsChoice,
    writeMetricsPref,
    type MetricsPref,
} from "../../src/renderer/metricsPref";

const NONE: MetricsPref = { overview: null, other: null };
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

describe("metricsShown", () => {
    it("default: shown on Overview, hidden on every other view", () => {
        expect(metricsShown(NONE, "overview")).toBe(true);
        for (const view of OTHER_VIEWS) {
            expect(metricsShown(NONE, view), view).toBe(false);
        }
        expect(metricsShown(NONE, "compare")).toBe(false);
    });

    it("Compare is always hidden, whatever is stored", () => {
        expect(metricsShown({ overview: true, other: true }, "compare")).toBe(false);
        expect(metricsShown({ overview: null, other: true }, "compare")).toBe(false);
        expect(metricsShown({ overview: true, other: null }, "compare")).toBe(false);
    });

    it("a stored choice for Overview beats its default", () => {
        expect(metricsShown({ overview: false, other: null }, "overview")).toBe(false);
        expect(metricsShown({ overview: true, other: null }, "overview")).toBe(true);
    });

    it("a stored choice for the other group applies to each of its views", () => {
        for (const view of OTHER_VIEWS) {
            expect(metricsShown({ overview: null, other: true }, view), view).toBe(true);
            expect(metricsShown({ overview: null, other: false }, view), view).toBe(false);
        }
    });

    it("the two groups do not read each other's choice", () => {
        expect(metricsShown({ overview: false, other: true }, "overview")).toBe(false);
        expect(metricsShown({ overview: false, other: true }, "events")).toBe(true);
        expect(metricsShown({ overview: true, other: null }, "events")).toBe(false);
        expect(metricsShown({ overview: null, other: false }, "overview")).toBe(true);
    });
});

describe("withMetricsChoice", () => {
    it("Overview changes only the overview group", () => {
        expect(withMetricsChoice({ overview: null, other: true }, "overview", false)).toEqual({ overview: false, other: true });
        expect(withMetricsChoice(NONE, "overview", true)).toEqual({ overview: true, other: null });
    });

    it("every other cursor view changes only the other group", () => {
        for (const view of OTHER_VIEWS) {
            expect(withMetricsChoice({ overview: false, other: null }, view, true), view).toEqual({ overview: false, other: true });
        }
    });

    it("Compare stores nothing: its strip is never shown", () => {
        const pref: MetricsPref = { overview: true, other: true };
        expect(withMetricsChoice(pref, "compare", false)).toEqual(pref);
        expect(withMetricsChoice(NONE, "compare", true)).toEqual(NONE);
    });

    it("does not modify its argument", () => {
        const pref: MetricsPref = { overview: null, other: null };
        withMetricsChoice(pref, "events", true);
        expect(pref).toEqual(NONE);
    });
});

describe("parseMetricsPref and serializeMetricsPref", () => {
    it("round trip every combination", () => {
        const choices: (boolean | null)[] = [true, false, null];
        for (const overview of choices) {
            for (const other of choices) {
                const pref: MetricsPref = { overview, other };
                expect(parseMetricsPref(serializeMetricsPref(pref))).toEqual(pref);
            }
        }
    });

    it("unreadable input is no choice at all", () => {
        for (const raw of [null, "", "shown", "not json", "{", "null", "[]", "[true,false]", "42", '"true"', "true"]) {
            expect(parseMetricsPref(raw), String(raw)).toEqual(NONE);
        }
    });

    it("a field that is not a boolean is dropped; the other field is kept", () => {
        expect(parseMetricsPref('{"overview":true,"other":"yes"}')).toEqual({ overview: true, other: null });
        expect(parseMetricsPref('{"overview":1,"other":false}')).toEqual({ overview: null, other: false });
        expect(parseMetricsPref('{"other":true}')).toEqual({ overview: null, other: true });
        expect(parseMetricsPref("{}")).toEqual(NONE);
    });

    it("the serialized form holds exactly the two groups", () => {
        expect(JSON.parse(serializeMetricsPref({ overview: false, other: null }))).toEqual({ overview: false, other: null });
    });
});

describe("readMetricsPref and writeMetricsPref", () => {
    it("write then read through storage, under the documented key", () => {
        const storage = fakeStorage();
        expect(METRICS_STORAGE_KEY).toBe("sonder-observatory.metrics");
        expect(readMetricsPref(storage)).toEqual(NONE);
        writeMetricsPref(storage, { overview: null, other: true });
        expect(storage.getItem(METRICS_STORAGE_KEY)).toBe(serializeMetricsPref({ overview: null, other: true }));
        expect(readMetricsPref(storage)).toEqual({ overview: null, other: true });
    });

    it("no storage, or storage that throws, is no choice and no error", () => {
        expect(readMetricsPref(null)).toEqual(NONE);
        expect(() => writeMetricsPref(null, { overview: false, other: null })).not.toThrow();
        const blocked = fakeStorage(true);
        expect(readMetricsPref(blocked)).toEqual(NONE);
        expect(() => writeMetricsPref(blocked, { overview: false, other: null })).not.toThrow();
    });
});
