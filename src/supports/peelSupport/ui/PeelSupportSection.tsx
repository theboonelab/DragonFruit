'use client';

/**
 * The peel-aware Auto Supports panel body (SUPPORT-OVERVIEW.md §11): Hold and Style,
 * Generate / Check / Remove all, Auto-Lift, the Peel settings group, the Replace all /
 * Add to existing prompt and the report of the last run. English only (no catalog
 * entries for this patch).
 */
import React from 'react';
import { Button, Input } from '@/components/atoms';
import { StructuredDialogModal } from '@/components/ui/StructuredDialogModal';
import { AutoLiftToggle, TOGGLE_OFF_STYLE, TOGGLE_ON_STYLE } from '@/components/controls/autoSupport/AutoSupportPresetRow';
import { getSnapshot, subscribe } from '@/supports/state';
import { checkerSummary, reportToJson, type CheckerReport } from '../checker/checker';
import {
    createDefaultPeelSupportParams, HOLD_LEVELS, normalizePeelSupportParams, STYLE_SPECS,
    type HoldLevel, type PeelSupportParams, type SupportStyle,
} from '../params';
import {
    checkCurrentSupports, loadPeelSupportSettings, printInputs, runPeelSupports, savePeelSupportSettings, type PeelRunOutcome,
} from '../peelSupportClient';
import { modelHasSupports, removeAllModelSupports } from '../replace';
import { supportProbe } from './probe';

export interface PeelSupportSectionProps {
    activeModelId: string | null;
    canRun: boolean;
    onBusyChange: (busy: boolean) => void;
    onProgress: (p: { phase: string; done: number; total: number } | null) => void;
    onBeforeRun?: () => Promise<boolean>;
    /** Auto-Lift (the app's flag); shown here unless the stock preset row shows it. */
    autoLift?: boolean;
    onAutoLiftChange?: (enabled: boolean) => void;
}

type NumKey = {
    [K in keyof PeelSupportParams]: PeelSupportParams[K] extends number ? K : never
}[keyof PeelSupportParams];

const LEVEL_NAME: Record<HoldLevel, string> = { light: 'Light', medium: 'Medium', heavy: 'Heavy' };
const STYLE_NAME: Record<SupportStyle, string> = { thick: 'Thick', standard: 'Standard', fine: 'Fine' };
/** Panel order: thick first (fewest supports), as the overview lists them. */
const STYLE_ORDER: readonly SupportStyle[] = ['thick', 'standard', 'fine'];

const STRENGTH_HINT: Record<SupportStyle, string> = {
    thick: 'Layer area (mm²) one thick tip holds at 240 mm/min lift. Set it from the thick row of the calibration plate. Lower: the part breaks off its supports. Higher: supports hold, too many.',
    standard: 'Layer area (mm²) one standard tip holds at 240 mm/min lift. Set it from the standard row of the calibration plate.',
    fine: 'Layer area (mm²) one fine tip holds at 240 mm/min lift. Set it from the fine row of the calibration plate.',
};

const MAIN: Array<{ key: NumKey; label: string; unit: string; hint: string }> = [
    { key: 'maxBridgeSpanMm', label: 'Max bridge span', unit: 'mm', hint: 'Longest stretch of bridge without a tip. Raise when bridges print clean; lower when they sag.' },
    { key: 'maxOverhangMm', label: 'Max overhang', unit: 'mm', hint: 'How far a ledge may stick out without a tip. Raise when ledges print clean; lower when their edges curl or go missing.' },
    { key: 'selfSupportAngleDeg', label: 'Self-supporting angle', unit: '° from level', hint: 'Undersides flatter than this need tips. Raise when shallow slopes fail; lower when slopes are over-supported.' },
];

