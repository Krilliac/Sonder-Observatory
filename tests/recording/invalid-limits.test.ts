import v8 from "node:v8";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { CompareController } from "../../src/compare/controller";
import { parseNdjson } from "../../src/recording/ndjson";
import { buildManifest, loadRecording, RECORDING_FORMAT } from "../../src/recording/sobs";
import { loadRecordingChunked, loadRecordingStream } from "../../src/renderer/chunkedLoad";
import { MAX_LIVE_REJECTED_KEPT, SessionStore } from "../../src/replay/session";

v8.setFlagsFromString("--expose-gc");
const forceGc = vm.runInNewContext("gc") as () => void;

const immediate = () => Promise.resolve();

function byteStream(bytes: Uint8Array, size: number): ReadableStream<Uint8Array> {
    let pos = 0;
    return new ReadableStream<Uint8Array>({
        pull(controller) {
            if (pos >= bytes.length) {
                controller.close();
                return;
            }
            controller.enqueue(bytes.slice(pos, pos + size));
            pos += size;
        },
    });
}

describe("L06-2A: hostile invalid-only and manifest-flooded recordings", () => {
    it("caps kept rejected entries, tracks total/omitted counts, bounds memory, and formats 'N more not shown'", async () => {
        const lineCount = 200_000;
        const text = "x\n".repeat(lineCount);

        forceGc();
        const heapBefore = process.memoryUsage().heapUsed;
        const sync = loadRecording(text);
        forceGc();
        const retainedSyncHeapDelta = process.memoryUsage().heapUsed - heapBefore;

        expect(sync.events).toHaveLength(0);
        expect(sync.rejected).toHaveLength(MAX_LIVE_REJECTED_KEPT);
        expect(sync.rejected[0]!.line).toBe(1);
        expect(sync.rejected[MAX_LIVE_REJECTED_KEPT - 1]!.line).toBe(MAX_LIVE_REJECTED_KEPT);
        expect(sync.rejectedTotal).toBe(lineCount);
        expect(sync.rejectedOmitted).toBe(lineCount - MAX_LIVE_REJECTED_KEPT);
        // 200k retained RejectedLine entries previously cost ~46 MB; capped at 1,000 it stays under a few MB.
        expect(retainedSyncHeapDelta).toBeLessThan(10 * 1024 * 1024);

        const chunked = await loadRecordingChunked(text, { chunkChars: 65_536, yieldToEventLoop: immediate });
        expect(chunked.rejected).toEqual(sync.rejected);
        expect(chunked.rejectedTotal).toBe(lineCount);
        expect(chunked.rejectedOmitted).toBe(lineCount - MAX_LIVE_REJECTED_KEPT);

        const bytes = new TextEncoder().encode(text);
        const streamed = await loadRecordingStream(byteStream(bytes, 32_768), { yieldToEventLoop: immediate });
        expect(streamed.rejected).toEqual(sync.rejected);
        expect(streamed.rejectedTotal).toBe(lineCount);
        expect(streamed.rejectedOmitted).toBe(lineCount - MAX_LIVE_REJECTED_KEPT);

        const store = new SessionStore();
        store.reset("file", "bad.sobs", sync.manifest, sync.truncated ?? null);
        store.append(sync.events);
        store.addRejected(sync.rejected, sync.rejectedTotal);
        expect(store.rejected).toHaveLength(MAX_LIVE_REJECTED_KEPT);
        expect(store.rejectedCount).toBe(lineCount);
        expect(store.rejectedNotice).toContain(
            `${lineCount - MAX_LIVE_REJECTED_KEPT} more not shown`,
        );

        const compare = new CompareController();
        const res = compare.applyLoadedRecording("a", sync, "bad.sobs");
        expect(res.ok).toBe(false);
        expect(res.rejected).toBe(lineCount);
        expect(res.error).toContain(`${lineCount - MAX_LIVE_REJECTED_KEPT} more not shown`);
    });

    it("converts repeated manifest lines past line 1 into bounded counted rejections", async () => {
        const manifestCount = 20_000;
        const line = `${JSON.stringify(buildManifest([]))}\n`;
        const text = line.repeat(manifestCount);

        const parsed = parseNdjson(text, {
            isRecord: (v) => v.format === RECORDING_FORMAT,
        });
        expect(parsed.records).toHaveLength(1);
        expect(parsed.rejected).toHaveLength(MAX_LIVE_REJECTED_KEPT);
        expect(parsed.rejectedCount).toBe(manifestCount - 1);

        const loaded = loadRecording(text);
        expect(loaded.manifest).not.toBeNull();
        expect(loaded.rejected).toHaveLength(MAX_LIVE_REJECTED_KEPT);
        expect(loaded.rejected[0]!.line).toBe(2);
        expect(loaded.rejectedTotal).toBe(manifestCount - 1);

        const chunked = await loadRecordingChunked(text, { chunkChars: 16_384, yieldToEventLoop: immediate });
        expect(chunked.manifest).toEqual(loaded.manifest);
        expect(chunked.rejected).toEqual(loaded.rejected);
        expect(chunked.rejectedTotal).toBe(manifestCount - 1);
    });

    it("enforces event and heap budgets on invalid-only files and streams", async () => {
        const text = "x\n".repeat(50_000);

        const byCount = loadRecording(text, { maxEvents: 5, maxHeapBytes: 100_000 });
        expect(byCount.events).toHaveLength(0);
        expect(byCount.rejected).toHaveLength(5);
        expect(byCount.rejectedTotal).toBe(5);
        expect(byCount.truncated).toMatchObject({ reason: "event-limit", limit: 5, loadedEvents: 0 });

        const byBytes = loadRecording(text, { maxEvents: 50_000, maxHeapBytes: 2048 });
        expect(byBytes.events).toHaveLength(0);
        expect(byBytes.rejected.length).toBeGreaterThan(0);
        expect(byBytes.rejected.length).toBeLessThan(20);
        expect(byBytes.truncated).toMatchObject({ reason: "heap-budget", limit: 2048, loadedEvents: 0 });

        let pulls = 0;
        const endlessInvalid = new ReadableStream<Uint8Array>({
            pull(controller) {
                pulls += 1;
                controller.enqueue(new TextEncoder().encode("x\n"));
            },
        });
        const streamed = await loadRecordingStream(endlessInvalid, {
            maxEvents: 5,
            maxBytes: 100_000,
            yieldToEventLoop: immediate,
        });
        expect(streamed.rejected).toHaveLength(5);
        expect(streamed.truncated).toMatchObject({ reason: "event-limit", limit: 5, loadedEvents: 0 });
        expect(pulls).toBeLessThan(20);
    });
});
