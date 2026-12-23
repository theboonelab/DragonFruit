import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFixtures, concatSoups, lathe, LIFT_MM, prismXZ, signedVolume } from '../fixtures';
import { layerOfZ, rasterizeSoup, type LayerStack } from '../layerStack';
import {
    HOLD_LEVELS, normalizePeelSupportParams, styleContactMm, SUPPORT_STYLES, tipCapacity, type PeelSupportParams,
} from '../params';
import { idealPlacer, planPeelSupports, type InputTip, type PeelPlanResult, type TipPlacer } from '../planner';
import { runChecker, type CheckerReport } from '../checker/checker';

const fx = new Map(buildFixtures().map((f) => [f.name, f]));
const stacks = new Map<string, LayerStack>();
const params = normalizePeelSupportParams();

function stackOf(name: string): LayerStack {
    if (!stacks.has(name)) stacks.set(name, rasterizeSoup(fx.get(name)!.positions, { pxMm: 0.1, layerHeightMm: 0.05 }));
    return stacks.get(name)!;
}

function plan(name: string, placer: TipPlacer = idealPlacer(), existingTips: InputTip[] = [], p: PeelSupportParams = params): { plan: PeelPlanResult; report: CheckerReport } {
    const positions = fx.get(name)!.positions;
    const stack = stackOf(name);
    const result = planPeelSupports({ positions, params: p, existingTips, placer, layerHeightMm: 0.05, stack });
    const report = runChecker({
        positions, stack, params: p, unsatisfiable: result.unsatisfiable,
        tips: result.tips.map((t) => ({ id: t.id, x: t.x, y: t.y, z: t.z, contactDiameterMm: t.d, grounded: t.grounded })),
    });
    return { plan: result, report };
}

test('P1: a bridge gets a tip across the middle of its span', () => {
    const { plan: p, report } = plan('bridge');
    const mid = p.tips.filter((t) => t.source === 'P1');
    assert.equal(mid.length, 1);
    // Slab spans x 3..15 between the posts: the middle is x 9.
    assert.ok(Math.abs(mid[0].x - 9) <= 1.0, `P1 tip at x ${mid[0].x}`);
    assert.equal(report.counts.b, 0);
    assert.equal(report.ok, true);
});

test('P2: a spike gets its tip on the apex; a raised part gets an island tip', () => {
    const spike = plan('spike');
    assert.equal(spike.plan.tips.length, 1);
    const t = spike.plan.tips[0];
    assert.equal(t.source, 'P2');
    assert.ok(Math.hypot(t.x, t.y, t.z - 5) <= 0.3, `apex tip at ${t.x},${t.y},${t.z}`);
    assert.equal(spike.report.counts.a, 0);
    const offshoot = plan('offshoot');
    assert.ok(offshoot.plan.tips.some((x) => x.source === 'P2' && x.layer === 0));
    assert.equal(offshoot.report.counts.a, 0);
});

test('P3: the arm of the offshoot is held within the overhang limit', () => {
    const { plan: p, report } = plan('offshoot');
    // Arm underside z 15, x 2..20.
    const arm = p.tips.filter((t) => t.source === 'P3' && Math.abs(t.z - 15) < 0.1);
    assert.ok(arm.length >= 4, `${arm.length} arm tips`);
    assert.ok(Math.max(...arm.map((t) => t.x)) >= 20 - params.maxOverhangMm, 'outermost arm tip within reach of the arm end');
    assert.equal(report.counts.c, 0);
});

test('P4: every underside of the flat disc is within coverage reach', () => {
    const { plan: p, report } = plan('flat-disc');
    assert.ok(p.stats.tipsBySource.P4 > 0);
    assert.equal(report.counts.d, 0);
});

test('P5: the disc tips hold the first-layer pull with the safety factor', () => {
    const { plan: p, report } = plan('flat-disc');
    assert.ok(p.stats.tipsBySource.P5 > 0);
    const capacity = p.tips.reduce((n, t) => n + tipCapacity(params, t.d), 0);
    assert.ok(capacity >= report.peakForceN - 1e-9, `capacity ${capacity} vs pull ${report.peakForceN}`);
    assert.equal(report.counts.e, 0);
    assert.ok(report.minCapacityMargin!.value >= 1);
});

test('P6: a lopsided pull gets tips under its far side', () => {
    const { plan: p, report } = plan('offshoot');
    assert.ok(p.stats.tipsBySource.P6 > 0);
    assert.equal(report.counts.f, 0);
    assert.ok(report.minBalanceMargin!.value >= 1);
});

