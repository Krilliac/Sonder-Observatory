/**
 * Agent/tool call graph diff over the topology data model (src/topology).
 *
 * Node and edge ids are built from producer entity ids (`agent:<id>`,
 * `tool:<name>`, `tool_call:<src>-><dst>`...), so the same entity in two
 * sessions has the same id. Added = only in B, removed = only in A, changed =
 * in both with a different status, interaction count or failure count.
 */
import type { EdgeStatus, NodeStatus, TopologyEdge, TopologyGraph, TopologyNode } from "../topology";

export interface NodeChange {
    id: string;
    a: TopologyNode;
    b: TopologyNode;
    status: { a: NodeStatus; b: NodeStatus } | null;
}

export interface EdgeChange {
    id: string;
    a: TopologyEdge;
    b: TopologyEdge;
    status: { a: EdgeStatus; b: EdgeStatus } | null;
    /** b.count - a.count */
    countDelta: number;
    /** b.failures - a.failures */
    failuresDelta: number;
}

export interface GraphDiff {
    addedNodes: TopologyNode[];
    removedNodes: TopologyNode[];
    changedNodes: NodeChange[];
    addedEdges: TopologyEdge[];
    removedEdges: TopologyEdge[];
    changedEdges: EdgeChange[];
    unchangedNodes: number;
    unchangedEdges: number;
}

const idOrder = (x: { id: string }, y: { id: string }) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0);

function matchIds<T extends { id: string }>(a: readonly T[], b: readonly T[]) {
    const matched = new Map<string, T | undefined>();
    for (const item of a) {
        matched.set(item.id, undefined);
    }
    const added: T[] = [];
    for (const item of b) {
        if (matched.has(item.id)) {
            matched.set(item.id, item);
        } else {
            added.push(item);
        }
    }
    return { matched, added: added.sort(idOrder) };
}

export function diffGraphs(a: TopologyGraph, b: TopologyGraph): GraphDiff {
    const nodes = matchIds(a.nodes, b.nodes);
    const edges = matchIds(a.edges, b.edges);
    const out: GraphDiff = {
        addedNodes: nodes.added,
        removedNodes: [],
        changedNodes: [],
        addedEdges: edges.added,
        removedEdges: [],
        changedEdges: [],
        unchangedNodes: 0,
        unchangedEdges: 0,
    };
    for (const na of [...a.nodes].sort(idOrder)) {
        const nb = nodes.matched.get(na.id);
        if (!nb) {
            out.removedNodes.push(na);
            continue;
        }
        if (na.status !== nb.status) {
            out.changedNodes.push({ id: na.id, a: na, b: nb, status: { a: na.status, b: nb.status } });
        } else {
            out.unchangedNodes += 1;
        }
    }
    for (const ea of [...a.edges].sort(idOrder)) {
        const eb = edges.matched.get(ea.id);
        if (!eb) {
            out.removedEdges.push(ea);
            continue;
        }
        const status = ea.status !== eb.status ? { a: ea.status, b: eb.status } : null;
        const countDelta = eb.count - ea.count;
        const failuresDelta = eb.failures - ea.failures;
        if (status || countDelta !== 0 || failuresDelta !== 0) {
            out.changedEdges.push({ id: ea.id, a: ea, b: eb, status, countDelta, failuresDelta });
        } else {
            out.unchangedEdges += 1;
        }
    }
    return out;
}
