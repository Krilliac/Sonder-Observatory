/**
 * Read model for Sonder X-ray events (producer role "system", vocabulary
 * sonder.xray.events/1; see the Sonder-Xray repository, docs/EVENTS.md).
 *
 * X-ray watches an inference process from the outside and reports which
 * GGUF tensors are resident in RAM, on large pages or locked, the hard page
 * faults charged to each layer, and the process's GPU memory and engine
 * load. This module only reads what those events carry; it infers nothing.
 */
import type { ObservatoryEvent } from "../protocol/events";

/** Most residency samples kept per model for the time-by-layer history. */
export const XRAY_HISTORY = 120;

export interface XrayLayerSample {
    mono_ns: number;
    eventId: string;
    /** Resident ratio (0..1) per layer slot. */
    layers: number[];
}

export interface XrayModel {
    /** Key: producer instance + model file. */
    key: string;
    instance: string;
    node: string;
    model: string;
    modelFile: string;
    siModel: string | null;
    modelInstanceId: string | null;
    architecture: string | null;
    layerCount: number;
    layerBucket: number;
    fileBytes: number | null;
    totalBytes: number;
    residentBytes: number;
    residentRatio: number;
    largePageBytes: number;
    lockedBytes: number;
    sharedBytes: number;
    numa: { node: number; bytes: number }[];
    groups: { name: string; ratio: number }[];
    /** Oldest first, at most XRAY_HISTORY. */
    history: XrayLayerSample[];
    /** Cumulative hard faults per layer slot, when tracing is on. */
    faultLayers: number[] | null;
    faultsTotal: number | null;
    faultBytesTotal: number | null;
    unmapped: boolean;
    latestEventId: string;
}

export interface XrayGpuAdapter {
    luid: string;
    name: string;
    dedicatedTotal: number;
    processDedicated: number;
    processShared: number;
    engines: { engine: string; utilization: number }[];
}

export interface XrayProcess {
    instance: string;
    pid: number | null;
    processName: string | null;
    platform: string | null;
    hardFaultTracing: string | null;
    pageFaults: number | null;
    workingSet: number | null;
    peakWorkingSet: number | null;
    privateBytes: number | null;
    exited: boolean;
    gpu: XrayGpuAdapter[];
}

export interface XrayChange {
    eventId: string;
    model: string;
    tensor: string;
    from: number;
    to: number;
}

export interface XrayView {
    present: boolean;
    processes: XrayProcess[];
    models: XrayModel[];
    /** Latest tensor residency changes, newest first (at most 12). */
    changes: XrayChange[];
    /** Events of each recent change, to select them. */
    changeEvents: Map<string, ObservatoryEvent>;
}

export function isXrayEvent(e: ObservatoryEvent): boolean {
    return e.event_type.startsWith("xray.");
}

function num(v: unknown): number | null {
    return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function str(v: unknown): string | null {
    return typeof v === "string" ? v : null;
}

/** The object entries of an attribute array. Anything else in it (null, a number, a string) is skipped. */
function records(v: unknown): Record<string, unknown>[] {
    if (!Array.isArray(v)) return [];
    return v.filter((x): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x));
}

function ratios(v: unknown): number[] {
    if (!Array.isArray(v)) return [];
    return v.map((x) => {
        const n = num(x);
        return n === null ? 0 : Math.min(1, Math.max(0, n));
    });
}

function counts(v: unknown): number[] {
    if (!Array.isArray(v)) return [];
    return v.map((x) => Math.max(0, num(x) ?? 0));
}

function instanceOf(e: ObservatoryEvent): string {
    return e.producer.instance_id ?? `${e.producer.name}@${e.producer.node_id}`;
}

function emptyModel(e: ObservatoryEvent, a: Record<string, unknown>): XrayModel {
    const file = str(a.model_file) ?? str(a.model) ?? "model";
    return {
        key: `${instanceOf(e)}|${file}`,
        instance: instanceOf(e),
        node: e.producer.node_id,
        model: str(a.model) ?? file,
        modelFile: file,
        siModel: null,
        modelInstanceId: null,
        architecture: null,
        layerCount: 0,
        layerBucket: 1,
        fileBytes: null,
        totalBytes: 0,
        residentBytes: 0,
        residentRatio: 0,
        largePageBytes: 0,
        lockedBytes: 0,
        sharedBytes: 0,
        numa: [],
        groups: [],
        history: [],
        faultLayers: null,
        faultsTotal: null,
        faultBytesTotal: null,
        unmapped: false,
        latestEventId: e.event_id,
    };
}

/**
 * Builds the view from events in replay order. Only X-ray events are read;
 * a session without any gives `present: false`.
 */
