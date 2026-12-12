import { randomUUID } from 'node:crypto';
import type { TenantTx } from '@ocmgr/db';
import { drizzle } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import { expect, it } from 'vitest';
import {
  attemptPublishChunk,
  markAttempted,
  markFailedChunk,
  markPublished,
  markPublishedChunk,
} from '../src/log.js';

function capture() {
  const queries: { text: string; params: unknown[] }[] = [];
  const client = {
    query: async (query: { text: string }, params: unknown[]) => {
      queries.push({ text: query.text.replace(/\s+/g, ' '), params });
      return { rows: [] };
    },
  };
  return { tx: drizzle(client as unknown as pg.Pool) as unknown as TenantTx, queries };
}
const normalize = (text: string) => text.replace(/\$\d+/g, '?');

it('bounds both the ordered locking CTE and the UPDATE target by the same chunk IDs', async () => {
  const { tx, queries } = capture();
  const ids = [randomUUID(), randomUUID()];
  await attemptPublishChunk(tx, ids, randomUUID());
  expect(queries).toHaveLength(1);
  const query = queries[0];
  if (!query) throw Error('missing claim query');
  const [cte, update] = query.text.split(' update "outbound_publications" ');
  const bound = /"(?:outbound_events|outbound_publications)"\."id" = any\(\$(\d+)::uuid\[\]\)/g;
  // Check each WHERE separately, not just two occurrences somewhere in the SQL.
  for (const part of [cte, update?.split(' where ')[1]?.split(' returning ')[0]]) {
    const matches = [...(part ?? '').matchAll(bound)];
    expect(matches).toHaveLength(1);
    expect(query.params[Number(matches[0]?.[1]) - 1]).toEqual(ids);
  }
  expect(cte).toContain('order by "outbound_events"."id" asc for update');
  expect(update).toContain('from "publication_locked"');
  expect(update).not.toContain('in (select');
});

it('uses one ordered locking statement with exactly the per-row automatic first-attempt set and guards', async () => {
  const { tx, queries } = capture();
  const ids = [randomUUID(), randomUUID()];
  const owner = randomUUID();
  await markAttempted(tx, ids[0] as string, owner, undefined, true);
  await attemptPublishChunk(tx, ids, owner);
  expect(queries).toHaveLength(2);
  const single = queries[0]?.text as string;
  const batch = queries[1]?.text as string;
  expect(batch).toContain('= any(');
  expect(batch).toContain('update "outbound_publications"');
  expect(batch).toContain('from "publication_locked" where');
  expect(batch.split(' returning ')[1]).toContain('"publication_locked"."payload"');
  expect(batch).toContain('order by "outbound_events"."id" asc for update');
  const assignments = (query: string) =>
    normalize(query.split(' set ')[1]?.split(/ where | from /)[0] ?? '');
  expect(assignments(batch)).toBe(assignments(single));
  // The only different predicate is the id set; the eligibility suffix is identical.
  const guards = (query: string) =>
    normalize(
      query
        .slice(query.lastIndexOf(' and "outbound_publications"."published_at"'))
        .split(' returning ')[0] ?? '',
    );
  expect(guards(batch).replace(/\)+$/, '')).toBe(guards(single).replace(/\)+$/, ''));
  for (const field of ['attempts', 'publish_stopped_at', 'publish_job_id', 'events_delivery_since'])
    expect(guards(batch)).toContain(field);
  for (const field of ['payload', 'redacted_at', 'created_at', 'occurred_at'])
    expect(batch.split(' returning ')[1]).toContain(field);
});

it('settles one published set with paired timestamps and the same fields and guard as markPublished', async () => {
  const { tx, queries } = capture();
  const rows = [0, 1].map((i) => ({ id: randomUUID(), at: new Date(1700000000000 + i) }));
  await markPublished(tx, rows[0]?.id as string, rows[0]?.at as Date);
  await markPublishedChunk(tx, rows);
  expect(queries).toHaveLength(2);
  const single = queries[0]?.text as string;
  const batch = queries[1]?.text as string;
  expect(batch).toContain('unnest(');
  expect(batch).toContain('"outbound_publications"."id" = settled.id');
  expect(queries[1]?.params.slice(-2)).toEqual([
    rows.map((r) => r.id),
    rows.map((r) => r.at.toISOString()),
  ]);
  const fields = (query: string) =>
    normalize(query.split(' set ')[1]?.split(/ where | from /)[0] ?? '').replace('settled.at', '?');
  expect(fields(batch)).toBe(fields(single));
  expect(batch).toContain('"outbound_publications"."published_at" is null');
  expect(batch.split(' returning ')[1]).toContain(
    'select "publication_locked"."redacted_at" from "publication_locked"',
  );
});

it('settles mixed failures once, truncates errors, and preserves stoppedAt for retryable failures', async () => {
  const { tx, queries } = capture();
  const ids = [randomUUID(), randomUUID()];
  const stoppedAt = new Date();
  await markFailedChunk(tx, [
    { id: ids[0] as string, error: 'x'.repeat(2001) },
    { id: ids[1] as string, error: 'terminal', stoppedAt },
  ]);
  expect(queries).toHaveLength(1);
  expect(queries[0]?.text).toContain('"outbound_publications"."id" = failed.id');
  expect(queries[0]?.params.slice(-3)).toEqual([
    ids,
    ['x'.repeat(2000), 'terminal'],
    [null, stoppedAt.toISOString()],
  ]);
  expect(queries[0]?.text).toContain(
    'coalesce(failed.stopped_at, "outbound_publications"."publish_stopped_at")',
  );
  expect(queries[0]?.text).toContain('"outbound_publications"."published_at" is null');
});
