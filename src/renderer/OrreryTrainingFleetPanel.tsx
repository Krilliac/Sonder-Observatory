import {
    deriveOrreryTrainingFleet,
    formatEta,
    type ExpertTrainingState,
    type OrreryTrainingFleetSnapshot,
} from "./orreryTrainingFleetModel";
import "./OrreryTrainingFleetPanel.css";

export const ORRERY_TRAINING_FLEET_PANEL_ID = "orrery-training-fleet";

export interface OrreryTrainingFleetPanelProps {
    readonly snapshot: OrreryTrainingFleetSnapshot;
    /** The host sets this for generated/demo data, following Observatory's fixture convention. */
    readonly synthetic?: boolean;
    /** Optional document reference so headless/iframe hosts do not depend on global document. */
    readonly ownerDocument?: Document;
}

export interface OrreryTrainingFleetPanelInput {
    readonly snapshot: OrreryTrainingFleetSnapshot;
    readonly synthetic?: boolean;
}

const countFormat = new Intl.NumberFormat("en-US");

function percent(value: number | null): string {
    return value === null ? "—" : `${Math.round(value * 10) / 10}%`;
}

function tokenCount(value: number | null): string {
    return value === null ? "—" : countFormat.format(value);
}

const stateLabel: Record<ExpertTrainingState, string> = {
    "awaiting-data": "Awaiting data",
    "no-rate": "Rate unavailable",
    "rate-reported": "Rate reported",
    complete: "Complete",
};

