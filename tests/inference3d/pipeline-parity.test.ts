/**
 * The pipeline (default) view of the 3D Inference tab is the view it was
 * before the token alternatives ridge: its bars beside Output, its legend,
 * its canvas summary and its "Scene entities" rows follow the pipeline's own
 * rule and read nothing of the ridge.
 *
 * The oracles below are copies of that rule as it stands at ref f994bf7
 * (the base of the ridge change), which cannot be imported from another ref:
 * - bars: src/inference3d/scene.ts lines 923-935 (`latest`, five bars);
 * - legend: src/inference3d/panelViews.ts `renderLegend` (the item list and
 *   the bars entry's condition, line 386);
 * - summary: src/inference3d/panelViews.ts `renderPipelineSummary`;
 * - token rows: src/inference3d/panelEntities.ts `buildEntityRows`
 *   (`selectableTokens`).
 * Two things differ from that ref on purpose, and only these:
 * - D1: the selection readout of a token that is a shown ridge row also
 *   names its candidates and rank (tested at the end);
 * - D2: the text of the legend's bars entry (`BARS_ENTRY`); its condition is
 *   unchanged.
 *
 * Every pipeline-path function is also run on a model whose ridge fields
 * throw when read, so a read of ridge state fails the test whatever it would
 * have produced.
 *
 * Node environment: the scene runs on the canvas, renderer and rAF stand-ins
 * of tests/inference3d/scene-churn.test.ts, the DOM renderers on a small fake
 * DOM.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Vector2, type Mesh, type MeshStandardMaterial, type Object3D, type PerspectiveCamera, type WebGLRenderer } from "three";
import { derivePipeline, MAX_TOKENS } from "../../src/inference3d/derive";
import { deepSyntheticFixture, ollamaPoolFixture, tokenRidgeFixture } from "../../src/inference3d/fixtures";
import type { PipelineModel, TokenCandidates, TokenRidgeRow } from "../../src/inference3d/model";
import { buildEntityRows, buildRidgeEntityRows, renderFallbackTable, renderSelectionPanel, ridgeReadoutRow } from "../../src/inference3d/panelEntities";
import { renderLegend, renderPipelineSummary } from "../../src/inference3d/panelViews";
import { InferenceScene, layoutScene, PLANE_DEPTH, type RidgeViewInput, type ScenePalette } from "../../src/inference3d/scene";
import { chooseTokenRidge, ridgeCandidatesText, ridgeWords, ridgeWordsInput, sampledRankText, tokenRidgeRowId, tokenRidgeRows } from "../../src/inference3d/tokenRidge";
import { SCHEMA_ID, type ObservatoryEvent } from "../../src/protocol/events";

// ------------------------------------------------------------- the oracles

/** D2: the one legend string that differs from ref f994bf7 (there: "top alternatives of the latest token"). */
const BARS_ENTRY = "Bars beside Output: top alternatives of the newest token that has a candidates event (length = probability)";

/** scene.ts@f994bf7:924: the token whose bars stand beside Output. */
function oracleLatest(model: PipelineModel): TokenCandidates | null {
    return [...model.tokens].reverse().find((t) => t.alternatives && t.alternatives.length > 0) ?? null;
}

interface BarSpec {
    entityId: string;
    scale: number[];
    position: number[];
    pickPriority: number;
}

/** scene.ts@f994bf7:925-933: the bars of that token (five at most), their place, size and pick target. */
function oracleBars(model: PipelineModel): BarSpec[] {
    const latest = oracleLatest(model);
    if (!latest?.alternatives) {
        return [];
    }
    const layout = layoutScene(model);
    const halfH = Math.max(4.5, layout.height + 1.2) / 2;
    const outputX = layout.stageX.output!;
    return latest.alternatives.slice(0, 5).map((a, i) => {
        const len = Math.max(0.05, a.probability * 3);
        return {
            entityId: latest.id,
            scale: [len, 0.28, 0.28],
            position: [outputX + 1.2 + len / 2, halfH - 0.6 - i * 0.45, PLANE_DEPTH / 2 - 0.6],
            pickPriority: 2,
        };
    });
}

