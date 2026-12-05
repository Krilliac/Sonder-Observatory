/**
 * The read-only hook of the History view for e2e tests (`window.__observatoryXray3dHistory`): its own global, as the
 * linked-focus hook has, because e2e specs redeclare `__observatoryXray3d` by shape. The panel gives the numbers; this
 * module only names them.
 */
import type { Xray3dView3d } from "./history";
import type { MemorySceneStats } from "./scene";

export interface Xray3dHistoryHook {
    /** The view drawn: "map", or "history" while History is chosen and can be shown. */
    view(): Xray3dView3d;
    /** Samples per row of the surface, oldest first (empty in the map). */
    widths(): number[];
    rows(): number;
    samples(): number;
    /** Ticks drawn: one above each cell whose layer took hard faults. */
    ticks(): number;
    /** Client coordinates of the middle of a cell's top face; row 0 is the oldest. */
    cellPoint(row: number, slot: number): { x: number; y: number } | null;
    /** The selected sample's newest event id and slot (null for a whole row); null for no selection. */
    selected(): { eventId: string; slot: number | null } | null;
    /** The layer slot the linked frames are on; null for none. */
    linkedSlot(): number | null;
    /** The tone index each cell was drawn in, in cell order. */
    tones(): number[];
    /** Counters of the History buffers (allocations, layouts, colour writes); null without WebGL. */
    stats(): MemorySceneStats | null;
    /** The labels drawn on the canvas, in order. */
    labels(): string[];
}

declare global {
    interface Window {
        __observatoryXray3dHistory?: Xray3dHistoryHook;
    }
}

/** What the hook reads off the panel: the same members, named without the History view's own marks. */
export interface HistoryHookSource extends Omit<Xray3dHistoryHook, "ticks"> {
    marks(): number;
}

export function historyHook(source: HistoryHookSource): Xray3dHistoryHook {
    const { marks, ...rest } = source;
    return { ...rest, ticks: marks };
}
