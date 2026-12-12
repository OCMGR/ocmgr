/** Monitor the erased-member hash filter's estimate/work tradeoff. */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { notErasureTombstoneSql } from '../src/erasedGuard.js';

const measurements: unknown[] = [];
const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const members = benchmark ? 100_000 : 2_000;
const erased = benchmark ? 5_000 : 100;
interface Plan {
  'Relation Name'?: string;
  'Actual Loops': number;
  'Actual Rows': number;
  'Plan Rows': number;
  'Shared Hit Blocks': number;
  Plans?: Plan[];
}
const nodes = (p: Plan): Plan[] => [p, ...(p.Plans ?? []).flatMap(nodes)];
describe.skipIf(databaseUrl() === null)('erased-member filter plans', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
    await t.superuser.query(
      'alter table members set (autovacuum_enabled = false); alter table audit_events set (autovacuum_enabled = false)',
    );
  });
  afterAll(async () => {
    if (benchmark)
      writeFileSync(
        join(tmpdir(), 'ocmgr-erasure-filter-plans.json'),
        JSON.stringify(measurements, null, 2),
      );
    await t?.close();
  });
  it.each(['healthy', 'unseen'])(
    'keeps marker reads once per statement on a %s tenant',
    async (state) => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        await tx.execute(
          sql`insert into members (id) select gen_random_uuid() from generate_series(1, ${members})`,
        );
        await tx.execute(sql`insert into audit_events(actor_type, action, subjects)
        select 'system', 'member.redacted', jsonb_build_object('memberId', id)
        from members order by id limit ${erased}`);
      });
      if (state === 'healthy') await t.superuser.query('analyze members; analyze audit_events');
      await t.db.tenant(ws, async (tx) => {
        const predicate = notErasureTombstoneSql(sql`m.id`);
        const query = sql`select count(*)::int as n from members m where m.status = 'active' and ${predicate}`;
        expect((await tx.execute<{ n: number }>(query)).rows[0]?.n).toBe(members - erased);
        if (benchmark) {
          const root = (
            await tx.execute<{ 'QUERY PLAN': { Plan: Plan; 'Execution Time': number }[] }>(
              sql`explain (analyze, buffers, format json) ${query}`,
            )
          ).rows[0]?.['QUERY PLAN'][0];
          if (!root) throw new Error('missing plan');
          const markers = nodes(root.Plan).filter((p) => p['Relation Name'] === 'audit_events');
          expect(markers).toHaveLength(1);
          expect(markers[0]?.['Actual Loops']).toBe(1);
          expect(markers[0]?.['Actual Rows']).toBe(erased);
          expect(root.Plan['Shared Hit Blocks']).toBeLessThan(members);
          const member = nodes(root.Plan).find((p) => p['Relation Name'] === 'members');
          measurements.push({
            state,
            members,
            erased,
            estimatedMembers: member?.['Plan Rows'],
            actualMembers: member?.['Actual Rows'],
            executionMs: root['Execution Time'],
            buffers: root.Plan['Shared Hit Blocks'],
          });
        }
      });
    },
  );
});
