/** Search/detail links keep a bounded page scope when tenant estimates are disproved. */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, type TenantDb } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { getMember, searchMembers } from '../src/query.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const count = benchmark ? 5000 : 150;
type Statement = { text: string; values: unknown[] };
const statements: Statement[] = [];
function tracked<T extends object>(target: T): T {
  return new Proxy(target, {
    get(object, prop, receiver) {
      const value = Reflect.get(object, prop, receiver);
      if (prop === 'connect' && typeof value === 'function')
        return async () => tracked(await value.call(object));
      if (prop === 'query' && typeof value === 'function')
        return async (...args: unknown[]) => {
          const config = args[0] as string | { text: string; values?: unknown[] };
          statements.push({
            text: typeof config === 'string' ? config : config.text,
            values:
              (Array.isArray(args[1])
                ? args[1]
                : typeof config === 'string'
                  ? []
                  : config.values) ?? [],
          });
          return value.apply(object, args);
        };
      return typeof value === 'function' ? value.bind(object) : value;
    },
  });
}
const bind = (q: Statement) =>
  sql.join(
    q.text
      .split(/(\$\d+)/)
      .map((p) =>
        /^\$\d+$/.test(p) ? sql`${sql.param(q.values[Number(p.slice(1)) - 1])}` : sql.raw(p),
      ),
    sql``,
  );
type Plan = {
  'Relation Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  'Shared Hit Blocks': number;
  'Shared Read Blocks': number;
  Plans?: Plan[];
};
const nodes = (p: Plan): Plan[] => [p, ...(p.Plans ?? []).flatMap(nodes)];
const reports: unknown[] = [];

describe.skipIf(databaseUrl() === null)('member search/detail link counts', () => {
  let t: TestDatabase;
  let db: TenantDb;
  let healthy: string;
  let unseen: string;
  let tiny: string;
  beforeAll(async () => {
    t = await freshDatabase();
    db = createDb(tracked(t.pool));
    await t.superuser.query(
      ['members', 'identities', 'links', 'member_profiles']
        .map((n) => `alter table ${n} set(autovacuum_enabled=false)`)
        .join(';'),
    );
    const seed = async (n: number) => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const c = await seedConnection(tx);
        await tx.execute(sql`with seeded as(insert into members(id) select gen_random_uuid() from generate_series(1,${n}) returning id)
          insert into identities(connection_id,source_kind,external_id,member_id)
          select ${c}::uuid,'github',id::text||':'||g,id from seeded cross join generate_series(1,3)g`);
        // Two retained links per member; one removed to exercise the active-only count.
        await tx.execute(sql`with grouped as(select member_id,array_agg(id order by id) ids from identities group by member_id)
          insert into links(a_identity_id,b_identity_id,confidence,method,created_by_type,removed_at,removed_by_type)
          select ids[1],ids[g],1,'manual','system',case when g=3 then now() else null end,case when g=3 then 'system'::actor_type else null end from grouped cross join generate_series(2,3)g`);
      });
      return ws;
    };
    healthy = await seed(count);
    await t.superuser.query('analyze');
    unseen = await seed(count);
    tiny = await seed(1);
  }, 60000);
  afterAll(async () => {
    writeFileSync(
      join(tmpdir(), 'ocmgr-member-link-count-plans.json'),
      JSON.stringify(reports, null, 2),
    );
    await t?.close();
  });
  async function check(ws: string, bounded: boolean, label: string) {
    statements.length = 0;
    await db.tenant(ws, async (tx) => {
      if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
      const page = await searchMembers(tx, { limit: 25 });
      expect(page.total).toBe(ws === tiny ? 1 : count);
      expect(page.members).toHaveLength(ws === tiny ? 1 : 25);
      expect(page.members.every((m) => m.identityCount === 3 && m.linkCount === 1)).toBe(true);
      const first = page.members[0];
      if (!first) throw Error('Missing member');
      const member = await getMember(tx, first.memberId);
      expect(member.linkCount).toBe(1);
    });
    const reads = statements.filter(
      (q) =>
        /group by/i.test(q.text) &&
        /count\(\*\)::int/.test(q.text) &&
        /from "links"|from links/.test(q.text),
    );
    expect(reads).toHaveLength(2);
    for (const q of reads) expect(q.text.includes('wanted_links')).toBe(bounded);
    if (!benchmark) return;
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`set local statement_timeout='5s'`);
      for (const q of reads) {
        const result = (await tx.execute(sql`explain(analyze,buffers,format json)${bind(q)}`))
          .rows[0] as { 'QUERY PLAN': { Plan: Plan; 'Execution Time': number }[] };
        const report = result['QUERY PLAN'][0];
        if (!report) throw Error('Missing plan');
        reports.push({ label, sql: q.text, ...report });
        if (bounded) {
          const visited = nodes(report.Plan)
            .filter((n) => ['identities', 'links'].includes(n['Relation Name'] ?? ''))
            .reduce(
              (sum, n) =>
                sum +
                (n['Actual Rows'] +
                  (n['Rows Removed by Filter'] ?? 0) +
                  (n['Rows Removed by Join Filter'] ?? 0)) *
                  n['Actual Loops'],
              0,
            );
          expect(visited).toBeLessThan(1000);
          expect(report.Plan['Shared Hit Blocks'] + report.Plan['Shared Read Blocks']).toBeLessThan(
            2000,
          );
        }
      }
    });
  }
  it('retains ordinary healthy joins', () => check(healthy, false, 'healthy'));
  it('bounds unseen account and link estimates', () => check(unseen, true, 'unseen'));
  it('handles genuinely tiny tenants without forcing a plan', () => check(tiny, false, 'tiny'));
  it('recovers independently stale links after accounts are analyzed', async () => {
    await t.superuser.query('analyze identities; analyze members');
    await check(unseen, true, 'links-only');
  });
  it('returns to ordinary plans once both estimates recover', async () => {
    await t.superuser.query('analyze links');
    await check(unseen, false, 'reanalyzed');
  });
});
