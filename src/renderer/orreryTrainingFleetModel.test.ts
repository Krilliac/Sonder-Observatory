import { describe, expect, it } from "vitest";
import {
    EXPERT_IDS,
    MAX_DISPLAY_LABEL_LENGTH,
    MAX_FLEET_GPUS,
    deriveOrreryTrainingFleet,
    formatEta,
    formatGpuTemperature,
    sanitizeDisplayText,
} from "./orreryTrainingFleetModel";

const sample = (id: string, tokensProcessed = 50, targetTokens = 100, tokensPerSecond = 10) => ({
    id, tokensProcessed, targetTokens, tokensPerSecond,
});
const completeCoverage = () => EXPERT_IDS.map((id) => sample(id));

describe("Orrery expert coverage and token rollups", () => {
    it("has exactly E0 through E31 in numeric order", () => {
        expect(EXPERT_IDS).toEqual(Array.from({ length: 32 }, (_, i) => `E${i}`));
        expect(new Set(EXPERT_IDS).size).toBe(32);
    });

    it("keeps missing experts visible without treating unknown counters as zero progress", () => {
        const fleet = deriveOrreryTrainingFleet({ experts: [] });
        expect(fleet.experts.map((expert) => expert.id)).toEqual(EXPERT_IDS);
        expect(fleet.experts.every((expert) => expert.progressPercent === null && expert.etaSeconds === null)).toBe(true);
        expect(fleet.knownExpertCount).toBe(0);
        expect(fleet.completedExpertCount).toBe(0);
        expect(fleet.tokensProcessed).toBe(0);
        expect(fleet.targetTokens).toBeNull();
        expect(fleet.progressPercent).toBeNull();
        expect(fleet.etaSeconds).toBeNull();
    });

    it("derives a row's progress and rounds its ETA upward", () => {
        const fleet = deriveOrreryTrainingFleet({ experts: [sample("E0", 25, 100, 8)] });
        expect(fleet.experts[0]?.progressPercent).toBe(25);
        expect(fleet.experts[0]?.etaSeconds).toBe(10);
        expect(fleet.knownExpertCount).toBe(1);
        expect(fleet.tokensProcessed).toBe(25);
        expect(fleet.progressPercent).toBeNull();
    });

    it("rolls up all 32 experts using token weights rather than averaging percentages", () => {
        const experts = completeCoverage();
        experts[0] = sample("E0", 0, 3100);
        const fleet = deriveOrreryTrainingFleet({ experts });
        expect(fleet.knownExpertCount).toBe(32);
        expect(fleet.tokensProcessed).toBe(1550);
        expect(fleet.targetTokens).toBe(6200);
        expect(fleet.progressPercent).toBe(25);
        expect(fleet.etaSeconds).toBe(310);
    });

    it("does not publish a fleet target or ETA when one expert is missing", () => {
        const fleet = deriveOrreryTrainingFleet({ experts: completeCoverage().slice(0, 31) });
        expect(fleet.knownExpertCount).toBe(31);
        expect(fleet.tokensProcessed).toBe(1550);
        expect(fleet.targetTokens).toBeNull();
        expect(fleet.progressPercent).toBeNull();
        expect(fleet.etaSeconds).toBeNull();
    });

    it("uses the final sample of a duplicate expert without double counting", () => {
        const fleet = deriveOrreryTrainingFleet({ experts: [sample("E0", 10), sample("E0", 70)] });
        expect(fleet.tokensProcessed).toBe(70);
        expect(fleet.knownExpertCount).toBe(1);
        expect(fleet.experts[0]?.progressPercent).toBe(70);
    });

    it("ignores out-of-roster and malformed expert ids", () => {
        const fleet = deriveOrreryTrainingFleet({ experts: [sample("E32", 999), sample("E-1", 999), sample("E00", 999), sample("e0", 999), sample("E31", 20)] });
        expect(fleet.tokensProcessed).toBe(20);
        expect(fleet.knownExpertCount).toBe(1);
        expect(fleet.experts[31]?.progressPercent).toBe(20);
    });

    it.each([null, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, Number.POSITIVE_INFINITY])("treats invalid processed counter %s as unavailable", (tokensProcessed) => {
        const fleet = deriveOrreryTrainingFleet({ experts: [{ ...sample("E0"), tokensProcessed }] });
        expect(fleet.experts[0]?.progressPercent).toBeNull();
        expect(fleet.experts[0]?.etaSeconds).toBeNull();
        expect(fleet.knownExpertCount).toBe(0);
        expect(fleet.tokensProcessed).toBe(0);
    });

    it.each([null, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, Number.POSITIVE_INFINITY])("treats invalid target %s as unavailable", (targetTokens) => {
        const fleet = deriveOrreryTrainingFleet({ experts: [{ ...sample("E0"), targetTokens }] });
        expect(fleet.experts[0]?.progressPercent).toBeNull();
        expect(fleet.experts[0]?.etaSeconds).toBeNull();
        expect(fleet.targetTokens).toBeNull();
    });

    it("preserves reported processed tokens when an expert target is unavailable", () => {
        const fleet = deriveOrreryTrainingFleet({ experts: [{ ...sample("E0"), targetTokens: null }] });
        expect(fleet.tokensProcessed).toBe(50);
        expect(fleet.knownExpertCount).toBe(0);
        expect(fleet.experts[0]?.progressPercent).toBeNull();
    });

    it("lets an unavailable latest sample clear an earlier valid expert reading", () => {
        const fleet = deriveOrreryTrainingFleet({ experts: [sample("E0"), { ...sample("E0"), tokensProcessed: null }] });
        expect(fleet.tokensProcessed).toBe(0);
        expect(fleet.knownExpertCount).toBe(0);
        expect(fleet.experts[0]?.progressPercent).toBeNull();
    });

    it("caps overrun progress without dropping observed processed tokens", () => {
        const experts = EXPERT_IDS.map((id) => sample(id, 150, 100, 0));
        const fleet = deriveOrreryTrainingFleet({ experts });
        expect(fleet.tokensProcessed).toBe(4800);
        expect(fleet.progressPercent).toBe(100);
        expect(fleet.experts.every((expert) => expert.progressPercent === 100)).toBe(true);
        expect(fleet.completedExpertCount).toBe(32);
        expect(fleet.etaSeconds).toBe(0);
    });

    it("excludes complete experts' rates from remaining-work ETA", () => {
        const experts = EXPERT_IDS.map((id) => sample(id, 100, 100, 10000));
        experts[0] = sample("E0", 0, 100, 3);
        const fleet = deriveOrreryTrainingFleet({ experts });
        expect(fleet.completedExpertCount).toBe(31);
        expect(fleet.experts[0]?.etaSeconds).toBe(34);
        expect(fleet.etaSeconds).toBe(34);
    });

    it("projects parallel fleet completion from the slowest unfinished expert", () => {
        const experts = EXPERT_IDS.map((id) => sample(id, 100, 100, 0));
        experts[0] = sample("E0", 0, 100, 1);
        experts[1] = sample("E1", 0, 100, 100);
        const fleet = deriveOrreryTrainingFleet({ experts });
        expect(fleet.experts[0]?.etaSeconds).toBe(100);
        expect(fleet.experts[1]?.etaSeconds).toBe(1);
        expect(fleet.etaSeconds).toBe(100);
    });

    it.each([undefined, null, 0, -1, Number.NaN, Number.POSITIVE_INFINITY])("withholds ETA for an incomplete expert with rate %s", (tokensPerSecond) => {
        const experts = completeCoverage().map((expert) => ({ ...expert, tokensPerSecond: expert.tokensPerSecond as number | null | undefined }));
        experts[0] = { ...sample("E0"), tokensPerSecond };
        const fleet = deriveOrreryTrainingFleet({ experts });
        expect(fleet.experts[0]?.etaSeconds).toBeNull();
        expect(fleet.etaSeconds).toBeNull();
        expect(fleet.progressPercent).toBe(50);
    });

    it("keeps positive remaining work above a zero-second ETA at extreme finite rates", () => {
        const experts = EXPERT_IDS.map((id) => sample(id, 0, 1, Number.MAX_VALUE));
        const fleet = deriveOrreryTrainingFleet({ experts });
        expect(fleet.experts.every((expert) => expert.etaSeconds === 1)).toBe(true);
        expect(fleet.etaSeconds).toBe(1);
        expect(fleet.completedExpertCount).toBe(0);
    });

    it("withholds row and fleet ETAs when finite rates imply an unrepresentable duration", () => {
        const experts = EXPERT_IDS.map((id) => sample(id, 0, 1, Number.MIN_VALUE));
        const fleet = deriveOrreryTrainingFleet({ experts });
        expect(fleet.experts.every((expert) => expert.etaSeconds === null)).toBe(true);
        expect(fleet.etaSeconds).toBeNull();
        expect(fleet.progressPercent).toBe(0);
    });

    it("withholds an unsafe processed-token sum while retaining valid expert rows", () => {
        const experts = EXPERT_IDS.map((id) => sample(id, Number.MAX_SAFE_INTEGER, 100, 0));
        const fleet = deriveOrreryTrainingFleet({ experts });
        expect(fleet.tokensProcessed).toBeNull();
        expect(fleet.completedExpertCount).toBe(32);
        expect(fleet.experts.every((expert) => expert.tokensProcessed === Number.MAX_SAFE_INTEGER && expert.progressPercent === 100)).toBe(true);
    });

    it("withholds unsafe target rollups while retaining a valid parallel completion estimate", () => {
        const experts = EXPERT_IDS.map((id) => sample(id, 0, Number.MAX_SAFE_INTEGER, 1));
        const fleet = deriveOrreryTrainingFleet({ experts });
        expect(fleet.knownExpertCount).toBe(32);
        expect(fleet.tokensProcessed).toBe(0);
        expect(fleet.targetTokens).toBeNull();
        expect(fleet.progressPercent).toBeNull();
        expect(fleet.etaSeconds).toBe(Number.MAX_SAFE_INTEGER);
        expect(fleet.experts.every((expert) => expert.targetTokens === Number.MAX_SAFE_INTEGER && expert.progressPercent === 0)).toBe(true);
    });

    it("does not mutate a frozen input snapshot or its rows", () => {
        const expert = Object.freeze(sample("E0"));
        const snapshot = Object.freeze({ experts: Object.freeze([expert]) });
        expect(() => deriveOrreryTrainingFleet(snapshot)).not.toThrow();
        expect(snapshot.experts[0]).toEqual(sample("E0"));
    });
});

