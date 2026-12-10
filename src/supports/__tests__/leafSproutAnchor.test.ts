import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveSproutAnchor, sproutHostOf, type SproutHost } from '../SupportTypes/Leaf/leafSproutAnchor';
import { knotHostId, spanKnotHostType } from '../supportTypeRegistry';
import type { Knot, Segment, SupportState, Vec3 } from '../types';

/**
 * W-click leaf fanning: the fan's hub must come from the stem that was
 * clicked. Two vertical trunks stand 2 mm apart — closer than the 3 mm reuse
 * radius — so the neighbour's knots and joints sit within reach of a click on
 * the other stem. Each "old" assertion runs the search over every support, as
 * the controller did before, and shows the neighbour winning.
 */

const v = (x: number, y: number, z: number): Vec3 => ({ x, y, z });

/** A two-segment vertical stem at `x`, bending at `midZ`, top at z=20. */
function stem(prefix: string, x: number, midZ: number): Segment[] {
    const j0 = { id: `${prefix}-j0`, pos: v(x, 0, 0), diameter: 0.9 };
    const j1 = { id: `${prefix}-j1`, pos: v(x, 0, midZ), diameter: 0.9 };
    const j2 = { id: `${prefix}-j2`, pos: v(x, 0, 20), diameter: 0.9 };
    return [
        { id: `${prefix}-s0`, diameter: 0.8, bottomJoint: j0, topJoint: j1 },
        { id: `${prefix}-s1`, diameter: 0.8, bottomJoint: j1, topJoint: j2 },
    ] as Segment[];
}

const stemA = stem('a', 0, 10);
const stemB = stem('b', 2, 6);

const hostA: SproutHost = { hostIds: new Set(stemA.map((s) => s.id)), ownKnotIds: new Set(), segments: stemA };
const everySupport: SproutHost = {
    hostIds: new Set([...stemA, ...stemB].map((s) => s.id)),
    ownKnotIds: new Set(),
    segments: [...stemA, ...stemB],
};

test('a neighbouring stem\'s knot within 3 mm does not take the fan', () => {
    const knotOnB: Knot = { id: 'kb', parentShaftId: 'b-s0', t: 0.8, pos: v(2, 0, 5) };
    const click = v(0, 0, 5); // 2 mm from kb; A's own joints are 5 mm away

    const old = resolveSproutAnchor(click, everySupport, [knotOnB]);
    assert.equal(old.kind, 'knot');

    assert.deepEqual(resolveSproutAnchor(click, hostA, [knotOnB]), { kind: 'clickPoint' });
});

test('a neighbouring stem\'s joint within 3 mm does not take the fan', () => {
    const click = v(0, 0, 6); // 2 mm from B's bend joint; A's joints are 4 and 6 mm away

    const old = resolveSproutAnchor(click, everySupport, []);
    assert.equal(old.kind, 'joint');
    if (old.kind === 'joint') assert.ok(old.segment.id.startsWith('b-'));

    assert.deepEqual(resolveSproutAnchor(click, hostA, []), { kind: 'clickPoint' });
});

test('the clicked stem\'s own joint wins even when the neighbour\'s is closer', () => {
    const click = v(1.4, 0, 19); // B's top joint 1.17 mm, A's top joint 1.72 mm

    const old = resolveSproutAnchor(click, everySupport, []);
    assert.equal(old.kind, 'joint');
    if (old.kind === 'joint') assert.equal(old.segment.id, 'b-s1');

    const r = resolveSproutAnchor(click, hostA, []);
    assert.equal(r.kind, 'joint');
    if (r.kind === 'joint') {
        assert.equal(r.segment.id, 'a-s1');
        assert.equal(r.isBottom, false);
        assert.deepEqual(r.joint.pos, v(0, 0, 20));
    }
});

test('the clicked stem\'s own knot wins even when the neighbour\'s is closer', () => {
    const knotOnA: Knot = { id: 'ka', parentShaftId: 'a-s1', t: 0.2, pos: v(0, 0, 12) };
    const knotOnB: Knot = { id: 'kb', parentShaftId: 'b-s1', t: 0.6, pos: v(2, 0, 14) };
    const click = v(0.9, 0, 14); // 1.1 mm from kb, 2.2 mm from ka

    const r = resolveSproutAnchor(click, hostA, [knotOnB, knotOnA]);
    assert.equal(r.kind, 'knot');
    if (r.kind === 'knot') assert.equal(r.knot.id, 'ka');
});

test('nothing within 3 mm on the clicked stem → a new knot at the click', () => {
    const knotOnA: Knot = { id: 'ka', parentShaftId: 'a-s1', t: 0.5, pos: v(0, 0, 15) };
    assert.deepEqual(resolveSproutAnchor(v(0, 0, 4.5), hostA, [knotOnA]), { kind: 'clickPoint' });
});

test('sproutHostOf takes every segment of the clicked trunk and nothing of its neighbour', () => {
    const state = {
        trunks: {
            A: { id: 'A', segments: stemA },
            B: { id: 'B', segments: stemB },
        },
        knots: {},
    } as unknown as SupportState;

    const host = sproutHostOf(state, 'a-s1');
    assert.deepEqual([...host.hostIds].sort(), ['a-s0', 'a-s1']);
    assert.deepEqual(host.segments.map((s) => s.id), ['a-s0', 'a-s1']);
    assert.equal(host.ownKnotIds.size, 0);

    const unknown = sproutHostOf(state, 'nope');
    assert.deepEqual([...unknown.hostIds], ['nope']);
    assert.equal(unknown.segments.length, 0);
});

test('a brace click may reuse its own end knot but not a trunk knot beside it', () => {
    const braceTarget = knotHostId(spanKnotHostType(), 'br');
    const startKnot: Knot = { id: 'k-start', parentShaftId: 'a-s0', t: 0.5, pos: v(0, 0, 5) };
    const endKnot: Knot = { id: 'k-end', parentShaftId: 'b-s1', t: 0.07, pos: v(2, 0, 7) };
    const strayOnB: Knot = { id: 'k-stray', parentShaftId: 'b-s1', t: 0.03, pos: v(2, 0, 6.4) };
    const state = {
        trunks: { A: { id: 'A', segments: stemA }, B: { id: 'B', segments: stemB } },
        braces: { br: { id: 'br', startKnotId: 'k-start', endKnotId: 'k-end' } },
        knots: { 'k-start': startKnot, 'k-end': endKnot, 'k-stray': strayOnB },
    } as unknown as SupportState;

    const host = sproutHostOf(state, braceTarget);
    assert.deepEqual([...host.ownKnotIds].sort(), ['k-end', 'k-start']);
    assert.equal(host.segments.length, 0);

    // On the span near B: 0.45 mm from the stray trunk knot, 0.57 mm from the brace's end knot.
    const r = resolveSproutAnchor(v(1.6, 0, 6.6), host, [strayOnB, startKnot, endKnot]);
    assert.equal(r.kind, 'knot');
    if (r.kind === 'knot') assert.equal(r.knot.id, 'k-end');
});
