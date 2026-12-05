import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { xrayFixtureEvents } from "../../scripts/xray-fixture-events.mjs";
import { buildXray3dView, type Xray3dModel } from "../../src/xray3d/model";
import {
    buildRows,
    canvasNoteText,
    chooseModel,
    cullLabels,
    faultLegendText,
    FAULTING_NOW,
    faultsText,
    faultsTraced,
    FILE_ORDER,
    labelBox,
    memoryNotices,
    modelFacts,
    modelOptionLabels,
    naturalCompare,
    nextSort,
    NOT_REPORTED,
    NOT_TRACED,
    residentText,
    rowFacts,
    sortRows,
    summaryText,
    TABLE_SCROLL_CUE,
    tableCountText,
    toneCounts,
    UNMAPPED_NOTE,
    UNTRACED_SUMMARY,
    UNTRACED_TEXT,
    XRAY3D_HINT,
    type MemoryRow,
    type ProjectedLabel,
    type SortKey,
} from "../../src/xray3d/readout";
import { FAULT_TOKEN } from "../../src/xray3d/tones";
import { modelShortLabels, showModels, shownSummary } from "../../src/xray3d/showAll";
import { GIB, KIB, layersModel, MIB, tensor, tensorModel } from "./support";

const read = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");

describe("All models label wiring", () => {
    it("computes the listed models' names once and shares that map with the rows and words", () => {
        // The panel owns the map across render() and words(), so this checks that wiring without a DOM stand-in.
        const source = read("../../src/xray3d/xray3dPanel.ts").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
        expect(source.match(/\bmodelShortLabels\s*\(/g)).toHaveLength(1);
        const render = source.slice(source.indexOf("private render(): void {"), source.indexOf("private scaleOf("));
        const assignment = /this\.(\w+)\s*=\s*modelShortLabels\(view\.models\);/.exec(render);
        expect(assignment, "render computes the map for the current listed models").not.toBeNull();
        const shared = `this.${assignment![1]!}`;
        expect(render).toContain(`showModels(this.inView, ${shared}, this.colourChosen)`);
        const words = source.slice(source.indexOf("private words(): ShownWords {"), source.indexOf("private renderNotices(): void {"));
        expect(words).toContain(`labels: ${shared},`);
    });
});

describe("XRAY3D_HINT", () => {
    it("is the flat Memory panel's hint, word for word", () => {
        const source = read("../../src/xray/panel.ts");
        const m = /const HINT = "([^"]+)";/.exec(source);
        expect(m, "HINT constant in src/xray/panel.ts").not.toBeNull();
        expect(XRAY3D_HINT).toBe(m![1]);
        expect(XRAY3D_HINT.length).toBeGreaterThan(40);
    });
});

