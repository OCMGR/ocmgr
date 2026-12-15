/** Opt-in: DATABASE_PERFORMANCE_BENCHMARK=1 records healthy rare-filter and
 * late-cursor plans at 50k members in $TMPDIR/ocmgr-sink-backfill-profile.json. */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schema, type TenantTx } from '@ocmgr/db';
import { type SQLWrapper, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { backfillSinkPage } from '../src/sinks/backfill.js';

async function seed(t: TestDatabase, size: number) {
  const ws = await seedWorkspace(t.system);
  await t.db.tenant(ws, async (tx) => {
    const connectionId = await seedConnection(tx);
    await tx.execute(
      sql`insert into members(id)select gen_random_uuid()from generate_series(1,${size})`,
    );
    await tx.execute(sql`insert into member_profiles(member_id,attrs)
      select id,jsonb_build_object('name','Selected','company',case when row_number()over(order by id)>${size - 10} then 'Rare' else 'Common' end)from members`);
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
}
async function matrix(size: number, benchmark: boolean) {
  const t = await freshDatabase();
  const results: unknown[] = [];
  try {
    await t.superuser.query(
      'alter table members set(autovacuum_enabled=false);alter table member_profiles set(autovacuum_enabled=false)',
    );
    const current = await seed(t, size);
    await t.superuser.query('analyze members;analyze member_profiles;analyze sinks');
    for (const statistics of ['current', 'unseen'] as const) {
      const ws = statistics === 'current' ? current : await seed(t, size);
      await t.db.tenant(ws, async (tx) => {
        const [sink] = await tx.select().from(schema.sinks);
        if (!sink) throw new Error('missing sink');
        const lateCursor = (
          await tx.execute<{ id: string }>(
            sql`select id from members order by id offset ${size * 0.9 - 1} limit 1`,
          )
        ).rows[0]?.id;
        if (!lateCursor) throw new Error('missing cursor');
        for (const scope of ['broad-late', 'rare-first', 'rare-late', 'unfiltered'] as const) {
          const rare = scope.startsWith('rare');
          const cursor = scope.endsWith('late') ? lateCursor : null;
          const filter =
            scope === 'unfiltered'
              ? {}
              : {
                  filter: {
                    field: rare ? 'contact.company' : 'contact.name',
                    op: 'contains',
                    value: rare ? 'Rare' : 'Selected',
                  },
                };
          const expected = (
            await tx.execute<{
              id: string;
            }>(sql`select member_id as id from member_profiles
            where ${cursor ? sql`member_id>${cursor}::uuid` : sql`true`} ${rare ? sql`and attrs->>'company'='Rare'` : sql``}order by member_id limit 500`)
          ).rows.map((r) => r.id);
          for (const variant of benchmark ? (['before', 'after'] as const) : (['after'] as const))
            for (
              let sample = 0;
              sample < (benchmark && !(statistics === 'unseen' && variant === 'before') ? 3 : 1);
              sample++
            ) {
              const rollback = new Error('rollback sample');
              const statements: string[] = [];
              let ms = 0;
              let failure: unknown;
              try {
                await tx.transaction(async (inner) => {
                  if (benchmark) await inner.execute(sql`set local statement_timeout='4s'`);
                  await inner.execute(
                    sql`update sinks set filter=${JSON.stringify(filter)}::jsonb,backfill_cursor=${cursor}::uuid where id=${sink.id}::uuid`,
                  );
                  const tenant = Object.assign(inner, { workspaceId: ws }) as TenantTx;
                  const measured = new Proxy(tenant, {
                    get(target, property, receiver) {
                      if (property === 'execute')
                        return (query: string | SQLWrapper) => {
                          const text =
                            typeof query === 'string'
                              ? query
                              : new PgDialect().sqlToQuery(query.getSQL()).sql;
                          statements.push(text);
                          if (variant === 'before' && text.includes('explain (format json)'))
                            return Promise.resolve({ rows: [] });
                          return target.execute(query);
                        };
                      return Reflect.get(target, property, receiver);
                    },
                  });
                  const start = performance.now();
                  const page = await backfillSinkPage(measured, sink.id, {
                    pageSize: 1000,
                    cursor: '00000000-0000-4000-8000-000000000000',
                  });
                  ms = performance.now() - start;
                  expect(page.deliveries.map((r) => r.memberId)).toEqual(expected);
                  expect(page.subjects).toBe(expected.length);
                  expect(page.enqueued).toBe(expected.length);
                  expect(page.done).toBe(expected.length < 500);
                  expect(page.cursor).toBe(expected.length < 500 ? null : expected.at(-1));
                  if (variant === 'after') {
                    const pageSql = statements.find((q) =>
                      q.includes("select m.id, m.status = 'tombstone' as retired from"),
                    );
                    if (!pageSql) throw new Error('missing page query');
                    expect(pageSql.includes('left join lateral')).toBe(
                      statistics === 'unseen' && scope !== 'unfiltered',
                    );
                    expect(
                      statements.filter((q) => q.includes('explain (format json)')),
                    ).toHaveLength(scope === 'unfiltered' ? 0 : 1);
                    expect(statements.filter((q) => q.includes('workspace_sample'))).toHaveLength(
                      statistics === 'unseen' && scope !== 'unfiltered' ? 1 : 0,
                    );
                  }
                  // Re-delivery of the same page/run cannot create a second copy.
                  await inner.execute(
                    sql`update sinks set backfill_cursor=${cursor}::uuid,backfill_completed_at=null where id=${sink.id}::uuid`,
                  );
                  const replay = await backfillSinkPage(measured, sink.id, { run: page.run });
                  expect(replay.enqueued).toBe(0);
                  expect(replay.deliveries).toEqual([]);
                  throw rollback;
                });
              } catch (error) {
                failure = error;
              }
              if (failure !== rollback) {
                const cause = failure instanceof Error ? failure.cause : undefined;
                if (
                  benchmark &&
                  variant === 'before' &&
                  typeof cause === 'object' &&
                  cause !== null &&
                  'code' in cause &&
                  cause.code === '57014'
                ) {
                  results.push({ statistics, scope, variant, sample, timeoutMs: 4000 });
                  break;
                }
                throw failure;
              }
              results.push({ statistics, scope, variant, sample, ms });
            }
        }
      });
    }
    if (benchmark)
      writeFileSync(
        join(tmpdir(), 'ocmgr-sink-backfill-profile.json'),
        JSON.stringify(results, null, 2),
      );
  } finally {
    await t.close();
  }
}
describe.skipIf(databaseUrl() === null)('sink backfill profile plans', () => {
  it('preserves exact keyset pages, filtering and replay while bounding stale profile lookups', async () =>
    await matrix(5000, false));
  it.skipIf(process.env.DATABASE_PERFORMANCE_BENCHMARK !== '1')(
    'records 50k healthy rare-filter and late-cursor controls',
    async () => await matrix(50000, true),
  );
});
