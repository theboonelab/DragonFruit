/**
 * Keep supports out of the part (SUPPORT-OVERVIEW.md rule 11): the solid elements of a
 * support as the slicer builds them (shaft segments, contact cones, braces, root feet)
 * and the exact gap between each and the model.
 *
 * The stock router checks shafts on a 0.5 mm grid and a fan leaf with three rays, so a
 * leaf or bridge could graze or cut a corner. This gate measures the distance from the
 * element's axis to the nearest triangle. It needs no inside / outside sign (unreliable at
 * sharp edges): every column starts outside the part, so an axis that enters it crosses
 * the surface, where the distance is 0.
 */
import * as THREE from 'three';
import type { Segment, SupportState, Vec3 } from '../types';
import { SUPPORT_TYPES, getSupportTypeDescriptor, type SupportTypeId } from '../supportTypeRegistry';
import { resolveSegmentEndpoints } from '../SupportPrimitives/Knot/segmentEndpoints';
import { getFinalSocketPosition } from '../SupportPrimitives/ContactCone/contactConeUtils';
import type { ContactCone } from '../SupportPrimitives/ContactCone/types';
import { getOrCreateSDFCache } from '../PlacementLogic/Pathfinding/SDFCachePool';
import type { SDFCache } from '../PlacementLogic/Pathfinding/SDFCache';

/** Free gap a shaft, foot or brace keeps from the part (mm); less would fuse in the resin. */
export const SHAFT_GAP_MM = 0.1;
/** Around its own contact a tip touches the part on purpose; the gate starts past this (mm). */
export const CONTACT_ZONE_MM = 0.6;
/** Thinnest step of the walk along an axis (mm). */
const MIN_STEP_MM = 0.05;

export type SupportElementKind = 'shaft' | 'cone' | 'brace' | 'root';

export interface SupportElement {
    entityId: string;
    typeId: SupportTypeId;
    kind: SupportElementKind;
    ax: number; ay: number; az: number; ra: number;
    bx: number; by: number; bz: number; rb: number;
    /** The support's own contacts: touching the part there is the point of it. */
    contacts: Vec3[];
}

type AnyEntity = { id: string; modelId?: string; rootId?: string; segments?: Segment[]; typeId?: SupportTypeId } & Record<string, unknown>;

function element(
    entityId: string, typeId: SupportTypeId, kind: SupportElementKind, a: Vec3, b: Vec3, ra: number, rb: number, contacts: Vec3[],
): SupportElement {
    return { entityId, typeId, kind, ax: a.x, ay: a.y, az: a.z, ra, bx: b.x, by: b.y, bz: b.z, rb, contacts };
}