describe("buildRows", () => {
    it("gives no rows for no model, an unmapped model or a model without samples", () => {
        expect(buildRows(null)).toEqual([]);
        expect(buildRows(tensorModel([tensor("a", 0, "attn", MIB)], { unmapped: true }))).toEqual([]);
        expect(buildRows(tensorModel([], { mode: "none" }))).toEqual([]);
    });

    it("tensors mode: one row per tensor in file order, carrying what the events carry", () => {
        const model = tensorModel([
            tensor("token_embd.weight", -1, "embd", 100 * MIB, { ratio: 0.4, type: "Q6_K" }),
            tensor("blk.3.attn_q.weight", 3, "attn", 8 * MIB, { ratio: 0, evidenceId: "ev:change" }),
        ]);
        const rows = buildRows(model);
        expect(rows).toEqual([
            {
                index: 0,
                id: "token_embd.weight",
                name: "token_embd.weight",
                layer: -1,
                layerText: "—",
                group: "embd",
                type: "Q6_K",
                bytes: 100 * MIB,
                ratio: 0.4,
                faults: null,
                faultBytes: null,
                faultedNow: false,
                lastChangeNs: null,
                evidenceId: "ev:token_embd.weight",
            },
            {
                index: 1,
                id: "blk.3.attn_q.weight",
                name: "blk.3.attn_q.weight",
                layer: 3,
                layerText: "3",
                group: "attn",
                type: "Q4_K",
                bytes: 8 * MIB,
                ratio: 0,
                faults: null,
                faultBytes: null,
                faultedNow: false,
                lastChangeNs: null,
                evidenceId: "ev:change",
            },
        ]);
    });

    it("hard faults: a total the events do not carry stays null (not traced), a traced 0 stays 0", () => {
        // Tracing off: the table rows carry no totals.
        const quiet = tensorModel([tensor("a", 0, "attn", MIB), tensor("b", 0, "attn", MIB)]);
        expect(faultsTraced(quiet)).toBe(false);
        expect(buildRows(quiet).map((r) => [r.faults, r.faultBytes])).toEqual([
            [null, null],
            [null, null],
        ]);

        // Tracing on and nothing faulted: zeros, which are not "unknown".
        const zero = { faultsTotal: 0, faultBytesTotal: 0 };
        const traced = tensorModel([tensor("a", 0, "attn", MIB, zero), tensor("b", 0, "attn", MIB, zero)]);
        expect(faultsTraced(traced)).toBe(true);
        expect(buildRows(traced).map((r) => [r.faults, r.faultBytes])).toEqual([
            [0, 0],
            [0, 0],
        ]);

        // The per-layer totals alone do not turn an unknown tensor total into 0.
        const layersOnly = tensorModel([tensor("a", 0, "attn", MIB)], { faultLayers: [0] });
        expect(faultsTraced(layersOnly)).toBe(true);
        expect(buildRows(layersOnly).map((r) => r.faults)).toEqual([null]);

        // Rows without totals, then a fault entry for one tensor: that one is known, the other is not.
        const mixed = tensorModel([tensor("a", 0, "attn", MIB, { faultsTotal: 12, faultBytesTotal: 768 * KIB, faultedNow: true }), tensor("b", 0, "attn", MIB)]);
        expect(faultsTraced(mixed)).toBe(true);
        expect(buildRows(mixed).map((r) => [r.faults, r.faultBytes, r.faultedNow])).toEqual([
            [12, 768 * KIB, true],
            [null, null, false],
        ]);
    });

    it("the fixture with tracing off: every row's hard faults are unknown; with tracing on, every row has a number", () => {
        const off = buildXray3dView(xrayFixtureEvents({ hardFaultTracing: false })).models[0]!;
        expect(off.mode).toBe("tensors");
        expect(faultsTraced(off)).toBe(false);
        expect(off.hardFaultTracing).toBeNull();
        const rows = buildRows(off);
        expect(rows).toHaveLength(111);
        expect(rows.every((r) => r.faults === null && r.faultBytes === null && !r.faultedNow)).toBe(true);
        expect(new Set(rows.map(faultsText))).toEqual(new Set(["not traced"]));
        // The summary states the fact; how to turn tracing on is the legend's sentence, said once.
        expect(summaryText(off, rows, true)).toContain(" Hard faults are not traced. The table below lists every tensor.");
        expect(summaryText(off, rows, true)).not.toContain("--hard-faults");

        const on = buildXray3dView(xrayFixtureEvents()).models[0]!;
        expect(faultsTraced(on)).toBe(true);
        expect(buildRows(on).every((r) => typeof r.faults === "number" && typeof r.faultBytes === "number")).toBe(true);
        expect(summaryText(on, buildRows(on), true)).toContain("0 tensors faulted since X-ray's latest sample.");
    });

    it("layers mode: one row per layer slot, without sizes, opening the model's newest event", () => {
        const rows = buildRows(layersModel([1, 0.5, 0], { latestEventId: "ev:sample", faultLayers: [4, 0] }));
        expect(rows.map((r) => r.id)).toEqual(["layer-slot:0", "layer-slot:1", "layer-slot:2"]);
        expect(rows.map((r) => r.name)).toEqual(["layer 0", "layer 1", "layer 2"]);
        expect(rows.map((r) => r.ratio)).toEqual([1, 0.5, 0]);
        // A slot the fault report does not reach has no total: unknown ("not reported"), never a made-up 0.
        expect(rows.map((r) => r.faults)).toEqual([4, 0, null]);
        expect(rows.map((r) => r.faultsUnreported)).toEqual([undefined, undefined, true]);
        expect(rows.map(faultsText)).toEqual(["4", "0", "not reported"]);
        expect(rowFacts(rows[2]!)).toEqual(["resident 0% (cold, not resident)", "hard faults not reported"]);
        // It sorts with the unknowns: last in both directions.
        expect(sortRows(rows, { key: "faults", dir: "desc" }).map((r) => r.index)).toEqual([0, 1, 2]);
        expect(sortRows(rows, { key: "faults", dir: "asc" }).map((r) => r.index)).toEqual([1, 0, 2]);
        for (const r of rows) {
            expect(r.bytes).toBeNull();
            expect(r.faultBytes).toBeNull();
            expect(r.group).toBe("");
            expect(r.type).toBe("");
            expect(r.faultedNow).toBe(false);
            expect(r.evidenceId).toBe("ev:sample");
        }
        // Without per-layer totals at all (tracing off) the cells are "not traced", and none is marked unreported.
        const untraced = buildRows(layersModel([1, 1]));
        expect(untraced.map((r) => r.faults)).toEqual([null, null]);
        expect(untraced.some((r) => "faultsUnreported" in r)).toBe(false);
        expect(untraced.map(faultsText)).toEqual(["not traced", "not traced"]);
    });

    it("layers mode with bucketed slots names the range of layers in each slot", () => {
        const rows = buildRows(layersModel([1, 1, 1, 1], { layerBucket: 2, layerCount: 7 }));
        expect(rows.map((r) => r.name)).toEqual(["layers 0-1", "layers 2-3", "layers 4-5", "layer 6"]);
        expect(rows.map((r) => r.layerText)).toEqual(["0-1", "2-3", "4-5", "6"]);
        expect(rows.map((r) => r.layer)).toEqual([0, 2, 4, 6]);
    });

    it("the fixture: 111 rows whose evidence events are all in the view", () => {
        const view = buildXray3dView(xrayFixtureEvents());
        const rows = buildRows(view.models[0]!);
        expect(rows).toHaveLength(111);
        expect(new Set(rows.map((r) => r.id)).size).toBe(111);
        for (const r of rows) {
            expect(view.events.has(r.evidenceId), r.name).toBe(true);
        }
    });
});

function row(index: number, extra: Partial<MemoryRow>): MemoryRow {
    return {
        index,
        id: `t${index}`,
        name: `t${index}`,
        layer: 0,
        layerText: "0",
        group: "attn",
        type: "Q4_K",
        bytes: MIB,
        ratio: 1,
        faults: 0,
        faultBytes: 0,
        faultedNow: false,
        lastChangeNs: null,
        evidenceId: "",
        ...extra,
    };
}

