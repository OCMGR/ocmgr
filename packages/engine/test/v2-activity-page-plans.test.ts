/** Actual v2 page/count recovery retains filters and scales with relevant activity. */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  type ActivityPageOptions,
  activityPage,
  oneActivity,
} from '../../../apps/api/src/v2/activities.js';
import { contactPage } from '../../../apps/api/src/v2/contacts.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
} from '../../db/test/harness.js';
import { measurePool } from './measure-pool.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const varying = ['identities', 'activity_events', 'organisations', 'organisation_members'];
const tables = [...varying, 'members', 'connections', 'audit_events'];
type Plan = {
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  Plans?: Plan[];
};
const work = (p: Plan): number =>
  ((p['Actual Rows'] ?? 0) +
    (p['Rows Removed by Filter'] ?? 0) +
    (p['Rows Removed by Join Filter'] ?? 0)) *
    (p['Actual Loops'] ?? 1) +
  (p.Plans ?? []).reduce((n, c) => n + work(c), 0);
const bind = (text: string, values: unknown[]) =>
  sql.join(
    text
      .split(/\$(\d+)/)
      .map((part, n) => (n % 2 ? sql`${sql.param(values[Number(part) - 1])}` : sql.raw(part))),
    sql``,
  );
const fail = (error: unknown) => {
  const e = error as {
    message?: string;
    code?: string;
    cause?: { message?: string; code?: string };
  };
  return {
    message: e.message ?? String(error),
    cause: e.cause?.message,
    code: e.code ?? e.cause?.code,
  };
};

