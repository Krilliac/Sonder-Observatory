import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { LiveIngestClient } from "../src/ingest/live/client";
import type { ObservatoryEvent } from "../src/protocol/events";
import { formatIssues, isLimitViolation, validateEvent } from "../src/protocol/validate";
import { parseNdjson, type RejectedLine } from "../src/recording/ndjson";
import { makeEvent } from "./helpers";

/**
 * The envelope's mono_ns range (protocol/observatory-events.schema.json,
 * docs/telemetry-schema.md "Clock", docs/DECISIONS.md 2026-11-28): an event
 * whose mono_ns is above 2^53 - 1 is rejected. On a since-boot clock that is
 * every event from a host that has been up for more than about 104 days.
 * These tests pin what the documents say happens to such a producer.
 */

/** 2^53 ns in days: where a since-boot nanosecond clock leaves the range. */
const LIMIT_DAYS = 2 ** 53 / 1e9 / 86_400;

/** A wire line as a long-uptime producer writes it: digits, not a JS number. */
function wireLine(monoNsDigits: string, overrides: Partial<ObservatoryEvent> = {}): string {
    const line = JSON.stringify(makeEvent({ ...overrides, mono_ns: 1 }));
    const marked = line.replace('"mono_ns":1,', `"mono_ns":${monoNsDigits},`);
    expect(marked).not.toBe(line);
    return marked;
}

describe("mono_ns range: validator", () => {
    it("the limit is about 104 days of nanoseconds", () => {
        expect(LIMIT_DAYS).toBeGreaterThan(104);
        expect(LIMIT_DAYS).toBeLessThan(105);
    });

    it("names the field and the limit in the rejection reason", () => {
        const result = validateEvent({ ...makeEvent(), mono_ns: 2 ** 53 });
        expect(result.ok).toBe(false);
        if (result.ok) {
            return;
        }
        expect(result.issues.map((i) => i.path)).toEqual(["mono_ns"]);
        expect(formatIssues(result.issues)).toMatch(/^mono_ns: .*2\^53 - 1/);
        expect(formatIssues(result.issues)).toMatch(/104 days/);
    });

    it("is a contract rejection, not a size/complexity limit violation", () => {
        const result = validateEvent({ ...makeEvent(), mono_ns: 2 ** 53 });
        expect(result.ok).toBe(false);
        expect(result.ok ? true : isLimitViolation(result.issues)).toBe(false);
    });

    it.each([
        ["2^53 - 1", "9007199254740991", true],
        ["2^53", "9007199254740992", false],
        // Not representable: JSON.parse rounds it to 2^53, which is rejected.
        ["2^53 + 1", "9007199254740993", false],
        // About 150 days of uptime in nanoseconds.
        ["150 days", "12960000000000000", false],
    ])("decides on the parsed wire value (%s)", (_label, digits, accepted) => {
        expect(validateEvent(JSON.parse(wireLine(digits))).ok).toBe(accepted);
    });
});

describe("mono_ns range: documents", () => {
    const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");

    it("the envelope schema states the maximum", () => {
        const schema = JSON.parse(read("../protocol/observatory-events.schema.json")) as {
            properties: { mono_ns: { maximum?: number; description?: string } };
        };
        expect(schema.properties.mono_ns.maximum).toBe(Number.MAX_SAFE_INTEGER);
        expect(schema.properties.mono_ns.description).toMatch(/rejected/);
    });

    it("the telemetry schema doc states the rejection, not a precision loss", () => {
        const doc = read("../docs/telemetry-schema.md");
        const row = doc.split("\n").find((line) => line.startsWith("| `mono_ns` |"));
        expect(row).toBeDefined();
        expect(row).toMatch(/rejected/);
        expect(row).toMatch(/104 days/);
        expect(doc).not.toMatch(/lose precision in JS/);
        expect(doc).not.toMatch(/documented rather than changed/);
    });
});

describe("mono_ns range: recordings", () => {
    it("lists each out-of-range line as rejected and keeps the others", () => {
        const text = [
            wireLine("9007199254740991", { event_id: "in-range" }),
            wireLine("9007199254740992", { event_id: "at-2^53" }),
            wireLine("12960000000000000", { event_id: "day-150" }),
        ].join("\n");
        const parsed = parseNdjson(text);
        expect(parsed.events.map((e) => e.event_id)).toEqual(["in-range"]);
        expect(parsed.rejected.map((r) => r.line)).toEqual([2, 3]);
        for (const line of parsed.rejected) {
            expect(line.reason).toMatch(/^mono_ns: .*2\^53 - 1/);
        }
    });
});

describe("mono_ns range: live producer on a long-uptime host", () => {
    const clients: LiveIngestClient[] = [];
    afterEach(async () => {
        await Promise.all(clients.splice(0).map((c) => c.stop()));
    });

    it("stays connected, appends nothing and counts every event as rejected", async () => {
        const lines = 8;
        const wire = Array.from({ length: lines }, (_, i) =>
            `${wireLine(String(12_960_000_000_000_000 + i * 2), { event_id: `up-${i}`, sequence: i })}\n`,
        ).join("");
        const appended: ObservatoryEvent[] = [];
        const rejected: RejectedLine[] = [];
        const client = new LiveIngestClient({
            url: "http://127.0.0.1:11437/events",
            transport: "ndjson",
            discover: false,
            reconnect: false,
            // Fewer than the lines sent: a limit violation would have disconnected.
            maxLimitViolations: 3,
            flushIntervalMs: 1,
            fetch: async () =>
                new Response(
                    // The stream is left open, as a running producer's is.
                    new ReadableStream<Uint8Array>({
                        start(controller) {
                            controller.enqueue(new TextEncoder().encode(wire));
                        },
                    }),
                    { status: 200, headers: { "content-type": "application/x-ndjson" } },
                ),
            sink: {
                append: (events) => {
                    appended.push(...events);
                },
                addRejected: (batch) => rejected.push(...batch),
            },
        });
        clients.push(client);
        client.start();
        await expect.poll(() => client.status.rejected).toBe(lines);
        await client.flush();
        expect(client.status.state).toBe("open");
        expect(client.status.received).toBe(0);
        expect(client.status.appended).toBe(0);
        expect(client.status.lastError).toBeNull();
        expect(appended).toEqual([]);
        expect(rejected).toHaveLength(lines);
        for (const line of rejected) {
            expect(line.reason).toMatch(/^mono_ns: .*2\^53 - 1/);
        }
    });
});
