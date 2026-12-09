/**
 * Calibration plate v2 (SUPPORT-OVERVIEW.md §11, replaces stage 5's plate): one print
 * that sets Support strength (`tip_hold_area`) per style for this resin — one row of 8
 * discs per style, each disc on 4 tips with that style's built tip and column — plus a
 * bridge ladder for Max bridge span and an arm ladder for Max overhang. Supports are part
 * of the geometry (fixed tip count and size), so the plate prints as-is with no
 * auto-support. Overlapping shells are fine: the app's slicer fills with non-zero winding.
 */
import { concatSoups, lathe, prismXZ } from './fixtures';
import { defaultTipHoldArea, STYLE_SPECS, type SupportStyle } from './params';

export const CAL = {
    tipsPerDisc: 4,
    /** Disc area = tipsPerDisc × factor × the style's default Support strength. */
    factors: [0.4, 0.6, 0.8, 1, 1.25, 1.5, 2, 2.5],
    /** Disc rows, back to front; the tally bars at each row's left end: fine 1, standard 2, thick 3. */
    rows: ['thick', 'standard', 'fine'] as readonly SupportStyle[],
    bars: { fine: 1, standard: 2, thick: 3 } as Readonly<Record<SupportStyle, number>>,
    /** Cone from the column to the contact (the app's tip length). */
    tipLengthMm: 2.5,
    tipSegments: 48,
    bridgeSpansMm: [2, 4, 6, 8, 10, 12],
    armLengthsMm: [1, 2, 3, 4, 5, 6],
    raftMm: 1.0,
    /** Underside of every disc, bridge and arm. */
    specimenZ: 6.0,
    discThicknessMm: 1.5,
    slabThicknessMm: 1.0,
    referenceLiftMmMin: 240,
    /** Whole plate at most this (the printer's plate is 132 × 80 mm). */
    maxXMm: 125,
    maxYMm: 75,
} as const;

export interface CalDisc {
    style: SupportStyle;
    /** 1..8 from the row's marked (left) end. */
    index: number;
    factor: number;
    /** Support strength this disc reads off when it is the largest that held (mm², at 240 mm/min). */
    supportStrengthMm2: number;
    areaMm2: number;
    diameterMm: number;
    tipDiameterMm: number;
    shaftDiameterMm: number;
    x: number;
    y: number;
    tips: Array<{ x: number; y: number }>;
}
export interface CalRow { style: SupportStyle; bars: number; y: number; xLeft: number; xRight: number }
export interface CalBridge { index: number; spanMm: number; x0: number; x1: number; y: number }
export interface CalArm { index: number; lengthMm: number; xRoot: number; y: number }
export interface CalibrationPlate {
    positions: Float32Array;
    rows: CalRow[];
    discs: CalDisc[];
    bridges: CalBridge[];
    arms: CalArm[];
}

function box(x0: number, x1: number, y0: number, y1: number, z0: number, z1: number): Float32Array {
    return prismXZ([[x0, z0], [x1, z0], [x1, z1], [x0, z1]], y0, y1);
}

const GAP = 3;
const ROW_GAP = 3;
const MARGIN = 1.5;
/** Room at each strip's left end for its mark. */
const MARK_ROOM = 7;

/** Tally bars at a strip's left end: 0.8 mm wide, 4 mm long, 2 mm proud of the raft. */
function bars(n: number, xLeft: number, y: number): Float32Array[] {
    const out: Float32Array[] = [];
    for (let i = 0; i < n; i++) {
        const x0 = xLeft + 1 + i * 1.6;
        out.push(box(x0, x0 + 0.8, y - 2, y + 2, CAL.raftMm - 0.1, CAL.raftMm + 2));
    }
    return out;
}

function discRowHalfHeight(style: SupportStyle): number {
    const A = defaultTipHoldArea(style);
    const dMax = 2 * Math.sqrt((CAL.tipsPerDisc * CAL.factors[CAL.factors.length - 1] * A) / Math.PI);
    return dMax / 2 + MARGIN;
}

