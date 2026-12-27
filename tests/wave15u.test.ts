import { describe, expect, it, vi } from "vitest";
import { PipelineTable } from "../src/inference3d/derive";
import {
    ACCELERATION_STATUS_SCHEMA,
    IGPU_SCHEDULE_PLAN_PROTOCOL,
    KV_PREFIX_INSPECT_RECEIPT_SCHEMA,
    MOE_ROUTING_TELEMETRY_SCHEMA,
    PREDICTION_REPROMPT_STATUS_SCHEMA,
    TASK_SCHEDULE_SUMMARY_SCHEMA,
    TREE2_BUDGET_SCHEMA,
    TREE2_DRAFT_SCHEMA,
    TREE2_LAZY_PREGATE_SCHEMA,
    W2_REPACK_BUNDLE_LINK_SCHEMA,
    W2_REPACK_PLAN_RECEIPT_SCHEMA,
    parsePrefixCoalescerDiagnostics,
} from "../src/ingest/live/diagnosticsSchemas";
import {
    parseHealth,
    parseNode,
    parsePrefixCoalescerDiagnostics as parsePrefixCoalescerFromHealth,
    type HealthBackend,
    type ProducerHealth,
    type ProducerNode,
} from "../src/ingest/live/health";
import {
    LiveConnectionManager,
    cloneBackend,
    cloneHealth,
    cloneNode,
    type ProducerConnection,
} from "../src/ingest/live/manager";
import type { ObservatoryEvent } from "../src/protocol/events";
import { loadRecording } from "../src/recording/sobs";
import { ObservatoryApp } from "../src/renderer/app";
import { ProducersPanel, producerBackendDiagnostics, producerCardModel } from "../src/renderer/producersPanel";
import { SessionStore } from "../src/replay/session";

interface FakeEl {
    tag: string;
    id: string;
    className: string;
    title: string;
    textContent: string | null;
    hidden: boolean;
    disabled: boolean;
    ownerDocument?: unknown;
    dataset: Record<string, string>;
    attrs: Record<string, string>;
    children: FakeEl[];
    classList: {
        add(c: string): void;
        remove(c: string): void;
        toggle(c: string, force?: boolean): void;
        contains(c: string): boolean;
    };
    listeners: Record<string, ((ev?: unknown) => void)[]>;
    parentNode: FakeEl | null;
    setAttribute(k: string, v: string): void;
    getAttribute(k: string): string | null;
    removeAttribute(k: string): void;
    append(...nodes: (FakeEl | string | null | undefined)[]): void;
    insertBefore(node: FakeEl, ref: FakeEl | null): FakeEl;
    replaceChildren(...nodes: (FakeEl | string | null | undefined)[]): void;
    remove(): void;
    contains(node: FakeEl | null): boolean;
    addEventListener(type: string, fn: (ev?: unknown) => void): void;
    focus(): void;
    querySelector(sel: string): FakeEl | null;
    querySelectorAll(sel: string): FakeEl[];
}

function makeFakeEl(tag: string, id = ""): FakeEl {
    const classes = new Set<string>();
    const el: FakeEl = {
        tag: tag.toUpperCase(),
        id,
        className: "",
        title: "",
        textContent: "",
        hidden: false,
        disabled: false,
        dataset: {},
        attrs: {},
        children: [],
        classList: {
            add: (c: string) => {
                classes.add(c);
                el.className = [...classes].join(" ");
            },
            remove: (c: string) => {
                classes.delete(c);
                el.className = [...classes].join(" ");
            },
            toggle: (c: string, force?: boolean) => {
                const add = force ?? !classes.has(c);
                if (add) classes.add(c);
                else classes.delete(c);
                el.className = [...classes].join(" ");
            },
            contains: (c: string) => classes.has(c),
        },
        listeners: {},
        parentNode: null,
        setAttribute(k: string, v: string) {
            el.attrs[k] = v;
            if (k === "id") el.id = v;
            else if (k === "class") {
                el.className = v;
                classes.clear();
                for (const c of v.split(/\s+/)) if (c) classes.add(c);
            } else if (k === "title") el.title = v;
            else if (k.startsWith("data-")) {
                const key = k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
                el.dataset[key] = v;
            }
        },
        getAttribute(k: string) {
            if (k === "id") return el.id || null;
            if (k === "title") return el.title || null;
            return Object.hasOwn(el.attrs, k) ? el.attrs[k]! : null;
        },
        removeAttribute(k: string) {
            delete el.attrs[k];
            if (k === "title") el.title = "";
            else if (k.startsWith("data-")) {
                const key = k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
                delete el.dataset[key];
            }
        },
        append(...nodes) {
            for (const n of nodes) {
                if (n === null || n === undefined) continue;
                const child = typeof n === "string" ? makeFakeEl("#text") : n;
                if (typeof n === "string") child.textContent = n;
                child.parentNode = el;
                el.children.push(child);
            }
        },
        insertBefore(node, ref) {
            node.parentNode = el;
            const prevIdx = el.children.indexOf(node);
            if (prevIdx >= 0) el.children.splice(prevIdx, 1);
            if (ref === null) el.children.push(node);
            else {
                const idx = el.children.indexOf(ref);
                if (idx >= 0) el.children.splice(idx, 0, node);
                else el.children.push(node);
            }
            return node;
        },
        replaceChildren(...nodes) {
            for (const c of el.children) c.parentNode = null;
            el.children = [];
            el.append(...nodes);
        },
        remove() {
            if (!el.parentNode) return;
            const idx = el.parentNode.children.indexOf(el);
            if (idx >= 0) el.parentNode.children.splice(idx, 1);
            el.parentNode = null;
        },
        contains(node) {
            if (!node) return false;
            if (node === el) return true;
            return el.children.some((c) => c.contains(node));
        },
        addEventListener(type, fn) {
            (el.listeners[type] ??= []).push(fn);
        },
        focus() {
            if (el.ownerDocument) {
                (el.ownerDocument as { activeElement: FakeEl | null }).activeElement = el;
            }
        },
        querySelector(sel) {
            return el.querySelectorAll(sel)[0] ?? null;
        },
        querySelectorAll(sel) {
            const testIdMatch = /^\[data-testid="([^"]+)"\]$/.exec(sel);
            const tagMatch = /^[a-z]+$/i.exec(sel);
            const out: FakeEl[] = [];
            const walk = (n: FakeEl): void => {
                for (const c of n.children) {
                    if (testIdMatch && c.attrs["data-testid"] === testIdMatch[1]) out.push(c);
                    else if (tagMatch && c.tag === sel.toUpperCase()) out.push(c);
                    walk(c);
                }
            };
            walk(el);
            return out;
        },
    };
    return el;
}

