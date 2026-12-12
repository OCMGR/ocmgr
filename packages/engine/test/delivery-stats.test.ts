import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { HELD_UNTIL_ACTIVE } from '../src/connection-status.js';
import { deliveryStats } from '../src/delivery-stats.js';
import { listDeliveries } from '../src/routing/queries.js';
import { recordRoutingScopeLoss, scopeLosses } from '../src/routing/readiness.js';
import { listRoutingRules } from '../src/routing/rules.js';
import { ROUTING_RECONNECT_ERROR } from '../src/routing/shared.js';
import { listSinks } from '../src/sinks/configuration.js';

describe.skipIf(databaseUrl() === null)('B12 delivery stats and readiness', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('counts rolling deliveries, keeps all-time last success, follows merges and isolates tenants', async () => {
    const ws = await seedWorkspace(t.system);
    const other = await seedWorkspace(t.system);
    const now = new Date();
    const old = new Date(now.getTime() - 20 * 86_400_000);
    const recent = new Date(now.getTime() - 60_000);
    const ids = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx, 'slack');
      await tx
        .update(schema.connections)
        .set({
          lastVerifyAt: now,
          lastVerifyDetail: {
            ok: true,
            details: { chatWrite: true, imWrite: false, scopes: ['users:read'] },
          },
        })
        .where(eq(schema.connections.id, connection));
      const member = await seedIdentity(tx, connection);
      const [ancestor] = await tx
        .insert(schema.members)
        .values({ status: 'tombstone', mergedInto: member.memberId })
        .returning();
      const [segment] = await tx.insert(schema.segments).values({ name: 'Members' }).returning();
      if (!ancestor || !segment) throw new Error('Missing seed rows');
      const rules = await tx
        .insert(schema.routingRules)
        .values([
          {
            name: 'Channel',
            sourceKind: 'slack',
            filter: { member: ancestor.id },
            destinationConnectionId: connection,
            destinationChannelId: 'C1',
            destinationChannelName: 'wins',
            enabled: true,
          },
          {
            name: 'DM',
            sourceKind: 'slack',
            destinationConnectionId: connection,
            destinationKind: 'user',
            destinationUserId: 'U123',
            destinationUserName: 'Sam',
            enabled: true,
          },
          {
            name: 'Draft',
            sourceKind: 'slack',
            destinationConnectionId: connection,
            destinationChannelId: 'C2',
            enabled: false,
          },
        ])
        .returning();
      if (!rules[0] || !rules[1]) throw new Error('Missing rules');
      const rule = rules[0].id;
      for (const [status, error, at] of [
        ['sent', null, old],
        ['failed', 'timeout: safe summary', recent],
        ['failed', 'timeout: a different historical summary', recent],
        ['failed', 'Someone wrote arbitrary historical text', recent],
        ['skipped', 'not_in_channel: safe summary', recent],
        ['pending', ROUTING_RECONNECT_ERROR, recent],
        ['pending', null, recent],
      ] as const)
        await tx.insert(schema.deliveries).values({
          ruleId: rule,
          destinationConnectionId: connection,
          postedConnectionId: status === 'sent' ? connection : null,
          channelId: 'C1',
          eventId: randomUUID(),
          memberId: member.memberId,
          segmentId: segment.id,
          transition: 'entered',
          status,
          error,
          createdAt: at,
          postedAt: status === 'sent' ? at : null,
        });
      await tx.insert(schema.deliveries).values({
        ruleId: rules[1].id,
        destinationConnectionId: connection,
        postedConnectionId: connection,
        eventId: randomUUID(),
        memberId: member.memberId,
        segmentId: segment.id,
        transition: 'entered',
        destinationUserId: 'U123',
        status: 'sent',
        postedAt: recent,
      });
      return { rule, connection, member: member.memberId, ancestor: ancestor.id };
    });
    await t.db.tenant(ws, async (tx) => {
      const result = await listRoutingRules(tx, { memberId: ids.member, windowDays: 7 });
      expect(result.total).toBe(1);
      const rule = result.rules[0];
      if (!rule) throw new Error('Missing rule');
      expect(rule.state).toBe('active');
      expect(rule.deliveryStats).toMatchObject({
        windowDays: 7,
        lastDeliveredAt: old.toISOString(),
        counts: { delivered: 0, failed: 3, skipped: 1, held: 1 },
        byReason: [
          { status: 'failed', reason: 'timeout', count: 2 },
          { status: 'failed', reason: 'unknown', count: 1 },
          { status: 'skipped', reason: 'not_in_channel', count: 1 },
        ],
      });
      expect(rule.deliveryStats.days).toHaveLength(7);
      expect(rule.deliveryStats.days.reduce((n, d) => n + d.failed, 0)).toBe(3);
      expect(rule.deliveries).toEqual({ sent: 1, failed: 3, skipped: 1, pending: 2 });
      expect((await listRoutingRules(tx, { memberId: ids.ancestor })).total).toBe(1);
      expect(result.readiness).toEqual([
        {
          connectionId: ids.connection,
          name: expect.any(String),
          canPost: true,
          canDm: false,
          canReadMembers: true,
          checkedAt: now.toISOString(),
          auth: 'token',
          ruleCount: 3,
        },
      ]);
      const all = await listRoutingRules(tx);
      expect(all.rules.find((r) => r.name === 'DM')).toMatchObject({
        state: 'paused',
        stateReason: 'missing_scope',
      });
      expect(all.rules.find((r) => r.name === 'Draft')).toMatchObject({ state: 'draft' });
      const labels = (
        await listDeliveries(tx, { memberId: ids.member, status: 'sent' })
      ).deliveries.map((d) => d.destinationName);
      expect(labels.sort()).toEqual(['#wins', 'Sam']);
      await recordRoutingScopeLoss(tx, ids.connection, 'chatWrite', now);
      await recordRoutingScopeLoss(tx, ids.connection, 'chatWrite', new Date(now.getTime() + 1000));
      expect((await listRoutingRules(tx)).readiness[0]).toMatchObject({
        canPost: false,
        lostAt: { chatWrite: now.toISOString() },
      });
    });
    await t.db.tenant(other, async (tx) => {
      expect((await listRoutingRules(tx)).readiness).toEqual([]);
      expect(
        (await deliveryStats(tx, 'rule', [ids.rule])).get(ids.rule)?.lastDeliveredAt,
      ).toBeNull();
      expect((await deliveryStats(tx, 'rule', [ids.rule])).get(ids.rule)?.counts).toEqual({
        delivered: 0,
        failed: 0,
        skipped: 0,
        held: 0,
      });
    });
  });
  it('reports sink stats, including held and empty histories, without reading sent fields', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx, 'slack');
      const member = await seedIdentity(tx, connection);
      const [sink] = await tx
        .insert(schema.sinks)
        .values({
          name: 'CRM',
          kind: 'crm',
          mapping: 'hubspot',
          mappingVersion: 1,
          connectionId: connection,
          topics: ['member.updated'],
        })
        .returning();
      if (!sink) throw new Error('Missing sink');
      for (const status of ['sent', 'failed', 'skipped', 'pending'] as const)
        await tx.insert(schema.sinkDeliveries).values({
          sinkId: sink.id,
          eventId: randomUUID(),
          memberId: member.memberId,
          status,
          lastError: status === 'failed' ? 'timeout' : null,
          sentAt: status === 'sent' ? new Date() : null,
          nextAttemptAt: status === 'pending' ? HELD_UNTIL_ACTIVE : null,
        });
      const list = await listSinks(tx, { windowDays: 1 });
      expect(list.sinks[0]?.deliveryStats.counts).toEqual({
        delivered: 1,
        failed: 1,
        skipped: 1,
        held: 1,
      });
      expect(list.sinks[0]?.deliveryStats.days).toHaveLength(1);
      expect(
        (await deliveryStats(tx, 'sink', [randomUUID()], 90)).values().next().value?.days,
      ).toHaveLength(90);
    });
  });
  it('only marks scopes once known held, preserves repeated loss and clears restored scopes', () => {
    const at = new Date('2026-10-20T12:00:00Z');
    const held = { details: { chatWrite: true, imWrite: true } };
    const missing = { details: { chatWrite: false, imWrite: false } };
    expect(scopeLosses(null, missing, null, at)).toEqual({});
    const losses = scopeLosses(held, missing, null, at);
    expect(losses).toEqual({ chatWrite: at.toISOString(), imWrite: at.toISOString() });
    expect(scopeLosses(missing, missing, losses, new Date())).toEqual(losses);
    expect(scopeLosses(missing, { details: {} }, losses, at)).toEqual(losses);
    expect(scopeLosses(missing, held, losses, at)).toEqual({});
  });
});
