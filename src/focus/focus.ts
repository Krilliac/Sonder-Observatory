/**
 * Linked focus between the 3D Inference and the 3D Memory tabs: one model of Sonder Inference and, optionally,
 * one of its layers, set in one tab and outlined in the other.
 *
 * Pure (no DOM, no three.js). The app shell owns one `FocusLink` (src/renderer/viewTabs.ts) and hands its value
 * to both tabs. Each tab reads, from the events at the replay cursor, the models of its own side and of the other
 * side (`createLoadedModels`, `createMemoryLinks`), so a link is decided the same way in both and does not need
 * the other tab to be loaded.
 *
 * A link exists when a model file X-ray watches names a Sonder Inference model (`si_model`) and `matchFocus`
 * finds exactly one loaded model for it on the same node and with the same synthetic flag.
 */
import type { ObservatoryEvent } from "../protocol/events";
import { producerInstance } from "../query/identity";
import { streamKey } from "../replay/order";
import type { MemoryLayout } from "../xray3d/layout";
import type { Xray3dModel } from "../xray3d/model";

/** A model of Sonder Inference, as far as the events tell it. Plain data. */
export interface FocusModel {
    /** `producer.node_id`. */
    node: string;
    /** `producer.synthetic === true`: measured and synthetic streams are never linked to each other. */
    synthetic: boolean;
    /** `producer.instance_id` of Sonder Inference; null when the events reveal none. */
    instance: string | null;
    /** The envelope's `model_instance_id`; null when not reported. */
    modelInstanceId: string | null;
    /** `attributes.model` of the load (X-ray: `si_model`). */
    name: string;
}

/** The shared focus: a model (always the Sonder Inference model, also when 3D Memory set it) and a layer of it. */
export interface Focus {
    model: FocusModel;
    /** Layer index; null for the model as a whole. */
    layer: number | null;
    /** The tab that set it. The other tab only outlines; the setting tab keeps its own selection. */
    from: "inference" | "memory";
}

/**
 * How a model matched: by producer or model instance ID ("identity"), by its name alone ("name"), not at all
 * (null), or by a name that several candidates carry ("ambiguous", which is no link).
 */
export type FocusMatch = "identity" | "name" | "ambiguous" | null;

export function sameFocusModel(a: FocusModel, b: FocusModel): boolean {
    return a.node === b.node && a.synthetic === b.synthetic && a.instance === b.instance && a.modelInstanceId === b.modelInstanceId && a.name === b.name;
}

export function sameFocus(a: Focus | null, b: Focus | null): boolean {
    if (a === null || b === null) {
        return a === b;
    }
    return a.layer === b.layer && a.from === b.from && sameFocusModel(a.model, b.model);
}

/**
 * The one shared focus of the app shell. Owned by `ViewTabsController`; main thread only. `set` copies nothing:
 * a `Focus` is treated as immutable by everyone who holds it.
 */
export class FocusLink {
    private value: Focus | null = null;
    private count = 0;

    get(): Focus | null {
        return this.value;
    }

    /** Sets or clears the focus. The revision goes up only when the focus changes (`sameFocus`). */
    set(focus: Focus | null): void {
        if (sameFocus(focus, this.value)) {
            return;
        }
        this.value = focus;
        this.count += 1;
    }

    /** Goes up by one with every change; a tab that saw this number has applied this focus. */
    get revision(): number {
        return this.count;
    }
}

/** How one candidate matches: the rule of `matchModelEvent` in src/xray3d/placement.ts, for two identities. */
function matchOne(a: FocusModel, b: FocusModel): "identity" | "name" | null {
    if (a.node !== b.node || a.synthetic !== b.synthetic || a.name !== b.name) {
        return null;
    }
    if (a.instance !== null && b.instance !== null) {
        // The producer instance decides where both sides have one, and the model instance IDs are then not
        // compared: one producer owns its reloads of a name, each of which gets a new model instance ID, so the
        // same producer with another model instance ID is still that producer's model of the name ("identity").
        // The same rule as `resolveLoads` of src/xray3d/placement.ts.
        return a.instance === b.instance ? "identity" : null;
    }
    if (a.modelInstanceId !== null && b.modelInstanceId !== null) {
        return a.modelInstanceId === b.modelInstanceId ? "identity" : null;
    }
    return "name";
}

