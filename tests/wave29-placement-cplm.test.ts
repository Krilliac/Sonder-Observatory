import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderInspector } from "../src/inspector/inspector";
import type { ObservatoryEvent } from "../src/protocol/events";
import { MAX_OCSR14_BYTES, ocsr14SidecarRows, parseOcsr14Sidecar } from "../src/query/ocsr14Sidecar";
import {
    ORRERY_8X1_CONTEXTS,
    ORRERY_8X1_TIERS,
    classLruCacheBadge,
    orrery8x1PlacementMatrix,
    planOrrery8x1Placement,
} from "../src/query/orrery8x1Placement";
import { renderOrrery8x1Planner } from "../src/renderer/orrery8x1Planner";

class MiniNode {
    parentNode: MiniElement | null = null;
    private text = "";

    get textContent(): string {
        return this.text;
    }

    set textContent(v: string) {
        this.text = v;
    }

    remove(): void {
        if (!this.parentNode) return;
        const i = this.parentNode.childNodes.indexOf(this);
        if (i >= 0) this.parentNode.childNodes.splice(i, 1);
        this.parentNode = null;
    }
}

class MiniText extends MiniNode {
    constructor(data: string) {
        super();
        this.textContent = data;
    }
}

class MiniElement extends MiniNode {
    readonly tagName: string;
    readonly childNodes: MiniNode[] = [];
    readonly attrs = new Map<string, string>();
    readonly listeners = new Map<string, (() => void)[]>();
    value = "";

    constructor(tag: string) {
        super();
        this.tagName = tag.toUpperCase();
    }

    get firstChild(): MiniNode | null {
        return this.childNodes[0] ?? null;
    }

    override get textContent(): string {
        if (this.childNodes.length === 0) return super.textContent;
        return this.childNodes.map((c) => c.textContent).join("");
    }

    override set textContent(v: string) {
        this.childNodes.length = 0;
        super.textContent = v;
    }

    setAttribute(name: string, val: string): void {
        this.attrs.set(name, val);
    }

    getAttribute(name: string): string | null {
        return this.attrs.get(name) ?? null;
    }

    appendChild(node: MiniNode): MiniNode {
        node.remove();
        node.parentNode = this;
        this.childNodes.push(node);
        return node;
    }

    removeChild(node: MiniNode): MiniNode {
        node.remove();
        return node;
    }

    append(...nodes: (MiniNode | string)[]): void {
        for (const item of nodes) {
            this.appendChild(typeof item === "string" ? new MiniText(item) : item);
        }
    }

    replaceChildren(...nodes: (MiniNode | string)[]): void {
        this.childNodes.length = 0;
        this.append(...nodes);
    }

    addEventListener(type: string, cb: () => void): void {
        const list = this.listeners.get(type) ?? [];
        list.push(cb);
        this.listeners.set(type, list);
    }

    dispatch(type: string): void {
        for (const cb of this.listeners.get(type) ?? []) cb();
    }
}

function findAll(root: MiniNode, pred: (el: MiniElement) => boolean): MiniElement[] {
    const out: MiniElement[] = [];
    const walk = (n: MiniNode): void => {
        if (n instanceof MiniElement) {
            if (pred(n)) out.push(n);
            for (const c of n.childNodes) walk(c);
        }
    };
    walk(root);
    return out;
}

