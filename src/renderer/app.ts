import fixtureText from "../../fixtures/synthetic-session.ndjson?raw";
import { clearExportFilterCache, hasExportFilterCache } from "../export/filter";
import { reportIndexStats } from "../export/report";
import { exportSensitivityIndexStats, type ExportSensitivityParityCheck } from "../export/sensitivity";
import { renderInspector, selectRequestLifecycleForEvent } from "../inspector/inspector";
import { DIRTY_OVERVIEW_CARDS } from "../ingest/live/frameCoalescer";
import type { ProducerEndpointInput } from "../ingest/live/manager";
import type { ObservatoryEvent } from "../protocol/events";
import { classifyEvent, eventSearchText, isErrorEvent } from "../query/classify";
import type { EventFilterClass } from "../query/eventFilterIndex";
import { isPrefillDecodeEvent, type PrefillDecodeMetrics } from "../query/prefillDecode";
import { executionRouteAt } from "../query/executionRouteIndex";
import type { HistoryBookmarkStats } from "../query/historyBookmark";
import { normalizeMetricProvenance, type Metrics, type Provenance } from "../query/metrics";
import { metricsAt, verifyTokenMetricsParity, type TokenMetricsParityResult } from "../query/metricsIndex";
import { xray3dPreparationStats } from "../query/xray3dScrubIndex";
import { prefillDecodeAt, prefillDecodeCardAt } from "../query/prefillDecodeIndex";
import { historyParseCount, historyWorkCounts, type HistoryWorkCounts } from "../xray3d/history";
import { stripSeries } from "../query/series";
import { serializeRecording } from "../recording/sobs";
import { ReplayCursor } from "../replay/controller";
import { streamKey } from "../replay/order";
import { SessionStore } from "../replay/session";
import { bindAppControls, buildViewRange, executeConfirmedExport, formatViewRangeText } from "./appControls";
import {
    buildAppLayout,
    FIXTURE_LABEL,
    NARROW_QUERY,
    persistSidebarOpen,
    readInitialSidebarOpen,
    readWideSidebarOpen,
    VIEWS,
    type ViewId,
} from "./appLayout";
import { ConnectionPanel } from "./connectionPanel";
import { byId, h } from "./dom";
import { EventTable } from "./eventTable";
import { ExportDialog, type ExportChoice } from "./exportDialog";
import { fmtRelNs } from "./format";
import { LiveController } from "./liveController";
import { metricsShown, readMetricsPref, withMetricsChoice, writeMetricsPref, type MetricsPref } from "./metricsPref";
import { renderMetricStrip, stripItems } from "./metricStrip";
import { classCounts, errorSearchStart, eventById, findMatching, rebuildReplayCursor, timelineSummaryText } from "./navigation";
import { Onboarding } from "./onboarding";
import { OverviewCardsGate } from "./overviewCards";
import type { ObservatoryPanel } from "./panels";
import { parseLaunchParams, secretParamWarning, urlWithoutSecrets } from "./params";
import {
    buildProducerDiagnosticsSummary,
    ProducersPanel,
    type ProducerDiagnosticsSummaryEntry,
} from "./producersPanel";
import { RecordingLoader, type LoadedRecording } from "./recordingLoader";
import { browserRenderEnvironment, FrameLoop, LiveRenderThrottle, LIVE_PANEL_REFRESH_MS, refreshDue } from "./renderPolicy";
import { confirmDiscardLive } from "./replaceConfirm";
import { DiscardGuard, unsavedLiveEvents, type SaveMark } from "./sessionGuard";
import { sessionPhase } from "./sessionPhase";
import { closeWhenStopped, openWhenStopped, ReplaceSequence } from "./sessionReplace";
import { readShortcutsEnabled, ShortcutsDialog, writeShortcutsEnabled } from "./shortcuts";
import { mountSplitter } from "./splitter";
import { mountOverflowFade } from "./tabFade";
import type { SessionStatus } from "./sessionStatus";
import { currentSessionStatus, renderHeaderStatus, renderWarningsRegion } from "./statusChrome";
import {
    emptyActiveRequestsSnapshot,
    formatActiveRequestsSummary,
    projectActiveRequests,
    type ActiveRequestsSnapshot,
} from "./activeRequests";
import { safeStorage, type ThemeContrastReport, type ThemeController } from "./theme";
import { readDockPref, resolveDockSize, scrubberValueText, withDockChoice, writeDockPref, type DockPref, type DockSize } from "./timeDock";
import { eventPosition, getEventIndex, TRACKS } from "./timelineModel";
import { TimelineView } from "./timelineView";
import { TimeStripView } from "./timeStrip";
import { LiveConnection, type LiveHandlers, type WebSocketFactory } from "../transport/live";
import { ViewTabsController } from "./viewTabs";

export type TimelineRenderMode = "unrendered" | "svg" | "canvas";

export interface DeveloperRenderDiagnostics {
    readonly generation: number;
    readonly timelineMode: TimelineRenderMode;
    readonly compareUnitDelta: { readonly changedCount: number; readonly orderChanged: boolean } | null;
    readonly historyCopies: number;
    readonly xray3dHistoryParseCount: number;
}

export interface ExportFilterDiagnostics {
    readonly cacheWarm: boolean;
    readonly lastSubmittedPreviewGeneration: number | null;
}

export interface AppOptions {
    theme?: ThemeController;
    /** Loaded design tokens JSON for on-demand `ThemeController.validateContrast` diagnostics. */
    designTokens?: object;
    /** Per-viewer conveniences (recent endpoints, sidebar, splitter); null disables them. */
    storage?: Storage | null;
}

/**
 * Browser exit protection: prompts before closing or reloading the tab when a
 * live session has unsaved events (reuses `ObservatoryApp.hasUnsavedLiveSession`).
 */
export function handleBeforeUnload(
    ev: BeforeUnloadEvent,
    app: Pick<ObservatoryApp, "hasUnsavedLiveSession">,
): void {
    if (app.hasUnsavedLiveSession()) {
        ev.preventDefault();
        // Legacy Chromium / WebView compatibility alongside preventDefault().
        ev.returnValue = "";
    }
}

