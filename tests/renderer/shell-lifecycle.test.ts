import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProducerConnection } from "../../src/ingest/live/manager";
import type { ObservatoryEvent } from "../../src/protocol/events";
import { classifyEvent } from "../../src/query/classify";
import { ReplayCursor } from "../../src/replay/controller";
import { SessionStore } from "../../src/replay/session";
import { LazyPanel, paintLazyState } from "../../src/renderer/lazyPanel";
import { LiveController, type LiveControllerHooks } from "../../src/renderer/liveController";
import { classCounts, eventById, producersInSession, rebuildReplayCursor } from "../../src/renderer/navigation";
import { OverviewCardsGate } from "../../src/renderer/overviewCards";
import { sameCardModel } from "../../src/renderer/producersPanel";
import { RecordingLoader, type RecordingLoaderHooks } from "../../src/renderer/recordingLoader";
import { closeWhenStopped, openWhenStopped, ReplaceSequence } from "../../src/renderer/sessionReplace";
import { TRACKS } from "../../src/renderer/timelineModel";
import { FilteredRows } from "../../src/renderer/virtualWindow";
import { at } from "../helpers";

const synthetic = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../../src/recording/sobs", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../src/recording/sobs")>();
    return {
        ...actual,
        isSyntheticProducer: (...args: Parameters<typeof actual.isSyntheticProducer>) => {
            synthetic.calls += 1;
            return actual.isSyntheticProducer(...args);
        },
    };
});

function liveStore(maxLiveEvents?: number): SessionStore {
    const store = new SessionStore(maxLiveEvents === undefined ? {} : { maxLiveEvents });
    store.reset("live", "test");
    return store;
}

function stream(startMs: number, count: number): ObservatoryEvent[] {
    return Array.from({ length: count }, (_, i) => at(startMs + i, `e.${i % 2 === 0 ? "alpha" : "beta"}`));
}

async function flush(): Promise<void> {
    for (let i = 0; i < 4; i += 1) {
        await Promise.resolve();
    }
}

describe("R-10: a paused cursor keeps its absolute time across a head drop", () => {
    it("re-seeks relative to the new origin", () => {
        const store = liveStore(10);
        store.append(stream(1, 10));
        const first = new ReplayCursor(store.events);
        first.seek(5_000_000);
        const absolute = first.originNs + first.position;
        store.append(stream(11, 6));
        expect(store.droppedByRetention).toBeGreaterThan(0);
        const next = rebuildReplayCursor(first, store.events, false);
        expect(next.originNs).toBeGreaterThan(first.originNs);
        // Clamped to the new start when the instant itself was dropped; never moved along the session.
        expect(next.originNs + next.position).toBe(Math.max(absolute, next.originNs));
        // Old behaviour kept the relative position, which moved the instant by the dropped span.
        expect(next.originNs + first.position).not.toBe(absolute);
    });

    it("keeps a still-retained instant exactly, and lands on the end when following", () => {
        const store = liveStore(10);
        store.append(stream(1, 10));
        const first = new ReplayCursor(store.events);
        first.seek(first.durationNs - 2_000_000);
        const absolute = first.originNs + first.position;
        store.append(stream(11, 3));
        expect(store.droppedByRetention).toBeGreaterThan(0);
        const paused = rebuildReplayCursor(first, store.events, false);
        expect(paused.originNs + paused.position).toBe(absolute);
        const following = rebuildReplayCursor(first, store.events, true);
        expect(following.position).toBe(following.durationNs);
    });
});

