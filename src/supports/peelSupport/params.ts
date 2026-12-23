/**
 * Peel-aware auto-support parameters (dragonfruit-patch SUPPORT-OVERVIEW.md §1, §5, §11).
 *
 * Units: mm, mm², N, N/mm², degrees, mm/min. The user-facing settings are the first
 * block; everything else is the advanced group.
 *
 * Hold level = which safety factor a run uses (it enters the design pull only).
 * Support style = the size new tips and their columns take; each style is one of the
 * app's factory sizing bands, and its built contact diameter is what the app really
 * builds for that band (measured, README §7: the app keeps a contact ≥ 0.3 × its shaft).
 */

export type HoldLevel = 'light' | 'medium' | 'heavy';
export type SupportStyle = 'fine' | 'standard' | 'thick';

export const HOLD_LEVELS: readonly HoldLevel[] = ['light', 'medium', 'heavy'];
/** Smallest first: also the step-up order (fine → standard → thick; nothing above thick). */
export const SUPPORT_STYLES: readonly SupportStyle[] = ['fine', 'standard', 'thick'];

export interface StyleSpec {
    /** The app's factory sizing band this style uses for tip and column. */
    band: 'detail' | 'structure' | 'anchor';
    /** Requested shaft and tip (the band's numbers). */
    shaftMm: number;
    tipMm: number;
    /** Contact diameter the app builds for the band on a column at band size (measured). */
    builtContactMm: number;
}

export const STYLE_SPECS: Readonly<Record<SupportStyle, StyleSpec>> = {
    fine: { band: 'detail', shaftMm: 0.8, tipMm: 0.22, builtContactMm: 0.24 },
    standard: { band: 'structure', shaftMm: 1.0, tipMm: 0.28, builtContactMm: 0.30 },
    thick: { band: 'anchor', shaftMm: 1.4, tipMm: 0.4, builtContactMm: 0.42 },
};

/** A built diameter within this of a style's built diameter counts as that style (overview §1). */
export const STYLE_MATCH_TOLERANCE_MM = 0.02;
/** Overview §5: 10 mm² of layer per 0.4 mm tip at 4 mm/s lift; other sizes scale by contact area. */
export const REFERENCE_TIP_MM = 0.4;
export const REFERENCE_HOLD_AREA_MM2 = 10;
/** Speck: an island up to this area (mm²) that joins an older body in the next layer (DEFINITIONS.md "Regions, parents, bodies"). */
export const SPECK_ISLAND_MAX_MM2 = 0.1;

/** Default support strength of a style: `10 mm² × (d_style / 0.4)²` (3.6 / 5.625 / 11.025). */
export function defaultTipHoldArea(style: SupportStyle): number {
    const r = STYLE_SPECS[style].builtContactMm / REFERENCE_TIP_MM;
    return Number((REFERENCE_HOLD_AREA_MM2 * r * r).toFixed(4));
}

export interface PeelSupportParams {
    // ── User-facing ──────────────────────────────────────────────────────
    holdLevel: HoldLevel;
    style: SupportStyle;
    /** Layer area (mm²) one tip of each style holds at the reference lift speed ("support strength"). */
    tipHoldAreaMm2: Record<SupportStyle, number>;
    maxBridgeSpanMm: number;
    maxOverhangMm: number;
    /** Self-supporting angle, measured from level (horizontal). */
    selfSupportAngleDeg: number;

    // ── Advanced ───────────────────────────────────────────────────────────
    /** Safety factor of each hold level. */
    safetyFactors: Record<HoldLevel, number>;
    peelPressureRefNPerMm2: number;
    /** Lift speed the reference numbers hold at (4 mm/s). */
    referenceLiftSpeedMmMin: number;
    /** The active material's normal-layer lift speed. */
    liftSpeedMmMin: number;
    islandOneTipLenMm: number;
    islandThinWidthMm: number;
    shaftTipRatio: number;
    shaftSlenderness: number;
    partGreenStrengthNPerMm2: number;
    minBridgeSpanMm: number;
    /** Support curve: [r mm, dz mm] pairs, dz ascending. */
    coverageCurve: Array<[number, number]>;
    /**
     * Even spread: the farthest an underside may be from a tip printed before it, per hold
     * level (3D, on a level underside; a slope of angle a reaches 1 / sqrt(cos a) further).
     */
    spreadRadiusMm: Record<HoldLevel, number>;
    /** Undersides steeper than this (from level) are walls: they need no tips of their own. */
    spreadAngleDeg: number;
    minTipSpacingMm: number;
    suctionVoidFactor: number;
    braceHeightMm: number;
    analysisPxMm: number;
    /** Surfaces steeper than this (from level) are never offered as tip candidates. */
    maxCandidateAngleDeg: number;
    /** Re-check rounds after the force passes (overview §3 "until no change or 5 rounds"). */
    maxRounds: number;
}