export class ObservatoryApp {
    private readonly root: HTMLElement;
    private readonly store = new SessionStore();
    private cursor = new ReplayCursor([]);
    /** `store.version` the cursor was built for (-1: never). */
    private cursorVersion = -1;
    private readonly renderEnv = browserRenderEnvironment();
    /** Renders caused by live data: a few per second, none while the page is hidden. */
    private readonly liveRenders = new LiveRenderThrottle(() => this.render(), this.renderEnv);
    /** Replay playback frames (one chain at a time). */
    private readonly playback = new FrameLoop((now) => this.tick(now), this.renderEnv);
    private readonly storage: Storage | null;
    private readonly theme: ThemeController | null;
    private readonly designTokens: object | null;
    private activeRequestsState: ActiveRequestsSnapshot = emptyActiveRequestsSnapshot();
    private activeRequestsKey = "";
    private activeRequestsEl: HTMLElement | null = null;
    /** Live producers (src/ingest/live/manager.ts) and query-connect confirmation. */
    private readonly live: LiveController;
    /** Recording/fixture loading, chunked progress, cancel, and drop-zone wiring. */
    private readonly loader: RecordingLoader;
    /** Secondary view tabs (Diagnostics, Agents, Compare, 3D Inference) and extra panels. */
    private readonly viewTabs: ViewTabsController;
    /** Messages shown in #warnings until the next load or connect. */
    private notices: string[] = [];
    /**
     * Launch-time warnings (ignored token URL parameters, contract 8.2). They
     * stay for the life of the page: the ?connect= producers added right after
     * launch clear `notices`, and the warning must still be seen.
     */
    private readonly launchNotices: string[] = [];
    /** Result of the last error jump ("no later error"), cleared by the next selection. */
    private navNotice: string | null = null;
    private follow = true;
    private playing = false;
    private speed = 1;
    private lastFrame = 0;
    private selectedId: string | null = null;
    private filterText = "";
    private filterClass: EventFilterClass = "all";
    private renderQueued = false;
    /**
     * Bumped when a session replacement proceeds (Close, or an open after its discard prompt). A replacement
     * whose streams are still stopping applies only if no later one proceeded meanwhile.
     */
    private readonly replaceSeq = new ReplaceSequence();
    private readonly panels: ObservatoryPanel[];
    private view: ViewId = "overview";
    /** Event ids highlighted in timeline/table (diagnostics or topology evidence). */
    private highlighted = new Set<string>();
    private inspectorStamp = "";
    /** `store.version` and time of the last inspector build, and whether a refresh is already scheduled. */
    private inspectorVersion = -1;
    private inspectorBuiltAt = Number.NEGATIVE_INFINITY;
    private inspectorRefreshArmed = false;
    private warningsText = "";
    private summaryText = "";
    private timelineView: TimelineView | null = null;
    private timelineMode: TimelineRenderMode = "unrendered";
    private timelineModeGeneration = -1;
    private timeStrip: TimeStripView | null = null;
    private eventTable: EventTable | null = null;
    private connectionPanel: ConnectionPanel | null = null;
    private producersPanel: ProducersPanel | null = null;
    private onboarding: Onboarding | null = null;
    private shortcuts: ShortcutsDialog | null = null;
    private exportDialog: ExportDialog | null = null;
    private stripStamp = "";
    /** Overview cards: rebuilt only when metrics, events, visible count, live nodes or store counters changed. */
    private readonly overviewCards = new OverviewCardsGate();
    /** Last export result or failure, shown in #warnings until the next load. */
    private exportNotice: string | null = null;
    /** Ingested count at the last whole-session .sobs save of this session (sessionGuard.ts); null when never saved. */
    private saveMark: SaveMark | null = null;
    /** Serialises the discard question: one dialog at a time, and exactly one of proceed/declined per request. */
    private readonly discardGuard = new DiscardGuard();
    /** The viewer's stored dock choice per view group (timeDock.ts); read once in start(). */
    private dockPref: DockPref = { overview: null, other: null };
    /** Size the dock was last drawn at; render() resolves it again on every pass. */
    private dockSize: DockSize = "strip";
    private scrubberText = "";
    /** The viewer's stored metric strip choice per view group (metricsPref.ts); read once in start(). */
    private metricsPref: MetricsPref = { overview: null, other: null };

    constructor(root: HTMLElement, panels: readonly ObservatoryPanel[] = [], options: AppOptions = {}) {
        this.root = root;
        this.panels = [...panels];
        this.theme = options.theme ?? null;
        this.designTokens = options.designTokens ?? null;
        this.storage = options.storage !== undefined ? options.storage : safeStorage();
        this.live = new LiveController(this.store, {
            // The cursor follows the store on the next render (syncCursor): reading
            // the store's events here would pin a snapshot per batch.
            onAppend: () => this.liveRenders.request(),
            onBeforeAddProducer: () => {
                this.loader.supersede();
                this.notices = [];
                this.live.mountPanel(DIRTY_OVERVIEW_CARDS, () => this.liveRenders.request());
                if (this.store.source !== "live") {
                    this.saveMark = null;
                    this.selectedId = null;
                    this.setFollow(true);
                }
            },
            onEditFill: (input, focus) => {
                this.setSidebar(true);
                this.connectionPanel?.fill(input, focus);
            },
            onRender: () => this.render(),
            // Connection status and health updates arrive at the producers' rate.
            onQueueRender: () => this.liveRenders.request(),
            onConnectedUrlsChange: (urls) => this.connectionPanel?.setConnectedUrls(urls),
            onTeardownDiagnostic: (diag) => this.producersPanel?.setTeardownCategory(diag.category, diag.generation),
        });
        this.loader = new RecordingLoader({
            afterLiveStopped: (load, declined, started) =>
                this.guardLiveDiscard(
                    false,
                    () => {
                        started?.();
                        openWhenStopped(this.live, this.replaceSeq, load, {
                            declined,
                            abandonedNotice: () => {
                                this.notices = ["Opening the recording was cancelled: a producer was connected meanwhile."];
                                this.render();
                            },
                        });
                    },
                    declined,
                ),
            onLoaded: (loaded, source, label) => this.applyLoaded(loaded, source, label),
            onNotice: (message) => {
                this.notices = [message];
                this.render();
            },
            onRender: () => this.render(),
        });
        this.viewTabs = new ViewTabsController(this.panels, {
            getStore: () => this.store,
            getCursor: () => this.cursor,
            getSelectedId: () => this.selectedId,
            isFollow: () => this.follow,
            describeSource: () => this.describeSource(),
            getTheme: () => this.theme,
            getDesignTokens: () => this.designTokens,
            runThemeContrastCheck: () => this.runThemeContrastCheck(),
            getRenderDiagnostics: () => this.developerRenderDiagnostics,
            getActiveRequestsSnapshot: () => this.activeRequestsSnapshot,
            getXray3dPrepStats: () => this.developerXray3dPrepStats,
            getExportFilterCacheWarm: () => this.exportFilterCacheWarm,
            getExportFilterDiagnostics: () => this.exportFilterDiagnostics,
            runExportSensitivityParityCheck: () => this.runExportSensitivityParityCheck(),
            runTokenMetricsParityCheck: () => this.runTokenMetricsParityCheck(),
            getPerformanceDiagnostics: (count?: number) => this.capturePerformanceDiagnostics(count),
            exportRecordingNdjson: (createdAt?: Date) => this.exportRecordingNdjson(createdAt),
            getProducerDiagnosticsSummary: () => this.producerDiagnosticsSummary(),
            healthByInstance: () => this.live.healthByInstance(),
            nodeByInstance: () => this.live.nodeByInstance(),
            setHighlighted: (ids) => {
                this.highlighted = new Set(ids);
            },
            selectEventById: (id) => {
                this.live.flushBeforeRead();
                this.syncCursor();
                const event = eventById(this.store.events, id);
                if (event) {
                    this.setFollow(false);
                    this.cursor.seek(this.cursor.relativeTime(event));
                    this.selectedId = event.event_id;
                }
            },
            selectEvent: (event) => this.select(event),
            seekTo: (event) => this.seekTo(event),
            onRender: () => this.render(),
            onLiveRender: () => this.liveRenders.request(),
        });
    }

