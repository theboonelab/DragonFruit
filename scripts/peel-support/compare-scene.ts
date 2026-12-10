/**
 * Compare a scene's own supports (e.g. placed by hand) with what the peel-aware planner places on
 * the same model in the same pose, headless. Both are scored by the same checker and by spacing
 * and balance numbers computed here.
 *
 *   node --import tsx --import ./scripts/test-unit/register.mjs scripts/peel-support/compare-scene.ts <scene.voxl> <outDir>
 *       [--level=medium] [--style=fine] [--lift=<mm/min>] [--layer=<mm>]
 *
 * Lift speed and layer height default to the scene's first material. Writes <outDir>/compare.json
 * and <outDir>/compare.svg; prints a table.
 *
 * Per layer k (pull = that layer's cross-section, anchors = tips at or below its top):
 *   offsetMm  = distance from the layer's area centroid (where the peel pull acts) to the
 *               area-weighted centroid of the attached tips;
 *   overload  = peak tip stress ÷ mean tip stress under the rigid-body field of balance.ts
 *               (1 = every tip carries its fair share; 3 = the worst tip carries 3×).
 * Spacing: nearest-neighbour distance between tip contacts (3D); gap = for every underside pixel
 * (lit in layer k, not in k−1), the distance to the nearest tip.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as THREE from 'three';
import { accelerateGeometry, initializeBVH } from '../../src/utils/bvh';
import { createDefaultSettings } from '../../src/supports/Settings/types';
import { setSettings } from '../../src/supports/Settings/state';
import { clearHistory } from '../../src/history/historyStore';
import { getSnapshot, loadFromImportFormat, resetKickstandsInState, resetStore } from '../../src/supports/state';
import { registerSupportHistoryHandlers } from '../../src/supports/history/useSupportHistoryHandlers';
import { setModelMesh } from '../../src/supports/autoSupport/meshStore';
import { registerMeshForAutoBrace } from '../../src/supports/autoBracing/meshGeometryStore';
import { parseVoxlAuto } from '../../src/features/scene/voxl/codec';
import { quaternionFromGlobalEuler } from '../../src/utils/rotation';
import { stlToSoup } from '../../src/supports/peelSupport/fixtures';
import { normalizePeelSupportParams, type HoldLevel, type PeelSupportParams, type SupportStyle } from '../../src/supports/peelSupport/params';
import { rasterizeSoup, type LayerStack } from '../../src/supports/peelSupport/layerStack';
import { tipsFromSupportState, type SupportTip } from '../../src/supports/peelSupport/tips';
import { checkerTips, computePeelSupportPlan } from '../../src/supports/peelSupport/peelPlan';
import { checkerSummary, runChecker, type CheckerReport } from '../../src/supports/peelSupport/checker/checker';
import { addAnchor, emptySums, stressField, tipInertia, tipPeakStress } from '../../src/supports/peelSupport/balance';
import type { DragonfruitImportFormat } from '../../src/supports/types';

const args = process.argv.slice(2);
const pos = args.filter((a) => !a.startsWith('--'));
const opt = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
if (pos.length < 2) {
    console.error('usage: compare-scene.ts <scene.voxl> <outDir> [--level=medium] [--style=fine] [--lift=mm/min] [--layer=mm]');
    process.exit(2);
}
const scenePath = resolve(pos[0]);
const outDir = resolve(pos[1]);
const level = (opt('level') ?? 'medium') as HoldLevel;
const style = (opt('style') ?? 'fine') as SupportStyle;

/** Model soup in world coordinates: minus its bbox centre, then extrinsic XYZ rotation, scale, translation. */
function worldSoup(stl: Uint8Array, t: { position: THREE.Vector3Like; rotation: THREE.Vector3Like; scale: THREE.Vector3Like }): Float32Array {
    const p = stlToSoup(stl).slice();
    const b = new THREE.Box3();
    const v = new THREE.Vector3();
    for (let i = 0; i < p.length; i += 3) b.expandByPoint(v.set(p[i], p[i + 1], p[i + 2]));
    const c = b.getCenter(new THREE.Vector3());
    const m = new THREE.Matrix4().compose(
        new THREE.Vector3(t.position.x, t.position.y, t.position.z),
        quaternionFromGlobalEuler(t.rotation),
        new THREE.Vector3(t.scale.x, t.scale.y, t.scale.z),
    );
    for (let i = 0; i < p.length; i += 3) {
        v.set(p[i] - c.x, p[i + 1] - c.y, p[i + 2] - c.z).applyMatrix4(m);
        p[i] = v.x; p[i + 1] = v.y; p[i + 2] = v.z;
    }
    return p;
}

