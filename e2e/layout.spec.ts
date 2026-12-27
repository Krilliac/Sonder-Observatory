import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { startFakeLiveProducer, type FakeLiveProducer } from "../scripts/fake-live-producer.mjs";
import { openFixture, scrubTo, shot } from "./helpers";

/**
 * Chrome height budget (UX redesign P1). Every measure is taken on the Events
 * view with the synthetic fixture in a fresh context (Playwright gives each
 * test its own, so nothing is stored). Slices 4 and 5 tighten this one table;
 * a missed threshold means the layout is fixed, never the number.
 *
 * | Measure                                  | before | slice 3 | slice 4 | slice 5 |
 * |------------------------------------------|--------|---------|---------|---------|
 * | A. 1440x1000, #split top                 | 374    | <= 330  | <= 325  | <= 240  |
 * | B. 1280x720, #split height               | 330    | >= 370  | >= 370  | >= 450  |
 * | C. 420x800, #split top                   | 865    | <= 760  | <= 750  | <= 420  |
 * | D. 1440x1000, Overview, #timeline bottom | > 1000 | n/a     | <= 1000 | <= 1000 |
 * | E. 1440x1000, .topbar height             | 82     | <= 52   | <= 52   | <= 52   |
 * | F. 1440x1000, #synthetic-banner height   | 52     | <= 32   | <= 32   | <= 32   |
 *
 * The constants below are the slice 5 column, which is final. Row D is the one
 * measure taken on Overview: before slice 4 the top of #timeline was at y=951
 * of 1000.
 */
const BUDGET = {
    /** A */ splitTopWide: 240,
    /** B */ splitHeightLaptop: 450,
    /** C */ splitTopNarrow: 420,
    /** D */ timelineBottomWide: 1000,
    /** E */ topbarHeightWide: 52,
    /** F */ bannerHeightWide: 32,
} as const;

const WIDE = { width: 1440, height: 1000 };
const LAPTOP = { width: 1280, height: 720 };
const NARROW = { width: 420, height: 800 };

/** The widths the app bar is checked at, with the height used for each. */
const BAR_VIEWPORTS = [WIDE, LAPTOP, { width: 1024, height: 768 }, NARROW] as const;

/** Every control of the app bar. None may be hidden behind a menu or pushed off screen. */
const BAR_CONTROLS = [
    ".topbar .brand-mark",
    "#sidebar-toggle",
    "#conn-chip",
    "#source-badge",
    "#synthetic-badge",
    "#capture-badge",
    // Mounted after #capture-badge by src/integrations/desktopUi.ts, in the browser too.
    "#mode-badge",
    "#file-open",
    "#save-btn",
    "#export-btn",
    "#close-session-btn",
    "#theme-toggle",
    "#shortcuts-btn",
] as const;

async function openEvents(page: Page, viewport: { width: number; height: number }, query = ""): Promise<void> {
    await page.setViewportSize(viewport);
    await openFixture(page, `view=events${query}`);
    await expect(page.locator("#view-events")).toBeVisible();
    await expect(page.locator("#synthetic-banner")).toBeVisible();
}

async function box(page: Page, selector: string): Promise<{ x: number; y: number; width: number; height: number }> {
    const b = await page.locator(selector).boundingBox();
    expect(b, `${selector} has no box`).not.toBeNull();
    return b!;
}

/** The app bar's status items and its actions; a status item may never be painted over an action. */
const STATUS_ITEMS = ".topbar .badges > *";
const ACTION_ITEMS = ".topbar .actions > :not(#file-input)";

/** Longest capture policy the bar is checked with: a producer declares any string (src/export/sensitivity.ts). */
const LONG_POLICY = "none,prompt_prefix,completion_prefix,tool_arguments";

interface BarGeometry {
    /** "status item x action" pairs whose boxes intersect. */
    overlaps: string[];
    /** Status items whose box leaves the app bar's own box sideways. */
    outside: string[];
    barScroll: number;
    barClient: number;
    statusCount: number;
    actionCount: number;
}

async function barGeometry(page: Page): Promise<BarGeometry> {
    return page.evaluate(
        ([statusSelector, actionSelector]) => {
            const visible = (selector: string) =>
                [...document.querySelectorAll<HTMLElement>(selector)]
                    .map((el) => ({ name: el.id || el.className, r: el.getBoundingClientRect() }))
                    .filter((x) => x.r.width > 0 && x.r.height > 0);
            const status = visible(statusSelector);
            const actions = visible(actionSelector);
            const bar = document.querySelector<HTMLElement>(".topbar")!;
            const barRect = bar.getBoundingClientRect();
            const overlaps: string[] = [];
            for (const s of status) {
                for (const a of actions) {
                    const w = Math.min(s.r.right, a.r.right) - Math.max(s.r.left, a.r.left);
                    const h = Math.min(s.r.bottom, a.r.bottom) - Math.max(s.r.top, a.r.top);
                    if (w > 0.5 && h > 0.5) {
                        overlaps.push(`${s.name} x ${a.name} (${w.toFixed(1)} px)`);
                    }
                }
            }
            const outside = status.filter((s) => s.r.left < barRect.left - 0.5 || s.r.right > barRect.right + 0.5).map((s) => s.name);
            return { overlaps, outside, barScroll: bar.scrollWidth, barClient: bar.clientWidth, statusCount: status.length, actionCount: actions.length };
        },
        [STATUS_ITEMS, ACTION_ITEMS] as const,
    );
}