/** panelViews.ts@f994bf7 `renderLegend`: the item texts in order, with the bars entry's text replaced by D2. */
function oracleLegend(model: PipelineModel): string[] {
    const items: (string | null)[] = [
        `Depth, left to right: ${model.stages.map((s) => s.label).join(" → ")}`,
        "Row: one model on one node; bands group nodes",
        "Sphere: an inference request in flight",
        "Sphere: a Runtime turn in flight; line to the inference request it caused",
        "Completed request",
        "Failed request",
        "Cancelled request",
        "Sphere size: backend-reported tokens (completion, else prompt; smallest when not reported)",
        "Small point: a sampled output event; size = bytes; drifts to Output and fades over 8 s",
        "Plane outline pulse: stage event rate over the last 5 s (steady when idle or with reduced motion)",
        "Opacity: age since the request finished (fades over 60 s)",
        "Box: logical KV pool per producer; fill = blocks in use / total (amber high, red critical)",
        model.hasLayers ? "Thin planes L0…Ln: backend.layer.* events; brightness = activation RMS when reported" : null,
        model.operators.length > 0 ? "Cube above a layer: backend.operator.* (purple attention, cyan MLP, grey other)" : null,
        model.tokens.some((t) => t.alternatives) ? BARS_ENTRY : null,
        "Outline cube: the selected entity",
    ];
    return items.filter((x): x is string => x !== null);
}

/**
 * panelViews.ts@f994bf7 `renderPipelineSummary`: the summary text, with the two later wording changes for finished
 * requests that are left out (no "older"; the closing sentence no longer says the table lists every entity).
 */
function oracleSummary(model: PipelineModel): string {
    const active = model.requests.filter((r) => r.state === "active").length;
    return (
        `${model.lanes.length} lane(s) on ${model.nodes.length} node(s); ${active} request(s) in flight, ` +
        model.stages.map((s) => `${s.label} ${s.requests}`).join(", ") +
        `; ${model.chunks.length} recent output event(s); ${model.kvPools.length} KV pool(s)` +
        (model.hasLayers ? `; ${model.layers.length} layer plane(s)` : "; layer internals not reported") +
        (model.omittedFinished > 0
            ? `; ${model.omittedFinished} finished request(s) not drawn. Some entities are left out to keep the view responsive; the table below lists only the ones that are drawn.`
            : ". The table below lists every entity.")
    );
}

/** panelEntities.ts@f994bf7 `buildEntityRows`: the token rows (the latest token, and the latest with alternatives) and their measures. */
function oracleTokenRows(model: PipelineModel): { id: string; measures: string }[] {
    const latest = model.tokens.at(-1);
    const latestWithAlts = [...model.tokens].reverse().find((t) => t.alternatives && t.alternatives.length > 0);
    const selectable = latest ? (latestWithAlts && latestWithAlts.id !== latest.id ? [latest, latestWithAlts] : [latest]) : [];
    return selectable.map((tok) => ({ id: tok.id, measures: tok.alternatives ? `${tok.alternatives.length} alternatives` : "no alternatives" }));
}

// ------------------------------------------------------- guarded models

const RIDGE_FIELDS = ["tokenRidge", "tokenRidgeKey", "tokenRidgeSources", "tokenRidgeFacts"] as const;

/** The same model, with every ridge field throwing when it is read. */
function guarded(model: PipelineModel): PipelineModel {
    const copy = { ...model };
    for (const field of RIDGE_FIELDS) {
        Object.defineProperty(copy, field, {
            enumerable: true,
            get(): never {
                throw new Error(`the pipeline view read ${field}`);
            },
        });
    }
    return copy;
}

// ------------------------------------------------------------- fake DOM

class FakeNode {
    private text = "";
    get textContent(): string {
        return this.text;
    }
    set textContent(value: string) {
        this.text = value;
    }
}

class FakeText extends FakeNode {
    constructor(data: string) {
        super();
        this.textContent = data;
    }
}

class FakeElement extends FakeNode {
    readonly tagName: string;
    readonly childNodes: FakeNode[] = [];
    readonly attrs = new Map<string, string>();
    className = "";

    constructor(tagName: string) {
        super();
        this.tagName = tagName.toUpperCase();
    }

    override get textContent(): string {
        return this.childNodes.length === 0 ? super.textContent : this.childNodes.map((c) => c.textContent).join("");
    }

    override set textContent(value: string) {
        this.childNodes.length = 0;
        super.textContent = value;
    }

    setAttribute(name: string, value: string): void {
        this.attrs.set(name, String(value));
    }

