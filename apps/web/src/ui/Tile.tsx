import type { ReactNode } from 'react';
import { cx } from './primitives.js';

/**
 * The square that stands for a thing with no photo (DESIGN.md, "Tile"): a
 * provider, a gateway, a destination. It holds an icon, or the first letter
 * of `name`. 32px in a row, 40px at the top of a sheet, 56px in a hero.
 */
export function Tile({
  name,
  children,
  size = 'row',
}: {
  name?: string;
  children?: ReactNode;
  size?: 'row' | 'sheet' | 'hero';
}) {
  return (
    <span
      aria-hidden="true"
      className={cx(
        'inline-flex shrink-0 items-center justify-center bg-wash font-semibold text-ink',
        size === 'row' && 'size-8 rounded-control text-base',
        size === 'sheet' && 'size-10 rounded-control text-row',
        size === 'hero' && 'size-14 rounded-panel text-head',
      )}
    >
      {children ?? (name?.trim().charAt(0).toUpperCase() || '·')}
    </span>
  );
}
