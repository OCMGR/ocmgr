import type { HTMLAttributes, ReactNode, TdHTMLAttributes, ThHTMLAttributes } from 'react';
import { cx } from './primitives.js';

/**
 * The one table (DESIGN.md, "Table"): a 36px header of 12px muted labels,
 * 56px rows (44px compact) with a hairline under each, wash on hover and the
 * accent wash when selected. Cells are lanes with fixed widths except one,
 * which takes the slack.
 *
 * On a list page the table runs edge to edge. Inside a settings tab or a card
 * it is `framed`: a bordered, rounded box.
 *
 * Rule 5 decides each cell's `kind`: the row's name is the `anchor`, the
 * number the list is sorted by is the `figure`, plain facts are `value`, and
 * dates, sources and other quiet facts are `meta`.
 */
export function Table({
  label,
  framed = false,
  children,
  className,
}: {
  /** What a screen reader hears for the table: "Members". */
  label: string;
  framed?: boolean;
  children: ReactNode;
  className?: string;
}) {
  const table = (
    <table
      aria-label={label}
      className={cx('w-full table-fixed border-collapse text-left', !framed && className)}
    >
      {children}
    </table>
  );
  if (!framed) return table;
  return (
    <div className={cx('overflow-hidden rounded-sheet border border-rule', className)}>{table}</div>
  );
}

export function TableHead({ children, sticky = false }: { children: ReactNode; sticky?: boolean }) {
  return (
    <thead className={cx(sticky && 'sticky top-0 z-[1]')}>
      <tr className="h-thead border-b border-rule bg-ground">{children}</tr>
    </thead>
  );
}

/** A header cell. The sorted column is ink with an arrow; `aria-sort` follows. */
export function Th({
  align = 'left',
  sorted,
  width,
  className,
  children,
  ...rest
}: ThHTMLAttributes<HTMLTableCellElement> & {
  align?: 'left' | 'right';
  sorted?: 'ascending' | 'descending';
  /** A fixed lane: `w-[180px]`. Leave one column without it to take the slack. */
  width?: string;
}) {
  return (
    <th
      scope="col"
      aria-sort={sorted}
      className={cx(
        'whitespace-nowrap px-0 pr-4 text-fine first:pl-6 last:pr-6',
        sorted ? 'font-medium text-ink' : 'font-normal text-muted',
        align === 'right' && 'text-right',
        width,
        className,
      )}
      {...rest}
    >
      {children}
      {sorted && <span aria-hidden="true">{sorted === 'descending' ? ' ↓' : ' ↑'}</span>}
    </th>
  );
}

export function TableBody({ children }: { children: ReactNode }) {
  return <tbody>{children}</tbody>;
}

/** A row. Row actions (one ghost button or a ⋯ menu) go in the last cell. */
export function TableRow({
  density = 'row',
  selected = false,
  className,
  children,
  ...rest
}: HTMLAttributes<HTMLTableRowElement> & {
  density?: 'row' | 'compact';
  selected?: boolean;
}) {
  return (
    <tr
      aria-selected={selected || undefined}
      className={cx(
        'group/row border-b border-rule',
        density === 'row' ? 'h-row' : 'h-row-compact',
        selected ? 'bg-accent-wash' : 'hover:bg-wash',
        className,
      )}
      {...rest}
    >
      {children}
    </tr>
  );
}

const KIND = {
  anchor: 'text-row font-medium text-ink',
  figure: 'text-row font-semibold tabular-nums text-ink',
  value: 'text-cell text-ink',
  meta: 'text-cell text-muted',
} as const;

/** A cell. Its text is one line and cut, never wrapped (rule 9). */
export function Td({
  kind = 'value',
  align = 'left',
  width,
  className,
  children,
  ...rest
}: TdHTMLAttributes<HTMLTableCellElement> & {
  kind?: keyof typeof KIND;
  align?: 'left' | 'right';
  /** Only for a table without a header; otherwise the `Th` sets the lane. */
  width?: string;
}) {
  return (
    <td
      className={cx(
        'truncate px-0 pr-4 first:pl-6 last:pr-6',
        KIND[kind],
        kind === 'meta' && 'tabular-nums',
        align === 'right' && 'text-right',
        width,
        className,
      )}
      {...rest}
    >
      {children}
    </td>
  );
}

/** The name cell's content: an optional avatar or icon, the name, one muted line. */
export function CellAnchor({
  lead,
  children,
  secondary,
}: {
  lead?: ReactNode;
  children: ReactNode;
  secondary?: ReactNode;
}) {
  return (
    <span className="flex min-w-0 items-center gap-2.5">
      {lead}
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="truncate">{children}</span>
        {secondary !== undefined && secondary !== null && secondary !== '' && (
          <span className="truncate text-fine font-normal text-muted">{secondary}</span>
        )}
      </span>
    </span>
  );
}

/** A group's label and count across the whole table, on the panel tint. */
export function GroupHead({
  label,
  count,
  colSpan,
}: {
  label: ReactNode;
  count?: ReactNode;
  colSpan: number;
}) {
  return (
    <tr className="h-thead border-b border-rule bg-panel">
      <th scope="colgroup" colSpan={colSpan} className="px-6 text-left text-base font-semibold">
        {label}
        {count !== undefined && count !== null && (
          <span className="font-normal tabular-nums text-fine text-muted"> · {count}</span>
        )}
      </th>
    </tr>
  );
}

/** The 44px band under a table: what is loaded on the left, one action on the right. */
export function TableFooter({
  colSpan,
  children,
  action,
}: {
  colSpan: number;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <tfoot>
      <tr className="h-footer bg-panel">
        <td colSpan={colSpan} className="px-6">
          <div className="flex items-center justify-between gap-4 text-fine text-muted">
            <span>{children}</span>
            {action}
          </div>
        </td>
      </tr>
    </tfoot>
  );
}
