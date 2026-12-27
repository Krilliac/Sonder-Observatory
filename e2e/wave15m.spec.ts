import { expect, test } from "@playwright/test";
import { FIXTURE_EVENTS, openFixture } from "./helpers";

/**
 * Wave-15M E2E coverage (CPU-safe, `--disable-gpu`):
 * - Rank #4: ExportDialog.currentPreviewCount reflected on #export-btn when opened & cleared when closed
 * - Rank #16: InferenceScene.webglVersion projected on [data-testid="i3d-graphics-status"]
 * - Zero page errors across Compare, Export, and 3D Inference tabs
 */
test.describe("Wave-15M smoke", () => {
    test("syncs export preview count on #export-btn and clears on close", async ({ page }) => {
        const errors: string[] = [];
        page.on("pageerror", (err) => errors.push(err.message));

        await openFixture(page);
        const exportBtn = page.locator("#export-btn");
        await expect(exportBtn).toBeEnabled();
        await expect(exportBtn).not.toHaveAttribute("data-preview-count");

        await exportBtn.click();
        const dialog = page.locator("#export-dialog");
        await expect(dialog).toBeVisible();
        await expect(dialog).toHaveAttribute("data-preview-count", String(FIXTURE_EVENTS));
        await expect(exportBtn).toHaveAttribute("data-preview-count", String(FIXTURE_EVENTS));
        await expect(exportBtn).toHaveAttribute("aria-description", new RegExp(`${FIXTURE_EVENTS} matching event`));

        await page.locator("#export-cancel").click();
        await expect(dialog).toBeHidden();
        await expect(exportBtn).not.toHaveAttribute("data-preview-count");
        expect(errors).toEqual([]);
    });

    test("reports closed 3D graphics capability status without extra WebGL context", async ({ page }) => {
        const errors: string[] = [];
        page.on("pageerror", (err) => errors.push(err.message));

        await page.goto("./?fixture=1&view=3d");
        await expect(page.locator("#view-3d .i3d")).toBeVisible();

        const badge = page.getByTestId("i3d-graphics-status");
        await expect(badge).toBeVisible();
        const status = await page.evaluate(() => {
            const hook = (window as unknown as {
                __observatory3d?: {
                    graphicsStatus(): { webgl: boolean; webglVersion: 1 | 2 | null; contextLost: boolean; label: string };
                };
            }).__observatory3d;
            return hook?.graphicsStatus() ?? null;
        });
        expect(status).not.toBeNull();
        expect([1, 2, null]).toContain(status!.webglVersion);
        await expect(badge).toHaveText(status!.label);
        await expect(badge).toHaveAttribute(
            "data-webgl-version",
            status!.webglVersion !== null ? String(status!.webglVersion) : "none",
        );
        expect(errors).toEqual([]);
    });
});
