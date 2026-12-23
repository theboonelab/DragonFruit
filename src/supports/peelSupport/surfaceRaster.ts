/**
 * Down-facing surface per layer (DEFINITIONS.md "Surface pixels"): the XY
 * projection of every down-facing triangle's part inside layer k's slab
 * [zBase + (k − 0.5)h, zBase + (k + 0.5)h), sampled at pixel centres. Each pixel
 * keeps the lowest surface z there, the triangle and its angle from level.
 * Planner-side; the checker computes its own.
 */
import type { LayerStack } from './layerStack';

export interface SurfaceLayer {
    /** Pixel index row * width + col, ascending. */
    pix: Int32Array;
    /** Surface z at the pixel centre (mm). */
    z: Float32Array;
    /** Triangle index into the soup. */
    tri: Int32Array;
    /** Angle from level (degrees). */
    angle: Float32Array;
}

export interface SurfaceRaster {
    layers: SurfaceLayer[];
    /** Unit outward normal of triangle t: normals[3t..3t+2] (down-facing triangles only; others 0). */
    normals: Float32Array;
}

type V3 = [number, number, number];

function clipBelow(poly: V3[], zc: number, keepBelow: boolean): V3[] {
    const out: V3[] = [];
    for (let i = 0; i < poly.length; i++) {
        const a = poly[i], b = poly[(i + 1) % poly.length];
        const ina = keepBelow ? a[2] <= zc : a[2] >= zc;
        const inb = keepBelow ? b[2] <= zc : b[2] >= zc;
        if (ina) out.push(a);
        if (ina !== inb) {
            const f = (zc - a[2]) / (b[2] - a[2]);
            out.push([a[0] + f * (b[0] - a[0]), a[1] + f * (b[1] - a[1]), zc]);
        }
    }
    return out;
}

/** Rasterize down-facing triangles no steeper than `maxAngleDeg` from level. */
export function rasterizeDownFacing(positions: Float32Array, stack: LayerStack, maxAngleDeg: number): SurfaceRaster {
    const { pxMm: px, layerHeightMm: h, zBaseMm: zb, originXMm: ox, originYMaxMm: oy, width: W, height: H } = stack;
    const L = stack.layerCount;
    const triCount = positions.length / 9;
    const normals = new Float32Array(triCount * 3);
    const cosMax = Math.cos((maxAngleDeg * Math.PI) / 180);
    const maps: Array<Map<number, number>> = Array.from({ length: L }, () => new Map());
    const zs: number[] = [];
    const tris: number[] = [];
    const angles: number[] = [];

    for (let t = 0; t < triCount; t++) {
        const o = t * 9;
        const v0: V3 = [positions[o], positions[o + 1], positions[o + 2]];
        const v1: V3 = [positions[o + 3], positions[o + 4], positions[o + 5]];
        const v2: V3 = [positions[o + 6], positions[o + 7], positions[o + 8]];
        const ux = v1[0] - v0[0], uy = v1[1] - v0[1], uz = v1[2] - v0[2];
        const vx = v2[0] - v0[0], vy = v2[1] - v0[1], vz = v2[2] - v0[2];
        let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
        const len = Math.hypot(nx, ny, nz);
        if (len < 1e-12) continue;
        nx /= len; ny /= len; nz /= len;
        if (nz >= 0 || -nz < cosMax) continue;
        normals[t * 3] = nx; normals[t * 3 + 1] = ny; normals[t * 3 + 2] = nz;
        const angle = (Math.acos(Math.min(1, -nz)) * 180) / Math.PI;
        const zmin = Math.min(v0[2], v1[2], v2[2]);
        const zmax = Math.max(v0[2], v1[2], v2[2]);
        const k0 = Math.max(0, Math.floor((zmin - zb) / h + 0.5));
        const k1 = Math.min(L - 1, Math.floor((zmax - zb) / h + 0.5));
        for (let k = k0; k <= k1; k++) {
            const s0 = zb + (k - 0.5) * h, s1 = zb + (k + 0.5) * h;
            let poly: V3[] = [v0, v1, v2];
            if (k > 0) poly = clipBelow(poly, s0, false);
            if (poly.length >= 3 && k < L - 1) poly = clipBelow(poly, s1, true);
            if (poly.length < 3) continue;
            let ymin = Infinity, ymax = -Infinity;
            for (const p of poly) { if (p[1] < ymin) ymin = p[1]; if (p[1] > ymax) ymax = p[1]; }
            // Rows whose centre y lies in [ymin, ymax].
            const rLo = Math.max(0, Math.ceil((oy - ymax) / px - 0.5));
            const rHi = Math.min(H - 1, Math.floor((oy - ymin) / px - 0.5));
            for (let r = rLo; r <= rHi; r++) {
                const yc = oy - (r + 0.5) * px;
                let xmin = Infinity, xmax = -Infinity;
                for (let i = 0; i < poly.length; i++) {
                    const a = poly[i], b = poly[(i + 1) % poly.length];
                    if ((a[1] - yc) * (b[1] - yc) > 0) continue;
                    if (a[1] === b[1]) {
                        xmin = Math.min(xmin, a[0], b[0]); xmax = Math.max(xmax, a[0], b[0]);
                    } else {
                        const f = (yc - a[1]) / (b[1] - a[1]);
                        const x = a[0] + f * (b[0] - a[0]);
                        if (x < xmin) xmin = x; if (x > xmax) xmax = x;
                    }
                }
                if (!(xmax >= xmin)) continue;
                const cLo = Math.max(0, Math.ceil((xmin - ox) / px - 0.5));
                const cHi = Math.min(W - 1, Math.floor((xmax - ox) / px - 0.5));
                const map = maps[k];
                for (let c = cLo; c <= cHi; c++) {
                    const xc = ox + (c + 0.5) * px;
                    const z = v0[2] - (nx * (xc - v0[0]) + ny * (yc - v0[1])) / nz;
                    const key = r * W + c;
                    const prev = map.get(key);
                    if (prev !== undefined && zs[prev] <= z) continue;
                    if (prev !== undefined) {
                        zs[prev] = z; tris[prev] = t; angles[prev] = angle;
                    } else {
                        map.set(key, zs.length);
                        zs.push(z); tris.push(t); angles.push(angle);
                    }
                }
            }
        }
    }

    const layers: SurfaceLayer[] = maps.map((map) => {
        const keys = [...map.keys()].sort((a, b) => a - b);
        const layer: SurfaceLayer = {
            pix: Int32Array.from(keys),
            z: new Float32Array(keys.length),
            tri: new Int32Array(keys.length),
            angle: new Float32Array(keys.length),
        };
        keys.forEach((key, i) => {
            const e = map.get(key)!;
            layer.z[i] = zs[e]; layer.tri[i] = tris[e]; layer.angle[i] = angles[e];
        });
        return layer;
    });
    return { layers, normals };
}

