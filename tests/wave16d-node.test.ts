import v12Assert from "node:assert/strict";
import * as v3assert from "node:assert/strict";
import { strict as wave16dAssert } from "node:assert";
import { it as v12Test, it as v3test, it as wave16dTest, vi } from "vitest";
import { CompareController as V12CompareController } from "../src/compare/controller";
import { compareSessions as v12CompareSessions } from "../src/compare/compare";
import { ComparePanel as V12ComparePanel } from "../src/compare/panel";
import { ExportDialog as V12ExportDialog } from "../src/renderer/exportDialog";
import { markOrdered as v12MarkOrdered } from "../src/replay/lookup";
import type { ObservatoryEvent as V12Event } from "../src/protocol/events";
import { LiveController as V3LiveController, type LiveDirectDiagnosticOptions as V3Options } from "../src/renderer/liveController";
import { SessionStore as V3SessionStore } from "../src/replay/session";
import type { CoalescedLiveSessionHandle as V3Handle } from "../src/ingest/live/session";
import type { LiveIngestClient as V3Client } from "../src/ingest/live/client";
import type { ObservatoryEvent as V3Event } from "../src/protocol/events";
import type { WebSocketLike as V3Socket } from "../src/transport/live";
import { cloneBatchPlannerDiagnostics, parseHealth } from "../src/ingest/live/health";
import type { ObservatoryEvent as Wave16DEvent } from "../src/protocol/events";
import { SessionStore as Wave16DStore } from "../src/replay/session";
import * as wave16dTopology from "../src/topology/derive";
import { TopologyPanel } from "../src/topology/view";

// Narrow DOM fixture for the existing renderer entry points. Every node belongs
// to one fake document and listeners run synchronously on the test thread.
class V12Element {
    readonly attrs = new Map<string, string>();
    readonly children: (V12Element | string)[] = [];
    readonly listeners = new Map<string, ((event: Event) => void)[]>();
    hidden = false;
    disabled = false;
    checked = false;
    value = "";
    className = "";
    open = false;
    isConnected = true;
    constructor(readonly tagName: string, readonly ownerDocument: V12Document) {}
    get textContent(): string { return this.children.map((child) => typeof child === "string" ? child : child.textContent).join(""); }
    set textContent(text: string) { this.replaceChildren(String(text)); }
    setAttribute(name: string, value: string): void {
        this.attrs.set(name, value);
        if (name === "checked") this.checked = true;
        if (name === "hidden") this.hidden = true;
        if (name === "disabled") this.disabled = true;
        if (name === "value") this.value = value;
    }
    getAttribute(name: string): string | null { return this.attrs.get(name) ?? null; }
    removeAttribute(name: string): void { this.attrs.delete(name); }
    append(...nodes: (V12Element | string)[]): void { this.children.push(...nodes); }
    replaceChildren(...nodes: (V12Element | string)[]): void { this.children.length = 0; this.append(...nodes); }
    contains(node: unknown): boolean { return node === this || this.children.some((child) => child instanceof V12Element && child.contains(node)); }
    addEventListener(type: string, listener: (event: Event) => void): void {
        const listeners = this.listeners.get(type) ?? [];
        listeners.push(listener);
        this.listeners.set(type, listeners);
    }
    dispatchEvent(event: Event): boolean {
        for (const listener of this.listeners.get(event.type) ?? []) listener(event);
        return !event.defaultPrevented;
    }
    click(): void { if (!this.disabled) this.dispatchEvent(new Event("click", { cancelable: true })); }
    focus(): void { this.ownerDocument.activeElement = this; }
    showModal(): void { this.open = true; }
    close(): void { this.open = false; }
    querySelectorAll(selector: string): V12Element[] {
        const matches = (el: V12Element): boolean => {
            if (selector.startsWith("#")) return el.getAttribute("id") === selector.slice(1);
            if (selector.startsWith(".")) return el.className.split(/\s+/).includes(selector.slice(1));
            const attribute = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(selector);
            if (attribute) return attribute[2] === undefined ? el.attrs.has(attribute[1]!) : el.getAttribute(attribute[1]!) === attribute[2];
            return el.tagName.toLowerCase() === selector.toLowerCase();
        };
        const found: V12Element[] = [];
        const visit = (el: V12Element): void => {
            for (const child of el.children) {
                if (child instanceof V12Element) {
                    if (matches(child)) found.push(child);
                    visit(child);
                }
            }
        };
        visit(this);
        return found;
    }
    querySelector(selector: string): V12Element | null { return this.querySelectorAll(selector)[0] ?? null; }
}

class V12Document {
    readonly body = new V12Element("body", this);
    activeElement: V12Element | null = null;
    createElement(tag: string): V12Element { return new V12Element(tag, this); }
    createElementNS(_namespace: string, tag: string): V12Element { return this.createElement(tag); }
    getElementById(id: string): V12Element | null { return this.body.querySelector(`#${id}`); }
}

