/**
 * Main-thread side of the peel-aware run: settings, lift speed and layer height from
 * the active material, the worker round trip (in-process when no worker), and the
 * single commit through the stock `commitAutoPlacePlan` (one undo step).
 */
import { getSettings } from '../Settings/state';
import { getSnapshot } from '../state';
import { commitAutoPlacePlan } from '../autoSupport/autoPlace';
import { getModelSourceMesh } from '../autoSupport/meshStore';
import { modelMeshKey, serializeModelMesh } from '../autoSupport/autoPlace.worker.shared';
import type { AutoPlaceResult } from '../autoSupport/types';
import { getActiveMaterialProfile } from '@/features/profiles/profileStore';
import { DEFAULT_LIFT_SPEED_MM_MIN, normalizePeelSupportParams, type PeelSupportParams } from './params';
import { runPeelOnMesh, type PeelWorkerPayload, type PeelWorkerResponse, type PeelWorkerResult } from './peelSupport.worker.shared';
import type { PeelRunSummary } from './peelPlan';
import { computePlateContact, type CheckerReport } from './checker/checker';
import { worldSoupFromMesh } from './layerStack';
import { slicerSupportSoup } from './plateGeometry';
import { PEEL_AUTO_BRACING, PEEL_SIZING_BANDS, peelAutoSupportSettings } from './stockInputs';
import { commitReplacingPlan, stateWithoutModelSupports } from './replace';
import type { SupportState } from '../types';

/** v2 (2026-12-09 amendment): hold level, support style, per-style strength. v1 values are not carried over. */
export const PEEL_SUPPORT_STORAGE_KEY = 'dragonfruit.peelSupport.settings.v2';
const FALLBACK_LAYER_MM = 0.05;

/** The user's peel-support settings (everything but lift speed, which comes from the material). */
export function loadPeelSupportSettings(): PeelSupportParams {
    try {
        const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(PEEL_SUPPORT_STORAGE_KEY) : null;
        return normalizePeelSupportParams(raw ? JSON.parse(raw) as Partial<PeelSupportParams> : null);
    } catch {
        return normalizePeelSupportParams();
    }
}

export function savePeelSupportSettings(p: PeelSupportParams): void {
    try {
        localStorage.setItem(PEEL_SUPPORT_STORAGE_KEY, JSON.stringify(p));
    } catch {
        // Storage unavailable: the settings still apply to this session's runs.
    }
}

export interface PrintInputs { liftSpeedMmMin: number; layerHeightMm: number; source: 'material' | 'fallback' }

/** Lift speed and layer height of the active material profile (per-output overrides applied). */
export function printInputs(): PrintInputs {
    const m = getActiveMaterialProfile();
    const lift = Number(m?.liftSpeedMmMin);
    const layer = Number(m?.layerHeightMm);
    const ok = Number.isFinite(lift) && lift > 0 && Number.isFinite(layer) && layer > 0;
    return {
        liftSpeedMmMin: Number.isFinite(lift) && lift > 0 ? lift : DEFAULT_LIFT_SPEED_MM_MIN,
        layerHeightMm: Number.isFinite(layer) && layer > 0 ? layer : FALLBACK_LAYER_MM,
        source: ok ? 'material' : 'fallback',
    };
}

let worker: Worker | null = null;
let workerUnusable = false;
let seq = 1;
const pending = new Map<number, {
    resolve: (r: PeelWorkerResult) => void;
    reject: (e: Error) => void;
    timer: ReturnType<typeof setTimeout>;
    onProgress?: (p: { phase: string; done: number; total: number }) => void;
}>();

function ensureWorker(): Worker | null {
    if (typeof Worker === 'undefined' || workerUnusable) return null;
    if (worker) return worker;
    try {
        const target = new Worker(new URL('./peelSupport.worker.ts', import.meta.url), { type: 'module' });
        target.onmessage = (event: MessageEvent<PeelWorkerResponse>) => {
            const msg = event.data;
            const entry = msg ? pending.get(msg.requestId) : undefined;
            if (!msg || !entry) return;
            if (msg.type === 'started') { clearTimeout(entry.timer); return; }
            if (msg.type === 'progress') { entry.onProgress?.(msg); return; }
            pending.delete(msg.requestId);
            clearTimeout(entry.timer);
            if (msg.type === 'error') {
                const error = new Error(msg.error);
                if (msg.stack) error.stack = `${msg.error}\n  --- from the worker ---\n${msg.stack}`;
                entry.reject(error);
            } else {
                entry.resolve(msg.result);
            }
        };
        target.onerror = (event) => {
            console.error('[PeelSupport] worker failed:', event.message);
            workerUnusable = true;
            for (const e of pending.values()) { clearTimeout(e.timer); e.reject(new Error(event.message || 'peel-support worker failed')); }
            pending.clear();
            try { target.terminate(); } catch { /* gone */ }
            worker = null;
        };
        worker = target;
    } catch (error) {
        console.warn('[PeelSupport] worker unavailable, running in-process:', error);
        worker = null;
    }
    return worker;
}

function request(target: Worker, payload: PeelWorkerPayload, onProgress?: (p: { phase: string; done: number; total: number }) => void): Promise<PeelWorkerResult> {
    const requestId = seq++;
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            pending.delete(requestId);
            workerUnusable = true;
            try { target.terminate(); } catch { /* gone */ }
            if (worker === target) worker = null;
            reject(new Error('peel-support worker did not start (module load failed); see the console'));
        }, 10_000);
        pending.set(requestId, { resolve, reject, timer, onProgress });
        onProgress?.({ phase: 'Preparing model', done: 0, total: 1 });
        target.postMessage({ type: 'run', requestId, payload });
    });
}

