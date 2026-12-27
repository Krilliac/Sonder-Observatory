/**
 * Chunked, cooperative recording loader for large files.
 *
 * `loadRecordingChunked` produces exactly the same result as
 * `loadRecording` (src/recording/sobs.ts), including rejected-line numbers
 * and manifest handling, but parses the text in slices and yields to the
 * event loop between them so the UI keeps painting (and can show progress or
 * cancel). Slice size adapts toward `sliceBudgetMs` of work per slice.
 *
 * It reuses the existing ingest code (`parseNdjson`, `loadRecording`) per
 * slice instead of changing it. Moving parsing into a Worker is a possible
 * follow-up; see docs/integration/perf.md.
 */
import { parseNdjson, type RejectedLine } from "../recording/ndjson";
import {
    loadRecording,
    RECORDING_FORMAT,
    validateRecordingManifest,
    type LoadedRecording,
    type RecordingManifest,
} from "../recording/sobs";
import type { ObservatoryEvent } from "../protocol/events";
import { estimateRejectedLineBytes } from "../protocol/size";
import {
    describeRecordingTruncation,
    MAX_RECORDING_BYTES,
    MAX_RECORDING_EVENTS,
    MAX_RECORDING_HEAP_BYTES,
    MAX_RECORDING_LINE_CHARS,
    MAX_REJECTED_KEPT,
    recordingTooLarge,
    type RecordingTruncation,
} from "../recording/limits";

export interface LoadProgress {
    bytesDone: number;
    totalBytes: number;
    events: number;
    rejected: number;
}

export interface ChunkedLoadOptions {
    /** Target main-thread work per slice (ms). Default 8. */
    sliceBudgetMs?: number;
    /** Initial slice size in UTF-16 code units. Default 256 KiB. */
    initialChunkChars?: number;
    /** Fixed slice size (disables adaptation); mainly for tests. */
    chunkChars?: number;
    onProgress?: (progress: LoadProgress) => void;
    signal?: AbortSignal;
    /** How to give the event loop a turn between slices. */
    yieldToEventLoop?: () => Promise<void>;
    /** Clock (ms); injectable for tests. */
    now?: () => number;
    /** Streams only: total size limit in bytes. Default MAX_RECORDING_BYTES. */
    maxBytes?: number;
    /** Longest line kept, in UTF-16 code units. Default MAX_RECORDING_LINE_CHARS. */
    maxLineChars?: number;
    /** Maximum events retained before stopping cleanly with a partial result. Default MAX_RECORDING_EVENTS. */
    maxEvents?: number;
    /** Estimated JS heap byte ceiling before stopping cleanly with a partial result. Default MAX_RECORDING_HEAP_BYTES. */
    maxHeapBytes?: number;
    /** Most rejected-line diagnostic entries kept in `rejected`. Default MAX_REJECTED_KEPT. */
    maxRejected?: number;
}

export { MAX_RECORDING_BYTES, MAX_RECORDING_EVENTS, MAX_RECORDING_HEAP_BYTES, MAX_RECORDING_LINE_CHARS, type RecordingTruncation };

/** Below this size the plain synchronous loader is used. */
export const CHUNKED_LOAD_THRESHOLD_CHARS = 2 * 1024 * 1024;

const MIN_CHUNK = 16 * 1024;
const MAX_CHUNK = 16 * 1024 * 1024;

/**
 * Yields a macrotask. MessageChannel avoids the ~4 ms clamp browsers apply to
 * nested setTimeout(0); `scheduler.yield()` is used where available.
 */
export function yieldToEventLoop(): Promise<void> {
    const sched = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
    if (sched && typeof sched.yield === "function") {
        return sched.yield();
    }
    if (typeof MessageChannel !== "undefined") {
        return new Promise((resolve) => {
            const ch = new MessageChannel();
            ch.port1.onmessage = () => {
                ch.port1.close();
                resolve();
            };
            ch.port2.postMessage(null);
        });
    }
    return new Promise((resolve) => setTimeout(resolve, 0));
}

function isManifestRecord(value: Record<string, unknown>): boolean {
    return value.format === RECORDING_FORMAT;
}

function abortError(): Error {
    const error = new Error("recording load aborted");
    error.name = "AbortError";
    return error;
}

