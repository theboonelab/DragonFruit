"use client";

/**
 * The Auto Support panel's preset row: the run-policy selector and the Auto-Lift
 * toggle, side by side at 1:1.
 *
 * Both halves are controls over the same decision — the model sits `liftDistance`
 * above the plate or it does not, and that gap is what the generated supports have
 * to span — so they belong on one line rather than in two places a user has to
 * connect. The Auto Support panel is where a run is started; Prepare → Transform →
 * Lift keeps its own control over the same flag, and both write the one state.
 *
 * Presentational: the collection, the active id and the lift flag all arrive as
 * props, which is what lets the row be asserted without a DOM.
 */
import React from 'react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import type { MessageDescriptor } from '@lingui/core';
import { Button } from '@/components/atoms';
import type { AutoSupportPreset } from '@/supports/Settings/autoSupportPresets';
import { AutoSupportPresetSelect } from './AutoSupportPresetSelect';

/**
 * The toggle's labels. The state is in the words, not in a decoration: the button
 * says which way the flag is set, so it reads the same to someone who cannot tell
 * the accent fill from the quiet one.
 */
const AUTO_LIFT_ON = msg({ message: 'Auto-Lift ON', comment: 'Toggle button sharing a narrow row with the preset dropdown. Keep it about as short as the English.' });
const AUTO_LIFT_OFF = msg({ message: 'Auto-Lift OFF', comment: 'Toggle button sharing a narrow row with the preset dropdown. Keep it about as short as the English.' });

/**
 * What the flag does, in the terms an auto-support run cares about. Mirrors the
 * Prepare panel's own hint: lifting seats the selection at the distance, and
 * turning it off returns the selection to the height it came from.
 */
const AUTO_LIFT_HINT = msg`Lift the selected models to this distance so a support can stand under them; off returns them to the height they were at.`;

/**
 * The standard DragonFruit toggle treatment — the bracing card's quick-pick and
 * the Cut Panel's segmented selector both use it, so a toggle reads the same
 * wherever it appears: the theme accent behind the button while it is on.
 */
const ON_STYLE: React.CSSProperties = {
  borderColor: 'color-mix(in srgb, var(--accent), var(--border-subtle) 30%)',
  background: 'color-mix(in srgb, var(--accent), var(--surface-1) 85%)',
  color: 'var(--text-strong)',
};

/**
 * Off: the same button, and the same lighter fill the dropdown beside it carries,
 * so the pair reads as one row rather than a filled control next to a dark one.
 */
const OFF_STYLE: React.CSSProperties = {
  background: 'var(--surface-1)',
};

type AutoSupportPresetRowProps = {
  /** The store's collection, as the panel subscribes to it. */
  presets: readonly AutoSupportPreset[];
  /** The store's active preset id. */
  activeId: string | null;
  onSelect: (id: string) => void;
  /** The active preset's own explanation, e.g. a built-in tier's hint. */
  activeHint?: MessageDescriptor;
  /** Auto-lift, the app's one flag for it (`useTransformManager`). */
  autoLift: boolean;
  onAutoLiftChange: (enabled: boolean) => void;
};

export function AutoSupportPresetRow({
  presets,
  activeId,
  onSelect,
  activeHint,
  autoLift,
  onAutoLiftChange,
}: AutoSupportPresetRowProps) {
  return (
    <div className="flex gap-1.5" data-stock-control="preset-row">
      <div className="min-w-0 flex-1">
        <AutoSupportPresetSelect
          presets={presets}
          activeId={activeId}
          onSelect={onSelect}
          activeHint={activeHint}
        />
      </div>
      {/* A toggle button, in the app's standard shape: `aria-pressed` is the
          pressed state a toggle button carries, and the accent fill is what says it
          is on. The label states the state as well — "Auto-Lift ON" / "Auto-Lift
          OFF" — so the button reads the same to someone who cannot tell the accent
          fill from the quiet one, and so a screenshot of the row is unambiguous. */}
      <AutoLiftToggle autoLift={autoLift} onAutoLiftChange={onAutoLiftChange} />
    </div>
  );
}

/**
 * The Auto-Lift toggle on its own (patch): the peel-aware panel keeps it while the
 * preset row beside it is hidden.
 */
export function AutoLiftToggle({ autoLift, onAutoLiftChange, className = 'min-w-0 flex-1 !h-8 px-2 text-[11px]' }: {
  autoLift: boolean;
  onAutoLiftChange: (enabled: boolean) => void;
  className?: string;
}) {
  const { _ } = useLingui();
  return (
    <Button
      onClick={() => onAutoLiftChange(!autoLift)}
      aria-pressed={autoLift}
      title={_(AUTO_LIFT_HINT)}
      variant="secondary"
      size="auto"
      className={className}
      style={autoLift ? ON_STYLE : OFF_STYLE}
      data-auto-lift={autoLift ? 'on' : 'off'}
    >
      <span className="truncate">{_(autoLift ? AUTO_LIFT_ON : AUTO_LIFT_OFF)}</span>
    </Button>
  );
}

/** The app's toggle treatment, for the patch's segmented selectors. */
export const TOGGLE_ON_STYLE = ON_STYLE;
export const TOGGLE_OFF_STYLE = OFF_STYLE;