/** A 16 mm wide, 3 mm thick slab, 14 mm long, tilted 40° about X, lowest edge at z 5: mirror-symmetric in x. */
function tiltedSlab(): Float32Array {
    const a = (40 * Math.PI) / 180, z = LIFT_MM, len = 14, th = 3;
    const profile: [number, number][] = [
        [0, z], [len * Math.cos(a), z + len * Math.sin(a)],
        [len * Math.cos(a) - th * Math.sin(a), z + len * Math.sin(a) + th * Math.cos(a)], [-th * Math.sin(a), z + th * Math.cos(a)],
    ];
    // Profile in the YZ plane extruded along X: build it in XZ, swap x and y, restore outward winding.
    const p = prismXZ(profile, -8, 8).slice();
    for (let i = 0; i < p.length; i += 3) [p[i], p[i + 1]] = [p[i + 1], p[i]];
    if (signedVolume(p) < 0) {
        for (let i = 0; i < p.length; i += 9) for (let j = 0; j < 3; j++) [p[i + 3 + j], p[i + 6 + j]] = [p[i + 6 + j], p[i + 3 + j]];
    }
    return p;
}

/**
 * How unevenly the tips sit around each layer's pull: for 8 half-planes through the layer's area
 * centroid, (share of the layer's area) ÷ (share of the attached tips' contact area); the worst
 * half per layer, averaged over layers weighted by area (layers with ≥ 4 tips). 1 = tips spread
 * like the pull; a side with half the pull and a tenth of the tips scores 5.
 */
function lopsidedness(tips: { x: number; y: number; z: number; d: number }[], s: LayerStack): number {
    let wSum = 0, vSum = 0;
    for (let k = 0; k < s.layerCount; k++) {
        const top = s.zBaseMm + (k + 1) * s.layerHeightMm;
        const att = tips.filter((t) => t.z <= top + 1e-6);
        if (att.length < 4) continue;
        const px: [number, number][] = [];
        const r = s.runs[k];
        for (let i = 0; i < r.length; i += 3) {
            const y = s.originYMaxMm - (r[i] + 0.5) * s.pxMm;
            for (let c = r[i + 1]; c < r[i + 2]; c++) px.push([s.originXMm + (c + 0.5) * s.pxMm, y]);
        }
        if (px.length === 0) continue;
        const cx = px.reduce((n, q) => n + q[0], 0) / px.length, cy = px.reduce((n, q) => n + q[1], 0) / px.length;
        const total = att.reduce((n, t) => n + t.d * t.d, 0);
        let worst = 0;
        for (let i = 0; i < 8; i++) {
            const ux = Math.cos((i * Math.PI) / 4), uy = Math.sin((i * Math.PI) / 4);
            const pull = px.filter((q) => (q[0] - cx) * ux + (q[1] - cy) * uy > 0).length / px.length;
            if (pull < 0.15) continue;
            const held = att.filter((t) => (t.x - cx) * ux + (t.y - cy) * uy > 0).reduce((n, t) => n + t.d * t.d, 0) / total;
            worst = Math.max(worst, Math.min(20, pull / Math.max(held, 1e-9)));
        }
        wSum += px.length;
        vSum += px.length * worst;
    }
    return vSum / wSum;
}

test('P6: balance tips go on both sides of a mirror-symmetric tilted part', () => {
    const positions = tiltedSlab();
    const stack = rasterizeSoup(positions, { pxMm: 0.1, layerHeightMm: 0.05 });
    // The settings where the old one-step pick drifted to one side (lopsidedness 6–10).
    for (const [holdLevel, style] of [['light', 'thick'], ['light', 'standard'], ['medium', 'standard']] as const) {
        const p = normalizePeelSupportParams({ holdLevel, style });
        const r = planPeelSupports({ positions, params: p, existingTips: [], placer: idealPlacer(), layerHeightMm: 0.05, stack });
        const left = r.tips.filter((t) => t.x < -0.05).length, right = r.tips.filter((t) => t.x > 0.05).length;
        const score = lopsidedness(r.tips, stack);
        assert.ok(score < 3.5, `${holdLevel}/${style}: lopsidedness ${score.toFixed(2)} (left ${left}, right ${right})`);
        assert.ok(Math.min(left, right) / Math.max(left, right) >= 0.7, `${holdLevel}/${style}: left ${left}, right ${right}`);
    }
});

test('P7: a cap on a thin stem gets tips under the cap, above the neck', () => {
    const { plan: p, report } = plan('cap-on-stem');
    const neck = p.tips.filter((t) => t.source === 'P7');
    assert.ok(neck.length > 0);
    // The stem is r 0.6 from z 2 to 8, the cap widens above: every neck tip is above the stem.
    assert.ok(neck.every((t) => t.z > 8), 'neck tips above the stem');
    assert.equal(report.counts.g, 0);
});

