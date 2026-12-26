import { writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import type { ObservatoryEvent } from "../src/protocol/events";

const NODE = {
    name: "sonder-inference",
    version: "0.4.0",
    node_id: "workstation",
    instance_id: "tel-wave14a-e2e",
    role: "inference",
    synthetic: true,
} as const;

function buildWave14aSession(): ObservatoryEvent[] {
    let seq = 0;
    const baseWall = Date.parse("2026-12-26T14:00:00.000Z");
    const ev = (
        ms: number,
        event_type: string,
        extra: { request_id?: string | null; model_instance_id?: string | null; attributes?: Record<string, unknown> } = {},
    ): ObservatoryEvent => {
        seq += 1;
        return {
            schema: "sonder.observatory.event/1",
            event_id: `w14a-${seq}`,
            sequence: seq,
            event_type,
            wall_time: new Date(baseWall + ms).toISOString(),
            mono_ns: ms * 1_000_000,
            session_id: "sess-wave14a",
            producer: NODE,
            request_id: extra.request_id ?? null,
            model_instance_id: extra.model_instance_id ?? null,
            attributes: extra.attributes ?? {},
        };
    };

    const file = { model: "orrery-e0", model_file: "orrery-e0.gguf" };
    const mapped = { ...file, architecture: "llama", layer_count: 2 };
    return [
        ev(0, "session.created", { attributes: { model: "orrery-e0-q8_0" } }),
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
            },
        }),
        ev(100, "request.started", {
            request_id: "req-w14a-1",
            model_instance_id: "orrery-e0-q8_0",
            attributes: { kind: "chat", prompt_tokens: 1024 },
        }),
        ev(280, "inference.prefill.completed", {
            request_id: "req-w14a-1",
            attributes: { prompt_tokens: 1024, backend_cached_tokens: 512, backend_prompt_eval_ms: 180, ttft_ms: 195 },
        }),
        ev(290, "inference.token.generated", {
            request_id: "req-w14a-1",
            attributes: { unit: "token", count: 1, cplm_copy_gate: 0.42, cplm_novel_lex_alpha: 0.18, cplm_support_tilt: 0.25 },
        }),
        ev(790, "inference.decode.completed", {
            request_id: "req-w14a-1",
            attributes: { completion_tokens: 64, backend_eval_ms: 500, kv_bytes_saved: 16_384, coalesced_agents: 2 },
        }),
        ev(800, "request.completed", {
            request_id: "req-w14a-1",
            attributes: { completion_tokens: 64, token_counts_from_backend: true, ttft_ms: 195, total_ms: 695 },
        }),
        ev(900, "xray.model.mapped", { attributes: mapped }),
        ev(920, "xray.model.tensors", {
            attributes: {
                ...file,
                table_seq: 1,
                part: 0,
                parts: 1,
                tensor_count: 2,
                tensors: [
                    { tensor: "blk.0.attn_q.weight", layer: 0, group: "attn", type: "Q4_K", bytes: 1_048_576, resident_ratio: 0.5, hard_faults_total: 0, hard_fault_bytes_total: 0 },
                    { tensor: "blk.0.ffn_gate.weight", layer: 0, group: "ffn", type: "Q4_K", bytes: 2_097_152, resident_ratio: 0.75, hard_faults_total: 1, hard_fault_bytes_total: 4096 },
                ],
            },
        }),
        ev(1000, "xray.model.tensors", {
            attributes: {
                ...file,
                table_seq: 3,
                part: 0,
                parts: 1,
                tensor_count: 2,
                tensors: [
                    { tensor: "blk.0.attn_q.weight", layer: 0, group: "attn", type: "Q4_K", bytes: 1_048_576, resident_ratio: 1.0, hard_faults_total: 0, hard_fault_bytes_total: 0 },
                    { tensor: "blk.0.ffn_gate.weight", layer: 0, group: "ffn", type: "Q4_K", bytes: 2_097_152, resident_ratio: 0.9, hard_faults_total: 1, hard_fault_bytes_total: 4096 },
                ],
            },
        }),
        ev(1100, "xray.model.unmapped", { attributes: mapped }),
        ev(1120, "xray.model.mapped", { attributes: mapped }),
        ev(1150, "xray.model.tensors", {
            attributes: {
                ...file,
                table_seq: 1,
                part: 0,
                parts: 1,
                tensor_count: 2,
                tensors: [
                    { tensor: "blk.0.attn_q.weight", layer: 0, group: "attn", type: "Q4_K", bytes: 1_048_576, resident_ratio: 0.95, hard_faults_total: 0, hard_fault_bytes_total: 0 },
                    { tensor: "blk.0.ffn_gate.weight", layer: 0, group: "ffn", type: "Q4_K", bytes: 2_097_152, resident_ratio: 0.95, hard_faults_total: 0, hard_fault_bytes_total: 0 },
                ],
            },
        }),
    ];
}

test("renders rans_v1 CPLM badge, incremental prefill/decode card, and X-Ray keyframe sequence", async ({
    page,
}, testInfo) => {
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));

    const events = buildWave14aSession();
    const recordingPath = testInfo.outputPath("wave14a-rans-keyframe.ndjson");
    writeFileSync(recordingPath, events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");

    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto("./?fixture=0&view=overview");
    await page.locator("#file-input").setInputFiles(recordingPath);

    await expect(page.locator("#source-badge")).toContainText("wave14a-rans-keyframe.ndjson");
    await expect(page.locator("#cursor-label")).toContainText(`${events.length}/${events.length} events`);
    await expect(page.locator('[data-testid="prefill-decode-split"]')).toBeVisible();
    await expect(page.locator('[data-testid="ttft-breakdown"]')).toBeVisible();

    // Switch to Events, select the cplm.sidecar.loaded row, and verify the rans_v1 badge.
    await page.getByRole("tab", { name: "Events", exact: true }).click();
    const sidecarRow = page.locator('#table-wrap tr.row[data-event-type="cplm.sidecar.loaded"]').first();
    await expect(sidecarRow).toBeVisible();
    await sidecarRow.click();

    const badge = page.locator('[data-testid="cplm-lex-ram-badge"]');
    await expect(badge).toBeVisible();
    await expect(badge).toHaveText("rans_v1 · 3.36 MiB (2.6x vs 8.76 MiB)");
    await expect(page.locator('[data-testid="cplm-sidecar-telemetry"]')).toContainText("61.7% resident RAM saved");

    // Capture Swarm Timeline screenshot when requested via env var (zero hardcoded paths).
    const screenshotPath = process.env.WAVE14A_SCREENSHOT_PATH;
    if (screenshotPath) {
        await page.screenshot({ path: screenshotPath, fullPage: false });
    }

    // Verify Rank 9 active tensor keyframe sequence in 3D Memory tab (and reset after remap).
    await page.getByRole("tab", { name: "3D Memory", exact: true }).click();
    await expect(page.locator("#view-xray3d .x3d-table-count")).toContainText("keyframe #1");

    expect(errors).toEqual([]);
});
