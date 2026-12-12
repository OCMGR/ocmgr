import { describe, expect, it } from 'vitest';
import { applyRecord, mappingById, planFor } from '../src/index.js';

describe('role addresses in CSV mappings', () => {
  it.each(['commonroom-upload', 'commonroom-export'])(
    '%s retains shared role emails without collapsing rows',
    (id) => {
      const mapping = structuredClone(mappingById(id));
      const stream = mapping.streams.contacts;
      if (!stream) throw new Error('no contacts');
      for (const column of Object.values(stream.columns))
        if (column.field === 'email') column.verified = true;
      const headers =
        id === 'commonroom-upload' ? ['Email', 'Full Name'] : ['primary_email', 'full_name'];
      const ctx = { connectionId: 'csv', ingestRunId: 'run', observedAt: '2026-09-14T00:00:00Z' };
      const a = applyRecord(mapping, 'contacts', ['devrel@acme.test', 'Ada Example'], ctx, {
        plan: planFor(stream, headers),
      });
      const b = applyRecord(mapping, 'contacts', ['devrel@acme.test', 'Ben Example'], ctx, {
        plan: planFor(stream, headers),
      });
      expect(a.externalId).toMatch(/^row:/);
      expect(b.externalId).not.toBe(a.externalId);
      expect(a.fragments.find((f) => f.field === 'email')).toMatchObject({
        value: 'devrel@acme.test',
        verified: false,
      });
      if (a.dedupeKey !== null) expect(a.dedupeKey).not.toBe(b.dedupeKey);
    },
  );
});

it('does not collapse distinct people when a custom mapping deduplicates only on email', () => {
  const mapping = structuredClone(mappingById('commonroom-upload'));
  const stream = mapping.streams.contacts;
  if (!stream) throw new Error('no contacts');
  stream.dedupe_key = ['email'];
  const plan = planFor(stream, ['Email', 'Full Name']);
  const ctx = { connectionId: 'csv', ingestRunId: 'run', observedAt: '2026-09-14T00:00:00Z' };
  const a = applyRecord(mapping, 'contacts', ['team@acme.test', 'Ada'], ctx, { plan });
  const b = applyRecord(mapping, 'contacts', ['team@acme.test', 'Ben'], ctx, { plan });
  expect(a.dedupeKey).not.toBe(b.dedupeKey);
});

it('drops a role-only activity row rather than inventing a person per message', () => {
  const mapping = structuredClone(mappingById('commonroom-export'));
  const stream = mapping.streams.activities;
  if (!stream) throw new Error('no activities');
  expect(stream.external_id.fallback).toBe('drop');
  const plan = planFor(stream, [
    'primary_email',
    'activity_timestamp',
    'activity_type',
    'activity_id',
  ]);
  const ctx = { connectionId: 'csv', ingestRunId: 'run', observedAt: '2026-09-14T00:00:00Z' };
  const rows = ['one', 'two'].map((id) =>
    applyRecord(mapping, 'activities', ['team@acme.test', ctx.observedAt, 'post', id], ctx, {
      plan,
    }),
  );
  // The mailbox cannot be the actor — that would merge everybody who answers
  // it — and a per-row hash is not a person either: it would make one member
  // per message and inflate every headline count the product publishes. The
  // stream says `drop`, and `drop` is the answer. Verify counts the rows.
  for (const row of rows) {
    expect(row.externalId).toBeNull();
    expect(row.activities).toEqual([]);
    expect(row.fragments).toEqual([]);
    expect(row.noUsableKey).toBe(true);
  }
  // A real id takes precedence over the role-mailbox fallback.
  const identified = applyRecord(
    mapping,
    'activities',
    ['team@acme.test', ctx.observedAt, 'post', 'three', 'tok-9'],
    ctx,
    {
      plan: planFor(stream, [
        'primary_email',
        'activity_timestamp',
        'activity_type',
        'activity_id',
        'contact_token',
      ]),
    },
  );
  expect(identified.externalId).toBe('contact_token:tok-9');
  expect(identified.activities[0]?.identityExternalId).toBe('contact_token:tok-9');
});

it('keeps a row-hash contact id stable when a header is left unmapped', () => {
  // Only a *role* row folds the unclaimed cells into its hash. An ordinary
  // row-hash contact excludes them to keep its id stable across imports.
  const mapping = structuredClone(mappingById('commonroom-upload'));
  const stream = mapping.streams.contacts;
  if (!stream) throw new Error('no contacts');
  const ctx = { connectionId: 'csv', ingestRunId: 'run', observedAt: '2026-09-14T00:00:00Z' };
  const bare = applyRecord(mapping, 'contacts', ['', 'Ada Example'], ctx, {
    plan: planFor(stream, ['Email', 'Full Name']),
  });
  const withExtra = applyRecord(mapping, 'contacts', ['', 'Ada Example', 'anything at all'], ctx, {
    plan: planFor(stream, ['Email', 'Full Name', 'Some Unclaimed Header']),
  });
  expect(bare.externalId).toMatch(/^row:/);
  expect(withExtra.externalId).toBe(bare.externalId);
});

it('treats a declared column named row as a real key and preserves the activity actor', () => {
  const mapping = structuredClone(mappingById('commonroom-export'));
  const stream = mapping.streams.activities;
  if (!stream?.columns.contact_token) throw new Error('no activities');
  stream.columns.row = { ...stream.columns.contact_token, aliases: ['row'] };
  stream.external_id.from = ['row'];
  const result = applyRecord(
    mapping,
    'activities',
    ['event-1', 'person-1', '2026-09-14T00:00:00Z', 'post'],
    { connectionId: 'csv', ingestRunId: 'run', observedAt: '2026-09-14T00:00:00Z' },
    { plan: planFor(stream, ['row', 'contact_token', 'activity_timestamp', 'activity_type']) },
  );
  expect(result.externalId).toBe('row:event-1');
  expect(result.noUsableKey).toBe(false);
  expect(result.activities[0]?.identityExternalId).toBe('contact_token:person-1');
});
