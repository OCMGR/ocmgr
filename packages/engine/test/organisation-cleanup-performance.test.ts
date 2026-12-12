import { schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { rebuildOrganisations } from '../src/organisations.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';

describe.skipIf(databaseUrl() === null)('incremental organisation cleanup', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('does not scan unrelated companies when refreshing an unaffiliated member', async () => {
    const ws = await seedWorkspace(t.system);
    const member = await t.db.tenant(ws, async (tx) => {
      const [person, holder] = await tx.insert(schema.members).values([{}, {}]).returning();
      if (!person || !holder) throw new Error('seed failed');
      await tx.execute(sql`insert into organisations (key, kind, name, domain)
        select 'domain:company-' || n || '.test', 'email_domain', 'Company ' || n, 'company-' || n || '.test'
        from generate_series(1,30000) n`);
      await tx.execute(sql`insert into organisation_members(organisation_id,member_id)
        select id, ${holder.id}::uuid from organisations`);
      return person.id;
    });
    await t.superuser.query('analyze organisations; analyze organisation_members');
    await t.db.tenant(ws, async (tx) => {
      const calls = vi.spyOn(tx, 'execute');
      await rebuildOrganisations(tx, [member], { historical: true, evaluateSegments: false });
      const dialect = new PgDialect();
      const deletion = calls.mock.calls
        .map(([q]) => (typeof q === 'string' ? sql.raw(q) : q.getSQL()))
        .find((q) => /delete from "organisations" o/.test(dialect.sqlToQuery(q).sql));
      calls.mockRestore();
      if (!deletion) throw new Error('cleanup statement missing');
      // The unaffiliated cleanup and this replay both delete no rows.
      if (benchmark) {
        const plan = await tx.execute(sql`explain (analyze, buffers, format json) ${deletion}`);
        const document = plan.rows[0]?.['QUERY PLAN'] as { Plan: Record<string, unknown> }[];
        const visits = (node: Record<string, unknown>): number =>
          Number(node['Actual Rows'] ?? 0) * Number(node['Actual Loops'] ?? 0) +
          ((node.Plans ?? []) as Record<string, unknown>[]).reduce(
            (n, child) => n + visits(child),
            0,
          );
        expect(visits(document[0]?.Plan ?? {})).toBeLessThan(10);
      }
      const [count] = (
        await tx.execute<{ n: number }>(sql`select count(*)::int n from organisations`)
      ).rows;
      expect(count?.n).toBe(30000);
    });
  });
  it('dissolves the departed company immediately and leaves unrelated cleanup to a full rebuild', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const [member] = await tx.insert(schema.members).values({}).returning();
      if (!member) throw new Error('seed failed');
      const companies = await tx
        .insert(schema.organisations)
        .values([
          { key: 'domain:departed.test', kind: 'email_domain', name: 'Departed' },
          { key: 'domain:unrelated.test', kind: 'email_domain', name: 'Unrelated' },
        ])
        .returning();
      const departed = companies.find((o) => o.name === 'Departed');
      if (!departed) throw new Error('seed failed');
      await tx
        .insert(schema.organisationMembers)
        .values({ organisationId: departed.id, memberId: member.id });
      expect((await rebuildOrganisations(tx, [member.id])).removed).toBe(1);
      const remaining = await tx.select().from(schema.organisations);
      expect(remaining.map((o) => o.name)).toEqual(['Unrelated']);
      const events = await tx.select().from(schema.outboundEvents);
      expect(
        events
          .filter((e) => e.topic === 'organisation.dissolved')
          .map((e) => e.payload.organisation_id),
      ).toEqual([departed.id]);
      expect((await rebuildOrganisations(tx)).removed).toBe(1);
      expect(await tx.select().from(schema.organisations)).toHaveLength(0);
    });
  });
});
