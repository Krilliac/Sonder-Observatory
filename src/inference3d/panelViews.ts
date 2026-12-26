/**
 * HUD, side-rail, capabilities, notices, legend, camera-control, and projected
 * label DOM renderers for the 3D Inference tab.
 */
import { instanceMark, LINKED_MARK, RUN_LEGEND, STRUCTURE_LEGEND, STRUCTURE_SHORT, structureClause } from "../focus/words";
import { formatCopyGateText, formatSharedPrefixReadout } from "../query/sharedPrefix";
import { hasLinkedRuns, layerRunNumbers } from "./derive";
import { h } from "../renderer/dom";
import type { PanelAvailability, PipelineModel, ProbabilityBasis, ProducerCapabilities } from "./model";
import type { PipelineCore } from "./model";
import { STAGES } from "./model";
import type { ProjectedLabel } from "./scene";
import type { RidgeWords } from "./tokenRidge";

export type CameraNudgeAction = "left" | "right" | "up" | "down" | "in" | "out";
export type CameraAction = CameraNudgeAction | "reset" | "ridge";

const STATUS_WORD: Record<PanelAvailability["status"], string> = {
    available: "available",
    unavailable: "not available",
    waiting: "waiting for data",
    "not-applicable": "not applicable",
};

const MAX_OUTPUT_ROWS = 10;
/** Maximum layer buttons rendered in the stage rail (selected/linked layer outside the slice is appended). */
export const MAX_STAGE_RAIL_LAYERS = 128;
/** Maximum distinct layer label sizes cached per container. */
export const MAX_LAYER_LABEL_CACHE = 512;
/** Maximum unseen layer labels measured via hidden DOM probes in one frame. */
export const MAX_LABEL_PROBES_PER_FRAME = 128;
/** Maximum projected DOM label spans rendered simultaneously. */
export const MAX_PROJECTED_LABELS = 160;

export function fmtRate(r: number): string {
    return r === 0 ? "idle" : `${r < 10 ? r.toFixed(1) : Math.round(r)}/s`;
}

export function fmtBytes(n: number | null): string {
    return n === null ? "? B" : `${n} B`;
}

export function fmtMs(n: number | null): string {
    return n === null ? "—" : n < 1000 ? `${Math.round(n)} ms` : `${(n / 1000).toFixed(2)} s`;
}

/** Drops null/false children (replaceChildren rejects them). */
export function nodes(...items: (Node | string | null | false | undefined)[]): (Node | string)[] {
    return items.filter((x): x is Node | string => x !== null && x !== false && x !== undefined);
}

