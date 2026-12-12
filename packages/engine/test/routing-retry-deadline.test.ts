import { randomUUID } from 'node:crypto';
import { MessageDeliveryError, type MessagePoster } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  claimDeliveryAttempt,
  createRoutingRule,
  deliver,
  evaluateActivity,
  redactMember,
} from '../src/index.js';
import { strandedDeliveries } from '../src/routing/recovery.js';
import { routingJobs } from '../src/routing-jobs.js';

describe.skipIf(databaseUrl() === null)('durable routing retry deadline', () => {
  let dbx: TestDatabase;
  let ws: string;
  let deliveryId: string;
  let destination: string;
  let clock: Date;
  const now = () => clock;
  beforeAll(async () => {
    dbx = await freshDatabase();
  }, 180_000);
  afterAll(async () => {
    await dbx?.close();
  });
  beforeEach(async () => {
    clock = new Date('2026-10-10T12:00:00Z');
    ws = await seedWorkspace(dbx.system);
    deliveryId = await dbx.db.tenant(ws, async (tx) => {
      const source = await seedConnection(tx, 'github');
      destination = await seedConnection(tx, 'slack');
      await tx
        .update(schema.connections)
        .set({ createdAt: new Date('2020-01-01') })
        .where(eq(schema.connections.id, source));
      const [member] = await tx.insert(schema.members).values({}).returning();
      if (!member) throw new Error('missing member');
      const [identity] = await tx
        .insert(schema.identities)
        .values({
          connectionId: source,
          sourceKind: 'github',
          externalId: 'actor',
          memberId: member.id,
        })
        .returning();
      if (!identity) throw new Error('missing identity');
      await tx
        .insert(schema.memberProfiles)
        .values({ memberId: member.id, attrs: { name: 'Ada' }, version: 1 });
      await createRoutingRule(tx, {
        name: 'race',
        source: 'github',
        destinationConnectionId: destination,
        destinationChannelId: 'CTEST',
        now: new Date('2020-01-01'),
        checkDestination: async () => ({
          connector: 'slack',
          scopes: ['chat:write'],
          hasChatWrite: true,
          hasImWrite: false,
          joinChannels: false,
        }),
      });
      const [activity] = await tx
        .insert(schema.activityEvents)
        .values({
          connectionId: source,
          identityId: identity.id,
          externalId: 'event',
          type: 'issue_opened',
          occurredAt: new Date('2026-10-10T11:00:00Z'),
          payload: { title: 'Issue' },
        })
        .returning();
      if (!activity) throw new Error('missing activity');
      const evaluated = await evaluateActivity(tx, activity.id);
      const created = evaluated.created[0];
      if (!created) throw new Error('missing delivery');
      await tx
        .update(schema.deliveries)
        .set({ createdAt: clock })
        .where(eq(schema.deliveries.id, created.deliveryId));
      return created.deliveryId;
    });
  });

  const snapshot = () =>
    dbx.db.tenant(ws, async (tx) => ({
      rows: await tx.select().from(schema.deliveries).where(eq(schema.deliveries.id, deliveryId)),
      events: await tx
        .select()
        .from(schema.outboundEvents)
        .where(eq(schema.outboundEvents.topic, 'routing.delivered')),
    }));

  it('keeps a capped card pending across the recovery sweep and stops retries after settlement', async () => {
    const payload = { workspaceId: ws, deliveryId, capDeferrals: 5 };
    const post = vi.fn(async () => ({ channelId: 'CTEST', ts: 'posted' }));
    const posterFor = vi.fn(async () => ({ poster: { post, update: async () => {} } }));
    const jobs = routingJobs({ posterFor, billingMode: 'polar' });
    const enqueue = vi.fn(async () => randomUUID());
    const ctx = {
      db: dbx.db,
      now,
      log: vi.fn(),
      enqueue,
      jobId: randomUUID(),
      jobName: 'route.deliver',
    };
    await dbx.superuser.query(
      'update workspace_settings set plan_included_events = 0, usage_cap_events = 0 where workspace_id = $1',
      [ws],
    );
    await dbx.db.tenant(ws, (tx) =>
      tx
        .update(schema.deliveries)
        .set({ updatedAt: clock })
        .where(eq(schema.deliveries.id, deliveryId)),
    );
    clock = new Date(clock.getTime() + 25 * 3_600_000);
    await jobs.deliver.run(payload, ctx);
    expect(enqueue).toHaveBeenCalledWith(
      jobs.deliver,
      { ...payload, capDeferrals: 6 },
      { startAfter: 900 },
    );
    expect(posterFor).not.toHaveBeenCalled();
    expect(await dbx.db.tenant(ws, (tx) => strandedDeliveries(tx, clock))).toEqual([]);
    expect((await snapshot()).rows[0]).toMatchObject({ status: 'pending', attempts: 0 });
    await dbx.superuser.query(
      'update workspace_settings set usage_cap_events = null where workspace_id = $1',
      [ws],
    );
    await jobs.deliver.run(payload, ctx);
    expect(post).toHaveBeenCalledOnce();
    expect((await snapshot()).rows[0]?.status).toBe('sent');
    await dbx.superuser.query(
      'update workspace_settings set usage_cap_events = 0 where workspace_id = $1',
      [ws],
    );
    enqueue.mockClear();
    await jobs.deliver.run(payload, ctx);
    await jobs.deliver.run({ ...payload, deliveryId: randomUUID() }, ctx);
    expect(enqueue).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledOnce();
  });

  it('does not let a duplicate delivery spend an attempt before Retry-After', async () => {
    const post = vi
      .fn()
      .mockRejectedValueOnce(new MessageDeliveryError('ratelimited', 'slow down', true, 7200))
      .mockResolvedValue({ channelId: 'CTEST', ts: 'sent' });
    const poster: MessagePoster = { post, update: async () => {} };
    const initial = clock.getTime();
    expect(
      await deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster, now }),
    ).toMatchObject({
      status: 'retry_after',
      seconds: 7200,
    });
    clock = new Date(initial + 60_000);
    expect(
      await deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster, now }),
    ).toMatchObject({
      status: 'retry_after',
      seconds: 7140,
      attempts: 1,
    });
    expect(post).toHaveBeenCalledTimes(1);
    expect(await dbx.db.tenant(ws, (tx) => claimDeliveryAttempt(tx, deliveryId, 1, clock))).toBe(
      false,
    );
    expect((await snapshot()).rows[0]?.attempts).toBe(1);
    clock = new Date(initial + 7200_000);
    expect(
      await deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster, now }),
    ).toMatchObject({
      status: 'sent',
      attempts: 2,
    });
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('does not recover a long vendor wait as a stranded delivery', async () => {
    const poster: MessagePoster = {
      update: async () => {},
      post: async () => {
        throw new MessageDeliveryError('ratelimited', 'slow down', true, 7200);
      },
    };
    const initial = clock.getTime();
    expect(
      await deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster, now }),
    ).toMatchObject({
      status: 'retry_after',
      seconds: 7200,
    });
    clock = new Date(initial + 76 * 60_000);
    expect(await dbx.db.tenant(ws, (tx) => strandedDeliveries(tx, clock))).toEqual([]);
    clock = new Date(initial + 121 * 60_000);
    expect(await dbx.db.tenant(ws, (tx) => strandedDeliveries(tx, clock))).toEqual([deliveryId]);
  });
  it('reschedules an early duplicate job for only the remaining wait', async () => {
    const post = vi
      .fn()
      .mockRejectedValueOnce(new MessageDeliveryError('ratelimited', 'slow down', true, 7200))
      .mockResolvedValue({ channelId: 'CTEST', ts: 'sent' });
    const jobs = routingJobs({
      posterFor: async () => ({ poster: { post, update: async () => {} } }),
    });
    const enqueue = vi.fn(async () => 'retry');
    const context = { db: dbx.db, now, log: vi.fn(), enqueue } as never;
    const payload = { workspaceId: ws, deliveryId };
    await jobs.deliver.run(payload, context);
    expect(enqueue).toHaveBeenLastCalledWith(jobs.deliver, payload, { startAfter: 7200 });
    clock = new Date(clock.getTime() + 60_000);
    await jobs.deliver.run(payload, context);
    expect(enqueue).toHaveBeenLastCalledWith(jobs.deliver, payload, { startAfter: 7140 });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it.each(['erasure', 'disabled rule'] as const)(
    'settles %s before the retry deadline without posting',
    async (reason) => {
      const post = vi
        .fn()
        .mockRejectedValue(new MessageDeliveryError('ratelimited', 'slow down', true, 7200));
      const poster: MessagePoster = { post, update: async () => {} };
      await deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster, now });
      if (reason === 'erasure') {
        const [identity] = await dbx.db.tenant(ws, (tx) => tx.select().from(schema.identities));
        if (!identity) throw new Error('missing identity');
        await redactMember(dbx.db, ws, {
          memberId: identity.memberId,
          reason: 'retry deadline regression',
        });
      } else {
        const delivery = (await snapshot()).rows[0];
        if (!delivery) throw new Error('missing delivery');
        await dbx.db.tenant(ws, (tx) =>
          tx
            .update(schema.routingRules)
            .set({ enabled: false })
            .where(eq(schema.routingRules.id, delivery.ruleId)),
        );
      }
      clock = new Date(clock.getTime() + 60_000);
      expect(
        await deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster, now }),
      ).toMatchObject({
        status: 'noop',
      });
      expect((await snapshot()).rows[0]).toMatchObject({ status: 'skipped', attempts: 1 });
      expect(post).toHaveBeenCalledTimes(1);
    },
  );
  it('recovers a lost final retry into exactly one terminal announcement', async () => {
    await dbx.db.tenant(ws, (tx) =>
      tx.update(schema.deliveries).set({ attempts: 5 }).where(eq(schema.deliveries.id, deliveryId)),
    );
    const post = vi
      .fn()
      .mockRejectedValue(new MessageDeliveryError('ratelimited', 'slow down', true, 7200));
    const poster: MessagePoster = { post, update: async () => {} };
    expect(
      await deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster, now }),
    ).toMatchObject({
      status: 'retry_after',
      attempts: 6,
    });
    clock = new Date(clock.getTime() + 121 * 60_000);
    expect(await dbx.db.tenant(ws, (tx) => strandedDeliveries(tx, clock))).toEqual([deliveryId]);
    await deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster, now });
    await deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster, now });
    const settled = await snapshot();
    expect(settled.rows[0]).toMatchObject({ status: 'failed', attempts: 6, nextAttemptAt: null });
    expect(settled.events).toHaveLength(1);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('does not reschedule an already failed delivery with a leftover deadline', async () => {
    await dbx.db.tenant(ws, (tx) =>
      tx
        .update(schema.deliveries)
        .set({ status: 'failed', attempts: 6, nextAttemptAt: new Date(clock.getTime() + 7200_000) })
        .where(eq(schema.deliveries.id, deliveryId)),
    );
    const post = vi.fn();
    expect(
      await deliver(dbx.db, ws, deliveryId, {
        connectionId: destination,
        poster: { post, update: async () => {} },
        now,
      }),
    ).toMatchObject({ status: 'noop' });
    expect(post).not.toHaveBeenCalled();
  });
});
