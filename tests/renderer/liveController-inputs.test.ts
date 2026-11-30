/** LiveController remembers URL/transport per card id, including cards the user disconnected. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { LiveController } from "../../src/renderer/liveController";
import { SessionStore } from "../../src/replay/session";

describe("LiveController remembered inputs", () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("keeps a closed card's transport when another producer is added before it is edited", async () => {
        vi.stubGlobal("fetch", async () => {
            throw new TypeError("Failed to fetch");
        });
        const onEditFill = vi.fn();
        const ctrl = new LiveController(new SessionStore(), {
            onAppend: vi.fn(),
            onBeforeAddProducer: vi.fn(),
            onEditFill,
            onRender: vi.fn(),
            onQueueRender: vi.fn(),
        });
        ctrl.subscribe();
        const flush = async (): Promise<void> => {
            for (let i = 0; i < 20; i++) {
                await Promise.resolve();
            }
        };

        ctrl.addProducer({ url: "http://a.example", transport: "ndjson" });
        await flush();
        const id = ctrl.connections[0]!.id;
        await ctrl.disconnectProducer(id);
        ctrl.addProducer({ url: "http://b.example" });
        await flush();

        ctrl.editProducer(id);
        expect(onEditFill).toHaveBeenCalledTimes(1);
        expect(onEditFill.mock.calls[0]![0]).toMatchObject({ transport: "ndjson" });
        await new Promise<void>((resolve) => ctrl.afterLiveStopped(resolve));
    });
});