/** Accumulates parse results across slices that each end on a line boundary. */
class SliceParser {
    readonly events: ObservatoryEvent[] = [];
    private readonly rejected: RejectedLine[] = [];
    private manifest: RecordingManifest | null = null;
    private sawManifest = false;
    private readonly maxEvents: number;
    private readonly maxHeapBytes: number;
    private readonly maxLineChars: number;
    private readonly maxRejected: number;
    private totalRejected = 0;
    private estimatedBytes = 0;
    private truncated: RecordingTruncation | null = null;
    private lineOffset = 0;

    constructor(options: {
        maxEvents: number;
        maxHeapBytes: number;
        maxLineChars: number;
        maxRejected: number;
    }) {
        this.maxEvents = options.maxEvents;
        this.maxHeapBytes = options.maxHeapBytes;
        this.maxLineChars = options.maxLineChars;
        this.maxRejected = Number.isFinite(options.maxRejected)
            ? Math.max(0, Math.floor(options.maxRejected))
            : Number.POSITIVE_INFINITY;
    }

    get isTruncated(): boolean {
        return this.truncated !== null;
    }

    get remainingItemBudget(): number {
        return Math.max(0, this.maxEvents - (this.events.length + this.totalRejected));
    }

    get remainingHeapBudget(): number {
        return Math.max(0, this.maxHeapBytes - this.estimatedBytes);
    }

    /** `slice` must contain whole lines (it may omit the final newline only at end of input). */
    push(slice: string): void {
        if (this.truncated !== null) {
            return;
        }
        const parsed = parseNdjson(slice, {
            isRecord: isManifestRecord,
            maxLineChars: this.maxLineChars,
            maxEvents: this.maxEvents,
            maxHeapBytes: this.maxHeapBytes,
            maxRejected: this.maxRejected,
            initialEvents: this.events.length,
            initialBytes: this.estimatedBytes,
            initialRejected: this.totalRejected,
            lineOffset: this.lineOffset,
            hasRecord: this.sawManifest,
        });
        for (const e of parsed.events) {
            this.events.push(e);
        }
        this.estimatedBytes += parsed.estimatedBytes ?? 0;
        for (const r of parsed.rejected) {
            this.rejected.push(r);
        }
        this.totalRejected += parsed.rejectedCount;
        if (parsed.records.length > 0 && !this.sawManifest) {
            this.sawManifest = true;
            const rawManifest = parsed.records[0]!;
            const checked = validateRecordingManifest(rawManifest.value);
            if (checked.ok) {
                this.manifest = checked.manifest;
            } else {
                this.totalRejected += 1;
                if (this.rejected.length < this.maxRejected) {
                    const entry: RejectedLine = {
                        line: rawManifest.line,
                        reason: checked.reason,
                        raw: "",
                    };
                    if (rawManifest.line === 1) {
                        this.rejected.unshift(entry);
                    } else {
                        this.rejected.push(entry);
                    }
                }
            }
        }
        if (parsed.truncated) {
            this.truncated = parsed.truncated;
        }
        let newlines = 0;
        for (let i = slice.indexOf("\n"); i >= 0; i = slice.indexOf("\n", i + 1)) {
            newlines += 1;
        }
        this.lineOffset += newlines;
    }

    get rejectedCount(): number {
        return this.totalRejected;
    }

    /** Rejects the next line without parsing it (it was dropped unread). */
    rejectLine(reason: string): void {
        if (this.truncated !== null) {
            return;
        }
        if (this.totalRejected >= this.maxEvents) {
            this.truncated = describeRecordingTruncation(
                "event-limit",
                this.maxEvents,
                this.events.length,
                this.estimatedBytes,
                true,
            );
            return;
        }
        const line = this.lineOffset + 1;
        if (this.totalRejected < this.maxRejected) {
            const entry: RejectedLine = { line, reason, raw: "" };
            if (Number.isFinite(this.maxEvents) || Number.isFinite(this.maxHeapBytes)) {
                const rejBytes = estimateRejectedLineBytes(entry);
                if (this.estimatedBytes + rejBytes > this.maxHeapBytes) {
                    this.truncated = describeRecordingTruncation(
                        "heap-budget",
                        this.maxHeapBytes,
                        this.events.length,
                        this.estimatedBytes,
                    );
                    return;
                }
                this.estimatedBytes += rejBytes;
            }
            this.rejected.push(entry);
        }
        this.lineOffset = line;
        this.totalRejected += 1;
    }

    /** Same manifest rules as loadRecording: one manifest, only on line 1. */
    finish(): LoadedRecording {
        return {
            manifest: this.manifest,
            events: this.events,
            rejected: this.rejected,
            rejectedTotal: this.totalRejected,
            rejectedOmitted: Math.max(0, this.totalRejected - this.rejected.length),
            ...(this.truncated ? { truncated: this.truncated } : {}),
        };
    }
}

