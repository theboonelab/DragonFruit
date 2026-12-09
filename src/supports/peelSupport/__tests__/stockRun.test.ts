/**
 * The peel-aware run through the stock router (StockPlacer), headless: fixed stock
 * inputs, no hidden inputs, built-diameter accounting, the column rule enforced
 * (SUPPORT-OVERVIEW.md §1, §4, §11).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { accelerateGeometry, initializeBVH } from '../../../utils/bvh';
import { createDefaultSettings } from '../../Settings/types';
import { getSettings, setSettings } from '../../Settings/state';
import { getAutoSupportPresetsServerSnapshot } from '../../Settings/autoSupportPresets';
import { SIZING_BANDS } from '../../autoSupport/settings';
import { createDefaultAutoBracingSettings } from '../../autoBracing/settings';
import { clearHistory, getUndoCount, undo } from '../../../history/historyStore';
import { flushSupportEditHistory } from '../../history/supportEditHistory';
import type { SupportState } from '../../types';
import { getSnapshot, removeSupportEntitiesForModel, resetKickstandsInState, resetStore, setSnapshot } from '../../state';
import { commitReplacingPlan, modelHasSupports, removeAllModelSupports, stateWithoutModelSupports } from '../replace';
import { registerSupportHistoryHandlers } from '../../history/useSupportHistoryHandlers';
import { setModelMesh } from '../../autoSupport/meshStore';
import { registerMeshForAutoBrace } from '../../autoBracing/meshGeometryStore';
import { buildFixtures } from '../fixtures';
import {
    HOLD_LEVELS, normalizePeelSupportParams, styleContactMm, STYLE_SPECS, SUPPORT_STYLES, type PeelSupportParams, type SupportStyle,
} from '../params';
import { checkerTips, columnShortfalls, computePeelSupportPlan, type PeelRunResult } from '../peelPlan';
import { rasterizeSoup } from '../layerStack';
import { computePlateContact, runChecker } from '../checker/checker';
import { slicerSupportSoup } from '../plateGeometry';
import { tipsFromSupportState } from '../tips';
import { PEEL_AUTO_BRACING, PEEL_SIZING_BANDS, PEEL_STOCK_AUTO_SUPPORT } from '../stockInputs';

const fx = new Map(buildFixtures().map((f) => [f.name, f]));

/** `before` may return the base state the run starts from (default: the store). */
function runOn(name: string, params: PeelSupportParams, before?: () => SupportState | void): PeelRunResult {
    const f = fx.get(name)!;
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
    const base = before?.() ?? undefined;
    const mesh = new THREE.Mesh(geometry);
    mesh.updateMatrixWorld(true);
    setModelMesh(name, mesh);
    registerMeshForAutoBrace(name, geometry, mesh.matrixWorld);
    try {
        return computePeelSupportPlan({ modelId: name, mesh, baseState: base ?? getSnapshot(), params, layerHeightMm: 0.05 });
    } finally {
        setModelMesh(name, null);
        dispose();
    }
}

const signature = (r: PeelRunResult, name: string) => stateSignature(r.plan.support, name);
const stateSignature = (state: SupportState, name: string) => tipsFromSupportState(state, name)
    .map((t) => `${t.typeId}:${t.x.toFixed(4)},${t.y.toFixed(4)},${t.z.toFixed(4)},${t.contactDiameterMm.toFixed(4)}`)
    .sort();

test('fixed stock inputs equal the built-in Medium preset, factory bands and factory bracing', () => {
    const medium = getAutoSupportPresetsServerSnapshot().find((p) => p.id === 'medium')!;
    const { ...frozen } = PEEL_STOCK_AUTO_SUPPORT;
    assert.deepEqual(frozen, { ...medium.settings });
    assert.deepEqual({ ...PEEL_SIZING_BANDS }, { ...SIZING_BANDS });
    assert.deepEqual({ ...PEEL_AUTO_BRACING }, createDefaultAutoBracingSettings());
    for (const s of SUPPORT_STYLES) {
        const b = SIZING_BANDS[STYLE_SPECS[s].band];
        assert.equal(b.shaftDiameterMm, STYLE_SPECS[s].shaftMm);
        assert.equal(b.tipContactDiameterMm, STYLE_SPECS[s].tipMm);
    }
});

