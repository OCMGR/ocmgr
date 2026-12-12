import { IMPACT_WEIGHTS } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { notErasedActivitySetSql, notErasedIdentitySql } from '../src/erasedGuard.js';
import { memberImpact } from '../src/impact.js';
import { listMembers, listOrganisations, tagMember } from '../src/index.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
type Plan = { 'Subplan Name'?: string; 'Actual Loops'?: number; Plans?: Plan[] };
const walk = (node: Plan): Plan[] => [node, ...(node.Plans ?? []).flatMap(walk)];

describe.skipIf(databaseUrl() === null)('impact is ordering only', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('keeps set-based impact erasure equivalent for owners, twins and partial audits', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const owner = await seedIdentity(tx, connection);
      const twin = await seedIdentity(tx, connection);
      const live = await seedIdentity(tx, connection);
      for (const subjects of [
        { memberId: owner.memberId },
        { twinIdentityIds: [null, twin.id, 'not-an-id'] },
        { twinIdentityIds: null },
        { twinIdentityIds: { ignored: live.id } },
        {},
      ])
        await tx.insert(schema.auditEvents).values({
          actorType: 'system',
          action: 'member.redacted',
          subjects,
        });
      const read = (predicate: ReturnType<typeof notErasedIdentitySql>) =>
        tx.execute<{ id: string }>(
          sql`select i.id from identities i where ${predicate} order by i.id`,
        );
      const original = await read(notErasedIdentitySql(sql`i.id`));
      const grouped = await read(notErasedActivitySetSql(sql`i.member_id`, sql`i.id`));
      expect(grouped.rows).toEqual(original.rows);
      expect(grouped.rows).toEqual([{ id: live.id }]);
    });
  });
  it('excludes an erased twin on a live holder from both impact sorts', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const holder = await seedIdentity(tx, connection);
      const twin = await seedIdentity(tx, connection);
      const contributor = await seedIdentity(tx, connection);
      await tx.execute(sql`update identities set member_id = ${holder.memberId}::uuid
        where id = ${twin.id}::uuid`);
      await tx.insert(schema.auditEvents).values({
        actorType: 'system',
        action: 'member.redacted',
        subjects: { memberId: twin.memberId, twinIdentityIds: [twin.id] },
      });
      for (const [person, type] of [
        [twin, 'pull_request_merged'],
        [contributor, 'comment'],
      ] as const)
        await tx.insert(schema.activityEvents).values({
          connectionId: connection,
          identityId: person.id,
          externalId: person.id,
          type,
          occurredAt: new Date(Date.now() - 1000),
        });
      for (const person of [holder, contributor]) {
        const [org] = await tx
          .insert(schema.organisations)
          .values({ key: person.id, name: person.id, kind: 'github_org', memberCount: 1 })
          .returning();
        await tx
          .insert(schema.organisationMembers)
          .values({ organisationId: org?.id ?? '', memberId: person.memberId });
      }
      expect((await listMembers(tx, { sort: 'impact', limit: 1 })).members[0]?.memberId).toBe(
        contributor.memberId,
      );
      expect(
        (await listOrganisations(tx, { sort: 'impact', limit: 1 })).organisations[0]?.name,
      ).toBe(contributor.id);
    });
  });

  it('weights metadata in ninety days, pages without exposing a number, and excludes staff from organisation impact', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const people = [];
      const types = ['reaction', 'comment', 'pr', 'pull_request_merged'];
      for (const type of types) {
        const person = await seedIdentity(tx, connection);
        people.push(person);
        await tx.insert(schema.activityEvents).values({
          connectionId: connection,
          identityId: person.id,
          externalId: type,
          type,
          occurredAt: new Date(Date.now() - 1000),
        });
        const [org] = await tx
          .insert(schema.organisations)
          .values({
            key: `github:${type}`,
            name: type,
            kind: 'github_org',
            githubLogin: type,
            memberCount: 1,
          })
          .returning();
        await tx
          .insert(schema.organisationMembers)
          .values({ organisationId: org?.id ?? '', memberId: person.memberId });
      }
      expect(IMPACT_WEIGHTS.comment).toBeGreaterThan(IMPACT_WEIGHTS.reaction ?? 0);
      const expected = [...people].reverse().map((p) => p.memberId);
      const seen = [];
      let cursor: string | undefined;
      do {
        const page = await listMembers(tx, {
          sort: 'impact',
          limit: 1,
          ...(cursor ? { cursor } : {}),
          include: ['activity'],
        });
        seen.push(...page.members.map((p) => p.memberId));
        expect(Object.keys(page.members[0] ?? {})).not.toContain('impact');
        cursor = page.nextCursor;
        if (cursor)
          expect(
            JSON.parse(
              Buffer.from(
                JSON.parse(Buffer.from(cursor, 'base64url').toString()).p,
                'base64url',
              ).toString(),
            ),
          ).toEqual({
            k: 'member_impact',
            id: page.members[0]?.memberId,
          });
      } while (cursor);
      expect(seen).toEqual(expected);
      // Inspect the actual page query: the contribution aggregate runs once,
      // including when a cursor requires comparing the anchor.
      const execute = vi.spyOn(tx, 'execute');
      const first = await listMembers(tx, { sort: 'impact', limit: 1 });
      await listMembers(tx, { sort: 'impact', limit: 1, cursor: first.nextCursor as string });
      const queries = execute.mock.calls.map(([query]) => query);
      execute.mockRestore();
      const query = queries.find(
        (q) =>
          typeof q !== 'string' &&
          new PgDialect().sqlToQuery(q.getSQL()).sql.includes('impact_totals as materialized'),
      );
      if (!query || typeof query === 'string') throw new Error('missing impact page query');
      if (benchmark) {
        const plan = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
          sql`explain (analyze, format json) ${query}`,
        );
        const nodes = walk(plan.rows[0]?.['QUERY PLAN'][0]?.Plan as Plan);
        expect(
          nodes
            .filter((n) => n['Subplan Name'] === 'CTE impact_totals')
            .map((n) => n['Actual Loops']),
        ).toEqual([1]);
      }
      // A cursor's member can leave the filter between pages; keep its anchor.
      const anchored = await listMembers(tx, { sort: 'impact', limit: 1, team: false });
      await tagMember(tx, { memberId: expected[0] as string, tag: 'team' });
      const next = await listMembers(tx, {
        sort: 'impact',
        limit: 10,
        team: false,
        cursor: anchored.nextCursor as string,
      });
      expect(next.members.map((m) => m.memberId)).toEqual(expected.slice(1));
      expect(
        (await listOrganisations(tx, { sort: 'impact' })).organisations.map((o) => o.name),
      ).toEqual([...types].reverse());
      for (const team of [undefined, false]) {
        const filtered: string[] = [];
        let after: string | undefined;
        do {
          const page = await listOrganisations(tx, {
            sort: 'impact',
            query: 'r',
            limit: 1,
            ...(team === undefined ? {} : { team }),
            ...(after ? { cursor: after } : {}),
          });
          expect(page.total).toBe(team === false ? 2 : 3);
          filtered.push(...page.organisations.map((o) => o.name));
          after = page.nextCursor;
        } while (after);
        expect(filtered).toEqual(
          team === false ? ['pr', 'reaction'] : ['pull_request_merged', 'pr', 'reaction'],
        );
      }
      const orgExecute = vi.spyOn(tx, 'execute');
      const ordered = await listOrganisations(tx, { sort: 'impact', limit: 2 });
      const orgQueries = orgExecute.mock.calls.map(([query]) => query);
      orgExecute.mockRestore();
      const orgQuery = orgQueries.find(
        (q) =>
          typeof q !== 'string' &&
          new PgDialect().sqlToQuery(q.getSQL()).sql.includes('impact_totals as materialized'),
      );
      if (!orgQuery || typeof orgQuery === 'string')
        throw new Error('missing organisation impact query');
      if (benchmark) {
        const orgPlan = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
          sql`explain (analyze, format json) ${orgQuery}`,
        );
        expect(
          walk(orgPlan.rows[0]?.['QUERY PLAN'][0]?.Plan as Plan)
            .filter((n) => n['Subplan Name'] === 'CTE impact_totals')
            .map((n) => n['Actual Loops']),
        ).toEqual([1]);
      }
      expect(ordered.nextCursor).toBeDefined();
      const rest = await listOrganisations(tx, {
        sort: 'impact',
        limit: 2,
        cursor: ordered.nextCursor as string,
      });
      expect([...ordered.organisations, ...rest.organisations].map((o) => o.name)).toEqual(
        [...types].reverse(),
      );
      expect(JSON.stringify(ordered.organisations)).not.toContain('impact');
      await tagMember(tx, { memberId: people[3]?.memberId ?? '', tag: 'team' });
      expect(
        (await listOrganisations(tx, { sort: 'impact', team: false })).organisations.map(
          (o) => o.name,
        ),
      ).toEqual(types.slice(0, 3).reverse());
      await tx.insert(schema.activityEvents).values({
        connectionId: connection,
        identityId: people[0]?.id ?? '',
        externalId: 'old-merge',
        type: 'pull_request_merged',
        occurredAt: new Date(Date.now() - 91 * 86400000),
      });
      expect((await listMembers(tx, { sort: 'impact' })).members.map((p) => p.memberId)).toEqual(
        expected,
      );
    });
  });

  it('weighs a Discourse or Flarum reply as a reply, and a Circle post as a post', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const seed = async (sourceKind: 'discourse' | 'circle' | 'github', types: string[]) => {
        const [member] = await tx.insert(schema.members).values({}).returning();
        const [person] = await tx
          .insert(schema.identities)
          .values({
            connectionId: connection,
            sourceKind,
            externalId: `${sourceKind}:${types.length}`,
            memberId: member?.id ?? '',
          })
          .returning();
        if (!person) throw new Error('no identity row');
        for (const [n, type] of types.entries())
          await tx.insert(schema.activityEvents).values({
            connectionId: connection,
            identityId: person.id,
            externalId: `${person.id}:${n}`,
            type,
            occurredAt: new Date(Date.now() - 1000),
          });
        return person.memberId;
      };
      // Two Discourse replies are 2, not 6: below a PR and a comment (4) and
      // below one Circle post (3), which is a thread root.
      const replier = await seed('discourse', ['post_created', 'post_created']);
      const contributor = await seed('github', ['pr', 'comment']);
      const poster = await seed('circle', ['post_created']);
      const page = await listMembers(tx, { sort: 'impact', limit: 10 });
      expect(page.members.map((m) => m.memberId)).toEqual([contributor, poster, replier]);
    });
  });

  it('pages in exactly the order the per-member expression gave, ties included', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const types = [
        'comment',
        'pr',
        'reaction',
        'pull_request_merged',
        'commit',
        'rsvp',
        'mystery',
      ];
      const people = [];
      for (let p = 0; p < 30; p++) {
        const person = await seedIdentity(tx, connection);
        people.push(person);
        // Deterministic mixes: several members tie, some only have old or
        // unweighted events, and one has nothing at all.
        for (let e = 0; e < p % 6; e++)
          await tx.insert(schema.activityEvents).values({
            connectionId: connection,
            identityId: person.id,
            externalId: `${p}-${e}`,
            type: types[(p + e) % types.length] as string,
            occurredAt: new Date(Date.now() - (e === 3 ? 120 : e + 1) * 86400000),
          });
      }
      const before = (
        await tx.execute<{ id: string }>(
          sql`select m.id from members m order by ${memberImpact(sql`m.id`)} desc, m.id`,
        )
      ).rows.map((r) => r.id);
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await listMembers(tx, {
          sort: 'impact',
          limit: 7,
          ...(cursor ? { cursor } : {}),
        });
        seen.push(...page.members.map((m) => m.memberId));
        cursor = page.nextCursor;
      } while (cursor);
      expect(seen).toHaveLength(people.length);
      expect(seen).toEqual(before);
    });
  });
});