describe("sorting the table", () => {
    it("the first click on a column sorts text upwards, sizes and faults largest first, residency coldest first", () => {
        const first = (key: SortKey) => nextSort(FILE_ORDER, key).dir;
        expect((["name", "layer", "group", "type"] as const).map(first)).toEqual(["asc", "asc", "asc", "asc"]);
        expect((["bytes", "faults"] as const).map(first)).toEqual(["desc", "desc"]);
        expect(first("ratio")).toBe("asc");
    });

    it("a second click on the same column turns it round; another column starts at its own first direction", () => {
        const a = nextSort(FILE_ORDER, "bytes");
        const b = nextSort(a, "bytes");
        const c = nextSort(b, "bytes");
        expect([a, b, c]).toEqual([
            { key: "bytes", dir: "desc" },
            { key: "bytes", dir: "asc" },
            { key: "bytes", dir: "desc" },
        ]);
        expect(nextSort(b, "name")).toEqual({ key: "name", dir: "asc" });
        expect(FILE_ORDER).toEqual({ key: "file", dir: "asc" });
    });

    it("compares names with their numbers as numbers", () => {
        const names = ["blk.10.attn_q.weight", "blk.2.attn_q.weight", "blk.2.attn_k.weight", "output.weight", "blk.1.ffn_up.weight", "blk.02.x"];
        expect([...names].sort(naturalCompare)).toEqual([
            "blk.1.ffn_up.weight",
            "blk.2.attn_k.weight",
            "blk.2.attn_q.weight",
            "blk.02.x",
            "blk.10.attn_q.weight",
            "output.weight",
        ]);
        expect(naturalCompare("a", "a")).toBe(0);
        expect(naturalCompare("a", "a1")).toBeLessThan(0);
        expect(naturalCompare("a2", "a10")).toBeLessThan(0);
        expect(naturalCompare("b", "a10")).toBeGreaterThan(0);
    });

    it("sorts a copy and leaves the rows it was given alone", () => {
        const rows = [row(0, { name: "b" }), row(1, { name: "a" })];
        const sorted = sortRows(rows, { key: "name", dir: "asc" });
        expect(sorted.map((r) => r.name)).toEqual(["a", "b"]);
        expect(rows.map((r) => r.name)).toEqual(["b", "a"]);
        expect(sorted).not.toBe(rows);
    });

    it("file order is the tensors' own order, in either direction", () => {
        const rows = [row(2, {}), row(0, {}), row(1, {})];
        expect(sortRows(rows, FILE_ORDER).map((r) => r.index)).toEqual([0, 1, 2]);
        expect(sortRows(rows, { key: "file", dir: "desc" }).map((r) => r.index)).toEqual([2, 1, 0]);
    });

    it("ties keep file order in both directions", () => {
        const rows = [row(0, { bytes: 5 }), row(1, { bytes: 9 }), row(2, { bytes: 5 }), row(3, { bytes: 9 })];
        expect(sortRows(rows, { key: "bytes", dir: "desc" }).map((r) => r.index)).toEqual([1, 3, 0, 2]);
        expect(sortRows(rows, { key: "bytes", dir: "asc" }).map((r) => r.index)).toEqual([0, 2, 1, 3]);
    });

    it("rows without a value sort last in both directions, in file order among themselves", () => {
        // Not traced (null) is not 0: it is never mixed in with the zeros.
        const rows = [row(0, { faults: null }), row(1, { faults: 3 }), row(2, { faults: 0 }), row(3, { faults: null }), row(4, { faults: 0 })];
        expect(sortRows(rows, { key: "faults", dir: "desc" }).map((r) => r.index)).toEqual([1, 2, 4, 0, 3]);
        expect(sortRows(rows, { key: "faults", dir: "asc" }).map((r) => r.index)).toEqual([2, 4, 1, 0, 3]);
        const unknown = [row(0, { faults: null }), row(1, { faults: null }), row(2, { faults: null })];
        expect(sortRows(unknown, { key: "faults", dir: "desc" }).map((r) => r.index)).toEqual([0, 1, 2]);
        expect(sortRows(unknown, { key: "faults", dir: "asc" }).map((r) => r.index)).toEqual([0, 1, 2]);
        const sizes = [row(0, { bytes: null }), row(1, { bytes: 7 })];
        expect(sortRows(sizes, { key: "bytes", dir: "asc" }).map((r) => r.index)).toEqual([1, 0]);
    });

    it("sorts by layer, group, type and resident share", () => {
        const rows = [
            row(0, { layer: 2, group: "ffn", type: "Q6_K", ratio: 0.9 }),
            row(1, { layer: -1, group: "embd", type: "F32", ratio: 0 }),
            row(2, { layer: 10, group: "attn", type: "Q4_K", ratio: 0.3 }),
        ];
        expect(sortRows(rows, { key: "layer", dir: "asc" }).map((r) => r.index)).toEqual([1, 0, 2]);
        expect(sortRows(rows, { key: "layer", dir: "desc" }).map((r) => r.index)).toEqual([2, 0, 1]);
        expect(sortRows(rows, { key: "group", dir: "asc" }).map((r) => r.group)).toEqual(["attn", "embd", "ffn"]);
        expect(sortRows(rows, { key: "type", dir: "asc" }).map((r) => r.type)).toEqual(["F32", "Q4_K", "Q6_K"]);
        expect(sortRows(rows, { key: "ratio", dir: "asc" }).map((r) => r.ratio)).toEqual([0, 0.3, 0.9]);
        expect(sortRows(rows, { key: "ratio", dir: "desc" }).map((r) => r.ratio)).toEqual([0.9, 0.3, 0]);
    });
});

