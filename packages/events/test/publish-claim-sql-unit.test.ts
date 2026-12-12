import { randomUUID } from 'node:crypto';
import type { TenantTx } from '@ocmgr/db';
import { drizzle } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import { expect, it } from 'vitest';
import { attemptPublishChunk } from '../src/log.js';

it('bounds body locks and the state target while returning the locked body through one CTE join', async () => {
  const queries: { text: string; params: unknown[] }[] = [];
  const client = {
    query: async (query: { text: string }, params: unknown[]) => {
      queries.push({ text: query.text, params });
      return { rows: [] };
    },
  } as unknown as pg.Pool;
  const workspaceId = randomUUID();
  const tx = Object.assign(drizzle(client), { workspaceId }) as unknown as TenantTx;
  const ids = [randomUUID(), randomUUID()];
  const owner = randomUUID();
  await attemptPublishChunk(tx, ids, owner);
  expect(queries).toHaveLength(1);
  const text = queries[0]?.text ?? '';
  expect(text).toContain('"outbound_events"."id" = any(');
  expect(text).toContain('"outbound_publications"."id" = any(');
  expect(text).toContain('"outbound_publications"."workspace_id" =');
  expect(queries[0]?.params).toContain(workspaceId);
  expect(queries[0]?.params.filter(Array.isArray)).toEqual([ids, ids]);
  expect(text).toContain('order by "outbound_events"."id" asc for update');
  expect(text).toContain('from "publication_locked" where');
  expect(text).toContain('"publication_locked"."id" = "outbound_publications"."id"');
  expect(text).toContain(
    '"publication_locked"."workspace_id" = "outbound_publications"."workspace_id"',
  );
  expect(text).not.toContain('in (select');
  expect(text.split(' returning ')[1]).toContain('"publication_locked"."payload"');
  // A4 preserves A's assignments; it does not incorporate B2's owner-write omission.
  expect(text.split(' set ')[1]?.split(' from ')[0]).toContain('"publish_job_id" =');
  expect(text.split(' set ')[1]?.split(' from ')[0]).toContain('"publish_claimed_at" = now()');
});
