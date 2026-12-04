import { describe, expect, it } from "vitest";
import { estimateLayerLabelSize, keptLayerLabels, LAYER_LABEL_GAP_PX, type LabelSize } from "../../src/inference3d/panelViews";
import type { ProjectedLabel } from "../../src/inference3d/scene";

// Layer labels that would be drawn over each other are thinned out (placeProjectedLabels). Pure placement
// logic: projected positions and sizes in, ids of the labels to draw out.

const HEIGHT = 15;

function layerRun(count: number, pitch: number, opts: { stream?: string; x0?: number; y?: number } = {}): ProjectedLabel[] {
    const { stream = "s", x0 = 100, y = 200 } = opts;
    return Array.from({ length: count }, (_, i) => ({ id: `${stream}:${i}`, text: `L${i}`, kind: "layer" as const, x: x0 + i * pitch, y, visible: true, stream }));
}

/** Widths as measured in the browser for the label font: "L0" 11.1 px, "L10" 15.3 px. */
const sizeOf = (l: ProjectedLabel): LabelSize => ({ w: l.text.length <= 2 ? 11.1 : 15.3, h: HEIGHT });

interface Box {
    id: string;
    left: number;
    right: number;
    top: number;
    bottom: number;
}

/** Boxes of the kept labels as drawn: the label is placed at its rounded position. */
function drawnBoxes(labels: readonly ProjectedLabel[], kept: Set<string>): Box[] {
    return labels
        .filter((l) => kept.has(l.id))
        .map((l) => {
            const s = sizeOf(l);
            return { id: l.id, left: Math.round(l.x) - s.w / 2, right: Math.round(l.x) + s.w / 2, top: Math.round(l.y) - s.h, bottom: Math.round(l.y) };
        });
}

function drawnIntersections(labels: readonly ProjectedLabel[], kept: Set<string>): string[] {
    const bs = drawnBoxes(labels, kept);
    const pairs: string[] = [];
    for (let i = 0; i < bs.length; i += 1) {
        for (let j = i + 1; j < bs.length; j += 1) {
            const a = bs[i]!;
            const b = bs[j]!;
            if (a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom) {
                pairs.push(`${a.id}/${b.id}`);
            }
        }
    }
    return pairs;
}

const shifted = (labels: readonly ProjectedLabel[], dx: number, dy = 0): ProjectedLabel[] => labels.map((l) => ({ ...l, x: l.x + dx, y: l.y + dy }));

