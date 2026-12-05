/**
 * three.js objects of the History view (the cells, their ticks, the selection, the hover and the frames of the
 * linked layer's column). Owned by `MemoryScene`, which owns the renderer, the camera, the pointer and the render
 * loop; this class only holds what is drawn and where it is. Nothing here animates: a layout is written once, and a
 * state (the selected cell, the linked column) moves one hull or frame. Main thread only.
 *
 * The shared box and edge geometries belong to the caller; the materials, the instanced meshes and everything else
 * made here are released by `dispose`.
 */
import {
    BackSide,
    BoxGeometry,
    Color,
    EdgesGeometry,
    Group,
    InstancedMesh,
    LineBasicMaterial,
    LineSegments,
    Matrix4,
    Mesh,
    MeshBasicMaterial,
    PlaneGeometry,
    Quaternion,
    Vector3,
    type Material,
} from "three";
import { pickBox, type Box, type Vec3 } from "./layout";
import type { HistoryLayout } from "./historyLayout";
import { columnX, COLUMN_PITCH, HEIGHT_SCALE, TICK_GAP, TICK_HEIGHT } from "./historyLayout";
import type { MemoryPalette, MemorySceneStats } from "./scene";
import { TONES } from "./tones";

/** What the scene marks besides the layout: the selected cell (or, with no slot, the whole row) and the linked layer's column. */
export interface HistoryState {
    selected: { row: number; slot: number | null } | null;
    linkedSlot: number | null;
}

/** How far each of the two frames around the linked column reaches past it, on every side. */
const LINK_FRAME_GROW: readonly number[] = [0.2, 0.42];
const IDENTITY = new Quaternion();
const tmp = new Vector3();
const tmpScale = new Vector3();
const tmpMatrix = new Matrix4();

function capacityFor(count: number): number {
    return Math.max(64, 2 ** Math.ceil(Math.log2(Math.max(1, count))));
}

export class HistoryScene {
    readonly root = new Group();
    readonly stats: MemorySceneStats = { allocations: 0, layouts: 0, colorWrites: 0 };
    private readonly box: BoxGeometry;
    private readonly edges: EdgesGeometry;
    private readonly plane = new PlaneGeometry(1, 1);
    private readonly cellMaterial = new MeshBasicMaterial({ vertexColors: true });
    private readonly tickMaterial = new MeshBasicMaterial({ vertexColors: true });
    private readonly selectMaterial = new MeshBasicMaterial({ side: BackSide });
    private readonly selectEdgeMaterial = new LineBasicMaterial({ depthTest: false });
    private readonly linkMaterial = new LineBasicMaterial({ depthTest: false });
    private readonly hoverMaterial = new MeshBasicMaterial({ side: BackSide });
    private readonly groundMaterial = new MeshBasicMaterial({ transparent: true, opacity: 0.16, depthWrite: false });
    private readonly materials: readonly Material[] = [this.cellMaterial, this.tickMaterial, this.selectMaterial, this.selectEdgeMaterial, this.linkMaterial, this.hoverMaterial, this.groundMaterial];
    private readonly ground = new Mesh(this.plane, this.groundMaterial);
    private readonly selectHull: Mesh;
    private readonly selectEdges: LineSegments;
    private readonly hoverHull: Mesh;
    private readonly linkFrames: LineSegments[] = [];
    private cells: InstancedMesh | null = null;
    private ticks: InstancedMesh | null = null;
    private cellCapacity = 0;
    private tickCapacity = 0;
    private readonly toneColor: Color[] = TONES.map(() => new Color());
    private toneOf = new Int8Array(0);
    private layout: HistoryLayout | null = null;
    /** Position in `layout.cells` of each (row, slot): `row * slots + slot`; -1 where the slot has no cell. */
    private index = new Int32Array(0);
    private state: HistoryState = { selected: null, linkedSlot: null };
    private disposed = false;

    constructor(box: BoxGeometry, edges: EdgesGeometry) {
        this.box = box;
        this.edges = edges;
        this.selectHull = new Mesh(box, this.selectMaterial);
        this.selectEdges = new LineSegments(edges, this.selectEdgeMaterial);
        this.hoverHull = new Mesh(box, this.hoverMaterial);
        this.selectEdges.renderOrder = 2;
        this.ground.rotation.x = -Math.PI / 2;
        for (const object of [this.ground, this.selectHull, this.selectEdges, this.hoverHull]) {
            object.visible = false;
        }
        this.root.visible = false;
        this.root.add(this.ground, this.selectHull, this.selectEdges, this.hoverHull);
    }