/** Plain-DOM panel: the host supplies telemetry; this view never polls a device. */
export function OrreryTrainingFleetPanel({
    snapshot,
    synthetic = false,
    ownerDocument,
}: OrreryTrainingFleetPanelProps): HTMLElement {
    const doc = ownerDocument ?? document;

    function el<K extends keyof HTMLElementTagNameMap>(
        tag: K,
        className?: string,
        text?: string,
    ): HTMLElementTagNameMap[K] {
        const node = doc.createElement(tag);
        if (className) {
            node.className = className;
        }
        if (text !== undefined) {
            node.textContent = text;
        }
        return node;
    }

    function metric(label: string, value: string): HTMLDivElement {
        const item = el("div", "orrery-fleet-metric");
        item.append(el("dt", "orrery-fleet-metric-label", label), el("dd", "orrery-fleet-metric-value", value));
        return item;
    }

    function progress(value: number, label: string): HTMLProgressElement {
        const bar = el("progress", "orrery-fleet-progress");
        bar.max = 100;
        bar.value = value;
        bar.setAttribute("aria-label", label);
        return bar;
    }

    const view = deriveOrreryTrainingFleet(snapshot);
    const root = el("section", "orrery-fleet-panel");
    root.setAttribute("data-testid", ORRERY_TRAINING_FLEET_PANEL_ID);
    root.setAttribute("aria-label", "Orrery training fleet");

    const header = el("header", "orrery-fleet-header");
    const heading = el("div");
    heading.append(
        el("p", "orrery-fleet-eyebrow", "ORRERY · TRAINING"),
        el("h2", "orrery-fleet-title", "Expert fleet E0–E31"),
        el("p", "orrery-fleet-subtitle", "Reported token progress and current-rate estimates"),
    );
    header.append(heading);
    if (synthetic) {
        header.append(el("span", "orrery-fleet-synthetic", "Synthetic data"));
    }
    root.append(header);

    const summary = el("section", "orrery-fleet-summary");
    summary.setAttribute("aria-label", "Fleet summary");
    const summaryMetrics = el("dl", "orrery-fleet-metrics");
    summaryMetrics.append(
        metric("Experts complete", `${view.completedExpertCount} / 32`),
        metric("Experts reporting", `${view.knownExpertCount} / 32`),
        metric("Fleet progress", percent(view.progressPercent)),
        metric("Reported tokens", tokenCount(view.tokensProcessed)),
        metric("Target tokens", tokenCount(view.targetTokens)),
        metric("Fleet ETA", formatEta(view.etaSeconds)),
    );
    summary.append(summaryMetrics);
    if (view.progressPercent !== null) {
        summary.append(progress(view.progressPercent, `Fleet ${percent(view.progressPercent)} complete`));
    }
    summary.append(el(
        "p",
        "orrery-fleet-note",
        "Fleet progress needs valid counters and targets for all 32 experts. ETA assumes every unfinished expert continues in parallel at its reported rate.",
    ));
    root.append(summary);

    const thermal = el("section", "orrery-fleet-thermal");
    thermal.setAttribute("aria-label", "GPU temperatures");
    thermal.append(el("h3", "orrery-fleet-section-title", "GPU temperatures"));
    if (view.gpus.length === 0) {
        thermal.append(el("p", "orrery-fleet-empty", "No GPU temperature telemetry"));
    } else {
        const readings = el("dl", "orrery-fleet-gpus");
        for (const gpu of view.gpus) {
            const item = el("div", "orrery-fleet-gpu");
            item.append(
                el("dt", "orrery-fleet-gpu-label", gpu.label),
                el("dd", "orrery-fleet-gpu-value", gpu.temperature),
            );
            readings.append(item);
        }
        thermal.append(readings);
    }
    root.append(thermal);

    const roster = el("section", "orrery-fleet-roster");
    roster.setAttribute("aria-label", "Expert progress");
    roster.append(el("h3", "orrery-fleet-section-title", "Expert progress"));
    const scroll = el("div", "orrery-fleet-table-wrap");
    scroll.tabIndex = 0;
    scroll.setAttribute("role", "region");
    scroll.setAttribute("aria-label", "Scrollable expert progress table");
    const table = el("table", "orrery-fleet-table");
    const caption = el("caption", "orrery-fleet-caption", "Progress and ETA for each expert, E0 through E31");
    const thead = el("thead");
    const headings = el("tr");
    for (const title of ["Expert", "Status", "Tokens", "Progress", "ETA"]) {
        const th = el("th", undefined, title);
        th.scope = "col";
        headings.append(th);
    }
    thead.append(headings);
    const tbody = el("tbody");
    for (const expert of view.experts) {
        const row = el("tr", `orrery-fleet-state-${expert.state}`);
        const id = el("th", "orrery-fleet-expert-id", expert.id);
        id.scope = "row";
        const status = el("td", "orrery-fleet-status", stateLabel[expert.state]);
        const tokens = el(
            "td", "orrery-fleet-tokens",
            `${tokenCount(expert.tokensProcessed)} / ${tokenCount(expert.targetTokens)}`,
        );
        const progressCell = el("td", "orrery-fleet-progress-cell");
        if (expert.progressPercent === null) {
            progressCell.append(el("span", "orrery-fleet-unavailable", "—"));
        } else {
            progressCell.append(
                progress(expert.progressPercent, `${expert.id} ${percent(expert.progressPercent)} complete`),
                el("span", "orrery-fleet-progress-text", percent(expert.progressPercent)),
            );
        }
        const eta = el("td", "orrery-fleet-eta", formatEta(expert.etaSeconds));
        row.append(id, status, tokens, progressCell, eta);
        tbody.append(row);
    }
    table.append(caption, thead, tbody);
    scroll.append(table);
    roster.append(scroll);
    root.append(roster);
    return root;
}

/** Replaces only the host container's children when a new snapshot arrives. */
export function renderOrreryTrainingFleetPanel(
    container: HTMLElement,
    snapshot: OrreryTrainingFleetSnapshot,
    options: { readonly synthetic?: boolean; readonly ownerDocument?: Document } = {},
): void {
    container.replaceChildren(
        OrreryTrainingFleetPanel({
            snapshot,
            synthetic: options.synthetic,
            ownerDocument: options.ownerDocument ?? container.ownerDocument,
        }),
    );
}

/** Structurally implements ObservatoryPanel using visible replay events only. */
export function createOrreryTrainingFleetPanel<Event>(
    select: (visible: readonly Event[]) => OrreryTrainingFleetPanelInput,
) {
    return {
        id: ORRERY_TRAINING_FLEET_PANEL_ID,
        title: "Orrery training fleet (E0–E31)",
        render(container: HTMLElement, ctx: { readonly visible: readonly Event[]; readonly synthetic: boolean }): void {
            const selected = select(ctx.visible);
            renderOrreryTrainingFleetPanel(container, selected.snapshot, {
                synthetic: ctx.synthetic || selected.synthetic === true,
                ownerDocument: container.ownerDocument,
            });
        },
    };
}
