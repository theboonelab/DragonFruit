/**
 * Dev check: the peel-aware planner with the ideal placer on every fixture, then the checker.
 * Usage: node --import tsx --import ./scripts/test-unit/register.mjs scripts/peel-support/dev-ideal.ts [fixture...]
 */
import { buildFixtures, buildTimingFixture } from '../../src/supports/peelSupport/fixtures';
import { normalizePeelSupportParams } from '../../src/supports/peelSupport/params';
import { idealPlacer, planPeelSupports } from '../../src/supports/peelSupport/planner';
import { rasterizeSoup } from '../../src/supports/peelSupport/layerStack';
import { checkerSummary, runChecker } from '../../src/supports/peelSupport/checker/checker';

const wanted = process.argv.slice(2);
const fixtures = [...buildFixtures(), buildTimingFixture()].filter((f) => wanted.length === 0 || wanted.includes(f.name));
const params = normalizePeelSupportParams({
    holdLevel: (process.env.PEEL_LEVEL as 'light' | 'medium' | 'heavy' | undefined) ?? undefined,
    style: (process.env.PEEL_STYLE as 'fine' | 'standard' | 'thick' | undefined) ?? undefined,
});
for (const f of fixtures) {
    const t0 = performance.now();
    const stack = rasterizeSoup(f.positions, { pxMm: params.analysisPxMm, layerHeightMm: 0.05 });
    const plan = planPeelSupports({ positions: f.positions, params, existingTips: [], placer: idealPlacer(), layerHeightMm: 0.05, stack });
    const t1 = performance.now();
    const report = runChecker({
        positions: f.positions, stack, params, unsatisfiable: plan.unsatisfiable,
        tips: plan.tips.map((t) => ({ id: t.id, x: t.x, y: t.y, z: t.z, contactDiameterMm: t.d, grounded: t.grounded })),
    });
    const t2 = performance.now();
    console.log(`=== ${f.name}: ${plan.tips.length} tips ${JSON.stringify(plan.stats.tipsBySource)} upgrades ${plan.stats.upgrades} rounds ${plan.stats.rounds} plan ${(t1 - t0).toFixed(0)} ms check ${(t2 - t1).toFixed(0)} ms`);
    console.log(`    timings ${JSON.stringify(Object.fromEntries(Object.entries(plan.stats.timingsMs).map(([k, v]) => [k, Math.round(v)])))}`);
    for (const u of plan.unsatisfiable) console.log(`    UNSAT ${u.rule} ${u.text}`);
    console.log(checkerSummary(report).split('\n').map((l) => `    ${l}`).join('\n'));
    for (const v of report.violations.slice(0, 6)) console.log(`    - (${v.rule}) ${v.text}`);
}
