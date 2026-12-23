/**
 * Peel-aware support planner (SUPPORT-OVERVIEW.md §3, DEFINITIONS.md).
 *
 * Three walks over the layers, bottom to top:
 *  1. geometric — P1 bridges, P2 islands, P3 cantilevers / bridge gaps (overhang
 *     depth D), P4 coverage; each tip is placed the moment it is chosen, so a spot
 *     no column can reach is refused and the next candidate is tried;
 *  2. even spread — every underside up to `spreadAngleDeg` has a tip printed before it
 *     within the hold level's spread radius, so no height of the part hangs on tips
 *     far below it;
 *  3. force — P5 capacity, P6 balance, P7 necks, repeated until a round adds
 *     nothing or `maxRounds` is reached.
 * Placement goes through a `TipPlacer` (the stock router in the app, an ideal
 * placer in tests). Deterministic: every loop runs in index order.
 */
import {
    colOfX, distanceToLayer, layerMidZ, layerOfZ, paintLayer, pixelCenterX, pixelCenterY, rasterizeSoup, rowOfY,
    type LayerStack,
} from './layerStack';
import { bodyAt, buildLayerGraph, regionAtPixel, smallStarts, type LayerGraph, type SmallStart } from './layerGraph';
import { meshMinima, rasterizeDownFacing, type MeshMinimum, type SurfaceRaster } from './surfaceRaster';
import {
    contactArea, coverageRadius, finerStyle, nearestStyle, peelPressure, safetyFactorOf, spreadReach, styleContactMm, tipCapacity, tipStrength,
    STYLE_MATCH_TOLERANCE_MM, SUPPORT_STYLES, type PeelSupportParams, type SupportStyle,
} from './params';
import {
    addAnchor, emptySums, pixelInertia, stressAt, stressField, tipInertia, tipPeakStress, type AnchorSums, type StressField,
} from './balance';

export type PassId = 'existing' | 'P1' | 'P2' | 'P3' | 'P4' | 'spread' | 'P5' | 'P6' | 'P7';
export const PASS_IDS: PassId[] = ['existing', 'P1', 'P2', 'P3', 'P4', 'spread', 'P5', 'P6', 'P7'];

export interface InputTip {
    id: string; x: number; y: number; z: number; contactDiameterMm: number; grounded: boolean;
}

export interface PlanTip {
    id: string;
    x: number; y: number; z: number;
    d: number;
    grounded: boolean;
    /** Attach layer, −1 when unattached. */
    layer: number;
    region: number;
    source: PassId;
    /** The support style it was placed as (existing tips: the style nearest their diameter). */
    style: SupportStyle;
    entityId?: string;
    /** `entityId:field` of the contact it is (tipsFromSupportState ids); existing tips: their id. */
    contactId?: string;
}

export interface TipRequest {
    id: string;
    x: number; y: number; z: number;
    /** Outward surface normal at the contact (points down for an underside). */
    nx: number; ny: number; nz: number;
    /** The style's built diameter (the placer may predict another for this spot). */
    diameterMm: number;
    style: SupportStyle;
    source: PassId;
    layer: number;
}

export interface PlacedResult {
    x: number; y: number; z: number;
    /** Contact diameter as placed (the planner counts this until a read-back corrects it). */
    diameterMm: number;
    grounded: boolean; entityId?: string; contactId?: string;
}

export interface TipPlacer {
    place(req: TipRequest): PlacedResult | null;
    /** Step a placed tip's contact up to `style`; returns the new diameter, or null when it cannot. */
    upgrade?(tip: PlanTip, style: SupportStyle, diameterMm: number): number | null;
}

/** A contact as the app built it (read back after the finishing passes). */
export interface BuiltContact {
    contactId: string;
    x: number; y: number; z: number;
    d: number;
    grounded: boolean;
    entityId?: string;
    /** For a contact the planner does not know yet (a re-placed column): what placed it. */
    source?: PassId;
    style?: SupportStyle;
}

export interface ReadBack { changed: number; dropped: number; added: number }

export interface Unsatisfiable {
    rule: string;
    layer: number;
    z: number; x: number; y: number;
    shortfallN?: number;
    text: string;
}

export interface PeelPlanStats {
    tipsBySource: Record<PassId, number>;
    placementFailures: number;
    upgrades: number;
    /** Tips whose counted diameter a read-back changed (prediction ≠ built). */
    readBackCorrections: number;
    readBackRounds: number;
    rounds: number;
    layers: number;
    timingsMs: Record<string, number>;
}

export interface PeelPlanResult {
    tips: PlanTip[];
    unsatisfiable: Unsatisfiable[];
    stats: PeelPlanStats;
    stack: LayerStack;
}

export interface PlanInput {
    positions: Float32Array;
    params: PeelSupportParams;
    existingTips: InputTip[];
    placer: TipPlacer;
    /** Print layer height (mm); ignored when `stack` is given. */
    layerHeightMm: number;
    stack?: LayerStack;
    onProgress?: (phase: string, done: number, total: number) => void;
}

/** Ideal placer: every request succeeds where asked. For tests and dry runs. */
export function idealPlacer(): TipPlacer {
    return {
        place: (req) => ({ x: req.x, y: req.y, z: req.z, diameterMm: req.diameterMm, grounded: true }),
        upgrade: (_tip, _style, d) => d,
    };
}

/** A planner kept for read-back rounds: run once, then apply built diameters and re-run the force passes. */
export interface PeelPlanner {
    run(): PeelPlanResult;
    /** Count the built contacts from now on (diameters, culled and re-placed columns). */
    applyBuilt(contacts: BuiltContact[]): ReadBack;
    /** Re-run the spread pass (a culled column leaves a gap) and the force passes (≤ maxRounds); returns the number of tips added. */
    forceRounds(): number;
    result(): PeelPlanResult;
}

export function createPeelPlanner(input: PlanInput): PeelPlanner {
    const pl = new Planner(input);
    return {
        run: () => pl.run(),
        applyBuilt: (c) => pl.applyBuilt(c),
        forceRounds: () => pl.forceRounds(),
        result: () => pl.result(),
    };
}

interface Candidate {
    layer: number; pix: number;
    x: number; y: number; z: number;
    nx: number; ny: number; nz: number;
    region: number;
    inset: boolean;
    blocked: boolean;
}

interface Patch {
    pixels: number[];
    region: number;
    cls: 'island' | 'cantilever' | 'bridge' | 'short';
    /** Bridge: geodesic distance from the two span-defining stretches, aligned with pixels. */
    gA?: Float32Array;
    gB?: Float32Array;
}

const SQRT2 = Math.SQRT2;
/** P6 trades this much of a spot's effect at most for open surface around it. */
const OPEN_SPOT_GAIN = 0.5;

class MinHeap {
    private d: number[] = [];
    private p: number[] = [];
    get size(): number { return this.d.length; }
    push(dist: number, pix: number): void {
        const d = this.d, p = this.p;
        let i = d.length;
        d.push(dist); p.push(pix);
        while (i > 0) {
            const j = (i - 1) >> 1;
            if (d[j] < dist || (d[j] === dist && p[j] <= pix)) break;
            d[i] = d[j]; p[i] = p[j]; i = j;
        }
        d[i] = dist; p[i] = pix;
    }
    pop(): [number, number] {
        const d = this.d, p = this.p;
        const top: [number, number] = [d[0], p[0]];
        const ld = d.pop()!, lp = p.pop()!;
        const n = d.length;
        if (n > 0) {
            let i = 0;
            for (;;) {
                const l = 2 * i + 1, r = l + 1;
                let m = i, md = ld, mp = lp;
                if (l < n && (d[l] < md || (d[l] === md && p[l] < mp))) { m = l; md = d[l]; mp = p[l]; }
                if (r < n && (d[r] < md || (d[r] === md && p[r] < mp))) { m = r; md = d[r]; mp = p[r]; }
                if (m === i) break;
                d[i] = d[m]; p[i] = p[m]; i = m;
            }
            d[i] = ld; p[i] = lp;
        }
        return top;
    }
}

export function planPeelSupports(input: PlanInput): PeelPlanResult {
    return new Planner(input).run();
}

class Planner {
    readonly p: PeelSupportParams;
    readonly positions: Float32Array;
    readonly placer: TipPlacer;
    readonly onProgress?: PlanInput['onProgress'];
    stack!: LayerStack;
    g!: LayerGraph;
    surf!: SurfaceRaster;
    minima: MeshMinimum[] = [];
    /** Speck candidates (DEFINITIONS.md "Regions, parents, bodies") by region id. */
    private small = new Map<number, SmallStart>();

    tips: PlanTip[] = [];
    tipsAtLayer = new Map<number, PlanTip[]>();
    private tipGrid = new Map<string, number[]>();
    /** Refused spots, bucketed by 0.5 mm XY cell. */
    private failed = new Map<string, Array<[number, number, number]>>();
    unsat: Unsatisfiable[] = [];
    private unsatKeys = new Set<string>();
    /** The speck candidate an entry of `unsat` is about; whether it is a speck depends on the final tips. */
    private unsatSmall = new Map<Unsatisfiable, number>();
    candidates: Candidate[] = [];
    private candCells = new Map<string, number[]>();
    stats: PeelPlanStats;
    private seq = 0;

    // Derived numbers.
    W = 0; H = 0; N = 0; px = 0; h = 0;
    pressure = 0; green = 0; sf = 1;
    /** The run's style and its built contact diameter. */
    runStyle: SupportStyle = 'standard';
    dRun = 0.3;
    /** Style for tips of a feature narrower than the run's tip (set while such a feature is placed). */
    private styleOverride: SupportStyle | null = null;
    insetOffsets: number[] = [];
    nHeal = 20;
    private holesByRegion = new Map<number, number[]>();
    private plateHull = new Map<number, Array<[number, number]>>();

    constructor(input: PlanInput) {
        this.p = input.params;
        this.positions = input.positions;
        this.placer = input.placer;
        this.onProgress = input.onProgress;
        if (input.stack) this.stack = input.stack;
        this.stats = {
            tipsBySource: Object.fromEntries(PASS_IDS.map((k) => [k, 0])) as Record<PassId, number>,
            placementFailures: 0, upgrades: 0, readBackCorrections: 0, readBackRounds: 0, rounds: 0, layers: 0, timingsMs: {},
        };
        this.existing = input.existingTips;
        this.layerHeightIn = input.layerHeightMm;
    }
    private existing: InputTip[];
    private layerHeightIn: number;
    private noUpgrade = new Set<PlanTip>();

