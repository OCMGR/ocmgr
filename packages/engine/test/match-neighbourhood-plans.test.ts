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
import { matchIdentities } from '../src/match.js';
import { markKeysCurrent } from './key-version-helper.js';
import { measurePool } from './measure-pool.js';

interface Plan {
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  Plans?: Plan[];
}
interface Explained {
  Plan: Plan;
  'Execution Time': number;
}
/**
 * Thresholds on the plan Postgres picks run only here (ADR 0039):
 * on a loaded runner or another Postgres minor they can flake without anything
 * being wrong. The statement shape and the neighbourhood it returns are
 * asserted in the default suite regardless.
 */
const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
/** Pairs per tenant; every identity also holds one over-cap value. */
const pairs = benchmark ? 2000 : 300;
/** The scoped identities, one of each pair: one 500-id slice at most. */
const scope = benchmark ? 500 : 250;

/**
 * A scoped match loads identities sharing an under-cap key with its scope.
 * Here each identity shares an email with one partner (below the cap of 10)
 * and a name_phon with every tenant identity (above the cap of 200). Only
 * the scope and its partners belong in the result.
 *
 * With stale statistics, self-joins on (kind, value) can expand over-cap
 * values before filtering, or repeatedly scan a tenant’s keys. Under RLS,
 * `blocking_key_kind` equality is not leakproof, so a (workspace_id, kind,
 * value) index cannot be probed beyond workspace_id.
 *
 * Tenant/value indexes and correlated probes bound holder and count reads
 * while preserving exact kind:value membership. This 500-account control
 * complements the one- and 25-account workloads in scoped-match-key-plans.test.ts.
 */
