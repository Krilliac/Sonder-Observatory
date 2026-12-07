import { describe, expect, it } from "vitest";
import { derivePipeline } from "../../src/inference3d/derive";
import { placeProjectedLabels, renderPipelineSummary, renderStageRail } from "../../src/inference3d/panelViews";
import type { ProjectedLabel } from "../../src/inference3d/scene";
import { SCHEMA_ID, type ObservatoryEvent } from "../../src/protocol/events";

function ev(seq: number, event_type: string, extra: Partial<ObservatoryEvent> = {}): ObservatoryEvent {
    return {
        schema: SCHEMA_ID,
        event_id: `ev-${seq}`,
        sequence: seq,
        event_type,
        wall_time: "2026-12-07T00:00:00.000Z",
        mono_ns: 1_000_000_000 + seq * 1_000_000,
        session_id: "ses-bounds",
        producer: { name: "sonder-inference", version: "0.4.0", node_id: "node-a", instance_id: "inf-1", role: "inference" },
        attributes: {},
        ...extra,
    };
}

class FakeNode {
    children: (FakeNode | string)[] = [];
    attrs: Record<string, string> = {};
    listeners: Record<string, (() => void)[]> = {};
    className = "";
    title = "";
    textContent: string | null = null;
    constructor(readonly tag: string) {}
    setAttribute(k: string, v: string) {
        this.attrs[k] = v;
    }
    append(...nodes: (FakeNode | string)[]) {
        this.children.push(...nodes);
    }
    replaceChildren(...nodes: (FakeNode | string)[]) {
        this.children = [...nodes];
    }
    addEventListener(type: string, fn: () => void) {
        (this.listeners[type] ??= []).push(fn);
    }
    remove() {
        // Detach from tracked parent when used as a probe.
    }
    getBoundingClientRect() {
        return { width: 24, height: 14 };
    }
}

function withFakeDom<T>(fn: (doc: { createElement: (tag: string) => FakeNode; probes: FakeNode[] }) => T): T {
    const probes: FakeNode[] = [];
    const prevDoc = (globalThis as { document?: unknown }).document;
    const fakeDoc = {
        createElement: (tag: string) => {
            const node = new FakeNode(tag);
            probes.push(node);
            return node;
        },
        createTextNode: (text: string) => text,
    };
    (globalThis as { document?: unknown }).document = fakeDoc;
    try {
        return fn({ createElement: fakeDoc.createElement, probes });
    } finally {
        (globalThis as { document?: unknown }).document = prevDoc;
    }
}

function summaryOf(model: Parameters<typeof renderPipelineSummary>[2]): string {
    const summary = { textContent: "" };
    const canvas = { setAttribute() {} };
    renderPipelineSummary(summary as unknown as HTMLElement, canvas as unknown as HTMLCanvasElement, model);
    return summary.textContent;
}