/** Plain text with `code` spans rendered as <code>. */
export function richText(text: string): (Node | string)[] {
    return text.split(/(`[^`]+`)/).map((part) => (part.startsWith("`") && part.endsWith("`") ? h("code", { text: part.slice(1, -1) }) : part));
}

export function createCameraControls(onAction: (action: CameraAction) => void): HTMLElement {
    const cameraButtons = h(
        "div",
        { class: "i3d-camera", role: "group", "aria-label": "Camera" },
        ...(
            [
                ["left", "Rotate left", "⟲"],
                ["right", "Rotate right", "⟳"],
                ["up", "Tilt up", "↑"],
                ["down", "Tilt down", "↓"],
                ["in", "Zoom in", "+"],
                ["out", "Zoom out", "−"],
            ] as const
        ).map(([action, label, glyph]) =>
            h("button", { type: "button", class: "small i3d-cam-btn", "data-camera": action, "aria-label": label, title: label, text: glyph }),
        ),
        h("button", { type: "button", class: "small", "data-camera": "reset", text: "Reset view" }),
        // Hidden and pressed by the panel from `ridgeWords` (./tokenRidge): shown only while there is a scene and more than one row.
        h("button", {
            type: "button",
            class: "small i3d-ridge-btn",
            "data-camera": "ridge",
            "aria-pressed": "false",
            title: "Token alternatives close up (press again or Reset view for the pipeline)",
            hidden: true,
            text: "Token alternatives",
        }),
    );
    cameraButtons.addEventListener("click", (ev) => {
        const action = (ev.target as HTMLElement).closest<HTMLElement>("[data-camera]")?.dataset.camera as CameraAction | undefined;
        if (action) {
            onAction(action);
        }
    });
    return cameraButtons;
}

/** First non-available reason of a panel across producers that can have internals (not Runtime). */
function reasonFor(model: PipelineModel, panel: PanelAvailability["panel"]): { text: string; status: PanelAvailability["status"] }[] {
    const out: { text: string; status: PanelAvailability["status"] }[] = [];
    for (const c of model.capabilities) {
        const p = c.panels.find((x) => x.panel === panel);
        if (!p || p.status === "available" || p.status === "not-applicable") {
            continue;
        }
        out.push({ text: model.capabilities.length > 1 ? `${c.producer} @ ${c.nodeId}: ${p.reason}` : p.reason, status: p.status });
    }
    return out;
}

export function renderCapabilities(container: HTMLElement, model: PipelineModel): void {
    const producers = model.capabilities;
    const kvByStream =
        producers.length > 0 && model.kvPools.length > 0
            ? new Map(model.kvPools.map((k) => [k.stream, k]))
            : null;
    const chip = (p: PanelAvailability) =>
        h(
            "li",
            { class: "i3d-chip", "data-status": p.status, "data-panel": p.panel },
            h("span", { class: "i3d-chip-label", text: p.label }),
            h("span", { class: "i3d-chip-status", text: STATUS_WORD[p.status] }),
        );
    const row = (c: ProducerCapabilities) => {
        const backend = c.backends.length > 0 ? c.backends.join(", ") : "backend not named";
        const caps = c.backends
            .map((b) => (Object.hasOwn(c.backendCapabilities, b) ? c.backendCapabilities[b] : undefined))
            .filter((x) => x !== undefined)
            .map((x) => `${x!.capabilities.join(", ") || "none"} (${x!.source})`)
            .join("; ");
        const reasons = c.panels.filter((p) => p.status !== "available");
        const sharedPrefix = kvByStream?.get(c.stream)?.sharedPrefix;
        return h(
            "div",
            { class: "i3d-caps-row", "data-producer": `${c.producer}@${c.nodeId}` },
            h(
                "div",
                { class: "i3d-caps-who" },
                h("strong", { text: `${c.producer} @ ${c.nodeId}` }),
                c.synthetic ? h("span", { class: "tag tag-synthetic", text: "synthetic" }) : null,
                h("span", { class: "muted small", text: ` ${backend}${caps ? ` · capabilities: ${caps}` : ""} · level ${c.level ?? "unknown"}` }),
                sharedPrefix
                    ? h("span", { class: "tag", "data-testid": "shared-prefix-badge", text: formatSharedPrefixReadout(sharedPrefix) })
                    : null,
            ),
            h("ul", { class: "i3d-chips", "aria-label": `Panels for ${c.producer} at ${c.nodeId}` }, ...c.panels.map(chip)),
            reasons.length > 0
                ? h(
                      "details",
                      { class: "i3d-reasons" },
                      h("summary", { text: `Why ${reasons.length} panel${reasons.length === 1 ? " is" : "s are"} not showing data` }),
                      h("ul", {}, ...reasons.map((p) => h("li", { "data-panel": p.panel }, h("strong", { text: `${p.label}: ` }), ...richText(p.reason)))),
                  )
                : null,
        );
    };
    container.replaceChildren(
        h("h3", { id: "i3d-caps-title", text: "Capabilities" }),
        producers.length === 0
            ? h("p", { class: "muted small", text: "No producer events at the cursor yet." })
            : h("div", { class: "i3d-caps-rows" }, ...producers.map(row)),
    );
}

export function renderNotices(container: HTMLElement, model: PipelineModel, webgl: boolean): void {
    const items: HTMLElement[] = [];
    if (!model.hasLayers) {
        const reasons = reasonFor(model, "layers");
        const text = reasons.length > 0 ? reasons.map((r) => r.text) : ["no producer at the cursor sends backend.layer.* events"];
        items.push(
            h(
                "div",
                { class: "i3d-notice", role: "note", "data-notice": "layers" },
                h("strong", { text: "Layer internals: not available. " }),
                "The scene shows the reported request pipeline instead of model layers.",
                h("ul", {}, ...text.map((t) => h("li", {}, ...richText(t)))),
            ),
        );
    }
    if (!webgl) {
        items.unshift(
            h(
                "div",
                { class: "i3d-notice", role: "note", "data-notice": "webgl" },
                h("strong", { text: "WebGL 2 is unavailable in this browser. " }),
                "Showing a 2D summary of the same pipeline; the entity table below lists every entity.",
            ),
        );
    }
    container.replaceChildren(...items);
}

export function renderStageRail(
    container: HTMLElement,
    model: PipelineModel | null,
    selected: string | null,
    onSelect: (id: string) => void,
    linked: string | null = null,
): void {
    if (!model) {
        return;
    }
    // The planes of several named models stand in one list: each then says whose it is.
    const severalModels = new Set(model.layers.map((l) => l.model ?? "")).size > 1;
    // Two instances of one name have a run of planes each: each plane then says which run it is of.
    const runNumbers = layerRunNumbers(model.layers);
    const items: HTMLElement[] = [];
    for (const s of model.stages) {
        const def = STAGES.find((d) => d.id === s.id)!;
        const id = `stage:${s.id}`;
        const holding =
            s.id === "output"
                ? `${s.requests} finished${s.cancelledRequests ? ` (${s.cancelledRequests} cancelled)` : ""}`
                : `${s.requests} in flight`;
        const btn = h(
            "button",
            { type: "button", class: "i3d-stage-btn", "data-entity": id, "aria-pressed": selected === id ? "true" : "false" },
            h("span", { class: "i3d-stage-name", text: s.label }),
            h("span", { class: "i3d-stage-meta", text: `${holding} · ${s.events} events · ${fmtRate(s.ratePerSec)}` }),
        );
        btn.title = `Placed by: ${def.evidence}`;
        btn.addEventListener("click", () => onSelect(id));
        const li = h("li", { "data-stage": s.id }, btn);
        if (s.id === "layers") {
            const layers = h("ol", { class: "i3d-layers", "aria-label": "Layers" });
            const shownLayers = model.layers.slice(0, MAX_STAGE_RAIL_LAYERS);
            const shownIds = new Set(shownLayers.map((l) => l.id));
            for (const pin of [selected, linked]) {
                if (pin && !shownIds.has(pin)) {
                    const extra = model.layers.find((l) => l.id === pin);
                    if (extra) {
                        shownLayers.push(extra);
                        shownIds.add(extra.id);
                    }
                }
            }
            for (const l of shownLayers) {
                const number = runNumbers.get(l.id);
                const ofName = severalModels && l.model !== null ? ` · ${l.model}` : "";
                const of = number === undefined ? ofName : `${ofName === "" ? " ·" : ofName} ${instanceMark(number)}`;
                const b = h("button", {
                    type: "button",
                    class: "i3d-layer-btn",
                    "data-entity": l.id,
                    "aria-pressed": selected === l.id ? "true" : "false",
                    text: l.structure ? `L${l.layer}${of} · ${STRUCTURE_SHORT}` : `L${l.layer}${of} · ${l.events} ev · ${fmtRate(l.ratePerSec)}`,
                });
                b.addEventListener("click", () => onSelect(l.id));
                // The layer the linked focus is on says so in words, beside its button.
                layers.append(
                    l.id === linked
                        ? h("li", { "data-linked": "true" }, b, h("span", { class: "tag i3d-linked", text: LINKED_MARK }))
                        : h("li", {}, b),
                );
            }
            const hiddenLayers = (model.layers.length - shownLayers.length) + (model.omittedLayers ?? 0);
            if (hiddenLayers > 0) {
                layers.append(h("li", { class: "muted small i3d-layers-more", text: `…and ${hiddenLayers} more layer(s) not listed` }));
            }
            li.append(layers);
        }
        items.push(li);
    }
    container.replaceChildren(...items);
    if (!model.hasLayers) {
        container.append(h("li", { class: "i3d-stage-absent muted small", text: "Layers: not reported (see Capabilities)" }));
    }
}

export function renderOutputFeed(
    container: HTMLElement,
    model: PipelineModel,
    relativeTime: (ns: number) => string,
    onSelect: (id: string) => void,
): void {
    const chunks = model.chunks.slice(-MAX_OUTPUT_ROWS).reverse();
    if (chunks.length === 0) {
        container.replaceChildren(h("p", { class: "muted small", text: "No output events at the cursor." }));
        return;
    }
    const withheld = chunks.some((c) => c.textWithheld) || chunks.every((c) => c.text === null);
    const reqById = new Map(model.requests.map((r) => [r.id, r]));
    const list = h(
        "ol",
        { class: "i3d-output-list", "aria-label": "Latest output events, newest first" },
        ...chunks.map((c) => {
            const r = c.requestEntityId ? reqById.get(c.requestEntityId) : undefined;
            const btn = h(
                "button",
                { type: "button", class: "i3d-output-row", "data-entity": c.id },
                h("span", { class: "i3d-output-req", text: `${r?.requestId ?? "no request"} #${c.index ?? "?"}` }),
                h("span", { class: "i3d-output-meta", text: `${c.unit} · ${fmtBytes(c.bytes)} · ${fmtMs(c.elapsedMs)} · ${relativeTime(c.ns)}` }),
                c.text !== null ? h("span", { class: "i3d-output-text", text: JSON.stringify(c.text) }) : null,
            );
            btn.addEventListener("click", () => onSelect(c.id));
            return h("li", {}, btn);
        }),
    );
    const note = withheld
        ? h("p", { class: "muted small", text: "Text is not shown: the producer's text capture policy does not allow it (sizes and timing only)." })
        : null;
    const chunkOnly = chunks.every((c) => c.tokens === null);
    container.replaceChildren(
        ...nodes(
            list,
            note,
            chunkOnly
                ? h("p", {
                      class: "muted small",
                      text: "Unit chunk: a backend-streamed piece of text; its token count is not reported (see backend completion tokens on the request).",
                  })
                : null,
        ),
    );
}

