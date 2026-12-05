/**
 * The table of the History view: one row per row of the surface, newest first. It is the text alternative of the
 * canvas, the keyboard path to every sample's event, and the whole view without WebGL. Rebuilt when the history
 * changes (at most 240 rows of five cells); the keyboard place and the scroll position are kept by row id.
 *
 * Keyboard, as the tensor table: the scroll region is focusable, the rows are one Tab stop (roving tabindex) and
 * Up, Down, Page Up, Page Down, Home and End move between them; Enter or Space opens the row's sample event.
 */
import { h } from "../renderer/dom";
import { residencyTone } from "../xray/model";
import type { HistoryRow, ModelHistory } from "./history";
import { faultsListText, lowestText, meanShare, meanText, samplesText, TABLE_HEADS, TABLE_LABEL, whenText } from "./historyWords";

const PAGE_ROWS = 10;

export interface HistoryTableCallbacks {
    /** A row was activated (click, Enter or Space on its button). */
    onActivate(row: HistoryRow): void;
}

export interface HistoryTableInput {
    history: ModelHistory;
    /** Id (`rowId`) of the selected row; null for none. */
    selectedId: string | null;
    caption: string;
    emptyText: string;
}

/** The id of a row: the event of its newest sample. */
export function rowId(row: HistoryRow): string {
    return row.eventIds[0]!;
}

/** Owns its DOM subtree and listeners. Main thread only. */
export class HistoryTable {
    readonly element: HTMLElement;
    private readonly table: HTMLTableElement;
    private readonly caption: HTMLElement;
    private readonly body: HTMLTableSectionElement;
    private readonly empty: HTMLElement;
    private readonly cb: HistoryTableCallbacks;
    private readonly rowsById = new Map<string, HistoryRow>();
    private readonly buttons = new Map<string, HTMLButtonElement>();
    private order: string[] = [];
    private tabStop: string | null = null;
    private shown: ModelHistory | null = null;

    constructor(cb: HistoryTableCallbacks) {
        this.cb = cb;
        this.caption = h("caption", { class: "sr-only" });
        this.body = h("tbody");
        const head = h(
            "tr",
            {},
            ...(["when", "samples", "mean", "lowest", "faults"] as const).map((key) => h("th", { scope: "col", class: key === "when" ? "" : "x3d-num", "data-column": key, text: TABLE_HEADS[key] })),
        );
        this.table = h("table", { class: "x3d-htable x3d-history-table" }, this.caption, h("thead", {}, head), this.body);
        this.empty = h("p", { class: "muted small x3d-htable-empty", hidden: true });
        this.element = h("div", { class: "x3d-htable-wrap", tabindex: 0, role: "region", "aria-label": TABLE_LABEL, hidden: true }, this.table, this.empty);
        this.body.addEventListener("click", (ev) => {
            const id = (ev.target as HTMLElement).closest<HTMLElement>("[data-history-row]")?.dataset.historyRow;
            const row = id !== undefined ? this.rowsById.get(id) : undefined;
            if (row) {
                this.setTabStop(id!);
                this.cb.onActivate(row);
            }
        });
        this.body.addEventListener("keydown", (ev) => {
            const id = (ev.target as HTMLElement).closest<HTMLElement>("[data-history-row]")?.dataset.historyRow;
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
                this.buttons.get(next)?.focus();
            }
        });
    }

    set hidden(value: boolean) {
        this.element.hidden = value;
    }

    private setTabStop(id: string | null): void {
        if (this.tabStop !== null) {
            this.buttons.get(this.tabStop)?.setAttribute("tabindex", "-1");
        }
        this.tabStop = id;
        if (id !== null) {
            this.buttons.get(id)?.setAttribute("tabindex", "0");
        }
    }

    render(input: HistoryTableInput): void {
        const history = input.history;
        const active = document.activeElement;
        const focusedId = active instanceof HTMLElement && this.body.contains(active) ? (active.dataset.historyRow ?? null) : null;
        if (this.caption.textContent !== input.caption) {
            this.caption.textContent = input.caption;
        }
        if (history !== this.shown) {
            this.shown = history;
            this.rowsById.clear();
            this.buttons.clear();
            const rows = [...history.rows].reverse();
            this.order = rows.map(rowId);
            const fragment = document.createDocumentFragment();
            for (const row of rows) {
                const id = rowId(row);
                this.rowsById.set(id, row);
                const button = h("button", { type: "button", class: "link x3d-history-button", "data-history-row": id, tabindex: -1, "aria-pressed": "false", text: whenText(history, row) });
                this.buttons.set(id, button);
                const mean = meanShare(row);
                const swatch = mean === null ? null : h("span", { class: `x3d-tone xray-${residencyTone(mean)}`, "aria-hidden": "true" });
                fragment.append(
                    h(
                        "tr",
                        { "data-history-id": id },
                        h("th", { scope: "row", class: "x3d-name" }, button),
                        h("td", { class: "x3d-num", text: samplesText(row) }),
                        h("td", { class: "x3d-num x3d-resident" }, swatch, h("span", { text: meanText(row) })),
                        h("td", { class: "x3d-num", text: lowestText(history, row) }),
                        h("td", { class: "x3d-num x3d-faults", text: faultsListText(history, row) }),
                    ),
                );
            }
            this.body.replaceChildren(fragment);
            if (this.tabStop === null || !this.buttons.has(this.tabStop)) {
                this.tabStop = null;
            }
        }
        for (const [id, button] of this.buttons) {
            const selected = id === input.selectedId;
            if ((button.getAttribute("aria-pressed") === "true") !== selected) {
                button.setAttribute("aria-pressed", selected ? "true" : "false");
                button.closest("tr")?.classList.toggle("selected", selected);
            }
        }
        const hasRows = history.rows.length > 0;
        this.table.hidden = !hasRows;
        this.empty.hidden = hasRows;
        if (this.empty.textContent !== input.emptyText) {
            this.empty.textContent = input.emptyText;
        }
        const stop = (focusedId !== null && this.buttons.has(focusedId) ? focusedId : null) ?? (this.tabStop !== null && this.buttons.has(this.tabStop) ? this.tabStop : null) ?? (input.selectedId !== null && this.buttons.has(input.selectedId) ? input.selectedId : null) ?? this.order[0] ?? null;
        this.setTabStop(stop);
        if (focusedId !== null) {
            this.buttons.get(focusedId)?.focus({ preventScroll: true });
        }
    }

    /** Scrolls a row into the table's own scroll area (only the table moves) and makes it the Tab stop. */
    reveal(id: string): void {
        const button = this.buttons.get(id);
        if (!button) {
            return;
        }
        this.setTabStop(id);
        const tr = button.closest("tr")!;
        const row = tr.getBoundingClientRect();
        const wrap = this.element.getBoundingClientRect();
        const top = wrap.top + (this.table.tHead?.getBoundingClientRect().height ?? 0);
        if (row.top < top) {
            this.element.scrollTop -= top - row.top;
        } else if (row.bottom > wrap.bottom) {
            this.element.scrollTop += row.bottom - wrap.bottom;
        }
    }
}
