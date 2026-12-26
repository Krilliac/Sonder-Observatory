/**
 * Retention-preserving adaptive live WebSocket frame coalescer and 32-bit
 * dirty-subsystem scheduler (Wave-15B `lane11`).
 *
 * - Coalesces bursty live arrivals into at most one animation-frame commit +
 *   mounted-panel paint pass while preserving exact arrival-unit apply order.
 * - Immediately flushes (`0`-frame latency) on connection transitions, explicit
 *   resume-gap notices, sequence discontinuities, duplicate/watermark suspects,
 *   conservative retention crossings, hidden visibility, `flushBeforeRead()`
 *   barriers (pause, seek, Inspector selection, export), and queue bounds.
 * - Tracks a 32-bit dirty subsystem bitmask so unmounted or unaffected panels
 *   are skipped safely, and preserves remaining dirty bits if a paint callback
 *   hides the view or throws.
 */
import type { ObservatoryEvent } from "../../protocol/events";
import { estimateEventBytes } from "../../protocol/size";

export const DIRTY_OVERVIEW_CARDS = 1 << 0;
export const DIRTY_EVENT_TABLE = 1 << 1;
export const DIRTY_GPU_MEMORY = 1 << 2;
export const DIRTY_XRAY_3D = 1 << 3;
export const DIRTY_INFERENCE_3D = 1 << 4;
export const DIRTY_INSPECTOR_LIFECYCLE = 1 << 5;
export const DIRTY_SEQ_GAP_CHROME = 1 << 6;
export const DIRTY_ALL = (1 << 7) - 1;

const BASE = DIRTY_OVERVIEW_CARDS | DIRTY_EVENT_TABLE;
const INFERENCE = DIRTY_INFERENCE_3D | DIRTY_INSPECTOR_LIFECYCLE;
const GPU = DIRTY_GPU_MEMORY | DIRTY_INFERENCE_3D;

const EVENT_DIRTY_MASKS = new Map<string, number>([
    ["inference.token.generated", BASE | INFERENCE],
    ["inference.sampling.candidates", BASE | INFERENCE],
    ["request.started", BASE | INFERENCE],
    ["request.completed", BASE | INFERENCE],
    ["request.failed", BASE | INFERENCE],
    ["request.cancelled", BASE | INFERENCE],
    ["kv.cache.updated", BASE | GPU | DIRTY_INSPECTOR_LIFECYCLE],
    ["kv.usage", BASE | GPU],
    ["kv.sequence.usage", BASE | GPU],
    ["kv.pool.configured", BASE | GPU],
    ["scheduler.tick", BASE | GPU | DIRTY_INSPECTOR_LIFECYCLE],
    ["device.memory", BASE | GPU],
    ["device.memory.sample", BASE | GPU],
    ["xray.tensor.residency", BASE | DIRTY_XRAY_3D],
    ["xray.residency.sample", BASE | DIRTY_XRAY_3D],
    ["xray.model.mapped", BASE | DIRTY_XRAY_3D],
    ["xray.model.unmapped", BASE | DIRTY_XRAY_3D],
    ["xray.model.tensors", BASE | DIRTY_XRAY_3D],
    ["xray.tensors.changed", BASE | DIRTY_XRAY_3D],
    ["xray.faults.tensors", BASE | DIRTY_XRAY_3D],
    ["telemetry.note", BASE],
]);

/** Expected O(1) dirty-subsystem bitmask lookup for a validated live event. */
export function classifyLiveEvent(event: Pick<ObservatoryEvent, "event_type">): number {
    return EVENT_DIRTY_MASKS.get(event.event_type) ?? DIRTY_ALL;
}

export interface FrameCommitResult {
    dropped?: number;
}

export interface AdaptiveLiveFrameCoalescerOptions {
    /**
     * Applies one committed batch of arrival units in order. To preserve exact
     * singleton retention/watermark semantics when wrapping `SessionStore`,
     * apply each arrival unit sequentially inside this callback.
     */
    append(batch: readonly ObservatoryEvent[]): FrameCommitResult | void;
    requestFrame(callback: (now: number) => void): unknown;
    cancelFrame(handle: unknown): void;
    onCritical(kind: string, detail: unknown): void;
    sequenceKey(event: ObservatoryEvent): string;
    wouldCrossRetention?(pendingCount: number, pendingBytes: number): boolean;
    eventBytes?(event: ObservatoryEvent): number;
    mightReject?(event: ObservatoryEvent): boolean;
    retainedSequenceHighs?: (() => Map<string, number>) | null;
    initialGeneration?: number;
    classify?(event: ObservatoryEvent): number;
    maxBatch?: number;
    maxPendingBytes?: number;
}

