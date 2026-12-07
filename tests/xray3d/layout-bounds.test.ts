import { afterEach, describe, expect, it } from "vitest";
import type { ObservatoryEvent } from "../../src/protocol/events";
import { validateEvent } from "../../src/protocol/validate";
import { layoutModel, orderGroups } from "../../src/xray3d/layout";
import { buildXray3dView } from "../../src/xray3d/model";
import { buildRows, colourScale, memoryNotices } from "../../src/xray3d/readout";
import { shownNotices } from "../../src/xray3d/showAll";
import { TensorTable } from "../../src/xray3d/tensorTable";
import { makeEvent } from "../helpers";
import { MIB, overlappingPairs, tensor, tensorModel } from "./support";

const XRAY_PRODUCER = { name: "sonder-xray", version: "0.2.0", node_id: "host", instance_id: "xr-1", role: "system" };

function makeTensorPartEvents(totalTensors: number, perPart = 30, distinctGroups = true): ObservatoryEvent[] {
    const parts = Math.ceil(totalTensors / perPart);
    const events: ObservatoryEvent[] = [];
    for (let p = 0; p < parts; p += 1) {
        const rows: Record<string, unknown>[] = [];
        const start = p * perPart;
        const end = Math.min(totalTensors, start + perPart);
        for (let i = start; i < end; i += 1) {
            rows.push({
                tensor: `t.${i}`,
                layer: i,
                group: distinctGroups ? `g${i}` : "attn",
                bytes: MIB,
                resident_ratio: 0.5,
            });
        }
        events.push(
            makeEvent({
                event_id: `xr-1-${p}`,
                sequence: p,
                mono_ns: (p + 1) * 1_000_000,
                event_type: "xray.model.tensors",
                producer: XRAY_PRODUCER,
                attributes: {
                    model: "m",
                    model_file: "m.gguf",
                    mapping: 1,
                    table_seq: 1,
                    part: p,
                    parts,
                    tensor_count: totalTensors,
                    tensors: rows,
                },
            }),
        );
    }
    return events;
}

class FakeNode {
    readonly tagName: string;
    className = "";
    textContent = "";
    hidden = false;
    title = "";
    readonly dataset: Record<string, string> = {};
    readonly attrs = new Map<string, string>();
    readonly children: FakeNode[] = [];
    readonly classList = {
        classes: new Set<string>(),
        toggle(name: string, force?: boolean): boolean {
            const add = force ?? !this.classes.has(name);
            if (add) this.classes.add(name);
            else this.classes.delete(name);
            return add;
        },
    };
    scrollWidth = 100;
    clientWidth = 100;

    constructor(tag: string) {
        this.tagName = tag.toUpperCase();
    }

    setAttribute(k: string, v: string): void {
        this.attrs.set(k, v);
        if (k.startsWith("data-")) {
            const camel = k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
            this.dataset[camel] = v;
        }
    }

    removeAttribute(k: string): void {
        this.attrs.delete(k);
    }

    toggleAttribute(k: string, force?: boolean): boolean {
        const on = force ?? !this.attrs.has(k);
        if (on) this.attrs.set(k, "");
        else this.attrs.delete(k);
        return on;
    }

    append(...nodes: (FakeNode | string)[]): void {
        for (const n of nodes) {
            if (n instanceof FakeNode) {
                if (n.tagName === "#FRAGMENT") {
                    this.children.push(...n.children);
                    n.children.length = 0;
                } else {
                    this.children.push(n);
                }
            }
        }
    }

    prepend(...nodes: (FakeNode | string)[]): void {
        const list: FakeNode[] = [];
        for (const n of nodes) {
            if (n instanceof FakeNode) list.push(n);
        }
        this.children.unshift(...list);
    }

    replaceChildren(...nodes: (FakeNode | string)[]): void {
        this.children.length = 0;
        this.append(...nodes);
    }

    addEventListener(): void {}
    contains(): boolean {
        return false;
    }
    querySelector(): null {
        return null;
    }
    focus(): void {}
}

function installFakeDom(): () => void {
    const g = globalThis as { document?: unknown; HTMLElement?: unknown };
    const prevDoc = g.document;
    const prevEl = g.HTMLElement;
    g.HTMLElement = FakeNode;
    g.document = {
        activeElement: null,
        createElement(tag: string): FakeNode {
            return new FakeNode(tag);
        },
        createDocumentFragment(): FakeNode {
            return new FakeNode("#fragment");
        },
    };
    return () => {
        if (prevDoc === undefined) delete g.document;
        else g.document = prevDoc;
        if (prevEl === undefined) delete g.HTMLElement;
        else g.HTMLElement = prevEl;
    };
}