function withFakeDom<T>(fn: () => T): T {
    const prevDoc = globalThis.document;
    const prevHtmlEl = (globalThis as unknown as { HTMLElement?: unknown }).HTMLElement;
    const body = makeFakeEl("body");
    const fakeDoc = {
        activeElement: null as FakeEl | null,
        body,
        createElement: (tag: string) => {
            const node = makeFakeEl(tag);
            node.ownerDocument = fakeDoc;
            return node;
        },
        createTextNode: (text: string) => {
            const node = makeFakeEl("#text");
            node.textContent = text;
            node.ownerDocument = fakeDoc;
            return node;
        },
        getElementById: () => null,
        querySelector: () => null,
    };
    (globalThis as unknown as { document: unknown }).document = fakeDoc;
    if (prevHtmlEl === undefined) {
        (globalThis as unknown as { HTMLElement: unknown }).HTMLElement = class FakeHTMLElement {};
    }
    try {
        return fn();
    } finally {
        (globalThis as unknown as { document: unknown }).document = prevDoc;
        if (prevHtmlEl === undefined) {
            delete (globalThis as unknown as { HTMLElement?: unknown }).HTMLElement;
        }
    }
}

function allText(el: FakeEl): string {
    return (el.textContent ?? "") + el.children.map(allText).join("");
}

function makeConnection(
    health: ReturnType<typeof parseHealth>,
    node: ReturnType<typeof parseNode> = null,
): ProducerConnection {
    return {
        id: "conn-1",
        url: "ws://127.0.0.1:7878/ws",
        streamUrl: "ws://127.0.0.1:7878/ws",
        label: "inference-local",
        hasToken: false,
        discovery: null,
        identity: {
            name: "sonder-inference",
            role: "inference",
            version: "0.9.0",
            node_id: "node-a",
            instance_id: "inst-1",
            synthetic: false,
        },
        status: {
            state: "open",
            url: "ws://127.0.0.1:7878/ws",
            transport: "sse",
            loopback: true,
            warning: null,
            attempts: 1,
            received: 10,
            appended: 10,
            dropped: 0,
            rejected: 0,
            buffered: 0,
            bufferCapacity: 1024,
            batches: 1,
            reconnects: 0,
            retryInMs: null,
            lastError: null,
            lastEventId: null,
            resumeRequested: false,
        },
        health,
        node,
    };
}

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

const LEGACY_6_COALESCER = {
    coalesced_groups: 4,
    coalesced_followers: 9,
    coalesced_tokens_saved: 512,
    coalesce_fallbacks_timeout: 1,
    coalesce_fallbacks_producer_failed: 0,
    coalescer_active_groups: 2,
};

const LEGACY_7_COALESCER = {
    ...LEGACY_6_COALESCER,
    active_slots: 5,
};

const WAVE15T_9_COALESCER = {
    ...LEGACY_6_COALESCER,
    active_slots: 6,
    producer_slots: 2,
    held_follower_slots: 3, // Deliberately <= active_slots (kIndependent slot + relaxed atomics)
};

