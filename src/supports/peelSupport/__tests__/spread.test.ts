/**
 * Even spread and stems kept out of the part: planner pass, part gate and the checker's
 * rules (i) and (j) (SUPPORT-OVERVIEW.md rules 4 and 11, DEFINITIONS.md (i), (j)).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { accelerateGeometry, initializeBVH } from '../../../utils/bvh';
import { createDefaultSettings } from '../../Settings/types';
import { setSettings } from '../../Settings/state';
import { getSnapshot, resetKickstandsInState, resetStore } from '../../state';
import { setModelMesh } from '../../autoSupport/meshStore';
import { registerMeshForAutoBrace } from '../../autoBracing/meshGeometryStore';
import { getOrCreateSDFCache } from '../../PlacementLogic/Pathfinding/SDFCachePool';
import { concatSoups, prismXZ } from '../fixtures';
import { distanceToLayer, rasterizeSoup } from '../layerStack';
import { HOLD_LEVELS, normalizePeelSupportParams, spreadReach, type HoldLevel } from '../params';
import { computePeelSupportPlan } from '../peelPlan';
import { idealPlacer, planPeelSupports } from '../planner';
import { allSupportElements, elementHitsPart, supportsInPart, type SupportElement } from '../clearance';
import { checkerSummary, runChecker, type CheckerStem, type CheckerTip } from '../checker/checker';

const LAYER = 0.05;
const raster = (positions: Float32Array) => rasterizeSoup(positions, { pxMm: 0.1, layerHeightMm: LAYER });
/** A bar leaning out at 40° from level: steeper than the self-support angle, so only even spread asks for tips along it. */
const leaning = prismXZ([[0, 5], [5, 5], [28, 24.3], [23, 24.3]], 0, 8);
const block = (x0: number, x1: number, z0: number, z1: number, y0 = 0, y1 = 10) => prismXZ([[x0, z0], [x1, z0], [x1, z1], [x0, z1]], y0, y1);
const asChecked = (tips: Array<{ id: string; x: number; y: number; z: number; d: number; grounded: boolean }>): CheckerTip[] =>
    tips.map((t) => ({ id: t.id, x: t.x, y: t.y, z: t.z, contactDiameterMm: t.d, grounded: t.grounded }));

function meshOf(positions: Float32Array): THREE.Mesh {
    initializeBVH();
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions.slice(), 3));
    geometry.computeVertexNormals();
    accelerateGeometry(geometry);
    const mesh = new THREE.Mesh(geometry);
    mesh.updateMatrixWorld(true);
    return mesh;
}

function runStock(positions: Float32Array, holdLevel: HoldLevel, style: 'fine' | 'standard' | 'thick' = 'standard') {
    const id = 'spread-test';
    const mesh = meshOf(positions);
    resetStore();
    resetKickstandsInState();
    setSettings(createDefaultSettings());
    setModelMesh(id, mesh);
    registerMeshForAutoBrace(id, mesh.geometry, mesh.matrixWorld);
    try {
        const run = computePeelSupportPlan({ modelId: id, mesh, baseState: getSnapshot(), params: normalizePeelSupportParams({ holdLevel, style }), layerHeightMm: LAYER });
        return { run, mesh, id };
    } finally {
        setModelMesh(id, null);
    }
}

