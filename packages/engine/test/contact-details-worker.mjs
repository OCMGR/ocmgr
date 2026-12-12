import assert from 'node:assert/strict';
import { parentPort } from 'node:worker_threads';
import { register } from 'tsx/esm/api';

register();
const { carriesContactDetails, stripContactDetails, accountState } = await import(
  '../src/judgment-state.ts'
);

for (const value of [
  'a'.repeat(1_000_000),
  '用'.repeat(1_000_000),
  'a@domain '.repeat(100_000),
  'a@.... '.repeat(100_000),
  '"a\\" '.repeat(100_000),
  'phone '.concat(' '.repeat(1_000_000)),
  'phone '.concat('\u00a0'.repeat(1_000_000)),
  'phone '.concat('\u202f'.repeat(1_000_000)),
  '٤'.repeat(1_000_000),
  '+'.concat('𝟜'.repeat(500_000)),
  'call +٤\u202f'.repeat(100_000),
]) {
  assert.equal(carriesContactDetails(value), false);
  assert.equal(stripContactDetails(value), value);
}

// Screening must still inspect the original observation beyond the output
// budget: truncating before the check would let the profile field escape.
const value = `${'x'.repeat(1_000_000)} "Ada Lovelace"@[IPv6:2001:db8::1]`;
assert.equal(carriesContactDetails(value), true);
assert.deepEqual(
  accountState({
    id: 'account',
    connectionId: 'connection',
    externalId: 'external',
    sourceKind: 'github',
    observations: [
      {
        identityId: 'account',
        field: 'bio',
        value,
        valueNorm: value,
        verified: false,
        observedAt: '2026-10-02T00:00:00Z',
        ingestRunId: 'run',
      },
    ],
  }),
  { source: 'github' },
);
parentPort.postMessage('complete');
