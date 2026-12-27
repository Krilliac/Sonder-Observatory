/** DOM-free findings/evidence selection and bounded page state. */
import type { ObservatoryEvent } from "../protocol/events";
import { compareEvents } from "../replay/order";
import { DEFAULT_CONFIG, SEVERITY_RANK, type DiagnosticsConfig, type Finding, type FindingKind, type Severity } from "./types";
import { findBursts } from "./util";

export const FINDINGS_PAGE_SIZE = 50;
export const EVIDENCE_PAGE_SIZE = 50;

export interface DiagnosticsSelectionHost {
    highlightEvents(eventIds: readonly string[]): void;
    selectEvent(eventId: string): void;
}

export interface FindingsFilter {
    minSeverity: Severity;
    /** Empty = all kinds. */
    kinds: readonly FindingKind[];
}

export interface FindingsPage<T> {
    items: readonly T[];
    index: number;
    pages: number;
    total: number;
    /** Zero-based inclusive start and exclusive end. */
    start: number;
    end: number;
}

function page<T>(items: readonly T[], index: number, size: number): FindingsPage<T> {
    const pages = Math.ceil(items.length / size);
    const bounded = Math.max(0, Math.min(index, pages - 1));
    const start = bounded * size;
    const end = Math.min(start + size, items.length);
    return { items: items.slice(start, end), index: bounded, pages, total: items.length, start, end };
}

function validPage(index: number): void {
    if (!Number.isSafeInteger(index) || index < 0) {
        throw new RangeError("page index must be a non-negative safe integer");
    }
}

/**
 * Identity of a findings list for display: lists with equal signatures render
 * the same panel, so a live re-run that found nothing new can leave the DOM
 * (and keyboard focus) alone.
 */
export function findingsSignature(findings: readonly Finding[]): string {
    const parts: string[] = [];
    for (const f of findings) {
        const evidence = f.evidenceEventIds;
        parts.push(
            JSON.stringify([f.id, f.severity, f.startNs, f.summary, f.provenance, evidence.length, evidence[0] ?? "", evidence[evidence.length - 1] ?? ""]),
        );
    }
    return parts.join("\n");
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
    return a.length === b.length && a.every((id, i) => id === b[i]);
}

export interface SelectedBurstVerification {
    readonly findingId: string;
    readonly count: number;
    readonly windowMs: number;
    readonly burstCount: number;
    readonly matchedCount: number;
    readonly mismatchCount: number;
    readonly mismatchedIds: readonly string[];
    readonly missingEvidenceCount: number;
}

const MAX_REPORTED_BURST_MISMATCHES = 8;

function burstParamsForKind(kind: FindingKind, config: DiagnosticsConfig): { count: number; windowMs: number } {
    if (kind === "retry-storm") {
        return config.retryStorm;
    }
    if (kind === "compaction") {
        return { count: config.compaction.churnCount, windowMs: config.compaction.windowMs };
    }
    if (kind === "model-churn") {
        return config.modelChurn;
    }
    return config.errorBurst;
}

export class FindingsController {
    private findings: Finding[] = [];
    private byId = new Map<string, Finding>();
    private selectedId: string | null = null;
    private findingPageIndex = 0;
    private evidencePageIndex = 0;
    private version = 0;
    private filtered: Finding[] | null = null;
    private filterKey = "";
    private severityCounts: Record<Severity, number> = { info: 0, warning: 0, critical: 0 };
    private lastBurstVerification: SelectedBurstVerification | null = null;
    filter: FindingsFilter = { minSeverity: "info", kinds: [] };

    constructor(private readonly host: DiagnosticsSelectionHost) {}

    /** Includes page/filter changes so the host can invalidate its DOM cache. */
    get revision(): number {
        this.filteredFindings();
        return this.version;
    }

    setFindings(findings: readonly Finding[]): void {
        this.findings = [...findings];
        const previous = this.selectedId ? this.byId.get(this.selectedId) : undefined;
        this.byId.clear();
        this.severityCounts = { info: 0, warning: 0, critical: 0 };
        for (const finding of this.findings) {
            if (!this.byId.has(finding.id)) {
                this.byId.set(finding.id, finding);
            }
            if (Object.hasOwn(this.severityCounts, finding.severity)) {
                this.severityCounts[finding.severity] += 1;
            }
        }
        this.filtered = null;
        this.version += 1;
        if (this.selectedId && !this.byId.has(this.selectedId)) {
            this.clear();
        }
        const current = this.selectedId ? this.byId.get(this.selectedId) : undefined;
        if (previous && current && !sameIds(previous.evidenceEventIds, current.evidenceEventIds)) {
            // Evidence grew or changed under a persistent selection: invalidate stale burst verification and refresh highlight.
            this.lastBurstVerification = null;
            this.host.highlightEvents(current.evidenceEventIds);
        }
        const list = this.filteredFindings();
        const selectedIndex = list.findIndex((finding) => finding.id === this.selectedId);
        this.findingPageIndex = selectedIndex >= 0
            ? Math.floor(selectedIndex / FINDINGS_PAGE_SIZE)
            : page(list, this.findingPageIndex, FINDINGS_PAGE_SIZE).index;
        this.evidencePageIndex = page(this.selected()?.evidenceEventIds ?? [], this.evidencePageIndex, EVIDENCE_PAGE_SIZE).index;
    }

    private filteredFindings(): Finding[] {
        const key = `${this.filter.minSeverity}|${this.filter.kinds.join("|")}`;
        if (key !== this.filterKey) {
            this.filterKey = key;
            this.findingPageIndex = 0;
            this.filtered = null;
            this.version += 1;
        }
        if (!this.filtered) {
            const min = SEVERITY_RANK[this.filter.minSeverity] ?? 0;
            const kindSet = this.filter.kinds.length > 0 ? new Set(this.filter.kinds) : null;
            this.filtered = this.findings.filter(
                (finding) => (SEVERITY_RANK[finding.severity] ?? 0) >= min && (kindSet === null || kindSet.has(finding.kind)),
            );
        }
        return this.filtered;
    }

