/**
 * Builders for the 3D Memory unit tests: read models written out by hand, so
 * a layout or readout test says exactly what goes in. Not a test file.
 */
import { xrayFixtureEvents } from "../../scripts/xray-fixture-events.mjs";
import type { ObservatoryEvent } from "../../src/protocol/events";
import type { XrayGpuAdapter } from "../../src/xray/model";
import type { Xray3dModel, Xray3dTensor } from "../../src/xray3d/model";
import type { Box } from "../../src/xray3d/layout";

export const KIB = 1024;
export const MIB = 1024 * 1024;
export const GIB = 1024 * 1024 * 1024;

/** A tensor row of a table sent without fault totals (tracing off); `index` is filled in by `tensorModel`. */
export function tensor(name: string, layer: number, group: string, bytes: number, extra: Partial<Xray3dTensor> = {}): Xray3dTensor {
    return { index: 0, name, layer, group, type: "Q4_K", bytes, ratio: 1, faultsTotal: null, faultBytesTotal: null, faultedNow: false, lastChangeNs: null, evidenceId: `ev:${name}`, ...extra };
}

/** A model in "tensors" mode with a complete table. */
export function tensorModel(tensors: Xray3dTensor[], extra: Partial<Xray3dModel> = {}): Xray3dModel {
    const rows = tensors.map((t, index) => ({ ...t, index }));
    const layerCount = new Set(rows.filter((t) => t.layer >= 0).map((t) => t.layer)).size;
    const totalBytes = rows.reduce((sum, t) => sum + t.bytes, 0);
    const residentBytes = rows.reduce((sum, t) => sum + t.bytes * t.ratio, 0);
    return {
        key: "xr-1|m.gguf",
        instance: "xr-1",
        node: "host",
        model: "m",
        modelFile: "m.gguf",
        mapping: null,
        siModel: null,
        architecture: "llama",
        layerCount,
        layerBucket: 1,
        mode: "tensors",
        tableSeq: 1,
        tableState: "complete",
        tableComplete: true,
        tensorCount: rows.length,
        tensors: rows,
        layers: [],
        faultLayers: null,
        residentBytes,
        totalBytes,
        residentRatio: totalBytes > 0 ? residentBytes / totalBytes : 0,
        hardFaultTracing: null,
        unmapped: false,
        lastSampleNs: 1,
        latestEventId: "ev:latest",
        ...extra,
    };
}

/** A model in "layers" mode of an X-ray older than 0.2.0 (it sends no tensor table): one resident ratio per layer slot. */
export function layersModel(layers: number[], extra: Partial<Xray3dModel> = {}): Xray3dModel {
    return tensorModel([], { mode: "layers", tableSeq: null, tableState: "unsupported", layers, layerCount: layers.length, totalBytes: 4 * GIB, residentBytes: 2 * GIB, residentRatio: 0.5, ...extra });
}

/**
 * A transformer-shaped table: an embedding, `layers` blocks of `perLayer`
 * tensors (attn, ffn and norm in turn), an output norm and an output tensor.
 */
export function transformer(layers: number, perLayer: number): Xray3dTensor[] {
    const kinds: [string, string, number][] = [
        ["attn_q", "attn", 8 * MIB],
        ["ffn_up", "ffn", 24 * MIB],
        ["attn_norm", "norm", 4 * KIB],
        ["attn_k", "attn", 8 * MIB],
        ["ffn_down", "ffn", 24 * MIB],
        ["ffn_norm", "norm", 4 * KIB],
        ["attn_v", "attn", 8 * MIB],
        ["ffn_gate", "ffn", 24 * MIB],
        ["attn_output", "attn", 8 * MIB],
    ];
    const list: Xray3dTensor[] = [tensor("token_embd.weight", -1, "embd", 100 * MIB)];
    for (let l = 0; l < layers; l += 1) {
        for (let i = 0; i < perLayer; i += 1) {
            const [suffix, group, bytes] = kinds[i % kinds.length]!;
            list.push(tensor(`blk.${l}.${suffix}${i >= kinds.length ? `.${Math.floor(i / kinds.length)}` : ""}.weight`, l, group, bytes));
        }
    }
    list.push(tensor("output_norm.weight", -1, "norm", 16 * KIB), tensor("output.weight", -1, "output", 100 * MIB));
    return list;
}

export function adapter(luid: string, name = `GPU ${luid}`, extra: Partial<XrayGpuAdapter> = {}): XrayGpuAdapter {
    return { luid, name, dedicatedTotal: 16 * GIB, processDedicated: 4 * GIB, processShared: 0, engines: [], ...extra };
}

/** True when two boxes share volume (touching faces do not count). */
export function overlap(a: Box, b: Box): boolean {
    const eps = 1e-9;
    return (
        Math.abs(a.x - b.x) < (a.sx + b.sx) / 2 - eps &&
        Math.abs(a.y - b.y) < (a.sy + b.sy) / 2 - eps &&
        Math.abs(a.z - b.z) < (a.sz + b.sz) / 2 - eps
    );
}

/** Number of overlapping pairs among boxes, by a sweep along x (fast enough for a few thousand boxes). */
export function overlappingPairs(boxes: readonly Box[]): number {
    const order = [...boxes].sort((a, b) => a.x - a.sx / 2 - (b.x - b.sx / 2));
    let pairs = 0;
    for (let i = 0; i < order.length; i += 1) {
        const a = order[i]!;
        for (let j = i + 1; j < order.length; j += 1) {
            const b = order[j]!;
            if (b.x - b.sx / 2 >= a.x + a.sx / 2) {
                break;
            }
            if (overlap(a, b)) {
                pairs += 1;
            }
        }
    }
    return pairs;
}

/**
 * SYNTHETIC: several synthetic X-ray producers (one `xrayFixtureEvents` session per entry of `sessions`, each with
 * its own `instanceId`) merged into one session in time order, as the app holds the events of several connected
 * X-ray instances. Every event keeps `producer.synthetic`.
 */
export function mergedXraySessions(sessions: readonly Record<string, unknown>[]): ObservatoryEvent[] {
    return sessions.flatMap((options) => xrayFixtureEvents(options) as ObservatoryEvent[]).sort((a, b) => a.mono_ns - b.mono_ns);
}

/**
 * SYNTHETIC: the events with every `pid` attribute set to `pid`, or taken out for null (an X-ray that does not
 * report the process id). For two X-ray instances attached to one process, and for instances without a pid.
 */
export function withPid(events: readonly ObservatoryEvent[], pid: number | null): ObservatoryEvent[] {
    return events.map((e) => {
        const attributes = { ...(e.attributes as Record<string, unknown>) };
        if (!("pid" in attributes)) {
            return e;
        }
        if (pid === null) {
            delete attributes.pid;
        } else {
            attributes.pid = pid;
        }
        return { ...e, attributes } as ObservatoryEvent;
    });
}

/**
 * A hand-written model for the views of several models: `transformer(layers, 9)` in "tensors" mode, of producer
 * instance `instance` with X-ray's mapping number `mapping`, keyed as the read model keys it.
 */
export function mappedModel(instance: string, mapping: number, layers: number, extra: Partial<Xray3dModel> = {}): Xray3dModel {
    return tensorModel(transformer(layers, 9), { key: `${instance}#${mapping}`, instance, mapping, ...extra });
}