    start(search: URLSearchParams): void {
        const params = parseLaunchParams(search);
        const secretWarning = secretParamWarning(params.ignoredSecrets, params.ignoredConnectSecrets);
        if (secretWarning) {
            this.launchNotices.push(secretWarning);
        }
        const clean = urlWithoutSecrets(window.location.href);
        if (clean) {
            window.history.replaceState(window.history.state, "", clean);
        }
        this.connectionPanel = new ConnectionPanel(
            this.storage,
            {
                onConnect: (input) => this.live.addProducer(input),
                getConnectedUrls: () => this.live.connectedUrls(),
            },
            params.connect[0] ?? "",
        );
        this.producersPanel = new ProducersPanel({
            onDisconnect: (id) => void this.live.disconnectProducer(id),
            onReconnect: (id) => this.live.reconnectProducer(id),
            onEdit: (id) => this.live.editProducer(id),
            onRemove: (id) => void this.live.removeProducer(id),
        });
        const initialTeardown = this.live.teardownStatus;
        this.producersPanel.setTeardownCategory(initialTeardown.category, initialTeardown.generation);
        this.onboarding = new Onboarding({
            onConnect: (url) => this.live.addProducer({ url }),
            onOpenRecording: () => byId("file-open").click(),
            onLoadDemo: () => this.loadFixture(),
            onShowSources: () => this.showSources(),
        });
        this.overviewCards.invalidate();
        this.root.replaceChildren(
            buildAppLayout({
                sidebarOpen: readInitialSidebarOpen(this.storage),
                producersElement: this.producersPanel.element,
                connectionElement: this.connectionPanel.element,
                onboardingElement: this.onboarding.element,
                panels: this.panels,
            }),
        );
        this.shortcuts = new ShortcutsDialog(document, {
            enabled: readShortcutsEnabled(this.storage),
            onToggle: (enabled) => writeShortcutsEnabled(this.storage, enabled),
        });
        this.exportDialog = new ExportDialog(document, {
            onExport: (choice, previewGeneration) => void this.exportAs(choice, previewGeneration),
            onPreviewChange: () => this.syncExportActionState(),
        });
        (window as unknown as {
            __observatoryLiveDiag?: {
                startDirect(url: string, coalesceFrames?: boolean): unknown;
                stopDirect(): Promise<unknown>;
                directStatus(): unknown;
                coalescerDiagnostics(): unknown;
                teardownStatus(): unknown;
                createWebSocketConnection(handlers: LiveHandlers, factory?: WebSocketFactory): LiveConnection;
            };
        }).__observatoryLiveDiag = {
            startDirect: (url: string, coalesceFrames = false) => this.live.startDirectDiagnosticSession({ url, coalesceFrames }),
            stopDirect: () => this.live.stopDirectDiagnosticSession(),
            directStatus: () => this.live.directDiagnosticStatus,
            coalescerDiagnostics: () => this.live.coalescerDiagnostics(),
            teardownStatus: () => this.live.teardownStatus,
            createWebSocketConnection: (handlers: LiveHandlers, factory?: WebSocketFactory) =>
                this.createWebSocketLiveConnection(handlers, factory),
        };
        this.viewTabs.mountTopology();
        this.timelineView = new TimelineView(byId("timeline"), ({ rel, event }) => {
            this.setFollow(false);
            this.cursor.seek(event ? this.cursor.relativeTime(event) : rel);
            this.selectedId = event ? event.event_id : this.selectedId;
            this.render();
        });
        this.timeStrip = new TimeStripView(byId<HTMLCanvasElement>("time-strip"), () => this.queueRender());
        this.eventTable = new EventTable(byId("table-wrap"), (e) => this.select(e));
        const view = VIEWS.find((v) => v.id === params.view);
        if (view) {
            this.view = view.id;
        }
        mountSplitter(byId("split"), byId("split-handle"), this.storage);
        this.dockPref = readDockPref(this.storage);
        this.metricsPref = readMetricsPref(this.storage);
        this.bindControls();
        mountOverflowFade(byId("view-tabs"));
        // Crossing into the narrow layout collapses Sources (stacked above the view it would take the first
        // screen); crossing back restores the wide choice. Neither is the viewer's choice, so neither is stored.
        window.matchMedia?.(NARROW_QUERY).addEventListener("change", (ev) => this.applySidebar(ev.matches ? false : readWideSidebarOpen(this.storage)));
        this.theme?.bindToggle(byId<HTMLButtonElement>("theme-toggle"));
        this.theme?.onChange(() => {
            this.timelineView?.invalidatePalette();
            this.timeStrip?.invalidatePalette();
            this.viewTabs.invalidatePalette();
            this.viewTabs.refreshContrastDiagnosticsIfOpen();
            this.render();
        });
        this.live.subscribe();
        this.live.mountPanel(DIRTY_OVERVIEW_CARDS, () => this.liveRenders.request());
        this.connectionPanel?.setConnectedUrls(this.live.connectedUrls());
        this.loader.mountDropTarget(window, document);
        window.addEventListener("resize", () => this.queueRender());
        // Live renders are held back while the page is hidden: catch up when it shows again.
        document.addEventListener("visibilitychange", () => {
            if (!document.hidden) {
                this.liveRenders.resume();
            }
        });
        if (params.autoConnect.length > 0) {
            this.connectProducers(params.autoConnect.map((url) => ({ url, sameOriginOnly: true })));
        }
        if (params.pendingConnect.length > 0) {
            this.live.setPendingQueryConnects(params.pendingConnect);
        }
        if (params.connect.length === 0 && params.fixture) {
            this.loader.loadText(fixtureText, "fixture", FIXTURE_LABEL);
        }
        this.render();
    }

    /** Read-only developer render diagnostics (tracks closed timeline renderer mode, compare unit delta, history copies, and X-ray history parse count). */
    get developerRenderDiagnostics(): DeveloperRenderDiagnostics {
        return {
            generation: this.timelineModeGeneration,
            timelineMode: this.timelineMode,
            compareUnitDelta: this.viewTabs?.compareUnitDelta ?? null,
            historyCopies: this.store.historyCopies,
            xray3dHistoryParseCount: historyParseCount(),
        };
    }

    /** On-demand read-only Prefill/Decode metrics snapshot for the active store up to `count` events. */
    prefillDecodeSnapshotAt(count?: number): PrefillDecodeMetrics {
        return prefillDecodeAt(this.store.events, count);
    }

    /** Creates an on-demand legacy WebSocket `LiveConnection` (defaults to `DEFAULT_ENDPOINT` on `connect()`). */
    createWebSocketLiveConnection(handlers: LiveHandlers, factory?: WebSocketFactory): LiveConnection {
        return new LiveConnection(handlers, factory);
    }

