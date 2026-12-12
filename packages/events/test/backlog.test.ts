import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { databaseUrl, freshDatabase, seedWorkspace } from '../../db/test/harness.js';
import { eventBacklog } from '../src/index.js';
import { insertPublicationFixtures } from './publication-fixture.js';

describe.skipIf(databaseUrl() === null)('workspace publication backlog', () => {
  it('counts retrying, stopped and history separately, ages recording time, and isolates tenants', async () => {
    const t = await freshDatabase();
    try {
      const ws = await seedWorkspace(t.system);
      const other = await seedWorkspace(t.system);
      expect(await t.db.tenant(ws, eventBacklog)).toEqual({
        pending: 0,
        failedRetrying: 0,
        stopped: 0,
        unpublished: 0,
        oldestPendingSeconds: null,
      });
      await t.db.tenant(ws, async (tx) => {
        const base = { topic: 'member.created', payload: {}, occurredAt: new Date('2000-01-01') };
        await insertPublicationFixtures(tx, [
          { ...base, createdAt: sql`now() - interval '2 hours'` },
          {
            ...base,
            attempts: 1,
            lastError: 'temporary',
            publishJobId: randomUUID(),
            publishClaimedAt: new Date(),
          },
          {
            ...base,
            attempts: 1,
            lastError: 'permanent',
            publishStoppedAt: new Date(),
            publishJobId: randomUUID(),
          },
          { ...base, attempts: 9, lastError: 'exhausted', publishJobId: randomUUID() },
          { ...base, attempts: 1, lastError: 'explicit replay failed' },
          {
            ...base,
            attempts: 1,
            lastError: 'stale',
            publishJobId: randomUUID(),
            publishClaimedAt: new Date('2000-01-01'),
          },
          {
            ...base,
            unpublishedAt: new Date(),
            lastError: 'history',
            createdAt: new Date('2000-01-01'),
          },
          {
            ...base,
            publishedAt: new Date(),
            attempts: 1,
            lastError: 'old failure',
            publishStoppedAt: new Date(),
          },
          { ...base, publishStoppedAt: new Date() },
        ]);
      });
      await t.db.tenant(other, (tx) =>
        insertPublicationFixtures(tx, [
          { topic: 'member.created', payload: {}, createdAt: new Date('2000-01-01') },
          { topic: 'member.created', payload: {}, unpublishedAt: new Date() },
        ]),
      );
      const result = await t.db.tenant(ws, eventBacklog);
      expect(result).toMatchObject({ pending: 7, failedRetrying: 1, stopped: 5, unpublished: 1 });
      expect(result.oldestPendingSeconds).toBeGreaterThanOrEqual(7200);
      expect(result.oldestPendingSeconds).toBeLessThan(7260);
      // Plan assertions are opt-in (AGENTS.md): a tiny unanalyzed fixture can
      // legitimately prefer another workspace index. Model a healthy published
      // history with a small outstanding tail, and keep ordinary tests semantic.
      if (process.env.DATABASE_PERFORMANCE_BENCHMARK === '1') {
        await t.db.tenant(ws, async (tx) => {
          const inserted = await tx.execute<{ id: string }>(sql`
            insert into outbound_events (workspace_id, topic, payload)
            select ${ws}::uuid, 'member.created', '{}'::jsonb
            from generate_series(1, 10000) returning id`);
          await tx.execute(sql`update outbound_publications set published_at = now()
            where id = any(${sql.param(inserted.rows.map((r) => r.id))}::uuid[])`);
        });
        await t.superuser.query('analyze outbound_publications');
        await t.db.tenant(ws, async (tx) => {
          for (const [predicate, index] of [
            [sql`unpublished_at is null`, 'outbound_publications_pending_idx'],
            [sql`unpublished_at is not null`, 'outbound_publications_unpublished_idx'],
          ] as const) {
            const plan = await tx.execute(sql`explain select count(*) from outbound_publications
              where workspace_id = ${ws} and published_at is null and ${predicate}`);
            expect(JSON.stringify(plan.rows)).toContain(index);
          }
        });
      }
    } finally {
      await t.close();
    }
  });
});
