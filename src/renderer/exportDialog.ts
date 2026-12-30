/**
 * "Export…" dialog (#export-dialog): pick a format (HTML report, Markdown
 * summary, findings/metrics JSON, .sobs range) and a range (whole session or
 * the current view), then Export. The dialog only collects the choice; the
 * host runs it through exportWithConfirmation() (src/export), so the
 * sensitive-data warning is never skipped.
 *
 * Native modal <dialog>: focus moves to the first format, Esc or Cancel
 * closes it, and focus returns to the control that opened it.
 */
import { buildRangeRequestFacts } from "../compare/summary";
import { hasExportFilterCache } from "../export/filter";
import { EXPORT_FORMAT_IDS, EXPORT_FORMATS, type ExportFormat } from "../export/save";
import type { ObservatoryEvent } from "../protocol/events";
import { EventFilterIndex, type EventFilterRange } from "../query/eventFilterIndex";
import { h } from "./dom";

export type ExportScope = "session" | "view";

export interface ExportChoice {
    format: ExportFormat;
    scope: ExportScope;
}

export interface ExportDialogOptions {
    onExport: (choice: ExportChoice, previewGeneration: number | null) => void;
    onPreviewChange?: (count: number | null) => void;
}

const EXPORT_REQUEST_SUMMARY_MAX_ROWS = 20;

const FORMAT_HELP: Record<ExportFormat, string> = {
    html: "one self-contained file: metrics, findings with evidence, call graph and timeline",
    markdown: "summary to paste into an issue or pull request",
    json: "derived metrics and findings",
    sobs: "the selected events as a recording that Observatory can open",
};

export interface ExportPreviewSource {
    events: readonly ObservatoryEvent[];
    range: EventFilterRange;
    generation?: number;
}

export class ExportDialog {
    readonly element: HTMLDialogElement;
    private readonly formatInputs: HTMLInputElement[];
    private readonly scopeInputs: HTMLInputElement[];
    private readonly viewHint: HTMLElement;
    private readonly requestSummaryButton: HTMLButtonElement;
    private readonly requestSummary: HTMLElement;
    private previewEvents: readonly ObservatoryEvent[] | null = null;
    private previewRange: EventFilterRange = {};
    private previewLength = 0;
    private previewIndex: EventFilterIndex | null = null;
    private lastPreviewCount: number | null = null;
    private lastPreviewGeneration: number | null = null;
    private submittedPreviewGeneration: number | null = null;
    private returnFocus: HTMLElement | null = null;

