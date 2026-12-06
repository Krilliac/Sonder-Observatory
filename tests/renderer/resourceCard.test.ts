/**
 * Overview "Resource pressure" card: the card shows the device under the most
 * memory pressure, not whichever device reported last, and names it.
 */
import { describe, expect, it } from "vitest";
import type { ObservatoryEvent } from "../../src/protocol/events";
import { deriveMetrics } from "../../src/query/metrics";
import { MAX_OTHER_DEVICE_ROWS, modelDeviceKey, resourceCardModel } from "../../src/renderer/resourceCard";

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
const WALL = "2026-12-06T08:00:00.000Z";

function mem(seq: number, deviceId: string | null, attributes: Record<string, unknown>, monoNs = seq * 1_000_000, nodeId = "main"): ObservatoryEvent {
    const e: ObservatoryEvent = {
        schema: "sonder.observatory.event/1",
        event_id: `ev-${seq}`,
        sequence: seq,
        event_type: "device.memory.sample",
        wall_time: WALL,
        mono_ns: monoNs,
        session_id: "ses-resource-card",
        producer: { name: "sonder-inference", version: "0.4.0", node_id: nodeId },
        attributes,
    };
    if (deviceId !== null) {
        e.device_id = deviceId;
    }
    return e;
}

const discrete = (seq: number, usedBytes: number, monoNs?: number, nodeId?: string) =>
    mem(
        seq,
        "gpu:0",
        { kind: "gpu", name: "NVIDIA GeForce RTX 5070 Ti", is_integrated_uma: false, used_bytes: usedBytes, total_bytes: 16 * GIB },
        monoNs,
        nodeId,
    );
/** Node1's own gpu:0: same device id as the main PC's card, on another node. */
const node1Gpu = (seq: number, usedBytes: number, monoNs?: number) =>
    mem(seq, "gpu:0", { kind: "gpu", name: "AMD Radeon RX 9060 XT", is_integrated_uma: false, used_bytes: usedBytes, total_bytes: 16 * GIB }, monoNs, "node1");
const integrated = (seq: number, usedBytes: number, monoNs?: number) =>
    mem(seq, "gpu:1", { kind: "gpu", name: "AMD Radeon(TM) Graphics", is_integrated_uma: true, used_bytes: usedBytes, total_bytes: 16 * GIB }, monoNs);

describe("deriveMetrics resources.devices", () => {
    it("keeps the latest sample of every device, in first-seen order", () => {
        const m = deriveMetrics([discrete(1, 8 * GIB), integrated(2, 1 * GIB), discrete(3, 12 * GIB)]);
        expect(m.resources.devices.map((d) => [d.deviceId, d.latest.usedBytes, d.peak.usedBytes, d.samples])).toEqual([
            ["gpu:0", 12 * GIB, 12 * GIB, 2],
            ["gpu:1", 1 * GIB, 1 * GIB, 1],
        ]);
    });

    it("is a snapshot: a later prefix does not change an earlier result", () => {
        const events = [discrete(1, 8 * GIB), discrete(2, 12 * GIB)];
        const first = deriveMetrics(events.slice(0, 1));
        deriveMetrics(events);
        expect(first.resources.devices[0]!.latest.usedBytes).toBe(8 * GIB);
    });

    it("keeps the same device id on two nodes as two devices", () => {
        const m = deriveMetrics([discrete(1, 13 * GIB), node1Gpu(2, 2 * GIB), discrete(3, 12 * GIB)]);
        expect(m.resources.devices.map((d) => [d.nodeId, d.deviceId, d.latest.usedBytes, d.samples])).toEqual([
            ["main", "gpu:0", 12 * GIB, 2],
            ["node1", "gpu:0", 2 * GIB, 1],
        ]);
    });
});

