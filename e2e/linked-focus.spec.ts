import { mkdirSync } from "node:fs";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { xrayFixtureEvents } from "../scripts/xray-fixture-events.mjs";
import type { ObservatoryEvent } from "../src/protocol/events";
import { inspectorEventId, shot } from "./helpers";

/**
 * Linked focus between the 3D Inference and the 3D Memory tabs (src/focus). The recording is the SYNTHETIC X-ray
 * session of scripts/xray-fixture-events.mjs (one model file of 12 layers that names the Sonder Inference model
 * "synthetic-llama") with one SYNTHETIC `model.load.completed` of that model on the same node, written here.
 * X-ray gives no producer or model instance ID for it, so the link is by the model's name.
 *
 * The hooks are read-only: `__observatory3dFocus` and `__observatoryXray3dFocus` say what each scene marks.
 */

interface MemoryHook {
    webgl: boolean;
    rowCount(): number;
    blockIds(): string[];
    screenPoint(id: string): { x: number; y: number } | null;
    selected(): string | null;
    frameStats(): { calls: number; triangles: number; frames: number } | null;
    showMode(): "one" | "all";
    modelsShown(): number;
}

interface InferenceHook {
    webgl: boolean;
    entities(): { id: string; kind: string; label: string }[];
    screenPoint(id: string): { x: number; y: number } | null;
    selected(): string | null;
}

declare global {
    interface Window {
        __observatoryXray3dFocus?: { linkedRows(): string[]; linkedBlocks(): number[] };
        __observatory3dFocus?: { linkedPlane(): string | null; linkedEntity(): string | null };
    }
}

const memoryHook = <T>(page: Page, read: (h: MemoryHook) => T): Promise<T> =>
    page.evaluate(`(${read.toString()})(window.__observatoryXray3d)`) as Promise<T>;
const inferenceHook = <T>(page: Page, read: (h: InferenceHook) => T): Promise<T> =>
    page.evaluate(`(${read.toString()})(window.__observatory3d)`) as Promise<T>;
const linkedRows = (page: Page): Promise<string[]> => page.evaluate(() => window.__observatoryXray3dFocus?.linkedRows() ?? []);
const linkedBlocks = (page: Page): Promise<number[]> => page.evaluate(() => window.__observatoryXray3dFocus?.linkedBlocks() ?? []);
const linkedPlane = (page: Page): Promise<string | null> => page.evaluate(() => window.__observatory3dFocus?.linkedPlane() ?? null);

const SI_MODEL = "synthetic-llama";
const LAYERS = 12;
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

interface RecordingOptions {
    /** The model file names the Sonder Inference model (`si_model`). */
    linked?: boolean;
    /** `total_layers` of the load; null for a load that reports none. */
    totalLayers?: number | null;
    /** A second model file that names no Sonder Inference model. */
    second?: boolean;
    /** The model's name, in the load and in the model file's `si_model`. */
    name?: string;
    /** The load comes part way into the session, so that the replay cursor can be before it. */
    late?: boolean;
}

/** A model name of 33 characters, the length of a real one ("Qwen2.5-Coder-32B-Instruct-Q4_K_M"). */
const LONG_NAME = "Qwen2.5-Coder-32B-Instruct-Q4_K_M";

/** The X-ray session and one load of the model it names by Sonder Inference on the same node. SYNTHETIC. */
function recording(options: RecordingOptions = {}): ObservatoryEvent[] {
    const { linked = true, totalLayers = LAYERS, second = false, name = SI_MODEL, late = false } = options;
    const xray: ObservatoryEvent[] = xrayFixtureEvents(second ? { models: 2 } : {});
    const events =
        linked && name === SI_MODEL
            ? xray
            : xray.map((e) => {
                  if (e.attributes.si_model === undefined) {
                      return e;
                  }
                  const attributes: Record<string, unknown> = { ...e.attributes, si_model: name };
                  if (!linked) {
                      delete attributes.si_model;
                  }
                  return { ...e, attributes };
              });
    const first = events[0]!;
    const load: ObservatoryEvent = {
        ...first,
        event_id: "tel-linked-0",
        sequence: 0,
        event_type: "model.load.completed",
        model_instance_id: "mdl-linked-0",
        producer: { name: "sonder-inference", version: "0.3.0", node_id: first.producer.node_id, instance_id: "tel-linked", role: "inference", synthetic: true },
        attributes: { model: name, ...(totalLayers === null ? {} : { total_layers: totalLayers }) },
    };
    if (late) {
        const at = Math.floor(events.length * 0.6);
        const then = events[at]!;
        return [...events.slice(0, at), { ...load, mono_ns: then.mono_ns, wall_time: then.wall_time, sequence: 9999 }, ...events.slice(at)];
    }
    return [load, ...events];
}

/** The names of the tensors of a layer, counted from the events themselves. */
function tensorsOf(events: readonly ObservatoryEvent[], layer: number): string[] {
    const names = events
        .filter((e) => e.event_type === "xray.model.tensors" && e.attributes.model === "synthetic-xray-12l")
        .flatMap((e) => ((e.attributes as { tensors?: { tensor: string }[] }).tensors ?? []).map((t) => t.tensor));
    return [...new Set(names)].filter((name) => name.startsWith(`blk.${layer}.`));
}

async function open(page: Page, events: readonly ObservatoryEvent[], view: "3d" | "xray3d", theme: "dark" | "light" = "dark"): Promise<string[]> {
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));
    await page.goto(`./?fixture=0&view=${view}&theme=${theme}`);
    const name = "synthetic-linked-focus.ndjson";
    await page.locator("#file-input").setInputFiles({ name, mimeType: "application/x-ndjson", buffer: Buffer.from(events.map((e) => JSON.stringify(e)).join("\n") + "\n") });
    await expect(page.locator("#source-badge")).toContainText(name);
    if (view === "3d") {
        await expect(page.locator("#view-3d .i3d")).toBeVisible();
    } else {
        await memoryShown(page);
    }
    return errors;
}

async function memoryShown(page: Page): Promise<void> {
    await expect(page.locator("#view-xray3d .x3d")).toBeVisible();
    await expect.poll(() => page.evaluate(() => (window as unknown as { __observatoryXray3d?: MemoryHook }).__observatoryXray3d?.rowCount() ?? -1)).toBeGreaterThan(0);
}

async function toMemory(page: Page): Promise<void> {
    await page.getByRole("tab", { name: "3D Memory", exact: true }).click();
    await memoryShown(page);
}

async function toInference(page: Page): Promise<void> {
    await page.getByRole("tab", { name: "3D Inference", exact: true }).click();
    await expect(page.locator("#view-3d .i3d")).toBeVisible();
}

const memory = (page: Page) => page.locator("#view-xray3d");
const inference = (page: Page) => page.locator("#view-3d");
const chip = (tab: ReturnType<typeof memory>) => tab.getByTestId("focus-chip");
const readout = (tab: ReturnType<typeof memory>) => tab.getByTestId("focus-readout");
/** The button of a layer in the stage rail of 3D Inference. */
const layerButton = (page: Page, layer: number) => inference(page).locator(".i3d-layers .i3d-layer-btn", { hasText: new RegExp(`^L${layer} `) });

/** Where a sample of the blocks of 3D Memory are on screen: the camera's state, as far as a test can see it. */
function blockPoints(page: Page): Promise<({ x: number; y: number } | null)[]> {
    return memoryHook(page, (h) => {
        const ids = h.blockIds();
        return [0, Math.floor(ids.length / 2), ids.length - 1].map((i) => h.screenPoint(ids[i]!));
    });
}

