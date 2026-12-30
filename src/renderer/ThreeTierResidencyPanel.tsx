/** Observatory uses native DOM cards. A React host can supply React.createElement
 * to the same component without making React a dependency of the renderer. */
import {
    NODE1_PEER,
    PLAN_LAYERS,
    threeTierResidencyModel,
    type LayerLinkHealth,
    type ResidencyTier,
    type ShardUsage,
} from "./threeTierResidencyModel";

export const THREE_TIER_RESIDENCY_PANEL_ID = "three-tier-residency";

export interface ResidencyInputs {
    /** A single planner result's plan. Untrusted JSON is checked in the model. */
    plan?: unknown;
    /** Optional LayerLinkSample at the current cursor, never inferred from the plan. */
    link?: unknown;
    /** Optional event-level synthetic flag, combined with PanelContext.synthetic. */
    synthetic?: boolean;
}

type Style = Record<string, string>;
type Attributes = Record<string, string | number | Style>;
type CreateElement<T> = (tag: string, attributes: Attributes, ...children: (T | string | null)[]) => T;

const tiers = {
    vram: { title: "Tier 1 · VRAM", label: "hot", color: "var(--semantic-token, Highlight)" },
    ram: { title: "Tier 2 · DDR5 RAM", label: "warm", color: "var(--semantic-attention, VisitedText)" },
    nvme: { title: "Tier 3 · NVMe", label: "cold", color: "var(--semantic-activation, LinkText)" },
};
const linkLabels = {
    up: ["Up", "textSuccess"],
    degraded: ["Degraded", "textWarning"],
    down: ["Down", "textError"],
    stale: ["Stale sample", "textWarning"],
    unknown: ["No sample", "muted"],
    invalid: ["Invalid link sample", "textError"],
} as const;

// Standalone layout for hosts without Observatory CSS. Zero specificity keeps
// renderer/styles.css and gpuCards.css in control when they are present.
const fallbackStyles = `
:where(.three-tier-residency) {
    display: grid; gap: 12px; padding: 12px; font-family: var(--font-family-sans, system-ui);
    font-size: var(--font-size-md, 14px); color: var(--color-text, CanvasText); background: var(--color-surface, Canvas);
    font-variant-numeric: tabular-nums;
}
:where(.three-tier-residency h3, .three-tier-residency h4) { margin: 0; }
:where(.three-tier-residency .gpu-card-header, .three-tier-residency .gpu-summary,
       .three-tier-residency .gpu-pool-head, .three-tier-residency .gpu-node-title-row) {
    display: flex; gap: 8px; flex-wrap: wrap; align-items: center; justify-content: space-between;
}
:where(.three-tier-residency .gpu-pool-banner) {
    display: grid; gap: 6px; padding: 10px; border: 1px solid GrayText; border-radius: 6px;
}
:where(.three-tier-residency .gpu-device-list) { list-style: none; margin: 0; padding: 0; }
:where(.three-tier-residency .gpu-device-row) { display: grid; gap: 4px; padding-top: 8px; }
:where(.three-tier-residency .gpu-vram-bar, .three-tier-residency .gpu-pool-bar) {
    display: flex; height: 8px; border-radius: 4px; overflow: hidden; background: ButtonFace;
}
:where(.three-tier-residency .gpu-device-detail, .three-tier-residency .gpu-chart-meta) {
    font-size: 12px; overflow-wrap: anywhere;
}
`;

// Match renderer/format.ts and gpuCards.css without a dependency on the app tree.
function fmtBytes(bytes: number): string {
    const units = ["B", "KiB", "MiB", "GiB", "TiB"];
    let i = 0;
    while (bytes >= 1024 && i < units.length - 1) {
        bytes /= 1024;
        i++;
    }
    return `${bytes.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function fmtMs(ms: number): string {
    return ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${ms.toFixed(ms < 10 ? 1 : 0)} ms`;
}

function fmtUsage(percent: number): string {
    if (percent > 0 && percent < 1) return "<1%";
    if (percent > 99 && percent < 100) return ">99%";
    return `${percent.toFixed(0)}%`;
}

function linkText(link: LayerLinkHealth, synthetic: boolean): string {
    const details: string[] = [];
    if (link.ageMs !== null) {
        details.push(link.synthetic || synthetic ? "Synthetic link" : "Reported link", `age ${fmtMs(link.ageMs)}`);
    }
    if (link.rttMs !== null) details.push(`RTT ${fmtMs(link.rttMs)}`);
    return details.join(" · ");
}

export interface ThreeTierResidencyPanelProps<T> extends ResidencyInputs {
    createElement: CreateElement<T>;
    /** A synthetic replay must never be labelled as a reported link. */
    synthetic?: boolean;
}

