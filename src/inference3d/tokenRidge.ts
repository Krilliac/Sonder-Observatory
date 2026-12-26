/**
 * Token alternatives ridge of the 3D Inference view: the rows (one sampled
 * token each, with its candidates), which request's rows the view shows, the
 * one rule for which view is drawn (`ridgeView`), and every sentence the
 * ridge adds to the page (`ridgeWords`). Pure: no DOM, no three.js. The only
 * state is two caches (built rows per source object, rows by id per rows
 * array), which change no result.
 *
 * Panels, the legend, the canvas summary and the scene receive finished
 * strings from `ridgeWords`; none of them words the ridge itself.
 *
 * Nothing here is estimated. A rank is matched by token id only; when ids
 * are missing the text says so instead of guessing from probabilities.
 */
import { captureAllowsText } from "./capabilities";
import {
    MAX_RIDGE_REQUESTS,
    TOKEN_RIDGE_ROWS,
    type PipelineModel,
    type SampledRankGap,
    type TokenCandidates,
    type TokenRidgeRow,
    type TokenRidgeSource,
} from "./model";

/** Candidates drawn per row in the scene, the same number as the single-token bars before the ridge. */
export const TOKEN_RIDGE_COLUMNS = 5;

/** Share of the surface colour in the tone of the oldest possible row (row TOKEN_RIDGE_ROWS - 1). */
export const RIDGE_TONE_MAX = 0.6;

/** Entity id of a ridge row: the same id as the token entity of the token panel (`tok:<event_id>`). */
export function tokenRidgeRowId(row: Pick<TokenRidgeRow, "eventId">): string {
    return `tok:${row.eventId}`;
}

/**
 * The ridge row of a token, or null when it has no candidates event.
 *
 * `capturePolicy` is the session's declared text capture policy (null when none was declared); it only chooses
 * the reason given for missing ids. `token` is read, not kept.
 */
export function buildTokenRidgeRow(
    requestId: string,
    requestEntityId: string | null,
    token: TokenCandidates,
    capturePolicy: string | null,
): TokenRidgeRow | null {
    const alternatives = token.alternatives;
    if (!alternatives || alternatives.length === 0 || token.candidatesEventId === null) {
        return null;
    }
    const someId = alternatives.some((a) => a.tokenId !== null);
    const everyId = alternatives.every((a) => a.tokenId !== null);
    const labelled = alternatives.some((a) => a.text !== null || a.tokenId !== null);
    const labels = labelled
        ? alternatives.map((a, i) => (a.text !== null ? JSON.stringify(a.text) : a.tokenId !== null ? `token ${a.tokenId}` : `#${i + 1}`))
        : null;
    const sampledId = token.tokenId;
    const found = sampledId !== null ? alternatives.findIndex((a) => a.tokenId === sampledId) : -1;
    const sampledRank = found >= 0 ? found : null;
    let sampledRankGap: SampledRankGap | null = null;
    if (sampledRank === null) {
        if (sampledId !== null && everyId) {
            sampledRankGap = "outside-top-k";
        } else if (sampledId === null && !someId && capturePolicy !== null && !captureAllowsText(capturePolicy)) {
            sampledRankGap = "capture-off";
        } else {
            sampledRankGap = "ids-missing";
        }
    }
    const ownText = token.text !== null ? JSON.stringify(token.text) : null;
    const rankLabel = sampledRank !== null && labels ? labels[sampledRank]! : null;
    return {
        requestId,
        index: token.index,
        eventId: token.eventId,
        candidatesEventId: token.candidatesEventId,
        probabilities: alternatives.map((a) => a.probability),
        labels,
        sampledRank,
        sampledRankGap,
        sampledLabel: ownText ?? rankLabel ?? (sampledId !== null ? `token ${sampledId}` : null),
        requestEntityId,
        probability: token.probability,
        probabilityBasis: token.probabilityBasis,
        ...(token.cplmCopyGate !== undefined ? { cplmCopyGate: token.cplmCopyGate } : {}),
        capturePolicy,
    };
}

/** Rows by entity id, per rows array. A ridge's rows array is never changed after it is built. */
const rowsById = new WeakMap<readonly TokenRidgeRow[], ReadonlyMap<string, TokenRidgeRow>>();

