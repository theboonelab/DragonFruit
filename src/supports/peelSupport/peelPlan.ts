/**
 * Peel-aware run: the planner on a model, placed through the stock router, then the
 * stock finishing passes (forest resize, knot rehost, orphan cull, cone sync,
 * auto-bracing), then the independent checker on the finished state. Returns an
 * `AutoSupportPlan` so the panel commits it with `commitAutoPlacePlan` — one undo step.
 */
import * as THREE from 'three';
import type { SupportState } from '../types';
import { SUPPORT_TYPES, getSupportTypeDescriptor, contactEndpointsFor, type SupportTypeId } from '../supportTypeRegistry';
import { getSettings } from '../Settings/state';
import { createOwnedDraft, draftAddEntity } from '../autoSupport/supportDraft';
import {
    placeOneCandidate, rehostLegacyKnots, syncContactConeDiameters, validateAndCullOrphans,
} from '../autoSupport/autoPlace';
import { computeForestDiameterProfile } from '../SupportTypes/Trunk/TrunkReplacement/maxConnectedDiameter';
import { buildAutoBracedSnapshot } from '../autoBracing/autoBrace';
import type { ModelSizingContext } from '../autoSupport/parameterSizing';
import type { AutoSupportPlan, CandidatePoint } from '../autoSupport/types';
import { rasterizeSoup, soupBounds, worldSoupFromMesh } from './layerStack';
import { signedVolume } from './fixtures';
import { planPeelSupports, type PeelPlanStats, type PlanTip, type TipPlacer, type TipRequest, type Unsatisfiable } from './planner';
import { tipsFromSupportState, type SupportTip } from './tips';
import { runChecker, type CheckerReport } from './checker/checker';
import type { PeelSupportParams } from './params';

export interface PeelRunInput {
    modelId: string;
    /** The model in its print pose (world matrix current). */
    mesh: THREE.Mesh;
    baseState: SupportState;
    params: PeelSupportParams;
    layerHeightMm: number;
    onProgress?: (p: { phase: string; done: number; total: number }) => void;
}

export interface PeelRunSummary {
    supportCount: number;
    manualTipCount: number;
    newTipCount: number;
    tipsBySource: PeelPlanStats['tipsBySource'];
    placementFailures: number;
    upgrades: number;
    culled: number;
    replaced: number;
    rounds: number;
    timingsMs: Record<string, number>;
    unsatisfiable: Unsatisfiable[];
    liftSpeedMmMin: number;
    layerHeightMm: number;
    /** Planner columns thinner than overview §4 asks (after the stock sizing passes). */
    thinColumns: ColumnShortfall[];
}

export interface PeelRunResult {
    plan: AutoSupportPlan;
    summary: PeelRunSummary;
    report: CheckerReport;
}

/** Contact field of a placed entity, read through the type registry. */
function contactOf(draft: SupportState, typeId: SupportTypeId, id: string): { pos: THREE.Vector3Like; d: number; field: string } | null {
    const descriptor = getSupportTypeDescriptor(typeId);
    const entity = (draft[descriptor.location.key] as unknown as Record<string, Record<string, unknown>> | undefined)?.[id];
    if (!entity) return null;
    for (const c of contactEndpointsFor(typeId)) {
        const v = entity[c.field] as { pos?: THREE.Vector3Like; contactDiameterMm?: number; profile?: { contactDiameterMm?: number } } | undefined;
        if (!v?.pos) continue;
        return { pos: v.pos, d: v.contactDiameterMm ?? v.profile?.contactDiameterMm ?? 0, field: c.field };
    }
    return null;
}

/** A support's id in the state, whatever collection it lives in. */
function findEntity(draft: SupportState, id: string): { typeId: SupportTypeId; entity: Record<string, unknown> } | null {
    for (const descriptor of SUPPORT_TYPES) {
        const entity = (draft[descriptor.location.key] as unknown as Record<string, Record<string, unknown>> | undefined)?.[id];
        if (entity) return { typeId: descriptor.id, entity };
    }
    return null;
}

const MODEL_TO_MODEL = new Set<string>(['twig', 'stick']);

/**
 * The stock router as a `TipPlacer`: each request is a contact the run already
 * chose, so it goes in as a grid-point candidate (trusted position and normal,
 * no re-raycast) carrying its own tip size.
 */
export class StockPlacer implements TipPlacer {
    draft: SupportState;
    readonly placedIds = new Map<string, TipRequest>();
    /** Router refusals by reason. */
    readonly rejections: Record<string, number> = {};
    private readonly gridHostIds = new Set<string>();

    constructor(base: SupportState, private readonly mesh: THREE.Mesh, private readonly modelId: string, private readonly ctx?: ModelSizingContext) {
        this.draft = createOwnedDraft(base);
    }