export interface MeshMinimum {
    x: number; y: number; z: number;
    /** Mean outward normal of the faces around the vertex. */
    normal: V3;
}

/**
 * Strict local minima: welded vertices lower than every edge-neighbour by more than
 * `epsMm` — the lowest point of a section that starts in thin air, kept even when
 * sub-pixel (overview §2, "mesh local minima"). A dimple floor (area-weighted normal
 * sum with z > 0) is left out.
 */
export function meshMinima(positions: Float32Array, epsMm = 1e-4): MeshMinimum[] {
    const q = 1e4;
    const ids = new Map<string, number>();
    const vx: number[] = [], vy: number[] = [], vz: number[] = [];
    const triV = new Int32Array(positions.length / 3);
    for (let i = 0; i < positions.length / 3; i++) {
        const x = positions[i * 3], y = positions[i * 3 + 1], z = positions[i * 3 + 2];
        const key = `${Math.round(x * q)},${Math.round(y * q)},${Math.round(z * q)}`;
        let id = ids.get(key);
        if (id === undefined) { id = vx.length; ids.set(key, id); vx.push(x); vy.push(y); vz.push(z); }
        triV[i] = id;
    }
    const n = vx.length;
    const lowestNeighbour = new Float64Array(n).fill(Infinity);
    const normalSum = new Float64Array(n * 3);
    for (let t = 0; t < triV.length / 3; t++) {
        const a = triV[t * 3], b = triV[t * 3 + 1], c = triV[t * 3 + 2];
        for (const [p, r] of [[a, b], [b, c], [c, a], [b, a], [c, b], [a, c]]) {
            if (vz[r] < lowestNeighbour[p]) lowestNeighbour[p] = vz[r];
        }
        const ux = vx[b] - vx[a], uy = vy[b] - vy[a], uz = vz[b] - vz[a];
        const wx = vx[c] - vx[a], wy = vy[c] - vy[a], wz = vz[c] - vz[a];
        const nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
        for (const p of [a, b, c]) { normalSum[p * 3] += nx; normalSum[p * 3 + 1] += ny; normalSum[p * 3 + 2] += nz; }
    }
    const out: MeshMinimum[] = [];
    for (let i = 0; i < n; i++) {
        if (!(vz[i] < lowestNeighbour[i] - epsMm)) continue;
        const nx = normalSum[i * 3], ny = normalSum[i * 3 + 1], nz = normalSum[i * 3 + 2];
        // Faces around it point up on the whole: the floor of a dimple, solid below.
        if (nz > 0) continue;
        const len = Math.hypot(nx, ny, nz) || 1;
        out.push({ x: vx[i], y: vy[i], z: vz[i], normal: [nx / len, ny / len, nz / len] });
    }
    out.sort((a, b) => a.z - b.z || a.x - b.x || a.y - b.y);
    return out;
}
