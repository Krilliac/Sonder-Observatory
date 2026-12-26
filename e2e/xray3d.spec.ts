import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { build } from "vite";
import { xrayFixtureEvents } from "../scripts/xray-fixture-events.mjs";
import type { ObservatoryEvent } from "../src/protocol/events";
import { buildXray3dView } from "../src/xray3d/model";
import { buildRows, changeText, chooseModel, colourScale, colourUnavailable, memoryNotices, resolveColourBy, rowTone } from "../src/xray3d/readout";
import type { MemoryPalette } from "../src/xray3d/scene";
import { modelShortLabels, modelsInView, shownModelLines, shownRowId, shownSummary, showModels } from "../src/xray3d/showAll";
import { inspectorEventId, openFixture, scrubTo, shot } from "./helpers";

/**
 * 3D Memory tab (src/xray3d). The recording is the SYNTHETIC X-ray session of
 * scripts/xray-fixture-events.mjs (12 layers, tensor table keyframes with
 * fault totals, tensor changes and per-tensor hard faults on the main stream,
 * as Sonder X-ray 0.2.0 sends them), uploaded as a file like any recording.
 * `window.__observatoryXray3d` (read-only) gives the block count, the block
 * ids and their projected screen positions and boxes, so picking goes through
 * the real pointer path of the scene.
 *
 * Recordings derived from it by leaving events out are numbered again
 * (`renumbered`) unless the hole in the sequence is what the test is about.
 */

interface Hook {
    webgl: boolean;
    mode(): string;
    modelKey(): string | null;
    blockCount(): number;
    rowCount(): number;
    blockIds(): string[];
    screenPoint(id: string): { x: number; y: number } | null;
    screenBox(id: string): { left: number; top: number; right: number; bottom: number } | null;
    gpuBox(index: number): { left: number; top: number; right: number; bottom: number } | null;
    selected(): string | null;
    faulted(): string[];
    animating(): boolean;
    reducedMotion(): boolean;
    frameStats(): { calls: number; triangles: number; frames: number } | null;
    sceneStats(): { allocations: number; layouts: number; colorWrites: number } | null;
    placementMarkCounts(): { gpu: number; disagreements: number } | null;
    palette(): MemoryPalette | null;
    colourBy(): "resident" | "faults" | "recency";
    blockTones(): number[];
    showMode(): "one" | "all";
    modelsShown(): number;
}

declare global {
    interface Window {
        __observatoryXray3d?: Hook;
    }
}

const EVENTS: ObservatoryEvent[] = xrayFixtureEvents();
/** Tensor names of the fixture's table, counted from the events themselves (not through the read model). */
const TENSOR_NAMES = [
    ...new Set(
        EVENTS.filter((e) => e.event_type === "xray.model.tensors").flatMap((e) =>
            ((e.attributes as { tensors: { tensor: string }[] }).tensors ?? []).map((t) => t.tensor),
        ),
    ),
];
const TENSORS = TENSOR_NAMES.length;
const MODEL_FILE = "synthetic-xray-12l.gguf";

function ndjson(events: readonly ObservatoryEvent[]): string {
    return events.map((e) => JSON.stringify(e)).join("\n") + "\n";
}

/** Scrubber value (0..1000) just after `event`: the first step at or past it. */
function scrubValueAfter(event: ObservatoryEvent): number {
    const first = EVENTS[0]!.mono_ns;
    const last = EVENTS[EVENTS.length - 1]!.mono_ns;
    return Math.min(1000, Math.ceil(((event.mono_ns - first) / (last - first)) * 1000));
}

async function openRecording(page: Page, events: readonly ObservatoryEvent[], query = "", name = "xray-synthetic.ndjson", minRows = 1): Promise<void> {
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));
    await page.goto(`./?fixture=0&view=xray3d${query ? `&${query}` : ""}`);
    await page.locator("#file-input").setInputFiles({ name, mimeType: "application/x-ndjson", buffer: Buffer.from(ndjson(events)) });
    await expect(page.locator("#source-badge")).toContainText(name);
    await expect(page.locator("#view-xray3d .x3d")).toBeVisible();
    await expect.poll(() => page.evaluate(() => window.__observatoryXray3d?.rowCount() ?? -1)).toBeGreaterThanOrEqual(minRows);
    expect(errors, "uncaught page errors").toEqual([]);
}

/** What X-ray 0.1.0 sends: its version, no per-tensor events, and (numbered again) no hole where they would be. Layers mode. */
function olderRecording(): ObservatoryEvent[] {
    return renumbered(
        EVENTS.filter((e) => e.event_type !== "xray.model.tensors" && e.event_type !== "xray.faults.tensors").map((e) => ({ ...e, producer: { ...e.producer, version: "0.1.0" } })),
    );
}

function hook<T>(page: Page, read: (h: Hook) => T): Promise<T> {
    return page.evaluate(`(${read.toString()})(window.__observatoryXray3d)`) as Promise<T>;
}

const isMain = (e: ObservatoryEvent): boolean => e.producer.stream !== "samples";

/** How far, as a share of the canvas height, the middle of what is drawn may be from the middle of the canvas. */
const CENTRE_TOLERANCE = 0.15;

/**
 * A copy of `events` numbered again as one producer would have sent exactly these: `sequence` contiguous from 0
 * per stream, and ids that follow it (`<instance>-<n>`, `<instance>-s<n>`), so every id stays unique. Leaving
 * events out of a recording otherwise also leaves a hole in the sequence, and the tab reads a hole as lost events.
 */
function renumbered(events: readonly ObservatoryEvent[]): ObservatoryEvent[] {
    const next = { main: 0, samples: 0 };
    return events.map((e) => {
        const stream = isMain(e) ? "main" : "samples";
        const n = next[stream];
        next[stream] += 1;
        return { ...e, sequence: n, event_id: `${e.producer.instance_id}-${stream === "samples" ? "s" : ""}${n}` };
    });
}

/** Asserts that neither stream of a one-producer recording has a hole in its sequence, and that its ids are unique. */
function expectContiguous(events: readonly ObservatoryEvent[]): void {
    for (const main of [true, false]) {
        const seqs = events.filter((e) => isMain(e) === main).map((e) => e.sequence);
        expect(seqs.length).toBeGreaterThan(0);
        expect(seqs).toEqual(seqs.map((_, i) => seqs[0]! + i));
    }
    expect(new Set(events.map((e) => e.event_id)).size).toBe(events.length);
}

/** Index of the last tensor table part of the fixture. */
const LAST_TABLE_PART = EVENTS.map((e) => e.event_type).lastIndexOf("xray.model.tensors");

/** A screenshot of the viewport only (what is on screen without scrolling), next to the full-page ones of `shot`. */
async function viewportShot(page: Page, testInfo: TestInfo, name: string): Promise<void> {
    const dir = process.env.E2E_SHOTS_DIR ?? path.join(process.cwd(), "test-results", "shots");
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${name}.png`);
    await page.screenshot({ path: file, fullPage: false, animations: "disabled" });
    await testInfo.attach(name, { path: file, contentType: "image/png" });
}

/** A screenshot of one rectangle of the viewport (a close-up of part of the scene). */
async function clipShot(page: Page, testInfo: TestInfo, name: string, clip: { x: number; y: number; width: number; height: number }): Promise<void> {
    const dir = process.env.E2E_SHOTS_DIR ?? path.join(process.cwd(), "test-results", "shots");
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${name}.png`);
    await page.screenshot({ path: file, clip, animations: "disabled" });
    await testInfo.attach(name, { path: file, contentType: "image/png" });
}

/** The `title` of a name that carries " · mapping N" (XRAY_MAPPING_TITLE, src/xray/model.ts). */
const MAPPING_TITLE = "X-ray's number for this mapping; the process has mapped more than one file with this name.";

/** The end of the table's count line while the tensor table is wider than its box (TABLE_SCROLL_CUE, src/xray3d/readout.ts). */
const SCROLL_CUE = " · scroll sideways for layer, group and type";
/** The same with the "GPU / CPU" column in the table (TABLE_SCROLL_CUE_PLACEMENT): the cue names it too. */
const SCROLL_CUE_PLACEMENT = " · scroll sideways for layer, group, type and GPU / CPU";

interface Rect {
    left: number;
    top: number;
    right: number;
    bottom: number;
}

