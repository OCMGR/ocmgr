import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
} from '../../db/test/harness.js';
import { buildWorker } from '../src/worker.js';

const queue = 'oauth.sweep';
describe.skipIf(databaseUrl() === null)('production OAuth retention worker', () => {
  it.each(['core', 'pieces', 'all'] as const)(
    '%s partition schedules and consumes only its own cleanup',
    async (queues) => {
      const t = await freshDatabase();
      const ws = await seedWorkspace(t.system);
      const other = await seedWorkspace(t.system);
      const ids: string[] = [];
      for (const workspace of [ws, other]) {
        await t.db.tenant(workspace, async (tx) => {
          await tx.insert(schema.toolIdempotency).values({
            tool: 'send_member_card',
            principal: 'api:test',
            keyHash: 'key',
            inputHash: 'input',
            expiresAt: sql`now() - interval '1 day'`,
          });
          await tx.insert(schema.agentFeedback).values(
            [366, 364].map((days) => ({
              type: 'bug',
              impact: 'none',
              message: `${days} days old`,
              surface: 'cli',
              createdAt: sql`now() - make_interval(days => ${days}::int)`,
            })),
          );
          const connectionId = await seedConnection(tx);
          const [row] = await tx
            .insert(schema.oauthStates)
            .values({
              connectionId,
              kind: 'github',
              stateHash: randomUUID(),
              sessionId: 'session',
              expiresAt: sql`now() - interval '31 days'`,
            })
            .returning({ id: schema.oauthStates.id });
          if (!row) throw new Error('missing attempt fixture');
          ids.push(row.id);
        });
      }
      const opts = { db: t.db, connectionString: t.url, env: { OCMGR_WORKSPACE: ws } };
      const producer = buildWorker({ ...opts, work: false });
      const handles = buildWorker({ ...opts, work: true, queues, pollingIntervalSeconds: 0.5 });
      // Both workers stop (pg-boss ends its own pool, which has an `error`
      // listener) before the database goes, even if one stop fails. close()
      // then waits for their sessions and the harness pool's sessions to end,
      // avoiding unhandled 57P01 errors from connections still closing.
      onTestFinished(async () => {
        const stopped = await Promise.allSettled([handles.worker.stop(), producer.worker.stop()]);
        await t.close();
        for (const result of stopped) if (result.status === 'rejected') throw result.reason;
      });
      await producer.worker.start();
      expect(await producer.worker.boss.getSchedules()).toEqual([]);
      // Registration, not a manually created queue. Enqueue-only never consumes it.
      const jobId = await producer.worker.boss.send(queue, {});
      if (!jobId) throw new Error('OAuth sweep was not enqueued');
      await handles.worker.start();
      const schedule = (await handles.worker.boss.getSchedules()).find((s) => s.name === queue);
      if (queues === 'pieces') {
        expect(schedule).toBeUndefined();
        await new Promise((r) => setTimeout(r, 1200));
        expect((await handles.worker.boss.getJobById(queue, jobId))?.state).toBe('created');
        expect((await t.superuser.query('select id from oauth_states')).rows).toHaveLength(2);
        expect(
          (await t.superuser.query('select key_hash from tool_idempotency')).rows,
        ).toHaveLength(2);
      } else {
        expect(schedule?.cron).toBe('23 * * * *');
        await vi.waitFor(
          async () => {
            expect((await handles.worker.boss.getJobById(queue, jobId))?.state).toBe('completed');
          },
          { timeout: 30_000, interval: 100 },
        );
        expect(
          (await t.superuser.query('select id from oauth_states where id = any($1::uuid[])', [ids]))
            .rows,
        ).toEqual([]);
        expect((await t.superuser.query('select key_hash from tool_idempotency')).rows).toEqual([]);
        expect((await t.superuser.query('select message from agent_feedback')).rows).toEqual([
          { message: '364 days old' },
          { message: '364 days old' },
        ]);
      }
    },
  );
});