function discRow(style: SupportStyle, y: number, soups: Float32Array[], discs: CalDisc[]): CalRow {
    const z = CAL.specimenZ;
    const spec = STYLE_SPECS[style];
    const A = defaultTipHoldArea(style);
    const rTip = spec.builtContactMm / 2;
    const rShaft = spec.shaftMm / 2;
    const diameters = CAL.factors.map((f) => 2 * Math.sqrt((CAL.tipsPerDisc * f * A) / Math.PI));
    const width = diameters.reduce((s, d) => s + d, 0) + GAP * (diameters.length - 1);
    let x = -width / 2;
    diameters.forEach((d, i) => {
        const R = d / 2;
        const cx = x + R;
        const rt = 0.55 * R;
        const tips: Array<{ x: number; y: number }> = [];
        soups.push(lathe([[0, z], [R, z], [R, z + CAL.discThicknessMm], [0, z + CAL.discThicknessMm]], 128, cx, y));
        for (let t = 0; t < CAL.tipsPerDisc; t++) {
            const a = Math.PI / 4 + (t * 2 * Math.PI) / CAL.tipsPerDisc;
            const tx = cx + rt * Math.cos(a), ty = y + rt * Math.sin(a);
            tips.push({ x: tx, y: ty });
            // Column from inside the raft, cone to the style's built contact at the disc underside, 0.1 mm into the disc.
            soups.push(lathe([
                [0, CAL.raftMm - 0.5], [rShaft, CAL.raftMm - 0.5], [rShaft, z - CAL.tipLengthMm],
                [rTip, z], [rTip, z + 0.1], [0, z + 0.1],
            ], CAL.tipSegments, tx, ty));
        }
        discs.push({
            style, index: i + 1, factor: CAL.factors[i], supportStrengthMm2: CAL.factors[i] * A,
            areaMm2: CAL.tipsPerDisc * CAL.factors[i] * A, diameterMm: d,
            tipDiameterMm: spec.builtContactMm, shaftDiameterMm: spec.shaftMm, x: cx, y, tips,
        });
        x += d + GAP;
    });
    const xLeft = -width / 2 - MARK_ROOM, xRight = width / 2 + 2;
    const half = discRowHalfHeight(style);
    soups.push(box(xLeft, xRight, y - half, y + half, 0, CAL.raftMm));
    soups.push(...bars(CAL.bars[style], xLeft, y));
    return { style, bars: CAL.bars[style], y, xLeft, xRight };
}

/** A 3 mm cube on a strip's left end (bridge and arm rows). */
function cube(xLeft: number, y: number): Float32Array {
    return box(xLeft + 1.5, xLeft + 4.5, y - 1.5, y + 1.5, CAL.raftMm - 0.1, CAL.raftMm + 3);
}

export function buildCalibrationPlate(): CalibrationPlate {
    const soups: Float32Array[] = [];
    const discs: CalDisc[] = [];
    const rows: CalRow[] = [];
    const z = CAL.specimenZ;
    const top = z + CAL.slabThicknessMm;

    const halfB = 1.5, post = 2, halfC = 1.5, postC = 3, gapC = 5;
    const stripHalfB = halfB + 2, stripHalfC = halfC + 2;
    const halves = [...CAL.rows.map(discRowHalfHeight), stripHalfB, stripHalfC];
    const total = halves.reduce((s, h) => s + 2 * h, 0) + ROW_GAP * (halves.length - 1);
    // Row centres, back (+y) to front.
    let edge = total / 2;
    const centres = halves.map((h) => { const c = edge - h; edge -= 2 * h + ROW_GAP; return c; });

    CAL.rows.forEach((style, i) => rows.push(discRow(style, centres[i], soups, discs)));

    // Bridge ladder: posts 2 mm wide, slab 3 mm wide and 1 mm thick, nothing under the span.
    const yB = centres[CAL.rows.length];
    const bridges: CalBridge[] = [];
    const widthsB = CAL.bridgeSpansMm.map((s) => s + 2 * post);
    const totalB = widthsB.reduce((s, w) => s + w, 0) + 4 * (widthsB.length - 1);
    let x = -totalB / 2;
    CAL.bridgeSpansMm.forEach((span, i) => {
        const x0 = x, x1 = x + post + span + post;
        soups.push(box(x0, x0 + post, yB - halfB, yB + halfB, CAL.raftMm - 0.5, top));
        soups.push(box(x1 - post, x1, yB - halfB, yB + halfB, CAL.raftMm - 0.5, top));
        soups.push(box(x0 + post - 0.05, x1 - post + 0.05, yB - halfB, yB + halfB, z, top));
        bridges.push({ index: i + 1, spanMm: span, x0: x0 + post, x1: x1 - post, y: yB });
        x = x1 + 4;
    });
    soups.push(box(-totalB / 2 - MARK_ROOM, totalB / 2 + 2, yB - stripHalfB, yB + stripHalfB, 0, CAL.raftMm));
    soups.push(cube(-totalB / 2 - MARK_ROOM, yB));

    // Arm ladder: 3 mm posts with arms sticking out in +x; raft under the posts only.
    const yC = centres[CAL.rows.length + 1];
    const arms: CalArm[] = [];
    const widthsC = CAL.armLengthsMm.map((l) => postC + l);
    const totalC = widthsC.reduce((s, w) => s + w, 0) + gapC * (widthsC.length - 1);
    x = -totalC / 2;
    CAL.armLengthsMm.forEach((len, i) => {
        soups.push(box(x, x + postC, yC - halfC, yC + halfC, CAL.raftMm - 0.5, top));
        soups.push(box(x + postC - 0.05, x + postC + len, yC - halfC, yC + halfC, z, top));
        arms.push({ index: i + 1, lengthMm: len, xRoot: x + postC, y: yC });
        x += postC + len + gapC;
    });
    soups.push(box(-totalC / 2 - MARK_ROOM, totalC / 2 + 2, yC - stripHalfC, yC + stripHalfC, 0, CAL.raftMm));
    soups.push(cube(-totalC / 2 - MARK_ROOM, yC));

    return { positions: concatSoups(...soups), rows, discs, bridges, arms };
}

