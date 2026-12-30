import { describe, expect, it } from "vitest";
import { createThreeTierResidencyPanel, ThreeTierResidencyPanel } from "./ThreeTierResidencyPanel";
import {
    layerLinkHealth,
    threeTierResidencyModel,
    type LayerLinkSample,
    type ResidencyPlan,
} from "./threeTierResidencyModel";

// Synthetic wave31 planner output, --experts 128 --quant Q8_0 --json.
function plan(): ResidencyPlan {
    return {
        experts: 128, quant: "Q8_0", size_source: "roadmap", expert_bytes: 730144441,
        main: {
            device: "Main RTX 5070 Ti", start_layer: 0, layers: 7, shard_bytes: 255550554,
            vram_gib: 12, ram_gib: 16, vram_slots: 50, ram_slots: 67,
            vram_count: 50, ram_count: 67, nvme_count: 11,
        },
        node1: {
            device: "Node1 RX 9060 XT", start_layer: 7, layers: 13, shard_bytes: 474593887,
            vram_gib: 14, ram_gib: 38, vram_slots: 31, ram_slots: 85,
            vram_count: 31, ram_count: 85, nvme_count: 12,
        },
        hot: 31, warm: 85, cold: 12, library_bytes: 93458488448, overflow_bytes: 8506182738,
    };
}

const sample: LayerLinkSample = {
    peer: "10.77.0.2", state: "up", age_ms: 10, max_age_ms: 500, rtt_ms: 0.6, synthetic: true,
};