const PROBABILITY_BASIS_LABEL: Record<ProbabilityBasis, string> = {
    post_sampling: "post-sampling",
    pre_sampling: "pre-sampling",
};

export function fmtProbabilityBasis(basis: ProbabilityBasis | null): string | null {
    return basis ? PROBABILITY_BASIS_LABEL[basis] : null;
}

export function renderProbabilities(container: HTMLElement, model: PipelineModel, onSelect: (id: string) => void): void {
    const latest = model.tokens.at(-1);
    if (!latest) {
        const reasons = reasonFor(model, "probabilities");
        const waiting = reasons.length > 0 && reasons.every((r) => r.status === "waiting");
        container.replaceChildren(
            h(
                "div",
                { class: "i3d-unavailable", "data-panel": "probabilities" },
                h("strong", { text: waiting ? "Waiting for data." : "Not available." }),
                h(
                    "ul",
                    {},
                    ...(reasons.length > 0 ? reasons : [{ text: "no token event with a probability at the cursor", status: "unavailable" as const }]).map(
                        (r) => h("li", {}, ...richText(r.text)),
                    ),
                ),
            ),
        );
        return;
    }
    const bar = (label: string, p: number, testid: string) =>
        h(
            "li",
            { class: "i3d-prob", "data-testid": testid },
            h("span", { class: "i3d-prob-label", text: label }),
            h(
                "span",
                { class: "i3d-prob-bar", "aria-hidden": "true" },
                h("span", { class: "i3d-prob-fill", style: `width:${Math.round(Math.min(1, Math.max(0, p)) * 100)}%` }),
            ),
            h("span", { class: "i3d-prob-value", text: p.toFixed(3) }),
        );
    const tokenLabel = latest.text !== null ? JSON.stringify(latest.text) : latest.tokenId !== null ? `token ${latest.tokenId}` : "sampled token";
    const basisLabel = fmtProbabilityBasis(latest.probabilityBasis);
    const alternatives = latest.alternatives;
    const altReasons = reasonFor(model, "alternatives");
    const hasEarlierAlternatives = model.tokens.some((t) => t.alternatives && t.alternatives.length > 0);
    const btn = h("button", { type: "button", class: "link-button", "data-entity": latest.id, text: `Token #${latest.index ?? "?"}: ${tokenLabel}` });
    btn.addEventListener("click", () => onSelect(latest.id));
    const header = basisLabel
        ? h(
              "div",
              { class: "i3d-prob-head" },
              btn,
              h("span", { class: "tag i3d-prob-basis", "data-testid": "prob-basis", "data-basis": latest.probabilityBasis!, text: basisLabel }),
          )
        : btn;
    const altFallback =
        altReasons.length > 0
            ? h(
                  "div",
                  { class: "i3d-unavailable", "data-panel": "alternatives" },
                  h("strong", { text: altReasons[0]!.status === "waiting" ? "Waiting for data. " : "Not available. " }),
                  ...richText(altReasons[0]!.text),
              )
            : hasEarlierAlternatives
              ? h(
                    "div",
                    { class: "i3d-unavailable", "data-panel": "alternatives" },
                    h("strong", { text: "Not emitted for this token. " }),
                    "candidates are bounded by stride or per-request cap",
                )
              : h(
                    "div",
                    { class: "i3d-unavailable", "data-panel": "alternatives" },
                    h("strong", { text: "Not available. " }),
                    "the producer does not report alternatives",
                );
    container.replaceChildren(
        ...nodes(
            header,
            latest.probability !== null
                ? h("ul", { class: "i3d-prob-list", "aria-label": "Sampled token probability" }, bar("probability", latest.probability, "prob-sampled"))
                : null,
            latest.probability !== null
                ? h("p", {
                      class: "muted small",
                      text:
                          latest.probability > 0
                              ? `log-probability ${Math.log(latest.probability).toFixed(3)} (derived: ln p)`
                              : "log-probability -inf (derived: ln p)",
                  })
                : null,
            latest.cplmCopyGate !== undefined
                ? h("ul", { class: "i3d-prob-list", "aria-label": "CPLM copy gate" }, bar("copy gate", latest.cplmCopyGate, "prob-copy-gate"))
                : null,
            latest.cplmCopyGate !== undefined
                ? h("p", { class: "muted small", "data-testid": "prob-copy-gate-detail", text: formatCopyGateText(latest.cplmCopyGate) })
                : null,
            h("h4", { text: "Top alternatives" }),
            alternatives
                ? h(
                      "ol",
                      { class: "i3d-prob-list", "aria-label": "Top alternatives" },
                      ...alternatives
                          .slice(0, 5)
                          .map((a, i) =>
                              bar(
                                  a.text !== null ? JSON.stringify(a.text) : a.tokenId !== null ? `token ${a.tokenId}` : "?",
                                  a.probability,
                                  `prob-alt-${i}`,
                              ),
                          ),
                  )
                : altFallback,
        ),
    );
}

