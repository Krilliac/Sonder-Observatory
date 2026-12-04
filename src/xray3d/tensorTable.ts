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
 * Keyboard, in Tab order: the scroll region itself (focusable so the arrow
 * keys scroll it, as the 3D Inference tab's table region is), each column
 * header's sort button, then the rows as one stop (roving tabindex on the row
 * buttons): Up, Down, Page Up, Page Down, Home and End move between rows,
 * Enter or Space opens the row's evidence event.
 */
import { fmtBytes, residencyTone } from "../xray/model";
import { h } from "../renderer/dom";
import { FAULTING_NOW, faultsText, type MemoryRow, type SortKey, type SortState } from "./readout";
import { fmtResident, TONE_TEXT } from "./tones";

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

const PAGE_ROWS = 10;

interface RowEls {
    tr: HTMLTableRowElement;
    button: HTMLButtonElement;
    swatch: HTMLElement;
    percent: HTMLElement;
    faults: HTMLElement;
    now: HTMLElement;
    /** What the patched cells show, to skip writes that would change nothing. */
    shown: { tone: string; percent: string; faults: string; now: boolean; selected: boolean };
}

export interface TensorTableCallbacks {
    /** A row was activated (click, Enter or Space on its button). */
    onActivate(row: MemoryRow): void;
    /** A column header was activated. */
    onSort(key: SortKey): void;
}

export interface TensorTableInput {
    /** Changes when the set of rows changes (not when their values do): the rows are rebuilt. */
    structureKey: string;
    mode: TableMode;
    /** In display order. */
    rows: readonly MemoryRow[];
    sort: SortState;
    selectedId: string | null;
    caption: string;
    /** Shown instead of the table when there are no rows. */
    emptyText: string;
}

/** Owns its DOM subtree and listeners (they go with the element). Main thread only. */
export class TensorTable {
    readonly element: HTMLElement;
    private readonly table: HTMLTableElement;
    private readonly caption: HTMLElement;
    private readonly head: HTMLTableRowElement;
    private readonly body: HTMLTableSectionElement;
    private readonly empty: HTMLElement;
    private readonly cb: TensorTableCallbacks;
    private readonly els = new Map<string, RowEls>();
    private readonly byId = new Map<string, MemoryRow>();
    private structure = "";
    private mode: TableMode | null = null;
    private order: string[] = [];
    /** The row whose button is the table's Tab stop. */
    private tabStop: string | null = null;

    constructor(cb: TensorTableCallbacks) {
        this.cb = cb;
        this.caption = h("caption", { class: "sr-only" });
        this.head = h("tr");
        this.body = h("tbody");
        this.table = h("table", { class: "x3d-table" }, this.caption, h("thead", {}, this.head), this.body);
        this.empty = h("p", { class: "muted small x3d-table-empty", hidden: true });
        this.element = h("div", { class: "x3d-table-wrap", tabindex: 0, role: "region", "aria-label": "Tensors (text alternative of the 3D scene)" }, this.table, this.empty);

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

    private buildHead(mode: TableMode): void {
        this.head.replaceChildren(
            ...COLUMNS[mode].map((c) =>
                h(
                    "th",
                    { scope: "col", class: c.numeric ? "x3d-num" : "", "data-column": c.key },
                    h("button", { type: "button", class: "x3d-sort", "data-sort": c.key }, c.title, h("span", { class: "x3d-sort-mark", "aria-hidden": "true" })),
                ),
            ),
        );
    }

    private buildRow(row: MemoryRow, mode: TableMode): RowEls {
        const button = h("button", { type: "button", class: "link x3d-row-button", "data-row-button": row.id, tabindex: -1, "aria-pressed": "false", text: row.name });
        const swatch = h("span", { class: "x3d-tone", "aria-hidden": "true" });
        const percent = h("span", {});
        const faults = h("span", {});
        const now = h("span", { class: "tag x3d-now", hidden: true, text: FAULTING_NOW });
        const residentCell = h("td", { class: "x3d-num x3d-resident" }, swatch, percent);
        const faultsCell = h("td", { class: "x3d-num x3d-faults" }, faults, now);
        const name = h("th", { scope: "row", class: "x3d-name" }, button);
        const tr =
            mode === "tensors"
                ? h(
                      "tr",
                      { "data-row": row.id },
                      name,
                      residentCell,
                      faultsCell,
                      h("td", { class: "x3d-num", text: row.bytes === null ? "—" : fmtBytes(row.bytes) }),
                      h("td", { class: "x3d-num", text: row.layerText }),
                      h("td", { text: row.group }),
                      h("td", { text: row.type }),
                  )
                : h("tr", { "data-row": row.id }, name, residentCell, faultsCell);
        return { tr, button, swatch, percent, faults, now, shown: { tone: "", percent: "", faults: "", now: false, selected: false } };
    }

    private patchRow(els: RowEls, row: MemoryRow, selected: boolean): void {
        const tone = residencyTone(row.ratio);
        const shown = els.shown;
        if (tone !== shown.tone) {
            // The flat Memory panel's tone classes (src/xray/xray.css), so both views use one colour per tone.
            els.swatch.className = `x3d-tone xray-${tone}`;
            els.percent.title = TONE_TEXT[tone];
            shown.tone = tone;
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
            els.faults.title =
                row.faults !== null
                    ? "Cumulative hard faults"
                    : row.faultsUnreported
                      ? "X-ray's per-layer fault totals have no entry for this cell"
                      : "Hard-fault tracing is off: X-ray reports no total for this row";
            shown.faults = faults;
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
        if (mode !== this.mode) {
            this.mode = mode;
            this.structure = "";
            // The seven-column table has a minimum width (xray3d.css); the three-column one fits any box.
            this.table.dataset.mode = mode;
            this.buildHead(mode);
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

        this.byId.clear();
        for (const row of rows) {
            this.byId.set(row.id, row);
        }
        const order = rows.map((r) => r.id);
        let moved = false;
        if (input.structureKey !== this.structure) {
            this.structure = input.structureKey;
            this.els.clear();
            this.tabStop = null;
            const fragment = document.createDocumentFragment();
            for (const row of rows) {
                const els = this.buildRow(row, mode);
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
        for (const row of rows) {
            const els = this.els.get(row.id);
            if (els) {
                this.patchRow(els, row, row.id === input.selectedId);
            }
        }

        const hasRows = rows.length > 0;
        this.table.hidden = !hasRows;
        this.empty.hidden = hasRows;
        if (this.empty.textContent !== input.emptyText) {
            this.empty.textContent = input.emptyText;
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

    /**
     * Brings a row into the table's own scroll area and makes it the Tab stop (a block was selected in the scene).
     * Only the table scrolls: the page stays where it is, so the scene the user clicked in does not move away.
     */
    reveal(id: string): void {
        const els = this.els.get(id);
        if (!els) {
            return;
        }
        this.setTabStop(id);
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
