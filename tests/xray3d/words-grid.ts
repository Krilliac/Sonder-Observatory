/**
 * The state grid of the view of several models ("Show: All models") and the rules every sentence of a state is held
 * to. Not a test file: tests/xray3d/show-words.test.ts runs it.
 *
 * A state is built as the panel builds it (`modelsInView`, `showModels`, `gpuOwners`, `layoutModels`, `shownGpu`)
 * from hand-written models, and its words come from `shownWords`, the function the panel writes its text from.
 * SYNTHETIC: the models are written out here; no recording is read.
 */
import type { Focus, FocusModel } from "../../src/focus/focus";
import { focusWords, layerRangeText } from "../../src/focus/words";
import type { XrayGpuAdapter } from "../../src/xray/model";
import { layoutModels, MODEL_LABEL_MAX, type MemoryLayout } from "../../src/xray3d/layout";
import { instanceProcessKey, type Xray3dModel, type Xray3dProcess } from "../../src/xray3d/model";
import { changeReported, changeText, faultsTitleText, faultsTraced, hasPlacementColumn, LABEL_NO_PLACEMENT, memoryFocusPlace, memoryLinkState, type MemoryRow } from "../../src/xray3d/readout";
import { gpuOwners, modelParts, modelShortLabels, modelsInView, showModels, shownGpu, type ShownModel } from "../../src/xray3d/showAll";
import { shownWords, type ShownScene, type ShownWords } from "../../src/xray3d/showWords";
import type { Xray3dColourBy } from "../../src/xray3d/tones";
import { adapter, layersModel, tensorModel, transformer } from "./support";

/** A model's state: a tensor list ("T"), per-layer residency only ("L"), or mapped with nothing to show yet ("N"). */
export type Mode = "T" | "L" | "N";
/** How the first two models are told apart: by file, by mapping number, by X-ray instance, by node. */
export type Names = "files" | "mappings" | "instances" | "nodes";
/** Whose GPU memory: one process for all, a process per instance, no pid in view, pid for the first only, no report. */
export type Procs = "one" | "each" | "nopid" | "mixed" | "nogpu";
/** Which models have hard-fault totals. */
export type Faults = "all" | "none" | "first";
export type Filter = "none" | "first" | "last" | "empty";
export const PLACEMENTS = ["none", "all", "partial", "cpu", "approximate", "requested"] as const;
type Placement = (typeof PLACEMENTS)[number];

export interface Spec {
    modes: Mode[];
    names: Names;
    procs: Procs;
    chosen: Xray3dColourBy;
    faults: Faults;
    scene: ShownScene;
    filter: Filter;
    sorted: boolean;
    placements?: readonly Placement[];
}

/** One sentence of a state: where it stands, and the model it is about when it is one model's own. */
export interface Said {
    where: string;
    text: string;
    of?: string;
}

export interface Case {
    name: string;
    spec: Spec;
    shown: ShownModel[];
    /** The models that have rows. */
    drawn: ShownModel[];
    only: ShownModel | null;
    layout: MemoryLayout;
    /** The status line of "Colour by" (`showModels`), "" for none. */
    colourFallback: string;
    words: ShownWords;
    said: Said[];
    /** The part of the summary that is about each model, by model key; absent when the summary does not name the model. */
    segments: Map<string, string>;
}

const SECOND = 1_000_000_000;

function buildModel(mode: Mode, i: number, names: Names, traced: boolean, twinFile: string): Xray3dModel {
    const twin = i < 2 && names !== "files";
    const instance = i === 1 && (names === "instances" || names === "nodes") ? "xr-b" : "xr-a";
    const mapping = names === "instances" || names === "nodes" ? (i < 2 ? 1 : i + 1) : i + 1;
    const own = {
        key: `${instance}#${mapping}`,
        instance,
        mapping,
        node: i === 1 && names === "nodes" ? "host-2" : "host",
        modelFile: twin ? twinFile : `m${i}.gguf`,
        model: `model-${i}`,
        hardFaultTracing: traced ? "on" : null,
        lastSampleNs: 100 * SECOND,
    };
    if (mode === "T") {
        // Some tensors with a change time and some without; with tracing, totals from 0 up.
        const tensors = transformer(2, 9).map((t, n) => ({
            ...t,
            ratio: n % 5 === 0 ? 0.4 : 1,
            lastChangeNs: n % 3 === 0 ? 40 * SECOND : null,
            faultsTotal: traced ? n % 4 : null,
            faultBytesTotal: traced ? (n % 4) * 4096 : null,
        }));
        return tensorModel(tensors, own);
    }
    if (mode === "L") {
        // An older X-ray, or (every other model) a newer one whose tensor list has not arrived.
        const layerBucket = i % 2 === 0 ? 1 : 2;
        return layersModel([1, 0.2, 0.6], { ...own, tableState: i % 2 === 0 ? "unsupported" : "awaited", layerBucket, layerCount: layerBucket * 3, faultLayers: traced ? [3, 0, 1] : null });
    }
    // No sample yet, or (every other model) a tensor list that was reset.
    return tensorModel([], { ...own, mode: "none", tableState: i % 2 === 0 ? "complete" : "interrupted", tableComplete: i % 2 === 0, tableSeq: null, lastSampleNs: 0 });
}

function processes(models: readonly Xray3dModel[], procs: Procs): Map<string, Xray3dProcess> {
    const out = new Map<string, Xray3dProcess>();
    if (procs === "nogpu") {
        return out;
    }
    const instances = [...new Set(models.map((m) => m.instance))];
    const gpu = (n: number): XrayGpuAdapter[] => [adapter(`${n + 1}`)];
    instances.forEach((instance, n) => {
        const known = procs === "one" || procs === "each" || (procs === "mixed" && n === 0);
        const pid = procs === "one" ? 4242 : 4242 + n;
        const shared = procs === "one" ? out.get(instances[0]!) : undefined;
        out.set(instance, shared ?? { key: known ? `pid:host|${pid}` : instanceProcessKey(instance), pid: known ? pid : null, instances: procs === "one" ? instances : [instance], gpu: gpu(n) });
    });
    return out;
}