describe("LiveController lifecycle", () => {
    function hooks(): LiveControllerHooks {
        return { onAppend: vi.fn(), onBeforeAddProducer: vi.fn(), onEditFill: vi.fn(), onRender: vi.fn(), onQueueRender: vi.fn() };
    }

    function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
        let resolve!: (v: T) => void;
        let reject!: (e: unknown) => void;
        const promise = new Promise<T>((res, rej) => {
            resolve = res;
            reject = rej;
        });
        return { promise, resolve, reject };
    }

    interface Internals {
        manager: unknown;
        inputs: Map<string, unknown>;
        closed: Map<string, unknown>;
        activeConnections: unknown[];
        cardVersions: Map<string, unknown>;
    }

    function controller(listed: { id: string }[] = [{ id: "producer-1" }]) {
        const ctrl = new LiveController(new SessionStore(), hooks());
        const disconnect = deferred<void>();
        const add = deferred<{ id: string }>();
        const manager = {
            list: vi.fn(() => listed),
            disconnectAll: vi.fn(() => disconnect.promise),
            add: vi.fn(() => add.promise),
            remove: vi.fn(async (id: string) => {
                const i = listed.findIndex((c) => c.id === id);
                if (i >= 0) {
                    listed.splice(i, 1);
                }
            }),
        };
        const internals = ctrl as unknown as Internals;
        internals.manager = manager;
        return { ctrl, internals, manager, disconnect, add, listed };
    }

    it("R-11: a producer added while streams stop abandons the pending load", async () => {
        const { ctrl, disconnect } = controller();
        const load = vi.fn();
        const abandoned = vi.fn();
        ctrl.afterLiveStopped(load, abandoned);
        ctrl.addProducer({ url: "http://127.0.0.1:11437" });
        disconnect.resolve();
        await flush();
        expect(load).not.toHaveBeenCalled();
        expect(abandoned).toHaveBeenCalledTimes(1);
    });

    it("runs the load when nothing was connected meanwhile", async () => {
        const { ctrl, disconnect } = controller();
        const load = vi.fn();
        const abandoned = vi.fn();
        ctrl.afterLiveStopped(load, abandoned);
        disconnect.resolve();
        await flush();
        expect(load).toHaveBeenCalledTimes(1);
        expect(abandoned).not.toHaveBeenCalled();
    });

    it("R-11: a connect made before the stop request does not abandon it", async () => {
        const { ctrl, disconnect } = controller();
        ctrl.addProducer({ url: "http://127.0.0.1:11437" });
        const load = vi.fn();
        ctrl.afterLiveStopped(load);
        disconnect.resolve();
        await flush();
        expect(load).toHaveBeenCalledTimes(1);
    });

    it("loads even when disconnectAll rejects (never hangs)", async () => {
        const { ctrl, disconnect } = controller();
        const load = vi.fn();
        ctrl.afterLiveStopped(load);
        disconnect.reject(new Error("stop failed"));
        await flush();
        expect(load).toHaveBeenCalledTimes(1);
    });

    it("R-14: remembered inputs are pruned on remove, reconnect and session replacement", async () => {
        const { ctrl, internals, add, listed } = controller([{ id: "producer-1" }]);
        ctrl.addProducer({ url: "http://127.0.0.1:11437" });
        add.resolve({ id: "producer-1" });
        await flush();
        expect([...internals.inputs.keys()]).toEqual(["producer-1"]);

        await ctrl.removeProducer("producer-1");
        expect(internals.inputs.size).toBe(0);

        // A reconnected closed card drops its old id's input: the new connection has its own id.
        internals.inputs.set("producer-2", { url: "http://127.0.0.1:1", transport: "auto" });
        internals.closed.set("producer-2", { id: "producer-2", url: "http://127.0.0.1:1", label: null });
        ctrl.reconnectProducer("producer-2");
        expect(internals.inputs.has("producer-2")).toBe(false);

        // Removing a closed card.
        internals.inputs.set("producer-3", {});
        internals.closed.set("producer-3", {});
        await ctrl.removeProducer("producer-3");
        expect(internals.inputs.has("producer-3")).toBe(false);

        // closed.clear() in afterLiveStopped.
        listed.length = 0;
        internals.inputs.set("producer-4", {});
        internals.closed.set("producer-4", {});
        ctrl.afterLiveStopped(() => undefined);
        expect(internals.inputs.size).toBe(0);
        expect(internals.closed.size).toBe(0);
    });

    it("R-12: a card's version moves only when its content does, and is pruned with the card", () => {
        const { ctrl, internals } = controller();
        const status = {
            state: "open",
            url: "u",
            transport: "sse",
            loopback: true,
            warning: null,
            attempts: 1,
            reconnects: 0,
            retryInMs: null,
            lastEventId: null,
            resumeRequested: false,
            received: 1,
            appended: 1,
            dropped: 0,
            rejected: 0,
            buffered: 0,
            bufferCapacity: 10,
            batches: 0,
            lastError: null,
        };
        const conn = (received: number): ProducerConnection =>
            ({
                id: "producer-1",
                url: "http://127.0.0.1:1",
                label: null,
                hasToken: false,
                streamUrl: null,
                discovery: null,
                health: null,
                identity: null,
                status: { ...status, received },
            }) as unknown as ProducerConnection;
        internals.activeConnections = [conn(1)];
        const v1 = ctrl.producerCardModels()[0]!.cardVersion!;
        internals.activeConnections = [conn(1)];
        expect(ctrl.producerCardModels()[0]!.cardVersion).toBe(v1);
        internals.activeConnections = [conn(2)];
        const changed = ctrl.producerCardModels()[0]!;
        expect(changed.cardVersion).toBeGreaterThan(v1);
        expect(sameCardModel(changed, { ...changed, cardVersion: 99 })).toBe(true);
        expect(sameCardModel(changed, { ...changed, state: "failed" })).toBe(false);
        internals.activeConnections = [];
        ctrl.producerCardModels();
        expect(internals.cardVersions.size).toBe(0);
    });
});