const ADVANCED: Array<{ key: NumKey; label: string }> = [
    { key: 'peelPressureRefNPerMm2', label: 'Peel pressure at 240 mm/min (N/mm²)' },
    { key: 'referenceLiftSpeedMmMin', label: 'Reference lift speed (mm/min)' },
    { key: 'islandOneTipLenMm', label: 'Island one-tip length (mm)' },
    { key: 'islandThinWidthMm', label: 'Thin island width (mm)' },
    { key: 'shaftTipRatio', label: 'Shaft / tip ratio' },
    { key: 'shaftSlenderness', label: 'Shaft slenderness (height / diameter)' },
    { key: 'partGreenStrengthNPerMm2', label: 'Part green strength (N/mm²)' },
    { key: 'minBridgeSpanMm', label: 'Min bridge span (mm)' },
    { key: 'spreadAngleDeg', label: 'Even spread up to (° from level)' },
    { key: 'minTipSpacingMm', label: 'Min tip spacing (mm)' },
    { key: 'suctionVoidFactor', label: 'Suction void factor' },
    { key: 'braceHeightMm', label: 'Brace height (mm)' },
    { key: 'analysisPxMm', label: 'Analysis pixel (mm)' },
    { key: 'maxCandidateAngleDeg', label: 'Steepest tip surface (° from level)' },
    { key: 'maxRounds', label: 'Force-pass rounds' },
];

const fieldStyle: React.CSSProperties = { width: '5.5rem', height: '1.5rem', fontSize: 11 };

