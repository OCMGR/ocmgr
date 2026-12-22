import type { ReactNode } from 'react';
import { cx } from './primitives.js';

const styles = {
  source: {
    healthy: ['Healthy', 'bg-healthy', 'text-ink'],
    ingesting: ['Ingesting', 'bg-healthy', 'text-ink'],
    no_recent_data: ['No recent data', 'bg-faint', 'text-ink'],
    paused: ['Paused', 'bg-faint', 'text-muted'],
    never: ['Never run', 'bg-faint', 'text-muted'],
    sink: ['Sink', 'bg-faint', 'text-muted'],
    attention: ['Needs attention', 'bg-danger', 'text-danger'],
  },
  engagement: {
    warming: ['Warming', '', 'text-healthy'],
    active: ['Active', '', 'text-ink'],
    cooling: ['Cooling', '', 'text-ink'],
    quiet: ['Quiet', '', 'text-ink'],
  },
  routing: {
    active: ['Active', 'bg-healthy', 'text-ink'],
    paused: ['Paused: needs Slack permission', 'bg-danger', 'text-danger'],
    draft: ['draft', '', 'text-muted'],
    disabled: ['Disabled', '', 'text-muted'],
  },
  refresh: {
    refreshing: ['Refreshing…', 'bg-healthy', 'text-healthy'],
    evaluating: ['evaluating…', 'bg-healthy', 'text-healthy'],
    settled: ['settled', 'bg-faint', 'text-muted'],
    broken: ['filter broken', '', 'text-danger'],
  },
  delivery: {
    on: ['On', 'bg-healthy', 'text-ink'],
    allowed: ['Allowed', 'bg-healthy', 'text-ink'],
    off: ['Off', 'bg-faint', 'text-ink'],
    unreachable: ['Unreachable', 'bg-danger', 'text-danger'],
  },
  movement: { entered: ['▲ entered', '', 'text-healthy'], left: ['▼ left', '', 'text-ink'] },
  delta: {
    up: ['▲', '', 'text-healthy'],
    down: ['▼', '', 'text-danger'],
    flat: ['flat', '', 'text-muted'],
    new: ['new', '', 'text-muted'],
    reply: ['', '', 'text-ink'],
  },
} as const;
type Family = keyof typeof styles;
type Status = { [F in Family]: { family: F; state: keyof (typeof styles)[F] } }[Family];
export type StatusWordProps = Status & {
  secondLine?: ReactNode;
  dotSize?: 6 | 8 /** A numeric delta or duration, never provider status text. */;
  value?: string;
};
export function StatusWord({ family, state, secondLine, dotSize = 6, value }: StatusWordProps) {
  const [word, dot, colour] = (styles[family] as Record<string, readonly [string, string, string]>)[
    state
  ] ?? ['', '', 'text-muted'];
  return (
    <span className="inline-flex flex-col gap-0.5 text-base">
      <span
        className={cx(
          'inline-flex items-center gap-1.5',
          colour,
          family === 'routing' &&
            state === 'draft' &&
            'rounded-chip border border-input-rule px-1.5 font-mono text-cap',
        )}
      >
        {dot && (
          <span
            aria-hidden="true"
            className={cx('shrink-0 rounded-[3px]', dot)}
            style={{ width: dotSize, height: dotSize }}
          />
        )}
        <span>
          {word}
          {family === 'delta' && value ? ` ${value}` : ''}
        </span>
      </span>
      {secondLine && <span className="text-fine text-muted">{secondLine}</span>}
    </span>
  );
}
