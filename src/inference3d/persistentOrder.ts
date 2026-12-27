/** Immutable AVL nodes keep checkpoint forks independent without copying ordered request lists. */
interface Node<T> {
    value: T;
    left: Node<T> | null;
    right: Node<T> | null;
    height: number;
    size: number;
}

const height = <T>(node: Node<T> | null): number => node?.height ?? 0;
const size = <T>(node: Node<T> | null): number => node?.size ?? 0;
function node<T>(value: T, left: Node<T> | null, right: Node<T> | null): Node<T> {
    return { value, left, right, height: 1 + Math.max(height(left), height(right)), size: 1 + size(left) + size(right) };
}
function balance<T>(value: T, left: Node<T> | null, right: Node<T> | null): Node<T> {
    if (height(left) > height(right) + 1) {
        const root = left!;
        if (height(root.left) >= height(root.right)) return node(root.value, root.left, node(value, root.right, right));
        const pivot = root.right!;
        return node(pivot.value, node(root.value, root.left, pivot.left), node(value, pivot.right, right));
    }
    if (height(right) > height(left) + 1) {
        const root = right!;
        if (height(root.right) >= height(root.left)) return node(root.value, node(value, left, root.left), root.right);
        const pivot = root.left!;
        return node(pivot.value, node(value, left, pivot.left), node(root.value, pivot.right, root.right));
    }
    return node(value, left, right);
}

export class PipelineOrder<T> {
    constructor(private readonly compare: (a: T, b: T) => number, private root: Node<T> | null = null) {}
    get size(): number { return size(this.root); }
    get first(): T | undefined {
        let current = this.root;
        while (current?.left) current = current.left;
        return current?.value;
    }
    get last(): T | undefined {
        let current = this.root;
        while (current?.right) current = current.right;
        return current?.value;
    }
    fork(): PipelineOrder<T> { return new PipelineOrder(this.compare, this.root); }
    has(value: T): boolean {
        let current = this.root;
        while (current) {
            const order = this.compare(value, current.value);
            if (order === 0) return true;
            current = order < 0 ? current.left : current.right;
        }
        return false;
    }
    add(value: T): void {
        const visit = (current: Node<T> | null): Node<T> => {
            if (!current) return node(value, null, null);
            const order = this.compare(value, current.value);
            if (order === 0) return current.value === value ? current : node(value, current.left, current.right);
            return order < 0 ? balance(current.value, visit(current.left), current.right) : balance(current.value, current.left, visit(current.right));
        };
        this.root = visit(this.root);
    }
    delete(value: T): void {
        const visit = (current: Node<T> | null, target: T): Node<T> | null => {
            if (!current) return null;
            const order = this.compare(target, current.value);
            if (order < 0) return balance(current.value, visit(current.left, target), current.right);
            if (order > 0) return balance(current.value, current.left, visit(current.right, target));
            if (!current.left) return current.right;
            if (!current.right) return current.left;
            let successor = current.right;
            while (successor.left) successor = successor.left;
            return balance(successor.value, current.left, visit(current.right, successor.value));
        };
        this.root = visit(this.root, value);
    }
    *[Symbol.iterator](): IterableIterator<T> {
        const pending: Node<T>[] = [];
        let current = this.root;
        while (current || pending.length > 0) {
            while (current) { pending.push(current); current = current.left; }
            current = pending.pop()!;
            yield current.value;
            current = current.right;
        }
    }
}
