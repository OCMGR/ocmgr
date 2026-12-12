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
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createRoutingRule, createSegment, sweepSegmentRoutes } from '../src/index.js';

const text = (q: string | SQLWrapper) =>
  typeof q === 'string' ? q : new PgDialect().sqlToQuery(q.getSQL()).sql;
const settings = sql`select current_setting('jit')as jit,current_setting('enable_nestloop')as nestloop`;
interface Plan {
  'Actual Rows': number;
  'Relation Name'?: string;
  Alias?: string;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  Plans?: Plan[];
}
const nodes = (p: Plan): Plan[] => [p, ...(p.Plans ?? []).flatMap(nodes)];
const work = (p: Plan): number =>
  (p['Actual Rows'] +
    (p['Rows Removed by Filter'] ?? 0) +
    (p['Rows Removed by Join Filter'] ?? 0)) *
    p['Actual Loops'] +
  (p.Plans ?? []).reduce((n, c) => n + work(c), 0);
/**
 * Thresholds on the plan Postgres picks, and wall-clock statement timeouts,
 * run only here: on a loaded runner or another Postgres minor they can flake
 * without anything being wrong. Results, the recovery decision
 * and restoration are asserted in the default suite regardless.
 */
const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const size = benchmark ? Number(process.env.ROUTING_TEAM_BENCHMARK_SIZE ?? 16000) : 3000;
describe.skipIf(databaseUrl() === null)('routing domain-team event plans', () => {
  let t: TestDatabase;
  let current: string;
  let mixed: string;
  let unseen: string;
  const measurements: unknown[] = [];
  async function seed(count = size) {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx, 'slack');
      const run = await seedIngestRun(tx, c);
      const segment = await createSegment(tx, { name: 'Target' });
      await createRoutingRule(tx, {
        name: 'Route',
        eventTypes: ['segment.entered'],
        filter: { segment: 'Target', not_team: true },
        destinationConnectionId: c,
        destinationChannelId: 'C012345',
      });
      await tx
        .insert(schema.workspaceSettings)
        .values({ teamDomains: ['acme.example'] })
        .onConflictDoUpdate({
          target: schema.workspaceSettings.workspaceId,
          set: { teamDomains: ['acme.example'] },
        });
      await tx.execute(
        sql`with m as(insert into members(id)select gen_random_uuid()from generate_series(1,${count})returning id)insert into identities(connection_id,source_kind,external_id,member_id)select ${c}::uuid,(case when row_number()over(order by id)=6 then 'enrichment'else 'slack'end)::source_kind,row_number()over(order by id)::text,id from m`,
      );
      await tx.execute(
        sql`insert into observations(identity_id,ingest_run_id,field,value,value_norm,verified,observed_at)select id,${run}::uuid,'email',id::text||'@other.example',id::text||'@other.example',true,now()from identities`,
      );
      if (count > 10) {
        await tx.execute(
          sql`insert into observations(identity_id,ingest_run_id,field,value,value_norm,verified,observed_at,redacted_at)select id,${run}::uuid,(case when external_id='2' then 'commit_email' when external_id='5'then 'company'else 'email'end)::observation_field,'Staff@ACME.EXAMPLE','Staff@ACME.EXAMPLE',external_id<>'3',now(),case when external_id='4'then now()else null end from identities where external_id in('1','2','3','4','5','6')`,
        );
        await tx.execute(
          sql`with tag as(insert into tags(name)values('TeAm')returning id)insert into member_tags(member_id,tag_id)select i.member_id,t.id from identities i cross join tag t where i.external_id='7'`,
        );
        await tx.execute(
          sql`insert into member_profiles(member_id,attrs)select member_id,'{"email":"profile@acme.example"}'::jsonb from identities where external_id='9'`,
        );
      }
      if (count === 1)
        await tx.execute(
          sql`with tag as(insert into tags(name,deleted_at)values('team',now())returning id)insert into member_tags(member_id,tag_id)select i.member_id,t.id from identities i cross join tag t`,
        );
      await tx.execute(
        sql`insert into outbound_events(topic,payload,occurred_at)select 'segment.member_entered',jsonb_build_object('segment_id',${segment.id}::text,'member_id',id),clock_timestamp()from members order by id`,
      );
      await tx.execute(sql`insert into outbound_events(topic,payload,occurred_at)
        select 'segment.member_entered',jsonb_build_object('segment_id',gen_random_uuid()::text,'member_id',gen_random_uuid()),clock_timestamp()from generate_series(1,1000)`);
      // Neither an earlier transition nor another segment enters this rule's witness.
      await tx.execute(
        sql`insert into outbound_events(topic,payload,occurred_at)select 'segment.member_entered',jsonb_build_object('segment_id',${segment.id}::text,'member_id',id),now()-interval '7 days'from members limit 1`,
      );
    });
    return ws;
  }
  beforeAll(async () => {
    t = await freshDatabase();
    await t.superuser.query(
      ['members', 'identities', 'observations', 'outbound_events', 'deliveries']
        .map((n) => `alter table ${n} set(autovacuum_enabled=false)`)
        .join(';'),
    );
    current = await seed();
    await t.superuser.query(
      'analyze members;analyze identities;analyze observations;analyze outbound_events',
    );
    mixed = await seed();
    await t.superuser.query('analyze members;analyze outbound_events');
    unseen = await seed();
  });
  afterAll(async () => {
    writeFileSync(
      join(tmpdir(), 'ocmgr-routing-team-performance.json'),
      JSON.stringify(measurements, null, 2),
    );
    await t?.close();
  });
  async function rolledBack(ws: string, run: (tx: TenantTx) => Promise<void>) {
    const rollback = new Error('rollback fixture');
    try {
      await t.db.tenant(ws, async (tx) => {
        await run(tx);
        throw rollback;
      });
    } catch (error) {
      if (error !== rollback) throw error;
    }
  }
  it.each(['current', 'mixed', 'unseen'] as const)(
    'routes exact nonstaff events with %s statistics and bounded work',
    async (state) => {
      const ws = state === 'current' ? current : state === 'mixed' ? mixed : unseen;
      await rolledBack(ws, async (tx) => {
        // A wall-clock limit flakes on a loaded runner: benchmark only.
        if (benchmark) await tx.execute(sql`set local statement_timeout='4s'`);
        await tx.execute(sql`set local jit=on;set local enable_nestloop=on`);
        const excluded = new Set(
          (
            await tx.execute<{ member_id: string }>(
              sql`select member_id from identities where external_id in('1','2','6','7')`,
            )
          ).rows.map((r) => r.member_id),
        );
        const eligible = (
          await tx.execute<{ id: string; member_id: string }>(
            sql`select id,payload->>'member_id' as member_id from outbound_events where payload->>'segment_id'=(select segment_id::text from routing_rules limit 1)and occurred_at>=(select created_at from routing_rules limit 1)order by occurred_at,id`,
          )
        ).rows
          .filter((r) => !excluded.has(r.member_id))
          .map((r) => r.id);
        let pagePlan: { Plan: Plan; 'Execution Time': number; JIT?: unknown } | undefined;
        let hashPlan: typeof pagePlan;
        let jitPlan: typeof pagePlan;
        let planWall = 0;
        const proxy = new Proxy(tx, {
          get(target, key, receiver) {
            if (key === 'execute')
              return async (q: string | SQLWrapper) => {
                if (benchmark && text(q).includes('with picked as') && typeof q !== 'string') {
                  const started = performance.now();
                  for (const mode of ['normal', 'hash', 'jit']) {
                    const rollback = new Error('rollback explain writes');
                    try {
                      await target.transaction(async (inner) => {
                        if (mode === 'hash')
                          await inner.execute(sql`set local jit=off;set local enable_nestloop=off`);
                        if (mode === 'jit') await inner.execute(sql`set local jit=off`);
                        const explained = await inner.execute<{
                          'QUERY PLAN': { Plan: Plan; 'Execution Time': number; JIT?: unknown }[];
                        }>(sql`explain(analyze,buffers,format json) ${q.getSQL()}`);
                        const result = explained.rows[0]?.['QUERY PLAN'][0];
                        if (mode === 'hash') hashPlan = result;
                        else if (mode === 'jit') jitPlan = result;
                        else pagePlan = result;
                        throw rollback;
                      });
                    } catch (error) {
                      if (error !== rollback) throw error;
                    }
                  }
                  planWall = performance.now() - started;
                }
                return target.execute(q);
              };
            return Reflect.get(target, key, receiver);
          },
        }) as TenantTx;
        const calls = vi.spyOn(tx, 'execute');
        const start = performance.now();
        const first = await sweepSegmentRoutes(proxy);
        const ms = performance.now() - start - planWall;
        const queries = calls.mock.calls.map(([q]) => q);
        calls.mockRestore();
        expect(first).toHaveLength(500);
        expect((await tx.execute(settings)).rows).toEqual([{ jit: 'on', nestloop: 'on' }]);
        expect(
          (await tx.execute<{ event_id: string }>(sql`select event_id from deliveries`)).rows
            .map((r) => r.event_id)
            .sort(),
        ).toEqual(eligible.slice(0, 500).sort());
        const eventProbe = queries.find((q) =>
          text(q).includes('explain (format json) select oe.id'),
        );
        const estimated =
          eventProbe === undefined
            ? undefined
            : (await tx.execute<{ 'QUERY PLAN': { Plan: { 'Plan Rows': number } }[] }>(eventProbe))
                .rows[0]?.['QUERY PLAN'][0]?.Plan['Plan Rows'];
        expect(queries.some((q) => text(q).includes('rule_event_sample'))).toBe(
          estimated !== undefined,
        );
        const recovery = queries.some((q) =>
          text(q).includes("set_config('enable_nestloop','off'"),
        );
        if (benchmark) {
          if (!pagePlan || !hashPlan || !jitPlan) throw Error('Missing page plan');
          // The set-shaped team check is read once even on the unseen tenant.
          const addressReads = nodes(pagePlan.Plan).filter(
            (n) => n['Relation Name'] === 'observations' && n.Alias === 'tob',
          );
          expect(addressReads.length).toBeGreaterThan(0);
          for (const read of addressReads) expect(read['Actual Loops']).toBe(1);
          // The bound is on the plan Postgres picks: benchmark only.
          expect(work(pagePlan.Plan)).toBeLessThan(size * 100);
          measurements.push({
            state,
            estimated,
            recovery,
            ms,
            planMs: pagePlan['Execution Time'],
            work: work(pagePlan.Plan),
            jit: pagePlan.JIT,
            hashMs: hashPlan['Execution Time'],
            hashWork: work(hashPlan.Plan),
            jitOnlyMs: jitPlan['Execution Time'],
            jitOnlyWork: work(jitPlan.Plan),
          });
        }
        for (let n = 0; n < Math.ceil(size / 500); n++) {
          if ((await sweepSegmentRoutes(tx)).length === 0) break;
        }
        expect(
          (await tx.execute<{ event_id: string }>(sql`select event_id from deliveries`)).rows
            .map((r) => r.event_id)
            .sort(),
        ).toEqual([...eligible].sort());
        expect(await sweepSegmentRoutes(tx)).toEqual([]);
        expect((await tx.execute(settings)).rows).toEqual([{ jit: 'on', nestloop: 'on' }]);
      });
    },
  );
  it.each([
    ['on', 'on'],
    ['on', 'off'],
    ['off', 'on'],
    ['off', 'off'],
  ] as const)(
    'restores caller jit=%s/nestloop=%s on the new event recovery branch',
    async (jit, nestloop) => {
      await rolledBack(mixed, async (tx) => {
        await tx.execute(
          sql`select set_config('jit',${jit},true),set_config('enable_nestloop',${nestloop},true)`,
        );
        const calls = vi.spyOn(tx, 'execute');
        expect(await sweepSegmentRoutes(tx)).toHaveLength(500);
        const queries = calls.mock.calls.map(([q]) => text(q));
        calls.mockRestore();
        expect(queries.some((q) => q.includes('rule_event_sample'))).toBe(true);
        expect((await tx.execute(settings)).rows).toEqual([{ jit, nestloop }]);
      });
    },
  );
  it('rolls back settings and preserves the original SQL error after event recovery', async () => {
    await t.db.tenant(mixed, async (tx) => {
      await tx.execute(sql`set local jit=on;set local enable_nestloop=on`);
      await expect(
        tx.transaction(async (inner) => {
          const tenant = Object.assign(inner, { workspaceId: mixed }) as TenantTx;
          const broken = new Proxy(tenant, {
            get(target, key, receiver) {
              if (key === 'execute')
                return async (q: string | SQLWrapper) => {
                  if (text(q).includes('with picked as')) {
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
          await sweepSegmentRoutes(broken);
        }),
      ).rejects.toMatchObject({ cause: { code: '22012' } });
      expect((await tx.execute(settings)).rows).toEqual([{ jit: 'on', nestloop: 'on' }]);
      expect((await tx.execute(sql`select count(*)::int n from deliveries`)).rows[0]?.n).toBe(0);
    });
  });
  it.each([0, 1])('retains normal settings with %i eligible event candidates', async (count) => {
    const ws = await seed(count);
    await t.db.tenant(ws, async (tx) => {
      const calls = vi.spyOn(tx, 'execute');
      expect(await sweepSegmentRoutes(tx)).toHaveLength(count);
      const queries = calls.mock.calls.map(([q]) => text(q));
      calls.mockRestore();
      expect(queries.some((q) => q.includes('rule_event_sample'))).toBe(true);
      expect(queries.some((q) => q.includes('set_config('))).toBe(false);
    });
  });
  it.each(['no domains', 'no team exclusion', 'empty window'] as const)(
    'keeps the %s control outside event recovery',
    async (mode) => {
      await rolledBack(current, async (tx) => {
        if (mode === 'no domains')
          await tx.execute(sql`update workspace_settings set team_domains='{}'`);
        if (mode === 'no team exclusion')
          await tx.execute(
            sql`update routing_rules set filter=jsonb_set(filter,'{not_team}','false')`,
          );
        if (mode === 'empty window')
          await tx.execute(sql`update routing_rules set created_at=now()+interval '1 day'`);
        const calls = vi.spyOn(tx, 'execute');
        const result = await sweepSegmentRoutes(tx);
        const queries = calls.mock.calls.map(([q]) => text(q));
        calls.mockRestore();
        expect(result.length).toBe(mode === 'empty window' ? 0 : 500);
        expect(queries.some((q) => q.includes('rule_event_sample'))).toBe(mode === 'empty window');
        expect(queries.some((q) => q.includes('set_config('))).toBe(false);
      });
    },
  );
  it.each([125, 126])('caps the rule witness with estimate %i', async (estimate) => {
    const ws = estimate === 125 ? current : await seed(1);
    await rolledBack(ws, async (tx) => {
      let sampleLimit: number | undefined;
      const proxy = new Proxy(tx, {
        get(target, key, receiver) {
          if (key === 'execute')
            return (q: string | SQLWrapper) => {
              const statement = text(q);
              if (statement.includes('explain (format json) select oe.id'))
                return Promise.resolve({
                  rows: [{ 'QUERY PLAN': [{ Plan: { 'Plan Rows': estimate } }] }],
                });
              if (statement.includes('rule_event_sample') && typeof q !== 'string')
                sampleLimit = Number(new PgDialect().sqlToQuery(q.getSQL()).params.at(-1));
              return target.execute(q);
            };
          return Reflect.get(target, key, receiver);
        },
      }) as TenantTx;
      expect(await sweepSegmentRoutes(proxy)).toHaveLength(estimate === 125 ? 500 : 1);
      expect(sampleLimit).toBe(1000);
    });
  });
  it('does not route another tenant member named by this rule event', async () => {
    const foreign = await t.db.tenant(
      current,
      async (tx) =>
        (await tx.execute<{ id: string }>(sql`select id from members limit 1`)).rows[0]?.id,
    );
    if (!foreign) throw Error('Missing foreign member');
    const ws = await seed(0);
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(
        sql`insert into outbound_events(topic,payload,occurred_at)select 'segment.member_entered',jsonb_build_object('segment_id',segment_id::text,'member_id',${foreign}::text),clock_timestamp()from routing_rules`,
      );
      expect(await sweepSegmentRoutes(tx)).toEqual([]);
    });
  });
  let broad: Promise<string> | undefined;
  async function broadFixture() {
    broad ??= (async () => {
      const ws = await seed(1000);
      await t.superuser.query('analyze members');
      return ws;
    })();
    return broad;
  }
  function eventEstimate(tx: TenantTx, estimate: number, check?: (tx: TenantTx) => Promise<void>) {
    return new Proxy(tx, {
      get(target, key, receiver) {
        if (key === 'execute')
          return async (q: string | SQLWrapper) => {
            if (text(q).includes('explain (format json) select oe.id'))
              return { rows: [{ 'QUERY PLAN': [{ Plan: { 'Plan Rows': estimate } }] }] };
            if (text(q).includes('with picked as')) await check?.(target);
            return target.execute(q);
          };
        return Reflect.get(target, key, receiver);
      },
    }) as TenantTx;
  }
  it.each([
    ['on', 'on'],
    ['on', 'off'],
    ['off', 'on'],
    ['off', 'off'],
  ] as const)(
    'preserves nestloop policy and restores jit-only caller jit=%s/nestloop=%s',
    async (jit, nestloop) => {
      const ws = await broadFixture();
      for (const estimate of [126, 276])
        await rolledBack(ws, async (tx) => {
          await tx.execute(
            sql`select set_config('jit',${jit},true),set_config('enable_nestloop',${nestloop},true)`,
          );
          let checked = false;
          const proxy = eventEstimate(tx, estimate, async (target) => {
            expect((await target.execute(settings)).rows).toEqual([{ jit: 'off', nestloop }]);
            checked = true;
          });
          expect(await sweepSegmentRoutes(proxy)).toHaveLength(500);
          expect(checked).toBe(true);
          expect((await tx.execute(settings)).rows).toEqual([{ jit, nestloop }]);
        });
    },
  );
  it('restores jit-only state through SQL-error savepoint rollback', async () => {
    const ws = await broadFixture();
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`set local jit=on;set local enable_nestloop=on`);
      await expect(
        tx.transaction(async (inner) => {
          const tenant = Object.assign(inner, { workspaceId: ws }) as TenantTx;
          await sweepSegmentRoutes(
            eventEstimate(tenant, 276, async (target) => {
              expect((await target.execute(settings)).rows).toEqual([
                { jit: 'off', nestloop: 'on' },
              ]);
              await target.execute(sql`select 1/0`);
            }),
          );
        }),
      ).rejects.toMatchObject({ cause: { code: '22012' } });
      expect((await tx.execute(settings)).rows).toEqual([{ jit: 'on', nestloop: 'on' }]);
    });
  });
  it('does not apply broad recovery for 999 candidates or an invalid estimate', async () => {
    const ws = await seed(999);
    await t.superuser.query('analyze members');
    for (const estimate of [276, 0])
      await rolledBack(ws, async (tx) => {
        const calls = vi.spyOn(tx, 'execute');
        expect(await sweepSegmentRoutes(eventEstimate(tx, estimate))).toHaveLength(500);
        const queries = calls.mock.calls.map(([q]) => text(q));
        calls.mockRestore();
        expect(queries.some((q) => q.includes('set_config('))).toBe(false);
        expect(queries.some((q) => q.includes('rule_event_sample'))).toBe(estimate !== 0);
      });
  });
});
