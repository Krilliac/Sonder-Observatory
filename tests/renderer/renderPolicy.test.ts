import { describe, expect, it } from "vitest";
import {
    FrameLoop,
    LIVE_PANEL_REFRESH_MS,
    LIVE_RENDER_INTERVAL_MS,
    LiveRenderThrottle,
    refreshDue,
    type RenderEnvironment,
} from "../../src/renderer/renderPolicy";

/** A browser stand-in: time moves only when the test says so. */
class FakeEnvironment implements RenderEnvironment {
    time = 0;
    hidden = false;
    /** When false, cancelFrame does nothing (a frame already queued still runs). */
    cancels = true;
    /** Frames and timers ever requested (work the page was asked to do). */
    requestedFrames = 0;
    requestedTimers = 0;
    private nextHandle = 1;
    private frames = new Map<number, (now: number) => void>();
    private timers: { at: number; callback: () => void }[] = [];

    now(): number {
        return this.time;
    }

    requestFrame(callback: (now: number) => void): number {
        const handle = this.nextHandle;
        this.nextHandle += 1;
        this.requestedFrames += 1;
        this.frames.set(handle, callback);
        return handle;
    }

    cancelFrame(handle: number): void {
        if (this.cancels) {
            this.frames.delete(handle);
        }
    }

    setTimer(callback: () => void, delayMs: number): unknown {
        this.requestedTimers += 1;
        this.timers.push({ at: this.time + delayMs, callback });
        return null;
    }

    isHidden(): boolean {
        return this.hidden;
    }

    get queuedFrames(): number {
        return this.frames.size;
    }

    get queuedTimers(): number {
        return this.timers.length;
    }

    /** Runs the frame callbacks queued before this call (one animation frame). */
    frame(): void {
        const queued = [...this.frames.values()];
        this.frames.clear();
        for (const callback of queued) {
            callback(this.time);
        }
    }

    /** Advances time, firing due timers, then one animation frame. */
    step(ms: number): void {
        this.time += ms;
        const due = this.timers.filter((t) => t.at <= this.time);
        this.timers = this.timers.filter((t) => t.at > this.time);
        for (const t of due) {
            t.callback();
        }
        this.frame();
    }
}

describe("R-9: replay playback runs one frame chain", () => {
    it("a quick Play, Pause, Play leaves a single chain", () => {
        const env = new FakeEnvironment();
        let frames = 0;
        const loop = new FrameLoop(() => {
            frames += 1;
            return true;
        }, env);
        loop.start();
        loop.stop();
        loop.start();
        for (let f = 1; f <= 5; f += 1) {
            env.frame();
            expect(frames).toBe(f);
            expect(env.queuedFrames).toBe(1);
        }
    });

    it("holds even when the superseded frame cannot be cancelled (generation guard)", () => {
        const env = new FakeEnvironment();
        env.cancels = false;
        let frames = 0;
        const loop = new FrameLoop(() => {
            frames += 1;
            return true;
        }, env);
        loop.start();
        loop.stop();
        loop.start();
        loop.stop();
        loop.start();
        // Three callbacks are queued; only the newest generation may run the frame.
        expect(env.queuedFrames).toBe(3);
        env.frame();
        expect(frames).toBe(1);
        env.frame();
        expect(frames).toBe(2);
        expect(env.queuedFrames).toBe(1);
    });

    it("ends when the frame returns false and when stopped", () => {
        const env = new FakeEnvironment();
        let frames = 0;
        const loop = new FrameLoop(() => {
            frames += 1;
            return frames < 3;
        }, env);
        loop.start();
        expect(loop.running).toBe(true);
        for (let f = 0; f < 6; f += 1) {
            env.frame();
        }
        expect(frames).toBe(3);
        expect(loop.running).toBe(false);
        expect(env.queuedFrames).toBe(0);

        loop.start();
        loop.stop();
        env.frame();
        expect(frames).toBe(3);
        expect(loop.running).toBe(false);
    });

    it("a stop or restart from inside the frame does not add a chain", () => {
        const env = new FakeEnvironment();
        let frames = 0;
        let action: "stop" | "restart" | null = "restart";
        const loop: FrameLoop = new FrameLoop(() => {
            frames += 1;
            if (action === "restart") {
                action = null;
                loop.start();
            } else if (action === "stop") {
                action = null;
                loop.stop();
            }
            return true;
        }, env);
        loop.start();
        env.frame();
        expect(env.queuedFrames).toBe(1);
        env.frame();
        expect(frames).toBe(2);
        action = "stop";
        env.frame();
        expect(frames).toBe(3);
        expect(env.queuedFrames).toBe(0);
        expect(loop.running).toBe(false);
    });
});