function setup(modelId: string, positions: Float32Array) {
    initializeBVH();
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions.slice(), 3));
    geometry.computeVertexNormals();
    accelerateGeometry(geometry);
    resetStore();
    resetKickstandsInState();
    clearHistory();
    const disposeHistory = registerSupportHistoryHandlers();
    setSettings(createDefaultSettings());
    const mesh = new THREE.Mesh(geometry);
    mesh.updateMatrixWorld(true);
    setModelMesh(modelId, mesh);
    registerMeshForAutoBrace(modelId, geometry, mesh.matrixWorld);
    return { mesh, dispose: () => { setModelMesh(modelId, null); disposeHistory(); } };
}

interface LayerRow { k: number; z: number; areaMm2: number; loadX: number; loadY: number; tipX: number | null; tipY: number | null; tips: number; offsetMm: number | null; overload: number | null; balanceMargin: number | null }

function layerArea(s: LayerStack, k: number) {
    const px = s.pxMm, pa = px * px, r = s.runs[k];
    let A = 0, sx = 0, sy = 0;
    for (let i = 0; i < r.length; i += 3) {
        const n = r[i + 2] - r[i + 1];
        const y = s.originYMaxMm - (r[i] + 0.5) * px;
        A += n * pa; sx += n * pa * (s.originXMm + px * (r[i + 1] + r[i + 2]) / 2); sy += n * pa * y;
    }
    return { A, x: A > 0 ? sx / A : 0, y: A > 0 ? sy / A : 0 };
}

/** Underside pixels: lit in layer k, not lit in layer k−1 (all of layer 0). */
function undersidePoints(s: LayerStack): { x: number; y: number; z: number }[] {
    const out: { x: number; y: number; z: number }[] = [];
    let prev = new Uint8Array(s.width * s.height);
    for (let k = 0; k < s.layerCount; k++) {
        const cur = new Uint8Array(s.width * s.height);
        const r = s.runs[k];
        const z = s.zBaseMm + k * s.layerHeightMm;
        for (let i = 0; i < r.length; i += 3) {
            for (let c = r[i + 1]; c < r[i + 2]; c++) {
                const idx = r[i] * s.width + c;
                cur[idx] = 1;
                if (!prev[idx]) out.push({ x: s.originXMm + (c + 0.5) * s.pxMm, y: s.originYMaxMm - (r[i] + 0.5) * s.pxMm, z });
            }
        }
        prev = cur;
    }
    return out;
}

const quant = (xs: number[], q: number) => {
    if (xs.length === 0) return null;
    const a = [...xs].sort((p, r) => p - r);
    return a[Math.min(a.length - 1, Math.floor(q * (a.length - 1) + 0.5))];
};

