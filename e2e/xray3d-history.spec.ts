import { mkdirSync } from "node:fs";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { xrayFixtureEvents } from "../scripts/xray-fixture-events.mjs";
import type { ObservatoryEvent } from "../src/protocol/events";
import { inspectorEventId, scrubTo, wideFont } from "./helpers";

/**
 * The History view of the 3D Memory tab (src/xray3d/history*.ts). The recording is the SYNTHETIC X-ray session of
 * scripts/xray-fixture-events.mjs, uploaded as a file like any recording. Truth is counted from the raw events
 * here, never through the read model. `window.__observatoryXray3dHistory` (read-only) gives the rows, their widths,
 * the ticks and the projected places of cells, so picking goes through the real pointer path of the scene.
 */

interface MapHook {
    webgl: boolean;
    rowCount(): number;
    sceneStats(): { allocations: number; layouts: number; colorWrites: number } | null;
    frameStats(): { calls: number; triangles: number; frames: number } | null;
    animating(): boolean;
}

interface HistoryHook {
    view(): "map" | "history";
    widths(): number[];
    rows(): number;
    samples(): number;
    marks(): number;
    cellPoint(row: number, slot: number): { x: number; y: number } | null;
    selected(): { eventId: string; slot: number | null } | null;
    linkedSlot(): number | null;
    tones(): number[];
    stats(): { allocations: number; layouts: number; colorWrites: number } | null;
    labels(): string[];
}

const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const SI_MODEL = "synthetic-llama";

const attrs = (e: ObservatoryEvent): Record<string, unknown> => e.attributes as Record<string, unknown>;
const ofType = (events: readonly ObservatoryEvent[], type: string): ObservatoryEvent[] => events.filter((e) => e.event_type === type && attrs(e).model_file === "synthetic-xray-12l.gguf");

function ndjson(events: readonly ObservatoryEvent[]): string {
    return events.map((e) => JSON.stringify(e)).join("\n") + "\n";
}

async function open(page: Page, events: readonly ObservatoryEvent[], theme: "dark" | "light" = "dark", webglOff = false): Promise<void> {
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));
    if (webglOff) {
        await page.addInitScript(() => {
            const original = HTMLCanvasElement.prototype.getContext;
            HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...args: unknown[]) {
                if (type === "webgl2" || type === "webgl") {
                    return null;
                }
                return (original as (...a: unknown[]) => RenderingContext | null).call(this, type, ...args);
            } as typeof HTMLCanvasElement.prototype.getContext;
        });
    }
    await page.goto(`./?fixture=0&view=xray3d&theme=${theme}`);
    const name = "synthetic-history.ndjson";
    await page.locator("#file-input").setInputFiles({ name, mimeType: "application/x-ndjson", buffer: Buffer.from(ndjson(events)) });
    await expect(page.locator("#source-badge")).toContainText(name);
    await expect(page.locator("#view-xray3d .x3d")).toBeVisible();
    await expect.poll(() => map(page, (h) => h.rowCount())).toBeGreaterThan(0);
    expect(errors, "uncaught page errors").toEqual([]);
}

function map<T>(page: Page, read: (h: MapHook) => T): Promise<T> {
    return page.evaluate(`(${read.toString()})(window.__observatoryXray3d)`) as Promise<T>;
}

function hist<T>(page: Page, read: (h: HistoryHook) => T): Promise<T> {
    return page.evaluate(`(${read.toString()})(window.__observatoryXray3dHistory)`) as Promise<T>;
}

const memory = (page: Page) => page.locator("#view-xray3d");
const viewRadio = (page: Page, name: "Map" | "History") => memory(page).getByRole("radiogroup", { name: "View", exact: true }).getByRole("radio", { name, exact: true });

async function showHistory(page: Page): Promise<void> {
    await viewRadio(page, "History").check();
    await expect.poll(() => hist(page, (h) => h.view())).toBe("history");
}

async function drawn(page: Page): Promise<void> {
    await expect.poll(() => map(page, (h) => h.frameStats()?.frames ?? 0)).toBeGreaterThan(0);
}

