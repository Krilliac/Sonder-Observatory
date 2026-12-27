/**
 * Text-alternative entity table, selection/evidence panel, and 2D WebGL
 * fallback table for the 3D Inference tab.
 */
import { matchFocus, type Focus, type FocusModel } from "../focus/focus";
import { instanceMark, LINKED_MARK, MODEL_KIND, modelRowLink, modelRowState, STRUCTURE_MEASURES, STRUCTURE_STATE, type FocusLinkState, type FocusTarget } from "../focus/words";
import type { ObservatoryEvent } from "../protocol/events";
import { formatSharedPrefixReadout } from "../query/sharedPrefix";
import { h } from "../renderer/dom";
import { layerOfModel, layerRunNumbers, MAX_CHUNKS, streamLabel } from "./derive";
import { requestLabel, requestLabelsAt } from "./labels";
import type { KvPhysical, KvPool, KvSequenceSnapshot, ModelEntity, PipelineModel } from "./model";
import { STAGES } from "./model";
import { fmtBytes, fmtMs, fmtProbabilityBasis, fmtRate } from "./panelViews";
import type { TokenRidgeRow } from "./model";
import { ridgeRowDetail, ridgeRowsById, sampledRankText, sampledTokenText, tokenRidgeRowId, type RidgeWords } from "./tokenRidge";

export interface EntityRow {
    id: string;
    kind: string;
    label: string;
    where: string;
    state: string;
    measures: string;
    /** The measures with every request id in full, when `measures` shortens one; shown as the cell's and the selection's title. */
    title?: string;
    /** Concise shared-prefix KV decode coalescing badge text when active on a KV pool; omitted otherwise. */
    sharedPrefixBadge?: string;
    evidence: string[];
}

