import type { Joint, Knot, Segment, SupportState, Vec3 } from '../../types';
import {
    getSupportTypeDescriptor,
    LEAF_SPROUT_HOST_TYPES,
    parseKnotHostId,
    parseSegmentSelectionId,
    type SupportCollectionKey,
} from '../../supportTypeRegistry';

/** How close an existing knot or joint must be to the click to be reused as the fan's hub. */
export const SPROUT_ANCHOR_REUSE_MM = 3.0;

/** The support the W-click landed on, as the anchor search sees it. */
export interface SproutHost {
    /** Every `parentShaftId` a knot riding the clicked support carries. */
    hostIds: ReadonlySet<string>;
    /** Knots that belong to the clicked support though they ride another (a brace's two end knots). */
    ownKnotIds: ReadonlySet<string>;
    /** The clicked support's real segments; their joints may become the hub. */
    segments: readonly Segment[];
}

export type SproutAnchor =
    | { kind: 'knot'; knot: Knot }
    | { kind: 'joint'; joint: Joint; segment: Segment; isBottom: boolean }
    | { kind: 'clickPoint' };

/**
 * The support a W-click on `targetId` (the snap target's id) landed on.
 *
 * A shafted support owns every segment in its `segments`; a span support
 * (brace) is its own knot host and owns its two end knots.
 */
export function sproutHostOf(state: SupportState, targetId: string): SproutHost {
    const hostIds = new Set<string>([targetId]);
    const ownKnotIds = new Set<string>();

    const span = parseKnotHostId(targetId) ?? parseSegmentSelectionId(targetId);
    if (span) {
        const key = getSupportTypeDescriptor(span.typeId).location.key as SupportCollectionKey;
        const collection = state[key] as unknown as Record<string, { startKnotId?: string; endKnotId?: string }> | undefined;
        const entity = collection?.[span.entityId];
        if (entity?.startKnotId) ownKnotIds.add(entity.startKnotId);
        if (entity?.endKnotId) ownKnotIds.add(entity.endKnotId);
        return { hostIds, ownKnotIds, segments: [] };
    }

    for (const typeId of LEAF_SPROUT_HOST_TYPES) {
        const key = getSupportTypeDescriptor(typeId).location.key as SupportCollectionKey;
        const collection = state[key] as unknown as Record<string, { segments?: Segment[] }> | undefined;
        for (const entity of Object.values(collection ?? {})) {
            const segments = entity.segments ?? [];
            if (!segments.some((segment) => segment.id === targetId)) continue;
            for (const segment of segments) hostIds.add(segment.id);
            return { hostIds, ownKnotIds, segments };
        }
    }

    return { hostIds, ownKnotIds, segments: [] };
}

function distance(a: Vec3, b: Vec3): number {
    const dx = a.x - b.x;
    const dy = a.y - b.y;
    const dz = a.z - b.z;
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

/**
 * Where a leaf fan starts after a W-click at `clickPos` on `host`.
 *
 * An existing knot on the clicked support within `reuseMm` wins, then a joint
 * of it within `reuseMm`, else a new knot at the click point. Knots and joints
 * of every other support are ignored: a neighbouring stem's knot closer than
 * the clicked stem's own must never take the fan.
 */
export function resolveSproutAnchor(
    clickPos: Vec3,
    host: SproutHost,
    knots: Iterable<Knot>,
    reuseMm: number = SPROUT_ANCHOR_REUSE_MM,
): SproutAnchor {
    let closestKnot: Knot | null = null;
    let minKnotDist = Infinity;
    for (const knot of knots) {
        if (!host.hostIds.has(knot.parentShaftId) && !host.ownKnotIds.has(knot.id)) continue;
        const dist = distance(clickPos, knot.pos);
        if (dist < minKnotDist) {
            minKnotDist = dist;
            closestKnot = knot;
        }
    }
    if (closestKnot && minKnotDist < reuseMm) return { kind: 'knot', knot: closestKnot };

    let closest: { joint: Joint; segment: Segment; isBottom: boolean } | null = null;
    let minJointDist = Infinity;
    for (const segment of host.segments) {
        for (const [joint, isBottom] of [[segment.bottomJoint, true], [segment.topJoint, false]] as const) {
            if (!joint) continue;
            const dist = distance(clickPos, joint.pos);
            if (dist >= minJointDist) continue;
            minJointDist = dist;
            closest = { joint, segment, isBottom };
        }
    }
    if (closest && minJointDist < reuseMm) return { kind: 'joint', ...closest };

    return { kind: 'clickPoint' };
}
