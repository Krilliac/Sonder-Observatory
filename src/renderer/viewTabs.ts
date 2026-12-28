/**
 * View tab activation, lazy-loaded tabs (Compare, 3D Inference, 3D Memory),
 * Diagnostics findings, Agents topology, and registered extra overview panels.
 */
import type { ComparePanel } from "../compare/panel";
import { findingsSignature, FindingsController, renderFindingsPanel, runDiagnostics, sanitizeDiagnosticIndexStat, type DiagnosticIndexCounters, type DiagnosticIndexStat } from "../diagnostics";
import { diagnosticsAt } from "../diagnostics/indexed";
import type { ExportSensitivityParityCheck } from "../export/sensitivity";
import { FocusLink, type Focus } from "../focus/focus";
import type { Inference3DPanel } from "../inference3d/inference3dPanel";
import type { HealthBackend, HealthScheduler, ProducerNode } from "../ingest/live/health";
import type { ObservatoryEvent } from "../protocol/events";
import { readRegisteredIndexStats } from "../query/indexStatsRegistry";
import type { HistoryBookmarkStats } from "../query/historyBookmark";
import { derivePrefillDecode, type PrefillDecodeMetrics } from "../query/prefillDecode";
import { prefillDecodeAt, prefillDecodeIndexStats } from "../query/prefillDecodeIndex";
import type { TokenMetricsParityResult } from "../query/metricsIndex";
import { sharedPrefixIndexStats } from "../query/sharedPrefix";
import type { ReplayCursor } from "../replay/controller";
import type { SessionStore } from "../replay/session";
import { TopologyPanel } from "../topology";
import { buildHistory, buildHistoryFresh, type HistoryWorkCounts } from "../xray3d/history";
import type { Xray3dPanel } from "../xray3d/xray3dPanel";
import { VIEWS, type ViewId } from "./appLayout";
import { byId, h } from "./dom";
import { fmtRelNs } from "./format";
import type { ObservatoryPanel, PanelContext } from "./panels";
import type { ProducerDiagnosticsSummaryEntry } from "./producersPanel";
import type { ActiveRequestsSnapshot } from "./activeRequests";
import { LazyPanel, paintLazyState } from "./lazyPanel";
import { renderOrrery8x1Planner } from "./orrery8x1Planner";
import { LIVE_PANEL_REFRESH_MS, refreshDue } from "./renderPolicy";
import {
    formatThemeContrastDiagnostics,
    type FormattedContrastDiagnostics,
    type ThemeContrastReport,
    type ThemeController,
} from "./theme";

export interface TopologySnapshotSummary {
    readonly generation: number;
    readonly cursorTimeNs: number | null;
    readonly nodeCount: number;
    readonly edgeCount: number;
    readonly unmappedEventCount: number;
    readonly selectionKey: string | null;
}

export interface ViewTabsHooks {
    getStore(): SessionStore;
    getCursor(): ReplayCursor;
    getSelectedId(): string | null;
    isFollow(): boolean;
    describeSource(): string;
    getTheme?(): ThemeController | null;
    getDesignTokens?(): object | null;
    runThemeContrastCheck?(): ThemeContrastReport | null;
    getRenderDiagnostics?(): {
        readonly generation: number;
        readonly timelineMode: string;
        readonly compareUnitDelta?: { readonly changedCount: number; readonly orderChanged: boolean } | null;
        readonly historyCopies?: number;
        readonly xray3dHistoryParseCount?: number;
    };
    getActiveRequestsSnapshot?(): ActiveRequestsSnapshot;
    getXray3dPrepStats?(): {
        readonly preparedViews: number;
        readonly readyHits: number;
        readonly sparseBuilds: number;
        readonly cappedHistories: number;
    };
    getExportFilterCacheWarm?(): boolean;
    getExportFilterDiagnostics?(): {
        readonly cacheWarm: boolean;
        readonly lastSubmittedPreviewGeneration: number | null;
    };
    runExportSensitivityParityCheck?(): Promise<ExportSensitivityParityCheck> | ExportSensitivityParityCheck;
    runTokenMetricsParityCheck?(): Promise<TokenMetricsParityResult> | TokenMetricsParityResult;
    getPerformanceDiagnostics?(count?: number): {
        readonly render: {
            readonly generation: number;
            readonly timelineMode: string;
            readonly compareUnitDelta?: { readonly changedCount: number; readonly orderChanged: boolean } | null;
            readonly historyCopies?: number;
            readonly xray3dHistoryParseCount?: number;
        };
        readonly prefillDecode: PrefillDecodeMetrics;
        readonly xray3dPrep: {
            readonly preparedViews: number;
            readonly readyHits: number;
            readonly sparseBuilds: number;
            readonly cappedHistories: number;
        };
        readonly xray3dHistoryWork: HistoryWorkCounts;
        readonly reportIndex?: Readonly<HistoryBookmarkStats>;
        readonly exportSensitivityIndex?: Readonly<HistoryBookmarkStats>;
    };
    exportRecordingNdjson?(createdAt?: Date): string;
    getProducerDiagnosticsSummary?(): readonly ProducerDiagnosticsSummaryEntry[];
    healthByInstance(): { map: Map<string, readonly HealthBackend[]>; levels: Map<string, string>; schedulers?: Map<string, HealthScheduler>; stamp: string };
    /** Optional instance-keyed `/v1/sonder/node` lookup rejecting stale node documents on rollover. */
    nodeByInstance?(): { map: Map<string, ProducerNode>; stamp: string };
    setHighlighted(ids: readonly string[]): void;
    selectEventById(id: string): void;
    selectEvent(event: ObservatoryEvent): void;
    seekTo(event: ObservatoryEvent): void;
    onRender(): void;
    /** A render owed to live data: throttled, and held back while the page is hidden. */
    onLiveRender(): void;
}

function measureNdjsonSnapshot(text: string): { bytes: number; lines: number } {
    let bytes = 0;
    let lines = 0;
    let lineHasContent = false;
    for (let i = 0; i < text.length; i += 1) {
        const code = text.charCodeAt(i);
        if (code === 0x0a) {
            bytes += 1;
            if (lineHasContent) {
                lines += 1;
                lineHasContent = false;
            }
        } else if (code <= 0x7f) {
            bytes += 1;
            lineHasContent = true;
        } else if (code <= 0x7ff) {
            bytes += 2;
            lineHasContent = true;
        } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
            const next = text.charCodeAt(i + 1);
            if (next >= 0xdc00 && next <= 0xdfff) {
                bytes += 4;
                i += 1;
            } else {
                bytes += 3;
            }
            lineHasContent = true;
        } else {
            bytes += 3;
            lineHasContent = true;
        }
    }
    if (lineHasContent) {
        lines += 1;
    }
    return { bytes, lines };
}

function deltaCounters(
    current: DiagnosticIndexCounters,
    baseline: DiagnosticIndexCounters,
): DiagnosticIndexCounters {
    const diff = (a: number, b: number) => (Number.isFinite(a) && Number.isFinite(b) ? Math.max(0, a - b) : 0);
    return {
        builds: diff(current.builds, baseline.builds),
        reads: diff(current.reads, baseline.reads),
        events: diff(current.events, baseline.events),
        transfers: diff(current.transfers, baseline.transfers),
        declined: diff(current.declined, baseline.declined),
        rewinds: diff(current.rewinds, baseline.rewinds),
        faults: diff(current.faults, baseline.faults),
        lastDelta: current.lastDelta > 0 && current.reads > baseline.reads ? current.lastDelta : 0,
    };
}