function intersects(a: Rect, b: Rect): boolean {
    return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

test.describe("3D Memory", () => {
    test("the fixture has a real tensor table", () => {
        // 12 layers of 9 tensors, the token embedding, the output norm and the output head.
        expect(TENSORS).toBe(12 * 9 + 3);
    });

    test("the tab sits after 3D Inference and loads its chunk only when it is opened", async ({ page }) => {
        const chunks: string[] = [];
        page.on("request", (r) => {
            if (/xray3dPanel/.test(r.url())) {
                chunks.push(r.url());
            }
        });
        await openFixture(page);
        const titles = await page.locator("#view-tabs [role=tab]").allTextContents();
        expect(titles.indexOf("3D Memory")).toBe(titles.indexOf("3D Inference") + 1);
        expect(chunks, "nothing of the 3D Memory tab is loaded on Overview").toEqual([]);
        await page.getByRole("tab", { name: "3D Memory", exact: true }).click();
        await expect(page.locator("#view-xray3d .x3d")).toBeVisible();
        expect(chunks.length).toBeGreaterThan(0);
        // The bundled fixture has no X-ray events: the tab shows the flat Memory panel's hint, word for word.
        const hint = page.getByTestId("x3d-hint");
        await expect(hint).toBeVisible();
        await expect(page.locator("#view-xray3d .x3d-body")).toBeHidden();
        expect(await hook(page, (h) => h.mode())).toBe("hint");
        const text = await hint.textContent();
        await page.getByRole("tab", { name: "Overview", exact: true }).click();
        await expect(page.locator("#panel-xray .xray-hint")).toHaveText(text!);
    });

    test("?view=xray3d draws one block per tensor of the fixture, with a legend and a summary", async ({ page }, testInfo) => {
        await openRecording(page, EVENTS);
        await expect(page.getByRole("tab", { name: "3D Memory", exact: true })).toHaveAttribute("aria-selected", "true");
        await expect(page.locator("#synthetic-badge")).toBeVisible();
        await expect(page.locator("#view-xray3d .x3d-model .tag-synthetic")).toBeVisible();
        // One model: its name is shown and there is nothing to pick.
        await expect(page.locator("#x3d-model")).toBeHidden();
        // A single model: its name, and no mapping number anywhere.
        await expect(page.locator(".x3d-model-name")).toHaveText(`${MODEL_FILE} · synthetic-host`);
        await expect(page.locator("#view-xray3d")).not.toContainText("mapping 1");
        const canvas = page.locator("#view-xray3d canvas.x3d-canvas");
        await expect(canvas).toBeVisible();
        expect(await hook(page, (h) => [h.webgl, h.mode()])).toEqual([true, "tensors"]);
        expect(await hook(page, (h) => h.blockCount())).toBe(TENSORS);
        expect(await hook(page, (h) => h.rowCount())).toBe(TENSORS);
        expect(await hook(page, (h) => h.blockIds())).toEqual(TENSOR_NAMES);
        // WebGL really drew: 12 triangles per block and as many again for the outlines.
        await expect.poll(() => hook(page, (h) => h.frameStats()?.triangles ?? 0)).toBeGreaterThanOrEqual(TENSORS * 24);
        // Blocks, outlines, the ground plate and the GPU column: a handful of draw calls, not one per tensor.
        expect((await hook(page, (h) => h.frameStats()))!.calls).toBeLessThan(12);

        // The five tones are named inside the canvas frame, on screen with the scene.
        const key = page.getByRole("group", { name: "Block colour: resident share" });
        await expect(key).toBeVisible();
        expect(await key.locator("li").allTextContents()).toEqual(["cold", "<25%", "25–49%", "50–89%", "90%+"]);
        await expect(key).toBeInViewport({ ratio: 1 });
        expect(await key.evaluate((el) => el.closest(".x3d-canvas-wrap") !== null)).toBe(true);
        // The longer sentences about the axes stay below the canvas.
        const legend = page.getByRole("list", { name: "3D Memory legend" });
        await expect(legend.locator("li").filter({ hasText: "Block length" })).toHaveText(
            "Block length, front to back: tensor size (16× the bytes = 2× the length); 1 MiB or less is the shortest, 1 GiB or more the longest",
        );
        await expect(legend.locator("li").filter({ hasText: "Pin above a block" })).toHaveText(
            "Pin above a block: hard page faults since X-ray's latest sample at the cursor; the block also flashes",
        );
        await expect(legend).not.toContainText("Cold, not resident");
        // The rows are the groups inside the layers; the embeddings and output tensors are in the caps, not rows.
        await expect(legend.locator("li").filter({ hasText: "Rows, back to front" })).toHaveText("Rows, back to front: attn, ffn, norm");
        // The pin is not drawn in the error red, nor in a tone's colour.
        const pin = await page.evaluate(() => {
            const css = getComputedStyle(document.documentElement);
            const v = (name: string): string => css.getPropertyValue(name).trim().toLowerCase();
            return { attention: v("--semantic-attention"), error: v("--semantic-error"), warning: v("--semantic-warning"), healthy: v("--semantic-healthy") };
        });
        const palette = (await hook(page, (h) => h.palette()))!;
        expect(palette.fault.toLowerCase()).toBe(pin.attention);
        expect([pin.error, pin.warning, pin.healthy, ...Object.values(palette.tones).map((c) => c.toLowerCase())]).not.toContain(palette.fault.toLowerCase());
        await expect(page.locator(".x3d-cam-hint")).toHaveText("Drag to rotate · right-drag to pan · Ctrl+wheel to zoom");
        // Tracing is on in this recording: totals are numbers, 0 included, and nothing reads "not traced".
        await expect(legend).not.toContainText("not traced");
        const faultCell = (name: string) => page.locator(`.x3d-table tr[data-row="${name}"] td.x3d-faults > span:first-child`);
        await expect(faultCell("blk.5.ffn_up.weight")).toHaveText("0");
        await expect(faultCell("blk.3.ffn_up.weight")).toHaveText(/^\d+ \(\d+(\.\d)? [KMG]iB\)$/);
        await expect(page.locator(".x3d-facts")).toContainText("hard-fault tracing on");
        const summary = page.locator("#x3d-summary");
        await expect(summary).toContainText(`${MODEL_FILE} on synthetic-host (synthetic data): ${TENSORS} tensors in 12 layers`);
        await expect(summary).toContainText(/resident \d+(\.\d)? [KMG]iB of \d+(\.\d)? [KMG]iB \(\d+%\)/);
        await expect(canvas).toHaveAttribute("aria-label", `3D memory map of ${MODEL_FILE}`);
        await expect(canvas).toHaveAttribute("aria-describedby", "x3d-summary");
        // One model: no picker.
        await expect(page.locator("#x3d-model")).toBeHidden();
        // The GPU adapter of the process, as text too.
        await expect(page.locator(".x3d-gpu-item")).toContainText("Synthetic GPU");
        await expect(page.locator(".x3d-gpu-item")).toContainText(/process VRAM .* of 16\.0 GiB/);
        await canvas.scrollIntoViewIfNeeded();
        await shot(page, testInfo, "xray3d-synthetic-dark");
    });

    test("hovering a block names it; clicking it selects it and opens its evidence event in the Inspector", async ({ page }) => {
        await openRecording(page, EVENTS);
        const id = "blk.5.ffn_up.weight";
        const evidence = buildXray3dView(EVENTS).models[0]!.tensors.find((t) => t.name === id)!.evidenceId;
        await page.locator("#view-xray3d canvas").scrollIntoViewIfNeeded();
        const point = await hook(page, (h) => h.screenPoint("blk.5.ffn_up.weight"));
        expect(point).not.toBeNull();
        await page.mouse.move(point!.x, point!.y);
        const label = page.locator(".x3d-hover");
        await expect(label).toBeVisible();
        await expect(label).toContainText(id);
        await expect(label).toContainText("Q4_K · 22.0 MiB · layer 5 · group ffn");
        await expect(label).toContainText(/resident \d+% \(/);
        await expect(label).toContainText("hard faults 0");

        await page.mouse.click(point!.x, point!.y);
        await expect.poll(() => hook(page, (h) => h.selected())).toBe(id);
        await expect(inspectorEventId(page)).toHaveText(evidence);
        await expect(page.locator(".x3d-selection")).toContainText(`Selected ${id}`);
        // The readout is the next thing under the canvas, before the legend.
        expect(await page.locator(".x3d-selection").evaluate((el) => [el.previousElementSibling?.className, el.nextElementSibling?.className])).toEqual([
            "x3d-canvas-wrap",
            "legend x3d-legend",
        ]);
        const row = page.locator(`.x3d-table tr[data-row="${id}"]`);
        await expect(row).toHaveClass(/selected/);
        await expect(row.getByRole("button")).toHaveAttribute("aria-pressed", "true");
        // The row was brought into the table's own scroll area (the page itself did not scroll to it).
        const inTable = await row.evaluate((tr) => {
            const r = tr.getBoundingClientRect();
            const w = tr.closest(".x3d-table-wrap")!.getBoundingClientRect();
            return r.top >= w.top - 0.5 && r.bottom <= w.bottom + 0.5;
        });
        expect(inTable).toBe(true);

        // Escape clears the selection.
        await page.locator(".x3d-selection button").first().focus();
        await page.keyboard.press("Escape");
        await expect.poll(() => hook(page, (h) => h.selected())).toBeNull();
        await expect(row).not.toHaveClass(/selected/);
    });

    test("the table is the keyboard path: the rows are one Tab stop, arrows between rows, Enter opens the evidence; columns sort", async ({ page }) => {
        await openRecording(page, EVENTS);
        const model = buildXray3dView(EVENTS).models[0]!;
        const buttons = page.locator(".x3d-table tbody [data-row-button]");
        await expect(buttons).toHaveCount(TENSORS);
        // Roving tabindex: 111 rows are one Tab stop.
        await expect(page.locator('.x3d-table tbody [data-row-button][tabindex="0"]')).toHaveCount(1);
        // The real Tab order: the scroll region (so the arrow keys scroll it), the seven column headers, the rows, out.
        const region = page.getByRole("region", { name: "Tensors (text alternative of the 3D scene)" });
        await expect(region).toHaveAttribute("tabindex", "0");
        await region.focus();
        expect(await page.locator(".x3d-table thead th").allTextContents()).toEqual(["Tensor", "Resident", "Hard faults", "Size", "Layer", "Group", "Type"]);
        for (const column of ["name", "ratio", "faults", "bytes", "layer", "group", "type"]) {
            await page.keyboard.press("Tab");
            await expect(page.locator(`.x3d-table th[data-column="${column}"] button`)).toBeFocused();
        }
        await expect(page.locator('.x3d-table th[data-column="bytes"] button')).toHaveText("Size");
        await page.keyboard.press("Tab");
        await expect(buttons.first()).toBeFocused();
        await page.keyboard.press("Tab");
        expect(await page.evaluate(() => document.activeElement?.closest(".x3d-table-wrap") ?? null)).toBeNull();
        await buttons.first().focus();
        await page.keyboard.press("ArrowDown");
        await page.keyboard.press("ArrowDown");
        const third = model.tensors[2]!;
        await expect(page.locator(`[data-row-button="${third.name}"]`)).toBeFocused();
        await page.keyboard.press("Enter");
        await expect.poll(() => hook(page, (h) => h.selected())).toBe(third.name);
        await expect(inspectorEventId(page)).toHaveText(third.evidenceId);
        await expect(page.locator(`[data-row-button="${third.name}"]`)).toHaveAttribute("aria-pressed", "true");
        await expect(page.locator(`[data-row-button="${third.name}"]`)).toBeFocused();
        await page.keyboard.press("End");
        await expect(page.locator(`[data-row-button="${model.tensors[TENSORS - 1]!.name}"]`)).toBeFocused();
        await expect(page.locator('.x3d-table tbody [data-row-button][tabindex="0"]')).toHaveCount(1);

        // Size: largest first on the first click, then smallest first.
        const bytesHeader = page.locator('.x3d-table th[data-column="bytes"]');
        await bytesHeader.getByRole("button").click();
        await expect(bytesHeader).toHaveAttribute("aria-sort", "descending");
        const largest = [...model.tensors].sort((a, b) => b.bytes - a.bytes || a.index - b.index)[0]!;
        await expect(page.locator(".x3d-table tbody tr").first()).toHaveAttribute("data-row", largest.name);
        await bytesHeader.getByRole("button").click();
        await expect(bytesHeader).toHaveAttribute("aria-sort", "ascending");
        const smallest = [...model.tensors].sort((a, b) => a.bytes - b.bytes || a.index - b.index)[0]!;
        await expect(page.locator(".x3d-table tbody tr").first()).toHaveAttribute("data-row", smallest.name);
        await page.getByRole("button", { name: "File order", exact: true }).click();
        await expect(bytesHeader).not.toHaveAttribute("aria-sort", /.+/);
        await expect(page.locator(".x3d-table tbody tr").first()).toHaveAttribute("data-row", model.tensors[0]!.name);
        // Sorting never rebuilt the scene.
        expect((await hook(page, (h) => h.sceneStats()))!.allocations).toBe(2);
    });

    test("the view follows the replay cursor: cold layers, a faulting tensor's marker, and no flash with reduced motion", async ({ page }, testInfo) => {
        await openRecording(page, EVENTS);
        expect(await hook(page, (h) => h.faulted())).toEqual([]);
        expect(await hook(page, (h) => h.animating())).toBe(false);
        const layoutsAtEnd = (await hook(page, (h) => h.sceneStats()))!.layouts;

        // At the very first event X-ray has attached but mapped no model yet.
        await scrubTo(page, 0);
        await expect(page.locator('[data-notice="no-model"]')).toBeVisible();
        expect(await hook(page, (h) => [h.mode(), h.blockCount()])).toEqual(["empty", 0]);

        // Just after a per-tensor fault report (a main-stream event of the tick): those tensors are marked and flash.
        const faultEvent = EVENTS.find((e) => e.event_type === "xray.faults.tensors")!;
        expect(faultEvent.producer.stream).toBeUndefined();
        const faultedNames = (faultEvent.attributes as { tensors: { tensor: string; hard_faults: number }[] }).tensors.filter((t) => t.hard_faults > 0).map((t) => t.tensor);
        expect(faultedNames).toHaveLength(18);
        await scrubTo(page, scrubValueAfter(faultEvent));
        await expect.poll(() => hook(page, (h) => h.faulted().length)).toBe(faultedNames.length);
        expect(await hook(page, (h) => h.faulted())).toEqual(faultedNames);
        expect(await hook(page, (h) => h.blockCount())).toBe(TENSORS);
        await expect.poll(() => hook(page, (h) => h.animating())).toBe(true);
        const faultRow = page.locator(`.x3d-table tr[data-row="${faultedNames[0]!}"]`);
        await expect(faultRow.locator(".x3d-now")).toBeVisible();
        await expect(faultRow.locator(".x3d-now")).toHaveText("faulting now");
        await expect(page.locator("#x3d-summary")).toContainText(`${faultedNames.length} tensors faulted since X-ray's latest sample.`);
        await expect(page.locator("#view-xray3d")).not.toContainText("tick");
        await expect(page.getByRole("list", { name: "3D Memory legend" })).toContainText("Pin above a block: hard page faults since X-ray's latest sample at the cursor; the block also flashes");
        // The hover label and the selection readout use the same two words.
        await page.locator("#view-xray3d canvas").scrollIntoViewIfNeeded();
        const faultPoint = await hook(page, (h) => h.screenPoint(h.faulted()[0]!));
        expect(faultPoint).not.toBeNull();
        await page.mouse.move(faultPoint!.x, faultPoint!.y);
        await expect(page.locator(".x3d-hover")).toContainText("· faulting now");
        await page.mouse.click(faultPoint!.x, faultPoint!.y);
        await expect(page.locator(".x3d-selection")).toContainText("· faulting now");
        await page.locator(".x3d-selection").getByRole("button", { name: "Clear selection", exact: true }).click();
        await expect.poll(() => hook(page, (h) => h.selected())).toBeNull();
        await page.mouse.move(2, 2);
        await expect(page.locator(".x3d-hover")).toBeHidden();
        await page.locator("#view-xray3d canvas").scrollIntoViewIfNeeded();
        await shot(page, testInfo, "xray3d-faulting-dark");

        // Reduced motion: the marker stays, the flash and the render loop stop.
        await page.emulateMedia({ reducedMotion: "reduce" });
        await expect.poll(() => hook(page, (h) => [h.reducedMotion(), h.animating()])).toEqual([true, false]);
        await expect(page.locator(".x3d-motion")).toContainText("Reduced motion");
        // The legend names the flash only while there is one.
        await expect(page.getByRole("list", { name: "3D Memory legend" }).locator("li").filter({ hasText: "Pin above a block" })).toHaveText(
            "Pin above a block: hard page faults since X-ray's latest sample at the cursor",
        );
        await expect(faultRow.locator(".x3d-now")).toBeVisible();
        await page.emulateMedia({ reducedMotion: "no-preference" });
        await expect.poll(() => hook(page, (h) => h.animating())).toBe(true);

        // Leaving the tab stops rendering; coming back resumes.
        await page.getByRole("tab", { name: "Overview", exact: true }).click();
        await expect.poll(() => hook(page, (h) => h.animating())).toBe(false);
        await page.getByRole("tab", { name: "3D Memory", exact: true }).click();
        await expect.poll(() => hook(page, (h) => h.animating())).toBe(true);

        // Back at the end: nothing faults, and the two cold layers are resident again.
        await scrubTo(page, 1000);
        await expect.poll(() => hook(page, (h) => h.faulted().length)).toBe(0);
        await expect.poll(() => hook(page, (h) => h.animating())).toBe(false);
        // Scrubbing rewrote colours in place: the same table never needed new instance buffers.
        const stats = (await hook(page, (h) => h.sceneStats()))!;
        expect(stats.allocations).toBeLessThanOrEqual(4);
        expect(stats.layouts).toBeGreaterThan(layoutsAtEnd);
    });

    test("light theme, faulting blocks under 25% resident: the pin is drawn in its own colour over the red blocks", async ({ page }, testInfo) => {
        // A hand-modified copy of the fixture: the tensors of the first fault report come back at 10% resident, not 50%.
        const faultIndex = EVENTS.findIndex((e) => e.event_type === "xray.faults.tensors");
        const faultedNames = (EVENTS[faultIndex]!.attributes as { tensors: { tensor: string; hard_faults: number }[] }).tensors.filter((t) => t.hard_faults > 0).map((t) => t.tensor);
        const changeIndex = EVENTS.findIndex((e, i) => i > faultIndex && e.event_type === "xray.tensors.changed");
        const change = EVENTS[changeIndex]!;
        // The same tick: no residency sample lies between the fault report and the change.
        expect(EVENTS.slice(faultIndex, changeIndex).some((e) => e.event_type === "xray.residency.sample")).toBe(false);
        const changes = (change.attributes as { changes: { tensor: string; from: number; to: number }[] }).changes;
        expect(faultedNames.filter((name) => changes.some((c) => c.tensor === name))).toEqual(faultedNames);
        const low = EVENTS.map((e, i) =>
            i === changeIndex ? ({ ...e, attributes: { ...e.attributes, changes: changes.map((c) => (faultedNames.includes(c.tensor) ? { ...c, to: 0.1 } : c)) } } as ObservatoryEvent) : e,
        );
        const pinnedLow = buildXray3dView(low.slice(0, changeIndex + 1))
            .models[0]!.tensors.filter((t) => t.faultedNow && t.ratio > 0 && t.ratio < 0.25)
            .map((t) => t.name);
        expect(pinnedLow).toEqual(faultedNames);

        // Reduced motion: the pin alone marks the fault, so the picture is steady (no flash towards another colour).
        await page.emulateMedia({ reducedMotion: "reduce" });
        await openRecording(page, low, "theme=light", "xray-faulting-low.ndjson");
        await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
        await scrubTo(page, scrubValueAfter(change));
        await expect.poll(() => hook(page, (h) => h.faulted())).toEqual(faultedNames);
        expect(await hook(page, (h) => [h.reducedMotion(), h.animating()])).toEqual([true, false]);
        // The table says the same of such a block: under 25%, and faulting now.
        const row = page.locator(`.x3d-table tr[data-row="${pinnedLow[0]!}"]`);
        await expect(row.locator("td.x3d-resident .x3d-tone")).toHaveClass(/\bxray-low\b/);
        await expect(row.locator("td.x3d-resident")).toHaveText("10%");
        await expect(row.locator(".x3d-now")).toBeVisible();
        // The pin's colour is the attention token of the light theme, and not the red of the blocks under it.
        const attention = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--semantic-attention").trim().toLowerCase());
        const palette = (await hook(page, (h) => h.palette()))!;
        expect(palette.fault.toLowerCase()).toBe(attention);
        expect(palette.fault.toLowerCase()).not.toBe(palette.tones.low.toLowerCase());
        const canvas = page.locator("#view-xray3d canvas");
        await canvas.scrollIntoViewIfNeeded();
        await page.mouse.move(2, 2);
        const framesBefore = (await hook(page, (h) => h.frameStats()))!.frames;
        expect(framesBefore).toBeGreaterThan(0);
        await shot(page, testInfo, "xray3d-faulting-low-light");
        // A close-up of the pinned blocks.
        const box = (await canvas.boundingBox())!;
        const boxes = (await hook(page, (h) => h.faulted().map((id) => h.screenBox(id)))).filter((b): b is Rect => b !== null);
        expect(boxes).toHaveLength(faultedNames.length);
        const left = Math.max(box.x, Math.min(...boxes.map((b) => b.left)) - 30);
        const top = Math.max(box.y, Math.min(...boxes.map((b) => b.top)) - 60);
        const right = Math.min(box.x + box.width, Math.max(...boxes.map((b) => b.right)) + 30);
        const bottom = Math.min(box.y + box.height, Math.max(...boxes.map((b) => b.bottom)) + 30);
        expect(right - left).toBeGreaterThan(20);
        expect(bottom - top).toBeGreaterThan(20);
        await clipShot(page, testInfo, "xray3d-faulting-low-light-detail", { x: left, y: top, width: right - left, height: bottom - top });
    });

    test("without hard-fault tracing the hard-faults column, the hover label, the legend and the summary read not traced, never 0", async ({ page }, testInfo) => {
        const untraced = xrayFixtureEvents({ hardFaultTracing: false });
        expect(untraced.some((e) => e.event_type === "xray.faults.tensors" || e.event_type === "xray.faults.sample" || e.event_type === "xray.fault_tracing")).toBe(false);
        await openRecording(page, untraced, "", "xray-untraced.ndjson");
        expect(await hook(page, (h) => [h.mode(), h.blockCount(), h.rowCount(), h.faulted().length])).toEqual(["tensors", TENSORS, TENSORS, 0]);
        // Every row's hard-faults cell: the words, not a number and not a dash.
        const cells = page.locator(".x3d-table tbody tr td.x3d-faults > span:first-child");
        await expect(cells).toHaveCount(TENSORS);
        expect(new Set(await cells.allTextContents())).toEqual(new Set(["not traced"]));
        await expect(page.locator(".x3d-table tbody .x3d-now:visible")).toHaveCount(0);
        const untracedText = "Hard faults: not traced. Start sonder-xray elevated with --hard-faults to mark faulting blocks.";
        // The summary states the fact once; how to turn tracing on is the legend's sentence.
        await expect(page.locator("#x3d-summary")).toContainText(" Hard faults are not traced. The table below lists every tensor.");
        await expect(page.locator("#x3d-summary")).not.toContainText("--hard-faults");
        await expect(page.locator("#x3d-summary")).not.toContainText("faulted since");
        const legend = page.getByRole("list", { name: "3D Memory legend" });
        const untracedEntry = legend.locator('li[data-legend="untraced"]');
        await expect(untracedEntry).toHaveText(untracedText);
        // A sentence only: nothing is drawn for it, so it has no swatch (an unstyled one would be an empty square).
        await expect(untracedEntry.locator(".swatch")).toHaveCount(0);
        await expect(legend).not.toContainText("Pin above a block");
        // Every swatch the legend does show is drawn: it has a size and a background or a border.
        const blank = await legend.locator(".swatch").evaluateAll((els) =>
            els.filter((el) => {
                const css = getComputedStyle(el);
                const r = el.getBoundingClientRect();
                const painted = css.backgroundImage !== "none" || css.backgroundColor !== "rgba(0, 0, 0, 0)" || parseFloat(css.borderTopWidth) > 0;
                return r.width === 0 || r.height === 0 || !painted;
            }).length,
        );
        expect(blank).toBe(0);
        await expect(page.locator(".x3d-facts")).not.toContainText("hard-fault tracing");
        // Sorting by hard faults keeps the file order: there is nothing to order by.
        await page.locator('.x3d-table th[data-column="faults"]').getByRole("button").click();
        await expect(page.locator(".x3d-table tbody tr").first()).toHaveAttribute("data-row", TENSOR_NAMES[0]!);
        // The hover label and the selection readout say the same.
        await page.locator("#view-xray3d canvas").scrollIntoViewIfNeeded();
        const point = await hook(page, (h) => h.screenPoint("blk.5.ffn_up.weight"));
        expect(point).not.toBeNull();
        await page.mouse.move(point!.x, point!.y);
        await expect(page.locator(".x3d-hover")).toContainText("hard faults not traced");
        await page.mouse.click(point!.x, point!.y);
        await expect(page.locator(".x3d-selection")).toContainText("hard faults not traced");
        await page.mouse.move(2, 2);
        await shot(page, testInfo, "xray3d-tracing-off-dark");
    });

    test("mid-session two layers are cold: the table and the summary say so", async ({ page }, testInfo) => {
        await openRecording(page, EVENTS);
        // The first tick at whose end the read model has cold tensors (two layers of nine went cold).
        const ticks = EVENTS.filter((e) => e.event_type === "xray.faults.sample");
        const coldAt = (e: ObservatoryEvent) => buildXray3dView(EVENTS.slice(0, EVENTS.indexOf(e) + 1)).models[0]!.tensors.filter((t) => t.ratio <= 0.001);
        const at = ticks.find((e) => coldAt(e).length > 0)!;
        const cold = coldAt(at);
        expect(cold.length).toBe(18);
        await scrubTo(page, scrubValueAfter(at));
        await expect(page.locator("#x3d-summary")).toContainText("Resident share by tensor: 18 cold, ");
        const row = page.locator(`.x3d-table tr[data-row="${cold[0]!.name}"]`);
        await expect(row.locator(".x3d-resident")).toContainText("0%");
        await expect(row.locator(".x3d-tone")).toHaveClass(/xray-cold/);
        await page.locator("#view-xray3d canvas").scrollIntoViewIfNeeded();
        await shot(page, testInfo, "xray3d-cold-layers-dark");
    });

    test("an X-ray older than 0.2.0 (no tensor table): one slab per layer and a line saying what is missing", async ({ page }, testInfo) => {
        const older = olderRecording();
        expectContiguous(older);
        expect(older.length).toBeLessThan(EVENTS.length);
        const olderModel = buildXray3dView(older).models[0]!;
        expect([olderModel.tableState, olderModel.mode]).toEqual(["unsupported", "layers"]);
        await openRecording(page, older, "", "xray-older.ndjson");
        expect(await hook(page, (h) => [h.mode(), h.blockCount(), h.rowCount()])).toEqual(["layers", 12, 12]);
        const notice = page.locator('[data-notice="layers"]');
        await expect(notice).toHaveText("Per-tensor detail needs Sonder X-ray 0.2.0 or newer. This session carries per-layer residency only: one slab per layer.");
        await expect(notice.locator("strong")).toHaveText("Per-tensor detail needs Sonder X-ray 0.2.0 or newer.");
        await expect(page.locator(".x3d-notice")).toHaveCount(1);
        await expect(page.locator(".x3d-tensors h3")).toHaveText("Layers");
        await expect(page.locator(".x3d-table thead th")).toHaveCount(3);
        await expect(page.locator(".x3d-table tbody tr")).toHaveCount(12);
        await expect(page.locator("#x3d-summary")).toContainText("per-layer residency only, 12 layer cells");
        await expect(notice).toBeInViewport({ ratio: 1 });
        await shot(page, testInfo, "xray3d-older-producer-dark");
        // A slab opens the model's newest event.
        await page.locator('[data-row-button="layer-slot:3"]').click();
        await expect.poll(() => hook(page, (h) => h.selected())).toBe("layer-slot:3");
        await expect(inspectorEventId(page)).toHaveText(olderModel.latestEventId);
        await expect(page.locator(".x3d-selection")).toContainText("Selected layer 3");

        // The cursor moves to where that cell is not shown: the readout names it as the table did, and offers a way out.
        await scrubTo(page, 0);
        await expect(page.locator('[data-notice="no-model"]')).toBeVisible();
        const readout = page.locator(".x3d-selection");
        await expect(readout).toContainText("The selected layer cell (layer 3) is not in the model shown at the replay cursor.");
        await expect(readout).not.toContainText("layer-slot");
        await readout.getByRole("button", { name: "Clear selection", exact: true }).click();
        await expect.poll(() => hook(page, (h) => h.selected())).toBeNull();
        await expect(readout).toContainText("Select a block in the scene or a row of the table");
        // A tensor that goes out of view reads by its name too.
        await scrubTo(page, 1000);
        await page.locator('[data-row-button="layer-slot:5"]').click();
        await expect(readout).toContainText("Selected layer 5");
        await page.keyboard.press("Escape");
        await expect.poll(() => hook(page, (h) => h.selected())).toBeNull();
    });

    test("X-ray 0.2.0 with no tensor table in view yet: layers, and a line that the list is awaited, not that X-ray is too old", async ({ page }, testInfo) => {
        // The main stream from just after the last table part (a contiguous suffix, as a resume window gives it), every sample.
        const suffix = EVENTS.filter((e, i) => !isMain(e) || i > LAST_TABLE_PART);
        expectContiguous(suffix);
        expect(new Set(suffix.map((e) => e.producer.version))).toEqual(new Set(["0.2.0"]));
        expect(suffix.some((e) => e.event_type === "xray.model.tensors")).toBe(false);
        const model = buildXray3dView(suffix).models[0]!;
        expect([model.tableState, model.mode]).toEqual(["awaited", "layers"]);
        await openRecording(page, suffix, "", "xray-no-table-yet.ndjson");

        expect(await hook(page, (h) => [h.mode(), h.blockCount(), h.rowCount()])).toEqual(["layers", 12, 12]);
        const notice = page.locator('[data-notice="table-waiting"]');
        await expect(notice).toHaveText("Waiting for X-ray's tensor list. Per-layer residency is shown until it arrives (X-ray repeats the list every 60 s by default).");
        await expect(notice.locator("strong")).toHaveText("Waiting for X-ray's tensor list.");
        await expect(page.locator(".x3d-notice")).toHaveCount(1);
        await expect(page.locator("#view-xray3d .x3d-notices")).not.toContainText("0.2.0 or newer");
        await expect(page.locator(".x3d-tensors h3")).toHaveText("Layers");
        await page.locator("#view-xray3d canvas").scrollIntoViewIfNeeded();
        await shot(page, testInfo, "xray3d-waiting-for-list-dark");
    });

    test("X-ray 0.2.0 after dropped events: per-tensor blocks are hidden until the next complete list, and the line says why", async ({ page }, testInfo) => {
        // One main-stream event after the last table is missing; nothing is numbered again, so the hole is in the sequence.
        const dropped = EVENTS.findIndex((e, i) => i > LAST_TABLE_PART && isMain(e));
        expect(dropped).toBeGreaterThan(LAST_TABLE_PART);
        const gap = EVENTS.filter((_, i) => i !== dropped);
        const model = buildXray3dView(gap).models[0]!;
        expect([model.tableState, model.mode, model.tensors.length]).toEqual(["interrupted", "layers", 0]);
        await openRecording(page, gap, "", "xray-gap.ndjson");

        expect(await hook(page, (h) => [h.mode(), h.blockCount(), h.rowCount()])).toEqual(["layers", 12, 12]);
        const notice = page.locator('[data-notice="table-reset"]');
        await expect(notice).toHaveText(
            "Waiting for a complete tensor list from X-ray. The model was re-mapped, events were dropped, or the list is still arriving, so per-tensor blocks are hidden until X-ray sends the full list (every 60 s by default; in a recording, move the cursor forward).",
        );
        await expect(notice.locator("strong")).toHaveText("Waiting for a complete tensor list from X-ray.");
        await expect(page.locator(".x3d-notice")).toHaveCount(1);
        await page.locator("#view-xray3d canvas").scrollIntoViewIfNeeded();
        await shot(page, testInfo, "xray3d-waiting-for-complete-list-dark");

        // Before the hole the table is whole: the blocks are there and the line is gone.
        await scrubTo(page, scrubValueAfter(EVENTS[LAST_TABLE_PART]!));
        await expect.poll(() => hook(page, (h) => [h.mode(), h.blockCount()])).toEqual(["tensors", TENSORS]);
        await expect(page.locator(".x3d-notice")).toHaveCount(0);
    });

    test("a tensor table with a part missing is never drawn as complete", async ({ page }) => {
        // Every keyframe loses its second part, so no complete table exists anywhere in the recording. The events are
        // numbered again, so the sequence has no hole: only the missing part keeps the table from being used.
        const withHoles = EVENTS.filter((e) => !(e.event_type === "xray.model.tensors" && (e.attributes as { part: number }).part === 1));
        const partial = renumbered(withHoles);
        expect(partial.length).toBeLessThan(EVENTS.length);
        expect(partial.filter((e) => e.event_type === "xray.model.tensors").length).toBeGreaterThan(4);
        expectContiguous(partial);
        // The same events before numbering do have a hole (what the test must not depend on).
        const holes = withHoles.filter(isMain).map((e) => e.sequence);
        expect(holes.some((n, i) => i > 0 && n !== holes[i - 1]! + 1)).toBe(true);
        const model = buildXray3dView(partial).models[0]!;
        expect([model.tableState, model.tableComplete, model.mode, model.tensors.length]).toEqual(["interrupted", false, "layers", 0]);
        await openRecording(page, partial, "", "xray-partial.ndjson");

        const notice = page.locator('[data-notice="table-reset"]');
        await expect(notice).toContainText("Waiting for a complete tensor list from X-ray.");
        await expect(notice).toContainText("or the list is still arriving, so per-tensor blocks are hidden until X-ray sends the full list (every 60 s by default");
        // Not the "older X-ray" line: this X-ray does send tables.
        await expect(page.locator('[data-notice="layers"]')).toHaveCount(0);
        await expect(page.locator(".x3d-notice")).toHaveCount(1);
        expect(await hook(page, (h) => [h.mode(), h.blockCount(), h.rowCount()])).toEqual(["layers", 12, 12]);
        await expect(page.locator(".x3d-table tbody tr")).toHaveCount(12);
        await expect(page.locator('[data-row-button="blk.2.attn_q.weight"]')).toHaveCount(0);
        await expect(page.locator("#x3d-summary")).toContainText("per-layer residency only");
    });

    test("two models: a picker, the first model by default, and the user's choice kept while the cursor moves", async ({ page }) => {
        // A second synthetic X-ray producer with a smaller model (6 layers), interleaved with the first by time.
        const second = xrayFixtureEvents({ instanceId: "xr-0000000000b2", layers: 6, startMonoNs: EVENTS[0]!.mono_ns + 500_000 });
        const merged = [...EVENTS, ...second].sort((a, b) => a.mono_ns - b.mono_ns);
        const models = buildXray3dView(merged).models;
        expect(models.map((m) => m.tensorCount).sort((a, b) => a - b)).toEqual([6 * 9 + 3, TENSORS]);
        const first = models[0]!;
        const other = models[1]!;
        await openRecording(page, merged, "", "xray-two-models.ndjson");

        const picker = page.locator("#x3d-model");
        await expect(picker).toBeVisible();
        await expect(picker).toHaveAccessibleName("Model");
        await expect(picker).toHaveValue(first.key);
        // The same file on the same node: the producer instance tells the two apart.
        expect(await picker.locator("option").allTextContents()).toEqual(models.map((m) => `${MODEL_FILE} · synthetic-host · ${m.instance}`));
        // No mapping number is shown, so nothing explains one.
        expect(await picker.locator("option").evaluateAll((els) => els.map((el) => el.getAttribute("title")))).toEqual([null, null]);
        expect(await picker.getAttribute("title")).toBeNull();
        expect(await hook(page, (h) => [h.modelKey(), h.blockCount(), h.rowCount()])).toEqual([first.key, first.tensorCount, first.tensorCount]);

        await picker.selectOption(other.key);
        await expect.poll(() => hook(page, (h) => [h.modelKey(), h.blockCount(), h.rowCount()])).toEqual([other.key, other.tensorCount, other.tensorCount]);
        await expect(page.locator("#x3d-summary")).toContainText(`${other.tensorCount} tensors`);
        await expect(page.locator(".x3d-table tbody tr")).toHaveCount(other.tensorCount);

        // Along the recording the order of the models changes with every sample; the choice does not.
        for (const value of [300, 620, 1000]) {
            await scrubTo(page, value);
            await expect.poll(() => hook(page, (h) => [h.modelKey(), h.blockCount()])).toEqual([other.key, other.tensorCount]);
            await expect(picker).toHaveValue(other.key);
        }
    });

    test("two mappings with the same file name: told apart by ' · mapping N' in the picker, the summary and the Overview panel", async ({ page }, testInfo) => {
        // One producer, two mappings with the same model and model_file: 12 layers above 90% resident, 6 layers at about 60%.
        const twins = xrayFixtureEvents({ models: 2, sameName: true });
        const models = buildXray3dView(twins).models;
        expect(models.map((m) => [m.modelFile, m.instance])).toEqual([
            [MODEL_FILE, models[0]!.instance],
            [MODEL_FILE, models[0]!.instance],
        ]);
        const big = models.find((m) => m.mapping === 1)!;
        const small = models.find((m) => m.mapping === 2)!;
        expect([big.tensorCount, small.tensorCount]).toEqual([TENSORS, 6 * 9 + 3]);
        await openRecording(page, twins, "", "xray-same-name.ndjson");

        const picker = page.locator("#x3d-model");
        await expect(picker).toBeVisible();
        expect(await picker.locator("option").allTextContents()).toEqual(models.map((m) => `${MODEL_FILE} · mapping ${m.mapping} · synthetic-host`));
        // What the number is: on every entry that carries one, and on the closed picker that shows the chosen entry.
        expect(await picker.locator("option").evaluateAll((els) => els.map((el) => el.getAttribute("title")))).toEqual([MAPPING_TITLE, MAPPING_TITLE]);
        await expect(picker).toHaveAttribute("title", MAPPING_TITLE);
        // Each choice shows its own tensors, never a mix of the two tables.
        for (const m of [small, big]) {
            await picker.selectOption(m.key);
            await expect.poll(() => hook(page, (h) => [h.modelKey(), h.blockCount(), h.rowCount()])).toEqual([m.key, m.tensorCount, m.tensorCount]);
            await expect(page.locator("#x3d-summary")).toContainText(`${MODEL_FILE} · mapping ${m.mapping} on synthetic-host`);
            await expect(page.locator("#x3d-summary")).toContainText(`${m.tensorCount} tensors in ${m.layerCount} layers`);
            await expect(page.locator("#view-xray3d canvas")).toHaveAttribute("aria-label", `3D memory map of ${MODEL_FILE} · mapping ${m.mapping}`);
            await expect(page.locator(".x3d-table tbody tr")).toHaveCount(m.tensorCount);
        }
        // The smaller mapping is the less resident one: its numbers are its own.
        await picker.selectOption(small.key);
        await expect(page.locator(".x3d-facts")).toContainText(`${small.tensorCount} tensors`);
        const share = Math.round(small.residentRatio * 100);
        expect(share).toBeLessThan(90);
        await expect(page.locator(".x3d-facts")).toContainText(`(${share}%)`);
        await page.locator("#view-xray3d canvas").scrollIntoViewIfNeeded();
        await shot(page, testInfo, "xray3d-same-name-mappings-dark");

        // The flat Memory panel on Overview names the two the same way.
        await page.getByRole("tab", { name: "Overview", exact: true }).click();
        const heads = page.locator(".xray-model h3");
        await expect(heads).toHaveCount(2);
        const texts = await heads.allTextContents();
        expect(texts.map((t) => /^synthetic-xray-12l\.gguf · mapping ([12]) · /.exec(t)?.[1]).sort()).toEqual(["1", "2"]);
        expect(await heads.evaluateAll((els) => els.map((el) => el.getAttribute("title")))).toEqual([MAPPING_TITLE, MAPPING_TITLE]);
        await heads.first().scrollIntoViewIfNeeded();
        await shot(page, testInfo, "xray-overview-same-name-mappings-dark");
    });

    test("an unmapped model is shown as unmapped, not as live", async ({ page }, testInfo) => {
        const last = EVENTS[EVENTS.length - 1]!;
        const lastMain = [...EVENTS].reverse().find((e) => e.producer.stream !== "samples")!;
        // Hand-made for this test (the fixture never unmaps): the next event of the main stream, 1 ms after the last event.
        const unmapped: ObservatoryEvent = {
            ...lastMain,
            event_id: `${lastMain.producer.instance_id}-${lastMain.sequence + 1}`,
            sequence: lastMain.sequence + 1,
            event_type: "xray.model.unmapped",
            mono_ns: last.mono_ns + 1_000_000,
            // The fixture's only mapping has id 1; without the id the event would name another model.
            attributes: { model: "synthetic-xray-12l", model_file: MODEL_FILE, mapping: 1 },
        };
        const events = [...EVENTS, unmapped];
        expect(buildXray3dView(events).models.map((m) => m.unmapped)).toEqual([true]);
        await openRecording(page, events, "", "xray-unmapped.ndjson", 0);

        await expect(page.locator(".x3d-unmapped")).toBeVisible();
        await expect(page.locator(".x3d-unmapped")).toHaveText("unmapped");
        const notice = page.locator('[data-notice="unmapped"]');
        await expect(notice).toHaveText("The model file is no longer mapped. There are no tensors to show at the replay cursor; they return when the process maps the file again.");
        await expect(notice.locator("strong")).toHaveText("The model file is no longer mapped.");
        await expect(page.locator(".x3d-notice")).toHaveCount(1);
        // Nothing is coloured, so the key of the tones is not shown.
        await expect(page.locator(".x3d-key")).toBeHidden();
        // The canvas says why it is empty, in its middle; the GPU column stays beside the words.
        const note = page.locator("#view-xray3d .x3d-canvas-note");
        await expect(note).toBeVisible();
        await expect(note).toHaveText("Model file unmapped: no tensors to draw.");
        expect(await hook(page, (h) => [h.mode(), h.blockCount(), h.rowCount(), h.faulted().length])).toEqual(["empty", 0, 0, 0]);
        await expect(page.locator("#x3d-summary")).toHaveText(`${MODEL_FILE} on synthetic-host (synthetic data): unmapped at the replay cursor, so no tensors are drawn.`);
        // No resident share is stated for a file that is not mapped.
        await expect(page.locator("#x3d-summary")).not.toContainText("%");
        await expect(page.locator(".x3d-facts")).not.toContainText("resident");
        await expect(page.locator(".x3d-table tbody tr")).toHaveCount(0);
        await expect(page.locator(".x3d-table-empty")).toHaveText("Unmapped at the replay cursor: there are no tensors to list.");
        // The process's VRAM is still reported.
        await expect(page.locator(".x3d-gpu-item")).toHaveCount(1);
        // Its column stands alone in the scene, and the legend does not place it beside a model that is not drawn.
        const legend = page.getByRole("list", { name: "3D Memory legend" });
        await expect(legend.locator("li")).toHaveText(["Column: the process's VRAM (fill) against the adapter's dedicated memory (outline)"]);
        await page.locator("#view-xray3d canvas").scrollIntoViewIfNeeded();
        await shot(page, testInfo, "xray3d-unmapped-dark");

        // The recording opened unmapped, so where the blocks were is not known: the column stands beside a fixed room.
        const height = (b: { top: number; bottom: number } | null): number => (b ? b.bottom - b.top : NaN);
        const canvas = (await page.locator("#view-xray3d canvas").boundingBox())!;
        const alone = await hook(page, (h) => h.gpuBox(0));
        expect(alone, "the GPU column of the unmapped scene").not.toBeNull();
        expect(alone!.top).toBeGreaterThanOrEqual(canvas.y);
        expect(alone!.bottom).toBeLessThanOrEqual(canvas.y + canvas.height);
        // The words of the note are inside the canvas and not over the column.
        const words = await note.evaluate((el) => {
            const range = document.createRange();
            range.selectNodeContents(el);
            const r = range.getBoundingClientRect();
            return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
        });
        expect(words.right - words.left).toBeGreaterThan(100);
        expect(words.left).toBeGreaterThanOrEqual(canvas.x);
        expect(words.right).toBeLessThanOrEqual(canvas.x + canvas.width);
        expect(intersects(words, alone!), "the note's words over the GPU column").toBe(false);

        // One step back the file is still mapped: the model is live again.
        await scrubTo(page, 999);
        await expect.poll(() => hook(page, (h) => [h.mode(), h.blockCount()])).toEqual(["tensors", TENSORS]);
        await expect(page.locator(".x3d-unmapped")).toBeHidden();
        await expect(note).toBeHidden();
        await expect(page.locator(".x3d-facts")).toContainText("resident");
        await expect.poll(() => hook(page, (h) => h.frameStats()?.frames ?? 0)).toBeGreaterThan(0);
        const mapped = await hook(page, (h) => h.gpuBox(0));
        expect(mapped).not.toBeNull();
        // Unmapped, the column is about as large as beside the model, not fitted to the canvas (it was over four times as high).
        expect(height(alone)).toBeLessThanOrEqual(1.5 * height(mapped));
        expect(height(alone)).toBeGreaterThanOrEqual(0.5 * height(mapped));
        expect(height(mapped)).toBeLessThan(canvas.height / 2);
        // And about where it is beside the model: right of the middle, not in the middle of the canvas.
        expect(alone!.left).toBeGreaterThan(canvas.x + canvas.width / 2);
        expect(Math.abs(alone!.left - mapped!.left) / canvas.width).toBeLessThan(0.25);
        expect(Math.abs(alone!.top - mapped!.top) / canvas.height).toBeLessThan(0.25);

        // Forward again: now the model's own extent is known, and the column stays where and as large as it was.
        await scrubTo(page, 1000);
        await expect.poll(() => hook(page, (h) => [h.mode(), h.blockCount()])).toEqual(["empty", 0]);
        await expect(note).toHaveText("Model file unmapped: no tensors to draw.");
        await expect
            .poll(async () => {
                const again = await hook(page, (h) => h.gpuBox(0));
                return again === null ? Infinity : Math.max(Math.abs(height(again) / height(mapped) - 1), Math.abs(again.left - mapped!.left) / canvas.width, Math.abs(again.top - mapped!.top) / canvas.height);
            })
            .toBeLessThan(0.25);
        const again = (await hook(page, (h) => h.gpuBox(0)))!;
        expect(height(again)).toBeLessThanOrEqual(1.5 * height(mapped));
    });

    test("without WebGL 2 the table is the whole view", async ({ page }) => {
        await page.addInitScript(() => {
            const original = HTMLCanvasElement.prototype.getContext;
            HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...args: unknown[]) {
                if (type === "webgl2" || type === "webgl") {
                    return null;
                }
                return (original as (...a: unknown[]) => RenderingContext | null).call(this, type, ...args);
            } as typeof HTMLCanvasElement.prototype.getContext;
        });
        await openRecording(page, EVENTS);
        expect(await hook(page, (h) => [h.webgl, h.blockCount(), h.rowCount()])).toEqual([false, 0, TENSORS]);
        await expect(page.locator('[data-notice="webgl"]')).toContainText("WebGL 2 is unavailable");
        await expect(page.locator("#view-xray3d .x3d-canvas-wrap")).toBeHidden();
        await expect(page.locator("#view-xray3d .x3d-camera")).toBeHidden();
        await expect(page.locator(".x3d-table tbody tr")).toHaveCount(TENSORS);
        await expect(page.locator("#x3d-summary")).toContainText(`${TENSORS} tensors in 12 layers`);
        // The legend keeps the tones (the table uses them) and drops what only the scene has.
        const legend = page.getByRole("list", { name: "3D Memory legend" });
        await expect(legend).toContainText("Cold, not resident");
        await expect(legend).toContainText("90% or more resident");
        await expect(legend).not.toContainText("Block length");
        await expect(page.locator(".x3d-table th[data-column=\"bytes\"]")).toHaveText("Size");
        // The same evidence, through the table.
        const model = buildXray3dView(EVENTS).models[0]!;
        const target = model.tensors.find((t) => t.name === "blk.7.attn_q.weight")!;
        await page.locator(`[data-row-button="${target.name}"]`).click();
        await expect(inspectorEventId(page)).toHaveText(target.evidenceId);
        const row = page.locator(`.x3d-table tr[data-row="${target.name}"]`);
        await expect(row).toContainText("Q4_K");
        await expect(row).toContainText("8.0 MiB");
        await expect(row.locator(".x3d-resident")).toContainText(/^\d+%$/);
    });

    test("without WebGL 2 and with no model at the cursor the legend still lists the five resident tones", async ({ page }) => {
        await page.addInitScript(() => {
            const original = HTMLCanvasElement.prototype.getContext;
            HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...args: unknown[]) {
                if (type === "webgl2" || type === "webgl") {
                    return null;
                }
                return (original as (...a: unknown[]) => RenderingContext | null).call(this, type, ...args);
            } as typeof HTMLCanvasElement.prototype.getContext;
        });
        await openRecording(page, EVENTS);
        expect(await hook(page, (h) => h.webgl)).toBe(false);
        // At the very first event X-ray has attached but mapped no model yet: there is nothing to lay out.
        await scrubTo(page, 0);
        await expect(page.locator('[data-notice="no-model"]')).toBeVisible();
        expect(await hook(page, (h) => [h.mode(), h.rowCount(), h.colourBy()])).toEqual(["empty", 0, "resident"]);
        await expect(page.locator('[data-notice="webgl"]')).toContainText("WebGL 2 is unavailable");
        // The legend is shown and is the five tones, coldest first, each beside its swatch; nothing else is in it.
        const legend = page.getByRole("list", { name: "3D Memory legend" });
        await expect(legend).toBeVisible();
        expect(await legend.locator("li").allTextContents()).toEqual([
            "Cold, not resident",
            "Under 25% resident",
            "25% to under 50% resident",
            "50% to under 90% resident",
            "90% or more resident",
        ]);
        expect(await legend.locator("li .swatch").evaluateAll((els) => els.map((el) => /\bxray-(\w+)\b/.exec(el.className)?.[1] ?? ""))).toEqual(["cold", "low", "mid", "high", "full"]);
        await expect(legend.locator('li[data-legend="colour"]')).toHaveCount(0);
        await expect(legend.locator('li[data-legend="colour-note"]')).toHaveCount(0);
    });

    for (const viewport of [
        { width: 1440, height: 1000 },
        { width: 1024, height: 768 },
    ]) {
        test(`${viewport.width}x${viewport.height}: the view stays inside its column and its parts do not overlap`, async ({ page }, testInfo) => {
            await page.setViewportSize(viewport);
            await openRecording(page, EVENTS);
            await expect.poll(() => hook(page, (h) => h.frameStats()?.frames ?? 0)).toBeGreaterThan(0);
            const m = await page.evaluate(() => {
                const rect = (el: Element) => {
                    const r = el.getBoundingClientRect();
                    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
                };
                const root = document.querySelector("#view-xray3d .x3d")!;
                const column = document.querySelector(".split-main")!;
                const body = document.querySelector("#view-xray3d .x3d-body")!;
                const wrap = document.querySelector("#view-xray3d .x3d-canvas-wrap")!;
                const canvas = document.querySelector("#view-xray3d canvas")!;
                return {
                    page: { scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth },
                    column: { ...rect(column), scrollWidth: column.scrollWidth, clientWidth: column.clientWidth },
                    root: rect(root),
                    inspector: rect(document.getElementById("inspector")!),
                    wrap: rect(wrap),
                    canvas: rect(canvas),
                    // The stacked parts of the view, top to bottom, that are drawn.
                    parts: [document.querySelector("#view-xray3d .x3d-head")!, ...body.children]
                        .map((el) => ({ name: el.className, ...rect(el) }))
                        .filter((r) => r.height > 0),
                    labels: [...document.querySelectorAll("#view-xray3d .x3d-label")].map((el) => ({ id: (el as HTMLElement).dataset.label ?? "", text: el.textContent ?? "", ...rect(el) })),
                    key: rect(document.querySelector("#view-xray3d .x3d-key")!),
                    keyTitle: rect(document.querySelector("#view-xray3d .x3d-key-title")!),
                    keyItems: [...document.querySelectorAll("#view-xray3d .x3d-key li")].map((el) => rect(el)),
                    selection: rect(document.querySelector("#view-xray3d .x3d-selection")!),
                    legend: rect(document.querySelector("#view-xray3d .x3d-legend")!),
                    tableWrap: (() => {
                        const el = document.querySelector("#view-xray3d .x3d-table-wrap")!;
                        return { ...rect(el), scrollWidth: el.scrollWidth, clientWidth: el.clientWidth };
                    })(),
                };
            });
            // Tolerances are in pixels and independent of the font: nothing here is sized from text.
            expect(m.page.scrollWidth, "the page does not scroll sideways").toBeLessThanOrEqual(m.page.innerWidth);
            expect(m.column.scrollWidth, "the view column does not scroll sideways").toBeLessThanOrEqual(m.column.clientWidth + 1);
            expect(m.root.left).toBeGreaterThanOrEqual(m.column.left - 0.5);
            expect(m.root.right).toBeLessThanOrEqual(m.column.right + 0.5);
            // The Inspector is docked beside the view, not over it.
            expect(m.root.right).toBeLessThanOrEqual(m.inspector.left + 0.5);
            expect(m.parts.length).toBeGreaterThanOrEqual(6);
            for (let i = 0; i < m.parts.length; i += 1) {
                const part = m.parts[i]!;
                expect(part.left, `${part.name} starts inside the view`).toBeGreaterThanOrEqual(m.root.left - 0.5);
                expect(part.right, `${part.name} ends inside the view`).toBeLessThanOrEqual(m.root.right + 0.5);
                if (i > 0) {
                    expect(part.top, `${part.name} starts below ${m.parts[i - 1]!.name}`).toBeGreaterThanOrEqual(m.parts[i - 1]!.bottom - 0.5);
                }
            }
            // The canvas fills its box, and the box has a usable size at this viewport.
            expect(Math.abs(m.canvas.width - m.wrap.width)).toBeLessThanOrEqual(2.5);
            expect(Math.abs(m.canvas.height - m.wrap.height)).toBeLessThanOrEqual(2.5);
            expect(m.wrap.height).toBeGreaterThanOrEqual(300);
            expect(m.wrap.width).toBeGreaterThanOrEqual(360);
            // Scene labels are anchored inside the canvas box (their boxes are clipped by it, so only the anchors are checked).
            expect(m.labels.length).toBeGreaterThan(0);
            // The selection readout is directly under the canvas, above the legend.
            expect(m.selection.top).toBeGreaterThanOrEqual(m.wrap.bottom - 0.5);
            expect(m.selection.bottom).toBeLessThanOrEqual(m.legend.top + 0.5);

            // Row labels and the embeddings cap: the cap keeps its own label, and no row label is drawn over its block.
            await expect(page.locator('#view-xray3d .x3d-label[data-label="cap:embd"]')).toHaveText("embeddings");
            const boxes = await page.evaluate(() => {
                const h = window.__observatoryXray3d!;
                return { embd: h.screenBox("token_embd.weight"), blocks: h.blockIds().map((id) => h.screenBox(id)) };
            });
            expect(boxes.embd, "projected box of the embeddings block").not.toBeNull();
            const embd = boxes.embd!;
            expect(embd.right - embd.left).toBeGreaterThan(4);
            expect(embd.left).toBeGreaterThanOrEqual(m.canvas.left);
            expect(embd.bottom).toBeLessThanOrEqual(m.canvas.bottom);
            const rowLabels = m.labels.filter((l) => l.id.startsWith("row:"));
            expect(rowLabels.map((l) => [l.id, l.text])).toEqual([
                ["row:attn", "attn"],
                ["row:ffn", "ffn"],
                ["row:norm", "norm"],
            ]);
            for (const label of rowLabels) {
                expect(intersects(label, embd), `${label.id} over the embeddings block`).toBe(false);
                // Its whole text is inside the canvas box, not clipped by it.
                expect(label.left, label.id).toBeGreaterThanOrEqual(m.canvas.left);
            }
            const embdLabel = m.labels.find((l) => l.id === "cap:embd")!;
            expect(embdLabel.text).toBe("embeddings");
            for (const label of rowLabels) {
                expect(intersects(label, embdLabel), `${label.id} over the embeddings label`).toBe(false);
            }
            // Where the layers start and end is named at both sizes: the first and the last layer label are there
            // ("L11" is not dropped for touching "L10" or "output"), and so is the output cap's.
            const layerLabels = m.labels.filter((l) => l.id.startsWith("layer:"));
            const textOf = (id: string): string | undefined => m.labels.find((l) => l.id === id)?.text;
            expect([textOf("layer:0"), textOf("layer:11"), textOf("cap:output")]).toEqual(["L0", "L11", "output"]);
            // Every layer label is one of the model's twelve, shown once.
            expect(new Set(layerLabels.map((l) => l.id)).size).toBe(layerLabels.length);
            for (const l of layerLabels) expect(l.text, l.id).toBe(`L${l.id.slice("layer:".length)}`);
            if (viewport.width >= 1440) {
                expect(layerLabels.map((l) => l.id).sort()).toEqual(Array.from({ length: 12 }, (_, i) => `layer:${i}`).sort());
            } else {
                // The narrow canvas has two lines of layer labels; at most one label between the ends has no room.
                expect(layerLabels.length).toBeGreaterThanOrEqual(11);
            }
            // No layer label is drawn over another label, and each is inside the canvas box.
            const others = m.labels.filter((l) => !l.id.startsWith("row:"));
            for (const a of layerLabels) {
                expect(a.left, a.id).toBeGreaterThanOrEqual(m.canvas.left);
                expect(a.right, a.id).toBeLessThanOrEqual(m.canvas.right);
                expect(a.bottom, a.id).toBeLessThanOrEqual(m.canvas.bottom);
                for (const b of others) {
                    if (a.id !== b.id) expect(intersects(a, b), `${a.id} over ${b.id}`).toBe(false);
                }
            }

            // The key of the five tones is inside the canvas frame, bottom left, and covers no block and no label of the
            // default view.
            expect(m.key.width).toBeGreaterThan(100);
            expect(m.key.left).toBeGreaterThanOrEqual(m.wrap.left);
            expect(m.key.right).toBeLessThanOrEqual(m.wrap.right);
            expect(m.key.top).toBeGreaterThanOrEqual(m.wrap.top);
            expect(m.key.bottom).toBeLessThanOrEqual(m.wrap.bottom);
            expect(m.key.left - m.wrap.left).toBeLessThan(24);
            expect(m.wrap.bottom - m.key.bottom).toBeLessThan(24);
            expect(boxes.blocks).toHaveLength(TENSORS);
            expect(boxes.blocks.filter((b) => b === null || intersects(m.key, b)).length, "blocks under the colour key").toBe(0);
            expect(m.labels.filter((l) => intersects(m.key, l)).map((l) => l.id), "labels under the colour key").toEqual([]);
            // The key is one line high: its title and its five entries side by side.
            expect(m.keyItems).toHaveLength(5);
            const itemTops = m.keyItems.map((r) => r.top);
            expect(Math.max(...itemTops) - Math.min(...itemTops), "the key's entries are on one line").toBeLessThanOrEqual(1);
            expect(m.keyTitle.right, "the key's title is left of its first entry").toBeLessThanOrEqual(m.keyItems[0]!.left);
            expect(m.keyTitle.top).toBeLessThan(m.keyItems[0]!.bottom);
            expect(m.keyTitle.bottom).toBeGreaterThan(m.keyItems[0]!.top);
            expect(m.key.height, "the key is one line high").toBeLessThan(2 * m.keyItems[0]!.height + 4);
            // The table scrolls inside its own box, never sideways past the view.
            expect(m.tableWrap.right).toBeLessThanOrEqual(m.root.right + 0.5);
            // Where the seven columns do not fit, the count line says that the table scrolls sideways; where they fit, it does not.
            const overflows = m.tableWrap.scrollWidth > m.tableWrap.clientWidth + 1;
            expect(overflows, "the tensor table is wider than its box").toBe(viewport.width < 1440);
            await expect(page.locator("#view-xray3d .x3d-table-count")).toHaveText(
                new RegExp(`^${TENSORS} tensors · keyframe #\\d+ · file order${overflows ? SCROLL_CUE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : ""}$`),
            );

            // Every block of the model is framed: its top face projects inside the canvas.
            const outside = await page.evaluate(() => {
                const h = window.__observatoryXray3d!;
                const r = document.querySelector("#view-xray3d canvas")!.getBoundingClientRect();
                return h.blockIds().filter((id) => {
                    const p = h.screenPoint(id);
                    return !p || p.x < r.left || p.x > r.right || p.y < r.top || p.y > r.bottom;
                });
            });
            expect(outside, "blocks outside the canvas").toEqual([]);
            await page.locator("#view-xray3d canvas").scrollIntoViewIfNeeded();
            // With the canvas on screen, so is the whole key.
            await expect(page.locator("#view-xray3d .x3d-key")).toBeInViewport({ ratio: 1 });
            await shot(page, testInfo, `xray3d-layout-${viewport.width}x${viewport.height}`);
        });
    }

    for (const viewport of [
        { width: 1440, height: 1000 },
        { width: 1024, height: 768 },
    ]) {
        test(`${viewport.width}x${viewport.height}, layers mode: the slabs and the GPU column are in the middle of the canvas, top to bottom`, async ({ page }, testInfo) => {
            await page.setViewportSize(viewport);
            await openRecording(page, olderRecording(), "", "xray-older.ndjson");
            expect(await hook(page, (h) => [h.mode(), h.blockCount()])).toEqual(["layers", 12]);
            await expect.poll(() => hook(page, (h) => h.frameStats()?.frames ?? 0)).toBeGreaterThan(0);
            const canvas = (await page.locator("#view-xray3d canvas").boundingBox())!;
            const boxes = await hook(page, (h) => [...h.blockIds().map((id) => h.screenBox(id)), h.gpuBox(0)]);
            expect(boxes).toHaveLength(13);
            expect(boxes.every((b) => b !== null)).toBe(true);
            // The projected box of everything drawn: its middle is within 15% of the canvas height of the canvas's middle.
            const top = Math.min(...boxes.map((b) => b!.top));
            const bottom = Math.max(...boxes.map((b) => b!.bottom));
            expect(top).toBeGreaterThanOrEqual(canvas.y);
            expect(bottom).toBeLessThanOrEqual(canvas.y + canvas.height);
            const offset = ((top + bottom) / 2 - (canvas.y + canvas.height / 2)) / canvas.height;
            expect(Math.abs(offset), `content middle is ${(offset * 100).toFixed(1)}% of the canvas height below the canvas middle`).toBeLessThanOrEqual(CENTRE_TOLERANCE);
            // The three columns of the layers table fit its box at both sizes: nothing to scroll to, and no cue.
            const wrap = await page.locator("#view-xray3d .x3d-table-wrap").evaluate((el) => ({ scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }));
            expect(wrap.clientWidth).toBeGreaterThan(0);
            expect(wrap.scrollWidth).toBeLessThanOrEqual(wrap.clientWidth + 1);
            await expect(page.locator("#view-xray3d .x3d-table-count")).toHaveText("12 layer cells · file order");
            await page.locator("#view-xray3d canvas").scrollIntoViewIfNeeded();
            await shot(page, testInfo, `xray3d-layers-${viewport.width}x${viewport.height}`);
        });
    }

    test("1440x1000: a click in the scene shows its readout on screen, without scrolling", async ({ page }, testInfo) => {
        await page.setViewportSize({ width: 1440, height: 1000 });
        await openRecording(page, EVENTS);
        await expect.poll(() => hook(page, (h) => h.frameStats()?.frames ?? 0)).toBeGreaterThan(0);
        const scrollBefore = await page.evaluate(() => [window.scrollY, document.querySelector(".split-main")!.scrollTop]);
        const id = "blk.5.ffn_up.weight";
        // The block is on screen as the page loads: nothing is scrolled to reach it.
        const point = await hook(page, (h) => h.screenPoint("blk.5.ffn_up.weight"));
        expect(point).not.toBeNull();
        expect(point!.y).toBeLessThan(1000);
        await page.mouse.click(point!.x, point!.y);
        await expect.poll(() => hook(page, (h) => h.selected())).toBe(id);
        const readout = page.locator(".x3d-selection");
        await expect(readout).toContainText(`Selected ${id}`);
        await expect(readout).toBeInViewport({ ratio: 1 });
        await expect(readout.getByRole("button", { name: "Clear selection", exact: true })).toBeInViewport({ ratio: 1 });
        await expect(page.locator("#view-xray3d canvas")).toBeInViewport({ ratio: 1 });
        // The click scrolled nothing (the table scrolls inside its own box).
        expect(await page.evaluate(() => [window.scrollY, document.querySelector(".split-main")!.scrollTop])).toEqual(scrollBefore);
        await page.mouse.move(2, 2);
        await viewportShot(page, testInfo, "xray3d-selection-1440x1000");
    });

    test("1024x768, light theme: the scene and its colour key", async ({ page }, testInfo) => {
        await page.setViewportSize({ width: 1024, height: 768 });
        await openRecording(page, EVENTS, "theme=light");
        await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
        await expect.poll(() => hook(page, (h) => h.frameStats()?.frames ?? 0)).toBeGreaterThan(0);
        await page.locator("#view-xray3d canvas").scrollIntoViewIfNeeded();
        const key = page.getByRole("group", { name: "Block colour: resident share" });
        await expect(key).toBeVisible();
        // Text in the text role's colour on the opaque surface colour, whatever the scene draws behind it.
        const colors = await key.evaluate((el) => {
            const css = getComputedStyle(el);
            const root = getComputedStyle(document.documentElement);
            const probe = document.createElement("span");
            document.body.append(probe);
            const resolve = (token: string): string => {
                probe.style.color = root.getPropertyValue(token).trim();
                return getComputedStyle(probe).color;
            };
            const out = { color: css.color, background: css.backgroundColor, text: resolve("--color-text"), surface: resolve("--color-surface") };
            probe.remove();
            return out;
        });
        expect(colors.color).toBe(colors.text);
        expect(colors.background).toBe(colors.surface);
        await expect(page.locator('#view-xray3d .x3d-label[data-label="cap:embd"]')).toHaveText("embeddings");
        await shot(page, testInfo, "xray3d-light-1024x768");
    });

    test("1024x768: the table keeps a readable name column and scrolls sideways inside its own box", async ({ page }, testInfo) => {
        await page.setViewportSize({ width: 1024, height: 768 });
        await openRecording(page, EVENTS);
        await page.locator("#view-xray3d .x3d-tensors").scrollIntoViewIfNeeded();
        const t = await page.evaluate(() => {
            const wrap = document.querySelector("#view-xray3d .x3d-table-wrap")!;
            const root = document.querySelector("#view-xray3d .x3d")!.getBoundingClientRect();
            const names = [...wrap.querySelectorAll("tbody th.x3d-name")].map((el) => el.getBoundingClientRect());
            const rows = [...wrap.querySelectorAll("tbody tr")].map((el) => el.getBoundingClientRect().height);
            return {
                wrapRight: wrap.getBoundingClientRect().right,
                rootRight: root.right,
                scrollWidth: wrap.scrollWidth,
                clientWidth: wrap.clientWidth,
                nameWidth: Math.min(...names.map((r) => r.width)),
                tallestRow: Math.max(...rows),
                shortestRow: Math.min(...rows),
                pageScroll: document.documentElement.scrollWidth - window.innerWidth,
            };
        });
        // Seven columns: the name column is wide enough for a tensor name on one line (no name wraps, so every row is one line high).
        expect(t.nameWidth).toBeGreaterThanOrEqual(150);
        expect(t.tallestRow).toBeLessThan(t.shortestRow * 1.5);
        // What does not fit scrolls inside the table's box; the view and the page do not scroll sideways.
        expect(t.scrollWidth).toBeGreaterThanOrEqual(t.clientWidth);
        expect(t.wrapRight).toBeLessThanOrEqual(t.rootRight + 0.5);
        expect(t.pageScroll).toBeLessThanOrEqual(0);
        await expect(page.locator('.x3d-table th[data-column="bytes"]')).toHaveText("Size");
        // What the tab is for is in sight without scrolling the table sideways: the name, the resident share and the hard faults.
        const inSight = await page.evaluate(() => {
            const wrap = document.querySelector<HTMLElement>("#view-xray3d .x3d-table-wrap")!;
            const box = wrap.getBoundingClientRect();
            const left = box.left + wrap.clientLeft;
            const right = left + wrap.clientWidth;
            const inside = (el: Element): boolean => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.left >= left - 0.5 && r.right <= right + 0.5;
            };
            const row = wrap.querySelector("tbody tr")!;
            return {
                scrollLeft: wrap.scrollLeft,
                order: [...wrap.querySelectorAll("thead th")].map((th) => (th as HTMLElement).dataset.column),
                headers: ["name", "ratio", "faults"].map((c) => inside(wrap.querySelector(`thead th[data-column="${c}"]`)!)),
                cells: [inside(row.querySelector("th.x3d-name")!), inside(row.querySelector("td.x3d-resident")!), inside(row.querySelector("td.x3d-faults")!)],
            };
        });
        expect(inSight.scrollLeft).toBe(0);
        expect(inSight.order).toEqual(["name", "ratio", "faults", "bytes", "layer", "group", "type"]);
        expect(inSight.headers, "Tensor, Resident and Hard faults header cells inside the table's visible box").toEqual([true, true, true]);
        expect(inSight.cells, "the first row's name, resident and hard-faults cells inside the table's visible box").toEqual([true, true, true]);
        // The rest is reached by scrolling the table sideways, and the count line says so.
        const count = page.locator("#view-xray3d .x3d-table-count");
        const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        await expect(count).toHaveText(new RegExp(`^${TENSORS} tensors · keyframe #\\d+ · file order${escape(SCROLL_CUE)}$`));
        await shot(page, testInfo, "xray3d-table-1024x768");
        // The cue stays with another sort order, goes when the window is wide enough for every column, and comes back.
        await page.locator('.x3d-table th[data-column="name"]').getByRole("button").click();
        await expect(count).toHaveText(new RegExp(`^${TENSORS} tensors · keyframe #\\d+${escape(SCROLL_CUE)}$`));
        await page.setViewportSize({ width: 1440, height: 1000 });
        await expect(count).toHaveText(new RegExp(`^${TENSORS} tensors · keyframe #\\d+$`));
        expect(await page.locator("#view-xray3d .x3d-table-wrap").evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
        await page.setViewportSize({ width: 1024, height: 768 });
        await expect(count).toHaveText(new RegExp(`^${TENSORS} tensors · keyframe #\\d+${escape(SCROLL_CUE)}$`));
    });
});

