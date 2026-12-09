/**
 * Peel-aware auto-support parameters (dragonfruit-patch SUPPORT-OVERVIEW.md §5).
 *
 * Units: mm, mm², N, N/mm², degrees, mm/min. The six user-facing settings are
 * the first block; everything else is the advanced group.
 */

export interface PeelSupportParams {
    // ── User-facing (overview "Settings" table) ──────────────────────────
    /** Layer area (mm²) one 0.4 mm tip holds at the reference lift speed ("support strength"). */
    tipHoldAreaMm2: number;
    safetyFactor: number;
    maxBridgeSpanMm: number;
    maxOverhangMm: number;
    /** Self-supporting angle, measured from level (horizontal). */
    selfSupportAngleDeg: number;
    /** Tip contact diameters for light / medium / heavy (= the app's detail / structure / anchor bands). */
    tipContactMm: { light: number; medium: number; heavy: number };

    // ── Advanced ───────────────────────────────────────────────────────────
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

export function createDefaultPeelSupportParams(): PeelSupportParams {
    return {
        tipHoldAreaMm2: 10,
        safetyFactor: 1.5,
        maxBridgeSpanMm: 4,
        maxOverhangMm: 2,
        selfSupportAngleDeg: 30,
        tipContactMm: { light: 0.22, medium: 0.28, heavy: 0.4 },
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
    tipHoldAreaMm2: { min: 1, max: 100 },
    safetyFactor: { min: 1, max: 5 },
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

/** Merge a partial block over the defaults and clamp every number (user-facing and advanced). */
export function normalizePeelSupportParams(input?: Partial<PeelSupportParams> | null): PeelSupportParams {
    const d = createDefaultPeelSupportParams();
    const p: PeelSupportParams = { ...d, ...(input ?? {}) };
    const c = PEEL_SUPPORT_CONSTRAINTS;
    p.tipHoldAreaMm2 = clampNum(p.tipHoldAreaMm2, d.tipHoldAreaMm2, c.tipHoldAreaMm2.min, c.tipHoldAreaMm2.max);
    p.safetyFactor = clampNum(p.safetyFactor, d.safetyFactor, c.safetyFactor.min, c.safetyFactor.max);
    p.maxBridgeSpanMm = clampNum(p.maxBridgeSpanMm, d.maxBridgeSpanMm, c.maxBridgeSpanMm.min, c.maxBridgeSpanMm.max);
    p.maxOverhangMm = clampNum(p.maxOverhangMm, d.maxOverhangMm, c.maxOverhangMm.min, c.maxOverhangMm.max);
    p.selfSupportAngleDeg = clampNum(p.selfSupportAngleDeg, d.selfSupportAngleDeg, c.selfSupportAngleDeg.min, c.selfSupportAngleDeg.max);
    p.liftSpeedMmMin = clampNum(p.liftSpeedMmMin, d.liftSpeedMmMin, c.liftSpeedMmMin.min, c.liftSpeedMmMin.max);
    const tips = { ...d.tipContactMm, ...(input?.tipContactMm ?? {}) };
    p.tipContactMm = {
        light: clampNum(tips.light, d.tipContactMm.light, 0.1, 2),
        medium: clampNum(tips.medium, d.tipContactMm.medium, 0.1, 2),
        heavy: clampNum(tips.heavy, d.tipContactMm.heavy, 0.1, 2),
    };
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
    return p;
}

/** Peel pressure at the run's lift speed (N/mm²): ref × clamp(lift / ref lift, 0.5, 2). */
export function peelPressure(p: PeelSupportParams): number {
    const ratio = p.liftSpeedMmMin / p.referenceLiftSpeedMmMin;
    return p.peelPressureRefNPerMm2 * Math.min(2, Math.max(0.5, ratio));
}

/** Tip strength (N/mm² of contact): fixed at the reference speed (2.39 at defaults). */
export function tipStrength(p: PeelSupportParams): number {
    return (p.peelPressureRefNPerMm2 * p.tipHoldAreaMm2) / (Math.PI * 0.2 * 0.2);
}

export function contactArea(diameterMm: number): number {
    return Math.PI * (diameterMm / 2) * (diameterMm / 2);
}

/** Holding capacity (N) of one tip of the given contact diameter. */
export function tipCapacity(p: PeelSupportParams, diameterMm: number): number {
    return tipStrength(p) * contactArea(diameterMm);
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
