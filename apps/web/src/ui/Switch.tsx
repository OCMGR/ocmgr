import { type ComponentPropsWithRef, type ReactNode, useId } from 'react';
import { cx, describedBy } from './primitives.js';

/**
 * The one on/off switch (DESIGN.md, "Switch"): 36 × 20, pink when on. It is
 * for something that takes effect at once, or that a sheet's submit turns on;
 * a choice that waits for "Save" among others is a `Checkbox`.
 *
 * With a `label` it is a row: the words on the left, at most one muted line
 * under them, the switch on the right. Without one (a table row, a card
 * header) it takes `aria-label` or `aria-labelledby`.
 */
export function Switch({
  on,
  onChange,
  label,
  description,
  className,
  ...props
}: Omit<
  ComponentPropsWithRef<'button'>,
  'type' | 'role' | 'onChange' | 'onClick' | 'aria-checked' | 'children'
> & {
  on: boolean;
  onChange: (on: boolean) => void;
  label?: ReactNode;
  description?: ReactNode;
}) {
  const labelId = useId();
  const descriptionId = useId();
  const row = label != null;
  const button = (
    <button
      {...props}
      type="button"
      role="switch"
      aria-checked={on}
      aria-labelledby={row ? labelId : props['aria-labelledby']}
      aria-describedby={describedBy(
        props['aria-describedby'],
        row && description != null ? descriptionId : undefined,
      )}
      onClick={() => onChange(!on)}
      className={cx(
        'flex h-5 min-h-0! w-9 shrink-0 cursor-pointer items-center rounded-[10px] p-0.5 transition-colors disabled:cursor-not-allowed disabled:opacity-50',
        on ? 'justify-end bg-accent' : 'justify-start bg-input-rule',
        !row && className,
      )}
    >
      <span aria-hidden="true" className="size-4 rounded-full bg-white" />
    </button>
  );
  if (!row) return button;
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: the switch above is inside it.
    <label className={cx('flex items-center justify-between gap-4', className)}>
      <span className="flex min-w-0 flex-col gap-0.5">
        <span id={labelId} className="text-base text-ink">
          {label}
        </span>
        {description != null && (
          <span id={descriptionId} className="text-fine text-muted">
            {description}
          </span>
        )}
      </span>
      {button}
    </label>
  );
}
