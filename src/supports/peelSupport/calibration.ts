/**
 * Calibration plate (overview stage 5): one print that sets Support strength
 * (`tip_hold_area`) for this resin, with a bridge ladder for Max bridge span and an
 * arm ladder for Max overhang. Supports are part of the geometry (fixed tip count and
 * size), so the plate prints as-is with no auto-support. Overlapping shells are fine:
 * the app's slicer fills with non-zero winding (union).
 */
import { concatSoups, lathe, prismXZ } from './fixtures';

export const CAL = {
    /** Tips per disc and their contact diameter (the 0.4 mm reference tip). */
    tipsPerDisc: 4,
    tipContactMm: 0.4,
    /** Area one tip would have to hold for each disc to survive (mm²): disc area = 4 × this. */
    perTipAreasMm2: [4, 6, 8, 10, 12.5, 15, 20, 25],
    bridgeSpansMm: [2, 4, 6, 8, 10, 12],
    armLengthsMm: [1, 2, 3, 4, 5, 6],
    raftMm: 1.0,
    /** Underside of every disc, bridge and arm. */
    specimenZ: 6.0,
    discThicknessMm: 1.5,
    slabThicknessMm: 1.0,
    referenceLiftMmMin: 240,
} as const;

export interface CalDisc { index: number; perTipAreaMm2: number; areaMm2: number; diameterMm: number; x: number; y: number }
export interface CalBridge { index: number; spanMm: number; x0: number; x1: number; y: number }
export interface CalArm { index: number; lengthMm: number; xRoot: number; y: number }
export interface CalibrationPlate { positions: Float32Array; discs: CalDisc[]; bridges: CalBridge[]; arms: CalArm[]; marker: { x: number; y: number } }

function box(x0: number, x1: number, y0: number, y1: number, z0: number, z1: number): Float32Array {
    return prismXZ([[x0, z0], [x1, z0], [x1, z1], [x0, z1]], y0, y1);
}

export function buildCalibrationPlate(): CalibrationPlate {
    const soups: Float32Array[] = [];
    const z = CAL.specimenZ;
    const top = z + CAL.slabThicknessMm;
    const rTip = CAL.tipContactMm / 2;

    // Row A: discs on four 0.4 mm tips each, smallest at the marker end (left, −x).
    const yA = 15;
    const discs: CalDisc[] = [];
    const gap = 4;
    const diameters = CAL.perTipAreasMm2.map((a) => 2 * Math.sqrt((CAL.tipsPerDisc * a) / Math.PI));
    let x = -(diameters.reduce((s, d) => s + d, 0) + gap * (diameters.length - 1)) / 2;
    diameters.forEach((d, i) => {
        const cx = x + d / 2;
        const R = d / 2;
        discs.push({ index: i + 1, perTipAreaMm2: CAL.perTipAreasMm2[i], areaMm2: CAL.tipsPerDisc * CAL.perTipAreasMm2[i], diameterMm: d, x: cx, y: yA });
        soups.push(lathe([[0, z], [R, z], [R, z + CAL.discThicknessMm], [0, z + CAL.discThicknessMm]], 128, cx, yA));
        const rt = 0.55 * R;
        for (let t = 0; t < CAL.tipsPerDisc; t++) {
            const a = Math.PI / 4 + (t * 2 * Math.PI) / CAL.tipsPerDisc;
            // Column r 0.6 from inside the raft, cone to the 0.4 mm contact at the disc underside, 0.1 mm into the disc.
            soups.push(lathe([[0, CAL.raftMm - 0.5], [0.6, CAL.raftMm - 0.5], [0.6, z - 1.4], [rTip, z], [rTip, z + 0.1], [0, z + 0.1]], 24,
                cx + rt * Math.cos(a), yA + rt * Math.sin(a)));
        }
        x += d + gap;
    });
    const xA0 = discs[0].x - discs[0].diameterMm / 2 - 2;
    const xA1 = discs[discs.length - 1].x + discs[discs.length - 1].diameterMm / 2 + 2;
    const maxR = Math.max(...diameters) / 2;
    soups.push(box(xA0 - 6, xA1, yA - maxR - 1.5, yA + maxR + 1.5, 0, CAL.raftMm));
    // Orientation marker: a 3 mm cube at the small-disc end.
    const marker = { x: xA0 - 3.5, y: yA };
    soups.push(box(marker.x - 1.5, marker.x + 1.5, yA - 1.5, yA + 1.5, CAL.raftMm - 0.1, CAL.raftMm + 3));

    // Row B: bridge ladder, posts 2 mm wide, slab 3 mm wide and 1 mm thick, nothing under the span.
    const yB = -2, halfB = 1.5, post = 2;
    const bridges: CalBridge[] = [];
    const widthsB = CAL.bridgeSpansMm.map((s) => s + 2 * post);
    x = -(widthsB.reduce((s, w) => s + w, 0) + gap * (widthsB.length - 1)) / 2;
    CAL.bridgeSpansMm.forEach((span, i) => {
        const x0 = x, x1 = x + post + span + post;
        soups.push(box(x0, x0 + post, yB - halfB, yB + halfB, CAL.raftMm - 0.5, top));
        soups.push(box(x1 - post, x1, yB - halfB, yB + halfB, CAL.raftMm - 0.5, top));
        soups.push(box(x0 + post - 0.05, x1 - post + 0.05, yB - halfB, yB + halfB, z, top));
        bridges.push({ index: i + 1, spanMm: span, x0: x0 + post, x1: x1 - post, y: yB });
        x = x1 + gap;
    });
    soups.push(box(-widthsB.reduce((s, w) => s + w, 0) / 2 - gap * (widthsB.length - 1) / 2 - 2,
        widthsB.reduce((s, w) => s + w, 0) / 2 + gap * (widthsB.length - 1) / 2 + 2, yB - halfB - 2, yB + halfB + 2, 0, CAL.raftMm));

    // Row C: arm ladder, 3 mm posts with arms sticking out in +x.
    const yC = -16, halfC = 1.5, postC = 3, gapC = 5;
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
    // Raft strip under the posts only (the arms must hang free over the plate).
    soups.push(box(-totalC / 2 - 2, totalC / 2 + 2, yC - halfC - 2, yC + halfC + 2, 0, CAL.raftMm));

    return { positions: concatSoups(...soups), discs, bridges, arms, marker };
}

