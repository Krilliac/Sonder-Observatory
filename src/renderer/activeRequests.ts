/**
 * Producer-scoped, restart-generation-aware projection of in-flight requests
 * from `SessionStore.activeRequests` at the active replay generation and cursor
 * (Wave-15L / lane07 Wave-8 orphan Rank #4).
 */
import type { RequestLifecycle, RequestLifecyclePhase } from "../replay/lifecycle";
import type { SessionStore } from "../replay/session";

export const MAX_ACTIVE_REQUEST_ITEMS = 16;

export interface ActiveRequestItem {
    /** Canonical unique key carrying producer stream, request_id, and restart generation. */
    readonly key: string;
    readonly requestId: string;
    readonly producer: string;
    readonly nodeId: string;
    readonly restartGeneration: number;
    readonly phase: RequestLifecyclePhase;
    readonly startNs: number;
    readonly lastNs: number;
}

export interface ActiveRequestsSnapshot {
    readonly storeGeneration: number;
    readonly storeVersion: number;
    readonly cursorVisibleCount: number;
    readonly cursorMonoNs: number | null;
    readonly totalActive: number;
    readonly items: readonly ActiveRequestItem[];
    readonly truncated: boolean;
}

export function emptyActiveRequestsSnapshot(): ActiveRequestsSnapshot {
    return Object.freeze({
        storeGeneration: -1,
        storeVersion: -1,
        cursorVisibleCount: 0,
        cursorMonoNs: null,
        totalActive: 0,
        items: Object.freeze([]),
        truncated: false,
    });
}

function projectItem(r: RequestLifecycle): ActiveRequestItem {
    return Object.freeze({
        key: r.key,
        requestId: r.requestId,
        producer: r.producer,
        nodeId: r.nodeId,
        restartGeneration: r.generation,
        phase: r.phase,
        startNs: r.startNs,
        lastNs: r.lastNs,
    });
}

/**
 * Reads `store.activeRequests` and projects a fresh, bounded snapshot scoped to
 * the active replay generation and cursor without retaining stale arrays.
 */
export function projectActiveRequests(
    store: Pick<SessionStore, "activeRequests" | "generation" | "version">,
    cursorMonoNs: number | null,
    cursorVisibleCount: number,
    maxItems = MAX_ACTIVE_REQUEST_ITEMS,
): ActiveRequestsSnapshot {
    const cap = Math.max(0, Math.floor(maxItems));
    const active = store.activeRequests;
    const filtered =
        cursorVisibleCount <= 0 || (cursorMonoNs !== null && cursorMonoNs < 0)
            ? []
            : cursorMonoNs === null
              ? active
              : active.filter((r) => r.startNs <= cursorMonoNs);
    const items = filtered.slice(0, cap).map(projectItem);
    return Object.freeze({
        storeGeneration: store.generation,
        storeVersion: store.version,
        cursorVisibleCount,
        cursorMonoNs,
        totalActive: filtered.length,
        items: Object.freeze(items),
        truncated: filtered.length > items.length,
    });
}

/** Formats a compact, accessible summary string for the inspector readout. */
export function formatActiveRequestsSummary(snapshot: ActiveRequestsSnapshot): string {
    if (snapshot.totalActive === 0) {
        return "";
    }
    const label = `${snapshot.totalActive} active request${snapshot.totalActive === 1 ? "" : "s"}`;
    const preview = snapshot.items
        .slice(0, 3)
        .map((r) => {
            const genSuffix = r.restartGeneration > 0 ? `#${r.restartGeneration}` : "";
            return `${r.requestId}${genSuffix} (${r.producer}@${r.nodeId}: ${r.phase})`;
        })
        .join(", ");
    const more = snapshot.totalActive > 3 ? ` +${snapshot.totalActive - 3} more` : "";
    return preview ? `${label}: ${preview}${more}` : label;
}