export class AdaptiveLiveFrameCoalescer {
    private readonly appendFn: AdaptiveLiveFrameCoalescerOptions["append"];
    private readonly requestFrameFn: AdaptiveLiveFrameCoalescerOptions["requestFrame"];
    private readonly cancelFrameFn: AdaptiveLiveFrameCoalescerOptions["cancelFrame"];
    private readonly onCriticalFn: AdaptiveLiveFrameCoalescerOptions["onCritical"];
    private readonly sequenceKeyFn: AdaptiveLiveFrameCoalescerOptions["sequenceKey"];
    private readonly wouldCrossRetentionFn: (pendingCount: number, pendingBytes: number) => boolean;
    private readonly eventBytesFn: (event: ObservatoryEvent) => number;
    private readonly mightRejectFn: (event: ObservatoryEvent) => boolean;
    private readonly retainedSequenceHighsFn: (() => Map<string, number>) | null;
    private readonly classifyFn: (event: ObservatoryEvent) => number;
    private readonly maxBatch: number;
    private readonly maxPendingBytes: number;

    private pending: ObservatoryEvent[] = [];
    private readonly pendingIds = new Set<string>();
    private pendingBytes = 0;
    private pendingMask = 0;
    private paintMask = 0;
    private readonly panels = new Map<number, (now: number) => void>();
    private mounted = 0;
    private clock: { handle: unknown } | null = null;
    private highSequence: Map<string, number>;
    generation: number;
    private closed = false;
    private visible = true;
    batchCount = 0;
    largestBatch = 0;

    constructor(options: AdaptiveLiveFrameCoalescerOptions) {
        const maxBatch = options.maxBatch ?? 2048;
        const maxPendingBytes = options.maxPendingBytes ?? 4 * 1024 * 1024;
        if (
            !Number.isSafeInteger(maxBatch) ||
            maxBatch < 1 ||
            !Number.isSafeInteger(maxPendingBytes) ||
            maxPendingBytes < 1
        ) {
            throw new RangeError("queue bounds must be positive safe integers");
        }
        this.appendFn = options.append;
        this.requestFrameFn = options.requestFrame;
        this.cancelFrameFn = options.cancelFrame;
        this.onCriticalFn = options.onCritical;
        this.sequenceKeyFn = options.sequenceKey;
        this.wouldCrossRetentionFn = options.wouldCrossRetention ?? (() => false);
        this.eventBytesFn = options.eventBytes ?? estimateEventBytes;
        this.mightRejectFn = options.mightReject ?? (() => false);
        this.retainedSequenceHighsFn = options.retainedSequenceHighs ?? null;
        this.classifyFn = options.classify ?? classifyLiveEvent;
        this.maxBatch = maxBatch;
        this.maxPendingBytes = maxPendingBytes;
        this.highSequence = this.retainedSequenceHighsFn?.() ?? new Map<string, number>();
        this.generation = options.initialGeneration ?? 0;
    }

    get pendingCount(): number {
        return this.pending.length;
    }

    get currentPaintMask(): number {
        return this.paintMask;
    }

    mount(bit: number, paint: (now: number) => void): void {
        if ((bit & DIRTY_ALL) !== bit || bit === 0 || (bit & (bit - 1)) !== 0) {
            throw new RangeError("register one subsystem bit per panel");
        }
        this.panels.set(bit, paint);
        this.mounted |= bit;
        this.invalidate(bit);
    }

    unmount(bit: number): void {
        this.panels.delete(bit);
        this.mounted &= ~bit;
        this.paintMask &= ~bit;
    }

    invalidate(mask: number): void {
        this.paintMask |= mask & this.mounted;
        this.arm();
    }

