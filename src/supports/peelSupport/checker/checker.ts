/**
 * Independent support checker (DEFINITIONS.md "Rules (checker letters)", "Checker output").
 *
 * Re-tests every layer of a finished result — the model's layer stack plus the support
 * tips — and reports rule violations and safety margins. Written apart from the planner
 * on purpose: it imports only the layer stack, the parameters and the test fixtures.
 *
 * One sweep from layer 0 up. Regions, parents and holes are built from pixel runs; dense
 * grids exist only for the current and previous layer, and per-pixel work is limited to
 * solid pixels (overhang depth) and fresh pixels (patches, coverage).
 */
import { colOfX, layerMidZ, layerOfZ, rowOfY, type LayerStack } from '../layerStack';
import {
    coverageRadius, peelPressure, SPECK_ISLAND_MAX_MM2, STYLE_MATCH_TOLERANCE_MM, STYLE_SPECS, SUPPORT_STYLES, type PeelSupportParams,
} from '../params';
import { balance, type BalancePlate } from './balance';
import { MinHeap } from './heap';
import { buildLayerGaps, type LayerGaps } from './holes';
import { downFacingRecords, meshMinima } from './mesh';
import { computePlateContact, type PlateContact } from './plate';
import { nextLayerJoins } from './specks';

export { computePlateContact, type PlateContact } from './plate';

export interface CheckerTip { id: string; x: number; y: number; z: number; contactDiameterMm: number; grounded: boolean }
export interface CheckerUnsatisfiable { layer: number; z: number; rule: string; shortfallN?: number; text: string }
/** One solid length of a support as it is built: a straight round bar, radius ra at A to rb at B. */
export interface CheckerStem {
    entityId: string; ax: number; ay: number; az: number; ra: number; bx: number; by: number; bz: number; rb: number;
    /** Where this support is meant to touch the part. */
    contacts: Array<{ x: number; y: number; z: number }>;
}
export interface CheckerInput {
    positions: Float32Array; stack: LayerStack; tips: CheckerTip[]; params: PeelSupportParams; unsatisfiable?: CheckerUnsatisfiable[];
    /** Support stems, for rule (j) (omitted: not checked). */
    stems?: CheckerStem[];
    /** Supports + raft as world triangles, as the slicer gets them (omitted: plate contact counts the part only). */
    supportSoup?: Float32Array | null;
}
/** (h), suction cups, is a report of its own (`suctionCups`). */
export type CheckerRule = 'a' | 'b' | 'c' | 'd' | 'e' | 'f' | 'g' | 'i' | 'j';
export interface CheckerViolation { rule: CheckerRule; layerFrom: number; layerTo: number; layer: number; z: number; x: number; y: number; body: number; value?: number; pixels?: number; text: string }
export interface CheckerMargin { value: number; layer: number; z: number }
export interface CheckerLayerRow { layer: number; z: number; forceN: number; capacityMargin: number; balanceMargin: number; neckMargin: number }
/** A speck (an island too small to matter that joins the part in the next layer) or a sub-pixel low point that does. */
export interface CheckerSpeck { layer: number; z: number; x: number; y: number; areaMm2: number; text: string }
export interface SuctionCup { firstLayer: number; lastLayer: number; zFrom: number; zTo: number; maxAreaMm2: number; x: number; y: number; text: string }
export interface CheckerReport {
    ok: boolean;
    /** Hold level and safety factor the pull was checked at. */
    holdLevel: string;
    safetyFactor: number;
    violations: CheckerViolation[];
    /** Rule (i): stretches farther from a tip than the hold level's even spread. A warning: does not clear `ok`. */
    uneven: CheckerViolation[];
    counts: Record<CheckerRule, number>;
    minCapacityMargin: CheckerMargin | null;
    minBalanceMargin: CheckerMargin | null;
    minNeckMargin: CheckerMargin | null;
    perLayer: CheckerLayerRow[];
    suctionCups: SuctionCup[];
    /** Untipped specks: a note, does not affect `ok`, `violations` or `counts`. */
    specks: CheckerSpeck[];
    peakForceN: number;
    peakForceLayer: number;
    /** Plate contact total (= plateContact.totalMm2). */
    plateContactAreaMm2: number;
    plateContact: PlateContact;
    tipCount: number;
    groundedTipCount: number;
    unattachedTips: string[];
    unsatisfiable: CheckerUnsatisfiable[];
}

const RULES: CheckerRule[] = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'i', 'j'];
/** Rule (i): stretches smaller than this in all are not listed (mm²); not the island speck limit SPECK_ISLAND_MAX_MM2. */
const SPREAD_SPECK_MM2 = 0.2;
/** Rule (j): a support may touch the part this close to its own contact (mm). */
const CONTACT_ZONE_MM = 0.6;
/** Grid margin around every dense array, so 5×5 neighbourhoods never leave it. */
const PAD = 2;
/** D of a solid pixel no seed reaches (+∞); non-solid pixels hold Infinity. */
const UNREACH = 1e30;
const UNREACH_TEST = 1e29;

/** Triple index of the run of layer `runs` covering (col, row), or -1. */
function findRun(runs: Int32Array, col: number, row: number): number {
    let lo = 0, hi = runs.length / 3;
    while (lo < hi) {
        const m = (lo + hi) >> 1;
        const r = runs[m * 3];
        if (r < row || (r === row && runs[m * 3 + 1] <= col)) lo = m + 1; else hi = m;
    }
    const i = lo - 1;
    return i >= 0 && runs[i * 3] === row && col < runs[i * 3 + 2] ? i : -1;
}

/** Triple-index offsets per row: row r's runs are out[r]..out[r + 1] - 1. */
function rowIndex(runs: Int32Array, height: number): Int32Array {
    const out = new Int32Array(height + 1);
    const n = runs.length / 3;
    for (let i = 0; i < n; i++) out[runs[i * 3] + 1]++;
    for (let r = 0; r < height; r++) out[r + 1] += out[r];
    return out;
}

const fixed = (v: number, digits: number) => {
    const t = v.toFixed(digits);
    return Number(t) === 0 ? (0).toFixed(digits) : t;
};
const f1 = (v: number) => (Number.isFinite(v) ? fixed(v, 1) : 'unlimited');
const f2 = (v: number) => (Number.isFinite(v) ? fixed(v, 2) : 'unlimited');

interface TipState {
    tip: CheckerTip;
    /** Attach layer, -1 when unattached. */
    layer: number;
    col: number;
    row: number;
    region: number;
    /** Padded indices of the tip pixels inside the grid. */
    pixels: number[];
    cap: number;
    /** Strength limit (N/mm² of contact) for the balance rule. */
    limit: number;
}

interface LayerFail { layer: number; value: number; x: number; y: number; body: number; pixels: number; text: string }
interface OpenRun { from: number; to: number; root: number; pixels: number; worst: LayerFail }

/** Higher value is worse for distances (b–d, i), lower for margins (e–g). */
const higherIsWorse = (rule: CheckerRule) => rule === 'b' || rule === 'c' || rule === 'd' || rule === 'i';

/**
 * Overview §1, recomputed here on purpose (no planner code): capacity (N) of a tip of
 * built contact diameter d = peel_pressure_ref × hold_area(d); hold_area(d) = the matching
 * style's support strength when d is within 0.02 mm of its built diameter, else the
 * nearest style's scaled by (d / d_style)².
 */
export function checkerTipCapacity(p: PeelSupportParams, d: number): number {
    let nearest = SUPPORT_STYLES[0];
    for (const s of SUPPORT_STYLES) {
        const ds = STYLE_SPECS[s].builtContactMm;
        if (Math.abs(d - ds) <= STYLE_MATCH_TOLERANCE_MM + 1e-9) return p.peelPressureRefNPerMm2 * p.tipHoldAreaMm2[s];
        if (Math.abs(d - ds) < Math.abs(d - STYLE_SPECS[nearest].builtContactMm) - 1e-12) nearest = s;
    }
    const r = d / STYLE_SPECS[nearest].builtContactMm;
    return p.peelPressureRefNPerMm2 * p.tipHoldAreaMm2[nearest] * r * r;
}

/** Strength limit (N/mm² of contact) of a tip of built diameter d: capacity / contact area. */
export function checkerTipStrength(p: PeelSupportParams, d: number): number {
    return checkerTipCapacity(p, d) / (Math.PI * (d / 2) * (d / 2));
}