function nameOf(spec: Spec): string {
    return `${spec.modes.join("")} ${spec.names} ${spec.procs} ${spec.chosen} faults:${spec.faults} ${spec.scene} filter:${spec.filter}${spec.sorted ? " sorted" : ""} placement:${spec.placements?.join("/") ?? "none"}`;
}

function withPlacement(model: Xray3dModel, state: Placement): Xray3dModel {
    if (state === "none") return model;
    const total = Math.max(2, model.layerCount);
    const gpu = state === "all" ? total : state === "cpu" ? 0 : 1;
    const placement: NonNullable<Xray3dModel["placement"]> = {
        totalLayers: total, gpuLayers: gpu, firstGpuLayer: total - gpu, nextnLayers: 1, outputOnGpu: gpu > 0,
        gpuLayersRequested: state === "requested" ? -1 : gpu, tensorOverrides: state === "approximate",
        offloadSource: state === "requested" ? "requested" : "observed", splitMode: "none", adapterId: gpu ? "gpu:2" : null,
        nameOnly: state === "cpu" ? true : undefined,
    };
    const layer = total - 1;
    const execution = state === "partial" ? new Map([[layer, { layer, device: "CPU", devices: ["CPU"], kind: "cpu" as const, disagreement: true }]]) : undefined;
    return { ...model, placement, execution };
}

export function buildCase(spec: Spec): Case | null {
    const twinFile = spec.names === "mappings" && spec.modes.length === 4 ? "synthetic-model-with-a-file-name-long-enough-to-shorten-in-the-scene.gguf" : "m.gguf";
    const models = spec.modes.map((mode, i) => withPlacement(buildModel(mode, i, spec.names, spec.faults === "all" || (spec.faults === "first" && i === 0), twinFile), spec.placements?.[i] ?? "none"));
    const inView = modelsInView(models);
    const labels = modelShortLabels(models);
    const together = showModels(inView, labels, spec.chosen);
    const shown = together.shown;
    const drawn = shown.filter((s) => s.rows.length > 0);
    const empty = shown.find((s) => s.rows.length === 0) ?? null;
    if (spec.filter === "empty" && empty === null) {
        return null;
    }
    const only = spec.filter === "none" ? null : spec.filter === "first" ? (drawn[0] ?? shown[0]!) : spec.filter === "last" ? shown[shown.length - 1]! : empty;
    const processOf = processes(models, spec.procs);
    const owners = gpuOwners(shown, processOf);
    const layout = layoutModels(modelParts(shown, processOf), new Map(owners.map((o) => [o.key, o.gpu])));
    const words = shownWords({
        shown,
        by: together.by,
        listed: models,
        labels,
        synthetic: () => true,
        scene: spec.scene,
        only,
        sorted: spec.sorted,
        owners,
        gpuShown: shownGpu(layout.gpu, owners),
        layout,
        reducedMotion: false,
    });
    const said: Said[] = [
        { where: "lede", text: words.lede },
        { where: "facts", text: words.facts },
        { where: "colour status", text: together.fallback },
        ...words.colourReasons.map((r, i) => ({ where: `colour reason ${i}`, text: r ?? "" })),
        ...words.notices.map((n) => ({ where: `notice ${n.id}`, text: `${n.strong}${n.text}`, of: n.model })),
        { where: "canvas label", text: words.canvasLabel },
        { where: "canvas note", text: words.canvasNote },
        ...(words.keyShown && spec.scene !== "none"
            ? [
                  { where: "key label", text: words.key.label },
                  { where: "key title", text: words.key.title },
                  { where: "key note", text: words.key.note },
                  ...words.key.entries.map((e) => ({ where: "key entry", text: e.text })),
                  ...words.keyMarks.map((e) => ({ where: `key mark ${e.what}`, text: e.text })),
              ]
            : []),
        ...words.legend.map((e) => ({ where: `legend ${e.kind} ${e.what}`, text: e.text })),
        { where: "summary", text: words.summary },
        { where: "gpu title", text: words.gpu.length > 0 ? words.gpuTitle : "" },
        ...words.gpu.map((g) => ({ where: "gpu entry", text: `${g.adapter.name}, ${g.of}` })),
        { where: "table title", text: words.table.title },
        { where: "table caption", text: words.table.caption },
        { where: "table count", text: words.table.count },
        { where: "table scroll cue", text: words.table.scrollCue },
        { where: "table empty", text: words.table.rows.length === 0 ? words.table.empty : "" },
        { where: "table name head", text: words.table.nameHead ?? "" },
        { where: "file order title", text: words.table.fileOrderTitle },
        // The scene's own names, where there is a scene.
        ...(spec.scene === "webgl" ? layout.labels.filter((l) => l.kind === "model").map((l) => ({ where: "scene name", text: l.text })) : []),
    ];
    // The readout and the hover label of a row, and its "Last change" cell: the first and the last row of each model.
    // The placement rule also reads every row on demand, without retaining its full wording in all 3,888 cases.
    const placementColumn = hasPlacementColumn(words.table.rows);
    for (const s of shown) {
        for (const row of new Set([s.rows[0], s.rows[s.rows.length - 1]])) {
            if (row) {
                said.push({ where: "row facts", text: words.rowFacts(row).join(" · "), of: s.model.key });
                if (placementColumn && (!only || s === only)) said.push({ where: "placement cell", text: words.table.placementText(row), of: s.model.key });
                said.push({ where: "faults tooltip", text: faultsTitleText(row, s.scale), of: s.model.key });
                if (together.by === "recency") {
                    said.push({ where: "last change cell", text: changeReported(row, s.scale) ? changeText(row, s.scale) : "not reported", of: s.model.key });
                }
            }
        }
    }
    // The summary after its first sentence, cut where each model's own part begins.
    const segments = new Map<string, string>();
    const starts = shown.map((s) => words.summary.indexOf(`${s.label}${s.nodeQualified ? "" : ` on ${s.model.node}`} (synthetic data):`));
    if (starts.every((at, i) => at >= 0 && (i === 0 || at > starts[i - 1]!))) {
        shown.forEach((s, i) => segments.set(s.model.key, words.summary.slice(starts[i]!, starts[i + 1] ?? words.summary.length)));
    }
    return { name: nameOf(spec), spec, shown, drawn, only, layout, colourFallback: together.fallback, words, said: said.filter((t) => t.text !== ""), segments };
}