    enqueue(event: ObservatoryEvent, generation = this.generation): boolean {
        if (this.closed || generation !== this.generation) {
            return false;
        }
        const bytes = this.eventBytesFn(event);
        if (!Number.isSafeInteger(bytes) || bytes < 0) {
            throw new RangeError("invalid event byte estimate");
        }
        if (this.pendingBytes + bytes > this.maxPendingBytes) {
            this.commit();
            if (this.closed || generation !== this.generation) {
                return false;
            }
        }

        const key = this.sequenceKeyFn(event);
        const high = this.highSequence.get(key);
        const suspect = this.pendingIds.has(event.event_id) || this.mightRejectFn(event);
        const discontinuity = high !== undefined && event.sequence !== high + 1;
        if (!suspect && (high === undefined || event.sequence > high)) {
            this.highSequence.set(key, event.sequence);
        }

        this.pending.push(event);
        this.pendingIds.add(event.event_id);
        this.pendingBytes += bytes;
        this.pendingMask |= this.classifyFn(event);
        const retention = this.wouldCrossRetentionFn(this.pending.length, this.pendingBytes);

        if (suspect || discontinuity || retention) {
            if (retention) {
                this.pendingMask |= DIRTY_ALL;
            }
            this.critical("sequence-check", null);
        } else if (
            !this.visible ||
            this.pending.length >= this.maxBatch ||
            this.pendingBytes >= this.maxPendingBytes
        ) {
            this.commit();
        }
        this.arm();
        return true;
    }

    /** Explicit read barrier for pause, seek, Inspector selection, or export. */
    flushBeforeRead(): void {
        this.commit();
        this.arm();
    }

    /** Synchronous critical lane for connection transitions and resume-gap notices. */
    critical(kind: string, detail: unknown): void {
        if (this.closed) {
            return;
        }
        const gen = this.generation;
        this.commit();
        if (this.closed || gen !== this.generation) {
            return;
        }
        this.onCriticalFn(kind, detail);
        this.arm();
    }

    /** Advances owner generation; queued or late old-generation events are dropped. */
    resetGeneration(): number {
        this.disarm();
        this.generation += 1;
        this.pending = [];
        this.pendingIds.clear();
        this.pendingBytes = 0;
        this.pendingMask = 0;
        this.highSequence.clear();
        this.invalidate(DIRTY_ALL);
        return this.generation;
    }

    setVisible(visible: boolean): void {
        this.visible = visible;
        if (!visible) {
            this.disarm();
            this.commit();
        }
        this.arm();
    }

    close(): void {
        if (this.closed) {
            return;
        }
        this.closed = true;
        this.disarm();
        this.commit();
        this.panels.clear();
        this.highSequence.clear();
        this.paintMask = 0;
        this.mounted = 0;
    }

    commit(): void {
        if (this.pending.length === 0) {
            return;
        }
        const batch = this.pending;
        const mask = this.pendingMask;
        this.pending = [];
        this.pendingIds.clear();
        this.pendingBytes = 0;
        this.pendingMask = 0;
        const gen = this.generation;
        const change = this.appendFn(batch);
        if (gen !== this.generation) {
            return;
        }
        this.batchCount += 1;
        this.largestBatch = Math.max(this.largestBatch, batch.length);
        if (this.closed) {
            return;
        }
        if ((change?.dropped ?? 0) > 0 && this.pending.length === 0 && this.retainedSequenceHighsFn !== null) {
            this.highSequence = this.retainedSequenceHighsFn();
        }
        this.paintMask |= mask & this.mounted;
    }

    arm(): void {
        if (
            this.closed ||
            !this.visible ||
            this.clock !== null ||
            (this.pending.length === 0 && this.paintMask === 0)
        ) {
            return;
        }
        const ticket: { handle: unknown } = { handle: null };
        this.clock = ticket;
        ticket.handle = this.requestFrameFn((now) => {
            if (this.clock !== ticket) {
                return;
            }
            this.clock = null;
            const gen = this.generation;
            this.commit();
            if (this.generation !== gen || this.closed) {
                return;
            }
            let bits = this.paintMask;
            this.paintMask = 0;
            try {
                while (bits !== 0 && this.visible && this.generation === gen && !this.closed) {
                    const bit = bits & -bits;
                    bits &= bits - 1;
                    if ((this.mounted & bit) !== 0) {
                        this.panels.get(bit)?.(now);
                    }
                }
            } finally {
                if (!this.closed && this.generation === gen) {
                    this.paintMask |= bits & this.mounted;
                    this.arm();
                }
            }
        });
    }

    disarm(): void {
        if (this.clock === null) {
            return;
        }
        const { handle } = this.clock;
        this.clock = null;
        this.cancelFrameFn(handle);
    }
}