function v12InstallDom(): { doc: V12Document; restore: () => void } {
    const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
    const originalElement = Object.getOwnPropertyDescriptor(globalThis, "HTMLElement");
    const doc = new V12Document();
    Object.defineProperty(globalThis, "document", { configurable: true, value: doc });
    Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: V12Element });
    return {
        doc,
        restore: () => {
            if (originalDocument) Object.defineProperty(globalThis, "document", originalDocument);
            else Reflect.deleteProperty(globalThis, "document");
            if (originalElement) Object.defineProperty(globalThis, "HTMLElement", originalElement);
            else Reflect.deleteProperty(globalThis, "HTMLElement");
        },
    };
}

function v12Event(sequence: number, eventType = "request.started", requestId = `request-${sequence}`, producer = "producer-a"): V12Event {
    return {
        schema: "sonder.observatory.event/1",
        event_id: `synthetic-v12-${producer}-${sequence}`,
        event_type: eventType,
        sequence,
        mono_ns: sequence,
        wall_time: "2026-01-01T00:00:00.000Z",
        session_id: "synthetic-v12",
        producer: { name: producer, version: "1.0", node_id: "synthetic", instance_id: producer, synthetic: true },
        request_id: requestId,
        attributes: {},
    };
}

v12Test("V1 captures independent prefixes, including zero, with detached results", () => {
    const controller = new V12CompareController({ liveThrottleMs: 0 });
    const a = [v12Event(1), v12Event(2), v12Event(3)];
    const b = [v12Event(4), v12Event(5), v12Event(6), v12Event(7)];
    v12MarkOrdered(a);
    v12MarkOrdered(b);
    controller.setRecording("a", a, "synthetic baseline");
    controller.setCurrent(b);
    controller.setPrefixCounts(2, 3);
    const snapshot = controller.snapshot()!;
    v12Assert.deepEqual(snapshot, v12CompareSessions(a.slice(0, 2), b.slice(0, 3)));
    controller.setCurrent([...b, v12Event(8)]);
    controller.clearPrefixCounts();
    const beforeMutation = controller.comparison()!;
    v12Assert.equal(snapshot.a.totals.events, 2);
    v12Assert.equal(snapshot.b.totals.events, 3);
    snapshot.a.totals.events = 999;
    snapshot.b.groups.request.units[0]!.events = 999;
    v12Assert.equal(controller.comparison()!.a.totals.events, beforeMutation.a.totals.events);
    v12Assert.notEqual(controller.comparison()!.b.groups.request.units[0]!.events, 999);
    controller.setPrefixCounts(0, 2);
    const zero = controller.snapshot()!;
    v12Assert.equal(zero.a.totals.events, 0);
    v12Assert.equal(zero.b.totals.events, 2);
});

v12Test("V1 snapshot handles unordered recordings, swap, full reset and missing sides", () => {
    const controller = new V12CompareController();
    v12Assert.equal(controller.snapshot(), null);
    const a = [v12Event(3), v12Event(1), v12Event(2)];
    const b = [v12Event(6), v12Event(4), v12Event(5), v12Event(7)];
    controller.setRecording("a", a, "synthetic A");
    controller.setRecording("b", b, "synthetic B");
    controller.setPrefixCounts(1, 2);
    controller.setMode("run");
    v12Assert.deepEqual(controller.snapshot(), v12CompareSessions(a.slice(0, 1), b.slice(0, 2), "run"));
    controller.swap();
    v12Assert.deepEqual(controller.snapshot(), v12CompareSessions(b.slice(0, 2), a.slice(0, 1), "run"));
    controller.clearPrefixCounts();
    v12Assert.deepEqual(controller.snapshot(), v12CompareSessions(b, a, "run"));
    controller.clear("a");
    v12Assert.equal(controller.snapshot(), null);
});

v12Test("V1 panel freezes a labeled snapshot and returns to live by user action", () => {
    const dom = v12InstallDom();
    try {
        const panel = new V12ComparePanel({ liveThrottleMs: 0, isDesktop: () => false });
        const a = [v12Event(1), v12Event(2)];
        const b = [v12Event(3), v12Event(4), v12Event(5)];
        panel.setRecording("a", a, "synthetic A");
        const container = dom.doc.createElement("main");
        dom.doc.body.append(container);
        const context = { all: b, visible: b, selectedId: null, synthetic: true, select: () => undefined };
        panel.render(container as unknown as HTMLElement, context);
        const freeze = container.querySelector('[data-testid="compare-freeze"]');
        v12Assert.ok(freeze, "Freeze control is reachable through the panel");
        freeze.click();
        const label = container.querySelector('[data-testid="compare-snapshot-label"]')!;
        v12Assert.match(label.textContent, /Frozen request snapshot.*A synthetic A \(2 events\).*B current session \(3 events\)/);
        const frozenText = label.textContent;
        const grown = [...b, v12Event(6)];
        panel.render(container as unknown as HTMLElement, { ...context, all: grown, visible: grown });
        v12Assert.equal(label.textContent, frozenText);
        v12Assert.equal(label.hidden, false);
        const live = container.querySelector('[data-testid="compare-live"]')!;
        live.click();
        v12Assert.equal(label.hidden, true);
        v12Assert.equal(live.hidden, true);
        v12Assert.equal(panel.comparison()!.b.totals.events, 4);
    } finally {
        dom.restore();
    }
});

