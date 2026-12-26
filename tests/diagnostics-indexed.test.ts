/**
 * Store-bookmark incremental `diagnosticsAt` / `DiagnosticIndex` parity and
 * adversarial tests (Wave-15A / Wave-15C lane17).
 */
import { describe, expect, it } from "vitest";
import { DIAGNOSTIC_CASES } from "../src/diagnostics/fixtures";
import {
    DiagnosticIndex,
    diagnosticsAt,
    diagnosticsIndexStats,
    FINDING_KINDS,
    runDiagnostics,
    type Finding,
    type FindingKind,
    type RunOptions,
} from "../src/diagnostics";
import type { ObservatoryEvent } from "../src/protocol/events";
import { SessionStore } from "../src/replay/session";

function show(value: unknown): string {
    if (typeof value === "number") {
        if (Object.is(value, -0)) {
            return "-0";
        }
        if (Number.isNaN(value)) {
            return "NaN";
        }
    }
    return String(value);
}

/** Recursive Object.is structural equality (distinguishes -0/+0, equates NaN, checks key order & prototypes). */
function assertObjectIsDeep(actual: unknown, expected: unknown, label = "result"): void {
    const seen = new WeakMap<object, unknown>();
    function visit(a: unknown, b: unknown, path: string): void {
        if (Object.is(a, b)) {
            return;
        }
        if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
            throw new Error(`${label}: ${path}: ${show(a)} !== ${show(b)}`);
        }
        if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) {
            throw new Error(`${label}: ${path}: prototype mismatch`);
        }
        if (seen.has(a)) {
            if (seen.get(a) !== b) {
                throw new Error(`${label}: ${path}: reference structure mismatch`);
            }
            return;
        }
        seen.set(a, b);
        if (a instanceof Map && b instanceof Map) {
            if (a.size !== b.size) {
                throw new Error(`${label}: ${path}: Map size mismatch`);
            }
            const aa = [...a];
            const bb = [...b];
            for (let i = 0; i < aa.length; i += 1) {
                visit(aa[i]![0], bb[i]![0], `${path}.key[${i}]`);
                visit(aa[i]![1], bb[i]![1], `${path}.value[${i}]`);
            }
            return;
        }
        if (a instanceof Set && b instanceof Set) {
            if (a.size !== b.size) {
                throw new Error(`${label}: ${path}: Set size mismatch`);
            }
            visit([...a], [...b], `${path}.values`);
            return;
        }
        if (a instanceof Date && b instanceof Date) {
            visit(a.getTime(), b.getTime(), `${path}.time`);
            return;
        }
        const ak = Reflect.ownKeys(a);
        const bk = Reflect.ownKeys(b);
        if (ak.length !== bk.length) {
            throw new Error(`${label}: ${path}: own-key count ${ak.length} !== ${bk.length}`);
        }
        for (let i = 0; i < ak.length; i += 1) {
            if (!Object.is(ak[i], bk[i])) {
                throw new Error(`${label}: ${path}: own-key order mismatch at ${i}`);
            }
            const key = ak[i]!;
            visit(
                (a as Record<PropertyKey, unknown>)[key],
                (b as Record<PropertyKey, unknown>)[key],
                `${path}.${String(key)}`,
            );
        }
    }
    visit(actual, expected, "$");
}

function baselineAt(
    events: readonly ObservatoryEvent[],
    count?: number,
    options?: RunOptions,
): Finding[] {
    const limit =
        count === undefined
            ? events.length
            : Number.isNaN(count)
              ? 0
              : Math.max(0, Math.min(events.length, Math.floor(count)));
    return runDiagnostics(limit === events.length ? events : events.slice(0, limit), options);
}

const TYPES = [
    "session.started",
    "model.load.started",
    "model.load.completed",
    "request.queued",
    "request.started",
    "scheduler.admitted",
    "inference.prefill.started",
    "inference.prefill.chunk",
    "kv.allocated",
    "inference.prefill.completed",
    "inference.decode.started",
    "inference.token.generated",
    "kv.reused",
    "kv.evicted",
    "backend.gpu_memory.sample",
    "backend.warning",
    "device.memory.sample",
    "inference.decode.completed",
    "request.completed",
    "request.started",
    "request.cancelled",
    "model.unload",
    "model.load.completed",
    "request.failed",
    "tool.called",
    "tool.completed",
    "tool.failed",
    "retry.scheduled",
    "agent.spawned",
    "agent.completed",
    "context.compaction.started",
    "context.compaction.completed",
    "guard.budget_pressure",
    "guard.no_progress",
    "guard.duplicate_work",
    "kv.usage",
    "kv.pressure",
] as const;