    candidateFor(req: TipRequest): CandidatePoint {
        return {
            id: req.id,
            tipPos: new THREE.Vector3(req.x, req.y, req.z),
            tipNormal: new THREE.Vector3(req.nx, req.ny, req.nz),
            modelId: this.modelId,
            source: 'overhang',
            // Area only drives shaft thickness through the stock band; the contact size is explicit.
            islandAreaMm2: 1,
            zHeight: req.z,
            priority: 0,
            tipDiameterMm: req.diameterMm,
            gridPoint: true,
        };
    }

    place(req: TipRequest) {
        if (req.nz >= 0) return null;
        let res;
        try {
            res = placeOneCandidate(this.candidateFor(req), this.draft, undefined, this.gridHostIds, this.mesh, this.ctx);
        } catch {
            return null;
        }
        this.draft = res.draft;
        if (res.kind === 'reject' || !res.entityId) {
            this.rejections[res.rejectedReason ?? 'unknown'] = (this.rejections[res.rejectedReason ?? 'unknown'] ?? 0) + 1;
            if (typeof process !== 'undefined' && process.env?.PEEL_DEBUG) {
                console.log(`[PeelSupport] refused ${req.source} at ${req.x.toFixed(2)},${req.y.toFixed(2)},${req.z.toFixed(2)} n ${req.nx.toFixed(2)},${req.ny.toFixed(2)},${req.nz.toFixed(2)}: ${res.rejectedReason}`);
            }
            return null;
        }
        const contact = contactOf(this.draft, res.kind, res.entityId);
        if (!contact) return null;
        this.placedIds.set(res.entityId, req);
        return {
            x: contact.pos.x, y: contact.pos.y, z: contact.pos.z,
            diameterMm: contact.d || req.diameterMm,
            grounded: !MODEL_TO_MODEL.has(res.kind),
            entityId: res.entityId,
        };
    }

    upgrade(tip: PlanTip, diameterMm: number): number | null {
        if (!tip.entityId) return null;
        const found = findEntity(this.draft, tip.entityId);
        if (!found) return null;
        const cone = found.entity.contactCone as { profile?: { contactDiameterMm: number; bodyDiameterMm: number } } | undefined;
        if (!cone?.profile) return null;
        // The cone must stay narrower than the shaft it sits on.
        if (diameterMm > cone.profile.bodyDiameterMm) return null;
        this.draft = draftAddEntity(this.draft, found.typeId, {
            ...(found.entity as { id: string } & Record<string, unknown>),
            contactCone: { ...cone, profile: { ...cone.profile, contactDiameterMm: diameterMm } },
        } as { id: string });
        return diameterMm;
    }
}

function emptyPlaced(): Record<SupportTypeId, number> {
    const counts = {} as Record<SupportTypeId, number>;
    for (const d of SUPPORT_TYPES) counts[d.id] = 0;
    return counts;
}

/** Bodies (support entities) per type in a state, for the placed counts. */
function countEntities(state: SupportState, modelId: string): Record<SupportTypeId, number> {
    const counts = emptyPlaced();
    for (const d of SUPPORT_TYPES) {
        const coll = state[d.location.key] as unknown as Record<string, { modelId?: string }> | undefined;
        for (const e of Object.values(coll ?? {})) if (e.modelId === modelId) counts[d.id]++;
    }
    return counts;
}

export interface ColumnShortfall { entityId: string; typeId: string; shaftMm: number; requiredMm: number; heightMm: number; tipMm: number }

/**
 * Overview §4: shaft diameter ≥ max(shaft_tip_ratio × tip, column height / shaft_slenderness),
 * for every trunk and branch of the model that carries a contact cone. Report only.
 */
