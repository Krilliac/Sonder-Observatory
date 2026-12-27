/**
 * 3D Memory tab (lazy chunk: this module and three.js load on first use).
 *
 * One block per GGUF tensor of the model Sonder X-ray watches, placed by
 * layer and tensor group, sized by bytes and coloured by how much of it is
 * resident in RAM at the replay cursor, or, by the "Colour by" switch, by its
 * cumulative hard faults or by the time since its residency last changed. The
 * scene is drawn by scene.ts from the layout of layout.ts; this module owns
 * the DOM around it: the model picker, the "Show" switch (one model, or all
 * of them one behind another), the "Colour by" switch, the camera
 * buttons, the colour key inside the canvas frame, the
 * hover label, the selection readout under the canvas, the legend, the GPU
 * list and the tensor table (the text alternative of the canvas and the whole
 * view without WebGL).
 *
 * It reads the visible X-ray events and the linked Inference load and timing events.
 */
import { loadedModels, sameFocus, type Focus, type LoadedModel } from "../focus/focus";
import { FocusRow } from "../focus/focusRow";
import { FOCUS_CLEARED, focusWords, LINKED_MARK, type FocusWords } from "../focus/words";
import type { ObservatoryEvent } from "../protocol/events";
import { h } from "../renderer/dom";
import { fmtBytes, xrayMappingSuffix, xrayMappingTitle, type XrayGpuAdapter } from "../xray/model";
// The tone classes (.xray-cold ... .xray-full) of the flat Memory panel colour the legend and the table here too.
import "../xray/xray.css";
import { layoutKey, layoutModel, layoutModels, layoutModelsKey, type Bounds, type MemoryLayout } from "./layout";
import { historySlotLayers, updateHistory, verifyHistoryRowWithMerge, type HistoryRowMergeVerification, type HistoryState, type ModelHistory, type Xray3dView3d } from "./history";
import { layoutHistory, type HistoryLayout } from "./historyLayout";
import type { Xray3dHistoryHook } from "./historyHook";
import { HistoryTable, rowId } from "./historyTable";
import {
    allLayersText,
    canvasLabel,
    COLOUR_IN_HISTORY,
    COLOUR_IN_HISTORY_ID,
    historyLegend,
    historySummary,
    hoverCell,
    selectedCell,
    selectedSample,
    SELECT_PROMPT,
    SELECTION_GONE,
    tableCaption,
    tableCount,
    tableEmpty,
    TABLE_TITLE,
    viewReasonText,
    VIEW_LABEL,
    VIEW_MODES,
    VIEW_OPTIONS,
    VIEW_REASON_ID,
    VIEW_STATUS_AWAY,
    VIEW_STATUS_ID,
    type ViewDisabled,
} from "./historyWords";
import { xray3dStampAt, xray3dViewAt } from "../query/xray3dScrubIndex";
import { buildXray3dView, xray3dStamp, type Xray3dModel, type Xray3dView } from "./model";
import {
    buildRows,
    canvasNoteText,
    chooseModel,
    COLOUR_LABEL,
    COLOUR_LEDE,
    COLOUR_STATUS_ID,
    colourKey,
    colourLegend,
    colourReasonId,
    colourReasonText,
    colourScale,
    colourUnavailable,
    cullLabels,
    faultLegendText,
    faultsTraced,
    FILE_ORDER,
    focusOfMemoryPick,
    hasPlacementColumn,
    labelsStamp,
    memoryFocusColumn,
    memoryFocusPlace,
    memoryLinkState,
    memoryNotices,
    modelFacts,
    modelOptionLabels,
    nextSort,
    placementKey,
    placementLegend,
    resolveColourBy,
    rowFacts,
    rowTone,
    sortRows,
    summaryText,
    tableCountText,
    UNTRACED_TEXT,
    XRAY3D_HINT,
    type ColourScale,
    type LinkedSide,
    type MemoryFocusPlace,
    type MemoryRow,
    type ProjectedLabel,
    type SortState,
} from "./readout";
import {
    createMemoryRenderer,
    MemoryScene,
    readMemoryPalette,
    type CameraNudge,
    type MemoryPalette,
    type MemorySceneStats,
    type MemoryState,
    type SceneHit,
} from "./scene";
import {
    byName,
    gpuOwners,
    gpuOwnerText,
    mappingNameOf,
    mappingNameText,
    modelParts,
    modelShortLabels,
    modelsInView,
    resolveSelection,
    resolveShow,
    selectionGoneText,
    selectionOf,
    settleSelection,
    SHOW_LABEL,
    SHOW_MODES,
    SHOW_REASON_ID,
    SHOW_STATUS_ID,
    shownGpu,
    shownRowId,
    showModels,
    showReasonText,
    type GpuOwner,
    type Selection,
    type SelectionModel,
    type SelectionOutcome,
    type ShownGpu,
    type ShownModel,
    type ShowState,
    type Xray3dShow,
} from "./showAll";
import { shownWords, type ShownWords } from "./showWords";
import { TensorTable } from "./tensorTable";
import { COLOUR_MODES, fmtPercent, toneIndex, TONES, type Xray3dColourBy } from "./tones";
import "./xray3d.css";

export interface Xray3dCallbacks {
    /** Opens an evidence event in the Inspector (no cursor move). */
    onInspect(event: ObservatoryEvent): void;
    /** Evidence ids of the selection, for highlighting in the timeline and the event table (empty = none). */
    onEvidence(ids: string[]): void;
    /**
     * Sets the focus shared with 3D Inference (null clears it in both tabs). Called for the user's own pick of a
     * block, a row or a model here and for the chip; never for a focus this panel was given.
     */
    onFocus?(focus: Focus | null): void;
}

export interface Xray3dInput {
    /** Events at or before the replay cursor, in replay order. */
    visible: readonly ObservatoryEvent[];
    /** Optional full ordered store snapshot for O(log N) sparse scrub indexing. */
    events?: readonly ObservatoryEvent[];
    /** Optional cursor visible count paired with `events`. */
    visibleCount?: number;
    /** `SessionStore.generation`: the same number for the same session however it grew, was trimmed or re-ordered; another number for another recording or session. */
    session: number;
    /** The focus shared with 3D Inference (`FocusLink` of the app shell); absent or null for none. */
    focus?: Focus | null;
    /** `FocusLink.revision` of that focus: part of what makes an update new. Absent: the focus itself is compared. */
    focusRevision?: number;
}

/** Read-only hook for e2e tests of the linked focus (its own global: e2e specs redeclare `__observatoryXray3d` by shape). */
export interface Xray3dFocusHook {
    /** Row ids of the rows of the linked layer, in block order; empty when no layer is outlined. */
    linkedRows(): string[];
    /** Positions of the blocks the scene frames for the linked layer (empty without WebGL). */
    linkedBlocks(): number[];
}

export interface Xray3dTestHook {
    webgl: boolean;
    /** What the tab shows: "hint" (no X-ray events), "tensors", "layers" or "empty". */
    mode(): string;
    modelKey(): string | null;
    /** Block instances the scene draws (0 without WebGL). */
    blockCount(): number;
    /** Rows of the table. */
    rowCount(): number;
    /** Row ids (tensor names) in block order. */
    blockIds(): string[];
    /** Client coordinates of the middle of a block's top face. */
    screenPoint(id: string): { x: number; y: number } | null;
    /** Client rectangle around a block as drawn (the bounds of its projected corners). */
    screenBox(id: string): { left: number; top: number; right: number; bottom: number } | null;
    /** Client rectangle around the GPU column at `index` as drawn (null when there is none). */
    gpuBox(index: number): { left: number; top: number; right: number; bottom: number } | null;
    selected(): string | null;
    /** Ids of the blocks marked as faulting since X-ray's latest sample at the cursor. */
    faulted(): string[];
    animating(): boolean;
    reducedMotion(): boolean;
    /** Last frame's WebGL draw calls and triangles (null without WebGL). */
    frameStats(): { calls: number; triangles: number; frames: number } | null;
    /** How often instance buffers were made, layouts applied and colours written (null without WebGL). */
    sceneStats(): MemorySceneStats | null;
    placementMarkCounts(): { gpu: number; disagreements: number } | null;
    /** The colours the scene was last given (null without WebGL). */
    palette(): MemoryPalette | null;
    /** What the blocks are coloured by at the cursor: the user's choice, or "resident" while the choice's data is not in view. */
    colourBy(): Xray3dColourBy;
    /** The tone index (a position in TONES) the scene last drew each block in, in block order (empty without WebGL). */
    blockTones(): number[];
    /** What "Show" shows at the cursor: the user's choice, or "one" while all models cannot be shown (fewer than two in view, or more than four). */
    showMode(): Xray3dShow;
    /** How many models the view shows: the models laid out one behind another in "all", else 1 (0 with no model at the cursor). */
    modelsShown(): number;
}

declare global {
    interface Window {
        /** Read-only hook for e2e tests of the 3D Memory tab. */
        __observatoryXray3d?: Xray3dTestHook;
        __observatoryXray3dFocus?: Xray3dFocusHook;
    }
}

type CameraAction = CameraNudge | "reset";

const CAMERA_BUTTONS: readonly (readonly [CameraNudge, string, string])[] = [
    ["left", "Rotate left", "⟲"],
    ["right", "Rotate right", "⟳"],
    ["up", "Tilt up", "↑"],
    ["down", "Tilt down", "↓"],
    ["in", "Zoom in", "+"],
    ["out", "Zoom out", "−"],
];

function cameraControls(onAction: (action: CameraAction) => void): HTMLElement {
    const group = h(
        "div",
        { class: "x3d-camera", role: "group", "aria-label": "Camera" },
        ...CAMERA_BUTTONS.map(([action, label, glyph]) =>
            h("button", { type: "button", class: "small x3d-cam-btn", "data-camera": action, "aria-label": label, title: label, text: glyph }),
        ),
        h("button", { type: "button", class: "small", "data-camera": "reset", text: "Reset view" }),
        // The scene also takes Cmd + wheel; this tab does not detect the platform, so the hint names Ctrl only.
        h("span", { class: "muted small x3d-cam-hint", text: "Drag to rotate · right-drag to pan · Ctrl+wheel to zoom" }),
    );
    group.addEventListener("click", (ev) => {
        const action = (ev.target as HTMLElement).closest<HTMLElement>("[data-camera]")?.dataset.camera as CameraAction | undefined;
        if (action) {
            onAction(action);
        }
    });
    return group;
}

const MOTION_NOTE = "Reduced motion: a faulting block is marked but does not flash.";

/** Models whose last drawn extent is remembered (a re-map is a new model, so a long live session sees many). */
const EXTENTS_KEPT = 32;

/** The `title` of the "File order" button with one model shown (`FILE_ORDER_TITLE_ALL` of showWords.ts with several). */
const FILE_ORDER_TITLE = "Sort the table in the order of the model file";

function isSynthetic(view: Xray3dView, model: Xray3dModel): boolean {
    return view.events.get(model.latestEventId)?.producer.synthetic === true;
}

/** Share of an adapter's dedicated memory the process holds, or null when X-ray reports no total. */
function gpuShare(g: XrayGpuAdapter): number | null {
    return g.dedicatedTotal > 0 ? Math.min(1, Math.max(0, g.processDedicated / g.dedicatedTotal)) : null;
}

function gpuVramText(g: XrayGpuAdapter): string {
    const share = gpuShare(g);
    return share === null
        ? `process VRAM ${fmtBytes(g.processDedicated)} (adapter total not reported)`
        : `process VRAM ${fmtBytes(g.processDedicated)} of ${fmtBytes(g.dedicatedTotal)} (${fmtPercent(share)})`;
}

/**
 * Owns its DOM subtree, the scene (with the renderer and its WebGL context)
 * and the listeners it adds to `document`, `window` and the motion media
 * query; `dispose` releases them. Main thread only.
 */