function makeRichBackend(): HealthBackend {
    return {
        name: "llamacpp",
        available: true,
        capabilities: ["chat", "spec"],
        runtime: {
            diagnostics: {
                cplm: {
                    lexReceiptSha256: SHA_A,
                    totalTouchedVocab: 4096,
                    maxTouchedVocab: 1024,
                    lastTouchedVocab: 256,
                    richgateActive: true,
                    richgateSchema: "contextual_richgate_12f_decl_v1",
                    richgateSha256: SHA_B,
                    tree2DraftActive: true,
                    tree2DraftSchema: TREE2_DRAFT_SCHEMA,
                    tree2DraftSha256: SHA_A,
                    tree2BudgetActive: true,
                    tree2BudgetSchema: TREE2_BUDGET_SCHEMA,
                    tree2BudgetSha256: SHA_B,
                    tree2LazyActive: true,
                    tree2LazySchema: TREE2_LAZY_PREGATE_SCHEMA,
                    tree2LazySha256: SHA_A,
                    q8ProjectionBytes: 3 * 1024 * 1024,
                },
                w2Repack: {
                    calls: 3,
                    pq2Groups: 1024,
                    q4Groups: 1024,
                    groups: 2048,
                    hasSubgroupCounts: true,
                    ccd1Pinned: true,
                    lastElapsedUs: 420,
                },
                lazyTree2: {
                    calls: 10,
                    ordinaryB1: 4,
                    rootB2: 2,
                    previewEvals: 1,
                    greedyFixedB3Plus: 2,
                    fallbackUncalibrated: 1,
                },
                prefixCoalescer: {
                    coalescedGroups: 4,
                    coalescedFollowers: 9,
                    coalescedTokensSaved: 512,
                    coalesceFallbacksTimeout: 1,
                    coalesceFallbacksProducerFailed: 0,
                    coalescerActiveGroups: 2,
                    activeSlots: 6,
                    producerSlots: 2,
                    heldFollowerSlots: 3,
                    hasRoleBreakdown: true,
                },
                fusedQ8LmHead: {
                    enabled: true,
                    calls: 20,
                    hits: 18,
                    fallbacks: 2,
                    topkGumbelCalls: 10,
                    topkGumbelHits: 9,
                    topkGumbelFallbacks: 1,
                    wave15iCalls: 10,
                    wave15iHits: 9,
                    wave15iFallbacks: 1,
                },
                treeDraftVerify: {
                    calls: 5,
                    invalidFallbacks: 0,
                    acceptedDraws: 4,
                    resampledDraws: 1,
                    totalAttempts: 6,
                },
                moeRoutingTelemetry: {
                    schema: MOE_ROUTING_TELEMETRY_SCHEMA,
                    offloadActive: true,
                    totalRoutes: 100,
                    expertHits: 80,
                    expertMisses: 20,
                    transferCount: 5,
                    transferBytes: 4096,
                    droppedLayerObservations: 0,
                    trackedLayers: 1,
                    maxLayers: 64,
                    maxExpertsPerLayer: 16,
                    hitRate: 0.8,
                    transferWaitMs: 1.5,
                    maxTransferWaitMs: 3.0,
                    layers: [
                        {
                            layerId: 0,
                            totalRoutes: 100,
                            hits: 80,
                            misses: 20,
                            transferBytes: 4096,
                            transferWaitMs: 1.5,
                            trackedExperts: 1,
                            tableEvictions: 0,
                            topExperts: [
                                {
                                    expertId: 7,
                                    activations: 40,
                                    hits: 35,
                                    misses: 5,
                                    overestimateError: 0.1,
                                    share: 0.4,
                                },
                            ],
                        },
                    ],
                },
                lastPrefixCheckpointEvent: {
                    tokens: 128,
                    elapsedMs: 4.5,
                    detail: "captured tokens=128",
                    fields: { "prefix_checkpoint.checkpoints_captured": 1 },
                },
            },
        },
    };
}

