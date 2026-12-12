/** Whole-community team predicates must keep address work linear before ANALYZE. */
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
import { getTag, listTags } from '../src/labels.js';
import { listMembers } from '../src/members-list.js';
import { getOrganisation, listOrganisations, rebuildOrganisations } from '../src/organisations.js';
import { listPresence } from '../src/presence.js';
import { communityPulse } from '../src/pulse.js';
import { listActivity } from '../src/query.js';
import { segmentPredicate } from '../src/segment-filter.js';
import { segmentMembershipCounts } from '../src/segment-membership.js';
import { findSegmentRow, listSegments } from '../src/segment-store.js';
import { DEFAULT_WORKSPACE_SETTINGS, isTeamMemberSetSql, isTeamMemberSql } from '../src/team.js';

interface Plan {
  'Node Type': string;
  'Relation Name'?: string;
  Alias?: string;
  'Actual Loops': number;
  'Actual Rows': number;
  'Rows Removed by Filter'?: number;
  'Shared Hit Blocks': number;
  'Shared Read Blocks'?: number;
  Plans?: Plan[];
}
const nodes = (p: Plan): Plan[] => [p, ...(p.Plans ?? []).flatMap(nodes)];
const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const count = benchmark ? 100_000 : 250;
const measurements: { caller: string; ms: number; loops: number[] }[] = [];

