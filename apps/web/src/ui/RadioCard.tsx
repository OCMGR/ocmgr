import type { InputHTMLAttributes, ReactNode } from 'react';
import { cx } from './primitives.js';

/**
 * One of two to four choices that each need a sentence (DESIGN.md,
 * "RadioCard"): a bordered card with a radio, a 13px title, one muted line and
 * an optional example on the right. The chosen card has an accent border and
 * the accent wash. Put the cards in a `<fieldset>` with a `<legend>`; a choice
 * that needs no sentence is a `Segmented` or a `Select` instead.
 */
export function RadioCard({
  title,
  description,
  example,
  className,
  ...props
}: Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'title'> & {
  title: ReactNode;
  description?: ReactNode;
  /** A short sample of what this choice produces, in mono: `p•••@lattice.dev`. */
  example?: ReactNode;
}) {
  return (
    <label
      className={cx(
        'flex items-center gap-3 rounded-panel border px-3.5 py-3',
        props.checked ? 'border-accent bg-accent-wash' : 'border-rule hover:bg-wash',
        props.disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer',
        className,
      )}
    >
      <input {...props} type="radio" className="size-3.5 shrink-0 accent-accent" />
      <span className="flex min-w-0 grow flex-col gap-0.5">
        <span className="text-base font-semibold text-ink">{title}</span>
        {description !== undefined && <span className="text-fine text-muted">{description}</span>}
      </span>
      {example !== undefined && (
        <span className="shrink-0 font-mono text-fine text-muted">{example}</span>
      )}
    </label>
  );
}
