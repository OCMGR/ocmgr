import { expect, it } from 'vitest';
import { ConnectorMonthlyBudgetError, ConnectorRateLimitError } from '../src/connector.js';
import { AddEnterpriseClientInput } from '../src/enterprise-client.js';
import {
  accountLookupFailure,
  ConnectorRequestError,
  DATABASE_REFUSED_MESSAGE,
  providerUnavailable,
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

it('keeps the refused advice for a database that did not accept the connection', () => {
  expect(setupVerificationMessage('piece:postgres', DATABASE_REFUSED_MESSAGE, {})).toBe(
    verificationFailure('piece:postgres', undefined, 'refused'),
  );
});

it('says which way round a gateway client got its keys wrong', () => {
  const base = { name: 'Gateway', allowedGrants: ['token_exchange'] };
  const refusal = (input: object) =>
    AddEnterpriseClientInput.safeParse({ ...base, ...input }).error?.issues.map((i) => i.message);
  expect(refusal({ authMethod: 'private_key_jwt' })).toEqual([
    'private_key_jwt needs the HTTPS URL of the client’s public keys (JWKS).',
  ]);
  expect(
    refusal({ authMethod: 'client_secret_basic', jwksUri: 'https://gateway.example.com/jwks' }),
  ).toEqual(['Only private_key_jwt uses a JWKS URL. Leave it out for a client secret.']);
});

it.each<[string, Error, boolean]>([
  ['a failed fetch', new TypeError('fetch failed'), true],
  ['a connection closed in a body', new TypeError('terminated'), true],
  ['a timeout', new DOMException('slow', 'TimeoutError'), true],
  ['a source that is down and names a wait', new ConnectorRateLimitError(60, true), true],
  ['a rate limit', new ConnectorRateLimitError(60), false],
  ['Slack is down', slack('service_unavailable'), true],
  ['Slack has a fault', slack('internal_error'), true],
  ['Slack refuses', slack('invalid_auth'), false],
  ['DNS did not answer', fetchFailed({ lookupFailed: true }), true],
  ['an address we refuse', fetchFailed({ lookupFailed: false }), false],
  ['an unknown fault', new Error('boom'), false],
])('knows whether %s is an outage', (_, error, down) => {
  expect(providerUnavailable(error)).toBe(down);
});
function slack(code: string) {
  return Object.assign(new Error('Slack failed'), { name: 'SlackApiError', code, status: 200 });
}
function fetchFailed(egress: { lookupFailed: boolean }) {
  const cause = Object.assign(new Error('denied'), { name: 'EgressDestinationError', ...egress });
  return new TypeError('fetch failed', { cause });
}
