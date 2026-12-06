/**
 * Per-event session counters (agents, tools, device resources, pressure, and
 * producer-reported drops). Small enough to checkpoint in MetricsIndex.
 *
 * Tracks latest and peak memory per `(node_id, device_id, kind)` so host CPU
 * RAM and discrete/integrated-UMA GPU VRAM samples never overwrite each other,
 * and neither do two nodes that both report a `gpu:0`, while
 * preserving the backward-compatible `latest`/`peak` fields read by legacy
 * metrics and digests.
 */
import type { ObservatoryEvent } from "../protocol/events";
import { deviceMemoryKind, memoryUsage, noteDroppedReport } from "./attributes";

export interface ResourceSample {
    monoNs: number;
    deviceId: string | null;
    usedBytes: number;
    totalBytes: number;
    fraction: number;
    eventId: string;
}

/** Latest and peak memory observations isolated for one `(node_id, device_id, kind)` stream. */
export interface DeviceMemoryRecord {
    key: string;
    /** `producer.node_id` of the node the device is on. */
    nodeId: string;
    deviceId: string | null;
    kind: string | null;
    name: string | null;
    isIntegratedUma: boolean | null;
    latest: ResourceSample;
    peak: ResourceSample;
    samples: number;
}

/**
 * Everything deriveMetrics accumulates per event outside request spans,
 * tokens and errors. Small (sets of active ids, counters, latest samples), so
 * the incremental index (metricsIndex.ts) checkpoints it.
 */
export interface SessionCounters {
    activeAgents: Set<string>;
    activeTools: Set<string>;
    spawned: number;
    agentsCompleted: number;
    agentTransitions: number;
    toolsCalled: number;
    toolsCompleted: number;
    toolsFailed: number;
    latest: ResourceSample | null;
    peak: ResourceSample | null;
    /** Per-`(node_id, device_id, kind)` memory tracking so CPU RAM, discrete/UMA GPUs and same-named devices on other nodes never clobber each other. */
    devices: Map<string, DeviceMemoryRecord>;
    pressureEvents: number;
    latestCompute: number | null;
    /** Latest cumulative drop report per producer instance (see totalDroppedEvents). */
    dropped: Map<string, number>;
}

/**
 * Canonical collision-free key for one `(node_id, device_id, kind)` triple.
 * Keyed by node, not producer instance, so a restarted producer continues the
 * same device record instead of leaving a stale one behind.
 */
export function deviceMemoryKey(nodeId: string, deviceId: string | null, kind: string | null): string {
    return JSON.stringify([nodeId, deviceId, kind]);
}

function nonEmptyString(value: unknown): string | null {
    if (typeof value !== "string") {
        return null;
    }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
}

export function numberAttr(event: ObservatoryEvent, key: string): number | null {
    const v = event.attributes[key];
    return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export function newCounters(): SessionCounters {
    return {
        activeAgents: new Set(),
        activeTools: new Set(),
        spawned: 0,
        agentsCompleted: 0,
        agentTransitions: 0,
        toolsCalled: 0,
        toolsCompleted: 0,
        toolsFailed: 0,
        latest: null,
        peak: null,
        devices: new Map(),
        pressureEvents: 0,
        latestCompute: null,
        dropped: new Map(),
    };
}

/** Independent copy (sets, maps, and per-device records keep their iteration order without aliasing). */
export function cloneCounters(c: SessionCounters): SessionCounters {
    const devices = new Map<string, DeviceMemoryRecord>();
    for (const [k, rec] of c.devices) {
        devices.set(k, { ...rec });
    }
    return {
        ...c,
        activeAgents: new Set(c.activeAgents),
        activeTools: new Set(c.activeTools),
        devices,
        dropped: new Map(c.dropped),
    };
}

/** Applies one event (in replay order) to the counters. */
export function stepCounters(c: SessionCounters, e: ObservatoryEvent): void {
    const t = e.event_type;
    const agent = e.agent_id ?? null;
    if (t.startsWith("agent.") || t.startsWith("route.")) {
        c.agentTransitions += 1;
    }
    if (agent) {
        if (t === "agent.spawned") {
            c.spawned += 1;
            c.activeAgents.add(agent);
        } else if (t === "agent.started") {
            c.activeAgents.add(agent);
        } else if (t === "agent.completed" || t === "agent.cancelled" || t === "agent.failed") {
            if (t === "agent.completed") {
                c.agentsCompleted += 1;
            }
            c.activeAgents.delete(agent);
        }
    }

    const callId =
        typeof e.attributes.tool_call_id === "string"
            ? e.attributes.tool_call_id
            : typeof e.tool_call_id === "string"
              ? e.tool_call_id
              : null;
    if (t === "tool.called") {
        c.toolsCalled += 1;
        if (callId) {
            c.activeTools.add(callId);
        }
    } else if (t === "tool.completed" || t === "tool.failed") {
        if (t === "tool.completed") {
            c.toolsCompleted += 1;
        } else {
            c.toolsFailed += 1;
        }
        if (callId) {
            c.activeTools.delete(callId);
        }
    }

    if (t === "device.memory.sample") {
        const usage = memoryUsage(e);
        if (usage && usage.usedBytes !== null && usage.totalBytes !== null) {
            const deviceId = e.device_id ?? null;
            const kind = deviceMemoryKind(e);
            const sample: ResourceSample = {
                monoNs: e.mono_ns,
                deviceId,
                usedBytes: usage.usedBytes,
                totalBytes: usage.totalBytes,
                fraction: usage.fraction,
                eventId: e.event_id,
            };
            c.latest = sample;
            if (!c.peak || sample.fraction > c.peak.fraction) {
                c.peak = sample;
            }
            const nodeId = e.producer.node_id;
            const key = deviceMemoryKey(nodeId, deviceId, kind);
            const existing = c.devices.get(key);
            const name = nonEmptyString(e.attributes.name);
            const isUma = typeof e.attributes.is_integrated_uma === "boolean" ? e.attributes.is_integrated_uma : null;
            if (existing) {
                existing.latest = sample;
                if (sample.fraction > existing.peak.fraction) {
                    existing.peak = sample;
                }
                if (name !== null) {
                    existing.name = name;
                }
                if (isUma !== null) {
                    existing.isIntegratedUma = isUma;
                }
                existing.samples += 1;
            } else {
                c.devices.set(key, {
                    key,
                    nodeId,
                    deviceId,
                    kind,
                    name,
                    isIntegratedUma: isUma,
                    latest: sample,
                    peak: sample,
                    samples: 1,
                });
            }
        }
    } else if (t === "device.compute.sample") {
        const u = numberAttr(e, "utilization");
        if (u !== null) {
            c.latestCompute = u;
        }
    }
    if (t === "kv.pressure" || t === "guard.budget_pressure") {
        c.pressureEvents += 1;
    }
    noteDroppedReport(c.dropped, e);
}
