/**
 * The row of the linked focus above the scene of 3D Inference and of 3D Memory: the readout line of the model link
 * and, at its right, the chip that shows the shared focus and clears it. One rule for both tabs.
 *
 * The row's height is fixed (src/focus/focusRow.css), so the scene below never moves when a focus is set, changes or
 * is cleared. What has to give when the text needs more room than two lines is decided by measuring the row after
 * layout, never by a width tuned to one machine's fonts (a Linux machine without Inter or Segoe UI falls back to
 * DejaVu Sans or Liberation Sans, which are wider):
 *   1. the chip in its usual form, the readout line whole;
 *   2. the chip in its compact form ("Focus: layer 14"), the readout line whole;
 *   3. the compact chip, and the model name in the readout line shortened in the middle ("Qwen2.5-Cod…Q4_K_M"), as
 *      many of its characters kept as fit. The kind of link and the tab it names are never shortened.
 * Whatever the chip shows, its accessible name and its title say the focus in full; the readout's title is the whole
 * line, and a shortened line keeps the whole line for screen readers. Only a view too narrow for even the fixed
 * words of the line (well under 320 px) leaves the end of the line to the CSS clamp.
 *
 * Main thread only. The row measures itself again when its width changes (a resize, the tab being shown: a row in
 * a hidden tab has no width and is measured once it gets one) and when fonts finish loading.
 */
import { h } from "../renderer/dom";
import { chipTitleFor, shortenMiddle, type FocusWords } from "./words";
import "./focusRow.css";

/** A state of the row: which chip form is shown, and how many characters of the readout's name (null: all of it). */
export interface RowFit {
    /** Index into the chip's forms (`chipForms`), fullest first. */
    chip: number;
    keep: number | null;
}

/** What the row gave up to fit, as `data-fit` on the row: nothing, the chip's usual form, or part of the name too. */
export type RowFitKind = "full" | "compact-chip" | "short-name";

/** The chip's forms, fullest first, without repeats or empty forms. */
export function chipForms(words: Pick<FocusWords, "chip" | "chipCompact">): string[] {
    return [...new Set([words.chip, words.chipCompact])].filter((text) => text !== "");
}

export function fitKind(fit: RowFit): RowFitKind {
    return fit.keep !== null ? "short-name" : fit.chip > 0 ? "compact-chip" : "full";
}

/**
 * The fit ladder (see the module comment): the first state in which `fits()` holds after `apply(state)`; with no
 * such state, the most compact one. `chips`: how many chip forms there are (0 for no chip); `name`: how many
 * characters the readout's name has (0 when it names none). Step 3 is a binary search for the most characters kept
 * that fit; the state returned is applied last, so the row shows exactly what was measured to fit.
 */