describe("3D layer labels: colliding labels are left out", () => {
    it("keeps all 8 labels of the default view (2.3 px clear at the tightest pair)", () => {
        // The projected x positions of L0..L7 in the default view of the 8-layer fixture, as measured (unrounded).
        const xs = [372.03, 386.39, 400.59, 414.62, 428.49, 442.2, 455.75, 469.15];
        const labels = xs.map((x, i): ProjectedLabel => ({ id: `s:${i}`, text: `L${i}`, kind: "layer", x, y: 249.4 - i * 1.1, visible: true, stream: "s" }));
        expect([...keptLayerLabels(labels, sizeOf)]).toEqual(labels.map((l) => l.id));
    });

    it("32 labels at a 9 px pitch keep the first and the last, and no two kept boxes intersect", () => {
        const labels = layerRun(32, 9);
        const kept = keptLayerLabels(labels, sizeOf);
        expect(kept.has("s:0")).toBe(true);
        expect(kept.has("s:31")).toBe(true);
        expect(drawnIntersections(labels, kept)).toEqual([]);
        // Thinned, not emptied: every second label fits, up to the ones that would touch the last.
        expect([...kept]).toEqual([...Array.from({ length: 15 }, (_, i) => `s:${i * 2}`), "s:31"]);
    });

    it("gives the same set for the same input", () => {
        const labels = layerRun(32, 9);
        expect([...keptLayerLabels(labels, sizeOf)]).toEqual([...keptLayerLabels(labels, sizeOf)]);
    });

    it("decides on the unrounded positions: a pair 0.4 px short of the gap is thinned although it rounds apart", () => {
        // Two-character labels 11.1 px wide need 13.1 px between centres. 100.4 and 113.1 are 12.7 px apart
        // (0.4 px short) but round to 100 and 113; 100.4 and 113.6 are 13.2 px apart.
        const pair = (x: number): ProjectedLabel[] => [
            { id: "s:0", text: "L0", kind: "layer", x: 100.4, y: 200, visible: true, stream: "s" },
            { id: "s:1", text: "L1", kind: "layer", x, y: 200, visible: true, stream: "s" },
            { id: "s:2", text: "L2", kind: "layer", x: 160, y: 200, visible: true, stream: "s" },
        ];
        expect([...keptLayerLabels(pair(113.1), sizeOf)]).toEqual(["s:0", "s:2"]);
        expect([...keptLayerLabels(pair(113.6), sizeOf)]).toEqual(["s:0", "s:1", "s:2"]);
    });

    it("a slow pan does not change the kept set, and the labels as drawn never intersect", () => {
        // 32 labels at 8.3 px: two pitches (16.6 px) are just short of what two three-character labels need
        // (15.3 + 2), so with rounded positions the distance would flip between 16 and 17 px from step to step.
        // A pan moves every label by the same amount, so the unrounded distances the decision uses do not change:
        // the bound is 0 changes over 300 steps of 0.1 px. (The thresholds here are at least 0.7 px away, far
        // beyond floating-point error in the shifted positions.)
        const labels = layerRun(32, 8.3);
        const start = [...keptLayerLabels(labels, sizeOf)];
        let changes = 0;
        let previous = start.join(",");
        for (let step = 1; step <= 300; step += 1) {
            const moved = shifted(labels, step * 0.1, step * 0.03);
            const kept = keptLayerLabels(moved, sizeOf);
            expect(drawnIntersections(moved, kept), `step ${step}`).toEqual([]);
            const now = [...kept].join(",");
            if (now !== previous) {
                changes += 1;
                previous = now;
            }
        }
        expect(changes).toBe(0);
        expect(start.length).toBeGreaterThan(8);
    });

    it("a slow zoom changes the kept set only when a fit threshold is crossed", () => {
        // Pitch 8.31 -> 9.0 px in 300 steps crosses one threshold: from 8.65 px two three-character labels fit two
        // pitches apart (2 x 8.65 = 15.3 + 2). So the set changes once, not on every step. (No step lands on
        // 8.65 px exactly, where floating-point error in the positions would decide pair by pair.)
        const sets: string[] = [];
        for (let step = 0; step <= 300; step += 1) {
            const labels = layerRun(32, 8.31 + (0.69 * step) / 300);
            const kept = keptLayerLabels(labels, sizeOf);
            expect(drawnIntersections(labels, kept), `step ${step}`).toEqual([]);
            const now = [...kept].join(",");
            if (sets[sets.length - 1] !== now) {
                sets.push(now);
            }
        }
        expect(sets.length - 1).toBe(1);
    });

    it("works right to left: the reversed screen order keeps the same labels", () => {
        const leftToRight = layerRun(32, 9, { x0: 100 });
        const rightToLeft = layerRun(32, -9, { x0: 100 + 31 * 9 });
        const kept = keptLayerLabels(rightToLeft, sizeOf);
        expect(kept.has("s:0")).toBe(true);
        expect(kept.has("s:31")).toBe(true);
        expect(drawnIntersections(rightToLeft, kept)).toEqual([]);
        expect([...kept]).toEqual([...keptLayerLabels(leftToRight, sizeOf)]);
    });

    it("keeps a single label", () => {
        expect([...keptLayerLabels(layerRun(1, 9), sizeOf)]).toEqual(["s:0"]);
    });

    it("keeps only the first label when the first and last collide and nothing between is clear of the first (planes seen edge-on)", () => {
        expect([...keptLayerLabels(layerRun(8, 1), sizeOf)]).toEqual(["s:0"]);
    });

    it("keeps the selected layer's label in a dense run; its neighbours yield and nothing intersects it", () => {
        const labels = layerRun(32, 9);
        expect(keptLayerLabels(labels, sizeOf).has("s:13")).toBe(false);
        const kept = keptLayerLabels(labels, sizeOf, LAYER_LABEL_GAP_PX, "s:13");
        expect(kept.has("s:13")).toBe(true);
        expect(kept.has("s:12")).toBe(false);
        expect(kept.has("s:14")).toBe(false);
        expect(kept.has("s:0")).toBe(true);
        expect(kept.has("s:31")).toBe(true);
        expect(drawnIntersections(labels, kept)).toEqual([]);
        // The same holds wherever the run sits on the pixel grid.
        for (let step = 1; step <= 20; step += 1) {
            const moved = shifted(labels, step * 0.05);
            const movedKept = keptLayerLabels(moved, sizeOf, LAYER_LABEL_GAP_PX, "s:13");
            expect(movedKept.has("s:13")).toBe(true);
            expect(drawnIntersections(moved, movedKept), `step ${step}`).toEqual([]);
        }
    });

    it("the first and the last label yield to a selected neighbour", () => {
        const labels = layerRun(32, 9);
        const nearFirst = keptLayerLabels(labels, sizeOf, LAYER_LABEL_GAP_PX, "s:1");
        expect(nearFirst.has("s:1")).toBe(true);
        expect(nearFirst.has("s:0")).toBe(false);
        expect(drawnIntersections(labels, nearFirst)).toEqual([]);
        const nearLast = keptLayerLabels(labels, sizeOf, LAYER_LABEL_GAP_PX, "s:30");
        expect(nearLast.has("s:30")).toBe(true);
        expect(nearLast.has("s:31")).toBe(false);
        expect(drawnIntersections(labels, nearLast)).toEqual([]);
    });

    it("a selection that is not a visible layer label changes nothing", () => {
        const labels = layerRun(32, 9);
        const plain = [...keptLayerLabels(labels, sizeOf)];
        expect([...keptLayerLabels(labels, sizeOf, LAYER_LABEL_GAP_PX, "stage:decode")]).toEqual(plain);
        const hidden = labels.map((l) => (l.id === "s:13" ? { ...l, visible: false } : l));
        expect(keptLayerLabels(hidden, sizeOf, LAYER_LABEL_GAP_PX, "s:13").has("s:13")).toBe(false);
    });

    it("thins each stream on its own: a crowded stream does not thin a well-spaced one", () => {
        const crowded = layerRun(32, 9, { stream: "a", x0: 100 });
        const spaced = layerRun(8, 14, { stream: "b", x0: 500 });
        const kept = keptLayerLabels([...crowded, ...spaced], sizeOf);
        expect(kept.has("a:0")).toBe(true);
        expect(kept.has("a:31")).toBe(true);
        expect(spaced.every((l) => kept.has(l.id))).toBe(true);
        expect(drawnIntersections([...crowded, ...spaced], kept)).toEqual([]);
        // The same crowded stream alone keeps the same labels.
        expect([...keptLayerLabels(crowded, sizeOf)]).toEqual([...kept].filter((id) => id.startsWith("a:")));
    });

    it("leaves out a label of a later stream that really intersects a kept label of an earlier stream", () => {
        const a = layerRun(3, 30, { stream: "a", x0: 100 });
        // b:0 sits on a:2 (x 160); b:1 and b:2 are clear of everything.
        const b = layerRun(3, 30, { stream: "b", x0: 162 });
        const kept = keptLayerLabels([...a, ...b], sizeOf);
        expect([...kept]).toEqual(["a:0", "a:1", "a:2", "b:1", "b:2"]);
        expect(drawnIntersections([...a, ...b], kept)).toEqual([]);
    });

    it("an earlier stream's label yields to the selected label of a later stream", () => {
        const a = layerRun(3, 30, { stream: "a", x0: 100 });
        const b = layerRun(3, 30, { stream: "b", x0: 162 });
        const kept = keptLayerLabels([...a, ...b], sizeOf, LAYER_LABEL_GAP_PX, "b:0");
        expect([...kept]).toEqual(["a:0", "a:1", "b:0", "b:1", "b:2"]);
        expect(drawnIntersections([...a, ...b], kept)).toEqual([]);
    });

    it("does not cull streams that share a column but not a row", () => {
        const top = layerRun(4, 20, { stream: "a", y: 100 });
        const bottom = layerRun(4, 20, { stream: "b", y: 200 });
        expect(keptLayerLabels([...top, ...bottom], sizeOf).size).toBe(8);
    });

    it("ignores labels that are not layer labels or are not visible", () => {
        const labels = layerRun(4, 20);
        const stage: ProjectedLabel = { id: "stage:decode", text: "Decode", kind: "stage", x: 100, y: 200, visible: true };
        const hidden: ProjectedLabel = { ...labels[1]!, visible: false };
        const kept = keptLayerLabels([stage, labels[0]!, hidden, labels[2]!, labels[3]!], sizeOf);
        expect([...kept]).toEqual(["s:0", "s:2", "s:3"]);
    });

    it("estimates a size from the text length when it cannot be measured", () => {
        const two = estimateLayerLabelSize("L0");
        const three = estimateLayerLabelSize("L10");
        expect(two.w).toBeGreaterThan(0);
        expect(three.w).toBeCloseTo(two.w * 1.5, 5);
        expect(three.h).toBe(two.h);
    });
});
