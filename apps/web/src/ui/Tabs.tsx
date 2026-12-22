import type { ComponentPropsWithRef, ReactNode } from 'react';
import { cx } from './primitives.js';

/**
 * The one way to switch what a page shows (DESIGN.md, "Tabs"): a row of
 * 13px labels, the current one ink and semibold over a 2px ink underline,
 * the rest muted. An optional count sits after the label in muted 12px.
 *
 * Tabs change the page; `Segmented` filters one list inside it. Nothing else
 * switches views: no pink underline, no filled chips.
 *
 * Inside a `TabBar`, use a router `<Link>` for path or search changes with
 * `tabClass(selected)`, `activeOptions={{ exact: true, includeSearch: true }}`
 * and `aria-current="page"` on the current tab. Use `Tab` for local state.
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
  /** Add the page gutter here when needed, e.g. `px-6`. */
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
    'flex h-full items-center gap-1.5 whitespace-nowrap border-b-2 text-base max-md:focus-visible:-outline-offset-2',
    selected ? 'border-ink font-semibold text-ink' : 'border-transparent text-muted hover:text-ink',
  );
}

/** A tab's count: muted, tabular, never a badge. */
export function TabCount({ children }: { children: ReactNode }) {
  return <span className="text-fine font-normal tabular-nums text-muted">{children}</span>;
}

/** A tab that changes local state. */
export function Tab({
  selected,
  count,
  children,
  className,
  ...rest
}: Omit<ComponentPropsWithRef<'button'>, 'type' | 'aria-pressed'> & {
  selected: boolean;
  count?: ReactNode;
}) {
  return (
    <button
      {...rest}
      type="button"
      aria-pressed={selected}
      className={cx(tabClass(selected), className)}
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
