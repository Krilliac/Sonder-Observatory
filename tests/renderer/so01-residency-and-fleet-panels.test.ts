import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SCHEMA_ID, type ObservatoryEvent } from "../../src/protocol/events";
import { validateEvent } from "../../src/protocol/validate";
import {
    createObservatoryThreeTierResidencyPanel,
    createObservatoryTrainingFleetPanel,
    createRegisteredPanels,
    DEFAULT_LAYER_LINK_MAX_AGE_MS,
    REGISTERED_PANEL_IDS,
    selectOrreryTrainingFleetSelection,
    selectOrreryTrainingFleetSnapshot,
    selectThreeTierResidencyInputs,
} from "../../src/renderer/orreryPanelSelectors";
import {
    EXPERT_IDS,
    deriveOrreryTrainingFleet,
} from "../../src/renderer/orreryTrainingFleetModel";
import { ORRERY_TRAINING_FLEET_PANEL_ID } from "../../src/renderer/OrreryTrainingFleetPanel";
import type { PanelContext } from "../../src/renderer/panels";
import { THREE_TIER_RESIDENCY_PANEL_ID } from "../../src/renderer/ThreeTierResidencyPanel";
import { threeTierResidencyModel, type ResidencyPlan } from "../../src/renderer/threeTierResidencyModel";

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
        producer: overrides.producer ?? {
            name: "sonder-runtime",
            version: "0.1.0",
            node_id: "main",
            instance_id: "orrery-inst",
            role: "runtime",
            synthetic: false,
        },
        attributes,
        ...overrides,
    };
}