/** Parses `text` in adaptive time slices, yielding between them. */
async function parseSlices(
    text: string,
    parser: SliceParser,
    options: ChunkedLoadOptions,
    state: { chunk: number },
    progress: (done: number) => void,
): Promise<void> {
    const now = options.now ?? (() => performance.now());
    const pause = options.yieldToEventLoop ?? yieldToEventLoop;
    const budget = Math.max(1, options.sliceBudgetMs ?? 8);
    const total = text.length;
    let pos = 0;
    while (pos < total && !parser.isTruncated) {
        if (options.signal?.aborted) {
            throw abortError();
        }
        const started = now();
        let end = Math.min(total, pos + Math.max(1, state.chunk));
        if (end < total) {
            const nl = text.indexOf("\n", end - 1);
            end = nl < 0 ? total : nl + 1;
        }
        parser.push(text.slice(pos, end));
        const sliceLen = end - pos;
        pos = end;
        progress(pos);
        if (parser.isTruncated) {
            break;
        }
        if (options.chunkChars === undefined) {
            const elapsed = Math.max(0.1, now() - started);
            if (!(end === total && sliceLen < state.chunk && elapsed <= budget)) {
                const factor = Math.min(2, Math.max(0.5, budget / elapsed));
                state.chunk = Math.min(MAX_CHUNK, Math.max(MIN_CHUNK, Math.round(sliceLen * factor)));
            }
        }
        if (pos < total) {
            await pause();
        }
    }
}

export async function loadRecordingChunked(text: string, options: ChunkedLoadOptions = {}): Promise<LoadedRecording> {
    if (text.startsWith("PK")) {
        return loadRecording(text);
    }
    const parser = new SliceParser({
        maxEvents: options.maxEvents ?? MAX_RECORDING_EVENTS,
        maxHeapBytes: options.maxHeapBytes ?? MAX_RECORDING_HEAP_BYTES,
        maxLineChars: options.maxLineChars ?? MAX_RECORDING_LINE_CHARS,
        maxRejected: options.maxRejected ?? MAX_REJECTED_KEPT,
    });
    const state = { chunk: options.chunkChars ?? options.initialChunkChars ?? 256 * 1024 };
    await parseSlices(text, parser, options, state, (done) =>
        options.onProgress?.({ bytesDone: done, totalBytes: text.length, events: parser.events.length, rejected: parser.rejectedCount }),
    );
    return parser.finish();
}

/**
 * Streams a recording from bytes (for example `File.stream()`), so files
 * larger than the engine's maximum string length (about 512 MiB of text in
 * V8, roughly 1M events of this protocol) can still be opened. Results match
 * `loadRecording` on the decoded text. `totalBytes` enables percentages.
 */
