import { cx } from './primitives.js';

/**
 * A share of a whole as a thin bar, for a row that also says the number: the
 * bar itself is hidden from screen readers. `from` starts the fill part of the
 * way along, for a range, and `mark` draws an earlier value to compare with.
 * All are percentages.
 */
export function Meter({
  value,
  from,
  mark,
  tone = 'accent',
  className = 'grow',
}: {
  value: number;
  from?: number;
  mark?: number | undefined;
  /** `quiet` for a column of bars, `faded` for all but the one that matters. */
  tone?: 'accent' | 'faded' | 'quiet';
  className?: string;
}) {
  const at = (v: number) => Math.min(100, Math.max(0, v));
  const start = at(from ?? 0);
  return (
    <span
      aria-hidden="true"
      className={cx('relative block h-1.5 min-w-0 rounded-full bg-wash', className)}
    >
      <span
        className={cx(
          'absolute h-full rounded-full',
          from !== undefined && 'min-w-px',
          tone === 'quiet' ? 'bg-faint' : 'bg-accent',
          tone === 'faded' && 'opacity-45',
        )}
        style={{ left: `${start}%`, width: `${Math.max(0, at(value) - start)}%` }}
      />
      {mark !== undefined && (
        <span
          className="absolute -inset-y-1 w-0.5 -translate-x-1/2 bg-ink"
          style={{ left: `${at(mark)}%` }}
        />
      )}
    </span>
  );
}