export function buildEntityRows(
    model: PipelineModel,
    visible: readonly ObservatoryEvent[],
    relativeTime: (ns: number) => string,
): Map<string, EntityRow> {
    const rows = new Map<string, EntityRow>();
    const add = (r: EntityRow) => rows.set(r.id, r);
    for (const s of model.stages) {
        if (s.id === "layers") {
            continue;
        }
        add({
            id: `stage:${s.id}`,
            kind: "stage",
            label: s.label,
            where: "pipeline",
            state:
                s.id === "output"
                    ? `${s.requests} finished${s.cancelledRequests ? ` (${s.cancelledRequests} cancelled)` : ""}`
                    : `${s.requests} in flight`,
            measures: `${s.events} events · ${fmtRate(s.ratePerSec)}`,
            evidence: s.evidence,
        });
    }
    // A model's own row only where there is a 3D Memory view to link it to: a recording without X-ray events lists what it always did.
    if (model.memoryPresent) {
        model.models.forEach((m, i) => {
            add({
                id: m.id,
                kind: MODEL_KIND,
                label: m.name,
                where: streamLabel(m.stream),
                state: modelRowState(m.totalLayers),
                measures: modelRowLink(model.modelLinks[i] ?? null),
                evidence: m.evidence,
            });
        });
    }
    // Two instances of one name have a run of planes each: the rows of both then name the model and the run.
    const runNumbers = layerRunNumbers(model.layers);
    for (const l of model.layers) {
        const number = runNumbers.get(l.id);
        if (l.structure) {
            add({
                id: l.id,
                kind: "layer",
                label: `L${l.layer}${l.layerCount !== null ? ` of ${l.layerCount}` : ""}`,
                where: l.model !== null ? `${l.model}${number === undefined ? "" : ` ${instanceMark(number)}`} · ${streamLabel(l.stream)}` : streamLabel(l.stream),
                state: STRUCTURE_STATE,
                measures: STRUCTURE_MEASURES,
                evidence: l.evidence,
            });
            continue;
        }
        add({
            id: l.id,
            kind: "layer",
            label: `L${l.layer}${l.layerCount !== null ? ` of ${l.layerCount}` : ""}`,
            where: number === undefined ? streamLabel(l.stream) : `${l.model} ${instanceMark(number)} · ${streamLabel(l.stream)}`,
            state: fmtRate(l.ratePerSec),
            measures: [
                `${l.events} events`,
                l.lastDurationMs !== null ? `last ${l.lastDurationMs.toFixed(2)} ms · ${l.totalDurationMs.toFixed(2)} ms total (timed obs)` : "",
                l.activationRms !== null ? `activation RMS ${l.activationRms.toFixed(2)}` : "",
                l.attentionEntropy !== null ? `attention entropy ${l.attentionEntropy.toFixed(2)}` : "",
            ]
                .filter(Boolean)
                .join(" · "),
            evidence: l.evidence,
        });
    }
    for (const o of model.operators) {
        add({
            id: o.id,
            kind: "operator",
            label: `${o.operator}${o.layer !== null ? ` @ L${o.layer}` : ""}`,
            where: streamLabel(o.stream),
            state: fmtRate(o.ratePerSec),
            measures: `${o.events} events · ${o.totalDurationMs !== null ? `${o.totalDurationMs.toFixed(2)} ms total` : "timing unavailable"}`,
            evidence: o.evidence,
        });
    }
    for (const r of model.requests) {
        const tokens =
            r.completionTokens !== null
                ? `${r.completionTokens} completion tokens (backend)`
                : r.promptTokens !== null
                  ? `${r.promptTokens} prompt tokens`
                  : "tokens not reported yet";
        const stageLabel = STAGES.find((s) => s.id === r.stage)!.label;
        const fromLabel =
            r.state === "cancelled" && r.lastActiveStage
                ? ` (from ${STAGES.find((s) => s.id === r.lastActiveStage)?.label ?? r.lastActiveStage})`
                : "";
        add({
            id: r.id,
            kind: r.role === "runtime" ? "runtime turn" : "request",
            label: r.requestId,
            where: `${r.model} @ ${r.nodeId}`,
            state: `${r.state}${fromLabel} · ${stageLabel}`,
            measures: `${tokens} · ${r.outputEvents} output events · started ${relativeTime(r.startNs)}`,
            evidence: r.evidence,
        });
    }
    for (const k of model.kvPools) {
        const frac = k.totalBlocks ? ` of ${k.totalBlocks}` : "";
        const sharedBadge = k.sharedPrefix ? formatSharedPrefixReadout(k.sharedPrefix) : undefined;
        const sharedClause = sharedBadge ? ` · ${sharedBadge}` : "";
        const measuresWith = (full: boolean) =>
            `${k.usedBlocks}${frac} blocks in use${k.occupancy !== null ? ` · occupancy ${(k.occupancy * 100).toFixed(0)}%` : ""} · ${k.reusedTokens} reused tokens${physicalReadout(k.physical, model.nowNs, full, k.omittedPhysical)}${k.logicalEvictions !== null ? ` · ${k.logicalEvictions} logical evictions` : ""}${sharedClause}`;
        const shortText = measuresWith(false);
        const fullText = measuresWith(true);
        add({
            id: k.id,
            kind: "KV pool",
            label: streamLabel(k.stream),
            where: k.nodeId,
            state: k.level ?? "no pressure report",
            measures: shortText,
            ...(fullText !== shortText ? { title: fullText } : {}),
            ...(sharedBadge ? { sharedPrefixBadge: sharedBadge } : {}),
            evidence: k.evidence,
        });
    }
    const latest = model.tokens.at(-1);
    const latestWithAlts = [...model.tokens].reverse().find((t) => t.alternatives && t.alternatives.length > 0);
    const selectableTokens = latest
        ? latestWithAlts && latestWithAlts.id !== latest.id
            ? [latest, latestWithAlts]
            : [latest]
        : [];
    const chunks = model.chunks.slice(-MAX_CHUNKS);
    const requestLabels = requestLabelsAt(visible, [...chunks, ...selectableTokens], model.nowNs);
    for (const c of chunks) {
        add({
            id: c.id,
            kind: "output",
            label: `#${c.index ?? "?"}`,
            where: requestLabel(c.requestEntityId, requestLabels),
            state: c.unit,
            measures: `${fmtBytes(c.bytes)} · ${fmtMs(c.elapsedMs)}`,
            evidence: [c.eventId],
        });
    }
    for (const tok of selectableTokens) {
        const probState = tok.probability !== null ? `p ${tok.probability.toFixed(3)}` : "no probability";
        const basisLabel = fmtProbabilityBasis(tok.probabilityBasis);
        const copyGateState =
            tok.cplmCopyGate !== undefined
                ? `copy gate ${tok.cplmCopyGate.toFixed(3)} (${(tok.cplmCopyGate * 100).toFixed(1)}% pointer)`
                : null;
        add({
            id: tok.id,
            kind: "token",
            label: `#${tok.index ?? "?"}`,
            where: requestLabel(tok.requestEntityId, requestLabels),
            state: [probState, basisLabel, copyGateState].filter(Boolean).join(" · "),
            measures: tok.alternatives ? `${tok.alternatives.length} alternatives` : "no alternatives",
            evidence: tok.candidatesEventId ? [tok.eventId, tok.candidatesEventId] : [tok.eventId],
        });
    }
    return rows;
}

