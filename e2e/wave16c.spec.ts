import { createServer, type Server } from "node:http";
import { expect, test, type TestInfo } from "@playwright/test";
import type { ObservatoryEvent } from "../src/protocol/events";
import { confirmQueryConnects } from "./helpers";

/**
 * Wave-16C E2E coverage (CPU-safe, `--disable-gpu`):
 * - Mocked live producer serving `/v1/sonder/health` with full additive
 *   `batch_planner` cost-model coefficients (`estimator_base_ms`,
 *   `estimator_ms_per_decode_token`, `estimator_ms_per_kv_ktoken`) and
 *   speculation-transition counters (`spec_batch_suspends: 1`,
 *   `spec_reactivations: 1`, `spec_max_low_concurrency_steps: 2`,
 *   `spec_permanently_disabled: false`, `spec_last_suspend_reason: "multi_request_batch"`)
 *   renders singular `"1 suspend"` & `"1 reactivation"`, structured cost-model
 *   pills, status badge, reason pill, and tooltips in headless Chromium.
 */

interface MockW16cProducer {
    baseUrl: string;
    close(): Promise<void>;
}

function makeEvent(
    seq: number,
    instanceId: string,
    nodeId: string,
    eventType: string,
    attributes: Record<string, unknown> = {},
): ObservatoryEvent {
    return {
        schema: "sonder.observatory.event/1",
        event_id: `${instanceId}-${seq}`,
        sequence: seq,
        event_type: eventType,
        wall_time: new Date(Date.parse("2026-12-27T15:30:00.000Z") + seq * 25).toISOString(),
        mono_ns: seq * 25_000_000,
        session_id: "sess-w16c-e2e",
        producer: {
            name: "sonder-inference",
            version: "0.9.0",
            node_id: nodeId,
            instance_id: instanceId,
            role: "inference",
            synthetic: true,
        },
        request_id: null,
        model_instance_id: null,
        attributes,
    };
}