    /** On-demand performance diagnostics snapshot (never called in per-frame render ticks). */
    capturePerformanceDiagnostics(count?: number): {
        render: DeveloperRenderDiagnostics;
        prefillDecode: PrefillDecodeMetrics;
        xray3dPrep: Readonly<typeof xray3dPreparationStats>;
        xray3dHistoryWork: HistoryWorkCounts;
        reportIndex: Readonly<HistoryBookmarkStats>;
        exportSensitivityIndex: Readonly<HistoryBookmarkStats>;
        prefillProvenance: Provenance;
        decodeProvenance: Provenance;
    } {
        const prefillDecode = this.prefillDecodeSnapshotAt(count);
        return {
            render: this.developerRenderDiagnostics,
            prefillDecode,
            xray3dPrep: this.developerXray3dPrepStats,
            xray3dHistoryWork: historyWorkCounts(),
            reportIndex: reportIndexStats(),
            exportSensitivityIndex: exportSensitivityIndexStats(),
            prefillProvenance: normalizeMetricProvenance(prefillDecode.prefill.provenance),
            decodeProvenance: normalizeMetricProvenance(prefillDecode.decode.provenance),
        };
    }

    /** On-demand `.sobs` NDJSON snapshot serialization for the active store. */
    exportRecordingNdjson(createdAt?: Date): string {
        this.live.flushBeforeRead();
        return serializeRecording(this.store.events, createdAt);
    }

    /** On-demand backend diagnostics summary across active live producer connections. */
    producerDiagnosticsSummary(): ProducerDiagnosticsSummaryEntry[] {
        return buildProducerDiagnosticsSummary(this.live.connections);
    }

    /** Producer-scoped, restart-generation-aware snapshot of in-flight requests at the current replay cursor. */
    get activeRequestsSnapshot(): ActiveRequestsSnapshot {
        return this.activeRequestsState;
    }

    /** Read-only export filter cache warmth and last submitted preview generation from `ExportDialog`. */
    get exportFilterDiagnostics(): ExportFilterDiagnostics {
        const cacheWarm = this.exportDialog ? this.exportDialog.filterCacheWarm : hasExportFilterCache();
        const lastSubmittedPreviewGeneration = this.exportDialog?.lastSubmittedPreviewGeneration ?? null;
        return { cacheWarm, lastSubmittedPreviewGeneration };
    }

    /** True while the shared export filter cache holds a warm backing array or snapshot. */
    get exportFilterCacheWarm(): boolean {
        return this.exportDialog ? this.exportDialog.filterCacheWarm : hasExportFilterCache();
    }

    /** Read-only snapshot of 3D Memory scrub preparation counters. */
    get developerXray3dPrepStats(): Readonly<typeof xray3dPreparationStats> {
        return { ...xray3dPreparationStats };
    }

    /** Explicit on-demand WCAG contrast check for the active theme (never called inside hot render loops). */
    runThemeContrastCheck(): ThemeContrastReport | null {
        if (!this.theme || !this.designTokens) {
            return null;
        }
        return this.viewTabs.runContrastCheck();
    }

    /** Explicit on-demand export sensitivity cache parity check (never called inside hot append/render loops). */
    async runExportSensitivityParityCheck(): Promise<ExportSensitivityParityCheck> {
        const { verifyExportSensitivityCacheParity } = await import("../export");
        const report = verifyExportSensitivityCacheParity(this.store.events);
        this.viewTabs.setExportSensitivityParityResult(report);
        return report;
    }

    /** Explicit on-demand token metrics parity check (never called inside hot append/render loops). */
    runTokenMetricsParityCheck(): TokenMetricsParityResult {
        const report = verifyTokenMetricsParity(this.store.events);
        this.viewTabs.setTokenMetricsParityResult(report);
        return report;
    }

    /** Loads recording text as a file source (desktop native open and recent menu). */
    openRecordingText(text: string, label: string): void {
        this.loader.openTextAfterLive(text, "file", label);
    }

    /** Streams a large recording (desktop native open): no whole-file string. */
    openRecordingStream(stream: ReadableStream<Uint8Array>, label: string): void {
        this.loader.openStreamAfterLive(stream, label);
    }

    /** Connects to one live endpoint (older desktop shells: `--connect` without tokens). */
    connectLive(url: string): void {
        this.live.addProducer({ url });
    }

    /** Connects every producer (desktop `--connect` list with per-URL tokens, confirmed `?connect=`). */
    connectProducers(inputs: readonly ProducerEndpointInput[]): void {
        this.live.connectProducers(inputs);
    }

    /** Number of live events ingested since the last whole-session `.sobs` save (0 for non-live sources). */
    unsavedLiveCount(): number {
        this.live.flushBeforeRead();
        return unsavedLiveEvents(
            { source: this.store.source, ingested: this.store.events.length + this.store.droppedByRetention },
            this.saveMark,
        );
    }

    /** True when closing or leaving the app would lose unsaved live telemetry. */
    hasUnsavedLiveSession(): boolean {
        return this.unsavedLiveCount() > 0;
    }

    // -------------------------------------------------------------- controls

    private bindControls(): void {
        bindAppControls({
            toggleSidebar: () => this.setSidebar(byId("shell").classList.contains("sidebar-collapsed")),
            toggleMetrics: () => this.toggleMetrics(),
            openFile: (file) => this.loader.openFile(file),
            loadFixture: () => this.loadFixture(),
            saveRecording: () => this.saveRecording(),
            closeSession: () => this.closeSession(),
            openExport: () => {
                this.live.flushBeforeRead();
                this.syncCursor();
                this.exportDialog?.open(
                    formatViewRangeText(this.cursor, this.filterClass, this.filterText),
                    {
                        events: this.cursor.events,
                        range: buildViewRange(this.cursor, this.filterClass, this.filterText),
                        generation: this.store.generation,
                    },
                );
                this.syncExportActionState();
            },
            openShortcuts: () => this.shortcuts?.open(),
            cancelLoad: () => this.loader.cancel(),
            togglePlay: () => this.togglePlay(),
            setSpeed: (speed) => {
                this.speed = speed;
            },
            jumpToError: (dir) => this.jumpToError(dir),
            jumpToNextMatch: () => this.jumpToNextMatch(),
            setFollowFromCheck: (checked) => {
                this.live.flushBeforeRead();
                this.syncCursor();
                this.setFollow(checked);
                if (this.follow) {
                    this.cursor.seek(this.cursor.durationNs);
                }
                this.render();
            },
            scrubTo: (v) => {
                this.live.flushBeforeRead();
                this.syncCursor();
                this.setFollow(v >= 1000);
                this.cursor.seek((v / 1000) * this.cursor.durationNs);
                this.render();
            },
            setFilterText: (text) => {
                this.filterText = text;
                this.render();
            },
            setFilterClass: (cls) => {
                this.filterClass = cls;
                this.render();
            },
            onTableKey: (ev) => this.onTableKey(ev),
            onTimelineKey: (ev) => this.onTimelineKey(ev),
            setView: (view) => this.setView(view),
            getView: () => this.view,
            isShortcutsEnabled: () => Boolean(this.shortcuts?.enabled),
            stepEvent: (delta) => this.stepEvent(delta),
            followLatest: () => {
                this.live.flushBeforeRead();
                this.syncCursor();
                this.setFollow(true);
                this.cursor.seek(this.cursor.durationNs);
                this.render();
            },
            toggleTheme: () => this.theme?.toggle(),
            toggleDock: () => this.toggleDock(),
        });
    }

