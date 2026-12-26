import { ApiError, SERVER_ERROR } from '../api/client.js';
import {
  isNetworkError,
  NOT_AN_ID,
  UI_NETWORK_ERROR,
  uiErrorText,
  uiHint,
} from './ui-error-text.js';

export type ErrorAction =
  | 'fix-input'
  | 'configure'
  | 'sign-in'
  | 'back-to-list'
  | 'retry'
  | 'reconnect'
  | 'wait'
  | 'usage'
  | 'split-request'
  | 'retry-and-copy'
  | null;
export interface ErrorCopy {
  message: string;
  action: ErrorAction;
}
export { isNetworkError, UI_NETWORK_ERROR as NETWORK_ERROR_MESSAGE } from './ui-error-text.js';

/**
 * Why a read failed, for the line beside "Try again": the server's own words,
 * then what they mean, unless one already says the other.
 */
export function errorReason(error: Error): string {
  const { message } = errorCopy(error);
  const said = uiErrorText(error.message).replace(/[.!?]+$/, '');
  if (isNetworkError(error) || error.message === SERVER_ERROR || message.includes(said))
    return message;
  return `${said}. ${message}`;
}

/** Screens supply domain nouns and may override copy; provider hints remain visible. */
export function errorCopy(
  error: unknown,
  { thing = 'That item', provider = 'The provider' }: { thing?: string; provider?: string } = {},
): ErrorCopy {
  if (isNetworkError(error)) return { message: UI_NETWORK_ERROR, action: 'retry' };
  const code = error instanceof ApiError ? error.code : 'INTERNAL';
  if (error instanceof ApiError && error.message === NOT_AN_ID)
    return { message: NOT_AN_ID, action: 'back-to-list' };
  if (import.meta.env.PROD && code === 'INTERNAL')
    return { message: 'Something went wrong in Datum. Please try again.', action: 'retry' };
  const detail =
    error instanceof Error ? uiErrorText(error.message).replace(/[.!?]+$/, '') : 'Unknown error';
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
        'Changes are paused. Check the subscription in Settings → Usage. You can still read and export data.',
      action: 'usage',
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