/** Least content width (inside padding) of a status pill: room for the state word and an ellipsis. */
const MIN_PILL_CONTENT = 60;

/**
 * Content width (inside padding) of the source and capture pills. A pill squeezed to its padding box has
 * a content width of 0: it is on screen and hoverable but shows only a clipped fragment of its text.
 * Measured with Linux fonts (CI): the bar must leave them room to show text.
 */
async function expectPillsReadable(page: Page): Promise<void> {
    const widths = await page.evaluate(() =>
        ["source-badge", "capture-badge"].map((id) => {
            const el = document.getElementById(id)!;
            const cs = getComputedStyle(el);
            return { id, content: el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) };
        }),
    );
    for (const w of widths) {
        expect(w.content, `#${w.id} content width (a clipped fragment at 0)`).toBeGreaterThanOrEqual(MIN_PILL_CONTENT);
    }
}

function expectStatusClearOfActions(g: BarGeometry): void {
    // The check measured something: four status items at least (chip, source, capture, mode) and the six actions.
    expect(g.statusCount, "status items measured").toBeGreaterThanOrEqual(4);
    expect(g.actionCount, "actions measured").toBeGreaterThanOrEqual(5);
    expect(g.overlaps, "status items painted over actions").toEqual([]);
    expect(g.outside, "status items outside the app bar").toEqual([]);
    expect(g.barScroll, "the app bar scrolls sideways").toBeLessThanOrEqual(g.barClient);
}

// One worker for this file, tests still independent: 25 page loads and eight full-page screenshots
// starting at once starve the other workers' render frames (node-panels.spec.ts:468-470 reads the page
// width right after a resize, before the timeline's queued re-render).
test.describe.configure({ mode: "default" });

test.describe("layout budget", () => {
    test(`A: 1440x1000, #split starts at or above ${BUDGET.splitTopWide}`, async ({ page }) => {
        await openEvents(page, WIDE);
        expect((await box(page, "#split")).y).toBeLessThanOrEqual(BUDGET.splitTopWide);
    });

    test(`B: 1280x720, #split is at least ${BUDGET.splitHeightLaptop} tall`, async ({ page }) => {
        await openEvents(page, LAPTOP);
        expect((await box(page, "#split")).height).toBeGreaterThanOrEqual(BUDGET.splitHeightLaptop);
    });

    test(`C: 420x800, #split starts at or above ${BUDGET.splitTopNarrow}`, async ({ page }) => {
        await openEvents(page, NARROW);
        expect((await box(page, "#split")).y).toBeLessThanOrEqual(BUDGET.splitTopNarrow);
    });

    test("C: 420x800, the first event row is on the first screen", async ({ page }) => {
        await openEvents(page, NARROW);
        // The budget is not met by pushing the view away. The table is virtualized and follows the latest
        // event, so the first row in the DOM is overscan scrolled above the table's own window; the row
        // measured is the first one the table shows: the first below its header row.
        const rows = page.locator("[data-testid=event-row]");
        await expect(rows.first()).toBeAttached();
        const shown = await page.evaluate(() => {
            const headBottom = document.querySelector("#table-wrap thead th")!.getBoundingClientRect().bottom;
            const all = [...document.querySelectorAll("[data-testid=event-row]")];
            return { index: all.findIndex((el) => el.getBoundingClientRect().top >= headBottom - 0.5), count: all.length, headBottom };
        });
        expect(shown.count, "event rows in the document").toBeGreaterThan(0);
        expect(shown.index, "a row below the table header").toBeGreaterThanOrEqual(0);
        const row = rows.nth(shown.index);
        await expect(row).toBeVisible();
        // On screen (the table is wider than 420 px and scrolls sideways inside itself, so not all of the
        // row's width can be), and its whole height is between the table header and the bottom of the screen.
        await expect(row).toBeInViewport();
        const rowBox = await row.boundingBox();
        expect(rowBox!.height).toBeGreaterThan(0);
        expect(rowBox!.y).toBeGreaterThanOrEqual(shown.headBottom - 0.5);
        expect(rowBox!.y + rowBox!.height).toBeLessThanOrEqual(NARROW.height);
        // The table's header row is on the first screen too.
        expect(shown.headBottom).toBeLessThanOrEqual(NARROW.height);
    });

    test(`D: 1440x1000, Overview: #timeline ends at or above ${BUDGET.timelineBottomWide}`, async ({ page }) => {
        await page.setViewportSize(WIDE);
        await openFixture(page);
        await expect(page.locator("#view-overview")).toBeVisible();
        await expect(page.locator("#timeline svg")).toBeVisible();
        const timeline = await box(page, "#timeline");
        // Nine tracks of 20 px plus 8 px of padding (timelineGeometry): the measure is of a drawn timeline.
        expect(timeline.height).toBeGreaterThanOrEqual(188);
        expect(timeline.y).toBeGreaterThanOrEqual(0);
        expect(timeline.y + timeline.height).toBeLessThanOrEqual(BUDGET.timelineBottomWide);
    });

    test(`E: 1440x1000, the app bar is at most ${BUDGET.topbarHeightWide} tall`, async ({ page }) => {
        await openEvents(page, WIDE);
        expect((await box(page, ".topbar")).height).toBeLessThanOrEqual(BUDGET.topbarHeightWide);
    });

    test(`F: 1440x1000, the synthetic notice is at most ${BUDGET.bannerHeightWide} tall`, async ({ page }) => {
        await openEvents(page, WIDE);
        const banner = page.locator("#synthetic-banner");
        expect((await box(page, "#synthetic-banner")).height).toBeLessThanOrEqual(BUDGET.bannerHeightWide);
        // One line with an ellipsis: the whole sentence stays in the text and in the tooltip.
        const text = (await banner.textContent()) ?? "";
        expect(text).toContain("Synthetic data from sonder-observatory-synthetic-fixture");
        await expect(banner).toHaveAttribute("title", text);
    });
});