async function shot(page: Page, testInfo: TestInfo, name: string): Promise<void> {
    const dir = process.env.E2E_SHOTS_DIR ?? path.join(process.cwd(), "test-results", "shots");
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${name}.png`);
    await page.screenshot({ path: file, fullPage: false, animations: "disabled" });
    await testInfo.attach(name, { path: file, contentType: "image/png" });
}

async function axeViolations(page: Page): Promise<{ id: string; targets: string[] }[]> {
    const results = await new AxeBuilder({ page }).include("#view-xray3d").withTags(TAGS).analyze();
    return results.violations.map((v) => ({ id: v.id, targets: v.nodes.map((n) => n.target.join(" ")) }));
}

/** The number of cells with hard faults in a session, counted from the faults samples themselves. */
function faultedCells(events: readonly ObservatoryEvent[]): number {
    const faults = ofType(events, "xray.faults.sample");
    let count = 0;
    faults.forEach((f, i) => {
        if (attrs(f).hard_faults === 0) {
            return;
        }
        if (i === 0) {
            return;
        }
        const now = attrs(f).layers_total as number[];
        const before = attrs(faults[i - 1]!).layers_total as number[];
        count += now.filter((t, slot) => t - before[slot]! > 0).length;
    });
    return count;
}

/**
 * The canvas frame's box relative to the tab's own top: scrolling the page, or a line above the tab (the shell's
 * cursor readout) wrapping differently while the replay cursor moves, is not a move of the canvas within the tab.
 */
const canvasBox = (page: Page) =>
    memory(page)
        .locator(".x3d-canvas-wrap")
        .evaluate((el) => {
            const r = el.getBoundingClientRect();
            const root = el.closest(".x3d")!.getBoundingClientRect();
            return { x: r.left - root.left, y: r.top - root.top, width: r.width, height: r.height };
        });

/** What X-ray 0.1.0 sends: its version, no mapping and no per-tensor events (numbered again, so no hole stands for them). */
function olderRecording(events: readonly ObservatoryEvent[]): ObservatoryEvent[] {
    const next = { main: 0, samples: 0 };
    return events
        .filter((e) => e.event_type !== "xray.model.tensors" && e.event_type !== "xray.faults.tensors")
        .map((e) => {
            const stream = e.producer.stream === "samples" ? "samples" : "main";
            const n = next[stream];
            next[stream] += 1;
            const attributes = { ...attrs(e) };
            delete attributes.mapping;
            return { ...e, sequence: n, event_id: `${e.producer.instance_id}-${stream === "samples" ? "s" : ""}${n}`, producer: { ...e.producer, version: "0.1.0" }, attributes } as ObservatoryEvent;
        });
}

/** The session and one load of the model it names by Sonder Inference on the same node. SYNTHETIC. */
function linkedRecording(events: readonly ObservatoryEvent[]): ObservatoryEvent[] {
    const first = events[0]!;
    const load: ObservatoryEvent = {
        ...first,
        event_id: "tel-linked-0",
        sequence: 0,
        event_type: "model.load.completed",
        model_instance_id: "mdl-linked-0",
        producer: { name: "sonder-inference", version: "0.3.0", node_id: first.producer.node_id, instance_id: "tel-linked", role: "inference", synthetic: true },
        attributes: { model: SI_MODEL, total_layers: 12 },
    };
    return [load, ...events];
}

const EVENTS_40 = xrayFixtureEvents({ ticks: 40 }) as ObservatoryEvent[];
const EVENTS_300 = xrayFixtureEvents({ ticks: 300 }) as ObservatoryEvent[];

for (const theme of ["dark", "light"] as const) {
    test(`40 samples are 40 rows, the ticks are the raw events' hard faults, and the view passes axe, ${theme} theme`, async ({ page }, testInfo) => {
        await open(page, EVENTS_40, theme);
        await showHistory(page);
        await drawn(page);
        expect(await hist(page, (h) => [h.rows(), h.samples(), h.widths().every((w) => w === 1)])).toEqual([40, 40, true]);
        expect(await hist(page, (h) => h.marks())).toBe(faultedCells(EVENTS_40));
        expect(faultedCells(EVENTS_40)).toBeGreaterThan(0);
        // The table is the same surface in words: one row per row.
        await expect(memory(page).locator(".x3d-history-table tbody tr")).toHaveCount(40);
        await expect(memory(page).locator("#x3d-summary")).toContainText("History of synthetic-xray-12l.gguf: 40 rows from 40 samples");
        // Every cell has a tone, and the tones are the five of the theme.
        const tones = await hist(page, (h) => h.tones());
        expect(tones.length).toBe(40 * 12);
        expect(tones.every((t) => t >= 0 && t <= 4)).toBe(true);
        expect(await axeViolations(page)).toEqual([]);
        await memory(page).locator("canvas").scrollIntoViewIfNeeded();
        await shot(page, testInfo, `xray3d-history-${theme}`);
    });
}

