import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reconcileJobIndexes } from '@ocmgr/db';
import { PgBoss, type SendOptions } from 'pg-boss';
import { describe, expect, it, vi } from 'vitest';
import { databaseUrl, freshDatabase } from '../../db/test/harness.js';
import { sendInbound } from '../src/inbound-singleton.js';
import { createWorker } from '../src/runner.js';

const performanceTests = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const migration = readFileSync(
  new URL('../../db/migrations/0313_inbound_retry_lookup.sql', import.meta.url),
  'utf8',
);
const queues = ['ingest.inbound', 'piece.inbound', 'test.other'];
const receipt = 'receipt-target';

type Plan = {
  'Node Type': string;
  'Index Name'?: string;
  'Index Cond'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  Plans?: Plan[];
};
const walk = (plan: Plan): Plan[] => [plan, ...(plan.Plans ?? []).flatMap(walk)];

describe.skipIf(databaseUrl() === null)('inbound deferral lookup', () => {
  it('installs on first worker boot and repairs a missing physical-table index on restart', async () => {
    const t = await freshDatabase();
    let worker = createWorker({ db: t.db, connectionString: t.url, jobs: [], work: false });
    try {
      // Application migrations have already run, but pg-boss does not exist yet.
      expect(
        (await t.pool.query("select to_regclass('pgboss.job') as table_name")).rows[0],
      ).toEqual({ table_name: null });
      await worker.start();
      const indexes = () =>
        t.pool.query<{ name: string; valid: boolean; kind: string }>(
          `select i.relname as name, x.indisvalid as valid, t.relkind as kind
         from pg_index x join pg_class i on i.oid=x.indexrelid
         join pg_class t on t.oid=x.indrelid join pg_namespace n on n.oid=i.relnamespace
         where n.nspname='pgboss' and i.relname like 'ocmgr_inbound_retry_idx_%'`,
        );
      const installed = (await indexes()).rows;
      expect(installed).toHaveLength(1);
      expect(installed[0]).toMatchObject({ valid: true, kind: 'r' });
      await worker.stop();
      // Simulate a pg-boss rebuild that lost our index. No change to job rows.
      await t.pool.query(`drop index pgboss."${installed[0]?.name}"`);
      worker = createWorker({ db: t.db, connectionString: t.url, jobs: [], work: false });
      await worker.start();
      expect((await indexes()).rows).toEqual(installed);
    } finally {
      await worker.stop();
      await t.close();
    }
  });

  for (const layout of ['shared', 'dedicated', 'plain'] as const) {
    it(`promotes all retries and the created receipt without touching other jobs (${layout})`, async () => {
      const t = await freshDatabase();
      const schema = 'custom_boss';
      const boss = new PgBoss({
        connectionString: t.url,
        schema,
        supervise: false,
        schedule: false,
        // Use pg-boss's plain-table backend profile on this PostgreSQL fixture.
        backend: layout === 'plain' ? 'yugabytedb' : 'postgres',
      });
      try {
        await boss.start();
        for (const name of queues)
          await boss.createQueue(name, { policy: 'short', partition: layout === 'dedicated' });
        // The same generated template serves upgrade, first boot and custom schemas.
        await reconcileJobIndexes(t.pool, schema);
        await reconcileJobIndexes(t.pool, schema);
        const indexedTables = (
          await t.pool.query<{ table_name: string; valid: boolean }>(
            `select t.relname as table_name, x.indisvalid as valid
             from pg_index x join pg_class i on i.oid=x.indexrelid
             join pg_class t on t.oid=x.indrelid join pg_namespace n on n.oid=t.relnamespace
             where n.nspname=$1 and i.relname like 'ocmgr_inbound_retry_idx_%'`,
            [schema],
          )
        ).rows;
        const expectedTables = new Set([layout === 'plain' ? 'job' : 'job_common']);
        if (layout === 'dedicated') {
          const mappings = (
            await t.pool.query<{ name: string; table_name: string }>(
              `select name, table_name from ${schema}.queue where name = ANY($1::text[])`,
              [queues],
            )
          ).rows;
          expect(mappings).toHaveLength(3);
          for (const mapping of mappings) {
            if (mapping.name === 'test.other') {
              expect(indexedTables.map((row) => row.table_name)).not.toContain(mapping.table_name);
            } else {
              expectedTables.add(mapping.table_name);
            }
          }
        }
        expect(indexedTables.map((row) => row.table_name).sort()).toEqual(
          [...expectedTables].sort(),
        );
        expect(indexedTables.every((row) => row.valid)).toBe(true);
        for (const name of queues) {
          await t.pool.query(
            `insert into ${schema}.job
              (name, policy, state, singleton_key, data, blocked, start_after, keep_until, group_id, group_tier)
             select $1, 'short', state::${schema}.job_state, key,
               jsonb_build_object('id', body_id, 'busyDeferrals', 8, 'capDeferrals', 4, 'fenceDeferrals', 2, 'extra', 'kept'),
               true, '2030-01-01T00:00:00Z', '2030-01-02T00:00:00Z', group_id, group_tier
             from (values
               ('created', $2, $2, null, null),
               ('retry', $2, $2, 'original', 'original-tier'),
               ('retry', $2 || ':busy:8', $2, null, null),
               ('active', $2, $2, null, null),
               ('completed', $2, $2, null, null),
               ('created', 'other-receipt', $2, null, null)
             ) seed(state, key, body_id, group_id, group_tier)`,
            [name, receipt],
          );
        }
        // A key match alone must not merge an unrelated JSON receipt.
        await t.pool.query(
          `insert into ${schema}.job (name, policy, singleton_key, data)
           values ('ingest.inbound', 'short', 'guard-key', '{"id":"different"}')`,
        );
        const options: SendOptions = {
          singletonKey: receipt,
          startAfter: new Date('2030-01-03Z'),
          group: { id: 'filled', tier: 'filled-tier' },
        };
        for (const name of queues.slice(0, 2)) {
          expect(
            await sendInbound(
              boss,
              schema,
              name,
              { id: receipt, busyDeferrals: 16, fenceDeferrals: 8 },
              options,
            ),
          ).toBeNull();
          expect(
            await sendInbound(
              boss,
              schema,
              name,
              { id: receipt, busyDeferrals: 2, capDeferrals: 3, fenceDeferrals: 1 },
              options,
            ),
          ).toBeNull();
        }
        const rows = (
          await t.pool.query(
            `select name, state, singleton_key, data, group_id, group_tier, start_after, keep_until
           from ${schema}.job where data->>'id'=$1`,
            [receipt],
          )
        ).rows;
        expect(rows).toHaveLength(18);
        for (const row of rows) {
          const promoted =
            row.name !== 'test.other' &&
            (row.state === 'retry' || (row.state === 'created' && row.singleton_key === receipt));
          expect(row.data).toMatchObject({
            busyDeferrals: promoted ? 16 : 8,
            capDeferrals: 4,
            fenceDeferrals: promoted ? 8 : 2,
            extra: 'kept',
          });
          expect(row.start_after.toISOString()).toBe(
            promoted ? '2030-01-03T00:00:00.000Z' : '2030-01-01T00:00:00.000Z',
          );
          expect(row.keep_until.toISOString()).toBe(
            promoted ? '2030-01-04T00:00:00.000Z' : '2030-01-02T00:00:00.000Z',
          );
          if (promoted) {
            const original = row.state === 'retry' && row.singleton_key === receipt;
            expect(row.group_id).toBe(original ? 'original' : 'filled');
            expect(row.group_tier).toBe(original ? 'original-tier' : 'filled-tier');
          }
        }
        // Native rejection with an explicit job id avoids looping on the intentionally
        // inconsistent receipt/key while still executing the real promotion statement.
        const guard = (
          await t.pool.query(`select id from ${schema}.job where singleton_key='guard-key'`)
        ).rows[0];
        await sendInbound(
          boss,
          schema,
          'ingest.inbound',
          { id: 'guard-key', busyDeferrals: 32 },
          {
            singletonKey: 'guard-key',
            id: guard.id,
          },
        );
        expect(
          (await t.pool.query(`select data from ${schema}.job where id=$1`, [guard.id])).rows[0]
            .data,
        ).toEqual({ id: 'different' });
      } finally {
        await boss.stop();
        await t.close();
      }
    });

    it.runIf(performanceTests)(
      `probes receipt indexes without walking a backlog (${layout})`,
      async () => {
        const t = await freshDatabase();
        const boss = new PgBoss({
          connectionString: t.url,
          supervise: false,
          schedule: false,
          // Use pg-boss's plain-table backend profile on this PostgreSQL fixture.
          backend: layout === 'plain' ? 'yugabytedb' : 'postgres',
        });
        const plans: unknown[] = [];
        try {
          await boss.start();
          for (const name of queues) {
            await boss.createQueue(name, { policy: 'short', partition: layout === 'dedicated' });
            // 20k created + 2k retries per queue, plus retained history. Deterministic
            // receipt keys; the requested receipt exists in both pending states.
            await t.pool.query(
              `insert into pgboss.job (name, policy, state, singleton_key, data)
             select $1, 'short', case when n<=20000 then 'created'::pgboss.job_state
               when n<=22000 then 'retry'::pgboss.job_state else 'completed'::pgboss.job_state end,
               'backlog-' || n, jsonb_build_object('id', 'backlog-' || n)
             from generate_series(1, 24000) n`,
              [name],
            );
            await t.pool.query(
              `insert into pgboss.job (name, policy, state, singleton_key, data)
             select $1, 'short', state::pgboss.job_state, $2, jsonb_build_object('id', $2::text)
             from unnest(array['created','retry','retry']) state`,
              [name, receipt],
            );
          }
          await reconcileJobIndexes(t.pool, 'pgboss');
          await t.pool.query('analyze pgboss.job');
          const db = boss.getDb();
          const execute = db.executeSql.bind(db);
          const spy = vi.spyOn(db, 'executeSql').mockImplementation(async (query, values) => {
            if (!query.startsWith('UPDATE')) return execute(query, values);
            // Compare the actual UPDATE, including the same merge expressions and
            // parameters, against the old predicate. EXPLAIN ANALYZE executes each
            // once; promotion is monotone/idempotent and no workers fetch this fixture.
            const old = query.replace(
              /AND \(\(state = 'created'[\s\S]*?OR state = 'retry'\)/,
              "AND state IN ('created', 'retry')",
            );
            expect(old).not.toBe(query);
            const before = await execute(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${old}`, values);
            const after = await execute(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`, values);
            const beforePlan = before.rows[0]['QUERY PLAN'][0].Plan as Plan;
            const afterPlan = after.rows[0]['QUERY PLAN'][0].Plan as Plan;
            plans.push({
              queue: values?.[0],
              before: before.rows[0]['QUERY PLAN'],
              after: after.rows[0]['QUERY PLAN'],
            });
            const nodes = walk(afterPlan);
            const indexes = nodes.filter((n) => n['Index Name']);
            expect(nodes.some((n) => n['Node Type'] === 'Seq Scan')).toBe(false);
            expect(
              indexes.some((n) => /(?:job|job_common|j[0-9a-f]+)_i1$/.test(n['Index Name'] ?? '')),
            ).toBe(true);
            expect(
              indexes.some((n) => n['Index Name']?.startsWith('ocmgr_inbound_retry_idx_')),
            ).toBe(true);
            // The receipt belongs in Index Cond, never just a post-scan Filter.
            for (const node of indexes) {
              expect(node['Index Cond']).toContain(String(values?.[1]));
              // Three live copies of the receipt. Each EXPLAIN ANALYZE above
              // runs the UPDATE, leaving a superseded version of every copy in
              // the index until vacuum, and a bitmap scan returns those TIDs too
              // (4 rows on the retry index here, not 2): bound the probe by the
              // receipt's versions, still far below the 22k-row backlog.
              expect((node['Actual Rows'] ?? 0) * (node['Actual Loops'] ?? 1)).toBeLessThanOrEqual(
                9,
              );
            }
            const discarded = (plan: Plan) =>
              walk(plan).reduce(
                (sum, node) =>
                  sum +
                  ((node['Rows Removed by Filter'] ?? 0) +
                    (node['Rows Removed by Index Recheck'] ?? 0)) *
                    (node['Actual Loops'] ?? 1),
                0,
              );
            expect(discarded(beforePlan)).toBeGreaterThanOrEqual(22000);
            expect(discarded(afterPlan)).toBeLessThanOrEqual(3);
            expect(
              (afterPlan['Shared Hit Blocks'] ?? 0) + (afterPlan['Shared Read Blocks'] ?? 0),
            ).toBeLessThan(200);
            return execute(query, values);
          });
          try {
            for (const name of queues.slice(0, 2))
              expect(
                await sendInbound(
                  boss,
                  'pgboss',
                  name,
                  { id: receipt, busyDeferrals: 16, capDeferrals: 3 },
                  { singletonKey: receipt, startAfter: 60 },
                ),
              ).toBeNull();
            for (const name of queues.slice(0, 2))
              expect(
                await sendInbound(
                  boss,
                  'pgboss',
                  name,
                  { id: 'receipt-absent', busyDeferrals: 16 },
                  { singletonKey: 'receipt-absent', startAfter: 60 },
                ),
              ).toEqual(expect.any(String));
          } finally {
            spy.mockRestore();
          }
          expect(plans).toHaveLength(4);
        } finally {
          writeFileSync(
            join(tmpdir(), `ocmgr-inbound-deferral-${layout}-plans.json`),
            JSON.stringify({ migration, plans }, null, 2),
          );
          await boss.stop();
          await t.close();
        }
      },
    );
  }
});