test.describe("app bar", () => {
    for (const viewport of BAR_VIEWPORTS) {
        test(`${viewport.width} wide: no horizontal overflow and every control is on screen`, async ({ page }) => {
            await openEvents(page, viewport);
            const overflow = await page.locator(".topbar").evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
            expect(overflow.scroll, "the app bar scrolls sideways").toBeLessThanOrEqual(overflow.client);
            for (const selector of BAR_CONTROLS) {
                await expect(page.locator(selector), `${selector} is hidden`).toBeVisible();
                const b = await box(page, selector);
                expect(b.width, `${selector} width`).toBeGreaterThan(0);
                expect(b.height, `${selector} height`).toBeGreaterThan(0);
                expect(b.x, `${selector} left edge`).toBeGreaterThanOrEqual(0);
                expect(b.x + b.width, `${selector} right edge`).toBeLessThanOrEqual(viewport.width);
            }
            // The demo button left the bar; the bar's own controls are exactly the list above plus the file input.
            await expect(page.locator(".topbar #fixture-btn")).toHaveCount(0);
        });

        for (const theme of ["dark", "light"] as const) {
            test(`screenshot: app bar at ${viewport.width} wide, ${theme}`, async ({ page }, testInfo) => {
                await openEvents(page, viewport, `&theme=${theme}`);
                await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
                await shot(page, testInfo, `layout-appbar-${viewport.width}-${theme}`);
                await expect(page.locator(".topbar")).toBeVisible();
            });
        }
    }

    test("1440 wide: the bar is one row, in the documented order", async ({ page }) => {
        await openEvents(page, WIDE);
        const order = [...BAR_CONTROLS];
        const boxes = await Promise.all(order.map((selector) => box(page, selector)));
        const mid = (b: { y: number; height: number }) => b.y + b.height / 2;
        const bar = await box(page, ".topbar");
        for (const [i, b] of boxes.entries()) {
            // One row: every control's vertical centre is inside the bar and overlaps the first control's band.
            expect(Math.abs(mid(b) - mid(boxes[0]!)), `${order[i]} is on another row`).toBeLessThanOrEqual(8);
            expect(mid(b)).toBeGreaterThan(bar.y);
            expect(mid(b)).toBeLessThan(bar.y + bar.height);
            if (i > 0) {
                expect(b.x, `${order[i]} comes after ${order[i - 1]}`).toBeGreaterThanOrEqual(boxes[i - 1]!.x + boxes[i - 1]!.width - 1);
            }
        }
        // One row does not cost the pills their text: the source and capture pills keep room to read.
        await expectPillsReadable(page);
        // The page title stays in the document for assistive technology.
        await expect(page.locator(".topbar h1")).toHaveText("Sonder Observatory");
        await expect(page.locator("#file-input + #file-open")).toHaveCount(1);
    });

    test("the source badge is one line with its full text in the tooltip", async ({ page }) => {
        await openEvents(page, WIDE);
        const badge = page.locator("#source-badge");
        const text = (await badge.textContent()) ?? "";
        expect(text).toMatch(/^fixture · /);
        await expect(badge).toHaveAttribute("title", text);
        expect((await box(page, "#source-badge")).width).toBeLessThanOrEqual(222);
        expect((await box(page, "#source-badge")).height).toBeLessThanOrEqual(28);
    });

    test("the capture badge carries a tone and keeps its text", async ({ page }) => {
        await openEvents(page, WIDE);
        await expect(page.locator("#capture-badge")).toHaveText("text capture: none");
        await expect(page.locator("#capture-badge")).toHaveAttribute("data-tone", "idle");
    });

    test("the capture badge warns when a recording declares captured text", async ({ page }) => {
        await openEvents(page, WIDE);
        // The fixture's own session.started event, declaring full text capture instead of none.
        const first = readFileSync(fileURLToPath(new URL("../fixtures/synthetic-session.ndjson", import.meta.url)), "utf8").split("\n")[0]!;
        expect(first).toContain('"text_capture":"none"');
        const event = first.replace('"text_capture":"none"', '"text_capture":"full"');
        await page.locator("#file-input").setInputFiles({
            name: "layout-capture.ndjson",
            mimeType: "application/x-ndjson",
            buffer: Buffer.from(`${event}\n`),
        });
        await expect(page.locator("#source-badge")).toContainText("recording · layout-capture.ndjson");
        await expect(page.locator("#capture-badge")).toHaveText("text capture: full");
        await expect(page.locator("#capture-badge")).toHaveAttribute("data-tone", "warn");
    });
});

