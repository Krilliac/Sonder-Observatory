/**
 * "Compare" view: two sessions side by side (A = baseline, B = candidate).
 * Implements ObservatoryPanel so the host can mount it as an analysis tab or
 * an extra panel; see docs/integration/compare.md for the wiring.
 */
import { isDesktop as defaultIsDesktop, openRecordingNative, type OpenedRecording } from "../integrations/desktop";
import type { ObservatoryEvent } from "../protocol/events";
import { MAX_RECORDING_BYTES, recordingTooLarge } from "../recording/limits";
import { RECORDING_EXTENSION } from "../recording/sobs";
import { CHUNKED_LOAD_THRESHOLD_CHARS, loadRecordingChunked, loadRecordingStream } from "../renderer/chunkedLoad";
import { h } from "../renderer/dom";
import type { ObservatoryPanel, PanelContext } from "../renderer/panels";
import { comparisonPanelWindow, type Comparison } from "./compare";
import { CompareController, type CompareControllerOptions, type LoadResult, type SideId } from "./controller";
import { METRICS, type MetricDelta } from "./delta";
import { SEVERITY_TEXT, VERDICT_TEXT, describeAlignment, edgeText, formatDelta, formatValue, nodeText, presentDelta } from "./present";
import { ALIGN_MODES, type AlignMode } from "./summary";
import "./compare.css";

export { ROW_METRICS } from "./compare";

/** Aligned rows rendered at most (large sessions); the rest are summarized. */
export const MAX_ROWS = 200;

const MODE_LABEL: Record<AlignMode, string> = { run: "Run", request: "Request", turn: "Turn" };

export interface ComparePanelOptions extends CompareControllerOptions {
    /** Label for the viewer's current session, e.g. "live: ws://127.0.0.1:7878" or a file name. */
    describeCurrent?: () => string;
    /** Largest raw file size accepted from the Compare file picker (default MAX_RECORDING_BYTES). */
    maxBytes?: number;
    /** Byte/char threshold above which Compare streams or chunks parsing (default CHUNKED_LOAD_THRESHOLD_CHARS). */
    chunkedThresholdBytes?: number;
    /** Desktop detection override (defaults to Tauri runtime check). */
    isDesktop?: () => boolean;
    /** Native recording open dialog override (defaults to desktop bridge openRecordingNative). */
    openNative?: () => Promise<OpenedRecording | null>;
}

function errorMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

export class ComparePanel implements ObservatoryPanel {
    readonly id = "compare";
    readonly title = "Compare";
    readonly controller: CompareController;
    private readonly describeCurrent: (() => string) | undefined;
    private readonly maxBytes: number;
    private readonly chunkedThresholdBytes: number;
    private readonly isDesktopFn: () => boolean;
    private readonly openNativeFn: () => Promise<OpenedRecording | null>;
    private container: HTMLElement | null = null;
    private ctx: PanelContext | null = null;
    private results: HTMLElement | null = null;
    private sideEls: Partial<
        Record<SideId, { source: HTMLElement; warning: HTMLElement; error: HTMLElement; current: HTMLButtonElement; clear: HTMLButtonElement }>
    > = {};
    private sideLoadTokens: Record<SideId, number> = { a: 0, b: 0 };
    private sideAborts: Record<SideId, AbortController | null> = { a: null, b: null };
    private modeInputs: HTMLInputElement[] = [];
    private prefixInputs: Partial<Record<SideId, HTMLInputElement>> = {};
    private prefixResetBtn: HTMLButtonElement | null = null;
    private frozenComparison: { comparison: Comparison; label: string } | null = null;
    private snapshotLabel: HTMLElement | null = null;
    private liveButton: HTMLButtonElement | null = null;
    private lastStamp = "";
    private refreshTimer: ReturnType<typeof setTimeout> | null = null;

    constructor(options: ComparePanelOptions = {}) {
        this.controller = new CompareController(options);
        this.describeCurrent = options.describeCurrent;
        this.maxBytes = options.maxBytes ?? MAX_RECORDING_BYTES;
        this.chunkedThresholdBytes = options.chunkedThresholdBytes ?? CHUNKED_LOAD_THRESHOLD_CHARS;
        this.isDesktopFn = options.isDesktop ?? defaultIsDesktop;
        this.openNativeFn = options.openNative ?? (() => openRecordingNative());
    }