describe("which model is shown", () => {
    const a = tensorModel([], { key: "xr-1|a.gguf", instance: "xr-1", modelFile: "a.gguf", node: "pc" });
    const b = tensorModel([], { key: "xr-2|b.gguf", instance: "xr-2", modelFile: "b.gguf", node: "node1" });

    it("defaults to the first model and keeps the user's pick while that model exists", () => {
        expect(chooseModel([], null)).toBeNull();
        expect(chooseModel([], "xr-1|a.gguf")).toBeNull();
        expect(chooseModel([a, b], null)).toBe(a);
        expect(chooseModel([a, b], "xr-2|b.gguf")).toBe(b);
        // The order of the models changes with every sample; the pick does not follow it.
        expect(chooseModel([b, a], "xr-2|b.gguf")).toBe(b);
        expect(chooseModel([a], "xr-2|b.gguf")).toBe(a);
    });

    it("names each model by file and node, adds the producer only where two would read the same, and marks an unmapped one", () => {
        expect(modelOptionLabels([a, b])).toEqual(["a.gguf · pc", "b.gguf · node1"]);
        const twin = { ...a, key: "xr-9|a.gguf", instance: "xr-9" };
        expect(modelOptionLabels([a, twin, b])).toEqual(["a.gguf · pc · xr-1", "a.gguf · pc · xr-9", "b.gguf · node1"]);
        expect(modelOptionLabels([{ ...a, unmapped: true }, b])).toEqual(["a.gguf · pc (unmapped)", "b.gguf · node1"]);
    });

    it("two mappings of one producer with the same name read ' · mapping N' in the picker and the summary; a single model never does", () => {
        const one = tensorModel([], { key: "xr-1#1", instance: "xr-1", model: "a", modelFile: "a.gguf", node: "pc", mapping: 1 });
        const two = { ...one, key: "xr-1#2", mapping: 2 };
        expect(modelOptionLabels([one])).toEqual(["a.gguf · pc"]);
        expect(modelOptionLabels([one, two, b])).toEqual(["a.gguf · mapping 1 · pc", "a.gguf · mapping 2 · pc", "b.gguf · node1"]);
        expect(modelOptionLabels([one, { ...two, unmapped: true }])).toEqual(["a.gguf · mapping 1 · pc", "a.gguf · mapping 2 · pc (unmapped)"]);
        // Another file of the same producer needs no number.
        expect(modelOptionLabels([one, { ...two, model: "c", modelFile: "c.gguf" }])).toEqual(["a.gguf · pc", "c.gguf · pc"]);
        expect(summaryText(one, [], false, " · mapping 1")).toContain("a.gguf · mapping 1 on pc: ");
        expect(summaryText(one, [], false)).toContain("a.gguf on pc: ");
    });
});