// ------------------------------------------------------------------ linked focus (pure)

/** A loaded model as the linked focus names it. */
export function modelFocus(m: ModelEntity): FocusModel {
    return { node: m.nodeId, synthetic: m.synthetic, instance: m.instance, modelInstanceId: m.modelInstanceId, name: m.name };
}

/**
 * Where a focus is in 3D Inference at the cursor: the entity it is on (the layer's plane, or the model's row for
 * a focus on the model as a whole), whether that entity is a plane the scene can outline, and the target the
 * words are made from. Nothing for no focus.
 */
export function focusPlace(model: PipelineModel, focus: Focus | null): { target: FocusTarget | null; entity: string | null; plane: string | null } {
    if (focus === null) {
        return { target: null, entity: null, plane: null };
    }
    const found = matchFocus(focus.model, model.models.map(modelFocus));
    const owner = found.index >= 0 ? model.models[found.index] : undefined;
    if (!owner) {
        return { target: { kind: "away" }, entity: null, plane: null };
    }
    if (focus.layer === null) {
        return { target: { kind: "model" }, entity: model.memoryPresent ? owner.id : null, plane: null };
    }
    const own = model.layers.filter((l) => layerOfModel(l, owner));
    const layer = own.find((l) => l.layer === focus.layer);
    if (layer) {
        return { target: { kind: "layer", from: layer.layer, to: layer.layer }, entity: layer.id, plane: layer.id };
    }
    // "Not in this model" only against the count the load reports; the number of planes drawn is not a layer count.
    const beyond = owner.totalLayers !== null && focus.layer >= owner.totalLayers;
    return { target: beyond ? { kind: "no-layer", layers: owner.totalLayers! } : { kind: "no-place" }, entity: null, plane: null };
}

/**
 * The focus a selection in 3D Inference sets. A model's row or a plane of a linked model: that model, and the
 * plane's layer. A request of a linked
 * model: that model as a whole. An operator, or a request of no linked model: the model of the focus there is,
 * as a whole. Anything else (a model no model file of 3D Memory names or one of its planes, a stage, a KV pool,
 * a token, an output event, a layer of no known model): undefined, which leaves the focus as it is. A pick never
 * clears the focus: the chip, another recording and the "One model" picker of 3D Memory do.
 */
export function focusOfEntity(model: PipelineModel, id: string, current: Focus | null): Focus | undefined {
    // A pick sets a focus when it can and never clears one: a model no model file names leaves the focus as it is.
    const linkedFocus = (index: number, layer: number | null): Focus | undefined =>
        model.modelLinks[index] != null ? { model: modelFocus(model.models[index]!), layer, from: "inference" } : undefined;
    const asModel = model.models.findIndex((m) => m.id === id);
    if (asModel >= 0) {
        return linkedFocus(asModel, null);
    }
    const layer = model.layers.find((l) => l.id === id);
    if (layer) {
        const owner = model.models.findIndex((m) => layerOfModel(layer, m));
        return owner >= 0 ? linkedFocus(owner, layer.layer) : undefined;
    }
    const whole = current !== null && current.layer !== null ? { model: current.model, layer: null, from: "inference" as const } : undefined;
    const request = model.requests.find((r) => r.id === id);
    if (request) {
        const named = model.models.map((m, i) => ({ m, i })).filter(({ m, i }) => m.name === request.model && m.nodeId === request.nodeId && model.modelLinks[i] != null);
        return named.length === 1 ? linkedFocus(named[0]!.i, null) : whole;
    }
    return model.operators.some((o) => o.id === id) ? whole : undefined;
}