function addFail(map: Map<number, LayerFail>, rule: CheckerRule, root: number, f: LayerFail): void {
    const old = map.get(root);
    if (!old) { map.set(root, f); return; }
    const pixels = old.pixels + f.pixels;
    const worse = higherIsWorse(rule) ? f.value > old.value : f.value < old.value;
    const keep = worse ? f : old;
    map.set(root, { ...keep, pixels });
}

export function runChecker(input: CheckerInput): CheckerReport {
    const s = input.stack;
    const p = input.params;
    const px = s.pxMm, h = s.layerHeightMm, W = s.width, H = s.height, L = s.layerCount;
    const ox = s.originXMm, oy = s.originYMaxMm;
    const S = W + 2 * PAD;
    const N = S * (H + 2 * PAD);
    const pa = px * px;
    const pp = peelPressure(p);
    const sf = p.safetyFactors[p.holdLevel];
    const green = p.partGreenStrengthNPerMm2;
    const fv = p.suctionVoidFactor;
    const zmid = (k: number) => layerMidZ(s, k);
    const tag = (k: number) => `Layer ${k} (z ${zmid(k).toFixed(2)} mm)`;
    const idxOf = (col: number, row: number) => (row + PAD) * S + col + PAD;
    const xOfIdx = (i: number) => ox + ((i % S) - PAD + 0.5) * px;
    const yOfIdx = (i: number) => oy - (Math.floor(i / S) - PAD + 0.5) * px;
    const SQ2 = Math.SQRT2 * px;
    const NB = [-1, 1, -S, S, -S - 1, -S + 1, S - 1, S + 1];
    const NBC = [px, px, px, px, SQ2, SQ2, SQ2, SQ2];

    const violations: CheckerViolation[] = [];
    /** Rule (i): the farthest an underside of angle α (deg from level) may be from a tip, mm in 3D. */
    const spreadOf = (alpha: number) => p.spreadRadiusMm[p.holdLevel] / Math.sqrt(Math.max(0.05, Math.cos((alpha * Math.PI) / 180)));
    const spreadMax = spreadOf(p.spreadAngleDeg);

    // ── Tips: attach layer, pixel and tip pixels ───────────────────────────
    const tips: TipState[] = [];
    const tipsByLayer: number[][] = Array.from({ length: L }, () => []);
    const attachSpan = Math.ceil(1.0 / h - 1e-9);
    for (const tip of input.tips) {
        const tc = colOfX(s, tip.x), tr = rowOfY(s, tip.y);
        const st: TipState = { tip, layer: -1, col: -1, row: -1, region: -1, pixels: [], cap: checkerTipCapacity(p, tip.contactDiameterMm), limit: checkerTipStrength(p, tip.contactDiameterMm) };
        const k0 = layerOfZ(s, tip.z);
        for (let k = k0; k <= Math.min(L - 1, k0 + attachSpan) && st.layer < 0; k++) {
            let best = Infinity;
            for (let r = tr - 1; r <= tr + 1; r++) {
                for (let c = tc - 1; c <= tc + 1; c++) {
                    if (r < 0 || r >= H || c < 0 || c >= W || findRun(s.runs[k], c, r) < 0) continue;
                    const d2 = (ox + (c + 0.5) * px - tip.x) ** 2 + (oy - (r + 0.5) * px - tip.y) ** 2;
                    if (d2 < best) { best = d2; st.layer = k; st.col = c; st.row = r; }
                }
            }
        }
        if (st.layer >= 0) {
            const R = tip.contactDiameterMm / 2 + px / 2;
            for (let r = rowOfY(s, tip.y + R); r <= rowOfY(s, tip.y - R); r++) {
                for (let c = colOfX(s, tip.x - R); c <= colOfX(s, tip.x + R); c++) {
                    if (r < 0 || r >= H || c < 0 || c >= W) continue;
                    const own = r === tr && c === tc;
                    if (own || (ox + (c + 0.5) * px - tip.x) ** 2 + (oy - (r + 0.5) * px - tip.y) ** 2 <= R * R) {
                        st.pixels.push(idxOf(c, r));
                    }
                }
            }
            tipsByLayer[st.layer].push(tips.length);
        }
        tips.push(st);
    }
    const tipsByZ = tips.map((_, i) => i).sort((a, b) => tips[a].tip.z - tips[b].tip.z || a - b);
    const specks: CheckerSpeck[] = [];

    // ── Rule (a), sub-pixel minima ─────────────────────────────────────────
    /** Per layer k + 1, which of its runs belong to a region with a parent. */
    const parentedNext = new Map<number, Uint8Array>();
    for (const v of meshMinima(input.positions)) {
        const k = layerOfZ(s, v.z);
        const c = colOfX(s, v.x), r = rowOfY(s, v.y);
        let solid = false;
        for (let rr = r - 1; rr <= r + 1 && !solid; rr++) {
            for (let cc = c - 1; cc <= c + 1 && !solid; cc++) solid = findRun(s.runs[k], cc, rr) >= 0;
        }
        if (solid) continue;
        const held = tips.some((t) => Math.hypot(t.tip.x - v.x, t.tip.y - v.y, t.tip.z - v.z) <= 0.3);
        if (minimumJoinsNext(k, c, r)) {
            if (!held) {
                specks.push({
                    layer: k, z: zmid(k), x: v.x, y: v.y, areaMm2: 0,
                    text: `${tag(k)}: low point at x ${f1(v.x)}, y ${f1(v.y)} is smaller than a pixel and joins the part in the next layer`,
                });
            }
            continue;
        }
        if (held) continue;
        violations.push({
            rule: 'a', layerFrom: k, layerTo: k, layer: k, z: zmid(k), x: v.x, y: v.y, body: -1,
            text: `${tag(k)}: low point at x ${f1(v.x)}, y ${f1(v.y)} (z ${f2(v.z)} mm) is too thin to print and has no tip within 0.3 mm`,
        });
    }

    // ── Down-facing surface ────────────────────────────────────────────────
    const surf = downFacingRecords(input.positions, s);
    const surfStamp = new Int32Array(W * H);
    const surfZ = new Float32Array(W * H);
    const surfA = new Float32Array(W * H);

    // ── Regions, bodies (union-find over regions; the smallest id is the root) ──
    const regLayer: number[] = [], regN: number[] = [], regSx: number[] = [], regSy: number[] = [];
    const regParents: number[][] = [], regIsland: boolean[] = [], regTipCap: number[] = [], regMark: number[] = [];
    const uf: number[] = [];
    const bodyTips: number[][] = [], bodyGrounded: number[][] = [], bodyPlates: BalancePlate[][] = [];
    const bodyCap: number[] = [], bodyPlateN: number[] = [];
    const find = (x: number): number => {
        while (uf[x] !== x) { uf[x] = uf[uf[x]]; x = uf[x]; }
        return x;
    };
    const union = (a: number, b: number): void => {
        const ra = find(a), rb = find(b);
        if (ra === rb) return;
        const root = Math.min(ra, rb), other = Math.max(ra, rb);
        uf[other] = root;
        for (const t of bodyTips[other]) bodyTips[root].push(t);
        for (const t of bodyGrounded[other]) bodyGrounded[root].push(t);
        for (const pl of bodyPlates[other]) bodyPlates[root].push(pl);
        bodyCap[root] += bodyCap[other];
        bodyPlateN[root] += bodyPlateN[other];
        bodyTips[other] = []; bodyGrounded[other] = []; bodyPlates[other] = [];
    };

    // ── Sealed holes and cups ──────────────────────────────────────────────
    const shLayer: number[] = [], shN: number[] = [], shSx: number[] = [], shSy: number[] = [], cupUf: number[] = [];
    const cupFind = (x: number): number => {
        while (cupUf[x] !== x) { cupUf[x] = cupUf[cupUf[x]]; x = cupUf[x]; }
        return x;
    };

    // ── Dense per-layer grids ──────────────────────────────────────────────
    let Dprev = new Float32Array(N).fill(Infinity);
    let Dcur = new Float32Array(N).fill(Infinity);
    /** Layers since the pixel's D was set (fresh or tip pixel: 0); D heals to 0 past nHeal. */
    let Aprev = new Int32Array(N);
    let Acur = new Int32Array(N);
    const nHeal = Math.ceil(1.0 / h - 1e-9);
    const fresh = new Uint8Array(N);
    const patchLab = new Int32Array(N).fill(-1);
    const local = new Int32Array(N);
    const stamp = new Int32Array(N);
    const stretchLab = new Int32Array(N);
    let stampId = 0;
    const colMin = new Float32Array(W + 3);
    const heap = new MinHeap();

    // ── Coverage grid of attached tips ─────────────────────────────────────
    const cell = Math.max(px, ...p.coverageCurve.map((c) => c[0]), coverageRadius(p, 0));
    const GW = Math.max(1, Math.ceil((W * px) / cell)), GH = Math.max(1, Math.ceil((H * px) / cell));
    const gridStart = new Int32Array(GW * GH + 1);
    let gridItems = new Int32Array(16);
    const active: number[] = [];
    const gxOf = (x: number) => Math.min(GW - 1, Math.max(0, Math.floor((x - ox) / cell)));
    const gyOf = (y: number) => Math.min(GH - 1, Math.max(0, Math.floor((oy - y) / cell)));

    // ── Violation runs (b)–(g) ─────────────────────────────────────────────
    const open = new Map<CheckerRule, OpenRun[]>();
    for (const r of RULES) open.set(r, []);
    const closeRun = (rule: CheckerRule, o: OpenRun): void => {
        const w = o.worst;
        const spanText = o.from < o.to ? ` (problem spans layers ${o.from}–${o.to})` : '';
        const v: CheckerViolation = {
            rule, layerFrom: o.from, layerTo: o.to, layer: w.layer, z: zmid(w.layer), x: w.x, y: w.y,
            body: w.body, value: w.value, text: w.text + spanText,
        };
        if (higherIsWorse(rule)) v.pixels = o.pixels;
        violations.push(v);
    };
    /** `gap` = layers without a failure a run may skip: a steep underside has no new pixel in some layers. */
    const advanceRuns = (rule: CheckerRule, fails: Map<number, LayerFail>, k = 0, gap = 0): void => {
        const next = new Map<number, OpenRun>();
        const worse = (a: LayerFail, b: LayerFail) => (higherIsWorse(rule) ? a.value > b.value : a.value < b.value);
        for (const o of open.get(rule)!) {
            const r = find(o.root);
            if (!fails.has(r) && (gap === 0 || k - o.to >= gap)) { closeRun(rule, o); continue; }
            const into = next.get(r);
            if (!into) { next.set(r, { ...o, root: r }); continue; }
            into.from = Math.min(into.from, o.from);
            into.to = Math.max(into.to, o.to);
            into.pixels += o.pixels;
            if (worse(o.worst, into.worst)) into.worst = o.worst;
        }
        for (const [root, f] of fails) {
            let run = next.get(root);
            if (!run) { run = { from: f.layer, to: f.layer, root, pixels: 0, worst: f }; next.set(root, run); }
            else if (worse(f, run.worst)) run.worst = f;
            run.to = f.layer;
            run.pixels += f.pixels;
        }
        open.set(rule, [...next.values()]);
    };

    // ── Rules (i) and (j) ──────────────────────────────────────────────────
    let plateRows: Int32Array | null = null;
    const stems = input.stems ?? [];
    const stemHits = new Map<string, { from: number; to: number; x: number; y: number }>();

    const perLayer: CheckerLayerRow[] = [];
    let minCap: CheckerMargin | null = null, minBal: CheckerMargin | null = null, minNeck: CheckerMargin | null = null;
    const lower = (m: CheckerMargin | null, value: number, k: number): CheckerMargin | null =>
        Number.isFinite(value) && (!m || value < m.value) ? { value, layer: k, z: zmid(k) } : m;
    let peakForce = 0, peakLayer = 0;

    let prevRuns: Int32Array = new Int32Array(0);
    let prevRows: Int32Array = new Int32Array(H + 1);
    let prevRegion: Int32Array = new Int32Array(0);
    let prevGaps: LayerGaps | null = null;
    let curRunRegion: Int32Array = new Int32Array(0);
    let neckStamp = 0;
    const tipRoot = new Int32Array(tips.length), tipR = new Float64Array(tips.length), tipCell = new Int32Array(tips.length);

    for (let k = 0; k < L; k++) {
        const runs = s.runs[k];
        const nRuns = runs.length / 3;
        const rows = rowIndex(runs, H);
        const z = zmid(k);

        // Regions: 8-connected runs.
        const ruf = new Int32Array(nRuns);
        for (let i = 0; i < nRuns; i++) ruf[i] = i;
        const rfind = (x: number): number => {
            while (ruf[x] !== x) { ruf[x] = ruf[ruf[x]]; x = ruf[x]; }
            return x;
        };
        for (let i = 0; i < nRuns; i++) {
            const r = runs[i * 3];
            if (r === 0) continue;
            for (let j = rows[r - 1]; j < rows[r]; j++) {
                if (runs[j * 3 + 1] > runs[i * 3 + 2]) break;
                if (runs[i * 3 + 1] <= runs[j * 3 + 2]) {
                    const a = rfind(i), b = rfind(j);
                    if (a !== b) ruf[Math.max(a, b)] = Math.min(a, b);
                }
            }
        }
        const regBase = regLayer.length;
        const runRegion = new Int32Array(nRuns);
        curRunRegion = runRegion;
        let regCount = 0;
        for (let i = 0; i < nRuns; i++) {
            const root = rfind(i);
            if (root === i) {
                runRegion[i] = regBase + regCount++;
                regLayer.push(k); regN.push(0); regSx.push(0); regSy.push(0); regParents.push([]);
                regIsland.push(false); regTipCap.push(0); regMark.push(0); uf.push(regBase + regCount - 1);
                bodyTips.push([]); bodyGrounded.push([]); bodyPlates.push([]); bodyCap.push(0); bodyPlateN.push(0);
            } else {
                runRegion[i] = runRegion[root];
            }
            const r = runs[i * 3], x0 = runs[i * 3 + 1], x1 = runs[i * 3 + 2];
            const n = x1 - x0;
            const g = runRegion[i];
            regN[g] += n;
            regSx[g] += n * ox + px * ((x0 + x1) * n / 2);
            regSy[g] += n * (oy - (r + 0.5) * px);
        }

        // Parents in layer k-1 (Chebyshev 1) and body merges.
        if (k > 0) {
            const seen = new Set<number>();
            const prevBase = prevRegion.length > 0 ? prevRegion[0] : 0;
            const span = regBase - prevBase;
            for (let i = 0; i < nRuns; i++) {
                const r = runs[i * 3], x0 = runs[i * 3 + 1], x1 = runs[i * 3 + 2];
                const g = runRegion[i];
                for (let pr = Math.max(0, r - 1); pr <= Math.min(H - 1, r + 1); pr++) {
                    for (let j = prevRows[pr]; j < prevRows[pr + 1]; j++) {
                        if (prevRuns[j * 3 + 1] > x1) break;
                        if (x0 > prevRuns[j * 3 + 2]) continue;
                        const q = prevRegion[j];
                        const key = (g - regBase) * span + (q - prevBase);
                        if (seen.has(key)) continue;
                        seen.add(key);
                        regParents[g].push(q);
                    }
                }
            }
        }
        const plateLayer = k === 0 && s.onPlate;
        for (let g = regBase; g < regBase + regCount; g++) {
            regIsland[g] = regParents[g].length === 0 && !plateLayer;
            for (const q of regParents[g]) union(g, q);
        }
        if (plateLayer) {
            for (let g = regBase; g < regBase + regCount; g++) {
                const pl: BalancePlate = { n: 0, sx: 0, sy: 0, sxx: 0, syy: 0, sxy: 0, runs: [] };
                for (let i = 0; i < nRuns; i++) {
                    if (runRegion[i] !== g) continue;
                    const r = runs[i * 3], x0 = runs[i * 3 + 1], x1 = runs[i * 3 + 2];
                    const y = oy - (r + 0.5) * px;
                    for (let c = x0; c < x1; c++) {
                        const x = ox + (c + 0.5) * px;
                        pl.n++; pl.sx += x; pl.sy += y; pl.sxx += x * x; pl.syy += y * y; pl.sxy += x * y;
                    }
                    pl.runs.push(y, ox + (x0 + 0.5) * px, ox + (x1 - 0.5) * px);
                }
                const root = find(g);
                bodyPlates[root].push(pl);
                bodyPlateN[root] += pl.n;
            }
        }

        // Tips attached at this layer.
        const attachedHere = tipsByLayer[k];
        const regionHasTip = new Set<number>();
        for (const ti of attachedHere) {
            const t = tips[ti];
            t.region = runRegion[findRun(runs, t.col, t.row)];
            regionHasTip.add(t.region);
            const root = find(t.region);
            bodyTips[root].push(ti);
            if (t.tip.grounded) {
                bodyGrounded[root].push(ti);
                bodyCap[root] += t.cap;
                regTipCap[t.region] += t.cap;
            }
            active.push(ti);
            tipCell[ti] = gyOf(t.tip.y) * GW + gxOf(t.tip.x);
        }
        const speckHere = speckRegions(k, runs, rows, runRegion, regBase, regCount);

        // (a) Islands.
        for (let g = regBase; g < regBase + regCount; g++) {
            if (!regIsland[g] || regionHasTip.has(g)) continue;
            const x = regSx[g] / regN[g], y = regSy[g] / regN[g];
            if (speckHere.has(g)) {
                specks.push({
                    layer: k, z, x, y, areaMm2: regN[g] * pa,
                    text: `${tag(k)}: speck of ${(regN[g] * pa).toFixed(2)} mm² at x ${f1(x)}, y ${f1(y)} starts in mid-air and joins the part in the next layer`,
                });
                continue;
            }
            if (islandHasNearTip(g)) continue;
            violations.push({
                rule: 'a', layerFrom: k, layerTo: k, layer: k, z, x, y, body: find(g),
                text: `${tag(k)}: island of ${(regN[g] * pa).toFixed(1)} mm² at x ${f1(x)}, y ${f1(y)} starts in mid-air with no tip`,
            });
        }

        // D step 1: inherit the lowest D within Chebyshev 1 (else 2) below, with the youngest age
        // among those + 1; D is 0 when none, or once the age passes nHeal. Candidates equal in D and
        // age give the same result, so the pixel-index tie-break needs no code. The age of a D = 0
        // pixel never changes a D, so it is left at 0.
        for (let i = 0; i < nRuns; i++) {
            const r = runs[i * 3], x0 = runs[i * 3 + 1], x1 = runs[i * 3 + 2];
            const mid = (r + PAD) * S + PAD;
            if (k === 0) { Dcur.fill(0, mid + x0, mid + x1); Acur.fill(0, mid + x0, mid + x1); continue; }
            const up = mid - S, dn = mid + S;
            for (let c = x0 - 1, j = 0; c <= x1; c++, j++) {
                let m = Dprev[up + c];
                const b = Dprev[mid + c]; if (b < m) m = b;
                const d = Dprev[dn + c]; if (d < m) m = d;
                colMin[j] = m;
            }
            for (let c = x0, j = 0; c < x1; c++, j++) {
                const at = mid + c;
                let m = colMin[j];
                if (colMin[j + 1] < m) m = colMin[j + 1];
                if (colMin[j + 2] < m) m = colMin[j + 2];
                let reach = 1;
                if (m === Infinity) {
                    reach = 2;
                    for (let dr = -2; dr <= 2; dr++) {
                        for (let dc = -2; dc <= 2; dc++) {
                            const v = Dprev[at + dr * S + dc];
                            if (v < m) m = v;
                        }
                    }
                }
                if (m === 0 || m === Infinity) { Dcur[at] = 0; Acur[at] = 0; continue; }
                let age = 0x7fffffff;
                for (let dr = -reach; dr <= reach; dr++) {
                    for (let dc = -reach; dc <= reach; dc++) {
                        const o = at + dr * S + dc;
                        if (Dprev[o] === m && Aprev[o] < age) age = Aprev[o];
                    }
                }
                age++;
                Dcur[at] = age > nHeal ? 0 : m;
                Acur[at] = age;
            }
        }

        // Fresh pixels: islands, and solid surface pixels flatter than the self-support angle.
        const freshList: number[] = [];
        /** Solid surface pixels rule (i) looks at. */
        const underside: number[] = [];
        if (!plateLayer) {
            for (let i = 0; i < nRuns; i++) {
                if (!regIsland[runRegion[i]]) continue;
                const mid = (runs[i * 3] + PAD) * S + PAD;
                for (let c = runs[i * 3 + 1]; c < runs[i * 3 + 2]; c++) {
                    fresh[mid + c] = 1;
                    freshList.push(mid + c);
                }
            }
            const st = k + 1;
            for (let i = surf.start[k]; i < surf.start[k + 1]; i++) {
                const q = surf.pix[i];
                if (surfStamp[q] !== st || surf.z[i] < surfZ[q]) {
                    surfStamp[q] = st; surfZ[q] = surf.z[i]; surfA[q] = surf.alpha[i];
                }
            }
            for (let i = surf.start[k]; i < surf.start[k + 1]; i++) {
                const q = surf.pix[i];
                if (surfStamp[q] !== st) continue;
                surfStamp[q] = -st;
                const at = idxOf(q % W, Math.floor(q / W));
                // Solid in the layer below as well: a face inside the part, not an underside.
                if (surfA[q] < p.spreadAngleDeg && Dcur[at] !== Infinity && (k === 0 || Dprev[at] === Infinity)) underside.push(q);
                if (surfA[q] >= p.selfSupportAngleDeg) continue;
                if (Dcur[at] === Infinity || fresh[at]) continue;
                fresh[at] = 1;
                freshList.push(at);
            }
        }
        for (const q of freshList) { Dcur[q] = UNREACH; Acur[q] = 0; }
        // D step 2: tip pixels.
        for (const ti of attachedHere) {
            for (const q of tips[ti].pixels) if (Dcur[q] !== Infinity) { Dcur[q] = 0; Acur[q] = 0; }
        }

        // D step 3: geodesic from supported seeds and tip pixels through fresh pixels.
        heap.clear();
        for (const q of freshList) {
            let best = Dcur[q];
            for (let e = 0; e < 8; e++) {
                const nq = q + NB[e];
                const d = Dcur[nq];
                if (d === Infinity || fresh[nq] || d >= UNREACH_TEST) continue;
                const via = Math.fround(d + NBC[e]);
                if (via < best) best = via;
            }
            if (best < UNREACH_TEST) { Dcur[q] = best; heap.push(Dcur[q], q); }
        }
        while (heap.size > 0) {
            const key = heap.topKey();
            const q = heap.pop();
            if (key > Dcur[q]) continue;
            for (let e = 0; e < 8; e++) {
                const nq = q + NB[e];
                if (!fresh[nq]) continue;
                const d = Math.fround(key + NBC[e]);
                if (d < Dcur[nq]) { Dcur[nq] = d; heap.push(d, nq); }
            }
        }

        // Patches.
        const failB = new Map<number, LayerFail>(), failC = new Map<number, LayerFail>(), failD = new Map<number, LayerFail>();
        if (freshList.length > 0) {
            const patchPix = new Int32Array(freshList.length);
            const patchStart: number[] = [0];
            let filled = 0;
            for (const q0 of freshList) {
                if (patchLab[q0] >= 0) continue;
                const id = patchStart.length - 1;
                patchLab[q0] = id;
                patchPix[filled++] = q0;
                for (let head = patchStart[id]; head < filled; head++) {
                    const q = patchPix[head];
                    for (let e = 0; e < 8; e++) {
                        const nq = q + NB[e];
                        if (fresh[nq] && patchLab[nq] < 0) { patchLab[nq] = id; patchPix[filled++] = nq; }
                    }
                }
                patchStart.push(filled);
            }
            let gridLayer = false;
            for (let pid = 0; pid + 1 < patchStart.length; pid++) {
                const a = patchStart[pid], b = patchStart[pid + 1];
                const q0 = patchPix[a];
                const region = runRegion[findRun(runs, (q0 % S) - PAD, Math.floor(q0 / S) - PAD)];
                const root = find(region);
                let kind: 'island' | 'cantilever' | 'bridge' | 'gap' = 'island';
                let gA: Float64Array | null = null, gB: Float64Array | null = null, span = 0;
                if (!regIsland[region]) {
                    const st = analyseStretches(patchPix, a, b, pid);
                    if (st.count === 1) kind = 'cantilever';
                    else if (st.count >= 2) {
                        span = st.span;
                        if (span >= p.minBridgeSpanMm) { kind = 'bridge'; gA = st.gA; gB = st.gB; } else kind = 'gap';
                    }
                }
                if (kind === 'gap') continue;

                if (kind === 'cantilever' || kind === 'bridge') {
                    const limit = kind === 'bridge' ? p.maxBridgeSpanMm / 2 : p.maxOverhangMm;
                    let count = 0, worst = -1, worstQ = q0;
                    for (let i = a; i < b; i++) {
                        const d = Dcur[patchPix[i]];
                        if (d > worst) { worst = d; worstQ = patchPix[i]; }
                        if (d > limit) count++;
                    }
                    const worstD = worst >= UNREACH_TEST ? Infinity : worst;
                    let midOk = true, midQ = q0;
                    if (kind === 'bridge') {
                        let bestMid = Infinity;
                        for (let i = a; i < b; i++) {
                            const m = Math.abs(gA![i - a] - gB![i - a]);
                            if (m < bestMid) { bestMid = m; midQ = patchPix[i]; }
                        }
                        midOk = attachedHere.some((ti) => tips[ti].pixels.some((q) =>
                            patchLab[q] === pid && fresh[q] === 1 && Math.abs(gA![local[q]] - gB![local[q]]) <= 1.0));
                    }
                    if (count > 0 || !midOk) {
                        const where = midOk ? worstQ : midQ;
                        const gapText = count === 0 ? ''
                            : worstD === Infinity
                                ? 'part of the bridge underside cannot reach any support'
                                : `bridge underside ${f1(worstD)} mm from the nearest support (limit ${f1(limit)} mm)`;
                        const what = kind === 'bridge'
                            ? [midOk ? '' : `bridge ${f1(span)} mm long has no tip near mid-span`, gapText].filter(Boolean).join('; ')
                            : worstD === Infinity
                                ? `ledge has no support or tip it can reach (limit ${f1(limit)} mm)`
                                : `ledge sticks out ${f1(worstD)} mm past its support (limit ${f1(limit)} mm)`;
                        addFail(kind === 'bridge' ? failB : failC, kind === 'bridge' ? 'b' : 'c', root, {
                            layer: k, value: worstD, x: xOfIdx(where), y: yOfIdx(where), body: root, pixels: count,
                            text: `${tag(k)}: ${what}`,
                        });
                    }
                }

                // (d) Coverage.
                if (speckHere.has(region)) continue;
                if (!gridLayer) { buildGrid(k); gridLayer = true; }
                let count = 0, worstDist = -1, worstQ = q0, worstLimit = 0;
                let cached = -1;
                for (let i = a; i < b; i++) {
                    const q = patchPix[i];
                    const x = xOfIdx(q), y = yOfIdx(q);
                    if (cached >= 0 && covers(cached, root, x, y)) continue;
                    cached = coveringTip(root, x, y);
                    if (cached >= 0) continue;
                    count++;
                    let near = Infinity, nearR = coverageRadius(p, 0);
                    for (const ti of bodyTips[root]) {
                        const t = tips[ti];
                        const d = Math.hypot(t.tip.x - x, t.tip.y - y);
                        if (d < near) { near = d; nearR = coverageRadius(p, z - zmid(t.layer)); }
                    }
                    if (near > worstDist) { worstDist = near; worstQ = q; worstLimit = nearR; }
                }
                if (count > 0) {
                    const what = worstDist === Infinity
                        ? 'underside has no tip anywhere on this part below it'
                        : `underside ${f1(worstDist)} mm from the nearest tip (limit ${f1(worstLimit)} mm)`;
                    addFail(failD, 'd', root, {
                        layer: k, value: worstDist, x: xOfIdx(worstQ), y: yOfIdx(worstQ), body: root, pixels: count,
                        text: `${tag(k)}: ${what}`,
                    });
                }
            }
            for (let i = 0; i < filled; i++) patchLab[patchPix[i]] = -1;
        }

        // (i) Even spread.
        const failI = new Map<number, LayerFail>();
        const nearTips = new Map<number, number[]>();
        for (const q of underside) {
            const c = q % W, r = Math.floor(q / W);
            const region = runRegion[findRun(runs, c, r)];
            if (speckHere.has(region)) continue;
            const root = find(region);
            let list = nearTips.get(root);
            if (!list) {
                list = bodyTips[root].filter((ti) => surfZ[q] - tips[ti].tip.z <= spreadMax + 2 * h + px);
                nearTips.set(root, list);
            }
            const x = ox + (c + 0.5) * px, y = oy - (r + 0.5) * px, zq = surfZ[q];
            // One pixel of slack: a tip sits on a pixel centre.
            const limit = spreadOf(surfA[q]) + px;
            let near = Infinity;
            for (let i = 0; i < list.length && near > limit; i++) {
                const t = tips[list[i]].tip;
                const d = Math.hypot(t.x - x, t.y - y, t.z - zq);
                if (d > near) continue;
                near = d;
                if (d <= limit && i > 0) { const m = list[0]; list[0] = list[i]; list[i] = m; }
            }
            if (near <= limit || (s.onPlate && plateWithin(c, r, zq - s.zBaseMm, limit))) continue;
            // The list holds only tips in reach; the text names the true distance.
            for (const ti of bodyTips[root]) near = Math.min(near, Math.hypot(tips[ti].tip.x - x, tips[ti].tip.y - y, tips[ti].tip.z - zq));
            addFail(failI, 'i', root, {
                layer: k, value: near, x, y, body: root, pixels: 1,
                text: near === Infinity
                    ? `${tag(k)}: underside at x ${f1(x)}, y ${f1(y)} has no tip below it`
                    : `${tag(k)}: underside at x ${f1(x)}, y ${f1(y)} is ${f1(near)} mm from the nearest tip (even spread ${f1(limit - px)} mm)`,
            });
        }
        advanceRuns('i', failI, k, Math.ceil(0.5 / h));

        // (j) Stems in the part.
        for (let si = 0; si < stems.length; si++) stemInLayer(si, k, runs, rows);

        // Holes: sealed when on the plate (layer 0) or closed off from below.
        const gaps = buildLayerGaps(runs, rows, W);
        const holeLinks: number[][] = [];
        const holeOpen = new Uint8Array(gaps.compCount);
        for (let c = 0; c < gaps.compCount; c++) holeLinks.push([]);
        if (k > 0) {
            for (let ri = 0; ri <= gaps.maxRow - gaps.minRow; ri++) {
                const r = gaps.minRow + ri;
                for (let gi = gaps.rowStart[ri]; gi < gaps.rowStart[ri + 1]; gi++) {
                    const c = gaps.comp[gi];
                    if (gaps.border[c] || holeOpen[c]) continue;
                    if (!prevGaps || r < prevGaps.minRow || r > prevGaps.maxRow) { holeOpen[c] = 1; continue; }
                    const pri = r - prevGaps.minRow;
                    for (let pj = prevGaps.rowStart[pri]; pj < prevGaps.rowStart[pri + 1]; pj++) {
                        if (prevGaps.g0[pj] >= gaps.g1[gi]) break;
                        if (prevGaps.g1[pj] <= gaps.g0[gi]) continue;
                        const sh = prevGaps.sealed[prevGaps.comp[pj]];
                        if (sh < 0) { holeOpen[c] = 1; break; }
                        holeLinks[c].push(sh);
                    }
                }
            }
        }
        const voidOf = new Map<number, { n: number; sx: number; sy: number }>();
        for (let c = 0; c < gaps.compCount; c++) {
            if (gaps.border[c] || holeOpen[c] || (k === 0 && !s.onPlate)) continue;
            const id = shLayer.length;
            const n = gaps.n[c];
            const sx = n * ox + px * (gaps.sumCol[c] + 0.5 * n);
            const sy = n * oy - px * (gaps.sumRow[c] + 0.5 * n);
            gaps.sealed[c] = id;
            shLayer.push(k); shN.push(n); shSx.push(sx); shSy.push(sy); cupUf.push(id);
            for (const o of holeLinks[c]) {
                const ra = cupFind(o), rb = cupFind(id);
                if (ra !== rb) cupUf[Math.max(ra, rb)] = Math.min(ra, rb);
            }
            const root = find(runRegion[gaps.leftRun[gaps.firstGap[c]]]);
            const v = voidOf.get(root) ?? { n: 0, sx: 0, sy: 0 };
            v.n += n; v.sx += sx; v.sy += sy;
            voidOf.set(root, v);
        }

        // Loads and anchors per body: (e) capacity, (f) balance, (g) neck.
        const failE = new Map<number, LayerFail>(), failF = new Map<number, LayerFail>(), failG = new Map<number, LayerFail>();
        const bodyRegs = new Map<number, number[]>();
        for (let g = regBase; g < regBase + regCount; g++) {
            const root = find(g);
            const list = bodyRegs.get(root);
            if (list) list.push(g); else bodyRegs.set(root, [g]);
        }
        let layerForce = 0, capMin = Infinity, balMin = Infinity, neckMin = Infinity;
        for (const [root, regs] of bodyRegs) {
            let n = 0, sx = 0, sy = 0;
            for (const g of regs) { n += regN[g]; sx += regSx[g]; sy += regSy[g]; }
            const v = voidOf.get(root) ?? { n: 0, sx: 0, sy: 0 };
            const weight = n + fv * v.n;
            const F = pp * pa * weight;
            const Fd = sf * F;
            const lx = (sx + fv * v.sx) / weight, ly = (sy + fv * v.sy) / weight;
            layerForce += F;
            // A speck's body is the speck alone: its pull counts, its margins do not.
            if (speckHere.has(root)) continue;

            const held = bodyCap[root] + green * pa * bodyPlateN[root];
            const cap = held / Fd;
            const b = balance(
                bodyGrounded[root].map((ti) => ({
                    x: tips[ti].tip.x, y: tips[ti].tip.y, d: tips[ti].tip.contactDiameterMm,
                    limit: tips[ti].limit,
                })),
                bodyPlates[root], px, lx, ly, Fd, green,
            );
            const bres = b.margin;
            const neck = neckOf(regs, k, Fd);
            capMin = Math.min(capMin, cap);
            balMin = Math.min(balMin, bres);
            neckMin = Math.min(neckMin, neck.margin);
            if (cap < 1) {
                addFail(failE, 'e', root, {
                    layer: k, value: cap, x: lx, y: ly, body: root, pixels: 0,
                    text: `${tag(k)}: pull of ${f1(Fd)} N (with safety factor) is more than the tips and plate hold (${f1(held)} N), margin ${f2(cap)}`,
                });
            }
            if (bres < 1) {
                const what = held > 0
                    ? `lopsided pull overloads the tip at x ${f1(b.worstX)}, y ${f1(b.worstY)}, margin ${f2(bres)}`
                    : 'nothing holds this part, margin 0.00';
                addFail(failF, 'f', root, { layer: k, value: bres, x: b.worstX, y: b.worstY, body: root, pixels: 0, text: `${tag(k)}: ${what}` });
            }
            if (neck.margin < 1) {
                addFail(failG, 'g', root, {
                    layer: k, value: neck.margin, x: neck.x, y: neck.y, body: root, pixels: 0,
                    text: `${tag(k)}: thin section at z ${f2(zmid(neck.layer))} mm (${f1(neck.area)} mm²) holds ${f1(neck.cap)} N of a ${f1(Fd)} N pull, margin ${f2(neck.margin)}`,
                });
            }
        }
        perLayer.push({ layer: k, z, forceN: layerForce, capacityMargin: capMin, balanceMargin: balMin, neckMargin: neckMin });
        minCap = lower(minCap, capMin, k);
        minBal = lower(minBal, balMin, k);
        minNeck = lower(minNeck, neckMin, k);
        if (layerForce > peakForce) { peakForce = layerForce; peakLayer = k; }

        advanceRuns('b', failB);
        advanceRuns('c', failC);
        advanceRuns('d', failD);
        advanceRuns('e', failE);
        advanceRuns('f', failF);
        advanceRuns('g', failG);

        // Next layer: clear the grids this layer used, keep this layer's D as "previous".
        for (const q of freshList) fresh[q] = 0;
        for (let i = 0; i < prevRuns.length; i += 3) {
            const mid = (prevRuns[i] + PAD) * S + PAD;
            Dprev.fill(Infinity, mid + prevRuns[i + 1], mid + prevRuns[i + 2]);
        }
        const t = Dprev; Dprev = Dcur; Dcur = t;
        const ta = Aprev; Aprev = Acur; Acur = ta;
        prevRuns = runs; prevRows = rows; prevRegion = runRegion; prevGaps = gaps;
    }
    for (const r of RULES) for (const o of open.get(r)!) closeRun(r, o);
    for (const hit of stemHits.values()) {
        violations.push({
            rule: 'j', layerFrom: hit.from, layerTo: hit.to, layer: hit.from, z: zmid(hit.from), x: hit.x, y: hit.y, body: -1,
            text: `${tag(hit.from)}: a support stem runs into the part at x ${f1(hit.x)}, y ${f1(hit.y)}${hit.from < hit.to ? ` (layers ${hit.from}–${hit.to})` : ''}`,
        });
    }

    // ── Suction cups ───────────────────────────────────────────────────────
    const cupMap = new Map<number, { first: number; last: number; n: number; sx: number; sy: number }>();
    for (let id = 0; id < shLayer.length; id++) {
        const root = cupFind(id);
        const c = cupMap.get(root);
        if (!c) { cupMap.set(root, { first: shLayer[id], last: shLayer[id], n: shN[id], sx: shSx[id], sy: shSy[id] }); continue; }
        c.first = Math.min(c.first, shLayer[id]);
        c.last = Math.max(c.last, shLayer[id]);
        if (shN[id] > c.n) { c.n = shN[id]; c.sx = shSx[id]; c.sy = shSy[id]; }
    }
    const suctionCups: SuctionCup[] = [...cupMap.values()].map((c) => {
        const x = c.sx / c.n, y = c.sy / c.n, area = c.n * pa;
        return {
            firstLayer: c.first, lastLayer: c.last, zFrom: zmid(c.first), zTo: zmid(c.last), maxAreaMm2: area, x, y,
            text: `Suction cup at ${f1(x)}, ${f1(y)} from z ${zmid(c.first).toFixed(2)} to ${zmid(c.last).toFixed(2)} mm (area ${area.toFixed(1)} mm²): add a vent hole ≥ 2.5–3.5 mm`,
        };
    });
    suctionCups.sort((a, b) => a.firstLayer - b.firstLayer || a.x - b.x || a.y - b.y);

    violations.sort((a, b) => a.layerFrom - b.layerFrom || (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0)
        || a.body - b.body || a.x - b.x || a.y - b.y);
    // A small stretch (a pixel or a few in all) needs no spread; whether it hangs in mid-air is rule (a).
    const uneven = violations.filter((v) => v.rule === 'i' && (v.pixels ?? 0) * pa >= SPREAD_SPECK_MM2);
    const counts = { a: 0, b: 0, c: 0, d: 0, e: 0, f: 0, g: 0, i: 0, j: 0 } as Record<CheckerRule, number>;
    const problems = violations.filter((v) => v.rule !== 'i');
    for (const v of [...problems, ...uneven]) counts[v.rule]++;

    const plate = computePlateContact(input.positions, input.supportSoup ?? null, h);

    return {
        ok: problems.length === 0,
        holdLevel: p.holdLevel,
        safetyFactor: sf,
        violations: problems,
        uneven,
        counts,
        minCapacityMargin: minCap,
        minBalanceMargin: minBal,
        minNeckMargin: minNeck,
        perLayer,
        suctionCups,
        specks: specks.sort((a, b) => a.layer - b.layer || a.x - b.x || a.y - b.y),
        peakForceN: peakForce,
        peakForceLayer: peakLayer,
        plateContactAreaMm2: plate.totalMm2,
        plateContact: plate,
        tipCount: input.tips.length,
        groundedTipCount: input.tips.filter((t) => t.grounded).length,
        unattachedTips: tips.filter((t) => t.layer < 0).map((t) => t.tip.id),
        unsatisfiable: [...(input.unsatisfiable ?? [])],
    };

    // ── Helpers over the sweep's state ─────────────────────────────────────

    /**
     * Specks of layer k: island regions of at most SPECK_ISLAND_MAX_MM2 whose body at layer k + 1
     * holds another layer-k region with a parent or a grounded tip. Global region ids.
     */
    function speckRegions(k: number, runs: Int32Array, rows: Int32Array, runRegion: Int32Array, regBase: number, regCount: number): Set<number> {
        const out = new Set<number>();
        if (k + 1 >= L) return out;
        const cand: number[] = [];
        for (let g = regBase; g < regBase + regCount; g++) {
            if (regIsland[g] && regN[g] * pa <= SPECK_ISLAND_MAX_MM2 + 1e-9) cand.push(g);
        }
        if (cand.length === 0) return out;
        const old = new Uint8Array(regCount);
        for (let g = regBase; g < regBase + regCount; g++) old[g - regBase] = regParents[g].length > 0 || regTipCap[g] > 0 ? 1 : 0;
        const groupOf = runRegion.map((g) => g - regBase);
        const next = s.runs[k + 1];
        const { joinsOld } = nextLayerJoins(runs, rows, groupOf, regCount, old, next, rowIndex(next, H), H);
        for (const g of cand) if (joinsOld[g - regBase]) out.add(g);
        return out;
    }

    /** Rule (a): does a solid pixel within Chebyshev 1 of (col, row) at layer k + 1 belong to a region with a parent? */
    function minimumJoinsNext(k: number, col: number, row: number): boolean {
        if (k + 1 >= L) return false;
        const next = s.runs[k + 1];
        let parented = parentedNext.get(k);
        if (!parented) {
            const runs = s.runs[k];
            const ids = new Int32Array(runs.length / 3).map((_, i) => i);
            const none = new Uint8Array(ids.length);
            parented = nextLayerJoins(runs, rowIndex(runs, H), ids, ids.length, none, next, rowIndex(next, H), H).parented;
            parentedNext.set(k, parented);
        }
        for (let r = row - 1; r <= row + 1; r++) {
            for (let c = col - 1; c <= col + 1; c++) {
                const j = findRun(next, c, r);
                if (j >= 0 && parented[j]) return true;
            }
        }
        return false;
    }

    /** Rule (i): is a solid pixel of layer 0 within `reach` mm (3D) of the point `up` mm above it? */
    function plateWithin(col: number, row: number, up: number, reach: number): boolean {
        const flat2 = (reach * reach - up * up) / pa;
        if (flat2 < 0) return false;
        const base = s.runs[0], n = Math.floor(Math.sqrt(flat2));
        plateRows ??= rowIndex(base, H);
        for (let r = Math.max(0, row - n); r <= Math.min(H - 1, row + n); r++) {
            const w = Math.sqrt(flat2 - (r - row) ** 2);
            for (let j = plateRows[r]; j < plateRows[r + 1]; j++) {
                if (base[j * 3 + 1] <= col + w && base[j * 3 + 2] - 1 >= col - w) return true;
            }
        }
        return false;
    }

    /**
     * Rule (j): the stem's cut through layer k, one pixel thinner all round so a stem that
     * only brushes a pixel edge passes, against the layer's solid pixels.
     */
    function stemInLayer(si: number, k: number, runs: Int32Array, rows: Int32Array): void {
        const e = stems[si];
        const z0 = zmid(k) - h / 2, z1 = z0 + h, dz = e.bz - e.az;
        if (Math.max(e.az, e.bz) < z0 || Math.min(e.az, e.bz) > z1) return;
        const level = Math.abs(dz) < 1e-9;
        const tA = level ? 0 : (z0 - e.az) / dz, tB = level ? 1 : (z1 - e.az) / dz;
        const t0 = Math.max(0, Math.min(tA, tB)), t1 = Math.min(1, Math.max(tA, tB));
        const steps = Math.max(1, Math.ceil((Math.hypot(e.bx - e.ax, e.by - e.ay) * (t1 - t0)) / px));
        for (let i = 0; i <= steps; i++) {
            const t = t0 + ((t1 - t0) * i) / steps;
            const x = e.ax + (e.bx - e.ax) * t, y = e.ay + (e.by - e.ay) * t, zt = e.az + dz * t;
            const R = e.ra + (e.rb - e.ra) * t - px;
            if (R <= 0) continue;
            for (let r = Math.max(0, rowOfY(s, y + R)); r <= Math.min(H - 1, rowOfY(s, y - R)); r++) {
                const py = oy - (r + 0.5) * px, w2 = R * R - (py - y) ** 2;
                if (w2 < 0) continue;
                const w = Math.sqrt(w2);
                for (let j = rows[r]; j < rows[r + 1]; j++) {
                    const c0 = Math.max(runs[j * 3 + 1], Math.ceil((x - w - ox) / px - 0.5));
                    const c1 = Math.min(runs[j * 3 + 2] - 1, Math.floor((x + w - ox) / px - 0.5));
                    for (let c = c0; c <= c1; c++) {
                        const pxX = ox + (c + 0.5) * px;
                        if (e.contacts.some((q) => Math.hypot(q.x - pxX, q.y - py, q.z - zt) < CONTACT_ZONE_MM + px)) continue;
                        const hit = stemHits.get(e.entityId);
                        if (hit) hit.to = k; else stemHits.set(e.entityId, { from: k, to: k, x: pxX, y: py });
                        return;
                    }
                }
            }
        }
    }

    /** Rule (a)'s second clause: a tip with z in [z_mid − h/2 − 1, z_mid] within px of a pixel of island g. */
    function islandHasNearTip(g: number): boolean {
        const k = regLayer[g];
        const lo = zmid(k) - h / 2 - 1.0, hi = zmid(k);
        let i = 0, j = tipsByZ.length;
        while (i < j) { const m = (i + j) >> 1; if (tips[tipsByZ[m]].tip.z < lo) i = m + 1; else j = m; }
        for (; i < tipsByZ.length && tips[tipsByZ[i]].tip.z <= hi; i++) {
            const t = tips[tipsByZ[i]].tip;
            for (let r = rowOfY(s, t.y + px); r <= rowOfY(s, t.y - px); r++) {
                for (let c = colOfX(s, t.x - px); c <= colOfX(s, t.x + px); c++) {
                    if (r < 0 || r >= H || c < 0 || c >= W) continue;
                    if (Math.hypot(ox + (c + 0.5) * px - t.x, oy - (r + 0.5) * px - t.y) > px) continue;
                    const run = findRun(s.runs[k], c, r);
                    if (run >= 0 && curRunRegion[run] === g) return true;
                }
            }
        }
        return false;
    }

    /**
     * Contact stretches of patch `pid` (pixels patchPix[a..b)); with two or more, the span
     * (largest pairwise geodesic gap) and the geodesic distances from the defining pair A, B.
     */
    function analyseStretches(patchPix: Int32Array, a: number, b: number, pid: number) {
        const sid = ++stampId;
        const sp: number[] = [];
        for (let i = a; i < b; i++) {
            const q = patchPix[i];
            local[q] = i - a;
            for (let e = 0; e < 8; e++) {
                const nq = q + NB[e];
                if (Dcur[nq] === Infinity || fresh[nq] || stamp[nq] === sid) continue;
                stamp[nq] = sid;
                stretchLab[nq] = -1;
                sp.push(nq);
            }
        }
        let count = 0;
        const queue: number[] = [];
        for (const q0 of sp) {
            if (stretchLab[q0] >= 0) continue;
            stretchLab[q0] = count;
            queue.length = 0;
            queue.push(q0);
            for (let head = 0; head < queue.length; head++) {
                const q = queue[head];
                for (let e = 0; e < 8; e++) {
                    const nq = q + NB[e];
                    if (stamp[nq] === sid && stretchLab[nq] < 0) { stretchLab[nq] = count; queue.push(nq); }
                }
            }
            count++;
        }
        if (count < 2) return { count, span: 0, gA: null, gB: null };
        const n = b - a;
        const reach = new Float64Array(count);
        const geodesic = (from: number): Float64Array => {
            const dist = new Float64Array(n).fill(Infinity);
            reach.fill(Infinity);
            heap.clear();
            for (const q of sp) {
                if (stretchLab[q] !== from) continue;
                for (let e = 0; e < 8; e++) {
                    const nq = q + NB[e];
                    if (patchLab[nq] !== pid) continue;
                    const li = local[nq];
                    if (NBC[e] < dist[li]) { dist[li] = NBC[e]; heap.push(NBC[e], li); }
                }
            }
            while (heap.size > 0) {
                const key = heap.topKey();
                const li = heap.pop();
                if (key > dist[li]) continue;
                const q = patchPix[a + li];
                for (let e = 0; e < 8; e++) {
                    const nq = q + NB[e];
                    const d = key + NBC[e];
                    if (patchLab[nq] === pid) {
                        const lj = local[nq];
                        if (d < dist[lj]) { dist[lj] = d; heap.push(d, lj); }
                    } else if (stamp[nq] === sid) {
                        const t = stretchLab[nq];
                        if (t !== from && d < reach[t]) reach[t] = d;
                    }
                }
            }
            return dist;
        };
        let span = -1, A = 0, B = 1;
        for (let from = 0; from + 1 < count; from++) {
            geodesic(from);
            for (let t = from + 1; t < count; t++) if (reach[t] > span) { span = reach[t]; A = from; B = t; }
        }
        return { count, span, gA: geodesic(A), gB: geodesic(B) };
    }

    /** Bucket the attached tips by coverage cell, with their body and coverage radius at layer k. */
    function buildGrid(k: number): void {
        gridStart.fill(0);
        for (const ti of active) {
            const t = tips[ti];
            tipRoot[ti] = find(t.region);
            tipR[ti] = coverageRadius(p, zmid(k) - zmid(t.layer));
            gridStart[tipCell[ti] + 1]++;
        }
        for (let c = 0; c < GW * GH; c++) gridStart[c + 1] += gridStart[c];
        if (gridItems.length < active.length) gridItems = new Int32Array(active.length * 2);
        const fill = gridStart.slice(0, GW * GH);
        for (const ti of active) gridItems[fill[tipCell[ti]]++] = ti;
    }

    function covers(ti: number, root: number, x: number, y: number): boolean {
        if (tipRoot[ti] !== root) return false;
        const dx = tips[ti].tip.x - x, dy = tips[ti].tip.y - y;
        return dx * dx + dy * dy <= tipR[ti] * tipR[ti];
    }

    /** An attached tip of body `root` whose coverage radius reaches (x, y), or -1. */
    function coveringTip(root: number, x: number, y: number): number {
        const gx = gxOf(x), gy = gyOf(y);
        for (let cy = Math.max(0, gy - 1); cy <= Math.min(GH - 1, gy + 1); cy++) {
            for (let cx = Math.max(0, gx - 1); cx <= Math.min(GW - 1, gx + 1); cx++) {
                const c = cy * GW + cx;
                for (let i = gridStart[c]; i < gridStart[c + 1]; i++) if (covers(gridItems[i], root, x, y)) return gridItems[i];
            }
        }
        return -1;
    }

    /** Rule (g): the weakest cut through the layers above the lowest that carries body `regs` (its layer-k regions). */
    function neckOf(regs: number[], k: number, Fd: number) {
        const best = { margin: Infinity, layer: -1, x: 0, y: 0, area: 0, cap: 0 };
        if (k < 2) return best;
        const mark = ++neckStamp;
        const down = (from: number[]): number[] => {
            const out: number[] = [];
            for (const g of from) {
                for (const q of regParents[g]) {
                    if (regMark[q] === mark) continue;
                    regMark[q] = mark;
                    out.push(q);
                }
            }
            return out;
        };
        const sum = (list: number[], of: number[]) => list.reduce((acc, g) => acc + of[g], 0);
        let T = sum(regs, regTipCap), aUp = sum(regs, regN);
        let cx = sum(regs, regSx) / aUp, cy = sum(regs, regSy) / aUp;
        let cur = down(regs), aCur = sum(cur, regN);
        const consider = (j: number, area: number, cap: number) => {
            const m = cap / Fd;
            if (m < best.margin) Object.assign(best, { margin: m, layer: j, x: cx, y: cy, area: area * pa, cap });
        };
        for (let j = k - 1; j >= 1; j--) {
            const below = down(cur), aBelow = sum(below, regN);
            if (below.length === 0) break;
            cx = sum(cur, regSx) / aCur; cy = sum(cur, regSy) / aCur;
            if (aCur <= aBelow && aCur <= aUp) consider(j, aCur, green * pa * aCur + T);
            T += sum(cur, regTipCap);
            aUp = aCur; aCur = aBelow; cur = below;
        }
        return best;
    }
}