v12Test("V2 request summary is on demand, scoped by stream and display capped", () => {
    const dom = v12InstallDom();
    try {
        let exported = 0;
        const dialog = new V12ExportDialog(dom.doc as unknown as Document, { onExport: () => { exported += 1; } });
        const events = [
            v12Event(1, "request.started", "shared"),
            v12Event(2, "request.started", "shared", "producer-b"),
            v12Event(3, "request.completed", "shared"),
            ...Array.from({ length: 22 }, (_, i) => v12Event(i + 4)),
        ];
        dialog.open("Synthetic range", { events, range: { fromNs: 2, toNs: 25 }, generation: 1 });
        const root = dialog.element as unknown as V12Element;
        const result = root.querySelector("#export-request-summary-result");
        const button = root.querySelector("#export-request-summary");
        v12Assert.ok(result, "Summary result is reachable in the dialog");
        v12Assert.ok(button, "Summary action is reachable in the dialog");
        v12Assert.equal(result.hidden, true);
        v12Assert.equal(result.textContent, "");
        button.click();
        v12Assert.match(result.textContent, /24 matching requests · 19 incomplete among 20 displayed · truncated/);
        v12Assert.equal(result.querySelectorAll("li").length, 20);
        v12Assert.match(result.querySelectorAll("li")[0]!.textContent, /shared.*producer-a.*completed/);
        v12Assert.match(result.querySelectorAll("li")[1]!.textContent, /shared.*producer-b.*incomplete/);
        v12Assert.equal(dialog.currentPreviewCount, 24);
        v12Assert.equal(exported, 0);
        dialog.close();
        v12Assert.equal(result.hidden, true);
        v12Assert.equal(result.textContent, "");
        v12Assert.equal(button.disabled, true);
    } finally {
        dom.restore();
    }
});

v12Test("V2 preview generation and range changes clear the previous request summary", () => {
    const dom = v12InstallDom();
    try {
        const dialog = new V12ExportDialog(dom.doc as unknown as Document, { onExport: () => undefined });
        const events = [v12Event(1), v12Event(2)];
        dialog.open("Synthetic range", { events, range: {}, generation: 1 });
        const root = dialog.element as unknown as V12Element;
        const button = root.querySelector("#export-request-summary")!;
        const result = root.querySelector("#export-request-summary-result")!;
        v12Assert.ok(button, "Summary action exists");
        button.click();
        v12Assert.equal(result.hidden, false);
        dialog.refreshPreview("Same synthetic range", { events, range: {}, generation: 1 });
        v12Assert.equal(result.hidden, false);
        dialog.refreshPreview("New generation", { events, range: {}, generation: 2 });
        v12Assert.equal(result.hidden, true);
        v12Assert.equal(result.textContent, "");
        button.click();
        dialog.refreshPreview("Empty synthetic range", { events, range: { fromNs: 10 }, generation: 2 });
        v12Assert.equal(result.hidden, true);
        button.click();
        v12Assert.match(result.textContent, /0 matching requests/);
        dialog.dispose();
        v12Assert.equal(result.hidden, true);
        v12Assert.equal(button.disabled, true);
    } finally {
        dom.restore();
    }
});

interface V3OwnedSession {
    store: V3SessionStore;
    client: V3Client;
    coalesced?: V3Handle | null;
}

function v3Session(controller: V3LiveController): V3OwnedSession {
    const session = (controller as unknown as { directDiagnosticSession: V3OwnedSession | null }).directDiagnosticSession;
    v3assert.ok(session);
    return session;
}

function v3Handle(session: V3OwnedSession): V3Handle {
    v3assert.ok(session.coalesced, "diagnostic mode owns the public coalesced session handle");
    return session.coalesced;
}

function v3Event(sequence: number): V3Event {
    return {
        schema: "sonder.observatory.event/1",
        event_id: `synthetic-v3-${sequence}`,
        sequence,
        event_type: "telemetry.note",
        wall_time: "2026-12-27T00:00:00Z",
        mono_ns: sequence * 1000,
        session_id: "synthetic-v3",
        producer: { name: "synthetic", version: "1", node_id: "synthetic", instance_id: "synthetic-v3", synthetic: true },
        attributes: {},
    };
}

function v3Fixture() {
    let closeCalls = 0;
    let nextFrame = 0;
    const frames = new Map<number, (now: number) => void>();
    const sockets: V3Socket[] = [];
    const errors: string[] = [];
    const statuses: string[] = [];
    const controller = new V3LiveController(new V3SessionStore(), {
        onAppend: () => undefined,
        onBeforeAddProducer: () => undefined,
        onEditFill: () => undefined,
        onRender: () => undefined,
        onQueueRender: () => undefined,
        onTeardownError: (message: string) => errors.push(message),
    });
    const options: V3Options = {
        url: "ws://127.0.0.1:1/events",
        transport: "websocket",
        discover: false,
        reconnect: false,
        connectTimeoutMs: 0,
        idleTimeoutMs: 0,
        flushIntervalMs: 60_000,
        coalesceFrames: true,
        requestFrame: (callback: (now: number) => void) => {
            frames.set(++nextFrame, callback);
            return nextFrame;
        },
        cancelFrame: (handle: unknown) => { frames.delete(handle as number); },
        onStatus: (status: { state: string }) => statuses.push(status.state),
        webSocketFactory: () => {
            const socket: V3Socket = {
                readyState: 1,
                onopen: null,
                onclose: null,
                onerror: null,
                onmessage: null,
                close: () => { closeCalls += 1; socket.readyState = 3; },
            };
            sockets.push(socket);
            queueMicrotask(() => socket.onopen?.({}));
            return socket;
        },
    };
    const send = (sequence: number, socket = sockets[sockets.length - 1]!) =>
        socket.onmessage?.({ data: JSON.stringify(v3Event(sequence)) });
    const frame = () => {
        const callbacks = [...frames.values()];
        frames.clear();
        for (const callback of callbacks) callback(16);
    };
    return { controller, options, sockets, frames, errors, statuses, send, frame, closeCalls: () => closeCalls };
}

