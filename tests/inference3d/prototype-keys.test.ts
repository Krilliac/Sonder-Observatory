import { afterEach, describe, expect, it } from "vitest";
import { effectiveLevel, higherLevel } from "../../src/inference3d/capabilities";
import { derivePipeline, stageOfEvent } from "../../src/inference3d/derive";
import { renderCapabilities } from "../../src/inference3d/panelViews";
import { deriveRequestLifecycles, phaseOfRequestEvent } from "../../src/replay/lifecycle";
import { at } from "../helpers";

const producer = {
    name: "sonder-inference",
    node_id: "n1",
    instance_id: "i1",
    version: "test",
    role: "inference",
};

interface FakeNode {
    tagName: string;
    textContent: string;
    children: FakeNode[];
    setAttribute(): void;
    append(...items: (FakeNode | string)[]): void;
    replaceChildren(...items: (FakeNode | string)[]): void;
}

function installMinimalDocument(): () => void {
    const prev = (globalThis as { document?: unknown }).document;
    const makeNode = (tag: string): FakeNode => ({
        tagName: tag,
        textContent: "",
        children: [],
        setAttribute() {},
        append(...items) {
            for (const item of items) {
                if (typeof item === "string") {
                    this.textContent += item;
                } else {
                    this.children.push(item);
                }
            }
        },
        replaceChildren(...items) {
            this.children = [];
            this.textContent = "";
            this.append(...items);
        },
    });
    (globalThis as { document?: unknown }).document = {
        createElement: makeNode,
    };
    return () => {
        if (prev === undefined) {
            delete (globalThis as { document?: unknown }).document;
        } else {
            (globalThis as { document?: unknown }).document = prev;
        }
    };
}

function flattenText(node: FakeNode): string {
    return `${node.textContent}${node.children.map(flattenText).join("")}`;
}

describe("L06-3A & L06-3B: Object.prototype keys in capabilities, derive, and lifecycle", () => {
    let restoreDoc: (() => void) | null = null;
    afterEach(() => {
        restoreDoc?.();
        restoreDoc = null;
    });

    it.each(["constructor", "toString", "__proto__"])(
        "treats unadvertised backend %s and level %s as unknown without throwing or reading prototype functions",
        (protoKey) => {
            expect(higherLevel(null, protoKey)).toBeNull();
            expect(effectiveLevel({ level: null, declaredLevel: protoKey })).toBeNull();

            const events = [
                at(1, "session.created", {
                    producer,
                    sampling: { level: protoKey as never },
                    attributes: { model: "qwen", backend: protoKey, text_capture: "off" },
                }),
            ];

            let model: ReturnType<typeof derivePipeline> | undefined;
            expect(() => {
                model = derivePipeline(events, {
                    declaredLevels: new Map([["i1", protoKey]]),
                });
            }).not.toThrow();

            const cap = model!.capabilities[0]!;
            expect(cap.backends).toEqual([protoKey]);
            expect(cap.level).toBeNull();
            expect(Object.keys(cap.backendCapabilities)).toEqual([]);
            expect(cap.backendCapabilities[protoKey]).toBeUndefined();

            for (const id of ["layers", "operators", "probabilities", "alternatives"] as const) {
                const p = cap.panels.find((x) => x.panel === id)!;
                expect(p.status).toBe("unavailable");
                expect(p.reason).toContain("capabilities are not advertised on this stream");
            }

            restoreDoc = installMinimalDocument();
            const container = (globalThis as unknown as { document: { createElement(t: string): FakeNode } }).document.createElement("div");
            expect(() => renderCapabilities(container as unknown as HTMLElement, model!)).not.toThrow();
            expect(flattenText(container)).toContain("level unknown");
        },
    );

    it.each(["constructor", "toString", "__proto__"])(
        "treats event_type %s as unknown and never stores prototype functions in request state or lifecycle status",
        (protoKey) => {
            const unknownOnly = [
                at(1, protoKey, {
                    producer,
                    request_id: `req-${protoKey}-1`,
                }),
            ];

            expect(stageOfEvent(unknownOnly[0]!, false)).toBeNull();
            expect(phaseOfRequestEvent(unknownOnly[0]!)).toBeNull();

            const standaloneModel = derivePipeline(unknownOnly);
            expect(standaloneModel.requests).toEqual([]);
            expect(deriveRequestLifecycles(unknownOnly)).toEqual([]);

            const afterStart = [
                at(1, "request.started", {
                    producer,
                    request_id: `req-${protoKey}-2`,
                    attributes: { kind: "chat" },
                }),
                at(2, protoKey, {
                    producer,
                    request_id: `req-${protoKey}-2`,
                }),
            ];
            const activeModel = derivePipeline(afterStart);
            expect(activeModel.requests).toHaveLength(1);
            expect(typeof activeModel.requests[0]!.state).toBe("string");
            expect(activeModel.requests[0]!.state).toBe("active");

            const lifecycles = deriveRequestLifecycles(afterStart);
            expect(lifecycles).toHaveLength(1);
            expect(typeof lifecycles[0]!.status).toBe("string");
            expect(lifecycles[0]!.status).toBe("active");
            expect(typeof lifecycles[0]!.phase).toBe("string");
            expect(lifecycles[0]!.phase).toBe("prefill");
        },
    );
});
