import { expect, test } from "@playwright/test";
import { FIXTURE_EVENTS, cursorLine, cursorX, inspectorEventId, openFixture, scrubTo, showView, shot, visibleCount } from "./helpers";

test.describe("timeline", () => {
    test.beforeEach(async ({ page }) => {
        await openFixture(page);
    });

    test("renders tracks, ticks and the replay cursor at the end", async ({ page }, testInfo) => {
        const svg = page.locator("#timeline svg");
        await expect(svg).toHaveAttribute("aria-label", "Event timeline by class");
        expect(await svg.locator("text.track-label").count()).toBeGreaterThan(3);
        expect(await svg.locator("rect.tick").count()).toBeGreaterThan(50);
        await expect(cursorLine(page)).toHaveCount(1);
        await expect(page.locator("#scrubber")).toHaveValue("1000");
        await expect(page.locator("#follow-check")).toBeChecked();
        // Metric cards render from the fixture.
        await expect(page.locator("#cards article.card")).toHaveCount(7);
        await expect(page.locator("#cards")).toContainText(`${FIXTURE_EVENTS} events`);
        await shot(page, testInfo, "timeline-default");
    });

    test("scrubbing moves the cursor and limits visible events", async ({ page }) => {
        const endX = await cursorX(page);
        await scrubTo(page, 500);
        await expect(page.locator("#follow-check")).not.toBeChecked();
        const midX = await cursorX(page);
        expect(midX).toBeLessThan(endX);
        const mid = await visibleCount(page);
        expect(mid).toBeGreaterThan(0);
        expect(mid).toBeLessThan(FIXTURE_EVENTS);
        // Future ticks are dimmed.
        expect(await page.locator("#timeline rect.tick.future").count()).toBeGreaterThan(0);

        await scrubTo(page, 100);
        expect(await cursorX(page)).toBeLessThan(midX);
        expect(await visibleCount(page)).toBeLessThan(mid);

        // Back to the end re-enables follow.
        await scrubTo(page, 1000);
        await expect(page.locator("#follow-check")).toBeChecked();
        expect(await visibleCount(page)).toBe(FIXTURE_EVENTS);
        expect(await cursorX(page)).toBeCloseTo(endX, 0);
    });

    test("clicking the timeline plot seeks there", async ({ page }) => {
        const svg = page.locator("#timeline svg");
        const box = (await svg.boundingBox())!;
        const endX = await cursorX(page);
        // A point about a quarter of the way along the plot, on the first track.
        await svg.click({ position: { x: 84 + (box.width - 92) * 0.25, y: 10 } });
        await expect(page.locator("#follow-check")).not.toBeChecked();
        expect(await cursorX(page)).toBeLessThan(endX);
        expect(await visibleCount(page)).toBeLessThan(FIXTURE_EVENTS);
        const scrub = Number(await page.locator("#scrubber").inputValue());
        expect(scrub).toBeGreaterThan(150);
        expect(scrub).toBeLessThan(350);
    });

    test("Next error jumps to an error event and inspects it", async ({ page }) => {
        await scrubTo(page, 0);
        await page.locator("#next-error-btn").click();
        await expect(page.locator("#inspector .big")).toBeVisible();
        const id = (await inspectorEventId(page).textContent())!.trim();
        await expect(page.locator("#inspector .big")).toHaveText(/\.failed|\.error|retry\.scheduled|recovery\.action|guard\./);
        await showView(page, "Events");
        await expect(page.locator("#table-wrap tr.selected")).toContainText(/\.failed|\.error|retry\.scheduled|recovery\.action|guard\./);
        expect(id.length).toBeGreaterThan(0);
        expect(await visibleCount(page)).toBeLessThan(FIXTURE_EVENTS);
    });

    test("Previous error steps back through the errors", async ({ page }) => {
        await page.locator("#next-error-btn").click(); // at the end: nothing later
        await expect(page.locator("#warnings")).toContainText("No later error event.");
        await page.locator("#prev-error-btn").click();
        const last = (await inspectorEventId(page).textContent())!.trim();
        await expect(page.locator("#inspector .big")).toHaveText(/\.failed|\.error|retry\.scheduled|recovery\.action|guard\./);
        await expect(page.locator("#warnings")).not.toContainText("No later error event.");
        await page.locator("#prev-error-btn").click();
        await expect(inspectorEventId(page)).not.toHaveText(last);
        await page.locator("#next-error-btn").click();
        await expect(inspectorEventId(page)).toHaveText(last);
    });

    test("Next match jumps strictly after the cursor using the active Events filter and reports exhaustion", async ({ page }) => {
        await showView(page, "Events");
        await page.locator("#filter-class").selectOption("error");
        await scrubTo(page, 0);
        await page.locator("#next-match-btn").click();
        await expect(page.locator("#inspector .big")).toBeVisible();
        const firstId = (await inspectorEventId(page).textContent())!.trim();
        await expect(page.locator("#inspector .big")).toHaveText(/\.failed|\.error|retry\.scheduled|recovery\.action|guard\./);
        await page.locator("#scrubber").evaluate((el) => {
            (el as HTMLInputElement).value = "1000";
            el.dispatchEvent(new Event("input", { bubbles: true }));
        });
        const atEndCount = await visibleCount(page);
        await page.locator("#next-match-btn").click();
        await expect(page.locator("#warnings")).toContainText("No later matching event.");
        expect(await visibleCount(page)).toBe(atEndCount);
        expect(firstId.length).toBeGreaterThan(0);
    });

    test("legend and text alternative describe the timeline", async ({ page }) => {
        const legend = page.locator("#timeline-legend");
        await expect(legend).toBeVisible();
        for (const label of ["request", "inference", "error", "request span", "failed request", "selected", "evidence", "cursor"]) {
            await expect(legend.getByText(label, { exact: true })).toBeVisible();
        }
        const summary = page.locator("#timeline-summary");
        await expect(summary).toContainText(`${FIXTURE_EVENTS} events`);
        await expect(summary).toContainText("By class:");
        await expect(page.locator("#timeline svg")).toHaveAttribute("aria-describedby", "timeline-summary");
    });

    test("the timeline steps through events with the keyboard", async ({ page }) => {
        const timeline = page.locator("#timeline");
        await timeline.focus();
        await page.keyboard.press("Home");
        await expect(page.locator("#inspector dl.kv dt", { hasText: /^sequence$/ }).locator("xpath=following-sibling::dd[1]")).toHaveText("0");
        await expect(page.locator("#timeline-summary")).toContainText("Selected: session.started");
        const first = (await inspectorEventId(page).textContent())!.trim();
        await page.keyboard.press("ArrowRight");
        await expect(inspectorEventId(page)).not.toHaveText(first);
        await page.keyboard.press("ArrowLeft");
        await expect(inspectorEventId(page)).toHaveText(first);
        await page.keyboard.press("End");
        await expect(page.locator("#follow-check")).toBeChecked();
        expect(await visibleCount(page)).toBe(FIXTURE_EVENTS);
    });
});