test("300 samples are 240 rows, 60 pairs behind 180 singles; scrubbing back to 200 gives singles only; the map is not rebuilt", async ({ page }) => {
    await open(page, EVENTS_300);
    await drawn(page);
    const mapBefore = (await map(page, (h) => h.sceneStats()))!;
    await showHistory(page);
    await drawn(page);
    const widths = await hist(page, (h) => h.widths());
    expect(widths).toHaveLength(240);
    expect(widths.filter((w) => w === 2)).toHaveLength(60);
    expect(widths.filter((w) => w === 1)).toHaveLength(180);
    expect(widths.slice(0, 60).every((w) => w === 2)).toBe(true);
    // Switching views moved nothing of the map: no layout was applied and no buffer made.
    expect((await map(page, (h) => h.sceneStats()))!).toEqual(mapBefore);
    await viewRadio(page, "Map").check();
    await expect.poll(() => hist(page, (h) => h.view())).toBe("map");
    expect((await map(page, (h) => h.sceneStats()))!.layouts).toBe(mapBefore.layouts);
    expect((await map(page, (h) => h.sceneStats()))!.allocations).toBe(mapBefore.allocations);
    await showHistory(page);
    // Scrubbed to the middle of the session: fewer samples, all singles.
    await scrubTo(page, 500);
    await expect.poll(() => hist(page, (h) => h.samples())).toBeLessThan(300);
    const scrubbed = await hist(page, (h) => [h.samples(), h.rows(), h.widths().every((w) => w === 1)]);
    expect(scrubbed[0]).toBeLessThanOrEqual(240);
    expect(scrubbed.slice(1)).toEqual([scrubbed[0], true]);
});

test("a cell picked in the scene opens its residency event in the Inspector and is outlined", async ({ page }) => {
    await open(page, EVENTS_40);
    await showHistory(page);
    await drawn(page);
    const point = await hist(page, (h) => h.cellPoint(39, 5));
    expect(point).not.toBeNull();
    await page.mouse.click(point!.x, point!.y);
    const newest = ofType(EVENTS_40, "xray.residency.sample").pop()!;
    await expect(inspectorEventId(page)).toHaveText(newest.event_id);
    expect(await hist(page, (h) => h.selected())).toEqual({ eventId: newest.event_id, slot: 5 });
    await expect(memory(page).locator(".x3d-selection")).toContainText("Selected L5, newest");
    await expect(memory(page).locator(".x3d-history-table tr.selected")).toHaveCount(1);
    // Escape clears this tab's own selection.
    await memory(page).locator(".x3d-history-table [data-history-row]").first().focus();
    await page.keyboard.press("Escape");
    expect(await hist(page, (h) => h.selected())).toBeNull();
});

