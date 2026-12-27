import type { ObservatoryEvent } from "../protocol/events";
import { createHistoryBookmarkQuery } from "../query/historyBookmark";
import { registerIndexStatsGetter } from "../query/indexStatsRegistry";
import { isOrdered } from "../replay/lookup";
import { orderEvents } from "../replay/order";
import { snapshotBacking } from "../replay/session";
import {
    edgeId,
    nodeId,
    type DiagnosticKind,
    type EdgeStatus,
    type NodeStatus,
    type TopologyDiagnostic,
    type TopologyEdge,
    type TopologyEdgeKind,
    type TopologyGraph,
    type TopologyNode,
    type TopologyNodeKind,
} from "./model";

/**
 * Pure derivation of the Sonder topology graph from protocol events.
 *
 * Attribute conventions read here (all optional; see INTEGRATION_NOTES.md):
 * - agent.spawned: `attributes.role`, `attributes.name`, parent in
 *   `attributes.parent` | `parent_agent_id` (matches the M1 synthetic fixture).
 * - agent.message: recipient in `attributes.to_agent_id` | `to` | `target_agent_id`.
 * - route.*: model in envelope `model_instance_id` | `attributes.model_instance_id`
 *   | `attributes.to_model`; previous model in `attributes.from_model` |
 *   `previous_model_instance_id`. Sonder-Runtime routes to providers and
 *   reports no agent or model instance: its target is `attributes.to_provider`
 *   | `provider` (route.selected also names the `model`), the previous one
 *   `attributes.from_provider`. Without an agent_id only the target node and
 *   the change edge are drawn.
 * - model.*: display name in `attributes.model`.
 * - tool.*: `attributes.tool_call_id` (or envelope `tool_call_id`), tool name in
 *   `attributes.tool` | `tool_name`.
 * - memory.retrieval.*: store in `attributes.store` | `memory_store` | `store_id`.
 * - context.forked: source agent = envelope `agent_id` | `attributes.from_agent_id`,
 *   target = `attributes.to_agent_id` | `target_agent_id`.
 * - tokens: `attributes.tokens` | `token_count` | `transferred_tokens`.
 * - retry.scheduled: `attributes.tool_call_id` or `attributes.target_agent_id`.
 * - recovery.action: `attributes.target_agent_id` | `target_model` | `tool_call_id`.
 *
 * Nothing is invented: when a required id is missing the event is listed in
 * `unmappedEventIds` (or kept as a node-level diagnostic) instead of guessing.
 */

export interface DeriveOptions {
    /** Include only events with `mono_ns <= atMonoNs` (replay cursor time). */
    atMonoNs?: number | null;
}

/** Event types the topology understands (prefix match for families). */
export function isTopologyEvent(eventType: string): boolean {
    return (
        eventType.startsWith("agent.") ||
        eventType.startsWith("route.") ||
        eventType.startsWith("tool.") ||
        eventType.startsWith("memory.retrieval.") ||
        eventType.startsWith("guard.") ||
        eventType === "model.load.started" ||
        eventType === "model.load.completed" ||
        eventType === "model.unload" ||
        eventType === "context.forked" ||
        eventType === "retry.scheduled" ||
        eventType === "recovery.action"
    );
}

function str(value: unknown): string | null {
    return typeof value === "string" && value.length > 0 ? value : null;
}

