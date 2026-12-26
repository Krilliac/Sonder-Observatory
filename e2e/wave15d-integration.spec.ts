import { writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import type { ObservatoryEvent } from "../src/protocol/events";

const RECEIPT_HEX = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

const NODE = {
    name: "sonder-inference",
    version: "0.4.0",
    node_id: "workstation",
    instance_id: "tel-wave15d-e2e",
    role: "inference",
    synthetic: true,
} as const;

function buildWave15dSession(): ObservatoryEvent[] {
    let seq = 0;
    const baseWall = Date.parse("2026-12-26T18:00:00.000Z");
    const ev = (
        ms: number,
        event_type: string,
        extra: { request_id?: string | null; model_instance_id?: string | null; attributes?: Record<string, unknown> } = {},
    ): ObservatoryEvent => {
        seq += 1;
        return {
            schema: "sonder.observatory.event/1",
            event_id: `w15d-e2e-${seq}`,
            sequence: seq,
            event_type,
            wall_time: new Date(baseWall + ms).toISOString(),
            mono_ns: ms * 1_000_000,
            session_id: "sess-wave15d",
            producer: NODE,
            request_id: extra.request_id ?? null,
            model_instance_id: extra.model_instance_id ?? null,
            attributes: extra.attributes ?? {},
        };
    };

    return [
        ev(0, "session.created", { attributes: { model: "orrery-e2-q8_0" } }),
        ev(20, "cplm.sidecar.loaded", {
            attributes: {
                cplm_sidecar: {
                    cplm_lex_format: "rans_v1",
                    cplm_lex_resident_bytes: 3_520_000,
                    cplm_lex_dense_bytes: 9_190_000,
                    cplm_dirichlet_lam_bi: 0.35,
                    cplm_spec_tau: 2.82,
                    cplm_spec_alpha: 0.86,
                },
                diagnostics: {
                    cplm: { lex_receipt_sha256: RECEIPT_HEX },
                    fused_q4_cpu_moe_swiglu: {
                        requested: true,
                        effective: false,
                        executed: false,
                        fallback_reason: "unsupported_model_layout",
                    },
                },
            },
        }),
        ev(100, "request.started", {
            request_id: "req-w15d-1",
            model_instance_id: "orrery-e2-q8_0",
            attributes: { kind: "chat", prompt_tokens: 512 },
        }),
        ev(250, "inference.prefill.completed", {
            request_id: "req-w15d-1",
            attributes: { prompt_tokens: 512, backend_cached_tokens: 256, backend_prompt_eval_ms: 120, ttft_ms: 130 },
        }),
        ev(300, "inference.token.generated", {
            request_id: "req-w15d-1",
            attributes: { unit: "token", count: 1, cplm_copy_gate: 0.42 },
        }),
        ev(600, "request.completed", {
            request_id: "req-w15d-1",
            attributes: { completion_tokens: 32, token_counts_from_backend: true, ttft_ms: 130, total_ms: 480 },
        }),
        ev(700, "xray.model.mapped", {
            attributes: { model: "orrery-e2", model_file: "orrery-e2.gguf", architecture: "llama", layer_count: 2 },
        }),
        ev(720, "xray.model.tensors", {
            attributes: {
                model: "orrery-e2",
                model_file: "orrery-e2.gguf",
                table_seq: 1,
                part: 0,
                parts: 1,
                tensor_count: 1,
                tensors: [
                    { tensor: "blk.0.attn_q.weight", layer: 0, group: "attn", type: "Q4_K", bytes: 1_048_576, resident_ratio: 0.8 },
                ],
            },
        }),
    ];
}

test("Wave-15D: renders Inspector CPLM lex_receipt_sha256, Diagnostics index stats, and Connection Panel", async ({
    page,
}, testInfo) => {
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));

    const events = buildWave15dSession();
    const recordingPath = testInfo.outputPath("wave15d-session.ndjson");
    writeFileSync(recordingPath, events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");

    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto("./?fixture=0&view=overview");
    await page.locator("#file-input").setInputFiles(recordingPath);

    await expect(page.locator("#source-badge")).toContainText("wave15d-session.ndjson");

    // Ensure Sources sidebar (Connection Panel) is visible.
    const sidebarToggle = page.locator("#sidebar-toggle");
    if ((await sidebarToggle.getAttribute("aria-expanded")) !== "true") {
        await sidebarToggle.click();
    }
    await expect(page.locator(".connect-stack-btn, button:has-text('Connect stack')").first()).toBeVisible();

    // Open Events tab and select cplm.sidecar.loaded to verify lex_receipt_sha256 row.
    await page.getByRole("tab", { name: "Events", exact: true }).click();
    const sidecarRow = page.locator('#table-wrap tr.row[data-event-type="cplm.sidecar.loaded"]').first();
    await expect(sidecarRow).toBeVisible();
    await sidecarRow.click();

    await expect(page.locator('[data-testid="cplm-lex-receipt-label"]')).toHaveText("lex_receipt_sha256");
    const receiptVal = page.locator('[data-testid="cplm-lex-receipt-value"]');
    await expect(receiptVal).toHaveText(RECEIPT_HEX);
    await receiptVal.scrollIntoViewIfNeeded();

    // Optional full-window screenshot capture via env var.
    const screenshotPath = process.env.WAVE15D_SCREENSHOT_PATH;
    if (screenshotPath) {
        await page.screenshot({ path: screenshotPath, fullPage: false });
    }

    // Verify Diagnostics tab renders sanitized bookmark index stats.
    await page.getByRole("tab", { name: "Diagnostics", exact: true }).click();
    await expect(page.locator('[data-testid="diag-index-stats"]')).toBeVisible();
    await expect(page.locator('[data-testid="diag-index-stat-prefillDecode"]')).toBeVisible();
    await expect(page.locator('[data-testid="diag-index-stat-sharedPrefix"]')).toBeVisible();

    // Verify 3D Memory tab uses indexed scrub path cleanly.
    await page.getByRole("tab", { name: "3D Memory", exact: true }).click();
    await expect(page.locator("#view-xray3d .x3d-table-count")).toContainText("keyframe #1");

    expect(errors).toEqual([]);
});