test('every fixture comes out clean with an ideal placer (hold level medium)', () => {
    const medium = normalizePeelSupportParams({ holdLevel: 'medium' });
    for (const name of fx.keys()) {
        const { report } = plan(name, idealPlacer(), [], medium);
        assert.equal(report.ok, true, `${name}: ${report.violations.map((v) => v.text).join('; ')}`);
    }
});

test('every fixture, level and style: each checker violation is one the planner reported unsatisfiable', () => {
    for (const holdLevel of HOLD_LEVELS) {
        for (const style of SUPPORT_STYLES) {
            const p = normalizePeelSupportParams({ holdLevel, style });
            for (const name of fx.keys()) {
                const { plan: r, report } = plan(name, idealPlacer(), [], p);
                for (const v of report.violations) {
                    const explained = r.unsatisfiable.some((u) => u.rule === v.rule && u.layer >= v.layerFrom && u.layer <= v.layerTo);
                    assert.ok(explained, `${name} ${holdLevel}/${style}: (${v.rule}) ${v.text}`);
                }
            }
        }
    }
});

test('same input twice gives identical tips', () => {
    const a = plan('arch').plan.tips.map((t) => `${t.source}:${t.x},${t.y},${t.z},${t.d}`);
    const b = plan('arch').plan.tips.map((t) => `${t.source}:${t.x},${t.y},${t.z},${t.d}`);
    assert.deepEqual(a, b);
});

test('existing (manual) tips are kept, counted, and never resized', () => {
    const base = plan('bridge').plan.tips;
    const manual: InputTip[] = base.filter((t) => t.source === 'P1')
        .map((t, i) => ({ id: `manual-${i}`, x: t.x, y: t.y, z: t.z, contactDiameterMm: 0.22, grounded: true }));
    const { plan: p, report } = plan('bridge', idealPlacer(), manual);
    const kept = p.tips.filter((t) => t.source === 'existing');
    assert.equal(kept.length, manual.length);
    assert.ok(kept.every((t) => t.d === 0.22));
    assert.equal(p.stats.tipsBySource.P1, 0, 'the manual tip already holds mid-span');
    assert.equal(report.tipCount, p.tips.length);
    assert.equal(report.ok, true);
});

test('a placer that refuses everything leaves no violation unexplained', () => {
    const refuse: TipPlacer = { place: () => null };
    for (const name of ['offshoot', 'bridge', 'flat-disc']) {
        const { plan: p, report } = plan(name, refuse);
        assert.equal(p.tips.length, 0);
        assert.ok(p.stats.placementFailures > 0);
        const explained = new Set(p.unsatisfiable.map((u) => u.rule));
        for (const v of report.violations) assert.ok(explained.has(v.rule), `${name}: (${v.rule}) not reported as unsatisfiable`);
    }
});

test('tips step up one style (standard → thick) when the planner runs out of places', () => {
    // Allow the geometric passes, refuse every force-pass tip: only step-up can help.
    const placer: TipPlacer = {
        place: (req) => (['P5', 'P6', 'P7'].includes(req.source) ? null
            : { x: req.x, y: req.y, z: req.z, diameterMm: req.diameterMm, grounded: true }),
        upgrade: (_t, _s, d) => d,
    };
    const { plan: p } = plan('flat-disc', placer);
    assert.ok(p.stats.upgrades > 0);
    assert.ok(p.tips.some((t) => t.d === styleContactMm('thick') && t.style === 'thick'));
    assert.ok(p.tips.every((t) => t.d <= styleContactMm('thick')), 'nothing above thick');
    assert.ok(p.tips.filter((t) => t.source === 'existing').length === 0);
});

/** A 5 mm block with a 0.2 × 0.2 mm speck beside it at z 8.01 that joins the block one layer up. */
const speckBlock = concatSoups(
    prismXZ([[0, 5], [5, 5], [5, 10], [0, 10]], -2, 2),
    prismXZ([[5.25, 8.01], [5.45, 8.01], [5.45, 8.5], [4.8, 8.5], [4.8, 8.06], [5.25, 8.06]], -0.1, 0.1),
);
const planOf = (positions: Float32Array, placer: TipPlacer, stack = rasterizeSoup(positions, { pxMm: 0.1, layerHeightMm: 0.05 })) => {
    const result = planPeelSupports({ positions, params, existingTips: [], placer, layerHeightMm: stack.layerHeightMm, stack });
    const report = runChecker({
        positions, stack, params, unsatisfiable: result.unsatisfiable,
        tips: result.tips.map((t) => ({ id: t.id, x: t.x, y: t.y, z: t.z, contactDiameterMm: t.d, grounded: t.grounded })),
    });
    return { plan: result, report, stack };
};
const refusing = (refuse: (req: { x: number; y: number; z: number }) => boolean): TipPlacer => ({
    place: (req) => (refuse(req) ? null : { x: req.x, y: req.y, z: req.z, diameterMm: req.diameterMm, grounded: true }),
    upgrade: (_t, _s, d) => d,
});