function num(value: unknown): number | null {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function attr(e: ObservatoryEvent, ...keys: string[]): string | null {
    for (const key of keys) {
        const v = str(e.attributes[key]);
        if (v) {
            return v;
        }
    }
    return null;
}

function envelopeOrAttr(e: ObservatoryEvent, key: string, ...attrKeys: string[]): string | null {
    return str(e[key]) ?? attr(e, key, ...attrKeys);
}

function tokensOf(e: ObservatoryEvent): number | null {
    return num(e.attributes.tokens) ?? num(e.attributes.token_count) ?? num(e.attributes.transferred_tokens);
}

interface ToolCallRecord {
    agentNode: string | null;
    toolNode: string;
    edge: string | null;
    /** Terminal event already applied; records are replaced (never mutated) because snapshots share them. */
    done?: true;
}

class GraphBuilder {
    readonly nodes = new Map<string, TopologyNode>();
    readonly edges = new Map<string, TopologyEdge>();
    readonly unattached: TopologyDiagnostic[] = [];
    readonly unmapped: string[] = [];
    readonly toolCalls = new Map<string, ToolCallRecord>();
    /** In-flight identified calls per shared tool node ("n:<id>") and edge ("e:<id>"). */
    readonly activeCalls = new Map<string, number>();
    /** agent node id -> active route edge id */
    readonly activeRoute = new Map<string, string>();
    mapped = 0;
    private touched = false;

    /** Adjusts an in-flight counter (floored at 0) and returns the new value. */
    bumpActive(key: string, delta: 1 | -1): number {
        const next = Math.max(0, (this.activeCalls.get(key) ?? 0) + delta);
        if (next === 0) {
            this.activeCalls.delete(key);
        } else {
            this.activeCalls.set(key, next);
        }
        return next;
    }

    begin(): void {
        this.touched = false;
    }

    end(e: ObservatoryEvent): void {
        if (this.touched) {
            this.mapped += 1;
        } else {
            this.unmapped.push(e.event_id);
        }
    }

    node(kind: TopologyNodeKind, entityId: string, e: ObservatoryEvent, label?: string | null): TopologyNode {
        const id = nodeId(kind, entityId);
        let n = this.nodes.get(id);
        if (!n) {
            n = {
                id,
                kind,
                entityId,
                label: label ?? entityId,
                role: null,
                status: "unknown",
                firstMonoNs: e.mono_ns,
                lastMonoNs: e.mono_ns,
                evidence: [],
                diagnostics: [],
            };
            this.nodes.set(id, n);
        } else if (label && n.label === n.entityId) {
            n.label = label;
        }
        this.cite(n, e);
        return n;
    }

    edge(kind: TopologyEdgeKind, source: string, target: string, e: ObservatoryEvent): TopologyEdge {
        const id = edgeId(kind, source, target);
        let ed = this.edges.get(id);
        if (!ed) {
            ed = {
                id,
                kind,
                source,
                target,
                status: "active",
                count: 0,
                failures: 0,
                tokens: null,
                firstMonoNs: e.mono_ns,
                lastMonoNs: e.mono_ns,
                evidence: [],
            };
            this.edges.set(id, ed);
        }
        this.cite(ed, e);
        const tokens = tokensOf(e);
        if (tokens !== null) {
            ed.tokens = (ed.tokens ?? 0) + tokens;
        }
        return ed;
    }

    cite(target: { evidence: string[]; lastMonoNs: number }, e: ObservatoryEvent): void {
        if (target.evidence[target.evidence.length - 1] !== e.event_id) {
            target.evidence.push(e.event_id);
        }
        target.lastMonoNs = Math.max(target.lastMonoNs, e.mono_ns);
        this.touched = true;
    }

    diagnostic(kind: DiagnosticKind, e: ObservatoryEvent, node: TopologyNode | null): void {
        const d: TopologyDiagnostic = {
            kind,
            eventId: e.event_id,
            eventType: e.event_type,
            monoNs: e.mono_ns,
            nodeId: node ? node.id : null,
        };
        if (node) {
            node.diagnostics.push(d);
            this.cite(node, e);
        } else {
            this.unattached.push(d);
            this.touched = true;
        }
    }

    agent(e: ObservatoryEvent, id: string | null = str(e.agent_id)): TopologyNode | null {
        return id ? this.node("agent", id, e) : null;
    }
}

function setStatus(n: TopologyNode, status: NodeStatus): void {
    n.status = status;
}

function setEdgeStatus(ed: TopologyEdge, status: EdgeStatus): void {
    ed.status = status;
}

function applyAgent(b: GraphBuilder, e: ObservatoryEvent): void {
    const self = b.agent(e);
    const kind = e.event_type;
    if (kind === "agent.message") {
        const to = attr(e, "to_agent_id", "to", "target_agent_id");
        if (self && to) {
            const target = b.node("agent", to, e);
            b.edge("message", self.id, target.id, e).count += 1;
        }
        return;
    }
    if (!self) {
        return;
    }
    const role = attr(e, "role");
    if (role) {
        self.role = role;
    }
    const name = attr(e, "name");
    if (name && self.label === self.entityId) {
        self.label = name;
    }
    switch (kind) {
        case "agent.spawned": {
            if (self.status === "unknown") {
                setStatus(self, "pending");
            }
            const parent = attr(e, "parent", "parent_agent_id");
            if (parent) {
                const p = b.node("agent", parent, e);
                b.edge("delegation", p.id, self.id, e).count += 1;
            }
            break;
        }
        case "agent.started":
            setStatus(self, "active");
            break;
        case "agent.completed":
            setStatus(self, "completed");
            break;
        case "agent.cancelled":
            setStatus(self, "cancelled");
            break;
        default:
            if (kind.endsWith(".failed")) {
                setStatus(self, "failed");
                b.diagnostic("failure", e, self);
            }
    }
}

function applyRoute(b: GraphBuilder, e: ObservatoryEvent): void {
    const instance = envelopeOrAttr(e, "model_instance_id", "to_model");
    const provider = instance ? null : attr(e, "to_provider", "provider");
    const model = instance ?? provider;
    const agent = model ? b.agent(e) : null;
    if (!model || (!agent && !provider)) {
        return;
    }
    const modelName = provider && e.event_type === "route.selected" ? attr(e, "model") : null;
    const modelNode = b.node("model", model, e, modelName ? `${provider} · ${modelName}` : null);
    if (!agent) {
        // Sonder-Runtime: a provider route with no agent; draw no agent edge.
        setStatus(modelNode, "active");
        applyRouteChange(b, e, model, modelNode);
        return;
    }
    const edge = b.edge("route", agent.id, modelNode.id, e);
    edge.count += 1;
    const previous = b.activeRoute.get(agent.id);
    if (previous && previous !== edge.id) {
        const prevEdge = b.edges.get(previous);
        if (prevEdge) {
            setEdgeStatus(prevEdge, "superseded");
            b.cite(prevEdge, e);
        }
    }
    setEdgeStatus(edge, "active");
    b.activeRoute.set(agent.id, edge.id);
    applyRouteChange(b, e, model, modelNode);
}

/** route.changed with a reported previous target: previous -> new edge. */
function applyRouteChange(b: GraphBuilder, e: ObservatoryEvent, model: string, modelNode: TopologyNode): void {
    if (e.event_type !== "route.changed") {
        return;
    }
    const from = attr(e, "from_model", "previous_model_instance_id", "from_provider");
    if (from && from !== model) {
        const fromNode = b.node("model", from, e);
        b.edge("route_change", fromNode.id, modelNode.id, e).count += 1;
    }
}

function applyModel(b: GraphBuilder, e: ObservatoryEvent): void {
    const id = str(e.model_instance_id);
    if (!id) {
        return;
    }
    const n = b.node("model", id, e, attr(e, "model"));
    if (e.event_type === "model.load.started") {
        setStatus(n, "loading");
    } else if (e.event_type === "model.load.completed") {
        setStatus(n, "active");
    } else if (e.event_type === "model.unload") {
        setStatus(n, "unloaded");
    }
}

function toolCallId(e: ObservatoryEvent): string | null {
    return str(e.tool_call_id) ?? attr(e, "tool_call_id");
}

function applyTool(b: GraphBuilder, e: ObservatoryEvent): void {
    const callId = toolCallId(e);
    const known = callId ? b.toolCalls.get(callId) : undefined;
    const name = attr(e, "tool", "tool_name");
    if (e.event_type === "tool.called") {
        if (!name) {
            return;
        }
        const agent = b.agent(e);
        const tool = b.node("tool", name, e);
        setStatus(tool, "active");
        let edge: TopologyEdge | null = null;
        if (agent) {
            edge = b.edge("tool_call", agent.id, tool.id, e);
            edge.count += 1;
            setEdgeStatus(edge, "active");
        }
        if (callId) {
            const prior = b.toolCalls.get(callId);
            if (!prior || prior.done) {
                b.bumpActive(`n:${tool.id}`, 1);
                if (edge) {
                    b.bumpActive(`e:${edge.id}`, 1);
                }
            }
            b.toolCalls.set(callId, { agentNode: agent ? agent.id : null, toolNode: tool.id, edge: edge ? edge.id : null });
        }
        return;
    }
    // completion/failure: resolve through the call id, or an explicit tool name
    let toolNode: TopologyNode | undefined;
    let edge: TopologyEdge | undefined;
    if (known) {
        toolNode = b.nodes.get(known.toolNode);
        edge = known.edge ? b.edges.get(known.edge) : undefined;
    } else if (name) {
        toolNode = b.node("tool", name, e);
        const agent = b.agent(e);
        if (agent) {
            edge = b.edge("tool_call", agent.id, toolNode.id, e);
        }
    }
    if (!toolNode) {
        return;
    }
    b.cite(toolNode, e);
    if (edge) {
        b.cite(edge, e);
    }
    const failed = e.event_type === "tool.failed";
    if (e.event_type === "tool.completed" || failed) {
        let nodeBusy = false;
        let edgeBusy = false;
        if (known && !known.done && callId) {
            nodeBusy = b.bumpActive(`n:${known.toolNode}`, -1) > 0;
            edgeBusy = known.edge ? b.bumpActive(`e:${known.edge}`, -1) > 0 : false;
            b.toolCalls.set(callId, { ...known, done: true });
        } else if (known) {
            // Duplicate terminal event: no second decrement, but other calls may still be running.
            nodeBusy = (b.activeCalls.get(`n:${known.toolNode}`) ?? 0) > 0;
            edgeBusy = known.edge ? (b.activeCalls.get(`e:${known.edge}`) ?? 0) > 0 : false;
        }
        if (!nodeBusy) {
            setStatus(toolNode, failed ? "failed" : "completed");
        }
        if (edge) {
            if (!edgeBusy) {
                setEdgeStatus(edge, failed ? "failed" : "ok");
            }
            if (failed) {
                edge.failures += 1;
            }
        }
        if (failed) {
            b.diagnostic("failure", e, toolNode);
        }
    }
}

function applyMemory(b: GraphBuilder, e: ObservatoryEvent): void {
    const store = attr(e, "store", "memory_store", "store_id");
    if (!store) {
        // Attach to the agent if possible; never invent a store node.
        const agent = b.agent(e);
        if (agent) {
            b.cite(agent, e);
        }
        return;
    }
    const mem = b.node("memory", store, e);
    const agent = b.agent(e);
    const started = e.event_type === "memory.retrieval.started";
    setStatus(mem, started ? "active" : e.event_type.endsWith(".failed") ? "failed" : "completed");
    if (agent) {
        const edge = b.edge("memory_retrieval", agent.id, mem.id, e);
        if (started) {
            edge.count += 1;
            setEdgeStatus(edge, "active");
        } else if (e.event_type.endsWith(".failed")) {
            edge.failures += 1;
            setEdgeStatus(edge, "failed");
        } else {
            if (edge.count === 0) {
                edge.count = 1;
            }
            setEdgeStatus(edge, "ok");
        }
    }
}

function applyContext(b: GraphBuilder, e: ObservatoryEvent): void {
    const from = str(e.agent_id) ?? attr(e, "from_agent_id", "source_agent_id");
    const to = attr(e, "to_agent_id", "target_agent_id");
    if (!from || !to) {
        return;
    }
    const source = b.node("agent", from, e);
    const target = b.node("agent", to, e);
    b.edge("context_transfer", source.id, target.id, e).count += 1;
}

function applyRetry(b: GraphBuilder, e: ObservatoryEvent): void {
    const agent = b.agent(e);
    const callId = toolCallId(e);
    const call = callId ? b.toolCalls.get(callId) : undefined;
    const targetAgent = attr(e, "target_agent_id");
    b.diagnostic("retry", e, agent);
    if (agent && call) {
        b.edge("retry", agent.id, call.toolNode, e).count += 1;
        const tool = b.nodes.get(call.toolNode);
        if (tool) {
            b.diagnostic("retry", e, tool);
        }
    } else if (agent && targetAgent) {
        const t = b.node("agent", targetAgent, e);
        b.edge("retry", agent.id, t.id, e).count += 1;
    }
}

function applyRecovery(b: GraphBuilder, e: ObservatoryEvent): void {
    const agent = b.agent(e);
    b.diagnostic("recovery", e, agent);
    if (!agent) {
        return;
    }
    const targetAgent = attr(e, "target_agent_id");
    const targetModel = attr(e, "target_model");
    const callId = toolCallId(e);
    const call = callId ? b.toolCalls.get(callId) : undefined;
    let target: TopologyNode | undefined;
    if (targetAgent) {
        target = b.node("agent", targetAgent, e);
    } else if (targetModel) {
        target = b.node("model", targetModel, e);
    } else if (call) {
        target = b.nodes.get(call.toolNode);
    }
    if (target) {
        b.edge("recovery", agent.id, target.id, e).count += 1;
    }
}

const GUARD_KINDS: Record<string, DiagnosticKind> = {
    "guard.no_progress": "no_progress",
    "guard.duplicate_work": "duplicate_work",
    "guard.budget_pressure": "budget_pressure",
};

function applyGuard(b: GraphBuilder, e: ObservatoryEvent): void {
    b.diagnostic(GUARD_KINDS[e.event_type] ?? "guard", e, b.agent(e));
}

function applyEvent(b: GraphBuilder, e: ObservatoryEvent): void {
    const t = e.event_type;
    if (t.startsWith("agent.")) {
        applyAgent(b, e);
    } else if (t.startsWith("route.")) {
        applyRoute(b, e);
    } else if (t.startsWith("model.")) {
        applyModel(b, e);
    } else if (t.startsWith("tool.")) {
        applyTool(b, e);
    } else if (t.startsWith("memory.retrieval.")) {
        applyMemory(b, e);
    } else if (t === "context.forked") {
        applyContext(b, e);
    } else if (t === "retry.scheduled") {
        applyRetry(b, e);
    } else if (t === "recovery.action") {
        applyRecovery(b, e);
    } else if (t.startsWith("guard.")) {
        applyGuard(b, e);
    }
}

/**
 * Builds the topology graph as of `options.atMonoNs` (inclusive) or for all
 * events. Input order does not matter: events are deduplicated by event_id
 * and replayed in the shared replay order (mono_ns, sequence, event_id).
 * Does not mutate the input.
 */
export function deriveTopology(events: readonly ObservatoryEvent[], options: DeriveOptions = {}): TopologyGraph {
    const at = options.atMonoNs ?? null;
    // Store / orderEvents arrays are already deduplicated and in replay order.
    const ordered = isOrdered(events) ? events : orderEvents(events).events;
    const b = new GraphBuilder();
    let considered = 0;
    for (const e of ordered) {
        if (at !== null && e.mono_ns > at) {
            break;
        }
        considered += 1;
        if (!isTopologyEvent(e.event_type)) {
            continue;
        }
        b.begin();
        applyEvent(b, e);
        b.end(e);
    }
    return finishGraph(b, at, considered);
}

function finishGraph(b: GraphBuilder, at: number | null, considered: number): TopologyGraph {
    const byFirstSeen = <T extends { firstMonoNs: number; id: string }>(x: T, y: T): number =>
        x.firstMonoNs - y.firstMonoNs || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0);
    return {
        nodes: [...b.nodes.values()].sort(byFirstSeen),
        edges: [...b.edges.values()].sort(byFirstSeen),
        unattachedDiagnostics: b.unattached,
        atMonoNs: at,
        consideredEvents: considered,
        mappedEvents: b.mapped,
        unmappedEventIds: b.unmapped,
    };
}

