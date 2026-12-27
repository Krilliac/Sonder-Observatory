/**
 * Unit & layout contract tests for Tasks 1B and 1C:
 * - Task 1B: WebKitGTK `-webkit-mask-image` + `mask-image` pairing and unmasked
 *   `.view-bar::before` structural rail border so scrolling fades never wash out
 *   the rail's bottom/outer border.
 * - Task 1C: `1360px` viewport width with two active producers under wider Linux
 *   fallback font metrics keeps the app bar on a single row (`<= 52px`) while
 *   both `#source-badge` and `#capture-badge` remain `>= 86px` (`>= 60px` text
 *   content, never a `26px` padding stub) with balanced flex shrink and `title` tooltips.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SCHEMA_ID } from "../../src/protocol/events";
import { SessionStore } from "../../src/replay/session";
import { buildAppLayout } from "../../src/renderer/appLayout";
import { sessionStatus } from "../../src/renderer/sessionStatus";
import { renderHeaderStatus } from "../../src/renderer/statusChrome";

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");

class FakeNode {
    parentNode: FakeElement | null = null;
    private text = "";

    get textContent(): string {
        return this.text;
    }

    set textContent(value: string) {
        this.text = value;
    }
}

class FakeText extends FakeNode {
    constructor(data: string) {
        super();
        this.textContent = data;
    }
}

class FakeElement extends FakeNode {
    readonly tagName: string;
    readonly childNodes: FakeNode[] = [];
    readonly attrs = new Map<string, string>();
    readonly dataset: Record<string, string> = {};
    id = "";
    className = "";
    hidden = false;
    disabled = false;
    title = "";

    constructor(tagName: string) {
        super();
        this.tagName = tagName.toUpperCase();
    }

    override get textContent(): string {
        if (this.childNodes.length === 0) {
            return super.textContent;
        }
        return this.childNodes.map((c) => c.textContent).join("");
    }

    override set textContent(value: string) {
        this.childNodes.length = 0;
        super.textContent = value;
    }

    setAttribute(name: string, value: string): void {
        const str = String(value);
        this.attrs.set(name, str);
        if (name === "id") {
            this.id = str;
        } else if (name === "class") {
            this.className = str;
        } else if (name === "title") {
            this.title = str;
        } else if (name === "hidden") {
            this.hidden = true;
        } else if (name.startsWith("data-")) {
            const camel = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
            this.dataset[camel] = str;
        }
    }

    getAttribute(name: string): string | null {
        if (name === "title") {
            return this.title || (this.attrs.get("title") ?? null);
        }
        return this.attrs.get(name) ?? null;
    }

    hasAttribute(name: string): boolean {
        if (name === "title") {
            return this.title !== "" || this.attrs.has("title");
        }
        return this.attrs.has(name);
    }

    removeAttribute(name: string): void {
        this.attrs.delete(name);
        if (name === "title") {
            this.title = "";
        }
    }

    addEventListener(): void {}

    append(...items: (FakeNode | string)[]): void {
        for (const item of items) {
            const node = typeof item === "string" ? new FakeText(item) : item;
            node.parentNode = this;
            this.childNodes.push(node);
        }
    }

    replaceChildren(...items: (FakeNode | string)[]): void {
        this.childNodes.length = 0;
        this.append(...items);
    }

    findById(id: string): FakeElement | null {
        if (this.id === id) {
            return this;
        }
        for (const child of this.childNodes) {
            if (child instanceof FakeElement) {
                const hit = child.findById(id);
                if (hit) {
                    return hit;
                }
            }
        }
        return null;
    }

    findAll(pred: (el: FakeElement) => boolean): FakeElement[] {
        const out: FakeElement[] = [];
        for (const child of this.childNodes) {
            if (child instanceof FakeElement) {
                if (pred(child)) {
                    out.push(child);
                }
                out.push(...child.findAll(pred));
            }
        }
        return out;
    }
}

/**
 * Visible text of an element in the `1360px..1599px` compact one-row band, where
 * `.sr-only` and `.badge-prefix` inside `#capture-badge` / `#synthetic-badge`
 * are clipped to 1x1 absolute boxes (`shell.css` lines 140-147).
 */
