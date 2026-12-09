import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFixtures, lathe } from '../fixtures';
import { layerOfZ, rasterizeSoup } from '../layerStack';
import { bodyAt, buildLayerGraph, regionArea } from '../layerGraph';
import { meshMinima, rasterizeDownFacing } from '../surfaceRaster';

const fx = new Map(buildFixtures().map((f) => [f.name, f]));
const stackOf = (name: string) => rasterizeSoup(fx.get(name)!.positions, { pxMm: 0.1, layerHeightMm: 0.05 });

test('raised part: layer 0 is an island, later layers have a parent', () => {
    const g = buildLayerGraph(stackOf('offshoot'));
    const l0 = g.regions.filter((r) => r.layer === 0);
    assert.equal(l0.length, 1);
    assert.ok(l0[0].island);
    assert.equal(g.regions.filter((r) => r.island).length, 1);
    const k = g.stack.layerCount - 1;
    assert.equal(bodyAt(g, g.layerFirstRegion[k], k), bodyAt(g, l0[0].id, k));
});

test('region moments: area and centroid of the disc', () => {
    const g = buildLayerGraph(stackOf('flat-disc'));
    const r = g.regions[g.layerFirstRegion[10]];
    assert.ok(Math.abs(regionArea(g, r) - 314) < 4);
    assert.ok(Math.abs(r.sx / r.n) < 0.02 && Math.abs(r.sy / r.n) < 0.02);
    const ixx = r.sxx / r.n - (r.sx / r.n) ** 2;
    assert.ok(Math.abs(ixx - 25) < 0.5, `var x ${ixx}`); // r²/4 for a disc
});

test('bridge posts are two bodies until the slab joins them', () => {
    const g = buildLayerGraph(stackOf('bridge'));
    const l0 = g.regions.filter((r) => r.layer === 0);
    assert.equal(l0.length, 2);
    assert.ok(l0.every((r) => r.plate && !r.island));
    const kb = layerOfZ(g.stack, 10);
    assert.notEqual(bodyAt(g, l0[0].id, kb - 1), bodyAt(g, l0[1].id, kb - 1));
    assert.equal(bodyAt(g, l0[0].id, kb), bodyAt(g, l0[1].id, kb));
});

test('cup: the open-top hole above the floor is sealed', () => {
    const g = buildLayerGraph(stackOf('cup'));
    const k = layerOfZ(g.stack, 12);
    const holes = g.layerHoles[k].map((id) => g.holes[id]);
    assert.equal(holes.length, 1);
    assert.ok(holes[0].sealed);
    assert.ok(Math.abs(holes[0].n * 0.01 - Math.PI * 72.25) < 3);
});

test('cup with a vent through the floor is not sealed', () => {
    // Floor with a 3 mm hole in the middle.
    const vented = lathe([[1.5, 5], [10, 5], [10, 20], [8.5, 20], [8.5, 7], [1.5, 7], [1.5, 5]]);
    const g = buildLayerGraph(rasterizeSoup(vented, { pxMm: 0.1, layerHeightMm: 0.05 }));
    const k = layerOfZ(g.stack, 12);
    assert.ok(g.layerHoles[k].every((id) => !g.holes[id].sealed));
});

test('surface raster: disc bottom is flat and in layer 0; cone flank is 45 deg', () => {
    const s = stackOf('flat-disc');
    const surf = rasterizeDownFacing(fx.get('flat-disc')!.positions, s, 70);
    assert.ok(surf.layers[0].pix.length > 30000);
    assert.equal(surf.layers.slice(1).reduce((n, l) => n + l.pix.length, 0), 0);
    const cs = stackOf('cone');
    const cone = rasterizeDownFacing(fx.get('cone')!.positions, cs, 70);
    const mid = cone.layers[100];
    assert.ok(mid.pix.length > 0);
    assert.ok(Math.abs(mid.angle[0] - 45) < 1);
});

test('mesh minima: the spike apex is found, the flat disc bottom is not a strict minimum', () => {
    const m = meshMinima(fx.get('spike')!.positions);
    assert.equal(m.length, 1);
    assert.ok(Math.abs(m[0].z - 5) < 1e-6 && m[0].normal[2] < -0.9);
    assert.equal(meshMinima(fx.get('flat-disc')!.positions).length, 0); // a flat bottom has no strict minimum
});
