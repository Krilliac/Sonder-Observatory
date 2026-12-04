import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { xrayFixtureEvents } from "../scripts/xray-fixture-events.mjs";
import type { ObservatoryEvent } from "../src/protocol/events";
import { buildXray3dView } from "../src/xray3d/model";
import type { MemoryPalette } from "../src/xray3d/scene";
import { inspectorEventId, openFixture, scrubTo, shot } from "./helpers";

/**
 * 3D Memory tab (src/xray3d). The recording is the SYNTHETIC X-ray session of
 * scripts/xray-fixture-events.mjs (12 layers, tensor table keyframes with
 * fault totals, tensor changes and per-tensor hard faults on the main stream,
 * as Sonder X-ray 0.2.0 sends them), uploaded as a file like any recording.
 * `window.__observatoryXray3d` (read-only) gives the block count, the block
 * ids and their projected screen positions, so picking goes through the real
 * pointer path of the scene.
 */

interface Hook {
    webgl: boolean;
    mode(): string;
    modelKey(): string | null;
    blockCount(): number;
    rowCount(): number;
    blockIds(): string[];
    screenPoint(id: string): { x: number; y: number } | null;
    selected(): string | null;
    faulted(): string[];
    animating(): boolean;
    reducedMotion(): boolean;
    frameStats(): { calls: number; triangles: number; frames: number } | null;
    sceneStats(): { allocations: number; layouts: number; colorWrites: number } | null;
    palette(): MemoryPalette | null;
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

function hook<T>(page: Page, read: (h: Hook) => T): Promise<T> {
    return page.evaluate(`(${read.toString()})(window.__observatoryXray3d)`) as Promise<T>;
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
        await expect(page.locator(".x3d-model-name")).toHaveText(`${MODEL_FILE} · synthetic-host`);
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

        const legend = page.getByRole("list", { name: "3D Memory legend" });
        for (const text of ["Cold, not resident", "Under 25% resident", "90% or more resident", "Block depth: tensor bytes", "Marker above a block"]) {
            await expect(legend).toContainText(text);
        }
        // The rows are the groups inside the layers; the embeddings and output tensors are in the caps, not rows.
        await expect(legend.locator("li").filter({ hasText: "Rows, back and highest first" })).toHaveText("Rows, back and highest first: attn, ffn, norm");
        // Tracing is on in this recording: totals are numbers, 0 included, and nothing reads "not traced".
        await expect(legend).not.toContainText("not traced");
        const faultCell = (name: string) => page.locator(`.x3d-table tr[data-row="${name}"] td:last-child > span:first-child`);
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

    test("the table is the keyboard path: one Tab stop, arrows between rows, Enter opens the evidence; columns sort", async ({ page }) => {
        await openRecording(page, EVENTS);
        const model = buildXray3dView(EVENTS).models[0]!;
        const buttons = page.locator(".x3d-table tbody [data-row-button]");
        await expect(buttons).toHaveCount(TENSORS);
        // Roving tabindex: 111 rows are one Tab stop.
        await expect(page.locator('.x3d-table tbody [data-row-button][tabindex="0"]')).toHaveCount(1);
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

        // Bytes: largest first on the first click, then smallest first.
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
        await expect(page.locator("#x3d-summary")).toContainText(`${faultedNames.length} tensors faulted in the cursor's tick`);
        await expect(page.getByRole("list", { name: "3D Memory legend" })).toContainText("the block also flashes");
        await page.locator("#view-xray3d canvas").scrollIntoViewIfNeeded();
        await shot(page, testInfo, "xray3d-faulting-dark");

        // Reduced motion: the marker stays, the flash and the render loop stop.
        await page.emulateMedia({ reducedMotion: "reduce" });
        await expect.poll(() => hook(page, (h) => [h.reducedMotion(), h.animating()])).toEqual([true, false]);
        await expect(page.locator(".x3d-motion")).toContainText("Reduced motion");
        await expect(page.getByRole("list", { name: "3D Memory legend" })).toContainText("no flash: reduced motion");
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

    test("without hard-fault tracing the hard-faults column, the hover label, the legend and the summary read not traced, never 0", async ({ page }) => {
        const untraced = xrayFixtureEvents({ hardFaultTracing: false });
        expect(untraced.some((e) => e.event_type === "xray.faults.tensors" || e.event_type === "xray.faults.sample" || e.event_type === "xray.fault_tracing")).toBe(false);
        await openRecording(page, untraced, "", "xray-untraced.ndjson");
        expect(await hook(page, (h) => [h.mode(), h.blockCount(), h.rowCount(), h.faulted().length])).toEqual(["tensors", TENSORS, TENSORS, 0]);
        // Every row's hard-faults cell: the words, not a number and not a dash.
        const cells = page.locator(".x3d-table tbody tr td:last-child > span:first-child");
        await expect(cells).toHaveCount(TENSORS);
        expect(new Set(await cells.allTextContents())).toEqual(new Set(["not traced"]));
        await expect(page.locator(".x3d-table tbody .x3d-now:visible")).toHaveCount(0);
        await expect(page.locator("#x3d-summary")).toContainText("Hard faults are not traced.");
        await expect(page.locator("#x3d-summary")).not.toContainText("faulted in the cursor's tick");
        const legend = page.getByRole("list", { name: "3D Memory legend" });
        await expect(legend).toContainText("Hard faults: not traced");
        await expect(legend).not.toContainText("Marker above a block");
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
        const older = EVENTS.filter((e) => e.event_type !== "xray.model.tensors" && e.event_type !== "xray.faults.tensors");
        await openRecording(page, older, "", "xray-older.ndjson");
        expect(await hook(page, (h) => [h.mode(), h.blockCount(), h.rowCount()])).toEqual(["layers", 12, 12]);
        const notice = page.locator('[data-notice="layers"]');
        await expect(notice).toContainText("Per-tensor detail needs Sonder X-ray 0.2.0 or newer");
        await expect(page.locator(".x3d-tensors h3")).toHaveText("Layers");
        await expect(page.locator(".x3d-table thead th")).toHaveCount(3);
        await expect(page.locator(".x3d-table tbody tr")).toHaveCount(12);
        await expect(page.locator("#x3d-summary")).toContainText("per-layer residency only, 12 layer cells");
        // A slab opens the model's newest event.
        await page.locator('[data-row-button="layer-slot:3"]').click();
        await expect.poll(() => hook(page, (h) => h.selected())).toBe("layer-slot:3");
        await expect(inspectorEventId(page)).toHaveText(buildXray3dView(older).models[0]!.latestEventId);
        await page.locator("#view-xray3d canvas").scrollIntoViewIfNeeded();
        await shot(page, testInfo, "xray3d-layers-mode-dark");
    });

    test("a tensor table with a part missing is never drawn as complete", async ({ page }) => {
        // Every keyframe loses its second part, so no complete table exists anywhere in the recording.
        const partial = EVENTS.filter((e) => !(e.event_type === "xray.model.tensors" && (e.attributes as { part: number }).part === 1));
        expect(partial.length).toBeLessThan(EVENTS.length);
        expect(partial.some((e) => e.event_type === "xray.model.tensors")).toBe(true);
        const model = buildXray3dView(partial).models[0]!;
        expect([model.tableComplete, model.mode, model.tensors.length]).toEqual([false, "layers", 0]);
        await openRecording(page, partial, "", "xray-partial.ndjson");

        const notice = page.locator('[data-notice="incomplete"]');
        await expect(notice).toContainText("The tensor table is incomplete at the replay cursor.");
        await expect(notice).toContainText("no tensors are drawn");
        await expect(notice).toContainText("Per-layer residency is shown instead.");
        // Not the "older X-ray" line: this X-ray does send tables.
        await expect(page.locator('[data-notice="layers"]')).toHaveCount(0);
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

    test("an unmapped model is shown as unmapped, not as live", async ({ page }) => {
        const last = EVENTS[EVENTS.length - 1]!;
        const lastMain = [...EVENTS].reverse().find((e) => e.producer.stream !== "samples")!;
        // Hand-made for this test (the fixture never unmaps): the next event of the main stream, 1 ms after the last event.
        const unmapped: ObservatoryEvent = {
            ...lastMain,
            event_id: `${lastMain.producer.instance_id}-${lastMain.sequence + 1}`,
            sequence: lastMain.sequence + 1,
            event_type: "xray.model.unmapped",
            mono_ns: last.mono_ns + 1_000_000,
            attributes: { model: "synthetic-xray-12l", model_file: MODEL_FILE },
        };
        const events = [...EVENTS, unmapped];
        expect(buildXray3dView(events).models.map((m) => m.unmapped)).toEqual([true]);
        await openRecording(page, events, "", "xray-unmapped.ndjson", 0);

        await expect(page.locator(".x3d-unmapped")).toBeVisible();
        await expect(page.locator(".x3d-unmapped")).toHaveText("unmapped");
        await expect(page.locator('[data-notice="unmapped"]')).toContainText("The process no longer maps this file");
        expect(await hook(page, (h) => [h.mode(), h.blockCount(), h.rowCount(), h.faulted().length])).toEqual(["empty", 0, 0, 0]);
        await expect(page.locator("#x3d-summary")).toContainText("unmapped at the replay cursor");
        // No resident share is stated for a file that is not mapped.
        await expect(page.locator("#x3d-summary")).not.toContainText("%");
        await expect(page.locator(".x3d-facts")).not.toContainText("resident");
        await expect(page.locator(".x3d-table tbody tr")).toHaveCount(0);
        await expect(page.locator(".x3d-table-empty")).toHaveText("Unmapped at the replay cursor: there are no tensors to list.");
        // The process's VRAM is still reported.
        await expect(page.locator(".x3d-gpu-item")).toHaveCount(1);

        // One step back the file is still mapped: the model is live again.
        await scrubTo(page, 999);
        await expect.poll(() => hook(page, (h) => [h.mode(), h.blockCount()])).toEqual(["tensors", TENSORS]);
        await expect(page.locator(".x3d-unmapped")).toBeHidden();
        await expect(page.locator(".x3d-facts")).toContainText("resident");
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
        await expect(legend).not.toContainText("Block depth");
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
                    labels: [...document.querySelectorAll("#view-xray3d .x3d-label")].map(rect),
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
            // The table scrolls inside its own box, never sideways past the view.
            expect(m.tableWrap.right).toBeLessThanOrEqual(m.root.right + 0.5);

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
            await shot(page, testInfo, `xray3d-layout-${viewport.width}x${viewport.height}`);
        });
    }
});

/** The theme's own values of the tokens the scene uses, read from the page. */
function themeColors(page: Page): Promise<{ selected: string; outline: string; ground: string; cold: string; full: string }> {
    return page.evaluate(() => {
        const css = getComputedStyle(document.documentElement);
        const v = (name: string): string => css.getPropertyValue(name).trim().toLowerCase();
        return {
            selected: v("--color-markSelected"),
            outline: v("--color-borderStrong"),
            ground: v("--color-border"),
            cold: v("--color-elevated"),
            full: v("--semantic-healthy"),
        };
    });
}

async function sceneColors(page: Page): Promise<{ selected: string; outline: string; ground: string; cold: string; full: string }> {
    const p = await hook(page, (h) => h.palette());
    expect(p, "scene palette").not.toBeNull();
    return {
        selected: p!.selected.toLowerCase(),
        outline: p!.outline.toLowerCase(),
        ground: p!.ground.toLowerCase(),
        cold: p!.tones.cold.toLowerCase(),
        full: p!.tones.full.toLowerCase(),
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