    /** The evidence buttons of the selection readout take a listener; nothing here clicks them. */
    addEventListener(): void {}

    append(...items: (FakeNode | string)[]): void {
        for (const item of items) {
            this.childNodes.push(typeof item === "string" ? new FakeText(item) : item);
        }
    }

    replaceChildren(...items: (FakeNode | string)[]): void {
        this.childNodes.length = 0;
        this.append(...items);
    }
}

/** A rendered tree as nested [tag, class, text or children]: enough to tell two renders apart. */
function outline(node: FakeNode): unknown {
    if (!(node instanceof FakeElement)) {
        return node.textContent;
    }
    return [node.tagName, node.className, node.childNodes.length === 0 ? node.textContent : node.childNodes.map(outline)];
}

function legendItems(model: PipelineModel): string[] {
    const root = new FakeElement("ul");
    renderLegend(root as unknown as HTMLElement, model);
    return root.childNodes.map((li) => li.textContent);
}

function summaryOf(model: PipelineModel): { text: string; label: string | undefined } {
    const summary = new FakeElement("p");
    const canvas = new FakeElement("canvas");
    renderPipelineSummary(summary as unknown as HTMLElement, canvas as unknown as HTMLCanvasElement, model);
    return { text: summary.textContent, label: canvas.attrs.get("aria-label") };
}

// ------------------------------------------------------------- the scene

class FakeCanvas {
    clientWidth = 800;
    clientHeight = 600;
    style: Record<string, string> = {};
    ownerDocument = { addEventListener: (): void => undefined, removeEventListener: (): void => undefined };
    addEventListener(): void {}
    removeEventListener(): void {}
    getBoundingClientRect() {
        return { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 };
    }
    setPointerCapture(): void {}
    releasePointerCapture(): void {}
}

function fakeRenderer(canvas: FakeCanvas) {
    const size = new Vector2(0, 0);
    return {
        domElement: canvas,
        capabilities: { isWebGL2: true },
        info: { render: { calls: 0, triangles: 0, frame: 0 }, memory: { geometries: 0, textures: 0 } },
        setPixelRatio: vi.fn(),
        setSize: vi.fn((w: number, h: number) => size.set(w, h)),
        getSize: (v: Vector2) => v.copy(size),
        render: vi.fn(),
        dispose: vi.fn(),
        forceContextLoss: vi.fn(),
    };
}

const PALETTE: ScenePalette = {
    text: "#ffffff",
    muted: "#888888",
    border: "#333333",
    surface: "#111111",
    primary: "#3B82F6",
    cyan: "#22D3EE",
    purple: "#A855F7",
    success: "#10B981",
    warning: "#F59E0B",
    error: "#EF4444",
    selected: "#FFFFFF",
};

interface Harness {
    scene: InferenceScene;
    root: Object3D;
    camera: PerspectiveCamera;
}

function makeScene(): Harness {
    const scene = new InferenceScene(fakeRenderer(new FakeCanvas()) as unknown as WebGLRenderer, PALETTE, {
        reducedMotion: true,
        onPick: () => undefined,
        onFrame: () => undefined,
    });
    scene.setActive(true);
    const inner = scene as unknown as { root: Object3D; camera: PerspectiveCamera };
    return { scene, root: inner.root, camera: inner.camera };
}

/** One update, then past the scene's throttle interval so the next one is applied at once too. */
function show(h: Harness, model: PipelineModel, selected: string | null, ridge: RidgeViewInput | null = null): void {
    h.scene.update(model, selected, ridge);
    vi.advanceTimersByTime(250);
}

/** Every mesh whose pick target is a token entity: the bars beside Output, and in the ridge view the ridge's bars. */
function tokenBars(root: Object3D): BarSpec[] {
    return root.children
        .filter((o) => (o as Mesh).isMesh === true && typeof o.userData.entityId === "string" && (o.userData.entityId as string).startsWith("tok:"))
        .map((o) => ({
            entityId: o.userData.entityId as string,
            scale: o.scale.toArray(),
            position: o.position.toArray(),
            pickPriority: o.userData.pickPriority as number,
        }));
}

