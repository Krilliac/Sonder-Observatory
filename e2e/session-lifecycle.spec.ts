import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { startFakeLiveProducer, type FakeLiveProducer, type FakeLiveProducerOptions } from "../scripts/fake-live-producer.mjs";
import { generateEvents } from "../scripts/gen-large-fixture.mjs";
import { confirmQueryConnects, FIXTURE_EVENTS, openFixture, showView } from "./helpers";

/**
 * Replace confirmation and Close session (UX redesign slice 2, P5): a live
 * session with unsaved events is never replaced or closed without a question,
 * anything else is replaced at once, and Close session returns to Start.
 * Fake producers serve synthetic data (scripts/fake-live-producer.mjs).
 */

const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

/** Distinct, content-free synthetic events (as e2e/recording-replacement.spec.ts). */
function syntheticEvents(name: string, count: number, stepNs: number): Record<string, unknown>[] {
    const base = generateEvents(2, 19).next().value!;
    return Array.from({ length: count }, (_, index) => ({
        ...base,
        event_id: `${name}_${index}`,
        sequence: index,
        mono_ns: 1_000_000_000 + index * stepNs,
        session_id: `synthetic_${name}`,
        attributes: { synthetic: true, text_capture: "none" },
    }));
}

function recording(name: string, count = 20): Buffer {
    return Buffer.from(
        syntheticEvents(name, count, 1_000_000_000)
            .map((e) => JSON.stringify(e))
            .join("\n") + "\n",
    );
}

async function pickFile(page: Page, name: string): Promise<void> {
    await page.locator("#file-input").setInputFiles({ name: `${name}.ndjson`, mimeType: "application/x-ndjson", buffer: recording(name) });
}

async function total(page: Page): Promise<number> {
    return Number(/\/(\d+) events/.exec(await page.locator("#cursor-label").innerText())?.[1] ?? 0);
}

function origin(testInfo: TestInfo): string {
    return new URL(String(testInfo.project.use.baseURL)).origin;
}

/** A producer that streams 120 events over 24 s, so the session is still growing during the test. */
function startStreaming(testInfo: TestInfo, extra: FakeLiveProducerOptions = {}): Promise<FakeLiveProducer> {
    return startFakeLiveProducer({
        role: "runtime",
        events: syntheticEvents("live", 120, 200_000_000),
        corsOrigins: [origin(testInfo)],
        pace: "timeline",
        ...extra,
    });
}

/** Opens the app on `producer` alone and waits for a live session with at least `atLeast` events. */
async function openLive(page: Page, producer: FakeLiveProducer, atLeast: number, query = ""): Promise<void> {
    await page.goto(`./?fixture=0${query}&connect=${encodeURIComponent(producer.urls.base)}`);
    await confirmQueryConnects(page);
    await expect.poll(() => total(page)).toBeGreaterThanOrEqual(atLeast);
    await expect(page.locator("#source-badge")).toHaveText(/^live/);
}

const replaceDialog = (page: Page) => page.getByRole("dialog", { name: "Replace the live session?" });
const closeDialog = (page: Page) => page.getByRole("dialog", { name: "Close the live session?" });

