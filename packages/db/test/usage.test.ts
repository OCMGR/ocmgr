import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { schema } from '../src/index.js';
import { countUsageDay, createUsageWriter, USAGE_RECEIPT_RETENTION_DAYS } from '../src/usage.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from './harness.js';

describe.skipIf(databaseUrl() === null)('derived usage meter', () => {
  let t: TestDatabase;
  let ws: string;
  let other: string;
  let delivery: string;
  const day = '2026-09-16';
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    other = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const identity = await seedIdentity(tx, connectionId);
      const first = await seedIngestRun(tx, connectionId);
      const second = await seedIngestRun(tx, connectionId);
      await tx
        .update(schema.ingestRuns)
        .set({ status: 'succeeded', completedIngest: true, finishedAt: new Date(`${day}T10:00Z`) })
        .where(eq(schema.ingestRuns.id, first));
      for (const [ingestRunId, time] of [
        [first, '09:00'],
        [second, '11:00'],
      ] as const) {
        const value = {
          connectionId,
          identityId: identity.id,
          ingestRunId,
          externalId: time,
          type: 'message',
          occurredAt: new Date('2020-01-01'),
          createdAt: new Date(`${day}T${time}Z`),
        };
        await tx.insert(schema.activityEvents).values(value).onConflictDoNothing();
        await tx.insert(schema.activityEvents).values(value).onConflictDoNothing();
        await tx.insert(schema.observations).values({
          identityId: identity.id,
          ingestRunId,
          field: 'name',
          value: time,
          observedAt: new Date('2020-01-01'),
          createdAt: value.createdAt,
        });
      }
      await tx.insert(schema.presenceDays).values({
        connectionId,
        identityId: identity.id,
        day,
        basis: 'last_seen',
        firstAt: new Date(`${day}T12:00Z`),
        lastAt: new Date(`${day}T12:00Z`),
      });
      const [activity] = await tx.select().from(schema.activityEvents).limit(1);
      const slack = await seedConnection(tx, 'slack');
      const [rule] = await tx
        .insert(schema.routingRules)
        .values({
          name: 'usage',
          sourceKind: 'github',
          destinationConnectionId: slack,
          destinationChannelId: 'C1',
        })
        .returning();
      if (!rule || !activity) throw new Error('seed failed');
      delivery = randomUUID();
      await tx.insert(schema.deliveries).values({
        id: delivery,
        ruleId: rule.id,
        activityId: activity.id,
        status: 'pending',
        createdAt: new Date(`${day}T23:00Z`),
      });
    });
  });
  afterAll(async () => {
    await t?.close();
  });
  const counts = (d = day) =>
    t.db.tenant(ws, async (tx) =>
      Object.fromEntries((await countUsageDay(tx, d)).map((r) => [r.metric, r.count])),
    );
  it('counts insert day, ignores conflicts and presence, and separates the first complete ingest', async () => {
    expect(await counts()).toEqual({
      events_in: 2,
      events_in_backfill: 2,
      events_out: 0,
      events_out_backfill: 0,
    });
  });
  it('converges after a failed delivery succeeds across midnight, exactly once on success day', async () => {
    const writer = createUsageWriter(t.pool);
    await writer.rollup(ws, new Date('2026-09-17T12:40Z'));
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.deliveries)
        .set({ status: 'failed' })
        .where(eq(schema.deliveries.id, delivery)),
    );
    expect((await counts()).events_out).toBe(0);
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.deliveries)
        .set({ status: 'sent', postedAt: new Date('2026-09-17T00:01Z') })
        .where(eq(schema.deliveries.id, delivery)),
    );
    for (let i = 0; i < 2; i++) await writer.rollup(ws, new Date('2026-09-17T12:40Z'));
    expect((await counts()).events_out).toBe(0);
    expect((await counts('2026-09-17')).events_out).toBe(1);
    const rows = await t.db.tenant(ws, (tx) => tx.select().from(schema.usageDays));
    expect(rows).toHaveLength(12);
    expect(rows.find((r) => r.day === '2026-09-17' && r.metric === 'events_out')?.count).toBe(1);
  });
  it('enforces tenant isolation and writer-only usage/plan fields while allowing customer limits', async () => {
    expect(await t.db.tenant(other, (tx) => tx.select().from(schema.usageDays))).toEqual([]);
    for (const statement of [
      "insert into usage_days(day,metric,count) values(current_date,'events_in',10)",
      "update workspace_settings set plan_tier='pro'",
      "insert into workspace_settings(plan_tier) values('pro') on conflict do nothing",
      'insert into workspace_settings(plan_included_events) values(100) on conflict do nothing',
      'update workspace_settings set plan_included_events=10',
    ]) {
      await expect(t.db.tenant(ws, (tx) => tx.execute(sql.raw(statement)))).rejects.toMatchObject({
        cause: expect.objectContaining({ code: '42501' }),
      });
    }
    await t.db.tenant(ws, (tx) =>
      tx.execute(sql`update workspace_settings set usage_cap_events=100, usage_alert_fraction=0.5`),
    );
    await t.superuser.query(
      "update workspace_settings set plan_tier='pro', plan_included_events=20 where workspace_id=$1",
      [ws],
    );
  });
  it('counts successful cards, live sinks and deduplicated destination receipts, keeping sink backfill free', async () => {
    const id = await seedWorkspace(t.system);
    const eventId = randomUUID();
    await t.db.tenant(id, async (tx) => {
      const connectionId = await seedConnection(tx, 'generic');
      await tx
        .insert(schema.outboundEvents)
        .values({ id: eventId, topic: 'member.updated', payload: {} });
      const [sink] = await tx
        .insert(schema.sinks)
        .values({ name: 'usage sink', kind: 'crm', mapping: 'hubspot', connectionId })
        .returning();
      if (!sink) throw new Error('seed failed');
      // A delivery names exactly one subject, and the database refuses one that
      // names none (migration 0093): a call to somebody's CRM with no record to
      // make is not a shape the counter has to price.
      const [member] = await tx
        .insert(schema.members)
        .values({})
        .returning({ id: schema.members.id });
      for (const [usageBackfill, status] of [
        [false, 'sent'],
        [true, 'sent'],
        [false, 'failed'],
        [false, 'skipped'],
      ] as const) {
        await tx.insert(schema.sinkDeliveries).values({
          sinkId: sink.id,
          eventId: randomUUID(),
          memberId: member?.id as string,
          usageBackfill,
          status,
          sentAt: new Date(`${day}T12:00Z`),
        });
      }
      await tx.insert(schema.auditEvents).values({
        actorType: 'user',
        action: 'routing.card_sent',
        createdAt: new Date(`${day}T12:00Z`),
      });
    });
    const writer = createUsageWriter(t.pool);
    for (const clock of ['12:00', '13:00', '11:00'])
      await writer.recordDestinationSuccess(
        id,
        eventId,
        'destination',
        new Date(`${day}T${clock}Z`),
      );
    await writer.recordDestinationSuccess(id, eventId, 'another', new Date(`${day}T12:00Z`));
    // A remote receipt for a different workspace is not evidence in this one.
    await writer.recordDestinationSuccess(ws, eventId, 'destination', new Date(`${day}T12:00Z`));
    const rows = await t.db.tenant(id, (tx) => countUsageDay(tx, day));
    expect(Object.fromEntries(rows.map((row) => [row.metric, row.count]))).toEqual({
      events_in: 0,
      events_in_backfill: 0,
      events_out: 4,
      events_out_backfill: 1,
    });
    const receipts = await t.db.tenant(id, (tx) =>
      tx.select().from(schema.destinationUsageReceipts),
    );
    expect(receipts).toHaveLength(2);
    expect(receipts.find((r) => r.destinationId === 'destination')?.sentAt.toISOString()).toBe(
      `${day}T11:00:00.000Z`,
    );
  });
  it('moves late successes across closed days and months, including the partial seventh day', async () => {
    const workspace = await seedWorkspace(t.system);
    const eventId = randomUUID();
    const writer = createUsageWriter(t.pool);
    // Cross a month boundary without aging out of the database's receipt retention.
    const clock = (await t.pool.query<{ now: Date }>('select now()')).rows[0]?.now;
    if (!clock) throw new Error('Missing database clock');
    const now = new Date(Date.UTC(clock.getUTCFullYear(), clock.getUTCMonth() - 1, 3, 12, 40));
    const at = (days: number) => new Date(+now - days * 86400000);
    const date = (days: number) => at(days).toISOString().slice(0, 10);
    await t.db.tenant(workspace, async (tx) => {
      await tx
        .insert(schema.outboundEvents)
        .values({ id: eventId, topic: 'member.updated', payload: {} });
      await tx.insert(schema.auditEvents).values({
        actorType: 'system',
        action: 'routing.card_sent',
        subjects: {},
        createdAt: at(7),
      });
    });
    const receipt = (destinationId: string, days: number) => ({
      eventId,
      destinationId,
      sentAt: at(days),
    });
    await writer.rollup(workspace, at(7));
    await writer.recordDestinationSuccesses(workspace, [receipt('closed', 3)]);
    await writer.rollup(workspace, at(3));
    await writer.recordDestinationSuccesses(workspace, [receipt('current', 0)]);
    await writer.rollup(workspace, now);
    const read = async () =>
      t.db.tenant(workspace, async (tx) =>
        Object.fromEntries(
          (
            await tx
              .select()
              .from(schema.usageDays)
              .where(eq(schema.usageDays.metric, 'events_out'))
          ).map((r) => [r.day, r.count]),
        ),
      );
    expect(await read()).toMatchObject({ [date(7)]: 1, [date(3)]: 1, [date(0)]: 1 });
    // A fresh writer must also see the changed days after a collection restart.
    await writer.recordDestinationSuccesses(workspace, [
      receipt('closed', 7),
      receipt('current', 4),
    ]);
    const restart = createUsageWriter(t.pool);
    for (let i = 0; i < 2; i++) {
      await restart.rollup(workspace, now);
      expect(await read()).toMatchObject({
        [date(7)]: 2,
        [date(4)]: 1,
        [date(3)]: 0,
        [date(0)]: 0,
      });
    }
  });

  it('prunes destination receipts after 90 days in bounded batches and keeps the counts', async () => {
    expect(USAGE_RECEIPT_RETENTION_DAYS).toBe(90);
    const id = await seedWorkspace(t.system);
    const now = (await t.pool.query<{ now: Date }>('select now()')).rows[0]?.now;
    if (!now) throw new Error('Missing database clock');
    const at = (days: number) => new Date(now.getTime() - days * 86400000);
    const events = Array.from({ length: 3 }, () => randomUUID());
    await t.db.tenant(id, async (tx) => {
      for (const eventId of events)
        await tx
          .insert(schema.outboundEvents)
          .values({ id: eventId, topic: 'member.updated', payload: {} });
    });
    const writer = createUsageWriter(t.pool);
    await writer.recordDestinationSuccess(id, events[0] as string, 'd', at(91));
    await writer.recordDestinationSuccess(id, events[1] as string, 'd', at(89));
    await writer.recordDestinationSuccess(id, events[2] as string, 'd', at(1));
    // The day the oldest receipt counted towards is rolled up while it exists.
    await writer.rollup(id, at(90));
    await writer.rollup(id, now);
    const left = await t.db.tenant(id, (tx) =>
      tx
        .select({ eventId: schema.destinationUsageReceipts.eventId })
        .from(schema.destinationUsageReceipts),
    );
    expect(left.map((r) => r.eventId).sort()).toEqual([events[1], events[2]].sort());
    const kept = await t.db.tenant(id, (tx) =>
      tx.select().from(schema.usageDays).where(eq(schema.usageDays.metric, 'events_out')),
    );
    expect(kept.find((row) => row.day === at(91).toISOString().slice(0, 10))?.count).toBe(1);
  });
  it('records a page of destination successes in one statement, with duplicate and tenant safety', async () => {
    const workspace = await seedWorkspace(t.system);
    const eventIds = Array.from({ length: 250 }, () => randomUUID());
    const foreignEvent = randomUUID();
    await t.db.tenant(workspace, (tx) =>
      tx
        .insert(schema.outboundEvents)
        .values(eventIds.map((id) => ({ id, topic: 'member.updated', payload: {} }))),
    );
    await t.db.tenant(other, (tx) =>
      tx
        .insert(schema.outboundEvents)
        .values({ id: foreignEvent, topic: 'member.updated', payload: {} }),
    );
    const writer = createUsageWriter(t.pool);
    const rows = eventIds.flatMap((eventId) => [
      { eventId, destinationId: 'destination', sentAt: new Date(`${day}T12:00Z`) },
      {
        eventId: eventId.toUpperCase(),
        destinationId: 'destination',
        sentAt: new Date(`${day}T11:00Z`),
      },
    ]);
    rows.push(
      { eventId: foreignEvent, destinationId: 'destination', sentAt: new Date(`${day}T12:00Z`) },
      { eventId: randomUUID(), destinationId: 'missing', sentAt: new Date(`${day}T12:00Z`) },
      { eventId: 'invalid', destinationId: 'destination', sentAt: new Date(`${day}T12:00Z`) },
      { eventId: eventIds[0] as string, destinationId: '', sentAt: new Date(`${day}T12:00Z`) },
      { eventId: eventIds[0] as string, destinationId: 'destination', sentAt: new Date('invalid') },
    );
    const query = vi.spyOn(pg.Client.prototype, 'query');
    let writes: number;
    try {
      await writer.recordDestinationSuccesses(workspace, rows);
      writes = query.mock.calls.filter(([config]) => {
        const text = typeof config === 'string' ? config : (config as { text: string }).text;
        return /insert into ["\w.]*destination_usage_receipts|select id from outbound_events/.test(
          text,
        );
      }).length;
    } finally {
      query.mockRestore();
    }
    const receipts = await t.db.tenant(workspace, (tx) =>
      tx.select().from(schema.destinationUsageReceipts),
    );
    expect(receipts).toHaveLength(250);
    expect(receipts.every((row) => row.sentAt.toISOString() === `${day}T11:00:00.000Z`)).toBe(true);
    expect(writes).toBe(1);
    // The rolling collection window replays this page. Equal/later successes
    // must not create new heap tuples, even though their stored values agree.
    const versions = async () =>
      (
        await t.superuser.query<{ event_id: string; version: string }>(
          `select event_id, xmin::text as version from destination_usage_receipts
           where workspace_id = $1 order by event_id`,
          [workspace],
        )
      ).rows;
    const originalVersions = await versions();
    await writer.recordDestinationSuccesses(workspace, rows);
    expect(await versions()).toEqual(originalVersions);
    // Conflicts across pages retain the earlier success too.
    await writer.recordDestinationSuccesses(workspace, [
      {
        eventId: eventIds[0] as string,
        destinationId: 'destination',
        sentAt: new Date(`${day}T10:00Z`),
      },
      {
        eventId: eventIds[1] as string,
        destinationId: 'destination',
        sentAt: new Date(`${day}T13:00Z`),
      },
    ]);
    const revised = await t.db.tenant(workspace, (tx) =>
      tx.select().from(schema.destinationUsageReceipts),
    );
    expect(revised.find((r) => r.eventId === eventIds[0])?.sentAt.toISOString()).toBe(
      `${day}T10:00:00.000Z`,
    );
    expect(revised.find((r) => r.eventId === eventIds[1])?.sentAt.toISOString()).toBe(
      `${day}T11:00:00.000Z`,
    );
    const changedVersions = await versions();
    expect(
      changedVersions.filter((row, i) => row.version !== originalVersions[i]?.version),
    ).toEqual([expect.objectContaining({ event_id: eventIds[0] })]);
  });

  it('never bills observations the avatar hasher derived here, only what a source sent', async () => {
    const before = await counts();
    await t.db.tenant(ws, async (tx) => {
      // `avatars.hash` opens its own run on the *source* connection, so these
      // rows sit past the first complete ingest and would otherwise be charged
      // as incoming movement. No connector ever sends either field.
      const [identity] = await tx.select().from(schema.identities).limit(1);
      const [run] = await tx
        .select()
        .from(schema.ingestRuns)
        .where(eq(schema.ingestRuns.completedIngest, false))
        .limit(1);
      if (!identity || !run) throw new Error('seed failed');
      for (const field of ['avatar_hash', 'avatar_kind'] as const)
        await tx.insert(schema.observations).values({
          identityId: identity.id,
          ingestRunId: run.id,
          field,
          value: field === 'avatar_hash' ? '0123456789abcdef' : 'photo',
          observedAt: new Date('2020-01-01'),
          createdAt: new Date(`${day}T11:30Z`),
        });
    });
    expect(await counts()).toEqual(before);
  });

  /*
   * The free bucket is *history*, and history has a shape: a paged walk
   * backwards through what a source already holds, a file, or the migration
   * engine. Exempting everything before a connection's first complete ingest
   * would leave a push endpoint that never runs a paged ingest free for ever.
   */
  /*
   * A push that did not say it was live is a `push` run, history for tag
   * routing, and still movement: billed from its first event.
   */
  it.each(['webhook', 'push'] as const)(
    'bills a %s connection from its first event, with no paged ingest anywhere',
    async (kind) => {
      const id = await seedWorkspace(t.system);
      await t.db.tenant(id, async (tx) => {
        const connectionId = await seedConnection(tx, 'generic');
        const identity = await seedIdentity(tx, connectionId);
        const run = await seedIngestRun(tx, connectionId, kind);
        await tx.insert(schema.activityEvents).values({
          connectionId,
          identityId: identity.id,
          ingestRunId: run,
          externalId: 'push-1',
          type: 'message',
          occurredAt: new Date('2020-01-01'),
          createdAt: new Date(`${day}T09:00Z`),
        });
        await tx.insert(schema.observations).values({
          identityId: identity.id,
          ingestRunId: run,
          field: 'name',
          value: 'pushed',
          observedAt: new Date('2020-01-01'),
          createdAt: new Date(`${day}T09:00Z`),
        });
      });
      const rows = await t.db.tenant(id, (tx) => countUsageDay(tx, day));
      expect(Object.fromEntries(rows.map((r) => [r.metric, r.count]))).toMatchObject({
        events_in: 2,
        events_in_backfill: 0,
      });
    },
  );

  it('keeps the first complete run in backfill even when its last writes have finer precision than its finish time', async () => {
    const workspace = await seedWorkspace(t.system);
    await t.db.tenant(workspace, async (tx) => {
      const connectionId = await seedConnection(tx);
      const identity = await seedIdentity(tx, connectionId);
      const first = await seedIngestRun(tx, connectionId, 'backfill');
      const second = await seedIngestRun(tx, connectionId, 'poll');
      const hook = await seedIngestRun(tx, connectionId, 'webhook');
      for (const [id, ms] of [
        [first, 123],
        [second, 124],
      ] as const) {
        await tx
          .update(schema.ingestRuns)
          .set({
            status: 'succeeded',
            completedIngest: true,
            finishedAt: new Date(`${day}T10:00:00.${ms}Z`),
          })
          .where(eq(schema.ingestRuns.id, id));
      }
      for (const ingestRunId of [first, second, hook]) {
        const stamp = ingestRunId === hook ? `${day}T09:00:00Z` : `${day}T10:00:00.123374Z`;
        const row = { ingestRunId, identityId: identity.id, createdAt: sql`${stamp}::timestamptz` };
        await tx.insert(schema.activityEvents).values({
          ...row,
          connectionId,
          externalId: ingestRunId,
          type: 'message',
          occurredAt: new Date(stamp),
        });
        await tx
          .insert(schema.observations)
          .values({ ...row, field: 'name', value: 'Example', observedAt: new Date(stamp) });
      }
      const usage = await countUsageDay(tx, day);
      expect(Object.fromEntries(usage.map((r) => [r.metric, r.count]))).toMatchObject({
        events_in: 4,
        events_in_backfill: 2,
      });
    });
  });

  it('keeps a poll walk free until completion and bills the next poll', async () => {
    const id = await seedWorkspace(t.system);
    await t.db.tenant(id, async (tx) => {
      const connectionId = await seedConnection(tx, 'generic');
      const identity = await seedIdentity(tx, connectionId);
      const first = await seedIngestRun(tx, connectionId, 'poll');
      await tx
        .update(schema.ingestRuns)
        .set({ status: 'succeeded', completedIngest: true, finishedAt: new Date(`${day}T11:00Z`) })
        .where(eq(schema.ingestRuns.id, first));
      const second = await seedIngestRun(tx, connectionId, 'poll');
      for (const [ingestRunId, hour] of [
        [first, '10'],
        [second, '12'],
      ] as const)
        await tx.insert(schema.activityEvents).values({
          connectionId,
          identityId: identity.id,
          ingestRunId,
          externalId: hour,
          type: 'message',
          occurredAt: new Date('2020-01-01'),
          createdAt: new Date(`${day}T${hour}:00Z`),
        });
    });
    const counts = await t.db.tenant(id, (tx) => countUsageDay(tx, day));
    expect(Object.fromEntries(counts.map((r) => [r.metric, r.count]))).toMatchObject({
      events_in: 1,
      events_in_backfill: 1,
    });
  });

  it('keeps a first paged backfill free while billing the webhooks arriving beside it', async () => {
    const id = await seedWorkspace(t.system);
    await t.db.tenant(id, async (tx) => {
      const connectionId = await seedConnection(tx, 'github');
      const identity = await seedIdentity(tx, connectionId);
      // The first paged walk is still open: no run on this connection has ever
      // set `completed_ingest`.
      const paged = await seedIngestRun(tx, connectionId, 'backfill');
      const hook = await seedIngestRun(tx, connectionId, 'webhook');
      for (const [ingestRunId, externalId] of [
        [paged, 'page-1'],
        [hook, 'hook-1'],
      ] as const)
        await tx.insert(schema.activityEvents).values({
          connectionId,
          identityId: identity.id,
          ingestRunId,
          externalId,
          type: 'message',
          occurredAt: new Date('2020-01-01'),
          createdAt: new Date(`${day}T09:00Z`),
        });
      // CSV and the migration engine are `import`, and stay free.
      const csv = await seedConnection(tx, 'csv');
      const csvIdentity = await seedIdentity(tx, csv);
      const file = await seedIngestRun(tx, csv, 'import');
      await tx.insert(schema.activityEvents).values({
        connectionId: csv,
        identityId: csvIdentity.id,
        ingestRunId: file,
        externalId: 'row-1',
        type: 'message',
        occurredAt: new Date('2020-01-01'),
        createdAt: new Date(`${day}T09:00Z`),
      });
    });
    const rows = await t.db.tenant(id, (tx) => countUsageDay(tx, day));
    expect(Object.fromEntries(rows.map((r) => [r.metric, r.count]))).toMatchObject({
      events_in: 1,
      events_in_backfill: 2,
    });
  });

  it('uses an indexed range for every source clock', async () => {
    const plans = await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`set local enable_seqscan=off`);
      const sources = [
        ['activity_events', 'created_at'],
        ['observations', 'created_at'],
        ['deliveries', 'posted_at'],
        ['sink_deliveries', 'sent_at'],
        ['audit_events', 'created_at'],
        ['destination_usage_receipts', 'sent_at'],
      ];
      // One at a time: a transaction is one connection, and pg 9 refuses a
      // query sent while another is running on it.
      const plans = [];
      for (const [table, clock] of sources)
        plans.push(
          await tx.execute(
            sql`explain select * from ${sql.raw(table ?? '')} where workspace_id=${ws}::uuid and ${sql.raw(clock ?? '')} >= ${day}::date and ${sql.raw(clock ?? '')} < ${day}::date + interval '1 day'`,
          ),
        );
      return plans;
    });
    for (const plan of plans) expect(JSON.stringify(plan.rows)).toMatch(/Index|Bitmap/);
  });
});
