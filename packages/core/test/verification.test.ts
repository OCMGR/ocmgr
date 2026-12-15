import { expect, it } from 'vitest';
import { ConnectorMonthlyBudgetError, ConnectorRateLimitError } from '../src/connector.js';
import {
  accountLookupFailure,
  ConnectorRequestError,
  setupVerificationMessage,
  sourceSaveGuidance,
  verificationFailure,
  verificationGuidance,
} from '../src/verification.js';

const secret = 'private-value/+';
it.each([
  [401, 'Authentication failed'],
  [403, 'denied access'],
  [404, 'not found'],
  [408, 'timed out'],
  [429, 'limiting requests'],
  [503, 'temporarily unavailable'],
] as const)('uses only the HTTP status for %i', (status, expected) => {
  const error = Object.assign(new Error(`Authorization: ${secret}`), {
    status,
    body: encodeURIComponent(secret),
    code: secret,
  });
  const message = verificationFailure('github', error);
  expect(message).toContain(expected);
  expect(message).not.toContain('private-value');
  expect(setupVerificationMessage('github', message, { detail: secret })).toBe(message);
});
it('never borrows diagnostic text or coerces a provider status', () => {
  const message = verificationFailure(secret, { status: '401', message: secret });
  expect(message).not.toContain(secret);
  expect(message).not.toContain('401');
  expect(setupVerificationMessage('slack', verificationGuidance.slack.scope + secret, {})).toBe(
    verificationFailure('slack'),
  );
  expect(setupVerificationMessage('github', verificationGuidance.slack.scope, {})).toBe(
    verificationFailure('github'),
  );
});
it('distinguishes a rate limit from the local monthly allowance', () => {
  expect(verificationFailure('circle', new ConnectorRateLimitError(15))).toContain(
    'limiting requests',
  );
  expect(verificationFailure('circle', new ConnectorMonthlyBudgetError(new Date(0)))).toContain(
    'monthly',
  );
});
it.each(['circle', 'piece:calendly'] as const)(
  'only accepts exact, matching %s lookup advice',
  (kind) => {
    for (const reason of [
      401,
      403,
      404,
      429,
      503,
      'missing',
      'response',
      'timeout',
      'network',
    ] as const) {
      const message = accountLookupFailure(kind, reason);
      expect(sourceSaveGuidance(kind, message)).toBe(message);
      expect(sourceSaveGuidance(kind, message + secret)).toBeUndefined();
      expect(sourceSaveGuidance('slack', message)).toBeUndefined();
    }
  },
);

it.each(['network', 'timeout', 'response', 'redirect', 403] as const)(
  'discards local diagnostics for %s',
  (reason) => {
    const message = verificationFailure('bettermode', new ConnectorRequestError(reason, secret));
    expect(message).not.toContain(secret);
    expect(message).not.toContain('Verification failed.');
    expect(setupVerificationMessage('bettermode', message, {})).toBe(message);
  },
);