const FOUR: Mode[][] = ["TTTT", "LLLL", "NNNN", "TTLN", "TLNT", "NTTL", "LNTT", "TTTN", "TLTL", "NNTL", "LLLT", "TNNN"].map((m) => [...m] as Mode[]);

function modeLists(): Mode[][] {
    const modes: Mode[] = ["T", "L", "N"];
    const two = modes.flatMap((a) => modes.map((b) => [a, b]));
    const three = two.flatMap((pair) => modes.map((c) => [...pair, c]));
    return [...two, ...three, ...FOUR];
}

const NAMES: Names[] = ["files", "mappings", "instances", "nodes"];
const PROCS: Procs[] = ["one", "each", "nopid", "mixed", "nogpu"];

/**
 * The grid: every list of two and three model states and twelve of four, in every scene, with no filter and two
 * filters, every chosen mode of "Colour by" and three spreads of hard-fault totals. How the models are told apart
 * and whose GPU memory is reported turn with a counter, so every pair of those two meets every other value many
 * times without multiplying the grid by twenty.
 */
export function buildGrid(): Case[] {
    const cases: Case[] = [];
    let turn = 0;
    for (const modes of modeLists()) {
        for (const scene of ["webgl", "none", "lost"] as const) {
            for (const filter of ["none", "first", modes.includes("N") ? "empty" : "last"] as const) {
                for (const chosen of ["resident", "faults", "recency"] as const) {
                    for (const faults of ["all", "none", "first"] as const) {
                        const placements = modes.map((_, i) => PLACEMENTS[(turn + i) % PLACEMENTS.length]!);
                        const built = buildCase({ modes, placements, names: NAMES[turn % NAMES.length]!, procs: PROCS[Math.floor(turn / NAMES.length) % PROCS.length]!, chosen, faults, scene, filter, sorted: turn % 2 === 1 });
                        turn += 1;
                        if (built) {
                            cases.push(built);
                        }
                    }
                }
            }
        }
    }
    return cases;
}

// ---------------------------------------------------------------------------------------------------- the rules

/** A rule: the sentences of one state that break it, each as "where: text (why)". */
export interface Rule {
    name: string;
    check(c: Case): string[];
}

