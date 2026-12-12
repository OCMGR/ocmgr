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
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { getOrganisation } from '../src/organisations.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const size = benchmark ? 2_000 : 200;
const relations = ['organisation_members', 'identities', 'activity_events'] as const;
const dialect = new PgDialect();
interface Plan {
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  'Shared Hit Blocks': number;
  'Shared Read Blocks': number;
  Plans?: Plan[];
}
const work = (p: Plan): number =>
  (p['Actual Rows'] +
    (p['Rows Removed by Filter'] ?? 0) +
    (p['Rows Removed by Join Filter'] ?? 0)) *
    p['Actual Loops'] +
  (p.Plans ?? []).reduce((n, child) => n + work(child), 0);

describe.skipIf(databaseUrl() === null)('organisation detail recount plans', () => {
  let t: TestDatabase;
  const reports: unknown[] = [];
  beforeAll(async () => {
    t = await freshDatabase();
    await t.superuser.query(
      [...relations, 'members', 'member_profiles', 'organisations', 'tags', 'member_tags']
        .map((table) => `alter table ${table} set(autovacuum_enabled=false)`)
        .join(';'),
    );
  });
  afterAll(async () => {
    if (benchmark)
      writeFileSync(
        join(tmpdir(), 'ocmgr-organisation-detail-plans.json'),
        JSON.stringify(reports, null, 2),
      );
    await t?.close();
  });

  async function seed(count: number) {
    const ws = await seedWorkspace(t.system);
    return t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      await tx.execute(sql`with seeded as (
        insert into members(id) select gen_random_uuid() from generate_series(1,${count}) returning id
      ) insert into identities(connection_id,source_kind,external_id,member_id)
        select ${connection}::uuid,'github',id::text||':'||n,id from seeded cross join generate_series(1,3)n`);
      await tx.execute(sql`insert into member_profiles(member_id,attrs)
        select id,jsonb_build_object('name','Member '||id::text) from members`);
      await tx.execute(sql`insert into activity_events(connection_id,identity_id,external_id,type,occurred_at)
        select connection_id,id,id::text,'comment',now()-interval '1 day' from identities`);
      const ids = (
        await tx.execute<{ id: string }>(sql`select id from members order by id`)
      ).rows.map((r) => r.id);
      const staffCount = Math.floor(count / 10);
      await tx.execute(sql`with tag as(insert into tags(name) values('team') returning id)
        insert into member_tags(member_id,tag_id) select m.id,t.id from
        (select id from members order by id limit ${staffCount})m cross join tag t`);
      const organisations = (
        await tx.execute<{ id: string; key: string }>(sql`
        insert into organisations(key,kind,name,member_count,activity_90d,source_counts)
        values('domain:community.example','email_domain','Community',${count},${count * 3},${JSON.stringify({ github: count })}::jsonb),
          ('domain:staff.example','email_domain','Staff',${staffCount},${staffCount * 3},${JSON.stringify({ github: staffCount })}::jsonb)
        returning id,key`)
      ).rows;
      const organisation = organisations.find((o) => o.key === 'domain:community.example')?.id;
      const staff = organisations.find((o) => o.key === 'domain:staff.example')?.id;
      if (!organisation || !staff) throw Error('Missing organisations');
      await tx.execute(sql`insert into organisation_members(organisation_id,member_id,first_seen,last_seen)
        select ${organisation}::uuid,id,now()-interval '30 days',now() from members`);
      await tx.execute(sql`insert into organisation_members(organisation_id,member_id)
        select ${staff}::uuid,id from members order by id limit ${staffCount}`);
      if (count > 0) {
        // Retained activity on a live account that an erasure attributed to a
        // twin must not leak back into the community recount.
        await tx.execute(sql`insert into audit_events(action,actor_type,subjects)
          select 'member.redacted','user',jsonb_build_object('twinIdentityIds',jsonb_build_array(id::text))
          from identities where member_id=${ids[count - 1]}::uuid order by id limit 1`);
        // A selected member has a deep old history, excluded by the 90-day window.
        await tx.execute(sql`insert into activity_events(connection_id,identity_id,external_id,type,occurred_at)
          select ${connection}::uuid,i.id,'old:'||n,'comment',now()-interval '180 days'
          from (select id from identities where member_id=${ids[Math.max(0, count - 2)]}::uuid order by id limit 1)i
          cross join generate_series(1,${benchmark ? 10_000 : 100})n`);
      }
      return { ws, organisation, staff, ids, staffCount };
    });
  }

  it.each([
    ['healthy', []],
    ['all stale', [...relations]],
    ['membership stale', ['organisation_members']],
    ['accounts stale', ['identities']],
    ['activity stale', ['activity_events']],
  ] as const)(
    'preserves community totals, erasure and cursors with %s statistics',
    async (label, stale) => {
      await t.superuser.query('analyze');
      const f = await seed(size);
      const current = [
        'members',
        'member_profiles',
        'organisations',
        'tags',
        'member_tags',
        ...relations,
      ].filter((table) => !(stale as readonly string[]).includes(table));
      await t.superuser.query(current.map((table) => `analyze ${table}`).join(';'));
      await t.db.tenant(f.ws, async (tx) => {
        if (benchmark) await tx.execute(sql`set local statement_timeout='10s'`);
        let communityQuery: SQLWrapper | undefined;
        let activityQuery: SQLWrapper | undefined;
        const proxy = new Proxy(tx, {
          get(target, key, receiver) {
            if (key !== 'execute') return Reflect.get(target, key, receiver);
            return (query: string | SQLWrapper) => {
              if (typeof query !== 'string') {
                const text = dialect.sqlToQuery(query.getSQL()).sql;
                if (text.includes('select o.*,') && text.includes('om_c as'))
                  communityQuery = query;
                if (text.includes('as active_members_prev_90d')) activityQuery = query;
              }
              return target.execute(query);
            };
          },
        }) as TenantTx;
        const result = await getOrganisation(proxy, f.organisation, { team: false, limit: 25 });
        const community = f.ids.slice(f.staffCount);
        expect(result.members).toBe(community.length);
        expect(result.peopleTotal).toBe(community.length);
        expect(result.activity90d).toBe(community.length * 3 - 1);
        expect(result.activeMembers90d).toBe(community.length);
        expect(result.activeMembersPrev90d).toBe(0);
        expect(result.sources).toEqual({ github: community.length });
        expect(result.people.map((p) => p.memberId)).toEqual(community.slice(0, 25));
        expect(result.people.every((p) => !p.team && p.name === `Member ${p.memberId}`)).toBe(true);
        if (!communityQuery) throw Error('Missing community recount');
        const recount = dialect.sqlToQuery(communityQuery.getSQL()).sql;
        expect(recount.includes('i.workspace_id = om_c.workspace_id')).toBe(stale.length > 0);
        if (benchmark) {
          const plan = (
            await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
              sql`explain(analyze,buffers,format json) ${communityQuery.getSQL()}`,
            )
          ).rows[0]?.['QUERY PLAN'][0];
          if (!plan) throw Error('Missing plan');
          reports.push({ label, plan });
          expect(work(plan.Plan)).toBeLessThan(size * 100);
          expect(plan.Plan['Shared Hit Blocks'] + plan.Plan['Shared Read Blocks']).toBeLessThan(
            size * 100,
          );
          if (!activityQuery) throw Error('Missing activity recount');
          const activityPlan = (
            await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
              sql`explain(analyze,buffers,format json) ${activityQuery.getSQL()}`,
            )
          ).rows[0]?.['QUERY PLAN'][0];
          if (!activityPlan) throw Error('Missing activity plan');
          reports.push({ label, activityPlan });
          expect(work(activityPlan.Plan)).toBeLessThan(size * 100);
          expect(
            activityPlan.Plan['Shared Hit Blocks'] + activityPlan.Plan['Shared Read Blocks'],
          ).toBeLessThan(size * 100);
        }
        expect(result.nextCursor).toBeDefined();
        if (!result.nextCursor) throw Error('Missing next cursor');
        const next = await getOrganisation(tx, f.organisation, {
          team: false,
          limit: 25,
          cursor: result.nextCursor,
        });
        expect(next.people.map((p) => p.memberId)).toEqual(community.slice(25, 50));
        const staff = await getOrganisation(tx, f.staff, { team: false });
        expect([staff.members, staff.peopleTotal, staff.activity90d]).toEqual([0, 0, 0]);
        expect(staff.people).toEqual([]);
        expect(staff.nextCursor).toBeUndefined();
        const all = await getOrganisation(tx, f.organisation);
        expect([all.members, all.peopleTotal, all.activity90d]).toEqual([
          community.length,
          size,
          community.length * 3 - 1,
        ]);
        const team = await getOrganisation(tx, f.organisation, { team: true });
        expect(team.peopleTotal).toBe(f.staffCount);
        expect(team.people.every((p) => p.team)).toBe(true);
      });
    },
    120_000,
  );

  it.each([0, 1])('keeps a genuine %i-member detail usable', async (count) => {
    await t.superuser.query('analyze');
    const f = await seed(count);
    await t.db.tenant(f.ws, async (tx) => {
      const result = await getOrganisation(tx, f.organisation, { team: false });
      expect(result.members).toBe(count);
      expect(result.peopleTotal).toBe(count);
      expect(result.nextCursor).toBeUndefined();
    });
  });
});
