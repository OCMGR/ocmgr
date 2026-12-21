import type { ReactNode } from 'react';
import { cx, textTitle } from './primitives.js';

/**
 * A card groups facts that belong together (DESIGN.md rule 4, "Property
 * card"): the raised surface, a 10px radius, 16 × 14 padding, a card heading
 * (`SectionHeading level="card"`), then its rows. Secondary detail goes in the
 * footer band (base URLs, ids, where the facts came from), never behind a
 * rule inside the card.
 */
export function Card({
  heading,
  children,
  footer,
  className,
  label,
}: {
  heading?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  /** Width and layout only. */
  className?: string;
  /** A region name when the card has no visible heading. */
  label?: string;
}) {
  return (
    <section
      aria-label={label}
      className={cx('raised flex flex-col overflow-hidden rounded-sheet bg-raised', className)}
    >
      <div className="flex flex-col gap-2 px-4 py-3.5">
        {heading}
        <div className="flex min-w-0 flex-col">{children}</div>
      </div>
      {footer !== undefined && (
        <div className="flex flex-col gap-2 bg-panel px-4 py-2.5 text-fine text-muted">
          {footer}
        </div>
      )}
    </section>
  );
}

/**
 * One fact in a card: a 12px muted label in the 88px lane, the value after it
 * on one line (rule 9). A value a person can fill in and nobody has shows
 * `onAdd` as "Add…"; a value only a source can fill shows "—".
 */
export function PropertyRow({
  label,
  children,
  onAdd,
  addLabel,
}: {
  label: ReactNode;
  /** The value. `null`, `undefined` and `''` count as empty. */
  children?: ReactNode;
  onAdd?: () => void;
  /** What a screen reader hears for the add button: "Add location". */
  addLabel?: string;
}) {
  const empty = children === undefined || children === null || children === '';
  return (
    <div className="flex min-h-8 items-center gap-3">
      <span className="w-[88px] shrink-0 text-fine text-muted">{label}</span>
      <span className="min-w-0 grow truncate text-base text-ink" title={textTitle(children)}>
        {!empty ? (
          children
        ) : onAdd ? (
          <button
            type="button"
            onClick={onAdd}
            aria-label={addLabel}
            className="text-faint hover:text-accent-text"
          >
            Add…
          </button>
        ) : (
          <span className="text-muted">—</span>
        )}
      </span>
    </div>
  );
}
