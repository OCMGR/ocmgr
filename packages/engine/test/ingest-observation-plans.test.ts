/** Single-valued dedupe transfers bounded evidence instead of retained history. */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IdentityFragment } from '@ocmgr/core';
import { createDb } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
} from '../../db/test/harness.js';
import { ingest } from '../src/ingest.js';
import { measurePool } from './measure-pool.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
type Plan = { [key: string]: unknown; Plans?: Plan[] };
const work = (p: Plan): number =>
  (Number(p['Actual Rows'] ?? 0) +
    Number(p['Rows Removed by Filter'] ?? 0) +
    Number(p['Rows Removed by Join Filter'] ?? 0)) *
    Number(p['Actual Loops'] ?? 0) +
  (p.Plans ?? []).reduce((n, c) => n + work(c), 0);

it.skipIf(databaseUrl() === null)(
  'measures actual relevant-field dedupe reads',
  async () => {
    const t = await freshDatabase(),
      meter = measurePool(t.pool),
      db = createDb(meter.pool),
      reports: { error?: unknown; [key: string]: unknown }[] = [];
    const rollback = Symbol('rollback');
    try {
      for (const table of ['members', 'identities', 'observations'])
        await t.superuser.query(`alter table ${table} set(autovacuum_enabled=false)`);
      for (const history of benchmark ? [1, 20, 200] : [1, 20]) {
        await t.superuser.query('analyze members;analyze identities;analyze observations');
        const ws = await seedWorkspace(t.system);
        const fixture = await t.db.tenant(ws, async (tx) => {
          const connectionId = await seedConnection(tx, 'github'),
            ingestRunId = await seedIngestRun(tx, connectionId);
          await tx.execute(
            sql`insert into members(id)select md5(${ws}||':person:'||n)::uuid from generate_series(1,501)n`,
          );
          await tx.execute(sql`insert into identities(id,connection_id,member_id,source_kind,external_id,first_seen,last_seen)
      select md5(${ws}||':identity:'||n)::uuid,${connectionId}::uuid,md5(${ws}||':person:'||n)::uuid,'github','person-'||n,'2020-01-01'::timestamptz,'2020-01-01'::timestamptz+(${history}-1)*interval '1 day' from generate_series(1,501)n`);
          await tx.execute(sql`insert into observations(identity_id,field,value,value_norm,verified,observed_at,ingest_run_id)
      select i.id,'name','Name '||h,'name '||h,false,'2020-01-01'::timestamptz+h*interval '1 day',${ingestRunId}::uuid from identities i cross join generate_series(0,${history}-1)h`);
          return { connectionId, ingestRunId };
        });
        for (const stats of ['unseen', 'healthy']) {
          if (stats === 'healthy')
            await t.superuser.query('analyze members;analyze identities;analyze observations');
          for (const count of benchmark ? [1, 100, 500, 501] : [1, 20])
            for (const mode of ['latest', 'exact-old', 'new']) {
              const ordinal = mode === 'latest' ? history - 1 : mode === 'exact-old' ? 0 : history;
              const fragments: IdentityFragment[] = Array.from({ length: count }, (_, n) => ({
                ...fixture,
                externalId: `person-${n + 1}`,
                source: 'github',
                field: 'name',
                value: mode === 'new' ? 'New name' : `Name ${ordinal}`,
                verified: false,
                observedAt: new Date(Date.UTC(2020, 0, 1 + ordinal)).toISOString(),
              }));
              let result: unknown,
                error: unknown,
                plans: unknown[] = [];
              meter.statements.length = 0;
              const start = performance.now();
              try {
                await db.tenant(ws, async (tx) => {
                  if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
                  await tx.execute(sql`savepoint ingest_sample`);
                  result = await ingest(tx, { ...fixture, fragments, activities: [] });
                  expect(result).toMatchObject({
                    observations: mode === 'new' ? count : 0,
                    observationsSkipped: mode === 'new' ? 0 : count,
                    identitiesCreated: 0,
                  });
                  const reads = meter.statements.filter((q) =>
                    q.text.includes('/* ingest observation dedupe state */'),
                  );
                  expect(reads).toHaveLength(Math.ceil(count / 500));
                  expect(reads.reduce((n, q) => n + q.rows, 0)).toBe(count);
                  const ms = performance.now() - start,
                    statements = [...meter.statements];
                  // Explain against the same history the actual operation
                  // read, including misses. New observations must not turn
                  // these plans into replay hits; timing above excludes this.
                  await tx.execute(sql`rollback to savepoint ingest_sample`);
                  for (const q of reads) {
                    const bound = sql.join(
                      q.text
                        .split(/(\$\d+)/)
                        .map((p) =>
                          /^\$\d+$/.test(p)
                            ? sql`${sql.param(q.values[Number(p.slice(1)) - 1])}`
                            : sql.raw(p),
                        ),
                      sql``,
                    );
                    const plan = (
                      await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
                        sql`explain(analyze,buffers,format json)${bound}`,
                      )
                    ).rows[0]?.['QUERY PLAN'][0];
                    if (!plan) throw new Error('missing ingestion evidence plan');
                    if (benchmark) expect(work(plan.Plan)).toBeLessThan(q.rows * 20 + 100);
                    plans.push({ rowWork: work(plan.Plan), plan });
                  }
                  reports.push({
                    history,
                    stats,
                    count,
                    mode,
                    ms,
                    result,
                    readRows: reads.reduce((n, q) => n + q.rows, 0),
                    statements: statements.map((q) => ({ text: q.text, rows: q.rows })),
                    plans,
                  });
                  throw rollback;
                });
              } catch (e) {
                if (e !== rollback) {
                  error = {
                    message: String(e),
                    code:
                      (e as { cause?: { code?: string }; code?: string }).cause?.code ??
                      (e as { code?: string }).code,
                  };
                  reports.push({
                    history,
                    stats,
                    count,
                    mode,
                    ms: performance.now() - start,
                    error,
                    result,
                    plans,
                  });
                }
              }
              await t.db.tenant(ws, async (tx) => {
                expect(
                  (await tx.execute(sql`select count(*)::int n from observations`)).rows[0]?.n,
                ).toBe(501 * history);
                expect(
                  (await tx.execute(sql`select count(*)::int n from outbound_events`)).rows[0]?.n,
                ).toBe(0);
              });
            }
        }
      }
    } finally {
      writeFileSync(
        join(tmpdir(), `commonfolk-ingest-observation-${benchmark ? 'benchmark' : 'default'}.json`),
        JSON.stringify(reports, null, 2),
      );
      await t.close();
    }
    expect(reports.filter((r) => r.error)).toEqual([]);
  },
  120000,
);

