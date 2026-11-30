import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { formatIssues, isLimitViolation, validateEvent } from "../../src/protocol/validate";
import { makeEvent } from "../helpers";

describe("validateEvent sequence safe-integer enforcement", () => {
    it("accepts 0 and Number.MAX_SAFE_INTEGER (2^53 - 1)", () => {
        expect(validateEvent(makeEvent({ sequence: 0 })).ok).toBe(true);
        expect(validateEvent(makeEvent({ sequence: Number.MAX_SAFE_INTEGER })).ok).toBe(true);
    });

    it.each([
        ["2^53", 2 ** 53],
        ["1e300", 1e300],
    ])("rejects unsafe integer sequence (%s) as a contract violation", (_label, sequence) => {
        const result = validateEvent(makeEvent({ sequence }));
        expect(result.ok).toBe(false);
        if (result.ok) {
            return;
        }
        expect(result.issues.map((i) => i.path)).toEqual(["sequence"]);
        expect(isLimitViolation(result.issues)).toBe(false);
        expect(formatIssues(result.issues)).toMatch(/^sequence: .*2\^53 - 1/);
    });

    it("rejects negative and fractional sequence values", () => {
        for (const bad of [-1, 1.5, Number.POSITIVE_INFINITY, Number.NaN]) {
            const result = validateEvent(makeEvent({ sequence: bad }));
            expect(result.ok).toBe(false);
        }
    });

    it("mirrors the safe-integer maximum for sequence in the JSON Schema", () => {
        const schema = JSON.parse(
            readFileSync(fileURLToPath(new URL("../../protocol/observatory-events.schema.json", import.meta.url)), "utf8"),
        ) as { properties: { sequence: { type?: string; minimum?: number; maximum?: number } } };
        expect(schema.properties.sequence.type).toBe("integer");
        expect(schema.properties.sequence.minimum).toBe(0);
        expect(schema.properties.sequence.maximum).toBe(Number.MAX_SAFE_INTEGER);
    });
});
