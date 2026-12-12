/** Individual deliveries and bounded sweep groups must not recount unrelated companies. */
import { writeFileSync } from 'node:fs';
import { schema, type TenantTx } from '@ocmgr/db';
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
import { organisationSinkSelects } from '../src/sinks/configuration.js';
import { sweepSinkEvents } from '../src/sinks/selection.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';

interface Plan {
  'Relation Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  Plans?: Plan[];
}
const nodes = (p: Plan): Plan[] => [p, ...(p.Plans ?? []).flatMap(nodes)];
const organisations = 10_000;
const filter = { filter: { field: 'organisation.members', op: 'gte', value: 1 } };

describe.skipIf(databaseUrl() === null)('organisation sink candidate plans', () => {
  let t: TestDatabase;
  let ws: string;
  let ids: string[];
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      await tx.execute(sql`insert into organisations(id, kind, key, name, member_count)
        select md5('org' || g)::uuid, 'email_domain', 'domain:company' || g || '.test', 'Company ' || g, 10
        from generate_series(1, ${organisations}) g`);
      await tx.execute(
        sql`insert into members(id) select md5('person' || g)::uuid from generate_series(1, ${organisations * 10}) g`,
      );
      await tx.execute(sql`insert into organisation_members(organisation_id, member_id)
        select md5('org' || ((g-1)/10+1))::uuid, md5('person' || g)::uuid from generate_series(1, ${organisations * 10}) g`);
      const [tag] = await tx.insert(schema.tags).values({ name: 'team' }).returning();
      if (!tag) throw new Error('missing tag');
      await tx.execute(sql`insert into member_tags(member_id, tag_id)
        select md5('person' || (g*10))::uuid, ${tag.id}::uuid from generate_series(1, ${organisations}) g`);
      ids = (
        await tx.execute<{ id: string }>(sql`select id from organisations order by id limit 3`)
      ).rows.map((r) => r.id);
      await tx.insert(schema.sinks).values({
        name: 'Companies',
        filter,
        mapping: 'hubspot-companies',
        kind: 'crm',
        subject: 'organisation',
        connectionId,
        enabled: true,
        topics: ['organisation.updated'],
        createdAt: new Date('2020-01-01'),
      });
      await tx
        .insert(schema.outboundEvents)
        .values(
          ids.map((id) => ({ topic: 'organisation.updated', payload: { organisation_id: id } })),
        );
    });
    await t.superuser.query('analyze');
  });
  afterAll(async () => {
    await t?.close();
  });

  for (const caller of ['delivery', 'sweep'] as const)
    it(`${caller} reads only the candidate memberships`, async () => {
      await t.db.tenant(ws, async (tx) => {
        let selected: SQLWrapper | undefined;
        const measured = new Proxy(tx, {
          get(target, property, receiver) {
            if (property === 'execute')
              return (query: string | SQLWrapper) => {
                if (typeof query !== 'string') {
                  const compiled = new PgDialect().sqlToQuery(query.getSQL()).sql;
                  if (compiled.includes('with staffed as materialized')) selected = query;
                }
                return target.execute(query);
              };
            return Reflect.get(target, property, receiver);
          },
        }) as TenantTx;
        if (caller === 'delivery')
          expect(await organisationSinkSelects(measured, filter, ids[0] as string)).toBe(true);
        else
          expect((await sweepSinkEvents(measured)).map((r) => r.organisationId).sort()).toEqual(
            [...ids].sort(),
          );
        if (!selected) throw new Error('selection was not measured');
        if (benchmark) {
          const explained = await tx.execute<{
            'QUERY PLAN': { Plan: Plan; 'Execution Time': number }[];
          }>(sql`explain(analyze,buffers,format json) ${selected.getSQL()}`);
          const plan = explained.rows[0]?.['QUERY PLAN'][0];
          if (!plan) throw new Error('missing plan');
          writeFileSync(
            `/tmp/pr73-organisation-${caller}-plan.json`,
            JSON.stringify(plan, null, 2),
          );
          const scans = nodes(plan.Plan).filter(
            (p) => p['Relation Name'] === 'organisation_members',
          );
          expect(scans.length).toBeGreaterThan(0);
          const candidates = caller === 'delivery' ? 1 : ids.length;
          for (const scan of scans) {
            const read =
              ((scan['Actual Rows'] ?? 0) + (scan['Rows Removed by Filter'] ?? 0)) *
              (scan['Actual Loops'] ?? 0);
            expect(read, JSON.stringify(scan)).toBeLessThanOrEqual(candidates * 10);
          }
        }
      });
    });
});
