import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createDb, lockWorkspace, schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { announceTerminalBatch } from '../src/routing/delivery-state.js';
import { skipWaiting } from '../src/routing/reconnect-hold.js';
import { measurePool } from './measure-pool.js';

const now = new Date('2026-10-15T12:00:00Z');
describe.skipIf(databaseUrl() === null)('held routing settlement batches', () => {
  let t: TestDatabase;
  let meter: ReturnType<typeof measurePool>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    t = await freshDatabase();
    meter = measurePool(t.pool);
    db = createDb(meter.pool);
  });
  afterAll(async () => {
    await t?.close();
  });
  async function fixture(size: number) {
    const ws = await seedWorkspace(t.system);
    return t.db.tenant(ws, async (tx) => {
      const source = await seedConnection(tx, 'github'),
        destination = await seedConnection(tx, 'slack');
      const [rule] = await tx
        .insert(schema.routingRules)
        .values({
          name: 'Held',
          sourceKind: 'github',
          destinationConnectionId: destination,
          destinationChannelId: 'C1',
        })
        .returning();
      if (!rule) throw Error('no rule');
      await tx.execute(
        sql`insert into members(id)select gen_random_uuid()from generate_series(1,${size})`,
      );
      await tx.execute(
        sql`insert into identities(connection_id,source_kind,external_id,member_id)select ${source}::uuid,'github',id::text,id from members`,
      );
      await tx.execute(
        sql`insert into activity_events(connection_id,identity_id,external_id,type,occurred_at,payload)select ${source}::uuid,id,id::text,'comment',now(),'{}'from identities`,
      );
      await tx.execute(
        sql`insert into deliveries(rule_id,activity_id,status,error,channel_id,created_at)select ${rule.id}::uuid,id,'pending','held','C1','2026-10-01'from activity_events`,
      );
      await tx.execute(
        sql`insert into audit_events(actor_type,action,subjects)select 'system','member.redacted',jsonb_build_object('memberId',gen_random_uuid(),'twinIdentityIds',jsonb_build_array(gen_random_uuid())) from generate_series(1,1000)`,
      );
      const rows = (
        await tx.execute<{
          id: string;
          activity_id: string;
          identity_id: string;
          member_id: string;
        }>(
          sql`select d.id,d.activity_id,a.identity_id,i.member_id from deliveries d join activity_events a on a.id=d.activity_id join identities i on i.id=a.identity_id order by d.id`,
        )
      ).rows;
      return { ws, ruleId: rule.id, rows };
    });
  }
  for (const size of [1, 25, 501])
    it(`settles ${size} cards with bounded inserts and a silent replay`, async () => {
      const f = await fixture(size);
      meter.statements.length = 0;
      expect(await db.tenant(f.ws, (tx) => skipWaiting(tx, undefined, 'expired', now))).toBe(size);
      expect(
        meter.statements
          .filter((q) => /^insert into "?outbound_events"?\s/.test(q.text))
          .map((q) => q.rows),
      ).toEqual(size > 500 ? [500, 1] : [size]);
      expect(meter.statements.length).toBeLessThan(size > 500 ? 24 : 18);
      const events = await t.db.tenant(f.ws, (tx) =>
        tx
          .select()
          .from(schema.outboundEvents)
          .where(eq(schema.outboundEvents.topic, 'routing.delivered')),
      );
      expect(events).toHaveLength(size);
      expect(events.map((e) => e.payload.delivery_id).sort()).toEqual(
        f.rows.map((r) => r.id).sort(),
      );
      for (const event of events) {
        const row = f.rows.find((r) => r.id === event.payload.delivery_id);
        expect(event.payload).toMatchObject({
          rule_id: f.ruleId,
          activity_id: row?.activity_id,
          member_id: row?.member_id,
          status: 'skipped',
          channel_id: 'C1',
          occurred_at: now.toISOString(),
          workspace_id: f.ws,
        });
        expect(event.payload.event_id).toBe(event.id);
      }
      meter.statements.length = 0;
      expect(await db.tenant(f.ws, (tx) => skipWaiting(tx, undefined, 'expired', now))).toBe(0);
      expect(meter.statements.some((q) => /^insert into "?outbound_events"?\s/.test(q.text))).toBe(
        false,
      );
    });

  it('records terminal events in the supplied RETURNING order with one commit and timestamp', async () => {
    const f = await fixture(3),
      ordered = [...f.rows].reverse();
    meter.statements.length = 0;
    await db.tenant(f.ws, async (tx) => {
      await lockWorkspace(tx);
      await tx.update(schema.deliveries).set({ status: 'skipped' });
      await announceTerminalBatch(
        tx,
        ordered.map((r) => ({
          id: r.id,
          memberId: r.member_id,
          updated: {
            status: 'skipped',
            ruleId: f.ruleId,
            activityId: r.activity_id,
            eventId: null,
            channelId: 'C1',
          },
        })),
        now,
      );
    });
    const emitted = meter.statements
      .filter((q) => /^insert into "?outbound_events"?\s/.test(q.text))
      .flatMap((q) =>
        q.values.flat().flatMap((v) => {
          if (typeof v !== 'string') return [];
          try {
            const p = JSON.parse(v);
            return p && typeof p === 'object' && 'delivery_id' in p ? [p.delivery_id] : [];
          } catch {
            return [];
          }
        }),
      );
    expect(emitted).toEqual(ordered.map((r) => r.id));
    const events = await t.db.tenant(f.ws, (tx) => tx.select().from(schema.outboundEvents));
    expect(new Set(events.map((e) => e.commitId)).size).toBe(1);
    expect(events.every((e) => e.occurredAt.toISOString() === now.toISOString())).toBe(true);
  });

  it('keeps original segment authors, drops erased owners/survivors/twins, and preserves terminal rows', async () => {
    const f = await fixture(7),
      [live, direct, merged, twin, segment, terminal, cycle] = f.rows;
    if (!live || !direct || !merged || !twin || !segment || !terminal || !cycle)
      throw Error('fixture incomplete');
    const sourceEvent = randomUUID();
    await t.db.tenant(f.ws, async (tx) => {
      const [survivor] = await tx.insert(schema.members).values({}).returning();
      const [seg] = await tx.insert(schema.segments).values({ name: 'Segment' }).returning();
      if (!survivor || !seg) throw Error('fixture incomplete');
      await tx
        .update(schema.members)
        .set({ status: 'tombstone', mergedInto: direct.member_id })
        .where(eq(schema.members.id, merged.member_id));
      await tx
        .update(schema.members)
        .set({ status: 'tombstone', mergedInto: survivor.id })
        .where(eq(schema.members.id, segment.member_id));
      await tx
        .update(schema.deliveries)
        .set({ memberId: merged.member_id })
        .where(eq(schema.deliveries.id, merged.id));
      await tx
        .update(schema.deliveries)
        .set({
          activityId: null,
          eventId: sourceEvent,
          memberId: segment.member_id,
          segmentId: seg.id,
          transition: 'entered',
        })
        .where(eq(schema.deliveries.id, segment.id));
      await tx
        .update(schema.deliveries)
        .set({ status: 'sent', error: null })
        .where(eq(schema.deliveries.id, terminal.id));
      // A cyclic but already-erased owner remains skipped before resolution fallback.
      await tx
        .update(schema.members)
        .set({ status: 'tombstone', mergedInto: cycle.member_id })
        .where(eq(schema.members.id, live.member_id));
      await tx
        .update(schema.members)
        .set({ status: 'tombstone', mergedInto: live.member_id })
        .where(eq(schema.members.id, cycle.member_id));
      await tx.insert(schema.auditEvents).values([
        {
          actorType: 'system',
          action: 'member.redacted',
          subjects: { memberId: direct.member_id },
        },
        {
          actorType: 'system',
          action: 'member.redacted',
          subjects: { memberId: randomUUID(), twinIdentityIds: [twin.identity_id] },
        },
        { actorType: 'system', action: 'member.redacted', subjects: { memberId: live.member_id } },
        { actorType: 'system', action: 'member.redacted', subjects: { memberId: cycle.member_id } },
      ]);
    });
    expect(await t.db.tenant(f.ws, (tx) => skipWaiting(tx, undefined, 'expired', now))).toBe(6);
    const events = await t.db.tenant(f.ws, (tx) =>
      tx
        .select()
        .from(schema.outboundEvents)
        .where(eq(schema.outboundEvents.topic, 'routing.delivered')),
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({
      delivery_id: segment.id,
      segment_event_id: sourceEvent,
      member_id: segment.member_id,
      status: 'skipped',
    });
    expect(events[0]?.payload.activity_id).toBeUndefined();
    const statuses = await t.db.tenant(f.ws, (tx) => tx.select().from(schema.deliveries));
    expect(statuses.find((r) => r.id === terminal.id)?.status).toBe('sent');
    expect(statuses.filter((r) => r.status === 'skipped')).toHaveLength(6);
  });

  it('checks the activity current owner, ignores malformed twin objects, and tolerates duplicate markers', async () => {
    const f = await fixture(3),
      [owner, malformed, twin] = f.rows;
    if (!owner || !malformed || !twin) throw Error('fixture incomplete');
    await t.db.tenant(f.ws, async (tx) => {
      // A live delivery author must not hide an erased current activity owner.
      await tx
        .update(schema.deliveries)
        .set({ memberId: malformed.member_id })
        .where(eq(schema.deliveries.id, owner.id));
      await tx.insert(schema.auditEvents).values([
        {
          actorType: 'system',
          action: 'member.redacted',
          subjects: { memberId: owner.member_id },
        },
        {
          actorType: 'system',
          action: 'member.redacted',
          subjects: {
            memberId: randomUUID(),
            twinIdentityIds: { [malformed.identity_id]: true },
          },
        },
        ...[1, 2].map(() => ({
          actorType: 'system' as const,
          action: 'member.redacted',
          subjects: {
            memberId: randomUUID(),
            twinIdentityIds: [twin.identity_id, twin.identity_id, null, 12],
          },
        })),
      ]);
    });
    expect(await t.db.tenant(f.ws, (tx) => skipWaiting(tx, undefined, 'expired', now))).toBe(3);
    const events = await t.db.tenant(f.ws, (tx) => tx.select().from(schema.outboundEvents));
    expect(events.map((e) => e.payload.delivery_id)).toEqual([malformed.id]);
  });

  it.skipIf(process.env.DATABASE_PERFORMANCE_BENCHMARK !== '1')(
    'measures healthy and unseen 1/25/500 settlements',
    async () => {
      const report: unknown[] = [];
      for (const state of ['healthy', 'unseen'])
        for (const size of [1, 25, 500]) {
          if (state === 'unseen') await t.superuser.query('analyze');
          const f = await fixture(size);
          if (state === 'healthy') await t.superuser.query('analyze');
          meter.statements.length = 0;
          const start = performance.now();
          expect(await db.tenant(f.ws, (tx) => skipWaiting(tx, undefined, 'expired', now))).toBe(
            size,
          );
          const actualMs = performance.now() - start,
            statements = meter.statements.length;
          const lookups = meter.statements.filter(
            (q) =>
              q.text.includes('select a.id, a.identity_id') ||
              q.text.includes("select tomb.subjects->>'memberId' as member_id"),
          );
          expect(lookups).toHaveLength(2);
          const plans = await db.tenant(f.ws, async (tx) => {
            const plans: { Plan: Record<string, unknown> }[] = [];
            for (const lookup of lookups) {
              const bound = sql.join(
                lookup.text
                  .split(/(\$\d+)/)
                  .map((p) =>
                    /^\$\d+$/.test(p)
                      ? sql`${sql.param(lookup.values[Number(p.slice(1)) - 1])}`
                      : sql.raw(p),
                  ),
                sql``,
              );
              const plan = (
                await tx.execute<{ 'QUERY PLAN': { Plan: Record<string, unknown> }[] }>(
                  sql`explain(analyze,buffers,format json)${bound}`,
                )
              ).rows[0]?.['QUERY PLAN'][0];
              if (!plan) throw Error('missing activity erasure lookup plan');
              plans.push(plan);
            }
            return plans;
          });
          const work = (p: Record<string, unknown>): number =>
            (Number(p['Actual Rows'] ?? 0) +
              Number(p['Rows Removed by Filter'] ?? 0) +
              Number(p['Rows Removed by Join Filter'] ?? 0)) *
              Number(p['Actual Loops'] ?? 1) +
            ((p.Plans ?? []) as Record<string, unknown>[]).reduce((n, c) => n + work(c), 0);
          const rowWork = plans.reduce((n, p) => n + work(p.Plan), 0),
            buffers = plans.reduce(
              (n, p) =>
                n +
                Number(p.Plan['Shared Hit Blocks'] ?? 0) +
                Number(p.Plan['Shared Read Blocks'] ?? 0),
              0,
            );
          report.push({
            state,
            size,
            ms: actualMs,
            statements,
            rowWork,
            buffers,
            plans,
            inserts: meter.statements.filter((q) =>
              /^insert into "?outbound_events"?\s/.test(q.text),
            ).length,
          });
          writeFileSync('/tmp/commonfolk-held-batch-final.json', JSON.stringify(report, null, 2));
          expect(rowWork).toBeLessThan(15000 + 100 * size);
          expect(buffers).toBeLessThan(5000 + 30 * size);
        }
      writeFileSync('/tmp/commonfolk-held-batch-final.json', JSON.stringify(report, null, 2));
    },
  );
});