v3test("V3 frame burst publishes once through the coalesced diagnostic owner", async () => {
    const f = v3Fixture();
    f.controller.startDirectDiagnosticSession(f.options);
    try {
        await Promise.resolve();
        const session = v3Session(f.controller);
        const handle = v3Handle(session);
        for (let sequence = 0; sequence < 4; sequence += 1) f.send(sequence);
        await session.client.flush();
        v3assert.equal(session.store.eventCount, 0);
        v3assert.equal(handle.coalescer.pendingCount, 4);
        v3assert.equal(f.frames.size, 1);
        f.frame();
        v3assert.equal(f.controller.directDiagnosticStatus.appended, 4);
        v3assert.equal(handle.coalescer.batchCount, 1);
        v3assert.equal(handle.coalescer.largestBatch, 4);
    } finally {
        await f.controller.stopDirectDiagnosticSession();
    }
});

v3test("V3 bounded retained and rejected counts survive the final flush", async () => {
    const f = v3Fixture();
    f.controller.startDirectDiagnosticSession({ ...f.options, maxLiveEvents: 3 });
    try {
        await Promise.resolve();
        const session = v3Session(f.controller);
        v3Handle(session);
        for (let sequence = 0; sequence < 5; sequence += 1) f.send(sequence);
        f.sockets[0]!.onmessage?.({ data: "{malformed" });
        const final = await f.controller.stopDirectDiagnosticSession();
        v3assert.equal(final.appended, 3);
        v3assert.equal(final.rejected, 1);
        v3assert.equal(final.active, false);
        v3assert.equal(session.store.droppedByRetention, 2);
        v3assert.deepEqual(session.store.events.map((event: V3Event) => event.sequence), [2, 3, 4]);
        v3assert.equal(f.closeCalls(), 1);
    } finally {
        await f.controller.stopDirectDiagnosticSession();
    }
});

v3test("V3 stop before the next frame drains and cancels the frame with one client stop", async () => {
    const f = v3Fixture();
    f.controller.startDirectDiagnosticSession(f.options);
    try {
        await Promise.resolve();
        const session = v3Session(f.controller);
        const handle = v3Handle(session);
        let stops = 0;
        const stop = session.client.stop.bind(session.client);
        session.client.stop = () => { stops += 1; return stop(); };
        f.send(0);
        await session.client.flush();
        const lateFrame = [...f.frames.values()][0]!;
        v3assert.equal(session.store.eventCount, 0);
        const final = await f.controller.stopDirectDiagnosticSession();
        v3assert.equal(final.appended, 1);
        v3assert.equal(final.active, false);
        v3assert.equal(f.frames.size, 0);
        v3assert.equal(handle.coalescer.pendingCount, 0);
        lateFrame(32);
        await f.controller.stopDirectDiagnosticSession();
        v3assert.equal(stops, 1);
        v3assert.equal(f.closeCalls(), 1);
        v3assert.equal(f.controller.directDiagnosticStatus.appended, 1);
    } finally {
        await f.controller.stopDirectDiagnosticSession();
    }
});

v3test("V3 immediate reconnect keeps delayed old flushes and callbacks out of new counters", async () => {
    const f = v3Fixture();
    f.controller.startDirectDiagnosticSession(f.options);
    try {
        await Promise.resolve();
        const oldSession = v3Session(f.controller);
        const oldHandle = v3Handle(oldSession);
        f.send(0);
        await oldSession.client.flush();
        const oldMessage = f.sockets[0]!.onmessage!;
        const oldFrame = [...f.frames.values()][0]!;
        let release!: () => void;
        const wait = new Promise<void>((resolve) => { release = resolve; });
        const flush = oldHandle.flushBeforeReadAsync.bind(oldHandle);
        oldHandle.flushBeforeReadAsync = async () => { await wait; await flush(); };
        const stopped = f.controller.stopDirectDiagnosticSession();
        f.controller.startDirectDiagnosticSession(f.options);
        await Promise.resolve();
        const nextSession = v3Session(f.controller);
        v3Handle(nextSession);
        f.send(20);
        await nextSession.client.flush();
        f.frame();
        v3assert.equal(f.controller.directDiagnosticStatus.appended, 1);
        const newStatus = f.controller.directDiagnosticStatus;
        const statusCalls = f.statuses.length;
        oldMessage({ data: JSON.stringify(v3Event(1)) });
        oldFrame(48);
        release();
        await stopped;
        v3assert.deepEqual(f.controller.directDiagnosticStatus, newStatus);
        v3assert.equal(f.statuses.length, statusCalls);
        v3assert.equal(f.closeCalls(), 1);
    } finally {
        await f.controller.stopDirectDiagnosticSession();
    }
});

