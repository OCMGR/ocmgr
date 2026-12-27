/** Single-member activity and enrichment stay scoped when statistics are stale. */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, type TenantDb } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { activitySummary } from '../src/activity-summary.js';
import { memberEnrichmentRows } from '../src/provenance.js';
import { getMember } from '../src/query.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const count = benchmark ? 5000 : 150;
type Statement = { text: string; values: unknown[] };
const statements: Statement[] = [];
function tracked<T extends object>(target: T): T {
  return new Proxy(target, {
    get(object, prop, receiver) {
      const value = Reflect.get(object, prop, receiver);
      if (prop === 'connect' && typeof value === 'function')
        return async () => tracked(await value.call(object));
      if (prop === 'query' && typeof value === 'function')
        return async (...args: unknown[]) => {
          const config = args[0] as string | { text: string; values?: unknown[] };
          statements.push({
            text: typeof config === 'string' ? config : config.text,
            values:
              (Array.isArray(args[1])
                ? args[1]
                : typeof config === 'string'
                  ? []
                  : config.values) ?? [],
          });
          return value.apply(object, args);
        };
      return typeof value === 'function' ? value.bind(object) : value;
    },
  });
}
const bind = (q: Statement) =>
  sql.join(
    q.text
      .split(/(\$\d+)/)
      .map((p) =>
        /^\$\d+$/.test(p) ? sql`${sql.param(q.values[Number(p.slice(1)) - 1])}` : sql.raw(p),
      ),
    sql``,
  );
type Plan = {
  'Relation Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  'Shared Hit Blocks': number;
  'Shared Read Blocks': number;
  Plans?: Plan[];
};
const nodes = (p: Plan): Plan[] => [p, ...(p.Plans ?? []).flatMap(nodes)];
const reports: unknown[] = [];

