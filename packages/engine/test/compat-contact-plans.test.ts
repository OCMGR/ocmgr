import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { findContactMemberIds, renderContacts } from '../../../apps/api/src/compat/contact.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
} from '../../db/test/harness.js';
import { measurePool } from './measure-pool.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';

const tables = [
  'members',
  'member_profiles',
  'identities',
  'observations',
  'activity_events',
  'tags',
  'member_tags',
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
const failure = (e: unknown) => {
  const x = e as {
    message?: string;
    cause?: { message?: string; code?: string };
    query?: string;
    params?: unknown[];
  };
  return {
    message: x.message ?? String(e),
    cause: x.cause?.message,
    code: x.cause?.code,
    query: x.query,
    params: x.params,
  };
};

it.skipIf(databaseUrl() === null)(
  'bounds compat lookup and contact hydration across independent statistics states',
  async () => {
    const t = await freshDatabase(),
      meter = measurePool(t.pool),
      db = createDb(meter.pool);
    const report: { error?: unknown; plans: { error?: unknown }[] }[] = [];
    try {
      for (const table of tables)
        await t.superuser.query(`alter table ${table} set(autovacuum_enabled=false)`);
      for (const shape of [
        { name: 'tiny', size: 4, accounts: 1, history: 3 },
        { name: 'normal', size: 1000, accounts: 3, history: benchmark ? 20 : 3 },
      ]) {
        for (const state of shape.name === 'tiny'
          ? ['healthy', 'unseen']
          : ['healthy', 'unseen', 'identities', 'activity_events', 'observations', 'members']) {
          await t.superuser.query('analyze');
          const ws = await seedWorkspace(t.system);
          const f = await t.db.tenant(ws, async (tx) => {
            const c = await seedConnection(tx),
              run = await seedIngestRun(tx, c);
            await tx.execute(
              sql`insert into members(id) select gen_random_uuid() from generate_series(1,${shape.size})`,
            );
            const ids = (
              await tx.execute<{ id: string }>(sql`select id from members order by id`)
            ).rows.map((r) => r.id);
            const empty = ids[0],
              missingProfile = ids[1],
              inactive = ids.at(-1),
              single = ids[2];
            if (!empty || !missingProfile || !inactive || !single)
              throw new Error('missing fixture members');
            // A valid inactive member needs a distinct live merge target. Keeping
            // its legacy account rows exercises the lookup's active-status filter;
            // this is a tombstone control, not a complete erasure lifecycle.
            await tx.execute(
              sql`update members set status='tombstone',merged_into=${empty}::uuid where id=${inactive}::uuid`,
            );
            await tx.execute(
              sql`insert into member_profiles(member_id,attrs) select id,jsonb_build_object('name','Name '||id) from members where id<>${missingProfile}::uuid`,
            );
            await tx.execute(sql`insert into identities(connection_id,source_kind,external_id,member_id,first_seen,last_seen)
            select ${c}::uuid,'github',id::text||':'||n,id,'2025-01-01'::timestamptz,'2026-02-01'::timestamptz from members cross join generate_series(1,${shape.accounts})n`);
            await tx.execute(
              sql`update member_profiles set attrs=attrs || '{"xref":["github:007","linkedin:AdaL","linkedin:in/adal"]}'::jsonb where member_id=${single}::uuid`,
            );
            await tx.execute(sql`insert into observations(identity_id,ingest_run_id,field,value,value_norm,verified,observed_at)
            select i.id,${run}::uuid,'xref','github:007','github:007',false,'2026-01-01'::timestamptz from identities i where i.member_id=${single}::uuid limit 1`);
            const linkedin = state === 'unseen' ? 'linkedin:in/AdaL' : 'linkedin:AdaL';
            await tx.execute(sql`insert into observations(identity_id,ingest_run_id,field,value,value_norm,verified,observed_at)
            select i.id,${run}::uuid,'xref',${linkedin},${linkedin.toLowerCase()},false,'2026-01-01'::timestamptz from identities i where i.member_id=${single}::uuid limit 1`);
            await tx.execute(sql`insert into observations(identity_id,ingest_run_id,field,value,value_norm,verified,observed_at)
            select i.id,${run}::uuid,'email',i.member_id::text||'@example.test',i.member_id::text||'@example.test',false,'2026-01-01'::timestamptz from identities i`);
            // The route legitimately returns several separate members sharing one claim.
            await tx.execute(sql`insert into observations(identity_id,ingest_run_id,field,value,value_norm,verified,observed_at)
            select i.id,${run}::uuid,'email','shared@example.test','shared@example.test',true,'2026-01-02'::timestamptz from identities i where member_id=any(${sql.param([...ids.slice(0, 30), inactive])}::uuid[])`);
            await tx.execute(sql`insert into activity_events(connection_id,identity_id,external_id,type,occurred_at,payload)
            select ${c}::uuid,i.id,i.id::text||':'||n,case when n%2=0 then 'viewed_post' else 'created_post' end,
              '2026-01-01'::timestamptz+n*interval '1 second',case when n%2=0 then null else '{}'::jsonb end
            from identities i cross join generate_series(1,${shape.history})n where i.member_id<>${empty}::uuid`);
            await tx.execute(
              sql`insert into tags(name,deleted_at)values('Visible',null),('Deleted',now())`,
            );
            await tx.execute(
              sql`insert into member_tags(member_id,tag_id)select m.id,t.id from members m cross join tags t`,
            );
            return { ids, empty, missingProfile, inactive, single };
          });
          for (const table of tables)
            if (state === 'healthy' || (state !== 'unseen' && state !== table))
              await t.superuser.query(`analyze ${table}`);
          for (const mode of ['one', 'github', 'linkedin', 'page', 'missing'] as const) {
            meter.statements.length = 0;
            const start = performance.now();
            let error: unknown,
              result: unknown,
              lookupMs = 0,
              renderMs = 0,
              ms = 0;
            const expectedIds =
              mode === 'one' || mode === 'github' || mode === 'linkedin'
                ? [f.single]
                : mode === 'page'
                  ? f.ids
                      .slice(0, 30)
                      .filter((id) => id !== f.inactive)
                      .slice(0, 25)
                  : [];
            try {
              const actual = await db.tenant(ws, async (tx) => {
                if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
                const lookupStart = performance.now();
                const ids = await findContactMemberIds(tx, {
                  key: mode === 'github' || mode === 'linkedin' ? mode : 'email',
                  value: {
                    github: '007',
                    linkedin: 'in/adal',
                    one: `${f.single}@example.test`,
                    page: 'shared@example.test',
                    missing: 'missing@example.test',
                  }[mode],
                });
                lookupMs = performance.now() - lookupStart;
                const renderStart = performance.now();
                const contacts = await renderContacts(tx, ids, {
                  publicUrl: 'https://example.test',
                });
                renderMs = performance.now() - renderStart;
                return { ids, contacts };
              });
              ms = performance.now() - start;
              expect(actual.ids).toEqual(expectedIds);
              expect(actual.contacts).toEqual(
                expectedIds.map((id) => ({
                  member_id: id,
                  ...(id === f.missingProfile ? {} : { fullName: `Name ${id}` }),
                  ...(id === f.single ? { github: '007', linkedin: 'in/AdaL' } : {}),
                  activities_count: id === f.empty ? 0 : shape.accounts * shape.history,
                  first_seen: '2025-01-01T00:00:00.000Z',
                  last_active:
                    id === f.empty
                      ? '2026-02-01T00:00:00.000Z'
                      : new Date(
                          Date.parse('2026-01-01T00:00:00Z') + shape.history * 1000,
                        ).toISOString(),
                  member_tags: ['Visible'],
                  segments: [],
                  custom_fields: [],
                  common_room_member_url: `https://example.test/members/${id}`,
                })),
              );
              result = { count: actual.contacts.length, resultChecked: true };
            } catch (e) {
              ms ||= performance.now() - start;
              error = failure(e);
            }
            const statements = [...meter.statements],
              plans: { error?: unknown }[] = [];
            const lookupStatements = statements.filter((q) =>
              q.text.includes('select i.member_id, max(i.last_seen) as last_seen'),
            );
            const aggregateStatements = statements.filter((q) => q.text.includes('as activities'));
            const provenanceStatements = statements.filter((q) =>
              q.text.includes('select c.member_id, c.ref'),
            );
            if (!error) {
              try {
                expect(lookupStatements).toHaveLength(1);
                expect(lookupStatements[0]?.text.includes('offset 0')).toBe(
                  shape.name !== 'tiny' && ['unseen', 'identities', 'members'].includes(state),
                );
                expect(aggregateStatements).toHaveLength(expectedIds.length ? 1 : 0);
                expect(provenanceStatements).toHaveLength(expectedIds.includes(f.single) ? 1 : 0);
              } catch (e) {
                error = failure(e);
              }
            }
            for (const q of benchmark
              ? [...lookupStatements, ...aggregateStatements, ...provenanceStatements]
              : []) {
              try {
                const analyzed = await t.db.tenant(ws, async (tx) => {
                  if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
                  return (
                    await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
                      sql`explain(analyze,buffers,format json)${bind(q.text, q.values)}`,
                    )
                  ).rows[0]?.['QUERY PLAN'][0];
                });
                if (!analyzed) throw new Error('missing actual plan');
                plans.push({
                  query: q.text,
                  values: q.values,
                  plan: analyzed,
                  work: work(analyzed.Plan),
                  buffers:
                    (analyzed.Plan['Shared Hit Blocks'] ?? 0) +
                    (analyzed.Plan['Shared Read Blocks'] ?? 0),
                } as (typeof plans)[number]);
                expect(work(analyzed.Plan)).toBeLessThan(
                  q === lookupStatements[0]
                    ? shape.size * 20 + 1000
                    : shape.size * 4 +
                        expectedIds.length * shape.accounts * shape.history * 3 +
                        500,
                );
                expect(
                  (analyzed.Plan['Shared Hit Blocks'] ?? 0) +
                    (analyzed.Plan['Shared Read Blocks'] ?? 0),
                ).toBeLessThan(shape.size * 20 + 1000);
              } catch (e) {
                plans.push({ error: failure(e) });
              }
            }
            report.push({
              shape,
              state,
              mode,
              ms,
              lookupMs,
              renderMs,
              result,
              error,
              statements,
              plans,
            } as (typeof report)[number]);
          }
        }
      }
      expect(report).toHaveLength(40);
      expect(report.filter((r) => r.error || r.plans.some((p) => p.error))).toEqual([]);
    } finally {
      writeFileSync(
        join(tmpdir(), 'commonfolk-compat-contact-final.json'),
        JSON.stringify(report, null, 2),
      );
      await t.close();
    }
  },
  180000,
);