    /** Full filtered list remains available; pages only bound DOM construction. */
    visible(): Finding[] {
        return [...this.filteredFindings()];
    }

    findingsPage(): FindingsPage<Finding> {
        return page(this.filteredFindings(), this.findingPageIndex, FINDINGS_PAGE_SIZE);
    }

    evidencePage(): FindingsPage<string> {
        return page(this.selected()?.evidenceEventIds ?? [], this.evidencePageIndex, EVIDENCE_PAGE_SIZE);
    }

    setFindingsPage(index: number): void {
        validPage(index);
        this.findingPageIndex = page(this.filteredFindings(), index, FINDINGS_PAGE_SIZE).index;
        this.version += 1;
    }

    setEvidencePage(index: number): void {
        validPage(index);
        this.evidencePageIndex = page(this.selected()?.evidenceEventIds ?? [], index, EVIDENCE_PAGE_SIZE).index;
        this.version += 1;
    }

    selected(): Finding | undefined {
        return this.selectedId ? this.byId.get(this.selectedId) : undefined;
    }

    /** Highlights all evidence, including ids outside the mounted page. */
    select(findingId: string): void {
        const finding = this.byId.get(findingId);
        if (!finding) {
            return;
        }
        if (this.selectedId !== finding.id) {
            this.evidencePageIndex = 0;
            this.lastBurstVerification = null;
        }
        this.selectedId = finding.id;
        const index = this.filteredFindings().findIndex((item) => item.id === finding.id);
        if (index >= 0) {
            this.findingPageIndex = Math.floor(index / FINDINGS_PAGE_SIZE);
        }
        this.version += 1;
        this.host.highlightEvents(finding.evidenceEventIds);
        if (finding.evidenceEventIds.length > 0) {
            this.host.selectEvent(finding.evidenceEventIds[0]!);
        }
    }

    inspectEvidence(eventId: string): void {
        const finding = this.selected();
        if (finding && finding.evidenceEventIds.includes(eventId)) {
            this.host.selectEvent(eventId);
        }
    }

    /** Last on-demand `findBursts` check for the currently selected finding, or null if not run. */
    burstVerification(): SelectedBurstVerification | null {
        const selected = this.selected();
        if (!selected || this.lastBurstVerification?.findingId !== selected.id) {
            return null;
        }
        return this.lastBurstVerification;
    }

    /**
     * On-demand independent burst verification for the selected finding using `findBursts`.
     * Never called during live append or background finding sweeps.
     */
    verifySelectedBursts(
        events: readonly ObservatoryEvent[],
        config: DiagnosticsConfig = DEFAULT_CONFIG,
    ): SelectedBurstVerification | null {
        const finding = this.selected();
        if (!finding) {
            this.lastBurstVerification = null;
            return null;
        }
        const wanted = new Set(finding.evidenceEventIds);
        const retained = new Map<string, ObservatoryEvent>();
        for (let i = 0; i < events.length && retained.size < wanted.size; i += 1) {
            const ev = events[i]!;
            if (wanted.has(ev.event_id) && !retained.has(ev.event_id)) {
                retained.set(ev.event_id, ev);
            }
        }
        const missingEvidenceCount = wanted.size - retained.size;
        const grouped = new Map<string, ObservatoryEvent[]>();
        for (const ev of retained.values()) {
            const scope = `${ev.producer.name}\0${ev.producer.node_id}\0${ev.request_id ?? ""}`;
            let list = grouped.get(scope);
            if (!list) {
                list = [];
                grouped.set(scope, list);
            }
            list.push(ev);
        }
        const { count, windowMs } = burstParamsForKind(finding.kind, config);
        const burstIds = new Set<string>();
        let burstCount = 0;
        for (const list of grouped.values()) {
            list.sort(compareEvents);
            const bursts = findBursts(list, count, windowMs);
            burstCount += bursts.length;
            for (const burst of bursts) {
                for (const ev of burst) {
                    burstIds.add(ev.event_id);
                }
            }
        }
        let matchedCount = 0;
        const mismatchedIds: string[] = [];
        let mismatchCount = 0;
        for (const id of wanted) {
            if (burstIds.has(id)) {
                matchedCount += 1;
            } else {
                mismatchCount += 1;
                if (mismatchedIds.length < MAX_REPORTED_BURST_MISMATCHES) {
                    mismatchedIds.push(id);
                }
            }
        }
        const result: SelectedBurstVerification = {
            findingId: finding.id,
            count,
            windowMs,
            burstCount,
            matchedCount,
            mismatchCount,
            mismatchedIds,
            missingEvidenceCount,
        };
        this.lastBurstVerification = result;
        this.version += 1;
        return result;
    }

    clear(): void {
        this.selectedId = null;
        this.evidencePageIndex = 0;
        this.lastBurstVerification = null;
        this.version += 1;
        this.host.highlightEvents([]);
    }

    /** Navigation spans the full filtered list and reveals the selected page. */
    move(delta: 1 | -1): void {
        const list = this.filteredFindings();
        if (list.length === 0) {
            return;
        }
        const index = list.findIndex((finding) => finding.id === this.selectedId);
        const next = index < 0 ? (delta > 0 ? 0 : list.length - 1) : Math.min(Math.max(index + delta, 0), list.length - 1);
        this.select(list[next]!.id);
    }

    counts(): Record<Severity, number> {
        return { ...this.severityCounts };
    }
}