/**
 * The plane `id` when it is of another instance of a linked model's name than the listed one: such a pick sets
 * no focus, and the selection panel says so. `number`: its run among the name's runs, null when it is the only run
 * with planes. Null for any other entity.
 */
export function otherInstanceOf(model: PipelineModel, id: string | null): { number: number | null } | null {
    const layer = id === null ? undefined : model.layers.find((l) => l.id === id);
    if (!layer || layer.model === null || model.models.some((m) => layerOfModel(layer, m))) {
        return null;
    }
    const listed = model.models.findIndex((m) => m.stream === layer.stream && m.name === layer.model);
    if (listed < 0 || model.modelLinks[listed] == null) {
        return null;
    }
    return { number: layerRunNumbers(model.layers).get(layer.id) ?? null };
}

/** How the models 3D Inference shows stand to the model files of 3D Memory: the readout line's state. */
export function inferenceLinkState(model: PipelineModel): FocusLinkState {
    if (!model.memoryPresent) {
        return { kind: "hidden" };
    }
    const names = model.models.filter((_, i) => model.modelLinks[i] != null).map((m) => m.name);
    if (names.length > 0) {
        return { kind: "linked", names: [...new Set(names)], byName: model.modelLinks.some((m) => m === "name") };
    }
    return model.modelLinkAmbiguous ? { kind: "ambiguous", ...model.modelLinkAmbiguous } : { kind: "none", siModel: null };
}

/**
 * Token entity rows of the shown ridge, by entity id (`tok:<event_id>`): the rows of the "Token alternatives"
 * view and table. They are kept apart from `buildEntityRows`, which lists what the pipeline view draws and does
 * not know the ridge. `requestLabels` are the labels of the rows' requests (`requestLabelsAt` over the rows).
 */
export function buildRidgeEntityRows(rows: readonly TokenRidgeRow[], requestLabels: ReadonlyMap<string, string>): Map<string, EntityRow> {
    const out = new Map<string, EntityRow>();
    // Through `ridgeRowsById`, like `ridgeReadoutRow`: an id means the same row in both.
    for (const [id, row] of ridgeRowsById(rows)) {
        // The token panel's format for a token row's state.
        const probState = row.probability !== null ? `p ${row.probability.toFixed(3)}` : "no probability";
        const basisLabel = fmtProbabilityBasis(row.probabilityBasis);
        const copyGateState =
            row.cplmCopyGate !== undefined
                ? `copy gate ${row.cplmCopyGate.toFixed(3)} (${(row.cplmCopyGate * 100).toFixed(1)}% pointer)`
                : null;
        out.set(id, {
            id,
            kind: "token",
            label: `#${row.index ?? "?"}`,
            where: requestLabel(row.requestEntityId, requestLabels),
            state: [probState, basisLabel, copyGateState].filter(Boolean).join(" · "),
            measures: `${row.probabilities.length} alternatives: ${ridgeRowDetail(row)}`,
            evidence: row.eventId === row.candidatesEventId ? [row.eventId] : [row.eventId, row.candidatesEventId],
        });
    }
    return out;
}

/**
 * The entity row the selection readout shows for a token of the shown ridge. When the pipeline's rows list the
 * token too, it is that row with the candidates and the rank added to its measures; else the ridge's own row.
 * Undefined when `id` is not a row of the shown ridge.
 */
export function ridgeReadoutRow(
    id: string,
    pipelineRows: ReadonlyMap<string, EntityRow>,
    ridgeRows: readonly TokenRidgeRow[],
    ridgeEntities: ReadonlyMap<string, EntityRow>,
): EntityRow | undefined {
    const ridgeEntity = ridgeEntities.get(id);
    if (!ridgeEntity) {
        return undefined;
    }
    const known = pipelineRows.get(id);
    const row = ridgeRowsById(ridgeRows).get(id);
    return known && row ? { ...known, measures: `${known.measures}: ${ridgeRowDetail(row)}` } : ridgeEntity;
}

