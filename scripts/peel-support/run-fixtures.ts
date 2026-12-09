/**
 * Peel-support fixtures, headless: write the fixture STLs, run the stock planner and the
 * peel-aware planner on each, score both with the checker, print the baseline table.
 *
 *   node --import tsx --import ./scripts/test-unit/register.mjs scripts/peel-support/run-fixtures.ts [--write] [--stock] [--peel] [--repeat] [--timing] [fixture...]
 *
 * --write   (re)write scripts/peel-support/fixtures/*.stl
 * --stock / --peel   run only that planner (default both)
 * --repeat  run the peel-aware planner twice and compare the supports (determinism)
 * --timing  add the 50 mm sphere
 * Results also go to scripts/peel-support/out/results.json.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as THREE from 'three';
import { accelerateGeometry, initializeBVH } from '../../src/utils/bvh';
import { createDefaultSettings } from '../../src/supports/Settings/types';
import { setSettings } from '../../src/supports/Settings/state';
import { clearHistory } from '../../src/history/historyStore';
import { getSnapshot, resetKickstandsInState, resetStore } from '../../src/supports/state';
import { registerSupportHistoryHandlers } from '../../src/supports/history/useSupportHistoryHandlers';
import { setModelMesh } from '../../src/supports/autoSupport/meshStore';
import { registerMeshForAutoBrace } from '../../src/supports/autoBracing/meshGeometryStore';
import {
    modelMeshKey, runAutoPlaceRequest, serializeIsland, serializeModelMesh, type AutoPlaceWorkerPayload,
} from '../../src/supports/autoSupport/autoPlace.worker.shared';
import { DEFAULT_DETECT_OPTIONS, installInProcessWorkers } from '../bench-island-scan';
import { detectVoxelIslands } from '../../src/volumeAnalysis/Islands/detect';
import type { DetectedIsland } from '../../src/volumeAnalysis/Islands/types';
import { buildFixtures, buildTimingFixture, soupToStl, type Fixture } from '../../src/supports/peelSupport/fixtures';
import { normalizePeelSupportParams } from '../../src/supports/peelSupport/params';
import { rasterizeSoup } from '../../src/supports/peelSupport/layerStack';
import { tipsFromSupportState } from '../../src/supports/peelSupport/tips';
import { checkerTips, computePeelSupportPlan } from '../../src/supports/peelSupport/peelPlan';
import { checkerSummary, runChecker, type CheckerReport } from '../../src/supports/peelSupport/checker/checker';
import type { SupportState } from '../../src/supports/types';

// Run from the repo root (the import hooks need it anyway).
const HERE = resolve('scripts/peel-support');
const args = process.argv.slice(2);
const flag = (f: string) => args.includes(f);
const names = args.filter((a) => !a.startsWith('--'));
const runStock = flag('--stock') || !flag('--peel');
const runPeel = flag('--peel') || !flag('--stock');
const LAYER_MM = 0.05;

const fixtures: Fixture[] = [...buildFixtures(), ...(flag('--timing') ? [buildTimingFixture()] : [])]
    .filter((f) => names.length === 0 || names.includes(f.name));

if (flag('--write')) {
    const dir = join(HERE, 'fixtures');
    mkdirSync(dir, { recursive: true });
    for (const f of [...buildFixtures(), buildTimingFixture()]) {
        writeFileSync(join(dir, `${f.name}.stl`), soupToStl(f.positions, f.name));
    }
    console.log(`wrote ${dir}`);
}

interface Row {
    fixture: string;
    planner: 'stock' | 'peel';
    supports: number;
    tips: number;
    violations: Record<string, number>;
    unsatisfiable: number;
    minCapacityMargin: number | null;
    minBalanceMargin: number | null;
    minNeckMargin: number | null;
    suctionCups: number;
    ms: number;
    deterministic?: boolean;
    detail?: unknown;
}

function setup(f: Fixture): { mesh: THREE.Mesh; dispose: () => void; geometry: THREE.BufferGeometry } {
    initializeBVH();
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(f.positions.slice(), 3));
    geometry.computeVertexNormals();
    accelerateGeometry(geometry);
    resetStore();
    resetKickstandsInState();
    clearHistory();
    const dispose = registerSupportHistoryHandlers();
    setSettings(createDefaultSettings());
    const mesh = new THREE.Mesh(geometry);
    mesh.updateMatrixWorld(true);
    setModelMesh(f.name, mesh);
    registerMeshForAutoBrace(f.name, geometry, mesh.matrixWorld);
    return { mesh, geometry, dispose: () => { setModelMesh(f.name, null); dispose(); } };
}

function countSupports(state: SupportState, modelId: string): number {
    return new Set(tipsFromSupportState(state, modelId).map((t) => t.entityId)).size;
}

function rowFrom(fixture: string, planner: Row['planner'], report: CheckerReport, supports: number, ms: number): Row {
    return {
        fixture, planner, supports, tips: report.tipCount,
        violations: report.counts as unknown as Record<string, number>,
        unsatisfiable: report.unsatisfiable.length,
        minCapacityMargin: report.minCapacityMargin?.value ?? null,
        minBalanceMargin: report.minBalanceMargin?.value ?? null,
        minNeckMargin: report.minNeckMargin?.value ?? null,
        suctionCups: report.suctionCups.length,
        ms,
    };
}

/**
 * The app's island scan (native) treats a raised model's first layer as unsupported; the
 * TypeScript fallback scan starts at the model's own bottom and treats it as the plate. Slicing
 * from the plate (bbox min z = 0) makes the fallback see the raised first layer too. The native
 * scan also adds minima and overhang islands, which this headless path does not have.
 */
