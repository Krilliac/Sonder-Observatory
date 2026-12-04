import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { FIXTURE_EVENTS, openFixture, scrubTo, shot, visibleCount } from "./helpers";

/**
 * Time dock (UX redesign slice 4, P2): the transport and the scrubber are on
 * every view, and the nine timeline tracks are one click away on every view
 * with a cursor. Every test gets a fresh context, so nothing is stored unless
 * the test stores it.
 */
const WIDE = { width: 1440, height: 1000 };
const SHORT = { width: 1440, height: 700 };

const TABS = [
    { id: "overview", name: "Overview" },
    { id: "events", name: "Events" },
    { id: "3d", name: "3D Inference" },
    { id: "xray3d", name: "3D Memory" },
    { id: "diagnostics", name: "Diagnostics" },
    { id: "agents", name: "Agents" },
    { id: "compare", name: "Compare" },
] as const;

const DOCK_KEY = "sonder-observatory.dock";

function storedDock(page: Page): Promise<string | null> {
    return page.evaluate((key) => window.localStorage.getItem(key), DOCK_KEY);
}

test.describe("time dock", () => {
    for (const tab of TABS) {
        test(`${tab.name}: the dock, Play and the scrubber are on screen`, async ({ page }) => {
            await page.setViewportSize(WIDE);
            await openFixture(page, `view=${tab.id}`);
            await expect(page.getByRole("tab", { name: tab.name, exact: true })).toHaveAttribute("aria-selected", "true");
            await expect(page.locator("#analysis")).toHaveAttribute("data-view", tab.id);
            for (const selector of ["#time-dock", "#play-btn", "#scrubber"]) {
                await expect(page.locator(selector), `${selector} on ${tab.name}`).toBeVisible();
                await expect(page.locator(selector), `${selector} on ${tab.name}`).toBeInViewport({ ratio: 1 });
            }
            // The dock is one landmark holding the transport, the scrubber and the tracks.
            await expect(page.getByRole("region", { name: "Replay and timeline" })).toHaveAttribute("id", "time-dock");
            await expect(page.locator("#time-dock > #replay-bar .dock-status #dock-size-btn")).toHaveCount(1);
            await expect(page.locator("#time-dock > .dock-scrub > #scrubber")).toHaveCount(1);
            await expect(page.locator("#time-dock > #timeline-panel #timeline")).toHaveCount(1);
            await expect(page.locator("#view-overview #timeline")).toHaveCount(0);
        });
    }

    test("Overview at 1440x1000, nothing stored: the tracks are open and wholly on screen", async ({ page }, testInfo) => {
        await page.setViewportSize(WIDE);
        await openFixture(page);
        expect(await storedDock(page)).toBeNull();
        await expect(page.locator("#time-dock")).toHaveAttribute("data-size", "tracks");
        await expect(page.locator("#dock-size-btn")).toHaveAttribute("aria-expanded", "true");
        await expect(page.locator("#timeline-panel")).toBeVisible();
        await expect(page.locator("#timeline svg")).toBeVisible();
        await expect(page.locator("#timeline")).toBeInViewport({ ratio: 1 });
        expect(await page.locator("#timeline rect.tick").count()).toBeGreaterThan(50);
        await shot(page, testInfo, "time-dock-overview-tracks-1440");
    });

    test("Overview at 1440x700, nothing stored: the dock is the strip and the tracks are hidden", async ({ page }) => {
        await page.setViewportSize(SHORT);
        await openFixture(page);
        await expect(page.locator("#time-dock")).toHaveAttribute("data-size", "strip");
        await expect(page.locator("#dock-size-btn")).toHaveAttribute("aria-expanded", "false");
        await expect(page.locator("#timeline-panel")).toBeHidden();
        await expect(page.locator("#timeline")).toBeHidden();
        // The cards are still drawn: only the tracks follow the dock size.
        await expect(page.locator("#cards article.card")).toHaveCount(7);
    });

    test("Events starts as the strip; Timeline opens the tracks, the choice survives a reload and leaves Overview alone", async ({ page }, testInfo) => {
        await page.setViewportSize(WIDE);
        await openFixture(page, "view=events");
        const dock = page.locator("#time-dock");
        const button = page.locator("#dock-size-btn");
        await expect(dock).toHaveAttribute("data-size", "strip");
        await expect(button).toHaveText("Timeline");
        await expect(button).toBeEnabled();
        await expect(button).toHaveAttribute("aria-expanded", "false");
        await expect(button).toHaveAttribute("aria-controls", "timeline-panel");
        await expect(page.locator("#timeline-panel")).toBeHidden();
        await shot(page, testInfo, "time-dock-events-strip-1440");

        await button.click();
        await expect(button).toHaveAttribute("aria-expanded", "true");
        await expect(dock).toHaveAttribute("data-size", "tracks");
        await expect(page.locator("#timeline svg")).toBeVisible();
        expect(await page.locator("#timeline rect.tick").count()).toBeGreaterThan(50);
        // Still on Events, with the table under the dock.
        await expect(page.getByRole("tab", { name: "Events", exact: true })).toHaveAttribute("aria-selected", "true");
        await expect(page.locator("#table-wrap")).toBeVisible();
        expect(JSON.parse((await storedDock(page)) ?? "null")).toEqual({ overview: null, other: "tracks" });

        await openFixture(page, "view=events");
        await expect(dock).toHaveAttribute("data-size", "tracks");
        await expect(button).toHaveAttribute("aria-expanded", "true");
        await expect(page.locator("#timeline svg")).toBeVisible();
        // The same group: Diagnostics opens with the tracks too.
        await page.getByRole("tab", { name: "Diagnostics", exact: true }).click();
        await expect(dock).toHaveAttribute("data-size", "tracks");

        // Overview keeps its own default: at 1440x700 that is the strip, although Events stored the tracks.
        await page.setViewportSize(SHORT);
        await openFixture(page);
        await expect(dock).toHaveAttribute("data-size", "strip");
        await expect(page.locator("#timeline-panel")).toBeHidden();
        await page.getByRole("tab", { name: "Events", exact: true }).click();
        await expect(dock).toHaveAttribute("data-size", "tracks");

        // Closing the tracks on Events does not close them on Overview at 1440x1000.
        await page.setViewportSize(WIDE);
        await button.click();
        await expect(dock).toHaveAttribute("data-size", "strip");
        await expect(page.locator("#timeline-panel")).toBeHidden();
        expect(JSON.parse((await storedDock(page)) ?? "null")).toEqual({ overview: null, other: "strip" });
        await page.getByRole("tab", { name: "Overview", exact: true }).click();
        await expect(dock).toHaveAttribute("data-size", "tracks");
        await expect(page.locator("#timeline svg")).toBeVisible();
    });

    test("Overview's own choice is stored for Overview only", async ({ page }) => {
        await page.setViewportSize(WIDE);
        await openFixture(page);
        const dock = page.locator("#time-dock");
        await expect(dock).toHaveAttribute("data-size", "tracks");
        await page.locator("#dock-size-btn").click();
        await expect(dock).toHaveAttribute("data-size", "strip");
        await expect(page.locator("#timeline-panel")).toBeHidden();
        expect(JSON.parse((await storedDock(page)) ?? "null")).toEqual({ overview: "strip", other: null });
        await openFixture(page);
        await expect(dock).toHaveAttribute("data-size", "strip");
        await page.getByRole("tab", { name: "Events", exact: true }).click();
        await expect(dock).toHaveAttribute("data-size", "strip");
    });

    test("Diagnostics: a finding's evidence shows on the tracks without leaving the tab", async ({ page }, testInfo) => {
        await page.setViewportSize(WIDE);
        await openFixture(page, "view=diagnostics");
        const tab = page.getByRole("tab", { name: "Diagnostics", exact: true });
        const finding = page.locator("#view-diagnostics .diag-finding").first();
        await finding.click();
        await expect(finding).toHaveAttribute("aria-current", "true");
        await expect(page.locator("#timeline-panel")).toBeHidden();

        await page.locator("#dock-size-btn").click();
        await expect(page.locator("#time-dock")).toHaveAttribute("data-size", "tracks");
        await expect(page.locator("#timeline svg")).toBeVisible();
        expect(await page.locator("#timeline rect.tick.evidence").count()).toBeGreaterThan(0);
        await expect(tab).toHaveAttribute("aria-selected", "true");
        await expect(page.locator("#view-diagnostics")).toBeVisible();
        await expect(finding).toHaveAttribute("aria-current", "true");
        await shot(page, testInfo, "time-dock-diagnostics-evidence-1440");

        // Clearing the finding clears the marks in place.
        await finding.focus();
        await page.keyboard.press("Escape");
        await expect(page.locator("#timeline rect.tick.evidence")).toHaveCount(0);
    });

    test("the scrubber says where the cursor is, and says it again after a seek", async ({ page }) => {
        await page.setViewportSize(WIDE);
        await openFixture(page, "view=events");
        const scrubber = page.locator("#scrubber");
        const pattern = new RegExp(` s of .* s, \\d+ of ${FIXTURE_EVENTS} events$`);
        await expect(scrubber).toHaveAttribute("aria-valuetext", pattern);
        const atEnd = (await scrubber.getAttribute("aria-valuetext"))!;
        expect(atEnd).toMatch(new RegExp(`, ${FIXTURE_EVENTS} of ${FIXTURE_EVENTS} events$`));

        await scrubTo(page, 500);
        await expect(scrubber).not.toHaveAttribute("aria-valuetext", atEnd);
        await expect(scrubber).toHaveAttribute("aria-valuetext", pattern);
        const mid = (await scrubber.getAttribute("aria-valuetext"))!;
        const seen = Number(/, (\d+) of \d+ events$/.exec(mid)![1]);
        expect(seen).toBeGreaterThan(0);
        expect(seen).toBeLessThan(FIXTURE_EVENTS);
        // The same two numbers as the visible cursor label.
        await expect(page.locator("#cursor-label")).toContainText(`${seen}/${FIXTURE_EVENTS} events`);
    });

    test("Compare: Timeline is disabled and says why; the scrubber still works", async ({ page }) => {
        await page.setViewportSize(WIDE);
        await openFixture(page, "view=compare");
        const button = page.locator("#dock-size-btn");
        await expect(button).toBeDisabled();
        await expect(button).toHaveAttribute("aria-expanded", "false");
        await expect(button).toHaveAttribute("title", /Compare reads whole recordings/);
        await expect(page.locator("#time-dock")).toHaveAttribute("data-size", "strip");
        await expect(page.locator("#timeline-panel")).toBeHidden();

        await expect(page.locator("#follow-check")).toBeChecked();
        await scrubTo(page, 500);
        await expect(page.locator("#scrubber")).toHaveValue("500");
        await expect(page.locator("#follow-check")).not.toBeChecked();
        await expect(page.locator("#cursor-label")).not.toContainText(`${FIXTURE_EVENTS}/${FIXTURE_EVENTS} events`);

        // Leaving Compare gives the button back.
        await page.getByRole("tab", { name: "Events", exact: true }).click();
        await expect(button).toBeEnabled();
        await expect(button).not.toHaveAttribute("title", /Compare/);
    });

    test("a stored tracks choice does not open the tracks on Compare", async ({ page }) => {
        await page.setViewportSize(WIDE);
        await openFixture(page, "view=events");
        await page.locator("#dock-size-btn").click();
        await expect(page.locator("#time-dock")).toHaveAttribute("data-size", "tracks");
        await page.getByRole("tab", { name: "Compare", exact: true }).click();
        await expect(page.locator("#time-dock")).toHaveAttribute("data-size", "strip");
        await expect(page.locator("#timeline-panel")).toBeHidden();
        await expect(page.locator("#dock-size-btn")).toBeDisabled();
        expect(JSON.parse((await storedDock(page)) ?? "null")).toEqual({ overview: null, other: "tracks" });
    });

    test("420 wide: the transport wraps inside the dock and nothing leaves the page sideways", async ({ page }, testInfo) => {
        await page.setViewportSize({ width: 420, height: 800 });
        await openFixture(page, "view=events");
        await expect(page.locator("#time-dock")).toHaveAttribute("data-size", "strip");
        const dock = (await page.locator("#time-dock").boundingBox())!;
        for (const selector of ["#play-btn", "#speed-select", "#prev-error-btn", "#next-error-btn", "#follow-check", "#mode-chip", "#cursor-label", "#dock-size-btn", "#scrubber"]) {
            const b = await page.locator(selector).boundingBox();
            expect(b, `${selector} has no box`).not.toBeNull();
            expect(b!.x, `${selector} left edge`).toBeGreaterThanOrEqual(dock.x - 0.5);
            expect(b!.x + b!.width, `${selector} right edge`).toBeLessThanOrEqual(dock.x + dock.width + 0.5);
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        // The tracks open here too, and still do not widen the page.
        await page.locator("#dock-size-btn").click();
        await expect(page.locator("#timeline svg")).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        await shot(page, testInfo, "time-dock-events-tracks-420");
    });
});

/**
 * Whole-session strip (UX redesign slice 6, P2): the session's shape, its
 * errors, the selection and the evidence are drawn under the scrubber on
 * every view. The canvas is decorative; what it drew is read from its data
 * attributes and its pixels.
 */
function stripNumber(page: Page, name: "columns" | "errorColumns"): Promise<number> {
    return page.locator("#time-strip").evaluate((el, key) => Number((el as HTMLCanvasElement).dataset[key] ?? "NaN"), name);
}

function stripPixels(page: Page): Promise<string> {
    return page.locator("#time-strip").evaluate((el) => (el as HTMLCanvasElement).toDataURL());
}

/** A recording with no error-class event: `count` request starts, 1 ms apart. */
function quietRecording(count: number): Buffer {
    const lines: string[] = [];
    for (let i = 0; i < count; i += 1) {
        lines.push(
            JSON.stringify({
                schema: "sonder.observatory.event/1",
                event_id: `strip_quiet_evt_${String(i).padStart(4, "0")}`,
                sequence: i,
                event_type: "request.started",
                wall_time: "2026-11-28T00:00:00.000Z",
                mono_ns: 1_000_000 * (i + 1),
                session_id: "strip_quiet_session",
                request_id: `strip_quiet_req_${String(i).padStart(4, "0")}`,
                producer: { name: "strip-quiet-synthetic", version: "1", node_id: "synthetic-node", synthetic: true },
                attributes: {},
            }),
        );
    }
    return Buffer.from(`${lines.join("\n")}\n`);
}

/** The dock alone, attached to the report and written beside the full-page shots. */
async function dockShot(page: Page, testInfo: TestInfo, name: string): Promise<void> {
    const dir = process.env.E2E_SHOTS_DIR ?? path.join(process.cwd(), "test-results", "shots");
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${name}.png`);
    await page.locator("#time-dock").screenshot({ path: file, animations: "disabled" });
    await testInfo.attach(name, { path: file, contentType: "image/png" });
}

test.describe("whole-session strip", () => {
    test("Events: the strip is drawn under the scrubber, with the fixture's errors on it", async ({ page }) => {
        await page.setViewportSize(WIDE);
        await openFixture(page, "view=events");
        const strip = page.locator("#time-strip");
        await expect(strip).toBeVisible();
        await expect(strip).toHaveAttribute("aria-hidden", "true");
        await expect(page.locator("#time-dock > .dock-scrub > #time-strip")).toHaveCount(1);
        // Under the range in paint order: the canvas comes first, and the range covers the row.
        expect(await page.locator(".dock-scrub").evaluate((el) => Array.from(el.children, (c) => c.id))).toEqual(["time-strip", "scrubber"]);
        const box = (await strip.boundingBox())!;
        const row = (await page.locator(".dock-scrub").boundingBox())!;
        const range = (await page.locator("#scrubber").boundingBox())!;
        expect(box.width).toBeGreaterThanOrEqual(300);
        expect(box.height).toBeGreaterThanOrEqual(24);
        expect(box.height).toBeLessThanOrEqual(28);
        expect(range.width).toBeCloseTo(row.width, 0);
        // Half a thumb (2 px) inside the range on each side, so a column lines up with the thumb.
        expect(box.x - range.x).toBeCloseTo(2, 0);
        expect(range.x + range.width - (box.x + box.width)).toBeCloseTo(2, 0);

        const columns = await stripNumber(page, "columns");
        const errorColumns = await stripNumber(page, "errorColumns");
        expect(columns).toBeGreaterThan(0);
        expect(columns).toBeLessThanOrEqual(Math.ceil(box.width));
        expect(errorColumns).toBeGreaterThan(0);
        expect(errorColumns).toBeLessThanOrEqual(columns);
        // The bitmap is the row's size, not the 300x150 default: something sized and drew it.
        const bitmap = await strip.evaluate((el) => ({
            w: (el as HTMLCanvasElement).width,
            h: (el as HTMLCanvasElement).height,
            cssW: el.clientWidth,
            cssH: el.clientHeight,
            dpr: window.devicePixelRatio,
        }));
        expect(bitmap.w).toBe(Math.round(bitmap.cssW * bitmap.dpr));
        expect(bitmap.h).toBe(Math.round(bitmap.cssH * bitmap.dpr));
    });

    test("a recording with no error events has no error column", async ({ page }) => {
        await page.setViewportSize(WIDE);
        await openFixture(page, "view=events");
        expect(await stripNumber(page, "errorColumns")).toBeGreaterThan(0);
        const before = await stripPixels(page);

        await page.locator("#file-input").setInputFiles({ name: "strip-quiet.ndjson", mimeType: "application/x-ndjson", buffer: quietRecording(40) });
        await expect(page.locator("#source-badge")).toContainText("strip-quiet.ndjson");
        await expect(page.locator("#cursor-label")).toContainText("40/40 events");
        await expect.poll(() => stripNumber(page, "errorColumns")).toBe(0);
        const columns = await stripNumber(page, "columns");
        expect(columns).toBeGreaterThan(0);
        expect(columns).toBeLessThanOrEqual(40);
        expect(await stripPixels(page)).not.toBe(before);
    });

    test("a press on the row seeks: 25% of the width leaves Follow latest off and part of the session visible", async ({ page }) => {
        await page.setViewportSize(WIDE);
        await openFixture(page, "view=events");
        await expect(page.locator("#follow-check")).toBeChecked();
        const before = await stripPixels(page);
        const row = (await page.locator(".dock-scrub").boundingBox())!;
        await page.mouse.click(row.x + row.width * 0.25, row.y + row.height / 2);
        await expect(page.locator("#follow-check")).not.toBeChecked();
        const value = Number(await page.locator("#scrubber").inputValue());
        expect(value).toBeGreaterThan(200);
        expect(value).toBeLessThan(300);
        const seen = await visibleCount(page);
        expect(seen).toBeGreaterThanOrEqual(1);
        expect(seen).toBeLessThanOrEqual(FIXTURE_EVENTS - 1);
        // The thumb is the cursor: a seek moves it and repaints nothing.
        expect(await stripPixels(page)).toBe(before);
        // scrubTo still drives the range.
        await scrubTo(page, 750);
        await expect(page.locator("#scrubber")).toHaveValue("750");
        expect(await visibleCount(page)).toBeGreaterThan(seen);
        expect(await stripPixels(page)).toBe(before);
    });

    test("Diagnostics: selecting a finding marks its evidence on the strip, and clearing it takes the evidence off", async ({ page }, testInfo) => {
        await page.setViewportSize(WIDE);
        await openFixture(page, "view=diagnostics");
        await expect(page.locator("#time-dock")).toHaveAttribute("data-size", "strip");
        await expect(page.locator("#time-strip")).toBeVisible();
        const before = await stripPixels(page);
        const finding = page.locator("#view-diagnostics .diag-finding").first();
        await finding.click();
        await expect(finding).toHaveAttribute("aria-current", "true");
        await expect.poll(() => stripPixels(page)).not.toBe(before);
        await expect(page.locator("#timeline-panel")).toBeHidden();
        const marked = await stripPixels(page);
        await dockShot(page, testInfo, "time-strip-diagnostics-evidence-dark");

        // Clearing the finding takes its evidence marks off. Its first evidence event stays selected
        // (diagnostics/controller.ts), so the strip keeps that one bar and is not back to the first image.
        await finding.focus();
        await page.keyboard.press("Escape");
        await expect.poll(() => stripPixels(page)).not.toBe(marked);
        expect(await stripPixels(page)).not.toBe(before);
    });

    test("Events: selecting an event draws it on the strip", async ({ page }) => {
        await page.setViewportSize(WIDE);
        await openFixture(page, "view=events");
        const before = await stripPixels(page);
        await page.locator("#table-wrap [data-testid=event-row]").first().click();
        await expect.poll(() => stripPixels(page)).not.toBe(before);
    });

    for (const tab of TABS) {
        test(`${tab.name}: the strip is on screen`, async ({ page }) => {
            await page.setViewportSize(WIDE);
            await openFixture(page, `view=${tab.id}`);
            await expect(page.locator("#analysis")).toHaveAttribute("data-view", tab.id);
            const strip = page.locator("#time-strip");
            await expect(strip).toBeVisible();
            await expect(strip).toBeInViewport({ ratio: 1 });
            expect((await strip.boundingBox())!.width).toBeGreaterThanOrEqual(300);
            await expect.poll(() => stripNumber(page, "columns")).toBeGreaterThan(0);
            expect(await stripNumber(page, "errorColumns")).toBeGreaterThan(0);
        });
    }

    test("the strip follows the theme and the dock's width", async ({ page }) => {
        await page.setViewportSize(WIDE);
        await openFixture(page, "view=events");
        const dark = await stripPixels(page);
        await page.locator("#theme-toggle").click();
        await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
        await expect.poll(() => stripPixels(page)).not.toBe(dark);

        const wide = (await page.locator("#time-strip").boundingBox())!.width;
        await page.locator("#sidebar-toggle").click();
        await expect(page.locator("#sidebar-toggle")).toHaveAttribute("aria-expanded", "false");
        await expect.poll(async () => (await page.locator("#time-strip").boundingBox())!.width).toBeGreaterThan(wide);
        await expect
            .poll(() => page.locator("#time-strip").evaluate((el) => (el as HTMLCanvasElement).width - Math.round(el.clientWidth * window.devicePixelRatio)))
            .toBe(0);
    });

    for (const theme of ["dark", "light"] as const) {
        for (const view of ["events", "overview"] as const) {
            test(`screenshot: the dock on ${view}, ${theme} theme`, async ({ page }, testInfo) => {
                await page.setViewportSize(WIDE);
                await page.emulateMedia({ colorScheme: theme });
                await openFixture(page, `view=${view}`);
                await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
                await expect.poll(() => stripNumber(page, "columns")).toBeGreaterThan(0);
                await dockShot(page, testInfo, `time-strip-${view}-${theme}`);
            });
        }
    }
});
