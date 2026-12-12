import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TenantTx } from '@ocmgr/db';
import { type SQLWrapper, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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
  'activity_events',
  'organisations',
  'organisation_members',
  'connections',
];
/**
 * Thresholds on the plan Postgres picks, and wall-clock statement timeouts,
 * run only here: on a loaded runner or another Postgres minor they can flake
 * without anything being wrong. Results, the recovery decision and
 * restoration are asserted in the default suite regardless.
 */
const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const text = (q: string | SQLWrapper) =>
  typeof q === 'string' ? q : new PgDialect().sqlToQuery(q.getSQL()).sql;
const settings = sql`select current_setting('jit')as jit,current_setting('enable_nestloop')as nestloop`;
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
describe.skipIf(databaseUrl() === null)('organisation recount plan recovery', () => {
  let t: TestDatabase;
  const results: unknown[] = [];
  async function seed(count = 1000, prebuilt = true, email = false) {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const conn = await seedConnection(tx);
      const run = await seedIngestRun(tx, conn);
      await tx.execute(
        sql`update connections set config=${JSON.stringify(email ? {} : { org: 'acme' })}::jsonb where id=${conn}::uuid`,
      );
      await tx.execute(
        sql`with m as(insert into members(id)select gen_random_uuid()from generate_series(1,${count})returning id)insert into identities(connection_id,source_kind,external_id,member_id,first_seen,last_seen)select ${conn}::uuid,'github',id::text,id,now()-interval '10 days',now()from m`,
      );
      await tx.execute(
        sql`insert into activity_events(connection_id,external_id,identity_id,type,occurred_at)select ${conn}::uuid,i.id::text||':'||n,i.id,'comment',now()from identities i cross join generate_series(1,5)n`,
      );
      if (email) {
        await tx.execute(sql`insert into observations(identity_id,field,value,value_norm,verified,observed_at,ingest_run_id)
          select i.id,'email',i.id::text||'@acme.example',i.id::text||'@acme.example',true,now(),${run}::uuid from identities i`);
        await tx.execute(sql`insert into observations(identity_id,field,value,value_norm,verified,observed_at,ingest_run_id)
          select i.id,'title','Title'||n,'title'||n,false,now(),${run}::uuid from identities i cross join generate_series(1,10)n`);
      }
      if (!email) {
        await tx.execute(sql`insert into piece_store(connection_id,key,value)
          values(${conn}::uuid,'github:membershipEvidenceOrg','"acme"'::jsonb)`);
        await tx.execute(sql`insert into observations(identity_id,field,value,value_norm,verified,observed_at,ingest_run_id)
          select i.id,'github_org','acme','acme',true,now(),${run}::uuid from identities i`);
      }
      if (prebuilt && count) {
        await tx.execute(
          sql`insert into organisations(key,kind,name,github_login,domain)values(${email ? 'domain:acme.example' : 'github:acme'},${email ? 'email_domain' : 'github_org'},'acme',${email ? null : 'acme'},${email ? 'acme.example' : null})`,
        );
        await tx.execute(
          sql`insert into organisation_members(organisation_id,member_id,first_seen,last_seen)select o.id,i.member_id,i.first_seen,i.last_seen from organisations o cross join identities i`,
        );
      }
    });
    return ws;
  }
  async function mixed(allStale = false) {
    await t.superuser.query(tables.map((x) => `analyze ${x}`).join(';'));
    const ws = await seed(1000, true, true);
    if (!allStale)
      await t.superuser.query('analyze members;analyze organisations;analyze organisation_members');
    return ws;
  }
  beforeAll(async () => {
    t = await freshDatabase();
    await t.superuser.query(
      tables.map((x) => `alter table ${x} set(autovacuum_enabled=false)`).join(';'),
    );
    await seed();
  });
  afterAll(async () => {
    writeFileSync(
      join(tmpdir(), 'ocmgr-organisation-rebuild-performance.json'),
      JSON.stringify(results, null, 2),
    );
    await t?.close();
  });
  it.each([
    'current',
    'all stale',
    'related stale',
    'email current',
    'email related stale',
    'email observations stale',
    'email identities stale',
  ] as const)(
    'preserves full, replay, slice and departure counts with %s statistics',
    async (state) => {
      await t.superuser.query(tables.map((x) => `analyze ${x}`).join(';'));
      const email = state.startsWith('email');
      const ws = await seed(1000, true, email);
      if (state === 'email observations stale' || state === 'email identities stale')
        await t.superuser.query(
          tables
            .filter(
              (x) => x !== (state === 'email observations stale' ? 'observations' : 'identities'),
            )
            .map((x) => `analyze ${x}`)
            .join(';'),
        );
      if (state === 'current' || state === 'email current')
        await t.superuser.query(tables.map((x) => `analyze ${x}`).join(';'));
      if (state === 'related stale' || state === 'email related stale')
        await t.superuser.query(
          'analyze members;analyze organisations;analyze organisation_members',
        );
      await t.db.tenant(ws, async (tx) => {
        // A wall-clock limit flakes on a loaded runner: benchmark only.
        if (benchmark) await tx.execute(sql`set local statement_timeout='5000ms'`);
        await tx.execute(sql`set local jit=on;set local enable_nestloop=on`);
        const ids = (
          await tx.execute<{ id: string }>(sql`select id from members order by id limit 100`)
        ).rows.map((r) => r.id);
        const proxy = new Proxy(tx, {
          get(target, key, receiver) {
            if (key === 'execute')
              return async (q: string | SQLWrapper) => {
                if (
                  [
                    'with affected as materialized',
                    'select distinct key, kind, domain, github_login',
                    'with derived as materialized',
                  ].some((part) => text(q).includes(part)) &&
                  typeof q !== 'string'
                ) {
                  const explained = await target.execute<{
                    'QUERY PLAN': { Plan: Plan; 'Execution Time': number }[];
                  }>(sql`explain(analyze,buffers,format json) ${q.getSQL()}`);
                  const root = explained.rows[0]?.['QUERY PLAN'][0];
                  if (!root) throw Error('Missing count plan');
                  // The bound is on the plan Postgres picks: benchmark only.
                  if (benchmark) expect(work(root.Plan)).toBeLessThan(250000);
                  results.push({
                    state,
                    planStatement: text(q).trim().slice(0, 60),
                    planMs: root['Execution Time'],
                    work: work(root.Plan),
                  });
                }
                const started = performance.now();
                const result = await target.execute(q);
                results.push({
                  state,
                  statement: text(q).trim(),
                  statementMs: performance.now() - started,
                });
                return result;
              };
            return Reflect.get(target, key, receiver);
          },
        }) as TenantTx;
        for (const [index, scope] of (['all', 'all', ids] as const).entries()) {
          const calls = vi.spyOn(tx, 'execute');
          const start = performance.now();
          const result = await rebuildOrganisations(proxy, scope, { evaluateSegments: false });
          const queries = calls.mock.calls.map(([q]) => text(q));
          calls.mockRestore();
          results.push({
            state,
            scope: typeof scope === 'string' ? scope : 'slice',
            ms: performance.now() - start,
          });
          expect(result).toEqual({
            organisations: 1,
            memberships: typeof scope === 'string' ? 1000 : 100,
            removed: 0,
          });
          expect(queries.some((q) => q.includes("set_config('enable_nestloop','off'"))).toBe(
            !['current', 'email current', 'email observations stale'].includes(state),
          );
          expect((await tx.execute(settings)).rows).toEqual([{ jit: 'on', nestloop: 'on' }]);
          expect(
            (
              await tx.execute(
                sql`select member_count,activity_90d,source_counts,new_members_12w,prev_members_12w from organisations`,
              )
            ).rows,
          ).toEqual([
            {
              member_count: 1000,
              activity_90d: 5000,
              source_counts: { github: 1000 },
              new_members_12w: 1000,
              prev_members_12w: 0,
            },
          ]);
          expect(
            (
              await tx.execute(
                sql`select topic from outbound_events where topic like 'organisation.%'`,
              )
            ).rows,
          ).toEqual([{ topic: 'organisation.updated' }]);
          if (index === 0) await tx.execute(sql`update organisations set employees=123`);
        }
        for (const scope of ['all', ids] as const) {
          const started = performance.now();
          await rebuildOrganisations(tx, scope, { evaluateSegments: false });
          results.push({
            state,
            actualScope: typeof scope === 'string' ? 'all' : 'slice',
            actualHelperMs: performance.now() - started,
          });
        }
        if (email)
          await tx.execute(
            sql`update members set status='tombstone',merged_into=(select id from members where not(id=any(${sql.param(ids)}::uuid[]))limit 1) where id=any(${sql.param(ids)}::uuid[])`,
          );
        else await tx.execute(sql`update connections set config='{}'::jsonb`);
        expect(
          (await rebuildOrganisations(proxy, ids, { evaluateSegments: false })).memberships,
        ).toBe(0);
        expect(
          (
            await tx.execute(
              sql`select member_count,activity_90d,source_counts,employees from organisations`,
            )
          ).rows,
        ).toEqual([
          {
            member_count: 900,
            activity_90d: 4500,
            source_counts: { github: 900 },
            employees: 123,
          },
        ]);
        expect(
          (
            await tx.execute(
              sql`select count(*)::int n from outbound_events where topic='organisation.updated'`,
            )
          ).rows[0]?.n,
        ).toBe(2);
        expect((await tx.execute(settings)).rows).toEqual([{ jit: 'on', nestloop: 'on' }]);
      });
    },
  );
  it.each([
    [false, 'on', 'on'],
    [false, 'on', 'off'],
    [false, 'off', 'on'],
    [false, 'off', 'off'],
    [true, 'on', 'on'],
    [true, 'on', 'off'],
    [true, 'off', 'on'],
    [true, 'off', 'off'],
  ] as const)(
    'restores settings with allStale=%s jit=%s/nestloop=%s before snapshots and cleanup',
    async (allStale, jit, nestloop) => {
      const ws = await mixed(allStale);
      await t.db.tenant(ws, async (tx) => {
        await tx.execute(
          sql`select set_config('jit',${jit},true),set_config('enable_nestloop',${nestloop},true)`,
        );
        let checked = false;
        const proxy = new Proxy(tx, {
          get(target, key, receiver) {
            if (key === 'execute')
              return async (q: string | SQLWrapper) => {
                if (text(q).includes('select o.id, o.key, o.kind')) {
                  expect((await target.execute(settings)).rows).toEqual([{ jit, nestloop }]);
                  checked = true;
                }
                // The full rebuild's orphan delete and zero-count update are
                // guarded: recovered only when the estimate is disproved.
                if (
                  text(q).includes('delete from "organisations" o') ||
                  text(q).includes('set member_count = 0')
                )
                  expect((await target.execute(settings)).rows).toEqual([
                    allStale ? { jit: 'off', nestloop: 'off' } : { jit, nestloop },
                  ]);
                return target.execute(q);
              };
            return Reflect.get(target, key, receiver);
          },
        }) as TenantTx;
        await rebuildOrganisations(proxy, 'all', { evaluateSegments: false });
        expect(checked).toBe(true);
        expect((await tx.execute(settings)).rows).toEqual([{ jit, nestloop }]);
      });
    },
  );
  it.each(['derivation', 'membership', 'count'] as const)(
    'preserves %s SQL failure and savepoint rollback of settings and membership writes',
    async (phase) => {
      const ws = await mixed(true);
      await t.db.tenant(ws, async (tx) => {
        await tx.execute(sql`set local jit=on;set local enable_nestloop=on`);
        await expect(
          tx.transaction(async (inner) => {
            const tenant = Object.assign(inner, { workspaceId: ws }) as TenantTx;
            const broken = new Proxy(tenant, {
              get(target, key, receiver) {
                if (key === 'execute')
                  return async (q: string | SQLWrapper) => {
                    if (
                      text(q).includes(
                        phase === 'count'
                          ? 'with affected as materialized'
                          : phase === 'membership'
                            ? 'with derived as materialized'
                            : 'select distinct key, kind, domain, github_login',
                      )
                    ) {
                      expect((await target.execute(settings)).rows).toEqual([
                        { jit: 'off', nestloop: 'off' },
                      ]);
                      return target.execute(sql`select 1/0`);
                    }
                    return target.execute(q);
                  };
                return Reflect.get(target, key, receiver);
              },
            });
            await rebuildOrganisations(broken, 'all', { evaluateSegments: false });
          }),
        ).rejects.toMatchObject({ cause: { code: '22012' } });
        expect((await tx.execute(settings)).rows).toEqual([{ jit: 'on', nestloop: 'on' }]);
        expect(
          (await tx.execute(sql`select count(*)::int n from organisation_members`)).rows[0]?.n,
        ).toBe(1000);
        expect(
          (await tx.execute(sql`select member_count from organisations`)).rows[0]?.member_count,
        ).toBe(0);
        expect(
          (await tx.execute(sql`select count(*)::int n from outbound_events`)).rows[0]?.n,
        ).toBe(0);
      });
    },
  );
  it.each([0, 1])('keeps genuine %i-member tenants on normal plans', async (count) => {
    const ws = await seed(count, false);
    await t.db.tenant(ws, async (tx) => {
      const calls = vi.spyOn(tx, 'execute');
      await rebuildOrganisations(tx, 'all', { evaluateSegments: false });
      const queries = calls.mock.calls.map(([q]) => text(q));
      calls.mockRestore();
      // Planner overrides only: the fences record their mode with set_config too.
      expect(queries.some((q) => /set_config\('(enable_nestloop|jit)'/.test(q))).toBe(false);
      if (count === 0)
        expect(
          queries
            .filter((q) => q.includes('organisation_relation_sample'))
            .every((q) => q.includes('from "identities"')),
        ).toBe(true);
    });
  });
  it('does not probe unrelated organisations for an unaffiliated slice or an empty scope', async () => {
    const ws = await mixed();
    await t.db.tenant(ws, async (tx) => {
      const ids = (
        await tx.execute<{ id: string }>(sql`insert into members default values returning id`)
      ).rows.map((r) => r.id);
      for (const scope of [ids, []]) {
        const calls = vi.spyOn(tx, 'execute');
        await rebuildOrganisations(tx, scope, { evaluateSegments: false });
        const queries = calls.mock.calls.map(([q]) => text(q));
        calls.mockRestore();
        expect(queries.filter((q) => q.includes('explain (format json)'))).toHaveLength(
          scope.length === 0 ? 0 : 2,
        );
        expect(
          queries
            .filter((q) => q.includes('organisation_relation_sample'))
            .every((q) => q.includes('from "identities"')),
        ).toBe(true);
      }
    });
  });
  /*
   * The full rebuild's cleanup deletes every unprotected orphan in the
   * workspace: the NOT EXISTS chain the hourly sweep runs. Under statistics
   * that have not seen the tenant, a nested loop can scan the tenant once per
   * organisation. Cleanup asks the sweep's own estimate and witness, and runs
   * without nested loops only when they are disproved.
   */
  it.each(['stale', 'current'] as const)(
    'guards the full rebuild orphan delete with %s statistics',
    async (statistics) => {
      const orphans = 3000;
      const cleanup = [...tables, 'organisation_tags', 'notes', 'organisation_aliases']
        .concat('organisation_custom_values')
        .map((x) => `analyze ${x}`)
        .join(';');
      await t.superuser.query(cleanup);
      const ws = await seed(1000, true);
      await t.db.tenant(ws, (tx) =>
        tx.execute(sql`insert into organisations(key,kind,name,domain)
          select 'domain:gone'||n||'.example','email_domain','Gone '||n,'gone'||n||'.example'
          from generate_series(1, ${orphans}) n`),
      );
      if (statistics === 'current') await t.superuser.query(cleanup);
      const seen = await t.db.tenant(ws, async (tx) => {
        await tx.execute(sql`set local jit=on;set local enable_nestloop=on`);
        const deletes: { jit: string; nestloop: string; work?: number }[] = [];
        const proxy = new Proxy(tx, {
          get(target, key, receiver) {
            if (key !== 'execute') return Reflect.get(target, key, receiver);
            return async (q: string | SQLWrapper) => {
              if (typeof q !== 'string' && text(q).includes('delete from "organisations" o')) {
                const [now] = (await target.execute<{ jit: string; nestloop: string }>(settings))
                  .rows;
                if (!now) throw Error('settings');
                let measured: number | undefined;
                if (benchmark) {
                  // EXPLAIN ANALYZE deletes: measure it, then undo it.
                  await target.execute(sql`savepoint orphan_plan`);
                  const [plan] = (
                    await target.execute<{ 'QUERY PLAN': [{ Plan: Plan }] }>(
                      sql`explain (analyze, format json) ${q.getSQL()}`,
                    )
                  ).rows;
                  await target.execute(sql`rollback to savepoint orphan_plan`);
                  const root = plan?.['QUERY PLAN'][0]?.Plan;
                  if (!root) throw Error('Missing delete plan');
                  measured = work(root);
                }
                deletes.push({ ...now, ...(measured === undefined ? {} : { work: measured }) });
              }
              return target.execute(q as never);
            };
          },
        }) as TenantTx;
        const result = await rebuildOrganisations(proxy, 'all', { evaluateSegments: false });
        return {
          result,
          deletes,
          after: (await tx.execute(settings)).rows,
          dissolved: (
            await tx.execute<{ n: number }>(
              sql`select count(*)::int n from outbound_events where topic='organisation.dissolved'`,
            )
          ).rows[0]?.n,
        };
      });
      expect(seen.result).toEqual({ organisations: 1, memberships: 1000, removed: orphans });
      expect(seen.dissolved).toBe(orphans);
      expect(seen.deletes).toHaveLength(1);
      expect(seen.deletes[0]).toMatchObject(
        statistics === 'stale' ? { jit: 'off', nestloop: 'off' } : { jit: 'on', nestloop: 'on' },
      );
      expect(seen.after).toEqual([{ jit: 'on', nestloop: 'on' }]);
      // Linear in the tenant: a few passes over 3,001 organisations and 1,000
      // memberships, not a scan of the tenant per organisation. The bound is
      // on the plan Postgres picks: benchmark only.
      if (benchmark) expect(seen.deletes[0]?.work).toBeLessThan(100_000);
      results.push({ orphanDelete: statistics, ...seen.deletes[0] });
    },
  );
  /*
   * A profile slice recounts its companies one account at a time, so turning
   * nested loops off cannot make it a hash join over every account and every
   * ninety days of activity in the workspace. The full rebuild keeps the hash
   * joins, and is the oracle here: a slice must leave each company exactly as
   * the full rebuild does — carriers left out of the sources, an erased twin's
   * activity left out, and no accounts or no activity counted as `{}` and 0.
   */
  it.each(['current', 'stale'] as const)(
    'recounts a slice exactly as the full rebuild does with %s statistics',
    async (statistics) => {
      await t.superuser.query(tables.map((x) => `analyze ${x}`).join(';'));
      const ws = await seedWorkspace(t.system);
      const counts = sql`select key, member_count, new_members_12w, prev_members_12w, first_seen,
        last_seen, source_counts, activity_90d from organisations order by key collate "C"`;
      const slice = await t.db.tenant(ws, async (tx) => {
        const gh = await seedConnection(tx, 'github');
        const sl = await seedConnection(tx, 'slack');
        const manual = await seedConnection(tx, 'github');
        await tx.execute(
          sql`update connections set config='{}'::jsonb where id in (${gh}::uuid, ${sl}::uuid)`,
        );
        await tx.execute(
          sql`update connections set name='manual', config='{}'::jsonb where id=${manual}::uuid`,
        );
        const run = await seedIngestRun(tx, gh);
        // a: 1–300, b: 301–597, c: 598–600, carried: 601–602 (carrier accounts only).
        await tx.execute(sql`create temp table seq on commit drop as
          select n, gen_random_uuid() id,
            case when n <= 300 then 'a' when n <= 597 then 'b' when n <= 600 then 'c' else 'carried' end co
          from generate_series(1, 602) n`);
        await tx.execute(sql`insert into members(id) select id from seq`);
        await tx.execute(sql`insert into identities(connection_id,source_kind,external_id,member_id,first_seen,last_seen)
          select ${gh}::uuid,'github'::source_kind,'gh'||n,id,now()-(n%150)*interval '1 day',now() from seq where n <= 600
          union all
          select ${sl}::uuid,'slack','sl'||n,id,now()-interval '3 days',now() from seq where n%3=0 and n <= 600
          union all
          select ${manual}::uuid,'github','manual:'||n,id,now()-interval '2 days',now() from seq where n%5=0 or n > 600`);
        await tx.execute(sql`insert into observations(identity_id,field,value,value_norm,verified,observed_at,ingest_run_id)
          select i.id,'email',v,v,true,now(),${run}::uuid from (
            select distinct on (s.n) i.id, 'u'||s.n||'@'||s.co||'.example' v
            from seq s join identities i on i.member_id = s.id
            order by s.n, i.source_kind = 'slack', i.external_id like 'manual:%') i`);
        // Inside and outside ninety days; carriers' activity counts as the hash join counts it.
        await tx.execute(sql`insert into activity_events(connection_id,external_id,identity_id,type,occurred_at)
          select i.connection_id, i.id::text||':'||g, i.id, 'comment', now() - (g * 40) * interval '1 day'
          from identities i join seq s on s.id = i.member_id
          cross join generate_series(0, 3) g where s.n <= 600`);
        const [twin] = (
          await tx.execute<{ id: string }>(
            sql`select i.id from identities i join seq s on s.id=i.member_id where s.n=6 and i.source_kind='slack'`,
          )
        ).rows;
        await tx.execute(sql`insert into audit_events(action,actor_type,subjects)
          select 'member.redacted','system',jsonb_build_object('memberId',id::text,'twinIdentityIds',jsonb_build_array(${twin?.id}::text))
          from seq where n = 4`);
        return (
          await tx.execute<{ id: string }>(
            sql`select id from seq where n in (1, 301, 598, 601) order by n`,
          )
        ).rows.map((r) => r.id);
      });
      const full = await t.db.tenant(ws, async (tx) => {
        await rebuildOrganisations(tx, 'all', { evaluateSegments: false });
        return (await tx.execute(counts)).rows;
      });
      expect(full.map((r) => [r.key, r.member_count, r.source_counts, r.activity_90d])).toEqual([
        // 299: member 4 is erased. 100 slack, 60 carriers left out; the twin's activity too.
        ['domain:a.example', 299, { github: 299, slack: 100 }, 299 * 3 + 99 * 3 + 60 * 3],
        ['domain:b.example', 297, { github: 297, slack: 99 }, (297 + 99 + 59) * 3],
        ['domain:c.example', 3, { github: 3, slack: 1 }, (3 + 1 + 1) * 3],
        ['domain:carried.example', 2, {}, 0],
      ]);
      if (statistics === 'current')
        await t.superuser.query(tables.map((x) => `analyze ${x}`).join(';'));
      await t.db.tenant(ws, async (tx) => {
        await tx.execute(sql`set local jit=on;set local enable_nestloop=on`);
        await tx.execute(
          sql`update organisations set member_count=-1, activity_90d=-1, source_counts='{"stale":1}'::jsonb`,
        );
        let explained: { work: number; nestloop: string } | undefined;
        const proxy = new Proxy(tx, {
          get(target, key, receiver) {
            if (key !== 'execute') return Reflect.get(target, key, receiver);
            return async (q: string | SQLWrapper) => {
              if (typeof q !== 'string' && text(q).includes('with affected as materialized')) {
                const [now] = (await target.execute<{ nestloop: string }>(settings)).rows;
                if (benchmark) {
                  // Measured with nested loops off, as recovery runs it.
                  await target.execute(sql`savepoint recount_plan`);
                  await target.execute(
                    sql`select set_config('enable_nestloop','off',true),set_config('jit','off',true)`,
                  );
                  const [plan] = (
                    await target.execute<{ 'QUERY PLAN': [{ Plan: Plan }] }>(
                      sql`explain (analyze, format json) ${q.getSQL()}`,
                    )
                  ).rows;
                  await target.execute(sql`rollback to savepoint recount_plan`);
                  const root = plan?.['QUERY PLAN'][0]?.Plan;
                  if (!root) throw Error('Missing recount plan');
                  explained = { work: work(root), nestloop: now?.nestloop ?? '' };
                } else explained = { work: 0, nestloop: now?.nestloop ?? '' };
              }
              return target.execute(q as never);
            };
          },
        }) as TenantTx;
        // The three-member company alone: the bound below is on its plan.
        await rebuildOrganisations(proxy, [slice[2] as string], { evaluateSegments: false });
        expect(explained?.nestloop).toBe(statistics === 'stale' ? 'off' : 'on');
        // A few probes per account of three members (about 150 rows), not
        // the workspace's accounts and events (9,000–13,000). Benchmark only.
        if (benchmark) expect(explained?.work).toBeLessThan(500);
        results.push({ sliceRecount: statistics, ...explained });
        await rebuildOrganisations(tx, slice, { evaluateSegments: false });
        expect((await tx.execute(counts)).rows).toEqual(full);
        expect((await tx.execute(settings)).rows).toEqual([{ jit: 'on', nestloop: 'on' }]);
      });
    },
  );
});