/**
 * The scene legend. With `ridge` null (the default, and every view but "Token alternatives") it is the pipeline's
 * own legend, read from `model` alone. With the words of the "Token alternatives" view it leaves out the entry for
 * the bars beside Output, which that view does not draw, and adds that view's entries as they are given.
 */
export function renderLegend(container: HTMLElement, model: PipelineCore, ridge: RidgeWords | null = null, linkedText = ""): void {
    const item = (swatch: string, text: string) => h("li", {}, h("span", { class: `swatch i3d-sw ${swatch}`, "aria-hidden": "true" }), text);
    const stageNames = model.stages.map((s) => s.label).join(" → ");
    const pipelineOnly = (swatch: string, text: string) => (ridge === null ? item(swatch, text) : null);
    container.replaceChildren(
        ...nodes(
            item("i3d-sw-depth", `Depth, left to right: ${stageNames}`),
            item("i3d-sw-lane", "Row: one model on one node; bands group nodes"),
            item("i3d-sw-active", "Sphere: an inference request in flight"),
            item("i3d-sw-runtime", "Sphere: a Runtime turn in flight; line to the inference request it caused"),
            item("i3d-sw-completed", "Completed request"),
            item("i3d-sw-failed", "Failed request"),
            item("i3d-sw-cancelled", "Cancelled request"),
            item("i3d-sw-size", "Sphere size: backend-reported tokens (completion, else prompt; smallest when not reported)"),
            item("i3d-sw-chunk", "Small point: a sampled output event; size = bytes; drifts to Output and fades over 8 s"),
            item("i3d-sw-pulse", "Plane outline pulse: stage event rate over the last 5 s (steady when idle or with reduced motion)"),
            item("i3d-sw-age", "Opacity: age since the request finished (fades over 60 s)"),
            item("i3d-sw-kv", "Box: logical KV pool per producer; fill = blocks in use / total (amber high, red critical)"),
            model.layers.some((l) => !l.structure) ? item("i3d-sw-layer", "Thin planes L0…Ln: backend.layer.* events; brightness = activation RMS when reported") : null,
            hasLinkedRuns(model) ? item("i3d-sw-run", RUN_LEGEND) : null,
            model.layers.some((l) => l.structure) ? item("i3d-sw-structure", STRUCTURE_LEGEND) : null,
            model.operators.length > 0 ? item("i3d-sw-op", "Cube above a layer: backend.operator.* (purple attention, cyan MLP, grey other)") : null,
            model.tokens.some((t) => t.alternatives)
                ? pipelineOnly("i3d-sw-prob", "Bars beside Output: top alternatives of the newest token that has a candidates event (length = probability)")
                : null,
            ...(ridge?.legend ?? []).map((entry) => item(entry.swatch, entry.text)),
            linkedText !== "" ? item("i3d-sw-linked", linkedText) : null,
            item("i3d-sw-selected", "Outline cube: the selected entity"),
        ),
    );
}

