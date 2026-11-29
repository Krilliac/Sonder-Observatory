/**
 * Ordering of session replacements whose live streams are still stopping (Close, Open recording).
 *
 * Streams stop asynchronously (LiveController.afterLiveStopped), so a replacement can settle after a
 * later one started. Each replacement takes a token when it proceeds; it applies only while its token
 * is the newest. A Connect during the stop is handled by LiveController (`abandoned`).
 *
 * Ownership: one ReplaceSequence per app; main thread only.
 */

export class ReplaceSequence {
    private newest = 0;

    /** A replacement proceeds: it is now the newest. */
    begin(): number {
        this.newest += 1;
        return this.newest;
    }

    isNewest(token: number): boolean {
        return token === this.newest;
    }
}

/** The part of LiveController the replacements use. */
export interface StopTarget {
    afterLiveStopped(load: () => void, abandoned?: () => void): void;
}

export interface CloseActions {
    /** Back to Start: no source, no events. */
    resetToStart(): void;
    /**
     * A producer was connected while the streams stopped. Close meant "discard these events": empty the
     * session but keep it live, so the old events never mix into the new producer's.
     *
     * This resets the whole store, so it is only safe while the old streams settle before the new producer
     * can append: today `LiveIngestClient.stop()` awaits only a microtask flush into the synchronous
     * `store.append` sink, and a new producer's first append needs network plus a timer flush. If the sink
     * becomes async (worker, IPC) or `stop()` gains a timer, make a Connect wait for the pending Close instead,
     * or this reset will drop the new producer's first events.
     */
    resetKeepLive(): void;
}

/** Close session. A later open or close that proceeded while the streams stopped owns the store: this one does nothing. */
export function closeWhenStopped(live: StopTarget, seq: ReplaceSequence, actions: CloseActions): void {
    const token = seq.begin();
    live.afterLiveStopped(
        () => {
            if (seq.isNewest(token)) {
                actions.resetToStart();
            }
        },
        () => {
            if (seq.isNewest(token)) {
                actions.resetKeepLive();
            }
        },
    );
}

export interface OpenActions {
    /** The open's own cleanup when it is abandoned (the loader's `declined`). */
    declined?: () => void;
    /** Shown only when this open is still the newest. */
    abandonedNotice(): void;
}

/** Open recording / fixture: runs `load` once the streams stopped; a Connect meanwhile abandons it. */
export function openWhenStopped(live: StopTarget, seq: ReplaceSequence, load: () => void, actions: OpenActions): void {
    const token = seq.begin();
    live.afterLiveStopped(load, () => {
        actions.declined?.();
        if (seq.isNewest(token)) {
            actions.abandonedNotice();
        }
    });
}
