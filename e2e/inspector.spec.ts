import { expect, test } from "@playwright/test";
import { inspectorEventId, openFixture, showView, shot } from "./helpers";

test.describe("event table + inspector", () => {
    test.beforeEach(async ({ page }) => {
        await openFixture(page, "view=events");
    });

    test("inspector starts empty", async ({ page }) => {
        await expect(page.locator("#inspector")).toContainText("Select an event in the table or timeline");
    });

    test("selecting a row opens the inspector for that event", async ({ page }, testInfo) => {
        const rows = page.locator("#table-wrap tbody tr");
        expect(await rows.count()).toBeGreaterThan(10);
        // Stop following so the window stays put, then take the row in the middle
        // of the viewport (not an overscan row that a scroll would repaint) and
        // address it by its event position, which survives repaints.
        await page.locator("#follow-check").uncheck();
        const pos = await page.evaluate(() => {
            const r = document.getElementById("table-wrap")!.getBoundingClientRect();
            return document.elementFromPoint(r.left + r.width / 3, r.top + r.height / 2)?.closest("tr.row")?.getAttribute("data-pos") ?? null;
        });
        expect(pos).not.toBeNull();
        const row = page.locator(`#table-wrap tr.row[data-pos="${pos}"]`);
        const eventType = ((await row.locator("td").nth(2).textContent()) ?? "").trim();
        const seq = ((await row.locator("td").nth(0).textContent()) ?? "").trim();
        await row.click();

        await expect(row).toHaveAttribute("aria-selected", "true");
        await expect(row).toHaveClass(/selected/);
        await expect(page.locator("#inspector .big")).toHaveText(eventType);
        await expect(page.locator("#inspector dl.kv dt", { hasText: /^sequence$/ }).locator("xpath=following-sibling::dd[1]")).toHaveText(seq);
        await expect(page.locator("#inspector .provenance")).toContainText("Synthetic event");
        await expect(page.locator("#inspector pre.json")).toBeVisible();
        await expect(page.locator("#inspector [data-testid=inspector-producer]")).toContainText("sonder-observatory-synthetic-fixture");
        await shot(page, testInfo, "inspector-selected");
        // Selected event gets a wide tick on the timeline (Overview).
        await showView(page, "Overview");
        await expect(page.locator("#timeline rect.tick.selected")).toHaveCount(1);
        await showView(page, "Events");

        // Related-event links select another event.
        const related = page.locator("#inspector ul.related button");
        if ((await related.count()) > 1) {
            const before = await inspectorEventId(page).textContent();
            await related.last().click();
            await expect(inspectorEventId(page)).not.toHaveText(before ?? "");
        }

        await page.getByRole("button", { name: "Close inspector" }).click();
        await expect(page.locator("#inspector")).toContainText("Select an event in the table or timeline");
    });

    test("rows carry the producer column and stable hooks", async ({ page }) => {
        const header = page.locator("#table-wrap thead th");
        await expect(header.nth(4)).toHaveText("producer");
        const row = page.locator("#table-wrap [data-testid=event-row]").first();
        await expect(row).toHaveAttribute("data-producer", "sonder-observatory-synthetic-fixture");
        await expect(row).toHaveAttribute("data-event-type", /\w+\.\w+/);
        await expect(row.locator("td").nth(4)).toHaveText("sonder-observatory-synthetic-fixture");
    });

    test("the text filter matches run_id and producer name", async ({ page }) => {
        const count = page.locator("#table-count");
        await page.locator("#filter-text").fill("run_synthetic_0001");
        await expect(count).toContainText(/^\d+ shown/);
        const byRun = Number(/^(\d+)/.exec((await count.textContent()) ?? "")![1]);
        expect(byRun).toBeGreaterThan(0);
        expect(byRun).toBeLessThan(575);
        await page.locator("#filter-text").fill("sonder-observatory-synthetic");
        await expect(count).toContainText("575 shown");
        await page.locator("#filter-text").fill("no-such-producer");
        await expect(count).toContainText("0 shown");
    });

    test("related events are grouped by request and run, with producer labels", async ({ page }) => {
        await page.locator("#filter-text").fill("request.completed");
        await page.locator("#table-wrap [data-testid=event-row]").first().click();
        const related = page.locator("#inspector [data-testid=related-events]");
        await expect(related).toBeVisible();
        await expect(related.locator("[data-group=request]")).toBeVisible();
        await expect(related.locator("[data-group=run]")).toContainText("run_synthetic_0001");
        const item = related.locator("[data-testid=related-event]").first();
        await expect(item).toHaveAttribute("data-producer", "sonder-observatory-synthetic-fixture");
        await expect(item).toContainText("sonder-observatory-synthetic-fixture");
    });

    test("table filter narrows rows", async ({ page }) => {
        await page.locator("#filter-class").selectOption("error");
        const rows = page.locator("#table-wrap tbody tr");
        const n = await rows.count();
        expect(n).toBeGreaterThan(0);
        for (let i = 0; i < n; i += 1) {
            await expect(rows.nth(i).locator("td").nth(3)).toHaveText("error");
        }
    });

    test("inspector surfaces optional cplm_copy_gate, cplm_novel_lex_alpha, and cplm_support_tilt without overflow", async ({ page }) => {
        const base = {
            schema: "sonder.observatory.event/1",
            session_id: "sess-cplm-e2e",
            run_id: "run-cplm-e2e",
            request_id: "req-cplm-e2e",
            agent_id: null,
            task_id: null,
            model_instance_id: "mdl-cplm",
            device_id: "gpu:0",
            producer: {
                name: "sonder-inference",
                version: "0.3.0",
                node_id: "node1",
                instance_id: "si-cplm-e2e",
                role: "inference",
                synthetic: true,
            },
            sampling: { level: "standard", sampled: true },
        };
        const events = [
            {
                ...base,
                event_id: "cplm-e2e-0",
                sequence: 0,
                event_type: "session.created",
                wall_time: "2026-12-26T00:00:00.000Z",
                mono_ns: 1_000_000,
                request_id: null,
                attributes: { model: "orrery-cplm-e2e", backend: "llamacpp", text_capture: "off" },
            },
            {
                ...base,
                event_id: "cplm-e2e-1",
                sequence: 1,
                event_type: "request.started",
                wall_time: "2026-12-26T00:00:00.010Z",
                mono_ns: 2_000_000,
                attributes: { kind: "generate", prompt_tokens: 128 },
            },
            {
                ...base,
                event_id: "cplm-e2e-2",
                sequence: 2,
                event_type: "inference.token.generated",
                wall_time: "2026-12-26T00:00:00.020Z",
                mono_ns: 3_000_000,
                attributes: {
                    index: 0,
                    unit: "token",
                    count: 1,
                    probability: 0.84,
                    cplm_copy_gate: 0.68,
                    cplm_novel_lex_alpha: 0.35,
                    cplm_support_tilt: 0.625,
                },
            },
            {
                ...base,
                event_id: "cplm-e2e-3",
                sequence: 3,
                event_type: "inference.token.generated",
                wall_time: "2026-12-26T00:00:00.030Z",
                mono_ns: 4_000_000,
                attributes: {
                    index: 1,
                    unit: "token",
                    count: 1,
                    probability: 0.72,
                    cplm_copy_gate: 0.25,
                    cplm_support_tilt: -0.75,
                },
            },
            {
                ...base,
                event_id: "cplm-e2e-4",
                sequence: 4,
                event_type: "inference.token.generated",
                wall_time: "2026-12-26T00:00:00.040Z",
                mono_ns: 5_000_000,
                attributes: {
                    index: 2,
                    unit: "token",
                    count: 1,
                    probability: 0.91,
                },
            },
        ];
        const ndjson = events.map((e) => JSON.stringify(e)).join("\n") + "\n";
        await page.locator("#file-input").setInputFiles({
            name: "cplm-inspector.ndjson",
            mimeType: "application/x-ndjson",
            buffer: Buffer.from(ndjson, "utf8"),
        });
        await expect(page.locator("#cursor-label")).toContainText("5/5 events");
        await showView(page, "Events");
        await page.locator("#filter-text").fill("inference.token.generated");

        const rows = page.locator("#table-wrap [data-testid=event-row]");
        await expect(rows).toHaveCount(3);

        // Select token with all 3 CPLM attributes.
        await rows.nth(0).click();
        const section = page.locator("#inspector [data-testid=token-copy-gate]");
        await expect(section).toBeVisible();
        await expect(section.locator("[data-testid=token-copy-gate-row]")).toContainText("0.680");
        await expect(section.locator("[data-testid=token-novel-lex-alpha-row]")).toContainText("0.350");
        await expect(section.locator("[data-testid=token-novel-lex-alpha-row]")).toContainText("35.0% lexical memory");
        await expect(section.locator("[data-testid=token-support-tilt-row]")).toContainText("+0.625");
        await expect(section.locator("[data-testid=token-support-tilt-row]")).toContainText("1.87× toward novel tokens");
        await expect(section.locator("[role=meter]")).toHaveCount(3);
        const meters = section.locator("[role=meter]");
        await expect(meters.nth(0)).toHaveAttribute("aria-label", "CPLM pointer copy gate percentage");
        await expect(meters.nth(0)).toHaveAttribute("aria-valuemin", "0");
        await expect(meters.nth(0)).toHaveAttribute("aria-valuemax", "100");
        await expect(meters.nth(0)).toHaveAttribute("aria-valuenow", "68.0");
        await expect(meters.nth(1)).toHaveAttribute("aria-label", "CPLM novel lexical memory blend percentage");
        await expect(meters.nth(1)).toHaveAttribute("aria-valuemin", "0");
        await expect(meters.nth(1)).toHaveAttribute("aria-valuemax", "100");
        await expect(meters.nth(1)).toHaveAttribute("aria-valuenow", "35.0");
        await expect(meters.nth(2)).toHaveAttribute("aria-label", "CPLM support tilt toward seen (left) or novel (right) tokens");
        await expect(meters.nth(2)).toHaveAttribute("aria-valuemin", "-2");
        await expect(meters.nth(2)).toHaveAttribute("aria-valuemax", "2");
        await expect(meters.nth(2)).toHaveAttribute("aria-valuenow", "0.625");

        // Check zero horizontal overflow/clipping at standard (1440x900) and narrow (1024x720) widths,
        // and confirm the @container rule collapses .cplm-attribution-kv to 1 column at <= 300px.
        for (const vp of [
            { width: 1440, height: 900, expectSingleCol: false },
            { width: 1024, height: 720, expectSingleCol: true },
        ]) {
            await page.setViewportSize({ width: vp.width, height: vp.height });
            const layout = await page.evaluate(() => {
                const sec = document.querySelector("#inspector [data-testid=token-copy-gate]") as HTMLElement | null;
                const dl = sec?.querySelector("dl") as HTMLElement | null;
                if (!sec || !dl) return { ok: false, reason: "missing", secWidth: -1, colCount: -1 };
                const cols = getComputedStyle(dl).gridTemplateColumns.trim().split(/\s+/).length;
                return {
                    ok: dl.scrollWidth <= dl.clientWidth + 1 && sec.scrollWidth <= sec.clientWidth + 1,
                    dlScroll: dl.scrollWidth,
                    dlClient: dl.clientWidth,
                    secScroll: sec.scrollWidth,
                    secClient: sec.clientWidth,
                    secWidth: sec.clientWidth,
                    colCount: cols,
                };
            });
            expect(layout, `overflow at ${vp.width}x${vp.height}`).toMatchObject({ ok: true });
            if (vp.expectSingleCol) {
                expect(layout.secWidth).toBeLessThanOrEqual(300);
                expect(layout.colCount).toBe(1);
            } else {
                expect(layout.colCount).toBe(2);
            }
        }

        // Partial emission hides cplm_novel_lex_alpha cleanly and renders symmetric negative tilt odds.
        await rows.nth(1).click();
        await expect(section.locator("[data-testid=token-copy-gate-row]")).toContainText("0.250");
        await expect(section.locator("[data-testid=token-novel-lex-alpha-row]")).toHaveCount(0);
        await expect(section.locator("[data-testid=token-support-tilt-row]")).toContainText("-0.750");
        await expect(section.locator("[data-testid=token-support-tilt-row]")).toContainText("2.12× toward seen tokens");

        // Plain token without any CPLM scalars hides the section completely.
        await rows.nth(2).click();
        await expect(page.locator("#inspector [data-testid=token-copy-gate]")).toHaveCount(0);
    });

    test("inspector renders CPLM csr_v1 resident-RAM savings, Dirichlet lambda_bi, and speculative tau/alpha meters", async ({ page }, testInfo) => {
        const base = {
            schema: "sonder.observatory.event/1",
            session_id: "sess-cplm-csr-e2e",
            run_id: "run-cplm-csr-e2e",
            request_id: "req-cplm-csr-e2e",
            agent_id: null,
            task_id: null,
            model_instance_id: "mdl-cplm-csr",
            device_id: "gpu:0",
            producer: {
                name: "sonder-inference",
                version: "0.3.0",
                node_id: "node1",
                instance_id: "si-cplm-csr-e2e",
                role: "inference",
                synthetic: true,
            },
            sampling: { level: "standard", sampled: true },
        };
        const events = [
            {
                ...base,
                event_id: "csr-e2e-0",
                sequence: 0,
                event_type: "session.created",
                wall_time: "2026-12-26T00:00:00.000Z",
                mono_ns: 1_000_000,
                request_id: null,
                attributes: { model: "orrery-cplm-csr-e2e", backend: "llamacpp", text_capture: "off" },
            },
            {
                ...base,
                event_id: "csr-e2e-1",
                sequence: 1,
                event_type: "inference.decode.step",
                wall_time: "2026-12-26T00:00:00.010Z",
                mono_ns: 2_000_000,
                attributes: {
                    step: 42,
                    cplm_sidecar: {
                        cplm_lex_format: "csr_v1",
                        cplm_lex_resident_bytes: 6_060_769,
                        cplm_lex_dense_bytes: 107_437_097,
                        cplm_dirichlet_lam_bi: 0.742,
                        cplm_spec_tau: 2.82,
                        cplm_spec_alpha: 0.86,
                    },
                },
            },
            {
                ...base,
                event_id: "csr-e2e-2",
                sequence: 2,
                event_type: "inference.token.generated",
                wall_time: "2026-12-26T00:00:00.020Z",
                mono_ns: 3_000_000,
                attributes: {
                    index: 0,
                    unit: "token",
                    count: 1,
                    probability: 0.88,
                    cplm_copy_gate: 0.68,
                    cplm_novel_lex_alpha: 0.35,
                    cplm_support_tilt: 0.625,
                    cplm_lex_format: "csr_v1",
                    cplm_lex_resident_bytes: 6_060_769,
                    cplm_lex_dense_bytes: 107_437_097,
                    cplm_dirichlet_lam_bi: 0.742,
                    cplm_spec_tau: 2.82,
                    cplm_spec_alpha: 0.86,
                },
            },
            {
                ...base,
                event_id: "csr-e2e-3",
                sequence: 3,
                event_type: "inference.decode.step",
                wall_time: "2026-12-26T00:00:00.030Z",
                mono_ns: 4_000_000,
                attributes: { step: 43 },
            },
        ];
        const ndjson = events.map((e) => JSON.stringify(e)).join("\n") + "\n";
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.locator("#file-input").setInputFiles({
            name: "cplm-csr-inspector.ndjson",
            mimeType: "application/x-ndjson",
            buffer: Buffer.from(ndjson, "utf8"),
        });
        await expect(page.locator("#cursor-label")).toContainText("4/4 events");
        await showView(page, "Events");

        const rows = page.locator("#table-wrap [data-testid=event-row]");
        await expect(rows).toHaveCount(4);

        // Nested `cplm_sidecar` decode event:
        await rows.nth(1).click();
        const sidecar = page.locator("#inspector [data-testid=cplm-sidecar-telemetry]");
        await expect(sidecar).toBeVisible();
        await expect(sidecar.locator("[data-testid=cplm-lex-ram-badge]")).toHaveText("csr_v1 · 5.78 MiB (17.7x vs 102.46 MiB)");
        await expect(sidecar.locator("[data-testid=cplm-dirichlet-lam-bi-row]")).toContainText("0.742");
        await expect(sidecar.locator("[data-testid=cplm-dirichlet-lam-bi-row]")).toContainText("74.2% bi / 25.8% uni");
        await expect(sidecar.locator("[data-testid=cplm-spec-tau-row]")).toContainText("2.82 tok/fwd");
        await expect(sidecar.locator("[data-testid=cplm-spec-alpha-row]")).toContainText("0.860");
        await expect(sidecar.locator("[data-testid=cplm-spec-alpha-row]")).toContainText("86.0% accepted");
        const meters = sidecar.locator("[role=meter]");
        await expect(meters).toHaveCount(4);
        await expect(meters.nth(0)).toHaveAttribute("aria-label", "CPLM lexical RAM saved percentage");
        await expect(meters.nth(1)).toHaveAttribute("aria-valuenow", "74.2");
        await expect(meters.nth(2)).toHaveAttribute("aria-valuenow", "2.82");
        await expect(meters.nth(3)).toHaveAttribute("aria-valuenow", "86.0");

        // Zero horizontal overflow at 1440x900 (2-col) and 1024x720 (1-col @container):
        for (const vp of [
            { width: 1440, height: 900, expectSingleCol: false },
            { width: 1024, height: 720, expectSingleCol: true },
        ]) {
            await page.setViewportSize({ width: vp.width, height: vp.height });
            const layout = await page.evaluate(() => {
                const sec = document.querySelector("#inspector [data-testid=cplm-sidecar-telemetry]") as HTMLElement | null;
                const dl = sec?.querySelector("dl") as HTMLElement | null;
                if (!sec || !dl) return { ok: false, reason: "missing", secWidth: -1, colCount: -1 };
                const cols = getComputedStyle(dl).gridTemplateColumns.trim().split(/\s+/).length;
                return {
                    ok: dl.scrollWidth <= dl.clientWidth + 1 && sec.scrollWidth <= sec.clientWidth + 1,
                    secWidth: sec.clientWidth,
                    colCount: cols,
                };
            });
            expect(layout, `sidecar overflow at ${vp.width}x${vp.height}`).toMatchObject({ ok: true });
            if (vp.expectSingleCol) {
                expect(layout.secWidth).toBeLessThanOrEqual(300);
                expect(layout.colCount).toBe(1);
            } else {
                expect(layout.colCount).toBe(2);
            }
        }

        // Combined token event with both copy-gate attribution and CSR/speculative telemetry at 1440x900:
        await page.setViewportSize({ width: 1440, height: 900 });
        await rows.nth(2).click();
        await expect(page.locator("#inspector [data-testid=token-copy-gate]")).toBeVisible();
        await expect(sidecar).toBeVisible();
        await sidecar.scrollIntoViewIfNeeded();
        await shot(page, testInfo, "inspector-cplm-csr-spec");

        // Plain decode event omits section cleanly:
        await rows.nth(3).click();
        await expect(page.locator("#inspector [data-testid=cplm-sidecar-telemetry]")).toHaveCount(0);
    });
});