for (const theme of ["dark", "light"] as const) {
    test(`a layer picked in 3D Inference is framed in 3D Memory, in the ${theme} theme`, async ({ page }, testInfo) => {
        const events = recording();
        const errors = await open(page, events, "xray3d", theme);
        expect(await memoryHook(page, (h) => h.webgl), "WebGL in the test browser").toBe(true);
        // Before any focus: the readout says which model is linked and there is no chip and no frame.
        await expect(readout(memory(page))).toHaveText(`Model link: by name, ${SI_MODEL} in 3D Inference.`);
        await expect(chip(memory(page))).toBeHidden();
        expect(await linkedBlocks(page)).toEqual([]);
        await expect(memory(page).locator(".x3d-legend")).not.toContainText("Double frame");
        await expect.poll(() => memoryHook(page, (h) => h.frameStats()?.frames ?? 0)).toBeGreaterThan(0);
        const camera = await blockPoints(page);
        expect(camera.every((p) => p !== null)).toBe(true);

        await toInference(page);
        // The model's 12 layers are drawn from its layer count: outline planes, each said to be structure only.
        await expect(inference(page).locator(".i3d-layers .i3d-layer-btn")).toHaveCount(LAYERS);
        await expect(layerButton(page, 7)).toHaveText("L7 · structure only");
        await expect(inference(page).locator(".i3d-legend")).toContainText("Plane outline with no fill");
        await expect(readout(inference(page))).toHaveText(`Model link: by name, ${SI_MODEL} in 3D Memory.`);
        await expect(chip(inference(page))).toBeHidden();
        expect(await linkedPlane(page)).toBeNull();

        await layerButton(page, 7).click();
        // The tab that set the focus keeps its own selection and shows the chip too.
        const selected = await inferenceHook(page, (h) => h.selected());
        expect(selected).not.toBeNull();
        await expect(chip(inference(page))).toHaveText("Focus: layer 7");
        await expect(chip(inference(page))).toHaveAccessibleName("Focus: layer 7. Clear the focus in both tabs.");
        await expect.poll(() => linkedPlane(page)).toBe(selected);
        await expect(inference(page).locator('.i3d-layers li[data-linked="true"]')).toHaveText(/^L7 · structure only\s*in focus$/);
        await expect(inference(page).locator(".i3d-legend")).toContainText("Double frame around a plane: the layer in focus, shared with 3D Memory");
        const inspected = await inspectorEventId(page).textContent();

        await toMemory(page);
        await expect(chip(memory(page))).toHaveText("Focus: layer 7");
        await expect(chip(memory(page))).toHaveAttribute("title", "Clear the focus in 3D Inference and 3D Memory");
        const expected = tensorsOf(events, 7);
        expect(expected.length).toBeGreaterThan(1);
        await expect.poll(async () => (await linkedRows(page)).sort()).toEqual([...expected].sort());
        expect((await linkedBlocks(page)).length).toBe(expected.length);
        // The rows say so in words, and the first of them is in the table's scroll area.
        const rows = memory(page).locator("tr[data-linked]");
        await expect(rows).toHaveCount(expected.length);
        await expect(rows.first().locator(".x3d-linked")).toHaveText("in focus");
        await expect(rows.first().locator(".x3d-linked")).toBeVisible();
        const inside = await rows.first().evaluate((tr) => {
            const wrap = tr.closest(".x3d-table-wrap") ?? tr.closest("table")!.parentElement!;
            const a = tr.getBoundingClientRect();
            const b = wrap.getBoundingClientRect();
            return a.top >= b.top - 1 && a.bottom <= b.bottom + 1;
        });
        expect(inside, "the first linked row is inside the table's scroll area").toBe(true);
        await expect(memory(page).locator(".x3d-legend")).toContainText("Double frame: the layer in focus, shared with 3D Inference");
        // Receiving a focus selects nothing here, leaves the Inspector on the other tab's selection and moves no camera.
        expect(await memoryHook(page, (h) => h.selected())).toBeNull();
        expect(await inspectorEventId(page).textContent()).toBe(inspected);
        await expect.poll(() => blockPoints(page)).toEqual(camera);

        // Axe on this tab only: a scan of the whole page was most of this test's time (the shell has its own
        // spec, e2e/a11y.spec.ts). Scanned here: 3D Memory with the chip, the rows "in focus" and the frame's
        // legend line; below, 3D Inference in the same focus.
        const results = await new AxeBuilder({ page }).include("#view-xray3d").withTags(TAGS).analyze();
        expect(results.violations.map((v) => ({ id: v.id, targets: v.nodes.map((n) => n.target.join(" ")) }))).toEqual([]);
        await memory(page).locator("canvas").first().scrollIntoViewIfNeeded();
        await shot(page, testInfo, `linked-focus-memory-${theme}`);

        // Back in 3D Inference the frame and the selection are as they were.
        await toInference(page);
        expect(await inferenceHook(page, (h) => h.selected())).toBe(selected);
        await expect.poll(() => linkedPlane(page)).toBe(selected);
        // Axe on 3D Inference in the state the focus gives it: the chip, a framed plane, the words "in focus"
        // beside the pressed layer button, and the frame's legend line. Each is checked to be there first.
        await expect(chip(inference(page))).toHaveText("Focus: layer 7");
        await expect(layerButton(page, 7)).toHaveAttribute("aria-pressed", "true");
        const tag = inference(page).locator('.i3d-layers li[data-linked="true"] .i3d-linked');
        await expect(tag).toHaveText("in focus");
        await expect(inference(page).locator(".i3d-legend")).toContainText("Double frame around a plane");
        // In sight: axe does not judge the contrast of text that is scrolled out of its list.
        await tag.scrollIntoViewIfNeeded();
        await expect(tag).toBeInViewport({ ratio: 1 });
        const there = await new AxeBuilder({ page }).include("#view-3d").withTags(TAGS).analyze();
        expect(there.violations.map((v) => ({ id: v.id, targets: v.nodes.map((n) => n.target.join(" ")) }))).toEqual([]);
        await shot(page, testInfo, `linked-focus-inference-${theme}`);
        expect(errors, "uncaught page errors").toEqual([]);
    });
}

test("a tensor picked in 3D Memory frames its layer's plane in 3D Inference, and the chip clears both tabs", async ({ page }) => {
    const events = recording();
    const errors = await open(page, events, "xray3d");
    const name = tensorsOf(events, 3)[0]!;
    await memory(page).locator(`[data-row-button="${name}"]`).click();
    expect(await memoryHook(page, (h) => h.selected())).toBe(name);
    await expect(chip(memory(page))).toHaveText("Focus: layer 3");
    // The whole layer is framed here as well, around the selected block's own outline.
    await expect.poll(async () => (await linkedRows(page)).sort()).toEqual(tensorsOf(events, 3).sort());

    await toInference(page);
    await expect(chip(inference(page))).toHaveText("Focus: layer 3");
    await expect(inference(page).locator('.i3d-layers li[data-linked="true"]')).toHaveText(/^L3 · structure only\s*in focus$/);
    await expect.poll(() => linkedPlane(page)).not.toBeNull();
    // Receiving the focus selects nothing in 3D Inference.
    expect(await inferenceHook(page, (h) => h.selected())).toBeNull();
    await expect(layerButton(page, 3)).toHaveAttribute("aria-pressed", "false");
    // The linked plane's row in "Scene entities" says so in words.
    await expect(inference(page).locator("tr", { hasText: "in focus" }).filter({ hasText: "L3" }).first()).toBeAttached();

    // Escape clears this tab's own selection only: the link stays.
    await layerButton(page, 5).click();
    await expect(chip(inference(page))).toHaveText("Focus: layer 5");
    // The rail was drawn again by the selection: Escape is pressed from a control of the panel.
    await inference(page).locator(".i3d-selection button").first().focus();
    await page.keyboard.press("Escape");
    await expect.poll(() => inferenceHook(page, (h) => h.selected())).toBeNull();
    await expect(chip(inference(page))).toHaveText("Focus: layer 5");
    await expect.poll(() => linkedPlane(page)).not.toBeNull();

    // The chip clears the link in both tabs.
    await chip(inference(page)).click();
    await expect(chip(inference(page))).toBeHidden();
    await expect.poll(() => linkedPlane(page)).toBeNull();
    await expect(inference(page).locator('.i3d-layers li[data-linked="true"]')).toHaveCount(0);
    await toMemory(page);
    await expect(chip(memory(page))).toBeHidden();
    expect(await linkedRows(page)).toEqual([]);
    expect(await linkedBlocks(page)).toEqual([]);
    await expect(memory(page).locator("tr[data-linked]")).toHaveCount(0);
    // 3D Memory kept its own selection throughout.
    expect(await memoryHook(page, (h) => h.selected())).toBe(name);
    expect(errors, "uncaught page errors").toEqual([]);
});

test("Escape in 3D Memory clears its selection and keeps the link; the chip there clears it", async ({ page }) => {
    const events = recording();
    await open(page, events, "xray3d");
    const name = tensorsOf(events, 9)[0]!;
    const button = memory(page).locator(`[data-row-button="${name}"]`);
    await button.click();
    await expect(chip(memory(page))).toHaveText("Focus: layer 9");
    await button.press("Escape");
    await expect.poll(() => memoryHook(page, (h) => h.selected())).toBeNull();
    await expect(chip(memory(page))).toHaveText("Focus: layer 9");
    expect((await linkedRows(page)).length).toBe(tensorsOf(events, 9).length);
    await chip(memory(page)).click();
    await expect(chip(memory(page))).toBeHidden();
    expect(await linkedRows(page)).toEqual([]);
    await toInference(page);
    await expect(chip(inference(page))).toBeHidden();
    expect(await linkedPlane(page)).toBeNull();
});

