import { writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import type { ObservatoryEvent } from "../src/protocol/events";

const RECEIPT_HEX = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function buildWave15fSession(): ObservatoryEvent[] {
    let seq = 0;
    const baseWall = Date.parse("2026-12-26T20:00:00.000Z");
    const ev = (ms: number, event_type: string, attributes: Record<string, unknown> = {}): ObservatoryEvent => {
        seq += 1;
        return {
            schema: "sonder.observatory.event/1",
            event_id: `w15f-e2e-${seq}`,
            sequence: seq,
            event_type,
            wall_time: new Date(baseWall + ms).toISOString(),
            mono_ns: ms * 1_000_000,
            session_id: "sess-w15f-e2e",
            producer: {
                name: "sonder-inference",
                version: "0.5.0",
                node_id: "workstation",
                instance_id: "inst-w15f-e2e",
                role: "inference",
                synthetic: true,
            },
            request_id: "req-w15f-1",
            model_instance_id: null,
            attributes,
        };
    };
    return [
        ev(0, "session.created", { model: "orrery-e2-q8_0", text_capture: "off" }),
        ev(20, "cplm.sidecar.loaded", {
            cplm_lex_format: "rans_v1",
            cplm_lex_resident_bytes: 3_520_000,
            cplm_lex_dense_bytes: 9_190_000,
            diagnostics: { cplm: { lex_receipt_sha256: RECEIPT_HEX, touched_vocab: 2048 } },
        }),
        ev(50, "scheduler.preempted", {
            recompute_cost_us: 1250.5,
            spill_restore_cost_us: 310,
            estimated_spill_bytes: 65536,
            cost_model_age_us: -1,
            cost_model_updates: 0,
            cost_model_rejected_updates: 1,
        }),
    ];
}

test("Wave-15F: Inspector renders touched_vocab and Preemption cost model; Diagnostics renders all 8 index stats", async ({
    page,
}, testInfo) => {
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));

    const path = testInfo.outputPath("wave15f.ndjson");
    writeFileSync(path, buildWave15fSession().map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("./?fixture=0&view=overview");
    await page.locator("#file-input").setInputFiles(path);
    await expect(page.locator("#source-badge")).toContainText("wave15f.ndjson");

    await page.getByRole("tab", { name: "Events", exact: true }).click();
    await page.locator('#table-wrap tr.row[data-event-type="cplm.sidecar.loaded"]').first().click();
    await expect(page.locator('[data-testid="cplm-touched-vocab-label"]')).toHaveText("touched_vocab");
    await expect(page.locator('[data-testid="cplm-touched-vocab-value"]')).toHaveText("2,048");

    await page.locator('#table-wrap tr.row[data-event-type="scheduler.preempted"]').first().click();
    await expect(page.locator('[data-testid="preemption-cost-model"]')).toBeVisible();
    await expect(page.locator('[data-testid="preempt-recompute-cost"]')).toContainText("1250.5 µs");
    await expect(page.locator('[data-testid="preempt-cost-model-age"]')).toContainText("uncalibrated (-1 µs)");

    const inspectorShot = process.env.WAVE15F_INSPECTOR_SHOT;
    if (inspectorShot) {
        await page.screenshot({ path: inspectorShot, fullPage: false });
    }

    await page.getByRole("tab", { name: "Diagnostics", exact: true }).click();
    for (const id of ["prefillDecode", "sharedPrefix", "analysis", "report", "diagnostics", "topology", "gpuReport", "xray3dScrub"]) {
        await expect(page.locator(`[data-testid="diag-index-stat-${id}"]`)).toBeVisible();
    }

    const diagShot = process.env.WAVE15F_DIAG_SHOT;
    if (diagShot) {
        await page.screenshot({ path: diagShot, fullPage: false });
    }

    expect(errors).toEqual([]);
});
