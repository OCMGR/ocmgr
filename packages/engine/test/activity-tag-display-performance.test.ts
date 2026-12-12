/**
 * Opt-in tag-display plan diagnostic; no timing assertions in CI.
 * DATABASE_PERFORMANCE_BENCHMARK=1 pnpm --filter @ocmgr/engine exec vitest run test/activity-tag-display-performance.test.ts
 * Writes current and previous-query EXPLAIN ANALYZE plans to
 * $TMPDIR/ocmgr-activity-tags-{sparse,dense,long,unique,empty}.json.
 *
 * Each scenario adds a tenant with 1,000 identities and 100,000 events. Keep their
 * order: global statistics after the earlier tenants are part of the long-thread
 * plan. Sparse/dense have 1,000 threads and 1,000/10,000 assignments;
 * long has one 100,000-event thread and 1,000 assignments; unique has 100,000
 * threads and 10,000 assignments; empty has no assignments.
 * Every page is requested through tenant RLS with team:false. The legacy query
 * below repeats tag-assignment lookups for each displayed event. It is retained
 * only to reproduce the long-thread cliff and measure the dense-thread tradeoff.
 */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schema, type TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { listActivity } from '../src/query.js';

describe.skipIf(databaseUrl() === null || process.env.DATABASE_PERFORMANCE_BENCHMARK !== '1')(
  'activity tag display query plans',
  () => {
    let t: TestDatabase;
    beforeAll(async () => {
      t = await freshDatabase();
    });
    afterAll(async () => {
      await t?.close();
    });
    for (const fixture of [
      { name: 'sparse', long: false, unique: false, every: 100 },
      { name: 'dense', long: false, unique: false, every: 10 },
      { name: 'long', long: true, unique: false, every: 100 },
      { name: 'unique', long: false, unique: true, every: 10 },
      { name: 'empty', long: false, unique: false, every: 1000 },
    ])
      it(`measures ${fixture.name}`, async () => {
        const ws = await seedWorkspace(t.system);
        await t.db.tenant(ws, async (tx) => {
          const connection = await seedConnection(tx);
          await tx.execute(sql`with seeded as (insert into members(id) select gen_random_uuid() from generate_series(1,1000) returning id)
    insert into identities(connection_id,source_kind,external_id,member_id) select ${connection}::uuid,'github',id::text,id from seeded`);
          await tx.execute(sql`insert into activity_events(connection_id,external_id,identity_id,type,occurred_at,thread_ref,payload)
    select ${connection}::uuid,i.id::text||':'||n,i.id,'comment',now()-n*interval '1 hour',case when ${fixture.long} then 'one-big-thread' when ${fixture.unique} then i.id::text||':'||n else i.id::text end,jsonb_build_object('title','Thread '||i.id)
    from identities i cross join generate_series(1,100)n`);
          const [tag] = await tx.insert(schema.tags).values({ name: 'Tagged' }).returning();
          if (!tag) throw Error('no tag');
          await tx.execute(
            sql`insert into activity_tags(activity_event_id,tag_id) select id,${tag.id}::uuid from activity_events where split_part(external_id,':',2)::int%${fixture.every}=0`,
          );
          await tx.execute(sql`insert into activity_tone(activity_event_id,thread_ref,label,probability,confidence,provider,model,requested_model,text_hash)
    select id,thread_ref,'negative',0.9,0.9,'fake','fake','fake','hash' from activity_events`);
        });
        await t.superuser.query(
          'analyze members;analyze identities;analyze activity_events;analyze activity_tags;analyze activity_tone;',
        );
        const results: unknown[] = [];
        await t.db.tenant(ws, async (tx) => {
          const scenarios: [string, (tx: TenantTx) => ReturnType<typeof listActivity>][] = [
            ['activity-latest-tags-display', (tx) => listActivity(tx, { team: false })],
          ];
          for (const [scenario, run] of scenarios) {
            const spy = vi.spyOn(tx, 'execute');
            const started = performance.now();
            const actual = await run(tx);
            const elapsed = performance.now() - started;
            expect(actual.events.length).toBeGreaterThan(0);
            const expectedTags = fixture.unique || fixture.name === 'empty' ? [] : ['Tagged'];
            for (const event of actual.events) expect(event.tags).toEqual(expectedTags);
            const queries = spy.mock.calls.map(([q]) => q);
            spy.mockRestore();
            const dialect = new PgDialect();
            const pageQueries = queries.filter(
              (q) =>
                typeof q !== 'string' &&
                dialect.sqlToQuery(q.getSQL()).sql.includes('activity_page as materialized'),
            );
            expect(pageQueries).toHaveLength(1);
            // Estimate proofs already execute EXPLAIN themselves. Replaying
            // them as EXPLAIN ANALYZE EXPLAIN is invalid SQL. Retain their SQL
            // and the complete call time as evidence of recovery overhead.
            const supportingQueries = queries
              .filter((q) => !pageQueries.includes(q))
              .map((q) => (typeof q === 'string' ? q : dialect.sqlToQuery(q.getSQL()).sql));
            const plans: unknown[] = [];
            for (const q of pageQueries) {
              if (typeof q === 'string') continue;
              const result = await tx.execute<{ 'QUERY PLAN': unknown[] }>(
                sql`explain (analyze,buffers,format json) ${q}`,
              );
              plans.push(result.rows[0]?.['QUERY PLAN'][0]);
            }
            const legacyPlans: unknown[] = [];
            if (scenario === 'activity-latest-tags-display') {
              const original = pageQueries[0];
              if (original && typeof original !== 'string') {
                const compiled = new PgDialect().sqlToQuery(original.getSQL());
                const mainSelect = compiled.sql.indexOf(
                  'select a.workspace_id, a.connection_id, a.id,',
                );
                const pageEnd = compiled.sql.indexOf(
                  '), activity_tag_subjects as materialized',
                  mainSelect,
                );
                if (mainSelect < 0 || pageEnd < 0)
                  throw new Error('activity page changed; update legacy comparison');
                const legacyTags = `array(select names.name from (
                  select distinct t.id,t.name from activity_tags atg
                  join activity_events tagged on tagged.id=atg.activity_event_id
                  join tags t on t.id=atg.tag_id
                  where (tagged.id=a.id or (tagged.connection_id=a.connection_id and tagged.thread_ref is not null and tagged.thread_ref=a.thread_ref))
                    and atg.removed_at is null and t.deleted_at is null
                ) names order by lower(names.name),names.id)`;
                const modified = compiled.sql
                  .slice(mainSelect, pageEnd)
                  .replace('select a.workspace_id, a.connection_id, a.id,', 'select a.id,')
                  .replace('as payload,', `as payload, ${legacyTags} as tags,`);
                const tokens = modified.split(/\$(\d+)/);
                const bound = sql.join(
                  tokens.map((t, n) =>
                    n % 2 ? sql`${sql.param(compiled.params[Number(t) - 1])}` : sql.raw(t),
                  ),
                  sql``,
                );
                for (let n = 0; n < 1; n++)
                  legacyPlans.push(
                    (
                      await tx.execute<{ 'QUERY PLAN': unknown[] }>(
                        sql`explain(analyze,buffers,format json) ${bound}`,
                      )
                    ).rows[0]?.['QUERY PLAN'][0],
                  );
              }
            }
            results.push({ scenario, elapsedMs: elapsed, supportingQueries, plans, legacyPlans });
          }
        });
        writeFileSync(
          join(tmpdir(), `ocmgr-activity-tags-${fixture.name}.json`),
          JSON.stringify(results, null, 2),
        );
      });
  },
);
