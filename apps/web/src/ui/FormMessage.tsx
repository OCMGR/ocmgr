import type { ReactNode } from 'react';
import { cx } from './primitives.js';

/**
 * What a form or an action answers, on a line of its own by its button
 * (DESIGN.md, "Form message"). `ErrorLine` says what went wrong and is read
 * out at once; `DoneLine` says what happened. The words are ink and muted:
 * there is no red (theme.css's colour rule). A part of a page that did not
 * load is a `LoadError` instead, and a single action's result is a toast.
 *
 * Both draw nothing with nothing to say, so a caller can pass
 * `save.error?.message` as it is.
 */
export function ErrorLine({
  children,
  onRetry,
  as: As = 'p',
  id,
  className,
}: {
  children?: ReactNode;
  /** Adds "Try again" after the words. */
  onRetry?: (() => void) | undefined;
  /** `span` inside a sentence, `div` when it holds more than words. */
  as?: 'p' | 'span' | 'div';
  /** For the control this explains: `aria-describedby`. */
  id?: string | undefined;
  /** Layout only. */
  className?: string | undefined;
}) {
  if (children == null || children === false || children === '') return null;
  return (
    <As id={id} role="alert" className={cx('text-base text-ink wrap-anywhere', className)}>
      {children}
      {onRetry && (
        <>
          {' '}
          <button
            type="button"
            onClick={onRetry}
            className="font-medium text-accent-text hover:underline"
          >
            Try again
          </button>
        </>
      )}
    </As>
  );
}

export function DoneLine({ children, className }: { children?: ReactNode; className?: string }) {
  if (children == null || children === false || children === '') return null;
  return (
    <p role="status" className={cx('text-base text-muted wrap-anywhere', className)}>
      {children}
    </p>
  );
}
