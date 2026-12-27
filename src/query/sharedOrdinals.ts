/**
 * Shared incremental ordinal sidecar mapping ordered session event positions
 * `0..N-1` once into compact typed arrays (`Uint16Array` stream ordinals and
 * `Uint32Array` request ordinals). Backed by `HistoryIndexCache` so pure
 * in-order extensions transfer the sidecar incrementally while any out-of-order
 * merge or retention drop cleanly invalidates it (preventing stale ordinals).
 */
import type { ObservatoryEvent } from "../protocol/events";
import { HistoryIndexCache, isOrdered, isPureExtension } from "../replay/lookup";
import { snapshotBacking } from "../replay/session";
import { createIdentityKeys } from "./identity";

const MAX_UINT16_STREAM = 65_534;
const INITIAL_CAP = 1024;

export interface SharedHistoryOrdinalSidecar {
    /** Number of events indexed so far (`0..processed - 1`). */
    readonly processed: number;
    /** Dense 1-based stream ordinal per event (`0` when overflowed). */
    readonly streamOrd: Uint16Array;
    /** Dense 1-based `(streamOrd, request_id)` ordinal per event (`0` when absent or overflowed). */
    readonly requestOrd: Uint32Array;
    /** Canonical stream key for ordinal `ord` (`streams[0] === ""`). */
    readonly streams: readonly string[];
    /** True when stream count exceeded `Uint16Array` capacity. */
    readonly streamOverflow: boolean;
    /** Highest assigned request ordinal (dense `1..maxRequestOrd`). */
    readonly maxRequestOrd: number;
    /** Extends ordinal arrays incrementally up to `targetLen`. */
    ensure(data: readonly ObservatoryEvent[], targetLen: number): void;
}

class OrdinalSidecarImpl implements SharedHistoryOrdinalSidecar {
    processed = 0;
    streamOrd: Uint16Array;
    requestOrd: Uint32Array;
    readonly streams: string[] = [""];
    streamOverflow = false;
    maxRequestOrd = 0;
    private readonly streamDir = new Map<string, number>();
    private readonly reqDirs: (Map<string, number> | undefined)[] = [undefined];
    private readonly keys = createIdentityKeys();

    constructor(initialCap = INITIAL_CAP) {
        this.streamOrd = new Uint16Array(initialCap);
        this.requestOrd = new Uint32Array(initialCap);
    }

    private grow(minCap: number): void {
        let cap = this.streamOrd.length;
        if (cap >= minCap) return;
        while (cap < minCap) cap *= 2;
        const nextStream = new Uint16Array(cap);
        nextStream.set(this.streamOrd.subarray(0, this.processed));
        this.streamOrd = nextStream;
        const nextReq = new Uint32Array(cap);
        nextReq.set(this.requestOrd.subarray(0, this.processed));
        this.requestOrd = nextReq;
    }

    ensure(data: readonly ObservatoryEvent[], targetLen: number): void {
        if (targetLen <= this.processed) return;
        const end = Math.min(targetLen, data.length);
        if (end <= this.processed) return;
        this.grow(end);
        const { keys, streamDir, reqDirs, streams } = this;
        const streamArr = this.streamOrd;
        const reqArr = this.requestOrd;
        for (let i = this.processed; i < end; i += 1) {
            const e = data[i]!;
            const sk = keys.stream(e);
            let sOrd = streamDir.get(sk);
            if (sOrd === undefined) {
                if (streams.length <= MAX_UINT16_STREAM) {
                    sOrd = streams.length;
                    streams.push(sk);
                    streamDir.set(sk, sOrd);
                    reqDirs.push(new Map<string, number>());
                } else {
                    this.streamOverflow = true;
                    sOrd = 0;
                }
            }
            streamArr[i] = sOrd;
            const rid = e.request_id;
            if (sOrd !== 0 && typeof rid === "string" && rid !== "") {
                const rDir = reqDirs[sOrd]!;
                let rOrd = rDir.get(rid);
                if (rOrd === undefined) {
                    if (this.maxRequestOrd < 0xfffffffe) {
                        rOrd = ++this.maxRequestOrd;
                        rDir.set(rid, rOrd);
                    } else {
                        rOrd = 0;
                    }
                }
                reqArr[i] = rOrd;
            } else {
                reqArr[i] = 0;
            }
        }
        this.processed = end;
    }
}

const sidecarCache = new HistoryIndexCache<OrdinalSidecarImpl>((state, next, change) => {
    return (
        isPureExtension(change) &&
        state.processed <= change.previousLength &&
        next.length >= change.previousLength
    );
});

/**
 * Returns (and incrementally extends) the shared ordinal sidecar for an ordered
 * event snapshot. Transfers across pure extensions via `HistoryIndexCache` and
 * cleanly rebuilds after out-of-order merges or retention drops.
 * Returns `null` for unordered plain arrays.
 */
export function getSharedHistoryOrdinals(
    events: readonly ObservatoryEvent[],
    upTo = events.length,
): SharedHistoryOrdinalSidecar | null {
    if (!isOrdered(events)) {
        return null;
    }
    const box = snapshotBacking(events);
    const len = box?.len ?? events.length;
    const data = box?.backing ?? events;
    const target = Math.max(0, Math.min(len, Math.floor(upTo)));
    let sidecar = sidecarCache.get(events);
    if (!sidecar) {
        sidecar = new OrdinalSidecarImpl(Math.max(INITIAL_CAP, target));
        sidecarCache.set(events, sidecar);
    }
    if (target > sidecar.processed) {
        sidecar.ensure(data, target);
    }
    return sidecar;
}