/**
 * The rows of a ridge by entity id, oldest first: the one lookup from an entity id to its row, used for the
 * entity rows and for the selection readout alike. The read model gives every row of a ridge its own id; were two
 * rows ever to share one, every caller would still be given the same row (the newer one).
 */
export function ridgeRowsById(rows: readonly TokenRidgeRow[]): ReadonlyMap<string, TokenRidgeRow> {
    let known = rowsById.get(rows);
    if (!known) {
        const map = new Map<string, TokenRidgeRow>();
        for (const row of rows) {
            map.set(tokenRidgeRowId(row), row);
        }
        known = map;
        rowsById.set(rows, known);
    }
    return known;
}

/** Rows already built for a source. A source belongs to one derived model, so its rows never change. */
const builtRows = new WeakMap<TokenRidgeSource, TokenRidgeRow[]>();

/**
 * The ridge rows of a source: its last TOKEN_RIDGE_ROWS tokens that have a candidates event, oldest first. Built
 * on first use and then the same array every time, so callers may compare ridges by identity.
 */
export function tokenRidgeRows(source: TokenRidgeSource): TokenRidgeRow[] {
    let rows = builtRows.get(source);
    if (!rows) {
        rows = [];
        for (const entry of source.entries.values()) {
            const row = buildTokenRidgeRow(source.requestId, source.requestEntityId, entry.token, entry.capturePolicy);
            if (row) {
                rows.push(row);
            }
        }
        if (rows.length > TOKEN_RIDGE_ROWS) {
            rows = rows.slice(-TOKEN_RIDGE_ROWS);
        }
        builtRows.set(source, rows);
    }
    return rows;
}

/** The ridge the "Token alternatives" section and view show: one group's rows, and where its facts are found. */
export interface TokenRidgeChoice {
    rows: TokenRidgeRow[];
    /** Key of the group in the model's `tokenRidgeSources` and `tokenRidgeFacts`; null when there are no rows. */
    key: string | null;
    /** The group the rows were built from; null when there are no rows. */
    source: TokenRidgeSource | null;
}

/**
 * The ridge shown for a selection: the selected request's rows when it has candidates at the cursor, the rows of
 * the request (or requestless stream) a selected ridge row belongs to, so picking a row does not jump to another
 * request, else the model's default. Only the chosen source's rows are built. This chooses what the "Token
 * alternatives" section and view show; the bars beside Output in the pipeline view do not follow it.
 */
export function chooseTokenRidge(
    model: Pick<PipelineModel, "tokenRidge" | "tokenRidgeKey" | "tokenRidgeSources">,
    selected: string | null,
): TokenRidgeChoice {
    const fallback: TokenRidgeChoice = {
        rows: model.tokenRidge,
        key: model.tokenRidgeKey,
        source: model.tokenRidgeKey !== null ? (model.tokenRidgeSources.get(model.tokenRidgeKey) ?? null) : null,
    };
    if (selected === null) {
        return fallback;
    }
    const ofRequest = model.tokenRidgeSources.get(selected);
    if (ofRequest) {
        const rows = tokenRidgeRows(ofRequest);
        return rows.length > 0 ? { rows, key: selected, source: ofRequest } : fallback;
    }
    if (!selected.startsWith("tok:")) {
        return fallback;
    }
    // A token entity: find the source that holds its event (no ids are built for the search).
    const eventId = selected.slice(4);
    if (model.tokenRidge.some((row) => row.eventId === eventId)) {
        return fallback;
    }
    for (const [key, source] of model.tokenRidgeSources) {
        for (const entry of source.entries.values()) {
            if (entry.token.eventId === eventId) {
                const rows = tokenRidgeRows(source);
                // The token may be older than the rows kept for its request.
                return rows.some((row) => row.eventId === eventId) ? { rows, key, source } : fallback;
            }
        }
    }
    return fallback;
}

/** Label of candidate `i` of a row: its text or token id, else its rank (`#1` is the most probable). */
export function ridgeColumnLabel(row: Pick<TokenRidgeRow, "labels">, i: number): string {
    return row.labels?.[i] ?? `#${i + 1}`;
}

/** The candidates of a row as text, most probable first: `"the" 0.612, "a" 0.200`. */
export function ridgeCandidatesText(row: Pick<TokenRidgeRow, "labels" | "probabilities">): string {
    return row.probabilities.map((p, i) => `${ridgeColumnLabel(row, i)} ${p.toFixed(3)}`).join(", ");
}