function makeRichHealth(): ProducerHealth {
    const backend = makeRichBackend();
    return {
        instanceId: "inst-1",
        backends: [backend],
        models: [{ id: "orrery-1", backend: "llamacpp", footprint: { ram: 2048, vram: 4096 } }],
        telemetryLevel: "full",
        scheduler: {
            mode: "continuous",
            active: true,
            kv: {
                scope: "global",
                blockSizeTokens: 16,
                totalBlocks: 64,
                freeBlocks: 32,
                cachedBlocks: 16,
                pinnedBlocks: 4,
                sharedBlocks: 2,
                sequences: 3,
                prefixHitBlocks: 10,
                avoidedPrefillTokens: 160,
                evictions: 1,
            },
            counters: {
                values: new Map([["requests", 12]]),
                preemptions: new Map([["memory", 1]]),
            },
        },
        receivedAtMs: 1_000_000,
        gpus: [
            {
                id: "gpu:0",
                name: "RTX 5070 Ti",
                vendor: "nvidia",
                vendorId: 0x10de,
                deviceId: 0x2c05,
                dedicatedTotalMib: 16303,
                dedicatedFreeMib: 12000,
                sharedTotalMib: 0,
                effectiveVramMib: 16303,
                effectiveFreeVramMib: 12000,
                isIntegratedUma: false,
                backendHint: "cuda",
                source: "nvml",
            },
        ],
        gpuPool: {
            discreteVramMib: 16303,
            integratedUmaVramMib: 2048,
            combinedGpuVramMib: 18351,
            discreteFreeVramMib: 12000,
            integratedUmaFreeVramMib: 2000,
            combinedFreeGpuVramMib: 14000,
            discreteGpuCount: 1,
            integratedUmaGpuCount: 1,
            hybridVulkanPoolAvailable: true,
            recommendedDevices: ["Vulkan0", "Vulkan1"],
            llamaArgDevice: "Vulkan0,Vulkan1",
        },
        combinedGpuVramMib: 18351,
        warmup: {
            attempted: true,
            state: "ready",
            errorCategory: null,
            targetCount: 1,
            targets: ["npu"],
        },
        residency: {
            dynamicKvCapacity: {
                budgetBytes: 1_048_576,
                blockSizeTokens: 16,
                totalBlocks: 64,
                usedBlocks: 16,
                freeBlocks: 48,
                overBudgetBlocks: 0,
                resizeCount: 1,
            },
        },
        devicePolicy: "dgpu-preferred",
        taskScheduleSummary: {
            schema: TASK_SCHEDULE_SUMMARY_SCHEMA,
            readyCount: 2,
            blockedCount: 1,
            batchCount: 1,
            maxFanout: 2,
            scheduleDigest: SHA_A,
        },
        igpuSchedulePlan: {
            protocol: IGPU_SCHEDULE_PLAN_PROTOCOL,
            tickId: 10,
            workload: "W2",
            placement: "CPU_CCD1_BACKGROUND",
            cpuFallback: "CPU_CCD1_BACKGROUND",
            reason: "TRAINING_ACTIVE_OR_UNKNOWN",
            breakerOpen: false,
            dryRun: true,
            dispatchAuthorized: false,
            mac: SHA_B,
        },
        deviceHealth: {
            device: "dgpu",
            healthy: true,
            reason: null,
            rawStatus: 0,
            faultCount: 0,
            overflowLatched: false,
        },
        accelerationStatus: {
            schema: ACCELERATION_STATUS_SCHEMA,
            headline: "healthy",
            authorizedScopeOk: true,
            prewarm: {
                status: "ok",
                authorized: true,
                enabled: true,
                armed: true,
                reason: "ok",
                lowerBound: 0.7,
                fdrUpperBound: 0.3,
                support: 10,
                successes: 9,
                freshSupport: 8,
                leaseState: "pinned",
                scopeSha256Prefix: "0123456789ab",
            },
            scheduler: {
                routingTarget: "CPU_CCD1_BACKGROUND",
                foregroundTree2Target: "CPU_CCD1_BACKGROUND",
                trainingActiveGuard: "active_zero_vram",
                breakerOpen: false,
                w2Crossover2048Pq2: { cpuUs: 100, crossoverBlocks: 2048, meets2048Floor: true },
                w2Crossover2048Q4: { cpuUs: 120, crossoverBlocks: 2048, meets2048Floor: true },
            },
            prepacker: {
                status: "warm",
                dirtyBlocks: 1,
                blockCount: 4,
                cleanReuseRatio: 0.75,
                coldReads: 2,
                hotReads: 6,
                linkDomainClosed: true,
            },
            sonderInference: {
                available: true,
                w2Repack: { calls: 2, pq2Groups: 1024, q4Groups: 1024, groups: 2048, ccd1Pinned: true, lastElapsedUs: 300 },
                cplm: {
                    tree2BudgetActive: true,
                    tree2BudgetSchema: TREE2_BUDGET_SCHEMA,
                    tree2DraftActive: true,
                    richgateSchema: "contextual_richgate_12f_decl_v1",
                    tree2LazyActive: true,
                    tree2LazySchema: TREE2_LAZY_PREGATE_SCHEMA,
                    tree2LazySha256: SHA_A,
                    lazyTree2: {
                        calls: 6,
                        ordinaryB1: 3,
                        rootB2: 1,
                        previewEvals: 1,
                        greedyFixedB3Plus: 0,
                        fallbackUncalibrated: 1,
                    },
                },
                speculativeDistribution: {
                    verifierMode: "tree2",
                    sampleCount: 10,
                    meanExpectedAcceptance: 0.65,
                    observedAcceptRate: 0.62,
                    meanTvDistance: 0.05,
                    finite: true,
                },
                kvHintInspect: {
                    schema: KV_PREFIX_INSPECT_RECEIPT_SCHEMA,
                    found: true,
                    payloadBytes: 512,
                    dftStateBlobBytes: 128,
                    mtpPendingHLen: 4,
                    tokenCount: 64,
                    reuseCount: 3,
                    softLeaseActive: true,
                    pinCount: 1,
                    pinnedEntries: 2,
                },
                w2TierPlan: {
                    schema: W2_REPACK_PLAN_RECEIPT_SCHEMA,
                    format: "pq2_0",
                    blocks: 512,
                    had32Groups: 2048,
                    executionTier: "CPU_CCD1_AVX2",
                    meets2048Floor: true,
                    igpuIsolatedVerified: true,
                    trainingActive: true,
                    estimatedCcd1Us: 250,
                    estimatedIgpuUs: 400,
                    reason: "training_active",
                },
            },
            npuDiagnostics: "ready",
            poolCapabilities: ["vulkan_hybrid"],
        },
        predictionRepromptStatus: {
            schema: PREDICTION_REPROMPT_STATUS_SCHEMA,
            headline: "ok",
            authorizedScopeOk: true,
            prediction: {
                status: "ok",
                authorized: true,
                p6PassiveEnabled: true,
                totalObservations: 10,
                top1Hits: 7,
                top1Misses: 3,
                staleRevokes: 0,
                hitRate: 0.7,
                p4Armed: true,
                p4WilsonLcb: 0.6,
            },
            kvPrefixHook: {
                status: "ok",
                leaseState: "pinned",
                activeGeneration: 2,
                revocationsEmitted: 1,
                revocationsHttp200: 1,
                revocationsFailed: 0,
                lastRevokeGeneration: 1,
                fdrUpperBound: 0.4,
                scopeSha256Prefix: "0123456789ab",
            },
            repromptHooks: {
                status: "ok",
                activeWatches: 1,
                pendingWakeups: 0,
                deliveredWakeups: 2,
                expiredWatches: 0,
                taskDagNodes: 3,
                recipeCount: 2,
                dispatchedHooks: 1,
            },
            w2Bundle: {
                status: "verified",
                schema: W2_REPACK_BUNDLE_LINK_SCHEMA,
                format: "pq2_0",
                blocks: 512,
                had32Groups: 2048,
                wireBytes: 512 * 34,
                executionTier: "CPU_CCD1_AVX2",
            },
            kvHintInspect: {
                schema: KV_PREFIX_INSPECT_RECEIPT_SCHEMA,
                found: true,
                payloadBytes: 512,
                dftStateBlobBytes: 128,
                mtpPendingHLen: 4,
                tokenCount: 64,
                reuseCount: 3,
                softLeaseActive: true,
                pinCount: 1,
                pinnedEntries: 2,
            },
            w2TierPlan: {
                schema: W2_REPACK_PLAN_RECEIPT_SCHEMA,
                format: "pq2_0",
                blocks: 512,
                had32Groups: 2048,
                executionTier: "CPU_CCD1_AVX2",
                meets2048Floor: true,
                igpuIsolatedVerified: true,
                trainingActive: true,
                estimatedCcd1Us: 250,
                estimatedIgpuUs: 400,
                reason: "training_active",
            },
        },
        kvHintInspect: {
            schema: KV_PREFIX_INSPECT_RECEIPT_SCHEMA,
            found: true,
            payloadBytes: 512,
            dftStateBlobBytes: 128,
            mtpPendingHLen: 4,
            tokenCount: 64,
            reuseCount: 3,
            softLeaseActive: true,
            pinCount: 1,
            pinnedEntries: 2,
        },
        w2TierPlan: {
            schema: W2_REPACK_PLAN_RECEIPT_SCHEMA,
            format: "pq2_0",
            blocks: 512,
            had32Groups: 2048,
            executionTier: "CPU_CCD1_AVX2",
            meets2048Floor: true,
            igpuIsolatedVerified: true,
            trainingActive: true,
            estimatedCcd1Us: 250,
            estimatedIgpuUs: 400,
            reason: "training_active",
        },
        fusedQ8LmHead: { enabled: true, calls: 20, hits: 18, fallbacks: 2 },
        treeDraftVerify: { calls: 5, invalidFallbacks: 0, acceptedDraws: 4, resampledDraws: 1, totalAttempts: 6 },
        prefixCoalescer: {
            coalescedGroups: 4,
            coalescedFollowers: 9,
            coalescedTokensSaved: 512,
            coalesceFallbacksTimeout: 1,
            coalesceFallbacksProducerFailed: 0,
            coalescerActiveGroups: 2,
            activeSlots: 6,
            producerSlots: 2,
            heldFollowerSlots: 3,
            hasRoleBreakdown: true,
        },
    };
}