/** The "Colour by" radio group of the tab's toolbar row, and one of its three options. */
function colourGroup(page: Page) {
    return page.getByRole("radiogroup", { name: "Colour by" });
}

function colourRadio(page: Page, name: "Resident" | "Hard faults" | "Last change") {
    return colourGroup(page).getByRole("radio", { name, exact: true });
}

async function colourBy(page: Page, name: "Resident" | "Hard faults" | "Last change"): Promise<void> {
    await colourRadio(page, name).check();
    await expect.poll(() => hook(page, (h) => h.colourBy())).toBe(name === "Resident" ? "resident" : name === "Hard faults" ? "faults" : "recency");
}

/** The tone classes of the flat Memory panel, coldest first (TONES, src/xray3d/tones.ts). */
const TONE_CLASS = ["cold", "low", "mid", "high", "full"] as const;

const NEEDS_FAULTS = "Needs X-ray started with --hard-faults";
const NEEDS_LIST = "Needs the per-tensor list (X-ray 0.2.0 or newer)";
/** The entries of each mode's key in the order shown: by value, smallest first. */
const RESIDENT_KEY = ["cold", "<25%", "25–49%", "50–89%", "90%+"];
const FAULT_KEY = ["none", "<25%", "25–49%", "50–89%", "90%+"];
const RECENCY_KEY = ["no change in view", "10 min+", "1–10 min", "10 s–1 min", "<10 s"];
/**
 * The tones of a key's swatches in the order shown. Resident lists the ramp as it is (red is "nearly all paged
 * out", green "resident"). Hard faults and Last change list its green before its red: red is the most faults and
 * the newest change, green the fewest and the oldest.
 */
const RAMP_TONES = ["cold", "low", "mid", "high", "full"];
const TURNED_TONES = ["cold", "full", "high", "mid", "low"];
const NO_TOTALS = "No hard-fault totals in view";
const RECENCY_LEAD = "Colour: time since the tensor's resident share last changed by 5 points or more, measured from X-ray's latest sample";
const SEVEN_COLUMNS = ["Tensor", "Resident", "Hard faults", "Size", "Layer", "Group", "Type"];

/** Per table row in display order: its id and the class of the swatch in the cell `cell` ("" when the swatch is not there). */
function swatches(page: Page, cell: "resident" | "faults" | "change"): Promise<[string, string][]> {
    return page
        .locator("#view-xray3d .x3d-table tbody tr")
        .evaluateAll((trs, c) => trs.map((tr) => [(tr as HTMLElement).dataset.row ?? "", tr.querySelector(`td.x3d-${c} > .x3d-tone`)?.className ?? ""] as [string, string]), cell);
}

/** Per entry of the key inside the canvas frame, in the order shown: its `data-tone` and the class of its swatch. */
function keyTones(page: Page): Promise<[string, string][]> {
    return page.locator("#view-xray3d .x3d-key li").evaluateAll((lis) => lis.map((li) => [(li as HTMLElement).dataset.tone ?? "", li.querySelector(".x3d-tone")?.className ?? ""] as [string, string]));
}

/** The tone index (a position in TONE_CLASS) the scene last drew each block in, in block order. */
function drawnTones(page: Page): Promise<number[]> {
    return hook(page, (h) => h.blockTones());
}

/**
 * `events` without the main stream up to the end of the first tensor list (every sample is kept): layers until the
 * second list, tensors after it. `early` is a scrubber value halfway to the second list, where the mode is layers.
 */
function afterFirstList(events: readonly ObservatoryEvent[]): { late: ObservatoryEvent[]; early: number } {
    const firstListEnd = events.findIndex((e, i) => e.event_type === "xray.model.tensors" && events[i + 1]?.event_type !== "xray.model.tensors");
    const lastPart = events.map((e) => e.event_type).lastIndexOf("xray.model.tensors");
    expect(firstListEnd).toBeGreaterThan(0);
    expect(firstListEnd).toBeLessThan(lastPart);
    const late = events.filter((e, i) => !isMain(e) || i > firstListEnd);
    expectContiguous(late);
    expect(buildXray3dView(late).models[0]!.mode).toBe("tensors");
    const first = late[0]!.mono_ns;
    const last = late[late.length - 1]!.mono_ns;
    const early = Math.floor((((events[lastPart]!.mono_ns - first) / (last - first)) * 1000) / 2);
    expect(early).toBeGreaterThan(50);
    expect(buildXray3dView(late.filter((e) => e.mono_ns <= first + ((last - first) * early) / 1000)).models[0]!.mode).toBe("layers");
    return { late, early };
}

/**
 * "Colour by" (Resident, Hard faults, Last change). All of this file ran on Windows Chromium on 2026-12-04; Linux
 * fonts are checked by CI.
 */
