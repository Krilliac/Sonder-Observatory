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

export const DIRTY_SUBSYSTEM_LABELS: ReadonlyArray<readonly [number, string]> = [
    [DIRTY_OVERVIEW_CARDS, "overview"],
    [DIRTY_EVENT_TABLE, "events"],
    [DIRTY_GPU_MEMORY, "gpu-memory"],
    [DIRTY_XRAY_3D, "xray-3d"],
    [DIRTY_INFERENCE_3D, "inference-3d"],
    [DIRTY_INSPECTOR_LIFECYCLE, "inspector"],
    [DIRTY_SEQ_GAP_CHROME, "seq-gap"],
];

/** Decodes only exported subsystem bits from a `currentPaintMask` snapshot into stable panel labels. */
export function decodeDirtyPaintMask(mask: number): string[] {
    const labels: string[] = [];
    const safeMask = mask & DIRTY_ALL;
    for (const [bit, label] of DIRTY_SUBSYSTEM_LABELS) {
        if ((safeMask & bit) !== 0) {
            labels.push(label);
        }
    }
    return labels;
}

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
    /** Number of arrival units rejected by the sink (e.g. duplicate event IDs). */
    rejected?: number;
    /** Number of arrival units from `batch` committed before returning. Defaults to `batch.length`. */
    applied?: number;
}

/**
 * Error thrown by an `append` callback after partially committing the leading
 * `applied` arrival units of a batch. Only `batch.slice(applied)` remains
 * unapplied and will be preserved for retry, preventing duplicate appends.
 */
export class PartialCommitError extends Error {
    readonly applied: number;
    readonly cause: unknown;
    readonly dropped: number;
    readonly rejected: number;

    constructor(applied: number, cause: unknown, dropped = 0, rejected = 0) {
        const message = cause instanceof Error ? cause.message : String(cause);
        super(`partial frame commit failed after ${applied} event(s): ${message}`);
        this.name = "PartialCommitError";
        this.applied = Number.isInteger(applied) && applied >= 0 ? applied : 0;
        this.cause = cause;
        this.dropped = Number.isFinite(dropped) && dropped > 0 ? Math.floor(dropped) : 0;
        this.rejected = Number.isFinite(rejected) && rejected > 0 ? Math.floor(rejected) : 0;
    }
}

function readAppliedPrefix(error: unknown, batchLength: number): number {
    if (error instanceof PartialCommitError) {
        return Math.min(batchLength, Math.max(0, error.applied));
    }
    if (typeof error === "object" && error !== null && "applied" in error) {
        const value = (error as { applied: unknown }).applied;
        if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= batchLength) {
            return value;
        }
    }
    return 0;
}

function readDroppedCount(error: unknown): number {
    if (error instanceof PartialCommitError) {
        return error.dropped;
    }
    if (typeof error === "object" && error !== null && "dropped" in error) {
        const value = (error as { dropped: unknown }).dropped;
        if (typeof value === "number" && Number.isFinite(value) && value > 0) {
            return Math.floor(value);
        }
    }
    return 0;
}

function readRejectedCount(error: unknown): number {
    if (error instanceof PartialCommitError) {
        return error.rejected;
    }
    if (typeof error === "object" && error !== null && "rejected" in error) {
        const value = (error as { rejected: unknown }).rejected;
        if (typeof value === "number" && Number.isFinite(value) && value > 0) {
            return Math.floor(value);
        }
    }
    return 0;
}

