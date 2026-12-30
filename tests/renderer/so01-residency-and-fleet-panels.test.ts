import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SCHEMA_ID, type ObservatoryEvent } from "../../src/protocol/events";
import { validateEvent } from "../../src/protocol/validate";
import {
    createObservatoryThreeTierResidencyPanel,
    createObservatoryTrainingFleetPanel,
    createRegisteredPanels,
    DEFAULT_LAYER_LINK_MAX_AGE_MS,
    ORRERY_TRAINING_FLEET_EMPTY_HINT,
    REGISTERED_PANEL_IDS,
    selectOrreryTrainingFleetSelection,
    selectOrreryTrainingFleetSnapshot,
    selectThreeTierResidencyInputs,
    selectThreeTierResidencySelection,
} from "../../src/renderer/orreryPanelSelectors";
import {
    EXPERT_IDS,
    MAX_FLEET_GPUS,
    deriveOrreryTrainingFleet,
} from "../../src/renderer/orreryTrainingFleetModel";
import {
    ORRERY_TRAINING_FLEET_PANEL_ID,
    OrreryTrainingFleetPanel,
} from "../../src/renderer/OrreryTrainingFleetPanel";
import type { PanelContext } from "../../src/renderer/panels";
import { THREE_TIER_RESIDENCY_PANEL_ID } from "../../src/renderer/ThreeTierResidencyPanel";
import { threeTierResidencyModel, type ResidencyPlan } from "../../src/renderer/threeTierResidencyModel";
import { markOrdered } from "../../src/replay/lookup";

const LIVE_PRODUCER: ObservatoryEvent["producer"] = Object.freeze({
    name: "sonder-runtime",
    version: "0.1.0",
    node_id: "main",
    instance_id: "orrery-inst",
    role: "runtime",
    synthetic: false,
});

const SYNTHETIC_PRODUCER: ObservatoryEvent["producer"] = Object.freeze({
    name: "synthetic-fixture",
    version: "0.1.0",
    node_id: "main",
    instance_id: "syn-inst",
    role: "fixture",
    synthetic: true,
});

function makeEvent(
    seq: number,
    eventType: string,
    attributes: Record<string, unknown>,
    overrides: Partial<ObservatoryEvent> = {},
): ObservatoryEvent {
    const monoNs = overrides.mono_ns ?? 1_000_000_000 + seq * 100_000_000;
    return {
        schema: SCHEMA_ID,
        event_id: overrides.event_id ?? `orrery-inst-${seq}`,
        sequence: seq,
        event_type: eventType,
        wall_time: "2026-12-30T00:00:00.000Z",
        mono_ns: monoNs,
        session_id: "ses_so01",
        producer: overrides.producer ?? LIVE_PRODUCER,
        attributes,
        ...overrides,
    };
}

function validPlan(quant: ResidencyPlan["quant"] = "Q8_0"): ResidencyPlan {
    if (quant === "Q6_K") {
        return {
            experts: 128,
            quant: "Q6_K",
            size_source: "roadmap",
            expert_bytes: 569083167,
            main: {
                device: "Main RTX 5070 Ti",
                start_layer: 0,
                layers: 8,
                shard_bytes: 227633266,
                vram_gib: 12,
                ram_gib: 16,
                vram_slots: 56,
                ram_slots: 75,
                vram_count: 56,
                ram_count: 72,
                nvme_count: 0,
            },
            node1: {
                device: "Node1 RX 9060 XT",
                start_layer: 8,
                layers: 12,
                shard_bytes: 341449901,
                vram_gib: 14,
                ram_gib: 38,
                vram_slots: 44,
                ram_slots: 119,
                vram_count: 44,
                ram_count: 84,
                nvme_count: 0,
            },
            hot: 44,
            warm: 84,
            cold: 0,
            library_bytes: 72842645376,
            overflow_bytes: 0,
        };
    }
    return {
        experts: 128,
        quant: "Q8_0",
        size_source: "roadmap",
        expert_bytes: 730144441,
        main: {
            device: "Main RTX 5070 Ti",
            start_layer: 0,
            layers: 7,
            shard_bytes: 255550554,
            vram_gib: 12,
            ram_gib: 16,
            vram_slots: 50,
            ram_slots: 67,
            vram_count: 50,
            ram_count: 67,
            nvme_count: 11,
        },
        node1: {
            device: "Node1 RX 9060 XT",
            start_layer: 7,
            layers: 13,
            shard_bytes: 474593887,
            vram_gib: 14,
            ram_gib: 38,
            vram_slots: 31,
            ram_slots: 85,
            vram_count: 31,
            ram_count: 85,
            nvme_count: 12,
        },
        hot: 31,
        warm: 85,
        cold: 12,
        library_bytes: 93458488448,
        overflow_bytes: 8506182738,
    };
}

