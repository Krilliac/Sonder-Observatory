/**
 * Store-bookmark incremental `runDiagnostics` index (Wave-15A / Wave-15C lane17).
 *
 * Maintains replay-order per-detector event projections inside a
 * `HistoryBookmarkIndex` so live two-event refreshes only scan newly appended
 * events and only re-run detectors whose projection or config slice changed.
 *
 * Falls back cleanly to pure `runDiagnostics` for unmarked owner arrays so
 * reference sorting and tie ordering are preserved.
 */
import type { ObservatoryEvent } from "../protocol/events";
import { isRequestScopedLoadReport } from "../query/attributes";
import { isFailureEvent } from "../query/classify";
import { gpuMemorySample, isGpuBackendIndexEvent } from "../query/gpuMemory";
import {
    type HistoryBookmarkIndex,
    type HistoryBookmarkStats,
} from "../query/historyBookmark";
import { createHistoryCheckpointQuery } from "../query/historyCheckpoint";
import { registerIndexStatsGetter } from "../query/indexStatsRegistry";
import { isOrdered } from "../replay/lookup";
import { DETECTORS, compareFindings, runDiagnostics, type RunOptions } from "./index";
import {
    FINDING_KINDS,
    resolveConfig,
    type DiagnosticsConfig,
    type Finding,
    type FindingKind,
} from "./types";
import { num, str } from "./util";
import { callSignature } from "./detectors/noProgress";
import { DiagnosticRows } from "./persistent";
import { LatencyIndex } from "./latencyIndex";
import { ModelChurnIndex } from "./modelChurnIndex";

interface DetectorState {
    events: DiagnosticRows<ObservatoryEvent>;
    input: DiagnosticRows<ObservatoryEvent> | undefined;
    processed: number;
    config: Record<string, unknown> | undefined;
    findings: Finding[];
    validated?: { source: Finding[]; values: Finding[] };
    latency?: LatencyIndex;
    churn?: ModelChurnIndex;
}

type PublicationOptions = RunOptions & { immutable?: boolean };

const CONFIG_KEY: Record<FindingKind, keyof DiagnosticsConfig> = {
    "budget-pressure": "budget",
    compaction: "compaction",
    "no-progress-loop": "noProgress",
    "duplicate-worker": "duplicateWorker",
    "retry-storm": "retryStorm",
    "cache-thrash": "cacheThrash",
    "model-churn": "modelChurn",
    "latency-outlier": "latency",
    "error-burst": "errorBurst",
    "resource-pressure": "resource",
};

const BUDGET_USED_KEYS = ["used_tokens", "context_tokens", "tokens_used"] as const;
const BUDGET_LIMIT_KEYS = ["limit_tokens", "context_limit", "max_tokens", "context_window"] as const;

const KINDS_BY_TYPE = new Map<string, FindingKind[]>();
function registerType(kind: FindingKind, ...types: string[]): void {
    for (const type of types) {
        let list = KINDS_BY_TYPE.get(type);
        if (list === undefined) {
            list = [];
            KINDS_BY_TYPE.set(type, list);
        }
        list.push(kind);
    }
}
registerType("no-progress-loop", "guard.no_progress", "tool.called", "tool.completed", "tool.failed");
registerType(
    "duplicate-worker",
    "guard.duplicate_work",
    "agent.spawned",
    "agent.completed",
    "agent.cancelled",
    "agent.failed",
);
registerType("retry-storm", "retry.scheduled");
registerType("cache-thrash", "kv.reused", "kv.allocated", "kv.evicted");
registerType("model-churn", "model.unload", "model.unloaded", "model.unload.completed");
registerType(
    "latency-outlier",
    "request.started",
    "request.queued",
    "request.completed",
    "request.failed",
    "request.cancelled",
);

function sameConfig(a: Record<string, unknown> | undefined, b: Record<string, unknown>): boolean {
    if (a === undefined) {
        return false;
    }
    const names = Object.keys(b);
    return (
        Object.keys(a).length === names.length &&
        names.every((key) => {
            const left = a[key];
            const right = b[key];
            if (!Array.isArray(right)) {
                return Object.is(left, right);
            }
            if (!Array.isArray(left) || left.length !== right.length) {
                return false;
            }
            for (let i = 0; i < right.length; i += 1) {
                if ((i in right) !== (i in left) || !Object.is(right[i], left[i])) {
                    return false;
                }
            }
            return true;
        })
    );
}

