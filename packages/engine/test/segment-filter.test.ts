/**
 * The filter language, against a small community in a real database
 * (ADR 0025).
 *
 * The language is a schema and a compiler, and each half fails in its own way:
 *
 * - **The schema's failure is silence.** A misspelled operator that parses is a
 *   segment that matches nobody for a fortnight and nothing says why, which is
 *   the defect `RoutingFilter`'s `.strict()` exists to prevent. So the checks
 *   here are as much about what is *refused* — and about the path the refusal
 *   names — as about what is accepted.
 * - **The compiler's failure is a set that is nearly right.** Every `it` below
 *   asserts the *exact* set of people a condition selects rather than a count
 *   or a membership, because "Ada is in it" is true of both the right answer
 *   and half a dozen wrong ones. Six people, each seeded to be the deciding
 *   case for something: a company with an underscore in it, a person with no
 *   organisation, a question nobody answered, a headcount nobody knows.
 *
 * The seed runs the real pipeline — `ingest`, `rebuildKeys`, `recomputeProfiles`,
 * `rebuildOrganisations` — rather than inserting rows, so a golden record this
 * filters on is one the product actually builds.
 */
import {
  type ActivityEvent,
  type IdentityFragment,
  MAX_LIST_VALUES,
  type ObservationField,
  type SegmentFilter,
  SegmentFilterError,
  safeParseSegmentFilter,
} from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { eq, type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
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
  classifyError,
  createSegment,
  createTag,
  defineCustomField,
  ingest,
  legacyToFilter,
  memberFilters,
  rebuildKeys,
  rebuildOrganisations,
  recomputeProfiles,
  type SegmentDefinition,
  segmentFields,
  segmentMemberCounts,
  segmentPredicate,
  setCustomField,
  setWorkspaceSettings,
  tagMember,
  tagOrganisation,
  updateSegment,
} from '../src/index.js';
import { listMembers } from '../src/members-list.js';
import { searchMembers } from '../src/query.js';
import { instantParam } from '../src/segment-filter.js';

const NOW = Date.now();
const ago = (ms: number): string => new Date(NOW - ms).toISOString();
const DAY = 86_400_000;
const HOUR = 3_600_000;

/**
 * The community, and why each person is here.
 *
 * `handle` is the key everything below asserts on: a set of member ids reads as
 * noise in a failure message and a set of handles reads as an answer.
 */
const PEOPLE = {
  ada: {
    source: 'github' as const,
    attrs: {
      name: 'Ada Lovelace',
      handle: 'ada',
      company: 'Acme Inc',
      title: 'Staff Engineer',
      bio: 'rust, ocaml, and long walks',
      location_city: 'Berlin',
      location_country: 'Germany',
    },
    /** A verified corporate address: an organisation, and an email domain. */
    email: 'ada@acme.dev',
  },
  bob: {
    source: 'github' as const,
    attrs: {
      name: 'Bob Stone',
      handle: 'bstone',
      // The underscore is the point: as a LIKE pattern this also matches
      // `axb_co`, and a segment that counted them would be wrong.
      company: 'Beta_Co',
      title: 'Designer',
      location_city: 'Paris',
      location_country: 'France',
    },
    email: undefined,
  },
  cleo: {
    source: 'slack' as const,
    attrs: { name: 'Cleo Nash', handle: 'cleo', company: 'Acme Inc' },
    email: 'cleo@acme.dev',
  },
  dev: {
    source: 'github' as const,
    attrs: { name: 'Dev Ops', handle: 'devops', company: 'Acme Inc' },
    /** The workspace's own domain: this is the team, and every count leaves it out. */
    email: 'dev@acme.io',
  },
  eve: {
    source: 'slack' as const,
    // Nothing at all: no company, no address, no organisation, no tag, no
    // activity. Every `is_empty`, every `none_of` and every negation has to
    // include her, and a compiler that turns a negation into `exists (… <> …)`
    // will not.
    attrs: { name: 'Eve Kim', handle: 'eve' },
    email: undefined,
  },
  axb: {
    source: 'github' as const,
    attrs: { name: 'Axb Wu', handle: 'axb', company: 'BetaXCo' },
    email: undefined,
  },
} as const;

type Who = keyof typeof PEOPLE;