export async function loadRecordingStream(
    stream: ReadableStream<Uint8Array>,
    options: ChunkedLoadOptions & { totalBytes?: number } = {},
): Promise<LoadedRecording> {
    const now = options.now ?? (() => performance.now());
    const pause = options.yieldToEventLoop ?? yieldToEventLoop;
    const budget = Math.max(1, options.sliceBudgetMs ?? 8);
    const reader = stream.getReader();
    const decoder = new TextDecoder("utf-8");
    const maxBytes = options.maxBytes ?? MAX_RECORDING_BYTES;
    const maxLine = options.maxLineChars ?? MAX_RECORDING_LINE_CHARS;
    const parser = new SliceParser({
        maxEvents: options.maxEvents ?? MAX_RECORDING_EVENTS,
        maxHeapBytes: options.maxHeapBytes ?? MAX_RECORDING_HEAP_BYTES,
        maxLineChars: maxLine,
        maxRejected: options.maxRejected ?? MAX_REJECTED_KEPT,
    });
    const state = { chunk: options.chunkChars ?? options.initialChunkChars ?? 256 * 1024 };
    const totalBytes = options.totalBytes ?? 0;
    const lineTooLong = `line exceeds the ${maxLine}-character limit; not parsed`;
    let bytesRead = 0;
    let sliceStarted = now();
    let reportedProgress = false;
    let lastReportedBytes = -1;
    let lastReportedEvents = -1;
    let lastReportedRejected = -1;
    const reportProgress = (): void => {
        if (
            reportedProgress &&
            lastReportedBytes === bytesRead &&
            lastReportedEvents === parser.events.length &&
            lastReportedRejected === parser.rejectedCount
        ) {
            return;
        }
        reportedProgress = true;
        lastReportedBytes = bytesRead;
        lastReportedEvents = parser.events.length;
        lastReportedRejected = parser.rejectedCount;
        options.onProgress?.({
            bytesDone: bytesRead,
            totalBytes,
            events: parser.events.length,
            rejected: parser.rejectedCount,
        });
    };
    const streamSliceOptions: ChunkedLoadOptions = {
        ...options,
        yieldToEventLoop: async () => {
            reportProgress();
            await pause();
            sliceStarted = now();
        },
    };
    const customClock = options.now !== undefined;
    const rawCap = Math.min(16 * 1024, Math.max(64, maxLine));
    const rawBuf = new Uint8Array(rawCap);
    let rawLen = 0;
    let rawNewlines = 0;
    /** Pieces of the unterminated last line (no newline in any of them). */
    let carry: string[] = [];
    let carryChars = 0;
    /** Completed newline-terminated segments buffered until `state.chunk`, slice budget, budget ceiling, or EOF. */
    let ready: string[] = [];
    let readyChars = 0;
    let readyNewlines = 0;
    let lastClockBytes = 0;
    /** Dropping an overlong line up to its newline. */
    let skipping = false;
    let head = "";
    let first = true;
    const countNewlines = (str: string): number => {
        let count = 0;
        for (let idx = str.indexOf("\n"); idx >= 0; idx = str.indexOf("\n", idx + 1)) {
            count += 1;
        }
        return count;
    };
    const flushReady = async (): Promise<void> => {
        if (readyChars === 0) {
            return;
        }
        const batch = ready.length === 1 ? ready[0]! : ready.join("");
        ready = [];
        readyChars = 0;
        readyNewlines = 0;
        await parseSlices(batch, parser, streamSliceOptions, state, () => {
            if (!reportedProgress) {
                reportProgress();
            }
        });
    };
    const processPiece = async (incoming: string): Promise<boolean> => {
        let piece = incoming;
        if (skipping) {
            const nl = piece.indexOf("\n");
            if (nl >= 0) {
                skipping = false;
                await flushReady();
                if (parser.isTruncated) {
                    if (bytesRead > 0) {
                        reportProgress();
                    }
                    await reader.cancel().catch(() => undefined);
                    return false;
                }
                parser.rejectLine(lineTooLong);
                if (parser.isTruncated) {
                    await reader.cancel().catch(() => undefined);
                    return false;
                }
                piece = piece.slice(nl + 1);
            } else {
                piece = "";
            }
        }
        // Only the new piece is searched for a newline: a long line is never rescanned.
        const cut = skipping ? -1 : piece.lastIndexOf("\n");
        if (cut >= 0) {
            const firstNl = piece.indexOf("\n");
            if (carryChars + firstNl > maxLine) {
                // Flush any earlier buffered lines first so lineOffset matches the overlong line's 1-based line number.
                await flushReady();
                if (parser.isTruncated) {
                    if (bytesRead > 0) {
                        reportProgress();
                    }
                    await reader.cancel().catch(() => undefined);
                    return false;
                }
                // The line that spans reads ends here, over the limit.
                parser.rejectLine(lineTooLong);
                if (parser.isTruncated) {
                    await reader.cancel().catch(() => undefined);
                    return false;
                }
                const rest = piece.slice(firstNl + 1, cut + 1);
                if (rest.length > 0) {
                    ready.push(rest);
                    readyChars += rest.length;
                    readyNewlines += countNewlines(rest);
                }
            } else if (carryChars > 0) {
                const seg = piece.slice(0, cut + 1);
                carry.push(seg);
                const joined = carry.join("");
                ready.push(joined);
                readyChars += joined.length;
                readyNewlines += countNewlines(seg);
            } else {
                const seg = piece.slice(0, cut + 1);
                ready.push(seg);
                readyChars += seg.length;
                readyNewlines += countNewlines(seg);
            }
            const tail = piece.slice(cut + 1);
            carry = tail.length > 0 ? [tail] : [];
            carryChars = tail.length;
        } else if (piece.length > 0) {
            carry.push(piece);
            carryChars += piece.length;
        }
        if (carryChars > maxLine) {
            // The unterminated line is already too long: drop it unread.
            carry = [];
            carryChars = 0;
            skipping = true;
        }
        return true;
    };
    const flushRaw = async (): Promise<boolean> => {
        if (rawLen === 0) {
            return true;
        }
        const decoded = decoder.decode(rawBuf.subarray(0, rawLen), { stream: true });
        rawLen = 0;
        rawNewlines = 0;
        return decoded.length > 0 ? processPiece(decoded) : true;
    };
    const nearTruncationBudget = (): boolean => {
        const pendingLines = rawNewlines + readyNewlines;
        if (pendingLines === 0) {
            return false;
        }
        if (pendingLines > parser.remainingItemBudget) {
            return true;
        }
        return (rawLen + readyChars) * 8 + pendingLines * 256 >= parser.remainingHeapBudget;
    };
    if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
        throw recordingTooLarge(maxBytes);
    }
    try {
        for (;;) {
            if (options.signal?.aborted) {
                throw abortError();
            }
            const { done, value } = await reader.read();
            if (!done) {
                bytesRead += value.byteLength;
                if (bytesRead > maxBytes) {
                    await reader.cancel().catch(() => undefined);
                    throw recordingTooLarge(maxBytes);
                }
            }
            if (first) {
                // The ZIP check needs the first two characters.
                let piece = done ? decoder.decode() : decoder.decode(value, { stream: true });
                head += piece;
                if (head.length < 2 && !done) {
                    continue;
                }
                first = false;
                piece = head;
                head = "";
                if (piece.startsWith("PK")) {
                    await reader.cancel();
                    return loadRecording("PK");
                }
                if (piece.length > 0 && !(await processPiece(piece))) {
                    break;
                }
            } else if (!done) {
                const vLen = value.byteLength;
                if (vLen >= rawCap) {
                    if (!(await flushRaw())) {
                        break;
                    }
                    const piece = decoder.decode(value, { stream: true });
                    if (piece.length > 0 && !(await processPiece(piece))) {
                        break;
                    }
                } else {
                    if (rawLen + vLen > rawCap && !(await flushRaw())) {
                        break;
                    }
                    rawBuf.set(value, rawLen);
                    rawLen += vLen;
                    if (vLen === 1) {
                        if (value[0] === 10) {
                            rawNewlines += 1;
                        }
                    } else {
                        for (let bi = 0; bi < vLen; bi += 1) {
                            if (value[bi] === 10) {
                                rawNewlines += 1;
                            }
                        }
                    }
                    if (rawLen >= rawCap && !(await flushRaw())) {
                        break;
                    }
                }
            } else {
                if (!(await flushRaw())) {
                    break;
                }
                const tailPiece = decoder.decode();
                if (tailPiece.length > 0 && !(await processPiece(tailPiece))) {
                    break;
                }
            }
            if (done) {
                if (skipping) {
                    await flushReady();
                    if (!parser.isTruncated) {
                        parser.rejectLine(lineTooLong);
                    }
                    skipping = false;
                }
                if (carryChars > 0) {
                    const tailText = carry.length === 1 ? carry[0]! : carry.join("");
                    ready.push(tailText);
                    readyChars += tailText.length;
                    readyNewlines += 1;
                    carry = [];
                    carryChars = 0;
                }
                await flushReady();
                if (parser.isTruncated) {
                    if (bytesRead > 0) {
                        reportProgress();
                    }
                    await reader.cancel().catch(() => undefined);
                    break;
                }
                if (bytesRead > 0) {
                    reportProgress();
                }
                break;
            }
            if (readyChars >= state.chunk || nearTruncationBudget()) {
                if (!(await flushRaw())) {
                    break;
                }
                await flushReady();
                if (parser.isTruncated) {
                    if (bytesRead > 0) {
                        reportProgress();
                    }
                    await reader.cancel().catch(() => undefined);
                    break;
                }
            }
            // Stream reads can resolve as microtasks; yield once the slice budget is spent.
            // Default `performance.now` is sampled every >= 4 KiB so 1-byte stream reads avoid 900k timer syscalls.
            if (customClock || bytesRead - lastClockBytes >= 4096) {
                lastClockBytes = bytesRead;
                if (now() - sliceStarted >= budget) {
                    if (!(await flushRaw())) {
                        break;
                    }
                    await flushReady();
                    if (parser.isTruncated) {
                        if (bytesRead > 0) {
                            reportProgress();
                        }
                        await reader.cancel().catch(() => undefined);
                        break;
                    }
                    if (bytesRead > 0) {
                        reportProgress();
                    }
                    await pause();
                    sliceStarted = now();
                }
            }
        }
    } finally {
        reader.releaseLock();
    }
    return parser.finish();
}
