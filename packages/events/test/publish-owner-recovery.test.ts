/**
 * An `events.publish` job that claims its event and then dies before the first
 * publication attempt leaves the row owned, so the
 * sweep no longer offers it. The only automatic-owner recovery is `ocmgr jobs
 * retry` on the dead letter, which must hand the retry the original owner — and
 * the event must then be published exactly once, whatever else is queued.
 */
import { schema } from '@ocmgr/db';
import { createWorker, DEAD_LETTER_QUEUE, retryDeadLetters, type Worker } from '@ocmgr/jobs';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { databaseUrl, freshDatabase, type TestDatabase } from '../../db/test/harness.js';
import { eventsJobs } from '../src/jobs.js';
import { pendingEventsAcrossWorkspaces, recordEvent } from '../src/log.js';
import type { EventsClient } from '../src/outpost.js';
import { seedDeliveryWorkspace } from './workspace.js';

describe.skipIf(databaseUrl() === null)('dead-lettered publication owner recovery', () => {
  let t: TestDatabase;
  let worker: Worker;
  let workspaceId: string;
  beforeAll(async () => {
    t = await freshDatabase();
    workspaceId = await seedDeliveryWorkspace(t);
    worker = createWorker({ db: t.db, connectionString: t.url, jobs: [] });
    await worker.start();
    // The production queue's coalescing, without its eight-retry backoff.
    await worker.boss.createQueue('events.publish', {
      policy: 'short',
      retryLimit: 0,
      deadLetter: DEAD_LETTER_QUEUE,
    });
  }, 180_000);
  afterAll(async () => {
    await worker?.stop();
    await t?.close();
  });

  const row = (id: string) =>
    t.db.tenant(
      workspaceId,
      async (tx) =>
        (
          await tx
            .select()
            .from(schema.outboundEventRead)
            .where(eq(schema.outboundEventRead.id, id))
        )[0],
    );
  const pending = async () =>
    (await t.db.eventSweep((tx) => pendingEventsAcrossWorkspaces(tx))).map((r) => r.eventId);
  const context = (jobId: string) =>
    ({
      jobId,
      db: t.db,
      now: () => new Date(),
      log: () => {},
      enqueue: async () => null,
    }) as unknown as Parameters<ReturnType<typeof eventsJobs>['publish']['run']>[1];

  it('recovers an owner that died before attempting, exactly once, through jobs retry', async () => {
    const event = await t.db.tenant(workspaceId, (tx) =>
      recordEvent(tx, {
        topic: 'member.merged',
        data: {
          member_id: '018f0000-0000-7000-8000-000000000010',
          merged_member_ids: ['018f0000-0000-7000-8000-000000000020'],
          method: 'review',
        },
      }),
    );
    const publish = vi.fn(async () => {});
    const client = { publish } as unknown as EventsClient;

    const ownerId = await worker.boss.send(
      'events.publish',
      { workspaceId, eventId: event.id },
      { singletonKey: event.id },
    );
    const [owner] = await worker.boss.fetch<{ workspaceId: string; eventId: string }>(
      'events.publish',
    );
    if (!owner || ownerId === null) throw new Error('missing publication job');
    // Dies after its claim commits and before publishEvent spends an attempt.
    const dying = eventsJobs({
      client: () => client,
      publicUrl: () => {
        throw new Error('worker killed');
      },
    }).publish;
    await expect(dying.run(owner.data, context(owner.id))).rejects.toThrow('worker killed');
    expect(await row(event.id)).toMatchObject({ publishJobId: owner.id, attempts: 0 });
    await worker.boss.fail('events.publish', owner.id, { message: 'worker killed' });

    // Owned and unattempted: the sweep leaves it to its owner, and a stale
    // duplicate without the owner's id gets no claim.
    expect(await pending()).not.toContain(event.id);
    const { publish: job } = eventsJobs({ client: () => client });
    await job.run({ workspaceId, eventId: event.id }, context(crypto.randomUUID()));
    expect(publish).not.toHaveBeenCalled();

    // Two operators retrying at once still produce one queued retry.
    const retried = await Promise.all([
      retryDeadLetters(t.pool, worker.boss, { queue: 'events.publish' }),
      retryDeadLetters(t.pool, worker.boss, { queue: 'events.publish' }),
    ]);
    expect(retried.reduce((n, r) => n + r.retried, 0)).toBe(1);
    const fetched = await worker.boss.fetch<{
      workspaceId: string;
      eventId: string;
      ownerJobId?: string;
    }>('events.publish', { batchSize: 10 });
    expect(fetched).toHaveLength(1);
    const [retry] = fetched;
    if (!retry) throw new Error('missing retried publication');
    expect(retry.id).not.toBe(owner.id);
    expect(retry.data.ownerJobId).toBe(owner.id);

    await job.run(retry.data, context(retry.id));
    // A redelivery of the same retry, and a late sweep duplicate, publish nothing more.
    await job.run(retry.data, context(retry.id));
    await job.run({ workspaceId, eventId: event.id }, context(crypto.randomUUID()));
    expect(publish).toHaveBeenCalledTimes(1);
    expect(await row(event.id)).toMatchObject({ attempts: 1, publishJobId: null });
    expect((await row(event.id))?.publishedAt).not.toBeNull();
    expect(await pending()).not.toContain(event.id);
  });
});