function expectBars(h: Harness, model: PipelineModel, what: string): void {
    const drawn = tokenBars(h.root);
    const expected = oracleBars(model);
    expect(drawn.length, what).toBe(expected.length);
    drawn.forEach((bar, i) => {
        const spec = expected[i]!;
        expect(bar.entityId, what).toBe(spec.entityId);
        expect(bar.pickPriority, what).toBe(spec.pickPriority);
        expect(bar.scale, what).toEqual(spec.scale);
        bar.position.forEach((v, axis) => expect(v, what).toBeCloseTo(spec.position[axis]!, 10));
    });
    const latest = oracleLatest(model);
    expect(h.scene.ridgeDrawn, what).toEqual({
        view: "pipeline",
        rows: latest ? 1 : 0,
        bars: expected.length,
        sampled: 0,
        tones: latest ? [PALETTE.warning] : [],
    });
    // One opaque material in the bar colour, as before.
    const materials = new Set(
        h.root.children
            .filter((o) => (o as Mesh).isMesh === true && typeof o.userData.entityId === "string" && (o.userData.entityId as string).startsWith("tok:"))
            .map((o) => (o as Mesh).material as MeshStandardMaterial),
    );
    expect(materials.size, what).toBe(expected.length > 0 ? 1 : 0);
    for (const material of materials) {
        expect(material.opacity, what).toBe(1);
        expect(material.transparent, what).toBe(false);
        expect(`#${material.color.getHexString()}`, what).toBe(PALETTE.warning.toLowerCase());
    }
}

// ------------------------------------------------------------- fixtures

const INSTANCE = "tel-parity-1";

/** Builds one producer stream's events in order (1 ms apart). */
class Recording {
    readonly events: ObservatoryEvent[] = [];

    push(type: string, attributes: Record<string, unknown> = {}, request: string | null = null): ObservatoryEvent {
        const seq = this.events.length;
        const event: ObservatoryEvent = {
            schema: SCHEMA_ID,
            event_id: `${INSTANCE}-${seq}`,
            sequence: seq,
            event_type: type,
            wall_time: new Date(Date.UTC(2026, 11, 4, 9, 0, 0) + seq).toISOString(),
            mono_ns: 5_000_000_000_000 + seq * 1_000_000,
            session_id: "sess-on",
            run_id: null,
            request_id: request,
            agent_id: null,
            task_id: null,
            model_instance_id: "model-1",
            device_id: "cpu:0",
            producer: { name: "sonder-inference", version: "0.1.0", node_id: "devbox", instance_id: INSTANCE, role: "inference", synthetic: true },
            sampling: { level: "standard", sampled: true },
            attributes,
        };
        this.events.push(event);
        return event;
    }

    start(): this {
        this.push("backend.registered", { backend: "llamacpp", capabilities: ["streaming", "logprobs"] });
        this.push("session.created", { model: "fake-model", backend: "llamacpp", text_capture: "on" });
        return this;
    }

    request(id: string): this {
        this.push("request.started", { kind: "generate", sampler: "backend" }, id);
        return this;
    }

    done(id: string): this {
        this.push("request.completed", { outcome: "completed" }, id);
        return this;
    }

    /** A sampled token without a candidates event. `index` null: the producer sends none. */
    tokenOnly(request: string | null, index: number | null): this {
        this.push("inference.token.generated", { ...(index === null ? {} : { index }), unit: "token", count: 1, probability: 0.5, token_id: 7 }, request);
        return this;
    }

    chunk(request: string | null, index: number): this {
        this.push("inference.token.generated", { index, unit: "chunk", bytes: 12 }, request);
        return this;
    }

    /** Only the candidates event of a token; `width` candidates with ids. */
    candidates(request: string | null, index: number | null, width = 3): this {
        const base = 1000 + (index ?? 0) * 10;
        this.push(
            "inference.sampling.candidates",
            {
                ...(index === null ? {} : { index }),
                sampled_token_id: base,
                candidates: Array.from({ length: width }, (_, c) => ({ token_id: base + c, probability: 0.6 / (c + 1) })),
            },
            request,
        );
        return this;
    }

    /** A sampled token and its candidates event, in the producer's order. */
    token(request: string | null, index: number | null, width = 3): this {
        return this.tokenOnly(request, index).candidates(request, index, width);
    }
}

interface Fixture {
    name: string;
    events: ObservatoryEvent[];
}

