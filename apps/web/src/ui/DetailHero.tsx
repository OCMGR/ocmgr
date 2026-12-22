import type { ReactNode } from 'react';
import { cx, textTitle } from './primitives.js';

/**
 * The top of every detail page (DESIGN.md, "Detail hero"): member,
 * organization, source, segment, destination. A 56px avatar or icon tile, the
 * 24px name with a status beside it, a line of meta, and at most three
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
  gutter = true,
  className,
}: {
  /** Use h1 only when there is no PageHeader heading. */
  as?: 'h1' | 'h2';
  lead?: ReactNode;
  name: ReactNode;
  status?: ReactNode;
  /** Short facts. They wrap, because a cut one can't be read anywhere else. */
  meta?: ReactNode;
  end?: ReactNode;
  /** Set to false inside a parent that already supplies the page gutter. */
  gutter?: boolean;
  className?: string;
}) {
  return (
    <div
      className={cx(
        'flex items-center gap-4 max-md:flex-wrap',
        gutter && 'px-4 pt-5 pb-4 md:px-6 md:pt-6 md:pb-5',
        className,
      )}
    >
      {lead !== undefined && <div className="shrink-0">{lead}</div>}
      <div className="flex min-w-0 grow flex-col gap-1">
        {/* A phone has no tooltip for a cut name: the name wraps, and the status
            goes under it when they do not fit on one line. */}
        <div className="flex min-w-0 items-center gap-x-2.5 gap-y-1 max-md:flex-wrap">
          <Heading
            className="truncate text-hero font-semibold text-ink max-md:break-words max-md:whitespace-normal"
            title={textTitle(name)}
          >
            {name}
          </Heading>
          {status != null && (
            <span className="flex max-w-full shrink-0 items-center">{status}</span>
          )}
        </div>
        {meta !== undefined && (
          <p className="text-base text-muted [overflow-wrap:anywhere]">{meta}</p>
        )}
      </div>
      {end !== undefined && (
        <div className="flex max-w-full shrink-0 flex-wrap items-center gap-2 md:max-w-[50%] md:justify-end">
          {end}
        </div>
      )}
    </div>
  );
}
