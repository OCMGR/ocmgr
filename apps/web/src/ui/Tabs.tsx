import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { cx } from './primitives.js';

/**
 * The one way to switch what a page shows (DESIGN.md, "Tabs"): a row of
 * 13px labels, the current one ink and semibold over a 2px ink underline,
 * the rest muted. An optional count sits after the label in muted 12px.
 *
 * Tabs change the page; `Segmented` filters one list inside it. Nothing else
 * switches views: no pink underline, no filled chips.
 *
 * `TabBar` is the row. Inside it, a tab that changes the URL path is a router
 * `<Link>` with `tabClass(selected)`; a tab that only changes state or a
 * search parameter is a `Tab` button, because TanStack's `<Link>` marks every
 * link to the same path as the current page whatever its search says.
 */
export function TabBar({
  label,
  children,
  sticky = false,
  className,
}: {
  /** What a screen reader hears for the whole row: "Source sections". */
  label: string;
  children: ReactNode;
  /** Under a detail page's hero: stays put while the page scrolls. */
  sticky?: boolean;
  /** Padding and layout only. */
  className?: string;
}) {
  return (
    <nav
      aria-label={label}
      className={cx(
        'flex h-[42px] shrink-0 items-center gap-5 border-b border-rule',
        'max-md:overflow-x-auto max-md:[&>*]:shrink-0',
        sticky && 'sticky top-0 z-10 bg-ground',
        className,
      )}
    >
      {children}
    </nav>
  );
}

/** The classes a tab carries, for a router `<Link>` inside a `TabBar`. */
export function tabClass(selected: boolean) {
  return cx(
    'flex h-full items-center gap-1.5 whitespace-nowrap border-b-2 text-base',
    selected ? 'border-ink font-semibold text-ink' : 'border-transparent text-muted hover:text-ink',
  );
}

/** A tab's count: muted, tabular, never a badge. */
export function TabCount({ children }: { children: ReactNode }) {
  return <span className="text-fine font-normal tabular-nums text-muted">{children}</span>;
}

/** A tab that changes state rather than the path. */
export function Tab({
  selected,
  count,
  children,
  className,
  ...rest
}: Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'type'> & {
  selected: boolean;
  count?: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      className={cx(tabClass(selected), className)}
      {...rest}
    >
      {children}
      {count !== undefined && count !== null && (
        <>
          {' '}
          <TabCount>{count}</TabCount>
        </>
      )}
    </button>
  );
}