export const DEFAULT_LIFT_SPEED_MM_MIN = 240;
export const DEFAULT_HOLD_LEVEL: HoldLevel = 'heavy';
export const DEFAULT_SUPPORT_STYLE: SupportStyle = 'standard';

export function createDefaultPeelSupportParams(): PeelSupportParams {
    return {
        holdLevel: DEFAULT_HOLD_LEVEL,
        style: DEFAULT_SUPPORT_STYLE,
        tipHoldAreaMm2: {
            fine: defaultTipHoldArea('fine'),
            standard: defaultTipHoldArea('standard'),
            thick: defaultTipHoldArea('thick'),
        },
        maxBridgeSpanMm: 4,
        maxOverhangMm: 2,
        selfSupportAngleDeg: 30,
        safetyFactors: { light: 1.2, medium: 1.5, heavy: 2.5 },
        peelPressureRefNPerMm2: 0.03,
        referenceLiftSpeedMmMin: 240,
        liftSpeedMmMin: DEFAULT_LIFT_SPEED_MM_MIN,
        islandOneTipLenMm: 1.7,
        islandThinWidthMm: 4.2,
        shaftTipRatio: 2,
        shaftSlenderness: 25,
        partGreenStrengthNPerMm2: 5,
        minBridgeSpanMm: 1.5,
        coverageCurve: [[3.2, 0], [4.0, 3.9], [5.0, 15], [6.0, 40]],
        spreadRadiusMm: { light: 4.5, medium: 4, heavy: 3.5 },
        spreadAngleDeg: 60,
        minTipSpacingMm: 1.0,
        suctionVoidFactor: 1.0,
        braceHeightMm: 15,
        analysisPxMm: 0.1,
        maxCandidateAngleDeg: 70,
        maxRounds: 5,
    };
}

/** Bounds for the user-facing numbers; anything outside is clamped. */
export const PEEL_SUPPORT_CONSTRAINTS = {
    tipHoldAreaMm2: { min: 0.5, max: 100 },
    safetyFactor: { min: 1, max: 5 },
    spreadRadiusMm: { min: 1.5, max: 50 },
    maxBridgeSpanMm: { min: 1, max: 20 },
    maxOverhangMm: { min: 0.5, max: 10 },
    selfSupportAngleDeg: { min: 5, max: 80 },
    liftSpeedMmMin: { min: 1, max: 100000 },
} as const;

/** Bounds for the advanced numbers (stored settings and the Advanced group); anything outside is clamped. */
export const PEEL_SUPPORT_ADVANCED_CONSTRAINTS = {
    peelPressureRefNPerMm2: { min: 0.001, max: 1 },
    referenceLiftSpeedMmMin: { min: 1, max: 100000 },
    islandOneTipLenMm: { min: 0.1, max: 50 },
    islandThinWidthMm: { min: 0.1, max: 50 },
    shaftTipRatio: { min: 1, max: 10 },
    shaftSlenderness: { min: 1, max: 200 },
    partGreenStrengthNPerMm2: { min: 0.01, max: 1000 },
    minBridgeSpanMm: { min: 0.1, max: 20 },
    spreadAngleDeg: { min: 0, max: 85 },
    minTipSpacingMm: { min: 0.1, max: 20 },
    suctionVoidFactor: { min: 0, max: 10 },
    braceHeightMm: { min: 0, max: 1000 },
    analysisPxMm: { min: 0.05, max: 1 },
    maxCandidateAngleDeg: { min: 1, max: 90 },
    maxRounds: { min: 1, max: 20 },
} as const;

