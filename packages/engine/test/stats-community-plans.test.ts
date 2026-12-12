/**
 * `workspace_stats` asks who is team once per member.
 *
 * Community and per-source counts share a predicate that reads the tag and
 * verified-address sets once per statement, avoiding a read per identity.
 *
 * One ungrouped aggregate over members, with each member's source kinds read
 * by one lookup on its accounts, avoids holding a community-sized row set
 * that could spill to temporary files.
 *
 * Work must stay linear even without ANALYZE: the address check must not
 * scan every observation per account, and the per-member lookup must use a
 * key that leads to the member.
 */

import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schema, type TenantTx } from '@ocmgr/db';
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
import { listMembers, stats } from '../src/index.js';
import { countBySource } from './serial-queries.js';

const MEMBERS = 200;
const PER_MEMBER = 6;
/** Companies of ten members each, every one with community members in it. */
const ORGANISATIONS = 20;

interface Plan {
  'Node Type': string;
  'Relation Name'?: string;
  Alias?: string;
  'Actual Loops': number;
  'Group Key'?: string[];
  'Temp Written Blocks'?: number;
  'Rows Removed by Filter'?: number;
  'Index Cond'?: string;
  Plans?: Plan[];
}
/** Nodes that hold a row set the size of their input: what can spill. */
const HOLDS = ['CTE Scan', 'Sort', 'Incremental Sort', 'Hash', 'Materialize', 'Unique'];
const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
/**
 * The community statement asks who is team of every member. The organisation
 * headline asks it of memberships in a separate statement, checked below.
 */
const isCommunityStatement = (text: string) =>
  text.includes('tmt.member_id') && text.includes('from "members" m');
const isOrganisationStatement = (text: string) =>
  text.includes('tmt.member_id') && text.includes('from "organisations" o');
const nodes = (p: Plan): Plan[] => [p, ...(p.Plans ?? []).flatMap(nodes)];

