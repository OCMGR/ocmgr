import type { ReactNode } from 'react';
import { cx } from './primitives.js';

/**
 * One section of a settings tab (DESIGN.md, "Settings section"): the heading
 * and its one sentence share a 220px lane, 40px from the controls. The
 * lanes stack below 900px. Use 28px between sections (`gap-7` on the parent).
 * Both this component and the connector panels use the grid in theme.css.
 */
export function SettingsSection({
  title,
  description,
  children,
  id,
  className,
}: {
  title: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  id?: string;
  className?: string;
}) {
  return (
    <section aria-labelledby={id} className={cx('settings-section flex flex-col gap-3', className)}>
      <div className="flex flex-col gap-1">
        <h3 id={id} className="text-base font-semibold text-ink">
          {title}
        </h3>
        {description !== undefined && <p className="text-fine text-muted">{description}</p>}
      </div>
      <div className="flex min-w-0 grow flex-col gap-4">{children}</div>
    </section>
  );
}