const RULE_LABELS: Record<CheckerRule, string> = {
    a: 'islands without a tip',
    b: 'bridges missing a mid-span tip or with gaps over the max span',
    c: 'ledges sticking out past the max overhang',
    d: 'undersides too far from a tip',
    e: 'layers whose pull exceeds what the tips hold',
    f: 'layers where one tip carries too much (lopsided pull)',
    g: 'weak necks (thin section under a big layer)',
    i: 'stretches with tips farther apart than the even spread',
    j: 'support stems running into the part',
};

const countLine = (r: CheckerReport, rule: CheckerRule) => {
    const label = RULE_LABELS[rule];
    return `${label[0].toUpperCase()}${label.slice(1)}: ${r.counts[rule]}`;
};

/** Plain-language summary, in the order of DEFINITIONS.md "Checker output". */
export function checkerSummary(report: CheckerReport): string {
    const lines: string[] = [];
    const n = report.violations.length;
    lines.push(n === 0 ? 'SAFE: no problems found' : `NOT SAFE: ${n} ${n === 1 ? 'problem' : 'problems'}`);
    lines.push(`Checked at hold level ${report.holdLevel}: tips must hold ${report.safetyFactor}× the pull`);
    const margins = [report.minCapacityMargin, report.minBalanceMargin, report.minNeckMargin]
        .filter((m): m is CheckerMargin => m !== null);
    const low = margins.reduce<CheckerMargin | null>((m, x) => (!m || x.value < m.value ? x : m), null);
    lines.push(low
        ? `Lowest safety margin: ${low.value.toFixed(2)} at layer ${low.layer} (z ${low.z.toFixed(2)} mm) — below 1.00 means the pull can tear the part off its supports`
        : 'Lowest safety margin: none (nothing pulls on the part)');
    for (const rule of ['a', 'b', 'c', 'd', 'e', 'f', 'j'] as CheckerRule[]) {
        if (report.counts[rule] > 0) lines.push(countLine(report, rule));
    }
    for (const u of report.unsatisfiable) {
        lines.push(`Cannot be made safe at layer ${u.layer} (z ${u.z.toFixed(2)} mm): ${u.text} → reorient the part`);
    }
    if (report.uneven.length > 0) {
        const worst = report.uneven.reduce((m, v) => ((v.value ?? 0) > (m.value ?? 0) ? v : m));
        lines.push(`Uneven spread (warning) in ${report.uneven.length} ${report.uneven.length === 1 ? 'place' : 'places'}; worst: ${worst.text}`);
    }
    if (report.specks.length > 0) {
        const largest = Math.max(...report.specks.map((x) => x.areaMm2));
        lines.push(`Specks (note) in ${report.specks.length} ${report.specks.length === 1 ? 'place' : 'places'}: up to ${largest.toFixed(2)} mm² start in mid-air and join the part in the next layer; too small to matter`);
    }
    const pinhole = (c: SuctionCup) => c.firstLayer === c.lastLayer && c.maxAreaMm2 <= SPECK_ISLAND_MAX_MM2 + 1e-9;
    for (const c of report.suctionCups) if (!pinhole(c)) lines.push(c.text);
    const pins = report.suctionCups.filter(pinhole);
    if (pins.length > 0) {
        const largest = Math.max(...pins.map((c) => c.maxAreaMm2));
        lines.push(`Pinholes (note) in ${pins.length} ${pins.length === 1 ? 'place' : 'places'}: sealed holes up to ${largest.toFixed(2)} mm² on one layer; too small to need a vent`);
    }
    if (report.counts.g > 0) lines.push(countLine(report, 'g'));
    lines.push(`Peak pull ${report.peakForceN.toFixed(1)} N at layer ${report.peakForceLayer}`);
    lines.push(plateContactLine(report.plateContact));
    return lines.join('\n');
}

/** Plain-language plate contact line (report only, no pass/fail). */
export function plateContactLine(c: PlateContact): string {
    return c.withSupports
        ? `Plate contact (first layer): ${c.totalMm2.toFixed(1)} mm² — raft + support feet ${c.supportsMm2.toFixed(1)} mm², part ${c.partMm2.toFixed(1)} mm² (report only)`
        : `Plate contact (first layer): part ${c.partMm2.toFixed(1)} mm²; raft and support feet not counted (report only)`;
}

/** The report as JSON, with non-finite numbers written as "inf" / "-inf" / "nan". */
export function reportToJson(report: CheckerReport): string {
    return JSON.stringify(report, (_key, v: unknown) => {
        if (typeof v !== 'number' || Number.isFinite(v)) return v;
        return Number.isNaN(v) ? 'nan' : v > 0 ? 'inf' : '-inf';
    }, 2);
}
