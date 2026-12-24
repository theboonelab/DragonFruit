import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFixtures, buildTimingFixture, lathe, prismXZ } from '../../fixtures';
import { layerOfZ, rasterizeSoup, type LayerStack } from '../../layerStack';
import { normalizePeelSupportParams, peelPressure, tipStrength, type PeelSupportParams } from '../../params';
import { balance } from '../balance';
import { checkerSummary, reportToJson, runChecker, type CheckerReport, type CheckerRule, type CheckerTip } from '../checker';

const fx = new Map(buildFixtures().map((f) => [f.name, f]));
const params = normalizePeelSupportParams();
const raster = (positions: Float32Array) => rasterizeSoup(positions, { pxMm: 0.1, layerHeightMm: 0.05 });
const stacks = new Map<string, LayerStack>();
const stackOf = (name: string) => {
    if (!stacks.has(name)) stacks.set(name, raster(fx.get(name)!.positions));
    return stacks.get(name)!;
};
const check = (name: string, tips: CheckerTip[], p: PeelSupportParams = params) =>
    runChecker({ positions: fx.get(name)!.positions, stack: stackOf(name), tips, params: p });
let nextId = 0;
const tip = (x: number, y: number, z: number, d = 0.4, grounded = true): CheckerTip =>
    ({ id: `t${nextId++}`, x, y, z, contactDiameterMm: d, grounded });
const has = (r: CheckerReport, rule: CheckerRule) => r.counts[rule] > 0;
const list = (r: CheckerReport) => r.violations.map((v) => `${v.rule}: ${v.text}`).join('\n');

/** Hexagonal grid of points within radius `rMax` of the origin. */
function hexGrid(spacing: number, rMax: number): Array<[number, number]> {
    const out: Array<[number, number]> = [];
    const dy = (spacing * Math.sqrt(3)) / 2;
    const n = Math.ceil(rMax / dy) + 1;
    for (let j = -n; j <= n; j++) {
        for (let i = -n; i <= n; i++) {
            const x = i * spacing + (j % 2 !== 0 ? spacing / 2 : 0), y = j * dy;
            if (Math.hypot(x, y) <= rMax) out.push([x, y]);
        }
    }
    return out;
}

test('flat disc on a hexagonal grid of tips is safe', () => {
    const r = check('flat-disc', hexGrid(2.0, 9.7).map(([x, y]) => tip(x, y, 5.0)));
    assert.equal(r.ok, true, list(r));
    assert.ok(r.minCapacityMargin && r.minCapacityMargin.value >= 1);
    assert.match(checkerSummary(r), /^SAFE: no problems found/);
});

test('flat disc without tips: island, coverage, capacity (0) and balance fail', () => {
    const r = check('flat-disc', []);
    for (const rule of ['a', 'd', 'e', 'f'] as CheckerRule[]) assert.ok(has(r, rule), `rule ${rule}\n${list(r)}`);
    assert.equal(r.minCapacityMargin!.value, 0);
    assert.equal(r.perLayer[0].capacityMargin, 0);
    assert.equal(r.perLayer[0].balanceMargin, 0);
    assert.match(checkerSummary(r), /^NOT SAFE: \d+ problems/);
});

test('flat disc with one centred tip: no island problem, coverage and capacity fail', () => {
    const r = check('flat-disc', [tip(0, 0, 5)]);
    assert.ok(!has(r, 'a'), list(r));
    assert.ok(has(r, 'd'));
    assert.ok(has(r, 'e'));
});

test('offshoot held only under the post fails at the arm', () => {
    const tips: CheckerTip[] = [];
    for (const x of [0.8, 2, 3.2]) for (const y of [-1.2, 0, 1.2]) tips.push(tip(x, y, 5));
    const r = check('offshoot', tips);
    const s = stackOf('offshoot');
    const armFrom = layerOfZ(s, 15), armTo = layerOfZ(s, 18);
    const atArm = r.violations.filter((v) => (v.rule === 'e' || v.rule === 'f') && v.layerFrom <= armTo && v.layerTo >= armFrom);
    assert.ok(atArm.length > 0, list(r));
    const first = r.violations.filter((v) => (v.rule === 'c' || v.rule === 'd') && v.layerFrom <= armFrom && v.layerTo >= armFrom);
    assert.ok(first.length > 0, list(r));
});