export class ViewTabsController {
    private readonly hooks: ViewTabsHooks;
    private readonly panels: readonly ObservatoryPanel[];
    private readonly diag: FindingsController;
    private findingsDirty = true;
    private findingsVersion = 0;
    private diagStamp = "";
    /** Last diagnostics run: its findings' signature, when it ran and for which store generation. */
    private findingsSignature = "";
    private findingsRunAt = Number.NEGATIVE_INFINITY;
    private findingsGeneration = -1;
    private findingsRetryArmed = false;
    /** Controller revision the panel was last built for (a later one means the user changed something). */
    private diagRevision = -1;
    private orrery8x1Planner: HTMLDetailsElement | null = null;
    /** Explicit diagnostics-boundary snapshot of incremental bookmark index stats (per-generation deltas). */
    private diagIndexGeneration = -1;
    private diagDetachBaseline = 0;
    private diagHistoryCopiesBaseline = 0;
    private diagIndexBaseline: {
        prefillDecode: DiagnosticIndexCounters;
        sharedPrefix: DiagnosticIndexCounters;
        analysis: DiagnosticIndexCounters;
        report: DiagnosticIndexCounters;
        diagnostics: DiagnosticIndexCounters;
        topology: DiagnosticIndexCounters;
        gpuReport: DiagnosticIndexCounters;
        xray3dScrub: DiagnosticIndexCounters;
        sensitivity: DiagnosticIndexCounters;
        pipeline: DiagnosticIndexCounters;
    } | null = null;
    private diagIndexStats: DiagnosticIndexStat[] = [];
    private readonly topology: TopologyPanel;
    private topologyDirty = true;
    private topologyActionSeq = 0;
    private topologySnapshotStatusEl: HTMLElement | null = null;
    private lastContrastDiagnostics: FormattedContrastDiagnostics | null = null;
    private lastSensitivityParity: ExportSensitivityParityCheck | null = null;
    private sensitivityParityError: string | null = null;
    private sensitivityParityRevision = 0;
    private lastTokenMetricsParity: TokenMetricsParityResult | null = null;
    private tokenMetricsParityError: string | null = null;
    private tokenMetricsParityRevision = 0;
    private lastPerfSnapshot: ReturnType<NonNullable<ViewTabsHooks["getPerformanceDiagnostics"]>> | null = null;
    private perfSnapshotError: string | null = null;
    private perfSnapshotRevision = 0;
    private ndjsonSnapshotStatus: { bytes: number; lines: number } | null = null;
    private ndjsonSnapshotError: string | null = null;
    private ndjsonSnapshotRevision = 0;
    private builtinSelfCheckStatus: { passed: number; total: number } | null = null;
    private builtinSelfCheckParity: {
        ok: boolean;
        exportSessionOk: boolean;
        prefillDecodeOk: boolean;
        xrayHistoryOk: boolean;
        fixtures3dOk: boolean;
    } | null = null;
    private builtinSelfCheckError: string | null = null;
    private builtinSelfCheckRevision = 0;
    private builtinSelfCheckRunning = false;
    /**
     * Session comparison tab (src/compare); the current session feeds it,
     * throttled while live. Loaded on first use (it and src/export are split
     * out of the main bundle).
     */
    private readonly compareLazy: LazyPanel<ComparePanel>;
    /** Which lazy state the Compare container shows (so a steady state is not repainted every frame). */
    private comparePainted = "";
    /** 3D Inference tab (src/inference3d, with three.js): its own lazy chunk, loaded on first use. */
    private readonly inference3dLazy: LazyPanel<Inference3DPanel>;
    private inference3dPainted = "";
    /** The one warning element of the 3D tab: reused for every failed update, so failures do not pile up nodes. */
    private inference3dWarning: HTMLElement | null = null;
    /** 3D Memory tab (src/xray3d, with three.js): its own lazy chunk, loaded on first use. */
    private readonly xray3dLazy: LazyPanel<Xray3dPanel>;
    private xray3dPainted = "";
    /** The one warning element of the 3D Memory tab, reused for every failed update. */
    private xray3dWarning: HTMLElement | null = null;
    /**
     * The focus the 3D Inference and 3D Memory tabs share: a model and, optionally, one of its layers. Either tab
     * sets it for the user's own pick and both are handed it at their next update, so a hidden (or not yet
     * loaded) tab applies it when it is shown. It belongs to one recording: another one starts without it.
     * Made when first read (`link`).
     */
    private focusLink: FocusLink | null = null;
    /** `SessionStore.generation` the focus was last kept for; null before the first render. */
    private focusGeneration: number | null = null;

    constructor(panels: readonly ObservatoryPanel[], hooks: ViewTabsHooks) {
        this.panels = panels;
        this.hooks = hooks;
        this.compareLazy = new LazyPanel(
            async () => {
                const { ComparePanel } = await import("../compare/panel");
                return new ComparePanel({ describeCurrent: () => this.hooks.describeSource() });
            },
            () => this.hooks.onRender(),
        );
        this.inference3dLazy = new LazyPanel(
            async () => {
                const { Inference3DPanel } = await import("../inference3d/inference3dPanel");
                return new Inference3DPanel({
                    onInspect: (event) => this.hooks.selectEvent(event),
                    onEvidence: (ids) => this.hooks.setHighlighted(ids),
                    onFocus: (focus) => this.setFocus(focus),
                });
            },
            () => this.hooks.onRender(),
        );
        this.xray3dLazy = new LazyPanel(
            async () => {
                const { Xray3dPanel } = await import("../xray3d/xray3dPanel");
                return new Xray3dPanel({
                    onInspect: (event) => this.hooks.selectEvent(event),
                    onEvidence: (ids) => this.hooks.setHighlighted(ids),
                    onFocus: (focus) => this.setFocus(focus),
                });
            },
            () => this.hooks.onRender(),
        );
        this.diag = new FindingsController({
            highlightEvents: (ids) => this.hooks.setHighlighted(ids),
            selectEvent: (id) => this.hooks.selectEventById(id),
        });
        this.topology = new TopologyPanel({
            onSelectEvent: (event) => this.hooks.seekTo(event),
            onSelectionChange: (_selection, evidenceEventIds) => {
                this.hooks.setHighlighted(evidenceEventIds);
                this.hooks.onRender();
            },
            relativeTime: (event) => fmtRelNs(this.hooks.getCursor().relativeTime(event)),
        });
    }

    /** Most recent Compare unit-group delta when the lazy Compare tab has loaded. */
    get compareUnitDelta(): { changedCount: number; orderChanged: boolean } | null {
        return this.compareLazy.value?.controller.lastUnitDelta ?? null;
    }

    private link(): FocusLink {
        return (this.focusLink ??= new FocusLink());
    }

    /** A tab set or cleared the shared focus: the tab on screen shows it with the next render. */
    private setFocus(focus: Focus | null): void {
        const link = this.link();
        const before = link.revision;
        link.set(focus);
        if (link.revision !== before) {
            this.hooks.onRender();
        }
    }

    mountTopology(): void {
        const container = byId("view-agents");
        const status = (this.topologySnapshotStatusEl ??= h("span", {
            id: "topology-snapshot-status",
            class: "muted small",
            role: "status",
            "aria-live": "polite",
            text: "Published graph: not rendered",
        }));
        const inspectBtn = h("button", {
            id: "topology-inspect-btn",
            type: "button",
            class: "small",
            text: "Inspect published topology",
        });
        inspectBtn.addEventListener("click", () => {
            void this.runTopologySnapshotAction(async (snapshot) => snapshot).then((fresh) => {
                if (fresh !== null) {
                    this.paintTopologySnapshotStatus(fresh);
                }
            });
        });
        const bar = h(
            "div",
            {
                id: "topology-snapshot-bar",
                class: "panel-head topology-snapshot-bar",
            },
            inspectBtn,
            status,
        );
        container.append(this.topology.element, bar);
    }

    private paintTopologySnapshotStatus(summary: TopologySnapshotSummary | null): void {
        const el = this.topologySnapshotStatusEl;
        if (!el) {
            return;
        }
        if (summary === null) {
            el.textContent = "Published graph: unavailable";
            el.removeAttribute("data-generation");
            return;
        }
        const cursorText = summary.cursorTimeNs === null ? "live" : `${Math.round(summary.cursorTimeNs / 1e6)} ms`;
        const selText = summary.selectionKey ? ` · sel ${summary.selectionKey}` : "";
        el.textContent = `Published graph: ${summary.nodeCount} node(s), ${summary.edgeCount} edge(s) · gen ${summary.generation} · ${cursorText}${selText}`;
        el.dataset.generation = String(summary.generation);
    }

