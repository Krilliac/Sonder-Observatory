/**
 * Browser control for the 3D Memory tab on a live session: the real SessionStore (with a small retention cap, so a
 * test can reach a trim with a few hundred events) and the real Xray3dPanel, fed as src/renderer/viewTabs.ts feeds
 * the tab. The events a test passes in are SYNTHETIC (scripts/xray-fixture-events.mjs).
 *
 * Built by e2e/xray3d.spec.ts itself with vite's `build({ configFile: false, build: { lib } })` and injected with
 * `page.addScriptTag`, as e2e/topology-pagination-harness.entry.ts is: no root config knows this file.
 */
import type { ObservatoryEvent } from "../src/protocol/events";
import { SessionStore } from "../src/replay/session";
import { Xray3dPanel } from "../src/xray3d/xray3dPanel";

declare global {
    interface Window {
        __xray3dLive?: {
            /** A new live session with these events, and the panel on the page. */
            mount(events: ObservatoryEvent[]): void;
            /** More events of the same live session (the store trims past its cap). */
            append(events: ObservatoryEvent[]): void;
            /** Another session: a recording with these events. */
            replace(events: ObservatoryEvent[]): void;
            /**
             * Another session whose first update fails: the panel is given the session's events with one X-ray event
             * that throws when its attributes are read. Returns the message of what the panel threw (null: nothing).
             */
            replaceFailing(events: ObservatoryEvent[]): string | null;
            /** The store's events once more, as the next render of the app gives them. */
            again(): void;
            /** What the store holds. */
            state(): { generation: number; dropped: number; count: number; first: string | null };
        };
    }
}

const store = new SessionStore({ maxLiveEvents: 200 });
let panel: Xray3dPanel | null = null;

function show(): void {
    // The events in view (a live session follows its end) and the store's count of sessions.
    const input = { visible: store.events, session: store.generation };
    panel?.update(input);
}

window.__xray3dLive = {
    mount(events) {
        store.reset("live", "synthetic live control");
        store.append(events);
        panel = new Xray3dPanel({ onInspect: () => undefined, onEvidence: () => undefined });
        const host = document.createElement("section");
        host.id = "xray3d-live-harness";
        host.append(panel.element);
        document.body.append(host);
        panel.setActive(true);
        show();
    },
    append(events) {
        store.append(events);
        show();
    },
    replace(events) {
        store.reset("file", "synthetic replacement control");
        store.append(events);
        show();
    },
    replaceFailing(events) {
        store.reset("file", "synthetic replacement control");
        store.append(events);
        const at = store.events.findIndex((e) => e.event_type.startsWith("xray."));
        const visible = store.events.map((e, i): ObservatoryEvent =>
            i !== at
                ? e
                : {
                      ...e,
                      get attributes(): ObservatoryEvent["attributes"] {
                          throw new Error("synthetic failure");
                      },
                  },
        );
        const input = { visible, session: store.generation };
        try {
            panel?.update(input);
        } catch (error) {
            return (error as Error).message;
        }
        return null;
    },
    again() {
        show();
    },
    state: () => ({ generation: store.generation, dropped: store.droppedByRetention, count: store.events.length, first: store.events[0]?.event_id ?? null }),
};
