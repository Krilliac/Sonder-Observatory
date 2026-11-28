import { describe, expect, it, vi } from "vitest";
import { RecordingLoader, type RecordingLoaderHooks } from "../../src/renderer/recordingLoader";

function trackedStream(): { stream: ReadableStream<Uint8Array>; cancelled: () => boolean } {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
        cancel() {
            cancelled = true;
        },
    });
    return { stream, cancelled: () => cancelled };
}

function hooks(afterLiveStopped: RecordingLoaderHooks["afterLiveStopped"]): RecordingLoaderHooks {
    return { afterLiveStopped, onLoaded: vi.fn(), onNotice: vi.fn(), onRender: vi.fn() };
}

describe("RecordingLoader.openStreamAfterLive", () => {
    it("cancels the stream when the replace confirmation does not proceed (Cancel or a dialog already open)", async () => {
        const { stream, cancelled } = trackedStream();
        const loader = new RecordingLoader(hooks((_load, declined) => declined?.()));
        loader.openStreamAfterLive(stream, "big.sobs");
        await Promise.resolve();
        expect(cancelled()).toBe(true);
        expect(loader.loading).toBeNull();
    });

    it("does not cancel the stream while the confirmation is still pending", () => {
        const { stream, cancelled } = trackedStream();
        const loader = new RecordingLoader(hooks(() => undefined));
        loader.openStreamAfterLive(stream, "big.sobs");
        expect(cancelled()).toBe(false);
    });
});