    markDataChanged(): void {
        this.findingsDirty = true;
        this.topologyDirty = true;
    }

    invalidatePalette(): void {
        this.inference3dLazy.value?.invalidatePalette();
        this.xray3dLazy.value?.invalidatePalette();
    }

    render(view: ViewId, visible: readonly ObservatoryEvent[]): void {
        for (const v of VIEWS) {
            const active = v.id === view;
            const tab = byId<HTMLButtonElement>(`tab-${v.id}`);
            tab.setAttribute("aria-selected", active ? "true" : "false");
            // Roving tabindex: only the active tab is in the Tab sequence.
            tab.tabIndex = active ? 0 : -1;
            tab.classList.toggle("active", active);
            byId(`view-${v.id}`).hidden = !active;
        }
        byId("extra-panels").hidden = view !== "overview";
        // Another recording or session: the focus was of a model of the one before.
        const generation = this.hooks.getStore().generation;
        if (generation !== this.focusGeneration) {
            this.focusGeneration = generation;
            this.link().set(null);
        }
        this.renderDiagnostics();
        this.renderTopology();
        this.renderCompare(visible);
        this.render3d(visible);
        this.renderXray3d(visible);
    }

    renderExtraPanels(view: ViewId, visible: readonly ObservatoryEvent[]): void {
        if (view !== "overview") {
            return;
        }
        for (const panel of this.panels) {
            const container = document.getElementById(`panel-${panel.id}`);
            if (!container) {
                continue;
            }
            try {
                panel.render(container, this.panelContext(visible));
            } catch (error) {
                // A failing panel must not take down the rest of the viewer.
                container.replaceChildren(h("p", { class: "warning", text: `Panel "${panel.title}" failed: ${(error as Error).message}` }));
            }
        }
    }

    private panelContext(visible: readonly ObservatoryEvent[]): PanelContext {
        const store = this.hooks.getStore();
        return {
            visible,
            all: store.events,
            selectedId: this.hooks.getSelectedId(),
            select: (e) => this.hooks.seekTo(e),
            synthetic: store.synthetic,
        };
    }

    /** Hidden tabs are not rendered; the panel throttles re-analysis of a growing live session. */
    private renderCompare(visible: readonly ObservatoryEvent[]): void {
        const container = byId("view-compare");
        if (container.hidden) {
            return;
        }
        const compare = this.compareLazy.value;
        if (!compare) {
            this.comparePainted = paintLazyState(
                container,
                this.compareLazy,
                { loading: "Loading Compare…", failed: "Compare failed to load" },
                this.comparePainted,
                () => this.hooks.onRender(),
            );
            return;
        }
        try {
            compare.render(container, this.panelContext(visible));
        } catch (error) {
            container.replaceChildren(h("p", { class: "warning", text: `Compare failed: ${(error as Error).message}` }));
        }
    }

    /** 3D Inference tab: loads its chunk (and three.js) on first use; hidden tabs stop rendering. */
    private render3d(visible: readonly ObservatoryEvent[]): void {
        const container = byId("view-3d");
        if (container.hidden) {
            this.inference3dLazy.value?.setActive(false);
            return;
        }
        const inference3d = this.inference3dLazy.value;
        if (!inference3d) {
            this.inference3dPainted = paintLazyState(
                container,
                this.inference3dLazy,
                { loading: "Loading the 3D view…", failed: "The 3D view failed to load" },
                this.inference3dPainted,
                () => this.hooks.onRender(),
            );
            return;
        }
        if (this.inference3dPainted !== "ready") {
            this.inference3dPainted = "ready";
            container.replaceChildren(inference3d.element);
        }
        inference3d.setActive(true);
        const health = this.hooks.healthByInstance();
        const nodes = this.hooks.nodeByInstance?.();
        const healthStamp = nodes?.stamp ? `${health.stamp}|node:${nodes.stamp}` : health.stamp;
        const cursor = this.hooks.getCursor();
        const store = this.hooks.getStore();
        try {
            inference3d.update({
                all: store.events,
                visible,
                nowNs: cursor.events.length > 0 ? cursor.originNs + cursor.position : null,
                health: health.map,
                declaredLevels: health.levels,
                schedulers: health.schedulers,
                follow: this.hooks.isFollow(),
                healthStamp,
                relativeTime: (ns) => fmtRelNs(ns - cursor.originNs),
                focus: this.link().get(),
            });
            this.inference3dWarning?.remove();
        } catch (error) {
            const warning = (this.inference3dWarning ??= h("p", { class: "warning" }));
            warning.textContent = `3D view failed: ${(error as Error).message}`;
            if (warning.parentNode !== container) {
                container.append(warning);
            }
        }
    }

    /**
     * 3D Memory tab: loads its chunk (and three.js) on first use; hidden tabs stop rendering. The panel is fed the
     * events at the replay cursor and redraws only when the X-ray events among them change.
     */
    private renderXray3d(visible: readonly ObservatoryEvent[]): void {
        const container = byId("view-xray3d");
        if (container.hidden) {
            this.xray3dLazy.value?.setActive(false);
            return;
        }
        const xray3d = this.xray3dLazy.value;
        if (!xray3d) {
            this.xray3dPainted = paintLazyState(
                container,
                this.xray3dLazy,
                { loading: "Loading the 3D Memory view…", failed: "The 3D Memory view failed to load" },
                this.xray3dPainted,
                () => this.hooks.onRender(),
            );
            return;
        }
        if (this.xray3dPainted !== "ready") {
            this.xray3dPainted = "ready";
            container.replaceChildren(xray3d.element);
        }
        xray3d.setActive(true);
        const cursor = this.hooks.getCursor();
        try {
            xray3d.update({
                visible,
                events: cursor.events,
                visibleCount: cursor.visibleCount(),
                session: this.hooks.getStore().generation,
                focus: this.link().get(),
                focusRevision: this.link().revision,
            });
            this.xray3dWarning?.remove();
        } catch (error) {
            const warning = (this.xray3dWarning ??= h("p", { class: "warning" }));
            warning.textContent = `3D Memory view failed: ${(error as Error).message}`;
            if (warning.parentNode !== container) {
                container.append(warning);
            }
        }
    }

    /** Topology layout uses the whole session; the graph itself is derived at the replay cursor. */
    private renderTopology(): void {
        if (byId("view-agents").hidden) {
            return;
        }
        if (this.topologyDirty) {
            this.topologyDirty = false;
            this.topology.setEvents(this.hooks.getStore().events);
        }
        const cursor = this.hooks.getCursor();
        const cursorTimeNs = this.hooks.isFollow() ? null : cursor.originNs + cursor.position;
        this.topology.setTime(cursorTimeNs);
        this.syncPublishedTopology(cursorTimeNs);
    }

    private syncPublishedTopology(cursorTimeNs: number | null): TopologySnapshotSummary | null {
        const graph = this.topology.getGraph();
        if (graph === null) {
            this.paintTopologySnapshotStatus(null);
            return null;
        }
        const selection = this.topology.getSelection?.() ?? null;
        const summary: TopologySnapshotSummary = Object.freeze({
            generation: this.hooks.getStore().generation,
            cursorTimeNs,
            nodeCount: graph.nodes.length,
            edgeCount: graph.edges.length,
            unmappedEventCount: graph.unmappedEventIds.length,
            selectionKey: selection ? `${selection.kind}:${selection.id}` : null,
        });
        this.paintTopologySnapshotStatus(summary);
        return summary;
    }

    /**
     * Reads the graph actually published by `TopologyPanel.getGraph()`, bound
     * to the active store generation and replay cursor (Rank #12).
     */
    inspectPublishedTopology(): TopologySnapshotSummary | null {
        const cursor = this.hooks.getCursor();
        const cursorTimeNs = this.hooks.isFollow() ? null : cursor.originNs + cursor.position;
        return this.syncPublishedTopology(cursorTimeNs);
    }