describe("the words of the view", () => {
    it("counts rows per tone, coldest first", () => {
        const rows = [0, 0, 0.1, 0.25, 0.3, 0.5, 0.9, 1, 1].map((ratio, i) => row(i, { ratio }));
        expect(toneCounts(rows)).toEqual([2, 1, 2, 1, 3]);
        expect(toneCounts([])).toEqual([0, 0, 0, 0, 0]);
    });

    it("words the resident share, or nothing before the first residency sample", () => {
        expect(residentText(tensorModel([], { totalBytes: 4 * GIB, residentBytes: 3 * GIB, residentRatio: 0.75 }))).toBe("resident 3.0 GiB of 4.0 GiB (75%)");
        expect(residentText(tensorModel([], { totalBytes: 0 }))).toBeNull();
    });

    it("lists the facts beside the model name, only the ones the events carry", () => {
        const model = tensorModel([tensor("a", 0, "attn", 2 * GIB, { ratio: 0.5 }), tensor("b", 1, "attn", 2 * GIB, { ratio: 0.5 })], {
            siModel: "llama3",
            hardFaultTracing: "on",
        });
        expect(modelFacts(model)).toEqual(["llama", "2 layers", "2 tensors", "SI model llama3", "resident 2.0 GiB of 4.0 GiB (50%)", "hard-fault tracing on"]);
        expect(modelFacts(tensorModel([tensor("a", 0, "attn", MIB)], { architecture: null }))).toEqual(["1 layer", "1 tensor", "resident 1.0 MiB of 1.0 MiB (100%)"]);
        // Layers mode has no tensor count; an unmapped model has no resident share.
        expect(modelFacts(layersModel([1, 1]))).toEqual(["llama", "2 layers", "resident 2.0 GiB of 4.0 GiB (50%)"]);
        expect(modelFacts(layersModel([1, 1], { unmapped: true }))).toEqual(["llama", "2 layers"]);
    });

    it.each([
        ["weights · host · q4.gguf", "host"],
        ["weights · east · rack · q4.gguf", "east · rack"],
        ["m.gguf · host", "host"],
        ["m.gguf · host-b", "host"],
    ])("keeps the node location for the file name %s", (modelFile, node) => {
        const model = tensorModel([], { modelFile, node });
        expect(summaryText(model, [], false)).toBe(`${modelFile} on ${node}: nothing to draw at the replay cursor. No residency sample at the replay cursor yet.`);
        expect(summaryText(model, [], false, " · mapping 1")).toBe(`${modelFile} · mapping 1 on ${node}: nothing to draw at the replay cursor. No residency sample at the replay cursor yet.`);
        const shown = showModels([model], modelShortLabels([model]), "resident").shown;
        expect(shownSummary(shown, () => false)).toContain(`${modelFile} on ${node}: nothing to show at the replay cursor.`);
    });

    it("keeps the node once when modelShortLabels adds it to a twin's label", () => {
        const models = [tensorModel([], { key: "xr-a|m.gguf", instance: "xr-a", node: "host" }), tensorModel([], { key: "xr-b|m.gguf", instance: "xr-b", node: "east · rack" })];
        const labels = modelShortLabels(models);
        expect([...labels.values()]).toEqual(["m.gguf · host", "m.gguf · east · rack"]);
        const shown = showModels(models, labels, "resident").shown;
        const summary = shownSummary(shown, () => false);
        for (const model of models) {
            expect(summary).toContain(`m.gguf · ${model.node}: nothing to show at the replay cursor.`);
            expect(summary).not.toContain(`m.gguf · ${model.node} on ${model.node}`);
        }
    });

    it("summary, tensors mode: the model, the tensor count, the resident share and the spread over the tones", () => {
        const model = tensorModel(
            [tensor("a", 0, "attn", GIB, { ratio: 1 }), tensor("b", 0, "ffn", GIB, { ratio: 0 }), tensor("c", 1, "attn", GIB, { ratio: 0.6 }), tensor("d", 1, "ffn", GIB, { ratio: 0.1 })],
            { modelFile: "big.gguf", node: "pc" },
        );
        const text = summaryText(model, buildRows(model), false);
        expect(text).toBe(
            "big.gguf on pc: 4 tensors in 2 layers. X-ray's last sample: resident 1.7 GiB of 4.0 GiB (43%). " +
                "Resident share by tensor: 1 cold, 1 under 25%, 0 at 25% to under 50%, 1 at 50% to under 90%, 1 at 90% or more. " +
                "Hard faults are not traced. The table below lists every tensor.",
        );
    });

    it("summary: says synthetic when the data is, and counts the tensors that faulted since X-ray's latest sample", () => {
        const model = tensorModel([tensor("a", 0, "attn", GIB, { faultsTotal: 3, faultedNow: true }), tensor("b", 0, "attn", GIB)]);
        const text = summaryText(model, buildRows(model), true);
        expect(text.startsWith("m.gguf on host (synthetic data): 2 tensors in 1 layer.")).toBe(true);
        // Singular for one tensor, plural for none and for several.
        expect(text).toContain(" 1 tensor faulted since X-ray's latest sample. ");
        expect(summaryText(model, buildRows(model), false)).not.toContain("synthetic");
        const two = tensorModel([tensor("a", 0, "attn", GIB, { faultsTotal: 3, faultedNow: true }), tensor("b", 0, "attn", GIB, { faultsTotal: 1, faultedNow: true })]);
        expect(summaryText(two, buildRows(two), false)).toContain(" 2 tensors faulted since X-ray's latest sample. ");
        const none = tensorModel([tensor("a", 0, "attn", GIB, { faultsTotal: 3 })]);
        expect(summaryText(none, buildRows(none), false)).toContain(" 0 tensors faulted since X-ray's latest sample. ");
    });

    it("no text of the view says \"the cursor's tick\"", () => {
        const model = tensorModel([tensor("a", 0, "attn", GIB, { faultsTotal: 3, faultedNow: true }), tensor("b", 0, "attn", GIB)]);
        const rows = buildRows(model);
        const texts = [summaryText(model, rows, true), ...rows.flatMap((r) => rowFacts(r)), faultLegendText(false), faultLegendText(true), UNTRACED_TEXT, FAULTING_NOW];
        for (const t of texts) expect(t).not.toMatch(/tick/i);
        for (const file of ["xray3dPanel.ts", "tensorTable.ts", "readout.ts"]) {
            // Outside comments: no string of these modules names a tick.
            const code = read(`../../src/xray3d/${file}`).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
            expect(code, file).not.toMatch(/tick/i);
        }
    });

    it("the legend names the pin's shape and what it means, and the flash only while it is shown", () => {
        expect(faultLegendText(false)).toBe("Pin above a block: hard page faults since X-ray's latest sample at the cursor; the block also flashes");
        expect(faultLegendText(true)).toBe("Pin above a block: hard page faults since X-ray's latest sample at the cursor");
        expect(UNTRACED_TEXT).toBe("Hard faults: not traced. Start sonder-xray elevated with --hard-faults to mark faulting blocks.");
        expect(UNTRACED_SUMMARY).toBe("Hard faults are not traced.");
        expect(FAULTING_NOW).toBe("faulting now");
    });

    it("summary, layers mode: per-layer residency only", () => {
        const model = layersModel([1, 0, 0.3]);
        expect(summaryText(model, buildRows(model), false)).toBe(
            "m.gguf on host: per-layer residency only, 3 layer cells. X-ray's last sample: resident 2.0 GiB of 4.0 GiB (50%). " +
                "Resident share by cell: 1 cold, 0 under 25%, 1 at 25% to under 50%, 0 at 50% to under 90%, 1 at 90% or more. The table below lists every cell.",
        );
    });

    it("summary: an unmapped model is not described as resident, and an empty one says there is nothing to draw", () => {
        const unmapped = layersModel([1, 1], { unmapped: true });
        const text = summaryText(unmapped, buildRows(unmapped), false);
        // Nothing is drawn for it at all, so the sentence does not speak of what is "drawn as resident".
        expect(text).toBe("m.gguf on host: unmapped at the replay cursor, so no tensors are drawn.");
        expect(summaryText(unmapped, buildRows(unmapped), true, " · mapping 2")).toBe("m.gguf · mapping 2 on host (synthetic data): unmapped at the replay cursor, so no tensors are drawn.");
        expect(text).not.toMatch(/\d+%/);
        const empty = tensorModel([], { mode: "none", totalBytes: 0 });
        expect(summaryText(empty, buildRows(empty), false)).toBe("m.gguf on host: nothing to draw at the replay cursor. No residency sample at the replay cursor yet.");
    });

    it("words hard faults: a count, a count with bytes, not traced, or not reported", () => {
        expect(NOT_TRACED).toBe("not traced");
        expect(NOT_REPORTED).toBe("not reported");
        expect(faultsText({ faults: null, faultBytes: null, faultsUnreported: true })).toBe("not reported");
        // A number always wins over the mark.
        expect(faultsText({ faults: 2, faultBytes: null, faultsUnreported: true })).toBe("2");
        expect(faultsText({ faults: null, faultBytes: null })).toBe("not traced");
        expect(faultsText({ faults: 0, faultBytes: 0 })).toBe("0");
        expect(faultsText({ faults: 12, faultBytes: 768 * KIB })).toBe("12 (768.0 KiB)");
        expect(faultsText({ faults: 4, faultBytes: null })).toBe("4");
    });

    it("hover and selection lines: type, bytes, place, resident share in words, faults", () => {
        expect(rowFacts(row(0, { type: "Q4_K", bytes: 8 * MIB, layer: 3, group: "attn", ratio: 0.52, faults: 12, faultBytes: 768 * KIB, faultedNow: true }))).toEqual([
            "Q4_K · 8.0 MiB · layer 3 · group attn",
            "resident 52% (50% to under 90% resident)",
            "hard faults 12 (768.0 KiB) · faulting now",
        ]);
        expect(rowFacts(row(0, { type: "F32", bytes: 16 * KIB, layer: -1, group: "norm", ratio: 0, faults: null, faultBytes: null }))).toEqual([
            "F32 · 16.0 KiB · outside the layers · group norm",
            "resident 0% (cold, not resident)",
            "hard faults not traced",
        ]);
        // The number never contradicts the words beside it: just under a threshold it is rounded down, not up.
        const resident = (ratio: number): string => rowFacts(row(0, { ratio }))[1]!;
        expect(resident(0.896)).toBe("resident 89% (50% to under 90% resident)");
        expect(resident(0.8999)).toBe("resident 89% (50% to under 90% resident)");
        expect(resident(0.9)).toBe("resident 90% (90% or more resident)");
        expect(resident(0.4999)).toBe("resident 49% (25% to under 50% resident)");
        expect(resident(0.2499)).toBe("resident 24% (under 25% resident)");
        expect(resident(0.25)).toBe("resident 25% (25% to under 50% resident)");
        expect(resident(0.004)).toBe("resident <1% (under 25% resident)");
        expect(resident(0.001)).toBe("resident 0% (cold, not resident)");
        expect(resident(0.999)).toBe("resident 99% (90% or more resident)");
        expect(resident(1)).toBe("resident 100% (90% or more resident)");
        // A layer cell (layers mode) has no type, size or group to state.
        expect(rowFacts(row(0, { type: "", bytes: null, group: "", ratio: 1, faults: 0, faultBytes: null }))).toEqual(["resident 100% (90% or more resident)", "hard faults 0"]);
    });
});

