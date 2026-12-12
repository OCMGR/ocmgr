import type { InputHTMLAttributes, ReactNode, Ref } from 'react';
import { cx, SearchIcon } from './primitives.js';

/**
 * The one text box (DESIGN.md, "Field"): 32px tall, the same
 * height as a `Control` so a box and a button share a baseline in a toolbar,
 * 10px of side padding, 13px text and a muted placeholder. A screen adds a
 * width and nothing else.
 */
export const inputClass =
  'h-control rounded-control border border-input-rule bg-ground px-2.5 text-base text-ink outline-none placeholder:text-muted focus:border-accent disabled:text-muted';

/**
 * A label above its control: 12px muted, 6px above the box. Fields in one form
 * sit 16px apart (`gap-4`); groups of fields 28px (`gap-7`).
 */
export function Field({
  label,
  hint,
  children,
  className,
  as: As = 'label',
}: {
  label: ReactNode;
  hint?: ReactNode;
  children: ReactNode;
  className?: string;
  /** `div` when the field holds more than one control, which a label cannot name. */
  as?: 'label' | 'div';
}) {
  return (
    <As className={cx('flex min-w-0 flex-col gap-1.5', className)}>
      <span className="text-fine font-medium text-muted">{label}</span>
      {children}
      {hint !== undefined && <span className="text-fine text-muted">{hint}</span>}
    </As>
  );
}

/**
 * The one search box: the field above with a 13px glass inside it. The
 * placeholder is a noun ("Search members"), with no trailing ellipsis, and
 * `label` is what a screen reader hears.
 */
export function SearchInput({
  phone = false,
  label,
  className,
  ref,
  ...props
}: Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'className'> & {
  label: string;
  phone?: boolean;
  /** Width and layout only: `w-[220px]`, `grow`. */
  className?: string;
  ref?: Ref<HTMLInputElement>;
}) {
  return (
    <label
      className={cx(
        'flex h-control min-w-0 items-center gap-2 rounded-control border border-input-rule bg-ground px-2.5 text-muted focus-within:border-accent',
        phone && 'max-md:h-search-m max-md:rounded-sheet max-md:border-0 max-md:bg-wash',
        className,
      )}
    >
      <span className="shrink-0" aria-hidden="true">
        <SearchIcon />
      </span>
      <input
        {...props}
        ref={ref}
        type="search"
        aria-label={label}
        className="min-w-0 grow bg-transparent text-base text-ink outline-none placeholder:text-muted"
      />
    </label>
  );
}