function visibleCompactText(el: FakeElement, insideClippedBadge = false): string {
    const classes = new Set(el.className.split(/\s+/).filter(Boolean));
    if (el.hidden || classes.has("sr-only")) {
        return "";
    }
    const clipsPrefix = insideClippedBadge || el.id === "capture-badge" || el.id === "synthetic-badge";
    if (clipsPrefix && classes.has("badge-prefix")) {
        return "";
    }
    if (el.childNodes.length === 0) {
        return el.textContent;
    }
    return el.childNodes
        .map((c) => (c instanceof FakeElement ? visibleCompactText(c, clipsPrefix) : c.textContent))
        .join("");
}

/**
 * Conservative W3C single-row Flexbox width solver at 1360px viewport width
 * using wider Linux fallback sans-serif character advance widths (DejaVu Sans:
 * ~7.6px/char at 12px `--font-size-sm`, ~8.2px/char at 13px button font).
 */
interface FlexItemSpec {
    id: string;
    basis: number;
    shrink: number;
    minWidth: number;
    maxWidth: number;
    paddingAndBorder: number;
}

function solveFlexRow(availableWidth: number, gap: number, items: readonly FlexItemSpec[]) {
    const totalGaps = Math.max(0, items.length - 1) * gap;
    const innerAvail = availableWidth - totalGaps;
    const widths = items.map((it) => Math.min(it.maxWidth, Math.max(it.minWidth, it.basis)));
    const frozen = items.map((it) => it.shrink === 0);

    for (let pass = 0; pass < items.length + 2; pass += 1) {
        const sumAll = widths.reduce((a, b) => a + b, 0);
        const overflow = sumAll - innerAvail;
        if (overflow <= 1e-6) {
            break;
        }
        let weightedBasis = 0;
        for (let i = 0; i < items.length; i += 1) {
            if (!frozen[i]) {
                weightedBasis += items[i]!.shrink * widths[i]!;
            }
        }
        if (weightedBasis <= 0) {
            break;
        }
        let frozeAny = false;
        for (let i = 0; i < items.length; i += 1) {
            if (frozen[i]) {
                continue;
            }
            const scaled = (items[i]!.shrink * widths[i]!) / weightedBasis;
            const next = widths[i]! - scaled * overflow;
            if (next <= items[i]!.minWidth) {
                widths[i] = items[i]!.minWidth;
                frozen[i] = true;
                frozeAny = true;
            }
        }
        if (!frozeAny) {
            for (let i = 0; i < items.length; i += 1) {
                if (!frozen[i]) {
                    const scaled = (items[i]!.shrink * widths[i]!) / weightedBasis;
                    widths[i] = widths[i]! - scaled * overflow;
                }
            }
            break;
        }
    }

    const usedWidth = widths.reduce((a, b) => a + b, 0) + totalGaps;
    return {
        fitsSingleRow: usedWidth <= availableWidth + 1e-6,
        usedWidth,
        items: items.map((it, idx) => ({
            id: it.id,
            boxWidth: widths[idx]!,
            contentWidth: widths[idx]! - it.paddingAndBorder,
        })),
    };
}

