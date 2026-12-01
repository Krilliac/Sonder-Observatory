import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ViewTabsController } from "../../src/renderer/viewTabs";

// Node environment: a tiny DOM stand-in for the 3D container (R-8).
class FakeEl {
    className = "";
    textContent: string | null = "";
    hidden = false;
    children: FakeEl[] = [];
    attrs: Record<string, string> = {};
    constructor(readonly tag: string) {}
    setAttribute(k: string, v: string) {
        this.attrs[k] = v;
    }
    append(...els: (FakeEl | string)[]) {
        for (const e of els) {
            if (typeof e !== "string" && !this.children.includes(e)) {
                this.children.push(e);
            }
        }
    }
    replaceChildren(...els: FakeEl[]) {
        this.children = [...els];
    }
    querySelector(sel: string) {
        const cls = sel.startsWith(".") ? sel.slice(1) : "";
        return this.children.find((c) => c.className.split(" ").includes(cls)) ?? null;
    }
}

describe("3D view render error (R-8)", () => {
    let container: FakeEl;
    beforeEach(() => {
        container = new FakeEl("div");
        vi.stubGlobal("document", {
            createElement: (tag: string) => new FakeEl(tag),
            getElementById: (id: string) => (id === "view-3d" ? container : null),
        });
    });
    afterEach(() => vi.unstubAllGlobals());

    it("adds at most one warning node however many frames fail, and shows the newest message", () => {
        let n = 0;
        const tabs = Object.create(ViewTabsController.prototype) as Record<string, unknown>;
        // The panel is already loaded and mounted: render3d reads it through the lazy holder.
        tabs.inference3dLazy = {
            value: {
                setActive: () => undefined,
                update: () => {
                    n += 1;
                    throw new Error(`boom ${n}`);
                },
            },
        };
        tabs.inference3dPainted = "ready";
        tabs.hooks = {
            healthByInstance: () => ({ map: new Map(), levels: new Map(), stamp: "" }),
            isFollow: () => true,
            getCursor: () => ({ events: [], originNs: 0, position: 0 }),
            getStore: () => ({ events: [] }),
        };
        const render3d = (tabs as unknown as { render3d(v: readonly unknown[]): void }).render3d.bind(tabs);
        for (let i = 0; i < 50; i++) {
            render3d([]);
        }
        expect(n).toBe(50);
        expect(container.children.length).toBe(1);
        expect(container.children[0]!.textContent).toContain("boom 50");
    });
});
