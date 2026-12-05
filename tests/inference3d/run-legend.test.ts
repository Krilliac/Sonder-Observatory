/**
 * The legend's line for the run numbers ("L0 · #2"): shown only where runs of one model name are drawn AND that
 * name's listed model is linked to a model file of 3D Memory (a pick of a plane can then set a focus). SYNTHETIC events.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RUN_LEGEND } from "../../src/focus/words";
import { derivePipeline, layerRunNumbers } from "../../src/inference3d/derive";
import type { PipelineModel } from "../../src/inference3d/model";
import { inferenceLinkState } from "../../src/inference3d/panelEntities";
import { renderLegend } from "../../src/inference3d/panelViews";
import type { ObservatoryEvent } from "../../src/protocol/events";
import { makeEvent } from "../helpers";

const SI: ObservatoryEvent["producer"] = { name: "sonder-inference", version: "0.3.0", node_id: "host", instance_id: "tel-a", role: "inference" };
const XRAY: ObservatoryEvent["producer"] = { name: "sonder-xray", version: "0.2.0", node_id: "host", instance_id: "xr-1", role: "system" };

let clock = 0;
function ev(type: string, producer: ObservatoryEvent["producer"], attributes: Record<string, unknown>, extra: Partial<ObservatoryEvent> = {}): ObservatoryEvent {
    clock += 1;
    return makeEvent({ event_id: `${producer.instance_id}-${clock}`, sequence: clock, mono_ns: clock * 1_000_000, event_type: type, producer, attributes, ...extra });
}

const load = (id: string): ObservatoryEvent => ev("model.load.completed", SI, { model: "m", total_layers: 2 }, { model_instance_id: id });
const timing = (id: string): ObservatoryEvent[] =>
    [0, 1].map((layer) => ev("backend.layer.timing", SI, { layer_index: layer, duration_ms: 1.5, model: "m" }, { model_instance_id: id }));
/** A model file that names "m", with no producer instance: the model instance ID, when given, decides. */
const mappedBy = (modelInstanceId?: string): ObservatoryEvent =>
    ev("xray.model.mapped", XRAY, { model: "file-1", model_file: "file-1.gguf", mapping: 1, si_model: "m" }, modelInstanceId === undefined ? {} : { model_instance_id: modelInstanceId });

// A minimal document: just what `h` and `renderLegend` call.
class FakeNode {
    readonly childNodes: FakeNode[] = [];
    className = "";
    private own = "";
    constructor(text = "") {
        this.own = text;
    }
    get textContent(): string {
        return this.childNodes.length === 0 ? this.own : this.childNodes.map((c) => c.textContent).join("");
    }
    set textContent(value: string) {
        this.childNodes.length = 0;
        this.own = value;
    }
    setAttribute(): void {}
    append(...items: (FakeNode | string)[]): void {
        this.childNodes.push(...items.map((i) => (typeof i === "string" ? new FakeNode(i) : i)));
    }
    replaceChildren(...items: (FakeNode | string)[]): void {
        this.childNodes.length = 0;
        this.append(...items);
    }
}

beforeEach(() => {
    vi.stubGlobal("document", { createElement: () => new FakeNode() });
});
afterEach(() => {
    vi.unstubAllGlobals();
});

function legend(model: PipelineModel): FakeNode[] {
    const root = new FakeNode();
    renderLegend(root as unknown as HTMLElement, model);
    return root.childNodes;
}
const runLine = (model: PipelineModel): FakeNode | undefined => legend(model).find((li) => li.textContent.includes("#1, #2"));

describe("the legend's line for run numbers", () => {
    it("three loads of one name: the line is shown, does not say two, and has its own swatch", () => {
        const model = derivePipeline([load("A"), load("B"), load("C"), mappedBy(), ...timing("A"), ...timing("B"), ...timing("C")]);
        expect(inferenceLinkState(model).kind).toBe("linked");
        expect(new Set(layerRunNumbers(model.layers).values())).toEqual(new Set([1, 2, 3]));
        const line = runLine(model);
        expect(line?.textContent).toBe(RUN_LEGEND);
        expect(RUN_LEGEND).not.toMatch(/\btwo\b/i);
        expect((line?.childNodes[0] as FakeNode).className).toBe("swatch i3d-sw i3d-sw-run");
    });

    it("no X-ray in the recording: there is no run line, though the runs are numbered", () => {
        const model = derivePipeline([load("A"), load("B"), ...timing("A"), ...timing("B")]);
        expect(layerRunNumbers(model.layers).size).toBeGreaterThan(0);
        expect(inferenceLinkState(model)).toEqual({ kind: "hidden" });
        expect(runLine(model)).toBeUndefined();
    });

    it("X-ray tied by model instance ID to the instance loaded first: no link, no run line", () => {
        // The listed model is the one loaded last (B); the model file names A.
        const model = derivePipeline([load("A"), load("B"), mappedBy("A"), ...timing("A"), ...timing("B")]);
        expect(layerRunNumbers(model.layers).size).toBeGreaterThan(0);
        expect(inferenceLinkState(model).kind).toBe("none");
        expect(runLine(model)).toBeUndefined();
    });

    it("X-ray tied by model instance ID to the instance loaded last: linked, run line shown", () => {
        const model = derivePipeline([load("A"), load("B"), mappedBy("B"), ...timing("A"), ...timing("B")]);
        expect(inferenceLinkState(model)).toMatchObject({ kind: "linked" });
        expect(runLine(model)?.textContent).toBe(RUN_LEGEND);
    });

    it("one run only: no run line even when linked", () => {
        const model = derivePipeline([load("A"), mappedBy(), ...timing("A")]);
        expect(inferenceLinkState(model).kind).toBe("linked");
        expect(runLine(model)).toBeUndefined();
    });

    /** Loads of `name` under the given model instance IDs, each with timing for two layers. */
    const runsOf = (name: string, ids: string[]): ObservatoryEvent[] => [
        ...ids.map((id) => ev("model.load.completed", SI, { model: name, total_layers: 2 }, { model_instance_id: id })),
        ...ids.flatMap((id) => [0, 1].map((layer) => ev("backend.layer.timing", SI, { layer_index: layer, duration_ms: 1.5, model: name }, { model_instance_id: id }))),
    ];
    const mappedName = (name: string): ObservatoryEvent => ev("xray.model.mapped", XRAY, { model: "file-1", model_file: "file-1.gguf", mapping: 1, si_model: name });

    it("two runs of an unlinked name beside one linked other name: no run line", () => {
        const model = derivePipeline([...runsOf("m", ["A", "B"]), ...runsOf("n", ["C"]), mappedName("n")]);
        expect(inferenceLinkState(model).kind).toBe("linked");
        expect(new Set([...layerRunNumbers(model.layers)].map(([id]) => model.layers.find((l) => l.id === id)!.model))).toEqual(new Set(["m"]));
        expect(new Set(layerRunNumbers(model.layers).values())).toEqual(new Set([1, 2]));
        expect(runLine(model)).toBeUndefined();
    });

    it("two runs of a linked name beside one unlinked other name: the run line is shown", () => {
        const model = derivePipeline([...runsOf("m", ["A", "B"]), ...runsOf("n", ["C"]), mappedName("m")]);
        expect(inferenceLinkState(model).kind).toBe("linked");
        expect(new Set(layerRunNumbers(model.layers).values())).toEqual(new Set([1, 2]));
        expect(runLine(model)?.textContent).toBe(RUN_LEGEND);
    });
});