export class Xray3dPanel {
    readonly element: HTMLElement;
    private readonly cb: Xray3dCallbacks;
    private readonly hint: HTMLElement;
    private readonly body: HTMLElement;
    private readonly pickerLabel: HTMLElement;
    private readonly picker: HTMLSelectElement;
    private readonly modelName: HTMLElement;
    private readonly syntheticTag: HTMLElement;
    private readonly unmappedTag: HTMLElement;
    private readonly facts: HTMLElement;
    private readonly lede: HTMLElement;
    /** "Show": the radio group (on the page only while more than one model is in view) and the radio button of each option. */
    private readonly showGroup: HTMLElement;
    private readonly showInputs = new Map<Xray3dShow, HTMLInputElement>();
    /** Under the control: why "All models" is disabled. Not a live region. */
    private readonly showReason: HTMLElement;
    /** Says once that "All models" cannot be shown at the cursor and one model is; empty otherwise. */
    private readonly showStatus: HTMLElement;
    private readonly pickerText: HTMLElement;
    private readonly gpuTitle: HTMLElement;
    /** The radio button of each mode of "Colour by". */
    private readonly colourInputs = new Map<Xray3dColourBy, HTMLInputElement>();
    /** Under the control, for everyone and always while an option is disabled: one line per disabled option saying why. Not a live region. */
    private readonly colourReasons: HTMLElement;
    /** Says once that a chosen mode's data went away and Resident is shown; empty otherwise. */
    private readonly colourStatus: HTMLElement;
    /** "View": the radio group (always on the page with a model) and the radio button of each option, the line under it and its status line. */
    private readonly viewGroup: HTMLElement;
    private readonly viewInputs = new Map<Xray3dView3d, HTMLInputElement>();
    private readonly viewReason: HTMLElement;
    private readonly viewStatus: HTMLElement;
    private readonly camera: HTMLElement;
    private readonly notices: HTMLElement;
    private readonly canvasWrap: HTMLElement;
    private readonly canvas: HTMLCanvasElement;
    private readonly labels: HTMLElement;
    private readonly key: HTMLElement;
    private readonly keyTitle: HTMLElement;
    /** The key's five entries in the order shown: each one's list item, swatch and text follow the mode (`renderKey`). */
    private readonly keyItems: { item: HTMLElement; swatch: HTMLElement; text: Text }[];
    private readonly keyNote: HTMLElement;
    /** The key's entries for the marks on the blocks (`placementKey`); hidden while the scene draws none. */
    private readonly keyMarks: HTMLElement;
    private readonly hoverLabel: HTMLElement;
    private readonly canvasNote: HTMLElement;
    private readonly legend: HTMLElement;
    private readonly summary: HTMLElement;
    private readonly selection: HTMLElement;
    /**
     * The shared focus and the model link, in one row above the scene (`linkRow`): the readout line of the model
     * link, the chip that shows the focus and clears it, and a live region that says when it was cleared.
     */
    private readonly focusRow: FocusRow;
    private readonly focusChip: HTMLButtonElement;
    private readonly linkLine: HTMLElement;
    private readonly linkRow: HTMLElement;
    private readonly focusStatus: HTMLElement;
    private readonly gpuSection: HTMLElement;
    private readonly gpuList: HTMLElement;
    private readonly tableTitle: HTMLElement;
    private readonly tableCount: HTMLElement;
    private readonly fileOrder: HTMLButtonElement;
    private readonly motionNote: HTMLElement;
    private readonly motionReserve: HTMLElement;
    private readonly table: TensorTable;
    private readonly historyTable: HistoryTable;
    /** Reports when the table or its scroll box changes size; null where the browser has no ResizeObserver (the table is then measured after each render). */
    private readonly tableObserver: ResizeObserver | null;
    /** Whether the table is wider than its box (`TensorTable.overflowsSideways`), as last measured. */
    private tableOverflows = false;
    private scene: MemoryScene | null = null;
    private palette: MemoryPalette | null = null;
    private readonly webgl: boolean;
    private contextLost = false;
    private active = false;
    private readonly motion: MediaQueryList | null;

    private stamp: string | null = null;
    /** The events of the last update, for the History view (derived from them only while it is shown). */
    private visible: readonly ObservatoryEvent[] = [];
    private firstVisible: ObservatoryEvent | null = null;
    private dirty = true;
    private view: Xray3dView = { present: false, models: [], gpu: [], processes: [], processOf: new Map(), events: new Map() };
    /** The session last shown (`Xray3dInput.session`). Another number is another recording: the choice of "Show" and
     * what it remembers do not carry over to it. Null before the first update.
     */
    private session: number | null = null;
    /** `Xray3dInput.session` currently being rendered, available inside `resolveView()` before `this.session` commits. */
    private renderSession = 0;
    private readonly firstEventIds = new WeakMap<ObservatoryEvent, number>();
    private nextFirstEventId = 1;
    /** "One model": the model shown. Null in "All models" (`shown` has them) and with no model at the cursor. */
    private model: Xray3dModel | null = null;
    /** The model the user picked; kept while absent, so it comes back when the cursor returns to it. */
    private userKey: string | null = null;
    private pickerStamp = "";
    private rows: MemoryRow[] = [];
    private readonly rowsById = new Map<string, MemoryRow>();
    private layout: MemoryLayout = layoutModel(null, []);
    /**
     * Per model key, the bounds its blocks had when they were last drawn: an unmapped model's scene is framed by
     * them, so the GPU columns stay where and as large as they were. At most `EXTENTS_KEPT` entries, oldest out.
     */
    private readonly extents = new Map<string, Bounds>();
    /**
     * The user's sort. A sort by "Last change" is kept while that column is away with its mode (the table is then in
     * file order, `shownSort`) and applies again when the mode returns, as the colour choice does.
     */
    private sort: SortState = FILE_ORDER;
    /** The user's choice of "Colour by". Kept as long as the panel lives (not across reloads), also while its data is not in view. */
    private colourChosen: Xray3dColourBy = "resident";
    /** What the blocks are coloured by at the cursor (the choice, or Resident while the choice's data is away) and the numbers its tones are fitted to. */
    private scale: ColourScale = colourScale("resident", null, []);
    private colourStamp = "";
    private keyStamp = "";
    /** The user's choice of "Show". Kept while the recording is the same (not across reloads), also while it cannot be shown. */
    private showChosen: Xray3dShow = "one";
    /** Whether more than one model was in view at any cursor of this recording so far (`resolveShow`). */
    private seenSeveral = false;
    /** What "Show" is at the cursor (`resolveShow`). */
    private showState: ShowState = resolveShow("one", 0);
    private showStamp = "";
    /** True from `renderShow` until `render` has moved the focus: the "Show" group went away while it had the focus. */
    private showLeftFocus = false;
    /** The models in view at the cursor, in the fixed order they are drawn in (`modelsInView`). */
    private inView: Xray3dModel[] = [];
    /** "All models": the models shown together, with their rows and scales. Empty in "One model". */
    private shown: ShownModel[] = [];
    /** Names of all listed models, including unmapped ones named only in the legend. */
    private listedLabels = new Map<string, string>();
    /** "All models": per GPU column of the layout, its adapter and whose it is. */
    private gpuShown: ShownGpu[] = [];
    /** "All models": whose GPU memory the columns and the list show, one entry per process of the models shown. */
    private owners: GpuOwner[] = [];
    /** The key's box inside the canvas frame as last measured for `keyBoxFor` (a canvas size); null: measure again. */
    private keyBox: { left: number; top: number; width: number; height: number } | null = null;
    private keyBoxFor = "";
    /** "All models": the model the table is filtered to (the picker's choice there); null for all. Kept while that model is away. */
    private filterKey: string | null = null;
    /** What is selected (`Selection`), and where it is among the rows shown: written by `resolve()` only. */
    private selected: Selection | null = null;
    private outcome: SelectionOutcome = { kind: "none" };
    /** How the selection reads when its row is no longer shown: the row's display name, never its id. */
    private selectedLabel: { name: string; what: "tensor" | "layer cell" } | null = null;
    /** The user's choice of "View". Kept as long as the panel lives, also while History cannot be shown. */
    private viewChosen: Xray3dView3d = "map";
    /** What is drawn at the cursor (`render`): History only while it is chosen and can be shown. */
    private viewNow: Xray3dView3d = "map";
    private viewStamp = "";
    /** The history of the model shown, derived while History is shown; cached by the update stamp, the model and the events' number. */
    private hist: ModelHistory | null = null;
    private histLayout: HistoryLayout | null = null;
    private histFor = "";
    /** The History selection: the newest event of a row (a sample's own id, so it survives a merge) and the slot, null for the whole row. */
    private histSel: { eventId: string; slot: number | null } | null = null;
    private histLinkedSlot: number | null = null;
    /** Widths of History labels as drawn, by kind and text; emptied when the font may have changed. */
    private readonly labelWidths = new Map<string, number>();
    private readonly labelProbe: HTMLElement;
    private hover: SceneHit | null = null;
    private hoverStamp = "";
    private labelStamp = "";
    private legendStamp = "";
    /**
     * "All models": every sentence of the view (`shownWords`), kept for the state it was built for. `wordsKey` has
     * what the words depend on and what changes outside `render()`: the lost context, the table filter, the sort
     * and reduced motion. Everything else they depend on is assigned in `render()` only, which counts `shownStates`.
     */
    private wordsCache: ShownWords | null = null;
    private wordsKey = "";
    private shownStates = 0;
    private noticeStamp = "";
    private gpuStamp = "";
    private selectionStamp = "";
    /** The focus last given (`Xray3dInput.focus`) and the revision it came with (null: none came with one). */
    private focus: Focus | null = null;
    private focusRevision: number | null = null;
    /** The models Sonder Inference has loaded at the cursor (`loadedModels`), read with the view. */
    private loaded: LoadedModel[] = [];
    /** Where the focus is among the rows shown (`memoryFocusPlace`), the ids of its rows and its words; written by `placeFocus` only. */
    private focusPlace: MemoryFocusPlace = { target: null, model: null, blocks: [] };
    private focusRows: ReadonlySet<string> = new Set();
    private focusText: FocusWords = focusWords({ tab: "memory", focus: null, target: null, link: { kind: "hidden" }, outlined: false });
    /** True from the receipt of a focus set in 3D Inference until the table has scrolled to its layer. */
    private focusReveal = false;

    private readonly onMotionChange = (): void => {
        this.scene?.setReducedMotion(this.reducedMotion());
        this.renderMotionNote();
        this.legendStamp = "";
        this.renderLegend();
    };
    private readonly onVisibilityChange = (): void => this.scene?.setActive(this.active && !document.hidden);
    private readonly onWindowResize = (): void => {
        this.keyBox = null;
        this.labelWidths.clear();
        this.scene?.resize();
        if (!this.tableObserver) {
            this.measureTable();
        }
    };
    private readonly onFontsLoaded = (): void => {
        if (!this.active) {
            return;
        }
        this.keyBox = null;
        this.keyBoxFor = "";
        this.labelWidths.clear();
        this.labelStamp = "";
        this.scene?.invalidateLabels();
    };