/**
 * The canvas summary. `ridgeClause` is the finished clause of the "Token alternatives" view (`ridgeWords`), empty in any other view.
 *
 * What the scene bounds left out (derive.ts MAX_ACTIVE_REQUESTS, MAX_LANES, MAX_REPORTED_LAYERS, MAX_OPERATORS) is
 * said once, beside the total it belongs to; without any of it the text is what it was before the bounds. A total
 * that is a lower bound (omittedLayersAtLeast, omittedOperatorsAtLeast) is worded "of at least N", never as exact.
 */
export function renderPipelineSummary(summaryEl: HTMLElement, canvasEl: HTMLCanvasElement, model: PipelineCore, ridgeClause = ""): void {
    // Every request in flight is counted, drawn or not (omittedActive), like the per-stage counts that follow.
    const drawnActive = model.requests.filter((r) => r.state === "active").length;
    const omittedActive = model.omittedActive ?? 0;
    const omittedPhysical = model.kvPools.reduce((sum, p) => sum + (p.omittedPhysical ?? 0), 0);
    const omittedLanes = model.omittedLanes ?? 0;
    const omittedLayers = model.omittedLayers ?? 0;
    const omittedOperators = model.omittedOperators ?? 0;
    const structure = structureClause(model.layers.filter((l) => l.structure).length);
    // With planes left out the count is said also when none is drawn (a model whose layer count does not fit).
    const layerClause =
        omittedLayers > 0
            ? `; ${model.layers.length} of ${model.omittedLayersAtLeast ? "at least " : ""}${model.layers.length + omittedLayers} layer plane(s) drawn${structure}`
            : model.hasLayers
              ? `; ${model.layers.length} layer plane(s)${structure}`
              : "; layer internals not reported";
    // The table is built from model.requests, so finished requests that are left out are missing from it too.
    const bounded = omittedActive > 0 || omittedLanes > 0 || omittedLayers > 0 || omittedOperators > 0 || model.omittedFinished > 0;
    const text =
        (omittedLanes > 0 ? `${model.lanes.length} of ${model.lanes.length + omittedLanes} lane(s) drawn, on` : `${model.lanes.length} lane(s) on`) +
        ` ${model.nodes.length} node(s); ${drawnActive + omittedActive} request(s) in flight${omittedActive > 0 ? ` (${drawnActive} drawn)` : ""}, ` +
        model.stages.map((s) => `${s.label} ${s.requests}`).join(", ") +
        `; ${model.chunks.length} recent output event(s); ${model.kvPools.length} KV pool(s)` +
        (omittedPhysical > 0 ? ` (${omittedPhysical} physical model(s) not shown)` : "") +
        layerClause +
        (omittedOperators > 0
            ? `; ${model.operators.length} of ${model.omittedOperatorsAtLeast ? "at least " : ""}${model.operators.length + omittedOperators} operator(s) drawn`
            : "") +
        ridgeClause +
        (model.omittedFinished > 0 ? `; ${model.omittedFinished} finished request(s) not drawn` : "") +
        (bounded
            ? ". Some entities are left out to keep the view responsive; the table below lists only the ones that are drawn."
            : ". The table below lists every entity.");
    if (summaryEl.textContent !== text) {
        summaryEl.textContent = text;
        canvasEl.setAttribute("aria-label", `3D inference pipeline: ${model.stages.map((s) => s.label).join(", ")}`);
    }
}

