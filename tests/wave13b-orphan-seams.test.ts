import { describe, expect, it } from "vitest";
import { filterEvents } from "../src/export/filter";
import { buildReport } from "../src/export/report";
import { renderSobs } from "../src/export/sobs";
import { renderInspector, selectRequestLifecycleForEvent } from "../src/inspector/inspector";
import type { ObservatoryEvent } from "../src/protocol/events";
import { deriveGpuMemory } from "../src/query/gpuMemory";
import { derivePrefillDecode } from "../src/query/prefillDecode";
import { deriveRequestLifecycles, MAX_LIFECYCLE_TRANSITIONS } from "../src/replay/lifecycle";
import { SessionStore } from "../src/replay/session";
import { gpuCardModels, renderGpuCards } from "../src/renderer/gpuCards";
import { prefillDecodeSplitModel, renderPrefillDecodeSplit } from "../src/renderer/prefillDecodeCard";
import { eventSearchText, FilteredRows } from "../src/renderer/virtualWindow";
import { derivePipeline } from "../src/inference3d/derive";
import { buildEntityRows, sequenceOwnerText } from "../src/inference3d/panelEntities";
import { placementSummary } from "../src/xray3d/readout";
import { at } from "./helpers";

// SYNTHETIC: unit & fake-DOM tests for all 8 Wave-13B wired seams & export filter parity.

class FakeNode {
    readonly tagName: string;
    className = "";
    textContent = "";
    readonly attrs: Record<string, string> = {};
    readonly children: (FakeNode | string)[] = [];
    readonly listeners: Record<string, (() => void)[]> = {};

    constructor(tag: string) {
        this.tagName = tag.toUpperCase();
    }
    setAttribute(k: string, v: string): void {
        this.attrs[k] = v;
    }
    append(...kids: (FakeNode | string)[]): void {
        this.children.push(...kids);
    }
    addEventListener(type: string, fn: () => void): void {
        (this.listeners[type] ??= []).push(fn);
    }
    click(): void {
        for (const fn of this.listeners.click ?? []) {
            fn();
        }
    }
    get text(): string {
        return this.textContent + this.children.map((c) => (typeof c === "string" ? c : c.text)).join("");
    }
}

function findAll(roots: readonly unknown[], pred: (n: FakeNode) => boolean): FakeNode[] {
    const out: FakeNode[] = [];
    const visit = (x: unknown): void => {
        if (!(x instanceof FakeNode)) {
            return;
        }
        if (pred(x)) {
            out.push(x);
        }
        for (const c of x.children) {
            visit(c);
        }
    };
    for (const r of roots) {
        visit(r);
    }
    return out;
}

function withFakeDocument<T>(fn: () => T): T {
    const original = Object.getOwnPropertyDescriptor(globalThis, "document");
    Object.defineProperty(globalThis, "document", {
        configurable: true,
        value: {
            createElement: (tag: string) => new FakeNode(tag),
            createElementNS: (_ns: string, tag: string) => new FakeNode(tag),
            createTextNode: (t: string) => t,
        },
    });
    try {
        return fn();
    } finally {
        if (original) {
            Object.defineProperty(globalThis, "document", original);
        } else {
            Reflect.deleteProperty(globalThis, "document");
        }
    }
}