describe("GPU temperature and ETA presentation", () => {
    it.each([[0, "0°C / 32°F"], [37.5, "37.5°C / 99.5°F"], [100, "100°C / 212°F"]] as const)("formats %s Celsius in both units", (input, expected) => {
        expect(formatGpuTemperature(input)).toBe(expected);
    });

    it.each([null, undefined, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])("keeps unavailable temperature %s visibly unknown", (input) => {
        expect(formatGpuTemperature(input)).toBe("—");
    });

    it("withholds extreme Celsius readings whose conversion or decimal rounding overflows", () => {
        expect(formatGpuTemperature(Number.MAX_VALUE)).toBe("—");
        expect(formatGpuTemperature(Number.MAX_VALUE / 10)).toBe("—");
    });

    it("preserves independent GPU labels and temperatures", () => {
        const fleet = deriveOrreryTrainingFleet({ experts: [], gpus: [
            { id: "main", label: "Main", temperatureC: 60 },
            { id: "node1", label: "Node1", temperatureC: null },
        ] });
        expect(fleet.gpus.map((gpu) => [gpu.id, gpu.label, gpu.temperature])).toEqual([
            ["main", "Main", "60°C / 140°F"], ["node1", "Node1", "—"],
        ]);
    });

    it("sanitizes direct GPU labels (including U+061C and astral surrogate boundaries) and caps distinct GPUs at 32", () => {
        const astralBoundaryLabel = `${"A".repeat(MAX_DISPLAY_LABEL_LENGTH - 1)}🔥extra`;
        const clean = sanitizeDisplayText(`\u061C\u202E${astralBoundaryLabel}\uD800`);
        expect(clean).not.toBeNull();
        expect(clean).not.toContain("\u061C");
        expect(clean).not.toContain("\u202E");
        expect(Array.from(clean!).length).toBe(MAX_DISPLAY_LABEL_LENGTH);
        expect(clean!.endsWith("🔥")).toBe(true);
        expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(clean!)).toBe(false);

        const manyGpus = Array.from({ length: 120 }, (_, i) => ({
            id: `gpu:${i}`,
            label: `GPU\u061C\u202E #${i}`,
            temperatureC: 50,
        }));
        manyGpus.push({ id: "gpu:0", label: "Main\u061C RTX 5070 Ti", temperatureC: 65 });
        const fleet = deriveOrreryTrainingFleet({ experts: [], gpus: manyGpus });
        expect(fleet.gpus).toHaveLength(MAX_FLEET_GPUS);
        expect(fleet.gpus[0]).toEqual({
            id: "gpu:0",
            label: "Main RTX 5070 Ti",
            temperature: "65°C / 149°F",
        });
    });

    it.each([null, undefined, -1, Number.NaN, Number.POSITIVE_INFINITY])("does not show an ETA for %s seconds", (input) => {
        expect(formatEta(input)).toBe("—");
    });

    it.each([[0, "0s"], [0.1, "1s"], [59.1, "1m 0s"], [61, "1m 1s"], [3600, "1h 0m"], [86400, "1d 0h"]] as const)("formats %s seconds at duration boundaries", (input, expected) => {
        expect(formatEta(input)).toBe(expected);
    });
});
