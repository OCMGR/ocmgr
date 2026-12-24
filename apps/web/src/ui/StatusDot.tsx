import type { ComponentProps, ReactNode } from 'react';
import { cx, textTitle } from './primitives.js';

const TONE = {
  /** Working, delivered, on. */
  healthy: 'bg-healthy',
  /** Broken: somebody has to act. */
  danger: 'bg-danger',
  /** Went wrong, or needs an answer, in a list where red would shout. */
  attention: 'bg-ink',
  accent: 'bg-accent-text',
  waiting: 'bg-muted',
  /** Off, or nothing to report. */
  quiet: 'bg-faint',
  /** Not set up yet: an outline. */
  empty: 'border border-muted',
} as const;
export type DotTone = keyof typeof TONE;

/** The 6px dot that carries a status's colour, because the words beside it stay ink. */
export function StatusDot({ tone, className }: { tone: DotTone; className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cx('inline-block size-1.5 shrink-0 rounded-full', TONE[tone], className)}
    />
  );
}

/** A status in a line or a table cell: the dot, then the words in ink. */
export function ResultDot({
  tone,
  children,
  className,
}: {
  tone: DotTone;
  children: ReactNode;
  className?: string;
}) {
  return (
    <span className={cx('inline-flex items-center gap-1.5 text-base text-ink', className)}>
      <StatusDot tone={tone} />
      {children}
    </span>
  );
}

/** A status as a bordered pill: the dot, then one or two words. */
export function DotPill({
  tone,
  children,
  wrap = false,
  className,
  ...props
}: ComponentProps<'span'> & {
  tone: DotTone;
  /** For words a person wrote: they take a second line, where a cut would hide them. */
  wrap?: boolean;
}) {
  return (
    <span
      {...props}
      className={cx(
        'inline-flex min-h-6 shrink-0 items-center gap-1.5 rounded-pill border border-rule px-2 text-badge text-ink',
        wrap ? 'py-0.5' : 'whitespace-nowrap',
        className,
      )}
    >
      <StatusDot tone={tone} />
      <span
        className={wrap ? 'min-w-0 wrap-anywhere' : 'truncate'}
        title={wrap ? undefined : textTitle(children)}
      >
        {children}
      </span>
    </span>
  );
}