/** Rendered size of a label, in CSS pixels. */
export interface LabelSize {
    w: number;
    h: number;
}

/**
 * Clear space required between two layer labels that are both drawn, on their unrounded projected positions (CSS
 * pixels). Labels are drawn at rounded positions, so a pair can end up almost 1 px closer than decided: at least
 * 1 px is needed for drawn boxes never to intersect, and 2 px leaves 1 px visibly clear. The default view of 8
 * layers has 2.3 px clear at its tightest pair, so 2 px is also the largest whole gap that still labels all eight.
 */
export const LAYER_LABEL_GAP_PX = 2;

/** `--font-size-xs`, the layer label font size: used only to estimate a size that could not be measured. */
const LAYER_LABEL_FONT_PX = 11;

/** Size estimate from the text length and the label font size (no layout read). */
export function estimateLayerLabelSize(text: string): LabelSize {
    return { w: text.length * LAYER_LABEL_FONT_PX * 0.6, h: LAYER_LABEL_FONT_PX * 1.4 };
}

interface LabelBox {
    left: number;
    right: number;
    top: number;
    bottom: number;
}

/** True when the boxes are closer than `gap` on both axes (gap 0: they really intersect). */
function boxesCollide(a: LabelBox, b: LabelBox, gap: number): boolean {
    return a.left < b.right + gap && b.left < a.right + gap && a.top < b.bottom + gap && b.top < a.bottom + gap;
}

