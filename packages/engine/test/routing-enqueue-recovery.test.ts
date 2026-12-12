import { schema } from '@ocmgr/db';
import { createWorker, type Worker } from '@ocmgr/jobs';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { ChannelPacer } from '../src/routing.js';
import { routingJobs } from '../src/routing-jobs.js';

describe.skipIf(databaseUrl() === null)('nontransactional routing enqueue recovery', () => {
  let t: TestDatabase;
  let worker: Worker;
  beforeAll(async () => {
    t = await freshDatabase();
    worker = createWorker({ db: t.db, connectionString: t.url, jobs: [], work: false });
    await worker.start();
    await worker.boss.createQueue('route.deliver');
  });
  afterAll(async () => {
    await worker?.stop();
    await t?.close();
  });
  it('completes rolled-back orphan jobs and re-offers committed rows with no job', async () => {
    const ws = await seedWorkspace(t.system);
    const posterFor = vi.fn(async () => ({ skip: 'unused' }));
    const jobs = routingJobs({ posterFor, pacer: new ChannelPacer() } as never);
    const ctx = {
      db: t.db,
      now: () => new Date(),
      log: () => {},
      jobId: 'test',
      enqueue: worker.enqueue.bind(worker),
    } as never;
    const setup = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx, 'slack');
      const identity = await seedIdentity(tx, connection, { activity: 1 });
      const [rule] = await tx
        .insert(schema.routingRules)
        .values({
          name: 'Recovery',
          enabled: true,
          sourceKind: 'github',
          destinationConnectionId: connection,
          destinationChannelId: 'C1',
        })
        .returning();
      if (!rule) throw new Error('missing rule');
      const [activity] = await tx
        .select()
        .from(schema.activityEvents)
        .where(eq(schema.activityEvents.identityId, identity.id));
      if (!activity) throw new Error('missing activity');
      return { ruleId: rule.id, activityId: activity.id, destinationConnectionId: connection };
    });
    const insert = async (tx: Parameters<Parameters<typeof t.db.tenant>[1]>[0]) => {
      const [row] = await tx
        .insert(schema.deliveries)
        .values({
          ...setup,
          channelId: 'C1',
          updatedAt: new Date(Date.now() - 2 * 3600000),
        })
        .returning();
      if (!row) throw new Error('missing delivery');
      return row.id;
    };
    let orphan = '';
    await expect(
      t.db.tenant(ws, async (tx) => {
        orphan = await insert(tx);
        await worker.enqueue(jobs.deliver, { workspaceId: ws, deliveryId: orphan });
        // The real pg-boss job is already visible outside the producer tx.
        expect((await worker.boss.fetch('route.deliver')).length).toBe(1);
        throw new Error('rollback producer');
      }),
    ).rejects.toThrow('rollback producer');
    expect(
      await t.db.tenant(ws, (tx) =>
        tx.select().from(schema.deliveries).where(eq(schema.deliveries.id, orphan)),
      ),
    ).toEqual([]);
    await expect(
      jobs.deliver.run({ workspaceId: ws, deliveryId: orphan }, ctx),
    ).resolves.toBeUndefined();
    expect(posterFor).not.toHaveBeenCalled();
    const committed = await t.db.tenant(ws, insert);
    await jobs.segmentSweep.run({ workspaceId: ws }, ctx);
    const offered = await worker.boss.fetch<{ deliveryId: string }>('route.deliver');
    expect(offered.map((j) => j.data.deliveryId)).toContain(committed);
  });
});
