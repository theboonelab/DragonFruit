/**
 * Layer stack: the model's solid cross-section on every print layer, as pixel runs.
 *
 * The input both the peel-aware planner and its checker read (DEFINITIONS.md
 * "Layer stack geometry"). Built here from the world-space mesh with a
 * nonzero-winding scanline fill over ALL loops of a slice at once, so holes stay
 * holes (a cup's interior, a hollow part's cavity). The native island scan
 * (`run_island_scan_native`) fills every slice loop on its own and ORs them,
 * which turns every hole solid — unusable for suction cups and tube areas.
 */
import * as THREE from 'three';

export interface LayerStack {
    pxMm: number;
    layerHeightMm: number;
    /** Z of the model's lowest point; layer k is centred on zBase + (k + 0.5)·h. */
    zBaseMm: number;
    /** World X of column 0's left edge. */
    originXMm: number;
    /** World Y of row 0's top edge; rows grow toward −Y. */
    originYMaxMm: number;
    width: number;
    height: number;
    layerCount: number;
    /** Per layer: (row, x0, x1) triples, x1 exclusive, sorted by row then x0, never touching. */
    runs: Int32Array[];
    /** The model's lowest point is on the plate (within half a layer), so layer 0 is plate contact. */
    onPlate: boolean;
}

export function layerMidZ(s: LayerStack, k: number): number {
    return s.zBaseMm + (k + 0.5) * s.layerHeightMm;
}

/** The first layer whose sample plane lies above `z` — where material over a surface at `z` starts. */
export function layerOfZ(s: LayerStack, z: number): number {
    const k = Math.floor((z - s.zBaseMm) / s.layerHeightMm + 0.5);
    return Math.max(0, Math.min(s.layerCount - 1, k));
}

export function pixelCenterX(s: LayerStack, col: number): number {
    return s.originXMm + (col + 0.5) * s.pxMm;
}

export function pixelCenterY(s: LayerStack, row: number): number {
    return s.originYMaxMm - (row + 0.5) * s.pxMm;
}

export function colOfX(s: LayerStack, x: number): number {
    return Math.floor((x - s.originXMm) / s.pxMm);
}

export function rowOfY(s: LayerStack, y: number): number {
    return Math.floor((s.originYMaxMm - y) / s.pxMm);
}

/** Write 1 into `out[row * width + col]` for every solid pixel of layer k. */
export function paintLayer(s: LayerStack, k: number, out: Uint8Array, value = 1): void {
    const r = s.runs[k];
    const w = s.width;
    for (let i = 0; i < r.length; i += 3) {
        const base = r[i] * w;
        out.fill(value, base + r[i + 1], base + r[i + 2]);
    }
}

export function layerPixelCount(s: LayerStack, k: number): number {
    const r = s.runs[k];
    let n = 0;
    for (let i = 0; i < r.length; i += 3) n += r[i + 2] - r[i + 1];
    return n;
}

/** World-space, non-indexed triangle soup (9 floats per triangle) of a posed mesh. */
export function worldSoupFromMesh(mesh: THREE.Mesh): Float32Array {
    mesh.updateMatrixWorld(true);
    const geometry = mesh.geometry as THREE.BufferGeometry;
    const pos = geometry.getAttribute('position');
    const index = geometry.getIndex();
    const triCount = index ? index.count / 3 : pos.count / 3;
    const out = new Float32Array(triCount * 9);
    const v = new THREE.Vector3();
    const m = mesh.matrixWorld;
    // A mirroring pose flips the winding; swap two corners so normals still point out.
    const order = m.determinant() < 0 ? [0, 2, 1] : [0, 1, 2];
    for (let t = 0; t < triCount; t++) {
        for (let j = 0; j < 3; j++) {
            const vi = index ? index.getX(t * 3 + order[j]) : t * 3 + order[j];
            v.fromBufferAttribute(pos, vi).applyMatrix4(m);
            out[t * 9 + j * 3] = v.x;
            out[t * 9 + j * 3 + 1] = v.y;
            out[t * 9 + j * 3 + 2] = v.z;
        }
    }
    return out;
}

export interface SoupBounds {
    minX: number; minY: number; minZ: number;
    maxX: number; maxY: number; maxZ: number;
}

export function soupBounds(positions: Float32Array): SoupBounds {
    const b = { minX: Infinity, minY: Infinity, minZ: Infinity, maxX: -Infinity, maxY: -Infinity, maxZ: -Infinity };
    for (let i = 0; i < positions.length; i += 3) {
        const x = positions[i], y = positions[i + 1], z = positions[i + 2];
        if (x < b.minX) b.minX = x; if (x > b.maxX) b.maxX = x;
        if (y < b.minY) b.minY = y; if (y > b.maxY) b.maxY = y;
        if (z < b.minZ) b.minZ = z; if (z > b.maxZ) b.maxZ = z;
    }
    return b;
}

