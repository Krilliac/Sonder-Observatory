/**
 * When the viewer renders (DOM-free, so it is unit tested with fake clocks).
 *
 * - `LiveRenderThrottle`: renders caused by arriving telemetry (event batches,
 *   connection status) are coalesced to a few per second and skipped while the
 *   page is hidden. Renders the user causes (a click, a scrub, a key) do not go
 *   through it and stay immediate.
 * - `FrameLoop`: one requestAnimationFrame chain at a time for replay
 *   playback, so a quick Play, Pause, Play cannot leave two chains running.
 * - `refreshDue`: whether a panel that live data made stale should be rebuilt
 *   now. Rebuilding replaces its DOM, which loses focus, text selection and a
 *   click in progress, so it happens at a low rate and never while the user is
 *   working in the panel.
 *
 * Thread affinity: main thread only. None of these own DOM nodes.
 */

/** Shortest time between two renders caused by live data (about 6.7 Hz). */
export const LIVE_RENDER_INTERVAL_MS = 150;

/** Shortest time between two rebuilds of a panel that only live data made stale. */
export const LIVE_PANEL_REFRESH_MS = 2000;

/** Clock, timers and page visibility, injectable for tests. */
export interface RenderEnvironment {
    now(): number;
    /** requestAnimationFrame. */
    requestFrame(callback: (now: number) => void): number;
    /** cancelAnimationFrame. */
    cancelFrame(handle: number): void;
    /** setTimeout. */
    setTimer(callback: () => void, delayMs: number): unknown;
    /** document.hidden: the page is in a background tab or a minimised window. */
    isHidden(): boolean;
}

/** The browser's clock, frames, timers and visibility. */
export function browserRenderEnvironment(): RenderEnvironment {
    return {
        now: () => performance.now(),
        requestFrame: (callback) => requestAnimationFrame(callback),
        cancelFrame: (handle) => cancelAnimationFrame(handle),
        setTimer: (callback, delayMs) => setTimeout(callback, delayMs),
        isHidden: () => typeof document !== "undefined" && document.hidden,
    };
}

/**
 * Coalesces data-driven render requests: the first one after a quiet period
 * renders on the next frame, later ones wait until `intervalMs` has passed
 * since the last render. Nothing is scheduled while the page is hidden; the
 * request stays pending and `resume()` (on visibilitychange) picks it up.
 *
 * Ownership: holds the `render` callback for its lifetime; at most one timer
 * or frame is armed at a time and it is never cancelled, only ignored.
 */
export class LiveRenderThrottle {
    private pending = false;
    private armed = false;
    private lastRendered = Number.NEGATIVE_INFINITY;
    /** Renders it ran (tests). */
    renders = 0;

    constructor(
        private readonly render: () => void,
        private readonly env: RenderEnvironment,
        private readonly intervalMs = LIVE_RENDER_INTERVAL_MS,
    ) {}

    /** True while a data-driven render is owed. */
    get isPending(): boolean {
        return this.pending;
    }

    /** Live data changed: render soon, at the throttled rate. */
    request(): void {
        this.pending = true;
        this.arm();
    }

    /**
     * A render just drew the latest data (any render does): a pending request
     * is satisfied and the interval starts again.
     */
    noteRendered(): void {
        this.pending = false;
        this.lastRendered = this.env.now();
    }

    /** The page became visible again: run what was held back. */
    resume(): void {
        this.arm();
    }

    private arm(): void {
        if (this.armed || !this.pending || this.env.isHidden()) {
            return;
        }
        this.armed = true;
        const wait = this.lastRendered + this.intervalMs - this.env.now();
        if (wait > 0) {
            this.env.setTimer(() => this.env.requestFrame(() => this.fire()), wait);
        } else {
            this.env.requestFrame(() => this.fire());
        }
    }

    private fire(): void {
        this.armed = false;
        if (!this.pending || this.env.isHidden()) {
            // Satisfied by another render, or hidden since: resume() re-arms.
            return;
        }
        if (this.env.now() - this.lastRendered < this.intervalMs) {
            // Another render ran while this one waited: wait out its interval.
            this.arm();
            return;
        }
        this.renders += 1;
        // render() is expected to call noteRendered(); do it here as well so a
        // render that throws cannot leave the throttle spinning every frame.
        this.noteRendered();
        this.render();
    }
}

/**
 * A requestAnimationFrame loop with a generation guard. `start()` supersedes
 * any chain already scheduled (its frame is cancelled and, if it still runs,
 * returns without calling `frame`), so there is never more than one chain.
 * `frame` returns false to end the loop.
 */
export class FrameLoop {
    private generation = 0;
    private handle: number | null = null;

    constructor(
        private readonly frame: (now: number) => boolean,
        private readonly env: Pick<RenderEnvironment, "requestFrame" | "cancelFrame">,
    ) {}

    get running(): boolean {
        return this.handle !== null;
    }

    start(): void {
        this.stop();
        this.schedule(this.generation);
    }

    stop(): void {
        this.generation += 1;
        if (this.handle !== null) {
            this.env.cancelFrame(this.handle);
            this.handle = null;
        }
    }

    private schedule(generation: number): void {
        this.handle = this.env.requestFrame((now) => {
            if (generation !== this.generation) {
                return;
            }
            this.handle = null;
            if (this.frame(now) && generation === this.generation) {
                this.schedule(generation);
            }
        });
    }
}

export interface RefreshInput {
    /** What the panel shows changed for a reason other than new live data (selection, source, a user action). */
    changed: boolean;
    /** Live data arrived since the panel was built. */
    stale: boolean;
    /** Milliseconds since the panel was built. */
    sinceBuiltMs: number;
    /** The user is working in the panel: it has focus, a text selection or a pressed pointer. */
    busy: boolean;
}

/** True when the panel should be rebuilt on this render (see the file comment). */
export function refreshDue(input: RefreshInput, intervalMs = LIVE_PANEL_REFRESH_MS): boolean {
    if (input.changed) {
        return true;
    }
    return input.stale && !input.busy && input.sinceBuiltMs >= intervalMs;
}