test('cup: one suction cup over the wall layers, pull uses the full outline', () => {
    const r = check('cup', []);
    const s = stackOf('cup');
    assert.equal(r.suctionCups.length, 1);
    const cup = r.suctionCups[0];
    assert.ok(Math.abs(cup.firstLayer - layerOfZ(s, 7)) <= 1, `first ${cup.firstLayer}`);
    assert.equal(cup.lastLayer, s.layerCount - 1);
    assert.ok(Math.abs(cup.maxAreaMm2 - Math.PI * 8.5 * 8.5) < 3);
    const k = layerOfZ(s, 12);
    const want = peelPressure(params) * Math.PI * 100;
    assert.ok(Math.abs(r.perLayer[k].forceN - want) / want < 0.02, `${r.perLayer[k].forceN} vs ${want}`);
    assert.match(checkerSummary(r), /Suction cup at .* add a vent hole ≥ 2\.5–3\.5 mm/);
});

test('cup with a vent through the floor has no suction cup', () => {
    const vented = lathe([[1.5, 5], [10, 5], [10, 20], [8.5, 20], [8.5, 7], [1.5, 7], [1.5, 5]]);
    const r = runChecker({ positions: vented, stack: raster(vented), tips: [], params });
    assert.equal(r.suctionCups.length, 0);
});

test('tube: a hole at layer 0 is sealed on the plate, open when raised', () => {
    const onPlate = lathe([[5, 0], [8, 0], [8, 5], [5, 5], [5, 0]]);
    const raised = lathe([[5, 5], [8, 5], [8, 10], [5, 10], [5, 5]]);
    const a = runChecker({ positions: onPlate, stack: raster(onPlate), tips: [], params });
    const b = runChecker({ positions: raised, stack: raster(raised), tips: [], params });
    assert.equal(a.suctionCups.length, 1);
    assert.equal(a.suctionCups[0].firstLayer, 0);
    assert.equal(b.suctionCups.length, 0);
});

test('bridge: no tips fails (b); tips at mid-span and either side pass (b) and (c)', () => {
    const bare = check('bridge', []);
    assert.ok(has(bare, 'b'), list(bare));
    const held = check('bridge', [tip(9, 0, 10, 0.28), tip(6, 0, 10, 0.28), tip(12, 0, 10, 0.28)]);
    assert.ok(!has(held, 'b') && !has(held, 'c'), list(held));
});

test('spike: needs a tip at the apex', () => {
    assert.ok(has(check('spike', []), 'a'));
    const r = check('spike', [tip(0, 0, 5, 0.28)]);
    assert.ok(!has(r, 'a'), list(r));
});

test('cap on stem: the stem is a weak neck', () => {
    const r = check('cap-on-stem', []);
    const g = r.violations.filter((v) => v.rule === 'g');
    assert.ok(g.length > 0, list(r));
    assert.ok(g.every((v) => v.value! < 1));
    assert.ok(r.minNeckMargin && r.minNeckMargin.value < 1);
    assert.match(checkerSummary(r), /Weak necks/);
});

test('balance: one tip with an offset load, and two equal tips under a centred load', () => {
    const ts = tipStrength(params, 0.4), green = params.partGreenStrengthNPerMm2;
    const F = 1.0;
    const one = balance([{ x: 0, y: 0, d: 0.4, limit: ts }], [], 0.1, 2, 0, F, green);
    const a = Math.PI * 0.2 * 0.2, j = (a * a) / (4 * Math.PI);
    // I_xx = I_yy = j, I_xy = 0, e = (2, 0): β = F·2·j / j².
    const beta = (F * (2 * j)) / (j * j);
    const u = (F / a + 0.2 * Math.abs(beta)) / ts;
    assert.ok(Math.abs(one.beta - beta) / beta < 1e-9);
    assert.ok(Math.abs(one.maxU - u) / u < 1e-9);
    assert.ok(Math.abs(one.margin - 1 / u) < 1e-12);
    const two = balance([{ x: -1, y: 0, d: 0.4, limit: ts }, { x: 1, y: 0, d: 0.4, limit: ts }], [], 0.1, 0, 0, F, green);
    assert.ok(Math.abs(two.sigmaTips[0] - two.sigmaTips[1]) < 1e-12);
    assert.ok(Math.abs(two.sigmaTips[0] - F / (2 * a)) < 1e-9);
    assert.equal(balance([], [], 0.1, 0, 0, F, green).margin, 0);
});

