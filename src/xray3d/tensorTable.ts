/**
 * The table of the 3D Memory tab: one row per block of the scene, with the
 * same numbers the hover label shows. It is the text alternative of the
 * canvas, the keyboard path to every block's evidence event, and the whole
 * view when WebGL is unavailable.
 *
 * Rows are built once per table (a model can have 2000 tensors) and patched
 * in place afterwards: an update that only moves residency rewrites the cells
 * that changed, so focus and scroll position survive live data.
 *
 * The one tone swatch of a row stands beside the measure the blocks are
 * coloured by ("Colour by" of the panel): in the Resident cell, in the Hard
 * faults cell, or in the "Last change" column, which the tensor table has
 * only while that mode is shown (the rows are then built again). While
 * several models are shown ("Show: All models") the table has a "Model"
 * column, first; in the one-model view it has none. Reported load placement or execution adds the "GPU / CPU"
 * column after the existing columns, including in a layers-only table.
 *
 * Keyboard, in Tab order: the scroll region itself (focusable so the arrow
 * keys scroll it, as the 3D Inference tab's table region is), each column
 * header's sort button, then the rows as one stop (roving tabindex on the row
 * buttons): Up, Down, Page Up, Page Down, Home and End move between rows,
 * Enter or Space opens the row's evidence event.
 */
import { fmtBytes, residencyTone } from "../xray/model";
import { h } from "../renderer/dom";
import {
    CHANGE_NOT_REPORTED,
    CHANGE_NOT_REPORTED_TITLE,
    changeReported,
    changeText,
    changeTitleText,
    FAULTING_NOW,
    faultsText,
    faultsTitleText,
    hasPlacementColumn,
    placementCellText,
    rowTone,
    type ColourScale,
    type MemoryRow,
    type SortKey,
    type SortState,
} from "./readout";
import { fmtResident, TONE_TEXT, TONES, type ResidencyTone } from "./tones";

export type TableMode = "tensors" | "layers";

interface Column {
    key: SortKey;
    title: string;
    numeric: boolean;
}

const COLUMNS: Record<TableMode, readonly Column[]> = {
    tensors: [
        // What the tab is for comes first: in a narrow column the table scrolls sideways, and these three stay in sight.
        { key: "name", title: "Tensor", numeric: false },
        { key: "ratio", title: "Resident", numeric: true },
        { key: "faults", title: "Hard faults", numeric: true },
        { key: "bytes", title: "Size", numeric: true },
        { key: "layer", title: "Layer", numeric: true },
        { key: "group", title: "Group", numeric: false },
        { key: "type", title: "Type", numeric: false },
    ],
    layers: [
        { key: "layer", title: "Layers", numeric: false },
        { key: "ratio", title: "Resident", numeric: true },
        { key: "faults", title: "Hard faults", numeric: true },
    ],
};

/** Only while the blocks are coloured by the last change: second, so the measure of the colours is beside the name. */
const CHANGE_COLUMN: Column = { key: "change", title: "Last change", numeric: true };

/** Only while several models are shown ("Show: All models"): first, because the rows are grouped by it. */
const MODEL_COLUMN: Column = { key: "model", title: "Model", numeric: false };
const PLACEMENT_COLUMN: Column = { key: "placement", title: "GPU / CPU", numeric: false };

/**
 * The columns of a table: the mode's, with "Last change" after the name in a tensor table coloured by it, and
 * "Model" before them all while several models are shown.
 */
function columnsFor(mode: TableMode, withChange: boolean, withModel: boolean, nameHead: string | null, withPlacement: boolean): readonly Column[] {
    const named = COLUMNS[mode];
    const columns = nameHead === null ? named : [{ ...named[0]!, title: nameHead }, ...named.slice(1)];
    const own = withChange ? [columns[0]!, CHANGE_COLUMN, ...columns.slice(1)] : columns;
    const columnsWithModel = withModel ? [MODEL_COLUMN, ...own] : own;
    return withPlacement ? [...columnsWithModel, PLACEMENT_COLUMN] : columnsWithModel;
}