describe("Orrery-MoE-8x1 residency placement planner", () => {
    it("computes the 30-row matrix with exact byte fields for BF16, Q8_0, Q4_K_M, Had32-Q4_0, and Q4_0+PQ2_0", () => {
        const matrix = orrery8x1PlacementMatrix();
        expect(matrix).toHaveLength(ORRERY_8X1_TIERS.length * ORRERY_8X1_CONTEXTS.length * 2);

        const MIB = 1024 ** 2;
        const GIB = 1024 ** 3;

        const bf16Full32k = planOrrery8x1Placement("BF16", 32768, "full");
        expect(bf16Full32k.gpuWeightBytes).toBe(13012398796 + 134217728);
        expect(bf16Full32k.kvBytes).toBe(40960 * 32768);
        expect(bf16Full32k.gpuReserveBytes).toBe(1280 * MIB);
        expect(bf16Full32k.cacheMiB).toBe(0);
        expect(bf16Full32k.vramBytes).toBe(bf16Full32k.gpuWeightBytes + bf16Full32k.kvBytes + 1280 * MIB);
        expect(bf16Full32k.vramBadge.estimatedBytes).toBe(bf16Full32k.vramBytes);
        expect(bf16Full32k.vramBadge.budgetBytes).toBe(Math.round(14.5 * GIB));
        expect(bf16Full32k.vramBadge.status).toBe("over-budget");
        expect(bf16Full32k.hostBackingBytes).toBe(0);
        expect(bf16Full32k.hostColdImageBytes).toBe(13012398796 + 532 + 8 * MIB);
        expect(bf16Full32k.hostSidecarBytes).toBe(160 * MIB);
        expect(bf16Full32k.hostSteadyBytes).toBe(4 * GIB + 160 * MIB);
        expect(bf16Full32k.hostPeakBytes).toBe(bf16Full32k.hostSteadyBytes + bf16Full32k.hostColdImageBytes);
        expect(bf16Full32k.commitBadge.estimatedBytes).toBe(bf16Full32k.hostPeakBytes);
        expect(bf16Full32k.fits).toBe(false);

        const bf16Hybrid32k = planOrrery8x1Placement("BF16", 32768, "hybrid");
        expect(bf16Hybrid32k.gpuWeightBytes).toBe(13012398796 - 11072962560 + 134217728);
        expect(bf16Hybrid32k.cacheMiB).toBe(2688);
        expect(bf16Hybrid32k.vramBytes).toBe(
            bf16Hybrid32k.gpuWeightBytes + 40960 * 32768 + 1280 * MIB + 2688 * MIB,
        );
        expect(bf16Hybrid32k.hostBackingBytes).toBe(11072962560);
        expect(bf16Hybrid32k.vramBadge.status).toBe("ok");
        expect(bf16Hybrid32k.commitBadge.status).toBe("ok");
        expect(bf16Hybrid32k.fits).toBe(true);
        expect(bf16Hybrid32k.cacheRecommendation).toBe("Hybrid --moe-cache-mib 2688");
        expect(bf16Hybrid32k.modeledOnly).toBe(false);

        const pq2 = planOrrery8x1Placement("Q4_0+PQ2_0", 16384, "hybrid", { gpuBudgetGiB: 14.2 });
        expect(pq2.modeledOnly).toBe(true);
        expect(pq2.cacheMiB).toBe(768);
        expect(pq2.fits).toBe(true);
    });

    it("rejects invalid capacities and enforces hostHeadroomMiB commit ceilings", () => {
        const constrained = planOrrery8x1Placement("BF16", 32768, "hybrid", { hostHeadroomMiB: 16 * 1024 });
        expect(constrained.commitBadge.status).toBe("over-budget");
        expect(constrained.fits).toBe(false);

        expect(() => planOrrery8x1Placement("BF16", 32768, "full", { gpuBudgetGiB: -1 })).toThrow(RangeError);
        expect(() => planOrrery8x1Placement("BF16", 32768, "full", { commitLimitGiB: Number.NaN })).toThrow(RangeError);
        expect(() => planOrrery8x1Placement("BF16", 32768, "full", { physicalRamGiB: Number.POSITIVE_INFINITY })).toThrow(RangeError);
    });

    it("formats ClassLRU cache hit-rate badges, normalizes -0, and fails closed on invalid counters", () => {
        expect(classLruCacheBadge(75, 100)).toEqual({
            status: "ok",
            hits: 75,
            requests: 100,
            hitRate: 0.75,
            text: "ClassLRU 75.0% (75/100)",
        });
        const zeroReq = classLruCacheBadge(-0, -0);
        expect(zeroReq.status).toBe("unknown");
        expect(Object.is(zeroReq.hits, 0)).toBe(true);
        expect(Object.is(zeroReq.requests, 0)).toBe(true);

        expect(classLruCacheBadge(10, 5).status).toBe("unknown");
        expect(classLruCacheBadge(-1, 5).status).toBe("unknown");
        expect(classLruCacheBadge(1.5, 5).status).toBe("unknown");
        expect(classLruCacheBadge("5", 10).status).toBe("unknown");
    });
});

