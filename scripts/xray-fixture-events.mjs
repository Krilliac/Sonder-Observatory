// Deterministic generator for one synthetic Sonder X-ray session, including the
// per-tensor events of the 3D Memory view (xray.model.tensors,
// xray.tensors.changed, xray.faults.tensors) and the existing ones, in the
// shapes of Sonder X-ray 0.2.0 (Sonder-Xray docs/EVENTS.md).
//
// Every model event carries `mapping`: an integer from 1 that X-ray gives each
// mapping, unique within one run (one producer instance) and never reused. A
// re-map gets a new id. Two mappings can carry the same `model` and
// `model_file` (option `sameName`); `mapping` is what tells them apart.
//
// SYNTHETIC DATA: every event is produced by this script, not by Sonder X-ray.
// The producer carries `synthetic: true` (unless the caller overrides it), so
// the UI labels the session as synthetic. Values are plausible shapes for tests
// and demos, not measurements of a model.
//
// Pure: nothing is read or written at import or call time, and the only
// randomness is a seeded PRNG, so the same options always return the same
// events. Tests import xrayFixtureEvents / xrayFixtureSession directly.
//
// Envelope: as the real X-ray builds it (src/telemetry.cpp): one main stream
// (ids `<instance>-<n>`) and one "samples" stream (producer.stream "samples",
// ids `<instance>-s<n>`), each with its own contiguous sequence, role
// "system", session id `xrs-<hex of the instance>`, mono_ns rising with
// emission order.
//
// One tick, as the real collector emits it (src/collector.cpp): per model the
// residency sample and (with tracing) the faults sample on the samples stream,
// then on the main stream xray.faults.tensors (change-only), then the tensor
// table when a keyframe is due, else xray.tensors.changed; after the models,
// the process and GPU samples.

export const DEFAULT_INSTANCE_ID = "xr-5f3a9c1d2e44";
export const DEFAULT_START_MONO_NS = 5_000_000_000;
export const DEFAULT_SEED = 20261204;
/**
 * Tensors per keyframe event, as X-ray 0.2.0 sends them. Counting every JSON
 * value of `attributes` (the object itself included, and `mapping`), a full
 * part with the two fault totals per row is 228 values, 229 with `si_model`;
 * without the totals 180 and 181. All are inside the consumer's 256-node budget.
 */
export const TABLE_CHUNK = 24;
/** Entries per xray.tensors.changed / xray.faults.tensors event, and events of each per model per tick. */
const ENTRY_CHUNK = 32;
const EVENTS_PER_TICK = 16;

const WALL_BASE_MS = Date.parse("2026-12-04T09:00:00.000Z");
const TICK_NS = 1_000_000_000;
const EVENT_GAP_NS = 1_000_000;
const MIB = 1024 * 1024;
const LUID = "0x00000000_0x0000C3F2";
const TARGET_PID = 4242;

/** The pid of the process an instance watches: TARGET_PID for the default instance, another fixed number for every other id. */
function pidOf(instance) {
    if (instance === DEFAULT_INSTANCE_ID) {
        return TARGET_PID;
    }
    let hash = 2166136261;
    for (let i = 0; i < instance.length; i += 1) {
        hash = Math.imul(hash ^ instance.charCodeAt(i), 16777619) >>> 0;
    }
    return TARGET_PID + 1 + (hash % 20000);
}

/** Per-layer tensors in file order: [suffix, group, type, bytes]. */
const LAYER_TENSORS = [
    ["attn_norm", "norm", "F32", 16 * 1024],
    ["attn_q", "attn", "Q4_K", 8 * MIB],
    ["attn_k", "attn", "Q4_K", 2 * MIB],
    ["attn_v", "attn", "Q6_K", 2 * MIB],
    ["attn_output", "attn", "Q4_K", 8 * MIB],
    ["ffn_norm", "norm", "F32", 16 * 1024],
    ["ffn_gate", "ffn", "Q4_K", 22 * MIB],
    ["ffn_up", "ffn", "Q4_K", 22 * MIB],
    ["ffn_down", "ffn", "Q6_K", 28 * MIB],
];
const GROUPS = ["attn", "ffn", "norm", "embd", "output"];

