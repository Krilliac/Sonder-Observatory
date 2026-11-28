import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { startFakeLiveProducer, type FakeLiveProducer } from "../scripts/fake-live-producer.mjs";
import { openFixture, shot } from "./helpers";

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
 * The constants below are the slice 4 column. Row D is the one measure taken on
 * Overview: before slice 4 the top of #timeline was at y=951 of 1000.
 */
const BUDGET = {
    /** A */ splitTopWide: 325,
    /** B */ splitHeightLaptop: 370,
    /** C */ splitTopNarrow: 750,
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
    /** Widths around each tier of the bar: one row (1440, 1360), two rows (1359, 1280, 1024), narrow (420). */
    const WIDTHS = [1440, 1360, 1359, 1280, 1024, 420] as const;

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
