/**
 * Fixed inputs the peel-aware run hands to the reused stock machinery (router,
 * merge/fan, sizing, bracing) — SUPPORT-OVERVIEW.md §11 "reads no stock auto-support
 * setting". Every value here is owned by the peel-aware code, so no stock
 * auto-support setting (hidden in the patched app) and no Support Studio preset can
 * change a peel-aware result.
 *
 * - `PEEL_STOCK_AUTO_SUPPORT`: a frozen copy of the built-in Medium preset's
 *   `autoSupport` block as of v0.3.3; `sizingPreset` is set per support style.
 *   A unit test compares it with the live built-in preset, so an upstream change
 *   shows up as a failing test on rebase instead of a silent change.
 * - `PEEL_SIZING_BANDS`: the factory sizing bands (Support Studio presets the user
 *   edited are not read).
 * - `PEEL_AUTO_BRACING`: the factory auto-bracing settings.
 */
import type { AutoSupportSettings, SizingBand } from '../autoSupport/settings';
import type { AutoBracingSettings } from '../autoBracing/settings';
import { getSettings, setSettings } from '../Settings/state';
import { setResolvedSizingBands } from '../autoSupport/parameterSizing';
import { STYLE_SPECS, type SupportStyle } from './params';

export const PEEL_STOCK_AUTO_SUPPORT: Readonly<AutoSupportSettings> = Object.freeze({
    enabled: true,
    minIslandAreaMm2: 0.02,
    tipInfluenceRadiusMm: 0.5,
    prioritizeIntersection: false,
    maxAttachmentsPerTrunk: 12,
    areaPerSupportMm2: 10,
    gridAreaThresholdMm2: 25,
    overhangSelfSupportAngleDeg: 45,
    sizeScale: 1,
    flatDensityBoost: 0.7,
    slopeRelaxFactor: 1.3,
    suctionAreaExponent: 0.15,
    coverageTargetPercent: 95,
    sizingPreset: 'structure',
    leafFanRadiusMm: 8,
    leafFanMaxAngleDeg: 45,
    tipContactMarginScale: 0.9,
    memberHostShaftRatio: 0.7,
    modelScaleEnabled: true,
    modelSizeFactorCap: 1.45,
    modelLoadFactorCap: 1.3,
    heightFactorCap: 1.35,
    debugSupportOriginColors: false,
    debugSkipAutoBracing: false,
    stabilizationEnabled: true,
    minimaReinforcementEnabled: true,
} as AutoSupportSettings);

const band = (shaftDiameterMm: number, tipContactDiameterMm: number, rootDiameterMm: number): SizingBand => ({
    shaftDiameterMm, tipContactDiameterMm, tipLengthMm: 2.5, tipPenetrationMm: 0,
    rootDiameterMm, rootDiskHeightMm: 0.5, rootConeHeightMm: 1.0,
});

export const PEEL_SIZING_BANDS: Readonly<Record<string, SizingBand>> = Object.freeze({
    detail: band(0.8, 0.22, 2.0),
    structure: band(1.0, 0.28, 2.0),
    anchor: band(1.4, 0.4, 2.3),
});

export const PEEL_AUTO_BRACING: Readonly<AutoBracingSettings> = Object.freeze({
    braceDiameterMm: 1,
    initialPattern: 'crossDiagonal',
    initialDistanceMm: 2,
    repeatingPattern: 'crossDiagonal',
    patternIntervalMm: 8,
    seedSpacingMm: 10,
    seedJitterMm: 1,
    maxBraceLengthMm: 10,
    debugSectionColorsEnabled: false,
    debugVoronoiSeedsEnabled: false,
    removeExistingBracing: true,
} as AutoBracingSettings);

/** The stock auto-support block a run of `style` sizes with. */
export function peelAutoSupportSettings(style: SupportStyle): AutoSupportSettings {
    return { ...PEEL_STOCK_AUTO_SUPPORT, sizingPreset: STYLE_SPECS[style].band };
}

/**
 * Install the fixed inputs on this thread for the length of a run: the settings
 * block the stock code reads (auto-support + auto-bracing replaced, the rest of the
 * app's support settings kept) and the factory sizing bands. Returns the undo.
 */
export function installPeelStockInputs(style: SupportStyle): () => void {
    const saved = getSettings();
    setSettings({ ...saved, autoSupport: peelAutoSupportSettings(style), autoBracing: { ...PEEL_AUTO_BRACING } });
    setResolvedSizingBands({ ...PEEL_SIZING_BANDS });
    return () => {
        setSettings(saved);
        setResolvedSizingBands(null);
    };
}

/** Switch the band the stock sizing reads (one placement of another style). */
export function selectStyleBand(style: SupportStyle): void {
    const s = getSettings();
    const want = STYLE_SPECS[style].band;
    if (s.autoSupport.sizingPreset === want) return;
    setSettings({ ...s, autoSupport: { ...s.autoSupport, sizingPreset: want } });
}
