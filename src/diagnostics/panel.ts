/**
 * Findings list UI (plain DOM, no framework); state lives in
 * FindingsController. Severity is shown as text and a class (never colour
 * alone); every row is a focusable button in a plain list (the selected one
 * carries aria-current and aria-expanded for its evidence list);
 * ArrowUp/ArrowDown move the selection and Escape clears it.
 */
import type { ObservatoryEvent } from "../protocol/events";
import type { FindingsController, FindingsPage } from "./controller";
import type { Finding, Severity } from "./types";

type Child = Node | null;

/** Minimal element helper (kept local so diagnostics does not depend on renderer internals). */
function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
        if (key === "class") {
            el.className = value;
        } else if (key === "text") {
            el.textContent = value;
        } else {
            el.setAttribute(key, value);
        }
    }
    for (const child of children) {
        if (child) {
            el.append(child);
        }
    }
    return el;
}

const SEVERITY_LABEL: Record<Severity, string> = { info: "INFO", warning: "WARN", critical: "CRIT" };

export interface DiagnosticIndexCounters {
    readonly builds: number;
    readonly reads: number;
    readonly events: number;
    readonly transfers: number;
    readonly declined: number;
    readonly rewinds: number;
    readonly faults: number;
    readonly lastDelta: number;
}

export interface DiagnosticIndexStat extends DiagnosticIndexCounters {
    readonly id: string;
}

function finiteInt(value: number): number {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;
}

/** Projects raw bookmark stats into finite non-negative integer counters with index identity attached. */
export function sanitizeDiagnosticIndexStat(id: string, raw: DiagnosticIndexCounters): DiagnosticIndexStat {
    return {
        id,
        builds: finiteInt(raw.builds),
        reads: finiteInt(raw.reads),
        events: finiteInt(raw.events),
        transfers: finiteInt(raw.transfers),
        declined: finiteInt(raw.declined),
        rewinds: finiteInt(raw.rewinds),
        faults: finiteInt(raw.faults),
        lastDelta: finiteInt(raw.lastDelta),
    };
}

export interface FindingsPanelOptions {
    /** Formats a finding's start time relative to the session (lead's formatter). */
    relativeTime(ns: number): string;
    /** Called after any state change so the host can re-render. */
    onChange(): void;
    /** True when the loaded session is synthetic (labelled per AGENTS.md). */
    synthetic?: boolean;
    /** Optional read-only bookmark index counters sampled at the diagnostics snapshot boundary. */
    indexStats?: readonly DiagnosticIndexStat[];
    /** Optional lazy accessor for retained events used ONLY by on-demand burst verification. */
    getEvents?: () => readonly ObservatoryEvent[];
}

function evidenceId(f: Finding): string {
    return `diag-evidence-${f.id.replace(/[^A-Za-z0-9_-]/g, "_")}`;
}

function pager<T>(state: FindingsPage<T>, kind: "findings" | "evidence", change: (index: number) => void, opts: FindingsPanelOptions): HTMLElement | null {
    if (state.pages <= 1) {
        return null;
    }
    const nav = h("nav", { class: "panel-head diag-pagination", "aria-label": `Diagnostic ${kind} pages` });
    const labels = [["First", 0], ["Previous", state.index - 1], ["Next", state.index + 1], ["Last", state.pages - 1]] as const;
    for (const [label, index] of labels) {
        const button = h("button", { type: "button", text: label, "aria-label": `${label} ${kind} page`, "data-focus-key": `page:${kind}:${label}` });
        button.disabled = index < 0 || index >= state.pages || index === state.index;
        button.addEventListener("click", () => { change(index); opts.onChange(); });
        nav.append(button);
    }
    nav.append(h("span", { class: `muted diag-${kind}-page`, role: "status", "aria-live": "polite",
        text: `${kind === "findings" ? "Findings" : "Evidence"} ${state.start + 1}–${state.end} of ${state.total} (page ${state.index + 1} of ${state.pages})` }));
    return nav;
}

