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
            // The note gives way first: a cut number is a wrong number.
            'max-w-full shrink-0 truncate text-fact font-semibold tabular-nums',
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

/**
 * Facts read one under another (DESIGN.md, "Fact list"): a muted label lane
 * and the value beside it, which wraps. For a receipt, an attempt or a set of
 * IDs, where a cut value is no use. A card's facts stay on one line each and
 * use `PropertyRow`.
 */
export function FactList({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <dl
      className={cx(
        'grid grid-cols-[116px_minmax(0,1fr)] gap-x-4 gap-y-2.5 text-base wrap-anywhere',
        className,
      )}
    >
      {children}
    </dl>
  );
}

/** Draws nothing for an empty value, so a list says only what is known. */
export function FactRow({ label, children }: { label: string; children: ReactNode }) {
  if (children === undefined || children === null || children === '') return null;
  return (
    <>
      <dt className="text-muted">{label}</dt>
      <dd className="min-w-0 text-ink">{children}</dd>
    </>
  );
}