describe("resourceCardModel", () => {
    it("shows the loaded discrete GPU when the idle integrated GPU reported last at the same time (live repro)", () => {
        // Same mono_ns and wall_time for both devices; the integrated GPU is the later event.
        const m = deriveMetrics([discrete(1, 13 * GIB, 5_000_000), integrated(2, 768 * MIB, 5_000_000)]);
        const card = resourceCardModel(m.resources);

        expect(card.shownDeviceId).toBe("gpu:0");
        expect(card.value).toBe("81% memory");
        expect(card.sub).toContain("gpu:0 NVIDIA GeForce RTX 5070 Ti");
        expect(card.sub).toContain("13.0 GiB / 16.0 GiB");
        expect(card.evidence).toBe("producer-reported · device.memory.sample gpu:0 · highest of 2 devices");
        expect(card.otherRows).toEqual([
            { nodeId: "main", deviceId: "gpu:1", label: "gpu:1 AMD Radeon(TM) Graphics", text: "5% · 768.0 MiB / 16.0 GiB" },
        ]);
        expect(card.hiddenDevices).toBe(0);
    });

    it("does not depend on which device reported last", () => {
        const a = resourceCardModel(deriveMetrics([discrete(1, 13 * GIB), integrated(2, 768 * MIB)]).resources);
        const b = resourceCardModel(deriveMetrics([integrated(1, 768 * MIB), discrete(2, 13 * GIB)]).resources);
        expect(a.shownDeviceId).toBe("gpu:0");
        expect(b.shownDeviceId).toBe("gpu:0");
        expect(b.value).toBe(a.value);
    });

    it("follows the pressure when it moves to another device", () => {
        const m = deriveMetrics([discrete(1, 13 * GIB), integrated(2, 768 * MIB), discrete(3, 2 * GIB), integrated(4, 15 * GIB)]);
        const card = resourceCardModel(m.resources);
        expect(card.shownDeviceId).toBe("gpu:1");
        expect(card.value).toBe("94% memory");
        expect(card.tone).toBe("tone-warning");
        // Peak is the shown device's own peak, not another device's.
        expect(card.sub).toContain("peak 94%");
        expect(card.otherRows.map((r) => r.deviceId)).toEqual(["gpu:0"]);
    });

    it("warns when any device is at or above 90%, even if it did not report last", () => {
        const card = resourceCardModel(deriveMetrics([discrete(1, 15 * GIB), integrated(2, 1 * GIB)]).resources);
        expect(card.tone).toBe("tone-warning");
        expect(resourceCardModel(deriveMetrics([discrete(1, 8 * GIB), integrated(2, 1 * GIB)]).resources).tone).toBe("");
    });

    it("warns for a device at or above 90% that loses the headline to a tie on the printed percentage", () => {
        // Both print 90%: gpu:0 is over the line without the model, gpu:2 is just under it and holds the model.
        const total = 1000 * MIB;
        const over = mem(1, "gpu:0", { kind: "gpu", is_integrated_uma: false, used_bytes: 904 * MIB, total_bytes: total });
        const under = mem(2, "gpu:2", { kind: "gpu", is_integrated_uma: false, used_bytes: 898 * MIB, total_bytes: total });
        const card = resourceCardModel(deriveMetrics([over, under]).resources, new Set([modelDeviceKey("main", "gpu:2")]));
        expect(card.shownDeviceId).toBe("gpu:2");
        expect(card.value).toBe("90% memory");
        expect(card.otherRows.map((r) => r.text)).toEqual(["90% · 904.0 MiB / 1000.0 MiB"]);
        expect(card.tone).toBe("tone-warning");
    });

    it("keeps two nodes that both report gpu:0 apart and names the node (main + Node1)", () => {
        // Node1's idle gpu:0 reports last; the main PC's gpu:0 is the one under pressure.
        const m = deriveMetrics([discrete(1, 13 * GIB, 5_000_000), node1Gpu(2, 2 * GIB, 5_000_000)]);
        const card = resourceCardModel(m.resources);
        expect(card.shownNodeId).toBe("main");
        expect(card.shownDeviceId).toBe("gpu:0");
        expect(card.value).toBe("81% memory");
        expect(card.sub).toContain("gpu:0 NVIDIA GeForce RTX 5070 Ti on main · 13.0 GiB / 16.0 GiB · peak 81%");
        expect(card.evidence).toBe("producer-reported · device.memory.sample gpu:0 on main · highest of 2 devices");
        expect(card.otherRows).toEqual([
            { nodeId: "node1", deviceId: "gpu:0", label: "gpu:0 AMD Radeon RX 9060 XT on node1", text: "13% · 2.0 GiB / 16.0 GiB" },
        ]);
    });

    it("matches the model to its own node when two nodes share a device id", () => {
        const m = deriveMetrics([discrete(1, 8 * GIB, 7_000_000), node1Gpu(2, 8 * GIB, 7_000_000)]);
        expect(resourceCardModel(m.resources, new Set([modelDeviceKey("main", "gpu:0")])).shownNodeId).toBe("main");
        expect(resourceCardModel(m.resources, new Set([modelDeviceKey("node1", "gpu:0")])).shownNodeId).toBe("node1");
    });

    it("prefers a discrete GPU over an integrated one and host RAM when the shown percentages tie", () => {
        const half = 8 * GIB;
        const events = [
            mem(1, "cpu", { kind: "cpu", used_bytes: half, total_bytes: 16 * GIB }),
            integrated(2, half),
            discrete(3, half),
            mem(4, "cpu", { kind: "cpu", used_bytes: half + MIB, total_bytes: 16 * GIB }),
        ];
        const card = resourceCardModel(deriveMetrics(events).resources);
        // The host RAM ratio is higher by a hair but prints as the same 50%.
        expect(card.shownDeviceId).toBe("gpu:0");
        expect(card.otherRows.map((r) => r.deviceId)).toEqual(["gpu:1", "cpu"]);
    });

    it("prefers the device that holds the model when the shown percentages tie", () => {
        // Same class, same ratio, same sample time: without the model hint only the key decides.
        const second = (usedBytes: number) =>
            mem(2, "gpu:2", { kind: "gpu", name: "Second discrete", is_integrated_uma: false, used_bytes: usedBytes, total_bytes: 16 * GIB }, 7_000_000);
        const m = deriveMetrics([discrete(1, 8 * GIB, 7_000_000), second(8 * GIB)]);
        expect(resourceCardModel(m.resources).shownDeviceId).toBe("gpu:0");
        expect(resourceCardModel(m.resources, new Set([modelDeviceKey("main", "gpu:2")])).shownDeviceId).toBe("gpu:2");
        // Holding the model never outranks a higher ratio.
        const loaded = deriveMetrics([discrete(1, 12 * GIB), second(8 * GIB)]);
        expect(resourceCardModel(loaded.resources, new Set([modelDeviceKey("main", "gpu:2")])).shownDeviceId).toBe("gpu:0");
    });

    it("keeps the single-device card as it was, with no device list", () => {
        const card = resourceCardModel(deriveMetrics([discrete(1, 4 * GIB)]).resources);
        expect(card.value).toBe("25% memory");
        expect(card.sub).toBe("gpu:0 NVIDIA GeForce RTX 5070 Ti · 4.0 GiB / 16.0 GiB · peak 25% · compute — · pressure events 0");
        expect(card.evidence).toBe("producer-reported · device.memory.sample gpu:0");
        expect(card.otherRows).toEqual([]);
    });

    it("labels a device without an id or a name by its kind", () => {
        const card = resourceCardModel(deriveMetrics([mem(1, null, { kind: "cpu", used_bytes: 4 * GIB, total_bytes: 16 * GIB })]).resources);
        expect(card.shownDeviceId).toBeNull();
        expect(card.sub.startsWith("cpu memory · 4.0 GiB / 16.0 GiB")).toBe(true);
        expect(card.evidence).toBe("producer-reported · device.memory.sample");
    });

    it("says so when there are no device samples", () => {
        const card = resourceCardModel(deriveMetrics([]).resources);
        expect(card).toEqual({
            value: "—",
            sub: "pressure events 0",
            evidence: "unavailable · no device samples",
            tone: "",
            shownNodeId: null,
            shownDeviceId: null,
            otherRows: [],
            hiddenDevices: 0,
        });
    });

    it("caps the other-device list and counts what it left out", () => {
        const events = Array.from({ length: MAX_OTHER_DEVICE_ROWS + 4 }, (_, i) =>
            mem(i + 1, `gpu:${i}`, { kind: "gpu", is_integrated_uma: false, used_bytes: (i + 1) * 64 * MIB, total_bytes: 16 * GIB }),
        );
        const card = resourceCardModel(deriveMetrics(events).resources);
        expect(card.shownDeviceId).toBe(`gpu:${MAX_OTHER_DEVICE_ROWS + 3}`);
        expect(card.otherRows).toHaveLength(MAX_OTHER_DEVICE_ROWS);
        expect(card.hiddenDevices).toBe(3);
        // Highest pressure first.
        expect(card.otherRows[0]!.deviceId).toBe(`gpu:${MAX_OTHER_DEVICE_ROWS + 2}`);
    });
});
