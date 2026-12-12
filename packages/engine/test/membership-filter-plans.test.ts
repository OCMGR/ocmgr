/** Filtered reads must preserve membership while bounding stale tenant joins. */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, type TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
} from '../../db/test/harness.js';
import { exportMemberPages } from '../src/exports.js';
import { listMemberIds, listMembers } from '../src/members-list.js';
import { activityTotals, listActivity, searchMemberIds, searchMembers } from '../src/query.js';
import { measurePool } from './measure-pool.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const size = benchmark ? 2000 : 160;
const relations = [
  'members',
  'identities',
  'member_profiles',
  'activity_events',
  'tags',
  'member_tags',
  'organisations',
  'organisation_members',
  'segments',
  'segment_members',
  'segment_memberships',
];
const bind = (text: string, values: unknown[]) =>
  sql.join(
    text
      .split(/(\$\d+)/)
      .map((p) =>
        /^\$\d+$/.test(p) ? sql`${sql.param(values[Number(p.slice(1)) - 1])}` : sql.raw(p),
      ),
    sql``,
  );
type Plan = {
  'Node Type': string;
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
it.skipIf(databaseUrl() === null)(
  'keeps tag, organisation and segment filters bounded across independent statistics',
  async () => {
    const t = await freshDatabase();
    const measured = measurePool(t.pool);
    const db = createDb(measured.pool);
    const reports: unknown[] = [];
    const seed = async () => {
      const ws = await seedWorkspace(t.system);
      return t.db.tenant(ws, async (tx) => {
        const c = await seedConnection(tx);
        await tx.execute(
          sql`insert into members(id)select gen_random_uuid() from generate_series(1,${size})`,
        );
        await tx.execute(
          sql`insert into identities(connection_id,source_kind,external_id,member_id)select ${c}::uuid,'github',id::text||':'||g,id from members cross join generate_series(1,3)g`,
        );
        await tx.execute(
          sql`insert into member_profiles(member_id,attrs)select id,'{"name":"Fixture"}'::jsonb from members`,
        );
        await tx.execute(
          sql`insert into activity_events(connection_id,identity_id,external_id,type,occurred_at,payload)select connection_id,id,id::text,'comment',now()-interval '1 minute','{"title":"Title"}'::jsonb from identities`,
        );
        await tx.execute(sql`insert into tags(name)select 'tag'||g from generate_series(1,25)g`);
        await tx.execute(
          sql`insert into member_tags(member_id,tag_id)select m.id,t.id from members m cross join tags t where t.name in('tag1','tag2')`,
        );
        const ids = (
          await tx.execute<{ id: string }>(sql`select id from members order by id`)
        ).rows.map((r) => r.id);
        const first = ids[0];
        if (!first) throw Error('missing member');
        await tx.execute(
          sql`insert into member_tags(member_id,tag_id)select ${first}::uuid,id from tags where name in('tag3','tag25')`,
        );
        await tx.execute(sql`update tags set deleted_at=now() where name='tag25'`);
        await tx.execute(sql`insert into tags(name)values('team')`);
        await tx.execute(
          sql`insert into member_tags(member_id,tag_id)select ${first}::uuid,id from tags where name='team'`,
        );
        const tag = (await tx.execute<{ id: string }>(sql`select id from tags where name='tag1'`))
          .rows[0]?.id;
        await tx.execute(
          sql`insert into organisations(key,kind,name,member_count)select 'domain:org'||g||'.test','email_domain','Org '||g,10 from generate_series(1,${size / 10})g`,
        );
        await tx.execute(
          sql`insert into organisation_members(organisation_id,member_id)select o.id,m.id from(select id,row_number()over(order by id)n from members)m join(select id,row_number()over(order by id)n from organisations)o on o.n=(m.n-1)/10+1`,
        );
        const org = (
          await tx.execute<{ id: string }>(
            sql`select organisation_id id from organisation_members where member_id=${first}::uuid`,
          )
        ).rows[0]?.id;
        await tx.execute(
          sql`insert into segments(name)select 'Segment '||g from generate_series(1,25)g`,
        );
        await tx.execute(
          sql`insert into segment_members(segment_id,member_id)select s.id,m.id from segments s cross join members m`,
        );
        await tx.execute(
          sql`insert into segment_memberships(segment_id,member_id,kind)select segment_id,member_id,'explicit' from segment_members`,
        );
        const segment = (
          await tx.execute<{ id: string }>(sql`select id from segments order by name limit 1`)
        ).rows[0]?.id;
        if (!tag || !org || !segment) throw Error('missing labels');
        return { ws, first, tag, org, segment, ids };
      });
    };
    try {
      await t.superuser.query(
        relations.map((r) => `alter table ${r} set(autovacuum_enabled=false)`).join(';'),
      );
      const healthy = await seed();
      await t.superuser.query('analyze');
      const states = [
        'healthy',
        'unseen',
        'members',
        'member_tags',
        'tags',
        'organisation_members',
        'organisations',
        'segment_memberships',
        'identities',
        'activity_events',
        'reanalyzed',
      ];
      for (const state of states) {
        if (state !== 'healthy') await t.superuser.query('analyze');
        const f = state === 'healthy' ? healthy : await seed();
        if (!['healthy', 'unseen'].includes(state))
          await t.superuser.query(
            relations
              .filter((r) => r !== state)
              .map((r) => `analyze ${r}`)
              .join(';'),
          );
        const calls: [string, (tx: TenantTx) => Promise<unknown>][] = [
          [
            'search-tags',
            async (tx) => {
              const r = await searchMembers(tx, { tags: ['tag1'], limit: 25 });
              expect(r.total).toBe(size);
              expect(r.members).toHaveLength(25);
              return r.total;
            },
          ],
          [
            'search-ids',
            async (tx) => {
              const r = await searchMemberIds(tx, { tags: ['tag1'] });
              expect(new Set(r)).toEqual(new Set(f.ids));
              return r.length;
            },
          ],
          [
            'member-tags',
            async (tx) => {
              const r = await listMembers(tx, { tags: ['tag1'], limit: 25 });
              expect(r.total).toBe(size);
              expect(r.members).toHaveLength(25);
              return r.total;
            },
          ],
          [
            'member-ids',
            async (tx) => {
              const r = await listMemberIds(tx, { tags: ['tag1'] });
              expect(new Set(r)).toEqual(new Set(f.ids));
              return r.length;
            },
          ],
          [
            'member-org',
            async (tx) => {
              const r = await listMembers(tx, { organisation: f.org, limit: 25 });
              expect(r.total).toBe(10);
              expect(r.members).toHaveLength(10);
              return r.total;
            },
          ],
          [
            'actor-tag',
            async (tx) => {
              const options = { actorTags: ['tag1'] };
              const r = await listActivity(tx, { ...options, limit: 25 });
              expect(r.events).toHaveLength(25);
              const totals = await activityTotals(tx, options);
              expect(totals.total).toBe(size * 3);
              return totals;
            },
          ],
          [
            'activity-org',
            async (tx) => {
              const options = { organisation: f.org };
              const r = await listActivity(tx, { ...options, limit: 25 });
              expect(r.events).toHaveLength(25);
              const totals = await activityTotals(tx, options);
              expect(totals.total).toBe(30);
              return totals;
            },
          ],
          [
            'activity-segment',
            async (tx) => {
              const options = { segment: f.segment };
              const r = await listActivity(tx, { ...options, limit: 25 });
              expect(r.events).toHaveLength(25);
              const totals = await activityTotals(tx, options);
              expect(totals.total).toBe(size * 3);
              return totals;
            },
          ],
        ];
        for (const [name, call] of calls) {
          measured.statements.length = 0;
          const start = performance.now();
          const result = await db.tenant(f.ws, async (tx) => {
            if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
            return call(tx);
          });
          const elapsedMs = performance.now() - start;
          const actual = measured.statements.slice();
          const plans: unknown[] = [];
          if (benchmark)
            for (const q of actual.filter(
              (q) =>
                /^\s*(select|with)/i.test(q.text) &&
                (/from "members" m/.test(q.text) || /with activity_page|as total,/.test(q.text)),
            )) {
              const plan = await t.db.tenant(f.ws, async (tx) => {
                await tx.execute(sql`set local statement_timeout='5s'`);
                for (const setting of actual
                  .slice(0, actual.indexOf(q))
                  .filter((s) => /set_config\('(?:enable_nestloop|jit)'/.test(s.text)))
                  await tx.execute(bind(setting.text, setting.values));
                return (
                  await tx.execute(
                    sql`explain(analyze,buffers,format json)${bind(q.text, q.values)}`,
                  )
                ).rows[0]?.['QUERY PLAN'] as { Plan: Plan; 'Execution Time': number }[];
              });
              const root = plan[0]?.Plan;
              if (!root) throw Error('missing plan');
              const work = nodes(root).reduce(
                (n, p) =>
                  n +
                  (p['Actual Rows'] +
                    (p['Rows Removed by Filter'] ?? 0) +
                    (p['Rows Removed by Join Filter'] ?? 0)) *
                    p['Actual Loops'],
                0,
              );
              const buffers = root['Shared Hit Blocks'] + root['Shared Read Blocks'];
              plans.push({ text: q.text, plan, work, buffers });
              expect(work, `${state}/${name} whole work`).toBeLessThan(size * 350);
              expect(buffers, `${state}/${name} buffers`).toBeLessThan(size * 180);
            }
          reports.push({ state, name, elapsedMs, result, plans });
          writeFileSync(
            join(tmpdir(), 'ocmgr-membership-filter-benchmark.json'),
            JSON.stringify(reports, null, 2),
          );
        }
        // Result controls exercise OR names/IDs, blanks, deleted tags, team, sparse
        // intersections and the actual streaming export's selected member set.
        await db.tenant(f.ws, async (tx) => {
          if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
          expect(
            (await searchMembers(tx, { tags: [' TAG3 ', 'tag4', 'tag3'] })).members.map(
              (m) => m.memberId,
            ),
          ).toEqual([f.first]);
          expect((await searchMembers(tx, { tags: [f.tag] })).total).toBe(size);
          expect((await searchMembers(tx, { tags: ['tag25'] })).total).toBe(0);
          const before = measured.statements.length;
          expect(await searchMemberIds(tx, { tags: ['  '] })).toHaveLength(0);
          expect(measured.statements.slice(before).some((q) => /^explain/i.test(q.text))).toBe(
            false,
          );
          expect((await listMembers(tx, { tags: ['tag4'] })).total).toBe(0);
          expect((await listMembers(tx, { tags: ['tag3'], team: false })).total).toBe(0);
          expect((await listMembers(tx, { tags: ['tag3'], team: true })).total).toBe(1);
          expect((await activityTotals(tx, { actorTags: ['tag1'], team: false })).total).toBe(
            (size - 1) * 3,
          );
          expect((await activityTotals(tx, { actorTags: ['tag1'], team: true })).total).toBe(3);
          expect(
            (await activityTotals(tx, { actorTags: ['tag3'], organisation: f.org })).total,
          ).toBe(3);
          expect(
            (
              await listMembers(tx, {
                filter: {
                  all: [
                    { field: 'contact.tags', op: 'any_of', value: ['tag1'] },
                    { field: 'contact.tags', op: 'any_of', value: ['tag3'] },
                  ],
                },
              })
            ).total,
          ).toBe(1);
          expect(
            (
              await listMembers(tx, {
                filter: {
                  any: [
                    { field: 'contact.tags', op: 'any_of', value: ['tag3'] },
                    { field: 'contact.tags', op: 'any_of', value: ['tag4'] },
                  ],
                },
              })
            ).total,
          ).toBe(1);
        });
        const exported = [];
        for await (const page of exportMemberPages((fn) => db.tenant(f.ws, fn), { tags: ['tag3'] }))
          exported.push(...page);
        expect(exported.map((m) => m.memberId)).toEqual([f.first]);
      }
    } finally {
      await t.close();
    }
  },
  180000,
);
