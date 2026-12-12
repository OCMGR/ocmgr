/** Final assertions batch only after every split, under the graph fence. */
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, link, schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  linkMeta,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  userActor,
} from '../../db/test/harness.js';
import { bulkUnmerge } from '../src/unmerge-bulk.js';
import { measurePool } from './measure-pool.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const now = new Date('2026-10-15T12:00:00Z');
type Plan = {
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  Plans?: Plan[];
};
const work = (p: Plan): number =>
  ((p['Actual Rows'] ?? 0) +
    (p['Rows Removed by Filter'] ?? 0) +
    (p['Rows Removed by Join Filter'] ?? 0)) *
    (p['Actual Loops'] ?? 0) +
  (p.Plans ?? []).reduce((sum, c) => sum + work(c), 0);

it.skipIf(databaseUrl() === null)(
  'batches exact final assertion pairs and preserves existing and revoked decisions',
  async () => {
    const t = await freshDatabase(),
      measured = measurePool(t.pool),
      db = createDb(measured.pool);
    const report: unknown[] = [];
    const population = benchmark ? 5000 : 100;
    try {
      await t.superuser.query('alter table negative_assertions set(autovacuum_enabled=false)');
      for (const count of benchmark ? [1, 8, 64, 501] : [1, 8, 31]) {
        for (const stats of ['healthy', 'unseen']) {
          await t.superuser.query('analyze negative_assertions');
          const ws = await seedWorkspace(t.system);
          const seeded = await db.tenant(ws, async (tx) => {
            const connection = await seedConnection(tx),
              other = await seedConnection(tx);
            const pairs: { a: string; b: string }[] = [];
            for (let n = 0; n < count; n++) {
              const a = await seedIdentity(tx, connection),
                b = await seedIdentity(tx, connection);
              await link(tx, a.id, b.id, linkMeta());
              pairs.push({ a: a.id < b.id ? a.id : b.id, b: a.id < b.id ? b.id : a.id });
            }
            await tx.execute(sql`with seeded as(insert into members(id)select gen_random_uuid()from generate_series(1,${population + 1})returning id)
            insert into identities(connection_id,source_kind,external_id,member_id)select ${other}::uuid,'github',id::text,id from seeded`);
            await tx.execute(sql`with ordered as(select id,lead(id)over(order by id)next_id from identities where connection_id=${other}::uuid)
            insert into negative_assertions(a_identity_id,b_identity_id,author_type,group_id)
            select id,next_id,'user',gen_random_uuid()from ordered where next_id is not null`);
            const existingGroup = randomUUID();
            // An older active decision must not be duplicated or reassigned; a
            // revoked decision permits a new row in this undo group.
            const first = pairs[0];
            if (!first) throw Error('missing pair');
            await tx.insert(schema.negativeAssertions).values({
              aIdentityId: first.a,
              bIdentityId: first.b,
              authorType: 'user',
              groupId: existingGroup,
              reason: 'existing',
              createdAt: now,
            });
            const second = pairs[1];
            if (second)
              await tx.insert(schema.negativeAssertions).values({
                aIdentityId: second.a,
                bIdentityId: second.b,
                authorType: 'user',
                groupId: existingGroup,
                reason: 'revoked',
                createdAt: now,
                revokedAt: now,
              });
            return { connection, pairs, existingGroup };
          });
          if (stats === 'healthy') await t.superuser.query('analyze negative_assertions');
          measured.statements.length = 0;
          const start = performance.now();
          const result = await db.tenant(ws, (tx) =>
            bulkUnmerge(tx, {
              filter: { connectionId: seeded.connection },
              by: userActor,
              reason: 'batch assertion fixture',
              now,
            }),
          );
          const elapsed = performance.now() - start;
          expect(result.removed).toBe(count);
          expect(result.separated).toBe(count);
          const reads = measured.statements.filter((q) =>
            q.text.startsWith('select "a_identity_id", "b_identity_id" from "negative_assertions"'),
          );
          const writes = measured.statements.filter((q) =>
            q.text.startsWith('insert into "negative_assertions"'),
          );
          expect(reads).toHaveLength(Math.ceil(count / 500));
          expect(writes.length).toBeLessThanOrEqual(Math.ceil(count / 500));
          if (count === 1) expect(writes).toHaveLength(0);
          const plans: unknown[] = [];
          if (benchmark)
            for (const query of reads) {
              const bound = sql.join(
                query.text
                  .split(/\$(\d+)/)
                  .map((part, n) =>
                    n % 2 ? sql`${sql.param(query.values[Number(part) - 1])}` : sql.raw(part),
                  ),
                sql``,
              );
              const plan = await db.tenant(
                ws,
                async (tx) =>
                  (
                    await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
                      sql`explain(analyze,buffers,format json)${bound}`,
                    )
                  ).rows[0]?.['QUERY PLAN'][0],
              );
              if (!plan) throw Error('missing assertion plan');
              expect(work(plan.Plan)).toBeLessThan((population + count) * 10);
              plans.push({ work: work(plan.Plan), plan });
            }
          await db.tenant(ws, async (tx) => {
            const rows = (
              await tx.execute<{
                a: string;
                b: string;
                reason: string;
                group_id: string;
                created_at: Date;
              }>(
                sql`select a_identity_id a,b_identity_id b,reason,group_id,created_at from negative_assertions where revoked_at is null and (a_identity_id,b_identity_id)in(select * from unnest(${sql.param(seeded.pairs.map((p) => p.a))}::uuid[],${sql.param(seeded.pairs.map((p) => p.b))}::uuid[]))`,
              )
            ).rows;
            expect(rows).toHaveLength(count);
            expect(rows.map((r) => `${r.a}|${r.b}`).sort()).toEqual(
              seeded.pairs.map((p) => `${p.a}|${p.b}`).sort(),
            );
            expect(rows.filter((r) => r.group_id === seeded.existingGroup)).toHaveLength(1);
            expect(rows.filter((r) => r.group_id === result.groupId)).toHaveLength(count - 1);
            expect(
              rows.every((r) => new Date(r.created_at).toISOString() === now.toISOString()),
            ).toBe(true);
            expect(rows.filter((r) => r.reason === 'batch assertion fixture')).toHaveLength(
              count - 1,
            );
            const again = await bulkUnmerge(tx, {
              filter: { connectionId: seeded.connection },
              by: userActor,
              reason: 'no-op replay',
              now,
            });
            expect(again.removed).toBe(0);
          });
          report.push({
            count,
            stats,
            elapsedMs: elapsed,
            reads: reads.length,
            writes: writes.length,
            plans,
          });
        }
      }
    } finally {
      writeFileSync(
        join(
          tmpdir(),
          `ocmgr-unmerge-assertion-writes-${benchmark ? 'benchmark' : 'default'}.json`,
        ),
        JSON.stringify(report, null, 2),
      );
      await t.close();
    }
  },
  120000,
);
