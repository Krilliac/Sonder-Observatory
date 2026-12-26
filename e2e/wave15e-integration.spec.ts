import { writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import type { ObservatoryEvent } from "../src/protocol/events";

const RECEIPT_HEX = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";

function buildWave15eSession(tag: string, requestCount: number): ObservatoryEvent[] {
    const out: ObservatoryEvent[] = [];
    const baseWall = Date.parse("2026-12-26T19:30:00.000Z");
    let seq = 0;
    const ev = (
        ms: number,
        event_type: string,
        attributes: Record<string, unknown> = {},
        extra: { request_id?: string | null; model_instance_id?: string | null } = {},
    ): ObservatoryEvent => {
        seq += 1;
        return {
            schema: "sonder.observatory.event/1",
            event_id: `w15e-${tag}-${seq}`,
            sequence: seq,
            event_type,
            wall_time: new Date(baseWall + ms).toISOString(),
            mono_ns: ms * 1_000_000,
            session_id: `sess-w15e-${tag}`,
            producer: {
                name: "sonder-inference",
                version: "0.5.0",
                node_id: "workstation",
                instance_id: `inst-w15e-${tag}`,
                role: "inference",
                synthetic: true,
            },
            request_id: extra.request_id ?? null,
            model_instance_id: extra.model_instance_id ?? null,
            attributes,
        };
    };

    out.push(ev(0, "session.created", { model: "orrery-e2-q8_0", text_capture: "off" }));
    out.push(
        ev(15, "cplm.sidecar.loaded", {
            cplm_lex_format: "rans_v1",
            cplm_lex_resident_bytes: 3_520_000,
            cplm_lex_dense_bytes: 9_190_000,
            effective_spec_method: "cplm-tree2",
            proposed_draft_tokens: 12,
            accepted_draft_tokens: 9,
            diagnostics: { cplm: { lex_receipt_sha256: RECEIPT_HEX } },
        }),
    );
    for (let i = 0; i < requestCount; i += 1) {
        const rid = `req-${tag}-${i + 1}`;
        const t = 100 + i * 200;
        out.push(ev(t, "request.started", { kind: "chat", prompt_tokens: 256 }, { request_id: rid }));
        out.push(
            ev(
                t + 100,
                "request.completed",
                {
                    outcome: "completed",
                    prompt_tokens: 256,
                    completion_tokens: 16 + i * 4,
                    ttft_ms: 40 + i * 5,
                    total_ms: 100 + i * 10,
                    proposed_draft_tokens: 8,
                    accepted_draft_tokens: 6,
                    effective_spec_method: "cplm-tree2",
                },
                { request_id: rid },
            ),
        );
    }
    return out;
}

test("Wave-15E: Diagnostics renders analysis/report index stats and Compare supports prefix-bounded A/B", async ({
    page,
}, testInfo) => {
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));

    const baselinePath = testInfo.outputPath("wave15e-a.ndjson");
    const candidatePath = testInfo.outputPath("wave15e-b.ndjson");
    writeFileSync(baselinePath, buildWave15eSession("a", 3).map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
    writeFileSync(candidatePath, buildWave15eSession("b", 4).map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("./?fixture=0&view=overview");
    await page.locator("#file-input").setInputFiles(candidatePath);
    await expect(page.locator("#source-badge")).toContainText("wave15e-b.ndjson");

    // Verify Diagnostics tab displays all 4 bookmark index stat rows.
    await page.getByRole("tab", { name: "Diagnostics", exact: true }).click();
    await expect(page.locator('[data-testid="diag-index-stats"]')).toBeVisible();
    await expect(page.locator('[data-testid="diag-index-stat-prefillDecode"]')).toBeVisible();
    await expect(page.locator('[data-testid="diag-index-stat-sharedPrefix"]')).toBeVisible();
    await expect(page.locator('[data-testid="diag-index-stat-analysis"]')).toBeVisible();
    await expect(page.locator('[data-testid="diag-index-stat-report"]')).toBeVisible();

    const diagScreenshot = process.env.WAVE15E_DIAG_SCREENSHOT_PATH;
    if (diagScreenshot) {
        await page.screenshot({ path: diagScreenshot, fullPage: false });
    }

    // Open Compare tab, load baseline into A, and verify prefix-bounded comparison updates cleanly.
    await page.getByRole("tab", { name: "Compare", exact: true }).click();
    await page.locator("#compare-file-a").setInputFiles(baselinePath);
    await expect(page.locator(".compare-side-a .compare-source")).toContainText("wave15e-a.ndjson");
    await expect(page.locator(".compare-side-a .compare-source")).toContainText("8 events");
    await expect(page.locator(".compare-side-b .compare-source")).toContainText("10 events");

    const prefixA = page.locator('[data-testid="compare-prefix-a"]');
    const prefixB = page.locator('[data-testid="compare-prefix-b"]');
    await prefixA.fill("4");
    await prefixA.dispatchEvent("change");
    await prefixB.fill("6");
    await prefixB.dispatchEvent("change");

    await expect(page.locator(".compare-side-a .compare-source")).toContainText("4/8 events");
    await expect(page.locator(".compare-side-b .compare-source")).toContainText("6/10 events");

    const compareScreenshot = process.env.WAVE15E_COMPARE_SCREENSHOT_PATH;
    if (compareScreenshot) {
        await page.screenshot({ path: compareScreenshot, fullPage: false });
    }

    // Verify DOM input sanitization for "", "NaN", "-5", "3.9".
    await prefixA.fill("");
    await prefixA.dispatchEvent("change");
    await expect(page.locator(".compare-side-a .compare-source")).toContainText("8 events");
    await prefixA.evaluate((el) => {
        (el as HTMLInputElement).value = "NaN";
        el.dispatchEvent(new Event("change"));
    });
    await expect(prefixA).toHaveValue("");
    await expect(page.locator(".compare-side-a .compare-source")).toContainText("8 events");
    await prefixA.evaluate((el) => {
        (el as HTMLInputElement).value = "-5";
        el.dispatchEvent(new Event("change"));
    });
    await expect(prefixA).toHaveValue("0");
    await expect(page.locator(".compare-side-a .compare-source")).toContainText("0/8 events");
    await prefixA.evaluate((el) => {
        (el as HTMLInputElement).value = "3.9";
        el.dispatchEvent(new Event("change"));
    });
    await expect(prefixA).toHaveValue("3");
    await expect(page.locator(".compare-side-a .compare-source")).toContainText("3/8 events");

    // Reset returns to full sessions.
    await page.locator('[data-testid="compare-prefix-reset"]').click();
    await expect(page.locator(".compare-side-a .compare-source")).toContainText("8 events");
    await expect(page.locator(".compare-side-b .compare-source")).toContainText("10 events");

    // Re-check Diagnostics tab after Compare ran: analysis builds delta should now be > 0.
    await page.getByRole("tab", { name: "Diagnostics", exact: true }).click();
    await expect(page.locator('[data-testid="diag-index-stat-analysis"]')).toContainText(/builds=[1-9]/);

    expect(errors).toEqual([]);
});