function makeRichNode(): ProducerNode {
    const health = makeRichHealth();
    return {
        schema: "sonder.inference.node/1",
        nodeId: "node-a",
        instanceId: "inst-1",
        platform: "win32",
        version: "0.9.0",
        synthetic: false,
        gpus: health.gpus!,
        combinedGpuVramMib: health.combinedGpuVramMib!,
        gpuPool: health.gpuPool!,
        capabilities: { hybrid: true },
        backends: health.backends,
        models: health.models,
        warmup: health.warmup,
        residency: health.residency,
        devicePolicy: health.devicePolicy,
        taskScheduleSummary: health.taskScheduleSummary,
        igpuSchedulePlan: health.igpuSchedulePlan,
        deviceHealth: health.deviceHealth,
        accelerationStatus: health.accelerationStatus,
        predictionRepromptStatus: health.predictionRepromptStatus,
        kvHintInspect: health.kvHintInspect,
        w2TierPlan: health.w2TierPlan,
        fusedQ8LmHead: health.fusedQ8LmHead,
        treeDraftVerify: health.treeDraftVerify,
        prefixCoalescer: health.prefixCoalescer,
    };
}

describe("Wave-15U: deep-clone completeness, prefix_coalescer, cplm.q8_projection_bytes, and 4 wired orphans", () => {
    it("deep-clones cloneBackend, cloneHealth, and cloneNode with zero shared mutable references", () => {
        const srcBackend = makeRichBackend();
        const clonedBackend = cloneBackend(srcBackend);

        // Preserve all Wave-15K..15U backend fields
        expect(clonedBackend.runtime?.diagnostics?.w2Repack?.groups).toBe(2048);
        expect(clonedBackend.runtime?.diagnostics?.lazyTree2?.calls).toBe(10);
        expect(clonedBackend.runtime?.diagnostics?.prefixCoalescer?.heldFollowerSlots).toBe(3);
        expect(clonedBackend.runtime?.diagnostics?.cplm?.q8ProjectionBytes).toBe(3 * 1024 * 1024);

        // Mutate every nested object/array on srcBackend
        srcBackend.runtime!.diagnostics!.w2Repack!.groups = 9999;
        srcBackend.runtime!.diagnostics!.lazyTree2!.calls = 9999;
        srcBackend.runtime!.diagnostics!.prefixCoalescer!.producerSlots = 9999;
        srcBackend.runtime!.diagnostics!.cplm!.q8ProjectionBytes = 9999;
        srcBackend.runtime!.diagnostics!.moeRoutingTelemetry!.layers[0]!.topExperts[0]!.activations = 9999;
        srcBackend.runtime!.diagnostics!.moeRoutingTelemetry!.layers.push({
            layerId: 1,
            totalRoutes: 0,
            hits: 0,
            misses: 0,
            transferBytes: 0,
            transferWaitMs: 0,
            trackedExperts: 0,
            tableEvictions: 0,
            topExperts: [],
        });

        expect(clonedBackend.runtime?.diagnostics?.w2Repack?.groups).toBe(2048);
        expect(clonedBackend.runtime?.diagnostics?.lazyTree2?.calls).toBe(10);
        expect(clonedBackend.runtime?.diagnostics?.prefixCoalescer?.producerSlots).toBe(2);
        expect(clonedBackend.runtime?.diagnostics?.cplm?.q8ProjectionBytes).toBe(3 * 1024 * 1024);
        expect(clonedBackend.runtime?.diagnostics?.moeRoutingTelemetry?.layers).toHaveLength(1);
        expect(clonedBackend.runtime?.diagnostics?.moeRoutingTelemetry?.layers[0]?.topExperts[0]?.activations).toBe(40);

        const srcHealth = makeRichHealth();
        const clonedHealth = cloneHealth(srcHealth);

        const srcNode = makeRichNode();
        const clonedNode = cloneNode(srcNode);

        // Mutate every nested object/array/Map on srcHealth & srcNode
        srcHealth.models[0]!.footprint!.ram = 9999;
        srcHealth.residency!.dynamicKvCapacity!.usedBlocks = 9999;
        srcHealth.taskScheduleSummary!.readyCount = 9999;
        srcHealth.igpuSchedulePlan!.tickId = 9999;
        srcHealth.deviceHealth!.faultCount = 9999;
        srcHealth.accelerationStatus!.poolCapabilities.push("mutated");
        srcHealth.accelerationStatus!.scheduler.w2Crossover2048Pq2.cpuUs = 9999;
        srcHealth.accelerationStatus!.sonderInference.cplm!.lazyTree2!.calls = 9999;
        srcHealth.accelerationStatus!.sonderInference.w2TierPlan!.blocks = 9999;
        srcHealth.predictionRepromptStatus!.prediction.totalObservations = 9999;
        srcHealth.predictionRepromptStatus!.w2Bundle!.blocks = 9999;
        srcHealth.predictionRepromptStatus!.kvHintInspect!.tokenCount = 9999;
        srcHealth.predictionRepromptStatus!.w2TierPlan!.had32Groups = 9999;
        srcHealth.kvHintInspect!.payloadBytes = 9999;
        srcHealth.w2TierPlan!.estimatedCcd1Us = 9999;
        srcHealth.prefixCoalescer!.activeSlots = 9999;
        (srcHealth.warmup!.targets as string[]).push("cpu");
        srcHealth.scheduler!.counters!.values.set("requests", 9999);

        expect(clonedHealth.models[0]?.footprint?.ram).toBe(2048);
        expect(clonedHealth.residency?.dynamicKvCapacity?.usedBlocks).toBe(16);
        expect(clonedHealth.devicePolicy).toBe("dgpu-preferred");
        expect(clonedHealth.taskScheduleSummary?.readyCount).toBe(2);
        expect(clonedHealth.igpuSchedulePlan?.tickId).toBe(10);
        expect(clonedHealth.deviceHealth?.faultCount).toBe(0);
        expect(clonedHealth.accelerationStatus?.poolCapabilities).toEqual(["vulkan_hybrid"]);
        expect(clonedHealth.accelerationStatus?.scheduler.w2Crossover2048Pq2.cpuUs).toBe(100);
        expect(clonedHealth.accelerationStatus?.sonderInference.cplm?.lazyTree2?.calls).toBe(6);
        expect(clonedHealth.accelerationStatus?.sonderInference.w2TierPlan?.blocks).toBe(512);
        expect(clonedHealth.predictionRepromptStatus?.prediction.totalObservations).toBe(10);
        expect(clonedHealth.predictionRepromptStatus?.w2Bundle?.blocks).toBe(512);
        expect(clonedHealth.predictionRepromptStatus?.kvHintInspect?.tokenCount).toBe(64);
        expect(clonedHealth.predictionRepromptStatus?.w2TierPlan?.had32Groups).toBe(2048);
        expect(clonedHealth.kvHintInspect?.payloadBytes).toBe(512);
        expect(clonedHealth.w2TierPlan?.estimatedCcd1Us).toBe(250);
        expect(clonedHealth.prefixCoalescer?.activeSlots).toBe(6);
        expect(clonedHealth.warmup?.targets).toEqual(["npu"]);
        expect(clonedHealth.scheduler?.counters?.values.get("requests")).toBe(12);

        // Node shares same source objects before mutation test above; verify clonedNode is isolated too
        srcNode.deviceHealth!.reason = "mutated";
        expect(clonedNode.models[0]?.footprint?.ram).toBe(2048);
        expect(clonedNode.residency?.dynamicKvCapacity?.usedBlocks).toBe(16);
        expect(clonedNode.deviceHealth?.reason).toBeNull();
        expect(clonedNode.accelerationStatus?.poolCapabilities).toEqual(["vulkan_hybrid"]);
        expect(clonedNode.predictionRepromptStatus?.w2Bundle?.blocks).toBe(512);
        expect(clonedNode.prefixCoalescer?.activeSlots).toBe(6);
        expect(clonedNode.warmup?.targets).toEqual(["npu"]);
    });

    it("parses prefix_coalescer (6-key, 7-key, 9-key, relaxed atomics) and rejects malformed payloads", () => {
        expect(parsePrefixCoalescerFromHealth).toBe(parsePrefixCoalescerDiagnostics);

        const p6 = parsePrefixCoalescerDiagnostics(LEGACY_6_COALESCER);
        expect(p6).toEqual({
            coalescedGroups: 4,
            coalescedFollowers: 9,
            coalescedTokensSaved: 512,
            coalesceFallbacksTimeout: 1,
            coalesceFallbacksProducerFailed: 0,
            coalescerActiveGroups: 2,
            activeSlots: null,
            producerSlots: null,
            heldFollowerSlots: null,
            hasRoleBreakdown: false,
        });

        const p7 = parsePrefixCoalescerDiagnostics(LEGACY_7_COALESCER);
        expect(p7?.activeSlots).toBe(5);
        expect(p7?.producerSlots).toBeNull();
        expect(p7?.hasRoleBreakdown).toBe(false);

        const p9 = parsePrefixCoalescerDiagnostics(WAVE15T_9_COALESCER);
        expect(p9?.activeSlots).toBe(6);
        expect(p9?.producerSlots).toBe(2);
        expect(p9?.heldFollowerSlots).toBe(3);
        expect(p9?.hasRoleBreakdown).toBe(true);

        // Relaxed atomic skew where producer_slots + held_follower_slots > active_slots is still valid
        const skewed = parsePrefixCoalescerDiagnostics({
            ...LEGACY_6_COALESCER,
            active_slots: 1,
            producer_slots: 2,
            held_follower_slots: 3,
        });
        expect(skewed?.hasRoleBreakdown).toBe(true);

        // Partial role-key rejection
        expect(parsePrefixCoalescerDiagnostics({ ...LEGACY_7_COALESCER, producer_slots: 1 })).toBeNull();
        expect(parsePrefixCoalescerDiagnostics({ ...LEGACY_6_COALESCER, producer_slots: 1, held_follower_slots: 1 })).toBeNull();

        // Unknown / Symbol / __proto__ / negative / float / NaN / string / boolean rejection
        expect(parsePrefixCoalescerDiagnostics({ ...WAVE15T_9_COALESCER, extra: 1 })).toBeNull();
        const withSym = { ...WAVE15T_9_COALESCER, [Symbol("x")]: 1 };
        expect(parsePrefixCoalescerDiagnostics(withSym)).toBeNull();
        const withProto = JSON.parse(`{"__proto__":{"polluted":true},` + JSON.stringify(WAVE15T_9_COALESCER).slice(1));
        expect(parsePrefixCoalescerDiagnostics(withProto)).toBeNull();
        expect(parsePrefixCoalescerDiagnostics({ ...WAVE15T_9_COALESCER, coalesced_groups: -1 })).toBeNull();
        expect(parsePrefixCoalescerDiagnostics({ ...WAVE15T_9_COALESCER, coalesced_followers: 1.5 })).toBeNull();
        expect(parsePrefixCoalescerDiagnostics({ ...WAVE15T_9_COALESCER, active_slots: Number.NaN })).toBeNull();
        expect(parsePrefixCoalescerDiagnostics({ ...WAVE15T_9_COALESCER, producer_slots: "2" })).toBeNull();
        expect(parsePrefixCoalescerDiagnostics({ ...WAVE15T_9_COALESCER, held_follower_slots: true })).toBeNull();
    });

    it("parses cplm.q8_projection_bytes and renders 1:1 per-row prefix_coalescer with screen-reader separators", () => {
        const multiHealth = parseHealth({
            backends: [
                {
                    name: "primary",
                    available: true,
                    capabilities: ["chat"],
                    runtime: {
                        diagnostics: {
                            cplm: { q8_projection_bytes: 3 * 1024 * 1024 },
                            prefix_coalescer: WAVE15T_9_COALESCER,
                        },
                    },
                },
                {
                    name: "secondary",
                    available: true,
                    capabilities: ["chat"],
                    runtime: {
                        diagnostics: {
                            cplm: { q8_projection_bytes: 0 },
                            prefix_coalescer: LEGACY_7_COALESCER,
                        },
                    },
                },
            ],
            models: [],
        })!;

        expect(multiHealth.backends[0]?.runtime?.diagnostics?.cplm?.q8ProjectionBytes).toBe(3 * 1024 * 1024);
        expect(multiHealth.backends[1]?.runtime?.diagnostics?.cplm?.q8ProjectionBytes).toBe(0);

        const nodeWithPc = parseNode({
            schema: "sonder.inference.node/1",
            gpus: [],
            backends: [],
            models: [],
            prefix_coalescer: WAVE15T_9_COALESCER,
        })!;
        expect(nodeWithPc.prefixCoalescer?.producerSlots).toBe(2);

        withFakeDom(() => {
            const panel = new ProducersPanel({
                onDisconnect: () => {},
                onReconnect: () => {},
                onEdit: () => {},
                onRemove: () => {},
            });
            panel.update([producerCardModel(makeConnection(multiHealth))]);
            const root = panel.element as unknown as FakeEl;

            expect(root.querySelectorAll('[data-testid="producer-prefix-coalescer"]')).toHaveLength(1);
            expect(root.querySelectorAll('[data-testid="producer-prefix-coalescer-2"]')).toHaveLength(1);

            const pc1 = root.querySelector('[data-testid="producer-prefix-coalescer"]')!;
            const pc2 = root.querySelector('[data-testid="producer-prefix-coalescer-2"]')!;
            expect(allText(pc1)).toContain("slots 6 (prod 2 / held 3)");
            expect(allText(pc1)).toContain("2 producer");
            expect(allText(pc1)).toContain("3 held");
            const pills1 = pc1.children.find((c) => c.className === "producer-diag-pills")!;
            expect(pills1.children.some((c) => c.tag === "#TEXT" && c.textContent === " ")).toBe(true);

            expect(allText(pc2)).toContain("slots 5");
            expect(allText(pc2)).not.toContain("producer");

            const cardText = allText(root);
            expect(cardText).toContain("3.0 MiB");
            expect(cardText).toContain("0 B");
        });
    });

    it("freezes Wave-15U fields in LiveConnectionManager snapshots", async () => {
        const healthDoc = {
            backends: [
                {
                    name: "llamacpp",
                    available: true,
                    capabilities: ["chat"],
                    runtime: {
                        diagnostics: {
                            cplm: { q8_projection_bytes: 4096 },
                            prefix_coalescer: WAVE15T_9_COALESCER,
                        },
                    },
                },
            ],
            models: [{ id: "m1", backend: "llamacpp", footprint: { ram: 1024, vram: 2048 } }],
            prefix_coalescer: WAVE15T_9_COALESCER,
        };
        const discoveryDoc = {
            schema: "sonder.telemetry.producer/1",
            producer: {
                name: "sonder-inference",
                version: "0.9.0",
                node_id: "node-a",
                instance_id: "inst-1",
                role: "inference",
                synthetic: false,
            },
            event_schema: "sonder.observatory.event/1",
            streams: [{ transport: "sse", url: "/events/sse" }],
            resume: { header: "Last-Event-ID", query: "last_event_id", retained_events: 0, oldest_sequence: 0, next_sequence: 0 },
            auth: { required: false, schemes: ["bearer"] },
            clock: { mono_ns: "host-monotonic" },
            links: { health: "/v1/sonder/health" },
        };
        const fakeFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (url.endsWith("/events/sse")) {
                const body = new ReadableStream<Uint8Array>({
                    start(controller) {
                        controller.enqueue(new TextEncoder().encode(": connected\n\n"));
                        init?.signal?.addEventListener("abort", () => {
                            try {
                                controller.error(new DOMException("aborted", "AbortError"));
                            } catch {
                                // closed
                            }
                        });
                    },
                });
                return new Response(body, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } });
            }
            if (url.endsWith("/v1/sonder/health")) {
                return new Response(JSON.stringify(healthDoc), { status: 200, headers: { "Content-Type": "application/json" } });
            }
            return new Response(JSON.stringify(discoveryDoc), { status: 200, headers: { "Content-Type": "application/json" } });
        });
        const manager = new LiveConnectionManager(new SessionStore(), {
            fetch: fakeFetch as unknown as typeof fetch,
        });
        const conn = await manager.add({ url: "http://127.0.0.1:11437" });
        for (let i = 0; i < 20; i += 1) {
            await new Promise((r) => setTimeout(r, 10));
            if (manager.list()[0]?.health) break;
        }
        const snap = manager.list()[0]!;
        expect(snap.health?.prefixCoalescer?.producerSlots).toBe(2);
        expect(snap.health?.backends[0]?.runtime?.diagnostics?.cplm?.q8ProjectionBytes).toBe(4096);
        expect(Object.isFrozen(snap.health!.prefixCoalescer!)).toBe(true);
        expect(Object.isFrozen(snap.health!.models[0]!.footprint!)).toBe(true);
        await manager.remove(conn.id);
    });

    it("exercises all 4 wired Wave-17 AST orphans", () => {
        // 1. PipelineTable.keyAt via keysInOrder()
        const table = new PipelineTable<number>();
        table.set("alpha", 1);
        table.set("beta", 2);
        table.delete("alpha");
        expect(table.keyAt(0)).toBeUndefined();
        expect(table.keyAt(1)).toBe("beta");
        expect(table.keysInOrder()).toEqual(["beta"]);

        // 2-4. ObservatoryApp.exportRecordingNdjson, capturePerformanceDiagnostics, producerDiagnosticsSummary
        const store = new SessionStore();
        const sampleEvent: ObservatoryEvent = {
            schema: "sonder.observatory.event/1",
            event_id: "evt-1",
            sequence: 1,
            mono_ns: 1000,
            wall_time: "2026-12-27T14:00:00.000Z",
            session_id: "sess-1",
            request_id: "req-1",
            event_type: "session.started",
            producer: { name: "sonder-inference", version: "0.9.0", node_id: "node-a", role: "inference", synthetic: false },
            attributes: { text_capture: "none" },
        };
        store.append([sampleEvent]);

        const conn = makeConnection(
            parseHealth({
                backends: [
                    {
                        name: "llamacpp",
                        available: true,
                        capabilities: ["chat"],
                        runtime: { diagnostics: { prefix_coalescer: WAVE15T_9_COALESCER } },
                    },
                ],
                models: [],
            }),
        );
        expect(producerBackendDiagnostics(conn)?.some(([k]) => k === "prefix_coalescer")).toBe(true);

        const appStub = Object.create(ObservatoryApp.prototype) as ObservatoryApp;
        Object.assign(appStub, {
            store,
            live: {
                flushBeforeRead: () => {},
                connections: [conn],
            },
            timelineMode: "unrendered",
            timelineModeGeneration: 0,
            viewTabs: null,
        });

        const ndjson = appStub.exportRecordingNdjson(new Date("2026-12-27T14:00:00.000Z"));
        const parsed = loadRecording(ndjson);
        expect(parsed.manifest?.event_count).toBe(1);
        expect(parsed.events[0]?.event_id).toBe("evt-1");

        const perf = appStub.capturePerformanceDiagnostics(1);
        expect(perf.render.timelineMode).toBe("unrendered");
        expect(perf.prefillDecode).toBeDefined();
        expect(perf.xray3dPrep).toBeDefined();

        const summary = appStub.producerDiagnosticsSummary();
        expect(summary).toHaveLength(1);
        expect(summary[0]?.id).toBe("conn-1");
        expect(summary[0]?.rows.some(([k]) => k === "prefix_coalescer")).toBe(true);
    });
});
