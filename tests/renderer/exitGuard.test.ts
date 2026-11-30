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
const desktopMod = await import("../../src/integrations/desktop");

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

    it("ObservatoryApp exposes unsavedLiveCount, hasUnsavedLiveSession, and requestExit", () => {
        const app = new appMod.ObservatoryApp({} as HTMLElement, [], { storage: null });
        const internals = app as unknown as {
            store: { reset(s: string, l: string): void; append(e: unknown[]): void };
            saveMark: { ingested: number } | null;
        };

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

        // Proceeding when nothing is unsaved runs immediately without prompting.
        const proceed = vi.fn();
        app.requestExit(proceed);
        expect(proceed).toHaveBeenCalledTimes(1);

        // New event after save makes the session unsaved again.
        internals.store.append([at(3, "request.completed")]);
        expect(app.unsavedLiveCount()).toBe(1);
        expect(app.hasUnsavedLiveSession()).toBe(true);
    });

    it("bindDesktopCloseGuard runs requestExit on desktop close event and invokes allow_window_close only on proceed", async () => {
        const listeners: Record<string, (() => void)[]> = {};
        const target = {
            addEventListener: (type: string, fn: () => void) => {
                (listeners[type] ??= []).push(fn);
            },
            removeEventListener: (type: string, fn: () => void) => {
                listeners[type] = (listeners[type] ?? []).filter((f) => f !== fn);
            },
        };

        let savedProceed: (() => void) | null = null;
        const unbind = desktopMod.bindDesktopCloseGuard(target as unknown as EventTarget, (proceed) => {
            savedProceed = proceed;
        });

        for (const fn of listeners[desktopMod.DESKTOP_CLOSE_REQUESTED_EVENT] ?? []) {
            fn();
        }
        expect(savedProceed).not.toBeNull();
        expect(tauri.calls).toEqual([]);

        savedProceed!();
        await Promise.resolve();
        expect(tauri.calls).toEqual(["allow_window_close"]);

        // Browser mode: allowWindowClose is inert.
        tauri.desktop = false;
        tauri.calls = [];
        await desktopMod.allowWindowClose();
        expect(tauri.calls).toEqual([]);

        unbind();
        expect(listeners[desktopMod.DESKTOP_CLOSE_REQUESTED_EVENT]).toEqual([]);
    });
});
