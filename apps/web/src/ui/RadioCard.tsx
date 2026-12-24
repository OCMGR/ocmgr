import { type ComponentPropsWithRef, type ReactNode, useId } from 'react';
import { cx, describedBy } from './primitives.js';

/**
 * One of two to four choices that each need a sentence (DESIGN.md,
 * "RadioCard"): a bordered card with a radio, a 13px title, one muted line and
 * an optional example on the right. `icon` is for a choice between products: a
 * `Tile` or a logo between the radio and the words. The chosen card has an accent border and
 * the accent wash. Put the cards in a `<fieldset>` with a `<legend>`; a choice
 * that needs no sentence is a `Segmented` or a `Select` instead.
 */
export function RadioCard({
  icon,
  title,
  description,
  example,
  className,
  ...props
}: Omit<ComponentPropsWithRef<'input'>, 'type' | 'title'> & {
  name: string;
  icon?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  /** A short sample of what this choice produces, in mono: `p•••@lattice.dev`. */
  example?: ReactNode;
}) {
  const descriptionId = useId();
  const exampleId = useId();
  return (
    <label
      className={cx(
        // On a phone the example goes under the words instead of squeezing them.
        'flex items-center gap-x-3 gap-y-1.5 rounded-panel border px-3.5 py-3 max-md:flex-wrap',
        'border-rule has-[:checked]:border-accent has-[:checked]:bg-accent-wash has-[input:not(:checked)]:hover:bg-wash',
        props.disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer',
        className,
      )}
    >
      <input
        {...props}
        type="radio"
        aria-describedby={describedBy(
          props['aria-describedby'],
          description != null ? descriptionId : undefined,
          example != null ? exampleId : undefined,
        )}
        className="size-3.5 shrink-0 accent-accent"
      />
      {icon}
      <span className="flex min-w-0 grow flex-col gap-0.5 max-md:basis-0">
        <span className="text-base font-semibold text-ink">{title}</span>
        {description != null && (
          <span id={descriptionId} aria-hidden="true" className="text-fine text-muted">
            {description}
          </span>
        )}
      </span>
      {example != null && (
        <span
          id={exampleId}
          aria-hidden="true"
          className="shrink-0 font-mono text-fine text-muted max-md:basis-full max-md:pl-[26px]"
        >
          {example}
        </span>
      )}
    </label>
  );
}
