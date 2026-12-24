/**
 * A page's team flag keeps the correlated predicate on healthy statistics and
 * takes the set form only once an estimate is disproved.
 *
 * The set form reads every verified address in the workspace to answer for a
 * page of 25: about 240 ms against 1 ms at 50,000 members with statistics, and
 * linear in the tenant. ADR 0039 allows a shape change only as the reaction to
 * a proof, and asks for a healthy control; `team-community-plans.test.ts` is
 * the unseen half for these callers.
 */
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
import { listMembers } from '../src/members-list.js';
import { getOrganisation } from '../src/organisations.js';
import { listActivity } from '../src/query.js';

const tables = [
  'members',
  'identities',
  'observations',
  'member_tags',
  'tags',
  'organisations',
  'organisation_members',
  'activity_events',
];

describe.skipIf(databaseUrl() === null)('team flags on a page of members', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
    await t.superuser.query(
      tables.map((n) => `alter table ${n} set (autovacuum_enabled = false)`).join(';'),
    );
  });
  afterAll(async () => t?.close());

  /** 250 members, three accounts each; the first is staff by address. */
  async function seed() {
    const ws = await seedWorkspace(t.system);
    const fixture = await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx, 'slack');
      const run = await seedIngestRun(tx, c);
      await tx
        .insert(schema.workspaceSettings)
        .values({ teamDomains: ['staff.example'] })
        .onConflictDoUpdate({
          target: schema.workspaceSettings.workspaceId,
          set: { teamDomains: ['staff.example'] },
        });
      await tx.execute(sql`with m as (insert into members(id) select gen_random_uuid() from generate_series(1, 250) returning id)
        insert into identities(connection_id, source_kind, external_id, member_id)
        select ${c}::uuid, 'slack', m.id::text || '-' || g, m.id from m cross join generate_series(1, 3) g`);
      await tx.execute(sql`insert into observations(identity_id, ingest_run_id, field, value, value_norm, verified, observed_at)
        select id, ${run}::uuid, 'email', id::text || '@community.example', id::text || '@community.example', true, now() from identities`);
      const staff = (
        await tx.execute<{ id: string }>(sql`select id from members order by id limit 1`)
      ).rows[0]?.id as string;
      await tx.execute(sql`insert into observations(identity_id, ingest_run_id, field, value, value_norm, verified, observed_at)
        select id, ${run}::uuid, 'email', 'ada@staff。example.', 'ada@staff。example.', true, now()
        from identities where member_id = ${staff}::uuid limit 1`);
      await tx.execute(sql`insert into activity_events(identity_id, connection_id, ingest_run_id, external_id, type, occurred_at, payload)
        select i.id, ${c}::uuid, ${run}::uuid, i.id::text, 'message',
          case when i.member_id = ${staff}::uuid then now() else now() - interval '1 day' end, '{}'::jsonb
        from identities i`);
      const organisation = (
        await tx.execute<{ id: string }>(
          sql`insert into organisations(kind, key, name) values ('email_domain', 'community.example', 'Community') returning id`,
        )
      ).rows[0]?.id as string;
      await tx.execute(
        sql`insert into organisation_members(organisation_id, member_id) select ${organisation}::uuid, id from members`,
      );
      return { staff, organisation };
    });
    return { ws, ...fixture };
  }

  const callers: [string, (tx: TenantTx, o: string) => Promise<unknown>][] = [
    ['members', (tx) => listMembers(tx, { limit: 250 })],
    ['activity actors', (tx) => listActivity(tx, { limit: 200, include: ['actor'] })],
    ['activity status', (tx) => listActivity(tx, { limit: 200, include: ['status'] })],
    ['organisation people', (tx, o) => getOrganisation(tx, o, { limit: 250 } as never)],
  ];

  it.each(['healthy', 'unseen'] as const)('%s statistics', async (statistics) => {
    if (statistics === 'unseen') await t.superuser.query('analyze');
    const { ws, staff, organisation } = await seed();
    if (statistics === 'healthy') await t.superuser.query('analyze');
    for (const [caller, call] of callers) {
      const statements: string[] = [];
      const trends: string[] = [];
      const recounts: string[] = [];
      const activityCounts: string[] = [];
      const result = await t.db.tenant(ws, async (tx) => {
        const proxy = new Proxy(tx, {
          get(target, key, receiver) {
            if (key !== 'execute') return Reflect.get(target, key, receiver);
            return (q: SQLWrapper) => {
              const text = new PgDialect().sqlToQuery(q.getSQL()).sql;
              if (text.includes('tob.')) {
                // Organisation headline and trend aggregates cover every member,
                // independently of the people page, so they use the set predicate
                // under either statistics state.
                if (text.includes('om_c as (')) recounts.push(text);
                else if (text.includes('analytics_private.organisation_activity_weeks'))
                  trends.push(text);
                else if (text.includes('as active_members_prev_90d')) activityCounts.push(text);
                else statements.push(text);
              }
              return target.execute(q as never);
            };
          },
        }) as TenantTx;
        return call(proxy, organisation);
      });
      expect(statements.length, caller).toBeGreaterThan(0);
      if (caller === 'organisation people') {
        const peoplePages = statements.filter(
          (text) => /from "?organisation_members"? om/.test(text) && text.includes('as is_team'),
        );
        expect(peoplePages).toHaveLength(1);
        expect(peoplePages[0]).toMatch(/limit \$\d+ offset \$\d+/);
      }
      for (const text of statements) {
        // Correlated: the address read is keyed on the page's own member.
        expect(text.includes('where ti.member_id ='), caller).toBe(statistics === 'healthy');
        expect(text.includes('ti.id = any(array('), caller).toBe(statistics === 'unseen');
      }
      expect(trends, caller).toHaveLength(caller === 'organisation people' ? 1 : 0);
      expect(recounts, caller).toHaveLength(caller === 'organisation people' ? 1 : 0);
      expect(activityCounts, caller).toHaveLength(caller === 'organisation people' ? 1 : 0);
      // The headline recount scans the whole organisation; the logo in the same
      // query still uses a bounded page probe, so both strategies can appear.
      for (const text of recounts) expect(text.includes('ti.id = any(array(')).toBe(true);
      // The activity headline also counts the whole organisation, not the people
      // page. Its selected relation is restricted to this organisation before
      // grouping to one row per person; the page above must remain correlated.
      for (const text of activityCounts) {
        expect(text).toContain('with selected as materialized');
        expect(text).toMatch(/select \* from organisations where id = \$\d+::uuid/);
        expect(text).toContain('group by om.organisation_id, i.member_id');
      }
      // Three accounts per person contribute, and one of the 250 people is staff.
      if (caller === 'organisation people')
        expect(result).toMatchObject({ activeMembers90d: 249, activeMembersPrev90d: 0 });
      for (const text of [...trends, ...activityCounts]) {
        expect(text.includes('where ti.member_id ='), caller).toBe(false);
        expect(text.includes('ti.id = any(array('), caller).toBe(true);
      }
      // Either way the answer is the same: the staff address marks one member.
      // (`include: ["status"]` uses the flag internally and does not return it.)
      expect(JSON.stringify(result), caller).toContain(staff);
      if (caller === 'activity status') continue;
      const flagged = JSON.stringify(result).match(/"team":true/g) ?? [];
      expect(flagged.length, caller).toBeGreaterThan(0);
    }
  });
});
