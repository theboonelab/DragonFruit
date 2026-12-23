import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    createDefaultPeelSupportParams,
    normalizePeelSupportParams,
    PEEL_SUPPORT_ADVANCED_CONSTRAINTS,
    spreadReach,
} from '../params';

test('advanced numbers are clamped: negative → min, NaN → default, maxRounds whole', () => {
    const d = createDefaultPeelSupportParams();
    const p = normalizePeelSupportParams({
        analysisPxMm: -1,
        shaftTipRatio: -3,
        partGreenStrengthNPerMm2: Number.NaN,
        maxRounds: 2.6,
    });
    assert.equal(p.analysisPxMm, PEEL_SUPPORT_ADVANCED_CONSTRAINTS.analysisPxMm.min);
    assert.equal(p.shaftTipRatio, PEEL_SUPPORT_ADVANCED_CONSTRAINTS.shaftTipRatio.min);
    assert.equal(p.partGreenStrengthNPerMm2, d.partGreenStrengthNPerMm2);
    assert.equal(p.maxRounds, 3);
});

test('defaults pass through unchanged', () => {
    assert.deepEqual(normalizePeelSupportParams({}), createDefaultPeelSupportParams());
});

test('coverage curve: bad points dropped, sorted by dz; nothing valid → default curve', () => {
    const d = createDefaultPeelSupportParams();
    const p = normalizePeelSupportParams({ coverageCurve: [[5, 15], [-1, 2], [Number.NaN, 1], [3.2, 0]] });
    assert.deepEqual(p.coverageCurve, [[3.2, 0], [5, 15]]);
    const q = normalizePeelSupportParams({ coverageCurve: [[-1, -1]] });
    assert.deepEqual(q.coverageCurve, d.coverageCurve);
});

test('even spread: per-level radius, clamped and defaulted; steeper undersides reach further', () => {
    const d = normalizePeelSupportParams();
    assert.deepEqual(d.spreadRadiusMm, { light: 4.5, medium: 4, heavy: 3.5 });
    // Settings saved before the rule existed get the defaults.
    assert.deepEqual(normalizePeelSupportParams({ holdLevel: 'light' }).spreadRadiusMm, d.spreadRadiusMm);
    const p = normalizePeelSupportParams({ holdLevel: 'light', spreadRadiusMm: { light: 0.1, medium: 6, heavy: Number.NaN } });
    assert.deepEqual(p.spreadRadiusMm, { light: 1.5, medium: 6, heavy: 3.5 });
    assert.ok(Math.abs(spreadReach(p, 0) - 1.5) < 1e-9);
    assert.ok(Math.abs(spreadReach(p, 60) - 1.5 * Math.SQRT2) < 1e-9);
});