test.describe("session lifecycle", () => {
    const pageErrors = new WeakMap<Page, string[]>();

    test.beforeEach(({ page }) => {
        const errors: string[] = [];
        pageErrors.set(page, errors);
        page.on("pageerror", (error) => errors.push(error.message));
    });

    test.afterEach(({ page }) => {
        expect(pageErrors.get(page) ?? [], "uncaught page errors").toEqual([]);
    });

    test("(a) opening a recording over unsaved live events asks first; Cancel keeps the live session streaming", async ({ page }, testInfo) => {
        const producer = await startStreaming(testInfo);
        try {
            await openLive(page, producer, 3);
            await pickFile(page, "instead");

            const dialog = replaceDialog(page);
            await expect(dialog).toBeVisible();
            await expect(dialog.getByRole("heading", { name: "Replace the live session?" })).toBeVisible();
            await expect(dialog).toContainText(
                /\d+ events? from 1 producer ha(s|ve) not been saved\. Opening another source disconnects it and discards th(at|ose) events?\./,
            );
            await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
            await expect(dialog.getByRole("button", { name: "Save, then replace", exact: true })).toBeVisible();
            await expect(dialog.getByRole("button", { name: "Replace without saving", exact: true })).toBeVisible();
            // Nothing was replaced while the question is open, and the producer keeps streaming.
            await expect(page.locator("#source-badge")).toHaveText(/^live/);
            const whileOpen = await total(page);
            await expect.poll(() => total(page)).toBeGreaterThan(whileOpen);
            // A second request while the question is open is dropped, not stacked.
            await pickFile(page, "second-request");
            await expect(page.locator("dialog[open]")).toHaveCount(1);

            await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
            await expect(page.locator("dialog[open]")).toHaveCount(0);
            await expect(page.locator("#source-badge")).toHaveText(/^live/);
            await expect(page.locator("[data-testid=producer-card]")).toHaveCount(1);
            await expect(page.locator("[data-testid=producer-card] [data-testid=producer-state]")).toHaveText("live");
            const afterCancel = await total(page);
            await expect.poll(() => total(page)).toBeGreaterThan(afterCancel);

            // Escape is Cancel too, and the same file can be asked for again.
            await pickFile(page, "instead");
            await expect(replaceDialog(page)).toBeVisible();
            await page.keyboard.press("Escape");
            await expect(page.locator("dialog[open]")).toHaveCount(0);
            await expect(page.locator("#source-badge")).toHaveText(/^live/);
            await expect(page.locator("[data-testid=producer-card]")).toHaveCount(1);
        } finally {
            await producer.close();
        }
    });

    test("(b) Replace without saving loads the recording and disconnects the producer", async ({ page }, testInfo) => {
        const producer = await startStreaming(testInfo);
        try {
            await openLive(page, producer, 3);
            await pickFile(page, "instead");
            await replaceDialog(page).getByRole("button", { name: "Replace without saving", exact: true }).click();

            await expect(page.locator("#source-badge")).toContainText("recording · instead.ndjson");
            await expect(page.locator("#cursor-label")).toContainText("20/20 events");
            await expect(page.locator("[data-testid=producer-card]")).toHaveCount(0);
            await expect(page.locator("dialog[open]")).toHaveCount(0);
            await expect(page.locator("#warnings .warning")).toHaveCount(0);
        } finally {
            await producer.close();
        }
    });

    test("(c) Close session on the fixture asks nothing and returns to Start", async ({ page }) => {
        await openFixture(page);
        await expect(page.locator("#close-session-btn")).toBeVisible();
        await expect(page.locator("#close-session-btn")).toHaveText("Close session");
        await showView(page, "Events");
        await page.locator("#filter-text").fill("request.completed");
        await page.locator("#filter-class").selectOption("request");
        await page.locator("#table-wrap [data-testid=event-row]").first().click();

        await page.locator("#close-session-btn").click();
        await expect(page.locator("dialog[open]")).toHaveCount(0);
        await expect(page.locator("#onboarding")).toBeVisible();
        await expect(page.locator("#analysis")).toBeHidden();
        await expect(page.locator("#shell")).toHaveAttribute("data-phase", "start");
        await expect(page.locator("#source-badge")).toHaveText("no data");
        await expect(page.locator("#close-session-btn")).toBeHidden();
        await expect(page.locator("#onboarding-title")).toBeFocused();
        await expect(page.locator("#filter-text")).toHaveValue("");
        await expect(page.locator("#filter-class")).toHaveValue("all");
        await expect(page.locator("#save-btn")).toBeDisabled();
        await expect(page.locator("#warnings .warning")).toHaveCount(0);

        // Start is a working state: the demo loads again, unfiltered and with nothing selected.
        await page.locator("#demo-btn").click();
        await expect(page.locator("#shell")).toHaveAttribute("data-phase", "session");
        await expect(page.locator("#cursor-label")).toContainText(`${FIXTURE_EVENTS}/${FIXTURE_EVENTS} events`);
        await expect(page.locator("#close-session-btn")).toBeVisible();
        await expect(page.locator("#table-count")).toContainText(`${FIXTURE_EVENTS} shown`);
        await expect(page.locator("#inspector")).toContainText("Select an event");
    });

    test("(d) Close without saving ends a live session and the producer sees its connection close", async ({ page }, testInfo) => {
        // One stream slot: while the app holds it the producer refuses a second
        // stream (503), so a 200 afterwards means the producer saw the close.
        const producer = await startStreaming(testInfo, { maxConnections: 1 });
        const streamStatus = async (): Promise<number> => {
            const abort = new AbortController();
            try {
                return (await fetch(producer.urls.ndjson, { signal: abort.signal })).status;
            } finally {
                abort.abort();
            }
        };
        try {
            await openLive(page, producer, 3);
            expect(await streamStatus(), "the app holds the only stream slot").toBe(503);

            await page.locator("#close-session-btn").click();
            const dialog = closeDialog(page);
            await expect(dialog).toBeVisible();
            await expect(dialog).toContainText(/from 1 producer ha(s|ve) not been saved\. Closing disconnects it and discards th(at|ose) events?\./);
            await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
            await expect(dialog.getByRole("button", { name: "Save, then close", exact: true })).toBeVisible();
            await dialog.getByRole("button", { name: "Close without saving", exact: true }).click();

            await expect(page.locator("#shell")).toHaveAttribute("data-phase", "start");
            await expect(page.locator("[data-testid=producer-card]")).toHaveCount(0);
            await expect(page.locator("#onboarding")).toBeVisible();
            await expect(page.locator("#source-badge")).toHaveText("no data");
            await expect(page.locator("#close-session-btn")).toBeHidden();
            await expect(page.locator("#onboarding-title")).toBeFocused();
            await expect.poll(streamStatus).toBe(200);
            expect(producer.stats.sent, "the stream was cut short, not drained").toBeLessThan(producer.events.length);
        } finally {
            await producer.close();
        }
    });

    test("(e) a recording over the fixture, and over another recording, replaces at once", async ({ page }) => {
        await openFixture(page);
        await pickFile(page, "first");
        await expect(page.locator("#source-badge")).toContainText("recording · first.ndjson");
        await expect(page.locator("dialog[open]")).toHaveCount(0);

        await pickFile(page, "second");
        await expect(page.locator("#source-badge")).toContainText("recording · second.ndjson");
        await expect(page.locator("dialog[open]")).toHaveCount(0);

        // And back to the demo from a recording.
        await page.locator("#fixture-btn").click();
        await expect(page.locator("#source-badge")).toContainText("fixture");
        await expect(page.locator("dialog[open]")).toHaveCount(0);
    });

    test("(f) a saved live session is replaced without a question", async ({ page }, testInfo) => {
        // Finite and sent in one burst: the total is stable once all 20 arrived.
        const producer = await startFakeLiveProducer({
            role: "runtime",
            events: syntheticEvents("finite", 20, 200_000_000),
            corsOrigins: [origin(testInfo)],
        });
        try {
            await openLive(page, producer, 20);
            await expect(page.locator("#cursor-label")).toContainText("20/20 events");

            const downloadReady = page.waitForEvent("download");
            await page.locator("#save-btn").click();
            const download = await downloadReady;
            expect(download.suggestedFilename()).toMatch(/\.sobs$/);
            await expect(page.locator("#warnings")).toContainText("Exported");

            await pickFile(page, "after-save");
            await expect(page.locator("#source-badge")).toContainText("recording · after-save.ndjson");
            await expect(page.locator("dialog[open]")).toHaveCount(0);
            await expect(page.locator("[data-testid=producer-card]")).toHaveCount(0);
        } finally {
            await producer.close();
        }
    });

    test("(h) Save, then replace writes the recording, then loads the other source", async ({ page }, testInfo) => {
        const producer = await startStreaming(testInfo);
        try {
            await openLive(page, producer, 3);
            await pickFile(page, "instead");
            const downloadReady = page.waitForEvent("download");
            await replaceDialog(page).getByRole("button", { name: "Save, then replace", exact: true }).click();
            const download = await downloadReady;
            expect(download.suggestedFilename()).toMatch(/\.sobs$/);
            await expect(page.locator("#source-badge")).toContainText("recording · instead.ndjson");
            await expect(page.locator("[data-testid=producer-card]")).toHaveCount(0);
            await expect(page.locator("dialog[open]")).toHaveCount(0);
        } finally {
            await producer.close();
        }
    });

    test("(i) events that arrive after a save are unsaved again", async ({ page }, testInfo) => {
        const producer = await startStreaming(testInfo);
        try {
            await openLive(page, producer, 3);
            const downloadReady = page.waitForEvent("download");
            await page.locator("#save-btn").click();
            await downloadReady;
            await expect(page.locator("#warnings")).toContainText("Exported");
            const saved = await total(page);
            await expect.poll(() => total(page)).toBeGreaterThan(saved);

            await pickFile(page, "instead");
            const dialog = replaceDialog(page);
            await expect(dialog).toBeVisible();
            // Only the events since the save are counted, never the whole session.
            const unsaved = Number(/^(\d+) events? from/.exec((await dialog.locator("p").innerText()).trim())?.[1] ?? -1);
            expect(unsaved).toBeGreaterThan(0);
            expect(unsaved).toBeLessThan(await total(page));
            await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
            await expect(page.locator("#source-badge")).toHaveText(/^live/);
        } finally {
            await producer.close();
        }
    });

    for (const theme of ["dark", "light"] as const) {
        test(`(g) the replace dialog passes axe (${theme} theme)`, async ({ page }, testInfo) => {
            const producer = await startStreaming(testInfo);
            try {
                await openLive(page, producer, 3, `&theme=${theme}`);
                await pickFile(page, "instead");
                await expect(replaceDialog(page)).toBeVisible();
                const results = await new AxeBuilder({ page }).withTags(TAGS).analyze();
                const summary = results.violations.map((v) => ({
                    id: v.id,
                    impact: v.impact,
                    help: v.help,
                    targets: v.nodes.map((n) => n.target.join(" ")),
                }));
                await testInfo.attach(`axe-replace-dialog-${theme}.json`, { body: JSON.stringify(summary, null, 2), contentType: "application/json" });
                expect(summary, `axe violations with the replace dialog open (${theme})`).toEqual([]);
                // The scan ran against the dialog, not a page without it.
                expect(results.passes.some((p) => p.nodes.some((n) => /replace-confirm|discard-live/.test(n.target.join(" "))))).toBe(true);
            } finally {
                await producer.close();
            }
        });
    }
});