/** First index in `events` (replay order) whose mono_ns is greater than `monoNs`. */
function upperBoundNs(events: readonly ObservatoryEvent[], monoNs: number): number {
    let lo = 0;
    let hi = events.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (events[mid]!.mono_ns <= monoNs) {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    return lo;
}

/**
 * Builder state after a prefix of the topology events. Node/edge evidence and
 * diagnostics, unattached diagnostics and unmapped ids only ever grow (push),
 * so a snapshot keeps shallow copies of the (mutable) node and edge scalars
 * plus array lengths and shares the arrays of the live builder: its size is
 * O(nodes + edges + tool calls), not O(evidence).
 */
interface BuilderSnapshot {
    /** Topology events applied. */
    applied: number;
    nodes: { node: TopologyNode; evidence: number; diagnostics: number }[];
    edges: { edge: TopologyEdge; evidence: number }[];
    unattached: number;
    unmapped: number;
    toolCalls: Map<string, ToolCallRecord>;
    activeCalls: Map<string, number>;
    activeRoute: Map<string, string>;
    mapped: number;
}

/** Minimum topology events between snapshots (bounds the replay per scrub). */
export const TOPOLOGY_SNAPSHOT_EVERY = 512;

/** Append-only work shared by the timelines of one session and its in-order extensions. */
class TimelineCore {
    /** Topology events in replay order, and their positions in the session array. */
    readonly topo: ObservatoryEvent[] = [];
    readonly topoPos: number[] = [];
    /** Topology events by id (every evidence id in a graph is one of these). */
    readonly byId = new Map<string, ObservatoryEvent>();
    readonly builder = new GraphBuilder();
    readonly snapshots: BuilderSnapshot[] = [];
    /** Session events scanned. */
    scanned = 0;
    /** Topology events replayed by the last builderAt (bounded-cost tests). */
    lastReplayed = 0;

    /** Scans `events` (which extends every array scanned before) up to its end. */
    extend(events: readonly ObservatoryEvent[]): void {
        const b = this.builder;
        for (let i = this.scanned; i < events.length; i += 1) {
            const e = events[i]!;
            if (!isTopologyEvent(e.event_type)) {
                continue;
            }
            const last = this.snapshots[this.snapshots.length - 1];
            const since = this.topo.length - (last?.applied ?? 0);
            // A snapshot costs O(state); spacing snapshots at least state/4
            // events apart keeps total snapshot work and memory linear.
            if (since >= TOPOLOGY_SNAPSHOT_EVERY && since * 4 >= b.nodes.size + b.edges.size + b.toolCalls.size + b.activeRoute.size) {
                this.snapshots.push(this.snapshot());
            }
            this.topo.push(e);
            this.topoPos.push(i);
            this.byId.set(e.event_id, e);
            b.begin();
            applyEvent(b, e);
            b.end(e);
        }
        this.scanned = Math.max(this.scanned, events.length);
    }

    private snapshot(): BuilderSnapshot {
        const b = this.builder;
        return {
            applied: this.topo.length,
            nodes: [...b.nodes.values()].map((n) => ({ node: { ...n }, evidence: n.evidence.length, diagnostics: n.diagnostics.length })),
            edges: [...b.edges.values()].map((ed) => ({ edge: { ...ed }, evidence: ed.evidence.length })),
            unattached: b.unattached.length,
            unmapped: b.unmapped.length,
            toolCalls: new Map(b.toolCalls),
            activeCalls: new Map(b.activeCalls),
            activeRoute: new Map(b.activeRoute),
            mapped: b.mapped,
        };
    }

    /** A fresh builder equal to the state after the first `k` topology events. */
    builderAt(k: number): GraphBuilder {
        let lo = 0;
        let hi = this.snapshots.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (this.snapshots[mid]!.applied <= k) {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        const snap = lo > 0 ? this.snapshots[lo - 1]! : null;
        const b = new GraphBuilder();
        let from = 0;
        if (snap) {
            // The copies share the live builder's arrays: cut them to the snapshot's lengths.
            for (const s of snap.nodes) {
                b.nodes.set(s.node.id, { ...s.node, evidence: s.node.evidence.slice(0, s.evidence), diagnostics: s.node.diagnostics.slice(0, s.diagnostics) });
            }
            for (const s of snap.edges) {
                b.edges.set(s.edge.id, { ...s.edge, evidence: s.edge.evidence.slice(0, s.evidence) });
            }
            for (let i = 0; i < snap.unattached; i += 1) {
                b.unattached.push(this.builder.unattached[i]!);
            }
            for (let i = 0; i < snap.unmapped; i += 1) {
                b.unmapped.push(this.builder.unmapped[i]!);
            }
            for (const [key, value] of snap.toolCalls) {
                b.toolCalls.set(key, value);
            }
            for (const [key, value] of snap.activeCalls) {
                b.activeCalls.set(key, value);
            }
            for (const [key, value] of snap.activeRoute) {
                b.activeRoute.set(key, value);
            }
            b.mapped = snap.mapped;
            from = snap.applied;
        }
        for (let i = from; i < k; i += 1) {
            const e = this.topo[i]!;
            b.begin();
            applyEvent(b, e);
            b.end(e);
        }
        this.lastReplayed = k - from;
        return b;
    }
}

/**
 * Scrub-friendly topology for one session (docs/integration/perf.md).
 * `graphAt(t)` equals `deriveTopology(events, { atMonoNs: t })`, but the
 * session is ordered once, only its topology events (a few percent of a
 * large session) are kept, and builder snapshots mean a scrub replays a
 * bounded number of events instead of the whole prefix. When the store
 * appends in order, the timeline of the new array continues the old one.
 */
export class TopologyTimeline {
    /** The session in replay order. */
    readonly events: readonly ObservatoryEvent[];
    private readonly core: TimelineCore;

    constructor(events: readonly ObservatoryEvent[], core?: TimelineCore) {
        this.events = isOrdered(events) ? events : orderEvents(events).events;
        this.core = core ?? new TimelineCore();
    }

    /**
     * Topology events by id. Every evidence id of this timeline's graphs is
     * in it (it may also hold ids appended to later arrays of the session).
     */
    get byId(): ReadonlyMap<string, ObservatoryEvent> {
        this.core.extend(this.events);
        return this.core.byId;
    }

    /** Topology events the last graphAt replayed after its snapshot. */
    get lastReplayed(): number {
        return this.core.lastReplayed;
    }

    /** Earliest mono_ns in the session (Infinity when empty). */
    get minMonoNs(): number {
        return this.events.length > 0 ? this.events[0]!.mono_ns : Number.POSITIVE_INFINITY;
    }

    /** Equal to deriveTopology(events, { atMonoNs }). */
    graphAt(atMonoNs: number | null): TopologyGraph {
        const core = this.core;
        core.extend(this.events);
        const considered = atMonoNs === null ? this.events.length : upperBoundNs(this.events, atMonoNs);
        // Topology events among the first `considered` session events.
        let lo = 0;
        let hi = core.topo.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (core.topoPos[mid]! < considered) {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        return finishGraph(core.builderAt(lo), atMonoNs, considered);
    }

    /** Timeline of `next`, an in-order extension of this timeline's array, sharing the work done so far. */
    extendTo(next: readonly ObservatoryEvent[]): TopologyTimeline {
        return new TopologyTimeline(next, this.core);
    }

    /** True only for wrappers continuing the same verified in-order history. */
    continues(previous: TopologyTimeline): boolean {
        return this.core === previous.core && this.events.length >= previous.events.length;
    }
}

/**
 * The cached topology timeline for an events array. Consolidated onto
 * `topologyTimelineAt` so there is a single bookmarked cache across callers.
 */
export function getTopologyTimeline(events: readonly ObservatoryEvent[]): IndexedTopologyTimeline {
    return topologyTimelineAt(events);
}

/** All diagnostics (node-attached and unattached), in time order. */
export function allDiagnostics(graph: TopologyGraph): TopologyDiagnostic[] {
    const seen = new Set<string>();
    const out: TopologyDiagnostic[] = [];
    for (const d of [...graph.nodes.flatMap((n) => n.diagnostics), ...graph.unattachedDiagnostics]) {
        const key = `${d.eventId}\u0000${d.nodeId ?? ""}`;
        if (!seen.has(key)) {
            seen.add(key);
            out.push(d);
        }
    }
    return out.sort((a, b) => a.monoNs - b.monoNs || (a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0));
}

/** Evidence event ids for a selected node or edge (empty if the id is not in the graph). */
export function evidenceFor(graph: TopologyGraph, selection: { kind: "node" | "edge"; id: string }): string[] {
    const item =
        selection.kind === "node"
            ? graph.nodes.find((n) => n.id === selection.id)
            : graph.edges.find((ed) => ed.id === selection.id);
    return item ? [...item.evidence] : [];
}

/** True when the selection still resolves in `graph` (keep selection while scrubbing). */
export function selectionValid(graph: TopologyGraph, selection: { kind: "node" | "edge"; id: string } | null): boolean {
    return selection !== null && evidenceFor(graph, selection).length > 0;
}

// ---------------------------------------------------------------------------
// Store-bookmark incremental topology timeline (row scalar versions + immutable
// evidence prefixes; preserves caller mutation isolation across snapshots).
// ---------------------------------------------------------------------------

interface TopologyVersion<T> {
    at: number;
    value: T;
    evidenceLength: number;
    diagnosticsLength: number;
    published?: T;
}

const prefixBoxes = new WeakMap<unknown[], { backing: readonly unknown[]; length: number }>();
const emptyPrefix: never[] = [];
Object.freeze(emptyPrefix);

const prefixHandler: ProxyHandler<unknown[]> = {
    get(target, property, receiver) {
        if (property === "length") {
            return prefixBoxes.get(target)!.length;
        }
        if (typeof property === "string") {
            const index = Number(property);
            if (Number.isInteger(index) && index >= 0 && String(index) === property) {
                const { backing, length } = prefixBoxes.get(target)!;
                return index < length ? backing[index] : undefined;
            }
        }
        return Reflect.get(target, property, receiver);
    },
    has(target, property) {
        if (typeof property === "string") {
            const index = Number(property);
            if (Number.isInteger(index) && index >= 0 && String(index) === property) {
                return index < prefixBoxes.get(target)!.length;
            }
        }
        return Reflect.has(target, property);
    },
    getOwnPropertyDescriptor(target, property) {
        if (property === "length") {
            return { value: prefixBoxes.get(target)!.length, writable: true, enumerable: false, configurable: false };
        }
        if (typeof property === "string") {
            const index = Number(property);
            if (Number.isInteger(index) && index >= 0 && String(index) === property) {
                const { backing, length } = prefixBoxes.get(target)!;
                return index < length
                    ? { value: backing[index], writable: false, enumerable: true, configurable: true }
                    : undefined;
            }
        }
        return Reflect.getOwnPropertyDescriptor(target, property);
    },
    ownKeys(target) {
        const { length } = prefixBoxes.get(target)!;
        const keys = new Array<string>(length + 1);
        for (let i = 0; i < length; i += 1) {
            keys[i] = String(i);
        }
        keys[length] = "length";
        return keys;
    },
    set: () => false,
    defineProperty: () => false,
    deleteProperty: () => false,
    setPrototypeOf: () => false,
    preventExtensions: () => false,
};

/** Array-compatible immutable prefix, retaining its length across later pushes. */
function topologyPrefix<T>(backing: readonly T[], length: number): T[] {
    if (length === 0) return emptyPrefix;
    const target: T[] = [];
    prefixBoxes.set(target, { backing, length });
    return new Proxy(target, prefixHandler as ProxyHandler<T[]>);
}

/** All mutating topology paths cite their node or edge before publication. */
class VersionedGraphBuilder extends GraphBuilder {
    readonly dirty = new Set<TopologyNode | TopologyEdge>();

    override cite(target: { evidence: string[]; lastMonoNs: number }, event: ObservatoryEvent): void {
        super.cite(target, event);
        this.dirty.add(target as TopologyNode | TopologyEdge);
    }

    override diagnostic(kind: DiagnosticKind, event: ObservatoryEvent, node: TopologyNode | null): void {
        super.diagnostic(kind, event, node);
        const list = node ? node.diagnostics : this.unattached;
        Object.freeze(list[list.length - 1]!);
    }
}

function versionAt<T>(versions: readonly TopologyVersion<T>[], count: number): TopologyVersion<T> | undefined {
    const latest = versions[versions.length - 1];
    if (latest === undefined || latest.at <= count) {
        return latest;
    }
    if (versions[0]!.at > count) {
        return undefined;
    }
    let lo = 0;
    let hi = versions.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (versions[mid]!.at <= count) {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    return lo > 0 ? versions[lo - 1] : undefined;
}

function publishNode(version: TopologyVersion<TopologyNode>): TopologyNode {
    return (version.published ??= Object.freeze({
        ...version.value,
        evidence: topologyPrefix(version.value.evidence, version.evidenceLength),
        diagnostics: topologyPrefix(version.value.diagnostics, version.diagnosticsLength),
    }));
}

function publishEdge(version: TopologyVersion<TopologyEdge>): TopologyEdge {
    return (version.published ??= Object.freeze({
        ...version.value,
        evidence: topologyPrefix(version.value.evidence, version.evidenceLength),
    }));
}

function topologyRowOrder(a: { firstMonoNs: number; id: string }, b: { firstMonoNs: number; id: string }): number {
    return a.firstMonoNs - b.firstMonoNs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** The current sorted rows plus the histories needed to publish an older prefix. */
export interface TopologyRowsDelta {
    previous: WeakRef<readonly unknown[]>;
    indices: readonly number[];
    orderChanged: boolean;
}

const topologyRowDeltas = new WeakMap<object, TopologyRowsDelta>();

/** Internal dirty slots without retaining an earlier publication's row array. */
export function topologyRowsDelta(rows: readonly unknown[]): TopologyRowsDelta | undefined {
    return topologyRowDeltas.get(rows);
}

class TopologyRows<T extends { firstMonoNs: number; id: string }> {
    readonly order: TopologyVersion<T>[][] = [];
    private readonly byId = new Map<string, TopologyVersion<T>[]>();
    private readonly slots = new Map<TopologyVersion<T>[], number>();
    private readonly dirty = new Set<TopologyVersion<T>[]>();
    private orderDirty = false;
    current: T[] = [];

    constructor(private readonly publish: (version: TopologyVersion<T>) => T) {
        Object.freeze(this.current);
    }

    push(at: number, item: T, evidenceLength: number, diagnosticsLength: number): void {
        let versions = this.byId.get(item.id);
        if (versions === undefined) {
            versions = [];
            this.byId.set(item.id, versions);
            const last = this.order.at(-1)?.[0]?.value;
            if (!this.orderDirty && (last === undefined || topologyRowOrder(last, item) <= 0)) {
                // Ordered appends only add a slot. Flush publishes its latest version with the existing dirty rows.
                this.slots.set(versions, this.order.length);
            } else {
                this.orderDirty = true;
            }
            this.order.push(versions);
        }
        versions.push({ at, value: { ...item }, evidenceLength, diagnosticsLength });
        this.dirty.add(versions);
    }

    flush(): void {
        const previous = this.current;
        const orderChanged = this.orderDirty;
        const indices: number[] = [];
        if (this.orderDirty) {
            this.order.sort((a, b) => topologyRowOrder(a[0]!.value, b[0]!.value));
            this.current = this.order.map((versions, slot) => {
                this.slots.set(versions, slot);
                return this.publish(versions.at(-1)!);
            });
            this.orderDirty = false;
        } else if (this.dirty.size > 0) {
            this.current = this.current.slice();
            for (const versions of this.dirty) {
                const slot = this.slots.get(versions)!;
                this.current[slot] = this.publish(versions.at(-1)!);
                indices.push(slot);
            }
        }
        if (this.dirty.size > 0) {
            Object.freeze(this.current);
            topologyRowDeltas.set(this.current, { previous: new WeakRef(previous), indices, orderChanged });
        }
        this.dirty.clear();
    }

    at(count: number): T[] {
        const rows: T[] = [];
        for (const versions of this.order) {
            const version = versionAt(versions, count);
            if (version !== undefined) rows.push(this.publish(version));
        }
        Object.freeze(rows);
        return rows;
    }
}

class TopologyBookmarkIndex {
    private readonly builder = new VersionedGraphBuilder();
    private readonly nodes = new TopologyRows(publishNode);
    private readonly edges = new TopologyRows(publishEdge);
    private readonly topologyPositions: number[] = [];
    private readonly totals: { at: number; mapped: number; unattached: number; unmapped: number }[] = [];
    readonly byId = new Map<string, ObservatoryEvent>();
    private processed = 0;

    apply(event: ObservatoryEvent): void {
        this.processed += 1;
        if (!isTopologyEvent(event.event_type)) {
            return;
        }
        const builder = this.builder;
        builder.dirty.clear();
        builder.begin();
        applyEvent(builder, event);
        builder.end(event);
        this.topologyPositions.push(this.processed);
        this.byId.set(event.event_id, event);
        for (const item of builder.dirty) {
            if ("diagnostics" in item) {
                this.nodes.push(this.processed, item, item.evidence.length, item.diagnostics.length);
            } else {
                this.edges.push(this.processed, item, item.evidence.length, 0);
            }
        }
        this.totals.push({
            at: this.processed,
            mapped: builder.mapped,
            unattached: builder.unattached.length,
            unmapped: builder.unmapped.length,
        });
    }

    flush(): void {
        this.nodes.flush();
        this.edges.flush();
    }

    report(): TopologyBookmarkIndex {
        return this;
    }

    graph(count: number, atMonoNs: number | null): TopologyGraph {
        let total = this.totals[this.totals.length - 1];
        const latest = total === undefined || total.at <= count;
        if (!latest) {
            let lo = 0;
            let hi = this.topologyPositions.length;
            while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                if (this.topologyPositions[mid]! <= count) {
                    lo = mid + 1;
                } else {
                    hi = mid;
                }
            }
            total = lo > 0 ? this.totals[lo - 1] : undefined;
        }
        return Object.freeze({
            nodes: latest ? this.nodes.current : this.nodes.at(count),
            edges: latest ? this.edges.current : this.edges.at(count),
            unattachedDiagnostics: topologyPrefix(this.builder.unattached, total?.unattached ?? 0),
            atMonoNs,
            consideredEvents: count,
            mappedEvents: total?.mapped ?? 0,
            unmappedEventIds: topologyPrefix(this.builder.unmapped, total?.unmapped ?? 0),
        });
    }
}

const topologyBookmark = createHistoryBookmarkQuery<null, TopologyBookmarkIndex, TopologyBookmarkIndex>(
    () => new TopologyBookmarkIndex(),
);
export const topologyBookmarkStats = topologyBookmark.stats;

registerIndexStatsGetter("topology", () => ({ ...topologyBookmarkStats }));

function topologyVisible(events: readonly ObservatoryEvent[], count: number, atMonoNs: number | null): number {
    if (atMonoNs === null) return count;
    const data = snapshotBacking(events)?.backing ?? events;
    let lo = 0;
    let hi = count;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (data[mid]!.mono_ns <= atMonoNs) lo = mid + 1;
        else hi = mid;
    }
    return lo;
}

/** Count-prefix graph over the complete bookmarked history. Cursor reads retain the live watermark. */
export function topologyAt(
    events: readonly ObservatoryEvent[],
    count = events.length,
    atMonoNs: number | null = null,
): TopologyGraph {
    const ordered = isOrdered(events) ? events : orderEvents(events).events;
    const limit = Number.isNaN(count) ? 0 : Math.max(0, Math.min(ordered.length, Math.floor(count)));
    const considered = topologyVisible(ordered, limit, atMonoNs);
    return topologyBookmark.read(ordered, undefined, null).graph(considered, atMonoNs);
}

/** Timeline with immutable, allocation-bounded evidence publication and logarithmic scalar lookup. */
export class IndexedTopologyTimeline {
    readonly events: readonly ObservatoryEvent[];
    private readonly index: TopologyBookmarkIndex;

    constructor(events: readonly ObservatoryEvent[]) {
        this.events = isOrdered(events) ? events : orderEvents(events).events;
        this.index = topologyBookmark.read(this.events, undefined, null);
    }

    get byId(): ReadonlyMap<string, ObservatoryEvent> {
        return this.index.byId;
    }

    get lastReplayed(): number {
        return 0;
    }

    get minMonoNs(): number {
        return this.events.length > 0 ? this.events[0]!.mono_ns : Number.POSITIVE_INFINITY;
    }

    graphAt(atMonoNs: number | null): TopologyGraph {
        const count = topologyVisible(this.events, this.events.length, atMonoNs);
        return this.index.graph(count, atMonoNs);
    }

    extendTo(next: readonly ObservatoryEvent[]): IndexedTopologyTimeline {
        return topologyTimelineAt(next);
    }

    continues(previous: TopologyTimeline | IndexedTopologyTimeline): boolean {
        return (
            previous instanceof IndexedTopologyTimeline &&
            this.index === previous.index &&
            this.events.length >= previous.events.length
        );
    }
}

const indexedTimelines = new WeakMap<readonly ObservatoryEvent[], IndexedTopologyTimeline>();

export function topologyTimelineAt(events: readonly ObservatoryEvent[]): IndexedTopologyTimeline {
    if (!isOrdered(events)) {
        return new IndexedTopologyTimeline(events);
    }
    let timeline = indexedTimelines.get(events);
    if (timeline === undefined) {
        timeline = new IndexedTopologyTimeline(events);
        indexedTimelines.set(events, timeline);
    }
    return timeline;
}
