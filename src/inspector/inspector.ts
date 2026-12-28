import type { ObservatoryEvent } from "../protocol/events";
import { classifyEvent } from "../query/classify";
import { producerInstance, readPreemptionCost, samplerSettings } from "../query/attributes";
import type { RequestSpan } from "../query/metrics";
import { ocsr14SidecarRows } from "../query/ocsr14Sidecar";
import {
    MAX_CPLM_SPEC_TAU,
    MAX_SUPPORT_TILT_ABS,
    MIN_CPLM_SPEC_TAU,
    activeEventSharedPrefix,
    eventCplmExtendedTelemetry,
    eventCplmTelemetry,
    eventNovelLexAlpha,
    eventSupportTilt,
    fmtCompactBytes,
    formatCopyGateText,
    formatCplmLexFormatText,
    formatDirichletLamBiText,
    formatNovelLexAlphaText,
    formatSpecAlphaText,
    formatSpecTauText,
    formatSupportTiltText,
    isCplmExtendedEventType,
} from "../query/sharedPrefix";
import { MAX_LIFECYCLE_TRANSITIONS, type RequestLifecycle } from "../replay/lifecycle";
import { streamKey } from "../replay/order";
import { isSyntheticProducer } from "../recording/sobs";
import { h } from "../renderer/dom";
import { requestReuseRows } from "../renderer/reuseCards";
import { relatedEvents, relatedGroups } from "./related";

export interface InspectorCallbacks {
    relativeTime(event: ObservatoryEvent): string;
    onSelect(event: ObservatoryEvent): void;
    onClose(): void;
    /** The request span of an event with a request_id (whole session), if known. */
    requestSpan?(event: ObservatoryEvent): RequestSpan | undefined;
    /** The derived per-request lifecycle of an event with a request_id (whole session), if known. */
    requestLifecycle?(event: ObservatoryEvent): RequestLifecycle | undefined;
}

const ENVELOPE_ROWS: (keyof ObservatoryEvent)[] = [
    "event_id",
    "event_type",
    "sequence",
    "wall_time",
    "mono_ns",
    "session_id",
    "run_id",
    "request_id",
    "agent_id",
    "task_id",
    "model_instance_id",
    "device_id",
];

function producerRole(event: ObservatoryEvent): string {
    return typeof event.producer.role === "string" ? event.producer.role : "not reported";
}

/**
 * Selects the exact `RequestLifecycle` generation matching `event` (by `requestId` + `streamKey`).
 * Prefers an exact transition `eventId` match; otherwise picks the latest generation whose
 * `startNs <= event.mono_ns`, falling back to the earliest matching generation.
 */
export function selectRequestLifecycleForEvent(
    lifecycles: readonly RequestLifecycle[],
    event: ObservatoryEvent,
): RequestLifecycle | undefined {
    if (typeof event.request_id !== "string" || event.request_id === "") {
        return undefined;
    }
    const key = streamKey(event);
    const matching: RequestLifecycle[] = [];
    for (const r of lifecycles) {
        if (r.requestId === event.request_id && r.streamKey === key) {
            if (r.transitions.some((t) => t.eventId === event.event_id)) {
                return r;
            }
            matching.push(r);
        }
    }
    if (matching.length === 0) {
        return undefined;
    }
    let best = matching[0]!;
    for (const r of matching) {
        if (r.startNs <= event.mono_ns) {
            best = r;
        }
    }
    return best;
}

/**
 * Evidence view for one event: envelope, producer, sampling and raw
 * attributes exactly as received, plus correlated events across producers
 * (request, parent and child requests, run, agent, tool call; contract 8.4).
 * No values are estimated. Two labelled readouts sit beside the raw
 * attributes when they apply: sampler settings (a null field reads "model
 * default") and the request's backend prompt-cache / speculation reports.
 */
