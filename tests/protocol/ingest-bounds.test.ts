import { afterEach, describe, expect, it } from "vitest";
import { LiveIngestClient } from "../../src/ingest/live/client";
import {
    MAX_ATTRIBUTE_ARRAY_LENGTH,
    MAX_ATTRIBUTE_DEPTH,
    MAX_ATTRIBUTE_NODES,
    MAX_ATTRIBUTE_STRING_LENGTH,
    type ObservatoryEvent,
} from "../../src/protocol/events";
import { estimateEventBytes, estimateObjectBytes } from "../../src/protocol/size";
import { isLimitViolation, validateEvent } from "../../src/protocol/validate";
import { loadRecording, RECORDING_FORMAT } from "../../src/recording/sobs";
import { makeEvent } from "../helpers";

function wrapArrays(levels: number, leaf: unknown): unknown {
    let cur: unknown = leaf;
    for (let i = 0; i < levels; i += 1) {
        cur = [cur];
    }
    return cur;
}

describe("M09-01: additive field validation limits and deep byte estimation", () => {
    describe("validateEvent bounds additive fields and producer strings", () => {
        it("rejects deeply nested additive fields on root, producer, and sampling as limit violations", () => {
            const deepPayload = wrapArrays(18, "x".repeat(50_000));

            const rootRes = validateEvent({ ...makeEvent(), extra_payload: deepPayload });
            expect(rootRes.ok).toBe(false);
            if (!rootRes.ok) {
                expect(isLimitViolation(rootRes.issues)).toBe(true);
            }

            const prodRes = validateEvent(
                makeEvent({ producer: { name: "p", version: "1", node_id: "n", extra_payload: deepPayload } }),
            );
            expect(prodRes.ok).toBe(false);
            if (!prodRes.ok) {
                expect(isLimitViolation(prodRes.issues)).toBe(true);
                expect(prodRes.issues.some((i) => i.path.startsWith("producer.extra_payload"))).toBe(true);
            }

            const sampRes = validateEvent(
                makeEvent({ sampling: { level: "standard", extra_payload: deepPayload } }),
            );
            expect(sampRes.ok).toBe(false);
            if (!sampRes.ok) {
                expect(isLimitViolation(sampRes.issues)).toBe(true);
                expect(sampRes.issues.some((i) => i.path.startsWith("sampling.extra_payload"))).toBe(true);
            }
        });

        it("enforces MAX_ATTRIBUTE_DEPTH, array length, string length, and key length on additive fields", () => {
            // Depth boundary: MAX_ATTRIBUTE_DEPTH nested containers allowed, +1 rejected.
            expect(validateEvent({ ...makeEvent(), extra: wrapArrays(MAX_ATTRIBUTE_DEPTH, "ok") }).ok).toBe(true);
            const tooDeep = validateEvent({ ...makeEvent(), extra: wrapArrays(MAX_ATTRIBUTE_DEPTH + 1, "ok") });
            expect(tooDeep.ok).toBe(false);
            if (!tooDeep.ok) {
                expect(isLimitViolation(tooDeep.issues)).toBe(true);
            }

            // Array length boundary.
            const overArr = Array.from({ length: MAX_ATTRIBUTE_ARRAY_LENGTH + 1 }, (_, i) => i);
            const arrRes = validateEvent({ ...makeEvent(), extra: overArr });
            expect(arrRes.ok).toBe(false);
            if (!arrRes.ok) {
                expect(isLimitViolation(arrRes.issues)).toBe(true);
            }

            // String value and property name length boundaries.
            const overStr = "s".repeat(MAX_ATTRIBUTE_STRING_LENGTH + 1);
            const valRes = validateEvent({ ...makeEvent(), extra: overStr });
            expect(valRes.ok).toBe(false);
            if (!valRes.ok) {
                expect(isLimitViolation(valRes.issues)).toBe(true);
            }

            const keyRes = validateEvent({ ...makeEvent(), [overStr]: 1 });
            expect(keyRes.ok).toBe(false);
            if (!keyRes.ok) {
                expect(isLimitViolation(keyRes.issues)).toBe(true);
            }
        });

        it("enforces a shared per-event node budget across attributes and additive fields", () => {
            const attrs: Record<string, number> = {};
            for (let i = 0; i < 200; i += 1) {
                attrs[`a${i}`] = i;
            }
            const okExtras: Record<string, number> = {};
            for (let i = 0; i < MAX_ATTRIBUTE_NODES - 200; i += 1) {
                okExtras[`e${i}`] = i;
            }
            expect(validateEvent({ ...makeEvent({ attributes: attrs }), ...okExtras }).ok).toBe(true);

            const overShared = validateEvent({
                ...makeEvent({
                    attributes: attrs,
                    producer: { name: "p", version: "1", node_id: "n", pExtra: 1 },
                }),
                ...okExtras,
            });
            expect(overShared.ok).toBe(false);
            if (!overShared.ok) {
                expect(isLimitViolation(overShared.issues)).toBe(true);
            }
        });

        it("enforces MAX_ATTRIBUTE_STRING_LENGTH on known producer string fields and wall_time", () => {
            const over = "p".repeat(MAX_ATTRIBUTE_STRING_LENGTH + 1);
            for (const field of ["name", "version", "node_id", "instance_id", "role", "stream"] as const) {
                const res = validateEvent(
                    makeEvent({
                        producer: { name: "p", version: "1", node_id: "n", [field]: over },
                    }),
                );
                expect(res.ok, `producer.${field} should be rejected`).toBe(false);
                if (!res.ok) {
                    expect(isLimitViolation(res.issues), `producer.${field} should be limit violation`).toBe(true);
                    expect(res.issues.some((i) => i.path === `producer.${field}`)).toBe(true);
                }
            }

            const longWall = `2026-09-26T08:00:00.${"0".repeat(MAX_ATTRIBUTE_STRING_LENGTH)}Z`;
            const wallRes = validateEvent(makeEvent({ wall_time: longWall }));
            expect(wallRes.ok).toBe(false);
            if (!wallRes.ok) {
                expect(isLimitViolation(wallRes.issues)).toBe(true);
                expect(wallRes.issues.some((i) => i.path === "wall_time")).toBe(true);
            }
        });

        it("still accepts valid bounded additive fields untouched", () => {
            const input = {
                ...makeEvent({
                    producer: { name: "p", version: "1", node_id: "n", build_sha: "abc123" },
                    sampling: { level: "standard", sampled: true, policy_note: "ok" },
                }),
                span_id: "sp_1",
                future_field: { nested: [1, 2, 3] },
            };
            const res = validateEvent(input);
            expect(res.ok).toBe(true);
            if (res.ok) {
                expect(res.event).toBe(input);
            }
        });
    });

    describe("estimateEventBytes and estimateObjectBytes do not drop payloads past depth 16", () => {
        it("accurately accounts for strings and arrays wrapped past depth 16", () => {
            const deepStr = wrapArrays(18, "a".repeat(200_000));
            const evStr = { ...makeEvent(), extra_payload: deepStr } as ObservatoryEvent;
            expect(estimateEventBytes(evStr)).toBeGreaterThanOrEqual(400_000);

            const deepArr = wrapArrays(18, Array.from({ length: 10_000 }, () => "abcd"));
            const evArr = { ...makeEvent(), extra_payload: deepArr } as ObservatoryEvent;
            expect(estimateEventBytes(evArr)).toBeGreaterThanOrEqual(400_000);

            const deepManifest: Record<string, unknown> = {
                format: RECORDING_FORMAT,
                nested: wrapArrays(25, "m".repeat(100_000)),
            };
            expect(estimateObjectBytes(deepManifest)).toBeGreaterThanOrEqual(200_000);
        });

        it("handles cyclic objects without throwing and honours optional minBytes floor", () => {
            const cyclic: Record<string, unknown> = { label: "x".repeat(100) };
            cyclic.self = cyclic;
            const est = estimateObjectBytes(cyclic);
            expect(Number.isFinite(est)).toBe(true);
            expect(est).toBeGreaterThan(200);

            const small = makeEvent();
            expect(estimateEventBytes(small, 50_000)).toBe(50_000);
        });
    });

    describe("recording and live ingest enforcement", () => {
        const clients: LiveIngestClient[] = [];
        afterEach(async () => {
            await Promise.all(clients.splice(0).map((c) => c.stop()));
        });

        it("rejects deep additive payload events in loadRecording and budgets deep manifests", () => {
            const hostile = JSON.stringify({
                ...makeEvent(),
                extra_payload: wrapArrays(18, "z".repeat(200_000)),
            });
            const loaded = loadRecording(`${hostile}\n`);
            expect(loaded.events).toHaveLength(0);
            expect(loaded.rejected).toHaveLength(1);

            const deepManifestLine = JSON.stringify({
                format: RECORDING_FORMAT,
                blob: wrapArrays(20, "m".repeat(50_000)),
            });
            const trunc = loadRecording(`${deepManifestLine}\n${JSON.stringify(makeEvent())}\n`, {
                maxHeapBytes: 50_000,
            });
            expect(trunc.events).toHaveLength(0);
            expect(trunc.truncated?.reason).toBe("heap-budget");
        });

        it("disconnects a live producer repeatedly sending oversized additive payloads", async () => {
            const badLine = JSON.stringify({
                ...makeEvent(),
                extra_payload: wrapArrays(18, "x".repeat(50_000)),
            });
            const body = `${badLine}\n${badLine}\n${badLine}\n${badLine}\n`;
            const client = new LiveIngestClient({
                url: "http://127.0.0.1:11437/events",
                transport: "ndjson",
                discover: false,
                reconnect: true,
                maxLimitViolations: 2,
                flushIntervalMs: 1,
                fetch: async () =>
                    new Response(body, { status: 200, headers: { "content-type": "application/x-ndjson" } }),
                sink: { append: () => undefined },
            });
            clients.push(client);
            client.start();
            await expect.poll(() => client.status.state).toBe("failed");
            expect(client.status.lastError).toMatch(/disconnected producer after 2 telemetry limit violations/);
            expect(client.status.retryInMs).toBeNull();
        });
    });
});
