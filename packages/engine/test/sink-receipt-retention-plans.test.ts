import { schema, type TenantTx } from '@ocmgr/db';
import { type SQLWrapper, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { planSinkReceiptPrune } from '../src/sinks/receipts.js';
import { queryAfter } from './serial-queries.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';

interface Plan {
  'Index Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  Plans?: Plan[];
}
const nodes = (plan: Plan): Plan[] => [plan, ...(plan.Plans ?? []).flatMap(nodes)];
const work = (p: Plan): number =>
  (p['Actual Rows'] +
    (p['Rows Removed by Filter'] ?? 0) +
    (p['Rows Removed by Join Filter'] ?? 0)) *
    p['Actual Loops'] +
  (p.Plans ?? []).reduce((n, c) => n + work(c), 0);
const text = (q: string | SQLWrapper) =>
  typeof q === 'string' ? q : new PgDialect().sqlToQuery(q.getSQL()).sql;
const page = (q: string | SQLWrapper) =>
  text(q).includes('select e.created_at from outbound_events') ||
  text(q).includes('select r.id from');
const settings = sql`select current_setting('jit') as jit,current_setting('enable_nestloop') as nestloop`;
const now = new Date('2026-09-27');
const size = 3000;
type Fixture = { ws: string; sink: string; member: string };

describe.skipIf(databaseUrl() === null)('sink receipt retention history plans', () => {
  let t: TestDatabase;
  let healthy: Fixture;
  let mixed: Fixture;
  let unseen: Fixture;
  let empty: Fixture;
  let tiny: Fixture;
  const histories = async (f: Fixture, count: number) =>
    t.db.tenant(f.ws, async (tx) => {
      await tx.execute(
        sql`insert into sink_event_receipts(sink_id,event_id,created_at) select ${f.sink}::uuid,id,'2026-06-02' from outbound_events order by id limit ${count}`,
      );
      await tx.execute(
        sql`insert into sink_deliveries(sink_id,event_id,member_id,status,sent_at) select ${f.sink}::uuid,event_id,${f.member}::uuid,'sent','2026-06-02' from sink_event_receipts`,
      );
    });
  const seed = async (count: number): Promise<Fixture> => {
    const ws = await seedWorkspace(t.system);
    return t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const [member] = await tx.insert(schema.members).values({}).returning();
      const [sink] = await tx
        .insert(schema.sinks)
        .values({
          name: 'Retention',
          kind: 'crm',
          mapping: 'hubspot',
          connectionId,
          enabled: true,
          topics: ['member.updated'],
          createdAt: new Date('2020-01-01'),
        })
        .returning();
      if (!member || !sink) throw Error('missing fixture');
      await tx.execute(
        sql`insert into outbound_events(topic,payload,created_at) select 'member.updated',jsonb_build_object('member_id',${member.id}::text),'2026-06-01'::timestamptz+n*interval '1 second' from generate_series(1,${count})n`,
      );
      return { ws, sink: sink.id, member: member.id };
    });
  };
  beforeAll(async () => {
    t = await freshDatabase();
    await t.superuser.query(
      'alter table outbound_events set(autovacuum_enabled=false);alter table sink_event_receipts set(autovacuum_enabled=false);alter table sink_deliveries set(autovacuum_enabled=false)',
    );
    healthy = await seed(size);
    await histories(healthy, size);
    mixed = await seed(size);
    await t.superuser.query(
      'analyze outbound_events;analyze sink_event_receipts;analyze sink_deliveries',
    );
    await histories(mixed, size);
    unseen = await seed(size);
    await histories(unseen, size);
    empty = await seed(0);
    tiny = await seed(1);
    await histories(tiny, 1);
  });
  afterAll(async () => {
    await t?.close();
  });

  it('uses the covering successor for the oldest unconsumed event under tenant RLS', async () => {
    // ORDER BY created_at, id LIMIT 1 stops at the first unconsumed event:
    // unlike a window count, this only needs one of the tenant's 20k rows.
    const f = await seed(20_000);
    await t.superuser.query('vacuum (analyze) outbound_events');
    await t.db.tenant(f.ws, async (tx) => {
      const plans: Plan[] = [];
      const proxy = new Proxy(tx, {
        get(target, key, receiver) {
          if (key === 'execute')
            return async (q: string | SQLWrapper) => {
              if (
                typeof q !== 'string' &&
                text(q).includes('select e.created_at from outbound_events')
              ) {
                const result = await target.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
                  sql`explain (analyze, buffers, format json) ${q.getSQL()}`,
                );
                const plan = result.rows[0]?.['QUERY PLAN'][0]?.Plan;
                if (!plan) throw new Error('Missing receipt boundary plan');
                plans.push(plan);
              }
              return target.execute(q);
            };
          return Reflect.get(target, key, receiver);
        },
      }) as TenantTx;
      expect(await planSinkReceiptPrune(proxy, { now })).toEqual([]);
      expect(plans).toHaveLength(1);
      expect(
        nodes(plans[0] as Plan).some(
          (n) => n['Index Name'] === 'outbound_events_sink_walk_cover_idx',
        ),
        JSON.stringify(plans[0]),
      ).toBe(true);
      expect((await tx.select().from(schema.sinks))[0]?.receiptsPrunedThrough).toEqual(
        new Date('2026-06-01T00:00:01Z'),
      );
    });
  });

  it('bounds first and resumed passes while retaining every delivery-backed receipt', async () => {
    for (const f of [healthy, mixed, unseen]) {
      const rollback = Error('rollback fixture');
      await expect(
        t.db.tenant(f.ws, async (tx) => {
          await tx.execute(sql`set local jit=on;set local enable_nestloop=on`);
          let reads = 0;
          const writes: Promise<void>[] = [];
          const proxy = new Proxy(tx, {
            get(target, key, receiver) {
              if (key === 'update')
                return (...args: Parameters<typeof tx.update>) =>
                  // One query at a time: the read runs when the update is awaited.
                  queryAfter(target.update(...args), () => {
                    const read = target.execute(settings).then((result) => {
                      expect(result.rows).toEqual([{ jit: 'on', nestloop: 'on' }]);
                    });
                    writes.push(read);
                    return read;
                  });
              if (key === 'execute')
                return async (q: string | SQLWrapper) => {
                  if (page(q)) {
                    reads++;
                    expect((await target.execute(settings)).rows).toEqual([
                      { jit: f === healthy ? 'on' : 'off', nestloop: f === healthy ? 'on' : 'off' },
                    ]);
                    if (benchmark && typeof q !== 'string') {
                      const plan = await target.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
                        sql`explain(analyze,buffers,format json) ${q.getSQL()}`,
                      );
                      const root = plan.rows[0]?.['QUERY PLAN'][0]?.Plan;
                      if (!root) throw Error('missing plan');
                      expect(work(root)).toBeLessThan(size * 25);
                    }
                  }
                  return target.execute(q);
                };
              return Reflect.get(target, key, receiver);
            },
          }) as TenantTx;
          expect(await planSinkReceiptPrune(proxy, { now })).toEqual([]);
          expect(await planSinkReceiptPrune(proxy, { now, resume: true })).toEqual([]);
          expect(reads).toBe(4);
          await Promise.all(writes);
          expect(writes).toHaveLength(1);
          expect((await tx.execute(settings)).rows).toEqual([{ jit: 'on', nestloop: 'on' }]);
          expect((await tx.select().from(schema.sinks))[0]?.receiptsPrunedThrough).toEqual(
            new Date('2026-08-28'),
          );
          expect(
            (await tx.execute<{ n: number }>(sql`select count(*)::int n from sink_event_receipts`))
              .rows[0]?.n,
          ).toBe(size);
          throw rollback;
        }),
      ).rejects.toBe(rollback);
    }
  });

  it('keeps original settings for new and genuinely tiny sinks', async () => {
    for (const f of [empty, tiny])
      await t.db.tenant(f.ws, async (tx) => {
        let adjusted = false;
        const proxy = new Proxy(tx, {
          get(target, key, receiver) {
            if (key === 'execute')
              return (q: string | SQLWrapper) => {
                adjusted ||= text(q).includes('set_config(');
                return target.execute(q);
              };
            return Reflect.get(target, key, receiver);
          },
        }) as TenantTx;
        expect(await planSinkReceiptPrune(proxy, { now, resume: true })).toEqual([]);
        expect(adjusted).toBe(false);
      });
  });

  it.each(['floor', 'prunable'])(
    'restores settings and boundary after %s SQL failure',
    async (kind) => {
      await t.db.tenant(unseen.ws, async (tx) => {
        await tx.execute(sql`set local jit=on;set local enable_nestloop=on`);
        await expect(
          tx.transaction(async (inner) => {
            const tenant = Object.assign(inner, { workspaceId: unseen.ws }) as TenantTx;
            const broken = new Proxy(tenant, {
              get(target, key, receiver) {
                if (key === 'execute')
                  return (q: string | SQLWrapper) =>
                    target.execute(
                      text(q).includes(
                        kind === 'floor'
                          ? 'select e.created_at from outbound_events'
                          : 'select r.id from',
                      )
                        ? sql`select 1/0`
                        : q,
                    );
                return Reflect.get(target, key, receiver);
              },
            });
            await planSinkReceiptPrune(broken, { now, resume: true });
          }),
        ).rejects.toMatchObject({ cause: { code: '22012' } });
        expect((await tx.execute(settings)).rows).toEqual([{ jit: 'on', nestloop: 'on' }]);
        expect((await tx.select().from(schema.sinks))[0]?.receiptsPrunedThrough).toBeNull();
      });
    },
  );
});
