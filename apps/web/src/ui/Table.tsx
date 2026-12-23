import type { ComponentPropsWithRef, ReactNode } from 'react';
import { LoadError } from './LoadError.js';
import { cx, textTitle } from './primitives.js';

/** The page gutter on a phone, for a table that runs edge to edge there. */
export const phoneGutter = 'max-md:[&_tr>:first-child]:pl-4 max-md:[&_tr>:last-child]:pr-4';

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
  columns = 'lanes',
  className,
  frameClassName,
  ...rest
}: ComponentPropsWithRef<'table'> & {
  /** What a screen reader hears for the table: "Members". */
  label: string;
  framed?: boolean;
  /**
   * `lanes` have the widths the header gives them. `content` is for columns
   * nobody can plan, such as a query's result: each is as wide as its values,
   * and a framed table scrolls sideways when they do not fit.
   */
  columns?: 'lanes' | 'content';
  /** Extra classes for the wrapper when framed. */
  frameClassName?: string;
}) {
  const table = (
    <table
      {...rest}
      aria-label={label}
      className={cx(
        'w-full border-collapse text-left',
        columns === 'lanes' ? 'table-fixed' : 'table-auto',
        className,
      )}
    />
  );
  if (!framed) return table;
  return (
    <div
      className={cx(
        // The frame closes the box, so the last row draws no line of its own.
        'rounded-sheet border border-rule [&_tbody:last-child>tr:last-child]:border-b-0',
        phoneGutter,
        columns === 'lanes' ? 'overflow-clip' : 'overflow-x-auto',
        frameClassName,
      )}
    >
      {table}
    </div>
  );
}

export function TableHead({
  children,
  sticky = false,
  className,
  ...rest
}: ComponentPropsWithRef<'thead'> & { sticky?: boolean }) {
  return (
    <thead {...rest} className={cx(sticky && 'sticky top-0 z-[1]', className)}>
      <tr className="h-thead border-b border-rule bg-ground">{children}</tr>
    </thead>
  );
}

/**
 * A header cell. The sorted column is ink with an arrow; `aria-sort` follows.
 * `onSort` makes the label a button, for a column that people can sort by.
 */
export function Th({
  align = 'left',
  sorted,
  onSort,
  width,
  className,
  children,
  ...rest
}: Omit<ComponentPropsWithRef<'th'>, 'scope' | 'aria-sort'> & {
  align?: 'left' | 'right';
  sorted?: 'ascending' | 'descending' | undefined;
  onSort?: (() => void) | undefined;
  /** A fixed lane: `w-[180px]`. Leave one column without it to take the slack. */
  width?: string | undefined;
}) {
  const text = (
    <>
      {children}
      {sorted && <span aria-hidden="true">{sorted === 'descending' ? ' ↓' : ' ↑'}</span>}
    </>
  );
  return (
    <th
      {...rest}
      scope="col"
      aria-sort={sorted}
      className={cx(
        'whitespace-nowrap px-0 pr-4 text-fine first:pl-6 last:pr-6',
        sorted ? 'font-medium text-ink' : 'font-normal text-muted',
        align === 'right' && 'text-right',
        width,
        className,
      )}
    >
      {onSort ? (
        <button type="button" onClick={onSort} className="hover:text-ink">
          {text}
        </button>
      ) : (
        text
      )}
    </th>
  );
}

/**
 * The header of a two-lane phone table: read out, never drawn. The first lane
 * is the name and its muted lines, the second a status over a time.
 */
export function PhoneTableHead({
  first,
  second,
  secondWidth = 'w-[140px]',
}: {
  first: string;
  second: string;
  secondWidth?: string;
}) {
  return (
    <>
      <colgroup>
        <col />
        <col className={secondWidth} />
      </colgroup>
      <thead className="sr-only">
        <tr>
          <th scope="col">{first}</th>
          <th scope="col">{second}</th>
        </tr>
      </thead>
    </>
  );
}