test.describe("3D Memory: Colour by", () => {
    test("Resident is the default, and the default view is the one the tab had before the switch", async ({ page }) => {
        await openRecording(page, EVENTS);
        const group = colourGroup(page);
        await expect(group).toBeVisible();
        expect(await group.locator("label").allTextContents()).toEqual(["Resident", "Hard faults", "Last change"]);
        await expect(colourRadio(page, "Resident")).toBeChecked();
        for (const name of ["Resident", "Hard faults", "Last change"] as const) {
            await expect(colourRadio(page, name)).toBeEnabled();
            await expect(colourRadio(page, name)).not.toHaveAttribute("title", /.+/);
        }
        expect(await hook(page, (h) => h.colourBy())).toBe("resident");
        // In the toolbar row above the canvas, between the model's facts and the camera buttons.
        expect(await group.evaluate((el) => [el.closest(".x3d-bar") !== null, el.parentElement?.previousElementSibling?.className, el.parentElement?.nextElementSibling?.className])).toEqual([
            true,
            "x3d-model",
            "x3d-camera",
        ]);
        await expect(page.locator("#view-xray3d .x3d-colour-status")).toHaveText("");
        // No option is disabled, so no reason is shown and no radio button has a description.
        await expect(page.locator("#view-xray3d .x3d-colour-reasons")).toHaveText("");
        await expect(page.locator("#view-xray3d .x3d-colour-reasons span")).toHaveCount(0);
        for (const name of ["Resident", "Hard faults", "Last change"] as const) {
            await expect(colourRadio(page, name)).not.toHaveAttribute("aria-describedby", /.+/);
        }
        // The key, the sentence under the title and the table are what they were.
        const key = page.getByRole("group", { name: "Block colour: resident share" });
        await expect(key.locator(".x3d-key-title")).toHaveText("Resident");
        expect(await key.locator("li").allTextContents()).toEqual(RESIDENT_KEY);
        expect(await keyTones(page)).toEqual(RAMP_TONES.map((t) => [t, `x3d-tone xray-${t}`]));
        await expect(page.getByRole("list", { name: "3D Memory legend" }).locator('li[data-legend="colour"]')).toHaveCount(0);
        await expect(key.locator(".x3d-key-note")).toBeHidden();
        await expect(page.locator("#view-xray3d .x3d-lede")).toHaveText(
            "One block per tensor of the model file, coloured by how much of it is resident in RAM at the replay cursor (Sonder X-ray).",
        );
        expect(await page.locator(".x3d-table thead th").allTextContents()).toEqual(SEVEN_COLUMNS);
        const model = buildXray3dView(EVENTS).models[0]!;
        const rows = buildRows(model);
        const scale = colourScale("resident", model, rows);
        expect(await swatches(page, "resident")).toEqual(rows.map((r) => [r.id, `x3d-tone xray-${TONE_CLASS[rowTone(r, scale)]}`]));
        expect((await swatches(page, "faults")).every(([, cls]) => cls === "")).toBe(true);
        // Each block is drawn in its row's tone.
        expect(await drawnTones(page)).toEqual(rows.map((r) => rowTone(r, scale)));
        await expect(page.locator("#x3d-summary")).not.toContainText("Colour by");
    });

    test("Hard faults: the key's heading, the table's swatches, the hover label, the readout and the hook follow; the scene is recoloured in place", async ({ page }, testInfo) => {
        await openRecording(page, EVENTS);
        const model = buildXray3dView(EVENTS).models[0]!;
        const rows = buildRows(model);
        const scale = colourScale("faults", model, rows);
        expect(scale.faultMax).toBeGreaterThan(0);
        const busiest = rows.find((r) => r.faults === scale.faultMax)!;
        const quiet = rows.find((r) => r.faults === 0)!;
        const before = (await hook(page, (h) => h.sceneStats()))!;

        await colourBy(page, "Hard faults");
        await expect(colourRadio(page, "Hard faults")).toBeChecked();
        const key = page.getByRole("group", { name: "Block colour: hard faults against the model's busiest tensor" });
        await expect(key).toBeVisible();
        await expect(key.locator(".x3d-key-title")).toHaveText(`Hard faults (max ${scale.faultMax})`);
        // In value order, each label beside the swatch of its tone: the green beside "<25%", the red beside "90%+".
        expect(await key.locator("li").allTextContents()).toEqual(FAULT_KEY);
        expect(await keyTones(page)).toEqual(TURNED_TONES.map((t) => [t, `x3d-tone xray-${t}`]));
        await expect(key.locator(".x3d-key-note")).toBeHidden();
        await expect(page.getByRole("group", { name: "Block colour: resident share" })).toHaveCount(0);
        await expect(page.getByRole("list", { name: "3D Memory legend" }).locator('li[data-legend="colour"]')).toHaveText(
            `Colour: hard faults against the model's busiest tensor (max ${scale.faultMax})`,
        );

        // The table: the same seven columns, each row's swatch beside its hard faults, in the tone of its total.
        expect(await page.locator(".x3d-table thead th").allTextContents()).toEqual(SEVEN_COLUMNS);
        expect(await swatches(page, "faults")).toEqual(rows.map((r) => [r.id, `x3d-tone xray-${TONE_CLASS[rowTone(r, scale)]}`]));
        expect((await swatches(page, "resident")).every(([, cls]) => cls === "")).toBe(true);
        // The busiest tensor is the ramp's red, as "under 25% resident" is: the end the reader should look at.
        expect(rowTone(busiest, scale)).toBe(1);
        expect(rowTone(quiet, scale)).toBe(0);
        // Every row has a total in this recording, so tone 0 is "none" without "or no total".
        expect(scale.faultsUnknown).toBe(0);
        // Each block is drawn in its row's tone of this mode.
        await expect.poll(() => drawnTones(page)).toEqual(rows.map((r) => rowTone(r, scale)));
        const busiestRow = page.locator(`.x3d-table tr[data-row="${busiest.id}"]`);
        await expect(busiestRow.locator("td.x3d-faults > .x3d-tone")).toHaveClass(/\bxray-low\b/);
        await expect(page.locator(`.x3d-table tr[data-row="${quiet.id}"] td.x3d-faults > .x3d-tone`)).toHaveClass(/\bxray-cold\b/);
        // The resident share is still a number in its own column.
        await expect(busiestRow.locator("td.x3d-resident")).toHaveText(/^(<1|\d+)%$/);

        // The scene: every block written again where its tone changed, no new layout and no new buffers.
        const after = (await hook(page, (h) => h.sceneStats()))!;
        expect(after.colorWrites).toBeGreaterThan(before.colorWrites);
        expect([after.layouts, after.allocations]).toEqual([before.layouts, before.allocations]);
        expect(await hook(page, (h) => h.blockCount())).toBe(TENSORS);

        await expect(page.locator("#x3d-summary")).toContainText(` Colour by hard faults (max ${scale.faultMax}): none: `);
        await expect(page.locator("#view-xray3d .x3d-lede")).toContainText("coloured by its cumulative hard faults");

        // Hover: the swatch is the block's colour in this mode.
        await page.locator("#view-xray3d canvas").scrollIntoViewIfNeeded();
        const point = await hook(page, (h) => h.screenPoint(h.blockIds()[0]!));
        expect(point).not.toBeNull();
        const first = rows[0]!;
        await page.mouse.move(point!.x, point!.y);
        const label = page.locator(".x3d-hover");
        await expect(label).toContainText(first.name);
        await expect(label.locator(".x3d-tone")).toHaveClass(new RegExp(`\\bxray-${TONE_CLASS[rowTone(first, scale)]}\\b`));
        // The readout states all three facts as text, whatever the mode.
        await page.locator(`[data-row-button="${busiest.id}"]`).click();
        const readout = page.locator(".x3d-selection");
        await expect(readout).toContainText(`Selected ${busiest.name}`);
        await expect(readout).toContainText(/resident (<1|\d+)% \(/);
        await expect(readout).toContainText(`, 90% or more of the model's maximum of ${scale.faultMax}`);
        await expect(readout).toContainText(/last residency change .+ ago|no residency change in view/);
        await page.mouse.move(2, 2);
        await page.locator("#view-xray3d canvas").scrollIntoViewIfNeeded();
        await shot(page, testInfo, "xray3d-colour-faults-dark");

        // Back to Resident: the key and the swatches are the old ones.
        await colourBy(page, "Resident");
        await expect(page.getByRole("group", { name: "Block colour: resident share" }).locator(".x3d-key-title")).toHaveText("Resident");
        expect((await swatches(page, "faults")).every(([, cls]) => cls === "")).toBe(true);
        await expect(readout).toContainText(`hard faults ${busiest.faults}`);
        await expect(readout).not.toContainText("of the model's maximum");
    });

    test("Last change: an eighth table column with the age, sortable, and the key of the five time ranges", async ({ page }, testInfo) => {
        await openRecording(page, EVENTS);
        const model = buildXray3dView(EVENTS).models[0]!;
        const rows = buildRows(model);
        const scale = colourScale("recency", model, rows);
        const changed = rows.filter((r) => r.lastChangeNs !== null);
        expect(changed.length).toBeGreaterThan(0);
        expect(changed.length).toBeLessThan(rows.length);

        await colourBy(page, "Last change");
        const key = page.getByRole("group", { name: "Block colour: time since the last residency change" });
        await expect(key.locator(".x3d-key-title")).toHaveText("Last residency change");
        // From the oldest (green) to the newest (red), after "no change in view".
        expect(await key.locator("li").allTextContents()).toEqual(RECENCY_KEY);
        expect(await keyTones(page)).toEqual(TURNED_TONES.map((t) => [t, `x3d-tone xray-${t}`]));
        // The rule that dates a change is said in the legend (the key takes no pointer, so it has no tooltip).
        await expect(page.getByRole("list", { name: "3D Memory legend" }).locator('li[data-legend="colour"]')).toHaveText(RECENCY_LEAD);
        await expect.poll(() => drawnTones(page)).toEqual(rows.map((r) => rowTone(r, scale)));
        // The newest change in view is under 10 s old at the end of the recording: the red tone.
        const newestTone = Math.min(...changed.map((r) => rowTone(r, scale)));
        expect(newestTone).toBe(1);
        expect(await page.locator(".x3d-table thead th").allTextContents()).toEqual(["Tensor", "Last change", "Resident", "Hard faults", "Size", "Layer", "Group", "Type"]);
        expect(await hook(page, (h) => h.rowCount())).toBe(TENSORS);
        expect(await swatches(page, "change")).toEqual(rows.map((r) => [r.id, `x3d-tone xray-${TONE_CLASS[rowTone(r, scale)]}`]));
        const cells = page.locator(".x3d-table tbody td.x3d-change > span:last-child");
        await expect(cells).toHaveCount(TENSORS);
        expect(await cells.allTextContents()).toEqual(rows.map((r) => changeText(r, scale)));
        expect(new Set(rows.map((r) => changeText(r, scale))).has("no change in view")).toBe(true);
        await expect(page.locator("#view-xray3d")).not.toContainText(/never|no change seen/i);
        await expect(page.locator("#x3d-summary")).toContainText(" Colour by last residency change: no change in view: ");

        // Newest first on the first click; a tensor without a change in view comes last either way.
        const header = page.locator('.x3d-table th[data-column="change"]');
        await header.getByRole("button").click();
        await expect(header).toHaveAttribute("aria-sort", "descending");
        const newest = [...changed].sort((a, b) => b.lastChangeNs! - a.lastChangeNs! || a.index - b.index)[0]!;
        await expect(page.locator(".x3d-table tbody tr").first()).toHaveAttribute("data-row", newest.id);
        await expect(page.locator(".x3d-table tbody tr").last().locator("td.x3d-change > span:last-child")).toHaveText("no change in view");
        await page.locator("#view-xray3d canvas").scrollIntoViewIfNeeded();
        await shot(page, testInfo, "xray3d-colour-last-change-dark");

        // Leaving the mode takes the column away, and the sort that was by it goes back to the file's order.
        await colourBy(page, "Resident");
        expect(await page.locator(".x3d-table thead th").allTextContents()).toEqual(SEVEN_COLUMNS);
        await expect(page.locator(".x3d-table tbody tr").first()).toHaveAttribute("data-row", TENSOR_NAMES[0]!);
        await expect(page.getByRole("button", { name: "File order", exact: true })).toBeHidden();
    });

    test("a session without fault totals: Hard faults is disabled and its title says what it needs", async ({ page }) => {
        const untraced = xrayFixtureEvents({ hardFaultTracing: false });
        await openRecording(page, untraced, "", "xray-untraced.ndjson");
        const faults = colourRadio(page, "Hard faults");
        await expect(faults).toBeDisabled();
        await expect(faults).toHaveAttribute("title", NEEDS_FAULTS);
        await expect(colourGroup(page).locator('label[data-colour="faults"]')).toHaveAttribute("title", NEEDS_FAULTS);
        // The reason is on the page for everyone, not only in a tooltip: one muted line under the control, which the
        // disabled radio button names as its description. It is not a live region.
        const reasons = page.locator("#view-xray3d .x3d-colour-reasons");
        await expect(reasons.locator("span")).toHaveText(["Hard faults: needs X-ray started with --hard-faults."]);
        await expect(page.locator("#x3d-colour-reason-faults")).toBeVisible();
        await expect(faults).toHaveAttribute("aria-describedby", "x3d-colour-reason-faults");
        await expect(faults).toHaveAccessibleDescription("Hard faults: needs X-ray started with --hard-faults.");
        expect(await reasons.evaluate((el) => [el.getAttribute("role"), el.getAttribute("aria-live"), el.closest("[aria-live], [role=status], [role=alert]") === null])).toEqual([null, null, true]);
        expect(await reasons.evaluate((el) => [el.parentElement?.className, el.previousElementSibling?.className, el.nextElementSibling?.className])).toEqual([
            "x3d-colour",
            "x3d-colour-by",
            "muted small x3d-colour-status",
        ]);
        await expect(colourRadio(page, "Last change")).not.toHaveAttribute("aria-describedby", /.+/);
        await expect(colourRadio(page, "Resident")).toBeChecked();
        await expect(colourRadio(page, "Last change")).toBeEnabled();
        // Nothing was chosen, so nothing fell back and nothing is said.
        await expect(page.locator("#view-xray3d .x3d-colour-status")).toHaveText("");
        await colourGroup(page).locator('label[data-colour="faults"]').click({ force: true });
        expect(await hook(page, (h) => h.colourBy())).toBe("resident");
        // The arrow keys pass over it.
        await colourRadio(page, "Resident").focus();
        await page.keyboard.press("ArrowRight");
        await expect(colourRadio(page, "Last change")).toBeChecked();
        await expect.poll(() => hook(page, (h) => h.colourBy())).toBe("recency");
        await expect(faults).toBeDisabled();
    });

    test("keyboard: the group is one Tab stop and the arrow keys move the choice", async ({ page }) => {
        await openRecording(page, EVENTS);
        await colourRadio(page, "Resident").focus();
        await page.keyboard.press("ArrowRight");
        await expect(colourRadio(page, "Hard faults")).toBeChecked();
        await expect(colourRadio(page, "Hard faults")).toBeFocused();
        await expect.poll(() => hook(page, (h) => h.colourBy())).toBe("faults");
        // The keyboard ring is the app's focus outline; the glow of a focused text field is not drawn round a radio button.
        expect(
            await colourRadio(page, "Hard faults").evaluate((el) => {
                const css = getComputedStyle(el);
                return [el.matches(":focus-visible"), css.outlineStyle, css.outlineWidth, css.boxShadow];
            }),
        ).toEqual([true, "solid", "2px", "none"]);
        await page.keyboard.press("ArrowDown");
        await expect(colourRadio(page, "Last change")).toBeFocused();
        await expect.poll(() => hook(page, (h) => h.colourBy())).toBe("recency");
        // Past the last option it starts over, and back again.
        await page.keyboard.press("ArrowRight");
        await expect(colourRadio(page, "Resident")).toBeChecked();
        await expect.poll(() => hook(page, (h) => h.colourBy())).toBe("resident");
        await page.keyboard.press("ArrowLeft");
        await expect(colourRadio(page, "Last change")).toBeChecked();
        await expect.poll(() => hook(page, (h) => h.colourBy())).toBe("recency");
        // One Tab stop: Tab leaves the group, Shift+Tab comes back to the checked option.
        await page.keyboard.press("Tab");
        expect(await page.evaluate(() => document.activeElement?.closest(".x3d-colour-by") ?? null)).toBeNull();
        await page.keyboard.press("Shift+Tab");
        await expect(colourRadio(page, "Last change")).toBeFocused();
    });

    test("the choice survives a scrub, with a selection: away from the model and back", async ({ page }) => {
        await openRecording(page, EVENTS);
        const model = buildXray3dView(EVENTS).models[0]!;
        const max = colourScale("faults", model, buildRows(model)).faultMax;
        await colourBy(page, "Hard faults");
        await page.locator('[data-row-button="blk.2.attn_q.weight"]').click();
        await expect(page.locator(".x3d-selection")).toContainText("Selected blk.2.attn_q.weight");
        const title = page.locator("#view-xray3d .x3d-key-title");
        await expect(title).toHaveText(`Hard faults (max ${max})`);

        // No model at the very first event: nothing is coloured, the choice stands and nothing is said.
        await scrubTo(page, 0);
        await expect(page.locator('[data-notice="no-model"]')).toBeVisible();
        expect(await hook(page, (h) => [h.mode(), h.colourBy()])).toEqual(["empty", "faults"]);
        await expect(colourRadio(page, "Hard faults")).toBeChecked();
        await expect(page.locator("#view-xray3d .x3d-colour-status")).toHaveText("");

        // Mid-session, before and after the first fault report: still Hard faults, with the maximum of that cursor.
        const faultEvent = EVENTS.find((e) => e.event_type === "xray.faults.tensors")!;
        await scrubTo(page, Math.max(1, scrubValueAfter(faultEvent) - 40));
        await expect.poll(() => hook(page, (h) => [h.mode(), h.colourBy()])).toEqual(["tensors", "faults"]);
        await expect(title).toHaveText(/^Hard faults \(max \d+\)$/);
        await scrubTo(page, scrubValueAfter(faultEvent));
        await expect.poll(() => hook(page, (h) => h.faulted().length)).toBeGreaterThan(0);
        expect(await hook(page, (h) => h.colourBy())).toBe("faults");
        await expect(title).toHaveText(/^Hard faults \(max [1-9]\d*\)$/);
        await expect(page.locator(".x3d-selection")).toContainText("Selected blk.2.attn_q.weight");

        // And back at the end: the mode, the maximum and the selection are the ones from before.
        await scrubTo(page, 1000);
        await expect(title).toHaveText(`Hard faults (max ${max})`);
        expect(await hook(page, (h) => [h.colourBy(), h.selected()])).toEqual(["faults", "blk.2.attn_q.weight"]);
        await expect(colourRadio(page, "Hard faults")).toBeChecked();
    });

    test("a chosen mode whose data goes away falls back to Resident, says so once, and returns with the data", async ({ page }) => {
        // The main stream from just after the first tensor list, every sample: layers until the second list, tensors after it.
        const { late, early } = afterFirstList(EVENTS);

        await openRecording(page, late, "", "xray-late-list.ndjson");
        expect(await hook(page, (h) => h.mode())).toBe("tensors");
        await colourBy(page, "Last change");
        const changeHeader = page.locator('.x3d-table th[data-column="change"]');
        await changeHeader.getByRole("button").click();
        await expect(changeHeader).toHaveAttribute("aria-sort", "descending");
        const fileOrder = page.getByRole("button", { name: "File order", exact: true });
        await expect(fileOrder).toBeVisible();
        const sortedFirst = await page.locator(".x3d-table tbody tr").first().getAttribute("data-row");
        expect(sortedFirst).not.toBe(TENSOR_NAMES[0]);
        const status = page.locator("#view-xray3d .x3d-colour-status");
        await expect(status).toHaveAttribute("role", "status");
        await expect(status).toHaveText("");

        await scrubTo(page, early);
        await expect.poll(() => hook(page, (h) => [h.mode(), h.colourBy()])).toEqual(["layers", "resident"]);
        await expect(status).toHaveText("Last change is not available at the replay cursor: needs the per-tensor list (X-ray 0.2.0 or newer). Showing Resident until the data returns.");
        await expect(colourRadio(page, "Last change")).toBeDisabled();
        await expect(colourRadio(page, "Last change")).toHaveAttribute("title", NEEDS_LIST);
        // The status line gives the reason, so the option has no line of its own under the control (the reason is on
        // the page once) and the disabled radio button names the status line as its description.
        await expect(page.locator("#x3d-colour-reason-recency")).toHaveCount(0);
        expect(((await page.locator("#view-xray3d .x3d-colour").textContent()) ?? "").split("needs the per-tensor list").length - 1).toBe(1);
        await expect(status).toHaveAttribute("id", "x3d-colour-status");
        await expect(colourRadio(page, "Last change")).toHaveAttribute("aria-describedby", "x3d-colour-status");
        await expect(colourRadio(page, "Last change")).toHaveAccessibleDescription(
            "Last change is not available at the replay cursor: needs the per-tensor list (X-ray 0.2.0 or newer). Showing Resident until the data returns.",
        );
        await expect(colourRadio(page, "Resident")).toBeChecked();
        await expect(page.locator("#view-xray3d .x3d-key-title")).toHaveText("Resident");
        expect(await page.locator(".x3d-table thead th").allTextContents()).toEqual(["Layers", "Resident", "Hard faults"]);
        // The column the table was sorted by is away with its mode: the layers are in their own order meanwhile.
        await expect(fileOrder).toBeHidden();
        // Said once: the line is not written again while the cursor moves inside the stretch without the list.
        await status.evaluate((el) => {
            const w = window as unknown as { __statusWrites: number };
            w.__statusWrites = 0;
            new MutationObserver((records) => {
                w.__statusWrites += records.length;
            }).observe(el, { childList: true, characterData: true, subtree: true });
        });
        await scrubTo(page, early + 20);
        await scrubTo(page, early - 20);
        await expect.poll(() => hook(page, (h) => h.colourBy())).toBe("resident");
        expect(await page.evaluate(() => (window as unknown as { __statusWrites: number }).__statusWrites)).toBe(0);

        // The list is back: so are the mode and the sort by its column, without a click; the two lines are gone.
        await scrubTo(page, 1000);
        await expect.poll(() => hook(page, (h) => [h.mode(), h.colourBy()])).toEqual(["tensors", "recency"]);
        await expect(status).toHaveText("");
        await expect(page.locator("#view-xray3d .x3d-colour-reasons")).toHaveText("");
        await expect(colourRadio(page, "Last change")).toBeChecked();
        await expect(colourRadio(page, "Last change")).toBeEnabled();
        await expect(colourRadio(page, "Last change")).not.toHaveAttribute("aria-describedby", /.+/);
        await expect(page.locator("#view-xray3d .x3d-key-title")).toHaveText("Last residency change");
        await expect(changeHeader).toHaveAttribute("aria-sort", "descending");
        await expect(fileOrder).toBeVisible();
        await expect(page.locator(".x3d-table tbody tr").first()).toHaveAttribute("data-row", sortedFirst!);

        // In the stretch without the list a click on Resident makes Resident the choice: it stays when the list returns,
        // and the sort by the column of the mode the user left is not kept.
        await scrubTo(page, early);
        await expect.poll(() => hook(page, (h) => h.colourBy())).toBe("resident");
        await colourRadio(page, "Resident").click();
        await expect(status).toHaveText("");
        // Nothing has fallen back now, so the disabled option has its own line again, and that line is its description.
        await expect(page.locator("#x3d-colour-reason-recency")).toHaveText("Last change: needs the per-tensor list (X-ray 0.2.0 or newer).");
        await expect(page.locator("#x3d-colour-reason-recency")).toBeVisible();
        await expect(colourRadio(page, "Last change")).toHaveAttribute("aria-describedby", "x3d-colour-reason-recency");
        await scrubTo(page, 1000);
        await expect.poll(() => hook(page, (h) => h.mode())).toBe("tensors");
        expect(await hook(page, (h) => h.colourBy())).toBe("resident");
        await expect(fileOrder).toBeHidden();
        await expect(page.locator(".x3d-table tbody tr").first()).toHaveAttribute("data-row", TENSOR_NAMES[0]!);
    });

    test("tracing on, totals on some tensors only and on none before the second list: 'none or no total', a count of its own, and a fallback that says no totals are in view", async ({ page }, testInfo) => {
        // A hand-modified copy of the fixture: the rows of the first tensor list carry no fault totals, and those of
        // the second carry them for every other tensor only. No event is left out, so the sequence has no hole.
        const strip = (t: Record<string, unknown>): Record<string, unknown> => {
            const copy = { ...t };
            delete copy.hard_faults_total;
            delete copy.hard_fault_bytes_total;
            return copy;
        };
        const firstSeq = (EVENTS.find((e) => e.event_type === "xray.model.tensors")!.attributes as { table_seq: number }).table_seq;
        const partial = EVENTS.map((e) => {
            if (e.event_type !== "xray.model.tensors") {
                return e;
            }
            const a = e.attributes as { table_seq: number; tensors: Record<string, unknown>[] };
            const tensors = a.tensors.map((t) => (a.table_seq === firstSeq || TENSOR_NAMES.indexOf(t.tensor as string) % 2 === 1 ? strip(t) : t));
            return { ...e, attributes: { ...e.attributes, tensors } } as ObservatoryEvent;
        });
        expectContiguous(partial);
        const model = buildXray3dView(partial).models[0]!;
        expect(model.hardFaultTracing).toBe("on");
        const rows = buildRows(model);
        const scale = colourScale("faults", model, rows);
        expect(scale.faultMax).toBeGreaterThan(0);
        expect(scale.faultsUnknown).toBeGreaterThan(0);
        expect(scale.faultsUnknown).toBeLessThan(rows.length);
        // A quarter of the way in: the first list only, so no row has a total although X-ray said tracing is on.
        const first = partial[0]!.mono_ns;
        const last = partial[partial.length - 1]!.mono_ns;
        const earlyModel = buildXray3dView(partial.filter((e) => e.mono_ns <= first + ((last - first) * 250) / 1000)).models[0]!;
        expect([earlyModel.mode, earlyModel.hardFaultTracing]).toEqual(["tensors", "on"]);
        expect(colourUnavailable("faults", earlyModel, buildRows(earlyModel))).toBe(NO_TOTALS);

        await openRecording(page, partial, "", "xray-partial-totals.ndjson");
        await expect(colourRadio(page, "Hard faults")).toBeEnabled();
        await colourBy(page, "Hard faults");
        const key = page.locator("#view-xray3d .x3d-key");
        await expect(key.locator(".x3d-key-title")).toHaveText(`Hard faults (max ${scale.faultMax})`);
        // Tone 0 is not called "none" while a tensor in view has no total.
        expect(await key.locator("li").allTextContents()).toEqual(["none or no total", ...FAULT_KEY.slice(1)]);
        expect(await keyTones(page)).toEqual(TURNED_TONES.map((t) => [t, `x3d-tone xray-${t}`]));
        const known = rows.filter((r) => r.faults === 0).length;
        await expect(page.locator("#x3d-summary")).toContainText(` Colour by hard faults (max ${scale.faultMax}): none: ${known}; no total: ${scale.faultsUnknown}; under 25%: `);
        expect(await swatches(page, "faults")).toEqual(rows.map((r) => [r.id, `x3d-tone xray-${TONE_CLASS[rowTone(r, scale)]}`]));
        await expect.poll(() => drawnTones(page)).toEqual(rows.map((r) => rowTone(r, scale)));
        // A tensor without a total: the neutral swatch beside words, never beside a 0.
        const unknown = rows.find((r) => r.faults === null)!;
        const unknownCell = page.locator(`.x3d-table tr[data-row="${unknown.id}"] td.x3d-faults`);
        await expect(unknownCell.locator(".x3d-tone")).toHaveClass(/\bxray-cold\b/);
        await expect(unknownCell).not.toHaveText(/\d/);
        await page.locator("#view-xray3d canvas").scrollIntoViewIfNeeded();
        await viewportShot(page, testInfo, "xray3d-colour-faults-no-total-dark");

        // Back where no row has a total: Resident is shown, and the status line says that no totals are in view. It
        // does not ask for --hard-faults, which X-ray was given.
        await scrubTo(page, 250);
        await expect.poll(() => hook(page, (h) => [h.mode(), h.colourBy()])).toEqual(["tensors", "resident"]);
        const status = page.locator("#view-xray3d .x3d-colour-status");
        await expect(status).toHaveText("Hard faults is not available at the replay cursor: no hard-fault totals in view. Showing Resident until the data returns.");
        const faults = colourRadio(page, "Hard faults");
        await expect(faults).toBeDisabled();
        await expect(faults).toHaveAttribute("title", NO_TOTALS);
        // The status line is the disabled radio button's description; no line under the control says it a second time.
        await expect(faults).toHaveAttribute("aria-describedby", "x3d-colour-status");
        await expect(faults).toHaveAccessibleDescription("Hard faults is not available at the replay cursor: no hard-fault totals in view. Showing Resident until the data returns.");
        await expect(page.locator("#x3d-colour-reason-faults")).toHaveCount(0);
        await expect(page.locator("#view-xray3d .x3d-colour-reasons")).toHaveText("");
        await expect(page.locator("#view-xray3d .x3d-colour")).not.toContainText("--hard-faults");
        await expect(colourRadio(page, "Resident")).toBeChecked();
        await expect(page.locator("#view-xray3d .x3d-key-title")).toHaveText("Resident");
        await expect.poll(() => drawnTones(page)).toEqual(buildRows(earlyModel).map((r) => rowTone(r, colourScale("resident", earlyModel, buildRows(earlyModel)))));
        await page.locator("#view-xray3d .x3d-bar").scrollIntoViewIfNeeded();
        await viewportShot(page, testInfo, "xray3d-colour-faults-fallback-dark");

        // The totals are back: so is the mode, and both lines are gone.
        await scrubTo(page, 1000);
        await expect.poll(() => hook(page, (h) => h.colourBy())).toBe("faults");
        await expect(status).toHaveText("");
        await expect(page.locator("#view-xray3d .x3d-colour-reasons")).toHaveText("");
        await expect(faults).toBeChecked();
        await expect(faults).not.toHaveAttribute("aria-describedby", /.+/);
    });

    test("a scrub across a re-map with a mode chosen: the mode stays, the new mapping starts with no change in view and no faults, and every block is drawn in its row's tone", async ({ page }) => {
        // The fixture with its file mapped again at tick 20: a new mapping id; fault totals, list numbers and change times start over.
        const remap = xrayFixtureEvents({ remapTick: 20 });
        const first = remap[0]!.mono_ns;
        const last = remap[remap.length - 1]!.mono_ns;
        const valueAt = (ns: number): number => Math.round(((ns - first) / (last - first)) * 1000);
        const at = (value: number) => {
            const model = chooseModel(buildXray3dView(remap.filter((e) => e.mono_ns <= first + ((last - first) * value) / 1000)).models, null)!;
            return { model, rows: buildRows(model) };
        };
        const mappedAgain = remap.filter((e) => e.event_type === "xray.model.mapped")[1]!;
        // Half a second before the re-map, half a second after it (the new mapping's first list is in view), and the end.
        const before = valueAt(mappedAgain.mono_ns - 500_000_000);
        const after = valueAt(mappedAgain.mono_ns + 500_000_000);
        expect(at(before).model.mapping).not.toBe(at(after).model.mapping);
        expect(at(after).model.mapping).toBe(at(1000).model.mapping);
        expect([at(before).model.mode, at(after).model.mode, at(1000).model.mode]).toEqual(["tensors", "tensors", "tensors"]);
        // What the re-map does to the two measures, in the read model: the change times and the fault totals start over.
        expect(at(before).rows.some((r) => r.lastChangeNs !== null)).toBe(true);
        expect(at(after).rows.every((r) => r.lastChangeNs === null)).toBe(true);
        expect(at(1000).rows.some((r) => r.lastChangeNs !== null)).toBe(true);
        expect(colourScale("faults", at(after).model, at(after).rows).faultMax).toBe(0);
        expect(colourScale("faults", at(1000).model, at(1000).rows).faultMax).toBeGreaterThan(0);

        await openRecording(page, remap, "", "xray-remap.ndjson");
        const status = page.locator("#view-xray3d .x3d-colour-status");
        for (const [name, by] of [
            ["Last change", "recency"],
            ["Hard faults", "faults"],
        ] as const) {
            await scrubTo(page, 1000);
            await colourBy(page, name);
            for (const value of [before, after, 1000, after, before]) {
                const { model, rows } = at(value);
                expect(resolveColourBy(by, model, rows)).toEqual({ by, fallback: "" });
                const scale = colourScale(by, model, rows);
                const tones = rows.map((r) => rowTone(r, scale));
                await scrubTo(page, value);
                await expect.poll(() => hook(page, (h) => [h.modelKey(), h.mode(), h.colourBy(), h.rowCount()]), `${name} at ${value}`).toEqual([model.key, "tensors", by, rows.length]);
                await expect(colourRadio(page, name)).toBeChecked();
                await expect(status).toHaveText("");
                await expect.poll(() => drawnTones(page), `${name} at ${value}: the blocks`).toEqual(tones);
                expect(await swatches(page, by === "faults" ? "faults" : "change"), `${name} at ${value}: the table`).toEqual(rows.map((r, i) => [r.id, `x3d-tone xray-${TONE_CLASS[tones[i]!]}`]));
                if (by === "recency") {
                    expect(await page.locator(".x3d-table tbody td.x3d-change > span:last-child").allTextContents()).toEqual(rows.map((r) => changeText(r, scale)));
                } else {
                    await expect(page.locator("#view-xray3d .x3d-key-title")).toHaveText(`Hard faults (max ${scale.faultMax})`);
                    await expect(page.locator("#view-xray3d .x3d-key-note")).toHaveText(scale.faultMax === 0 ? "no hard faults recorded" : "");
                }
            }
        }
    });

    test("1024x768 with a reason line and the status line showing: the control stays above the canvas and over nothing", async ({ page }, testInfo) => {
        await page.setViewportSize({ width: 1024, height: 768 });
        // No fault totals at all, and layers until the second list: with Last change chosen, both other options are
        // disabled and the choice has fallen back. Hard faults has its line under the control; the reason of Last
        // change is in the status line and is not printed a second time.
        const { late, early } = afterFirstList(xrayFixtureEvents({ hardFaultTracing: false }));
        await openRecording(page, late, "", "xray-untraced-late-list.ndjson");
        await colourBy(page, "Last change");
        await scrubTo(page, early);
        await expect.poll(() => hook(page, (h) => [h.mode(), h.colourBy()])).toEqual(["layers", "resident"]);
        await expect(page.locator("#view-xray3d .x3d-colour-reasons span")).toHaveText(["Hard faults: needs X-ray started with --hard-faults."]);
        await expect(page.locator("#view-xray3d .x3d-colour-status")).toHaveText(
            "Last change is not available at the replay cursor: needs the per-tensor list (X-ray 0.2.0 or newer). Showing Resident until the data returns.",
        );
        await expect(colourRadio(page, "Hard faults")).toHaveAttribute("aria-describedby", "x3d-colour-reason-faults");
        await expect(colourRadio(page, "Last change")).toHaveAttribute("aria-describedby", "x3d-colour-status");
        await expect.poll(() => hook(page, (h) => h.frameStats()?.frames ?? 0)).toBeGreaterThan(0);
        const m = await page.evaluate(() => {
            const rect = (el: Element) => {
                const r = el.getBoundingClientRect();
                return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
            };
            const q = (selector: string): Element => document.querySelector(`#view-xray3d ${selector}`)!;
            return {
                page: { scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth },
                root: rect(q(".x3d")),
                colour: rect(q(".x3d-colour")),
                control: rect(q(".x3d-colour-by")),
                reasons: [...document.querySelectorAll("#view-xray3d .x3d-colour-reasons span")].map((el) => rect(el)),
                status: rect(q(".x3d-colour-status")),
                model: rect(q(".x3d-model")),
                camera: rect(q(".x3d-camera")),
                wrap: rect(q(".x3d-canvas-wrap")),
                key: rect(q(".x3d-key")),
            };
        });
        expect(m.page.scrollWidth, "the page does not scroll sideways").toBeLessThanOrEqual(m.page.innerWidth);
        expect(m.colour.left).toBeGreaterThanOrEqual(m.root.left - 0.5);
        expect(m.colour.right).toBeLessThanOrEqual(m.root.right + 0.5);
        expect(m.colour.bottom, "the control and its lines end above the canvas").toBeLessThanOrEqual(m.wrap.top + 0.5);
        expect(intersects(m.colour, m.model), "over the model's facts").toBe(false);
        expect(intersects(m.colour, m.camera), "over the camera buttons").toBe(false);
        expect(m.reasons).toHaveLength(1);
        const lines = [m.control, ...m.reasons, m.status];
        for (let i = 0; i < lines.length; i += 1) {
            // Each line is shown (it has a size), inside the control's box, and over no other line.
            expect(lines[i]!.height, `line ${i} has a height`).toBeGreaterThan(8);
            expect(lines[i]!.width, `line ${i} has a width`).toBeGreaterThan(100);
            expect(lines[i]!.left, `line ${i}`).toBeGreaterThanOrEqual(m.colour.left - 0.5);
            expect(lines[i]!.right, `line ${i}`).toBeLessThanOrEqual(m.colour.right + 0.5);
            for (let j = i + 1; j < lines.length; j += 1) {
                expect(intersects(lines[i]!, lines[j]!), `lines ${i} and ${j}`).toBe(false);
            }
        }
        // The key is still inside the canvas frame.
        expect(m.key.top).toBeGreaterThanOrEqual(m.wrap.top);
        expect(m.key.bottom).toBeLessThanOrEqual(m.wrap.bottom);
        await page.locator("#view-xray3d .x3d-bar").scrollIntoViewIfNeeded();
        await viewportShot(page, testInfo, "xray3d-colour-status-reasons-1024x768");
    });

    test("layers mode (X-ray 0.1.0): Resident and Hard faults from the per-layer data; Last change is disabled with its reason", async ({ page }) => {
        const older = olderRecording();
        const model = buildXray3dView(older).models[0]!;
        const rows = buildRows(model);
        const scale = colourScale("faults", model, rows);
        expect(model.faultLayers).not.toBeNull();
        await openRecording(page, older, "", "xray-older.ndjson");
        expect(await hook(page, (h) => [h.mode(), h.colourBy()])).toEqual(["layers", "resident"]);
        await expect(colourRadio(page, "Last change")).toBeDisabled();
        await expect(colourRadio(page, "Last change")).toHaveAttribute("title", NEEDS_LIST);
        await expect(page.locator("#view-xray3d .x3d-colour-reasons span")).toHaveText(["Last change: needs the per-tensor list (X-ray 0.2.0 or newer)."]);
        await expect(colourRadio(page, "Hard faults")).toBeEnabled();
        await colourBy(page, "Hard faults");
        await expect(page.locator("#view-xray3d .x3d-key-title")).toHaveText(`Hard faults (max ${scale.faultMax})`);
        // The rows are layer cells, so the maximum is a layer cell's: the key's name and the legend do not say "tensor".
        expect(scale.perTensor).toBe(false);
        await expect(page.locator("#view-xray3d .x3d-key")).toHaveAttribute("aria-label", "Block colour: hard faults against the model's busiest layer cell");
        await expect(page.getByRole("list", { name: "3D Memory legend" }).locator('li[data-legend="colour"]')).toHaveText(
            `Colour: hard faults against the model's busiest layer cell (max ${scale.faultMax})`,
        );
        expect(await page.locator(".x3d-table thead th").allTextContents()).toEqual(["Layers", "Resident", "Hard faults"]);
        expect(await swatches(page, "faults")).toEqual(rows.map((r) => [r.id, `x3d-tone xray-${TONE_CLASS[rowTone(r, scale)]}`]));
        await expect.poll(() => drawnTones(page)).toEqual(rows.map((r) => rowTone(r, scale)));
        // Tone 0 says "or no total" exactly when a cell in view has no total.
        await expect(page.locator("#view-xray3d .x3d-key li").first()).toHaveText(scale.faultsUnknown > 0 ? "none or no total" : "none");
        // A layer cell has no change time: its readout states two facts, as before.
        await page.locator('[data-row-button="layer-slot:3"]').click();
        await expect(page.locator(".x3d-selection")).toContainText("Selected layer 3");
        await expect(page.locator(".x3d-selection")).not.toContainText("residency change");
    });

    test("tracing on and nothing faulted: every block is 'none' and the key says that no hard faults were recorded", async ({ page }) => {
        // A hand-modified copy of the fixture: no per-tensor fault report, and every total of the lists is 0.
        const quiet = renumbered(
            EVENTS.filter((e) => e.event_type !== "xray.faults.tensors").map((e) =>
                e.event_type === "xray.model.tensors"
                    ? ({
                          ...e,
                          attributes: {
                              ...e.attributes,
                              tensors: (e.attributes as { tensors: Record<string, unknown>[] }).tensors.map((t) => ({ ...t, hard_faults_total: 0, hard_fault_bytes_total: 0 })),
                          },
                      } as ObservatoryEvent)
                    : e,
            ),
        );
        expectContiguous(quiet);
        const model = buildXray3dView(quiet).models[0]!;
        expect(model.tensors.every((t) => t.faultsTotal === 0)).toBe(true);
        await openRecording(page, quiet, "", "xray-no-faults.ndjson");
        await expect(colourRadio(page, "Hard faults")).toBeEnabled();
        await colourBy(page, "Hard faults");
        const key = page.locator("#view-xray3d .x3d-key");
        await expect(key.locator(".x3d-key-title")).toHaveText("Hard faults (max 0)");
        await expect(key.locator(".x3d-key-note")).toHaveText("no hard faults recorded");
        await expect(key.locator(".x3d-key-note")).toBeVisible();
        expect(new Set((await swatches(page, "faults")).map(([, cls]) => cls))).toEqual(new Set(["x3d-tone xray-cold"]));
        await expect(page.locator("#x3d-summary")).toContainText(" Colour by hard faults: no hard faults recorded. ");
    });

    test("without WebGL 2 the legend and the table carry the mode", async ({ page }) => {
        await page.addInitScript(() => {
            const original = HTMLCanvasElement.prototype.getContext;
            HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...args: unknown[]) {
                if (type === "webgl2" || type === "webgl") {
                    return null;
                }
                return (original as (...a: unknown[]) => RenderingContext | null).call(this, type, ...args);
            } as typeof HTMLCanvasElement.prototype.getContext;
        });
        await openRecording(page, EVENTS);
        expect(await hook(page, (h) => [h.webgl, h.colourBy()])).toEqual([false, "resident"]);
        const model = buildXray3dView(EVENTS).models[0]!;
        const rows = buildRows(model);
        const legend = page.getByRole("list", { name: "3D Memory legend" });
        await expect(legend).toContainText("Cold, not resident");
        await expect(legend.locator('li[data-legend="colour"]')).toHaveCount(0);
        // The control is there although the canvas and the camera buttons are not.
        await expect(page.locator("#view-xray3d .x3d-camera")).toBeHidden();
        await expect(colourGroup(page)).toBeVisible();

        await colourBy(page, "Hard faults");
        const faults = colourScale("faults", model, rows);
        await expect(legend.locator('li[data-legend="colour"]')).toHaveText(`Colour: hard faults against the model's busiest tensor (max ${faults.faultMax})`);
        expect(await legend.locator("li:has(.swatch)").allTextContents()).toEqual([
            "No hard faults",
            "Under 25% of the model's maximum",
            "25% to under 50% of the model's maximum",
            "50% to under 90% of the model's maximum",
            "90% or more of the model's maximum",
        ]);
        // Each line beside the swatch of its tone: the green beside "under 25%", the red beside "90% or more".
        const legendTones = (): Promise<string[]> => legend.locator("li .swatch").evaluateAll((els) => els.map((el) => /\bxray-(\w+)\b/.exec(el.className)?.[1] ?? ""));
        expect(await legendTones()).toEqual(TURNED_TONES);
        await expect(legend).not.toContainText("Cold, not resident");
        expect(await swatches(page, "faults")).toEqual(rows.map((r) => [r.id, `x3d-tone xray-${TONE_CLASS[rowTone(r, faults)]}`]));

        await colourBy(page, "Last change");
        const recency = colourScale("recency", model, rows);
        await expect(legend.locator('li[data-legend="colour"]')).toHaveText(RECENCY_LEAD);
        expect(await legend.locator("li:has(.swatch)").allTextContents()).toEqual(["No change in view", "10 min or more", "1–10 min", "10 s–1 min", "Under 10 s"]);
        expect(await legendTones()).toEqual(TURNED_TONES);
        expect(await page.locator(".x3d-table tbody td.x3d-change > span:last-child").allTextContents()).toEqual(rows.map((r) => changeText(r, recency)));
        expect(await swatches(page, "change")).toEqual(rows.map((r) => [r.id, `x3d-tone xray-${TONE_CLASS[rowTone(r, recency)]}`]));

        await colourBy(page, "Resident");
        await expect(legend).toContainText("Cold, not resident");
        expect(await legendTones()).toEqual(RAMP_TONES);
        await expect(legend.locator('li[data-legend="colour"]')).toHaveCount(0);
    });

    for (const viewport of [
        { width: 1440, height: 1000 },
        { width: 1024, height: 768 },
    ]) {
        test(`${viewport.width}x${viewport.height}: the Colour by control, the key and the scene labels do not overlap in any mode`, async ({ page }, testInfo) => {
            await page.setViewportSize(viewport);
            await openRecording(page, EVENTS);
            await expect.poll(() => hook(page, (h) => h.frameStats()?.frames ?? 0)).toBeGreaterThan(0);
            for (const name of ["Resident", "Hard faults", "Last change"] as const) {
                await colourBy(page, name);
                const m = await page.evaluate(() => {
                    const rect = (el: Element) => {
                        const r = el.getBoundingClientRect();
                        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
                    };
                    const q = (selector: string): Element => document.querySelector(`#view-xray3d ${selector}`)!;
                    const h = window.__observatoryXray3d!;
                    return {
                        page: { scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth },
                        root: rect(q(".x3d")),
                        control: rect(q(".x3d-colour-by")),
                        options: [...document.querySelectorAll("#view-xray3d .x3d-colour-option")].map((el) => rect(el)),
                        model: rect(q(".x3d-model")),
                        camera: rect(q(".x3d-camera")),
                        wrap: rect(q(".x3d-canvas-wrap")),
                        key: rect(q(".x3d-key")),
                        keyParts: [q(".x3d-key-title"), ...document.querySelectorAll("#view-xray3d .x3d-key li")].map((el) => rect(el)),
                        labels: [...document.querySelectorAll("#view-xray3d .x3d-label")].map((el) => ({ id: (el as HTMLElement).dataset.label ?? "", ...rect(el) })),
                        blocks: h.blockIds().map((id) => h.screenBox(id)),
                    };
                });
                expect(m.page.scrollWidth, `${name}: the page does not scroll sideways`).toBeLessThanOrEqual(m.page.innerWidth);
                // The control: inside the view, wholly above the canvas, and not over its two neighbours in the toolbar row.
                expect(m.control.width, name).toBeGreaterThan(100);
                expect(m.control.left, name).toBeGreaterThanOrEqual(m.root.left - 0.5);
                expect(m.control.right, name).toBeLessThanOrEqual(m.root.right + 0.5);
                expect(m.control.bottom, `${name}: the control ends above the canvas`).toBeLessThanOrEqual(m.wrap.top + 0.5);
                expect(intersects(m.control, m.model), `${name}: the control over the model's facts`).toBe(false);
                expect(intersects(m.control, m.camera), `${name}: the control over the camera buttons`).toBe(false);
                expect(m.options).toHaveLength(3);
                for (let i = 0; i < m.options.length; i += 1) {
                    // An option's text is on one line, and no option is over another.
                    expect(m.options[i]!.height, `${name}: option ${i} is one line high`).toBeLessThan(2 * m.options[0]!.height - 2);
                    for (let j = i + 1; j < m.options.length; j += 1) {
                        expect(intersects(m.options[i]!, m.options[j]!), `${name}: options ${i} and ${j}`).toBe(false);
                    }
                }
                // The key: inside the canvas frame, over no block and no label; its parts do not overlap.
                expect(m.key.left, name).toBeGreaterThanOrEqual(m.wrap.left);
                expect(m.key.right, name).toBeLessThanOrEqual(m.wrap.right);
                expect(m.key.top, name).toBeGreaterThanOrEqual(m.wrap.top);
                expect(m.key.bottom, name).toBeLessThanOrEqual(m.wrap.bottom);
                expect(m.keyParts).toHaveLength(6);
                for (let i = 0; i < m.keyParts.length; i += 1) {
                    for (let j = i + 1; j < m.keyParts.length; j += 1) {
                        expect(intersects(m.keyParts[i]!, m.keyParts[j]!), `${name}: key parts ${i} and ${j}`).toBe(false);
                    }
                }
                expect(m.blocks).toHaveLength(TENSORS);
                expect(m.blocks.filter((b) => b === null || intersects(m.key, b)).length, `${name}: blocks under the colour key`).toBe(0);
                expect(m.labels.length).toBeGreaterThan(0);
                expect(m.labels.filter((l) => intersects(m.key, l)).map((l) => l.id), `${name}: labels under the colour key`).toEqual([]);
                await page.locator("#view-xray3d canvas").scrollIntoViewIfNeeded();
                await shot(page, testInfo, `xray3d-colour-${name.toLowerCase().replace(" ", "-")}-${viewport.width}x${viewport.height}`);
            }
        });
    }

    for (const theme of ["dark", "light"] as const) {
        test(`${theme} theme: the key and the control read in the theme's text colour in every mode, the scene keeps its five tones, and axe is clean`, async ({ page }, testInfo) => {
            await openRecording(page, EVENTS, `theme=${theme}`);
            await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
            const tones = (await hook(page, (h) => h.palette()))!.tones;
            for (const name of ["Hard faults", "Last change"] as const) {
                await colourBy(page, name);
                const colors = await page.locator("#view-xray3d .x3d-key").evaluate((el) => {
                    const css = getComputedStyle(el);
                    const root = getComputedStyle(document.documentElement);
                    const probe = document.createElement("span");
                    document.body.append(probe);
                    const resolve = (token: string): string => {
                        probe.style.color = root.getPropertyValue(token).trim();
                        return getComputedStyle(probe).color;
                    };
                    const out = {
                        color: css.color,
                        background: css.backgroundColor,
                        text: resolve("--color-text"),
                        surface: resolve("--color-surface"),
                        checked: getComputedStyle(document.querySelector("#view-xray3d .x3d-colour-option:has(input:checked)")!).color,
                    };
                    probe.remove();
                    return out;
                });
                expect(colors.color).toBe(colors.text);
                expect(colors.background).toBe(colors.surface);
                expect(colors.checked).toBe(colors.text);
                // No new colours: the scene still has the theme's five tones, whatever they are used for.
                expect((await hook(page, (h) => h.palette()))!.tones).toEqual(tones);
                const results = await new AxeBuilder({ page }).withTags(TAGS).analyze();
                expect(results.violations.map((v) => ({ id: v.id, targets: v.nodes.map((n) => n.target.join(" ")) })), name).toEqual([]);
                await expect.poll(() => hook(page, (h) => h.frameStats()?.frames ?? 0)).toBeGreaterThan(0);
                await page.locator("#view-xray3d canvas").scrollIntoViewIfNeeded();
                await viewportShot(page, testInfo, `xray3d-colour-theme-${theme}-${name === "Hard faults" ? "faults" : "last-change"}`);
                await page.locator("#x3d-tensors-title").scrollIntoViewIfNeeded();
                await viewportShot(page, testInfo, `xray3d-colour-theme-${theme}-${name === "Hard faults" ? "faults" : "last-change"}-table`);
            }
            // The mode is kept across the theme toggle.
            await page.locator("#theme-toggle").click();
            await expect(page.locator("html")).toHaveAttribute("data-theme", theme === "dark" ? "light" : "dark");
            expect(await hook(page, (h) => h.colourBy())).toBe("recency");
            await expect(page.locator("#view-xray3d .x3d-key-title")).toHaveText("Last residency change");
        });
    }
});

