/**
 * The log pattern the secondary screens share (DESIGN.md, "Table" and rule 6):
 * a source's runs, a push source's intake log and a destination's delivery
 * attempts are all "what happened, when, and did it work". One shape for all
 * three, so a person who has learnt one has learnt the others.
 *
 * - A bordered table on the sheet, its header a `bg-panel` band of 12px muted
 *   labels, rows separated by hairlines (rule 4 keeps hairlines for rows).
 * - Time stays in the first column: a log is read by when, so it is the one
 *   list that does not put a name first (a deliberate exception to rule 5).
 * - A result is a dot and a word. The dot carries the colour and the word
 *   stays ink, so a failure is visible without red type (theme.css's colour
 *   rule: a delivery that failed is this app's own failure, not a negative
 *   number about the community).
 * - A footer band says how much is loaded and carries the one total that
 *   answers "is this working" (rule 6).
 */
import type { ReactNode } from 'react';
import { cx } from './primitives.js';

export type LogColumn = {
  label: string;
  /** Fixed lanes so rows line up (rule 5): a Tailwind width, or none for the column that grows. */
  className?: string;
  align?: 'right';
};

export function LogTable({
  label,
  columns,
  children,
  footer,
  empty,
  phoneRows = false,
}: {
  phoneRows?: boolean;
  label: string;
  columns: LogColumn[];
  children: ReactNode;
  footer?: ReactNode;
  /** Shown in place of the rows; the header stays, so an empty log still says what it would hold. */
  empty?: ReactNode;
}) {
  return (
    <div
      className={cx(
        'overflow-hidden rounded-panel border border-rule',
        // A log with all its lanes scrolls sideways on a phone rather than
        // squeezing its one flexible column to a letter a line.
        !phoneRows && 'max-md:overflow-x-auto',
      )}
    >
      <table
        aria-label={label}
        className={cx(
          'w-full table-fixed border-collapse text-left',
          !phoneRows && columns.length > 3 && 'max-md:min-w-[640px]',
        )}
      >
        <thead className={phoneRows ? 'hidden md:table-header-group' : undefined}>
          <tr className="bg-panel">
            {columns.map((column) => (
              <th
                key={column.label}
                scope="col"
                className={cx(
                  'h-thead px-4 text-fine font-normal text-muted',
                  column.align === 'right' && 'text-right',
                  column.className,
                )}
              >
                {column.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {empty ? (
            <tr>
              <td colSpan={columns.length} className="border-t border-rule px-4 py-6">
                <span className="text-base text-muted">{empty}</span>
              </td>
            </tr>
          ) : (
            children
          )}
        </tbody>
      </table>
      {footer && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-rule bg-panel px-4 py-2.5 text-fine text-muted">
          {footer}
        </div>
      )}
    </div>
  );
}

/** One row. `selected` is the row whose detail is open beside the list. */
export function LogRow({
  children,
  selected = false,
  onOpen,
  label,
}: {
  children: ReactNode;
  selected?: boolean;
  /** Opens the row's detail. The whole row is the target; the first cell carries the button for keyboards. */
  onOpen?: () => void;
  label?: string;
}) {
  return (
    <tr
      aria-selected={onOpen ? selected : undefined}
      onClick={onOpen}
      className={cx(
        'border-t border-rule align-middle',
        onOpen && 'cursor-pointer hover:bg-wash',
        selected && 'bg-accent-wash hover:bg-accent-wash',
      )}
      title={label}
    >
      {children}
    </tr>
  );
}

export function LogCell({
  children,
  className,
  align,
  mono = false,
  muted = false,
}: {
  children: ReactNode;
  className?: string;
  align?: 'right';
  mono?: boolean;
  muted?: boolean;
}) {
  return (
    <td
      className={cx(
        'truncate px-4 py-2.5',
        mono ? 'font-mono text-fine' : 'text-base',
        muted ? 'text-muted' : 'text-ink',
        align === 'right' && 'text-right',
        className,
      )}
    >
      {children}
    </td>
  );
}

export type ResultTone = 'healthy' | 'attention' | 'waiting' | 'quiet';

/** A result: the dot carries the colour, the word stays ink. */
export function ResultDot({ tone, children }: { tone: ResultTone; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-base text-ink">
      <span
        aria-hidden="true"
        className={cx(
          'size-1.5 shrink-0 rounded-full',
          tone === 'healthy' && 'bg-healthy',
          tone === 'attention' && 'bg-ink',
          tone === 'waiting' && 'bg-muted',
          tone === 'quiet' && 'bg-faint',
        )}
      />
      {children}
    </span>
  );
}

/**
 * DESIGN.md's segmented control: a grey track, the chosen segment raised.
 * For a log's filter (All, Failed, …), not for navigation.
 */
export function Segmented<T extends string>({
  label,
  options,
  value,
  onChange,
  className,
}: {
  className?: string;
  label: string;
  options: { value: T; label: ReactNode }[];
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <fieldset
      aria-label={label}
      className={cx(
        'm-0 flex w-fit min-w-0 gap-0.5 rounded-panel border-0 bg-wash p-0.5',
        className,
      )}
    >
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={value === option.value}
          onClick={() => onChange(option.value)}
          className={cx(
            'rounded-control px-2.5 py-1.5 text-base whitespace-nowrap',
            value === option.value
              ? 'raised bg-raised font-semibold text-ink'
              : 'text-muted hover:text-ink',
          )}
        >
          {option.label}
        </button>
      ))}
    </fieldset>
  );
}
