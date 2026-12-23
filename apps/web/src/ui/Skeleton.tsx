import type { CSSProperties } from 'react';
import { cx } from './primitives.js';

/**
 * A grey bar that holds the place of something still loading (DESIGN.md,
 * "Loading"). `className` gives its size, close to what will replace it:
 * `h-3.5 w-64` for a line of text, `h-row` for a row. Screen readers hear
 * nothing, so the parent says what is loading (`role="status"`).
 */
export function Skeleton({
  className,
  round = false,
  style,
}: {
  className: string;
  round?: boolean;
  /** A height only known at run time: a chart's bars. */
  style?: CSSProperties;
}) {
  return (
    <span
      aria-hidden="true"
      style={style}
      className={cx(
        'block animate-pulse bg-wash motion-reduce:animate-none',
        round ? 'rounded-full' : 'rounded-chip',
        className,
      )}
    />
  );
}
