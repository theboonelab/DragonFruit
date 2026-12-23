/**
 * Peel-aware run: the planner on a model, placed through the stock router, then the
 * stock finishing passes (forest resize, knot rehost, orphan cull, cone sync) and the
 * column rule (overview §4, enforced), then a read-back of the diameters the app built
 * (overview §11: where they differ, the force passes rerun on the built ones, within
 * `maxRounds`), auto-bracing, and the independent checker on the finished state.
 * Returns an `AutoSupportPlan` so the panel commits it with `commitAutoPlacePlan` —
 * one undo step.
 *
 * Every input handed to the stock machinery is fixed by `stockInputs.ts`; the run's
 * support style picks the sizing band.
 */
import * as THREE from 'three';
import type { SupportState } from '../types';
import { SUPPORT_TYPES, getSupportTypeDescriptor, contactEndpointsFor, type SupportTypeId } from '../supportTypeRegistry';
import { getSettings } from '../Settings/state';
import { createOwnedDraft, draftAddEntity } from '../autoSupport/supportDraft';
import {
    placeOneCandidate, rehostLegacyKnots, syncContactConeDiameters, validateAndCullOrphans,
} from '../autoSupport/autoPlace';
import { sizeParameters, type ModelSizingContext } from '../autoSupport/parameterSizing';
import { computeForestDiameterProfile } from '../SupportTypes/Trunk/TrunkReplacement/maxConnectedDiameter';
import { buildAutoBracedSnapshot } from '../autoBracing/autoBrace';
import type { AutoSupportPlan, CandidatePoint } from '../autoSupport/types';
import { rasterizeSoup, soupBounds, worldSoupFromMesh } from './layerStack';
import { signedVolume } from './fixtures';
import {
    createPeelPlanner, type BuiltContact, type PeelPlanStats, type PlanTip, type TipPlacer, type TipRequest, type Unsatisfiable,
} from './planner';
import { tipsFromSupportState, type SupportTip } from './tips';
import { runChecker, type CheckerReport } from './checker/checker';
import {
    safetyFactorOf, styleContactMm, STYLE_MATCH_TOLERANCE_MM, type HoldLevel, type PeelSupportParams, type SupportStyle,
} from './params';
import { installPeelStockInputs, PEEL_AUTO_BRACING, selectStyleBand } from './stockInputs';
import { allSupportElements, elementHitsPart, partDistanceField, supportElements, supportsInPart } from './clearance';
import { stateWithoutEntities } from './replace';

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
    holdLevel: HoldLevel;
    style: SupportStyle;
    safetyFactor: number;
    supportCount: number;
    manualTipCount: number;
    newTipCount: number;
    tipsBySource: PeelPlanStats['tipsBySource'];
    placementFailures: number;
    upgrades: number;
    culled: number;
    replaced: number;
    /** Router results refused because a stem would touch or cross the part. */
    refusedInPart: number;
    /** Braces left out because they would touch or cross the part. */
    bracesInPart: number;
    rounds: number;
    /** Read-back rounds and the tips whose counted diameter they corrected. */
    readBackRounds: number;
    readBackCorrections: number;
    /** After the last round: largest |counted − built| contact diameter over this run's tips (mm). */
    maxCountedVsBuiltMm: number;
    /** This run's tips built larger than their style (overview §4, §11). */
    tipsLargerThanStyle: number;
    /** Columns the column rule thickened (overview §4, §11). */
    thickenedColumns: number;
    timingsMs: Record<string, number>;
    unsatisfiable: Unsatisfiable[];
    liftSpeedMmMin: number;
    layerHeightMm: number;
    /** This run's columns still thinner than overview §4 asks after enforcement (expected empty). */
    thinColumns: ColumnShortfall[];
}

