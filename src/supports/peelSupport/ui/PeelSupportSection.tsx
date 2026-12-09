'use client';

/**
 * Peel-aware supports in the Auto Supports panel: its own button beside the stock
 * one, a check of whatever supports the model has now, the settings group, and the
 * report of the last run. English only (no catalog entries for this patch).
 */
import React from 'react';
import { Button, Input } from '@/components/atoms';
import { getSnapshot } from '@/supports/state';
import { checkerSummary, reportToJson, type CheckerReport } from '../checker/checker';
import { createDefaultPeelSupportParams, normalizePeelSupportParams, type PeelSupportParams } from '../params';
import {
    checkCurrentSupports, loadPeelSupportSettings, printInputs, runPeelSupports, savePeelSupportSettings, type PeelRunOutcome,
} from '../peelSupportClient';

export interface PeelSupportSectionProps {
    activeModelId: string | null;
    canRun: boolean;
    onBusyChange: (busy: boolean) => void;
    onProgress: (p: { phase: string; done: number; total: number } | null) => void;
    onBeforeRun?: () => Promise<boolean>;
}

type NumKey = {
    [K in keyof PeelSupportParams]: PeelSupportParams[K] extends number ? K : never
}[keyof PeelSupportParams];

/** The six user-facing settings (overview "Settings"); tip sizes are three numbers. */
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
    React.useEffect(() => { setText(String(value)); }, [value]);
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

function reportText(outcome: PeelRunOutcome): string {
    const lines: string[] = [];
    const s = outcome.summary;
    const r = outcome.report;
    if (outcome.mode === 'plan' && s) {
        lines.push(`Peel-aware run: ${s.newTipCount} new tips (${s.manualTipCount} kept from before), ${s.supportCount} supports on the model.`);
        const by = Object.entries(s.tipsBySource).filter(([k, n]) => k !== 'existing' && n > 0).map(([k, n]) => `${k} ${n}`).join(', ');
        if (by) lines.push(`Tips by pass: ${by}; stepped up a style: ${s.upgrades}; spots no column could reach: ${s.placementFailures}.`);
        lines.push(s.thinColumns.length === 0
            ? 'Columns: every new column is thicker than 2× its tip and its height ÷ 25.'
            : `Columns: ${s.thinColumns.length} new columns are thinner than 2× tip or height ÷ 25.`);
    } else {
        lines.push(`Check of the current supports: ${r.tipCount} tips.`);
    }
    lines.push(`Lift ${outcome.inputs.liftSpeedMmMin} mm/min, layer ${outcome.inputs.layerHeightMm} mm${outcome.inputs.source === 'fallback' ? ' (no material profile: defaults)' : ' (active material)'}.`);
    lines.push(checkerSummary(r));
    return lines.join('\n');
}