/**
 * Which layer labels to draw so that none is drawn partly under another (ids of the kept labels).
 *
 * Per producer stream, in label order. Three labels are placed before the rest, each only if it is clear (by
 * `gap`) of the ones placed before it: the label of the selected layer (`selectedId`, when it is a visible layer
 * label), the stream's first visible label, then its last. So a neighbour yields to the selected label, and when
 * the first and last collide (the planes are seen nearly edge-on) the last is dropped. A label between them is
 * kept only when it is clear of those three and of the last label kept before it; when the last was dropped,
 * labels between that are clear of the first are still kept.
 *
 * Streams are taken in order. A label that really intersects (gap 0) a label already kept for another stream, or
 * the selected label of another stream, is left out before its own stream is thinned, so "first and last kept"
 * always holds for the first stream and for a later one only among its labels that are clear of earlier streams.
 *
 * Relies on a stream's layer labels being collinear on screen, in label order (the scene puts them on one line
 * along the pipeline axis): only then does being clear of the last kept label mean being clear of all before it.
 * The direction on screen does not matter.
 *
 * Pure and deterministic. The decision uses the unrounded projected positions (box centred on x, bottom edge on
 * y, as the `.i3d-label` translate places it): rounding first would make neighbour distances alternate by 1 px
 * while the camera moves and the kept set flicker. With `gap` >= 1 the labels as drawn (rounded) cannot intersect.
 */
export function keptLayerLabels(
    labels: readonly ProjectedLabel[],
    sizeOf: (label: ProjectedLabel) => LabelSize,
    gap = LAYER_LABEL_GAP_PX,
    selectedId: string | null = null,
): Set<string> {
    interface Entry {
        id: string;
        box: LabelBox;
    }
    const streams = new Map<string, Entry[]>();
    let selected: Entry | null = null;
    let selectedStream = "";
    for (const l of labels) {
        if (l.kind !== "layer" || !l.visible) {
            continue;
        }
        const size = sizeOf(l);
        const entry: Entry = { id: l.id, box: { left: l.x - size.w / 2, right: l.x + size.w / 2, top: l.y - size.h, bottom: l.y } };
        const key = l.stream ?? "";
        const run = streams.get(key);
        if (run) {
            run.push(entry);
        } else {
            streams.set(key, [entry]);
        }
        if (l.id === selectedId) {
            selected = entry;
            selectedStream = key;
        }
    }
    const kept = new Set<string>();
    /** Boxes kept for the streams already done. */
    const keptBoxes: LabelBox[] = [];
    for (const [key, run] of streams) {
        const own = selected !== null && key === selectedStream ? selected : null;
        // Labels of other streams that are (or will be) drawn: the streams already done, and the selected label.
        const others = selected !== null && own === null && !kept.has(selected.id) ? [...keptBoxes, selected.box] : keptBoxes.slice();
        const free = others.length === 0 ? run : run.filter((c) => c === own || !others.some((box) => boxesCollide(c.box, box, 0)));
        const anchors: Entry[] = own ? [own] : [];
        for (const candidate of [free[0], free[free.length - 1]]) {
            if (candidate && !anchors.includes(candidate) && !anchors.some((a) => boxesCollide(candidate.box, a.box, gap))) {
                anchors.push(candidate);
            }
        }
        let previous: Entry | null = null;
        for (const c of free) {
            if (anchors.includes(c)) {
                previous = c;
            } else if ((previous === null || !boxesCollide(c.box, previous.box, gap)) && !anchors.some((a) => boxesCollide(c.box, a.box, gap))) {
                previous = c;
            } else {
                continue;
            }
            kept.add(c.id);
            keptBoxes.push(c.box);
        }
    }
    return kept;
}