/** Rank of the sampled token as text, or the reason there is none. */
export function sampledRankText(row: Pick<TokenRidgeRow, "sampledRank" | "sampledRankGap" | "probabilities" | "capturePolicy">): string {
    if (row.sampledRank !== null) {
        return `rank ${row.sampledRank + 1} of ${row.probabilities.length}`;
    }
    switch (row.sampledRankGap) {
        case "outside-top-k":
            return `sampled token outside the top ${row.probabilities.length}`;
        case "capture-off":
            return `token identities are not captured (text capture is ${row.capturePolicy ?? "off"})`;
        default:
            return "token ids are not reported, so the rank is unknown";
    }
}

/** Sampled token of a row as text, or why it has none. */
export function sampledTokenText(row: Pick<TokenRidgeRow, "sampledLabel" | "sampledRankGap">): string {
    return row.sampledLabel ?? (row.sampledRankGap === "capture-off" ? "not captured" : "not reported");
}

/** The candidates and the sampled token's rank of a row, as the selection readout and the entity rows give them. */
export function ridgeRowDetail(row: Pick<TokenRidgeRow, "labels" | "probabilities" | "sampledRank" | "sampledRankGap" | "capturePolicy">): string {
    return `${ridgeCandidatesText(row)} · ${sampledRankText(row)}`;
}

/**
 * What the canvas shows of the token alternatives:
 * - `pipeline`: the default framing; the bars beside Output follow the pipeline's own rule, not the ridge;
 * - `ridge`: the "Token alternatives" view, every row of the shown ridge close up;
 * - `none`: no canvas (no WebGL 2, or the context is lost), so nothing may be said about a scene.
 */
export type RidgeView = "pipeline" | "ridge" | "none";

/**
 * The view rule. This is its only copy: the panel asks it, and the legend, the note, the button and the scene
 * follow its answer. `wanted` is the user's wish (the "Token alternatives" button); it is kept while there is
 * nothing to show and takes effect when the shown ridge has more than one row.
 */
export function ridgeView(input: { scene: boolean; contextLost: boolean; wanted: boolean; rows: number }): RidgeView {
    if (!input.scene || input.contextLost) {
        return "none";
    }
    return input.wanted && input.rows > 1 ? "ridge" : "pipeline";
}

/** Everything `ridgeWords` reads. Plain data; every number is read off events, none is inferred from the rows. */
export interface RidgeWordsInput {
    view: RidgeView;
    /** The shown ridge, oldest first. */
    rows: readonly TokenRidgeRow[];
    /** The group's request id; ignored when `requestless`. */
    requestId: string;
    /** The rows are candidates events that carry no request id (one producer stream and session). */
    requestless: boolean;
    /** Candidates events of the group at the cursor: all of them, and those with at least one readable candidate. */
    events: number;
    readable: number;
    /** Highest `index` on the group's inference.token.generated events; null when none carries one. */
    newestOutputIndex: number | null;
    /** The group's inference.token.generated events that arrived after its newest candidates event. */
    outputEventsAfter: number;
    /** The scene tints older rows (`ridgeToned`); false when its colours cannot be mixed. */
    toned: boolean;
    /** Set when the selected entity is a request whose own rows are not the ones shown; else null. */
    selection: null | { kind: "request" | "runtime turn"; label: string; events: number; readable: number };
}

/** One legend entry: the swatch's CSS class and the text. */
export interface RidgeLegendItem {
    swatch: string;
    text: string;
}