describe("Wave-13B Blueprint #1: 6-field parity between Events table and Export filters", () => {
    it("matches mixed-case run_id and producer name identically across virtualWindow, export/filter, report, and sobs with inclusive cutoff", () => {
        const target = at(1000, "inference.token.generated", {
            event_id: "Ev-Target-42",
            request_id: "Req-Mixed-99",
            run_id: "Run-Alpha-77",
            agent_id: "Agent-Beta-12",
            producer: {
                name: "Sonder-Inference-GPU",
                version: "0.2.0",
                node_id: "node-a",
                instance_id: "inf-1",
                role: "inference",
                synthetic: true,
            },
        });
        const later = at(2000, "inference.token.generated", {
            event_id: "Ev-Later-99",
            run_id: "Run-Alpha-77",
            producer: {
                name: "Sonder-Inference-GPU",
                version: "0.2.0",
                node_id: "node-a",
                instance_id: "inf-1",
                role: "inference",
                synthetic: true,
            },
        });
        const events = [target, later];
        const table = new FilteredRows();
        const sharedProbes = new Set(["inference.token", "run-alpha-77", "sonder-inference-gpu"]);

        for (const probe of ["inference.token", "ev-target-42", "req-mixed-99", "run-alpha-77", "agent-beta-12", "sonder-inference-gpu"]) {
            expect(eventSearchText(target)).toContain(probe);

            // Full-session parity on [target, later]: shared probes match 2, target-unique probes reject `later` (1).
            const expectedFullIds = sharedProbes.has(probe) ? ["Ev-Target-42", "Ev-Later-99"] : ["Ev-Target-42"];
            expect(table.update(events, { cls: "all", text: probe }), `table probe=${probe}`).toBe(expectedFullIds.length);
            expect(filterEvents(events, { cls: "all", text: probe.toUpperCase() }).map((e) => e.event_id)).toEqual(expectedFullIds);

            // With inclusive cutoff at target.mono_ns, every probe selects strictly Ev-Target-42.
            const filtered = filterEvents(events, { cls: "all", text: probe.toUpperCase(), toNs: target.mono_ns });
            expect(filtered.map((e) => e.event_id), `export probe=${probe}`).toEqual(["Ev-Target-42"]);

            const report = buildReport({ events, range: { cls: "all", text: probe.toUpperCase(), toNs: target.mono_ns } });
            expect(report.source.exportedEvents).toBe(1);

            const sobs = renderSobs(events, { cls: "all", text: probe.toUpperCase(), toNs: target.mono_ns });
            expect(sobs).toContain("Ev-Target-42");
            expect(sobs).not.toContain("Ev-Later-99");
        }

        // Absent query rejects cleanly everywhere.
        expect(table.update(events, { cls: "all", text: "no-such-value" })).toBe(0);
        expect(filterEvents(events, { cls: "all", text: "no-such-value" })).toEqual([]);
    });
});