function label(id: string, kind: ProjectedLabel["kind"], x: number, y: number, text = "label", visible = true): ProjectedLabel {
    return { id, text, kind, x, y, visible };
}

describe("scene labels that fit", () => {
    it("a label's box hangs off its anchor by kind", () => {
        // "label": 5 characters, estimated 45 px wide and 16 px high; a row label (mono, no padding) 35.5 px.
        expect(labelBox(label("r", "row", 100, 100))).toEqual({ left: 64.5, top: 92, width: 35.5, height: 16 });
        expect(labelBox(label("c", "cap", 100, 100))).toEqual({ left: 77.5, top: 100, width: 45, height: 16 });
        expect(labelBox(label("l", "layer", 100, 100))).toEqual({ left: 77.5, top: 100, width: 45, height: 16 });
        expect(labelBox(label("g", "gpu", 100, 100))).toEqual({ left: 77.5, top: 84, width: 45, height: 16 });
    });

    it("keeps labels in priority order and drops the later one of two that touch", () => {
        const kept = cullLabels([label("a", "layer", 100, 100), label("b", "layer", 120, 100), label("c", "layer", 200, 100), label("d", "layer", 100, 130)], 400, 300);
        expect(kept.map((l) => l.id)).toEqual(["a", "c", "d"]);
    });

    it("a cap label listed before a row label keeps its place where the two touch", () => {
        // The layout lists caps first (tests/xray3d/layout.test.ts): the row label that would lie on the cap's is dropped.
        const kept = cullLabels([label("cap:embd", "cap", 100, 100, "embeddings"), label("row:attn", "row", 110, 104, "attn"), label("row:ffn", "row", 110, 160, "ffn")], 400, 300);
        expect(kept.map((l) => l.id)).toEqual(["cap:embd", "row:ffn"]);
    });

    it("a label that does not fit at its anchor is tried at its other anchors, in order, before it is dropped", () => {
        const cap = label("cap:embd", "cap", 100, 100, "embeddings");
        const moving = (alt: ProjectedLabel["alt"]): ProjectedLabel => ({ ...label("row:attn", "row", 110, 104, "attn"), alt });
        // The first other anchor is free: the label goes there, and the copy returned says where.
        const first = cullLabels([cap, moving([{ x: 110, y: 80, visible: true }, { x: 110, y: 140, visible: true }])], 400, 300);
        expect(first.map((l) => [l.id, l.x, l.y])).toEqual([
            ["cap:embd", 100, 100],
            ["row:attn", 110, 80],
        ]);
        // The first is taken too (it touches the cap label), the second is free.
        const second = cullLabels([cap, moving([{ x: 110, y: 96, visible: true }, { x: 110, y: 140, visible: true }])], 400, 300);
        expect(second.map((l) => [l.id, l.x, l.y])).toEqual([
            ["cap:embd", 100, 100],
            ["row:attn", 110, 140],
        ]);
        // None is free, behind the camera or outside the canvas: dropped.
        const none = cullLabels([cap, moving([{ x: 110, y: 96, visible: true }, { x: 110, y: 80, visible: false }, { x: 10, y: 80, visible: true }])], 400, 300);
        expect(none.map((l) => l.id)).toEqual(["cap:embd"]);
        // A label that fits at its own anchor stays there, whatever else it could use.
        const free = moving([{ x: 110, y: 80, visible: true }]);
        const alone = cullLabels([{ ...free, y: 200 }], 400, 300);
        expect(alone.map((l) => [l.x, l.y])).toEqual([[110, 200]]);
        // A label that is not visible at its own anchor can still be placed at another.
        expect(cullLabels([{ ...free, visible: false }], 400, 300).map((l) => [l.x, l.y])).toEqual([[110, 80]]);
    });

    it("drops labels behind the camera, empty labels and labels outside the canvas", () => {
        const kept = cullLabels(
            [
                label("hidden", "layer", 100, 100, "label", false),
                label("empty", "layer", 100, 150, ""),
                label("left", "row", 20, 100),
                label("below", "layer", 200, 295),
                label("above", "gpu", 200, 10),
                label("far", "layer", 900, 100),
                label("ok", "layer", 300, 200),
            ],
            400,
            300,
        );
        expect(kept.map((l) => l.id)).toEqual(["ok"]);
    });

    it("moves a cap or GPU label in from the left or right edge instead of dropping it", () => {
        const kept = cullLabels([label("gpu", "gpu", 390, 100, "Synthetic GPU"), label("cap", "cap", 5, 200, "embeddings")], 400, 300);
        expect(kept.map((l) => l.id)).toEqual(["gpu", "cap"]);
        for (const l of kept) {
            const box = labelBox(l);
            expect(box.left).toBeGreaterThanOrEqual(0);
            expect(box.left + box.width).toBeLessThanOrEqual(400);
        }
        // Only x moves, and only as far as needed.
        expect(labelBox(kept[0]!).left + labelBox(kept[0]!).width).toBe(400);
        expect(labelBox(kept[1]!).left).toBe(0);
        expect(kept.map((l) => l.y)).toEqual([100, 200]);
    });

    it("does not move a label whose anchor is outside the canvas, a layer label or one wider than the canvas", () => {
        expect(cullLabels([label("gpu", "gpu", 430, 100, "Synthetic GPU")], 400, 300)).toEqual([]);
        expect(cullLabels([label("layer", "layer", 395, 100, "L10")], 400, 300)).toEqual([]);
        expect(cullLabels([label("gpu", "gpu", 30, 100, "A name far too long for a canvas this narrow")], 60, 300)).toEqual([]);
    });

    it("returns the label it was given when nothing has to move", () => {
        const one = label("gpu", "gpu", 200, 100, "Synthetic GPU");
        expect(cullLabels([one], 400, 300)[0]).toBe(one);
    });
});

