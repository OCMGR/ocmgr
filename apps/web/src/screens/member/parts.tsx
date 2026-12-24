import type { ReactNode } from 'react';
import { ErrorLine } from '../../ui/FormMessage.js';
import { usePhone } from '../../ui/Shell.js';
import { SourceIcon } from '../../ui/SourceIcon.js';

/*
 * DESIGN.md rule 4: related facts share a bounded card. Each rail section is a
 * raised card on the rail's panel ground, so the eye jumps card to card rather
 * than reading one long column of equally weighted lists.
 */
export const railSection =
  'flex flex-col gap-2 rounded-sheet bg-raised px-4 py-3.5 [box-shadow:var(--shadow-raised)]';
/** A card's title: 13px semibold ink, sentence case (DESIGN.md rule 2). */
export const railHeading = 'text-base font-semibold text-ink';
/** A fact's label above its value: small and muted, so the value leads. */
export const factLabel = 'text-fine text-muted';
export const textAction = 'text-fine text-accent-text hover:underline';
/** The member sidebar shares the profile card's inset, type and action size. */
export const profileCard =
  'min-w-0 rounded-sheet bg-raised p-[18px] [box-shadow:var(--shadow-raised)]';
export const panelAction = 'text-cell font-medium text-accent-text hover:underline';
export const panelFooter = 'flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-rule pt-3';

export function PanelHeader({ title, children }: { title: ReactNode; children?: ReactNode }) {
  return (
    <header className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
      <h2 className="text-section font-semibold text-ink">{title}</h2>
      {children}
    </header>
  );
}

/** Put metadata below the name so a long ID or date never competes for its width. */
export function PanelRow({
  icon,
  title,
  children,
  action,
}: {
  icon: ReactNode;
  title: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="flex min-w-0 items-start gap-2.5">
      <span className="flex h-[18px] w-4 shrink-0 items-center justify-center">{icon}</span>
      <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        <div className="text-cell font-medium text-ink">{title}</div>
        <div className="mt-0.5 text-fine text-muted">{children}</div>
      </div>
      {action}
    </div>
  );
}

export function SourceGlyph({
  source,
  phoneCode = false,
}: {
  source: string;
  phoneCode?: boolean;
}) {
  const phone = usePhone();
  if (!phoneCode || !phone) return <SourceIcon kind={source} />;
  return (
    <span title={source} className="w-6 shrink-0 font-mono text-cap text-muted">
      {{ github: 'GH', slack: 'SL', discourse: 'DC' }[source] ?? source.slice(0, 2).toUpperCase()}
    </span>
  );
}
export function Skeleton({
  rows = 5,
  label = 'Loading history',
}: {
  rows?: number;
  label?: string;
}) {
  return (
    <div role="status" aria-label={label} className="flex flex-col gap-3">
      {Array.from({ length: rows }, (_, i) => `row-${i}`).map((key) => (
        <div key={key} className="flex h-6 items-center gap-3">
          <span className="size-4 rounded-kbd bg-wash" />
          <span className="h-3 w-2/3 rounded-kbd bg-wash" />
        </div>
      ))}
    </div>
  );
}
export function Retry({ children, onRetry }: { children: ReactNode; onRetry: () => void }) {
  return (
    <ErrorLine>
      {children}{' '}
      <button type="button" className={textAction} onClick={onRetry}>
        Retry
      </button>
    </ErrorLine>
  );
}