test('speck: still tipped when a column reaches it; when none does, no "cannot be made safe" for it', () => {
    const ideal = planOf(speckBlock, idealPlacer());
    assert.ok(ideal.plan.tips.some((t) => t.source === 'P2' && Math.hypot(t.x - 5.35, t.y, t.z - 8.01) <= 0.15), 'tip on the speck');
    assert.equal(ideal.report.ok, true);
    assert.equal(ideal.report.specks.length, 0);
    const refused = planOf(speckBlock, refusing((req) => req.x > 5.2 && req.z < 8.05));
    const k = layerOfZ(refused.stack, 8.03);
    assert.ok(!refused.plan.tips.some((t) => t.x > 5.2 && t.z < 8.05));
    assert.deepEqual(refused.plan.unsatisfiable.filter((u) => u.layer === k && 'adef'.includes(u.rule)), []);
    assert.equal(refused.report.ok, true, refused.report.violations.map((v) => v.text).join('\n'));
    assert.equal(refused.report.specks.length, 1);
});

test('speck: the body it joins keeps its failures even when it takes the speck region\'s id', () => {
    // Layer 0: P (col 20). Layer 1: q over P, speck r (cols 10–11). Layer 2: three pixels touching only r, and a
    // run joining r to q last, so the merged body's root is r's id (union by size).
    const stack: LayerStack = {
        pxMm: 0.1, layerHeightMm: 0.25, zBaseMm: 5, originXMm: 0, originYMaxMm: 0.7, width: 30, height: 7,
        layerCount: 4, onPlate: false,
        runs: [[3, 20, 21], [3, 10, 12, 3, 20, 21], [2, 9, 10, 2, 12, 13, 4, 9, 10, 4, 12, 21], [3, 9, 21]].map((r) => Int32Array.from(r)),
    };
    const { plan: p } = planOf(new Float32Array(0), { place: () => null }, stack);
    assert.deepEqual(p.unsatisfiable.filter((u) => u.layer === 1 && 'adef'.includes(u.rule)), []);
    assert.ok(p.unsatisfiable.some((u) => u.layer === 2 && u.rule === 'e'), JSON.stringify(p.unsatisfiable));
});

test('speck: beside an island that gets a tip it is dropped, whichever is placed first; beside a refused one it is not', () => {
    // Layer 1: A (cols 2–11, over layer 0), islands at cols 16–17 and 21–22, one body from layer 2, apart from A.
    const stack: LayerStack = {
        pxMm: 0.1, layerHeightMm: 0.25, zBaseMm: 5, originXMm: 0, originYMaxMm: 0.5, width: 30, height: 5, layerCount: 3, onPlate: false,
        runs: [[2, 2, 12], [2, 2, 12, 2, 16, 18, 2, 21, 23], [2, 2, 12, 2, 16, 23]].map((r) => Int32Array.from(r)),
    };
    const starts = (refuse: (x: number) => boolean) => planOf(new Float32Array(0), refusing((req) => refuse(req.x)), stack)
        .plan.unsatisfiable.filter((u) => u.layer === 1 && 'adef'.includes(u.rule) && u.x > 1.5);
    assert.deepEqual(starts((x) => x > 1.5 && x < 1.9), [], 'the first one refused');
    assert.deepEqual(starts((x) => x > 2.0), [], 'the second one refused');
    assert.ok(starts((x) => x > 1.5).some((u) => u.rule === 'a'), 'both refused');
});

test('dimple floor: the lowest point of a pit in the top gets no tip and is not "cannot be made safe"', () => {
    const dimpled = lathe([[0, 5], [3, 5], [3, 8], [2, 8], [0, 7.78]]);
    const ideal = planOf(dimpled, idealPlacer());
    assert.ok(ideal.plan.tips.every((t) => Math.hypot(t.x, t.y, t.z - 7.78) > 0.3));
    const refused = planOf(dimpled, refusing((req) => req.z > 7));
    assert.ok(!refused.plan.unsatisfiable.some((u) => u.rule === 'a'), JSON.stringify(refused.plan.unsatisfiable));
    const spike = plan('spike', { place: () => null });
    assert.ok(spike.plan.unsatisfiable.some((u) => u.rule === 'a' && /downward point/.test(u.text)));
});