describe("Wave-13B Blueprint #2: Inspector terminal request lifecycle anomalies", () => {
    it("renders lifecycle DOM (status/partial start/generation/late events/max-64 cap/clickable vs evicted links) and exercises selectRequestLifecycleForEvent fallback", () => {
        const prod = { name: "sonder-inference", version: "0.2.0", node_id: "node-a", instance_id: "inf-lc", role: "inference", synthetic: true };
        const store = new SessionStore();
        store.reset("live", "lc-sess");
        const events = [
            at(0, "request.started", { event_id: "g0-0", request_id: "r1", producer: prod, sequence: 0 }),
            at(10, "inference.decode.started", { event_id: "g0-1", request_id: "r1", producer: prod, sequence: 1 }),
            at(20, "request.cancelled", { event_id: "g0-2", request_id: "r1", producer: prod, sequence: 2 }),
            at(21, "inference.prefill.started", { event_id: "g0-late-1", request_id: "r1", producer: prod, sequence: 3 }),
            at(22, "inference.prefill.completed", { event_id: "g0-late-2", request_id: "r1", producer: prod, sequence: 4 }),
            at(23, "inference.token.generated", { event_id: "g0-late-3", request_id: "r1", producer: prod, sequence: 5 }),
            at(24, "scheduler.preempted", { event_id: "g0-late-4", request_id: "r1", producer: prod, sequence: 6 }),
            at(25, "request.completed", { event_id: "g0-late-5", request_id: "r1", producer: prod, sequence: 7 }),
            at(26, "request.failed", { event_id: "g0-late-6", request_id: "r1", producer: prod, sequence: 8 }),
            // Restart of same request_id opens generation 1.
            at(50, "request.started", { event_id: "g1-0", request_id: "r1", producer: prod, sequence: 9 }),
            at(60, "inference.decode.started", { event_id: "g1-1", request_id: "r1", producer: prod, sequence: 10 }),
        ];
        store.append(events);
        const lifecycles = deriveRequestLifecycles(store.events);
        expect(lifecycles.length).toBe(2);

        // Exact transition match + startNs <= mono_ns fallback for late non-transition events.
        expect(selectRequestLifecycleForEvent(lifecycles, events[2]!)!.generation).toBe(0);
        expect(selectRequestLifecycleForEvent(lifecycles, events[5]!)!.generation).toBe(0);
        expect(selectRequestLifecycleForEvent(lifecycles, events[5]!)!.lateEventsAfterTerminal).toBe(6);
        expect(selectRequestLifecycleForEvent(lifecycles, events[10]!)!.generation).toBe(1);
        expect(selectRequestLifecycleForEvent(lifecycles, events[10]!)!.lateEventsAfterTerminal).toBe(0);
        expect(selectRequestLifecycleForEvent(lifecycles, at(99, "session.heartbeat", { request_id: null }))).toBeUndefined();

        // Render DOM with g0-0 omitted from `events` so g0-0 displays "(not retained)" while g0-2 is clickable.
        const selectedEvents: ObservatoryEvent[] = [];
        const subset = events.slice(1);
        withFakeDocument(() => {
            const nodes = renderInspector(events[2]!, subset, {
                relativeTime: () => "0.020 s",
                onSelect: (e) => selectedEvents.push(e),
                onClose: () => {},
                requestLifecycle: (e) => selectRequestLifecycleForEvent(lifecycles, e),
            });
            const section = findAll(nodes, (n) => n.attrs["data-testid"] === "request-lifecycle")[0]!;
            expect(section).toBeDefined();
            expect(findAll([section], (n) => n.attrs["data-testid"] === "lifecycle-status")[0]!.text).toBe("cancelled · from decode");
            expect(findAll([section], (n) => n.attrs["data-testid"] === "lifecycle-generation")[0]!.text).toBe("0");
            expect(findAll([section], (n) => n.attrs["data-testid"] === "lifecycle-late-events")[0]!.text).toBe("6 after terminal");

            const trItems = findAll([section], (n) => n.attrs["data-testid"] === "lifecycle-transition");
            expect(trItems.length).toBe(3);
            expect(trItems[0]!.text).toContain("(not retained)");
            expect(findAll([trItems[0]!], (n) => n.tagName === "BUTTON").length).toBe(0);

            const cancelBtn = findAll([trItems[2]!], (n) => n.tagName === "BUTTON")[0]!;
            cancelBtn.click();
            expect(selectedEvents.map((e) => e.event_id)).toEqual(["g0-2"]);
        });

        // Partial start + >= MAX_LIFECYCLE_TRANSITIONS (max 64) cap note.
        const storm: ObservatoryEvent[] = [at(0, "inference.decode.started", { event_id: "ps-0", request_id: "storm", producer: prod, sequence: 0 })];
        for (let i = 1; i <= MAX_LIFECYCLE_TRANSITIONS + 10; i += 1) {
            storm.push(
                at(i * 2, i % 2 === 1 ? "scheduler.preempted" : "inference.decode.started", {
                    event_id: `ps-${i}`,
                    request_id: "storm",
                    producer: prod,
                    sequence: i,
                }),
            );
        }
        const stormLc = deriveRequestLifecycles(storm);
        expect(stormLc[0]!.partialStart).toBe(true);
        expect(stormLc[0]!.transitions.length).toBe(MAX_LIFECYCLE_TRANSITIONS);
        withFakeDocument(() => {
            const nodes = renderInspector(storm[0]!, storm, {
                relativeTime: () => "0.000 s",
                onSelect: () => {},
                onClose: () => {},
                requestLifecycle: (e) => selectRequestLifecycleForEvent(stormLc, e),
            });
            const section = findAll(nodes, (n) => n.attrs["data-testid"] === "request-lifecycle")[0]!;
            expect(findAll([section], (n) => n.tagName === "H3")[0]!.text).toContain(`max ${MAX_LIFECYCLE_TRANSITIONS}`);
            expect(findAll([section], (n) => n.attrs["data-testid"] === "lifecycle-status")[0]!.text).toContain("partial start");
        });
    });
});

