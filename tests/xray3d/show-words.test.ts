/**
 * Every sentence of "Show: All models" in every state of the grid (words-grid.ts), held to its rules together.
 * SYNTHETIC: the grid's models are written out in words-grid.ts; no recording is read.
 *
 * Each rule is one test over the whole grid: the breaks are collected with plain checks and asserted once, so a
 * grid of thousands of states costs a few milliseconds per rule.
 */
import { describe, expect, it } from "vitest";
import { changeTitleText, faultsTitleText, rowFacts, rowTone, type MemoryRow } from "../../src/xray3d/readout";
import { buildCase, buildGrid, PLACEMENTS, RULES, type Case, type Said, type Spec } from "./words-grid";

const grid = buildGrid();

/** The breaks of one rule over the grid: how many states break it, and the first few, each as "state: sentence (why)". */
function breaks(rule: (typeof RULES)[number], cases: readonly Case[]): { states: number; first: string[] } {
    let states = 0;
    const first: string[] = [];
    for (const c of cases) {
        const found = rule.check(c);
        if (found.length > 0) {
            states += 1;
            if (first.length < 8) {
                first.push(`${c.name}: ${found[0]!}`);
            }
        }
    }
    return { states, first };
}

function state(spec: Partial<Spec> & Pick<Spec, "modes">): Case {
    const built = buildCase({ names: "instances", procs: "each", chosen: "resident", faults: "all", scene: "webgl", filter: "none", sorted: false, ...spec });
    if (!built) {
        throw new Error("no such state");
    }
    return built;
}

const rule = (start: string): (typeof RULES)[number] => {
    const found = RULES.find((r) => r.name.startsWith(start));
    if (!found) {
        throw new Error(`no rule "${start}"`);
    }
    return found;
};

/** `c` with one more sentence on the page. */
const saying = (c: Case, extra: Said): Case => ({ ...c, said: [...c.said, extra] });

describe("the words of All models: the state grid", () => {
    it("covers two to four models in every mode, scene, filter, colour mode and naming", () => {
        expect(grid.length).toBe(3888);
        const seen = (of: (c: Case) => string): string[] => [...new Set(grid.map(of))].sort();
        expect(seen((c) => String(c.shown.length))).toEqual(["2", "3", "4"]);
        expect(seen((c) => c.spec.scene)).toEqual(["lost", "none", "webgl"]);
        expect(seen((c) => c.spec.filter)).toEqual(["empty", "first", "last", "none"]);
        expect(seen((c) => c.spec.chosen)).toEqual(["faults", "recency", "resident"]);
        expect(seen((c) => c.spec.faults)).toEqual(["all", "first", "none"]);
        expect(seen((c) => c.spec.names)).toEqual(["files", "instances", "mappings", "nodes"]);
        expect(seen((c) => c.spec.procs)).toEqual(["each", "mixed", "nogpu", "nopid", "one"]);
        expect(new Set(grid.flatMap((c) => c.spec.placements ?? []))).toEqual(new Set(PLACEMENTS));
        // Every list of two and of three model states: tensors, layers, mapped without rows.
        expect(seen((c) => c.spec.modes.join("")).filter((m) => m.length < 4).length).toBe(9 + 27);
        // States the review found untrue sentences in are among them: a model without rows with and without a scene,
        // tensors beside layer cells, a filter on a model without rows, one model in the Resident tones.
        const some = (of: (c: Case) => boolean): number => grid.filter(of).length;
        expect(some((c) => c.spec.scene === "none" && c.drawn.length > 0 && c.drawn.length < c.shown.length)).toBeGreaterThan(100);
        expect(some((c) => c.drawn.some((s) => s.model.mode === "tensors") && c.drawn.some((s) => s.model.mode === "layers"))).toBeGreaterThan(100);
        expect(some((c) => c.only !== null && c.only.rows.length === 0)).toBeGreaterThan(100);
        expect(some((c) => c.drawn.some((s) => s.reason !== null) && c.drawn.some((s) => s.reason === null))).toBeGreaterThan(100);
        expect(some((c) => c.drawn.length === 0)).toBeGreaterThan(50);
        // And every state has sentences to judge: the least it can say is still the lede, the facts and the summary.
        expect(Math.min(...grid.map((c) => c.said.length))).toBeGreaterThan(10);
    });

    for (const r of RULES) {
        it(r.name, () => {
            expect(breaks(r, grid)).toEqual({ states: 0, first: [] });
        });
    }
});

