import type { ReactNode, Ref } from 'react';
import { cx } from './primitives.js';

/**
 * Something optional that folds away (DESIGN.md, "Disclosure"): advanced
 * settings, a connection's setup, the statuses of a workflow. A chevron that
 * turns when open, a 13px semibold title, muted meta on the right. It is a
 * native `<details>`, so it needs no state, with the browser's own triangle
 * hidden.
 */
export function Disclosure({
  title,
  meta,
  defaultOpen = false,
  inset = true,
  children,
  className,
  onToggle,
  ref,
}: {
  title: ReactNode;
  meta?: ReactNode;
  defaultOpen?: boolean;
  /** Set to false when the content brings its own gutter and spacing. */
  inset?: boolean;
  children: ReactNode;
  className?: string;
  onToggle?: (open: boolean) => void;
  /** For a link elsewhere on the page that opens it and scrolls to it. */
  ref?: Ref<HTMLDetailsElement>;
}) {
  return (
    <details
      ref={ref}
      open={defaultOpen || undefined}
      onToggle={onToggle ? (event) => onToggle(event.currentTarget.open) : undefined}
      className={cx('flex flex-col [&[open]>summary>.disclosure]:rotate-90', className)}
    >
      <summary className="flex h-control cursor-pointer list-none items-center gap-2 [&::-webkit-details-marker]:hidden">
        <svg
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          className="disclosure shrink-0 text-muted"
        >
          <path d="M9 6l6 6-6 6" />
        </svg>
        <span className="grow text-base font-semibold text-ink">{title}</span>
        {meta !== undefined && <span className="text-fine text-muted">{meta}</span>}
      </summary>
      {inset ? <div className="flex flex-col gap-4 pt-3 pl-5">{children}</div> : children}
    </details>
  );
}
