import type { TenantTx } from '@ocmgr/db';
import { type SQLWrapper, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  getOrganisation,
  type ListOrganisationsOptions,
  listOrganisations,
} from '../src/organisations.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';

const tables = [
  'members',
  'identities',
  'activity_events',
  'organisations',
  'organisation_members',
] as const;
const size = 800;
interface Plan {
  'Subplan Name'?: string;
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
const activityWork = (p: Plan & { 'Relation Name'?: string }): number =>
  (p['Relation Name'] === 'activity_events'
    ? (p['Actual Rows'] + (p['Rows Removed by Filter'] ?? 0)) * p['Actual Loops']
    : 0) + (p.Plans ?? []).reduce((n, child) => n + activityWork(child), 0);
const text = (q: string | SQLWrapper) =>
  typeof q === 'string' ? q : new PgDialect().sqlToQuery(q.getSQL()).sql;
const settings = sql`select current_setting('jit') as jit,current_setting('enable_nestloop') as nestloop`;

describe.skipIf(databaseUrl() === null)(
  'organisation reads with independently stale relations',
  () => {
    let t: TestDatabase;
    async function seed(count = size) {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const c = await seedConnection(tx);
        await tx.execute(
          sql`with seeded as(insert into members(id)select gen_random_uuid()from generate_series(1,${count})returning id) insert into identities(connection_id,source_kind,external_id,member_id)select ${c}::uuid,'github',id::text,id from seeded`,
        );
        await tx.execute(
          sql`insert into activity_events(connection_id,external_id,identity_id,type,occurred_at)select ${c}::uuid,i.id::text||':'||n,i.id,'comment',now()-n*interval '1 hour' from identities i cross join generate_series(1,5)n`,
        );
        await tx.execute(
          sql`insert into organisations(id,key,kind,name,member_count)select id,'domain:'||id||'.example','email_domain',case when row_number()over(order by id)<=10 then 'Selected' else 'Other' end,1 from members`,
        );
        await tx.execute(
          sql`insert into organisation_members(organisation_id,member_id)select id,id from members`,
        );
        await tx.execute(
          sql`with tag as(insert into tags(name)values('team')returning id) insert into member_tags(member_id,tag_id)select m.id,t.id from (select id from members order by id limit 1)m cross join tag t`,
        );
      });
      return ws;
    }
    async function mixed() {
      await t.superuser.query(tables.map((x) => `analyze ${x}`).join(';'));
      const ws = await seed();
      await t.superuser.query('analyze members;analyze organisations');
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
      await t?.close();
    });
    it.each([
      ['healthy', []],
      ['mixed', ['identities', 'activity_events', 'organisation_members']],
      ['all stale', [...tables]],
      ['organisations stale', ['organisations']],
    ] as const)(
      'preserves exact community pages and bounded aggregate work with %s statistics',
      async (name, stale) => {
        await t.superuser.query(tables.map((x) => `analyze ${x}`).join(';'));
        const ws = await seed();
        const current = tables.filter((x) => !(stale as readonly string[]).includes(x));
        if (current.length) await t.superuser.query(current.map((x) => `analyze ${x}`).join(';'));
        await t.db.tenant(ws, async (tx) => {
          await tx.execute(sql`set local jit=on;set local enable_nestloop=on`);
          const ids = (
            await tx.execute<{ id: string }>(sql`select id from members order by id`)
          ).rows.map((r) => r.id);
          const proxy = new Proxy(tx, {
            get(target, key, receiver) {
              if (key === 'execute')
                return async (q: string | SQLWrapper) => {
                  if (benchmark && text(q).includes('select o.*,') && typeof q !== 'string') {
                    // The exact production page includes the count-selected narrow plan.
                    const plan = await target.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
                      sql`explain(analyze,buffers,format json) ${q.getSQL()}`,
                    );
                    const root = plan.rows[0]?.['QUERY PLAN'][0]?.Plan;
                    if (!root) throw Error('missing plan');
                    expect(work(root)).toBeLessThan(size * 200);
                    // A materialised member count still accompanies live engagement.
                    // No sort should read every event once per account.
                    expect(activityWork(root)).toBeLessThan(size * 25);
                  }
                  return target.execute(q);
                };
              return Reflect.get(target, key, receiver);
            },
          }) as TenantTx;
          for (const options of [
            { sort: 'name' },
            { sort: 'members' },
            { sort: 'impact' },
            { sort: 'impact', team: false },
            { sort: 'name', team: false },
            { sort: 'impact', team: false, query: 'Selected' },
            { sort: 'members', query: 'Other' },
          ] satisfies ListOrganisationsOptions[]) {
            const capture = vi.spyOn(tx, 'execute');
            const result = await listOrganisations(proxy, { ...options, limit: 25 });
            const queries = capture.mock.calls.map(([q]) => text(q));
            capture.mockRestore();
            expect(queries.some((q) => q.includes("set_config('enable_nestloop','off'"))).toBe(
              name !== 'healthy',
            );
            const selected = 'query' in options;
            expect(queries.some((q) => q.includes('as memberships'))).toBe(selected);
            const community = 'team' in options && options.team === false;
            const matches = !selected
              ? ids
              : options.query === 'Other'
                ? ids.slice(10)
                : ids.slice(0, 10);
            const expected = matches.filter((id) => !community || id !== ids[0]);
            const ordered =
              options.sort === 'name' || options.sort === 'members'
                ? [
                    ...expected.filter((id) => ids.indexOf(id) >= 10),
                    ...expected.filter((id) => ids.indexOf(id) < 10),
                  ]
                : expected;
            expect(result.total).toBe(expected.length);
            expect(result.organisations.map((o) => o.id)).toEqual(ordered.slice(0, 25));
            if (community)
              expect(
                result.organisations.every(
                  (o) => o.members === 1 && o.activity90d === 5 && o.sources.github === 1,
                ),
              ).toBe(true);
            if (result.nextCursor) {
              const next = await listOrganisations(tx, {
                ...options,
                limit: 25,
                cursor: result.nextCursor,
              });
              expect(next.organisations.map((o) => o.id)).toEqual(ordered.slice(25, 50));
            }
            expect((await tx.execute(settings)).rows).toEqual([{ jit: 'on', nestloop: 'on' }]);
          }
          expect(
            (await listOrganisations(tx, { team: false, sort: 'impact', query: 'Absent' }))
              .organisations,
          ).toEqual([]);
        });
      },
    );
    it.each([
      [false, false, 'name'],
      [false, true, 'name'],
      [true, false, 'name'],
      [true, true, 'name'],
      [false, false, 'impact'],
      [true, false, 'impact'],
    ] as const)(
      'bounds narrow count and page activity reads with team=%s, aggregate filter=%s, sort=%s',
      async (team, aggregate, sort) => {
        const ws = await seed();
        await t.superuser.query(tables.map((x) => `analyze ${x}`).join(';'));
        await t.db.tenant(ws, async (tx) => {
          const plans: Plan[] = [];
          const proxy = new Proxy(tx, {
            get(target, key, receiver) {
              if (key === 'execute')
                return async (q: string | SQLWrapper) => {
                  const query = text(q);
                  if (
                    benchmark &&
                    typeof q !== 'string' &&
                    (query.includes('select count(*)::int as n,') || query.includes('as tag_names'))
                  ) {
                    const plan = await target.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
                      sql`explain(analyze,buffers,format json) ${q.getSQL()}`,
                    );
                    const root = plan.rows[0]?.['QUERY PLAN'][0]?.Plan;
                    if (!root) throw Error('missing plan');
                    plans.push(root);
                  }
                  return target.execute(q);
                };
              return Reflect.get(target, key, receiver);
            },
          }) as TenantTx;
          const result = await listOrganisations(proxy, {
            team,
            query: 'Selected',
            ...(aggregate ? { minMembers: 1 } : {}),
            sort,
            limit: 1,
          });
          expect(result.total).toBe(team ? 10 : 9);
          expect(result.organisations).toHaveLength(1);
          expect(result.organisations[0]).toMatchObject({
            name: 'Selected',
            members: 1,
            activeMembers90d: 1,
          });
          if (benchmark) {
            expect(plans).toHaveLength(2);
            // Ten selected accounts have fifty events, independent of the 790 unrelated organisations.
            for (const plan of plans) expect(activityWork(plan)).toBeLessThan(500);
          }
        });
      },
    );

    it('counts the same snapshot as the page when the selection changes after sizing', async () => {
      const ws = await seed(1);
      await t.db.tenant(ws, async (tx) => {
        let inserted = false;
        const reader = new Proxy(tx, {
          get(target, key, receiver) {
            if (key === 'execute')
              return async (q: string | SQLWrapper) => {
                const result = await target.execute(q);
                if (!inserted && text(q).includes('as memberships')) {
                  inserted = true;
                  await t.db.tenant(ws, (writer) =>
                    writer.execute(sql`insert into organisations(key,kind,name,member_count,first_seen)
                      values ('domain:new.example','email_domain','Selected new',0,now())`),
                  );
                }
                return result;
              };
            return Reflect.get(target, key, receiver);
          },
        });
        const page = await listOrganisations(reader, { query: 'Selected', sort: 'name', limit: 1 });
        expect(inserted).toBe(true);
        expect(page).toMatchObject({ total: 2, newThisMonth: 1, warmingCount: 0 });
        expect(page.nextCursor).toBeDefined();
      });
    });

    it('limits a small organisation detail to its own activity on healthy statistics', async () => {
      const ws = await seed();
      await t.superuser.query(tables.map((x) => `analyze ${x}`).join(';'));
      await t.db.tenant(ws, async (tx) => {
        const [org] = (
          await tx.execute<{ id: string }>(
            sql`select id from organisations order by id desc limit 1`,
          )
        ).rows;
        if (!org) throw Error('Missing fixture');
        const capture = vi.spyOn(tx, 'execute');
        const detail = await getOrganisation(tx, org.id);
        const query = capture.mock.calls.find(([q]) =>
          text(q).includes('as active_members_prev_90d'),
        )?.[0];
        capture.mockRestore();
        expect(detail.activeMembers90d).toBe(1);
        if (!query || typeof query === 'string') throw Error('Missing detail activity');
        if (benchmark) {
          const result = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
            sql`explain(analyze, buffers, format json) ${query.getSQL()}`,
          );
          const plan = result.rows[0]?.['QUERY PLAN'][0]?.Plan;
          if (!plan) throw Error('Missing detail plan');
          expect(activityWork(plan)).toBe(5);
        }
      });
    });

    it('limits activity to community contributors in a large organisation', async () => {
      const ws = await seed();
      const org = await t.db.tenant(ws, async (tx) => {
        const [row] = (
          await tx.execute<{ id: string }>(
            sql`select id from organisations order by id desc limit 1`,
          )
        ).rows;
        if (!row) throw Error('Missing fixture');
        // 600 more people, including the staff member (lowest id), make this a
        // broad detail. The other 199 active people belong to other organisations.
        await tx.execute(sql`insert into organisation_members(organisation_id,member_id)
          select ${row.id}::uuid,id from members order by id limit 600`);
        await tx.execute(sql`update organisations set member_count=601 where id=${row.id}::uuid`);
        return row;
      });
      // Healthy statistics keep this on the broad (unbounded) detail path.
      await t.superuser.query(tables.map((x) => `analyze ${x}`).join(';'));
      await t.db.tenant(ws, async (tx) => {
        const capture = vi.spyOn(tx, 'execute');
        const detail = await getOrganisation(tx, org.id);
        const query = capture.mock.calls.find(([q]) =>
          text(q).includes('as active_members_prev_90d'),
        )?.[0];
        capture.mockRestore();
        if (!query || typeof query === 'string') throw Error('Missing detail activity');
        if (benchmark) {
          const plan = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
            sql`explain(analyze,buffers,format json) ${query.getSQL()}`,
          );
          const root = plan.rows[0]?.['QUERY PLAN'][0]?.Plan;
          if (!root) throw Error('Missing detail plan');
          const nodes = (p: Plan): Plan[] => [p, ...(p.Plans ?? []).flatMap(nodes)];
          const grouped = nodes(root).find((p) => p['Subplan Name'] === 'CTE contributions');
          // Exclude unrelated people before grouping and avoid rejoining
          // all members to all contributions on a skewed membership estimate.
          expect(grouped?.['Actual Rows']).toBe(600);
          expect(work(root)).toBeLessThan(size * 100);
        }
        expect(detail).toMatchObject({ activeMembers90d: 600, activeMembersPrev90d: 0 });
      });
    });

    it('leaves people outside every organisation out of the full list', async () => {
      const ws = await seed();
      await t.db.tenant(ws, async (tx) => {
        await tx.execute(sql`delete from organisation_members where organisation_id not in
          (select id from organisations where name='Selected')`);
        await tx.execute(sql`update organisations set member_count=0 where name<>'Selected'`);
      });
      await t.superuser.query(tables.map((x) => `analyze ${x}`).join(';'));
      await t.db.tenant(ws, async (tx) => {
        const capture = vi.spyOn(tx, 'execute');
        const page = await listOrganisations(tx, { sort: 'members', limit: 25 });
        const query = capture.mock.calls.find(([q]) =>
          text(q).includes('as active_members_prev_90d'),
        )?.[0];
        capture.mockRestore();
        expect(page.total).toBe(size);
        expect(page.organisations.filter((o) => o.activeMembers90d === 1)).toHaveLength(10);
        if (!query || typeof query === 'string') throw Error('Missing page activity');
        if (benchmark) {
          const plan = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
            sql`explain(analyze,buffers,format json) ${query.getSQL()}`,
          );
          const root = plan.rows[0]?.['QUERY PLAN'][0]?.Plan;
          if (!root) throw Error('Missing page plan');
          const nodes = (p: Plan): Plan[] => [p, ...(p.Plans ?? []).flatMap(nodes)];
          // The other 790 people have activity but no organisation to show it on.
          const grouped = nodes(root).find((p) => p['Subplan Name'] === 'CTE contributions');
          expect(grouped?.['Actual Rows']).toBe(10);
        }
      });
    });

    it.each([0, 1])('keeps normal settings for a genuine %i-row tenant', async (count) => {
      await t.superuser.query(tables.map((x) => `analyze ${x}`).join(';'));
      const ws = await seed(count);
      await t.db.tenant(ws, async (tx) => {
        const capture = vi.spyOn(tx, 'execute');
        const result = await listOrganisations(tx, { sort: 'impact' });
        const queries = capture.mock.calls.map(([q]) => text(q));
        capture.mockRestore();
        expect(result.total).toBe(count);
        expect(queries.some((q) => q.includes('organisation_relation_sample'))).toBe(true);
        expect(queries.some((q) => q.includes('set_config('))).toBe(false);
      });
    });
    it.each([
      ['on', 'on'],
      ['on', 'off'],
      ['off', 'on'],
      ['off', 'off'],
    ] as const)('restores jit=%s/nestloop=%s', async (jit, nestloop) => {
      const ws = await mixed();
      await t.db.tenant(ws, async (tx) => {
        await tx.execute(
          sql`select set_config('jit',${jit},true),set_config('enable_nestloop',${nestloop},true)`,
        );
        expect((await listOrganisations(tx, { sort: 'impact', team: false })).total).toBe(size - 1);
        expect((await tx.execute(settings)).rows).toEqual([{ jit, nestloop }]);
      });
    });
    it.each(['count', 'page'])(
      'preserves %s SQL failure and restores settings at savepoint rollback',
      async (kind) => {
        const ws = await mixed();
        await t.db.tenant(ws, async (tx) => {
          await tx.execute(sql`set local jit=on;set local enable_nestloop=on`);
          await expect(
            tx.transaction(async (inner) => {
              const tenant = Object.assign(inner, { workspaceId: ws }) as TenantTx;
              const broken = new Proxy(tenant, {
                get(target, key, receiver) {
                  if (key === 'execute')
                    return (q: string | SQLWrapper) =>
                      target.execute(
                        text(q).includes(
                          kind === 'count' ? 'select count(*)::int as n,' : 'select o.*,',
                        )
                          ? sql`select 1/0`
                          : q,
                      );
                  return Reflect.get(target, key, receiver);
                },
              });
              await listOrganisations(broken, { query: 'Selected', team: false, sort: 'impact' });
            }),
          ).rejects.toMatchObject({ cause: { code: '22012' } });
          expect((await tx.execute(settings)).rows).toEqual([{ jit: 'on', nestloop: 'on' }]);
        });
      },
    );
  },
);