describe("3D Inference scene bounds are said in the canvas summary (M09-05)", () => {
    it("counts every request in flight and says each drawn count once, beside its total", () => {
        const events: ObservatoryEvent[] = [];
        let seq = 1;
        for (let i = 0; i < 300; i += 1) {
            events.push(
                ev(seq++, "request.started", {
                    request_id: `req-${i}`,
                    producer: { name: "sonder-inference", version: "0.4.0", node_id: `node-${i % 70}`, instance_id: "inf-1", role: "inference" },
                    attributes: { requested_model: `model-${i % 70}` },
                }),
            );
        }
        for (let i = 0; i < 600; i += 1) {
            events.push(ev(seq++, "backend.layer.timing", { attributes: { layer_index: i, duration_ms: 1.5 } }));
        }
        for (let i = 0; i < 300; i += 1) {
            events.push(ev(seq++, "backend.operator.timing", { attributes: { operator: `OP_${i}`, layer: i % 8, duration_ms: 0.5 } }));
        }
        const model = derivePipeline(events);
        const drawnActive = model.requests.filter((r) => r.state === "active").length;
        expect(model.omittedActive).toBe(300 - drawnActive);
        expect(model.omittedLanes).toBe(6);
        expect(model.omittedOperators).toBe(44);
        expect(model.omittedLayers).toBe(88);
        const text = summaryOf(model);
        expect(text).toBe(
            `64 of 70 lane(s) drawn, on 64 node(s); 300 request(s) in flight (${drawnActive} drawn), ` +
                "Route 0, Queue 0, Prefill 300, Layers 0, Decode 0, Output 0; 0 recent output event(s); 0 KV pool(s)" +
                "; 512 of 600 layer plane(s) drawn; 256 of 300 operator(s) drawn" +
                ". Some entities are left out to keep the view responsive; the table below lists only the ones that are drawn.",
        );
    });

    it("words one omitted kind alone, and leaves the unbounded summary as it was", () => {
        const started = [1, 2, 3].map((i) => ev(i, "request.started", { request_id: `req-${i}`, attributes: { requested_model: "m" } }));
        const closing = ". Some entities are left out to keep the view responsive; the table below lists only the ones that are drawn.";

        const unbounded = summaryOf(derivePipeline(started));
        expect(unbounded).toBe(
            "1 lane(s) on 1 node(s); 3 request(s) in flight, Route 0, Queue 0, Prefill 3, Decode 0, Output 0; 0 recent output event(s); 0 KV pool(s)" +
                "; layer internals not reported. The table below lists every entity.",
        );

        // Requests alone: the layer and operator clauses are as without bounds.
        const requestsOnly = summaryOf(derivePipeline(started, { maxActive: 2 }));
        expect(requestsOnly).toBe(
            "1 lane(s) on 1 node(s); 3 request(s) in flight (2 drawn), Route 0, Queue 0, Prefill 3, Decode 0, Output 0; 0 recent output event(s); 0 KV pool(s)" +
                `; layer internals not reported${closing}`,
        );

        // Operators alone.
        const operators = [1, 2, 3].map((i) => ev(i, "backend.operator.timing", { attributes: { operator: `OP_${i}`, layer: 0, duration_ms: 0.5 } }));
        const operatorsOnly = summaryOf(derivePipeline(operators, { maxOperators: 2 }));
        expect(operatorsOnly).toContain("; 0 request(s) in flight, Route 0");
        expect(operatorsOnly.endsWith(`; 2 of 3 operator(s) drawn${closing}`)).toBe(true);
        expect(operatorsOnly).not.toContain("layer plane(s) drawn");

        // Layers alone.
        const layers = [0, 1, 2].map((i) => ev(i + 1, "backend.layer.timing", { attributes: { layer_index: i, duration_ms: 1 } }));
        const layersOnly = summaryOf(derivePipeline(layers, { maxLayers: 2 }));
        expect(layersOnly.endsWith(`; 2 of 3 layer plane(s) drawn${closing}`)).toBe(true);
        expect(layersOnly).not.toContain("operator(s) drawn");
    });

    it("a linked model with more layers than can be drawn is counted, not skipped silently", () => {
        const xray = { name: "sonder-xray", version: "0.2.0", node_id: "node-a", instance_id: "xr-1", role: "system" } as const;
        const events = [
            ev(1, "model.load.completed", { model_instance_id: "mdl-m", attributes: { model: "m", total_layers: 600 } }),
            ev(2, "xray.model.mapped", { producer: xray, attributes: { model: "file-1", model_file: "file-1.gguf", mapping: 1, si_model: "m" } }),
        ];
        const model = derivePipeline(events);
        expect(model.modelLinks).toEqual(["name"]);
        expect(model.layers).toEqual([]);
        expect(model.omittedLayers).toBe(600);
        const text = summaryOf(model);
        expect(text).toContain("; 0 of 600 layer plane(s) drawn. Some entities are left out");
        expect(text).not.toContain("layer internals not reported");
        // A count that fits is drawn in full and nothing is counted as left out.
        const fits = derivePipeline([
            ev(1, "model.load.completed", { model_instance_id: "mdl-m", attributes: { model: "m", total_layers: 512 } }),
            ev(2, "xray.model.mapped", { producer: xray, attributes: { model: "file-1", model_file: "file-1.gguf", mapping: 1, si_model: "m" } }),
        ]);
        expect(fits.layers).toHaveLength(512);
        expect(fits.omittedLayers).toBeUndefined();
    });
});