/** Mulberry32: tiny seeded PRNG (same as scripts/gen-large-fixture.mjs). */
function rng(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function round3(x) {
    return Math.round(x * 1000) / 1000;
}

function intOption(value, fallback, min, max, name) {
    const v = value ?? fallback;
    if (!Number.isInteger(v) || v < min || v > max) {
        throw new Error(`${name} must be an integer from ${min} to ${max}`);
    }
    return v;
}

/** Builds the tensor list in GGUF file order. */
function buildTensors(layers, perLayer) {
    const list = [];
    const add = (name, layer, group, type, bytes) => list.push({ name, layer, group, type, bytes });
    add("token_embd.weight", -1, "embd", "Q4_K", 100 * MIB);
    for (let l = 0; l < layers; l += 1) {
        for (let i = 0; i < perLayer; i += 1) {
            const [suffix, group, type, bytes] = LAYER_TENSORS[i];
            add(`blk.${l}.${suffix}.weight`, l, group, type, bytes);
        }
    }
    add("output_norm.weight", -1, "norm", "F32", 16 * 1024);
    add("output.weight", -1, "output", "Q6_K", 100 * MIB);
    return list;
}

/** Fault totals are per mapping: a new mapping starts them at 0, and the consumer knows none until its table. */
function resetFaults(m) {
    m.faultTotal = m.tensors.map(() => 0);
    m.faultBytes = m.tensors.map(() => 0);
    // The total last sent in an xray.faults.tensors entry (hard_faults is counted from it).
    m.faultReported = m.tensors.map(() => 0);
    // The totals the consumer holds (a table row, then later entries); null = never sent.
    m.knownFaults = m.tensors.map(() => null);
    m.knownFaultBytes = m.tensors.map(() => null);
    m.layerFaults = new Array(m.layers).fill(0);
    m.groupFaults = Object.fromEntries(GROUPS.map((g) => [g, 0]));
    m.faultsAll = 0;
    m.faultBytesAll = 0;
    m.faultCursor = 0;
}

/** One mapped model file: its tensors, the collector's true state and what the consumer has been sent. */
function makeModel(model, modelFile, siModel, layers, perLayer, rand, baseRatio = 0.9) {
    const tensors = buildTensors(layers, perLayer);
    // A few middle layers go cold (offloaded) and come back.
    const coldFrom = Math.max(0, Math.floor(layers / 4));
    const coldTo = Math.min(layers - 1, coldFrom + Math.max(1, Math.floor(layers / 6)) - 1);
    const m = {
        model,
        modelFile,
        siModel,
        layers,
        tensors,
        count: tensors.length,
        totalBytes: tensors.reduce((sum, t) => sum + t.bytes, 0),
        coldFrom,
        coldTo,
        // True state, per tensor, as the collector would measure it.
        ratio: tensors.map(() => round3(baseRatio + rand() * 0.1)),
        // The ratio the consumer last received (a table row or a change entry).
        reported: tensors.map(() => 0),
        tableSeq: 0,
        mappedTick: 0,
        changeCursor: 0,
        // X-ray's id of the mapping; given when the mapping is announced.
        mapping: 0,
    };
    resetFaults(m);
    return m;
}

/**
 * Returns one synthetic X-ray session: its events in emission order and, per
 * tick, what a consumer holding every event up to the end of that tick must
 * show for each tensor.
 *
 * @param {import("./xray-fixture-events.d.mts").XrayFixtureOptions} [options]
 * @returns {import("./xray-fixture-events.d.mts").XrayFixtureSession}
 */
export function xrayFixtureSession(options = {}) {
    const layers = intOption(options.layers, 12, 1, 128, "layers");
    const ticks = intOption(options.ticks, 40, 1, 100_000, "ticks");
    const perLayer = intOption(options.tensorsPerLayer, LAYER_TENSORS.length, 1, LAYER_TENSORS.length, "tensorsPerLayer");
    const modelCount = intOption(options.models, 1, 1, 2, "models");
    const sameName = options.sameName ?? false;
    if (typeof sameName !== "boolean" || (sameName && modelCount !== 2)) {
        throw new Error("sameName must be a boolean, and needs models: 2");
    }
    const remapTick = options.remapTick === undefined || options.remapTick === null ? null : intOption(options.remapTick, 1, 1, ticks - 1, "remapTick");
    const keyframeTicks = options.keyframeTicks ?? [Math.max(1, Math.floor(ticks / 2))];
    if (!Array.isArray(keyframeTicks) || keyframeTicks.some((t) => !Number.isInteger(t) || t < 0)) {
        throw new Error("keyframeTicks must be an array of tick numbers");
    }
    const tracing = options.hardFaultTracing ?? true;
    const instance = options.instanceId ?? DEFAULT_INSTANCE_ID;
    // Another X-ray instance watches another process: every instance id but the default one has its own pid.
    const pid = pidOf(instance);
    const startNs = intOption(options.startMonoNs, DEFAULT_START_MONO_NS, 0, Number.MAX_SAFE_INTEGER - 10 ** 15, "startMonoNs");
    const synthetic = options.synthetic ?? true;
    const rand = rng(options.seed ?? DEFAULT_SEED);
    const hex = instance.startsWith("xr-") ? instance.slice(3) : instance;
    const sessionId = `xrs-${hex}`;

    const models = [makeModel("synthetic-xray-12l", "synthetic-xray-12l.gguf", "synthetic-llama", layers, perLayer, rand)];
    if (modelCount === 2) {
        // A second, smaller file mapped by the same process: same producer, same two streams.
        const auxLayers = Math.max(1, Math.ceil(layers / 2));
        if (sameName) {
            // The same `model` and `model_file` as the first (a draft model with the main model's basename): fewer
            // tensors and about 60% resident where the first is above 90%. Only `mapping` tells the two apart.
            models.push(makeModel(models[0].model, models[0].modelFile, null, auxLayers, perLayer, rand, 0.55));
        } else {
            models.push(makeModel("synthetic-xray-aux", "synthetic-xray-aux.gguf", null, auxLayers, perLayer, rand));
        }
    }
    let nextMapping = 1;
    const newMapping = (m) => {
        m.mapping = nextMapping;
        nextMapping += 1;
    };

    // The envelope's two sequence streams and the emission clock.
    const seq = { main: 0, samples: 0 };
    let clockNs = startNs;
    const out = [];
    const emit = (type, attributes, stream = "main") => {
        const n = seq[stream];
        seq[stream] += 1;
        const producer = {
            name: "sonder-xray",
            version: "0.2.0",
            node_id: "synthetic-host",
            instance_id: instance,
            role: "system",
            synthetic,
        };
        if (stream === "samples") {
            producer.stream = "samples";
        }
        out.push({
            schema: "sonder.observatory.event/1",
            event_id: stream === "samples" ? `${instance}-s${n}` : `${instance}-${n}`,
            sequence: n,
            event_type: type,
            wall_time: new Date(WALL_BASE_MS + Math.round((clockNs - startNs) / 1e6)).toISOString(),
            mono_ns: clockNs,
            session_id: sessionId,
            run_id: null,
            request_id: null,
            model_instance_id: null,
            device_id: null,
            producer,
            sampling: { level: "standard", sampled: true },
            attributes,
        });
        clockNs += EVENT_GAP_NS;
    };

    const goColdTick = Math.max(2, Math.floor(ticks / 4));
    const returnTick = Math.max(goColdTick + 3, Math.floor((ticks * 5) / 8));
    const target = (m, t, tick) => {
        if (t.layer < m.coldFrom || t.layer > m.coldTo) {
            return null;
        }
        if (tick >= returnTick + 2) {
            return 1;
        }
        if (tick >= returnTick) {
            return 0.5;
        }
        if (tick >= goColdTick + 2) {
            return 0;
        }
        if (tick >= goColdTick) {
            return 0.5;
        }
        return null;
    };

    const mappedAttrs = (m) => {
        const attrs = {
            model: m.model,
            model_file: m.modelFile,
            mapping: m.mapping,
            pid,
            file_bytes: m.totalBytes + 4096,
            view_bytes: m.totalBytes + 4096,
            view_offset: 0,
            architecture: "llama",
            gguf_name: m.model,
            gguf_version: 3,
            tensor_count: m.count,
            layer_count: m.layers,
            data_offset: 4096,
            page_size: 4096,
        };
        if (m.siModel !== null) {
            attrs.si_model = m.siModel;
        }
        return attrs;
    };

    // xray.faults.tensors: change-only, an entry per tensor whose total rose since its
    // last entry (so hard_faults >= 1); at most 32 entries per event and 16 events per
    // tick, the scan resuming after the last tensor reported.
    const emitTensorFaults = (m) => {
        const batches = [];
        let cur = [];
        let next = m.faultCursor % m.count;
        for (let k = 0; k < m.count; k += 1) {
            const i = (m.faultCursor + k) % m.count;
            if (m.faultTotal[i] <= m.faultReported[i]) {
                continue;
            }
            if (cur.length >= ENTRY_CHUNK) {
                batches.push(cur);
                cur = [];
            }
            if (batches.length >= EVENTS_PER_TICK) {
                // The rest report next tick.
                next = i;
                break;
            }
            cur.push({
                tensor: m.tensors[i].name,
                hard_faults: m.faultTotal[i] - m.faultReported[i],
                hard_faults_total: m.faultTotal[i],
                hard_fault_bytes_total: m.faultBytes[i],
            });
            m.faultReported[i] = m.faultTotal[i];
            m.knownFaults[i] = m.faultTotal[i];
            m.knownFaultBytes[i] = m.faultBytes[i];
            next = (i + 1) % m.count;
        }
        m.faultCursor = next;
        if (cur.length > 0) {
            batches.push(cur);
        }
        for (const entries of batches) {
            emit("xray.faults.tensors", { model: m.model, model_file: m.modelFile, mapping: m.mapping, tensors: entries });
        }
    };

    // xray.model.tensors: the table with the current ratios and (with tracing) the
    // current totals, in parts of TABLE_CHUNK rows. It resets the change baseline.
    const emitTable = (m) => {
        m.tableSeq += 1;
        const parts = Math.ceil(m.count / TABLE_CHUNK);
        for (let part = 0; part < parts; part += 1) {
            const rows = [];
            for (let i = part * TABLE_CHUNK; i < Math.min(m.count, (part + 1) * TABLE_CHUNK); i += 1) {
                const t = m.tensors[i];
                const row = { tensor: t.name, layer: t.layer, group: t.group, type: t.type, bytes: t.bytes, resident_ratio: m.ratio[i] };
                if (tracing) {
                    // Absent fields mean "not traced", not 0.
                    row.hard_faults_total = m.faultTotal[i];
                    row.hard_fault_bytes_total = m.faultBytes[i];
                    m.knownFaults[i] = m.faultTotal[i];
                    m.knownFaultBytes[i] = m.faultBytes[i];
                }
                m.reported[i] = m.ratio[i];
                rows.push(row);
            }
            // Every part repeats what xray.model.mapped says about the file, so a consumer
            // whose history starts after that event can still name the model.
            const attrs = {
                model: m.model,
                model_file: m.modelFile,
                mapping: m.mapping,
                table_seq: m.tableSeq,
                part,
                parts,
                tensor_count: m.count,
                architecture: "llama",
                layer_count: m.layers,
                file_bytes: m.totalBytes + 4096,
            };
            if (m.siModel !== null) {
                attrs.si_model = m.siModel;
            }
            attrs.tensors = rows;
            emit("xray.model.tensors", attrs);
        }
    };

    // xray.tensors.changed: moves of 5 points or more since the value the consumer
    // holds, at most 32 per event and 16 events per tick, with a rotating scan.
    const emitTensorChanges = (m) => {
        const batches = [];
        let cur = [];
        let next = m.changeCursor % m.count;
        for (let k = 0; k < m.count; k += 1) {
            const i = (m.changeCursor + k) % m.count;
            if (Math.abs(m.ratio[i] - m.reported[i]) < 0.05) {
                continue;
            }
            if (cur.length >= ENTRY_CHUNK) {
                batches.push(cur);
                cur = [];
            }
            if (batches.length >= EVENTS_PER_TICK) {
                next = i;
                break;
            }
            cur.push({ tensor: m.tensors[i].name, from: m.reported[i], to: m.ratio[i] });
            m.reported[i] = m.ratio[i];
            next = (i + 1) % m.count;
        }
        m.changeCursor = next;
        if (cur.length > 0) {
            batches.push(cur);
        }
        for (const changes of batches) {
            emit("xray.tensors.changed", { model: m.model, model_file: m.modelFile, mapping: m.mapping, changes });
        }
    };

    emit("xray.attached", { pid, process_name: "sonder-infer.exe", platform: "windows", page_size: 4096, large_page_minimum: 2 * MIB });
    if (tracing) {
        emit("xray.fault_tracing", { pid, hard_fault_tracing: "on" });
    }
    for (const m of models) {
        newMapping(m);
        emit("xray.model.mapped", mappedAttrs(m));
    }

    let pageFaultsAll = 0;
    let peakWorking = 0;
    const tickTruth = [];

    for (let tick = 0; tick < ticks; tick += 1) {
        clockNs = startNs + (tick + 1) * TICK_NS;
        if (remapTick === tick) {
            // The first model's file is mapped again: a new mapping id, and totals and table_seq start over.
            const m = models[0];
            emit("xray.model.unmapped", mappedAttrs(m));
            newMapping(m);
            emit("xray.model.mapped", mappedAttrs(m));
            resetFaults(m);
            m.tableSeq = 0;
            m.mappedTick = tick;
            m.changeCursor = 0;
        }

        let tickFaultsAll = 0;
        let residentAll = 0;
        let totalAll = 0;
        for (const m of models) {
            const before = m.ratio.slice();
            if (tick > 0) {
                for (let i = 0; i < m.count; i += 1) {
                    const goal = target(m, m.tensors[i], tick);
                    if (goal === null) {
                        // Sub-threshold wobble, so keyframes differ from the last reported change.
                        m.ratio[i] = round3(Math.min(1, Math.max(0, m.ratio[i] + (rand() - 0.5) * 0.02)));
                    } else {
                        // Step towards the goal in at most 0.5 per tick.
                        const step = Math.max(-0.5, Math.min(0.5, goal - m.ratio[i]));
                        m.ratio[i] = round3(Math.min(1, Math.max(0, m.ratio[i] + step)));
                    }
                }
            }

            // Hard faults hit tensors whose pages come back from disk.
            let tickFaults = 0;
            let tickFaultBytes = 0;
            for (let i = 0; i < m.count; i += 1) {
                const gained = m.ratio[i] - before[i];
                if (tick > 0 && gained >= 0.05) {
                    const n = Math.max(1, Math.round((gained * m.tensors[i].bytes) / 262144));
                    const b = n * 65536;
                    m.faultTotal[i] += n;
                    m.faultBytes[i] += b;
                    tickFaults += n;
                    tickFaultBytes += b;
                    if (m.tensors[i].layer >= 0) {
                        m.layerFaults[m.tensors[i].layer] += n;
                    }
                    m.groupFaults[m.tensors[i].group] += n;
                }
            }
            m.faultsAll += tickFaults;
            m.faultBytesAll += tickFaultBytes;
            tickFaultsAll += tickFaults;

            // Weighted residency, per layer and per group.
            const layerBytes = new Array(m.layers).fill(0);
            const layerRes = new Array(m.layers).fill(0);
            const groupBytes = Object.fromEntries(GROUPS.map((g) => [g, 0]));
            const groupRes = Object.fromEntries(GROUPS.map((g) => [g, 0]));
            let resident = 0;
            for (let i = 0; i < m.count; i += 1) {
                const t = m.tensors[i];
                const r = t.bytes * m.ratio[i];
                resident += r;
                groupBytes[t.group] += t.bytes;
                groupRes[t.group] += r;
                if (t.layer >= 0) {
                    layerBytes[t.layer] += t.bytes;
                    layerRes[t.layer] += r;
                }
            }
            const groups = {};
            for (const g of GROUPS) {
                if (groupBytes[g] > 0) {
                    groups[g] = round3(groupRes[g] / groupBytes[g]);
                }
            }
            const residentBytes = Math.round(resident);
            residentAll += residentBytes;
            totalAll += m.totalBytes;

            emit(
                "xray.residency.sample",
                {
                    model: m.model,
                    model_file: m.modelFile,
                    mapping: m.mapping,
                    total_bytes: m.totalBytes,
                    resident_bytes: residentBytes,
                    resident_ratio: round3(resident / m.totalBytes),
                    large_page_bytes: 0,
                    locked_bytes: 0,
                    shared_bytes: 0,
                    numa: [{ node: 0, bytes: residentBytes }],
                    groups,
                    layer_count: m.layers,
                    layer_bucket: 1,
                    layers: layerRes.map((r, l) => round3(r / layerBytes[l])),
                },
                "samples",
            );
            if (tracing) {
                emit(
                    "xray.faults.sample",
                    {
                        model: m.model,
                        model_file: m.modelFile,
                        mapping: m.mapping,
                        hard_faults: tickFaults,
                        hard_fault_bytes: tickFaultBytes,
                        hard_faults_total: m.faultsAll,
                        hard_fault_bytes_total: m.faultBytesAll,
                        layer_bucket: 1,
                        layers_total: m.layerFaults.slice(),
                        groups_total: { ...m.groupFaults },
                        tracer_dropped: 0,
                    },
                    "samples",
                );
                emitTensorFaults(m);
            }
            // A keyframe in the first tick of a mapping and in every later keyframe tick;
            // no xray.tensors.changed for the model in a tick that sends its table.
            if (tick === m.mappedTick || (tick > m.mappedTick && keyframeTicks.includes(tick))) {
                emitTable(m);
            } else {
                emitTensorChanges(m);
            }
        }

        pageFaultsAll += tickFaultsAll + 40;
        peakWorking = Math.max(peakWorking, residentAll);
        emit(
            "xray.process.sample",
            {
                pid,
                page_faults: tickFaultsAll + 40,
                page_faults_total: pageFaultsAll,
                working_set_bytes: residentAll + 300 * MIB,
                peak_working_set_bytes: peakWorking + 300 * MIB,
                private_bytes: 300 * MIB,
                pagefile_bytes: 320 * MIB,
            },
            "samples",
        );
        const coldBytes = totalAll - residentAll;
        emit(
            "xray.gpu.sample",
            {
                pid,
                adapters: [
                    {
                        luid: LUID,
                        name: "Synthetic GPU",
                        dedicated_total_bytes: 16 * 1024 * MIB,
                        process_dedicated_bytes: Math.min(16 * 1024 * MIB, 2048 * MIB + Math.round(coldBytes * 0.5)),
                        process_shared_bytes: 64 * MIB,
                    },
                ],
                engines: [{ luid: LUID, engine: "Compute", utilization: round3(5 + rand() * 60) }],
            },
            "samples",
        );

        tickTruth.push({
            tick,
            eventCount: out.length,
            models: models.map((m) => ({
                model: m.model,
                modelFile: m.modelFile,
                mapping: m.mapping,
                tableSeq: m.tableSeq,
                tensors: m.tensors.map((t, i) => ({
                    tensor: t.name,
                    ratio: m.reported[i],
                    hardFaultsTotal: m.knownFaults[i],
                    hardFaultBytesTotal: m.knownFaultBytes[i],
                })),
            })),
        });
    }
    return { events: out, ticks: tickTruth };
}

/**
 * Returns the events of one synthetic X-ray session in emission order.
 *
 * @param {import("./xray-fixture-events.d.mts").XrayFixtureOptions} [options]
 * @returns {import("./xray-fixture-events.d.mts").XrayFixtureEvent[]}
 */
export function xrayFixtureEvents(options = {}) {
    return xrayFixtureSession(options).events;
}
