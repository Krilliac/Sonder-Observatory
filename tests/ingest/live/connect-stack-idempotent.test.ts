/**
 * cx-obs-015: Idempotent Connect stack and duplicate-endpoint deduplication in LiveConnectionManager.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LiveConnectionManager } from "../../../src/ingest/live/manager";
import type { ProducerDiscovery } from "../../../src/protocol/discovery";
import { SessionStore } from "../../../src/replay/session";
import { ConnectionPanel, FULL_STACK_ENDPOINTS } from "../../../src/renderer/connectionPanel";

class FakeNode {
    parentNode: FakeElement | null = null;
    private text = "";

    get textContent(): string {
        return this.text;
    }

    set textContent(value: string) {
        this.text = value;
    }

    remove(): void {
        if (!this.parentNode) {
            return;
        }
        const idx = this.parentNode.childNodes.indexOf(this);
        if (idx >= 0) {
            this.parentNode.childNodes.splice(idx, 1);
        }
        this.parentNode = null;
    }
}

class FakeText extends FakeNode {
    constructor(data: string) {
        super();
        this.textContent = data;
    }
}

class FakeElement extends FakeNode {
    readonly tagName: string;
    readonly childNodes: FakeNode[] = [];
    readonly attrs = new Map<string, string>();
    readonly listeners = new Map<string, ((ev: { preventDefault(): void }) => void)[]>();
    readonly dataset: Record<string, string | undefined>;
    hidden = false;
    disabled = false;
    value = "";

    constructor(tagName: string) {
        super();
        this.tagName = tagName.toUpperCase();
        this.dataset = new Proxy<Record<string, string | undefined>>(
            {},
            {
                get: (_t, prop) => (typeof prop === "string" ? this.attrs.get(`data-${prop}`) : undefined),
                set: (_t, prop, val) => {
                    if (typeof prop === "string") {
                        this.setAttribute(`data-${prop}`, String(val));
                    }
                    return true;
                },
                deleteProperty: (_t, prop) => {
                    if (typeof prop === "string") {
                        this.removeAttribute(`data-${prop}`);
                    }
                    return true;
                },
            },
        );
    }

    get id(): string {
        return this.attrs.get("id") ?? "";
    }

    get children(): FakeElement[] {
        return this.childNodes.filter((n): n is FakeElement => n instanceof FakeElement);
    }

    override get textContent(): string {
        if (this.childNodes.length === 0) {
            return super.textContent;
        }
        return this.childNodes.map((n) => n.textContent).join("");
    }

    override set textContent(value: string) {
        this.childNodes.length = 0;
        super.textContent = value;
    }

    setAttribute(name: string, value: string): void {
        if (name === "hidden") {
            this.hidden = true;
        }
        if (name === "disabled") {
            this.disabled = true;
        }
        if (name === "value") {
            this.value = value;
        }
        this.attrs.set(name, value);
    }

    getAttribute(name: string): string | null {
        return this.attrs.get(name) ?? null;
    }

    removeAttribute(name: string): void {
        if (name === "hidden") {
            this.hidden = false;
        }
        if (name === "disabled") {
            this.disabled = false;
        }
        this.attrs.delete(name);
    }

    append(...nodes: (FakeNode | string)[]): void {
        for (const item of nodes) {
            const node = typeof item === "string" ? new FakeText(item) : item;
            node.remove();
            node.parentNode = this;
            this.childNodes.push(node);
        }
    }

    replaceChildren(...nodes: (FakeNode | string)[]): void {
        for (const existing of [...this.childNodes]) {
            existing.parentNode = null;
        }
        this.childNodes.length = 0;
        this.append(...nodes);
    }

    addEventListener(type: string, fn: (ev: { preventDefault(): void }) => void): void {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
    }

    click(): void {
        if (this.disabled) {
            return;
        }
        for (const fn of this.listeners.get("click") ?? []) {
            fn({ preventDefault() {} });
        }
    }

    focus(): void {
        // no-op
    }

    find(pred: (el: FakeElement) => boolean): FakeElement | null {
        if (pred(this)) {
            return this;
        }
        for (const child of this.children) {
            const found = child.find(pred);
            if (found) {
                return found;
            }
        }
        return null;
    }
}

function discoveryDoc(instance: string): ProducerDiscovery {
    return {
        schema: "sonder.telemetry.producer/1",
        producer: { name: "sonder-inference", version: "1.0.0", node_id: "host", instance_id: instance, role: "inference", synthetic: true },
        event_schema: "sonder.observatory.event/1",
        streams: [
            { transport: "sse", url: "/events/sse" },
            { transport: "ndjson", url: "/events/ndjson" },
        ],
        resume: { header: "Last-Event-ID", query: "last_event_id", retained_events: 0, oldest_sequence: 0, next_sequence: 0 },
        auth: { required: false, schemes: ["bearer"] },
        clock: { mono_ns: "host-monotonic" },
    };
}

function openStream(signal: AbortSignal | undefined): Response {
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            signal?.addEventListener("abort", () => {
                try {
                    controller.error(new DOMException("aborted", "AbortError"));
                } catch {
                    // closed
                }
            });
        },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function makeStackFetch() {
    let discoveryCalls = 0;
    const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
        if (input.endsWith("/.well-known/sonder-telemetry")) {
            discoveryCalls += 1;
            const port = new URL(input).port;
            return Response.json(discoveryDoc(`inst-${port}`));
        }
        if (input.endsWith("/events/sse") || input.endsWith("/events/ndjson")) {
            return openStream(init?.signal ?? undefined);
        }
        return new Response("not found", { status: 404 });
    };
    return { fetch, getDiscoveryCalls: () => discoveryCalls };
}

const managers: LiveConnectionManager[] = [];

function createManager(fetch: ReturnType<typeof makeStackFetch>["fetch"]): LiveConnectionManager {
    const m = new LiveConnectionManager(new SessionStore(), { fetch });
    managers.push(m);
    return m;
}

describe("cx-obs-015: idempotent Connect stack and manager.add deduplication", () => {
    const prevDocument = (globalThis as { document?: unknown }).document;

    beforeEach(() => {
        (globalThis as { document?: unknown }).document = {
            createElement: (tag: string) => new FakeElement(tag),
        };
    });

    afterEach(async () => {
        await Promise.all(managers.splice(0).map((m) => m.disconnectAll()));
        if (prevDocument === undefined) {
            delete (globalThis as { document?: unknown }).document;
        } else {
            (globalThis as { document?: unknown }).document = prevDocument;
        }
    });

    it("returns the existing non-removed connection when normalized URL and transport match", async () => {
        const { fetch, getDiscoveryCalls } = makeStackFetch();
        const m = createManager(fetch);

        const [first, second] = await Promise.all([
            m.add({ url: "http://127.0.0.1:11437" }),
            m.add({ url: "http://127.0.0.1:11437/" }),
        ]);
        expect(second.id).toBe(first.id);
        expect(m.list()).toHaveLength(1);
        expect(getDiscoveryCalls()).toBe(1);

        // Same URL with a different explicit transport creates a distinct connection.
        const ndjson = await m.add({ url: "http://127.0.0.1:11437", transport: "ndjson" });
        expect(ndjson.id).not.toBe(first.id);
        expect(m.list()).toHaveLength(2);

        // Removing the first connection allows adding it again.
        await m.remove(first.id);
        const readded = await m.add({ url: "http://127.0.0.1:11437" });
        expect(readded.id).not.toBe(first.id);
        expect(m.list()).toHaveLength(2);
    });

    it("leaves 3 connections after double-clicking Connect stack", async () => {
        const { fetch } = makeStackFetch();
        const m = createManager(fetch);
        const pending: Promise<unknown>[] = [];
        const cp = new ConnectionPanel(null, {
            onConnect: (input) => {
                pending.push(m.add(input));
            },
        });
        const root = cp.element as unknown as FakeElement;
        const stackBtn = root.find((el) => el.id === "connect-stack-btn")!;

        // Double click synchronously before discovery completes.
        stackBtn.click();
        stackBtn.click();
        await Promise.all(pending);

        expect(m.list()).toHaveLength(FULL_STACK_ENDPOINTS.length);
        expect(m.list().map((c) => c.url)).toEqual([...FULL_STACK_ENDPOINTS]);
    });

    it("skips already-connected stack endpoints and disables/relabels the button when all three are connected", () => {
        const connected: string[] = [];
        let activeUrls: string[] = ["http://127.0.0.1:5174/"];
        const cp = new ConnectionPanel(null, {
            onConnect: (input) => {
                connected.push(input.url);
                activeUrls = [...activeUrls, input.url];
            },
            getConnectedUrls: () => activeUrls,
        });
        const root = cp.element as unknown as FakeElement;
        const stackBtn = root.find((el) => el.id === "connect-stack-btn")!;

        expect(stackBtn.disabled).toBe(false);
        expect(stackBtn.textContent).toBe("Connect stack");

        // Clicking connects only the two missing endpoints and then disables/relabels the button.
        stackBtn.click();
        expect(connected).toEqual(["http://127.0.0.1:11437", "http://127.0.0.1:5175"]);
        expect(stackBtn.disabled).toBe(true);
        expect(stackBtn.textContent).not.toBe("Connect stack");

        // Another click while all three are connected does nothing.
        stackBtn.click();
        expect(connected).toHaveLength(2);

        // Removing one endpoint via setConnectedUrls re-enables the button and restores its label.
        activeUrls = ["http://127.0.0.1:5174", "http://127.0.0.1:11437"];
        cp.setConnectedUrls(activeUrls);
        expect(stackBtn.disabled).toBe(false);
        expect(stackBtn.textContent).toBe("Connect stack");
    });
});