    run(): PeelPlanResult {
        const t0 = performance.now();
        const p = this.p;
        if (!this.stack) this.stack = rasterizeSoup(this.positions, { pxMm: p.analysisPxMm, layerHeightMm: this.layerHeightIn });
        const s = this.stack;
        this.W = s.width; this.H = s.height; this.N = s.width * s.height;
        this.px = s.pxMm; this.h = s.layerHeightMm;
        this.pressure = peelPressure(p);
        this.green = p.partGreenStrengthNPerMm2;
        this.sf = safetyFactorOf(p);
        this.runStyle = p.style;
        this.dRun = styleContactMm(p.style);
        this.nHeal = Math.ceil(1.0 / this.h - 1e-9);
        const rho = (this.dRun / 2 + 0.1) / this.px;
        const R = Math.ceil(rho);
        for (let dr = -R; dr <= R; dr++) for (let dc = -R; dc <= R; dc++) {
            if ((dr || dc) && dr * dr + dc * dc <= rho * rho) this.insetOffsets.push(dr, dc);
        }
        const t1 = performance.now();
        this.g = buildLayerGraph(s);
        this.small = smallStarts(this.g);
        this.surf = rasterizeDownFacing(this.positions, s, p.maxCandidateAngleDeg);
        this.minima = meshMinima(this.positions);
        for (const hole of this.g.holes) {
            if (!hole.sealed || hole.region < 0) continue;
            const list = this.holesByRegion.get(hole.region) ?? [];
            list.push(hole.id);
            this.holesByRegion.set(hole.region, list);
        }
        const t2 = performance.now();
        for (const e of this.existing) {
            this.addTip({
                id: e.id, x: e.x, y: e.y, z: e.z, d: e.contactDiameterMm, grounded: e.grounded, source: 'existing',
                style: nearestStyle(e.contactDiameterMm), contactId: e.id,
            });
        }
        this.geometricWalk();
        const ts = performance.now();
        this.spreadWalk();
        const t3 = performance.now();
        this.forceWalk();
        const t4 = performance.now();
        this.stats.layers = s.layerCount;
        this.stats.timingsMs = {
            raster: t1 - t0, graph: t2 - t1, geometric: ts - t2, spread: t3 - ts, force: t4 - t3, total: t4 - t0,
        };
        return this.result();
    }

    result(): PeelPlanResult {
        return { tips: this.tips, unsatisfiable: this.unsat.filter((u) => !this.isSpeck(this.unsatSmall.get(u))), stats: this.stats, stack: this.stack };
    }

    /** Re-run the spread and force passes after a read-back; returns tips added. */
    forceRounds(): number {
        const before = this.tips.length;
        const t0 = performance.now();
        this.spreadWalk();
        this.forceWalk();
        this.stats.timingsMs.force = (this.stats.timingsMs.force ?? 0) + performance.now() - t0;
        return Math.max(0, this.tips.length - before);
    }

    /**
     * Overview §11: count what the app built. Each known contact takes its built
     * diameter and position; a tip whose contact is gone (culled column) is dropped; a
     * contact the planner does not know (a re-placed column) is added.
     */
    applyBuilt(contacts: BuiltContact[]): ReadBack {
        this.stats.readBackRounds++;
        const byId = new Map(contacts.map((c) => [c.contactId, c]));
        const out: ReadBack = { changed: 0, dropped: 0, added: 0 };
        const keep: PlanTip[] = [];
        const seen = new Set<string>();
        for (const t of this.tips) {
            const c = t.contactId ? byId.get(t.contactId) : undefined;
            if (!c) {
                // Never placed through the placer (ideal tests keep these) or culled.
                if (!t.contactId) { keep.push(t); continue; }
                out.dropped++;
                continue;
            }
            seen.add(c.contactId);
            if (Math.abs(c.d - t.d) > 1e-6) { out.changed++; this.stats.readBackCorrections++; }
            t.d = c.d;
            t.grounded = c.grounded;
            if (c.x !== t.x || c.y !== t.y || c.z !== t.z) {
                t.x = c.x; t.y = c.y; t.z = c.z;
                const a = this.attach(t.x, t.y, t.z);
                t.layer = a?.layer ?? -1;
                t.region = a?.region ?? -1;
            }
            keep.push(t);
        }
        this.tips = keep;
        this.reindex();
        for (const c of contacts) {
            if (seen.has(c.contactId)) continue;
            this.addTip({
                id: c.contactId, x: c.x, y: c.y, z: c.z, d: c.d, grounded: c.grounded,
                source: c.source ?? 'existing', style: c.style ?? nearestStyle(c.d), entityId: c.entityId, contactId: c.contactId,
            }, false);
            out.added++;
        }
        return out;
    }

    private reindex(): void {
        this.tipsAtLayer.clear();
        this.tipGrid.clear();
        this.tips.forEach((t, i) => {
            if (t.layer >= 0) {
                const list = this.tipsAtLayer.get(t.layer) ?? [];
                list.push(t);
                this.tipsAtLayer.set(t.layer, list);
            }
            const key = this.gridKey(t.x, t.y);
            const cell = this.tipGrid.get(key) ?? [];
            cell.push(i);
            this.tipGrid.set(key, cell);
        });
    }

    // ── Tips ─────────────────────────────────────────────────────────────

