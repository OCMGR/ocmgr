/** Set DATABASE_PERFORMANCE_BENCHMARK=1 to compare 500 spread targets among
 * 50,000 profiles. Results: $TMPDIR/ocmgr-sink-profile-performance.json. */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schema, type TenantTx } from '@ocmgr/db';
import { type SQLWrapper, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { sweepSinkEvents } from '../src/sinks/selection.js';

interface Plan {
  'Relation Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  Plans?: Plan[];
}
const walk = (node: Plan): Plan[] => [node, ...(node.Plans ?? []).flatMap(walk)];
async function seed(t: TestDatabase, size: number) {
  const ws = await seedWorkspace(t.system);
  await t.db.tenant(ws, async (tx) => {
    const connectionId = await seedConnection(tx);
    await tx.execute(
      sql`insert into members(id)select gen_random_uuid()from generate_series(1,${size})`,
    );
    await tx.execute(
      sql`insert into member_profiles(member_id,attrs)select id,jsonb_build_object('name','Selected')from members`,
    );
    await tx.insert(schema.sinks).values({
      name: 'profile',
      kind: 'crm',
      mapping: 'hubspot',
      connectionId,
      enabled: true,
      topics: ['member.updated'],
      createdAt: new Date('2020-01-01'),
      filter: { filter: { field: 'contact.name', op: 'contains', value: 'Selected' } },
    });
    // Spread event targets across the whole workspace. Its first 500 UUIDs would
    // conceal a nested-loop profile scan that stops when it finds each target.
    await tx.execute(sql`insert into outbound_events(topic,payload)
      select 'member.updated',jsonb_build_object('member_id',id)
      from(select id,row_number()over(order by id)as n from members)m
      where n % ${size / 500}=0`);
  });
  return ws;
}
async function matrix(size: number, benchmark: boolean) {
  const t = await freshDatabase();
  const results: unknown[] = [];
  try {
    await t.superuser.query(
      'alter table members set(autovacuum_enabled=false);alter table member_profiles set(autovacuum_enabled=false);alter table outbound_events set(autovacuum_enabled=false)',
    );
    const current = await seed(t, size);
    await t.superuser.query(
      'analyze members;analyze member_profiles;analyze outbound_events;analyze sinks',
    );
    for (const statistics of ['current', 'unseen'] as const) {
      const ws = statistics === 'current' ? current : await seed(t, size);
      await t.db.tenant(ws, async (tx) => {
        const expected = (
          await tx.execute<{ id: string }>(
            sql`select payload->>'member_id'as id from outbound_events order by payload->>'member_id'`,
          )
        ).rows.map((r) => r.id);
        for (const variant of benchmark ? (['before', 'after'] as const) : (['after'] as const))
          for (let sample = 0; sample < (benchmark ? 3 : 1); sample++) {
            const rollback = new Error('rollback sample');
            let pageQuery: SQLWrapper | undefined;
            const start = performance.now();
            await expect(
              tx.transaction(async (inner) => {
                const tenant = Object.assign(inner, { workspaceId: ws }) as TenantTx;
                const measured = new Proxy(tenant, {
                  get(target, property, receiver) {
                    if (property === 'execute')
                      return (query: string | SQLWrapper) => {
                        if (typeof query !== 'string') {
                          const compiled = new PgDialect().sqlToQuery(query.getSQL());
                          if (
                            compiled.sql.includes('select m.id from') &&
                            compiled.sql.includes('member_profiles')
                          ) {
                            if (variant === 'before') {
                              const original = compiled.sql.replace(
                                /left join lateral \(\s*select p\.\* from member_profiles p\s*where p\.workspace_id = m\.workspace_id and p\.member_id = m\.id offset 0\s*\) p on true/,
                                'left join member_profiles p on p.member_id=m.id',
                              );
                              query = sql.join(
                                original
                                  .split(/(\$\d+)/)
                                  .map((part) =>
                                    /^\$\d+$/.test(part)
                                      ? sql`${compiled.params[Number(part.slice(1)) - 1]}`
                                      : sql.raw(part),
                                  ),
                                sql``,
                              );
                            }
                            pageQuery = query;
                          }
                        }
                        return target.execute(query);
                      };
                    return Reflect.get(target, property, receiver);
                  },
                });
                const rows = await sweepSinkEvents(measured);
                expect(rows.map((r) => r.memberId).sort()).toEqual(expected);
                expect(await sweepSinkEvents(measured)).toEqual([]);
                throw rollback;
              }),
            ).rejects.toBe(rollback);
            const ms = performance.now() - start;
            if (!pageQuery) throw new Error('missing selection query');
            if (benchmark) {
              const explained = await tx.execute<{
                'QUERY PLAN': { Plan: Plan; 'Execution Time': number }[];
              }>(sql`explain(analyze,buffers,format json)${pageQuery.getSQL()}`);
              const plan = explained.rows[0]?.['QUERY PLAN'][0];
              if (!plan) throw new Error('missing plan');
              if (variant === 'after') {
                const profiles = walk(plan.Plan).filter(
                  (n) => n['Relation Name'] === 'member_profiles',
                );
                expect(profiles.length).toBeGreaterThan(0);
                expect(
                  profiles.reduce(
                    (n, p) => n + (p['Actual Rows'] ?? 0) * (p['Actual Loops'] ?? 0),
                    0,
                  ),
                ).toBeLessThanOrEqual(500);
              }
              results.push({ statistics, variant, sample, ms, plan });
            }
          }
      });
    }
    if (benchmark)
      writeFileSync(
        join(tmpdir(), 'ocmgr-sink-profile-performance.json'),
        JSON.stringify(results, null, 2),
      );
  } finally {
    await t.close();
  }
}
describe.skipIf(databaseUrl() === null)('bounded sink profile selection', () => {
  it('reads at most 500 profile rows for 500 spread targets with current and unseen tenant statistics', async () =>
    await matrix(5000, false));
  it.skipIf(process.env.DATABASE_PERFORMANCE_BENCHMARK !== '1')(
    'records 50k profile before/after work and timing',
    async () => await matrix(50000, true),
  );
  it('preserves OR filters for members without profiles', async () => {
    const t = await freshDatabase();
    try {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const connectionId = await seedConnection(tx);
        const people = await tx
          .insert(schema.members)
          .values([{}, {}, {}])
          .returning({ id: schema.members.id });
        const [named, missing, rejected] = people;
        if (!named || !missing || !rejected) throw new Error('missing members');
        await tx.insert(schema.memberProfiles).values([
          { memberId: named.id, attrs: { name: 'Selected' } },
          { memberId: rejected.id, attrs: { name: 'Other' } },
        ]);
        const [tag] = await tx.insert(schema.tags).values({ name: 'Champion' }).returning();
        if (!tag) throw new Error('missing tag');
        await tx.insert(schema.memberTags).values({ memberId: missing.id, tagId: tag.id });
        await tx.insert(schema.sinks).values({
          name: 'nullable',
          kind: 'crm',
          mapping: 'hubspot',
          connectionId,
          enabled: true,
          topics: ['member.updated'],
          createdAt: new Date('2020-01-01'),
          filter: {
            filter: {
              any: [
                { field: 'contact.name', op: 'contains', value: 'Selected' },
                { field: 'contact.tags', op: 'any_of', value: ['Champion'] },
              ],
            },
          },
        });
        await tx.insert(schema.outboundEvents).values(
          people.map((p, n) => ({
            topic: 'member.updated',
            payload: { member_id: p.id.toUpperCase() },
            createdAt: new Date(Date.UTC(2026, 0, 1, n)),
          })),
        );
        const rows = await sweepSinkEvents(tx);
        expect(rows.map((r) => r.memberId?.toLowerCase())).toEqual([named.id, missing.id]);
      });
    } finally {
      await t.close();
    }
  });
});