    render(container: HTMLElement, ctx: PanelContext): void {
        this.ctx = ctx;
        this.controller.setCurrent(ctx.all, this.describeCurrent?.() ?? "current session");
        if (this.container !== container || !container.contains(this.results)) {
            this.container = container;
            container.replaceChildren(this.build());
            this.lastStamp = "";
        }
        this.update();
    }

    /** Loads recording text into a side (file picker, desktop "Compare with…", tests). */
    loadRecordingText(side: SideId, text: string, label: string): LoadResult {
        this.supersedeSide(side);
        const result = this.controller.loadRecordingText(side, text, label);
        this.update();
        return result;
    }

    /** Uses parsed events as a side (for example a second live connection's events). */
    setRecording(side: SideId, events: readonly ObservatoryEvent[], label: string): void {
        this.supersedeSide(side);
        this.controller.setRecording(side, events, label);
        this.update();
    }

    comparison(): Comparison | null {
        return this.controller.comparison();
    }

    private supersedeSide(side: SideId): number {
        this.sideAborts[side]?.abort();
        this.sideAborts[side] = null;
        this.sideLoadTokens[side] += 1;
        return this.sideLoadTokens[side];
    }

    private failSide(side: SideId, token: number, message: string): void {
        if (token !== this.sideLoadTokens[side]) {
            return;
        }
        this.sideAborts[side] = null;
        this.controller.setError(side, message);
        this.update();
    }

    private openFile(side: SideId, file: File): void {
        const token = this.supersedeSide(side);
        if (file.size > this.maxBytes) {
            this.failSide(side, token, `Could not load ${file.name}: ${recordingTooLarge(this.maxBytes).message}`);
            return;
        }
        if (file.size >= this.chunkedThresholdBytes && typeof file.stream === "function") {
            this.loadStream(side, token, file.stream(), file.name, file.size);
            return;
        }
        void file.text().then(
            (text) => {
                if (token !== this.sideLoadTokens[side]) {
                    return;
                }
                if (text.length >= this.chunkedThresholdBytes) {
                    this.loadChunkedText(side, token, text, file.name);
                    return;
                }
                this.controller.loadRecordingText(side, text, file.name);
                this.update();
            },
            (err: unknown) => {
                this.failSide(side, token, `Could not read ${file.name}: ${errorMessage(err)}`);
            },
        );
    }

    private openNativeSide(side: SideId): void {
        const token = this.supersedeSide(side);
        void this.openNativeFn().then(
            (opened) => {
                if (!opened) {
                    return;
                }
                if (token !== this.sideLoadTokens[side]) {
                    if (opened.stream) {
                        void opened.stream.cancel().catch(() => undefined);
                    }
                    return;
                }
                if (opened.stream) {
                    this.loadStream(side, token, opened.stream, opened.label);
                    return;
                }
                const text = opened.text ?? "";
                if (text.length >= this.chunkedThresholdBytes) {
                    this.loadChunkedText(side, token, text, opened.label);
                    return;
                }
                this.controller.loadRecordingText(side, text, opened.label);
                this.update();
            },
            (err: unknown) => {
                this.failSide(side, token, `Could not open recording: ${errorMessage(err)}`);
            },
        );
    }

    private loadStream(side: SideId, token: number, stream: ReadableStream<Uint8Array>, label: string, totalBytes?: number): void {
        const abort = new AbortController();
        this.sideAborts[side] = abort;
        void loadRecordingStream(stream, {
            ...(totalBytes !== undefined ? { totalBytes } : {}),
            maxBytes: this.maxBytes,
            signal: abort.signal,
        }).then(
            (loaded) => {
                if (token !== this.sideLoadTokens[side]) {
                    return;
                }
                this.sideAborts[side] = null;
                this.controller.applyLoadedRecording(side, loaded, label);
                this.update();
            },
            (err: unknown) => {
                if (err instanceof Error && err.name === "AbortError") {
                    return;
                }
                this.failSide(side, token, `Could not load ${label}: ${errorMessage(err)}`);
            },
        );
    }

    private loadChunkedText(side: SideId, token: number, text: string, label: string): void {
        const abort = new AbortController();
        this.sideAborts[side] = abort;
        void loadRecordingChunked(text, { signal: abort.signal }).then(
            (loaded) => {
                if (token !== this.sideLoadTokens[side]) {
                    return;
                }
                this.sideAborts[side] = null;
                this.controller.applyLoadedRecording(side, loaded, label);
                this.update();
            },
            (err: unknown) => {
                if (err instanceof Error && err.name === "AbortError") {
                    return;
                }
                this.failSide(side, token, `Could not load ${label}: ${errorMessage(err)}`);
            },
        );
    }