/**
 * Finds `focus` among `candidates`. A candidate on another node or with another synthetic flag never matches.
 * IDs are compared where both sides have them, and a conflict is no match: the producer instance first, and the
 * model instance ID only when a side has no producer instance (see `matchOne`). One match by ID wins over matches by
 * name; one match by name alone is a link by name; several are "ambiguous" (index -1), which links nothing.
 */
export function matchFocus(focus: FocusModel, candidates: readonly FocusModel[]): { index: number; match: FocusMatch } {
    let identity = -1;
    let identities = 0;
    let named = -1;
    let names = 0;
    for (let i = 0; i < candidates.length; i += 1) {
        const match = matchOne(focus, candidates[i]!);
        if (match === "identity") {
            identity = i;
            identities += 1;
        } else if (match === "name") {
            named = i;
            names += 1;
        }
    }
    if (identities === 1) {
        return { index: identity, match: "identity" };
    }
    if (identities > 1 || names > 1) {
        return { index: -1, match: "ambiguous" };
    }
    return names === 1 ? { index: named, match: "name" } : { index: -1, match: null };
}

/** How many candidates on the focus's node and synthetic flag carry its name (for "2 models are named X"). */
export function namesakes(focus: FocusModel, candidates: readonly FocusModel[]): number {
    let count = 0;
    for (const c of candidates) {
        if (c.node === focus.node && c.synthetic === focus.synthetic && c.name === focus.name) {
            count += 1;
        }
    }
    return count;
}

/**
 * Where a layer of the linked model is in a model of 3D Memory: the layer itself with a tensor list, the layer
 * cell that contains it in "layers" mode (`slotLayers` of src/xray3d/layout.ts). Null for a layer the model does
 * not have (negative, or at or beyond `layerCount` when that is known) and for a model with nothing to show.
 */
export function memoryLayerTarget(model: Pick<Xray3dModel, "mode" | "layerBucket" | "layerCount">, layer: number): { slot: number; from: number; to: number } | null {
    if (!Number.isInteger(layer) || layer < 0 || (model.layerCount > 0 && layer >= model.layerCount)) {
        return null;
    }
    if (model.mode === "tensors") {
        return { slot: layer, from: layer, to: layer };
    }
    if (model.mode !== "layers") {
        return null;
    }
    const bucket = Math.max(1, model.layerBucket);
    const slot = Math.floor(layer / bucket);
    const from = slot * bucket;
    const to = Math.min(model.layerCount || from + bucket, from + bucket) - 1;
    return { slot, from, to: Math.max(from, to) };
}

/**
 * The blocks of a layout that stand in the column of a layer: positions in `layout.blocks`, in order. `modelKey`
 * names the model among several (`MemoryLayout.models`); null takes every block (a layout of one model).
 * `layer` is the column's layer number: the layer itself, or the first layer of a layer cell.
 */
export function linkedBlocks(layout: Pick<MemoryLayout, "blocks" | "columns" | "models">, modelKey: string | null, layer: number): number[] {
    let first = 0;
    let end = layout.blocks.length;
    if (modelKey !== null) {
        const slot = layout.models.find((m) => m.key === modelKey);
        if (!slot) {
            return [];
        }
        first = slot.first;
        end = slot.first + slot.count;
    }
    const out: number[] = [];
    for (let i = first; i < end; i += 1) {
        const column = layout.columns[layout.blocks[i]!.column];
        if (column !== undefined && column.kind === "layer" && column.layer === layer) {
            out.push(i);
        }
    }
    return out;
}

// ------------------------------------------------------------------ the models of Sonder Inference in view

/** A model Sonder Inference has loaded at the cursor, by producer stream and name. */
export interface LoadedModel extends FocusModel {
    /** Producer stream of its events (`streamKey`). */
    stream: string;
    /** `total_layers` of its newest load that reports one (an integer from 1); null when none does. */
    totalLayers: number | null;
    /** Its load events, bounded: the first few and the newest. For a model known from timings only, the first timing. */
    evidence: string[];
}

const MAX_MODEL_EVIDENCE = 12;

function text(v: unknown): string | null {
    return typeof v === "string" && v !== "" ? v : null;
}

/** What `LoadedModels.load` and `unload` report: the model the event is about now, and the one that left with it. */
export interface LoadedChange {
    model: LoadedModel | null;
    /**
     * A model that left the list: unloaded, or replaced in it by a load of its name with another model instance
     * ID. A load does not unload the instance it replaces here (Sonder Inference can hold two under one name).
     */
    dropped: LoadedModel | null;
    /** `unload` only: the model instance ID that is unloaded from now on. Null when the unload tells none. */
    goneId: string | null;
}

