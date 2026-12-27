import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { themeVariables, type ThemeName } from "../src/design/tokens";
import { deepSyntheticFixture, ollamaPoolFixture, tokenRidgeFixture, toNdjson } from "../src/inference3d/fixtures";
import type { RidgeDrawn, RidgeScreenBox, ScenePalette } from "../src/inference3d/scene";
import { ridgeRowTone } from "../src/inference3d/tokenRidge";
import { inspectorEventId, openFixture, scrubTo, shot, wideFont } from "./helpers";

/**
 * 3D Inference tab (src/inference3d). Two recordings are uploaded as files:
 * - a SYNTHETIC deep producer that emits the reserved backend.layer.* /
 *   backend.operator.* events and token candidates (proposed shapes), so the
 *   full visualization is exercised;
 * - a live-like Ollama pool (Runtime + two Inference nodes, qwen3:14b and
 *   deepseek-r1:14b), marked synthetic here because it is hand-built, where
 *   every model-internal panel must say "not available" with the reason.
 * `window.__observatory3d` (read-only) gives entity ids and their projected
 * screen positions so picking goes through the real raycaster.
 */

interface Hook {
    webgl: boolean;
    graphicsStatus(): { webgl: boolean; webglVersion: 1 | 2 | null; contextLost: boolean; label: string };
    animating(): boolean;
    reducedMotion(): boolean;
    entities(): { id: string; kind: string; label: string }[];
    screenPoint(id: string): { x: number; y: number } | null;
    selected(): string | null;
    frameStats(): { calls: number; triangles: number; frames: number } | null;
    palette(): ScenePalette | null;
    tokenRidge(): { rows: number; newestIndex: number | null; requestId: string | null };
    ridgeScene(): (RidgeDrawn & { box: RidgeScreenBox | null }) | null;
}

declare global {
    interface Window {
        __observatory3d?: Hook;
    }
}

async function openRecording(page: Page, name: string, text: string, query = ""): Promise<void> {
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));
    await page.goto(`./?fixture=0&view=3d${query ? `&${query}` : ""}`);
    await page.locator("#file-input").setInputFiles({ name, mimeType: "application/x-ndjson", buffer: Buffer.from(text) });
    await expect(page.locator("#source-badge")).toContainText(name);
    await expect(page.locator("#view-3d .i3d")).toBeVisible();
    await expect.poll(() => page.evaluate(() => window.__observatory3d?.entities().length ?? 0)).toBeGreaterThan(0);
    expect(errors, "uncaught page errors").toEqual([]);
}

/** Scene palette field -> the design token it is read from (readPalette in src/inference3d/scene.ts). */
const PALETTE_TOKENS: Record<keyof ScenePalette, string> = {
    text: "--color-text",
    muted: "--color-muted",
    border: "--color-borderStrong",
    surface: "--color-surface",
    primary: "--semantic-token",
    cyan: "--semantic-activation",
    purple: "--semantic-attention",
    success: "--semantic-healthy",
    warning: "--semantic-warning",
    error: "--semantic-error",
    selected: "--color-markSelected",
};

const DESIGN_TOKENS: object = JSON.parse(readFileSync(fileURLToPath(new URL("../design/tokens.json", import.meta.url)), "utf8"));
const PALETTE_FIELDS = Object.keys(PALETTE_TOKENS) as (keyof ScenePalette)[];

/** The palette a theme defines, resolved from design/tokens.json (not read from the page). */
function themePalette(theme: ThemeName): ScenePalette {
    const vars = themeVariables(DESIGN_TOKENS, theme);
    const value = (field: keyof ScenePalette): string => vars[PALETTE_TOKENS[field]] ?? "";
    return {
        text: value("text"),
        muted: value("muted"),
        border: value("border"),
        surface: value("surface"),
        primary: value("primary"),
        cyan: value("cyan"),
        purple: value("purple"),
        success: value("success"),
        warning: value("warning"),
        error: value("error"),
        selected: value("selected"),
    };
}

/** Both themes define every palette token, and their colours differ, so one palette cannot pass as both. */
function expectDistinctThemePalettes(): void {
    const dark = themePalette("dark");
    const light = themePalette("light");
    for (const field of PALETTE_FIELDS) {
        expect(dark[field], `${PALETTE_TOKENS[field]} (dark)`).not.toBe("");
        expect(light[field], `${PALETTE_TOKENS[field]} (light)`).not.toBe("");
    }
    for (const field of ["text", "surface", "cyan"] as const) {
        expect(light[field], `${PALETTE_TOKENS[field]} differs between themes`).not.toBe(dark[field]);
    }
}

interface LabelRect {
    text: string;
    left: number;
    right: number;
    top: number;
    bottom: number;
    shown: boolean;
}

/** One snapshot of the layer labels as drawn (the scene replaces them when the camera moves). */
async function layerLabelBoxes(page: Page): Promise<LabelRect[]> {
    return page.locator(".i3d-labels .i3d-label-layer").evaluateAll((els) =>
        els.map((el) => {
            const r = el.getBoundingClientRect();
            return { text: el.textContent ?? "", left: r.left, right: r.right, top: r.top, bottom: r.bottom, shown: r.width > 0 && r.height > 0 };
        }),
    );
}

/** Pairs of labels whose boxes intersect ("L3/L4"). */
function intersectingLabels(boxes: readonly LabelRect[]): string[] {
    const pairs: string[] = [];
    for (let i = 0; i < boxes.length; i += 1) {
        for (let j = i + 1; j < boxes.length; j += 1) {
            const a = boxes[i]!;
            const b = boxes[j]!;
            if (a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom) {
                pairs.push(`${a.text}/${b.text}`);
            }
        }
    }
    return pairs;
}

/** The palette the scene holds. */
async function scenePalette(page: Page): Promise<ScenePalette | null> {
    return page.evaluate(() => window.__observatory3d!.palette());
}

