/**
 * Plate contact area (SUPPORT-OVERVIEW.md §6, §11): the area, in the first print layer, of
 * everything exposed there — raft, support feet, any part of the model on the plate —
 * from the same triangles the slicer gets. The first layer is sampled where the slicer
 * samples it: at its mid-height, z = h / 2 above the plate. Report only.
 */
import { rasterizeSoup } from '../layerStack';

export interface PlateContact {
    /** Union of model and supports + raft in the first layer (mm²). */
    totalMm2: number;
    /** The model's own first-layer area (mm²). */
    partMm2: number;
    /** What the supports and raft add: total − part (mm²). */
    supportsMm2: number;
    /** Height sampled (mm) and the raster pixel (mm). */
    zMm: number;
    pxMm: number;
    /** False when no support/raft geometry was given: only the part is counted. */
    withSupports: boolean;
}

/** Raster pixel for the one-layer plate slice (finer than the 0.1 mm analysis grid; the printer's is 0.035 mm). */
export const PLATE_PX_MM = 0.025;

/** Triangles of a soup that cross the plane z (9 floats each). */
function crossing(soup: Float32Array | null | undefined, z: number): Float32Array {
    if (!soup || soup.length === 0) return new Float32Array(0);
    const keep: number[] = [];
    for (let o = 0; o < soup.length; o += 9) {
        const z0 = soup[o + 2], z1 = soup[o + 5], z2 = soup[o + 8];
        if (Math.min(z0, z1, z2) <= z && Math.max(z0, z1, z2) > z) keep.push(o);
    }
    const out = new Float32Array(keep.length * 9);
    keep.forEach((o, i) => out.set(soup.subarray(o, o + 9), i * 9));
    return out;
}

function sliceArea(soup: Float32Array, layerHeightMm: number, pxMm: number): number {
    if (soup.length === 0) return 0;
    const s = rasterizeSoup(soup, { pxMm, layerHeightMm, zBaseMm: 0, layerCount: 1 });
    const runs = s.runs[0];
    let n = 0;
    for (let i = 0; i < runs.length; i += 3) n += runs[i + 2] - runs[i + 1];
    return n * pxMm * pxMm;
}

/**
 * Plate contact of a model and its supports + raft, both as world triangle soups (mm,
 * plate at z = 0). `supportSoup` null → the part alone (withSupports false).
 */
export function computePlateContact(
    modelSoup: Float32Array,
    supportSoup: Float32Array | null,
    layerHeightMm: number,
    pxMm = PLATE_PX_MM,
): PlateContact {
    const z = 0.5 * layerHeightMm;
    const model = crossing(modelSoup, z);
    const supports = crossing(supportSoup, z);
    const partMm2 = sliceArea(model, layerHeightMm, pxMm);
    let totalMm2 = partMm2;
    if (supports.length > 0) {
        const both = new Float32Array(model.length + supports.length);
        both.set(model, 0);
        both.set(supports, model.length);
        totalMm2 = sliceArea(both, layerHeightMm, pxMm);
    }
    return { totalMm2, partMm2, supportsMm2: Math.max(0, totalMm2 - partMm2), zMm: z, pxMm, withSupports: supportSoup !== null };
}