test('neck cuts lie inside the body: a spike on its apex tip has none, the cap on its stem still has one', () => {
    // Written for safety factor 1.5 (hold level medium): at heavy the apex region is a real neck.
    const medium = normalizePeelSupportParams({ holdLevel: 'medium' });
    const spike = check('spike', [tip(0, 0, 5, 0.28)], medium);
    assert.ok(!has(spike, 'g'), list(spike));
    const bare = check('spike', [], medium);
    assert.ok(has(bare, 'e') && !has(bare, 'g'), list(bare));
    const cap = check('cap-on-stem', []);
    assert.ok(has(cap, 'g'), list(cap));
});

test('a ledge off a block more than 1 mm thick is measured from the healed block', () => {
    const positions = prismXZ([[0, 5], [10, 5], [10, 7], [11.5, 7], [11.5, 8], [0, 8]], -5, 5);
    const tips: CheckerTip[] = [];
    for (const x of [1, 3, 5, 7, 9]) for (const y of [-4, -2, 0, 2, 4]) tips.push(tip(x, y, 5));
    const r = runChecker({ positions, stack: raster(positions), tips, params });
    assert.ok(!has(r, 'c'), list(r));
});

/** Hand-built raised stack: 0.1 mm pixels, 0.25 mm layers (N_heal = 4); `layers[k]` holds (row, x0, x1) runs. */
const synthetic = (layers: number[][]): LayerStack => ({
    pxMm: 0.1, layerHeightMm: 0.25, zBaseMm: 5, originXMm: 0, originYMaxMm: 0.5, width: 40, height: 5,
    layerCount: layers.length, runs: layers.map((r) => Int32Array.from(r)), onPlate: false,
});
/** Level down-facing rectangle from x0 to x1 over row 2 at height z. */
const underside = (x0: number, x1: number, z: number) =>
    new Float32Array([x0, 0.2, z, x0, 0.3, z, x1, 0.3, z, x0, 0.2, z, x1, 0.3, z, x1, 0.2, z]);

test('overhang depth: inherited D holds for N_heal layers, then heals to 0', () => {
    // Strip island on layer 0 held at its left end, a 0.4 mm ledge off its right end on layer m.
    const ledgeAt = (m: number) => {
        const layers = Array.from({ length: m + 1 }, (_, k) => [2, 2, k === m ? 36 : 32]);
        const tips = [tip(0.25, 0.25, 5)];
        return runChecker({ positions: underside(3.2, 3.6, 5 + m * 0.25), stack: synthetic(layers), tips, params })
            .violations.filter((v) => v.rule === 'c');
    };
    const kept = ledgeAt(4);
    assert.equal(kept.length, 1);
    assert.ok(Math.abs(kept[0].value! - 2.7) < 0.01, `${kept[0].value}`);
    assert.equal(ledgeAt(5).length, 0);
});

test('overhang depth: equal D inherits the youngest material, and +∞ heals the same way', () => {
    // Untipped islands: A from layer 0, B on layer 2; one column over the gap between them, a ledge on layer m.
    const ledgeAt = (m: number) => {
        const layers = Array.from({ length: m + 1 }, (_, k) =>
            k < 2 ? [2, 2, 11] : k === 2 ? [2, 2, 11, 2, 12, 22] : [2, 11, k === m ? 16 : 12]);
        return runChecker({ positions: underside(1.2, 1.6, 5 + m * 0.25), stack: synthetic(layers), tips: [], params })
            .violations.filter((v) => v.rule === 'c');
    };
    const young = ledgeAt(6);
    assert.equal(young.length, 1);
    assert.equal(young[0].value, Infinity);
    assert.equal(ledgeAt(7).length, 0);
});

