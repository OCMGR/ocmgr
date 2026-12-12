import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { eq, sql } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
} from '../../db/test/harness.js';
import { buildWorker } from '../src/worker.js';

it.skipIf(databaseUrl() === null)(
  'dispatches saved 500-item inbound effects in batches and marks the receipt only after every enqueue succeeds',
  async () => {
    const t = await freshDatabase();
    const handles = buildWorker({ db: t.db, connectionString: t.url, work: false, env: {} });
    try {
      const ws = await seedWorkspace(t.system);
      const effects = {
        activityIds: Array.from({ length: 500 }, () => randomUUID()),
        identityIds: Array.from({ length: 500 }, () => randomUUID()),
      };
      const receipt = await t.db.tenant(ws, async (tx) => {
        const connectionId = await seedConnection(tx, 'generic');
        // route.evaluate is only sent while a rule could route something.
        const slack = await seedConnection(tx, 'slack');
        await tx.execute(sql`insert into routing_rules(name,source_kind,filter,destination_connection_id,destination_channel_id)
          values('all','generic','{}'::jsonb,${slack}::uuid,'C123')`);
        const [row] = await tx
          .insert(schema.inboundEvents)
          .values({
            connectionId,
            providerEventId: 'committed-page',
            verified: true,
            status: 'processed',
            payload: {},
            effects,
          })
          .returning();
        if (!row) throw new Error('missing receipt');
        return row;
      });
      await handles.worker.start();
      const insert = handles.worker.boss.insert.bind(handles.worker.boss);
      const failure = new Error('lost queue response');
      const insertion = vi
        .spyOn(handles.worker.boss, 'insert')
        .mockImplementation(async (...args) => {
          if (args[0] === 'match.identity') throw failure;
          return insert(...args);
        });
      const enqueue = vi.fn(handles.worker.enqueue);
      const ctx: JobContext = {
        db: t.db,
        jobId: randomUUID(),
        jobName: handles.inbound.process.name,
        now: () => new Date(),
        log: () => {},
        enqueue,
        ...(handles.worker.enqueueBatch ? { enqueueBatch: handles.worker.enqueueBatch } : {}),
      };
      const dispatched = async () =>
        t.db.tenant(
          ws,
          async (tx) =>
            (
              await tx
                .select({ at: schema.inboundEvents.dispatchedAt })
                .from(schema.inboundEvents)
                .where(eq(schema.inboundEvents.id, receipt.id))
            )[0]?.at,
        );
      await expect(
        handles.inbound.process.run({ workspaceId: ws, id: receipt.id }, ctx),
      ).rejects.toBe(failure);
      expect(await dispatched()).toBeNull();
      expect(enqueue).not.toHaveBeenCalled(); // Avatar pass follows both independent pages.
      insertion.mockImplementation(insert);
      insertion.mockClear();
      await handles.inbound.process.run({ workspaceId: ws, id: receipt.id }, ctx);
      expect(insertion.mock.calls.map(([name, jobs]) => [name, jobs.length])).toEqual([
        ['route.evaluate', 500],
        ['match.identity', 500],
      ]);
      expect(enqueue).toHaveBeenCalledOnce();
      expect(enqueue.mock.calls[0]?.[0].name).toBe('avatars.hash');
      expect(await dispatched()).toBeInstanceOf(Date);
      expect(
        (
          await t.pool.query(
            `select name,count(*)::int n from pgboss.job
      where data->>'workspaceId'=$1 group by name order by name`,
            [ws],
          )
        ).rows,
      ).toEqual([
        { name: 'avatars.hash', n: 1 },
        { name: 'match.identity', n: 500 },
        { name: 'route.evaluate', n: 500 },
      ]);
      insertion.mockClear();
      await handles.inbound.process.run({ workspaceId: ws, id: receipt.id }, ctx);
      expect(insertion).not.toHaveBeenCalled(); // Durable receipt owns replay idempotency.
      insertion.mockRestore();
    } finally {
      await handles.worker.stop();
      await t.close();
    }
  },
);

it.skipIf(databaseUrl() === null)(
  'sends no route.evaluate for a workspace without a live routing rule',
  async () => {
    const t = await freshDatabase();
    const handles = buildWorker({ db: t.db, connectionString: t.url, work: false, env: {} });
    try {
      const ws = await seedWorkspace(t.system);
      const receipt = await t.db.tenant(ws, async (tx) => {
        const connectionId = await seedConnection(tx, 'generic');
        const slack = await seedConnection(tx, 'slack');
        await tx.execute(sql`insert into routing_rules(name,source_kind,filter,destination_connection_id,destination_channel_id,enabled)
          values('off','generic','{}'::jsonb,${slack}::uuid,'C123',false)`);
        const [row] = await tx
          .insert(schema.inboundEvents)
          .values({
            connectionId,
            providerEventId: 'no-rules',
            verified: true,
            status: 'processed',
            payload: {},
            effects: { activityIds: [randomUUID(), randomUUID()], identityIds: [randomUUID()] },
          })
          .returning();
        if (!row) throw new Error('missing receipt');
        return row;
      });
      await handles.worker.start();
      const ctx: JobContext = {
        db: t.db,
        jobId: randomUUID(),
        jobName: handles.inbound.process.name,
        now: () => new Date(),
        log: () => {},
        enqueue: handles.worker.enqueue,
        ...(handles.worker.enqueueBatch ? { enqueueBatch: handles.worker.enqueueBatch } : {}),
      };
      await handles.inbound.process.run({ workspaceId: ws, id: receipt.id }, ctx);
      expect(
        (
          await t.pool.query(
            `select name,count(*)::int n from pgboss.job
      where data->>'workspaceId'=$1 group by name order by name`,
            [ws],
          )
        ).rows,
      ).toEqual([
        { name: 'avatars.hash', n: 1 },
        { name: 'match.identity', n: 1 },
      ]);
    } finally {
      await handles.worker.stop();
      await t.close();
    }
  },
);
