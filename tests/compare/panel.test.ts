import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComparePanel } from "../../src/compare/panel";
import { describeRecordingTruncation, MAX_RECORDING_BYTES } from "../../src/recording/limits";
import { serializeRecording } from "../../src/recording/sobs";
import type { PanelContext } from "../../src/renderer/panels";
import { at } from "../helpers";

type Listener = (ev: { preventDefault(): void }) => void;

class FakeNode {
    parent: FakeElement | null = null;
}

class FakeElement extends FakeNode {
    id = "";
    className = "";
    title = "";
    hidden = false;
    disabled = false;
    checked = false;
    value = "";
    files: File[] | null = null;
    isConnected = true;
    attrs: Record<string, string> = {};
    children: (FakeElement | string)[] = [];
    listeners: Record<string, Listener[]> = {};
    private _text = "";

    constructor(readonly tag: string) {
        super();
    }

    get textContent(): string {
        if (this.children.length === 0) {
            return this._text;
        }
        return this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("");
    }

    set textContent(value: string | null) {
        this._text = value ?? "";
        this.children = [];
    }

    setAttribute(key: string, value: string): void {
        this.attrs[key] = value;
        if (key === "id") {
            this.id = value;
        } else if (key === "hidden") {
            this.hidden = true;
        } else if (key === "value") {
            this.value = value;
        } else if (key === "checked") {
            this.checked = true;
        }
    }

    append(...nodes: (FakeElement | string)[]): void {
        for (const n of nodes) {
            if (n instanceof FakeElement) {
                n.parent = this;
            }
            this.children.push(n);
        }
    }

    replaceChildren(...nodes: (FakeElement | string)[]): void {
        this.children = [];
        this._text = "";
        this.append(...nodes);
    }

    contains(node: FakeElement | null): boolean {
        if (!node) {
            return false;
        }
        if (node === this) {
            return true;
        }
        for (const c of this.children) {
            if (c instanceof FakeElement && c.contains(node)) {
                return true;
            }
        }
        return false;
    }

    addEventListener(type: string, fn: Listener): void {
        (this.listeners[type] ??= []).push(fn);
    }

    fire(type: string): boolean {
        let prevented = false;
        for (const fn of this.listeners[type] ?? []) {
            fn({ preventDefault: () => (prevented = true) });
        }
        return prevented;
    }

    find(pred: (el: FakeElement) => boolean): FakeElement | null {
        if (pred(this)) {
            return this;
        }
        for (const c of this.children) {
            if (c instanceof FakeElement) {
                const found = c.find(pred);
                if (found) {
                    return found;
                }
            }
        }
        return null;
    }
}

const flush = async (ticks = 5) => {
    for (let i = 0; i < ticks; i += 1) {
        await new Promise((r) => setTimeout(r, 0));
    }
};

function makeContext(): PanelContext {
    const events = [
        at(1, "session.started", { run_id: "r1" }),
        at(2, "request.started", { run_id: "r1", request_id: "req1" }),
        at(3, "request.completed", { run_id: "r1", request_id: "req1" }),
        at(4, "session.ended", { run_id: "r1" }),
    ];
    return {
        all: events,
        visible: events,
        selectedId: null,
        select: () => undefined,
        synthetic: false,
    };
}

function sampleRecordingText(): string {
    return serializeRecording([
        at(1, "session.started", { run_id: "r1" }),
        at(2, "request.started", { run_id: "r1", request_id: "req1" }),
        at(3, "request.completed", { run_id: "r1", request_id: "req1" }),
        at(4, "session.ended", { run_id: "r1" }),
    ]);
}