/** Body A on layers 0 and 1 (row 2, cols 2–11), held by two tips; `layers` from layer 1 up. */
const besideA = (above: number[][], tips = [tip(0.35, 0.25, 5), tip(1.05, 0.25, 5)]) =>
    runChecker({ positions: new Float32Array(0), stack: synthetic([[2, 2, 12], ...above]), tips, params });
const islandsAt = (r: CheckerReport, k: number) => r.violations.filter((v) => v.rule === 'a' && v.layer === k);

test('speck: a tiny island that joins the held body one layer up is a note, not a problem', () => {
    const r = besideA([[2, 2, 12, 2, 14, 16], [2, 2, 17], [2, 2, 17]]);
    assert.equal(r.ok, true, list(r));
    for (const rule of ['a', 'd', 'e', 'f'] as CheckerRule[]) assert.ok(!has(r, rule), `rule ${rule}\n${list(r)}`);
    assert.ok(r.minCapacityMargin!.value >= 1 && r.minBalanceMargin!.value >= 1, `${r.minCapacityMargin!.value} ${r.minBalanceMargin!.value}`);
    assert.ok(r.perLayer[1].capacityMargin >= 1 && r.perLayer[1].balanceMargin >= 1);
    assert.equal(r.specks.length, 1);
    assert.equal(r.specks[0].layer, 1);
    assert.ok(Math.abs(r.specks[0].areaMm2 - 0.02) < 1e-9);
    assert.match(r.specks[0].text, /^Layer 1 \(z 5\.38 mm\): speck of 0\.02 mm² at x 1\.5, y 0\.3 starts in mid-air and joins the part in the next layer$/);
    assert.match(checkerSummary(r), /\nSpecks \(note\) in 1 place: up to 0\.02 mm² start in mid-air and join the part in the next layer; too small to matter\n/);
    // 10 pixels (0.1 mm²) is still a speck.
    assert.equal(besideA([[2, 2, 12, 2, 14, 24], [2, 2, 25], [2, 2, 25]]).ok, true);
});

test('speck: an ungrounded tip on it holds nothing, still no pull problem; a tipped speck is not listed', () => {
    const r = besideA([[2, 2, 12, 2, 14, 16], [2, 2, 17], [2, 2, 17]], [tip(0.35, 0.25, 5), tip(1.05, 0.25, 5), tip(1.45, 0.25, 5.25, 0.24, false)]);
    assert.equal(r.ok, true, list(r));
    assert.equal(r.specks.length, 0);
});

test('not a speck: too big, joins later, joins only an untipped island, last layer', () => {
    const big = besideA([[2, 2, 12, 2, 14, 25], [2, 2, 26], [2, 2, 26]]);
    assert.equal(islandsAt(big, 1).length, 1, list(big));
    const later = besideA([[2, 2, 12, 2, 14, 16], [2, 2, 12, 2, 14, 16], [2, 2, 17], [2, 2, 17]]);
    assert.equal(islandsAt(later, 1).length, 1, list(later));
    const pair = besideA([[2, 2, 12, 2, 20, 22, 2, 25, 27], [2, 2, 12, 2, 20, 27], [2, 2, 12, 2, 20, 27]]);
    assert.equal(islandsAt(pair, 1).length, 2, list(pair));
    const last = besideA([[2, 2, 12, 2, 14, 16]]);
    assert.equal(islandsAt(last, 1).length, 1, list(last));
    // A tip that ends on the model holds nothing: the pair stays without a held start.
    const onModel = besideA([[2, 2, 12, 2, 20, 22, 2, 25, 27], [2, 2, 12, 2, 20, 27], [2, 2, 12, 2, 20, 27]],
        [tip(0.35, 0.25, 5), tip(1.05, 0.25, 5), tip(2.1, 0.25, 5.25, 0.24, false)]);
    assert.equal(islandsAt(onModel, 1).length, 1, list(onModel));
    for (const r of [big, later, pair, last, onModel]) assert.equal(r.specks.length, 0);
});