describe("RecordingLoader open ordering (R-11)", () => {
    beforeEach(() => {
        vi.stubGlobal("document", { getElementById: () => null });
    });
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    function makeLoader() {
        const pending: (() => void)[] = [];
        const hooks: RecordingLoaderHooks = {
            // The app calls `started` once the discard prompt let the open proceed.
            afterLiveStopped: (load, _declined, started) => {
                started?.();
                pending.push(load);
            },
            onLoaded: vi.fn(),
            onNotice: vi.fn(),
            onRender: vi.fn(),
        };
        return { loader: new RecordingLoader(hooks), pending, hooks };
    }

    it("an older open that finishes stopping after a newer one does not replace it", () => {
        const { loader, pending, hooks } = makeLoader();
        loader.openTextAfterLive("", "file", "older.sobs");
        loader.openTextAfterLive("", "file", "newer.sobs");
        pending[1]!();
        pending[0]!();
        expect(hooks.onLoaded).toHaveBeenCalledTimes(1);
        expect((hooks.onLoaded as ReturnType<typeof vi.fn>).mock.calls[0]![2]).toBe("newer.sobs");
    });

    it("a connect (supersede) while the open waits drops the open and cancels its stream", async () => {
        const { loader, pending } = makeLoader();
        let cancelled = false;
        const source = new ReadableStream<Uint8Array>({
            cancel() {
                cancelled = true;
            },
        });
        loader.openStreamAfterLive(source, "big.sobs");
        loader.supersede();
        pending[0]!();
        await flush();
        expect(cancelled).toBe(true);
        expect(loader.loading).toBeNull();
    });
});

