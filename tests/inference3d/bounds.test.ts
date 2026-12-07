import { describe, expect, it } from "vitest";
import { derivePipeline, MAX_OMITTED_ID_TRACK } from "../../src/inference3d/derive";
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

    it("words one omitted kind alone, and says the table lists every entity only when nothing is left out", () => {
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

        // Finished requests alone: the table is built from the drawn requests, so it does not list every entity.
        const finished = [1, 2, 3].flatMap((i) => [
            ev(2 * i - 1, "request.started", { request_id: `req-${i}`, attributes: { requested_model: "m" } }),
            ev(2 * i, "request.completed", { request_id: `req-${i}` }),
        ]);
        const finishedModel = derivePipeline(finished, { maxFinished: 2 });
        expect(finishedModel.omittedFinished).toBe(1);
        const finishedOnly = summaryOf(finishedModel);
        expect(finishedOnly.endsWith(`; layer internals not reported; 1 finished request(s) not drawn${closing}`)).toBe(true);
        expect(finishedOnly).not.toContain("lists every entity");
        expect(finishedOnly).toContain("; 0 request(s) in flight, Route 0");
        // All of them drawn: nothing is left out.
        expect(summaryOf(derivePipeline(finished)).endsWith("; layer internals not reported. The table below lists every entity.")).toBe(true);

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

describe("3D Inference left-out totals stay true after an unload, a reload and past the id cap (review #139)", () => {
    const layer = (seq: number, index: number, id = "mdl-m") =>
        ev(seq, "backend.layer.timing", { model_instance_id: id, attributes: { model: "m", layer_index: index, duration_ms: 1 } });
    const load = (seq: number, id = "mdl-m") => ev(seq, "model.load.completed", { model_instance_id: id, attributes: { model: "m" } });
    const unload = (seq: number, id = "mdl-m") => ev(seq, "model.unload", { model_instance_id: id, attributes: { model: "m" } });

    it("an unloaded model's left-out planes are no longer counted, and a reload counts from what the scene holds", () => {
        const first = [load(1), layer(2, 0), layer(3, 1), layer(4, 2), layer(5, 3)];
        const before = derivePipeline(first, { maxLayers: 2 });
        expect(before.layers).toHaveLength(2);
        expect(before.omittedLayers).toBe(2);
        expect(summaryOf(before)).toContain("; 2 of 4 layer plane(s) drawn. Some entities are left out");

        const unloaded = derivePipeline([...first, unload(6)], { maxLayers: 2 });
        expect(unloaded.layers).toEqual([]);
        expect(unloaded.omittedLayers).toBeUndefined();
        const unloadedText = summaryOf(unloaded);
        expect(unloadedText).not.toContain("layer plane(s) drawn");
        expect(unloadedText.endsWith(". The table below lists every entity.")).toBe(true);

        // The reload reports layers 2 and 3 only: both fit, and the two that were left out before are drawn now.
        const reloaded = derivePipeline([...first, unload(6), load(7), layer(8, 2), layer(9, 3)], { maxLayers: 2 });
        expect(reloaded.layers.map((l) => l.layer)).toEqual([2, 3]);
        expect(reloaded.omittedLayers).toBeUndefined();
        const reloadedText = summaryOf(reloaded);
        expect(reloadedText).toContain("; 2 layer plane(s)");
        expect(reloadedText).not.toContain(" of ");

        // Another model's left-out planes stay counted when this one is unloaded.
        const other = (seq: number, index: number) =>
            ev(seq, "backend.layer.timing", { model_instance_id: "mdl-n", attributes: { model: "n", layer_index: index, duration_ms: 1 } });
        const two = derivePipeline(
            [...first, ev(6, "model.load.completed", { model_instance_id: "mdl-n", attributes: { model: "n" } }), other(7, 0), other(8, 1), other(9, 2), unload(10)],
            { maxLayers: 2 },
        );
        expect(two.layers).toEqual([]);
        expect(two.omittedLayers).toBe(3);
        expect(summaryOf(two)).toContain("; 0 of 3 layer plane(s) drawn. Some entities are left out");
    });

    it("a model whose reported planes are left out is not counted twice when its structure planes do not fit either", () => {
        const xray = { name: "sonder-xray", version: "0.2.0", node_id: "node-a", instance_id: "xr-1", role: "system" } as const;
        const drawn = (seq: number, index: number) =>
            ev(seq, "backend.layer.timing", { model_instance_id: "mdl-a", attributes: { model: "a", layer_index: index, duration_ms: 1 } });
        const events = [
            ev(1, "model.load.completed", { model_instance_id: "mdl-a", attributes: { model: "a" } }),
            drawn(2, 0),
            drawn(3, 1),
            ev(4, "model.load.completed", { model_instance_id: "mdl-m", attributes: { model: "m", total_layers: 8 } }),
            ev(5, "xray.model.mapped", { producer: xray, attributes: { model: "file-1", model_file: "file-1.gguf", mapping: 1, si_model: "m" } }),
            layer(6, 0),
            layer(7, 1),
            layer(8, 2),
        ];
        const model = derivePipeline(events, { maxLayers: 2 });
        expect(model.layers.map((l) => l.model)).toEqual(["a", "a"]);
        // The model has 8 planes, 3 of them reported: 8 are left out, not 8 + 3.
        expect(model.omittedLayers).toBe(8);
        expect(model.omittedLayersAtLeast).toBeUndefined();
        expect(summaryOf(model)).toContain("; 2 of 10 layer plane(s) drawn. Some entities are left out");
    });

    it("timing that carries the model instance ID alone is counted once too, and not at all once the structure planes are drawn", () => {
        const xray = { name: "sonder-xray", version: "0.2.0", node_id: "node-a", instance_id: "xr-1", role: "system" } as const;
        const drawn = (seq: number, index: number) =>
            ev(seq, "backend.layer.timing", { model_instance_id: "mdl-a", attributes: { model: "a", layer_index: index, duration_ms: 1 } });
        // No attributes.model: the plane's id is the stream's, and the model is told by the instance ID alone.
        const idOnly = (seq: number, index: number) =>
            ev(seq, "backend.layer.timing", { model_instance_id: "mdl-m", attributes: { layer_index: index, duration_ms: 1 } });
        const mapped = (seq: number) =>
            ev(seq, "xray.model.mapped", { producer: xray, attributes: { model: "file-1", model_file: "file-1.gguf", mapping: 1, si_model: "m" } });
        const events = [
            ev(1, "model.load.completed", { model_instance_id: "mdl-a", attributes: { model: "a" } }),
            drawn(2, 0),
            drawn(3, 1),
            ev(4, "model.load.completed", { model_instance_id: "mdl-m", attributes: { model: "m", total_layers: 8 } }),
            mapped(5),
            idOnly(6, 0),
            idOnly(7, 1),
            idOnly(8, 2),
        ];
        const model = derivePipeline(events, { maxLayers: 2 });
        expect(model.layers.map((l) => l.model)).toEqual(["a", "a"]);
        // The model has 8 planes, 3 of them reported: 8 are left out, not 8 + 3.
        expect(model.omittedLayers).toBe(8);
        expect(model.omittedLayersAtLeast).toBeUndefined();
        expect(summaryOf(model)).toContain("; 2 of 10 layer plane(s) drawn. Some entities are left out");

        // The other model goes and the structure planes fit: the planes that were left out are among them.
        const fits = derivePipeline(
            [
                ev(1, "model.load.completed", { model_instance_id: "mdl-a", attributes: { model: "a" } }),
                drawn(2, 0),
                drawn(3, 1),
                ev(4, "model.load.completed", { model_instance_id: "mdl-m", attributes: { model: "m", total_layers: 2 } }),
                mapped(5),
                idOnly(6, 0),
                idOnly(7, 1),
                ev(8, "model.unload", { model_instance_id: "mdl-a", attributes: { model: "a" } }),
            ],
            { maxLayers: 2 },
        );
        expect(fits.layers.map((l) => [l.model, l.layer, l.structure])).toEqual([
            ["m", 0, true],
            ["m", 1, true],
        ]);
        expect(fits.omittedLayers).toBeUndefined();
        expect(summaryOf(fits)).not.toContain(" of ");
    });

    it("a plane that was left out and is drawn later is no longer counted", () => {
        const other = (seq: number, index: number) =>
            ev(seq, "backend.layer.timing", { model_instance_id: "mdl-a", attributes: { model: "a", layer_index: index, duration_ms: 1 } });
        const events = [
            ev(1, "model.load.completed", { model_instance_id: "mdl-a", attributes: { model: "a" } }),
            other(2, 0),
            load(3),
            layer(4, 0),
            layer(5, 1),
        ];
        const full = derivePipeline(events, { maxLayers: 1 });
        expect(full.layers.map((l) => [l.model, l.layer])).toEqual([["a", 0]]);
        expect(full.omittedLayers).toBe(2);

        const later = derivePipeline([...events, ev(6, "model.unload", { model_instance_id: "mdl-a", attributes: { model: "a" } }), layer(7, 0)], { maxLayers: 1 });
        expect(later.layers.map((l) => [l.model, l.layer])).toEqual([["m", 0]]);
        expect(later.omittedLayers).toBe(1);
        expect(summaryOf(later)).toContain("; 1 of 2 layer plane(s) drawn. Some entities are left out");
    });

    it("left-out planes told by the name alone are not counted again once the model instance ID is known", () => {
        const other = (seq: number, index: number) =>
            ev(seq, "backend.layer.timing", { model_instance_id: "mdl-a", attributes: { model: "a", layer_index: index, duration_ms: 1 } });
        const nameOnly = (seq: number, index: number) => ev(seq, "backend.layer.timing", { attributes: { model: "m", layer_index: index, duration_ms: 1 } });
        const events = [
            ev(1, "model.load.completed", { model_instance_id: "mdl-a", attributes: { model: "a" } }),
            other(2, 0),
            other(3, 1),
            // The load gives no model instance ID: the model's planes are keyed by its name.
            ev(4, "model.load.completed", { attributes: { model: "m" } }),
            nameOnly(5, 0),
            nameOnly(6, 1),
        ];
        const byName = derivePipeline(events, { maxLayers: 2 });
        expect(byName.models.find((m) => m.name === "m")?.modelInstanceId).toBeNull();
        expect(byName.omittedLayers).toBe(2);

        // The same two planes, now with the ID: still two left out, under one id each.
        const byId = derivePipeline([...events, layer(7, 0), layer(8, 1)], { maxLayers: 2 });
        expect(byId.models.find((m) => m.name === "m")?.modelInstanceId).toBe("mdl-m");
        expect(byId.layers.map((l) => l.model)).toEqual(["a", "a"]);
        expect(byId.omittedLayers).toBe(2);
        expect(summaryOf(byId)).toContain("; 2 of 4 layer plane(s) drawn. Some entities are left out");
    });

    it("after the id cap was passed and the model is unloaded, a small model's count stays a lower bound", () => {
        const events: ObservatoryEvent[] = [load(1)];
        for (let i = 0; i < MAX_OMITTED_ID_TRACK + 3; i += 1) {
            events.push(layer(i + 2, i));
        }
        const over = derivePipeline(events, { maxLayers: 2 });
        expect(over.omittedLayers).toBe(MAX_OMITTED_ID_TRACK);
        expect(over.omittedLayersAtLeast).toBe(true);

        const seq = events.length + 1;
        const small = (s: number, index: number) =>
            ev(s, "backend.layer.timing", { model_instance_id: "mdl-n", attributes: { model: "n", layer_index: index, duration_ms: 1 } });
        const after = derivePipeline(
            [...events, unload(seq), ev(seq + 1, "model.load.completed", { model_instance_id: "mdl-n", attributes: { model: "n" } }), small(seq + 2, 0), small(seq + 3, 1), small(seq + 4, 2), small(seq + 5, 3)],
            { maxLayers: 2 },
        );
        expect(after.layers.map((l) => [l.model, l.layer])).toEqual([
            ["n", 0],
            ["n", 1],
        ]);
        expect(after.omittedLayers).toBe(2);
        expect(after.omittedLayersAtLeast).toBe(true);
        expect(summaryOf(after)).toContain("; 2 of at least 4 layer plane(s) drawn. Some entities are left out");
    });

    it("past the id cap a repeat is not counted and the total is worded as a lower bound", () => {
        const distinct = MAX_OMITTED_ID_TRACK + 104;
        expect(distinct).toBe(4200);
        const events: ObservatoryEvent[] = [];
        let seq = 1;
        for (let round = 0; round < 3; round += 1) {
            for (let i = 0; i < distinct; i += 1) {
                events.push(ev(seq++, "backend.operator.timing", { attributes: { operator: `OP_${i}`, layer: 0, duration_ms: 0.5 } }));
            }
        }
        const model = derivePipeline(events, { maxOperators: 2 });
        expect(model.operators).toHaveLength(2);
        // 4,198 distinct operators are left out; 4,096 of them are remembered. Before: 4096 + 3 * 102 repeats and more.
        expect(model.omittedOperators).toBe(MAX_OMITTED_ID_TRACK);
        expect(model.omittedOperatorsAtLeast).toBe(true);
        expect(model.omittedOperators! + model.operators.length).toBeLessThanOrEqual(distinct);
        const text = summaryOf(model);
        expect(text).toContain("; 2 of at least 4098 operator(s) drawn. Some entities are left out");
        // One round or three: the same text.
        expect(summaryOf(derivePipeline(events.slice(0, distinct), { maxOperators: 2 }))).toBe(text);

        // Under the cap the count is exact and worded as exact, however often an operator repeats.
        const under = derivePipeline(
            events.filter((e) => Number(String(e.attributes.operator).slice(3)) < 10),
            { maxOperators: 2 },
        );
        expect(under.omittedOperators).toBe(8);
        expect(under.omittedOperatorsAtLeast).toBeUndefined();
        expect(summaryOf(under)).toContain("; 2 of 10 operator(s) drawn. Some entities are left out");

        // Layer planes: the same wording.
        const planes: ObservatoryEvent[] = [];
        for (let i = 0; i < MAX_OMITTED_ID_TRACK + 3; i += 1) {
            planes.push(ev(i + 1, "backend.layer.timing", { attributes: { layer_index: i, duration_ms: 1 } }));
        }
        const many = derivePipeline([...planes, ...planes], { maxLayers: 2 });
        expect(many.omittedLayers).toBe(MAX_OMITTED_ID_TRACK);
        expect(many.omittedLayersAtLeast).toBe(true);
        expect(summaryOf(many)).toContain("; 2 of at least 4098 layer plane(s) drawn");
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
