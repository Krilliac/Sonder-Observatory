/**
 * Recording/fixture loading orchestration: sync vs chunked/streamed parse,
 * superseding load tokens + AbortController, progress bar (#load-status),
 * cancel handling, and drag-and-drop mounting.
 */
import { loadRecording } from "../recording/sobs";
import { CHUNKED_LOAD_THRESHOLD_CHARS, loadRecordingChunked, loadRecordingStream, type ChunkedLoadOptions } from "./chunkedLoad";
import { byId } from "./dom";
import { mountDropZone } from "./dropZone";

export type LoadedRecording = ReturnType<typeof loadRecording>;

export interface RecordingLoaderHooks {
    /**
     * Runs `load` once any live session is stopped. `declined`, when given, runs instead if the
     * replace confirmation does not proceed (Cancel, a failed save, or a dialog already open).
     * `started`, when given, runs once the confirmation let the open proceed, before the streams stop:
     * that is the moment this open becomes the newest (a cancelled prompt must not supersede an earlier open).
     */
    afterLiveStopped(load: () => void, declined?: () => void, started?: () => void): void;
    onLoaded(loaded: LoadedRecording, source: "fixture" | "file", label: string): void;
    onNotice(message: string): void;
    onRender(): void;
}

export class RecordingLoader {
    private readonly hooks: RecordingLoaderHooks;
    /** Bumped per load so a superseded chunked load is discarded. */
    private loadToken = 0;
    /** Aborts the running chunked/streamed parse when a newer load or connect wins. */
    private loadAbort: AbortController | null = null;
    /**
     * Bumped when an open proceeds (after any discard prompt) and by `supersede`. An open's `load` runs only
     * if no later open or connect happened since it proceeded: live streams stop asynchronously, so two requests can finish
     * stopping out of order and the older one must not replace the newer.
     */
    private openSeq = 0;
    private loadingLabel: string | null = null;

    constructor(hooks: RecordingLoaderHooks) {
        this.hooks = hooks;
    }

    get loading(): string | null {
        return this.loadingLabel;
    }

    mountDropTarget(win: Window, doc: Document): void {
        mountDropZone(win, doc, {
            onFile: (file) => this.openFile(file),
            onReject: (message) => this.hooks.onNotice(message),
        });
    }

    /** Pairs the `started` hook (takes the open's sequence number) with the staleness check at `load` time. */
    private track(): { started: () => void; stale: () => boolean } {
        let request = -1;
        return {
            started: () => {
                request = ++this.openSeq;
            },
            // Never started (a caller without the prompt): nothing to compare, the open is current.
            stale: () => request !== -1 && request !== this.openSeq,
        };
    }

    openFile(file: File): void {
        const open = this.track();
        this.hooks.afterLiveStopped(() => {
            if (open.stale()) {
                return;
            }
            if (file.size >= CHUNKED_LOAD_THRESHOLD_CHARS) {
                // Stream large files: no giant string, UI stays responsive.
                this.loadChunked((opts) => loadRecordingStream(file.stream(), { ...opts, totalBytes: file.size }), "file", file.name);
                return;
            }
            const token = this.supersede();
            void file.text().then(
                (text) => {
                    if (token === this.loadToken) {
                        this.loadText(text, "file", file.name);
                    }
                },
                (error: unknown) => {
                    this.hooks.onNotice(`could not read ${file.name}: ${(error as Error)?.message ?? String(error)}`);
                },
            );
        }, undefined, open.started);
    }

    openTextAfterLive(text: string, source: "fixture" | "file", label: string): void {
        const open = this.track();
        this.hooks.afterLiveStopped(
            () => {
                if (!open.stale()) {
                    this.loadText(text, source, label);
                }
            },
            undefined,
            open.started,
        );
    }

    openStreamAfterLive(stream: ReadableStream<Uint8Array>, label: string): void {
        const open = this.track();
        // Nothing will read the stream now: release the native file/IPC source behind it.
        const release = (): void => void stream.cancel().catch(() => undefined);
        this.hooks.afterLiveStopped(
            () => {
                if (open.stale()) {
                    release();
                    return;
                }
                this.loadChunked((opts) => loadRecordingStream(stream, opts), "file", label);
            },
            release,
            open.started,
        );
    }

    loadText(text: string, source: "fixture" | "file", label: string): void {
        if (text.length < CHUNKED_LOAD_THRESHOLD_CHARS) {
            this.supersede();
            this.hooks.onLoaded(loadRecording(text), source, label);
            return;
        }
        this.loadChunked((opts) => loadRecordingChunked(text, opts), source, label);
    }

    /** Invalidates the running load (discard its result, abort its parse) and returns the new token. */
    supersede(): number {
        this.loadAbort?.abort();
        this.loadAbort = null;
        this.setLoading(null);
        this.openSeq += 1;
        return ++this.loadToken;
    }

    cancel(): void {
        const label = this.loadingLabel;
        this.supersede();
        if (label) {
            this.hooks.onNotice(`Loading ${label} was cancelled; the previous source is still shown.`);
            return;
        }
        this.hooks.onRender();
    }

    private setLoading(label: string | null, progress?: { pct: number | null; events: number }): void {
        this.loadingLabel = label;
        const box = document.getElementById("load-status");
        if (!box) {
            return;
        }
        box.hidden = label === null;
        if (label === null) {
            return;
        }
        const bar = byId("load-progress");
        const pct = progress?.pct ?? null;
        byId("load-label").textContent = `Loading ${label}${progress ? ` · ${progress.events} events` : ""}`;
        if (pct === null) {
            bar.removeAttribute("aria-valuenow");
            bar.setAttribute("aria-valuetext", progress ? `${progress.events} events read` : "starting");
            bar.classList.add("indeterminate");
        } else {
            bar.setAttribute("aria-valuenow", String(pct));
            bar.setAttribute("aria-valuetext", `${pct}%, ${progress?.events ?? 0} events`);
            bar.classList.remove("indeterminate");
        }
        (bar.firstElementChild as HTMLElement).style.width = pct === null ? "" : `${pct}%`;
    }

    /** Large recordings parse in slices so the UI keeps painting; a newer load or connect wins. */
    private loadChunked(run: (options: ChunkedLoadOptions) => Promise<LoadedRecording>, source: "fixture" | "file", label: string): void {
        const token = this.supersede();
        const abort = new AbortController();
        this.loadAbort = abort;
        this.setLoading(label);
        run({
            signal: abort.signal,
            onProgress: (p) => {
                if (token === this.loadToken) {
                    this.setLoading(label, { pct: p.totalBytes > 0 ? Math.round((p.bytesDone / p.totalBytes) * 100) : null, events: p.events });
                }
            },
        }).then(
            (loaded) => {
                if (token === this.loadToken) {
                    this.loadAbort = null;
                    this.setLoading(null);
                    this.hooks.onLoaded(loaded, source, label);
                }
            },
            (error: unknown) => {
                if (token === this.loadToken) {
                    this.loadAbort = null;
                    this.setLoading(null);
                    this.hooks.onNotice(`failed to load ${label}: ${(error as Error)?.message ?? String(error)}`);
                }
            },
        );
    }
}
