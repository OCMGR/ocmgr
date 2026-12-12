/**
 * The rebuild's zero-count UPDATE is a whole-workspace anti join
 * on a full rebuild and a scoped one on every incremental refresh.
 *
 * An uncorrelated `o.id not in (select organisation_id from
 * organisation_members)` would read every membership in the workspace on
 * each incremental refresh (every profile recompute, every erasure).
 * Postgres hashes a `NOT IN` subplan only while its estimated size fits
 * `hash_mem` (rows × 40 bytes against work_mem × hash_mem_multiplier, about
 * 210,000 memberships at the 4 MB default); past that it rescans the
 * materialised list once per organisation, which is quadratic. Healthy
 * statistics estimate the tenant's own membership count, so it is exactly the
 * large, well-analysed community that crosses it. The benchmark below lowers
 * `work_mem` to reach the same plan at fixture scale.
 *
 * The correlated NOT EXISTS reads only the scoped organisations' rows, and the
 * full rebuild's statement goes behind the same estimate-and-witness guard as
 * the orphan delete beside it (ADR 0039), which is what keeps the
 * anti join from becoming a per-organisation scan under unseen statistics.
 */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TenantTx } from '@ocmgr/db';
import { type SQLWrapper, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { rebuildOrganisations } from '../src/organisations.js';

const tables = [
  'members',
  'identities',
  'observations',
  'organisations',
  'organisation_members',
  'organisation_tags',
  'tags',
];
/** Bounds on the plan Postgres picks run only in the benchmark tier (ADR 0039). */
const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const ORGS = 600;
const PER = 10;
const text = (q: SQLWrapper) => new PgDialect().sqlToQuery(q.getSQL()).sql;
const ZERO = 'set member_count = 0';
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

describe.skipIf(databaseUrl() === null)('organisation zero-count update', () => {
  let t: TestDatabase;
  const results: unknown[] = [];
  beforeAll(async () => {
    t = await freshDatabase();
    await t.superuser.query(
      tables.map((x) => `alter table ${x} set (autovacuum_enabled = false)`).join(';'),
    );
  });
  afterAll(async () => {
    writeFileSync(
      join(tmpdir(), 'ocmgr-organisation-zero-count.json'),
      JSON.stringify(results, null, 2),
    );
    await t?.close();
  });

  /** ORGS derived companies of PER members each, plus a tagged one nobody is in. */
  async function seed(statistics: 'healthy' | 'unseen') {
    if (statistics === 'unseen')
      await t.superuser.query(tables.map((x) => `analyze ${x}`).join(';'));
    const ws = await seedWorkspace(t.system);
    const member = await t.db.tenant(ws, async (tx) => {
      const conn = await seedConnection(tx);
      const run = await seedIngestRun(tx, conn);
      await tx.execute(sql`update connections set config = '{}'::jsonb where id = ${conn}::uuid`);
      await tx.execute(sql`with m as (insert into members(id) select gen_random_uuid() from generate_series(1, ${ORGS * PER}) returning id)
        insert into identities(connection_id, source_kind, external_id, member_id)
        select ${conn}::uuid, 'github', id::text, id from m`);
      await tx.execute(sql`insert into observations(identity_id, field, value, value_norm, verified, observed_at, ingest_run_id)
        select i.id, 'email', v.e, v.e, true, now(), ${run}::uuid
        from (select id, row_number() over (order by id) as n from identities) i
        cross join lateral (select i.id::text || '@o' || (i.n % ${ORGS}) || '.example' as e) v`);
      await rebuildOrganisations(tx, 'all', { evaluateSegments: false });
      await tx.execute(sql`with g as (insert into organisations(key, kind, name, domain, member_count)
          values ('domain:gone.example', 'email_domain', 'Gone', 'gone.example', 7) returning id),
        tg as (insert into tags(name) values ('customer') returning id)
        insert into organisation_tags(organisation_id, tag_id) select g.id, tg.id from g, tg`);
      return (await tx.execute<{ id: string }>(sql`select id from members order by id limit 1`))
        .rows[0]?.id as string;
    });
    if (statistics === 'healthy')
      await t.superuser.query(tables.map((x) => `analyze ${x}`).join(';'));
    return { ws, member };
  }

  async function measure(
    ws: string,
    scope: 'all' | string[],
    options: { workMem?: string } = {},
  ): Promise<{ statement: string; work: number; nestloop: string }> {
    let seen: { statement: string; work: number; nestloop: string } | undefined;
    await t.db.tenant(ws, async (tx) => {
      if (options.workMem)
        await tx.execute(sql`select set_config('work_mem', ${options.workMem}, true)`);
      const proxy = new Proxy(tx, {
        get(target, key, receiver) {
          if (key !== 'execute') return Reflect.get(target, key, receiver);
          return async (q: SQLWrapper) => {
            const statement = typeof q === 'string' ? q : text(q);
            if (statement.includes(ZERO)) {
              const [setting] = (
                await target.execute<{ nestloop: string }>(
                  sql`select current_setting('enable_nestloop') as nestloop`,
                )
              ).rows;
              await target.execute(sql`savepoint zero_count_measure`);
              const explained = await target.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
                sql`explain (analyze, buffers, format json) ${q.getSQL()}`,
              );
              await target.execute(sql`rollback to savepoint zero_count_measure`);
              const root = explained.rows[0]?.['QUERY PLAN'][0];
              if (!root) throw new Error('Missing zero-count plan');
              seen = { statement, work: work(root.Plan), nestloop: setting?.nestloop ?? '?' };
            }
            return target.execute(q as never);
          };
        },
      }) as TenantTx;
      await rebuildOrganisations(proxy, scope, { evaluateSegments: false });
      // A tagged organisation nobody is in is kept, and said to be empty.
      if (scope === 'all')
        expect(
          (
            await tx.execute(
              sql`select member_count from organisations where key = 'domain:gone.example'`,
            )
          ).rows,
        ).toEqual([{ member_count: 0 }]);
    });
    if (!seen) throw new Error('The zero-count update did not run');
    return seen;
  }

  it('reads only its own organisations on an incremental refresh', async () => {
    const { ws, member } = await seed('healthy');
    const r = await measure(ws, [member]);
    results.push({ case: 'incremental, healthy', work: r.work });
    // The statement's shape is the deterministic half: correlated to `o`.
    expect(r.statement).toMatch(
      /not exists \(select 1 from "organisation_members" om\s+where om\.organisation_id = o\.id\)/,
    );
    expect(r.statement).not.toMatch(/not in \(select/);
    if (benchmark) expect(r.work).toBeLessThan(1_000);
  });

  it('runs the full rebuild behind the orphan guard only when statistics are disproved', async () => {
    for (const statistics of ['healthy', 'unseen'] as const) {
      const { ws } = await seed(statistics);
      const r = await measure(ws, 'all');
      results.push({ case: `full, ${statistics}`, work: r.work, nestloop: r.nestloop });
      expect(r.nestloop).toBe(statistics === 'unseen' ? 'off' : 'on');
      if (benchmark) expect(r.work).toBeLessThan(4 * ORGS * (PER + 1) + 1_000);
    }
  });

  // `NOT IN` past hash_mem rescans the materialised list for every organisation.
  it.skipIf(!benchmark)('stays linear when the memberships do not fit hash_mem', async () => {
    const { ws } = await seed('healthy');
    const r = await measure(ws, 'all', { workMem: '64kB' });
    results.push({ case: 'full, healthy, 64kB work_mem', work: r.work });
    expect(r.work).toBeLessThan(4 * ORGS * (PER + 1) + 1_000);
  });
});