    // --------------------------------------------------------------- actions

    private setView(view: ViewId): void {
        const changed = view !== this.view;
        this.view = view;
        this.render();
        if (changed) {
            // The tabs are one scrolling row at every width: keep the active one on screen.
            byId(`tab-${view}`).scrollIntoView({ block: "nearest", inline: "nearest" });
        }
        if (changed && view === "events") {
            this.eventTable?.revealSelection();
        }
    }

    /**
     * #metrics-toggle: shows or hides the metric strip and stores the choice for
     * the current view's group. Compare never shows it (its button is disabled).
     */
    private toggleMetrics(): void {
        if (this.view === "compare") {
            return;
        }
        this.metricsPref = withMetricsChoice(this.metricsPref, this.view, !metricsShown(this.metricsPref, this.view));
        writeMetricsPref(this.storage, this.metricsPref);
        this.render();
    }

    /**
     * Writes whether the strip is shown on the current view to the DOM (only
     * what changed). The strip's content is not touched: renderStrip keeps it
     * current while it is hidden.
     */
    private applyMetricsShown(): void {
        const shown = metricsShown(this.metricsPref, this.view);
        const strip = byId("metric-strip");
        if (strip.hidden !== !shown) {
            strip.hidden = !shown;
        }
        const button = byId<HTMLButtonElement>("metrics-toggle");
        const pressed = shown ? "true" : "false";
        if (button.getAttribute("aria-pressed") !== pressed) {
            button.setAttribute("aria-pressed", pressed);
        }
        const compare = this.view === "compare";
        if (button.disabled !== compare) {
            button.disabled = compare;
            if (compare) {
                button.title = "Compare reads whole recordings, not the replay cursor, so the cursor-scoped metric strip is not shown here.";
            } else {
                button.removeAttribute("title");
            }
        }
    }

    /**
     * #dock-size-btn: opens or closes the timeline tracks and stores the choice
     * for the current view's group. Compare has no tracks (its button is disabled).
     */
    private toggleDock(): void {
        if (this.view === "compare") {
            return;
        }
        this.dockPref = withDockChoice(this.dockPref, this.view, this.dockSize === "tracks" ? "strip" : "tracks");
        writeDockPref(this.storage, this.dockPref);
        this.render();
    }

    /**
     * Resolves the dock size for the current view and viewport and writes it to
     * the DOM (only what changed). The panel is shown before the caller draws
     * into it: a hidden container has clientWidth 0.
     */
    private applyDockSize(): DockSize {
        const size = resolveDockSize(this.dockPref, this.view, { width: window.innerWidth, height: window.innerHeight });
        this.dockSize = size;
        const dock = byId("time-dock");
        if (dock.dataset.size !== size) {
            dock.dataset.size = size;
        }
        const panel = byId("timeline-panel");
        if (panel.hidden !== (size === "strip")) {
            panel.hidden = size === "strip";
        }
        const button = byId<HTMLButtonElement>("dock-size-btn");
        const expanded = size === "tracks" ? "true" : "false";
        if (button.getAttribute("aria-expanded") !== expanded) {
            button.setAttribute("aria-expanded", expanded);
        }
        const compare = this.view === "compare";
        if (button.disabled !== compare) {
            button.disabled = compare;
            if (compare) {
                button.title = "Compare reads whole recordings, not the replay cursor, so the timeline tracks are not shown here.";
            } else {
                button.removeAttribute("title");
            }
        }
        return size;
    }

    /**
     * Opens or closes Sources at the viewer's request. The choice is stored only
     * in the wide layout: the stored value is the wide choice, and what is done
     * below NARROW_QUERY lasts until the width changes tier.
     */
    private setSidebar(open: boolean): void {
        this.applySidebar(open);
        if (!(window.matchMedia?.(NARROW_QUERY).matches ?? false)) {
            persistSidebarOpen(this.storage, open);
        }
    }

    /** Sources open or closed in the DOM, without storing anything. */
    private applySidebar(open: boolean): void {
        byId("shell").classList.toggle("sidebar-collapsed", !open);
        byId("sidebar-toggle").setAttribute("aria-expanded", open ? "true" : "false");
        this.queueRender();
    }

    private showSources(): void {
        this.setSidebar(true);
        this.connectionPanel?.focusUrl();
    }

    private loadFixture(): void {
        this.loader.openTextAfterLive(fixtureText, "fixture", FIXTURE_LABEL);
    }

    private resetTimelineMode(): void {
        this.timelineMode = "unrendered";
        this.timelineModeGeneration = this.store.generation;
        const timelineEl = typeof document !== "undefined" ? document.getElementById("timeline") : null;
        if (timelineEl?.dataset && timelineEl.dataset.timelineMode !== "unrendered") {
            timelineEl.dataset.timelineMode = "unrendered";
        }
    }

    private applyLoaded(loaded: LoadedRecording, source: "fixture" | "file", label: string): void {
        this.notices = [];
        this.exportNotice = null;
        this.saveMark = null;
        this.store.reset(source, label, loaded.manifest, loaded.truncated ?? null);
        this.resetTimelineMode();
        // One append = one ordering pass; SessionStore no longer spreads into push().
        this.store.append(loaded.events);
        this.store.addRejected(loaded.rejected, loaded.rejectedTotal);
        this.rebuildCursor();
        this.cursor.seek(this.cursor.durationNs);
        this.selectedId = null;
        this.setFollow(true);
        this.render();
    }

    /**
     * Save writes the whole session as a recording through the same path as
     * Export (.sobs): sensitive sessions are confirmed first, and the desktop
     * shell shows its native save dialog.
     */
    private saveRecording(): void {
        void this.exportAs({ format: "sobs", scope: "session" });
    }

    /**
     * Runs an export through exportWithConfirmation (never exportSession directly).
     * Resolves true when a file was written. A whole-session .sobs save moves the
     * save mark to the count taken before the export started, so an event that
     * arrives while it runs still counts as unsaved.
     */
    private syncExportActionState(): void {
        const exportBtn = document.getElementById("export-btn");
        if (!exportBtn) {
            return;
        }
        const count = this.exportDialog?.currentPreviewCount ?? null;
        if (count === null) {
            exportBtn.removeAttribute("data-preview-count");
            exportBtn.removeAttribute("aria-description");
            return;
        }
        exportBtn.dataset.previewCount = String(count);
        exportBtn.setAttribute(
            "aria-description",
            `${count} matching event${count === 1 ? "" : "s"} in current export preview`,
        );
    }