    constructor(cb: Xray3dCallbacks) {
        this.cb = cb;
        this.motion = window.matchMedia?.("(prefers-reduced-motion: reduce)") ?? null;
        this.hint = h("p", { class: "muted x3d-hint", "data-testid": "x3d-hint", text: XRAY3D_HINT, hidden: true });
        this.picker = h("select", { id: "x3d-model" });
        this.pickerText = h("span", { text: "Model" });
        this.pickerLabel = h("label", { class: "x3d-picker", hidden: true }, this.pickerText, this.picker);
        this.modelName = h("strong", { class: "x3d-model-name" });
        this.syntheticTag = h("span", { class: "tag tag-synthetic", hidden: true, text: "synthetic" });
        this.unmappedTag = h("span", { class: "tag x3d-unmapped", hidden: true, text: "unmapped" });
        this.facts = h("span", { class: "muted small x3d-facts" });
        // Native radio buttons: Tab reaches the group once and the arrow keys move the choice, skipping a disabled mode.
        const colourOptions = COLOUR_MODES.map((by) => {
            const input = h("input", { type: "radio", name: "x3d-colour-by", value: by, checked: by === this.colourChosen });
            this.colourInputs.set(by, input);
            // "change" covers the arrow keys and a click on another mode; "click" also a click on Resident while it
            // stands in for a mode whose data is away (it is already checked then, so nothing changes).
            const choose = (): void => {
                if (input.checked) {
                    this.setColourBy(by);
                }
            };
            input.addEventListener("change", choose);
            input.addEventListener("click", choose);
            return h("label", { class: "x3d-colour-option", "data-colour": by }, input, COLOUR_LABEL[by]);
        });
        // "Show": native radio buttons too. The group is on the page only while more than one model is in view, so a
        // recording with one model has no such control.
        const showOptions = SHOW_MODES.map((mode) => {
            const input = h("input", { type: "radio", name: "x3d-show", value: mode, checked: mode === this.showChosen });
            this.showInputs.set(mode, input);
            // "click" also covers a click on "One model" while it stands in for "All models" (it is checked already).
            const choose = (): void => {
                if (input.checked) {
                    this.setShow(mode);
                }
            };
            input.addEventListener("change", choose);
            input.addEventListener("click", choose);
            return h("label", { class: "x3d-show-option", "data-show": mode }, input, SHOW_LABEL[mode]);
        });
        const viewOptions = VIEW_MODES.map((mode) => {
            const input = h("input", { type: "radio", name: "x3d-view", value: mode, checked: mode === this.viewChosen });
            this.viewInputs.set(mode, input);
            const choose = (): void => {
                if (input.checked) {
                    this.setViewChoice(mode);
                }
            };
            input.addEventListener("change", choose);
            input.addEventListener("click", choose);
            return h("label", { class: "x3d-view-option", "data-view": mode }, input, VIEW_OPTIONS[mode]);
        });
        this.viewGroup = h("div", { class: "x3d-view", role: "radiogroup", "aria-labelledby": "x3d-view-label" }, h("span", { id: "x3d-view-label", class: "x3d-colour-label", text: VIEW_LABEL }), ...viewOptions);
        this.viewReason = h("p", { id: VIEW_REASON_ID, class: "muted small x3d-view-reason" });
        this.viewStatus = h("p", { id: VIEW_STATUS_ID, class: "muted small x3d-view-status", role: "status" });
        this.showGroup = h("div", { class: "x3d-show", role: "radiogroup", "aria-labelledby": "x3d-show-label", hidden: true }, h("span", { id: "x3d-show-label", class: "x3d-colour-label", text: "Show" }), ...showOptions);
        this.showReason = h("p", { id: SHOW_REASON_ID, class: "muted small x3d-show-reason" });
        this.showStatus = h("p", { id: SHOW_STATUS_ID, class: "muted small x3d-show-status", role: "status" });
        this.colourReasons = h("p", { class: "muted small x3d-colour-reasons" });
        this.colourStatus = h("p", { id: COLOUR_STATUS_ID, class: "muted small x3d-colour-status", role: "status" });
        const colour = h(
            "div",
            { class: "x3d-colour" },
            // The view's switches, one line each, each followed by its own lines: what is shown, what the colour means, then which view.
            this.showGroup,
            this.showReason,
            this.showStatus,
            h("div", { class: "x3d-colour-by", role: "radiogroup", "aria-labelledby": "x3d-colour-label" }, h("span", { id: "x3d-colour-label", class: "x3d-colour-label", text: "Colour by" }), ...colourOptions),
            this.colourReasons,
            this.colourStatus,
            this.viewGroup,
        );
        this.camera = cameraControls((action) => {
            if (action === "reset") {
                this.scene?.reset();
            } else {
                this.scene?.nudge(action);
            }
        });
        this.notices = h("div", { class: "x3d-notices" });
        this.canvas = h("canvas", { class: "x3d-canvas", role: "img", "aria-label": "3D memory map", "aria-describedby": "x3d-summary" });
        this.labelProbe = h("span", { class: "x3d-probe", "aria-hidden": "true" });
        this.labels = h("div", { class: "x3d-labels", "aria-hidden": "true" });
        this.hoverLabel = h("div", { class: "x3d-hover", "aria-hidden": "true", hidden: true });
        this.canvasNote = h("p", { class: "muted x3d-canvas-note", hidden: true });
        // The five tones, inside the canvas frame so the colours are explained without scrolling. Text, not a picture:
        // it is the legend of the block colours for everyone. Pointer events pass through it to the canvas. Its name,
        // heading and entries follow "Colour by" (`renderKey`): the same five swatches in every mode, listed in the
        // order of the mode's values, each beside what it means there.
        const key = colourKey(this.scale);
        this.keyTitle = h("span", { class: "x3d-key-title", text: key.title });
        this.keyItems = key.entries.map((entry) => {
            const tone = TONES[entry.tone]!;
            const swatch = h("span", { class: `x3d-tone xray-${tone}`, "aria-hidden": "true" });
            const text = document.createTextNode(entry.text);
            return { item: h("li", { "data-tone": tone }, swatch, text), swatch, text };
        });
        this.keyNote = h("span", { class: "x3d-key-note", hidden: true });
        // The marks drawn on the blocks (GPU placement, execution elsewhere), beside the tones while the scene has any.
        this.keyMarks = h("ul", { class: "x3d-key-tones x3d-key-marks", hidden: true });
        this.key = h(
            "div",
            { class: "x3d-key", role: "group", "aria-label": key.label, "data-colour": this.scale.by, hidden: true },
            this.keyTitle,
            h("ul", { class: "x3d-key-tones" }, ...this.keyItems.map((k) => k.item)),
            this.keyNote,
            this.keyMarks,
        );
        this.canvasWrap = h("div", { class: "x3d-canvas-wrap" }, this.canvas, this.labels, this.key, this.canvasNote, this.hoverLabel, this.labelProbe);
        this.legend = h("ul", { class: "legend x3d-legend", "aria-label": "3D Memory legend" });
        this.summary = h("p", { id: "x3d-summary", class: "muted small x3d-summary" });
        this.selection = h("div", { class: "x3d-selection", "aria-live": "polite" });
        // The row and its fit are shared with 3D Inference (src/focus/focusRow.ts).
        this.focusRow = new FocusRow("x3d");
        // The one control that clears the shared focus (Escape clears this tab's own selection only).
        this.focusChip = this.focusRow.chip;
        this.focusChip.addEventListener("click", () => this.clearFocus());
        // Focusable from script only: the keyboard lands here when the chip it was on goes away.
        this.linkLine = this.focusRow.readout;
        // Visually hidden and out of the flow: it moves nothing, and is read out when the chip clears the focus.
        this.focusStatus = this.focusRow.status;
        this.linkRow = this.focusRow.element;
        this.gpuList = h("ul", { class: "x3d-gpu-list" });
        this.gpuTitle = h("h3", { id: "x3d-gpu-title", text: "GPU memory of the process" });
        this.gpuSection = h("section", { class: "x3d-gpu", "aria-labelledby": "x3d-gpu-title", hidden: true }, this.gpuTitle, this.gpuList);
        this.tableTitle = h("h3", { id: "x3d-tensors-title", text: "Tensors" });
        this.tableCount = h("span", { class: "muted small x3d-table-count" });
        this.fileOrder = h("button", { type: "button", class: "small", text: "File order", title: FILE_ORDER_TITLE });
        this.motionNote = h("span", { class: "muted small x3d-motion" });
        this.motionReserve = h("span", { class: "muted small x3d-note-twin", "aria-hidden": "true", hidden: true });
        this.lede = h("p", { class: "muted small x3d-lede", text: COLOUR_LEDE[this.scale.by] });
        this.table = new TensorTable({
            onActivate: (row) => this.select(row.id, "table"),
            onSort: (key) => this.setSort(nextSort(this.shownSort(), key)),
        });
        // After layout, so measuring costs no extra one; it also fires when the tab is shown (the box gets its size).
        this.tableObserver = typeof ResizeObserver === "function" ? new ResizeObserver(() => this.measureTable()) : null;
        for (const el of this.table.sized) {
            this.tableObserver?.observe(el);
        }
        this.historyTable = new HistoryTable({ onActivate: (row) => this.selectHistory({ eventId: rowId(row), slot: null }, "table") });
        this.fileOrder.addEventListener("click", () => this.setSort(FILE_ORDER));
        this.picker.addEventListener("change", () => {
            if (this.showState.mode === "all") {
                // A filter of the table only: the scene keeps every model. The table starts at the model's first row.
                this.filterKey = this.picker.value === "" ? null : this.picker.value;
                this.table.element.scrollTop = 0;
            } else {
                this.userKey = this.picker.value;
                // The user's own pick of a model: the selection is by name in it, as before the "Show" switch.
                this.selected = byName(this.selected);
                // And the shared focus is that model as a whole, or nothing when no Sonder Inference model is linked to it.
                const picked = this.view.models.find((m) => m.key === this.userKey);
                if (picked) {
                    this.cb.onFocus?.(focusOfMemoryPick(this.sideOf(picked), null, this.loaded));
                }
            }
            this.dirty = true;
            this.render();
        });

        this.body = h(
            "div",
            { class: "x3d-body" },
            h(
                "div",
                { class: "x3d-bar" },
                h("div", { class: "x3d-model" }, this.pickerLabel, this.modelName, this.syntheticTag, this.unmappedTag, this.facts),
                colour,
                this.camera,
            ),
            this.notices,
            // Directly above the scene, one row high whatever it holds: the readout line of the link and, beside
            // it, the chip. In sight without scrolling, and the scene does not move when the chip comes or goes.
            this.linkRow,
            this.canvasWrap,
            // Directly under the canvas: a click in the scene shows its result without scrolling.
            this.selection,
            this.legend,
            this.summary,
            // The words about the view's availability stand under the canvas, so that they coming or going moves nothing above it.
            this.viewReason,
            this.viewStatus,
            this.gpuSection,
            h(
                "section",
                { class: "x3d-tensors", "aria-labelledby": "x3d-tensors-title" },
                h("div", { class: "x3d-tensors-head" }, this.tableTitle, this.tableCount, this.fileOrder),
                this.table.element,
                this.historyTable.element,
            ),
        );
        this.element = h(
            "section",
            { class: "x3d", "aria-labelledby": "x3d-title", tabindex: -1 },
            h(
                "div",
                { class: "x3d-head" },
                h("h2", { id: "x3d-title", text: "3D Memory" }),
                this.lede,
                this.motionNote,
                this.motionReserve,
            ),
            this.hint,
            this.body,
        );
        this.element.addEventListener("keydown", (ev) => {
            if (ev.key === "Escape") {
                // Only this tab's own selection: the view shown decides which, and the shared focus stays.
                if (this.viewNow === "history") {
                    if (this.histSel !== null) {
                        this.selectHistory(null, "table");
                    }
                } else if (this.selected !== null) {
                    this.select(null, "table");
                }
            }
        });

        const renderer = createMemoryRenderer(this.canvas);
        this.webgl = renderer !== null;
        if (renderer) {
            this.scene = new MemoryScene(renderer, this.readPalette(), {
                reducedMotion: this.reducedMotion(),
                onPick: (index) => this.select(index === null ? null : (this.rows[index]?.id ?? null), "scene"),
                onPickCell: (cell) => this.selectHistory(cell === null || this.hist === null ? null : { eventId: rowId(this.hist.rows[cell.row]!), slot: cell.slot }, "scene"),
                onHover: (hit, x, y) => this.showHover(hit, x, y),
                onLabels: (labels, width, height) => this.placeLabels(labels, width, height),
                onContextLost: () => this.setContextLost(true),
                onContextRestored: () => this.setContextLost(false),
            });
        } else {
            this.canvasWrap.hidden = true;
            this.camera.hidden = true;
        }
        this.motion?.addEventListener?.("change", this.onMotionChange);
        document.addEventListener("visibilitychange", this.onVisibilityChange);
        window.addEventListener("resize", this.onWindowResize);
        document.fonts?.addEventListener?.("loadingdone", this.onFontsLoaded);
        this.renderMotionNote();
        const historyHook: Xray3dHistoryHook = {
            view: () => (this.scene ? this.scene.currentView : this.viewNow),
            widths: () => (this.viewNow === "history" ? (this.hist?.rows.map((r) => r.width) ?? []) : []),
            rows: () => (this.viewNow === "history" ? (this.hist?.rows.length ?? 0) : 0),
            samples: () => (this.viewNow === "history" ? (this.hist?.samples ?? 0) : 0),
            marks: () => this.scene?.historyMarks ?? 0,
            cellPoint: (row, slot) => this.scene?.cellScreenPoint(row, slot) ?? null,
            selected: () => this.histSel,
            linkedSlot: () => this.scene?.historyLinkedSlot ?? null,
            tones: () => this.scene?.historyTones ?? [],
            stats: () => (this.scene ? this.scene.historyStats : null),
            labels: () => Array.from(this.labels.querySelectorAll(".x3d-label"), (el) => el.textContent ?? ""),
        };
        window.__observatoryXray3dHistory = historyHook;
        window.__observatoryXray3d = {
            webgl: this.webgl,
            mode: () => (!this.view.present ? "hint" : this.layout.mode),
            modelKey: () => this.model?.key ?? null,
            blockCount: () => this.scene?.instanceCounts.blocks ?? 0,
            rowCount: () => this.rows.length,
            blockIds: () => this.rows.map((r) => r.id),
            screenPoint: (id) => {
                const row = this.rowsById.get(id);
                return row ? (this.scene?.screenPoint(row.index) ?? null) : null;
            },
            screenBox: (id) => {
                const row = this.rowsById.get(id);
                return row ? (this.scene?.screenBox(row.index) ?? null) : null;
            },
            gpuBox: (index) => this.scene?.gpuBox(index) ?? null,
            selected: () => (this.selected === null ? null : this.showState.mode === "all" ? shownRowId(this.selected.model, this.selected.id) : this.selected.id),
            faulted: () => this.rows.filter((r) => r.faultedNow).map((r) => r.id),
            animating: () => this.scene?.animating ?? false,
            reducedMotion: () => this.reducedMotion(),
            frameStats: () => this.scene?.frameStats ?? null,
            sceneStats: () => (this.scene ? { ...this.scene.stats } : null),
            placementMarkCounts: () => this.scene?.placementMarkCounts ?? null,
            palette: () => (this.palette ? { ...this.palette, tones: { ...this.palette.tones } } : null),
            colourBy: () => this.scale.by,
            blockTones: () => this.scene?.blockTones ?? [],
            showMode: () => this.showState.mode,
            modelsShown: () => (this.showState.mode === "all" ? this.shown.length : this.model ? 1 : 0),
        };
        window.__observatoryXray3dFocus = {
            linkedRows: () => this.rows.filter((r) => this.focusRows.has(r.id)).map((r) => r.id),
            linkedBlocks: () => this.scene?.linkedBlocks ?? [],
        };
    }

    /**
     * The theme's colours, read from the document root where the theme defines
     * its tokens. Not from this panel's element: the scene is made in the
     * constructor, before the element is in the document, and a detached
     * element has no computed token values.
     */
    private readPalette(): MemoryPalette {
        this.palette = readMemoryPalette(document.documentElement);
        return this.palette;
    }

    private reducedMotion(): boolean {
        return this.motion?.matches ?? false;
    }

