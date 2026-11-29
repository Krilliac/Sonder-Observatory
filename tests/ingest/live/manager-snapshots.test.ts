/**
 * LiveConnectionManager snapshot sharing and listener isolation, with a fetch
 * that always fails so connections settle in "failed" without any network.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { LiveConnectionManager, type ProducerConnection } from "../../../src/ingest/live/manager";
import { SessionStore } from "../../../src/replay/session";

const managers: LiveConnectionManager[] = [];

afterEach(async () => {
    await Promise.all(managers.splice(0).map((m) => m.disconnectAll()));
});

function manager(): LiveConnectionManager {
    const m = new LiveConnectionManager(new SessionStore(), {
        fetch: () => Promise.reject(new Error("offline")),
    });
    managers.push(m);
    return m;
}

describe("LiveConnectionManager snapshots", () => {
    it("reuses the frozen snapshot of an unchanged connection and re-clones only the changed one", async () => {
        const m = manager();
        const a = await m.add({ url: "http://127.0.0.1:11437", label: "a" });
        const first = m.list()[0]!;
        expect(m.list()[0]).toBe(first);
        expect(a).toBe(first);
        const b = await m.add({ url: "http://127.0.0.1:11435", label: "b" });
        const after = m.list();
        expect(after).toHaveLength(2);
        expect(after[0]).toBe(first);
        expect(after[1]).toBe(b);
        expect(after[1]).not.toBe(first);
    });

    it("hands out immutable snapshots that callers cannot use to alter internal state", async () => {
        const m = manager();
        await m.add({ url: "http://127.0.0.1:11437" });
        const snap = m.list()[0]! as { -readonly [K in keyof ProducerConnection]: ProducerConnection[K] };
        expect(() => {
            snap.label = "mutated";
        }).toThrow(TypeError);
        expect(() => {
            snap.status.received = 99;
        }).toThrow(TypeError);
        expect(m.list()[0]!.label).toBeNull();
    });

    it("gives a changed connection a new snapshot and leaves the older one untouched", async () => {
        const m = manager();
        const conn = await m.add({ url: "http://127.0.0.1:11437" });
        const before = m.list()[0]!;
        const seen: (readonly ProducerConnection[])[] = [];
        m.subscribe((c) => seen.push(c));
        await m.add({ url: "http://127.0.0.1:11435" });
        expect(seen.length).toBeGreaterThan(1);
        expect(seen[seen.length - 1]![0]).toBe(before);
        expect(before.id).toBe(conn.id);

        const entry = (m as unknown as { entries: Map<string, { connection: { label: string | null } }> }).entries.get(conn.id)!;
        entry.connection.label = "renamed";
        const changed = m.list()[0]!;
        expect(changed).not.toBe(before);
        expect(changed.label).toBe("renamed");
        expect(before.label).toBeNull();
        expect(m.list()[0]).toBe(changed);
    });

    it("reuses the frozen health and node children when only the status changes", async () => {
        const m = manager();
        const conn = await m.add({ url: "http://127.0.0.1:11437" });
        type Mutable = {
            connection: {
                health: unknown;
                node: unknown;
                status: { received: number };
            };
        };
        const entry = (m as unknown as { entries: Map<string, Mutable> }).entries.get(conn.id)!;
        entry.connection.health = { backends: [], models: [], telemetryLevel: "basic" };
        entry.connection.node = {
            gpus: [{ name: "RX 9060 XT" }],
            gpuPool: { recommendedDevices: ["Vulkan0"] },
            capabilities: {},
            backends: [],
            models: [],
        };
        const first = m.list()[0]!;
        expect(first.health).not.toBeNull();
        expect(first.node).not.toBeNull();

        entry.connection.status = { ...entry.connection.status, received: entry.connection.status.received + 1 };
        const second = m.list()[0]!;
        expect(second).not.toBe(first);
        expect(second.status.received).toBe(first.status.received + 1);
        expect(second.status).not.toBe(first.status);
        expect(second.health).toBe(first.health);
        expect(second.node).toBe(first.node);
        expect(Object.isFrozen(second.health)).toBe(true);
        expect(Object.isFrozen(second.node)).toBe(true);

        entry.connection.health = { backends: [], models: [], telemetryLevel: "basic" };
        const third = m.list()[0]!;
        expect(third.health).not.toBe(second.health);
        expect(third.node).toBe(second.node);
    });

    it("keeps notifying the other listeners when one throws, and logs the error", async () => {
        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
        try {
            await listenerIsolation();
            expect(errorSpy).toHaveBeenCalled();
            expect(String(errorSpy.mock.calls[0]![0])).toContain("LiveConnectionManager");
            expect(errorSpy.mock.calls[0]![1]).toBeInstanceOf(Error);
        } finally {
            errorSpy.mockRestore();
        }
    });

    async function listenerIsolation(): Promise<void> {
        const m = manager();
        const calls: string[] = [];
        m.subscribe(() => {
            throw new Error("bad listener");
        });
        m.subscribe((c) => calls.push(`second:${c.length}`));
        m.subscribe((c) => calls.push(`third:${c.length}`));
        expect(calls).toEqual(["second:0", "third:0"]);
        await m.add({ url: "http://127.0.0.1:11437" });
        expect(calls).toContain("second:1");
        expect(calls).toContain("third:1");
        await m.remove("producer-1");
        expect(calls.slice(-2)).toEqual(["second:0", "third:0"]);
    }
});