it.skipIf(databaseUrl() === null)(
  'reads multi-valued history once for many incoming values',
  async () => {
    const t = await freshDatabase(),
      meter = measurePool(t.pool),
      db = createDb(meter.pool);
    const history = benchmark ? 1000 : 100,
      count = benchmark ? 500 : 20;
    const rollback = Symbol('rollback');
    try {
      await t.superuser.query('alter table observations set(autovacuum_enabled=false)');
      for (const stats of ['unseen', 'healthy']) {
        await t.superuser.query('analyze observations');
        const ws = await seedWorkspace(t.system);
        const f = await t.db.tenant(ws, async (tx) => {
          const connectionId = await seedConnection(tx),
            person = await seedIdentity(tx, connectionId, { externalId: 'person' }),
            ingestRunId = await seedIngestRun(tx, connectionId);
          await tx.execute(sql`insert into observations(identity_id,field,value,value_norm,verified,observed_at,ingest_run_id)
          select ${person.id}::uuid,'email','person-'||n||'@example.test','person-'||n||'@example.test',false,'2020-01-01'::timestamptz+n*interval '1 day',${ingestRunId}::uuid from generate_series(1,${history})n`);
          return { connectionId, ingestRunId };
        });
        if (stats === 'healthy') await t.superuser.query('analyze observations');
        for (const mode of ['old', 'new']) {
          meter.statements.length = 0;
          try {
            await db.tenant(ws, async (tx) => {
              if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
              const result = await ingest(tx, {
                ...f,
                activities: [],
                fragments: Array.from({ length: count }, (_, n) => ({
                  ...f,
                  source: 'github',
                  externalId: 'person',
                  field: 'email',
                  value: `${mode === 'new' ? 'new-' : ''}person-${n + 1}@example.test`,
                  verified: false,
                  observedAt: '2026-01-01T00:00:00Z',
                })),
              });
              expect(result).toMatchObject({
                observations: mode === 'new' ? count : 0,
                observationsSkipped: mode === 'old' ? count : 0,
              });
              const reads = meter.statements.filter((q) => q.text.includes('from "observations"'));
              expect(reads).toHaveLength(1);
              expect(reads[0]?.rows).toBe(history);
              expect(
                meter.statements.some((q) =>
                  q.text.includes('/* ingest observation dedupe state */'),
                ),
              ).toBe(false);
              throw rollback;
            });
          } catch (error) {
            if (error !== rollback) throw error;
          }
          await db.tenant(ws, async (tx) =>
            expect(
              (await tx.execute<{ n: number }>(sql`select count(*)::int n from observations`))
                .rows[0]?.n,
            ).toBe(history),
          );
        }
      }
    } finally {
      await t.close();
    }
  },
);