describe.skipIf(databaseUrl() === null)('workspace_stats community by source', () => {
  let t: TestDatabase;
  let ws: string;

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx, 'slack');
      const run = await seedIngestRun(tx, c);
      await tx
        .insert(schema.workspaceSettings)
        .values({ teamDomains: ['acme.example'] })
        .onConflictDoUpdate({
          target: schema.workspaceSettings.workspaceId,
          set: { teamDomains: ['acme.example'] },
        });
      // Every member has several accounts of both kinds.
      await tx.execute(sql`
        with m as (insert into members(id) select gen_random_uuid() from generate_series(1, ${MEMBERS}) returning id)
        insert into identities(connection_id, source_kind, external_id, member_id)
        select ${c}::uuid, (case when g % 2 = 0 then 'slack' else 'github' end)::source_kind, m.id::text || '-' || g, m.id
        from m cross join generate_series(1, ${PER_MEMBER}) g`);
      await tx.execute(sql`
        insert into observations(identity_id, ingest_run_id, field, value, value_norm, verified, observed_at)
        select id, ${run}::uuid, 'email', id::text || '@other.example', id::text || '@other.example', true, now()
        from identities`);
      // One member is staff by address, one by the reserved tag.
      const [staff, tagged] = (
        await tx.execute<{ id: string }>(sql`select id from members order by id limit 2`)
      ).rows;
      await tx.execute(sql`
        insert into observations(identity_id, ingest_run_id, field, value, value_norm, verified, observed_at)
        select id, ${run}::uuid, 'email', 'ada@acme.example', 'ada@acme.example', true, now()
        from identities where member_id = ${staff?.id}::uuid limit 1`);
      await tx.execute(sql`
        with tag as (insert into tags(name) values ('team') returning id)
        insert into member_tags(member_id, tag_id) select ${tagged?.id}::uuid, id from tag`);
      await tx.execute(sql`
        with o as (
          insert into organisations(key, kind, name, member_count)
          select 'domain:org' || g || '.example', 'email_domain', 'Org ' || g, 10
          from generate_series(1, ${ORGANISATIONS}) g returning id, name
        ), m as (select id, row_number() over (order by id) - 1 as n from members)
        insert into organisation_members(organisation_id, member_id, first_seen, last_seen)
        select o.id, m.id, now(), now() from o
        join m on m.n % ${ORGANISATIONS} = (substring(o.name from 5)::int - 1)`);
    });
    await t.superuser.query('analyze members; analyze identities; analyze observations');
  }, 120_000);
  afterAll(async () => {
    await t?.close();
  });

  it('asks who is team once, per member, and counts what the Members filter lists', async () => {
    const teamStatements: string[] = [];
    const plans: Plan[] = [];
    const organisationPlans: Plan[] = [];
    const organisationStatements: string[] = [];
    const result = await t.db.tenant(ws, async (tx) => {
      // A nested loop with no memo can repeat a correlated check per identity
      // row. This checks the shape deterministically, without timing.
      await tx.execute(
        sql`set local enable_memoize = off; set local enable_hashjoin = off; set local enable_mergejoin = off`,
      );
      const proxy = new Proxy(tx, {
        get(target, key, receiver) {
          if (key !== 'execute') return Reflect.get(target, key, receiver);
          return async (q: SQLWrapper) => {
            const query = new PgDialect().sqlToQuery(q.getSQL());
            if (isOrganisationStatement(query.sql)) organisationStatements.push(query.sql);
            if (benchmark && isOrganisationStatement(query.sql)) {
              const explained = await target.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
                sql`explain (analyze, costs off, timing off, format json) ${q.getSQL()}`,
              );
              const plan = explained.rows[0]?.['QUERY PLAN'][0]?.Plan;
              if (plan) organisationPlans.push(plan);
            }
            if (isCommunityStatement(query.sql)) {
              teamStatements.push(query.sql);
              if (benchmark) {
                // Keep the production bindings: String(array) is not a PostgreSQL
                // array literal, so manual substitution breaks packed team domains.
                const explained = await target.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
                  sql`explain (analyze, costs off, timing off, format json) ${q.getSQL()}`,
                );
                const plan = explained.rows[0]?.['QUERY PLAN'][0]?.Plan;
                if (plan) plans.push(plan);
              }
            }
            return target.execute(q as never);
          };
        },
      }) as TenantTx;
      const s = await stats(proxy);
      const listed = await countBySource(tx, ['github', 'slack'] as const);
      const all = (await listMembers(tx, { team: false })).total;
      return { s, listed, all };
    });
    // The numbers are the ones the Members screen lists.
    expect(result.s.members.community).toBe(MEMBERS - 2);
    expect(result.s.members.community).toBe(result.all);
    expect(result.s.members.bySource).toEqual({ github: MEMBERS - 2, slack: MEMBERS - 2 });
    expect(result.s.members.bySource).toEqual(result.listed);
    // One statement asks the team question for both numbers.
    expect(teamStatements).toHaveLength(1);
    expect(organisationStatements).toHaveLength(1);
    expect(teamStatements[0]).not.toMatch(/\bmaterialized\b/i);
    if (benchmark) {
      // The address half reads identities holding the verified-address set
      // (alias `ti`). It is independent of the outer member/account rows.
      const loops = plans
        .flatMap(nodes)
        .filter((n) => n['Relation Name'] === 'identities' && n.Alias === 'ti')
        .reduce((sum, n) => sum + n['Actual Loops'], 0);
      expect(loops).toBeGreaterThan(0);
      expect(loops).toBeLessThanOrEqual(MEMBERS);
      // Nothing in the statement holds the community or its accounts: no
      // materialised CTE, no sort for a distinct count, no grouped aggregate.
      const statement = plans[0];
      if (!statement) throw new Error('no plan');
      expect(statement['Node Type']).toBe('Aggregate');
      expect(statement['Group Key']).toBeUndefined();
      expect(
        nodes(statement)
          .map((n) => n['Node Type'])
          .filter((type) => HOLDS.includes(type)),
      ).toEqual([]);
      // The organisation headline asks the team question once for the
      // statement, not once per membership: the address set is read at most
      // once however many memberships there are.
      expect(organisationPlans).toHaveLength(1);
      const organisation = organisationPlans[0] as Plan;
      for (const [relation, alias] of [
        ['identities', 'ti'],
        ['tags', 'ttg'],
      ] as const) {
        const n = nodes(organisation)
          .filter((p) => p['Relation Name'] === relation && p.Alias === alias)
          .reduce((sum, p) => sum + p['Actual Loops'], 0);
        expect(n, `${relation} ${alias}`).toBeLessThanOrEqual(1);
      }
    }
    expect(result.s.organisations).toBe(ORGANISATIONS);
  });
});