describe("live renders are throttled apart from user-driven ones", () => {
    it("renders a burst of live batches at 4 to 10 Hz", () => {
        const env = new FakeEnvironment();
        const throttle = new LiveRenderThrottle(() => undefined, env);
        // Two producers flushing every 50 ms plus status updates: a request every 5 ms for 3 s.
        for (let t = 0; t < 3000; t += 5) {
            throttle.request();
            env.step(5);
        }
        expect(throttle.renders / 3).toBeGreaterThanOrEqual(4);
        expect(throttle.renders / 3).toBeLessThanOrEqual(10);
    });

    it("the first request after a quiet period renders on the next frame", () => {
        const env = new FakeEnvironment();
        let renders = 0;
        const throttle = new LiveRenderThrottle(() => {
            renders += 1;
        }, env);
        env.time = 10_000;
        throttle.request();
        expect(renders).toBe(0);
        env.frame();
        expect(renders).toBe(1);
        expect(throttle.isPending).toBe(false);
    });

    it("coalesces requests inside the interval into one trailing render", () => {
        const env = new FakeEnvironment();
        let renders = 0;
        const throttle = new LiveRenderThrottle(() => {
            renders += 1;
        }, env);
        throttle.request();
        env.frame();
        expect(renders).toBe(1);
        const framesBefore = env.requestedFrames;
        for (let k = 0; k < 20; k += 1) {
            throttle.request();
        }
        // One timer waits out the interval: no frame is requested until it is due.
        expect(env.requestedTimers).toBe(1);
        for (let t = 0; t < LIVE_RENDER_INTERVAL_MS - 1; t += 1) {
            env.step(1);
        }
        expect(renders).toBe(1);
        expect(env.requestedFrames).toBe(framesBefore);
        env.step(1);
        expect(renders).toBe(2);
        expect(env.requestedFrames).toBe(framesBefore + 1);
        // Nothing owed: no further render however long we wait.
        env.step(10 * LIVE_RENDER_INTERVAL_MS);
        expect(renders).toBe(2);
    });

    it("does no work while the page is hidden and catches up once on resume", () => {
        const env = new FakeEnvironment();
        let renders = 0;
        const throttle = new LiveRenderThrottle(() => {
            renders += 1;
        }, env);
        env.hidden = true;
        for (let k = 0; k < 500; k += 1) {
            throttle.request();
            env.step(20);
        }
        expect(renders).toBe(0);
        expect(env.requestedFrames).toBe(0);
        expect(env.requestedTimers).toBe(0);
        expect(env.queuedFrames).toBe(0);
        expect(env.queuedTimers).toBe(0);
        expect(throttle.isPending).toBe(true);
        env.hidden = false;
        throttle.resume();
        env.frame();
        expect(renders).toBe(1);
    });

    it("a page hidden after a render was scheduled does not render until it shows again", () => {
        const env = new FakeEnvironment();
        let renders = 0;
        const throttle = new LiveRenderThrottle(() => {
            renders += 1;
        }, env);
        throttle.request();
        env.hidden = true;
        env.frame();
        expect(renders).toBe(0);
        env.hidden = false;
        throttle.resume();
        env.frame();
        expect(renders).toBe(1);
    });

    it("a user-driven render satisfies the pending live one and restarts the interval", () => {
        const env = new FakeEnvironment();
        let renders = 0;
        const throttle = new LiveRenderThrottle(() => {
            renders += 1;
        }, env);
        throttle.request();
        // The user clicks: the app renders at once and reports it.
        throttle.noteRendered();
        env.frame();
        expect(renders).toBe(0);
        // Live data right after a user render waits for the interval.
        env.step(10);
        throttle.request();
        env.step(LIVE_RENDER_INTERVAL_MS - 20);
        expect(renders).toBe(0);
        env.step(40);
        expect(renders).toBe(1);
    });
});

describe("panels made stale by live data are rebuilt rarely and never under the user", () => {
    const base = { changed: false, stale: true, sinceBuiltMs: LIVE_PANEL_REFRESH_MS, busy: false };

    it("a selection or source change rebuilds at once, even while busy", () => {
        expect(refreshDue({ changed: true, stale: false, sinceBuiltMs: 0, busy: true })).toBe(true);
    });

    it("nothing changed: no rebuild", () => {
        expect(refreshDue({ ...base, stale: false })).toBe(false);
    });

    it("live data alone rebuilds only after the refresh interval (R-4: not every frame)", () => {
        expect(refreshDue({ ...base, sinceBuiltMs: 16 })).toBe(false);
        expect(refreshDue({ ...base, sinceBuiltMs: LIVE_PANEL_REFRESH_MS - 1 })).toBe(false);
        expect(refreshDue(base)).toBe(true);
    });

    it("live data never rebuilds while the user has focus, a selection or a pressed pointer in the panel", () => {
        expect(refreshDue({ ...base, busy: true, sinceBuiltMs: 60_000 })).toBe(false);
    });
});
