import type { ReactNode } from 'react';
import { cx, textTitle } from './primitives.js';

/**
 * The top of every detail page (DESIGN.md, "Detail hero"): member,
 * organization, source, segment, destination. A 56px avatar or icon tile, the
 * 24px name with a status beside it, one line of meta, and at most three
 * actions (primary last) or the tags on the right. The `FactStrip` goes under
 * it; admin actions go in the ⋯ menu, never as buttons of their own.
 */
export function DetailHero({
  as: Heading = 'h2',
  lead,
  name,
  status,
  meta,
  end,
  className,
}: {
  /** Use h1 only when there is no PageHeader heading. */
  as?: 'h1' | 'h2';
  lead?: ReactNode;
  name: ReactNode;
  status?: ReactNode;
  /** One line. It is cut, never wrapped. */
  meta?: ReactNode;
  end?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cx(
        'flex items-center gap-4 px-4 pt-5 pb-4 md:px-6 md:pt-6 md:pb-5',
        'max-md:flex-wrap',
        className,
      )}
    >
      {lead !== undefined && <div className="shrink-0">{lead}</div>}
      <div className="flex min-w-0 grow flex-col gap-1">
        <div className="flex min-w-0 items-center gap-2.5">
          <Heading className="truncate text-hero font-semibold text-ink" title={textTitle(name)}>
            {name}
          </Heading>
          {status}
        </div>
        {meta !== undefined && (
          <p className="truncate text-base text-muted" title={textTitle(meta)}>
            {meta}
          </p>
        )}
      </div>
      {end !== undefined && <div className="flex shrink-0 items-center gap-2">{end}</div>}
    </div>
  );
}