test('no hidden inputs: every stock auto-support and bracing setting changed → identical supports; settings restored', () => {
    const params = normalizePeelSupportParams({ holdLevel: 'medium', style: 'standard' });
    const a = runOn('offshoot', params);
    let during: unknown = null;
    const b = runOn('offshoot', params, () => {
        const s = getSettings();
        const as = { ...s.autoSupport } as Record<string, unknown>;
        for (const [k, v] of Object.entries(as)) {
            if (typeof v === 'number') as[k] = v * 1.37 + 0.11;
            else if (typeof v === 'boolean') as[k] = !v;
        }
        as.sizingPreset = 'anchor';
        const br = { ...s.autoBracing } as Record<string, unknown>;
        for (const [k, v] of Object.entries(br)) {
            if (typeof v === 'number') br[k] = v * 1.5 + 0.5;
            else if (typeof v === 'boolean') br[k] = !v;
        }
        setSettings({ ...s, autoSupport: as as unknown as typeof s.autoSupport, autoBracing: br as unknown as typeof s.autoBracing });
        during = getSettings();
    });
    assert.deepEqual(getSettings(), during, 'the thread settings are restored after the run');
    assert.equal(a.summary.supportCount, b.summary.supportCount);
    assert.deepEqual(signature(a, 'offshoot'), signature(b, 'offshoot'));
});

test('built diameters: each style places its built tip; counted = built after the last round; capacity by hand', () => {
    for (const style of SUPPORT_STYLES) {
        const params = normalizePeelSupportParams({ holdLevel: 'medium', style });
        const r = runOn('flat-disc', params);
        const built = new Map(tipsFromSupportState(r.plan.support, 'flat-disc').map((t) => [t.id, t.contactDiameterMm]));
        assert.ok(r.tips.length > 0);
        for (const t of r.tips) {
            const d = built.get(t.contactId!);
            assert.ok(d !== undefined, `${style}: tip ${t.id} has a built contact`);
            assert.ok(Math.abs(d - t.d) <= 0.02, `${style}: counted ${t.d} vs built ${d}`);
        }
        assert.equal(r.summary.maxCountedVsBuiltMm, 0);
        // Tips placed as the run's style are built at its diameter (flat disc: every column at band size).
        const own = r.tips.filter((t) => t.style === style);
        assert.ok(own.length > 0);
        for (const t of own) assert.ok(Math.abs(t.d - styleContactMm(style)) <= 0.02, `${style}: ${t.d}`);
        assert.equal(r.summary.thinColumns.length, 0, `${style}: no column left thinner than §4`);
        assert.equal(columnShortfalls(r.plan.support, 'flat-disc', params).length, 0);

        // Checker capacity at its worst capacity layer = Σ peel_pressure_ref × hold_area(d_built), by hand.
        const rep = r.report;
        const worst = rep.minCapacityMargin!;
        const row = rep.perLayer.find((l) => l.layer === worst.layer)!;
        const sf = params.safetyFactors[params.holdLevel];
        const held = worst.value * sf * row.forceN;
        const hold = (d: number) => {
            for (const s of SUPPORT_STYLES) if (Math.abs(d - STYLE_SPECS[s].builtContactMm) <= 0.02 + 1e-9) return params.tipHoldAreaMm2[s];
            const s = [...SUPPORT_STYLES].sort((p, q) => Math.abs(d - STYLE_SPECS[p].builtContactMm) - Math.abs(d - STYLE_SPECS[q].builtContactMm))[0];
            return params.tipHoldAreaMm2[s] * (d / STYLE_SPECS[s].builtContactMm) ** 2;
        };
        // Flat disc: every tip attaches at layer 0, so all of them hold every layer.
        const byHand = [...built.values()].reduce((n, d) => n + params.peelPressureRefNPerMm2 * hold(d), 0);
        assert.ok(Math.abs(held - byHand) / byHand < 0.01, `${style}: checker ${held.toFixed(4)} N vs hand ${byHand.toFixed(4)} N`);
    }
});