async function detectFromPlate(geometry: THREE.BufferGeometry): Promise<DetectedIsland[]> {
    await installInProcessWorkers();
    geometry.computeBoundingBox();
    const bbox = geometry.boundingBox!.clone();
    bbox.min.z = Math.min(0, bbox.min.z);
    const o = DEFAULT_DETECT_OPTIONS;
    const positions = geometry.getAttribute('position').array as Float32Array;
    const islands = await detectVoxelIslands({ positions, bbox }, o.layerHeightMm, {
        pxMm: o.pxMm, supportBufferMm: o.supportBufferMm, connectivity: o.connectivity, minAreaMm2: o.minAreaMm2,
    });
    // The app drops islands that touch the plate (filtering.ts, grounded test).
    return islands.filter((i) => i.contact.z > 0.001);
}

async function stockRun(f: Fixture): Promise<Row> {
    const { mesh, geometry, dispose } = setup(f);
    try {
        const t0 = performance.now();
        const islands = await detectFromPlate(geometry);
        const payload: AutoPlaceWorkerPayload = {
            modelId: f.name,
            islands: islands.map(serializeIsland),
            appSettings: createDefaultSettings(),
            baseState: getSnapshot(),
            mesh: serializeModelMesh(mesh),
            meshKey: modelMeshKey(mesh),
        };
        const plan = runAutoPlaceRequest(payload);
        const ms = performance.now() - t0;
        const state = plan?.support ?? getSnapshot();
        const params = normalizePeelSupportParams();
        const stack = rasterizeSoup(f.positions, { pxMm: params.analysisPxMm, layerHeightMm: LAYER_MM });
        const report = runChecker({ positions: f.positions, stack, params, tips: checkerTips(tipsFromSupportState(state, f.name)) });
        return { ...rowFrom(f.name, 'stock', report, countSupports(state, f.name), ms), detail: checkerSummary(report) };
    } finally {
        dispose();
    }
}

function peelOnce(f: Fixture) {
    const { mesh, dispose } = setup(f);
    try {
        const t0 = performance.now();
        const res = computePeelSupportPlan({
            modelId: f.name, mesh, baseState: getSnapshot(), params: normalizePeelSupportParams(), layerHeightMm: LAYER_MM,
        });
        return { res, ms: performance.now() - t0 };
    } finally {
        dispose();
    }
}

function signature(state: SupportState, modelId: string): string {
    return tipsFromSupportState(state, modelId)
        .map((t) => `${t.typeId}:${t.x.toFixed(4)},${t.y.toFixed(4)},${t.z.toFixed(4)},${t.contactDiameterMm.toFixed(3)}`)
        .sort().join('|');
}

async function main(): Promise<void> {
const rows: Row[] = [];
for (const f of fixtures) {
    if (runStock) {
        const row = await stockRun(f);
        rows.push(row);
        console.log(`--- ${f.name} stock: ${row.supports} supports, ${row.tips} tips, ${row.ms.toFixed(0)} ms\n${String(row.detail).replace(/^/gm, '    ')}`);
    }
    if (runPeel) {
        const { res, ms } = peelOnce(f);
        const row = rowFrom(f.name, 'peel', res.report, res.summary.supportCount, ms);
        row.detail = { summary: res.summary, text: checkerSummary(res.report) };
        if (flag('--repeat')) {
            const again = peelOnce(f);
            row.deterministic = signature(res.plan.support, f.name) === signature(again.res.plan.support, f.name);
        }
        rows.push(row);
        const s = res.summary;
        console.log(`--- ${f.name} peel: ${row.supports} supports, ${row.tips} tips, ${ms.toFixed(0)} ms, sources ${JSON.stringify(s.tipsBySource)}, ` +
            `failed placements ${s.placementFailures}, upgrades ${s.upgrades}, culled ${s.culled} (re-placed ${s.replaced}), ` +
            `thin columns ${s.thinColumns.length}${s.thinColumns.length ? ` e.g. ${JSON.stringify(s.thinColumns[0])}` : ''}` +
            (row.deterministic === undefined ? '' : `, deterministic ${row.deterministic}`));
        console.log(checkerSummary(res.report).replace(/^/gm, '    '));
        for (const v of res.report.violations.slice(0, 5)) console.log(`    - (${v.rule}) ${v.text}`);
    }
}

const fmt = (m: number | null) => (m === null ? '—' : m.toFixed(2));
const viol = (r: Row) => Object.entries(r.violations).filter(([, n]) => n > 0).map(([k, n]) => `${k}:${n}`).join(' ') || '0';
console.log('\n| fixture | planner | supports | tips | violations | unsatisfiable | min capacity margin | min balance margin | min neck margin | suction cups | time ms |');
console.log('|---|---|---|---|---|---|---|---|---|---|---|');
for (const r of rows) {
    console.log(`| ${r.fixture} | ${r.planner} | ${r.supports} | ${r.tips} | ${viol(r)} | ${r.unsatisfiable} | ${fmt(r.minCapacityMargin)} | ${fmt(r.minBalanceMargin)} | ${fmt(r.minNeckMargin)} | ${r.suctionCups} | ${r.ms.toFixed(0)} |`);
}
mkdirSync(join(HERE, 'out'), { recursive: true });
writeFileSync(join(HERE, 'out', 'results.json'), JSON.stringify(rows.map(({ detail, ...r }) => ({ ...r, detail })), null, 2));
}

main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