test.describe("3D Inference", () => {
    test("?view=3d opens the tab with a WebGL canvas, a legend and the stage rail", async ({ page }, testInfo) => {
        await openFixture(page, "view=3d");
        const tab = page.getByRole("tab", { name: "3D Inference" });
        await expect(tab).toHaveAttribute("aria-selected", "true");
        const canvas = page.locator("#view-3d canvas.i3d-canvas");
        await expect(canvas).toBeVisible();
        expect(await page.evaluate(() => window.__observatory3d?.webgl)).toBe(true);
        // WebGL really drew the scene: draw calls and triangles of the last frame (three.js renderer.info).
        await expect.poll(() => page.evaluate(() => window.__observatory3d!.frameStats()?.triangles ?? 0)).toBeGreaterThan(100);
        expect((await page.evaluate(() => window.__observatory3d!.frameStats()))!.calls).toBeGreaterThan(5);
        const legend = page.getByRole("list", { name: "3D scene legend" });
        await expect(legend).toBeVisible();
        await expect(legend).toContainText("Depth, left to right: Route → Queue → Prefill → Decode → Output");
        await expect(legend).toContainText("Sphere size: backend-reported tokens");
        const rail = page.getByRole("list", { name: "Pipeline stages" });
        await expect(rail.locator("[data-stage]")).toHaveCount(5);
        await expect(rail).toContainText("Layers: not reported");
        await canvas.scrollIntoViewIfNeeded();
        await shot(page, testInfo, "3d-synthetic-fixture-dark");
    });

    test("deep synthetic producer: layer planes, operators, token probabilities and the synthetic badge", async ({ page }, testInfo) => {
        await openRecording(page, "deep-synthetic.ndjson", toNdjson(deepSyntheticFixture()));
        await expect(page.locator("#synthetic-badge")).toBeVisible();
        const rail = page.getByRole("list", { name: "Pipeline stages" });
        await expect(rail.locator("[data-stage]")).toHaveCount(6);
        await expect(page.getByRole("list", { name: "Layers" }).getByRole("button")).toHaveCount(8);
        await expect(page.locator('[data-notice="layers"]')).toHaveCount(0);
        const caps = page.locator('.i3d-caps-row[data-producer="sonder-observatory-deep-fixture@fixture"]');
        for (const panel of ["layers", "operators", "probabilities", "alternatives", "kv", "output-text"]) {
            await expect(caps.locator(`.i3d-chip[data-panel="${panel}"]`)).toHaveAttribute("data-status", "available");
        }
        await expect(page.getByRole("list", { name: "Top alternatives" }).getByRole("listitem")).toHaveCount(5);
        await expect(page.getByTestId("prob-sampled")).toBeVisible();
        await expect(page.getByRole("list", { name: "3D scene legend" })).toContainText("Thin planes L0…Ln");
        const kinds = await page.evaluate(() => [...new Set(window.__observatory3d!.entities().map((e) => e.kind))].sort());
        expect(kinds).toEqual(expect.arrayContaining(["layer", "operator", "request", "token", "KV pool", "output", "stage"]));
        await page.locator("#view-3d canvas").scrollIntoViewIfNeeded();
        await shot(page, testInfo, "3d-deep-synthetic-dark");
    });

    test("Ollama pool: lanes per model and node; model internals are not available, with the reason", async ({ page }, testInfo) => {
        await openRecording(page, "ollama-pool.ndjson", toNdjson(ollamaPoolFixture({ synthetic: true })));
        await expect(page.locator("#synthetic-badge")).toBeVisible();
        const notice = page.locator('[data-notice="layers"]');
        await expect(notice).toContainText("Layer internals: not available");
        await expect(notice).toContainText("backend ollama does not expose layer telemetry");
        await expect(page.locator('.i3d-probs [data-panel="probabilities"]')).toContainText("backend ollama does not expose token logits");
        const ws = page.locator('.i3d-caps-row[data-producer="sonder-inference@workstation"]');
        await expect(ws.locator('.i3d-chip[data-panel="layers"]')).toHaveAttribute("data-status", "unavailable");
        await expect(ws.locator('.i3d-chip[data-panel="kv"]')).toHaveAttribute("data-status", "available");
        await expect(page.locator('.i3d-caps-row[data-producer="sonder-runtime@workstation"] .i3d-chip[data-panel="layers"]')).toHaveAttribute(
            "data-status",
            "not-applicable",
        );
        const table = page.getByRole("region", { name: "Scene entities (text alternative)" });
        await expect(table).toContainText("qwen3:14b @ node1");
        await expect(table).toContainText("deepseek-r1:14b @ workstation");
        await expect(table).toContainText("463 completion tokens (backend)");
        // Chunks are sizes and timing only: text capture is off.
        await expect(page.locator(".i3d-output")).toContainText("text capture policy does not allow it");
        await page.locator("#view-3d canvas").scrollIntoViewIfNeeded();
        await shot(page, testInfo, "3d-ollama-pool-dark");
    });

    test("clicking an entity in the scene opens its evidence in the Inspector", async ({ page }) => {
        await openRecording(page, "deep-synthetic.ndjson", toNdjson(deepSyntheticFixture()));
        const canvas = page.locator("#view-3d canvas");
        await canvas.scrollIntoViewIfNeeded();
        const target = await page.evaluate(() => {
            const hook = window.__observatory3d!;
            const r = hook.entities().find((e) => e.kind === "request" && e.label === "req-syn-2")!;
            return { id: r.id, point: hook.screenPoint(r.id) };
        });
        expect(target.point).not.toBeNull();
        await page.mouse.click(target.point!.x, target.point!.y);
        await expect.poll(() => page.evaluate(() => window.__observatory3d!.selected())).toBe(target.id);
        const requestRow = page.locator("#inspector dl.kv dt", { hasText: /^request_id$/ }).locator("xpath=following-sibling::dd[1]");
        await expect(requestRow).toHaveText("req-syn-2");
        await expect(page.locator(".i3d-selection")).toContainText("Selected request req-syn-2");
        // Escape clears the selection.
        await page.locator(".i3d-selection button").first().focus();
        await page.keyboard.press("Escape");
        await expect.poll(() => page.evaluate(() => window.__observatory3d!.selected())).toBeNull();
    });

    test("the entity table is a keyboard path to the same evidence", async ({ page }) => {
        await openRecording(page, "ollama-pool.ndjson", toNdjson(ollamaPoolFixture({ synthetic: true })));
        const button = page.locator(".i3d-table tbody tr").filter({ has: page.getByRole("cell", { name: "KV pool", exact: true }) }).first().getByRole("button");
        await button.focus();
        await page.keyboard.press("Enter");
        await expect(button).toHaveAttribute("aria-pressed", "true");
        const id = await inspectorEventId(page).textContent();
        expect(id).toMatch(/^tel-/);
        await expect(page.locator("#inspector")).toContainText("kv.");
        // A stage in the rail selects the stage and opens its newest event.
        await page.locator('.i3d-stage-btn[data-entity="stage:decode"]').click();
        await expect(page.locator('.i3d-stage-btn[data-entity="stage:decode"]')).toHaveAttribute("aria-pressed", "true");
        await expect(page.locator("#inspector")).toContainText("inference.");
    });

    /** The ollama pool plus one kv.sequence.usage naming `requestId` as the owner of sequence 0. */
    const kvOwnerRecording = (requestId: string): string => {
        const events = ollamaPoolFixture({ synthetic: true });
        const lastKv = [...events].reverse().find((e) => e.event_type.startsWith("kv."))!;
        const last = events[events.length - 1]!;
        const owner = {
            ...lastKv,
            event_id: "tel-kv-sequence-usage-1",
            sequence: last.sequence + 1,
            mono_ns: last.mono_ns + 1,
            event_type: "kv.sequence.usage",
            attributes: {
                scope: "physical", backend: "llamacpp", model_id: 1, model: "qwen3:14b", observed_ms: 1000,
                n_ctx: 4096, n_ctx_seq: 4096, n_seq: 1, kv_unified: true, shared_possible: false, delivery: "direct",
                sequences: [{ seq_id: 0, state: "active", cells: 120, pos_min: 0, pos_max: 119, request_id: requestId }],
                sequences_truncated: false,
            },
        };
        return toNdjson([...events, owner]);
    };
    const kvOwnerRow = (page: Page) =>
        page.locator(".i3d-table tbody tr").filter({ has: page.getByRole("cell", { name: "KV pool", exact: true }) }).filter({ hasText: "Sequence 0" });

    for (const theme of ["dark", "light"] as const) {
        test(`the KV pool row says who owns the sequence, in the ${theme} theme`, async ({ page }) => {
            await openRecording(page, "kv-owner.ndjson", kvOwnerRecording("req-owner-1"), `theme=${theme}`);
            await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
            const row = kvOwnerRow(page);
            await expect(row).toHaveCount(1);
            await expect(row).toContainText("Sequence 0: in use by request req-owner-1");
        });
    }

    for (const width of [1024, 320]) {
        test(`a 240-character request id stays inside the KV row and the selection at ${width} px in a wide font`, async ({ page }) => {
            const long = `req-${"x".repeat(236)}`;
            await wideFont(page);
            await page.setViewportSize({ width, height: 768 });
            await openRecording(page, "kv-owner-long.ndjson", kvOwnerRecording(long));
            const row = kvOwnerRow(page);
            await expect(row).toHaveCount(1);
            await expect(row).toContainText("Sequence 0: in use by request req-");
            await expect(row).not.toContainText(long);
            await row.getByRole("button").click();
            const selection = page.locator(".i3d-selection p").first();
            await expect(selection).toContainText("Sequence 0: in use by request req-");
            await expect(selection).toHaveAttribute("title", new RegExp(long));
            // Row and selection stay inside their own boxes, and the page does not scroll sideways.
            const fits = await page.evaluate(() => {
                const cell = [...document.querySelectorAll<HTMLElement>(".i3d-table tbody tr td")].find((c) => c.textContent?.includes("Sequence 0"))!;
                const p = document.querySelector<HTMLElement>(".i3d-selection p")!;
                const wrap = document.querySelector<HTMLElement>(".i3d-table-wrap")!;
                return {
                    cellFits: cell.scrollWidth <= cell.clientWidth + 1,
                    tableFits: wrap.scrollWidth <= wrap.clientWidth + 1,
                    selectionFits: p.scrollWidth <= p.clientWidth + 1,
                    pageFits: document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
                };
            });
            expect(fits).toEqual({ cellFits: true, tableFits: true, selectionFits: true, pageFits: true });
        });
    }

    for (const width of [1024, 320]) {
        test(`no word of 11 characters or fewer breaks inside the entities table at ${width} px in a wide font`, async ({ page }) => {
            await wideFont(page);
            await page.setViewportSize({ width, height: 768 });
            await openRecording(page, "ollama-pool.ndjson", toNdjson(ollamaPoolFixture({ synthetic: true })));
            await expect(page.getByRole("region", { name: "Scene entities (text alternative)" }).locator("tbody tr").first()).toBeVisible();
            const result = await page.evaluate(() => {
                const broken: string[] = [];
                let words = 0;
                for (const cell of document.querySelectorAll<HTMLElement>(".i3d-table td, .i3d-ridge-table td")) {
                    const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
                    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
                        for (const match of (node.textContent ?? "").matchAll(/\S+/g)) {
                            if (match[0].length > 11) {
                                continue;
                            }
                            words += 1;
                            const range = document.createRange();
                            range.setStart(node, match.index);
                            range.setEnd(node, match.index + match[0].length);
                            const lines = new Set([...range.getClientRects()].filter((r) => r.width > 0).map((r) => Math.round(r.top)));
                            if (lines.size > 1) {
                                broken.push(match[0]);
                            }
                        }
                    }
                }
                return { broken, words };
            });
            expect(result.words).toBeGreaterThan(20);
            expect(result.broken).toEqual([]);
        });
    }

    test("the scene follows the replay cursor", async ({ page }) => {
        await openRecording(page, "ollama-pool.ndjson", toNdjson(ollamaPoolFixture({ synthetic: true })));
        const output = page.locator('.i3d-stage-btn[data-entity="stage:output"]');
        await expect(output).toContainText("4 finished");
        await scrubTo(page, 0);
        await expect(output).toContainText("0 finished");
        await expect(page.locator('.i3d-stage-btn[data-entity="stage:decode"]')).toContainText("0 in flight");
        await scrubTo(page, 1000);
        await expect(output).toContainText("4 finished");
    });

    test("reduced motion stops the animation loop", async ({ page }) => {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await openFixture(page, "view=3d");
        await expect(page.locator(".i3d-motion")).toContainText("Motion paused (reduced motion)");
        expect(await page.evaluate(() => [window.__observatory3d!.reducedMotion(), window.__observatory3d!.animating()])).toEqual([true, false]);
        await page.emulateMedia({ reducedMotion: "no-preference" });
        await expect.poll(() => page.evaluate(() => window.__observatory3d!.animating())).toBe(true);
        // Leaving the tab stops rendering.
        await page.getByRole("tab", { name: "Overview", exact: true }).click();
        await expect.poll(() => page.evaluate(() => window.__observatory3d!.animating())).toBe(false);
    });

    test("without WebGL 2 the tab shows a 2D summary and the entity table", async ({ page }) => {
        await page.addInitScript(() => {
            const original = HTMLCanvasElement.prototype.getContext;
            HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...args: unknown[]) {
                if (type === "webgl2" || type === "webgl") {
                    return null;
                }
                return (original as (...a: unknown[]) => RenderingContext | null).call(this, type, ...args);
            } as typeof HTMLCanvasElement.prototype.getContext;
        });
        await openFixture(page, "view=3d");
        await expect(page.locator('[data-notice="webgl"]')).toContainText("WebGL 2 is unavailable");
        await expect(page.locator("#view-3d canvas")).toBeHidden();
        await expect(page.locator(".i3d-fallback-table")).toContainText("Requests per lane and stage");
        await expect(page.getByRole("region", { name: "Scene entities (text alternative)" }).locator("tbody tr").first()).toBeVisible();
        expect(await page.evaluate(() => window.__observatory3d!.webgl)).toBe(false);
    });

    test("metric strip and header status chips", async ({ page }, testInfo) => {
        await openFixture(page);
        const strip = page.getByRole("region", { name: "Key metrics at the replay cursor" });
        await expect(strip.locator(".strip-card")).toHaveCount(6);
        await expect(strip.locator('[data-metric="tokens"] h3')).toHaveText("Tokens / sec");
        await expect(strip.locator('[data-metric="tokens"] svg.spark')).toHaveCount(1);
        await expect(strip.locator('[data-metric="model"] .strip-value')).toHaveText("synthetic-7b");
        await expect(page.locator("#conn-chip")).toHaveText("Offline · recording");
        await expect(page.locator("#mode-chip")).toHaveText("Replay · at end");
        await scrubTo(page, 300);
        await expect(page.locator("#mode-chip")).toHaveText("Replay · paused at cursor");
        await scrubTo(page, 1000);
        await shot(page, testInfo, "overview-dark");
    });

    for (const theme of ["dark", "light"] as const) {
        test(`the scene uses the ${theme} theme's colours when the page opens in it, and the other theme's after a toggle`, async ({ page }) => {
            const other = theme === "dark" ? "light" : "dark";
            expectDistinctThemePalettes();
            await openRecording(page, "deep-synthetic.ndjson", toNdjson(deepSyntheticFixture()), `theme=${theme}`);
            await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
            expect(await page.evaluate(() => window.__observatory3d!.webgl)).toBe(true);
            expect(await scenePalette(page), `scene palette after opening with theme=${theme}`).toEqual(themePalette(theme));

            await page.locator("#theme-toggle").click();
            await expect(page.locator("html")).toHaveAttribute("data-theme", other);
            expect(await scenePalette(page), `scene palette after toggling to ${other}`).toEqual(themePalette(other));
        });
    }

    test("32 layers: layer labels that would collide are left out; the first, the last and the selected layer's stay", async ({ page }) => {
        await openRecording(page, "deep-synthetic-32.ndjson", toNdjson(deepSyntheticFixture(32)));
        const layerButtons = page.getByRole("list", { name: "Layers" }).getByRole("button");
        await expect(layerButtons).toHaveCount(32);
        await page.locator("#view-3d canvas").scrollIntoViewIfNeeded();
        const labels = page.locator(".i3d-labels .i3d-label-layer");
        await expect(labels.first()).toHaveText("L0");
        await expect(labels.last()).toHaveText("L31");
        const boxes = await layerLabelBoxes(page);
        expect(boxes.every((b) => b.shown), "every layer label in the DOM is drawn").toBe(true);
        expect(boxes[0]!.text).toBe("L0");
        expect(boxes[boxes.length - 1]!.text).toBe("L31");
        // Thinned out, not removed.
        expect(boxes.length).toBeGreaterThan(2);
        expect(boxes.length).toBeLessThan(32);
        expect(intersectingLabels(boxes), "layer labels drawn over each other").toEqual([]);

        // Selecting a layer whose label was left out brings its label back; its neighbours yield.
        const shown = new Set(boxes.map((b) => b.text));
        const layer = Array.from({ length: 20 }, (_, i) => i + 6).find((i) => !shown.has(`L${i}`));
        expect(layer, "a layer in the middle whose label is left out").toBeDefined();
        await layerButtons.nth(layer!).click();
        await expect(layerButtons.nth(layer!)).toHaveAttribute("aria-pressed", "true");
        await expect(labels.filter({ hasText: new RegExp(`^L${layer}$`) })).toBeVisible();
        const selectedBoxes = await layerLabelBoxes(page);
        expect(selectedBoxes.map((b) => b.text)).toContain(`L${layer}`);
        expect(selectedBoxes[0]!.text).toBe("L0");
        expect(selectedBoxes[selectedBoxes.length - 1]!.text).toBe("L31");
        expect(intersectingLabels(selectedBoxes), "layer labels drawn over each other with a layer selected").toEqual([]);
    });

    test("the scene uses the colours of the theme prefers-color-scheme picks, and follows it live", async ({ page }) => {
        expectDistinctThemePalettes();
        // No ?theme= and no stored choice (a new browser context): the system setting decides.
        await page.emulateMedia({ colorScheme: "light" });
        await openRecording(page, "deep-synthetic.ndjson", toNdjson(deepSyntheticFixture()));
        await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
        expect(await page.evaluate(() => window.__observatory3d!.webgl)).toBe(true);
        expect(await scenePalette(page), "scene palette after opening with a light system setting").toEqual(themePalette("light"));

        await page.emulateMedia({ colorScheme: "dark" });
        await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
        expect(await scenePalette(page), "scene palette after the system setting changed to dark").toEqual(themePalette("dark"));
    });
});

