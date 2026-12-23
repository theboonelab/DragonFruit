/**
 * Mesh-side inputs of the checker (DEFINITIONS.md "Surface and fresh pixels", rule (a)):
 * the down-facing surface of every layer as pixel records, and the mesh's local minima.
 */
import { layerOfZ, type LayerStack } from '../layerStack';

/** Down-facing surface pixels bucketed by layer: records start[k]..start[k+1]-1 belong to layer k. */
export interface SurfaceRecords {
    start: Int32Array;
    /** row * width + col */
    pix: Int32Array;
    /** Plane z of the triangle at the pixel centre. */
    z: Float32Array;
    /** Angle from level, degrees. */
    alpha: Float32Array;
}

class Grow {
    layer = new Int32Array(4096);
    pix = new Int32Array(4096);
    z = new Float32Array(4096);
    alpha = new Float32Array(4096);
    length = 0;
    push(layer: number, pix: number, z: number, alpha: number): void {
        if (this.length === this.layer.length) {
            const n = this.length * 2;
            const l = new Int32Array(n); l.set(this.layer); this.layer = l;
            const p = new Int32Array(n); p.set(this.pix); this.pix = p;
            const zz = new Float32Array(n); zz.set(this.z); this.z = zz;
            const a = new Float32Array(n); a.set(this.alpha); this.alpha = a;
        }
        const i = this.length++;
        this.layer[i] = layer;
        this.pix[i] = pix;
        this.z[i] = z;
        this.alpha[i] = alpha;
    }
}

/**
 * Every pixel centre under a down-facing triangle (n_z < 0), filed under the layer whose
 * slab holds the triangle's plane z there. Centres on a shared edge are listed once per triangle.
 */
export function downFacingRecords(positions: Float32Array, s: LayerStack): SurfaceRecords {
    const px = s.pxMm, ox = s.originXMm, oy = s.originYMaxMm, W = s.width, H = s.height;
    const rec = new Grow();
    for (let o = 0; o + 8 < positions.length; o += 9) {
        const x0 = positions[o], y0 = positions[o + 1], z0 = positions[o + 2];
        const x1 = positions[o + 3], y1 = positions[o + 4], z1 = positions[o + 5];
        const x2 = positions[o + 6], y2 = positions[o + 7], z2 = positions[o + 8];
        const ux = x1 - x0, uy = y1 - y0, uz = z1 - z0;
        const vx = x2 - x0, vy = y2 - y0, vz = z2 - z0;
        const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
        if (!(nz < 0)) continue;
        const len = Math.hypot(nx, ny, nz);
        const alpha = (Math.acos(Math.min(1, -nz / len)) * 180) / Math.PI;
        const c0 = Math.max(0, Math.ceil((Math.min(x0, x1, x2) - ox) / px - 0.5));
        const c1 = Math.min(W - 1, Math.floor((Math.max(x0, x1, x2) - ox) / px - 0.5));
        const r0 = Math.max(0, Math.ceil((oy - Math.max(y0, y1, y2)) / px - 0.5));
        const r1 = Math.min(H - 1, Math.floor((oy - Math.min(y0, y1, y2)) / px - 0.5));
        for (let r = r0; r <= r1; r++) {
            const y = oy - (r + 0.5) * px;
            for (let c = c0; c <= c1; c++) {
                const x = ox + (c + 0.5) * px;
                // n_z < 0: the projection winds clockwise, so inside means every edge function ≤ 0.
                if ((x1 - x0) * (y - y0) - (y1 - y0) * (x - x0) > 0) continue;
                if ((x2 - x1) * (y - y1) - (y2 - y1) * (x - x1) > 0) continue;
                if ((x0 - x2) * (y - y2) - (y0 - y2) * (x - x2) > 0) continue;
                const z = z0 - (nx * (x - x0) + ny * (y - y0)) / nz;
                rec.push(layerOfZ(s, z), r * W + c, z, alpha);
            }
        }
    }
    const n = rec.length;
    const start = new Int32Array(s.layerCount + 1);
    for (let i = 0; i < n; i++) start[rec.layer[i] + 1]++;
    for (let k = 0; k < s.layerCount; k++) start[k + 1] += start[k];
    const fill = start.slice(0, s.layerCount);
    const pix = new Int32Array(n), z = new Float32Array(n), alpha = new Float32Array(n);
    for (let i = 0; i < n; i++) {
        const j = fill[rec.layer[i]]++;
        pix[j] = rec.pix[i];
        z[j] = rec.z[i];
        alpha[j] = rec.alpha[i];
    }
    return { start, pix, z, alpha };
}

export interface MeshMinimum { x: number; y: number; z: number }

/**
 * Vertices (welded at 1e-4 mm) lower than every edge-neighbour by more than 1e-4 mm, sorted by z, x, y;
 * without dimple floors (the summed face normals around the vertex point up: solid below).
 */
export function meshMinima(positions: Float32Array): MeshMinimum[] {
    const ids = new Map<string, number>();
    const vx: number[] = [], vy: number[] = [], vz: number[] = [], nbrMin: number[] = [], upSum: number[] = [];
    const tri = [0, 0, 0];
    for (let o = 0; o + 8 < positions.length; o += 9) {
        for (let j = 0; j < 3; j++) {
            const x = positions[o + j * 3], y = positions[o + j * 3 + 1], z = positions[o + j * 3 + 2];
            const key = `${Math.round(x * 1e4)},${Math.round(y * 1e4)},${Math.round(z * 1e4)}`;
            let id = ids.get(key);
            if (id === undefined) {
                id = vx.length;
                ids.set(key, id);
                vx.push(x); vy.push(y); vz.push(z); nbrMin.push(Infinity); upSum.push(0);
            }
            tri[j] = id;
        }
        for (let j = 0; j < 3; j++) {
            const a = tri[j], b = tri[(j + 1) % 3];
            if (a === b) continue;
            if (vz[b] < nbrMin[a]) nbrMin[a] = vz[b];
            if (vz[a] < nbrMin[b]) nbrMin[b] = vz[a];
        }
        // z of (v1 − v0) × (v2 − v0), not normalised: each face weighs by its area.
        const nz = (positions[o + 3] - positions[o]) * (positions[o + 7] - positions[o + 1])
            - (positions[o + 4] - positions[o + 1]) * (positions[o + 6] - positions[o]);
        upSum[tri[0]] += nz;
        if (tri[1] !== tri[0]) upSum[tri[1]] += nz;
        if (tri[2] !== tri[0] && tri[2] !== tri[1]) upSum[tri[2]] += nz;
    }
    const out: MeshMinimum[] = [];
    for (let i = 0; i < vx.length; i++) {
        if (nbrMin[i] !== Infinity && vz[i] < nbrMin[i] - 1e-4 && upSum[i] <= 0) out.push({ x: vx[i], y: vy[i], z: vz[i] });
    }
    out.sort((a, b) => a.z - b.z || a.x - b.x || a.y - b.y);
    return out;
}
