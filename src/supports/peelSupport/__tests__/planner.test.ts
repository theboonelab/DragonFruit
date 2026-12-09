import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFixtures } from '../fixtures';
import { rasterizeSoup, type LayerStack } from '../layerStack';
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
