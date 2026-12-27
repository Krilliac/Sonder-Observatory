/**
 * Agent/tool call graph diff over the topology data model (src/topology).
 *
 * Node and edge ids are built from producer entity ids (`agent:<id>`,
 * `tool:<name>`, `tool_call:<src>-><dst>`...), so the same entity in two
 * sessions has the same id. Added = only in B, removed = only in A, changed =
 * in both with a different status, interaction count or failure count.
 */
import type { EdgeStatus, NodeStatus, TopologyEdge, TopologyGraph, TopologyNode } from "../topology";
import { topologyRowsDelta } from "../topology/derive";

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

function replaceSorted<T extends { id: string }>(rows: T[], id: string, value: T | null): void {
    let lo = 0;
    let hi = rows.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (rows[mid]!.id < id) lo = mid + 1;
        else hi = mid;
    }
    const found = rows[lo]?.id === id;
    if (value === null) {
        if (found) rows.splice(lo, 1);
    } else if (found) rows[lo] = value;
    else rows.splice(lo, 0, value);
}

function changedSlots(before: readonly unknown[], after: readonly unknown[]): readonly number[] | undefined {
    if (before === after) return [];
    const delta = topologyRowsDelta(after);
    return delta && delta.previous.deref() === before && !delta.orderChanged ? delta.indices : undefined;
}

function changedIds<T extends { id: string }>(before: readonly T[], after: readonly T[], indices: readonly number[]): Set<string> {
    const ids = new Set<string>();
    for (const index of indices) {
        const old = before[index];
        const next = after[index];
        if (old) ids.add(old.id);
        if (next) ids.add(next.id);
    }
    return ids;
}

function updateRows<T extends { id: string }>(map: Map<string, T>, before: readonly T[], after: readonly T[], indices: readonly number[]): void {
    for (const index of indices) {
        const old = before[index];
        const next = after[index];
        if (old && old.id !== next?.id) map.delete(old.id);
        if (next) map.set(next.id, next);
    }
}

/** Caches immutable topology rows while publishing detached mutable diff containers. */
export class GraphDiffCursor {
    private an = new Map<string, TopologyNode>();
    private bn = new Map<string, TopologyNode>();
    private ae = new Map<string, TopologyEdge>();
    private be = new Map<string, TopologyEdge>();
    private previous: { a: TopologyGraph; b: TopologyGraph; value: GraphDiff } | undefined;

    read(a: TopologyGraph, b: TopologyGraph): GraphDiff {
        const previous = this.previous;
        let value: GraphDiff;
        if (previous && previous.a.nodes === a.nodes && previous.a.edges === a.edges && previous.b.nodes === b.nodes && previous.b.edges === b.edges) {
            value = previous.value;
        } else {
            const na = previous && changedSlots(previous.a.nodes, a.nodes);
            const nb = previous && changedSlots(previous.b.nodes, b.nodes);
            const ea = previous && changedSlots(previous.a.edges, a.edges);
            const eb = previous && changedSlots(previous.b.edges, b.edges);
            value = previous && na && nb && ea && eb
                ? this.update(previous, a, b, na, nb, ea, eb)
                : this.build(a, b);
        }
        this.previous = { a, b, value };
        return {
            addedNodes: value.addedNodes.slice(),
            removedNodes: value.removedNodes.slice(),
            changedNodes: value.changedNodes.map((change) => ({ ...change, status: change.status && { ...change.status } })),
            addedEdges: value.addedEdges.slice(),
            removedEdges: value.removedEdges.slice(),
            changedEdges: value.changedEdges.map((change) => ({ ...change, status: change.status && { ...change.status } })),
            unchangedNodes: value.unchangedNodes,
            unchangedEdges: value.unchangedEdges,
        };
    }

