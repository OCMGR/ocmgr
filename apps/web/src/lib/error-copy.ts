import { ApiError } from '../api/client.js';
import { uiHint } from './ui-error-text.js';

export type ErrorAction =
  | 'fix-input'
  | 'configure'
  | 'sign-in'
  | 'back-to-list'
  | 'retry'
  | 'reconnect'
  | 'wait'
  | 'billing'
  | 'split-request'
  | 'retry-and-copy'
  | null;
export interface ErrorCopy {
  message: string;
  action: ErrorAction;
}
/**
 * A request that never reached Datum: `fetch` rejects with a TypeError whose
 * wording is the browser's own ("Failed to fetch", "NetworkError when
 * attempting to fetch resource.", "Load failed").
 */
export function isNetworkError(error: unknown): boolean {
  return (
    error instanceof TypeError &&
    /failed to fetch|fetch failed|networkerror|load failed/i.test(error.message)
  );
}
export const NETWORK_ERROR_MESSAGE = "Couldn't reach Datum. Check your connection and try again.";

/** Screens supply domain nouns and may override copy; provider hints remain visible. */
export function errorCopy(
  error: unknown,
  { thing = 'That item', provider = 'The provider' }: { thing?: string; provider?: string } = {},
): ErrorCopy {
  if (isNetworkError(error)) return { message: NETWORK_ERROR_MESSAGE, action: 'retry' };
  const code = error instanceof ApiError ? error.code : 'INTERNAL';
  if (import.meta.env.PROD && code === 'INTERNAL')
    return { message: 'Something went wrong in Datum. Please try again.', action: 'retry' };
  const detail = error instanceof Error ? error.message.replace(/[.!?]+$/, '') : 'Unknown error';
  const hint = error instanceof ApiError ? error.hint : undefined;
  const copy: Record<string, ErrorCopy> = {
    USAGE: { message: `That request couldn't be read: ${detail}.`, action: 'fix-input' },
    CONFIG: {
      message: `This workspace isn't set up for that yet: ${detail}.`,
      action: 'configure',
    },
    FORBIDDEN: { message: "You don't have access to do that.", action: null },
    UNAUTHENTICATED: { message: 'Your session has ended.', action: 'sign-in' },
    NOT_FOUND: { message: `${thing} isn't in this workspace any more.`, action: 'back-to-list' },
    CONFLICT: { message: `That clashes with something already decided: ${detail}.`, action: null },
    DATABASE: {
      message: /keys?.*(?:rebuild|rebuilding)|rebuild.*keys?/i.test(hint ?? '')
        ? 'Matching is catching up. Try again in a minute.'
        : "The database isn't answering. Try again in a moment.",
      action: 'retry',
    },
    CONNECTOR: {
      message: `${provider} didn't answer: ${detail}.`,
      action: /credential|reconnect|token|reauth/i.test(hint ?? '') ? 'reconnect' : 'retry',
    },
    RATE_LIMITED: { message: 'Too many requests. Try again in a minute.', action: 'wait' },
    PAYMENT_REQUIRED: {
      message:
        "This workspace's plan has lapsed, so changes are paused. Everything stays readable.",
      action: 'billing',
    },
    NOT_IMPLEMENTED: { message: "This isn't available on this instance.", action: null },
    PAYLOAD_TOO_LARGE: { message: "That's too large to send in one go.", action: 'split-request' },
    INTERNAL: {
      message: `Something went wrong in Datum. Retry, or report it with this message: ${detail}.`,
      action: 'retry-and-copy',
    },
  };
  const selected = copy[code] ?? copy.INTERNAL;
  // INTERNAL is always present, including for a future server error code.
  return {
    message: [selected?.message, uiHint(hint)].filter(Boolean).join(' '),
    action: selected?.action ?? null,
  };
}
