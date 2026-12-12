/** Optional member decorations remain page-bounded with independently stale metadata. */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
} from '../../db/test/harness.js';
import { listMembers } from '../src/members-list.js';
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
const size = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1' ? 2000 : 200;
type Plan = {
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  'Shared Hit Blocks': number;
  'Shared Read Blocks': number;
  Plans?: Plan[];
};
const work = (p: Plan): number =>
  (p['Actual Rows'] +
    (p['Rows Removed by Filter'] ?? 0) +
    (p['Rows Removed by Join Filter'] ?? 0)) *
    p['Actual Loops'] +
  (p.Plans ?? []).reduce((n, child) => n + work(child), 0);
it.skipIf(databaseUrl() === null)(
  'bounds custom values and team tags without changing staff or null-value semantics',
  async () => {
    const t = await freshDatabase();
    const measured = measurePool(t.pool);
    const db = createDb(measured.pool);
    const reports: unknown[] = [];
    const tables = [
      'members',
      'identities',
      'observations',
      'member_profiles',
      'member_tags',
      'tags',
      'member_custom_values',
      'custom_fields',
    ];
    const seed = async () => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const c = await seedConnection(tx, 'slack');
        const run = await seedIngestRun(tx, c);
        await tx.execute(
          sql`insert into members(id)select gen_random_uuid() from generate_series(1,${size})`,
        );
        await tx.execute(
          sql`insert into identities(connection_id,source_kind,external_id,member_id)select ${c}::uuid,'slack',id::text||':'||n,id from members cross join generate_series(1,3)n`,
        );
        await tx.execute(
          sql`insert into member_profiles(member_id,attrs)select id,'{"name":"Fixture"}'::jsonb from members`,
        );
        await tx.execute(
          sql`insert into observations(identity_id,ingest_run_id,field,value,value_norm,verified,observed_at)select id,${run}::uuid,'email',id::text||'@community.example',id::text||'@community.example',true,now() from identities`,
        );
        await tx.execute(
          sql`insert into observations(identity_id,ingest_run_id,field,value,value_norm,verified,observed_at)select id,${run}::uuid,'email','staff@staff.example','staff@staff.example',true,now() from identities where member_id in(select id from members order by id limit ${size / 10})`,
        );
        await tx.execute(
          sql`insert into custom_fields(key,name)select 'field'||n,'Field '||n from generate_series(1,25)n`,
        );
        await tx.execute(
          sql`insert into member_custom_values(member_id,field_id,value)select m.id,f.id,'Value' from members m cross join custom_fields f`,
        );
        await tx.execute(
          sql`update member_custom_values set value=null where field_id in(select id from custom_fields where key='field25')`,
        );
        await tx.execute(sql`update custom_fields set key='renamed' where key='field24'`);
        await tx.execute(sql`insert into tags(name)select 'tag'||n from generate_series(1,25)n`);
        await tx.execute(
          sql`insert into member_tags(member_id,tag_id)select m.id,t.id from members m cross join tags t where t.name in('tag1','tag2')`,
        );
      });
      return ws;
    };
    try {
      await t.superuser.query(
        tables.map((r) => `alter table ${r} set(autovacuum_enabled=false)`).join(';'),
      );
      const healthy = await seed();
      await t.superuser.query('analyze');
      for (const state of [
        'healthy',
        'metadata-only',
        'tags',
        'member_tags',
        'member_custom_values',
        'custom_fields',
      ]) {
        if (state !== 'healthy') await t.superuser.query('analyze');
        const ws = state === 'healthy' ? healthy : await seed();
        if (state !== 'healthy')
          await t.superuser.query(
            tables
              .filter(
                (r) =>
                  !(
                    state === 'metadata-only'
                      ? ['tags', 'member_tags', 'member_custom_values', 'custom_fields']
                      : [state]
                  ).includes(r),
              )
              .map((r) => `analyze ${r}`)
              .join(';'),
          );
        for (const density of ['none', 'sparse', 'all', 'domains', 'deleted']) {
          if (density !== 'none')
            await t.db.tenant(ws, async (tx) => {
              await tx.execute(sql`insert into tags(name)values('team')on conflict do nothing`);
              await tx.execute(
                sql`delete from member_tags where tag_id in(select id from tags where name='team')`,
              );
              await tx.execute(sql`insert into member_tags(member_id,tag_id)
                select m.id,t.id from(select id,row_number()over(order by id)n from members)m cross join tags t
                where t.name='team' and ${density === 'all' ? sql`true` : density === 'domains' ? sql`m.n>${size * 0.9}` : sql`m.n%10=0`}`);
              if (density === 'deleted') {
                await tx.execute(sql`update tags set deleted_at=now() where name='team'`);
                await tx.execute(sql`update workspace_settings set team_domains='{}'`);
              }
              if (density === 'domains')
                await tx
                  .insert(schema.workspaceSettings)
                  .values({ teamDomains: ['staff.example'] })
                  .onConflictDoUpdate({
                    target: schema.workspaceSettings.workspaceId,
                    set: { teamDomains: ['staff.example'] },
                  });
            });
          if (state === 'healthy') await t.superuser.query('analyze');
          for (const limit of [1, 25, 200]) {
            measured.statements.length = 0;
            const start = performance.now();
            await db.tenant(ws, async (tx) => {
              if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
              const actual = await listMembers(tx, { limit, include: ['custom'] });
              expect(actual.members).toHaveLength(limit);
              const ids = (
                await tx.execute<{ id: string }>(
                  sql`select id from members order by id limit ${limit}`,
                )
              ).rows.map((r) => r.id);
              expect(actual.members.map((m) => m.memberId)).toEqual(ids);
              const staff =
                density === 'none' || density === 'deleted'
                  ? 0
                  : density === 'sparse'
                    ? Math.floor(limit / 10)
                    : density === 'domains'
                      ? Math.min(limit, size / 10) + Math.max(0, limit - size * 0.9)
                      : limit;
              expect(actual.members.filter((m) => m.team)).toHaveLength(staff);
              for (const member of actual.members) {
                expect(Object.keys(member.customFields ?? {})).toHaveLength(24);
                expect(member.customFields?.renamed).toBe('Value');
                expect(member.customFields).not.toHaveProperty('field25');
                expect(member.customFields).not.toHaveProperty('field24');
              }
              const q = measured.statements.find((q) =>
                /with\s+picked as materialized/.test(q.text),
              );
              if (!q) throw Error('missing page');
              if (benchmark) {
                const plan = (
                  await tx.execute(
                    sql`explain(analyze,buffers,format json)${bind(q.text, q.values)}`,
                  )
                ).rows;
                const root = (plan[0] as { 'QUERY PLAN': { Plan: Plan }[] })['QUERY PLAN'][0]?.Plan;
                if (!root) throw Error('missing plan');
                reports.push({ state, density, limit, elapsed: performance.now() - start, plan });
                // Preserve the evidence even when a bound fails.
                writeFileSync(
                  join(tmpdir(), 'ocmgr-member-decoration-plans.json'),
                  JSON.stringify(reports, null, 2),
                );
                expect(work(root), `${state}/${density}/${limit} whole plan work`).toBeLessThan(
                  10000 + limit * 1000,
                );
                // Allow 20% buffer headroom at limit 25 for random UUID index/page
                // layout variance, retaining the 80/member slope and separate
                // row-work bound.
                expect(
                  root['Shared Hit Blocks'] + root['Shared Read Blocks'],
                  `${state}/${density}/${limit} buffers`,
                ).toBeLessThan(1000 + limit * 80);
              }
            });
            writeFileSync(
              join(tmpdir(), 'ocmgr-member-decoration-plans.json'),
              JSON.stringify(reports, null, 2),
            );
          }
        }
      }
      measured.statements.length = 0;
      const minimal = await db.tenant(healthy, (tx) => listMembers(tx, { limit: 1, include: [] }));
      expect(minimal.members).toHaveLength(1);
      expect(
        measured.statements.some((q) => q.text.includes('member_custom_relation_sample')),
      ).toBe(false);
      const empty = await db.tenant(healthy, (tx) =>
        listMembers(tx, { query: 'No matching member', include: ['custom'] }),
      );
      expect(empty.members).toEqual([]);
    } finally {
      await t.close();
    }
  },
  180000,
);