v3test("V3 failed coalescer flush still releases the frame owner and stops once", async () => {
    const f = v3Fixture();
    f.controller.startDirectDiagnosticSession(f.options);
    try {
        await Promise.resolve();
        const session = v3Session(f.controller);
        v3Handle(session);
        f.send(0);
        await session.client.flush();
        session.store.append = () => { throw new Error("synthetic commit failure"); };
        let stops = 0;
        const stop = session.client.stop.bind(session.client);
        session.client.stop = () => { stops += 1; return stop(); };
        await v3assert.rejects(f.controller.stopDirectDiagnosticSession(), /synthetic commit failure/);
        v3assert.equal(f.frames.size, 0);
        v3assert.equal(stops, 1);
        v3assert.equal(f.closeCalls(), 1);
        v3assert.equal(f.controller.directDiagnosticStatus.active, false);
        v3assert.equal(f.controller.directDiagnosticStatus.appended, 0);
        v3assert.equal(f.controller.teardownStatus.category, "teardown_failed");
        v3assert.equal(f.errors.length, 1);
    } finally {
        await f.controller.stopDirectDiagnosticSession();
    }
});

v3test("V3 generation cancellation discards pending old events during teardown", async () => {
    const f = v3Fixture();
    f.controller.startDirectDiagnosticSession(f.options);
    try {
        await Promise.resolve();
        const session = v3Session(f.controller);
        v3Handle(session);
        f.send(0);
        await session.client.flush();
        session.store.reset("live", "synthetic-replacement");
        const statusCalls = f.statuses.length;
        await f.controller.stopDirectDiagnosticSession();
        f.frame();
        v3assert.equal(session.store.eventCount, 0);
        v3assert.equal(f.controller.directDiagnosticStatus.appended, 0);
        v3assert.equal(f.controller.directDiagnosticStatus.active, false);
        v3assert.equal(f.statuses.length, statusCalls);
        v3assert.equal(f.closeCalls(), 1);
    } finally {
        await f.controller.stopDirectDiagnosticSession();
    }
});

v3test("V3 direct diagnostic fallback publishes without scheduling a frame", async () => {
    const f = v3Fixture();
    f.controller.startDirectDiagnosticSession({ ...f.options, coalesceFrames: false });
    try {
        await Promise.resolve();
        const session = v3Session(f.controller);
        f.send(0);
        await session.client.flush();
        v3assert.equal(f.controller.directDiagnosticStatus.appended, 1);
        v3assert.equal(f.frames.size, 0);
        const final = await f.controller.stopDirectDiagnosticSession();
        v3assert.equal(final.appended, 1);
        v3assert.equal(f.closeCalls(), 1);
    } finally {
        await f.controller.stopDirectDiagnosticSession();
    }
});

v3test("V3 startup status reentry preserves the replacement diagnostic owner", async () => {
    const f = v3Fixture();
    let replacement: V3OwnedSession | null = null;
    let replaced = false;
    f.controller.startDirectDiagnosticSession({
        ...f.options,
        onStatus: () => {
            if (replaced) return;
            replaced = true;
            f.controller.startDirectDiagnosticSession(f.options);
            replacement = v3Session(f.controller);
        },
    });
    try {
        await Promise.resolve();
        await Promise.resolve();
        v3assert.ok(replaced);
        v3assert.equal(v3Session(f.controller), replacement);
        v3Handle(v3Session(f.controller));
        f.send(10);
        await v3Session(f.controller).client.flush();
        f.frame();
        v3assert.equal(f.controller.directDiagnosticStatus.appended, 1);
    } finally {
        await f.controller.stopDirectDiagnosticSession();
    }
});

v3test("V3 diagnostic status redacts rejected URL credentials", async () => {
    const f = v3Fixture();
    f.controller.startDirectDiagnosticSession({ ...f.options, url: "ws://127.0.0.1:1/events?token=synthetic-secret" });
    try {
        v3assert.ok(!f.controller.directDiagnosticStatus.url?.includes("synthetic-secret"));
        v3Handle(v3Session(f.controller));
        await f.controller.stopDirectDiagnosticSession();
        v3assert.ok(!f.controller.directDiagnosticStatus.url?.includes("synthetic-secret"));
    } finally {
        await f.controller.stopDirectDiagnosticSession();
    }
});