class GrowF64 {
    data = new Float64Array(1024);
    length = 0;
    push(v: number): void {
        if (this.length === this.data.length) {
            const next = new Float64Array(this.data.length * 2);
            next.set(this.data);
            this.data = next;
        }
        this.data[this.length++] = v;
    }
}

export interface RasterizeOptions {
    pxMm: number;
    layerHeightMm: number;
    /** Pad the grid by this many pixels on every side (default 2). */
    padPx?: number;
    /** Layer 0 starts here instead of at the soup's lowest point (e.g. 0 = the plate). */
    zBaseMm?: number;
    /** Slice only this many layers (default: up to the soup's top). */
    layerCount?: number;
}

/**
 * Rasterize a world-space triangle soup into a layer stack. Each layer samples the
 * plane at its mid-height; a pixel is solid when its centre has nonzero winding
 * (crossing sign from the triangle normal's X component, normals by vertex winding).
 */
export function rasterizeSoup(positions: Float32Array, opts: RasterizeOptions): LayerStack {
    const px = opts.pxMm;
    const h = opts.layerHeightMm;
    const pad = opts.padPx ?? 2;
    const b = soupBounds(positions);
    const triCount = positions.length / 9;
    if (triCount === 0 || !Number.isFinite(b.minZ)) {
        throw new Error('The model has no triangles - nothing to support (rasterizeSoup: empty mesh).');
    }
    const originX = b.minX - pad * px;
    const originYMax = b.maxY + pad * px;
    const width = Math.max(1, Math.ceil((b.maxX - b.minX) / px) + 2 * pad);
    const height = Math.max(1, Math.ceil((b.maxY - b.minY) / px) + 2 * pad);
    const zBase = opts.zBaseMm ?? b.minZ;
    const layerCount = opts.layerCount ?? Math.max(1, Math.ceil((b.maxZ - zBase) / h - 1e-9));

    // Per-triangle z range and winding sign, triangles sorted by zmin for the sweep.
    const zmin = new Float64Array(triCount);
    const zmax = new Float64Array(triCount);
    const wind = new Int8Array(triCount);
    for (let t = 0; t < triCount; t++) {
        const o = t * 9;
        const z0 = positions[o + 2], z1 = positions[o + 5], z2 = positions[o + 8];
        zmin[t] = Math.min(z0, z1, z2);
        zmax[t] = Math.max(z0, z1, z2);
        const e1y = positions[o + 4] - positions[o + 1], e1z = z1 - z0;
        const e2y = positions[o + 7] - positions[o + 1], e2z = z2 - z0;
        const nx = e1y * e2z - e1z * e2y;
        wind[t] = nx < 0 ? 1 : nx > 0 ? -1 : 0;
    }
    const order = new Int32Array(triCount);
    for (let t = 0; t < triCount; t++) order[t] = t;
    order.sort((a, c) => zmin[a] - zmin[c]);

    let active: number[] = [];
    let next = 0;
    const runs: Int32Array[] = new Array(layerCount);
    const crossRow = new GrowF64();
    const crossCol = new GrowF64();
    const crossW = new GrowF64();
    const rowCount = new Int32Array(height + 1);
    let sortedIdx = new Int32Array(1024);

    for (let k = 0; k < layerCount; k++) {
        const zs = zBase + (k + 0.5) * h;
        while (next < triCount && zmin[order[next]] <= zs) active.push(order[next++]);
        active = active.filter((t) => zmax[t] > zs);
        crossRow.length = 0; crossCol.length = 0; crossW.length = 0;

        for (const t of active) {
            const w = wind[t];
            if (w === 0) continue;
            const o = t * 9;
            // The two edges whose endpoints straddle zs (below = z <= zs).
            let ax = 0, ay = 0, bx = 0, by = 0, found = 0;
            for (let e = 0; e < 3; e++) {
                const i0 = o + e * 3, i1 = o + ((e + 1) % 3) * 3;
                const za = positions[i0 + 2], zb = positions[i1 + 2];
                if ((za <= zs) === (zb <= zs)) continue;
                const f = (zs - za) / (zb - za);
                const x = positions[i0] + f * (positions[i1] - positions[i0]);
                const y = positions[i0 + 1] + f * (positions[i1 + 1] - positions[i0 + 1]);
                if (found === 0) { ax = x; ay = y; } else { bx = x; by = y; }
                found++;
            }
            if (found !== 2) continue;
            const ra = (originYMax - ay) / px - 0.5;
            const rb = (originYMax - by) / px - 0.5;
            if (ra === rb) continue;
            const lo = Math.min(ra, rb), hi = Math.max(ra, rb);
            const r0 = Math.max(0, Math.ceil(lo));
            const r1 = Math.min(height - 1, Math.ceil(hi) - 1);
            for (let r = r0; r <= r1; r++) {
                const f = (r - ra) / (rb - ra);
                const x = ax + f * (bx - ax);
                crossRow.push(r);
                crossCol.push((x - originX) / px - 0.5);
                crossW.push(w);
            }
        }

        // Counting sort by row, then insertion sort by column inside each row.
        const n = crossRow.length;
        rowCount.fill(0);
        for (let i = 0; i < n; i++) rowCount[crossRow.data[i] + 1]++;
        for (let r = 0; r < height; r++) rowCount[r + 1] += rowCount[r];
        if (sortedIdx.length < n) sortedIdx = new Int32Array(n * 2);
        const fillPos = rowCount.slice(0, height);
        for (let i = 0; i < n; i++) sortedIdx[fillPos[crossRow.data[i]]++] = i;

        const out: number[] = [];
        for (let r = 0; r < height; r++) {
            const s0 = rowCount[r], s1 = rowCount[r + 1];
            if (s1 - s0 < 2) continue;
            for (let i = s0 + 1; i < s1; i++) {
                const v = sortedIdx[i];
                const key = crossCol.data[v];
                let j = i - 1;
                while (j >= s0 && crossCol.data[sortedIdx[j]] > key) { sortedIdx[j + 1] = sortedIdx[j]; j--; }
                sortedIdx[j + 1] = v;
            }
            let winding = 0;
            let runStart = -1, runEnd = -1;
            for (let i = s0; i < s1 - 1; i++) {
                winding += crossW.data[sortedIdx[i]];
                if (winding === 0) continue;
                let c0 = Math.ceil(crossCol.data[sortedIdx[i]]);
                let c1 = Math.ceil(crossCol.data[sortedIdx[i + 1]]);
                if (c0 < 0) c0 = 0;
                if (c1 > width) c1 = width;
                if (c0 >= c1) continue;
                if (runStart >= 0 && c0 <= runEnd) {
                    if (c1 > runEnd) runEnd = c1;
                } else {
                    if (runStart >= 0) out.push(r, runStart, runEnd);
                    runStart = c0; runEnd = c1;
                }
            }
            if (runStart >= 0) out.push(r, runStart, runEnd);
        }
        runs[k] = Int32Array.from(out);
    }

    return {
        pxMm: px,
        layerHeightMm: h,
        zBaseMm: zBase,
        originXMm: originX,
        originYMaxMm: originYMax,
        width,
        height,
        layerCount,
        runs,
        onPlate: zBase <= 0.5 * h,
    };
}