test.describe("app bar with long status text", () => {
    /** Widths around each tier of the bar: one row (1360 to 1520; compact band 1360 to 1599), two rows (1359, 1280, 1024), narrow (420). */
    const WIDTHS = [1520, 1519, 1440, 1439, 1360, 1359, 1280, 1024, 420] as const;
    /** Widths where the pills must be readable, not clipped to their padding (the one-row bar at 1360+ included). */
    const READABLE_PILL_WIDTHS: readonly number[] = [1520, 1519, 1440, 1439, 1360, 1359, 1280, 1024];

    for (const width of WIDTHS) {
        test(`${width} wide: a long capture policy never covers the actions`, async ({ page }, testInfo) => {
            await openEvents(page, { width, height: 900 });
            const first = readFileSync(fileURLToPath(new URL("../fixtures/synthetic-session.ndjson", import.meta.url)), "utf8").split("\n")[0]!;
            expect(first).toContain('"text_capture":"none"');
            const event = first.replace('"text_capture":"none"', `"text_capture":"${LONG_POLICY}"`);
            await page.locator("#file-input").setInputFiles({
                name: "layout-long-capture-policy.ndjson",
                mimeType: "application/x-ndjson",
                buffer: Buffer.from(`${event}\n`),
            });
            const capture = page.locator("#capture-badge");
            await expect(capture).toHaveText(`text capture: ${LONG_POLICY}`);
            // The badge may be cut short where the bar is narrow; the tooltip always has the whole policy.
            await expect(capture).toHaveAttribute("title", `text capture: ${LONG_POLICY}`);
            await shot(page, testInfo, `layout-appbar-long-status-${width}`);
            expectStatusClearOfActions(await barGeometry(page));
            if (READABLE_PILL_WIDTHS.includes(width)) {
                await expectPillsReadable(page);
            }
            const expectedActionsGap = width >= 1360 && width <= 1599 ? "4px" : width <= 900 ? "4px" : "6px";
            await expect(page.locator("#shell .actions")).toHaveCSS("column-gap", expectedActionsGap);
            for (const selector of ["#conn-chip", "#source-badge", "#capture-badge", "#mode-badge", "#file-open", "#save-btn", "#shortcuts-btn"]) {
                await expect(page.locator(selector), `${selector} is hidden`).toBeVisible();
                const b = await box(page, selector);
                expect(b.x, `${selector} left edge`).toBeGreaterThanOrEqual(0);
                expect(b.x + b.width, `${selector} right edge`).toBeLessThanOrEqual(width);
            }
        });
    }

    test.describe("partly connected", () => {
        const TOKEN = "e2e-layout-token-4Kd9";
        let live: FakeLiveProducer;
        let guarded: FakeLiveProducer;

        // Playwright hooks take fixtures first; none are needed here.
        // eslint-disable-next-line no-empty-pattern
        test.beforeAll(async ({}, testInfo) => {
            const corsOrigins = [new URL(String(testInfo.project.use.baseURL ?? "http://127.0.0.1:4173")).origin];
            live = await startFakeLiveProducer({ role: "inference", corsOrigins });
            guarded = await startFakeLiveProducer({ role: "runtime", corsOrigins, token: TOKEN });
        });

        test.afterAll(async () => {
            await Promise.all([live?.close(), guarded?.close()]);
        });

        for (const width of [1440, 1360] as const) {
            test(`${width} wide: 'Connected · 1 of 2 producers' never covers the actions`, async ({ page }, testInfo) => {
                await page.setViewportSize({ width, height: 900 });
                await page.goto(`./?fixture=0&connect=${encodeURIComponent(live.urls.base)}&connect=${encodeURIComponent(guarded.urls.base)}`);
                const confirm = page.locator("#confirm-connect-btn");
                await expect(confirm).toBeVisible();
                await confirm.click();
                await expect(page.locator("#conn-chip")).toHaveText("Connected · 1 of 2 producers");
                await expect(page.locator("#source-badge")).toContainText("live · 2 producers");
                await shot(page, testInfo, `layout-appbar-partly-connected-${width}`);
                expectStatusClearOfActions(await barGeometry(page));
                await expectPillsReadable(page);
                await expect(page.locator("#shell .actions")).toHaveCSS("column-gap", "4px");
                expect((await box(page, ".topbar")).height).toBeLessThanOrEqual(BUDGET.topbarHeightWide);
            });
        }
    });
});