    private renderMotionNote(): void {
        // Only the map flashes a faulting block, so only the map says it does not. In History the same words stand in
        // an unseen twin (hidden from sight and from screen readers) that takes the note's box, so that a switch of
        // views moves nothing below it at any width or font.
        const reduced = this.webgl && this.reducedMotion();
        const said = reduced && this.viewNow === "map";
        this.motionNote.textContent = said ? MOTION_NOTE : "";
        this.motionNote.hidden = !said;
        this.motionReserve.textContent = reduced && !said ? MOTION_NOTE : "";
        this.motionReserve.hidden = !(reduced && !said);
    }

    /** The tab became visible or hidden: the scene renders only while visible. Called per app render; no-op when unchanged. */
    setActive(active: boolean): void {
        if (active === this.active) {
            return;
        }
        this.active = active;
        this.scene?.setActive(active && !document.hidden);
    }

    /** Re-reads the theme colours (theme toggle). */
    invalidatePalette(): void {
        this.keyBox = null;
        this.labelWidths.clear();
        this.scene?.setPalette(this.readPalette());
    }

    private setContextLost(lost: boolean): void {
        this.contextLost = lost;
        this.canvas.hidden = lost;
        this.labels.hidden = lost;
        if (lost) {
            this.hoverLabel.hidden = true;
        }
        this.renderCanvasNote();
        if (this.showState.mode === "all") this.renderSummary();
        // Without the canvas no frame is drawn around the linked layer, so the legend does not explain one.
        this.placeFocus();
        this.renderLegend();
    }

    /**
     * Shows the events at the replay cursor. Nothing is derived or drawn again
     * while the relevant X-ray and Inference events are the same
     * (`xray3dStamp`); the first visible event's identity
     * is part of the check so another recording with the same ids is seen.
     * Another recording is told by `input.session` alone: a live session that
     * was trimmed, or got an event that sorts first, is the same recording.
     */
    update(input: Xray3dInput): void {
        const indexed = input.events !== undefined && input.visibleCount !== undefined;
        const stamp = indexed
            ? xray3dStampAt(input.events!, input.visibleCount!)
            : xray3dStamp(input.visible);
        const first = input.visible[0] ?? null;
        const another = this.session !== null && input.session !== this.session;
        // The focus is part of what makes an update new: by its revision where the caller gives one.
        const focus = input.focus ?? null;
        const revision = input.focusRevision ?? null;
        const focusChanged = revision !== null ? revision !== this.focusRevision || !sameFocus(focus, this.focus) : !sameFocus(focus, this.focus);
        // A focus set in 3D Inference is received once: the view goes to its model and the table to its layer.
        const received = focusChanged && focus !== null && focus.from === "inference";
        this.focus = focus;
        this.focusRevision = revision;
        if (!this.dirty && !another && stamp === this.stamp && first === this.firstVisible) {
            if (focusChanged) {
                // Only the focus changed: the events are not read again.
                if (received) {
                    this.receiveFocus();
                }
                this.render();
            }
            return;
        }
        this.stamp = stamp;
        this.visible = input.visible;
        this.firstVisible = first;
        this.renderSession = input.session;
        if (another) {
            // Another recording. The choice "All models" was made for the other one: here the view starts on
            // one model, as a new tab does, and a recording with one model has no line about a second one.
            // The selection is by name again, as it always is in a recording with one model.
            this.showChosen = "one";
            this.seenSeveral = false;
            this.filterKey = null;
            this.selected = byName(this.selected);
            this.histCache = null;
            this.histFor = "";
            this.histState = null;
        }
        try {
            this.view = indexed
                ? xray3dViewAt(input.events!, input.visibleCount!)
                : buildXray3dView(input.visible);
            this.loaded = this.view.present ? loadedModels(input.visible) : [];
            if (received) {
                this.receiveFocus();
            }
            this.render();
            // Only now is this the session shown: after a failure the next update is of another recording still.
            this.session = input.session;
        } catch (error) {
            // Not shown: the same input is tried again at the next update instead of being skipped.
            this.dirty = true;
            throw error;
        }
    }

    /** A model file and the synthetic flag of its X-ray producer, for the link rules (`memoryLink`). */
    private sideOf(model: Xray3dModel): LinkedSide {
        return { model, synthetic: isSynthetic(this.view, model) };
    }

    /**
     * A focus set in 3D Inference arrived. In "One model" the view shows the model file linked to it; in "All
     * models" a table filter on another model is removed, as for a block picked in the scene. The table then
     * scrolls to the layer (`render`). This tab's selection, the Inspector and the camera's own state are not
     * touched; a model file that is not in view changes nothing here, and the chip says so.
     */
    private receiveFocus(): void {
        const view = this.view;
        if (!view.present || this.focus === null) {
            return;
        }
        const inView = modelsInView(view.models);
        const all = resolveShow(this.showChosen, inView.length, this.seenSeveral || inView.length > 1).mode === "all";
        const shown = all ? inView : [chooseModel(view.models, this.userKey)].filter((m): m is Xray3dModel => m !== null);
        const place = memoryFocusPlace(this.focus, this.loaded, view.models.map((m) => this.sideOf(m)), all ? shown : view.models, false, { blocks: [], columns: [], models: [] });
        const target = place.model;
        this.focusReveal = true;
        if (target === null) {
            return;
        }
        if (all) {
            if (this.filterKey !== null && this.filterKey !== target.key) {
                this.filterKey = null;
            }
        } else if (shown[0]?.key !== target.key) {
            this.userKey = target.key;
        }
    }

    /**
     * Finds the focus among the rows shown and makes its words (`focusWords`): the blocks the scene frames, the
     * rows that say "linked", the chip and the readout line. Called when the rows or the focus change.
     */
    private placeFocus(): void {
        const all = this.showState.mode === "all";
        const shown = all ? this.shown.map((s) => s.model) : this.model ? [this.model] : [];
        const present = this.view.present;
        const history = this.viewNow === "history";
        // History has columns, not blocks: the layer's place is its column (`memoryFocusColumn`).
        const column = present && history ? memoryFocusColumn(this.focus, this.loaded, this.view.models.map((m) => this.sideOf(m)), shown, this.hist) : null;
        const place: MemoryFocusPlace = column
            ? { target: column.target, model: column.model, blocks: [] }
            : present
              ? memoryFocusPlace(this.focus, this.loaded, this.view.models.map((m) => this.sideOf(m)), shown, all, this.layout)
              : { target: null, model: null, blocks: [] };
        this.histLinkedSlot = column?.slot ?? null;
        this.focusPlace = place;
        const ids = new Set<string>();
        for (const at of place.blocks) {
            const row = this.rows[this.layout.blocks[at]?.index ?? -1];
            if (row) {
                ids.add(row.id);
            }
        }
        this.focusRows = ids;
        this.focusText = focusWords({
            tab: "memory",
            focus: present ? this.focus : null,
            target: place.target,
            link: present ? memoryLinkState(shown.map((m) => this.sideOf(m)), this.loaded) : { kind: "hidden" },
            outlined: (place.blocks.length > 0 || this.histLinkedSlot !== null) && this.webgl && !this.contextLost,
            several: all,
        });
        const words = this.focusText;
        if (words.chip !== "" && this.focusStatus.textContent !== "") {
            // A focus again: the next clear is announced anew.
            this.focusStatus.textContent = "";
        }
        // The chip and the readout line, fitted to the row by measure: neither is cut, the row keeps its height.
        this.focusRow.show(words);
    }

    /** The chip was activated: the focus is cleared in both tabs, and the keyboard stays in this tab. */
    private clearFocus(): void {
        const held = document.activeElement === this.focusChip;
        this.cb.onFocus?.(null);
        // The line the keyboard goes to names the model link, which stands: the clear itself is announced.
        this.focusStatus.textContent = FOCUS_CLEARED;
        // The chip is hidden now; a hidden control cannot keep the keyboard, which would fall to the page.
        if (held || document.activeElement === document.body) {
            (this.linkLine.hidden ? this.element : this.linkLine).focus({ preventScroll: true });
        }
    }

    private render(): void {
        this.dirty = false;
        const view = this.view;
        this.hint.hidden = view.present;
        this.body.hidden = !view.present;
        // "Show" follows the cursor: all models while two to four are in view and the user chose so, else one.
        this.inView = view.present ? modelsInView(view.models) : [];
        this.seenSeveral = this.seenSeveral || this.inView.length > 1;
        this.showState = resolveShow(this.showChosen, this.inView.length, this.seenSeveral);
        const all = this.showState.mode === "all";
        const gpu = view.present ? view.gpu : [];
        let fallback: string;
        if (all) {
            // Every model in view, one behind another: each with its own rows and its own scale.
            this.listedLabels = modelShortLabels(view.models);
            const together = showModels(this.inView, this.listedLabels, this.colourChosen);
            this.shown = together.shown;
            this.model = null;
            this.rows = together.shown.flatMap((s) => s.rows);
            fallback = together.fallback;
            // The mode shown; the numbers a tone is fitted to are each model's own (`scaleOf`).
            this.scale = { by: together.by, faultMax: 0, faultsUnknown: 0, nowNs: 0, perTensor: together.shown.some((s) => s.rows.length > 0 && s.model.mode === "tensors") };
            // One set of GPU columns per process: by node and pid, or by X-ray instance where the pid is not reported.
            this.owners = gpuOwners(together.shown, view.processOf);
            const parts = modelParts(together.shown, view.processOf);
            const gpuByProcess = new Map(this.owners.map((o) => [o.key, o.gpu]));
            if (layoutModelsKey(parts, gpuByProcess) !== this.layout.key) {
                this.layout = layoutModels(parts, gpuByProcess);
            }
            this.gpuShown = shownGpu(this.layout.gpu, this.owners);
            // The models, scales, owners and layout of this state are all set: its words are built from here on.
            this.shownStates += 1;
        } else {
            const model = view.present ? chooseModel(view.models, this.userKey) : null;
            this.shown = [];
            this.gpuShown = [];
            this.owners = [];
            this.model = model;
            this.rows = buildRows(model);
            // The chosen mode where its data is, else Resident; the choice itself is kept and returns with the data.
            const colour = resolveColourBy(this.colourChosen, model, this.rows);
            fallback = colour.fallback;
            this.scale = colourScale(colour.by, model, this.rows);
            if (layoutKey(model, gpu) !== this.layout.key) {
                this.layout = layoutModel(model, gpu, model ? (this.extents.get(model.key) ?? null) : null);
                if (model && this.layout.blockBounds) {
                    this.extents.delete(model.key);
                    this.extents.set(model.key, this.layout.blockBounds);
                    if (this.extents.size > EXTENTS_KEPT) {
                        this.extents.delete(this.extents.keys().next().value!);
                    }
                }
            }
        }
        this.rowsById.clear();
        for (const row of this.rows) {
            this.rowsById.set(row.id, row);
        }
        // "View": History where it is chosen and can be shown (one model with per-layer samples), else the map.
        const viewDisabled = this.resolveView(all);
        if (this.viewNow === "history") {
            // Height and colour are both the resident share: "Colour by" is not in use, and its choice stays for the map.
            this.scale = colourScale("resident", this.model, this.rows);
            fallback = "";
        }
        this.resolve();
        this.placeFocus();
        if (this.scene && this.viewNow === "history") {
            this.scene.setView("history");
            const activeView = this.scene.currentView;
            this.viewNow = activeView;
            if (activeView === "history") {
                this.showHistoryScene();
            }
        } else if (this.scene) {
            this.scene.setView("map");
            this.viewNow = this.scene.currentView;
            const tones = new Uint8Array(this.rows.length);
            const faulted: number[] = [];
            const gpuBlocks: { index: number; share: number }[] = [];
            const disagreements: number[] = [];
            for (const row of this.rows) {
                tones[row.index] = rowTone(row, this.scaleOf(row));
                if (row.faultedNow) {
                    faulted.push(row.index);
                }
                const share = row.placement?.gpuShare;
                if (share != null && share > 0) {
                    gpuBlocks.push({ index: row.index, share });
                }
                if (row.placement?.disagreement) {
                    disagreements.push(row.index);
                }
            }
            // In Hard faults the tone of "none" is most of the picture: marks on it are drawn quieter (`quietTone`).
            const quietTone = this.scale.by === "faults" ? 0 : null;
            const state: MemoryState = { tones, faulted, gpuBlocks, disagreements, quietTone, gpuFill: all ? this.gpuShown.map((g) => gpuShare(g.adapter)) : gpu.map(gpuShare) };
            this.scene.show(this.layout, state);
            this.scene.setSelected(this.selectedRow()?.index ?? null);
            this.scene.setLinked(this.focusPlace.blocks);
        }
        if (!view.present) {
            this.hoverLabel.hidden = true;
            return;
        }
        this.renderPicker();
        this.renderBar();
        this.renderView(viewDisabled);
        this.renderShow();
        this.renderColour(fallback);
        if (this.showLeftFocus) {
            this.showLeftFocus = false;
            (this.colourInputs.get(this.scale.by) ?? this.element).focus();
        }
        this.renderKey();
        this.renderNotices();
        this.renderCanvasNote();
        this.renderLegend();
        this.renderSummary();
        this.renderGpu();
        this.renderTable();
        if (this.focusReveal) {
            // Once per focus received: the table scrolls to the first listed row of the layer. Only the table moves.
            this.focusReveal = false;
            this.table.revealLinked();
        }
        this.renderSelection();
        this.renderHover();
    }

