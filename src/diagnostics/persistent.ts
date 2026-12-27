/** Copy-on-write detector projections. Forks retain chunks instead of all rows. */
export class DiagnosticRows<T> {
    private chunks: T[][] = [];
    private owned = new Set<number>();
    private materialized: T[] | undefined;
    length = 0;

    fork(): DiagnosticRows<T> {
        const copy = new DiagnosticRows<T>();
        copy.chunks = this.chunks.slice();
        copy.length = this.length;
        copy.materialized = this.materialized;
        this.owned.clear();
        return copy;
    }

    push(value: T): void {
        const slot = this.length >>> 8;
        let chunk = this.chunks[slot];
        if (!this.owned.has(slot)) {
            chunk = chunk?.slice() ?? [];
            this.chunks[slot] = chunk;
            this.owned.add(slot);
        }
        chunk!.push(value);
        this.length += 1;
        this.materialized = undefined;
    }

    slice(start = 0): T[] {
        const result: T[] = [];
        for (let i = start; i < this.length; i += 1) {
            result.push(this.chunks[i >>> 8]![i & 255]!);
        }
        return result;
    }

    at(index: number): T {
        return this.chunks[index >>> 8]![index & 255]!;
    }

    array(): T[] {
        return this.materialized ??= this.slice();
    }
}

/** Small root directory with copy-on-write hash buckets for checkpoint state. */
export class DiagnosticMap<T> {
    private buckets: Map<string, T>[] = Array.from({ length: 64 }, () => new Map());
    private owned = new Set<number>();

    fork(): DiagnosticMap<T> {
        const copy = new DiagnosticMap<T>();
        copy.buckets = this.buckets.slice();
        this.owned.clear();
        return copy;
    }

    private slot(key: string): number {
        let hash = 2166136261;
        for (let i = 0; i < key.length; i += 1) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619);
        return hash & 63;
    }

    get(key: string): T | undefined {
        return this.buckets[this.slot(key)]!.get(key);
    }

    set(key: string, value: T): void {
        const slot = this.slot(key);
        if (!this.owned.has(slot)) {
            this.buckets[slot] = new Map(this.buckets[slot]);
            this.owned.add(slot);
        }
        this.buckets[slot]!.set(key, value);
    }

    delete(key: string): void {
        const slot = this.slot(key);
        if (!this.buckets[slot]!.has(key)) return;
        if (!this.owned.has(slot)) {
            this.buckets[slot] = new Map(this.buckets[slot]);
            this.owned.add(slot);
        }
        this.buckets[slot]!.delete(key);
    }
}