const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

for (const theme of ["dark", "light"] as const) {
    test(`axe: 3D Inference tab is clean (${theme} theme)`, async ({ page }, testInfo) => {
        await openRecording(page, "deep-synthetic.ndjson", toNdjson(deepSyntheticFixture()), `theme=${theme}`);
        // Every panel is available for this producer, so there is no reasons list to open.
        await expect(page.locator(".i3d-reasons")).toHaveCount(0);
        const results = await new AxeBuilder({ page }).withTags(TAGS).analyze();
        expect(results.violations.map((v) => ({ id: v.id, targets: v.nodes.map((n) => n.target.join(" ")) }))).toEqual([]);
        if (theme === "light") {
            await page.locator("#view-3d canvas").scrollIntoViewIfNeeded();
            await shot(page, testInfo, "3d-deep-synthetic-light");
        }
    });

    test(`axe: Ollama pool 3D tab with reasons open is clean (${theme} theme)`, async ({ page }, testInfo) => {
        await openRecording(page, "ollama-pool.ndjson", toNdjson(ollamaPoolFixture({ synthetic: true })), `theme=${theme}`);
        for (const summary of await page.locator(".i3d-reasons summary").all()) {
            await summary.click();
        }
        const results = await new AxeBuilder({ page }).withTags(TAGS).analyze();
        expect(results.violations.map((v) => ({ id: v.id, targets: v.nodes.map((n) => n.target.join(" ")) }))).toEqual([]);
        if (theme === "light") {
            await page.getByRole("tab", { name: "Overview", exact: true }).click();
            await shot(page, testInfo, "overview-light-ollama-pool");
        }
    });
}

