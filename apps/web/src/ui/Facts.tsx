import type { ReactNode } from 'react';
import { cx } from './primitives.js';

/**
 * DESIGN.md rule 6, the key facts strip: a handful of numbers in one bordered
 * row, each a small muted label above a 20px semibold value. The member
 * profile, an organisation and Settings → Usage all summarise with it, so a
 * summary looks like a summary wherever it is.
 */
export function FactStrip({
  label,
  children,
  columns = 4,
  phoneColumns = 2,
}: {
  label: string;
  children: ReactNode;
  /** `auto` shares the row between however many facts there are. */
  columns?: 2 | 3 | 4 | 'auto';
  phoneColumns?: 2 | 3;
}) {
  return (
    <dl
      aria-label={label}
      className={cx(
        'grid divide-x divide-rule rounded-sheet border border-rule',
        phoneColumns === 3 ? 'max-md:grid-cols-3' : 'max-md:grid-cols-2 max-md:divide-x-0',
        columns === 2 && 'grid-cols-2',
        columns === 3 && 'grid-cols-3',
        columns === 4 && 'grid-cols-4',
        columns === 'auto' && 'md:grid-flow-col md:auto-cols-fr',
      )}
    >
      {children}
    </dl>
  );
}

export function Fact({
  label,
  value,
  note,
  positive,
}: {
  label: ReactNode;
  value: ReactNode;
  note?: ReactNode;
  /** A gain worth the one green on the strip. */
  positive?: boolean;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1 px-4 py-3">
      <dt className="truncate text-fine text-muted">{label}</dt>
      <dd className="flex min-w-0 items-baseline gap-2">
        <span
          className={cx(
            'truncate text-fact font-semibold tabular-nums',
            positive ? 'text-healthy' : 'text-ink',
          )}
        >
          {value}
        </span>
        {note !== undefined && (
          <span className="min-w-0 truncate text-fine text-muted">{note}</span>
        )}
      </dd>
    </div>
  );
}