describe("the rules see a sentence that breaks them", () => {
    // A rule that stopped looking would pass the grid too: each is shown one sentence it must refuse.
    const mixed = state({ modes: ["L", "T"] });
    const noScene = state({ modes: ["T", "N"], scene: "none" });
    const first = mixed.shown[0]!;
    const refused = (start: string, c: Case): string[] => rule(start).check(c);

    it("a requested upper bound belongs to its own model in a filtered table", () => {
        const c = state({ modes: ["T", "L"], placements: ["approximate", "requested"], filter: "last" });
        expect(refused("placement words", c)).toEqual([]);
        const wrong = saying(c, { where: "row facts", of: c.shown[0]!.model.key, text: "1 of 2 layers on a GPU" });
        expect(refused("placement words", wrong)).toHaveLength(1);
    });

    it("the key, the legend and the scroll cue: a mark left unexplained, a wrong reason for no stripe, a cue without the column", () => {
        const c = state({ modes: ["T", "T"], placements: ["partial", "none"] });
        const start = "the key and the legend explain";
        expect(refused(start, c)).toEqual([]);
        // The state itself: both marks in the key, the model without a reported placement named, the column in the cue.
        expect(c.words.keyMarks).toEqual([
            { what: "x3d-sw-placement", text: "GPU at load" }, { what: "x3d-sw-no-placement", text: "no stripe: CPU or not reported" }, { what: "x3d-sw-disagreement", text: "ran elsewhere" },
        ]);
        const second = c.shown[1]!;
        expect(c.words.legend.filter((e) => e.what === "x3d-sw-no-placement").map((e) => e.text)).toEqual([`No stripe: on the CPU at load, or placement not reported for that block (none reported for ${second.label})`]);
        expect(c.words.legend.find((e) => e.what === "x3d-sw-placement")?.text).toBe("Raised stripe along the left of a layer: GPU placement at load");
        expect(c.words.legend.find((e) => e.what === "x3d-sw-disagreement")?.text).toBe("Raised X over a layer: execution differs from load placement");
        expect(c.words.table.scrollCue).toBe(" · scroll sideways for layer, group, type and GPU / CPU");
        expect(c.layout.labels.filter((l) => l.kind === "model").map((l) => l.text)).toEqual([c.shown[0]!.label, `${second.label} · placement not reported`]);
        const withWords = (words: Partial<Case["words"]>): Case => ({ ...c, words: { ...c.words, ...words } });
        expect(refused(start, withWords({ keyMarks: c.words.keyMarks.slice(0, 2) }))).toEqual([expect.stringContaining("X: key"), expect.stringContaining("key marks:")]);
        expect(refused(start, withWords({ keyMarks: c.words.keyMarks.filter((mark) => mark.what !== "x3d-sw-no-placement") }))).toEqual([expect.stringContaining("no stripe in the key"), expect.stringContaining("key marks:")]);
        expect(refused(start, withWords({ keyMarks: [] }))).toHaveLength(4);
        expect(refused(start, withWords({ legend: c.words.legend.filter((e) => e.what !== "x3d-sw-no-placement") }))).toHaveLength(1);
        const wrongReason = c.words.legend.map((e) => (e.what === "x3d-sw-no-placement" ? { ...e, text: "No stripe: on the CPU at load" } : e));
        expect(refused(start, withWords({ legend: wrongReason }))).toEqual([expect.stringContaining("no stripe:")]);
        expect(refused(start, withWords({ table: { ...c.words.table, scrollCue: " · scroll sideways for layer, group and type" } }))).toEqual([expect.stringContaining("scroll cue:")]);
        // A scene name that drops the note, or gives it to the model whose load reported its placement.
        const names = (texts: string[]): Case => {
            let i = 0;
            return { ...c, said: c.said.map((t) => (t.where === "scene name" ? { ...t, text: texts[i++]! } : t)) };
        };
        expect(refused("a model has one name everywhere", c)).toEqual([]);
        expect(refused("a model has one name everywhere", names([c.shown[0]!.label, second.label]))).toHaveLength(1);
        expect(refused("a model has one name everywhere", names([`${c.shown[0]!.label} · placement not reported`, `${second.label} · placement not reported`]))).toHaveLength(1);
        // Without a scene there are no marks to explain; a table without the placement column has the short cue.
        const noMarks = state({ modes: ["T", "T"], placements: ["partial", "none"], scene: "none" });
        expect(noMarks.words.keyMarks).toEqual([]);
        expect(noMarks.words.legend.filter((e) => /^x3d-sw-(no-)?(placement|disagreement)/.test(e.what))).toEqual([]);
        expect(state({ modes: ["T", "T"], placements: ["none", "none"] }).words.table.scrollCue).toBe(" · scroll sideways for layer, group and type");
        // Every model reports its placement: nobody gains the note, and "not reported" names no model.
        const both = state({ modes: ["T", "T"], placements: ["partial", "cpu"] });
        expect(both.layout.labels.filter((l) => l.kind === "model").map((l) => l.text)).toEqual(both.shown.map((s) => s.label));
    });

    it("rejects incorrect cells on either side of the interior CPU/GPU boundary and a missing disagreement", () => {
        const c = state({ modes: ["T", "T"], placements: ["partial", "none"] });
        const table = c.words.table;
        const s = c.shown[0]!;
        const cpu = s.rows.find((r) => r.name === "blk.0.attn_q.weight")!;
        const gpu = s.rows.find((r) => r.name === "blk.1.attn_q.weight")!;
        expect(s.rows.slice(1, -1)).toContain(cpu);
        expect(s.rows.slice(1, -1)).toContain(gpu);
        expect(refused("every row reports", c)).toEqual([]);
        const wrong: [MemoryRow, string][] = [
            [cpu, "GPU"],
            [gpu, "CPU · L1 NextN ran on CPU · differs from load placement"],
            [gpu, "GPU · L1 NextN ran on Vulkan0 · differs from load placement"],
            [gpu, "GPU · L1 NextN ran on CPU"],
        ];
        for (const [target, value] of wrong) {
            const placementText = (row: MemoryRow): string => row === target ? value : table.placementText(row);
            const words = { ...c.words, table: { ...table, placementText } };
            expect(refused("every row reports", { ...c, words })).toEqual([expect.stringContaining(`${s.label} / ${target.name} cell:`)]);
        }
    });

    it("rejects a missing disagreement in an interior selection while another model supplies the table rows", () => {
        const c = state({ modes: ["T", "L"], placements: ["partial", "approximate"], filter: "last" });
        const s = c.shown[0]!;
        const target = s.rows.find((row) => row.name === "blk.1.ffn_up.weight")!;
        expect(c.words.table.rows).not.toContain(target);
        // This fixture's last bucket contains L4 on CPU and L5 on GPU.
        const mixed = c.words.table.rows.at(-1)!;
        expect(c.words.table.placementText(mixed)).toBe("CPU and GPU (approximate)");
        expect(refused("every row reports", c)).toEqual([]);
        const rowFacts = (row: MemoryRow): string[] => c.words.rowFacts(row).map((fact) =>
            row === target ? fact.replace(" · differs from load placement", "") : fact);
        expect(refused("every row reports", { ...c, words: { ...c.words, rowFacts } })).toEqual([expect.stringContaining(`${s.label} / ${target.name} facts:`)]);
    });

    it.each(["webgl", "none", "lost"] as const)("the %s view names the unfiltered model whose layer ran elsewhere", (scene) => {
        const c = state({ modes: ["T", "T"], placements: ["partial", "cpu"], filter: "last", scene });
        const [first, second] = c.shown;
        expect(c.only).toBe(second);
        expect(c.words.notices.filter((n) => n.id === "placement-disagreement")).toEqual([{
            id: "placement-disagreement", model: first!.model.key, strong: `${first!.label}: Execution differs from load placement. `, text: "L1 NextN ran on CPU, load placement: GPU.",
        }]);
        expect(c.words.legend.some((item) => item.what === "x3d-sw-disagreement")).toBe(scene === "webgl");
        expect(c.words.legend.some((item) => item.what === "x3d-sw-placement")).toBe(scene === "webgl");
    });

    it("each model, of what one of them does not have", () => {
        expect(refused("what is said of each", mixed)).toEqual([]);
        expect(refused("what is said of each", saying(mixed, { where: "legend", text: "Left to right in each model: embeddings, then the layers in order, then output" })).length).toBe(1);
        expect(refused("what is said of each", saying(mixed, { where: "legend", text: "Every model has a pin" })).length).toBe(1);
    });

    it("the singular", () => {
        expect(refused("no sentence speaks of one model", saying(mixed, { where: "notice", text: "This session carries per-layer residency only: one slab per layer." })).length).toBe(1);
        expect(refused("no sentence speaks of one model", saying(mixed, { where: "row facts", text: "hard faults 3, 90% or more of the model's maximum of 3" })).length).toBe(1);
    });

    it("the table", () => {
        expect(refused("what is said of the table", noScene)).toEqual([]);
        expect(refused("what is said of the table", saying(noScene, { where: "summary", text: "2 models at the replay cursor, listed together in the table." })).length).toBe(1);
        expect(refused("what is said of the table", saying(noScene, { where: "summary", text: "2 models at the replay cursor; the table is filtered to m.gguf" })).length).toBe(1);
    });

    it("the scene", () => {
        expect(refused("what is said of the scene", noScene)).toEqual([]);
        expect(refused("what is said of the scene", saying(noScene, { where: "notice", text: "Nothing is drawn until X-ray reports one." })).length).toBe(1);
        expect(refused("what is said of the scene", saying(state({ modes: ["T", "N"] }), { where: "legend", text: "Back to front: the models one behind another (m.gguf · xr-a)" })).length).toBe(1);
        const partial = state({ modes: ["T", "N"] });
        expect(refused("what is said of the scene", { ...partial, words: { ...partial.words, canvasLabel: "3D memory map of 2 models" } })).toHaveLength(1);
    });

    it("the names", () => {
        expect(refused("a model has one name", mixed)).toEqual([]);
        expect(refused("a model has one name", saying(mixed, { where: "notice layers", text: "m.gguf on host: Per-tensor detail needs Sonder X-ray 0.2.0 or newer.", of: first.model.key })).length).toBe(1);
        expect(refused("a model has one name", saying(mixed, { where: "legend", text: "Left to right in m.gguf: embeddings, then the layers in order, then output" })).length).toBe(1);
        const twins = state({ modes: ["T", "T", "N", "N"], names: "mappings" });
        const sceneNames = twins.said.filter((t) => t.where === "scene name").map((t) => t.text);
        expect(sceneNames).toHaveLength(2);
        expect(sceneNames[0]).toMatch(/….* · mapping 1$/);
        expect(sceneNames[1]).toMatch(/….* · mapping 2$/);
        const same = twins.said.map((t) => (t.where === "scene name" ? { ...t, text: sceneNames[0]! } : t));
        expect(refused("a model has one name", { ...twins, said: same })).toHaveLength(1);
    });

    it("a number for what is not reported", () => {
        const untraced = state({ modes: ["T", "T"], faults: "none" });
        expect(refused("no number", untraced)).toEqual([]);
        expect(refused("no number", saying(untraced, { where: "row facts", text: "hard faults 0", of: untraced.shown[0]!.model.key })).length).toBe(1);
    });
});

