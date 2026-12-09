/**
 * Read-only probe for the in-app proof over the WebView debug port (patch tools
 * df_peel_proof.mjs): the active model's support set as a count + hash (Remove all /
 * Replace all / undo restore "the identical set") and its tips' built contact
 * diameters (built diameter per style). Reads the store; changes nothing.
 */
import { getSnapshot } from '../../state';
import { collectCascade, groupByCollection } from '../../supportCascade';
import { modelCascadeSeeds } from '../../PlacementLogic/SupportModelLinker';
import { tipsFromSupportState } from '../tips';

export interface SupportProbe {
    modelId: string;
    entities: number;
    /** FNV-1a over the sorted entity JSON (the interaction fields are not entities). */
    hash: string;
    tips: Array<{ typeId: string; d: number; x: number; y: number; z: number }>;
}

function fnv1a(text: string): string {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        h ^= text.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
}

export function supportProbe(modelId: string | null): SupportProbe | null {
    if (!modelId) return null;
    const state = getSnapshot();
    const seeds = modelCascadeSeeds({ collections: state, modelIds: [modelId] })
        .filter((seed) => (state[seed.collection] as Record<string, unknown>)[seed.id]);
    const lines: string[] = [];
    if (seeds.length > 0) {
        for (const [key, ids] of groupByCollection(collectCascade(state, seeds))) {
            const record = state[key] as Record<string, unknown>;
            for (const id of ids) if (record[id]) lines.push(`${key}:${JSON.stringify(record[id])}`);
        }
    }
    lines.sort();
    const tips = tipsFromSupportState(state, modelId)
        .map((t) => ({ typeId: t.typeId, d: t.contactDiameterMm, x: t.x, y: t.y, z: t.z }));
    return { modelId, entities: lines.length, hash: fnv1a(lines.join('\n')), tips };
}
