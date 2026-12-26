import { AuthError } from '../../api/auth.js';
import { uiErrorMessage } from '../../lib/ui-error-text.js';

/** A failed request in Settings' words: REST and CLI instructions become screen actions. */
export const message = (err: unknown): string =>
  err instanceof AuthError
    ? // The sign-in library calls a workspace an organization.
      err.message.replace(/\bthis organization\b/, 'this workspace')
    : uiErrorMessage(err);

/** Grant and audience policies are sets. Changing their order is a no-op. */
export function samePolicyValues(left: readonly string[], right: readonly string[]): boolean {
  const a = new Set(left);
  const b = new Set(right);
  return a.size === b.size && [...a].every((value) => b.has(value));
}
