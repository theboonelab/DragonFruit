/**
 * Acceptance fixtures (SUPPORT-OVERVIEW.md §7), built as closed single-shell
 * triangle soups (world mm, Z up, outward normals by vertex winding). Shared by
 * the unit tests and `scripts/peel-support/make-fixtures.ts`, which writes them
 * to STL. Every fixture is a lathe (profile revolved about Z) or a prism (XZ
 * polygon extruded along Y) — single shells, so no internal faces.
 */

export interface Fixture {
    name: string;
    /** What the fixture must show (overview §7). */
    mustShow: string;
    positions: Float32Array;
}

type P2 = [number, number];

/**
 * Revolve a profile of (r, z) points about the Z axis. The profile runs from a point
 * on the axis to a point on the axis, counter-clockwise in the (r, z) half-plane
 * when the solid lies to its left (i.e. bottom first, outward along the bottom).
 */
export function lathe(profile: P2[], segments = 96, cx = 0, cy = 0): Float32Array {
    const tris: number[] = [];
    const ang = (i: number) => (2 * Math.PI * i) / segments;
    const pt = (p: P2, i: number): [number, number, number] => [cx + p[0] * Math.cos(ang(i)), cy + p[0] * Math.sin(ang(i)), p[1]];
    for (let j = 0; j < profile.length - 1; j++) {
        const a = profile[j], b = profile[j + 1];
        for (let i = 0; i < segments; i++) {
            const a0 = pt(a, i), a1 = pt(a, i + 1), b0 = pt(b, i), b1 = pt(b, i + 1);
            // Quad a0 a1 b1 b0; drop the degenerate half on the axis.
            if (a[0] > 1e-12) tris.push(...a0, ...b0, ...a1);
            if (b[0] > 1e-12) tris.push(...a1, ...b0, ...b1);
        }
    }
    return orientOutward(new Float32Array(tris));
}

/** Extrude a simple polygon in the XZ plane (any winding) along Y from y0 to y1. */
export function prismXZ(input: P2[], y0: number, y1: number): Float32Array {
    // Counter-clockwise in (x, z): sides and caps then wind the same way.
    let area = 0;
    for (let i = 0; i < input.length; i++) {
        const a = input[i], b = input[(i + 1) % input.length];
        area += a[0] * b[1] - b[0] * a[1];
    }
    const poly = area < 0 ? [...input].reverse() : input;
    const tris: number[] = [];
    const n = poly.length;
    for (let i = 0; i < n; i++) {
        const [x0, z0] = poly[i];
        const [x1, z1] = poly[(i + 1) % n];
        tris.push(x0, y0, z0, x1, y1, z1, x1, y0, z1);
        tris.push(x0, y0, z0, x0, y1, z0, x1, y1, z1);
    }
    // Caps: ear clipping of the polygon (simple, possibly concave).
    for (const [i, j, k] of earClip(poly)) {
        tris.push(poly[i][0], y0, poly[i][1], poly[j][0], y0, poly[j][1], poly[k][0], y0, poly[k][1]);
        tris.push(poly[i][0], y1, poly[i][1], poly[k][0], y1, poly[k][1], poly[j][0], y1, poly[j][1]);
    }
    return orientOutward(new Float32Array(tris));
}

