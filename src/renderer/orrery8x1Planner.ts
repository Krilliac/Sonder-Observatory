import {
    ORRERY_8X1_CONTEXTS,
    classLruCacheBadge,
    orrery8x1PlacementMatrix,
} from "../query/orrery8x1Placement";
import { h } from "./dom";

export interface Orrery8x1PlannerRenderOptions {
    readonly classLruHits?: unknown;
    readonly classLruRequests?: unknown;
}

export function renderOrrery8x1Planner(options: Orrery8x1PlannerRenderOptions = {}): HTMLDetailsElement {
    const context = h(
        "select",
        { "data-testid": "orrery-8x1-context" },
        ...ORRERY_8X1_CONTEXTS.map((tokens) =>
            h("option", { value: tokens, text: `${tokens / 1024}K`, selected: tokens === 32768 }),
        ),
    );
    context.value = "32768";
    const lruBadge = classLruCacheBadge(options.classLruHits, options.classLruRequests);
    const body = h("tbody");
    const plans = orrery8x1PlacementMatrix();
    const renderRows = (): void => {
        const selectedContext = Number(context.value) || 32768;
        const rows = plans
            .filter((plan) => plan.context === selectedContext)
            .map((plan) =>
                h(
                    "tr",
                    {},
                    h("th", { scope: "row", text: plan.tier }),
                    h("td", { text: plan.placement === "full" ? "Full GPU" : "Hybrid" }),
                    h("td", { "data-budget-status": plan.vramBadge.status, text: plan.vramBadge.text }),
                    h("td", { "data-budget-status": plan.commitBadge.status, text: plan.commitBadge.text }),
                    h("td", { class: "mono", text: plan.placement === "hybrid" ? plan.cacheRecommendation : "Off" }),
                    h("td", { text: plan.modeledOnly ? "Layout only" : "Backbone profile" }),
                ),
            );
        if (typeof body.replaceChildren === "function") {
            body.replaceChildren(...rows);
        } else {
            while (body.firstChild) {
                body.removeChild(body.firstChild);
            }
            for (const row of rows) {
                body.appendChild(row);
            }
        }
    };
    context.addEventListener("change", renderRows);
    renderRows();
    return h(
        "details",
        { class: "panel", "data-testid": "orrery-8x1-planner" },
        h("summary", { text: "Orrery-MoE-8x1 residency planner" }),
        h("p", {
            class: "muted small",
            text: "Estimates for one slot, F16 KV and a 128-token batch. Host budget uses 31 GiB RAM and a 36 GiB commit limit. Check current host and GPU headroom before deployment.",
        }),
        h(
            "div",
            { class: "row" },
            h("label", {}, "Context ", context),
            h("span", {
                class: "badge mono",
                "data-testid": "orrery-8x1-classlru-badge",
                "data-badge-status": lruBadge.status,
                text: lruBadge.text,
            }),
        ),
        h(
            "div",
            { class: "table-wrap", tabindex: 0, role: "region", "aria-label": "Residency estimates" },
            h(
                "table",
                { class: "events" },
                h(
                    "thead",
                    {},
                    h(
                        "tr",
                        {},
                        ...["Tier", "Placement", "GPU budget", "Host budget", "ClassLRU cache", "Profile"].map((text) =>
                            h("th", { scope: "col", text }),
                        ),
                    ),
                ),
                body,
            ),
        ),
    );
}
