/**
 * Every sentence of the 3D Memory tab while several models are shown ("Show: All models"), from one pure function,
 * `shownWords`. The panel writes these and nothing of its own, so a test can hold all the text of a state together
 * to its rules (tests/xray3d/show-words.test.ts, the rules in tests/xray3d/words-grid.ts): what is said of every
 * model is true of every model drawn, no sentence speaks of "the model" or "this session", what is said of the
 * table is what the table lists, what is said of the scene is said only where there is one, a model has one name
 * everywhere, and no number is given for what a model does not report.
 *
 * No DOM and no three.js. The one-model view does not come through here.
 */
import type { XrayGpuAdapter } from "../xray/model";
import type { MemoryLayout } from "./layout";
import type { Xray3dModel } from "./model";
import { canvasNoteText, COLOUR_LABEL, faultLegendText, faultsTraced, hasPlacementColumn, latestSample, placementCellText, placementKey, placementLegend, placementSummary, rowFacts, tableScrollCue, UNTRACED_TEXT, type ColourKey, type MemoryNotice, type MemoryRow } from "./readout";
import {
    gpuLegendText,
    gpuListTitle,
    gpuOwnerText,
    modelsListed,
    namesList,
    shownColourKey,
    shownColourLegend,
    shownColourReasons,
    shownCountText,
    shownEmptyText,
    shownFactsText,
    shownLede,
    shownModelLines,
    shownNotices,
    shownResidentTones,
    shownSummary,
    shownTableOf,
    type GpuOwner,
    type ShownGpu,
    type ShownModel,
} from "./showAll";
import { TONES, type Xray3dColourBy } from "./tones";

/** Whether there is a picture: "webgl" a scene is drawn; "none" the browser has no WebGL 2; "lost" the 3D context is lost. */
export type ShownScene = "webgl" | "none" | "lost";

/** The state of the view of several models: everything its words depend on. */
export interface ShownWordsInput {
    /** The models in view, in drawn order, with their rows, scales and names (`showModels`). */
    shown: readonly ShownModel[];
    /** The mode of "Colour by" that is shown. */
    by: Xray3dColourBy;
    /** Every listed model (the picker's): the unmapped ones are named in the legend. */
    listed: readonly Xray3dModel[];
    /** The short name of every listed model (`modelShortLabels`). */
    labels: ReadonlyMap<string, string>;
    synthetic: (model: Xray3dModel) => boolean;
    scene: ShownScene;
    /** The model the table is filtered to ("Table rows"); null for every model. */
    only: ShownModel | null;
    /** True while the table is in a sort the user chose, false in model and file order. */
    sorted: boolean;
    /** Whose GPU memory is reported, one per process of the models shown (`gpuOwners`). */
    owners: readonly GpuOwner[];
    /** The GPU columns of the scene (`shownGpu`). */
    gpuShown: readonly ShownGpu[];
    /** The layout of the scene (`layoutModels`): what is drawn where. */
    layout: Pick<MemoryLayout, "mode" | "blocks" | "gpu" | "models">;
    reducedMotion: boolean;
    /** The legend's entry for the frame around the linked layer (`focusWords` of src/focus/words.ts); absent or "" while none is drawn. */
    linkedLegend?: string;
}

/** One entry of the legend: a sentence ("text", with what it is about), or words beside a swatch. */
export interface LegendEntry {
    kind: "text" | "swatch" | "resident";
    /** "text": what the sentence is about (`data-legend`). "swatch": the swatch's class. "resident": the tone's name. */
    what: string;
    text: string;
}

/** The words of the table of several models. */
export interface ShownTableWords {
    placementText: typeof placementCellText;
    /** The sample a tensor's last-change tooltip measures from, even with a table filter. */
    changeSample: string;
    /** The rows listed: every model's, or the rows of the model the table is filtered to. */
    rows: readonly MemoryRow[];
    mode: "tensors" | "layers";
    title: string;
    caption: string;
    /** The line beside the title, without the scroll cue; "" for no rows. */
    count: string;
    /** Added to `count` while the table is wider than its box: the columns out of sight, "GPU / CPU" among them when the table has it. */
    scrollCue: string;
    /** In place of the table when it has no rows. */
    empty: string;
    /** The `title` of the "File order" button. */
    fileOrderTitle: string;
    /** The head of the name column while the rows are tensors and layer cells; null for the mode's own ("Tensor", "Layers"). */
    nameHead: string | null;
}