test("without si_model nothing is linked: both tabs say so, no chip appears and 3D Inference draws no layers", async ({ page }) => {
    const events = recording({ linked: false });
    await open(page, events, "xray3d");
    await expect(readout(memory(page))).toHaveText("Model link: none. X-ray names no model for this model file.");
    await memory(page).locator(`[data-row-button="${tensorsOf(events, 3)[0]!}"]`).click();
    await expect(chip(memory(page))).toBeHidden();
    expect(await linkedRows(page)).toEqual([]);
    await toInference(page);
    await expect(readout(inference(page))).toHaveText("Model link: none. 3D Memory names no model loaded here.");
    await expect(chip(inference(page))).toBeHidden();
    // The load reports 12 layers, and no model file names the model: the view is what it was before the link.
    await expect(inference(page).locator(".i3d-layers")).toHaveCount(0);
    await expect(inference(page).locator(".i3d-stage-absent")).toContainText("Layers: not reported");
    expect(await linkedPlane(page)).toBeNull();
});

test("without total_layers the linked model has no planes: the chip says so and nothing is framed", async ({ page }) => {
    const events = recording({ totalLayers: null });
    await open(page, events, "xray3d");
    await expect(readout(memory(page))).toHaveText(`Model link: by name, ${SI_MODEL} in 3D Inference.`);
    await memory(page).locator(`[data-row-button="${tensorsOf(events, 3)[0]!}"]`).click();
    await expect(chip(memory(page))).toHaveText("Focus: layer 3");
    await toInference(page);
    await expect(inference(page).locator(".i3d-layers")).toHaveCount(0);
    await expect(inference(page).locator(".i3d-stage-absent")).toContainText("Layers: not reported");
    await expect(chip(inference(page))).toHaveText("Focus: layer 3 (this model has no plane for it here)");
    await expect(readout(inference(page))).toHaveText(`Model link: by name, ${SI_MODEL} in 3D Memory.`);
    expect(await linkedPlane(page)).toBeNull();
    await expect(inference(page).locator(".i3d-legend")).not.toContainText("Double frame");
    // No two runs of one name: no legend line for run numbers.
    await expect(inference(page).locator(".i3d-legend")).not.toContainText("#1, #2");
});

test("a layer the model file does not have is named in the chip and frames nothing", async ({ page }) => {
    // The load reports more layers than the model file X-ray watches has.
    const events = recording({ totalLayers: 16 });
    await open(page, events, "3d");
    await expect(inference(page).locator(".i3d-layers .i3d-layer-btn")).toHaveCount(16);
    await layerButton(page, 14).click();
    await expect(chip(inference(page))).toHaveText("Focus: layer 14");
    await toMemory(page);
    await expect(chip(memory(page))).toHaveText("Focus: layer 14 (not in this model: it has 12 layers)");
    expect(await linkedRows(page)).toEqual([]);
    expect(await linkedBlocks(page)).toEqual([]);
    await expect(memory(page).locator(".x3d-legend")).not.toContainText("Double frame");
});

test("All models with the table filtered to another model: the filter is removed and the layer's rows are listed", async ({ page }) => {
    const events = recording({ second: true });
    await open(page, events, "xray3d");
    await page.getByRole("radiogroup", { name: "Show" }).getByRole("radio", { name: "All models", exact: true }).check();
    await expect.poll(() => memoryHook(page, (h) => [h.showMode(), h.modelsShown()])).toEqual(["all", 2]);
    await expect(readout(memory(page))).toHaveText(`Model link: by name, ${SI_MODEL} in 3D Inference.`);
    // The table lists the other model file only: the one that names no Sonder Inference model.
    const picker = page.locator("#x3d-model");
    const other = await picker.locator("option").evaluateAll((options) => (options as HTMLOptionElement[]).map((o) => ({ value: o.value, text: o.textContent ?? "" })).find((o) => o.value !== "" && o.text.includes("aux"))?.value ?? "");
    expect(other).not.toBe("");
    await picker.selectOption(other);
    await expect(picker).toHaveValue(other);
    const camera = await blockPoints(page);

    await toInference(page);
    await layerButton(page, 5).click();
    await toMemory(page);
    await expect(chip(memory(page))).toHaveText("Focus: layer 5");
    await expect(picker).toHaveValue("");
    const expected = tensorsOf(events, 5);
    await expect(memory(page).locator("tr[data-linked]")).toHaveCount(expected.length);
    // Only the linked model file's blocks are framed: the other model has a layer 5 of its own, or none.
    expect((await linkedBlocks(page)).length).toBe(expected.length);
    expect(await memoryHook(page, (h) => [h.showMode(), h.modelsShown()])).toEqual(["all", 2]);
    await expect.poll(() => blockPoints(page)).toEqual(camera);
});

// ------------------------------------------------------------------ the chip: in sight, and the scene stays put