interface FakeNode {
    readonly tagName: string;
    className: string;
    textContent: string;
    tabIndex: number;
    scope: string;
    max: number;
    value: number;
    readonly style: Record<string, string>;
    readonly attributes: Map<string, string>;
    childNodes: (FakeNode | string)[];
    readonly ownerDocument: FakeDocument;
    setAttribute(name: string, value: string): void;
    getAttribute(name: string): string | null;
    append(...nodes: (FakeNode | string)[]): void;
    replaceChildren(...nodes: (FakeNode | string)[]): void;
}

interface FakeDocument {
    createElement(tag: string): FakeNode;
}

function createFakeDom(): { doc: Document; container: HTMLElement; root: FakeNode } {
    const fakeDoc: FakeDocument = {
        createElement(tag: string): FakeNode {
            const attributes = new Map<string, string>();
            let ownText = "";
            const node: FakeNode = {
                tagName: tag.toUpperCase(),
                get className(): string {
                    return attributes.get("class") ?? "";
                },
                set className(cls: string) {
                    attributes.set("class", cls);
                },
                get textContent(): string {
                    if (node.childNodes.length === 0) {
                        return ownText;
                    }
                    return node.childNodes
                        .map((child) => (typeof child === "string" ? child : child.textContent))
                        .join("");
                },
                set textContent(txt: string) {
                    ownText = String(txt);
                    node.childNodes = [];
                },
                tabIndex: -1,
                scope: "",
                max: 0,
                value: 0,
                style: {},
                attributes,
                childNodes: [],
                ownerDocument: fakeDoc,
                setAttribute(name: string, value: string): void {
                    attributes.set(name, String(value));
                },
                getAttribute(name: string): string | null {
                    return attributes.get(name) ?? null;
                },
                append(...nodes: (FakeNode | string)[]): void {
                    if (ownText !== "" && node.childNodes.length === 0) {
                        node.childNodes.push(ownText);
                        ownText = "";
                    }
                    for (const child of nodes) {
                        node.childNodes.push(child);
                    }
                },
                replaceChildren(...nodes: (FakeNode | string)[]): void {
                    ownText = "";
                    node.childNodes = [...nodes];
                },
            };
            return node;
        },
    };
    const root = fakeDoc.createElement("div");
    return {
        doc: fakeDoc as unknown as Document,
        container: root as unknown as HTMLElement,
        root,
    };
}

function collectNodes(node: FakeNode, predicate: (n: FakeNode) => boolean, out: FakeNode[] = []): FakeNode[] {
    if (predicate(node)) {
        out.push(node);
    }
    for (const child of node.childNodes) {
        if (typeof child !== "string") {
            collectNodes(child, predicate, out);
        }
    }
    return out;
}

function panelCtx(
    visible: readonly ObservatoryEvent[],
    synthetic = false,
    all: readonly ObservatoryEvent[] = visible,
): PanelContext {
    return {
        visible,
        all,
        selectedId: null,
        select: () => {},
        synthetic,
    };
}