export interface PeelRunResult {
    plan: AutoSupportPlan;
    summary: PeelRunSummary;
    report: CheckerReport;
    /** The planner's tips after the last read-back (diameter as counted, style as placed). */
    tips: PlanTip[];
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

/** The support a hosted member (branch, leaf) hangs on, or null for one with its own foot. */
function hostOf(draft: SupportState, entity: Record<string, unknown>): string | null {
    const knot = draft.knots[entity.parentKnotId as string];
    if (!knot) return null;
    for (const d of SUPPORT_TYPES) {
        const coll = draft[d.location.key] as unknown as Record<string, { segments?: Array<{ id: string }> }> | undefined;
        for (const [id, e] of Object.entries(coll ?? {})) {
            if (id === knot.parentShaftId || e.segments?.some((s) => s.id === knot.parentShaftId)) return id;
        }
    }
    return null;
}

const MODEL_TO_MODEL = new Set<string>(['twig', 'stick']);

/** Hosts tried for one tip when the router's pick would run through the part. */
const MAX_HOST_TRIES = 6;
/** A closed spot refuses tips this close to it (mm). */
const CLOSED_SPOT_MM = 0.5;
/** Radius a shaft may still gain after placement (forest profile, column rule), kept free of the part (mm). */
const GROWTH_ALLOWANCE_MM = 0.2;

/**
 * The stock router as a `TipPlacer`: each request is a contact the run already
 * chose, so it goes in as a grid-point candidate (trusted position and normal,
 * no re-raycast). Its column is sized with the request style's band; the contact
 * asked for is the one the app would build on that column (`sizeParameters`:
 * ≥ 0.3 × the shaft), so the planner counts the built size from the start.
 */
export class StockPlacer implements TipPlacer {
    draft: SupportState;
    readonly placedIds = new Map<string, TipRequest>();
    /** Router refusals by reason. */
    readonly rejections: Record<string, number> = {};
    /** Router results refused by the part gate (`clearance.ts`). */
    inPart = 0;
    /** Spots whose support ran into the part once built at full size: refused, so the planner uses another. */
    private readonly closed: Array<[number, number, number]> = [];

    constructor(
        base: SupportState,
        private readonly mesh: THREE.Mesh,
        private readonly modelId: string,
        private readonly ctx?: ModelSizingContext,
        private readonly runStyle: SupportStyle = 'standard',
    ) {
        this.draft = createOwnedDraft(base);
    }

    candidateFor(req: TipRequest): CandidatePoint {
        const c: CandidatePoint = {
            id: req.id,
            tipPos: new THREE.Vector3(req.x, req.y, req.z),
            tipNormal: new THREE.Vector3(req.nx, req.ny, req.nz),
            modelId: this.modelId,
            source: 'overhang',
            // Area only drives shaft thickness through the stock band.
            islandAreaMm2: 1,
            zHeight: req.z,
            priority: 0,
            gridPoint: true,
        };
        // The contact the app builds on this column (band tip, ≥ 0.3 × shaft, ≥ 0.22).
        const predicted = sizeParameters(c, getSettings().autoSupport?.sizeScale ?? 1, this.ctx).tipContactDiameterMm ?? req.diameterMm;
        return { ...c, tipDiameterMm: Math.max(predicted, req.diameterMm) };
    }

    place(req: TipRequest) {
        if (req.nz >= 0) return null;
        if (this.closed.some(([x, y, z]) => Math.hypot(x - req.x, y - req.y, z - req.z) < CLOSED_SPOT_MM)) return null;
        const res = this.route(req);
        if (!res) return null;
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
            contactId: `${res.entityId}:${contact.field}`,
        };
    }

    closeSpot(req: TipRequest): void {
        this.closed.push([req.x, req.y, req.z]);
    }

    /**
     * One router call, repeated without the host it picked while the support it built
     * would touch the part: the router then offers the next host, or a column of its own.
     */
    private route(req: TipRequest): ReturnType<typeof placeOneCandidate> | null {
        const sdf = partDistanceField(this.mesh);
        const without = new Set<string>();
        // Bridges, islands and ledges have no other spot to go to: they may take a column with no
        // room to grow (the finishing pass still removes it if it ends up in the part).
        const mustHave = req.source === 'P1' || req.source === 'P2' || req.source === 'P3';
        let tight: ReturnType<typeof placeOneCandidate> | null = null;
        selectStyleBand(req.style);
        try {
            for (let i = 0; i < MAX_HOST_TRIES; i++) {
                // The router writes into the draft it is given: a refused support must not stay in ours.
                const res = placeOneCandidate(this.candidateFor(req), createOwnedDraft(this.draft), undefined, without, this.mesh, this.ctx);
                if (res.kind === 'reject' || !res.entityId || !sdf) return res;
                const found = findEntity(res.draft, res.entityId);
                if (!found) return res;
                const elements = supportElements(res.draft, found.typeId, found.entity as { id: string });
                if (!elements.some((e) => elementHitsPart(sdf, e, GROWTH_ALLOWANCE_MM))) return res;
                if (mustHave && !tight && !elements.some((e) => elementHitsPart(sdf, e))) tight = res;
                this.inPart++;
                const host = hostOf(res.draft, found.entity);
                if (!host || without.has(host)) break;
                without.add(host);
            }
            return tight ?? { kind: 'reject', draft: this.draft, rejectedReason: undefined };
        } catch {
            return null;
        } finally {
            selectStyleBand(this.runStyle);
        }
    }