const DEFAULT_MAX_AUTO_RETRIES = 3;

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
    /** Optional error reporter invoked when `append` throws before or during a commit. */
    onCommitError?(error: unknown, applied: number, remaining: number, attempt: number): void;
    /** Optional error reporter invoked when a mounted panel paint callback throws. */
    onPaintError?(bit: number, error: unknown, attempt: number): void;
    /** Maximum automatic animation-frame retries for a failing commit before pausing auto-arm. Default 3. */
    maxCommitRetries?: number;
    /** Maximum automatic animation-frame retries for a failing panel paint before pausing auto-arm. Default 3. */
    maxPaintRetries?: number;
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
    private readonly onCommitErrorFn: AdaptiveLiveFrameCoalescerOptions["onCommitError"];
    private readonly onPaintErrorFn: AdaptiveLiveFrameCoalescerOptions["onPaintError"];
    private readonly maxBatch: number;
    private readonly maxPendingBytes: number;
    private readonly maxCommitRetries: number;
    private readonly maxPaintRetries: number;

    private pending: ObservatoryEvent[] = [];
    private readonly pendingIds = new Set<string>();
    private pendingBytes = 0;
    private pendingMask = 0;
    private paintMask = 0;
    private pausedPaintMask = 0;
    private readonly paintFailures = new Map<number, number>();
    private commitFailures = 0;
    private commitPaused = false;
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
        this.onCommitErrorFn = options.onCommitError;
        this.onPaintErrorFn = options.onPaintError;
        this.maxBatch = maxBatch;
        this.maxPendingBytes = maxPendingBytes;
        this.maxCommitRetries =
            typeof options.maxCommitRetries === "number" && Number.isSafeInteger(options.maxCommitRetries) && options.maxCommitRetries >= 1
                ? options.maxCommitRetries
                : DEFAULT_MAX_AUTO_RETRIES;
        this.maxPaintRetries =
            typeof options.maxPaintRetries === "number" && Number.isSafeInteger(options.maxPaintRetries) && options.maxPaintRetries >= 1
                ? options.maxPaintRetries
                : DEFAULT_MAX_AUTO_RETRIES;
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
        this.paintFailures.delete(bit);
        this.pausedPaintMask &= ~bit;
        this.invalidate(bit);
    }

    unmount(bit: number): void {
        this.panels.delete(bit);
        this.mounted &= ~bit;
        this.paintMask &= ~bit;
        this.pausedPaintMask &= ~bit;
        this.paintFailures.delete(bit);
    }

    invalidate(mask: number): void {
        const effective = mask & this.mounted;
        if (effective !== 0) {
            this.pausedPaintMask &= ~effective;
            let bits = effective;
            while (bits !== 0) {
                const bit = bits & -bits;
                bits &= bits - 1;
                this.paintFailures.delete(bit);
            }
        }
        this.paintMask |= effective;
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
        this.commitPaused = false;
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
        this.commitFailures = 0;
        this.commitPaused = false;
        this.pausedPaintMask = 0;
        this.paintFailures.clear();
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
        try {
            this.commit();
        } finally {
            this.panels.clear();
            this.highSequence.clear();
            this.paintFailures.clear();
            this.pausedPaintMask = 0;
            this.paintMask = 0;
            this.mounted = 0;
        }
    }

    private refreshHighSequence(): void {
        if (this.retainedSequenceHighsFn === null) {
            return;
        }
        const retained = this.retainedSequenceHighsFn();
        for (const ev of this.pending) {
            const key = this.sequenceKeyFn(ev);
            const prev = retained.get(key);
            if (prev === undefined || ev.sequence > prev) {
                retained.set(key, ev.sequence);
            }
        }
        this.highSequence = retained;
    }

    private restorePendingFront(unapplied: readonly ObservatoryEvent[]): void {
        const merged = unapplied.concat(this.pending);
        this.pending = merged;
        this.pendingIds.clear();
        let bytes = 0;
        let mask = 0;
        for (const ev of merged) {
            this.pendingIds.add(ev.event_id);
            bytes += this.eventBytesFn(ev);
            mask |= this.classifyFn(ev);
        }
        this.pendingBytes = bytes;
        this.pendingMask = mask;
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
        let change: FrameCommitResult | void;
        try {
            change = this.appendFn(batch);
        } catch (error) {
            if (gen === this.generation && !this.closed) {
                const applied = readAppliedPrefix(error, batch.length);
                const dropped = readDroppedCount(error);
                const rejected = readRejectedCount(error);
                const unapplied = applied > 0 ? batch.slice(applied) : batch;
                if (applied > 0) {
                    this.batchCount += 1;
                    this.largestBatch = Math.max(this.largestBatch, applied);
                    let appliedMask = 0;
                    for (let i = 0; i < applied; i += 1) {
                        appliedMask |= this.classifyFn(batch[i]!);
                    }
                    this.paintMask |= appliedMask & this.mounted;
                    this.commitFailures = 0;
                }
                this.restorePendingFront(unapplied);
                if (dropped > 0 || rejected > 0) {
                    this.refreshHighSequence();
                }
                this.commitFailures += 1;
                if (this.commitFailures >= this.maxCommitRetries) {
                    this.commitPaused = true;
                }
                this.onCommitErrorFn?.(error, applied, unapplied.length, this.commitFailures);
                this.arm();
            } else if (gen === this.generation) {
                const applied = readAppliedPrefix(error, batch.length);
                this.onCommitErrorFn?.(error, applied, batch.length - applied, this.commitFailures + 1);
            }
            throw error;
        }
        if (gen !== this.generation) {
            return;
        }
        const appliedCount =
            typeof change?.applied === "number" &&
            Number.isInteger(change.applied) &&
            change.applied >= 0 &&
            change.applied <= batch.length
                ? change.applied
                : batch.length;
        if (appliedCount === 0) {
            this.restorePendingFront(batch);
            if ((change?.rejected ?? 0) > 0 && this.retainedSequenceHighsFn !== null) {
                this.refreshHighSequence();
            }
            this.commitFailures += 1;
            if (this.commitFailures >= this.maxCommitRetries) {
                this.commitPaused = true;
            }
            if (!this.closed) {
                this.arm();
            }
            return;
        }
        this.commitFailures = 0;
        this.commitPaused = false;
        if (appliedCount < batch.length) {
            this.restorePendingFront(batch.slice(appliedCount));
        }
        this.batchCount += 1;
        this.largestBatch = Math.max(this.largestBatch, appliedCount);
        if (this.closed) {
            return;
        }
        if (
            ((change?.dropped ?? 0) > 0 || (change?.rejected ?? 0) > 0) &&
            this.retainedSequenceHighsFn !== null
        ) {
            this.refreshHighSequence();
        }
        if (appliedCount === batch.length) {
            this.paintMask |= mask & this.mounted;
        } else if (appliedCount > 0) {
            let appliedMask = 0;
            for (let i = 0; i < appliedCount; i += 1) {
                appliedMask |= this.classifyFn(batch[i]!);
            }
            this.paintMask |= appliedMask & this.mounted;
        }
    }

    arm(): void {
        const runnablePaintMask = this.paintMask & ~this.pausedPaintMask;
        const hasRunnablePending = this.pending.length > 0 && !this.commitPaused;
        if (
            this.closed ||
            !this.visible ||
            this.clock !== null ||
            (!hasRunnablePending && runnablePaintMask === 0)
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
            let bits = this.paintMask & ~this.pausedPaintMask;
            this.paintMask &= this.pausedPaintMask;
            let currentBit = 0;
            try {
                while (bits !== 0 && this.visible && this.generation === gen && !this.closed) {
                    const bit = bits & -bits;
                    bits &= bits - 1;
                    if ((this.mounted & bit) !== 0) {
                        currentBit = bit;
                        this.panels.get(bit)?.(now);
                        this.paintFailures.delete(bit);
                        this.pausedPaintMask &= ~bit;
                        currentBit = 0;
                    }
                }
            } catch (error) {
                if (!this.closed && this.generation === gen && currentBit !== 0) {
                    // Preserve the failed panel's dirty bit with bounded automatic retries.
                    bits |= currentBit;
                    const attempts = (this.paintFailures.get(currentBit) ?? 0) + 1;
                    this.paintFailures.set(currentBit, attempts);
                    if (attempts >= this.maxPaintRetries) {
                        this.pausedPaintMask |= currentBit;
                    }
                    this.onPaintErrorFn?.(currentBit, error, attempts);
                }
                throw error;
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
