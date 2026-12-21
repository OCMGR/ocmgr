import type { ReactNode } from 'react';
import { cx, textTitle } from './primitives.js';

/**
 * A callout (DESIGN.md, "Callout"): a dot, one title, one muted line, one
 * action on the right. Never a paragraph, and at most one per screen.
 *
 * - `accent`: something pink owns, such as a pending match or a new thing.
 * - `neutral`: information the reader may need now.
 * - `attention`: a source or destination that needs fixing. Its dot is the
 *   one use of `--color-danger` here; the words stay ink (theme.css).
 */
export function Callout({
  tone = 'neutral',
  title,
  detail,
  action,
  className,
}: {
  tone?: 'accent' | 'neutral' | 'attention';
  title: ReactNode;
  detail?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cx(
        'flex items-center gap-3 rounded-[7px] py-2.5 pr-2.5 pl-3',
        tone === 'accent' ? 'bg-accent-wash' : 'bg-panel',
        className,
      )}
    >
      <span
        aria-hidden="true"
        className={cx(
          'size-1.5 shrink-0 rounded-full',
          tone === 'accent' ? 'bg-accent' : tone === 'attention' ? 'bg-danger' : 'bg-muted',
        )}
      />
      <span
        role={tone === 'attention' ? 'alert' : 'status'}
        className="flex min-w-0 grow flex-col gap-0.5"
      >
        <span className="text-base font-medium text-ink">{title}</span>
        {detail != null && (
          <span className="truncate text-fine text-muted" title={textTitle(detail)}>
            {detail}
          </span>
        )}
      </span>
      {action != null && <span className="shrink-0">{action}</span>}
    </div>
  );
}