function analyse(name: string, tips: SupportTip[], stack: LayerStack, under: { x: number; y: number; z: number }[], report: CheckerReport) {
    const t = tips.map((p) => ({ ...p, a: Math.PI * p.contactDiameterMm ** 2 / 4 }));
    // Spacing.
    const nn = t.map((p, i) => Math.min(...t.filter((_, j) => j !== i).map((q) => Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z))));
    const mean = nn.reduce((s, x) => s + x, 0) / Math.max(1, nn.length);
    const sd = Math.sqrt(nn.reduce((s, x) => s + (x - mean) ** 2, 0) / Math.max(1, nn.length));
    const within2 = t.map((p) => t.filter((q) => q !== p && Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z) < 2).length);
    const gaps = under.map((u) => Math.min(...t.map((p) => Math.hypot(u.x - p.x, u.y - p.y, u.z - p.z))));
    // Balance per layer.
    const marginByLayer = new Map(report.perLayer.map((r) => [r.layer, r.balanceMargin]));
    const layers: LayerRow[] = [];
    const sorted = [...t].sort((p, q) => p.z - q.z);
    for (let k = 0; k < stack.layerCount; k++) {
        const top = stack.zBaseMm + (k + 1) * stack.layerHeightMm;
        const L = layerArea(stack, k);
        if (L.A <= 0) continue;
        const att = sorted.filter((p) => p.z <= top + 1e-6);
        const s = emptySums();
        for (const p of att) addAnchor(s, p.a, p.x, p.y, tipInertia(p.a));
        const f = stressField(s, 1, L.x, L.y);
        let overload: number | null = null, offset: number | null = null;
        if (f) {
            overload = Math.max(...att.map((p) => tipPeakStress(f, p.x, p.y, p.contactDiameterMm))) / f.f0;
            offset = Math.hypot(L.x - f.cx, L.y - f.cy);
        }
        layers.push({
            k, z: stack.zBaseMm + (k + 0.5) * stack.layerHeightMm, areaMm2: L.A, loadX: L.x, loadY: L.y,
            tipX: f?.cx ?? null, tipY: f?.cy ?? null, tips: att.length, offsetMm: offset, overload,
            balanceMargin: marginByLayer.get(k) ?? null,
        });
    }
    // Area-weighted over layers (bigger layers pull harder), only layers with ≥ 1 attached tip.
    const withTips = layers.filter((l) => l.overload !== null);
    const wsum = withTips.reduce((s, l) => s + l.areaMm2, 0);
    const wOver = withTips.reduce((s, l) => s + l.areaMm2 * (l.overload as number), 0) / Math.max(1e-9, wsum);
    const wOff = withTips.reduce((s, l) => s + l.areaMm2 * (l.offsetMm as number), 0) / Math.max(1e-9, wsum);
    const worst = withTips.reduce<LayerRow | null>((w, l) => (w === null || (l.overload as number) > (w.overload as number) ? l : w), null);
    const peakForce = report.perLayer.reduce((w, r) => (r.forceN > w.forceN ? r : w), report.perLayer[0]);
    const atPeak = layers.find((l) => l.k === peakForce?.layer) ?? null;
    const diam = Object.fromEntries([...t.reduce((m, p) => m.set(p.contactDiameterMm.toFixed(2), (m.get(p.contactDiameterMm.toFixed(2)) ?? 0) + 1), new Map<string, number>())].sort());
    return {
        name,
        tips: t.length,
        supports: new Set(t.map((p) => p.entityId)).size,
        tipDiameters: diam,
        totalTipAreaMm2: t.reduce((s, p) => s + p.a, 0),
        spacing: {
            nnMin: quant(nn, 0), nnMedian: quant(nn, 0.5), nnMax: quant(nn, 1), nnCv: mean > 0 ? sd / mean : null,
            tipsWithNeighbourUnder1mm: nn.filter((x) => x < 1).length,
            maxTipsWithin2mm: Math.max(0, ...within2), meanTipsWithin2mm: within2.reduce((s, x) => s + x, 0) / Math.max(1, within2.length),
            undersideGapMedian: quant(gaps, 0.5), undersideGapP95: quant(gaps, 0.95), undersideGapMax: quant(gaps, 1),
        },
        balance: {
            areaWeightedOverload: wOver, areaWeightedOffsetMm: wOff,
            worstOverload: worst ? { value: worst.overload, z: worst.z, offsetMm: worst.offsetMm, tips: worst.tips } : null,
            atPeakForce: atPeak ? { z: atPeak.z, forceN: peakForce.forceN, overload: atPeak.overload, offsetMm: atPeak.offsetMm, tips: atPeak.tips } : null,
            layersOverload2: withTips.filter((l) => (l.overload as number) >= 2).length,
            layers: withTips.length,
        },
        checker: {
            ok: report.ok, counts: report.counts, unsatisfiable: report.unsatisfiable.length,
            minCapacityMargin: report.minCapacityMargin, minBalanceMargin: report.minBalanceMargin, minNeckMargin: report.minNeckMargin,
            violations: report.violations.map((v) => ({ rule: v.rule, z: v.z, x: v.x, y: v.y, text: v.text })),
            text: checkerSummary(report),
        },
        tipList: t.map((p) => ({ x: p.x, y: p.y, z: p.z, d: p.contactDiameterMm, type: p.typeId })),
        layers,
    };
}