describe("SO-01 registered panel inventory and CSS token contract", () => {
    it("registers xray, three-tier-residency, and orrery-training-fleet with unique ids and landmark labels", () => {
        const panels = createRegisteredPanels();
        expect(panels.map((p) => p.id)).toEqual([...REGISTERED_PANEL_IDS]);
        expect(REGISTERED_PANEL_IDS).toEqual([
            "xray",
            THREE_TIER_RESIDENCY_PANEL_ID,
            ORRERY_TRAINING_FLEET_PANEL_ID,
        ]);
        const titles = panels.map((p) => p.title);
        expect(new Set(titles).size).toBe(panels.length);
        // Outer appLayout section aria-label uses panel.title; inner fleet section uses "Orrery training fleet".
        expect(titles[2]).toBe("Orrery training fleet (E0–E31)");
        expect(titles[2]).not.toBe("Orrery training fleet");
    });

    it("keeps OrreryTrainingFleetPanel.css free of hardcoded hex/rgb/hsl colour literals", () => {
        const cssPath = fileURLToPath(new URL("../../src/renderer/OrreryTrainingFleetPanel.css", import.meta.url));
        const css = readFileSync(cssPath, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
        expect(css.match(/#[0-9a-f]{3,8}\b/gi) ?? []).toEqual([]);
        expect(css.match(/\b(?:rgba?|hsla?)\(/gi) ?? []).toEqual([]);
    });
});

describe("SO-01 three-tier residency replay selector and panel adapter", () => {
    it("leaves unrelated inference and model.load.completed events in missing state", () => {
        const unrelated = [
            makeEvent(0, "session.started", { text_capture: "none" }),
            makeEvent(1, "model.load.completed", { model: "synthetic-7b", total_layers: 12, gpu_layers: 8 }),
            makeEvent(2, "inference.token.generated", { unit: "token", count: 1 }),
        ];
        const inputs = selectThreeTierResidencyInputs(unrelated);
        expect(inputs).toEqual({});
        expect(threeTierResidencyModel(inputs.plan, inputs.link)).toMatchObject({
            state: "missing",
            link: { state: "unknown" },
        });
    });

    it("validates protocol envelope limits for residency plan and link sample events", () => {
        const planEvent = makeEvent(0, "orrery.residency.plan", {
            residency_plan: validPlan() as unknown as Record<string, unknown>,
        });
        const linkEvent = makeEvent(1, "node1.link.sample", {
            peer: "10.77.0.2",
            state: "up",
            rtt_ms: 0.6,
            max_age_ms: 500,
        });
        expect(validateEvent(planEvent).ok).toBe(true);
        expect(validateEvent(linkEvent).ok).toBe(true);
    });

    it("ages Node1 link health across cursor mono_ns and restores freshness on replay rewind", () => {
        const e0 = makeEvent(
            0,
            "orrery.residency.plan",
            {
                plan: validPlan() as unknown as Record<string, unknown>,
                simulation: { link_us: 132, link_gbps: 2.5 },
            },
            { mono_ns: 1_000_000_000 },
        );
        // Planner simulation fields alone must never fabricate link evidence.
        const atPlanOnly = selectThreeTierResidencyInputs([e0]);
        expect(threeTierResidencyModel(atPlanOnly.plan, atPlanOnly.link)).toMatchObject({
            state: "ready",
            link: { state: "unknown", rttMs: null },
        });

        const e1 = makeEvent(
            1,
            "orrery.link.sample",
            {
                peer: "10.77.0.2",
                state: "up",
                rtt_ms: 0.6,
                max_age_ms: 500,
            },
            { mono_ns: 1_000_000_000 },
        );
        const e2 = makeEvent(2, "inference.token.generated", { count: 1 }, { mono_ns: 1_250_000_000 });
        const e3 = makeEvent(3, "inference.token.generated", { count: 1 }, { mono_ns: 1_600_000_000 });
        const e4 = makeEvent(4, "orrery.residency.cleared", {}, { mono_ns: 1_700_000_000 });
        const all = [e0, e1, e2, e3, e4];
        markOrdered(all);

        const panel = createObservatoryThreeTierResidencyPanel();
        const { container, root } = createFakeDom();

        // At +250 ms: link is fresh (250 <= 500) and reported.
        panel.render(container, panelCtx(all.slice(0, 3), false, all));
        expect(root.childNodes[0]).toBeDefined();
        const cardFresh = root.childNodes[0] as FakeNode;
        expect(cardFresh.getAttribute("data-state")).toBe("ready");
        expect(cardFresh.textContent).toContain("Reported link");
        expect(cardFresh.textContent).toContain("age 250 ms");
        expect(cardFresh.textContent).toContain("RTT 0.6 ms");

        // Advance to +600 ms: link crosses 500 ms freshness ceiling -> stale, RTT hidden.
        panel.render(container, panelCtx(all.slice(0, 4), false, all));
        const cardStale = root.childNodes[0] as FakeNode;
        expect(cardStale.textContent).toContain("Stale sample");
        expect(cardStale.textContent).not.toContain("RTT 0.6 ms");

        // Advance past clear event: residency plan resets to missing.
        panel.render(container, panelCtx(all, false, all));
        expect((root.childNodes[0] as FakeNode).getAttribute("data-state")).toBe("missing");

        // Rewind back to +250 ms: plan and fresh RTT are restored deterministically.
        panel.render(container, panelCtx(all.slice(0, 3), false, all));
        const cardRewound = root.childNodes[0] as FakeNode;
        expect(cardRewound.getAttribute("data-state")).toBe("ready");
        expect(cardRewound.textContent).toContain("RTT 0.6 ms");
    });

    it("keeps synthetic preload-plan provenance isolated from a live Reported link probe", () => {
        const syntheticPlanEvent = makeEvent(
            0,
            "orrery.residency.plan",
            {
                plan: validPlan() as unknown as Record<string, unknown>,
                synthetic: true,
            },
            { producer: SYNTHETIC_PRODUCER, mono_ns: 1_000_000_000 },
        );
        const liveLinkProbe = makeEvent(
            1,
            "node1.link.sample",
            {
                peer: "10.77.0.2",
                state: "up",
                rtt_ms: 0.4,
                synthetic: false,
            },
            { producer: LIVE_PRODUCER, mono_ns: 1_005_000_000 },
        );

        const selected = selectThreeTierResidencyInputs([syntheticPlanEvent, liveLinkProbe]);
        expect(selected.synthetic).toBeUndefined();

        const panel = createObservatoryThreeTierResidencyPanel();
        const { container, root } = createFakeDom();
        panel.render(container, panelCtx([syntheticPlanEvent, liveLinkProbe], false));
        expect(root.textContent).toContain("Synthetic preload plan");
        expect(root.textContent).toContain("Reported link");
        expect(root.textContent).not.toContain("Synthetic link");
    });

    it("propagates link producer.synthetic to link provenance and preserves invalid samples uncoerced", () => {
        const synLink = makeEvent(
            0,
            "orrery.link.sample",
            { peer: "10.77.0.2", state: "up", rtt_ms: 0.4, synthetic: false },
            { producer: SYNTHETIC_PRODUCER },
        );
        const synSelected = selectThreeTierResidencyInputs([synLink]);
        expect(synSelected.synthetic).toBe(true);
        expect(threeTierResidencyModel(synSelected.plan, synSelected.link).link).toMatchObject({
            state: "up",
            synthetic: true,
        });
        expect((synSelected.link as { max_age_ms: number }).max_age_ms).toBe(DEFAULT_LAYER_LINK_MAX_AGE_MS);

        const badLink = makeEvent(1, "orrery.link.sample", {
            peer: "10.77.0.1",
            state: "up",
            rtt_ms: 0.4,
        });
        const badSelected = selectThreeTierResidencyInputs([badLink]);
        expect(threeTierResidencyModel(badSelected.plan, badSelected.link).link.state).toBe("invalid");

        const badPlan = makeEvent(2, "orrery.residency.plan", { experts: 128 });
        expect(threeTierResidencyModel(selectThreeTierResidencyInputs([badPlan]).plan).state).toBe("invalid");
    });
});

describe("SO-01 Orrery E0–E31 training fleet replay selector and panel adapter", () => {
    it("renders a compact Overview empty hint when no Orrery telemetry exists while direct OrreryTrainingFleetPanel renders 32 rows", () => {
        const { doc, container, root } = createFakeDom();
        const panel = createObservatoryTrainingFleetPanel();
        const plainInference = [
            makeEvent(0, "session.started", { text_capture: "none" }),
            makeEvent(1, "inference.token.generated", { unit: "token", count: 1 }),
        ];

        panel.render(container, panelCtx(plainInference, false));
        const emptySection = root.childNodes[0] as FakeNode;
        expect(emptySection.getAttribute("data-state")).toBe("empty");
        expect(emptySection.textContent).toBe(ORRERY_TRAINING_FLEET_EMPTY_HINT);
        expect(collectNodes(root, (n) => n.tagName === "TR")).toHaveLength(0);

        // Direct OrreryTrainingFleetPanel call still renders header + 32 canonical E0..E31 rows.
        const directNode = OrreryTrainingFleetPanel({
            snapshot: { experts: [] },
            ownerDocument: doc,
        }) as unknown as FakeNode;
        expect(collectNodes(directNode, (n) => n.tagName === "TR")).toHaveLength(33);
    });

    it("accepts a full 32-expert + 2-GPU snapshot event within protocol schema node/depth bounds", () => {
        const experts = EXPERT_IDS.map((id, idx) => ({
            id,
            tokens_processed: idx === 31 ? 500 : 1_000,
            target_tokens: 1_000,
            tokens_per_second: idx === 31 ? 25 : 50,
        }));
        const gpus = [
            { id: "main-5070ti", label: "Main RTX 5070 Ti", temperature_c: 62 },
            { id: "node1-9060xt", label: "Node1 RX 9060 XT", temperature_c: 58.5 },
        ];
        const snapshotEvent = makeEvent(0, "orrery.training.fleet", { experts, gpus });
        const validation = validateEvent(snapshotEvent);
        expect(validation).toEqual({ ok: true, event: snapshotEvent });

        const snapshot = selectOrreryTrainingFleetSnapshot([snapshotEvent]);
        const derived = deriveOrreryTrainingFleet(snapshot);
        expect(derived.knownExpertCount).toBe(32);
        expect(derived.completedExpertCount).toBe(31);
        expect(derived.tokensProcessed).toBe(31_500);
        expect(derived.targetTokens).toBe(32_000);
        expect(derived.etaSeconds).toBe(20);
        expect(derived.gpus.map((g) => g.temperature)).toEqual([
            "62°C / 143.6°F",
            "58.5°C / 137.3°F",
        ]);
    });

    it("folds incremental expert/GPU events, unlatches synthetic on partial replace, and rewinds cleanly across checkpoints", () => {
        const e0Syn = makeEvent(
            0,
            "orrery.training.expert",
            {
                expert_id: "E0",
                tokens_processed: 250,
                target_tokens: 1_000,
                tokens_per_second: 50,
            },
            { producer: SYNTHETIC_PRODUCER },
        );
        const e1RealGpu = makeEvent(
            1,
            "device.thermal.sample",
            {
                label: "Main RTX 5070 Ti",
                temperature_c: 60,
            },
            { device_id: "gpu:0", producer: LIVE_PRODUCER },
        );
        // Partial-field replace: true wipes experts (clearing synthetic E0) while keeping real gpu:0.
        const e2PartialRealFleet = makeEvent(
            2,
            "orrery.training.fleet",
            {
                experts: [{ id: "E1", tokensProcessed: 1_000, targetTokens: 1_000, tokensPerSecond: 50 }],
            },
            { producer: LIVE_PRODUCER },
        );
        const e3Reset = makeEvent(3, "orrery.training.reset", {}, { producer: LIVE_PRODUCER });
        const all = [e0Syn, e1RealGpu, e2PartialRealFleet, e3Reset];
        markOrdered(all);

        const panel = createObservatoryTrainingFleetPanel();
        const { container, root } = createFakeDom();

        // At e1RealGpu: synthetic E0 is retained -> Synthetic data badge shown.
        panel.render(container, panelCtx(all.slice(0, 2), false, all));
        expect(root.textContent).toContain("Synthetic data");
        expect(root.textContent).toContain("25%");
        expect(root.textContent).toContain("60°C / 140°F");

        // At e2PartialRealFleet: synthetic E0 was wiped; only real E1 + real gpu:0 remain -> synthetic unlatches!
        expect(selectOrreryTrainingFleetSelection(all, 3).synthetic).toBe(false);
        panel.render(container, panelCtx(all.slice(0, 3), false, all));
        expect(root.textContent).not.toContain("Synthetic data");
        expect(root.textContent).toContain("Complete");
        expect(root.textContent).toContain("60°C / 140°F");

        // At e3Reset: fleet telemetry existed in session, reset clears counters & GPUs.
        panel.render(container, panelCtx(all, false, all));
        expect(root.textContent).toContain("No GPU temperature telemetry");
        expect(root.textContent).not.toContain("60°C / 140°F");

        // Rewind to empty prefix (count=0): Overview returns to compact empty hint.
        panel.render(container, panelCtx([], false, all));
        expect((root.childNodes[0] as FakeNode).getAttribute("data-state")).toBe("empty");

        // Checkpoint rewind parity across > 600 pure-incremental events (crossing 256 & 512 checkpoints).
        const incEvents: ObservatoryEvent[] = [];
        for (let i = 0; i < 640; i += 1) {
            incEvents.push(
                makeEvent(i, "orrery.training.expert", {
                    id: `E${i % 32}`,
                    tokensProcessed: i + 1,
                    targetTokens: 1_000,
                    tokensPerSecond: 10,
                }),
            );
        }
        markOrdered(incEvents);
        const at600 = selectOrreryTrainingFleetSnapshot(incEvents, 600);
        const at300Indexed = selectOrreryTrainingFleetSnapshot(incEvents, 300);
        const at300Cold = selectOrreryTrainingFleetSnapshot(incEvents.slice(0, 300));
        expect(deriveOrreryTrainingFleet(at600).tokensProcessed).not.toBe(
            deriveOrreryTrainingFleet(at300Indexed).tokensProcessed,
        );
        expect(deriveOrreryTrainingFleet(at300Indexed)).toEqual(deriveOrreryTrainingFleet(at300Cold));
    });

    it("caps distinct tracked/rendered GPUs at 32 and filters non-E0..E31 experts against high-cardinality DoS", () => {
        const expertsSpam = [
            ...Array.from({ length: 200 }, (_, i) => ({
                id: `E${32 + i}`,
                tokensProcessed: 500,
                targetTokens: 1_000,
            })),
            { id: "E0", tokensProcessed: 400, targetTokens: 1_000, tokensPerSecond: 20 },
        ];
        const gpuSpam = Array.from({ length: 500 }, (_, i) => ({
            id: `gpu:${i}`,
            label: `Spam GPU ${i}`,
            temperatureC: 45,
        }));
        const e0 = makeEvent(0, "orrery.training.fleet", { experts: expertsSpam, gpus: gpuSpam });
        // Update already-tracked gpu:0 after cap is full, and attempt another new gpu:999.
        const e1 = makeEvent(1, "orrery.training.gpu", {
            id: "gpu:0",
            label: "Main RTX 5070 Ti",
            temperatureC: 77,
        });
        const e2 = makeEvent(2, "orrery.training.gpu", {
            id: "gpu:999",
            label: "Overflow GPU",
            temperatureC: 88,
        });

        const selection = selectOrreryTrainingFleetSelection([e0, e1, e2]);
        expect(selection.snapshot.experts).toHaveLength(1);
        expect(selection.snapshot.experts[0]?.id).toBe("E0");
        expect(selection.snapshot.gpus).toHaveLength(MAX_FLEET_GPUS);
        expect(selection.snapshot.gpus?.[0]).toEqual({
            id: "gpu:0",
            label: "Main RTX 5070 Ti",
            temperatureC: 77,
        });

        const panel = createObservatoryTrainingFleetPanel();
        const { container, root } = createFakeDom();
        panel.render(container, panelCtx([e0, e1, e2], false));
        const gpuRows = collectNodes(root, (n) => n.className === "orrery-fleet-gpu");
        expect(gpuRows).toHaveLength(MAX_FLEET_GPUS);
        expect(root.textContent).toContain("77°C / 170.6°F");
        expect(root.textContent).not.toContain("Overflow GPU");
    });

    it("never skips rendering when replacing Session A with Session B sharing identical event_id and session_id at @0", () => {
        // Residency panel session-replacement collision test.
        const resPanel = createObservatoryThreeTierResidencyPanel();
        const resDom = createFakeDom();
        const resSessionA = [
            makeEvent(
                0,
                "orrery.residency.plan",
                { plan: validPlan("Q8_0") as unknown as Record<string, unknown> },
                { event_id: "orrery-inst-0", session_id: "ses_same" },
            ),
        ];
        const resSessionB = [
            makeEvent(
                0,
                "orrery.residency.plan",
                { plan: validPlan("Q6_K") as unknown as Record<string, unknown> },
                { event_id: "orrery-inst-0", session_id: "ses_same" },
            ),
        ];
        markOrdered(resSessionA);
        markOrdered(resSessionB);

        resPanel.render(resDom.container, panelCtx(resSessionA, false, resSessionA));
        expect(resDom.root.textContent).toContain("128 experts · Q8_0");

        resPanel.render(resDom.container, panelCtx(resSessionB, false, resSessionB));
        expect(resDom.root.textContent).toContain("128 experts · Q6_K");
        expect(resDom.root.textContent).not.toContain("128 experts · Q8_0");

        // Training fleet panel session-replacement collision test.
        const fleetPanel = createObservatoryTrainingFleetPanel();
        const fleetDom = createFakeDom();
        const fleetSessionA = [
            makeEvent(
                0,
                "orrery.training.fleet",
                {
                    experts: [{ id: "E0", tokensProcessed: 100, targetTokens: 1_000 }],
                    gpus: [{ id: "gpu:0", label: "Session A GPU", temperatureC: 50 }],
                },
                { event_id: "orrery-inst-0", session_id: "ses_same" },
            ),
        ];
        const fleetSessionB = [
            makeEvent(
                0,
                "orrery.training.fleet",
                {
                    experts: [{ id: "E0", tokensProcessed: 900, targetTokens: 1_000 }],
                    gpus: [{ id: "gpu:0", label: "Session B GPU", temperatureC: 70 }],
                },
                { event_id: "orrery-inst-0", session_id: "ses_same" },
            ),
        ];
        markOrdered(fleetSessionA);
        markOrdered(fleetSessionB);

        fleetPanel.render(fleetDom.container, panelCtx(fleetSessionA, false, fleetSessionA));
        expect(fleetDom.root.textContent).toContain("Session A GPU");
        expect(fleetDom.root.textContent).toContain("10%");

        fleetPanel.render(fleetDom.container, panelCtx(fleetSessionB, false, fleetSessionB));
        expect(fleetDom.root.textContent).toContain("Session B GPU");
        expect(fleetDom.root.textContent).toContain("90%");
        expect(fleetDom.root.textContent).not.toContain("Session A GPU");
    });

    it("neutralizes XSS payloads, U+061C / BiDi overrides, and non-coerced malformed counters", () => {
        const maliciousPayload = "<img src=x onerror=alert(1)>\u061C\u202E<script>evil()</script>";
        const ev = makeEvent(
            0,
            "orrery.training.fleet",
            {
                experts: [
                    { id: "E0", tokensProcessed: "1000", targetTokens: 1000, tokensPerSecond: "50" },
                    { id: "__proto__", tokensProcessed: 500, targetTokens: 1000 },
                    { id: "constructor", tokensProcessed: 500, targetTokens: 1000 },
                ],
                gpus: [{ id: "gpu:xss", label: maliciousPayload, temperatureC: 55 }],
            },
            { producer: SYNTHETIC_PRODUCER },
        );

        const selection = selectOrreryTrainingFleetSelection([ev]);
        expect(selection.synthetic).toBe(true);
        const derived = deriveOrreryTrainingFleet(selection.snapshot);
        expect(derived.knownExpertCount).toBe(0);
        expect(derived.tokensProcessed).toBe(0);

        const panel = createObservatoryTrainingFleetPanel();
        const { container, root } = createFakeDom();
        panel.render(container, panelCtx([ev], false));

        expect(root.textContent).toContain("Synthetic data");
        expect(collectNodes(root, (n) => n.tagName === "IMG" || n.tagName === "SCRIPT")).toEqual([]);
        expect(root.textContent).not.toContain("\u202E");
        expect(root.textContent).not.toContain("\u061C");
        expect(root.textContent).toContain("<img src=x onerror=alert(1)><script>evil()</script>");
        expect(root.textContent).toContain("55°C / 131°F");
    });

    it("scales in O(log K) (< 5 ms per scrub) across 200k plain-inference events and 20k full fleet snapshots", () => {
        const sharedTokenAttrs: Record<string, unknown> = Object.freeze({ unit: "token", count: 1 });
        const plain200k: ObservatoryEvent[] = new Array<ObservatoryEvent>(200_000);
        for (let i = 0; i < 200_000; i += 1) {
            plain200k[i] = {
                schema: SCHEMA_ID,
                event_id: `inf-${i}`,
                sequence: i,
                event_type: "inference.token.generated",
                wall_time: "2026-12-30T00:00:00.000Z",
                mono_ns: 1_000_000_000 + i * 1_000,
                session_id: "ses_200k",
                producer: LIVE_PRODUCER,
                attributes: sharedTokenAttrs,
            };
        }
        markOrdered(plain200k);

        // Initial index warmup at 200k tail.
        expect(selectThreeTierResidencySelection(plain200k, 200_000).plan).toBeUndefined();
        expect(selectOrreryTrainingFleetSelection(plain200k, 200_000).hasTelemetry).toBe(false);

        const cursors200k = [200_000, 150_000, 100_000, 50_000, 10_000, 1, 0, 199_999];
        const t0Plain = performance.now();
        for (const c of cursors200k) {
            expect(selectThreeTierResidencySelection(plain200k, c).plan).toBeUndefined();
            expect(selectOrreryTrainingFleetSelection(plain200k, c).hasTelemetry).toBe(false);
        }
        const plainAvgMs = (performance.now() - t0Plain) / cursors200k.length;
        expect(plainAvgMs).toBeLessThan(5);

        // 20,000 full orrery.training.fleet snapshot events.
        const baseTailExperts = EXPERT_IDS.slice(1).map((id) =>
            Object.freeze({ id, tokensProcessed: 1_000, targetTokens: 1_000, tokensPerSecond: 50 }),
        );
        const sharedGpus = Object.freeze([
            Object.freeze({ id: "main", label: "Main RTX 5070 Ti", temperatureC: 61 }),
            Object.freeze({ id: "node1", label: "Node1 RX 9060 XT", temperatureC: 57 }),
        ]);
        const snapshots20k: ObservatoryEvent[] = new Array<ObservatoryEvent>(20_000);
        for (let i = 0; i < 20_000; i += 1) {
            snapshots20k[i] = {
                schema: SCHEMA_ID,
                event_id: `flt-${i}`,
                sequence: i,
                event_type: "orrery.training.fleet",
                wall_time: "2026-12-30T00:00:00.000Z",
                mono_ns: 1_000_000_000 + i * 1_000_000,
                session_id: "ses_20k_fleet",
                producer: LIVE_PRODUCER,
                attributes: {
                    experts: [
                        { id: "E0", tokensProcessed: i + 1, targetTokens: 25_000, tokensPerSecond: 100 },
                        ...baseTailExperts,
                    ],
                    gpus: sharedGpus,
                },
            };
        }
        markOrdered(snapshots20k);

        // Warmup index once through tail.
        expect(selectOrreryTrainingFleetSelection(snapshots20k, 20_000).hasTelemetry).toBe(true);

        const cursors20k = [20_000, 15_000, 10_000, 5_000, 1, 19_999];
        for (const c of cursors20k) {
            const start = performance.now();
            const sel = selectOrreryTrainingFleetSelection(snapshots20k, c);
            const elapsed = performance.now() - start;
            expect(elapsed).toBeLessThan(5);
            expect(sel.snapshot.experts.find((e) => e.id === "E0")?.tokensProcessed).toBe(c);
        }
    });
});
