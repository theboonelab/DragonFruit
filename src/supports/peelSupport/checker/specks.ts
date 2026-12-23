/**
 * Specks (DEFINITIONS.md "Regions, parents, bodies"): how layer k joins up through layer k+1,
 * on pixel runs. Links are 8-connectivity inside layer k+1 and parent links (Chebyshev 1)
 * between the two layers.
 */

export interface NextLayerJoins {
    /** Per group of layer k: its component also holds an old group other than itself. */
    joinsOld: Uint8Array;
    /** Per run of layer k+1: its region has a parent in layer k. */
    parented: Uint8Array;
}

/**
 * `groupOf[i]` = group (0..groups−1) of layer-k run i, `old[g]` = group g counts as held
 * material (older, or tipped); `rows` / `nextRows` = per-row run offsets (row r's runs are rows[r]..rows[r+1]−1).
 */
export function nextLayerJoins(
    runs: Int32Array, rows: Int32Array, groupOf: ArrayLike<number>, groups: number, old: Uint8Array,
    next: Int32Array, nextRows: Int32Array, height: number,
): NextLayerJoins {
    const nNext = next.length / 3;
    const uf = new Int32Array(groups + nNext);
    for (let i = 0; i < uf.length; i++) uf[i] = i;
    const find = (x: number): number => {
        while (uf[x] !== x) { uf[x] = uf[uf[x]]; x = uf[x]; }
        return x;
    };
    const union = (a: number, b: number): void => {
        const ra = find(a), rb = find(b);
        if (ra !== rb) uf[Math.max(ra, rb)] = Math.min(ra, rb);
    };
    for (let j = 0; j < nNext; j++) {
        const r = next[j * 3], x0 = next[j * 3 + 1], x1 = next[j * 3 + 2];
        if (r > 0) {
            for (let i = nextRows[r - 1]; i < nextRows[r]; i++) {
                if (next[i * 3 + 1] > x1) break;
                if (x0 <= next[i * 3 + 2]) union(groups + j, groups + i);
            }
        }
        for (let pr = Math.max(0, r - 1); pr <= Math.min(height - 1, r + 1); pr++) {
            for (let i = rows[pr]; i < rows[pr + 1]; i++) {
                if (runs[i * 3 + 1] > x1) break;
                if (x0 <= runs[i * 3 + 2]) union(groups + j, groupOf[i]);
            }
        }
    }
    const oldIn = new Int32Array(groups + nNext);
    for (let g = 0; g < groups; g++) if (old[g]) oldIn[find(g)]++;
    const joinsOld = new Uint8Array(groups);
    for (let g = 0; g < groups; g++) joinsOld[g] = oldIn[find(g)] - old[g] > 0 ? 1 : 0;
    // A layer-(k+1) region joins a group only through a parent link; the smallest id is the root.
    const parented = new Uint8Array(nNext);
    for (let j = 0; j < nNext; j++) parented[j] = find(groups + j) < groups ? 1 : 0;
    return { joinsOld, parented };
}
