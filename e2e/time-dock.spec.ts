import { expect, test, type Page } from "@playwright/test";
import { FIXTURE_EVENTS, openFixture, scrubTo, shot } from "./helpers";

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