test.describe("status is said once", () => {
    test("the mode chip lives in the transport, between Follow latest and the cursor label", async ({ page }) => {
        await openEvents(page, WIDE);
        await expect(page.locator("#replay-bar #mode-chip")).toHaveCount(1);
        await expect(page.locator(".topbar #mode-chip")).toHaveCount(0);
        await expect(page.locator("#mode-chip")).toHaveText("Replay · at end");
        const [follow, chip, label] = await Promise.all([box(page, "#follow-check"), box(page, "#mode-chip"), box(page, "#cursor-label")]);
        expect(chip.x).toBeGreaterThan(follow.x);
        expect(chip.x + chip.width).toBeLessThanOrEqual(label.x + 1);
        const documentOrder = await page.evaluate(() => {
            const before = (a: string, b: string) =>
                (document.getElementById(a)!.compareDocumentPosition(document.getElementById(b)!) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
            return before("follow-check", "mode-chip") && before("mode-chip", "cursor-label");
        });
        expect(documentOrder).toBe(true);
    });

    test("the live status is an off-screen status region, not a second badge", async ({ page }) => {
        await openEvents(page, WIDE);
        const live = page.locator("#live-status");
        await expect(live).toHaveAttribute("role", "status");
        await expect(live).toHaveText("live: not connected");
        await expect(page.locator("#shell > #live-regions.sr-only > #live-status")).toHaveCount(1);
        await expect(page.locator("#shell > :last-child")).toHaveAttribute("id", "live-regions");
        await expect(page.locator(".topbar #live-status")).toHaveCount(0);
        const size = await box(page, "#live-regions");
        expect(size.width).toBeLessThanOrEqual(1);
        expect(size.height).toBeLessThanOrEqual(1);
    });

    test.describe("with two live producers", () => {
        let inference: FakeLiveProducer;
        let runtime: FakeLiveProducer;

        // Playwright hooks take fixtures first; none are needed here.
        // eslint-disable-next-line no-empty-pattern
        test.beforeAll(async ({}, testInfo) => {
            const corsOrigins = [new URL(String(testInfo.project.use.baseURL ?? "http://127.0.0.1:4173")).origin];
            inference = await startFakeLiveProducer({ role: "inference", corsOrigins });
            runtime = await startFakeLiveProducer({ role: "runtime", corsOrigins });
        });

        test.afterAll(async () => {
            await Promise.all([inference?.close(), runtime?.close()]);
        });

        test("the status region reads 'live: 2 live' and the chip says it once in the bar", async ({ page }) => {
            await page.goto(`./?fixture=0&connect=${encodeURIComponent(inference.urls.base)}&connect=${encodeURIComponent(runtime.urls.base)}`);
            const confirm = page.locator("#confirm-connect-btn");
            await expect(confirm).toBeVisible();
            await confirm.click();
            const live = page.locator("#live-status");
            await expect(live).toHaveText("live: 2 live");
            await expect(live).toHaveAttribute("role", "status");
            await expect(page.locator("#conn-chip")).toHaveText("Connected · 2 producers");
            await expect(page.locator("#live-regions #live-status")).toHaveCount(1);
        });
    });
});

test.describe("demo data", () => {
    test("the synthetic demo button is in Sources, under its own heading", async ({ page }) => {
        await openEvents(page, WIDE);
        const section = page.locator("#sidebar > section#sources-demo");
        await expect(section).toBeVisible();
        await expect(page.locator("#sidebar > :last-child")).toHaveAttribute("id", "sources-demo");
        await expect(section.getByRole("heading", { name: "Demo data" })).toBeVisible();
        await expect(section.locator(".tag-synthetic")).toHaveText("SYNTHETIC");
        const button = section.locator("#fixture-btn");
        await expect(button).toHaveText("Synthetic demo");
        await button.scrollIntoViewIfNeeded();
        await expect(button).toBeVisible();
    });
});

const METRICS_KEY = "sonder-observatory.metrics";
const SIDEBAR_KEY = "sonder-observatory.sidebar";
const P50_SUB = '#metric-strip [data-metric="latency-p50"] .strip-sub';

function stored(page: Page, key: string): Promise<string | null> {
    return page.evaluate((k) => window.localStorage.getItem(k), key);
}

test.describe("metric strip", () => {
    test("Overview: the strip is shown with six cards, below the dock, and the toggle is pressed", async ({ page }) => {
        await page.setViewportSize(WIDE);
        await openFixture(page);
        const strip = page.locator("#metric-strip");
        await expect(strip).toBeVisible();
        await expect(strip.locator(".strip-card")).toHaveCount(6);
        for (const card of await strip.locator(".strip-card").all()) {
            await expect(card).toBeVisible();
        }
        const toggle = page.locator("#metrics-toggle");
        await expect(toggle).toHaveText("Metrics");
        await expect(toggle).toBeEnabled();
        await expect(toggle).toHaveAttribute("aria-pressed", "true");
        await expect(toggle).toHaveAttribute("aria-controls", "metric-strip");
        // The toggle is in the view bar next to the tablist, never inside it: a tablist may only own tabs.
        await expect(page.locator("#analysis > .view-bar > [role=tablist]")).toHaveCount(1);
        await expect(page.locator("#analysis > .view-bar > #metrics-toggle")).toHaveCount(1);
        await expect(page.locator("[role=tablist] #metrics-toggle")).toHaveCount(0);
        await expect(page.locator("[role=tablist] > [role=tab]")).toHaveCount(7);
        await expect(page.locator("[role=tablist] > :not([role=tab])")).toHaveCount(0);
        // Bands of #analysis in order: view bar, dock, strip, split.
        const order = await page.evaluate(() => [...document.getElementById("analysis")!.children].map((el) => el.id || el.className));
        expect(order).toEqual(["view-bar", "time-dock", "metric-strip", "split"]);
        const [dock, stripBox, split] = await Promise.all([box(page, "#time-dock"), box(page, "#metric-strip"), box(page, "#split")]);
        expect(stripBox.y).toBeGreaterThanOrEqual(dock.y + dock.height);
        expect(split.y).toBeGreaterThanOrEqual(stripBox.y + stripBox.height);
    });

    test("Events: hidden by default; the toggle shows it, the choice survives a reload and leaves Overview alone", async ({ page }) => {
        await openEvents(page, WIDE);
        const strip = page.locator("#metric-strip");
        const toggle = page.locator("#metrics-toggle");
        await expect(strip).toBeHidden();
        await expect(toggle).toBeEnabled();
        await expect(toggle).toHaveAttribute("aria-pressed", "false");
        // Hidden, not removed: the six cards are in the document.
        await expect(strip.locator(".strip-card")).toHaveCount(6);
        expect(await stored(page, METRICS_KEY)).toBeNull();
        const splitBefore = (await box(page, "#split")).y;

        await toggle.click();
        await expect(strip).toBeVisible();
        await expect(toggle).toHaveAttribute("aria-pressed", "true");
        await expect(strip.locator(".strip-card").first()).toBeVisible();
        expect((await box(page, "#split")).y).toBeGreaterThan(splitBefore);
        expect(JSON.parse((await stored(page, METRICS_KEY)) ?? "null")).toEqual({ overview: null, other: true });

        await page.reload();
        await expect(page.locator("#view-events")).toBeVisible();
        await expect(strip).toBeVisible();
        await expect(toggle).toHaveAttribute("aria-pressed", "true");

        // The other cursor views share the choice; Overview keeps its own default.
        await page.getByRole("tab", { name: "Diagnostics", exact: true }).click();
        await expect(page.locator("#view-diagnostics")).toBeVisible();
        await expect(strip).toBeVisible();
        await page.getByRole("tab", { name: "Overview", exact: true }).click();
        await expect(page.locator("#view-overview")).toBeVisible();
        await expect(strip).toBeVisible();
        await expect(toggle).toHaveAttribute("aria-pressed", "true");

        // Hiding it on Overview is stored for Overview only.
        await toggle.click();
        await expect(strip).toBeHidden();
        await expect(toggle).toHaveAttribute("aria-pressed", "false");
        expect(JSON.parse((await stored(page, METRICS_KEY)) ?? "null")).toEqual({ overview: false, other: true });
        await page.getByRole("tab", { name: "Events", exact: true }).click();
        await expect(page.locator("#view-events")).toBeVisible();
        await expect(strip).toBeVisible();

        // And hiding it again on Events restores the Events budget.
        await toggle.click();
        await expect(strip).toBeHidden();
        expect((await box(page, "#split")).y).toBe(splitBefore);
        expect(JSON.parse((await stored(page, METRICS_KEY)) ?? "null")).toEqual({ overview: false, other: false });
    });

    test("Events: the hidden strip stays current as the cursor moves", async ({ page }) => {
        await openEvents(page, WIDE);
        const strip = page.locator("#metric-strip");
        const sub = page.locator(P50_SUB);
        await expect(strip).toBeHidden();
        const atEnd = (await sub.textContent()) ?? "";
        expect(atEnd).toMatch(/\d+ finished requests/);
        await scrubTo(page, 500);
        await expect(page.locator("#follow-check")).not.toBeChecked();
        // Read while hidden: the text moved with the cursor (so the comparison below is not of a constant).
        await expect(sub).not.toHaveText(atEnd);
        await expect(strip).toBeHidden();
        const whileHidden = (await sub.textContent()) ?? "";
        expect(whileHidden).toMatch(/\d+ finished requests/);
        await page.locator("#metrics-toggle").click();
        await expect(strip).toBeVisible();
        await expect(sub).toBeVisible();
        await expect(sub).toHaveText(whileHidden);
    });

    test("Compare: the toggle is disabled, says why, and the strip is hidden whatever is stored", async ({ page }) => {
        await openEvents(page, WIDE);
        const strip = page.locator("#metric-strip");
        const toggle = page.locator("#metrics-toggle");
        await toggle.click();
        await expect(strip).toBeVisible();
        await page.getByRole("tab", { name: "Compare", exact: true }).click();
        await expect(page.locator("#view-compare")).toBeVisible();
        await expect(toggle).toBeDisabled();
        await expect(toggle).toHaveAttribute("aria-pressed", "false");
        await expect(toggle).toHaveAttribute("title", /Compare reads whole recordings/);
        await expect(strip).toBeHidden();
        // Leaving Compare gives the control back, with the stored choice.
        await page.getByRole("tab", { name: "Events", exact: true }).click();
        await expect(page.locator("#view-events")).toBeVisible();
        await expect(toggle).toBeEnabled();
        expect(await toggle.getAttribute("title")).toBeNull();
        await expect(toggle).toHaveAttribute("aria-pressed", "true");
        await expect(strip).toBeVisible();
    });
});

test.describe("Sources at narrow widths", () => {
    const TABLET = { width: 800, height: 1000 };

    test("crossing below 900 px collapses Sources; crossing back opens it again", async ({ page }) => {
        await openEvents(page, WIDE);
        const sidebar = page.locator("#sidebar");
        const toggle = page.locator("#sidebar-toggle");
        await expect(sidebar).toBeVisible();
        await expect(toggle).toHaveAttribute("aria-expanded", "true");

        await page.setViewportSize(TABLET);
        await expect(sidebar).toBeHidden();
        await expect(toggle).toHaveAttribute("aria-expanded", "false");
        expect((await box(page, "#split")).y).toBeLessThan(500);
        // Collapsing for the width is not a choice: nothing was stored.
        expect(await stored(page, SIDEBAR_KEY)).toBeNull();

        await page.setViewportSize(WIDE);
        await expect(sidebar).toBeVisible();
        await expect(toggle).toHaveAttribute("aria-expanded", "true");
    });

    test("a stored 'open' does not stack Sources above the view at 800 wide, and is kept for wide", async ({ page }) => {
        await openEvents(page, WIDE);
        const sidebar = page.locator("#sidebar");
        const toggle = page.locator("#sidebar-toggle");
        // Close and open at 1440: the wide choice "open" is now stored.
        await toggle.click();
        await expect(sidebar).toBeHidden();
        await toggle.click();
        await expect(sidebar).toBeVisible();
        expect(await stored(page, SIDEBAR_KEY)).toBe("open");

        await page.setViewportSize(TABLET);
        await page.reload();
        await expect(page.locator("#view-events")).toBeVisible();
        await expect(sidebar).toBeHidden();
        await expect(toggle).toHaveAttribute("aria-expanded", "false");
        expect((await box(page, "#split")).y).toBeLessThan(500);

        // Sources still opens on request at this width, without changing the wide choice.
        await toggle.click();
        await expect(sidebar).toBeVisible();
        await expect(toggle).toHaveAttribute("aria-expanded", "true");
        await toggle.click();
        await expect(sidebar).toBeHidden();
        expect(await stored(page, SIDEBAR_KEY)).toBe("open");

        await page.setViewportSize(WIDE);
        await expect(sidebar).toBeVisible();
        await expect(toggle).toHaveAttribute("aria-expanded", "true");
    });

    test("a stored 'closed' stays closed on the way back to wide", async ({ page }) => {
        await openEvents(page, WIDE);
        const sidebar = page.locator("#sidebar");
        await page.locator("#sidebar-toggle").click();
        await expect(sidebar).toBeHidden();
        expect(await stored(page, SIDEBAR_KEY)).toBe("closed");
        await page.setViewportSize(TABLET);
        await expect(sidebar).toBeHidden();
        await page.setViewportSize(WIDE);
        await expect(page.locator("#view-events")).toBeVisible();
        await expect(sidebar).toBeHidden();
        await expect(page.locator("#sidebar-toggle")).toHaveAttribute("aria-expanded", "false");
    });
});

test.describe("view tabs", () => {
    test("420 wide: the tabs are one row and End brings Compare on screen", async ({ page }) => {
        await openEvents(page, NARROW);
        const tabs = await box(page, ".tabs");
        expect(tabs.height).toBeLessThanOrEqual(48);
        // One row: every tab has the same top.
        const tops = await page.locator("[role=tablist] > [role=tab]").evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().top)));
        expect(tops).toHaveLength(7);
        expect(new Set(tops).size).toBe(1);
        const compare = page.getByRole("tab", { name: "Compare", exact: true });
        // Seven tabs do not fit 420 px, so the row scrolls: Compare starts off screen.
        await expect(compare).not.toBeInViewport({ ratio: 1 });
        await page.getByRole("tab", { name: "Events", exact: true }).focus();
        await page.keyboard.press("End");
        await expect(compare).toBeFocused();
        await expect(compare).toHaveAttribute("aria-selected", "true");
        await expect(compare).toBeInViewport({ ratio: 1 });
        // And back: Home brings Overview on screen again.
        await page.keyboard.press("Home");
        await expect(page.getByRole("tab", { name: "Overview", exact: true })).toBeInViewport({ ratio: 1 });
        // The page itself still does not scroll sideways.
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        // The Metrics toggle keeps its place beside the scrolling row.
        await expect(page.locator("#metrics-toggle")).toBeInViewport({ ratio: 1 });
    });

    test("420 wide: the rail fades only on the sides with hidden tabs, and a scrolled-to tab clears the fade", async ({ page }) => {
        await openEvents(page, NARROW);
        const rail = page.locator("#view-tabs");
        await expect(rail).toHaveAttribute("data-fade-end", "");
        await expect(rail).not.toHaveAttribute("data-fade-start", "");
        await page.getByRole("tab", { name: "Events", exact: true }).focus();
        await page.keyboard.press("End");
        await expect(rail).toHaveAttribute("data-fade-start", "");
        await expect(rail).not.toHaveAttribute("data-fade-end", "");
        // Walking right from the first tab scrolls each cut-off tab in: it must land clear of the fade (16 px), not inside it.
        await page.keyboard.press("Home");
        for (let i = 0; i < 4; i += 1) {
            await page.keyboard.press("ArrowRight");
        }
        const focused = page.locator("#view-tabs [role=tab][aria-selected=true]");
        await expect(focused).toBeFocused();
        await expect(focused).toBeInViewport({ ratio: 1 });
        const gaps = await page.evaluate(() => {
            const rail = document.getElementById("view-tabs")!.getBoundingClientRect();
            const tab = document.querySelector("#view-tabs [role=tab][aria-selected=true]")!.getBoundingClientRect();
            return { left: tab.left - rail.left, right: rail.right - tab.right };
        });
        // 16px fade + 2px focus outline + 1px offset: the ring must clear the fade.
        expect(gaps.right).toBeGreaterThanOrEqual(19);
    });

    test("1440 wide: the tabs and the Metrics toggle share one row", async ({ page }) => {
        await openEvents(page, WIDE);
        const [tabs, toggle, bar] = await Promise.all([box(page, ".tabs"), box(page, "#metrics-toggle"), box(page, ".view-bar")]);
        expect(bar.height).toBeLessThanOrEqual(48);
        expect(toggle.x).toBeGreaterThanOrEqual(tabs.x + tabs.width);
        expect(toggle.y).toBeGreaterThanOrEqual(bar.y);
        expect(toggle.y + toggle.height).toBeLessThanOrEqual(bar.y + bar.height + 0.5);
    });
});

