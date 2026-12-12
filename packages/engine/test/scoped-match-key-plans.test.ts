/** Scoped matcher cost on the sink-fence population (ADR 0039). */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emailSourceKey, type IdentityKey, keyId } from '@ocmgr/core';
import { createDb } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
} from '../../db/test/harness.js';
import { rebuildKeys } from '../src/keys.js';
import {
  emailCountsFromDb,
  loadCounts,
  loadKeys,
  matchIdentities,
  neighbourhood,
} from '../src/match.js';
import { markKeysCurrent } from './key-version-helper.js';
import { measurePool } from './measure-pool.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const population = benchmark ? 10000 : 800;
it.skipIf(databaseUrl() === null)(
  'bounds scoped matcher key reads before and after ANALYZE',
  async () => {
    const t = await freshDatabase();
    const measured = measurePool(t.pool);
    const timings: { ms: number; text: string; rows: number }[] = [];
    const timed = <T extends object>(target: T): T =>
      new Proxy(target, {
        get(obj, prop, receiver) {
          const value = Reflect.get(obj, prop, receiver);
          if (prop === 'connect' && typeof value === 'function')
            return async () => timed(await value.call(obj));
          if (prop === 'query' && typeof value === 'function')
            return async (...args: unknown[]) => {
              const start = performance.now();
              const result = await value.apply(obj, args);
              const statement = measured.statements.at(-1);
              if (statement)
                timings.push({
                  ms: performance.now() - start,
                  text: statement.text,
                  rows: statement.rows,
                });
              return result;
            };
          return typeof value === 'function' ? value.bind(obj) : value;
        },
      });
    const db = createDb(timed(measured.pool));
    const reports: unknown[] = [];
    try {
      for (const table of [
        'identities',
        'observations',
        'identity_keys',
        'identity_key_counts',
        'activity_events',
        'review_items',
      ])
        await t.superuser.query(`alter table ${table} set(autovacuum_enabled=false)`);
      const ws = await seedWorkspace(t.system);
      const ids = await db.tenant(ws, async (tx) => {
        const c = await seedConnection(tx, 'slack');
        const run = await seedIngestRun(tx, c);
        await tx.execute(
          sql`insert into members(id)select gen_random_uuid()from generate_series(1,${population})`,
        );
        await tx.execute(sql`insert into identities(connection_id,source_kind,external_id,member_id)
        select ${c}::uuid,'slack',row_number()over(order by id)::text,id from members`);
        await tx.execute(sql`insert into observations(identity_id,field,value,value_norm,verified,observed_at,ingest_run_id)
        select i.id,v.field::observation_field,v.value,lower(v.value),v.field='email',now(),${run}::uuid
        from identities i cross join lateral(values
          ('name','Person '||(i.external_id::int%400)),('handle','person'||i.external_id),
          ('email','person'||i.external_id||'@example.org'))v(field,value)`);
        await tx.execute(sql`insert into activity_events(connection_id,external_id,identity_id,type,occurred_at,ingest_run_id)
        select ${c}::uuid,'msg:C1:'||external_id||'.0',id,'message',now(),${run}::uuid from identities`);
        await rebuildKeys(tx, 'all');
        return (
          await tx.execute<{ id: string }>(
            sql`select id from identities where external_id::int between ${population - (benchmark ? 9 : 0)} and ${population}`,
          )
        ).rows.map((r) => r.id);
      });
      for (const state of ['fresh', 'analysed']) {
        if (state === 'analysed')
          for (const table of [
            'identities',
            'observations',
            'identity_keys',
            'identity_key_counts',
            'activity_events',
            'review_items',
          ])
            await t.superuser.query(`analyze ${table}`);
        for (const id of ids) {
          timings.length = 0;
          measured.statements.length = 0;
          const started = performance.now();
          const result = await db.tenant(ws, (tx) => matchIdentities(tx, [id]));
          reports.push({
            state,
            ms: performance.now() - started,
            result,
            queries: timings.map((s) => ({ ...s })),
          });
          if (id === ids[0]) {
            const reads = measured.statements.filter(
              (s) =>
                s.text.includes('::text ||') &&
                (s.text.includes('from "identity_keys"') ||
                  s.text.includes('from "identity_key_counts"')),
            );
            expect(reads).toHaveLength(4);
            for (const read of reads) {
              expect(read.text).toContain('k.workspace_id=wanted.probe_workspace');
              expect(read.text).toContain('k.value=wanted.probe_value');
              expect(read.text).toContain('offset 0');
              if (!benchmark) continue;
              const query = sql.join(
                read.text
                  .split(/\$(\d+)/)
                  .map((part, i) =>
                    i % 2 ? sql`${sql.param(read.values[Number(part) - 1])}` : sql.raw(part),
                  ),
                sql``,
              );
              const plan = await db.tenant(ws, async (tx) => {
                await tx.execute(sql`set local statement_timeout='5s'`);
                return (await tx.execute(sql`explain(analyze,buffers,format json)${query}`)).rows;
              });
              reports.push({ state, query: read.text, plan });
              const root = (
                plan[0] as {
                  'QUERY PLAN': Array<{
                    Plan: { 'Shared Hit Blocks': number; 'Shared Read Blocks': number };
                  }>;
                }
              )['QUERY PLAN'][0];
              // Four scoped lookups must not revisit the tenant's 10k accounts.
              expect(
                (root?.Plan['Shared Hit Blocks'] ?? 0) + (root?.Plan['Shared Read Blocks'] ?? 0),
              ).toBeLessThan(1000);
            }
          }
        }
      }
    } finally {
      writeFileSync(join(tmpdir(), 'ocmgr-scoped-match-key-plans.json'), JSON.stringify(reports));
      await t.close();
    }
  },
);

