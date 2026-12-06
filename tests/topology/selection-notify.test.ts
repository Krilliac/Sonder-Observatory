/** TopologyPanel tells listeners when the selection stops/starts existing at the replay cursor. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TopologyTimeline } from "../../src/topology/derive";
import { layoutTopology } from "../../src/topology/layout";
import { TopologyPanel } from "../../src/topology/view";
import { at } from "../helpers";

// Node environment: a tiny DOM stand-in, enough for the legend rows render() builds.
class FakeEl {
    className = "";
    textContent: string | null = "";
    children: unknown[] = [];
    constructor(readonly tag: string) {}
    setAttribute(): void {}
    append(...els: unknown[]): void {
        this.children.push(...els);
    }
    replaceChildren(...els: unknown[]): void {
        this.children = [...els];
    }
}

describe("TopologyPanel selection at the cursor", () => {
    beforeEach(() => {
        vi.stubGlobal("document", {
            createElement: (tag: string) => new FakeEl(tag),
            createElementNS: (_ns: string, tag: string) => new FakeEl(tag),
        });
    });
    afterEach(() => vi.unstubAllGlobals());

    it("clears highlights once when scrubbing before the selected node, and restores them on return", () => {
        const events = [
            at(10, "agent.spawned", { agent_id: "root" }),
            at(50, "agent.spawned", { agent_id: "late", attributes: { parent_agent_id: "root" } }),
        ];
        const onSelectionChange = vi.fn();
        const panel = Object.create(TopologyPanel.prototype) as Record<string, unknown>;
        const timeline = new TopologyTimeline(events);
        Object.assign(panel, {
            cb: { onSelectEvent: vi.fn(), onSelectionChange },
            timeline,
            layout: layoutTopology(timeline.graphAt(null)),
            graph: null,
            at: null,
            selection: null,
            selectionNotified: false,
            pages: { evidence: 2, diagnostics: 0 },
            canvas: new FakeEl("div"),
            legend: new FakeEl("div"),
            focusedItem: () => null,
            empty: () => new FakeEl("p"),
            drawSvg: () => new FakeEl("svg"),
            renderSide: () => undefined,
        });
        const p = panel as unknown as TopologyPanel;
        p.render();
        p.select({ kind: "node", id: "agent:late" });
        expect(onSelectionChange).toHaveBeenCalledTimes(1);
        const evidence = onSelectionChange.mock.calls[0]![1] as string[];
        expect(evidence.length).toBeGreaterThan(0);

        p.setTime(20_000_000);
        expect(onSelectionChange).toHaveBeenCalledTimes(2);
        expect(onSelectionChange).toHaveBeenLastCalledWith(null, []);
        p.setTime(30_000_000);
        expect(onSelectionChange).toHaveBeenCalledTimes(2);

        p.setTime(60_000_000);
        expect(onSelectionChange).toHaveBeenCalledTimes(3);
        expect(onSelectionChange).toHaveBeenLastCalledWith({ kind: "node", id: "agent:late" }, evidence);
    });
});