/**
 * Whether the "Token alternatives" view draws an entity. It draws what the pipeline view draws except the bars
 * beside Output, so a token is drawn only as a row of the shown ridge.
 */
export function ridgeViewDraws(id: string, pipelineRows: ReadonlyMap<string, EntityRow>, ridgeEntities: ReadonlyMap<string, EntityRow>): boolean {
    if (ridgeEntities.has(id)) {
        return true;
    }
    const row = pipelineRows.get(id);
    return row !== undefined && row.kind !== "token";
}

/**
 * Rows of "Scene entities" in the "Token alternatives" view: every entity that view draws (`ridgeViewDraws`).
 * The pipeline's rows without the tokens the view does not draw, then the ridge's rows that the pipeline's rows
 * do not list. A token that both list keeps the pipeline's row.
 */
export function ridgeViewEntityRows(pipelineRows: ReadonlyMap<string, EntityRow>, ridgeEntities: ReadonlyMap<string, EntityRow>): Map<string, EntityRow> {
    const listed = new Map<string, EntityRow>();
    for (const [id, row] of pipelineRows) {
        if (ridgeViewDraws(id, pipelineRows, ridgeEntities)) {
            listed.set(id, row);
        }
    }
    for (const [id, row] of ridgeEntities) {
        if (!listed.has(id)) {
            listed.set(id, row);
        }
    }
    return listed;
}

/** The parts of the "Token alternatives" section that are kept between renders. */
export interface TokenRidgeSection {
    section: HTMLElement;
    note: HTMLElement;
    /** The scrolling table region: kept, so its scroll position and focus survive every update. */
    region: HTMLElement;
    /** The table's caption (for assistive technology); its text is set on every render. */
    caption: HTMLElement;
    /** Head of the first column; its text is set on every render. */
    rowHead: HTMLElement;
    body: HTMLElement;
}

/** Builds the "Token alternatives" section once: heading, note, and the table region with an empty body. Hidden until it has rows. */
export function createTokenRidgeSection(): TokenRidgeSection {
    const note = h("p", { class: "muted small i3d-ridge-note", "data-testid": "ridge-note" });
    const body = h("tbody");
    const caption = h("caption", { class: "sr-only" });
    // What a row is depends on the ridge shown, so this head arrives with the words (`ridgeWords`).
    const rowHead = h("th", { scope: "col", text: "Token" });
    const region = h(
        "div",
        { class: "i3d-table-wrap", tabindex: 0, role: "region", "aria-label": "Token alternatives (text alternative)" },
        h(
            "table",
            // Its own class, not `i3d-table`: that name stays unique to the scene-entities table, as on main.
            { class: "i3d-ridge-table" },
            caption,
            h(
                "thead",
                {},
                h("tr", {}, rowHead, ...["Sampled token", "Top probability", "Rank of the sampled token"].map((t) => h("th", { scope: "col", text: t }))),
            ),
            body,
        ),
    );
    const section = h(
        "section",
        { class: "i3d-entities i3d-ridge", "aria-labelledby": "i3d-ridge-title", hidden: true },
        h("h3", { id: "i3d-ridge-title", text: "Token alternatives" }),
        note,
        region,
    );
    return { section, note, region, caption, rowHead, body };
}

/**
 * Fills the "Token alternatives" section: the shown ridge as a table, one row each, newest first. It is the text
 * equivalent of the ridge (also without WebGL) and its keyboard path: a row's button selects that row. Only the
 * note, the caption, the first column's head and the table body are replaced; the three texts arrive finished in `words`
 * (`ridgeWords` in ./tokenRidge), and nothing here words the ridge. The cells are per-row texts. A focused row
 * button keeps the focus: the new button for the same row is focused after the body is replaced.
 */