test("a row of the table opens its sample event; Up and Down move between rows", async ({ page }) => {
    await open(page, EVENTS_40);
    await showHistory(page);
    const buttons = memory(page).locator(".x3d-history-table [data-history-row]");
    await expect(buttons).toHaveCount(40);
    await expect(buttons.first()).toHaveText("newest");
    await buttons.first().click();
    const samples = ofType(EVENTS_40, "xray.residency.sample");
    await expect(inspectorEventId(page)).toHaveText(samples[39]!.event_id);
    await page.keyboard.press("ArrowDown");
    await expect(buttons.nth(1)).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(inspectorEventId(page)).toHaveText(samples[38]!.event_id);
});

test("without WebGL 2 the table has the 40 rows and a row opens its event", async ({ page }) => {
    await open(page, EVENTS_40, "dark", true);
    await showHistory(page);
    await expect(memory(page).locator(".x3d-history-table tbody tr")).toHaveCount(40);
    await expect(memory(page).locator(".x3d-canvas-wrap")).toBeHidden();
    await memory(page).locator(".x3d-history-table [data-history-row]").first().click();
    await expect(inspectorEventId(page)).toHaveText(ofType(EVENTS_40, "xray.residency.sample")[39]!.event_id);
    await expect(memory(page).locator(".x3d-legend")).toContainText("90% or more resident");
});

test("with hard-fault tracing off there are no ticks and the legend says so", async ({ page }) => {
    await open(page, xrayFixtureEvents({ ticks: 30, hardFaultTracing: false }) as ObservatoryEvent[]);
    await showHistory(page);
    await drawn(page);
    expect(await hist(page, (h) => h.marks())).toBe(0);
    await expect(memory(page).locator('[data-legend="untraced"]')).toContainText("not traced");
    await expect(memory(page).locator(".x3d-history-table tbody tr").first().locator("td").last()).toHaveText("not traced");
});

test("an X-ray 0.1.0 recording has a History", async ({ page }) => {
    await open(page, olderRecording(xrayFixtureEvents({ ticks: 20 }) as ObservatoryEvent[]));
    await showHistory(page);
    expect(await hist(page, (h) => h.rows())).toBe(20);
});

test("with no per-layer sample in view History is disabled with its reason and the map is unchanged", async ({ page }) => {
    const events = (xrayFixtureEvents({ ticks: 10 }) as ObservatoryEvent[]).filter((e) => e.event_type !== "xray.residency.sample");
    await open(page, events);
    const radio = viewRadio(page, "History");
    await expect(radio).toBeDisabled();
    await expect(memory(page).locator(".x3d-view-reason")).toHaveText("History needs X-ray's per-layer samples; none of this model are in view.");
    expect(await hist(page, (h) => h.view())).toBe("map");
});

test("under All models History is disabled with its reason, and comes back with One model", async ({ page }) => {
    await open(page, xrayFixtureEvents({ ticks: 12, models: 2 }) as ObservatoryEvent[]);
    await memory(page).getByRole("radiogroup", { name: "Show" }).getByRole("radio", { name: "All models", exact: true }).check();
    await expect(viewRadio(page, "History")).toBeDisabled();
    await expect(memory(page).locator(".x3d-view-reason")).toHaveText("History shows one model at a time: choose One model under Show.");
    await memory(page).getByRole("radiogroup", { name: "Show" }).getByRole("radio", { name: "One model", exact: true }).check();
    await expect(viewRadio(page, "History")).toBeEnabled();
    await showHistory(page);
    // Colour by is disabled with its reason while History is shown, and its choice returns on the map.
    const colour = memory(page).getByRole("radiogroup", { name: "Colour by" });
    await expect(colour.getByRole("radio").first()).toBeDisabled();
    await expect(memory(page).locator('[data-legend="colour"]')).toContainText("In History, height and colour both show the resident share; hard faults are the purple ticks.");
    await viewRadio(page, "Map").check();
    await expect(colour.getByRole("radio").first()).toBeEnabled();
});

test("with reduced motion nothing of History moves", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await open(page, EVENTS_40);
    await showHistory(page);
    await drawn(page);
    expect(await map(page, (h) => h.animating())).toBe(false);
    const frames = await map(page, (h) => h.frameStats()!.frames);
    await page.waitForTimeout(1000);
    expect(await map(page, (h) => h.frameStats()!.frames)).toBe(frames);
});