const PAGE_ROWS = 10;
/** Maximum DOM `<tr>` rows rendered in `TensorTable` at once to prevent DOM exhaustion on extreme tables. */
export const MAX_TENSOR_TABLE_ROWS = 4_096;

interface RowEls {
    tr: HTMLTableRowElement;
    button: HTMLButtonElement;
    swatch: HTMLElement;
    residentCell: HTMLElement;
    percent: HTMLElement;
    faultsCell: HTMLElement;
    faults: HTMLElement;
    now: HTMLElement;
    /** The words beside the name while the row is of the linked layer. */
    linked: HTMLElement;
    /** The "Last change" cell and its text; null when the table has no such column. */
    changeCell: HTMLElement | null;
    change: HTMLElement | null;
    placement: HTMLElement | null;
    layer: HTMLElement | null;
    /** What the patched cells show, to skip writes that would change nothing. */
    shown: { by: string; tone: string; resident: string; percent: string; faults: string; faultsTitle: string; change: string; changeTitle: string; now: boolean; selected: boolean; linked: boolean };
}

export interface TensorTableCallbacks {
    /** A row was activated (click, Enter or Space on its button). */
    onActivate(row: MemoryRow): void;
    /** A column header was activated. */
    onSort(key: SortKey): void;
}

export interface TensorTableInput {
    placementText?: typeof placementCellText;
    /** Sample named in last-change tooltips while several models are shown. */
    changeSample?: string;
    /** Changes when the set of rows changes (not when their values do): the rows are rebuilt. */
    structureKey: string;
    mode: TableMode;
    /** In display order. */
    rows: readonly MemoryRow[];
    sort: SortState;
    selectedId: string | null;
    /** What the blocks are coloured by: decides the tone of a row's swatch, the cell it stands in and the "Last change" column. */
    colour: ColourScale;
    caption: string;
    /**
     * While several models are shown: the scale of a row's own model (each model has its own, and a model the mode
     * shown has no data for is in the Resident tones). Absent: `colour` is every row's scale.
     */
    colourOf?: (row: MemoryRow) => ColourScale;
    /** Shown instead of the table when there are no rows. */
    emptyText: string;
    /** True while several models are shown: the table has a "Model" column, filled from `MemoryRow.model`. Absent or false: no such column. */
    modelColumn?: boolean;
    /**
     * The head of the first column of the mode where it is not the mode's own ("Tensor", "Layers"): "Tensor or
     * layer" while the rows of several models are tensors and layer cells. Absent: the mode's own.
     */
    nameHead?: string;
    /** The rows of the layer the linked focus is on, by row id, and the words such a row carries beside its name. Absent: none. */
    linked?: { ids: ReadonlySet<string>; text: string };
    /** Optional cap on rendered DOM rows (default MAX_TENSOR_TABLE_ROWS). */
    maxRows?: number;
}

/** Owns its DOM subtree and listeners (they go with the element). Main thread only. */
export class TensorTable {
    readonly element: HTMLElement;
    private readonly table: HTMLTableElement;
    private readonly caption: HTMLElement;
    private readonly head: HTMLTableRowElement;
    private readonly body: HTMLTableSectionElement;
    private readonly empty: HTMLElement;
    private readonly truncatedNote: HTMLElement;
    private readonly cb: TensorTableCallbacks;
    private readonly els = new Map<string, RowEls>();
    private readonly byId = new Map<string, MemoryRow>();
    private structure = "";
    private mode: TableMode | null = null;
    /** Whether the table has the "Last change" column. */
    private withChange = false;
    /** Whether the table has the "Model" column. */
    private withModel = false;
    private withPlacement = false;
    /** The head of the first column of the mode where it is not the mode's own; null for the mode's own. */
    private nameHead: string | null = null;
    private order: string[] = [];
    /** The row whose button is the table's Tab stop. */
    private tabStop: string | null = null;
    /** The rows of the linked layer, as last rendered. */
    private linkedIds: ReadonlySet<string> | null = null;