type Result = ReturnType<typeof analyse>;

function svg(results: Result[], stack: LayerStack, under: { x: number; y: number; z: number }[]): string {
    const xs = under.map((u) => u.x), ys = under.map((u) => u.y);
    const minX = Math.min(...xs) - 1, maxX = Math.max(...xs) + 1, minY = Math.min(...ys) - 1, maxY = Math.max(...ys) + 1;
    const zMin = stack.zBaseMm, zMax = stack.zBaseMm + stack.layerCount * stack.layerHeightMm;
    const S = Math.min(420 / (maxX - minX), 420 / (maxY - minY));
    const PW = (maxX - minX) * S, PH = (maxY - minY) * S;
    const zc = (z: number) => {
        const u = Math.max(0, Math.min(1, (z - zMin) / Math.max(1e-9, zMax - zMin)));
        return `hsl(${Math.round(240 - 240 * u)},75%,48%)`;
    };
    // Underside: lowest z per 0.5 mm cell.
    const cell = 0.5, cells = new Map<string, number>();
    for (const u of under) {
        const key = `${Math.floor(u.x / cell)},${Math.floor(u.y / cell)}`;
        if (!cells.has(key) || (cells.get(key) as number) > u.z) cells.set(key, u.z);
    }
    const parts: string[] = [];
    const W = results.length * (PW + 40) + 40, chartH = 260, H = PH + 120 + chartH + 60;
    parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" font-family="Segoe UI, sans-serif" font-size="13">`);
    parts.push(`<rect width="${W}" height="${H}" fill="white"/>`);
    results.forEach((r, i) => {
        const ox = 40 + i * (PW + 40), oy = 60;
        const X = (x: number) => ox + (x - minX) * S, Y = (y: number) => oy + (maxY - y) * S;
        parts.push(`<text x="${ox}" y="24" font-size="16" font-weight="600">${r.name}</text>`);
        parts.push(`<text x="${ox}" y="44">${r.tips} tips · median gap to nearest tip ${r.spacing.nnMedian?.toFixed(1)} mm · worst tip ${r.balance.worstOverload?.value?.toFixed(1)}× its share</text>`);
        parts.push(`<rect x="${ox}" y="${oy}" width="${PW}" height="${PH}" fill="#fafafa" stroke="#ccc"/>`);
        for (const [key, z] of cells) {
            const [cx, cy] = key.split(',').map(Number);
            const g = Math.round(235 - 120 * (z - zMin) / Math.max(1e-9, zMax - zMin));
            parts.push(`<rect x="${X(cx * cell).toFixed(1)}" y="${Y((cy + 1) * cell).toFixed(1)}" width="${(cell * S + 0.5).toFixed(1)}" height="${(cell * S + 0.5).toFixed(1)}" fill="rgb(${g},${g},${g})"/>`);
        }
        const path = (pts: [number, number][], color: string, dash = '') =>
            parts.push(`<polyline fill="none" stroke="${color}" stroke-width="2" ${dash ? `stroke-dasharray="${dash}"` : ''} points="${pts.map(([x, y]) => `${X(x).toFixed(1)},${Y(y).toFixed(1)}`).join(' ')}"/>`);
        path(r.layers.map((l) => [l.loadX, l.loadY]), '#d00');
        path(r.layers.filter((l) => l.tipX !== null).map((l) => [l.tipX as number, l.tipY as number]), '#06c', '5,3');
        for (const p of [...r.tipList].sort((a, b) => b.z - a.z)) {
            parts.push(`<circle cx="${X(p.x).toFixed(1)}" cy="${Y(p.y).toFixed(1)}" r="${Math.max(3, (p.d / 2) * S).toFixed(1)}" fill="${zc(p.z)}" stroke="black" stroke-width="0.8"/>`);
        }
        // 5 mm scale bar.
        parts.push(`<line x1="${ox + 8}" y1="${oy + PH - 10}" x2="${ox + 8 + 5 * S}" y2="${oy + PH - 10}" stroke="black" stroke-width="3"/><text x="${ox + 8}" y="${oy + PH - 16}">5 mm</text>`);
    });
    const ly = PH + 104;
    parts.push(`<text x="40" y="${ly - 22}">Top view (looking down). Grey = part underside, darker = higher. Dots = tip contacts, blue → red = low → high.</text>`);
    parts.push(`<text x="40" y="${ly - 4}">Red line = where each layer's peel pull acts; blue dashed = centre of the tips holding it. Far apart = lever.</text>`);
    // Overload chart.
    const cy0 = ly + 30, cw = W - 120, ch = chartH;
    const maxO = Math.min(12, Math.max(2, ...results.flatMap((r) => r.layers.map((l) => l.overload ?? 0))));
    const CX = (z: number) => 70 + (z - zMin) / Math.max(1e-9, zMax - zMin) * cw, CY = (o: number) => cy0 + ch - Math.min(o, maxO) / maxO * ch;
    parts.push(`<rect x="70" y="${cy0}" width="${cw}" height="${ch}" fill="none" stroke="#999"/>`);
    for (let o = 1; o <= maxO; o++) parts.push(`<line x1="70" x2="${70 + cw}" y1="${CY(o)}" y2="${CY(o)}" stroke="#eee"/><text x="40" y="${CY(o) + 4}">${o}×</text>`);
    const colors = ['#111', '#d60', '#08a', '#a0a'];
    results.forEach((r, i) => {
        parts.push(`<polyline fill="none" stroke="${colors[i % colors.length]}" stroke-width="2" points="${r.layers.filter((l) => l.overload !== null).map((l) => `${CX(l.z).toFixed(1)},${CY(l.overload as number).toFixed(1)}`).join(' ')}"/>`);
        parts.push(`<text x="${90 + i * 260}" y="${cy0 + 18}" fill="${colors[i % colors.length]}" font-weight="600">${r.name}</text>`);
    });
    parts.push(`<text x="70" y="${cy0 + ch + 22}">Layer height on the plate (mm), ${zMin.toFixed(1)} → ${zMax.toFixed(1)}. `
        + `Up = the worst tip carries that many times its fair share of that layer's pull (1× = perfectly even).</text>`);
    parts.push('</svg>');
    return parts.join('\n');
}