/** A screenshot of the viewport only: what is on screen without scrolling. */
async function viewportShot(page: Page, testInfo: TestInfo, name: string): Promise<void> {
    const dir = process.env.E2E_SHOTS_DIR ?? path.join(process.cwd(), "test-results", "shots");
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${name}.png`);
    await page.screenshot({ path: file, fullPage: false, animations: "disabled" });
    await testInfo.attach(name, { path: file, contentType: "image/png" });
}

const canvasBox = (tab: ReturnType<typeof memory>) => tab.locator("canvas").first().evaluate((el) => {
    const r = el.getBoundingClientRect();
    return [r.left, r.top, r.width, r.height, window.scrollY];
});

/** True when two boxes share area. */
function overlaps(a: { x: number; y: number; width: number; height: number } | null, b: { x: number; y: number; width: number; height: number } | null): boolean {
    return a !== null && b !== null && a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

/** Loads another recording into the open page. */
async function loadRecording(page: Page, events: readonly ObservatoryEvent[], name: string): Promise<void> {
    await page.locator("#file-input").setInputFiles({ name, mimeType: "application/x-ndjson", buffer: Buffer.from(events.map((e) => JSON.stringify(e)).join("\n") + "\n") });
    await expect(page.locator("#source-badge")).toContainText(name);
}

/**
 * Whether the readout line shows all of what it draws: nothing is cut to the side (`scrollWidth`) or below
 * (`scrollHeight`, which is what a clamped line overflows). Reading the DOM text cannot see a cut. `text`: the
 * sentence as a screen reader gets it, the whole one also where the row draws its model name shortened.
 */
function readoutFit(tab: ReturnType<typeof memory>): Promise<{ wide: boolean; tall: boolean; text: string }> {
    return readout(tab).evaluate((el) => ({
        wide: el.scrollWidth <= el.clientWidth,
        tall: el.scrollHeight <= el.clientHeight,
        text: (el.querySelector(".sr-only") ?? el).textContent ?? "",
    }));
}

/** The chip's title (src/focus/words.ts `CHIP_TITLE`), after the focus in full where the chip draws less of it. */
const CHIP_TITLE = "Clear the focus in 3D Inference and 3D Memory";

/**
 * The chip says the focus `full` in its accessible name and title, and draws one of `forms`: which one is the row's
 * measure on this machine's fonts (src/focus/focusRow.ts), so a fit test does not depend on it.
 */
async function expectChip(tab: ReturnType<typeof memory>, full: string, forms: readonly string[]): Promise<void> {
    await expect(chip(tab)).toHaveAccessibleName(`${full}. Clear the focus in both tabs.`);
    const drawn = (await chip(tab).textContent()) ?? "";
    expect(forms, "the chip draws one of its forms").toContain(drawn);
    await expect(chip(tab)).toHaveAttribute("title", drawn === full ? CHIP_TITLE : `${full}. ${CHIP_TITLE}.`);
}

/** The axe violations of the focus row of one tab (ids and targets), under the tags of the page's a11y spec. */
async function axeViolations(page: Page, view: "#view-3d" | "#view-xray3d"): Promise<{ id: string; targets: string[] }[]> {
    // The focus row of the view: the wide font makes other controls of the view fail `target-size`, which is not the row's.
    const results = await new AxeBuilder({ page }).include(`${view} .focus-row`).withTags(TAGS).analyze();
    return results.violations.map((v) => ({ id: v.id, targets: v.nodes.map((n) => n.target.join(" ")) }));
}

/**
 * Where the full forms fit the row keeps them: `data-fit="full"`, the readout line drawn as the whole sentence (no
 * shortened copy, no hidden one) and the chip drawn as `full`. A row that gave up more than it needed would still be
 * whole, so the fit tests above cannot tell; this does.
 */
async function expectKeptFull(tab: ReturnType<typeof memory>, line: string, fullChip: string): Promise<void> {
    await expect(tab.locator('[data-testid="focus-readout"]').locator("xpath=..")).toHaveAttribute("data-fit", "full");
    expect(await readout(tab).evaluate((el) => ({ drawn: (el as HTMLElement).innerText, parts: el.childElementCount }))).toEqual({ drawn: line, parts: 0 });
    await expect(tab.getByTestId("focus-readout-shown")).toHaveCount(0);
    await expect(chip(tab)).toHaveText(fullChip);
}

/** The chip is whole: inside its row on every side, and none of its own text is cut. */
function chipWhole(tab: ReturnType<typeof memory>): Promise<boolean> {
    return chip(tab).evaluate((el) => {
        const a = el.getBoundingClientRect();
        const b = el.parentElement!.getBoundingClientRect();
        return a.left >= b.left - 0.5 && a.right <= b.right + 0.5 && a.top >= b.top - 0.5 && a.bottom <= b.bottom + 0.5 && el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight;
    });
}

const MEMORY_LINE = `Model link: by name, ${SI_MODEL} in 3D Inference.`;
const INFERENCE_LINE = `Model link: by name, ${SI_MODEL} in 3D Memory.`;
const WHOLE = { wide: true, tall: true };

for (const size of [{ width: 1440, height: 1000 }, { width: 1024, height: 768 }]) {
    for (const theme of ["dark", "light"] as const) {
        test(`the readout line is whole and the canvas does not move with no chip, a chip and the longest chip at ${size.width}x${size.height}, ${theme} theme`, async ({ page }, testInfo) => {
            await page.setViewportSize(size);
            // The load reports 16 layers and the model file has 12: layer 14 gives 3D Memory its longest chip.
            const events = recording({ totalLayers: 16 });
            await open(page, events, "xray3d", theme);
            await expect.poll(() => memoryHook(page, (h) => h.frameStats()?.frames ?? 0)).toBeGreaterThan(0);
            const memoryBefore = await canvasBox(memory(page));
            const pointsBefore = await blockPoints(page);
            expect(await readoutFit(memory(page))).toEqual({ ...WHOLE, text: MEMORY_LINE });
            await toInference(page);
            const inferenceBefore = await canvasBox(inference(page));
            expect(await readoutFit(inference(page))).toEqual({ ...WHOLE, text: INFERENCE_LINE });

            // A chip. Set through the button's own click, so the page is not scrolled by a pointer.
            await layerButton(page, 7).evaluate((b: HTMLElement) => b.click());
            await expect(chip(inference(page))).toHaveText("Focus: layer 7");
            await page.evaluate(() => window.scrollTo(0, 0));
            await expect(chip(inference(page))).toBeInViewport({ ratio: 1 });
            expect(await canvasBox(inference(page))).toEqual(inferenceBefore);
            expect(await readoutFit(inference(page))).toEqual({ ...WHOLE, text: INFERENCE_LINE });
            expect(await chipWhole(inference(page))).toBe(true);
            expect(overlaps(await chip(inference(page)).boundingBox(), await inference(page).locator(".i3d-camera").boundingBox())).toBe(false);
            await toMemory(page);
            await page.evaluate(() => window.scrollTo(0, 0));
            await expect(chip(memory(page))).toHaveText("Focus: layer 7");
            expect(await canvasBox(memory(page))).toEqual(memoryBefore);
            await expect.poll(() => blockPoints(page)).toEqual(pointsBefore);
            expect(await readoutFit(memory(page))).toEqual({ ...WHOLE, text: MEMORY_LINE });

            // The longest chip of 3D Memory: a layer the load has and the model file does not.
            await toInference(page);
            await layerButton(page, 14).evaluate((b: HTMLElement) => b.click());
            await toMemory(page);
            await page.evaluate(() => window.scrollTo(0, 0));
            await expectChip(memory(page), "Focus: layer 14 (not in this model: it has 12 layers)", ["Focus: layer 14 (not in this model: it has 12 layers)", "Focus: layer 14"]);
            await expect(chip(memory(page))).toBeInViewport({ ratio: 1 });
            expect(await chipWhole(memory(page))).toBe(true);
            expect(await readoutFit(memory(page))).toEqual({ ...WHOLE, text: MEMORY_LINE });
            expect(await canvasBox(memory(page))).toEqual(memoryBefore);
            await expect.poll(() => blockPoints(page)).toEqual(pointsBefore);
            // Clear of the key, and no label of the scene is under it.
            const chipBox = await chip(memory(page)).boundingBox();
            expect(overlaps(chipBox, await memory(page).locator(".x3d-key").boundingBox())).toBe(false);
            const labels = await memory(page).locator(".x3d-label").evaluateAll((els) => els.map((el) => {
                const r = el.getBoundingClientRect();
                return { x: r.left, y: r.top, width: r.width, height: r.height };
            }));
            expect(labels.length).toBeGreaterThan(3);
            expect(labels.filter((l) => overlaps(chipBox, l))).toEqual([]);
            const results = await new AxeBuilder({ page }).include("#view-xray3d").withTags(TAGS).analyze();
            expect(results.violations.map((v) => ({ id: v.id, targets: v.nodes.map((n) => n.target.join(" ")) }))).toEqual([]);
            await viewportShot(page, testInfo, `linked-focus-chip-memory-${size.width}x${size.height}-${theme}`);

            // Clearing moves no canvas either.
            await chip(memory(page)).click();
            await expect(chip(memory(page))).toBeHidden();
            expect(await canvasBox(memory(page))).toEqual(memoryBefore);
            await expect.poll(() => blockPoints(page)).toEqual(pointsBefore);

            // The longest chip of 3D Inference: the load reports 8 layers, and a tensor of layer 9 is picked.
            const fewer = recording({ totalLayers: 8 });
            await loadRecording(page, fewer, "synthetic-linked-focus-8l.ndjson");
            await memoryShown(page);
            expect(await canvasBox(memory(page))).toEqual(memoryBefore);
            await memory(page).locator(`[data-row-button="${tensorsOf(fewer, 9)[0]!}"]`).evaluate((b: HTMLElement) => b.click());
            await expect(chip(memory(page))).toHaveText("Focus: layer 9");
            await toInference(page);
            await page.evaluate(() => window.scrollTo(0, 0));
            await expectChip(inference(page), "Focus: layer 9 (not in this model: it has 8 layers)", ["Focus: layer 9 (not in this model: it has 8 layers)", "Focus: layer 9"]);
            await expect(chip(inference(page))).toBeInViewport({ ratio: 1 });
            expect(await chipWhole(inference(page))).toBe(true);
            expect(await readoutFit(inference(page))).toEqual({ ...WHOLE, text: INFERENCE_LINE });
            expect(await canvasBox(inference(page))).toEqual(inferenceBefore);
            expect(overlaps(await chip(inference(page)).boundingBox(), await inference(page).locator(".i3d-camera").boundingBox())).toBe(false);
            const there = await new AxeBuilder({ page }).include("#view-3d").withTags(TAGS).analyze();
            expect(there.violations.map((v) => ({ id: v.id, targets: v.nodes.map((n) => n.target.join(" ")) }))).toEqual([]);
            await viewportShot(page, testInfo, `linked-focus-chip-inference-${size.width}x${size.height}-${theme}`);
            await chip(inference(page)).click();
            await expect(chip(inference(page))).toBeHidden();
            expect(await canvasBox(inference(page))).toEqual(inferenceBefore);
        });
    }
}

for (const theme of ["dark", "light"] as const) {
    test(`3D Memory: with a 33-character model name and its longest chips the readout is whole, the chip is whole and the canvas stays at 1024x768, ${theme} theme`, async ({ page }) => {
        await page.setViewportSize({ width: 1024, height: 768 });
        // The load reports 16 layers and the model file has 12: layer 14 gives 3D Memory its longest chip from a pick.
        const events = recording({ totalLayers: 16, name: LONG_NAME });
        await open(page, events, "xray3d", theme);
        await expect.poll(() => memoryHook(page, (h) => h.frameStats()?.frames ?? 0)).toBeGreaterThan(0);
        const before = await canvasBox(memory(page));
        const line = `Model link: by name, ${LONG_NAME} in 3D Inference.`;
        expect(await readoutFit(memory(page))).toEqual({ ...WHOLE, text: line });
        await toInference(page);
        await layerButton(page, 14).evaluate((b: HTMLElement) => b.click());
        await toMemory(page);
        await page.evaluate(() => window.scrollTo(0, 0));
        await expectChip(memory(page), "Focus: layer 14 (not in this model: it has 12 layers)", ["Focus: layer 14 (not in this model: it has 12 layers)", "Focus: layer 14"]);
        expect(await readoutFit(memory(page))).toEqual({ ...WHOLE, text: line });
        expect(await chipWhole(memory(page))).toBe(true);
        expect(await canvasBox(memory(page))).toEqual(before);
        // The whole model with its model file unmapped at the cursor: one real xray.model.unmapped event at the end of
        // the recording. The chip says "model" and not the 33-character name; the name is in its accessible name and title.
        const last = events[events.length - 1]!;
        const mapped = events.filter((e) => e.event_type === "xray.model.mapped").pop()!;
        const unmapped: ObservatoryEvent = { ...mapped, event_id: "unmap-at-end", sequence: (last.sequence ?? 0) + 1, mono_ns: last.mono_ns + 1, wall_time: last.wall_time, event_type: "xray.model.unmapped" };
        // The model file is unmapped at the end, so the Memory tab has no rows to wait for: open on 3D Inference.
        await open(page, [...events, unmapped], "3d", theme);
        const showMemory = async (): Promise<void> => {
            await page.getByRole("tab", { name: "3D Memory", exact: true }).click();
            await expect(memory(page).locator(".x3d")).toBeVisible();
        };
        await showMemory();
        const beforeUnmapped = await canvasBox(memory(page));
        await toInference(page);
        const row = inference(page).getByRole("region", { name: "Scene entities (text alternative)" }).locator("tr", { hasText: LONG_NAME }).filter({ hasText: "linked to 3D Memory" });
        await row.first().getByRole("button").first().evaluate((b: HTMLElement) => b.click());
        await showMemory();
        await page.evaluate(() => window.scrollTo(0, 0));
        await expectChip(memory(page), `Focus: model ${LONG_NAME} (model file unmapped at the cursor)`, ["Focus: model (model file unmapped at the cursor)", "Focus: model"]);
        expect(await readoutFit(memory(page))).toEqual({ ...WHOLE, text: line });
        expect(await chipWhole(memory(page))).toBe(true);
        expect(await canvasBox(memory(page))).toEqual(beforeUnmapped);
    });
}

for (const size of [{ width: 1440, height: 1000 }, { width: 1024, height: 768 }]) {
    for (const name of [SI_MODEL, LONG_NAME]) {
        test(`with the cursor before the model's load the readout line and the chip are whole in both tabs at ${size.width}x${size.height}, a name of ${name.length} characters`, async ({ page }) => {
            await page.setViewportSize(size);
            const events = recording({ name, late: true });
            await open(page, events, "xray3d", "light");
            await memory(page).locator(`[data-row-button="${tensorsOf(events, 3)[0]!}"]`).evaluate((b: HTMLElement) => b.click());
            await expect(chip(memory(page))).toHaveText("Focus: layer 3");
            const memoryBefore = await canvasBox(memory(page));
            // The cursor goes to before the load: the model is not loaded there, and the focus stays.
            await page.locator("#scrubber").fill("100");
            const full = `Focus: layer 3 of ${name} (model not shown at the cursor)`;
            for (const tab of ["memory", "inference"] as const) {
                const view = tab === "memory" ? memory(page) : inference(page);
                if (tab === "inference") {
                    await toInference(page);
                }
                const sentence = tab === "memory" ? `Model link: none. No load of ${name} on this node.` : "Model link: none. 3D Memory names no model loaded here.";
                await expect.poll(async () => (await readoutFit(view)).text).toBe(sentence);
                // The chip is short and names no model; its accessible name and its title say it in full.
                await expectChip(view, full, ["Focus: layer 3 · not at cursor", "Focus: layer 3"]);
                expect(await readoutFit(view), `${tab}: the readout line is not cut`).toMatchObject(WHOLE);
                expect(await chip(view).evaluate((el) => el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth), `${tab}: the chip's text is not cut`).toBe(true);
                expect(await chipWhole(view), `${tab}: the chip is inside its row`).toBe(true);
            }
            await toMemory(page);
            expect(await canvasBox(memory(page))).toEqual(memoryBefore);
        });
    }
}