describe.skipIf(databaseUrl() === null)('the segment filter language', () => {
  let t: TestDatabase;
  let ws: string;
  const memberOf = new Map<Who, string>();
  const handleOf = new Map<string, Who>();

  /**
   * The statement `segmentPredicate`'s contract describes: `members m` joined
   * to `member_profiles p`, and the predicate as the whole of the WHERE. Every
   * caller in the product builds this, so the tests build it too rather than
   * going through a use-case that could be doing something else.
   */
  const memberRows = (predicate: SQL): SQL => sql`
    select m.id as member_id
    from ${schema.members} m
    left join ${schema.memberProfiles} p on p.member_id = m.id
    where ${predicate}
    order by m.id`;

  /** Everyone a filter selects, as handles, sorted — the readable answer. */
  async function selects(filter: SegmentFilter | SegmentDefinition): Promise<Who[]> {
    const keys = Object.keys(filter);
    const isDefinition = keys.every((k) =>
      ['filter', 'query', 'source', 'company', 'activeSince', 'tags'].includes(k),
    );
    const definition: SegmentDefinition = isDefinition
      ? (filter as SegmentDefinition)
      : { filter: filter as SegmentFilter };
    const ids = await t.db.tenant(ws, async (tx) => {
      const predicate = await segmentPredicate(tx, definition);
      if (predicate === null) throw new Error('that definition compiled to nothing');
      return (await tx.execute<{ member_id: string }>(memberRows(predicate))).rows.map(
        (r) => r.member_id,
      );
    });
    return ids.map((id) => handleOf.get(id) as Who).sort();
  }

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      await setWorkspaceSettings(tx, { teamDomains: ['acme.io'] });
      const github = await seedConnection(tx, 'github');
      const slack = await seedConnection(tx, 'slack');
      const runs = {
        github: await seedIngestRun(tx, github),
        slack: await seedIngestRun(tx, slack),
      };
      const connections = { github, slack };

      const fragments: IdentityFragment[] = [];
      const activities: ActivityEvent[] = [];
      for (const [who, person] of Object.entries(PEOPLE) as [Who, (typeof PEOPLE)[Who]][]) {
        const source = person.source;
        const push = (field: ObservationField, value: string, verified = false): void => {
          fragments.push({
            source,
            connectionId: connections[source],
            externalId: who,
            field,
            value,
            verified,
            observedAt: ago(30 * DAY),
            ingestRunId: runs[source],
          });
        };
        for (const [field, value] of Object.entries(person.attrs)) {
          push(field as ObservationField, value);
        }
        if (person.email !== undefined) push('email', person.email, true);
      }

      // Ada: three pull requests this week, one of them with a title worth
      // filtering on, plus a commit last year that no window should reach.
      for (const n of [0, 1, 2]) {
        activities.push({
          source: 'github',
          connectionId: github,
          externalId: `pr-${n}`,
          identityExternalId: 'ada',
          type: 'pull_request',
          occurredAt: ago((n + 1) * DAY),
          ref: 'ocmgr/ocmgr',
          payload: { title: n === 0 ? 'fix the flaky matcher test' : `tidy up ${n}`, repo: 'x' },
          ingestRunId: runs.github,
        });
      }
      activities.push({
        source: 'github',
        connectionId: github,
        externalId: 'commit-old',
        identityExternalId: 'ada',
        type: 'commit',
        occurredAt: ago(400 * DAY),
        ref: 'ocmgr/ocmgr',
        payload: {},
        ingestRunId: runs.github,
      });
      // Cleo: one question in #support, six hours old, that nobody answered.
      activities.push({
        source: 'slack',
        connectionId: slack,
        externalId: 'msg:C1:1000',
        identityExternalId: 'cleo',
        type: 'message',
        occurredAt: ago(6 * HOUR),
        ref: '#support',
        payload: { channel: 'C1' },
        ingestRunId: runs.slack,
      });
      // Eve: a question in #support that Cleo's reply landed after, so it is
      // *not* waiting. Both halves matter: a compiler that only asks "is
      // anything newer in this thread" and not "is this the root" would flag
      // Cleo's reply instead of Eve's question.
      activities.push({
        source: 'slack',
        connectionId: slack,
        externalId: 'msg:C1:2000',
        identityExternalId: 'eve',
        type: 'message',
        occurredAt: ago(9 * HOUR),
        ref: '#support',
        payload: { channel: 'C1' },
        ingestRunId: runs.slack,
      });
      activities.push({
        source: 'slack',
        connectionId: slack,
        externalId: 'msg:C1:2100',
        identityExternalId: 'cleo',
        type: 'message',
        occurredAt: ago(8 * HOUR),
        ref: '#support',
        payload: { channel: 'C1', thread_ts: '2000' },
        ingestRunId: runs.slack,
      });

      const result = await ingest(tx, {
        connectionId: github,
        ingestRunId: runs.github,
        fragments: fragments.filter((f) => f.connectionId === github),
        activities: activities.filter((a) => a.connectionId === github),
      });
      const slackResult = await ingest(tx, {
        connectionId: slack,
        ingestRunId: runs.slack,
        fragments: fragments.filter((f) => f.connectionId === slack),
        activities: activities.filter((a) => a.connectionId === slack),
      });
      await rebuildKeys(tx, [...result.touchedIdentityIds, ...slackResult.touchedIdentityIds]);

      const rows = await tx
        .select({ memberId: schema.identities.memberId, externalId: schema.identities.externalId })
        .from(schema.identities);
      for (const row of rows) {
        memberOf.set(row.externalId as Who, row.memberId);
        handleOf.set(row.memberId, row.externalId as Who);
      }

      // A second account on Ada's member, so `contact.identity_count` has
      // somebody to find. Written straight in: what is under test is the
      // filter, not the matcher that would normally put it there.
      await tx.insert(schema.identities).values({
        connectionId: slack,
        sourceKind: 'slack',
        externalId: 'ada-slack',
        memberId: memberOf.get('ada') as string,
        firstSeen: new Date(NOW - 400 * DAY),
        lastSeen: new Date(NOW - 2 * DAY),
      });

      await recomputeProfiles(tx, [...memberOf.values()]);
      await rebuildOrganisations(tx, 'all');

      await createTag(tx, { name: 'champion', actor: userActor });
      await tagMember(tx, { memberId: memberOf.get('bob') as string, tag: 'champion' });
      await tagMember(tx, { memberId: memberOf.get('cleo') as string, tag: 'champion' });

      await setCustomField(tx, {
        memberId: memberOf.get('bob') as string,
        field: 'region',
        name: 'Region',
        value: 'EMEA',
      });
      await setCustomField(tx, {
        memberId: memberOf.get('ada') as string,
        field: 'region',
        value: 'AMER',
      });
      await setCustomField(tx, {
        memberId: memberOf.get('bob') as string,
        field: 'nps',
        name: 'NPS',
        valueType: 'int',
        value: '9',
      });
      await setCustomField(tx, {
        memberId: memberOf.get('ada') as string,
        field: 'nps',
        value: '3',
      });

      await tagOrganisation(tx, { organisation: 'domain:acme.dev', tag: 'champion' });
      await tx
        .update(schema.organisations)
        .set({ employees: 200 })
        .where(eq(schema.organisations.key, 'domain:acme.dev'));
    });
  });

  afterAll(async () => {
    await t?.close();
  });

  // -------------------------------------------------------------------------
  // The schema
  // -------------------------------------------------------------------------

  describe('the schema refuses, and says where', () => {
    it('names the path of a misspelled operator', async () => {
      const bad = {
        all: [
          { field: 'contact.name', op: 'contains', value: 'ada' },
          { field: 'contact.company', op: 'contians', value: 'acme' },
        ],
      };
      await expect(selects(bad as SegmentFilter)).rejects.toThrow(/all\[1\]\.op/);
    });

    it('names the path of a field that does not exist', async () => {
      const bad = { any: [{ field: 'contact.revenue', op: 'gt', value: 1 }] };
      await expect(selects(bad as SegmentFilter)).rejects.toThrow(/any\[0\]\.field/);
    });

    it('refuses an operator the field’s type does not take', async () => {
      // `contains` on a number is the mistake a filter builder makes when it
      // reuses one control for every field.
      await expect(
        selects({ field: 'contact.identity_count', op: 'contains', value: '2' } as SegmentFilter),
      ).rejects.toThrow(/is not an operator contact\.identity_count takes/);
    });

    it('refuses a value of the wrong shape', async () => {
      await expect(
        selects({ field: 'contact.first_seen', op: 'within_last', value: 30 } as SegmentFilter),
      ).rejects.toThrow(/takes an object like/);
    });

    it('refuses a key nobody meant to add', async () => {
      await expect(
        selects({
          field: 'contact.name',
          op: 'is',
          value: 'Ada Lovelace',
          fields: ['x'],
        } as unknown as SegmentFilter),
      ).rejects.toThrow(/fields/);
    });

    it('refuses activity.count with no where, and a where on a contact field', async () => {
      await expect(
        selects({ field: 'activity.count', op: 'gte', value: 1 } as SegmentFilter),
      ).rejects.toThrow(/needs a "where"/);
      await expect(
        selects({
          field: 'contact.name',
          op: 'is',
          value: 'x',
          where: { source: 'github' },
        } as SegmentFilter),
      ).rejects.toThrow(/only activity\.\* fields take a "where"/);
    });

    it('is a caller’s mistake, not a bug in ocmgr', async () => {
      // Without classification, a `SegmentFilterError` would become `INTERNAL`:
      // a filter typo would answer 500 and exit 1 rather than 2.
      const err = await selects({
        field: 'contact.name',
        op: 'contians',
        value: 'x',
      } as unknown as SegmentFilter).then(
        () => undefined,
        (e: unknown) => e,
      );
      const classified = classifyError(err);
      expect(classified.code).toBe('USAGE');
      expect(classified.kind).toBe('invalid_input');
      expect(classified.details).toMatchObject({
        problems: [{ path: 'op' }],
      });
    });

    it('refuses a tree deeper than four, and one with more than fifty conditions', async () => {
      const condition = { field: 'contact.name', op: 'contains', value: 'a' };
      const tooDeep = { not: { all: [{ any: [{ not: condition }] }] } };
      await expect(selects(tooDeep as SegmentFilter)).rejects.toThrow(/nest 4 levels/);
      const tooMany = { any: Array.from({ length: 51 }, () => condition) };
      await expect(selects(tooMany as SegmentFilter)).rejects.toThrow(/50 conditions/);
      // Exactly four deep and exactly fifty wide are both fine.
      await expect(
        selects({ not: { all: [{ any: [condition] }] } } as SegmentFilter),
      ).resolves.toBeDefined();
      await expect(
        selects({ any: Array.from({ length: 50 }, () => condition) } as SegmentFilter),
      ).resolves.toBeDefined();
    });

    it('bounds activity type lists before they become statement parameters', async () => {
      const filter = (count: number): SegmentFilter => ({
        field: 'activity.count',
        op: 'gte',
        value: 1,
        where: { types: Array.from({ length: count }, (_, i) => `type-${i}`) },
      });
      await expect(selects(filter(65_536))).rejects.toThrow(/where.types/);
      await expect(selects(filter(MAX_LIST_VALUES + 1))).rejects.toThrow(/where.types/);
      await expect(selects(filter(MAX_LIST_VALUES))).resolves.toEqual([]);
    });

    it('refuses a list longer than the statement can carry', async () => {
      /*
       * The per-condition admission limit bounds payload and reference
       * resolution work, while packed array transport handles expanded segments.
       */
      const many = (n: number): SegmentFilter =>
        ({
          field: 'contact.tags',
          op: 'any_of',
          value: Array.from({ length: n }, (_, i) => `tag-${i}`),
        }) as SegmentFilter;
      await expect(selects(many(MAX_LIST_VALUES + 1))).rejects.toThrow(/values/);
      // The bound itself compiles when its references exist.
      await t.db.tenant(ws, (tx) =>
        tx
          .insert(schema.tags)
          .values(Array.from({ length: MAX_LIST_VALUES }, (_, i) => ({ name: `tag-${i}` }))),
      );
      await expect(selects(many(MAX_LIST_VALUES))).resolves.toEqual([]);
    });
  });

  // -------------------------------------------------------------------------
  // Contact
  // -------------------------------------------------------------------------

  describe('contact fields', () => {
    it('matches text the way each operator says, and a metacharacter is a character', async () => {
      expect(await selects({ field: 'contact.name', op: 'is', value: 'ada lovelace' })).toEqual([
        'ada',
      ]);
      expect(await selects({ field: 'contact.handle', op: 'starts_with', value: 'bst' })).toEqual([
        'bob',
      ]);
      expect(await selects({ field: 'contact.bio', op: 'contains', value: 'ocaml' })).toEqual([
        'ada',
      ]);
      expect(
        await selects({ field: 'contact.location_country', op: 'is', value: 'France' }),
      ).toEqual(['bob']);
      // `Beta_Co` is a company, not a pattern that also matches `BetaXCo`.
      expect(await selects({ field: 'contact.company', op: 'contains', value: 'Beta_' })).toEqual([
        'bob',
      ]);
      expect(await selects({ field: 'contact.company', op: 'is', value: 'Beta_Co' })).toEqual([
        'bob',
      ]);
      // And a bare wildcard selects nobody rather than everybody.
      expect(await selects({ field: 'contact.company', op: 'contains', value: '%' })).toEqual([]);
      expect(await selects({ field: 'contact.name', op: 'starts_with', value: '_' })).toEqual([]);
    });

    it('a negation includes the people who have nothing there at all', async () => {
      // Eve has no company. `not (null ilike 'acme')` is null, so a compiler
      // that forgets the null check drops her — and "not at Acme" that leaves
      // out everybody with no employer is the wrong answer twice over.
      expect(
        await selects({ field: 'contact.company', op: 'not_contains', value: 'Acme' }),
      ).toEqual(['axb', 'bob', 'eve']);
      expect(await selects({ field: 'contact.title', op: 'is_empty' })).toEqual([
        'axb',
        'cleo',
        'dev',
        'eve',
      ]);
      expect(await selects({ field: 'contact.title', op: 'is_not_empty' })).toEqual(['ada', 'bob']);
    });

    it('searches the way the search box does', async () => {
      expect(await selects({ field: 'contact.search', op: 'contains', value: 'Lovelace' })).toEqual(
        ['ada'],
      );
      expect(await selects({ field: 'contact.search', op: 'contains', value: '%' })).toEqual([]);
    });

    it('matches only a whole trimmed address across all member search paths', async () => {
      for (const query of ['acme.dev', '@acme.dev', 'ada@acme.d', 'a_a@acme.dev', '%@acme.dev']) {
        expect(await selects({ field: 'contact.search', op: 'contains', value: query })).toEqual(
          [],
        );
        expect(await t.db.tenant(ws, (tx) => searchMembers(tx, { query }))).toMatchObject({
          members: [],
        });
        expect(await t.db.tenant(ws, (tx) => listMembers(tx, { query }))).toMatchObject({
          members: [],
        });
      }
      const query = '  ADA@ACME.DEV  ';
      expect(await selects({ field: 'contact.search', op: 'contains', value: query })).toEqual([
        'ada',
      ]);
      const results = await t.db.tenant(ws, async (tx) => [
        await searchMembers(tx, { query }),
        await listMembers(tx, { query }),
      ]);
      for (const result of results) expect(result.members).toHaveLength(1);
      expect(await selects({ field: 'contact.search', op: 'contains', value: 'Lovel' })).toEqual([
        'ada',
      ]);
    });

    it('reads an email domain off verified addresses only', async () => {
      expect(await selects({ field: 'contact.email_domain', op: 'is', value: 'acme.dev' })).toEqual(
        ['ada', 'cleo'],
      );
      // Exclusion, not "has a second address elsewhere": everybody without an
      // acme.dev address, including everybody with no address at all.
      expect(
        await selects({ field: 'contact.email_domain', op: 'is_not', value: 'acme.dev' }),
      ).toEqual(['axb', 'bob', 'dev', 'eve']);
      expect(await selects({ field: 'contact.has_email', op: 'is', value: false })).toEqual([
        'axb',
        'bob',
        'eve',
      ]);
    });

    it('knows who is team, and therefore who is the community', async () => {
      expect(await selects({ field: 'contact.is_team', op: 'is', value: true })).toEqual(['dev']);
      expect(await selects({ field: 'contact.is_team', op: 'is', value: false })).toEqual([
        'ada',
        'axb',
        'bob',
        'cleo',
        'eve',
      ]);
    });

    it('counts accounts and sources without multiplying anybody', async () => {
      expect(await selects({ field: 'contact.identity_count', op: 'gte', value: 2 })).toEqual([
        'ada',
      ]);
      expect(await selects({ field: 'contact.sources', op: 'any_of', value: ['slack'] })).toEqual([
        'ada',
        'cleo',
        'eve',
      ]);
      expect(await selects({ field: 'contact.sources', op: 'none_of', value: ['slack'] })).toEqual([
        'axb',
        'bob',
        'dev',
      ]);
      // Ada is on two sources and is returned once. A join instead of an EXISTS
      // would have returned her twice and made every count downstream lie.
      const both = await selects({
        field: 'contact.sources',
        op: 'any_of',
        value: ['github', 'slack'],
      });
      expect(both).toHaveLength(new Set(both).size);
    });

    it('reads first and last seen across every account', async () => {
      // Ada's slack account was first seen 400 days ago; her GitHub one 30.
      expect(
        await selects({ field: 'contact.first_seen', op: 'before', value: ago(200 * DAY) }),
      ).toEqual(['ada']);
      expect(
        await selects({ field: 'contact.last_seen', op: 'within_last', value: { days: 7 } }),
      ).toContain('ada');
      expect(
        await selects({ field: 'contact.last_seen', op: 'not_within_last', value: { days: 7 } }),
      ).not.toContain('ada');
    });

    it('binds an instant the parser admits and Postgres would not read as it stands', async () => {
      /*
       * `"2026"` and `"2026-06"` pass the parser's instant test (`Date.parse`)
       * but are not timestamptz input. Binding them as written would fail every
       * evaluation of a saved segment, on every write hook.
       */
      const year = new Date(NOW).getUTCFullYear();
      for (const [loose, iso] of [
        [String(year), `${year}-01-01T00:00:00.000Z`],
        [`${year}-06`, `${year}-06-01T00:00:00.000Z`],
      ] as const) {
        expect(await selects({ field: 'contact.first_seen', op: 'after', value: loose })).toEqual(
          await selects({ field: 'contact.first_seen', op: 'after', value: iso }),
        );
      }
      // A year Postgres cannot write in ISO form is the infinity on its side.
      expect(
        await selects({
          field: 'contact.last_seen',
          op: 'after',
          value: '+010000-01-01T00:00:00Z',
        }),
      ).toEqual([]);
    });

    it('filters on tags by name and by id, and on having none', async () => {
      const tagId = await t.db.tenant(ws, async (tx) => {
        const [row] = await tx
          .select({ id: schema.tags.id })
          .from(schema.tags)
          .where(eq(schema.tags.name, 'champion'));
        return (row as { id: string }).id;
      });
      expect(await selects({ field: 'contact.tags', op: 'any_of', value: ['champion'] })).toEqual([
        'bob',
        'cleo',
      ]);
      expect(await selects({ field: 'contact.tags', op: 'any_of', value: [tagId] })).toEqual([
        'bob',
        'cleo',
      ]);
      expect(await selects({ field: 'contact.tags', op: 'none_of', value: ['champion'] })).toEqual([
        'ada',
        'axb',
        'dev',
        'eve',
      ]);
      // Unknown references are a compilation error, not a silent empty set.
      await expect(
        selects({ field: 'contact.tags', op: 'any_of', value: ['nope'] }),
      ).rejects.toThrow(/unknown tag/);
      expect(await selects({ field: 'contact.tags', op: 'is_empty' })).toEqual([
        'ada',
        'axb',
        'dev',
        'eve',
      ]);
    });

    it('bounds past and future date windows and leaves missing dates unknown', async () => {
      await t.db.tenant(ws, async (tx) => {
        for (const [who, days] of [
          ['ada', 5],
          ['bob', -5],
          ['cleo', -60],
        ] as const)
          await setCustomField(tx, {
            memberId: memberOf.get(who) as string,
            field: 'renewal_window',
            value: new Date(Date.now() + days * DAY).toISOString(),
            valueType: 'date',
          });
      });
      const field = 'contact.custom.renewal_window';
      expect(await selects({ field, op: 'within_last', value: { days: 30 } })).toEqual(['bob']);
      expect(await selects({ field, op: 'not_within_last', value: { days: 30 } })).toEqual([
        'ada',
        'cleo',
      ]);
      expect(await selects({ field, op: 'within_next', value: { days: 30 } })).toEqual(['ada']);
    });

    it('types a custom field by its own value_type', async () => {
      expect(await selects({ field: 'contact.custom.Region', op: 'is', value: 'EMEA' })).toEqual([
        'bob',
      ]);
      // By key as well as by name, because a push knows one and a person the other.
      expect(await selects({ field: 'contact.custom.region', op: 'is', value: 'AMER' })).toEqual([
        'ada',
      ]);
      expect(await selects({ field: 'contact.custom.NPS', op: 'gte', value: 5 })).toEqual(['bob']);
      expect(await selects({ field: 'contact.custom.NPS', op: 'is_empty' })).toEqual([
        'axb',
        'cleo',
        'dev',
        'eve',
      ]);
      // An `int` field does not take a substring, and a field nobody defined is
      // not a field.
      await expect(
        selects({ field: 'contact.custom.NPS', op: 'contains', value: '9' } as SegmentFilter),
      ).rejects.toThrow(/is a int field/);
      await expect(
        selects({ field: 'contact.custom.Nope', op: 'is', value: 'x' } as SegmentFilter),
      ).rejects.toThrow(/no custom field "Nope"/);
      // The parser lets a custom `is` take true/false because only the field
      // knows its type; on a text field that is the caller's mistake (USAGE),
      // not a TypeError out of the LIKE escape.
      const refused = await selects({
        field: 'contact.custom.Region',
        op: 'is',
        value: true,
      } as SegmentFilter).catch((error: unknown) => error);
      expect((refused as Error).message).toMatch(/takes a string/);
      expect(classifyError(refused).code).toBe('USAGE');
    });

    it('matches typed custom values with the whitespace accepted on write', async () => {
      await t.db.tenant(ws, async (tx) => {
        for (const [field, valueType, value] of [
          ['padded_amount', 'number', ' 4.5 '],
          ['padded_date', 'date', ' 2026-02-01 '],
          ['padded_flag', 'boolean', '\tYES '],
        ] as const) {
          await setCustomField(tx, {
            memberId: memberOf.get('ada') as string,
            field,
            valueType,
            value,
          });
        }
      });
      expect(await selects({ field: 'contact.custom.padded_amount', op: 'gte', value: 4 })).toEqual(
        ['ada'],
      );
      expect(
        await selects({ field: 'contact.custom.padded_date', op: 'after', value: '2026-01-01' }),
      ).toEqual(['ada']);
      expect(await selects({ field: 'contact.custom.padded_flag', op: 'is', value: true })).toEqual(
        ['ada'],
      );
      expect(
        await selects({ field: 'contact.custom.padded_flag', op: 'is', value: false }),
      ).toEqual([]);
    });

    it('reads exact imported exponents and ignores non-integral values on integer fields', async () => {
      await t.db.tenant(ws, async (tx) => {
        for (const [field, valueType, values] of [
          ['places', 'int', ['23.5', '12.0', '2.5e1']],
          ['weight', 'number', ['4e2', '-2.50E-1', '1e999999']],
        ] as const) {
          const { id: fieldId } = await defineCustomField(tx, { key: field, valueType });
          await tx.insert(schema.memberCustomValues).values(
            (['bob', 'cleo', 'ada'] as const).map((handle, index) => ({
              fieldId,
              memberId: memberOf.get(handle) as string,
              value: values[index] ?? '',
            })),
          );
        }
      });
      const matches = (name: string, value: number) =>
        selects({ field: `contact.custom.${name}`, op: 'eq', value });
      expect(await matches('places', 23.5)).toEqual([]);
      expect(await matches('places', 12)).toEqual(['cleo']);
      expect(await matches('places', 25)).toEqual(['ada']);
      expect(await matches('weight', 400)).toEqual(['bob']);
      expect(await matches('weight', -0.25)).toEqual(['cleo']);
    });

    it('compares stored GMT offsets and sub-microsecond dates without rounding either side', async () => {
      await t.db.tenant(ws, async (tx) => {
        for (const [handle, value] of [
          ['ada', '2026-05-10 15:15:00 GMT+0600'],
          ['bob', '2026-05-10T09:15:00.650696123Z'],
          ['cleo', '2026-05-10T08:15:00.650696874-01:00'],
        ] as const)
          await setCustomField(tx, {
            field: 'renewed',
            valueType: 'date',
            memberId: memberOf.get(handle) as string,
            value,
          });
      });
      const matches = (op: 'before' | 'after', time: string) =>
        selects({ field: 'contact.custom.renewed', op, value: `2026-05-10T09:15:00${time}Z` });
      expect(await matches('before', '')).toEqual([]);
      expect(await matches('before', '.000001')).toEqual(['ada']);
      expect(await matches('after', '.6506961230')).toEqual(['bob', 'cleo']);
      expect(await matches('before', '.650696124')).toEqual(['ada', 'bob']);
      expect(await matches('after', '.650697')).toEqual([]);
    });

    it.each([
      '2026-05-10 09:15:00 UT+0600',
      '2026-05-10 09:15:00.5GMT+0600',
      '2026-05-10T09:15:00UTC+6',
    ])('reads %s as six hours ahead of UTC', async (value) => {
      await t.db.tenant(ws, async (tx) => {
        await setCustomField(tx, {
          field: 'visited',
          valueType: 'date',
          memberId: memberOf.get('ada') as string,
          value: '2026-05-10',
        });
        // An import keeps the source's spelling.
        await tx
          .update(schema.memberCustomValues)
          .set({ value })
          .where(sql`field_id = (select id from custom_fields where key = 'visited')`);
      });
      const on = (op: 'before' | 'after', cutoff: string) =>
        selects({ field: 'contact.custom.visited', op, value: cutoff });
      expect(await on('after', '2026-05-10T03:15:00Z')).toEqual(['ada']);
      expect(await on('before', '2026-05-10T03:15:01Z')).toEqual(['ada']);
    });

    it('skips imported numbers outside the database range when comparing a field', async () => {
      await t.db.tenant(ws, async (tx) => {
        const { fieldId } = await setCustomField(tx, {
          memberId: memberOf.get('ada') as string,
          field: 'amount',
          valueType: 'number',
          value: '12',
        });
        await tx.insert(schema.memberCustomValues).values({
          memberId: memberOf.get('bob') as string,
          fieldId,
          value: '9'.repeat(131_073),
        });
      });
      expect(await selects({ field: 'contact.custom.amount', op: 'gte', value: 10 })).toEqual([
        'ada',
      ]);
    });

    it('reads a custom date that is not a date as no date, rather than failing', async () => {
      await t.db.tenant(ws, async (tx) => {
        const { fieldId } = await setCustomField(tx, {
          memberId: memberOf.get('ada') as string,
          field: 'renewal',
          name: 'Renewal',
          valueType: 'date',
          value: '2026-03-01',
        });
        // Both start like a date, but neither casts: one such row could fail the
        // statement for everybody. `setCustomField` refuses them, so write them
        // directly to exercise the reader's protection against malformed data.
        for (const [handle, value] of [
          ['bob', '2026-02-30'],
          ['cleo', '2026-01-01 sometime'],
        ] as const)
          await tx
            .insert(schema.memberCustomValues)
            .values({ memberId: memberOf.get(handle) as string, fieldId, value });
      });
      expect(
        await selects({
          field: 'contact.custom.Renewal',
          op: 'after',
          value: '2026-01-01T00:00:00.000Z',
        }),
      ).toEqual(['ada']);
      expect(
        await selects({
          field: 'contact.custom.Renewal',
          op: 'before',
          value: '2026-01-01T00:00:00.000Z',
        }),
      ).toEqual([]);
    });

    it('answers presence on a boolean custom field with the presence operators', async () => {
      await t.db.tenant(ws, async (tx) => {
        const { fieldId } = await setCustomField(tx, {
          memberId: memberOf.get('ada') as string,
          field: 'vip',
          name: 'VIP',
          valueType: 'boolean',
          value: 'true',
        });
        await setCustomField(tx, {
          memberId: memberOf.get('bob') as string,
          field: 'vip',
          value: 'false',
        });
        // An import may contain a value outside the editor's yes/no vocabulary.
        await tx.insert(schema.memberCustomValues).values({
          memberId: memberOf.get('cleo') as string,
          fieldId,
          value: 'unknown',
        });
      });
      expect(await selects({ field: 'contact.custom.VIP', op: 'is', value: true })).toEqual([
        'ada',
      ]);
      // `is false` is "somebody wrote false here", not "nobody wrote anything":
      // a custom field is a thing a person fills in, and an empty one has no
      // answer rather than the answer `false`.
      expect(await selects({ field: 'contact.custom.VIP', op: 'is', value: false })).toEqual([
        'bob',
      ]);
      expect(await selects({ field: 'contact.custom.VIP', op: 'is', value: ' NO ' })).toEqual([
        'bob',
      ]);
      await expect(
        selects({ field: 'contact.custom.VIP', op: 'is', value: 'maybe' }),
      ).rejects.toThrow(/true or false/);
      expect(await selects({ field: 'contact.custom.VIP', op: 'is_empty' })).toEqual([
        'axb',
        'dev',
        'eve',
      ]);
      expect(await selects({ field: 'contact.custom.VIP', op: 'is_not_empty' })).toEqual([
        'ada',
        'bob',
        'cleo',
      ]);
    });

    it('resolves the field a filter names when two differ only in case', async () => {
      /*
       * Keys are unique as written, so a push's `tier` and a CSV header's
       * `Tier` are two fields, listed as `contact.custom.tier` and
       * `contact.custom.Tier`. A case-insensitive lookup could compile
       * `Tier gte 5` against the text field and refuse its numeric operator.
       */
      await t.db.tenant(ws, async (tx) => {
        await setCustomField(tx, {
          memberId: memberOf.get('ada') as string,
          field: 'tier',
          value: 'gold',
        });
        await setCustomField(tx, {
          memberId: memberOf.get('bob') as string,
          field: 'Tier',
          valueType: 'number',
          value: '7',
        });
      });
      expect(await selects({ field: 'contact.custom.Tier', op: 'gte', value: 5 })).toEqual(['bob']);
      expect(await selects({ field: 'contact.custom.tier', op: 'is', value: 'gold' })).toEqual([
        'ada',
      ]);
    });
  });

  // -------------------------------------------------------------------------
  // Activity
  // -------------------------------------------------------------------------

  describe('activity fields', () => {
    it('excludes future activity from every trailing where window', async () => {
      const workspace = await seedWorkspace(t.system);
      await t.db.tenant(workspace, async (tx) => {
        const connectionId = await seedConnection(tx);
        const person = await seedIdentity(tx, connectionId);
        await tx.insert(schema.activityEvents).values([
          {
            connectionId,
            identityId: person.id,
            externalId: 'recent',
            type: 'issue',
            occurredAt: new Date(NOW - DAY),
            payload: { title: 'Recent issue' },
          },
          {
            connectionId,
            identityId: person.id,
            externalId: 'future',
            type: 'issue',
            occurredAt: new Date(NOW + DAY),
            payload: { title: 'Future issue' },
          },
        ]);
        for (const condition of [
          { field: 'activity.count', op: 'eq', value: 1 },
          { field: 'activity.last_at', op: 'before', value: new Date(NOW).toISOString() },
          { field: 'activity.title', op: 'not_contains', value: 'Future' },
        ] as const) {
          const predicate = await segmentPredicate(tx, {
            filter: { ...condition, where: { within_last_days: 30 } },
          });
          expect((await tx.execute(memberRows(predicate as SQL))).rows).toEqual([
            { member_id: person.memberId },
          ]);
        }
        const predicate = await segmentPredicate(tx, {
          filter: {
            field: 'activity.count',
            op: 'gte',
            value: 1,
            where: { within_last_days: 30, types: ['issue'], channel: 'future-only' },
          },
        });
        await tx.insert(schema.activityEvents).values({
          connectionId,
          identityId: person.id,
          externalId: 'future-only',
          type: 'issue',
          occurredAt: new Date(NOW + DAY),
          ref: 'future-only',
        });
        expect((await tx.execute(memberRows(predicate as SQL))).rows).toEqual([]);
      });
    });

    it('counts what the where says to count', async () => {
      expect(
        await selects({
          field: 'activity.count',
          op: 'gte',
          value: 1,
          where: { source: 'github', types: ['pull_request'], within_last_days: 30 },
        }),
      ).toEqual(['ada']);
      expect(
        await selects({
          field: 'activity.count',
          op: 'gte',
          value: 4,
          where: { source: 'github', types: ['pull_request'], within_last_days: 30 },
        }),
      ).toEqual([]);
      // The window is `now()` in SQL, so the year-old commit is outside it and
      // the same condition without the window finds it.
      expect(
        await selects({
          field: 'activity.count',
          op: 'gte',
          value: 1,
          where: { types: ['commit'], within_last_days: 30 },
        }),
      ).toEqual([]);
      expect(
        await selects({
          field: 'activity.count',
          op: 'gte',
          value: 1,
          where: { types: ['commit'] },
        }),
      ).toEqual(['ada']);
      // A channel is a channel however it was written down.
      expect(
        await selects({
          field: 'activity.count',
          op: 'gte',
          value: 1,
          where: { channel: 'support' },
        }),
      ).toEqual(['cleo', 'eve']);
      // And "nobody has done this" is a filter people write.
      expect(
        await selects({
          field: 'activity.count',
          op: 'eq',
          value: 0,
          where: { source: 'github' },
        }),
      ).toEqual(['axb', 'bob', 'cleo', 'dev', 'eve']);
    });

    it('finds the question nobody answered', async () => {
      // Cleo's question is a root, six hours old, with nothing after it. Eve's
      // is a root that Cleo answered, and Cleo's answer is a reply rather than
      // a question — so neither of those counts, and Cleo is nonetheless in the
      // set because of her own unanswered one.
      expect(
        await selects({
          field: 'activity.count',
          op: 'gte',
          value: 1,
          where: { needs_reply: true },
        }),
      ).toEqual(['cleo']);
    });

    it('reads first and last activity, narrowed the same way', async () => {
      expect(
        await selects({ field: 'activity.last_at', op: 'within_last', value: { days: 2 } }),
      ).toEqual(['ada', 'cleo', 'eve']);
      // The same window narrowed by a `where`, which is the difference between
      // "seen lately" and "shipped lately".
      expect(
        await selects({
          field: 'activity.last_at',
          op: 'within_last',
          value: { days: 2 },
          where: { source: 'github' },
        }),
      ).toEqual(['ada']);
      expect(await selects({ field: 'activity.first_at', op: 'is_empty' })).toEqual([
        'axb',
        'bob',
        'dev',
      ]);
      expect(
        await selects({
          field: 'activity.first_at',
          op: 'before',
          value: ago(100 * DAY),
          where: { source: 'github' },
        }),
      ).toEqual(['ada']);
    });

    it('matches an event type however it was capitalised', async () => {
      /*
       * `where.channel` and `where.types` are both case-insensitive. Types are
       * a closed vocabulary the connectors write in lower case, so both sides
       * are lowered to let a filter saying `Pull_Request` match.
       */
      const expected = ['ada'];
      for (const types of [
        ['pull_request'],
        ['Pull_Request'],
        ['PULL_REQUEST'],
        [' Pull_Request '],
      ]) {
        expect(
          await selects({
            field: 'activity.count',
            op: 'gte',
            value: 1,
            where: { source: 'github', types, within_last_days: 30 },
          }),
          types.join(','),
        ).toEqual(expected);
      }
    });

    it('puts a negated scalar subquery in the statement once', async () => {
      /*
       * `(expr is null or not (positive))` would interpolate `expr` twice. For
       * `activity.*` and `contact.identity_count`, that is a correlated scalar
       * subquery, and nothing makes the planner fold two copies into one. The
       * subquery must appear once while preserving the answer for null values.
       */
      const nobodyWithGithub = await selects({
        field: 'activity.count',
        op: 'eq',
        value: 0,
        where: { source: 'github' },
      });
      expect(
        await selects({
          field: 'activity.count',
          op: 'ne',
          value: 0,
          where: { source: 'github' },
        }),
      ).toEqual(['ada']);
      expect(nobodyWithGithub).toEqual(['axb', 'bob', 'cleo', 'dev', 'eve']);
      // A missing date is unknown, so a negative time window excludes it.
      expect(
        await selects({ field: 'activity.last_at', op: 'not_within_last', value: { days: 2 } }),
      ).toEqual([]);
      expect(await selects({ field: 'contact.identity_count', op: 'ne', value: 2 })).toEqual([
        'axb',
        'bob',
        'cleo',
        'dev',
        'eve',
      ]);

      const compile = (value: number) =>
        t.db.tenant(ws, async (tx) => {
          const predicate = await segmentPredicate(tx, {
            filter: {
              field: 'activity.count',
              op: 'ne',
              value,
              where: { source: 'github' },
            },
          });
          if (predicate === null) throw new Error('that definition compiled to nothing');
          return new PgDialect().sqlToQuery(predicate).sql;
        });
      const existence = await compile(0);
      expect(existence).not.toContain('select count(*)');
      expect(existence.match(/from "activity_events"/g) ?? []).toHaveLength(1);
      const compiled = await compile(2);
      expect(compiled.match(/select count\(\*\)/g) ?? []).toHaveLength(1);
    });

    it('searches titles and nothing else', async () => {
      expect(await selects({ field: 'activity.title', op: 'contains', value: 'flaky' })).toEqual([
        'ada',
      ]);
      // A title is a title: the words of Cleo's message are not stored, so
      // there is nothing here that could match them.
      expect(await selects({ field: 'activity.title', op: 'contains', value: 'support' })).toEqual(
        [],
      );
      expect(await selects({ field: 'activity.title', op: 'contains', value: '%' })).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------
  // Organisation
  // -------------------------------------------------------------------------

  describe('organisation fields', () => {
    it('selects the people in an organisation, not the organisation', async () => {
      expect(await selects({ field: 'organisation.domain', op: 'is', value: 'acme.dev' })).toEqual([
        'ada',
        'cleo',
      ]);
      // Dev is in one too: `acme.io` is a corporate domain like any other, and
      // being the workspace's own is a `contact.is_team` fact rather than an
      // organisation one.
      expect(await selects({ field: 'organisation.name', op: 'contains', value: 'acme' })).toEqual([
        'ada',
        'cleo',
        'dev',
      ]);
      expect(
        await selects({ field: 'organisation.kind', op: 'any_of', value: ['email_domain'] }),
      ).toEqual(['ada', 'cleo', 'dev']);
      expect(
        await selects({ field: 'organisation.tags', op: 'any_of', value: ['champion'] }),
      ).toEqual(['ada', 'cleo']);
      expect(await selects({ field: 'organisation.member_count', op: 'gte', value: 2 })).toEqual([
        'ada',
        'cleo',
      ]);
      expect(await selects({ field: 'contact.has_organisation', op: 'is', value: false })).toEqual([
        'axb',
        'bob',
        'eve',
      ]);
    });

    it('says nothing it does not know about a headcount', async () => {
      // 200 is the only headcount in the workspace, and it got there from an
      // enrichment fragment rather than from a member count. Everyone whose
      // organisation has none — and everyone with no organisation — is
      // `is_empty`.
      expect(await selects({ field: 'organisation.employees', op: 'gt', value: 100 })).toEqual([
        'ada',
        'cleo',
      ]);
      expect(await selects({ field: 'organisation.employees', op: 'is_empty' })).toEqual([
        'axb',
        'bob',
        'dev',
        'eve',
      ]);
    });

    it('compares any finite number against a count or an integer column', async () => {
      // The parser accepts every finite number. Binding `1.5` or `1e20` as the
      // column's type — bigint for a count, integer for a headcount — would
      // fail every hook that evaluates the segment.
      expect(await selects({ field: 'contact.identity_count', op: 'gte', value: 1.5 })).toEqual([
        'ada',
      ]);
      expect(await selects({ field: 'contact.identity_count', op: 'lt', value: 1e20 })).toEqual([
        'ada',
        'axb',
        'bob',
        'cleo',
        'dev',
        'eve',
      ]);
      expect(
        await selects({ field: 'organisation.member_count', op: 'between', value: [1.5, 1e12] }),
      ).toEqual(['ada', 'cleo']);
      expect(await selects({ field: 'organisation.employees', op: 'gt', value: 199.5 })).toEqual([
        'ada',
        'cleo',
      ]);
    });
  });

  // -------------------------------------------------------------------------
  // The tree
  // -------------------------------------------------------------------------

  describe('groups', () => {
    it('nests any inside all inside not', async () => {
      // "Not (on GitHub and (a champion or in Berlin))" — the four levels the
      // depth limit allows, and the case that separates `and`/`or` precedence
      // from wishful thinking.
      const filter: SegmentFilter = {
        not: {
          all: [
            { field: 'contact.sources', op: 'any_of', value: ['github'] },
            {
              any: [
                { field: 'contact.tags', op: 'any_of', value: ['champion'] },
                { field: 'contact.location_city', op: 'is', value: 'Berlin' },
              ],
            },
          ],
        },
      };
      // On GitHub *and* (champion or Berlin) is Ada (Berlin) and Bob
      // (champion), so those two are what the `not` removes. Axb and Dev are on
      // GitHub and neither, which is the case that separates a correct `not`
      // from one that swallowed a null: they have no city at all, and
      // `not (true and (false or null))` is null rather than true.
      expect(await selects(filter)).toEqual(['axb', 'cleo', 'dev', 'eve']);
    });

    it('an all of one thing is that thing', async () => {
      const one: SegmentFilter = { field: 'contact.handle', op: 'is', value: 'eve' };
      expect(await selects({ all: [one] })).toEqual(await selects(one));
    });
  });

  // -------------------------------------------------------------------------
  // Segments naming segments
  // -------------------------------------------------------------------------

  describe('a segment naming another segment', () => {
    it('packs every list predicate without changing duplicate or exclusion semantics', async () => {
      const conditions: SegmentFilter[] = [
        { field: 'contact.sources', op: 'any_of', value: ['github'] },
        { field: 'contact.tags', op: 'any_of', value: ['champion'] },
        { field: 'organisation.tags', op: 'any_of', value: ['champion'] },
        { field: 'organisation.kind', op: 'any_of', value: ['email_domain'] },
        { field: 'organisation.key', op: 'any_of', value: ['domain:acme.dev'] },
      ];
      for (const condition of conditions) {
        if (!('field' in condition)) throw new Error('expected condition');
        for (const op of ['any_of', 'none_of'] as const) {
          const single = { ...condition, op };
          const packed = {
            ...single,
            value: Array.from(
              { length: MAX_LIST_VALUES },
              () => (condition.value as string[])[0] as string,
            ),
          };
          const expected = await selects(single);
          expect(await selects(packed)).toEqual(expected);
          await t.db.tenant(ws, async (tx) => {
            const predicate = await segmentPredicate(tx, { filter: packed });
            if (!predicate) throw new Error('missing predicate');
            expect(
              new PgDialect().sqlToQuery(memberRows(predicate)).params.length,
            ).toBeLessThanOrEqual(2);
          });
        }
      }
    });

    it('keeps accepted legacy tag lists safe without applying newer admission limits', async () => {
      const tags = Array.from({ length: 65_536 }, () => 'champion');
      expect(await selects({ tags })).toEqual(await selects({ tags: ['champion'] }));
    });

    it('packs list values across expanded saved segments into a bounded statement', async () => {
      const leaf: SegmentFilter = {
        all: Array.from({ length: 50 }, (_, index) => ({
          field: 'activity.count',
          op: 'gte',
          value: 1,
          where: {
            types: Array.from({ length: MAX_LIST_VALUES }, (_, i) =>
              i === 0 ? ' PULL_REQUEST ' : `missing-${index}-${i}`,
            ),
          },
        })),
      };
      expect(safeParseSegmentFilter(leaf).ok).toBe(true);
      const refs = await t.db.tenant(ws, async (tx) =>
        tx
          .insert(schema.segments)
          .values(
            Array.from({ length: 7 }, (_, i) => ({
              name: `Large filter ${i}`,
              definition: { filter: leaf },
            })),
          )
          .returning({ id: schema.segments.id }),
      );
      const condition: SegmentFilter = {
        field: 'contact.segments',
        op: 'any_of',
        value: refs.map((r) => r.id),
      };
      const selected = await t.db.tenant(ws, async (tx) => {
        const predicate = await segmentPredicate(tx, { filter: condition });
        if (!predicate) throw new Error('missing predicate');
        const statement = memberRows(predicate);
        // 7 valid trees x 50 conditions x 200 types would need over 70,000
        // scalar binds, past PostgreSQL's protocol limit, without packed arrays.
        expect(new PgDialect().sqlToQuery(statement).params.length).toBeLessThan(1000);
        return (await tx.execute<{ member_id: string }>(statement)).rows
          .map((r) => handleOf.get(r.member_id))
          .sort();
      });
      expect(selected).toEqual(['ada']);
      expect(await selects({ ...condition, op: 'none_of' })).toEqual([
        'axb',
        'bob',
        'cleo',
        'dev',
        'eve',
      ]);
    });

    it('is its explicit list and its own filter, both', async () => {
      const champions = await t.db.tenant(ws, (tx) =>
        createSegment(tx, {
          name: 'Champions',
          definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['champion'] } },
          actor: userActor,
        }),
      );
      expect(
        await selects({ field: 'contact.segments', op: 'any_of', value: ['Champions'] }),
      ).toEqual(['bob', 'cleo']);
      expect(
        await selects({ field: 'contact.segments', op: 'none_of', value: [champions.id] }),
      ).toEqual(['ada', 'axb', 'dev', 'eve']);
    });

    it('refuses to depend on itself', async () => {
      const self = await t.db.tenant(ws, (tx) =>
        createSegment(tx, { name: 'Self', definition: {}, actor: userActor }),
      );
      await expect(
        t.db.tenant(ws, (tx) =>
          updateSegment(tx, {
            segment: self.id,
            definition: {
              filter: { field: 'contact.segments', op: 'any_of', value: ['Self'] },
            },
          }),
        ),
      ).rejects.toThrow(/cannot depend on itself/);
    });

    it('refuses a cycle two segments long', async () => {
      // A names B; B naming A back is the refusal, and it can only be seen by
      // following the chain rather than by looking at the one being saved.
      await t.db.tenant(ws, async (tx) => {
        await createSegment(tx, { name: 'Ring A', definition: {}, actor: userActor });
        await createSegment(tx, {
          name: 'Ring B',
          definition: {
            filter: { field: 'contact.segments', op: 'any_of', value: ['Ring A'] },
          },
          actor: userActor,
        });
      });
      await expect(
        t.db.tenant(ws, (tx) =>
          updateSegment(tx, {
            segment: 'Ring A',
            definition: {
              filter: { field: 'contact.segments', op: 'any_of', value: ['Ring B'] },
            },
          }),
        ),
      ).rejects.toThrow(/cannot depend on itself/);
    });

    it('refuses a rename that would close a cycle', async () => {
      /*
       * Names resolve when a filter compiles, so a segment naming one nobody
       * has made yet becomes a cycle the moment it — or a segment it reaches —
       * takes that name. Saving it would fail every workspace evaluation.
       */
      await t.db.tenant(ws, async (tx) => {
        // A legacy row with an unknown reference, which saving refuses.
        await tx.insert(schema.segments).values({
          name: 'Waiting On Later',
          definition: { filter: { field: 'contact.segments', op: 'any_of', value: ['Later'] } },
        });
        await tx.insert(schema.segments).values({
          name: 'Reaches Waiting',
          definition: {
            filter: { field: 'contact.segments', op: 'any_of', value: ['Waiting On Later'] },
          },
        });
      });
      await expect(
        t.db.tenant(ws, (tx) => updateSegment(tx, { segment: 'Waiting On Later', name: 'Later' })),
      ).rejects.toThrow(/cannot depend on itself/);
      await expect(
        t.db.tenant(ws, (tx) => updateSegment(tx, { segment: 'Reaches Waiting', name: 'Later' })),
      ).rejects.toThrow(/cannot depend on itself/);
      // Repair the legacy missing reference; a rename that closes nothing
      // is still a rename once the definition compiles.
      await t.db.tenant(ws, (tx) => createSegment(tx, { name: 'Later' }));
      const renamed = await t.db.tenant(ws, (tx) =>
        updateSegment(tx, { segment: 'Reaches Waiting', name: 'Reaches Waiting Too' }),
      );
      expect(renamed.name).toBe('Reaches Waiting Too');
    });

    it('is not a cycle when two branches reach the same segment', async () => {
      /*
       * "In Mid One but not in Mid Two", where both of those are defined over
       * the same leaf. A walk that remembers every segment it has ever seen
       * rather than the chain it is on calls the second visit to the leaf a
       * cycle — and refuses a filter that is a directed acyclic graph, which is
       * what most filters built out of other segments are.
       */
      await t.db.tenant(ws, async (tx) => {
        await createSegment(tx, {
          name: 'Leaf',
          definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['champion'] } },
          actor: userActor,
        });
        for (const name of ['Mid One', 'Mid Two']) {
          await createSegment(tx, {
            name,
            definition: { filter: { field: 'contact.segments', op: 'any_of', value: ['Leaf'] } },
            actor: userActor,
          });
        }
        await createSegment(tx, {
          name: 'Diamond',
          definition: {
            filter: {
              all: [
                { field: 'contact.segments', op: 'any_of', value: ['Mid One'] },
                { field: 'contact.segments', op: 'none_of', value: ['Mid Two'] },
              ],
            },
          },
          actor: userActor,
        });
      });
      expect(
        await selects({
          all: [
            { field: 'contact.segments', op: 'any_of', value: ['Mid One'] },
            { field: 'contact.segments', op: 'none_of', value: ['Mid Two'] },
          ],
        } as unknown as SegmentFilter),
      ).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------
  // The legacy keys
  // -------------------------------------------------------------------------

  describe('the legacy definition', () => {
    /**
     * Every legacy definition anybody has saved, and the assertion that
     * matters: the compiler selects exactly the rows `memberFilters` selects.
     *
     * Not "roughly the same people" — the same list. A segment saved by
     * `segments create --filter-tag champion` is on somebody's screen and must
     * not quietly change shape because the language underneath it did.
     */
    const LEGACY: SegmentDefinition[] = [
      { query: 'Lovelace' },
      { query: '%' },
      { source: 'slack' },
      { company: 'Beta_Co' },
      { company: 'Acme' },
      { activeSince: new Date(NOW - 7 * DAY).toISOString() },
      { tags: ['champion'] },
      { company: 'Acme', source: 'github' },
      { query: 'a', company: 'Acme', source: 'github', tags: ['champion'] },
    ];

    it.each(LEGACY.map((d) => [JSON.stringify(d), d] as const))(
      '%s selects what memberFilters selects',
      async (_name, definition) => {
        const [viaLanguage, viaLegacy] = await t.db.tenant(ws, async (tx) => {
          const predicate = await segmentPredicate(tx, definition);
          const ours =
            predicate === null
              ? []
              : (await tx.execute<{ member_id: string }>(memberRows(predicate))).rows.map(
                  (r) => r.member_id,
                );
          // Stored definitions keep activeSince as their query key.
          const theirs = (
            await tx.execute<{ member_id: string }>(
              memberRows(
                memberFilters({
                  ...definition,
                  ...(definition.activeSince === undefined
                    ? {}
                    : { seenSince: definition.activeSince }),
                }),
              ),
            )
          ).rows.map((r) => r.member_id);
          return [ours.sort(), theirs.sort()];
        });
        expect(viaLanguage).toEqual(viaLegacy);
      },
    );

    it('converts to conditions, and an empty definition converts to nothing', () => {
      expect(legacyToFilter({})).toBeNull();
      expect(legacyToFilter(null)).toBeNull();
      expect(legacyToFilter({ tags: [] })).toBeNull();
      expect(legacyToFilter({ company: '' })).toBeNull();
      expect(legacyToFilter({ company: 'Acme' })).toEqual({
        field: 'contact.company',
        op: 'contains',
        value: 'Acme',
      });
    });

    it('a definition with both means both', async () => {
      // The legacy key selects Ada, Cleo and Dev; the filter narrows it to the
      // one on GitHub who is not team.
      const both: SegmentDefinition = {
        company: 'Acme',
        filter: {
          all: [
            { field: 'contact.sources', op: 'any_of', value: ['github'] },
            { field: 'contact.is_team', op: 'is', value: false },
          ],
        },
      };
      expect(await selects(both)).toEqual(['ada']);
    });
  });

  /**
   * `/api/v2` compiles a page of segments' filters into one `union`, through
   * `segmentFilterSql`, which delegates to the compiler. The count and the
   * page predicate must apply the same filter and select the same rows.
   */
  it('the grouped count and the predicate are the same answer', async () => {
    const definition: SegmentDefinition = {
      filter: { field: 'contact.tags', op: 'any_of', value: ['champion'] },
    };
    const segment = await t.db.tenant(ws, (tx) =>
      createSegment(tx, { name: 'Counted', definition, actor: userActor }),
    );
    const counts = await t.db.tenant(ws, (tx) =>
      segmentMemberCounts(tx, [{ id: segment.id, definition }]),
    );
    expect(counts.get(segment.id)).toBe((await selects(definition)).length);
    expect(counts.get(segment.id)).toBe(2);
  });

  // -------------------------------------------------------------------------
  // The vocabulary
  // -------------------------------------------------------------------------

  it('lists the workspace’s own custom fields with their types', async () => {
    const fields = await t.db.tenant(ws, (tx) => segmentFields(tx));
    const byId = new Map(fields.map((f) => [f.id, f]));
    expect(byId.get('contact.company')?.type).toBe('text');
    expect(byId.get('activity.count')?.group).toBe('activity');
    const nps = byId.get('contact.custom.NPS');
    expect(nps, 'the workspace’s own custom field is missing from the vocabulary').toBeDefined();
    expect(nps?.type).toBe('number');
    expect(nps?.operators).toContain('gte');
    // Number (and yes/no) fields take the presence operators.
    expect(nps?.operators).toEqual(expect.arrayContaining(['is_empty', 'is_not_empty']));
    expect(await selects({ field: 'contact.custom.NPS', op: 'is_not_empty' })).toEqual([
      'ada',
      'bob',
    ]);
    expect(byId.get('contact.custom.Region')?.type).toBe('text');
    // The template stays, so an agent with no custom fields is still told the
    // shape exists rather than concluding it does not.
    expect(byId.has('contact.custom.<field>')).toBe(true);
  });
});

describe('instantParam', () => {
  /*
   * A date-time with no offset is UTC, matching the tenant transaction's
   * Postgres. `Date` reads that form in the process's time zone, so using
   * it directly could compile the same segment to different instants.
   */
  it('reads a date-time without an offset as UTC, whatever the process zone', () => {
    const zone = process.env.TZ;
    process.env.TZ = 'Europe/London';
    try {
      expect(instantParam('2026-06-01T09:00')).toBe('2026-06-01T09:00:00.000Z');
      expect(instantParam('2026-06-01 09:00:30.5')).toBe('2026-06-01T09:00:30.500Z');
      expect(instantParam('2026-06-01')).toBe('2026-06-01T00:00:00.000Z');
      expect(instantParam('2026-06-01T09:00+02:00')).toBe('2026-06-01T07:00:00.000Z');
      expect(instantParam('2026-06-01T09:00Z')).toBe('2026-06-01T09:00:00.000Z');
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });

  /*
   * The parser admits any form `Date.parse` reads, but `Date` reads
   * `June 1, 2026` or `2026/06/01` in the process's zone. Parsing must keep
   * UTC workers and local CLIs on the same instant, and refuse impossible
   * dates rather than rolling them over to the next month.
   */
  it.each(['UTC', 'Europe/London', 'America/Los_Angeles'])(
    'reads a zone-less date in any form as UTC, and refuses one that does not exist (TZ=%s)',
    (tz) => {
      const zone = process.env.TZ;
      process.env.TZ = tz;
      try {
        for (const form of ['June 1, 2026', '2026/06/01', '6/1/2026', '1 June 2026', '2026-06-01'])
          expect(instantParam(form), form).toBe('2026-06-01T00:00:00.000Z');
        expect(instantParam('June 1, 2026 09:30')).toBe('2026-06-01T09:30:00.000Z');
        expect(instantParam('March 2026')).toBe('2026-03-01T00:00:00.000Z');
        // A zone that is written is kept.
        expect(instantParam('June 1, 2026 PST')).toBe('2026-06-01T08:00:00.000Z');
        expect(instantParam('Mon, 01 Jun 2026 09:00:00 +0100')).toBe('2026-06-01T08:00:00.000Z');
        expect(instantParam('2026-06-01 09:00:00.123456')).toBe('2026-06-01T09:00:00.123456Z');
        for (const missing of ['2026-02-30', '2026-02-30T09:00', 'June 31, 2026', '2/30/2026'])
          expect(() => instantParam(missing), missing).toThrow(SegmentFilterError);
        expect(
          safeParseSegmentFilter({ field: 'contact.first_seen', op: 'after', value: '2026-02-30' })
            .ok,
        ).toBe(false);
        expect(
          safeParseSegmentFilter({
            field: 'contact.first_seen',
            op: 'after',
            value: 'June 1, 2026',
          }).ok,
        ).toBe(true);
      } finally {
        if (zone === undefined) delete process.env.TZ;
        else process.env.TZ = zone;
      }
    },
  );
});