    constructor(doc: Document, private readonly options: ExportDialogOptions) {
        this.formatInputs = EXPORT_FORMAT_IDS.map((id, i) =>
            h("input", { id: `export-format-${id}`, type: "radio", name: "export-format", value: id, checked: i === 0, "aria-describedby": `export-format-${id}-help` }),
        );
        this.scopeInputs = (["session", "view"] as const).map((id, i) =>
            h("input", { id: `export-scope-${id}`, type: "radio", name: "export-scope", value: id, checked: i === 0 }),
        );
        this.viewHint = h("span", { id: "export-scope-view-help", class: "hint" });
        this.scopeInputs[1]!.setAttribute("aria-describedby", "export-scope-view-help");
        this.requestSummaryButton = h("button", {
            type: "button", id: "export-request-summary", text: "Summarize current-view requests", disabled: true,
        });
        this.requestSummary = h("div", { id: "export-request-summary-result", role: "status", hidden: true });
        this.requestSummaryButton.addEventListener("click", () => this.summarizeRequests());
        const cancel = h("button", { type: "button", id: "export-cancel", text: "Cancel" });
        cancel.addEventListener("click", () => this.close());
        const submit = h("button", { type: "submit", id: "export-submit", class: "primary", text: "Export" });
        const form = h(
            "form",
            { method: "dialog", class: "export-form" },
            h(
                "fieldset",
                { class: "export-fieldset" },
                h("legend", { text: "Format" }),
                ...EXPORT_FORMAT_IDS.map((id, i) =>
                    h(
                        "div",
                        { class: "export-option" },
                        h("label", { class: "check", for: `export-format-${id}` }, this.formatInputs[i]!, ` ${EXPORT_FORMATS[id].label}`),
                        h("span", { id: `export-format-${id}-help`, class: "hint", text: FORMAT_HELP[id] }),
                    ),
                ),
            ),
            h(
                "fieldset",
                { class: "export-fieldset" },
                h("legend", { text: "Range" }),
                h("div", { class: "export-option" }, h("label", { class: "check", for: "export-scope-session" }, this.scopeInputs[0]!, " Whole session")),
                h("div", { class: "export-option" }, h("label", { class: "check", for: "export-scope-view" }, this.scopeInputs[1]!, " Current view"), this.viewHint),
            ),
            this.requestSummaryButton,
            this.requestSummary,
            h("div", { class: "dialog-actions" }, cancel, submit),
        );
        form.addEventListener("submit", (ev) => {
            ev.preventDefault();
            const choice = this.choice();
            const previewGeneration = this.lastPreviewGeneration;
            this.submittedPreviewGeneration = previewGeneration;
            this.close();
            this.options.onExport(choice, previewGeneration);
        });
        this.element = h(
            "dialog",
            { id: "export-dialog", class: "dialog", "aria-labelledby": "export-title", "aria-describedby": "export-note" },
            h("div", { class: "dialog-head" }, h("h2", { id: "export-title", text: "Export" })),
            h("p", {
                id: "export-note",
                class: "muted",
                text: "Files are written only where you choose. A session with full text capture or tool payloads asks for confirmation first.",
            }),
            form,
        );
        // Esc on a modal <dialog> fires "cancel": close through our path so focus returns.
        this.element.addEventListener("cancel", (ev) => {
            ev.preventDefault();
            this.close();
        });
        doc.body.append(this.element);
    }

    get isOpen(): boolean {
        return this.element.open;
    }

    /** Most recent zero-allocation preview count for the "Current view" range, or null when closed. */
    get currentPreviewCount(): number | null {
        return this.lastPreviewCount;
    }

    /** Session generation bound to the most recent preview count, or null when unavailable. */
    get currentPreviewGeneration(): number | null {
        return this.lastPreviewGeneration;
    }

    /** Session generation captured immediately before the most recent form submission. */
    get lastSubmittedPreviewGeneration(): number | null {
        return this.submittedPreviewGeneration;
    }

    /** True while the shared export filter index holds a warm snapshot/backing reference. */
    get filterCacheWarm(): boolean {
        return hasExportFilterCache();
    }

    /** Computes the selected export count without materializing an event array. */
    previewCount(events: readonly ObservatoryEvent[], range: EventFilterRange = {}, generation?: number): number {
        const nextGeneration = typeof generation === "number" ? generation : null;
        const previous = this.previewRange;
        if (
            this.previewEvents !== events || this.previewLength !== events.length || this.lastPreviewGeneration !== nextGeneration ||
            previous.cls !== range.cls || previous.text !== range.text || previous.fromNs !== range.fromNs || previous.toNs !== range.toNs
        ) {
            this.clearRequestSummary();
        }
        this.previewEvents = events;
        this.previewLength = events.length;
        this.previewRange.cls = range.cls;
        this.previewRange.text = range.text;
        this.previewRange.fromNs = range.fromNs;
        this.previewRange.toNs = range.toNs;
        this.requestSummaryButton.disabled = false;
        const index = (this.previewIndex ??= new EventFilterIndex());
        const count = index.selectRange(events, range);
        this.lastPreviewCount = count;
        this.lastPreviewGeneration = typeof generation === "number" ? generation : null;
        this.options.onPreviewChange?.(count);
        return count;
    }