function fixtures(): Fixture[] {
    const out: Fixture[] = [];
    out.push({ name: "no candidates events (ollama pool)", events: ollamaPoolFixture() });

    const under = new Recording().start().request("r1");
    for (let i = 0; i < 6; i += 1) {
        under.token("r1", i, 2 + (i % 5));
    }
    out.push({ name: "one request under the cap", events: under.events });

    // Candidates on every 50th token: more than MAX_TOKENS token entries pass between two candidates events.
    const stride = new Recording().start().request("r1");
    for (let i = 0; i < 150; i += 1) {
        if (i % 50 === 0) {
            stride.token("r1", i);
        } else {
            stride.tokenOnly("r1", i);
        }
    }
    out.push({ name: "stride gap over 40 token entries", events: stride.events });

    // The per-request cap: candidates stop, tokens go on; the bars leave once 40 newer token entries exist.
    const cap = new Recording().start().request("r1");
    for (let i = 0; i < 10; i += 1) {
        cap.token("r1", i);
    }
    for (let i = 10; i < 70; i += 1) {
        cap.tokenOnly("r1", i);
    }
    cap.done("r1");
    out.push({ name: "one request past the candidates cap", events: cap.events });

    const interleaved = new Recording().start().request("r1").request("r2");
    for (let i = 0; i < 8; i += 1) {
        interleaved.token("r1", i, 3);
        interleaved.token("r2", i, 2);
    }
    interleaved.request("r3").tokenOnly("r3", 0);
    out.push({ name: "interleaved requests", events: interleaved.events });

    // r1 never gets a terminal event; later requests come and finish.
    const open = new Recording().start().request("r1");
    for (let i = 0; i < 4; i += 1) {
        open.token("r1", i);
    }
    for (const id of ["r2", "r3"]) {
        open.request(id);
        for (let i = 0; i < 3; i += 1) {
            open.token(id, i, 4);
        }
        open.done(id);
    }
    out.push({ name: "a request with no terminal event", events: open.events });

    const requestless = new Recording().start();
    for (let i = 0; i < 4; i += 1) {
        requestless.token(null, i);
    }
    // A second generation in the same session: the indexes start again.
    for (let i = 0; i < 3; i += 1) {
        requestless.token(null, i, 2);
    }
    out.push({ name: "a requestless stream", events: requestless.events });

    const repeated = new Recording().start().request("r1");
    for (let i = 0; i < 5; i += 1) {
        repeated.token("r1", i);
    }
    repeated.candidates("r1", 1, 5).tokenOnly("r1", 5).candidates("r1", 3, 1);
    out.push({ name: "repeated candidates events", events: repeated.events });

    // No request id, and candidates events sent again for tokens 3 and 1, and twice for the newest token.
    const requestlessRepeated = new Recording().start();
    for (let i = 0; i < 4; i += 1) {
        requestlessRepeated.token(null, i);
    }
    requestlessRepeated.candidates(null, 3, 5).candidates(null, 1, 2).tokenOnly(null, 4).candidates(null, 4, 2).candidates(null, 4, 4);
    out.push({ name: "a requestless stream with repeated candidates events", events: requestlessRepeated.events });

    // No request id and no index: nothing ties a candidates event to a token event or to another candidates event.
    const requestlessIndexless = new Recording().start();
    for (let i = 0; i < 4; i += 1) {
        requestlessIndexless.tokenOnly(null, null).candidates(null, null);
    }
    out.push({ name: "a requestless stream without token indexes", events: requestlessIndexless.events });

    const indexless = new Recording().start().request("r1");
    for (let i = 0; i < 4; i += 1) {
        indexless.candidates("r1", null).tokenOnly("r1", null);
    }
    out.push({ name: "no token indexes, candidates first", events: indexless.events });

    const chunks = new Recording().start().request("r1");
    for (let i = 0; i < 12; i += 1) {
        if (i % 3 === 0) {
            chunks.token("r1", i);
        } else {
            chunks.chunk("r1", i);
        }
    }
    out.push({ name: "token and chunk units mixed", events: chunks.events });

    out.push({ name: "deep synthetic fixture", events: deepSyntheticFixture() });
    out.push({ name: "deep synthetic fixture, one step", events: deepSyntheticFixture(2, 1) });
    out.push({ name: "token ridge fixture", events: tokenRidgeFixture() });
    return out;
}

/** Cursors of a recording: before any event matters, each quarter, just before the end, and the end. */
function cursors(events: readonly ObservatoryEvent[]): number[] {
    const picks = [0.1, 0.25, 0.5, 0.75, 0.9].map((f) => events[Math.floor((events.length - 1) * f)]!.mono_ns);
    return [...new Set([...picks, events[events.length - 2]!.mono_ns, events[events.length - 1]!.mono_ns])];
}