async function startMockProducer(allowedOrigin: string): Promise<MockW16cProducer> {
    const instanceId = "tel-w16c-e2e";
    const nodeId = "workstation";
    const events = [
        makeEvent(0, instanceId, nodeId, "session.started", { text_capture: "off" }),
        makeEvent(1, instanceId, nodeId, "backend.registered", { backend: "llamacpp", status: "available" }),
    ];

    const discoveryDoc = {
        schema: "sonder.telemetry.producer/1",
        producer: {
            name: "sonder-inference",
            version: "0.9.0",
            node_id: nodeId,
            instance_id: instanceId,
            role: "inference",
            synthetic: true,
        },
        event_schema: "sonder.observatory.event/1",
        streams: [{ transport: "sse", url: "/events/sse" }],
        resume: {
            header: "Last-Event-ID",
            query: "last_event_id",
            retained_events: events.length,
            oldest_sequence: 0,
            next_sequence: events.length,
        },
        auth: { required: false, schemes: ["bearer"] },
        clock: { mono_ns: "host-monotonic" },
        links: {
            health: "/v1/sonder/health",
        },
    };

    const healthDoc = {
        instance_id: instanceId,
        backends: [
            {
                name: "llamacpp",
                available: true,
                capabilities: ["speculative"],
                runtime: {
                    diagnostics: {
                        batch_planner: {
                            planned_steps: 32,
                            observed_steps: 32,
                            floor_bound_steps: 4,
                            starvation_floor_steps: 1,
                            min_chunk_floor_steps: 1,
                            retry_steps: 1,
                            aborted_plans: 0,
                            last_predicted_step_ms: 11.5,
                            last_observed_step_ms: 11.8,
                            last_target_itl_ms: 20.0,
                            last_effective_budget: 256,
                            last_prefill_budget: 128,
                            last_used_cost_estimator: true,
                            last_used_fallback_default: false,
                            estimator_total_samples: 24,
                            estimator_decode_samples: 18,
                            estimator_mixed_samples: 6,
                            estimator_last_observed_ms: 11.8,
                            estimator_base_ms: 1.25,
                            estimator_ms_per_decode_token: 0.75,
                            estimator_ms_per_kv_ktoken: 0.5,
                            spec_batch_suspends: 1,
                            spec_permanently_disabled: false,
                            spec_permanently_disabled_slots: 0,
                            spec_max_low_concurrency_steps: 2,
                            spec_reactivations: 1,
                            spec_last_suspend_reason: "multi_request_batch",
                        },
                    },
                },
            },
        ],
        models: [{ id: "qwen3-30b", backend: "llamacpp", resident: true }],
        telemetry: { level: "standard" },
    };

    const sockets = new Set<import("node:net").Socket>();
    const server: Server = createServer((req, res) => {
        const origin = req.headers.origin;
        const cors: Record<string, string> =
            typeof origin === "string" && origin === allowedOrigin
                ? { "Access-Control-Allow-Origin": origin, Vary: "Origin" }
                : { Vary: "Origin" };

        if (req.method === "OPTIONS") {
            res.writeHead(204, {
                ...cors,
                "Access-Control-Allow-Methods": "GET, OPTIONS",
                "Access-Control-Allow-Headers": "Accept, Authorization, Cache-Control, Content-Type, Last-Event-ID",
            });
            res.end();
            return;
        }
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        if (url.pathname === "/.well-known/sonder-telemetry") {
            res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store", ...cors });
            res.end(JSON.stringify(discoveryDoc));
            return;
        }
        if (url.pathname === "/v1/sonder/health") {
            res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store", ...cors });
            res.end(JSON.stringify(healthDoc));
            return;
        }
        if (url.pathname === "/events/sse") {
            res.writeHead(200, {
                "Content-Type": "text/event-stream",
                "Cache-Control": "no-store",
                Connection: "keep-alive",
                ...cors,
            });
            for (const ev of events) {
                res.write(`id: ${ev.event_id}\ndata: ${JSON.stringify(ev)}\n\n`);
            }
            return;
        }
        res.writeHead(404, cors);
        res.end("not found");
    });
    server.on("connection", (socket) => {
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as import("node:net").AddressInfo;
    return {
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: async () => {
            for (const s of sockets) s.destroy();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        },
    };
}

function pageOrigin(testInfo: TestInfo): string {
    return new URL(String(testInfo.project.use.baseURL ?? "http://127.0.0.1:4173")).origin;
}

test.describe("Wave-16C E2E", () => {
    test("ProducersPanel renders batch_planner cost-model pills, singular '1 suspend' / '1 reactivation', and spec-transition badges", async ({
        page,
    }, testInfo) => {
        const origin = pageOrigin(testInfo);
        const producer = await startMockProducer(origin);
        try {
            const errors: string[] = [];
            page.on("pageerror", (err) => errors.push(err.message));

            await page.goto(`./?fixture=0&view=overview&connect=${encodeURIComponent(producer.baseUrl)}`);
            await confirmQueryConnects(page);

            const card = page.locator('[data-testid="producer-card"][data-producer="sonder-inference"]');
            await expect(card).toBeVisible();

            const diag = card.locator('[data-testid="producer-backend-diag"]');
            await expect(diag).toBeVisible();

            const plannerDd = diag.locator('[data-diag="planner"]');
            await expect(plannerDd).toContainText(
                "4 floor · 1 retry · est 24 (18 dec / 6 mix · 11.80 ms) · model base 1.25ms + dec 0.75ms/tok + kv 0.5ms/ktok",
            );
            await expect(plannerDd).toHaveAttribute(
                "title",
                "StepCostEstimator: total_samples=24, decode_samples=18, mixed_samples=6, last_observed_ms=11.80, base_ms=1.25, ms_per_decode_token=0.75, ms_per_kv_ktoken=0.5",
            );

            const costPills = plannerDd.locator('[data-testid="producer-planner-cost-pill"]');
            await expect(costPills).toHaveCount(3);
            await expect(costPills.nth(0)).toHaveText("base 1.25ms");
            await expect(costPills.nth(1)).toHaveText("dec 0.75ms/tok");
            await expect(costPills.nth(2)).toHaveText("kv 0.5ms/ktok");

            const specDd = diag.locator('[data-testid="producer-spec-transitions"]');
            await expect(specDd).toContainText(
                "active · 1 suspend · 1 reactivation · 2 low-conc steps · reason multi_request_batch",
            );
            await expect(specDd).toHaveAttribute(
                "title",
                "SpeculationTransitionState: permanently_disabled=false, permanently_disabled_slots=0, batch_suspends=1, reactivations=1, low_concurrency_steps=2, last_suspend_reason=multi_request_batch",
            );

            const badge = specDd.locator('[data-testid="producer-spec-status-badge"]');
            await expect(badge).toHaveText("active");
            await expect(badge).toHaveAttribute("data-tone", "ok");
            await expect(badge).toHaveAttribute("data-disabled", "false");

            const reasonPill = specDd.locator('[data-testid="producer-spec-suspend-reason"]');
            await expect(reasonPill).toHaveText("reason=multi_request_batch");

            expect(errors).toEqual([]);
        } finally {
            await producer.close();
        }
    });
});