/** Rendered size of each layer label text, per label container: measured once per text, then reused. */
const layerLabelSizes = new WeakMap<HTMLElement, Map<string, LabelSize>>();

/** Forgets the measured layer label sizes of a container (text zoom or OS text scaling changed them): the next placement measures again. */
export function forgetLayerLabelSizes(container: HTMLElement): void {
    layerLabelSizes.delete(container);
}

/**
 * Sizes of the layer labels without a layout read per frame: a text not seen before is measured once (all new
 * texts in one layout pass, through hidden probes with the label's own classes) and cached. While the container
 * has no layout (hidden), sizes are estimated and `measured` is false so the next frame measures again.
 */
function layerLabelSizer(container: HTMLElement, labels: readonly ProjectedLabel[]): { sizeOf: (label: ProjectedLabel) => LabelSize; measured: boolean } {
    let sizes = layerLabelSizes.get(container);
    if (!sizes) {
        sizes = new Map();
        layerLabelSizes.set(container, sizes);
    }
    const known = sizes;
    const unseen = [...new Set(labels.filter((l) => l.kind === "layer" && l.visible && !known.has(l.text)).map((l) => l.text))];
    const unknown = unseen.slice(0, MAX_LABEL_PROBES_PER_FRAME);
    let measured = true;
    if (unknown.length > 0) {
        const probes = unknown.map((text) => h("span", { class: "i3d-label i3d-label-layer", style: "visibility: hidden", text }));
        container.append(...probes);
        probes.forEach((probe, i) => {
            const rect = probe.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) {
                const key = unknown[i]!;
                if (!known.has(key) && known.size >= MAX_LAYER_LABEL_CACHE) {
                    const oldest = known.keys().next().value;
                    if (oldest !== undefined) {
                        known.delete(oldest);
                    }
                }
                known.set(key, { w: rect.width, h: rect.height });
            } else {
                measured = false;
            }
        });
        for (const probe of probes) {
            probe.remove();
        }
    }
    // Texts past the per-frame probe limit are estimated now and measured on a later frame, while the cache has
    // room for them; once it is full the rest stay estimated, so a frame is not measured again without end.
    if (unseen.length > unknown.length && known.size < MAX_LAYER_LABEL_CACHE) {
        measured = false;
    }
    return { sizeOf: (l) => known.get(l.text) ?? estimateLayerLabelSize(l.text), measured };
}

/**
 * Draws the projected labels. `selectedId` is the selected entity: when it is a layer, its label is always among
 * the layer labels drawn. Returns the stamp of what was placed; nothing is done while it equals `previousStamp`.
 */
export function placeProjectedLabels(container: HTMLElement, labels: readonly ProjectedLabel[], previousStamp: string, selectedId: string | null = null): string {
    // The selection is part of the stamp: selecting a layer places the labels again although nothing moved.
    const stamp = labels.length === 0 ? "" : `${selectedId ?? ""}#${labels.map((l) => `${l.id}:${Math.round(l.x)},${Math.round(l.y)},${l.visible}`).join("|")}`;
    if (stamp === previousStamp) {
        return previousStamp;
    }
    // Layer labels that would collide are left out (keptLayerLabels); total rendered DOM labels are bounded.
    const sizer = layerLabelSizer(container, labels);
    const keptLayers = keptLayerLabels(labels, sizer.sizeOf, LAYER_LABEL_GAP_PX, selectedId);
    const candidates = labels.filter((l) => l.visible && (l.kind !== "layer" || keptLayers.has(l.id)));
    const drawn =
        candidates.length <= MAX_PROJECTED_LABELS
            ? candidates
            : [
                  ...candidates.filter((l) => l.kind === "stage" || l.kind === "ridge" || l.id === selectedId),
                  ...candidates.filter((l) => l.kind !== "stage" && l.kind !== "ridge" && l.id !== selectedId),
              ].slice(0, MAX_PROJECTED_LABELS);
    container.replaceChildren(
        ...drawn.map((l) =>
            h("span", {
                class: `i3d-label i3d-label-${l.kind}`,
                style: `transform: translate(${Math.round(l.x)}px, ${Math.round(l.y)}px)`,
                text: l.text,
            }),
        ),
    );
    // An estimated frame is not remembered, so the labels are placed again once they can be measured.
    return sizer.measured ? stamp : "";
}