    /** The theme's colours (the scene's own tone colours are given: they are derived once for both views). */
    applyPalette(palette: MemoryPalette, toneColors: readonly Color[]): void {
        toneColors.forEach((c, i) => this.toneColor[i]!.copy(c));
        this.tickMaterial.color.set(palette.fault);
        this.selectMaterial.color.set(palette.selected);
        this.selectEdgeMaterial.color.set(palette.selected);
        this.linkMaterial.color.set(palette.hover);
        this.hoverMaterial.color.set(palette.hover);
        this.groundMaterial.color.set(palette.ground);
        // Every cell's colour is written again from the new tones.
        this.toneOf.fill(-1);
        this.writeColors();
    }

    setVisible(visible: boolean): void {
        this.root.visible = visible;
    }

    /** The layout drawn last (null before the first). */
    get current(): HistoryLayout | null {
        return this.layout;
    }

    /** The tone index each cell was last drawn in, in cell order. */
    get cellTones(): number[] {
        return Array.from(this.toneOf);
    }

    get tickCount(): number {
        return this.ticks?.count ?? 0;
    }

    get cellCount(): number {
        return this.cells?.count ?? 0;
    }

    private instanced(material: Material, capacity: number): InstancedMesh {
        const mesh = new InstancedMesh(this.box, material, capacity);
        mesh.count = 0;
        mesh.frustumCulled = false;
        this.root.add(mesh);
        this.stats.allocations += 1;
        return mesh;
    }

    private release(mesh: InstancedMesh | null): void {
        if (mesh) {
            this.root.remove(mesh);
            mesh.dispose();
        }
    }

    private place(mesh: InstancedMesh, i: number, b: Box): void {
        tmpMatrix.compose(tmp.set(b.x, b.y, b.z), IDENTITY, tmpScale.set(b.sx, b.sy, b.sz));
        mesh.setMatrixAt(i, tmpMatrix);
    }

    /**
     * Shows a layout and its state. The same layout object again (the usual case: only the selection or the linked
     * column moved) writes no instance matrix and makes nothing; another one rewrites the matrices and the colours.
     */
    show(layout: HistoryLayout, state: HistoryState): boolean {
        if (this.disposed) {
            return false;
        }
        const moved = layout !== this.layout;
        if (moved) {
            this.applyLayout(layout);
        }
        this.state = state;
        this.placeSelection();
        this.placeLink();
        return moved;
    }

    private applyLayout(layout: HistoryLayout): void {
        this.layout = layout;
        this.stats.layouts += 1;
        const n = layout.cells.length;
        if (n > this.cellCapacity) {
            this.release(this.cells);
            this.cellCapacity = capacityFor(n);
            this.cells = this.instanced(this.cellMaterial, this.cellCapacity);
        }
        if (layout.ticks.length > this.tickCapacity) {
            this.release(this.ticks);
            this.tickCapacity = capacityFor(layout.ticks.length);
            this.ticks = this.instanced(this.tickMaterial, this.tickCapacity);
        }
        this.index = new Int32Array(Math.max(1, layout.slots * (layout.cells.reduce((m, c) => Math.max(m, c.row), -1) + 1))).fill(-1);
        layout.cells.forEach((c, i) => {
            this.index[c.row * layout.slots + c.slot] = i;
        });
        if (this.cells) {
            layout.cells.forEach((c, i) => this.place(this.cells!, i, c));
            this.cells.count = n;
            this.cells.instanceMatrix.needsUpdate = true;
        }
        if (this.ticks) {
            layout.ticks.forEach((t, i) => this.place(this.ticks!, i, t));
            this.ticks.count = layout.ticks.length;
            this.ticks.instanceMatrix.needsUpdate = true;
        }
        this.toneOf = new Int8Array(n).fill(-1);
        this.writeColors();
        const { min, max } = layout.extent;
        this.ground.visible = n > 0;
        this.ground.scale.set(max[0] - min[0] + 0.8, max[2] - min[2] + 0.8, 1);
        this.ground.position.set((min[0] + max[0]) / 2, -0.04, (min[2] + max[2]) / 2);
        this.hoverHull.visible = false;
    }

