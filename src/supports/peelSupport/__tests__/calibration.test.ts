import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCalibrationPlate, CAL, supportStrengthFromDisc, calibrationHowToRead } from '../calibration';
import { layerOfZ, rasterizeSoup, soupBounds } from '../layerStack';
import { buildLayerGraph, regionArea } from '../layerGraph';
import { signedVolume } from '../fixtures';

const plate = buildCalibrationPlate();

test('calibration plate fits the Photon Mono 4K plate and sits on it', () => {
    const b = soupBounds(plate.positions);
    assert.ok(b.maxX - b.minX <= 130 && b.maxY - b.minY <= 78, `${b.maxX - b.minX} × ${b.maxY - b.minY}`);
    assert.ok(Math.abs(b.minZ) < 1e-6);
    assert.ok(signedVolume(plate.positions) > 0);
});

test('each disc first layer has its target area; discs stand only on their tips', () => {
    const stack = rasterizeSoup(plate.positions, { pxMm: 0.05, layerHeightMm: 0.05 });
    const g = buildLayerGraph(stack);
    const k = layerOfZ(stack, CAL.specimenZ + 0.3);
    const areas = g.regions.filter((r) => r.layer === k).map((r) => ({ a: regionArea(g, r), x: r.sx / r.n, y: r.sy / r.n }));
    for (const d of plate.discs) {
        const hit = areas.find((r) => Math.hypot(r.x - d.x, r.y - d.y) < 0.5);
        assert.ok(hit, `disc ${d.index} found`);
        assert.ok(Math.abs(hit.a - d.areaMm2) / d.areaMm2 < 0.03, `disc ${d.index}: ${hit.a} vs ${d.areaMm2}`);
    }
    // Just under the discs: four tip cross-sections per disc, nothing else.
    const kTip = layerOfZ(stack, CAL.specimenZ - 0.05);
    for (const d of plate.discs) {
        const under = g.regions.filter((r) => r.layer === kTip && Math.hypot(r.sx / r.n - d.x, r.sy / r.n - d.y) < d.diameterMm / 2);
        assert.equal(under.length, CAL.tipsPerDisc, `disc ${d.index}`);
        for (const r of under) assert.ok(regionArea(g, r) < 0.3, `tip section ${regionArea(g, r)} mm²`);
    }
});

test('reading: strength is area per tip, scaled by lift speed', () => {
    assert.equal(supportStrengthFromDisc(40, 240), 10);
    assert.equal(supportStrengthFromDisc(40, 120), 5);
    assert.equal(supportStrengthFromDisc(40, 1000), 20);
    const text = calibrationHowToRead(plate);
    for (const d of plate.discs) assert.ok(text.includes(`| ${d.index} | ${d.diameterMm.toFixed(1)} | ${d.perTipAreaMm2} |`));
});