export function buildXrayView(events: readonly ObservatoryEvent[]): XrayView {
    const models = new Map<string, XrayModel>();
    const processes = new Map<string, XrayProcess>();
    const changes: XrayChange[] = [];
    const changeEvents = new Map<string, ObservatoryEvent>();
    let present = false;

    const proc = (e: ObservatoryEvent): XrayProcess => {
        const key = instanceOf(e);
        let p = processes.get(key);
        if (!p) {
            p = {
                instance: key,
                pid: null,
                processName: null,
                platform: null,
                hardFaultTracing: null,
                pageFaults: null,
                workingSet: null,
                peakWorkingSet: null,
                privateBytes: null,
                exited: false,
                gpu: [],
            };
            processes.set(key, p);
        }
        return p;
    };
    const model = (e: ObservatoryEvent, a: Record<string, unknown>): XrayModel => {
        const fresh = emptyModel(e, a);
        const m = models.get(fresh.key);
        if (m) {
            m.latestEventId = e.event_id;
            return m;
        }
        models.set(fresh.key, fresh);
        return fresh;
    };

    for (const e of events) {
        if (!isXrayEvent(e)) continue;
        present = true;
        const a = e.attributes as Record<string, unknown>;
        switch (e.event_type) {
            case "xray.attached": {
                const p = proc(e);
                p.pid = num(a.pid);
                p.processName = str(a.process_name);
                p.platform = str(a.platform);
                p.exited = false;
                break;
            }
            case "xray.fault_tracing":
                proc(e).hardFaultTracing = str(a.hard_fault_tracing);
                break;
            case "xray.process.exited":
                proc(e).exited = true;
                break;
            case "xray.process.sample": {
                const p = proc(e);
                p.pid = num(a.pid) ?? p.pid;
                p.pageFaults = num(a.page_faults);
                p.workingSet = num(a.working_set_bytes);
                p.peakWorkingSet = num(a.peak_working_set_bytes);
                p.privateBytes = num(a.private_bytes);
                break;
            }
            case "xray.gpu.sample": {
                const p = proc(e);
                const adapters = records(a.adapters);
                const engines = records(a.engines);
                p.gpu = adapters.map((ad) => {
                    const luid = str(ad.luid) ?? "";
                    return {
                        luid,
                        name: str(ad.name) ?? luid,
                        dedicatedTotal: num(ad.dedicated_total_bytes) ?? 0,
                        processDedicated: num(ad.process_dedicated_bytes) ?? 0,
                        processShared: num(ad.process_shared_bytes) ?? 0,
                        engines: engines
                            .filter((en) => str(en.luid) === luid)
                            .map((en) => ({ engine: str(en.engine) ?? "?", utilization: num(en.utilization) ?? 0 })),
                    };
                });
                break;
            }
            case "xray.model.mapped":
            case "xray.model.linked": {
                const m = model(e, a);
                m.unmapped = false;
                m.architecture = str(a.architecture) ?? m.architecture;
                m.layerCount = num(a.layer_count) ?? m.layerCount;
                m.fileBytes = num(a.file_bytes) ?? m.fileBytes;
                m.siModel = str(a.si_model) ?? m.siModel;
                m.modelInstanceId = e.model_instance_id ?? m.modelInstanceId;
                break;
            }
            case "xray.model.unmapped":
                model(e, a).unmapped = true;
                break;
            case "xray.residency.sample": {
                const m = model(e, a);
                m.unmapped = false;
                m.totalBytes = num(a.total_bytes) ?? 0;
                m.residentBytes = num(a.resident_bytes) ?? 0;
                m.residentRatio = num(a.resident_ratio) ?? 0;
                m.largePageBytes = num(a.large_page_bytes) ?? 0;
                m.lockedBytes = num(a.locked_bytes) ?? 0;
                m.sharedBytes = num(a.shared_bytes) ?? 0;
                m.layerCount = num(a.layer_count) ?? m.layerCount;
                m.layerBucket = Math.max(1, num(a.layer_bucket) ?? 1);
                m.modelInstanceId = e.model_instance_id ?? m.modelInstanceId;
                m.numa = records(a.numa).map((n) => ({ node: num(n.node) ?? 0, bytes: num(n.bytes) ?? 0 }));
                const g = a.groups && typeof a.groups === "object" ? (a.groups as Record<string, unknown>) : {};
                m.groups = Object.entries(g)
                    .map(([name, v]) => ({ name, ratio: Math.min(1, Math.max(0, num(v) ?? 0)) }))
                    .sort((x, y) => x.name.localeCompare(y.name));
                m.history.push({ mono_ns: e.mono_ns, eventId: e.event_id, layers: ratios(a.layers) });
                if (m.history.length > XRAY_HISTORY) m.history.splice(0, m.history.length - XRAY_HISTORY);
                break;
            }
            case "xray.faults.sample": {
                const m = model(e, a);
                m.faultLayers = counts(a.layers_total);
                m.faultsTotal = num(a.hard_faults_total);
                m.faultBytesTotal = num(a.hard_fault_bytes_total);
                break;
            }
            case "xray.tensors.changed": {
                for (const c of records(a.changes)) {
                    changes.push({
                        eventId: e.event_id,
                        model: str(a.model) ?? "",
                        tensor: str(c.tensor) ?? "?",
                        from: num(c.from) ?? 0,
                        to: num(c.to) ?? 0,
                    });
                }
                changeEvents.set(e.event_id, e);
                if (changes.length > 48) changes.splice(0, changes.length - 48);
                break;
            }
            default:
                break;
        }
    }
    const recent = changes.slice(-12).reverse();
    const keep = new Set(recent.map((c) => c.eventId));
    for (const id of [...changeEvents.keys()]) if (!keep.has(id)) changeEvents.delete(id);
    return {
        present,
        processes: [...processes.values()],
        models: [...models.values()],
        changes: recent,
        changeEvents,
    };
}

/** Heat colour for a resident ratio: cold grey, then red, amber, green. */
export function residencyTone(ratio: number): "cold" | "low" | "mid" | "high" | "full" {
    if (ratio <= 0.001) return "cold";
    if (ratio < 0.25) return "low";
    if (ratio < 0.5) return "mid";
    if (ratio < 0.9) return "high";
    return "full";
}

export function fmtBytes(b: number): string {
    const units = ["B", "KiB", "MiB", "GiB", "TiB"];
    let v = b;
    let i = 0;
    while (v >= 1024 && i < units.length - 1) {
        v /= 1024;
        i += 1;
    }
    return i === 0 ? `${Math.round(v)} B` : `${v.toFixed(1)} ${units[i]}`;
}
