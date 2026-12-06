import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { compareAnalyses } from "../../src/compare/compare";
import { ComparePanel, MAX_ROWS, renderComparison } from "../../src/compare/panel";
import { analyzeSession } from "../../src/compare/summary";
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

    /** Metric cells inside aligned-row elements only (the totals table also carries data-metric cells). */
    function collectMetricCells(nodes: readonly unknown[], metric: string, out: FakeElement[] = [], inRow = false): FakeElement[] {
        for (const n of nodes) {
            if (n instanceof FakeElement) {
                const row = inRow || n.attrs["data-status"] !== undefined;
                if (row && n.attrs["data-metric"] === metric) {
                    out.push(n);
                }
                collectMetricCells(n.children, metric, out, row);
            }
        }
        return out;
    }

    function completed(i: number, extra: Record<string, unknown>) {
        return at(i + 1, "request.completed", {
            event_id: `cmp_col_${i}`,
            sequence: i,
            run_id: "r1",
            request_id: `req_${i}`,
            attributes: { kind: "embed", total_ms: 10, ttft_ms: 5, ...extra },
        });
    }

    it("hides a ROW_METRICS column that is null in every row, and shows one populated only beyond MAX_ROWS", () => {
        const count = MAX_ROWS + 5;
        const none = Array.from({ length: count }, (_, i) => completed(i, {}));
        const a0 = analyzeSession(none);
        const noneDom = renderComparison(compareAnalyses(a0, analyzeSession(none), "request"));
        expect(collectMetricCells(noneDom, "ttftMs").length).toBeGreaterThan(0);
        expect(collectMetricCells(noneDom, "costUsd")).toEqual([]);

        const tailOnly = Array.from({ length: count }, (_, i) => completed(i, i === count - 1 ? { cost_usd: 0.5 } : {}));
        const t = analyzeSession(tailOnly);
        const tailDom = renderComparison(compareAnalyses(t, analyzeSession(tailOnly), "request"));
        expect(collectMetricCells(tailDom, "costUsd").length).toBeGreaterThan(0);
    });

    it("does not materialize MetricDelta objects for aligned rows beyond MAX_ROWS during render, while keeping them accessible on demand", () => {
        const count = MAX_ROWS + 50;
        const events = Array.from({ length: count }, (_, i) =>
            at(i + 1, "request.completed", {
                event_id: `cmp_lazy_${i}`,
                sequence: i,
                run_id: "r1",
                request_id: `req_${i}`,
                attributes: {
                    kind: "embed",
                    total_ms: 10,
                    ttft_ms: 5,
                    decode_tokens_per_s: 20,
                    prompt_tokens: 8,
                    completion_tokens: 4,
                    cost_usd: 0.01,
                },
            }),
        );
        // Seed one cache hit on req_0 so every ROW_METRICS column is non-null at index 0.
        events.unshift(at(0, "kv.reused", { event_id: "cmp_lazy_hit", sequence: count, run_id: "r1", request_id: "req_0" }));
        const a = analyzeSession(events);
        const b = analyzeSession(events);
        expect(a.groups.request.units).toHaveLength(count);

        const tailUnit = a.groups.request.units[count - 1]!;
        let tailReads = 0;
        const origTtft = tailUnit.ttftMs;
        Object.defineProperty(tailUnit, "ttftMs", {
            configurable: true,
            enumerable: true,
            get() {
                tailReads += 1;
                return origTtft;
            },
        });

        const comparison = compareAnalyses(a, b, "request");
        const dom = renderComparison(comparison);
        expect(dom.length).toBeGreaterThan(0);
        expect(comparison.rows).toHaveLength(count);
        // Unrendered tail rows (index >= MAX_ROWS) were not eagerly materialized into 13 MetricDelta objects each.
        expect(tailReads).toBe(0);

        // Accessing a tail row's deltas on demand still computes and memoizes its exact MetricDelta[].
        const tailDeltas = comparison.rows[count - 1]!.deltas;
        expect(tailReads).toBe(1);
        expect(tailDeltas.find((d) => d.key === "ttftMs")?.verdict).toBe("same");
        expect(comparison.rows[count - 1]!.deltas).toBe(tailDeltas);
        expect(tailReads).toBe(1);
    });
});