const broke = (t: Said, why: string): string => `${t.where}: "${t.text.length > 160 ? `${t.text.slice(0, 160)}...` : t.text}" (${why})`;
const tensorsMode = (s: ShownModel): boolean => s.model.mode === "tensors";
const count = (text: string, part: string): number => text.split(part).length - 1;
/** "A", "A and B", "A, B and C": the names a sentence gives. */
const listed = (names: readonly string[]): string => (names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]!}`);

/** Expected words from the fixture's input tensor or layer bucket, independent of MemoryRow and its formatters. */
function expectedPlacementCell(model: Xray3dModel, index: number, loadSaid = false): string {
    const load = model.placement;
    if (!load) return "not reported"; // The grid's unreported state carries neither a load nor timing.
    if (load.totalLayers === null || load.gpuLayers === null) throw new Error("Grid placement fixture needs valid layer counts");
    const tensor = model.mode === "tensors" ? model.tensors[index] : undefined;
    const first = tensor?.layer ?? index * model.layerBucket;
    const last = tensor ? first : Math.min(first + model.layerBucket, model.layerCount) - 1;
    let cell: string;
    if (first < 0) {
        const output = tensor?.name === "output.weight" || tensor?.name === "output_norm.weight";
        cell = output ? (load.outputOnGpu ? "GPU" : "CPU") : "not reported";
    } else {
        // The synthetic GPU layers occupy the tail. Check both ends of the interval for a mixed bucket.
        const boundary = load.totalLayers - load.gpuLayers;
        cell = last < boundary ? "CPU" : first >= boundary ? "GPU" : "CPU and GPU";
    }
    if (cell !== "not reported" && load.tensorOverrides) cell += " (approximate)";
    if (cell !== "not reported" && load.offloadSource === "requested") cell += " from the load options";
    const loadByName = cell !== "not reported" && !!load.nameOnly;
    // The partial fixture samples the last (NextN) layer on CPU, inside an offloaded interval.
    const timed = load.totalLayers - 1;
    if (model.execution?.has(timed) && first <= timed && timed <= last) {
        cell += ` · L${timed} NextN ran on CPU · differs from load placement`;
    }
    // Said once, at the end of the cell. The grid's timing is never matched by name alone. In the selection the
    // line before this one says it of the load (`loadSaid`), so the cell there does not say it again.
    return loadByName && !loadSaid ? `${cell} (load matched by model name only)` : cell;
}

function matchesPlacementSummary(text: string, load: Xray3dModel["placement"]): boolean {
    const expected = load ? `${load.tensorOverrides ? "Up to " : ""}${load.gpuLayers} of ${load.totalLayers} layers on a GPU` : "GPU placement not reported";
    return text.includes(expected) && text.includes("approximate layer split") === !!load?.tensorOverrides &&
        text.includes("from the load options") === (load?.offloadSource === "requested") &&
        text.includes("adapter gpu:2") === !!load?.adapterId && text.includes(", all requested") === (load?.gpuLayersRequested === -1) &&
        text.includes("load matched by model name only") === !!load?.nameOnly;
}

/**
 * What a sentence says of every model, and when that is true. A sentence with "each model" or "every model" that
 * none of these knows is itself a break, so a new one cannot be added without its rule.
 */
const OF_EVERY: { said: RegExp; holds(c: Case): boolean; why: string }[] = [
    { said: /Left to right in each model: embeddings/, holds: (c) => c.drawn.length > 1 && c.drawn.every(tensorsMode), why: "not every drawn model has a tensor list" },
    {
        said: /Rows of each model, back to front: /,
        holds: (c) => c.drawn.length > 1 && c.drawn.every(tensorsMode) && new Set(c.layout.models.filter((m) => m.mode === "tensors").map((m) => m.rows.join(", "))).size === 1,
        why: "not every drawn model has those rows",
    },
    { said: /each model's own|max per model|the maximum of each model/, holds: (c) => c.drawn.length > 1 && c.drawn.every((s) => s.scale.by === "faults"), why: "not every drawn model is coloured by hard faults" },
    { said: /One block per tensor of each model file shown/, holds: (c) => c.drawn.every(tensorsMode), why: "not every drawn model has a block per tensor" },
    { said: /One block per layer cell of each model file shown/, holds: (c) => c.drawn.length > 0 && c.drawn.every((s) => !tensorsMode(s)), why: "not every drawn model has a block per layer cell" },
    { said: /each model in the order of its file/, holds: () => true, why: "" },
    { said: /to list every model\./, holds: (c) => c.only !== null, why: "said without a filter" },
];

export const RULES: Rule[] = [
    {
        name: "placement words belong to their model, preserve their source and bounds, and survive table filtering",
        check(c) {
            const out: string[] = [];
            for (const s of c.shown) {
                const load = s.model.placement;
                const own = [c.segments.get(s.model.key) ?? "", ...c.said.filter((t) => t.of === s.model.key && t.where === "row facts").map((t) => t.text)];
                for (const text of own) {
                    if (!matchesPlacementSummary(text, load)) {
                        out.push(`${s.label}: ${text} (placement summary differs from the load)`);
                    }
                }
                const mismatch = [...(s.model.execution?.values() ?? [])].some((run) => run.disagreement);
                if (c.words.notices.some((n) => n.id === "placement-disagreement" && n.model === s.model.key) !== mismatch) out.push(`${s.label}: disagreement notice does not match timing`);
            }
            return out;
        },
    },
    {
        name: "every row reports its own load placement, execution device and disagreement",
        check(c) {
            const out: string[] = [];
            const tableRows = new Set(c.words.table.rows);
            let columnExpected = false;
            for (const s of c.shown) {
                s.rows.forEach((row, index) => {
                    const expected = expectedPlacementCell(s.model, index);
                    if (tableRows.has(row)) {
                        columnExpected ||= expected !== "not reported";
                        const actual = c.words.table.placementText(row);
                        if (actual !== expected) out.push(`${s.label} / ${row.name} cell: "${actual}", expected "${expected}"`);
                    }
                    // Scene selections can belong to a model that the table filter excludes.
                    const facts = c.words.rowFacts(row);
                    const placement = facts.filter((f) => /Load placement:| ran on |differs from load placement/.test(f));
                    const wantLine = s.model.placement ? `Load placement: ${expectedPlacementCell(s.model, index, true)}` : undefined;
                    const byName = facts.join(" · ").split("matched by model name only").length - 1;
                    if (placement.length !== Number(wantLine !== undefined) || placement[0] !== wantLine || byName !== Number(!!s.model.placement?.nameOnly) ||
                        facts[0] !== `model ${s.label}` || !facts.some((f) => matchesPlacementSummary(f, s.model.placement))) {
                        out.push(`${s.label} / ${row.name} facts: "${facts.join(" · ")}", expected placement "${expected}"`);
                    }
                });
            }
            if (hasPlacementColumn(c.words.table.rows) !== columnExpected) out.push("placement column visibility differs from its listed rows' evidence");
            return out;
        },
    },
    {
        name: "the key and the legend explain exactly the marks the scene draws, a block without a stripe among them, and the scroll cue names the placement column",
        check(c) {
            const out: string[] = [];
            // From the fixture's own cells, not from the rows' placement: what each drawn block is at load.
            const cells = c.drawn.flatMap((s) => s.rows.map((_, index) => ({ s, cell: expectedPlacementCell(s.model, index) })));
            const gpu = (cell: string): boolean => cell.startsWith("GPU") || cell.startsWith("CPU and GPU");
            const scene = c.spec.scene === "webgl";
            const stripe = scene && cells.some((x) => gpu(x.cell));
            const cross = scene && c.drawn.some((s) => [...(s.model.execution?.values() ?? [])].some((run) => run.disagreement));
            const legend = (what: string): string[] => c.words.legend.filter((e) => e.what === what).map((e) => e.text);
            const key = (what: string): string[] => c.words.keyMarks.filter((e) => e.what === what).map((e) => e.text);
            if (key("x3d-sw-placement").join("|") !== (stripe ? "GPU at load" : "") || legend("x3d-sw-placement").length !== Number(stripe)) {
                out.push(`stripe: key "${key("x3d-sw-placement").join("|")}", legend "${legend("x3d-sw-placement").join("|")}", drawn: ${stripe}`);
            }
            if (key("x3d-sw-disagreement").join("|") !== (cross ? "ran elsewhere" : "") || legend("x3d-sw-disagreement").length !== Number(cross)) {
                out.push(`X: key "${key("x3d-sw-disagreement").join("|")}", legend "${legend("x3d-sw-disagreement").join("|")}", drawn: ${cross}`);
            }
            // Several models are drawn one mark per layer, and the legend says where the mark is.
            const perLayer = c.drawn.length > 1;
            for (const text of [...legend("x3d-sw-placement"), ...legend("x3d-sw-disagreement")]) {
                if (/a layer:/.test(text) !== perLayer) out.push(`legend: ${text} (${c.drawn.length} models drawn)`);
            }
            const plain = cells.filter((x) => !gpu(x.cell));
            // The key says of a block without a stripe what it can be among the blocks drawn.
            const kinds = [...(plain.some((x) => x.cell.startsWith("CPU")) ? ["CPU"] : []), ...(plain.some((x) => !x.cell.startsWith("CPU")) ? ["not reported"] : [])];
            const wantKey = stripe && plain.length > 0 ? `no stripe: ${kinds.join(" or ")}` : "";
            if (key("x3d-sw-no-placement").join("|") !== wantKey) out.push(`no stripe in the key: "${key("x3d-sw-no-placement").join("|")}", expected "${wantKey}"`);
            if (c.words.keyMarks.length !== Number(stripe) + Number(cross) + Number(wantKey !== "")) out.push(`key marks: ${c.words.keyMarks.map((e) => e.text).join(" | ")}`);
            const none = legend("x3d-sw-no-placement");
            if (none.length !== Number(stripe && plain.length > 0)) {
                out.push(`no stripe: "${none.join("|")}" with ${plain.length} blocks without a stripe, stripes drawn: ${stripe}`);
            } else if (none.length === 1) {
                const text = none[0]!;
                const onCpu = plain.some((x) => x.cell.startsWith("CPU"));
                const unknown = plain.filter((x) => !x.cell.startsWith("CPU"));
                const whole = [...new Set(unknown.filter((x) => !x.s.model.placement).map((x) => x.s.label))];
                const partly = unknown.some((x) => !!x.s.model.placement);
                const why = unknown.length === 0 ? []
                    : !partly ? [`placement not reported for ${whole.join("; ")}`]
                    : [`placement not reported for that block${whole.length > 0 ? ` (none reported for ${whole.join("; ")})` : ""}`];
                const want = `No stripe: ${[...(onCpu ? ["on the CPU at load"] : []), ...why].join(", or ")}`;
                if (text !== want) out.push(`no stripe: "${text}", expected "${want}"`);
            }
            const column = hasPlacementColumn(c.words.table.rows);
            if (c.words.table.scrollCue.includes("GPU / CPU") !== column || !c.words.table.scrollCue.includes("layer, group")) {
                out.push(`scroll cue: "${c.words.table.scrollCue}" with the placement column ${column ? "listed" : "absent"}`);
            }
            return out;
        },
    },
    {
        name: "what is said of each or every model holds for every model drawn",
        check(c) {
            const out: string[] = [];
            for (const t of c.said) {
                const known = OF_EVERY.filter((r) => r.said.test(t.text));
                for (const r of known) {
                    if (!r.holds(c)) {
                        out.push(broke(t, r.why));
                    }
                }
                if (known.length === 0 && /\b(each|every|all) models?\b/i.test(t.text.replace(/"All"/g, ""))) {
                    out.push(broke(t, "a sentence about every model that no rule knows"));
                }
            }
            return out;
        },
    },
    {
        name: "no sentence speaks of one model, one model file or one session",
        check(c) {
            return c.said.filter((t) => /\bthis session\b|\bthe model file\b|\bthe model\b|\bthis model\b/i.test(t.text)).map((t) => broke(t, "the singular, with several models in view"));
        },
    },
    {
        name: "what is said of the table is what the table lists",
        check(c) {
            const out: string[] = [];
            const rows = c.words.table.rows;
            const inTable = (s: ShownModel): boolean => s.rows.length > 0 && (c.only === null || c.only.model.key === s.model.key);
            const listedModels = c.shown.filter(inTable);
            const want = c.only ? c.only.rows : c.shown.flatMap((s) => s.rows);
            if (rows.length !== want.length || rows.some((r, i) => r !== want[i])) {
                out.push("table rows: not the rows of the models listed");
            }
            for (const t of c.said) {
                if (/filtered to /.test(t.text) && (c.only === null || !t.text.includes(`filtered to ${c.only.label}`))) {
                    out.push(broke(t, c.only === null ? "no filter is set" : `the filter is ${c.only.label}`));
                }
                if (/listed together in the table/.test(t.text) && !(c.only === null && listedModels.length === c.shown.length)) {
                    out.push(broke(t, `${listedModels.length} of ${c.shown.length} models have rows in the table`));
                }
                const some = /(\d+) listed in the table \((\d+) ha(?:s|ve) nothing to list\)/.exec(t.text);
                if (some && !(c.only === null && Number(some[1]) === listedModels.length && Number(some[2]) === c.shown.length - listedModels.length && listedModels.length > 0)) {
                    out.push(broke(t, `${listedModels.length} of ${c.shown.length} models have rows in the table`));
                }
                if (/is the whole view|has the same data;|lists every tensor with/.test(t.text) && c.only !== null) {
                    out.push(broke(t, "the table is filtered"));
                }
            }
            // Per model: "The table below lists every tensor." exactly for a model whose tensors are in the table.
            const tensors = listedModels.filter(tensorsMode).length;
            const cells = listedModels.length - tensors;
            if (count(c.words.summary, "The table below lists every tensor.") !== tensors || count(c.words.summary, "The table below lists every cell.") !== cells) {
                out.push(broke({ where: "summary", text: c.words.summary }, `the table lists the tensors of ${tensors} and the cells of ${cells} models`));
            }
            for (const [key, part] of c.segments) {
                const s = c.shown.find((m) => m.model.key === key)!;
                if (/The table below lists every/.test(part) !== inTable(s)) {
                    out.push(broke({ where: "summary", text: part }, inTable(s) ? "its rows are in the table and it does not say so" : "its rows are not in the table"));
                }
            }
            // The caption, the count line and the empty table.
            const ofWhom = c.only ? c.only.label : listedModels.length === 1 ? listedModels[0]!.label : listedModels.length === 0 ? "the models shown" : `the ${listedModels.length} models shown`;
            if (!c.words.table.caption.includes(` of ${ofWhom} at the replay cursor.`)) {
                out.push(broke({ where: "table caption", text: c.words.table.caption }, `the table lists ${ofWhom}`));
            }
            const t = rows.filter((r) => r.bytes !== null).length;
            const l = rows.length - t;
            const counted = /^(?:(\d+) tensors?)?(?: and )?(?:(\d+) layer cells?)? of (\d+) models?/.exec(c.words.table.count);
            if (rows.length === 0 ? c.words.table.count !== "" : !counted || Number(counted[1] ?? 0) !== t || Number(counted[2] ?? 0) !== l || Number(counted[3]) !== listedModels.length) {
                out.push(broke({ where: "table count", text: c.words.table.count }, `the table lists ${t} tensors and ${l} layer cells of ${listedModels.length} models`));
            }
            if (c.words.table.count.includes("model and file order") === c.spec.sorted && rows.length > 0) {
                out.push(broke({ where: "table count", text: c.words.table.count }, c.spec.sorted ? "the table is sorted" : "the table is in model and file order"));
            }
            const title = t > 0 && l > 0 ? "Tensors and layers" : l > 0 ? "Layers" : "Tensors";
            if (c.words.table.title !== title) {
                out.push(broke({ where: "table title", text: c.words.table.title }, `the table lists ${t} tensors and ${l} layer cells`));
            }
            if (c.words.table.nameHead !== (t > 0 && l > 0 ? "Tensor or layer" : null)) {
                out.push(`table name head: "${c.words.table.nameHead ?? "the mode's own"}" (the table lists ${t} tensors and ${l} layer cells)`);
            }
            if (c.words.table.empty.includes(" of ") !== (c.only !== null) || (c.only !== null && !c.words.table.empty.includes(` of ${c.only.label} `))) {
                out.push(broke({ where: "table empty", text: c.words.table.empty }, "it names the filter exactly when one is set"));
            }
            return out;
        },
    },
    {
        name: "what is said of the scene is said where there is a scene, and counts the models that have blocks",
        check(c) {
            const out: string[] = [];
            const scene = c.spec.scene === "webgl";
            const n = c.shown.length;
            const drawn = c.drawn.length;
            for (const t of c.said) {
                if (t.where === "lede") {
                    continue; // What a block is: the tab's own sentence, the same with and without a picture.
                }
                if (!scene && /\bdraw(?:n|s)?\b|one behind another|back to front|Outline: |Pin above|Block length|Left to right|Column beside|\bslab\b|\bblocks? (?:are|is) hidden\b/i.test(t.text)) {
                    out.push(broke(t, `said of a scene, and there is none (${c.spec.scene})`));
                }
                if (/drawn one behind another/.test(t.text) && !(drawn === n && n > 1)) {
                    out.push(broke(t, `${drawn} of ${n} models have blocks`));
                }
                const some = /(\d+) drawn \((\d+) ha(?:s|ve) nothing to draw\)/.exec(t.text);
                if (some && !(Number(some[1]) === drawn && Number(some[2]) === n - drawn && drawn > 0)) {
                    out.push(broke(t, `${drawn} of ${n} models have blocks`));
                }
                const behind = /the models one behind another \((.+)\)/.exec(t.text);
                if (behind && !(drawn > 1 && behind[1] === c.drawn.map((s) => s.label).join("; "))) {
                    out.push(broke(t, `the models with blocks are ${c.drawn.map((s) => s.label).join("; ") || "none"}`));
                }
                const shownOf = /^(\d+) of (\d+) models shown, (\d+) with nothing to (?:draw|show)$/.exec(t.text);
                if (t.where === "facts" && !(drawn === n ? t.text === `${n} models shown` : shownOf && Number(shownOf[1]) === drawn && Number(shownOf[2]) === n && Number(shownOf[3]) === n - drawn)) {
                    out.push(broke(t, `${drawn} of ${n} models have rows`));
                }
                if (/in the Resident tones/.test(t.text) && t.where.startsWith("key")) {
                    const inResident = c.drawn.filter((s) => s.reason !== null).length;
                    if (!new RegExp(`^(?:.*; )?${inResident} models? in the Resident tones`).test(t.text) || inResident === 0) {
                        out.push(broke(t, `${inResident} models with blocks are in the Resident tones`));
                    }
                }
            }
            // The fault pin is listed exactly while a block can have one: a scene, and a traced model with a tensor list.
            const pinned = c.drawn.filter((s) => tensorsMode(s) && faultsTraced(s.model));
            if (c.words.legend.some((e) => e.text.startsWith("Pin above a block")) !== (scene && pinned.length > 0)) {
                out.push(`legend: the pin line is ${scene && pinned.length > 0 ? "missing" : "listed"} (${pinned.length} models with blocks can have a pin, scene ${c.spec.scene})`);
            }
            if (c.spec.scene === "none" && c.words.canvasNote !== "") {
                out.push(broke({ where: "canvas note", text: c.words.canvasNote }, "there is no canvas to put a note in"));
            }
            // With a scene the legend says how the models with blocks stand, when there is more than one.
            if (scene && drawn > 1 && !c.words.legend.some((e) => e.text.startsWith("Back to front: the models one behind another"))) {
                out.push("legend: nothing says how the models stand");
            }
            const map = scene ? `3D memory map of ${drawn} ${drawn === 1 ? "model" : "models"}` : "3D memory map";
            const nothing = scene && n > drawn ? `. ${n - drawn} ${n - drawn === 1 ? "model has" : "models have"} nothing to draw.` : "";
            if (c.words.canvasLabel !== map + nothing) {
                out.push(broke({ where: "canvas label", text: c.words.canvasLabel }, `${drawn} of ${n} models have blocks, scene ${c.spec.scene}`));
            }
            return out;
        },
    },
    {
        name: "a model has one name everywhere, and no two models have the same",
        check(c) {
            const out: string[] = [];
            const labels = c.shown.map((s) => s.label);
            if (new Set(labels).size !== labels.length) {
                out.push(`names: ${labels.join(" | ")} (two models with one name)`);
            }
            for (const s of c.shown) {
                const label = s.label;
                if (!c.segments.has(s.model.key)) {
                    out.push(broke({ where: "summary", text: c.words.summary }, `it does not call the model ${label}`));
                }
                if (!c.words.legend.some((e) => e.what === "model" && e.text.startsWith(`${label}: `))) {
                    out.push(`legend: no line of ${label}`);
                }
                if (s.rows.some((r) => r.model?.label !== label)) {
                    out.push(`table: a Model cell of ${label} under another name`);
                }
                for (const t of c.said.filter((x) => x.of === s.model.key && x.where.startsWith("notice"))) {
                    if (!t.text.startsWith(`${label}: `)) {
                        out.push(broke(t, `it does not begin with ${label}`));
                    }
                }
                for (const t of c.said.filter((x) => x.of === s.model.key && x.where === "row facts")) {
                    if (!t.text.startsWith(`model ${label} · `)) {
                        out.push(broke(t, `it does not begin with model ${label}`));
                    }
                }
            }
            if (c.spec.scene === "webgl") {
                const inScene = c.said.filter((t) => t.where === "scene name").map((t) => t.text);
                // A model whose load reported no placement says so after its name, exactly while another model's did.
                const reported = c.drawn.some((s) => !!s.model.placement);
                const note = ` · ${LABEL_NO_PLACEMENT}`;
                const named = c.drawn.every(({ label, model }, i) => {
                    const whole = inScene[i] ?? "";
                    if (whole.endsWith(note) !== (reported && !model.placement)) return false;
                    const name = whole.endsWith(note) ? whole.slice(0, -note.length) : whole;
                    if (label.length <= MODEL_LABEL_MAX) return name === label;
                    // The grid's long twins share a file and differ by mapping. Check their visible ends independently of the layout cut.
                    const [start, end] = name.split("…");
                    return name.length <= MODEL_LABEL_MAX && !!start && !!end && label.startsWith(start) && label.endsWith(end) && end.endsWith(` · mapping ${model.mapping}`);
                });
                if (!named || new Set(inScene).size !== inScene.length || inScene.length !== c.drawn.length) {
                    out.push(`scene names: ${inScene.join(" | ")} (the models with blocks are ${c.drawn.map((s) => s.label).join(" | ")})`);
                }
            }
            if (c.only) {
                const naming = c.said.filter((t) => /filtered to /.test(t.text));
                for (const t of naming) {
                    if (!t.text.includes(`filtered to ${c.only.label}`)) {
                        out.push(broke(t, `the filter is ${c.only.label}`));
                    }
                }
            }
            // A sentence that lists models by name lists them by these names.
            for (const t of c.said) {
                const who = /^Hard faults: not traced for (.+?)\. /.exec(t.text);
                if (who) {
                    const untraced = c.drawn.filter((s) => !faultsTraced(s.model)).map((s) => s.label);
                    if (who[1] !== listed(untraced)) {
                        out.push(broke(t, `the untraced models with blocks are ${listed(untraced)}`));
                    }
                }
            }
            const namesOf = (of: readonly ShownModel[]): string => listed(of.map((s) => s.label));
            const tensors = c.drawn.filter(tensorsMode);
            const cells = c.drawn.filter((s) => !tensorsMode(s));
            const pinned = tensors.filter((s) => faultsTraced(s.model));
            const byFaults = c.drawn.filter((s) => s.scale.by === "faults");
            const cellLines = [...new Set(cells.map((s) => s.model.layerBucket))].map((b) => namesOf(cells.filter((s) => s.model.layerBucket === b)));
            const NAMED: { said: RegExp; want: string[]; what: string }[] = [
                { said: /^Left to right in (.+?): embeddings/, want: ["each model", namesOf(tensors)], what: "the models with a tensor list" },
                { said: /^Rows of (.+?), back to front: /, want: ["each model", namesOf(tensors)], what: "the models with a tensor list" },
                { said: /^Block length in (.+?), front to back: /, want: [namesOf(tensors)], what: "the models with a tensor list" },
                { said: /^Left to right in (.+?): one slab per layer/, want: cellLines, what: "the models with layer cells of one size" },
                { said: /^Pin above a block of (.+?): /, want: pinned.length < c.drawn.length ? [namesOf(pinned)] : [], what: "the traced models with a tensor list" },
                { said: /^Colour of (.+?): hard faults/, want: byFaults.length === 1 || byFaults.length < c.drawn.length ? [namesOf(byFaults)] : [], what: "the models coloured by hard faults" },
                { said: /hard faults against the maximum of (.+)$/, want: byFaults.length === 1 ? [namesOf(byFaults)] : [], what: "the one model coloured by hard faults" },
                { said: /hard faults of (.+?), each against its own maximum$/, want: byFaults.length > 1 && byFaults.length < c.drawn.length ? [namesOf(byFaults)] : [], what: "the models coloured by hard faults" },
                { said: /^Resident tones \((.+?)\): /, want: [c.drawn.filter((s) => s.reason !== null).map((s) => s.label).join("; ")], what: "the models in the Resident tones" },
            ];
            for (const t of c.said) {
                for (const n of NAMED) {
                    const who = n.said.exec(t.text);
                    if (who && !n.want.includes(who[1]!)) {
                        out.push(broke(t, `${n.what} are ${n.want.join(" | ") || "none"}`));
                    }
                }
            }
            // The plain forms, without names, only where they are true of every model with blocks.
            for (const t of c.said) {
                if (/^Block length, front to back: /.test(t.text) && cells.length > 0) {
                    out.push(broke(t, `${namesOf(cells)} has layer cells, whose length is not a size`));
                }
                if (/^Pin above a block: /.test(t.text) && pinned.length !== c.drawn.length) {
                    out.push(broke(t, `only the blocks of ${namesOf(pinned) || "no model"} can have a pin`));
                }
            }
            for (const g of c.words.gpu) {
                const who = /^(?:process|X-ray instance) of (.+?)(?: \(process id not in view\))?$/.exec(g.of);
                if (!who || !c.shown.some((s) => who[1]!.includes(s.label))) {
                    out.push(broke({ where: "gpu entry", text: g.of }, "it names no model shown"));
                }
            }
            return out;
        },
    },
    {
        name: "no number and no 'none' for what a model does not report",
        check(c) {
            const out: string[] = [];
            for (const s of c.shown) {
                const own = [
                    ...c.said.filter((t) => t.of === s.model.key),
                    ...c.words.legend.filter((e) => e.what === "model" && e.text.startsWith(`${s.label}: `)).map((e) => ({ where: "legend model", text: e.text })),
                    ...(c.segments.has(s.model.key) ? [{ where: "summary", text: c.segments.get(s.model.key)! }] : []),
                ];
                const totals = s.rows.some((r: MemoryRow) => r.faults !== null);
                for (const t of own) {
                    if (!totals && /hard-fault total \d|hard faults \d|\d+ tensors? faulted|Colour by hard faults \(max/.test(t.text)) {
                        out.push(broke(t, "the model has no hard-fault totals"));
                    }
                    if (s.model.mode !== "tensors" && /no (?:residency )?change in view|\bago\b|Colour by last residency change/.test(t.text)) {
                        out.push(broke(t, "the model reports no change times"));
                    }
                    if (s.rows.length === 0 && /\d+ (?:tensors?|layer cells?)\b|resident \d|\d+%/.test(t.text) && !/X-ray's last sample/.test(t.text)) {
                        out.push(broke(t, "the model has no rows"));
                    }
                }
            }
            const byFaults = c.drawn.filter((s) => s.scale.by === "faults");
            for (const t of c.said) {
                if (/no hard faults recorded/i.test(t.text) && !(byFaults.length > 0 && byFaults.every((s) => s.scale.faultMax === 0))) {
                    out.push(broke(t, "said of models that have totals above zero, or of none"));
                }
            }
            return out;
        },
    },
    {
        // The linked focus (src/focus/words.ts) is worded apart from `shownWords`. Each model shown is taken in turn
        // as the one model file X-ray links (by the model's name alone), with the focus on a layer it has, on one it
        // does not have and on the model as a whole. Sentences of a state whose place starts with "linked focus" are
        // judged for IDs too.
        name: "the words of the linked focus name a layer its model file has, and never a key",
        check(c) {
            const out: string[] = [];
            const keys = c.shown.flatMap((s) => [s.model.key, `${s.model.instance}#`]);
            const keyed = (t: Said): void => {
                const key = keys.find((k) => t.text.includes(k));
                if (key !== undefined || /layer-slot:|\bundefined\b|\bnull\b|\bNaN\b/.test(t.text)) {
                    out.push(broke(t, `it carries ${key !== undefined ? `the key ${key}` : "a value that is not a word"}`));
                }
            };
            c.said.filter((t) => t.where.startsWith("linked focus")).forEach(keyed);
            for (const s of c.shown) {
                const model: Xray3dModel = { ...s.model, siModel: "linked-model" };
                const loaded: FocusModel = { node: model.node, synthetic: true, instance: "si-1", modelInstanceId: "mi-1", name: "linked-model" };
                const models = c.shown.map((o) => (o === s ? model : o.model));
                const listed = models.map((m) => ({ model: m, synthetic: true }));
                const slot = c.layout.models.find((m) => m.key === model.key);
                for (const layer of [0, 1, 99, null]) {
                    const focus: Focus = { model: loaded, layer, from: "inference" };
                    const place = memoryFocusPlace(focus, [loaded], listed, models, true, c.layout);
                    const outlined = c.spec.scene === "webgl" && place.blocks.length > 0;
                    const words = focusWords({ tab: "memory", focus, target: place.target, link: memoryLinkState(listed, [loaded]), outlined, several: true });
                    const where = `linked focus on ${layer === null ? "the model" : `layer ${layer}`} of ${s.label}`;
                    const chip: Said = { where: `${where}, chip`, text: words.chip };
                    [chip, { where: `${where}, chip label`, text: words.chipLabel }, { where: `${where}, readout`, text: words.readout }, { where: `${where}, legend`, text: words.legend }].forEach(keyed);
                    if (words.readout !== "Linked to linked-model in 3D Inference (matched by model name only).") {
                        out.push(broke({ where: `${where}, readout`, text: words.readout }, "the model file is linked, by its name alone"));
                    }
                    const target = place.target;
                    const has = layer !== null && s.rows.length > 0 && layer < model.layerCount;
                    if (layer === null) {
                        if (target?.kind !== "model" || words.chip !== "linked: model linked-model" || place.blocks.length > 0) {
                            out.push(broke(chip, "a focus on the model as a whole names the model and frames nothing"));
                        }
                    } else if (!has) {
                        // "Not in this model" is said only against the layer count X-ray reports for the file; a
                        // file with no rows in view and no count may have the layer, and is not said to lack it.
                        const beyond = model.layerCount > 0 && layer >= model.layerCount;
                        const want = beyond
                            ? `linked: layer ${layer} (not in this model: it has ${model.layerCount} ${model.layerCount === 1 ? "layer" : "layers"})`
                            : `linked: layer ${layer} (no blocks for it in view)`;
                        if (target?.kind !== (beyond ? "no-layer" : "no-place") || place.blocks.length > 0 || words.chip !== want) {
                            out.push(broke(chip, beyond ? `${s.label} reports ${model.layerCount} layers` : `${s.label} reports no layer count that rules layer ${layer} out`));
                        }
                    } else if (target?.kind !== "layer" || !slot) {
                        out.push(broke(chip, `${s.label} has layer ${layer} and blocks for it`));
                    } else {
                        if (target.from > layer || target.to < layer || target.to >= model.layerCount || words.chip !== `linked: ${layerRangeText(target.from, target.to)}`) {
                            out.push(broke(chip, `layer ${layer} is not in the layers named`));
                        }
                        if ((target.to > target.from) !== (model.mode === "layers" && model.layerBucket > 1)) {
                            out.push(broke(chip, "a range of layers is a layer cell of several layers"));
                        }
                        // The blocks framed are the model's own, and all of them are in the layer's column.
                        const own = place.blocks.every((i) => i >= slot.first && i < slot.first + slot.count);
                        const column = place.blocks.every((i) => {
                            const col = c.layout.columns[c.layout.blocks[i]!.column]!;
                            return col.kind === "layer" && col.layer === target.from;
                        });
                        const all = c.layout.blocks.filter((b, i) => {
                            const col = c.layout.columns[b.column]!;
                            return i >= slot.first && i < slot.first + slot.count && col.kind === "layer" && col.layer === target.from;
                        }).length;
                        if (place.blocks.length === 0 || !own || !column || place.blocks.length !== all) {
                            out.push(broke(chip, `the blocks framed are not the blocks of that layer in ${s.label}`));
                        }
                    }
                    if ((words.legend !== "") !== outlined) {
                        out.push(broke({ where: `${where}, legend`, text: words.legend }, outlined ? "the frame is drawn and the legend does not say what it is" : "no frame is drawn"));
                    }
                    if (words.legend !== "" && target?.kind === "layer" && words.legend.includes("layer cell") !== target.to > target.from) {
                        out.push(broke({ where: `${where}, legend`, text: words.legend }, "a layer cell is said of several layers only"));
                    }
                }
            }
            return out;
        },
    },
];