describe("M09-03: 3D Memory layout group cap, sparse O(T) placement, tensor-table caps, and DOM row cap", () => {
    let restoreDom: (() => void) | null = null;
    afterEach(() => {
        restoreDom?.();
        restoreDom = null;
    });

    it("caps distinct unknown groups in orderGroups and layoutModel, folding overflow into 'other'", () => {
        const manyGroups = Array.from({ length: 200 }, (_, i) => `g${i}`);
        const ordered = orderGroups(["attn", ...manyGroups]);
        expect(ordered.length).toBeLessThanOrEqual(32);
        expect(ordered).toContain("attn");
        expect(ordered).toContain("other");

        // 1,200 tensors with distinct layers AND distinct groups (would allocate 1.44M dense arrays without sparse layout + group cap).
        const events = makeTensorPartEvents(1_200, 30, true);
        expect(events.every((e) => validateEvent(e).ok)).toBe(true);
        const view = buildXray3dView(events);
        const model = view.models[0]!;
        expect(model.mode).toBe("tensors");

        const layout = layoutModel(model, []);
        expect(layout.blocks).toHaveLength(1_200);
        expect(layout.rows.length).toBeLessThanOrEqual(32);
        expect(layout.rows.some((r) => r.group === "other")).toBe(true);
        expect(layout.blocks.every((b) => b !== undefined && Number.isFinite(b.x) && Number.isFinite(b.y) && Number.isFinite(b.z))).toBe(true);
        // Spot-check no overlap on a smaller multi-group overflow layout too.
        const smallOverflow = tensorModel(
            Array.from({ length: 80 }, (_, i) => tensor(`t.${i}`, i % 4, `custom_${String(i).padStart(3, "0")}`, MIB)),
        );
        const smallLayout = layoutModel(smallOverflow, []);
        expect(smallLayout.rows.length).toBeLessThanOrEqual(32);
        expect(smallLayout.blocks).toHaveLength(80);
        expect(overlappingPairs(smallLayout.blocks)).toBe(0);
    });

    it("handles tables with no layer tensors and >32 distinct cap groups cleanly without throwing", () => {
        const capOnly = tensorModel(
            Array.from({ length: 60 }, (_, i) => tensor(`cap.${i}`, -1, `cap_group_${i}`, MIB)),
        );
        const layout = layoutModel(capOnly, []);
        expect(layout.blocks).toHaveLength(60);
        expect(layout.rows.length).toBeLessThanOrEqual(32);
        expect(overlappingPairs(layout.blocks)).toBe(0);
    });

    it("caps accepted tensor_count in buildXray3dView and emits a truncation notice", () => {
        // 600 valid parts x 30 tensors/part = 18,000 tensors (> 16,384 cap).
        const events = makeTensorPartEvents(18_000, 30, false);
        expect(validateEvent(events[0]!).ok).toBe(true);

        const view = buildXray3dView(events);
        const model = view.models[0]!;
        expect(model.mode).toBe("tensors");
        expect(model.tensors.length).toBeLessThanOrEqual(16_384);
        expect(model.tensors.length).toBe(16_384);
        expect(model.tensorsTruncated).toEqual({ shown: 16_384, reported: 18_000 });

        const notices = memoryNotices(model, true);
        expect(notices.some((n) => n.id === "table-truncated")).toBe(true);

        const allNotices = shownNotices(
            [{ model, label: "m.gguf", nodeQualified: false, rows: [], scale: colourScale("resident", model, []), reason: null }],
            true,
        );
        expect(allNotices.some((n) => n.id === "table-truncated")).toBe(true);
    });

    it("refuses tables declaring more parts than MAX_XRAY3D_TABLE_PARTS and surfaces a truncation notice", () => {
        const oversizedPart = makeEvent({
            event_id: "xr-1-0",
            sequence: 0,
            mono_ns: 1_000_000,
            event_type: "xray.model.tensors",
            producer: XRAY_PRODUCER,
            attributes: {
                model: "m",
                model_file: "m.gguf",
                mapping: 1,
                table_seq: 1,
                part: 0,
                parts: 2_000,
                tensor_count: 60_000,
                tensors: [{ tensor: "t.0", layer: 0, group: "attn", bytes: MIB, resident_ratio: 0.5 }],
            },
        });
        expect(validateEvent(oversizedPart).ok).toBe(true);
        const view = buildXray3dView([oversizedPart]);
        const model = view.models[0]!;
        expect(model.tensors).toHaveLength(0);
        expect(model.tensorsTruncated).toEqual({ shown: 0, reported: 60_000, parts: 2_000 });
        const notices = memoryNotices(model, true);
        expect(notices.some((n) => n.id === "table-truncated")).toBe(true);
    });

    it("caps rendered DOM rows in TensorTable and updates cleanly when sort changes the visible slice", () => {
        restoreDom = installFakeDom();
        const model = tensorModel(Array.from({ length: 5_000 }, (_, i) => tensor(`blk.${i}.w`, i % 32, "attn", MIB)));
        const rows = buildRows(model);
        const scale = colourScale("resident", model, rows);
        const table = new TensorTable({ onActivate: () => {}, onSort: () => {} });

        table.render({
            structureKey: "k1",
            mode: "tensors",
            rows,
            sort: { key: "file", dir: "asc" },
            selectedId: null,
            colour: scale,
            caption: "Tensors",
            emptyText: "Empty",
        });

        const el = table.element as unknown as FakeNode;
        const tableEl = el.children.find((c) => c.tagName === "TABLE")!;
        const tbody = tableEl.children.find((c) => c.tagName === "TBODY")!;
        expect(tbody.children.length).toBeLessThanOrEqual(4_096);
        expect(tbody.children.length).toBe(4_096);
        expect(tbody.children[0]!.dataset.row).toBe("blk.0.w");

        const note = el.children.find((c) => c.className.includes("x3d-table-truncated"));
        expect(note).toBeDefined();
        expect(note!.hidden).toBe(false);
        expect(note!.textContent).toContain("4,096");
        expect(note!.textContent).toContain("5,000");

        // Re-rendering in reversed order swaps the visible top slice to the tail rows.
        table.render({
            structureKey: "k1",
            mode: "tensors",
            rows: [...rows].reverse(),
            sort: { key: "name", dir: "desc" },
            selectedId: null,
            colour: scale,
            caption: "Tensors",
            emptyText: "Empty",
        });
        expect(tbody.children.length).toBe(4_096);
        expect(tbody.children[0]!.dataset.row).toBe("blk.4999.w");
    });
});
