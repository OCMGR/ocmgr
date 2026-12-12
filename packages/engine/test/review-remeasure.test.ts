/**
 * Independent re-measurement of the database performance claims.
 * Opt-in: DATABASE_PERFORMANCE_BENCHMARK=1. Each scenario gets a fresh
 * database; "unseen" means statistics were gathered on an earlier tenant
 * and the measured tenant was seeded afterwards with autovacuum disabled.
 * Results: $TMPDIR/ocmgr-review-remeasure-<label>.json.
 */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, schema, type TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { listMembers } from '../src/members-list.js';
import { evaluateSegmentsFor } from '../src/segment-membership.js';
import { backfillSinkPage } from '../src/sinks/backfill.js';
import { sweepSinkEvents } from '../src/sinks/selection.js';
import { measurePool } from './measure-pool.js';

const label = process.env.REVIEW_LABEL ?? 'run';
const results: Record<string, unknown> = {};
const save = () =>
  writeFileSync(
    join(tmpdir(), `ocmgr-review-remeasure-${label}.json`),
    JSON.stringify(results, null, 2),
  );
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return Math.round((s[Math.floor(s.length / 2)] ?? Number.NaN) * 10) / 10;
};
const rollback = new Error('rollback sample');
/** Run `fn` in a savepoint that is always rolled back; returns its wall time. */
async function sample(tx: TenantTx, ws: string, fn: (tx: TenantTx) => Promise<void>) {
  let ms = 0;
  await expect(
    tx.transaction(async (inner) => {
      await inner.execute(sql`set local statement_timeout = '120s'`);
      const start = performance.now();
      await fn(Object.assign(inner, { workspaceId: ws }) as TenantTx);
      ms = performance.now() - start;
      throw rollback;
    }),
  ).rejects.toBe(rollback);
  return ms;
}
const quiet = async (t: TestDatabase, tables: string[]) =>
  t.superuser.query(tables.map((x) => `alter table ${x} set (autovacuum_enabled=false)`).join(';'));

