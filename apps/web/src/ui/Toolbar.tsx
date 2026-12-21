import type { ReactNode } from 'react';
import { cx } from './primitives.js';

/**
 * The row under a list page's header (DESIGN.md, "Toolbar"): at least 52px,
 * 32px controls 8px apart. Views (`ViewChips` or `Segmented`) come first,
 * then filters; search, sort and columns go in `end`, in that order. Filters
 * are added with an outline "Filter" button, everywhere.
 */
export function Toolbar({
  children,
  end,
  label = 'Filters',
  className,
}: {
  children?: ReactNode;
  end?: ReactNode;
  label?: string;
  /** Padding and layout only. */
  className?: string;
}) {
  return (
    <div
      role="toolbar"
      aria-label={label}
      className={cx(
        'flex min-h-toolbar flex-wrap items-center justify-between gap-2 border-b border-rule px-4 py-2.5 md:px-6',
        className,
      )}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">{children}</div>
      {end !== undefined && <div className="flex items-center gap-2">{end}</div>}
    </div>
  );
}
