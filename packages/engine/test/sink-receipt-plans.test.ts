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
import { sweepSinkEvents, sweepSinkEventsPage } from '../src/sinks/selection.js';
import { queryAfter } from './serial-queries.js';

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
const pageQuery = (q: string | SQLWrapper) => text(q).includes('select e.id, e.topic, e.payload');
const settings = sql`select current_setting('jit')as jit,current_setting('enable_nestloop')as nestloop`;
const size = 3000;

describe.skipIf(databaseUrl() === null)('sink receipt page plan recovery', () => {
  let t: TestDatabase;
  let healthy: string;
  let mixed: string;
  let unseen: string;
  beforeAll(async () => {
    t = await freshDatabase();
    await t.superuser.query(
      'alter table outbound_events set(autovacuum_enabled=false);alter table sink_event_receipts set(autovacuum_enabled=false)',
    );
    const seed = async (receipts = 0) => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const connectionId = await seedConnection(tx);
        const [sink] = await tx
          .insert(schema.sinks)
          .values({
            name: 'Receipt test',
            kind: 'crm',
            mapping: 'hubspot',
            connectionId,
            enabled: true,
            topics: ['member.updated'],
            createdAt: new Date('2020-01-01'),
          })
          .returning();
        if (!sink) throw Error('missing sink');
        await tx.execute(
          sql`insert into members(id)select gen_random_uuid()from generate_series(1,${size})`,
        );
        await tx.execute(
          sql`insert into outbound_events(topic,payload)select 'member.updated',jsonb_build_object('member_id',id)from members`,
        );
        if (receipts)
          await tx.execute(
            sql`insert into sink_event_receipts(sink_id,event_id)select ${sink.id}::uuid,id from outbound_events order by created_at,id limit ${receipts}`,
          );
      });
      return ws;
    };
    healthy = await seed(2000);
    mixed = await seed();
    await t.superuser.query('analyze outbound_events;analyze sink_event_receipts');
    unseen = await seed();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('keeps exact ordered pages, replay exclusion and bounded caught-up work under healthy/mixed/unseen statistics', async () => {
    for (const ws of [healthy, mixed, unseen]) {
      const rollback = new Error('rollback fixture');
      await expect(
        t.db.tenant(ws, async (tx) => {
          const expected = (
            await tx.execute<{ id: string }>(
              sql`select e.id from outbound_events e where not exists(select 1 from sink_event_receipts r where r.event_id=e.id)order by e.created_at,e.id`,
            )
          ).rows.map((r) => r.id);
          const initial = (await tx.execute(settings)).rows;
          let pages = 0;
          let offset = 0;
          const pageSizes: number[] = [];
          let more = true;
          const proxy = new Proxy(tx, {
            get(target, key, receiver) {
              if (key === 'execute')
                return async (q: string | SQLWrapper) => {
                  if (pageQuery(q)) {
                    const actual = (await target.execute(settings)).rows;
                    // Only the walk of rows from before 0161 (no watermark
                    // yet) changes jit/nestloop. The commit walk's recovery
                    // changes enable_bitmapscan separately.
                    const recover =
                      ws !== healthy && offset >= 8 && !text(q).includes('from event_commits c');
                    expect(actual).toEqual(recover ? [{ jit: 'off', nestloop: 'off' }] : initial);
                    if (benchmark && offset >= expected.length && typeof q !== 'string') {
                      const plan = await target.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
                        sql`explain(analyze,buffers,format json)${q.getSQL()}`,
                      );
                      const root = plan.rows[0]?.['QUERY PLAN'][0]?.Plan;
                      if (!root) throw Error('missing plan');
                      expect(work(root)).toBeLessThan(size * 20);
                    }
                  }
                  return target.execute(q);
                };
              return Reflect.get(target, key, receiver);
            },
          }) as TenantTx;
          // A page admits at most 500 candidates before the receipt check, so
          // a receipted prefix takes pages that deliver nothing but move the
          // saved position; ordered delivery and the page bound still hold.
          while (pages++ < size / 500 + 2) {
            const page = await sweepSinkEventsPage(proxy);
            const result = page.created;
            pageSizes.push(result.length);
            more = page.more;
            expect(result.length).toBeLessThanOrEqual(500);
            offset += result.length;
            const delivered = (
              await tx.execute<{ id: string }>(
                sql`select event_id as id from sink_deliveries order by event_id`,
              )
            ).rows.map((r) => r.id);
            expect(delivered).toEqual(expected.slice(0, offset).sort());
            expect((await tx.execute(settings)).rows).toEqual(initial);
            if (!page.more) break;
          }
          // The 2,000 existing receipts occupy four candidate pages. Every
          // fixture then finishes its 3,000 candidates and one empty final page.
          // A loop that only checks delivered totals can hide a stuck `more`.
          expect(more).toBe(false);
          expect(pageSizes).toEqual(
            ws === healthy ? [0, 0, 0, 0, 500, 500, 0] : [500, 500, 500, 500, 500, 500, 0],
          );
          expect(offset).toBe(expected.length);
          expect(await sweepSinkEventsPage(proxy)).toMatchObject({ created: [], more: false });
          expect(
            (await tx.execute<{ n: number }>(sql`select count(*)::int n from sink_event_receipts`))
              .rows[0]?.n,
          ).toBe(size);
          throw rollback;
        }),
      ).rejects.toBe(rollback);
    }
  });

  it('does not change plans for empty or tiny receipt histories', async () => {
    for (const ws of [mixed, unseen]) {
      const rollback = new Error('rollback fixture');
      await expect(
        t.db.tenant(ws, async (tx) => {
          for (let existing = 0; existing < 8; existing++) {
            const capture = vi.spyOn(tx, 'execute');
            expect(await sweepSinkEvents(tx, { limit: 1 })).toHaveLength(1);
            const statements = capture.mock.calls.map(([q]) => text(q));
            capture.mockRestore();
            expect(statements.some((q) => q.includes('receipt_sample'))).toBe(true);
            expect(statements.some((q) => q.includes('set_config('))).toBe(false);
          }
          throw rollback;
        }),
      ).rejects.toBe(rollback);
    }
  });

  it.each([
    ['on', 'on'],
    ['on', 'off'],
    ['off', 'on'],
    ['off', 'off'],
  ] as const)('restores jit=%s/nestloop=%s before filter/write work', async (jit, nestloop) => {
    const rollback = new Error('rollback fixture');
    await expect(
      t.db.tenant(unseen, async (tx) => {
        await sweepSinkEvents(tx, { limit: 8 });
        await tx.execute(
          sql`select set_config('jit',${jit},true),set_config('enable_nestloop',${nestloop},true)`,
        );
        const writeSettings: Promise<void>[] = [];
        const proxy = new Proxy(tx, {
          get(target, key, receiver) {
            if (key === 'insert')
              return (...args: Parameters<typeof tx.insert>) =>
                // Read the settings on the same connection immediately before
                // each ORM insertion (deliveries and receipts), one query at a
                // time: when the insertion is awaited, not alongside it.
                queryAfter(target.insert(...args), () => {
                  const read = target.execute(settings).then((result) => {
                    expect(result.rows).toEqual([{ jit, nestloop }]);
                  });
                  writeSettings.push(read);
                  return read;
                });
            return Reflect.get(target, key, receiver);
          },
        }) as TenantTx;
        expect(await sweepSinkEvents(proxy, { limit: 1 })).toHaveLength(1);
        await Promise.all(writeSettings);
        expect(writeSettings).toHaveLength(2);
        expect((await tx.execute(settings)).rows).toEqual([{ jit, nestloop }]);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });

  it('preserves SQL errors and restores settings and receipts through savepoint rollback', async () => {
    await t.db.tenant(unseen, async (tx) => {
      await tx.execute(sql`set local jit=on;set local enable_nestloop=on`);
      await expect(
        tx.transaction(async (inner) => {
          const tenant = Object.assign(inner, { workspaceId: unseen }) as TenantTx;
          await sweepSinkEvents(tenant, { limit: 8 });
          const broken = new Proxy(tenant, {
            get(target, key, receiver) {
              if (key === 'execute')
                return (q: string | SQLWrapper) =>
                  target.execute(pageQuery(q) ? sql`select 1/0` : q);
              return Reflect.get(target, key, receiver);
            },
          });
          await sweepSinkEvents(broken);
        }),
      ).rejects.toMatchObject({ cause: { code: '22012' } });
      expect((await tx.execute(settings)).rows).toEqual([{ jit: 'on', nestloop: 'on' }]);
      expect(
        (await tx.execute<{ n: number }>(sql`select count(*)::int n from sink_event_receipts`))
          .rows[0]?.n,
      ).toBe(0);
      expect(
        (await tx.execute<{ n: number }>(sql`select count(*)::int n from sink_deliveries`)).rows[0]
          ?.n,
      ).toBe(0);
    });
  });
});