test("History does not animate even without reduced motion", async ({ page }) => {
    await open(page, EVENTS_40);
    await showHistory(page);
    await drawn(page);
    expect(await map(page, (h) => h.animating())).toBe(false);
});

test("a theme toggle in History retones the cells", async ({ page }) => {
    await open(page, EVENTS_40);
    await showHistory(page);
    await drawn(page);
    const before = await hist(page, (h) => h.stats());
    await page.locator("#theme-toggle").click();
    await expect.poll(() => hist(page, (h) => h.stats()!.colorWrites)).toBeGreaterThan(before!.colorWrites);
    expect(await hist(page, (h) => h.stats()!.layouts)).toBe(before!.layouts);
});

test("a cell picked in a linked recording sets the focus in both tabs, and a focus from 3D Inference frames the column", async ({ page }) => {
    await open(page, linkedRecording(EVENTS_40));
    await showHistory(page);
    await drawn(page);
    const point = await hist(page, (h) => h.cellPoint(39, 7));
    await page.mouse.click(point!.x, point!.y);
    const chip = memory(page).getByTestId("focus-chip");
    await expect(chip).toHaveText("Focus: layer 7");
    expect(await hist(page, (h) => h.linkedSlot())).toBe(7);
    await expect(memory(page).locator(".x3d-legend")).toContainText("Double frame: the layer in focus");
    await page.getByRole("tab", { name: "3D Inference", exact: true }).click();
    await expect(page.locator("#view-3d").getByTestId("focus-chip")).toHaveText("Focus: layer 7");
    // Another layer from 3D Inference: the column moves.
    await page.locator("#view-3d .i3d-layers .i3d-layer-btn", { hasText: /^L3 / }).evaluate((b: HTMLElement) => b.click());
    await page.getByRole("tab", { name: "3D Memory", exact: true }).click();
    await expect(chip).toHaveText("Focus: layer 3");
    await expect.poll(() => hist(page, (h) => h.linkedSlot())).toBe(3);
    // Escape clears the selection only; the focus stays.
    await memory(page).locator(".x3d-history-table [data-history-row]").first().focus();
    await page.keyboard.press("Escape");
    expect(await hist(page, (h) => h.selected())).toBeNull();
    await expect(chip).toHaveText("Focus: layer 3");
});

/** A model name of 33 characters, the length of a real one. */
for (const font of ["system", "wide"] as const) {
    for (const size of [{ width: 1024, height: 768 }, { width: 320, height: 800 }]) {
        test(`the canvas stays put across Map, History and scrubbing, and every label is whole, at ${size.width}px in the ${font} font`, async ({ page }) => {
            if (font === "wide") {
                await wideFont(page);
            }
            await page.setViewportSize(size);
            const events = (xrayFixtureEvents({ ticks: 60 }) as ObservatoryEvent[]).map((e) => (attrs(e).model_file === "synthetic-xray-12l.gguf" ? ({ ...e, attributes: { ...attrs(e), model_file: "Qwen2.5-Coder-32B-Instruct-Q4_K_M.gguf" } } as ObservatoryEvent) : e));
            await open(page, events);
            await drawn(page);
            const before = await canvasBox(page);
            await showHistory(page);
            await drawn(page);
            expect(await canvasBox(page)).toEqual(before);
            // Wait for fonts to settle before capturing the pre-scrub frame counter so post-scrub waits observe a fresh frame.
            await page.evaluate(() => document.fonts.ready);
            const framesBeforeScrub = await map(page, (h) => h.frameStats()?.frames ?? 0);
            await scrubTo(page, 600);
            await expect.poll(() => hist(page, (h) => h.samples())).toBeLessThan(60);
            expect(await canvasBox(page)).toEqual(before);
            await expect.poll(() => map(page, (h) => h.frameStats()?.frames ?? 0)).toBeGreaterThan(framesBeforeScrub);
            await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
            await expect.poll(() => hist(page, (h) => h.labels().length)).toBeGreaterThan(0);
            const result = await memory(page).locator(".x3d-label").evaluateAll((els) => {
                const wrap = els[0]?.parentElement?.getBoundingClientRect();
                return {
                    texts: els.map((el) => el.textContent ?? ""),
                    inside: els.every((el) => {
                        const r = el.getBoundingClientRect();
                        return !!wrap && r.left >= wrap.left - 0.5 && r.right <= wrap.right + 0.5 && r.top >= wrap.top - 0.5 && r.bottom <= wrap.bottom + 0.5 && el.scrollWidth <= el.clientWidth + 1;
                    }),
                };
            });
            expect(result.inside, `labels: ${result.texts.join(" | ")}`).toBe(true);
            expect(result.texts.some((t) => t === "newest sample" || t === "newest"), `the front label is there: ${result.texts.join(" | ")}`).toBe(true);
            // The bar's controls do not overlap one another.
            const boxes = await memory(page).locator(".x3d-bar > *").evaluateAll((els) => els.map((el) => el.getBoundingClientRect()).filter((r) => r.width > 0));
            for (let i = 0; i < boxes.length; i += 1) {
                for (let j = i + 1; j < boxes.length; j += 1) {
                    const a = boxes[i]!;
                    const b = boxes[j]!;
                    expect(a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1, `bar controls ${i} and ${j} overlap`).toBe(false);
                }
            }
            await viewRadio(page, "Map").check();
            await expect.poll(() => hist(page, (h) => h.view())).toBe("map");
            expect(await canvasBox(page)).toEqual(before);
        });
    }
}