/**
 * Reads the models Sonder Inference has loaded from the events in replay order. One model per producer stream
 * and name: a load of the same name with another `model_instance_id` replaces it in the list, a repeated load
 * report updates it, `model.unload` removes it. A layer timing that names a model no load in view names (the
 * load rotated out of the producer's ring) makes a model without a layer count; a timing that names a model
 * after its `model.unload` does not bring it back (only a new load does).
 *
 * A model instance ID is known to be unloaded only from a `model.unload`: one that carries it, or one that names
 * a model which has it. A newer load of the name does not say so: both instances can be loaded at once.
 *
 * Allocates one small object per model; nothing per event.
 */
export interface LoadedModelsState {
    byStream: Map<string, Map<string, LoadedModel>>;
    unloaded: Map<string, Set<string>>;
    unloadedIds: Map<string, Set<string>>;
}

export function createLoadedModels(state?: LoadedModelsState) {
    const byStream = state?.byStream ?? new Map<string, Map<string, LoadedModel>>();
    /** Per stream, the names unloaded and not loaded again: a late timing of such a model makes no model. */
    const unloaded = state?.unloaded ?? new Map<string, Set<string>>();
    /** Per stream, the model instance IDs a `model.unload` was seen for and no load since. */
    const unloadedIds = state?.unloadedIds ?? new Map<string, Set<string>>();
    const mark = (into: Map<string, Set<string>>, stream: string, value: string): void => {
        let set = into.get(stream);
        if (!set) {
            set = new Set();
            into.set(stream, set);
        }
        set.add(value);
    };
    const namesOf = (stream: string): Map<string, LoadedModel> => {
        let names = byStream.get(stream);
        if (!names) {
            names = new Map();
            byStream.set(stream, names);
        }
        return names;
    };
    const make = (e: ObservatoryEvent, stream: string, name: string): LoadedModel => ({
        stream,
        node: e.producer.node_id,
        synthetic: e.producer.synthetic === true,
        instance: producerInstance(e),
        modelInstanceId: text(e.model_instance_id),
        name,
        totalLayers: null,
        evidence: [e.event_id],
    });
    return {
        checkpoint(): LoadedModelsState { return { byStream, unloaded, unloadedIds }; },
        /** A `model.load.completed` event. Reads nothing from a load that reports the model as not resident. */
        load(e: ObservatoryEvent, stream: string): LoadedChange {
            const name = text(e.attributes.model);
            if (name === null || e.attributes.resident === false) {
                return { model: null, dropped: null, goneId: null };
            }
            const names = namesOf(stream);
            unloaded.get(stream)?.delete(name);
            const id = text(e.model_instance_id);
            if (id !== null) {
                unloadedIds.get(stream)?.delete(id);
            }
            let model = names.get(name);
            let dropped: LoadedModel | null = null;
            if (model && model.modelInstanceId !== null && id !== null && model.modelInstanceId !== id) {
                dropped = model;
                model = undefined;
            }
            if (!model) {
                model = make(e, stream, name);
                names.set(name, model);
            } else {
                model.modelInstanceId = id ?? model.modelInstanceId;
                model.evidence.push(e.event_id);
                if (model.evidence.length > MAX_MODEL_EVIDENCE) {
                    model.evidence.splice(1, 1);
                }
            }
            const total = e.attributes.total_layers;
            if (typeof total === "number" && Number.isInteger(total) && total > 0) {
                model.totalLayers = total;
            }
            return { model, dropped, goneId: null };
        },
        /**
         * A `model.unload` event: the model by its name, else by its model instance ID. An unload that carries
         * the ID of another instance than the one listed under the name unloads that instance alone.
         */
        unload(e: ObservatoryEvent, stream: string): LoadedChange {
            const names = byStream.get(stream);
            const id = text(e.model_instance_id);
            let name = text(e.attributes.model);
            if (name === null) {
                // The protocol gives the name; an unload that carries the model instance ID alone is still read.
                for (const model of names?.values() ?? []) {
                    if (id !== null && model.modelInstanceId === id) {
                        name = model.name;
                    }
                }
            }
            const listed = name !== null ? (names?.get(name) ?? null) : null;
            const other = listed !== null && id !== null && listed.modelInstanceId !== null && listed.modelInstanceId !== id;
            const dropped = other ? null : listed;
            if (dropped && name !== null) {
                names!.delete(name);
            }
            if (name !== null && !other) {
                mark(unloaded, stream, name);
            }
            const goneId = id ?? dropped?.modelInstanceId ?? null;
            if (goneId !== null) {
                mark(unloadedIds, stream, goneId);
            }
            return { model: null, dropped, goneId };
        },
        /**
         * True when the layer or operator event is of a model that is known to be unloaded: its model instance
         * ID was unloaded, or it carries no ID and names a model that was unloaded and not loaded again.
         */
        gone(e: ObservatoryEvent, stream: string): boolean {
            const id = text(e.model_instance_id);
            if (id !== null) {
                return unloadedIds.get(stream)?.has(id) === true;
            }
            const name = text(e.attributes.model);
            return name !== null && unloaded.get(stream)?.has(name) === true && byStream.get(stream)?.has(name) !== true;
        },
        /**
         * The model a layer or operator event is about: by `attributes.model`, else by its `model_instance_id`
         * among the stream's models. Null when the event names no model, one by an ID no model here has, one
         * that was unloaded and not loaded again, or another instance of the name than the one listed (its
         * model instance ID differs): that instance is not known to be unloaded, and is not the listed model.
         */
        of(e: ObservatoryEvent, stream: string): LoadedModel | null {
            const name = text(e.attributes.model);
            const id = text(e.model_instance_id);
            if ((name === null && id === null) || (id !== null && unloadedIds.get(stream)?.has(id) === true)) {
                return null;
            }
            if (name !== null) {
                const names = namesOf(stream);
                let model = names.get(name);
                if (!model) {
                    if (unloaded.get(stream)?.has(name)) {
                        return null;
                    }
                    model = make(e, stream, name);
                    names.set(name, model);
                } else if (model.modelInstanceId === null && id !== null) {
                    // The load gave no model instance ID (or is not in view): the model's own events tell it.
                    // Never the ID of an unloaded instance: such an event is read as of no model, above.
                    model.modelInstanceId = id;
                } else if (id !== null && model.modelInstanceId !== id) {
                    return null;
                }
                return model;
            }
            for (const model of byStream.get(stream)?.values() ?? []) {
                if (model.modelInstanceId === id) {
                    return model;
                }
            }
            return null;
        },
        /** The models loaded now, by stream and then name. */
        list(): LoadedModel[] {
            const out: LoadedModel[] = [];
            for (const names of byStream.values()) {
                out.push(...names.values());
            }
            return out.sort((a, b) => a.stream.localeCompare(b.stream) || a.name.localeCompare(b.name));
        },
    };
}

