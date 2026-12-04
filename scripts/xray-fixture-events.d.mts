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
}

export type XrayFixtureEvent = ObservatoryEvent;

export declare const DEFAULT_INSTANCE_ID: string;
export declare const DEFAULT_START_MONO_NS: number;
export declare const DEFAULT_SEED: number;
/** Tensors per xray.model.tensors event. */
export declare const TABLE_CHUNK: number;
export declare function xrayFixtureEvents(options?: XrayFixtureOptions): XrayFixtureEvent[];
