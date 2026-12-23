/**
 * Existing supports around a peel-aware run (SUPPORT-OVERVIEW.md §11): Replace all /
 * Add to existing, and Remove all supports. All three use the store's own cascade
 * (`modelCascadeSeeds` + `collectCascade`, as `removeSupportEntitiesForModel`), so a
 * dependent of another model hanging off one of these supports goes too.
 */
import type { MessageDescriptor } from '@lingui/core';
import type { SupportState } from '../types';
import { collectCascade, groupByCollection } from '../supportCascade';
import { SUPPORT_TYPES } from '../supportTypeRegistry';
import { modelCascadeSeeds } from '../PlacementLogic/SupportModelLinker';
import { getSnapshot, removeSupportEntitiesForModel } from '../state';
import { captureSupportEditSnapshot, pushSupportEditHistory } from '../history/supportEditHistory';
import { commitAutoPlacePlan } from '../autoSupport/autoPlace';
import type { AutoPlaceResult, AutoSupportPlan } from '../autoSupport/types';

/** Undo-history name of Remove all (English only: no catalog entry for this patch). */
export const REMOVE_ALL_SUPPORTS_LABEL: MessageDescriptor = { id: 'peelSupport.removeAllSupports', message: 'Remove all supports' };

/** True when the model has any support, brace or other support entity. */
export function modelHasSupports(state: SupportState, modelId: string): boolean {
    return modelCascadeSeeds({ collections: state, modelIds: [modelId] })
        .some((seed) => (state[seed.collection] as Record<string, unknown>)[seed.id]);
}

/**
 * The state with every support of the model removed, as `removeSupportEntitiesForModel`
 * would leave the store, without touching the store.
 */
export function stateWithoutModelSupports(state: SupportState, modelId: string): { state: SupportState; removed: number } {
    const seeds = modelCascadeSeeds({ collections: state, modelIds: [modelId] })
        .filter((seed) => (state[seed.collection] as Record<string, unknown>)[seed.id]);
    if (seeds.length === 0) return { state, removed: 0 };
    return { state: withoutDoomed(state, collectCascade(state, seeds)), removed: seeds.length };
}

/** The state without these support entities, and without what depends on them (the store's cascade). */
export function stateWithoutEntities(state: SupportState, ids: readonly string[]): SupportState {
    const want = new Set(ids);
    const seeds = SUPPORT_TYPES.flatMap((d) => Object.keys((state[d.location.key] ?? {}) as Record<string, unknown>)
        .filter((id) => want.has(id)).map((id) => ({ collection: d.location.key, id })));
    return seeds.length === 0 ? state : withoutDoomed(state, collectCascade(state, seeds));
}

function withoutDoomed(state: SupportState, doomed: ReadonlySet<string>): SupportState {
    const next: Record<string, unknown> = { ...state };
    for (const [key, ids] of groupByCollection(doomed)) {
        const record = { ...(state[key] as Record<string, unknown>) };
        for (const id of ids) delete record[id];
        next[key] = record;
    }
    if (state.selectedId !== null && doomed.has(state.selectedId)) {
        next.selectedId = null;
        next.selectedCategory = null;
    }
    return next as unknown as SupportState;
}

/**
 * Commit a plan made on the bare model (Replace all) as one undo step: undo goes back
 * to `before`, the supports the model had when Generate was pressed.
 */
export function commitReplacingPlan(plan: AutoSupportPlan | null, before: SupportState, removed: number): AutoPlaceResult {
    if (!plan) return commitAutoPlacePlan(null);
    plan.before = before;
    if (removed > 0) plan.result = { ...plan.result, changed: true };
    return commitAutoPlacePlan(plan);
}

/**
 * Remove all supports of the model: the deletion path of the stock Replace all
 * (`removeSupportEntitiesForModel`), one undo entry. Returns how many went.
 */
export function removeAllModelSupports(modelId: string): number {
    if (!modelHasSupports(getSnapshot(), modelId)) return 0;
    const before = captureSupportEditSnapshot();
    const n = removeSupportEntitiesForModel(modelId);
    if (n > 0) pushSupportEditHistory(REMOVE_ALL_SUPPORTS_LABEL, before, captureSupportEditSnapshot());
    return n;
}
