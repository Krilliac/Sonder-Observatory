/** Request ordinals are dense. Bit pages retain their ordering using one bit per member. */
const PAGE_BITS = 1024;
const PAGE_WORDS = PAGE_BITS / 32;

export class PipelineMembership {
    private owned = new Set<number>();
    constructor(private pages: (Uint32Array | undefined)[] = [], private count = 0) {}
    get size(): number { return this.count; }
    fork(): PipelineMembership {
        this.owned.clear();
        return new PipelineMembership(this.pages.slice(), this.count);
    }
    private write(value: number, present: boolean): void {
        const pageIndex = Math.floor(value / PAGE_BITS);
        const offset = value % PAGE_BITS;
        const word = offset >>> 5;
        const mask = 1 << (offset & 31);
        let page = this.pages[pageIndex];
        const previous = page !== undefined && (page[word]! & mask) !== 0;
        if (previous === present) return;
        if (!this.owned.has(pageIndex)) {
            page = page ? page.slice() : new Uint32Array(PAGE_WORDS);
            this.pages[pageIndex] = page;
            this.owned.add(pageIndex);
        }
        page![word] = present ? page![word]! | mask : page![word]! & ~mask;
        this.count += present ? 1 : -1;
    }
    has(value: number): boolean {
        const page = this.pages[Math.floor(value / PAGE_BITS)];
        if (!page) return false;
        const offset = value % PAGE_BITS;
        return (page[offset >>> 5]! & (1 << (offset & 31))) !== 0;
    }
    add(value: number): void { this.write(value, true); }
    delete(value: number): void { this.write(value, false); }
    *[Symbol.iterator](): IterableIterator<number> {
        for (let p = 0; p < this.pages.length; p += 1) {
            const page = this.pages[p];
            if (!page) continue;
            for (let w = 0; w < page.length; w += 1) {
                let word = page[w]!;
                while (word !== 0) {
                    const bit = 31 - Math.clz32(word & -word);
                    yield p * PAGE_BITS + w * 32 + bit;
                    word = (word & (word - 1)) >>> 0;
                }
            }
        }
    }
    get first(): number | undefined {
        for (let p = 0; p < this.pages.length; p += 1) {
            const page = this.pages[p];
            if (!page) continue;
            for (let w = 0; w < page.length; w += 1) {
                const word = page[w]!;
                if (word !== 0) return p * PAGE_BITS + w * 32 + 31 - Math.clz32(word & -word);
            }
        }
        return undefined;
    }
    get last(): number | undefined {
        for (let p = this.pages.length - 1; p >= 0; p -= 1) {
            const page = this.pages[p];
            if (!page) continue;
            for (let w = page.length - 1; w >= 0; w -= 1) {
                const word = page[w]!;
                if (word !== 0) return p * PAGE_BITS + w * 32 + 31 - Math.clz32(word);
            }
        }
        return undefined;
    }
}