    // ------------------------------------------------------------------ DOM

    private build(): HTMLElement {
        const sides = (["a", "b"] as const).map((id) => this.buildSide(id));
        const swap = h("button", { type: "button", class: "compare-swap", text: "Swap A ↔ B" });
        swap.addEventListener("click", () => {
            this.supersedeSide("a");
            this.supersedeSide("b");
            this.controller.swap();
            this.update();
        });
        const radios = ALIGN_MODES.map((mode) => {
            const input = h("input", { type: "radio", name: "compare-align", value: mode, checked: mode === this.controller.mode });
            input.addEventListener("change", () => {
                if (input.checked) {
                    this.controller.setMode(mode);
                    this.update();
                }
            });
            return input;
        });
        this.modeInputs = radios;
        const prefixInput = (id: SideId, label: string): HTMLInputElement => {
            const input = h("input", {
                type: "number",
                class: "compare-prefix-input mono",
                min: "0",
                step: "1",
                inputmode: "numeric",
                placeholder: "All",
                "aria-label": `${label} prefix event count`,
                "data-testid": `compare-prefix-${id}`,
            });
            input.addEventListener("change", () => {
                const raw = input.value.trim();
                if (raw === "") {
                    this.controller.setPrefixCount(id, undefined);
                } else {
                    const parsed = Number(raw);
                    this.controller.setPrefixCount(id, Number.isFinite(parsed) ? parsed : undefined);
                }
                this.update();
            });
            return input;
        };
        const prefixA = prefixInput("a", "A baseline");
        const prefixB = prefixInput("b", "B candidate");
        const prefixReset = h("button", {
            type: "button",
            class: "compare-prefix-reset",
            text: "Full",
            "aria-label": "Reset both prefix counts to full sessions",
            "data-testid": "compare-prefix-reset",
        });
        prefixReset.addEventListener("click", () => {
            this.controller.clearPrefixCounts();
            this.update();
        });
        const freeze = h("button", { type: "button", text: "Freeze snapshot", "data-testid": "compare-freeze" });
        freeze.addEventListener("click", () => {
            const comparison = this.controller.snapshot();
            if (comparison === null) {
                return;
            }
            const a = this.controller.side("a");
            const b = this.controller.side("b");
            this.frozenComparison = {
                comparison,
                label: `Frozen ${comparison.mode} snapshot · A ${a.label} (${comparison.a.totals.events} events) · B ${b.label} (${comparison.b.totals.events} events)`,
            };
            this.lastStamp = "";
            this.update();
        });
        const live = h("button", { type: "button", text: "Return to live", "data-testid": "compare-live", hidden: true });
        live.addEventListener("click", () => {
            this.frozenComparison = null;
            this.lastStamp = "";
            this.update();
            freeze.focus();
        });
        this.snapshotLabel = h("p", { role: "status", "data-testid": "compare-snapshot-label", hidden: true });
        this.liveButton = live;
        this.prefixInputs = { a: prefixA, b: prefixB };
        this.prefixResetBtn = prefixReset;
        this.results = h("div", { class: "compare-results", "aria-live": "polite" });
        return h(
            "section",
            { class: "compare", "aria-label": "Session comparison" },
            h("div", { class: "compare-sources" }, sides[0]!, swap, sides[1]!),
            h(
                "div",
                { class: "compare-controls" },
                h(
                    "fieldset",
                    { class: "compare-align" },
                    h("legend", { text: "Align by" }),
                    ...radios.map((r, i) => h("label", { class: "check" }, r, ` ${MODE_LABEL[ALIGN_MODES[i]!]}`)),
                ),
                h(
                    "div",
                    { class: "compare-prefix", role: "group", "aria-label": "Prefix event bounds" },
                    h("span", { class: "compare-prefix-legend", text: "Prefix" }),
                    h("label", { class: "compare-prefix-label" }, "A ", prefixA),
                    h("label", { class: "compare-prefix-label" }, "B ", prefixB),
                    prefixReset,
                    freeze,
                    live,
                ),
            ),
            this.snapshotLabel,
            this.results,
        );
    }