export function renderInspector(
    event: ObservatoryEvent | undefined,
    events: readonly ObservatoryEvent[],
    cb: InspectorCallbacks,
): Node[] {
    if (!event) {
        return [
            h("div", { class: "panel-head" }, h("h2", { text: "Inspector" })),
            h("p", { class: "muted", text: "Select an event in the table or timeline to inspect its evidence." }),
        ];
    }
    const synthetic = isSyntheticProducer(event.producer);
    const provenance = synthetic
        ? `Synthetic event from ${event.producer.name} ${event.producer.version} (fixture, fake producer or mock backend; not measured).`
        : `Producer-reported event from ${event.producer.name} ${event.producer.version} on node ${event.producer.node_id}.`;

    const envelope = h("dl", { class: "kv" });
    for (const key of ENVELOPE_ROWS) {
        const value = event[key];
        envelope.append(
            h("dt", { text: key }),
            h("dd", { class: "mono", text: value === undefined ? "absent" : value === null ? "null" : String(value) }),
        );
    }
    envelope.append(
        h("dt", { text: "producer" }),
        h("dd", { class: "mono", "data-testid": "inspector-producer", text: `${event.producer.name} ${event.producer.version}` }),
        h("dt", { text: "role" }),
        h("dd", { text: producerRole(event) }),
        h("dt", { text: "instance" }),
        h("dd", { class: "mono", text: producerInstance(event) ?? "not reported" }),
        h("dt", { text: "node" }),
        h("dd", { class: "mono", text: event.producer.node_id }),
        h("dt", { text: "sampling" }),
        h("dd", { class: "mono", text: event.sampling ? JSON.stringify(event.sampling) : "absent" }),
        h("dt", { text: "class" }),
        h("dd", { text: classifyEvent(event) }),
    );

    // Sampler settings of session.created / request.started: a null
    // explicit-only field (or num_ctx 0) is the model's own default and a null
    // seed is "unset (backend chooses)"; never blank or zero.
    const sampler = samplerSettings(event);
    const samplerSection =
        sampler && sampler.length > 0
            ? h(
                  "section",
                  { "data-testid": "sampler-settings" },
                  h("h3", { text: event.attributes.sampling && (event.attributes.sampling as Record<string, unknown>).explicit_only === true ? "sampler settings (explicit only)" : "sampler settings" }),
                  h(
                      "dl",
                      { class: "kv" },
                      ...sampler.flatMap((row) => [
                          h("dt", { text: row.key }),
                          h("dd", { class: row.modelDefault ? "muted" : "mono", "data-model-default": row.modelDefault, text: row.text }),
                      ]),
                  ),
              )
            : null;

    // Backend prompt-cache and speculation reports of the event's request (derived).
    const span = event.request_id ? cb.requestSpan?.(event) : undefined;
    const reuse = span ? requestReuseRows(span) : [];
    const reuseSection =
        reuse.length > 0
            ? h(
                  "section",
                  { "data-testid": "request-reuse" },
                  h("h3", { text: "request backend reuse (derived)" }),
                  h("dl", { class: "kv" }, ...reuse.flatMap(([k, v]) => [h("dt", { text: k }), h("dd", { class: "mono", text: v })])),
              )
            : null;

    const sharedPrefix = activeEventSharedPrefix(event);
    const sharedPrefixRows: [string, string][] = [];
    if (sharedPrefix) {
        if (sharedPrefix.coalescedAgents > 0) {
            sharedPrefixRows.push(["coalesced_agents", String(sharedPrefix.coalescedAgents)]);
        }
        if (sharedPrefix.cumulativeCoalescedAgentSteps !== undefined && sharedPrefix.cumulativeCoalescedAgentSteps > 0) {
            sharedPrefixRows.push(["cumulative_coalesced_agent_steps", String(sharedPrefix.cumulativeCoalescedAgentSteps)]);
        }
        if (sharedPrefix.sharedPrefixTokens !== null) {
            sharedPrefixRows.push(["shared_prefix_tokens", String(sharedPrefix.sharedPrefixTokens)]);
        }
        if (sharedPrefix.kvBytesSaved > 0) {
            sharedPrefixRows.push(["kv_bytes_saved", `${fmtCompactBytes(sharedPrefix.kvBytesSaved)} (${sharedPrefix.kvBytesSaved} B)`]);
        }
        if (sharedPrefix.executedSavedKvBytes !== undefined && sharedPrefix.executedSavedKvBytes > 0) {
            sharedPrefixRows.push([
                "executed_saved_kv_bytes",
                `${fmtCompactBytes(sharedPrefix.executedSavedKvBytes)} (${sharedPrefix.executedSavedKvBytes} B)`,
            ]);
        }
        if (sharedPrefix.plannedSavedKvBytes !== undefined && sharedPrefix.plannedSavedKvBytes > 0) {
            sharedPrefixRows.push([
                "planned_saved_kv_bytes",
                `${fmtCompactBytes(sharedPrefix.plannedSavedKvBytes)} (${sharedPrefix.plannedSavedKvBytes} B)`,
            ]);
        }
        if (sharedPrefix.coalescedSteps > 0) {
            sharedPrefixRows.push(["coalesced_steps", String(sharedPrefix.coalescedSteps)]);
        }
        if (sharedPrefix.kvTokenReadsSaved > 0) {
            sharedPrefixRows.push(["kv_token_reads_saved", String(sharedPrefix.kvTokenReadsSaved)]);
        }
        if (sharedPrefix.kvTileQuant !== null) {
            sharedPrefixRows.push(["kv_tile_quant", sharedPrefix.kvTileQuant]);
        }
    }
    const sharedPrefixSection =
        sharedPrefixRows.length > 0
            ? h(
                  "section",
                  { "data-testid": "shared-prefix-coalescing" },
                  h("h3", { text: "shared-prefix KV coalescing" }),
                  h("dl", { class: "kv" }, ...sharedPrefixRows.flatMap(([k, v]) => [h("dt", { text: k }), h("dd", { class: "mono", text: v })])),
              )
            : null;

    const cplm = eventCplmTelemetry(event);
    const cplmMeter = (pct: number, label: string, modifier = ""): HTMLElement => {
        const clampedPct = Math.min(100, Math.max(0, pct));
        return h(
            "div",
            {
                class: `cplm-meter${modifier ? ` ${modifier}` : ""}`,
                role: "meter",
                "aria-label": label,
                "aria-valuemin": "0",
                "aria-valuemax": "100",
                "aria-valuenow": clampedPct.toFixed(1),
            },
            h("span", { class: "cplm-meter-fill", style: `width: ${clampedPct.toFixed(2)}%` }),
        );
    };
    const normalizeTilt = (tilt: number): { value: number; text: string; signed: string } => {
        const clamped = Math.min(MAX_SUPPORT_TILT_ABS, Math.max(-MAX_SUPPORT_TILT_ABS, tilt));
        const fixed = clamped.toFixed(3);
        if (fixed === "-0.000" || fixed === "0.000") {
            return { value: 0, text: "0.000", signed: "0.000" };
        }
        return { value: clamped, text: fixed, signed: clamped > 0 ? `+${fixed}` : fixed };
    };
    const cplmTiltMeter = (tilt: number): HTMLElement => {
        const norm = normalizeTilt(tilt);
        const halfPct = (Math.abs(norm.value) / MAX_SUPPORT_TILT_ABS) * 50;
        const leftPct = norm.value >= 0 ? 50 : 50 - halfPct;
        const direction = norm.value > 1e-4 ? "novel" : norm.value < -1e-4 ? "seen" : "neutral";
        return h(
            "div",
            {
                class: "cplm-meter cplm-meter-bipolar",
                role: "meter",
                "aria-label": "CPLM support tilt toward seen (left) or novel (right) tokens",
                "aria-valuemin": String(-MAX_SUPPORT_TILT_ABS),
                "aria-valuemax": String(MAX_SUPPORT_TILT_ABS),
                "aria-valuenow": norm.text,
            },
            h("span", { class: "cplm-meter-midline", "aria-hidden": "true" }),
            h("span", {
                class: `cplm-meter-fill cplm-tilt-${direction}`,
                style: `left: ${leftPct.toFixed(2)}%; width: ${Math.max(0, halfPct).toFixed(2)}%`,
            }),
        );
    };
    const cplmItems: Node[] = [];
    if (cplm) {
        if (cplm.copyGate !== null) {
            const pct = cplm.copyGate * 100;
            cplmItems.push(
                h("dt", { "data-testid": "token-copy-gate-label", text: "cplm_copy_gate" }),
                h(
                    "dd",
                    { class: "cplm-dd", "data-testid": "token-copy-gate-row" },
                    h("span", { class: "mono cplm-val", text: cplm.copyGate.toFixed(3) }),
                    cplmMeter(pct, "CPLM pointer copy gate percentage"),
                    h("span", { class: "cplm-detail muted", text: formatCopyGateText(cplm.copyGate) }),
                ),
            );
        }
        const novelLexAlpha = eventNovelLexAlpha(event) ?? cplm.novelLexAlpha;
        if (novelLexAlpha !== null) {
            const pct = novelLexAlpha * 100;
            cplmItems.push(
                h("dt", { "data-testid": "token-novel-lex-alpha-label", text: "cplm_novel_lex_alpha" }),
                h(
                    "dd",
                    { class: "cplm-dd", "data-testid": "token-novel-lex-alpha-row" },
                    h("span", { class: "mono cplm-val", "data-testid": "inspector-cplm-alpha", text: novelLexAlpha.toFixed(3) }),
                    cplmMeter(pct, "CPLM novel lexical memory blend percentage", "cplm-meter-lex"),
                    h("span", { class: "cplm-detail muted", text: formatNovelLexAlphaText(novelLexAlpha) }),
                ),
            );
        }
        const supportTilt = eventSupportTilt(event) ?? cplm.supportTilt;
        if (supportTilt !== null) {
            const norm = normalizeTilt(supportTilt);
            cplmItems.push(
                h("dt", { "data-testid": "token-support-tilt-label", text: "cplm_support_tilt" }),
                h(
                    "dd",
                    { class: "cplm-dd", "data-testid": "token-support-tilt-row" },
                    h("span", { class: "mono cplm-val", "data-testid": "inspector-cplm-tilt", text: norm.signed }),
                    cplmTiltMeter(supportTilt),
                    h("span", { class: "cplm-detail muted", text: formatSupportTiltText(supportTilt) }),
                ),
            );
        }
    }
    const copyGateSection =
        cplmItems.length > 0
            ? h(
                  "section",
                  { "data-testid": "token-copy-gate", "aria-label": "CPLM token attribution" },
                  h("h3", { text: "token copy-gate attribution" }),
                  h("dl", { class: "kv cplm-attribution-kv" }, ...cplmItems),
              )
            : null;

    const cplmExt = eventCplmExtendedTelemetry(event);
    const cplmRangeMeter = (
        value: number,
        min: number,
        max: number,
        label: string,
        modifier = "",
        decimals = 1,
    ): HTMLElement => {
        const clamped = Math.min(max, Math.max(min, value));
        const pct = max > min ? ((clamped - min) / (max - min)) * 100 : 0;
        return h(
            "div",
            {
                class: `cplm-meter${modifier ? ` ${modifier}` : ""}`,
                role: "meter",
                "aria-label": label,
                "aria-valuemin": String(min),
                "aria-valuemax": String(max),
                "aria-valuenow": clamped.toFixed(decimals),
            },
            h("span", { class: "cplm-meter-fill", style: `width: ${Math.min(100, Math.max(0, pct)).toFixed(2)}%` }),
        );
    };
    const cplmExtItems: Node[] = [];
    if (cplmExt) {
        const lexSummary = formatCplmLexFormatText(cplmExt);
        if (lexSummary.length > 0) {
            const hasRatio =
                cplmExt.lexCompressionRatio !== null &&
                cplmExt.lexResidentBytes !== null &&
                cplmExt.lexDenseBytes !== null;
            const savedPct = hasRatio
                ? Math.min(100, Math.max(0, (1 - cplmExt.lexResidentBytes! / cplmExt.lexDenseBytes!) * 100))
                : null;
            cplmExtItems.push(
                h("dt", { "data-testid": "cplm-lex-format-label", text: "cplm_lex_format" }),
                h(
                    "dd",
                    { class: "cplm-dd", "data-testid": "cplm-lex-format-row" },
                    h("span", { class: "mono cplm-ram-badge", "data-testid": "cplm-lex-ram-badge", text: lexSummary }),
                    ...(savedPct !== null
                        ? [
                              cplmMeter(savedPct, "CPLM lexical RAM saved percentage", "cplm-meter-ram"),
                              h("span", { class: "cplm-detail muted", text: `${savedPct.toFixed(1)}% resident RAM saved` }),
                          ]
                        : []),
                ),
            );
        }
        if (cplmExt.dirichletLamBi !== null) {
            const pct = cplmExt.dirichletLamBi * 100;
            cplmExtItems.push(
                h("dt", { "data-testid": "cplm-dirichlet-lam-bi-label", text: "cplm_dirichlet_lam_bi" }),
                h(
                    "dd",
                    { class: "cplm-dd", "data-testid": "cplm-dirichlet-lam-bi-row" },
                    h("span", { class: "mono cplm-val", text: cplmExt.dirichletLamBi.toFixed(3) }),
                    cplmMeter(pct, "CPLM Dirichlet bigram weight percentage", "cplm-meter-dirichlet"),
                    h("span", { class: "cplm-detail muted", text: formatDirichletLamBiText(cplmExt.dirichletLamBi) }),
                ),
            );
        }
        if (cplmExt.specTau !== null) {
            cplmExtItems.push(
                h("dt", { "data-testid": "cplm-spec-tau-label", text: "cplm_spec_tau" }),
                h(
                    "dd",
                    { class: "cplm-dd", "data-testid": "cplm-spec-tau-row" },
                    h("span", { class: "mono cplm-val", text: formatSpecTauText(cplmExt.specTau) }),
                    cplmRangeMeter(
                        cplmExt.specTau,
                        MIN_CPLM_SPEC_TAU,
                        MAX_CPLM_SPEC_TAU,
                        "CPLM speculative committed tokens per verify forward",
                        "cplm-meter-spec-tau",
                        2,
                    ),
                    h("span", { class: "cplm-detail muted", text: "committed tokens / verify forward (1.00–64.00)" }),
                ),
            );
        }
        if (cplmExt.specAlpha !== null) {
            const pct = cplmExt.specAlpha * 100;
            cplmExtItems.push(
                h("dt", { "data-testid": "cplm-spec-alpha-label", text: "cplm_spec_alpha" }),
                h(
                    "dd",
                    { class: "cplm-dd", "data-testid": "cplm-spec-alpha-row" },
                    h("span", { class: "mono cplm-val", text: cplmExt.specAlpha.toFixed(3) }),
                    cplmMeter(pct, "CPLM speculative draft acceptance rate percentage", "cplm-meter-spec-alpha"),
                    h("span", { class: "cplm-detail muted", text: formatSpecAlphaText(cplmExt.specAlpha) }),
                ),
            );
        }
        if (cplmExt.lexReceiptSha256) {
            cplmExtItems.push(
                h("dt", { "data-testid": "cplm-lex-receipt-label", text: "lex_receipt_sha256" }),
                h(
                    "dd",
                    { class: "cplm-dd", "data-testid": "cplm-lex-receipt-row" },
                    h("span", {
                        class: "mono cplm-val",
                        "data-testid": "cplm-lex-receipt-value",
                        title: cplmExt.lexReceiptSha256,
                        text: cplmExt.lexReceiptSha256,
                    }),
                ),
            );
        }
        if (cplmExt.touchedVocab !== undefined) {
            cplmExtItems.push(
                h("dt", { "data-testid": "cplm-touched-vocab-label", text: "touched_vocab" }),
                h(
                    "dd",
                    { class: "cplm-dd", "data-testid": "cplm-touched-vocab-row" },
                    h("span", {
                        class: "mono cplm-val",
                        "data-testid": "cplm-touched-vocab-value",
                        text: cplmExt.touchedVocab.toLocaleString(),
                    }),
                ),
            );
        }
    }
    if (isCplmExtendedEventType(event.event_type)) {
        for (const row of ocsr14SidecarRows(event.attributes)) {
            cplmExtItems.push(
                h("dt", { text: row.field }),
                h("dd", { class: "mono", "data-testid": `ocsr14-${row.field}`, text: row.text }),
            );
        }
    }
    const cplmSidecarSection =
        cplmExtItems.length > 0
            ? h(
                  "section",
                  { "data-testid": "cplm-sidecar-telemetry", "aria-label": "CPLM sidecar and speculative telemetry" },
                  h("h3", { text: "CPLM sidecar & speculative telemetry" }),
                  h("dl", { class: "kv cplm-attribution-kv" }, ...cplmExtItems),
              )
            : null;

    const preemptionCost = readPreemptionCost(event);
    const preemptionItems: Node[] = [];
    if (preemptionCost) {
        if (preemptionCost.recomputeCostUs !== null) {
            preemptionItems.push(
                h("dt", { text: "recompute_cost_us" }),
                h("dd", { class: "mono", "data-testid": "preempt-recompute-cost", text: `${preemptionCost.recomputeCostUs} µs` }),
            );
        }
        if (preemptionCost.spillRestoreCostUs !== null) {
            preemptionItems.push(
                h("dt", { text: "spill_restore_cost_us" }),
                h("dd", { class: "mono", "data-testid": "preempt-spill-restore-cost", text: `${preemptionCost.spillRestoreCostUs} µs` }),
            );
        }
        if (preemptionCost.estimatedSpillBytes !== null) {
            preemptionItems.push(
                h("dt", { text: "estimated_spill_bytes" }),
                h("dd", {
                    class: "mono",
                    "data-testid": "preempt-spill-bytes",
                    text: `${fmtCompactBytes(preemptionCost.estimatedSpillBytes)} (${preemptionCost.estimatedSpillBytes} B)`,
                }),
            );
        }
        if (preemptionCost.costModelAgeUs !== null) {
            preemptionItems.push(
                h("dt", { text: "cost_model_age_us" }),
                h("dd", {
                    class: "mono",
                    "data-testid": "preempt-cost-model-age",
                    text:
                        preemptionCost.costModelAgeUs === -1
                            ? "uncalibrated (-1 µs)"
                            : `${preemptionCost.costModelAgeUs} µs`,
                }),
            );
        }
        if (preemptionCost.costModelUpdates !== null) {
            preemptionItems.push(
                h("dt", { text: "cost_model_updates" }),
                h("dd", { class: "mono", "data-testid": "preempt-cost-model-updates", text: String(preemptionCost.costModelUpdates) }),
            );
        }
        if (preemptionCost.costModelRejectedUpdates !== null) {
            preemptionItems.push(
                h("dt", { text: "cost_model_rejected_updates" }),
                h("dd", {
                    class: "mono",
                    "data-testid": "preempt-cost-model-rejected",
                    text: String(preemptionCost.costModelRejectedUpdates),
                }),
            );
        }
    }
    const preemptionSection =
        preemptionItems.length > 0
            ? h(
                  "section",
                  { "data-testid": "preemption-cost-model", "aria-label": "Preemption cost model" },
                  h("h3", { text: "Preemption cost model" }),
                  h("dl", { class: "kv cplm-attribution-kv" }, ...preemptionItems),
              )
            : null;

    const primaryRelated = relatedEvents(event, events, 5);
    const primaryRelatedSection =
        primaryRelated !== null
            ? h(
                  "section",
                  { class: "related-primary", "data-testid": "inspector-primary-related", "aria-label": "Primary correlation" },
                  h(
                      "h3",
                      {},
                      "Primary correlation: ",
                      h("span", { class: "mono", text: `${primaryRelated.by}=${primaryRelated.value}` }),
                  ),
                  h(
                      "ul",
                      { class: "related" },
                      ...primaryRelated.events.map((e) => {
                          const chip = h("button", { type: "button", class: "link", "data-testid": "inspector-primary-related-chip", "data-event-id": e.event_id });
                          chip.append(
                              `${cb.relativeTime(e)}  ${e.event_type}`,
                              h("span", { class: "related-producer", text: ` · ${e.producer.name}` }),
                          );
                          chip.addEventListener("click", () => cb.onSelect(e));
                          return h("li", {}, chip);
                      }),
                  ),
              )
            : null;

    const groups = relatedGroups(event, events);
    const related =
        groups.length > 0
            ? h(
                  "div",
                  { class: "related-groups", "data-testid": "related-events" },
                  h("h3", { text: "Related events" }),
                  ...groups.map((g) =>
                      h(
                          "section",
                          { class: "related-group", "data-group": g.kind, "aria-label": `${g.title} ${g.value}` },
                          h(
                              "h4",
                              {},
                              `${g.title} `,
                              h("span", { class: "mono", text: g.value }),
                              h("span", { class: "muted", text: g.total > g.events.length ? ` (first ${g.events.length} of ${g.total})` : ` (${g.total})` }),
                          ),
                          h(
                              "ul",
                              { class: "related" },
                              ...g.events.map((e) => {
                                  const btn = h("button", { type: "button", class: "link" });
                                  btn.append(
                                      `${cb.relativeTime(e)}  ${e.event_type}`,
                                      h("span", { class: "related-producer", text: ` · ${e.producer.name}` }),
                                  );
                                  btn.addEventListener("click", () => cb.onSelect(e));
                                  return h("li", { "data-testid": "related-event", "data-producer": e.producer.name, "data-event-type": e.event_type }, btn);
                              }),
                          ),
                      ),
                  ),
              )
            : null;

    const close = h("button", { type: "button", class: "close", "aria-label": "Close inspector", text: "×" });
    close.addEventListener("click", () => cb.onClose());
    const jump = h("button", { type: "button", class: "small", text: "Move cursor here" });
    jump.addEventListener("click", () => cb.onSelect(event));

    const lifecycle = event.request_id ? cb.requestLifecycle?.(event) : undefined;
    let lifecycleSection: HTMLElement | null = null;
    if (lifecycle) {
        const neededIds = new Set<string>();
        for (const t of lifecycle.transitions) {
            neededIds.add(t.eventId);
        }
        const retainedIds = new Map<string, ObservatoryEvent>();
        if (neededIds.size > 0) {
            for (const e of events) {
                if (neededIds.has(e.event_id)) {
                    retainedIds.set(e.event_id, e);
                    if (retainedIds.size === neededIds.size) {
                        break;
                    }
                }
            }
        }
        const statusParts: string[] = [lifecycle.status];
        if (lifecycle.cancelled && lifecycle.lastActivePhase !== null) {
            statusParts.push(`from ${lifecycle.lastActivePhase}`);
        }
        if (lifecycle.partialStart) {
            statusParts.push("partial start");
        }
        const kv = h(
            "dl",
            { class: "kv" },
            h("dt", { text: "status" }),
            h("dd", { class: "mono", "data-testid": "lifecycle-status", text: statusParts.join(" · ") }),
            h("dt", { text: "phase" }),
            h("dd", { class: "mono", text: lifecycle.phase }),
            h("dt", { text: "generation" }),
            h("dd", { class: "mono", "data-testid": "lifecycle-generation", text: String(lifecycle.generation) }),
        );
        if (lifecycle.lateEventsAfterTerminal > 0) {
            kv.append(
                h("dt", { text: "late events" }),
                h("dd", {
                    class: "mono",
                    "data-testid": "lifecycle-late-events",
                    text: `${lifecycle.lateEventsAfterTerminal} after terminal`,
                }),
            );
        }
        const cappedNote = lifecycle.transitions.length >= MAX_LIFECYCLE_TRANSITIONS ? `, max ${MAX_LIFECYCLE_TRANSITIONS}` : "";
        const transitionsList = h(
            "ul",
            { class: "related", "data-testid": "lifecycle-transitions", "aria-label": "Retained request transitions" },
            ...lifecycle.transitions.map((t) => {
                const label = `${t.from ?? "birth"} → ${t.to} · ${t.eventType}`;
                const target = retainedIds.get(t.eventId);
                if (target) {
                    const btn = h("button", { type: "button", class: "link", text: label });
                    btn.addEventListener("click", () => cb.onSelect(target));
                    return h("li", { "data-testid": "lifecycle-transition", "data-event-id": t.eventId }, btn);
                }
                return h(
                    "li",
                    { "data-testid": "lifecycle-transition", "data-event-id": t.eventId },
                    h("span", { class: "muted", text: `${label} (not retained)` }),
                );
            }),
        );
        lifecycleSection = h(
            "section",
            { "data-testid": "request-lifecycle", "aria-label": "Request lifecycle" },
            h("h3", { text: `Request lifecycle (retained transitions: ${lifecycle.transitions.length}${cappedNote})` }),
            kv,
            transitionsList,
        );
    }

    return [
        h("div", { class: "panel-head" }, h("h2", { text: "Inspector" }), close),
        h("p", { class: `provenance${synthetic ? " synthetic" : ""}`, text: provenance }),
        h("p", { class: "mono big", text: event.event_type }),
        jump,
        envelope,
        ...(lifecycleSection ? [lifecycleSection] : []),
        ...(reuseSection ? [reuseSection] : []),
        ...(sharedPrefixSection ? [sharedPrefixSection] : []),
        ...(copyGateSection ? [copyGateSection] : []),
        ...(cplmSidecarSection ? [cplmSidecarSection] : []),
        ...(preemptionSection ? [preemptionSection] : []),
        ...(samplerSection ? [samplerSection] : []),
        ...(primaryRelatedSection ? [primaryRelatedSection] : []),
        ...(related ? [related] : []),
        h("h3", { text: "attributes (as received)" }),
        // Long attribute values overflow this block, so it scrolls: keyboard users reach it with Tab and scroll with the arrow keys.
        h("pre", { class: "json", tabindex: 0, role: "region", "aria-label": "Event attributes (JSON)", text: JSON.stringify(event.attributes, null, 2) }),
    ];
}
