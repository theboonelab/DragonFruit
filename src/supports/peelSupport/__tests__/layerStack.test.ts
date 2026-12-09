import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFixtures, signedVolume, soupToStl, stlToSoup } from '../fixtures';
import { layerMidZ, layerOfZ, layerPixelCount, rasterizeSoup } from '../layerStack';

const fixtures = new Map(buildFixtures().map((f) => [f.name, f]));
const area = (stack: ReturnType<typeof rasterizeSoup>, k: number) => layerPixelCount(stack, k) * stack.pxMm * stack.pxMm;

test('every fixture is a closed shell with outward normals', () => {
    for (const f of fixtures.values()) assert.ok(signedVolume(f.positions) > 0, f.name);
});

test('STL round trip keeps the soup', () => {
    const f = fixtures.get('cone')!;
    assert.deepEqual(stlToSoup(soupToStl(f.positions)), f.positions);
});

test('disc cross-section area matches pi r^2 within 1%', () => {
    const s = rasterizeSoup(fixtures.get('flat-disc')!.positions, { pxMm: 0.1, layerHeightMm: 0.05 });
    assert.equal(s.layerCount, 40);
    assert.equal(s.onPlate, false);
    const expected = Math.PI * 100 * Math.cos(Math.PI / 96) ** 2; // polygon inscribed in r = 10
    for (const k of [0, 20, 39]) assert.ok(Math.abs(area(s, k) - expected) / expected < 0.01, `layer ${k}: ${area(s, k)}`);
});

test('cup wall layers keep the hole (nonzero fill over all loops)', () => {
    const s = rasterizeSoup(fixtures.get('cup')!.positions, { pxMm: 0.1, layerHeightMm: 0.05 });
    const k = layerOfZ(s, 15);
    const ring = Math.PI * (100 - 72.25);
    assert.ok(Math.abs(area(s, k) - ring) / ring < 0.03, `ring area ${area(s, k)} vs ${ring}`);
    const floor = layerOfZ(s, 6);
    assert.ok(area(s, floor) > 300);
});

test('bridge stands on the plate; layer of z is the first layer sampled above it', () => {
    const s = rasterizeSoup(fixtures.get('bridge')!.positions, { pxMm: 0.1, layerHeightMm: 0.05 });
    assert.equal(s.onPlate, true);
    assert.equal(s.layerCount, 240);
    const k = layerOfZ(s, 10);
    assert.ok(layerMidZ(s, k) > 10 && layerMidZ(s, k - 1) < 10);
    assert.ok(area(s, k) > area(s, k - 1) * 2.5, 'bridge slab appears at its layer');
});
