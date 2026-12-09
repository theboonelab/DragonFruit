/**
 * Peel-support fixtures, headless: write the fixture STLs, run the stock planner and the
 * peel-aware planner on each, score both with the checker, print the baseline table.
 *
 *   node --import tsx --import ./scripts/test-unit/register.mjs scripts/peel-support/run-fixtures.ts [--write] [--stock] [--peel] [--repeat] [--timing]
 *       [--level=light,medium,heavy] [--style=fine,standard,thick] [--matrix] [--out=name] [fixture...]
 *
 * --write   (re)write scripts/peel-support/fixtures/*.stl
 * --stock / --peel   run only that planner (default both)
 * --repeat  run the peel-aware planner twice and compare the supports (determinism)
 * --timing  add the 50 mm sphere
 * --level / --style  hold levels and support styles to run (default heavy / standard); --matrix = all 3 × 3
 * Results also go to scripts/peel-support/out/<out or results>.json.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as THREE from 'three';
import { accelerateGeometry, initializeBVH } from '../../src/utils/bvh';
import { createDefaultSettings } from '../../src/supports/Settings/types';
import { setSettings } from '../../src/supports/Settings/state';
import { clearHistory } from '../../src/history/historyStore';
import { getSnapshot, resetKickstandsInState, resetStore, setSnapshot } from '../../src/supports/state';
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
import {
    HOLD_LEVELS, normalizePeelSupportParams, SUPPORT_STYLES, type HoldLevel, type SupportStyle,
} from '../../src/supports/peelSupport/params';
import { rasterizeSoup } from '../../src/supports/peelSupport/layerStack';
import { tipsFromSupportState } from '../../src/supports/peelSupport/tips';
import { checkerTips, computePeelSupportPlan } from '../../src/supports/peelSupport/peelPlan';
import { checkerSummary, computePlateContact, runChecker, type CheckerReport, type PlateContact } from '../../src/supports/peelSupport/checker/checker';
import { slicerSupportSoup } from '../../src/supports/peelSupport/plateGeometry';
import type { SupportState } from '../../src/supports/types';

// Run from the repo root (the import hooks need it anyway).
const HERE = resolve('scripts/peel-support');
const args = process.argv.slice(2);
const flag = (f: string) => args.includes(f);
const names = args.filter((a) => !a.startsWith('--'));
const runStock = flag('--stock') || !flag('--peel');
const runPeel = flag('--peel') || !flag('--stock');
const LAYER_MM = 0.05;
const listArg = <T extends string>(name: string, all: readonly T[], dflt: T[]): T[] => {
    if (flag('--matrix')) return [...all];
    const a = args.find((x) => x.startsWith(`--${name}=`));
    if (!a) return dflt;
    const v = a.slice(name.length + 3).split(',').filter((x): x is T => (all as readonly string[]).includes(x));
    return v.length > 0 ? v : dflt;
};
const levels = listArg<HoldLevel>('level', HOLD_LEVELS, ['heavy']);
const styles = listArg<SupportStyle>('style', SUPPORT_STYLES, ['standard']);
const outName = args.find((x) => x.startsWith('--out='))?.slice(6) ?? 'results';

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
    level?: HoldLevel;
    style?: SupportStyle;
    /** Violations with no planner `unsatisfiable` record of the same rule inside their layer span. */
    unexplained?: number;
    thickenedColumns?: number;
    tipsLargerThanStyle?: number;
    thinColumns?: number;
    readBackCorrections?: number;
    maxCountedVsBuiltMm?: number;
    plate?: PlateContact;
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
        const plate = plateOf(f, state);
        const params = normalizePeelSupportParams();
        const stack = rasterizeSoup(f.positions, { pxMm: params.analysisPxMm, layerHeightMm: LAYER_MM });
        const report = runChecker({ positions: f.positions, stack, params, tips: checkerTips(tipsFromSupportState(state, f.name)) });
        return { ...rowFrom(f.name, 'stock', report, countSupports(state, f.name), ms), plate, detail: checkerSummary(report) };
    } finally {
        dispose();
    }
}

function peelOnce(f: Fixture, holdLevel: HoldLevel, style: SupportStyle) {
    const { mesh, dispose } = setup(f);
    try {
        const t0 = performance.now();
        const res = computePeelSupportPlan({
            modelId: f.name, mesh, baseState: getSnapshot(), params: normalizePeelSupportParams({ holdLevel, style }), layerHeightMm: LAYER_MM,
        });
        return { res, ms: performance.now() - t0 };
    } finally {
        dispose();
    }
}