test('speck: joining an island that a grounded tip holds counts too, also in layer 0', () => {
    const pair = besideA([[2, 2, 12, 2, 20, 22, 2, 25, 27], [2, 2, 12, 2, 20, 27], [2, 2, 12, 2, 20, 27]],
        [tip(0.35, 0.25, 5), tip(1.05, 0.25, 5), tip(2.1, 0.25, 5.25)]);
    assert.equal(islandsAt(pair, 1).length, 0, list(pair));
    assert.equal(pair.specks.length, 1);
    assert.ok(Math.abs(pair.specks[0].x - 2.6) < 1e-9, `${pair.specks[0].x}`);
    const first = runChecker({
        positions: new Float32Array(0), stack: synthetic([[2, 2, 12, 2, 14, 16], [2, 2, 17], [2, 2, 17]]),
        tips: [tip(0.35, 0.25, 5), tip(1.05, 0.25, 5)], params,
    });
    assert.equal(first.ok, true, list(first));
    assert.equal(first.specks.length, 1);
});

test('speck: the join may chain through another island of the same layer', () => {
    // Layer 1: A, island m (cols 16–17), island r (cols 22–23). Layer 2: A+m joined (cols 2–15), m+r joined (cols 17–23).
    const r = besideA([[2, 2, 12, 2, 16, 18, 2, 22, 24], [2, 2, 16, 2, 17, 24], [2, 2, 24]]);
    assert.equal(r.ok, true, list(r));
    assert.equal(r.specks.length, 2);
});

test('speck: the body it joins is still checked from the next layer on', () => {
    // Untipped: A fails from layer 0; the merged body keeps failing at layers 2 and 3.
    const r = besideA([[2, 2, 12, 2, 14, 16], [2, 2, 17], [2, 2, 17]], []);
    assert.equal(r.specks.length, 1);
    assert.ok(r.violations.some((v) => v.rule === 'e' && v.layerTo === 3), list(r));
});

test('sub-pixel low point: a speck when its next layer is part of the body, a problem when that is an island', () => {
    // A 0.02 mm needle pointing down at (1.45, 0.25, 5.3), layer 1.
    const needle = lathe([[0, 5.3], [0.02, 5.4], [0, 5.4]], 8, 1.45, 0.25);
    const at = (above: number[][]) => runChecker({
        positions: needle, stack: synthetic([[2, 2, 12], [2, 2, 12], ...above]), tips: [tip(0.35, 0.25, 5), tip(1.05, 0.25, 5)], params,
    });
    const joins = at([[2, 2, 17], [2, 2, 17]]);
    assert.ok(!joins.violations.some((v) => /low point/.test(v.text)), list(joins));
    assert.equal(joins.specks.length, 1);
    assert.match(joins.specks[0].text, /^Layer 1 \(z 5\.38 mm\): low point at x 1\.5, y 0\.3 is smaller than a pixel and joins the part in the next layer$/);
    const apart = at([[2, 2, 12, 2, 13, 25], [2, 2, 25]]);
    assert.ok(apart.violations.some((v) => /low point/.test(v.text)), list(apart));
    assert.equal(apart.specks.length, 0);
});

test('pinhole: a sealed hole of a speck\'s size on one layer is one note, not a suction cup line', () => {
    // Rows 1–3, cols 2–11; a one-pixel hole at row 2, col 6 on the given layers.
    const solid = [1, 2, 12, 2, 2, 12, 3, 2, 12], holed = [1, 2, 12, 2, 2, 6, 2, 7, 12, 3, 2, 12];
    const run = (layers: number[][]) => runChecker({ positions: new Float32Array(0), stack: synthetic(layers), tips: [], params });
    const pin = run([solid, holed, solid]);
    assert.equal(pin.suctionCups.length, 1);
    const s = checkerSummary(pin);
    assert.doesNotMatch(s, /Suction cup/);
    assert.match(s, /\nPinholes \(note\) in 1 place: sealed holes up to 0\.01 mm² on one layer; too small to need a vent\n/);
    assert.match(checkerSummary(run([solid, holed, holed, solid])), /\nSuction cup at .* add a vent hole ≥ 2\.5–3\.5 mm\n/);
});