/** All four callers must chunk by value, and decide to scan before chunking. */
it.skipIf(databaseUrl() === null)(
  'keeps exact membership at the 1,000-value batch and 5,000-value scan boundaries',
  async () => {
    const t = await freshDatabase();
    const measured = measurePool(t.pool);
    const db = createDb(measured.pool);
    try {
      for (const table of ['identities', 'identity_keys', 'identity_key_counts'])
        await t.superuser.query(`alter table ${table} set(autovacuum_enabled=false)`);
      for (const n of [200, 1000, 1001, 5000, 5001]) {
        const ws = await seedWorkspace(t.system);
        const { connection, ids } = await db.tenant(ws, async (tx) => {
          const connection = await seedConnection(tx, 'slack');
          await tx.execute(sql`insert into members(id)
            select gen_random_uuid() from generate_series(1,26)`);
          await tx.execute(sql`insert into identities(connection_id,source_kind,external_id,member_id)
            select ${connection}::uuid,'slack',row_number()over(order by id)::text,id from members`);
          await tx.execute(sql`insert into identity_keys(identity_id,kind,value)
            select i.id,'email'::blocking_key_kind,'boundary:'||g||'@example.org'
              from identities i,generate_series(1,${n})g
             where i.external_id::int=1+(g-1)%25
            union all
            select id,'name_key','boundary:1@example.org' from identities where external_id='26'`);
          await tx.execute(sql`insert into identity_key_counts(kind,value,n)
            select kind,value,count(*)::int from identity_keys group by kind,value`);
          const ids = (
            await tx.execute<{ id: string }>(sql`select id from identities
            where external_id::int<=25 order by external_id::int`)
          ).rows.map((r) => r.id);
          await markKeysCurrent(tx);
          return { connection, ids };
        });
        for (const state of ['fresh', 'analysed']) {
          if (state === 'analysed')
            for (const table of ['identities', 'identity_keys', 'identity_key_counts'])
              await t.superuser.query(`analyze ${table}`);
          await db.tenant(ws, async (tx) => {
            const keys = await loadKeys(tx, ids);
            expect(keys).toHaveLength(n);
            measured.statements.length = 0;
            const all = await loadCounts(tx, 'all');
            expect(measured.statements).toHaveLength(1);
            expect(measured.statements[0]?.text).not.toContain('unnest');
            const expectedReads = n <= 5000 ? Math.ceil(n / 1000) : 1;
            const assertReads = (stages: number) => {
              const reads = measured.statements.filter((s) => s.text.includes('::text ||'));
              expect(reads, `${state} ${n}`).toHaveLength(stages * expectedReads);
              for (const read of reads) {
                expect(read.text.includes('cross join lateral'), `${state} ${n}`).toBe(n <= 5000);
                if (n <= 5000) {
                  expect(read.text).toContain('offset 0');
                  const values = read.values[0] as string[];
                  expect(values.length).toBeLessThanOrEqual(1000);
                  expect(new Set(values).size).toBe(values.length);
                }
              }
            };
            // Repeated keys and a second kind of the first value arrive after
            // the last value; neither can move the value boundary or duplicate rows.
            const requested: Pick<IdentityKey, 'kind' | 'value'>[] = [
              ...keys,
              { kind: 'email', value: 'boundary:1@example.org' },
              { kind: 'name_key', value: 'boundary:1@example.org' },
            ];
            measured.statements.length = 0;
            const actual = await loadCounts(tx, requested);
            const wanted = new Set(requested.map((k) => keyId(k.kind, k.value)));
            expect(actual).toEqual(new Map([...all].filter(([key]) => wanted.has(key))));
            assertReads(1);
            measured.statements.length = 0;
            expect(await neighbourhood(tx, ids)).toEqual(new Set(ids));
            assertReads(2);
            measured.statements.length = 0;
            const email = await emailCountsFromDb(tx, requested, new Map());
            expect(email).toEqual(
              new Map(keys.map((k) => [emailSourceKey(connection, k.value), 1])),
            );
            assertReads(1);
            if (n === 200 && state === 'analysed') {
              const last = { kind: 'email', value: 'boundary:1@example.org' } as const;
              const misses = Array.from({ length: 20_000 }, (_, i) => ({
                kind: 'email' as const,
                value: `absent:${i}`,
              }));
              measured.statements.length = 0;
              expect(await loadCounts(tx, [...misses, last, last])).toEqual(
                new Map([[keyId(last.kind, last.value), 1]]),
              );
              expect(measured.statements).toHaveLength(2);
              for (const read of measured.statements)
                expect(read.text).not.toContain('cross join lateral');
              expect(
                measured.statements.map((read) => (read.values[0] as string[]).length),
              ).toEqual([20_000, 1]);
            }
            if (n === 200) {
              // One worker fetch: 25 identities holding eight values each.
              // Exercise the actual match path as well as the four read helpers.
              measured.statements.length = 0;
              const report = await matchIdentities(tx, ids);
              expect(report.scoped).toBe(25);
              expect(report.identities).toBe(25);
              assertReads(4);
            }
          });
        }
      }
    } finally {
      await t.close();
    }
  },
);