    /**
     * Runs an asynchronous topology snapshot/export action and discards its
     * result if the store generation or cursor moved while awaiting.
     */
    async runTopologySnapshotAction<T>(
        action: (snapshot: TopologySnapshotSummary) => Promise<T>,
    ): Promise<T | null> {
        const snapshot = this.inspectPublishedTopology();
        if (snapshot === null) {
            return null;
        }
        const seq = ++this.topologyActionSeq;
        const result = await action(snapshot);
        const current = this.inspectPublishedTopology();
        if (
            seq !== this.topologyActionSeq ||
            current === null ||
            current.generation !== snapshot.generation ||
            current.cursorTimeNs !== snapshot.cursorTimeNs
        ) {
            return null;
        }
        return result;
    }

    /** Explicit on-demand WCAG contrast check outside hot render loops (Rank #8). */
    runContrastCheck(): ThemeContrastReport | null {
        const theme = this.hooks.getTheme?.() ?? null;
        const tokens = this.hooks.getDesignTokens?.() ?? null;
        if (!theme || !tokens) {
            return null;
        }
        const report = theme.validateContrast(tokens);
        this.lastContrastDiagnostics = formatThemeContrastDiagnostics(report);
        this.diagStamp = "";
        this.renderDiagnostics();
        return report;
    }

    /** Recomputes theme contrast diagnostics on theme switch only after the user opened the check. */
    refreshContrastDiagnosticsIfOpen(): void {
        if (this.lastContrastDiagnostics === null) {
            return;
        }
        this.runContrastCheck();
    }

    /** Stores an on-demand export sensitivity cache parity check result and refreshes Diagnostics if visible. */
    setExportSensitivityParityResult(report: ExportSensitivityParityCheck): void {
        this.lastSensitivityParity = report;
        this.sensitivityParityError = null;
        this.sensitivityParityRevision += 1;
        this.diagStamp = "";
        this.renderDiagnostics();
    }

    /** Stores an on-demand token metrics parity check result and refreshes Diagnostics if visible. */
    setTokenMetricsParityResult(report: TokenMetricsParityResult): void {
        this.lastTokenMetricsParity = report;
        this.tokenMetricsParityError = null;
        this.tokenMetricsParityRevision += 1;
        this.diagStamp = "";
        this.renderDiagnostics();
    }

    private renderTokenMetricsParitySection(): HTMLElement | null {
        const runParity = this.hooks.runTokenMetricsParityCheck;
        if (!runParity) {
            return null;
        }
        const button = h("button", {
            type: "button",
            class: "small",
            text: "Verify token metrics parity",
            "data-focus-key": "token-metrics-parity-check",
            "data-testid": "token-metrics-parity-check-btn",
        });
        button.addEventListener("click", () => {
            void Promise.resolve()
                .then(() => runParity())
                .then((report) => {
                    if (this.lastTokenMetricsParity !== report || this.tokenMetricsParityError !== null) {
                        this.setTokenMetricsParityResult(report);
                    }
                })
                .catch(() => {
                    this.lastTokenMetricsParity = null;
                    this.tokenMetricsParityError = "Token parity: unavailable (check failed)";
                    this.tokenMetricsParityRevision += 1;
                    this.diagStamp = "";
                    this.renderDiagnostics();
                });
        });
        const section = h(
            "section",
            {
                id: "diagnostics-token-metrics-parity",
                class: "panel diagnostics-token-metrics-parity-panel",
                "data-testid": "diagnostics-token-metrics-parity",
                "aria-label": "Token metrics parity diagnostics",
            },
            h("div", { class: "panel-head" }, h("h3", { text: "Token metrics parity" }), button),
        );
        const result = this.lastTokenMetricsParity;
        if (result !== null) {
            const mismatchText =
                result.mismatchedFields.length > 0 ? ` · mismatched: ${result.mismatchedFields.join(",")}` : "";
            section.append(
                h("p", {
                    class: "muted small mono",
                    role: "status",
                    "data-testid": "token-metrics-parity-result",
                    "data-ok": String(result.ok),
                    text: `Token parity: ${result.ok ? "ok" : "mismatch"} · ${result.eventCount} events${mismatchText}`,
                }),
            );
        } else if (this.tokenMetricsParityError !== null) {
            section.append(
                h("p", {
                    class: "muted small mono",
                    role: "status",
                    "data-testid": "token-metrics-parity-result",
                    "data-ok": "false",
                    text: this.tokenMetricsParityError,
                }),
            );
        }
        return section;
    }

    private renderSensitivityParitySection(): HTMLElement | null {
        const runParity = this.hooks.runExportSensitivityParityCheck;
        if (!runParity) {
            return null;
        }
        const button = h("button", {
            type: "button",
            class: "small",
            text: "Verify sensitivity cache parity",
            "data-focus-key": "sensitivity-parity-check",
            "data-testid": "sensitivity-parity-check-btn",
        });
        button.addEventListener("click", () => {
            void Promise.resolve()
                .then(() => runParity())
                .then((report) => {
                    if (this.lastSensitivityParity !== report || this.sensitivityParityError !== null) {
                        this.setExportSensitivityParityResult(report);
                    }
                })
                .catch(() => {
                    this.lastSensitivityParity = null;
                    this.sensitivityParityError = "Parity: unavailable (check failed)";
                    this.sensitivityParityRevision += 1;
                    this.diagStamp = "";
                    this.renderDiagnostics();
                });
        });
        const section = h(
            "section",
            {
                id: "diagnostics-sensitivity-parity",
                class: "panel diagnostics-sensitivity-parity-panel",
                "data-testid": "diagnostics-sensitivity-parity",
                "aria-label": "Export sensitivity cache parity diagnostics",
            },
            h("div", { class: "panel-head" }, h("h3", { text: "Sensitivity cache parity" }), button),
        );
        const result = this.lastSensitivityParity;
        if (result !== null) {
            section.append(
                h("p", {
                    class: "muted small mono",
                    role: "status",
                    "data-testid": "sensitivity-parity-result",
                    "data-ok": String(result.ok),
                    text: `Parity: ${result.ok ? "ok" : "mismatch"} · builds +${result.statsDelta.builds} · listenerDelta ${result.listenerDelta}`,
                }),
            );
        } else if (this.sensitivityParityError !== null) {
            section.append(
                h("p", {
                    class: "muted small mono",
                    role: "status",
                    "data-testid": "sensitivity-parity-result",
                    "data-ok": "false",
                    text: this.sensitivityParityError,
                }),
            );
        }
        return section;
    }

    private renderPerformanceSnapshotSection(): HTMLElement | null {
        const capturePerf = this.hooks.getPerformanceDiagnostics;
        if (!capturePerf) {
            return null;
        }
        const button = h("button", {
            type: "button",
            class: "small",
            text: "Capture performance snapshot",
            "data-focus-key": "performance-snapshot-capture",
            "data-testid": "performance-snapshot-capture-btn",
        });
        button.addEventListener("click", () => {
            try {
                this.lastPerfSnapshot = capturePerf();
                this.perfSnapshotError = null;
            } catch {
                this.lastPerfSnapshot = null;
                this.perfSnapshotError = "Performance snapshot: unavailable (capture failed)";
            }
            this.perfSnapshotRevision += 1;
            this.diagStamp = "";
            this.renderDiagnostics();
        });
        const section = h(
            "section",
            {
                id: "diagnostics-performance-section",
                class: "panel diagnostics-performance-snapshot-panel",
                "data-testid": "diagnostics-performance-section",
                "aria-label": "Performance diagnostics snapshot",
            },
            h("div", { class: "panel-head" }, h("h3", { text: "Performance snapshot" }), button),
        );
        if (this.lastPerfSnapshot !== null) {
            const hw = this.lastPerfSnapshot.xray3dHistoryWork;
            const reqCount = this.lastPerfSnapshot.prefillDecode.requests.length;
            section.append(
                h("p", {
                    class: "muted small mono",
                    role: "status",
                    "data-testid": "diagnostics-performance-snapshot",
                    "data-ok": "true",
                    "data-events-scanned": String(hw.eventsScanned),
                    "data-rows-built": String(hw.rowsBuilt),
                    "data-requests": String(reqCount),
                    text: `X-ray history work: ${hw.eventsScanned} scanned · ${hw.rowsBuilt} rows built · ${reqCount} request(s)`,
                }),
            );
        } else if (this.perfSnapshotError !== null) {
            section.append(
                h("p", {
                    class: "muted small mono",
                    role: "status",
                    "data-testid": "diagnostics-performance-snapshot",
                    "data-ok": "false",
                    text: this.perfSnapshotError,
                }),
            );
        }
        return section;
    }