    /** The scale a row's tone is fitted to: its own model's while several models are shown, else the model's. */
    private scaleOf(row: MemoryRow): ColourScale {
        return (row.model ? this.shown[row.model.slot]?.scale : undefined) ?? this.scale;
    }

    private factsOf(row: MemoryRow): string[] {
        return this.showState.mode === "all" ? this.words().rowFacts(row) : rowFacts(row, this.scale);
    }

    /** The models whose rows are drawn and listed, in drawn order: every model shown, or the one model shown, or none. */
    private selectionModels(): SelectionModel[] {
        if (this.showState.mode === "all") {
            return this.shown.map((s) => ({ key: s.model.key, of: mappingNameOf(s.model), has: (id: string) => this.rowsById.has(shownRowId(s.model.key, id)) }));
        }
        return this.model ? [{ key: this.model.key, of: mappingNameOf(this.model), has: (id: string) => this.rowsById.has(id) }] : [];
    }

    /**
     * Finds the selection among the rows shown and lets it remember where it was found. Called when the rows
     * change (`render`) and when the selection is made (`select`), nowhere else.
     */
    private resolve(): void {
        this.outcome = resolveSelection(this.selected, this.showState.mode, this.selectionModels());
        this.selected = settleSelection(this.selected, this.outcome, this.showState.mode);
    }

    private selectedRow(): MemoryRow | undefined {
        return this.outcome.kind === "row" ? this.rowsById.get(this.outcome.rowId) : undefined;
    }

    /** "All models": the model the table is filtered to, while it is among the models shown; else null (every model's rows). */
    private activeFilter(): ShownModel | null {
        return this.filterKey === null ? null : (this.shown.find((s) => s.model.key === this.filterKey) ?? null);
    }

    /**
     * The picker. In "One model" it chooses the model shown, among all listed models. In "All models" it is a filter
     * of the table: "All" and each model shown, by the short names the scene and the table's Model column use; the
     * scene keeps every model whatever is chosen.
     */
    private renderPicker(): void {
        const models = this.view.models;
        const all = this.showState.mode === "all";
        const labels = all ? this.shown.map((s) => s.label) : modelOptionLabels(models);
        const listed = all ? this.shown.map((s) => s.model) : models;
        const stamp = `${all ? "all" : "one"}\u0002${listed.map((m, i) => `${m.key}\u0001${labels[i]!}`).join("\u0002")}`;
        if (stamp !== this.pickerStamp) {
            // Rebuilt only when the list changes, so an open dropdown is not replaced under the user.
            this.pickerStamp = stamp;
            // An entry with " · mapping N" says what the number is (the labels, and so the stamp, carry the suffix).
            const options = listed.map((m, i) => h("option", { value: m.key, text: labels[i]!, title: xrayMappingTitle(m, models) }));
            this.picker.replaceChildren(...(all ? [h("option", { value: "", text: "All" }), ...options] : options));
            this.pickerText.textContent = all ? "Table rows" : "Model";
        }
        this.pickerLabel.hidden = models.length < 2;
        const value = all ? (this.activeFilter()?.model.key ?? "") : this.model ? this.model.key : null;
        if (value !== null && this.picker.value !== value) {
            this.picker.value = value;
        }
        // The closed picker shows the chosen entry: the same title there.
        const chosen = all ? (this.activeFilter()?.model ?? null) : this.model;
        const title = chosen ? xrayMappingTitle(chosen, models) : undefined;
        if (title === undefined) {
            this.picker.removeAttribute("title");
        } else if (this.picker.title !== title) {
            this.picker.title = title;
        }
    }

    private renderBar(): void {
        const model = this.model;
        const several = this.view.models.length > 1;
        const all = this.showState.mode === "all";
        this.modelName.hidden = several || !model;
        this.modelName.textContent = model ? `${model.modelFile} · ${model.node}` : "";
        this.syntheticTag.hidden = all ? !this.shown.some((s) => isSynthetic(this.view, s.model)) : !(model && isSynthetic(this.view, model));
        this.unmappedTag.hidden = !(model && model.unmapped);
        // Several models: how many are drawn. The same whatever the table is filtered to, so the filter moves nothing
        // above the canvas; each model's own facts are in the legend and the summary.
        const facts = all ? this.words().facts : model ? modelFacts(model).join(" · ") : "";
        if (this.facts.textContent !== facts) {
            this.facts.textContent = facts;
        }
    }

    /**
     * The user picked an option of "Show": everything is drawn again from the events already read. Going back to one
     * model, the view shows the model the table was filtered to, else the model of the selection, so what the user
     * was looking at stays on screen.
     */
    private setShow(mode: Xray3dShow): void {
        if (mode === this.showChosen) {
            return;
        }
        if (mode === "one" && this.showState.mode === "all") {
            const carried = this.activeFilter()?.model.key ?? (this.outcome.kind === "row" ? this.outcome.model : null);
            if (carried !== null) {
                this.userKey = carried;
            }
            if (this.sort.key === "model") {
                // The "Model" column goes with the view: a sort by it has nothing to return to.
                this.sort = FILE_ORDER;
            }
        }
        this.showChosen = mode;
        this.dirty = true;
        this.render();
    }

    /** The user picked an option of "View": everything is drawn again from the events already read. */
    private setViewChoice(mode: Xray3dView3d): void {
        if (mode === this.viewChosen) {
            return;
        }
        this.viewChosen = mode;
        this.dirty = true;
        this.render();
        // The timeline's highlight is of the view now shown.
        this.emitHistoryEvidence();
    }

    private firstEventIdentity(first: ObservatoryEvent | null): number {
        if (first === null) {
            return 0;
        }
        let id = this.firstEventIds.get(first);
        if (id === undefined) {
            id = this.nextFirstEventId;
            this.nextFirstEventId += 1;
            this.firstEventIds.set(first, id);
        }
        return id;
    }

    /**
     * Decides what is drawn (`viewNow`) and why History is not, when it is not: it shows one model at a time, and
     * needs a per-layer sample of that model in view. The history is derived only while History is shown.
     */
    private resolveView(all: boolean): ViewDisabled {
        const model = this.model;
        let disabled: ViewDisabled = all ? "all-models" : model === null || model.layers.length === 0 ? "no-samples" : null;
        this.hist = null;
        this.histLayout = null;
        if (this.viewChosen === "history" && disabled === null && model !== null) {
            const firstId = this.firstEventIdentity(this.firstVisible);
            const key = `${this.renderSession}|${firstId}|${this.stamp ?? ""}|${model.key}|${this.visible.length}`;
            if (key !== this.histFor || this.histCache === null) {
                try {
                    const updated = updateHistory(this.histState, this.visible, model, {
                        session: this.renderSession,
                    });
                    const built = updated.history;
                    const layout = layoutHistory(built);
                    this.histState = updated.state;
                    this.histCache = { history: built, layout };
                    this.histFor = key;
                } catch (err) {
                    this.histState = null;
                    throw err;
                }
            }
            if (this.histCache.history.rows.length === 0) {
                disabled = "no-samples";
            } else {
                this.hist = this.histCache.history;
                this.histLayout = this.histCache.layout;
            }
        }
        this.viewNow = this.viewChosen === "history" && disabled === null ? "history" : "map";
        return disabled;
    }

    private histCache: { history: ModelHistory; layout: HistoryLayout } | null = null;
    private histState: HistoryState | null = null;
    private histRowVerification: { eventId: string; result: HistoryRowMergeVerification | null } | null = null;

    /**
     * The "View" control at the cursor: which option is shown, why History is disabled (the line under the control,
     * which the radio button names as its description, and the `title`) and the status line while History is
     * chosen and cannot be shown with data away. Written only when one of these changed.
     */
    private renderView(disabled: ViewDisabled): void {
        const effectiveView = this.scene ? this.scene.currentView : this.viewNow;
        const status = this.viewChosen === "history" && disabled === "no-samples" ? VIEW_STATUS_AWAY : "";
        const stamp = `${effectiveView}\u0001${this.scene ? "scene" : "none"}\u0001${disabled ?? ""}\u0001${status}`;
        if (stamp === this.viewStamp) {
            return;
        }
        this.viewStamp = stamp;
        // Another view has another key and other labels: both are measured again.
        this.keyBox = null;
        this.keyStamp = "";
        this.labelStamp = "";
        this.scene?.invalidateLabels();
        this.renderMotionNote();
        const map = this.viewInputs.get("map");
        const history = this.viewInputs.get("history");
        const label = history?.parentElement;
        if (!map || !history || !label) {
            return;
        }
        const refocus = disabled !== null && document.activeElement === history;
        history.disabled = disabled !== null;
        map.checked = effectiveView === "map";
        history.checked = effectiveView === "history";
        this.viewGroup.dataset.sceneView = effectiveView;
        this.viewGroup.setAttribute(
            "aria-description",
            effectiveView === "history" ? "History view active" : "Map view active",
        );
        map.parentElement?.setAttribute("data-active-view", effectiveView === "map" ? "true" : "false");
        label.setAttribute("data-active-view", effectiveView === "history" ? "true" : "false");
        if (effectiveView !== "history") {
            this.historyTable.hidden = true;
        }
        label.classList.toggle("disabled", disabled !== null);
        let line = "";
        if (disabled === null) {
            history.removeAttribute("title");
            history.removeAttribute("aria-describedby");
            label.removeAttribute("title");
        } else {
            const reason = viewReasonText(disabled);
            history.setAttribute("aria-describedby", status !== "" ? VIEW_STATUS_ID : VIEW_REASON_ID);
            history.title = reason;
            label.title = reason;
            line = status !== "" ? "" : reason;
        }
        if (this.viewReason.textContent !== line) {
            this.viewReason.textContent = line;
        }
        if (this.viewStatus.textContent !== status) {
            this.viewStatus.textContent = status;
        }
        if (refocus) {
            map.focus();
        }
    }

    /**
     * The "Show" control at the cursor: on the page only while more than one model is in view; "All models" disabled
     * with its reason (the line under the controls, which the radio button names as its description, and the
     * `title`) while more than four are; and the status line while the choice "All models" cannot be shown. As for
     * "Colour by", the status line gives the reason itself, so the option has no second line meanwhile. Written only
     * when one of these changed, so the status line (`role="status"`) is announced once per change.
     */
    private renderShow(): void {
        const state = this.showState;
        const stamp = `${state.present}\u0001${state.mode}\u0001${state.disabled ?? ""}\u0001${state.fallback}`;
        if (stamp === this.showStamp) {
            return;
        }
        this.showStamp = stamp;
        const one = this.showInputs.get("one");
        const allInput = this.showInputs.get("all");
        const label = allInput?.parentElement;
        // A control that goes away cannot keep the focus, and the browser would drop it on the page: `render` moves
        // it to the checked option of "Colour by", the control beside it, once that control is up to date.
        this.showLeftFocus = !state.present && (document.activeElement === one || document.activeElement === allInput);
        this.showGroup.hidden = !state.present;
        if (!one || !allInput || !label) {
            return;
        }
        // A disabled control cannot keep the focus: it moves to the option that is shown instead.
        const refocus = state.disabled !== null && document.activeElement === allInput;
        allInput.disabled = state.disabled !== null;
        one.checked = state.mode === "one";
        allInput.checked = state.mode === "all";
        label.classList.toggle("disabled", state.disabled !== null);
        let line = "";
        if (state.disabled === null) {
            allInput.removeAttribute("title");
            allInput.removeAttribute("aria-describedby");
            label.removeAttribute("title");
        } else {
            const said = state.fallback !== "";
            allInput.setAttribute("aria-describedby", said ? SHOW_STATUS_ID : SHOW_REASON_ID);
            allInput.title = state.disabled;
            label.title = state.disabled;
            line = said || !state.present ? "" : showReasonText(state.disabled);
        }
        if (this.showReason.textContent !== line) {
            this.showReason.textContent = line;
        }
        if (refocus) {
            one.focus();
        }
        if (this.showStatus.textContent !== state.fallback) {
            this.showStatus.textContent = state.fallback;
        }
    }

    /** The user picked a mode of "Colour by": everything that follows the mode is drawn again from the events already read. */
    private setColourBy(by: Xray3dColourBy): void {
        if (by === this.colourChosen) {
            return;
        }
        this.colourChosen = by;
        if (by !== "recency" && this.sort.key === "change") {
            // The user left the mode of the "Last change" column: a sort by it has nothing to return to.
            this.sort = FILE_ORDER;
        }
        this.dirty = true;
        this.render();
    }

    /**
     * The sort the table shows: the user's, except that a sort by "Last change" reads as file order while the column
     * is away (its mode's data is not in view).
     */
    private shownSort(): SortState {
        if (this.sort.key === "placement" && !hasPlacementColumn(this.activeFilter()?.rows ?? this.rows)) {
            return FILE_ORDER;
        }
        if (this.sort.key === "model" && this.showState.mode !== "all") {
            // As for "Last change": the "Model" column is away while one model is shown.
            return FILE_ORDER;
        }
        return this.sort.key === "change" && !(this.scale.by === "recency" && this.scale.perTensor) ? FILE_ORDER : this.sort;
    }