function NumberField({ value, onCommit, testId }: { value: number; onCommit: (v: number) => void; testId?: string }) {
    const [text, setText] = React.useState(String(value));
    // A new value from outside (reset, normalising clamp) replaces the text being shown.
    const [shown, setShown] = React.useState(value);
    if (shown !== value) { setShown(value); setText(String(value)); }
    const commit = () => {
        const n = Number(text);
        if (Number.isFinite(n)) onCommit(n); else setText(String(value));
    };
    return (
        <Input
            type="number"
            step="any"
            value={text}
            data-peel-setting={testId}
            style={fieldStyle}
            onChange={(e) => setText(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => { if (e.key === 'Enter') commit(); }}
        />
    );
}

function Row({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
    return (
        <div className="flex items-center justify-between gap-2 text-[11px]" title={hint}>
            <span style={{ color: 'var(--text-strong)' }}>{label}</span>
            <span className="flex items-center gap-1">{children}</span>
        </div>
    );
}

/** A labelled one-of-three selector in the app's toggle treatment. */
function Choice<T extends string>({ label, group, options, value, onChange }: {
    label: string;
    group: 'hold' | 'style';
    options: ReadonlyArray<{ value: T; label: string; hint: string }>;
    value: T;
    onChange: (v: T) => void;
}) {
    return (
        <div className="flex items-center gap-1.5 text-[11px]" role="radiogroup" aria-label={label}>
            <span className="shrink-0" style={{ width: '2.6rem', color: 'var(--text-muted)' }}>{label}</span>
            <div className="flex flex-1 gap-1">
                {options.map((o) => (
                    <Button
                        key={o.value}
                        role="radio"
                        aria-checked={value === o.value}
                        onClick={() => onChange(o.value)}
                        title={o.hint}
                        variant="secondary"
                        size="auto"
                        className="min-w-0 flex-1 !h-7 !px-1 text-[11px]"
                        style={value === o.value ? TOGGLE_ON_STYLE : TOGGLE_OFF_STYLE}
                        data-peel-choice={`${group}:${o.value}`}
                    >
                        <span className="truncate">{o.label}</span>
                    </Button>
                ))}
            </div>
        </div>
    );
}

function reportText(outcome: PeelRunOutcome): string {
    const lines: string[] = [];
    const s = outcome.summary;
    const r = outcome.report;
    if (outcome.mode === 'plan' && s) {
        lines.push(`Hold: ${LEVEL_NAME[s.holdLevel]} (tips hold ${s.safetyFactor}× the pull) · Style: ${STYLE_NAME[s.style]} (${STYLE_SPECS[s.style].builtContactMm.toFixed(2)} mm tips).`);
        lines.push(`Peel-aware run: ${s.newTipCount} new tips (${s.manualTipCount} kept from before), ${s.supportCount} supports on the model.`);
        const by = Object.entries(s.tipsBySource).filter(([k, n]) => k !== 'existing' && n > 0).map(([k, n]) => `${k} ${n}`).join(', ');
        if (by) lines.push(`Tips by pass: ${by}; stepped up a style: ${s.upgrades}; spots no column could reach: ${s.placementFailures}.`);
        lines.push(`Tips built larger than the ${STYLE_NAME[s.style]} style: ${s.tipsLargerThanStyle}. Columns thickened by the column rule: ${s.thickenedColumns}.`);
        lines.push(s.thinColumns.length === 0
            ? 'Columns: every new column is at least 2× its tip and its height ÷ 25.'
            : `Columns: ${s.thinColumns.length} new columns are still thinner than 2× tip or height ÷ 25.`);
    } else {
        lines.push(`Hold: ${LEVEL_NAME[r.holdLevel as HoldLevel] ?? r.holdLevel} (tips hold ${r.safetyFactor}× the pull) · Style: not used by a check (each tip counts at its built size).`);
        lines.push(`Check of the current supports: ${r.tipCount} tips.`);
    }
    lines.push(`Lift ${outcome.inputs.liftSpeedMmMin} mm/min, layer ${outcome.inputs.layerHeightMm} mm${outcome.inputs.source === 'fallback' ? ' (no material profile: defaults)' : ' (active material)'}.`);
    lines.push(checkerSummary(r));
    return lines.join('\n');
}

export function PeelSupportSection({
    activeModelId, canRun, onBusyChange, onProgress, onBeforeRun, autoLift, onAutoLiftChange,
}: PeelSupportSectionProps) {
    const [params, setParams] = React.useState<PeelSupportParams>(() => loadPeelSupportSettings());
    const [showSettings, setShowSettings] = React.useState(false);
    const [showAdvanced, setShowAdvanced] = React.useState(false);
    const [running, setRunning] = React.useState(false);
    const [askExisting, setAskExisting] = React.useState(false);
    // Report and error belong to the model they were computed for; another active model shows neither.
    const [result, setResult] = React.useState<{ modelId: string; outcome: PeelRunOutcome } | null>(null);
    const [failure, setFailure] = React.useState<{ modelId: string; message: string } | null>(null);
    const outcome = result && result.modelId === activeModelId ? result.outcome : null;
    const error = failure && failure.modelId === activeModelId ? failure.message : null;
    const [showDetails, setShowDetails] = React.useState(false);
    const supportState = React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
    const hasSupports = React.useMemo(
        () => (activeModelId ? modelHasSupports(supportState, activeModelId) : false),
        [supportState, activeModelId],
    );

    // Read-only probe for the in-app proof (patch tools over the WebView debug port).
    React.useEffect(() => {
        const w = window as unknown as { __dfPeelSupportProbe?: () => unknown };
        w.__dfPeelSupportProbe = () => supportProbe(activeModelId);
        return () => { delete w.__dfPeelSupportProbe; };
    }, [activeModelId]);

    const update = (next: Partial<PeelSupportParams>) => {
        const p = normalizePeelSupportParams({ ...params, ...next });
        setParams(p);
        savePeelSupportSettings(p);
    };

    const start = (mode: 'plan' | 'check', existing: 'add' | 'replace' = 'add') => {
        if (!activeModelId || running) return;
        const modelId = activeModelId;
        void (async () => {
            setRunning(true);
            setFailure(null);
            onBusyChange(true);
            try {
                const out = mode === 'plan'
                    ? await runPeelSupports(modelId, params, (p) => onProgress(p), existing)
                    : await checkCurrentSupports(modelId, params, (p) => onProgress(p));
                setResult({ modelId, outcome: out });
            } catch (e) {
                console.error('[PeelSupport] run failed:', e);
                setFailure({ modelId, message: e instanceof Error ? e.message : String(e) });
            } finally {
                onProgress(null);
                onBusyChange(false);
                setRunning(false);
            }
        })();
    };

    const generate = () => {
        if (!activeModelId || running) return;
        const modelId = activeModelId;
        void (async () => {
            // Unapplied holes / hollowing change the mesh the run is placed against: ask first.
            if (onBeforeRun && !(await onBeforeRun())) return;
            if (modelHasSupports(getSnapshot(), modelId)) { setAskExisting(true); return; }
            start('plan', 'add');
        })();
    };

    const removeAll = () => {
        if (!activeModelId || running) return;
        const modelId = activeModelId;
        const n = removeAllModelSupports(modelId);
        if (n > 0) { setResult(null); setFailure(null); setShowDetails(false); }
    };

    const inputs = printInputs();
    const report: CheckerReport | null = outcome?.report ?? null;
    const sf = params.safetyFactors;

    return (
        <div
            className="space-y-1.5"
            data-peel-section=""
            data-peel-hold-current={params.holdLevel}
            data-peel-style-current={params.style}
            data-peel-has-supports={hasSupports ? '1' : '0'}
        >
            <Choice
                label="Hold"
                group="hold"
                value={params.holdLevel}
                onChange={(v) => update({ holdLevel: v })}
                options={HOLD_LEVELS.map((l) => ({
                    value: l,
                    label: LEVEL_NAME[l],
                    hint: `${LEVEL_NAME[l]}: tips must hold ${sf[l]}× the pull. Heavier when parts break off their supports; lighter when supports hold and are too many to remove. Set Medium once the calibration plate's numbers are entered.`,
                }))}
            />
            <Choice
                label="Style"
                group="style"
                value={params.style}
                onChange={(v) => update({ style: v })}
                options={STYLE_ORDER.map((s) => ({
                    value: s,
                    label: STYLE_NAME[s],
                    hint: `${STYLE_NAME[s]}: ${STYLE_SPECS[s].builtContactMm.toFixed(2)} mm tips on ${STYLE_SPECS[s].shaftMm} mm columns. ${s === 'thick' ? 'Fewer supports to remove, bigger scars.' : s === 'fine' ? 'Smaller scars, more supports.' : 'Between thick and fine.'}`,
                }))}
            />

            <Button
                onClick={generate}
                disabled={!canRun || running}
                title="Place supports by peel force: bridges, islands, overhangs, coverage, an even spread up the part, then enough tips under every layer's pull, at the chosen hold and style"
                variant="secondary"
                size="auto"
                className="w-full !h-8 text-[11px] disabled:opacity-50"
                style={{
                    borderColor: 'var(--accent)',
                    background: 'color-mix(in srgb, var(--accent), var(--surface-0) 86%)',
                    color: 'var(--accent)',
                }}
                data-peel-action="generate"
            >
                {running ? 'Running…' : 'Generate Supports'}
            </Button>
            <div className="flex gap-1.5">
                <Button
                    onClick={() => start('check')}
                    disabled={!canRun || running}
                    title="Check the supports on this model now (manual or generated) against the peel rules, at the chosen hold"
                    variant="secondary"
                    size="auto"
                    className="flex-1 !h-7 text-[10px] disabled:opacity-50"
                    data-peel-action="check"
                >
                    Check current supports
                </Button>
                <Button
                    onClick={removeAll}
                    disabled={!activeModelId || !hasSupports || running}
                    title="Remove every support and brace of this model (one undo step)"
                    variant="secondary"
                    size="auto"
                    className="flex-1 !h-7 text-[10px] disabled:opacity-50"
                    data-peel-action="remove-all"
                >
                    Remove all supports
                </Button>
            </div>
            <div className="flex gap-1.5">
                {autoLift !== undefined && onAutoLiftChange && (
                    <AutoLiftToggle autoLift={autoLift} onAutoLiftChange={onAutoLiftChange} className="min-w-0 flex-1 !h-7 px-2 text-[10px]" />
                )}
                <Button
                    onClick={() => setShowSettings(!showSettings)}
                    variant="secondary"
                    size="auto"
                    className="min-w-0 flex-1 !h-7 px-2 text-[10px]"
                    data-peel-action="settings"
                >
                    {showSettings ? 'Hide settings' : 'Peel settings'}
                </Button>
            </div>

            {showSettings && (
                <div className="rounded-md border p-2 space-y-1.5" style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-0)' }}>
                    {STYLE_ORDER.map((k) => (
                        <Row key={k} label={`Support strength — ${STYLE_NAME[k].toLowerCase()} (mm²)`} hint={STRENGTH_HINT[k]}>
                            <NumberField
                                value={params.tipHoldAreaMm2[k]}
                                testId={`strength-${k}`}
                                onCommit={(v) => update({ tipHoldAreaMm2: { ...params.tipHoldAreaMm2, [k]: v } })}
                            />
                        </Row>
                    ))}
                    {MAIN.map((f) => (
                        <Row key={f.key} label={`${f.label} (${f.unit})`} hint={f.hint}>
                            <NumberField value={params[f.key]} onCommit={(v) => update({ [f.key]: v } as Partial<PeelSupportParams>)} testId={f.key} />
                        </Row>
                    ))}
                    <div className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                        Lift speed {inputs.liftSpeedMmMin} mm/min and layer height {inputs.layerHeightMm} mm come from the {inputs.source === 'material' ? 'active material profile' : 'defaults (no material profile)'}.
                    </div>
                    <div className="flex gap-1.5">
                        <Button onClick={() => setShowAdvanced(!showAdvanced)} variant="secondary" size="auto" className="flex-1 !h-6 text-[10px]" data-peel-action="advanced">
                            {showAdvanced ? 'Hide advanced' : 'Advanced'}
                        </Button>
                        <Button
                            onClick={() => { const d = createDefaultPeelSupportParams(); setParams(d); savePeelSupportSettings(d); }}
                            variant="secondary"
                            size="auto"
                            className="!h-6 px-2 text-[10px]"
                        >
                            Reset to defaults
                        </Button>
                    </div>
                    {showAdvanced && (
                        <div className="space-y-1">
                            {HOLD_LEVELS.map((l) => (
                                <Row key={l} label={`Safety factor — ${l} (×)`} hint={`The pull tips must hold at hold level ${LEVEL_NAME[l]}.`}>
                                    <NumberField
                                        value={params.safetyFactors[l]}
                                        testId={`safety-${l}`}
                                        onCommit={(v) => update({ safetyFactors: { ...params.safetyFactors, [l]: v } })}
                                    />
                                </Row>
                            ))}
                            {HOLD_LEVELS.map((l) => (
                                <Row key={`spread-${l}`} label={`Even spread — ${l} (mm)`} hint={`At hold level ${LEVEL_NAME[l]}, no underside is farther than this from a tip below it (steeper undersides a little more). Lower: more tips, closer together.`}>
                                    <NumberField
                                        value={params.spreadRadiusMm[l]}
                                        testId={`spread-${l}`}
                                        onCommit={(v) => update({ spreadRadiusMm: { ...params.spreadRadiusMm, [l]: v } })}
                                    />
                                </Row>
                            ))}
                            {ADVANCED.map((f) => (
                                <Row key={f.key} label={f.label}>
                                    <NumberField value={params[f.key]} onCommit={(v) => update({ [f.key]: v } as Partial<PeelSupportParams>)} testId={f.key} />
                                </Row>
                            ))}
                            <Row label="Coverage curve (r mm, dz mm; …)">
                                <Input
                                    style={{ ...fieldStyle, width: '11rem' }}
                                    defaultValue={params.coverageCurve.map(([r, dz]) => `${r},${dz}`).join('; ')}
                                    key={params.coverageCurve.join('|')}
                                    onBlur={(e) => {
                                        const pairs = e.target.value.split(';').map((s) => s.split(',').map(Number))
                                            .filter((p) => p.length === 2 && p.every(Number.isFinite)) as Array<[number, number]>;
                                        if (pairs.length > 0) update({ coverageCurve: pairs });
                                    }}
                                />
                            </Row>
                        </div>
                    )}
                </div>
            )}

            {error && (
                <div className="text-[10px]" style={{ color: 'var(--danger, #d33)' }} data-peel-error="">Peel-aware run failed: {error}</div>
            )}

            {outcome && report && (
                <div
                    className="rounded-md border p-2 space-y-1"
                    style={{ borderColor: report.ok ? 'var(--border-subtle)' : 'var(--danger, #d33)', background: 'var(--surface-0)' }}
                    data-peel-report={report.ok ? 'safe' : 'not-safe'}
                    data-peel-mode={outcome.mode}
                    data-peel-tips={report.tipCount}
                    data-peel-supports={outcome.summary?.supportCount ?? ''}
                    data-peel-violations={report.violations.length}
                    data-peel-level={report.holdLevel}
                    data-peel-style={outcome.summary?.style ?? ''}
                    data-peel-plate-total={report.plateContact.totalMm2.toFixed(3)}
                    data-peel-plate-supports={report.plateContact.supportsMm2.toFixed(3)}
                    data-peel-plate-part={report.plateContact.partMm2.toFixed(3)}
                    data-peel-plate-with-supports={report.plateContact.withSupports ? '1' : '0'}
                >
                    <pre className="whitespace-pre-wrap text-[10px] leading-snug" style={{ color: 'var(--text-strong)', fontFamily: 'inherit' }}>
                        {reportText(outcome)}
                    </pre>
                    <div className="flex gap-1.5">
                        <Button onClick={() => setShowDetails(!showDetails)} variant="secondary" size="auto" className="flex-1 !h-6 text-[10px]">
                            {showDetails ? 'Hide problems' : `Problems (${report.violations.length})${report.uneven.length > 0 ? `, warnings (${report.uneven.length})` : ''}${report.specks.length > 0 ? `, notes (${report.specks.length})` : ''}`}
                        </Button>
                        <Button
                            onClick={() => { void navigator.clipboard?.writeText(`${reportText(outcome)}\n\n${reportToJson(report)}`); }}
                            variant="secondary"
                            size="auto"
                            className="!h-6 px-2 text-[10px]"
                        >
                            Copy report
                        </Button>
                    </div>
                    {showDetails && (
                        <ul className="text-[10px] space-y-0.5 max-h-48 overflow-auto" style={{ color: 'var(--text-muted)' }}>
                            {[...report.violations, ...report.uneven].slice(0, 200).map((v, i) => (
                                <li key={i}>({v.rule}) {v.text}</li>
                            ))}
                            {report.specks.slice(0, 200).map((sp, i) => (
                                <li key={`note-${i}`}>(note) {sp.text}</li>
                            ))}
                        </ul>
                    )}
                </div>
            )}

            <StructuredDialogModal
                open={askExisting}
                ariaLabel="Existing Supports Detected"
                title="Existing Supports Detected"
                subtitle="This model already has supports. How would you like to proceed?"
                iconTone="neutral"
                onClose={() => setAskExisting(false)}
                onBackdropClick={() => setAskExisting(false)}
                actions={
                    <>
                        <Button
                            onClick={() => setAskExisting(false)}
                            variant="secondary"
                            size="md"
                            title="Keep the existing supports and do nothing"
                            data-peel-existing="cancel"
                        >
                            Cancel
                        </Button>
                        <Button
                            onClick={() => { setAskExisting(false); start('plan', 'add'); }}
                            variant="secondary"
                            size="md"
                            title="Keep the existing supports, count them, and add what the peel rules still need"
                            data-peel-existing="add"
                        >
                            Add to existing
                        </Button>
                        <Button
                            onClick={() => { setAskExisting(false); start('plan', 'replace'); }}
                            variant="tinted-accent"
                            size="md"
                            className="inline-flex items-center justify-center gap-1.5"
                            title="Delete this model's supports and generate on the bare model (one undo step)"
                            data-peel-existing="replace"
                        >
                            Replace all
                        </Button>
                    </>
                }
            >
                <div className="rounded-md border p-3" style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-0)' }}>
                    <p className="text-[11px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                        Replace all removes this model&apos;s supports and generates on the bare model; one undo brings the old supports back.
                        Add to existing keeps them, counts them, and adds what the peel rules still need.
                    </p>
                </div>
            </StructuredDialogModal>
        </div>
    );
}