it.skipIf(databaseUrl() === null)(
  'keeps v2 activity pages/counts exact and bounded across independent statistics',
  async () => {
    const t = await freshDatabase(),
      meter = measurePool(t.pool),
      db = createDb(meter.pool),
      reports: { error?: unknown; plans: { error?: unknown }[] }[] = [];
    let previous: { member: string; activity: string } | undefined;
    try {
      for (const table of tables)
        await t.superuser.query(`alter table ${table} set(autovacuum_enabled=false)`);
      // Keep both six-event tenants represented exactly in ANALYZE. At benchmark
      // scale a random 30k-row sample can put the next unseen tenant above the
      // ten-row recovery threshold before its activity has been analysed.
      await t.superuser.query(
        'alter table activity_events alter column workspace_id set statistics 1000',
      );
      for (const shape of [
        { name: 'tiny', size: 3, history: 1 },
        { name: 'normal', size: 1000, history: benchmark ? 20 : 4 },
      ])
        for (const state of shape.name === 'tiny'
          ? ['healthy', 'unseen']
          : ['healthy', 'unseen', ...varying]) {
          await t.superuser.query('analyze');
          const ws = await seedWorkspace(t.system);
          const f = await t.db.tenant(ws, async (tx) => {
            const connection = await seedConnection(tx);
            await tx.execute(
              sql`update connections set name='activity fixture' where id=${connection}::uuid`,
            );
            await tx.execute(
              sql`insert into members(id) select gen_random_uuid() from generate_series(1,${shape.size})`,
            );
            const members = (
              await tx.execute<{ id: string }>(sql`select id from members order by id`)
            ).rows.map((r) => r.id);
            const erased = members.at(-1),
              inactive = members.at(-2),
              selected = members[1],
              survivor = members[0];
            if (!erased || !inactive || !selected || !survivor)
              throw Error('missing fixture members');
            // An inactive holder without an erasure marker remains visible to this API;
            // unlike contactPage, activityPage does not add an active-status predicate.
            await tx.execute(
              sql`update members set status='tombstone',merged_into=${survivor}::uuid where id=${inactive}::uuid`,
            );
            await tx.execute(sql`insert into identities(connection_id,source_kind,external_id,member_id)
      select ${connection}::uuid,'github',m.id::text||':'||n,m.id from members m cross join generate_series(1,2)n`);
            await tx.execute(sql`insert into activity_events(connection_id,identity_id,external_id,type,occurred_at,payload)
      select ${connection}::uuid,i.id,i.id::text||':'||n,case when n%2=0 then 'created_post' else 'viewed_post' end,
       '2026-01-01'::timestamptz+m.rn*interval '1 hour'+n*interval '1 second',null
      from identities i join(select id,row_number()over(order by id)rn from members)m on m.id=i.member_id cross join generate_series(1,${shape.history})n`);
            // A narrow date window must not read the selected accounts' old history.
            if (shape.name === 'normal')
              await tx.execute(sql`insert into activity_events(connection_id,identity_id,external_id,type,occurred_at,payload)
      select ${connection}::uuid,i.id,'old:'||i.id::text||':'||n,'viewed_post',
       '2020-01-01'::timestamptz+n*interval '1 second',null
      from identities i cross join generate_series(1,${benchmark ? 2000 : 20})n where i.member_id=${selected}::uuid`);
            const twin = (
              await tx.execute<{ id: string }>(
                sql`select id from identities where member_id=${selected}::uuid order by id limit 1`,
              )
            ).rows[0]?.id;
            if (!twin) throw Error('missing twin');
            await tx.execute(
              sql`insert into audit_events(action,actor_type,subjects) values('member.redacted','system',jsonb_build_object('memberId',${erased}::text,'twinIdentityIds',jsonb_build_array(${twin}::text)))`,
            );
            // Many unrelated organisations/memberships make selective org filters meaningful.
            await tx.execute(sql`insert into organisations(key,kind,name,member_count)
      select 'domain:org-'||n||'.example','email_domain','Org '||n,1 from generate_series(1,${shape.size})n`);
            await tx.execute(sql`insert into organisation_members(organisation_id,member_id)
      select o.id,m.id from(select id,row_number()over(order by key)rn from organisations)o
      join(select id,row_number()over(order by id)rn from members)m using(rn)
      where o.id<>(select id from organisations where key='domain:org-1.example')`);
            const org = (
              await tx.execute<{ id: string }>(
                sql`select id from organisations where key='domain:org-1.example'`,
              )
            ).rows[0]?.id;
            if (!org) throw Error('missing organisation');
            const alias = (
              await tx.execute<{ id: string }>(sql`insert into organisations(key,kind,name)
              values('domain:legacy.example','email_domain','Legacy') returning id`)
            ).rows[0]?.id;
            if (!alias) throw Error('missing alias');
            await tx.execute(sql`insert into organisation_aliases(alias_key,canonical_key)
              values('domain:legacy.example','domain:org-1.example')`);
            // The selected organisation is populated only below. Database collation can
            // place org-1 among org-10/100, so never infer its initial mapped member.
            const orgMembers = members.slice(0, Math.min(25, shape.size));
            await tx.execute(sql`insert into organisation_members(organisation_id,member_id)
      select ${org}::uuid,id from members where id=any(${sql.param(orgMembers)}::uuid[]) on conflict do nothing`);
            const assigned = (
              await tx.execute<{ member_id: string }>(
                sql`select member_id from organisation_members where organisation_id=${org}::uuid`,
              )
            ).rows.map((r) => r.member_id);
            expect(new Set(assigned)).toEqual(new Set(orgMembers));
            // Keep fixture reads independent of the join being diagnosed; stale statistics
            // must not make setup time out before the actual activityPage call runs.
            const ownerRows = (
              await tx.execute<{ id: string; member_id: string }>(
                sql`select id,member_id from identities`,
              )
            ).rows;
            const owners = new Map(ownerRows.map((r) => [r.id, r.member_id]));
            const eventRows = (
              await tx.execute<{
                id: string;
                identity_id: string;
                type: string;
                occurred_at: Date | string;
              }>(sql`select id,identity_id,type,occurred_at from activity_events`)
            ).rows;
            const rows = eventRows.map((r) => {
              const member_id = owners.get(r.identity_id);
              if (!member_id) throw Error('missing oracle owner');
              return { ...r, member_id };
            });
            // Oracle uses generated memberships and marker IDs, never production predicates.
            const visible = rows
              .filter((r) => r.member_id !== erased && r.identity_id !== twin)
              .sort(
                (a, b) =>
                  new Date(b.occurred_at).valueOf() - new Date(a.occurred_at).valueOf() ||
                  a.id.localeCompare(b.id),
              );
            return {
              visible,
              selected,
              erased,
              inactive,
              org,
              alias,
              orgMembers,
              connection,
              totalEvents: rows.length,
            };
          });
          for (const table of tables)
            if (
              state === 'healthy' ||
              !varying.includes(table) ||
              (state !== 'unseen' && state !== table)
            )
              await t.superuser.query(`analyze ${table}`);
          // Both v2 lists accept the same organisation selector. Contact pages
          // exclude inactive and erased members and use the selector for their count too.
          meter.statements.length = 0;
          const contacts = await db.tenant(ws, (tx) =>
            contactPage(tx, {
              organizationId: `o_${f.alias}`,
              publicUrl: 'https://example.test',
              cols: new Set(),
              offset: 0,
              limit: 10,
              direction: 'asc',
              wantsRecordCount: true,
            }),
          );
          const active = f.orgMembers.filter((id) => id !== f.erased && id !== f.inactive);
          expect(contacts.recordCount).toBe(active.length);
          expect(contacts.contacts.map((c) => c.id)).toEqual(
            active.slice(0, 10).map((id) => `c_${id}`),
          );
          expect(contacts.hasMore).toBe(active.length > 10);
          if (benchmark) {
            const reads = meter.statements.filter(
              (q) =>
                q.text.includes('from "members" m') && q.text.includes('"organisation_members" om'),
            );
            expect(reads).toHaveLength(2);
            const resolutions = meter.statements.filter((q) =>
              q.text.includes('left join organisation_aliases a'),
            );
            expect(resolutions).toHaveLength(1);
            for (const read of [...resolutions, ...reads]) {
              const plan = await t.db.tenant(ws, async (tx) => {
                await tx.execute(sql`set local statement_timeout='5s'`);
                return (
                  await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
                    sql`explain(analyze,buffers,format json) ${bind(read.text, read.values)}`,
                  )
                ).rows[0]?.['QUERY PLAN'][0]?.Plan;
              });
              if (!plan) throw Error('missing organisation contact plan');
              expect(work(plan), `contact ${state} whole plan work`).toBeLessThan(
                read === resolutions[0] ? 200 : 1500 + shape.size * 30,
              );
            }
          }
          const cases = [
            'broad',
            'member',
            'org-id',
            'org-key',
            'erased',
            'empty',
            'window',
            'org-window',
            'id-order',
            'ascending',
            'next-page',
            'no-count',
          ] as const;
          for (const selection of cases) {
            const scopedMember =
              selection === 'member' || selection === 'window' || selection === 'erased';
            const scopedOrg = selection.startsWith('org-') || selection === 'empty';
            const window = selection === 'window' || selection === 'org-window';
            const options: ActivityPageOptions = {
              limit: 25,
              offset: selection === 'next-page' ? 25 : 0,
              direction: selection === 'ascending' ? 'asc' : 'desc',
              ...(selection === 'id-order' ? { sort: 'id' } : {}),
              cols: new Set([
                'contactid',
                'content',
                'providerid',
                'providername',
                'sentiment',
                'subSourceNames'.toLowerCase(),
              ]),
              wantsRecordCount: selection !== 'no-count',
              ...(scopedMember ? { memberId: selection === 'erased' ? f.erased : f.selected } : {}),
              ...(scopedOrg
                ? {
                    organizationId:
                      selection === 'org-id'
                        ? `o_${f.org}`
                        : selection === 'empty'
                          ? 'domain:missing.example'
                          : 'domain:legacy.example',
                  }
                : {}),
              ...(window
                ? { startDate: '2026-01-01T00:00:00Z', endDate: '2027-01-01T00:00:00Z' }
                : {}),
            };
            const expected = f.visible
              .filter(
                (r) =>
                  (!scopedMember || r.member_id === options.memberId) &&
                  (!scopedOrg || (selection !== 'empty' && f.orgMembers.includes(r.member_id))) &&
                  (!window || new Date(r.occurred_at).valueOf() >= Date.parse('2026-01-01')),
              )
              .sort((a, b) =>
                selection === 'id-order'
                  ? b.id.localeCompare(a.id)
                  : (options.direction === 'asc' ? 1 : -1) *
                      (new Date(a.occurred_at).valueOf() - new Date(b.occurred_at).valueOf()) ||
                    a.id.localeCompare(b.id),
              );
            meter.statements.length = 0;
            let error: unknown,
              ms = 0;
            const start = performance.now();
            try {
              const result = await db.tenant(ws, async (tx) => {
                if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
                return activityPage(tx, options);
              });
              ms = performance.now() - start;
              expect(result.recordCount).toBe(
                options.wantsRecordCount ? expected.length : undefined,
              );
              expect(result.hasMore).toBe(options.offset + options.limit < expected.length);
              expect(result.activities).toEqual(
                expected.slice(options.offset, options.offset + 25).map((r) => ({
                  id: `a_${r.id}`,
                  type: r.type,
                  activityTime: new Date(r.occurred_at).toISOString(),
                  contactId: `c_${r.member_id}`,
                  content: null,
                  providerId: `sig_${f.connection}`,
                  providerName: 'activity fixture',
                  sentiment: null,
                  subSourceNames: [],
                })),
              );
            } catch (e) {
              ms ||= performance.now() - start;
              error = fail(e);
            }
            const statements = [...meter.statements],
              queries = statements.filter(
                (q) =>
                  /^\s*select (?:a\.id|count\(\*\)::int as n)/.test(q.text) &&
                  q.text.includes('"activity_events" a'),
              );
            const bounded =
              shape.name === 'normal' &&
              ['unseen', 'identities', 'activity_events'].includes(state);
            const orgBounded =
              scopedOrg &&
              shape.name === 'normal' &&
              (bounded || ['organisations', 'organisation_members'].includes(state));
            try {
              expect(queries).toHaveLength(options.wantsRecordCount ? 2 : 1);
              for (const q of queries) {
                expect(q.text.includes('cross join lateral')).toBe(bounded || orgBounded);
                if (scopedOrg) expect(q.text.includes('i.member_id = any(array(')).toBe(orgBounded);
                if (bounded && window) {
                  // Date predicates occur both inside the account's activity barrier and outside.
                  expect(q.text.match(/a\.occurred_at >=/g)).toHaveLength(2);
                  expect(q.text.match(/a\.occurred_at <=/g)).toHaveLength(2);
                }
              }
            } catch (e) {
              error ??= fail(e);
            }
            const plans: { error?: unknown }[] = [];
            for (const q of benchmark ? queries : []) {
              try {
                const plan = await t.db.tenant(ws, async (tx) => {
                  await tx.execute(sql`set local statement_timeout='5s'`);
                  return (
                    await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
                      sql`explain(analyze,buffers,format json)${bind(q.text, q.values)}`,
                    )
                  ).rows[0]?.['QUERY PLAN'][0];
                });
                if (!plan) throw Error('missing whole activity plan');
                const visited = work(plan.Plan),
                  buffers =
                    (plan.Plan['Shared Hit Blocks'] ?? 0) + (plan.Plan['Shared Read Blocks'] ?? 0);
                plans.push({
                  query: q.text,
                  values: q.values,
                  plan,
                  work: visited,
                  buffers,
                } as (typeof plans)[number]);
                // Work counts every node, loop and discarded row, not just selected output.
                // Broad counts necessarily visit retained history; scoped reads should not.
                const scope = scopedMember || scopedOrg;
                expect(visited).toBeLessThan(
                  scope ? 15000 + expected.length * 20 : 10000 + f.totalEvents * 20,
                );
                expect(buffers).toBeLessThan(
                  scope ? 15000 + expected.length * 12 : 10000 + f.totalEvents * 6,
                );
              } catch (e) {
                plans.push({ error: fail(e) });
              }
            }
            reports.push({
              shape,
              state,
              selection,
              ms,
              error,
              statements,
              plans,
            } as (typeof reports)[number]);
          }
          const first = f.visible[0];
          if (!first) throw Error('missing visible point control');
          await db.tenant(ws, async (tx) => {
            const options = {
              limit: 1,
              direction: 'asc' as const,
              cols: new Set(['contactid']),
              wantsRecordCount: false,
            };
            expect(await oneActivity(tx, first.id, options)).toEqual({
              id: `a_${first.id}`,
              type: first.type,
              activityTime: new Date(first.occurred_at).toISOString(),
              contactId: `c_${first.member_id}`,
            });
            if (previous) {
              expect(await oneActivity(tx, previous.activity, options)).toBeUndefined();
              expect(
                await activityPage(tx, {
                  ...options,
                  offset: 0,
                  memberId: previous.member,
                  wantsRecordCount: true,
                }),
              ).toEqual({ activities: [], recordCount: 0, hasMore: false });
            }
          });
          previous = { member: f.selected, activity: first.id };
        }
      expect(reports).toHaveLength(96);
      expect(reports.filter((r) => r.error || r.plans.some((p) => p.error))).toEqual([]);
    } finally {
      writeFileSync(
        join(tmpdir(), `commonfolk-v2-activity-${benchmark ? 'benchmark' : 'default'}.json`),
        JSON.stringify(reports, null, 2),
      );
      await t.close();
    }
  },
  240000,
);
