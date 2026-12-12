import { organisationLegacyToFilter } from '@ocmgr/core';
import { createDb, schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  exportOrganisationPages,
  listOrganisations,
  tagMember,
  tagOrganisation,
  tagOrganisations,
} from '../src/index.js';
import { measurePool } from './measure-pool.js';

describe.skipIf(databaseUrl() === null)('organisation list filters and bulk labels', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('lowers legacy selectors into the same tree for lists and exports and names foreign fields', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const rows = await tx
        .insert(schema.organisations)
        .values([
          {
            key: 'domain:acme.io',
            kind: 'email_domain',
            domain: 'acme.io',
            name: 'Acme',
            memberCount: 3,
            firstSeen: new Date('2026-09-01'),
          },
          {
            key: 'domain:other.io',
            kind: 'email_domain',
            domain: 'other.io',
            name: 'Other',
            memberCount: 1,
          },
          {
            key: 'domain:gmail.com',
            kind: 'email_domain',
            domain: 'gmail.com',
            name: 'Acme Gmail',
            memberCount: 4,
          },
        ])
        .returning();
      for (const row of rows) await tagOrganisation(tx, { organisation: row.id, tag: 'customer' });
      const legacy = { query: 'acme', minMembers: 2, corporateOnly: true, tags: ['customer'] };
      const old = await listOrganisations(tx, legacy);
      const tree = await listOrganisations(tx, { filter: organisationLegacyToFilter(legacy) });
      expect(tree).toEqual(old);
      expect(tree.organisations.map((o) => o.key)).toEqual(['domain:acme.io']);
      for (const op of ['before', 'after'] as const) {
        const page = await listOrganisations(tx, {
          filter: { field: 'organisation.first_seen', op, value: '2026-09-01T00:00:00.0000001Z' },
        });
        expect(page.organisations.map((org) => org.key)).toEqual(
          op === 'before' ? ['domain:acme.io'] : [],
        );
      }
      expect(
        (
          await listOrganisations(tx, {
            filter: {
              field: 'organisation.first_seen',
              op: 'after',
              value: '2026-08-01T00:00:00Z',
            },
          })
        ).total,
      ).toBe(1);
      await expect(
        listOrganisations(tx, {
          filter: { all: [{ field: 'contact.name', op: 'is', value: 'Acme' }] },
        }),
      ).rejects.toThrow('all[0].field: "contact.name"');
    });
    const pages = [];
    for await (const page of exportOrganisationPages((fn) => t.db.tenant(ws, fn), {
      filter: organisationLegacyToFilter({ query: 'acme', corporateOnly: true }),
    }))
      pages.push(...page);
    expect(pages.map((o) => o.key)).toEqual(['domain:acme.io']);
  });
  it('caps before writing, deduplicates targets and audits one action including unchanged targets', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const rows = await tx
        .insert(schema.organisations)
        .values([
          { key: 'domain:a.io', name: 'A', kind: 'email_domain' },
          { key: 'domain:b.io', name: 'B', kind: 'email_domain' },
        ])
        .returning();
      const ids = rows.map((o) => o.id);
      await expect(
        tagOrganisations(tx, { organisations: Array(501).fill(ids[0]), tag: 'bulk' }),
      ).rejects.toThrow('500');
      expect(await tx.select().from(schema.tags)).toHaveLength(0);
      const result = await tagOrganisations(tx, {
        organisations: [...ids, ids[0] as string],
        tag: 'bulk',
      });
      expect(result).toMatchObject({ changed: 2, unchanged: 0, organisationIds: ids });
      expect(
        await tx
          .select()
          .from(schema.auditEvents)
          .where(eq(schema.auditEvents.action, 'organisation.tagged_bulk')),
      ).toHaveLength(1);
      expect(await tagOrganisations(tx, { organisations: ids, tag: 'bulk' })).toMatchObject({
        changed: 0,
        unchanged: 2,
      });
      expect(
        (
          await listOrganisations(tx, {
            filter: { field: 'organisation.key', op: 'any_of', value: [ids[0]] },
          })
        ).organisations.map((o) => o.id),
      ).toEqual([ids[0]]);
    });
  });

  it('prefilters community recounts without evaluating aggregate conditions against staff totals', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const people: Awaited<ReturnType<typeof seedIdentity>>[] = [];
      for (let n = 0; n < 5; n++) people.push(await seedIdentity(tx, connectionId));
      for (const n of [1, 4])
        await tagMember(tx, { memberId: people[n]?.memberId as string, tag: 'team' });
      const orgs = await tx
        .insert(schema.organisations)
        .values([
          {
            key: 'domain:acme.io',
            domain: 'acme.io',
            name: 'Acme',
            kind: 'email_domain',
            memberCount: 2,
          },
          {
            key: 'domain:beta.io',
            domain: 'beta.io',
            name: 'Beta',
            kind: 'email_domain',
            memberCount: 2,
          },
          {
            key: 'domain:staff.io',
            domain: 'staff.io',
            name: 'Staff',
            kind: 'email_domain',
            memberCount: 1,
          },
          {
            key: 'domain:empty.io',
            domain: 'empty.io',
            name: 'Empty',
            kind: 'email_domain',
            memberCount: 0,
          },
        ])
        .returning({ id: schema.organisations.id });
      await tx.insert(schema.organisationMembers).values(
        [0, 0, 1, 1, 2].map((org, n) => ({
          organisationId: orgs[org]?.id as string,
          memberId: people[n]?.memberId as string,
        })),
      );
      await tx.insert(schema.activityEvents).values(
        people.map((person, n) => ({
          connectionId,
          externalId: `read-filter-${n}`,
          identityId: person.id,
          type: 'comment',
          occurredAt: new Date(),
        })),
      );
      const acme = { field: 'organisation.domain', op: 'is', value: 'acme.io' };
      const beta = { field: 'organisation.domain', op: 'is', value: 'beta.io' };
      const two = { field: 'organisation.members', op: 'gte', value: 2 };
      const one = { field: 'organisation.members', op: 'gte', value: 1 };
      const cases = [
        { filter: acme, expected: ['Acme'] },
        { filter: { all: [acme, one] }, expected: ['Acme'] },
        { filter: { all: [acme, two] }, expected: [] },
        { filter: { any: [acme, two] }, expected: ['Acme', 'Beta'] },
        { filter: { not: { all: [acme, two] } }, expected: ['Acme', 'Beta', 'Empty'] },
        {
          filter: { any: [{ all: [acme, one] }, { all: [beta, two] }] },
          expected: ['Acme', 'Beta'],
        },
        { filter: { not: acme }, expected: ['Beta', 'Empty'] },
      ];
      for (const { filter, expected } of cases) {
        for (const sort of ['name', 'impact'] as const) {
          const result = await listOrganisations(tx, { filter, sort, team: false });
          expect(result.total).toBe(expected.length);
          expect(result.organisations.map((org) => org.name).sort()).toEqual(expected);
          const selected = result.organisations.find((org) => org.name === 'Acme');
          if (selected)
            expect(selected).toMatchObject({ members: 1, activity90d: 1, sources: { github: 1 } });
        }
      }
      expect(
        (await listOrganisations(tx, { query: 'Acme', team: false })).organisations,
      ).toHaveLength(1);
      expect((await listOrganisations(tx, { filter: { all: [acme, two] } })).total).toBe(1);
    });
  });

  it('a negation keeps the companies that have nothing there, and a loose instant binds', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      await tx.insert(schema.organisations).values([
        {
          key: 'domain:acme.io',
          kind: 'email_domain',
          domain: 'acme.io',
          name: 'Acme',
          memberCount: 1,
          firstSeen: new Date('2026-09-01T00:00:00Z'),
        },
        // No domain at all, and no first_seen: a GitHub org, and a tagged
        // company nobody is in any more. Neither is Acme, and neither was
        // seen after anything.
        {
          key: 'github:acme',
          kind: 'github_org',
          githubLogin: 'acme',
          name: 'acme',
          memberCount: 1,
        },
        { key: 'domain:kept.io', kind: 'email_domain', domain: 'kept.io', name: 'Kept' },
      ]);
      const names = async (filter: unknown) =>
        (await listOrganisations(tx, { filter, sort: 'name' })).organisations.map((o) => o.name);
      expect(
        await names({ not: { field: 'organisation.domain', op: 'is', value: 'acme.io' } }),
      ).toEqual(['acme', 'Kept']);
      expect(
        await names({
          not: { field: 'organisation.first_seen', op: 'after', value: '2026-08-01T00:00:00Z' },
        }),
      ).toEqual(['acme', 'Kept']);
      // `"2026"` passes the parser's instant test and is not timestamptz input.
      expect(await names({ field: 'organisation.first_seen', op: 'after', value: '2026' })).toEqual(
        ['Acme'],
      );
      // Any finite number passes the parser; bound bare it would take the integer
      // column's type, and `0.5` or `1e10` would fail the statement.
      expect(
        (await names({ field: 'organisation.members', op: 'gte', value: 0.5 })).sort(),
      ).toEqual(['Acme', 'acme']);
      expect(
        (await names({ field: 'organisation.members', op: 'lt', value: 1e10 })).sort(),
      ).toEqual(['Acme', 'Kept', 'acme']);
    });
  });

  it('prefilters a large company while retaining grouped impact scans', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const organisationId = crypto.randomUUID();
      await tx.execute(sql`
        with seeded as (
          insert into members (id) select gen_random_uuid() from generate_series(1, 501)
          returning id
        ) insert into identities (connection_id, source_kind, external_id, member_id)
          select ${connectionId}::uuid, 'github', id::text, id from seeded
      `);
      await tx.insert(schema.organisations).values({
        id: organisationId,
        key: 'domain:large.io',
        domain: 'large.io',
        name: 'Large',
        kind: 'email_domain',
        memberCount: 501,
      });
      await tx.execute(sql`
        insert into organisation_members (organisation_id, member_id)
        select ${organisationId}::uuid, id from members
      `);
    });
    const measured = measurePool(t.pool);
    const db = createDb(measured.pool);
    const result = await db.tenant(ws, (tx) =>
      listOrganisations(tx, {
        query: 'Large',
        sort: 'impact',
        team: false,
      }),
    );
    expect(result).toMatchObject({ total: 1, organisations: [{ name: 'Large', members: 501 }] });
    const page = measured.statements.find((statement) =>
      statement.text.includes('impact_totals as materialized'),
    );
    expect(page).toBeDefined();
    // Narrow the recount even above the small-impact threshold. Impact itself
    // still aggregates broadly instead of switching to per-candidate reads.
    expect(page?.text).toContain('selected_organisations');
    expect(page?.text).not.toContain('impact_candidates');
  });
});