    constructor(cb: TensorTableCallbacks) {
        this.cb = cb;
        this.caption = h("caption", { class: "sr-only" });
        this.head = h("tr");
        this.body = h("tbody");
        this.table = h("table", { class: "x3d-table" }, this.caption, h("thead", {}, this.head), this.body);
        this.empty = h("p", { class: "muted small x3d-table-empty", hidden: true });
        this.truncatedNote = h("p", { class: "muted small x3d-table-truncated", hidden: true });
        this.element = h("div", { class: "x3d-table-wrap", tabindex: 0, role: "region", "aria-label": "Tensors (text alternative of the 3D scene)" }, this.table, this.empty, this.truncatedNote);

        this.head.addEventListener("click", (ev) => {
            const key = (ev.target as HTMLElement).closest<HTMLElement>("[data-sort]")?.dataset.sort as SortKey | undefined;
            if (key) {
                this.cb.onSort(key);
            }
        });
        this.body.addEventListener("click", (ev) => {
            const id = (ev.target as HTMLElement).closest<HTMLElement>("[data-row-button]")?.dataset.rowButton;
            const row = id !== undefined ? this.byId.get(id) : undefined;
            if (row) {
                this.setTabStop(row.id);
                this.cb.onActivate(row);
            }
        });
        this.body.addEventListener("keydown", (ev) => {
            const id = (ev.target as HTMLElement).closest<HTMLElement>("[data-row-button]")?.dataset.rowButton;
            if (id === undefined) {
                return;
            }
            const at = this.order.indexOf(id);
            const last = this.order.length - 1;
            const to =
                ev.key === "ArrowDown" ? at + 1
                : ev.key === "ArrowUp" ? at - 1
                : ev.key === "PageDown" ? at + PAGE_ROWS
                : ev.key === "PageUp" ? at - PAGE_ROWS
                : ev.key === "Home" ? 0
                : ev.key === "End" ? last
                : null;
            if (to === null || at < 0) {
                return;
            }
            ev.preventDefault();
            const next = this.order[Math.min(last, Math.max(0, to))];
            if (next !== undefined) {
                this.setTabStop(next);
                this.els.get(next)?.button.focus();
            }
        });
    }

    /** The elements whose sizes decide `overflowsSideways`: the scroll box and the table in it (for a ResizeObserver). */
    get sized(): readonly HTMLElement[] {
        return [this.element, this.table];
    }

    /**
     * True when the table is wider than its scroll box, so columns to the right are out of sight until it is
     * scrolled sideways. Reads layout: call it from a ResizeObserver, or once after a render.
     */
    overflowsSideways(): boolean {
        return this.element.scrollWidth > this.element.clientWidth + 1;
    }

    private setTabStop(id: string | null): void {
        if (id === this.tabStop) {
            return;
        }
        if (this.tabStop !== null) {
            this.els.get(this.tabStop)?.button.setAttribute("tabindex", "-1");
        }
        this.tabStop = id;
        if (id !== null) {
            this.els.get(id)?.button.setAttribute("tabindex", "0");
        }
    }

    private buildHead(mode: TableMode, withChange: boolean, withModel: boolean, nameHead: string | null): void {
        this.head.replaceChildren(
            ...columnsFor(mode, withChange, withModel, nameHead, this.withPlacement).map((c) =>
                h(
                    "th",
                    { scope: "col", class: c.numeric ? "x3d-num" : "", "data-column": c.key },
                    h("button", { type: "button", class: "x3d-sort", "data-sort": c.key }, c.title, h("span", { class: "x3d-sort-mark", "aria-hidden": "true" })),
                ),
            ),
        );
    }