/** Plate contact from the slicer's own support + raft triangles (store set to the result). */
function plateOf(f: Fixture, state: SupportState): PlateContact {
    setSnapshot(state);
    return computePlateContact(f.positions, slicerSupportSoup(f.name, f.positions, LAYER_MM), LAYER_MM);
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
    if (runPeel) for (const level of levels) for (const style of styles) {
        const { res, ms } = peelOnce(f, level, style);
        const row = rowFrom(f.name, 'peel', res.report, res.summary.supportCount, ms);
        const s = res.summary;
        Object.assign(row, {
            level, style,
            unexplained: res.report.violations.filter((v) => !s.unsatisfiable.some((u) => u.rule === v.rule && u.layer >= v.layerFrom && u.layer <= v.layerTo)).length,
            thickenedColumns: s.thickenedColumns,
            tipsLargerThanStyle: s.tipsLargerThanStyle,
            thinColumns: s.thinColumns.length,
            readBackCorrections: s.readBackCorrections,
            maxCountedVsBuiltMm: s.maxCountedVsBuiltMm,
            plate: plateOf(f, res.plan.support),
        });
        row.detail = {
            summary: s, text: checkerSummary(res.report),
            unsatisfiable: s.unsatisfiable.map((u) => ({ rule: u.rule, layer: u.layer, text: u.text })),
            violations: res.report.violations.map((v) => ({ rule: v.rule, layerFrom: v.layerFrom, layerTo: v.layerTo, text: v.text })),
            tipDiameters: Object.fromEntries([...res.tips.reduce((m, t) => m.set(`${t.style}:${t.d.toFixed(3)}`, (m.get(`${t.style}:${t.d.toFixed(3)}`) ?? 0) + 1), new Map<string, number>())].sort()),
        };
        if (flag('--repeat')) {
            const again = peelOnce(f, level, style);
            row.deterministic = signature(res.plan.support, f.name) === signature(again.res.plan.support, f.name);
        }
        rows.push(row);
        console.log(`--- ${f.name} peel ${level}/${style}: ${row.supports} supports, ${row.tips} tips, ${ms.toFixed(0)} ms, sources ${JSON.stringify(s.tipsBySource)}, ` +
            `failed placements ${s.placementFailures}, upgrades ${s.upgrades}, culled ${s.culled} (re-placed ${s.replaced}), ` +
            `thickened ${s.thickenedColumns}, larger than style ${s.tipsLargerThanStyle}, read-back ${s.readBackRounds} rounds / ${s.readBackCorrections} corrections, ` +
            `max counted-vs-built ${s.maxCountedVsBuiltMm.toFixed(3)} mm, thin columns left ${s.thinColumns.length}` +
            (row.deterministic === undefined ? '' : `, deterministic ${row.deterministic}`));
        console.log(checkerSummary(res.report).replace(/^/gm, '    '));
        for (const v of res.report.violations.slice(0, 5)) console.log(`    - (${v.rule}) ${v.text}`);
    }
}

const fmt = (m: number | null) => (m === null ? '—' : m.toFixed(2));
const lowest = (r: Row) => {
    const v = [r.minCapacityMargin, r.minBalanceMargin, r.minNeckMargin].filter((x): x is number => x !== null);
    return v.length ? Math.min(...v) : null;
};
const viol = (r: Row) => Object.entries(r.violations).filter(([, n]) => n > 0).map(([k, n]) => `${k}:${n}`).join(' ') || 'none';
console.log('\n| fixture | planner | level | style | tips | supports | violations | of them not reported unsatisfiable | lowest margin | cannot be made safe | thickened columns | tips larger than style | plate contact mm² (supports + raft / part) | time ms |');
console.log('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
for (const r of rows) {
    console.log(`| ${r.fixture} | ${r.planner} | ${r.level ?? '—'} | ${r.style ?? '—'} | ${r.tips} | ${r.supports} | ${viol(r)} | ${r.unexplained ?? '—'} | ${fmt(lowest(r))} | ${r.unsatisfiable} | ${r.thickenedColumns ?? '—'} | ${r.tipsLargerThanStyle ?? '—'} | ${r.plate ? `${r.plate.totalMm2.toFixed(1)} (${r.plate.supportsMm2.toFixed(1)} / ${r.plate.partMm2.toFixed(1)})` : '—'} | ${r.ms.toFixed(0)} |`);
}
mkdirSync(join(HERE, 'out'), { recursive: true });
writeFileSync(join(HERE, 'out', `${outName}.json`), JSON.stringify(rows.map(({ detail, ...r }) => ({ ...r, detail })), null, 2));
}

main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