export function renderTokenRidge(
    parts: TokenRidgeSection,
    rows: readonly TokenRidgeRow[],
    words: RidgeWords,
    selected: string | null,
    onSelect: (id: string) => void,
): void {
    parts.section.hidden = words.sectionHidden;
    if (parts.caption.textContent !== words.caption) {
        parts.caption.textContent = words.caption;
    }
    if (parts.note.textContent !== words.note) {
        parts.note.textContent = words.note;
    }
    if (parts.rowHead.textContent !== words.rowHead) {
        parts.rowHead.textContent = words.rowHead;
    }
    if (words.sectionHidden) {
        parts.body.replaceChildren();
        return;
    }
    const hadFocus = parts.body.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.entity : undefined;
    const trs: HTMLElement[] = [];
    for (const row of [...rows].reverse()) {
        const id = tokenRidgeRowId(row);
        const btn = h("button", {
            type: "button",
            class: "link",
            "data-entity": id,
            "aria-pressed": id === selected ? "true" : "false",
            text: `#${row.index ?? "?"}`,
        });
        btn.addEventListener("click", () => onSelect(id));
        trs.push(
            h(
                "tr",
                { class: id === selected ? "selected" : "", "data-ridge-row": id },
                h("td", {}, btn),
                h("td", { text: sampledTokenText(row) }),
                h("td", { class: "mono", text: row.probabilities[0]!.toFixed(3) }),
                h("td", { text: sampledRankText(row) }),
            ),
        );
    }
    parts.body.replaceChildren(...trs);
    if (hadFocus) {
        parts.body.querySelector<HTMLElement>(`[data-entity="${CSS.escape(hadFocus)}"]`)?.focus();
    }
}

export function renderEntityTable(
    container: HTMLElement,
    rowsMap: ReadonlyMap<string, EntityRow>,
    selected: string | null,
    onSelect: (id: string) => void,
    linked: string | null = null,
): void {
    const rows = [...rowsMap.values()];
    if (rows.length === 0) {
        container.replaceChildren(h("p", { class: "muted small", text: "No entities at the cursor." }));
        return;
    }
    const hadFocus = container.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.entity : undefined;
    const tbody = h("tbody");
    for (const r of rows) {
        const btn = h("button", {
            type: "button",
            class: "link",
            "data-entity": r.id,
            "aria-pressed": r.id === selected ? "true" : "false",
            text: r.label,
        });
        btn.addEventListener("click", () => onSelect(r.id));
        tbody.append(
            h(
                "tr",
                { class: r.id === selected ? "selected" : "", "data-entity-row": r.id, ...(r.id === linked ? { "data-linked": "true" } : {}) },
                h("td", { text: r.kind }),
                // The entity the linked focus is on says so in words, beside its name.
                r.id === linked ? h("td", {}, btn, h("span", { class: "tag i3d-linked", text: LINKED_MARK })) : h("td", {}, btn),
                h("td", { text: r.where }),
                h("td", { text: r.state }),
                h("td", { text: r.measures, ...(r.title ? { title: r.title } : {}) }),
                h("td", { class: "mono", text: String(r.evidence.length) }),
            ),
        );
    }
    container.replaceChildren(
        h(
            "table",
            { class: "i3d-table" },
            h("caption", { class: "sr-only", text: "Every entity drawn in the 3D scene; select one to inspect its evidence" }),
            h("thead", {}, h("tr", {}, ...["Kind", "Entity", "Where", "State", "Measures", "Evidence"].map((t) => h("th", { scope: "col", text: t })))),
            tbody,
        ),
    );
    if (hadFocus) {
        container.querySelector<HTMLElement>(`[data-entity="${CSS.escape(hadFocus)}"]`)?.focus();
    }
}