describe("the table's count line and the note in the canvas", () => {
    it("count line: the rows, the file order, and the scroll cue only while the tensor table overflows sideways", () => {
        expect(TABLE_SCROLL_CUE).toBe(" · scroll sideways for layer, group and type");
        expect(tableCountText(111, "tensors", false, false)).toBe("111 tensors · file order");
        expect(tableCountText(111, "tensors", false, true)).toBe("111 tensors · file order · scroll sideways for layer, group and type");
        expect(tableCountText(111, "tensors", true, true)).toBe("111 tensors · scroll sideways for layer, group and type");
        expect(tableCountText(111, "tensors", true, false)).toBe("111 tensors");
        expect(tableCountText(1, "tensors", true, false)).toBe("1 tensor");
        // The three columns of layers mode are not the ones the cue names.
        expect(tableCountText(12, "layers", false, true)).toBe("12 layer cells · file order");
        expect(tableCountText(1, "layers", true, true)).toBe("1 layer cell");
        // No rows, no line.
        for (const mode of ["tensors", "layers"] as const) expect(tableCountText(0, mode, false, true)).toBe("");
    });

    it("canvas note: an unmapped model with no block drawn says so, with or without a GPU column beside it", () => {
        expect(UNMAPPED_NOTE).toBe("Model file unmapped: no tensors to draw.");
        const note = (scene: Partial<Parameters<typeof canvasNoteText>[0]>): string => canvasNoteText({ contextLost: false, blocks: 0, gpu: 0, unmapped: false, ...scene });
        expect(note({ unmapped: true, gpu: 1 })).toBe(UNMAPPED_NOTE);
        expect(note({ unmapped: true, gpu: 0 })).toBe(UNMAPPED_NOTE);
        // Blocks are drawn: nothing to say.
        expect(note({ blocks: 111, gpu: 1 })).toBe("");
        expect(note({ blocks: 111, unmapped: true })).toBe("");
        // A mapped model with nothing drawn: only when there is no GPU column either.
        expect(note({})).toBe("Nothing to draw at the replay cursor.");
        expect(note({ gpu: 1 })).toBe("");
        // A lost context comes first.
        for (const scene of [{}, { unmapped: true }, { blocks: 3 }]) expect(note({ ...scene, contextLost: true })).toContain("The 3D context was lost.");
    });
});