export function PeelSupportSection({ activeModelId, canRun, onBusyChange, onProgress, onBeforeRun }: PeelSupportSectionProps) {
    const [params, setParams] = React.useState<PeelSupportParams>(() => loadPeelSupportSettings());
    const [showSettings, setShowSettings] = React.useState(false);
    const [showAdvanced, setShowAdvanced] = React.useState(false);
    const [running, setRunning] = React.useState(false);
    // Report and error belong to the model they were computed for; another active model shows neither.
    const [result, setResult] = React.useState<{ modelId: string; outcome: PeelRunOutcome } | null>(null);
    const [failure, setFailure] = React.useState<{ modelId: string; message: string } | null>(null);
    const outcome = result && result.modelId === activeModelId ? result.outcome : null;
    const error = failure && failure.modelId === activeModelId ? failure.message : null;
    const [showDetails, setShowDetails] = React.useState(false);

    const update = (next: Partial<PeelSupportParams>) => {
        const p = normalizePeelSupportParams({ ...params, ...next });
        setParams(p);
        savePeelSupportSettings(p);
    };

    const run = (mode: 'plan' | 'check') => {
        if (!activeModelId || running) return;
        const modelId = activeModelId;
        void (async () => {
            if (mode === 'plan' && onBeforeRun && !(await onBeforeRun())) return;
            setRunning(true);
            setFailure(null);
            onBusyChange(true);
            try {
                const out = mode === 'plan'
                    ? await runPeelSupports(modelId, params, (p) => onProgress(p))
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

    const inputs = printInputs();
    const report: CheckerReport | null = outcome?.report ?? null;
    const hasSupports = activeModelId ? Object.values(getSnapshot().trunks).some((t) => t.modelId === activeModelId) : false;

    return (
        <div className="space-y-1.5" data-peel-section="">
            <Button
                onClick={() => run('plan')}
                disabled={!canRun || running}
                title="Place supports by peel force: bridges, islands, overhangs, coverage, then enough tips under every layer's pull. Keeps the supports already on the model."
                variant="secondary"
                size="auto"
                className="w-full !h-8 text-[11px] disabled:opacity-50"
                data-peel-action="generate"
            >
                {running ? 'Running…' : 'Generate Supports (peel-aware)'}
            </Button>
            <div className="flex gap-1.5">
                <Button
                    onClick={() => run('check')}
                    disabled={!canRun || running}
                    title="Check the supports on this model now (stock, manual or peel-aware) against the peel rules"
                    variant="secondary"
                    size="auto"
                    className="flex-1 !h-7 text-[10px] disabled:opacity-50"
                    data-peel-action="check"
                >
                    {hasSupports ? 'Check current supports' : 'Check (no supports yet)'}
                </Button>
                <Button
                    onClick={() => setShowSettings(!showSettings)}
                    variant="secondary"
                    size="auto"
                    className="!h-7 px-2 text-[10px]"
                    data-peel-action="settings"
                >
                    {showSettings ? 'Hide settings' : 'Peel settings'}
                </Button>
            </div>

            {showSettings && (
                <div className="rounded-md border p-2 space-y-1.5" style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-0)' }}>
                    {MAIN.map((f) => (
                        <Row key={f.key} label={`${f.label} (${f.unit})`} hint={f.hint}>
                            <NumberField value={params[f.key]} onCommit={(v) => update({ [f.key]: v } as Partial<PeelSupportParams>)} testId={f.key} />
                        </Row>
                    ))}
                    <Row label="Support strength fine / standard / thick (mm²)" hint="Layer area one tip of each style holds at 240 mm/min lift. Set each from its row of the calibration plate.">
                        {(['fine', 'standard', 'thick'] as const).map((k) => (
                            <NumberField
                                key={k}
                                value={params.tipHoldAreaMm2[k]}
                                testId={`strength-${k}`}
                                onCommit={(v) => update({ tipHoldAreaMm2: { ...params.tipHoldAreaMm2, [k]: v } })}
                            />
                        ))}
                    </Row>
                    <Row label="Safety factor light / medium / heavy (×)">
                        {(['light', 'medium', 'heavy'] as const).map((k) => (
                            <NumberField
                                key={k}
                                value={params.safetyFactors[k]}
                                testId={`safety-${k}`}
                                onCommit={(v) => update({ safetyFactors: { ...params.safetyFactors, [k]: v } })}
                            />
                        ))}
                    </Row>
                    <div className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                        Lift speed {inputs.liftSpeedMmMin} mm/min and layer height {inputs.layerHeightMm} mm come from the {inputs.source === 'material' ? 'active material profile' : 'defaults (no material profile)'}.
                    </div>
                    <div className="flex gap-1.5">
                        <Button onClick={() => setShowAdvanced(!showAdvanced)} variant="secondary" size="auto" className="flex-1 !h-6 text-[10px]">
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
                    data-peel-tips={report.tipCount}
                    data-peel-supports={outcome.summary?.supportCount ?? ''}
                    data-peel-violations={report.violations.length}
                >
                    <pre className="whitespace-pre-wrap text-[10px] leading-snug" style={{ color: 'var(--text-strong)', fontFamily: 'inherit' }}>
                        {reportText(outcome)}
                    </pre>
                    <div className="flex gap-1.5">
                        <Button onClick={() => setShowDetails(!showDetails)} variant="secondary" size="auto" className="flex-1 !h-6 text-[10px]">
                            {showDetails ? 'Hide problems' : `Problems (${report.violations.length})`}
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
                            {report.violations.slice(0, 200).map((v, i) => (
                                <li key={i}>({v.rule}) {v.text}</li>
                            ))}
                        </ul>
                    )}
                </div>
            )}
        </div>
    );
}