    private buildSide(id: SideId): HTMLElement {
        const inputId = `compare-file-${id}`;
        const file = h("input", {
            id: inputId,
            type: "file",
            class: "sr-only",
            accept: `${RECORDING_EXTENSION},.ndjson,.jsonl,.json`,
        });
        file.addEventListener("change", () => {
            const f = file.files?.[0];
            file.value = "";
            if (!f) {
                return;
            }
            this.openFile(id, f);
        });
        const openLabel = h("label", { class: "button-like", for: inputId, text: "Open recording…" });
        if (this.isDesktopFn()) {
            openLabel.title = "Open a .sobs / .ndjson recording with the native file dialog";
            openLabel.addEventListener(
                "click",
                (ev) => {
                    ev.preventDefault();
                    this.openNativeSide(id);
                },
                { capture: true },
            );
        }
        const current = h("button", { type: "button", class: "compare-use-current", text: "Use current session" });
        current.addEventListener("click", () => {
            this.supersedeSide(id);
            this.controller.useCurrent(id);
            this.update();
        });
        const clear = h("button", { type: "button", class: "compare-clear", text: "Clear" });
        clear.addEventListener("click", () => {
            this.supersedeSide(id);
            this.controller.clear(id);
            this.update();
        });
        const source = h("p", { class: "compare-source" });
        const warning = h("p", { class: "compare-warning muted", role: "status", hidden: true });
        const error = h("p", { class: "compare-error", role: "alert", hidden: true });
        this.sideEls[id] = { source, warning, error, current, clear };
        const title = this.controller.side(id).title;
        return h(
            "div",
            { class: `compare-side compare-side-${id}`, "data-side": id, role: "group", "aria-label": title },
            h("h3", { text: title }),
            source,
            warning,
            error,
            h(
                "div",
                { class: "compare-side-actions" },
                openLabel,
                file,
                current,
                clear,
            ),
        );
    }

    private update(): void {
        if (!this.container || !this.results) {
            return;
        }
        const stamp = this.controller.stamp();
        this.scheduleRefresh();
        if (stamp === this.lastStamp) {
            return;
        }
        this.lastStamp = stamp;
        for (const id of ["a", "b"] as const) {
            const els = this.sideEls[id]!;
            const v = this.controller.side(id);
            const parts: (Node | string)[] = [];
            if (v.kind === "empty") {
                parts.push(h("span", { class: "muted", text: v.label }));
            } else {
                parts.push(h("span", { class: "compare-kind", text: v.kind === "current" ? "Current session: " : "Recording: " }));
                parts.push(h("span", { class: "compare-label mono", text: v.label }));
                parts.push(
                    h("span", {
                        class: "muted",
                        text: ` · ${v.prefixCount !== null && v.events !== null ? `${v.prefixCount}/${v.events}` : (v.events ?? 0)} events${v.rejected ? ` · ${v.rejected} rejected` : ""}${v.truncated ? " · truncated" : ""}`,
                    }),
                );
                if (v.synthetic) {
                    parts.push(" ", h("span", { class: "badge badge-synthetic", text: "synthetic" }));
                }
            }
            els.source.replaceChildren(...parts);
            els.warning.hidden = v.truncated === null;
            els.warning.textContent = v.truncated?.message ?? "";
            els.error.hidden = v.error === null;
            els.error.textContent = v.error ?? "";
            els.current.disabled = v.kind === "current";
            els.clear.disabled = v.kind === "empty";
        }
        for (const input of this.modeInputs) {
            input.checked = input.value === this.controller.mode;
        }
        for (const id of ["a", "b"] as const) {
            const pInput = this.prefixInputs[id];
            if (pInput) {
                const eff = this.controller.effectiveCount(id);
                const nextVal = eff === null ? "" : String(eff);
                if (pInput.value !== nextVal) {
                    pInput.value = nextVal;
                }
            }
        }
        if (this.prefixResetBtn) {
            this.prefixResetBtn.disabled = !this.controller.compareState().bounded;
        }
        if (this.snapshotLabel) {
            this.snapshotLabel.hidden = this.frozenComparison === null;
            this.snapshotLabel.textContent = this.frozenComparison?.label ?? "";
        }
        if (this.liveButton) {
            this.liveButton.hidden = this.frozenComparison === null;
        }
        const c = this.frozenComparison?.comparison ?? this.controller.comparison();
        this.results.replaceChildren(...(c ? renderComparison(c) : [renderEmpty()]));
    }