describe("RecordingLoader: a cancelled prompt does not supersede an earlier open", () => {
    beforeEach(() => {
        vi.stubGlobal("document", { getElementById: () => null });
    });
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("the second open never proceeded (Cancel), so the first still loads", () => {
        const pending: { load: () => void; declined: (() => void) | undefined; started: (() => void) | undefined }[] = [];
        const hooks: RecordingLoaderHooks = {
            afterLiveStopped: (load, declined, started) => void pending.push({ load, declined, started }),
            onLoaded: vi.fn(),
            onNotice: vi.fn(),
            onRender: vi.fn(),
        };
        const loader = new RecordingLoader(hooks);
        loader.openTextAfterLive("", "file", "first.sobs");
        loader.openTextAfterLive("", "file", "second.sobs");
        pending[0]!.started?.(); // the first proceeds and waits for its streams
        pending[1]!.declined?.(); // the second's prompt is cancelled: neither started nor loaded
        pending[0]!.load();
        expect(hooks.onLoaded).toHaveBeenCalledTimes(1);
        expect((hooks.onLoaded as ReturnType<typeof vi.fn>).mock.calls[0]![2]).toBe("first.sobs");
    });
});

describe("R-11: close, open and connect settle in order (sessionReplace)", () => {
    function setup() {
        const ctrl = new LiveController(new SessionStore(), {
            onAppend: vi.fn(),
            onBeforeAddProducer: vi.fn(),
            onEditFill: vi.fn(),
            onRender: vi.fn(),
            onQueueRender: vi.fn(),
        });
        let release!: () => void;
        const stopping = new Promise<void>((resolve) => {
            release = resolve;
        });
        const listed = [{ id: "producer-1" }];
        (ctrl as unknown as { manager: unknown }).manager = {
            list: () => listed,
            disconnectAll: () => stopping,
            add: () => new Promise(() => undefined),
        };
        const seq = new ReplaceSequence();
        const events: string[] = [];
        return { ctrl, seq, events, release };
    }

    it("Close, then Open (both still stopping): the close reset never wipes the new recording", async () => {
        const { ctrl, seq, events, release } = setup();
        closeWhenStopped(ctrl, seq, { resetToStart: () => events.push("reset"), resetKeepLive: () => events.push("keep-live") });
        openWhenStopped(ctrl, seq, () => events.push("load"), { abandonedNotice: () => events.push("notice") });
        release();
        await flush();
        expect(events).toEqual(["load"]);
    });

    it("Open, then Close (both still stopping): only the close applies", async () => {
        const { ctrl, seq, events, release } = setup();
        // The loader own sequence drops the superseded open (loader.supersede in closeSession); here only the close side is observed.
        openWhenStopped(ctrl, seq, () => events.push("load"), { abandonedNotice: () => events.push("notice") });
        closeWhenStopped(ctrl, seq, { resetToStart: () => events.push("reset"), resetKeepLive: () => events.push("keep-live") });
        release();
        await flush();
        expect(events.filter((e) => e !== "load")).toEqual(["reset"]);
    });

    it("Close, then Connect while stopping: the old events are discarded and the session stays live", async () => {
        const { ctrl, seq, events, release } = setup();
        closeWhenStopped(ctrl, seq, { resetToStart: () => events.push("reset"), resetKeepLive: () => events.push("keep-live") });
        ctrl.addProducer({ url: "http://127.0.0.1:11437" });
        release();
        await flush();
        expect(events).toEqual(["keep-live"]);
    });

    it("the notice for an abandoned open shows only when it is the newest replacement", async () => {
        const { ctrl, seq, events, release } = setup();
        openWhenStopped(ctrl, seq, () => events.push("load-1"), { abandonedNotice: () => events.push("notice-1"), declined: () => events.push("declined-1") });
        openWhenStopped(ctrl, seq, () => events.push("load-2"), { abandonedNotice: () => events.push("notice-2"), declined: () => events.push("declined-2") });
        ctrl.addProducer({ url: "http://127.0.0.1:11437" });
        release();
        await flush();
        expect(events).toEqual(["declined-1", "declined-2", "notice-2"]);
    });
});

