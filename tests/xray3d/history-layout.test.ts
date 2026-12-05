import { describe, expect, it } from "vitest";
import { xrayFixtureEvents } from "../../scripts/xray-fixture-events.mjs";
import type { ObservatoryEvent } from "../../src/protocol/events";
import { buildHistory, type ModelHistory } from "../../src/xray3d/history";
import { CELL_DEPTH, COLUMN_PITCH, historyFramePoints, layoutHistory, MIN_CELL_HEIGHT, ROW_PITCH, rowZ } from "../../src/xray3d/historyLayout";
import { buildXray3dView } from "../../src/xray3d/model";
import { HISTORY_ROWS } from "../../src/xray3d/history";
import { overlappingPairs } from "./support";

// SYNTHETIC: the synthetic X-ray session of scripts/xray-fixture-events.mjs.
function historyOf(ticks: number, options: Record<string, unknown> = {}): ModelHistory {
    const events = xrayFixtureEvents({ ticks, ...options }) as ObservatoryEvent[];
    const model = buildXray3dView(events).models[0]!;
    return buildHistory(events, model);
}

describe("layoutHistory", () => {
    it("has the same extent and frame points for 10 rows and for 240", () => {
        const small = layoutHistory(historyOf(10));
        const full = layoutHistory(historyOf(300));
        expect(full.cells.length / full.slots).toBe(HISTORY_ROWS);
        expect(small.extent).toEqual(full.extent);
        expect(historyFramePoints(small)).toEqual(historyFramePoints(full));
        expect(full.extent.max[2] - full.extent.min[2]).toBeCloseTo((HISTORY_ROWS - 1) * ROW_PITCH + CELL_DEPTH, 9);
    });

    it("puts the newest row at the front and the layers left to right, one column per slot", () => {
        const h = historyOf(10);
        const layout = layoutHistory(h);
        expect(layout.cells).toHaveLength(10 * 12);
        const front = layout.cells.filter((c) => c.row === 9);
        expect(front.every((c) => c.z === 0)).toBe(true);
        expect(layout.cells.filter((c) => c.row === 0).every((c) => c.z === rowZ(10, 0) && c.z < 0)).toBe(true);
        const xs = front.sort((a, b) => a.slot - b.slot).map((c) => c.x);
        xs.slice(1).forEach((x, i) => expect(x - xs[i]!).toBeCloseTo(COLUMN_PITCH, 9));
        expect(Math.abs(xs[0]! + xs[xs.length - 1]!)).toBeCloseTo(0, 9);
        expect(overlappingPairs(layout.cells)).toBe(0);
    });

    it("is as high as twice the share, never lower than the floor, and has no cell for a share not reported", () => {
        const h = historyOf(10);
        h.rows[0]!.shares[0] = 0;
        h.rows[0]!.shares[1] = null;
        h.rows[0]!.shares[2] = 0.5;
        const layout = layoutHistory(h);
        const at = (slot: number) => layout.cells.find((c) => c.row === 0 && c.slot === slot);
        expect(at(0)!.sy).toBe(MIN_CELL_HEIGHT);
        expect(at(0)!.y - at(0)!.sy / 2).toBe(0);
        expect(at(1)).toBeUndefined();
        expect(at(2)!.sy).toBeCloseTo(1, 9);
        expect(layout.cells).toHaveLength(10 * 12 - 1);
    });

    it("has a tick above exactly the cells whose layer took hard faults, and none without tracing", () => {
        const traced = layoutHistory(historyOf(40));
        expect(traced.ticks.length).toBe(traced.cells.filter((c) => c.mark === "faults").length);
        expect(traced.ticks.length).toBeGreaterThan(0);
        for (const t of traced.ticks) {
            const cell = traced.cells.find((c) => c.x === t.x && c.z === t.z)!;
            expect(t.y - t.sy / 2).toBeGreaterThan(cell.y + cell.sy / 2);
        }
        expect(layoutHistory(historyOf(40, { hardFaultTracing: false })).ticks).toEqual([]);
    });

    it("changes its key with what is drawn and not otherwise, and labels the front first", () => {
        const a = layoutHistory(historyOf(20));
        expect(layoutHistory(historyOf(20)).key).toBe(a.key);
        expect(layoutHistory(historyOf(21)).key).not.toBe(a.key);
        expect(a.labels[0]).toMatchObject({ id: "history:front", text: "newest sample", short: "newest" });
        expect(a.labels.some((l) => l.kind === "row" && /earlier$/.test(l.text) && l.short!.startsWith("−"))).toBe(true);
        expect(layoutHistory(historyOf(1)).labels.filter((l) => l.kind === "row")).toEqual([]);
    });
});