/** Support strength from the largest disc that stayed on its tips: area / tips × lift factor. */
export function supportStrengthFromDisc(areaMm2: number, liftSpeedMmMin: number): number {
    const f = Math.min(2, Math.max(0.5, liftSpeedMmMin / CAL.referenceLiftMmMin));
    return (areaMm2 / CAL.tipsPerDisc) * f;
}

const STYLE_TITLE: Record<SupportStyle, string> = { thick: 'Thick', standard: 'Standard', fine: 'Fine' };
const round2 = (v: number) => Math.round(v * 100) / 100;

/** Plain-language reading guide, with this plate's numbers. */
export function calibrationHowToRead(plate: CalibrationPlate): string {
    const L: string[] = [];
    L.push('# Calibration plate v2 — how to read it');
    L.push('');
    L.push('Print `calibration-plate.stl` as it is: it carries its own supports. Do not add supports, do not hollow, keep it flat on the plate. Use the resin and material profile you want to calibrate, at its normal lift speed.');
    L.push('');
    L.push('The plate has five strips. Each strip has a mark at its left end; everything on a strip grows from left to right.');
    L.push('');
    L.push('| Strip (back to front) | Mark at the left end | Sets |');
    L.push('|---|---|---|');
    for (const r of plate.rows) L.push(`| ${STYLE_TITLE[r.style]} discs | ${r.bars} bar${r.bars > 1 ? 's' : ''} | Support strength — ${r.style} |`);
    L.push('| Bridges | cube | Max bridge span |');
    L.push('| Arms | cube | Max overhang |');
    L.push('');
    for (const r of plate.rows) {
        const row = plate.discs.filter((d) => d.style === r.style);
        L.push(`## ${STYLE_TITLE[r.style]} discs (${r.bars} bar${r.bars > 1 ? 's' : ''}) — sets Support strength — ${r.style}`);
        L.push('');
        L.push(`Each disc stands on ${CAL.tipsPerDisc} ${r.style} tips (${row[0].tipDiameterMm.toFixed(2)} mm contact on ${row[0].shaftDiameterMm} mm columns, as the app builds them). Find the **largest disc still attached to all ${CAL.tipsPerDisc} of its tips** and enter its number as Support strength — ${r.style}.`);
        L.push('');
        L.push('| Disc (from the bars) | Diameter mm | Support strength if it is the largest that held |');
        L.push('|---|---|---|');
        for (const d of row) L.push(`| ${d.index} | ${d.diameterMm.toFixed(1)} | ${round2(d.supportStrengthMm2)} |`);
        L.push('');
    }
    L.push('All discs of a row held → the true number is above the last one: enter the last value. Disc 1 of a row failed → resin or exposure problem, not a support setting: fix exposure first. If your lift speed is not 240 mm/min, multiply each number by (lift ÷ 240), kept between 0.5 and 2.');
    L.push('');
    L.push('## Bridges (cube) — sets Max bridge span');
    L.push('');
    L.push('Bridges of rising span between two posts, nothing under them. **Max bridge span = the longest bridge whose underside is flat with no sag or strings.**');
    L.push('');
    L.push(`Spans left to right: ${plate.bridges.map((b) => `${b.spanMm} mm`).join(', ')}.`);
    L.push('');
    L.push('## Arms (cube) — sets Max overhang');
    L.push('');
    L.push('Arms sticking out from posts, nothing under them. **Max overhang = the longest arm whose tip edge is square and complete (no curl, no missing edge).**');
    L.push('');
    L.push(`Arm lengths left to right: ${plate.arms.map((a) => `${a.lengthMm} mm`).join(', ')}.`);
    L.push('');
    L.push('## Enter the numbers');
    L.push('');
    L.push('In the Auto Supports panel open Peel settings and enter the three Support strength numbers, Max bridge span and Max overhang. **Then set Hold to Medium** (the app never switches it for you).');
    return `${L.join('\n')}\n`;
}