    private build(a: TopologyGraph, b: TopologyGraph): GraphDiff {
        const an = (this.an = new Map(a.nodes.map((node) => [node.id, node])));
        const bn = (this.bn = new Map(b.nodes.map((node) => [node.id, node])));
        const ae = (this.ae = new Map(a.edges.map((edge) => [edge.id, edge])));
        const be = (this.be = new Map(b.edges.map((edge) => [edge.id, edge])));
        const out: GraphDiff = {
            addedNodes: b.nodes.filter((node) => !an.has(node.id)).sort(idOrder),
            removedNodes: a.nodes.filter((node) => !bn.has(node.id)).sort(idOrder),
            changedNodes: [],
            addedEdges: b.edges.filter((edge) => !ae.has(edge.id)).sort(idOrder),
            removedEdges: a.edges.filter((edge) => !be.has(edge.id)).sort(idOrder),
            changedEdges: [],
            unchangedNodes: 0,
            unchangedEdges: 0,
        };
        for (const na of [...a.nodes].sort(idOrder)) {
            const nb = bn.get(na.id);
            if (!nb) continue;
            if (na.status !== nb.status) out.changedNodes.push({ id: na.id, a: na, b: nb, status: { a: na.status, b: nb.status } });
            else out.unchangedNodes += 1;
        }
        for (const ea of [...a.edges].sort(idOrder)) {
            const eb = be.get(ea.id);
            if (!eb) continue;
            const status = ea.status !== eb.status ? { a: ea.status, b: eb.status } : null;
            const countDelta = eb.count - ea.count;
            const failuresDelta = eb.failures - ea.failures;
            if (status || countDelta !== 0 || failuresDelta !== 0) out.changedEdges.push({ id: ea.id, a: ea, b: eb, status, countDelta, failuresDelta });
            else out.unchangedEdges += 1;
        }
        return out;
    }

    private update(previous: { a: TopologyGraph; b: TopologyGraph; value: GraphDiff }, a: TopologyGraph, b: TopologyGraph, na: readonly number[], nb: readonly number[], ea: readonly number[], eb: readonly number[]): GraphDiff {
        const nodeIds = new Set([...changedIds(previous.a.nodes, a.nodes, na), ...changedIds(previous.b.nodes, b.nodes, nb)]);
        const edgeIds = new Set([...changedIds(previous.a.edges, a.edges, ea), ...changedIds(previous.b.edges, b.edges, eb)]);
        const out = previous.value;
        for (const id of nodeIds) {
            const left = this.an.get(id);
            const right = this.bn.get(id);
            if (left && right && left.status === right.status) out.unchangedNodes -= 1;
        }
        for (const id of edgeIds) {
            const left = this.ae.get(id);
            const right = this.be.get(id);
            if (left && right && left.status === right.status && right.count - left.count === 0 && right.failures - left.failures === 0) out.unchangedEdges -= 1;
        }
        updateRows(this.an, previous.a.nodes, a.nodes, na);
        updateRows(this.bn, previous.b.nodes, b.nodes, nb);
        updateRows(this.ae, previous.a.edges, a.edges, ea);
        updateRows(this.be, previous.b.edges, b.edges, eb);
        for (const id of nodeIds) {
            const left = this.an.get(id);
            const right = this.bn.get(id);
            replaceSorted(out.addedNodes, id, !left && right ? right : null);
            replaceSorted(out.removedNodes, id, left && !right ? left : null);
            const change = left && right && left.status !== right.status ? { id, a: left, b: right, status: { a: left.status, b: right.status } } : null;
            replaceSorted(out.changedNodes, id, change);
            if (left && right && !change) out.unchangedNodes += 1;
        }
        for (const id of edgeIds) {
            const left = this.ae.get(id);
            const right = this.be.get(id);
            replaceSorted(out.addedEdges, id, !left && right ? right : null);
            replaceSorted(out.removedEdges, id, left && !right ? left : null);
            let change: EdgeChange | null = null;
            if (left && right) {
                const status = left.status !== right.status ? { a: left.status, b: right.status } : null;
                const countDelta = right.count - left.count;
                const failuresDelta = right.failures - left.failures;
                if (status || countDelta !== 0 || failuresDelta !== 0) change = { id, a: left, b: right, status, countDelta, failuresDelta };
                else out.unchangedEdges += 1;
            }
            replaceSorted(out.changedEdges, id, change);
        }
        return out;
    }
}