    private syncCoalescerDiagnosticState(): void {
        const diag = this.live.coalescerDiagnostics();
        const el = document.getElementById("warnings");
        if (!el) {
            return;
        }
        if (diag === null) {
            el.removeAttribute("data-coalescer-paint-mask");
            el.removeAttribute("data-coalescer-dirty");
            el.removeAttribute("data-coalescer-pending");
            return;
        }
        el.dataset.coalescerPaintMask = String(diag.paintMask);
        el.dataset.coalescerDirty = diag.dirtyPanels.join(",");
        el.dataset.coalescerPending = String(diag.pendingCount);
    }

    private async exportAs(choice: ExportChoice, previewGeneration: number | null = null): Promise<boolean> {
        const startedGeneration = this.store.generation;
        const previewGen = previewGeneration ?? this.exportDialog?.currentPreviewGeneration ?? null;
        if (choice.scope === "view" && previewGen !== null && previewGen !== startedGeneration) {
            this.exportNotice = "Export cancelled: session changed since preview; reopen Export to verify range.";
            this.syncExportActionState();
            this.render();
            return false;
        }
        await this.live.flushBeforeReadAsync();
        if (this.store.generation !== startedGeneration) {
            this.exportNotice = "Export cancelled: session changed before saving.";
            this.syncExportActionState();
            this.render();
            return false;
        }
        this.syncCursor();
        const ingested = this.store.events.length + this.store.droppedByRetention;
        const { notice, saved } = await executeConfirmedExport(choice, this.store.events, () => buildViewRange(this.cursor, this.filterClass, this.filterText));
        if (saved && choice.format === "sobs" && choice.scope === "session") {
            this.saveMark = { ingested };
        }
        if (notice !== null) {
            this.exportNotice = notice;
            this.render();
        }
        this.syncExportActionState();
        return saved;
    }

    /**
     * Runs `proceed` (which replaces or closes the session) at once unless live
     * events would be lost; then it asks first (replaceConfirm.ts). Producers keep
     * streaming while the question is open. Cancel runs `declined` (if given); "save" continues
     * only if the whole-session save wrote a file (the export notice says why
     * not; otherwise `declined` runs). A request that arrives while one is pending is dropped
     * (and `declined` runs for it).
     */
    private guardLiveDiscard(closing: boolean, proceed: () => void, declined?: () => void): void {
        void this.discardGuard.run({
            events: this.unsavedLiveCount(),
            producers: this.live.connections.length + this.live.closedCount,
            closing,
            ask: confirmDiscardLive,
            save: () => this.exportAs({ format: "sobs", scope: "session" }),
            proceed,
            declined,
        });
    }

    /** Ends the session and returns to Start: no source, no producers, no filters, no selection. */
    private closeSession(): void {
        this.guardLiveDiscard(true, () => {
            this.loader.supersede();
            closeWhenStopped(this.live, this.replaceSeq, {
                resetToStart: () => {
                    this.resetToStart("none", "");
                    const title = byId("onboarding-title");
                    title.tabIndex = -1;
                    title.focus();
                },
                resetKeepLive: () => {
                    this.resetToStart("live", this.store.sourceLabel);
                    this.live.rebindLiveGeneration();
                    this.notices = ["Close session: the earlier live events were discarded because a producer was connected meanwhile."];
                    this.render();
                },
            });
        });
    }

    /** Empties the session (events, selection, filters, cursor) into the given source. */
    private resetToStart(source: "none" | "live", label: string): void {
        clearExportFilterCache();
        this.live.unmountPanel(DIRTY_OVERVIEW_CARDS);
        this.exportDialog?.dispose();
        this.store.reset(source, label);
        this.resetTimelineMode();
        this.live.resetTeardownDiagnostic();
        if (source === "live") {
            this.live.mountPanel(DIRTY_OVERVIEW_CARDS, () => this.liveRenders.request());
        }
        this.saveMark = null;
        this.notices = [];
        this.exportNotice = null;
        this.navNotice = null;
        this.selectedId = null;
        this.highlighted = new Set();
        this.filterText = "";
        this.filterClass = "all";
        byId<HTMLInputElement>("filter-text").value = "";
        byId<HTMLSelectElement>("filter-class").value = "all";
        this.rebuildCursor();
        this.connectionPanel?.setConnectedUrls(this.live.connectedUrls());
        this.setFollow(true);
        this.render();
    }

    /** Label of the current source for the Compare tab ("live: …", a file name or the fixture). */
    private describeSource(): string {
        const s = this.store;
        if (s.source === "live") {
            return this.live.describeLiveSource();
        }
        return s.source === "none" ? "current session" : s.sourceLabel;
    }

    private rebuildCursor(): void {
        this.cursorVersion = this.store.version;
        this.cursor = rebuildReplayCursor(this.cursor, this.store.events, this.follow);
        this.viewTabs.markDataChanged();
    }

    private setFollow(follow: boolean): void {
        this.follow = follow;
        const check = document.getElementById("follow-check") as HTMLInputElement | null;
        if (check) {
            check.checked = follow;
        }
        if (follow && this.playing) {
            this.togglePlay();
        }
    }

    private togglePlay(): void {
        if (this.playing) {
            this.live.flushBeforeRead();
        }
        this.playing = !this.playing;
        if (this.playing) {
            this.follow = false;
            byId<HTMLInputElement>("follow-check").checked = false;
            if (this.cursor.atEnd) {
                this.cursor.seek(0);
            }
            this.lastFrame = performance.now();
            // start() supersedes a chain a quick Play, Pause, Play left scheduled.
            this.playback.start();
        } else {
            this.playback.stop();
        }
        this.render();
    }

    /** One playback frame; false ends the loop. */
    private tick(now: number): boolean {
        if (!this.playing) {
            return false;
        }
        this.cursor.advance(now - this.lastFrame, this.speed);
        this.lastFrame = now;
        if (this.cursor.atEnd) {
            this.playing = false;
        }
        this.render();
        return this.playing;
    }

    private select(event: ObservatoryEvent | undefined): void {
        this.live.flushBeforeRead();
        this.selectedId = event?.event_id ?? null;
        this.navNotice = null;
        this.render();
    }

    /** Selects `event` and moves the replay cursor to it. */
    private seekTo(event: ObservatoryEvent): void {
        this.live.flushBeforeRead();
        this.setFollow(false);
        this.cursor.seek(this.cursor.relativeTime(event));
        this.select(event);
    }

    /** J/K and timeline arrows: next/previous event in the (filtered) table order. */
    private stepEvent(delta: 1 | -1): void {
        this.live.flushBeforeRead();
        this.syncCursor();
        this.renderTable();
        const next = this.eventTable?.step(this.selectedId, delta);
        if (next) {
            this.seekTo(next);
        }
    }