test.describe("Overview and the extra panels below it", () => {
    // #view-overview and #extra-panels are stacked in .split-main, which scrolls
    // them as one column. The Overview has to keep its content height there: when
    // it may shrink, a non-empty #extra-panels takes the room and is drawn over
    // the Overview's own panels (seen with the Memory (X-ray) panel).
    // NARROW is the stacked layout (900px and below), where the page scrolls instead.
    for (const viewport of [WIDE, LAPTOP, { width: 1024, height: 768 }, NARROW]) {
        test(`${viewport.width}x${viewport.height}: the extra panels start below everything in the Overview`, async ({ page }) => {
            await page.setViewportSize(viewport);
            await openFixture(page, "view=overview");
            await expect(page.locator("#extra-panels > *").first()).toBeVisible();
            const m = await page.evaluate(() => {
                const view = document.getElementById("view-overview")!;
                const extraTop = document.getElementById("extra-panels")!.getBoundingClientRect().top;
                const bottoms = [...view.children]
                    .map((el) => el.getBoundingClientRect())
                    .filter((r) => r.height > 0)
                    .map((r) => r.bottom);
                return { extraTop, children: bottoms.length, lowest: Math.max(...bottoms) };
            });
            expect(m.children, "the Overview has drawn panels").toBeGreaterThan(0);
            expect(m.lowest, "bottom of the Overview's lowest panel").toBeLessThanOrEqual(m.extraTop + 0.5);
        });
    }
});

test.describe("shell screenshots", () => {
    for (const viewport of [WIDE, LAPTOP, NARROW]) {
        for (const view of ["overview", "events"] as const) {
            for (const theme of ["dark", "light"] as const) {
                test(`screenshot: ${view} at ${viewport.width}x${viewport.height}, ${theme}`, async ({ page }, testInfo) => {
                    await page.setViewportSize(viewport);
                    await openFixture(page, `view=${view}&theme=${theme}`);
                    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
                    await expect(page.locator(`#view-${view}`)).toBeVisible();
                    await shot(page, testInfo, `layout-shell-${view}-${viewport.width}x${viewport.height}-${theme}`);
                    // The shot is of a drawn view, not of a loading shell.
                    await expect(page.locator(view === "overview" ? "#cards article.card" : "[data-testid=event-row]").first()).toBeVisible();
                });
            }
        }
    }
});