/**
 * A tenant of `count` members with one account of each of three kinds and a
 * verified non-staff address on each account. With `staff`, one member is team
 * by address and another by the reserved tag.
 */
async function seedCommunity(t: TestDatabase, count: number, staff: boolean): Promise<string> {
  const ws = await seedWorkspace(t.system);
  await t.db.tenant(ws, async (tx) => {
    const c = await seedConnection(tx, 'slack');
    const run = await seedIngestRun(tx, c);
    await tx
      .insert(schema.workspaceSettings)
      .values({ teamDomains: ['acme.example'] })
      .onConflictDoUpdate({
        target: schema.workspaceSettings.workspaceId,
        set: { teamDomains: ['acme.example'] },
      });
    await tx.execute(sql`
      with m as (insert into members(id) select gen_random_uuid() from generate_series(1, ${count}) returning id)
      insert into identities(connection_id, source_kind, external_id, member_id)
      select ${c}::uuid, (array['slack','github','discourse'])[g]::source_kind, m.id::text || '-' || g, m.id
      from m cross join generate_series(1, 3) g`);
    await tx.execute(sql`
      insert into observations(identity_id, ingest_run_id, field, value, value_norm, verified, observed_at)
      select id, ${run}::uuid, 'email', id::text || '@other.example', id::text || '@other.example', true, now()
      from identities`);
    if (!staff) return;
    const [byAddress, byTag] = (
      await tx.execute<{ id: string }>(sql`select id from members order by id limit 2`)
    ).rows;
    await tx.execute(sql`
      insert into observations(identity_id, ingest_run_id, field, value, value_norm, verified, observed_at)
      select id, ${run}::uuid, 'email', 'ada@acme.example', 'ada@acme.example', true, now()
      from identities where member_id = ${byAddress?.id}::uuid limit 1`);
    await tx.execute(sql`
      with tag as (insert into tags(name) values ('team') returning id)
      insert into member_tags(member_id, tag_id) select ${byTag?.id}::uuid, id from tag`);
  });
  return ws;
}