describe("ComparePanel file picker hardening", () => {
    const originalDocument = globalThis.document;

    beforeEach(() => {
        (globalThis as { document: unknown }).document = {
            createElement: (tag: string) => new FakeElement(tag),
        };
    });

    afterEach(() => {
        (globalThis as { document: unknown }).document = originalDocument;
    });

    it("catches File.text() rejections and shows the error on that side without unhandled rejection", async () => {
        const panel = new ComparePanel();
        const root = new FakeElement("div");
        panel.render(root as unknown as HTMLElement, makeContext());

        const input = root.find((el) => el.id === "compare-file-a")!;
        const sideA = root.find((el) => el.attrs["data-side"] === "a")!;
        const errorEl = sideA.find((el) => el.className.includes("compare-error"))!;

        const unreadable = {
            name: "broken.sobs",
            size: 128,
            text: vi.fn().mockRejectedValue(new Error("permission denied")),
            stream: vi.fn(),
        } as unknown as File;

        input.files = [unreadable];
        input.value = "C:\\fakepath\\broken.sobs";
        input.fire("change");
        await flush();

        expect(panel.controller.side("a").error).toMatch(/broken\.sobs.*permission denied/i);
        expect(errorEl.hidden).toBe(false);
        expect(errorEl.textContent).toMatch(/permission denied/i);
        expect(input.value).toBe("");
    });

    it("rejects files larger than the size cap without calling text() or stream()", async () => {
        const panel = new ComparePanel();
        const root = new FakeElement("div");
        panel.render(root as unknown as HTMLElement, makeContext());

        const input = root.find((el) => el.id === "compare-file-a")!;
        const sideA = root.find((el) => el.attrs["data-side"] === "a")!;
        const errorEl = sideA.find((el) => el.className.includes("compare-error"))!;

        const huge = {
            name: "huge.sobs",
            size: MAX_RECORDING_BYTES + 1,
            text: vi.fn(),
            stream: vi.fn(),
        } as unknown as File;

        input.files = [huge];
        input.value = "huge.sobs";
        input.fire("change");
        await flush();

        expect(huge.text).not.toHaveBeenCalled();
        expect(huge.stream).not.toHaveBeenCalled();
        expect(panel.controller.side("a").error).toMatch(/huge\.sobs.*limit/i);
        expect(errorEl.hidden).toBe(false);
        expect(input.value).toBe("");
    });

    it("streams files at or above the chunked threshold via file.stream() instead of file.text()", async () => {
        const text = sampleRecordingText();
        const bytes = new TextEncoder().encode(text);
        const panel = new ComparePanel({ chunkedThresholdBytes: 64 });
        const root = new FakeElement("div");
        panel.render(root as unknown as HTMLElement, makeContext());

        const input = root.find((el) => el.id === "compare-file-a")!;
        const streamedFile = {
            name: "large.sobs",
            size: bytes.byteLength,
            text: vi.fn().mockRejectedValue(new Error("should not call text()")),
            stream: vi.fn(() =>
                new ReadableStream<Uint8Array>({
                    start(controller) {
                        controller.enqueue(bytes);
                        controller.close();
                    },
                }),
            ),
        } as unknown as File;

        input.files = [streamedFile];
        input.fire("change");
        await flush();

        expect(streamedFile.text).not.toHaveBeenCalled();
        expect(streamedFile.stream).toHaveBeenCalledTimes(1);
        expect(panel.controller.side("a").kind).toBe("recording");
        expect(panel.controller.side("a").events).toBe(4);
        expect(panel.controller.side("a").error).toBeNull();
    });

    it("surfaces truncation warnings and rejected line counts in the side UI", () => {
        const panel = new ComparePanel();
        const root = new FakeElement("div");
        panel.render(root as unknown as HTMLElement, makeContext());

        const trunc = describeRecordingTruncation("event-limit", 500_000, 4, 1024);
        panel.controller.setRecording("a", [at(1, "session.started"), at(2, "session.ended")], "partial.sobs", 3, trunc);
        panel.render(root as unknown as HTMLElement, makeContext());

        const sideA = root.find((el) => el.attrs["data-side"] === "a")!;
        const sourceEl = sideA.find((el) => el.className.includes("compare-source"))!;
        const warningEl = sideA.find((el) => el.className.includes("compare-warning"))!;

        expect(sourceEl.textContent).toContain("3 rejected");
        expect(sourceEl.textContent).toContain("truncated");
        expect(warningEl).not.toBeNull();
        expect(warningEl.hidden).toBe(false);
        expect(warningEl.textContent).toContain("Partial recording loaded");
    });

    it("uses native open in desktop mode when the Open recording label is clicked", async () => {
        const openNative = vi.fn().mockResolvedValue({ text: sampleRecordingText(), label: "native.sobs" });
        const panel = new ComparePanel({ isDesktop: () => true, openNative });
        const root = new FakeElement("div");
        panel.render(root as unknown as HTMLElement, makeContext());

        const label = root.find((el) => el.tag === "label" && el.attrs["for"] === "compare-file-a")!;
        const prevented = label.fire("click");
        await flush();

        expect(prevented).toBe(true);
        expect(openNative).toHaveBeenCalledTimes(1);
        expect(panel.controller.side("a").label).toBe("native.sobs");
        expect(panel.controller.side("a").events).toBe(4);
    });
});