describe("the sentences the review found untrue, whole", () => {
    const A = "m.gguf · xr-a";
    const B = "m.gguf · xr-b";

    it("names the sample of the tensor's model, including when the table is filtered to one model", () => {
        const c = state({ modes: ["T", "T"], chosen: "recency", filter: "first" });
        expect(c.words.legend.find((e) => e.what === "colour")?.text).toBe("Colour: time since the tensor's resident share last changed by 5 points or more, measured from its model's latest sample");
        const changed = c.words.table.rows.find((r) => r.lastChangeNs !== null)!;
        const tone = rowTone(changed, c.only!.scale);
        expect(changeTitleText(changed, tone, c.words.table.changeSample)).toBe("Last residency change, before its model's latest sample: 1–10 min");
        expect(changeTitleText(changed, tone)).toBe("Last residency change, before X-ray's latest sample: 1–10 min");
    });

    it("puts the model names immediately before each group of swatches in the mixed no-WebGL legend", () => {
        for (const chosen of ["recency", "faults"] as const) {
            const c = state({ modes: ["L", "T", "T", "N"], names: "files", chosen, faults: "first", scene: "none" });
            const first = c.words.legend.findIndex((e) => e.what === "resident-tones");
            const groups = c.words.legend.slice(first, first + 12);
            const [a, b, third] = c.shown.map((s) => s.label);
            const resident = chosen === "recency" ? a : `${b}; ${third}`;
            const mode = chosen === "recency" ? `Last change tones (${b}; ${third})` : `Hard faults tones (${a})`;
            expect(groups.map((e) => e.kind)).toEqual(["text", ...Array(5).fill("resident"), "text", ...Array(5).fill("swatch")]);
            expect(groups[0]?.text).toBe(`Resident tones (${resident}): the same five colours, by the share that is resident in RAM`);
            expect(groups[6]?.text).toBe(mode);
        }
        expect(state({ modes: ["T", "T"], chosen: "recency", scene: "none" }).words.legend.some((e) => e.what === "mode-tones")).toBe(false);
    });

    it("names the node once in a summary of twins on different nodes", () => {
        const summary = state({ modes: ["T", "T"], names: "nodes" }).words.summary;
        expect(summary).toContain("m.gguf · host (synthetic data): 21 tensors");
        expect(summary).toContain("m.gguf · host-2 (synthetic data): 21 tensors");
    });

    it("counts the models with blocks in the canvas name, independently of the table filter", () => {
        expect(state({ modes: ["T", "L"] }).words.canvasLabel).toBe("3D memory map of 2 models");
        expect(state({ modes: ["T", "N"], filter: "empty" }).words.canvasLabel).toBe("3D memory map of 1 model. 1 model has nothing to draw.");
        expect(state({ modes: ["N", "N"] }).words.canvasLabel).toBe("3D memory map of 0 models. 2 models have nothing to draw.");
    });

    it("without a scene, a model without rows is not 'listed together in the table'", () => {
        const c = state({ modes: ["T", "N"], scene: "none" });
        expect(c.shown.map((s) => s.label)).toEqual([A, B]);
        expect(c.words.summary).toBe(
            `2 models at the replay cursor, 1 listed in the table (1 has nothing to list). ${A} on host (synthetic data): 21 tensors in 2 layers. X-ray's last sample: resident 268.8 MiB of 408.0 MiB (66%). ` +
                `Resident share by tensor: 0 cold, 0 under 25%, 5 at 25% to under 50%, 0 at 50% to under 90%, 16 at 90% or more. GPU placement not reported. 0 tensors faulted since X-ray's latest sample. The table below lists every tensor. ` +
                `${B} on host (synthetic data): nothing to show at the replay cursor. No residency sample at the replay cursor yet. GPU placement not reported.`,
        );
        expect(c.words.facts).toBe("1 of 2 models shown, 1 with nothing to show");
        expect(c.words.table.caption).toBe(`Tensors of ${A} at the replay cursor. Activate a row to open its evidence event in the Inspector; Up and Down move between rows.`);
        expect(c.words.table.count).toBe("21 tensors of 1 model · model and file order");
        expect(c.words.canvasNote).toBe("");
        // Neither has rows: nothing is said of the table, which stands empty below.
        const none = state({ modes: ["N", "N"], scene: "none" });
        expect(none.words.summary.split(". ")[0]).toBe("2 models at the replay cursor");
        expect(none.words.table.empty).toBe("No tensors or layers to list at the replay cursor.");
        // With a scene the same state counts what is drawn.
        expect(state({ modes: ["T", "N"] }).words.summary.split(". ")[0]).toBe("2 models at the replay cursor, 1 drawn (1 has nothing to draw)");
        expect(state({ modes: ["N", "N"] }).words.summary.split(". ")[0]).toBe("2 models at the replay cursor, with nothing to draw yet");
        expect(state({ modes: ["T", "T"], scene: "lost" }).words.summary.split(". ")[0]).toBe("2 models at the replay cursor, listed together in the table");
    });

    it("the notice of a model with per-layer residency only is about that model's X-ray", () => {
        const c = state({ modes: ["L", "T"] });
        expect(c.words.notices.map((n) => `${n.strong}${n.text}`)).toEqual([`${A}: Per-tensor detail needs Sonder X-ray 0.2.0 or newer. Its X-ray reports per-layer residency only: one layer cell per layer.`]);
        // A newer X-ray whose list has not arrived (two layers per cell in this model), and the two kinds of waiting.
        expect(state({ modes: ["T", "L"] }).words.notices.map((n) => `${n.strong}${n.text}`)).toEqual([
            `${B}: Waiting for X-ray's tensor list. Its per-layer residency is shown until the list arrives (X-ray repeats the list every 60 s by default).`,
        ]);
        expect(state({ modes: ["N", "N"] }).words.notices.map((n) => `${n.strong}${n.text}`)).toEqual([
            `${A}: No residency sample at the replay cursor yet. It has nothing to show until X-ray reports one.`,
            `${B}: Waiting for a complete tensor list from X-ray. It was re-mapped, events were dropped, or the list is still arriving, so its per-tensor detail is not shown until X-ray sends the full list (every 60 s by default; in a recording, move the cursor forward).`,
        ]);
        expect(state({ modes: ["T", "T"], scene: "none" }).words.notices.map((n) => `${n.strong}${n.text}`)).toEqual(["WebGL 2 is unavailable in this browser. The table below has the numbers the 3D scene would show."]);
    });

    it("the legend names the models an axis is of, and says 'each model' only of what every drawn model has", () => {
        const texts = (c: Case, what: string): string[] => c.words.legend.filter((e) => e.what === what).map((e) => e.text);
        const c = state({ modes: ["L", "T"] });
        expect(texts(c, "x3d-sw-axis")).toEqual([`Left to right in ${B}: embeddings, then the layers in order, then output`, `Left to right in ${A}: one slab per layer, in order`]);
        expect(texts(c, "x3d-sw-rows")).toEqual([`Rows of ${B}, back to front: attn, ffn, norm`]);
        expect(texts(c, "x3d-sw-size")).toEqual([`Block length in ${B}, front to back: tensor size (16× the bytes = 2× the length); 1 MiB or less is the shortest, 1 GiB or more the longest`]);
        expect(texts(c, "x3d-sw-fault")).toEqual([`Pin above a block of ${B}: hard page faults since its model's latest sample at the cursor; the block also flashes`]);
        expect(texts(c, "x3d-sw-models")).toEqual([`Back to front: the models one behind another (${A}; ${B})`]);
        const both = state({ modes: ["T", "T"] });
        expect(texts(both, "x3d-sw-axis")).toEqual(["Left to right in each model: embeddings, then the layers in order, then output"]);
        expect(texts(both, "x3d-sw-rows")).toEqual(["Rows of each model, back to front: attn, ffn, norm"]);
        expect(texts(both, "x3d-sw-fault")).toEqual(["Pin above a block: hard page faults since its model's latest sample at the cursor; the block also flashes"]);
        // One model drawn: nothing stands behind another, and the axes are that model's.
        const one = state({ modes: ["T", "N"] });
        expect(texts(one, "x3d-sw-models")).toEqual([]);
        expect(texts(one, "x3d-sw-axis")).toEqual([`Left to right in ${A}: embeddings, then the layers in order, then output`]);
        expect(texts(one, "model")).toEqual([`${A}: 21 tensors`, `${B}: nothing to show at the replay cursor`]);
        // A layer cell of two layers says so, as the one-model legend does.
        expect(texts(state({ modes: ["T", "L"] }), "x3d-sw-axis")[1]).toBe(`Left to right in ${B}: one slab per layer cell (2 layers each), in order`);
        // A lost context and a browser without WebGL 2: nothing of the scene is listed.
        for (const scene of ["lost", "none"] as const) {
            const away = state({ modes: ["L", "T"], scene });
            expect(away.words.legend.filter((e) => /^x3d-sw-/.test(e.what)).map((e) => e.text)).toEqual([]);
        }
    });

    it("Hard faults says 'each model' only while every drawn model is coloured by its faults", () => {
        const all = state({ modes: ["T", "T"], chosen: "faults" });
        expect([all.words.key.label, all.words.key.title]).toEqual(["Block colour: hard faults against each model's own maximum", "Hard faults (max per model)"]);
        expect(all.words.legend[0]!.text).toBe("Colour: hard faults against each model's own busiest tensor; the maximum of each model is listed with it below");
        const one = state({ modes: ["T", "T"], chosen: "faults", faults: "first" });
        expect([one.words.key.label, one.words.key.title, one.words.key.note]).toEqual([`Block colour: hard faults against the maximum of ${A}`, "Hard faults (max 3)", "1 model in the Resident tones (see the legend)"]);
        expect(one.words.legend[0]!.text).toBe(`Colour of ${A}: hard faults against its busiest tensor (max 3)`);
        expect(one.words.legend.find((e) => e.what === "untraced")!.text).toBe(`Hard faults: not traced for ${B}. Start its sonder-xray elevated with --hard-faults to mark faulting blocks.`);
        // A row against the maximum of its own model, in the readout and in the table's tooltip.
        const busiest = one.shown[0]!.rows.find((r: MemoryRow) => r.faults === 3)!;
        const scale = one.shown[0]!.scale;
        expect(rowFacts(busiest, scale).find((line) => line.startsWith("hard faults"))).toBe("hard faults 3 (12.0 KiB), 90% or more of its model's maximum of 3");
        expect(faultsTitleText(busiest, scale)).toBe("Cumulative hard faults: 90% or more of its model's maximum of 3");
        // The same row in the one-model view (no `model` on the row): "the model's", as before.
        const alone: MemoryRow = { ...busiest };
        delete alone.model;
        expect(rowFacts(alone, scale).find((line) => line.startsWith("hard faults"))).toBe("hard faults 3 (12.0 KiB), 90% or more of the model's maximum of 3");
        expect(faultsTitleText(alone, scale)).toBe("Cumulative hard faults: 90% or more of the model's maximum of 3");
        // Without WebGL 2 the tones are in the legend, in the same words.
        const listed = state({ modes: ["T", "T"], chosen: "faults", scene: "none" }).words.legend.filter((e) => e.kind === "swatch").map((e) => e.text);
        expect(listed).toEqual(["No hard faults", "Under 25% of its model's maximum", "25% to under 50% of its model's maximum", "50% to under 90% of its model's maximum", "90% or more of its model's maximum"]);
    });

    it("the summary, the filter phrase, the notices, the legend and the table call a model by one name", () => {
        const c = state({ modes: ["T", "L"], filter: "last" });
        expect(c.only?.label).toBe(B);
        expect(c.words.summary.split(". ")[0]).toBe(`2 models at the replay cursor, drawn one behind another; the table is filtered to ${B}`);
        expect(c.words.summary).toContain(`. ${A} on host (synthetic data): 21 tensors in 2 layers. `);
        expect(c.words.summary).toContain(` ${B} on host (synthetic data): per-layer residency only, 3 layer cells. `);
        expect(c.words.table.caption.startsWith(`Layers of ${B} at the replay cursor.`)).toBe(true);
        expect(new Set(c.only?.rows.map((r) => r.model?.label))).toEqual(new Set([B]));
        // Three models of one process, in one list.
        const three = state({ modes: ["T", "T", "T"], names: "files", procs: "one" });
        expect(three.words.gpu.map((g) => g.of)).toEqual(["process of m0.gguf, m1.gguf and m2.gguf"]);
        // Tensors and layer cells in one table: the name column says so.
        expect([state({ modes: ["T", "L"] }).words.table.nameHead, state({ modes: ["T", "T"] }).words.table.nameHead, state({ modes: ["L", "L"] }).words.table.nameHead]).toEqual(["Tensor or layer", null, null]);
    });
});