test('column rule enforced: upgraded fine tips get their columns thickened, none left thin', () => {
    const params = normalizePeelSupportParams({ holdLevel: 'heavy', style: 'fine' });
    const r = runOn('flat-disc', params);
    assert.ok(r.summary.upgrades > 0, 'the fine disc at heavy runs out of room and steps tips up');
    assert.ok(r.summary.thickenedColumns > 0);
    assert.equal(r.summary.thinColumns.length, 0);
    assert.equal(columnShortfalls(r.plan.support, 'flat-disc', params, new Set(r.tips.map((t) => t.entityId!).filter(Boolean))).length, 0);
});

test('hold levels, flat disc (standard): light < medium < heavy, ratios within 15% of the safety-factor ratios; light checked at heavy fails (e)', () => {
    const runs = HOLD_LEVELS.map((holdLevel) => {
        const params = normalizePeelSupportParams({ holdLevel, style: 'standard' });
        return { holdLevel, params, r: runOn('flat-disc', params) };
    });
    const n = runs.map((x) => x.r.report.tipCount);
    assert.ok(n[0] < n[1] && n[1] < n[2], `tips ${n.join(' < ')}`);
    for (let i = 0; i < 3; i++) {
        for (let j = i + 1; j < 3; j++) {
            const want = runs[j].params.safetyFactors[runs[j].holdLevel] / runs[i].params.safetyFactors[runs[i].holdLevel];
            const got = n[j] / n[i];
            assert.ok(Math.abs(got / want - 1) <= 0.15, `${runs[j].holdLevel}/${runs[i].holdLevel}: ${got.toFixed(3)} vs ${want.toFixed(3)}`);
        }
    }
    for (const x of runs) assert.equal(x.r.report.ok, true, `${x.holdLevel} passes at its own level`);
    const light = runs[0].r;
    const f = fx.get('flat-disc')!;
    const heavy = normalizePeelSupportParams({ holdLevel: 'heavy', style: 'standard' });
    const atHeavy = runChecker({
        positions: f.positions, stack: rasterizeSoup(f.positions, { pxMm: heavy.analysisPxMm, layerHeightMm: 0.05 }), params: heavy,
        tips: checkerTips(tipsFromSupportState(light.plan.support, 'flat-disc')),
    });
    assert.ok(atHeavy.counts.e > 0, 'the light result fails capacity (e) when checked at heavy');
});

test('hold levels, bridge: the P1–P4 tips are identical at all three levels', () => {
    const geo = HOLD_LEVELS.map((holdLevel) => runOn('bridge', normalizePeelSupportParams({ holdLevel, style: 'standard' })).tips
        .filter((t) => ['P1', 'P2', 'P3', 'P4'].includes(t.source))
        .map((t) => `${t.source}:${t.x.toFixed(4)},${t.y.toFixed(4)},${t.z.toFixed(4)},${t.d.toFixed(4)}`).sort());
    assert.ok(geo[0].length > 0);
    assert.deepEqual(geo[1], geo[0]);
    assert.deepEqual(geo[2], geo[0]);
});

test('styles, flat disc (medium): thick < standard < fine, each within 20% of count ∝ 1 / support strength', () => {
    const params = (style: SupportStyle) => normalizePeelSupportParams({ holdLevel: 'medium', style });
    const n = Object.fromEntries(SUPPORT_STYLES.map((s) => [s, runOn('flat-disc', params(s)).report.tipCount])) as Record<SupportStyle, number>;
    assert.ok(n.thick < n.standard && n.standard < n.fine, `${n.thick} < ${n.standard} < ${n.fine}`);
    const hold = params('standard').tipHoldAreaMm2;
    for (const s of ['fine', 'thick'] as const) {
        const want = hold.standard / hold[s];
        const got = n[s] / n.standard;
        assert.ok(Math.abs(got / want - 1) <= 0.2, `${s}/standard: ${got.toFixed(3)} vs ${want.toFixed(3)}`);
    }
});