describe.skipIf(databaseUrl() === null || process.env.DATABASE_PERFORMANCE_BENCHMARK !== '1')(
  'review re-measurement',
  () => {
    it('segment membership evaluation and automatic statuses, 2,000 of 50,000, unseen tenant', async () => {
      const t = await freshDatabase();
      try {
        await quiet(t, ['members', 'member_profiles', 'segment_memberships']);
        const size = 50000;
        const stride = size / 2000;
        const filter = { field: 'contact.company', op: 'is', value: 'Acme' } as const;
        const seed = async (statuses: boolean) => {
          const ws = await seedWorkspace(t.system);
          return t.db.tenant(ws, async (tx) => {
            await tx.execute(
              sql`insert into members(id) select gen_random_uuid() from generate_series(1,${size})`,
            );
            await tx.execute(sql`insert into member_profiles(member_id,attrs)
              select id,jsonb_build_object('company','Acme') from members`);
            await tx.insert(schema.segments).values({
              name: 'Acme',
              definition: { filter },
              ...(statuses
                ? { statuses: [{ key: 'active', label: 'Active', tone: 'neutral', filter }] }
                : {}),
            });
            const ids = (
              await tx.execute<{ id: string }>(
                sql`select id from (select id,row_number()over(order by id)n from members)m where n%${stride}=0 order by id`,
              )
            ).rows.map((r) => r.id);
            return { ws, ids };
          });
        };
        await seed(false);
        await t.superuser.query('analyze members; analyze member_profiles');
        for (const kind of ['membership', 'statuses'] as const) {
          const f = await seed(kind === 'statuses');
          const first: number[] = [];
          const replay: number[] = [];
          await t.db.tenant(f.ws, async (tx) => {
            for (let n = 0; n < 3; n++)
              await sample(tx, f.ws, async (inner) => {
                const a = performance.now();
                const entered = await evaluateSegmentsFor(inner, f.ids);
                first.push(performance.now() - a);
                expect(entered.entered).toHaveLength(2000);
                const b = performance.now();
                const again = await evaluateSegmentsFor(inner, f.ids);
                replay.push(performance.now() - b);
                expect(again.entered).toHaveLength(0);
              });
          });
          results[`segment-${kind}`] = {
            firstMs: median(first),
            replayMs: median(replay),
            first,
            replay,
          };
          save();
        }
      } finally {
        await t.close();
      }
    }, 900_000);

    it('profile-filtered sink sweep, 500 spread targets of 50,000, unseen tenant', async () => {
      const t = await freshDatabase();
      try {
        await quiet(t, ['members', 'member_profiles', 'outbound_events']);
        const size = 50000;
        const seed = async () => {
          const ws = await seedWorkspace(t.system);
          await t.db.tenant(ws, async (tx) => {
            const connectionId = await seedConnection(tx);
            await tx.execute(
              sql`insert into members(id) select gen_random_uuid() from generate_series(1,${size})`,
            );
            await tx.execute(
              sql`insert into member_profiles(member_id,attrs) select id,jsonb_build_object('name','Selected') from members`,
            );
            await tx.insert(schema.sinks).values({
              name: 'profile',
              kind: 'crm',
              mapping: 'hubspot',
              connectionId,
              enabled: true,
              topics: ['member.updated'],
              createdAt: new Date('2020-01-01'),
              filter: { filter: { field: 'contact.name', op: 'contains', value: 'Selected' } },
            });
            await tx.execute(sql`insert into outbound_events(topic,payload)
              select 'member.updated',jsonb_build_object('member_id',id)
              from (select id,row_number()over(order by id) n from members) m where n % ${size / 500} = 0`);
          });
          return ws;
        };
        await seed();
        await t.superuser.query(
          'analyze members; analyze member_profiles; analyze outbound_events; analyze sinks',
        );
        const ws = await seed();
        const ms: number[] = [];
        await t.db.tenant(ws, async (tx) => {
          for (let n = 0; n < 3; n++)
            ms.push(
              await sample(tx, ws, async (inner) => {
                expect(await sweepSinkEvents(inner)).toHaveLength(500);
              }),
            );
        });
        results['sink-sweep-profile-unseen'] = { ms: median(ms), samples: ms };
        save();
      } finally {
        await t.close();
      }
    }, 900_000);

    it('filtered sink backfill after the 90% cursor, 50,000 members, unseen tenant', async () => {
      const t = await freshDatabase();
      try {
        await quiet(t, ['members', 'member_profiles']);
        const size = 50000;
        const seed = async () => {
          const ws = await seedWorkspace(t.system);
          await t.db.tenant(ws, async (tx) => {
            const connectionId = await seedConnection(tx);
            await tx.execute(
              sql`insert into members(id) select gen_random_uuid() from generate_series(1,${size})`,
            );
            await tx.execute(
              sql`insert into member_profiles(member_id,attrs) select id,jsonb_build_object('name','Selected') from members`,
            );
            await tx.insert(schema.sinks).values({
              name: 'profile',
              kind: 'crm',
              mapping: 'hubspot',
              connectionId,
              enabled: true,
              verifiedAt: new Date(),
              topics: ['member.updated'],
              createdAt: new Date('2020-01-01'),
            });
          });
          return ws;
        };
        await seed();
        await t.superuser.query('analyze members; analyze member_profiles; analyze sinks');
        const ws = await seed();
        const ms: number[] = [];
        await t.db.tenant(ws, async (tx) => {
          const [sink] = await tx.select().from(schema.sinks);
          if (!sink) throw new Error('missing sink');
          const late = (
            await tx.execute<{ id: string }>(
              sql`select id from members order by id offset ${size * 0.9 - 1} limit 1`,
            )
          ).rows[0]?.id;
          const filter = { filter: { field: 'contact.name', op: 'contains', value: 'Selected' } };
          for (let n = 0; n < 3; n++)
            ms.push(
              await sample(tx, ws, async (inner) => {
                await inner.execute(
                  sql`update sinks set filter = ${JSON.stringify(filter)}::jsonb, backfill_cursor = ${late}::uuid where id = ${sink.id}::uuid`,
                );
                const page = await backfillSinkPage(inner, sink.id, { pageSize: 1000 });
                expect(page.deliveries.length).toBe(500);
              }),
            );
        });
        results['sink-backfill-late-unseen'] = { ms: median(ms), samples: ms };
        save();
      } finally {
        await t.close();
      }
    }, 900_000);

    it('profile-filtered member pages, 3,000 members / 300,000 events, unseen tenant', async () => {
      const t = await freshDatabase();
      try {
        await quiet(t, ['members', 'identities', 'activity_events', 'member_profiles']);
        const seed = async () => {
          const ws = await seedWorkspace(t.system);
          await t.db.tenant(ws, async (tx) => {
            const c = await seedConnection(tx);
            await tx.execute(sql`with seeded as (insert into members(id) select gen_random_uuid() from generate_series(1,3000) returning id)
              insert into identities(connection_id,source_kind,external_id,member_id) select ${c}::uuid,'github',id::text,id from seeded`);
            await tx.execute(sql`insert into member_profiles(member_id,attrs)
              select id,jsonb_build_object('name',case when row_number() over(order by id)<=10 then 'Selected' else 'Other' end) from members`);
            await tx.execute(sql`insert into activity_events(connection_id,external_id,identity_id,type,occurred_at)
              select ${c}::uuid,i.id::text||':'||n,i.id,'comment',now()-n*interval '1 hour' from identities i cross join generate_series(1,100) n`);
          });
          return ws;
        };
        await seed();
        await t.superuser.query(
          'analyze members; analyze identities; analyze activity_events; analyze member_profiles',
        );
        const ws = await seed();
        await t.db.tenant(ws, async (tx) => {
          for (const [name, options, total] of [
            ['name', { query: 'Selected', sort: 'name' }, 10],
            ['last_seen', { query: 'Selected', sort: 'last_seen' }, 10],
            ['empty-impact', { query: 'Absent', sort: 'impact' }, 0],
            ['empty-most_active', { query: 'Absent', sort: 'most_active' }, 0],
          ] as const) {
            const ms: number[] = [];
            for (let n = 0; n < 3; n++)
              ms.push(
                await sample(tx, ws, async (inner) => {
                  expect((await listMembers(inner, options)).total).toBe(total);
                }),
              );
            results[`member-page-unseen-${name}`] = { ms: median(ms), samples: ms };
            save();
          }
        });
      } finally {
        await t.close();
      }
    }, 900_000);

    it('ten selected members with histograms, 3,000 members / 300,000 events, analysed', async () => {
      const t = await freshDatabase();
      try {
        const ws = await seedWorkspace(t.system);
        await t.db.tenant(ws, async (tx) => {
          const c = await seedConnection(tx);
          await tx.execute(sql`with seeded as (insert into members(id) select gen_random_uuid() from generate_series(1,3000) returning id)
            insert into identities(connection_id,source_kind,external_id,member_id) select ${c}::uuid,'github',id::text,id from seeded`);
          await tx.execute(sql`insert into activity_events(connection_id,external_id,identity_id,type,occurred_at)
            select ${c}::uuid,i.id::text||':'||n,i.id,'comment',now()-n*interval '1 hour' from identities i cross join generate_series(1,100) n`);
        });
        for (const table of ['members', 'identities', 'activity_events'])
          await t.superuser.query(`vacuum analyze ${table}`);
        await t.db.tenant(ws, async (tx) => {
          const ids = (
            await tx.execute<{ id: string }>(sql`select id from members order by id limit 10`)
          ).rows.map((r) => r.id);
          for (const [name, include] of [
            ['histogram', ['activity']],
            ['count', []],
          ] as const) {
            const ms: number[] = [];
            for (let n = 0; n < 6; n++)
              ms.push(
                await sample(tx, ws, async (inner) => {
                  const page = await listMembers(inner, {
                    sort: 'most_active',
                    memberIds: ids,
                    ...(include.length ? { include: [...include] } : {}),
                  });
                  expect(page.total).toBe(10);
                }),
              );
            results[`selected-members-${name}`] = { ms: median(ms.slice(1)), samples: ms };
            save();
          }
        });
      } finally {
        await t.close();
      }
    }, 900_000);

    it('500 selected sink upserts: statements, delivery INSERTs and time', async () => {
      const t = await freshDatabase();
      try {
        const ws = await seedWorkspace(t.system);
        await t.db.tenant(ws, async (tx) => {
          const connectionId = await seedConnection(tx);
          await tx.insert(schema.sinks).values({
            name: 'bench',
            kind: 'crm',
            mapping: 'hubspot',
            connectionId,
            enabled: true,
            topics: ['member.updated'],
            createdAt: new Date('2020-01-01'),
          });
          await tx.execute(
            sql`insert into members(id) select gen_random_uuid() from generate_series(1,500)`,
          );
          await tx.execute(sql`insert into outbound_events(topic,payload)
            select 'member.updated', jsonb_build_object('member_id', id) from members`);
        });
        const measure = measurePool(t.pool);
        const db = createDb(measure.pool);
        const runs: { ms: number; statements: number; deliveryInserts: number }[] = [];
        for (let n = 0; n < 4; n++) {
          measure.statements.length = 0;
          const start = performance.now();
          await expect(
            db.tenant(ws, async (tx) => {
              expect(await sweepSinkEvents(tx)).toHaveLength(500);
              throw rollback;
            }),
          ).rejects.toBe(rollback);
          runs.push({
            ms: performance.now() - start,
            statements: measure.statements.length,
            deliveryInserts: measure.statements.filter((s) =>
              s.text.startsWith('insert into "sink_deliveries"'),
            ).length,
          });
        }
        const steady = runs.slice(1);
        results['sink-upserts-500'] = {
          ms: median(steady.map((r) => r.ms)),
          statements: steady[0]?.statements,
          deliveryInserts: steady[0]?.deliveryInserts,
          runs,
        };
        save();
      } finally {
        await t.close();
      }
    }, 900_000);
  },
);