/**
 * The readout line with its model name shortened: the whole sentence is the line's title and its text for screen
 * readers, the shortened one is what is drawn, and the name keeps both its ends around one ellipsis. Checks it is so
 * and returns what is drawn of the name.
 */
async function expectShortName(tab: ReturnType<typeof memory>, head: string, name: string, tail: string): Promise<string> {
    const sentence = `${head}${name}${tail}`;
    await expect(tab.locator('[data-testid="focus-readout"]').locator("xpath=..")).toHaveAttribute("data-fit", "short-name");
    await expect(readout(tab)).toHaveAttribute("title", sentence);
    await expect(readout(tab).locator(".sr-only")).toHaveText(sentence);
    const shown = tab.getByTestId("focus-readout-shown");
    await expect(shown).toHaveAttribute("aria-hidden", "true");
    const drawn = (await shown.textContent()) ?? "";
    // The fixed words of the line are drawn whole, at its start and at its end.
    expect(drawn.startsWith(head), drawn).toBe(true);
    expect(drawn.endsWith(tail), drawn).toBe(true);
    const part = drawn.slice(head.length, drawn.length - tail.length);
    const [front = "", back = "", ...more] = part.split("…");
    expect(more, `one ellipsis in "${part}"`).toEqual([]);
    expect(part).toContain("…");
    expect(name.startsWith(front) && name.endsWith(back), `"${part}" is the start and the end of the name`).toBe(true);
    expect(front.length - back.length, "the middle of the name goes").toBeGreaterThanOrEqual(0);
    expect(front.length - back.length).toBeLessThanOrEqual(1);
    return part;
}

test("in a narrow view the model name is shortened in the middle and the rest of the readout line is whole", async ({ page }) => {
    // A width and a name at which the line beside the chip needs more than its two lines: the name is what gives.
    await page.setViewportSize({ width: 320, height: 900 });
    const events = recording({ name: LONG_NAME });
    await open(page, events, "3d");
    const before = await canvasBox(inference(page));
    await layerButton(page, 7).evaluate((b: HTMLElement) => b.click());
    await expect(chip(inference(page))).toHaveText("Focus: layer 7");
    for (const tab of ["inference", "memory"] as const) {
        const view = tab === "inference" ? inference(page) : memory(page);
        if (tab === "memory") {
            await toMemory(page);
            await expect(chip(view)).toHaveText("Focus: layer 7");
        }
        const tail = ` in ${tab === "inference" ? "3D Memory" : "3D Inference"}.`;
        await expect.poll(() => readoutFit(view), `${tab}: nothing of the line is cut`).toMatchObject(WHOLE);
        await expectShortName(view, "Model link: by name, ", LONG_NAME, tail);
        expect(await chipWhole(view), `${tab}: the chip is whole`).toBe(true);
    }
    await toInference(page);
    expect(await canvasBox(inference(page))).toEqual(before);
});

/** A model name of 136 characters: no width of the row has room for it beside a chip. */
const HUGE_NAME = `${"Very-Long-Synthetic-Model-Name-".repeat(4)}Q4_K_M.gguf`;

for (const font of ["system", "wide"] as const) {
    test(`with a model name of ${HUGE_NAME.length} characters the readout line keeps its fixed words and the chip its focus, in the ${font} font`, async ({ page }) => {
        if (font === "wide") {
            await wideFont(page);
        }
        await page.setViewportSize({ width: 1024, height: 768 });
        const events = recording({ second: true, name: HUGE_NAME });
        await open(page, events, "xray3d");
        // The linked model file, picked by the user: the focus is that model as a whole, and its chip names it.
        await page.getByRole("radiogroup", { name: "Show" }).getByRole("radio", { name: "One model", exact: true }).check();
        await expect.poll(() => memoryHook(page, (h) => h.showMode())).toBe("one");
        const { main, aux } = await pickerValues(page);
        await page.locator("#x3d-model").selectOption(aux);
        await page.locator("#x3d-model").selectOption(main);
        await page.evaluate(() => window.scrollTo(0, 0));
        // The chip names the model in full in its accessible name and title, and draws what fits: "model" alone.
        const full = `Focus: model ${HUGE_NAME}`;
        await expectChip(memory(page), full, ["Focus: model"]);
        expect(await chipWhole(memory(page))).toBe(true);
        await expect.poll(() => readoutFit(memory(page))).toMatchObject(WHOLE);
        await expectShortName(memory(page), "Model link: by name, ", HUGE_NAME, " in 3D Inference.");
        // The shortened state (a hidden whole sentence and a drawn short one) is accessible.
        expect(await axeViolations(page, "#view-xray3d")).toEqual([]);
        const before = await canvasBox(memory(page));

        await toInference(page);
        await page.evaluate(() => window.scrollTo(0, 0));
        await expectChip(inference(page), full, ["Focus: model"]);
        expect(await chipWhole(inference(page))).toBe(true);
        await expect.poll(() => readoutFit(inference(page))).toMatchObject(WHOLE);
        await expectShortName(inference(page), "Model link: by name, ", HUGE_NAME, " in 3D Memory.");

        // Cleared: the chip goes, the line has the whole row and is fitted again, and the scene stays where it was.
        await chip(inference(page)).click();
        await expect(chip(inference(page))).toBeHidden();
        await expect.poll(() => readoutFit(inference(page))).toMatchObject(WHOLE);
        await expectShortName(inference(page), "Model link: by name, ", HUGE_NAME, " in 3D Memory.");
        await toMemory(page);
        await expect(chip(memory(page))).toBeHidden();
        await expect.poll(() => readoutFit(memory(page))).toMatchObject(WHOLE);
        expect(await canvasBox(memory(page))).toEqual(before);
    });
}