test('even spread: a 40° offshoot gets tips all the way up at every hold level, closer together when heavier', () => {
    const stack = raster(leaning);
    let previous = 0;
    for (const holdLevel of HOLD_LEVELS) {
        const params = normalizePeelSupportParams({ holdLevel });
        const plan = planPeelSupports({ positions: leaning, params, existingTips: [], placer: idealPlacer(), layerHeightMm: LAYER, stack });
        const report = runChecker({ positions: leaning, stack, params, tips: asChecked(plan.tips), unsatisfiable: plan.unsatisfiable });
        assert.equal(report.counts.i, 0, report.uneven.map((v) => v.text).join('\n'));
        assert.ok(plan.tips.some((t) => t.source === 'spread'), `${holdLevel}: spread tips`);
        // No stretch of height without a tip longer than the reach along the slope.
        const heights = plan.tips.map((t) => t.z).sort((a, b) => a - b);
        const gap = Math.max(...heights.slice(1).map((z, i) => z - heights[i]));
        assert.ok(gap <= 2 * spreadReach(params, 40), `${holdLevel}: ${gap.toFixed(1)} mm of height without a tip`);
        assert.ok(plan.tips.length > previous, `${holdLevel}: ${plan.tips.length} tips after ${previous}`);
        previous = plan.tips.length;
    }
});

test('even spread: the plate holds the part near it; a steep wall needs no tips', () => {
    const flare = prismXZ([[0, 0], [10, 0], [12, 2], [12, 20], [0, 20]], 0, 10); // 45° flare, 2 mm up
    const params = normalizePeelSupportParams({ holdLevel: 'light' });
    const stack = raster(flare);
    const plan = planPeelSupports({ positions: flare, params, existingTips: [], placer: idealPlacer(), layerHeightMm: LAYER, stack });
    assert.equal(plan.tips.length, 0);
    assert.equal(runChecker({ positions: flare, stack, params, tips: [] }).counts.i, 0);
    const wall = prismXZ([[0, 0], [10, 0], [14, 15], [4, 15]], 0, 10); // 75° from level
    const wallStack = raster(wall);
    assert.equal(planPeelSupports({ positions: wall, params, existingTips: [], placer: idealPlacer(), layerHeightMm: LAYER, stack: wallStack }).tips.filter((t) => t.source === 'spread').length, 0);
    assert.equal(runChecker({ positions: wall, stack: wallStack, params, tips: [] }).counts.i, 0);
});

test('even spread: a face inside overlapping solids is not an underside', () => {
    // The upper block starts inside the lower one.
    const both = concatSoups(block(0, 10, 0, 12), block(2, 8, 8, 20, 2, 8));
    const params = normalizePeelSupportParams({ holdLevel: 'heavy' });
    const stack = raster(both);
    const plan = planPeelSupports({ positions: both, params, existingTips: [], placer: idealPlacer(), layerHeightMm: LAYER, stack });
    assert.equal(plan.tips.filter((t) => t.source === 'spread').length, 0);
    assert.equal(runChecker({ positions: both, stack, params, tips: [] }).counts.i, 0);
});

test('checker (i): tips only at the foot of an offshoot are reported as a warning, not as unsafe', () => {
    const stack = raster(leaning);
    const params = normalizePeelSupportParams({ holdLevel: 'light' });
    const foot: CheckerTip[] = [];
    for (let x = 0.5; x < 5; x += 1.5) for (let y = 0.5; y < 8; y += 1.5) foot.push({ id: `f${x},${y}`, x, y, z: 5, contactDiameterMm: 0.42, grounded: true });
    const report = runChecker({ positions: leaning, stack, params, tips: foot });
    assert.ok(report.counts.i > 0);
    assert.ok(report.uneven[0].value! > 20, `farthest ${report.uneven[0].value}`);
    assert.ok(report.violations.every((v) => v.rule !== 'i'));
    assert.equal(report.ok, report.violations.length === 0);
    assert.match(checkerSummary(report), /Uneven spread \(warning\) in 1 place/);
});

