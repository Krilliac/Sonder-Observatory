import { createServer, type Server } from "node:http";
import { expect, test, type TestInfo } from "@playwright/test";
import type { ObservatoryEvent } from "../src/protocol/events";
import { confirmQueryConnects } from "./helpers";

interface MockWarmupProducer {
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
        wall_time: new Date(Date.parse("2026-12-26T21:00:00.000Z") + seq * 25).toISOString(),
        mono_ns: seq * 25_000_000,
        session_id: "sess-w15g-e2e",
        producer: {
            name: "sonder-runtime",
            version: "0.9.0",
            node_id: nodeId,
            instance_id: instanceId,
            role: "runtime",
            synthetic: true,
        },
        request_id: null,
        model_instance_id: null,
        attributes,
    };
}

async function startMockWarmupProducer(
    allowedOrigin: string,
    opts: {
        instanceId: string;
        nodeId: string;
        warmup: Record<string, unknown>;
        emitMalformed?: boolean;
    },
): Promise<MockWarmupProducer> {
    const events = [
        makeEvent(0, opts.instanceId, opts.nodeId, "session.started", { text_capture: "off" }),
        makeEvent(1, opts.instanceId, opts.nodeId, "backend.registered", { backend: "npu", status: "available" }),
    ];

    const discoveryDoc = {
        schema: "sonder.telemetry.producer/1",
        producer: {
            name: "sonder-runtime",
            version: "0.9.0",
            node_id: opts.nodeId,
            instance_id: opts.instanceId,
            role: "runtime",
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
        instance_id: opts.instanceId,
        backends: [{ name: "npu", available: true, capabilities: ["routing", "embeddings"] }],
        models: [],
        telemetry: { level: "standard" },
        warmup: opts.warmup,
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
            if (opts.emitMalformed) {
                res.write(`id: bad-1\ndata: {not-valid-json\n\n`);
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

test("Wave-15G: ProducersPanel renders NPU warmup pills and describeStatus hover diagnostics", async ({
    page,
}, testInfo) => {
    const origin = pageOrigin(testInfo);
    const readyProd = await startMockWarmupProducer(origin, {
        instanceId: "rt-w15g-ready",
        nodeId: "workstation",
        // Exact integer `targets` shape emitted by sonder_runtime's npu/service.py.
        warmup: { attempted: true, state: "ready", error_category: "", targets: 2 },
        emitMalformed: true,
    });
    const failedProd = await startMockWarmupProducer(origin, {
        instanceId: "rt-w15g-failed",
        nodeId: "node1",
        warmup: { attempted: true, state: "failed", error_category: "warmup_failed", targets: ["directml"] },
    });

    try {
        const errors: string[] = [];
        page.on("pageerror", (err) => errors.push(err.message));

        await page.setViewportSize({ width: 1440, height: 900 });
        const connectUrl = `./?fixture=0&view=overview&connect=${encodeURIComponent(`${readyProd.baseUrl}/?token=E2E_STREAM_SECRET`)}&connect=${encodeURIComponent(failedProd.baseUrl)}`;
        await page.goto(connectUrl);
        await confirmQueryConnects(page);

        const cards = page.locator('[data-testid="producer-card"][data-producer="sonder-runtime"]');
        await expect(cards).toHaveCount(2);

        const readyCard = page.locator('[data-testid="producer-card"][data-node="workstation"]');
        const failedCard = page.locator('[data-testid="producer-card"][data-node="node1"]');

        const readyPill = readyCard.locator('[data-testid="producer-npu-warmup"]');
        await expect(readyPill).toBeVisible();
        await expect(readyPill).toHaveText("NPU ready");
        await expect(readyPill).toHaveAttribute("data-tone", "ok");
        await expect(readyPill).toHaveAttribute("data-warmup-targets", "2");
        await expect(readyPill).toHaveAttribute("title", /targets: 2/);

        const failedPill = failedCard.locator('[data-testid="producer-npu-warmup"]');
        await expect(failedPill).toBeVisible();
        await expect(failedPill).toHaveText("NPU failed · warmup_failed");
        await expect(failedPill).toHaveAttribute("data-tone", "error");
        await expect(failedPill).toHaveAttribute("data-warmup-error-category", "warmup_failed");

        // Verify describeStatus hover diagnostics & URL secret redaction on [data-testid="producer-state"].
        const readyState = readyCard.locator('[data-testid="producer-state"]');
        await expect(readyState).toHaveText("live");
        await expect(readyState).toHaveAttribute("data-status-tone", "ok");
        await expect(readyState).toHaveAttribute("data-status-label", "live · sse");
        await expect(readyState).toHaveAttribute("title", /received 2, appended 2/);
        await expect(readyState).toHaveAttribute("title", /dropped 0, rejected 1, reconnects 0/);
        await expect(readyState).toHaveAttribute("title", /^((?!E2E_STREAM_SECRET).)*$/s);
        await expect(readyState).toHaveAttribute("aria-label", /live \(live · sse\):.*rejected 1/);
        await expect(readyState).toHaveAttribute("aria-label", /^((?!E2E_STREAM_SECRET).)*$/s);

        // Hover to display the state badge focus/hover state before taking full-window preview screenshot.
        await readyState.hover();

        const shotPath = process.env.WAVE15G_PRODUCERS_SHOT;
        if (shotPath) {
            await page.screenshot({ path: shotPath, fullPage: false });
        }

        expect(errors).toEqual([]);
    } finally {
        await readyProd.close();
        await failedProd.close();
    }
});