v3test("V3 throwing startup and active status listeners preserve diagnostic ingestion", async () => {
    const f = v3Fixture();
    let callbacks = 0;
    f.controller.startDirectDiagnosticSession({
        ...f.options,
        onStatus: () => {
            callbacks += 1;
            throw new Error("synthetic listener failure");
        },
    });
    try {
        await Promise.resolve();
        await Promise.resolve();
        const session = v3Session(f.controller);
        v3Handle(session);
        v3assert.ok(callbacks >= 2, "startup and open status both reach the isolated listener");
        f.send(0);
        await session.client.flush();
        f.frame();
        v3assert.equal(f.controller.directDiagnosticStatus.appended, 1);
        v3assert.equal(f.errors.length, 0);
    } finally {
        await f.controller.stopDirectDiagnosticSession();
    }
});

v3test("V3 startup critical reentry preserves replacement ownership and isolates observer errors", async () => {
    const f = v3Fixture();
    let replacement: V3OwnedSession | null = null;
    let replaced = false;
    f.controller.startDirectDiagnosticSession({
        ...f.options,
        onCritical: () => {
            if (replaced) return;
            replaced = true;
            f.controller.startDirectDiagnosticSession(f.options);
            replacement = v3Session(f.controller);
            throw new Error("synthetic critical observer failure");
        },
    });
    try {
        await Promise.resolve();
        await Promise.resolve();
        v3assert.ok(replaced);
        v3assert.equal(v3Session(f.controller), replacement);
        v3Handle(v3Session(f.controller));
        f.send(30);
        await v3Session(f.controller).client.flush();
        f.frame();
        v3assert.equal(f.controller.directDiagnosticStatus.appended, 1);
        v3assert.equal(f.errors.length, 0);
    } finally {
        await f.controller.stopDirectDiagnosticSession();
    }
});

v3test("V3 startup critical stop releases the just-assigned diagnostic owner", async () => {
    const f = v3Fixture();
    let stopped: ReturnType<V3LiveController["stopDirectDiagnosticSession"]> | null = null;
    f.controller.startDirectDiagnosticSession({
        ...f.options,
        onCritical: () => {
            stopped ??= f.controller.stopDirectDiagnosticSession();
        },
    });
    try {
        await Promise.resolve();
        await Promise.resolve();
        v3assert.ok(stopped);
        await stopped;
        v3assert.equal(f.controller.directDiagnosticStatus.active, false);
        v3assert.equal(f.frames.size, 0);
        v3assert.equal(f.closeCalls(), 1);
    } finally {
        await f.controller.stopDirectDiagnosticSession();
    }
});

function wave16dTopologyEvent(sequence: number): Wave16DEvent {
    return {
        schema: "sonder.observatory.event/1",
        event_id: "evt_topology_" + sequence,
        sequence,
        event_type: "guard.budget_pressure",
        wall_time: "2026-01-01T00:00:00.000Z",
        mono_ns: sequence * 10,
        session_id: "ses_topology",
        producer: { name: "synthetic", version: "0.0.0", node_id: "test", synthetic: true },
        agent_id: "synthetic-agent",
        attributes: {},
    };
}

wave16dTest("V4 calls the public accessor and preserves ordered paging and inclusive replay", () => {
    const { restore } = v12InstallDom();
    const accessor = vi.spyOn(wave16dTopology, "getTopologyTimeline");
    try {
        const panel = new TopologyPanel({ onSelectEvent: () => undefined });
        const getTimeline = wave16dTopology.getTopologyTimeline;
        const store = new Wave16DStore({ maxLiveEvents: 100 });
        store.reset("live", "synthetic topology");
        store.append(Array.from({ length: 55 }, (_, i) => wave16dTopologyEvent(i + 1)));
        const first = store.events;
        panel.setEvents(first);
        const initialGraph = panel.getGraph();
        const initialTimeline = getTimeline(first);
        panel.setEvents(first);
        wave16dAssert.equal(getTimeline(first), initialTimeline);
        wave16dAssert.equal(panel.getGraph()?.nodes, initialGraph?.nodes);
        wave16dAssert.deepEqual(panel.getGraph(), initialTimeline.graphAt(null));

        panel.select({ kind: "node", id: "agent:synthetic-agent" });
        const next = panel.element.querySelector<HTMLButtonElement>('[data-topology-focus="evidence:page:Next"]');
        wave16dAssert.ok(next);
        next.click();
        const evidencePage = () => panel.element.querySelector(".topology-evidence-page")?.textContent;
        wave16dAssert.match(evidencePage() ?? "", /page 2 of 2/);

        store.append([wave16dTopologyEvent(56)]);
        const extended = store.events;
        panel.setEvents(extended);
        wave16dAssert.equal(getTimeline(extended).continues(initialTimeline), true);
        wave16dAssert.equal(initialGraph?.consideredEvents, 55);
        wave16dAssert.match(evidencePage() ?? "", /of 56 \(page 2 of 2\)/);

        const replacement = new Wave16DStore();
        replacement.reset("file", "synthetic replacement");
        replacement.append(Array.from({ length: 55 }, (_, i) => wave16dTopologyEvent(i + 60)));
        panel.setEvents(replacement.events);
        wave16dAssert.match(evidencePage() ?? "", /page 1 of 2/);
        panel.setTime(610);
        wave16dAssert.equal(panel.getGraph()?.consideredEvents, 2);
        panel.setTime(609);
        wave16dAssert.equal(panel.getGraph()?.consideredEvents, 1);

        const shuffled = [wave16dTopologyEvent(62), wave16dTopologyEvent(60)];
        panel.setEvents(shuffled);
        wave16dAssert.equal(panel.getGraph()?.consideredEvents, 1);
        wave16dAssert.notEqual(getTimeline(shuffled), getTimeline(shuffled));
        panel.setTime(620);
        wave16dAssert.equal(panel.getGraph()?.consideredEvents, 2);

        wave16dAssert.deepEqual(accessor.mock.calls.map((call: readonly [readonly Wave16DEvent[]]) => call[0]), [
            first, first, first, first, extended, extended, replacement.events, shuffled, shuffled, shuffled,
        ]);
    } finally {
        accessor.mockRestore();
        restore();
    }
});