function validPlan(): ResidencyPlan {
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

function panelCtx(visible: readonly ObservatoryEvent[], synthetic = false): PanelContext {
    return {
        visible,
        all: visible,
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
        const linkEvent = makeEvent(1, "orrery.link.sample", {
            peer: "10.77.0.2",
            state: "up",
            rtt_ms: 0.6,
            max_age_ms: 500,
        });
        expect(validateEvent(planEvent).ok).toBe(true);
        expect(validateEvent(linkEvent).ok).toBe(true);
    });

    it("ages Node1 link health across cursor mono_ns and restores freshness on replay rewind", () => {
        const e0 = makeEvent(0, "orrery.residency.plan", {
            plan: validPlan() as unknown as Record<string, unknown>,
            simulation: { link_us: 132, link_gbps: 2.5 },
        }, { mono_ns: 1_000_000_000 });
        // Planner simulation fields alone must never fabricate link evidence.
        const atPlanOnly = selectThreeTierResidencyInputs([e0]);
        expect(threeTierResidencyModel(atPlanOnly.plan, atPlanOnly.link)).toMatchObject({
            state: "ready",
            link: { state: "unknown", rttMs: null },
        });

        const e1 = makeEvent(1, "orrery.link.sample", {
            peer: "10.77.0.2",
            state: "up",
            rtt_ms: 0.6,
            max_age_ms: 500,
        }, { mono_ns: 1_000_000_000 });
        const e2 = makeEvent(2, "inference.token.generated", { count: 1 }, { mono_ns: 1_250_000_000 });
        const e3 = makeEvent(3, "inference.token.generated", { count: 1 }, { mono_ns: 1_600_000_000 });
        const e4 = makeEvent(4, "orrery.residency.cleared", {}, { mono_ns: 1_700_000_000 });

        const panel = createObservatoryThreeTierResidencyPanel();
        const { container, root } = createFakeDom();

        // At +250 ms: link is fresh (250 <= 500) and reported.
        panel.render(container, panelCtx([e0, e1, e2], false));
        expect(root.childNodes[0]).toBeDefined();
        const cardFresh = root.childNodes[0] as FakeNode;
        expect(cardFresh.getAttribute("data-state")).toBe("ready");
        expect(cardFresh.textContent).toContain("Reported link");
        expect(cardFresh.textContent).toContain("age 250 ms");
        expect(cardFresh.textContent).toContain("RTT 0.6 ms");

        // Advance to +600 ms: link crosses 500 ms freshness ceiling -> stale, RTT hidden.
        panel.render(container, panelCtx([e0, e1, e2, e3], false));
        const cardStale = root.childNodes[0] as FakeNode;
        expect(cardStale.textContent).toContain("Stale sample");
        expect(cardStale.textContent).not.toContain("RTT 0.6 ms");

        // Advance past clear event: residency plan resets to missing.
        panel.render(container, panelCtx([e0, e1, e2, e3, e4], false));
        expect((root.childNodes[0] as FakeNode).getAttribute("data-state")).toBe("missing");

        // Rewind back to +250 ms: plan and fresh RTT are restored deterministically.
        panel.render(container, panelCtx([e0, e1, e2], false));
        const cardRewound = root.childNodes[0] as FakeNode;
        expect(cardRewound.getAttribute("data-state")).toBe("ready");
        expect(cardRewound.textContent).toContain("RTT 0.6 ms");
    });

    it("propagates producer.synthetic to link provenance and preserves invalid samples uncoerced", () => {
        const synLink = makeEvent(
            0,
            "orrery.link.sample",
            { peer: "10.77.0.2", state: "up", rtt_ms: 0.4, synthetic: false },
            {
                producer: {
                    name: "fake-producer",
                    version: "0.1.0",
                    node_id: "main",
                    synthetic: true,
                },
            },
        );
        const synSelected = selectThreeTierResidencyInputs([synLink]);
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

    it("folds incremental expert/GPU events and rewinds cleanly across snapshots and resets", () => {
        const e0 = makeEvent(0, "orrery.training.expert", {
            expert_id: "E0",
            tokens_processed: 250,
            target_tokens: 1_000,
            tokens_per_second: 50,
        });
        const e1 = makeEvent(1, "device.thermal.sample", {
            label: "Main RTX 5070 Ti",
            temperature_c: 60,
        }, { device_id: "gpu:0" });
        const e2 = makeEvent(2, "orrery.training.expert", {
            expert: {
                id: "E0",
                tokensProcessed: 1_000,
                targetTokens: 1_000,
                tokensPerSecond: 50,
            },
        });
        const e3 = makeEvent(3, "orrery.training.reset", {});

        const panel = createObservatoryTrainingFleetPanel();
        const { container, root } = createFakeDom();

        // Cursor at e1: E0 is 25%, GPU is 60°C / 140°F.
        panel.render(container, panelCtx([e0, e1], false));
        expect(root.textContent).toContain("0 / 32");
        expect(root.textContent).toContain("1 / 32");
        expect(root.textContent).toContain("25%");
        expect(root.textContent).toContain("60°C / 140°F");

        // Advance cursor to e2: E0 reaches 100% Complete.
        panel.render(container, panelCtx([e0, e1, e2], false));
        expect(root.textContent).toContain("1 / 32");
        expect(root.textContent).toContain("Complete");

        // Advance cursor to e3: reset clears back to awaiting-data and no GPUs.
        panel.render(container, panelCtx([e0, e1, e2, e3], false));
        expect(root.textContent).toContain("No GPU temperature telemetry");
        expect(root.textContent).not.toContain("60°C / 140°F");

        // Rewind cursor back to [e0, e1]: exact historical 25% + 60°C / 140°F restored.
        panel.render(container, panelCtx([e0, e1], false));
        expect(root.textContent).toContain("25%");
        expect(root.textContent).toContain("60°C / 140°F");
    });

    it("neutralizes XSS payloads, BiDi overrides, and non-coerced malformed counters", () => {
        const maliciousPayload = "<img src=x onerror=alert(1)>\u202E<script>evil()</script>";
        const ev = makeEvent(
            0,
            "orrery.training.fleet",
            {
                experts: [
                    { id: "E0", tokensProcessed: "1000", targetTokens: 1000, tokensPerSecond: "50" },
                    { id: "__proto__", tokensProcessed: 500, targetTokens: 1000 },
                    { id: "constructor", tokensProcessed: 500, targetTokens: 1000 },
                ],
                gpus: [
                    { id: "gpu:xss", label: maliciousPayload, temperatureC: 55 },
                ],
            },
            {
                producer: {
                    name: "synthetic-fixture",
                    version: "0.1.0",
                    node_id: "main",
                    synthetic: true,
                },
            },
        );

        const selection = selectOrreryTrainingFleetSelection([ev]);
        expect(selection.synthetic).toBe(true);
        const derived = deriveOrreryTrainingFleet(selection.snapshot);
        // String counters are never coerced to numbers, and prototype keys are ignored.
        expect(derived.knownExpertCount).toBe(0);
        expect(derived.tokensProcessed).toBe(0);

        const panel = createObservatoryTrainingFleetPanel();
        const { container, root } = createFakeDom();
        panel.render(container, panelCtx([ev], false));

        // Synthetic producer automatically surfaces Synthetic data badge even when ctx.synthetic is false.
        expect(root.textContent).toContain("Synthetic data");
        // Zero <img> or <script> elements created; BiDi override U+202E stripped; payload stays literal text.
        expect(collectNodes(root, (n) => n.tagName === "IMG" || n.tagName === "SCRIPT")).toEqual([]);
        expect(root.textContent).not.toContain("\u202E");
        expect(root.textContent).toContain("<img src=x onerror=alert(1)><script>evil()</script>");
        expect(root.textContent).toContain("55°C / 131°F");
    });
});