test('dimple floor: the lowest point of a pit in the top is no low point; a needle apex still is', () => {
    // Raised cylinder with a shallow conical pit in its top, apex at z 7.78.
    const dimpled = lathe([[0, 5], [3, 5], [3, 8], [2, 8], [0, 7.78]]);
    const r = runChecker({ positions: dimpled, stack: raster(dimpled), tips: [], params });
    assert.ok(!r.violations.some((v) => /low point/.test(v.text)), list(r));
    assert.ok(check('spike', []).violations.some((v) => /low point/.test(v.text)));
    // Near-vertical sides (3° from the axis) still hang.
    const sharp = lathe([[0, 5], [0.3, 5 + 0.3 / Math.tan((3 * Math.PI) / 180)], [0.3, 12], [0, 12]], 32);
    const n = runChecker({ positions: sharp, stack: raster(sharp), tips: [], params });
    assert.ok(n.violations.some((v) => /low point/.test(v.text)), list(n));
});

test('same input twice gives identical JSON', () => {
    const tips = [tip(0, 0, 5), tip(2, 0, 5), tip(12, 0, 14.5, 0.28)];
    assert.equal(reportToJson(check('offshoot', tips)), reportToJson(check('offshoot', tips)));
});

test('tips: attach up to 1 mm above, on pixel edges; far tips are unattached', () => {
    const s = stackOf('offshoot');
    const edgeX = s.originXMm + 20 * s.pxMm;
    const r = check('offshoot', [
        tip(edgeX, 0, 5 - s.layerHeightMm / 2, 0.4, true),
        tip(12, 0, 14.2, 0.28, false),
        tip(12, 0, 13, 0.28, false),
        tip(40, 0, 5),
    ]);
    assert.deepEqual(r.unattachedTips, ['t' + (nextId - 2), 't' + (nextId - 1)]);
    assert.equal(r.tipCount, 4);
    assert.equal(r.groundedTipCount, 2);
});

test('unreachable undersides report D as infinity, written as "inf" in JSON', () => {
    // A ledge 0.5 mm over an untipped raised base: the base's +∞ D has not healed yet.
    const step = prismXZ([[0, 5], [4, 5], [4, 5.5], [10, 5.5], [10, 6.5], [0, 6.5]], -2, 2);
    const r = runChecker({ positions: step, stack: raster(step), tips: [], params });
    const c = r.violations.filter((v) => v.rule === 'c');
    assert.ok(c.length > 0, list(r));
    assert.equal(c[0].value, Infinity);
    const json = reportToJson(r);
    assert.ok(!/NaN|Infinity|null/.test(json.replace(/"min\w+Margin": null/g, '')), 'non-finite number leaked');
    const back = JSON.parse(json) as { violations: Array<{ rule: string; value: unknown }> };
    assert.equal(back.violations.find((v) => v.rule === 'c')!.value, 'inf');
    for (const row of r.perLayer) {
        assert.ok(!Number.isNaN(row.capacityMargin) && !Number.isNaN(row.balanceMargin) && !Number.isNaN(row.neckMargin));
    }
});

test('bridge posts merge into one body at the slab without breaking violation runs', () => {
    const r = check('bridge', []);
    const s = stackOf('bridge');
    const kb = layerOfZ(s, 10);
    const b = r.violations.filter((v) => v.rule === 'b');
    assert.equal(b.length, 1);
    assert.equal(b[0].layerFrom, kb);
});

test('50 mm sphere with ~600 tips checks in under 20 s', () => {
    const f = buildTimingFixture();
    const stack = raster(f.positions);
    const tips = hexGrid(1.55, 20).map(([x, y]) => tip(x, y, 30 - Math.sqrt(625 - x * x - y * y), 0.4));
    assert.ok(tips.length > 550 && tips.length < 650, `${tips.length} tips`);
    const t0 = performance.now();
    const r = runChecker({ positions: f.positions, stack, tips, params });
    const ms = performance.now() - t0;
    assert.ok(ms < 20000, `${ms.toFixed(0)} ms`);
    assert.equal(r.unattachedTips.length, 0);
    assert.equal(r.perLayer.length, stack.layerCount);
});