describe("paintLazyState (R-13 DOM)", () => {
    class FakeEl {
        children: (FakeEl | string)[] = [];
        attrs = new Map<string, string>();
        listeners = new Map<string, () => void>();
        className = "";
        textContent = "";
        constructor(readonly tag: string) {}
        setAttribute(k: string, v: string): void {
            this.attrs.set(k, v);
        }
        append(...nodes: (FakeEl | string)[]): void {
            this.children.push(...nodes);
        }
        replaceChildren(...nodes: (FakeEl | string)[]): void {
            this.children = nodes;
        }
        addEventListener(type: string, fn: () => void): void {
            this.listeners.set(type, fn);
        }
    }
    const texts = { loading: "Loading X…", failed: "X failed to load" };
    const retryButton = (c: FakeEl): FakeEl | undefined => c.children.find((n): n is FakeEl => typeof n !== "string" && n.attrs.get("data-testid") === "lazy-retry");
    const paragraph = (c: FakeEl): string => (c.children[0] as FakeEl).textContent;

    beforeEach(() => {
        vi.stubGlobal("document", { createElement: (tag: string) => new FakeEl(tag) });
    });
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("shows loading, then failure with Retry, then loading again, then the ready value", async () => {
        let attempts = 0;
        let finish!: (v: string) => void;
        const lazy = new LazyPanel<string>(
            () => {
                attempts += 1;
                if (attempts === 1) {
                    return Promise.reject(new Error("chunk 404"));
                }
                return new Promise<string>((resolve) => {
                    finish = resolve;
                });
            },
            () => undefined,
        );
        const container = new FakeEl("div");
        const el = container as unknown as HTMLElement;
        const rerender = vi.fn();
        let painted = paintLazyState(el, lazy, texts, "", rerender);
        expect(paragraph(container)).toBe("Loading X…");
        expect(retryButton(container)).toBeUndefined();
        await flush();
        painted = paintLazyState(el, lazy, texts, painted, rerender);
        expect(paragraph(container)).toBe("X failed to load: chunk 404");
        const retry = retryButton(container)!;
        expect(retry).toBeDefined();
        // Steady failure: repainting every frame neither re-imports nor rebuilds the DOM.
        const frozen = container.children;
        for (let i = 0; i < 5; i += 1) {
            painted = paintLazyState(el, lazy, texts, painted, rerender);
        }
        expect(attempts).toBe(1);
        expect(container.children).toBe(frozen);
        retry.listeners.get("click")!();
        expect(attempts).toBe(2);
        expect(rerender).toHaveBeenCalledTimes(1);
        painted = paintLazyState(el, lazy, texts, painted, rerender);
        expect(paragraph(container)).toBe("Loading X…");
        expect(retryButton(container)).toBeUndefined();
        finish("panel");
        await flush();
        expect(lazy.status).toBe("ready");
        expect(lazy.value).toBe("panel");
        expect(painted).toBe("loading");
    });
});

describe("R-13: lazy panel import failure", () => {
    it("does not retry on its own, and retries when asked", async () => {
        let attempts = 0;
        const settled = vi.fn();
        const lazy = new LazyPanel<string>(() => {
            attempts += 1;
            return attempts === 1 ? Promise.reject(new Error("chunk 404")) : Promise.resolve("panel");
        }, settled);
        lazy.request();
        expect(lazy.status).toBe("loading");
        await flush();
        expect(lazy.status).toBe("failed");
        expect(lazy.error).toBe("chunk 404");
        for (let frame = 0; frame < 10; frame += 1) {
            lazy.request();
        }
        expect(attempts).toBe(1);
        lazy.retry();
        await flush();
        expect(attempts).toBe(2);
        expect(lazy.status).toBe("ready");
        expect(lazy.value).toBe("panel");
        expect(settled).toHaveBeenCalledTimes(2);
        lazy.retry();
        expect(attempts).toBe(2);
    });

    it("treats a synchronous throw as a failure", async () => {
        const lazy = new LazyPanel<string>(
            () => {
                throw new Error("boom");
            },
            () => undefined,
        );
        lazy.request();
        await flush();
        expect(lazy.status).toBe("failed");
        expect(lazy.error).toBe("boom");
    });
});