describe("Task 1B: WebKitGTK tab-rail mask pairing and crisp structural border", () => {
    const viewsCss = stripComments(read("../../src/renderer/views.css"));
    const shellCss = stripComments(read("../../src/renderer/shell.css"));

    it("pairs every mask-* declaration on .tabs[data-fade-*] with -webkit-mask-* and padding-box clip", () => {
        for (const selector of [
            ".tabs[data-fade-start],\n.tabs[data-fade-end]",
            ".tabs[data-fade-start]",
            ".tabs[data-fade-end]",
            ".tabs[data-fade-start][data-fade-end]",
        ]) {
            expect(viewsCss).toContain(selector);
        }
        const webkitImages = viewsCss.match(/-webkit-mask-image:\s*linear-gradient\([^;]+\);/g) ?? [];
        const stdImages = viewsCss.match(/(?:^|\s)mask-image:\s*linear-gradient\([^;]+\);/g) ?? [];
        expect(webkitImages).toHaveLength(3);
        expect(stdImages).toHaveLength(3);
        // Each -webkit-mask-image gradient matches its standard mask-image gradient verbatim.
        for (let i = 0; i < 3; i += 1) {
            const wkGrad = webkitImages[i]!.replace(/^-webkit-mask-image:\s*/, "");
            const stdGrad = stdImages[i]!.trim().replace(/^mask-image:\s*/, "");
            expect(wkGrad).toBe(stdGrad);
        }
        expect(viewsCss).toContain("-webkit-mask-repeat: no-repeat;");
        expect(viewsCss).toContain("mask-repeat: no-repeat;");
        expect(viewsCss).toContain("-webkit-mask-clip: padding-box;");
        expect(viewsCss).toContain("mask-clip: padding-box;");
    });

    it("separates the unmasked .view-bar::before structural border from the masked scrolling .tabs list without extra DOM wrappers", () => {
        const viewBarRule = /#analysis\s+\.view-bar\s*\{([^}]*)\}/.exec(shellCss);
        const beforeRule = /#analysis\s+\.view-bar::before\s*\{([^}]*)\}/.exec(shellCss);
        const tabsRule = /#analysis\s+\.view-bar\s*>\s*\.tabs\s*\{([^}]*)\}/.exec(shellCss);

        expect(viewBarRule?.[1]).toContain("display: grid");
        expect(viewBarRule?.[1]).toContain("grid-template-columns: minmax(0, 1fr) auto");
        expect(beforeRule?.[1]).toContain("grid-area: 1 / 1");
        expect(beforeRule?.[1]).toContain("border: 1px solid var(--color-border)");
        expect(beforeRule?.[1]).toContain("pointer-events: none");
        expect(tabsRule?.[1]).toContain("grid-area: 1 / 1");
        expect(tabsRule?.[1]).toContain("border-color: transparent");
        expect(tabsRule?.[1]).toContain("background: transparent");
    });
});