    /** DEFINITIONS.md "Attach layer and region". */
    attach(x: number, y: number, z: number): { layer: number; region: number } | null {
        const s = this.stack;
        const k0 = layerOfZ(s, z);
        const kMax = Math.min(s.layerCount - 1, k0 + Math.ceil(1.0 / this.h - 1e-9));
        const c = colOfX(s, x), r = rowOfY(s, y);
        for (let k = k0; k <= kMax; k++) {
            let best = -1, bestD = Infinity;
            for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
                const reg = regionAtPixel(this.g, k, c + dc, r + dr);
                if (reg < 0) continue;
                const d = (pixelCenterX(s, c + dc) - x) ** 2 + (pixelCenterY(s, r + dr) - y) ** 2;
                if (d < bestD - 1e-12) { bestD = d; best = reg; }
            }
            if (best >= 0) return { layer: k, region: best };
        }
        return null;
    }

    private gridKey(x: number, y: number): string {
        return `${Math.floor(x)},${Math.floor(y)}`;
    }

    private addTip(t: Omit<PlanTip, 'layer' | 'region'>, count = true): PlanTip {
        const a = this.attach(t.x, t.y, t.z);
        const tip: PlanTip = { ...t, layer: a?.layer ?? -1, region: a?.region ?? -1 };
        this.tips.push(tip);
        if (count) this.stats.tipsBySource[tip.source]++;
        if (tip.layer >= 0) {
            const list = this.tipsAtLayer.get(tip.layer) ?? [];
            list.push(tip);
            this.tipsAtLayer.set(tip.layer, list);
        }
        const key = this.gridKey(tip.x, tip.y);
        const cell = this.tipGrid.get(key) ?? [];
        cell.push(this.tips.length - 1);
        this.tipGrid.set(key, cell);
        return tip;
    }

    /** Is (x, y, z) at least min_tip_spacing from every tip and away from refused spots? */
    private spotFree(x: number, y: number, z: number): boolean {
        const sp = this.p.minTipSpacingMm;
        const cx = Math.floor(x), cy = Math.floor(y);
        const reach = Math.ceil(sp);
        for (let dx = -reach; dx <= reach; dx++) for (let dy = -reach; dy <= reach; dy++) {
            const cell = this.tipGrid.get(`${cx + dx},${cy + dy}`);
            if (!cell) continue;
            for (const i of cell) {
                const t = this.tips[i];
                if ((t.x - x) ** 2 + (t.y - y) ** 2 + (t.z - z) ** 2 < sp * sp) return false;
            }
        }
        const fx0 = Math.floor(x / 0.5), fy0 = Math.floor(y / 0.5);
        for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
            for (const [fx, fy, fz] of this.failed.get(`${fx0 + dx},${fy0 + dy}`) ?? []) {
                if ((fx - x) ** 2 + (fy - y) ** 2 + (fz - z) ** 2 < 0.09) return false;
            }
        }
        return true;
    }

    /** Place a tip through the placer; null when refused (the spot is remembered). */
    private tryPlace(x: number, y: number, z: number, n: [number, number, number], layer: number, source: PassId, styleIn?: SupportStyle): PlanTip | null {
        if (!this.spotFree(x, y, z)) return null;
        const style = styleIn ?? this.styleOverride ?? this.runStyle;
        const req: TipRequest = {
            id: `peel-${source}-${this.seq++}`, x, y, z, nx: n[0], ny: n[1], nz: n[2],
            diameterMm: styleContactMm(style), style, source, layer,
        };
        const res = this.placer.place(req);
        if (!res) {
            const key = `${Math.floor(x / 0.5)},${Math.floor(y / 0.5)}`;
            const cell = this.failed.get(key) ?? [];
            cell.push([x, y, z]);
            this.failed.set(key, cell);
            this.stats.placementFailures++;
            return null;
        }
        return this.addTip({
            id: req.id, x: res.x, y: res.y, z: res.z, d: res.diameterMm, grounded: res.grounded,
            source, style, entityId: res.entityId, contactId: res.contactId,
        });
    }

    /** A small start that joins, one layer up, older material or an island a grounded tip holds. */
    private isSpeck(region: number | undefined): boolean {
        const start = region === undefined ? undefined : this.small.get(region);
        if (!start) return false;
        const here = this.tipsAtLayer.get(this.g.regions[region!].layer) ?? [];
        return start.old || here.some((t) => t.grounded && start.islands.includes(t.region));
    }

    /** A sub-pixel minimum at layer k whose pixel touches, at layer k + 1, a region with a parent: a speck. */
    private minimumIsSpeck(m: MeshMinimum, k: number): boolean {
        if (k + 1 >= this.stack.layerCount) return false;
        const c = colOfX(this.stack, m.x), r = rowOfY(this.stack, m.y);
        for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
            const id = regionAtPixel(this.g, k + 1, c + dc, r + dr);
            if (id >= 0 && this.g.regions[id].parents.length > 0) return true;
        }
        return false;
    }

    /** `body` = the body (or island region) the entry is about; result() drops the entries about specks. */
    private recordUnsat(key: string, u: Unsatisfiable, body = -1): void {
        // A merged body may keep a small start's id in later layers: its own key, or it would be taken for a repeat.
        const small = this.small.has(body) && this.g.regions[body].layer === u.layer;
        const k = small ? `small:${key}` : key;
        if (this.unsatKeys.has(k)) return;
        this.unsatKeys.add(k);
        this.unsat.push(u);
        if (small) this.unsatSmall.set(u, body);
    }

    // ── Geometric walk (P1–P4) ───────────────────────────────────────────

    private solidCur!: Uint8Array;
    private solidPrev!: Uint8Array;
    private fresh!: Uint8Array;
    private patchOf!: Int32Array;
    private surfIdx!: Int32Array;
    private Dcur!: Float32Array;
    private Dprev!: Float32Array;
    private Acur!: Uint16Array;
    private Aprev!: Uint16Array;
    private mark!: Int32Array;
    private markSeq = 1;
    private scratchF!: Float32Array;

    private normalOf(k: number, pix: number): [number, number, number] {
        const si = this.surfIdx[pix];
        if (si < 0) return [0, 0, -1];
        const t = this.surf.layers[k].tri[si];
        const n = this.surf.normals;
        return [n[t * 3], n[t * 3 + 1], n[t * 3 + 2]];
    }

    private surfaceZ(k: number, pix: number): number {
        const si = this.surfIdx[pix];
        return si >= 0 ? this.surf.layers[k].z[si] : layerMidZ(this.stack, k) - this.h / 2;
    }

    private insetOK(pix: number): boolean {
        const W = this.W, H = this.H;
        const r = (pix / W) | 0, c = pix - r * W;
        const o = this.insetOffsets;
        for (let i = 0; i < o.length; i += 2) {
            const rr = r + o[i], cc = c + o[i + 1];
            if (rr < 0 || rr >= H || cc < 0 || cc >= W || !this.solidCur[rr * W + cc]) return false;
        }
        return true;
    }

    private pixXY(pix: number): [number, number] {
        const r = (pix / this.W) | 0, c = pix - r * this.W;
        return [pixelCenterX(this.stack, c), pixelCenterY(this.stack, r)];
    }

    /** Place a tip at pixel `pix` of layer k (its surface point and normal). */
    private placeAtPixel(k: number, pix: number, source: PassId): PlanTip | null {
        const [x, y] = this.pixXY(pix);
        return this.tryPlace(x, y, this.surfaceZ(k, pix), this.normalOf(k, pix), k, source);
    }

    /** Pixels of the attach layer under a tip's contact (DEFINITIONS.md "Tip pixels"). */
    private tipPixels(t: PlanTip): number[] {
        const s = this.stack;
        const rad = t.d / 2 + this.px / 2;
        const c0 = colOfX(s, t.x), r0 = rowOfY(s, t.y);
        const R = Math.ceil(rad / this.px) + 1;
        const out: number[] = [];
        for (let r = r0 - R; r <= r0 + R; r++) for (let c = c0 - R; c <= c0 + R; c++) {
            if (r < 0 || r >= this.H || c < 0 || c >= this.W) continue;
            const isOwn = r === r0 && c === c0;
            if (isOwn || (pixelCenterX(s, c) - t.x) ** 2 + (pixelCenterY(s, r) - t.y) ** 2 <= rad * rad) out.push(r * this.W + c);
        }
        return out;
    }

    private neighbours8(pix: number, out: number[]): number[] {
        out.length = 0;
        const W = this.W, H = this.H;
        const r = (pix / W) | 0, c = pix - r * W;
        for (let dr = -1; dr <= 1; dr++) {
            const rr = r + dr;
            if (rr < 0 || rr >= H) continue;
            for (let dc = -1; dc <= 1; dc++) {
                if (!dr && !dc) continue;
                const cc = c + dc;
                if (cc < 0 || cc >= W) continue;
                out.push(rr * W + cc);
            }
        }
        return out;
    }

    private geometricWalk(): void {
        const s = this.stack;
        const N = this.N;
        this.solidCur = new Uint8Array(N);
        this.solidPrev = new Uint8Array(N);
        this.fresh = new Uint8Array(N);
        this.patchOf = new Int32Array(N).fill(-1);
        this.surfIdx = new Int32Array(N).fill(-1);
        this.Dcur = new Float32Array(N);
        this.Dprev = new Float32Array(N);
        this.Acur = new Uint16Array(N);
        this.Aprev = new Uint16Array(N);
        this.mark = new Int32Array(N);
        this.scratchF = new Float32Array(N);
        let youngPrev: number[] = [];
        let prevTouched: number[] = [];
        const theta = this.p.selfSupportAngleDeg;

        for (let k = 0; k < s.layerCount; k++) {
            if (this.onProgress && k % 50 === 0) this.onProgress('Peel supports: geometry', k, s.layerCount);
            paintLayer(s, k, this.solidCur, 1);
            const sl = this.surf.layers[k];
            for (let i = 0; i < sl.pix.length; i++) this.surfIdx[sl.pix[i]] = i;

            // Fresh pixels: island regions, then shallow surface pixels on solid.
            const freshList: number[] = [];
            const runs = s.runs[k];
            const rr = this.g.runRegion[k];
            for (let j = 0; j < rr.length; j++) {
                if (!this.g.regions[rr[j]].island) continue;
                const base = runs[j * 3] * this.W;
                for (let c = runs[j * 3 + 1]; c < runs[j * 3 + 2]; c++) {
                    const q = base + c;
                    if (!this.fresh[q]) { this.fresh[q] = 1; freshList.push(q); }
                }
            }
            if (!(k === 0 && s.onPlate)) {
                for (let i = 0; i < sl.pix.length; i++) {
                    const q = sl.pix[i];
                    if (sl.angle[i] < theta && this.solidCur[q] && !this.fresh[q]) { this.fresh[q] = 1; freshList.push(q); }
                }
            }
            freshList.sort((a, b) => a - b);

            const patches = this.buildPatches(k, freshList);

            // P2a: sub-pixel minima starting in this layer.
            this.placeSubPixelMinima(k);
            // P1 bridges, P2 islands.
            for (const patch of patches) if (patch.cls === 'bridge') this.passBridge(k, patch);
            for (const patch of patches) if (patch.cls === 'island') this.passIsland(k, patch);

            // Overhang depth with the tips so far, then P3 and P4.
            const youngCur = this.inheritDepth(k, youngPrev);
            this.seedTipsAndFresh(k, freshList);
            this.passCantilever(k, patches);
            this.passCoverage(k, patches);

            for (const q of freshList) this.Acur[q] = 0;
            this.collectCandidates(k);

            // Rotate: layer k becomes "previous"; clear what layer k − 1 left behind.
            const touched = youngCur.concat(freshList);
            for (const q of prevTouched) { this.Dprev[q] = 0; this.Aprev[q] = 0; }
            const tmpD = this.Dprev; this.Dprev = this.Dcur; this.Dcur = tmpD;
            const tmpA = this.Aprev; this.Aprev = this.Acur; this.Acur = tmpA;
            prevTouched = touched;
            youngPrev = touched.filter((q) => this.Dprev[q] > 0);
            if (k > 0) paintLayer(s, k - 1, this.solidPrev, 0);
            const tmpS = this.solidPrev; this.solidPrev = this.solidCur; this.solidCur = tmpS;
            for (const q of freshList) { this.fresh[q] = 0; this.patchOf[q] = -1; }
            for (let i = 0; i < sl.pix.length; i++) this.surfIdx[sl.pix[i]] = -1;
        }
    }

    // ── Patches ──────────────────────────────────────────────────────────

    private buildPatches(k: number, freshList: number[]): Patch[] {
        const patches: Patch[] = [];
        const nb: number[] = [];
        const px = this.px;
        for (const start of freshList) {
            if (this.patchOf[start] >= 0) continue;
            const id = patches.length;
            const pixels: number[] = [start];
            this.patchOf[start] = id;
            for (let i = 0; i < pixels.length; i++) {
                for (const q of this.neighbours8(pixels[i], nb)) {
                    if (this.fresh[q] && this.patchOf[q] < 0) { this.patchOf[q] = id; pixels.push(q); }
                }
            }
            pixels.sort((a, b) => a - b);
            const r0 = (pixels[0] / this.W) | 0;
            const region = regionAtPixel(this.g, k, pixels[0] - r0 * this.W, r0);
            const patch: Patch = { pixels, region, cls: 'cantilever' };
            patches.push(patch);
            if (region >= 0 && this.g.regions[region].island) { patch.cls = 'island'; continue; }

            // Contact stretches: supported pixels 8-adjacent to the patch.
            const m = this.markSeq++;
            const supp: number[] = [];
            for (const q of pixels) {
                for (const n of this.neighbours8(q, nb)) {
                    if (this.solidCur[n] && !this.fresh[n] && this.mark[n] !== m) { this.mark[n] = m; supp.push(n); }
                }
            }
            if (supp.length === 0) { patch.cls = 'island'; continue; }
            supp.sort((a, b) => a - b);
            const m2 = this.markSeq++;
            const stretches: number[][] = [];
            for (const sp of supp) {
                if (this.mark[sp] === m2) continue;
                const st = [sp];
                this.mark[sp] = m2;
                for (let i = 0; i < st.length; i++) {
                    for (const n of this.neighbours8(st[i], nb)) {
                        if (this.mark[n] === m) { this.mark[n] = m2; st.push(n); }
                    }
                }
                stretches.push(st);
            }
            if (stretches.length === 1) { patch.cls = 'cantilever'; continue; }
            const use = stretches.length > 12
                ? [...stretches].sort((a, b) => b.length - a.length || a[0] - b[0]).slice(0, 12)
                : stretches;
            const fields = use.map((st) => this.geodesicFromStretch(patch, st));
            let span = -1, ia = 0, ib = 1;
            for (let a = 0; a < use.length; a++) {
                for (let b = a + 1; b < use.length; b++) {
                    // Shortest path A → B: min over patch pixels touching B of gA + one step.
                    const mb = this.markSeq++;
                    for (const q of use[b]) this.mark[q] = mb;
                    let best = Infinity;
                    for (let i = 0; i < pixels.length; i++) {
                        const ga = fields[a][i];
                        if (!(ga < best)) continue;
                        for (const n of this.neighbours8(pixels[i], nb)) {
                            if (this.mark[n] === mb) { best = ga + px; break; }
                        }
                    }
                    if (best > span) { span = best; ia = a; ib = b; }
                }
            }
            if (span >= this.p.minBridgeSpanMm) {
                patch.cls = 'bridge';
                patch.gA = fields[ia];
                patch.gB = fields[ib];
            } else {
                patch.cls = 'short';
            }
        }
        return patches;
    }

    /** Geodesic distance (mm) through the patch from a stretch, aligned with patch.pixels. */
    private geodesicFromStretch(patch: Patch, stretch: number[]): Float32Array {
        const px = this.px;
        const ms = this.markSeq++;
        for (const q of stretch) this.mark[q] = ms;
        const heap = new MinHeap();
        const dist = this.scratchF;
        for (const q of patch.pixels) dist[q] = Infinity;
        const nb: number[] = [];
        for (const q of patch.pixels) {
            const r = (q / this.W) | 0, c = q - r * this.W;
            let best = Infinity;
            for (const n of this.neighbours8(q, nb)) {
                if (this.mark[n] !== ms) continue;
                const nr = (n / this.W) | 0, nc = n - nr * this.W;
                const step = nr !== r && nc !== c ? SQRT2 * px : px;
                if (step < best) best = step;
            }
            if (best < Infinity) { dist[q] = best; heap.push(best, q); }
        }
        this.dijkstra(heap, dist, (q) => this.patchOf[q] === this.patchOf[patch.pixels[0]]);
        const out = new Float32Array(patch.pixels.length);
        patch.pixels.forEach((q, i) => { out[i] = dist[q]; });
        return out;
    }

    /** Relax `dist` over pixels accepted by `inSet` (8-connected, steps px / √2·px). */
    private dijkstra(heap: MinHeap, dist: Float32Array, inSet: (q: number) => boolean): void {
        const px = this.px, W = this.W, H = this.H;
        while (heap.size > 0) {
            const [d, q] = heap.pop();
            if (d > dist[q] + 1e-5) continue;
            const r = (q / W) | 0, c = q - r * W;
            for (let dr = -1; dr <= 1; dr++) {
                const rr = r + dr;
                if (rr < 0 || rr >= H) continue;
                for (let dc = -1; dc <= 1; dc++) {
                    if (!dr && !dc) continue;
                    const cc = c + dc;
                    if (cc < 0 || cc >= W) continue;
                    const n = rr * W + cc;
                    if (!inSet(n)) continue;
                    const nd = d + (dr && dc ? SQRT2 * px : px);
                    if (nd < dist[n]) { dist[n] = nd; heap.push(nd, n); }
                }
            }
        }
    }

    // ── P1 bridges ───────────────────────────────────────────────────────

    private passBridge(k: number, patch: Patch): void {
        const gA = patch.gA!, gB = patch.gB!;
        const idx = new Map<number, number>();
        patch.pixels.forEach((q, i) => idx.set(q, i));
        for (const t of this.tipsAtLayer.get(k) ?? []) {
            for (const q of this.tipPixels(t)) {
                const i = idx.get(q);
                if (i !== undefined && Math.abs(gA[i] - gB[i]) <= 1.0) return;
            }
        }
        for (const tol of [0.5, 1.0]) {
            const cands: number[] = [];
            patch.pixels.forEach((_, i) => { if (Math.abs(gA[i] - gB[i]) <= tol) cands.push(i); });
            // Inset first, then the middle of the mid-span strip (farthest from the patch edge).
            const scored = cands.map((i) => ({ i, inset: this.insetOK(patch.pixels[i]) ? 1 : 0, depth: this.edgeDepth(patch.pixels[i], 1.5) }));
            scored.sort((a, b) => b.inset - a.inset || b.depth - a.depth || Math.abs(gA[a.i] - gB[a.i]) - Math.abs(gA[b.i] - gB[b.i]) || a.i - b.i);
            for (const c of scored.slice(0, 12)) {
                if (this.placeAtPixel(k, patch.pixels[c.i], 'P1')) return;
            }
        }
        const [x, y] = this.pixXY(patch.pixels[0]);
        this.recordUnsat(`b:${k}:${patch.pixels[0]}`, {
            rule: 'b', layer: k, z: layerMidZ(this.stack, k), x, y,
            text: `Layer ${k}: no column can reach the middle of a bridge`,
        });
    }

    /** Distance (mm, capped) from a pixel to the nearest non-solid pixel of the current layer. */
    private edgeDepth(pix: number, capMm: number): number {
        const W = this.W, H = this.H;
        const r = (pix / W) | 0, c = pix - r * W;
        const R = Math.ceil(capMm / this.px);
        let best = R * R + 1;
        for (let dr = -R; dr <= R; dr++) {
            const rr = r + dr;
            for (let dc = -R; dc <= R; dc++) {
                const d2 = dr * dr + dc * dc;
                if (d2 >= best) continue;
                const cc = c + dc;
                if (rr < 0 || rr >= H || cc < 0 || cc >= W || !this.solidCur[rr * W + cc]) best = d2;
            }
        }
        return Math.min(capMm, Math.sqrt(best) * this.px);
    }

    // ── P2 islands ───────────────────────────────────────────────────────

    private placeSubPixelMinima(k: number): void {
        const s = this.stack;
        for (const m of this.minima) {
            if (layerOfZ(s, m.z) !== k) continue;
            const c = colOfX(s, m.x), r = rowOfY(s, m.y);
            let solid = false;
            for (let dr = -1; dr <= 1 && !solid; dr++) for (let dc = -1; dc <= 1; dc++) {
                const rr = r + dr, cc = c + dc;
                if (rr >= 0 && rr < this.H && cc >= 0 && cc < this.W && this.solidCur[rr * this.W + cc]) { solid = true; break; }
            }
            if (solid) continue;
            if (this.tips.some((t) => (t.x - m.x) ** 2 + (t.y - m.y) ** 2 + (t.z - m.z) ** 2 <= 0.09)) continue;
            // A sub-pixel point is narrower than any tip: the next finer style (overview §3).
            if (!this.placeMinimum(m, k, finerStyle(this.runStyle) ?? this.runStyle) && !this.minimumIsSpeck(m, k)) {
                this.recordUnsat(`a:min:${m.x},${m.y},${m.z}`, {
                    rule: 'a', layer: k, z: m.z, x: m.x, y: m.y, text: `Layer ${k}: no column can reach a downward point`,
                });
            }
        }
    }

    private placeMinimum(m: MeshMinimum, k: number, style?: SupportStyle): PlanTip | null {
        const n: [number, number, number] = m.normal[2] < -0.05 ? m.normal : [0, 0, -1];
        return this.tryPlace(m.x, m.y, m.z, n, k, 'P2', style);
    }

    /** An island narrower than the run's tip takes the next finer style (overview §3). */
    private passIsland(k: number, patch: Patch): void {
        const narrow = this.feret(patch.pixels) + this.px < this.dRun - 1e-9;
        const saved = this.styleOverride;
        if (narrow) this.styleOverride = finerStyle(this.runStyle) ?? this.runStyle;
        try {
            this.passIslandBody(k, patch);
        } finally {
            this.styleOverride = saved;
        }
    }

    private passIslandBody(k: number, patch: Patch): void {
        const s = this.stack;
        const region = patch.region >= 0 ? this.g.regions[patch.region] : null;
        const pixels = patch.pixels;
        const regionTips = () => (this.tipsAtLayer.get(k) ?? []).filter((t) => t.region === patch.region);

        // Minima inside the island's first-layer footprint: the true lowest points.
        if (region) {
            const zLo = layerMidZ(s, k) - this.h / 2 - 1.0;
            for (const m of this.minima) {
                if (m.z < zLo || layerOfZ(s, m.z) > k) continue;
                if (!this.minimumInRegion(m, k, patch.region)) continue;
                if (this.tips.some((t) => (t.x - m.x) ** 2 + (t.y - m.y) ** 2 + (t.z - m.z) ** 2 <= 0.09)) continue;
                this.placeMinimum(m, k);
            }
        }

        const feret = this.feret(pixels);
        if (feret <= this.p.islandOneTipLenMm) {
            if (regionTips().length > 0 || this.tipsCoverPatch(k, pixels)) return;
            const [cx, cy] = this.centroid(pixels);
            const order = this.byPreference(pixels, (q) => {
                const [x, y] = this.pixXY(q);
                return (x - cx) ** 2 + (y - cy) ** 2;
            });
            for (const q of order.slice(0, 16)) if (this.placeAtPixel(k, q, 'P2')) return;
            this.islandUnsat(k, patch.region, pixels);
            return;
        }

        const depth = this.patchEdgeDistance(pixels);
        let maxDepth = 0;
        for (let i = 0; i < pixels.length; i++) maxDepth = Math.max(maxDepth, depth[i]);
        if (2 * maxDepth <= this.p.islandThinWidthMm) {
            this.islandThin(k, pixels, depth);
        } else {
            this.islandWide(k, pixels, depth);
        }
        if (regionTips().length === 0 && !this.tipsCoverPatch(k, pixels)) {
            // Nothing landed (every spot refused): last resort, any reachable pixel.
            const at = new Map<number, number>();
            pixels.forEach((q, i) => at.set(q, i));
            for (const q of this.byPreference(pixels, (q) => -depth[at.get(q)!]).slice(0, 32)) {
                if (this.placeAtPixel(k, q, 'P2')) return;
            }
            this.islandUnsat(k, patch.region, pixels);
        }
    }

    private islandUnsat(k: number, region: number, pixels: number[]): void {
        const [x, y] = this.centroid(pixels);
        this.recordUnsat(`a:${k}:${pixels[0]}`, {
            rule: 'a', layer: k, z: layerMidZ(this.stack, k), x, y,
            text: `Layer ${k}: a part starts in thin air where no column can reach it`,
        }, region);
    }

    private tipsCoverPatch(k: number, pixels: number[]): boolean {
        const set = new Set(pixels);
        for (const t of this.tipsAtLayer.get(k) ?? []) {
            for (const q of this.tipPixels(t)) if (set.has(q)) return true;
        }
        return false;
    }

    private minimumInRegion(m: MeshMinimum, k: number, region: number): boolean {
        const c = colOfX(this.stack, m.x), r = rowOfY(this.stack, m.y);
        for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
            if (regionAtPixel(this.g, k, c + dc, r + dr) === region) return true;
        }
        return false;
    }

    private centroid(pixels: number[]): [number, number] {
        let sx = 0, sy = 0;
        for (const q of pixels) { const [x, y] = this.pixXY(q); sx += x; sy += y; }
        return [sx / pixels.length, sy / pixels.length];
    }

    /** Longest extent over 8 directions (mm). */
    private feret(pixels: number[]): number {
        let best = 0;
        for (let a = 0; a < 8; a++) {
            const ang = (a * Math.PI) / 8;
            const ux = Math.cos(ang), uy = Math.sin(ang);
            let lo = Infinity, hi = -Infinity;
            for (const q of pixels) {
                const [x, y] = this.pixXY(q);
                const v = x * ux + y * uy;
                if (v < lo) lo = v; if (v > hi) hi = v;
            }
            best = Math.max(best, hi - lo + this.px);
        }
        return best;
    }

    /** Pixels ordered inset-first, then by `key` ascending, then index. */
    private byPreference(pixels: number[], key: (q: number) => number): number[] {
        return pixels
            .map((q) => ({ q, inset: this.insetOK(q) ? 0 : 1, k: key(q) }))
            .sort((a, b) => a.inset - b.inset || a.k - b.k || a.q - b.q)
            .map((e) => e.q);
    }

    /** Distance (mm) from each patch pixel to the nearest pixel outside the patch, aligned with pixels. */
    private patchEdgeDistance(pixels: number[]): Float32Array {
        const pid = this.patchOf[pixels[0]];
        const dist = this.scratchF;
        const heap = new MinHeap();
        const nb: number[] = [];
        for (const q of pixels) {
            dist[q] = Infinity;
            for (const n of this.neighbours8(q, nb)) {
                if (this.patchOf[n] !== pid) { dist[q] = this.px; break; }
            }
            if (dist[q] < Infinity) heap.push(dist[q], q);
        }
        this.dijkstra(heap, dist, (q) => this.patchOf[q] === pid);
        return Float32Array.from(pixels, (q) => dist[q]);
    }

    private islandThin(k: number, pixels: number[], depth: Float32Array): void {
        // Two ends by double geodesic sweep, then tips along the path between them.
        const pid = this.patchOf[pixels[0]];
        const index = new Map<number, number>();
        pixels.forEach((q, i) => index.set(q, i));
        const sweep = (from: number): { dist: Float32Array; prev: Int32Array } => {
            const dist = new Float32Array(pixels.length).fill(Infinity);
            const prev = new Int32Array(pixels.length).fill(-1);
            const heap = new MinHeap();
            dist[index.get(from)!] = 0;
            heap.push(0, from);
            while (heap.size > 0) {
                const [d, q] = heap.pop();
                const qi = index.get(q)!;
                if (d > dist[qi] + 1e-5) continue;
                const r = (q / this.W) | 0, c = q - r * this.W;
                for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
                    if (!dr && !dc) continue;
                    const n = (r + dr) * this.W + (c + dc);
                    if (r + dr < 0 || r + dr >= this.H || c + dc < 0 || c + dc >= this.W || this.patchOf[n] !== pid) continue;
                    const ni = index.get(n)!;
                    const nd = d + (dr && dc ? SQRT2 : 1) * this.px;
                    if (nd < dist[ni]) { dist[ni] = nd; prev[ni] = qi; heap.push(nd, n); }
                }
            }
            return { dist, prev };
        };
        const far = (dist: Float32Array) => {
            let bi = 0;
            for (let i = 1; i < dist.length; i++) if (dist[i] > dist[bi] && dist[i] < Infinity) bi = i;
            return bi;
        };
        const a = far(sweep(pixels[0]).dist);
        const sw = sweep(pixels[a]);
        const b = far(sw.dist);
        const path: number[] = [];
        for (let i = b; i >= 0; i = sw.prev[i]) path.push(i);
        const len = sw.dist[b];
        const end = Math.min(this.p.maxOverhangMm / 2, len / 2);
        const inner = len - 2 * end;
        const count = inner <= 1e-9 ? 1 : Math.ceil(inner / this.p.maxBridgeSpanMm) + 1;
        const targets: number[] = [];
        for (let i = 0; i < count; i++) targets.push(count === 1 ? len / 2 : end + (inner * i) / (count - 1));
        for (const s of targets) {
            // Path pixel at arc length s, then the most inset pixel within 0.3 mm of it.
            let pi = path[0];
            for (const i of path) { if (Math.abs(sw.dist[i] - s) < Math.abs(sw.dist[pi] - s)) pi = i; }
            const [x0, y0] = this.pixXY(pixels[pi]);
            const near = pixels
                .map((q, i) => ({ q, i, d2: (this.pixXY(q)[0] - x0) ** 2 + (this.pixXY(q)[1] - y0) ** 2 }))
                .filter((e) => e.d2 <= 0.09);
            near.sort((u, v) => (this.insetOK(v.q) ? 1 : 0) - (this.insetOK(u.q) ? 1 : 0) || depth[v.i] - depth[u.i] || u.d2 - v.d2 || u.q - v.q);
            for (const e of near.slice(0, 8)) if (this.placeAtPixel(k, e.q, 'P2')) break;
        }
    }

    private islandWide(k: number, pixels: number[], depth: Float32Array): void {
        const rIn = this.dRun / 2 + 0.1;
        const ring: number[] = [];
        for (let i = 0; i < pixels.length; i++) {
            if (depth[i] >= rIn && depth[i] < rIn + 1.5 * this.px) ring.push(pixels[i]);
        }
        if (ring.length === 0) return;
        const half = this.p.maxBridgeSpanMm / 2;
        const xy = ring.map((q) => this.pixXY(q));
        const near = new Float64Array(ring.length).fill(Infinity);
        const update = (t: { x: number; y: number }) => {
            for (let i = 0; i < ring.length; i++) {
                const d = Math.hypot(xy[i][0] - t.x, xy[i][1] - t.y);
                if (d < near[i]) near[i] = d;
            }
        };
        for (const t of this.tipsAtLayer.get(k) ?? []) update(t);
        const refused = new Uint8Array(ring.length);
        for (let guard = 0; guard < 10000; guard++) {
            let bi = -1;
            for (let i = 0; i < ring.length; i++) {
                if (refused[i] || near[i] <= half) continue;
                if (bi < 0 || near[i] > near[bi]) bi = i;
            }
            if (bi < 0) break;
            const t = this.placeAtPixel(k, ring[bi], 'P2');
            if (t) update(t);
            else {
                refused[bi] = 1;
                // Give up on the stretch of ring around a refused spot after it fails.
                for (let i = 0; i < ring.length; i++) {
                    if (Math.hypot(xy[i][0] - xy[bi][0], xy[i][1] - xy[bi][1]) < 0.3) refused[i] = 1;
                }
            }
        }
    }

    // ── Overhang depth ───────────────────────────────────────────────────

    /** Step 1 of DEFINITIONS.md "Overhang depth D": non-fresh pixels inherit from below. */
    private inheritDepth(k: number, youngPrev: number[]): number[] {
        const young: number[] = [];
        if (k === 0) return young;
        const W = this.W, H = this.H;
        const m = this.markSeq++;
        for (const p of youngPrev) {
            const pr = (p / W) | 0, pc = p - pr * W;
            for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) {
                const r = pr + dr, c = pc + dc;
                if (r < 0 || r >= H || c < 0 || c >= W) continue;
                const q = r * W + c;
                if (this.mark[q] === m || !this.solidCur[q] || this.fresh[q]) continue;
                this.mark[q] = m;
                let bestD = Infinity, bestA = 0, found = false;
                for (const R of [1, 2]) {
                    for (let er = -R; er <= R; er++) for (let ec = -R; ec <= R; ec++) {
                        const rr = r + er, cc = c + ec;
                        if (rr < 0 || rr >= H || cc < 0 || cc >= W) continue;
                        const n = rr * W + cc;
                        if (!this.solidPrev[n]) continue;
                        const d = this.Dprev[n], a = this.Aprev[n];
                        if (!found || d < bestD || (d === bestD && a < bestA)) { bestD = d; bestA = a; found = true; }
                    }
                    if (found) break;
                }
                if (!found || bestD === 0) continue;
                const age = bestA + 1;
                if (age > this.nHeal) continue;
                this.Dcur[q] = bestD;
                this.Acur[q] = age;
                young.push(q);
            }
        }
        return young;
    }

    /** Steps 2–3: tip pixels to 0, then geodesic D over the fresh pixels. */
    private seedTipsAndFresh(k: number, freshList: number[]): void {
        const heap = new MinHeap();
        for (const q of freshList) this.Dcur[q] = Infinity;
        for (const t of this.tipsAtLayer.get(k) ?? []) this.seedTip(t, heap);
        const nb: number[] = [];
        for (const q of freshList) {
            const r = (q / this.W) | 0, c = q - r * this.W;
            let best = this.Dcur[q];
            for (const n of this.neighbours8(q, nb)) {
                if (!this.solidCur[n] || this.fresh[n]) continue;
                const nr = (n / this.W) | 0, nc = n - nr * this.W;
                const d = this.Dcur[n] + (nr !== r && nc !== c ? SQRT2 : 1) * this.px;
                if (d < best) best = d;
            }
            if (best < this.Dcur[q]) this.Dcur[q] = best;
            if (best < Infinity) heap.push(best, q);
        }
        this.dijkstra(heap, this.Dcur, (q) => this.fresh[q] === 1);
    }

    private seedTip(t: PlanTip, heap: MinHeap): void {
        const nb: number[] = [];
        for (const q of this.tipPixels(t)) {
            if (!this.solidCur[q]) continue;
            this.Dcur[q] = 0;
            this.Acur[q] = 0;
            if (this.fresh[q]) heap.push(0, q);
            else {
                // A supported pixel set to 0 seeds its fresh neighbours.
                const r = (q / this.W) | 0, c = q - r * this.W;
                for (const n of this.neighbours8(q, nb)) {
                    if (!this.fresh[n]) continue;
                    const nr = (n / this.W) | 0, nc = n - nr * this.W;
                    const d = (nr !== r && nc !== c ? SQRT2 : 1) * this.px;
                    if (d < this.Dcur[n]) { this.Dcur[n] = d; heap.push(d, n); }
                }
            }
        }
    }

    private reseed(t: PlanTip): void {
        if (t.layer < 0) return;
        const heap = new MinHeap();
        this.seedTip(t, heap);
        this.dijkstra(heap, this.Dcur, (q) => this.fresh[q] === 1);
    }

    // ── P3 cantilevers and bridge gaps ───────────────────────────────────

    private passCantilever(k: number, patches: Patch[]): void {
        const limitOf = (patch: Patch) => (patch.cls === 'cantilever' ? this.p.maxOverhangMm
            : patch.cls === 'bridge' ? this.p.maxBridgeSpanMm / 2 : Infinity);
        for (const patch of patches) {
            const limit = limitOf(patch);
            if (limit === Infinity) continue;
            const given = new Uint8Array(patch.pixels.length);
            for (let guard = 0; guard < 5000; guard++) {
                let bi = -1;
                for (let i = 0; i < patch.pixels.length; i++) {
                    if (given[i]) continue;
                    const d = this.Dcur[patch.pixels[i]];
                    if (d <= limit) continue;
                    if (bi < 0 || d > this.Dcur[patch.pixels[bi]]) bi = i;
                }
                if (bi < 0) break;
                // Near the spot first; then anywhere close enough to bring it under the limit.
                const tip = this.placeNear(k, patch, bi, 'P3') ?? this.placeNear(k, patch, bi, 'P3', 0.75 * limit, 24);
                if (tip) { this.reseed(tip); continue; }
                const [x0, y0] = this.pixXY(patch.pixels[bi]);
                for (let i = 0; i < patch.pixels.length; i++) {
                    const [x, y] = this.pixXY(patch.pixels[i]);
                    if ((x - x0) ** 2 + (y - y0) ** 2 <= 0.25) given[i] = 1;
                }
                this.recordUnsat(`${patch.cls === 'bridge' ? 'b' : 'c'}:${bodyAt(this.g, patch.region, k)}`, {
                    rule: patch.cls === 'bridge' ? 'b' : 'c', layer: k, z: layerMidZ(this.stack, k), x: x0, y: y0,
                    text: `Layer ${k}: a ledge sticks out past the limit where no column can reach it`,
                });
            }
        }
    }

    /** Place at patch pixel i, or the best inset pixel within `radiusMm` of it (inset first, then nearest). */
    private placeNear(k: number, patch: Patch, i: number, source: PassId, radiusMm = 0.5, tries = 10): PlanTip | null {
        const [x0, y0] = this.pixXY(patch.pixels[i]);
        const near: Array<{ q: number; d2: number; inset: boolean }> = [];
        const r2 = radiusMm * radiusMm;
        for (const q of patch.pixels) {
            const [x, y] = this.pixXY(q);
            const d2 = (x - x0) ** 2 + (y - y0) ** 2;
            if (d2 <= r2) near.push({ q, d2, inset: this.insetOK(q) });
        }
        near.sort((a, b) => Number(b.inset) - Number(a.inset) || a.d2 - b.d2 || a.q - b.q);
        let attempts = 0;
        for (const e of near) {
            if (attempts >= tries) break;
            const [x, y] = this.pixXY(e.q);
            // A spot already refused (or too close to a tip) costs nothing; only router calls count.
            if (!this.spotFree(x, y, this.surfaceZ(k, e.q))) continue;
            attempts++;
            const t = this.placeAtPixel(k, e.q, source);
            if (t) return t;
        }
        return null;
    }

    // ── P4 coverage ──────────────────────────────────────────────────────

    private passCoverage(k: number, patches: Patch[]): void {
        const s = this.stack;
        const zk = layerMidZ(s, k);
        // Fresh pixels by body.
        const byBody = new Map<number, Array<{ patch: Patch; i: number }>>();
        for (const patch of patches) {
            if (patch.cls === 'short' || patch.region < 0) continue;
            const body = bodyAt(this.g, patch.region, k);
            const list = byBody.get(body) ?? [];
            for (let i = 0; i < patch.pixels.length; i++) list.push({ patch, i });
            byBody.set(body, list);
        }
        for (const [body, list] of byBody) {
            const bodyTips = this.tips.filter((t) => t.layer >= 0 && t.layer <= k && bodyAt(this.g, t.region, k) === body);
            const xy = list.map((e) => this.pixXY(e.patch.pixels[e.i]));
            const covered = new Uint8Array(list.length);
            const near = new Float64Array(list.length).fill(Infinity);
            const refused = new Uint8Array(list.length);
            const apply = (t: PlanTip) => {
                const r = coverageRadius(this.p, zk - layerMidZ(s, t.layer));
                for (let i = 0; i < list.length; i++) {
                    const d = Math.hypot(xy[i][0] - t.x, xy[i][1] - t.y);
                    if (d < near[i]) near[i] = d;
                    if (d <= r) covered[i] = 1;
                }
            };
            for (const t of bodyTips) apply(t);
            for (let guard = 0; guard < 20000; guard++) {
                let bi = -1;
                for (let i = 0; i < list.length; i++) {
                    if (covered[i] || refused[i]) continue;
                    if (bi < 0 || near[i] > near[bi]) bi = i;
                }
                if (bi < 0) break;
                const e = list[bi];
                const r0 = coverageRadius(this.p, 0) - this.px;
                const t = this.placeNear(k, e.patch, e.i, 'P4') ?? this.placeNear(k, e.patch, e.i, 'P4', r0, 24);
                if (t) {
                    apply(t);
                    this.reseed(t);
                    if (covered[bi]) continue;
                }
                for (let i = 0; i < list.length; i++) {
                    if (Math.hypot(xy[i][0] - xy[bi][0], xy[i][1] - xy[bi][1]) <= 1.0) refused[i] = 1;
                }
                this.recordUnsat(`d:${body}`, {
                    rule: 'd', layer: k, z: zk, x: xy[bi][0], y: xy[bi][1],
                    text: `Layer ${k}: an underside no column can reach stays uncovered`,
                }, body);
            }
        }
    }

    // ── Even spread ──────────────────────────────────────────────────────

    /** Spots where no column could reach a spread tip: retried 1 mm further on, not in every layer. */
    private spreadRefused: Array<[number, number, number]> = [];
    private plateDistance: Float32Array | null = null;

    /**
     * DEFINITIONS.md (i). Bottom to top: an underside pixel farther than `spreadReach` (3D)
     * from every tip its body already stands on, and from the plate when the part sits on
     * it, gets a tip; the pixel farthest past its reach first.
     */
    private spreadWalk(): void {
        const s = this.stack, p = this.p;
        const maxAngle = Math.min(p.spreadAngleDeg, p.maxCandidateAngleDeg);
        const maxReach = spreadReach(p, maxAngle);
        if (s.onPlate && !this.plateDistance) this.plateDistance = distanceToLayer(s, 0);
        for (let k = s.onPlate ? 1 : 0; k < s.layerCount; k++) {
            if (this.onProgress && k % 50 === 0) this.onProgress('Peel supports: even spread', k, s.layerCount);
            const sl = this.surf.layers[k];
            const zk = layerMidZ(s, k);
            const plateNear = this.plateDistance !== null && zk - s.zBaseMm <= maxReach;
            const byBody = new Map<number, number[]>();
            for (let i = 0; i < sl.pix.length; i++) {
                if (sl.angle[i] >= maxAngle) continue;
                const r = (sl.pix[i] / this.W) | 0;
                const region = regionAtPixel(this.g, k, sl.pix[i] - r * this.W, r);
                // Solid right below: a face inside the part (overlapping shells), not an underside.
                if (region < 0 || regionAtPixel(this.g, k - 1, sl.pix[i] - r * this.W, r) >= 0) continue;
                if (plateNear && Math.hypot(this.plateDistance![sl.pix[i]], sl.z[i] - s.zBaseMm) <= spreadReach(p, sl.angle[i])) continue;
                const body = bodyAt(this.g, region, k);
                const list = byBody.get(body);
                if (list) list.push(i); else byBody.set(body, [i]);
            }
            for (const [body, items] of byBody) this.spreadBody(k, body, items, zk, maxReach);
        }
    }

    private spreadBody(k: number, body: number, items: number[], zk: number, maxReach: number): void {
        const sl = this.surf.layers[k];
        const near = this.tips.filter((t) => t.layer >= 0 && t.layer <= k && zk - t.z <= maxReach + 0.1 && bodyAt(this.g, t.region, k) === body);
        // Uncovered pixels with how far past their reach they are (ratio > 1).
        const open: Array<{ i: number; x: number; y: number; z: number; reach: number; ratio: number }> = [];
        for (const i of items) {
            const [x, y] = this.pixXY(sl.pix[i]);
            const z = sl.z[i], reach = spreadReach(this.p, sl.angle[i]);
            let d2 = Infinity;
            for (const t of near) {
                d2 = Math.min(d2, (t.x - x) ** 2 + (t.y - y) ** 2 + (t.z - z) ** 2);
                if (d2 <= reach * reach) break;
            }
            if (d2 <= reach * reach) continue;
            if (this.spreadRefused.some(([a, b, c]) => (a - x) ** 2 + (b - y) ** 2 + (c - z) ** 2 < 1)) continue;
            open.push({ i, x, y, z, reach, ratio: Math.sqrt(d2) / reach });
        }
        while (open.length > 0) {
            let b = 0;
            for (let j = 1; j < open.length; j++) if (open[j].ratio > open[b].ratio + 1e-9) b = j;
            const at = open[b];
            const t = this.placeSpread(k, at, items);
            if (!t) {
                this.spreadRefused.push([at.x, at.y, at.z]);
                for (let j = open.length - 1; j >= 0; j--) {
                    if ((open[j].x - at.x) ** 2 + (open[j].y - at.y) ** 2 + (open[j].z - at.z) ** 2 < 1) open.splice(j, 1);
                }
                continue;
            }
            for (let j = open.length - 1; j >= 0; j--) {
                const o = open[j];
                const d = Math.sqrt((o.x - t.x) ** 2 + (o.y - t.y) ** 2 + (o.z - t.z) ** 2);
                if (d <= o.reach) open.splice(j, 1);
                else o.ratio = Math.min(o.ratio, d / o.reach);
            }
        }
    }

    /** A tip at the spot, or at the nearest underside pixel of this layer that still covers it. */
    private placeSpread(k: number, at: { x: number; y: number; z: number; reach: number }, items: number[]): PlanTip | null {
        const sl = this.surf.layers[k];
        const lim = Math.min(0.6 * at.reach, 2.5);
        const spots: Array<{ i: number; x: number; y: number; d2: number }> = [];
        for (const i of items) {
            const [x, y] = this.pixXY(sl.pix[i]);
            const d2 = (x - at.x) ** 2 + (y - at.y) ** 2 + (sl.z[i] - at.z) ** 2;
            if (d2 <= lim * lim) spots.push({ i, x, y, d2 });
        }
        spots.sort((a, b) => a.d2 - b.d2 || a.i - b.i);
        // Whole contact on the surface first, then any spot.
        let tries = 0;
        for (const whole of [true, false]) {
            for (const e of spots) {
                if (tries >= 16) return null;
                const z = sl.z[e.i];
                if (this.contactFits(k, sl.pix[e.i], sl.angle[e.i]) !== whole || !this.spotFree(e.x, e.y, z)) continue;
                tries++;
                const n = this.surf.normals, t3 = sl.tri[e.i] * 3;
                const t = this.tryPlace(e.x, e.y, z, [n[t3], n[t3 + 1], n[t3 + 2]], k, 'spread');
                if (t) return t;
            }
        }
        return null;
    }

    /** Does a tip's contact lie wholly on this slope? Tested in the layer where the slope has grown past it. */
    private contactFits(k: number, pix: number, angleDeg: number): boolean {
        const grow = Math.ceil(((this.dRun / 2 + 0.1) * Math.tan((angleDeg * Math.PI) / 180)) / this.h);
        const kk = Math.min(this.stack.layerCount - 1, k + grow);
        const r = (pix / this.W) | 0, c = pix - r * this.W;
        const o = this.insetOffsets;
        for (let i = 0; i < o.length; i += 2) if (regionAtPixel(this.g, kk, c + o[i + 1], r + o[i]) < 0) return false;
        return true;
    }

    // ── Candidate pool for the force passes ──────────────────────────────

    private collectCandidates(k: number): void {
        const sl = this.surf.layers[k];
        const cell = 0.5;
        for (let i = 0; i < sl.pix.length; i++) {
            const q = sl.pix[i];
            if (!this.solidCur[q]) continue;
            const [x, y] = this.pixXY(q);
            const z = sl.z[i];
            const key = `${Math.floor(x / cell)},${Math.floor(y / cell)}`;
            const list = this.candCells.get(key) ?? [];
            const inset = this.insetOK(q);
            let replaced = false, skip = false;
            for (const ci of list) {
                const c = this.candidates[ci];
                if (Math.abs(c.z - z) >= 1.0) continue;
                if (!c.inset && inset && c.layer === k) {
                    const rq = (q / this.W) | 0;
                    const region = regionAtPixel(this.g, k, q - rq * this.W, rq);
                    if (region >= 0) {
                        const n = this.normalOf(k, q);
                        Object.assign(c, { pix: q, x, y, z, nx: n[0], ny: n[1], nz: n[2], inset, region });
                        replaced = true;
                    }
                }
                skip = true;
                break;
            }
            if (skip || replaced) continue;
            const r = (q / this.W) | 0;
            const region = regionAtPixel(this.g, k, q - r * this.W, r);
            if (region < 0) continue;
            const n = this.normalOf(k, q);
            list.push(this.candidates.length);
            this.candCells.set(key, list);
            this.candidates.push({ layer: k, pix: q, x, y, z, nx: n[0], ny: n[1], nz: n[2], region, inset, blocked: false });
        }
    }

    // ── Force walk (P5–P7) ───────────────────────────────────────────────

    private forceWalk(): void {
        const s = this.stack;
        // Plate hulls, once.
        for (let id = this.g.layerFirstRegion[0]; id < this.g.layerFirstRegion[1]; id++) {
            if (this.g.regions[id].plate) this.plateHull.set(id, this.regionHull(0, id));
        }
        for (let round = 0; round < this.p.maxRounds; round++) {
            this.stats.rounds = round + 1;
            let added = 0;
            for (let k = 0; k < s.layerCount; k++) {
                if (this.onProgress && k % 50 === 0) this.onProgress(`Peel supports: forces (round ${round + 1})`, k, s.layerCount);
                const bodies: number[] = [];
                const regionsOf = new Map<number, number[]>();
                for (let id = this.g.layerFirstRegion[k]; id < this.g.layerFirstRegion[k + 1]; id++) {
                    const b = bodyAt(this.g, id, k);
                    if (!regionsOf.has(b)) { regionsOf.set(b, []); bodies.push(b); }
                    regionsOf.get(b)!.push(id);
                }
                for (const body of bodies) added += this.checkBody(k, body, regionsOf.get(body)!);
            }
            if (added === 0) break;
        }
    }

    private regionHull(k: number, id: number): Array<[number, number]> {
        const s = this.stack;
        const runs = s.runs[k], rr = this.g.runRegion[k];
        const pts: Array<[number, number]> = [];
        for (let j = 0; j < rr.length; j++) {
            if (rr[j] !== id) continue;
            const y = pixelCenterY(s, runs[j * 3]);
            pts.push([pixelCenterX(s, runs[j * 3 + 1]), y], [pixelCenterX(s, runs[j * 3 + 2] - 1), y]);
        }
        pts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
        if (pts.length <= 2) return pts;
        const cross = (o: [number, number], a: [number, number], b: [number, number]) =>
            (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
        const lower: Array<[number, number]> = [];
        for (const p of pts) {
            while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
            lower.push(p);
        }
        const upper: Array<[number, number]> = [];
        for (let i = pts.length - 1; i >= 0; i--) {
            const p = pts[i];
            while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
            upper.push(p);
        }
        return lower.slice(0, -1).concat(upper.slice(0, -1));
    }

    private bodyTips(k: number, body: number): PlanTip[] {
        return this.tips.filter((t) => t.grounded && t.layer >= 0 && t.layer <= k && bodyAt(this.g, t.region, k) === body);
    }

    private load(k: number, regionIds: number[]): { F: number; x: number; y: number; area: number } {
        const px2 = this.px * this.px;
        const vf = this.p.suctionVoidFactor;
        let n = 0, sx = 0, sy = 0, w = 0;
        for (const id of regionIds) {
            const r = this.g.regions[id];
            n += r.n; sx += r.sx; sy += r.sy; w += r.n;
            for (const hid of this.holesByRegion.get(id) ?? []) {
                const hole = this.g.holes[hid];
                n += vf * hole.n; sx += vf * hole.sx; sy += vf * hole.sy; w += vf * hole.n;
            }
        }
        const area = n * px2;
        return { F: this.sf * this.pressure * area, x: w > 0 ? sx / w : 0, y: w > 0 ? sy / w : 0, area };
    }

    private plateRegions(k: number, body: number): number[] {
        if (!this.stack.onPlate) return [];
        const out: number[] = [];
        for (const id of this.plateHull.keys()) if (bodyAt(this.g, id, k) === body) out.push(id);
        return out;
    }

    private anchorSums(tips: PlanTip[], plates: number[]): AnchorSums {
        const s = emptySums();
        for (const t of tips) {
            const a = contactArea(t.d);
            addAnchor(s, a, t.x, t.y, tipInertia(a));
        }
        const a = this.px * this.px;
        for (const id of plates) {
            const r = this.g.regions[id];
            s.A += r.n * a; s.Sx += r.sx * a; s.Sy += r.sy * a;
            s.Sxx += r.sxx * a; s.Syy += r.syy * a; s.Sxy += r.sxy * a; s.J += r.n * pixelInertia(a);
        }
        return s;
    }

    /** Max utilisation over a body's anchors for a stress field. */
    private maxU(f: StressField, tips: PlanTip[], plates: number[], extra?: { x: number; y: number; d: number }): { u: number; tip: number } {
        let u = 0, worst = -1;
        tips.forEach((t, i) => {
            const v = tipPeakStress(f, t.x, t.y, t.d) / tipStrength(this.p, t.d);
            if (v > u) { u = v; worst = i; }
        });
        if (extra) {
            const v = tipPeakStress(f, extra.x, extra.y, extra.d) / tipStrength(this.p, extra.d);
            if (v > u) { u = v; worst = tips.length; }
        }
        for (const id of plates) {
            for (const [x, y] of this.plateHull.get(id)!) {
                const v = stressAt(f, x, y) / this.green;
                if (v > u) { u = v; worst = -2; }
            }
        }
        return { u, tip: worst };
    }

    private checkBody(k: number, body: number, regionIds: number[]): number {
        const ld = this.load(k, regionIds);
        if (ld.F <= 0) return 0;
        const z = layerMidZ(this.stack, k);
        const plates = this.plateRegions(k, body);
        const plateArea = plates.reduce((n, id) => n + this.g.regions[id].n, 0) * this.px * this.px;
        let added = 0;
        const cap = (tips: PlanTip[]) => tips.reduce((n, t) => n + tipCapacity(this.p, t.d), 0) + this.green * plateArea;

        // P5 capacity.
        for (let guard = 0; guard < 2000; guard++) {
            const tips = this.bodyTips(k, body);
            const short = ld.F - cap(tips);
            if (short <= 1e-12) break;
            if (this.addForBody(k, body, ld, 'P5')) { added++; continue; }
            if (this.upgradeOne(tips, ld, null)) continue;
            this.recordUnsat(`e:${body}`, {
                rule: 'e', layer: k, z, x: ld.x, y: ld.y, shortfallN: short,
                text: `Layer ${k} (z ${z.toFixed(2)} mm): the tips cannot hold the pull — short by ${short < 0.1 ? short.toFixed(3) : short.toFixed(2)} N; reorient the part`,
            }, body);
            break;
        }

        // P6 balance.
        for (let guard = 0; guard < 2000; guard++) {
            const tips = this.bodyTips(k, body);
            const sums = this.anchorSums(tips, plates);
            const f = stressField(sums, ld.F, ld.x, ld.y);
            if (!f) {
                // Nothing holds this body at all.
                if (this.addForBody(k, body, ld, 'P6')) { added++; continue; }
                this.recordUnsat(`f:${body}`, {
                    rule: 'f', layer: k, z, x: ld.x, y: ld.y,
                    text: `Layer ${k} (z ${z.toFixed(2)} mm): nothing can hold this part and no tip can be added under it; reorient the part`,
                }, body);
                break;
            }
            const { u, tip } = this.maxU(f, tips, plates);
            if (u <= 1 + 1e-9) break;
            if (this.addBalance(k, body, ld, tips, plates, sums, u)) { added++; continue; }
            if (this.upgradeOne(tips, ld, tip >= 0 ? tips[tip] : null)) continue;
            this.recordUnsat(`f:${body}`, {
                rule: 'f', layer: k, z, x: ld.x, y: ld.y,
                text: `Layer ${k} (z ${z.toFixed(2)} mm): the pull is lopsided and no tip can be added under it; reorient the part`,
            }, body);
            break;
        }

        // P7 necks.
        for (let guard = 0; guard < 2000; guard++) {
            const neck = this.neck(k, body, regionIds, ld.F);
            if (!neck) break;
            if (this.addForBody(k, body, ld, 'P7', neck)) { added++; continue; }
            if (this.upgradeOne(this.bodyTips(k, body).filter((t) => t.layer > neck.cut && neck.anc.has(t.region)), ld, null)) continue;
            this.recordUnsat(`g:${body}`, {
                rule: 'g', layer: k, z, x: ld.x, y: ld.y, shortfallN: neck.short,
                text: `Layer ${k} (z ${z.toFixed(2)} mm): a thin neck at layer ${neck.cut} cannot carry the pull — short by ${neck.short < 0.1 ? neck.short.toFixed(3) : neck.short.toFixed(2)} N; reorient the part`,
            });
            break;
        }
        return added;
    }

    /** DEFINITIONS.md (g): the weakest cut below layer k, when it is short. */
    private neck(k: number, body: number, regionIds: number[], F: number): { cut: number; short: number; anc: Set<number> } | null {
        const anc = new Set<number>(regionIds);
        const perLayer = new Map<number, number>();
        const queue = [...regionIds];
        let low = k;
        for (let i = 0; i < queue.length; i++) {
            const r = this.g.regions[queue[i]];
            for (const p of r.parents) {
                if (anc.has(p)) continue;
                anc.add(p);
                queue.push(p);
                const pr = this.g.regions[p];
                perLayer.set(pr.layer, (perLayer.get(pr.layer) ?? 0) + pr.n);
                if (pr.layer < low) low = pr.layer;
            }
        }
        if (low >= k - 1) return null;
        const px2 = this.px * this.px;
        const A = (j: number) => (j === k ? regionIds.reduce((n, id) => n + this.g.regions[id].n, 0) : perLayer.get(j) ?? 0) * px2;
        // Capacity of grounded tips above each cut: tips on ancestor or layer-k regions, by layer.
        const tipCapByLayer = new Map<number, number>();
        for (const t of this.tips) {
            if (!t.grounded || t.layer < 0 || !anc.has(t.region)) continue;
            tipCapByLayer.set(t.layer, (tipCapByLayer.get(t.layer) ?? 0) + tipCapacity(this.p, t.d));
        }
        const above = new Float64Array(k + 2);
        for (let j = k; j >= 0; j--) above[j] = above[j + 1] + (tipCapByLayer.get(j + 1) ?? 0);
        let worst: { cut: number; short: number } | null = null;
        for (let j = low + 1; j <= k - 1; j++) {
            const a = A(j);
            if (a > A(j - 1) || a > A(j + 1)) continue;
            const capacity = this.green * a + above[j];
            const short = F - capacity;
            if (short > 1e-12 && (!worst || short > worst.short)) worst = { cut: j, short };
        }
        return worst ? { ...worst, anc } : null;
    }

    /** P5 / P7: newest down-facing area first (1 mm bands), spread by farthest-point sampling. */
    private addForBody(k: number, body: number, ld: { x: number; y: number }, source: PassId, neck?: { cut: number; anc: Set<number> }): boolean {
        const bodyTips = this.tips.filter((t) => t.layer >= 0 && t.layer <= k && bodyAt(this.g, t.region, k) === body);
        let pool = this.pool(k, body, neck);
        const band = (ci: number) => Math.floor(((k - this.candidates[ci].layer) * this.h) / 1.0 + 1e-9);
        while (pool.length > 0) {
            let minBand = Infinity;
            for (const ci of pool) minBand = Math.min(minBand, band(ci));
            let best = -1, bestD = -Infinity;
            for (const ci of pool) {
                if (band(ci) !== minBand) continue;
                const c = this.candidates[ci];
                let dmin = Infinity;
                for (const t of bodyTips) {
                    const d = (t.x - c.x) ** 2 + (t.y - c.y) ** 2 + (t.z - c.z) ** 2;
                    if (d < dmin) dmin = d;
                }
                // No tip yet: start nearest the load.
                const score = dmin === Infinity ? -((c.x - ld.x) ** 2 + (c.y - ld.y) ** 2) : dmin;
                if (score > bestD) { bestD = score; best = ci; }
            }
            if (best < 0) break;
            if (this.placeCandidate(best, source)) return true;
            pool = pool.filter((ci) => ci !== best);
        }
        return false;
    }

    /** Free candidates of `body` at layer ≤ k (above the neck cut when given). */
    private pool(k: number, body: number, neck?: { cut: number; anc: Set<number> }): number[] {
        const out: number[] = [];
        for (let i = 0; i < this.candidates.length; i++) {
            const c = this.candidates[i];
            if (c.blocked || c.layer > k) continue;
            if (neck && (c.layer <= neck.cut || !neck.anc.has(c.region))) continue;
            if (bodyAt(this.g, c.region, k) !== body) continue;
            if (!this.spotFree(c.x, c.y, c.z)) continue;
            out.push(i);
        }
        // Inset candidates first when any exist.
        const inset = out.filter((i) => this.candidates[i].inset);
        return inset.length > 0 ? inset : out;
    }

    private placeCandidate(ci: number, source: PassId): PlanTip | null {
        const c = this.candidates[ci];
        const t = this.tryPlace(c.x, c.y, c.z, [c.nx, c.ny, c.nz], c.layer, source);
        if (!t) c.blocked = true;
        return t;
    }

    /**
     * P6: among the candidates that take load off the tips already there (their peak utilisation
     * drops), the one that brings the anchors' centre closest to where the pull acts. Ranking by
     * "lowest peak utilisation including the new tip" instead drifts to one side: a tip placed where
     * the pull is worst carries the most itself, so that rule picks one beside it, which moves the
     * anchors' centre further sideways, and the next pick lands on the same side again.
     *
     * Among spots nearly as good (`OPEN_SPOT_GAIN` of the best one's shift), one with open surface
     * around it wins, so the extra tips even the part out instead of piling up where the pull is.
     * Only nearly as good: a worse spot taken for its room uses up the few that can balance the part.
     */
    /** Distance (mm, 3D) from a candidate to the nearest tip of any body. */
    private roomAt(c: Candidate): number {
        let d2 = Infinity;
        for (const t of this.tips) d2 = Math.min(d2, (t.x - c.x) ** 2 + (t.y - c.y) ** 2 + (t.z - c.z) ** 2);
        return Math.sqrt(d2);
    }

    private addBalance(k: number, body: number, ld: { F: number; x: number; y: number }, tips: PlanTip[], plates: number[], sums: AnchorSums, uNow: number): boolean {
        const pool = this.pool(k, body);
        if (pool.length === 0) return false;
        const f0 = stressField(sums, ld.F, ld.x, ld.y)!;
        const gl = Math.hypot(f0.beta, f0.gamma) || 1;
        const gx = f0.beta / gl, gy = f0.gamma / gl;
        const openMm = 0.5 * this.p.spreadRadiusMm[this.p.holdLevel];
        const room = new Map(pool.map((ci) => [ci, Math.min(openMm, this.roomAt(this.candidates[ci]))]));
        const byProj = [...pool].sort((a, b) => {
            const ca = this.candidates[a], cb = this.candidates[b];
            return ((cb.x - f0.cx) * gx + (cb.y - f0.cy) * gy) - ((ca.x - f0.cx) * gx + (ca.y - f0.cy) * gy) || a - b;
        });
        const byLoad = [...pool].sort((a, b) => {
            const ca = this.candidates[a], cb = this.candidates[b];
            return ((ca.x - ld.x) ** 2 + (ca.y - ld.y) ** 2) - ((cb.x - ld.x) ** 2 + (cb.y - ld.y) ** 2) || a - b;
        });
        const isOpen = (ci: number) => room.get(ci)! >= openMm;
        const shortlist = [...new Set([
            ...byProj.slice(0, 200), ...byLoad.slice(0, 100),
            ...byProj.filter(isOpen).slice(0, 100), ...byLoad.filter(isOpen).slice(0, 50),
        ])];
        const a = contactArea(this.dRun);
        const scored: { ci: number; offset: number; room: number }[] = [];
        for (const ci of shortlist) {
            const c = this.candidates[ci];
            const s2: AnchorSums = { ...sums };
            addAnchor(s2, a, c.x, c.y, tipInertia(a));
            const f = stressField(s2, ld.F, ld.x, ld.y)!;
            if (this.maxU(f, tips, plates).u >= uNow - 1e-6) continue;
            scored.push({ ci, offset: Math.hypot(ld.x - f.cx, ld.y - f.cy), room: room.get(ci)! });
        }
        scored.sort((p, q) => p.offset - q.offset || p.ci - q.ci);
        const now = Math.hypot(ld.x - f0.cx, ld.y - f0.cy);
        while (scored.length > 0) {
            const reach = now - OPEN_SPOT_GAIN * (now - scored[0].offset);
            let pick = 0;
            for (let i = 1; i < scored.length && scored[i].offset <= reach; i++) {
                if (scored[i].room > scored[pick].room + 1e-6) pick = i;
            }
            if (this.placeCandidate(scored[pick].ci, 'P6')) return true;
            scored.splice(pick, 1);
        }
        return false;
    }

    /** The next style up whose built tip is larger than `d` (fine → standard → thick), or null. */
    private nextStyleUp(d: number): SupportStyle | null {
        for (const s of SUPPORT_STYLES) if (styleContactMm(s) > d + STYLE_MATCH_TOLERANCE_MM) return s;
        return null;
    }

    /** Step a tip up one style: the given one, else the auto tip nearest the load. Nothing above thick. */
    private upgradeOne(tips: PlanTip[], ld: { x: number; y: number }, prefer: PlanTip | null): boolean {
        if (!this.placer.upgrade) return false;
        const open = tips.filter((t) => t.source !== 'existing' && this.nextStyleUp(t.d) !== null && !this.noUpgrade.has(t));
        if (open.length === 0) return false;
        const target = prefer && open.includes(prefer) ? prefer
            : open.reduce((b, t) => ((t.x - ld.x) ** 2 + (t.y - ld.y) ** 2 < (b.x - ld.x) ** 2 + (b.y - ld.y) ** 2 ? t : b));
        const style = this.nextStyleUp(target.d)!;
        const d = this.placer.upgrade(target, style, styleContactMm(style));
        if (d === null || d <= target.d) {
            this.noUpgrade.add(target);
            return this.upgradeOne(tips, ld, null);
        }
        target.d = d;
        target.style = style;
        this.stats.upgrades++;
        return true;
    }
}