function copyConfig(config: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(
        Object.entries(config).map(([key, value]) => [key, Array.isArray(value) ? value.slice() : value]),
    );
}

function cloneNested(value: unknown): unknown {
    if (value === null || typeof value !== "object") {
        return value;
    }
    if (Array.isArray(value)) {
        return value.map(cloneNested);
    }
    if (value instanceof Date) {
        return new Date(value.getTime());
    }
    const proto = Object.getPrototypeOf(value) as object | null;
    if (proto === Object.prototype || proto === null) {
        const out = proto === null ? (Object.create(null) as Record<string, unknown>) : ({} as Record<string, unknown>);
        for (const key of Object.keys(value)) {
            Object.defineProperty(out, key, {
                value: cloneNested((value as Record<string, unknown>)[key]),
                enumerable: true,
                writable: true,
                configurable: true,
            });
        }
        return out;
    }
    return value;
}

function cloneFacts(facts: Record<string, number | string>): Record<string, number | string> {
    const out = { ...facts };
    for (const key of Object.keys(out)) {
        const value: unknown = out[key];
        if (value !== null && typeof value === "object") {
            Object.defineProperty(out, key, {
                value: cloneNested(value),
                enumerable: true,
                writable: true,
                configurable: true,
            });
        }
    }
    return out;
}

function cloneFinding(finding: Finding): Finding {
    return {
        ...finding,
        evidenceEventIds: finding.evidenceEventIds.slice(),
        facts: cloneFacts(finding.facts),
    };
}

function freezeFinding(finding: Finding): Finding {
    const value = cloneFinding(finding);
    Object.freeze(value.evidenceEventIds);
    Object.freeze(value.facts);
    return Object.freeze(value);
}

function clippedCount(length: number, count: number | undefined): number {
    if (count === undefined) {
        return length;
    }
    if (Number.isNaN(count)) {
        return 0;
    }
    return Math.max(0, Math.min(length, Math.floor(count)));
}

const REDACTED_SIGNATURE = /^\s*(?:\[redacted(?:[:\s][^\]]*)?\]|<redacted(?:[:\s][^>]*)?>|redacted|\*+)\s*$/i;

function noProgressCannotAdd(events: readonly ObservatoryEvent[]): boolean {
    return events.every((event) => {
        if (event.event_type === "guard.no_progress") return false;
        if (event.event_type === "tool.called") return callSignature(event) === null;
        if (event.event_type !== "tool.completed") return true;
        const output = str(event, "output_hash", "result_hash");
        return !output || output.trim().length === 0 || REDACTED_SIGNATURE.test(output);
    });
}

function duplicateCannotAdd(events: readonly ObservatoryEvent[], taskKeys: readonly string[]): boolean {
    return events.every((event) => {
        if (event.event_type === "guard.duplicate_work") return false;
        if (event.event_type !== "agent.spawned" || !event.agent_id) return true;
        const task = str(event, ...taskKeys);
        return !(task && task.trim().length > 0) && !(event.task_id && event.task_id.trim().length > 0);
    });
}

/** Bookmark-backed projections of the ten production diagnostics detectors. */
export class DiagnosticIndex implements HistoryBookmarkIndex<PublicationOptions | undefined, Finding[]> {
    private readonly byKind: Record<FindingKind, DetectorState>;
    private evidence = new Map<string, number>();
    private count = 0;
    private nonSpillEvents = new DiagnosticRows<ObservatoryEvent>();
    private possibleSpill = false;
    private immutableResult: Finding[] | undefined;

    constructor() {
        const entries = FINDING_KINDS.map((kind): [FindingKind, DetectorState] => [
            kind,
            { events: new DiagnosticRows(), input: undefined, processed: -1, config: undefined, findings: [] },
        ]);
        this.byKind = Object.fromEntries(entries) as Record<FindingKind, DetectorState>;
    }

    flush(): void {
        // Resource episodes emit on the first over-threshold row. An empty
        // prefix plus an empty suffix therefore remains empty for this config.
        this.report({ immutable: true });
    }