    private writeColors(): void {
        const layout = this.layout;
        if (!layout || !this.cells) {
            return;
        }
        let changed = false;
        layout.cells.forEach((c, i) => {
            if (this.toneOf[i] !== c.tone) {
                this.cells!.setColorAt(i, this.toneColor[c.tone] ?? this.toneColor[0]!);
                this.toneOf[i] = c.tone;
                this.stats.colorWrites += 1;
                changed = true;
            }
        });
        if (changed && this.cells.instanceColor) {
            this.cells.instanceColor.needsUpdate = true;
        }
    }

    /** The box of a cell, or (with no slot) of the whole row; undefined for a cell that is not drawn. */
    boxOf(row: number, slot: number | null): Box | undefined {
        const layout = this.layout;
        if (!layout) {
            return undefined;
        }
        if (slot !== null) {
            const at = this.index[row * layout.slots + slot];
            return at === undefined || at < 0 ? undefined : layout.cells[at];
        }
        const first = layout.cells.find((c) => c.row === row);
        if (!first) {
            return undefined;
        }
        return { x: 0, y: HEIGHT_SCALE / 2, z: first.z, sx: layout.extent.max[0] - layout.extent.min[0], sy: HEIGHT_SCALE, sz: first.sz };
    }

    private placeSelection(): void {
        const sel = this.state.selected;
        const b = sel ? this.boxOf(sel.row, sel.slot) : undefined;
        this.selectHull.visible = b !== undefined;
        this.selectEdges.visible = b !== undefined;
        if (b) {
            this.selectHull.position.set(b.x, b.y, b.z);
            this.selectHull.scale.set(b.sx + 0.14, b.sy + 0.14, b.sz + 0.14);
            this.selectEdges.position.copy(this.selectHull.position);
            this.selectEdges.scale.copy(this.selectHull.scale);
        }
    }

    /** The column of the linked layer: two frames around every row of it, from the ground to the top of the tallest cell and its tick. */
    private placeLink(): void {
        const layout = this.layout;
        const slot = this.state.linkedSlot;
        if (!layout || slot === null || slot < 0 || slot >= layout.slots || layout.cells.length === 0) {
            for (const frame of this.linkFrames) {
                frame.visible = false;
            }
            return;
        }
        const x = columnX(layout.slots, slot);
        const width = COLUMN_PITCH;
        let zMin = Infinity;
        let zMax = -Infinity;
        for (const c of layout.cells) {
            zMin = Math.min(zMin, c.z - c.sz / 2);
            zMax = Math.max(zMax, c.z + c.sz / 2);
        }
        const top = HEIGHT_SCALE + TICK_GAP + TICK_HEIGHT;
        LINK_FRAME_GROW.forEach((grow, i) => {
            let frame = this.linkFrames[i];
            if (!frame) {
                frame = new LineSegments(this.edges, this.linkMaterial);
                frame.renderOrder = 2;
                frame.userData.linkFrame = true;
                this.linkFrames[i] = frame;
                this.root.add(frame);
            }
            frame.visible = true;
            frame.position.set(x, top / 2, (zMin + zMax) / 2);
            frame.scale.set(width + grow, top + grow, zMax - zMin + grow);
        });
    }

    /** The slot the frames are on (tests); null while none are shown. */
    get linkedFrameSlot(): number | null {
        return this.linkFrames.some((f) => f.visible) ? this.state.linkedSlot : null;
    }

    /** Moves the hover hull to a cell (null: none). */
    setHover(cell: { row: number; slot: number } | null): void {
        const b = cell ? this.boxOf(cell.row, cell.slot) : undefined;
        this.hoverHull.visible = b !== undefined;
        if (b) {
            this.hoverHull.position.set(b.x, b.y, b.z);
            this.hoverHull.scale.set(b.sx + 0.09, b.sy + 0.09, b.sz + 0.09);
        }
    }

    /** The cell a ray enters first, or null. */
    hit(origin: Vec3, direction: Vec3): { row: number; slot: number } | null {
        const layout = this.layout;
        if (!layout) {
            return null;
        }
        const found = pickBox(origin, direction, layout.cells);
        const cell = found ? layout.cells[found.index] : undefined;
        return cell ? { row: cell.row, slot: cell.slot } : null;
    }

    /** Releases everything made here; the shared geometries are the caller's. */
    dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.release(this.cells);
        this.release(this.ticks);
        this.cells = null;
        this.ticks = null;
        this.root.clear();
        this.linkFrames.length = 0;
        this.plane.dispose();
        for (const m of this.materials) {
            m.dispose();
        }
        this.layout = null;
    }
}