/** The theme's own values of the tokens the scene uses, read from the page. */
function themeColors(page: Page): Promise<{ selected: string; outline: string; ground: string; cold: string; full: string; fault: string }> {
    return page.evaluate(() => {
        const css = getComputedStyle(document.documentElement);
        const v = (name: string): string => css.getPropertyValue(name).trim().toLowerCase();
        return {
            selected: v("--color-markSelected"),
            outline: v("--color-borderStrong"),
            ground: v("--color-border"),
            cold: v("--color-elevated"),
            full: v("--semantic-healthy"),
            fault: v("--semantic-attention"),
        };
    });
}

async function sceneColors(page: Page): Promise<{ selected: string; outline: string; ground: string; cold: string; full: string; fault: string }> {
    const p = await hook(page, (h) => h.palette());
    expect(p, "scene palette").not.toBeNull();
    return {
        selected: p!.selected.toLowerCase(),
        outline: p!.outline.toLowerCase(),
        ground: p!.ground.toLowerCase(),
        cold: p!.tones.cold.toLowerCase(),
        full: p!.tones.full.toLowerCase(),
        fault: p!.fault.toLowerCase(),
    };
}

for (const theme of ["dark", "light"] as const) {
    test(`the scene's colours are the ${theme} theme's when the page opens in it, and follow the theme toggle`, async ({ page }) => {
        await openRecording(page, EVENTS, `theme=${theme}`);
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        const opened = await themeColors(page);
        for (const value of Object.values(opened)) {
            expect(value).toMatch(/^#[0-9a-f]{6}$/);
        }
        expect(await sceneColors(page)).toEqual(opened);
        await page.locator("#theme-toggle").click();
        const other = theme === "dark" ? "light" : "dark";
        await expect(page.locator("html")).toHaveAttribute("data-theme", other);
        const toggled = await themeColors(page);
        // The two themes differ in these tokens, so the comparison below cannot pass on stale colours.
        expect(toggled.selected).not.toBe(opened.selected);
        expect(toggled.cold).not.toBe(opened.cold);
        await expect.poll(() => sceneColors(page)).toEqual(toggled);
    });
}

const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

for (const theme of ["dark", "light"] as const) {
    test(`axe: 3D Memory tab is clean (${theme} theme)`, async ({ page }, testInfo) => {
        await openRecording(page, EVENTS, `theme=${theme}`);
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        // With a selection, so the selection readout and the pressed row are checked too.
        await page.locator('[data-row-button="blk.2.attn_q.weight"]').click();
        await expect(page.locator(".x3d-selection")).toContainText("Selected blk.2.attn_q.weight");
        const results = await new AxeBuilder({ page }).withTags(TAGS).analyze();
        expect(results.violations.map((v) => ({ id: v.id, targets: v.nodes.map((n) => n.target.join(" ")) }))).toEqual([]);
        if (theme === "light") {
            await page.locator("#view-xray3d canvas").scrollIntoViewIfNeeded();
            await shot(page, testInfo, "xray3d-synthetic-light");
        }
    });
}

function showGroup(page: Page) {
    return page.getByRole("radiogroup", { name: "Show" });
}

function showRadio(page: Page, name: "One model" | "All models") {
    return showGroup(page).getByRole("radio", { name, exact: true });
}

/** Chooses "All models" and waits until `models` of them are shown. */
async function showAllModels(page: Page, models: number): Promise<void> {
    await showRadio(page, "All models").check();
    await expect.poll(() => hook(page, (h) => [h.showMode(), h.modelsShown()])).toEqual(["all", models]);
}

/** Per model key, the client rectangle around all of its blocks as drawn ("All models": a block id starts with its model's key). */
function modelRects(page: Page): Promise<Record<string, Rect>> {
    return hook(page, (h) => {
        const out: Record<string, { left: number; top: number; right: number; bottom: number }> = {};
        for (const id of h.blockIds()) {
            const box = h.screenBox(id);
            if (!box) {
                continue;
            }
            // A row id of several models: the length of the model key, ":", the key, "/", the row's own id (`shownRowId`).
            const colon = id.indexOf(":");
            const key = id.slice(colon + 1, colon + 1 + Number(id.slice(0, colon)));
            const r = out[key] ?? { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
            out[key] = { left: Math.min(r.left, box.left), top: Math.min(r.top, box.top), right: Math.max(r.right, box.right), bottom: Math.max(r.bottom, box.bottom) };
        }
        return out;
    });
}

/** The client rectangles of the parts of the tab that must not overlap, and of every label over the canvas. */
function showRects(page: Page) {
    return page.evaluate(() => {
        const rect = (el: Element) => {
            const r = el.getBoundingClientRect();
            return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
        };
        const q = (selector: string): Element => document.querySelector(`#view-xray3d ${selector}`)!;
        return {
            page: { scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth },
            show: rect(q(".x3d-show")),
            colourBy: rect(q(".x3d-colour-by")),
            controls: rect(q(".x3d-colour")),
            picker: rect(q(".x3d-picker")),
            model: rect(q(".x3d-model")),
            camera: rect(q(".x3d-camera")),
            wrap: rect(q(".x3d-canvas-wrap")),
            key: rect(q(".x3d-key")),
            labels: [...document.querySelectorAll("#view-xray3d .x3d-label")].map((el) => ({ id: (el as HTMLElement).dataset.label ?? "", ...rect(el) })),
        };
    });
}

/** Asserts that every model is drawn inside the canvas, that no two models are drawn over each other, and that each has its name over the canvas. */
async function expectModelsApart(page: Page, keys: readonly string[], names: readonly string[]): Promise<void> {
    await expect.poll(() => hook(page, (h) => h.frameStats()?.frames ?? 0)).toBeGreaterThan(0);
    await expect(page.locator('#view-xray3d .x3d-label[data-label^="model:"]')).toHaveText([...names]);
    const rects = await modelRects(page);
    const m = await showRects(page);
    expect(Object.keys(rects).sort()).toEqual([...keys].sort());
    keys.forEach((key, i) => {
        const r = rects[key]!;
        expect(r.left, `${key} left`).toBeGreaterThanOrEqual(m.wrap.left);
        expect(r.right, `${key} right`).toBeLessThanOrEqual(m.wrap.right);
        expect(r.top, `${key} top`).toBeGreaterThanOrEqual(m.wrap.top);
        expect(r.bottom, `${key} bottom`).toBeLessThanOrEqual(m.wrap.bottom);
        for (const other of keys.slice(i + 1)) {
            expect(intersects(r, rects[other]!), `${key} over ${other}`).toBe(false);
        }
        if (i > 0) {
            // The first model is the furthest back: each next one is drawn below it.
            expect(r.top, `${key} below the model behind it`).toBeGreaterThan(rects[keys[i - 1]!]!.bottom);
        }
    });
    // No label over another label or over the key, and every label inside the canvas frame.
    m.labels.forEach((a, i) => {
        expect(a.left, a.id).toBeGreaterThanOrEqual(m.wrap.left - 0.5);
        expect(a.right, a.id).toBeLessThanOrEqual(m.wrap.right + 0.5);
        expect(a.top, a.id).toBeGreaterThanOrEqual(m.wrap.top - 0.5);
        expect(a.bottom, a.id).toBeLessThanOrEqual(m.wrap.bottom + 0.5);
        expect(intersects(a, m.key), `${a.id} under the key`).toBe(false);
        for (const b of m.labels.slice(i + 1)) {
            expect(intersects(a, b), `${a.id} over ${b.id}`).toBe(false);
        }
    });
}

/** The models in view of a recording at its end, in the order "All models" draws them, with their short names and rows. */
function shownAtEnd(events: readonly ObservatoryEvent[], by: "resident" | "faults" | "recency" = "resident") {
    const view = buildXray3dView(events);
    const inView = modelsInView(view.models);
    const together = showModels(inView, modelShortLabels(view.models), by);
    return { view, inView, shown: together.shown, keys: inView.map((m) => m.key), names: together.shown.map((s) => s.label), blocks: together.shown.reduce((n, s) => n + s.rows.length, 0) };
}

/** Scrubber value (0..1000) of a time in a recording. */
function scrubValueAt(events: readonly ObservatoryEvent[], ns: number): number {
    const first = events[0]!.mono_ns;
    const last = events[events.length - 1]!.mono_ns;
    return Math.round(((ns - first) / (last - first)) * 1000);
}

/**
 * SYNTHETIC: two X-ray instances, the second cut off right after it reports its model file mapped: that model is in
 * view with no tensor list and no residency sample yet, so it has nothing to show beside the first.
 */
const SECOND_NOT_SAMPLED: ObservatoryEvent[] = (() => {
    const second = xrayFixtureEvents({ instanceId: "xr-0000000000b2", layers: 6, startMonoNs: EVENTS[0]!.mono_ns + 500_000 }) as ObservatoryEvent[];
    const mapped = second.findIndex((e) => e.event_type === "xray.model.mapped");
    return [...EVENTS, ...second.slice(0, mapped + 1)].sort((a, b) => a.mono_ns - b.mono_ns);
})();

const SECOND = 1_000_000_000;
const SHOW_ALONE = "All models is not available at the replay cursor: only one model is in view. Showing One model until a second model returns.";
const SHOW_TOO_MANY = "All models is not available at the replay cursor: more than four models in view. Showing One model until there are four or fewer.";
const MODEL_COLUMNS = ["Model", ...SEVEN_COLUMNS];
/** SYNTHETIC: one process with a main and a draft model (two files). */
const MAIN_AND_DRAFT: ObservatoryEvent[] = xrayFixtureEvents({ models: 2 });

/** Link two synthetic main models to distinct SI loads. The two drafts have no placement. */
function placementRecording(): ObservatoryEvent[] {
    const fixture = readFileSync(new URL("../fixtures/synthetic-session.ndjson", import.meta.url), "utf8");
    const generated = fixture.trimEnd().split("\n").map((line) => JSON.parse(line) as ObservatoryEvent);
    const load = generated.find((e) => e.event_type === "model.load.completed")!;
    const start = MAIN_AND_DRAFT[0]!.mono_ns;
    const main = MAIN_AND_DRAFT.map((e) => e.attributes.si_model ? { ...e, attributes: { ...e.attributes, si_model: load.attributes.model } } : e);
    const layerModels = xrayFixtureEvents({ models: 2, layers: 6, instanceId: "xr-0000000000b2", startMonoNs: start + 500_000 });
    const slabs = renumbered(layerModels.filter((e) => e.event_type !== "xray.model.tensors" && e.event_type !== "xray.faults.tensors").map((e) => ({
        ...e,
        producer: { ...e.producer, version: "0.1.0" },
        attributes: e.attributes.si_model ? { ...e.attributes, si_model: "synthetic-cpu" } : e.attributes,
    })));
    const producer = { ...load.producer, node_id: main[0]!.producer.node_id, instance_id: "tel-fixture", role: "inference" };
    const gpuLoad = { ...load, producer, event_id: "tel-fixture-0", sequence: 0, mono_ns: start };
    const cpuLoad = {
        ...gpuLoad, event_id: "tel-fixture-1", sequence: 1, mono_ns: start + 1, model_instance_id: "mdl-fixture-cpu",
        attributes: {
            model: "synthetic-cpu", total_layers: 6, first_gpu_layer: 6, gpu_layers: 0, output_on_gpu: false,
            gpu_layers_requested: 0, tensor_overrides: false, offload_source: "observed",
        },
    };
    const timing = {
        ...gpuLoad, event_id: "tel-fixture-2", sequence: 2, mono_ns: start + 2, event_type: "backend.layer.timing",
        sampling: { level: "deep" as const, sampled: true },
        attributes: { layer_index: 11, backend_device: "CPU", devices: ["CPU"] },
    };
    return [...main, ...slabs, gpuLoad, cpuLoad, timing].sort((a, b) => a.mono_ns - b.mono_ns);
}

for (const theme of ["dark", "light"] as const) {
    test(`GPU placement at 1024x768 in the ${theme} theme, four models with linked and unreported loads`, async ({ page }) => {
        await page.setViewportSize({ width: 1024, height: 768 });
        const events = placementRecording();
        const at = shownAtEnd(events);
        const gpu = at.shown.find((s) => s.model.siModel === "synthetic-7b")!;
        const cpu = at.shown.find((s) => s.model.siModel === "synthetic-cpu")!;
        await openRecording(page, events, `theme=${theme}`, "synthetic-placement.ndjson");
        await showAllModels(page, 4);
        const summary = page.locator("#x3d-summary");
        for (const text of ["synthetic data", "8 of 12 layers on a GPU", "from the load options", "gpu:0", "0 of 6 layers on a GPU", "GPU placement not reported"]) {
            await expect(summary).toContainText(text);
        }
        const notice = page.locator('[data-notice="placement-disagreement"]');
        await expect(notice).toContainText(gpu.label);
        await expect(notice).toContainText("11");
        await expect(notice).toContainText("CPU");
        // Eight layers' tensors and the two output tensors. The two drafts and the CPU-only model contribute no stripes.
        const gpuTensors = TENSOR_NAMES.filter((name) => /^blk\.(?:[4-9]|10|11)\./.test(name) || /^output(?:_norm)?\.weight$/.test(name));
        // Several models are drawn one stripe per row of a layer (the offloaded tensors of a group joined) and one X
        // per layer: a mark on one block of four models' worth is a speck.
        const gpuRows = gpu.rows.filter((row) => gpuTensors.includes(row.name));
        expect(gpuRows.length).toBe(gpuTensors.length);
        const stripes = new Set(gpuRows.map((row) => `${row.layer}:${row.group}`)).size;
        expect(stripes).toBeGreaterThan(8);
        expect(stripes).toBeLessThan(gpuTensors.length);
        // The key inside the canvas frame explains both marks and a block without a stripe, beside the tones.
        await expect(page.locator("#view-xray3d .x3d-key-marks li")).toHaveText(["GPU at load", "no stripe: CPU or not reported", "ran elsewhere"]);
        await expect(page.locator("#view-xray3d .x3d-key-marks li .x3d-sw")).toHaveCount(3);
        const unreported = at.shown.filter((s) => !s.model.placement).map((s) => s.label);
        expect(unreported.length).toBe(2);
        const legend = page.locator("#view-xray3d .x3d-legend");
        await expect(legend).toContainText("Raised stripe along the left of a layer: GPU placement at load");
        await expect(legend).toContainText(`No stripe: on the CPU at load, or placement not reported for that block (none reported for ${unreported.join("; ")})`);
        await expect(legend).toContainText("Raised X over a layer: execution differs from load placement");
        for (const by of ["Resident", "Hard faults", "Last change"] as const) {
            await colourBy(page, by);
            // At this width a name has no room for "placement not reported" after it: the name alone is kept.
            await expectModelsApart(page, at.keys, at.names);
            expect(await hook(page, (h) => h.placementMarkCounts())).toEqual({ gpu: stripes, disagreements: 1 });
            const m = await showRects(page);
            // The key wraps with the marks in it, and the scene is framed above it: no block of any model is under the key.
            expect(m.key.left).toBeGreaterThanOrEqual(m.wrap.left);
            expect(m.key.right).toBeLessThanOrEqual(m.wrap.right);
            expect(m.key.bottom).toBeLessThanOrEqual(m.wrap.bottom);
            const rects = await modelRects(page);
            for (const key of at.keys) expect(rects[key]!.bottom, `${key} above the key`).toBeLessThanOrEqual(m.key.top + 0.5);
            expect(m.page.scrollWidth).toBeLessThanOrEqual(m.page.innerWidth);
            expect(intersects(m.show, m.colourBy)).toBe(false);
            expect(m.controls.bottom).toBeLessThanOrEqual(m.wrap.top + 0.5);
            for (const box of [m.picker, m.model, m.camera]) expect(intersects(m.controls, box)).toBe(false);
        }
        const table = page.locator(".x3d-table");
        // The "GPU / CPU" column is the last one, out of sight in this width: the count line names it.
        const tableBox = await page.locator("#view-xray3d .x3d-table-wrap").evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
        expect(tableBox.scroll, "the table is wider than its box").toBeGreaterThan(tableBox.client + 1);
        await expect(page.locator("#view-xray3d .x3d-table-count")).toContainText(SCROLL_CUE_PLACEMENT);
        const heading = table.getByRole("columnheader", { name: "GPU / CPU" });
        await heading.getByRole("button").click();
        await expect(heading).toHaveAttribute("aria-sort", "ascending");
        const row = (key: string, id: string) => table.locator(`tr[data-row="${shownRowId(key, id)}"]`);
        await expect(row(cpu.model.key, "layer-slot:0").locator("td").last()).toContainText("CPU");
        await expect(row(gpu.model.key, "blk.0.attn_q.weight").locator("td").last()).toContainText("CPU");
        const nextn = row(gpu.model.key, "blk.11.attn_q.weight");
        await expect(nextn.locator("td").last()).toContainText("GPU");
        await nextn.getByRole("button").click();
        const selection = page.locator(".x3d-selection");
        for (const text of [gpu.label, "NextN", "CPU", "8 of 12 layers on a GPU", "from the load options", "gpu:0"]) {
            await expect(selection).toContainText(text);
        }
        // Measure the full selection and notice after they have wrapped at this viewport.
        const sections = await page.locator("#view-xray3d .x3d-body > *:visible").evaluateAll((elements) => elements.map((el) => {
            const box = el.getBoundingClientRect();
            return { name: el.className, top: box.top, bottom: box.bottom, overflow: el.scrollWidth - el.clientWidth };
        }));
        for (const [index, section] of sections.entries()) {
            expect(section.overflow, section.name).toBeLessThanOrEqual(1);
            if (index > 0) expect(section.top, section.name).toBeGreaterThanOrEqual(sections[index - 1]!.bottom - 0.5);
        }
        // Matched by model name: said once in the selection for the load and once for the execution, and once in the notice.
        const byName = (text: string): number => text.split("matched by model name only").length - 1;
        expect(byName(await selection.innerText())).toBe(2);
        await expect(selection).toContainText("load matched by model name only");
        await expect(selection).toContainText("(execution matched by model name only)");
        expect(byName(await notice.innerText())).toBe(1);
        await expect(summary).toContainText("8 of 12 layers on a GPU, 9 requested");
        // In a wider canvas the models whose load reported no placement say so after their name in the scene.
        await page.setViewportSize({ width: 1440, height: 1000 });
        const noted = at.shown.map((s) => (s.model.placement ? s.label : `${s.label} · placement not reported`));
        await expectModelsApart(page, at.keys, noted);
    });
}
/** SYNTHETIC: two X-ray instances connected at once, watching the same model file (12 and 6 layers). */
const TWO_INSTANCES: ObservatoryEvent[] = [...EVENTS, ...(xrayFixtureEvents({ instanceId: "xr-0000000000b2", layers: 6, startMonoNs: EVENTS[0]!.mono_ns + 500_000 }) as ObservatoryEvent[])].sort(
    (a, b) => a.mono_ns - b.mono_ns,
);

/** SYNTHETIC: `events` with every `pid` attribute set to `pid`, or taken out for null (an X-ray that does not report the process id). */
function withPid(events: readonly ObservatoryEvent[], pid: number | null): ObservatoryEvent[] {
    return events.map((e) => {
        const attributes = { ...(e.attributes as Record<string, unknown>) };
        if (!("pid" in attributes)) {
            return e;
        }
        if (pid === null) {
            delete attributes.pid;
        } else {
            attributes.pid = pid;
        }
        return { ...e, attributes } as ObservatoryEvent;
    });
}

/** SYNTHETIC: a second X-ray instance attaches 20 s into the first one's session (one model in view before that, two after). */
function lateSecondInstance(): ObservatoryEvent[] {
    const late = xrayFixtureEvents({ instanceId: "xr-0000000000b2", layers: 6, ticks: 15, startMonoNs: EVENTS[0]!.mono_ns + 20 * SECOND }) as ObservatoryEvent[];
    return [...EVENTS, ...late].sort((x, y) => x.mono_ns - y.mono_ns);
}

/**
 * "Show: One model | All models". Every recording here is SYNTHETIC (scripts/xray-fixture-events.mjs), one or more
 * producers merged by time. Ran on Windows Chromium on 2026-12-04; Linux fonts are checked by CI.
 */
test.describe("3D Memory: Show", () => {
    test("a recording with one model has no Show control, and its table header is unchanged", async ({ page }) => {
        await openRecording(page, EVENTS);
        await expect(showGroup(page)).toBeHidden();
        await expect(page.locator("#view-xray3d .x3d-show")).toHaveCount(1);
        await expect(page.locator("#view-xray3d .x3d-show-reason")).toHaveText("");
        await expect(page.locator("#view-xray3d .x3d-show-status")).toHaveText("");
        expect(await hook(page, (h) => [h.showMode(), h.modelsShown()])).toEqual(["one", 1]);
        expect(await page.locator(".x3d-table thead th").allTextContents()).toEqual(SEVEN_COLUMNS);
        await expect(page.locator("#view-xray3d .x3d-picker")).toBeHidden();
        await expect(page.locator('#view-xray3d .x3d-label[data-label^="model:"]')).toHaveCount(0);
        await expect(page.locator("#x3d-gpu-title")).toHaveText("GPU memory of the process");
        await expect(page.getByRole("list", { name: "3D Memory legend" }).locator('li[data-legend="model"]')).toHaveCount(0);
    });

    test("a main and a draft model of one process: One model by default; All models draws both, with a Model column, one set of GPU columns and each model on its own hard-fault scale", async ({ page }, testInfo) => {
        const at = shownAtEnd(MAIN_AND_DRAFT);
        expect(at.names).toEqual(["synthetic-xray-12l.gguf", "synthetic-xray-aux.gguf"]);
        expect(new Set(at.inView.map((m) => m.instance)).size).toBe(1);
        await openRecording(page, MAIN_AND_DRAFT, "", "xray-main-and-draft.ndjson");

        // The default is what the tab showed before: one model, the picker, seven columns.
        await expect(showGroup(page)).toBeVisible();
        expect(await showGroup(page).locator("label").allTextContents()).toEqual(["One model", "All models"]);
        await expect(showRadio(page, "One model")).toBeChecked();
        await expect(showRadio(page, "All models")).toBeEnabled();
        expect(await hook(page, (h) => [h.showMode(), h.modelsShown()])).toEqual(["one", 1]);
        expect(await page.locator(".x3d-table thead th").allTextContents()).toEqual(SEVEN_COLUMNS);
        const picker = page.locator("#x3d-model");
        await expect(picker).toHaveAccessibleName("Model");
        // In the toolbar row, in the same box as "Colour by" and above it (the lines of "Show" stand between the two).
        expect(await showGroup(page).evaluate((el) => [el.closest(".x3d-bar") !== null, el.parentElement?.className, el.parentElement?.firstElementChild === el])).toEqual([true, "x3d-colour", true]);

        await showAllModels(page, 2);
        expect(await hook(page, (h) => [h.blockCount(), h.rowCount(), h.modelKey(), h.mode()])).toEqual([at.blocks, at.blocks, null, "tensors"]);
        expect(await hook(page, (h) => h.blockIds())).toEqual(at.shown.flatMap((s) => s.rows.map((r) => r.id)));
        expect(await page.locator(".x3d-table thead th").allTextContents()).toEqual(MODEL_COLUMNS);
        await expect(page.locator(".x3d-table tbody tr")).toHaveCount(at.blocks);
        expect(await page.locator(".x3d-table tbody tr td.x3d-model-cell").evaluateAll((els) => [...new Set(els.map((el) => el.textContent))])).toEqual(at.names);
        await expect(page.locator(".x3d-table-count")).toContainText(`${at.blocks} tensors of 2 models · model and file order`);
        await expect(page.locator("#view-xray3d .x3d-facts")).toHaveText("2 models shown");
        await expect(page.locator("#view-xray3d .tag-synthetic")).toBeVisible();
        await expect(page.locator("#view-xray3d canvas")).toHaveAttribute("aria-label", "3D memory map of 2 models");
        await expect(page.locator("#x3d-summary")).toContainText("2 models at the replay cursor, drawn one behind another.");
        for (const s of at.shown) {
            await expect(page.locator("#x3d-summary")).toContainText(`${s.label} on synthetic-host (synthetic data): ${s.rows.length} tensors`);
        }
        // Each block in its own model's tone.
        expect(await drawnTones(page)).toEqual(at.shown.flatMap((s) => s.rows.map((r) => rowTone(r, s.scale))));
        await expectModelsApart(page, at.keys, at.names);
        // VRAM is per process: the two models of one process share one column.
        expect(await hook(page, (h) => [h.gpuBox(0) !== null, h.gpuBox(1)])).toEqual([true, null]);
        await expect(page.locator("#x3d-gpu-title")).toHaveText("GPU memory per process");
        await expect(page.locator(".x3d-gpu-item")).toHaveCount(1);
        await expect(page.locator(".x3d-gpu-item strong")).toContainText(`process of ${at.names.join(" and ")}`);
        const legend = page.getByRole("list", { name: "3D Memory legend" });
        await expect(legend.locator('li[data-legend="model"]')).toHaveText(shownModelLines("resident", at.shown));
        await expect(legend).toContainText("the models of one process share one set of columns");
        await page.locator("#view-xray3d canvas").scrollIntoViewIfNeeded();
        await viewportShot(page, testInfo, "xray3d-all-main-and-draft-dark");

        // Hard faults: each model against its own maximum, and the key says so.
        await colourBy(page, "Hard faults");
        const faults = shownAtEnd(MAIN_AND_DRAFT, "faults");
        expect(faults.shown.map((s) => s.scale.by)).toEqual(["faults", "faults"]);
        const key = page.getByRole("group", { name: "Block colour: hard faults against each model's own maximum" });
        await expect(key.locator(".x3d-key-title")).toHaveText("Hard faults (max per model)");
        await expect(legend.locator('li[data-legend="model"]')).toHaveText(shownModelLines("faults", faults.shown));
        await expect(legend.locator('li[data-legend="model"]').first()).toContainText(`largest hard-fault total ${faults.shown[0]!.scale.faultMax}`);
        expect(await drawnTones(page)).toEqual(faults.shown.flatMap((s) => s.rows.map((r) => rowTone(r, s.scale))));
        expect(await swatches(page, "faults")).toEqual(faults.shown.flatMap((s) => s.rows.map((r) => [r.id, `x3d-tone xray-${TONE_CLASS[rowTone(r, s.scale)]}`])));
        await colourBy(page, "Resident");

        // One selection across the models: a row of the second model, named with its model in the readout.
        const second = at.shown[1]!;
        const target = second.rows.find((r) => r.name === "blk.2.attn_q.weight")!;
        await page.locator(`[data-row-button="${target.id}"]`).click();
        expect(await hook(page, (h) => h.selected())).toBe(target.id);
        await expect(page.locator(".x3d-selection")).toContainText(`Selected blk.2.attn_q.weight · model ${second.label} ·`);
        await expect(page.locator(".x3d-table tr.selected")).toHaveCount(1);
        // The hover label names the model too.
        await page.locator("#view-xray3d canvas").scrollIntoViewIfNeeded();
        const at2 = await page.evaluate((id) => window.__observatoryXray3d!.screenPoint(id), at.shown[0]!.rows.find((r) => r.name === "blk.5.ffn_up.weight")!.id);
        expect(at2).not.toBeNull();
        await page.mouse.move(at2!.x, at2!.y);
        await expect(page.locator("#view-xray3d .x3d-hover")).toContainText("blk.5.ffn_up.weight");
        await expect(page.locator("#view-xray3d .x3d-hover .x3d-hover-line").first()).toHaveText(`model ${at.names[0]!}`);
        await page.mouse.move(0, 0);

        // The picker is a filter of the table: the scene keeps both models.
        await expect(picker).toHaveAccessibleName("Table rows");
        expect(await picker.locator("option").allTextContents()).toEqual(["All", ...at.names]);
        await expect(picker).toHaveValue("");
        const before = await modelRects(page);
        await picker.selectOption(second.model.key);
        await expect(page.locator(".x3d-table tbody tr")).toHaveCount(second.rows.length);
        expect(await page.locator(".x3d-table tbody tr td.x3d-model-cell").evaluateAll((els) => [...new Set(els.map((el) => el.textContent))])).toEqual([second.label]);
        await expect(page.locator(".x3d-table-count")).toContainText(`${second.rows.length} tensors of 1 model`);
        expect(await page.locator(".x3d-table-wrap").evaluate((el) => el.scrollTop)).toBe(0);
        expect(await hook(page, (h) => [h.showMode(), h.modelsShown(), h.blockCount(), h.selected()])).toEqual(["all", 2, at.blocks, target.id]);
        // Nothing in the scene moved, and nothing above the canvas changed size.
        expect(await modelRects(page)).toEqual(before);
        await expect(page.locator("#view-xray3d .x3d-facts")).toHaveText("2 models shown");

        // "Reset view" returns to the fit of all models.
        await page.locator('#view-xray3d [data-camera="in"]').click();
        await page.locator('#view-xray3d [data-camera="left"]').click();
        await expect.poll(() => modelRects(page)).not.toEqual(before);
        await page.locator('#view-xray3d [data-camera="reset"]').click();
        await expect.poll(() => modelRects(page)).toEqual(before);

        // Back to one model: the model the table was filtered to, with the selection kept, and the seven columns.
        await showRadio(page, "One model").check();
        await expect.poll(() => hook(page, (h) => [h.showMode(), h.modelsShown(), h.modelKey(), h.selected()])).toEqual(["one", 1, second.model.key, "blk.2.attn_q.weight"]);
        expect(await page.locator(".x3d-table thead th").allTextContents()).toEqual(SEVEN_COLUMNS);
        await expect(picker).toHaveAccessibleName("Model");
        await expect(picker).toHaveValue(second.model.key);
    });

    test("keyboard: Show is one Tab stop and the arrow keys move the choice", async ({ page }) => {
        await openRecording(page, MAIN_AND_DRAFT, "", "xray-main-and-draft.ndjson");
        await showRadio(page, "One model").focus();
        await page.keyboard.press("ArrowRight");
        await expect(showRadio(page, "All models")).toBeChecked();
        await expect(showRadio(page, "All models")).toBeFocused();
        await expect.poll(() => hook(page, (h) => [h.showMode(), h.modelsShown()])).toEqual(["all", 2]);
        // Tab leaves the group for "Colour by": one stop each.
        await page.keyboard.press("Tab");
        await expect(colourRadio(page, "Resident")).toBeFocused();
        await page.keyboard.press("Shift+Tab");
        await expect(showRadio(page, "All models")).toBeFocused();
        await page.keyboard.press("ArrowLeft");
        await expect(showRadio(page, "One model")).toBeChecked();
        await expect.poll(() => hook(page, (h) => [h.showMode(), h.modelsShown()])).toEqual(["one", 1]);
    });

    test("the choice survives a scrub, falls back to one model before the second model appears and says so once, and returns with it", async ({ page }) => {
        // SYNTHETIC: a second X-ray instance attaches 20 s into the first one's session.
        const start = EVENTS[0]!.mono_ns;
        const late = xrayFixtureEvents({ instanceId: "xr-0000000000b2", layers: 6, ticks: 15, startMonoNs: start + 20 * SECOND }) as ObservatoryEvent[];
        const merged = [...EVENTS, ...late].sort((a, b) => a.mono_ns - b.mono_ns);
        const early = scrubValueAt(merged, start + 10 * SECOND);
        const both = scrubValueAt(merged, start + 30 * SECOND);
        const countAt = (value: number): number => {
            const ns = start + ((merged[merged.length - 1]!.mono_ns - start) * value) / 1000;
            return modelsInView(buildXray3dView(merged.filter((e) => e.mono_ns <= ns)).models).length;
        };
        expect([countAt(early), countAt(both), countAt(1000)]).toEqual([1, 2, 2]);
        await openRecording(page, merged, "", "xray-late-second-instance.ndjson");
        await showAllModels(page, 2);
        const status = page.locator("#view-xray3d .x3d-show-status");
        await expect(status).toHaveText("");

        // A scrub among cursors with both models: the choice stays.
        await scrubTo(page, both);
        await expect.poll(() => hook(page, (h) => [h.showMode(), h.modelsShown()])).toEqual(["all", 2]);
        await expect(status).toHaveText("");
        // With a selection in the second instance's model, to see it return.
        const lateKey = modelsInView(buildXray3dView(merged).models).find((m) => m.instance === "xr-0000000000b2")!.key;
        await page.locator(`[data-row-button="${shownRowId(lateKey, "blk.1.attn_q.weight")}"]`).click();
        await expect(page.locator(".x3d-selection")).toContainText("Selected blk.1.attn_q.weight · model synthetic-xray-12l.gguf · xr-0000000000b2");

        // Before the second model: one model, no control, and the status line says why.
        await scrubTo(page, early);
        await expect.poll(() => hook(page, (h) => [h.showMode(), h.modelsShown()])).toEqual(["one", 1]);
        await expect(showGroup(page)).toBeHidden();
        await expect(status).toHaveText(SHOW_ALONE);
        await expect(status).toHaveAttribute("role", "status");
        expect(await page.locator(".x3d-table thead th").allTextContents()).toEqual(SEVEN_COLUMNS);
        await expect(page.locator('#view-xray3d .x3d-label[data-label^="model:"]')).toHaveCount(0);
        // The line is written once: another cursor in the same state does not write it again.
        await status.evaluate((el) => {
            (window as unknown as { __showWrites: number }).__showWrites = 0;
            new MutationObserver((records) => {
                (window as unknown as { __showWrites: number }).__showWrites += records.length;
            }).observe(el, { childList: true, characterData: true, subtree: true });
        });
        await scrubTo(page, early + 40);
        await expect.poll(() => hook(page, (h) => [h.showMode(), h.modelsShown()])).toEqual(["one", 1]);
        expect(await page.evaluate(() => (window as unknown as { __showWrites: number }).__showWrites)).toBe(0);

        // The second model returns: all models again, nothing said, and the selection is back.
        await scrubTo(page, 1000);
        await expect.poll(() => hook(page, (h) => [h.showMode(), h.modelsShown(), h.selected()])).toEqual(["all", 2, shownRowId(lateKey, "blk.1.attn_q.weight")]);
        await expect(showGroup(page)).toBeVisible();
        await expect(showRadio(page, "All models")).toBeChecked();
        await expect(status).toHaveText("");
        expect(await page.locator(".x3d-table thead th").allTextContents()).toEqual(MODEL_COLUMNS);
        await expect(page.locator(".x3d-selection")).toContainText("Selected blk.1.attn_q.weight · model synthetic-xray-12l.gguf · xr-0000000000b2");
    });

    test("four models are drawn together; with more than four All models is disabled with its reason and the view stays on one", async ({ page }, testInfo) => {
        // SYNTHETIC: two processes with a main and a draft model each, and a third such process attaching 20 s in.
        const start = EVENTS[0]!.mono_ns;
        const merged = [
            ...MAIN_AND_DRAFT,
            ...(xrayFixtureEvents({ models: 2, instanceId: "xr-0000000000b2", startMonoNs: start + 500_000 }) as ObservatoryEvent[]),
            ...(xrayFixtureEvents({ models: 2, instanceId: "xr-0000000000c3", ticks: 15, startMonoNs: start + 20 * SECOND }) as ObservatoryEvent[]),
        ].sort((a, b) => a.mono_ns - b.mono_ns);
        const four = scrubValueAt(merged, start + 10 * SECOND);
        const atFour = shownAtEnd(merged.filter((e) => e.mono_ns <= start + ((merged[merged.length - 1]!.mono_ns - start) * four) / 1000));
        expect(atFour.inView).toHaveLength(4);
        expect(modelsInView(buildXray3dView(merged).models)).toHaveLength(6);
        await openRecording(page, merged, "", "xray-six-models.ndjson");

        // Six models in view: the option is disabled, and its reason is on the page.
        await expect(showGroup(page)).toBeVisible();
        await expect(showRadio(page, "All models")).toBeDisabled();
        await expect(showRadio(page, "All models")).toHaveAttribute("title", "More than four models in view");
        await expect(showRadio(page, "All models")).toHaveAttribute("aria-describedby", "x3d-show-reason");
        await expect(page.locator("#x3d-show-reason")).toHaveText("All models: more than four models in view.");
        await expect(page.locator("#x3d-show-reason")).toBeVisible();
        await expect(page.locator("#view-xray3d .x3d-show-status")).toHaveText("");
        expect(await hook(page, (h) => [h.showMode(), h.modelsShown()])).toEqual(["one", 1]);

        // Four models: all of them, two processes, so two sets of GPU columns.
        await scrubTo(page, four);
        await expect(showRadio(page, "All models")).toBeEnabled();
        await expect(page.locator("#x3d-show-reason")).toHaveText("");
        await showAllModels(page, 4);
        expect(await hook(page, (h) => h.blockCount())).toBe(atFour.blocks);
        await expectModelsApart(page, atFour.keys, atFour.names);
        expect(await hook(page, (h) => [h.gpuBox(0) !== null, h.gpuBox(1) !== null, h.gpuBox(2)])).toEqual([true, true, null]);
        await expect(page.locator(".x3d-gpu-item")).toHaveCount(2);
        await page.locator("#view-xray3d canvas").scrollIntoViewIfNeeded();
        await viewportShot(page, testInfo, "xray3d-all-four-models-dark");

        // The fifth and sixth model appear: back to one model, and the status line gives the reason (once on the page).
        await scrubTo(page, 1000);
        await expect.poll(() => hook(page, (h) => [h.showMode(), h.modelsShown()])).toEqual(["one", 1]);
        await expect(page.locator("#view-xray3d .x3d-show-status")).toHaveText(SHOW_TOO_MANY);
        await expect(page.locator("#x3d-show-reason")).toHaveText("");
        await expect(showRadio(page, "All models")).toBeDisabled();
        await expect(showRadio(page, "All models")).toHaveAttribute("aria-describedby", "x3d-show-status");
        await expect(showRadio(page, "One model")).toBeChecked();
        expect(await page.locator(".x3d-table thead th").allTextContents()).toEqual(SEVEN_COLUMNS);
        // A click on "One model" while it stands in makes it the choice: the status line goes, the reason line returns.
        await showRadio(page, "One model").click();
        await expect(page.locator("#view-xray3d .x3d-show-status")).toHaveText("");
        await expect(page.locator("#x3d-show-reason")).toHaveText("All models: more than four models in view.");
        await scrubTo(page, four);
        await expect.poll(() => hook(page, (h) => [h.showMode(), h.modelsShown()])).toEqual(["one", 1]);
    });

    test("two mappings of one file: the names in the scene, the table and the filter tell them apart", async ({ page }) => {
        const twins = xrayFixtureEvents({ models: 2, sameName: true }) as ObservatoryEvent[];
        const at = shownAtEnd(twins);
        expect(at.names).toEqual([`${MODEL_FILE} · mapping 1`, `${MODEL_FILE} · mapping 2`]);
        await openRecording(page, twins, "", "xray-same-name.ndjson");
        await showAllModels(page, 2);
        await expectModelsApart(page, at.keys, at.names);
        expect(await page.locator(".x3d-table tbody tr td.x3d-model-cell").evaluateAll((els) => [...new Set(els.map((el) => el.textContent))])).toEqual(at.names);
        const picker = page.locator("#x3d-model");
        expect(await picker.locator("option").allTextContents()).toEqual(["All", ...at.names]);
        expect(await picker.locator("option").evaluateAll((els) => els.map((el) => el.getAttribute("title")))).toEqual([null, MAPPING_TITLE, MAPPING_TITLE]);
        // The same tensor name in both mappings: two rows, and a selection is one of them.
        const ids = at.shown.map((s) => s.rows.find((r) => r.name === "blk.0.attn_q.weight")!.id);
        await page.locator(`[data-row-button="${ids[1]!}"]`).click();
        await expect(page.locator(".x3d-table tr.selected")).toHaveCount(1);
        await expect(page.locator(".x3d-selection")).toContainText(`Selected blk.0.attn_q.weight · model ${at.names[1]!} ·`);
        expect(await hook(page, (h) => h.selected())).toBe(ids[1]);
    });

    test("a model without fault totals beside one with them: Hard faults stays on, that model is in the Resident tones, and the legend and the key say so", async ({ page }) => {
        // SYNTHETIC: one X-ray instance started with --hard-faults and one without.
        const merged = [...EVENTS, ...(xrayFixtureEvents({ instanceId: "xr-0000000000b2", layers: 6, hardFaultTracing: false, startMonoNs: EVENTS[0]!.mono_ns + 500_000 }) as ObservatoryEvent[])].sort(
            (a, b) => a.mono_ns - b.mono_ns,
        );
        const at = shownAtEnd(merged, "faults");
        expect(at.shown.map((s) => [s.scale.by, s.reason])).toEqual(expect.arrayContaining([["faults", null], ["resident", NEEDS_FAULTS]]));
        await openRecording(page, merged, "", "xray-one-untraced.ndjson");
        await showAllModels(page, 2);
        await expect(colourRadio(page, "Hard faults")).toBeEnabled();
        await colourBy(page, "Hard faults");
        await expect(page.locator("#view-xray3d .x3d-colour-status")).toHaveText("");
        // One model is coloured by its faults: the key and the legend name it, and neither says "each model".
        const coloured = at.shown.find((s) => s.reason === null)!;
        const unlit = at.shown.find((s) => s.reason !== null)!;
        const key = page.getByRole("group", { name: `Block colour: hard faults against the maximum of ${coloured.label}` });
        await expect(key.locator(".x3d-key-title")).toHaveText(`Hard faults (max ${coloured.scale.faultMax})`);
        await expect(key.locator(".x3d-key-note")).toHaveText("1 model in the Resident tones (see the legend)");
        const legend = page.getByRole("list", { name: "3D Memory legend" });
        await expect(legend.locator('li[data-legend="colour"]')).toHaveText(`Colour of ${coloured.label}: hard faults against its busiest tensor (max ${coloured.scale.faultMax})`);
        await expect(legend.locator('li[data-legend="model"]')).toHaveText(shownModelLines("faults", at.shown));
        await expect(legend).toContainText(`${unlit.label}: ${unlit.rows.length} tensors, in the Resident tones (Hard faults: needs X-ray started with --hard-faults)`);
        await expect(legend.locator('li[data-legend="untraced"]')).toHaveText(`Hard faults: not traced for ${unlit.label}. Start its sonder-xray elevated with --hard-faults to mark faulting blocks.`);
        await expect(legend.locator("li").filter({ hasText: "Pin above a block" })).toHaveText([`Pin above a block of ${coloured.label}: hard page faults since its model's latest sample at the cursor; the block also flashes`]);
        await expect(legend).not.toContainText("each model's own");
        // Nothing is drawn from fault data the model does not have: its blocks keep their resident tones.
        expect(await drawnTones(page)).toEqual(at.shown.flatMap((s) => s.rows.map((r) => rowTone(r, s.scale))));
        const untraced = at.shown.find((s) => s.reason !== null)!;
        const residentOnly = shownAtEnd(merged, "resident").shown.find((s) => s.model.key === untraced.model.key)!;
        expect(untraced.rows.map((r) => rowTone(r, untraced.scale))).toEqual(residentOnly.rows.map((r) => rowTone(r, residentOnly.scale)));
        // Its rows have the swatch beside the resident share, the other model's beside the hard faults.
        const inFaults = new Map(await swatches(page, "faults"));
        const inResident = new Map(await swatches(page, "resident"));
        expect(untraced.rows.every((r) => inFaults.get(r.id) === "" && inResident.get(r.id) !== "")).toBe(true);
        const traced = at.shown.find((s) => s.reason === null)!;
        expect(traced.rows.every((r) => inFaults.get(r.id) !== "" && inResident.get(r.id) === "")).toBe(true);
    });

    test("without WebGL 2 the table with its Model column, the legend and the readout carry the view of all models", async ({ page }) => {
        await page.addInitScript(() => {
            const original = HTMLCanvasElement.prototype.getContext;
            HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...args: unknown[]) {
                if (type === "webgl2" || type === "webgl") {
                    return null;
                }
                return (original as (...a: unknown[]) => RenderingContext | null).call(this, type, ...args);
            } as typeof HTMLCanvasElement.prototype.getContext;
        });
        const at = shownAtEnd(TWO_INSTANCES, "faults");
        await openRecording(page, TWO_INSTANCES, "", "xray-two-instances.ndjson");
        await showAllModels(page, 2);
        expect(await hook(page, (h) => [h.webgl, h.blockCount(), h.rowCount()])).toEqual([false, 0, at.blocks]);
        await expect(page.locator("#view-xray3d .x3d-canvas-wrap")).toBeHidden();
        expect(await page.locator(".x3d-table thead th").allTextContents()).toEqual(MODEL_COLUMNS);
        await expect(page.locator(".x3d-table tbody tr")).toHaveCount(at.blocks);
        await colourBy(page, "Hard faults");
        const legend = page.getByRole("list", { name: "3D Memory legend" });
        // The models shown, each with what differs; the rule of the colour; the five tones in words.
        await expect(legend.locator('li[data-legend="model"]')).toHaveText(shownModelLines("faults", at.shown));
        await expect(legend.locator('li[data-legend="colour"]')).toHaveText("Colour: hard faults against each model's own busiest tensor; the maximum of each model is listed with it below");
        await expect(legend).toContainText("90% or more of its model's maximum");
        await expect(legend).not.toContainText("the model's maximum");
        // There is no scene: nothing of one is in the legend.
        for (const ofScene of ["Back to front", "back to front", "Left to right", "Block length", "Pin above", "Column beside", "Outline"]) {
            await expect(legend).not.toContainText(ofScene);
        }
        const target = at.shown[1]!.rows.find((r) => r.name === "blk.3.attn_q.weight")!;
        await page.locator(`[data-row-button="${target.id}"]`).click();
        await expect(page.locator(".x3d-selection")).toContainText(`Selected blk.3.attn_q.weight · model ${at.names[1]!} ·`);
        await expect(inspectorEventId(page)).toHaveText(target.evidenceId);
        // The table filtered to one model: the summary and the notice say so, and neither says the table lists every model.
        const summary = page.locator("#x3d-summary");
        const lists = async (): Promise<number> => ((await summary.textContent()) ?? "").split("The table below lists every tensor.").length - 1;
        const notice = page.locator('#view-xray3d [data-notice="webgl"]');
        await expect(summary).toContainText("2 models at the replay cursor, listed together in the table. ");
        await expect.poll(lists).toBe(2);
        await expect(notice).toHaveText("WebGL 2 is unavailable in this browser. The table below has the numbers the 3D scene would show.");
        await page.locator("#x3d-model").selectOption(at.keys[1]!);
        await expect(page.locator(".x3d-table tbody tr")).toHaveCount(at.shown[1]!.rows.length);
        await expect(summary).toContainText(`2 models at the replay cursor; the table is filtered to ${at.names[1]!}. `);
        await expect(summary).not.toContainText("listed together in the table");
        await expect.poll(lists).toBe(1);
        await expect(notice).toHaveText(
            `WebGL 2 is unavailable in this browser. The table below has the numbers the 3D scene would show. It is filtered to ${at.names[1]!}: choose "All" under "Table rows" to list every model.`,
        );
        await page.locator("#x3d-model").selectOption("");
        await expect(summary).toContainText("2 models at the replay cursor, listed together in the table. ");
        await expect(notice).toHaveText("WebGL 2 is unavailable in this browser. The table below has the numbers the 3D scene would show.");
    });

    test("without WebGL 2, a model that is mapped but not sampled yet: the summary counts what the table lists, and nothing speaks of drawing", async ({ page }) => {
        await page.addInitScript(() => {
            const original = HTMLCanvasElement.prototype.getContext;
            HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...args: unknown[]) {
                if (type === "webgl2" || type === "webgl") {
                    return null;
                }
                return (original as (...a: unknown[]) => RenderingContext | null).call(this, type, ...args);
            } as typeof HTMLCanvasElement.prototype.getContext;
        });
        const at = shownAtEnd(SECOND_NOT_SAMPLED);
        const listed = at.shown.find((s) => s.rows.length > 0)!;
        const waiting = at.shown.find((s) => s.rows.length === 0)!;
        expect([at.shown.length, listed.rows.length > 0, memoryNotices(waiting.model, true).map((n) => n.id)]).toEqual([2, true, ["waiting"]]);
        await openRecording(page, SECOND_NOT_SAMPLED, "", "xray-second-not-sampled.ndjson");
        await showAllModels(page, 2);
        expect(await hook(page, (h) => [h.webgl, h.rowCount()])).toEqual([false, listed.rows.length]);
        // The whole description: one model is listed, the other has nothing to list, and each has the name the page gives it.
        const summary = page.locator("#x3d-summary");
        const said = shownSummary(at.shown, () => true, false);
        expect(said.startsWith("2 models at the replay cursor, 1 listed in the table (1 has nothing to list). ")).toBe(true);
        expect(said).toContain(`${waiting.label} on synthetic-host (synthetic data): nothing to show at the replay cursor. No residency sample at the replay cursor yet.`);
        expect(said).toContain(`${listed.label} on synthetic-host (synthetic data): ${listed.rows.length} tensors in `);
        await expect(summary).toHaveText(said);
        // What it says is what the table lists.
        await expect(page.locator(".x3d-table caption")).toHaveText(`Tensors of ${listed.label} at the replay cursor. Activate a row to open its evidence event in the Inspector; Up and Down move between rows.`);
        await expect(page.locator(".x3d-table-count")).toContainText(`${listed.rows.length} tensors of 1 model · model and file order`);
        await expect(page.locator(".x3d-table tbody tr")).toHaveCount(listed.rows.length);
        await expect(page.locator("#view-xray3d .x3d-facts")).toHaveText("1 of 2 models shown, 1 with nothing to show");
        await expect(page.locator("#view-xray3d .x3d-notice")).toHaveText([
            "WebGL 2 is unavailable in this browser. The table below has the numbers the 3D scene would show.",
            `${waiting.label}: No residency sample at the replay cursor yet. It has nothing to show until X-ray reports one.`,
        ]);
        const legend = page.getByRole("list", { name: "3D Memory legend" });
        await expect(legend.locator('li[data-legend="model"]')).toHaveText(at.shown.map((s) => (s === waiting ? `${s.label}: nothing to show at the replay cursor` : `${s.label}: ${s.rows.length} tensors`)));
        // There is no scene: no sentence of the view says anything is drawn.
        for (const part of [summary, legend, page.locator("#view-xray3d .x3d-notices"), page.locator("#view-xray3d .x3d-facts")]) {
            await expect(part).not.toContainText(/\bdraw/i);
        }
        // The table filtered to the model that has nothing to list: it says so in place of its rows.
        await page.locator("#x3d-model").selectOption(waiting.model.key);
        await expect(page.locator(".x3d-table tbody tr")).toHaveCount(0);
        await expect(page.locator(".x3d-table-empty")).toBeVisible();
        await expect(page.locator(".x3d-table-empty")).toHaveText(`No tensors or layers of ${waiting.label} to list at the replay cursor.`);
        await expect(page.locator(".x3d-table-count")).toHaveText("");
        const filtered = shownSummary(at.shown, () => true, false, waiting);
        expect(filtered.startsWith(`2 models at the replay cursor; the table is filtered to ${waiting.label}. `)).toBe(true);
        expect(filtered).not.toContain("The table below lists every");
        await expect(summary).toHaveText(filtered);
    });

    test("a model that is mapped but not sampled yet, with a scene: one model is drawn, and the legend's axes are that model's", async ({ page }) => {
        const at = shownAtEnd(SECOND_NOT_SAMPLED);
        const listed = at.shown.find((s) => s.rows.length > 0)!;
        const waiting = at.shown.find((s) => s.rows.length === 0)!;
        await openRecording(page, SECOND_NOT_SAMPLED, "", "xray-second-not-sampled.ndjson");
        await showAllModels(page, 2);
        expect(await hook(page, (h) => [h.webgl, h.blockCount()])).toEqual([true, listed.rows.length]);
        const said = shownSummary(at.shown, () => true);
        expect(said.startsWith("2 models at the replay cursor, 1 drawn (1 has nothing to draw). ")).toBe(true);
        await expect(page.locator("#view-xray3d canvas")).toHaveAccessibleName("3D memory map of 1 model. 1 model has nothing to draw.");
        await expect(page.locator("#x3d-summary")).toHaveText(said);
        const legend = page.getByRole("list", { name: "3D Memory legend" });
        // One model has blocks: nothing stands behind another, and no axis is "each model's".
        await expect(legend).not.toContainText("one behind another");
        await expect(legend).not.toContainText("each model");
        await expect(legend.locator("li").filter({ hasText: "Left to right" })).toHaveText([`Left to right in ${listed.label}: embeddings, then the layers in order, then output`]);
        await expect(legend.locator("li").filter({ hasText: "back to front" })).toHaveText([`Rows of ${listed.label}, back to front: attn, ffn, norm`]);
        await expect(page.locator('#view-xray3d [data-notice="waiting"]')).toHaveText(`${waiting.label}: No residency sample at the replay cursor yet. It has nothing to show until X-ray reports one.`);
    });

    for (const theme of ["dark", "light"] as const) {
        test(`${theme} theme, two X-ray instances: both models with their names and a set of GPU columns each, and axe is clean`, async ({ page }, testInfo) => {
            const at = shownAtEnd(TWO_INSTANCES);
            expect(at.names.slice().sort()).toEqual([`${MODEL_FILE} · xr-0000000000b2`, `${MODEL_FILE} · xr-5f3a9c1d2e44`]);
            await openRecording(page, TWO_INSTANCES, `theme=${theme}`, "xray-two-instances.ndjson");
            await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
            await showAllModels(page, 2);
            await expectModelsApart(page, at.keys, at.names);
            // Two processes (the fixture gives every instance its own pid): a column each, although it is the same adapter.
            expect(new Set(at.view.processes.map((p) => p.pid)).size).toBe(2);
            expect(await hook(page, (h) => [h.gpuBox(0) !== null, h.gpuBox(1) !== null, h.gpuBox(2)])).toEqual([true, true, null]);
            await expect(page.locator(".x3d-gpu-item")).toHaveCount(2);
            // The control and a model's name read in the theme's text colour.
            const colors = await page.evaluate(() => {
                const root = getComputedStyle(document.documentElement);
                const probe = document.createElement("span");
                document.body.append(probe);
                probe.style.color = root.getPropertyValue("--color-text").trim();
                const text = getComputedStyle(probe).color;
                probe.remove();
                const of = (selector: string): string => getComputedStyle(document.querySelector(`#view-xray3d ${selector}`)!).color;
                return { text, option: of('.x3d-show [data-show="all"]'), name: of('.x3d-label[data-label="model:0"]') };
            });
            expect([colors.option, colors.name]).toEqual([colors.text, colors.text]);
            // The scene has the theme's five tones, as in the one-model view.
            const palette = await hook(page, (h) => h.palette());
            expect(new Set(Object.values(palette!.tones)).size).toBe(5);
            await page.locator(`[data-row-button="${at.shown[1]!.rows[5]!.id}"]`).click();
            await expect(page.locator(".x3d-selection")).toContainText(`model ${at.names[1]!}`);
            const results = await new AxeBuilder({ page }).withTags(TAGS).analyze();
            expect(results.violations.map((v) => ({ id: v.id, targets: v.nodes.map((n) => n.target.join(" ")) }))).toEqual([]);
            await page.locator("#view-xray3d .x3d-bar").scrollIntoViewIfNeeded();
            await viewportShot(page, testInfo, `xray3d-all-two-instances-${theme}`);
            await shot(page, testInfo, `xray3d-all-two-instances-${theme}-page`);
        });
    }

    test("1024x768: the two radio groups, the picker, the key and the canvas labels are over nothing", async ({ page }, testInfo) => {
        await page.setViewportSize({ width: 1024, height: 768 });
        const twins = xrayFixtureEvents({ models: 2, sameName: true }) as ObservatoryEvent[];
        const at = shownAtEnd(twins);
        await openRecording(page, twins, "", "xray-same-name.ndjson");
        await showAllModels(page, 2);
        for (const name of ["Resident", "Hard faults", "Last change"] as const) {
            await colourBy(page, name);
            await expectModelsApart(page, at.keys, at.names);
            const m = await showRects(page);
            expect(m.page.scrollWidth, "the page does not scroll sideways").toBeLessThanOrEqual(m.page.innerWidth);
            // The two groups are one line each, one above the other, inside their box and above the canvas.
            expect(m.show.bottom - m.show.top, "Show is one line").toBeLessThan(30);
            expect(m.colourBy.bottom - m.colourBy.top, "Colour by is one line").toBeLessThan(30);
            expect(intersects(m.show, m.colourBy), "Show over Colour by").toBe(false);
            expect(m.show.bottom).toBeLessThanOrEqual(m.colourBy.top + 0.5);
            expect(m.controls.bottom, "the controls end above the canvas").toBeLessThanOrEqual(m.wrap.top + 0.5);
            expect(m.show.right).toBeLessThanOrEqual(m.controls.right + 0.5);
            for (const [what, r] of [["the picker", m.picker], ["the model's facts", m.model], ["the camera buttons", m.camera]] as const) {
                expect(intersects(m.controls, r), `the controls over ${what}`).toBe(false);
                expect(r.bottom, `${what} above the canvas`).toBeLessThanOrEqual(m.wrap.top + 0.5);
            }
            expect(intersects(m.picker, m.camera), "the picker over the camera buttons").toBe(false);
            // The key is inside the canvas frame.
            expect(m.key.top).toBeGreaterThanOrEqual(m.wrap.top);
            expect(m.key.bottom).toBeLessThanOrEqual(m.wrap.bottom);
            expect(m.key.right).toBeLessThanOrEqual(m.wrap.right);
        }
        await colourBy(page, "Hard faults");
        await page.locator("#view-xray3d .x3d-bar").scrollIntoViewIfNeeded();
        await viewportShot(page, testInfo, "xray3d-all-1024x768");
        // The canvas alone, with both models, their names and the key.
        const sceneShot = path.join(process.env.E2E_SHOTS_DIR ?? path.join(process.cwd(), "test-results", "shots"), "xray3d-all-1024x768-scene.png");
        await page.locator("#view-xray3d .x3d-canvas-wrap").screenshot({ path: sceneShot, animations: "disabled" });
        await testInfo.attach("xray3d-all-1024x768-scene", { path: sceneShot, contentType: "image/png" });
        // The table scrolls inside its own box; its first columns are in sight.
        await page.locator("#view-xray3d .x3d-tensors").scrollIntoViewIfNeeded();
        expect(await page.locator(".x3d-table thead th").allTextContents()).toEqual(MODEL_COLUMNS);
        const t = await page.evaluate(() => {
            const wrap = document.querySelector("#view-xray3d .x3d-table-wrap")!.getBoundingClientRect();
            const heads = [...document.querySelectorAll("#view-xray3d .x3d-table thead th")].map((el) => el.getBoundingClientRect());
            return { wrap: { left: wrap.left, right: wrap.right }, heads: heads.map((r) => ({ left: r.left, right: r.right })), scroll: document.documentElement.scrollWidth <= window.innerWidth };
        });
        expect(t.scroll).toBe(true);
        for (const head of t.heads.slice(0, 3)) {
            expect(head.left).toBeGreaterThanOrEqual(t.wrap.left - 0.5);
            expect(head.right).toBeLessThanOrEqual(t.wrap.right + 0.5);
        }
        await viewportShot(page, testInfo, "xray3d-all-1024x768-table");
    });

    test("two X-ray instances attached to one process share one set of GPU columns; without a pid the columns are per X-ray instance and say so", async ({ page }) => {
        // SYNTHETIC: the second instance's events carry the first one's pid, as two X-rays attached to one process do.
        const second = xrayFixtureEvents({ instanceId: "xr-0000000000b2", layers: 6, startMonoNs: EVENTS[0]!.mono_ns + 500_000 }) as ObservatoryEvent[];
        const onePid = [...EVENTS, ...withPid(second, 4242)].sort((a, b) => a.mono_ns - b.mono_ns);
        const at = shownAtEnd(onePid);
        await openRecording(page, onePid, "", "xray-two-instances-one-pid.ndjson");
        await showAllModels(page, 2);
        await expectModelsApart(page, at.keys, at.names);
        // One process: one column, one entry, named for both models.
        expect(await hook(page, (h) => [h.gpuBox(0) !== null, h.gpuBox(1)])).toEqual([true, null]);
        await expect(page.locator(".x3d-gpu-item")).toHaveCount(1);
        await expect(page.locator("#x3d-gpu-title")).toHaveText("GPU memory per process");
        await expect(page.locator(".x3d-gpu-item strong")).toContainText(`process of ${at.names.join(" and ")}`);
        const legend = page.getByRole("list", { name: "3D Memory legend" });
        await expect(legend).toContainText("the models of one process share one set of columns");
        expect(at.view.processes.map((p) => [p.pid, p.instances.length])).toEqual([[4242, 2]]);

        // SYNTHETIC: neither instance reports a pid. The columns are per X-ray instance, and the words say that.
        const noPid = [...withPid(EVENTS, null), ...withPid(second, null)].sort((a, b) => a.mono_ns - b.mono_ns);
        await openRecording(page, noPid, "", "xray-two-instances-no-pid.ndjson");
        await showAllModels(page, 2);
        expect(await hook(page, (h) => [h.gpuBox(0) !== null, h.gpuBox(1) !== null, h.gpuBox(2)])).toEqual([true, true, null]);
        await expect(page.locator(".x3d-gpu-item")).toHaveCount(2);
        await expect(page.locator("#x3d-gpu-title")).toHaveText("GPU memory per X-ray instance (process id not in view)");
        await expect(page.locator(".x3d-gpu-item strong").first()).toContainText("X-ray instance of ");
        await expect(page.locator(".x3d-gpu-item strong").first()).toContainText("(process id not in view)");
        await expect(legend).toContainText("one set of columns per X-ray instance (process id not in view)");
        await expect(legend).not.toContainText("the models of one process");
    });

    test("Last change with a tensors-mode model beside a layers-mode model: one table, and a layer cell's last change reads 'not reported'", async ({ page }) => {
        // SYNTHETIC: a second X-ray instance that sends no tensor table, as an X-ray older than 0.2.0: layers mode.
        const second = xrayFixtureEvents({ instanceId: "xr-0000000000b2", layers: 6, startMonoNs: EVENTS[0]!.mono_ns + 500_000 }) as ObservatoryEvent[];
        const older = renumbered(
            second.filter((e) => e.event_type !== "xray.model.tensors" && e.event_type !== "xray.faults.tensors").map((e) => ({ ...e, producer: { ...e.producer, version: "0.1.0" } })),
        );
        const merged = [...EVENTS, ...older].sort((a, b) => a.mono_ns - b.mono_ns);
        const at = shownAtEnd(merged, "recency");
        const tensors = at.shown.find((s) => s.model.mode === "tensors")!;
        const cells = at.shown.find((s) => s.model.mode === "layers")!;
        expect([tensors.scale.by, cells.scale.by]).toEqual(["recency", "resident"]);
        await openRecording(page, merged, "", "xray-tensors-and-layers.ndjson");
        await showAllModels(page, 2);
        await colourBy(page, "Last change");
        await expect(page.locator(".x3d-tensors h3")).toHaveText("Tensors and layers");
        // The name column is over tensors and layer cells, and says so.
        expect(await page.locator(".x3d-table thead th").allTextContents()).toEqual(["Model", "Tensor or layer", "Last change", ...SEVEN_COLUMNS.slice(1)]);
        await expect(page.locator(".x3d-table tbody tr")).toHaveCount(at.blocks);
        // The notice is about the older X-ray's model only: the other model's tensors are on screen beside it.
        expect(cells.model.layerBucket).toBe(1);
        await expect(page.locator("#view-xray3d .x3d-notice")).toHaveText([`${cells.label}: Per-tensor detail needs Sonder X-ray 0.2.0 or newer. Its X-ray reports per-layer residency only: one layer cell per layer.`]);
        await expect(page.locator("#view-xray3d .x3d-notices")).not.toContainText("This session");
        // The legend's axes name the model they are of: "each model" would be untrue of the one with layer cells.
        const legend = page.getByRole("list", { name: "3D Memory legend" });
        await expect(legend.locator("li").filter({ hasText: "Left to right" })).toHaveText([
            `Left to right in ${tensors.label}: embeddings, then the layers in order, then output`,
            `Left to right in ${cells.label}: one slab per layer, in order`,
        ]);
        await expect(legend.locator("li").filter({ hasText: "Rows" })).toHaveText([`Rows of ${tensors.label}, back to front: attn, ffn, norm`]);
        await expect(legend.locator("li").filter({ hasText: "Block length" })).toHaveText([
            `Block length in ${tensors.label}, front to back: tensor size (16× the bytes = 2× the length); 1 MiB or less is the shortest, 1 GiB or more the longest`,
        ]);
        await expect(legend.locator("li").filter({ hasText: "Back to front: the models" })).toHaveText([`Back to front: the models one behind another (${at.names.join("; ")})`]);
        await expect(legend).not.toContainText("each model");
        await expect(page.locator("#view-xray3d .x3d-lede")).toHaveText(
            "One block per tensor, or per layer cell of a model file with per-layer residency only, coloured by the time since its resident share last changed by 5 points or more, at the replay cursor (Sonder X-ray). A model without that data is coloured by its resident share (see the legend).",
        );
        await expect(page.locator("#x3d-summary")).toContainText(`${cells.label} on synthetic-host (synthetic data): per-layer residency only, ${cells.rows.length} layer cells.`);
        await expect(page.locator(".x3d-table-count")).toContainText(`${tensors.rows.length} tensors and ${cells.rows.length} layer cells of 2 models`);
        // Per row: the text of its "Last change" cell, its tooltip, and whether the swatch stands in that cell.
        const read = await page.locator(".x3d-table tbody tr").evaluateAll((trs) =>
            trs.map((tr): [string, string, string, boolean] => {
                const span = tr.querySelector(".x3d-change > span:not(.x3d-tone)");
                return [tr.getAttribute("data-row") ?? "", span?.textContent ?? "", span?.getAttribute("title") ?? "", tr.querySelector(".x3d-change .x3d-tone") !== null];
            }),
        );
        const byId = new Map(read.map((r) => [r[0], r]));
        // A layer cell has no change time: it says so, and its swatch stays beside its resident share.
        for (const r of cells.rows) {
            expect(byId.get(r.id)).toEqual([r.id, "not reported", "X-ray reports no residency changes for this row: its model has no per-tensor list in view", false]);
        }
        // A tensor has its own value, and the swatch beside it.
        expect(tensors.rows.some((r) => r.lastChangeNs !== null)).toBe(true);
        for (const r of tensors.rows) {
            expect([byId.get(r.id)![1], byId.get(r.id)![3]]).toEqual([changeText(r, tensors.scale), true]);
            if (r.lastChangeNs !== null) {
                expect(byId.get(r.id)![2]).toContain("before its model's latest sample:");
            }
        }
        expect(tensors.rows.some((r) => changeText(r, tensors.scale) === "no change in view")).toBe(true);
        // A layer cell has no size, group or type (X-ray's layer samples carry none): each cell says so in the same words, none is a dash or blank.
        const heads = await page.locator(".x3d-table thead th").allTextContents();
        for (const column of ["Size", "Group", "Type"]) {
            const at = heads.indexOf(column);
            expect(at).toBeGreaterThan(0);
            await expect(page.locator(`.x3d-table tr[data-row="${cells.rows[0]!.id}"] > *`).nth(at)).toHaveText("not reported");
            await expect(page.locator(`.x3d-table tr[data-row="${tensors.rows[0]!.id}"] > *`).nth(at)).not.toHaveText("not reported");
        }
        // The readout of a layer cell says nothing about a change either.
        await page.locator(`[data-row-button="${cells.rows[0]!.id}"]`).click();
        await expect(page.locator(".x3d-selection")).toContainText(`model ${cells.label}`);
        await expect(page.locator(".x3d-selection")).not.toContainText("residency change");
    });

    test("the choice All models does not carry over to another recording: a one-model recording opened next looks as it always did", async ({ page }) => {
        await openRecording(page, MAIN_AND_DRAFT, "", "xray-main-and-draft.ndjson");
        await showAllModels(page, 2);
        // Another recording in the same page, without a reload: one model only.
        await page.locator("#file-input").setInputFiles({ name: "xray-synthetic.ndjson", mimeType: "application/x-ndjson", buffer: Buffer.from(ndjson(EVENTS)) });
        await expect(page.locator("#source-badge")).toContainText("xray-synthetic.ndjson");
        await expect.poll(() => hook(page, (h) => [h.showMode(), h.modelsShown(), h.rowCount()])).toEqual(["one", 1, TENSORS]);
        await expect(showGroup(page)).toBeHidden();
        await expect(page.locator("#view-xray3d .x3d-show-status")).toHaveText("");
        await expect(page.locator("#view-xray3d .x3d-show-reason")).toHaveText("");
        expect(await page.locator(".x3d-table thead th").allTextContents()).toEqual(SEVEN_COLUMNS);
        await expect(page.locator("#x3d-gpu-title")).toHaveText("GPU memory of the process");
        await expect(page.locator("#view-xray3d .x3d-picker")).toBeHidden();
        await expect(page.locator('#view-xray3d .x3d-label[data-label^="model:"]')).toHaveCount(0);
        // Scrubbing in it says nothing either.
        await scrubTo(page, 400);
        await expect(page.locator("#view-xray3d .x3d-show-status")).toHaveText("");
        // A two-model recording opened after that starts on One model, as a new tab does.
        await page.locator("#file-input").setInputFiles({ name: "xray-main-and-draft-again.ndjson", mimeType: "application/x-ndjson", buffer: Buffer.from(ndjson(MAIN_AND_DRAFT)) });
        await expect(page.locator("#source-badge")).toContainText("xray-main-and-draft-again.ndjson");
        await expect(showGroup(page)).toBeVisible();
        await expect(showRadio(page, "One model")).toBeChecked();
        expect(await hook(page, (h) => [h.showMode(), h.modelsShown()])).toEqual(["one", 1]);
        await expect(page.locator("#view-xray3d .x3d-show-status")).toHaveText("");
    });

    test("a model in the Resident tones beside one in Hard faults: the legend lists what the five tones mean for it", async ({ page }) => {
        // SYNTHETIC: one X-ray instance started with --hard-faults and one without.
        const merged = [...EVENTS, ...(xrayFixtureEvents({ instanceId: "xr-0000000000b2", layers: 6, hardFaultTracing: false, startMonoNs: EVENTS[0]!.mono_ns + 500_000 }) as ObservatoryEvent[])].sort(
            (a, b) => a.mono_ns - b.mono_ns,
        );
        const at = shownAtEnd(merged, "faults");
        const untraced = at.shown.find((s) => s.reason !== null)!;
        await openRecording(page, merged, "", "xray-one-untraced.ndjson");
        await showAllModels(page, 2);
        const legend = page.getByRole("list", { name: "3D Memory legend" });
        // In Resident every model is in the key's tones: no extra lines.
        await expect(legend.locator('li[data-legend="resident-tones"]')).toHaveCount(0);
        await colourBy(page, "Hard faults");
        await expect(legend.locator('li[data-legend="resident-tones"]')).toHaveText(`Resident tones (${untraced.label}): the same five colours, by the share that is resident in RAM`);
        const entries = legend.locator("li[data-resident-tone]");
        await expect(entries).toHaveText(["Cold, not resident", "Under 25% resident", "25% to under 50% resident", "50% to under 90% resident", "90% or more resident"]);
        expect(await entries.evaluateAll((els) => els.map((el) => el.querySelector(".swatch")?.className.match(/xray-(\w+)/)?.[1]))).toEqual(["cold", "low", "mid", "high", "full"]);
        // The sentence under the title speaks of the models, and of the one without the data.
        await expect(page.locator("#view-xray3d .x3d-lede")).toHaveText(
            "One block per tensor of each model file shown, coloured by its cumulative hard faults at the replay cursor (Sonder X-ray). A model without that data is coloured by its resident share (see the legend).",
        );
        await showRadio(page, "One model").check();
        await expect(legend.locator('li[data-legend="resident-tones"]')).toHaveCount(0);
    });

    test("focus is not lost when the Show control goes away under it: it moves to the checked Colour by option", async ({ page }) => {
        const merged = lateSecondInstance();
        const start = EVENTS[0]!.mono_ns;
        await openRecording(page, merged, "", "xray-late-second-instance.ndjson");
        await showAllModels(page, 2);
        await showRadio(page, "All models").focus();
        await expect(showRadio(page, "All models")).toBeFocused();
        // The cursor moves to where one model is in view while the focus is on the control (no click, no key on the scrubber).
        await page.evaluate((value) => {
            const scrubber = document.querySelector<HTMLInputElement>("#scrubber")!;
            scrubber.value = String(value);
            scrubber.dispatchEvent(new Event("input", { bubbles: true }));
        }, scrubValueAt(merged, start + 10 * SECOND));
        await expect.poll(() => hook(page, (h) => [h.showMode(), h.modelsShown()])).toEqual(["one", 1]);
        await expect(showGroup(page)).toBeHidden();
        await expect(colourRadio(page, "Resident")).toBeFocused();
    });

    test("a selection belongs to its model: the fallback to one model does not move it to a tensor of the same name, and the picker takes it along", async ({ page }) => {
        const merged = lateSecondInstance();
        const start = EVENTS[0]!.mono_ns;
        const lateKey = modelsInView(buildXray3dView(merged).models).find((m) => m.instance === "xr-0000000000b2")!.key;
        await openRecording(page, merged, "", "xray-late-second-instance.ndjson");
        await showAllModels(page, 2);
        await page.locator(`[data-row-button="${shownRowId(lateKey, "blk.1.attn_q.weight")}"]`).click();
        await expect(page.locator(".x3d-selection")).toContainText("Selected blk.1.attn_q.weight · model synthetic-xray-12l.gguf · xr-0000000000b2");
        // Before the second model: the first model has a tensor of that name, and it is not the one that was selected.
        await scrubTo(page, scrubValueAt(merged, start + 10 * SECOND));
        await expect.poll(() => hook(page, (h) => [h.showMode(), h.modelsShown()])).toEqual(["one", 1]);
        await expect(page.locator(`.x3d-table tr[data-row="blk.1.attn_q.weight"]`)).toHaveCount(1);
        // The sentence says which mapping the selection is of, so it is true while a tensor of that name is listed.
        await expect(page.locator(".x3d-selection-gone")).toHaveText(
            "The selected tensor (blk.1.attn_q.weight) of mapping 1 of synthetic-xray-12l.gguf (X-ray xr-0000000000b2) is not shown at the replay cursor.",
        );
        await expect(page.locator(".x3d-table tr.selected")).toHaveCount(0);
        // It returns with its model.
        await scrubTo(page, 1000);
        await expect.poll(() => hook(page, (h) => [h.showMode(), h.selected()])).toEqual(["all", shownRowId(lateKey, "blk.1.attn_q.weight")]);

        // One process with two models that share tensor names.
        const at = shownAtEnd(MAIN_AND_DRAFT);
        const [main, draft] = at.shown as [(typeof at.shown)[number], (typeof at.shown)[number]];
        await openRecording(page, MAIN_AND_DRAFT, "", "xray-main-and-draft.ndjson");
        const picker = page.locator("#x3d-model");
        // A selection made in One model has no model of its own, as before: the picker shows the tensor of that name in the other model.
        await picker.selectOption(main.model.key);
        await page.locator('[data-row-button="blk.2.attn_q.weight"]').click();
        await picker.selectOption(draft.model.key);
        await expect.poll(() => hook(page, (h) => [h.modelKey(), h.selected()])).toEqual([draft.model.key, "blk.2.attn_q.weight"]);
        await expect(page.locator(".x3d-selection")).toContainText("Selected blk.2.attn_q.weight");
        // All models then shows it where the user last saw it: in the draft model.
        await showAllModels(page, 2);
        expect(await hook(page, (h) => h.selected())).toBe(shownRowId(draft.model.key, "blk.2.attn_q.weight"));
        await expect(page.locator(".x3d-selection")).toContainText(`Selected blk.2.attn_q.weight · model ${draft.label} ·`);
        // A selection made in All models is of one model. One model shows that model; a pick of the other model in the picker takes the selection along.
        await page.locator(`[data-row-button="${shownRowId(main.model.key, "blk.3.ffn_up.weight")}"]`).click();
        await showRadio(page, "One model").check();
        await expect.poll(() => hook(page, (h) => [h.showMode(), h.modelKey(), h.selected()])).toEqual(["one", main.model.key, "blk.3.ffn_up.weight"]);
        await picker.selectOption(draft.model.key);
        await expect(page.locator(".x3d-selection")).toContainText("Selected blk.3.ffn_up.weight");
        await showAllModels(page, 2);
        expect(await hook(page, (h) => h.selected())).toBe(shownRowId(draft.model.key, "blk.3.ffn_up.weight"));
    });

    test("a re-map while all models are shown: the names in the scene, the table, the filter and the legend follow the models", async ({ page }) => {
        // SYNTHETIC: one process with two models; the first is unmapped and mapped again (a new mapping number) at tick 20.
        const remap = xrayFixtureEvents({ models: 2, remapTick: 20 }) as ObservatoryEvent[];
        const start = remap[0]!.mono_ns;
        const last = remap[remap.length - 1]!.mono_ns;
        const beforeValue = scrubValueAt(remap, start + 10 * SECOND);
        const before = shownAtEnd(remap.filter((e) => e.mono_ns <= start + ((last - start) * beforeValue) / 1000));
        const after = shownAtEnd(remap);
        expect([before.keys.length, after.keys.length]).toEqual([2, 2]);
        // The re-mapped file is a new model (a new mapping number), and it stands in another place: after the draft model.
        expect(after.keys).not.toEqual(before.keys);
        expect(after.names).toEqual([...before.names].reverse());
        await openRecording(page, remap, "", "xray-remap-two-models.ndjson");
        await showAllModels(page, 2);
        const sceneNames = page.locator('#view-xray3d .x3d-label[data-label^="model:"]');
        const legend = page.getByRole("list", { name: "3D Memory legend" });
        const cellNames = (): Promise<(string | null)[]> => page.locator(".x3d-table tbody tr td.x3d-model-cell").evaluateAll((els) => [...new Set(els.map((el) => el.textContent))]);
        await expectModelsApart(page, after.keys, after.names);
        await expect(legend.locator('li[data-legend="model"]')).toHaveText(shownModelLines("resident", after.shown));
        expect(await cellNames()).toEqual(after.names);
        expect(await page.locator("#x3d-model option").allTextContents()).toEqual(["All", ...after.names]);
        // Before the re-map: the first mapping, under its own name. The choice stays, and nothing is said.
        await scrubTo(page, beforeValue);
        await expect.poll(() => hook(page, (h) => [h.showMode(), h.modelsShown(), h.blockCount()])).toEqual(["all", 2, before.blocks]);
        await expect(sceneNames).toHaveText(before.names);
        await expect(legend.locator('li[data-legend="model"]')).toHaveText(shownModelLines("resident", before.shown));
        expect(await cellNames()).toEqual(before.names);
        expect(await page.locator("#x3d-model option").allTextContents()).toEqual(["All", ...before.names]);
        await expect(page.locator("#view-xray3d .x3d-show-status")).toHaveText("");
        // And forward again over the re-map.
        await scrubTo(page, 1000);
        await expect.poll(() => hook(page, (h) => [h.showMode(), h.modelsShown(), h.blockCount()])).toEqual(["all", 2, after.blocks]);
        await expect(sceneNames).toHaveText(after.names);
        expect(await hook(page, (h) => h.blockIds())).toEqual(after.shown.flatMap((s) => s.rows.map((r) => r.id)));
        await expectModelsApart(page, after.keys, after.names);
    });

    test("a listed model that is unmapped while all models are shown: the others are drawn, and the legend names it as not shown", async ({ page }) => {
        // SYNTHETIC: a process with two models whose first is unmapped at tick 20 and not mapped again (the fixture's
        // re-map with the new mapping's events taken out), and a second X-ray instance with one model.
        const remap = xrayFixtureEvents({ models: 2, remapTick: 20 }) as ObservatoryEvent[];
        const unmapAt = remap.findIndex((e) => e.event_type === "xray.model.unmapped");
        const stays = renumbered(remap.filter((e, i) => i <= unmapAt || (e.attributes as { mapping?: number }).mapping !== 3));
        const second = xrayFixtureEvents({ instanceId: "xr-0000000000b2", layers: 6, startMonoNs: remap[0]!.mono_ns + 500_000 }) as ObservatoryEvent[];
        const merged = [...stays, ...second].sort((a, b) => a.mono_ns - b.mono_ns);
        const at = shownAtEnd(merged);
        const unmapped = at.view.models.filter((m) => m.unmapped);
        expect([at.view.models.length, unmapped.length, at.keys.length]).toEqual([3, 1, 2]);
        const gone = modelShortLabels(at.view.models).get(unmapped[0]!.key)!;
        expect(at.names).not.toContain(gone);
        await openRecording(page, merged, "", "xray-one-unmapped-of-three.ndjson");
        await showAllModels(page, 2);
        await expectModelsApart(page, at.keys, at.names);
        expect(await hook(page, (h) => h.blockCount())).toBe(at.blocks);
        const legend = page.getByRole("list", { name: "3D Memory legend" });
        await expect(legend.locator('li[data-legend="model"]')).toHaveText(shownModelLines("resident", at.shown, [gone]));
        await expect(legend.locator('li[data-legend="model"]').last()).toHaveText(`${gone}: unmapped, not shown`);
        // The table and its filter have the models shown only; the control still offers both views.
        expect(await page.locator(".x3d-table tbody tr td.x3d-model-cell").evaluateAll((els) => [...new Set(els.map((el) => el.textContent))])).toEqual(at.names);
        expect(await page.locator("#x3d-model option").allTextContents()).toEqual(["All", ...at.names]);
        await expect(page.locator("#view-xray3d .x3d-facts")).toHaveText("2 models shown");
        // One model lists all three in its picker, the unmapped one among them.
        await showRadio(page, "One model").check();
        await expect(page.locator("#x3d-model option")).toHaveCount(3);
    });

    test("the 3D context is lost while all models are shown: the note says so, the table and the legend carry the view, and the scene returns", async ({ page }) => {
        const at = shownAtEnd(MAIN_AND_DRAFT);
        await openRecording(page, MAIN_AND_DRAFT, "", "xray-main-and-draft.ndjson");
        await showAllModels(page, 2);
        await expectModelsApart(page, at.keys, at.names);
        await page.evaluate(() => {
            const canvas = document.querySelector<HTMLCanvasElement>("#view-xray3d canvas")!;
            const lose = canvas.getContext("webgl2")!.getExtension("WEBGL_lose_context")!;
            (window as unknown as { __lose: WEBGL_lose_context }).__lose = lose;
            lose.loseContext();
        });
        await expect(page.locator("#view-xray3d canvas")).toBeHidden();
        await expect(page.locator("#view-xray3d .x3d-labels")).toBeHidden();
        await expect(page.locator("#view-xray3d .x3d-canvas-note")).toHaveText("The 3D context was lost. The table below has the same data; the scene returns when the browser restores the context.");
        // Nothing is drawn while the context is away, and the description of the scene does not say so.
        await expect(page.locator("#x3d-summary")).toContainText("2 models at the replay cursor, listed together in the table. ");
        // With the table filtered to one model, neither the note nor the summary says the table has every model's data.
        await page.locator("#x3d-model").selectOption(at.keys[1]!);
        await expect(page.locator(".x3d-table tbody tr")).toHaveCount(at.shown[1]!.rows.length);
        await expect(page.locator("#x3d-summary")).toContainText(`2 models at the replay cursor; the table is filtered to ${at.names[1]!}. `);
        await expect(page.locator("#view-xray3d .x3d-canvas-note")).toHaveText(
            `The 3D context was lost. The table below is filtered to ${at.names[1]!}; without the filter it has the same data. The scene returns when the browser restores the context.`,
        );
        await page.locator("#x3d-model").selectOption("");
        await expect(page.locator("#view-xray3d .x3d-canvas-note")).toHaveText("The 3D context was lost. The table below has the same data; the scene returns when the browser restores the context.");
        await expect(page.locator("#x3d-summary")).toContainText("2 models at the replay cursor, listed together in the table. ");
        // The view is still all models: the table with its Model column, the legend's line per model, the readout.
        expect(await hook(page, (h) => [h.showMode(), h.modelsShown(), h.rowCount()])).toEqual(["all", 2, at.blocks]);
        expect(await page.locator(".x3d-table thead th").allTextContents()).toEqual(MODEL_COLUMNS);
        await expect(page.locator(".x3d-table tbody tr")).toHaveCount(at.blocks);
        const legend = page.getByRole("list", { name: "3D Memory legend" });
        await expect(legend.locator('li[data-legend="model"]')).toHaveText(shownModelLines("resident", at.shown));
        const target = at.shown[1]!.rows.find((r) => r.name === "blk.2.attn_q.weight")!;
        await page.locator(`[data-row-button="${target.id}"]`).click();
        await expect(page.locator(".x3d-selection")).toContainText(`Selected blk.2.attn_q.weight · model ${at.names[1]!} ·`);
        // A cursor move while the context is away changes the table, and nothing throws.
        await scrubTo(page, 700);
        await expect.poll(() => hook(page, (h) => [h.showMode(), h.modelsShown()])).toEqual(["all", 2]);
        await scrubTo(page, 1000);
        // The browser restores the context: both models are drawn again under their names.
        await page.evaluate(() => (window as unknown as { __lose: WEBGL_lose_context }).__lose.restoreContext());
        await expect(page.locator("#view-xray3d canvas")).toBeVisible();
        await expect(page.locator("#view-xray3d .x3d-canvas-note")).toBeHidden();
        await expect(page.locator("#x3d-summary")).toContainText("2 models at the replay cursor, drawn one behind another. ");
        await expect.poll(() => hook(page, (h) => h.blockCount())).toBe(at.blocks);
        await page.locator("#view-xray3d canvas").scrollIntoViewIfNeeded();
        await expectModelsApart(page, at.keys, at.names);
        expect(await hook(page, (h) => h.selected())).toBe(target.id);
    });

    test("the table filtered to one model: the summary says what the table lists, and a block picked in another model ends the filter", async ({ page }) => {
        const at = shownAtEnd(MAIN_AND_DRAFT);
        const [main, draft] = at.shown as [(typeof at.shown)[number], (typeof at.shown)[number]];
        await openRecording(page, MAIN_AND_DRAFT, "", "xray-main-and-draft.ndjson");
        await showAllModels(page, 2);
        const summary = page.locator("#x3d-summary");
        /** How many models the summary says the table lists every tensor of. */
        const lists = async (): Promise<number> => ((await summary.textContent()) ?? "").split("The table below lists every tensor.").length - 1;
        await expect(summary).toContainText("2 models at the replay cursor, drawn one behind another. ");
        await expect.poll(lists).toBe(2);
        // The legend lists the models in their order; it does not say where their names stand (a name can be left out under the key).
        const legend = page.getByRole("list", { name: "3D Memory legend" });
        await expect(legend).toContainText(`Back to front: the models one behind another (${at.names.join("; ")})`);
        // The "File order" button says what its order is here: by model first.
        const fileOrder = page.locator("#view-xray3d button", { hasText: "File order" });
        await expect(fileOrder).toHaveCount(1);
        await expect(fileOrder).toHaveAttribute("title", "Sort the table by model, and each model in the order of its file");
        const picker = page.locator("#x3d-model");
        await picker.selectOption(draft.model.key);
        await expect(page.locator(".x3d-table tbody tr")).toHaveCount(draft.rows.length);
        // The summary says so, and only the model whose rows are in the table is said to be listed there.
        await expect(summary).toContainText(`2 models at the replay cursor, drawn one behind another; the table is filtered to ${draft.label}. `);
        await expect.poll(lists).toBe(1);
        const said = (await summary.textContent()) ?? "";
        expect(said.indexOf("The table below lists every tensor.")).toBeGreaterThan(said.indexOf(`${draft.model.modelFile} on `));
        // The caption and the count line name what is listed.
        await expect(page.locator(".x3d-table caption")).toContainText(`Tensors of ${draft.label} at the replay cursor.`);
        await expect(page.locator(".x3d-table-count")).toContainText(`${draft.rows.length} tensors of 1 model`);
        // A block of the main model picked in the scene: the table lists every model again, and the summary follows.
        await page.locator("#view-xray3d canvas").scrollIntoViewIfNeeded();
        const point = await page.evaluate((id) => window.__observatoryXray3d!.screenPoint(id), main.rows.find((r) => r.name === "blk.5.ffn_up.weight")!.id);
        expect(point).not.toBeNull();
        await page.mouse.click(point!.x, point!.y);
        await expect(picker).toHaveValue("");
        await expect(page.locator(".x3d-table tbody tr")).toHaveCount(at.blocks);
        await expect(summary).toContainText("2 models at the replay cursor, drawn one behind another. ");
        await expect.poll(lists).toBe(2);
        // One model again: the button's order is the file's, as it always was there.
        await showRadio(page, "One model").check();
        await expect.poll(() => hook(page, (h) => h.showMode())).toBe("one");
        await expect(fileOrder).toHaveAttribute("title", "Sort the table in the order of the model file");
    });

    test("route A: a selection made in One model whose tensor only one model has is shown on that model in All models, whatever the picker was on", async ({ page }) => {
        const at = shownAtEnd(MAIN_AND_DRAFT);
        const [main, draft] = at.shown as [(typeof at.shown)[number], (typeof at.shown)[number]];
        // The main model has 12 layers and the draft 6: only the main model has a tensor of layer 11.
        expect([main.rows.some((r) => r.name === "blk.11.attn_q.weight"), draft.rows.some((r) => r.name === "blk.11.attn_q.weight")]).toEqual([true, false]);
        await openRecording(page, MAIN_AND_DRAFT, "", "xray-main-and-draft.ndjson");
        const picker = page.locator("#x3d-model");
        await picker.selectOption(main.model.key);
        await page.locator('[data-row-button="blk.11.attn_q.weight"]').click();
        await expect(page.locator(".x3d-selection")).toContainText("Selected blk.11.attn_q.weight");
        // The draft model has no such tensor: the sentence is true here.
        await picker.selectOption(draft.model.key);
        await expect.poll(() => hook(page, (h) => h.modelKey())).toBe(draft.model.key);
        await expect(page.locator('.x3d-table tr[data-row="blk.11.attn_q.weight"]')).toHaveCount(0);
        await expect(page.locator(".x3d-selection-gone")).toHaveText("The selected tensor (blk.11.attn_q.weight) is not in the model shown at the replay cursor.");
        // All models draws the main model's tensor: it is the selected one, and nothing says it is not shown.
        await showAllModels(page, 2);
        await expect(page.locator(".x3d-selection")).toContainText(`Selected blk.11.attn_q.weight · model ${main.label} ·`);
        await expect(page.locator(".x3d-selection-gone")).toHaveCount(0);
        await expect(page.locator(".x3d-table tr.selected")).toHaveCount(1);
        expect(await hook(page, (h) => h.selected())).toBe(shownRowId(main.model.key, "blk.11.attn_q.weight"));
        // Back to one model: the model of the selection.
        await showRadio(page, "One model").check();
        await expect.poll(() => hook(page, (h) => [h.showMode(), h.modelKey(), h.selected()])).toEqual(["one", main.model.key, "blk.11.attn_q.weight"]);
        await expect(page.locator(".x3d-table tr.selected")).toHaveCount(1);
    });

    test("route B: a selection made during a one-model fallback survives a cursor with no model and is shown when all models return", async ({ page }) => {
        const merged = lateSecondInstance();
        const start = EVENTS[0]!.mono_ns;
        const firstKey = modelsInView(buildXray3dView(merged).models).find((m) => m.instance !== "xr-0000000000b2")!.key;
        const firstLabel = shownAtEnd(merged).shown.find((s) => s.model.key === firstKey)!.label;
        // At the very start X-ray is attached and no model is mapped yet.
        const atStart = buildXray3dView(merged.filter((e) => e.mono_ns <= merged[0]!.mono_ns));
        expect([atStart.present, atStart.models.length]).toEqual([true, 0]);
        await openRecording(page, merged, "", "xray-late-second-instance.ndjson");
        await showAllModels(page, 2);
        // Before the second model: one model is shown, and a tensor of it is selected there.
        await scrubTo(page, scrubValueAt(merged, start + 10 * SECOND));
        await expect.poll(() => hook(page, (h) => [h.showMode(), h.modelsShown(), h.modelKey()])).toEqual(["one", 1, firstKey]);
        await page.locator('[data-row-button="blk.1.attn_q.weight"]').click();
        await expect(page.locator(".x3d-selection")).toContainText("Selected blk.1.attn_q.weight");
        // To the start (no model), then to the end in one step (two models).
        await scrubTo(page, 0);
        await expect.poll(() => hook(page, (h) => [h.modelsShown(), h.rowCount()])).toEqual([0, 0]);
        await scrubTo(page, 1000);
        await expect.poll(() => hook(page, (h) => [h.showMode(), h.modelsShown()])).toEqual(["all", 2]);
        await expect(page.locator(".x3d-selection")).toContainText(`Selected blk.1.attn_q.weight · model ${firstLabel} ·`);
        await expect(page.locator(".x3d-selection-gone")).toHaveCount(0);
        await expect(page.locator(".x3d-table tr.selected")).toHaveCount(1);
        expect(await hook(page, (h) => h.selected())).toBe(shownRowId(firstKey, "blk.1.attn_q.weight"));
    });

    test("three mappings of one file and one shape: when the first leaves and a third enters in one step, the names in the scene change although no label moves", async ({ page }) => {
        // SYNTHETIC: two mappings of one file with one layer each; mapping 1 is unmapped and mapping 3 mapped at tick 20.
        const swap = xrayFixtureEvents({ models: 2, sameName: true, layers: 1, remapTick: 20 }) as ObservatoryEvent[];
        const start = swap[0]!.mono_ns;
        const last = swap[swap.length - 1]!.mono_ns;
        const beforeValue = scrubValueAt(swap, start + 10 * SECOND);
        const before = shownAtEnd(swap.filter((e) => e.mono_ns <= start + ((last - start) * beforeValue) / 1000));
        const after = shownAtEnd(swap);
        expect(before.names).toEqual([`${MODEL_FILE} · mapping 1`, `${MODEL_FILE} · mapping 2`]);
        expect(after.names).toEqual([`${MODEL_FILE} · mapping 2`, `${MODEL_FILE} · mapping 3`]);
        expect(after.blocks).toBe(before.blocks);
        await openRecording(page, swap, "", "xray-three-mappings-one-shape.ndjson");
        await showAllModels(page, 2);
        await scrubTo(page, beforeValue);
        await expect.poll(() => hook(page, (h) => h.blockIds()[0])).toBe(before.shown[0]!.rows[0]!.id);
        const names = page.locator('#view-xray3d .x3d-label[data-label^="model:"]');
        const placesOf = (): Promise<string[]> => page.locator("#view-xray3d .x3d-label").evaluateAll((els) => els.map((el) => `${el.getAttribute("data-label")}@${(el as HTMLElement).style.transform}`));
        await expect(names).toHaveText(before.names);
        const places = await placesOf();
        expect(places.length).toBeGreaterThan(2);
        // Over the re-map in one step: other models in the same slots.
        await scrubTo(page, 1000);
        await expect.poll(() => hook(page, (h) => h.blockIds()[0])).toBe(after.shown[0]!.rows[0]!.id);
        await expect.poll(() => hook(page, (h) => h.frameStats()?.frames ?? 0)).toBeGreaterThan(0);
        // The guard of this test: every label is where it was, with the id it had. Only the text can tell the models apart.
        await expect.poll(placesOf).toEqual(places);
        await expect(names).toHaveText(after.names);
        expect(await page.locator(".x3d-table tbody tr td.x3d-model-cell").evaluateAll((els) => [...new Set(els.map((el) => el.textContent))])).toEqual(after.names);
        // A selection of mapping 1, which leaves in that step. Mapping 3 draws a tensor of that name in the same place,
        // and it is not the selected one: the sentence says which mapping the selection is of, so it is true.
        await scrubTo(page, beforeValue);
        await expect.poll(() => hook(page, (h) => h.blockIds()[0])).toBe(before.shown[0]!.rows[0]!.id);
        const gone = before.shown[0]!.rows[0]!;
        await page.locator(`[data-row-button="${gone.id}"]`).click();
        await expect(page.locator(".x3d-selection")).toContainText(`Selected ${gone.name} · model ${before.names[0]!} ·`);
        await scrubTo(page, 1000);
        await expect(page.locator(".x3d-selection-gone")).toHaveText(
            `The selected tensor (${gone.name}) of mapping 1 of ${MODEL_FILE} (X-ray ${before.shown[0]!.model.instance}) is not shown at the replay cursor.`,
        );
        expect(after.shown[1]!.rows.some((r) => r.name === gone.name)).toBe(true);
        await expect(page.locator(".x3d-table tr.selected")).toHaveCount(0);
        expect(await hook(page, (h) => h.selected())).toBe(gone.id);
    });

    test("a re-map of a file that keeps its name: a selection of the first mapping says which mapping it is of, in words that name no model on screen", async ({ page }) => {
        // SYNTHETIC: one process with two models of two files; the first is unmapped and mapped again (mapping 3) at tick 20.
        const remap = xrayFixtureEvents({ models: 2, remapTick: 20 }) as ObservatoryEvent[];
        const start = remap[0]!.mono_ns;
        const last = remap[remap.length - 1]!.mono_ns;
        const beforeValue = scrubValueAt(remap, start + 10 * SECOND);
        const before = shownAtEnd(remap.filter((e) => e.mono_ns <= start + ((last - start) * beforeValue) / 1000));
        const after = shownAtEnd(remap);
        const first = before.shown.find((s) => s.model.modelFile === MODEL_FILE)!;
        const second = after.shown.find((s) => s.model.modelFile === MODEL_FILE)!;
        // The guards: the file is mapped again as another model, which has the same name on screen and the same tensor.
        expect([first.model.mapping, second.model.mapping]).toEqual([1, 3]);
        expect(second.model.key).not.toBe(first.model.key);
        expect([first.label, second.label]).toEqual([MODEL_FILE, MODEL_FILE]);
        expect(second.rows.some((r) => r.name === "token_embd.weight")).toBe(true);
        const rowId = shownRowId(first.model.key, "token_embd.weight");
        await openRecording(page, remap, "", "xray-remap-two-models.ndjson");
        await showAllModels(page, 2);
        await scrubTo(page, beforeValue);
        await expect.poll(() => hook(page, (h) => h.blockIds())).toContain(rowId);
        await page.locator(`[data-row-button="${rowId}"]`).click();
        await expect(page.locator(".x3d-selection")).toContainText(`Selected token_embd.weight · model ${MODEL_FILE} ·`);
        await scrubTo(page, 1000);
        await expect.poll(() => hook(page, (h) => h.blockIds())).toContain(shownRowId(second.model.key, "token_embd.weight"));
        // The selection does not follow the re-map: the new mapping has its own residency numbers.
        const gone = page.locator(".x3d-selection-gone");
        await expect(gone).toBeVisible();
        await expect(page.locator(".x3d-table tr.selected")).toHaveCount(0);
        expect(await hook(page, (h) => h.selected())).toBe(rowId);
        // What is on screen: the re-mapped file under the name the first mapping had, with a tensor of that name.
        await expect(page.locator('#view-xray3d .x3d-label[data-label^="model:"]')).toHaveText(after.names);
        const sceneNames = await page.locator('#view-xray3d .x3d-label[data-label^="model:"]').allTextContents();
        const cellNames = await page.locator(".x3d-table tbody tr td.x3d-model-cell").evaluateAll((els) => [...new Set(els.map((el) => el.textContent ?? ""))]);
        expect(cellNames).toEqual(after.names);
        await expect(page.locator(`.x3d-table tr[data-row="${shownRowId(second.model.key, "token_embd.weight")}"]`)).toHaveCount(1);
        // What the sentence calls the selection's model is not what any model on screen is called.
        const said = (await gone.textContent()) ?? "";
        const of = /^The selected tensor \(token_embd\.weight\) of (.+) is not (?:shown|in the models shown) at the replay cursor\.$/.exec(said)?.[1] ?? "";
        expect(of).not.toBe("");
        expect([...sceneNames, ...cellNames]).not.toContain(of);
        expect(said).toBe(`The selected tensor (token_embd.weight) of mapping 1 of ${MODEL_FILE} (X-ray ${first.model.instance}) is not shown at the replay cursor.`);
    });

    test("another recording after a selection made in All models: the selection is by name again, as it always was in a one-model recording", async ({ page }) => {
        const at = shownAtEnd(MAIN_AND_DRAFT);
        const draft = at.shown[1]!;
        // The one-model recording's model has another key than the draft model, and a tensor of the same name.
        expect(buildXray3dView(EVENTS).models.map((m) => m.key)).not.toContain(draft.model.key);
        await openRecording(page, MAIN_AND_DRAFT, "", "xray-main-and-draft.ndjson");
        await showAllModels(page, 2);
        await page.locator(`[data-row-button="${shownRowId(draft.model.key, "blk.2.attn_q.weight")}"]`).click();
        await expect(page.locator(".x3d-selection")).toContainText(`Selected blk.2.attn_q.weight · model ${draft.label} ·`);
        await page.locator("#file-input").setInputFiles({ name: "xray-synthetic.ndjson", mimeType: "application/x-ndjson", buffer: Buffer.from(ndjson(EVENTS)) });
        await expect(page.locator("#source-badge")).toContainText("xray-synthetic.ndjson");
        await expect.poll(() => hook(page, (h) => [h.showMode(), h.modelsShown(), h.rowCount(), h.selected()])).toEqual(["one", 1, TENSORS, "blk.2.attn_q.weight"]);
        await expect(page.locator(".x3d-selected-name")).toHaveText("Selected blk.2.attn_q.weight");
        await expect(page.locator(".x3d-selection-gone")).toHaveCount(0);
        await expect(page.locator(".x3d-table tr.selected")).toHaveCount(1);
        await expect(page.locator('.x3d-table tr.selected[data-row="blk.2.attn_q.weight"]')).toHaveCount(1);
    });

    test("one model at a time, never All models: select, the readout, the picker and Escape behave as before the Show switch", async ({ page }) => {
        // A recording with one model.
        await openRecording(page, EVENTS);
        expect(await hook(page, (h) => h.selected())).toBeNull();
        await expect(page.locator(".x3d-selection")).toHaveText("Select a block in the scene or a row of the table to open its evidence event in the Inspector.");
        await expect(page.locator("#view-xray3d button", { hasText: "File order" })).toHaveAttribute("title", "Sort the table in the order of the model file");
        await page.locator('[data-row-button="blk.11.attn_q.weight"]').click();
        expect(await hook(page, (h) => h.selected())).toBe("blk.11.attn_q.weight");
        await expect(page.locator(".x3d-selected-name")).toHaveText("Selected blk.11.attn_q.weight");
        await expect(page.locator(".x3d-selection")).not.toContainText("· model ");
        await expect(page.locator('.x3d-table tr.selected[data-row="blk.11.attn_q.weight"]')).toHaveCount(1);
        // The selection follows the cursor by its id: before the model is mapped it is not shown, and it is back after.
        await scrubTo(page, 0);
        await expect(page.locator(".x3d-selection-gone")).toHaveText("The selected tensor (blk.11.attn_q.weight) is not in the model shown at the replay cursor.");
        expect(await hook(page, (h) => h.selected())).toBe("blk.11.attn_q.weight");
        await scrubTo(page, 1000);
        await expect(page.locator(".x3d-selected-name")).toHaveText("Selected blk.11.attn_q.weight");
        await page.locator('[data-row-button="blk.11.attn_q.weight"]').press("Escape");
        expect(await hook(page, (h) => h.selected())).toBeNull();
        await expect(page.locator(".x3d-table tr.selected")).toHaveCount(0);

        // Two models, looked at one at a time: the picker shows the tensor of that name in the model picked.
        const at = shownAtEnd(MAIN_AND_DRAFT);
        const [main, draft] = at.shown as [(typeof at.shown)[number], (typeof at.shown)[number]];
        await openRecording(page, MAIN_AND_DRAFT, "", "xray-main-and-draft.ndjson");
        const picker = page.locator("#x3d-model");
        await picker.selectOption(main.model.key);
        await page.locator('[data-row-button="blk.2.attn_q.weight"]').click();
        await picker.selectOption(draft.model.key);
        await expect.poll(() => hook(page, (h) => [h.modelKey(), h.selected()])).toEqual([draft.model.key, "blk.2.attn_q.weight"]);
        await expect(page.locator(".x3d-selected-name")).toHaveText("Selected blk.2.attn_q.weight");
        await expect(page.locator('.x3d-table tr.selected[data-row="blk.2.attn_q.weight"]')).toHaveCount(1);
        // A tensor the model picked does not have: the sentence, and it is selected again in the model that has it.
        await picker.selectOption(main.model.key);
        await page.locator('[data-row-button="blk.11.attn_q.weight"]').click();
        await picker.selectOption(draft.model.key);
        await expect(page.locator(".x3d-selection-gone")).toHaveText("The selected tensor (blk.11.attn_q.weight) is not in the model shown at the replay cursor.");
        expect(await hook(page, (h) => h.selected())).toBe("blk.11.attn_q.weight");
        await picker.selectOption(main.model.key);
        await expect(page.locator(".x3d-selected-name")).toHaveText("Selected blk.11.attn_q.weight");
        await expect(page.locator(".x3d-selection-gone")).toHaveCount(0);
    });
});

