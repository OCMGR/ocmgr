/** DATABASE_PERFORMANCE_BENCHMARK=1 records the 5k-member helper matrix in TMPDIR. */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schema, type TenantTx } from '@ocmgr/db';
import { type SQLWrapper, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createRoutingRule, createSegment, sweepSegmentRoutes } from '../src/index.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
interface Plan {
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  Plans?: Plan[];
}
const work = (p: Plan): number =>
  (p['Actual Rows'] +
    (p['Rows Removed by Filter'] ?? 0) +
    (p['Rows Removed by Join Filter'] ?? 0)) *
    p['Actual Loops'] +
  (p.Plans ?? []).reduce((n, c) => n + work(c), 0);
const text = (q: string | SQLWrapper) =>
  typeof q === 'string' ? q : new PgDialect().sqlToQuery(q.getSQL()).sql;
const settings = sql`select current_setting('jit')as jit,current_setting('enable_nestloop')as nestloop`;
const size = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1' ? 5000 : 3000;
describe.skipIf(databaseUrl() === null)('segment routing plan recovery', () => {
  let t: TestDatabase;
  let current: string;
  let unseen: string;
  beforeAll(async () => {
    t = await freshDatabase();
    await t.superuser.query(
      'alter table members set(autovacuum_enabled=false);alter table outbound_events set(autovacuum_enabled=false);alter table deliveries set(autovacuum_enabled=false)',
    );
    const seed = async () => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const c = await seedConnection(tx, 'slack');
        const s = await createSegment(tx, { name: 'Target' });
        const r = await createRoutingRule(tx, {
          name: 'Route',
          eventTypes: ['segment.entered'],
          filter: { segment: 'Target', not_team: false },
          destinationConnectionId: c,
          destinationChannelId: 'C012345',
        });
        await tx.execute(
          sql`insert into members(id)select gen_random_uuid()from generate_series(1,${size})`,
        );
        const [tag] = await tx.insert(schema.tags).values({ name: 'Selected' }).returning();
        if (!tag) throw Error('missing tag');
        await tx.execute(
          sql`insert into member_tags(member_id,tag_id)select id,${tag.id}::uuid from members order by id desc limit 10`,
        );
        await tx.execute(
          sql`insert into outbound_events(topic,payload,occurred_at)select 'segment.member_entered',jsonb_build_object('segment_id',${s.id}::text,'member_id',id),clock_timestamp()from members order by id`,
        );
        // Old transitions must remain outside the rule's creation floor.
        await tx.execute(
          sql`insert into outbound_events(topic,payload,occurred_at)select 'segment.member_entered',jsonb_build_object('segment_id',${s.id}::text,'member_id',id),${r.createdAt}::timestamptz-interval '1 second' from members limit 1`,
        );
      });
      return ws;
    };
    current = await seed();
    await t.superuser.query('analyze members;analyze outbound_events');
    unseen = await seed();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('preserves ordered eligible pages, retry exclusion and restrictive filters for current/unseen tenants', async () => {
    const measurements: unknown[] = [];
    for (const ws of [unseen, current])
      for (const tag of [null, 'Selected', 'Absent']) {
        const rollback = new Error('rollback fixture');
        await expect(
          t.db.tenant(ws, async (tx) => {
            if (tag !== null)
              await tx.execute(
                sql`update routing_rules set filter=jsonb_set(filter,'{tags}',${JSON.stringify([tag])}::jsonb)`,
              );
            const initial = (await tx.execute(settings)).rows;
            const expected = (
              await tx.execute<{ id: string }>(
                sql`select oe.id from outbound_events oe join members m on m.id=(oe.payload->>'member_id')::uuid where oe.occurred_at>=(select created_at from routing_rules limit 1) ${tag === null ? sql`` : sql`and exists(select 1 from member_tags mt join tags t on t.id=mt.tag_id where mt.member_id=m.id and t.name=${tag})`} order by oe.occurred_at,oe.id`,
              )
            ).rows.map((r) => r.id);
            const captured = vi.spyOn(tx, 'execute');
            const firstStart = performance.now();
            const first = await sweepSegmentRoutes(tx, { limit: 999 });
            const firstMs = performance.now() - firstStart;
            const statements = captured.mock.calls.map(([q]) => q);
            captured.mockRestore();
            expect(first).toHaveLength(Math.min(500, expected.length));
            const actual = (
              await tx.execute<{ id: string }>(
                sql`select event_id as id from deliveries order by event_id`,
              )
            ).rows.map((r) => r.id);
            expect(actual).toEqual(expected.slice(0, 500).sort());
            expect((await tx.execute(settings)).rows).toEqual(initial);
            expect(statements.some((q) => text(q).includes('set_config('))).toBe(ws === unseen);
            let made = first.length;
            let replayMs = 0;
            for (let pages = 0; pages <= Math.ceil(size / 500); pages++) {
              const start = performance.now();
              const next = await sweepSegmentRoutes(tx);
              if (pages === 0) replayMs = performance.now() - start;
              made += next.length;
              if (!next.length) break;
            }
            expect(made).toBe(expected.length);
            const caughtUpCapture = vi.spyOn(tx, 'execute');
            const caughtUpStart = performance.now();
            expect(await sweepSegmentRoutes(tx)).toEqual([]);
            const caughtUpMs = performance.now() - caughtUpStart;
            const caughtUpStatements = caughtUpCapture.mock.calls.map(([q]) => text(q));
            caughtUpCapture.mockRestore();
            expect(caughtUpStatements.some((q) => q.includes('set_config('))).toBe(
              ws === unseen || expected.length >= 8,
            );
            measurements.push({
              statistics: ws === unseen ? 'unseen' : 'current',
              filter: tag,
              firstMs,
              replayMs,
              caughtUpMs,
            });
            expect((await tx.execute(settings)).rows).toEqual(initial);
            if (benchmark && tag === null) {
              const query = statements.find((q) => text(q).includes('with picked as'));
              if (!query || typeof query === 'string') throw Error('missing page');
              // Apply the page policy so EXPLAIN measures caught-up work.
              await tx.execute(sql`set local enable_nestloop=off;set local jit=off`);
              const plan = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
                sql`explain(analyze,buffers,format json)${query.getSQL()}`,
              );
              const root = plan.rows[0]?.['QUERY PLAN'][0]?.Plan;
              if (!root) throw Error('missing plan');
              expect(work(root)).toBeLessThan(size * 20);
            }
            throw rollback;
          }),
        ).rejects.toBe(rollback);
      }
    if (process.env.DATABASE_PERFORMANCE_BENCHMARK === '1')
      writeFileSync(
        join(tmpdir(), 'ocmgr-segment-routing-performance.json'),
        JSON.stringify(measurements, null, 2),
      );
  });
  it('does not confuse a rule with zero or one delivery with underestimated history', async () => {
    const rollback = new Error('rollback fixture');
    await expect(
      t.db.tenant(current, async (tx) => {
        for (let existing = 0; existing < 2; existing++) {
          const capture = vi.spyOn(tx, 'execute');
          expect(await sweepSegmentRoutes(tx, { limit: 1 })).toHaveLength(1);
          const statements = capture.mock.calls.map(([q]) => text(q));
          capture.mockRestore();
          expect(statements.some((q) => q.includes('delivery_sample'))).toBe(true);
          expect(statements.some((q) => q.includes('set_config('))).toBe(false);
        }
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });
  it.each([
    ['on', 'on'],
    ['on', 'off'],
    ['off', 'on'],
    ['off', 'off'],
  ] as const)('restores caller jit=%s and nestloop=%s', async (jit, nestloop) => {
    const rollback = new Error('rollback fixture');
    for (const ws of [unseen, current])
      await expect(
        t.db.tenant(ws, async (tx) => {
          // Known members plus a newly populated rule exercise the delivery gate.
          if (ws === current) expect(await sweepSegmentRoutes(tx, { limit: 8 })).toHaveLength(8);
          await tx.execute(
            sql`select set_config('jit',${jit},true),set_config('enable_nestloop',${nestloop},true)`,
          );
          expect(await sweepSegmentRoutes(tx, { limit: 1 })).toHaveLength(1);
          expect((await tx.execute(settings)).rows).toEqual([{ jit, nestloop }]);
          throw rollback;
        }),
      ).rejects.toBe(rollback);
  });
  it('preserves SQL failures and restores settings through savepoint rollback', async () => {
    const initial = (
      await t.pool.query(
        "select current_setting('jit') as jit,current_setting('enable_nestloop') as nestloop",
      )
    ).rows;
    await t.db.tenant(unseen, async (tx) => {
      await tx.execute(sql`set local jit=on;set local enable_nestloop=on`);
      await expect(
        tx.transaction(async (inner) => {
          const tenant = Object.assign(inner, { workspaceId: unseen }) as TenantTx;
          const broken = new Proxy(tenant, {
            get(target, key, receiver) {
              if (key === 'execute')
                return (q: string | SQLWrapper) =>
                  target.execute(text(q).includes('with picked as') ? sql`select 1/0` : q);
              return Reflect.get(target, key, receiver);
            },
          });
          await sweepSegmentRoutes(broken);
        }),
      ).rejects.toMatchObject({ cause: { code: '22012' } });
      expect((await tx.execute(settings)).rows).toEqual([{ jit: 'on', nestloop: 'on' }]);
    });
    expect(
      (
        await t.pool.query(
          "select current_setting('jit') as jit,current_setting('enable_nestloop') as nestloop",
        )
      ).rows,
    ).toEqual(initial);
  });
});