for (const theme of ["dark", "light"] as const) {
    test(`at 1440x900 in the system font the row keeps the whole readout line and the longest chip, in both tabs, ${theme} theme`, async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        const memoryLine = `Model link: by name, ${LONG_NAME} in 3D Inference.`;
        const inferenceLine = `Model link: by name, ${LONG_NAME} in 3D Memory.`;
        // The load reports 16 layers and the model file has 12: layer 14 gives 3D Memory its longest chip.
        await open(page, recording({ totalLayers: 16, name: LONG_NAME }), "xray3d", theme);
        await toInference(page);
        await layerButton(page, 14).evaluate((b: HTMLElement) => b.click());
        await toMemory(page);
        await page.evaluate(() => window.scrollTo(0, 0));
        const memoryChip = "Focus: layer 14 (not in this model: it has 12 layers)";
        await expectChip(memory(page), memoryChip, [memoryChip]);
        await expectKeptFull(memory(page), memoryLine, memoryChip);
        // The same focus in the other tab: its own longest-chip case is checked below; here the readout is the point.
        await toInference(page);
        await expectKeptFull(inference(page), inferenceLine, "Focus: layer 14");
        await chip(inference(page)).click();
        await expect(chip(inference(page))).toBeHidden();

        // The longest chip of 3D Inference: the load reports 8 layers, and a tensor of layer 9 is picked.
        const fewer = recording({ totalLayers: 8, name: LONG_NAME });
        await loadRecording(page, fewer, "synthetic-linked-focus-8l.ndjson");
        await toMemory(page);
        await memory(page).locator(`[data-row-button="${tensorsOf(fewer, 9)[0]!}"]`).evaluate((b: HTMLElement) => b.click());
        await toInference(page);
        await page.evaluate(() => window.scrollTo(0, 0));
        const inferenceChip = "Focus: layer 9 (not in this model: it has 8 layers)";
        await expectChip(inference(page), inferenceChip, [inferenceChip]);
        await expectKeptFull(inference(page), inferenceLine, inferenceChip);
    });
}

test("the compact chip, with the readout line whole, passes axe and keeps the chip's full focus in its name", async ({ page }) => {
    await wideFont(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, recording({ totalLayers: 16 }), "xray3d");
    await toInference(page);
    await layerButton(page, 14).evaluate((b: HTMLElement) => b.click());
    await toMemory(page);
    // Narrower until the row gives up the chip's usual form and nothing else: no width tuned to one machine's fonts.
    const fit = (): Promise<string | undefined> => readout(memory(page)).evaluate((el) => el.parentElement!.dataset.fit);
    let found: number | null = null;
    for (let width = 1440; width >= 640 && found === null; width -= 40) {
        await page.setViewportSize({ width, height: 900 });
        await page.evaluate(() => window.scrollTo(0, 0));
        // The row measures after layout: wait for it to settle on a fit.
        await expect.poll(fit).toBeDefined();
        if ((await fit()) === "compact-chip") {
            found = width;
        }
    }
    expect(found, "a width at which only the chip's form is given up").not.toBeNull();
    await expectChip(memory(page), "Focus: layer 14 (not in this model: it has 12 layers)", ["Focus: layer 14"]);
    expect(await readoutFit(memory(page))).toEqual({ ...WHOLE, text: MEMORY_LINE });
    expect(await chipWhole(memory(page))).toBe(true);
    expect(await axeViolations(page, "#view-xray3d")).toEqual([]);
});

test("a change of the model's name while a focus is set refits the row, and the line drawn follows the new name", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 900 });
    const other = "Mistral-Nemo-Instruct-2407-Q8_0-GGUF-x";
    const tail = " in 3D Inference.";
    // The second model file names a second Sonder Inference model, and that model has a load: both files are linked, by name.
    const base = recording({ second: true, name: LONG_NAME });
    const events: ObservatoryEvent[] = base.map((e) =>
        e.attributes.model === "synthetic-xray-aux" && (e.event_type === "xray.model.mapped" || e.event_type === "xray.model.tensors") ? { ...e, attributes: { ...e.attributes, si_model: other } } : e,
    );
    events.unshift({ ...base[0]!, event_id: "tel-linked-other", sequence: 1, model_instance_id: "mdl-linked-other", attributes: { model: other, total_layers: LAYERS } });
    await open(page, events, "xray3d");
    await page.getByRole("radiogroup", { name: "Show" }).getByRole("radio", { name: "One model", exact: true }).check();
    await expect.poll(() => memoryHook(page, (h) => h.showMode())).toBe("one");
    const picker = page.locator("#x3d-model");
    const { main, aux } = await pickerValues(page);
    await picker.selectOption(main);
    await page.evaluate(() => window.scrollTo(0, 0));
    // Picking a linked model file sets the focus to that model as a whole.
    await expect(chip(memory(page))).toBeVisible();
    const first = await expectShortName(memory(page), "Model link: by name, ", LONG_NAME, tail);
    expect(first.startsWith("Q")).toBe(true);

    // The other model file: the focus and the name are the other model's. The row measures again and draws the new name.
    await picker.selectOption(aux);
    await expect(chip(memory(page))).toBeVisible();
    await expect(readout(memory(page))).toHaveAttribute("title", `Model link: by name, ${other}${tail}`);
    const second = await expectShortName(memory(page), "Model link: by name, ", other, tail);
    expect(second.startsWith("M")).toBe(true);
    await expect.poll(() => readoutFit(memory(page))).toMatchObject(WHOLE);
    expect(await chipWhole(memory(page))).toBe(true);

    // And back: the first name is drawn again.
    await picker.selectOption(main);
    await expect(readout(memory(page))).toHaveAttribute("title", `Model link: by name, ${LONG_NAME}${tail}`);
    expect((await expectShortName(memory(page), "Model link: by name, ", LONG_NAME, tail)).startsWith("Q")).toBe(true);
    await expect.poll(() => readoutFit(memory(page))).toMatchObject(WHOLE);
});

const OTHER_INSTANCE_NOTE = "Selected plane: instance #1, not the linked model.";
const RUN_LEGEND_TEXT = "#1, #2 …: separate loaded instances of one model name, each with its own planes; only the linked instance's planes set a focus";

/** Two loads of one name under two model instance IDs, with timing of layers 0 and 1 under each (O6). */
function twoInstances(name: string): ObservatoryEvent[] {
    const base = recording({ totalLayers: null, name });
    const first = base[0]!;
    // A second load of the name under another model instance ID, with no unload: both are loaded.
    const second: ObservatoryEvent = { ...first, event_id: "tel-linked-1", sequence: 1, model_instance_id: "mdl-linked-1" };
    const timing = (n: number, layer: number, id: string): ObservatoryEvent => ({
        ...first,
        event_id: `tel-timing-${n}`,
        sequence: 10 + n,
        event_type: "backend.layer.timing",
        model_instance_id: id,
        attributes: { model: name, layer_index: layer, duration_ms: 1.5 },
    });
    const timings = [timing(0, 0, "mdl-linked-0"), timing(1, 1, "mdl-linked-0"), timing(2, 0, "mdl-linked-1"), timing(3, 1, "mdl-linked-1")];
    return [first, second, ...timings, ...base.slice(1)];
}

