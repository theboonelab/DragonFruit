/**
 * Rigid-body load sharing over a body's anchors (SUPPORT-OVERVIEW.md §3 P6):
 * the unique linear stress field σ = F/A + β·x + γ·y balancing the force and both
 * moments, with each anchor's own inertia j keeping D > 0. Planner side.
 */

export interface AnchorSums {
    /** Σa, Σa·X, Σa·Y, Σa·X², Σa·Y², Σa·X·Y, Σj (absolute coordinates). */
    A: number; Sx: number; Sy: number; Sxx: number; Syy: number; Sxy: number; J: number;
}

export function emptySums(): AnchorSums {
    return { A: 0, Sx: 0, Sy: 0, Sxx: 0, Syy: 0, Sxy: 0, J: 0 };
}

export function addAnchor(s: AnchorSums, a: number, x: number, y: number, j: number): void {
    s.A += a; s.Sx += a * x; s.Sy += a * y; s.Sxx += a * x * x; s.Syy += a * y * y; s.Sxy += a * x * y; s.J += j;
}

export function tipInertia(a: number): number {
    return (a * a) / (4 * Math.PI);
}

export function pixelInertia(a: number): number {
    return (a * a) / 12;
}

export interface StressField {
    /** Uniform part F/A, slopes β, γ, and the anchor centroid. */
    f0: number; beta: number; gamma: number; cx: number; cy: number;
}

/** Linear stress field for load F at (xf, yf); null when there are no anchors. */
export function stressField(s: AnchorSums, F: number, xf: number, yf: number): StressField | null {
    if (s.A <= 0) return null;
    const cx = s.Sx / s.A, cy = s.Sy / s.A;
    const ixx = s.Syy - s.A * cy * cy + s.J;
    const iyy = s.Sxx - s.A * cx * cx + s.J;
    const ixy = s.Sxy - s.A * cx * cy;
    const det = ixx * iyy - ixy * ixy;
    const ex = xf - cx, ey = yf - cy;
    if (!(det > 0)) return { f0: F / s.A, beta: 0, gamma: 0, cx, cy };
    return {
        f0: F / s.A,
        beta: (F * (ex * ixx - ey * ixy)) / det,
        gamma: (F * (ey * iyy - ex * ixy)) / det,
        cx, cy,
    };
}

export function stressAt(f: StressField, x: number, y: number): number {
    return f.f0 + f.beta * (x - f.cx) + f.gamma * (y - f.cy);
}

/** Peak stress on a round tip of diameter d centred at (x, y): its edge. */
export function tipPeakStress(f: StressField, x: number, y: number, d: number): number {
    return stressAt(f, x, y) + (d / 2) * Math.hypot(f.beta, f.gamma);
}
