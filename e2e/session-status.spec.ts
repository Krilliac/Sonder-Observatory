import { expect, test, type Page } from "@playwright/test";
import { startFakeLiveProducer, type FakeLiveProducer } from "../scripts/fake-live-producer.mjs";
import { generateEvents } from "../scripts/gen-large-fixture.mjs";
import { confirmQueryConnects, openFixture } from "./helpers";

/**
 * One status and session phases (UX redesign slice 1, P3 and P4): the
 * connection chip, the source badge and the live status are worded by one
 * function and cannot contradict each other, and a connection that never
 * delivered an event leaves onboarding on screen instead of an empty
 * dashboard. Fake producers serve synthetic data (scripts/fake-live-producer.mjs).
 */

const TOKEN = "e2e-session-status-token-7Hq2";

async function connectWithoutToken(page: Page, producer: FakeLiveProducer): Promise<void> {
    await page.goto("./?fixture=0");
    await expect(page.locator("#onboarding")).toBeVisible();
    await page.locator("#ws-url").fill(producer.urls.base);
    await page.locator("#connect-btn").click();
    await expect(page.locator("[data-testid=producer-card] [data-testid=producer-state]")).toHaveText("failed");
}

test.describe("session status and phases", () => {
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

    test("(a) a failed connect keeps onboarding on screen and every readout says failed", async ({ page }) => {
        await connectWithoutToken(page, guarded);

        await expect(page.locator("#onboarding")).toBeVisible();
        await expect(page.locator("#analysis")).toBeHidden();
        await expect(page.locator("#shell")).toHaveAttribute("data-phase", "waiting");
        await expect(page.locator("#conn-chip")).toHaveText("Connection failed");
        await expect(page.locator("#source-badge")).toHaveText("no data");
        await expect(page.locator("#live-status")).toHaveText("live: 1 failed");
        await expect(page.locator("#onboarding-status")).toBeVisible();
        await expect(page.locator("#onboarding-status")).toContainText("1 connection failed");

        await page.locator("#onboarding-status").getByRole("button", { name: "Show in Sources" }).click();
        await expect(page.locator("#ws-url")).toBeFocused();
    });

    test("(b) one live and one failing producer read as partly connected", async ({ page }) => {
        await page.goto(`./?fixture=0&connect=${encodeURIComponent(live.urls.base)}&connect=${encodeURIComponent(guarded.urls.base)}`);
        await confirmQueryConnects(page);
        const states = page.locator("[data-testid=producer-card] [data-testid=producer-state]");
        await expect(states.filter({ hasText: "live" })).toHaveCount(1);
        await expect(states.filter({ hasText: "failed" })).toHaveCount(1);

        await expect(page.locator("#conn-chip")).toHaveText("Connected · 1 of 2 producers");
        await expect(page.locator("#conn-chip")).toHaveAttribute("data-tone", "warn");
        await expect(page.locator("#source-badge")).toContainText("live · 2 producers");
        await expect(page.locator("#live-status")).toHaveText("live: 1 live · 1 failed");
        await expect(page.locator("#shell")).toHaveAttribute("data-phase", "session");
        await expect(page.locator("#analysis")).toBeVisible();
        await expect(page.locator("#onboarding")).toBeHidden();
    });

    test("(c) the fixture is a session that is offline", async ({ page }) => {
        await openFixture(page);
        await expect(page.locator("#shell")).toHaveAttribute("data-phase", "session");
        await expect(page.locator("#conn-chip")).toHaveText("Offline · recording");
        await expect(page.locator("#live-status")).toHaveText("live: not connected");
        await expect(page.locator("#analysis")).toBeVisible();
        await expect(page.locator("#onboarding")).toBeHidden();
        await expect(page.locator("#main-loading")).toBeHidden();
    });

    test("(d) removing the failed card returns to the start phase", async ({ page }) => {
        await connectWithoutToken(page, guarded);
        await expect(page.locator("#shell")).toHaveAttribute("data-phase", "waiting");
        await expect(page.locator("#onboarding-status")).toBeVisible();

        await page.locator("[data-testid=producer-card]").getByRole("button", { name: /^Remove/ }).click();
        await expect(page.locator("[data-testid=producer-card]")).toHaveCount(0);
        await expect(page.locator("#shell")).toHaveAttribute("data-phase", "start");
        await expect(page.locator("#onboarding-status")).toBeHidden();
        await expect(page.locator("#onboarding")).toBeVisible();
        await expect(page.locator("#source-badge")).toHaveText("no data");
        await expect(page.locator("#conn-chip")).toHaveText("");
    });

    test("(e) the Save label and width stay fixed while a live session streams", async ({ page }, testInfo) => {
        // 120 distinct, content-free synthetic events over 24 s (as e2e/session-lifecycle.spec.ts), so the session grows during the test.
        const base = generateEvents(2, 19).next().value!;
        const events = Array.from({ length: 120 }, (_, index) => ({
            ...base,
            event_id: `save_label_${index}`,
            sequence: index,
            mono_ns: 1_000_000_000 + index * 200_000_000,
            session_id: "synthetic_save_label",
            attributes: { synthetic: true, text_capture: "none" },
        }));
        const streaming = await startFakeLiveProducer({
            role: "runtime",
            events,
            corsOrigins: [new URL(String(testInfo.project.use.baseURL)).origin],
            pace: "timeline",
        });
        try {
            await page.goto(`./?fixture=0&connect=${encodeURIComponent(streaming.urls.base)}`);
            await confirmQueryConnects(page);
            const save = page.locator("#save-btn");
            const sample = async () => ({
                total: Number(/\/(\d+) events/.exec(await page.locator("#cursor-label").innerText())?.[1] ?? 0),
                text: await save.textContent(),
                title: (await save.getAttribute("title")) ?? "",
                width: (await save.boundingBox())!.width,
            });
            await expect.poll(async () => (await sample()).total).toBeGreaterThanOrEqual(3);
            await expect(page.locator("#source-badge")).toHaveText(/^live/);
            const first = await sample();
            await page.waitForTimeout(1000);
            const second = await sample();

            // The session really grew between the samples, so a label that counted events would have changed.
            expect(second.total).toBeGreaterThan(first.total);
            expect(first.text).toBe("Save (.sobs)");
            expect(second.text).toBe("Save (.sobs)");
            expect(second.width).toBe(first.width);
            // The live detail moved to the tooltip, and it does follow the session.
            expect(first.title).toMatch(/^Save live session \(\d+ events\)$/);
            expect(second.title).toMatch(/^Save live session \(\d+ events\)$/);
            expect(second.title).not.toBe(first.title);
        } finally {
            await streaming.close();
        }
    });
});
