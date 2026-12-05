import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, type Locator, type Page, type TestInfo } from "@playwright/test";

/** Number of events in fixtures/synthetic-session.ndjson (scripts/generate-fixture.mjs). */
export const FIXTURE_EVENTS = 575;

/** Loads the app with the bundled synthetic fixture and waits until it is rendered. */
export async function openFixture(page: Page, query = ""): Promise<void> {
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));
    await page.goto(`./${query ? `?${query}` : ""}`);
    await expect(page.locator("#source-badge")).toContainText("fixture");
    await expect(page.locator("#synthetic-badge")).toBeVisible();
    await expect(page.locator("#cursor-label")).toContainText(`${FIXTURE_EVENTS}/${FIXTURE_EVENTS} events`);
    expect(errors, "uncaught page errors during load").toEqual([]);
}

/** Clicks a view tab (Overview, Events, Diagnostics, Agents) and waits for its panel. */
export async function showView(page: Page, name: "Overview" | "Events" | "Diagnostics" | "Agents"): Promise<void> {
    const tab = page.getByRole("tab", { name, exact: true });
    await tab.click();
    await expect(tab).toHaveAttribute("aria-selected", "true");
    await expect(page.locator(`#view-${name.toLowerCase()}`)).toBeVisible();
}

/** "12/575 events" -> 12 */
export async function visibleCount(page: Page): Promise<number> {
    const text = (await page.locator("#cursor-label").textContent()) ?? "";
    const m = /(\d+)\/(\d+) events/.exec(text);
    if (!m) {
        throw new Error(`unexpected cursor label: ${text}`);
    }
    return Number(m[1]);
}

export function cursorLine(page: Page): Locator {
    return page.locator("#timeline svg line.cursor-line");
}

export async function cursorX(page: Page): Promise<number> {
    return Number(await cursorLine(page).getAttribute("x1"));
}

/** Sets the replay scrubber (0..1000) and fires its input event. */
export async function scrubTo(page: Page, value: number): Promise<void> {
    await page.locator("#scrubber").fill(String(value));
}

/** Confirms the F1 query-connect banner when non-allowlisted ?connect= URLs are requested. */
export async function confirmQueryConnects(page: Page): Promise<void> {
    const btn = page.locator("#confirm-connect-btn");
    await expect(btn).toBeVisible();
    await btn.click();
    await expect(page.locator("#connect-confirm")).toBeHidden();
}

/** Confirms the F1 query-connect banner if present (for configurable ports that may or may not be allowlisted). */
export async function confirmQueryConnectsIfPrompted(page: Page): Promise<void> {
    const btn = page.locator("#confirm-connect-btn");
    if (await btn.isVisible()) {
        await btn.click();
        await expect(page.locator("#connect-confirm")).toBeHidden();
    }
}

/**
 * Answers the "Replace the live session?" dialog with "Replace without saving"
 * if it is open. The dialog opens synchronously with the replace request, so
 * call this right after the step that asks for another source.
 */
export async function discardLiveIfAsked(page: Page): Promise<void> {
    const discard = page.getByRole("dialog", { name: "Replace the live session?" }).getByRole("button", { name: "Replace without saving", exact: true });
    if (await discard.isVisible()) {
        await discard.click();
    }
}

/** Inspector's event_id row value. */
export function inspectorEventId(page: Page): Locator {
    return page.locator("#inspector dl.kv dt", { hasText: /^event_id$/ }).locator("xpath=following-sibling::dd[1]");
}

/**
 * Full-page screenshot attached to the test report. Also written to
 * $E2E_SHOTS_DIR (default test-results/shots) so CI can upload it as an artifact.
 */
export async function shot(page: Page, testInfo: TestInfo, name: string): Promise<string> {
    const dir = process.env.E2E_SHOTS_DIR ?? path.join(process.cwd(), "test-results", "shots");
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${name}.png`);
    await page.screenshot({ path: file, fullPage: true, animations: "disabled" });
    await testInfo.attach(name, { path: file, contentType: "image/png" });
    return file;
}

/**
 * A font far wider than the system UI fonts of Windows and macOS, on every text of the page from before the first
 * layout: a monospace face (Consolas on Windows, DejaVu Sans Mono on Linux) is as wide as DejaVu Sans, the face a
 * Linux machine without Inter or Segoe UI falls back to, or wider. With it every OS lays the row out as such a
 * Linux machine does, and the fit tests check the rule and not the fonts of the machine they run on.
 */
export async function wideFont(page: Page): Promise<void> {
    await page.addInitScript(() => {
        const style = document.createElement("style");
        style.textContent = `*, *::before, *::after { font-family: "DejaVu Sans Mono", monospace !important; }`;
        // An init script runs before the document has its <html>: the style goes in as soon as it does.
        const add = (): void => void document.documentElement.append(style);
        if (document.documentElement) {
            add();
        } else {
            new MutationObserver((_, observer) => {
                if (document.documentElement) {
                    observer.disconnect();
                    add();
                }
            }).observe(document, { childList: true });
        }
    });
}
