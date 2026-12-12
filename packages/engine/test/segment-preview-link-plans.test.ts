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
import { previewSegment } from '../src/segment-surface.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const size = benchmark ? 5000 : 200;
const dialect = new PgDialect();
interface Plan {
  Alias?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  'Shared Hit Blocks': number;
  'Shared Read Blocks': number;
  Plans?: Plan[];
}
const nodes = (p: Plan): Plan[] => [p, ...(p.Plans ?? []).flatMap(nodes)];
const work = (p: Plan) =>
  (p['Actual Rows'] +
    (p['Rows Removed by Filter'] ?? 0) +
    (p['Rows Removed by Join Filter'] ?? 0)) *
  p['Actual Loops'];

describe.skipIf(databaseUrl() === null)('segment preview link counts', () => {
  let t: TestDatabase;
  const reports: unknown[] = [];
  beforeAll(async () => {
    t = await freshDatabase();
    await t.superuser.query(
      ['members', 'identities', 'member_profiles', 'links']
        .map((table) => `alter table ${table} set(autovacuum_enabled=false)`)
        .join(';'),
    );
  });
  afterAll(async () => {
    if (benchmark)
      writeFileSync(
        join(tmpdir(), 'ocmgr-segment-preview-link-plans.json'),
        JSON.stringify(reports, null, 2),
      );
    await t?.close();
  });
  async function seed(count: number) {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx);
      await tx.execute(sql`with seeded as(insert into members(id) select gen_random_uuid() from generate_series(1,${count}) returning id)
        insert into identities(connection_id,source_kind,external_id,member_id)
        select ${c}::uuid,'github',id::text||':'||n,id from seeded cross join generate_series(1,3)n`);
      await tx.execute(sql`insert into member_profiles(member_id,attrs)
        select id,jsonb_build_object('name','Member '||id::text,'company','Acme') from members`);
      await tx.execute(sql`with grouped as(select member_id,array_agg(id order by id) ids from identities group by member_id)
        insert into links(a_identity_id,b_identity_id,confidence,method,created_by_type,removed_at,removed_by_type)
        select ids[1],ids[n],1,'manual','system',case when n=3 then now() else null end,
          case when n=3 then 'system'::actor_type else null end from grouped cross join generate_series(2,3)n`);
    });
    return ws;
  }
  it.each([
    ['healthy', []],
    ['accounts and links stale', ['identities', 'links']],
    ['all stale', ['members', 'member_profiles', 'identities', 'links']],
    ['links stale', ['links']],
    ['accounts stale', ['identities']],
    ['profiles stale', ['member_profiles']],
  ] as const)(
    'bounds selected link work with %s statistics',
    async (label, stale) => {
      await t.superuser.query('analyze');
      const ws = await seed(size);
      const current = ['members', 'member_profiles', 'identities', 'links'].filter(
        (table) => !(stale as readonly string[]).includes(table),
      );
      await t.superuser.query(current.map((table) => `analyze ${table}`).join(';'));
      await t.db.tenant(ws, async (tx) => {
        if (benchmark) await tx.execute(sql`set local statement_timeout='10s'`);
        let selected: SQLWrapper | undefined;
        const proxy = new Proxy(tx, {
          get(target, key, receiver) {
            if (key !== 'execute') return Reflect.get(target, key, receiver);
            return (query: string | SQLWrapper) => {
              if (
                typeof query !== 'string' &&
                dialect.sqlToQuery(query.getSQL()).sql.includes('as link_count')
              )
                selected = query;
              return target.execute(query);
            };
          },
        }) as TenantTx;
        const result = await previewSegment(proxy, {
          filter: { field: 'contact.company', op: 'is', value: 'Acme' },
        });
        expect(result.count).toBe(size);
        expect(result.sample).toHaveLength(10);
        expect(
          result.sample.every((member) => member.linkCount === 1 && member.identityCount === 3),
        ).toBe(true);
        if (!selected) throw Error('Missing sample query');
        expect(
          dialect.sqlToQuery(selected.getSQL()).sql.includes('l.workspace_id = li.workspace_id'),
        ).toBe(
          (stale as readonly string[]).some((table) => table === 'identities' || table === 'links'),
        );
        if (benchmark) {
          const plan = (
            await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
              sql`explain(analyze,buffers,format json) ${selected.getSQL()}`,
            )
          ).rows[0]?.['QUERY PLAN'][0];
          if (!plan) throw Error('Missing plan');
          reports.push({ label, plan });
          const probes = nodes(plan.Plan).filter((p) => p.Alias === 'l' || p.Alias === 'li');
          expect(probes.length).toBeGreaterThan(0);
          expect(probes.reduce((n, p) => n + work(p), 0)).toBeLessThan(1000);
          expect(nodes(plan.Plan).reduce((n, p) => n + work(p), 0)).toBeLessThan(size * 100);
          expect(plan.Plan['Shared Hit Blocks'] + plan.Plan['Shared Read Blocks']).toBeLessThan(
            size * 40,
          );
        }
      });
    },
    120000,
  );
  it.each([0, 1])('keeps a %i-member preview correct', async (count) => {
    await t.superuser.query('analyze');
    const ws = await seed(count);
    const result = await t.db.tenant(ws, (tx) =>
      previewSegment(tx, { filter: { field: 'contact.company', op: 'is', value: 'Acme' } }),
    );
    expect(result.count).toBe(count);
    expect(result.sample).toHaveLength(count);
    if (count) expect(result.sample[0]?.linkCount).toBe(1);
  });
});