describe("R-1 residual: incremental session indexes", () => {
    beforeEach(() => {
        synthetic.calls = 0;
    });

    it("producersInSession tallies only the appended events", () => {
        const store = liveStore();
        store.append(stream(1, 500));
        const before = producersInSession(store.events);
        expect(before).toHaveLength(1);
        expect(before[0]!.events).toBe(500);
        expect(producersInSession(store.events)).toBe(before);
        store.append([at(600, "x.alpha", { producer: { name: "other", version: "1", node_id: "n2", role: "inference" } })]);
        synthetic.calls = 0;
        const after = producersInSession(store.events);
        expect(synthetic.calls).toBe(1);
        expect(after.map((p) => [p.name, p.events])).toEqual([
            ["other", 1],
            ["test-producer", 500],
        ]);
        // The earlier result is a snapshot, not mutated by the extension.
        expect(before[0]!.events).toBe(500);
    });

    it("producersInSession rebuilds after a retention drop", () => {
        const store = liveStore(5);
        store.append(stream(1, 5));
        producersInSession(store.events);
        store.append(stream(6, 5));
        expect(store.droppedByRetention).toBeGreaterThan(0);
        expect(producersInSession(store.events)[0]!.events).toBe(store.events.length);
    });

    it("classCounts follows appends and drops", () => {
        const store = liveStore(50);
        const naive = (events: readonly ObservatoryEvent[]) => {
            const counts = new Array<number>(TRACKS.length).fill(0);
            for (const e of events) {
                const i = TRACKS.indexOf(classifyEvent(e));
                counts[i] = (counts[i] ?? 0) + 1;
            }
            return counts;
        };
        for (let ms = 1; ms < 140; ms += 7) {
            store.append([...stream(ms, 3), at(ms + 3, "error.raised"), at(ms + 4, "request.started")]);
            expect(classCounts(store.events)).toEqual(naive(store.events));
        }
        expect(store.droppedByRetention).toBeGreaterThan(0);
    });

    it("eventById finds the event through the shared position map", () => {
        const store = liveStore();
        store.append(stream(1, 50));
        expect(eventById(store.events, "evt_e.alpha_11")?.mono_ns).toBe(11_000_000);
        expect(eventById(store.events, "nope")).toBeUndefined();
        store.append(stream(51, 5));
        expect(eventById(store.events, "evt_e.beta_52")?.mono_ns).toBe(52_000_000);
    });
});

describe("live flushes: several appends between reads (in-place appends in the store)", () => {
    beforeEach(() => {
        synthetic.calls = 0;
    });

    it("FilteredRows keeps extending when the second and third batches land before the next render", () => {
        const store = liveStore();
        store.append(stream(1, 200));
        const rows = new FilteredRows();
        rows.update(store.events, { cls: "all", text: "alpha" });
        let ms = 201;
        for (let render = 0; render < 10; render += 1) {
            store.append(stream(ms, 3));
            store.append(stream(ms + 3, 3));
            store.append(stream(ms + 6, 3));
            ms += 9;
            const count = rows.update(store.events, { cls: "all", text: "alpha" });
            expect(count).toBe(store.events.filter((e) => e.event_type.includes("alpha")).length);
        }
        expect(rows.recomputes).toBe(1);
        expect(rows.extensions).toBe(10);
    });

    it("producersInSession scans only the new events across unread appends", () => {
        const store = liveStore();
        store.append(stream(1, 500));
        producersInSession(store.events);
        for (let render = 0; render < 5; render += 1) {
            store.append(stream(600 + render * 10, 3));
            store.append(stream(603 + render * 10, 3));
            store.append(stream(606 + render * 10, 3));
            synthetic.calls = 0;
            const out = producersInSession(store.events);
            expect(synthetic.calls).toBe(9);
            expect(out[0]!.events).toBe(store.events.length);
        }
    });

    it("classCounts stays right across unread appends", () => {
        const store = liveStore();
        store.append(stream(1, 50));
        classCounts(store.events);
        for (let render = 0; render < 5; render += 1) {
            store.append([at(100 + render * 10, "error.raised")]);
            store.append([at(101 + render * 10, "request.started")]);
            store.append(stream(102 + render * 10, 3));
            const counts = classCounts(store.events);
            const want = new Array<number>(TRACKS.length).fill(0);
            for (const e of store.events) {
                const i = TRACKS.indexOf(classifyEvent(e));
                want[i] = (want[i] ?? 0) + 1;
            }
            expect(counts).toEqual(want);
        }
    });
});

