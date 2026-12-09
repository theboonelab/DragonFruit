/** Binary min-heap of (key, value) pairs for grid Dijkstra; stale entries are skipped by the caller. */
export class MinHeap {
    private keys = new Float64Array(256);
    private vals = new Int32Array(256);
    size = 0;

    clear(): void {
        this.size = 0;
    }

    push(key: number, val: number): void {
        if (this.size === this.keys.length) {
            const k = new Float64Array(this.size * 2);
            k.set(this.keys);
            this.keys = k;
            const v = new Int32Array(this.size * 2);
            v.set(this.vals);
            this.vals = v;
        }
        let i = this.size++;
        const keys = this.keys, vals = this.vals;
        while (i > 0) {
            const p = (i - 1) >> 1;
            if (keys[p] <= key) break;
            keys[i] = keys[p];
            vals[i] = vals[p];
            i = p;
        }
        keys[i] = key;
        vals[i] = val;
    }

    /** Key of the top entry. */
    topKey(): number {
        return this.keys[0];
    }

    /** Remove the top entry and return its value. */
    pop(): number {
        const keys = this.keys, vals = this.vals;
        const out = vals[0];
        const n = --this.size;
        if (n === 0) return out;
        const key = keys[n], val = vals[n];
        let i = 0;
        for (;;) {
            let c = 2 * i + 1;
            if (c >= n) break;
            if (c + 1 < n && keys[c + 1] < keys[c]) c++;
            if (keys[c] >= key) break;
            keys[i] = keys[c];
            vals[i] = vals[c];
            i = c;
        }
        keys[i] = key;
        vals[i] = val;
        return out;
    }
}