    upgrade(tip: PlanTip, _style: SupportStyle, diameterMm: number): number | null {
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

type ColumnEntity = {
    id: string;
    modelId?: string;
    segments?: Array<{ diameter: number; topJoint?: { pos: THREE.Vector3Like }; bottomJoint?: { pos: THREE.Vector3Like } }>;
    contactCone?: { pos: THREE.Vector3Like; profile?: { contactDiameterMm?: number } };
};

/**
 * Overview §4: shaft diameter ≥ max(shaft_tip_ratio × tip, column height / shaft_slenderness),
 * for every trunk and branch of the model that carries a contact cone.
 */
export function columnShortfalls(state: SupportState, modelId: string, params: PeelSupportParams, only?: ReadonlySet<string>): ColumnShortfall[] {
    const out: ColumnShortfall[] = [];
    for (const typeId of ['trunk', 'branch'] as const) {
        const descriptor = getSupportTypeDescriptor(typeId);
        const coll = state[descriptor.location.key] as unknown as Record<string, ColumnEntity> | undefined;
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

/**
 * Overview §4 enforced (§11): every segment of a failing column thinner than the
 * requirement is thickened to it (rounded up to 0.001 mm). The caller reruns the
 * forest profile and the cone sync, which may enlarge the tip (≥ 0.3 × shaft).
 */
export function enforceColumnRule(
    state: SupportState, modelId: string, params: PeelSupportParams, only?: ReadonlySet<string>,
): { state: SupportState; thickened: string[] } {
    let out = state;
    const thickened: string[] = [];
    for (const s of columnShortfalls(state, modelId, params, only)) {
        const typeId = s.typeId as 'trunk' | 'branch';
        const coll = out[getSupportTypeDescriptor(typeId).location.key] as unknown as Record<string, ColumnEntity>;
        const e = coll[s.entityId];
        const want = Math.ceil(s.requiredMm * 1000 - 1e-6) / 1000;
        // A trunk's `baseDiameterMm` seeds the forest profile, so it rises with the segments.
        const base = (e as { baseDiameterMm?: number }).baseDiameterMm;
        out = draftAddEntity(out, typeId, {
            ...e,
            ...(typeId === 'trunk' && typeof base === 'number' && base < want ? { baseDiameterMm: want } : {}),
            segments: e.segments!.map((sg) => (sg.diameter < want ? { ...sg, diameter: want } : sg)),
        } as { id: string });
        thickened.push(s.entityId);
    }
    return { state: out, thickened };
}

export function checkerTips(tips: SupportTip[]) {
    return tips.map((t) => ({ id: t.id, x: t.x, y: t.y, z: t.z, contactDiameterMm: t.contactDiameterMm, grounded: t.grounded }));
}

export function computePeelSupportPlan(input: PeelRunInput): PeelRunResult {
    const restore = installPeelStockInputs(input.params.style);
    try {
        return computeWithStockInputs(input);
    } finally {
        restore();
    }
}

function computeWithStockInputs(input: PeelRunInput): PeelRunResult {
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
    const placer = new StockPlacer(baseState, mesh, modelId, ctx, params.style);
    const planner = createPeelPlanner({
        positions, params, layerHeightMm: input.layerHeightMm, stack, placer,
        existingTips: manual.map((t) => ({ id: t.id, x: t.x, y: t.y, z: t.z, contactDiameterMm: t.contactDiameterMm, grounded: t.grounded })),
        onProgress: progress,
    });
    planner.run();

    // Finishing passes in the stock order, the column rule, then read back what was built.
    let culled = 0, replaced = 0, bracesInPart = 0;
    const thickened = new Set<string>();
    const changed = () => placer.placedIds.size > 0;
    const finish = () => {
        let draft = placer.draft;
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
        const col = enforceColumnRule(draft, modelId, params, new Set(placer.placedIds.keys()));
        if (col.thickened.length > 0) {
            for (const id of col.thickened) thickened.add(id);
            draft = syncContactConeDiameters(computeForestDiameterProfile(col.state));
        }
        // Growth may have pushed a stem into the part: that support (and what hangs on it) goes back
        // through the router once at its final size; one that still touches is left out and its spot
        // closed, and the next round's passes fill the gap from other spots.
        for (let pass = 0; pass < 3; pass++) {
            const hit = supportsInPart(draft, modelId, mesh, new Set(placer.placedIds.keys()));
            if (hit.size === 0) break;
            const before = draft;
            draft = stateWithoutEntities(draft, [...hit]);
            placer.draft = draft;
            const gone = [...placer.placedIds.keys()].filter((id) => findEntity(before, id) && !findEntity(draft, id));
            culled += gone.length;
            for (const id of gone) {
                const req = placer.placedIds.get(id)!;
                if (pass === 0 && placer.place({ ...req, id: `${req.id}-clear` })) replaced++;
                else if (hit.has(id)) placer.closeSpot(req);
            }
            draft = syncContactConeDiameters(computeForestDiameterProfile(placer.draft));
        }
        placer.draft = draft;
    };
    const built = (): BuiltContact[] => tipsFromSupportState(placer.draft, modelId).map((t) => {
        const req = placer.placedIds.get(t.entityId);
        return {
            contactId: t.id, x: t.x, y: t.y, z: t.z, d: t.contactDiameterMm, grounded: t.grounded, entityId: t.entityId,
            source: req?.source, style: req?.style,
        };
    });

    if (changed()) {
        for (let round = 0; round < params.maxRounds; round++) {
            progress(`Peel supports: sizing columns (round ${round + 1})`, 0, 1);
            finish();
            const rb = planner.applyBuilt(built());
            if (rb.changed === 0 && rb.dropped === 0 && rb.added === 0) break;
            if (planner.forceRounds() === 0) break;
            if (round === params.maxRounds - 1) {
                // Out of rounds with new tips placed: size them and count them as built.
                finish();
                planner.applyBuilt(built());
            }
        }
        progress('Peel supports: bracing', 0, 1);
        try {
            placer.draft = buildAutoBracedSnapshot(placer.draft, { ...PEEL_AUTO_BRACING }).snapshot;
        } catch (e) {
            console.warn('[PeelSupport] auto-brace failed (non-fatal):', e);
        }
        // Stock bracing tests a brace at 1 mm; it is built at the mean of its shafts.
        const braces = new Set(Object.values(placer.draft.braces).filter((b) => b.modelId === modelId && !(b.id in baseState.braces)).map((b) => b.id));
        const hitBraces = supportsInPart(placer.draft, modelId, mesh, braces);
        bracesInPart = hitBraces.size;
        if (hitBraces.size > 0) placer.draft = stateWithoutEntities(placer.draft, [...hitBraces]);
        planner.applyBuilt(built());
    }
    const draft = placer.draft;
    const planned = planner.result();

    // Independent check of the finished state.
    progress('Peel supports: checking', 0, 1);
    const finalTips = tipsFromSupportState(draft, modelId);
    const report = runChecker({ positions, stack, params, tips: checkerTips(finalTips), stems: allSupportElements(draft, modelId), unsatisfiable: planned.unsatisfiable });

    const builtById = new Map(finalTips.map((t) => [t.id, t.contactDiameterMm]));
    let maxDiff = 0, larger = 0;
    for (const t of planned.tips) {
        if (t.source === 'existing') continue;
        const d = t.contactId ? builtById.get(t.contactId) : undefined;
        if (d !== undefined) maxDiff = Math.max(maxDiff, Math.abs(d - t.d));
        if (t.d > styleContactMm(t.style) + STYLE_MATCH_TOLERANCE_MM + 1e-9) larger++;
    }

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
        result: { placed, rejectedCandidates: planned.stats.placementFailures, changed: changed(), status: 'placed' },
    };
    const supportCount = Object.values(countEntities(draft, modelId)).reduce((n, v) => n + v, 0);
    return {
        plan,
        report,
        tips: planned.tips,
        summary: {
            holdLevel: params.holdLevel,
            style: params.style,
            safetyFactor: safetyFactorOf(params),
            supportCount,
            manualTipCount: manual.length,
            newTipCount: finalTips.length - manual.length,
            tipsBySource: planned.stats.tipsBySource,
            placementFailures: planned.stats.placementFailures,
            upgrades: planned.stats.upgrades,
            culled, replaced, refusedInPart: placer.inPart, bracesInPart,
            rounds: planned.stats.rounds,
            readBackRounds: planned.stats.readBackRounds,
            readBackCorrections: planned.stats.readBackCorrections,
            maxCountedVsBuiltMm: maxDiff,
            tipsLargerThanStyle: larger,
            thickenedColumns: thickened.size,
            timingsMs: planned.stats.timingsMs,
            unsatisfiable: planned.unsatisfiable,
            liftSpeedMmMin: params.liftSpeedMmMin,
            layerHeightMm: input.layerHeightMm,
            thinColumns: columnShortfalls(draft, modelId, params, new Set(placer.placedIds.keys())),
        },
    };
}
