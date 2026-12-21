import { type ComponentPropsWithRef, type ReactNode, useId } from 'react';
import { cx, describedBy } from './primitives.js';

/** The box itself, for a table row or a header where the label is elsewhere. */
export const checkboxClass =
  'size-3.5 shrink-0 cursor-pointer accent-accent disabled:cursor-not-allowed';

/**
 * The one checkbox (DESIGN.md, "Checkbox"): a 14px box in the accent, a 13px
 * label and at most one muted 12px line under it. A box with no visible label
 * (a table row's select) takes `aria-label` and no `label`.
 */
export function Checkbox({
  label,
  description,
  className,
  ...props
}: Omit<ComponentPropsWithRef<'input'>, 'type'> & {
  label?: ReactNode;
  description?: ReactNode;
}) {
  const descriptionId = useId();
  if (label == null && description == null) {
    return <input {...props} type="checkbox" className={cx(checkboxClass, className)} />;
  }
  return (
    <label
      className={cx(
        'flex w-fit items-start gap-2 text-base',
        props.disabled ? 'cursor-not-allowed text-muted' : 'cursor-pointer text-ink',
        className,
      )}
    >
      <input
        {...props}
        type="checkbox"
        aria-describedby={describedBy(
          props['aria-describedby'],
          description != null ? descriptionId : undefined,
        )}
        className={cx(checkboxClass, 'mt-px')}
      />
      <span className="flex min-w-0 flex-col gap-0.5">
        {label != null && <span>{label}</span>}
        {description != null && (
          <span id={descriptionId} aria-hidden="true" className="text-fine text-muted">
            {description}
          </span>
        )}
      </span>
    </label>
  );
}