it.skipIf(databaseUrl() === null)(
  'bounds 500-account key probes with current and stale statistics',
  async () => {
    const t = await freshDatabase();
    const measured = measurePool(t.pool);
    const db = createDb(measured.pool);
    const evidence: unknown[] = [];
    try {
      await t.superuser.query(
        `alter table identities set (autovacuum_enabled = false);
         alter table identity_keys set (autovacuum_enabled = false);
         alter table identity_key_counts set (autovacuum_enabled = false)`,
      );
      const seed = async () => {
        const ws = await seedWorkspace(t.system);
        const ids = await t.db.tenant(ws, async (tx) => {
          const conn = await seedConnection(tx);
          await tx.execute(
            sql`insert into members(id) select gen_random_uuid() from generate_series(1, ${pairs * 2})`,
          );
          await tx.execute(sql`insert into identities(connection_id, source_kind, external_id, member_id)
            select ${conn}::uuid, 'github', (row_number() over (order by id))::text, id from members`);
          await tx.execute(sql`insert into identity_keys(identity_id, kind, value)
            select id, 'email'::blocking_key_kind, 'pair-' || ((external_id::int + 1) / 2) || '@acme.example' from identities
            union all
            select id, 'name_phon'::blocking_key_kind, 'KRLTNFRS' from identities`);
          await tx.execute(sql`insert into identity_key_counts(kind, value, n)
            select kind, value, count(*)::int from identity_keys group by kind, value`);
          // Hand-written keys must be current: see `markKeysCurrent`.
          await markKeysCurrent(tx);
          // The first of each pair: odd external ids.
          return (
            await tx.execute<{ id: string }>(
              sql`select id from identities where external_id::int % 2 = 1
                  order by external_id::int limit ${scope}`,
            )
          ).rows.map((r) => r.id);
        });
        return { ws, ids };
      };
      const current = await seed();
      await t.superuser.query(
        'analyze identities; analyze identity_keys; analyze identity_key_counts',
      );
      // Seeded after the ANALYZE: the statistics describe another tenant.
      const unseen = await seed();
      for (const fixture of [current, unseen]) {
        const label = fixture === current ? 'current' : 'unseen';
        measured.statements.length = 0;
        const report = await db.tenant(fixture.ws, (tx) => matchIdentities(tx, fixture.ids));
        expect(report.identities, label).toBe(scope * 2);
        // Existing keys need no discovery savepoint. The post-lock ownership read
        // uses one array parameter, even when a full pass exceeds 65,535 IDs, and
        // happens only when the pass has a pair to write (ADR 0053).
        expect(measured.statements.some((s) => s.text.includes('matcher_discovery'))).toBe(false);
        expect(
          measured.statements.some((s) =>
            s.text.includes(
              'select "id", "member_id" from "identities" where "identities"."id" = any($1::uuid[])',
            ),
          ),
        ).toBe(report.scored.auto + report.scored.review > 0);
        // Neighbourhood reads must not join identity_keys to itself or to
        // identity_key_counts.
        expect(
          measured.statements.filter((s) => /"identity_keys" "k\d"/.test(s.text)),
          label,
        ).toEqual([]);
        // Count and shared-mailbox reads must not join (kind, value) through a
        // subquery either.
        expect(
          measured.statements.filter(
            (s) => /in \(select kind, value from/.test(s.text) || /k\.value in \(/.test(s.text),
          ),
          label,
        ).toEqual([]);
        const shapes = {
          seeds:
            'select distinct "kind", "value" from "identity_keys" where "identity_keys"."identity_id" ',
          // The neighbourhood's own count read, then `loadCounts` for the
          // loaded keys: the same statement, and the same scope + 1 rows.
          counts: 'select "kind", "value", "n" from unnest(',
          holders: 'select distinct "identity_id" from unnest(',
          emailHolders: 'select "identity_id", "value" from unnest(',
          emailAccounts:
            'select "id", "connection_id", "source_kind", "external_id" from "identities" where "identities"."id" = any($1::uuid[])',
        };
        const expected = {
          seeds: { reads: 1, rows: scope + 1 },
          counts: { reads: 2, rows: scope + 1 },
          holders: { reads: 1, rows: scope * 2 },
          emailHolders: { reads: 1, rows: scope * 2 },
          emailAccounts: { reads: 1, rows: scope * 2 },
        };
        let hits = 0;
        const ms: Record<string, number> = {};
        for (const [name, prefix] of Object.entries(shapes) as [keyof typeof shapes, string][]) {
          const reads = measured.statements.filter((s) => s.text.startsWith(prefix));
          expect(reads, `${label} ${name}`).toHaveLength(expected[name].reads);
          for (const read of reads) {
            if (['counts', 'holders', 'emailHolders'].includes(name)) {
              expect(read.text).toContain('offset 0');
              expect(read.text).toContain('k.workspace_id=wanted.probe_workspace');
              expect(read.text).toContain('k.value=wanted.probe_value');
              expect(read.text).toContain("::text || ':' ||");
            }
            // Every under-cap value, the one over-cap value, and its partners.
            expect(read.rows, `${label} ${name}`).toBe(expected[name].rows);
            const query = sql.join(
              read.text
                .split(/\$(\d+)/)
                .map((s, i) =>
                  i % 2 ? sql`${sql.param(read.values[Number(s) - 1])}` : sql.raw(s),
                ),
              sql``,
            );
            const result = await db.tenant(fixture.ws, (tx) =>
              tx.execute<{ 'QUERY PLAN': Explained[] }>(
                sql`explain (analyze, buffers, format json) ${query}`,
              ),
            );
            const root = result.rows[0]?.['QUERY PLAN'][0];
            if (!root) throw Error('Missing plan');
            hits += (root.Plan['Shared Hit Blocks'] ?? 0) + (root.Plan['Shared Read Blocks'] ?? 0);
            ms[name] = (ms[name] ?? 0) + root['Execution Time'];
            if (benchmark && ['counts', 'holders', 'emailHolders'].includes(name)) {
              const legacy = read.text.replace(
                /from unnest[\s\S]+?\) "(identity_keys|identity_key_counts)" where/,
                'from "$1" where',
              );

              const legacyQuery = sql.join(
                legacy
                  .split(/\$(\d+)/)
                  .map((p, i) =>
                    i % 2 ? sql`${sql.param(read.values[Number(p) - 1])}` : sql.raw(p),
                  ),
                sql``,
              );
              const before = (
                await db.tenant(fixture.ws, (tx) =>
                  tx.execute<{ 'QUERY PLAN': Explained[] }>(
                    sql`explain(analyze,buffers,format json)${legacyQuery}`,
                  ),
                )
              ).rows[0]?.['QUERY PLAN'][0];
              evidence.push({ label, name, before, after: root });
            }
          }
        }
        evidence.push({ label, pairs, scope, hits, ms });
        // Shared buffers depend on the selected plan: benchmark only. This
        // broad-scope bound includes seeds and holder accounts as well as the
        // four value-index probes; JSON retains the prior scans for comparison.
        if (benchmark) expect(hits, label).toBeLessThan(20_000);
      }
    } finally {
      writeFileSync(
        join(tmpdir(), 'ocmgr-match-neighbourhood-plans.json'),
        JSON.stringify(evidence),
      );
      await t.close();
    }
  },
  60_000,
);
