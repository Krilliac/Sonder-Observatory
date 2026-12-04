import { describe, expect, it } from "vitest";
import { estimateLayerLabelSize, keptLayerLabels, LAYER_LABEL_GAP_PX, type LabelSize } from "../../src/inference3d/panelViews";
import type { ProjectedLabel } from "../../src/inference3d/scene";

// Layer labels that would be drawn over each other are thinned out (placeProjectedLabels). Pure placement
// logic: positions and sizes in, ids of the labels to draw out.

const HEIGHT = 15;

function layerRun(count: number, pitch: number, opts: { stream?: string; x0?: number; y?: number; prefix?: string } = {}): ProjectedLabel[] {
    const { stream = "s", x0 = 100, y = 200, prefix = "" } = opts;
    return Array.from({ length: count }, (_, i) => ({ id: `${stream}:${i}`, text: `${prefix}L${i}`, kind: "layer" as const, x: x0 + i * pitch, y, visible: true, stream }));
}

/** Widths as measured in the browser for the label font: "L0" 11.1 px, "L10" 15.3 px. */
const sizeOf = (l: ProjectedLabel): LabelSize => ({ w: l.text.length <= 2 ? 11.1 : 15.3, h: HEIGHT });

function boxes(labels: readonly ProjectedLabel[], kept: Set<string>): { id: string; left: number; right: number; top: number; bottom: number }[] {
    return labels
        .filter((l) => kept.has(l.id))
        .map((l) => {
            const s = sizeOf(l);
            return { id: l.id, left: Math.round(l.x) - s.w / 2, right: Math.round(l.x) + s.w / 2, top: Math.round(l.y) - s.h, bottom: Math.round(l.y) };
        });
}

function intersectingPairs(labels: readonly ProjectedLabel[], kept: Set<string>): string[] {
    const bs = boxes(labels, kept);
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

describe("3D layer labels: colliding labels are left out", () => {
    it("keeps all 8 labels of the default view (13 to 15 px apart, 11.1 px wide)", () => {
        // The projected x positions of L0..L7 in the default view of the 8-layer fixture, as rounded for drawing.
        const xs = [373, 387, 402, 416, 429, 443, 457, 470];
        const labels = xs.map((x, i): ProjectedLabel => ({ id: `s:${i}`, text: `L${i}`, kind: "layer", x, y: 249 - i, visible: true, stream: "s" }));
        expect([...keptLayerLabels(labels, sizeOf)]).toEqual(labels.map((l) => l.id));
    });

    it("32 labels at a 9 px pitch keep the first and the last, and no two kept boxes intersect", () => {
        const labels = layerRun(32, 9);
        const kept = keptLayerLabels(labels, sizeOf);
        expect(kept.has("s:0")).toBe(true);
        expect(kept.has("s:31")).toBe(true);
        expect(intersectingPairs(labels, kept)).toEqual([]);
        // Thinned, not emptied: every second label fits until the two-digit ones, then about every second or third.
        expect(kept.size).toBeGreaterThanOrEqual(10);
        expect(kept.size).toBeLessThan(32);
        // Kept neighbours are at least the gap apart.
        const bs = boxes(labels, kept);
        for (let i = 1; i < bs.length; i += 1) {
            expect(bs[i]!.left - bs[i - 1]!.right, `${bs[i - 1]!.id} to ${bs[i]!.id}`).toBeGreaterThanOrEqual(LAYER_LABEL_GAP_PX);
        }
    });

    it("gives the same set for the same input, and for positions that round to the same pixels", () => {
        const labels = layerRun(32, 9);
        const first = [...keptLayerLabels(labels, sizeOf)];
        expect([...keptLayerLabels(labels, sizeOf)]).toEqual(first);
        const nudged = labels.map((l) => ({ ...l, x: l.x + 0.3, y: l.y - 0.2 }));
        expect([...keptLayerLabels(nudged, sizeOf)]).toEqual(first);
    });

    it("keeps a single label", () => {
        const labels = layerRun(1, 9);
        expect([...keptLayerLabels(labels, sizeOf)]).toEqual(["s:0"]);
    });

    it("keeps only the first label when the first and last collide (planes seen edge-on)", () => {
        const labels = layerRun(8, 1);
        expect([...keptLayerLabels(labels, sizeOf)]).toEqual(["s:0"]);
    });

    it("thins each stream on its own: a crowded stream does not thin a well-spaced one", () => {
        const crowded = layerRun(32, 9, { stream: "a", x0: 100 });
        const spaced = layerRun(8, 14, { stream: "b", x0: 500 });
        const kept = keptLayerLabels([...crowded, ...spaced], sizeOf);
        expect(kept.has("a:0")).toBe(true);
        expect(kept.has("a:31")).toBe(true);
        expect(spaced.every((l) => kept.has(l.id))).toBe(true);
        expect(intersectingPairs([...crowded, ...spaced], kept)).toEqual([]);
        // The same crowded stream alone keeps the same labels.
        expect([...keptLayerLabels(crowded, sizeOf)]).toEqual([...kept].filter((id) => id.startsWith("a:")));
    });

    it("leaves out a label of a later stream that really intersects a kept label of an earlier stream", () => {
        const a = layerRun(3, 30, { stream: "a", x0: 100 });
        // b:0 sits on a:2 (x 160); b:1 and b:2 are clear of everything.
        const b = layerRun(3, 30, { stream: "b", x0: 162 });
        const kept = keptLayerLabels([...a, ...b], sizeOf);
        expect([...kept]).toEqual(["a:0", "a:1", "a:2", "b:1", "b:2"]);
        expect(intersectingPairs([...a, ...b], kept)).toEqual([]);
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
