// Type declarations for scripts/xray-fixture-events.mjs so Vitest tests
// (TypeScript, strict) can import the generator directly.
import type { ObservatoryEvent } from "../src/protocol/events";

export interface XrayFixtureOptions {
    /** Transformer blocks. Default 12 (1 to 128). */
    layers?: number;
    /** One-second ticks of samples. Default 40. */
    ticks?: number;
    /** Tensors per block, 1 to 9: attn_norm, attn_q/k/v/output, ffn_norm, ffn_gate/up/down. Default 9. */
    tensorsPerLayer?: number;
    /** Producer instance id; the session id is `xrs-` plus the part after `xr-`. Default DEFAULT_INSTANCE_ID. */
    instanceId?: string;
    /** mono_ns of the first event. Default DEFAULT_START_MONO_NS. */
    startMonoNs?: number;
    /** producer.synthetic. Default true. */
    synthetic?: boolean;
    /** Seed of the PRNG. Default DEFAULT_SEED. */
    seed?: number;
    /**
     * Hard-fault tracing. Default true: table rows carry `hard_faults_total` and
     * `hard_fault_bytes_total`, and `xray.fault_tracing`, `xray.faults.sample` and
     * `xray.faults.tensors` are sent. False: none of those events, and the rows
     * omit the two fields (unknown, not 0).
     */
    hardFaultTracing?: boolean;
    /**
     * Ticks (besides the first tick of a mapping, which always sends one) in
     * which every model re-sends its table as a keyframe. Default
     * `[max(1, floor(ticks / 2))]`.
     */
    keyframeTicks?: number[];
    /**
     * Tick (1 to ticks - 1) at whose start the first model is unmapped and
     * mapped again: `xray.model.unmapped`, `xray.model.mapped`, fault totals
     * back to 0 and a new table with `table_seq` 1. Default: never.
     */
    remapTick?: number | null;
    /** 1 or 2. With 2 the same producer also maps `synthetic-xray-aux.gguf` (half the layers). Default 1. */
    models?: number;
}

export type XrayFixtureEvent = ObservatoryEvent;

/** What a consumer must show for one tensor: the values last sent for it on the main stream. */
export interface XrayFixtureTensorTruth {
    tensor: string;
    /** The last `resident_ratio` (table row) or `to` (change entry) sent. */
    ratio: number;
    /** The last total sent in a table row or a fault entry; null when tracing is off. */
    hardFaultsTotal: number | null;
    hardFaultBytesTotal: number | null;
}

export interface XrayFixtureModelTruth {
    model: string;
    modelFile: string;
    /** `table_seq` of the model's newest table. */
    tableSeq: number;
    /** File order. */
    tensors: XrayFixtureTensorTruth[];
}

export interface XrayFixtureTick {
    tick: number;
    /** Events emitted up to the end of this tick: `events.slice(0, eventCount)` is the history at that point. */
    eventCount: number;
    models: XrayFixtureModelTruth[];
}

export interface XrayFixtureSession {
    /** Emission order. */
    events: XrayFixtureEvent[];
    /** One entry per tick: the per-tensor truth at the end of that tick. */
    ticks: XrayFixtureTick[];
}

export declare const DEFAULT_INSTANCE_ID: string;
export declare const DEFAULT_START_MONO_NS: number;
export declare const DEFAULT_SEED: number;
/**
 * Tensors per xray.model.tensors event (24, as X-ray 0.2.0). Every part also
 * carries `architecture`, `layer_count`, `file_bytes` and, for the first model
 * (the one linked to an SI model), `si_model`.
 */
export declare const TABLE_CHUNK: number;
export declare function xrayFixtureSession(options?: XrayFixtureOptions): XrayFixtureSession;
export declare function xrayFixtureEvents(options?: XrayFixtureOptions): XrayFixtureEvent[];