/** The models Sonder Inference has loaded at the end of `events` (one pass; reads loads, unloads and layer events that name a model). */
export function loadedModels(events: readonly ObservatoryEvent[]): LoadedModel[] {
    const models = createLoadedModels();
    for (const e of events) {
        const t = e.event_type;
        if (t === "model.load.completed") {
            models.load(e, streamKey(e));
        } else if (t === "model.unload") {
            models.unload(e, streamKey(e));
        } else if (t.startsWith("backend.layer.") && typeof e.attributes.model === "string") {
            models.of(e, streamKey(e));
        }
    }
    return models.list();
}

// ------------------------------------------------------------------ the model files X-ray links

/** A model file X-ray watches that names a Sonder Inference model: that model's identity as X-ray reports it. */
export interface MemoryLink extends FocusModel {
    /** X-ray's key of the model file: its producer instance and mapping number (or file name). Never shown. */
    key: string;
}

interface LinkState {
    key: string;
    instance: string;
    node: string;
    synthetic: boolean;
    model: string;
    file: string;
    mapping: number | null;
    siModel: string | null;
    siInstance: string | null;
    modelInstanceId: string | null;
    unmapped: boolean;
}

/** The X-ray events that are about one model file (the ones src/xray3d/model.ts keeps a model state for). */
const MODEL_EVENTS = new Set([
    "xray.model.mapped",
    "xray.model.linked",
    "xray.model.unmapped",
    "xray.residency.sample",
    "xray.faults.sample",
    "xray.model.tensors",
    "xray.tensors.changed",
    "xray.faults.tensors",
]);