    private buildRow(row: MemoryRow, mode: TableMode, withChange: boolean, withModel: boolean): RowEls {
        const button = h("button", { type: "button", class: "link x3d-row-button", "data-row-button": row.id, tabindex: -1, "aria-pressed": "false", text: row.name });
        const swatch = h("span", { class: "x3d-tone", "aria-hidden": "true" });
        const percent = h("span", {});
        const faults = h("span", {});
        const now = h("span", { class: "tag x3d-now", hidden: true, text: FAULTING_NOW });
        const linked = h("span", { class: "tag x3d-linked", hidden: true });
        const residentCell = h("td", { class: "x3d-num x3d-resident" }, swatch, percent);
        const faultsCell = h("td", { class: "x3d-num x3d-faults" }, faults, now);
        const change = withChange ? h("span", {}) : null;
        const changeCell = change ? h("td", { class: "x3d-num x3d-change" }, change) : null;
        const name = h("th", { scope: "row", class: "x3d-name" }, button, linked);
        // The model's short name, as the scene's gap label and the legend have it.
        const model = withModel ? h("td", { class: "x3d-model-cell", text: row.model?.label ?? "" }) : null;
        const placement = this.withPlacement ? h("td", { class: "x3d-placement" }) : null;
        const layer = mode === "tensors" ? h("td", { class: "x3d-num", text: row.layerText }) : null;
        const tr =
            mode === "tensors"
                ? h(
                      "tr",
                      { "data-row": row.id },
                      model,
                      name,
                      changeCell,
                      residentCell,
                      faultsCell,
                      // A layer cell among tensors (several models shown): X-ray's layer samples carry no size.
                      h("td", { class: "x3d-num", text: row.bytes === null ? "not reported" : fmtBytes(row.bytes) }),
                      layer,
                      // Nor a group or a type: said in the same words, not left blank.
                      h("td", { text: row.bytes === null ? "not reported" : row.group }),
                      h("td", { text: row.bytes === null ? "not reported" : row.type }),
                      placement,
                  )
                : h("tr", { "data-row": row.id }, model, name, residentCell, faultsCell, placement);
        return {
            tr,
            button,
            swatch,
            residentCell,
            percent,
            faultsCell,
            faults,
            now,
            linked,
            changeCell,
            change,
            placement,
            layer,
            // The swatch starts in the Resident cell.
            shown: { by: "resident", tone: "", resident: "", percent: "", faults: "", faultsTitle: "", change: "", changeTitle: "", now: false, selected: false, linked: false },
        };
    }

    private patchRow(els: RowEls, row: MemoryRow, selected: boolean, colour: ColourScale, changeSample?: string, placementText = placementCellText, linked = ""): void {
        const shown = els.shown;
        // A row of the linked layer says so in words; the frame in the scene is not the only sign.
        if ((linked !== "") !== shown.linked || (linked !== "" && els.linked.textContent !== linked)) {
            els.linked.hidden = linked === "";
            els.linked.textContent = linked;
            els.tr.toggleAttribute("data-linked", linked !== "");
            shown.linked = linked !== "";
        }
        // A load/reload can change NextN labels independently of the X-ray table's identity.
        if (els.button.textContent !== row.name) els.button.textContent = row.name;
        if (els.layer && els.layer.textContent !== row.layerText) els.layer.textContent = row.layerText;
        if (els.placement) {
            const value = placementText(row);
            if (els.placement.textContent !== value) els.placement.textContent = value;
        }
        // The swatch stands first in the cell of the measure the blocks are coloured by (a row has the "Last change"
        // cell whenever the blocks are coloured by it: `render` builds the rows again for that mode).
        const by = colour.by;
        if (by !== shown.by) {
            (by === "faults" ? els.faultsCell : by === "recency" ? (els.changeCell ?? els.residentCell) : els.residentCell).prepend(els.swatch);
            shown.by = by;
        }
        const index = rowTone(row, colour);
        const tone: ResidencyTone = TONES[index]!;
        if (tone !== shown.tone) {
            // The flat Memory panel's tone classes (src/xray/xray.css), so both views use one colour per tone.
            els.swatch.className = `x3d-tone xray-${tone}`;
            shown.tone = tone;
        }
        const resident = residencyTone(row.ratio);
        if (resident !== shown.resident) {
            els.percent.title = TONE_TEXT[resident];
            shown.resident = resident;
        }
        // The tone's own percentage, so the number never contradicts the swatch beside it.
        const percent = fmtResident(row.ratio);
        if (percent !== shown.percent) {
            els.percent.textContent = percent;
            shown.percent = percent;
        }
        // "not traced" (or "not reported") for a total the events do not carry: unknown is never shown as 0 or as a dash.
        const faults = faultsText(row);
        if (faults !== shown.faults) {
            els.faults.textContent = faults;
            shown.faults = faults;
        }
        // Beside the swatch (Hard faults) the tooltip also says the tone in words, as the Resident cell's does.
        const faultsTitle = faultsTitleText(row, colour);
        if (faultsTitle !== shown.faultsTitle) {
            els.faults.title = faultsTitle;
            shown.faultsTitle = faultsTitle;
        }
        if (els.change) {
            // Several models in one table: a row whose model has no change times (a layer cell) says so. With one
            // model the column is only there in Last change, whose rows are tensors, so every row is reported.
            const reported = changeReported(row, colour);
            const change = reported ? changeText(row, colour) : CHANGE_NOT_REPORTED;
            if (change !== shown.change) {
                els.change.textContent = change;
                shown.change = change;
            }
            const changeTitle = reported ? changeTitleText(row, index, changeSample) : CHANGE_NOT_REPORTED_TITLE;
            if (changeTitle !== shown.changeTitle) {
                els.change.title = changeTitle;
                shown.changeTitle = changeTitle;
            }
        }
        if (row.faultedNow !== shown.now) {
            els.now.hidden = !row.faultedNow;
            shown.now = row.faultedNow;
        }
        if (selected !== shown.selected) {
            els.tr.classList.toggle("selected", selected);
            els.button.setAttribute("aria-pressed", selected ? "true" : "false");
            shown.selected = selected;
        }
    }