describe("Wave-13B Blueprint #3 & #6: prefillDecodeCard TTFT/queue/excess & prompt vs eval tokens", () => {
    it("separates 1,530 ms excess from 1,320 ms residual and renders .pd-recent-ttft + exact 1047 prompt tok / 80 eval tok", () => {
        const prod = { name: "sonder-inference", version: "0.2.0", node_id: "node-pd", instance_id: "inf-pd", role: "inference", synthetic: true };
        const events = [
            at(0, "request.started", {
                event_id: "pd-0",
                request_id: "req-pd-1",
                producer: prod,
                sequence: 0,
                attributes: { prompt_tokens: 947, backend_cached_tokens: 867, queue_ms: 210 },
            }),
            at(0, "inference.prefill.started", {
                event_id: "pd-0b",
                request_id: "req-pd-1",
                producer: prod,
                sequence: 1,
                attributes: { prompt_tokens: 947, backend_cached_tokens: 867 },
            }),
            at(200, "inference.prefill.completed", {
                event_id: "pd-1",
                request_id: "req-pd-1",
                producer: prod,
                sequence: 2,
                attributes: { prompt_tokens: 947, backend_cached_tokens: 867, prefill_ms: 200 },
            }),
            at(1730, "inference.token.generated", {
                event_id: "pd-2",
                request_id: "req-pd-1",
                producer: prod,
                sequence: 3,
                attributes: { tokens: 1 },
            }),
            // Full cache hit request with missing queue_ms: queueText must remain null (omitted).
            at(2000, "request.started", {
                event_id: "pd-3",
                request_id: "req-pd-2",
                producer: prod,
                sequence: 4,
                attributes: { prompt_tokens: 100, backend_cached_tokens: 100 },
            }),
            at(2100, "inference.prefill.completed", {
                event_id: "pd-4",
                request_id: "req-pd-2",
                producer: prod,
                sequence: 5,
                attributes: { prompt_tokens: 100, backend_cached_tokens: 100 },
            }),
        ];
        const pd = derivePrefillDecode(events);
        const req1 = pd.requests.find((r) => r.requestId === "req-pd-1")!;
        expect(req1.ttftMs).toBe(1730);
        expect(req1.prefillMs).toBe(200);
        expect(req1.queueMs).toBe(210);
        expect(req1.overheadMs).toBe(1530);

        const split = prefillDecodeSplitModel(pd);
        const row1 = split.recent.find((r) => r.requestId === "req-pd-1")!;
        expect(row1.ttftText).toBe("1.73 s");
        expect(row1.queueText).toBe("210 ms");
        expect(row1.excessText).toBe("1.53 s");
        expect(split.recent.find((r) => r.requestId === "req-pd-2")!.queueText).toBeNull();
        expect(split.prefill.detail).toContain("1047 prompt tok");
        expect(split.prefill.detail).toContain("80 eval tok");
        expect(split.prefill.detail).not.toMatch(/%\s*cache/i);

        withFakeDocument(() => {
            const el = renderPrefillDecodeSplit(pd)!;
            const ttftSpans = findAll([el], (n) => n.className.includes("pd-recent-ttft"));
            expect(ttftSpans.length).toBe(1);
            expect(ttftSpans[0]!.text).toBe("TTFT 1.73 s · queue 210 ms · excess 1.53 s");
        });
    });
});

