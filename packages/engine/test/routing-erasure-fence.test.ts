import { randomBytes } from 'node:crypto';
import { genericConnector } from '@ocmgr/connector-generic';
import type { Connector, MessagePoster } from '@ocmgr/core';
import { createDb, heldGraphFence, lockWorkspace, schema } from '@ocmgr/db';
import { recordEvent } from '@ocmgr/events';
import { JobDeferredError } from '@ocmgr/jobs';
import { lockWorkspace as lockVault } from '@ocmgr/vault';
import { eq, sql } from 'drizzle-orm';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  databaseUrl,
  expectDbError,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { BACKGROUND_FENCE_MAX_DEFERRAL_MS } from '../src/background-fence.js';
import { createConnection, readCredentials, updateConnection } from '../src/connections.js';
import {
  createRoutingRule,
  deleteRoutingRule,
  deliver,
  evaluateActivity,
  getRoutingRule,
  RoutingDestinationNotTeamError,
  redactMember,
  updateRoutingRule,
} from '../src/index.js';
import { tagMember } from '../src/labels.js';
import { mergeMembers } from '../src/merge-members.js';
import { skipDelivery } from '../src/routing/delivery-state.js';
import { skipWaiting } from '../src/routing/reconnect-hold.js';
import { type RouteEvaluatePayload, routingJobs } from '../src/routing-jobs.js';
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

  const label = 'Ada [K.] %_';
  const generated = `GitHub activity → DM · ${label}`;
  async function colleague(connectionId = destination, externalId = 'U0ADA') {
    return t.db.tenant(ws, async (tx) => {
      const [staff] = await tx.insert(schema.members).values({}).returning();
      if (!staff) throw new Error('missing colleague');
      await tx.insert(schema.identities).values({
        connectionId,
        sourceKind: 'slack',
        externalId,
        memberId: staff.id,
      });
      await tagMember(tx, { memberId: staff.id, tag: 'team' });
      return {
        erase: () => redactMember(t.db, ws, { memberId: staff.id, reason: 'erasure request' }),
        input: {
          source: 'github' as const,
          name: 'Watch',
          enabled: false,
          destinationConnectionId: connectionId,
          destinationUserId: externalId,
          destinationUserName: label,
        },
      };
    });
  }

  it('replaces the literal picker suffix in a generated DM title only', async () => {
    const { input, erase } = await colleague();
    const typed = [
      `Watch ${label}`,
      `${generated} on weekdays`,
      'GitHub activity → DM · Ada [K.] xy',
    ];
    const rules = await t.db.tenant(ws, async (tx) => {
      const saved = [];
      for (const name of [generated, ...typed])
        saved.push(await createRoutingRule(tx, { ...input, name }));
      return saved;
    });
    await erase();
    const names = await t.db.tenant(ws, async (tx) => {
      const result = [];
      for (const rule of rules) {
        const saved = await getRoutingRule(tx, rule.id);
        expect(saved.destination).not.toHaveProperty('userName');
        result.push(saved.name);
      }
      return result;
    });
    expect(names).toEqual(['GitHub activity → DM · Saved colleague', ...typed]);
  });

  it.each([
    [{ destinationChannelId: 'CSUPPORT' }, 'GitHub activity'],
    [
      { destinationChannelId: 'CSUPPORT', destinationChannelName: 'support' },
      'GitHub activity → #support',
    ],
  ] as const)('drops the old DM label before erasure on a move to %j', async (move, expected) => {
    const { input, erase } = await colleague();
    const moved = await t.db.tenant(ws, async (tx) => {
      const { id } = await createRoutingRule(tx, { ...input, name: generated });
      return updateRoutingRule(tx, { rule: id, ...move });
    });
    expect(moved.name).toBe(expected);
    await erase();
    const saved = await t.db.tenant(ws, (tx) => getRoutingRule(tx, moved.id));
    expect(saved.name).toBe(expected);
  });

  it('keeps a relabelled DM title erasable', async () => {
    const { input, erase } = await colleague();
    const updated = await t.db.tenant(ws, async (tx) => {
      const { id } = await createRoutingRule(tx, { ...input, name: generated });
      return updateRoutingRule(tx, { rule: id, destinationUserName: 'Ada K.' });
    });
    expect(updated.name).toBe('GitHub activity → DM · Ada K.');
    await erase();
    const saved = await t.db.tenant(ws, (tx) => getRoutingRule(tx, updated.id));
    expect(saved.name).toBe('GitHub activity → DM · Saved colleague');
    expect(saved.destination).not.toHaveProperty('userName');
  });

  it('uses the picker fallback when moving to a colleague without a label', async () => {
    const { input } = await colleague();
    await colleague(destination, 'U0OTHER');
    await t.db.tenant(ws, async (tx) => {
      const { id } = await createRoutingRule(tx, { ...input, name: generated });
      const moved = await updateRoutingRule(tx, { rule: id, destinationUserId: 'U0OTHER' });
      expect(moved.name).toBe('GitHub activity → DM · Saved colleague');
    });
  });

  it('preserves a typed title and honours an explicit rename when the label changes', async () => {
    const { input } = await colleague();
    const typed = `${generated} on weekdays`;
    await t.db.tenant(ws, async (tx) => {
      const custom = await createRoutingRule(tx, { ...input, name: typed });
      const updated = await updateRoutingRule(tx, {
        rule: custom.id,
        destinationUserName: 'Ada K.',
      });
      expect(updated.name).toBe(typed);
      const { id } = await createRoutingRule(tx, { ...input, name: generated });
      const renamed = await updateRoutingRule(tx, {
        rule: id,
        destinationUserName: 'Ada K.',
        name: 'Issues on call',
      });
      expect(renamed.name).toBe('Issues on call');
    });
  });

  it('never writes the recipient of a generated title to the audit trail', async () => {
    const { input } = await colleague();
    const name = `GitHub activity → DM · ${label}`;
    await t.db.tenant(ws, async (tx) => {
      const { id } = await createRoutingRule(tx, { ...input, name });
      await updateRoutingRule(tx, { rule: id, name: `Issues → DM · ${label}` });
      await deleteRoutingRule(tx, { rule: id });
      const audits = await tx.execute<{ action: string; name: string }>(sql`
        select action, subjects->>'name' as name from audit_events
        where subjects->>'ruleId' = ${id} order by action`);
      expect(audits.rows).toEqual([
        { action: 'routing_rule.created', name: 'GitHub activity → DM' },
        { action: 'routing_rule.deleted', name: 'Issues → DM' },
        { action: 'routing_rule.updated', name: 'Issues → DM' },
      ]);
    });
  });

  it('rechecks a DM recipient when erasure commits during the provider call', async () => {
    const { input, erase } = await colleague();
    const creating = t.db.tenant(ws, (tx) =>
      createRoutingRule(tx, {
        ...input,
        enabled: true,
        checkDestination: async () => {
          expect(await heldGraphFence(tx)).toBeUndefined();
          await erase();
          return {
            connector: 'slack',
            scopes: ['chat:write', 'im:write'],
            hasChatWrite: true,
            hasImWrite: true,
            joinChannels: false,
          };
        },
      }),
    );
    await expect(creating).rejects.toBeInstanceOf(RoutingDestinationNotTeamError);
  });

  it('still edits a rule without restoring its erased recipient label', async () => {
    const { input, erase } = await colleague();
    const rule = await t.db.tenant(ws, (tx) => createRoutingRule(tx, { ...input, enabled: true }));
    await erase();
    const relabelled = await t.db.tenant(ws, (tx) =>
      updateRoutingRule(tx, { rule: rule.id, destinationUserName: label }),
    );
    expect(relabelled.destination).not.toHaveProperty('userName');
    const edited = await t.db.tenant(ws, (tx) =>
      updateRoutingRule(tx, {
        rule: rule.id,
        name: 'Paused',
        enabled: false,
        destinationUserName: label,
      }),
    );
    expect(edited).toMatchObject({
      name: 'Paused',
      enabled: false,
      destination: { userId: input.destinationUserId },
    });
    expect(edited.destination).not.toHaveProperty('userName');
  });

  it('repairs a closed duplicate on repeat erasure without widening the account scope', async () => {
    const { erase } = await colleague();
    const second = await t.db.tenant(ws, (tx) => seedConnection(tx, 'slack'));
    const twin = await colleague(second);
    const other = await colleague(second, 'U0OTHER');
    const [rule, unrelated, differentSource] = await t.db.tenant(ws, async (tx) => {
      const copy = await createRoutingRule(tx, twin.input);
      const neighbour = await createRoutingRule(tx, other.input);
      await seedIdentity(tx, sourceId, { externalId: twin.input.destinationUserId });
      const [different] = await tx
        .insert(schema.routingRules)
        .values({
          name: 'Another source',
          sourceKind: 'github',
          destinationKind: 'user',
          destinationConnectionId: sourceId,
          destinationUserId: twin.input.destinationUserId,
          destinationUserName: label,
        })
        .returning();
      if (!different) throw new Error('missing rule');
      return [copy.id, neighbour.id, different.id] as const;
    });
    expect((await erase()).tombstoned).toHaveLength(1);
    // An older version left the label in place.
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.routingRules)
        .set({ destinationUserName: label })
        .where(eq(schema.routingRules.id, rule)),
    );
    expect((await erase()).twins).toEqual([]);
    await t.db.tenant(ws, async (tx) => {
      expect((await getRoutingRule(tx, rule)).destination).not.toHaveProperty('userName');
      for (const id of [unrelated, differentSource])
        expect((await getRoutingRule(tx, id)).destination).toHaveProperty('userName', label);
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

  async function question() {
    return t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`insert into outcome_plans(name,definition,state,request_key,since)
        select 'Answer',jsonb_build_object('start','question','rule',id,'goal','team_reply','hours',24,'audience','[]'::jsonb),
          'active','answer','2020-01-01' from routing_rules`);
      const { rows } = await tx.execute<{ id: string }>(sql`insert into activity_events
          (connection_id,identity_id,external_id,type,occurred_at)
        select connection_id,identity_id,'question','issue_opened',now() from activity_events returning id`);
      return rows[0]?.id as string;
    });
  }

  it.each(['erasure', 'merge into the team'])(
    'drops a match after %s before the fence',
    async (change) => {
      const activityId = await question();
      let changed = false;
      const db = createDb(
        pausedPool(t.pool, async (text) => {
          if (changed || !text.includes('public.lock_workspace(')) return;
          changed = true;
          if (change === 'erasure') {
            await redactMember(t.db, ws, { memberId, reason: 'question race' });
          } else {
            await t.db.tenant(ws, async (tx) => {
              const team = await seedIdentity(tx, sourceId, { activity: 5 });
              await tagMember(tx, { memberId: team.memberId, tag: 'team' });
              const merged = await mergeMembers(tx, { memberId, otherMemberId: team.memberId });
              expect(merged.memberId).toBe(team.memberId);
            });
          }
        }),
      );
      const result = await db.tenant(ws, (tx) => evaluateActivity(tx, activityId));
      expect(changed).toBe(true);
      expect(result.matched).toEqual([]);
      await t.db.tenant(ws, async (tx) => {
        expect(
          (await tx.execute(sql`select id from deliveries where activity_id=${activityId}`)).rows,
        ).toEqual([]);
        expect((await tx.execute(sql`select id from outcome_cases`)).rows).toEqual([]);
      });
    },
  );

  it.each(['toneWritten', 'activityTagged'] as const)(
    'defers a busy %s evaluation with the same key until the deadline',
    async (flag) => {
      const activityId = await question();
      await t.db.tenant(ws, async (tx) => {
        await tx.execute(sql`insert into activity_tone(activity_event_id,label,probability,confidence,provider,model,requested_model,text_hash)
        values(${activityId},'negative',1,1,'fake','fixture','fixture','fixture')`);
        await tx.execute(sql`insert into tags(name) values('fixture')`);
        await tx.execute(
          sql`insert into activity_tags(activity_event_id,tag_id) select ${activityId},id from tags`,
        );
        await tx.execute(
          sql`update routing_rules set filter=jsonb_build_object('tone',array['negative'],'activity_tags',array(select id from tags))`,
        );
      });
      const { evaluate } = routingJobs({ posterFor: async () => ({ poster }) });
      const payload = { workspaceId: ws, activityId, [flag]: true };
      const enqueue = vi.fn();
      const start = Date.now();
      let elapsed = 0;
      const ctx = { enqueue, log: vi.fn(), now: () => new Date(start + elapsed) } as never;
      const retry = { ...payload, deferredSince: new Date(start).toISOString() };
      const run = (data: RouteEvaluatePayload) =>
        t.db.tenant(ws, async (tx) => {
          await tx.execute(sql`set local lock_timeout='200ms'`);
          await evaluate.run(tx, data, ctx);
          return heldGraphFence(tx);
        });
      await t.db.tenant(ws, async (holder) => {
        await lockWorkspace(holder);
        for (const data of [payload, retry]) {
          enqueue.mockClear();
          const error = await run(data).catch((error) => error);
          expect(error).toBeInstanceOf(JobDeferredError);
          expect(enqueue).not.toHaveBeenCalled();
          await error.requeue();
          expect(enqueue).toHaveBeenCalledExactlyOnceWith(evaluate, retry, {
            startAfter: expect.any(Number),
          });
          expect(enqueue.mock.calls[0]?.[2].startAfter).toBeGreaterThanOrEqual(2);
          expect(enqueue.mock.calls[0]?.[2].startAfter).toBeLessThanOrEqual(5);
          expect(evaluate.sendOptions?.(data)?.singletonKey).toBe(
            `${flag === 'toneWritten' ? 'tone' : 'tag'}:${activityId}`,
          );
          elapsed = BACKGROUND_FENCE_MAX_DEFERRAL_MS - 1;
        }
        elapsed = BACKGROUND_FENCE_MAX_DEFERRAL_MS;
        await expectDbError(run(evaluate.schema.parse(retry)), /lock timeout/);
        expect((await holder.execute(sql`select id from outcome_cases`)).rows).toEqual([]);
      });
      expect(await run(retry)).toBe('shared');
      expect(
        (await t.db.tenant(ws, (tx) => tx.execute(sql`select id from outcome_cases`))).rows,
      ).toHaveLength(1);
    },
  );

  it('never enrols somebody erased while their question is being routed', async () => {
    const activityId = await question();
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
      tx.execute(sql`select state,member_id,activity_id from outcome_cases`),
    );
    expect(rows).toEqual([{ state: 'erased', member_id: null, activity_id: null }]);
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