    private jumpToError(dir: 1 | -1): void {
        this.live.flushBeforeRead();
        this.syncCursor();
        const events = this.cursor.events;
        const selectedIndex = this.selectedId ? eventPosition(getEventIndex(events), this.selectedId) : -1;
        const index = findMatching(events, errorSearchStart(selectedIndex, this.cursor.visibleCount(), dir), dir, isErrorEvent);
        if (index >= 0) {
            this.seekTo(events[index]!);
        } else {
            this.navNotice = dir === 1 ? "No later error event." : "No earlier error event.";
            this.render();
        }
    }

    /** Jumps to the first event strictly after the replay cursor matching the active Events filter. */
    private jumpToNextMatch(): void {
        this.live.flushBeforeRead();
        this.syncCursor();
        const cls = this.filterClass;
        const text = this.filterText;
        const match = this.eventTable
            ? this.eventTable.findNextMatch(this.cursor.events, this.cursor.visibleCount(), cls, text)
            : this.cursor.nextMatching(
                  (e) =>
                      (cls === "all" || (cls === "prefill_decode" ? isPrefillDecodeEvent(e) : classifyEvent(e) === cls)) &&
                      (text === "" || eventSearchText(e).includes(text)),
              );
        if (match) {
            this.seekTo(match);
        } else {
            this.navNotice =
                cls === "all" && text === ""
                    ? "No later event after cursor."
                    : "No later matching event.";
            this.render();
        }
    }

    private onTableKey(ev: KeyboardEvent): void {
        if (ev.key !== "ArrowDown" && ev.key !== "ArrowUp") {
            return;
        }
        ev.preventDefault();
        const next = this.eventTable?.neighbor(this.selectedId, ev.key === "ArrowDown" ? 1 : -1);
        if (next) {
            this.select(next);
        }
    }

    private onTimelineKey(ev: KeyboardEvent): void {
        if (ev.key === "ArrowRight" || ev.key === "ArrowLeft") {
            ev.preventDefault();
            this.stepEvent(ev.key === "ArrowRight" ? 1 : -1);
            return;
        }
        if (ev.key === "Home" || ev.key === "End") {
            this.live.flushBeforeRead();
            this.syncCursor();
            const events = this.cursor.events;
            if (ev.key === "Home" && events.length > 0) {
                ev.preventDefault();
                this.seekTo(events[0]!);
            } else if (ev.key === "End" && events.length > 0) {
                ev.preventDefault();
                this.selectedId = events[events.length - 1]!.event_id;
                this.setFollow(true);
                this.cursor.seek(this.cursor.durationNs);
                this.render();
            }
        }
    }

    // ------------------------------------------------------------- rendering

    private queueRender(): void {
        if (this.renderQueued) {
            return;
        }
        this.renderQueued = true;
        requestAnimationFrame(() => {
            this.renderQueued = false;
            this.render();
        });
    }

    /**
     * Rebuilds the cursor when the store changed since it was built: live
     * batches, and the manager resetting the store (first producer over a
     * recording) before any event arrives.
     */
    private syncCursor(): void {
        if (this.cursorVersion !== this.store.version) {
            this.rebuildCursor();
        }
    }

    private render(): void {
        this.liveRenders.noteRendered();
        this.syncCursor();
        const visible = this.cursor.visibleEvents();
        this.refreshActiveRequests(visible);
        // Equal to deriveMetrics(visible), from the incremental index.
        const metrics = this.cursor.metrics();
        // One status per render: the header chips and the onboarding line both read it.
        const status = currentSessionStatus(this.store, this.live.connections, this.live.closedCount);
        renderHeaderStatus({
            store: this.store,
            status,
            follow: this.follow,
            playing: this.playing,
            speed: this.speed,
        });
        this.renderSources(status);
        this.live.renderConnectConfirm();
        this.syncExportActionState();
        this.syncCoalescerDiagnosticState();
        this.warningsText = renderWarningsRegion(
            {
                store: this.store,
                connections: this.live.connections,
                launchNotices: this.launchNotices,
                notices: this.notices,
                navNotice: this.navNotice,
                exportNotice: this.exportNotice,
            },
            this.warningsText,
        );
        this.renderStrip(visible, metrics);
        this.viewTabs.render(this.view, visible);
        const analysis = byId("analysis");
        if (analysis.dataset.view !== this.view) {
            analysis.dataset.view = this.view;
        }
        this.applyMetricsShown();
        if (this.view === "overview") {
            this.overviewCards.render(metrics, this.cursor.events, this.cursor.visibleCount(), this.store);
        }
        // The tracks are drawn exactly when the dock shows them, on any view; never into the hidden panel.
        if (this.applyDockSize() === "tracks") {
            this.renderTimeline(metrics);
        }
        this.renderReplay();
        if (this.view === "events") {
            // The table belongs to the Events tab: a hidden table is not
            // filtered, measured or painted (stepEvent renders it on demand).
            this.renderTable();
        }
        this.renderInspectorPanel();
        this.viewTabs.renderExtraPanels(this.view, visible);
    }

    /** Exactly one of #onboarding (start, waiting), #main-loading (loading) and #analysis (session) is shown. */
    private renderSources(status: SessionStatus): void {
        this.producersPanel?.update(this.live.producerCardModels());
        const loadingLabel = this.loader.loading;
        const phase = sessionPhase({
            source: this.store.source,
            loading: loadingLabel !== null,
            connectionCount: this.live.connections.length + this.live.closedCount,
        });
        const shell = byId("shell");
        if (shell.dataset.phase !== phase) {
            shell.dataset.phase = phase;
        }
        this.onboarding?.setStatus(status.waiting);
        this.onboarding?.setVisible(phase === "start" || phase === "waiting");
        const loading = byId("main-loading");
        const loadingText = phase === "loading" ? `Loading ${loadingLabel ?? ""}…` : "";
        if (loading.textContent !== loadingText) {
            loading.textContent = loadingText;
        }
        loading.hidden = phase !== "loading";
        byId("analysis").hidden = phase !== "session";
        byId("close-session-btn").hidden = phase !== "session";
    }

    /** Metric strip: redrawn only when the cursor or the session changes. */
    private renderStrip(visible: readonly ObservatoryEvent[], metrics: Metrics): void {
        const stamp = `${this.store.version}|${visible.length}|${this.cursor.originNs}`;
        if (stamp === this.stripStamp) {
            return;
        }
        this.stripStamp = stamp;
        const visibleCount = this.cursor.visibleCount();
        renderMetricStrip(
            byId("metric-strip"),
            stripItems(metrics, stripSeries(visible, metrics), {
                prefillDecode: prefillDecodeCardAt(this.cursor.events, visibleCount),
                routes: executionRouteAt(this.cursor.events, visibleCount),
            }),
        );
    }