    private renderNdjsonSnapshotSection(): HTMLElement | null {
        const exportNdjson = this.hooks.exportRecordingNdjson;
        if (!exportNdjson) {
            return null;
        }
        const button = h("button", {
            type: "button",
            class: "small",
            text: "Verify NDJSON snapshot",
            "data-focus-key": "ndjson-snapshot-verify",
            "data-testid": "ndjson-snapshot-verify-btn",
        });
        button.addEventListener("click", () => {
            try {
                const ndjson = exportNdjson();
                this.ndjsonSnapshotStatus = measureNdjsonSnapshot(ndjson);
                this.ndjsonSnapshotError = null;
            } catch {
                this.ndjsonSnapshotStatus = null;
                this.ndjsonSnapshotError = "NDJSON snapshot: unavailable (export failed)";
            }
            this.ndjsonSnapshotRevision += 1;
            this.diagStamp = "";
            this.renderDiagnostics();
        });
        const section = h(
            "section",
            {
                id: "diagnostics-ndjson-snapshot",
                class: "panel diagnostics-ndjson-snapshot-panel",
                "data-testid": "diagnostics-ndjson-snapshot",
                "aria-label": "NDJSON snapshot diagnostics",
            },
            h("div", { class: "panel-head" }, h("h3", { text: "NDJSON snapshot" }), button),
        );
        if (this.ndjsonSnapshotStatus !== null) {
            section.append(
                h("p", {
                    class: "muted small mono",
                    role: "status",
                    "data-testid": "ndjson-snapshot-result",
                    "data-ok": "true",
                    "data-bytes": String(this.ndjsonSnapshotStatus.bytes),
                    "data-lines": String(this.ndjsonSnapshotStatus.lines),
                    text: `NDJSON snapshot: ok · ${this.ndjsonSnapshotStatus.lines} line(s) · ${this.ndjsonSnapshotStatus.bytes} bytes`,
                }),
            );
        } else if (this.ndjsonSnapshotError !== null) {
            section.append(
                h("p", {
                    class: "muted small mono",
                    role: "status",
                    "data-testid": "ndjson-snapshot-result",
                    "data-ok": "false",
                    text: this.ndjsonSnapshotError,
                }),
            );
        }
        return section;
    }

