/**
 * The filter vocabulary, and the places that compile it.
 *
 * Three properties prevent silent wrong answers:
 *
 * 1. **A company name is a name, not a pattern.** `company` reaches an `ilike`,
 *    so `%` and `_` must be escaped to avoid matching other companies.
 * 2. **A segment means one thing.** `segmentStatus` evaluates a saved filter
 *    with `searchMemberIds` and `/api/v2` evaluates it as SQL; both go through
 *    `segmentDefinitionFilters`, so a key added to `SegmentDefinition` cannot
 *    be honoured by one and ignored by the other.
 * 3. **A count means one thing.** `memberActivityCounts` answers exactly the
 *    columns `/api/v2` renders — no field that only one of the two ways of
 *    gathering them can fill in.
 */
import type { ObservationField } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import {
  ACTIVITY_WINDOWS,
  configurePresence,
  createSegment,
  createTag,
  ingest,
  listActivity,
  listMembers,
  listOrganisations,
  listSegments,
  listTags,
  memberActivityCounts,
  pushPresence,
  rebuildKeys,
  recomputeProfiles,
  type SegmentDefinition,
  searchMemberIds,
  segmentDefinitionFilters,
  segmentMemberCounts,
  segmentPredicate,
  segmentStatus,
} from '../src/index.js';

const T0 = '2026-09-01T00:00:00.000Z';

/**
 * The companies, and why each one is here.
 *
 * `a_b` and `axb` test the underscore: without escaping, it matches any
 * character and returns both. `100% Cotton` and `100 Cotton` test the percent.
 * `back\slash` tests the escape character itself — escaping `%` and `_` but
 * forgetting `\` would turn it into `backslash`, which matches nothing.
 */
const COMPANIES = ['a_b', 'axb', '100% Cotton', '100 Cotton', 'back\\slash'] as const;