type Fixture = { ws: string; member: string };
describe.skipIf(databaseUrl() === null)('member detail read plans', () => {
  let t: TestDatabase;
  let db: TenantDb;
  let healthy: Fixture;
  let unseen: Fixture;
  beforeAll(async () => {
    t = await freshDatabase();
    db = createDb(tracked(t.pool));
    await t.superuser.query(
      ['members', 'identities', 'observations', 'activity_events']
        .map((n) => `alter table ${n} set(autovacuum_enabled=false)`)
        .join(';'),
    );
    const seed = async () => {
      const ws = await seedWorkspace(t.system);
      return t.db.tenant(ws, async (tx) => {
        const c = await seedConnection(tx);
        const ec = await seedConnection(tx, 'enrichment');
        const run = await seedIngestRun(tx, ec);
        await tx.execute(
          sql`update connections set config='{"provenance":"enrichment:pdl","enrichment":{"server":"provider.example","tool":"lookup"}}'::jsonb where id=${ec}::uuid`,
        );
        await tx.execute(sql`with seeded as(insert into members(id)select gen_random_uuid() from generate_series(1,${count})returning id)
    insert into identities(connection_id,source_kind,external_id,member_id)
    select case when g=3 then ${ec}::uuid else ${c}::uuid end,(case when g=3 then 'enrichment' else 'github' end)::source_kind,id::text||':'||g,id from seeded cross join generate_series(1,3)g`);
        await tx.execute(
          sql`insert into member_profiles(member_id,attrs)select id,'{"name":"Person"}'::jsonb from members`,
        );
        await tx.execute(sql`insert into activity_events(connection_id,identity_id,external_id,type,occurred_at)
    select connection_id,id,id::text,'comment',now()-interval '1 day' from identities`);
        await tx.execute(sql`insert into observations(identity_id,ingest_run_id,field,value,value_norm,observed_at,redacted_at)
    select i.id,${run}::uuid,v.field::observation_field,v.value,v.value,case when v.value is null then '2020-01-01' else '2026-09-01T00:00:00Z' end::timestamptz,case when v.value is null then now() else null end
    from identities i cross join lateral(values('name','Person'),('title','Maintainer'),('company','Example'),('name',null))v(field,value) where source_kind='enrichment'`);
        const member = (
          await tx.execute<{ id: string }>(sql`select id from members order by id desc limit 1`)
        ).rows[0]?.id;
        if (!member) throw Error('Missing member');
        const winner = (
          await tx.execute<{ id: string }>(
            sql`select o.id from observations o join identities i on i.id=o.identity_id where i.member_id=${member}::uuid and o.field='title' and o.redacted_at is null`,
          )
        ).rows[0]?.id;
        if (!winner) throw Error('Missing enrichment winner');
        const why = {
          title: {
            value: 'Maintainer',
            rule: 'observed_at',
            chosen_obs: winner,
            considered: [
              { obs: winner, source: `enrichment:${ec}`, value: 'Maintainer', lost_on: 'won' },
            ],
          },
        };
        await tx.execute(
          sql`update member_profiles set attrs=attrs||'{"title":"Maintainer"}'::jsonb,why=${JSON.stringify(why)}::jsonb where member_id=${member}::uuid`,
        );
        await tx.execute(sql`insert into activity_events(connection_id,identity_id,external_id,type,occurred_at)
    select connection_id,id,'old','comment','2000-01-01' from identities where member_id=${member}::uuid order by id limit 1`);
        return { ws, member };
      });
    };
    healthy = await seed();
    await t.superuser.query('analyze');
    unseen = await seed();
  }, 60000);
  afterAll(async () => {
    writeFileSync(
      join(tmpdir(), 'ocmgr-member-detail-read-plans.json'),
      JSON.stringify(reports, null, 2),
    );
    await t?.close();
  });
  async function check(
    f: Fixture,
    boundedActivity: boolean,
    boundedObservations: boolean,
    label: string,
  ) {
    statements.length = 0;
    await db.tenant(f.ws, async (tx) => {
      if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
      const member = await getMember(tx, f.member, { fields: ['enrichment', 'provenance'] });
      expect(member.identityCount).toBe(3);
      expect(member.activityCount).toBe(4);
      expect(member.contributionCount).toBe(4);
      expect(member.linkCount).toBe(0);
      expect(member.enrichment).toHaveLength(1);
      expect(member.provenance?.find((row) => row.field === 'title')).toEqual({
        field: 'title',
        value: ['Maintainer'],
        sentence: 'People Data Labs · 2026-09-01',
      });
      const rows = await memberEnrichmentRows(tx, f.member);
      expect(rows).toHaveLength(3);
      expect(rows.every((r) => r.at.toISOString() === '2026-09-01T00:00:00.000Z')).toBe(true);
      const summary = await activitySummary(tx, { member_id: f.member, days: 7 });
      expect(summary.sources.reduce((n, s) => n + s.total, 0)).toBe(3);
    });
    const reads = statements.filter((q) =>
      /select count\(\*\)::int as n,\s+count\(\*\) filter|select i.source_kind as source|select o.id, o.observed_at|select "observations"\."id", "observations"\."observed_at"/.test(
        q.text,
      ),
    );
    expect(reads).toHaveLength(5);
    for (const q of reads) {
      const obs = q.text.includes('observations');
      expect(q.text.includes('cross join lateral')).toBe(
        obs ? boundedObservations : boundedActivity,
      );
    }
    if (!benchmark) return;
    for (const q of reads)
      await t.db.tenant(f.ws, async (tx) => {
        await tx.execute(sql`set local statement_timeout='5s'`);
        const p = (await tx.execute(sql`explain(analyze,buffers,format json)${bind(q)}`))
          .rows[0] as { 'QUERY PLAN': { Plan: Plan; 'Execution Time': number }[] };
        const r = p['QUERY PLAN'][0];
        if (!r) throw Error('Missing plan');
        reports.push({ label, sql: q.text, ...r });
        if (q.text.includes('cross join lateral')) {
          const visited = nodes(r.Plan)
            .filter((n) =>
              ['identities', 'observations', 'activity_events'].includes(n['Relation Name'] ?? ''),
            )
            .reduce(
              (sum, n) =>
                sum + (n['Actual Rows'] + (n['Rows Removed by Filter'] ?? 0)) * n['Actual Loops'],
              0,
            );
          expect(visited).toBeLessThan(50);
          expect(r.Plan['Shared Hit Blocks'] + r.Plan['Shared Read Blocks']).toBeLessThan(100);
        }
      });
  }
  it('keeps healthy joins and redaction/window semantics', () =>
    check(healthy, false, false, 'healthy'));
  it('bounds unseen member activity and enrichment', () => check(unseen, true, true, 'unseen'));
  it('recovers independently stale observations', async () => {
    await t.superuser.query('analyze identities;analyze members;analyze activity_events');
    await check(unseen, false, true, 'observations-only');
  });
  it('returns to ordinary joins after statistics recover', async () => {
    await t.superuser.query('analyze observations');
    await check(unseen, false, false, 'reanalyzed');
  });
});