/** Every string the ridge adds to the page, finished. */
export interface RidgeWords {
    /** The note above the "Token alternatives" table. */
    note: string;
    /** The table's caption. */
    caption: string;
    /** Head of the table's first column: what one row is. */
    rowHead: string;
    /** Legend entries of the "Token alternatives" view; empty in any other view. */
    legend: RidgeLegendItem[];
    /** Clause for the canvas summary (starts with "; "); empty unless the view is `ridge`. */
    summary: string;
    /** The block's label on the canvas; empty unless the view is `ridge`. */
    sceneLabel: string;
    /** State of the camera row's "Token alternatives" button. */
    button: { hidden: boolean; pressed: boolean };
    /** The "Token alternatives" section has nothing to show. */
    sectionHidden: boolean;
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/**
 * The words for a ridge in a view. Pure, and the only place a sentence about the ridge is made, so each sentence
 * has one set of conditions. In view `none` nothing mentions a scene, a bar or a button; in no view does a
 * sentence mention the bars beside Output, which follow the pipeline's own rule and may belong to another request.
 */
export function ridgeWords(input: RidgeWordsInput): RidgeWords {
    const { view, rows, requestless, events, readable } = input;
    const count = rows.length;
    const group = requestless ? "events without a request id" : `request ${input.requestId}`;
    // Without a request id the words claim what holds for every such ridge: a row shows one candidates event. They
    // do not claim a row for every candidates event, or that the rows are the newest events, because a later event
    // for the same token takes the earlier one's row (the row keeps its place).
    const caption = requestless
        ? `Rows for the candidates events of one producer stream and session that carry no request id, one candidates event per row, newest row first, at most ${TOKEN_RIDGE_ROWS} rows; select one to inspect its evidence`
        : `The newest tokens of one request that have a candidates event, newest first, at most ${TOKEN_RIDGE_ROWS}; select one to inspect its evidence`;
    // Without a request id a row is a candidates event (the newest one of its token), and the words say so.
    const rowHead = requestless ? "Candidates event" : "Token";
    const button = { hidden: view === "none" || count <= 1, pressed: view === "ridge" };
    if (count === 0) {
        return { note: "", caption, rowHead, legend: [], summary: "", sceneLabel: "", button, sectionHidden: true };
    }
    const ridge = view === "ridge";
    const countText =
        `${group.charAt(0).toUpperCase()}${group.slice(1)}: ${plural(events, "candidates event", "candidates events")}` +
        (events > readable ? ` (${events - readable} without a readable candidate)` : "") +
        ` at the cursor; ${plural(count, "row", "rows")} shown, newest first (at most ${TOKEN_RIDGE_ROWS}).`;

    // What the front row leaves out. With indexes on both sides, the two indexes; else only the order of arrival.
    const front = rows[count - 1]!.index;
    const reached = input.newestOutputIndex;
    let lag = "";
    if (!requestless && front !== null && reached !== null) {
        if (reached > front) {
            lag = `The request's output has reached #${reached}; the newest token shown is #${front}.`;
        }
    } else if (input.outputEventsAfter > 0) {
        lag = `${plural(input.outputEventsAfter, "output event", "output events")} of ${requestless ? "this stream and session" : "this request"} arrived after its newest candidates event.`;
    }

    let selection = "";
    if (input.selection) {
        const { kind, label } = input.selection;
        const tail = `; the rows are those of ${group}.`;
        if (input.selection.events === 0) {
            selection = `The selected ${kind} ${label} has no candidates events at the cursor${tail}`;
        } else if (input.selection.readable === 0) {
            selection = `The selected ${kind} ${label} has ${plural(input.selection.events, "candidates event", "candidates events")} at the cursor, none with a readable candidate${tail}`;
        } else {
            selection = `The candidates of the selected ${kind} ${label} are no longer kept (the ${MAX_RIDGE_REQUESTS} requests with the newest candidates events are)${tail}`;
        }
    }

    const viewText = ridge
        ? "The scene shows these rows, the newest in front."
        : view === "pipeline" && count > 1
          ? "The scene's Token alternatives button shows these rows close up."
          : "";
    const columns =
        ridge && rows.some((r) => r.probabilities.length > TOKEN_RIDGE_COLUMNS)
            ? `The scene draws the ${TOKEN_RIDGE_COLUMNS} most probable candidates of each row.`
            : "";
    const ranks = rows.every((r) => r.labels === null)
        ? "Candidates are labelled by rank (#1 is the most probable)." + (ridge ? " No bar is marked as sampled." : "")
        : "";
    const note = [countText, selection, lag, viewText, columns, ranks, "Select a row to read its candidates."].filter(Boolean).join(" ");

    const legend: RidgeLegendItem[] = [];
    if (ridge) {
        legend.push({
            swatch: "i3d-sw-ridge",
            text:
                (requestless
                    ? `Token alternatives view: rows of bars for ${group}, one candidates event per row, ` +
                      `the ${count} newest rows (at most ${TOKEN_RIDGE_ROWS}), the newest row in front and older rows behind it`
                    : `Token alternatives view: one row of bars per token with a candidates event of ${group}, ` +
                      `the ${count} newest (at most ${TOKEN_RIDGE_ROWS}), the newest in front and older rows behind it`) +
                (input.toned ? ", tinted toward the panel colour with age" : "") +
                `; across a row up to ${TOKEN_RIDGE_COLUMNS} candidates, most probable on the left; bar height = probability.` +
                (lag ? ` ${lag}` : "") +
                (selection ? ` ${selection}` : ""),
        });
        if (rows.some((r) => r.sampledRank !== null && r.sampledRank < TOKEN_RIDGE_COLUMNS)) {
            legend.push({
                swatch: "i3d-sw-chosen",
                text: `Bar with a cap and an outline: the candidate that was sampled (only where token ids are reported and it is among the ${TOKEN_RIDGE_COLUMNS} drawn)`,
            });
        }
        legend.push({ swatch: "i3d-sw-rowsel", text: `Frame around one row with a block at each end: the selected ${requestless ? "row" : "token"}` });
    }
    return {
        note,
        caption,
        rowHead,
        legend,
        summary: ridge ? `; token alternatives view: ${plural(count, "row", "rows")} of ${group}` : "",
        sceneLabel: ridge ? `Token alternatives · ${group}` : "",
        button,
        sectionHidden: false,
    };
}

/**
 * The `ridgeWords` input for a model, the ridge chosen from it and a view. Pure. `selected` is the selected entity
 * id; it yields a `selection` only when it is a request entity of the model whose own rows are not the ones shown.
 */
export function ridgeWordsInput(
    model: Pick<PipelineModel, "requests" | "tokenRidgeFacts">,
    choice: TokenRidgeChoice,
    view: RidgeView,
    selected: string | null,
    toned: boolean,
): RidgeWordsInput {
    const facts = choice.key !== null ? model.tokenRidgeFacts.get(choice.key) : undefined;
    const requestId = choice.source?.requestId ?? "";
    const request = selected !== null && selected !== choice.key ? model.requests.find((r) => r.id === selected) : undefined;
    const own = request ? model.tokenRidgeFacts.get(request.id) : undefined;
    return {
        view,
        rows: choice.rows,
        requestId,
        requestless: requestId === "",
        events: facts?.events ?? 0,
        readable: facts?.readable ?? 0,
        // An index is an identity only within a request.
        newestOutputIndex: requestId === "" ? null : (facts?.newestOutputIndex ?? null),
        outputEventsAfter: facts?.outputEventsAfter ?? 0,
        toned,
        selection:
            request && choice.rows.length > 0
                ? { kind: request.role === "runtime" ? "runtime turn" : "request", label: request.requestId, events: own?.events ?? 0, readable: own?.readable ?? 0 }
                : null,
    };
}

function channels(hex: string): [number, number, number] | null {
    const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(hex);
    if (short) {
        return [parseInt(short[1]! + short[1]!, 16), parseInt(short[2]! + short[2]!, 16), parseInt(short[3]! + short[3]!, 16)];
    }
    const long = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
    return long ? [parseInt(long[1]!, 16), parseInt(long[2]!, 16), parseInt(long[3]!, 16)] : null;
}

/**
 * Colour of a ridge row that is `back` rows behind the newest: the bar colour mixed toward the surface colour,
 * by `RIDGE_TONE_MAX` for the oldest possible row. Opaque, so depth sorting never matters. Position carries the
 * order; the tone only supports it. Both colours must be `#rgb` or `#rrggbb` (the design tokens are); with any
 * other form the bar colour is returned unmixed.
 */
export function ridgeRowTone(bar: string, surface: string, back: number): string {
    const from = channels(bar);
    const to = channels(surface);
    if (back <= 0 || !from || !to) {
        return bar;
    }
    const t = (Math.min(back, TOKEN_RIDGE_ROWS - 1) / (TOKEN_RIDGE_ROWS - 1)) * RIDGE_TONE_MAX;
    return `#${from.map((c, i) => Math.round(c + (to[i]! - c) * t).toString(16).padStart(2, "0")).join("")}`;
}

/**
 * True when the scene tints older rows: the second row's tone differs from the bar colour. False when a colour is
 * not a hex colour (the rows are then all of the bar colour) or the two colours are the same.
 */
export function ridgeToned(bar: string, surface: string): boolean {
    return ridgeRowTone(bar, surface, 1).toLowerCase() !== bar.toLowerCase();
}
