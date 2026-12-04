// Deterministic generator for one synthetic Sonder X-ray session, including the
// per-tensor events of the 3D Memory view (xray.model.tensors,
// xray.faults.tensors) and the existing ones (see Sonder-Xray docs/EVENTS.md).
//
// SYNTHETIC DATA: every event is produced by this script, not by Sonder X-ray.
// The producer carries `synthetic: true` (unless the caller overrides it), so
// the UI labels the session as synthetic. Values are plausible shapes for tests
// and demos, not measurements of a model.
//
// Pure: nothing is read or written at import or call time, and the only
// randomness is a seeded PRNG, so the same options always return the same
// events. Tests import xrayFixtureEvents directly.
//
// Envelope: as the real X-ray builds it (src/telemetry.cpp): one main stream
// (ids `<instance>-<n>`) and one "samples" stream (producer.stream "samples",
// ids `<instance>-s<n>`), each with its own contiguous sequence, role
// "system", session id `xrs-<hex of the instance>`, mono_ns rising with
// emission order.

export const DEFAULT_INSTANCE_ID = "xr-5f3a9c1d2e44";
export const DEFAULT_START_MONO_NS = 5_000_000_000;
export const DEFAULT_SEED = 20261204;
/** Tensors per keyframe event: 32 keeps every event inside the 256-node budget. */
export const TABLE_CHUNK = 32;

const WALL_BASE_MS = Date.parse("2026-12-04T09:00:00.000Z");
const TICK_NS = 1_000_000_000;
const EVENT_GAP_NS = 1_000_000;
const MIB = 1024 * 1024;
const LUID = "0x00000000_0x0000C3F2";
const TARGET_PID = 4242;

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

/**
 * Returns the events of one synthetic X-ray session in emission order.
 *
 * @param {import("./xray-fixture-events.d.mts").XrayFixtureOptions} [options]
 * @returns {import("./xray-fixture-events.d.mts").XrayFixtureEvent[]}
 */