    private scheduleRefresh(): void {
        const ms = this.controller.pendingRefreshMs();
        if (ms === null || this.refreshTimer !== null) {
            return;
        }
        this.refreshTimer = setTimeout(() => {
            this.refreshTimer = null;
            if (this.container && this.ctx && this.container.isConnected && !this.container.hidden) {
                this.render(this.container, this.ctx);
            }
        }, ms + 10);
    }
}

function renderEmpty(): HTMLElement {
    return h("p", {
        class: "muted compare-empty",
        text: "Choose a session for A (baseline) and B (candidate): open a recording, or use the current session (fixture, file or live connection).",
    });
}

function verdictCell(d: MetricDelta): HTMLElement {
    return h("td", { class: `compare-verdict verdict-${d.verdict}`, text: VERDICT_TEXT[d.verdict] });
}

function heading(text: string, id: string): HTMLElement {
    return h("h3", { id, class: "compare-heading", text });
}

/** DOM for a comparison (results area of the panel). */
export function renderComparison(c: Comparison): HTMLElement[] {
    const out: HTMLElement[] = [];
    if (c.a.synthetic || c.b.synthetic) {
        out.push(
            h("p", {
                class: "provenance synthetic compare-provenance",
                text: `Synthetic data in ${c.a.synthetic && c.b.synthetic ? "A and B" : c.a.synthetic ? "A" : "B"}: generated by fixture scripts, not measured.`,
            }),
        );
    }
    out.push(...renderTotals(c), ...renderRows(c), ...renderFindings(c), ...renderGraph(c));
    return out;
}

function renderTotals(c: Comparison): HTMLElement[] {
    const rows = c.totals.filter((d) => d.verdict !== "n/a");
    const body = rows.map((d) => {
        const cell = presentDelta(d);
        return h(
            "tr",
            { "data-metric": d.key, "data-verdict": d.verdict },
            h("th", { scope: "row", text: cell.label }),
            h("td", { class: "num", text: cell.a }),
            h("td", { class: "num", text: cell.b }),
            h("td", { class: "num", text: cell.delta }),
            verdictCell(d),
        );
    });
    return [
        heading("Session totals", "compare-totals-heading"),
        h(
            "table",
            { id: "compare-totals", class: "compare-table", "aria-labelledby": "compare-totals-heading" },
            h(
                "thead",
                {},
                h(
                    "tr",
                    {},
                    h("th", { scope: "col", text: "Metric" }),
                    h("th", { scope: "col", text: "A" }),
                    h("th", { scope: "col", text: "B" }),
                    h("th", { scope: "col", text: "Δ (B − A)" }),
                    h("th", { scope: "col", text: "Change" }),
                ),
            ),
            h("tbody", {}, ...body),
        ),
    ];
}

function renderRows(c: Comparison): HTMLElement[] {
    const window = comparisonPanelWindow(c, 0, MAX_ROWS);
    const shown = METRICS.map((m, index) => ({ m, index })).filter(({ m }) => window.shownMetrics.includes(m.key));
    const rows = window.rows;
    const statusText = { matched: "matched", "only-a": "only in A", "only-b": "only in B" } as const;
    const body = rows.map((r) => {
        const metricDeltas = shown.length > 0 ? r.deltas : [];
        return h(
            "tr",
            { "data-status": r.status },
            h("th", { scope: "row", class: "mono", text: r.label }),
            h("td", { class: `compare-status status-${r.status}`, text: statusText[r.status] }),
            ...shown.map(({ m, index }) => {
                const d = metricDeltas[index]!;
                return h(
                    "td",
                    { class: "num", "data-metric": m.key, "data-verdict": d.verdict },
                    h("div", { text: `${formatValue(d.unit, d.a)} → ${formatValue(d.unit, d.b)}` }),
                    d.verdict === "n/a" ? null : h("div", { class: `compare-delta verdict-${d.verdict}`, text: `${formatDelta(d)} · ${VERDICT_TEXT[d.verdict]}` }),
                );
            }),
        );
    });
    const out: HTMLElement[] = [
        heading(`Aligned by ${c.mode}`, "compare-rows-heading"),
        h("p", { class: "muted compare-alignment", text: describeAlignment(c.alignment) }),
    ];
    if (c.rows.length === 0) {
        out.push(h("p", { class: "muted", text: `Neither session reports any ${c.mode}s.` }));
        return out;
    }
    out.push(
        h(
            "div",
            { class: "compare-scroll", tabindex: 0, role: "region", "aria-labelledby": "compare-rows-heading" },
            h(
                "table",
                { id: "compare-rows", class: "compare-table", "aria-labelledby": "compare-rows-heading" },
                h(
                    "thead",
                    {},
                    h(
                        "tr",
                        {},
                        h("th", { scope: "col", text: MODE_LABEL[c.mode] }),
                        h("th", { scope: "col", text: "Status" }),
                        ...shown.map(({ m }) => h("th", { scope: "col", text: `${m.label} (A → B)` })),
                    ),
                ),
                h("tbody", {}, ...body),
            ),
        ),
    );
    if (c.rows.length > rows.length) {
        out.push(h("p", { class: "muted", text: `Showing the first ${rows.length} of ${c.rows.length} ${c.mode}s.` }));
    }
    return out;
}

