/**
 * Layer graph (DEFINITIONS.md "Regions, parents, bodies" and "Suction"), planner side.
 *
 * Everything is computed on pixel runs, never per pixel, so a tall part costs
 * O(runs) per layer. Bodies use a partially persistent union-find: each region's
 * parent pointer is set once, stamped with the layer it happened on, so the body
 * a region belonged to at any later layer k is a walk over links stamped ≤ k.
 */
import { type LayerStack } from './layerStack';
import { SPECK_ISLAND_MAX_MM2 } from './params';

export interface Region {
    id: number;
    layer: number;
    /** Pixel count. */
    n: number;
    /** Sums over pixel centres (world mm): x, y, x², y², xy. */
    sx: number; sy: number; sxx: number; syy: number; sxy: number;
    minCol: number; maxCol: number; minRow: number; maxRow: number;
    /** Region ids in layer − 1 whose pixels touch this one (3×3 neighbourhood). */
    parents: number[];
    /** Layer-0 region of a part standing on the plate. */
    plate: boolean;
    /** No parent and not plate contact: printed in thin air. */
    island: boolean;
}

export interface Hole {
    id: number;
    layer: number;
    /** Region that surrounds it. */
    region: number;
    n: number;
    sx: number; sy: number;
    /** Closed toward the plate (no vent): a suction cup at this layer. */
    sealed: boolean;
    /** Suction-cup chain id (holes linked through the layers below), −1 when not sealed. */
    chain: number;
}

export interface LayerGraph {
    stack: LayerStack;
    regions: Region[];
    /** Regions of layer k are ids layerFirstRegion[k] .. layerFirstRegion[k + 1] − 1. */
    layerFirstRegion: Int32Array;
    /** Per layer, the region id of each run (index = triple index / 3). */
    runRegion: Int32Array[];
    /** Per layer, index of the first run triple of each row (length height + 1, in triples). */
    rowStart: Int32Array[];
    holes: Hole[];
    /** Hole ids per layer. */
    layerHoles: number[][];
    /** Persistent union-find over regions. */
    ufParent: Int32Array;
    ufTime: Int32Array;
}

/** Body (root region id) region `id` belongs to once layer k is printed (k ≥ region layer). */
export function bodyAt(g: LayerGraph, id: number, k: number): number {
    let x = id;
    while (g.ufParent[x] !== x && g.ufTime[x] <= k) x = g.ufParent[x];
    return x;
}

export function regionArea(g: LayerGraph, r: Region): number {
    return r.n * g.stack.pxMm * g.stack.pxMm;
}

function buildRowStart(runs: Int32Array, height: number): Int32Array {
    const rs = new Int32Array(height + 1);
    const n = runs.length / 3;
    let i = 0;
    for (let row = 0; row <= height; row++) {
        while (i < n && runs[i * 3] < row) i++;
        rs[row] = i;
    }
    return rs;
}

function ufFind(par: Int32Array, i: number): number {
    while (par[i] !== i) { par[i] = par[par[i]]; i = par[i]; }
    return i;
}

/** Sum of (c + 0.5) and (c + 0.5)² for c in [a, b). */
function colSums(a: number, b: number): [number, number] {
    const s1 = (b * b - a * a) / 2;
    // Σ (c + ½)² = Σ c² + Σ c + n/4
    const sq = (m: number) => ((m - 1) * m * (2 * m - 1)) / 6; // Σ_{c<m} c²
    const s2 = sq(b) - sq(a) + (b * (b - 1) - a * (a - 1)) / 2 + (b - a) / 4;
    return [s1, s2];
}