/**
 * Reads, from the X-ray events in replay order, which model files name a Sonder Inference model. By the rules
 * of src/xray3d/model.ts: a model file is told by X-ray's instance and mapping number, a link event without a
 * mapping number is read for the mappings of that name, and a file mapped again replaces its unmapped namesake.
 */
export interface MemoryLinksState {
    states: Map<string, LinkState>;
    present: boolean;
}

export function createMemoryLinks(state?: MemoryLinksState) {
    const states = state?.states ?? new Map<string, LinkState>();
    let present = state?.present ?? false;
    const mappingOf = (a: Record<string, unknown>): number | null => {
        const m = a.mapping;
        return typeof m === "number" && Number.isInteger(m) && m >= 1 ? m : null;
    };
    const note = (s: LinkState, e: ObservatoryEvent, a: Record<string, unknown>): void => {
        s.siModel = text(a.si_model) ?? s.siModel;
        s.siInstance = text(a.si_instance_id) ?? s.siInstance;
        s.modelInstanceId = text(e.model_instance_id) ?? s.modelInstanceId;
        s.synthetic = e.producer.synthetic === true;
    };
    return {
        checkpoint(): MemoryLinksState { return { states, present }; },
        /** Any event; only `xray.*` events are read. */
        note(e: ObservatoryEvent): void {
            const t = e.event_type;
            if (!t.startsWith("xray.")) {
                return;
            }
            present = true;
            if (!MODEL_EVENTS.has(t)) {
                return;
            }
            const a = e.attributes as Record<string, unknown>;
            const instance = e.producer.instance_id ?? `${e.producer.name}@${e.producer.node_id}`;
            const file = text(a.model_file) ?? text(a.model) ?? "model";
            const model = text(a.model) ?? file;
            const mapping = mappingOf(a);
            if (t === "xray.model.linked" && mapping === null) {
                let read = false;
                for (const s of states.values()) {
                    if (s.instance === instance && s.mapping !== null && s.file === file && s.model === model) {
                        const next = { ...s };
                        states.set(s.key, next);
                        note(next, e, a);
                        read = true;
                    }
                }
                if (read) {
                    return;
                }
            }
            const key = mapping !== null ? `${instance}#${mapping}` : `${instance}|${file}`;
            let s = states.get(key);
            if (!s) {
                s = { key, instance, node: e.producer.node_id, synthetic: false, model, file, mapping, siModel: null, siInstance: null, modelInstanceId: null, unmapped: false };
                states.set(key, s);
            }
            s = { ...s };
            states.set(key, s);
            note(s, e, a);
            if (t === "xray.model.unmapped") {
                s.unmapped = true;
            } else if (t === "xray.model.mapped") {
                s.unmapped = false;
                for (const [otherKey, o] of states) {
                    if (o !== s && o.unmapped && o.instance === s.instance && o.model === s.model && o.file === s.file) {
                        states.delete(otherKey);
                    }
                }
            }
        },
        /** True once any X-ray event was read: the recording has a 3D Memory view. */
        get present(): boolean {
            return present;
        },
        /** The model files that name a Sonder Inference model, in the order first seen. */
        list(): MemoryLink[] {
            const out: MemoryLink[] = [];
            for (const s of states.values()) {
                if (s.siModel !== null) {
                    out.push({ key: s.key, node: s.node, synthetic: s.synthetic, instance: s.siInstance, modelInstanceId: s.modelInstanceId, name: s.siModel });
                }
            }
            return out;
        },
    };
}

/** How the models of 3D Inference stand to the model files of 3D Memory at the cursor. */
export interface InferenceLinks {
    /** Per loaded model (the order given): how a model file names it, or null when none does. */
    matches: ("identity" | "name" | null)[];
    /** A name that some model file gives and several loaded models carry, with how many; null when there is none. */
    ambiguous: { name: string; count: number } | null;
}

/** Which of `models` a model file of 3D Memory links to (`matchFocus` of each link against all of them). */
export function inferenceLinks(models: readonly FocusModel[], links: readonly FocusModel[]): InferenceLinks {
    const matches: InferenceLinks["matches"] = models.map(() => null);
    let ambiguous: InferenceLinks["ambiguous"] = null;
    for (const link of links) {
        const found = matchFocus(link, models);
        if (found.match === "ambiguous") {
            ambiguous ??= { name: link.name, count: namesakes(link, models) };
        } else if (found.index >= 0 && found.match !== null && matches[found.index] !== "identity") {
            matches[found.index] = found.match;
        }
    }
    return { matches, ambiguous };
}
