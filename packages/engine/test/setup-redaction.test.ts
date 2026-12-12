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