    /**
     * The "Colour by" control at the cursor: which mode is shown, which modes are disabled and why (the line under
     * the control, which the disabled radio button names as its description, and the `title`), and the status line
     * while the chosen mode's data is away. The status line gives the chosen mode's reason itself, so that mode has
     * no line of its own meanwhile and its radio button names the status line as its description
     * (`colourReasonId`). Written only when one of these changed, so the status line (`role="status"`) is
     * announced once per change.
     */
    private renderColour(fallback: string): void {
        const by = this.scale.by;
        // Several models: a mode is disabled only when none of them has its data.
        const history = this.viewNow === "history";
        // History: all three modes are off, with one line that says why; the choice itself returns on the map.
        const mapReasons = this.showState.mode === "all" ? this.words().colourReasons : COLOUR_MODES.map((mode) => colourUnavailable(mode, this.model, this.rows));
        const reasons = history ? COLOUR_MODES.map(() => COLOUR_IN_HISTORY) : mapReasons;
        // The sentence under the title: about every model file while several are shown. For one model it follows from the mode.
        const lede = this.showState.mode === "all" ? this.words().lede : COLOUR_LEDE[by];
        const stamp = `${history}\u0001${by}\u0001${reasons.map((r) => r ?? "").join("\u0001")}\u0001${mapReasons.map((r) => r ?? "").join("\u0001")}\u0001${fallback}\u0001${lede}`;
        if (stamp === this.colourStamp) {
            return;
        }
        this.colourStamp = stamp;
        let refocus = false;
        const lines: HTMLElement[] = [];
        COLOUR_MODES.forEach((mode, i) => {
            const input = this.colourInputs.get(mode);
            const label = input?.parentElement;
            if (!input || !label) {
                return;
            }
            const reason = reasons[i] ?? null;
            // A disabled control cannot keep the focus: it moves to the mode that is shown instead.
            refocus = refocus || (reason !== null && document.activeElement === input);
            input.disabled = reason !== null;
            input.checked = mode === by;
            label.classList.toggle("disabled", reason !== null);
            if (reason === null) {
                input.removeAttribute("title");
                input.removeAttribute("aria-describedby");
                label.removeAttribute("title");
            } else {
                // The visible line is the radio button's description; the titles repeat it for a pointer. While the
                // status line says why the chosen mode is away, that line is the description and no second one is added.
                const lineId = colourReasonId(mode, this.colourChosen, fallback);
                const id = history ? COLOUR_IN_HISTORY_ID : lineId;
                // The lines about data that is away stay as on the map (so that a switch of views moves nothing above
                // the canvas); in History the sentence about the view itself is the legend's first line.
                const mapReason = mapReasons[i] ?? null;
                if (mapReason !== null && lineId !== COLOUR_STATUS_ID) {
                    lines.push(h("span", { id: lineId, "data-colour": mode, text: colourReasonText(mode, mapReason) }));
                }
                input.setAttribute("aria-describedby", id);
                input.title = reason;
                label.title = reason;
            }
        });
        this.colourReasons.replaceChildren(...lines);
        if (refocus) {
            this.colourInputs.get(by)?.focus();
        }
        if (this.colourStatus.textContent !== fallback) {
            this.colourStatus.textContent = fallback;
        }
        if (this.lede.textContent !== lede) {
            this.lede.textContent = lede;
        }
    }

    /** The key inside the canvas frame in the mode shown: its name, heading, five entries (swatch and text) and note. */
    private renderKey(): void {
        const key = this.showState.mode === "all" ? this.words().key : colourKey(this.scale);
        const marks = this.viewNow === "history" ? (this.webgl && !this.contextLost && this.hist?.traced ? [{ what: "x3d-sw-fault", text: "hard faults" }] : []) : this.showState.mode === "all" ? this.words().keyMarks : this.webgl && !this.contextLost ? placementKey(this.rows) : [];
        const stamp = `${this.scale.by}\u0001${key.label}\u0001${key.title}\u0001${key.note}\u0001${key.entries.map((e) => `${e.tone}:${e.text}`).join("\u0001")}\u0001${marks.map((m) => `${m.what}:${m.text}`).join("\u0001")}`;
        if (stamp === this.keyStamp) {
            return;
        }
        this.keyStamp = stamp;
        this.key.setAttribute("aria-label", key.label);
        this.key.dataset.colour = this.scale.by;
        this.keyTitle.textContent = key.title;
        key.entries.forEach((entry, i) => {
            const shown = this.keyItems[i];
            if (!shown) {
                return;
            }
            const tone = TONES[entry.tone]!;
            shown.item.dataset.tone = tone;
            shown.swatch.className = `x3d-tone xray-${tone}`;
            shown.text.data = entry.text;
        });
        this.keyNote.textContent = key.note;
        this.keyNote.hidden = key.note === "";
        this.keyMarks.hidden = marks.length === 0;
        this.keyMarks.replaceChildren(...marks.map((m) => h("li", { "data-mark": m.what }, h("span", { class: `swatch x3d-sw ${m.what}`, "aria-hidden": "true" }), m.text)));
        // The key has another size now: its box is measured again when the labels next need it.
        this.keyBox = null;
        // The labels of several models keep clear of the key, and the scene is framed above a key that wraps
        // (`placeLabels`): the key has another size now.
        this.scene?.invalidateLabels();
    }

    /** "All models": the words of the state shown. Read by every part of the page that says something in that view. */
    private words(): ShownWords {
        const sorted = this.shownSort().key !== "file";
        const reducedMotion = this.reducedMotion();
        const key = `${this.shownStates}|${this.contextLost}|${this.filterKey ?? ""}|${sorted}|${reducedMotion}|${this.focusText.legend}`;
        if (this.wordsCache === null || key !== this.wordsKey) {
            this.wordsKey = key;
            this.wordsCache = shownWords({
                shown: this.shown,
                by: this.scale.by,
                listed: this.view.models,
                labels: this.listedLabels,
                synthetic: (m) => isSynthetic(this.view, m),
                scene: !this.webgl ? "none" : this.contextLost ? "lost" : "webgl",
                only: this.activeFilter(),
                sorted,
                owners: this.owners,
                gpuShown: this.gpuShown,
                layout: this.layout,
                reducedMotion,
                linkedLegend: this.focusText.legend,
            });
        }
        return this.wordsCache;
    }

    private renderNotices(): void {
        // Several models: each model's own notice, led by its name.
        const items = this.showState.mode === "all" ? this.words().notices : memoryNotices(this.model, this.webgl);
        const stamp = items.map((i) => `${i.id}|${i.strong}|${i.text}`).join("\u0001");
        if (stamp === this.noticeStamp) {
            return;
        }
        this.noticeStamp = stamp;
        this.notices.replaceChildren(...items.map((i) => h("div", { class: "x3d-notice", role: "note", "data-notice": i.id }, h("strong", { text: i.strong }), i.text)));
    }

    private renderCanvasNote(): void {
        const text =
            this.viewNow === "history"
                ? canvasNoteText({ contextLost: this.contextLost, blocks: this.histLayout?.cells.length ?? 0, gpu: 0, unmapped: false })
                : this.showState.mode === "all"
                ? this.words().canvasNote
                : canvasNoteText({
                      contextLost: this.contextLost,
                      blocks: this.layout.blocks.length,
                      gpu: this.layout.gpu.length,
                      unmapped: this.model?.unmapped ?? false,
                  });
        this.canvasNote.hidden = text === "";
        if (this.canvasNote.textContent !== text) {
            this.canvasNote.textContent = text;
        }
    }

    /**
     * The legend while several models are shown: what the colour is, one line per model (its name, how much of it is
     * drawn and whatever differs: layers mode, its own largest hard-fault total, the Resident tones with the reason),
     * the tones without WebGL, and what the scene's parts mean. With or without the canvas the model lines are there,
     * so the legend carries the view when there is no scene.
     */
    private renderLegendAll(): void {
        const words = this.words();
        this.key.hidden = !words.keyShown;
        const texts = words.legend;
        const stamp = `all\u0002${texts.map((t) => `${t.kind}\u0001${t.what}\u0001${t.text}`).join("\u0002")}`;
        if (stamp === this.legendStamp) {
            return;
        }
        this.legendStamp = stamp;
        this.legend.hidden = texts.length === 0;
        this.legend.replaceChildren(
            ...texts.map(({ kind, what, text }) =>
                kind === "text"
                    ? h("li", { class: "x3d-legend-text", "data-legend": what, text })
                    : kind === "resident"
                      ? h("li", { "data-resident-tone": what }, h("span", { class: `swatch x3d-sw xray-${what}`, "aria-hidden": "true" }), text)
                      : h("li", {}, h("span", { class: `swatch x3d-sw ${what}`, "aria-hidden": "true" }), text),
            ),
        );
    }

    /** The legend of the History view: what the directions, the height, the colour and the marks mean. */
    private renderLegendHistory(hist: ModelHistory): void {
        const scene = this.webgl && !this.contextLost;
        const colour = colourLegend(this.scale);
        this.key.hidden = !scene || this.histLayout?.cells.length === 0;
        const texts = historyLegend(hist, scene, this.focusText.legend);
        const tones = this.webgl ? [] : colour.tones;
        const stamp = `history\u0002${tones.map((t) => `${t.tone}:${t.text}`).join("|")}\u0002${texts.map((t) => `${t.kind}\u0001${t.what}\u0001${t.text}`).join("\u0002")}`;
        if (stamp === this.legendStamp) {
            return;
        }
        this.legendStamp = stamp;
        const item = (swatch: string, text: string): HTMLElement => h("li", {}, h("span", { class: `swatch x3d-sw ${swatch}`, "aria-hidden": "true" }), text);
        const items = [
            ...tones.map((t) => item(`xray-${TONES[t.tone]!}`, t.text)),
            ...texts.map((t) => (t.kind === "text" ? h("li", { class: "x3d-legend-text", "data-legend": t.what, ...(t.what === "colour" ? { id: COLOUR_IN_HISTORY_ID } : {}), text: t.text }) : item(t.what, t.text))),
        ];
        this.legend.hidden = items.length === 0;
        this.legend.replaceChildren(...items);
    }

    private renderLegend(): void {
        if (this.viewNow === "history" && this.hist !== null) {
            this.renderLegendHistory(this.hist);
            return;
        }
        if (this.showState.mode === "all") {
            this.renderLegendAll();
            return;
        }
        const layout = this.layout;
        const reduced = this.reducedMotion();
        const rows = layout.rows.map((r) => r.group).join(", ");
        const traced = this.model !== null && faultsTraced(this.model);
        // The key of the five tones is in the canvas frame while something is drawn in them.
        this.key.hidden = layout.mode === "empty";
        // The legend follows "Colour by": in a mode other than Resident its first line says what the colour is and by
        // which rule, and without WebGL it lists the tones of the mode shown as well. The tones are listed whether
        // or not anything is drawn, as they were before the modes; the first line and the note are about rows that
        // are coloured, so an empty layout has neither.
        const words = colourLegend(this.scale);
        const coloured = layout.mode !== "empty";
        const placement = this.webgl && !this.contextLost ? placementLegend(this.rows) : [];
        const stamp = `${this.webgl}|${layout.mode}|${rows}|${layout.gpu.length}|${reduced}|${this.model?.layerBucket ?? 1}|${traced}|${words.lead}|${words.note}|${words.tones.map((t) => `${t.tone}:${t.text}`).join("|")}|${placement.map((p) => p.text).join("|")}|${this.focusText.legend}`;
        if (stamp === this.legendStamp) {
            return;
        }
        this.legendStamp = stamp;
        const item = (swatch: string, text: string): HTMLElement => h("li", {}, h("span", { class: `swatch x3d-sw ${swatch}`, "aria-hidden": "true" }), text);
        const items: HTMLElement[] = [];
        if (coloured && words.lead !== "") {
            // With or without the canvas (the key in its frame takes no pointer, so it has no tooltip to say this).
            items.push(h("li", { class: "x3d-legend-text", "data-legend": "colour", text: words.lead }));
        }
        if (!this.webgl) {
            // Without the canvas there is no key in its frame: the tones (the table uses them) are listed here.
            items.push(...words.tones.map((t) => item(`xray-${TONES[t.tone]!}`, t.text)));
            if (coloured && words.note !== "") {
                items.push(h("li", { class: "x3d-legend-text", "data-legend": "colour-note", text: words.note }));
            }
        }
        if (this.webgl && layout.mode === "tensors") {
            items.push(
                item("x3d-sw-size", "Block length, front to back: tensor size (16× the bytes = 2× the length); 1 MiB or less is the shortest, 1 GiB or more the longest"),
                item("x3d-sw-axis", "Left to right: embeddings, then the layers in order, then output"),
                item("x3d-sw-rows", `Rows, back to front: ${rows}`),
            );
            if (traced) {
                items.push(item("x3d-sw-fault", faultLegendText(reduced)));
            }
        } else if (this.webgl && layout.mode === "layers") {
            const bucket = this.model?.layerBucket ?? 1;
            items.push(item("x3d-sw-axis", `Left to right: one slab per layer${bucket > 1 ? ` cell (${bucket} layers each)` : ""}, in order`));
        }
        if (layout.mode !== "empty" && !traced) {
            // Said with or without WebGL (the table's hard-faults column reads "not traced" too). No swatch: nothing is drawn for it.
            items.push(h("li", { class: "x3d-legend-text", "data-legend": "untraced", text: UNTRACED_TEXT }));
        }
        if (this.webgl && layout.gpu.length > 0) {
            // With no block drawn (an unmapped model) the column stands alone.
            const where = layout.blocks.length > 0 ? "Column beside the model" : "Column";
            items.push(item("x3d-sw-gpu", `${where}: the process's VRAM (fill) against the adapter's dedicated memory (outline)`));
        }
        if (this.webgl && layout.blocks.length > 0) {
            items.push(...placement.map((p) => item(p.what, p.text)));
            if (this.focusText.legend !== "") {
                items.push(item("x3d-sw-linked", this.focusText.legend));
            }
            items.push(item("x3d-sw-selected", "Outline: the selected block"));
        }
        this.legend.hidden = items.length === 0;
        this.legend.replaceChildren(...items);
    }