describe("Wave-13B Blueprint #4: gpuCards spill limit components & defaulted baseline", () => {
    it("renders [data-testid='gpu-spill-limit'] across all 5 cases (measured, omitted, explicit 0, null/invalid, UMA)", () => {
        const mib = 1024 * 1024;
        const prod = { name: "sonder-inference", version: "0.2.0", node_id: "node-g", instance_id: "inf-g", role: "inference", synthetic: true };
        const events = [
            at(0, "backend.gpu_memory.sample", {
                event_id: "g-measured",
                producer: prod,
                sequence: 0,
                device_id: "gpu0",
                attributes: {
                    backend: "vulkan",
                    dedicated_bytes: 100 * mib,
                    shared_bytes: 10 * mib,
                    shared_baseline_bytes: 8 * mib,
                    spill_threshold_bytes: 16 * mib,
                },
            }),
            at(10, "backend.gpu_memory.sample", {
                event_id: "g-defaulted",
                producer: { ...prod, instance_id: "inf-def" },
                sequence: 0,
                device_id: "gpu1",
                attributes: {
                    backend: "vulkan",
                    dedicated_bytes: 100 * mib,
                    shared_bytes: 4 * mib,
                    spill_threshold_bytes: 16 * mib,
                },
            }),
            at(15, "backend.gpu_memory.sample", {
                event_id: "g-explicit-zero",
                producer: { ...prod, instance_id: "inf-zero" },
                sequence: 0,
                device_id: "gpu-zero",
                attributes: {
                    backend: "vulkan",
                    dedicated_bytes: 100 * mib,
                    shared_bytes: 4 * mib,
                    shared_baseline_bytes: 0,
                    spill_threshold_bytes: 16 * mib,
                },
            }),
            at(20, "backend.gpu_memory.sample", {
                event_id: "g-null",
                producer: { ...prod, instance_id: "inf-null" },
                sequence: 0,
                device_id: "gpu-null",
                attributes: {
                    backend: "vulkan",
                    dedicated_bytes: 100 * mib,
                    shared_bytes: 4 * mib,
                    shared_baseline_bytes: null,
                    spill_threshold_bytes: 16 * mib,
                },
            }),
            at(25, "backend.gpu_memory.sample", {
                event_id: "g-invalid",
                producer: { ...prod, instance_id: "inf-inv" },
                sequence: 0,
                device_id: "gpu2",
                attributes: {
                    backend: "vulkan",
                    dedicated_bytes: 100 * mib,
                    shared_bytes: 4 * mib,
                    shared_baseline_bytes: -1,
                    spill_threshold_bytes: 16 * mib,
                },
            }),
            at(30, "backend.gpu_memory.sample", {
                event_id: "g-uma",
                producer: { ...prod, instance_id: "inf-uma" },
                sequence: 0,
                device_id: "gpu3",
                attributes: {
                    backend: "rocm",
                    memory_mode: "integrated-uma",
                    dedicated_bytes: 512 * mib,
                    shared_bytes: 1024 * mib,
                    shared_baseline_bytes: 8 * mib,
                    spill_threshold_bytes: 16 * mib,
                },
            }),
        ];
        const metrics = deriveGpuMemory(events);
        const models = gpuCardModels(metrics);
        expect(models.find((c) => c.deviceId === "gpu0")!.latestSpillLimitBytes).toBe(24 * mib);

        withFakeDocument(() => {
            const cards = renderGpuCards(metrics);
            const spillFor = (devId: string) => {
                const card = cards.find((c) => (c as unknown as FakeNode).attrs["data-gpu-device"] === devId)!;
                return findAll([card], (n) => n.attrs["data-testid"] === "gpu-spill-limit")[0]?.text ?? null;
            };
            expect(spillFor("gpu0")).toBe("Spill limit: 8.0 MiB + 16.0 MiB = 24.0 MiB (reported baseline + threshold)");
            expect(spillFor("gpu1")).toBe("Spill limit: 0 B (defaulted baseline) + 16.0 MiB = 16.0 MiB (baseline omitted + threshold)");
            expect(spillFor("gpu-zero")).toBe("Spill limit: 0 B + 16.0 MiB = 16.0 MiB (reported baseline + threshold)");
            expect(spillFor("gpu-zero")).not.toContain("defaulted");
            expect(spillFor("gpu-null")).toBeNull();
            expect(spillFor("gpu2")).toBeNull();
            expect(spillFor("gpu3")).toBeNull();
        });
    });
});

