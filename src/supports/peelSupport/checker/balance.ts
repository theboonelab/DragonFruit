/**
 * Balance margin (DEFINITIONS.md rule (f), overview §3 P6): the design pull at the
 * load point spread over the anchors as a rigid plate in bending.
 */

/** A tip anchor: position, built contact diameter, and its strength limit (N/mm² of contact). */
export interface BalanceTip { x: number; y: number; d: number; limit: number }

/** Plate pixels of one region: moments over the pixel centres, and its row runs as (y, first x, last x) centre triples. */
export interface BalancePlate {
    n: number;
    sx: number; sy: number;
    sxx: number; syy: number; sxy: number;
    runs: number[];
}

export interface BalanceResult {
    /** 1 / max u; +∞ when no anchor is in tension; 0 when there are no anchors. */
    margin: number;
    maxU: number;
    /** The anchor with the largest u (the load point's fallback when there are no anchors). */
    worstX: number;
    worstY: number;
    beta: number;
    gamma: number;
    /** σ_i of each tip, in input order (before the (d/2)·|∇σ| edge term). */
    sigmaTips: number[];
}

export function balance(
    tips: BalanceTip[],
    plates: BalancePlate[],
    pxMm: number,
    loadX: number,
    loadY: number,
    fDesign: number,
    greenNPerMm2: number,
): BalanceResult {
    const pa = pxMm * pxMm;
    const pj = (pa * pa) / 12;
    let A = 0, Sx = 0, Sy = 0, Sxx = 0, Syy = 0, Sxy = 0, J = 0;
    for (const t of tips) {
        const a = Math.PI * (t.d / 2) * (t.d / 2);
        A += a; Sx += a * t.x; Sy += a * t.y;
        Sxx += a * t.x * t.x; Syy += a * t.y * t.y; Sxy += a * t.x * t.y;
        J += (a * a) / (4 * Math.PI);
    }
    for (const p of plates) {
        A += pa * p.n; Sx += pa * p.sx; Sy += pa * p.sy;
        Sxx += pa * p.sxx; Syy += pa * p.syy; Sxy += pa * p.sxy;
        J += pj * p.n;
    }
    if (A <= 0) {
        return { margin: 0, maxU: Infinity, worstX: loadX, worstY: loadY, beta: 0, gamma: 0, sigmaTips: [] };
    }
    const cx = Sx / A, cy = Sy / A;
    const Ixx = Syy - A * cy * cy + J;
    const Iyy = Sxx - A * cx * cx + J;
    const Ixy = Sxy - A * cx * cy;
    const D = Ixx * Iyy - Ixy * Ixy;
    const ex = loadX - cx, ey = loadY - cy;
    const beta = (fDesign * (ex * Ixx - ey * Ixy)) / D;
    const gamma = (fDesign * (ey * Iyy - ex * Ixy)) / D;
    const base = fDesign / A;
    const grad = Math.hypot(beta, gamma);

    let maxU = 0, worstX = loadX, worstY = loadY;
    const sigmaTips: number[] = [];
    for (const t of tips) {
        const s = base + beta * (t.x - cx) + gamma * (t.y - cy);
        sigmaTips.push(s);
        const u = (s + (t.d / 2) * grad) / t.limit;
        if (u > maxU) { maxU = u; worstX = t.x; worstY = t.y; }
    }
    // σ is linear in the pixel centre, so a run's maximum is at one of its ends.
    for (const p of plates) {
        const r = p.runs;
        for (let i = 0; i < r.length; i += 3) {
            const y = r[i];
            for (const x of [r[i + 1], r[i + 2]]) {
                const u = (base + beta * (x - cx) + gamma * (y - cy)) / greenNPerMm2;
                if (u > maxU) { maxU = u; worstX = x; worstY = y; }
            }
        }
    }
    return { margin: maxU > 0 ? 1 / maxU : Infinity, maxU, worstX, worstY, beta, gamma, sigmaTips };
}
