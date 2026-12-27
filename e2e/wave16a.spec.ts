import { createServer, type Server } from "node:http";
import { expect, test, type TestInfo } from "@playwright/test";
import type { ObservatoryEvent } from "../src/protocol/events";
import { confirmQueryConnects, openFixture } from "./helpers";

/**
 * Wave-16A E2E coverage (CPU-safe, `--disable-gpu`):
 * - Diagnostics built-in self-check exercises DIAGNOSTIC_CASES plus parity checks
 *   including `fixtures3d` (`ollamaPoolFixture`, `deepSyntheticFixture`, `tokenRidgeFixture`).
 * - Mocked live producer serving `/v1/sonder/health` (`concurrent_spec_cost_gate`)
 *   and `/v1/models` (`tool_calling_posture`) renders both rows in ProducersPanel.
 */

interface MockSpecProducer {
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
        wall_time: new Date(Date.parse("2026-12-27T13:00:00.000Z") + seq * 25).toISOString(),
        mono_ns: seq * 25_000_000,
        session_id: "sess-w16a-e2e",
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

async function startMockSpecProducer(allowedOrigin: string): Promise<MockSpecProducer> {
    const instanceId = "tel-w16a-e2e";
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
            models: "/v1/models",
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
                        concurrent_spec_cost_gate: {
                            plain_ms_per_tok_ema: 11.2,
                            spec_ms_per_tok_ema: 14.8,
                            plain_samples: 24,
                            spec_samples: 19,
                            regression_trips: 2,
                            cooldown_remaining: 4,
                            regressed: true,
                        },
                    },
                },
            },
        ],
        models: [{ id: "qwen3-30b", backend: "llamacpp", resident: true }],
        telemetry: { level: "standard" },
    };

    const modelsDoc = {
        object: "list",
        data: [
            {
                id: "qwen3-30b",
                sonder: {
                    backend: "llamacpp",
                    configured_ctx: 65536,
                    fitted_ctx: 32768,
                    tool_calling_posture: {
                        mode: "server_prompt_injected",
                        structured_grammar: true,
                        server_prompt_injected_tools: true,
                    },
                },
            },
        ],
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
        if (url.pathname === "/v1/models") {
            res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store", ...cors });
            res.end(JSON.stringify(modelsDoc));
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

test.describe("Wave-16A E2E", () => {
    test("diagnostics built-in self-check verifies rules and 3D fixtures", async ({ page }) => {
        const errors: string[] = [];
        page.on("pageerror", (err) => errors.push(err.message));

        await openFixture(page, "view=diagnostics");
        const btn = page.getByTestId("diagnostics-builtin-selfcheck-btn");
        await expect(btn).toBeVisible();
        await btn.click();

        const result = page.getByTestId("diagnostics-builtin-selfcheck-result");
        await expect(result).toBeVisible();
        await expect(result).toHaveAttribute("data-ok", "true");

        const parity = page.getByTestId("diagnostics-builtin-selfcheck-parity");
        await expect(parity).toBeVisible();
        await expect(parity).toHaveAttribute("data-ok", "true");
        await expect(parity).toHaveAttribute("data-fixtures-3d", "true");
        await expect(parity).toContainText("fixtures3d=ok");

        expect(errors).toEqual([]);
    });

    test("ProducersPanel renders tool_calling_posture and concurrent_spec_cost_gate rows", async ({
        page,
    }, testInfo) => {
        const origin = pageOrigin(testInfo);
        const producer = await startMockSpecProducer(origin);
        try {
            const errors: string[] = [];
            page.on("pageerror", (err) => errors.push(err.message));

            await page.goto(`./?fixture=0&view=overview&connect=${encodeURIComponent(producer.baseUrl)}`);
            await confirmQueryConnects(page);

            const card = page.locator('[data-testid="producer-card"][data-producer="sonder-inference"]');
            await expect(card).toBeVisible();

            const diag = card.locator('[data-testid="producer-backend-diag"]');
            await expect(diag).toBeVisible();
            await expect(diag).toContainText("spec cost gate");
            await expect(diag).toContainText("regressed · plain 11.2ms/tok (n=24) · spec 14.8ms/tok (n=19) · 2 trips · cooldown 4");
            await expect(diag).toContainText("model context");
            await expect(diag).toContainText("qwen3-30b (32,768 fitted / 65,536 configured · tools: server_prompt_injected + grammar)");

            expect(errors).toEqual([]);
        } finally {
            await producer.close();
        }
    });
});
