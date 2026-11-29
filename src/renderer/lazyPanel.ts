import { h } from "./dom";

/**
 * Load-once state for a lazily imported panel (Compare, 3D Inference).
 *
 * A failed import is not retried by itself: the tab renders every frame while it is visible, so an
 * automatic retry would re-import (and re-fail) at frame rate. The failure is remembered until the
 * user asks again (`retry`). DOM-free: the owner paints the state it reads.
 *
 * Ownership: one instance per panel, owned by ViewTabsController; main thread only.
 */
export type LazyStatus = "idle" | "loading" | "ready" | "failed";

export class LazyPanel<T> {
    private currentStatus: LazyStatus = "idle";
    private currentValue: T | null = null;
    private currentError = "";
    private readonly load: () => Promise<T>;
    private readonly onSettled: () => void;

    /** `load` performs the import and builds the panel; `onSettled` runs after it succeeds or fails. */
    constructor(load: () => Promise<T>, onSettled: () => void) {
        this.load = load;
        this.onSettled = onSettled;
    }

    get status(): LazyStatus {
        return this.currentStatus;
    }

    get value(): T | null {
        return this.currentValue;
    }

    /** Message of the last failure ("" unless `status` is "failed"). */
    get error(): string {
        return this.currentError;
    }

    /** Starts the import when none ran yet; a no-op while loading, after success and after a failure. */
    request(): void {
        if (this.currentStatus !== "idle") {
            return;
        }
        this.currentStatus = "loading";
        let started: Promise<T>;
        try {
            started = this.load();
        } catch (error) {
            started = Promise.reject(error);
        }
        started.then(
            (value) => {
                this.currentValue = value;
                this.currentStatus = "ready";
                this.onSettled();
            },
            (error: unknown) => {
                this.currentError = (error as Error)?.message ?? String(error);
                this.currentStatus = "failed";
                this.onSettled();
            },
        );
    }

    /** After a failure, imports again (the user pressed Retry). */
    retry(): void {
        if (this.currentStatus !== "failed") {
            return;
        }
        this.currentStatus = "idle";
        this.currentError = "";
        this.request();
    }
}

/** Texts of a lazy tab's two non-ready states. */
export interface LazyTexts {
    loading: string;
    failed: string;
}

/**
 * Paints the loading or failed state of a lazy tab, once per state change (`painted` is what the container
 * shows now; the new value is returned). Starting the import happens here, on the first visible render. A
 * failure stays, with a Retry button, until the user presses it: it is never retried per frame.
 */
export function paintLazyState<T>(container: HTMLElement, lazy: LazyPanel<T>, texts: LazyTexts, painted: string, onRetry: () => void): string {
    lazy.request();
    const state = lazy.status === "failed" ? `failed:${lazy.error}` : "loading";
    if (state === painted) {
        return painted;
    }
    if (lazy.status === "failed") {
        const retry = h("button", { type: "button", class: "small", "data-testid": "lazy-retry", text: "Retry" });
        retry.addEventListener("click", () => {
            lazy.retry();
            onRetry();
        });
        container.replaceChildren(h("p", { class: "warning", text: `${texts.failed}: ${lazy.error}` }), retry);
    } else {
        container.replaceChildren(h("p", { class: "muted", text: texts.loading }));
    }
    return state;
}
