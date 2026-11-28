import { expect, test } from "@playwright/test";
import { openFixture } from "./helpers";

/**
 * WCAG 2.5.3 (label in name) for the agents topology: the visible text of each node, as the DOM
 * concatenates it, is the start of the node's aria-label. axe checks the same thing, but only
 * reports a failure; this pins the exact shape.
 */
test("topology node names start with their visible text", async ({ page }) => {
    await openFixture(page, "view=agents");
    const nodes = page.locator("#view-agents g.topology-node");
    await expect(nodes.first()).toBeVisible();
    const rows = await nodes.evaluateAll((els) =>
        els.map((g) => ({
            name: g.getAttribute("aria-label") ?? "",
            // Direct <text> children that assistive technology can see, joined as the DOM joins them.
            visible: [...g.querySelectorAll(":scope > text:not([aria-hidden='true'])")].map((t) => t.textContent ?? "").join(""),
        })),
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
        const visible = row.visible.replace(/\s+/g, " ").trim();
        expect(visible, row.name).not.toBe("");
        expect(row.name.startsWith(`${visible}, `), `"${row.name}" should start with "${visible}"`).toBe(true);
    }
    expect(rows.some((r) => r.visible.includes("⚠"))).toBe(true);
});
