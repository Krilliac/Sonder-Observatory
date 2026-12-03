import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { at } from "../helpers";

const tauri = vi.hoisted(() => ({
    desktop: true,
    calls: [] as string[],
}));

vi.mock("@tauri-apps/api/core", () => ({
    isTauri: () => tauri.desktop,
    invoke: vi.fn(async (cmd: string) => {
        tauri.calls.push(cmd);
        return null;
    }),
}));

const appMod = await import("../../src/renderer/app");

function stubElement() {
    return {
        className: "",
        textContent: "",
        style: {},
        setAttribute() {},
        append() {},
        replaceChildren() {},
        addEventListener() {},
    };
}

describe("exit protection for unsaved live sessions", () => {
    const originalDocument = globalThis.document;

    beforeEach(() => {
        tauri.desktop = true;
        tauri.calls = [];
        (globalThis as { document: unknown }).document = {
            createElement: () => stubElement(),
            createElementNS: () => stubElement(),
        };
    });

    afterEach(() => {
        (globalThis as { document: unknown }).document = originalDocument;
    });

    it("handleBeforeUnload prevents unload only when unsaved live events exist", () => {
        const makeEv = () => {
            const ev = { preventDefault: vi.fn(), returnValue: undefined as unknown };
            return ev;
        };

        const clean = makeEv();
        appMod.handleBeforeUnload(clean as unknown as BeforeUnloadEvent, { hasUnsavedLiveSession: () => false });
        expect(clean.preventDefault).not.toHaveBeenCalled();
        expect(clean.returnValue).toBeUndefined();

        const dirty = makeEv();
        appMod.handleBeforeUnload(dirty as unknown as BeforeUnloadEvent, { hasUnsavedLiveSession: () => true });
        expect(dirty.preventDefault).toHaveBeenCalledTimes(1);
        expect(dirty.returnValue).toBe("");
    });

    it("ObservatoryApp exposes unsavedLiveCount and hasUnsavedLiveSession without dead requestExit", () => {
        const app = new appMod.ObservatoryApp({} as HTMLElement, [], { storage: null });
        const internals = app as unknown as {
            store: { reset(s: string, l: string): void; append(e: unknown[]): void };
            saveMark: { ingested: number } | null;
        };

        expect("requestExit" in app).toBe(false);
        expect(app.unsavedLiveCount()).toBe(0);
        expect(app.hasUnsavedLiveSession()).toBe(false);

        // Non-live session: never unsaved.
        internals.store.reset("file", "saved.sobs");
        internals.store.append([at(1, "session.started")]);
        expect(app.unsavedLiveCount()).toBe(0);
        expect(app.hasUnsavedLiveSession()).toBe(false);

        // Live session with ingested events: unsaved until saveMark catches up.
        internals.store.reset("live", "http://127.0.0.1:11437");
        internals.store.append([at(1, "session.started"), at(2, "request.started")]);
        expect(app.unsavedLiveCount()).toBe(2);
        expect(app.hasUnsavedLiveSession()).toBe(true);

        internals.saveMark = { ingested: 2 };
        expect(app.unsavedLiveCount()).toBe(0);
        expect(app.hasUnsavedLiveSession()).toBe(false);

        // New event after save makes the session unsaved again.
        internals.store.append([at(3, "request.completed")]);
        expect(app.unsavedLiveCount()).toBe(1);
        expect(app.hasUnsavedLiveSession()).toBe(true);
    });

    it("docs/ARCHITECTURE.md restricts local plain http/ws loopback docs to 127.0.0.1, localhost, and [::1]", () => {
        const arch = readFileSync(resolve(process.cwd(), "docs/ARCHITECTURE.md"), "utf8");
        expect(arch).not.toContain("127.0.0.0/8");
        expect(arch).toContain("127.0.0.1");
        expect(arch).toContain("localhost");
        expect(arch).toContain("[::1]");
    });
});
