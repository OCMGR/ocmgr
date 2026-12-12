import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { contactPage } from '../../../apps/api/src/v2/contacts.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
} from '../../db/test/harness.js';
import { measurePool } from './measure-pool.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';

const tables = ['members', 'member_profiles', 'identities', 'observations'];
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
  'bounds actual primary email pages with deep and irrelevant history',
  async () => {
    const t = await freshDatabase(),
      meter = measurePool(t.pool),
      db = createDb(meter.pool);
    const report: { error?: unknown; plans: { error?: unknown }[] }[] = [];
    try {
      for (const table of tables)
        await t.superuser.query(`alter table ${table} set(autovacuum_enabled=false)`);
      for (const shape of [
        { name: 'tiny', size: 6, accounts: 1, noise: 2, history: 2 },
        {
          name: 'deep',
          size: 1000,
          accounts: 2,
          noise: benchmark ? 30 : 2,
          history: benchmark ? 500 : 4,
        },
      ]) {
        for (const state of shape.name === 'tiny'
          ? ['healthy', 'unseen']
          : ['healthy', 'unseen', 'identities', 'observations']) {
          await t.superuser.query('analyze');
          const ws = await seedWorkspace(t.system);
          const f = await t.db.tenant(ws, async (tx) => {
            const c = await seedConnection(tx),
              run = await seedIngestRun(tx, c);
            await tx.execute(
              sql`insert into members(id)select gen_random_uuid()from generate_series(1,${shape.size})`,
            );
            const ids = (
              await tx.execute<{ id: string }>(sql`select id from members order by id`)
            ).rows.map((r) => r.id);
            const inactive = ids.at(-1),
              survivor = ids[0];
            if (!inactive || !survivor || inactive === survivor)
              throw new Error('missing distinct tombstone and survivor');
            // This valid tombstone with retained legacy accounts tests active-page
            // exclusion only; it does not model the complete erasure lifecycle.
            await tx.execute(
              sql`update members set status='tombstone',merged_into=${survivor}::uuid where id=${inactive}::uuid`,
            );
            await tx.execute(
              sql`insert into member_profiles(member_id,attrs)select id,jsonb_build_object('name','Name '||id)from members`,
            );
            await tx.execute(sql`insert into identities(connection_id,source_kind,external_id,member_id)
            select ${c}::uuid,'github',id::text||':'||n,id from members cross join generate_series(1,${shape.accounts})n`);
            // An index without field in its usable RLS prefix must still reject this unrelated history.
            await tx.execute(sql`insert into observations(identity_id,ingest_run_id,field,value,value_norm,verified,observed_at)
            select i.id,${run}::uuid,'name','Old name','old name',false,'2025-01-01'::timestamptz+n*interval '1 second'
            from identities i cross join generate_series(1,${shape.noise})n`);
            // The selected first30 members have deep old email history. Every fifth
            // member has only null email observations with redaction stamps. These
            // synthetic retained rows test null-value handling, not full erasure.
            await tx.execute(sql`insert into observations(identity_id,ingest_run_id,field,value,value_norm,verified,observed_at,redacted_at)
            select i.id,${run}::uuid,'email',case when m.r%5<>0 then 'history-'||n||'@example.test' end,
              case when m.r%5<>0 then 'history-'||n||'@example.test' end,false,
              '2025-02-01'::timestamptz+n*interval '1 second',case when m.r%5=0 then '2026-04-01'::timestamptz end
            from(select id,row_number()over(order by id)r from members)m join identities i on i.member_id=m.id
            cross join generate_series(1,${shape.history})n where m.r<=30`);
            // Same winner on both accounts makes equal timestamp ties deterministic without
            // inventing an ID tiebreak that the existing query does not promise.
            await tx.execute(sql`insert into observations(identity_id,ingest_run_id,field,value,value_norm,verified,observed_at,redacted_at)
            select i.id,${run}::uuid,'email',case when m.r%5<>0 then 'winner-'||m.id::text||'@example.test' end,
              case when m.r%5<>0 then 'winner-'||m.id::text||'@example.test' end,m.r%5<>1,
              '2026-02-01'::timestamptz,case when m.r%5=0 then '2026-04-01'::timestamptz end
            from(select id,row_number()over(order by id)r from members)m join identities i on i.member_id=m.id`);
            await tx.execute(sql`insert into observations(identity_id,ingest_run_id,field,value,value_norm,verified,observed_at)
            select i.id,${run}::uuid,'email','new-unverified-'||m.id::text||'@example.test','new-unverified-'||m.id::text||'@example.test',false,'2026-03-01'::timestamptz
            from(select id,row_number()over(order by id)r from members)m join identities i on i.member_id=m.id where m.r%5=2`);
            // Null newest sightings never become primaryEmail even though verified=true.
            await tx.execute(sql`insert into observations(identity_id,ingest_run_id,field,value,value_norm,verified,observed_at,redacted_at)
            select id,${run}::uuid,'email',null,null,true,'2026-04-01'::timestamptz,'2026-04-01'::timestamptz from identities`);
            return { ids: ids.filter((id) => id !== inactive) };
          });
          for (const table of tables)
            if (state === 'healthy' || (state !== 'unseen' && state !== table))
              await t.superuser.query(`analyze ${table}`);
          for (const allowUnverified of [false, true]) {
            await t.db.tenant(ws, (tx) =>
              tx.execute(
                sql`update workspace_settings set privacy=${JSON.stringify({ v2UnverifiedEmails: allowUnverified })}::jsonb`,
              ),
            );
            for (const limit of [1, 25]) {
              meter.statements.length = 0;
              let error: unknown,
                result: unknown,
                ms = 0;
              const start = performance.now();
              try {
                const actual = await db.tenant(ws, async (tx) => {
                  if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
                  return contactPage(tx, {
                    limit,
                    offset: 0,
                    direction: 'asc',
                    cols: new Set(['primaryemail']),
                    wantsRecordCount: false,
                    publicUrl: 'https://example.test',
                    emailActor: { type: 'user' as const, id: 'contact-reader' },
                  });
                });
                ms = performance.now() - start;
                expect(actual.contacts.map((c) => ({ id: c.id, email: c.primaryEmail }))).toEqual(
                  f.ids.slice(0, limit).map((id, index) => ({
                    id: `c_${id}`,
                    email:
                      (index + 1) % 5 === 0 || ((index + 1) % 5 === 1 && !allowUnverified)
                        ? null
                        : `winner-${id}@example.test`,
                  })),
                );
                result = { count: actual.contacts.length, resultChecked: true };
              } catch (e) {
                ms ||= performance.now() - start;
                error = failure(e);
              }
              const statements = [...meter.statements],
                queries = statements.filter((q) =>
                  q.text.includes('select distinct on (i.member_id) i.member_id, o.value'),
                );
              if (!error)
                try {
                  expect(queries).toHaveLength(1);
                  expect(queries[0]?.text).toContain('cross join lateral');
                  expect(queries[0]?.text.includes('union all')).toBe(allowUnverified);
                } catch (e) {
                  error = failure(e);
                }
              const plans: { error?: unknown }[] = [];
              for (const q of benchmark ? queries : []) {
                try {
                  const analyzed = await t.db.tenant(ws, async (tx) => {
                    if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
                    return (
                      await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
                        sql`explain(analyze,buffers,format json)${bind(q.text, q.values)}`,
                      )
                    ).rows[0]?.['QUERY PLAN'][0];
                  });
                  if (!analyzed) throw new Error('missing primary email plan');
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
                    shape.size * 4 + limit * shape.accounts * (shape.noise + shape.history) + 1000,
                  );
                  expect(
                    (analyzed.Plan['Shared Hit Blocks'] ?? 0) +
                      (analyzed.Plan['Shared Read Blocks'] ?? 0),
                  ).toBeLessThan(shape.size * 4 + limit * shape.accounts * 15 + 1000);
                } catch (e) {
                  plans.push({ error: failure(e) });
                }
              }
              report.push({
                shape,
                state,
                allowUnverified,
                limit,
                ms,
                result,
                error,
                statements,
                plans,
              } as (typeof report)[number]);
            }
          }
        }
      }
      expect(report).toHaveLength(24);
      expect(report.filter((r) => r.error || r.plans.some((p) => p.error))).toEqual([]);
    } finally {
      writeFileSync(
        join(tmpdir(), 'commonfolk-primary-email-final.json'),
        JSON.stringify(report, null, 2),
      );
      await t.close();
    }
  },
  180000,
);
