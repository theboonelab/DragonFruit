/**
 * Peel-aware worker body, shared by the worker shell and the in-process fallback.
 * Seeds the thread exactly like the stock auto-support worker (settings, snapshot,
 * sizing bands, mesh + BVH, brace mesh), then plans or checks.
 */
import {
    seedAutoPlaceEnvironment, type AutoPlaceWorkerPayload,
} from '../autoSupport/autoPlace.worker.shared';
import { computePeelSupportPlan, checkerTips, type PeelRunSummary } from './peelPlan';
import { rasterizeSoup, worldSoupFromMesh } from './layerStack';
import { tipsFromSupportState } from './tips';
import { runChecker, type CheckerReport } from './checker/checker';
import { allSupportElements } from './clearance';
import type { PeelSupportParams } from './params';
import type { AutoSupportPlan } from '../autoSupport/types';
import type { SupportState } from '../types';
import type * as THREE from 'three';

export type PeelWorkerPayload = Omit<AutoPlaceWorkerPayload, 'islands'> & {
    mode: 'plan' | 'check';
    params: PeelSupportParams;
    layerHeightMm: number;
};

export type PeelWorkerResult = {
    plan: AutoSupportPlan | null;
    summary: PeelRunSummary | null;
    report: CheckerReport;
};

export type PeelWorkerRequest = { type: 'run'; requestId: number; payload: PeelWorkerPayload };
export type PeelWorkerResponse =
    | { type: 'started'; requestId: number }
    | { type: 'progress'; requestId: number; phase: string; done: number; total: number }
    | { type: 'result'; requestId: number; result: PeelWorkerResult }
    | { type: 'error'; requestId: number; error: string; stack?: string };

export function runPeelRequest(
    payload: PeelWorkerPayload,
    onProgress?: (p: { phase: string; done: number; total: number }) => void,
): PeelWorkerResult {
    onProgress?.({ phase: 'Preparing model', done: 0, total: 1 });
    const { mesh } = seedAutoPlaceEnvironment({ ...payload, islands: [] });
    if (!mesh) throw new Error('peel-aware supports: no mesh for this model');
    onProgress?.({ phase: 'Preparing model', done: 1, total: 1 });
    return runPeelOnMesh(mesh, payload.modelId, payload.baseState, payload.mode, payload.params, payload.layerHeightMm, onProgress);
}

/** Plan or check on a mesh this thread already holds (the worker's, or the main thread's own). */
export function runPeelOnMesh(
    mesh: THREE.Mesh,
    modelId: string,
    baseState: SupportState,
    mode: PeelWorkerPayload['mode'],
    params: PeelSupportParams,
    layerHeightMm: number,
    onProgress?: (p: { phase: string; done: number; total: number }) => void,
): PeelWorkerResult {
    if (mode === 'check') {
        onProgress?.({ phase: 'Peel supports: checking', done: 0, total: 1 });
        const positions = worldSoupFromMesh(mesh);
        const stack = rasterizeSoup(positions, { pxMm: params.analysisPxMm, layerHeightMm });
        const tips = checkerTips(tipsFromSupportState(baseState, modelId));
        return { plan: null, summary: null, report: runChecker({ positions, stack, params, tips, stems: allSupportElements(baseState, modelId) }) };
    }
    const run = computePeelSupportPlan({ modelId, mesh, baseState, params, layerHeightMm, onProgress });
    return { plan: run.plan, summary: run.summary, report: run.report };
}