describe("OCSR14 CPLM sidecar telemetry schema", () => {
    it("accepts exact 4-field own-data OCSR14 samples, normalizes -0 to +0, and projects Inspector rows", () => {
        const valid = {
            copy_gate: -0,
            lex_hit_rate: 0.8125,
            ocsr14_bytes: -0,
            tree_spec_mode: "tree2" as const,
        };
        const parsed = parseOcsr14Sidecar(valid);
        expect(parsed).not.toBeNull();
        expect(Object.is(parsed?.copy_gate, 0)).toBe(true);
        expect(Object.is(parsed?.ocsr14_bytes, 0)).toBe(true);

        const rows = ocsr14SidecarRows({ cplm_sidecar: valid });
        expect(rows.map((r) => r.field)).toEqual(["copy_gate", "lex_hit_rate", "ocsr14_bytes", "tree_spec_mode"]);
        expect(rows[0]?.text).toBe("0.00%");
        expect(rows[1]?.text).toBe("81.25%");
        expect(rows[2]?.text).toBe("0 B");
        expect(rows[3]?.text).toBe("tree2");
    });

    it("rejects extra/Symbol/non-enumerable keys, non-plain prototypes, NaN/Inf/float bytes, and getters", () => {
        expect(parseOcsr14Sidecar(null)).toBeNull();
        expect(parseOcsr14Sidecar([])).toBeNull();
        expect(ocsr14SidecarRows([])).toEqual([]);

        const protoDerived = Object.create({ inherited: 1 }) as Record<string, unknown>;
        Object.assign(protoDerived, { copy_gate: 0.5, lex_hit_rate: 0.5, ocsr14_bytes: 1024, tree_spec_mode: "off" });
        expect(parseOcsr14Sidecar(protoDerived)).toBeNull();

        const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, {
            copy_gate: 0.25,
            lex_hit_rate: 0.5,
            ocsr14_bytes: 512,
            tree_spec_mode: "chain",
        });
        expect(parseOcsr14Sidecar(nullProto)).toEqual({
            copy_gate: 0.25,
            lex_hit_rate: 0.5,
            ocsr14_bytes: 512,
            tree_spec_mode: "chain",
        });

        const withSymbol = {
            copy_gate: 0.5,
            lex_hit_rate: 0.5,
            ocsr14_bytes: 1024,
            tree_spec_mode: "tree2",
            [Symbol("extra")]: 1,
        };
        expect(parseOcsr14Sidecar(withSymbol)).toBeNull();

        const nonEnum = { copy_gate: 0.5, lex_hit_rate: 0.5, tree_spec_mode: "tree2" };
        Object.defineProperty(nonEnum, "ocsr14_bytes", { value: 1024, enumerable: false });
        expect(parseOcsr14Sidecar(nonEnum)).toBeNull();

        for (const bad of [
            { copy_gate: 0.5, lex_hit_rate: 0.5, ocsr14_bytes: 1024, tree_spec_mode: "tree2", extra: 1 },
            { copy_gate: Number.NaN, lex_hit_rate: 0.5, ocsr14_bytes: 1024, tree_spec_mode: "chain" },
            { copy_gate: 0.5, lex_hit_rate: Number.POSITIVE_INFINITY, ocsr14_bytes: 1024, tree_spec_mode: "chain" },
            { copy_gate: -0.01, lex_hit_rate: 0.5, ocsr14_bytes: 1024, tree_spec_mode: "chain" },
            { copy_gate: 1.01, lex_hit_rate: 0.5, ocsr14_bytes: 1024, tree_spec_mode: "chain" },
            { copy_gate: 0.5, lex_hit_rate: 0.5, ocsr14_bytes: -1, tree_spec_mode: "off" },
            { copy_gate: 0.5, lex_hit_rate: 0.5, ocsr14_bytes: 12.5, tree_spec_mode: "off" },
            { copy_gate: 0.5, lex_hit_rate: 0.5, ocsr14_bytes: MAX_OCSR14_BYTES + 1, tree_spec_mode: "off" },
            { copy_gate: 0.5, lex_hit_rate: 0.5, ocsr14_bytes: 1024, tree_spec_mode: "tree3" },
        ]) {
            expect(parseOcsr14Sidecar(bad)).toBeNull();
        }

        const withFieldGetter = {
            get copy_gate(): number {
                return 0.5;
            },
            lex_hit_rate: 0.5,
            ocsr14_bytes: 1024,
            tree_spec_mode: "tree2",
        };
        expect(parseOcsr14Sidecar(withFieldGetter)).toBeNull();

        const withAttrGetter = {
            get cplm_sidecar(): unknown {
                return { copy_gate: 0.5, lex_hit_rate: 0.5, ocsr14_bytes: 1024, tree_spec_mode: "tree2" };
            },
        };
        expect(ocsr14SidecarRows(withAttrGetter)).toEqual([]);
    });
});

