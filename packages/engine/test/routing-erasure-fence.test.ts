import { randomBytes } from 'node:crypto';
import { genericConnector } from '@ocmgr/connector-generic';
import type { Connector, MessagePoster } from '@ocmgr/core';
import { createDb, lockWorkspace, schema } from '@ocmgr/db';
import { recordEvent } from '@ocmgr/events';
import { lockWorkspace as lockVault } from '@ocmgr/vault';
import { eq, sql } from 'drizzle-orm';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createConnection, readCredentials, updateConnection } from '../src/connections.js';
import { createRoutingRule, deliver, evaluateActivity, redactMember } from '../src/index.js';
import { mergeMembers } from '../src/merge-members.js';
import { skipDelivery } from '../src/routing/delivery-state.js';
import { skipWaiting } from '../src/routing/reconnect-hold.js';
import { createSegment } from '../src/segments.js';

function gate<T = void>() {
  let release!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

/** Pause one actual SQL write, with the production transaction and roles intact. */
function pausedPool(pool: pg.Pool, pause: (text: string, pid: number) => Promise<void>): pg.Pool {
  const bind = <T extends object>(target: T): T =>
    new Proxy(target, {
      get(t, prop, receiver) {
        const value = Reflect.get(t, prop, receiver);
        if (prop === 'query' && typeof value === 'function')
          return async (...args: unknown[]) => {
            const config = args[0] as string | { text?: string };
            const text = typeof config === 'string' ? config : (config?.text ?? '');
            await pause(text, (t as unknown as { processID: number }).processID);
            return value.apply(t, args);
          };
        if (prop === 'connect' && typeof value === 'function')
          return async () => bind(await value.call(t));
        return typeof value === 'function' ? value.bind(t) : value;
      },
    });
  return bind(pool);
}

describe.skipIf(databaseUrl() === null)('routing erasure fence', () => {
  let t: TestDatabase;
  let oldKey: string | undefined;
  let ws: string;
  let memberId: string;
  let deliveryId: string;
  let sourceId: string;
  let destination: string;
  beforeAll(async () => {
    oldKey = process.env.OCMGR_MASTER_KEYS;
    process.env.OCMGR_MASTER_KEYS = `test:${randomBytes(32).toString('base64')}`;
    t = await freshDatabase();
  }, 180_000);
  afterAll(async () => {
    if (oldKey === undefined) delete process.env.OCMGR_MASTER_KEYS;
    else process.env.OCMGR_MASTER_KEYS = oldKey;
    await t?.close();
  });
  beforeEach(async () => {
    ws = await seedWorkspace(t.system);
    deliveryId = await t.db.tenant(ws, async (tx) => {
      const source = await seedConnection(tx, 'github');
      sourceId = source;
      destination = await seedConnection(tx, 'slack');
      await tx
        .update(schema.connections)
        .set({ createdAt: new Date('2020-01-01') })
        .where(eq(schema.connections.id, source));
      const [member] = await tx.insert(schema.members).values({}).returning();
      if (!member) throw new Error('missing member');
      memberId = member.id;
      const [identity] = await tx
        .insert(schema.identities)
        .values({
          connectionId: source,
          sourceKind: 'github',
          externalId: 'actor',
          memberId,
        })
        .returning();
      if (!identity) throw new Error('missing identity');
      await tx
        .insert(schema.memberProfiles)
        .values({ memberId, attrs: { name: 'Ada' }, version: 1 });
      await createRoutingRule(tx, {
        name: 'erasure race',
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
          occurredAt: new Date(),
          payload: { title: 'Ada’s issue' },
        })
        .returning();
      if (!activity) throw new Error('missing activity');
      const [created] = (await evaluateActivity(tx, activity.id)).created;
      if (!created) throw new Error('missing delivery');
      return created.deliveryId;
    });
  });

  async function blockedBy(pid: number) {
    const result = await t.superuser.query<{ blocked: boolean }>(
      'select exists(select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))) as blocked',
      [pid],
    );
    return result.rows[0]?.blocked === true;
  }
  const poster: MessagePoster = {
    post: async () => ({ channelId: 'CTEST', ts: 'posted' }),
    update: async () => {},
  };

  it.each(['claim', 'announcement', 'skip', 'held skip'] as const)(
    'orders erasure against the %s before committing a stale decision',
    async (phase) => {
      const reached = gate<number>();
      const release = gate();
      let paused = false;
      const db = createDb(
        pausedPool(t.pool, async (text, pid) => {
          const matches =
            phase === 'claim'
              ? text.startsWith('update "deliveries"') && text.includes('"attempts" =')
              : /^insert into "?outbound_events"?\s/.test(text);
          if (paused || !matches) return;
          paused = true;
          reached.release(pid);
          await release.promise;
        }),
      );
      const delivery =
        phase === 'skip'
          ? db.tenant(ws, (tx) => skipDelivery(tx, deliveryId, 'disabled'))
          : phase === 'held skip'
            ? db.tenant(ws, (tx) =>
                skipWaiting(tx, eq(schema.deliveries.id, deliveryId), 'disabled', new Date()),
              )
            : deliver(db, ws, deliveryId, { connectionId: destination, poster });
      const pid = await reached.promise;
      let erased = false;
      const erasure = redactMember(t.db, ws, {
        memberId,
        reason: 'routing barrier regression',
      }).then(() => {
        erased = true;
      });
      let erasedBeforeWrite = false;
      try {
        await expect
          .poll(async () => erased || (await blockedBy(pid)), { timeout: 15_000 })
          .toBe(true);
        erasedBeforeWrite = erased;
      } finally {
        release.release();
        await Promise.all([delivery, erasure]);
      }
      const events = await t.db.tenant(ws, (tx) =>
        tx
          .select()
          .from(schema.outboundEvents)
          .where(eq(schema.outboundEvents.topic, 'routing.delivered')),
      );
      if (phase === 'claim') expect(erasedBeforeWrite).toBe(false);
      // Either erasure suppresses the announcement, or it removes the already
      // committed announcement. A fresh personal event after erasure is never valid.
      expect(events.filter((event) => event.redactedAt === null)).toEqual([]);
      expect(events.every((event) => event.payload.channel_id === undefined)).toBe(true);
    },
  );

  it('never enrols somebody erased while their question is being routed', async () => {
    const activityId = await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`insert into outcome_plans(name,definition,state,request_key,since)
        select 'Answer',jsonb_build_object('start','question','rule',id,'goal','team_reply','hours',24,'audience','[]'::jsonb),
          'active','answer','2020-01-01' from routing_rules`);
      const { rows } = await tx.execute<{ id: string }>(sql`insert into activity_events
          (connection_id,identity_id,external_id,type,occurred_at)
        select connection_id,identity_id,'question','issue_opened',now() from activity_events returning id`);
      return rows[0]?.id as string;
    });
    const reached = gate<number>();
    const release = gate();
    let paused = false;
    const db = createDb(
      pausedPool(t.pool, async (text, pid) => {
        if (paused || !text.startsWith('insert into "deliveries"')) return;
        paused = true;
        reached.release(pid);
        await release.promise;
      }),
    );
    const evaluation = db.tenant(ws, (tx) => evaluateActivity(tx, activityId));
    const pid = await reached.promise;
    let erased = false;
    const erasure = redactMember(t.db, ws, { memberId, reason: 'question race' }).then(() => {
      erased = true;
    });
    try {
      await expect
        .poll(async () => erased || (await blockedBy(pid)), { timeout: 15_000 })
        .toBe(true);
    } finally {
      release.release();
      await Promise.all([evaluation, erasure]);
    }
    const { rows } = await t.db.tenant(ws, (tx) =>
      tx.execute(sql`select member_id,activity_id from outcome_cases`),
    );
    expect(rows.filter((row) => row.member_id !== null || row.activity_id !== null)).toEqual([]);
  });

  it.each([false, true])(
    'settles a segment card across merge, erased survivor: %s',
    async (erase) => {
      const survivor = await t.db.tenant(ws, async (tx) => {
        const survivor = await seedIdentity(tx, sourceId, { activity: 3 });
        const segment = await createSegment(tx, { name: 'Champions' });
        const event = await recordEvent(tx, {
          topic: 'segment.member_entered',
          data: {
            member_id: memberId,
            segment_id: segment.id,
            segment_name: segment.name,
            kind: 'explicit',
          },
        });
        await tx
          .update(schema.deliveries)
          .set({
            activityId: null,
            eventId: event.id,
            memberId,
            segmentId: segment.id,
            transition: 'entered',
          })
          .where(eq(schema.deliveries.id, deliveryId));
        return survivor.memberId;
      });
      const reached = gate(),
        release = gate();
      const delivery = deliver(t.db, ws, deliveryId, {
        connectionId: destination,
        poster: {
          post: async () => {
            reached.release();
            await release.promise;
            return { channelId: 'CTEST', ts: 'posted' };
          },
          update: async () => {},
        },
      });
      await reached.promise;
      try {
        const merged = await t.db.tenant(ws, (tx) =>
          mergeMembers(tx, {
            memberId,
            otherMemberId: survivor,
            reason: 'Same person',
          }),
        );
        expect(merged.memberId).toBe(survivor);
        if (erase)
          await redactMember(t.db, ws, {
            memberId: survivor,
            reason: 'Erase survivor during delivery',
          });
      } finally {
        release.release();
      }
      expect(await delivery).toMatchObject({ status: 'sent', slackTs: 'posted' });
      const events = await t.db.tenant(ws, (tx) =>
        tx
          .select()
          .from(schema.outboundEvents)
          .where(eq(schema.outboundEvents.topic, 'routing.delivered')),
      );
      expect(events).toHaveLength(erase ? 0 : 1);
    },
  );

  it('waits for the graph before locking a connection during activation', async () => {
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.connections)
        .set({ status: 'paused' })
        .where(eq(schema.connections.id, sourceId)),
    );
    const reached = gate<number>(),
      probe = gate();
    const graphOwner = t.db.tenant(ws, async (tx) => {
      await lockWorkspace(tx);
      const pid = (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows[0]
        ?.pid;
      if (pid === undefined) throw new Error('missing pid');
      reached.release(pid);
      await probe.promise;
      // An activation that already locked this row would invert graph -> row.
      await tx.execute(
        sql`select id from connections where id = ${sourceId}::uuid for update nowait`,
      );
    });
    const pid = await reached.promise;
    const activation = t.db.tenant(ws, (tx) =>
      updateConnection(tx, {
        connectionId: sourceId,
        config: {},
        status: 'active',
        connectorFor: () =>
          ({
            name: 'github',
            source: 'github',
            configSchema: z.object({}),
            setup: { inputs: [] },
          }) as unknown as Connector,
      }),
    );
    try {
      await expect.poll(() => blockedBy(pid), { timeout: 15_000 }).toBe(true);
    } finally {
      probe.release();
      await Promise.all([graphOwner, activation]);
    }
  });

  it('creates a Manual connection with credentials without inverting vault and graph locks', async () => {
    const reached = gate<number>(),
      probe = gate();
    const vaultOwner = t.db.tenant(ws, async (tx) => {
      await lockVault(tx);
      const pid = (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows[0]
        ?.pid;
      if (pid === undefined) throw new Error('missing pid');
      reached.release(pid);
      await probe.promise;
      // A creator holding graph while waiting for our vault would deadlock.
      await tx.execute(sql`set local lock_timeout = '500ms'`);
      await lockWorkspace(tx);
    });
    const pid = await reached.promise;
    const creation = t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'generic',
          name: 'Manual',
          config: { manual: true },
          credentials: { secret: 'test-manual-credential' },
        },
        genericConnector,
      ),
    );
    let outcomes: Awaited<ReturnType<typeof Promise.allSettled>> = [];
    try {
      await expect.poll(() => blockedBy(pid), { timeout: 15_000 }).toBe(true);
    } finally {
      probe.release();
      outcomes = await Promise.allSettled([vaultOwner, creation]);
    }
    for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason;
    const created = await creation;
    expect(await t.db.tenant(ws, (tx) => readCredentials(tx, created.id))).toEqual({
      secret: 'test-manual-credential',
    });
  });
});