export function fitRow(chips: number, name: number, apply: (fit: RowFit) => void, fits: () => boolean): RowFit {
    const last = Math.max(0, chips - 1);
    for (let chip = 0; chip <= last; chip++) {
        const fit: RowFit = { chip, keep: null };
        apply(fit);
        if (fits()) {
            return fit;
        }
    }
    if (name === 0) {
        return { chip: last, keep: null };
    }
    // Most characters kept, from 0 (the ellipsis alone) to name - 1, that fit; -1 while none is known to.
    let lo = 0;
    let hi = name - 1;
    let best = -1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        apply({ chip: last, keep: mid });
        if (fits()) {
            best = mid;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    const fit: RowFit = { chip: last, keep: Math.max(best, 0) };
    apply(fit);
    return fit;
}

/** True when nothing of `el`'s own text is cut: what a clamped line overflows is below it, a nowrap one beside it. */
function whole(el: HTMLElement): boolean {
    return el.hidden !== false || (el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth);
}

/**
 * The row: owns its four elements. `tab` prefixes their tab-specific classes ("i3d", "x3d"); the panel adds the
 * chip's click handler and decides where the keyboard goes when the chip clears the focus.
 */
export class FocusRow {
    readonly element: HTMLDivElement;
    /** The readout line of the model link. Focusable from script only: the keyboard lands here when the chip goes. */
    readonly readout: HTMLParagraphElement;
    /** The one control that clears the shared focus. */
    readonly chip: HTMLButtonElement;
    /** Visually hidden and out of the flow: read out when the chip clears the focus. */
    readonly status: HTMLParagraphElement;
    private words: FocusWords | null = null;
    /** The row's width at the last fit; -1 for none yet. */
    private fittedWidth = -1;
    private readonly observer: ResizeObserver | null;
    private readonly onFonts = (): void => this.fit();

    constructor(tab: string) {
        this.chip = h("button", { type: "button", class: `small focus-chip ${tab}-focus-chip`, "data-testid": "focus-chip", hidden: true });
        this.readout = h("p", { class: `muted small focus-readout ${tab}-link`, "data-testid": "focus-readout", tabindex: -1, hidden: true });
        this.status = h("p", { class: "sr-only", role: "status", "aria-live": "polite", "data-testid": "focus-status" });
        this.element = h("div", { class: `focus-row ${tab}-link-row` }, this.readout, this.chip, this.status);
        // After layout, so a measure costs no extra one; it also fires when the tab is shown and the row gets its width.
        this.observer = typeof ResizeObserver === "function"
            ? new ResizeObserver(() => {
                  if (this.element.clientWidth !== this.fittedWidth) {
                      this.fit();
                  }
              })
            : null;
        this.observer?.observe(this.element);
        document.fonts?.addEventListener?.("loadingdone", this.onFonts);
    }

    /** Shows `words` and fits the row to them; a no-op while they are the words shown. */
    show(words: FocusWords): void {
        const was = this.words;
        this.words = words;
        if (
            was !== null &&
            was.chip === words.chip &&
            was.chipCompact === words.chipCompact &&
            was.chipFull === words.chipFull &&
            was.chipLabel === words.chipLabel &&
            was.readout === words.readout &&
            was.readoutParts.name === words.readoutParts.name
        ) {
            return;
        }
        this.chip.hidden = words.chip === "";
        this.chip.setAttribute("aria-label", words.chipLabel);
        this.readout.hidden = words.readout === "";
        // The whole line, whatever the row shows of it.
        this.readout.title = words.readout;
        this.fit();
    }

    /** Fits the row to the words shown (the ladder of the module comment), measuring it as laid out now. */
    fit(): void {
        const words = this.words;
        if (words === null) {
            return;
        }
        const forms = chipForms(words);
        const apply = (fit: RowFit): void => this.write(words, forms, fit);
        this.fittedWidth = this.element.clientWidth;
        if (this.fittedWidth === 0) {
            // Not laid out (a hidden tab, or no line to show): the usual forms for now, fitted once the row has a width.
            apply({ chip: 0, keep: null });
            delete this.element.dataset.fit;
            return;
        }
        const fit = fitRow(this.chip.hidden ? 0 : forms.length, Array.from(words.readoutParts.name).length, apply, () => this.fits());
        this.element.dataset.fit = fitKind(fit);
    }

    /** Stops measuring: the observer and the font listener go. */
    dispose(): void {
        this.observer?.disconnect();
        document.fonts?.removeEventListener?.("loadingdone", this.onFonts);
    }

    private fits(): boolean {
        if (!whole(this.readout)) {
            return false;
        }
        if (this.chip.hidden) {
            return true;
        }
        const a = this.chip.getBoundingClientRect();
        const b = this.element.getBoundingClientRect();
        return whole(this.chip) && a.left >= b.left - 0.5 && a.right <= b.right + 0.5 && a.top >= b.top - 0.5 && a.bottom <= b.bottom + 0.5;
    }

    private write(words: FocusWords, forms: readonly string[], fit: RowFit): void {
        const shown = forms[Math.min(fit.chip, forms.length - 1)] ?? "";
        if (this.chip.textContent !== shown) {
            this.chip.textContent = shown;
        }
        this.chip.title = shown === "" ? "" : chipTitleFor(words.chipFull, shown);
        const { head, name, tail } = words.readoutParts;
        const short = fit.keep === null ? name : shortenMiddle(name, fit.keep);
        if (short === name) {
            if (this.readout.childElementCount > 0 || this.readout.textContent !== words.readout) {
                this.readout.replaceChildren(words.readout);
            }
            return;
        }
        // The whole line for screen readers, first so that its 1 px box sits at the line's start; the shortened one in sight.
        this.readout.replaceChildren(
            h("span", { class: "sr-only", text: words.readout }),
            h("span", { "aria-hidden": "true", "data-testid": "focus-readout-shown", text: `${head}${short}${tail}` }),
        );
    }
}
