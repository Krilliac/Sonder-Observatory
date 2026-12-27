/** An ordered vector with 128-slot copy-on-write leaves and 32-way branches. */
const WIDTH = 128;
const SHIFT = 7;
const MASK = WIDTH - 1;
const BRANCH_WIDTH = 32;
const BRANCH_SPAN = WIDTH * BRANCH_WIDTH;
const BRANCH_SHIFT = 12;

interface Leaf<T> {
    owner: object;
    values: T[];
}

interface Branch<T> {
    owner: object;
    leaves: Leaf<T>[];
}

interface Root<T> {
    owner: object;
    branches: Branch<T>[];
}

export interface OrderedRows<T> extends Iterable<T> {
    readonly length: number;
    get(index: number): T | undefined;
}

export class OrderedPages<T> implements OrderedRows<T> {
    private owner = {};
    private root: Root<T> = { owner: this.owner, branches: [] };
    private count = 0;

    get length(): number {
        return this.count;
    }

    get(index: number): T | undefined {
        if (index < 0 || index >= this.count) return undefined;
        return this.root.branches[index >>> BRANCH_SHIFT]?.leaves[(index >>> SHIFT) & (BRANCH_WIDTH - 1)]?.values[index & MASK];
    }

    set(index: number, value: T): void {
        if (this.get(index) === value) return;
        const owner = this.owner;
        if (this.root.owner !== owner) this.root = { owner, branches: this.root.branches.slice() };
        const branchIndex = index >>> BRANCH_SHIFT;
        let branch = this.root.branches[branchIndex];
        if (branch?.owner !== owner) {
            branch = { owner, leaves: branch?.leaves.slice() ?? [] };
            this.root.branches[branchIndex] = branch;
        }
        const pageIndex = (index >>> SHIFT) & (BRANCH_WIDTH - 1);
        let leaf = branch.leaves[pageIndex];
        if (leaf?.owner !== owner) {
            leaf = { owner, values: leaf?.values.slice() ?? [] };
            branch.leaves[pageIndex] = leaf;
        }
        leaf.values[index & MASK] = value;
        if (index >= this.count) this.count = index + 1;
    }

    fork(): OrderedPages<T> {
        const fork = new OrderedPages<T>();
        fork.root = this.root;
        fork.count = this.count;
        this.owner = {};
        return fork;
    }

    insert(index: number, value: T): void {
        for (let i = this.count; i > index; i -= 1) this.set(i, this.get(i - 1)!);
        this.set(index, value);
    }

    remove(index: number): void {
        if (index < 0 || index >= this.count) return;
        for (let i = index; i + 1 < this.count; i += 1) this.set(i, this.get(i + 1)!);
        // The old tail can still be reachable from a retained checkpoint.
        // Overwrite the live leaf before shortening so it releases that row.
        const last = this.count - 1;
        const owner = this.owner;
        if (this.root.owner !== owner) this.root = { owner, branches: this.root.branches.slice() };
        const branchIndex = last >>> BRANCH_SHIFT;
        let branch = this.root.branches[branchIndex]!;
        if (branch.owner !== owner) {
            branch = { owner, leaves: branch.leaves.slice() };
            this.root.branches[branchIndex] = branch;
        }
        const pageIndex = (last >>> SHIFT) & (BRANCH_WIDTH - 1);
        const leaf = branch.leaves[pageIndex]!;
        if ((last & MASK) === 0) {
            branch.leaves.pop();
            if (!branch.leaves.length) this.root.branches.pop();
        } else {
            const values = leaf.owner === owner ? leaf.values : leaf.values.slice();
            values.pop();
            branch.leaves[pageIndex] = { owner, values };
        }
        this.count = last;
    }

    toArray(): T[] {
        const rows: T[] = [];
        for (const branch of this.root.branches) {
            for (const leaf of branch.leaves) rows.push(...leaf.values);
        }
        return rows;
    }

    *pages(): IterableIterator<readonly T[]> {
        for (const branch of this.root.branches) {
            for (const leaf of branch.leaves) yield leaf.values;
        }
    }

    *[Symbol.iterator](): IterableIterator<T> {
        for (const page of this.pages()) yield* page;
    }

    changedIndices(previous: OrderedPages<T>, visit: (index: number) => void, limit = this.count): void {
        const end = Math.min(limit, Math.max(this.count, previous.count));
        if (this.root === previous.root) return;
        for (let branchIndex = 0; branchIndex * BRANCH_SPAN < end; branchIndex += 1) {
            const before = previous.root.branches[branchIndex];
            const after = this.root.branches[branchIndex];
            if (before === after) continue;
            for (let leafIndex = 0; leafIndex < BRANCH_WIDTH; leafIndex += 1) {
                const offset = branchIndex * BRANCH_SPAN + leafIndex * WIDTH;
                if (offset >= end) break;
                const oldRows = before?.leaves[leafIndex]?.values;
                const newRows = after?.leaves[leafIndex]?.values;
                if (oldRows === newRows) continue;
                for (let i = 0; i < Math.min(WIDTH, end - offset); i += 1) {
                    if (!Object.is(oldRows?.[i], newRows?.[i])) visit(offset + i);
                }
            }
        }
    }
}