/** `stats`, with the community statement's EXPLAIN (ANALYZE, BUFFERS) kept beside its result. */
async function explainedStats(
  t: TestDatabase,
  ws: string,
  timeout?: string,
): Promise<{
  result: Awaited<ReturnType<typeof stats>>;
  plan: Plan | undefined;
  ms: number;
  text: string;
}> {
  let plan: Plan | undefined;
  let ms = 0;
  let text = '';
  const result = await t.db.tenant(ws, async (tx) => {
    if (timeout !== undefined)
      await tx.execute(sql.raw(`set local statement_timeout = '${timeout}'`));
    const proxy = new Proxy(tx, {
      get(target, key, receiver) {
        if (key !== 'execute') return Reflect.get(target, key, receiver);
        return async (q: SQLWrapper) => {
          const query = new PgDialect().sqlToQuery(q.getSQL());
          if (isCommunityStatement(query.sql)) {
            text = query.sql;
            if (benchmark) {
              const explained = await target.execute<{
                'QUERY PLAN': { Plan: Plan; 'Execution Time': number }[];
              }>(sql`explain (analyze, buffers, format json) ${q.getSQL()}`);
              const root = explained.rows[0]?.['QUERY PLAN'][0];
              if (!root) throw new Error('no plan');
              plan = root.Plan;
              ms = root['Execution Time'];
            }
          }
          return target.execute(q as never);
        };
      },
    }) as TenantTx;
    return stats(proxy);
  });
  if (!text || (benchmark && !plan)) throw new Error('the community statement was not sent');
  return { result, plan, ms, text };
}
const loops = (plan: Plan, relation: string, alias: string) =>
  nodes(plan)
    .filter((n) => n['Relation Name'] === relation && n.Alias === alias)
    .reduce((sum, n) => sum + n['Actual Loops'], 0);
const tempBlocks = (plan: Plan) =>
  nodes(plan).reduce((n, p) => n + (p['Temp Written Blocks'] ?? 0), 0);

/** Statistics that describe another tenant: analysed before this one existed. */
async function unseenTenant(t: TestDatabase, count: number, staff: boolean): Promise<string> {
  await t.superuser.query(
    ['members', 'identities', 'observations', 'member_tags', 'tags']
      .map((n) => `alter table ${n} set (autovacuum_enabled = false)`)
      .join(';'),
  );
  await seedCommunity(t, 50, false);
  await t.superuser.query(
    'analyze members; analyze identities; analyze observations; analyze member_tags; analyze tags',
  );
  return seedCommunity(t, count, staff);
}

/*
 * The default tier checks that the team predicate reads sets once, whatever
 * the planner estimates. A correlated join could scan every observation per
 * account on an unseen tenant. The SQL's `ANY(array(…))` shape is a default
 * assertion; node loops, time and index choice belong to the benchmark tier.
 */
describe.skipIf(databaseUrl() === null)('workspace_stats on unseen statistics', () => {
  let t: TestDatabase;
  let ws: string;
  const UNSEEN = 1_000;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await unseenTenant(t, UNSEEN, true);
  }, 120_000);
  afterAll(async () => {
    await t?.close();
  });

  it('reads the observations and accounts behind the team check once, not once per account', async () => {
    const { result, plan, text } = await explainedStats(t, ws);
    expect(result.members.community).toBe(UNSEEN - 2);
    expect(result.members.bySource).toEqual({
      discourse: UNSEEN - 2,
      github: UNSEEN - 2,
      slack: UNSEEN - 2,
    });
    // The per-member lookup names the composite key, and the address half
    // starts from the observations on the workspace's domains.
    expect(text).toMatch(/i\.workspace_id = m\.workspace_id and i\.member_id = m\.id/);
    expect(text).toMatch(/ti\.id = any\(array\(\s*select tob\.identity_id/);
    if (benchmark) {
      if (!plan) throw new Error('missing community plan');
      expect(loops(plan, 'observations', 'tob')).toBe(1);
      expect(loops(plan, 'identities', 'ti')).toBe(1);
      expect(loops(plan, 'tags', 'ttg')).toBe(1);
      expect(loops(plan, 'member_tags', 'tmt')).toBe(1);
    }
  });
});

/*
 * Size checks on 100,000 members with three accounts and addresses each,
 * first with statistics from another tenant, then after VACUUM ANALYZE.
 * Spills and statement time depend on work_mem, the runner and the plan
 * Postgres picks, so these checks run only in the benchmark tier. Each
 * measurement is logged and written to `ocmgr-stats-community-performance.json`
 * in the OS temporary directory.
 */