export function xrayFixtureEvents(options = {}) {
    const layers = intOption(options.layers, 12, 1, 128, "layers");
    const ticks = intOption(options.ticks, 40, 1, 100_000, "ticks");
    const perLayer = intOption(options.tensorsPerLayer, LAYER_TENSORS.length, 1, LAYER_TENSORS.length, "tensorsPerLayer");
    const instance = options.instanceId ?? DEFAULT_INSTANCE_ID;
    const startNs = intOption(options.startMonoNs, DEFAULT_START_MONO_NS, 0, Number.MAX_SAFE_INTEGER - 10 ** 15, "startMonoNs");
    const synthetic = options.synthetic ?? true;
    const rand = rng(options.seed ?? DEFAULT_SEED);
    const hex = instance.startsWith("xr-") ? instance.slice(3) : instance;
    const sessionId = `xrs-${hex}`;
    const modelFile = "synthetic-xray-12l.gguf";
    const model = "synthetic-xray-12l";

    const tensors = buildTensors(layers, perLayer);
    const count = tensors.length;
    const totalBytes = tensors.reduce((sum, t) => sum + t.bytes, 0);
    const keyframeTick = Math.max(1, Math.floor(ticks / 2));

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

    // True state, per tensor, as the collector would measure it.
    const ratio = tensors.map(() => round3(0.9 + rand() * 0.1));
    const reported = ratio.slice();
    const faultTotal = tensors.map(() => 0);
    const faultBytes = tensors.map(() => 0);
    const faultReported = tensors.map(() => 0);
    const layerFaults = new Array(layers).fill(0);
    const groupFaults = Object.fromEntries(GROUPS.map((g) => [g, 0]));
    let faultsAll = 0;
    let faultBytesAll = 0;
    let pageFaultsAll = 0;
    let peakWorking = 0;

    // A few middle layers go cold (offloaded) and come back.
    const coldFrom = Math.max(0, Math.floor(layers / 4));
    const coldTo = Math.min(layers - 1, coldFrom + Math.max(1, Math.floor(layers / 6)) - 1);
    const goColdTick = Math.max(2, Math.floor(ticks / 4));
    const returnTick = Math.max(goColdTick + 3, Math.floor((ticks * 5) / 8));
    const target = (t, tick) => {
        if (t.layer < coldFrom || t.layer > coldTo) {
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

    const mappedAttrs = {
        model,
        model_file: modelFile,
        pid: TARGET_PID,
        file_bytes: totalBytes + 4096,
        view_bytes: totalBytes + 4096,
        view_offset: 0,
        architecture: "llama",
        gguf_name: model,
        gguf_version: 3,
        tensor_count: count,
        layer_count: layers,
        data_offset: 4096,
        page_size: 4096,
        si_model: "synthetic-llama",
    };

    emit("xray.attached", { pid: TARGET_PID, process_name: "sonder-infer.exe", platform: "windows", page_size: 4096, large_page_minimum: 2 * MIB });
    emit("xray.fault_tracing", { pid: TARGET_PID, hard_fault_tracing: "on" });
    emit("xray.model.mapped", mappedAttrs);

    const keyframe = (tableSeq) => {
        const parts = Math.ceil(count / TABLE_CHUNK);
        for (let part = 0; part < parts; part += 1) {
            const rows = [];
            for (let i = part * TABLE_CHUNK; i < Math.min(count, (part + 1) * TABLE_CHUNK); i += 1) {
                const t = tensors[i];
                rows.push({ tensor: t.name, layer: t.layer, group: t.group, type: t.type, bytes: t.bytes, resident_ratio: ratio[i] });
            }
            emit("xray.model.tensors", {
                model,
                model_file: modelFile,
                table_seq: tableSeq,
                part,
                parts,
                tensor_count: count,
                tensors: rows,
            });
        }
        // A keyframe corrects drift: later changes are measured against it.
        for (let i = 0; i < count; i += 1) {
            reported[i] = ratio[i];
        }
    };

    for (let tick = 0; tick < ticks; tick += 1) {
        clockNs = startNs + (tick + 1) * TICK_NS;
        const before = ratio.slice();
        if (tick > 0) {
            for (let i = 0; i < count; i += 1) {
                const goal = target(tensors[i], tick);
                if (goal === null) {
                    // Sub-threshold wobble, so keyframes differ from the last reported change.
                    ratio[i] = round3(Math.min(1, Math.max(0, ratio[i] + (rand() - 0.5) * 0.02)));
                } else {
                    // Step towards the goal in at most 0.5 per tick.
                    const step = Math.max(-0.5, Math.min(0.5, goal - ratio[i]));
                    ratio[i] = round3(Math.min(1, Math.max(0, ratio[i] + step)));
                }
            }
        }

        // Hard faults hit tensors whose pages come back from disk.
        let tickFaults = 0;
        let tickFaultBytes = 0;
        for (let i = 0; i < count; i += 1) {
            const gained = ratio[i] - before[i];
            if (tick > 0 && gained >= 0.05) {
                const n = Math.max(1, Math.round((gained * tensors[i].bytes) / 262144));
                const b = n * 65536;
                faultTotal[i] += n;
                faultBytes[i] += b;
                tickFaults += n;
                tickFaultBytes += b;
                if (tensors[i].layer >= 0) {
                    layerFaults[tensors[i].layer] += n;
                }
                groupFaults[tensors[i].group] += n;
            }
        }
        faultsAll += tickFaults;
        faultBytesAll += tickFaultBytes;
        pageFaultsAll += tickFaults + 40;

        // Weighted residency, per layer and per group.
        const layerBytes = new Array(layers).fill(0);
        const layerRes = new Array(layers).fill(0);
        const groupBytes = Object.fromEntries(GROUPS.map((g) => [g, 0]));
        const groupRes = Object.fromEntries(GROUPS.map((g) => [g, 0]));
        let resident = 0;
        for (let i = 0; i < count; i += 1) {
            const t = tensors[i];
            const r = t.bytes * ratio[i];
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

        emit(
            "xray.residency.sample",
            {
                model,
                model_file: modelFile,
                total_bytes: totalBytes,
                resident_bytes: residentBytes,
                resident_ratio: round3(resident / totalBytes),
                large_page_bytes: 0,
                locked_bytes: 0,
                shared_bytes: 0,
                numa: [{ node: 0, bytes: residentBytes }],
                groups,
                layer_count: layers,
                layer_bucket: 1,
                layers: layerRes.map((r, l) => round3(r / layerBytes[l])),
            },
            "samples",
        );
        peakWorking = Math.max(peakWorking, residentBytes);
        emit(
            "xray.process.sample",
            {
                pid: TARGET_PID,
                page_faults: tickFaults + 40,
                page_faults_total: pageFaultsAll,
                working_set_bytes: residentBytes + 300 * MIB,
                peak_working_set_bytes: peakWorking + 300 * MIB,
                private_bytes: 300 * MIB,
                pagefile_bytes: 320 * MIB,
            },
            "samples",
        );
        const coldBytes = totalBytes - residentBytes;
        emit(
            "xray.gpu.sample",
            {
                pid: TARGET_PID,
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

        if (tick === 0) {
            keyframe(1);
        } else {
            // xray.tensors.changed: moves of 5 points or more since the last report,
            // at most 32 per event, at most 16 events per tick.
            const moved = [];
            for (let i = 0; i < count; i += 1) {
                if (Math.abs(ratio[i] - reported[i]) >= 0.05) {
                    moved.push(i);
                }
            }
            for (let at = 0, sent = 0; at < moved.length && sent < 16; at += 32, sent += 1) {
                const changes = [];
                for (const i of moved.slice(at, at + 32)) {
                    changes.push({ tensor: tensors[i].name, from: reported[i], to: ratio[i] });
                    reported[i] = ratio[i];
                }
                emit("xray.tensors.changed", { model, model_file: modelFile, changes });
            }
        }

        emit(
            "xray.faults.sample",
            {
                model,
                model_file: modelFile,
                hard_faults: tickFaults,
                hard_fault_bytes: tickFaultBytes,
                hard_faults_total: faultsAll,
                hard_fault_bytes_total: faultBytesAll,
                layer_bucket: 1,
                layers_total: layerFaults.slice(),
                groups_total: { ...groupFaults },
                tracer_dropped: 0,
            },
            "samples",
        );
        // xray.faults.tensors: tensors whose total changed since their last report,
        // at most 32 per event; the rest follow next tick.
        const faulted = [];
        for (let i = 0; i < count && faulted.length < 32; i += 1) {
            if (faultTotal[i] !== faultReported[i]) {
                faulted.push(i);
            }
        }
        if (faulted.length > 0) {
            emit(
                "xray.faults.tensors",
                {
                    model,
                    model_file: modelFile,
                    tensors: faulted.map((i) => {
                        faultReported[i] = faultTotal[i];
                        return { tensor: tensors[i].name, hard_faults_total: faultTotal[i], hard_fault_bytes_total: faultBytes[i] };
                    }),
                },
                "samples",
            );
        }

        if (tick === keyframeTick) {
            keyframe(2);
        }
    }
    return out;
}