function earClip(poly: P2[]): Array<[number, number, number]> {
    const idx = poly.map((_, i) => i);
    let area = 0;
    for (let i = 0; i < poly.length; i++) {
        const a = poly[i], b = poly[(i + 1) % poly.length];
        area += a[0] * b[1] - b[0] * a[1];
    }
    if (area < 0) idx.reverse();
    const out: Array<[number, number, number]> = [];
    const cross = (a: P2, b: P2, c: P2) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    const inside = (p: P2, a: P2, b: P2, c: P2) =>
        cross(a, b, p) >= -1e-12 && cross(b, c, p) >= -1e-12 && cross(c, a, p) >= -1e-12;
    let guard = 0;
    while (idx.length > 3 && guard++ < 10000) {
        let clipped = false;
        for (let i = 0; i < idx.length; i++) {
            const ia = idx[(i + idx.length - 1) % idx.length], ib = idx[i], ic = idx[(i + 1) % idx.length];
            const a = poly[ia], b = poly[ib], c = poly[ic];
            if (cross(a, b, c) <= 1e-12) continue;
            let ear = true;
            for (const o of idx) {
                if (o === ia || o === ib || o === ic) continue;
                if (inside(poly[o], a, b, c)) { ear = false; break; }
            }
            if (!ear) continue;
            out.push([ia, ib, ic]);
            idx.splice(i, 1);
            clipped = true;
            break;
        }
        if (!clipped) break;
    }
    if (idx.length === 3) out.push([idx[0], idx[1], idx[2]]);
    return out;
}

/** Signed volume (positive when normals face out). */
export function signedVolume(positions: Float32Array): number {
    let v = 0;
    for (let i = 0; i < positions.length; i += 9) {
        const ax = positions[i], ay = positions[i + 1], az = positions[i + 2];
        const bx = positions[i + 3], by = positions[i + 4], bz = positions[i + 5];
        const cx = positions[i + 6], cy = positions[i + 7], cz = positions[i + 8];
        v += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
    }
    return v / 6;
}

/** Flip every triangle when the shell came out inside-out. */
function orientOutward(positions: Float32Array): Float32Array {
    if (signedVolume(positions) >= 0) return positions;
    for (let i = 0; i < positions.length; i += 9) {
        for (let j = 0; j < 3; j++) {
            const t = positions[i + 3 + j];
            positions[i + 3 + j] = positions[i + 6 + j];
            positions[i + 6 + j] = t;
        }
    }
    return positions;
}

export function concatSoups(...soups: Float32Array[]): Float32Array {
    const out = new Float32Array(soups.reduce((n, s) => n + s.length, 0));
    let o = 0;
    for (const s of soups) { out.set(s, o); o += s.length; }
    return out;
}

/** Raised height used by the hanging fixtures (the app's auto-lift puts parts about this high). */
export const LIFT_MM = 5;

export function buildFixtures(): Fixture[] {
    const z = LIFT_MM;
    return [
        {
            name: 'flat-disc',
            mustShow: 'tips >= 1.5 x area / tip_hold_area; perimeter tips present; coverage holds',
            positions: lathe([[0, z], [10, z], [10, z + 2], [0, z + 2]]),
        },
        {
            name: 'offshoot',
            mustShow: "tips under the arm; balance margin >= 1 at every layer; removing the arm's tips fails the checker at the arm's layers",
            // 4 x 4 mm post from z=5 to 25, arm 16 mm along +X at z 15..18.
            positions: prismXZ([[0, z], [4, z], [4, z + 10], [20, z + 10], [20, z + 13], [4, z + 13], [4, z + 20], [0, z + 20]], -2, 2),
        },
        {
            name: 'bridge',
            mustShow: 'tip at mid-span; gaps <= 4 mm',
            // Two 3 mm posts on the plate, 12 mm gap between them, bridge slab z 10..12.
            positions: prismXZ([[0, 0], [3, 0], [3, 10], [15, 10], [15, 0], [18, 0], [18, 12], [0, 12]], -1.5, 1.5),
        },
        {
            name: 'arch',
            mustShow: 'tip at the lowest point at its first layer',
            // Posts on the plate; beam underside a V, lowest at x = 11 (z 8), 20.6 deg from level.
            positions: prismXZ([
                [0, 0], [3, 0], [3, 11], [11, 8], [19, 11], [19, 0], [22, 0], [22, 16],
                [19, 16], [19, 13], [11, 10], [3, 13], [3, 16], [0, 16],
            ], -1.5, 1.5),
        },
        {
            name: 'cap-on-stem',
            mustShow: 'tips under the cap beyond the neck',
            // Base disc on the plate, 1.2 mm stem, 45 deg flare (self-supporting) to a 16 mm cap.
            positions: lathe([[0, 0], [6, 0], [6, 2], [0.6, 2], [0.6, 8], [8, 15.4], [8, 17.4], [0, 17.4]]),
        },
        {
            name: 'cup',
            mustShow: 'suction warning; force uses full outline',
            // Raised cup, opening toward the film, no vent: floor z 5..7, wall 1.5 mm to z 20.
            positions: lathe([[0, z], [10, z], [10, z + 15], [8.5, z + 15], [8.5, z + 2], [0, z + 2]]),
        },
        {
            name: 'cone',
            mustShow: 'tips added up the slope as area grows; capacity margin >= 1 throughout',
            // Apex down at z = 5, 45 deg flank to r = 10 at z = 15.
            positions: lathe([[0, z], [10, z + 10], [0, z + 10]]),
        },
        {
            name: 'spike',
            mustShow: 'one tip on it',
            // Needle: apex at z = 5, 10 deg half-angle to r = 1, then a 1 mm cylinder to z = 15.
            positions: lathe([[0, z], [1, z + 1 / Math.tan((10 * Math.PI) / 180)], [1, z + 10], [0, z + 10]], 64),
        },
    ];
}