    fork(): DiagnosticIndex {
        const copy = new DiagnosticIndex();
        copy.evidence = this.evidence;
        copy.count = this.count;
        copy.possibleSpill = this.possibleSpill;
        copy.immutableResult = this.immutableResult;
        copy.nonSpillEvents = this.nonSpillEvents.fork();
        for (const kind of FINDING_KINDS) {
            const state = this.byKind[kind];
            const events = state.events.fork();
            copy.byKind[kind] = {
                ...state,
                events,
                latency: state.latency?.fork(),
                churn: state.churn?.fork(),
                input: state.input === state.events ? events : state.input === this.nonSpillEvents ? copy.nonSpillEvents : undefined,
            };
        }
        return copy;
    }

    apply(event: ObservatoryEvent): void {
        const position = this.count++;
        const type = event.event_type;
        let retained = false;
        const push = (kind: FindingKind): void => {
            this.byKind[kind].events.push(event);
            retained = true;
        };

        const directKinds = KINDS_BY_TYPE.get(type);
        if (directKinds !== undefined) {
            for (const kind of directKinds) {
                if (kind === "latency-outlier" && !event.request_id) {
                    continue;
                }
                if (kind === "cache-thrash" && type !== "kv.evicted" && !Number.isFinite(event.mono_ns)) {
                    continue;
                }
                push(kind);
            }
        }
        if (type.startsWith("context.compaction.")) {
            push("compaction");
        }
        if (
            type === "model.load.completed" &&
            event.attributes.resident !== false &&
            !isRequestScopedLoadReport(event)
        ) {
            push("model-churn");
        }
        const regularResource =
            type === "device.memory.sample" || type === "kv.usage" || type === "kv.pressure";
        if (regularResource) {
            this.nonSpillEvents.push(event);
        }
        if (regularResource || isGpuBackendIndexEvent(event)) {
            push("resource-pressure");
        }
        // Node enrichment can suppress a parsed spill but never create one.
        // Preserve the entire GPU context for the first possible spill.
        if (!this.possibleSpill && type === "backend.gpu_memory.sample") {
            this.possibleSpill = gpuMemorySample(event)?.spilled === true;
        }
        if (isFailureEvent(event)) {
            push("error-burst");
        }
        if (type === "guard.budget_pressure") {
            push("budget-pressure");
        } else if (!type.startsWith("guard.")) {
            const used = num(event, ...BUDGET_USED_KEYS);
            const limit = used !== null && used >= 0 ? num(event, ...BUDGET_LIMIT_KEYS) : null;
            if (limit !== null && limit > 0) {
                push("budget-pressure");
            }
        }
        if (retained) {
            if (!this.evidence.has(event.event_id)) {
                this.evidence.set(event.event_id, position);
            }
        }
    }

