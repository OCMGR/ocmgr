import { expect, it } from 'vitest';
import { safeResult } from '../src/setup.js';

it.each(['instance', 'cimd'])(
  'preserves the public %s app marker while scrubbing secrets',
  (owner) => {
    const result = safeResult(
      {
        ok: false,
        message: `Ask the ${owner} operator: private-token`,
        details: {
          app: owner,
          hint: `Ask the ${owner} operator to enable Server Members Intent`,
          evidence: ['private-token', { grant: 'private-grant' }],
          token: 'unrecognised-token',
        },
      },
      { app_owner: owner, token: 'private-token', instance_grant: 'private-grant' },
    );
    expect(result).toEqual({
      ok: false,
      message: `Ask the ${owner} operator: [redacted]`,
      details: {
        app: owner,
        hint: `Ask the ${owner} operator to enable Server Members Intent`,
        evidence: ['[redacted]', { grant: '[redacted]' }],
        token: '[redacted]',
      },
    });
  },
);

it('still scrubs a real credential whose value happens to equal the public marker', () => {
  expect(
    safeResult(
      { ok: true, message: 'instance', details: { app: 'instance' } },
      { app_owner: 'instance', apiKey: 'instance' },
    ),
  ).toEqual({ ok: true, message: '[redacted]', details: { app: '[redacted]' } });
});

it.each([true, false])(
  'scrubs nested keys and URL-encoded credentials before storage (ok=%s)',
  (ok) => {
    const value = 'private value/+';
    const result = safeResult(
      {
        ok,
        message: 'GET /?key=private%20value%2F%2B',
        details: {
          nested: [{ [value]: 'private+value%2F%2B' }, { 'key-private%20value%2F%2B': 'hidden' }],
          api_key: 'other-key',
          privateKey: 'other-pem',
        },
      },
      { token: value, password: 'message' },
    );
    expect(result.ok).toBe(ok);
    expect(result.message).toBe('GET /?key=[redacted]');
    expect(result.details).toEqual({
      nested: [{ '[redacted]': '[redacted]' }, { 'key-[redacted]': 'hidden' }],
      api_key: '[redacted]',
      privateKey: '[redacted]',
    });
  },
);

it('keeps structural detail keys when a credential is very short', () => {
  expect(
    safeResult(
      { ok: false, message: 'Not tried', details: { retryable: true, reason: 'x', a: 'b' } },
      { token: 'a' },
    ),
  ).toEqual({
    ok: false,
    message: 'Not tried',
    details: { retryable: true, reason: 'x', '[redacted]': 'b' },
  });
});