async function main(): Promise<void> {
    const parsed = await parseVoxlAuto(readFileSync(scenePath));
    const doc = parsed.document;
    const model = doc.models.find((m) => m.id === doc.scene.activeModelId) ?? doc.models[0];
    const stl = parsed.meshBytes.get(model.id);
    if (!stl) throw new Error(`no embedded mesh for ${model.name}`);
    const material = (doc.meta.printer as { materials?: { layerHeightMm?: number; liftSpeedMmMin?: number }[] } | undefined)?.materials?.[0];
    const layerMm = Number(opt('layer') ?? material?.layerHeightMm ?? 0.05);
    const lift = Number(opt('lift') ?? material?.liftSpeedMmMin ?? 60);
    const positions = worldSoup(stl, model.transform);
    const params: PeelSupportParams = normalizePeelSupportParams({ holdLevel: level, style, liftSpeedMmMin: lift });
    const stack = rasterizeSoup(positions, { pxMm: params.analysisPxMm, layerHeightMm: layerMm });
    const under = undersidePoints(stack);

    // Scene supports, as saved.
    const { dispose: d1 } = setup(model.id, positions);
    let manualTips: SupportTip[];
    try {
        loadFromImportFormat(doc.supports as DragonfruitImportFormat);
        manualTips = tipsFromSupportState(getSnapshot(), model.id);
    } finally { d1(); }
    const manualReport = runChecker({ positions, stack, params, tips: checkerTips(manualTips) });

    // Peel-aware planner on the bare model.
    const { mesh, dispose: d2 } = setup(model.id, positions);
    let autoTips: SupportTip[]; let autoReport: CheckerReport; let summary: unknown;
    try {
        const res = computePeelSupportPlan({ modelId: model.id, mesh, baseState: getSnapshot(), params, layerHeightMm: layerMm });
        autoTips = tipsFromSupportState(res.plan.support, model.id);
        autoReport = runChecker({ positions, stack, params, tips: checkerTips(autoTips) });
        summary = res.summary;
    } finally { d2(); }

    const results = [
        analyse('Scene supports (manual)', manualTips, stack, under, manualReport),
        analyse(`Auto: hold ${level}, style ${style}`, autoTips, stack, under, autoReport),
    ];
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'compare.json'), JSON.stringify({
        scene: scenePath, model: model.name, transform: model.transform, layerMm, liftSpeedMmMin: lift, level, style,
        partZ: [stack.zBaseMm, stack.zBaseMm + stack.layerCount * layerMm], plannerSummary: summary, results,
    }, null, 2));
    writeFileSync(join(outDir, 'compare.svg'), svg(results, stack, under));
    const f = (x: number | null | undefined, n = 2) => (x === null || x === undefined ? '—' : x.toFixed(n));
    console.log(`${model.name}: layer ${layerMm} mm, lift ${lift} mm/min, part z ${f(stack.zBaseMm)}–${f(stack.zBaseMm + stack.layerCount * layerMm)} mm, check at hold ${level}`);
    console.log('| | ' + results.map((r) => r.name).join(' | ') + ' |');
    console.log('|---|' + results.map(() => '---|').join(''));
    const row = (label: string, g: (r: Result) => string) => console.log(`| ${label} | ${results.map(g).join(' | ')} |`);
    row('supports / tips', (r) => `${r.supports} / ${r.tips}`);
    row('tip diameters', (r) => JSON.stringify(r.tipDiameters));
    row('total tip area mm²', (r) => f(r.totalTipAreaMm2));
    row('nearest-neighbour mm min / median / max', (r) => `${f(r.spacing.nnMin)} / ${f(r.spacing.nnMedian)} / ${f(r.spacing.nnMax)}`);
    row('nearest-neighbour spread (CV)', (r) => f(r.spacing.nnCv));
    row('tips with a neighbour < 1 mm', (r) => `${r.spacing.tipsWithNeighbourUnder1mm}`);
    row('tips within 2 mm of a tip: mean / max', (r) => `${f(r.spacing.meanTipsWithin2mm, 1)} / ${r.spacing.maxTipsWithin2mm}`);
    row('underside → nearest tip mm median / p95 / max', (r) => `${f(r.spacing.undersideGapMedian)} / ${f(r.spacing.undersideGapP95)} / ${f(r.spacing.undersideGapMax)}`);
    row('pull-vs-tips offset, area-weighted mm', (r) => f(r.balance.areaWeightedOffsetMm));
    row('worst tip share, area-weighted ×', (r) => f(r.balance.areaWeightedOverload));
    row('worst tip share, worst layer × (z, tips)', (r) => `${f(r.balance.worstOverload?.value ?? null)} (z ${f(r.balance.worstOverload?.z ?? null)}, ${r.balance.worstOverload?.tips})`);
    row('at peak-force layer: × / offset mm (z)', (r) => `${f(r.balance.atPeakForce?.overload ?? null)} / ${f(r.balance.atPeakForce?.offsetMm ?? null)} (z ${f(r.balance.atPeakForce?.z ?? null)})`);
    row('layers where worst tip ≥ 2×', (r) => `${r.balance.layersOverload2} of ${r.balance.layers}`);
    row('checker violations', (r) => Object.entries(r.checker.counts).filter(([, n]) => n > 0).map(([k, n]) => `${k}:${n}`).join(' ') || 'none');
    row('checker min margins cap / balance / neck', (r) => `${f(r.checker.minCapacityMargin?.value)} / ${f(r.checker.minBalanceMargin?.value)} / ${f(r.checker.minNeckMargin?.value)}`);
    for (const r of results) console.log(`\n${r.name}:\n${r.checker.text.replace(/^/gm, '    ')}\n` + r.checker.violations.slice(0, 6).map((v) => `    - (${v.rule}) ${v.text}`).join('\n'));
}

main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