describe("memoryNotices: what is missing at the cursor, in the words of the view", () => {
    const lead = (list: ReturnType<typeof memoryNotices>): string[] => list.map((n) => `${n.id}: ${n.strong}${n.text}`);
    const layers = (extra: Partial<Xray3dModel>): Xray3dModel => layersModel([1, 0.5], extra);

    it("a complete table has no notice", () => {
        expect(memoryNotices(tensorModel([tensor("a", 0, "attn", MIB)]), true)).toEqual([]);
    });

    it("older producer: per-tensor detail needs Sonder X-ray 0.2.0 or newer", () => {
        expect(lead(memoryNotices(layers({ tableState: "unsupported" }), true))).toEqual([
            "layers: Per-tensor detail needs Sonder X-ray 0.2.0 or newer. This session carries per-layer residency only: one slab per layer.",
        ]);
        expect(memoryNotices(layers({ tableState: "unsupported", layerBucket: 4 }), true)[0]!.text).toBe("This session carries per-layer residency only: one slab per layer cell (4 layers each).");
    });

    it("0.2.0 or newer, no table in view yet: waiting for the tensor list, and never the older-producer line", () => {
        const list = memoryNotices(layers({ tableState: "awaited" }), true);
        expect(lead(list)).toEqual(["table-waiting: Waiting for X-ray's tensor list. Per-layer residency is shown until it arrives (X-ray repeats the list every 60 s by default)."]);
        expect(list[0]!.strong).toBe("Waiting for X-ray's tensor list. ");
        expect(lead(list).join(" ")).not.toContain("0.2.0");
    });

    it("reset, partial or still arriving: waiting for a complete list, with or without layers to show", () => {
        const want =
            "table-reset: Waiting for a complete tensor list from X-ray. The model was re-mapped, events were dropped, or the list is still arriving, so per-tensor blocks are hidden until X-ray sends the full list (every 60 s by default; in a recording, move the cursor forward).";
        const list = memoryNotices(layers({ tableState: "interrupted", tableComplete: false }), true);
        expect(lead(list)).toEqual([want]);
        expect(list[0]!.strong).toBe("Waiting for a complete tensor list from X-ray. ");
        expect(lead(memoryNotices(tensorModel([], { mode: "none", tableSeq: null, tableState: "interrupted", tableComplete: false }), true))).toEqual([want]);
    });

    it("the three states read differently for the same layers", () => {
        const ids = (["unsupported", "awaited", "interrupted"] as const).map((tableState) => memoryNotices(layers({ tableState }), true).map((n) => n.id));
        expect(ids).toEqual([["layers"], ["table-waiting"], ["table-reset"]]);
    });

    it("the read model's three states, from events, give the three notices", () => {
        const events = xrayFixtureEvents();
        let lastPart = -1;
        events.forEach((e, i) => {
            if (e.event_type === "xray.model.tensors") lastPart = i;
        });
        const main = (e: (typeof events)[number]): boolean => e.producer.stream !== "samples";
        const notice = (list: typeof events): string[] => memoryNotices(buildXray3dView(list).models[0]!, true).map((n) => n.id);
        // 0.2.0, the visible list starts after the last table.
        const afterTable = events.filter((e, i) => !main(e) || i > lastPart);
        expect(notice(afterTable)).toEqual(["table-waiting"]);
        // The same list from a producer that says 0.1.0.
        const versioned = (list: typeof events, version: string): typeof events => list.map((e) => ({ ...e, producer: { ...e.producer, version } }));
        expect(notice(versioned(afterTable, "0.1.0"))).toEqual(["layers"]);
        // A version that does not read as one (a development build, a commit hash) is not an older X-ray: its list is awaited.
        for (const version of ["dev", "a1b2c3d", ""]) expect(notice(versioned(afterTable, version)), version).toEqual(["table-waiting"]);
        // 0.2.0, one main-stream event after the last table is missing.
        const dropped = events.findIndex((e, i) => i > lastPart && main(e));
        expect(notice(events.filter((_, i) => i !== dropped))).toEqual(["table-reset"]);
        expect(notice(versioned(events.filter((_, i) => i !== dropped), "dev"))).toEqual(["table-reset"]);
        // The first table still arriving (its first part is in view, the rest is not yet): the same line.
        const firstPart = events.findIndex((e) => e.event_type === "xray.model.tensors");
        expect((events[firstPart]!.attributes as { parts: number }).parts).toBeGreaterThan(1);
        const arriving = events.slice(0, firstPart + 1);
        expect(buildXray3dView(arriving).models[0]!.tableState).toBe("interrupted");
        expect(notice(arriving)).toEqual(["table-reset"]);
        expect(memoryNotices(buildXray3dView(arriving).models[0]!, true)[0]!.text).toContain("or the list is still arriving");
        // Nothing missing: no notice.
        expect(notice(events)).toEqual([]);
    });

    it("unmapped, no model, no residency sample yet and no WebGL keep their own lines", () => {
        expect(lead(memoryNotices(layers({ unmapped: true, tableState: "interrupted" }), true))).toEqual([
            "unmapped: The model file is no longer mapped. There are no tensors to show at the replay cursor; they return when the process maps the file again.",
        ]);
        expect(memoryNotices(null, true).map((n) => n.id)).toEqual(["no-model"]);
        // Before the first residency sample nothing is drawn, so the line about layers being shown is not used.
        for (const tableState of ["awaited", "unsupported"] as const) {
            expect(memoryNotices(tensorModel([], { mode: "none", tableSeq: null, tableState }), true).map((n) => n.id)).toEqual(["waiting"]);
        }
        expect(memoryNotices(tensorModel([tensor("a", 0, "attn", MIB)]), false).map((n) => n.id)).toEqual(["webgl"]);
        expect(memoryNotices(layers({ tableState: "awaited" }), false).map((n) => n.id)).toEqual(["webgl", "table-waiting"]);
    });
});

describe("xray3d.css", () => {
    it("uses tokens, not hardcoded colours", () => {
        const css = read("../../src/xray3d/xray3d.css").replace(/\/\*[\s\S]*?\*\//g, "");
        expect(css.length).toBeGreaterThan(500);
        expect(css.match(/#[0-9a-f]{3,8}\b/gi) ?? []).toEqual([]);
        expect(css.match(/\b(?:rgba?|hsla?)\(/gi) ?? []).toEqual([]);
    });

    it("draws the fault pin's swatch in the pin's token, uses no error red, and has a rule for every legend swatch", () => {
        const css = read("../../src/xray3d/xray3d.css").replace(/\/\*[\s\S]*?\*\//g, "");
        const swatch = /\.x3d-sw-fault\s*\{([^}]*)\}/.exec(css);
        expect(swatch, ".x3d-sw-fault rule").not.toBeNull();
        expect(swatch![1]).toContain(`background: var(${FAULT_TOKEN})`);
        // Red means error in this app; a hard fault is not one.
        expect(css).not.toMatch(/--semantic-error|--color-error|--color-textError/);
        // Every swatch class the panel uses has a rule here (a class without one draws an empty square).
        const panel = read("../../src/xray3d/xray3dPanel.ts");
        const used = [...new Set(panel.match(/x3d-sw-[a-z]+/g) ?? [])];
        expect(used.length).toBeGreaterThanOrEqual(5);
        for (const name of used) expect(css, name).toMatch(new RegExp(`\\.${name}\\s*\\{`));
    });
});
