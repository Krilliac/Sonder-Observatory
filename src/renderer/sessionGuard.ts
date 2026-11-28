/**
 * What replacing or closing the current session would lose (UX redesign
 * slice 2, P5). Pure: no DOM, no store. Only a live session can lose data,
 * because a recording or the fixture can be opened again; a live session
 * loses whatever arrived since the last whole-session .sobs save.
 */

import type { DiscardAnswer } from "./replaceConfirm";

/** The ingested count (retained + dropped by retention) at the last whole-session .sobs save. */
export interface SaveMark {
    ingested: number;
}

/**
 * Events that would be lost: 0 unless the source is live.
 * ingested = store.events.length + store.droppedByRetention.
 * A mark ahead of the count is stale (it belongs to an earlier session), so it is ignored.
 */
export function unsavedLiveEvents(now: { source: string; ingested: number }, mark: SaveMark | null): number {
    if (now.source !== "live") {
        return 0;
    }
    const ingested = Math.max(0, now.ingested);
    if (mark === null || mark.ingested > ingested) {
        return ingested;
    }
    return ingested - Math.max(0, mark.ingested);
}

export interface DiscardDialogText {
    title: string;
    body: string;
    cancel: string;
    save: string;
    discard: string;
}

/**
 * Wording of the confirmation. `producers` counts the producer cards (live
 * and disconnected); with none left there is nothing to disconnect, so the
 * sentence names only the events.
 */
export function discardDialogText(info: { events: number; producers: number; closing: boolean }): DiscardDialogText {
    const { events, producers, closing } = info;
    const subject = `${events} event${events === 1 ? "" : "s"}`;
    const from = producers > 0 ? ` from ${producers} producer${producers === 1 ? "" : "s"}` : "";
    const verb = events === 1 ? "has" : "have";
    const action = closing ? "Closing" : "Opening another source";
    const disconnects = producers > 0 ? `disconnects ${producers === 1 ? "it" : "them"} and ` : "";
    const lost = events === 1 ? "that event" : "those events";
    return {
        title: closing ? "Close the live session?" : "Replace the live session?",
        body: `${subject}${from} ${verb} not been saved. ${action} ${disconnects}discards ${lost}.`,
        cancel: "Cancel",
        save: closing ? "Save, then close" : "Save, then replace",
        discard: closing ? "Close without saving" : "Replace without saving",
    };
}

export type GuardAnswer = DiscardAnswer;

export interface DiscardGuardRun {
    /** Unsaved live events (unsavedLiveEvents); 0 proceeds without asking. */
    events: number;
    producers: number;
    closing: boolean;
    ask(text: DiscardDialogText): Promise<GuardAnswer>;
    /** Saves the whole session; resolves true only if a file was written. */
    save(): Promise<boolean>;
    proceed(): void;
    /** Runs instead of `proceed` when the replacement does not happen (Cancel, failed save, a dialog already open, a rejection). */
    declined?(): void;
}

/**
 * Serialises the replace/close confirmation: at most one dialog at a time.
 * Exactly one of `proceed` and `declined` runs per request.
 */
export class DiscardGuard {
    private pending = false;

    /** The returned promise settles once proceed or declined has run, and rejects if either throws. */
    run(req: DiscardGuardRun): Promise<void> {
        if (req.events === 0) {
            req.proceed();
            return Promise.resolve();
        }
        if (this.pending) {
            req.declined?.();
            return Promise.resolve();
        }
        this.pending = true;
        // Only the decision (the dialog and the save) can fail into "declined". proceed/declined run
        // once, outside that chain, so an error thrown by either still surfaces as a rejection.
        return req
            .ask(discardDialogText({ events: req.events, producers: req.producers, closing: req.closing }))
            .then(async (answer) => (answer === "cancel" ? false : answer === "save" ? await req.save() : true))
            .catch(() => false)
            .then((go) => {
                try {
                    if (go) req.proceed();
                    else req.declined?.();
                } finally {
                    this.pending = false;
                }
            });
    }
}