    report(options?: PublicationOptions): Finding[] {
        const cfg = resolveConfig(options?.config);
        const kinds = options?.kinds ?? FINDING_KINDS;
        const immutableDefault = options?.immutable === true && options.config === undefined && options.kinds === undefined;
        if (immutableDefault && this.immutableResult !== undefined && FINDING_KINDS.every((kind) => {
            const state = this.byKind[kind];
            const input = kind === "resource-pressure" && !this.possibleSpill ? this.nonSpillEvents : state.events;
            return state.input === input && state.processed === input.length &&
                state.validated?.source === state.findings &&
                sameConfig(state.config, cfg[CONFIG_KEY[kind]] as unknown as Record<string, unknown>);
        })) {
            return this.immutableResult;
        }
        const result: Finding[] = [];
        for (const kind of kinds) {
            const state = this.byKind[kind];
            const configSlice = cfg[CONFIG_KEY[kind]] as unknown as Record<string, unknown>;
            const input =
                kind === "resource-pressure" && !this.possibleSpill ? this.nonSpillEvents : state.events;
            if (
                state.input !== input ||
                state.processed !== input.length ||
                !sameConfig(state.config, configSlice)
            ) {
                this.immutableResult = undefined;
                const extendsPrevious = state.input === input && state.processed >= 0 &&
                    state.processed <= input.length && sameConfig(state.config, configSlice);
                if (kind === "latency-outlier") {
                    if (!extendsPrevious) state.latency = new LatencyIndex();
                    state.findings = state.latency!.extend(input.slice(extendsPrevious ? state.processed : 0), cfg.latency);
                } else if (kind === "model-churn") {
                    if (!extendsPrevious) state.churn = new ModelChurnIndex();
                    state.findings = state.churn!.extend(input.slice(extendsPrevious ? state.processed : 0), cfg.modelChurn);
                } else {
                    const suffix = extendsPrevious ? input.slice(state.processed) : null;
                    const emptyExtension = suffix !== null && state.findings.length === 0 && (
                        kind === "resource-pressure" && !this.possibleSpill && DETECTORS[kind](suffix, cfg).length === 0 ||
                        kind === "no-progress-loop" && noProgressCannotAdd(suffix) ||
                        kind === "duplicate-worker" && duplicateCannotAdd(suffix, cfg.duplicateWorker.taskKeys)
                    );
                    state.findings = emptyExtension ? [] : DETECTORS[kind](input.array(), cfg);
                }
                state.input = input;
                state.processed = input.length;
                state.config = copyConfig(configSlice);
                if (state.validated?.source !== state.findings) state.validated = undefined;
            }
            if (options?.immutable && state.validated?.source === state.findings) {
                for (const finding of state.validated.values) result.push(finding);
                continue;
            }
            const validated: Finding[] = [];
            // Both streaming detectors construct evidence only from rows
            // already consumed by this prefix's own projection.
            const prefixEvidence = kind === "model-churn" || kind === "latency-outlier";
            for (const finding of state.findings) {
                if (
                    finding.evidenceEventIds.length === 0 ||
                    (!prefixEvidence && !finding.evidenceEventIds.every((id) => (this.evidence.get(id) ?? Infinity) < this.count))
                ) {
                    continue;
                }
                const value = options?.immutable ? freezeFinding(finding) : cloneFinding(finding);
                result.push(value);
                if (options?.immutable) validated.push(value);
            }
            if (options?.immutable && validated.length === state.findings.length) {
                state.validated = { source: state.findings, values: validated };
            }
        }
        result.sort(compareFindings);
        if (options?.immutable) {
            const frozen = Object.freeze(result) as Finding[];
            if (immutableDefault) this.immutableResult = frozen;
            return frozen;
        }
        return result;
    }
}

const diagnosticsQuery = createHistoryCheckpointQuery<
    PublicationOptions | undefined,
    Finding[],
    DiagnosticIndex
>(() => new DiagnosticIndex(), {
    stride: 4096, maxCheckpoints: 24, lazyCheckpoints: true,
    adoptLazyIndex: () => true,
    dropLiveBeforeLazyRebuild: () => true,
});

/**
 * Equal to `runDiagnostics(events.slice(0, count), options)`.
 * Uses the incremental store-bookmark index on ordered `SessionStore` snapshots
 * and falls back to pure `runDiagnostics` on unmarked plain arrays.
 */
export function diagnosticsAt(
    events: readonly ObservatoryEvent[],
    count?: number,
    options?: RunOptions,
): Finding[] {
    const limit = clippedCount(events.length, count);
    // Unmarked owner arrays keep the reference sort, including tie ordering.
    // The bookmark consumes confirmed replay order.
    if (!isOrdered(events)) {
        return runDiagnostics(limit === events.length ? events : events.slice(0, limit), options);
    }
    return diagnosticsQuery.read(events, limit, options);
}

/** Internal read of cache-owned diagnostic findings for comparison publication. */
export function diagnosticsAtImmutable(events: readonly ObservatoryEvent[], count: number): Finding[] {
    const limit = clippedCount(events.length, count);
    if (!isOrdered(events)) {
        return Object.freeze(runDiagnostics(events.slice(0, limit)).map(freezeFinding)) as Finding[];
    }
    return diagnosticsQuery.read(events, limit, IMMUTABLE_OPTIONS);
}

const IMMUTABLE_OPTIONS: PublicationOptions = { immutable: true };

/** Read-only snapshot of the incremental diagnostics bookmark index counters. */
export function diagnosticsIndexStats(): Readonly<HistoryBookmarkStats> {
    return { ...diagnosticsQuery.stats };
}

registerIndexStatsGetter("diagnostics", diagnosticsIndexStats);
