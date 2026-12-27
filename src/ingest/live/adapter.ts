/**
 * Adapter hook between the wire and the protocol validator.
 *
 * An adapter receives each decoded JSON value before envelope validation and
 * returns the value(s) to validate: the same value, a rewritten one, several
 * events, or null/undefined to skip it (for example a producer control
 * record). This is where a producer-specific shape mapping plugs in, such as
 * the Sonder-Inference adapter the integrator is writing (see
 * docs/telemetry-schema.md and docs/integration/live-ingest.md).
 */
export type EventAdapter = (value: unknown) => unknown | readonly unknown[] | null | undefined;

export const identityAdapter: EventAdapter = (value) => value;

/** Hard per-frame fan-out ceiling for composed live adapters (Wave-6 Orphan #8). */
export const MAX_ADAPTER_FANOUT = 16;

/** Explicitly opted-in producer profile name using `createNormalizedLiveAdapter()`. */
export const NORMALIZED_ADAPTER_PROFILE = "normalized-v1";

const CONTROL_FRAME_TYPES = new Set(["heartbeat", "keepalive", "ping", "control"]);

/** Drops non-event producer heartbeat/control records before envelope validation. */
export const dropHeartbeatControlFrames: EventAdapter = (value) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        return value;
    }
    const rec = value as Record<string, unknown>;
    if (rec.schema === "sonder.observatory.event/1") {
        return value;
    }
    const kind = typeof rec.type === "string" ? rec.type.trim().toLowerCase() : typeof rec.kind === "string" ? rec.kind.trim().toLowerCase() : "";
    if (rec.control === true || CONTROL_FRAME_TYPES.has(kind)) {
        return null;
    }
    return value;
};

/**
 * Non-destructively maps documented legacy envelope field aliases (`type`,
 * `ts`, `attrs`) onto canonical protocol keys when the canonical key is absent.
 * Every emitted object still goes through `protocol/validate.ts`.
 */
export const normalizeLegacyEnvelopeFields: EventAdapter = (value) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        return value;
    }
    const rec = value as Record<string, unknown>;
    const needsType = !Object.hasOwn(rec, "event_type") && Object.hasOwn(rec, "type");
    const needsTime = !Object.hasOwn(rec, "wall_time") && Object.hasOwn(rec, "ts");
    const needsAttrs = !Object.hasOwn(rec, "attributes") && Object.hasOwn(rec, "attrs");
    if (!needsType && !needsTime && !needsAttrs) {
        return value;
    }
    const out: Record<string, unknown> = { ...rec };
    if (needsType) {
        out.event_type = rec.type;
        delete out.type;
    }
    if (needsTime) {
        out.wall_time = rec.ts;
        delete out.ts;
    }
    if (needsAttrs) {
        out.attributes = rec.attrs;
        delete out.attrs;
    }
    return out;
};

/** Enforces a hard per-frame output fan-out cap on any `EventAdapter`. */
export function capAdapterFanout(adapter: EventAdapter, maxFanout: number = MAX_ADAPTER_FANOUT): EventAdapter {
    const cap = Number.isFinite(maxFanout) ? Math.max(1, Math.floor(maxFanout)) : MAX_ADAPTER_FANOUT;
    return (value) => {
        const out = normalizeAdapted(adapter(value));
        if (out.length > cap) {
            throw new Error(`adapter fan-out ${out.length} exceeds cap ${cap}`);
        }
        return out;
    };
}

/**
 * Opt-in composed live adapter chain (`composeAdapters` + fan-out cap `<= 16`).
 * All emitted records pass through the exact same `validateEvent()` validator
 * and rejection accounting in `LiveIngestClient`.
 */
export function createNormalizedLiveAdapter(maxFanout: number = MAX_ADAPTER_FANOUT): EventAdapter {
    return capAdapterFanout(
        composeAdapters(dropHeartbeatControlFrames, normalizeLegacyEnvelopeFields),
        Math.min(maxFanout, MAX_ADAPTER_FANOUT),
    );
}

/**
 * Selects the composed adapter only for explicitly opted-in producer profiles;
 * returns `undefined` (default identity path) for unknown or unspecified profiles.
 */
export function selectLiveAdapterForProfile(profile?: string | null): EventAdapter | undefined {
    if (typeof profile !== "string") {
        return undefined;
    }
    if (profile.trim().toLowerCase() === NORMALIZED_ADAPTER_PROFILE) {
        return createNormalizedLiveAdapter();
    }
    return undefined;
}

/** Runs adapters left to right; each output value feeds the next adapter. */
export function composeAdapters(...adapters: EventAdapter[]): EventAdapter {
    return (value) => {
        let current: unknown[] = [value];
        for (const adapter of adapters) {
            const next: unknown[] = [];
            for (const item of current) {
                next.push(...normalizeAdapted(adapter(item)));
            }
            current = next;
        }
        return current;
    };
}

export function normalizeAdapted(result: unknown | readonly unknown[] | null | undefined): unknown[] {
    if (result === null || result === undefined) {
        return [];
    }
    return Array.isArray(result) ? [...(result as readonly unknown[])] : [result];
}
