import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { databaseUrl, freshDatabase, type TestDatabase } from '../../db/test/harness.js';
import { EVENTS_SWEEP_BATCH, type EventsPublishPayload, eventsJobs } from '../src/jobs.js';
import {
  claimAutomaticPublish,
  markAttempted,
  PUBLISH_OWNER_STALE_MINUTES,
  pendingEventsAcrossWorkspaces,
  pendingEventWorkspaces,
  recordEvent,
  recordEvents,
} from '../src/log.js';
import { type EventsClient, OutpostPublishError } from '../src/outpost.js';
import {
  acquirePublicationSlots,
  PUBLICATION_CHUNK,
  PUBLICATION_SLOTS,
  releasePublicationSlots,
} from '../src/publish.js';
import type { EventsPublishBatchPayload } from '../src/publish-batch.js';
import { publishRecordedEvents } from '../src/recovery.js';
import { seedDeliveryWorkspace } from './workspace.js';

describe.skipIf(databaseUrl() === null)('event ownership before cap deferral', () => {
  let t: TestDatabase;
  const now = () => new Date('2026-09-25T00:00:00Z');
  const merged = {
    topic: 'member.merged',
    data: { member_id: randomUUID(), merged_member_ids: [randomUUID()], method: 'review' },
  };
  beforeEach(async () => {
    // A failed full-page assertion must not leave 1,000 pending rows in another test.
    t = await freshDatabase();
  });
  afterEach(async () => t?.close());
  const pending = () => t.db.eventSweep((tx) => pendingEventsAcrossWorkspaces(tx));
  const record = (ws: string) => t.db.tenant(ws, (tx) => recordEvent(tx, merged));
  const row = (ws: string, id: string) =>
    t.db.tenant(
      ws,
      async (tx) =>
        (
          await tx
            .select()
            .from(schema.outboundEventRead)
            .where(eq(schema.outboundEventRead.id, id))
        )[0],
    );
  const runIn =
    (ws: string) =>
    <T>(fn: Parameters<typeof t.db.tenant<T>>[1]) =>
      t.db.tenant(ws, fn);
  async function cappedWorkspace() {
    const ws = await seedDeliveryWorkspace(t);
    await t.superuser.query(
      'update workspace_settings set plan_included_events = 0, usage_cap_events = 0 where workspace_id = $1',
      [ws],
    );
    return ws;
  }
  function context(jobId: string = randomUUID()) {
    const sent: { name: string; payload: EventsPublishPayload; jobId: string; options: unknown }[] =
      [];
    const ctx: JobContext = {
      jobId,
      jobName: 'events.publish',
      db: t.db,
      now,
      log: () => {},
      enqueue: async (job, payload, options) => {
        const nextId = randomUUID();
        sent.push({
          name: job.name,
          payload: payload as EventsPublishPayload,
          jobId: nextId,
          options,
        });
        return nextId;
      },
    };
    return { ctx, sent };
  }

  it('advances past a full capped page to another tenant and a later erasure', async () => {
    const capped = await cappedWorkspace();
    const other = await seedDeliveryWorkspace(t);
    const backlog = await t.db.tenant(capped, (tx) =>
      recordEvents(
        tx,
        Array.from({ length: EVENTS_SWEEP_BATCH }, () => merged),
      ),
    );
    const later = await record(other);
    const erasure = await t.db.tenant(capped, (tx) =>
      recordEvent(tx, {
        topic: 'member.redacted',
        data: { member_id: randomUUID(), identity_ids: [] },
      }),
    );
    const publish = vi.fn(async () => {});
    const jobs = eventsJobs({
      billingMode: 'polar',
      client: () => ({ publish }) as unknown as EventsClient,
      pending: () => t.db.eventSweep(pendingEventWorkspaces),
    });
    const first = context();
    await jobs.sweep.run({}, first.ctx);
    const queued = first.sent.filter((job) => job.name === jobs.publishDrain.name) as unknown as {
      payload: EventsPublishBatchPayload;
      jobId: string;
    }[];
    expect(queued).toHaveLength(4);
    expect(first.sent.some((job) => job.name === jobs.sweep.name)).toBe(false);
    const continued = [...queued];
    const deferrals: EventsPublishBatchPayload[] = [];
    // Follow lane continuations only; capped explicit-ID continuations stay parked.
    for (let i = 0; i < continued.length; i++) {
      if (i > 200) throw Error('drain did not finish');
      const queuedJob = continued[i];
      if (!queuedJob) throw Error('missing lane');
      const next = context(queuedJob.jobId);
      await jobs.publishDrain.run(jobs.publishDrain.schema.parse(queuedJob.payload), next.ctx);
      for (const sent of next.sent) {
        const payload = sent.payload as unknown as EventsPublishBatchPayload;
        if (payload.eventIds) deferrals.push(payload);
        else continued.push({ payload, jobId: sent.jobId });
      }
    }
    expect(deferrals.flatMap((p) => p.eventIds ?? []).sort()).toEqual(
      backlog.map((e) => e.id).sort(),
    );
    expect(deferrals.every((p) => (p.eventIds?.length ?? 0) <= 25)).toBe(true);
    expect(deferrals.every((p) => p.capDeferrals === 1 && p.ownerJobId)).toBe(true);
    expect(await row(capped, backlog[0]?.id as string)).toMatchObject({ attempts: 0 });
    expect((await row(other, later.id))?.publishedAt).not.toBeNull();
    expect(publish).toHaveBeenCalledTimes(2);
    expect(await row(capped, erasure.id)).toMatchObject({ attempts: 1, publishedAt: now() });
  });

  it('queues both capped and interrupted work without coalescing their continuations', async () => {
    const ws = await cappedWorkspace();
    const erasure = await t.db.tenant(ws, (tx) =>
      recordEvent(tx, {
        topic: 'member.redacted',
        data: { member_id: randomUUID(), identity_ids: [] },
      }),
    );
    const ordinary = [];
    // Capped ordinary rows in the first chunk; four erasures in the second
    // chunk wait on slots and must become an immediate abort continuation.
    for (let i = 0; i < PUBLICATION_CHUNK - 1; i++) ordinary.push(await record(ws));
    const interrupted = [];
    for (let i = 0; i < 4; i++)
      interrupted.push(
        await t.db.tenant(ws, (tx) =>
          recordEvent(tx, {
            topic: 'member.redacted',
            data: { member_id: randomUUID(), identity_ids: [] },
          }),
        ),
      );
    await acquirePublicationSlots(PUBLICATION_SLOTS - 1);
    let held = true;
    const abort = new AbortController();
    const publish = vi.fn(async () => {
      abort.abort();
      releasePublicationSlots(PUBLICATION_SLOTS - 1);
      held = false;
    });
    const jobs = eventsJobs({
      billingMode: 'polar',
      client: () => ({ publish }) as unknown as EventsClient,
    });
    const owner = context();
    const keys = new Set<string | undefined>();
    const enqueue = owner.ctx.enqueue;
    owner.ctx.enqueue = async (job, payload, options) => {
      expect(job.name).toBe(jobs.publishBatch.name);
      const key = jobs.publishBatch.sendOptions?.(
        payload as EventsPublishBatchPayload,
      )?.singletonKey;
      if (keys.has(key)) return null; // The short queue's waiting singleton behavior.
      keys.add(key);
      return enqueue(job, payload, options);
    };
    owner.ctx.signal = abort.signal;
    try {
      await expect(
        jobs.publishBatch.run(
          {
            workspaceId: ws,
            eventIds: [
              erasure.id,
              ...ordinary.map((row) => row.id),
              ...interrupted.map((row) => row.id),
            ],
          },
          owner.ctx,
        ),
      ).resolves.toBeUndefined();
    } finally {
      if (held) releasePublicationSlots(PUBLICATION_SLOTS - 1);
    }
    expect(publish).toHaveBeenCalledTimes(1);
    expect(owner.sent).toHaveLength(2);
    expect(owner.sent[0]?.options).toMatchObject({ startAfter: expect.any(Number) });
    const capped = owner.sent[0];
    if (!capped) throw Error('missing capped continuation');
    expect((capped.options as { startAfter: number }).startAfter).toBeGreaterThan(0);
    expect(owner.sent[1]?.options).toEqual({ startAfter: 0 });
    const continuations = owner.sent.map(
      (job) => job.payload as unknown as EventsPublishBatchPayload,
    );
    expect(continuations.map((p) => (p.eventIds ?? []).length)).toEqual([PUBLICATION_CHUNK - 1, 4]);
    expect(continuations.flatMap((p) => p.eventIds).sort()).toEqual(
      [...ordinary, ...interrupted].map((row) => row.id).sort(),
    );
    expect(continuations.every((p) => p.ownerJobId === owner.ctx.jobId)).toBe(true);
  });

  it('retries a refused cap enqueue, rejects duplicates and carries ownership through deferrals', async () => {
    const ws = await cappedWorkspace();
    const event = await record(ws);
    const publish = vi.fn(async () => {});
    const job = eventsJobs({
      billingMode: 'polar',
      client: () => ({ publish }) as unknown as EventsClient,
    }).publish;
    const owner = context();
    await expect(
      job.run({ workspaceId: ws, eventId: event.id }, { ...owner.ctx, enqueue: async () => null }),
    ).rejects.toThrow('cap deferral was coalesced');
    expect(await row(ws, event.id)).toMatchObject({ publishJobId: owner.ctx.jobId, attempts: 0 });
    const stale = context();
    await job.run({ workspaceId: ws, eventId: event.id }, stale.ctx);
    expect(stale.sent).toEqual([]);
    await job.run({ workspaceId: ws, eventId: event.id }, owner.ctx);
    const first = owner.sent[0];
    expect(first?.payload).toMatchObject({ ownerJobId: owner.ctx.jobId, capDeferrals: 1 });
    const child = context(first?.jobId);
    await job.run(first?.payload as EventsPublishPayload, child.ctx);
    expect(child.sent[0]?.payload).toMatchObject({ ownerJobId: owner.ctx.jobId, capDeferrals: 2 });
    await t.db.tenant(ws, (tx) =>
      tx.update(schema.workspaceSettings).set({ usageCapEvents: null }),
    );
    const resumed = child.sent[0];
    await job.run(resumed?.payload as EventsPublishPayload, context(resumed?.jobId).ctx);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(await row(ws, event.id)).toMatchObject({ attempts: 1, publishJobId: null });
    await job.run(first?.payload as EventsPublishPayload, child.ctx);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('keeps an adopted child owner and its attempt budget through cap deferral', async () => {
    const ws = await seedDeliveryWorkspace(t);
    const event = await record(ws);
    const publish = vi.fn(async (): Promise<void> => {
      throw new OutpostPublishError('offline', true);
    });
    const jobs = eventsJobs({
      billingMode: 'polar',
      client: () => ({ publish }) as unknown as EventsClient,
    });
    const batch = context();
    await jobs.publishBatch.run({ workspaceId: ws, eventIds: [event.id] }, batch.ctx);
    const child = batch.sent[0];
    if (!child) throw Error('missing child');
    await t.superuser.query(
      'update workspace_settings set plan_included_events = 0, usage_cap_events = 0 where workspace_id = $1',
      [ws],
    );
    const capped = context(child.jobId);
    await jobs.publish.run(child.payload, capped.ctx);
    expect(await row(ws, event.id)).toMatchObject({ publishJobId: child.jobId, attempts: 1 });
    expect(publish).toHaveBeenCalledTimes(1);
    const deferred = capped.sent[0];
    if (!deferred) throw Error('missing deferred child');
    expect(deferred.payload).toMatchObject({
      ownerJobId: child.jobId,
      adoptOwner: false,
      retryOffset: 1,
    });
    expect(jobs.publish.sendOptions?.(deferred.payload)).toMatchObject({
      retryLimit: 7,
      retryDelay: 20,
    });
    // A batch-origin duplicate cannot take the claim from the adopted, capped child.
    await jobs.publish.run(child.payload, context().ctx);
    expect(publish).toHaveBeenCalledTimes(1);
    await t.superuser.query(
      'update workspace_settings set usage_cap_events = null where workspace_id = $1',
      [ws],
    );
    publish.mockResolvedValueOnce(undefined);
    await jobs.publish.run(deferred.payload, context(deferred.jobId).ctx);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(await row(ws, event.id)).toMatchObject({ attempts: 2 });
    expect((await row(ws, event.id))?.publishedAt).not.toBeNull();
  });

  it('releases ownership when delivery is turned off, and only an unattempted event is swept again', async () => {
    const ws = await cappedWorkspace();
    const event = await record(ws);
    const job = eventsJobs({ billingMode: 'polar', client: () => ({}) as EventsClient }).publish;
    const owner = context();
    await job.run({ workspaceId: ws, eventId: event.id }, owner.ctx);
    const offline = eventsJobs({ client: () => null }).publish;
    await offline.run({ workspaceId: ws, eventId: event.id }, context().ctx);
    expect(await row(ws, event.id)).toMatchObject({ publishJobId: owner.ctx.jobId });
    const child = owner.sent[0];
    await offline.run(child?.payload as EventsPublishPayload, context(child?.jobId).ctx);
    expect(await row(ws, event.id)).toMatchObject({ publishJobId: null, attempts: 0 });
    expect((await pending()).some((item) => item.eventId === event.id)).toBe(true);

    // Once a vendor attempt has happened, configuration-off still leaves
    // explicit events publish as recovery, preserving the existing contract:
    // the sweep does not take it back, and the owner — whose job has just
    // completed and will never run again — lets go of it, so explicit recovery
    // is not told a live job still owns it.
    await t.db.tenant(ws, (tx) => markAttempted(tx, event.id, owner.ctx.jobId));
    await offline.run({ workspaceId: ws, eventId: event.id }, owner.ctx);
    expect(await row(ws, event.id)).toMatchObject({ publishJobId: null, attempts: 1 });
    expect((await pending()).some((item) => item.eventId === event.id)).toBe(false);
    const publish = vi.fn(async (_e: { id: string }) => {});
    const client = { publish, health: async () => ({ ok: true }) } as unknown as EventsClient;
    expect(
      await publishRecordedEvents(runIn(ws), ws, client, { event_id: event.id }),
    ).toMatchObject({ ownedByJob: 0, published: 1 });
    expect(publish.mock.calls.map(([e]) => e.id)).toEqual([event.id]);
  });
  // Explicit recovery honours the cap and the automatic owner.

  it('explicit publish --since honours the hosted usage cap, still sends erasures, and is unchanged with billing off', async () => {
    const ws = await cappedWorkspace();
    const capped = await record(ws);
    const erasure = await t.db.tenant(ws, (tx) =>
      recordEvent(tx, {
        topic: 'member.redacted',
        data: { member_id: randomUUID(), identity_ids: [] },
      }),
    );
    const publish = vi.fn(async (_e: { id: string }) => {});
    const client = { publish, health: async () => ({ ok: true }) } as unknown as EventsClient;
    const since = '2000-01-01T00:00:00Z';
    const run = runIn(ws);

    const preview = await publishRecordedEvents(
      run,
      ws,
      client,
      { since, dry_run: true },
      undefined,
      'polar',
    );
    expect(preview).toMatchObject({ matched: 2, deferredByCap: 1, capped: true, touched: 0 });
    expect(publish).not.toHaveBeenCalled();

    const hosted = await publishRecordedEvents(run, ws, client, { since }, undefined, 'polar');
    expect(hosted).toMatchObject({ matched: 2, deferredByCap: 1, published: 1, capped: true });
    expect(hosted.hint).toContain('--usage-cap-events');
    expect(publish.mock.calls.map(([e]) => e.id)).toEqual([erasure.id]);
    expect(await row(ws, capped.id)).toMatchObject({ attempts: 0, publishedAt: null });

    // Self-host: billing off reads no cap and sends as before.
    const selfHost = await publishRecordedEvents(run, ws, client, { since });
    expect(selfHost).toMatchObject({ published: 1, deferredByCap: 0, capped: false });
    expect(selfHost).not.toHaveProperty('hint');
    expect(publish.mock.calls.map(([e]) => e.id)).toContain(capped.id);
  });

  it('explicit publish reaches an erasure behind a full batch of capped rows', async () => {
    const ws = await cappedWorkspace();
    const limit = 3;
    const backlog = await t.db.tenant(ws, (tx) =>
      recordEvents(
        tx,
        Array.from({ length: limit }, () => merged),
      ),
    );
    const erasure = await t.db.tenant(ws, (tx) =>
      recordEvent(tx, {
        topic: 'member.redacted',
        data: { member_id: randomUUID(), identity_ids: [] },
      }),
    );
    const publish = vi.fn(async (_e: { id: string }) => {});
    const client = { publish, health: async () => ({ ok: true }) } as unknown as EventsClient;
    const since = '2000-01-01T00:00:00Z';
    // Oldest first, the batch would be the three capped rows on every call.
    const result = await publishRecordedEvents(
      runIn(ws),
      ws,
      client,
      { since, limit },
      undefined,
      'polar',
    );
    expect(result).toMatchObject({ matched: limit, published: 1, deferredByCap: limit - 1 });
    expect(publish.mock.calls.map(([e]) => e.id)).toEqual([erasure.id]);
    expect(await row(ws, erasure.id)).toMatchObject({ attempts: 1 });
    for (const capped of backlog)
      expect(await row(ws, capped.id)).toMatchObject({ attempts: 0, publishedAt: null });
  });

  it('explicit publish leaves a row a live automatic job owns to that job, and recovers it once the owner is dead', async () => {
    const ws = await seedDeliveryWorkspace(t);
    const event = await record(ws);
    const owner = randomUUID();
    const run = runIn(ws);
    expect(await run((tx) => claimAutomaticPublish(tx, event.id, owner))).toBeDefined();
    const publish = vi.fn(async (_e: { id: string }) => {});
    const client = { publish, health: async () => ({ ok: true }) } as unknown as EventsClient;

    for (const input of [{}, { event_id: event.id }, { since: '2000-01-01T00:00:00Z' }]) {
      expect(await publishRecordedEvents(run, ws, client, input)).toMatchObject({
        ownedByJob: 1,
        touched: 0,
        published: 0,
      });
    }
    expect(publish).not.toHaveBeenCalled();
    // The guard is also under the row lock, for a job that claims after the check.
    expect(await run((tx) => markAttempted(tx, event.id, undefined, '2000-01-01T00:00:00Z'))).toBe(
      0,
    );
    expect(await row(ws, event.id)).toMatchObject({ attempts: 0, publishJobId: owner });

    // An owner silent past the bound is dead: explicit recovery takes it.
    await t.superuser.query(
      `update outbound_publications set publish_claimed_at = now() - make_interval(mins => $2) where id = $1`,
      [event.id, PUBLISH_OWNER_STALE_MINUTES + 5],
    );
    expect(await publishRecordedEvents(run, ws, client, { event_id: event.id })).toMatchObject({
      ownedByJob: 0,
      published: 1,
    });
    expect(publish.mock.calls.map(([e]) => e.id)).toEqual([event.id]);
  });
});