function clampNum(value: unknown, fallback: number, min: number, max: number): number {
    const n = typeof value === 'number' && Number.isFinite(value) ? value : fallback;
    return Math.min(max, Math.max(min, n));
}

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
    return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? value as T : fallback;
}

/** Merge a partial block over the defaults and clamp every number (user-facing and advanced). */
export function normalizePeelSupportParams(input?: Partial<PeelSupportParams> | null): PeelSupportParams {
    const d = createDefaultPeelSupportParams();
    const p: PeelSupportParams = { ...d, ...(input ?? {}) };
    const c = PEEL_SUPPORT_CONSTRAINTS;
    p.holdLevel = pick(p.holdLevel, HOLD_LEVELS, d.holdLevel);
    p.style = pick(p.style, SUPPORT_STYLES, d.style);
    const hold = { ...d.tipHoldAreaMm2, ...(input?.tipHoldAreaMm2 ?? {}) };
    p.tipHoldAreaMm2 = {
        fine: clampNum(hold.fine, d.tipHoldAreaMm2.fine, c.tipHoldAreaMm2.min, c.tipHoldAreaMm2.max),
        standard: clampNum(hold.standard, d.tipHoldAreaMm2.standard, c.tipHoldAreaMm2.min, c.tipHoldAreaMm2.max),
        thick: clampNum(hold.thick, d.tipHoldAreaMm2.thick, c.tipHoldAreaMm2.min, c.tipHoldAreaMm2.max),
    };
    const sf = { ...d.safetyFactors, ...(input?.safetyFactors ?? {}) };
    p.safetyFactors = {
        light: clampNum(sf.light, d.safetyFactors.light, c.safetyFactor.min, c.safetyFactor.max),
        medium: clampNum(sf.medium, d.safetyFactors.medium, c.safetyFactor.min, c.safetyFactor.max),
        heavy: clampNum(sf.heavy, d.safetyFactors.heavy, c.safetyFactor.min, c.safetyFactor.max),
    };
    const sr = { ...d.spreadRadiusMm, ...(input?.spreadRadiusMm ?? {}) };
    p.spreadRadiusMm = {
        light: clampNum(sr.light, d.spreadRadiusMm.light, c.spreadRadiusMm.min, c.spreadRadiusMm.max),
        medium: clampNum(sr.medium, d.spreadRadiusMm.medium, c.spreadRadiusMm.min, c.spreadRadiusMm.max),
        heavy: clampNum(sr.heavy, d.spreadRadiusMm.heavy, c.spreadRadiusMm.min, c.spreadRadiusMm.max),
    };
    p.maxBridgeSpanMm = clampNum(p.maxBridgeSpanMm, d.maxBridgeSpanMm, c.maxBridgeSpanMm.min, c.maxBridgeSpanMm.max);
    p.maxOverhangMm = clampNum(p.maxOverhangMm, d.maxOverhangMm, c.maxOverhangMm.min, c.maxOverhangMm.max);
    p.selfSupportAngleDeg = clampNum(p.selfSupportAngleDeg, d.selfSupportAngleDeg, c.selfSupportAngleDeg.min, c.selfSupportAngleDeg.max);
    p.liftSpeedMmMin = clampNum(p.liftSpeedMmMin, d.liftSpeedMmMin, c.liftSpeedMmMin.min, c.liftSpeedMmMin.max);
    for (const key of Object.keys(PEEL_SUPPORT_ADVANCED_CONSTRAINTS) as Array<keyof typeof PEEL_SUPPORT_ADVANCED_CONSTRAINTS>) {
        const b = PEEL_SUPPORT_ADVANCED_CONSTRAINTS[key];
        p[key] = clampNum(p[key], d[key], b.min, b.max);
    }
    p.maxRounds = Math.round(p.maxRounds);
    const curve = Array.isArray(p.coverageCurve)
        ? p.coverageCurve.filter((pt): pt is [number, number] => Array.isArray(pt)
            && Number.isFinite(pt[0]) && Number.isFinite(pt[1]) && pt[0] > 0 && pt[1] >= 0)
        : [];
    p.coverageCurve = curve.length > 0
        ? curve.map((pt) => [pt[0], pt[1]] as [number, number]).sort((a, b) => a[1] - b[1])
        : d.coverageCurve;
    // Keys from older builds (v1 settings) are not carried.
    for (const key of Object.keys(p)) if (!(key in d)) delete (p as unknown as Record<string, unknown>)[key];
    return p;
}

