/**
 * "Memory (X-ray)" overview panel: what Sonder X-ray measures from outside
 * the inference process. Per model: resident bytes, large and locked pages,
 * NUMA placement, residency per tensor group, a layer strip for the replay
 * cursor, a time-by-layer residency history and hard faults per layer; per
 * process: working set, page faults and GPU memory and engine load.
 *
 * Draws only what X-ray events carry (no X-ray events: a one-line hint).
 */
import type { ObservatoryEvent } from "../protocol/events";
import { h } from "../renderer/dom";
import type { ObservatoryPanel, PanelContext } from "../renderer/panels";
import { buildXrayView, fmtBytes, isXrayEvent, residencyTone, XRAY_MAPPING_TITLE, xrayMappingSuffix, type XrayModel, type XrayProcess, type XrayView } from "./model";
import "./xray.css";

const HINT = "No X-ray producer in this session. Run `sonder-xray attach` next to Sonder-Inference and add http://127.0.0.1:11439 as a producer.";

/** Last X-ray event at or before the cursor (scans back from the end; stops at the first match). */
function lastXray(visible: readonly ObservatoryEvent[]): ObservatoryEvent | null {
    for (let i = visible.length - 1; i >= 0; i -= 1) {
        const e = visible[i];
        if (e !== undefined && isXrayEvent(e)) return e;
    }
    return null;
}

export class XrayPanel implements ObservatoryPanel {
    readonly id = "xray";
    readonly title = "Memory (X-ray)";
    private signature = "";

    render(container: HTMLElement, ctx: PanelContext): void {
        const last = lastXray(ctx.visible);
        const signature = last ? `${last.event_id}|${ctx.visible.length}` : "none";
        if (signature === this.signature) return;
        this.signature = signature;
        if (!last) {
            container.replaceChildren(h("p", { class: "muted xray-hint", text: HINT }));
            return;
        }
        const view = buildXrayView(ctx.visible.filter(isXrayEvent));
        container.replaceChildren(renderXray(view, ctx));
    }
}

export function renderXray(view: XrayView, ctx: Pick<PanelContext, "select">): HTMLElement {
    const root = h("div", { class: "xray" });
    for (const p of view.processes) root.append(renderProcess(p));
    for (const m of view.models) root.append(renderModel(m, xrayMappingSuffix(m, view.models)));
    if (view.changes.length > 0) {
        const list = h("ul", { class: "xray-changes", "aria-label": "Recent tensor residency changes" });
        for (const c of view.changes) {
            const ev = view.changeEvents.get(c.eventId);
            const btn = h("button", {
                type: "button",
                class: "xray-link",
                text: `${c.tensor}  ${pct(c.from)} → ${pct(c.to)}`,
                title: `${c.model}: open the event`,
            });
            if (ev) btn.addEventListener("click", () => ctx.select(ev));
            list.append(h("li", { class: c.to > c.from ? "xray-up" : "xray-down" }, btn));
        }
        root.append(h("h3", { class: "xray-sub", text: "Recent residency changes" }), list);
    }
    return root;
}

function pct(r: number): string {
    return `${Math.round(r * 100)}%`;
}

function renderProcess(p: XrayProcess): HTMLElement {
    const facts: string[] = [];
    if (p.pid !== null) facts.push(`pid ${p.pid}${p.processName ? ` ${p.processName}` : ""}`);
    if (p.workingSet !== null) facts.push(`working set ${fmtBytes(p.workingSet)}${p.peakWorkingSet ? ` (peak ${fmtBytes(p.peakWorkingSet)})` : ""}`);
    if (p.privateBytes !== null) facts.push(`private ${fmtBytes(p.privateBytes)}`);
    if (p.pageFaults !== null) facts.push(`${p.pageFaults} page faults last sample`);
    if (p.hardFaultTracing) facts.push(`hard-fault tracing ${p.hardFaultTracing}`);
    if (p.exited) facts.push("exited");
    const el = h("div", { class: "xray-process" }, h("p", { class: "xray-facts", text: facts.join(" · ") }));
    for (const g of p.gpu) {
        if (!g.processDedicated && !g.processShared && g.engines.every((e) => e.utilization < 0.5)) continue;
        const share = g.dedicatedTotal > 0 ? Math.min(1, g.processDedicated / g.dedicatedTotal) : 0;
        const engines = g.engines
            .filter((e) => e.utilization >= 0.5)
            .map((e) => `${e.engine} ${Math.round(e.utilization)}%`)
            .join(", ");
        el.append(
            h(
                "div",
                { class: "xray-gpu" },
                h("span", { class: "xray-gpu-name", text: g.name }),
                bar(share, `VRAM ${fmtBytes(g.processDedicated)}${g.dedicatedTotal ? ` of ${fmtBytes(g.dedicatedTotal)}` : ""}`),
                h("span", { class: "muted", text: `shared ${fmtBytes(g.processShared)}${engines ? ` · ${engines}` : ""}` }),
            ),
        );
    }
    return el;
}

function bar(ratio: number, label: string): HTMLElement {
    const fill = h("span", { class: "xray-bar-fill" });
    fill.style.width = `${Math.round(Math.min(1, Math.max(0, ratio)) * 1000) / 10}%`;
    return h(
        "span",
        { class: "xray-bar", role: "meter", "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": Math.round(ratio * 100), "aria-label": label },
        fill,
        h("span", { class: "xray-bar-label", text: label }),
    );
}