function makeAdversarialEvent(index: number, salt = "diag-idx"): ObservatoryEvent {
    const phase = index % TYPES.length;
    const block = Math.floor(index / TYPES.length);
    const stream = block % 3;
    const model = ["model-alpha", "model-beta", "__proto__"][block % 3]!;
    const fractions = [0, -0, 0.1, 0.2, 1 / 3, 0.55, 0.8, 0.95, 1];
    const ratio = fractions[block % fractions.length]!;
    const attributes: Record<string, unknown> = {
        model,
        model_id: model,
        backend: block % 2 === 0 ? "llama.cpp" : "vulkan",
        device: "gpu:0",
        device_id: "gpu:0",
        dedicated_bytes: block % 5 === 0 ? -0 : 1048576 + block,
        shared_bytes: 1024 + block,
        spill_threshold_bytes: 512,
        samples: block % 7 === 0 ? 0 : (block % 5) + 1,
        status: block % 11 === 0 ? "disabled" : "ok",
        memory_kind: ["discrete", "integrated_uma", "hybrid_uma"][block % 3],
        kind: phase === 16 ? (block % 2 === 0 ? "gpu" : "ram") : "gpu",
        used_bytes: Math.round(ratio * 10000),
        total_bytes: 10000,
        used_tokens: Math.round(ratio * 8192),
        limit_tokens: 8192,
        used_fraction: ratio,
        occupancy: ratio,
        scope: block % 2 === 0 ? "physical" : "request",
        code: block % 2 === 0 ? "gpu.spill" : "context.fit",
        severity: "warning",
        message: "parity warning",
        count: (block % 5) + 1,
        resident: phase === 22 ? block % 2 === 0 : true,
        tool: "fs.read",
        args_hash: "sha256:aaa",
        output_hash: "sha256:same",
        tool_call_id: `tc-${block % 2}`,
        task_hash: `task-${block % 2}`,
    };
    if (block % 2 === 0) {
        attributes.shared_baseline_bytes = 0;
    }
    return {
        schema: "sonder.observatory.event/1",
        event_id: `${salt}-${index}`,
        sequence: index,
        event_type: TYPES[phase]!,
        wall_time: new Date(1700000000000 + Math.floor(index / 2) * 50).toISOString(),
        mono_ns: Math.floor(index / 2) * 50_000_000 + (index % 2) * 1_000_000,
        session_id: `session-${block % 2}`,
        request_id: phase <= 2 || phase === 21 || phase === 22 ? null : `request-${block % 9}`,
        model_instance_id: `instance-${stream}-${block % 2}`,
        agent_id: `agent-${block % 3}`,
        device_id: "gpu:0",
        producer: {
            name: "Sonder-Inference",
            version: "1.0.0",
            node_id: `node-${stream}`,
            instance_id: `inference-${stream}`,
            role: "inference",
            stream: "main",
            synthetic: false,
        },
        sampling: { level: "deep", sampled: true },
        attributes,
    };
}

function makeRng(seed: number): () => number {
    let state = seed;
    return () => {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return state >>> 0;
    };
}

