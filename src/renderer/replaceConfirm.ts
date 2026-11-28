/**
 * Confirmation shown before a live session with unsaved events is replaced
 * or closed (UX redesign slice 2, P5). A native `<dialog>` opened with
 * showModal(), the same pattern as src/export/confirmDialog.ts: focus is
 * trapped, Escape cancels, the safe choice ("Cancel") has initial focus, and
 * the heading and the sentence are the accessible name and description.
 * Producers keep streaming while it is open.
 */
import { h } from "./dom";
import "./replaceConfirm.css";
import type { DiscardDialogText } from "./sessionGuard";

export type DiscardAnswer = "save" | "discard" | "cancel";

let dialogSeq = 0;

/** Resolves "cancel" for Cancel, Escape, or any close without an explicit choice. */
export function confirmDiscardLive(text: DiscardDialogText): Promise<DiscardAnswer> {
    const id = `discard-live-${++dialogSeq}`;
    const cancel = h("button", { type: "submit", value: "cancel", autofocus: true, text: text.cancel });
    const save = h("button", { type: "submit", value: "save", class: "primary", text: text.save });
    const discard = h("button", { type: "submit", value: "discard", text: text.discard });
    const dialog = h(
        "dialog",
        { class: "dialog replace-confirm", "aria-labelledby": `${id}-title`, "aria-describedby": `${id}-desc` },
        h(
            "form",
            { method: "dialog" },
            h("h2", { id: `${id}-title`, text: text.title }),
            h("p", { id: `${id}-desc`, text: text.body }),
            h("div", { class: "replace-confirm-actions" }, cancel, save, discard),
        ),
    );
    return new Promise<DiscardAnswer>((resolve) => {
        dialog.addEventListener(
            "close",
            () => {
                const value = dialog.returnValue;
                dialog.remove();
                resolve(value === "save" || value === "discard" ? value : "cancel");
            },
            { once: true },
        );
        document.body.append(dialog);
        dialog.returnValue = "";
        dialog.showModal();
        cancel.focus();
    });
}