test("3D Inference: two loaded instances of one model name are two runs that read differently, and a pick in the other one says in the selection panel that it sets no focus", async ({ page }) => {
    await open(page, twoInstances(SI_MODEL), "3d");
    // The rail: four planes, two of each layer, each with the number of its run.
    const buttons = inference(page).locator(".i3d-layers .i3d-layer-btn");
    await expect(buttons).toHaveCount(4);
    const rail = (await buttons.allTextContents()).map((t) => t.split(" · ").slice(0, 2).join(" · "));
    expect(rail).toEqual(["L0 · #1", "L1 · #1", "L0 · #2", "L1 · #2"]);
    // The legend explains the numbers.
    await expect(inference(page).locator(".i3d-legend")).toContainText(RUN_LEGEND_TEXT);
    // The scene's labels and the rows of "Scene entities" tell the runs apart the same way; no ID is shown.
    await expect.poll(() => inference(page).locator(".i3d-label-layer").count()).toBeGreaterThan(0);
    const labels = await inference(page).locator(".i3d-label-layer").allTextContents();
    expect(labels.filter((text) => !/^L[01] · #[12]$/.test(text)), `the layer labels drawn: ${labels.join(", ")}`).toEqual([]);
    const table = inference(page).getByRole("region", { name: "Scene entities (text alternative)" });
    await expect(table.locator("tr", { hasText: `${SI_MODEL} #1` })).toHaveCount(2);
    await expect(table.locator("tr", { hasText: `${SI_MODEL} #2` })).toHaveCount(2);
    await expect(inference(page).locator(".i3d-stage")).not.toContainText("mdl-linked");
    // The listed model is the one loaded last (#2). A plane of it sets a focus and the selection panel has no note.
    await buttons.nth(2).click();
    await expect(buttons.nth(2)).toHaveAttribute("aria-pressed", "true");
    await expect(chip(inference(page))).toHaveText("Focus: layer 0");
    await expect(inference(page).locator(".i3d-selection")).not.toContainText(OTHER_INSTANCE_NOTE);
    // A plane of the other instance sets no focus; the selection panel says so.
    await buttons.nth(0).click();
    await expect(buttons.nth(0)).toHaveAttribute("aria-pressed", "true");
    await expect(chip(inference(page))).toHaveText("Focus: layer 0");
    await expect(inference(page).locator(".i3d-selection")).toContainText(OTHER_INSTANCE_NOTE);
    // The readout line is the model link alone.
    await expect(readout(inference(page))).toHaveText(INFERENCE_LINE);
    // A plane of the listed model sets the focus, and the sentence goes.
    await buttons.nth(2).click();
    await expect(chip(inference(page))).toHaveText("Focus: layer 0");
    await expect(readout(inference(page))).toHaveText(INFERENCE_LINE);
    await expect(inference(page).locator(".i3d-selection")).not.toContainText(OTHER_INSTANCE_NOTE);
});

for (const theme of ["dark", "light"] as const) {
    test(`3D Inference: with the longest chip and a plane of the other instance picked, the readout is whole, the chip is whole and the canvas stays at 1024x768, ${theme} theme`, async ({ page }) => {
        await page.setViewportSize({ width: 1024, height: 768 });
        const events = twoInstances(LONG_NAME);
        await open(page, events, "xray3d", theme);
        // A layer the model has no plane for (the planes are of layers 0 and 1): the longest chip of 3D Inference.
        await memory(page).locator(`[data-row-button="${tensorsOf(events, 3)[0]!}"]`).evaluate((b: HTMLElement) => b.click());
        await expect(chip(memory(page))).toHaveText("Focus: layer 3");
        await toInference(page);
        await page.evaluate(() => window.scrollTo(0, 0));
        const line = `Model link: by name, ${LONG_NAME} in 3D Memory.`;
        await expectChip(inference(page), "Focus: layer 3 (this model has no plane for it here)", ["Focus: layer 3 (this model has no plane for it here)", "Focus: layer 3"]);
        const before = await canvasBox(inference(page));
        expect(await readoutFit(inference(page))).toEqual({ ...WHOLE, text: line });
        expect(await chipWhole(inference(page))).toBe(true);
        // A plane of the other instance: the focus stays, and the sentence is in the selection panel, not the readout line.
        const buttons = inference(page).locator(".i3d-layers .i3d-layer-btn");
        await expect(buttons).toHaveCount(4);
        await buttons.nth(0).evaluate((b: HTMLElement) => b.click());
        await expect(buttons.nth(0)).toHaveAttribute("aria-pressed", "true");
        await expect(inference(page).locator(".i3d-selection")).toContainText(OTHER_INSTANCE_NOTE);
        await page.evaluate(() => window.scrollTo(0, 0));
        await expectChip(inference(page), "Focus: layer 3 (this model has no plane for it here)", ["Focus: layer 3 (this model has no plane for it here)", "Focus: layer 3"]);
        expect(await readoutFit(inference(page))).toEqual({ ...WHOLE, text: line });
        expect(await chipWhole(inference(page))).toBe(true);
        expect(await canvasBox(inference(page))).toEqual(before);
    });
}

/**
 * A font far wider than the system UI fonts of Windows and macOS, on every text of the page from before the first
 * layout: a monospace face (Consolas on Windows, DejaVu Sans Mono on Linux) is as wide as DejaVu Sans, the face a
 * Linux machine without Inter or Segoe UI falls back to, or wider. With it every OS lays the row out as such a
 * Linux machine does, and the fit tests check the rule and not the fonts of the machine they run on.
 */
async function wideFont(page: Page): Promise<void> {
    await page.addInitScript(() => {
        const style = document.createElement("style");
        style.textContent = `*, *::before, *::after { font-family: "DejaVu Sans Mono", monospace !important; }`;
        // An init script runs before the document has its <html>: the style goes in as soon as it does.
        const add = (): void => void document.documentElement.append(style);
        if (document.documentElement) {
            add();
        } else {
            new MutationObserver((_, observer) => {
                if (document.documentElement) {
                    observer.disconnect();
                    add();
                }
            }).observe(document, { childList: true });
        }
    });
}

test("in a wide fallback font the readout line and the longest chips are whole and the canvas stays, in both tabs at 1024x768", async ({ page }) => {
    await wideFont(page);
    await page.setViewportSize({ width: 1024, height: 768 });
    // The load reports 16 layers and the model file has 12: layer 14 gives 3D Memory its longest chip.
    const events = recording({ totalLayers: 16, name: LONG_NAME });
    await open(page, events, "xray3d");
    // The font is in use: the check below is of the wide font, not of the system's.
    expect(await readout(memory(page)).evaluate((el) => getComputedStyle(el).fontFamily)).toMatch(/monospace/);
    await expect.poll(() => memoryHook(page, (h) => h.frameStats()?.frames ?? 0)).toBeGreaterThan(0);
    const memoryBefore = await canvasBox(memory(page));
    const memoryLine = `Model link: by name, ${LONG_NAME} in 3D Inference.`;
    const inferenceLine = `Model link: by name, ${LONG_NAME} in 3D Memory.`;
    expect(await readoutFit(memory(page))).toEqual({ ...WHOLE, text: memoryLine });

    await toInference(page);
    const inferenceBefore = await canvasBox(inference(page));
    expect(await readoutFit(inference(page))).toEqual({ ...WHOLE, text: inferenceLine });
    await layerButton(page, 14).evaluate((b: HTMLElement) => b.click());
    await toMemory(page);
    await page.evaluate(() => window.scrollTo(0, 0));
    const memoryChip = "Focus: layer 14 (not in this model: it has 12 layers)";
    await expectChip(memory(page), memoryChip, [memoryChip, "Focus: layer 14"]);
    await expect(chip(memory(page))).toBeInViewport({ ratio: 1 });
    expect(await readoutFit(memory(page))).toEqual({ ...WHOLE, text: memoryLine });
    expect(await chipWhole(memory(page))).toBe(true);
    expect(await canvasBox(memory(page))).toEqual(memoryBefore);
    // The case is real: in this font the longest chip and the whole line do not fit side by side as written.
    expect(await readout(memory(page)).evaluate((el) => el.parentElement!.dataset.fit)).not.toBe("full");
    expect(await axeViolations(page, "#view-xray3d")).toEqual([]);
    await chip(memory(page)).click();
    await expect(chip(memory(page))).toBeHidden();
    expect(await canvasBox(memory(page))).toEqual(memoryBefore);

    // The longest chip of 3D Inference: the load reports 8 layers, and a tensor of layer 9 is picked.
    const fewer = recording({ totalLayers: 8, name: LONG_NAME });
    await loadRecording(page, fewer, "synthetic-linked-focus-8l.ndjson");
    await memoryShown(page);
    await memory(page).locator(`[data-row-button="${tensorsOf(fewer, 9)[0]!}"]`).evaluate((b: HTMLElement) => b.click());
    await toInference(page);
    await page.evaluate(() => window.scrollTo(0, 0));
    const inferenceChip = "Focus: layer 9 (not in this model: it has 8 layers)";
    await expectChip(inference(page), inferenceChip, [inferenceChip, "Focus: layer 9"]);
    expect(await readoutFit(inference(page))).toEqual({ ...WHOLE, text: inferenceLine });
    expect(await chipWhole(inference(page))).toBe(true);
    expect(await canvasBox(inference(page))).toEqual(inferenceBefore);
    await chip(inference(page)).click();
    await expect(chip(inference(page))).toBeHidden();
    expect(await canvasBox(inference(page))).toEqual(inferenceBefore);
});

test("3D Inference: a pick in a model that is not linked leaves the focus as it is", async ({ page }) => {
    const base = recording();
    const first = base[0]!;
    // A second model of Sonder Inference that no model file of 3D Memory names.
    const other: ObservatoryEvent = { ...first, event_id: "tel-linked-1", sequence: 1, model_instance_id: "mdl-linked-1", attributes: { model: "synthetic-unlinked", total_layers: 6 } };
    await open(page, [first, other, ...base.slice(1)], "3d");
    await expect(inference(page).locator(".i3d-layers .i3d-layer-btn")).toHaveCount(LAYERS);
    await layerButton(page, 5).click();
    await expect(chip(inference(page))).toHaveText("Focus: layer 5");
    const plane = await linkedPlane(page);
    const row = inference(page).getByRole("region", { name: "Scene entities (text alternative)" }).locator("tr", { hasText: "synthetic-unlinked" }).filter({ hasText: "no linked model file in 3D Memory" });
    await expect(row).toHaveCount(1);
    await row.getByRole("button").first().click();
    // The model's row is selected, and the focus is where it was.
    await expect.poll(() => inferenceHook(page, (h) => h.selected())).not.toBe(plane);
    expect(await inferenceHook(page, (h) => h.selected())).not.toBeNull();
    await expect(chip(inference(page))).toHaveText("Focus: layer 5");
    expect(await linkedPlane(page)).toBe(plane);
    await toMemory(page);
    await expect(chip(memory(page))).toHaveText("Focus: layer 5");
});

test("Enter on the chip clears the link and leaves the keyboard on the readout line of that tab", async ({ page }) => {
    const events = recording();
    await open(page, events, "xray3d");
    await memory(page).locator(`[data-row-button="${tensorsOf(events, 3)[0]!}"]`).click();
    await expect(chip(memory(page))).toHaveText("Focus: layer 3");
    await chip(memory(page)).focus();
    await page.keyboard.press("Enter");
    await expect(chip(memory(page))).toBeHidden();
    // The line the keyboard lands on names the model link, which stands: the clear itself is announced, politely.
    const status = memory(page).getByTestId("focus-status");
    await expect(status).toHaveText("Focus cleared");
    await expect(status).toHaveAttribute("aria-live", "polite");
    await expect(status).toHaveAttribute("role", "status");
    expect(await status.evaluate((el) => getComputedStyle(el).position)).toBe("absolute");
    await expect(readout(memory(page))).toHaveText(MEMORY_LINE);
    expect(await page.evaluate(() => [document.activeElement?.tagName, document.activeElement?.getAttribute("data-testid"), document.activeElement?.closest("#view-xray3d") !== null])).toEqual(["P", "focus-readout", true]);
    // With a focus again the announcement is withdrawn, so the next clear is announced anew.
    await memory(page).locator(`[data-row-button="${tensorsOf(events, 3)[0]!}"]`).click();
    await expect(chip(memory(page))).toHaveText("Focus: layer 3");
    await expect(status).toHaveText("");
    await chip(memory(page)).focus();
    await page.keyboard.press("Enter");
    await expect(status).toHaveText("Focus cleared");
    await expect(readout(memory(page))).toBeFocused();

    await toInference(page);
    await layerButton(page, 5).click();
    await expect(chip(inference(page))).toHaveText("Focus: layer 5");
    await chip(inference(page)).focus();
    await page.keyboard.press("Enter");
    await expect(chip(inference(page))).toBeHidden();
    await expect(inference(page).getByTestId("focus-status")).toHaveText("Focus cleared");
    await expect(inference(page).getByTestId("focus-status")).toHaveAttribute("aria-live", "polite");
    await expect(inference(page).getByTestId("focus-status")).toHaveAttribute("role", "status");
    // Out of sight in this tab too: for a screen reader only.
    await expect(inference(page).getByTestId("focus-status")).toHaveClass(/(^|\s)sr-only(\s|$)/);
    expect(await inference(page).getByTestId("focus-status").evaluate((el) => [getComputedStyle(el).position, el.getBoundingClientRect().width <= 1])).toEqual(["absolute", true]);
    expect(await page.evaluate(() => [document.activeElement?.tagName, document.activeElement?.getAttribute("data-testid"), document.activeElement?.closest("#view-3d") !== null])).toEqual(["P", "focus-readout", true]);
    // Tab goes on from there, inside the page.
    await page.keyboard.press("Tab");
    expect(await page.evaluate(() => document.activeElement?.tagName)).not.toBe("BODY");
});

test("another recording clears the link in both tabs", async ({ page }) => {
    const events = recording();
    await open(page, events, "xray3d");
    await memory(page).locator(`[data-row-button="${tensorsOf(events, 3)[0]!}"]`).click();
    await expect(chip(memory(page))).toHaveText("Focus: layer 3");
    expect((await linkedRows(page)).length).toBeGreaterThan(0);
    // The same events as another file: every model is there again, so only the new recording can clear the link.
    const name = "synthetic-linked-focus-again.ndjson";
    await page.locator("#file-input").setInputFiles({ name, mimeType: "application/x-ndjson", buffer: Buffer.from(events.map((e) => JSON.stringify(e)).join("\n") + "\n") });
    await expect(page.locator("#source-badge")).toContainText(name);
    await memoryShown(page);
    await expect(chip(memory(page))).toBeHidden();
    expect(await linkedRows(page)).toEqual([]);
    expect(await linkedBlocks(page)).toEqual([]);
    await expect(readout(memory(page))).toHaveText(`Model link: by name, ${SI_MODEL} in 3D Inference.`);
    await toInference(page);
    await expect(chip(inference(page))).toBeHidden();
    expect(await linkedPlane(page)).toBeNull();
    await expect(inference(page).locator('.i3d-layers li[data-linked="true"]')).toHaveCount(0);
});

/** The picker's values in "One model": the linked model file and the other one. */
async function pickerValues(page: Page): Promise<{ main: string; aux: string }> {
    const options = await page.locator("#x3d-model option").evaluateAll((els) => (els as HTMLOptionElement[]).map((o) => ({ value: o.value, text: o.textContent ?? "" })));
    const aux = options.find((o) => o.value !== "" && o.text.includes("aux"))?.value ?? "";
    const main = options.find((o) => o.value !== "" && !o.text.includes("aux"))?.value ?? "";
    expect(aux).not.toBe("");
    expect(main).not.toBe("");
    return { main, aux };
}

test("One model: the user's own choice of a model replaces or clears the link", async ({ page }) => {
    const events = recording({ second: true });
    await open(page, events, "xray3d");
    await page.getByRole("radiogroup", { name: "Show" }).getByRole("radio", { name: "One model", exact: true }).check();
    await expect.poll(() => memoryHook(page, (h) => h.showMode())).toBe("one");
    const picker = page.locator("#x3d-model");
    const { main, aux } = await pickerValues(page);
    await picker.selectOption(main);
    await memory(page).locator(`[data-row-button="${tensorsOf(events, 3)[0]!}"]`).click();
    await expect(chip(memory(page))).toHaveText("Focus: layer 3");
    // A model file no Sonder Inference model is linked to: the link is cleared.
    await picker.selectOption(aux);
    await expect(readout(memory(page))).toHaveText("Model link: none. X-ray names no model for this model file.");
    await expect(chip(memory(page))).toBeHidden();
    // The linked model file: the link is that model as a whole.
    await picker.selectOption(main);
    await expect(chip(memory(page))).toHaveText(`Focus: model ${SI_MODEL}`);
    await toInference(page);
    await expect(chip(inference(page))).toHaveText(`Focus: model ${SI_MODEL}`);
    expect(await linkedPlane(page)).toBeNull();
});

test("One model: a layer picked in 3D Inference brings the linked model file into view", async ({ page }) => {
    const events = recording({ second: true });
    await open(page, events, "xray3d");
    await page.getByRole("radiogroup", { name: "Show" }).getByRole("radio", { name: "One model", exact: true }).check();
    await expect.poll(() => memoryHook(page, (h) => h.showMode())).toBe("one");
    const picker = page.locator("#x3d-model");
    const { main, aux } = await pickerValues(page);
    await picker.selectOption(aux);
    await expect(picker).toHaveValue(aux);
    await expect(chip(memory(page))).toBeHidden();
    await toInference(page);
    await layerButton(page, 5).click();
    await expect(chip(inference(page))).toHaveText("Focus: layer 5");
    await toMemory(page);
    await expect(picker).toHaveValue(main);
    await expect(chip(memory(page))).toHaveText("Focus: layer 5");
    await expect.poll(async () => (await linkedRows(page)).sort()).toEqual(tensorsOf(events, 5).sort());
    expect(await memoryHook(page, (h) => h.selected())).toBeNull();
});

test("All models: a row picked in a model file that is not linked leaves a link on another model as it is", async ({ page }) => {
    const events = recording({ second: true });
    await open(page, events, "xray3d");
    await page.getByRole("radiogroup", { name: "Show" }).getByRole("radio", { name: "All models", exact: true }).check();
    await expect.poll(() => memoryHook(page, (h) => [h.showMode(), h.modelsShown()])).toEqual(["all", 2]);
    const rowOf = (file: string) => memory(page).locator("tbody tr", { has: page.locator(".x3d-model-cell", { hasText: file }) }).first().locator("[data-row-button]");
    await memory(page).locator("tr", { hasText: "blk.3." }).filter({ has: page.locator(".x3d-model-cell", { hasText: "12l" }) }).first().locator("[data-row-button]").press("Enter");
    await expect(chip(memory(page))).toHaveText("Focus: layer 3");
    const linked = await linkedRows(page);
    expect(linked.length).toBeGreaterThan(1);
    const other = await rowOf("aux").getAttribute("data-row-button");
    // By the keyboard: a pointer click on a row far down the table first has to scroll it out from under the
    // table's sticky head, which Playwright retries for as long as it takes on a busy machine.
    await rowOf("aux").press("Enter");
    await expect.poll(() => memoryHook(page, (h) => h.selected())).toBe(other);
    await expect(chip(memory(page))).toHaveText("Focus: layer 3");
    expect(await linkedRows(page)).toEqual(linked);
});