describe("DOM rendering: renderOrrery8x1Planner & renderInspector OCSR14 rows", () => {
    const prevDoc = (globalThis as { document?: unknown }).document;

    beforeEach(() => {
        (globalThis as { document?: unknown }).document = {
            createElement: (tag: string) => new MiniElement(tag),
            createTextNode: (data: string) => new MiniText(data),
        };
    });

    afterEach(() => {
        if (prevDoc === undefined) {
            delete (globalThis as { document?: unknown }).document;
        } else {
            (globalThis as { document?: unknown }).document = prevDoc;
        }
    });

    it("renders the 8x1 planner table, ClassLRU badge, and switches contexts between 32K, 16K, and 4K", () => {
        const details = renderOrrery8x1Planner({ classLruHits: 80, classLruRequests: 100 }) as unknown as MiniElement;
        expect(details.getAttribute("data-testid")).toBe("orrery-8x1-planner");

        const lruBadges = findAll(details, (el) => el.getAttribute("data-testid") === "orrery-8x1-classlru-badge");
        expect(lruBadges).toHaveLength(1);
        expect(lruBadges[0]?.getAttribute("data-badge-status")).toBe("ok");
        expect(lruBadges[0]?.textContent).toBe("ClassLRU 80.0% (80/100)");

        const tbody = findAll(details, (el) => el.tagName === "TBODY")[0]!;
        // 5 tiers x 2 placements = 10 rows at 32K; BF16 Full GPU is over-budget at 32K.
        expect(tbody.childNodes).toHaveLength(10);
        const overBudget32k = findAll(tbody, (el) => el.getAttribute("data-budget-status") === "over-budget");
        expect(overBudget32k.length).toBeGreaterThanOrEqual(1);

        const select = findAll(details, (el) => el.getAttribute("data-testid") === "orrery-8x1-context")[0]!;
        select.value = "4096";
        select.dispatch("change");
        expect(tbody.childNodes).toHaveLength(10);
        // At 4K, BF16 Full GPU fits within 14.5 GiB (0 over-budget cells).
        const overBudget4k = findAll(tbody, (el) => el.getAttribute("data-budget-status") === "over-budget");
        expect(overBudget4k).toHaveLength(0);

        select.value = "16384";
        select.dispatch("change");
        expect(tbody.childNodes).toHaveLength(10);
    });

    it("renders OCSR14 sidecar rows in renderInspector on CPLM events and suppresses them on non-CPLM events", () => {
        const baseEvent: ObservatoryEvent = {
            schema: "sonder.observatory.event/1",
            event_id: "ev-1",
            event_type: "request.completed",
            sequence: 1,
            wall_time: "2026-12-28T00:00:00Z",
            mono_ns: 1000,
            session_id: "sess-1",
            producer: { name: "sonder-inference", version: "0.1.0", node_id: "node-0" },
            attributes: {
                cplm_sidecar: {
                    copy_gate: 0.25,
                    lex_hit_rate: 0.75,
                    ocsr14_bytes: 2048,
                    tree_spec_mode: "tree2",
                },
            },
        };
        const cb = {
            relativeTime: () => "+0ms",
            onSelect: () => {},
            onClose: () => {},
        };

        const rootCplm = new MiniElement("div");
        rootCplm.append(...(renderInspector(baseEvent, [baseEvent], cb) as unknown as MiniNode[]));
        expect(findAll(rootCplm, (el) => el.getAttribute("data-testid") === "ocsr14-copy_gate")[0]?.textContent).toBe(
            "25.00%",
        );
        expect(
            findAll(rootCplm, (el) => el.getAttribute("data-testid") === "ocsr14-tree_spec_mode")[0]?.textContent,
        ).toBe("tree2");

        const nonCplmEvent: ObservatoryEvent = {
            ...baseEvent,
            event_id: "ev-2",
            event_type: "tool.call.started",
        };
        const rootNonCplm = new MiniElement("div");
        rootNonCplm.append(...(renderInspector(nonCplmEvent, [nonCplmEvent], cb) as unknown as MiniNode[]));
        expect(findAll(rootNonCplm, (el) => el.getAttribute("data-testid") === "ocsr14-copy_gate")).toHaveLength(0);
    });
});
