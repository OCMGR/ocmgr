import type { ReactNode } from 'react';
import { AuthError } from '../../api/auth.js';
import { uiErrorMessage } from '../../lib/ui-error-text.js';

/** A failed request in Settings' words: REST and CLI instructions become screen actions. */
export const message = (err: unknown): string =>
  err instanceof AuthError ? err.message : uiErrorMessage(err);

/** Grant and audience policies are sets. Changing their order is a no-op. */
export function samePolicyValues(left: readonly string[], right: readonly string[]): boolean {
  const a = new Set(left);
  const b = new Set(right);
  return a.size === b.size && [...a].every((value) => b.has(value));
}

export function SettingRow({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <div className="settings-row">
      <div className="flex flex-col gap-1">
        <h3 className="text-base font-semibold text-ink">{title}</h3>
        {description && <p className="text-fine text-muted">{description}</p>}
      </div>
      <div className="flex min-w-0 flex-col gap-2">{children}</div>
    </div>
  );
}