test('checker (j): a stem through the part fails; one beside it, or touching at its own tip, passes', () => {
    const part = block(0, 10, 5, 15);
    const stack = raster(part);
    const params = normalizePeelSupportParams();
    const stem = (entityId: string, a: [number, number, number], b: [number, number, number], contacts: CheckerStem['contacts'] = []): CheckerStem =>
        ({ entityId, ax: a[0], ay: a[1], az: a[2], ra: 0.5, bx: b[0], by: b[1], bz: b[2], rb: 0.5, contacts });
    const j = (stems: CheckerStem[]) => runChecker({ positions: part, stack, params, tips: [], stems });
    assert.equal(j([stem('beside', [11, 5, 0], [11, 5, 20])]).counts.j, 0);
    assert.equal(j([stem('tip', [5, 5, 0], [5, 5, 5], [{ x: 5, y: 5, z: 5 }])]).counts.j, 0);
    const cut = j([stem('through', [9, 5, 0], [11, 5, 20]), stem('level', [-2, 5, 10], [12, 5, 10])]);
    assert.equal(cut.counts.j, 2);
    assert.equal(cut.ok, false);
    assert.match(checkerSummary(cut), /Support stems running into the part: 2/);
});

test('part gate: distance to the mesh, with the support’s own contact left out', () => {
    const sdf = getOrCreateSDFCache(meshOf(block(0, 10, 5, 15)));
    const shaft = (x: number, contacts: SupportElement['contacts'] = []): SupportElement => ({
        entityId: 's', typeId: 'trunk', kind: 'shaft', ax: x, ay: 5, az: 0, ra: 0.5, bx: x, by: 5, bz: 20, rb: 0.5, contacts,
    });
    assert.equal(elementHitsPart(sdf, shaft(5)), true, 'through the middle');
    assert.equal(elementHitsPart(sdf, shaft(10.55)), true, '0.05 mm beside it fuses');
    assert.equal(elementHitsPart(sdf, shaft(10.7)), false, '0.2 mm beside it');
    assert.equal(elementHitsPart(sdf, shaft(10.7), 0.2), true, '0.2 mm beside it, still to grow 0.2');
    const cone: SupportElement = { entityId: 'c', typeId: 'trunk', kind: 'cone', ax: 5, ay: 5, az: 5, ra: 0.15, bx: 5, by: 5, bz: 2, rb: 0.5, contacts: [{ x: 5, y: 5, z: 5 }] };
    assert.equal(elementHitsPart(sdf, cone), false, 'a tip touching its own contact');
});

test('stock router: no stem, cone or brace in the part, on an offshoot over a ledge, at every hold level and style', () => {
    // The ledge under the bar is what fans and leaning columns would cut through.
    const part = concatSoups(leaning, block(-4, 9, 5, 11, 1, 7));
    for (const [holdLevel, style] of [['light', 'thick'], ['medium', 'standard'], ['heavy', 'fine'], ['heavy', 'thick']] as const) {
        const { run, mesh, id } = runStock(part, holdLevel, style);
        assert.ok(run.tips.length > 0);
        assert.ok(allSupportElements(run.plan!.support, id).length > run.tips.length);
        assert.deepEqual([...supportsInPart(run.plan!.support, id, mesh)], [], `${holdLevel}/${style}`);
        assert.equal(run.report.counts.j, 0, `${holdLevel}/${style}`);
        assert.equal(run.report.counts.i, 0, run.report.uneven.map((v) => v.text).join('\n'));
    }
});

test('distanceToLayer: exact distance to the nearest solid pixel', () => {
    const stack = raster(block(0, 10, 0, 1));
    const d = distanceToLayer(stack, 0);
    const solid = new Set<number>();
    const runs = stack.runs[0];
    for (let i = 0; i < runs.length; i += 3) for (let c = runs[i + 1]; c < runs[i + 2]; c++) solid.add(runs[i] * stack.width + c);
    const cells = [...solid].map((q) => [q % stack.width, Math.floor(q / stack.width)]);
    for (let q = 0; q < d.length; q += 997) {
        const c = q % stack.width, r = Math.floor(q / stack.width);
        const want = Math.min(...cells.map(([a, b]) => Math.hypot(a - c, b - r))) * stack.pxMm;
        assert.ok(Math.abs(d[q] - want) < 1e-4, `pixel ${c},${r}: ${d[q]} for ${want}`);
    }
});