    /** Refreshes the open dialog's preview count and accessible hint for the active range and session generation. */
    refreshPreview(viewDescription: string, preview: ExportPreviewSource): number {
        const count = this.previewCount(preview.events, preview.range, preview.generation);
        this.viewHint.textContent = `${viewDescription} (${count} matching event${count === 1 ? "" : "s"}).`;
        this.element.setAttribute("data-preview-count", String(count));
        this.element.setAttribute("data-filter-cache-warm", String(hasExportFilterCache()));
        if (this.lastPreviewGeneration !== null) {
            this.element.setAttribute("data-preview-generation", String(this.lastPreviewGeneration));
        } else {
            this.element.removeAttribute("data-preview-generation");
        }
        return count;
    }

    /** Groups the authorized snapshot only when requested, with a bounded display. */
    private summarizeRequests(): void {
        if (this.previewEvents === null) {
            return;
        }
        const report = buildRangeRequestFacts(this.previewEvents, this.previewRange, { maxRows: EXPORT_REQUEST_SUMMARY_MAX_ROWS });
        const incomplete = report.rows.filter((row) => row.incomplete).length;
        const summary = h("p", {
            text: `${report.totalMatching} matching requests · ${incomplete} incomplete among ${report.rows.length} displayed${report.truncated ? " · truncated" : ""}.`,
        });
        const rows = report.rows.map((row) => h("li", {
            text: `${row.label === row.requestId ? `${row.label} · ${row.producerName}@${row.nodeId}` : row.label} · ${row.incomplete ? "incomplete" : row.outcome}`,
        }));
        this.requestSummary.replaceChildren(summary, h("ul", {}, ...rows));
        this.requestSummary.hidden = false;
    }

    private clearRequestSummary(): void {
        if (!this.requestSummary.hidden) {
            if (typeof this.requestSummary.replaceChildren === "function") {
                this.requestSummary.replaceChildren();
            } else {
                this.requestSummary.textContent = "";
            }
        }
        this.requestSummary.hidden = true;
    }

    /** Opens the dialog; `viewDescription` explains what "Current view" covers right now. */
    open(viewDescription: string, preview?: ExportPreviewSource): void {
        if (this.element.open) {
            return;
        }
        if (preview) {
            this.refreshPreview(viewDescription, preview);
        } else {
            this.releasePreview();
            this.element.setAttribute("data-filter-cache-warm", String(hasExportFilterCache()));
            this.viewHint.textContent = viewDescription;
            this.options.onPreviewChange?.(null);
        }
        const active = this.element.ownerDocument.activeElement;
        this.returnFocus = active instanceof HTMLElement ? active : null;
        this.element.showModal();
        (this.formatInputs.find((i) => i.checked) ?? this.formatInputs[0])?.focus();
    }

    close(): void {
        if (!this.element.open) {
            return;
        }
        this.element.close();
        this.releasePreview();
        this.returnFocus?.focus();
        this.returnFocus = null;
    }

    /** Releases the owned preview filter index cleanly when its UI owner closes or unmounts. */
    dispose(): void {
        this.releasePreview();
    }

    private releasePreview(): void {
        this.previewIndex = null;
        this.previewEvents = null;
        this.previewRange.cls = undefined;
        this.previewRange.text = undefined;
        this.previewRange.fromNs = undefined;
        this.previewRange.toNs = undefined;
        this.previewLength = 0;
        this.requestSummaryButton.disabled = true;
        this.clearRequestSummary();
        this.lastPreviewCount = null;
        this.lastPreviewGeneration = null;
        this.element.removeAttribute("data-preview-count");
        this.element.removeAttribute("data-preview-generation");
        this.element.setAttribute("data-filter-cache-warm", String(hasExportFilterCache()));
        this.options.onPreviewChange?.(null);
    }

    choice(): ExportChoice {
        const format = (this.formatInputs.find((i) => i.checked)?.value ?? "html") as ExportFormat;
        const scope = (this.scopeInputs.find((i) => i.checked)?.value ?? "session") as ExportScope;
        return { format, scope };
    }
}