function buildPayload(
    modelId: string, mode: PeelWorkerPayload['mode'], params: PeelSupportParams, layerHeightMm: number, baseState: SupportState = getSnapshot(),
): PeelWorkerPayload {
    const mesh = getModelSourceMesh(modelId);
    if (!mesh) throw new Error('peel-aware supports: the model has no mesh yet');
    // The stock machinery gets fixed values only (stockInputs.ts); the worker installs them again.
    const app = getSettings();
    return {
        mode,
        params,
        layerHeightMm,
        modelId,
        sizingBands: { ...PEEL_SIZING_BANDS },
        appSettings: { ...app, autoSupport: peelAutoSupportSettings(params.style), autoBracing: { ...PEEL_AUTO_BRACING } },
        baseState,
        mesh: serializeModelMesh(mesh),
        meshKey: modelMeshKey(mesh),
    };
}

async function runRequest(payload: PeelWorkerPayload, onProgress?: (p: { phase: string; done: number; total: number }) => void): Promise<PeelWorkerResult> {
    const target = ensureWorker();
    if (target) {
        try {
            return await request(target, payload, onProgress);
        } catch (error) {
            console.error('[PeelSupport] worker run failed, running in-process:', error);
        }
    }
    // In-process on this thread's own mesh: seeding here would replace the app's mesh store entry.
    const mesh = getModelSourceMesh(payload.modelId);
    if (!mesh) throw new Error('peel-aware supports: the model has no mesh yet');
    return runPeelOnMesh(mesh, payload.modelId, payload.baseState, payload.mode, payload.params, payload.layerHeightMm, onProgress);
}

/**
 * Plate contact from the geometry the slicer exports (main thread: support store, raft
 * settings, printer, material), written into the report. Report only: a failure leaves
 * the checker's part-only number and logs.
 */
function addPlateContact(modelId: string, report: CheckerReport, layerHeightMm: number): void {
    try {
        const mesh = getModelSourceMesh(modelId);
        if (!mesh) return;
        mesh.updateMatrixWorld();
        const modelSoup = worldSoupFromMesh(mesh);
        const plate = computePlateContact(modelSoup, slicerSupportSoup(modelId, modelSoup, layerHeightMm), layerHeightMm);
        report.plateContact = plate;
        report.plateContactAreaMm2 = plate.totalMm2;
    } catch (e) {
        console.warn('[PeelSupport] plate contact from slicer geometry failed (part only):', e);
    }
}

export interface PeelRunOutcome {
    result: AutoPlaceResult | null;
    summary: PeelRunSummary | null;
    report: CheckerReport;
    inputs: PrintInputs;
    mode: PeelWorkerPayload['mode'];
}

/** Plan peel-aware supports for the model, commit them (one undo step) and return the report. */
/**
 * Generate. `existing` = what to do with the supports the model has: 'add' keeps and
 * counts them (the run before the amendment); 'replace' plans on the bare model (the
 * store's own cascade, store untouched until the commit) and commits as one undo step
 * back to the supports as they were.
 */
export async function runPeelSupports(
    modelId: string,
    settings: PeelSupportParams,
    onProgress?: (p: { phase: string; done: number; total: number }) => void,
    existing: 'add' | 'replace' = 'add',
): Promise<PeelRunOutcome> {
    const inputs = printInputs();
    const params = normalizePeelSupportParams({ ...settings, liftSpeedMmMin: inputs.liftSpeedMmMin });
    const before = getSnapshot();
    const bare = existing === 'replace' ? stateWithoutModelSupports(before, modelId) : { state: before, removed: 0 };
    const out = await runRequest(buildPayload(modelId, 'plan', params, inputs.layerHeightMm, bare.state), onProgress);
    const result = existing === 'replace' ? commitReplacingPlan(out.plan, before, bare.removed) : commitAutoPlacePlan(out.plan);
    addPlateContact(modelId, out.report, inputs.layerHeightMm);
    console.log('[PeelSupport]', out.summary ? JSON.stringify({ ...out.summary, unsatisfiable: out.summary.unsatisfiable.length }) : '',
        `checker ok=${out.report.ok} violations=${out.report.violations.length}`);
    return { result, summary: out.summary, report: out.report, inputs, mode: 'plan' };
}

/** Run the checker on the model's current supports (stock, manual or peel-aware). */
export async function checkCurrentSupports(
    modelId: string,
    settings: PeelSupportParams,
    onProgress?: (p: { phase: string; done: number; total: number }) => void,
): Promise<PeelRunOutcome> {
    const inputs = printInputs();
    const params = normalizePeelSupportParams({ ...settings, liftSpeedMmMin: inputs.liftSpeedMmMin });
    const out = await runRequest(buildPayload(modelId, 'check', params, inputs.layerHeightMm), onProgress);
    addPlateContact(modelId, out.report, inputs.layerHeightMm);
    console.log('[PeelSupport] check', `ok=${out.report.ok} tips=${out.report.tipCount} violations=${out.report.violations.length}`);
    return { result: null, summary: null, report: out.report, inputs, mode: 'check' };
}