function wave16dHealth(diagnostics: Record<string, unknown>) {
    const health = parseHealth({
        backends: [{ name: "synthetic", runtime: { diagnostics } }],
    });
    wave16dAssert.ok(health);
    return health.backends[0]?.runtime?.diagnostics;
}

wave16dTest("A2 health and clone accept exactly 0..11 and the closed suspend reason strings", () => {
    const reasons = [
        "none", "multi_request_batch", "pending_request", "exclusive_pending",
        "cancelled", "architecture_unsupported", "mtp_state_drifted", "budget_too_small",
        "cooldown_active", "verify_cost_regression", "slot_invalidated", "history_out_of_sync",
    ];
    const cases: Array<[unknown, string | undefined]> = [
        ...reasons.flatMap((reason, code): Array<[unknown, string]> => [[code, reason], [reason, reason]]),
        ["unknown", "unknown"],
        ...[12, 255, -1, 1.25, true, null, "future_reason", " none ", "NONE", "0"]
            .map((reason): [unknown, undefined] => [reason, undefined]),
    ];
    for (const [wireValue, expected] of cases) {
        const planner = wave16dHealth({
            batch_planner: { spec_last_suspend_reason: wireValue },
        })?.batchPlanner;
        wave16dAssert.ok(planner);
        wave16dAssert.equal(planner.specLastSuspendReason, expected, "health wire reason " + String(wireValue));
        wave16dAssert.equal(Object.hasOwn(planner, "specLastSuspendReason"), expected !== undefined);
        const cloned = cloneBatchPlannerDiagnostics({ ...planner, specLastSuspendReason: wireValue as string });
        wave16dAssert.equal(Object.hasOwn(cloned, "specLastSuspendReason"), expected !== undefined);
        wave16dAssert.equal(cloned.specLastSuspendReason, expected, "cloned reason " + String(wireValue));
    }
});

const wave16dPlanner36 = {
    planned_steps: 0,
    observed_steps: 1,
    floor_bound_steps: 2,
    starvation_floor_steps: 3,
    min_chunk_floor_steps: 4,
    retry_steps: 5,
    aborted_plans: 6,
    last_predicted_step_ms: 7.25,
    last_observed_step_ms: 8.25,
    last_target_itl_ms: 9.25,
    last_effective_budget: 10,
    last_prefill_budget: 11,
    last_used_cost_estimator: true,
    last_used_fallback_default: false,
    estimator_total_samples: 12,
    estimator_decode_samples: 13,
    estimator_mixed_samples: 14,
    estimator_last_observed_ms: 15.25,
    estimator_base_ms: 16.25,
    estimator_ms_per_decode_token: 17.25,
    estimator_ms_per_kv_ktoken: 18.25,
    spec_batch_suspends: 19,
    spec_permanently_disabled_slots: 0,
    spec_max_low_concurrency_steps: 21,
    spec_reactivations: 22,
    spec_last_suspend_reason: "unknown",
    active_preemptions: 23,
    preemption_spills: 24,
    preemption_recomputes: 25,
    preemption_budget_exceeded: 26,
    preemption_requeue_limit_hits: 27,
    preemption_protected_bypasses: 28,
    last_preemption_recompute_cost_us: 37,
    last_preemption_spill_cost_us: 19,
    last_preemption_used_spill: false,
    last_victim_action: "recompute",
};