test("at 1440x900 in the system font the full forms of the labels and the legend are kept", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, EVENTS_40);
    await showHistory(page);
    await drawn(page);
    await expect.poll(() => hist(page, (h) => h.labels())).toContain("newest sample");
    const labels = await hist(page, (h) => h.labels());
    expect(labels.some((t) => / earlier$/.test(t))).toBe(true);
    expect(labels.filter((t) => /^−/.test(t))).toEqual([]);
    const lines = await memory(page).locator(".x3d-legend li").evaluateAll((els) => els.map((el) => ({ text: el.textContent ?? "", whole: el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().height < 40 })));
    expect(lines.map((l) => l.text)).toContain("Left to right: the layers in order");
    expect(lines.map((l) => l.text)).toContain("Front to back: X-ray's samples, the newest at the front");
    expect(lines.filter((l) => !l.whole)).toEqual([]);
});

test("a pick in the History of a model with no link keeps the focus that was set while it was linked", async ({ page }) => {
    // The load of "synthetic-llama" comes 60% into the session: before it the model file names a model that is not loaded.
    const xray = EVENTS_40;
    const at = Math.floor(xray.length * 0.6);
    const then = xray[at]!;
    const load: ObservatoryEvent = { ...linkedRecording(xray)[0]!, mono_ns: then.mono_ns, wall_time: then.wall_time, sequence: 9999 };
    await open(page, [...xray.slice(0, at), load, ...xray.slice(at)]);
    await showHistory(page);
    await drawn(page);
    await memory(page).locator("canvas").scrollIntoViewIfNeeded();
    const chip = memory(page).getByTestId("focus-chip");
    await expect.poll(() => hist(page, (h) => h.cellPoint(39, 7) !== null)).toBe(true);
    const linked = await hist(page, (h) => h.cellPoint(39, 7));
    await page.mouse.click(linked!.x, linked!.y);
    await expect(chip).toHaveText("Focus: layer 7");
    // Back before the load: no link, so no chip here; a cell picked now sets nothing and clears nothing.
    await scrubTo(page, 400);
    await expect(memory(page).getByTestId("focus-readout")).toHaveText("Model link: none. No load of synthetic-llama on this node.");
    await memory(page).locator("canvas").scrollIntoViewIfNeeded();
    await expect.poll(() => hist(page, (h) => [h.view(), h.rows() > 5])).toEqual(["history", true]);
    await expect.poll(() => hist(page, (h) => h.cellPoint(h.rows() - 1, 2) !== null)).toBe(true);
    const point = await hist(page, (h) => h.cellPoint(h.rows() - 1, 2));
    await page.mouse.click(point!.x, point!.y);
    expect(await hist(page, (h) => h.selected()?.slot)).toBe(2);
    await scrubTo(page, 1000);
    await expect(chip).toHaveText("Focus: layer 7");
});

