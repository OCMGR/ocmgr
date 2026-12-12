import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { databaseUrl, freshDatabase, type TestDatabase } from '../../db/test/harness.js';
import { eventsJobs } from '../src/jobs.js';
import {
  EVENT_PUBLISH_MAX_ATTEMPTS,
  markAttempted,
  pendingEventIds,
  pendingEventsAcrossWorkspaces,
  recordEvent,
} from '../src/log.js';
import { type EventsClient, OutpostPublishError } from '../src/outpost.js';
import { publishEvent, type TenantRunner } from '../src/publish.js';
import { seedDeliveryWorkspace } from './workspace.js';

describe.skipIf(databaseUrl() === null)('durable automatic publish limits', () => {
  let t: TestDatabase;
  let workspaceId: string;
  let run: TenantRunner;
  const now = () => new Date('2026-09-25T00:00:00Z');
  const automaticJobId = '018f0000-0000-7000-8000-000000000100';
  beforeAll(async () => {
    t = await freshDatabase();
    workspaceId = await seedDeliveryWorkspace(t);
    run = (fn) => t.db.tenant(workspaceId, fn);
  });
  afterAll(async () => {
    await t?.close();
  });
  const record = () =>
    run((tx) =>
      recordEvent(tx, {
        topic: 'member.merged',
        data: {
          member_id: '018f0000-0000-7000-8000-000000000010',
          merged_member_ids: ['018f0000-0000-7000-8000-000000000020'],
          method: 'review',
        },
      }),
    );
  const row = async (id: string) =>
    run(
      async (tx) =>
        (
          await tx
            .select()
            .from(schema.outboundEventRead)
            .where(eq(schema.outboundEventRead.id, id))
        )[0],
    );
  const pending = () => t.db.eventSweep((tx) => pendingEventsAcrossWorkspaces(tx));

  it('stops permanent refusals across sweeps and stale queued jobs, retaining manual recovery', async () => {
    const event = await record();
    const publish = vi.fn(async () => {
      throw new OutpostPublishError('HTTP 400', false);
    });
    const client = { publish } as unknown as EventsClient;
    const job = eventsJobs({ client: () => client }).publish;
    const context = {
      jobId: automaticJobId,
      db: t.db,
      now,
      log: () => {},
      enqueue: async () => null,
    } as unknown as Parameters<typeof job.run>[1];
    await job.run({ workspaceId, eventId: event.id }, context);
    expect(await row(event.id)).toMatchObject({ attempts: 1, publishStoppedAt: now() });
    expect((await pending()).map((r) => r.eventId)).not.toContain(event.id);
    await job.run({ workspaceId, eventId: event.id }, context);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(await run((tx) => pendingEventIds(tx))).toContain(event.id);

    const recovered = vi.fn(async () => {});
    expect(
      await publishEvent(run, workspaceId, event.id, {
        publish: recovered,
      } as unknown as EventsClient),
    ).toEqual({ status: 'published' });
    expect(recovered).toHaveBeenCalledTimes(1);
    expect(await row(event.id)).toMatchObject({ attempts: 2, publishStoppedAt: null });
  });

  it('caps retryable failures across replacement jobs and repeated sweeps', async () => {
    const event = await record();
    const publish = vi.fn(async () => {
      throw new OutpostPublishError('HTTP 503', true);
    });
    const client = { publish } as unknown as EventsClient;
    expect((await pending()).map((r) => r.eventId)).toContain(event.id);
    for (let attempt = 0; attempt < EVENT_PUBLISH_MAX_ATTEMPTS; attempt++) {
      expect(
        await publishEvent(run, workspaceId, event.id, client, { automaticJobId }),
      ).toMatchObject({
        status: 'failed',
        retryable: true,
      });
    }
    expect((await pending()).map((r) => r.eventId)).not.toContain(event.id);
    expect(await publishEvent(run, workspaceId, event.id, client, { automaticJobId })).toEqual({
      status: 'stopped',
    });
    expect(publish).toHaveBeenCalledTimes(EVENT_PUBLISH_MAX_ATTEMPTS);
    expect(await row(event.id)).toMatchObject({ attempts: EVENT_PUBLISH_MAX_ATTEMPTS });
    const recovered = vi.fn(async () => {});
    expect(
      await publishEvent(run, workspaceId, event.id, {
        publish: recovered,
      } as unknown as EventsClient),
    ).toEqual({ status: 'published' });
    expect(recovered).toHaveBeenCalledTimes(1);
  });

  it('atomically spends the remaining attempt under concurrent jobs, including crashed attempts', async () => {
    const event = await record();
    // A process can die after spending an attempt without recording a failure.
    for (let i = 1; i < EVENT_PUBLISH_MAX_ATTEMPTS; i++)
      await run((tx) => markAttempted(tx, event.id, automaticJobId));
    const publish = vi.fn(async () => {
      throw new Error('connection reset');
    });
    const outcomes = await Promise.all(
      Array.from({ length: 12 }, () =>
        publishEvent(run, workspaceId, event.id, { publish } as unknown as EventsClient, {
          automaticJobId,
        }),
      ),
    );
    expect(publish).toHaveBeenCalledTimes(1);
    expect(outcomes.filter((outcome) => outcome.status === 'stopped')).toHaveLength(11);
    expect(await row(event.id)).toMatchObject({ attempts: EVENT_PUBLISH_MAX_ATTEMPTS });
    expect((await pending()).map((r) => r.eventId)).not.toContain(event.id);
  });

  it('leaves backoff to the owning job and rejects a stale sweep duplicate', async () => {
    const event = await record();
    // A sweeper may read this before the initial publish starts, then enqueue late.
    expect((await pending()).map((r) => r.eventId)).toContain(event.id);
    const publish = vi.fn(async () => {
      throw new OutpostPublishError('HTTP 503', true);
    });
    const client = { publish } as unknown as EventsClient;
    await publishEvent(run, workspaceId, event.id, client, { automaticJobId });
    expect((await pending()).map((r) => r.eventId)).not.toContain(event.id);
    expect(
      await publishEvent(run, workspaceId, event.id, client, {
        automaticJobId: '018f0000-0000-7000-8000-000000000101',
      }),
    ).toEqual({ status: 'stopped' });
    expect(publish).toHaveBeenCalledTimes(1);

    // The original queue row can still retry, including after a spending-cap
    // deferral changed its row id but carried ownerJobId forward.
    const job = eventsJobs({ client: () => client }).publish;
    await expect(
      job.run({ workspaceId, eventId: event.id, ownerJobId: automaticJobId }, {
        jobId: '018f0000-0000-7000-8000-000000000102',
        db: t.db,
        now,
        log: () => {},
        enqueue: async () => null,
      } as unknown as Parameters<typeof job.run>[1]),
    ).rejects.toThrow('publishing');
    expect(publish).toHaveBeenCalledTimes(2);
    expect(await row(event.id)).toMatchObject({ attempts: 2, publishJobId: automaticJobId });
  });
});