/** `mapping`: " · mapping N" when another listed model has the same name (`xrayMappingSuffix`), else "". */
function renderModel(m: XrayModel, mapping: string): HTMLElement {
    const head = `${m.modelFile}${mapping}${m.architecture ? ` · ${m.architecture}` : ""}${m.layerCount ? ` · ${m.layerCount} layers` : ""}${m.siModel ? ` · SI model ${m.siModel}` : ""}${m.unmapped ? " · unmapped" : ""}`;
    const el = h("section", { class: "xray-model", "aria-label": `X-ray ${m.modelFile}${mapping}` }, h("h3", { class: "xray-sub", text: head, title: mapping === "" ? undefined : XRAY_MAPPING_TITLE }));
    el.append(bar(m.residentRatio, `resident ${fmtBytes(m.residentBytes)} of ${fmtBytes(m.totalBytes)} (${pct(m.residentRatio)})`));
    const extra: string[] = [`large pages ${fmtBytes(m.largePageBytes)}`, `locked ${fmtBytes(m.lockedBytes)}`, `shared ${fmtBytes(m.sharedBytes)}`];
    if (m.numa.length > 1) extra.push(`NUMA ${m.numa.map((n) => `node ${n.node}: ${fmtBytes(n.bytes)}`).join(", ")}`);
    if (m.faultsTotal !== null) extra.push(`hard faults ${m.faultsTotal}${m.faultBytesTotal ? ` (${fmtBytes(m.faultBytesTotal)})` : ""}`);
    el.append(h("p", { class: "xray-facts muted", text: extra.join(" · ") }));
    if (m.groups.length > 0) {
        const groups = h("div", { class: "xray-groups" });
        for (const g of m.groups) groups.append(h("span", { class: `xray-chip xray-${residencyTone(g.ratio)}`, text: `${g.name} ${pct(g.ratio)}` }));
        el.append(groups);
    }
    const latest = m.history[m.history.length - 1];
    if (latest && latest.layers.length > 0) {
        const strip = h("div", { class: "xray-strip", role: "img", "aria-label": `Resident ratio per layer${m.layerBucket > 1 ? ` (${m.layerBucket} layers per cell)` : ""}` });
        latest.layers.forEach((r, i) => {
            const from = i * m.layerBucket;
            const to = Math.min(m.layerCount || from + m.layerBucket, from + m.layerBucket) - 1;
            strip.append(h("span", { class: `xray-cell xray-${residencyTone(r)}`, title: `${to > from ? `layers ${from}-${to}` : `layer ${from}`}: ${pct(r)}` }));
        });
        el.append(h("div", { class: "xray-row" }, h("span", { class: "xray-row-label", text: "now" }), strip));
    }
    if (m.faultLayers && m.faultLayers.some((n) => n > 0)) {
        let max = 0;
        for (const n of m.faultLayers) {
            if (n > max) {
                max = n;
            }
        }
        const strip = h("div", { class: "xray-strip", role: "img", "aria-label": "Hard faults per layer (cumulative)" });
        m.faultLayers.forEach((n, i) => {
            const cell = h("span", { class: "xray-cell xray-fault", title: `layer slot ${i}: ${n} hard faults` });
            cell.style.opacity = String(n === 0 ? 0.08 : 0.25 + 0.75 * (n / max));
            strip.append(cell);
        });
        el.append(h("div", { class: "xray-row" }, h("span", { class: "xray-row-label", text: "faults" }), strip));
    }
    if (m.history.length > 1) el.append(renderHistory(m));
    return el;
}

/** Time (left to right, oldest first) by layer (top = layer 0) residency history. */
function renderHistory(m: XrayModel): HTMLElement {
    const cols = m.history.length;
    let rows = 0;
    for (const s of m.history) {
        if (s.layers.length > rows) {
            rows = s.layers.length;
        }
    }
    const canvas = h("canvas", {
        class: "xray-history",
        width: cols,
        height: Math.max(1, rows),
        role: "img",
        "aria-label": `Residency per layer over the last ${cols} samples (time left to right, layer 0 at the top)`,
    });
    const g = typeof canvas.getContext === "function" ? canvas.getContext("2d") : null;
    if (g) {
        const img = g.createImageData(cols, Math.max(1, rows));
        m.history.forEach((s, x) => {
            for (let y = 0; y < rows; y += 1) {
                const r = s.layers[y] ?? 0;
                const [cr, cg, cb] = heat(r);
                const o = (y * cols + x) * 4;
                img.data[o] = cr;
                img.data[o + 1] = cg;
                img.data[o + 2] = cb;
                img.data[o + 3] = 255;
            }
        });
        g.putImageData(img, 0, 0);
    }
    return h("div", { class: "xray-row" }, h("span", { class: "xray-row-label", text: "history" }), canvas);
}

/** Cold (dark) to resident (bright green) through red and amber. */
function heat(r: number): [number, number, number] {
    if (r <= 0.001) return [40, 44, 52];
    const stops: [number, [number, number, number]][] = [
        [0, [150, 40, 40]],
        [0.5, [215, 160, 40]],
        [1, [60, 190, 90]],
    ];
    for (let i = 1; i < stops.length; i += 1) {
        const [p1, c1] = stops[i]!;
        const [p0, c0] = stops[i - 1]!;
        if (r <= p1) {
            const t = (r - p0) / (p1 - p0);
            return [Math.round(c0[0] + t * (c1[0] - c0[0])), Math.round(c0[1] + t * (c1[1] - c0[1])), Math.round(c0[2] + t * (c1[2] - c0[2]))];
        }
    }
    return stops[stops.length - 1]![1];
}