describe.skipIf(databaseUrl() === null)('whole-community team checks on unseen statistics', () => {
  let t: TestDatabase;
  let ws: string;
  let segment: string;
  let organisation: string;
  beforeAll(async () => {
    t = await freshDatabase();
    await t.superuser.query(
      [
        'members',
        'identities',
        'observations',
        'member_tags',
        'tags',
        'organisation_members',
        'organisations',
        'activity_events',
        'segment_members',
        'segment_memberships',
      ]
        .map((n) => `alter table ${n} set (autovacuum_enabled = false)`)
        .join(';'),
    );
    const old = await seedWorkspace(t.system);
    await t.db.tenant(old, async (tx) => {
      const c = await seedConnection(tx, 'slack');
      await tx.execute(
        sql`with m as (insert into members(id) select gen_random_uuid() from generate_series(1,50) returning id) insert into identities(connection_id, source_kind, external_id, member_id) select ${c}::uuid, 'slack', id::text, id from m`,
      );
    });
    await t.superuser.query('analyze');
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`set local statement_timeout = '300s'`);
      const c = await seedConnection(tx, 'slack');
      const run = await seedIngestRun(tx, c);
      await tx
        .insert(schema.workspaceSettings)
        .values({ teamDomains: ['staff.example'] })
        .onConflictDoUpdate({
          target: schema.workspaceSettings.workspaceId,
          set: { teamDomains: ['staff.example'] },
        });
      await tx.execute(sql`with m as (insert into members(id) select gen_random_uuid() from generate_series(1, ${count}) returning id)
        insert into identities(connection_id,source_kind,external_id,member_id)
        select ${c}::uuid, 'slack', m.id::text || '-' || g, m.id from m cross join generate_series(1,3) g`);
      await tx.execute(sql`insert into observations(identity_id,ingest_run_id,field,value,value_norm,verified,observed_at)
        select id, ${run}::uuid, 'email', id::text || '@community.example', id::text || '@community.example', true, now() from identities`);
      if (benchmark) return;
      await tx.execute(
        sql`insert into member_profiles(member_id,attrs) select id, '{"name":"Community"}'::jsonb from members`,
      );
      await tx.execute(sql`insert into activity_events(identity_id,connection_id,ingest_run_id,external_id,type,occurred_at,payload)
        select id, ${c}::uuid, ${run}::uuid, id::text, 'message', now(), '{}'::jsonb from identities`);
      await tx.execute(
        sql`insert into presence_sources(connection_id,mode) values (${c}::uuid,'push')`,
      );
      await tx.execute(
        sql`insert into presence_days(connection_id,identity_id,day,basis) select ${c}::uuid,id,current_date,'daily_active' from identities`,
      );
      const [tag] = (
        await tx.execute<{ id: string }>(
          sql`insert into tags(name) values ('community') returning id`,
        )
      ).rows;
      await tx.execute(
        sql`insert into activity_tags(activity_event_id,tag_id) select id, ${tag?.id}::uuid from activity_events`,
      );
      segment = (
        await tx.execute<{ id: string }>(
          sql`insert into segments(name) values ('all') returning id`,
        )
      ).rows[0]?.id as string;
      await tx.execute(
        sql`insert into segment_members(segment_id,member_id) select ${segment}::uuid,id from members`,
      );
      await tx.execute(
        sql`insert into segment_memberships(segment_id,member_id) select ${segment}::uuid,id from members`,
      );
      organisation = (
        await tx.execute<{ id: string }>(
          sql`insert into organisations(kind,key,name) values ('email_domain','community.example','Community') returning id`,
        )
      ).rows[0]?.id as string;
      await tx.execute(
        sql`insert into organisation_members(organisation_id,member_id) select ${organisation}::uuid,id from members`,
      );
    });
  }, 600_000);
  afterAll(async () => {
    writeFileSync(
      join(tmpdir(), `ocmgr-team-community-${count}.json`),
      JSON.stringify(measurements, null, 2),
    );
    await t?.close();
  });

  const callers: [string, (tx: TenantTx) => Promise<unknown>][] = [
    ['members', (tx) => listMembers(tx, { team: false })],
    ['pulse', (tx) => communityPulse(tx)],
    ['organisations', (tx) => listOrganisations(tx, { team: false })],
    ['organisation detail', (tx) => getOrganisation(tx, organisation, { team: false })],
    ['tags', (tx) => listTags(tx)],
    ['tag detail', (tx) => getTag(tx, 'community')],
    ['segments', (tx) => listSegments(tx)],
    ['segment detail', (tx) => findSegmentRow(tx, segment)],
    ['segment counts', (tx) => segmentMembershipCounts(tx, segment)],
    ['presence', (tx) => listPresence(tx, {})],
    ['activity', (tx) => listActivity(tx, { team: false })],
    [
      'segment filter',
      async (tx) => {
        const predicate = await segmentPredicate(tx, {
          filter: { all: [{ field: 'contact.is_team', op: 'is', value: false }] },
        });
        return tx.execute(sql`select count(*) from members m where ${predicate}`);
      },
    ],
    // The rebuild sends no statement through `tob`, so nothing below asserts
    // on its loops: this case only records the zero-count anti-join's loops in
    // `measurements` and checks that statement's text. The assertions on that statement's plan, with stale and healthy
    // statistics, are organisation-zero-count-plans.test.ts's.
    ['organisation rebuild', (tx) => rebuildOrganisations(tx)],
  ];
  for (const [caller, call] of callers)
    it.skipIf(benchmark && !['members', 'segment filter'].includes(caller))(
      caller,
      async () => {
        const plans: Plan[] = [];
        let ms = 0;
        await t.db.tenant(ws, async (tx) => {
          if (benchmark) await tx.execute(sql`set local statement_timeout = '60s'`);
          const proxy = new Proxy(tx, {
            get(target, key, receiver) {
              if (key !== 'execute') return Reflect.get(target, key, receiver);
              return async (q: SQLWrapper) => {
                const text = new PgDialect().sqlToQuery(q.getSQL()).sql;
                // Explain every read of verified addresses through `tob`.
                // Whole-community filters and counts always use sets;
                // page decoration does so only when `teamFlagSql` disproves
                // an identity or observation estimate. On this unseen tenant,
                // decoration therefore uses sets too. Healthy statistics keep
                // the correlated lookup, covered by team-page-plans.test.ts.
                if (text.includes('tob.')) {
                  const explained = await target.execute<{
                    'QUERY PLAN': { Plan: Plan; 'Execution Time': number }[];
                  }>(sql`explain (analyze, buffers, format json) ${q.getSQL()}`);
                  const root = explained.rows[0]?.['QUERY PLAN'][0];
                  if (root) {
                    plans.push(root.Plan);
                    ms += root['Execution Time'];
                  }
                }
                if (text.includes('set member_count = 0')) {
                  await target.execute(sql`savepoint zero_count_measure`);
                  const explained = await target.execute<{
                    'QUERY PLAN': { Plan: Plan; 'Execution Time': number }[];
                  }>(sql`explain (analyze, buffers, format json) ${q.getSQL()}`);
                  await target.execute(sql`rollback to savepoint zero_count_measure`);
                  const root = explained.rows[0]?.['QUERY PLAN'][0];
                  if (root) {
                    measurements.push({
                      caller: 'rebuild zero-count anti-join',
                      ms: root['Execution Time'],
                      loops: nodes(root.Plan)
                        .filter((n) => n['Relation Name'] === 'organisation_members')
                        .map((n) => n['Actual Loops']),
                    });
                  }
                  expect(text).toContain('not exists (select 1 from "organisation_members" om');
                }
                return target.execute(q as never);
              };
            },
          }) as TenantTx;
          await call(proxy);
        });
        const loops = plans
          .flatMap(nodes)
          .filter((n) => n['Relation Name'] === 'observations' && n.Alias === 'tob')
          .map((n) => n['Actual Loops']);
        if (benchmark)
          writeFileSync(
            join(tmpdir(), `ocmgr-team-community-${caller.replaceAll(' ', '-')}-plans.json`),
            JSON.stringify(plans, null, 2),
          );
        measurements.push({ caller, ms, loops });
        console.log(`team-community ${JSON.stringify({ count, caller, ms, loops })}`);
        if (caller !== 'organisation rebuild') expect(loops.length).toBeGreaterThan(0);
        if (benchmark) {
          // A composite tenant/account index can read one address per account
          // instead of scanning all addresses once. Both are linear, so bound
          // row work, not loops alone. Include filtered rows and every aliased
          // observation scan; the fixture has three observations per member.
          for (const node of plans
            .flatMap(nodes)
            .filter((n) => n['Relation Name'] === 'observations'))
            expect(
              (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0)) * node['Actual Loops'],
            ).toBeLessThanOrEqual(count * 4);
          for (const plan of plans)
            expect(plan['Shared Hit Blocks'] + (plan['Shared Read Blocks'] ?? 0)).toBeLessThan(
              count * 40,
            );
          expect(ms).toBeLessThan(60_000);
        }
      },
      600_000,
    );
  it('set and correlated team predicates agree for a NULL member id', async () => {
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`with tag as (insert into tags(name) values ('team') returning id)
        insert into member_tags(member_id,tag_id) select m.id,t.id from members m cross join tag t limit 1`);
      for (const teamDomains of [[], ['community.example']]) {
        const settings = { ...DEFAULT_WORKSPACE_SETTINGS, teamDomains };
        const row = (
          await tx.execute(sql`select
          ${isTeamMemberSql(settings, sql`null::uuid`)} as correlated,
          ${isTeamMemberSetSql(settings, sql`null::uuid`)} as grouped,
          not ${isTeamMemberSetSql(settings, sql`null::uuid`)} as community`)
        ).rows[0];
        expect(row).toEqual({ correlated: false, grouped: false, community: true });
      }
    });
  });
});
