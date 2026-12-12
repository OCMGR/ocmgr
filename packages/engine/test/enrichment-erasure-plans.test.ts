/** Exact cache erasure batches, through the real redactor role. */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, schema } from '@ocmgr/db';
import type { EnrichmentKey } from '@ocmgr/enrichment-core';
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
import { eraseEnrichmentKeysOf, keyHash } from '../src/enrichment-state.js';
import { redactMember } from '../src/redact.js';
import { measurePool } from './measure-pool.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const population = benchmark ? 10_000 : 800;
const rollback = Symbol('plan rollback');

it.skipIf(databaseUrl() === null)(
  'erases exact key pairs across providers in bounded batches without crossing tenants',
  async () => {
    const t = await freshDatabase();
    const measured = measurePool(t.pool);
    const db = createDb(measured.pool);
    const report: unknown[] = [];
    try {
      for (const table of ['members', 'identities', 'observations', 'enrichment_cache'])
        await t.superuser.query(`alter table ${table} set(autovacuum_enabled=false)`);
      for (const count of benchmark ? [1, 8, 64, 501] : [1, 8, 31]) {
        for (const stats of ['healthy', 'unseen']) {
          for (const table of ['members', 'identities', 'observations', 'enrichment_cache'])
            await t.superuser.query(`analyze ${table}`);
          const ws = await seedWorkspace(t.system);
          const keys: EnrichmentKey[] = Array.from({ length: count }, (_, n) =>
            n === 0
              ? { kind: 'linkedin', value: 'https://www.linkedin.com/in/erasure-person' }
              : { kind: 'email', value: `alias-${n}@example.test` },
          );
          const cacheRows = keys.flatMap((key) =>
            ['pdl', 'apollo', `mcp:${'a'.repeat(64)}`].map((provider) => ({
              provider,
              keyKind: key.kind,
              keyHash: keyHash(key),
              result: { fragments: [] },
            })),
          );
          const otherWs = await seedWorkspace(t.system);
          await db.tenant(otherWs, (tx) => tx.insert(schema.enrichmentCache).values(cacheRows));
          const person = await db.tenant(ws, async (tx) => {
            const connection = await seedConnection(tx);
            const run = await seedIngestRun(tx, connection);
            const person = await seedIdentity(tx, connection);
            await tx.insert(schema.observations).values(
              keys.map((key) => ({
                identityId: person.id,
                field: key.kind === 'email' ? ('email' as const) : ('url' as const),
                value: key.value,
                valueNorm: key.value,
                verified: true,
                observedAt: new Date('2026-01-01'),
                ingestRunId: run,
              })),
            );
            await tx.insert(schema.enrichmentRequests).values({ memberId: person.memberId });
            await tx.execute(sql`insert into enrichment_cache(provider,key_kind,key_hash,result)
              select 'pdl','email',encode(digest('unrelated-'||n,'sha256'),'hex'),'{"fragments":[]}'::jsonb
              from generate_series(1,${population}) n`);
            // Same hashes, different kinds must survive the paired predicate.
            await tx.insert(schema.enrichmentCache).values(
              keys.map((key) => ({
                provider: 'pdl',
                keyKind: 'domain',
                keyHash: keyHash(key),
                result: null,
              })),
            );
            return person;
          });
          const refill = () =>
            db.tenant(ws, (tx) => tx.insert(schema.enrichmentCache).values(cacheRows));
          await refill();
          if (stats === 'healthy')
            for (const table of ['members', 'identities', 'observations', 'enrichment_cache'])
              await t.superuser.query(`analyze ${table}`);
          measured.statements.length = 0;
          const started = performance.now();
          await db.redactor(ws, (tx) => eraseEnrichmentKeysOf(tx, [person.id, person.id]));
          const elapsed = performance.now() - started;
          const deletes = measured.statements.filter((q) =>
            q.text.startsWith('delete from "enrichment_cache"'),
          );
          expect(deletes).toHaveLength(Math.ceil(count / 500));
          await db.tenant(ws, async (tx) => {
            expect(await tx.select().from(schema.enrichmentRequests)).toHaveLength(1);
            expect(
              (await tx.execute<{ n: number }>(sql`select count(*)::int n from enrichment_cache`))
                .rows[0]?.n,
            ).toBe(population + count);
          });
          // Replay each actual DELETE under the same role, then roll it back.
          await refill();
          const plans: unknown[] = [];
          try {
            await db.redactor(ws, async (tx) => {
              for (const query of deletes) {
                const bound = sql.join(
                  query.text
                    .split(/\$(\d+)/)
                    .map((part, n) =>
                      n % 2 ? sql`${sql.param(query.values[Number(part) - 1])}` : sql.raw(part),
                    ),
                  sql``,
                );
                const plan = (
                  await tx.execute<{ 'QUERY PLAN': { Plan: Record<string, unknown> }[] }>(
                    sql`explain(analyze,buffers,format json) ${bound}`,
                  )
                ).rows[0]?.['QUERY PLAN'][0];
                expect(plan).toBeDefined();
                if (!plan) throw new Error('missing cache erasure plan');
                const work = (node: Record<string, unknown>): number =>
                  ((Number(node['Actual Rows']) || 0) +
                    (Number(node['Rows Removed by Filter']) || 0) +
                    (Number(node['Rows Removed by Join Filter']) || 0)) *
                    (Number(node['Actual Loops']) || 0) +
                  ((node.Plans as Record<string, unknown>[] | undefined) ?? []).reduce(
                    (sum, child) => sum + work(child),
                    0,
                  );
                const rows = work(plan.Plan);
                if (benchmark) expect(rows).toBeLessThan((population + count * 4) * 4);
                plans.push({ work: rows, plan });
              }
              throw rollback;
            });
          } catch (error) {
            if (error !== rollback) throw error;
          }
          await db.tenant(ws, async (tx) => {
            expect(
              (await tx.execute<{ n: number }>(sql`select count(*)::int n from enrichment_cache`))
                .rows[0]?.n,
            ).toBe(population + count + cacheRows.length);
          });
          measured.statements.length = 0;
          const redactionStarted = performance.now();
          await redactMember(db, ws, {
            memberId: person.memberId,
            reason: 'erasure performance fixture',
          });
          const redactionMs = performance.now() - redactionStarted;
          expect(
            measured.statements.filter((q) => q.text.startsWith('delete from "enrichment_cache"')),
          ).toHaveLength(2 * Math.ceil(count / 500));
          await db.tenant(ws, async (tx) => {
            expect(
              (await tx.execute<{ n: number }>(sql`select count(*)::int n from enrichment_cache`))
                .rows[0]?.n,
            ).toBe(population + count);
            expect(await tx.select().from(schema.enrichmentRequests)).toHaveLength(0);
            expect(
              (
                await tx.execute<{ n: number }>(
                  sql`select count(*)::int n from observations where value is not null`,
                )
              ).rows[0]?.n,
            ).toBe(0);
          });
          await db.tenant(otherWs, async (tx) => {
            expect(await tx.select().from(schema.enrichmentCache)).toHaveLength(cacheRows.length);
          });
          measured.statements.length = 0;
          await db.redactor(ws, (tx) => eraseEnrichmentKeysOf(tx, []));
          expect(measured.statements.filter((q) => q.text.startsWith('delete '))).toHaveLength(0);
          report.push({
            count,
            stats,
            elapsedMs: elapsed,
            deletes: deletes.length,
            redactionMs,
            plans,
          });
        }
      }
    } finally {
      writeFileSync(
        join(tmpdir(), `ocmgr-enrichment-erasure-${benchmark ? 'benchmark' : 'default'}.json`),
        JSON.stringify(report, null, 2),
      );
      await t.close();
    }
  },
  120000,
);