export function buildLayerGraph(stack: LayerStack): LayerGraph {
    const { width: W, height: H, layerCount: L, pxMm: px, originXMm: ox, originYMaxMm: oy } = stack;
    const regions: Region[] = [];
    const layerFirstRegion = new Int32Array(L + 1);
    const runRegion: Int32Array[] = new Array(L);
    const rowStart: Int32Array[] = new Array(L);
    const ufParent: number[] = [];
    const ufTime: number[] = [];
    const ufSize: number[] = [];
    const holes: Hole[] = [];
    const layerHoles: number[][] = new Array(L);
    let chainCount = 0;

    // Previous layer's gap runs (row, a, b), their component and that component's status.
    let prevGaps: Int32Array = new Int32Array(0);
    let prevGapRowStart: Int32Array = new Int32Array(H + 1);
    let prevGapComp: Int32Array = new Int32Array(0);
    let prevCompExterior: boolean[] = [];
    let prevCompHole: number[] = []; // hole id per component, −1 for exterior

    const rootOf = (i: number): number => { while (ufParent[i] !== i) i = ufParent[i]; return i; };
    const union = (a: number, b: number, t: number) => {
        let ra = rootOf(a), rb = rootOf(b);
        if (ra === rb) return;
        if (ufSize[ra] < ufSize[rb] || (ufSize[ra] === ufSize[rb] && ra > rb)) { const s = ra; ra = rb; rb = s; }
        ufParent[rb] = ra; ufTime[rb] = t; ufSize[ra] += ufSize[rb];
    };

    for (let k = 0; k < L; k++) {
        const runs = stack.runs[k];
        const nRuns = runs.length / 3;
        const rs = buildRowStart(runs, H);
        rowStart[k] = rs;

        // ── Regions: 8-connected components of runs ─────────────────────
        const par = new Int32Array(nRuns);
        for (let i = 0; i < nRuns; i++) par[i] = i;
        for (let i = 0; i < nRuns; i++) {
            const row = runs[i * 3];
            if (row === 0) continue;
            const a = runs[i * 3 + 1], b = runs[i * 3 + 2];
            for (let j = rs[row - 1]; j < rs[row]; j++) {
                const pa = runs[j * 3 + 1], pb = runs[j * 3 + 2];
                if (pa < b + 1 && pb > a - 1) {
                    const ri = ufFind(par, i), rj = ufFind(par, j);
                    if (ri !== rj) par[Math.max(ri, rj)] = Math.min(ri, rj);
                }
            }
        }
        const first = regions.length;
        layerFirstRegion[k] = first;
        const rr = new Int32Array(nRuns);
        const localId = new Int32Array(nRuns).fill(-1);
        for (let i = 0; i < nRuns; i++) {
            const root = ufFind(par, i);
            if (localId[root] < 0) {
                localId[root] = regions.length;
                regions.push({
                    id: regions.length, layer: k, n: 0, sx: 0, sy: 0, sxx: 0, syy: 0, sxy: 0,
                    minCol: Infinity, maxCol: -Infinity, minRow: Infinity, maxRow: -Infinity,
                    parents: [], plate: k === 0 && stack.onPlate, island: false,
                });
                ufParent.push(regions.length - 1); ufTime.push(-1); ufSize.push(1);
            }
            const id = localId[root];
            rr[i] = id;
            const reg = regions[id];
            const row = runs[i * 3], a = runs[i * 3 + 1], b = runs[i * 3 + 2];
            const n = b - a;
            const y = oy - (row + 0.5) * px;
            const [c1, c2] = colSums(a, b);
            const sx = n * ox + px * c1;
            const sxx = n * ox * ox + 2 * ox * px * c1 + px * px * c2;
            reg.n += n; reg.sx += sx; reg.sy += n * y; reg.sxx += sxx; reg.syy += n * y * y; reg.sxy += y * sx;
            if (a < reg.minCol) reg.minCol = a;
            if (b - 1 > reg.maxCol) reg.maxCol = b - 1;
            if (row < reg.minRow) reg.minRow = row;
            if (row > reg.maxRow) reg.maxRow = row;
        }
        runRegion[k] = rr;

        // ── Parent links to layer k − 1 (3×3 neighbourhood) ──────────────
        if (k > 0) {
            const pr = stack.runs[k - 1];
            const prs = rowStart[k - 1];
            const prr = runRegion[k - 1];
            for (let i = 0; i < nRuns; i++) {
                const row = runs[i * 3], a = runs[i * 3 + 1], b = runs[i * 3 + 2];
                const reg = regions[rr[i]];
                for (let dr = -1; dr <= 1; dr++) {
                    const r2 = row + dr;
                    if (r2 < 0 || r2 >= H) continue;
                    for (let j = prs[r2]; j < prs[r2 + 1]; j++) {
                        if (pr[j * 3 + 1] < b + 1 && pr[j * 3 + 2] > a - 1) {
                            const p = prr[j];
                            if (!reg.parents.includes(p)) reg.parents.push(p);
                        }
                    }
                }
            }
        }
        for (let id = first; id < regions.length; id++) {
            const reg = regions[id];
            reg.parents.sort((a, b) => a - b);
            reg.island = reg.parents.length === 0 && !reg.plate;
            for (const p of reg.parents) union(id, p, k);
        }

        // ── Gap runs (complement), 4-connected components, holes ─────────
        const gaps: number[] = [];
        for (let row = 0; row < H; row++) {
            let x = 0;
            for (let i = rs[row]; i < rs[row + 1]; i++) {
                const a = runs[i * 3 + 1], b = runs[i * 3 + 2];
                if (a > x) gaps.push(row, x, a);
                x = b;
            }
            if (x < W) gaps.push(row, x, W);
        }
        const g = Int32Array.from(gaps);
        const nG = g.length / 3;
        const grs = buildRowStart(g, H);
        const gpar = new Int32Array(nG);
        for (let i = 0; i < nG; i++) gpar[i] = i;
        for (let i = 0; i < nG; i++) {
            const row = g[i * 3];
            if (row === 0) continue;
            const a = g[i * 3 + 1], b = g[i * 3 + 2];
            for (let j = grs[row - 1]; j < grs[row]; j++) {
                if (g[j * 3 + 1] < b && g[j * 3 + 2] > a) {
                    const ri = ufFind(gpar, i), rj = ufFind(gpar, j);
                    if (ri !== rj) gpar[Math.max(ri, rj)] = Math.min(ri, rj);
                }
            }
        }
        const comp = new Int32Array(nG);
        const compIndex = new Map<number, number>();
        const compExterior: boolean[] = [];
        const compStats: Array<{ n: number; sx: number; sy: number; host: number; preds: Set<number> }> = [];
        for (let i = 0; i < nG; i++) {
            const root = ufFind(gpar, i);
            let c = compIndex.get(root);
            if (c === undefined) {
                c = compExterior.length;
                compIndex.set(root, c);
                compExterior.push(false);
                compStats.push({ n: 0, sx: 0, sy: 0, host: -1, preds: new Set() });
            }
            comp[i] = c;
            const row = g[i * 3], a = g[i * 3 + 1], b = g[i * 3 + 2];
            if (row === 0 || row === H - 1 || a === 0 || b === W) compExterior[c] = true;
            const st = compStats[c];
            const n = b - a;
            st.n += n;
            st.sx += n * ox + px * colSums(a, b)[0];
            st.sy += n * (oy - (row + 0.5) * px);
            if (st.host < 0 && a > 0) {
                // The solid run ending at column a in this row.
                for (let j = rs[row]; j < rs[row + 1]; j++) {
                    if (runs[j * 3 + 2] === a) { st.host = rr[j]; break; }
                }
            }
            if (k > 0) {
                for (let j = prevGapRowStart[row]; j < prevGapRowStart[row + 1]; j++) {
                    if (prevGaps[j * 3 + 1] < b && prevGaps[j * 3 + 2] > a) st.preds.add(prevGapComp[j]);
                }
            }
        }
        const compHole: number[] = new Array(compExterior.length).fill(-1);
        layerHoles[k] = [];
        for (let c = 0; c < compExterior.length; c++) {
            if (compExterior[c]) continue;
            const st = compStats[c];
            let sealed: boolean;
            let chain = -1;
            if (k === 0) {
                sealed = stack.onPlate;
            } else {
                sealed = true;
                for (const p of st.preds) {
                    if (prevCompExterior[p]) { sealed = false; break; }
                    const ph = holes[prevCompHole[p]];
                    if (!ph.sealed) { sealed = false; break; }
                    if (chain < 0) chain = ph.chain;
                }
            }
            if (sealed && chain < 0) chain = chainCount++;
            const hole: Hole = {
                id: holes.length, layer: k, region: st.host, n: st.n, sx: st.sx, sy: st.sy,
                sealed, chain: sealed ? chain : -1,
            };
            holes.push(hole);
            layerHoles[k].push(hole.id);
            compHole[c] = hole.id;
        }
        prevGaps = g;
        prevGapRowStart = grs;
        prevGapComp = comp;
        prevCompExterior = compExterior;
        prevCompHole = compHole;
    }
    layerFirstRegion[L] = regions.length;

    return {
        stack, regions, layerFirstRegion, runRegion, rowStart, holes, layerHoles,
        ufParent: Int32Array.from(ufParent),
        ufTime: Int32Array.from(ufTime),
    };
}