/** The solid elements of one support entity, in world mm. */
export function supportElements(state: SupportState, typeId: SupportTypeId, entity: AnyEntity): SupportElement[] {
    const d = getSupportTypeDescriptor(typeId);
    const out: SupportElement[] = [];
    const root = d.ownsRoot ? state.roots[entity.rootId ?? ''] ?? null : null;
    const knotEdges = d.edges.filter((e) => e.to === 'knots');
    const knotAt = (i: number) => (knotEdges[i] ? state.knots[entity[knotEdges[i].field] as string] ?? null : null);
    const hostKnot = knotAt(0);
    const contacts = d.contactFields
        .map((f) => (entity[f] as { pos?: Vec3 } | undefined)?.pos)
        .filter((p): p is Vec3 => !!p);

    if (root) {
        const p = root.transform.pos;
        const topZ = p.z + root.diskHeight + root.coneHeight;
        const topR = (entity.segments?.[0]?.diameter ?? root.diameter) / 2;
        out.push(element(entity.id, typeId, 'root', { x: p.x, y: p.y, z: p.z + root.diskHeight }, { x: p.x, y: p.y, z: topZ }, root.diameter / 2, topR, contacts));
    }
    (entity.segments ?? []).forEach((seg, i) => {
        const ep = resolveSegmentEndpoints(entity as never, seg, i, { root, hostKnot });
        if (ep) out.push(element(entity.id, typeId, 'shaft', ep.start, ep.end, seg.diameter / 2, seg.diameter / 2, contacts));
    });
    if (d.lower.kind === 'knot' && d.upper.kind === 'knot' && !d.hasSegments) {
        // Drawn and sliced at the mean of its host shafts (as the exporter does), not at its profile.
        const end = knotAt(1);
        if (hostKnot && end) {
            const own = (entity.profile as { diameter?: number } | undefined)?.diameter ?? 1;
            const r = ((hostKnot.diameter ?? own + 0.1) - 0.1 + (end.diameter ?? own + 0.1) - 0.1) / 4;
            out.push(element(entity.id, typeId, 'brace', hostKnot.pos, end.pos, r, r, contacts));
        }
    }
    for (const f of d.contactFields) {
        const c = entity[f] as ContactCone | undefined;
        if (!c?.pos || !c.normal || c.profile?.lengthMm === undefined) continue;
        const socket = getFinalSocketPosition(c);
        const start = {
            x: socket.x - c.normal.x * c.profile.lengthMm,
            y: socket.y - c.normal.y * c.profile.lengthMm,
            z: socket.z - c.normal.z * c.profile.lengthMm,
        };
        const rTip = c.profile.contactDiameterMm / 2, rBody = c.profile.bodyDiameterMm / 2;
        // Two shapes: the view stands the cone off the surface on a disk, the slicer builds one
        // straight cone from the contact itself, which can cut a slope the stand-off clears.
        out.push(element(entity.id, typeId, 'cone', start, socket, rTip, rBody, contacts));
        out.push(element(entity.id, typeId, 'cone', c.pos, socket, rTip, rBody, contacts));
    }
    return out;
}

/** Every element of the model's supports, braces included. */
export function allSupportElements(state: SupportState, modelId: string): SupportElement[] {
    const out: SupportElement[] = [];
    for (const d of SUPPORT_TYPES) {
        const coll = state[d.location.key] as unknown as Record<string, AnyEntity> | undefined;
        for (const id of Object.keys(coll ?? {}).sort()) {
            const e = coll![id];
            if (e.modelId === modelId) out.push(...supportElements(state, d.id, e));
        }
    }
    return out;
}

/** Does the element come closer to the part than its gap allows, outside its own contact zone? */
export function elementHitsPart(sdf: SDFCache, e: SupportElement, extraRadiusMm = 0): boolean {
    const dx = e.bx - e.ax, dy = e.by - e.ay, dz = e.bz - e.az;
    const len = Math.hypot(dx, dy, dz);
    const gap = (e.kind === 'cone' ? 0 : SHAFT_GAP_MM + extraRadiusMm);
    const rMax = Math.max(e.ra, e.rb) + gap;
    let t = 0;
    for (;;) {
        const x = e.ax + dx * t, y = e.ay + dy * t, z = e.az + dz * t;
        let nearContact = Infinity;
        for (const c of e.contacts) nearContact = Math.min(nearContact, Math.hypot(x - c.x, y - c.y, z - c.z));
        const dist = Math.abs(sdf.exactSignedDistanceAt(x, y, z));
        if (nearContact >= CONTACT_ZONE_MM && dist < e.ra + (e.rb - e.ra) * t + gap) return true;
        if (t >= 1 || len < 1e-9) return false;
        t = Math.min(1, t + Math.max(MIN_STEP_MM, dist - rMax) / len);
    }
}

/** The part's distance field, refreshed to the mesh's current pose; null without a BVH. */
export function partDistanceField(mesh: THREE.Mesh): SDFCache | null {
    if (!(mesh.geometry as { boundsTree?: unknown }).boundsTree) return null;
    const sdf = getOrCreateSDFCache(mesh);
    sdf.refreshMatrix();
    return sdf;
}

/** Ids of the model's supports (and braces) with an element in the part. */
export function supportsInPart(state: SupportState, modelId: string, mesh: THREE.Mesh, only?: ReadonlySet<string>): Set<string> {
    const sdf = partDistanceField(mesh);
    const out = new Set<string>();
    if (!sdf) return out;
    for (const e of allSupportElements(state, modelId)) {
        if (only && !only.has(e.entityId)) continue;
        if (!out.has(e.entityId) && elementHitsPart(sdf, e)) out.add(e.entityId);
    }
    return out;
}