export function ThreeTierResidencyPanel<T>({ plan, link, synthetic = false, createElement: h }: ThreeTierResidencyPanelProps<T>): T {
    const model = threeTierResidencyModel(plan, link);
    const [status, tone] = linkLabels[model.link.state];
    const details = linkText(model.link, synthetic);
    const ready = model.state === "ready";

    function deviceRow(device: ShardUsage, id: ResidencyTier["id"]): T {
        const { host, shards, bytes, referenceBytes } = device;
        const percent = (100 * bytes) / referenceBytes;
        const usage = `${fmtBytes(bytes)} / ${fmtBytes(referenceBytes)}`;
        const basis = id === "nvme" ? "cold share of library" : "cache budget";
        return h(
            "li", { className: "gpu-device-row" },
            h("div", { className: "gpu-summary" },
                h("span", { className: "gpu-device-name" }, id === "vram" ? device.device : host),
                h("span", { className: "gpu-device-usage" }, `${shards} ${shards === 1 ? "shard" : "shards"}`)),
            h("div", {
                className: "gpu-vram-bar",
                role: "progressbar",
                "aria-label": `${host} · ${tiers[id].title} · ${basis}`,
                "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": percent,
                "aria-valuetext": `${usage} · ${fmtUsage(percent)}`,
            }, h("span", {
                className: "gpu-vram-fill",
                style: { width: `${percent}%`, background: tiers[id].color },
            })),
            h("div", { className: "gpu-device-detail" }, `${usage} · ${fmtUsage(percent)}`),
        );
    }

    function tierCard(tier: ResidencyTier): T {
        const { id, experts, bytes, referenceBytes, devices } = tier;
        const { title, label, color } = tiers[id];
        const basis = id === "nvme" ? "cold / library" : "used / budget";
        return h(
            "section", {
                className: "gpu-pool-banner", "data-tier": id, "aria-label": title,
                style: { minWidth: "0", borderTop: `2px solid ${color}` },
            },
            h("h4", { className: "gpu-device-name" }, title),
            h("div", { className: "gpu-pool-summary" }, `${experts} ${label} ${experts === 1 ? "expert" : "experts"}`),
            h("div", { className: "gpu-device-detail" }, `${fmtBytes(bytes)} / ${fmtBytes(referenceBytes)} · ${basis}`),
            h("ul", { className: "gpu-device-list", "aria-label": `${title} shards` },
                ...devices.map((device) => deviceRow(device, id))),
        );
    }

    return h(
        "article", { className: "gpu-card card three-tier-residency", "data-testid": "three-tier-residency", "data-state": model.state },
        h("style", {}, fallbackStyles),
        h("header", { className: "gpu-card-header" },
            h("div", { className: "gpu-node-title-row" },
                h("h3", {}, "Expert residency"),
                ready ? h("span", { className: "gpu-device-pill mono" }, `${model.experts} experts · ${model.quant}`) : null),
            ready ? h("span", { className: "tag tag-synthetic" }, "Synthetic preload plan") : null),
        ready ? h("div", {
            style: {
                display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 15rem), 1fr))",
                gap: "var(--space-4, 8px)",
            },
        }, ...model.tiers.map(tierCard)) : h("p", {
            className: "gpu-identity", style: { color: model.state === "missing" ? "var(--color-muted)" : "var(--color-textError)" },
        }, model.state === "missing" ? "No residency plan at this cursor." :
            model.state === "invalid-split" ? "Invalid layer split. Check layer coverage and shard sizes." :
                "Invalid residency plan. Check device budgets, counts and bytes."),
        h("section", { className: "gpu-pool-banner", "aria-label": "Layer split and Node1 link" },
            h("div", { className: "gpu-card-header" },
                h("h4", { className: "gpu-device-name" }, ready ? `Layer split · ${PLAN_LAYERS} contiguous layers` : "Layer split unavailable"),
                h("div", { className: "gpu-pool-head", "data-link-state": model.link.state },
                    h("span", { className: "mono" }, `Node1 · ${NODE1_PEER}`),
                    h("strong", { style: { color: `var(--color-${tone})` } }, status),
                    details ? h("span", { className: "gpu-device-detail" }, details) : null)),
            ready ? h("div", { className: "gpu-pool-bar", "aria-hidden": "true" },
                ...model.stages.map((stage, i) => h("span", {
                    className: "gpu-pool-seg",
                    style: { width: `${(100 * stage.layers) / PLAN_LAYERS}%`, background: i ? tiers.nvme.color : tiers.vram.color },
                }))) : null,
            ready ? h("div", { className: "gpu-card-header" },
                ...model.stages.map((stage) => h("span", { className: "gpu-device-usage" },
                    `${stage.device} · L${stage.first}–${stage.last} (${stage.layers})`))) : null),
        ready ? h("div", { className: "gpu-chart-meta" },
            `Preload · ${model.sizeSource} sizing · The slower shard sets each expert’s tier. NVMe bars show the cold share of the local library.`) : null,
    );
}

/** Structurally implements ObservatoryPanel. The host selects a snapshot from
 * visible events only. No new event name, transport or polling is required. */
export function createThreeTierResidencyPanel<Event>(select: (visible: readonly Event[]) => ResidencyInputs) {
    return {
        id: THREE_TIER_RESIDENCY_PANEL_ID,
        title: "Expert residency",
        render(container: HTMLElement, ctx: { visible: readonly Event[]; synthetic: boolean }): void {
            const h: CreateElement<HTMLElement> = (tag, attributes, ...children) => {
                const element = container.ownerDocument.createElement(tag);
                for (const [name, value] of Object.entries(attributes)) {
                    if (name === "style") Object.assign(element.style, value);
                    else element.setAttribute(name === "className" ? "class" : name, String(value));
                }
                for (const child of children) {
                    if (child !== null) element.append(child);
                }
                return element;
            };
            const selected = select(ctx.visible);
            container.replaceChildren(
                ThreeTierResidencyPanel({
                    plan: selected.plan,
                    link: selected.link,
                    synthetic: ctx.synthetic || selected.synthetic === true,
                    createElement: h,
                }),
            );
        },
    };
}