/** A small start and what its body one layer up also holds of its own layer. */
export interface SmallStart {
    /** A region with a parent: older material. */
    old: boolean;
    /** Island regions, which count once a grounded tip is attached to them. */
    islands: number[];
}

/**
 * Speck candidates (DEFINITIONS.md "Regions, parents, bodies"): island regions of at most
 * SPECK_ISLAND_MAX_MM2 whose body one layer up also holds another region of their layer.
 * Layer-k regions are joined through the parent lists of layer k + 1.
 */
export function smallStarts(g: LayerGraph): Map<number, SmallStart> {
    const out = new Map<number, SmallStart>();
    const { regions, layerFirstRegion: first } = g;
    const pa = g.stack.pxMm * g.stack.pxMm;
    for (let k = 0; k + 1 < g.stack.layerCount; k++) {
        const a = first[k], b = first[k + 1];
        const cand: number[] = [];
        for (let id = a; id < b; id++) if (regions[id].island && regions[id].n * pa <= SPECK_ISLAND_MAX_MM2 + 1e-9) cand.push(id);
        if (cand.length === 0) continue;
        const par = new Int32Array(b - a);
        for (let i = 0; i < par.length; i++) par[i] = i;
        for (let id = b; id < first[k + 2]; id++) {
            const ps = regions[id].parents;
            for (let i = 1; i < ps.length; i++) {
                const ri = ufFind(par, ps[0] - a), rj = ufFind(par, ps[i] - a);
                if (ri !== rj) par[Math.max(ri, rj)] = Math.min(ri, rj);
            }
        }
        const groups = new Map<number, SmallStart>();
        for (let id = a; id < b; id++) {
            const root = ufFind(par, id - a);
            const joined = groups.get(root) ?? { old: false, islands: [] };
            if (regions[id].island) joined.islands.push(id); else joined.old = true;
            groups.set(root, joined);
        }
        for (const id of cand) {
            const joined = groups.get(ufFind(par, id - a))!;
            const islands = joined.islands.filter((q) => q !== id);
            if (joined.old || islands.length > 0) out.set(id, { old: joined.old, islands });
        }
    }
    return out;
}

/** Region id at pixel (col, row) of layer k, or −1. */
export function regionAtPixel(g: LayerGraph, k: number, col: number, row: number): number {
    const s = g.stack;
    if (k < 0 || k >= s.layerCount || row < 0 || row >= s.height || col < 0 || col >= s.width) return -1;
    const runs = s.runs[k];
    const rs = g.rowStart[k];
    for (let j = rs[row]; j < rs[row + 1]; j++) {
        if (runs[j * 3 + 1] <= col && col < runs[j * 3 + 2]) return g.runRegion[k][j];
        if (runs[j * 3 + 1] > col) break;
    }
    return -1;
}