/** A typical ~50 mm part for the run-time check: a raised 50 mm sphere. */
export function buildTimingFixture(): Fixture {
    const r = 25;
    const profile: P2[] = [];
    const n = 48;
    for (let i = 0; i <= n; i++) {
        const a = -Math.PI / 2 + (Math.PI * i) / n;
        profile.push([Math.max(0, r * Math.cos(a)), LIFT_MM + r + r * Math.sin(a)]);
    }
    profile[0][0] = 0;
    profile[n][0] = 0;
    return { name: 'sphere50', mustShow: 'finishes in under 60 s', positions: lathe(profile, 96) };
}

/** Binary STL bytes for a soup (normals written from the winding). */
export function soupToStl(positions: Float32Array, header = 'dragonfruit peel-support fixture'): Uint8Array {
    const triCount = positions.length / 9;
    const buf = new ArrayBuffer(84 + triCount * 50);
    const view = new DataView(buf);
    const head = new TextEncoder().encode(header.slice(0, 80));
    new Uint8Array(buf, 0, head.length).set(head);
    view.setUint32(80, triCount, true);
    let o = 84;
    for (let t = 0; t < triCount; t++) {
        const p = t * 9;
        const ux = positions[p + 3] - positions[p], uy = positions[p + 4] - positions[p + 1], uz = positions[p + 5] - positions[p + 2];
        const vx = positions[p + 6] - positions[p], vy = positions[p + 7] - positions[p + 1], vz = positions[p + 8] - positions[p + 2];
        let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
        const len = Math.hypot(nx, ny, nz) || 1;
        nx /= len; ny /= len; nz /= len;
        view.setFloat32(o, nx, true); view.setFloat32(o + 4, ny, true); view.setFloat32(o + 8, nz, true);
        for (let j = 0; j < 9; j++) view.setFloat32(o + 12 + j * 4, positions[p + j], true);
        view.setUint16(o + 48, 0, true);
        o += 50;
    }
    return new Uint8Array(buf);
}

/** Parse binary STL bytes into a soup. */
export function stlToSoup(bytes: Uint8Array): Float32Array {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const triCount = view.getUint32(80, true);
    if (84 + triCount * 50 !== bytes.byteLength) throw new Error('stlToSoup: not a binary STL');
    const out = new Float32Array(triCount * 9);
    let o = 84;
    for (let t = 0; t < triCount; t++) {
        for (let j = 0; j < 9; j++) out[t * 9 + j] = view.getFloat32(o + 12 + j * 4, true);
        o += 50;
    }
    return out;
}