export function columnShortfalls(state: SupportState, modelId: string, params: PeelSupportParams, only?: ReadonlySet<string>): ColumnShortfall[] {
    const out: ColumnShortfall[] = [];
    for (const typeId of ['trunk', 'branch'] as const) {
        const descriptor = getSupportTypeDescriptor(typeId);
        const coll = state[descriptor.location.key] as unknown as Record<string, {
            modelId?: string; segments?: Array<{ diameter: number; topJoint?: { pos: THREE.Vector3Like }; bottomJoint?: { pos: THREE.Vector3Like } }>;
            contactCone?: { pos: THREE.Vector3Like; profile?: { contactDiameterMm?: number } };
        }> | undefined;
        for (const [id, e] of Object.entries(coll ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
            if (e.modelId !== modelId || !e.contactCone || !e.segments?.length) continue;
            if (only && !only.has(id)) continue;
            const tip = e.contactCone.profile?.contactDiameterMm ?? 0;
            let zLow = typeId === 'trunk' ? 0 : Infinity;
            if (typeId === 'branch') {
                for (const sg of e.segments) for (const j of [sg.topJoint, sg.bottomJoint]) if (j) zLow = Math.min(zLow, j.pos.z);
                if (!Number.isFinite(zLow)) zLow = 0;
            }
            const height = Math.max(0, e.contactCone.pos.z - zLow);
            const shaft = Math.min(...e.segments.map((sg) => sg.diameter));
            const required = Math.max(params.shaftTipRatio * tip, height / params.shaftSlenderness);
            if (shaft < required - 1e-6) out.push({ entityId: id, typeId, shaftMm: shaft, requiredMm: required, heightMm: height, tipMm: tip });
        }
    }
    return out;
}

export function checkerTips(tips: SupportTip[]) {
    return tips.map((t) => ({ id: t.id, x: t.x, y: t.y, z: t.z, contactDiameterMm: t.contactDiameterMm, grounded: t.grounded }));
}

export function computePeelSupportPlan(input: PeelRunInput): PeelRunResult {
    const { modelId, mesh, baseState, params } = input;
    const progress = (phase: string, done: number, total: number) => input.onProgress?.({ phase, done, total });
    progress('Peel supports: slicing the model', 0, 1);
    mesh.updateMatrixWorld();
    const positions = worldSoupFromMesh(mesh);
    const stack = rasterizeSoup(positions, { pxMm: params.analysisPxMm, layerHeightMm: input.layerHeightMm });
    const b = soupBounds(positions);
    const ctx: ModelSizingContext = {
        modelVolumeMm3: Math.abs(signedVolume(positions)),
        modelZMaxMm: b.maxZ,
        totalCandidates: 100,
        modelSizeMm: Math.hypot(b.maxX - b.minX, b.maxY - b.minY, b.maxZ - b.minZ),
    };

    const manual = tipsFromSupportState(baseState, modelId);
    const placer = new StockPlacer(baseState, mesh, modelId, ctx);
    const planned = planPeelSupports({
        positions, params, layerHeightMm: input.layerHeightMm, stack, placer,
        existingTips: manual.map((t) => ({ id: t.id, x: t.x, y: t.y, z: t.z, contactDiameterMm: t.contactDiameterMm, grounded: t.grounded })),
        onProgress: progress,
    });

    // Stock finishing passes, in the stock order.
    progress('Peel supports: sizing columns', 0, 1);
    let draft = placer.draft;
    let culled = 0, replaced = 0;
    const changed = placer.placedIds.size > 0;
    if (changed) {
        draft = computeForestDiameterProfile(draft);
        draft = rehostLegacyKnots(draft);
        const cull = validateAndCullOrphans(draft, mesh);
        if (cull.orphans.length > 0) {
            const before = draft;
            draft = cull.draft;
            // A planner tip whose column was culled goes back through the router once.
            for (const o of cull.orphans) {
                if (findEntity(draft, o.id) || !placer.placedIds.has(o.id) || findEntity(before, o.id) === null) continue;
                culled++;
                const req = placer.placedIds.get(o.id)!;
                placer.draft = draft;
                if (placer.place({ ...req, id: `${req.id}-requeue` })) replaced++;
                draft = placer.draft;
            }
            draft = validateAndCullOrphans(draft, mesh).draft;
        }
        draft = syncContactConeDiameters(draft);
        progress('Peel supports: bracing', 0, 1);
        if (!getSettings().autoSupport?.debugSkipAutoBracing) {
            try {
                draft = buildAutoBracedSnapshot(draft, getSettings().autoBracing).snapshot;
            } catch (e) {
                console.warn('[PeelSupport] auto-brace failed (non-fatal):', e);
            }
        }
    }

    // Independent check of the finished state.
    progress('Peel supports: checking', 0, 1);
    const finalTips = tipsFromSupportState(draft, modelId);
    const report = runChecker({ positions, stack, params, tips: checkerTips(finalTips), unsatisfiable: planned.unsatisfiable });

    // Entities this run added (ids absent before), per type.
    const placed = emptyPlaced();
    for (const d of SUPPORT_TYPES) {
        const before = baseState[d.location.key] as unknown as Record<string, unknown> | undefined;
        const after = draft[d.location.key] as unknown as Record<string, { modelId?: string }> | undefined;
        for (const [id, e] of Object.entries(after ?? {})) if (e.modelId === modelId && !(before && id in before)) placed[d.id]++;
    }
    const plan: AutoSupportPlan = {
        before: baseState,
        support: draft,
        analytics: {
            islandsCovered: 0,
            islandsUncovered: 0,
            presets: { detail: 0, structure: 0, anchor: 0 },
            rejectionReasons: {},
            areaCoverage: 0,
        },
        result: { placed, rejectedCandidates: planned.stats.placementFailures, changed, status: 'placed' },
    };
    const supportCount = Object.values(countEntities(draft, modelId)).reduce((n, v) => n + v, 0);
    return {
        plan,
        report,
        summary: {
            supportCount,
            manualTipCount: manual.length,
            newTipCount: finalTips.length - manual.length,
            tipsBySource: planned.stats.tipsBySource,
            placementFailures: planned.stats.placementFailures,
            upgrades: planned.stats.upgrades,
            culled, replaced,
            rounds: planned.stats.rounds,
            timingsMs: planned.stats.timingsMs,
            unsatisfiable: planned.unsatisfiable,
            liftSpeedMmMin: params.liftSpeedMmMin,
            layerHeightMm: input.layerHeightMm,
            thinColumns: columnShortfalls(draft, modelId, params, new Set(placer.placedIds.keys())),
        },
    };
}
