import type { ReactNode } from 'react';
import { cx } from './primitives.js';

/**
 * The heading of a section inside a page, a settings tab or a card
 * (DESIGN.md, "Section heading"): a title, a muted count, at most one muted
 * sentence, and at most one action on the right. `section` is 16/22 for a
 * page or settings section; `card` is 13/16 inside a `Card`.
 *
 * The action in a settings section is an outline button ("Add domain"), never
 * the pink accent: pink is for the one create action of a list page.
 */
export function SectionHeading({
  title,
  count,
  description,
  action,
  level = 'section',
  as: As = level === 'card' ? 'h3' : 'h2',
  id,
  className,
}: {
  title: ReactNode;
  count?: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  level?: 'section' | 'card';
  as?: 'h2' | 'h3' | 'h4';
  id?: string;
  className?: string;
}) {
  const big = level === 'section';
  return (
    <div
      className={cx(
        // The action goes under the title when it would leave it less than 160px.
        'flex flex-wrap justify-between gap-x-4 gap-y-2',
        // One line of text sits level with its button; a sentence keeps the button at the top.
        description === undefined ? 'items-center' : 'items-start',
        className,
      )}
    >
      <div className={cx('flex min-w-0 flex-1 basis-40 flex-col', big ? 'gap-1' : 'gap-0.5')}>
        <div className="flex items-baseline gap-1.5">
          <As id={id} className={cx('font-semibold text-ink', big ? 'text-section' : 'text-base')}>
            {title}
          </As>
          {count !== undefined && count !== null && (
            <span className="text-fine tabular-nums text-muted">{count}</span>
          )}
        </div>
        {description !== undefined && (
          <p className={cx('text-muted', big ? 'text-base' : 'text-fine')}>{description}</p>
        )}
      </div>
      {action !== undefined && <div className="flex max-w-full items-center gap-2">{action}</div>}
    </div>
  );
}
