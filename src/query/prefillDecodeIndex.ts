/** Sparse Prefill/Decode + TTFT index, following the session store's history (sparseEventIndex.ts). */
import type { ObservatoryEvent } from "../protocol/events";
import { derivePrefillDecode, isPrefillDecodeEvent, type PrefillDecodeMetrics } from "./prefillDecode";
import { sparseEventQuery } from "./sparseEventIndex";

const query = sparseEventQuery<PrefillDecodeMetrics>(isPrefillDecodeEvent, derivePrefillDecode, derivePrefillDecode([]));

/** Equal to derivePrefillDecode(events.slice(0, count)); events must be in replay order. */
export function prefillDecodeAt(events: readonly ObservatoryEvent[], count = events.length): PrefillDecodeMetrics {
    return query(events, count);
}
