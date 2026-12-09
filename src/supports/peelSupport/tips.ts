/**
 * Tips: the contact points the rules count. Shared input plumbing — reading the
 * contacts out of a support state is not placement logic, so both the planner and
 * the checker harnesses use it.
 */
import type { SupportState } from '../types';
import { SUPPORT_TYPES, contactEndpointsFor } from '../supportTypeRegistry';

export interface SupportTip {
    id: string;
    x: number; y: number; z: number;
    contactDiameterMm: number;
    /** False when the support's column ends on the model (twig, stick): no force anchor. */
    grounded: boolean;
    /** Entity id and contact field it came from. */
    entityId: string;
    typeId: string;
}

/** Types whose both ends sit on the model. */
const MODEL_TO_MODEL = new Set(['twig', 'stick']);

/** Every model contact of `modelId` (all models when omitted), in deterministic order. */
export function tipsFromSupportState(state: SupportState, modelId?: string): SupportTip[] {
    const out: SupportTip[] = [];
    for (const descriptor of SUPPORT_TYPES) {
        const collection = state[descriptor.location.key] as unknown as Record<string, Record<string, unknown>> | undefined;
        if (!collection) continue;
        for (const id of Object.keys(collection).sort()) {
            const entity = collection[id];
            if (modelId !== undefined && entity.modelId !== modelId) continue;
            for (const contact of contactEndpointsFor(descriptor.id)) {
                const c = entity[contact.field] as {
                    pos?: { x: number; y: number; z: number };
                    contactDiameterMm?: number;
                    profile?: { contactDiameterMm?: number };
                } | undefined;
                if (!c?.pos) continue;
                const d = c.contactDiameterMm ?? c.profile?.contactDiameterMm ?? 0.3;
                out.push({
                    id: `${id}:${contact.field}`,
                    x: c.pos.x, y: c.pos.y, z: c.pos.z,
                    contactDiameterMm: d,
                    grounded: !MODEL_TO_MODEL.has(descriptor.id),
                    entityId: id,
                    typeId: descriptor.id,
                });
            }
        }
    }
    return out;
}