    private renderSummary(): void {
        if (this.viewNow === "history" && this.hist !== null && this.model !== null) {
            const mapping = xrayMappingSuffix(this.model, this.view.models);
            const text = historySummary(this.hist, this.model.modelFile, mapping);
            if (this.summary.textContent !== text) {
                this.summary.textContent = text;
                this.canvas.setAttribute("aria-label", canvasLabel(this.model.modelFile, mapping));
            }
            return;
        }
        if (this.showState.mode === "all") {
            const words = this.words();
            if (this.summary.textContent !== words.summary) {
                this.summary.textContent = words.summary;
                this.canvas.setAttribute("aria-label", words.canvasLabel);
            }
            return;
        }
        const model = this.model;
        // " · mapping N" where another listed model has the same name, as in the picker.
        const mapping = model ? xrayMappingSuffix(model, this.view.models) : "";
        const text = model ? summaryText(model, this.rows, isSynthetic(this.view, model), mapping, this.scale) : "No model file is mapped at the replay cursor.";
        if (this.summary.textContent !== text) {
            this.summary.textContent = text;
            this.canvas.setAttribute("aria-label", model ? `3D memory map of ${model.modelFile}${mapping}` : "3D memory map");
        }
    }

    /**
     * The GPU list. One model: the adapters of the session, as before. Several models: one entry per adapter and
     * process (VRAM is per process), each naming the models of its process, for every process with a model shown.
     * A process is told by node and pid; where X-ray reports no pid the entry is its X-ray instance's and says so.
     */
    private renderGpu(): void {
        const all = this.showState.mode === "all";
        const entries: { g: XrayGpuAdapter; of: string }[] = [];
        let title = "GPU memory of the process";
        if (all) {
            const words = this.words();
            entries.push(...words.gpu.map(({ adapter, of }) => ({ g: adapter, of })));
            title = words.gpuTitle;
        } else {
            entries.push(...this.view.gpu.map((g) => ({ g, of: "" })));
        }
        this.gpuSection.hidden = entries.length === 0;
        const stamp = `${title}\u0001${entries.map(({ g, of }) => `${g.luid}|${g.name}|${g.processDedicated}|${g.dedicatedTotal}|${g.processShared}|${of}`).join("\u0001")}`;
        if (stamp === this.gpuStamp) {
            return;
        }
        this.gpuStamp = stamp;
        this.gpuTitle.textContent = title;
        this.gpuList.replaceChildren(
            ...entries.map(({ g, of }) => {
                const share = gpuShare(g);
                const vram = gpuVramText(g);
                const name = of === "" ? g.name : `${g.name}, ${of}`;
                const fill = h("span", { class: "x3d-meter-fill", style: `width:${share === null ? 0 : Math.round(share * 1000) / 10}%` });
                const meter =
                    share === null
                        ? null
                        : h("span", { class: "x3d-meter", role: "meter", "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": Math.round(share * 100), "aria-label": `${name}: ${vram}` }, fill);
                return h("li", { class: "x3d-gpu-item", "data-luid": g.luid }, h("strong", { text: name }), meter, h("span", { class: "muted", text: `${vram} · shared ${fmtBytes(g.processShared)}` }));
            }),
        );
    }

    /**
     * The table while several models are shown: every model's rows (or the rows of the model the picker filters to)
     * with a "Model" column, in the order of the models and, inside a model, of its file. Each row's swatch is in its
     * own model's scale. Tensors and layer cells can stand in one table (a model in layers mode beside one with a
     * tensor list): the columns are then the tensor table's, and a layer cell's size, group and type read "not reported".
     */
    private renderTableAll(): void {
        const words = this.words().table;
        const rows = words.rows;
        const only = this.activeFilter();
        this.tableTitle.textContent = words.title;
        const sort = this.shownSort();
        this.fileOrder.hidden = sort.key === "file" || rows.length === 0;
        this.setFileOrderTitle(words.fileOrderTitle);
        this.table.render({
            structureKey: `${this.layout.key}|${only ? only.model.key : ""}`,
            mode: words.mode,
            rows: sortRows(rows, sort),
            sort,
            selectedId: this.outcome.kind === "row" ? this.outcome.rowId : null,
            colour: this.scale,
            colourOf: (row) => this.scaleOf(row),
            changeSample: words.changeSample,
            placementText: words.placementText,
            modelColumn: true,
            linked: { ids: this.focusRows, text: LINKED_MARK },
            ...(words.nameHead === null ? {} : { nameHead: words.nameHead }),
            caption: words.caption,
            emptyText: words.empty,
        });
        if (this.tableObserver) {
            this.renderTableCount();
        } else {
            this.measureTable(true);
        }
    }

    /** The "File order" button says what its order is: one file's, or with several models the models' and each file's. */
    private setFileOrderTitle(title: string): void {
        if (this.fileOrder.title !== title) {
            this.fileOrder.title = title;
        }
    }

    /** The table of the History view: the samples, newest first; the tensor table is out of the page meanwhile. */
    private renderTableHistory(hist: ModelHistory): void {
        const model = this.model!;
        const mapping = xrayMappingSuffix(model, this.view.models);
        this.table.element.hidden = true;
        this.historyTable.hidden = false;
        this.tableTitle.textContent = TABLE_TITLE;
        this.fileOrder.hidden = true;
        this.historyTable.render({ history: hist, selectedId: this.histSelected()?.row ? rowId(this.histSelected()!.row) : null, caption: tableCaption(model.modelFile, mapping), emptyText: tableEmpty(model.modelFile) });
        const count = tableCount(hist);
        if (this.tableCount.textContent !== count) {
            this.tableCount.textContent = count;
        }
    }

    private renderTable(): void {
        if (this.viewNow === "history" && this.hist !== null && this.model !== null) {
            this.renderTableHistory(this.hist);
            return;
        }
        this.table.element.hidden = false;
        this.historyTable.hidden = true;
        if (this.showState.mode === "all") {
            this.renderTableAll();
            return;
        }
        const layers = this.layout.mode === "layers";
        const n = this.rows.length;
        this.tableTitle.textContent = layers ? "Layers" : "Tensors";
        const sort = this.shownSort();
        const sorted = sort.key !== "file";
        this.fileOrder.hidden = !sorted || n === 0;
        this.setFileOrderTitle(FILE_ORDER_TITLE);
        const model = this.model;
        this.table.render({
            structureKey: this.layout.key,
            mode: layers ? "layers" : "tensors",
            rows: sortRows(this.rows, sort),
            sort,
            // The row the selection is on; none while its row is not in the model shown.
            selectedId: this.outcome.kind === "row" ? this.outcome.rowId : null,
            colour: this.scale,
            linked: { ids: this.focusRows, text: LINKED_MARK },
            caption: `${layers ? "Layers" : "Tensors"} of ${model ? `${model.modelFile}${xrayMappingSuffix(model, this.view.models)}` : "the model"} at the replay cursor. Activate a row to open its evidence event in the Inspector; Up and Down move between rows.`,
            emptyText: !model
                ? "No model file is mapped at the replay cursor."
                : model.unmapped
                  ? "Unmapped at the replay cursor: there are no tensors to list."
                  : "No tensors or layers to list at the replay cursor.",
        });
        if (this.tableObserver) {
            this.renderTableCount();
        } else {
            this.measureTable(true);
        }
    }

    /** The count line beside the table's title, with the scroll cue while the tensor table is wider than its box. */
    private renderTableCount(): void {
        if (this.viewNow === "history" && this.hist !== null) {
            // The History table has its own count line (`renderTableHistory`).
            return;
        }
        let text: string;
        if (this.showState.mode === "all") {
            const words = this.words().table;
            text = words.count !== "" && this.tableOverflows && words.rows.some((r) => r.bytes !== null) ? `${words.count}${words.scrollCue}` : words.count;
        } else {
            const tableSeq = this.layout.mode === "tensors" && this.model !== null ? this.model.tableSeq : null;
            text = tableCountText(
                this.rows.length,
                this.layout.mode === "layers" ? "layers" : "tensors",
                this.shownSort().key !== "file",
                this.tableOverflows,
                hasPlacementColumn(this.rows),
                tableSeq,
            );
        }
        if (this.tableCount.textContent !== text) {
            this.tableCount.textContent = text;
        }
    }

    /** Reads whether the table overflows its box sideways; the count line is written again when that changed (or when `always`). */
    private measureTable(always = false): void {
        const overflows = this.table.overflowsSideways();
        if (overflows !== this.tableOverflows || always) {
            this.tableOverflows = overflows;
            this.renderTableCount();
        }
    }

    private setSort(sort: SortState): void {
        this.sort = sort;
        this.renderTable();
    }

    /** The selected History row and slot among the rows shown; null for none, or when the sample is no longer among them. */
    private histSelected(): { row: ModelHistory["rows"][number]; index: number; slot: number | null } | null {
        const sel = this.histSel;
        const hist = this.hist;
        if (sel === null || hist === null) {
            return null;
        }
        const index = hist.rows.findIndex((r) => r.eventIds.includes(sel.eventId));
        return index < 0 ? null : { row: hist.rows[index]!, index, slot: sel.slot !== null && sel.slot < hist.slots ? sel.slot : null };
    }

    private renderSelectionHistory(hist: ModelHistory): void {
        const sel = this.histSel;
        const found = this.histSelected();
        const stamp = sel === null ? "none" : found === null ? `gone|${sel.eventId}` : `${sel.eventId}|${found.slot}|${found.row.width}|${found.row.shares.join(",")}|${found.row.marks.join(",")}|${this.histRowVerification?.eventId === sel.eventId ? (this.histRowVerification.result ? `${this.histRowVerification.result.matches}:${this.histRowVerification.result.sampleCount}` : "none") : ""}`;
        if (stamp === this.selectionStamp) {
            return;
        }
        this.selectionStamp = stamp;
        if (sel === null) {
            this.selection.replaceChildren(h("p", { class: "muted small", text: SELECT_PROMPT }));
            return;
        }
        const clear = h("button", { type: "button", class: "small", text: "Clear selection", title: "Clear the selection (Escape)" });
        clear.addEventListener("click", () => this.selectHistory(null, "table"));
        if (found === null) {
            this.selection.replaceChildren(h("p", { class: "x3d-selection-actions" }, h("span", { class: "muted small x3d-selection-gone", text: SELECTION_GONE }), clear));
            return;
        }
        const words = found.slot === null ? selectedSample(hist, found.row) : selectedCell(hist, found.row, found.slot);
        const event = hist.events.get(found.row.eventIds[0]!);
        const open = h("button", { type: "button", class: "link", text: event ? `${event.event_type} \u00b7 ${event.event_id}` : "no evidence event at the cursor" });
        if (event) {
            open.addEventListener("click", () => this.cb.onInspect(event));
        } else {
            open.disabled = true;
        }
        const verify = h("button", { type: "button", class: "small", text: "Verify row", "data-testid": "x3d-verify-row" });
        verify.addEventListener("click", () => {
            const result = verifyHistoryRowWithMerge(hist, found.row);
            this.histRowVerification = { eventId: sel.eventId, result };
            this.renderSelectionHistory(hist);
        });
        const verification = this.histRowVerification?.eventId === sel.eventId ? this.histRowVerification.result : undefined;
        const verifyNote = verification
            ? h("span", {
                class: "muted small mono",
                role: "status",
                "data-testid": "x3d-row-verification",
                text: verification.matches
                    ? `mergeSamples ok (${verification.sampleCount} samples)`
                    : `mergeSamples mismatch (shares=${verification.shareMismatches} faults=${verification.faultMismatches} unk=${verification.unknownMismatches} marks=${verification.markMismatches})`,
            })
            : null;
        this.selection.replaceChildren(
            h("p", {}, h("strong", { class: "x3d-selected-name", text: words.head }), ` \u00b7 ${words.facts.join(" \u00b7 ")}`),
            h("p", { class: "muted small", text: allLayersText(hist, found.row) }),
            h("p", { class: "x3d-selection-actions" }, h("span", { class: "muted small", text: "Evidence: " }), open, verify, verifyNote, clear),
        );
    }