test("with reduced motion History has no motion note", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await open(page, EVENTS_40);
    await drawn(page);
    const note = memory(page).locator(".x3d-motion");
    await expect(note).toHaveText("Reduced motion: a faulting block is marked but does not flash.");
    await showHistory(page);
    await expect(note).toHaveText("");
    // The words stand once for a screen reader: the unseen twin that holds the note's place is hidden from it.
    await expect(memory(page).locator(".x3d-note-twin")).toHaveAttribute("aria-hidden", "true");
    await viewRadio(page, "Map").check();
    await expect(note).toHaveText("Reduced motion: a faulting block is marked but does not flash.");
    await expect(memory(page).locator(".x3d-note-twin")).toBeHidden();
});

for (const font of ["system", "wide"] as const) {
    for (const size of [{ width: 1440, height: 900 }, { width: 1024, height: 768 }, { width: 320, height: 800 }]) {
        test(`with reduced motion the canvas top is the same in Map, History and Map at ${size.width}px in the ${font} font`, async ({ page }) => {
            await page.emulateMedia({ reducedMotion: "reduce" });
            if (font === "wide") {
                await wideFont(page);
            }
            await page.setViewportSize(size);
            await open(page, EVENTS_40);
            await drawn(page);
            await expect(memory(page).locator(".x3d-motion")).toHaveText("Reduced motion: a faulting block is marked but does not flash.");
            const map = await canvasBox(page);
            await showHistory(page);
            await expect(memory(page).locator(".x3d-motion")).toHaveText("");
            const history = await canvasBox(page);
            await viewRadio(page, "Map").check();
            await expect.poll(() => hist(page, (h) => h.view())).toBe("map");
            const again = await canvasBox(page);
            expect([history.y, again.y, history.height, again.height]).toEqual([map.y, map.y, map.height, map.height]);
        });
    }
}

test("History becoming unavailable while scrubbing says so under the canvas, and the canvas keeps its size", async ({ page }) => {
    // The first ten ticks send the table but no per-layer sample.
    const all = EVENTS_40;
    const cut = ofType(all, "xray.residency.sample")[10]!.mono_ns;
    const events = all.filter((e) => !((e.event_type === "xray.residency.sample" || e.event_type === "xray.faults.sample") && e.mono_ns < cut));
    await open(page, events);
    await showHistory(page);
    await drawn(page);
    const before = await canvasBox(page);
    await scrubTo(page, 40);
    const status = memory(page).locator(".x3d-view-status");
    await expect(status).toHaveText("History is not available at the replay cursor, so the map is shown.");
    await expect.poll(() => hist(page, (h) => h.view())).toBe("map");
    // The line is under the canvas (and its legend and summary), so it moves nothing above it. (The facts line of the
    // model, which says more once samples exist, is a change of the data and not of the view.)
    const where = await page.evaluate(() => {
        const canvas = document.querySelector("#view-xray3d .x3d-canvas-wrap")!.getBoundingClientRect();
        const line = document.querySelector("#view-xray3d .x3d-view-status")!.getBoundingClientRect();
        return { under: line.top >= canvas.bottom, width: canvas.width, height: canvas.height };
    });
    expect(where).toEqual({ under: true, width: before.width, height: before.height });
    // The canvas is where the Map has it at the same cursor (the facts line above it changes with the data, not the view).
    const unavailable = await canvasBox(page);
    await viewRadio(page, "Map").check();
    await expect.poll(() => hist(page, (h) => h.view())).toBe("map");
    expect(await canvasBox(page)).toEqual(unavailable);
    await scrubTo(page, 1000);
    await showHistory(page);
    expect(await canvasBox(page)).toEqual(before);
});