function evidenceList(f: Finding, controller: FindingsController, opts: FindingsPanelOptions): HTMLElement {
    const state = controller.evidencePage();
    const list = h("ul", { class: "diag-evidence", id: evidenceId(f), "aria-label": `Evidence for ${f.kind}` });
    for (const id of state.items) {
        // data-focus-key: lets the host put focus back on the same control after a rebuild.
        const button = h("button", { type: "button", class: "link mono", text: id, "data-focus-key": `evidence:${id}` });
        button.addEventListener("click", () => { controller.inspectEvidence(id); opts.onChange(); });
        list.append(h("li", {}, button));
    }
    const verifyControls: Node[] = [];
    if (opts.getEvents) {
        const verifyBtn = h("button", {
            type: "button",
            class: "small",
            text: "Verify bursts",
            "data-focus-key": `verify-bursts:${f.id}`,
            "data-testid": "diag-verify-bursts",
        });
        verifyBtn.addEventListener("click", () => {
            controller.verifySelectedBursts(opts.getEvents!());
            opts.onChange();
        });
        verifyControls.push(verifyBtn);
    }
    const verification = controller.burstVerification();
    if (verification && verification.findingId === f.id) {
        const mismatchSuffix = verification.mismatchCount > 0 ? ` · mismatch=${verification.mismatchCount}` : "";
        const missingSuffix = verification.missingEvidenceCount > 0 ? ` · missing=${verification.missingEvidenceCount}` : "";
        verifyControls.push(
            h("span", {
                class: "muted small mono",
                role: "status",
                "data-testid": "diag-burst-verification",
                text: `bursts=${verification.burstCount} matched=${verification.matchedCount}/${f.evidenceEventIds.length} (count>=${verification.count}, ${verification.windowMs}ms)${mismatchSuffix}${missingSuffix}`,
            }),
        );
    }
    return h(
        "div",
        {},
        pager(state, "evidence", (index) => controller.setEvidencePage(index), opts),
        verifyControls.length > 0 ? h("div", { class: "panel-head diag-burst-check" }, ...verifyControls) : null,
        list,
    );
}

function renderIndexStats(stats: readonly DiagnosticIndexStat[] | undefined): HTMLElement | null {
    if (!stats || stats.length === 0) {
        return null;
    }
    const items = stats.map((s) =>
        h("li", {
            class: "mono",
            "data-testid": `diag-index-stat-${s.id}`,
            text: `${s.id}: builds=${s.builds} extensions=${s.transfers} reads=${s.reads} events=${s.events} rewinds=${s.rewinds} declined=${s.declined} faults=${s.faults} lastDelta=${s.lastDelta}`,
        }),
    );
    return h(
        "section",
        { class: "diag-index-stats muted small", "data-testid": "diag-index-stats", "aria-label": "Query index stats" },
        h("h3", { text: "Query index stats" }),
        h("ul", { class: "related" }, ...items),
    );
}

export function renderFindingsPanel(controller: FindingsController, opts: FindingsPanelOptions): Node[] {
    const counts = controller.counts();
    const state = controller.findingsPage();
    const visible = state.items;
    const selected = controller.selected();
    const head = h(
        "div",
        { class: "panel-head" },
        h("h2", { text: "Diagnostics" }),
        h("span", { class: "muted", text: `${counts.critical} critical · ${counts.warning} warning · ${counts.info} info` }),
    );
    const note = h("p", {
        class: `provenance${opts.synthetic ? " synthetic" : ""}`,
        text: `${opts.synthetic ? "Synthetic session. " : ""}Findings are derived from the events listed as evidence; select one to highlight them.`,
    });
    const indexStatsEl = renderIndexStats(opts.indexStats);
    if (visible.length === 0) {
        return [head, note, h("p", { class: "muted", text: "No findings at the current thresholds." }), ...(indexStatsEl ? [indexStatsEl] : [])];
    }
    // A plain list of buttons: a listbox may only own options, and options may
    // not contain the interactive evidence list shown under the selection.
    const list = h("ul", { class: "diag-findings", "aria-label": "Diagnostic findings" });
    for (const f of visible) {
        const isSel = selected?.id === f.id;
        const sevClass = Object.hasOwn(SEVERITY_LABEL, f.severity) ? f.severity : "info";
        const sevLabel = SEVERITY_LABEL[sevClass];
        const attrs: Record<string, string> = {
            type: "button",
            class: `diag-finding sev-${sevClass}${isSel ? " selected" : ""}`,
            "aria-expanded": isSel ? "true" : "false",
            "data-focus-key": `finding:${f.id}`,
        };
        if (isSel) {
            attrs["aria-current"] = "true";
            attrs["aria-controls"] = evidenceId(f);
        }
        const btn = h(
            "button",
            attrs,
            h("span", { class: `sev-label sev-${sevClass}`, text: sevLabel }),
            h("span", { class: "mono", text: ` ${opts.relativeTime(f.startNs)} ` }),
            h("span", { class: "diag-kind", text: f.kind }),
            h("span", { class: "diag-summary", text: ` ${f.summary}` }),
            h("span", { class: "muted", text: ` (${f.evidenceEventIds.length} evidence event${f.evidenceEventIds.length === 1 ? "" : "s"}, ${f.provenance})` }),
        );
        btn.addEventListener("click", () => {
            controller.select(f.id);
            opts.onChange();
        });
        btn.addEventListener("keydown", (ev) => {
            if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
                ev.preventDefault();
                controller.move(ev.key === "ArrowDown" ? 1 : -1);
                opts.onChange();
            } else if (ev.key === "Escape") {
                controller.clear();
                opts.onChange();
            }
        });
        list.append(h("li", {}, btn, isSel ? evidenceList(f, controller, opts) : null));
    }
    return [
        head,
        note,
        ...[pager(state, "findings", (index) => controller.setFindingsPage(index), opts)].filter((node): node is HTMLElement => node !== null),
        list,
        ...(indexStatsEl ? [indexStatsEl] : []),
    ];
}