describe("R-3: overview cards stamp gate", () => {
    it("draws once per distinct (metrics, events, visibleCount, nodes, store counters)", () => {
        const draw = vi.fn();
        const gate = new OverviewCardsGate(draw);
        const store = { rejectedCount: 0, droppedByRetention: 0, source: "live" as const };
        const m1 = {} as never;
        const events: ObservatoryEvent[] = [];
        expect(gate.render(m1, events, 3, store)).toBe(true);
        expect(gate.render(m1, events, 3, store)).toBe(false);
        expect(draw).toHaveBeenCalledTimes(1);
        expect(gate.render(m1, events, 4, store)).toBe(true);
        expect(gate.render({} as never, events, 4, store)).toBe(true);
        expect(gate.render({} as never, events, 4, { ...store, rejectedCount: 1 })).toBe(true);
        const nodes: never[] = [];
        const m = {} as never;
        expect(gate.render(m, events, 4, store, nodes)).toBe(true);
        expect(gate.render(m, events, 4, store, nodes)).toBe(false);
        expect(gate.render(m, events, 4, store, [] as never[])).toBe(false);
        expect(gate.render(m, events, 4, store, [{} as never])).toBe(true);
        gate.invalidate();
        expect(gate.render(m, events, 4, store, nodes)).toBe(true);
        expect(gate.renders).toBe(draw.mock.calls.length);
    });
});

describe("R-6: FilteredRows extends on a pure append", () => {
    const naive = (events: readonly ObservatoryEvent[], text: string) =>
        events.flatMap((e, i) => (`${e.event_type} ${e.event_id}`.toLowerCase().includes(text) ? [i] : []));

    it("tests only appended events and matches a full refilter", () => {
        const store = liveStore();
        store.append(stream(1, 200));
        const rows = new FilteredRows();
        rows.update(store.events, { cls: "all", text: "alpha" });
        expect(rows.recomputes).toBe(1);
        for (let ms = 201; ms < 260; ms += 3) {
            store.append(stream(ms, 3));
            const count = rows.update(store.events, { cls: "all", text: "alpha" });
            const want = naive(store.events, "alpha");
            expect(count).toBe(want.length);
            expect(rows.positionOf(count - 1)).toBe(want[want.length - 1]);
            expect(rows.positionOf(0)).toBe(want[0]);
        }
        expect(rows.recomputes).toBe(1);
        expect(rows.extensions).toBeGreaterThan(10);
    });

    it("recomputes when the history was not a pure append (retention drop)", () => {
        const store = liveStore(20);
        store.append(stream(1, 20));
        const rows = new FilteredRows();
        rows.update(store.events, { cls: "all", text: "alpha" });
        store.append(stream(21, 20));
        expect(store.droppedByRetention).toBeGreaterThan(0);
        const count = rows.update(store.events, { cls: "all", text: "alpha" });
        expect(rows.recomputes).toBe(2);
        expect(count).toBe(naive(store.events, "alpha").length);
    });

    it("an unfiltered view just follows the longer array", () => {
        const store = liveStore();
        store.append(stream(1, 10));
        const rows = new FilteredRows();
        rows.update(store.events, { cls: "all", text: "" });
        store.append(stream(11, 5));
        expect(rows.update(store.events, { cls: "all", text: "" })).toBe(15);
        expect(rows.positionOf(14)).toBe(14);
    });
});