wave16dTest("A2 projects the 36-key health fixture and honors separate preemption precedence", () => {
    wave16dAssert.equal(Object.keys(wave16dPlanner36).length, 36);
    const fallback = wave16dHealth({ batch_planner: wave16dPlanner36 });
    wave16dAssert.deepEqual(fallback?.batchPlanner, {
        plannedSteps: 0, observedSteps: 1, floorBoundSteps: 2, starvationFloorSteps: 3,
        minChunkFloorSteps: 4, retrySteps: 5, abortedPlans: 6,
        lastPredictedStepMs: 7.25, lastObservedStepMs: 8.25, lastTargetItlMs: 9.25,
        lastEffectiveBudget: 10, lastPrefillBudget: 11,
        lastUsedCostEstimator: true, lastUsedFallbackDefault: false,
        estimatorTotalSamples: 12, estimatorDecodeSamples: 13, estimatorMixedSamples: 14,
        estimatorLastObservedMs: 15.25, estimatorBaseMs: 16.25,
        estimatorMsPerDecodeToken: 17.25, estimatorMsPerKvKtoken: 18.25,
        specBatchSuspends: 19, specPermanentlyDisabled: false, specPermanentlyDisabledSlots: 0,
        specLowConcurrencySteps: 21, specReactivationCount: 22, specLastSuspendReason: "unknown",
    });
    wave16dAssert.deepEqual(fallback?.preemption, {
        activePreemptions: 23, preemptionSpills: 24, preemptionRecomputes: 25,
        preemptionBudgetExceeded: 26, preemptionRequeueLimitHits: 27, preemptionProtectedBypasses: 28,
        lastPreemptionRecomputeCostUs: 37, lastPreemptionSpillCostUs: 19,
        lastPreemptionUsedSpill: false, lastVictimAction: "recompute",
    });

    const separate = wave16dHealth({
        batch_planner: wave16dPlanner36,
        preemption: { active_preemptions: 0, completed_preemptions: 1, last_preemption_recompute_cost_us: null },
    });
    wave16dAssert.deepEqual(separate?.batchPlanner, fallback?.batchPlanner);
    wave16dAssert.deepEqual(separate?.preemption, {
        activePreemptions: 0, preemptionSpills: null, preemptionRecomputes: null,
        completedPreemptions: 1, preemptionBudgetExceeded: null, preemptionRequeueLimitHits: null,
        preemptionProtectedBypasses: null, lastPreemptionRecomputeCostUs: null,
        lastPreemptionSpillCostUs: null, lastPreemptionUsedSpill: null,
    });
});

wave16dTest("A2 preserves zero, legacy aliases, duplicate agreement, and finite coefficient bounds", () => {
    const planner = wave16dHealth({
        batch_planner: {
            spec_permanently_disabled: true,
            spec_low_concurrency_steps: 0,
            spec_max_low_concurrency_steps: 0,
            spec_reactivation_count: 3,
            spec_reactivations: 4,
            estimator_base_ms: 1e305,
            estimator_ms_per_decode_token: -0,
            estimator_ms_per_kv_ktoken: Number.POSITIVE_INFINITY,
        },
    })?.batchPlanner;
    wave16dAssert.ok(planner);
    wave16dAssert.equal(planner.specPermanentlyDisabled, true);
    wave16dAssert.equal(Object.hasOwn(planner, "specPermanentlyDisabledSlots"), false);
    wave16dAssert.equal(planner.specLowConcurrencySteps, 0);
    wave16dAssert.equal(Object.hasOwn(planner, "specReactivationCount"), false);
    wave16dAssert.equal(planner.estimatorBaseMs, 1e305);
    wave16dAssert.equal(planner.estimatorMsPerDecodeToken, 0);
    wave16dAssert.equal(Object.hasOwn(planner, "estimatorMsPerKvKtoken"), false);
});

wave16dTest("S1 exposes the current safe-integer matcher gauge once per health poll", () => {
    const suffix = {
        baseline_ms_per_tok: 2.5, suffix_ms_per_tok: 1.25,
        baseline_samples: 3, suffix_samples: 2, regression_count: 0, cost_paused: false,
    };
    const wire = { suffix_cost: { ...suffix, session_ring_compactions: 3 } };
    const first = wave16dHealth(wire)?.suffixCost;
    wave16dAssert.ok(first);
    wave16dAssert.equal(first.sessionRingCompactions, 3);
    wave16dAssert.deepEqual(wave16dHealth(wire)?.suffixCost, first);
    const siCanonical = wave16dHealth({
        suffix_cost: { ...suffix, latest_matcher_session_ring_compactions: 7 },
    })?.suffixCost;
    wave16dAssert.equal(siCanonical?.sessionRingCompactions, 7);
    const conflict = wave16dHealth({
        suffix_cost: { ...suffix, latest_matcher_session_ring_compactions: 7, session_ring_compactions: 3 },
    })?.suffixCost;
    wave16dAssert.equal(Object.hasOwn(conflict ?? {}, "sessionRingCompactions"), false);

    for (const value of [-0, Number.MAX_SAFE_INTEGER]) {
        wave16dAssert.equal(
            wave16dHealth({ suffix_cost: { ...suffix, session_ring_compactions: value } })
                ?.suffixCost?.sessionRingCompactions,
            value === 0 ? 0 : value,
        );
    }
    for (const value of [undefined, null, -1, 0.5, Number.MAX_SAFE_INTEGER + 1, NaN, true, "3"]) {
        const result = wave16dHealth({ suffix_cost: { ...suffix, session_ring_compactions: value } })?.suffixCost;
        wave16dAssert.ok(result);
        wave16dAssert.equal(Object.hasOwn(result, "sessionRingCompactions"), false);
    }
    const inherited = Object.assign(Object.create({ session_ring_compactions: 3 }), suffix);
    const legacy = wave16dHealth({ suffix_cost: suffix })?.suffixCost;
    wave16dAssert.ok(legacy);
    wave16dAssert.equal(Object.hasOwn(legacy, "sessionRingCompactions"), false);
    wave16dAssert.deepEqual(wave16dHealth({ suffix_cost: inherited })?.suffixCost, legacy);
    wave16dAssert.equal(wave16dHealth({})?.suffixCost, undefined);
});
