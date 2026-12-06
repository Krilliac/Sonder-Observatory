import { afterEach, describe, expect, it } from "vitest";
import type { XrayModel, XrayView } from "../../src/xray/model";
import { renderXray } from "../../src/xray/panel";
import { layoutModel } from "../../src/xray3d/layout";
import { MIB, tensor, tensorModel } from "./support";

interface FakeElement {
    tagName: string;
    className: string;
    textContent: string;
    style: Record<string, string>;
    attrs: Record<string, string>;
    childrenCount: number;
    setAttribute(k: string, v: string): void;
    append(...nodes: unknown[]): void;
    addEventListener(): void;
    getContext(): null;
}

function installMinimalDocument(): () => void {
    const prev = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = {
        createElement(tag: string): FakeElement {
            return {
                tagName: tag,
                className: "",
                textContent: "",
                style: {},
                attrs: {},
                childrenCount: 0,
                setAttribute(k: string, v: string) {
                    this.attrs[k] = v;
                },
                append(...nodes: unknown[]) {
                    this.childrenCount += nodes.length;
                },
                addEventListener() {},
                getContext() {
                    return null;
                },
            };
        },
    };
    return () => {
        if (prev === undefined) {
            delete (globalThis as { document?: unknown }).document;
        } else {
            (globalThis as { document?: unknown }).document = prev;
        }
    };
}

describe("L06-2C: replace Math.max(...spread) with loops for large layer counts", () => {
    let restoreDoc: (() => void) | null = null;
    afterEach(() => {
        restoreDoc?.();
        restoreDoc = null;
    });

    it("lays out 134,400 distinct tensor layers without throwing RangeError", () => {
        const distinctLayers = 134_400;
        const tensors = [tensor("token_embd.weight", -1, "embd", 16 * MIB)];
        for (let l = 0; l < distinctLayers; l += 1) {
            tensors.push(tensor(`blk.${l}.attn_q.weight`, l, "attn", 8 * MIB));
        }
        tensors.push(tensor("output.weight", -1, "output", 16 * MIB));

        const model = tensorModel(tensors);
        let result: ReturnType<typeof layoutModel> | undefined;
        expect(() => {
            result = layoutModel(model, []);
        }).not.toThrow();
        expect(result!.blocks).toHaveLength(distinctLayers + 2);
        expect(result!.columns.filter((c) => c.kind === "layer")).toHaveLength(distinctLayers);
    });

    it("renders 2D X-ray faultLayers and history strips at 134,400 entries without RangeError", () => {
        restoreDoc = installMinimalDocument();
        const count = 134_400;
        const faultLayers = new Array<number>(count).fill(1);
        faultLayers[42] = 10;
        const history = Array.from({ length: count }, (_, i) => ({
            mono_ns: i * 1000,
            eventId: `ev-${i}`,
            layers: [0.5, 0.75],
        }));
        const model: XrayModel = {
            key: "xr-1|m.gguf",
            instance: "xr-1",
            node: "host",
            model: "m",
            modelFile: "m.gguf",
            mapping: 1,
            siModel: null,
            modelInstanceId: null,
            architecture: "llama",
            layerCount: count,
            layerBucket: 1,
            fileBytes: 1024,
            totalBytes: 1024,
            residentBytes: 512,
            residentRatio: 0.5,
            largePageBytes: 0,
            lockedBytes: 0,
            sharedBytes: 0,
            numa: [],
            groups: [],
            history,
            faultLayers,
            faultsTotal: count + 9,
            faultBytesTotal: 4096,
            unmapped: false,
            latestEventId: "ev-last",
        };
        const view: XrayView = {
            present: true,
            processes: [],
            models: [model],
            changes: [],
            changeEvents: new Map(),
        };
        expect(() => renderXray(view, { select: () => {} })).not.toThrow();
    });
});