/** Every sentence of the view of several models. */
export interface ShownWords {
    /** Hover and selection facts in the row's own model scale. */
    rowFacts(row: MemoryRow): string[];
    /** The sentence under the tab's title. */
    lede: string;
    /** Per mode of "Colour by", why it is disabled (null: it can be chosen). */
    colourReasons: (string | null)[];
    /** The line beside the picker. */
    facts: string;
    notices: (MemoryNotice & { model?: string })[];
    /** The canvas's `aria-label`. */
    canvasLabel: string;
    /** The note in the middle of the canvas; "" for none. */
    canvasNote: string;
    /** The key in the canvas frame, and whether it is on the page. */
    key: ColourKey;
    keyShown: boolean;
    /** The marks the key explains beside the tones (a swatch class and short words); none without a scene or without marks. */
    keyMarks: { what: string; text: string }[];
    legend: LegendEntry[];
    /** The canvas's description. */
    summary: string;
    gpuTitle: string;
    /** The entries of the GPU list: the adapter and whose memory it is. */
    gpu: { adapter: XrayGpuAdapter; of: string }[];
    table: ShownTableWords;
}

/** The `title` of the "File order" button while several models are shown. */
export const FILE_ORDER_TITLE_ALL = "Sort the table by model, and each model in the order of its file";

/**
 * The legend. What is in the scene only (how the models stand, the axes, the pin, the GPU columns, the outline) is
 * listed only while there is a scene; the colours, each model's line and the hard-fault tracing are the table's
 * too and are always listed. "Each model" is said only of what every model with blocks has, and only when there is
 * more than one: otherwise the models it is true of are named.
 */
function legendOf(input: ShownWordsInput): LegendEntry[] {
    const { shown, by, layout } = input;
    const scene = input.scene === "webgl";
    const words = shownColourLegend(by, shown);
    const coloured = layout.mode !== "empty";
    const unmapped = input.listed.filter((m) => m.unmapped).map((m) => input.labels.get(m.key) ?? m.modelFile);
    const names = (of: readonly ShownModel[]): string => namesList(of.map((s) => s.label));
    const drawn = shown.filter((s) => s.rows.length > 0);
    const tensors = drawn.filter((s) => s.model.mode === "tensors");
    const cells = drawn.filter((s) => s.model.mode === "layers");
    const untraced = drawn.filter((s) => !faultsTraced(s.model));
    // Only a tensor has a pin: X-ray's layer samples do not say which cell faulted since the last sample.
    const pinned = tensors.filter((s) => faultsTraced(s.model));
    const everyTensors = drawn.length > 1 && tensors.length === drawn.length;
    const rowsOf = layout.models.filter((m) => m.mode === "tensors").map((m) => m.rows.join(", "));
    const sameRows = rowsOf.every((r) => r === rowsOf[0]);
    const out: LegendEntry[] = [];
    const item = (what: string, text: string): void => void out.push({ kind: "swatch", what, text });
    const sentence = (what: string, text: string): void => void out.push({ kind: "text", what, text });
    if (coloured && words.lead !== "") {
        sentence("colour", words.lead);
    }
    for (const line of shownModelLines(by, shown, unmapped)) {
        sentence("model", line);
    }
    for (const s of shown) {
        if (s.model.placement) sentence("placement", `${s.label}: ${placementSummary(s.model.placement)}`);
    }
    if (scene) {
        // Several models are drawn one mark per layer (scene.ts, `placeMarks`).
        for (const mark of placementLegend(drawn.flatMap((s) => s.rows), drawn.length > 1)) item(mark.what, mark.text);
    }
    // A model the mode has no data for is in the Resident tones, which the key does not list in this mode.
    const residentTones = coloured ? shownResidentTones(shown) : null;
    if (residentTones) {
        sentence("resident-tones", residentTones.lead);
        for (const t of residentTones.entries) {
            out.push({ kind: "resident", what: TONES[t.tone]!, text: t.text });
        }
    }
    if (input.scene === "none") {
        // Without the canvas there is no key in its frame: the tones (the table uses them) are listed here.
        if (residentTones) {
            const names = drawn.filter((s) => s.scale.by === by).map((s) => s.label);
            sentence("mode-tones", `${COLOUR_LABEL[by]} tones (${names.join("; ")})`);
        }
        for (const t of words.tones) {
            item(`xray-${TONES[t.tone]!}`, t.text);
        }
        if (coloured && words.note !== "") {
            sentence("colour-note", words.note);
        }
    }
    if (scene && drawn.length > 1) {
        item("x3d-sw-models", `Back to front: the models one behind another (${drawn.map((s) => s.label).join("; ")})`);
    }
    if (scene && tensors.length > 0) {
        const where = everyTensors ? "each model" : names(tensors);
        item("x3d-sw-size", `Block length${cells.length > 0 ? ` in ${names(tensors)}` : ""}, front to back: tensor size (16× the bytes = 2× the length); 1 MiB or less is the shortest, 1 GiB or more the longest`);
        item("x3d-sw-axis", `Left to right in ${where}: embeddings, then the layers in order, then output`);
        item("x3d-sw-rows", sameRows ? `Rows of ${where}, back to front: ${rowsOf[0] ?? ""}` : `Rows, back to front: ${tensors.map((s, i) => `${s.label}: ${rowsOf[i] ?? ""}`).join("; ")}`);
        if (pinned.length > 0) {
            item("x3d-sw-fault", faultLegendText(input.reducedMotion, pinned.length === drawn.length ? "" : names(pinned), shown.length > 1));
        }
    }
    if (scene) {
        // One line per size of layer cell, as the one-model legend says it.
        for (const bucket of new Set(cells.map((s) => s.model.layerBucket))) {
            const of = cells.filter((s) => s.model.layerBucket === bucket);
            item("x3d-sw-axis", `Left to right in ${names(of)}: one slab per layer${bucket > 1 ? ` cell (${bucket} layers each)` : ""}, in order`);
        }
    }
    if (drawn.length > 0 && untraced.length === drawn.length) {
        // Said with or without WebGL, as for one model. No swatch: nothing is drawn for it.
        sentence("untraced", UNTRACED_TEXT);
    } else if (untraced.length > 0) {
        sentence("untraced", `Hard faults: not traced for ${names(untraced)}. Start ${untraced.length === 1 ? "its" : "their"} sonder-xray elevated with --hard-faults to mark faulting blocks.`);
    }
    if (scene && layout.gpu.length > 0) {
        item("x3d-sw-gpu", gpuLegendText(input.gpuShown.map((g) => g.owner)));
    }
    if (scene && layout.blocks.length > 0) {
        if (input.linkedLegend) {
            item("x3d-sw-linked", input.linkedLegend);
        }
        item("x3d-sw-selected", "Outline: the selected block");
    }
    return out;
}

