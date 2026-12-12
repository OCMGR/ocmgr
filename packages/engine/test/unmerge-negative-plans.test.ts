/** Bulk undo's negative preflight under stale tenant statistics (ADR 0039). */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, link } from '@ocmgr/db';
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
import { bulkUnmerge, undoGroup } from '../src/unmerge-bulk.js';
import { measurePool } from './measure-pool.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const population = benchmark ? 8_000 : 800;
const assertions = benchmark ? 500 : 80;

it.skipIf(databaseUrl() === null)(
  'bounds undo endpoints only after a stale relation is witnessed',
  async () => {
    const t = await freshDatabase();
    const measured = measurePool(t.pool);
    const db = createDb(measured.pool);
    const report: unknown[] = [];
    try {
      await t.superuser.query(
        'alter table identities set(autovacuum_enabled=false);alter table negative_assertions set(autovacuum_enabled=false)',
      );
      const seed = async () => {
        const ws = await seedWorkspace(t.system);
        const group = await db.tenant(ws, async (tx) => {
          const c = await seedConnection(tx);
          const a = await seedIdentity(tx, c);
          const b = await seedIdentity(tx, c);
          const x = await seedIdentity(tx, c);
          const y = await seedIdentity(tx, c);
          await link(tx, a.id, b.id, linkMeta());
          await link(tx, x.id, y.id, linkMeta());
          const undo = await bulkUnmerge(tx, {
            filter: { connectionId: c },
            by: userActor,
            reason: 'plan fixture',
            allowRelink: true,
          });
          if (!undo.groupId) throw Error('missing undo group');
          await tx.execute(sql`with m as (
          insert into members(id) select gen_random_uuid() from generate_series(1,${population}) returning id
        ) insert into identities(connection_id,source_kind,external_id,member_id)
          select ${c}::uuid,'github',id::text,id from m`);
          await tx.execute(sql`insert into negative_assertions(a_identity_id,b_identity_id,author_type,group_id)
          select least(${a.id}::uuid,id),greatest(${a.id}::uuid,id),'user',gen_random_uuid()
          from identities where id not in (${a.id}::uuid,${b.id}::uuid,${x.id}::uuid,${y.id}::uuid) order by id limit ${assertions}`);
          await tx.execute(sql`insert into negative_assertions(a_identity_id,b_identity_id,author_type,group_id)
          values(least(${a.id}::uuid,${b.id}::uuid),greatest(${a.id}::uuid,${b.id}::uuid),'user',gen_random_uuid())`);
          return undo.groupId;
        });
        return { ws, group };
      };
      const healthy = await seed();
      await t.superuser.query('analyze identities;analyze negative_assertions');
      const unseen = await seed();
      for (const state of [
        { label: 'healthy', f: healthy, bounded: false, first: true },
        { label: 'stale', f: unseen, bounded: true, first: true },
        {
          label: 'only-negatives-stale',
          f: unseen,
          bounded: true,
          first: false,
          analyze: 'identities',
        },
        {
          label: 'current',
          f: unseen,
          bounded: false,
          first: false,
          analyze: 'negative_assertions',
        },
      ]) {
        if (state.analyze) await t.superuser.query(`analyze ${state.analyze}`);
        measured.statements.length = 0;
        const result = await db.tenant(state.f.ws, (tx) =>
          undoGroup(tx, state.f.group, { by: userActor }),
        );
        expect(result.relinked).toBe(state.first ? 1 : 0);
        expect(
          result.skipped.filter((row) => row.reason.includes('not the same person')),
        ).toHaveLength(1);
        const statements = measured.statements.filter((s) =>
          /select n\.id\s+from "negative_assertions"/.test(s.text),
        );
        expect(statements).toHaveLength(state.first ? 2 : 1);
        for (const statement of statements) {
          expect(statement.text.includes('offset 0'), state.label).toBe(state.bounded);
          if (benchmark)
            await db.tenant(state.f.ws, async (tx) => {
              const query = sql.join(
                statement.text
                  .split(/\$(\d+)/)
                  .map((part, i) =>
                    i % 2 ? sql`${sql.param(statement.values[Number(part) - 1])}` : sql.raw(part),
                  ),
                sql``,
              );
              const row = (await tx.execute(sql`explain(analyze,buffers,format json)${query}`))
                .rows[0] as {
                'QUERY PLAN': { Plan: Record<string, unknown>; 'Execution Time': number }[];
              };
              const plan = row['QUERY PLAN'][0];
              if (!plan) throw Error('missing plan');
              report.push({ label: state.label, plan });
              expect(Number(plan.Plan['Shared Hit Blocks']), state.label).toBeLessThan(
                population * 12,
              );
            });
        }
      }
    } finally {
      writeFileSync(join(tmpdir(), 'ocmgr-unmerge-negative-plans.json'), JSON.stringify(report));
      await t.close();
    }
  },
);
