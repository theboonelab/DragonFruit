import test from 'node:test';
import assert from 'node:assert/strict';
import { concatSoups, lathe, prismXZ } from '../../fixtures';
import { computePlateContact } from '../plate';

const H = 0.05;
const box = (z0: number) => prismXZ([[0, z0], [10, z0], [10, z0 + 5], [0, z0 + 5]], 0, 10);
const foot = (x: number) => lathe([[0, 0], [1, 0], [1, 1], [0, 1]], 96, x, 5);
const disc96 = (r: number) => (96 / 2) * Math.sin((2 * Math.PI) / 96) * r * r;
const near = (a: number, b: number, rel: number) => Math.abs(a - b) <= rel * Math.max(1e-9, Math.abs(b));

test('plate contact: a part on the plate and a support foot beside it, split into part and supports', () => {
    const c = computePlateContact(box(0), foot(20), H);
    assert.ok(c.withSupports);
    assert.equal(c.zMm, H / 2);
    assert.ok(near(c.partMm2, 100, 0.01), `part ${c.partMm2}`);
    assert.ok(near(c.supportsMm2, disc96(1), 0.03), `supports ${c.supportsMm2}`);
    assert.ok(near(c.totalMm2, 100 + disc96(1), 0.01), `total ${c.totalMm2}`);
});

test('plate contact: a lifted part counts only its supports; overlap is counted once', () => {
    const lifted = computePlateContact(box(5), concatSoups(foot(3), foot(7)), H);
    assert.equal(lifted.partMm2, 0);
    assert.ok(lifted.totalMm2 > 0);
    assert.ok(near(lifted.totalMm2, 2 * disc96(1), 0.03), `total ${lifted.totalMm2}`);
    // A foot under a part that stands on the plate adds nothing where they overlap.
    const under = computePlateContact(box(0), foot(5), H);
    assert.ok(near(under.totalMm2, 100, 0.01), `total ${under.totalMm2}`);
    assert.ok(under.supportsMm2 < 0.5, `supports ${under.supportsMm2}`);
});

test('plate contact without support geometry counts the part only', () => {
    const c = computePlateContact(box(0), null, H);
    assert.equal(c.withSupports, false);
    assert.ok(near(c.totalMm2, 100, 0.01));
    assert.equal(c.supportsMm2, 0);
});
