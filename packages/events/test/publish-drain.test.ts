import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { schema } from '@ocmgr/db';
import { createWorker, type JobContext, type JobDefinition } from '@ocmgr/jobs';
import { eq, isNotNull, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  pauseHosting,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { recordEventsDeliverySince } from '../src/availability.js';
import { type EventsPublishPayload, eventsJobs } from '../src/jobs.js';
import {
  claimPublishBatch,
  claimPublishDrain,
  EVENT_PUBLISH_MAX_ATTEMPTS,
  markAttempted,
  pendingEventWorkspaces,
  reclaimStalePublishOwnersAcrossWorkspaces,
  recordEvents,
  releasePublishOwner,
  selectPublishDrain,
} from '../src/log.js';
import { type EventsClient, OutpostPublishError } from '../src/outpost.js';
import {
  acquirePublicationSlots,
  PUBLICATION_CHUNK,
  releasePublicationSlots,
} from '../src/publish.js';
import {
  EVENTS_DRAIN_SLICE_MS,
  EVENTS_PUBLISH_BATCH_SIZE,
  type EventsPublishBatchPayload,
} from '../src/publish-batch.js';
import { publishRecordedEvents } from '../src/recovery.js';
import { seedDeliveryWorkspace } from './workspace.js';

const fixture = (n: number) =>
  Array.from({ length: n }, () => ({
    topic: 'member.merged',
    data: { member_id: randomUUID(), merged_member_ids: [randomUUID()], method: 'review' },
  }));
describe.skipIf(databaseUrl() === null)('workspace drains', () => {
  let t: TestDatabase;
  beforeEach(async () => {
    t = await freshDatabase();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await t?.close();
  });
  const publishedCount = (ws: string) =>
    t.db.tenant(
      ws,
      async (tx) =>
        (
          await tx
            .select({ n: sql<number>`count(*)::int` })
            .from(schema.outboundEventRead)
            .where(isNotNull(schema.outboundEventRead.publishedAt))
        )[0]?.n ?? 0,
    );
  const rows = (ws: string) => t.db.tenant(ws, (tx) => tx.select().from(schema.outboundEventRead));
  function context(jobId = randomUUID()) {
    const sent: {
      name: string;
      payload: EventsPublishPayload & EventsPublishBatchPayload;
      id: string;
    }[] = [];
    const ctx: JobContext = {
      db: t.db,
      jobId,
      jobName: 'events.publish_drain',
      now: () => new Date(),
      log: () => {},
      enqueue: async (job, payload) => {
        const id = randomUUID();
        sent.push({ name: job.name, payload: payload as never, id });
        return id;
      },
    };
    return { ctx, sent };
  }
  it('two processes with two cursor lanes each never claim the same row', async () => {
    const ws = await seedDeliveryWorkspace(t);
    const input = await t.db.tenant(ws, (tx) => recordEvents(tx, fixture(1000)));
    const children = [0, 1].map(() =>
      fork(fileURLToPath(new URL('./fixtures/drain-claim-process.ts', import.meta.url)), [], {
        execArgv: ['--import', 'tsx'],
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        env: { ...process.env, DRAIN_TEST_DATABASE_URL: t.url, DRAIN_TEST_WORKSPACE: ws },
      }),
    );
    try {
      let ready = 0;
      const received = children.map(
        (child) =>
          new Promise<string[]>((resolve, reject) => {
            child.on('error', reject);
            child.on('exit', (code) => {
              if (code) reject(Error(`claim process exited ${code}`));
            });
            child.on('message', (message) => {
              const m = message as { ready?: boolean; ids?: string[]; failed?: boolean };
              if (m.ready && ++ready === children.length)
                for (const process of children) process.send('go');
              if (m.ids) resolve(m.ids);
              if (m.failed) reject(Error('claim process failed'));
            });
          }),
      );
      const ids = (await Promise.all(received)).flat();
      expect(ids.length).toBe(1000);
      expect(new Set(ids).size).toBe(1000);
      expect(ids.sort()).toEqual(input.map((r) => r.id).sort());
    } finally {
      for (const child of children) child.kill();
    }
  });
  it('recovers a pre-upgrade lane under its original owner and delegates fresh rows', async () => {
    const ws = await seedDeliveryWorkspace(t);
    const [held, fresh] = await t.db.tenant(ws, (tx) => recordEvents(tx, fixture(2)));
    if (!held || !fresh) throw Error('missing fixture');
    const old = context();
    await t.db.tenant(ws, (tx) => markAttempted(tx, held.id, old.ctx.jobId));
    const publish = vi.fn(async () => {});
    const jobs = eventsJobs({ client: () => ({ publish }) as unknown as EventsClient });
    await jobs.publishBatch.run({ workspaceId: ws, lane: 0 }, old.ctx);
    expect(old.sent.map((job) => [job.name, job.payload])).toEqual([
      [
        jobs.publish.name,
        expect.objectContaining({ eventId: held.id, ownerJobId: old.ctx.jobId, adoptOwner: true }),
      ],
      [jobs.publishDrain.name, { workspaceId: ws, lane: 0 }],
    ]);
    expect(publish).not.toHaveBeenCalled();
    await jobs.publishDrain.run({ workspaceId: ws, lane: 0 }, context().ctx);
    expect(await publishedCount(ws)).toBe(1);
    expect((await rows(ws)).find((row) => row.id === fresh.id)?.publishedAt).toBeInstanceOf(Date);
  });
  it('leaves a row released before the precise cursor for the next run', async () => {
    const ws = await seedDeliveryWorkspace(t),
      otherOwner = randomUUID();
    const input = await t.db.tenant(ws, (tx) => recordEvents(tx, fixture(51)));
    const firstId = input.map((row) => row.id).sort()[0];
    if (!firstId) throw Error('missing fixture');
    await t.db.tenant(ws, async (tx) => {
      // One timestamp with microseconds exercises both tuple ordering and
      // precision: rounding the cursor through Date would admit firstId again.
      await tx.execute(sql`update outbound_publications set created_at =
        (select date_trunc('second', events_delivery_since) + interval '2.123456 seconds'
         from workspace_settings)`);
      await claimPublishBatch(tx, [firstId], otherOwner);
    });
    let released = false;
    const seen: string[] = [];
    const publish = vi.fn(async (event: { id: string }) => {
      seen.push(event.id);
      if (!released) {
        released = true;
        await t.db.tenant(ws, (tx) => releasePublishOwner(tx, firstId, otherOwner));
      }
    });
    const jobs = eventsJobs({ client: () => ({ publish }) as unknown as EventsClient });
    const first = context();
    await jobs.publishDrain.run({ workspaceId: ws, lane: 0 }, first.ctx);
    expect(await publishedCount(ws)).toBe(50);
    expect(seen).not.toContain(firstId);
    expect((await rows(ws)).find((row) => row.id === firstId)).toMatchObject({
      attempts: 0,
      publishJobId: null,
      publishedAt: null,
    });
    expect(first.sent).toHaveLength(0); // A short page still ends the run.
    await jobs.publishDrain.run({ workspaceId: ws, lane: 1 }, context().ctx);
    expect(await publishedCount(ws)).toBe(51);
    expect(seen.at(-1)).toBe(firstId);
    expect(new Set(seen).size).toBe(51);
  });
  it('fetches each workspace first lane before second lanes, including later wakeups', async () => {
    const a = await seedDeliveryWorkspace(t),
      b = await seedDeliveryWorkspace(t);
    const { publishDrain: drain } = eventsJobs({ client: () => null });
    const worker = createWorker({ db: t.db, connectionString: t.url, jobs: [], work: false });
    await worker.start();
    try {
      await worker.boss.createQueue(drain.name, drain.queue);
      // As in a sweep: one INSERT, so created_on ties across all four jobs.
      if (!worker.enqueueBatch) throw Error('missing batch enqueuer');
      await worker.enqueueBatch(drain, [
        { workspaceId: a, lane: 0 },
        { workspaceId: a, lane: 1 },
        { workspaceId: b, lane: 0 },
        { workspaceId: b, lane: 1 },
      ]);
      type Lane = { workspaceId: string; lane: 0 | 1 };
      const first = await worker.boss.fetch<Lane>(drain.name);
      const second = await worker.boss.fetch<Lane>(drain.name);
      expect(first).toHaveLength(1);
      expect(second).toHaveLength(1);
      expect([...first, ...second].map((job) => job.data)).toEqual(
        expect.arrayContaining([
          { workspaceId: a, lane: 0 },
          { workspaceId: b, lane: 0 },
        ]),
      );
      const active = first[0];
      if (!active) throw Error('missing first lane');
      // A successor can wait beside its active owner, but a duplicate still
      // coalesces. Once released it must outrank the older lane-1 jobs too.
      const wakeup = await worker.enqueue(drain, active.data);
      expect(wakeup).toBeTruthy();
      expect(await worker.enqueue(drain, active.data)).toBeNull();
      await worker.boss.complete(drain.name, active.id);
      const next = await worker.boss.fetch<Lane>(drain.name);
      expect(next.map((job) => job.id)).toEqual([wakeup]);
      // With both first lanes active again, extra throughput is available.
      const extra = await worker.boss.fetch<Lane>(drain.name, { batchSize: 2 });
      expect(extra.map((job) => job.data)).toEqual(
        expect.arrayContaining([
          { workspaceId: a, lane: 1 },
          { workspaceId: b, lane: 1 },
        ]),
      );
    } finally {
      await worker.stop();
    }
  });
  it('drains 5000 rows from one sweep and publishes another workspace before that backlog ends', async () => {
    const large = await seedDeliveryWorkspace(t),
      small = await seedDeliveryWorkspace(t);
    await t.db.tenant(large, (tx) => recordEvents(tx, fixture(5000)));
    await t.db.tenant(small, (tx) => recordEvents(tx, fixture(10)));
    // End-to-end timing starts when both backlogs exist, including worker
    // startup and sweep scheduling; lane fairness also has its own clock.
    const backlogsReady = performance.now();
    let largeSent = 0,
      smallSent = 0,
      largeAtSmallCompletion = 5000,
      largeAtSmallStart = 5000,
      smallCompletionMs = Infinity,
      smallDoneMs = Infinity,
      sweeps = 0;
    let firstDrainStartedAt: number | undefined;
    let largeDoneMs: number | null = null;
    const seen = new Set<string>();
    const client = {
      publish: async (e: { id: string; workspaceId: string }) => {
        // Keep the backlog alive while the small workspace publishes one chunk.
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(seen.has(e.id)).toBe(false);
        seen.add(e.id);
        if (e.workspaceId === large) {
          if (++largeSent === 5000) largeDoneMs = performance.now() - backlogsReady;
        } else {
          if (++smallSent === 1) largeAtSmallStart = largeSent;
          if (smallSent === 10) {
            largeAtSmallCompletion = largeSent;
            const completedAt = performance.now();
            smallCompletionMs = completedAt - (firstDrainStartedAt ?? 0);
            smallDoneMs = completedAt - backlogsReady;
          }
        }
      },
    } as unknown as EventsClient;
    const jobs = eventsJobs({
      client: () => client,
      pending: async () => {
        sweeps++;
        return [{ workspaceId: large }, { workspaceId: small }];
      },
    });
    const runDrain = jobs.publishDrain.run;
    vi.spyOn(jobs.publishDrain, 'run').mockImplementation((payload, ctx) => {
      firstDrainStartedAt ??= performance.now();
      return runDrain(payload, ctx);
    });
    const worker = createWorker({
      db: t.db,
      connectionString: t.url,
      jobs: [
        jobs.sweep,
        jobs.publishDrain,
        jobs.publishBatch,
        jobs.publish,
      ] as unknown as JobDefinition<never>[],
      pollingIntervalSeconds: 1,
    });
    await worker.start();
    try {
      await worker.enqueue(jobs.sweep, {});
      await expect
        .poll(() => publishedCount(large), {
          timeout: 110000,
          interval: 100,
        })
        .toBe(5000);
      await expect.poll(() => publishedCount(small)).toBe(10);
      expect(sweeps).toBe(1);
      // Report the fairness distribution without workspace/event identifiers.
      console.log(
        'PUBFAIR',
        JSON.stringify({
          large_at_small_completion: largeAtSmallCompletion,
          large_at_small_start: largeAtSmallStart,
          large_total: 5000,
          small_done_ms_after_first_drain: smallCompletionMs,
          small_done_ms: smallDoneMs,
          large_done_ms: largeDoneMs,
          large_done_ms_after_backlogs: largeDoneMs,
        }),
      );
      // Ready first lanes should run together. The small chunk may briefly
      // wait for a large page's FIFO publication slots, but not for a drain
      // slice. If the large backlog finishes before a slice, the completion
      // count catches that starvation too. Throughput alone cannot express
      // the wait: faster lanes can publish more rows within the same slice.
      expect(smallCompletionMs).toBeLessThan(EVENTS_DRAIN_SLICE_MS);
      // The first-drain clock excludes startup/scheduling. It would accept,
      // for example, a 15s delay before draining plus a 1s small completion;
      // the backlog clock must still reject that regression.
      expect(smallDoneMs).toBeLessThanOrEqual(EVENTS_DRAIN_SLICE_MS + 3_000);
      expect(largeAtSmallCompletion).toBeLessThan(5000);
      expect(seen.size).toBe(5010);
    } finally {
      await worker.stop();
    }
  });
  it.each(['budget', 'abort'] as const)(
    'releases unattempted claims when yielding for %s, even if its lane coalesces',
    async (reason) => {
      const ws = await seedDeliveryWorkspace(t);
      await t.db.tenant(ws, (tx) => recordEvents(tx, fixture(EVENTS_PUBLISH_BATCH_SIZE)));
      const clock = vi.spyOn(performance, 'now').mockReturnValue(0),
        abort = new AbortController();
      const publish = vi.fn(async () => {
        if (reason === 'budget') clock.mockReturnValue(11000);
        else abort.abort();
      });
      const jobs = eventsJobs({ client: () => ({ publish }) as unknown as EventsClient });
      const c = context();
      c.ctx.signal = abort.signal;
      c.ctx.enqueue = vi.fn(async () => null);
      // Another workspace holds half the slots, so this page's second chunk
      // is waiting when the first exhausts the slice/aborts.
      await acquirePublicationSlots(PUBLICATION_CHUNK);
      try {
        await jobs.publishDrain.run({ workspaceId: ws, lane: 0 }, c.ctx);
      } finally {
        releasePublicationSlots(PUBLICATION_CHUNK);
      }
      const unattempted = (await rows(ws)).filter((r) => r.attempts === 0);
      expect(unattempted).toHaveLength(EVENTS_PUBLISH_BATCH_SIZE - PUBLICATION_CHUNK);
      expect(unattempted.every((r) => r.publishJobId === null)).toBe(true);
      expect(publish).toHaveBeenCalledTimes(PUBLICATION_CHUNK);
      expect(c.ctx.enqueue).toHaveBeenCalledWith(jobs.publishDrain, { workspaceId: ws, lane: 0 });
    },
  );
  it('publishes B, leaves configuration-off A manual, and admits an attempted stale-owner release', async () => {
    const ws = await seedDeliveryWorkspace(t),
      owner = randomUUID();
    const input = await t.db.tenant(ws, (tx) => recordEvents(tx, fixture(3)));
    const [a, b, stale] = input;
    if (!a || !b || !stale) throw Error('missing fixture');
    await t.db.tenant(ws, async (tx) => {
      await markAttempted(tx, a.id, owner);
      await releasePublishOwner(tx, a.id, owner);
      await markAttempted(tx, stale.id, owner);
    });
    await t.superuser.query(
      "update outbound_publications set publish_claimed_at=now()-interval '4 hours' where id=$1",
      [stale.id],
    );
    expect(await reclaimStalePublishOwnersAcrossWorkspaces(t.db)).toBe(1);
    const publish = vi.fn(async () => {}),
      c = context();
    const jobs = eventsJobs({ client: () => ({ publish }) as unknown as EventsClient });
    // Continuations queued before switch-off still carry the released ID.
    await jobs.publishBatch.run({ workspaceId: ws, eventIds: [a.id], ownerJobId: owner }, c.ctx);
    await jobs.publish.run({ workspaceId: ws, eventId: a.id, ownerJobId: owner }, c.ctx);
    expect(c.sent).toHaveLength(0);
    expect(publish).not.toHaveBeenCalled();
    await jobs.publishDrain.run({ workspaceId: ws, lane: 1 }, c.ctx);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(c.sent).toHaveLength(1);
    expect(c.sent[0]?.payload).toMatchObject({ eventId: stale.id, retryOffset: 1 });
    const child = c.sent[0];
    if (!child) throw Error('no retry child');
    await jobs.publish.run(child.payload, { ...c.ctx, jobId: child.id });
    const result = await rows(ws);
    expect(result.find((r) => r.id === a.id)).toMatchObject({
      attempts: 1,
      publishJobId: null,
      publishClaimedAt: null,
      publishedAt: null,
    });
    expect(result.find((r) => r.id === b.id)?.publishedAt).not.toBeNull();
    expect(result.find((r) => r.id === stale.id)).toMatchObject({
      attempts: 2,
      publishJobId: null,
    });
  });
  // models/Publish.tla, finding P1.
  it.each([
    'a failed call',
    'a failed call before the start of delivery is known',
    'a crash during the call',
  ] as const)(
    'keeps an event automatic after a person publishes it by hand and it ends in %s',
    async (ending) => {
      const known = ending !== 'a failed call before the start of delivery is known';
      const ws = known ? await seedDeliveryWorkspace(t) : await seedWorkspace(t.system);
      const [event, stopped] = await t.db.tenant(ws, (tx) => recordEvents(tx, fixture(2)));
      if (!event || !stopped) throw Error('missing event');
      await t.superuser.query(
        'update outbound_publications set attempts=1, publish_stopped_at=now() where id=$1',
        [stopped.id],
      );
      if (ending !== 'a crash during the call') {
        const offline = {
          publish: async () => {
            throw new OutpostPublishError('offline', true);
          },
          health: async () => ({ ok: known }),
        } as unknown as EventsClient;
        const byHand = (id: string) =>
          publishRecordedEvents((run) => t.db.tenant(ws, run), ws, offline, {
            event_id: id,
            // Before the start is known, only a request for older events sends.
            ...(known ? {} : { since: '2000-01-01T00:00:00Z' }),
          });
        expect(await byHand(event.id)).toMatchObject({ published: 0 });
        await byHand(stopped.id);
      } else {
        await t.db.tenant(ws, async (tx) => {
          await markAttempted(tx, event.id);
          await markAttempted(tx, stopped.id);
        });
      }
      expect((await rows(ws)).find((r) => r.id === event.id)).toMatchObject({
        attempts: 1,
        publishJobId: null,
        publishedAt: null,
      });

      if (!known)
        await t.db.tenant(ws, (tx) => recordEventsDeliverySince(tx, new Date(Date.now() - 60_000)));
      const publish = vi.fn(async (_e: { id: string }) => {}),
        c = context();
      const jobs = eventsJobs({ client: () => ({ publish }) as unknown as EventsClient });
      await jobs.publishDrain.run({ workspaceId: ws, lane: 0 }, c.ctx);
      // A spent row is handed to its own retry job instead of the drain's chunk.
      for (const child of c.sent)
        await jobs.publish.run(child.payload, { ...c.ctx, jobId: child.id });
      expect(publish.mock.calls.map(([e]) => e.id)).toEqual([event.id]);
      const after = await rows(ws);
      expect(after.find((r) => r.id === event.id)?.publishedAt).not.toBeNull();
      // One a permanent failure stopped stays with the person.
      expect(after.find((r) => r.id === stopped.id)?.publishedAt).toBeNull();
    },
  );
  it.each(['enqueue failure', 'crash'] as const)(
    'resumes the same owner after a retryable send and %s without another drain attempt',
    async (failure) => {
      const ws = await seedDeliveryWorkspace(t);
      const [e] = await t.db.tenant(ws, (tx) => recordEvents(tx, fixture(1)));
      if (!e) throw Error('missing event');
      const c = context(),
        publish = vi.fn(async () => {
          throw new OutpostPublishError('offline', true);
        });
      const jobs = eventsJobs({ client: () => ({ publish }) as unknown as EventsClient });
      if (failure === 'enqueue failure') {
        await expect(
          jobs.publishDrain.run(
            { workspaceId: ws, lane: 0 },
            {
              ...c.ctx,
              enqueue: async () => {
                throw Error('queue unavailable');
              },
            },
          ),
        ).rejects.toThrow();
      } else {
        // Durable state at process death: claim and first attempt committed, no child.
        await t.db.tenant(ws, async (tx) => {
          await claimPublishDrain(tx, c.ctx.jobId);
          await markAttempted(tx, e.id, c.ctx.jobId);
        });
      }
      const before = publish.mock.calls.length;
      await jobs.publishDrain.run({ workspaceId: ws, lane: 0 }, c.ctx);
      expect(publish).toHaveBeenCalledTimes(before);
      expect((await rows(ws))[0]).toMatchObject({ attempts: 1, publishJobId: c.ctx.jobId });
      expect(c.sent).toHaveLength(1);
      expect(c.sent[0]?.payload).toMatchObject({
        eventId: e.id,
        ownerJobId: c.ctx.jobId,
        adoptOwner: true,
        retryOffset: 1,
      });
    },
  );
  it('recovers every owned page above 32 rows and hands retries to the original owner', async () => {
    const ws = await seedDeliveryWorkspace(t);
    const c = context();
    const events = await t.db.tenant(ws, async (tx) => {
      const events = await recordEvents(tx, fixture(65));
      await tx
        .update(schema.outboundPublications)
        .set({ attempts: 1, publishJobId: c.ctx.jobId, publishClaimedAt: new Date() });
      return events;
    });
    const publish = vi.fn(async () => {});
    const jobs = eventsJobs({ client: () => ({ publish }) as unknown as EventsClient });
    await jobs.publishDrain.run(
      { workspaceId: ws, lane: 0, ownerJobId: c.ctx.jobId },
      { ...c.ctx, jobId: randomUUID() },
    );
    expect(publish).not.toHaveBeenCalled();
    expect(c.sent.map((s) => s.payload.eventId).sort()).toEqual(events.map((e) => e.id).sort());
    expect(
      c.sent.every(
        (s) =>
          s.payload.ownerJobId === c.ctx.jobId &&
          s.payload.retryOffset === 1 &&
          s.payload.adoptOwner,
      ),
    ).toBe(true);
    expect((await rows(ws)).every((r) => r.attempts === 1 && r.publishJobId === c.ctx.jobId)).toBe(
      true,
    );
  });

  it('recovers a failed pause continuation enqueue before any attempt', async () => {
    const ws = await seedDeliveryWorkspace(t);
    await t.db.tenant(ws, (tx) => recordEvents(tx, fixture(1)));
    await pauseHosting(t);
    const c = context(),
      publish = vi.fn(async () => {});
    const jobs = eventsJobs({
      hosted: true,
      client: () => ({ publish }) as unknown as EventsClient,
    });
    await expect(
      jobs.publishDrain.run(
        { workspaceId: ws, lane: 0 },
        {
          ...c.ctx,
          enqueue: async () => {
            throw Error('queue unavailable');
          },
        },
      ),
    ).rejects.toThrow();
    await jobs.publishDrain.run({ workspaceId: ws, lane: 0 }, c.ctx);
    expect(publish).not.toHaveBeenCalled();
    expect(c.sent).toHaveLength(1);
    expect(c.sent[0]?.payload).toMatchObject({
      ownerJobId: c.ctx.jobId,
      capDeferrals: 1,
      eventIds: expect.any(Array),
    });
    expect((await rows(ws))[0]).toMatchObject({ attempts: 0, publishJobId: c.ctx.jobId });
  });

  it('hands attempted claims to a bounded DB recovery job without spending another send attempt', async () => {
    const ws = await seedDeliveryWorkspace(t);
    const [event] = await t.db.tenant(ws, (tx) => recordEvents(tx, fixture(1)));
    if (!event) throw Error('missing event');
    const c = context();
    const publish = vi.fn(async () => {
      throw new OutpostPublishError('offline', true);
    });
    const jobs = eventsJobs({ client: () => ({ publish }) as unknown as EventsClient });
    await jobs.publishDrain.run(
      { workspaceId: ws, lane: 0 },
      {
        ...c.ctx,
        enqueue: async (job, payload, options) => {
          // First send was attempted; its retry handoff meets the failover.
          if (job.name === jobs.publish.name)
            throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
          return c.ctx.enqueue(job, payload, options);
        },
      },
    );
    const recovery = c.sent[0];
    expect(recovery?.name).toBe(jobs.publishDrain.name);
    expect(recovery?.payload).toMatchObject({ ownerJobId: c.ctx.jobId, dbRecoveries: 1 });
    if (!recovery) throw Error('missing recovery');
    expect((await rows(ws))[0]).toMatchObject({ attempts: 1, publishJobId: c.ctx.jobId });
    await jobs.publishDrain.run(jobs.publishDrain.schema.parse(recovery.payload), {
      ...c.ctx,
      jobId: recovery.id,
    });
    expect(publish).toHaveBeenCalledTimes(1);
    expect(c.sent[1]?.payload).toMatchObject({
      eventId: event.id,
      ownerJobId: c.ctx.jobId,
      adoptOwner: true,
      retryOffset: 1,
    });
  });
  it('discovers workspace candidates with the claimable index and existing restricted grants', async () => {
    const a = await seedDeliveryWorkspace(t),
      b = await seedDeliveryWorkspace(t);
    await t.db.tenant(a, (tx) => recordEvents(tx, fixture(5000)));
    await t.db.tenant(b, (tx) => recordEvents(tx, fixture(10)));
    expect(
      (await t.db.eventSweep(pendingEventWorkspaces)).map((r) => r.workspaceId).sort(),
    ).toEqual([a, b].sort());
    // Capture the actual generated query, then explain it as the restricted role.
    const statements: unknown[] = [];
    await pendingEventWorkspaces({
      execute: async (query: unknown) => {
        statements.push(query);
        return { rows: [] };
      },
    } as never);
    const plan = await t.db.eventSweep(async (tx) => {
      await tx.execute(sql`set local enable_seqscan=off`);
      return tx.execute(sql`explain (format json) ${statements[0] as ReturnType<typeof sql>}`);
    });
    expect(JSON.stringify(plan.rows)).toContain('outbound_publications_claimable_idx');
    await t.db.tenant(a, (tx) =>
      tx
        .update(schema.outboundPublications)
        .set({ publishJobId: randomUUID() })
        .where(eq(schema.outboundPublications.workspaceId, a)),
    );
    // A workspace whose every row has an owner has nothing a lane could claim.
    expect(await t.db.eventSweep(pendingEventWorkspaces)).toEqual([{ workspaceId: b }]);
    // Stale-owner recovery keeps the claim time on an attempted row, which is
    // what makes it claimable again; a configuration-off release clears it.
    await t.db.tenant(a, (tx) =>
      tx
        .update(schema.outboundPublications)
        .set({ publishJobId: null, attempts: 1, publishClaimedAt: null })
        .where(eq(schema.outboundPublications.workspaceId, a)),
    );
    expect(await t.db.eventSweep(pendingEventWorkspaces)).toEqual([{ workspaceId: b }]);
    await t.db.tenant(a, (tx) =>
      tx.execute(sql`update outbound_publications set publish_claimed_at = now()
        where id = (select id from outbound_events order by id limit 1)`),
    );
    expect(
      (await t.db.eventSweep(pendingEventWorkspaces)).map((r) => r.workspaceId).sort(),
    ).toEqual([a, b].sort());
  });
  it('claims past stopped, exhausted and owned rows without reading them', async () => {
    const ws = await seedDeliveryWorkspace(t);
    const recorded = await t.db.tenant(ws, (tx) => recordEvents(tx, fixture(2030)));
    const ready = recorded
      .map((row) => row.id)
      .sort()
      .slice(-30);
    await t.db.tenant(ws, (tx) =>
      // Everything but the last thirty ids, in thirds: stopped, out of
      // attempts with no owner, and owned by a job.
      tx.execute(sql`update outbound_publications set
          publish_stopped_at = case when n % 3 = 0 then now() end,
          attempts = case n % 3 when 0 then 1 when 1 then ${EVENT_PUBLISH_MAX_ATTEMPTS} else 0 end,
          publish_claimed_at = case when n % 3 = 1 then now() end,
          publish_job_id = case when n % 3 = 2 then gen_random_uuid() end
        from (select id, row_number() over (order by id) as n from outbound_publications) numbered
        where numbered.id = outbound_publications.id and numbered.n <= 2000`),
    );
    await t.superuser.query('vacuum analyze outbound_events');
    await t.superuser.query('vacuum analyze outbound_publications');
    // The index is the query's predicate with its constants: one attempt limit.
    const definition = await t.superuser.query<{ indexdef: string }>(
      "select indexdef from pg_indexes where indexname = 'outbound_publications_claimable_idx'",
    );
    expect(definition.rows[0]?.indexdef).toContain(`attempts < ${EVENT_PUBLISH_MAX_ATTEMPTS}`);
    await t.db.tenant(ws, async (tx) => {
      const selection = selectPublishDrain(tx, 25);
      expect(selection.toSQL().sql).toContain(`attempts < ${EVENT_PUBLISH_MAX_ATTEMPTS}`);
      const claimable = await selection;
      expect(claimable).toHaveLength(25);
      expect(claimable.every((row) => ready.includes(row.id))).toBe(true);
      const explained = await tx.execute(
        sql`explain (analyze, buffers, format json) ${selection.getSQL()}`,
      );
      const text = JSON.stringify(explained.rows);
      expect(text).toContain('outbound_publications_claimable_idx');
      expect(text).not.toContain('outbound_publications_pending_idx');
      // Nothing is read and thrown away: the 2,000 rows are not in the index.
      const removed = [...text.matchAll(/"Rows Removed by Filter":(\d+)/g)].reduce(
        (n, match) => n + Number(match[1]),
        0,
      );
      expect(removed).toBe(0);
    });
  });
});