function tableOf(input: ShownWordsInput): ShownTableWords {
    const only = input.only;
    const rows = only ? only.rows : input.shown.flatMap((s) => s.rows);
    const cells = rows.some((r) => r.bytes === null);
    const tensors = rows.some((r) => r.bytes !== null);
    const mode = cells && !tensors ? "layers" : "tensors";
    const title = cells && tensors ? "Tensors and layers" : mode === "layers" ? "Layers" : "Tensors";
    return {
        placementText: placementCellText,
        rows,
        mode,
        changeSample: latestSample(input.shown.length > 1),
        title,
        caption: `${title} of ${shownTableOf(rows, only ? only.label : null)} at the replay cursor. Activate a row to open its evidence event in the Inspector; Up and Down move between rows.`,
        count: shownCountText(rows, modelsListed(rows), input.sorted),
        scrollCue: tableScrollCue(hasPlacementColumn(rows)),
        empty: shownEmptyText(only ? only.label : null),
        fileOrderTitle: FILE_ORDER_TITLE_ALL,
        nameHead: cells && tensors ? "Tensor or layer" : null,
    };
}

/** Every sentence of the view of several models in the state `input`. */
export function shownWords(input: ShownWordsInput): ShownWords {
    const { shown, by, only } = input;
    const drawn = input.layout.models.filter((slot) => slot.count > 0).length;
    const empty = shown.length - drawn;
    const map = `3D memory map of ${drawn} ${drawn === 1 ? "model" : "models"}`;
    // Whose GPU memory is listed: every process of a model shown that reports an adapter.
    const reporting = input.owners.filter((o) => o.gpu.length > 0);
    return {
        rowFacts: (row) => rowFacts(row, shown.find((s) => s.model.key === row.model?.key)?.scale),
        lede: shownLede(by, shown),
        colourReasons: shownColourReasons(shown),
        facts: shownFactsText(shown),
        notices: shownNotices(shown, input.scene !== "none", only ? only.label : null),
        canvasLabel: input.scene !== "webgl" ? "3D memory map" : empty === 0 ? map : `${map}. ${empty} ${empty === 1 ? "model has" : "models have"} nothing to draw.`,
        // Without WebGL 2 there is no canvas to put a note in, and nothing is said of drawing.
        canvasNote:
            input.scene === "none"
                ? ""
                : canvasNoteText({ contextLost: input.scene === "lost", blocks: input.layout.blocks.length, gpu: input.layout.gpu.length, unmapped: false, filtered: only ? only.label : null }),
        key: shownColourKey(by, shown),
        keyShown: input.layout.mode !== "empty",
        keyMarks: input.scene === "webgl" ? placementKey(shown.flatMap((s) => s.rows)) : [],
        legend: legendOf(input),
        summary: shownSummary(shown, input.synthetic, input.scene === "webgl", only),
        gpuTitle: gpuListTitle(reporting),
        gpu: reporting.flatMap((owner) => owner.gpu.map((adapter) => ({ adapter, of: gpuOwnerText(owner) }))),
        table: tableOf(input),
    };
}