describe.skipIf(databaseUrl() === null || !benchmark)('workspace_stats at scale', () => {
  let t: TestDatabase;
  let ws: string;
  const LARGE = 100_000;
  const measurements: { statistics: string; ms: number; tempBlocks: number; filtered: number }[] =
    [];
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await unseenTenant(t, LARGE, false);
  }, 600_000);
  afterAll(async () => {
    writeFileSync(
      join(tmpdir(), 'ocmgr-stats-community-performance.json'),
      JSON.stringify(measurements, null, 2),
    );
    await t?.close();
  });

  async function measure(statistics: string) {
    const { result, plan, ms } = await explainedStats(t, ws, '60s');
    if (!plan) throw new Error('missing community plan');
    // Accounts discarded by the per-member lookup: zero with a direct probe
    // through `identities_member_idx`, potentially the whole tenant without it.
    const filtered = nodes(plan)
      .filter((n) => n['Relation Name'] === 'identities' && n.Alias === 'i')
      .reduce((sum, n) => sum + (n['Rows Removed by Filter'] ?? 0) * n['Actual Loops'], 0);
    const measured = { statistics, ms, tempBlocks: tempBlocks(plan), filtered };
    measurements.push(measured);
    console.log(`stats-community-performance ${JSON.stringify(measured)}`);
    expect(result.members.community).toBe(LARGE);
    expect(result.members.bySource).toEqual({ discourse: LARGE, github: LARGE, slack: LARGE });
    return { plan, measured };
  }

  it('counts a 100,000-member community no ANALYZE has seen, linearly', async () => {
    const { plan, measured } = await measure('unseen');
    expect(measured.tempBlocks).toBe(0);
    expect(measured.filtered).toBe(0);
    expect(loops(plan, 'observations', 'tob')).toBe(1);
    // Keep well inside the 60-second statement timeout.
    expect(measured.ms).toBeLessThan(20_000);
  }, 300_000);

  it('counts it again once analysed, without writing a temporary file', async () => {
    for (const table of ['members', 'identities', 'observations', 'member_tags', 'tags'])
      await t.superuser.query(`vacuum analyze ${table}`);
    const { measured } = await measure('analysed');
    expect(measured.tempBlocks).toBe(0);
  }, 300_000);
});

/**
 * The linear statement against the Members filter it must
 * agree with, on a tenant with no team named and erased members among the
 * community, and with members of one source, of the other, and
 * of both: the shapes the staffed tenant above does not have.
 */
describe.skipIf(databaseUrl() === null)('workspace_stats without a team, with erasures', () => {
  let t: TestDatabase;
  let ws: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx, 'slack');
      await tx.execute(sql`
        with m as (insert into members(id) select gen_random_uuid() from generate_series(1, 60) returning id),
        n as (select id, row_number() over (order by id) as k from m)
        insert into identities(connection_id, source_kind, external_id, member_id)
        select ${c}::uuid, kind::source_kind, n.id::text || '-' || kind, n.id
        from n cross join lateral (
          select unnest(case n.k % 3 when 0 then array['github'] when 1 then array['slack']
                             else array['github', 'slack'] end) as kind) k`);
    });
    // Four of them erased, two of each parity.
    await t.superuser.query(
      `insert into audit_events (workspace_id, action, actor_type, subjects)
       select $1, 'member.redacted', 'user', jsonb_build_object('memberId', id::text)
       from (select id from members where workspace_id = $1 order by id limit 4) e`,
      [ws],
    );
  }, 120_000);
  afterAll(async () => {
    await t?.close();
  });

  it('counts the community and each source as the Members filter lists them', async () => {
    const result = await t.db.tenant(ws, async (tx) => {
      const s = await stats(tx);
      const listed = await countBySource(tx, ['github', 'slack'] as const);
      return { s, listed, all: (await listMembers(tx, { team: false })).total };
    });
    expect(result.all).toBe(56);
    expect(result.s.members.community).toBe(result.all);
    expect(result.s.members.active).toBe(result.all);
    expect(result.s.members.bySource).toEqual(result.listed);
  });
});
