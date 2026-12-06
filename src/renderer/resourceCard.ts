/**
 * Text of the Overview "Resource pressure" card. Kept pure so the choice of
 * device is unit-tested: the card shows the device under the most memory
 * pressure (not whichever device reported last), names it, and lists the
 * other devices compactly.
 */
import type { Metrics } from "../query/metrics";
import type { DeviceMemoryRecord } from "../query/sessionCounters";
import { fmtBytes, fmtPct } from "./format";

/** Other-device rows shown under the headline device; the rest are counted. */
export const MAX_OTHER_DEVICE_ROWS = 6;

const WARNING_FRACTION = 0.9;

export interface ResourceCardRow {
    deviceId: string | null;
    /** Device id and name, e.g. `gpu:1 AMD Radeon(TM) Graphics`. */
    label: string;
    /** `5% · 768.0 MiB / 15.9 GiB`. */
    text: string;
}

export interface ResourceCardModel {
    value: string;
    sub: string;
    evidence: string;
    /** `tone-warning` when the shown (highest-pressure) device is at or above 90%. */
    tone: string;
    /** device_id of the headline device; null when it has none or nothing was sampled. */
    shownDeviceId: string | null;
    /** The remaining devices, highest pressure first, at most MAX_OTHER_DEVICE_ROWS. */
    otherRows: ResourceCardRow[];
    /** Devices beyond the row cap. */
    hiddenDevices: number;
}

/** 0 discrete GPU, 1 integrated (shared-memory) GPU, 2 anything else such as host RAM. */
function deviceClassRank(d: DeviceMemoryRecord): number {
    if (d.isIntegratedUma === true) {
        return 1;
    }
    return d.isIntegratedUma === false || d.kind === "gpu" ? 0 : 2;
}

function deviceLabel(d: DeviceMemoryRecord): string {
    const parts = [d.deviceId, d.name].filter((p): p is string => p !== null);
    if (parts.length > 0) {
        return parts.join(" ");
    }
    return d.kind !== null ? `${d.kind} memory` : "unnamed device";
}

/**
 * Devices ordered by memory pressure, highest first. Ratios are compared as
 * the whole percentages the card prints, so two devices that read the same
 * are ordered by what matters next: the one holding the model, then discrete
 * before integrated before host memory, then the exact ratio, the newer
 * sample, and finally the key (so the order never depends on arrival order).
 */
export function rankDevicesByPressure(devices: readonly DeviceMemoryRecord[], modelDeviceIds?: ReadonlySet<string>): DeviceMemoryRecord[] {
    const holdsModel = (d: DeviceMemoryRecord) => (d.deviceId !== null && modelDeviceIds?.has(d.deviceId) === true ? 0 : 1);
    return [...devices].sort(
        (a, b) =>
            Math.round(b.latest.fraction * 100) - Math.round(a.latest.fraction * 100) ||
            holdsModel(a) - holdsModel(b) ||
            deviceClassRank(a) - deviceClassRank(b) ||
            b.latest.fraction - a.latest.fraction ||
            b.latest.monoNs - a.latest.monoNs ||
            (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
    );
}

/**
 * @param modelDeviceIds device ids that carry model weights; only breaks ties between equal percentages.
 */
export function resourceCardModel(res: Metrics["resources"], modelDeviceIds?: ReadonlySet<string>): ResourceCardModel {
    const ranked = rankDevicesByPressure(res.devices, modelDeviceIds);
    const shown = ranked[0];
    if (shown === undefined) {
        return {
            value: "—",
            sub: `pressure events ${res.pressureEvents}`,
            evidence: "unavailable · no device samples",
            tone: "",
            shownDeviceId: null,
            otherRows: [],
            hiddenDevices: 0,
        };
    }
    const usage = (d: DeviceMemoryRecord) => `${fmtBytes(d.latest.usedBytes)} / ${fmtBytes(d.latest.totalBytes)}`;
    const others = ranked.slice(1);
    const evidence = ["producer-reported", `device.memory.sample${shown.deviceId !== null ? ` ${shown.deviceId}` : ""}`];
    if (ranked.length > 1) {
        evidence.push(`highest of ${ranked.length} devices`);
    }
    return {
        value: `${fmtPct(shown.latest.fraction)} memory`,
        sub: `${deviceLabel(shown)} · ${usage(shown)} · peak ${fmtPct(shown.peak.fraction)} · compute ${fmtPct(res.latestComputeUtilization)} · pressure events ${res.pressureEvents}`,
        evidence: evidence.join(" · "),
        tone: shown.latest.fraction >= WARNING_FRACTION ? "tone-warning" : "",
        shownDeviceId: shown.deviceId,
        otherRows: others.slice(0, MAX_OTHER_DEVICE_ROWS).map((d) => ({
            deviceId: d.deviceId,
            label: deviceLabel(d),
            text: `${fmtPct(d.latest.fraction)} · ${usage(d)}`,
        })),
        hiddenDevices: Math.max(0, others.length - MAX_OTHER_DEVICE_ROWS),
    };
}