describe("Wave-13B Blueprint #5, #7 & #10: inference3d/panelEntities timed layer totals, bytes/token & KV sharing", () => {
    it("surfaces 3.75 ms total (timed obs), omits total for untimed layers, bytes/token per pool, and qualified KV sharing (true/false/null)", () => {
        const prod = { name: "sonder-inference", version: "0.2.0", node_id: "node-i3d", instance_id: "inf-i3d", role: "inference", synthetic: true };
        const events = [
            at(0, "kv.pool.configured", {
                event_id: "kv-cfg-1",
                producer: prod,
                sequence: 0,
                attributes: { model_id: "m1", n_ctx: 2048, bytes_per_token: 1000, total_bytes: 2_048_000, type_k: "f16", type_v: "f16" },
            }),
            at(10, "kv.sequence.usage", {
                event_id: "kv-seq-1",
                producer: prod,
                sequence: 1,
                attributes: {
                    model_id: "m1",
                    n_ctx: 2048,
                    shared_possible: true,
                    sequences: [
                        { seq_id: 0, state: "active", cells: 512, request_id: "r0" },
                        { seq_id: 1, state: "active", cells: 256, request_id: "r1" },
                    ],
                },
            }),
            at(20, "backend.layer.activity", {
                event_id: "ly-0",
                producer: prod,
                sequence: 2,
                attributes: { layer: 0, layer_count: 4, duration_ms: 1.5 },
            }),
            at(30, "backend.layer.activity", {
                event_id: "ly-1",
                producer: prod,
                sequence: 3,
                attributes: { layer: 0, layer_count: 4, duration_ms: 2.25 },
            }),
            // Layer with zero timed observations: must omit `total (timed obs)`.
            at(40, "backend.layer.activity", {
                event_id: "ly-untimed",
                producer: prod,
                sequence: 4,
                attributes: { layer: 1, layer_count: 4 },
            }),
        ];
        const model = derivePipeline(events);
        const rows = [...buildEntityRows(model, events, () => "").values()];
        const layer0 = rows.find((r) => r.kind === "layer" && r.label.startsWith("L0"))!;
        expect(layer0.measures).toContain("last 2.25 ms");
        expect(layer0.measures).toContain("3.75 ms total (timed obs)");

        const layer1 = rows.find((r) => r.kind === "layer" && r.label.startsWith("L1"))!;
        expect(layer1.measures).not.toContain("total (timed obs)");

        const kvRow = rows.find((r) => r.kind === "KV pool")!;
        expect(kvRow.measures).toContain("1000 bytes/token");
        expect(kvRow.measures).toContain("producer reports sequences may share KV cells");
        expect(kvRow.measures).not.toContain("their lengths add up to more than the pool");

        const seqFalse = sequenceOwnerText(
            {
                observedMs: null,
                atNs: 10,
                delivery: "direct",
                nCtx: 2048,
                sharedPossible: false,
                sequences: [],
                dropped: 0,
                truncated: false,
            },
            null,
            false,
        );
        expect(seqFalse.join(" ")).toContain("producer reports sequences do not share KV cells");

        const seqNull = sequenceOwnerText(
            {
                observedMs: null,
                atNs: 10,
                delivery: "direct",
                nCtx: 2048,
                sharedPossible: null,
                sequences: [],
                dropped: 0,
                truncated: false,
            },
            null,
            false,
        );
        expect(seqNull.join(" ")).not.toContain("share KV cells");
    });
});

describe("Wave-13B Blueprint #8: xray3d/readout splitMode", () => {
    it("displays validated splitMode (none/row/layer), preserves qualifiers, and omits unknown splitMode", () => {
        for (const mode of ["none", "row", "layer"] as const) {
            const summary = placementSummary({
                totalLayers: 12,
                gpuLayers: 8,
                firstGpuLayer: 4,
                nextnLayers: 0,
                outputOnGpu: true,
                gpuLayersRequested: 9,
                tensorOverrides: false,
                offloadSource: "requested",
                splitMode: mode,
                adapterId: null,
                earlierLoad: true,
            });
            expect(summary).toContain(`split ${mode}`);
            expect(summary).toContain("from the load options");
            expect(summary).toContain("last reported by an earlier load");
        }
        const unreported = placementSummary({
            totalLayers: 12,
            gpuLayers: 8,
            firstGpuLayer: 4,
            nextnLayers: 0,
            outputOnGpu: true,
            gpuLayersRequested: null,
            tensorOverrides: false,
            offloadSource: "observed",
            splitMode: null,
            adapterId: null,
            earlierLoad: false,
        });
        expect(unreported).not.toContain("split ");
    });
});
