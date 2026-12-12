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
  'marks inbound dispatched only after the cross-queue insert and native avatar send succeed',
  async () => {
    const t = await freshDatabase();
    const handles = buildWorker({ db: t.db, connectionString: t.url, work: false, env: {} });
    try {
      const workspaceId = await seedWorkspace(t.system);
      const receipt = await t.db.tenant(workspaceId, async (tx) => {
        const connectionId = await seedConnection(tx, 'generic');
        const slack = await seedConnection(tx, 'slack');
        await tx.execute(sql`insert into routing_rules(name,source_kind,filter,destination_connection_id,destination_channel_id)
          values('all','generic','{}'::jsonb,${slack}::uuid,'C123')`);
        await tx.execute(sql`insert into members(derived_dirty_at) values(now())`);
        const identityId = randomUUID();
        // Match processInbound's saved effects, including rematch evidence.
        const effects = {
          activityIds: [randomUUID(), randomUUID()],
          identityIds: [identityId],
          rematchIdentityIds: [identityId, randomUUID()],
        };
        const [row] = await tx
          .insert(schema.inboundEvents)
          .values({
            connectionId,
            providerEventId: 'saved-effects',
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
      const enqueueMany = handles.worker.enqueueMany;
      if (!enqueueMany) throw new Error('worker lacks cross-queue dispatch');
      const dispatch = vi.fn(enqueueMany);
      const ctx: JobContext = {
        db: t.db,
        jobId: randomUUID(),
        jobName: handles.inbound.process.name,
        now: () => new Date(),
        log: () => {},
        enqueue: handles.worker.enqueue,
        enqueueMany: dispatch,
      };
      const dispatched = async () =>
        t.db.tenant(
          workspaceId,
          async (tx) =>
            (
              await tx
                .select({ at: schema.inboundEvents.dispatchedAt })
                .from(schema.inboundEvents)
                .where(eq(schema.inboundEvents.id, receipt.id))
            )[0]?.at,
        );
      const failure = new Error('avatar send failed');
      const send = handles.worker.boss.send.bind(handles.worker.boss);
      const sends = vi.spyOn(handles.worker.boss, 'send').mockRejectedValueOnce(failure);
      const execute = vi.spyOn(handles.worker.boss.getDb(), 'executeSql');
      await expect(handles.inbound.process.run({ workspaceId, id: receipt.id }, ctx)).rejects.toBe(
        failure,
      );
      expect(await dispatched()).toBeNull();
      const combined = execute.mock.calls.filter(([text]) =>
        String(text).includes('WITH inserted AS'),
      );
      expect(combined).toHaveLength(1);
      expect(dispatch.mock.calls[0]?.[0].map((request) => request.name)).toEqual([
        'profile.derived',
        'route.evaluate',
        'route.evaluate',
        'match.identity',
        'match.identity',
        'avatars.hash',
      ]);
      sends.mockImplementation(send);
      await handles.inbound.process.run({ workspaceId, id: receipt.id }, ctx);
      expect(await dispatched()).toBeInstanceOf(Date);
      expect(
        (
          await t.pool.query(
            `select name,count(*)::int n from pgboss.job
        where data->>'workspaceId'=$1 group by name order by name`,
            [workspaceId],
          )
        ).rows,
      ).toEqual([
        { name: 'avatars.hash', n: 1 },
        { name: 'match.identity', n: 2 },
        { name: 'profile.derived', n: 1 },
        { name: 'route.evaluate', n: 2 },
      ]);
      dispatch.mockClear();
      await handles.inbound.process.run({ workspaceId, id: receipt.id }, ctx);
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      await handles.worker.stop();
      await t.close();
    }
  },
);