    /** Writes the History scene's state: the selected cell and the linked column. */
    private showHistoryScene(): void {
        if (!this.scene || !this.histLayout) {
            return;
        }
        const sel = this.histSelected();
        this.scene.showHistory(this.histLayout, { selected: sel ? { row: sel.index, slot: sel.slot } : null, linkedSlot: this.histLinkedSlot });
    }

    /** The timeline's and event table's highlight: the evidence of the selection of the view shown. */
    private emitHistoryEvidence(): void {
        if (this.viewNow === "history") {
            const found = this.histSelected();
            this.cb.onEvidence(found ? [...found.row.eventIds, ...found.row.faultEventIds] : []);
            return;
        }
        const row = this.selectedRow();
        const event = row && row.evidenceId !== "" ? this.view.events.get(row.evidenceId) : undefined;
        this.cb.onEvidence(event ? [event.event_id] : []);
    }

    /**
     * Selects a sample of the History view (null clears) and opens its newest event in the Inspector without moving
     * the cursor. A cell picked in the scene of a linked model file sets the shared focus to its layer's first layer;
     * nothing else does, and nothing clears a focus.
     */
    private selectHistory(pick: { eventId: string; slot: number | null } | null, from: "scene" | "table"): void {
        const hist = this.hist;
        if (this.histSel?.eventId !== pick?.eventId) {
            this.histRowVerification = null;
        }
        this.histSel = pick;
        if (hist === null) {
            return;
        }
        const found = this.histSelected();
        this.showHistoryScene();
        this.renderTable();
        this.renderSelection();
        if (found && from === "scene") {
            this.historyTable.reveal(rowId(found.row));
        }
        this.emitHistoryEvidence();
        const event = found ? hist.events.get(found.row.eventIds[0]!) : undefined;
        if (event) {
            this.cb.onInspect(event);
        }
        if (found && found.slot !== null && from === "scene" && this.model) {
            const focus = focusOfMemoryPick(this.sideOf(this.model), { layer: historySlotLayers(hist, found.slot).from }, this.loaded);
            if (focus !== null) {
                this.cb.onFocus?.(focus);
            }
        }
    }

    private renderSelection(): void {
        if (this.viewNow === "history" && this.hist !== null && this.model !== null) {
            this.renderSelectionHistory(this.hist);
            return;
        }
        const selected = this.selected;
        const row = this.selectedRow();
        const event = row && row.evidenceId !== "" ? this.view.events.get(row.evidenceId) : undefined;
        const gone = this.outcome.kind === "not-in-models" ? "not-in-models" : "not-in-model";
        // A selection of one model says which mapping it is of while its row is away: a tensor of that name may be on screen.
        const of = selected?.pinned ? selected.of : null;
        const facts = row ? this.factsOf(row).join(" · ") : "";
        const stamp =
            selected === null || this.outcome.kind === "none"
                ? "none"
                : !row
                  ? `gone|${gone}|${selected.id}|${of === null ? "" : mappingNameText(of)}`
                  : `${row.id}|${facts}|${event?.event_id ?? ""}`;
        if (stamp === this.selectionStamp) {
            return;
        }
        this.selectionStamp = stamp;
        if (selected === null || this.outcome.kind === "none") {
            this.selection.replaceChildren(h("p", { class: "muted small", text: "Select a block in the scene or a row of the table to open its evidence event in the Inspector." }));
            return;
        }
        const clear = h("button", { type: "button", class: "small", text: "Clear selection", title: "Clear the selection (Escape)" });
        clear.addEventListener("click", () => this.select(null, "table"));
        if (!row) {
            // By the name the row had when it was selected ("layer 3"), never by its internal id ("layer-slot:3").
            const text = selectionGoneText(this.selectedLabel, gone, of);
            this.selection.replaceChildren(h("p", { class: "x3d-selection-actions" }, h("span", { class: "muted small x3d-selection-gone", text }), clear));
            return;
        }
        const open = h("button", { type: "button", class: "link", text: event ? `${event.event_type} · ${event.event_id}` : "no evidence event at the cursor" });
        if (event) {
            open.addEventListener("click", () => this.cb.onInspect(event));
        } else {
            open.disabled = true;
        }
        this.selection.replaceChildren(
            // While several models are shown the first fact is the model the tensor belongs to (`rowFacts`).
            h("p", {}, h("strong", { class: "x3d-selected-name", text: `Selected ${row.name}` }), ` · ${facts}`),
            h("p", { class: "x3d-selection-actions" }, h("span", { class: "muted small", text: "Evidence: " }), open, clear),
        );
    }

    /** Selects a block or row (null clears) and opens its evidence event in the Inspector without moving the cursor. */
    select(id: string | null, from: "scene" | "table"): void {
        const picked = id !== null ? this.rowsById.get(id) : undefined;
        // The row's own id and the model it is a row of: of that model alone where all models are shown, by name otherwise.
        this.selected = picked ? selectionOf(picked, this.model?.key ?? null, this.selectionModels()) : null;
        if (picked?.model && from === "scene" && this.activeFilter() !== null && this.filterKey !== picked.model.key) {
            // A block of a model the table is filtered away from: the table lists every model again, so the row can be shown.
            this.filterKey = null;
            this.renderPicker();
            // The summary says what the table lists.
            this.renderSummary();
        }
        this.resolve();
        const row = this.selectedRow();
        // A layer cell is the row without a size.
        this.selectedLabel = row ? { name: row.name, what: row.bytes === null ? "layer cell" : "tensor" } : null;
        this.scene?.setSelected(row ? row.index : null);
        this.renderTable();
        this.renderSelection();
        if (row && from === "scene") {
            this.table.reveal(row.id);
        }
        const event = row && row.evidenceId !== "" ? this.view.events.get(row.evidenceId) : undefined;
        this.cb.onEvidence(event ? [event.event_id] : []);
        if (event) {
            this.cb.onInspect(event);
        }
        // The user's own pick in a linked model file sets the shared focus: that model and the row's layer. A pick
        // in a model file that is not linked leaves the focus as it is (in "All models" it may be on another model
        // shown); choosing such a model in the picker is what clears it. Escape does not touch it either.
        const owner = picked ? (picked.model ? this.shown.find((s) => s.model.key === picked.model!.key)?.model : this.model) : null;
        const focus = picked && owner ? focusOfMemoryPick(this.sideOf(owner), picked, this.loaded) : null;
        if (focus !== null) {
            this.cb.onFocus?.(focus);
        }
    }

    // -------------------------------------------------------------- hover + labels

    private showHover(hit: SceneHit | null, clientX: number, clientY: number): void {
        this.hover = hit;
        this.renderHover();
        if (hit === null || this.hoverLabel.hidden) {
            return;
        }
        // Beside the pointer, kept inside the canvas box.
        const wrap = this.canvasWrap.getBoundingClientRect();
        const w = this.hoverLabel.offsetWidth;
        const hgt = this.hoverLabel.offsetHeight;
        let x = clientX - wrap.left + 14;
        let y = clientY - wrap.top + 14;
        if (x + w > wrap.width - 4) {
            x = clientX - wrap.left - w - 10;
        }
        if (y + hgt > wrap.height - 4) {
            y = clientY - wrap.top - hgt - 10;
        }
        this.hoverLabel.style.transform = `translate(${Math.round(Math.max(4, x))}px, ${Math.round(Math.max(4, y))}px)`;
    }

    /** Fills the hover label for the current hit (also after an update, so the numbers under a resting pointer stay current). */
    private renderHover(): void {
        const hit = this.hover;
        let name = "";
        let lines: string[] = [];
        let tone = "";
        if (hit?.kind === "block") {
            const row = this.rows[hit.index];
            if (row) {
                name = row.name;
                // While several models are shown the first line names the row's model (`rowFacts`).
                lines = this.factsOf(row);
                // The swatch beside the name is the block's colour in the mode shown.
                tone = TONES[rowTone(row, this.scaleOf(row))] ?? "";
            }
        } else if (hit?.kind === "cell" && this.hist !== null) {
            const row = this.hist.rows[hit.row];
            const share = row?.shares[hit.slot];
            if (row) {
                const words = hoverCell(this.hist, row, hit.slot);
                name = words.name;
                lines = words.lines;
                tone = share === null || share === undefined ? "" : (TONES[toneIndex(share)] ?? "");
            }
        } else if (hit?.kind === "gpu") {
            const of = this.showState.mode === "all" ? this.gpuShown[hit.index] : undefined;
            const g = this.showState.mode === "all" ? of?.adapter : this.view.gpu[hit.index];
            if (g) {
                name = g.name;
                lines = [gpuVramText(g), `shared GPU memory ${fmtBytes(g.processShared)}`, ...(of ? [gpuOwnerText(of.owner)] : [])];
            }
        }
        if (name === "") {
            this.hoverLabel.hidden = true;
            this.hoverStamp = "";
            return;
        }
        const stamp = `${name}\u0001${tone}\u0001${lines.join("\u0001")}`;
        if (stamp !== this.hoverStamp) {
            this.hoverStamp = stamp;
            this.hoverLabel.replaceChildren(
                h("div", { class: "x3d-hover-name" }, tone ? h("span", { class: `x3d-tone xray-${tone}` }) : null, h("strong", { text: name })),
                ...lines.map((line) => h("div", { class: "x3d-hover-line", text: line })),
            );
        }
        this.hoverLabel.hidden = false;
    }

    /**
     * Places the scene's labels. One model: as before. Several models reach further down the canvas, where the key
     * stands, so their labels also keep clear of the key's box; a label that would be under it moves to its other
     * anchor or is left out. The box is measured once and kept until the key's content, the canvas size, the window
     * size or the theme changes, so a camera move reads no layout.
     */
    private placeLabels(labels: ProjectedLabel[], width: number, height: number): void {
        const key = this.key;
        let avoid: { left: number; top: number; width: number; height: number }[] = [];
        const size = `${width}x${height}`;
        if (key.hidden) {
            this.scene?.setBottomInset(0);
        } else if (this.keyBox === null || this.keyBoxFor !== size) {
            this.keyBox = { left: key.offsetLeft, top: key.offsetTop, width: key.offsetWidth, height: key.offsetHeight };
            this.keyBoxFor = size;
            if (this.viewNow === "history") {
                // The key stands over the foot of the canvas: the whole surface and its labels are framed above it.
                if (this.scene?.setBottomInset(height - this.keyBox.top + 4)) {
                    // Wait for the freshly projected frame requested by setBottomInset rather than stamping stale labels.
                    return;
                }
            } else {
                // A key that wraps (the marks beside the tones in a narrow canvas) covers more of the scene's foot: the
                // scene is framed above the rows after the first. One row is one entry's height.
                const style = getComputedStyle(key);
                const rows = key.clientHeight - (parseFloat(style.paddingTop) || 0) - (parseFloat(style.paddingBottom) || 0);
                const row = this.keyItems[0]?.item.offsetHeight ?? 0;
                this.scene?.setBottomInset(row > 0 && rows - row >= row / 2 ? rows - row : 0);
            }
        }
        if (this.showState.mode === "all" && !key.hidden && this.keyBox) {
            avoid = [this.keyBox];
        }
        // History: every label is measured as drawn, so no font cuts one and none overlaps another.
        const kept = cullLabels(labels, width, height, avoid, this.viewNow === "history" ? (l) => this.measureLabel(l) : undefined);
        const stamp = labelsStamp(kept);
        if (stamp === this.labelStamp) {
            return;
        }
        this.labelStamp = stamp;
        this.labels.replaceChildren(
            ...kept.map((l) => h("span", { class: `x3d-label x3d-label-${l.kind}`, "data-label": l.id, style: `transform: translate(${Math.round(l.x)}px, ${Math.round(l.y)}px)`, text: l.text })),
        );
    }

    /** The width a label's text has as drawn, in CSS pixels, measured on a hidden twin in the label layer (computed font included). */
    private measureLabel(label: ProjectedLabel): number {
        const id = `${label.kind}\u0001${label.text}`;
        let width = this.labelWidths.get(id);
        if (width === undefined) {
            this.labelProbe.className = `x3d-probe x3d-probe-${label.kind}`;
            this.labelProbe.textContent = label.text;
            width = Math.ceil(this.labelProbe.getBoundingClientRect().width);
            this.labelWidths.set(id, width);
        }
        return width;
    }

    /** Removes the listeners this panel added and releases the scene with its WebGL context. */
    dispose(): void {
        this.motion?.removeEventListener?.("change", this.onMotionChange);
        document.removeEventListener("visibilitychange", this.onVisibilityChange);
        window.removeEventListener("resize", this.onWindowResize);
        document.fonts?.removeEventListener?.("loadingdone", this.onFontsLoaded);
        this.tableObserver?.disconnect();
        this.focusRow.dispose();
        this.active = false;
        this.scene?.dispose();
        this.scene = null;
        this.viewStamp = "";
        if (window.__observatoryXray3d) {
            delete window.__observatoryXray3d;
        }
        if (window.__observatoryXray3dFocus) {
            delete window.__observatoryXray3dFocus;
        }
        if (window.__observatoryXray3dHistory) {
            delete window.__observatoryXray3dHistory;
        }
    }
}