/** The safety factor of the run's hold level. */
export function safetyFactorOf(p: PeelSupportParams): number {
    return p.safetyFactors[p.holdLevel];
}

/** Even spread at the run's hold level: how far an underside of angle `angleDeg` may be from a tip (mm, 3D). */
export function spreadReach(p: PeelSupportParams, angleDeg: number): number {
    return p.spreadRadiusMm[p.holdLevel] / Math.sqrt(Math.max(0.05, Math.cos((angleDeg * Math.PI) / 180)));
}

/** Peel pressure at the run's lift speed (N/mm²): ref × clamp(lift / ref lift, 0.5, 2). */
export function peelPressure(p: PeelSupportParams): number {
    const ratio = p.liftSpeedMmMin / p.referenceLiftSpeedMmMin;
    return p.peelPressureRefNPerMm2 * Math.min(2, Math.max(0.5, ratio));
}

export function contactArea(diameterMm: number): number {
    return Math.PI * (diameterMm / 2) * (diameterMm / 2);
}

/** Built contact diameter of a style. */
export function styleContactMm(style: SupportStyle): number {
    return STYLE_SPECS[style].builtContactMm;
}

/** The style whose built diameter is nearest `d` (ties → the smaller style). */
export function nearestStyle(d: number): SupportStyle {
    let best: SupportStyle = SUPPORT_STYLES[0];
    for (const s of SUPPORT_STYLES) {
        if (Math.abs(d - styleContactMm(s)) < Math.abs(d - styleContactMm(best)) - 1e-12) best = s;
    }
    return best;
}

/** The style `d` counts as (within 0.02 mm of its built diameter), or null. */
export function matchedStyle(d: number): SupportStyle | null {
    for (const s of SUPPORT_STYLES) {
        if (Math.abs(d - styleContactMm(s)) <= STYLE_MATCH_TOLERANCE_MM + 1e-9) return s;
    }
    return null;
}

export function finerStyle(s: SupportStyle): SupportStyle | null {
    const i = SUPPORT_STYLES.indexOf(s);
    return i > 0 ? SUPPORT_STYLES[i - 1] : null;
}

export function coarserStyle(s: SupportStyle): SupportStyle | null {
    const i = SUPPORT_STYLES.indexOf(s);
    return i >= 0 && i < SUPPORT_STYLES.length - 1 ? SUPPORT_STYLES[i + 1] : null;
}

/**
 * Overview §1 `hold_area(d)` (mm²): a built diameter within 0.02 mm of a style's →
 * that style's support strength; any other → the nearest style's, scaled by contact area.
 */
export function holdArea(p: PeelSupportParams, d: number): number {
    const m = matchedStyle(d);
    if (m) return p.tipHoldAreaMm2[m];
    const s = nearestStyle(d);
    const r = d / styleContactMm(s);
    return p.tipHoldAreaMm2[s] * r * r;
}

/** Holding capacity (N) of one tip of built contact diameter `d`: peel_pressure_ref × hold_area(d). */
export function tipCapacity(p: PeelSupportParams, d: number): number {
    return p.peelPressureRefNPerMm2 * holdArea(p, d);
}

/** Tip strength (N/mm² of contact) of a tip of diameter `d`: cap(d) / contact_area(d) (2.39 at defaults). */
export function tipStrength(p: PeelSupportParams, d: number): number {
    return tipCapacity(p, d) / contactArea(d);
}

/** Coverage radius (mm) of a tip `dz` mm below the point: piecewise linear, flat past the last pair. */
export function coverageRadius(p: PeelSupportParams, dz: number): number {
    const curve = p.coverageCurve;
    if (dz <= curve[0][1]) return curve[0][0];
    for (let i = 1; i < curve.length; i++) {
        const [r1, z1] = curve[i];
        if (dz <= z1) {
            const [r0, z0] = curve[i - 1];
            return r0 + ((r1 - r0) * (dz - z0)) / (z1 - z0);
        }
    }
    return curve[curve.length - 1][0];
}