describe("Task 1C: 1360px 2-producer app-bar single-row fit & Linux-font pill readability", () => {
    const shellCss = stripComments(read("../../src/renderer/shell.css"));
    const savedDocument = globalThis.document;
    let rootEl: FakeElement;

    beforeEach(() => {
        rootEl = new FakeElement("div");
        (globalThis as unknown as { document: unknown }).document = {
            createElement: (tag: string) => new FakeElement(tag),
            createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
            createTextNode: (text: string) => new FakeText(text),
            getElementById: (id: string) => rootEl.findById(id),
        };
    });

    afterEach(() => {
        (globalThis as unknown as { document: unknown }).document = savedDocument;
    });

    it("keeps 1360px in the compact single-row media band with --pill-min: 86px and balanced 2:1 flex shrink", () => {
        expect(shellCss).toContain("--pill-min: 86px;");
        expect(shellCss).toContain("@media (min-width: 1360px) and (max-width: 1599px)");
        expect(shellCss).toContain("@media (max-width: 1359px)");
        expect(shellCss).not.toContain("@media (max-width: 1439px)");
        expect(shellCss).not.toContain("flex: 0 100 auto");

        const slotRule = /\}\s*#shell\s+\.source-slot\s*\{([^}]*)\}/.exec(shellCss);
        const sourceRule = /\}\s*#shell\s+#source-badge\s*\{([^}]*)\}/.exec(shellCss);
        const captureRule = /\}\s*#shell\s+#capture-badge\s*\{([^}]*)\}/.exec(shellCss);
        expect(slotRule?.[1]).toContain("flex: 0 2 auto");
        expect(slotRule?.[1]).toContain("min-width: var(--pill-min)");
        expect(sourceRule?.[1]).toContain("min-width: var(--pill-min)");
        expect(captureRule?.[1]).toContain("flex: 0 1 auto");
        expect(captureRule?.[1]).toContain("min-width: var(--pill-min)");
    });

    it("declares base #shell .actions before the 1360px..1599px media query so compact 4px gap wins in cascade order", () => {
        const baseActionsMatch = /#shell\s+\.actions\s*\{[^}]*gap:\s*var\(--space-3\);[^}]*\}/.exec(shellCss);
        const compactMediaIdx = shellCss.indexOf("@media (min-width: 1360px) and (max-width: 1599px)");
        const narrowMediaIdx = shellCss.indexOf("@media (max-width: 900px)");
        expect(baseActionsMatch).not.toBeNull();
        expect(compactMediaIdx).toBeGreaterThan(0);
        expect(narrowMediaIdx).toBeGreaterThan(compactMediaIdx);
        // Base #shell .actions (specificity 1,1,0) must precede @media (1360px..1599px) #shell .actions (same specificity 1,1,0).
        expect(baseActionsMatch!.index).toBeLessThan(compactMediaIdx);

        const compactSlice = shellCss.slice(compactMediaIdx, narrowMediaIdx);
        expect(compactSlice).toMatch(/#shell\s+\.actions\s*\{\s*gap:\s*var\(--space-2\);\s*\}/);
        // No later base #shell .actions rule between compact and <=900px bands may re-override gap back to --space-3.
        expect(compactSlice).not.toMatch(/#shell\s+\.actions\s*\{[^}]*gap:\s*var\(--space-3\)/);

        const tokens: Record<string, string> = {
            "var(--space-2)": "4px",
            "var(--space-3)": "6px",
        };
        const resolveActionsGapAtWidth = (width: number): string => {
            let activeGap = "";
            // Evaluate top-level and @media #shell .actions gap declarations in exact stylesheet source order.
            const blockRe = /@media\s*\(([^)]+)\)(?:\s*and\s*\(([^)]+)\))?\s*\{([\s\S]*?\n\})|(#shell\s+\.actions\s*\{[^}]*\})/g;
            for (let m = blockRe.exec(shellCss); m !== null; m = blockRe.exec(shellCss)) {
                if (m[4] !== undefined) {
                    const g = /gap:\s*(var\(--space-\d+\))/.exec(m[4]);
                    if (g?.[1]) {
                        activeGap = tokens[g[1]] ?? g[1];
                    }
                    continue;
                }
                const conds = [m[1], m[2]].filter((c): c is string => c !== undefined);
                const matches = conds.every((cond) => {
                    const minM = /min-width:\s*(\d+)px/.exec(cond);
                    if (minM) {
                        return width >= Number(minM[1]);
                    }
                    const maxM = /max-width:\s*(\d+)px/.exec(cond);
                    if (maxM) {
                        return width <= Number(maxM[1]);
                    }
                    return false;
                });
                if (matches && m[3] !== undefined) {
                    const act = /#shell\s+\.actions\s*\{([^}]*)\}/.exec(m[3]);
                    const g = act ? /gap:\s*(var\(--space-\d+\))/.exec(act[1]!) : null;
                    if (g?.[1]) {
                        activeGap = tokens[g[1]] ?? g[1];
                    }
                }
            }
            return activeGap;
        };

        expect(resolveActionsGapAtWidth(1360)).toBe("4px");
        expect(resolveActionsGapAtWidth(1440)).toBe("4px");
        expect(resolveActionsGapAtWidth(1599)).toBe("4px");
        expect(resolveActionsGapAtWidth(1600)).toBe("6px");
        expect(resolveActionsGapAtWidth(1280)).toBe("6px");
        expect(resolveActionsGapAtWidth(800)).toBe("4px");
    });

    it.each([
        {
            name: "two live producers + multi-value capture policy",
            states: ["connected", "connected"] as const,
            sourceLabel: "live: http://127.0.0.1:17700, http://127.0.0.1:17800",
            policy: "none, redacted, hash, full",
            synthetic: false,
            closeSessionVisible: true,
        },
        {
            name: "two producers partly connected + synthetic badge + long capture policy",
            states: ["connected", "reconnecting"] as const,
            sourceLabel: "live: http://127.0.0.1:17700, http://10.77.0.2:17800",
            policy: "none, redacted, hash, full",
            synthetic: true,
            closeSessionVisible: true,
        },
        {
            name: "two live producers + short capture policy (off)",
            states: ["connected", "connected"] as const,
            sourceLabel: "live: http://workstation.local:17700/v1/observability/events, http://node1.local:17800/v1/telemetry/sse",
            policy: "off",
            synthetic: false,
            closeSessionVisible: true,
        },
    ])("renders readable >= 86px (>= 60px text) pills on 1 row at 1360px under wider Linux fonts: $name", (scenario) => {
        const shell = buildAppLayout({
            sidebarOpen: true,
            producersElement: new FakeElement("div") as unknown as HTMLElement,
            connectionElement: new FakeElement("div") as unknown as HTMLElement,
            onboardingElement: new FakeElement("div") as unknown as HTMLElement,
            panels: [],
        }) as unknown as FakeElement;
        rootEl.replaceChildren(shell);

        // Verify #analysis > .view-bar > [role=tablist] DOM contract preserved for e2e/layout.spec.ts:
        const viewBar = shell.findAll((el) => el.className === "view-bar")[0]!;
        const tablists = viewBar.childNodes.filter(
            (n): n is FakeElement => n instanceof FakeElement && n.getAttribute("role") === "tablist",
        );
        expect(tablists).toHaveLength(1);
        const nonTabs = tablists[0]!.childNodes.filter(
            (n) => !(n instanceof FakeElement && n.getAttribute("role") === "tab"),
        );
        expect(nonTabs).toHaveLength(0);

        const store = new SessionStore();
        store.reset("live", scenario.sourceLabel);
        const policies = scenario.policy.split(",").map((p) => p.trim());
        policies.forEach((pol, i) => {
            store.append([
                {
                    schema: SCHEMA_ID,
                    event_id: `p${i % 2}-${i}`,
                    sequence: Math.floor(i / 2),
                    event_type: "session.started",
                    wall_time: "2026-12-25T00:00:00.000Z",
                    mono_ns: 1_000_000 + i * 1_000,
                    session_id: `sess-${i}`,
                    producer: {
                        name: i % 2 === 0 ? "sonder-runtime" : "sonder-inference",
                        version: "0.3.0",
                        node_id: i % 2 === 0 ? "workstation" : "node1",
                        instance_id: `inst-${i % 2}`,
                        role: i % 2 === 0 ? "runtime" : "inference",
                        synthetic: scenario.synthetic,
                    },
                    attributes: { text_capture: pol },
                },
            ]);
        });

        shell.findById("close-session-btn")!.hidden = !scenario.closeSessionVisible;
        const status = sessionStatus({
            source: "live",
            sourceLabel: scenario.sourceLabel,
            truncated: false,
            states: scenario.states,
            closedCount: 0,
        });
        renderHeaderStatus({ store, status, follow: true, playing: false, speed: 1 });

        const connChip = shell.findById("conn-chip")!;
        const sourceBadge = shell.findById("source-badge")!;
        const syntheticBadge = shell.findById("synthetic-badge")!;
        const captureBadge = shell.findById("capture-badge")!;
        const actions = shell.findAll((el) => el.className === "actions")[0]!;

        // Tooltips and full assistive textContent are populated on both pills:
        expect(sourceBadge.title).toBe(status.source);
        expect(captureBadge.textContent).toBe(`text capture: ${store.capturePolicy}`);
        expect(captureBadge.title).toBe(`text capture: ${store.capturePolicy}`);

        // Measure topbar fixed chrome at 1360px using wider Linux DejaVu Sans widths:
        // Topbar padding-inline in compact band: 2 * --space-4 (8px) = 16px; column-gap: --space-2 (4px).
        const LINUX_BADGE_CHAR_PX = 7.6;
        const LINUX_BTN_CHAR_PX = 8.2;
        const PILL_PAD_BORDER = 26; // 2 * --space-5 (12px) + 2px border
        const COMPACT_BTN_PAD_BORDER = 14; // 2 * --space-3 (6px) + 2px border

        const brandWidth = 28; // brand SVG mark; h1 is .sr-only below 1600px
        const sourcesToggleWidth = Math.ceil("Sources".length * LINUX_BTN_CHAR_PX) + COMPACT_BTN_PAD_BORDER;
        const actionButtons = actions.childNodes.filter(
            (n): n is FakeElement => n instanceof FakeElement && !n.hidden && !n.className.split(/\s+/).includes("sr-only"),
        );
        const actionsWidth =
            actionButtons.reduce((sum, btn) => sum + Math.ceil(btn.textContent.length * LINUX_BTN_CHAR_PX) + COMPACT_BTN_PAD_BORDER, 0) +
            Math.max(0, actionButtons.length - 1) * 4; // --space-2 (4px) gap in compact band

        // Topbar has 4 visible flex children: brand, #sidebar-toggle, .badges, .actions -> 3 column gaps of 4px:
        const topbarInnerWidth = 1360 - 16;
        const badgesAvailableWidth = topbarInnerWidth - brandWidth - sourcesToggleWidth - actionsWidth - 3 * 4;

        // DesktopIntegration.mountBadge() always appends #mode-badge ("browser" in web mode) with flex: none.
        const modeBadgeText = "browser";

        const badgeItems: FlexItemSpec[] = [
            {
                id: "conn-chip",
                basis: Math.ceil(visibleCompactText(connChip).length * LINUX_BADGE_CHAR_PX) + PILL_PAD_BORDER + 14, // + status dot
                shrink: 0,
                minWidth: 0,
                maxWidth: Number.POSITIVE_INFINITY,
                paddingAndBorder: PILL_PAD_BORDER,
            },
            {
                id: "source-badge",
                basis: Math.min(220, Math.ceil(visibleCompactText(sourceBadge).length * LINUX_BADGE_CHAR_PX) + PILL_PAD_BORDER),
                shrink: 2,
                minWidth: 86,
                maxWidth: 220,
                paddingAndBorder: PILL_PAD_BORDER,
            },
            ...(syntheticBadge.hidden
                ? []
                : [
                      {
                          id: "synthetic-badge",
                          basis: Math.ceil(visibleCompactText(syntheticBadge).length * LINUX_BADGE_CHAR_PX) + PILL_PAD_BORDER,
                          shrink: 0,
                          minWidth: 0,
                          maxWidth: Number.POSITIVE_INFINITY,
                          paddingAndBorder: PILL_PAD_BORDER,
                      },
                  ]),
            {
                id: "capture-badge",
                basis: Math.ceil(visibleCompactText(captureBadge).length * LINUX_BADGE_CHAR_PX) + PILL_PAD_BORDER,
                shrink: 1,
                minWidth: 86,
                maxWidth: Number.POSITIVE_INFINITY,
                paddingAndBorder: PILL_PAD_BORDER,
            },
            {
                id: "mode-badge",
                basis: Math.ceil(modeBadgeText.length * LINUX_BADGE_CHAR_PX) + PILL_PAD_BORDER,
                shrink: 0,
                minWidth: 0,
                maxWidth: Number.POSITIVE_INFINITY,
                paddingAndBorder: PILL_PAD_BORDER,
            },
        ];

        const solved = solveFlexRow(badgesAvailableWidth, 4 /* --space-2 badge gap */, badgeItems);
        expect(solved.fitsSingleRow).toBe(true);

        const solvedSource = solved.items.find((i) => i.id === "source-badge")!;
        const solvedCapture = solved.items.find((i) => i.id === "capture-badge")!;
        expect(solvedSource.boxWidth).toBeGreaterThanOrEqual(86);
        expect(solvedSource.contentWidth).toBeGreaterThanOrEqual(60);
        expect(solvedCapture.boxWidth).toBeGreaterThanOrEqual(86);
        expect(solvedCapture.contentWidth).toBeGreaterThanOrEqual(60);
    });
});
