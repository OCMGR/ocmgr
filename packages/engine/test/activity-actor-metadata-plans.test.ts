/** Actor decorations remain page-bounded with independently stale metadata. */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
} from '../../db/test/harness.js';
import { listActivity } from '../src/query.js';
import { measurePool } from './measure-pool.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';

const bind = (text: string, values: unknown[]) =>
  sql.join(
    text
      .split(/(\$\d+)/)
      .map((p) =>
        /^\$\d+$/.test(p) ? sql`${sql.param(values[Number(p.slice(1)) - 1])}` : sql.raw(p),
      ),
    sql``,
  );
type Plan = { [key: string]: unknown; Plans?: Plan[] };
const work = (p: Plan): number =>
  (Number(p['Actual Rows'] ?? 0) +
    Number(p['Rows Removed by Filter'] ?? 0) +
    Number(p['Rows Removed by Join Filter'] ?? 0)) *
    Number(p['Actual Loops'] ?? 1) +
  (p.Plans ?? []).reduce((n, c) => n + work(c), 0);
it.skipIf(databaseUrl() === null)(
  'bounds actual actor decoration without changing independently analyzed metadata paths',
  async () => {
    const t = await freshDatabase(),
      meter = measurePool(t.pool),
      db = createDb(meter.pool),
      report: Record<string, unknown>[] = [];
    const tables = [
      'members',
      'member_profiles',
      'identities',
      'activity_events',
      'member_tags',
      'tags',
      'organisation_members',
      'organisations',
    ];
    const seed = async (size: number) => {
      const ws = await seedWorkspace(t.system);
      const expected = await t.db.tenant(ws, async (tx) => {
        const c = await seedConnection(tx);
        await tx.execute(
          sql`insert into members(id)select gen_random_uuid()from generate_series(1,${size})`,
        );
        await tx.execute(
          sql`insert into member_profiles(member_id,attrs)select id,jsonb_build_object('name','Person '||id,'title','Engineer')from members`,
        );
        await tx.execute(
          sql`insert into identities(connection_id,source_kind,external_id,member_id)select ${c}::uuid,'github',id::text,id from members`,
        );
        await tx.execute(
          sql`insert into activity_events(connection_id,identity_id,external_id,type,occurred_at,payload)select ${c}::uuid,id,id::text,'comment',now()-row_number()over(order by id)*interval '1 second','{}'from identities`,
        );
        await tx.execute(
          sql`insert into organisations(key,kind,name,member_count)select 'domain:company'||g||'.test','email_domain','Company '||g,2 from generate_series(1,${Math.ceil(size / 2)})g`,
        );
        await tx.execute(
          sql`insert into organisation_members(organisation_id,member_id)select o.id,m.id from(select id,row_number()over(order by id)n from organisations)o join(select id,row_number()over(order by id)n from members)m on o.n=(m.n-1)/2+1`,
        );
        await tx.execute(
          sql`insert into tags(name)select 'Tag '||lpad(g::text,3,'0')from generate_series(1,${size < 25 ? 5 : 500})g`,
        );
        await tx.execute(sql`insert into tags(name)values('team')`);
        await tx.execute(
          sql`insert into member_tags(member_id,tag_id)select m.id,t.id from members m cross join tags t where t.name<='Tag 025'`,
        );
        const events = (
          await tx.execute<{ id: string; identity_id: string }>(
            sql`select id,identity_id from activity_events order by occurred_at desc,id desc`,
          )
        ).rows;
        const identities = new Map(
          (
            await tx.execute<{ id: string; member_id: string }>(
              sql`select id,member_id from identities`,
            )
          ).rows.map((r) => [r.id, r.member_id]),
        );
        const memberships = new Map(
          (
            await tx.execute<{ member_id: string; organisation_id: string }>(
              sql`select member_id,organisation_id from organisation_members`,
            )
          ).rows.map((r) => [r.member_id, r.organisation_id]),
        );
        const organisations = new Map(
          (
            await tx.execute<{ id: string; name: string }>(sql`select id,name from organisations`)
          ).rows.map((r) => [r.id, r.name]),
        );
        return events.map((event) => {
          const member = identities.get(event.identity_id);
          const organisation =
            member === undefined ? undefined : organisations.get(memberships.get(member) ?? '');
          if (!member || !organisation) throw Error('incomplete expected actor fixture');
          return { id: event.id, member_id: member, organisation };
        });
      });
      return { ws, expected, size };
    };
    try {
      // member_tags grows past 30k beside the tiny tenant's 25 assignments.
      // A full shared sample keeps that tenant in the MCV list, so an unseen
      // tenant cannot randomly miss the near-empty recovery cutoff.
      for (const table of tables)
        await t.superuser.query(
          `alter table ${table} set(autovacuum_enabled=false),alter column workspace_id set statistics 10000`,
        );
      for (const state of [
        'tiny',
        'healthy',
        'unseen',
        'tags-only',
        'member-tags-only',
        'organisations-only',
        'memberships-only',
        'members-only',
        'profiles-only',
      ]) {
        await t.superuser.query('analyze');
        const f = await seed(state === 'tiny' ? 5 : benchmark ? 1000 : 200);
        const excluded =
          state === 'tags-only'
            ? 'tags'
            : state === 'member-tags-only'
              ? 'member_tags'
              : state === 'organisations-only'
                ? 'organisations'
                : state === 'memberships-only'
                  ? 'organisation_members'
                  : state === 'members-only'
                    ? 'members'
                    : state === 'profiles-only'
                      ? 'member_profiles'
                      : undefined;
        if (state === 'tiny' || state === 'healthy') await t.superuser.query('analyze');
        else if (excluded)
          for (const table of tables)
            if (table !== excluded) await t.superuser.query(`analyze ${table}`);
        for (const limit of [25, 200]) {
          const entry: Record<string, unknown> = { state, limit };
          report.push(entry);
          meter.statements.length = 0;
          try {
            const start = performance.now();
            const result = await db.tenant(f.ws, async (tx) => {
              if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
              return listActivity(tx, { limit, include: ['actor'] });
            });
            entry.ms = performance.now() - start;
            entry.statements = meter.statements.length;
            expect(result.events).toHaveLength(Math.min(limit, f.size));
            expect(result.events.map((e) => e.id)).toEqual(
              f.expected.slice(0, limit).map((e) => e.id),
            );
            for (const event of result.events) {
              const expected = f.expected.find((e) => e.id === event.id);
              expect(event.actorName).toBe(`Person ${event.memberId}`);
              expect(event.actorTitle).toBe('Engineer');
              expect(event.actorOrganisation).toBe(expected?.organisation);
              expect(event.team).toBe(false);
              expect(event.actorTags).toEqual(
                Array.from(
                  { length: f.size < 25 ? 5 : 25 },
                  (_, i) => `Tag ${String(i + 1).padStart(3, '0')}`,
                ),
              );
            }
            entry.resultChecked = true;
            const actors = meter.statements.filter(
              (q) => q.text.includes('select m.id as member_id') && q.text.includes('as tag_names'),
            );
            expect(actors).toHaveLength(1);
            const query = actors[0];
            if (!query) throw Error('missing actor query');
            entry.query = query;
            expect(query.text.includes('p.workspace_id = m.workspace_id')).toBe(
              ['unseen', 'members-only', 'profiles-only'].includes(state),
            );
            expect(query.text.includes('t.workspace_id = mt.workspace_id')).toBe(
              ['unseen', 'tags-only', 'member-tags-only'].includes(state),
            );
            expect(query.text.includes('o.workspace_id = om.workspace_id')).toBe(
              ['unseen', 'organisations-only', 'memberships-only'].includes(state),
            );
            const plan = await db.tenant(f.ws, async (tx) => {
              if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
              return (
                await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
                  sql`explain(analyze,buffers,format json)${bind(query.text, query.values)}`,
                )
              ).rows[0]?.['QUERY PLAN'][0];
            });
            if (!plan) throw Error('missing actor plan');
            entry.plan = plan;
            entry.rowWork = work(plan.Plan);
            entry.buffers =
              Number(plan.Plan['Shared Hit Blocks'] ?? 0) +
              Number(plan.Plan['Shared Read Blocks'] ?? 0);
            // Bound the actor statement, including healthy team/tag subplans.
            if (benchmark) {
              expect(entry.rowWork).toBeLessThan(Math.min(limit, f.size) * 800 + 2000);
              expect(entry.buffers).toBeLessThan(Math.min(limit, f.size) * 200 + 1000);
            }
          } catch (e) {
            if (e instanceof Error && 'query' in e && 'params' in e)
              entry.failedQuery = { text: e.query, values: e.params };
            entry.error = e instanceof Error ? e.message : String(e);
            entry.cause =
              e instanceof Error && e.cause instanceof Error ? e.cause.message : undefined;
          }
          writeFileSync(
            join(tmpdir(), 'commonfolk-activity-actor-metadata-final.json'),
            JSON.stringify(report, null, 2),
          );
        }
      }
    } finally {
      await t.close();
    }
    expect(
      report
        .filter((e) => e.error)
        .map((e) => ({ state: e.state, limit: e.limit, error: e.error, cause: e.cause })),
    ).toEqual([]);
  },
);
