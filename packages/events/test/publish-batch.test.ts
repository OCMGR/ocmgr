import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { createWorker, type JobContext } from '@ocmgr/jobs';
import { eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { databaseUrl, freshDatabase, type TestDatabase } from '../../db/test/harness.js';
import { type EventsPublishPayload, eventsJobs } from '../src/jobs.js';
import {
  attemptPublishChunk,
  claimPublishBatch,
  eventPosition,
  getEvent,
  markAttempted,
  markFailed,
  markFailedChunk,
  markPublished,
  markPublishedChunk,
  pendingEventsAcrossWorkspaces,
  reclaimStalePublishOwnersAcrossWorkspaces,
  recordEvent,
} from '../src/log.js';
import { type EventsClient, OutpostPublishError } from '../src/outpost.js';
import { publishChunk, type TenantRunner } from '../src/publish.js';
import { redactOutboundEvents } from '../src/redaction.js';
import { insertPublicationFixtures } from './publication-fixture.js';
import { seedDeliveryWorkspace } from './workspace.js';

function latch() {
  let resolve = () => {};
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe.skipIf(databaseUrl() === null)('workspace publication batches', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());
  const record = (ws: string) =>
    t.db.tenant(ws, (tx) =>
      recordEvent(tx, {
        topic: 'member.merged',
        data: { member_id: randomUUID(), merged_member_ids: [randomUUID()], method: 'review' },
      }),
    );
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
  function context(jobId: string = randomUUID()) {
    const children: { payload: EventsPublishPayload; options: unknown; id: string }[] = [];
    const ctx: JobContext = {
      jobId,
      jobName: 'events.publish_batch',
      db: t.db,
      now: () => new Date(),
      log: () => {},
      enqueue: async (_job, payload, options) => {
        const id = randomUUID();
        children.push({ payload: payload as EventsPublishPayload, options, id });
        return id;
      },
    };
    return { ctx, children };
  }

  it('isolates permanent and retryable failures, preserves the budget, and records MCP fan-out', async () => {
    const ws = await seedDeliveryWorkspace(t);
    await t.db.tenant(ws, (tx) =>
      tx.insert(schema.mcpSubscriptions).values({
        id: `sub_${randomUUID()}`,
        principal: 'api:test',
        eventName: 'member.merged',
        arguments: {},
        callbackHash: 'test',
        expiresAt: new Date(Date.now() + 86400000),
      }),
    );
    const good = await record(ws),
      bad = await record(ws),
      retry = await record(ws);
    const publish = vi.fn(async (input: { id: string }) => {
      if (input.id === bad.id) throw new OutpostPublishError('refused', false);
      if (input.id === retry.id) throw new OutpostPublishError('unavailable', true);
    });
    const jobs = eventsJobs({
      client: () => ({ publish, upsertMcpDestination: async () => {} }) as unknown as EventsClient,
    });
    const { ctx, children } = context();
    const fixedNow = new Date();
    ctx.now = () => fixedNow;
    await jobs.publishBatch.run({ workspaceId: ws, eventIds: [good.id, bad.id, retry.id] }, ctx);
    expect((await row(ws, good.id))?.publishedAt).not.toBeNull();
    expect((await row(ws, bad.id))?.publishStoppedAt).not.toBeNull();
    expect(children).toHaveLength(1);
    const child = children[0];
    if (!child) throw Error('missing child');
    expect(child.payload).toMatchObject({
      eventId: retry.id,
      ownerJobId: ctx.jobId,
      adoptOwner: true,
      retryOffset: 1,
    });
    const attempted = await row(ws, retry.id);
    if (!attempted?.publishClaimedAt) throw Error('missing attempt');
    const wait = (child.options as { startAfter: Date }).startAfter.getTime() - fixedNow.getTime();
    expect(wait).toBeGreaterThanOrEqual(10000);
    expect(wait).toBeLessThanOrEqual(20000);
    expect(jobs.publish.sendOptions?.(child.payload)).toMatchObject({
      retryDelay: 20,
      retryLimit: 7,
    });
    for (let n = 0; n < 8; n++)
      await expect(jobs.publish.run(child.payload, { ...ctx, jobId: child.id })).rejects.toThrow(
        'publishing',
      );
    await jobs.publish.run(child.payload, { ...ctx, jobId: child.id });
    expect((await row(ws, retry.id))?.attempts).toBe(9);
    expect(publish.mock.calls.filter(([p]) => p.id === good.id)).toHaveLength(1);
    expect(publish.mock.calls.filter(([p]) => p.id === bad.id)).toHaveLength(1);
    expect(
      await t.db.tenant(ws, (tx) => tx.select().from(schema.mcpEventDeliveries)),
    ).toMatchObject([{ eventId: good.id, principal: 'api:test' }]);
  });

  it.each(['active', 'retry'] as const)(
    'only C1 sends when C2 is admitted while C1 is %s',
    async (state) => {
      const ws = await seedDeliveryWorkspace(t),
        event = await record(ws);
      const started = latch(),
        release = latch();
      let calls = 0;
      const publish = vi.fn(async () => {
        calls++;
        if (calls === 1 || state === 'retry') throw new OutpostPublishError('offline', true);
        started.resolve();
        await release.promise;
      });
      const jobs = eventsJobs({ client: () => ({ publish }) as unknown as EventsClient });
      const batch = context();
      await jobs.publishBatch.run({ workspaceId: ws, eventIds: [event.id] }, batch.ctx);
      // Simulate a crash after enqueue acknowledgement: C1 was durably created but
      // the batch did not complete. C2 is a real short-policy job, not a mock claim.
      const worker = createWorker({ db: t.db, connectionString: t.url, jobs: [], work: false });
      await worker.start();
      try {
        await worker.boss.createQueue(jobs.publish.name, jobs.publish.queue);
        const child = batch.children[0];
        if (!child) throw Error('missing child');
        await worker.enqueue(jobs.publish, child.payload);
        const [c1] = await worker.boss.fetch<EventsPublishPayload>(jobs.publish.name);
        if (!c1) throw Error('missing C1');
        let running: Promise<void> | undefined;
        if (state === 'active') {
          running = jobs.publish.run(c1.data, { ...batch.ctx, jobId: c1.id });
          await started.promise;
        } else {
          await expect(jobs.publish.run(c1.data, { ...batch.ctx, jobId: c1.id })).rejects.toThrow(
            'publishing',
          );
          await worker.boss.fail(jobs.publish.name, c1.id, { message: 'offline' });
        }
        // A delayed handoff read from before adoption can still enqueue C2.
        expect(await worker.enqueue(jobs.publish, child.payload)).not.toBeNull();
        const [c2] = await worker.boss.fetch<EventsPublishPayload>(jobs.publish.name);
        if (!c2) throw Error('missing C2');
        await jobs.publish.run(c2.data, { ...batch.ctx, jobId: c2.id });
        expect(publish).toHaveBeenCalledTimes(2);
        const rerun = context(batch.ctx.jobId);
        await jobs.publishBatch.run({ workspaceId: ws, eventIds: [event.id] }, rerun.ctx);
        expect(rerun.children).toHaveLength(0);
        expect((await row(ws, event.id))?.publishJobId).toBe(c1.id);
        release.resolve();
        await running;
      } finally {
        release.resolve();
        await worker.stop();
      }
    },
  );

  it('reruns a crashed handoff without spending another batch attempt', async () => {
    const ws = await seedDeliveryWorkspace(t),
      event = await record(ws);
    const publish = vi.fn(async () => {
      throw new OutpostPublishError('offline', true);
    });
    const jobs = eventsJobs({ client: () => ({ publish }) as unknown as EventsClient });
    const batch = context();
    const crashed = {
      ...batch.ctx,
      enqueue: async () => {
        throw Error('enqueue lost');
      },
    };
    await expect(
      jobs.publishBatch.run({ workspaceId: ws, eventIds: [event.id] }, crashed),
    ).rejects.toThrow('unfinished');
    await jobs.publishBatch.run({ workspaceId: ws, eventIds: [event.id] }, batch.ctx);
    expect(batch.children).toHaveLength(1);
    expect(publish).toHaveBeenCalledTimes(1);
    expect((await row(ws, event.id))?.attempts).toBe(1);
  });

  it('reclaims attempted dead owners without resetting attempts or touching terminal rows', async () => {
    const ws = await seedDeliveryWorkspace(t),
      event = await record(ws);
    const owner = randomUUID();
    await t.db.tenant(ws, async (tx) => {
      await claimPublishBatch(tx, [event.id], owner);
      await markAttempted(tx, event.id, owner);
    });
    await t.superuser.query(
      "update outbound_publications set publish_claimed_at = now() - interval '181 minutes' where id=$1",
      [event.id],
    );
    expect(await reclaimStalePublishOwnersAcrossWorkspaces(t.db)).toBeGreaterThanOrEqual(1);
    expect(
      (await t.db.eventSweep((tx) => pendingEventsAcrossWorkspaces(tx))).some(
        (p) => p.eventId === event.id,
      ),
    ).toBe(true);
    expect(await row(ws, event.id)).toMatchObject({ attempts: 1, publishJobId: null });
    const publish = vi.fn(async () => {});
    const jobs = eventsJobs({ client: () => ({ publish }) as unknown as EventsClient });
    const batch = context();
    await jobs.publishBatch.run({ workspaceId: ws, eventIds: [event.id] }, batch.ctx);
    expect(publish).not.toHaveBeenCalled();
    const child = batch.children[0];
    if (!child) throw Error('missing child');
    await jobs.publish.run(child.payload, { ...batch.ctx, jobId: child.id });
    expect(publish).toHaveBeenCalledTimes(1);
    expect((await row(ws, event.id))?.attempts).toBe(2);
  });

  it('continues an aborted batch without spending attempts and rejects another workspace', async () => {
    const ws = await seedDeliveryWorkspace(t),
      other = await seedDeliveryWorkspace(t);
    const event = await record(ws),
      foreign = await record(other);
    const publish = vi.fn(async () => {});
    const jobs = eventsJobs({ client: () => ({ publish }) as unknown as EventsClient });
    const batch = context();
    const controller = new AbortController();
    controller.abort();
    await jobs.publishBatch.run(
      { workspaceId: ws, eventIds: [event.id, foreign.id] },
      { ...batch.ctx, signal: controller.signal },
    );
    expect(publish).not.toHaveBeenCalled();
    expect(batch.children).toHaveLength(1);
    expect(batch.children[0]?.payload).toMatchObject({
      ownerJobId: batch.ctx.jobId,
      eventIds: [event.id],
    });
    expect(await row(ws, event.id)).toMatchObject({ attempts: 0, publishJobId: batch.ctx.jobId });
    expect(await row(other, foreign.id)).toMatchObject({ attempts: 0, publishJobId: null });
  });

  it('rereads erasure after claiming and transport setup, before sending', async () => {
    const ws = await seedDeliveryWorkspace(t),
      member = randomUUID();
    const event = await t.db.tenant(ws, (tx) =>
      recordEvent(tx, {
        topic: 'member.created',
        data: { member_id: member, sources: ['github'], profile: { name: 'Private name' } },
      }),
    );
    const bodies: unknown[] = [];
    const client = {
      publishCurrent: async (_ws, read) => {
        await t.db.redactor(ws, (tx) => redactOutboundEvents(tx, [member], [], new Date()));
        const input = await read();
        if (input) bodies.push(input.data);
        return null;
      },
    } as EventsClient;
    await eventsJobs({ client: () => client }).publishBatch.run(
      { workspaceId: ws, eventIds: [event.id] },
      context().ctx,
    );
    expect(bodies).toHaveLength(1);
    expect(JSON.stringify(bodies)).not.toContain('Private name');
    expect(bodies[0]).toHaveProperty('redacted_at');
  });
  it('keeps erasure committed between the chunk read and result transactions, with two transactions per chunk', async () => {
    const ws = await seedDeliveryWorkspace(t);
    await t.db.tenant(ws, (tx) =>
      tx.insert(schema.mcpSubscriptions).values({
        id: `sub_${randomUUID()}`,
        principal: 'api:chunk',
        eventName: 'member.created',
        arguments: {},
        callbackHash: 'test',
        expiresAt: new Date(Date.now() + 86400000),
      }),
    );
    const member = randomUUID();
    const events = [];
    for (let i = 0; i < 4; i++)
      events.push(
        await t.db.tenant(ws, (tx) =>
          recordEvent(tx, {
            topic: 'member.created',
            data: {
              member_id: i === 0 ? member : randomUUID(),
              sources: ['github'],
              profile: { name: 'Private name' },
            },
          }),
        ),
      );
    const started = latch(),
      release = latch();
    let sends = 0;
    const publish = vi.fn(async () => {
      if (++sends === 4) started.resolve();
      await release.promise;
    });
    const jobs = eventsJobs({
      client: () =>
        ({
          publish,
          hasCommonRoomDestination: async () => false,
          upsertMcpDestination: async () => {},
        }) as unknown as EventsClient,
    });
    const batch = context();
    const tenant = vi.fn(t.db.tenant.bind(t.db));
    batch.ctx.db = { ...t.db, tenant: tenant as typeof t.db.tenant };
    const running = jobs.publishBatch.run(
      { workspaceId: ws, eventIds: events.map((e) => e.id) },
      batch.ctx,
    );
    try {
      await started.promise;
      expect(tenant).toHaveBeenCalledTimes(2); // Page claim, then one attempt/read transaction.
      await t.db.redactor(ws, (tx) => redactOutboundEvents(tx, [member], [], new Date()));
    } finally {
      release.resolve();
    }
    await running;
    expect(tenant).toHaveBeenCalledTimes(3); // One result transaction, no per-event owner reads.
    expect(publish).toHaveBeenCalledTimes(4);
    expect(batch.children).toHaveLength(0);
    const erased = await row(ws, events[0]?.id as string);
    expect(erased?.redactedAt).not.toBeNull();
    expect(erased?.publishedAt).not.toBeNull();
    expect(JSON.stringify(erased?.payload)).not.toContain('Private name');
    const receipts = await t.db.tenant(ws, (tx) => tx.select().from(schema.mcpEventDeliveries));
    expect(receipts.map((r) => r.eventId).sort()).toEqual(
      events
        .slice(1)
        .map((e) => e.id)
        .sort(),
    );
  });
  it('batches MCP receipts with per-topic expiry, replay and principal deduplication', async () => {
    const ws = await seedDeliveryWorkspace(t);
    const first = await record(ws),
      second = await record(ws);
    const redaction = await t.db.tenant(ws, (tx) =>
      recordEvent(tx, {
        topic: 'member.redacted',
        data: { member_id: randomUUID(), identity_ids: [] },
      }),
    );
    const now = new Date();
    await t.db.tenant(ws, async (tx) => {
      const firstCursor = await eventPosition(tx, first.id);
      const secondCursor = await eventPosition(tx, second.id);
      const subscriptions = [
        { principal: 'api:active' },
        { principal: 'api:active' },
        { principal: 'api:expired', expiresAt: now },
        { principal: 'api:replayed', replayCursor: secondCursor },
        { principal: 'api:after-first', replayCursor: firstCursor },
        { principal: 'api:wrong-topic', eventName: 'member.created' },
        { principal: 'api:active', eventName: 'member.redacted' },
      ];
      await tx.insert(schema.mcpSubscriptions).values(
        subscriptions.map((s) => ({
          id: `sub_${randomUUID()}`,
          eventName: 'member.merged',
          arguments: {},
          callbackHash: 'test',
          expiresAt: new Date(now.getTime() + 86400000),
          ...s,
        })),
      );
      // The old SQL expiry predicate includes this fractional instant even
      // though a JS Date decoder would round it down to the settlement time.
      await tx.insert(schema.mcpSubscriptions).values({
        id: `sub_${randomUUID()}`,
        principal: 'api:microsecond',
        eventName: 'member.merged',
        arguments: {},
        callbackHash: 'test',
        expiresAt: sql`${now.toISOString()}::timestamptz + interval '1 microsecond'`,
      });
    });
    const publish = vi.fn(async () => {});
    const client = { publish, upsertMcpDestination: async () => {} } as unknown as EventsClient;
    const run = vi.fn<TenantRunner>((fn) => t.db.tenant(ws, fn)) as TenantRunner;
    await publishChunk(run, ws, [first.id, second.id, redaction.id], client, {
      automaticJobId: randomUUID(),
      now: () => now,
    });
    expect(run).toHaveBeenCalledTimes(2); // Includes fan-out; no per-row result fallback.
    const receipts = await t.db.tenant(ws, (tx) => tx.select().from(schema.mcpEventDeliveries));
    expect(receipts.map((r) => `${r.eventId}:${r.principal}`).sort()).toEqual(
      [
        `${first.id}:api:active`,
        `${first.id}:api:microsecond`,
        `${second.id}:api:microsecond`,
        `${second.id}:api:active`,
        `${second.id}:api:after-first`,
        `${redaction.id}:api:active`,
      ].sort(),
    );
  });

  it("writes a chunk's Outbox receipts in one transaction after its results", async () => {
    const ws = await seedDeliveryWorkspace(t);
    const ids = [];
    for (let i = 0; i < 4; i++) ids.push((await record(ws)).id);
    const publish = vi.fn(async () => ({ destinationIds: ['des_a', 'des_b', 'sub_x'] }));
    const run = vi.fn<TenantRunner>((fn) => t.db.tenant(ws, fn)) as TenantRunner;
    await publishChunk(run, ws, ids, { publish } as unknown as EventsClient, {
      automaticJobId: randomUUID(),
    });
    // Read, results and one receipt write: never one transaction per event.
    expect(run).toHaveBeenCalledTimes(3);
    const receipts = await t.db.tenant(ws, (tx) =>
      tx
        .select({
          destination: schema.outboxDeliveries.destinationId,
          key: schema.outboxDeliveries.eventKey,
          state: schema.outboxDeliveries.state,
          topic: schema.outboxDeliveries.topic,
        })
        .from(schema.outboxDeliveries),
    );
    // Agent subscriptions never match a workspace publication's receipts.
    expect(receipts).toHaveLength(ids.length * 2);
    expect(new Set(receipts.map((r) => r.destination))).toEqual(new Set(['des_a', 'des_b']));
    expect(new Set(receipts.map((r) => r.key))).toEqual(new Set(ids));
    expect(receipts.every((r) => r.state === 'waiting' && r.topic === 'member.merged')).toBe(true);
  });

  it('reserves matched webhook workflows once per batch only for paired destinations', async () => {
    const ws = await seedDeliveryWorkspace(t);
    const ids = [(await record(ws)).id, (await record(ws)).id];
    await t.db.tenant(ws, (tx) =>
      tx.execute(
        sql`insert into workflow_definitions(principal,subscription_id,revision,enabled,plan) values('workspace','des_a',1,true,'{"webhook_key":"test"}')`,
      ),
    );
    const run = vi.fn<TenantRunner>((fn) => t.db.tenant(ws, fn)) as TenantRunner;
    const publish = vi.fn(async () => ({ destinationIds: ['des_a', 'des_b'] }));
    await publishChunk(run, ws, ids, { publish } as unknown as EventsClient, {
      automaticJobId: randomUUID(),
    });
    expect(run).toHaveBeenCalledTimes(4);
    const rows = await t.db.tenant(ws, (tx) => tx.select().from(schema.workflowDispatches));
    expect(rows.map((r) => r.destinationId)).toEqual(['des_a', 'des_a']);
    expect(new Set(rows.map((r) => r.eventKey))).toEqual(new Set(ids));
  });

  it('publishes overlapping chunks once even with reversed input order and the same owner', async () => {
    const ws = await seedDeliveryWorkspace(t);
    const ids = [];
    for (let i = 0; i < 16; i++) ids.push((await record(ws)).id);
    const owner = randomUUID();
    const publish = vi.fn(async () => {});
    const run: TenantRunner = (fn) => t.db.tenant(ws, fn);
    const client = { publish } as unknown as EventsClient;
    await Promise.all([
      publishChunk(run, ws, ids, client, { automaticJobId: owner }),
      publishChunk(run, ws, [...ids].reverse(), client, { automaticJobId: owner }),
    ]);
    expect(publish).toHaveBeenCalledTimes(ids.length);
    for (const id of ids)
      expect(await row(ws, id)).toMatchObject({
        attempts: 1,
        publishJobId: null,
        publishedAt: expect.any(Date),
      });
  });

  it.each(['read', 'results'] as const)(
    'rolls back a failed chunk %s transaction and falls back without duplicate sends',
    async (phase) => {
      const ws = await seedDeliveryWorkspace(t);
      const ids = [];
      for (let i = 0; i < 4; i++) ids.push((await record(ws)).id);
      let transactions = 0;
      const run: TenantRunner = (fn) => {
        const number = ++transactions;
        return t.db.tenant(ws, async (tx) => {
          const value = await fn(tx);
          // A real rollback, including the attempts/results already written.
          if (number === (phase === 'read' ? 1 : 2)) throw Error('injected chunk rollback');
          return value;
        });
      };
      const publish = vi.fn(async () => {});
      const outcomes = await publishChunk(run, ws, ids, { publish } as unknown as EventsClient, {
        automaticJobId: randomUUID(),
      });
      expect([...outcomes.values()]).toEqual(ids.map(() => ({ status: 'published' })));
      expect(publish).toHaveBeenCalledTimes(ids.length);
      for (const id of ids)
        expect(await row(ws, id)).toMatchObject({ attempts: 1, publishedAt: expect.any(Date) });
    },
  );

  it.each(['published', 'failed'] as const)(
    'rereads a dropped %s result alone without resending it',
    async (outcome) => {
      const ws = await seedDeliveryWorkspace(t);
      const event = await record(ws);
      // A settled time from the wall clock, a day back, so no calendar year is pinned.
      const completedAt = new Date(Date.now() - 86_400_000);
      const publish = vi.fn(async () => {
        // Another publisher commits while this transport is in flight.
        await t.db.tenant(ws, (tx) => markPublished(tx, event.id, completedAt));
        if (outcome === 'failed') throw new OutpostPublishError('late failure', true);
      });
      const outcomes = await publishChunk(
        (fn) => t.db.tenant(ws, fn),
        ws,
        [event.id],
        { publish } as unknown as EventsClient,
        { automaticJobId: randomUUID() },
      );
      expect(outcomes.get(event.id)).toEqual({ status: 'already_published' });
      expect(publish).toHaveBeenCalledOnce();
      expect(await row(ws, event.id)).toMatchObject({
        attempts: 1,
        publishedAt: completedAt,
        lastError: null,
      });
    },
  );

  it('claims only the requested eligible rows amid a large backlog, matching per-row semantics', async () => {
    const ws = await seedDeliveryWorkspace(t),
      other = await seedDeliveryWorkspace(t);
    const foreign = await record(other);
    const foreignBefore = await row(other, foreign.id);
    const owner = randomUUID();
    await t.db.tenant(ws, (tx) =>
      tx.execute(sql`insert into outbound_events (topic, payload)
        select 'member.merged', '{}'::jsonb from generate_series(1, 3000)`),
    );
    await t.superuser.query('analyze outbound_events');
    await t.superuser.query('analyze outbound_publications');
    await t.db.tenant(ws, async (tx) => {
      const eligible = [
        { id: randomUUID() },
        { id: randomUUID(), publishJobId: owner },
        { id: randomUUID(), redactedAt: new Date(), payload: { redacted_at: 'erased' } },
        { id: randomUUID(), lastError: 'previous failure' },
      ];
      const ineligible = [
        { publishJobId: randomUUID() },
        { attempts: 1 },
        { attempts: 9 },
        { publishStoppedAt: new Date() },
        { publishedAt: new Date() },
        { unpublishedAt: new Date(), lastError: 'history' },
        { createdAt: new Date('2000-01-01') },
      ];
      const variants = [...eligible, ...ineligible.map((v) => ({ id: randomUUID(), ...v }))];
      await insertPublicationFixtures(
        tx,
        variants.map((v) => ({ topic: 'member.merged', payload: {}, ...v })),
      );
      const ids = [...variants.map((v) => v.id), foreign.id, randomUUID()].sort();
      const chunkState = () =>
        tx
          .select()
          .from(schema.outboundEventRead)
          .where(inArray(schema.outboundEventRead.id, ids))
          .orderBy(schema.outboundEventRead.id);
      // Transaction-local counters isolate the claim, including its ordered
      // body-then-state lock scan: reads across both tables, writes to state.
      const counters = async () => {
        const {
          rows: [counts],
        } = await tx.execute<{ reads: number; writes: number }>(sql`
          select sum(seq_tup_read + idx_tup_fetch)::int as reads,
            sum(n_tup_upd) filter (where relid = 'outbound_publications'::regclass)::int as writes
          from pg_stat_xact_user_tables
          where relid in ('outbound_events'::regclass, 'outbound_publications'::regclass)`);
        if (!counts) throw new Error('Missing publication statistics');
        return { reads: counts.reads ?? 0, writes: counts.writes ?? 0 };
      };
      await tx.execute(sql`savepoint equivalent_attempts`);
      const expected = [];
      for (const id of ids) {
        if (await markAttempted(tx, id, owner, undefined, true)) {
          const event = await getEvent(tx, id, { lockForDelivery: true });
          if (!event) throw new Error('Missing event after a successful attempt');
          expected.push(event);
        }
      }
      const state = await chunkState();
      await tx.execute(sql`rollback to savepoint equivalent_attempts`);
      // A nested loop can do one primary-key probe per locked ID even without
      // the target bound. Exercise the alternative plan that scanned the backlog.
      await tx.execute(sql`set local enable_nestloop = off`);
      const before = await counters();
      const actual = await attemptPublishChunk(tx, [...ids].reverse(), owner);
      const after = await counters();
      // Allow several heap visits per ID while rejecting a scan of the backlog.
      const reads = after.reads - before.reads;
      expect(reads).toBeGreaterThan(0);
      expect(reads).toBeLessThanOrEqual(8 * ids.length);
      expect(after.writes - before.writes).toBe(eligible.length);
      expect(actual.map((r) => r.id).sort()).toEqual(eligible.map((v) => v.id).sort());
      expect([...actual].sort((a, b) => a.id.localeCompare(b.id))).toEqual(
        expected.map((event) => ({
          ...state.find((r) => r.id === event.id),
          ...event,
        })),
      );
      for (const event of actual)
        expect(event).toMatchObject({
          attempts: 1,
          publishJobId: owner,
          publishClaimedAt: expect.any(Date),
        });
      expect(await chunkState()).toEqual(state);
      // Neither the original owner nor a different one can spend another first attempt.
      expect(await attemptPublishChunk(tx, ids, owner)).toEqual([]);
      expect(
        await attemptPublishChunk(
          tx,
          actual.map((r) => r.id),
          randomUUID(),
        ),
      ).toEqual([]);
      expect((await counters()).writes).toBe(after.writes);
      expect(await chunkState()).toEqual(state);
    });
    expect(await row(other, foreign.id)).toEqual(foreignBefore);
  });

  it('matches per-row result fields and dropped guards, retaining retryable stop timestamps', async () => {
    const ws = await seedDeliveryWorkspace(t);
    await t.db.tenant(ws, async (tx) => {
      const inserted = await insertPublicationFixtures(
        tx,
        Array.from({ length: 6 }, (_, i) => ({
          topic: 'member.merged',
          payload: {},
          attempts: 1,
          publishJobId: randomUUID(),
          publishClaimedAt: new Date(),
          publishStoppedAt: new Date(),
          unpublishedAt: new Date(),
          lastError: 'old',
          publishedAt: i % 3 === 2 ? new Date() : null,
        })),
      );
      const successful = inserted
        .slice(0, 3)
        .map(({ id }, i) => ({ id, at: new Date(1700000000000 + i) }));
      const failed = inserted.slice(3).map(({ id }, i) => ({
        id,
        error: 'x'.repeat(2001),
        ...(i === 1 ? { stoppedAt: new Date(1700000000000) } : {}),
      }));
      await tx.execute(sql`savepoint equivalent_results`);
      const expected = [];
      for (const r of successful) if (await markPublished(tx, r.id, r.at)) expected.push(r.id);
      for (const r of failed)
        if (await markFailed(tx, r.id, r.error, r.stoppedAt)) expected.push(r.id);
      const state = await tx
        .select()
        .from(schema.outboundEventRead)
        .orderBy(schema.outboundEventRead.id);
      await tx.execute(sql`rollback to savepoint equivalent_results`);
      const actual = [
        ...(await markPublishedChunk(tx, successful)),
        ...(await markFailedChunk(tx, failed)),
      ];
      expect(actual.map((r) => r.id).sort()).toEqual(expected.sort());
      expect(
        await tx.select().from(schema.outboundEventRead).orderBy(schema.outboundEventRead.id),
      ).toEqual(state);
    });
  });
});
