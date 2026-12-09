/**
 * Non-solid pixels of one layer as row gaps, grouped into 4-connected components
 * (DEFINITIONS.md rule (h)). Rows outside the layer's solid row range are empty and
 * belong to the one component that touches the grid border.
 */

export interface LayerGaps {
    /** Explicit rows; rows outside are empty. minRow > maxRow for an empty layer. */
    minRow: number;
    maxRow: number;
    /** Gaps of row r are rowStart[r - minRow]..rowStart[r - minRow + 1] - 1. */
    rowStart: Int32Array;
    g0: Int32Array;
    /** Exclusive. */
    g1: Int32Array;
    /** Triple index of the solid run just left of the gap, -1 at column 0. */
    leftRun: Int32Array;
    comp: Int32Array;
    compCount: number;
    /** Per component: touches the first/last row or column. */
    border: Uint8Array;
    /** Per component: pixel count, sums of pixel-centre column and row, first gap. */
    n: Float64Array;
    sumCol: Float64Array;
    sumRow: Float64Array;
    firstGap: Int32Array;
    /** Per component: sealed-hole id, -1 when not a sealed hole (set by the caller). */
    sealed: Int32Array;
}

/** `runRows[r]..runRows[r + 1] - 1` are the triple indices of row r's runs. */
export function buildLayerGaps(runs: Int32Array, runRows: Int32Array, width: number): LayerGaps {
    const nRuns = runs.length / 3;
    const minRow = nRuns > 0 ? runs[0] : 0;
    const maxRow = nRuns > 0 ? runs[(nRuns - 1) * 3] : -1;
    const rows = Math.max(0, maxRow - minRow + 1);
    const rowStart = new Int32Array(rows + 1);
    const g0: number[] = [], g1: number[] = [], left: number[] = [];
    for (let r = minRow; r <= maxRow; r++) {
        rowStart[r - minRow] = g0.length;
        const a = runRows[r], b = runRows[r + 1];
        if (a === b) { g0.push(0); g1.push(width); left.push(-1); continue; }
        if (runs[a * 3 + 1] > 0) { g0.push(0); g1.push(runs[a * 3 + 1]); left.push(-1); }
        for (let i = a; i < b; i++) {
            const end = runs[i * 3 + 2];
            const next = i + 1 < b ? runs[(i + 1) * 3 + 1] : width;
            if (next > end) { g0.push(end); g1.push(next); left.push(i); }
        }
    }
    rowStart[rows] = g0.length;
    const n = g0.length;

    const uf = new Int32Array(n);
    for (let i = 0; i < n; i++) uf[i] = i;
    const find = (x: number): number => {
        while (uf[x] !== x) { uf[x] = uf[uf[x]]; x = uf[x]; }
        return x;
    };
    for (let ri = 1; ri < rows; ri++) {
        let i = rowStart[ri - 1];
        const iEnd = rowStart[ri];
        let j = rowStart[ri];
        const jEnd = rowStart[ri + 1];
        while (i < iEnd && j < jEnd) {
            if (g0[i] < g1[j] && g0[j] < g1[i]) {
                const a = find(i), b = find(j);
                if (a !== b) uf[Math.max(a, b)] = Math.min(a, b);
            }
            if (g1[i] < g1[j]) i++; else j++;
        }
    }

    const comp = new Int32Array(n);
    const rootComp = new Int32Array(n).fill(-1);
    let compCount = 0;
    for (let i = 0; i < n; i++) {
        const r = find(i);
        if (rootComp[r] < 0) rootComp[r] = compCount++;
        comp[i] = rootComp[r];
    }
    const border = new Uint8Array(compCount);
    const cn = new Float64Array(compCount), sc = new Float64Array(compCount), sr = new Float64Array(compCount);
    const firstGap = new Int32Array(compCount).fill(-1);
    for (let ri = 0; ri < rows; ri++) {
        const r = minRow + ri;
        for (let i = rowStart[ri]; i < rowStart[ri + 1]; i++) {
            const c = comp[i];
            if (firstGap[c] < 0) firstGap[c] = i;
            if (ri === 0 || ri === rows - 1 || g0[i] === 0 || g1[i] === width) border[c] = 1;
            const len = g1[i] - g0[i];
            cn[c] += len;
            sc[c] += ((g0[i] + g1[i] - 1) * len) / 2;
            sr[c] += r * len;
        }
    }
    return {
        minRow, maxRow, rowStart,
        g0: Int32Array.from(g0), g1: Int32Array.from(g1), leftRun: Int32Array.from(left), comp,
        compCount, border, n: cn, sumCol: sc, sumRow: sr, firstGap,
        sealed: new Int32Array(compCount).fill(-1),
    };
}