/** Distance (mm, exact) from every pixel centre to the nearest solid pixel centre of layer k; Infinity when the layer is empty. */
export function distanceToLayer(s: LayerStack, k: number): Float32Array {
    const W = s.width, H = s.height;
    const FAR = 1e12;
    const f = new Float64Array(W * H).fill(FAR);
    const runs = s.runs[k];
    for (let i = 0; i < runs.length; i += 3) f.fill(0, runs[i] * W + runs[i + 1], runs[i] * W + runs[i + 2]);
    // Lower envelope of parabolas, columns then rows.
    const n = Math.max(W, H);
    const v = new Int32Array(n), zz = new Float64Array(n + 1), g = new Float64Array(n);
    const line = (at: number, step: number, len: number) => {
        for (let i = 0; i < len; i++) g[i] = f[at + i * step];
        let j = 0;
        v[0] = 0; zz[0] = -Infinity; zz[1] = Infinity;
        for (let q = 1; q < len; q++) {
            let x = (g[q] + q * q - g[v[j]] - v[j] * v[j]) / (2 * (q - v[j]));
            while (x <= zz[j]) { j--; x = (g[q] + q * q - g[v[j]] - v[j] * v[j]) / (2 * (q - v[j])); }
            v[++j] = q; zz[j] = x; zz[j + 1] = Infinity;
        }
        j = 0;
        for (let q = 0; q < len; q++) {
            while (zz[j + 1] < q) j++;
            f[at + q * step] = Math.min(FAR, (q - v[j]) * (q - v[j]) + g[v[j]]);
        }
    };
    for (let c = 0; c < W; c++) line(c, W, H);
    for (let r = 0; r < H; r++) line(r * W, 1, W);
    return Float32Array.from(f, (d) => (d >= FAR ? Infinity : Math.sqrt(d) * s.pxMm));
}