describe("3D Inference scene and DOM entity bounds (M09-05)", () => {
    it("caps active requests, reported layers, operators, and lanes in derivePipeline", () => {
        const events: ObservatoryEvent[] = [];
        let seq = 1;
        // 1,500 active requests with no terminal events across 200 distinct (node, model) lanes
        for (let i = 0; i < 1500; i += 1) {
            const nodeId = `node-${i % 200}`;
            events.push(
                ev(seq++, "request.started", {
                    request_id: `req-${i}`,
                    producer: { name: "sonder-inference", version: "0.4.0", node_id: nodeId, instance_id: "inf-1", role: "inference" },
                    attributes: { requested_model: `model-${i % 200}` },
                }),
            );
        }
        // 1,500 distinct reported layers
        for (let i = 0; i < 1500; i += 1) {
            events.push(
                ev(seq++, "backend.layer.timing", {
                    attributes: { layer_index: i, duration_ms: 1.5 },
                }),
            );
        }
        // 1,500 distinct operators
        for (let i = 0; i < 1500; i += 1) {
            events.push(
                ev(seq++, "backend.operator.timing", {
                    attributes: { operator: `OP_${i}`, layer: i % 8, duration_ms: 0.5 },
                }),
            );
        }

        const model = derivePipeline(events);
        const activeCount = model.requests.filter((r) => r.state === "active").length;
        expect(activeCount).toBeLessThanOrEqual(128);
        expect((model as { omittedActive?: number }).omittedActive).toBe(1500 - activeCount);
        expect(model.layers.length).toBeLessThanOrEqual(512);
        expect((model as { omittedLayers?: number }).omittedLayers).toBe(1500 - model.layers.length);
        expect(model.operators.length).toBeLessThanOrEqual(256);
        expect((model as { omittedOperators?: number }).omittedOperators).toBe(1500 - model.operators.length);
        expect(model.lanes.length).toBeLessThanOrEqual(64);
        expect(model.nodes.length).toBeLessThanOrEqual(64);
        expect((model as { omittedLanes?: number }).omittedLanes).toBe(200 - model.lanes.length);
        // Every rendered request belongs to a kept lane.
        const laneKeys = new Set(model.lanes.map((l) => l.key));
        expect(model.requests.every((r) => laneKeys.has(r.laneKey))).toBe(true);
        // Stage totals still report all observed active requests.
        const prefill = model.stages.find((s) => s.id === "prefill");
        expect(prefill?.requests).toBe(1500);
    });

    it("bounds stage-rail layer buttons and projected DOM labels/probes", () => {
        const events: ObservatoryEvent[] = [];
        for (let i = 0; i < 400; i += 1) {
            events.push(ev(i + 1, "backend.layer.timing", { attributes: { layer_index: i, duration_ms: 1 } }));
        }
        const model = derivePipeline(events);
        const selectedLayerId = model.layers[300]!.id;

        withFakeDom(({ probes }) => {
            const rail = new FakeNode("ol");
            renderStageRail(rail as unknown as HTMLElement, model, selectedLayerId, () => undefined);
            const layerButtons = probes.filter((n) => n.tag === "button" && n.className === "i3d-layer-btn");
            expect(layerButtons.length).toBeLessThanOrEqual(129);
            // Selected layer past the cap is still reachable in the rail.
            expect(layerButtons.some((b) => b.attrs["data-entity"] === selectedLayerId)).toBe(true);
        });

        withFakeDom(({ probes }) => {
            const container = new FakeNode("div");
            const labels: ProjectedLabel[] = [];
            for (let i = 0; i < 600; i += 1) {
                labels.push({ id: `layer:${i}`, text: `L${i} · model-${i}`, kind: "layer", x: i * 50, y: 100, visible: true, stream: "s1" });
            }
            for (let i = 0; i < 400; i += 1) {
                labels.push({ id: `lane:${i}`, text: `lane-${i}`, kind: "lane", x: 10, y: i * 10, visible: true });
            }
            const stamp = placeProjectedLabels(container as unknown as HTMLElement, labels, "", null);
            const probeSpans = probes.filter((n) => n.attrs.style === "visibility: hidden");
            expect(probeSpans.length).toBeLessThanOrEqual(128);
            expect(container.children.length).toBeLessThanOrEqual(160);
            // 600 texts, 128 measured: the frame is not remembered, so more are measured on the next frames, until
            // the size cache (512) is full; the frame is then remembered and nothing is measured again.
            expect(stamp).toBe("");
            const stamps = [stamp];
            for (let frame = 0; frame < 5; frame += 1) {
                stamps.push(placeProjectedLabels(container as unknown as HTMLElement, labels, stamps.at(-1)!, null));
            }
            expect(stamps.slice(0, 3)).toEqual(["", "", ""]);
            expect(stamps[3]).not.toBe("");
            expect(stamps.slice(4)).toEqual([stamps[3], stamps[3]]);
            expect(probes.filter((n) => n.attrs.style === "visibility: hidden")).toHaveLength(512);
        });
    });
});
