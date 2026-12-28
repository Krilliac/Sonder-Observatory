/** The raw OCSR14 archive has a 16 MiB wire-format cap. */
export const MAX_OCSR14_BYTES = 16 * 1024 * 1024;

export type Ocsr14TreeSpecMode = "off" | "chain" | "tree2";

export interface Ocsr14SidecarTelemetry {
    readonly copy_gate: number;
    readonly lex_hit_rate: number;
    readonly ocsr14_bytes: number;
    readonly tree_spec_mode: Ocsr14TreeSpecMode;
}

type SidecarField = keyof Ocsr14SidecarTelemetry;
const SIDECAR_FIELDS = ["copy_gate", "lex_hit_rate", "ocsr14_bytes", "tree_spec_mode"] as const;

function ownDataValue(record: object, key: string): unknown {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    return descriptor?.enumerable && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
}

function isRatio(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

/** Accepts one complete JSON-shaped OCSR14 sample with exactly four own data fields. */
export function parseOcsr14Sidecar(value: unknown): Ocsr14SidecarTelemetry | null {
    if (typeof value !== "object" || value === null) {
        return null;
    }
    try {
        const prototype: unknown = Object.getPrototypeOf(value);
        if (prototype !== Object.prototype && prototype !== null) {
            return null;
        }
        const keys = Reflect.ownKeys(value);
        if (keys.length !== SIDECAR_FIELDS.length || !SIDECAR_FIELDS.every((key) => keys.includes(key))) {
            return null;
        }
        const copy_gate = ownDataValue(value, "copy_gate");
        const lex_hit_rate = ownDataValue(value, "lex_hit_rate");
        const ocsr14_bytes = ownDataValue(value, "ocsr14_bytes");
        const tree_spec_mode = ownDataValue(value, "tree_spec_mode");
        if (
            !isRatio(copy_gate) || !isRatio(lex_hit_rate) ||
            typeof ocsr14_bytes !== "number" || !Number.isSafeInteger(ocsr14_bytes) ||
            ocsr14_bytes < 0 || ocsr14_bytes > MAX_OCSR14_BYTES ||
            (tree_spec_mode !== "off" && tree_spec_mode !== "chain" && tree_spec_mode !== "tree2")
        ) {
            return null;
        }
        return {
            copy_gate: copy_gate === 0 ? 0 : copy_gate,
            lex_hit_rate: lex_hit_rate === 0 ? 0 : lex_hit_rate,
            ocsr14_bytes: ocsr14_bytes === 0 ? 0 : ocsr14_bytes,
            tree_spec_mode,
        };
    } catch {
        return null;
    }
}

export interface Ocsr14SidecarRow {
    readonly field: SidecarField;
    readonly text: string;
}

/** Projects the closed `attributes.cplm_sidecar` object without reading legacy or free-text keys. */
export function ocsr14SidecarRows(attributes: unknown): readonly Ocsr14SidecarRow[] {
    if (typeof attributes !== "object" || attributes === null || Array.isArray(attributes)) {
        return [];
    }
    let sample: Ocsr14SidecarTelemetry | null;
    try {
        sample = parseOcsr14Sidecar(ownDataValue(attributes, "cplm_sidecar"));
    } catch {
        return [];
    }
    if (!sample) {
        return [];
    }
    return [
        { field: "copy_gate", text: `${(sample.copy_gate * 100).toFixed(2)}%` },
        { field: "lex_hit_rate", text: `${(sample.lex_hit_rate * 100).toFixed(2)}%` },
        { field: "ocsr14_bytes", text: `${sample.ocsr14_bytes.toLocaleString()} B` },
        { field: "tree_spec_mode", text: sample.tree_spec_mode },
    ];
}
