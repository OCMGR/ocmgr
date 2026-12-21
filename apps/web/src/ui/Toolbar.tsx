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
  gutter = true,
  className,
}: {
  children?: ReactNode;
  end?: ReactNode;
  label?: string;
  /** Set to false inside a parent that already supplies the page gutter. */
  gutter?: boolean;
  /** Extra layout classes. For custom side padding, set gutter to false. */
  className?: string;
}) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: The group can include navigation and actions outside a form.
    <div
      role="group"
      aria-label={label}
      className={cx(
        'flex min-h-toolbar flex-wrap items-center justify-between gap-2 border-b border-rule py-2.5',
        gutter && 'px-4 md:px-6',
        className,
      )}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">{children}</div>
      {end !== undefined && <div className="flex items-center gap-2">{end}</div>}
    </div>
  );
}
