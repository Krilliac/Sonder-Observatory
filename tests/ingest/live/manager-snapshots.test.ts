/**
 * LiveConnectionManager snapshot sharing and listener isolation, with a fetch
 * that always fails so connections settle in "failed" without any network.
 */
import { afterEach, describe, expect, it } from "vitest";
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
    });

    it("keeps notifying the other listeners when one throws", async () => {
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
    });
});