    private renderBuiltinSelfCheckSection(): HTMLElement {
        const button = h("button", {
            type: "button",
            class: "small",
            text: this.builtinSelfCheckRunning ? "Checking built-in rules…" : "Verify built-in rules",
            "data-focus-key": "diagnostics-builtin-selfcheck",
            "data-testid": "diagnostics-builtin-selfcheck-btn",
        });
        if (this.builtinSelfCheckRunning) {
            button.disabled = true;
        }
        button.addEventListener("click", () => {
            if (this.builtinSelfCheckRunning) {
                return;
            }
            this.builtinSelfCheckRunning = true;
            this.builtinSelfCheckRevision += 1;
            this.diagStamp = "";
            this.renderDiagnostics();
            void (async () => {
                try {
                    const [
                        { DIAGNOSTIC_CASES },
                        { exportSession },
                        { ollamaPoolFixture, deepSyntheticFixture, tokenRidgeFixture },
                        { derivePipeline },
                    ] = await Promise.all([
                        import("../diagnostics/fixtures"),
                        import("../export"),
                        import("../inference3d/fixtures"),
                        import("../inference3d/derive"),
                    ]);
                    let passed = 0;
                    for (const c of DIAGNOSTIC_CASES) {
                        const found = runDiagnostics(c.events, { kinds: [c.kind] });
                        const cited = new Set(found.flatMap((f) => f.evidenceEventIds));
                        const ok =
                            c.expect === "negative"
                                ? found.length === 0
                                : found.length > 0 && (c.mustCite ?? []).every((id) => cited.has(id));
                        if (ok) {
                            passed += 1;
                        }
                    }
                    // Bounded, non-sensitive, in-memory parity check across exported APIs (zero hot-path cost).
                    const scProducer = {
                        name: "sonder-inference",
                        version: "0.0.0",
                        node_id: "selfcheck",
                        instance_id: "selfcheck",
                        role: "inference" as const,
                        synthetic: true,
                    };
                    const scSessionEvent: ObservatoryEvent = {
                        schema: "sonder.observatory.event/1",
                        event_id: "sc-session-1",
                        sequence: 1,
                        event_type: "session.started",
                        wall_time: "2026-01-01T00:00:00.000Z",
                        mono_ns: 1_000_000,
                        session_id: "selfcheck",
                        producer: scProducer,
                        request_id: null,
                        model_instance_id: null,
                        attributes: { text_capture: "off" },
                    };
                    let createdUrls = 0;
                    let revokedUrls = 0;
                    let clickedDownloads = 0;
                    const saved = await exportSession(
                        "json",
                        { events: [scSessionEvent], range: { cls: "all" } },
                        {
                            desktop: false,
                            host: {
                                createObjectURL: () => {
                                    createdUrls += 1;
                                    return "about:blank";
                                },
                                revokeObjectURL: () => {
                                    revokedUrls += 1;
                                },
                                clickDownload: () => {
                                    clickedDownloads += 1;
                                },
                                setTimeout: (fn) => {
                                    fn();
                                    return 0;
                                },
                            },
                        },
                    );
                    const exportSessionOk =
                        saved?.via === "download" && createdUrls === 1 && clickedDownloads === 1 && revokedUrls === 1;

                    const pfEvents: ObservatoryEvent[] = [
                        scSessionEvent,
                        {
                            ...scSessionEvent,
                            event_id: "sc-req-1",
                            sequence: 2,
                            event_type: "request.finished",
                            mono_ns: 51_000_000,
                            request_id: "sc-r1",
                            attributes: { prompt_tokens: 16, output_tokens: 8, prefill_ms: 10, decode_ms: 40 },
                        },
                    ];
                    const deepEq = (a: unknown, b: unknown): boolean => {
                        if (Object.is(a, b)) {
                            return true;
                        }
                        if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) {
                            return false;
                        }
                        if (Array.isArray(a) || Array.isArray(b)) {
                            return (
                                Array.isArray(a) &&
                                Array.isArray(b) &&
                                a.length === b.length &&
                                a.every((v, idx) => deepEq(v, b[idx]))
                            );
                        }
                        const ao = a as Record<string, unknown>;
                        const bo = b as Record<string, unknown>;
                        const aKeys = Object.keys(ao);
                        const bKeys = Object.keys(bo);
                        return (
                            aKeys.length === bKeys.length &&
                            aKeys.every((k) => Object.hasOwn(bo, k) && deepEq(ao[k], bo[k]))
                        );
                    };
                    const pfCold = derivePrefillDecode(pfEvents);
                    const pfInc = prefillDecodeAt(pfEvents, pfEvents.length);
                    const prefillDecodeOk = deepEq(pfInc, pfCold);

                    const xrayEvents: ObservatoryEvent[] = [
                        {
                            ...scSessionEvent,
                            event_id: "sc-xray-1",
                            sequence: 1,
                            event_type: "xray.residency.sample",
                            producer: { ...scProducer, role: "system" },
                            attributes: { mapping: 1, layer_count: 2, layers: [0.5, 1.0] },
                        },
                        {
                            ...scSessionEvent,
                            event_id: "sc-xray-2",
                            sequence: 2,
                            event_type: "xray.residency.sample",
                            mono_ns: 2_000_000,
                            producer: { ...scProducer, role: "system" },
                            attributes: { mapping: 1, layer_count: 2, layers: [0.75, 1.0] },
                        },
                    ];
                    const xrayModel = { key: "selfcheck#1", hardFaultTracing: null, layerCount: 2 };
                    const xrayFresh = buildHistoryFresh(xrayEvents, xrayModel);
                    const xrayInc = buildHistory(xrayEvents, xrayModel);
                    const xrayHistoryOk =
                        xrayFresh.samples === 2 &&
                        xrayInc.samples === xrayFresh.samples &&
                        xrayInc.slots === xrayFresh.slots &&
                        xrayInc.rows.length === xrayFresh.rows.length &&
                        JSON.stringify(xrayInc.rows) === JSON.stringify(xrayFresh.rows);

                    const poolEvents = ollamaPoolFixture({ synthetic: true });
                    const deepEvents = deepSyntheticFixture(2, 1);
                    const ridgeEvents = tokenRidgeFixture(4, 1);
                    const poolModel = derivePipeline(poolEvents);
                    const deepModel = derivePipeline(deepEvents);
                    const ridgeModel = derivePipeline(ridgeEvents);
                    const fixtures3dOk =
                        poolEvents.length > 0 &&
                        deepEvents.length > 0 &&
                        ridgeEvents.length > 0 &&
                        poolModel.requests.length > 0 &&
                        deepModel.requests.length > 0 &&
                        ridgeModel.requests.length > 0;

                    this.builtinSelfCheckStatus = { passed, total: DIAGNOSTIC_CASES.length };
                    this.builtinSelfCheckParity = {
                        ok: exportSessionOk && prefillDecodeOk && xrayHistoryOk && fixtures3dOk,
                        exportSessionOk,
                        prefillDecodeOk,
                        xrayHistoryOk,
                        fixtures3dOk,
                    };
                    this.builtinSelfCheckError = null;
                } catch {
                    this.builtinSelfCheckStatus = null;
                    this.builtinSelfCheckParity = null;
                    this.builtinSelfCheckError = "Built-in rules: unavailable (self-check failed)";
                } finally {
                    this.builtinSelfCheckRunning = false;
                    this.builtinSelfCheckRevision += 1;
                    this.diagStamp = "";
                    if (document.getElementById("view-diagnostics")) {
                        this.renderDiagnostics();
                    }
                }
            })();
        });
        const section = h(
            "section",
            {
                id: "diagnostics-builtin-selfcheck",
                class: "panel diagnostics-builtin-selfcheck-panel",
                "data-testid": "diagnostics-builtin-selfcheck",
                "aria-label": "Built-in diagnostic rule self-check",
            },
            h("div", { class: "panel-head" }, h("h3", { text: "Built-in rule self-check" }), button),
        );
        if (this.builtinSelfCheckStatus !== null) {
            const { passed, total } = this.builtinSelfCheckStatus;
            const ok = total > 0 && passed === total;
            section.append(
                h("p", {
                    class: "muted small mono",
                    role: "status",
                    "data-testid": "diagnostics-builtin-selfcheck-result",
                    "data-ok": String(ok),
                    "data-passed": String(passed),
                    "data-total": String(total),
                    text: `Built-in rules: ${passed}/${total} verified`,
                }),
            );
            if (this.builtinSelfCheckParity !== null) {
                const p = this.builtinSelfCheckParity;
                section.append(
                    h("p", {
                        class: "muted small mono",
                        role: "status",
                        "data-testid": "diagnostics-builtin-selfcheck-parity",
                        "data-ok": String(p.ok),
                        "data-export-session": String(p.exportSessionOk),
                        "data-prefill-decode": String(p.prefillDecodeOk),
                        "data-xray-history": String(p.xrayHistoryOk),
                        "data-fixtures-3d": String(p.fixtures3dOk),
                        text: `Self-check parity: export=${p.exportSessionOk ? "ok" : "fail"} · prefill=${p.prefillDecodeOk ? "ok" : "fail"} · xrayHistory=${p.xrayHistoryOk ? "ok" : "fail"} · fixtures3d=${p.fixtures3dOk ? "ok" : "fail"}`,
                    }),
                );
            }
        } else if (this.builtinSelfCheckError !== null) {
            section.append(
                h("p", {
                    class: "muted small mono",
                    role: "status",
                    "data-testid": "diagnostics-builtin-selfcheck-result",
                    "data-ok": "false",
                    text: this.builtinSelfCheckError,
                }),
            );
        }
        return section;
    }

    private renderContrastDiagnosticsSection(): HTMLElement | null {
        const theme = this.hooks.getTheme?.() ?? null;
        const tokens = this.hooks.getDesignTokens?.() ?? null;
        if (!theme || !tokens) {
            return null;
        }
        const button = h("button", {
            type: "button",
            class: "small",
            text: "Check theme contrast",
            "data-focus-key": "theme-contrast-check",
            "data-testid": "theme-contrast-check-btn",
        });
        button.addEventListener("click", () => {
            if (this.hooks.runThemeContrastCheck) {
                this.hooks.runThemeContrastCheck();
            } else {
                this.runContrastCheck();
            }
        });
        const section = h(
            "section",
            {
                id: "theme-contrast-diagnostics",
                class: "panel theme-contrast-panel",
                "aria-label": "Theme contrast diagnostics",
            },
            h("div", { class: "panel-head" }, h("h3", { text: "Accessibility contrast" }), button),
        );
        const diag = this.lastContrastDiagnostics;
        if (diag !== null) {
            section.append(h("p", { class: "muted small", role: "status", "data-testid": "theme-contrast-result", text: diag.summary }));
            if (diag.items.length > 0) {
                section.append(
                    h(
                        "ul",
                        { class: "contrast-failures", role: "list", "aria-label": "Failing contrast token pairs" },
                        ...diag.items.map((item) => h("li", { class: "mono small", text: item.text })),
                        ...(diag.truncated
                            ? [
                                  h("li", {
                                      class: "muted small",
                                      text: `… ${diag.totalFailures - diag.items.length} more failing pair(s) omitted`,
                                  }),
                              ]
                            : []),
                    ),
                );
            }
        }
        return section;
    }

    /**
     * Findings are recomputed over the whole session when it changes. A live
     * session changes many times a second, so there they are re-run at most
     * every LIVE_PANEL_REFRESH_MS, and the panel is rebuilt only when the
     * findings differ. A rebuild caused by live data puts keyboard focus back
     * on the control that had it; only a user action (select, page, filter)
     * moves focus to the selected finding.
     */
    private renderDiagnostics(): void {
        const container = byId("view-diagnostics");
        if (container.hidden) {
            return;
        }
        const store = this.hooks.getStore();
        if (store.generation !== this.diagIndexGeneration) {
            this.diagIndexGeneration = store.generation;
            this.diagDetachBaseline = store.snapshotDetaches;
            this.diagHistoryCopiesBaseline = store.historyCopies;
            const pdBase = prefillDecodeIndexStats();
            const spBase = sharedPrefixIndexStats();
            const anBase = readRegisteredIndexStats("analysis");
            const rpBase = readRegisteredIndexStats("report");
            const dgBase = readRegisteredIndexStats("diagnostics");
            const tpBase = readRegisteredIndexStats("topology");
            const gpBase = readRegisteredIndexStats("gpuReport");
            const x3Base = readRegisteredIndexStats("xray3dScrub");
            const snBase = readRegisteredIndexStats("sensitivity");
            const plBase = readRegisteredIndexStats("pipeline");
            this.diagIndexBaseline = {
                prefillDecode: pdBase,
                sharedPrefix: spBase,
                analysis: anBase,
                report: rpBase,
                diagnostics: dgBase,
                topology: tpBase,
                gpuReport: gpBase,
                xray3dScrub: x3Base,
                sensitivity: snBase,
                pipeline: plBase,
            };
            this.diagIndexStats = [
                sanitizeDiagnosticIndexStat("prefillDecode", deltaCounters(pdBase, pdBase)),
                sanitizeDiagnosticIndexStat("sharedPrefix", deltaCounters(spBase, spBase)),
                sanitizeDiagnosticIndexStat("analysis", deltaCounters(anBase, anBase)),
                sanitizeDiagnosticIndexStat("report", deltaCounters(rpBase, rpBase)),
                sanitizeDiagnosticIndexStat("diagnostics", deltaCounters(dgBase, dgBase)),
                sanitizeDiagnosticIndexStat("topology", deltaCounters(tpBase, tpBase)),
                sanitizeDiagnosticIndexStat("gpuReport", deltaCounters(gpBase, gpBase)),
                sanitizeDiagnosticIndexStat("xray3dScrub", deltaCounters(x3Base, x3Base)),
                sanitizeDiagnosticIndexStat("sensitivity", deltaCounters(snBase, snBase)),
                sanitizeDiagnosticIndexStat("pipeline", deltaCounters(plBase, plBase)),
                sanitizeDiagnosticIndexStat("snapshotDetaches", { builds: 0, reads: 0, events: 0, transfers: 0, declined: 0, rewinds: 0, faults: 0, lastDelta: 0 }),
            ];
        }
        const userChanged = this.diag.revision !== this.diagRevision;
        if (this.findingsDirty) {
            const now = performance.now();
            const due = refreshDue({
                changed: store.source !== "live" || store.generation !== this.findingsGeneration,
                stale: true,
                sinceBuiltMs: now - this.findingsRunAt,
                busy: false,
            });
            if (due) {
                this.findingsDirty = false;
                this.findingsRunAt = now;
                this.findingsGeneration = store.generation;
                const findings = diagnosticsAt(store.events);
                const signature = findingsSignature(findings);
                if (signature !== this.findingsSignature || this.findingsVersion === 0) {
                    this.findingsSignature = signature;
                    this.findingsVersion += 1;
                    this.diag.setFindings(findings);
                }
            } else if (!this.findingsRetryArmed) {
                // Still dirty: run again later even if no other render happens.
                this.findingsRetryArmed = true;
                setTimeout(() => {
                    this.findingsRetryArmed = false;
                    this.hooks.onLiveRender();
                }, LIVE_PANEL_REFRESH_MS);
            }
        }
        const pdNow = prefillDecodeIndexStats();
        const spNow = sharedPrefixIndexStats();
        const anNow = readRegisteredIndexStats("analysis");
        const rpNow = readRegisteredIndexStats("report");
        const dgNow = readRegisteredIndexStats("diagnostics");
        const tpNow = readRegisteredIndexStats("topology");
        const gpNow = readRegisteredIndexStats("gpuReport");
        const x3Now = readRegisteredIndexStats("xray3dScrub");
        const snNow = readRegisteredIndexStats("sensitivity");
        const plNow = readRegisteredIndexStats("pipeline");
        const base = this.diagIndexBaseline ?? {
            prefillDecode: pdNow,
            sharedPrefix: spNow,
            analysis: anNow,
            report: rpNow,
            diagnostics: dgNow,
            topology: tpNow,
            gpuReport: gpNow,
            xray3dScrub: x3Now,
            sensitivity: snNow,
            pipeline: plNow,
        };
        const detachDelta = Math.max(0, store.snapshotDetaches - this.diagDetachBaseline);
        this.diagIndexStats = [
            sanitizeDiagnosticIndexStat("prefillDecode", deltaCounters(pdNow, base.prefillDecode)),
            sanitizeDiagnosticIndexStat("sharedPrefix", deltaCounters(spNow, base.sharedPrefix)),
            sanitizeDiagnosticIndexStat("analysis", deltaCounters(anNow, base.analysis)),
            sanitizeDiagnosticIndexStat("report", deltaCounters(rpNow, base.report)),
            sanitizeDiagnosticIndexStat("diagnostics", deltaCounters(dgNow, base.diagnostics)),
            sanitizeDiagnosticIndexStat("topology", deltaCounters(tpNow, base.topology)),
            sanitizeDiagnosticIndexStat("gpuReport", deltaCounters(gpNow, base.gpuReport)),
            sanitizeDiagnosticIndexStat("xray3dScrub", deltaCounters(x3Now, base.xray3dScrub)),
            sanitizeDiagnosticIndexStat("sensitivity", deltaCounters(snNow, base.sensitivity)),
            sanitizeDiagnosticIndexStat("pipeline", deltaCounters(plNow, base.pipeline)),
            sanitizeDiagnosticIndexStat("snapshotDetaches", {
                builds: 0,
                reads: 0,
                events: detachDelta,
                transfers: 0,
                declined: 0,
                rewinds: 0,
                faults: 0,
                lastDelta: 0,
            }),
        ];
        const renderDiag = this.hooks.getRenderDiagnostics?.() ?? null;
        const compareUnitDelta = renderDiag?.compareUnitDelta !== undefined ? renderDiag.compareUnitDelta : this.compareUnitDelta;
        const historyCopies = renderDiag?.historyCopies ?? store.historyCopies;
        const historyCopiesDelta = Math.max(0, historyCopies - this.diagHistoryCopiesBaseline);
        const compareDeltaStamp = compareUnitDelta
            ? `${compareUnitDelta.changedCount}:${compareUnitDelta.orderChanged}`
            : "none";
        const renderDiagStamp = renderDiag
            ? `${renderDiag.generation}:${renderDiag.timelineMode}:${compareDeltaStamp}:${historyCopies}:${historyCopiesDelta}`
            : `${compareDeltaStamp}:${historyCopies}:${historyCopiesDelta}`;
        const activeReq = this.hooks.getActiveRequestsSnapshot?.() ?? null;
        const activeReqProducers = activeReq ? new Set(activeReq.items.map((item) => item.producer)).size : 0;
        const activeReqMaxGen = activeReq
            ? activeReq.items.reduce((max, item) => (item.restartGeneration > max ? item.restartGeneration : max), 0)
            : 0;
        const activeReqStamp = activeReq
            ? `${activeReq.storeGeneration}:${activeReq.totalActive}:${activeReqProducers}:${activeReqMaxGen}`
            : "";
        const xray3dPrep = this.hooks.getXray3dPrepStats?.() ?? null;
        const xray3dPrepStamp = xray3dPrep
            ? `${xray3dPrep.preparedViews}:${xray3dPrep.readyHits}:${xray3dPrep.sparseBuilds}:${xray3dPrep.cappedHistories}`
            : "";
        const producerDiagSummary = this.hooks.getProducerDiagnosticsSummary?.() ?? null;
        const producerDiagRowCount = producerDiagSummary
            ? producerDiagSummary.reduce((total, entry) => total + entry.rows.length, 0)
            : 0;
        const producerDiagStamp = producerDiagSummary
            ? `${producerDiagSummary.length}:${producerDiagRowCount}`
            : "";
        const exportDiag = this.hooks.getExportFilterDiagnostics?.() ?? null;
        const exportCacheWarm = exportDiag ? exportDiag.cacheWarm : (this.hooks.getExportFilterCacheWarm?.() ?? null);
        const exportSubmittedGen = exportDiag?.lastSubmittedPreviewGeneration ?? null;
        const exportCacheStamp = `${exportCacheWarm === null ? "" : String(exportCacheWarm)}:${exportSubmittedGen === null ? "none" : String(exportSubmittedGen)}`;
        const cursor = this.hooks.getCursor();
        const statsStamp = this.diagIndexStats
            .map((s) => `${s.id}:${s.builds}/${s.transfers}/${s.reads}/${s.events}/${s.rewinds}`)
            .join(",");
        const stamp = `${this.findingsVersion}|${this.diag.revision}|${store.synthetic}|${cursor.originNs}|${statsStamp}|${renderDiagStamp}|${activeReqStamp}|${xray3dPrepStamp}|${producerDiagStamp}|${exportCacheStamp}|${this.sensitivityParityRevision}|${this.tokenMetricsParityRevision}|${this.perfSnapshotRevision}|${this.ndjsonSnapshotRevision}|${this.builtinSelfCheckRevision}`;
        if (stamp === this.diagStamp) {
            return;
        }
        this.diagStamp = stamp;
        const focused = container.contains(document.activeElement) ? (document.activeElement as HTMLElement) : null;
        const focusKey = focused?.dataset.focusKey ?? null;
        const origin = cursor.originNs;
        const renderModeSection = renderDiag
            ? h(
                  "section",
                  {
                      id: "diagnostics-render-mode",
                      class: "panel diagnostics-render-mode-panel",
                      "data-testid": "diagnostics-render-mode",
                      "data-timeline-mode": renderDiag.timelineMode,
                      "data-generation": String(renderDiag.generation),
                      "aria-label": "Timeline renderer diagnostics",
                  },
                  h(
                      "p",
                      {
                          class: "muted small mono",
                          role: "status",
                          text: `Timeline renderer: ${renderDiag.timelineMode} · gen ${renderDiag.generation}`,
                      },
                  ),
              )
            : null;
        const compareUnitDeltaSection = h(
            "section",
            {
                id: "diagnostics-compare-unit-delta",
                class: "panel diagnostics-compare-unit-delta-panel",
                "data-testid": "diagnostics-compare-unit-delta",
                "data-changed-count": compareUnitDelta ? String(compareUnitDelta.changedCount) : "none",
                "data-order-changed": compareUnitDelta ? String(compareUnitDelta.orderChanged) : "none",
                "aria-label": "Compare unit delta diagnostics",
            },
            h("p", {
                class: "muted small mono",
                role: "status",
                text: compareUnitDelta
                    ? `Compare unit delta: ${compareUnitDelta.changedCount} changed · order ${compareUnitDelta.orderChanged ? "changed" : "unchanged"}`
                    : "Compare unit delta: none",
            }),
        );
        const historyCopiesSection = h(
            "section",
            {
                id: "diagnostics-history-copies",
                class: "panel diagnostics-history-copies-panel",
                "data-testid": "diagnostics-history-copies",
                "data-history-copies": String(historyCopies),
                "data-history-copies-delta": String(historyCopiesDelta),
                "data-snapshot-detaches": String(detachDelta),
                "data-generation": String(store.generation),
                "aria-label": "Session history copy diagnostics",
            },
            h("p", {
                class: "muted small mono",
                role: "status",
                text: `History copies: ${historyCopies} (gen delta ${historyCopiesDelta}) · snapshot detaches: ${detachDelta} · gen ${store.generation}`,
            }),
        );
        const exportFilterSection =
            exportDiag !== null || exportCacheWarm !== null
                ? h(
                      "section",
                      {
                          id: "diagnostics-export-filter",
                          class: "panel diagnostics-export-filter-panel",
                          "data-testid": "diagnostics-export-filter",
                          ...(exportCacheWarm !== null ? { "data-filter-cache-warm": String(exportCacheWarm) } : {}),
                          "data-last-submitted-preview-generation":
                              exportSubmittedGen !== null ? String(exportSubmittedGen) : "none",
                          "aria-label": "Export filter diagnostics",
                      },
                      h("p", {
                          class: "muted small mono",
                          role: "status",
                          text: `Export filter: cache ${exportCacheWarm ? "warm" : "cold"} · last submitted gen ${exportSubmittedGen !== null ? exportSubmittedGen : "none"}`,
                      }),
                  )
                : null;
        const activeRequestsSection = activeReq
            ? h(
                  "section",
                  {
                      id: "diagnostics-active-requests",
                      class: "panel diagnostics-active-requests-panel",
                      "data-testid": "diagnostics-active-requests",
                      "data-active-count": String(activeReq.totalActive),
                      "data-producer-count": String(activeReqProducers),
                      "data-store-generation": String(activeReq.storeGeneration),
                      "data-max-restart-generation": String(activeReqMaxGen),
                      "aria-label": "Active in-flight requests diagnostics",
                  },
                  h("p", {
                      class: "muted small mono",
                      role: "status",
                      text: `Active requests: ${activeReq.totalActive} in-flight · ${activeReqProducers} producer${activeReqProducers === 1 ? "" : "s"} · gen ${activeReq.storeGeneration}${activeReqMaxGen > 0 ? ` · restart #${activeReqMaxGen}` : ""}`,
                  }),
              )
            : null;
        const contrastSection = this.renderContrastDiagnosticsSection();
        const sensitivityParitySection = this.renderSensitivityParitySection();
        const tokenMetricsParitySection = this.renderTokenMetricsParitySection();
        const perfSnapshotSection = this.renderPerformanceSnapshotSection();
        const ndjsonSnapshotSection = this.renderNdjsonSnapshotSection();
        const builtinSelfCheckSection = this.renderBuiltinSelfCheckSection();
        const producerSummarySection = producerDiagSummary
            ? h(
                  "section",
                  {
                      id: "diagnostics-producer-summary",
                      class: "panel diagnostics-producer-summary-panel",
                      "data-testid": "diagnostics-producer-summary",
                      "data-producer-count": String(producerDiagSummary.length),
                      "data-row-count": String(producerDiagRowCount),
                      "aria-label": "Producer diagnostics summary",
                  },
                  h("p", {
                      class: "muted small mono",
                      role: "status",
                      text: `Producer diagnostics: ${producerDiagSummary.length} producer${producerDiagSummary.length === 1 ? "" : "s"} · ${producerDiagRowCount} row${producerDiagRowCount === 1 ? "" : "s"}`,
                  }),
              )
            : null;
        const xray3dPrepSection = xray3dPrep
            ? h(
                  "section",
                  {
                      id: "diagnostics-xray3d-prep",
                      class: "panel diagnostics-xray3d-prep-panel",
                      "data-testid": "diagnostics-xray3d-prep",
                      "data-prepared-views": String(xray3dPrep.preparedViews),
                      "data-ready-hits": String(xray3dPrep.readyHits),
                      "data-sparse-builds": String(xray3dPrep.sparseBuilds),
                      "data-capped-histories": String(xray3dPrep.cappedHistories),
                      ...(exportCacheWarm !== null ? { "data-export-filter-cache-warm": String(exportCacheWarm) } : {}),
                      "aria-label": "3D Memory scrub preparation diagnostics",
                  },
                  h("p", {
                      class: "muted small mono",
                      role: "status",
                      text: `3D Memory prep: ${xray3dPrep.preparedViews} prepared · ${xray3dPrep.readyHits} hits · ${xray3dPrep.sparseBuilds} sparse · ${xray3dPrep.cappedHistories} capped${exportCacheWarm !== null ? ` · export cache ${exportCacheWarm ? "warm" : "cold"}` : ""}`,
                  }),
              )
            : null;
        container.replaceChildren(
            ...renderFindingsPanel(this.diag, {
                relativeTime: (ns) => fmtRelNs(ns - origin),
                onChange: () => this.hooks.onRender(),
                synthetic: store.synthetic,
                indexStats: this.diagIndexStats,
                getEvents: () => this.hooks.getStore().events,
            }),
            (this.orrery8x1Planner ??= renderOrrery8x1Planner()),
            ...(renderModeSection ? [renderModeSection] : []),
            compareUnitDeltaSection,
            historyCopiesSection,
            ...(exportFilterSection ? [exportFilterSection] : []),
            ...(activeRequestsSection ? [activeRequestsSection] : []),
            ...(xray3dPrepSection ? [xray3dPrepSection] : []),
            ...(perfSnapshotSection ? [perfSnapshotSection] : []),
            ...(producerSummarySection ? [producerSummarySection] : []),
            ...(contrastSection ? [contrastSection] : []),
            ...(sensitivityParitySection ? [sensitivityParitySection] : []),
            ...(tokenMetricsParitySection ? [tokenMetricsParitySection] : []),
            ...(ndjsonSnapshotSection ? [ndjsonSnapshotSection] : []),
            builtinSelfCheckSection,
        );
        this.diagRevision = this.diag.revision;
        if (focused) {
            let target: HTMLElement | null = null;
            if (!userChanged && focusKey !== null) {
                // Live data rebuilt the panel under the user: same control, no scroll.
                for (const el of container.querySelectorAll<HTMLElement>("[data-focus-key]")) {
                    if (el.dataset.focusKey === focusKey) {
                        target = el;
                        break;
                    }
                }
            }
            if (target) {
                target.focus({ preventScroll: true });
            } else {
                (container.querySelector<HTMLElement>(".diag-finding.selected") ?? container.querySelector<HTMLElement>(".diag-finding"))?.focus();
            }
        }
    }
}
