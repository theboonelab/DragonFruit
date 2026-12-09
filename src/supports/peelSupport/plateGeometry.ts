/**
 * Supports + raft of one model as the slicer gets them (`buildSupportAndRaftWorldTriangles`,
 * the export path's own function), as a world triangle soup for the checker's plate
 * contact area. Reads the support store, the raft settings and the active printer /
 * material, so it runs where those live: the main thread (or a headless harness that
 * has set the store). The model itself is the raft's plate-clearance source.
 */
import * as THREE from 'three';
import { buildSupportAndRaftWorldTriangles } from '@/features/slicing/rasterLayerZipExport';
import type { PlateFootprintSource } from '../Rafts/Crenelated/geometry/modelPlateFootprint';

/** Triangles with their lowest point at or below `belowMm` (default all), 9 floats each. */
export function slicerSupportSoup(modelId: string, modelSoup: Float32Array, belowMm = Infinity): Float32Array {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(modelSoup, 3));
    // World-space vertices: no centring, identity transform.
    const source: PlateFootprintSource = {
        geometry: { geometry, center: new THREE.Vector3() },
        transform: { position: new THREE.Vector3(), rotation: new THREE.Euler(), scale: new THREE.Vector3(1, 1, 1) },
        visible: true,
    };
    try {
        const tris = buildSupportAndRaftWorldTriangles(new Set([modelId]), undefined, 0, [source]);
        const keep = tris.filter((t) => t.zMin <= belowMm);
        const out = new Float32Array(keep.length * 9);
        keep.forEach((t, i) => {
            out.set([t.ax, t.ay, t.az, t.bx, t.by, t.bz, t.cx, t.cy, t.cz], i * 9);
        });
        return out;
    } finally {
        geometry.dispose();
    }
}