    private renderTimeline(m: Metrics): void {
        // Canvas + level-of-detail buckets (timelineView.ts); cost is bounded by
        // the plot width, not the event count, and scrubbing reuses the buckets.
        this.timelineView?.render({
            events: this.cursor.events,
            cursorRel: this.cursor.position,
            requests: m.requests,
            selectedId: this.selectedId,
            highlighted: this.highlighted,
        });
        const mode: TimelineRenderMode = this.timelineView?.currentMode ?? "unrendered";
        this.timelineMode = mode;
        this.timelineModeGeneration = this.store.generation;
        const timelineEl = byId("timeline");
        if (timelineEl?.dataset && timelineEl.dataset.timelineMode !== mode) {
            timelineEl.dataset.timelineMode = mode;
        }
        const events = this.cursor.events;
        const counts = classCounts(events);
        const selected = this.selectedId ? eventById(events, this.selectedId) : undefined;
        const text = timelineSummaryText({
            total: events.length,
            visible: this.cursor.visibleCount(),
            cursorSeconds: this.cursor.position / 1e9,
            durationSeconds: this.cursor.durationNs / 1e9,
            classCounts: TRACKS.map((c, i) => [c, counts[i] ?? 0] as const),
            errors: counts[TRACKS.indexOf("error")] ?? 0,
            requests: m.requests.length,
            selected: selected ? { eventType: selected.event_type, producer: selected.producer.name, seconds: this.cursor.relativeTime(selected) / 1e9 } : null,
        });
        if (text !== this.summaryText) {
            this.summaryText = text;
            byId("timeline-summary").textContent = text;
        }
    }

    private renderReplay(): void {
        const cursorRel = this.cursor.position;
        const scrubber = byId<HTMLInputElement>("scrubber");
        scrubber.value = String(this.cursor.durationNs > 0 ? Math.round((cursorRel / this.cursor.durationNs) * 1000) : 1000);
        const visible = this.cursor.visibleCount();
        const total = this.cursor.events.length;
        byId("cursor-label").textContent = `${fmtRelNs(cursorRel)} / ${fmtRelNs(this.cursor.durationNs)} · ${visible}/${total} events`;
        const valueText = scrubberValueText({ cursorNs: cursorRel, durationNs: this.cursor.durationNs, visible, total });
        if (valueText !== this.scrubberText) {
            this.scrubberText = valueText;
            scrubber.setAttribute("aria-valuetext", valueText);
        }
        // Redraws only when the session, the selection, the evidence, the width or the theme changed (timeStrip.ts).
        this.timeStrip?.render({ events: this.cursor.events, selectedId: this.selectedId, highlighted: this.highlighted });
    }

    private renderTable(): void {
        // Virtualized: every filtered event at the cursor is reachable, only the
        // rows in the viewport are in the DOM (eventTable.ts).
        if (!this.eventTable) {
            return;
        }
        const counts = this.eventTable.update({
            events: this.cursor.events,
            visibleCount: this.cursor.visibleCount(),
            filterClass: this.filterClass,
            filterText: this.filterText,
            selectedId: this.selectedId,
            highlighted: this.highlighted,
            follow: this.follow,
            originNs: this.cursor.originNs,
        });
        byId("table-count").textContent = `${counts.shown} shown · ${counts.atCursor} at cursor`;
    }

    /**
     * Rebuilt when the selection or the session changes, so its buttons keep
     * focus. New live events alone only make it stale (its related events and
     * request span may have grown): it is then rebuilt at most every
     * LIVE_PANEL_REFRESH_MS, and never while the user has focus, a text
     * selection or a pressed pointer in it, because a rebuild replaces its DOM.
     */
    private refreshActiveRequests(visible: readonly ObservatoryEvent[]): void {
        const cursorMonoNs = this.follow ? null : visible.length === 0 ? -1 : this.cursor.originNs + this.cursor.position;
        const key = `${this.store.generation}|${this.store.version}|${visible.length}|${cursorMonoNs ?? "all"}`;
        if (key === this.activeRequestsKey) {
            return;
        }
        this.activeRequestsKey = key;
        this.activeRequestsState = projectActiveRequests(this.store, cursorMonoNs, visible.length);
    }

    private syncActiveRequestsReadout(panel: HTMLElement): void {
        const summary = formatActiveRequestsSummary(this.activeRequestsState);
        if (summary === "") {
            if (this.activeRequestsEl && this.activeRequestsEl.parentNode === panel) {
                this.activeRequestsEl.remove();
            }
            return;
        }
        const el = (this.activeRequestsEl ??= h("p", {
            id: "active-requests-status",
            class: "muted small active-requests-status",
            role: "status",
            "aria-live": "polite",
        }));
        if (el.textContent !== summary) {
            el.textContent = summary;
        }
        el.dataset.activeCount = String(this.activeRequestsState.totalActive);
        el.dataset.storeGeneration = String(this.activeRequestsState.storeGeneration);
        if (el.parentNode !== panel) {
            panel.prepend(el);
        }
    }

    private renderInspectorPanel(): void {
        const stamp = `${this.selectedId ?? ""}|${this.cursor.originNs}|${this.store.source}|${this.store.generation}`;
        const panel = byId("inspector");
        const version = this.store.version;
        const changed = stamp !== this.inspectorStamp;
        const stale = version !== this.inspectorVersion;
        if (!changed && !stale) {
            this.syncActiveRequestsReadout(panel);
            return;
        }
        const selection = document.getSelection();
        const busy =
            panel.contains(document.activeElement) ||
            panel.matches(":active") ||
            (selection !== null && !selection.isCollapsed && selection.anchorNode !== null && panel.contains(selection.anchorNode));
        if (!refreshDue({ changed, stale, sinceBuiltMs: this.renderEnv.now() - this.inspectorBuiltAt, busy })) {
            // Still stale: look again later even if no other render happens.
            if (!this.inspectorRefreshArmed) {
                this.inspectorRefreshArmed = true;
                this.renderEnv.setTimer(() => {
                    this.inspectorRefreshArmed = false;
                    this.liveRenders.request();
                }, LIVE_PANEL_REFRESH_MS);
            }
            return;
        }
        this.inspectorStamp = stamp;
        this.inspectorVersion = version;
        this.inspectorBuiltAt = this.renderEnv.now();
        const selected = this.selectedId ? eventById(this.store.events, this.selectedId) : undefined;
        panel.replaceChildren(
            ...renderInspector(selected, this.store.events, {
                relativeTime: (e) => fmtRelNs(this.cursor.relativeTime(e)),
                onSelect: (e) => this.seekTo(e),
                onClose: () => this.select(undefined),
                // Whole session, like the related events above (renderInspector gets
                // store.events): the panel is not rebuilt as the cursor moves, so a
                // cursor-prefix span would go stale. The index memoizes this count
                // next to the cursor's, so the two lookups do not evict each other.
                requestSpan: (e) => {
                    const key = streamKey(e);
                    return metricsAt(this.cursor.events).requests.find((r) => r.requestId === e.request_id && r.streamKey === key);
                },
                requestLifecycle: (e) => selectRequestLifecycleForEvent(this.store.requestLifecycles, e),
            }),
        );
        this.syncActiveRequestsReadout(panel);
    }
}
