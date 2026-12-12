/**
 * Member page decoration on a tenant no ANALYZE has seen (ADR 0039).
 * Stale identity estimates can produce nested loops that scan the tenant
 * for each page row. When the estimate is disproved, the page disables
 * nested loops and scopes identity and link probes to the selected members
 * and workspace. Otherwise, even a recovered plan could join the whole
 * tenant before applying the page. Healthy tenants keep ordinary joins.
 *
 * The default suite asserts the decision, restoration and results; row-work
 * and buffer bounds run under DATABASE_PERFORMANCE_BENCHMARK=1.
 */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TenantTx } from '@ocmgr/db';
import { type SQLWrapper, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { listMembers, MEMBER_TOTAL_CAP } from '../src/members-list.js';

interface Plan {
  'Node Type': string;
  'Relation Name'?: string;
  'Actual Loops': number;
  'Actual Rows': number;
  'Rows Removed by Filter'?: number;
  'Shared Hit Blocks'?: number;
  Plans?: Plan[];
}
const nodes = (p: Plan): Plan[] => [p, ...(p.Plans ?? []).flatMap(nodes)];
const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const count = benchmark ? 100_000 : 300;
/** The healthy control only needs current statistics, not the benchmark's size. */
const healthyCount = benchmark ? 1_000 : count;

describe.skipIf(databaseUrl() === null)('member page decoration on unseen statistics', () => {
  let t: TestDatabase;
  let healthy: string;
  let unseen: string;
  beforeAll(async () => {
    t = await freshDatabase();
    await t.superuser.query(
      ['members', 'identities', 'links', 'member_profiles']
        .map((n) => `alter table ${n} set (autovacuum_enabled = false)`)
        .join(';'),
    );
    const seed = async (count: number) => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        await tx.execute(sql`set local statement_timeout = '600s'`);
        const c = await seedConnection(tx, 'slack');
        await tx.execute(sql`with m as (insert into members(id, last_seen)
            select gen_random_uuid(), now() - g * interval '1 minute' from generate_series(1, ${count}) g
            returning id)
          insert into identities(connection_id, source_kind, external_id, member_id)
          select ${c}::uuid, 'slack', m.id::text || '-' || g, m.id from m cross join generate_series(1, 3) g`);
        await tx.execute(
          sql`insert into member_profiles(member_id, attrs) select id, jsonb_build_object('name', id::text) from members`,
        );
        // Each member's first account links to its second: one link each.
        // Grouped rather than self-joined, so seeding is one pass however
        // stale the statistics are.
        await tx.execute(sql`insert into links(a_identity_id, b_identity_id, confidence, method, created_by_type)
          select least(x.a, x.b), greatest(x.a, x.b), 1, 'manual', 'system' from (
            select min(id::text) filter (where external_id like '%-1')::uuid as a,
                   min(id::text) filter (where external_id like '%-2')::uuid as b
            from identities group by member_id
          ) x`);
      });
      return ws;
    };
    healthy = await seed(healthyCount);
    await t.superuser.query(
      'analyze members; analyze identities; analyze links; analyze member_profiles',
    );
    // Ingested since the last ANALYZE: its workspace id is in no statistics.
    unseen = await seed(count);
  }, 1_200_000);
  afterAll(async () => {
    await t?.close();
  });

  const run = (ws: string) =>
    t.db.tenant(ws, async (tx) => {
      if (benchmark) await tx.execute(sql`set local statement_timeout = '60s'`);
      const sent: string[] = [];
      let page: Plan | undefined;
      const proxy = new Proxy(tx, {
        get(target, key, receiver) {
          if (key !== 'execute') return Reflect.get(target, key, receiver);
          return async (q: SQLWrapper) => {
            const text = new PgDialect().sqlToQuery(q.getSQL()).sql;
            sent.push(text);
            if (/picked as materialized/.test(text)) {
              const explained = await target.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
                sql`explain (analyze, buffers, format json) ${q.getSQL()}`,
              );
              page = explained.rows[0]?.['QUERY PLAN'][0]?.Plan;
            }
            return target.execute(q as never);
          };
        },
      }) as TenantTx;
      const result = await listMembers(proxy);
      const settings = (
        await tx.execute<{ nestloop: string }>(
          sql`select current_setting('enable_nestloop') as nestloop`,
        )
      ).rows[0];
      const expected = await tx.execute<{ id: string; links: number }>(sql`
        select m.id, (select count(*)::int from links l join identities i on i.id = l.a_identity_id
                      where i.member_id = m.id and l.removed_at is null) as links
        from members m order by m.last_seen desc nulls last, m.id limit 25`);
      return { result, sent, page, settings, expected: expected.rows };
    });

  for (const label of ['unseen', 'healthy'] as const) {
    it(`decorates a page of the ${label} tenant`, async () => {
      const r = await run(label === 'unseen' ? unseen : healthy);
      const off = r.sent.findIndex((s) => /set_config\('enable_nestloop','off'/.test(s));
      const pageAt = r.sent.findIndex((s) => /picked as materialized/.test(s));
      if (label === 'unseen') {
        // Nested loops off around the page statement only, and restored.
        expect(off, 'recovery before the page').toBeGreaterThanOrEqual(0);
        expect(off).toBeLessThan(pageAt);
        expect(
          r.sent.slice(pageAt).some((s) => /set_config\('enable_nestloop',\$\d+,true\)/.test(s)),
        ).toBe(true);
      } else {
        // A healthy tenant keeps its ordinary plan.
        expect(off).toBe(-1);
      }
      expect(r.settings?.nestloop).toBe('on');
      // Totals stop at the cap (PR 617): the benchmark's unseen tenant is
      // larger than it, so it reads as capped rather than exact.
      const seeded = label === 'unseen' ? count : healthyCount;
      expect(r.result.total).toBe(Math.min(seeded, MEMBER_TOTAL_CAP));
      expect(r.result.totalCapped).toBe(seeded > MEMBER_TOTAL_CAP);
      expect(r.result.members.map((m) => m.memberId)).toEqual(r.expected.map((e) => e.id));
      for (const [i, m] of r.result.members.entries()) {
        expect(m.identityCount).toBe(3);
        expect(m.linkCount).toBe(r.expected[i]?.links);
      }
      expect(r.result.members.every((m) => m.linkCount === 1)).toBe(true);
      const pageSql = r.sent.find((s) => /picked as materialized/.test(s));
      expect(pageSql?.includes('i.workspace_id = pm.workspace_id')).toBe(label === 'unseen');
      // The plan Postgres picks: benchmark only (ADR 0039). The page's
      // decoration and indexed probes must read page-sized sets of rows.
      if (benchmark) {
        if (!r.page) throw new Error('missing page plan');
        writeFileSync(
          join(tmpdir(), `ocmgr-member-page-${label}.json`),
          JSON.stringify(r.page, null, 2),
        );
        const reads = nodes(r.page).filter(
          (n) => n['Relation Name'] === 'identities' || n['Relation Name'] === 'links',
        );
        expect(reads.length).toBeGreaterThan(0);
        if (label === 'unseen')
          for (const n of reads)
            expect(
              (n['Actual Rows'] + (n['Rows Removed by Filter'] ?? 0)) * n['Actual Loops'],
              label,
            ).toBeLessThanOrEqual(100);
        expect(r.page['Shared Hit Blocks'] ?? 0, label).toBeLessThan(200_000);
      }
    }, 600_000);
  }
});