describe("diagnosticsAt / DiagnosticIndex (Wave-15A / lane17)", () => {
    it("comparator distinguishes -0 from +0 and equates NaN", () => {
        assertObjectIsDeep({ value: Number.NaN, zero: -0 }, { value: Number.NaN, zero: -0 }, "control");
        expect(() => assertObjectIsDeep(-0, 0, "signed-zero")).toThrow();
    });

    it("matches runDiagnostics across all 10 positive and 10 negative detector fixtures (append, full, rewind)", () => {
        const store = new SessionStore({ maxLiveEvents: 4096 });
        const positiveKinds = new Set<FindingKind>();

        for (const fixture of DIAGNOSTIC_CASES) {
            store.reset("live", fixture.label);
            const options: RunOptions = { kinds: [fixture.kind] };
            for (let i = 0; i < fixture.events.length; i += 2) {
                store.append(fixture.events.slice(i, i + 2));
                assertObjectIsDeep(
                    diagnosticsAt(store.events, undefined, options),
                    baselineAt(store.events, undefined, options),
                    `fixture append ${fixture.label}@${i}`,
                );
            }
            const actual = diagnosticsAt(store.events, undefined, options);
            const expected = baselineAt(store.events, undefined, options);
            assertObjectIsDeep(actual, expected, `fixture full ${fixture.label}`);

            const matching = actual.filter((f) => f.kind === fixture.kind);
            if (fixture.expect === "positive") {
                expect(matching.length, fixture.label).toBeGreaterThan(0);
                positiveKinds.add(fixture.kind);
            } else {
                expect(matching.length, fixture.label).toBe(0);
            }

            for (let count = fixture.events.length; count >= 0; count -= 1) {
                assertObjectIsDeep(
                    diagnosticsAt(store.events, count, options),
                    baselineAt(store.events, count, options),
                    `fixture rewind ${fixture.label}@${count}`,
                );
            }
        }
        expect(positiveKinds.size).toBe(FINDING_KINDS.length);
    });

    it("maintains Object.is parity across pure 2-event appends, 80-event batches, seeks, rewinds, pinned snapshots, and deduplication", () => {
        const store = new SessionStore({ maxLiveEvents: 4096 });
        store.reset("live", "pure-append");
        const before = diagnosticsIndexStats();
        const snapshots: (readonly ObservatoryEvent[])[] = [];

        // 2-event appends
        for (let tick = 0; tick < 180; tick += 1) {
            store.append([makeAdversarialEvent(tick * 2), makeAdversarialEvent(tick * 2 + 1)]);
            const events = store.events;
            assertObjectIsDeep(diagnosticsAt(events), baselineAt(events), `pureAppend2@${tick}`);
            if (tick % 30 === 0) {
                snapshots.push(events);
            }
        }
        const afterTwo = diagnosticsIndexStats();
        expect(afterTwo.transfers).toBeGreaterThan(before.transfers);
        expect(afterTwo.lastDelta).toBe(2);

        // 80-event batches
        for (let batch = 0; batch < 4; batch += 1) {
            const base = 360 + batch * 80;
            const chunk = Array.from({ length: 80 }, (_, i) => makeAdversarialEvent(base + i));
            store.append(chunk);
            assertObjectIsDeep(diagnosticsAt(store.events), baselineAt(store.events), `pureAppend80@${batch}`);
        }
        const afterBatch = diagnosticsIndexStats();
        expect(afterBatch.lastDelta).toBe(80);

        // Random seeks and rewind-then-live
        const full = store.events;
        const next = makeRng(0x17a5c31);
        for (let step = 0; step < 120; step += 1) {
            const count = next() % (full.length + 1);
            assertObjectIsDeep(diagnosticsAt(full, count), baselineAt(full, count), `randomSeek@${step}`);
        }
        for (let step = 0; step < 80; step += 1) {
            const count = step % 2 === 0 ? full.length : full.length - 1 - (next() % (full.length - 1));
            assertObjectIsDeep(diagnosticsAt(full, count), baselineAt(full, count), `rewindThenLive@${step}`);
        }

        // Older pinned snapshots
        for (let step = 0; step < snapshots.length * 3; step += 1) {
            const snap = snapshots[step % snapshots.length]!;
            const count = step % 3 === 0 ? undefined : next() % (snap.length + 1);
            assertObjectIsDeep(diagnosticsAt(snap, count), baselineAt(snap, count), `oldSnapshot@${step}`);
        }

        // Deduplicated appends
        for (let step = 0; step < 20; step += 1) {
            store.append([makeAdversarialEvent(step * 7)]);
            assertObjectIsDeep(diagnosticsAt(store.events), baselineAt(store.events), `dedup@${step}`);
        }
    });

    it("handles late out-of-order merges, retention eviction, and resets identically", () => {
        const store = new SessionStore({ maxLiveEvents: 4096 });
        store.reset("live", "merge-base");
        const initial = Array.from({ length: 120 }, (_, i) => makeAdversarialEvent(i, "merge"));
        store.append(initial);
        assertObjectIsDeep(diagnosticsAt(store.events), baselineAt(store.events), "merge initial");

        const next = makeRng(0x55aa1234);
        const beforeMerge = diagnosticsIndexStats();
        for (let step = 0; step < 80; step += 1) {
            const late = makeAdversarialEvent(2000 + step, "late");
            late.mono_ns = (next() % 55) * 50_000_000 + step;
            store.append([late]);
            assertObjectIsDeep(diagnosticsAt(store.events), baselineAt(store.events), `lateMerge@${step}`);
        }
        const afterMerge = diagnosticsIndexStats();
        expect(afterMerge.declined).toBeGreaterThan(beforeMerge.declined);

        // Retention eviction
        const retained = new SessionStore({ maxLiveEvents: 91, maxLiveBytes: 1024 * 1024 });
        retained.reset("live", "retention");
        // Seed initial snapshot so retention eviction declines transfer on an indexed snapshot
        retained.append([makeAdversarialEvent(0, "ret-seed")]);
        assertObjectIsDeep(diagnosticsAt(retained.events), baselineAt(retained.events), "retention@seed");
        const beforeRetention = diagnosticsIndexStats();
        for (let tick = 1; tick < 180; tick += 1) {
            retained.append([makeAdversarialEvent(tick * 2, "ret"), makeAdversarialEvent(tick * 2 + 1, "ret")]);
            const events = retained.events;
            const count = tick % 4 === 0 ? Math.floor(events.length / 2) : undefined;
            assertObjectIsDeep(diagnosticsAt(events, count), baselineAt(events, count), `retention@${tick}`);
        }
        expect(retained.droppedByRetention).toBeGreaterThan(0);
        expect(diagnosticsIndexStats().declined).toBeGreaterThan(beforeRetention.declined);

        // Resets & reloads
        for (let gen = 0; gen < 6; gen += 1) {
            store.reset("live", `reset-${gen}`);
            assertObjectIsDeep(diagnosticsAt(store.events), baselineAt(store.events), `emptyReset@${gen}`);
            for (let step = 0; step < 12; step += 1) {
                const start = gen * 32 + step * 2;
                store.append([
                    makeAdversarialEvent(start, `reload-${gen}`),
                    makeAdversarialEvent(start + 1, `reload-${gen}`),
                ]);
                assertObjectIsDeep(diagnosticsAt(store.events), baselineAt(store.events), `reload@${gen}:${step}`);
            }
        }
    });

    it("falls back cleanly on unmarked plain arrays and handles all cursor boundary values", () => {
        const plain = Array.from({ length: 128 }, (_, i) => makeAdversarialEvent(i, "plain"));
        const next = makeRng(0xbeef);
        for (let step = 0; step < 32; step += 1) {
            const count = next() % (plain.length + 1);
            assertObjectIsDeep(diagnosticsAt(plain, count), baselineAt(plain, count), `plain@${step}`);
        }
        const boundaries = [
            undefined,
            Number.NaN,
            Number.NEGATIVE_INFINITY,
            Number.POSITIVE_INFINITY,
            -1,
            -0,
            0,
            0.5,
            1.99,
            17.5,
            plain.length + 10,
        ];
        for (const boundary of boundaries) {
            assertObjectIsDeep(diagnosticsAt(plain, boundary), baselineAt(plain, boundary), `boundary@${show(boundary)}`);
        }
    });

    it("matches runDiagnostics across RunOptions kind permutations, non-finite config values, and taskKeys mutation", () => {
        const store = new SessionStore({ maxLiveEvents: 4096 });
        store.reset("live", "options-combined");
        for (const fixture of DIAGNOSTIC_CASES) {
            if (fixture.expect === "positive") {
                store.append(fixture.events);
            }
        }
        const combined = store.events;
        const permutations: (readonly FindingKind[] | undefined)[] = [
            undefined,
            [],
            FINDING_KINDS,
            [...FINDING_KINDS].reverse(),
            ["resource-pressure", "budget-pressure", "budget-pressure", "resource-pressure"],
            [...FINDING_KINDS, ...FINDING_KINDS],
        ];
        const numbers = [-0, 0, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0.1, 1 / 3, 0.85, 0.95, 1, 2.5, -1];
        for (let step = 0; step < 72; step += 1) {
            const n = numbers[step % numbers.length]!;
            const nextN = numbers[(step + 1) % numbers.length]!;
            const options: RunOptions = {
                kinds: permutations[step % permutations.length],
                config: {
                    budget: { warnFraction: n, criticalFraction: nextN },
                    compaction: { churnCount: n, windowMs: step % 2 === 0 ? n : 60_000 },
                    noProgress: { repeatCount: n },
                    retryStorm: { count: n, windowMs: step % 2 === 0 ? 10_000 : n },
                    cacheThrash: { windowMs: step % 2 === 0 ? 5_000 : n, minLookups: n, baselineHitRate: n, dropRatio: n, evictionCount: n },
                    modelChurn: { count: n, windowMs: step % 2 === 0 ? 60_000 : n },
                    latency: { baselineSize: n, minBaseline: n, factor: n, minExcessMs: n },
                    errorBurst: { count: n, windowMs: step % 2 === 0 ? 5_000 : n },
                    resource: { warnFraction: n, criticalFraction: nextN },
                },
            };
            const count = step % 5 === 0 ? Math.floor(combined.length / 2) : undefined;
            assertObjectIsDeep(diagnosticsAt(combined, count, options), baselineAt(combined, count, options), `options@${step}`);
        }

        // Mutating taskKeys array after a call must not corrupt cached config comparison
        const taskKeys = ["unused"];
        const r1 = diagnosticsAt(combined, undefined, { config: { duplicateWorker: { taskKeys } } });
        assertObjectIsDeep(r1, baselineAt(combined, undefined, { config: { duplicateWorker: { taskKeys } } }), "taskKeys before");
        expect(r1.filter((f) => f.kind === "duplicate-worker").length).toBe(0);
        taskKeys.push("task_hash");
        const r2 = diagnosticsAt(combined, undefined, { config: { duplicateWorker: { taskKeys } } });
        assertObjectIsDeep(r2, baselineAt(combined, undefined, { config: { duplicateWorker: { taskKeys } } }), "taskKeys after");
        expect(r2.filter((f) => f.kind === "duplicate-worker").length).toBeGreaterThanOrEqual(1);
    });

    it("promotes resource-pressure on first possible GPU spill, suppresses retroactively on late device inventory, and matches on seeks", () => {
        const mib = 2 ** 20;
        const gpuProducer = { name: "spill-fixture", version: "1", node_id: "gpu-node", instance_id: "gpu-main" };
        const baseSample = {
            backend: "llamaserver",
            device_id: "gpu:0",
            samples: 1,
            status: "ok",
            dedicated_bytes: 80 * mib,
            shared_bytes: 48 * mib,
            spill_threshold_bytes: 32 * mib,
        };
        const gpuSteps: readonly [string, Record<string, unknown>, boolean][] = [
            ["backend.gpu_memory.sample", { ...baseSample, shared_bytes: 16 * mib }, false],
            ["backend.gpu_memory.sample", { ...baseSample, samples: 2 }, true],
            [
                "device.memory.sample",
                {
                    kind: "gpu",
                    is_integrated_uma: true,
                    used_bytes: 16 * mib,
                    dedicated_total_bytes: 64 * mib,
                    shared_total_bytes: 512 * mib,
                },
                false,
            ],
            ["backend.gpu_memory.sample", { ...baseSample, samples: 3, discrete_spilled: true }, true],
            ["backend.warning", { ...baseSample, code: "gpu.warning", active_devices: ["gpu:0"] }, true],
        ];
        const gpuOption: RunOptions = { kinds: ["resource-pressure"] };
        const store = new SessionStore({ maxLiveEvents: 1024 });
        store.reset("live", "gpu-spill");

        for (const [step, [eventType, attributes, expectedSpill]] of gpuSteps.entries()) {
            store.append([
                {
                    ...makeAdversarialEvent(step, "gpu-spill"),
                    event_type: eventType,
                    producer: gpuProducer,
                    session_id: "gpu-spill",
                    device_id: "gpu:0",
                    attributes,
                },
            ]);
            const actual = diagnosticsAt(store.events, undefined, gpuOption);
            const expected = baselineAt(store.events, undefined, gpuOption);
            assertObjectIsDeep(actual, expected, `gpuSpill@${step}`);
            expect(actual.some((f) => f.facts.signal === "vram-spill"), `step ${step}`).toBe(expectedSpill);
        }

        for (const count of [2, 1, 4, 3, 5]) {
            assertObjectIsDeep(
                diagnosticsAt(store.events, count, gpuOption),
                baselineAt(store.events, count, gpuOption),
                `gpuSeek@${count}`,
            );
        }

        // (a) Late model.load.completed carrying active_devices / combined_pool_active after a spill
        const hybridStore = new SessionStore({ maxLiveEvents: 1024 });
        hybridStore.reset("live", "gpu-late-model-load");
        const hybridSteps: readonly [string, Record<string, unknown>, string | null][] = [
            [
                "device.memory.sample",
                { kind: "gpu", is_integrated_uma: false, dedicated_total_bytes: 16 * 1024 * mib, used_bytes: 1024 * mib },
                "gpu:0",
            ],
            [
                "device.memory.sample",
                { kind: "gpu", is_integrated_uma: true, dedicated_total_bytes: 512 * mib, shared_total_bytes: 16 * 1024 * mib, used_bytes: 256 * mib },
                "gpu:1",
            ],
            [
                "backend.gpu_memory.sample",
                {
                    backend: "llamaserver",
                    samples: 1,
                    status: "ok",
                    dedicated_bytes: 80 * mib,
                    shared_bytes: 48 * mib,
                    spill_threshold_bytes: 32 * mib,
                },
                null,
            ],
            [
                "model.load.completed",
                { model: "hybrid-model", active_devices: ["gpu:0", "gpu:1"], combined_pool_active: true, resident: true },
                null,
            ],
        ];
        for (const [step, [eventType, attributes, deviceId]] of hybridSteps.entries()) {
            const ev = makeAdversarialEvent(100 + step, "gpu-hybrid");
            ev.event_type = eventType;
            ev.producer = gpuProducer;
            ev.session_id = "gpu-hybrid";
            ev.device_id = deviceId;
            ev.attributes = attributes;
            hybridStore.append([ev]);
            assertObjectIsDeep(
                diagnosticsAt(hybridStore.events, undefined, gpuOption),
                baselineAt(hybridStore.events, undefined, gpuOption),
                `gpuHybridLateLoad@${step}`,
            );
        }

        // (b) Explicit attributes.spilled: true without discrete_spilled or threshold overflow
        const explicitStore = new SessionStore({ maxLiveEvents: 1024 });
        explicitStore.reset("live", "gpu-explicit-spilled");
        const explicitEv = makeAdversarialEvent(200, "gpu-explicit");
        explicitEv.event_type = "backend.gpu_memory.sample";
        explicitEv.producer = gpuProducer;
        explicitEv.session_id = "gpu-explicit";
        explicitEv.device_id = "gpu:0";
        explicitEv.attributes = {
            backend: "llamaserver",
            device_id: "gpu:0",
            samples: 1,
            status: "ok",
            dedicated_bytes: 80 * mib,
            shared_bytes: 4 * mib,
            spilled: true,
        };
        explicitStore.append([explicitEv]);
        const explicitActual = diagnosticsAt(explicitStore.events, undefined, gpuOption);
        const explicitExpected = baselineAt(explicitStore.events, undefined, gpuOption);
        assertObjectIsDeep(explicitActual, explicitExpected, "gpuExplicitSpilled");
        expect(explicitActual.some((f) => f.facts.signal === "vram-spill")).toBe(true);
    });

    it("handles arbitrary budget/resource aliases, __proto__/null keys, and 1-ns burst boundaries", () => {
        const store = new SessionStore({ maxLiveEvents: 1024 });
        store.reset("live", "boundaries");
        const stress: ObservatoryEvent[] = [];
        const push = (type: string, atNs: number, attrs: Record<string, unknown>) => {
            const ev = makeAdversarialEvent(stress.length, "diag-stress");
            ev.event_type = type;
            ev.mono_ns = atNs;
            ev.session_id = "diagnostic-stress";
            ev.request_id = null;
            ev.agent_id = "agent-stress";
            ev.producer = { name: "stress", version: "1", node_id: "node-stress", instance_id: "stress-main" };
            ev.attributes = attrs;
            stress.push(ev);
        };
        for (let step = 0; step < 18; step += 1) {
            const ratio = [0.7999999999999999, 0.8, 0.95, 0.9500000000000001, 0.1, -0][step % 6]!;
            push("application.unclassified", step * 100_000_000, {
                context_id: "__proto__",
                used_tokens: ratio * 1000,
                limit_tokens: 1000,
            });
            push("unknown.telemetry", step * 100_000_000 + 1, {
                context_id: "null",
                used_tokens: Number.NaN,
                context_tokens: 950,
                context_limit: 1000,
            });
            push("device.memory.sample", step * 100_000_000 + 2, {
                kind: "ram",
                used_bytes: ratio * 10_000,
                total_bytes: 10_000,
            });
            push("kv.usage", step * 100_000_000 + 3, {
                scope: step % 2 === 0 ? "physical" : "request",
                occupancy: ratio,
                model_id: step % 2 === 0 ? -0 : "null",
            });
            push("kv.pressure", step * 100_000_000 + 4, { occupancy: ratio, scope: "physical" });
            push("guard.budget_pressure", step * 100_000_000 + 5, { used_fraction: ratio, budget: "context" });
        }
        for (const [index, atNs] of [0, 1, 4_999_999_999, 5_000_000_000, 5_000_000_001, 10_000_000_000, 10_000_000_001].entries()) {
            push(["tool.failed", "producer.error", "backend.load_failed"][index % 3]!, atNs, {});
            push("retry.scheduled", atNs, { tool_call_id: `call-${index % 2}` });
        }

        const opts: RunOptions = { kinds: ["budget-pressure", "resource-pressure", "error-burst", "retry-storm"] };
        for (let i = 0; i < stress.length; i += 2) {
            store.append(stress.slice(i, i + 2));
            assertObjectIsDeep(diagnosticsAt(store.events, undefined, opts), baselineAt(store.events, undefined, opts), `stress@${i}`);
        }
        const full = diagnosticsAt(store.events);
        assertObjectIsDeep(full, baselineAt(store.events), "stress full");
        for (const kind of ["budget-pressure", "resource-pressure", "error-burst", "retry-storm"] as const) {
            expect(full.some((f) => f.kind === kind), kind).toBe(true);
        }
    });

    it("isolates cached findings from caller mutation of arrays, facts, and nested objects", () => {
        const store = new SessionStore({ maxLiveEvents: 1024 });
        store.reset("live", "mutation-isolation");
        for (const fixture of DIAGNOSTIC_CASES) {
            if (fixture.expect === "positive") {
                store.append(fixture.events);
            }
        }
        const events = store.events;
        const snapshot = baselineAt(events);
        const first = diagnosticsAt(events);
        assertObjectIsDeep(first, snapshot, "before mutation");
        expect(first.length).toBeGreaterThan(0);

        // Mutate every returned finding, evidence array, and facts object
        for (const finding of first) {
            finding.summary = "CORRUPTED";
            finding.severity = "info";
            finding.evidenceEventIds.push("fake-id");
            finding.facts.injected = 999;
            for (const key of Object.keys(finding.facts)) {
                finding.facts[key] = "MUTATED";
            }
        }
        first.pop();

        // Subsequent read must be completely unaffected
        const second = diagnosticsAt(events);
        assertObjectIsDeep(second, snapshot, "after mutation");

        // Also test nested array/object deep cloning inside DiagnosticIndex directly (including own __proto__ key)
        const idx = new DiagnosticIndex();
        const ev = makeAdversarialEvent(0, "nested-clone");
        ev.event_type = "guard.budget_pressure";
        ev.attributes = { budget: "context", used_fraction: 0.99 };
        idx.apply(ev);
        const published = idx.report({ kinds: ["budget-pressure"] });
        expect(published.length).toBe(1);
        const internalFacts = (idx as unknown as { byKind: Record<string, { findings: Finding[] }> }).byKind["budget-pressure"]!.findings[0]!.facts as Record<string, unknown>;
        const nestedObj: Record<string, unknown> = { tags: ["a", "b"], created: new Date(1700000000000) };
        Object.defineProperty(nestedObj, "__proto__", {
            value: { polluted: false },
            enumerable: true,
            writable: true,
            configurable: true,
        });
        internalFacts.nested = nestedObj;

        const copy1 = idx.report({ kinds: ["budget-pressure"] });
        const n1 = copy1[0]!.facts.nested as unknown as { tags: string[]; created: Date; [key: string]: unknown };
        n1.tags.push("mutated");
        n1.created.setUTCFullYear(2099);
        (n1["__proto__"] as { polluted: boolean }).polluted = true;

        const copy2 = idx.report({ kinds: ["budget-pressure"] });
        const n2 = copy2[0]!.facts.nested as unknown as { tags: string[]; created: Date; [key: string]: unknown };
        expect(n2.tags).toEqual(["a", "b"]);
        expect(n2.created.getTime()).toBe(1700000000000);
        expect((n2["__proto__"] as { polluted: boolean }).polluted).toBe(false);
        expect(Object.prototype.hasOwnProperty.call(n2, "__proto__")).toBe(true);
    });
});