/** Support strength from the largest disc that stayed on its tips: area / tips × lift factor. */
export function supportStrengthFromDisc(areaMm2: number, liftSpeedMmMin: number): number {
    const f = Math.min(2, Math.max(0.5, liftSpeedMmMin / CAL.referenceLiftMmMin));
    return (areaMm2 / CAL.tipsPerDisc) * f;
}

/** Plain-language reading guide, with this plate's numbers. */
export function calibrationHowToRead(plate: CalibrationPlate): string {
    const L: string[] = [];
    L.push('# Calibration plate — how to read it');
    L.push('');
    L.push('Print `calibration-plate.stl` as it is: it carries its own supports. Do not add supports, do not hollow, keep it flat on the plate. Use the resin and material profile you want to calibrate, at its normal lift speed.');
    L.push('');
    L.push('The 3 mm cube marks the left end. Three rows, front to back as seen from the cube side:');
    L.push('');
    L.push('## Row 1 — discs (sets Support strength)');
    L.push('');
    L.push(`Each disc stands on ${CAL.tipsPerDisc} tips of ${CAL.tipContactMm} mm. Discs grow left to right. After the print, find the **largest disc still attached to all its tips**; read its Support strength below. If your lift speed is not 240 mm/min, multiply by (lift ÷ 240), kept between 0.5 and 2.`);
    L.push('');
    L.push('| Disc (from the cube) | Diameter mm | Support strength if it is the largest that held |');
    L.push('|---|---|---|');
    for (const d of plate.discs) L.push(`| ${d.index} | ${d.diameterMm.toFixed(1)} | ${d.perTipAreaMm2} |`);
    L.push('');
    L.push('All discs held → the true number is above the last one: keep the last value. Disc 1 failed → resin or exposure problem, not a support setting: fix exposure first.');
    L.push('');
    L.push('## Row 2 — bridges (sets Max bridge span)');
    L.push('');
    L.push('Bridges of rising span between two posts, nothing under them. **Max bridge span = the longest bridge whose underside is flat with no sag or strings.**');
    L.push('');
    L.push(`Spans left to right: ${plate.bridges.map((b) => `${b.spanMm} mm`).join(', ')}.`);
    L.push('');
    L.push('## Row 3 — arms (sets Max overhang)');
    L.push('');
    L.push('Arms sticking out from posts, nothing under them. **Max overhang = the longest arm whose tip edge is square and complete (no curl, no missing edge).**');
    L.push('');
    L.push(`Arm lengths left to right: ${plate.arms.map((a) => `${a.lengthMm} mm`).join(', ')}.`);
    L.push('');
    L.push('Enter the three numbers in the panel under Peel settings. Keep Safety factor at 1.5 unless the calibrated supports are still too many.');
    return `${L.join('\n')}\n`;
}