describe.skipIf(databaseUrl() === null)('member filters', () => {
  let t: TestDatabase;
  let ws: string;
  /** Company name → the member who works there. */
  const byCompany = new Map<string, string>();

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'github');
      const runId = await seedIngestRun(tx, connectionId);
      const fragment = (externalId: string, field: ObservationField, value: string) => ({
        source: 'github' as const,
        connectionId,
        externalId,
        field,
        value,
        verified: false,
        observedAt: T0,
        ingestRunId: runId,
      });
      const result = await ingest(tx, {
        connectionId,
        ingestRunId: runId,
        fragments: COMPANIES.flatMap((company, n) => [
          fragment(`p${n}`, 'name', `Person ${n}`),
          fragment(`p${n}`, 'company', company),
        ]),
        activities: [],
      });
      await rebuildKeys(tx, result.touchedIdentityIds);
      const rows = await tx
        .select({ memberId: schema.identities.memberId, externalId: schema.identities.externalId })
        .from(schema.identities);
      for (const [n, company] of COMPANIES.entries()) {
        const row = rows.find((r) => r.externalId === `p${n}`);
        if (row === undefined) throw new Error(`no identity p${n}`);
        byCompany.set(company, row.memberId);
      }
      await recomputeProfiles(tx, [...byCompany.values()]);
    });
  });

  afterAll(async () => {
    await t?.close();
  });

  const searchCompany = (company: string) =>
    t.db.tenant(ws, (tx) => searchMemberIds(tx, { company }));

  describe('a company name is matched as a name', () => {
    it.each(COMPANIES)('%s matches only itself', async (company) => {
      const ids = await searchCompany(company);
      expect(ids).toEqual([byCompany.get(company)]);
    });

    it('a wildcard a caller typed is a character they typed', async () => {
      // `a%b` is not a company anybody works at. Without escaping, it would
      // match every company whose name starts a and ends b.
      expect(await searchCompany('a%b')).toEqual([]);
      // And a bare metacharacter selects the company that has one in its name
      // rather than the whole community.
      expect(await searchCompany('%')).toEqual([byCompany.get('100% Cotton')]);
      expect(await searchCompany('_')).toEqual([byCompany.get('a_b')]);
    });

    it('still matches a substring, which is what the filter is documented as', async () => {
      expect(await searchCompany('Cotton')).toHaveLength(2);
      expect(await searchCompany('otto')).toHaveLength(2);
    });
  });

  /**
   * The same escape, at the other `ilike`s a caller's string reaches.
   *
   * A tag list, a segment list and an organisation search use `ilike` with no
   * tsvector beside it, so each is a decisive case. The member query has
   * `plainto_tsquery` in an `or` with it, and a bare metacharacter isolates the
   * LIKE half — `plainto_tsquery('simple', '%')` is the empty query and
   * matches nobody, so anybody this returns came back through the pattern.
   */
  describe('a search term is a term, not a pattern', () => {
    it('a bare wildcard in a member query selects nobody, not everybody', async () => {
      // Without escaping, this would match every member on every surface that
      // compiles `memberFilters` — search, export, the `/api/v2` page, and any
      // saved segment whose definition carries a `query`.
      expect(await t.db.tenant(ws, (tx) => searchMemberIds(tx, { query: '%' }))).toEqual([]);
      expect(await t.db.tenant(ws, (tx) => searchMemberIds(tx, { query: '_' }))).toEqual([]);
      expect(await t.db.tenant(ws, (tx) => searchMemberIds(tx, { query: 'Person' }))).toHaveLength(
        COMPANIES.length,
      );
    });

    it('a tag name with a metacharacter matches only that tag', async () => {
      await t.db.tenant(ws, async (tx) => {
        for (const name of ['a_b', 'axb', '100%', '1000']) {
          await createTag(tx, { name, actor: userActor });
        }
      });
      const named = async (query: string) =>
        (await t.db.tenant(ws, (tx) => listTags(tx, { query }))).tags.map((tag) => tag.name);
      expect(await named('a_b')).toEqual(['a_b']);
      expect(await named('100%')).toEqual(['100%']);
      // `_` on its own is a character somebody typed, not "any character".
      expect(await named('_')).toEqual(['a_b']);
    });

    it('a segment name with a metacharacter matches only that segment', async () => {
      await t.db.tenant(ws, async (tx) => {
        for (const name of ['Team a_b', 'Team axb']) {
          await createSegment(tx, { name, definition: {}, actor: userActor });
        }
      });
      const found = (await t.db.tenant(ws, (tx) => listSegments(tx, { query: 'a_b' }))).segments;
      expect(found.map((s) => s.name)).toEqual(['Team a_b']);
    });

    it('the members screen escapes the same way, and reads a key the same way', async () => {
      // `members-list.ts` compiles its own filter, so it needs the same checks.
      const ids = async (options: Parameters<typeof listMembers>[1]) =>
        (await t.db.tenant(ws, (tx) => listMembers(tx, options))).members.map((m) => m.memberId);
      expect(await ids({ company: 'a_b' })).toEqual([byCompany.get('a_b')]);
      expect(await ids({ company: '%' })).toEqual([byCompany.get('100% Cotton')]);
      expect(await ids({ query: '%' })).toEqual([]);
      expect(await ids({ query: '_' })).toEqual([]);
      // An organisation key, in whatever case it was typed.
      const member = byCompany.get('axb') as string;
      await t.db.tenant(ws, async (tx) => {
        const [org] = await tx
          .insert(schema.organisations)
          .values({
            key: 'domain:screen.test',
            kind: 'email_domain',
            name: 'screen',
            domain: 'screen.test',
          })
          .returning({ id: schema.organisations.id });
        if (org === undefined) throw new Error('no organisation');
        await tx
          .insert(schema.organisationMembers)
          .values({ organisationId: org.id, memberId: member });
      });
      expect(await ids({ organisation: 'domain:screen.test' })).toEqual([member]);
      expect(await ids({ organisation: ' domain:Screen.TEST ' })).toEqual([member]);
    });

    it('an organisation search is a substring, not a pattern', async () => {
      await t.db.tenant(ws, async (tx) => {
        for (const domain of ['a_b.io', 'axb.io']) {
          await tx.insert(schema.organisations).values({
            key: `domain:${domain}`,
            kind: 'email_domain',
            name: domain,
            domain,
          });
        }
      });
      const found = await t.db.tenant(ws, (tx) => listOrganisations(tx, { query: 'a_b' }));
      expect(found.organisations.map((o) => o.key)).toEqual(['domain:a_b.io']);
    });
  });

  describe('a segment definition means one thing', () => {
    /**
     * Every key of `SegmentDefinition`, with a value for each.
     *
     * `Required<…>` is the point: adding a key to the type breaks this literal
     * until somebody gives it a value here, and the loop below then fails
     * unless the one compiler honours it. A key the compiler ignores is a
     * segment that `segmentStatus` and `/api/v2` describe differently.
     */
    const SAMPLE: Required<SegmentDefinition> = {
      filter: { field: 'contact.name', op: 'contains', value: 'Person' },
      query: 'Person',
      source: 'github',
      company: 'a_b',
      activeSince: T0,
      tags: ['champion'],
    };

    it('every key of a definition reaches the compiler, or none of them do', async () => {
      await t.db.tenant(ws, (tx) => createTag(tx, { name: 'champion' }));
      for (const key of Object.keys(SAMPLE) as (keyof SegmentDefinition)[]) {
        const predicate = await t.db.tenant(ws, (tx) =>
          segmentPredicate(tx, { [key]: SAMPLE[key] }),
        );
        expect(predicate, `${key} is a definition key nothing compiles`).not.toBeNull();
      }
      // And an empty definition is `null`, never a predicate: the difference
      // between "no filter" and "a filter that selects everybody".
      expect(await t.db.tenant(ws, (tx) => segmentPredicate(tx, {}))).toBeNull();
      expect(await t.db.tenant(ws, (tx) => segmentPredicate(tx, null))).toBeNull();
      expect(await t.db.tenant(ws, (tx) => segmentPredicate(tx, { tags: [] }))).toBeNull();
    });

    /**
     * The legacy projection is still what the `MemberFilters` callers speak.
     * `filter` is deliberately absent from it: `segment-filter.test.ts` is
     * where the language is held to the same rows.
     */
    it('the legacy keys still project onto the search vocabulary', () => {
      for (const key of ['query', 'source', 'company', 'activeSince', 'tags'] as const) {
        const filters = segmentDefinitionFilters({ [key]: SAMPLE[key] });
        expect(filters, `${key} is a filter key nothing compiles`).not.toBeNull();
        expect(Object.keys(filters ?? {})).toEqual([key === 'activeSince' ? 'seenSince' : key]);
      }
      expect(segmentDefinitionFilters({})).toBeNull();
      expect(segmentDefinitionFilters(null)).toBeNull();
      expect(segmentDefinitionFilters({ tags: [] })).toBeNull();
      expect(segmentDefinitionFilters({ filter: SAMPLE.filter })).toBeNull();
    });

    it('the two ways of evaluating one agree, escaping included', async () => {
      const definition: SegmentDefinition = { company: 'a_b' };
      const segment = await t.db.tenant(ws, (tx) =>
        createSegment(tx, { name: 'Underscore', definition, actor: userActor }),
      );
      const status = await t.db.tenant(ws, (tx) => segmentStatus(tx, segment.id));
      const counts = await t.db.tenant(ws, (tx) =>
        segmentMemberCounts(tx, [{ id: segment.id, definition }]),
      );
      expect(status.memberCount).toBe(1);
      expect(counts.get(segment.id)).toBe(status.memberCount);
    });
  });

  it('separates seen signs from initiated contributions, using the activity rule', async () => {
    const workspace = await seedWorkspace(t.system);
    await t.db.tenant(workspace, async (tx) => {
      const connectionId = await seedConnection(tx, 'github');
      const profile = await seedIdentity(tx, connectionId, { externalId: 'profile' });
      const visit = await seedIdentity(tx, connectionId, { externalId: 'visit' });
      await tx
        .update(schema.identities)
        .set({ lastSeen: new Date('2020-01-01T00:00:00Z') })
        .where(eq(schema.identities.id, visit.id));
      const reply = await seedIdentity(tx, connectionId, { externalId: 'reply' });
      const reaction = await seedIdentity(tx, connectionId, { externalId: 'reaction' });
      const at = '2026-10-19T12:00:00.000Z';
      const ingestRunId = await seedIngestRun(tx, connectionId);
      await ingest(tx, {
        connectionId,
        ingestRunId,
        fragments: [
          {
            source: 'github',
            connectionId,
            externalId: 'profile',
            field: 'name',
            value: 'Profile update',
            ingestRunId,
            verified: false,
            observedAt: at,
          },
        ],
        activities: ['reply', 'reaction'].map((type) => ({
          source: 'github' as const,
          connectionId,
          ingestRunId,
          externalId: type,
          identityExternalId: type,
          type,
          occurredAt: at,
          payload: {},
        })),
      });
      await configurePresence(tx, { connectionId, enabled: true });
      const presence = await pushPresence(tx, {
        connectionId,
        records: [
          { externalId: 'visit', day: '2026-10-19', basis: 'event', firstAt: at, lastAt: at },
        ],
      });
      expect(presence.changed).toBe(1);
      const [unchanged] = await tx
        .select({ lastSeen: schema.identities.lastSeen })
        .from(schema.identities)
        .where(eq(schema.identities.id, visit.id));
      expect(unchanged?.lastSeen?.toISOString()).toBe('2020-01-01T00:00:00.000Z');
      await recomputeProfiles(tx, [profile.memberId, reply.memberId, reaction.memberId]);
      const seen = await listMembers(tx, { seenSince: at });
      expect(seen.members.map((m) => m.memberId).sort()).toEqual(
        [profile.memberId, reply.memberId, reaction.memberId].sort(),
      );
      expect((await searchMemberIds(tx, { seenSince: at })).sort()).toEqual(
        [profile.memberId, reply.memberId, reaction.memberId].sort(),
      );
      for (const definition of [
        { activeSince: at },
        { filter: { field: 'contact.last_seen', op: 'after', value: at } },
        { filter: { field: 'contact.last_visited', op: 'after', value: '2026-10-18' } },
      ] as const) {
        const predicate = await segmentPredicate(tx, definition);
        const rows = await tx.execute<{ id: string }>(sql`select m.id from members m
          where m.id = ${visit.memberId}::uuid and ${predicate}`);
        expect(rows.rows).toHaveLength(
          'filter' in definition && definition.filter.field === 'contact.last_visited' ? 1 : 0,
        );
      }
      const contributed = await listMembers(tx, { contributedSince: at });
      expect(contributed.members.map((m) => m.memberId)).toEqual([reply.memberId]);
      expect(await searchMemberIds(tx, { contributedSince: at })).toEqual([reply.memberId]);
      const activity = await listActivity(tx, { initiatedByMember: true, since: at });
      expect(activity.events.map((e) => e.memberId)).toEqual([reply.memberId]);
      const justAfter = '2026-10-19T12:00:00.0000001Z';
      for (const filter of [{ seenSince: justAfter }, { contributedSince: justAfter }]) {
        expect((await listMembers(tx, filter)).total).toBe(0);
        expect(await searchMemberIds(tx, filter)).toEqual([]);
      }
      for (const op of ['before', 'after'] as const) {
        const predicate = await segmentPredicate(tx, {
          filter: { field: 'contact.last_seen', op, value: justAfter },
        });
        const rows = await tx.execute(sql`select m.id from members m
          where m.id = ${reply.memberId}::uuid and ${predicate}`);
        expect(rows.rows).toHaveLength(op === 'before' ? 1 : 0);
      }
      expect((await listMembers(tx, { contributedSince: '2026-10-20T00:00:00.000Z' })).total).toBe(
        0,
      );
    });
  });

  it('binds member and organisation cursors to filters, sort and workspace', async () => {
    await t.db.tenant(ws, async (tx) => {
      const first = await listMembers(tx, { limit: 1 });
      expect(first.nextCursor).toBeDefined();
      for (const change of [
        { source: 'github' as const },
        { query: 'Person' },
        { sort: 'name' as const },
        { seenSince: T0 },
      ])
        await expect(
          listMembers(tx, { limit: 1, cursor: first.nextCursor as string, ...change }),
        ).rejects.toThrow(/filters or sort/);
      expect(
        (await listMembers(tx, { limit: 10, cursor: first.nextCursor as string })).members,
      ).toHaveLength(COMPANIES.length - 1);
      for (const n of [1, 2])
        await tx
          .insert(schema.organisations)
          .values({ key: `domain:cursor${n}.example`, name: `Cursor ${n}`, kind: 'email_domain' });
      const companies = await listOrganisations(tx, { limit: 1 });
      expect(companies.nextCursor).toBeDefined();
      await expect(
        listOrganisations(tx, {
          limit: 1,
          query: 'Cursor',
          cursor: companies.nextCursor as string,
        }),
      ).rejects.toThrow(/filters or sort/);
      await expect(
        listOrganisations(tx, { limit: 1, sort: 'name', cursor: companies.nextCursor as string }),
      ).rejects.toThrow(/filters or sort/);
    });
  });

  it('activity counts answer exactly the columns that are rendered', async () => {
    const [member] = [...byCompany.values()];
    if (member === undefined) throw new Error('no member');
    await t.db.tenant(ws, async (tx) => {
      const [identity] = await tx
        .select({ id: schema.identities.id, connectionId: schema.identities.connectionId })
        .from(schema.identities)
        .where(eq(schema.identities.memberId, member));
      if (identity === undefined) throw new Error('no identity');
      await tx.insert(schema.activityEvents).values({
        connectionId: identity.connectionId,
        externalId: 'act-1',
        identityId: identity.id,
        type: 'message',
        occurredAt: new Date(),
      });
    });
    const counts = await t.db.tenant(ws, (tx) => memberActivityCounts(tx, [member]));
    const row = counts.get(member);
    expect(row?.activityCountAll).toBe(1);
    /*
     * A field here that the joined path cannot fill in is a field with two
     * answers depending on how the page was sorted. The columns are the
     * windows plus the total, and nothing else.
     */
    expect(Object.keys(row ?? {}).sort()).toEqual(
      [...Object.keys(ACTIVITY_WINDOWS), 'activityCountAll'].sort(),
    );
  });
});