test('plate contact from the slicer geometry: a lifted part counts feet + raft; a part on the plate counts its first layer', () => {
    const params = normalizePeelSupportParams({ holdLevel: 'medium' });
    for (const [name, lifted] of [['flat-disc', true], ['bridge', false]] as const) {
        const r = runOn(name, params);
        setSnapshot(r.plan.support);
        const soup = fx.get(name)!.positions;
        const supports = slicerSupportSoup(name, soup, 0.05);
        assert.ok(supports.length > 0, `${name}: the slicer geometry has feet / raft in the first layer`);
        const c = computePlateContact(soup, supports, 0.05);
        assert.ok(c.totalMm2 > 0 && c.supportsMm2 > 0, `${name}: ${JSON.stringify(c)}`);
        if (lifted) {
            assert.equal(c.partMm2, 0);
        } else {
            const own = rasterizeSoup(soup, { pxMm: c.pxMm, layerHeightMm: 0.05 });
            let n = 0;
            for (let i = 0; i < own.runs[0].length; i += 3) n += own.runs[0][i + 2] - own.runs[0][i + 1];
            const area = n * c.pxMm * c.pxMm;
            assert.ok(Math.abs(c.partMm2 - area) <= 0.05 * area, `${name}: part ${c.partMm2} vs first layer ${area}`);
            assert.ok(c.totalMm2 >= c.partMm2);
        }
    }
});

/** The state as the store holds it (normalised: e.g. every entity carries its typeId). Sets the store. */
function stored(state: SupportState): SupportState {
    setSnapshot(state);
    return getSnapshot();
}

/** Every entity in the store's records, as JSON, sorted: "the identical set". */
function entities(state: SupportState): string[] {
    const out: string[] = [];
    for (const [key, value] of Object.entries(state)) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
        for (const [id, e] of Object.entries(value as Record<string, unknown>)) {
            if (e && typeof e === 'object' && (e as { id?: unknown }).id === id) out.push(`${key}:${JSON.stringify(e)}`);
        }
    }
    return out.sort();
}

test('Replace all: planning on the bare model = generating on the bare model; one undo step back to the old supports', () => {
    const name = 'offshoot';
    const params = normalizePeelSupportParams({ holdLevel: 'medium', style: 'standard' });
    const bare = runOn(name, params);
    const old = stored(runOn(name, normalizePeelSupportParams({ holdLevel: 'heavy', style: 'thick' })).plan.support);
    assert.notDeepEqual(signature(bare, name), stateSignature(old, name));

    // The pure removal leaves what the store's own removal leaves.
    setSnapshot(old);
    removeSupportEntitiesForModel(name);
    const viaStore = entities(getSnapshot());
    assert.deepEqual(entities(stateWithoutModelSupports(old, name).state), viaStore);
    assert.deepEqual(viaStore, []);

    let removed = 0;
    const replaced = runOn(name, params, () => {
        setSnapshot(old);
        const b = stateWithoutModelSupports(getSnapshot(), name);
        removed = b.removed;
        return b.state;
    });
    assert.ok(removed > 0);
    assert.deepEqual(signature(replaced, name), signature(bare, name));
    assert.deepEqual(entities(getSnapshot()), entities(old), 'the store keeps the old supports until the commit');

    const dispose = registerSupportHistoryHandlers();
    try {
        clearHistory();
        const before = getSnapshot();
        commitReplacingPlan(replaced.plan, before, removed);
        assert.equal(getUndoCount(), 1, 'one undo step');
        const after = entities(getSnapshot());
        assert.deepEqual(after, entities(stored(replaced.plan.support)));
        undo();
        assert.deepEqual(entities(getSnapshot()), entities(old), 'undo restores the previous supports');
    } finally {
        dispose();
    }
});

test('Remove all supports: every support and brace of the model goes, one undo step restores the identical set', () => {
    const name = 'offshoot';
    const old = stored(runOn(name, normalizePeelSupportParams({ holdLevel: 'medium' })).plan.support);
    const dispose = registerSupportHistoryHandlers();
    try {
        setSnapshot(old);
        clearHistory();
        assert.ok(modelHasSupports(getSnapshot(), name));
        const n = removeAllModelSupports(name);
        assert.ok(n > 0);
        assert.equal(modelHasSupports(getSnapshot(), name), false);
        assert.deepEqual(entities(getSnapshot()), [], 'nothing of the model left (supports, braces, roots, tips)');
        flushSupportEditHistory();
        assert.equal(getUndoCount(), 1, 'one undo step');
        assert.equal(removeAllModelSupports(name), 0, 'nothing to remove → no history entry');
        flushSupportEditHistory();
        assert.equal(getUndoCount(), 1);
        undo();
        assert.deepEqual(entities(getSnapshot()), entities(old), 'undo restores the identical set');
    } finally {
        dispose();
    }
});
