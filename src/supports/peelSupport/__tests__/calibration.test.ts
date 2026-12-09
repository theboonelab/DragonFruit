import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCalibrationPlate, CAL, supportStrengthFromDisc, calibrationHowToRead } from '../calibration';
import { layerOfZ, rasterizeSoup, soupBounds } from '../layerStack';
import { buildLayerGraph, regionArea } from '../layerGraph';
import { signedVolume } from '../fixtures';
import { defaultTipHoldArea, STYLE_SPECS, SUPPORT_STYLES } from '../params';

const plate = buildCalibrationPlate();

test('calibration plate v2: 3 disc rows × 8 discs, one row per style, areas = 4 × factor × default strength', () => {
    assert.equal(plate.discs.length, 3 * 8);
    for (const s of SUPPORT_STYLES) {
        const row = plate.discs.filter((d) => d.style === s);
        assert.equal(row.length, 8, s);
        assert.deepEqual(row.map((d) => d.factor), [0.4, 0.6, 0.8, 1, 1.25, 1.5, 2, 2.5]);
        for (const d of row) {
            assert.ok(Math.abs(d.areaMm2 - 4 * d.factor * defaultTipHoldArea(s)) < 1e-9);
            assert.ok(Math.abs(d.supportStrengthMm2 - d.factor * defaultTipHoldArea(s)) < 1e-9);
        }
        // The largest disc still on all 4 tips reads the strength off directly.
        assert.ok(Math.abs(supportStrengthFromDisc(row[3].areaMm2, 240) - defaultTipHoldArea(s)) < 1e-9);
    }
    assert.deepEqual(plate.rows.map((r) => [r.style, r.bars]), [['thick', 3], ['standard', 2], ['fine', 1]]);
});

test('calibration plate v2 fits 125 × 75 mm and sits on the plate', () => {
    const b = soupBounds(plate.positions);
    assert.ok(b.maxX - b.minX <= CAL.maxXMm && b.maxY - b.minY <= CAL.maxYMm, `${b.maxX - b.minX} × ${b.maxY - b.minY}`);
    assert.ok(Math.abs(b.minZ) < 1e-6);
    assert.ok(signedVolume(plate.positions) > 0);
});

test('every disc tip diameter, read from the mesh, is within 0.01 mm of its row\'s built diameter', () => {
    const p = plate.positions;
    for (const d of plate.discs) {
        const want = STYLE_SPECS[d.style].builtContactMm;
        for (const t of d.tips) {
            // Vertices on the disc underside plane within 0.3 mm of the tip axis: the tip's rim.
            const radii: number[] = [];
            for (let i = 0; i < p.length; i += 3) {
                if (Math.abs(p[i + 2] - CAL.specimenZ) > 1e-4) continue;
                const r = Math.hypot(p[i] - t.x, p[i + 1] - t.y);
                if (r > 1e-6 && r < 0.3) radii.push(r);
            }
            assert.ok(radii.length > 0, `${d.style} disc ${d.index}: no tip rim found`);
            const rim = 2 * Math.max(...radii);
            // Area-equivalent diameter of the polygon rim (what a slicer fills).
            const n = CAL.tipSegments;
            const areaEq = rim * Math.sqrt((n / (2 * Math.PI)) * Math.sin((2 * Math.PI) / n));
            assert.ok(Math.abs(rim - want) <= 0.01, `${d.style} disc ${d.index}: rim ${rim} vs ${want}`);
            assert.ok(Math.abs(areaEq - want) <= 0.01, `${d.style} disc ${d.index}: area-equivalent ${areaEq} vs ${want}`);
        }
    }
});

test('each disc first layer has its target area; discs stand only on their 4 tips', () => {
    const stack = rasterizeSoup(plate.positions, { pxMm: 0.05, layerHeightMm: 0.05 });
    const g = buildLayerGraph(stack);
    const k = layerOfZ(stack, CAL.specimenZ + 0.3);
    const areas = g.regions.filter((r) => r.layer === k).map((r) => ({ a: regionArea(g, r), x: r.sx / r.n, y: r.sy / r.n }));
    for (const d of plate.discs) {
        const hit = areas.find((r) => Math.hypot(r.x - d.x, r.y - d.y) < 0.5);
        assert.ok(hit, `${d.style} disc ${d.index} found`);
        assert.ok(Math.abs(hit.a - d.areaMm2) / d.areaMm2 < 0.03, `${d.style} disc ${d.index}: ${hit.a} vs ${d.areaMm2}`);
    }
    const kTip = layerOfZ(stack, CAL.specimenZ - 0.05);
    for (const d of plate.discs) {
        const under = g.regions.filter((r) => r.layer === kTip && Math.hypot(r.sx / r.n - d.x, r.sy / r.n - d.y) < d.diameterMm / 2);
        assert.equal(under.length, CAL.tipsPerDisc, `${d.style} disc ${d.index}`);
        for (const r of under) assert.ok(regionArea(g, r) < 0.3, `tip section ${regionArea(g, r)} mm²`);
    }
});

test('reading guide: strength per disc per row, the marks, and Hold to Medium after entering', () => {
    assert.equal(supportStrengthFromDisc(40, 240), 10);
    assert.equal(supportStrengthFromDisc(40, 120), 5);
    assert.equal(supportStrengthFromDisc(40, 1000), 20);
    const text = calibrationHowToRead(plate);
    for (const d of plate.discs) {
        assert.ok(text.includes(`| ${d.index} | ${d.diameterMm.toFixed(1)} | ${Math.round(d.supportStrengthMm2 * 100) / 100} |`), `${d.style} ${d.index}`);
    }
    for (const s of SUPPORT_STYLES) assert.ok(text.includes(`Support strength — ${s}`));
    assert.ok(/3 bars/.test(text) && /2 bars/.test(text) && /1 bar\b/.test(text));
    assert.ok(text.includes('Then set Hold to Medium'));
});