describe("three-tier residency", () => {
    it("counts each logical expert once and each stage's bytes at their actual tier", () => {
        const p = plan();
        const before = structuredClone(p);
        const m = threeTierResidencyModel(p);
        expect(m.state).toBe("ready");
        if (m.state !== "ready") throw new Error(m.state);
        expect(m.tiers.map((t) => [t.id, t.experts])).toEqual([["vram", 31], ["ram", 85], ["nvme", 12]]);
        expect(m.tiers.map((t) => t.referenceBytes)).toEqual([26 * 2 ** 30, 54 * 2 ** 30, p.library_bytes]);
        expect(m.tiers[2].bytes).toBe(p.overflow_bytes);
        expect(m.tiers[2].bytes).not.toBe(p.cold * p.expert_bytes);
        expect(m.tiers.reduce((sum, t) => sum + t.bytes, 0)).toBe(p.library_bytes);
        expect(m.stages).toEqual([
            { device: p.main.device, first: 0, last: 6, layers: 7 },
            { device: p.node1.device, first: 7, last: 19, layers: 13 },
        ]);
        expect(p).toEqual(before);
    });

    it("accepts an all-hot preload with zero cold bytes and no link evidence", () => {
        const p = plan();
        p.hot = p.experts = 8;
        p.library_bytes = p.experts * p.expert_bytes;
        p.cold = p.warm = p.overflow_bytes = 0;
        for (const s of [p.main, p.node1]) {
            s.vram_count = 8;
            s.ram_count = s.nvme_count = 0;
        }
        const m = threeTierResidencyModel(p);
        expect(m.tiers.map((t) => t.bytes)).toEqual([p.library_bytes, 0, 0]);
        expect(m.link.state).toBe("unknown");
    });

    it("keeps absent, malformed, and simulation-only inputs distinct", () => {
        for (const p of [null, undefined]) expect(threeTierResidencyModel(p).state).toBe("missing");
        for (const p of [false, 0, "plan", [], {}, { simulation: { link_us: 100 } }]) {
            expect(threeTierResidencyModel(p)).toMatchObject({ state: "invalid", tiers: [], link: { state: "unknown" } });
        }
    });

    it.each([6, 8])("rejects an overlapping or missing layer at cut %i", (start) => {
        const p = plan();
        p.node1.start_layer = start;
        expect(threeTierResidencyModel(p, sample)).toMatchObject({ state: "invalid-split", tiers: [], link: { state: "up" } });
    });

    it("rejects the wrong layer extent and a shifted byte boundary even if total bytes match", () => {
        const p = plan();
        p.node1.layers++;
        expect(threeTierResidencyModel(p).state).toBe("invalid-split");
        p.node1.layers--;
        p.node1.shard_bytes--;
        p.main.shard_bytes++;
        expect(threeTierResidencyModel(p).state).toBe("invalid-split");
    });

    it("rejects inconsistent budgets, devices, slots, counts, and totals", () => {
        const p = plan();
        for (const patch of [
            { device: p.node1.device }, { vram_gib: 0 }, { ram_gib: 1 }, { ram_slots: 70 },
            { vram_count: 51, ram_count: 66 }, { nvme_count: 0 }, { shard_bytes: 0 }, { layers: -1 },
        ]) {
            expect(threeTierResidencyModel({ ...p, main: { ...p.main, ...patch } }).state).toBe("invalid");
        }
        for (const patch of [
            { hot: 30, warm: 86 }, { cold: 23 }, { overflow_bytes: 0 }, { library_bytes: 7 },
            { quant: "unknown" }, { size_source: "live" }, { node1: null },
        ]) {
            expect(threeTierResidencyModel({ ...p, ...patch }).state).toBe("invalid");
        }
    });

    it("does not coerce numeric strings, booleans, unsafe integers or non-finite input", () => {
        for (const value of [null, "128", true, -1, 0, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
            expect(threeTierResidencyModel({ ...plan(), experts: value }).state).toBe("invalid");
        }
    });
});

describe("Node1 link evidence", () => {
    it("preserves zero latency, nullable RTT, and the exact freshness boundary", () => {
        expect(layerLinkHealth({ ...sample, age_ms: 500, rtt_ms: 0 })).toMatchObject({ state: "up", rttMs: 0 });
        expect(layerLinkHealth({ ...sample, state: "degraded", rtt_ms: null })).toMatchObject({ state: "degraded", rttMs: null });
    });

    it("suppresses old RTTs when stale or down", () => {
        expect(layerLinkHealth({ ...sample, age_ms: 501 })).toMatchObject({ state: "stale", rttMs: null, ageMs: 501 });
        expect(layerLinkHealth({ ...sample, state: "down" })).toMatchObject({ state: "down", rttMs: null });
    });

    it("never credits another peer, malformed timing or unspecified provenance", () => {
        for (const patch of [
            { peer: "10.77.0.1" }, { peer: "10.77.0.2:80" }, { age_ms: -1 }, { age_ms: 0.7 },
            { max_age_ms: 0 }, { state: "connected" }, { synthetic: undefined }, { rtt_ms: "0" },
            { rtt_ms: -1 }, { rtt_ms: NaN }, { rtt_ms: Infinity },
        ]) {
            expect(layerLinkHealth({ ...sample, ...patch })).toMatchObject({ state: "invalid", rttMs: null });
        }
    });
});

// A small recording element factory exercises the actual component in Vitest's
// node environment. No browser, network, device discovery or theme setup.
function render(input: unknown, link?: unknown, synthetic = false) {
    const bars: Record<string, unknown>[] = [];
    const text = ThreeTierResidencyPanel<string>({
        plan: input, link, synthetic,
        createElement(tag, attrs, ...children) {
            if (tag === "style") return "";
            if (attrs.role === "progressbar") bars.push(attrs);
            return children.join(" ");
        },
    });
    return { text, bars };
}

describe("residency card", () => {
    it("renders both stage ranges, three tiers, six labelled bars, and separate link provenance", () => {
        const { text, bars } = render(plan(), { ...sample, synthetic: false });
        for (const label of [
            "Synthetic preload plan", "Tier 1 · VRAM", "31 hot experts", "Tier 2 · DDR5 RAM",
            "85 warm experts", "Tier 3 · NVMe", "12 cold experts", "7.9 GiB / 87.0 GiB",
            "Main RTX 5070 Ti · L0–6 (7)", "Node1 RX 9060 XT · L7–19 (13)",
            "10.77.0.2", "Reported link", "RTT 0.6 ms",
        ]) expect(text).toContain(label);
        expect(bars).toHaveLength(6);
        expect(new Set(bars.map((b) => b["aria-label"])).size).toBe(6);
        for (const bar of bars) {
            expect(bar["aria-valuenow"]).toBeGreaterThanOrEqual(0);
            expect(bar["aria-valuenow"]).toBeLessThanOrEqual(100);
            expect(bar["aria-valuetext"]).toContain("GiB");
        }
    });

    it("does not round a partially filled cache to full", () => {
        const { text, bars } = render(plan());
        expect(text).toContain("15.9 GiB / 16.0 GiB · >99%");
        expect(text).not.toContain("100%");
        expect(bars[2]?.["aria-valuetext"]).toContain(">99%");
    });

    it("keeps the plan visible on link failure and suppresses invalid evidence", () => {
        expect(render(plan(), { ...sample, state: "down" }).text).toContain("Down");
        expect(render(plan(), { ...sample, age_ms: 501 }).text).not.toContain("RTT");
        expect(render(plan(), { ...sample, synthetic: false }, true).text).toContain("Synthetic link");
        expect(render(null).text).toContain("No sample");
        expect(render({}).bars).toHaveLength(0);
        expect(render({}, sample).text).toContain("Layer split unavailable");
    });

    it("uses only the visible replay prefix and replaces the previous card when scrubbing back", () => {
        const panel = createThreeTierResidencyPanel<ResidencyPlan>((visible) => ({ plan: visible.at(-1) }));
        const states: string[] = [];
        const container = {
            ownerDocument: {
                createElement: () => ({
                    style: {}, append() {},
                    setAttribute(name: string, value: string) {
                        if (name === "data-state") states.push(value);
                    },
                }),
            },
            replaceChildren() { states.push("replaced"); },
        } as unknown as HTMLElement;
        panel.render(container, { visible: [plan()], synthetic: true });
        panel.render(container, { visible: [], synthetic: true });
        expect(states).toEqual(["ready", "replaced", "missing", "replaced"]);
    });
});
