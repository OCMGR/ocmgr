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
  createRoutingRule,
  DELIVERY_LEASE_SECONDS,
  deliver,
  evaluateActivity,
  MAX_DELIVERY_ATTEMPTS,
} from '../src/index.js';
import { holdForReconnect } from '../src/routing/reconnect-hold.js';

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe.skipIf(databaseUrl() === null)('routing attempt ownership', () => {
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

  for (const replacement of ['active', 'retry', 'sent'] as const) {
    it.each(['success', 'skip', 'rate-limit', 'exception'] as const)(
      `ignores expired %s after a newer ${replacement} attempt`,
      async (outcome) => {
        const firstEntered = deferred();
        const firstRelease = deferred();
        const secondEntered = deferred();
        const secondRelease = deferred();
        let calls = 0;
        const poster: MessagePoster = {
          update: async () => {},
          post: async (post) => {
            if (++calls === 1) {
              firstEntered.resolve();
              await firstRelease.promise;
              if (outcome === 'skip')
                throw new MessageDeliveryError('missing_scope', 'missing scope', false);
              if (outcome === 'rate-limit')
                throw new MessageDeliveryError('ratelimited', 'rate limit', true, 15);
              if (outcome === 'exception') throw new Error('temporary outage');
              return { channelId: post.channelId, ts: 'old' };
            }
            secondEntered.resolve();
            await secondRelease.promise;
            if (replacement === 'retry')
              throw new MessageDeliveryError('ratelimited', 'rate limit', true, 90);
            return { channelId: post.channelId, ts: 'new' };
          },
        };
        const log = vi.fn();
        const first = deliver(dbx.db, ws, deliveryId, {
          connectionId: destination,
          poster,
          now,
          log,
        });
        await firstEntered.promise;
        clock = new Date(clock.getTime() + (DELIVERY_LEASE_SECONDS + 1) * 1000);
        const second = deliver(dbx.db, ws, deliveryId, {
          connectionId: destination,
          poster,
          now,
          log,
        });
        await secondEntered.promise;
        if (replacement !== 'active') {
          secondRelease.resolve();
          await second;
        }
        const before = await snapshot();
        firstRelease.resolve();
        const stale = await first;
        const after = await snapshot();
        secondRelease.resolve();
        const latest = await second;
        expect(after).toEqual(before);
        expect(stale.status).toBe('noop');
        expect(log).not.toHaveBeenCalled();
        if (replacement === 'active') {
          expect(latest.status).toBe('sent');
          expect((await snapshot()).rows[0]?.slackTs).toBe('new');
        }
      },
    );
  }

  it('preserves a reconnect hold that released the expired lease without spending another attempt', async () => {
    const entered = deferred();
    const release = deferred();
    const poster: MessagePoster = {
      update: async () => {},
      post: async () => {
        entered.resolve();
        await release.promise;
        return { channelId: 'CTEST', ts: 'old' };
      },
    };
    const active = deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster, now });
    await entered.promise;
    clock = new Date(clock.getTime() + (DELIVERY_LEASE_SECONDS + 1) * 1000);
    const held = await dbx.db.tenant(ws, async (tx) => {
      await tx
        .update(schema.connections)
        .set({ status: 'needs_reauth' })
        .where(eq(schema.connections.id, destination));
      return holdForReconnect(tx, deliveryId, destination, clock);
    });
    const before = await snapshot();
    release.resolve();
    const result = await active;
    expect(held).toBe(true);
    expect(before.rows[0]?.attempts).toBe(1);
    expect(before.rows[0]?.leasedUntil).toBeNull();
    expect(result.status).toBe('noop');
    expect(await snapshot()).toEqual(before);
  });

  it('does not fail an active final attempt when a duplicate arrives', async () => {
    await dbx.db.tenant(ws, (tx) =>
      tx
        .update(schema.deliveries)
        .set({ attempts: MAX_DELIVERY_ATTEMPTS - 1 })
        .where(eq(schema.deliveries.id, deliveryId)),
    );
    const entered = deferred();
    const release = deferred();
    const post = vi.fn(async () => {
      entered.resolve();
      await release.promise;
      return { channelId: 'CTEST', ts: 'final' };
    });
    const poster: MessagePoster = { post, update: async () => {} };
    const active = deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster, now });
    await entered.promise;
    const before = await snapshot();
    const duplicate = await deliver(dbx.db, ws, deliveryId, {
      connectionId: destination,
      poster,
      now,
    });
    const after = await snapshot();
    release.resolve();
    const result = await active;
    expect(after).toEqual(before);
    expect(duplicate.status).toBe('noop');
    expect(result.status).toBe('sent');
    expect(post).toHaveBeenCalledTimes(1);
    const final = await snapshot();
    expect(final.rows[0]?.slackTs).toBe('final');
    expect(final.events).toHaveLength(1);
  });
});