function findingItem(text: string, severity: "info" | "warning" | "critical", extra?: string): HTMLElement {
    return h(
        "li",
        { class: "compare-finding" },
        h("span", { class: `sev-label sev-${severity}`, text: SEVERITY_TEXT[severity] }),
        " ",
        h("span", { text }),
        extra ? h("span", { class: "muted", text: ` ${extra}` }) : null,
    );
}

function list(group: string, title: string, items: HTMLElement[], empty: string): HTMLElement {
    return h(
        "div",
        { class: "compare-group", "data-group": group },
        h("h4", { text: `${title} (${items.length})` }),
        items.length > 0 ? h("ul", { class: "compare-list" }, ...items) : h("p", { class: "muted", text: empty }),
    );
}

function renderFindings(c: Comparison): HTMLElement[] {
    const f = c.findings;
    return [
        heading("Diagnostics findings", "compare-findings-heading"),
        h(
            "div",
            { id: "compare-findings", class: "compare-groups", role: "region", "aria-labelledby": "compare-findings-heading" },
            list("new", "New in B", f.added.map((x) => findingItem(x.summary, x.severity)), "No new findings."),
            list("resolved", "Resolved (only in A)", f.resolved.map((x) => findingItem(x.summary, x.severity)), "No resolved findings."),
            list(
                "persisting",
                "Persisting",
                f.persisting.map((p) =>
                    findingItem(
                        p.b.summary,
                        p.b.severity,
                        p.severityChange ? `(${p.severityChange}: ${SEVERITY_TEXT[p.a.severity]} → ${SEVERITY_TEXT[p.b.severity]})` : undefined,
                    ),
                ),
                "No findings in both sessions.",
            ),
        ),
    ];
}

function renderGraph(c: Comparison): HTMLElement[] {
    const g = c.graph;
    const item = (text: string, id: string) => h("li", { class: "mono", "data-id": id, text });
    return [
        heading("Call graph (agents, models, tools)", "compare-graph-heading"),
        h("p", {
            class: "muted",
            text: `${g.addedNodes.length} node(s) added, ${g.removedNodes.length} removed, ${g.changedNodes.length} changed; ${g.addedEdges.length} edge(s) added, ${g.removedEdges.length} removed, ${g.changedEdges.length} changed; ${g.unchangedNodes} node(s) and ${g.unchangedEdges} edge(s) unchanged.`,
        }),
        h(
            "div",
            { id: "compare-graph", class: "compare-groups", role: "region", "aria-labelledby": "compare-graph-heading" },
            list("added-nodes", "Added nodes", g.addedNodes.map((n) => item(nodeText(n), n.id)), "None."),
            list("removed-nodes", "Removed nodes", g.removedNodes.map((n) => item(nodeText(n), n.id)), "None."),
            list("added-edges", "Added edges", g.addedEdges.map((e) => item(edgeText(e), e.id)), "None."),
            list("removed-edges", "Removed edges", g.removedEdges.map((e) => item(edgeText(e), e.id)), "None."),
            list(
                "changed",
                "Changed",
                [
                    ...g.changedNodes.map((n) => item(`${nodeText(n.b)}: ${n.a.status} → ${n.b.status}`, n.id)),
                    ...g.changedEdges.map((e) => {
                        const parts: string[] = [];
                        if (e.countDelta !== 0) {
                            parts.push(`calls ${e.a.count} → ${e.b.count}`);
                        }
                        if (e.failuresDelta !== 0) {
                            parts.push(`failures ${e.a.failures} → ${e.b.failures}`);
                        }
                        if (e.status) {
                            parts.push(`${e.status.a} → ${e.status.b}`);
                        }
                        return item(`${edgeText(e.b)}: ${parts.join(", ")}`, e.id);
                    }),
                ],
                "None.",
            ),
        ),
    ];
}
