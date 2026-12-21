import type { ReactNode } from 'react';
import { cx } from './primitives.js';

/**
 * One section of a settings tab (DESIGN.md, "Settings section"): the heading
 * and its one sentence in a 260px lane on the left, the controls on the
 * right. On a phone the lanes stack. Sections sit 32px apart (`gap-8` on the
 * parent), with space, never a rule, between them (rule 4).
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
    <section
      aria-labelledby={id}
      className={cx('flex flex-col gap-3 md:flex-row md:items-start md:gap-10', className)}
    >
      <div className="flex flex-col gap-1 md:w-[260px] md:shrink-0">
        <h3 id={id} className="text-base font-semibold text-ink">
          {title}
        </h3>
        {description !== undefined && <p className="text-fine text-muted">{description}</p>}
      </div>
      <div className="flex min-w-0 grow flex-col gap-4">{children}</div>
    </section>
  );
}