export function renderSelectionPanel(
    container: HTMLElement,
    selected: string | null,
    rowsMap: ReadonlyMap<string, EntityRow>,
    byId: ReadonlyMap<string, ObservatoryEvent>,
    onInspect: (event: ObservatoryEvent) => void,
    note = "",
): void {
    const row = selected ? rowsMap.get(selected) : undefined;
    if (!selected) {
        container.replaceChildren(
            h("p", { class: "muted small", text: "Select an entity in the scene or the table to open its evidence in the Inspector." }),
        );
        return;
    }
    if (!row) {
        container.replaceChildren(h("p", { class: "muted small", text: "The selected entity does not exist at the replay cursor." }));
        return;
    }
    const evidence = [...row.evidence].reverse().slice(0, 12);
    container.replaceChildren(
        h("p", row.title ? { title: row.title } : {}, h("strong", { text: `Selected ${row.kind} ${row.label}` }), ` · ${row.where} · ${row.state} · ${row.measures}`),
        ...(row.sharedPrefixBadge
            ? [h("p", { class: "small" }, h("span", { class: "tag", "data-testid": "kv-shared-prefix-badge", text: row.sharedPrefixBadge }))]
            : []),
        // What the pick means for the link (words.ts): it belongs to the selection, not to the readout line above the scene.
        ...(note === "" ? [] : [h("p", { class: "small i3d-selection-note", text: note })]),
        h(
            "ul",
            { class: "related i3d-evidence", "aria-label": "Evidence events, newest first" },
            ...evidence.map((id) => {
                const e = byId.get(id);
                const b = h("button", { type: "button", class: "link", text: e ? `${e.event_type} · ${id}` : id });
                b.addEventListener("click", () => e && onInspect(e));
                return h("li", {}, b);
            }),
        ),
    );
}

export function renderFallbackTable(container: HTMLElement, model: PipelineModel): void {
    const stages = model.stages.filter((s) => s.id !== "layers");
    const table = h(
        "table",
        { class: "i3d-table i3d-fallback-table" },
        h("caption", { text: "Requests per lane and stage at the cursor" }),
        h("thead", {}, h("tr", {}, h("th", { scope: "col", text: "Lane" }), ...stages.map((s) => h("th", { scope: "col", text: s.label })))),
        h(
            "tbody",
            {},
            ...model.lanes.map((l) =>
                h(
                    "tr",
                    {},
                    h("th", { scope: "row", text: `${l.model} @ ${l.nodeId}` }),
                    ...stages.map((s) => {
                        const reqs = model.requests.filter((r) => r.laneKey === l.key && r.stage === s.id);
                        return h("td", { text: reqs.length === 0 ? "—" : reqs.map((r) => `${r.requestId} (${r.state})`).join(", ") });
                    }),
                ),
            ),
        ),
    );
    container.replaceChildren(table);
}

function physicalReadout(list: KvPool["physical"], nowNs: number | null, fullIds: boolean, omitted = 0): string {
    const shown = list.map((p) => physicalOne(p, list.length > 1 || omitted > 0, nowNs, fullIds)).join("");
    const more = omitted > 0 ? ` · ${omitted} more physical model(s) not shown` : "";
    return `${shown}${more}`;
}

function physicalOne(p: KvPhysical, label: boolean, nowNs: number | null, fullIds: boolean): string {
    const parts: string[] = [];
    if (p.cellsTotal !== null) {
        parts.push(`physical ${p.cellsUsed ?? 0}/${p.cellsTotal} cells`);
    } else if (p.nCtx !== null) {
        parts.push(`physical ${p.nCtx} cells`);
    }
    if (p.occupancy !== null) {
        parts.push(`${(p.occupancy * 100).toFixed(0)}% full`);
    }
    if (p.bytesTotal !== null && p.bytesTotal > 0) {
        parts.push(`${fmtBytes(p.bytesUsed ?? 0)} of ${fmtBytes(p.bytesTotal)}`);
    }
    if (p.bytesPerToken !== null) {
        parts.push(`${p.bytesPerToken} bytes/token`);
    }
    if (p.typeK !== null || p.typeV !== null) {
        parts.push(`K ${p.typeK ?? "?"} / V ${p.typeV ?? "?"}`);
    }
    if (p.device !== null) {
        parts.push(p.device);
    }
    if (p.evictions > 0) {
        parts.push(`${p.evictions} evictions (${p.evictedTokens} tokens, ${fmtBytes(p.evictedBytes)}${p.lastEvictReason ? `, last ${p.lastEvictReason}` : ""})`);
    }
    if (p.shifts > 0) {
        parts.push(`${p.shifts} shifts (${p.shiftedTokens} tokens discarded, ${fmtBytes(p.shiftedBytes)})`);
    }
    const who = label ? `model ${p.model ?? p.modelId}: ` : "";
    const seq = p.sequences ? sequenceOwnerText(p.sequences, nowNs, fullIds) : [];
    const head = parts.length === 0 ? "" : ` · ${who}${parts.join(", ")}`;
    return head + seq.map((s) => ` · ${label && parts.length === 0 ? who : ""}${s}`).join("");
}