/**
 * Token alternatives. The recording is SYNTHETIC (`tokenRidgeFixture`): `req-ridge-noids` (finished, text capture
 * off, 6 tokens whose candidates carry probabilities only) and `req-ridge-ids` (in flight, 40 tokens with ids and
 * text). The ids below are worked out from the same fixture the page loads.
 *
 * Two views: the pipeline view (default, and after "Reset view") is the view it was before the ridge, with the
 * bars of the newest token that has a candidates event beside Output; the "Token alternatives" button of the
 * camera row jumps to the ridge view, which draws every row of one request. Everything the ridge adds to the page
 * is in the "Token alternatives" section, behind that button, or in that view.
 */
test.describe("3D Inference: token alternatives", () => {
    const events = tokenRidgeFixture();
    const recording = toNdjson(events);
    const eventOf = (request: string, type: string, index: number) =>
        events.find((e) => e.request_id === request && e.event_type === type && e.attributes.index === index)!;
    /** Entity id and candidates event id of one token of a request. */
    const tokenOf = (request: string, index: number) => ({
        id: `tok:${eventOf(request, "inference.token.generated", index).event_id}`,
        candidates: eventOf(request, "inference.sampling.candidates", index).event_id,
    });
    const ALL = { rows: 32, newestIndex: 39, requestId: "req-ridge-ids" };
    /** Bars of the 32 newest tokens of req-ridge-ids: five each, one for the token with a single candidate. */
    const ALL_BARS = 31 * 5 + 1;
    /** Their sampled candidates that are marked: every row but the one sampled outside its candidates. */
    const ALL_SAMPLED = 31;
    const ridge = (page: Page) => page.evaluate(() => window.__observatory3d!.tokenRidge());
    const drawn = (page: Page) => page.evaluate(() => window.__observatory3d!.ridgeScene());
    const ridgeSection = (page: Page) => page.locator("#view-3d .i3d-ridge");
    const ridgeTable = (page: Page) => page.getByRole("region", { name: "Token alternatives (text alternative)" });
    const ridgeButton = (page: Page) => page.getByRole("group", { name: "Camera" }).getByRole("button", { name: "Token alternatives", exact: true });
    const legend = (page: Page) => page.getByRole("list", { name: "3D scene legend" });
    const resetButton = (page: Page) => page.getByRole("group", { name: "Camera" }).getByRole("button", { name: "Reset view" });
    const BARS_ENTRY = "Bars beside Output: top alternatives of the newest token that has a candidates event (length = probability)";
    /** Token entities listed in "Scene entities" (and drawn by the scene). */
    const tokenEntities = (page: Page) => page.evaluate(() => window.__observatory3d!.entities().filter((e) => e.kind === "token").length);
    /**
     * What the pipeline view shows of the token alternatives: the bars drawn, and where they and the bars' token
     * are on the canvas (relative to the canvas, so scrolling the page changes nothing here).
     */
    const pipelineBars = (page: Page, barsToken: string) =>
        page.evaluate((id) => {
            const hook = window.__observatory3d!;
            const scene = hook.ridgeScene()!;
            const canvas = document.querySelector<HTMLCanvasElement>("#view-3d canvas.i3d-canvas")!.getBoundingClientRect();
            const onCanvas = (point: { x: number; y: number } | null) =>
                point === null ? null : { x: Math.round((point.x - canvas.left) * 100) / 100, y: Math.round((point.y - canvas.top) * 100) / 100 };
            const box = scene.box;
            return {
                view: scene.view,
                rows: scene.rows,
                bars: scene.bars,
                sampled: scene.sampled,
                tones: scene.tones,
                corners: box === null ? null : [onCanvas({ x: box.left, y: box.top }), onCanvas({ x: box.right, y: box.bottom }), onCanvas(box.front)],
                at: onCanvas(hook.screenPoint(id)),
            };
        }, barsToken);

    /** Moves the replay cursor without moving the keyboard focus (the scrubber is not focused, unlike `scrubTo`). */
    async function stepCursor(page: Page, value: number): Promise<void> {
        await page.locator("#scrubber").evaluate((el, v) => {
            (el as HTMLInputElement).value = String(v);
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
        }, value);
    }

    async function openRidgeView(page: Page): Promise<void> {
        await ridgeButton(page).focus();
        await page.keyboard.press("Enter");
        await expect(ridgeButton(page)).toHaveAttribute("aria-pressed", "true");
        await expect.poll(async () => (await drawn(page))?.view).toBe("ridge");
    }

    /** Client rectangles of the canvas labels of a kind, as drawn. */
    async function labelRects(page: Page, kind: string): Promise<{ text: string; left: number; right: number; top: number; bottom: number }[]> {
        return page.locator(`.i3d-labels .i3d-label-${kind}`).evaluateAll((els) =>
            els.map((el) => {
                const r = el.getBoundingClientRect();
                return { text: el.textContent ?? "", left: r.left, right: r.right, top: r.top, bottom: r.bottom };
            }),
        );
    }

    /** Labels whose rectangle intersects the rectangle around the drawn bars. */
    async function labelsOnBars(page: Page, kinds: readonly string[]): Promise<string[]> {
        const box = (await drawn(page))!.box!;
        const hits: string[] = [];
        for (const kind of kinds) {
            for (const l of await labelRects(page, kind)) {
                if (l.left < box.right && box.left < l.right && l.top < box.bottom && box.top < l.bottom) {
                    hits.push(l.text);
                }
            }
        }
        return hits;
    }

    /** Screenshot of the scene only (the canvas with its labels and buttons), beside the full-page shots. */
    async function sceneShot(page: Page, testInfo: TestInfo, name: string, selector = "#view-3d .i3d-canvas-wrap"): Promise<void> {
        const dir = process.env.E2E_SHOTS_DIR ?? path.join(process.cwd(), "test-results", "shots");
        mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `${name}.png`);
        await page.locator(selector).scrollIntoViewIfNeeded();
        // Two frames, so the labels of the newest camera position are placed.
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(null)))));
        await page.locator(selector).screenshot({ path: file, animations: "disabled" });
        await testInfo.attach(name, { path: file, contentType: "image/png" });
    }

    test("default framing: only the newest token's bars are drawn; the legend and the table say what they are", async ({ page }, testInfo) => {
        await openRecording(page, "token-ridge.ndjson", recording);
        await expect(page.locator("#synthetic-badge")).toBeVisible();
        expect(await ridge(page)).toEqual(ALL);
        // Meshes, not table rows: one row of five bars, none marked, in the bar colour.
        const scene = (await drawn(page))!;
        expect({ view: scene.view, rows: scene.rows, bars: scene.bars, sampled: scene.sampled }).toEqual({ view: "pipeline", rows: 1, bars: 5, sampled: 0 });
        expect(scene.tones).toEqual([themePalette("dark").warning]);
        expect(scene.box).not.toBeNull();
        expect(await labelsOnBars(page, ["stage", "layer", "lane", "node"]), "labels over the bars").toEqual([]);
        await expect(page.locator(".i3d-labels .i3d-label-ridge")).toHaveCount(0);
        await expect(legend(page).getByRole("listitem").filter({ hasText: "Bars beside Output" })).toHaveText(BARS_ENTRY);
        await expect(legend(page)).not.toContainText("latest token");
        await expect(legend(page)).not.toContainText("Token alternatives view");
        // The default layout lists and summarises what it did before the ridge: at most two token entities, no clause.
        expect(await tokenEntities(page)).toBeLessThanOrEqual(2);
        await expect(page.locator("#i3d-summary")).not.toContainText("token alternatives");
        await expect(ridgeButton(page)).toBeVisible();
        await expect(ridgeButton(page)).toHaveAttribute("aria-pressed", "false");
        await expect(ridgeSection(page).getByRole("heading", { name: "Token alternatives" })).toBeVisible();
        await expect(ridgeSection(page).getByTestId("ridge-note")).toHaveText(
            "Request req-ridge-ids: 40 candidates events at the cursor; 32 rows shown, newest first (at most 32). The scene's Token alternatives button shows these rows close up. Select a row to read its candidates.",
        );
        const rows = ridgeTable(page).locator("tbody tr");
        await expect(rows).toHaveCount(32);
        await expect(rows.first().getByRole("button")).toHaveText("#39");
        await expect(rows.last().getByRole("button")).toHaveText("#8");
        // Token 32 was sampled outside its candidates; token 35 has a single candidate.
        await expect(rows.filter({ has: page.getByRole("button", { name: "#32", exact: true }) })).toContainText("sampled token outside the top 5");
        await expect(rows.filter({ has: page.getByRole("button", { name: "#35", exact: true }) })).toContainText("rank 1 of 1");
        await sceneShot(page, testInfo, "3d-token-ridge-pipeline-dark");
    });

    test("the Token alternatives button jumps to the ridge view: every row drawn, rows apart on screen, no label on the block", async ({ page }, testInfo) => {
        await openRecording(page, "token-ridge.ndjson", recording);
        await openRidgeView(page);
        const scene = (await drawn(page))!;
        expect({ view: scene.view, rows: scene.rows, bars: scene.bars, sampled: scene.sampled }).toEqual({
            view: "ridge",
            rows: 32,
            bars: ALL_BARS,
            sampled: ALL_SAMPLED,
        });
        // Every row is apart on screen: from the newest row back, each row's place is higher on screen (further
        // from the camera) than the one before it, and at least 4 px from it.
        const points = await page.evaluate(
            (ids) => ids.map((id) => window.__observatory3d!.screenPoint(id)),
            Array.from({ length: 32 }, (_, back) => tokenOf("req-ridge-ids", 39 - back).id),
        );
        expect(points.every((point) => point !== null)).toBe(true);
        for (let back = 1; back < points.length; back += 1) {
            const nearer = points[back - 1]!;
            const further = points[back]!;
            expect(further.y, `row ${back} back is above row ${back - 1} back`).toBeLessThan(nearer.y);
            expect(Math.hypot(nearer.x - further.x, nearer.y - further.y), `rows ${back - 1} and ${back} back`).toBeGreaterThanOrEqual(4);
        }
        // The block has room on the canvas, and no label lies on it: not a stage label, and not its own.
        expect(scene.box!.right - scene.box!.left).toBeGreaterThan(200);
        expect(scene.box!.bottom - scene.box!.top).toBeGreaterThan(200);
        expect(await labelsOnBars(page, ["stage", "layer", "lane", "node", "ridge"]), "labels over the block").toEqual([]);
        const own = page.locator(".i3d-labels .i3d-label-ridge");
        await expect(own).toHaveCount(1);
        await expect(own).toHaveText("Token alternatives · request req-ridge-ids");
        // The legend names what this view draws.
        await expect(legend(page)).toContainText(
            "Token alternatives view: one row of bars per token with a candidates event of request req-ridge-ids, the 32 newest (at most 32), the newest in front and older rows behind it, tinted toward the panel colour with age; across a row up to 5 candidates, most probable on the left; bar height = probability.",
        );
        await expect(legend(page)).toContainText("Bar with a cap and an outline: the candidate that was sampled (only where token ids are reported and it is among the 5 drawn)");
        await expect(legend(page)).toContainText("Frame around one row with a block at each end: the selected token");
        await expect(legend(page)).not.toContainText("Bars beside Output");
        await expect(legend(page)).not.toContainText("paler");
        // The note, the summary and "Scene entities" follow the view: the rows are drawn now, so they are listed.
        await expect(ridgeSection(page).getByTestId("ridge-note")).toContainText("The scene shows these rows, the newest in front.");
        await expect(ridgeSection(page).getByTestId("ridge-note")).not.toContainText("button");
        await expect(page.locator("#i3d-summary")).toContainText("; token alternatives view: 32 rows of request req-ridge-ids");
        expect(await tokenEntities(page)).toBe(32);
        await sceneShot(page, testInfo, "3d-token-ridge-view-dark");
        // A row selected from the table is marked in the scene (seen in the shot) and opens its candidates event.
        const token = tokenOf("req-ridge-ids", 30);
        await ridgeTable(page).locator(`button[data-entity="${token.id}"]`).click();
        expect(await page.evaluate(() => window.__observatory3d!.selected())).toBe(token.id);
        await expect(inspectorEventId(page)).toHaveText(token.candidates);
        await sceneShot(page, testInfo, "3d-token-ridge-view-selected-dark");
        // The view is a mode: it is kept while another row is selected, and Reset view leaves it.
        expect((await drawn(page))!.view).toBe("ridge");
        await resetButton(page).click();
        await expect(ridgeButton(page)).toHaveAttribute("aria-pressed", "false");
        await expect.poll(async () => (await drawn(page))?.rows).toBe(1);
        expect((await drawn(page))!.view).toBe("pipeline");
        await expect(page.locator(".i3d-labels .i3d-label-ridge")).toHaveCount(0);
        // Back in the default layout: its legend entry, its summary and its entity rows.
        await expect(legend(page).getByRole("listitem").filter({ hasText: "Bars beside Output" })).toHaveText(BARS_ENTRY);
        await expect(legend(page)).not.toContainText("Token alternatives view");
        await expect(page.locator("#i3d-summary")).not.toContainText("token alternatives");
        expect(await tokenEntities(page)).toBeLessThanOrEqual(2);
        // Pressing the button again while pressed also leaves it.
        await openRidgeView(page);
        await ridgeButton(page).click();
        await expect(ridgeButton(page)).toHaveAttribute("aria-pressed", "false");
        await expect.poll(async () => (await drawn(page))?.view).toBe("pipeline");
    });

    test("clicking the newest token's bars selects it and opens its candidates event; a click on a row of the ridge view selects a row", async ({ page }) => {
        await openRecording(page, "token-ridge.ndjson", recording);
        const newest = tokenOf("req-ridge-ids", 39);
        const canvas = page.locator("#view-3d canvas");
        await canvas.scrollIntoViewIfNeeded();
        expect(await page.evaluate((id) => window.__observatory3d!.screenPoint(id), newest.id), "the newest token has a place in the scene").not.toBeNull();
        const point = (await drawn(page))!.box!.front;
        await page.mouse.click(point.x, point.y);
        await expect.poll(() => page.evaluate(() => window.__observatory3d!.selected())).toBe(newest.id);
        await expect(inspectorEventId(page)).toHaveText(newest.candidates);
        await expect(page.locator(".i3d-selection")).toContainText("Selected token #39");
        // An older token has no place in the pipeline view.
        expect(await page.evaluate((id) => window.__observatory3d!.screenPoint(id), tokenOf("req-ridge-ids", 20).id)).toBeNull();
        // In the ridge view a click on the newest row's first bar selects that row, with another one selected before.
        await ridgeTable(page).locator(`button[data-entity="${tokenOf("req-ridge-ids", 20).id}"]`).click();
        await openRidgeView(page);
        expect(await page.evaluate((id) => window.__observatory3d!.screenPoint(id), tokenOf("req-ridge-ids", 20).id)).not.toBeNull();
        await canvas.scrollIntoViewIfNeeded();
        const front = (await drawn(page))!.box!.front;
        await page.mouse.click(front.x, front.y);
        await expect.poll(() => page.evaluate(() => window.__observatory3d!.selected())).toBe(newest.id);
        await expect(inspectorEventId(page)).toHaveText(newest.candidates);
    });

    test("a row of the table selects its token, opens its candidates event and names the candidates", async ({ page }) => {
        await openRecording(page, "token-ridge.ndjson", recording);
        const token = tokenOf("req-ridge-ids", 20);
        const button = ridgeTable(page).locator(`button[data-entity="${token.id}"]`);
        await expect(button).toHaveText("#20");
        await button.focus();
        await page.keyboard.press("Enter");
        await expect(button).toHaveAttribute("aria-pressed", "true");
        expect(await page.evaluate(() => window.__observatory3d!.selected())).toBe(token.id);
        await expect(inspectorEventId(page)).toHaveText(token.candidates);
        await expect(page.locator("#inspector")).toContainText("inference.sampling.candidates");
        // Text capture is on for this request: the readout names the candidates by their text.
        const readout = page.locator(".i3d-selection");
        await expect(readout).toContainText(/Selected token #20 · req-ridge-ids · p 0\.\d{3} · post-sampling/);
        await expect(readout).toContainText(/5 alternatives: "[a-z]+" 0\.\d{3}, /);
        await expect(readout).toContainText(/rank \d of 5/);
        // Still the same request's ridge, and the scrolling region is the element it was.
        expect(await ridge(page)).toEqual(ALL);
        const region = ridgeTable(page);
        const next = ridgeTable(page).locator(`button[data-entity="${tokenOf("req-ridge-ids", 12).id}"]`);
        await next.scrollIntoViewIfNeeded();
        const scrolled = await region.evaluate((el) => {
            (el as HTMLElement).dataset.kept = "yes";
            return el.scrollTop;
        });
        expect(scrolled, "the table scrolls inside its region").toBeGreaterThan(0);
        await next.click();
        await expect(next).toHaveAttribute("aria-pressed", "true");
        expect(await region.evaluate((el) => [(el as HTMLElement).dataset.kept, el.scrollTop])).toEqual(["yes", scrolled]);
        // The clicked button keeps the keyboard focus although the rows were replaced, also when the cursor moves.
        await expect(next).toBeFocused();
        await stepCursor(page, 950);
        await expect.poll(async () => (await ridge(page)).newestIndex).toBeLessThan(39);
        expect((await ridge(page)).newestIndex).toBeGreaterThanOrEqual(12);
        await expect(next).toBeFocused();
        await expect(next).toHaveAttribute("aria-pressed", "true");
    });

    test("the Token alternatives button hiding while it has the focus hands the focus to Reset view", async ({ page }) => {
        await openRecording(page, "token-ridge.ndjson", recording);
        await openRidgeView(page);
        await expect(ridgeButton(page)).toBeFocused();
        // Before the first candidates event there is nothing to show: the button goes, the focus stays in the camera row.
        await stepCursor(page, 0);
        await expect(ridgeButton(page)).toBeHidden();
        await expect(resetButton(page)).toBeFocused();
        // The wish is kept: the view returns with the rows, and the focus is left where it is.
        await stepCursor(page, 1000);
        await expect(ridgeButton(page)).toHaveAttribute("aria-pressed", "true");
        await expect.poll(async () => (await drawn(page))?.view).toBe("ridge");
        await expect(resetButton(page)).toBeFocused();
    });

    test("a request without token ids: no bar is marked and the text says identities are not captured", async ({ page }, testInfo) => {
        await openRecording(page, "token-ridge.ndjson", recording);
        const entities = page.getByRole("region", { name: "Scene entities (text alternative)" });
        // Selecting a request in the pipeline view changes the rows of the Token alternatives section and nothing of
        // the scene's bars beside Output: the same bars, of the same token, in the same place.
        const barsToken = tokenOf("req-ridge-ids", 39).id;
        const before = await pipelineBars(page, barsToken);
        expect(before.at).not.toBeNull();
        expect({ view: before.view, rows: before.rows, bars: before.bars }).toEqual({ view: "pipeline", rows: 1, bars: 5 });
        await entities.getByRole("button", { name: "req-ridge-noids", exact: true }).click();
        await expect.poll(() => ridge(page)).toEqual({ rows: 6, newestIndex: 5, requestId: "req-ridge-noids" });
        // Past the scene's update interval, so a redraw would have happened by now.
        await page.waitForTimeout(300);
        expect(await pipelineBars(page, barsToken)).toEqual(before);
        await expect(legend(page).getByRole("listitem").filter({ hasText: "Bars beside Output" })).toHaveText(BARS_ENTRY);
        await expect(page.locator("#i3d-summary")).not.toContainText("token alternatives");
        expect(await tokenEntities(page)).toBeLessThanOrEqual(2);
        const rows = ridgeTable(page).locator("tbody tr");
        await expect(rows).toHaveCount(6);
        for (const row of await rows.all()) {
            await expect(row).toContainText("not captured");
            await expect(row).toContainText("token identities are not captured (text capture is off)");
        }
        await expect(ridgeSection(page)).not.toContainText("outside the top");
        await expect(ridgeSection(page).getByTestId("ridge-note")).toHaveText(
            "Request req-ridge-noids: 6 candidates events at the cursor; 6 rows shown, newest first (at most 32). The scene's Token alternatives button shows these rows close up. Candidates are labelled by rank (#1 is the most probable). Select a row to read its candidates.",
        );
        await openRidgeView(page);
        await expect(ridgeSection(page).getByTestId("ridge-note")).toContainText("Candidates are labelled by rank (#1 is the most probable). No bar is marked as sampled.");
        const scene = (await drawn(page))!;
        expect({ view: scene.view, rows: scene.rows, bars: scene.bars, sampled: scene.sampled }).toEqual({ view: "ridge", rows: 6, bars: 30, sampled: 0 });
        await expect(page.locator(".i3d-labels .i3d-label-ridge")).toHaveText("Token alternatives · request req-ridge-noids");
        await expect(legend(page)).toContainText("Token alternatives view: one row of bars per token with a candidates event of request req-ridge-noids, the 6 newest (at most 32)");
        await expect(legend(page)).not.toContainText("cap and an outline");
        await sceneShot(page, testInfo, "3d-token-ridge-view-noids-dark");
        // A token of that request: the readout labels its candidates by rank.
        await rows.first().getByRole("button").click();
        await expect(page.locator(".i3d-selection")).toContainText("5 alternatives: #1 0.");
        await expect(page.locator(".i3d-selection")).toContainText("token identities are not captured (text capture is off)");
        expect((await ridge(page)).requestId).toBe("req-ridge-noids");
        // Clearing the selection returns to the request in flight; the chosen view is kept.
        await page.keyboard.press("Escape");
        await expect.poll(() => ridge(page)).toEqual(ALL);
        await expect.poll(async () => (await drawn(page))?.rows).toBe(32);
        expect((await drawn(page))!.view).toBe("ridge");
        await expect(legend(page)).toContainText("Bar with a cap and an outline: the candidate that was sampled");
    });

    test("the ridge follows the replay cursor, a selected row returns with it, and a selected request keeps its ridge", async ({ page }) => {
        await openRecording(page, "token-ridge.ndjson", recording);
        const token = tokenOf("req-ridge-ids", 30);
        await ridgeTable(page).locator(`button[data-entity="${token.id}"]`).click();
        expect(await page.evaluate(() => window.__observatory3d!.selected())).toBe(token.id);
        await openRidgeView(page);
        await scrubTo(page, 0);
        await expect.poll(() => ridge(page)).toEqual({ rows: 0, newestIndex: null, requestId: null });
        await expect(ridgeSection(page)).toBeHidden();
        await expect(ridgeButton(page)).toBeHidden();
        await expect.poll(async () => (await drawn(page))?.view).toBe("pipeline");
        await expect(page.locator(".i3d-selection")).toContainText("does not exist at the replay cursor");
        expect(await page.evaluate(() => window.__observatory3d!.selected())).toBe(token.id);
        // The recording spans 323 ms. At 30% only the finished request has candidates: with none in flight it is shown.
        await scrubTo(page, 300);
        await expect.poll(() => ridge(page)).toEqual({ rows: 6, newestIndex: 5, requestId: "req-ridge-noids" });
        await expect.poll(async () => (await drawn(page))?.rows).toBe(6);
        await expect(page.locator(".i3d-labels .i3d-label-ridge")).toHaveText("Token alternatives · request req-ridge-noids");
        // At 80% the request in flight has 18 tokens with candidates; the selected token is not among them yet.
        await scrubTo(page, 800);
        await expect.poll(() => ridge(page)).toEqual({ rows: 18, newestIndex: 17, requestId: "req-ridge-ids" });
        await expect.poll(async () => (await drawn(page))?.rows).toBe(18);
        // The label on the canvas names the request that the note and the legend name at this cursor.
        await expect(ridgeSection(page).getByTestId("ridge-note")).toContainText("Request req-ridge-ids: 18 candidates events at the cursor");
        await expect(legend(page)).toContainText("candidates event of request req-ridge-ids");
        await expect(page.locator(".i3d-labels .i3d-label-ridge")).toHaveText("Token alternatives · request req-ridge-ids");
        expect((await drawn(page))!.view, "the chosen view returns with the ridge").toBe("ridge");
        await scrubTo(page, 1000);
        await expect.poll(() => ridge(page)).toEqual(ALL);
        await expect(ridgeTable(page).locator(`button[data-entity="${token.id}"]`)).toHaveAttribute("aria-pressed", "true");
        await expect(page.locator(".i3d-selection")).toContainText("Selected token #30");
        await expect(ridgeButton(page)).toHaveAttribute("aria-pressed", "true");

        // A selected request that is not the default: its ridge goes with the cursor and returns with it.
        const entities = page.getByRole("region", { name: "Scene entities (text alternative)" });
        await entities.getByRole("button", { name: "req-ridge-noids", exact: true }).click();
        await expect.poll(() => ridge(page)).toEqual({ rows: 6, newestIndex: 5, requestId: "req-ridge-noids" });
        await scrubTo(page, 0);
        await expect.poll(() => ridge(page)).toEqual({ rows: 0, newestIndex: null, requestId: null });
        await scrubTo(page, 1000);
        await expect.poll(() => ridge(page)).toEqual({ rows: 6, newestIndex: 5, requestId: "req-ridge-noids" });
        await expect.poll(async () => (await drawn(page))?.rows).toBe(6);
    });

    test("no candidates events: no bars, no button, no table, and nothing throws", async ({ page }) => {
        await openRecording(page, "ollama-pool.ndjson", toNdjson(ollamaPoolFixture({ synthetic: true })));
        expect(await ridge(page)).toEqual({ rows: 0, newestIndex: null, requestId: null });
        const scene = (await drawn(page))!;
        expect({ view: scene.view, rows: scene.rows, bars: scene.bars, box: scene.box }).toEqual({ view: "pipeline", rows: 0, bars: 0, box: null });
        await expect(ridgeSection(page)).toBeHidden();
        await expect(ridgeButton(page)).toBeHidden();
        await expect(legend(page)).not.toContainText("Bars beside Output");
        await expect(legend(page)).not.toContainText("Token alternatives view");
        // The reason stays where it was: the Top alternatives block of the token panel and the Capabilities row.
        await expect(page.locator('.i3d-caps-row[data-producer="sonder-inference@workstation"] .i3d-chip[data-panel="alternatives"]')).toHaveAttribute(
            "data-status",
            "unavailable",
        );
    });

    test("a single token with candidates: the bars as before, and no Token alternatives button", async ({ page }) => {
        await openRecording(page, "deep-synthetic-1.ndjson", toNdjson(deepSyntheticFixture(8, 1)));
        expect((await ridge(page)).rows).toBe(1);
        const scene = (await drawn(page))!;
        expect({ view: scene.view, rows: scene.rows, bars: scene.bars }).toEqual({ view: "pipeline", rows: 1, bars: 5 });
        await expect(ridgeButton(page)).toBeHidden();
    });

    test("without WebGL 2 the Token alternatives table and the legend carry the tokens", async ({ page }) => {
        await page.addInitScript(() => {
            const original = HTMLCanvasElement.prototype.getContext;
            HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...args: unknown[]) {
                if (type === "webgl2" || type === "webgl") {
                    return null;
                }
                return (original as (...a: unknown[]) => RenderingContext | null).call(this, type, ...args);
            } as typeof HTMLCanvasElement.prototype.getContext;
        });
        await openRecording(page, "token-ridge.ndjson", recording);
        expect(await page.evaluate(() => window.__observatory3d!.webgl)).toBe(false);
        await expect(page.locator("#view-3d canvas")).toBeHidden();
        expect(await ridge(page)).toEqual(ALL);
        expect(await drawn(page)).toBeNull();
        await expect(ridgeButton(page)).toBeHidden();
        await expect(ridgeTable(page).locator("tbody tr")).toHaveCount(32);
        // No scene: the note says what the table holds and nothing about a scene, a bar or a button.
        await expect(ridgeSection(page).getByTestId("ridge-note")).toHaveText(
            "Request req-ridge-ids: 40 candidates events at the cursor; 32 rows shown, newest first (at most 32). Select a row to read its candidates.",
        );
        await expect(legend(page)).not.toContainText("Token alternatives view");
        await expect(page.locator("#i3d-summary")).not.toContainText("token alternatives");
        const token = tokenOf("req-ridge-ids", 39);
        await ridgeTable(page).locator(`button[data-entity="${token.id}"]`).click();
        await expect(inspectorEventId(page)).toHaveText(token.candidates);
    });

    test("a lost WebGL context leaves the Token alternatives table in place", async ({ page }) => {
        await openRecording(page, "token-ridge.ndjson", recording);
        await page.evaluate(() => {
            const canvas = document.querySelector<HTMLCanvasElement>("#view-3d canvas.i3d-canvas")!;
            canvas.getContext("webgl2")!.getExtension("WEBGL_lose_context")!.loseContext();
        });
        await expect(page.locator(".i3d-fallback-table")).toBeVisible();
        await expect(ridgeTable(page).locator("tbody tr")).toHaveCount(32);
        expect(await ridge(page)).toEqual(ALL);
        // The canvas is hidden: no button to a view of it, and the note does not speak of a scene.
        await expect(ridgeButton(page)).toBeHidden();
        await expect(ridgeSection(page).getByTestId("ridge-note")).toHaveText(
            "Request req-ridge-ids: 40 candidates events at the cursor; 32 rows shown, newest first (at most 32). Select a row to read its candidates.",
        );
    });

    test("losing the WebGL context in the ridge view takes the button and the view's legend entry away, and both return with the context", async ({ page }) => {
        await openRecording(page, "token-ridge.ndjson", recording);
        await openRidgeView(page);
        await expect(legend(page)).toContainText("Token alternatives view");
        await page.evaluate(() => {
            const canvas = document.querySelector<HTMLCanvasElement>("#view-3d canvas.i3d-canvas")!;
            const lose = canvas.getContext("webgl2")!.getExtension("WEBGL_lose_context")!;
            (window as unknown as { __loseContext: WEBGL_lose_context }).__loseContext = lose;
            lose.loseContext();
        });
        await expect(page.locator(".i3d-fallback-table")).toBeVisible();
        await expect(page.locator("#view-3d canvas.i3d-canvas")).toBeHidden();
        await expect(ridgeButton(page)).toBeHidden();
        await expect(legend(page)).not.toContainText("Token alternatives view");
        await expect(legend(page)).not.toContainText("cap and an outline");
        await expect(page.locator("#i3d-summary")).not.toContainText("token alternatives");
        await expect(ridgeSection(page).getByTestId("ridge-note")).not.toContainText(/scene|button|\bbars?\b|in front/i);
        await expect(ridgeTable(page).locator("tbody tr")).toHaveCount(32);
        // The focus was on the button when it went: it is on Reset view now.
        await expect(resetButton(page)).toBeFocused();
        await page.evaluate(() => (window as unknown as { __loseContext: WEBGL_lose_context }).__loseContext.restoreContext());
        await expect(page.locator("#view-3d canvas.i3d-canvas")).toBeVisible();
        await expect(ridgeButton(page)).toBeVisible();
        await expect(ridgeButton(page)).toHaveAttribute("aria-pressed", "true");
        await expect(legend(page)).toContainText("Token alternatives view");
        await expect(ridgeSection(page).getByTestId("ridge-note")).toContainText("The scene shows these rows, the newest in front.");
        await expect.poll(async () => (await drawn(page))?.view).toBe("ridge");
        await expect.poll(async () => (await drawn(page))?.rows).toBe(32);
    });

    test("1024x768: the ridge view keeps its rows apart and its labels off the block; the table stays inside the tab", async ({ page }, testInfo) => {
        await page.setViewportSize({ width: 1024, height: 768 });
        await openRecording(page, "token-ridge.ndjson", recording);
        const box = async (selector: string) => (await page.locator(selector).boundingBox())!;
        const tab = await box("#view-3d .i3d");
        const section = await box("#view-3d .i3d-ridge");
        const canvasWrap = await box("#view-3d .i3d-canvas-wrap");
        const legendBox = await box("#view-3d .i3d-legend");
        expect(section.x).toBeGreaterThanOrEqual(tab.x - 0.5);
        expect(section.x + section.width).toBeLessThanOrEqual(tab.x + tab.width + 0.5);
        expect(legendBox.y).toBeGreaterThanOrEqual(canvasWrap.y + canvasWrap.height - 0.5);
        expect(section.y).toBeGreaterThanOrEqual(legendBox.y + legendBox.height - 0.5);
        const wrap = await box("#view-3d .i3d-ridge .i3d-table-wrap");
        expect(wrap.x + wrap.width).toBeLessThanOrEqual(section.x + section.width + 0.5);
        // The camera row with its extra button stays inside the canvas.
        const camera = await box("#view-3d .i3d-camera");
        expect(camera.x).toBeGreaterThanOrEqual(canvasWrap.x);
        expect(camera.x + camera.width).toBeLessThanOrEqual(canvasWrap.x + canvasWrap.width + 0.5);
        expect(await labelsOnBars(page, ["stage", "layer", "lane", "node"]), "labels over the bars (pipeline view)").toEqual([]);
        await sceneShot(page, testInfo, "3d-token-ridge-pipeline-1024");

        await openRidgeView(page);
        const points = await page.evaluate(
            (ids) => ids.map((id) => window.__observatory3d!.screenPoint(id)),
            Array.from({ length: 32 }, (_, back) => tokenOf("req-ridge-ids", 39 - back).id),
        );
        for (let back = 1; back < points.length; back += 1) {
            const nearer = points[back - 1]!;
            const further = points[back]!;
            expect(further.y, `row ${back} back is above row ${back - 1} back`).toBeLessThan(nearer.y);
            expect(Math.hypot(nearer.x - further.x, nearer.y - further.y), `rows ${back - 1} and ${back} back`).toBeGreaterThanOrEqual(4);
        }
        expect(await labelsOnBars(page, ["stage", "layer", "lane", "node", "ridge"]), "labels over the block").toEqual([]);
        // The block is not under the camera buttons.
        const bars = (await drawn(page))!.box!;
        const cameraNow = await box("#view-3d .i3d-camera");
        const underButtons = bars.left < cameraNow.x + cameraNow.width && cameraNow.x < bars.right && bars.top < cameraNow.y + cameraNow.height && cameraNow.y < bars.bottom;
        expect(underButtons, "the block lies under the camera buttons").toBe(false);
        await ridgeTable(page).locator(`button[data-entity="${tokenOf("req-ridge-ids", 30).id}"]`).click();
        await sceneShot(page, testInfo, "3d-token-ridge-view-1024");
    });

    for (const theme of ["dark", "light"] as const) {
        test(`the ridge view is axe-clean and its rows use the ${theme} theme's colours`, async ({ page }, testInfo) => {
            await openRecording(page, "token-ridge.ndjson", recording, `theme=${theme}`);
            await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
            const palette = themePalette(theme);
            expect(await scenePalette(page), `scene palette with theme=${theme}`).toEqual(palette);
            expect((await drawn(page))!.tones, "the newest token's bars are the theme's bar colour").toEqual([palette.warning]);
            await openRidgeView(page);
            // The ridge's own colours: the newest row is the bar colour, older rows are mixed toward the surface.
            const tones = (await drawn(page))!.tones;
            expect(tones).toEqual(Array.from({ length: 32 }, (_, r) => ridgeRowTone(palette.warning, palette.surface, 31 - r)));
            expect(tones.at(-1)).toBe(palette.warning);
            expect(tones[0]).not.toBe(palette.warning);
            await expect(ridgeTable(page).locator("tbody tr")).toHaveCount(32);
            await ridgeTable(page).locator(`button[data-entity="${tokenOf("req-ridge-ids", 30).id}"]`).click();
            const results = await new AxeBuilder({ page }).withTags(TAGS).analyze();
            expect(results.violations.map((v) => ({ id: v.id, targets: v.nodes.map((n) => n.target.join(" ")) }))).toEqual([]);
            await sceneShot(page, testInfo, `3d-token-ridge-view-selected-${theme}`);
            await sceneShot(page, testInfo, `3d-token-ridge-legend-${theme}`, "#view-3d .i3d-legend");
            if (theme === "light") {
                await shot(page, testInfo, "3d-token-ridge-light");
            } else {
                await shot(page, testInfo, "3d-token-ridge-dark");
            }
        });
    }
});