test.describe("3D Memory: Show on a live session", () => {
    // Injects the compiled harness bundle (e2e/xray3d-live-harness.entry.ts) with page.addScriptTag({ content }).
    test.use({ bypassCSP: true });

    /** Opens the app on another tab (its own 3D Memory panel is not made) and puts the harness on the page. */
    async function openLiveHarness(page: Page): Promise<void> {
        await openFixture(page, "view=overview");
        const bundle = await build({
            configFile: false,
            logLevel: "silent",
            build: { write: false, minify: false, sourcemap: false, emptyOutDir: false, lib: { entry: "e2e/xray3d-live-harness.entry.ts", formats: ["iife"], name: "Xray3dLiveHarness" } },
        });
        const outputs = (Array.isArray(bundle) ? bundle : [bundle]).flatMap((output) => ("output" in output ? output.output : []));
        const code = outputs.filter((item) => item.type === "chunk").map((item) => item.code).join("\n");
        expect(code.length).toBeGreaterThan(0);
        const css = outputs.filter((item) => item.type === "asset" && item.fileName.endsWith(".css")).map((item) => (item.type === "asset" ? String(item.source) : "")).join("\n");
        if (css !== "") {
            await page.addStyleTag({ content: css });
        }
        await page.addScriptTag({ content: code });
    }

    test("another session whose first update fails is still another session at the next update: what was chosen meanwhile does not carry over", async ({ page }) => {
        test.setTimeout(90_000);
        const at = shownAtEnd(MAIN_AND_DRAFT.slice(0, 150));
        const draft = at.shown[1]!;
        expect(at.shown.length).toBe(2);
        expect(draft.rows.some((r) => r.name === "blk.2.attn_q.weight")).toBe(true);
        await openLiveHarness(page);
        // SYNTHETIC: the first 150 events of a main and a draft model.
        await page.evaluate((input) => window.__xray3dLive!.mount(input), MAIN_AND_DRAFT.slice(0, 150));
        const host = page.locator("#xray3d-live-harness");
        await host.getByRole("radio", { name: "All models", exact: true }).check();
        await expect.poll(() => hook(page, (h) => [h.showMode(), h.modelsShown()])).toEqual(["all", 2]);
        const before = await page.evaluate(() => window.__xray3dLive!.state());
        // Another session (a recording with one model); the panel's first update of it throws, so nothing of it is shown.
        expect(await page.evaluate((input) => window.__xray3dLive!.replaceFailing(input), EVENTS)).toBe("synthetic failure");
        expect((await page.evaluate(() => window.__xray3dLive!.state())).generation).toBe(before.generation + 1);
        // The page still shows the session before. A row of the draft model is selected there: a selection of one model.
        await host.locator(`[data-row-button="${shownRowId(draft.model.key, "blk.2.attn_q.weight")}"]`).click();
        await expect(host.locator(".x3d-selection")).toContainText(`Selected blk.2.attn_q.weight · model ${draft.label} ·`);
        // The next update shows the other session: as for any other recording, the selection is by name in it.
        await page.evaluate(() => window.__xray3dLive!.again());
        await expect.poll(() => hook(page, (h) => [h.showMode(), h.modelsShown()])).toEqual(["one", 1]);
        await expect(host.locator(".x3d-selected-name")).toHaveText("Selected blk.2.attn_q.weight");
        await expect(host.locator(".x3d-selection-gone")).toHaveCount(0);
        await expect(host.locator(".x3d-table tr.selected")).toHaveCount(1);
        await expect(host.locator(".x3d-show")).toBeHidden();
        await expect(host.locator(".x3d-show-status")).toHaveText("");
    });

    test("a live session trimmed at its retention cap keeps the choice All models, the table filter and the selection; another session starts on One model", async ({ page }) => {
        test.setTimeout(90_000);
        const at = shownAtEnd(MAIN_AND_DRAFT);
        const draft = at.shown[1]!;
        const rowId = shownRowId(draft.model.key, "blk.2.attn_q.weight");
        await openLiveHarness(page);
        // SYNTHETIC: the first 150 of the 284 events of a main and a draft model, as a live session that is still running.
        await page.evaluate((input) => window.__xray3dLive!.mount(input), MAIN_AND_DRAFT.slice(0, 150));
        const host = page.locator("#xray3d-live-harness");
        await host.getByRole("radio", { name: "All models", exact: true }).check();
        await expect.poll(() => hook(page, (h) => [h.showMode(), h.modelsShown()])).toEqual(["all", 2]);
        const picker = host.locator("#x3d-model");
        await picker.selectOption(draft.model.key);
        await host.locator(`[data-row-button="${rowId}"]`).click();
        expect(await hook(page, (h) => h.selected())).toBe(rowId);
        const before = await page.evaluate(() => window.__xray3dLive!.state());
        expect(before).toMatchObject({ dropped: 0, count: 150 });

        // The rest arrives: 284 events are over the store's cap of 200, so it keeps the newest 180.
        await page.evaluate((input) => window.__xray3dLive!.append(input), MAIN_AND_DRAFT.slice(150));
        const after = await page.evaluate(() => window.__xray3dLive!.state());
        // Guards: the store did trim, the first event is another one, and it is the same session.
        expect(after.dropped).toBeGreaterThan(0);
        expect(after.first).not.toBe(before.first);
        expect(after.generation).toBe(before.generation);
        // Nothing the user chose is lost.
        await expect.poll(() => hook(page, (h) => [h.showMode(), h.modelsShown(), h.selected()])).toEqual(["all", 2, rowId]);
        await expect(host.getByRole("radio", { name: "All models", exact: true })).toBeChecked();
        await expect(picker).toHaveValue(draft.model.key);
        await expect(host.locator(".x3d-show-status")).toHaveText("");
        await expect(host.locator(".x3d-selection")).toContainText(`Selected blk.2.attn_q.weight · model ${draft.label} ·`);

        // Another session (a recording with one model): one model, no control, nothing said.
        await page.evaluate((input) => window.__xray3dLive!.replace(input), EVENTS);
        expect((await page.evaluate(() => window.__xray3dLive!.state())).generation).toBe(after.generation + 1);
        await expect.poll(() => hook(page, (h) => [h.showMode(), h.modelsShown()])).toEqual(["one", 1]);
        await expect(host.locator(".x3d-show")).toBeHidden();
        await expect(host.locator(".x3d-show-status")).toHaveText("");
    });
});