const ID_SHOWN = 24;

/** A request id as the tab shows it: at most 24 characters, cut in the middle with an ellipsis. The full id is in the title. */
export function shortRequestId(id: string): string {
    const chars = [...id];
    if (chars.length <= ID_SHOWN) {
        return id;
    }
    const head = Math.ceil((ID_SHOWN - 1) / 2);
    return `${chars.slice(0, head).join("")}…${chars.slice(chars.length - (ID_SHOWN - 1 - head)).join("")}`;
}

/** A span of milliseconds in the unit that reads best: seconds under a minute, then minutes, then hours. */
function spanText(ms: number): string {
    const s = Math.round(ms / 1000);
    if (s < 60) {
        return `${s} s`;
    }
    const min = Math.round(s / 60);
    return min < 60 ? `${min} min` : `${Math.round(min / 60)} h`;
}

/**
 * Who owns the sequences of the KV context, as plain sentences. Empty for no snapshot. `nowNs` is the replay cursor
 * (mono_ns): an idle sequence says how long ago it was reported. `fullIds` keeps request ids whole (for the title).
 */
export function sequenceOwnerText(snap: KvSequenceSnapshot, nowNs: number | null = null, fullIds = false): string[] {
    const list = snap.sequences;
    const id = (v: string) => (fullIds ? v : shortRequestId(v));
    const out: string[] = [];
    const exact = !snap.truncated && snap.dropped === 0;
    if (list.length === 0) {
        out.push(snap.dropped > 0 ? "no sequence could be read" : "no sequences reported");
    } else if (list.length === 1 && exact) {
        const s = list[0]!;
        if (s.state === "active") {
            out.push(s.requestId !== null ? `Sequence ${s.seqId}: in use by request ${id(s.requestId)}` : `Sequence ${s.seqId}: in use, request not reported`);
        } else if (s.state === "idle") {
            const age = nowNs !== null && nowNs - snap.atNs >= 1_000_000_000 ? `, ${spanText((nowNs - snap.atNs) / 1e6)} ago` : "";
            const idle = s.idleMs !== null && s.idleMs >= 1000 ? `idle ${spanText(s.idleMs)} at last report` : "idle at last report";
            out.push(`Sequence ${s.seqId}: ${idle}${age}`);
        } else {
            out.push(`Sequence ${s.seqId}: empty`);
        }
    } else if (list.length > 0) {
        const count = (state: string) => list.filter((s) => s.state === state).length;
        const tally = [["in use", count("active")], ["idle", count("idle")], ["empty", count("empty")]]
            .filter(([, n]) => (n as number) > 0)
            .map(([label, n]) => `${n} ${label}`);
        const atLeast = snap.truncated || snap.dropped > 0 ? "at least " : "";
        let text = `${atLeast}${list.length} ${list.length === 1 ? "sequence" : "sequences"}: ${tally.join(", ")}`;
        const ids = list.filter((s) => s.state === "active" && s.requestId !== null).map((s) => s.requestId as string);
        if (ids.length > 0) {
            const shown = ids.slice(0, 3).map(id).join(", ");
            text += `; in use by ${ids.length === 1 ? "request" : "requests"} ${shown}${ids.length > 3 ? ` and ${ids.length - 3} more` : ""}`;
        }
        out.push(text);
    }
    if (snap.dropped > 0) {
        out.push(`${snap.dropped} ${snap.dropped === 1 ? "entry" : "entries"} could not be read`);
    }
    if (snap.delivery === "batched") {
        out.push("updates up to 10 s apart");
    }
    if (snap.sharedPossible === true) {
        out.push("producer reports sequences may share KV cells");
    } else if (snap.sharedPossible === false) {
        out.push("producer reports sequences do not share KV cells");
    }
    if (snap.nCtx !== null && list.reduce((n, s) => n + s.cells, 0) > snap.nCtx) {
        out.push("sequences share cells, so their lengths add up to more than the pool");
    }
    return out;
}