    render(input: TensorTableInput): void {
        const { rows, mode } = input;
        const active = document.activeElement;
        const focusedId = active instanceof HTMLElement && this.body.contains(active) ? (active.dataset.rowButton ?? null) : null;

        if (this.caption.textContent !== input.caption) {
            this.caption.textContent = input.caption;
        }
        // Layer cells have no change times, so only the tensor table gets the column.
        const withChange = mode === "tensors" && input.colour.by === "recency";
        const withModel = input.modelColumn === true;
        const withPlacement = hasPlacementColumn(rows);
        const nameHead = input.nameHead ?? null;
        if (mode !== this.mode || withChange !== this.withChange || withModel !== this.withModel || nameHead !== this.nameHead || withPlacement !== this.withPlacement) {
            this.mode = mode;
            this.nameHead = nameHead;
            this.withChange = withChange;
            this.withModel = withModel;
            this.withPlacement = withPlacement;
            this.table.toggleAttribute("data-placement", withPlacement);
            this.structure = "";
            // The tensor table has a minimum width (xray3d.css), a larger one with its eighth column; the three-column one fits any box.
            this.table.dataset.mode = mode;
            if (withChange) {
                this.table.dataset.change = "";
            } else {
                delete this.table.dataset.change;
            }
            if (withModel) {
                this.table.dataset.models = "";
            } else {
                delete this.table.dataset.models;
            }
            this.buildHead(mode, withChange, withModel, nameHead);
        }
        for (const th of this.head.children) {
            const key = (th as HTMLElement).dataset.column;
            const sorted = key === input.sort.key;
            if (sorted) {
                th.setAttribute("aria-sort", input.sort.dir === "asc" ? "ascending" : "descending");
            } else {
                th.removeAttribute("aria-sort");
            }
            const mark = th.querySelector(".x3d-sort-mark");
            if (mark) {
                mark.textContent = sorted ? (input.sort.dir === "asc" ? " ▲" : " ▼") : "";
            }
        }

        const limit =
            input.maxRows !== undefined && Number.isFinite(input.maxRows)
                ? Math.max(1, Math.floor(input.maxRows))
                : MAX_TENSOR_TABLE_ROWS;
        const visibleRows = rows.length > limit ? rows.slice(0, limit) : rows;
        const truncated = visibleRows.length < rows.length;

        this.byId.clear();
        for (const row of visibleRows) {
            this.byId.set(row.id, row);
        }
        const order = visibleRows.map((r) => r.id);
        let moved = false;
        // The rows are built again for another set of rows, another set of columns, or a changed truncated slice.
        const structure = `${input.structureKey}|${withChange ? "change" : ""}${withModel ? "|model" : ""}`;
        const sliceChanged =
            structure !== this.structure ||
            visibleRows.length !== this.els.size ||
            visibleRows.some((r) => !this.els.has(r.id));
        if (sliceChanged) {
            this.structure = structure;
            this.els.clear();
            this.tabStop = null;
            const fragment = document.createDocumentFragment();
            for (const row of visibleRows) {
                const els = this.buildRow(row, mode, withChange, withModel);
                this.els.set(row.id, els);
                fragment.append(els.tr);
            }
            this.body.replaceChildren(fragment);
            moved = true;
        } else if (order.length !== this.order.length || order.some((id, i) => id !== this.order[i])) {
            // Same rows in another order (a sort, or values moved under a sort by residency or faults).
            const fragment = document.createDocumentFragment();
            for (const id of order) {
                const els = this.els.get(id);
                if (els) {
                    fragment.append(els.tr);
                }
            }
            this.body.replaceChildren(fragment);
            moved = true;
        }
        this.order = order;
        this.linkedIds = input.linked?.ids ?? null;
        for (const row of visibleRows) {
            const els = this.els.get(row.id);
            if (els) {
                this.patchRow(els, row, row.id === input.selectedId, input.colourOf?.(row) ?? input.colour, input.changeSample, input.placementText, input.linked?.ids.has(row.id) ? input.linked.text : "");
            }
        }

        const hasRows = visibleRows.length > 0;
        this.table.hidden = !hasRows;
        this.empty.hidden = hasRows;
        if (this.empty.textContent !== input.emptyText) {
            this.empty.textContent = input.emptyText;
        }
        this.truncatedNote.hidden = !truncated;
        if (truncated) {
            const text = `Showing first ${visibleRows.length.toLocaleString("en-US")} of ${rows.length.toLocaleString("en-US")} rows (sort to inspect others).`;
            if (this.truncatedNote.textContent !== text) {
                this.truncatedNote.textContent = text;
            }
        }

        // One Tab stop: the row that has focus, else the stop it already had, else the selected row, else the first.
        const stop =
            (focusedId !== null && this.els.has(focusedId) ? focusedId : null) ??
            (this.tabStop !== null && this.els.has(this.tabStop) ? this.tabStop : null) ??
            (input.selectedId !== null && this.els.has(input.selectedId) ? input.selectedId : null) ??
            order[0] ??
            null;
        this.setTabStop(stop);
        if (moved && focusedId !== null) {
            // Moving a row in the document drops its focus: put it back on the same tensor.
            this.els.get(focusedId)?.button.focus({ preventScroll: true });
        }
    }

    /** Scrolls the first listed row of the linked layer into the table's scroll area. Returns its id, or null when no such row is listed. */
    revealLinked(): string | null {
        const ids = this.linkedIds;
        const first = ids ? this.order.find((id) => ids.has(id)) : undefined;
        if (first === undefined) {
            return null;
        }
        this.reveal(first, false);
        return first;
    }

    /**
     * Brings a row into the table's own scroll area and makes it the Tab stop (a block was selected in the scene).
     * Only the table scrolls: the page stays where it is, so the scene the user clicked in does not move away.
     * `tabStop` false scrolls only (a layer linked from the other tab: the keyboard's place in the table is the user's).
     */
    reveal(id: string, tabStop = true): void {
        const els = this.els.get(id);
        if (!els) {
            return;
        }
        if (tabStop) {
            this.setTabStop(id);
        }
        const row = els.tr.getBoundingClientRect();
        const wrap = this.element.getBoundingClientRect();
        const top = wrap.top + this.head.getBoundingClientRect().height;
        if (row.top < top) {
            this.element.scrollTop -= top - row.top;
        } else if (row.bottom > wrap.bottom) {
            this.element.scrollTop += row.bottom - wrap.bottom;
        }
    }
}