/** Selections to cross with: none, every request, each of the pipeline's token entities, each row of the default ridge. */
function selections(model: PipelineModel): (string | null)[] {
    return [
        null,
        ...model.requests.map((r) => r.id),
        ...oracleTokenRows(model).map((t) => t.id),
        ...model.tokenRidge.map(tokenRidgeRowId),
        "stage:decode",
    ];
}

/** The "Token alternatives" view the panel would hand to the scene for a selection; null when that ridge has one row or none. */
function ridgeFor(model: PipelineModel, selected: string | null): RidgeViewInput | null {
    const choice = chooseTokenRidge(model, selected);
    if (choice.rows.length <= 1) {
        return null;
    }
    return { rows: choice.rows, label: ridgeWords(ridgeWordsInput(model, choice, "ridge", selected, true)).sceneLabel };
}

beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("window", { devicePixelRatio: 1 });
    vi.stubGlobal("requestAnimationFrame", (cb: (t: number) => void) => setTimeout(() => cb(performance.now()), 16) as unknown as number);
    vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
    vi.stubGlobal("document", {
        createElement: (tag: string) => new FakeElement(tag),
        createTextNode: (text: string) => new FakeText(text),
        activeElement: null,
    });
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe("pipeline view parity with the view before the ridge", () => {
    const all = fixtures();

    it("the fixtures reach the states the rule must hold in", () => {
        const at = (name: string) => derivePipeline(all.find((f) => f.name === name)!.events);
        // Past the cap and past a stride gap the pipeline has no bars while the ridge still has rows.
        for (const name of ["one request past the candidates cap", "stride gap over 40 token entries"]) {
            const m = at(name);
            expect(oracleLatest(m), name).toBeNull();
            expect(m.tokenRidge.length, name).toBeGreaterThan(1);
            expect(m.tokens.length, name).toBe(MAX_TOKENS);
        }
        // Interleaved, and with a request that never ends: the pipeline's token is not the default ridge's front row.
        for (const name of ["interleaved requests", "a request with no terminal event"]) {
            const m = at(name);
            expect(oracleLatest(m)!.id, name).not.toBe(tokenRidgeRowId(m.tokenRidge.at(-1)!));
            expect(m.tokenRidge[0]!.requestId, name).toBe("r1");
        }
        expect(at("no candidates events (ollama pool)").tokenRidge).toEqual([]);
        expect(at("a requestless stream").tokenRidge[0]!.requestId).toBe("");
    });

    for (const fixture of all) {
        it(
            `${fixture.name}: bars, legend, summary and entity rows follow the pipeline's own rule at every cursor and selection`,
            () => {
                for (const nowNs of cursors(fixture.events)) {
                    const visible = fixture.events.filter((e) => e.mono_ns <= nowNs);
                    const model = derivePipeline(visible, { nowNs });
                    const blind = guarded(model);
                    const where = `${fixture.name} @ ${nowNs}`;

                    // Legend: the item list of the ref, with the bars entry present by the ref's condition.
                    expect(legendItems(blind), where).toEqual(oracleLegend(model));
                    expect(legendItems(blind).includes(BARS_ENTRY), where).toBe(model.tokens.some((t) => t.alternatives));
                    expect(legendItems(blind).join("\n"), where).not.toMatch(/latest token|Token alternatives view|has reached|of the request named/);

                    // Summary: the ref's text, with no clause about the token alternatives.
                    expect(summaryOf(blind).text, where).toBe(oracleSummary(model));
                    expect(summaryOf(blind).text, where).not.toContain("token alternatives");
                    expect(summaryOf(blind).label, where).toBe(`3D inference pipeline: ${model.stages.map((s) => s.label).join(", ")}`);

                    // "Scene entities": the same rows with the ridge unreadable, and the ref's token rows and measures.
                    const rows = buildEntityRows(blind, visible, (ns) => `${ns}`);
                    expect([...rows.values()], where).toEqual([...buildEntityRows(model, visible, (ns) => `${ns}`).values()]);
                    expect(
                        [...rows.values()].filter((r) => r.kind === "token").map((r) => ({ id: r.id, measures: r.measures })),
                        where,
                    ).toEqual(oracleTokenRows(model));

                    // Bars: the ref's bars, whatever is selected, in a scene that never showed the ridge view.
                    const fresh = makeScene();
                    show(fresh, blind, null);
                    expectBars(fresh, model, `${where}, nothing selected`);
                    const framed = fresh.camera.position.clone();
                    const barsToken = oracleLatest(model);
                    const barsAt = barsToken ? fresh.scene.screenPoint(barsToken.id) : null;
                    // The same scene after the ridge view was shown and left again ("Reset view").
                    const toured = makeScene();
                    show(toured, blind, null);
                    for (const selected of selections(model)) {
                        const what = `${where}, selected ${selected}`;
                        show(fresh, blind, selected);
                        expectBars(fresh, model, what);
                        expect(fresh.camera.position.distanceTo(framed), what).toBeLessThan(1e-9);
                        if (barsToken) {
                            expect(fresh.scene.screenPoint(barsToken.id), what).toEqual(barsAt);
                        }

                        const ridge = ridgeFor(model, selected);
                        if (ridge) {
                            show(toured, blind, selected, ridge);
                            expect(toured.scene.ridgeDrawn.view, what).toBe("ridge");
                            // The ridge view draws nothing beside Output.
                            expect(tokenBars(toured.root).every((bar) => bar.pickPriority === 1), what).toBe(true);
                            toured.scene.reset();
                            show(toured, blind, selected, null);
                            expectBars(toured, model, `${what}, after the ridge view and Reset view`);
                            expect(toured.camera.position.distanceTo(framed), what).toBeLessThan(1e-9);
                        }
                    }
                    fresh.scene.dispose();
                    toured.scene.dispose();
                }
            },
            120_000,
        );
    }

    it("D1: the readout of a selected ridge row adds the candidates and the rank to the pipeline's measures, and the listed row stays the pipeline's", () => {
        let checked = 0;
        for (const fixture of all) {
            const model = derivePipeline(fixture.events);
            const pipeline = buildEntityRows(guarded(model), fixture.events, (ns) => `${ns}`);
            const labels = new Map(model.requests.map((r) => [r.id, r.requestId]));
            for (const selected of selections(model)) {
                const choice = chooseTokenRidge(model, selected);
                const entities = buildRidgeEntityRows(choice.rows, labels);
                const row = choice.rows.find((r) => tokenRidgeRowId(r) === selected);
                const readout = selected === null ? undefined : ridgeReadoutRow(selected, pipeline, choice.rows, entities);
                if (!row) {
                    // Not a row of the shown ridge: the readout is the pipeline's alone.
                    expect(readout, `${fixture.name} ${selected}`).toBeUndefined();
                    continue;
                }
                const listed = pipeline.get(selected!);
                const detail = `${ridgeCandidatesText(row)} · ${sampledRankText(row)}`;
                if (listed) {
                    expect(readout!.measures).toBe(`${listed.measures}: ${detail}`);
                    expect({ ...readout!, measures: listed.measures }).toEqual(listed);
                    // "Scene entities" keeps the pipeline's measures for the same token.
                    expect(listed.measures).toBe(oracleTokenRows(model).find((t) => t.id === selected)!.measures);
                    checked += 1;
                } else {
                    expect(readout).toBe(entities.get(selected!));
                    expect(readout!.measures).toBe(`${row.probabilities.length} alternatives: ${detail}`);
                }
            }
        }
        expect(checked).toBeGreaterThan(3);
    });

    it("no two rows of a ridge share an entity id: every fixture, cursor, kept source and selection", () => {
        let ridges = 0;
        for (const fixture of all) {
            for (const nowNs of cursors(fixture.events)) {
                const model = derivePipeline(
                    fixture.events.filter((e) => e.mono_ns <= nowNs),
                    { nowNs },
                );
                const shown = new Set<readonly TokenRidgeRow[]>([
                    model.tokenRidge,
                    ...[...model.tokenRidgeSources.values()].map(tokenRidgeRows),
                    ...selections(model).map((selected) => chooseTokenRidge(model, selected).rows),
                ]);
                for (const rows of shown) {
                    const ids = rows.map(tokenRidgeRowId);
                    if (new Set(ids).size !== ids.length) {
                        expect.fail(`${fixture.name} @ ${nowNs}: rows share an id: ${ids.join(" ")}`);
                    }
                    // So the entity rows are one per row, and the readout's row is the entity's row.
                    expect(buildRidgeEntityRows(rows, new Map()).size).toBe(rows.length);
                    ridges += rows.length > 1 ? 1 : 0;
                }
            }
        }
        expect(ridges).toBeGreaterThan(all.length);
    });

    it("D1 as the cursor advances: a selected token keeps its readout while it is a row of the shown ridge, after the pipeline's rows stopped listing it", () => {
        const rec = new Recording().start().request("r1");
        for (let i = 0; i < 40; i += 1) {
            rec.token("r1", i);
        }
        const MISSING = "The selected entity does not exist at the replay cursor.";
        /** The cursor just after the candidates event of token `tokens - 1`, with `selected` selected. */
        const at = (tokens: number, selected: string | null) => {
            const visible = rec.events.slice(0, 3 + tokens * 2);
            const model = derivePipeline(visible, { nowNs: visible.at(-1)!.mono_ns });
            const pipeline = buildEntityRows(guarded(model), visible, (ns) => `${ns}`);
            const choice = chooseTokenRidge(model, selected);
            const entities = buildRidgeEntityRows(choice.rows, new Map(model.requests.map((r) => [r.id, r.requestId])));
            const row = choice.rows.find((r) => tokenRidgeRowId(r) === selected);
            const readout = selected === null ? undefined : ridgeReadoutRow(selected, pipeline, choice.rows, entities);
            // What the view before the ridge showed for this selection: the readout looked up in the pipeline's rows alone.
            const panel = new FakeElement("div");
            renderSelectionPanel(panel as unknown as HTMLElement, selected, pipeline, new Map(), () => undefined);
            return { model, pipeline, choice, entities, row, readout, before: panel.textContent };
        };

        // Token 2 is the newest token with a candidates event: its bars stand beside Output. Select it there.
        const selected = oracleLatest(at(3, null).model)!.id;
        const first = at(3, selected);
        expect(first.pipeline.has(selected)).toBe(true);
        expect(first.before).not.toContain(MISSING);
        expect(first.readout!.measures).toBe(`${first.pipeline.get(selected)!.measures}: ${ridgeCandidatesText(first.row!)} · ${sampledRankText(first.row!)}`);

        // The next token with a candidates event arrives. The pipeline's rows no longer list token 2, and the view
        // before the ridge said so. Here the readout stays: token 2 is still a row of the shown ridge.
        const next = at(4, selected);
        expect(oracleLatest(next.model)!.id).not.toBe(selected);
        expect(next.pipeline.has(selected)).toBe(false);
        expect(next.before).toBe(MISSING);
        expect(next.row).toBeDefined();
        expect(next.readout).toBe(next.entities.get(selected));
        expect(next.readout).toMatchObject({
            id: selected,
            kind: "token",
            measures: `${next.row!.probabilities.length} alternatives: ${ridgeCandidatesText(next.row!)} · ${sampledRankText(next.row!)}`,
        });

        // 32 newer rows later token 2 is not a shown row, and the readout is the pipeline's again: nothing.
        const late = at(40, selected);
        expect(late.choice.rows).toHaveLength(32);
        expect(late.row).toBeUndefined();
        expect(late.readout).toBeUndefined();
        expect(late.pipeline.has(selected)).toBe(false);
        expect(late.before).toBe(MISSING);
    });

    it("the 2D fallback table is the pipeline's alone: it renders the same on a model whose ridge fields throw", () => {
        let lanes = 0;
        for (const fixture of all) {
            const model = derivePipeline(fixture.events);
            const blind = guarded(model);
            // The guard is live: a read of a ridge field would have thrown.
            expect(() => blind.tokenRidge, fixture.name).toThrow("the pipeline view read tokenRidge");
            const plain = new FakeElement("div");
            const guardedOut = new FakeElement("div");
            renderFallbackTable(plain as unknown as HTMLElement, model);
            expect(() => renderFallbackTable(guardedOut as unknown as HTMLElement, blind), fixture.name).not.toThrow();
            expect(outline(guardedOut), fixture.name).toEqual(outline(plain));
            expect(guardedOut.textContent, fixture.name).toContain("Requests per lane and stage at the cursor");
            lanes += model.lanes.length;
        }
        expect(lanes).toBeGreaterThan(all.length - 2);
    });
});