/** What a table says in place of its rows while it loads, when it fails and when it is empty. */
export function TableMessage({ colSpan, children }: { colSpan: number; children: ReactNode }) {
  return (
    <TableBody>
      <tr>
        <td colSpan={colSpan} className="px-4 py-6 text-base text-muted md:px-6">
          {children}
        </td>
      </tr>
    </TableBody>
  );
}

/**
 * A read that failed, as a row of its table. When rows are already on screen
 * they stay: a failed refresh goes above them ("the latest deliveries"), a
 * failed next page below them ("more actions").
 */
export function TableLoadError({
  colSpan,
  what,
  reason,
  onRetry,
}: {
  colSpan: number;
  what: string;
  /** The server's own sentence, for a read that can be refused. */
  reason?: string | undefined;
  onRetry: () => void;
}) {
  return (
    <TableMessage colSpan={colSpan}>
      <LoadError what={what} reason={reason} onRetry={onRetry} />
    </TableMessage>
  );
}

export function TableBody(props: ComponentPropsWithRef<'tbody'>) {
  return <tbody {...props} />;
}

/** A row. Row actions (one ghost button or a ⋯ menu) go in the last cell. */
export function TableRow({
  density = 'row',
  selected = false,
  className,
  children,
  ...rest
}: Omit<ComponentPropsWithRef<'tr'>, 'aria-selected'> & {
  density?: 'row' | 'compact';
  selected?: boolean;
}) {
  return (
    <tr
      {...rest}
      data-selected={selected || undefined}
      className={cx(
        'group/row border-b border-rule',
        density === 'row' ? 'h-row' : 'h-row-compact',
        selected ? 'bg-accent-wash' : 'hover:bg-wash',
        className,
      )}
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
  /** A number below zero, the one red a table spends. */
  negative: 'text-cell text-danger',
} as const;

/**
 * A cell. Its text is one line and cut, never wrapped (rule 9). `wrap` is for
 * chips and counts, where a cut would hide one with no way to read it.
 */
export function Td({
  kind = 'value',
  align = 'left',
  width,
  wrap = false,
  className,
  children,
  ...rest
}: ComponentPropsWithRef<'td'> & {
  kind?: keyof typeof KIND;
  align?: 'left' | 'right';
  /** Only for a table without a header; otherwise the `Th` sets the lane. */
  width?: string;
  wrap?: boolean;
}) {
  return (
    <td
      className={cx(
        'px-0 pr-4 first:pl-6 last:pr-6',
        wrap ? 'py-1.5 whitespace-normal' : 'truncate',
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

/**
 * The name cell's content: an optional avatar or icon, the name, one muted
 * line. A table too narrow for its lanes passes what they held as `fold`: a
 * line each under the name, all of it wrapped and none of it cut.
 */
export function CellAnchor({
  lead,
  children,
  secondary,
  fold,
}: {
  lead?: ReactNode;
  children: ReactNode;
  secondary?: ReactNode;
  fold?: readonly ReactNode[] | false | undefined;
}) {
  const lines = fold || [];
  const folded = !!fold;
  const line = folded ? 'whitespace-normal wrap-anywhere' : 'truncate';
  return (
    <span className={cx('flex min-w-0 gap-2.5', folded ? 'items-start' : 'items-center')}>
      {lead}
      <span className="flex min-w-0 flex-col gap-0.5 [&_:focus-visible]:-outline-offset-2">
        <span className={line} title={folded ? undefined : textTitle(children)}>
          {children}
        </span>
        {secondary !== undefined && secondary !== null && secondary !== '' && (
          <span
            className={cx('text-fine font-normal text-muted', line)}
            title={folded ? undefined : textTitle(secondary)}
          >
            {secondary}
          </span>
        )}
        {lines.map(
          (item, index) =>
            item != null &&
            item !== false &&
            item !== '' && (
              // biome-ignore lint/suspicious/noArrayIndexKey: the lines of one row never reorder.
              <span key={index} className={cx('text-fine font-normal text-muted', line)}>
                {item}
              </span>
            ),
        )}
      </span>
    </span>
  );
}

/** Each group gets its own TableBody, starting with its label and count. */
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
      <th scope="rowgroup" colSpan={colSpan} className="px-6 text-left text-base font-semibold">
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
