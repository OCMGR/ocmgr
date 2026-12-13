/**
 * Community parity (ADR 0036), through the engine's public reads.
 *
 * - **A segment is a set you can walk.** `segment` on the member list is the
 *   materialised membership — exactly the people `memberCount` counts, the
 *   hand-added ones included — and a segment named by name is the same set.
 * - **A filter on Members is the segment language, compiled once.** The same
 *   tree through `listMembers` and through `previewSegment` selects the same
 *   people, and a bad one is refused with the path of the problem.
 * - **The two sidebar presets are filters, not endpoints**, and on a fixture
 *   whose dates are known they select the people their names promise.
 */
import type {
  MessagePost,
  MessagePoster,
  MessagePostResult,
  MessageRef,
  ObservationField,
  SegmentFilter,
} from '@ocmgr/core';
import { SegmentFilterError } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { and, eq, inArray, type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// The web's own translation, not a copy of it: the thing under test is that the
// tree it builds selects what the table showed.
import {
  chipsToFilter,
  type MemberChips,
  memberTableFilter,
} from '../../../apps/web/src/lib/member-filter.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  activityTotals,
  addNote,
  addToSegment,
  BulkLimitError,
  classifyError,
  createRoutingRule,
  createSegment,
  createTag,
  deliver,
  exportMemberPages,
  getOrganisation,
  getSegment,
  getSegmentMemberStatus,
  ingest,
  listActivity,
  listDeliveries,
  listMemberIds,
  listMembers,
  listNotes,
  listOrganisations,
  MergeMembersConflictError,
  matchIdentities,
  membersToCsv,
  mergeMembers,
  PinnedLinkError,
  previewSegment,
  ReservedTagError,
  RoutingDestinationNotTeamError,
  RoutingTriggerError,
  rebuildOrganisations,
  recomputeProfiles,
  redactMember,
  refreshSegment,
  renderExport,
  SEGMENT_STATUS_TONES,
  SegmentStatusError,
  segmentStatus,
  setCustomField,
  setSegmentMemberStatus,
  setWorkspaceSettings,
  sweepSegmentRoutes,
  tagMember,
  tagMembers,
  unmergeLink,
  untagMember,
  updateRoutingRule,
  updateTag,
} from '../src/index.js';
import { organisationsForMember } from '../src/organisations.js';
import { observeGithubMembership } from './github-membership-fixture.js';

const DAY = 86_400_000;
const ago = (days: number): string => new Date(Date.now() - days * DAY).toISOString();

/**
 * Who is in the fixture, and when each of them was first and last seen.
 *
 * The dates are relative to now, so the two presets are asked about a real
 * calendar: "new this month" is everybody whose first account arrived since the
 * first of the month, and "recently inactive" is somebody seen in the previous
 * ninety days and not in the last thirty.
 */
const PEOPLE = [
  // Arrived today, still here.
  { id: 'nova', name: 'Nova Newcomer', first: 0, last: 0 },
  // A regular: a year old, seen this week.
  { id: 'rhea', name: 'Rhea Regular', first: 365, last: 2 },
  // Drifting: seen 45 days ago, not since.
  { id: 'dora', name: 'Dora Drifting', first: 400, last: 45 },
  // Gone: last seen 200 days ago — not "recently" anything.
  { id: 'gus', name: 'Gus Gone', first: 500, last: 200 },
  // Staff, on a verified team-domain address, seen yesterday.
  { id: 'sam', name: 'Sam Staff', first: 300, last: 1, email: 'sam@ourcompany.io' },
] as const;

/** Start of this calendar month, UTC — what "New this month" means. */
function monthStart(now = new Date()): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}

/** The two sidebar presets, exactly as `apps/web/src/lib/member-presets.ts` writes them. */
const NEW_THIS_MONTH = (): SegmentFilter => ({
  field: 'contact.first_seen',
  op: 'after',
  value: monthStart(),
});
const RECENTLY_INACTIVE: SegmentFilter = {
  all: [
    { field: 'contact.last_seen', op: 'within_last', value: { days: 90 } },
    { field: 'contact.last_seen', op: 'not_within_last', value: { days: 30 } },
  ],
};

describe.skipIf(databaseUrl() === null)('community parity: the member list', () => {
  let t: TestDatabase;
  let ws: string;
  const member = new Map<string, string>();

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const github = await seedConnection(tx, 'github');
      const run = await seedIngestRun(tx, github);
      const fragment = (
        externalId: string,
        field: ObservationField,
        value: string,
        observedAt: string,
        verified = false,
      ) => ({
        source: 'github' as const,
        connectionId: github,
        externalId,
        field,
        value,
        observedAt,
        verified,
        ingestRunId: run,
      });
      await ingest(tx, {
        connectionId: github,
        ingestRunId: run,
        fragments: PEOPLE.flatMap((p) => [
          fragment(p.id, 'name', p.name, ago(p.first)),
          fragment(p.id, 'handle', p.id, ago(p.last)),
          ...('email' in p ? [fragment(p.id, 'email', p.email, ago(p.last), true)] : []),
        ]),
        activities: [],
      });
      const rows = await tx.execute<{ external_id: string; member_id: string }>(
        sql`select external_id, member_id from identities`,
      );
      for (const r of rows.rows) member.set(r.external_id, r.member_id);
      await recomputeProfiles(tx, [...member.values()]);
      await setWorkspaceSettings(tx, { teamDomains: ['ourcompany.io'] });
      await tagMember(tx, { memberId: member.get('rhea') as string, tag: 'champion' });
    });
  });

  afterAll(async () => {
    await t?.close();
  });

  const ids = (names: readonly string[]) => names.map((n) => member.get(n) as string).sort();

  describe('segment', () => {
    it('returns exactly the segment’s members — the filter half and the hand-added half', async () => {
      await t.db.tenant(ws, async (tx) => {
        const segment = await createSegment(tx, {
          name: 'Champions',
          definition: {
            filter: { field: 'contact.tags', op: 'any_of', value: ['champion'] },
          },
        });
        // Gus matches nothing in the filter; somebody put him there by hand.
        await addToSegment(tx, { segment: segment.id, memberIds: [member.get('gus') as string] });
        const status = await segmentStatus(tx, segment.id);

        const byId = await listMembers(tx, { segment: segment.id });
        const byName = await listMembers(tx, { segment: 'champions' });
        expect(byId.members.map((m) => m.memberId).sort()).toEqual(ids(['rhea', 'gus']));
        expect(byName.members.map((m) => m.memberId).sort()).toEqual(ids(['rhea', 'gus']));
        // The count the segment reports is the count the table shows.
        expect(byId.total).toBe(status.memberCount);
        expect((await listMemberIds(tx, { segment: segment.id })).sort()).toEqual(
          ids(['rhea', 'gus']),
        );
        // …and it combines with everything else by AND.
        const community = await listMembers(tx, { segment: segment.id, query: 'Rhea' });
        expect(community.members.map((m) => m.memberId)).toEqual(ids(['rhea']));
      });
    });

    it('refuses a segment the workspace does not have, rather than answering everybody', async () => {
      await expect(
        t.db.tenant(ws, (tx) => listMembers(tx, { segment: 'No Such Segment' })),
      ).rejects.toThrow(/no segment/);
    });
  });

  describe('filter', () => {
    const TREE: SegmentFilter = {
      all: [
        { field: 'contact.is_team', op: 'is', value: false },
        { field: 'contact.last_seen', op: 'within_last', value: { days: 60 } },
      ],
    };

    it('selects exactly what preview_segment counts for the same tree', async () => {
      await t.db.tenant(ws, async (tx) => {
        const listed = await listMembers(tx, { filter: TREE, limit: 200 });
        const preview = await previewSegment(tx, { filter: TREE });
        expect(listed.total).toBe(preview.count);
        expect(listed.members.map((m) => m.memberId).sort()).toEqual(ids(['nova', 'rhea', 'dora']));
        expect((await listMemberIds(tx, { filter: TREE })).sort()).toEqual(
          ids(['nova', 'rhea', 'dora']),
        );
      });
    });

    it('is AND-ed with the chips, which keep their own meaning', async () => {
      await t.db.tenant(ws, async (tx) => {
        const listed = await listMembers(tx, { filter: TREE, tags: ['champion'] });
        expect(listed.members.map((m) => m.memberId)).toEqual(ids(['rhea']));
      });
    });

    it('refuses an invalid tree with the path of the problem', async () => {
      const bad = {
        all: [
          { field: 'contact.is_team', op: 'is', value: false },
          { field: 'contact.last_seen', op: 'contains', value: 'x' },
        ],
      };
      const err = await t.db
        .tenant(ws, (tx) => listMembers(tx, { filter: bad }))
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SegmentFilterError);
      expect((err as Error).message).toMatch(/all\[1\]\.op/);
    });
  });

  describe('sort: first_seen', () => {
    it('is newest first — the people whose earliest account arrived most recently', async () => {
      const page = await t.db.tenant(ws, (tx) => listMembers(tx, { sort: 'first_seen' }));
      expect(page.sort).toBe('first_seen');
      expect(page.members.map((m) => m.memberId)).toEqual(
        ['nova', 'sam', 'rhea', 'dora', 'gus'].map((n) => member.get(n)),
      );
    });
  });

  describe('the sidebar presets', () => {
    it('“New this month” is everybody whose first account arrived since the first', async () => {
      const page = await t.db.tenant(ws, (tx) =>
        listMembers(tx, { filter: NEW_THIS_MONTH(), team: false }),
      );
      expect(page.members.map((m) => m.memberId)).toEqual(ids(['nova']));
    });

    it('“Recently inactive” is active in the previous ninety days and not the last thirty', async () => {
      const page = await t.db.tenant(ws, (tx) =>
        listMembers(tx, { filter: RECENTLY_INACTIVE, team: false }),
      );
      expect(page.members.map((m) => m.memberId)).toEqual(ids(['dora']));
    });
  });
});

/**
 * **Save as segment** saves what the table shows.
 *
 * The Members chips reach the table as legacy `/v1/members` parameters and
 * reach a saved segment through `chipsToFilter`, beside `memberListFilters`
 * and `legacyToFilter`. The tree must select the same people as the table.
 * Separate EXISTS conditions for `organisation.kind` and `organisation.name`
 * would admit a member of another GitHub org with an address at a domain
 * whose derived name matches (`acme.io` is "Acme"). Both conditions must name
 * one organisation. The function under test is the web's own, imported
 * rather than copied.
 */
describe.skipIf(databaseUrl() === null)('community parity: Save as segment', () => {
  let t: TestDatabase;
  let ws: string;
  let segmentId: string;
  let acmeOrgId: string;
  const member = new Map<string, string>();

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const person = async (
        kind: 'github' | 'slack',
        org: string | undefined,
        who: string,
        name: string,
        lastSeenDaysAgo: number,
        email?: string,
      ) => {
        const connection = await seedConnection(tx, kind);
        if (org !== undefined) {
          await tx
            .update(schema.connections)
            .set({ config: { org } })
            .where(sql`id = ${connection}::uuid`);
        }
        const run = await seedIngestRun(tx, connection);
        const at = (field: ObservationField, value: string, verified = false) => ({
          source: kind,
          connectionId: connection,
          externalId: who,
          field,
          value,
          observedAt: ago(lastSeenDaysAgo),
          verified,
          ingestRunId: run,
        });
        await ingest(tx, {
          connectionId: connection,
          ingestRunId: run,
          fragments: [
            at('name', name),
            at('handle', who),
            ...(org === undefined ? [] : [at('github_org', org, true)]),
            ...(email === undefined ? [] : [at('email', email, true)]),
          ],
          activities: [],
        });
      };
      // In the `acme` GitHub org, and nowhere else.
      await person('github', 'acme', 'ada', 'Ada Lovelace', 3);
      // In the `widgets` GitHub org, with an address at acme.io — whose
      // derived organisation is called "Acme".
      await person('github', 'widgets', 'bo', 'Bo Widget', 10, 'bo@acme.io');
      // On Slack, at acme.io, long quiet.
      await person('slack', undefined, 'cy', 'Cy Slack', 120, 'cy@acme.io');
      // One hour on either side of the rolling 90-day cutoff.
      await person('slack', undefined, 'inside', 'Still active', 90 - 1 / 24);
      await person('slack', undefined, 'outside', 'Just expired', 90 + 1 / 24);
      // Staff, in the acme org too.
      await person('github', 'acme', 'sam', 'Sam Staff', 1, 'sam@ourcompany.io');
      const rows = await tx.execute<{ external_id: string; member_id: string }>(
        sql`select external_id, member_id from identities`,
      );
      for (const r of rows.rows) member.set(r.external_id, r.member_id);
      await recomputeProfiles(tx, [...member.values()]);
      await setWorkspaceSettings(tx, { teamDomains: ['ourcompany.io'] });
      await rebuildOrganisations(tx);
      await tagMember(tx, { memberId: member.get('ada') as string, tag: 'champion' });
      await tagMember(tx, { memberId: member.get('cy') as string, tag: 'champion' });
      const segment = await createSegment(tx, {
        name: 'Hand-picked',
        definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['champion'] } },
      });
      await addToSegment(tx, { segment: segment.id, memberIds: [member.get('bo') as string] });
      segmentId = segment.id;
      const [acme] = await tx
        .select({ id: schema.organisations.id })
        .from(schema.organisations)
        .where(sql`key = 'github:acme'`);
      acmeOrgId = acme?.id as string;
    });
  });

  afterAll(async () => {
    await t?.close();
  });

  /** The chips as the Members screen hands them to the table (`Members.tsx`). */
  const tableOptions = (chips: MemberChips) => ({
    ...(chips.q !== undefined ? { query: chips.q } : {}),
    ...(chips.source !== undefined ? { source: chips.source as 'github' } : {}),
    ...(chips.organisation !== undefined ? { organisation: chips.organisation } : {}),
    ...(chips.tag !== undefined ? { tags: [chips.tag] } : {}),
    // Absent means the default, and the default is the community.
    ...(chips.team === true ? {} : { team: false }),
    ...memberTableFilter(chips.seen, undefined),
    ...(chips.segment !== undefined ? { segment: chips.segment } : {}),
    limit: 200,
  });

  it('keeps the same identities across Active 90d, export, preview and saved membership', async () => {
    const chips = { source: 'slack', seen: 90 };
    const options = tableOptions(chips);
    const expected = [member.get('inside')];
    const pages = exportMemberPages((fn) => t.db.tenant(ws, fn), options);
    const csv = renderExport(pages, {
      format: 'csv',
      workspaceId: ws,
      subject: 'members',
      csv: membersToCsv,
    });
    let content = '';
    for await (const chunk of csv) content += chunk.text;
    expect(
      content
        .trimEnd()
        .split('\n')
        .slice(1)
        .map((row) => row.split(',')[0]),
    ).toEqual(expected);
    await t.db.tenant(ws, async (tx) => {
      const table = await listMembers(tx, options);
      expect(table.members.map((m) => m.memberId)).toEqual(expected);
      const definition = { filter: chipsToFilter(chips, undefined) as SegmentFilter };
      const preview = await previewSegment(tx, definition, { limit: 200, team: false });
      expect(preview.sample.map((m) => m.memberId)).toEqual(expected);
      const saved = await createSegment(tx, { name: 'Active on Slack', definition });
      const members = await listMembers(tx, { segment: saved.id, limit: 200 });
      expect(members.members.map((m) => m.memberId)).toEqual(expected);
    });
  });

  const CHIPS: [string, () => MemberChips][] = [
    ['the default', () => ({})],
    ['a GitHub organisation', () => ({ organisation: 'github:acme' })],
    ['a GitHub organisation, team included', () => ({ organisation: 'github:acme', team: true })],
    ['another GitHub organisation', () => ({ organisation: 'github:widgets' })],
    ['an email domain', () => ({ organisation: 'domain:acme.io' })],
    ['an email domain, spelled with capitals', () => ({ organisation: 'domain:Acme.io' })],
    ['an organisation by id, as a pasted link carries it', () => ({ organisation: acmeOrgId })],
    ['a source', () => ({ source: 'slack' })],
    ['a tag', () => ({ tag: 'champion' })],
    ['the search box', () => ({ q: 'Lovelace' })],
    ['the activity window', () => ({ seen: 30 })],
    ['a segment', () => ({ segment: segmentId })],
    ['several at once', () => ({ organisation: 'domain:acme.io', tag: 'champion', seen: 365 })],
  ];

  it.each(CHIPS)('saves exactly what the table showed: %s', async (_label, chips) => {
    await t.db.tenant(ws, async (tx) => {
      const shown = await listMembers(tx, tableOptions(chips()));
      const tree = chipsToFilter(chips(), undefined);
      expect(tree, 'every case here narrows the list').not.toBeNull();
      const saved = await previewSegment(
        tx,
        { filter: tree as SegmentFilter },
        { limit: 200, team: chips().team === true },
      );
      expect(saved.count).toBe(shown.total);
      expect(saved.sample.map((m) => m.memberId).sort()).toEqual(
        shown.members.map((m) => m.memberId).sort(),
      );
      const segment = await createSegment(tx, {
        name: `Saved ${_label}`,
        definition: { filter: tree as SegmentFilter },
      });
      const materialised = await listMembers(tx, { segment: segment.id, limit: 200 });
      expect(materialised.members.map((m) => m.memberId).sort()).toEqual(
        shown.members.map((m) => m.memberId).sort(),
      );
    });
  });
});

/**
 * Staff are excluded from Organisations by default.
 *
 * Acme has one of the community and one of the customer's own staff (tagged
 * `team`); the customer's own domain has only staff. The community view counts
 * one person at Acme and does not list the customer's own company at all; the
 * everybody view is the materialised row.
 */
describe.skipIf(databaseUrl() === null)('community parity: organisations', () => {
  let t: TestDatabase;
  let ws: string;

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const github = await seedConnection(tx, 'github');
      const run = await seedIngestRun(tx, github);
      const at = (externalId: string, field: ObservationField, value: string) => ({
        source: 'github' as const,
        connectionId: github,
        externalId,
        field,
        value,
        observedAt: ago(3),
        verified: field === 'email',
        ingestRunId: run,
      });
      await ingest(tx, {
        connectionId: github,
        ingestRunId: run,
        fragments: [
          at('ana', 'name', 'Ana Customer'),
          at('ana', 'email', 'ana@acme.io'),
          at('ted', 'name', 'Ted Staff-at-Acme'),
          at('ted', 'email', 'ted@acme.io'),
          at('olu', 'name', 'Olu Ours'),
          at('olu', 'email', 'olu@ourcompany.io'),
        ],
        activities: [],
      });
      // One more, in a GitHub org — the derivation the next test takes away.
      const orgConnection = await seedConnection(tx, 'github');
      await tx.execute(
        sql`update connections set config = '{"org":"lattice"}'::jsonb where id = ${orgConnection}::uuid`,
      );
      const orgRun = await seedIngestRun(tx, orgConnection);
      await ingest(tx, {
        connectionId: orgConnection,
        ingestRunId: orgRun,
        fragments: [
          {
            source: 'github' as const,
            connectionId: orgConnection,
            externalId: 'lu',
            field: 'name',
            value: 'Lu Lattice',
            observedAt: ago(3),
            verified: false,
            ingestRunId: orgRun,
          },
        ],
        activities: [],
      });
      await observeGithubMembership(tx, orgConnection);
      const rows = await tx.execute<{ external_id: string; member_id: string }>(
        sql`select external_id, member_id from identities`,
      );
      const ids = new Map(rows.rows.map((r) => [r.external_id, r.member_id]));
      await recomputeProfiles(tx, [...ids.values()]);
      await setWorkspaceSettings(tx, { teamDomains: ['ourcompany.io'] });
      // A contractor who works at Acme and is on our team: the tag says so.
      await tagMember(tx, { memberId: ids.get('ted') as string, tag: 'team' });
      await rebuildOrganisations(tx);
    });
  });

  afterAll(async () => {
    await t?.close();
  });

  it('leaves staff out of every count, and staff-only organisations out of the list', async () => {
    const community = await t.db.tenant(ws, (tx) => listOrganisations(tx, { team: false }));
    const byKey = new Map(community.organisations.map((o) => [o.key, o]));
    expect(byKey.get('domain:acme.io')?.members).toBe(1);
    expect(byKey.get('domain:acme.io')?.sources).toEqual({ github: 1 });
    expect(byKey.has('domain:ourcompany.io')).toBe(false);
    expect([...byKey.keys()].sort()).toEqual(['domain:acme.io', 'github:lattice']);
    expect(community.total).toBe(2);
  });

  it('includes them when asked, which is the materialised row', async () => {
    const everybody = await t.db.tenant(ws, (tx) => listOrganisations(tx, {}));
    const byKey = new Map(everybody.organisations.map((o) => [o.key, o]));
    expect(byKey.get('domain:acme.io')?.members).toBe(2);
    expect(byKey.get('domain:ourcompany.io')?.members).toBe(1);
    expect(everybody.total).toBe(3);
  });

  it('scopes the organisation page’s summary the same way', async () => {
    const scoped = await t.db.tenant(ws, (tx) =>
      getOrganisation(tx, 'domain:acme.io', { team: false }),
    );
    expect(scoped.members).toBe(1);
    expect(scoped.peopleTotal).toBe(1);
    expect(scoped.people.map((p) => p.name)).toEqual(['Ana Customer']);
    const all = await t.db.tenant(ws, (tx) => getOrganisation(tx, 'domain:acme.io'));
    expect(all.members).toBe(1);
    expect(all.peopleTotal).toBe(2);
  });

  it('counts the community, not staff, on the member page’s organisations', async () => {
    const listed = await t.db.tenant(ws, async (tx) => {
      const [ana] = (
        await tx.execute<{ member_id: string }>(
          sql`select member_id from identities where external_id = 'ana'`,
        )
      ).rows;
      return organisationsForMember(tx, ana?.member_id as string);
    });
    expect(listed.find((o) => o.key === 'domain:acme.io')?.members).toBe(1);
  });

  it('recounts only the organisation the page is about', async () => {
    /*
     * The page's community summary carries the organisation's id inside
     * its member subquery, so the aggregate is over one organisation's
     * members whatever the planner decides.
     */
    const dialect = new PgDialect();
    const statements: { sql: string; params: unknown[] }[] = [];
    const { acme, scoped } = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .select({ id: schema.organisations.id })
        .from(schema.organisations)
        .where(sql`key = 'domain:acme.io'`);
      const recording = new Proxy(tx, {
        get(target, prop) {
          const value = Reflect.get(target, prop);
          if (prop !== 'execute') return typeof value === 'function' ? value.bind(target) : value;
          return (query: SQL) => {
            statements.push(dialect.sqlToQuery(query));
            return target.execute(query);
          };
        },
      });
      const scoped = await getOrganisation(recording, 'domain:acme.io', { team: false });
      return { acme: row?.id as string, scoped };
    });
    expect(scoped.members).toBe(1);
    const recount = statements.find((q) => q.sql.includes('om_c as'));
    expect(recount, 'the community recount').toBeDefined();
    const cte = recount?.sql.slice(recount.sql.indexOf('om_c as'), recount.sql.indexOf('agg as'));
    const bound = cte?.match(/omc\.organisation_id = \$(\d+)/);
    expect(bound, 'the member subquery is filtered to one organisation').not.toBeNull();
    expect(recount?.params[Number(bound?.[1]) - 1]).toBe(acme);
  });

  it('keeps an organisation somebody wrote a note about when its last member leaves', async () => {
    const orgId = await t.db.tenant(ws, async (tx) => {
      const org = await getOrganisation(tx, 'github:lattice');
      const note = await addNote(
        tx,
        { targetType: 'organisation', targetId: org.id, body: 'A partner.', requestId: 'n1' },
        { type: 'user', id: 'u1' },
      );
      expect(note.targetType).toBe('organisation');
      const listed = await listNotes(tx, { targetType: 'organisation', targetId: org.id });
      expect(listed.notes.map((n) => n.body)).toEqual(['A partner.']);
      // The connection stops naming the org: the derivation no longer produces
      // it, and the rebuild would dissolve the row out from under the note.
      await tx.execute(
        sql`update connections set config = '{}'::jsonb where config->>'org' = 'lattice'`,
      );
      await rebuildOrganisations(tx);
      return org.id;
    });
    const kept = await t.db.tenant(ws, (tx) => getOrganisation(tx, orgId));
    expect(kept.members).toBe(0);
  });
});

/**
 * Activity triage and bulk tagging.
 *
 * The needs-reply filter is the marker's rule said in SQL, so the test is that
 * the two agree on every row. The title filter is the segment field's
 * predicate, so the test is the one ADR 0007 cares about: a word that is only
 * in what somebody *said* is never found.
 */
describe.skipIf(databaseUrl() === null)('community parity: activity and bulk', () => {
  let t: TestDatabase;
  let ws: string;
  let slack: string;
  const member = new Map<string, string>();
  const identity = new Map<string, string>();

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      slack = await seedConnection(tx, 'slack');
      const run = await seedIngestRun(tx, slack);
      const at = (externalId: string, field: ObservationField, value: string) => ({
        source: 'slack' as const,
        connectionId: slack,
        externalId,
        field,
        value,
        observedAt: ago(20),
        verified: false,
        ingestRunId: run,
      });
      await ingest(tx, {
        connectionId: slack,
        ingestRunId: run,
        fragments: [
          at('U1', 'name', 'Quinn Questioner'),
          at('U2', 'name', 'Ari Answerer'),
          at('U3', 'name', 'Tess Team'),
        ],
        activities: [],
      });
      const rows = await tx.execute<{ id: string; external_id: string; member_id: string }>(
        sql`select id, external_id, member_id from identities`,
      );
      for (const r of rows.rows) {
        member.set(r.external_id, r.member_id);
        identity.set(r.external_id, r.id);
      }
      await tagMember(tx, { memberId: member.get('U3') as string, tag: 'team' });
      const event = (
        who: string,
        externalId: string,
        daysAgo: number,
        thread: string,
        payload: Record<string, unknown>,
        type = 'message',
      ) => ({
        connectionId: slack,
        externalId,
        identityId: identity.get(who) as string,
        type,
        occurredAt: new Date(Date.now() - daysAgo * DAY),
        ref: '#support',
        threadRef: thread,
        payload,
      });
      await tx.insert(schema.activityEvents).values([
        // Unanswered, from the community, old enough: needs a reply.
        event('U1', 'q1', 5, 'slack:C1:1', { title: 'Webhook retries' }),
        // Answered: somebody replied after it.
        event('U1', 'q2', 5, 'slack:C1:2', { title: 'Rate limits' }),
        event('U2', 'a2', 4, 'slack:C1:2', {}),
        // Unanswered but from the team: not "needs a reply".
        event('U3', 'q3', 5, 'slack:C1:3', {}),
        // Unanswered but inside the reply window.
        event('U1', 'q4', 0, 'slack:C1:4', {}),
        // A word that is only in what somebody said, never in a title.
        event('U2', 'm5', 3, 'slack:C1:5', {
          title: 'Onboarding',
          text: 'how do I deploy kubernetes',
        }),
      ]);
    });
  });

  afterAll(async () => {
    await t?.close();
  });

  it('needs_reply returns exactly the rows the marker flags', async () => {
    await t.db.tenant(ws, async (tx) => {
      const everything = await listActivity(tx, { include: ['status'], limit: 200 });
      const flagged = everything.events.filter((e) => e.needsReply === true).map((e) => e.id);
      // The unanswered question and the lone Onboarding message; not the
      // answered one, not the team's, not the one inside the reply window.
      expect(flagged).toHaveLength(2);
      const filtered = await listActivity(tx, { needsReply: true, limit: 200 });
      expect(filtered.events.map((e) => e.id).sort()).toEqual([...flagged].sort());
      const rest = await listActivity(tx, { needsReply: false, limit: 200 });
      expect(rest.events.length).toBe(everything.events.length - flagged.length);
      const totals = await activityTotals(tx, { needsReply: true });
      expect(totals.total).toBe(2);
    });
  });

  it('a segment’s needs_reply and the feed agree on a question exactly at the reply window', async () => {
    /*
     * Both the feed and the segment require more than reply_sla_hours to
     * have passed. `now()` is the transaction's start, so a question exactly
     * as old as the window hits the boundary; the rows are rolled back
     * afterwards.
     */
    const rollback = new Error('rollback');
    await expect(
      t.db.tenant(ws, async (tx) => {
        const [edge] = await tx
          .insert(schema.activityEvents)
          .values({
            connectionId: slack,
            externalId: 'q-edge',
            identityId: identity.get('U1') as string,
            type: 'message',
            occurredAt: sql`now() - make_interval(hours => coalesce(
              (select reply_sla_hours from workspace_settings), 4))`,
            ref: '#edge',
            threadRef: 'slack:C1:edge',
            payload: {},
          })
          .returning({ id: schema.activityEvents.id });
        const feed = await listActivity(tx, { needsReply: true, limit: 200 });
        expect(feed.events.map((e) => e.id)).not.toContain(edge?.id);
        const segment = await previewSegment(
          tx,
          {
            filter: {
              field: 'activity.count',
              op: 'gte',
              value: 1,
              where: { needs_reply: true, channel: 'edge' },
            },
          },
          { limit: 200 },
        );
        expect(segment.sample).toEqual([]);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });

  it('title matches titles and never message text', async () => {
    await t.db.tenant(ws, async (tx) => {
      const byTitle = await listActivity(tx, { title: 'onboard' });
      expect(byTitle.events.map((e) => e.title)).toEqual(['Onboarding']);
      // "kubernetes" is in the body of that same row, and only there.
      const byWords = await listActivity(tx, { title: 'kubernetes' });
      expect(byWords.events).toEqual([]);
      // A LIKE metacharacter is a character, not a wildcard.
      expect((await listActivity(tx, { title: '%' })).events).toEqual([]);
    });
  });

  it('title selects the same people the segment field does, escape and all', async () => {
    /*
     * The feed's filter and `activity.title contains` share one helper:
     * a segment saved from the words in the feed's box must hold exactly
     * the people whose rows the feed shows.
     */
    await t.db.tenant(ws, async (tx) => {
      for (const words of ['onboard', 'RETRIES', 'kubernetes', '%', 'r_te']) {
        const feed = await listActivity(tx, { title: words, limit: 200 });
        const segment = await previewSegment(
          tx,
          { filter: { field: 'activity.title', op: 'contains', value: words } },
          { limit: 200 },
        );
        expect(
          segment.sample.map((m) => m.memberId).sort(),
          `"${words}" in the feed and in the segment language`,
        ).toEqual([...new Set(feed.events.map((e) => e.memberId))].sort());
      }
    });
  });

  it('team is a tri-state: community, everyone, team alone', async () => {
    await t.db.tenant(ws, async (tx) => {
      const community = await listActivity(tx, { team: false, limit: 200 });
      const everyone = await listActivity(tx, { limit: 200 });
      const team = await listActivity(tx, { team: true, limit: 200 });
      expect(team.events.map((e) => e.memberId)).toEqual([member.get('U3')]);
      expect(community.events.length + team.events.length).toBe(everyone.events.length);
    });
  });

  describe('tag_members', () => {
    it('tags 500 people with 500 audit rows, and refuses 501 with the count', async () => {
      const ids = await t.db.tenant(ws, async (tx) => {
        const conn = await seedConnection(tx, 'github');
        const out: string[] = [];
        for (let n = 0; n < 501; n += 1) out.push((await seedIdentity(tx, conn)).memberId);
        return out;
      });
      const err = await t.db
        .tenant(ws, (tx) => tagMembers(tx, { memberIds: ids, tag: 'cohort' }))
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(BulkLimitError);
      expect((err as Error).message).toMatch(/501/);
      const first500 = ids.slice(0, 500);
      const result = await t.db.tenant(ws, (tx) =>
        tagMembers(tx, { memberIds: first500, tag: 'cohort', actor: { type: 'user', id: 'u1' } }),
      );
      expect(result.changed).toBe(500);
      expect(result.auditIds).toHaveLength(500);
      const audited = await t.db.tenant(ws, (tx) =>
        tx.execute<{ n: number }>(
          sql`select count(*)::int as n from audit_events where action = 'tag.added' and subjects->>'name' = 'cohort'`,
        ),
      );
      expect(audited.rows[0]?.n).toBe(500);
      // Idempotent, and still one row per member: the trail says nothing changed.
      const again = await t.db.tenant(ws, (tx) =>
        tagMembers(tx, { memberIds: first500.slice(0, 10), tag: 'cohort' }),
      );
      expect(again.changed).toBe(0);
      expect(again.unchanged).toBe(10);
      expect(again.auditIds).toHaveLength(10);
      const off = await t.db.tenant(ws, (tx) =>
        tagMembers(tx, { memberIds: first500.slice(0, 5), tag: 'cohort', remove: true }),
      );
      expect(off.action).toBe('removed');
      expect(off.changed).toBe(5);
    });
  });
});

/** A Slack that records instead of posting — the routing suite's own double, smaller. */
class RecordedSlack implements MessagePoster {
  readonly posts: MessagePost[] = [];
  async openDirectMessage(userId: string): Promise<string> {
    return `D${userId.slice(1)}`;
  }
  async post(post: MessagePost): Promise<MessagePostResult> {
    this.posts.push(post);
    return { channelId: post.channelId, ts: `171.${this.posts.length}` };
  }
  async update(_ref: MessageRef, _post: MessagePost): Promise<void> {}
}

/**
 * Statuses, segment routing, custom fields on the table and tags,
 * on one small community.
 */
describe.skipIf(databaseUrl() === null)('community parity: statuses and segment routing', () => {
  let t: TestDatabase;
  let ws: string;
  let slack: string;
  const member = new Map<string, string>();

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      slack = await seedConnection(tx, 'slack');
      const run = await seedIngestRun(tx, slack);
      const at = (externalId: string, field: ObservationField, value: string) => ({
        source: 'slack' as const,
        connectionId: slack,
        externalId,
        field,
        value,
        observedAt: ago(5),
        verified: false,
        ingestRunId: run,
      });
      await ingest(tx, {
        connectionId: slack,
        ingestRunId: run,
        fragments: [
          at('UFAYE01', 'name', 'Faye Filter'),
          at('UHAL002', 'name', 'Hal Hand'),
          at('USOL003', 'name', 'Sol Staff'),
          at('UCODY04', 'name', 'Cody Community'),
        ],
        activities: [],
      });
      const rows = await tx.execute<{ external_id: string; member_id: string }>(
        sql`select external_id, member_id from identities`,
      );
      for (const r of rows.rows) member.set(r.external_id, r.member_id);
      await recomputeProfiles(tx, [...member.values()]);
      await tagMember(tx, { memberId: member.get('UFAYE01') as string, tag: 'champion' });
      await tagMember(tx, { memberId: member.get('USOL003') as string, tag: 'team' });
    });
  });

  afterAll(async () => {
    await t?.close();
  });

  describe('statuses (decision 6)', () => {
    const VOCABULARY = [
      { key: 'contacted', label: 'Contacted', tone: 'accent' as const },
      { key: 'done', label: 'Done', tone: 'healthy' as const },
    ];

    it('refuses a vocabulary that is not one', async () => {
      await t.db.tenant(ws, async (tx) => {
        const bad = [
          [{ key: 'x', label: 'X', tone: 'pink' }],
          [
            { key: 'x', label: 'X', tone: 'muted' },
            { key: 'x', label: 'Again', tone: 'muted' },
          ],
          Array.from({ length: 9 }, (_, n) => ({ key: `k${n}`, label: `K${n}`, tone: 'muted' })),
          [{ key: 'Has Space', label: 'X', tone: 'muted' }],
        ];
        for (const statuses of bad) {
          await expect(
            createSegment(tx, { name: `bad-${Math.random()}`, statuses: statuses as never }),
          ).rejects.toBeInstanceOf(SegmentStatusError);
        }
      });
    });

    it('refuses a status outside the vocabulary, and every tone is one of the four', async () => {
      await t.db.tenant(ws, async (tx) => {
        const segment = await createSegment(tx, {
          name: 'Champions',
          definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['champion'] } },
          statuses: VOCABULARY,
        });
        expect(segment.statuses.map((s) => s.tone)).toEqual(['accent', 'healthy']);
        for (const s of segment.statuses) expect(SEGMENT_STATUS_TONES).toContain(s.tone);
        await expect(
          setSegmentMemberStatus(tx, {
            segment: segment.id,
            memberId: member.get('UFAYE01') as string,
            status: 'lost',
          }),
        ).rejects.toBeInstanceOf(SegmentStatusError);
      });
    });

    it('sets one on a filter-added member without pinning them in, and it survives a re-evaluation', async () => {
      await t.db.tenant(ws, async (tx) => {
        const segment = await getSegment(tx, 'Champions');
        const faye = member.get('UFAYE01') as string;
        await setSegmentMemberStatus(tx, {
          segment: segment.id,
          memberId: faye,
          status: 'contacted',
        });
        // Still a filter member: nothing was added to the explicit list.
        expect((await segmentStatus(tx, segment.id)).explicitCount).toBe(0);
        await refreshSegment(tx, segment.id);
        expect(
          (await getSegmentMemberStatus(tx, { segment: segment.id, memberId: faye })).status,
        ).toBe('contacted');
        const listed = await listMembers(tx, {
          segment: segment.id,
          include: ['status'],
          segmentStatus: 'contacted',
        });
        expect(listed.members.map((m) => [m.memberId, m.segmentStatus])).toEqual([
          [faye, 'contacted'],
        ]);
      });
    });

    it('clears nothing, and adds nobody, for people outside the segment', async () => {
      /*
       * Setting a status on somebody outside a segment adds them explicitly,
       * because "put them in the list as contacted" is a thing people do.
       * Clearing a status must not add them to the segment.
       */
      await t.db.tenant(ws, async (tx) => {
        const segment = await getSegment(tx, 'Champions');
        const cody = member.get('UCODY04') as string;
        const before = await segmentStatus(tx, segment.id);
        const one = await setSegmentMemberStatus(tx, {
          segment: segment.id,
          memberId: cody,
          status: null,
        });
        expect(one.status).toBeNull();
        const many = await setSegmentMemberStatus(tx, {
          segment: segment.id,
          memberIds: [cody],
          status: null,
        });
        expect(many.changed).toBe(0);
        const after = await segmentStatus(tx, segment.id);
        expect(after.explicitCount).toBe(before.explicitCount);
        expect(after.memberCount).toBe(before.memberCount);
        expect(
          (await listMembers(tx, { segment: segment.id })).members.map((m) => m.memberId),
        ).not.toContain(cody);
      });
    });

    it('refuses a status filter with no segment to read it in', async () => {
      /*
       * A status is a member's status *in one segment*, so `segment_status`
       * requires `segment`: silently ignoring it would return everybody
       * instead of the people marked "contacted".
       */
      await t.db.tenant(ws, async (tx) => {
        const refused = await listMembers(tx, { segmentStatus: 'contacted' }).then(
          () => null,
          (error: unknown) => error,
        );
        expect(refused).toBeInstanceOf(SegmentStatusError);
        expect(classifyError(refused).code).toBe('USAGE');
        // Blank is no status filter at all, as it is with a segment.
        await expect(listMembers(tx, { segmentStatus: ' ' })).resolves.toBeDefined();
      });
    });

    it('sets one in bulk, adding people who were not in it explicitly', async () => {
      await t.db.tenant(ws, async (tx) => {
        const result = await setSegmentMemberStatus(tx, {
          segment: 'Champions',
          memberIds: [member.get('UFAYE01') as string, member.get('UHAL002') as string],
          status: 'done',
        });
        expect(result.changed).toBe(2);
        const status = await segmentStatus(tx, 'Champions');
        expect(status.explicitCount).toBe(1);
        expect(status.memberCount).toBe(2);
      });
    });
  });

  describe('segment routing (decision 9)', () => {
    let ruleId: string;

    it('refuses a segment rule that names a source, or a source rule that names a segment', async () => {
      await t.db.tenant(ws, async (tx) => {
        await expect(
          createRoutingRule(tx, {
            name: 'both',
            source: 'github',
            eventTypes: ['segment.entered'],
            filter: { segment: 'Champions' },
            destinationConnectionId: slack,
            destinationChannelId: 'C1',
          }),
        ).rejects.toBeInstanceOf(RoutingTriggerError);
        await expect(
          createRoutingRule(tx, {
            name: 'source with a segment',
            source: 'github',
            filter: { segment: 'Champions' },
            destinationConnectionId: slack,
            destinationChannelId: 'C1',
          }),
        ).rejects.toBeInstanceOf(RoutingTriggerError);
      });
    });

    it('a DM destination must be the team', async () => {
      await t.db.tenant(ws, async (tx) => {
        await expect(
          createRoutingRule(tx, {
            name: 'DM a community member',
            eventTypes: ['segment.entered'],
            filter: { segment: 'Champions' },
            destinationConnectionId: slack,
            destinationUserId: 'UCODY04',
          }),
        ).rejects.toBeInstanceOf(RoutingDestinationNotTeamError);
      });
    });

    it('entering a segment posts one card, and leaving posts one, never message text', async () => {
      ruleId = await t.db.tenant(ws, async (tx) => {
        const rule = await createRoutingRule(tx, {
          name: 'Champions → #community',
          eventTypes: ['segment.entered', 'segment.left'],
          filter: { segment: 'Champions' },
          destinationConnectionId: slack,
          destinationChannelId: 'C0COMMUNITY',
        });
        expect(rule.segment?.name).toBe('Champions');
        expect(rule.source).toBeUndefined();
        return rule.id;
      });
      const slackDouble = new RecordedSlack();
      // Cody becomes a champion: one transition in.
      const cody = member.get('UCODY04') as string;
      await t.db.tenant(ws, (tx) => tagMember(tx, { memberId: cody, tag: 'champion' }));
      const entered = await t.db.tenant(ws, (tx) => sweepSegmentRoutes(tx));
      expect(entered.filter((d) => d.ruleId === ruleId)).toHaveLength(1);
      // A second sweep finds it already made.
      expect(await t.db.tenant(ws, (tx) => sweepSegmentRoutes(tx))).toEqual([]);
      for (const d of entered)
        await deliver(t.db, ws, d.deliveryId, { connectionId: slack, poster: slackDouble });
      expect(slackDouble.posts).toHaveLength(1);
      const card = JSON.stringify(slackDouble.posts[0]);
      expect(card).toContain('Cody Community');
      expect(card).toContain('Champions');
      expect(card).toContain('entered the segment');

      await t.db.tenant(ws, (tx) => untagMember(tx, { memberId: cody, tag: 'champion' }));
      const left = await t.db.tenant(ws, (tx) => sweepSegmentRoutes(tx));
      expect(left).toHaveLength(1);
      for (const d of left)
        await deliver(t.db, ws, d.deliveryId, { connectionId: slack, poster: slackDouble });
      expect(slackDouble.posts).toHaveLength(2);
      expect(JSON.stringify(slackDouble.posts[1])).toContain('left the segment');

      // The deliveries are readable, and name the segment rather than an activity.
      const deliveries = await t.db.tenant(ws, (tx) => listDeliveries(tx, { ruleId }));
      expect(deliveries.deliveries.map((d) => d.segment?.transition).sort()).toEqual([
        'entered',
        'left',
      ]);
      expect(deliveries.deliveries.every((d) => d.activityId === undefined)).toBe(true);

      // Each card's `routing.delivered` names the transition it was about, beside
      // (not in place of) its own envelope id.
      const announced = await t.db.tenant(ws, async (tx) =>
        (
          await tx.execute<{ payload: Record<string, unknown> }>(
            sql`select payload from outbound_events where topic = 'routing.delivered'`,
          )
        ).rows.map((r) => r.payload),
      );
      for (const d of deliveries.deliveries) {
        const event = announced.find((p) => p.delivery_id === d.id);
        expect(event?.segment_event_id).toBe(d.segment?.eventId);
        expect(event?.event_id).not.toBe(d.segment?.eventId);
      }
    });

    it('leaves the team out by default', async () => {
      await t.db.tenant(ws, (tx) =>
        tagMember(tx, { memberId: member.get('USOL003') as string, tag: 'champion' }),
      );
      expect(await t.db.tenant(ws, (tx) => sweepSegmentRoutes(tx))).toEqual([]);
    });

    it('posts nothing about somebody merged away or erased before the sweep', async () => {
      /*
       * The sweep reads transitions up to a day old, and a member can stop
       * being one inside that window. A card about a tombstone names a
       * member nobody can open; a card about somebody erased puts a person
       * who asked to be forgotten into a channel. The sweep requires the
       * member to be active and not erased when it makes the delivery.
       *
       * The test creates its own segment and rule so it runs independently.
       * It also requires a post about the survivor, so an empty sweep fails.
       */
      const own = await t.db.tenant(ws, async (tx) => {
        await createTag(tx, { name: 'sweep-check' });
        await createSegment(tx, {
          name: 'Sweep check',
          definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['sweep-check'] } },
        });
        return createRoutingRule(tx, {
          name: 'Sweep check → #sweep-check',
          eventTypes: ['segment.entered'],
          filter: { segment: 'Sweep check' },
          destinationConnectionId: slack,
          destinationChannelId: 'C0SWEEPCHECK',
        });
      });
      const [kept, gone, erased] = await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx, 'github');
        const out: string[] = [];
        for (let n = 0; n < 3; n += 1) out.push((await seedIdentity(tx, connection)).memberId);
        return out as [string, string, string];
      });
      // All three enter; whichever of the first two the merge tombstones has
      // an entry nobody should now be told about.
      await t.db.tenant(ws, async (tx) => {
        for (const id of [kept, gone, erased])
          await tagMember(tx, { memberId: id, tag: 'sweep-check' });
      });
      await t.db.tenant(ws, (tx) =>
        mergeMembers(tx, { memberId: kept, otherMemberId: gone, reason: 'same person' }),
      );
      await redactMember(t.db, ws, { memberId: erased, reason: 'erasure request' });
      const tombstone = await t.db.tenant(ws, async (tx) => {
        const rows = await tx.execute<{ id: string }>(
          sql`select id from members where id in (${kept}::uuid, ${gone}::uuid) and status <> 'active'`,
        );
        return rows.rows[0]?.id;
      });
      expect(tombstone, 'one of the two was merged into the other').toBeDefined();

      const made = await t.db.tenant(ws, (tx) => sweepSegmentRoutes(tx));
      const about = await t.db.tenant(ws, async (tx) => {
        if (made.length === 0) return [];
        const rows = await tx.execute<{ member_id: string }>(
          sql`select member_id from deliveries where id in (${sql.join(
            made.map((d) => sql`${d.deliveryId}::uuid`),
            sql`, `,
          )})`,
        );
        return rows.rows.map((r) => r.member_id);
      });
      expect(about, 'nothing about the member merged away').not.toContain(tombstone);
      expect(about, 'nothing about the member who was erased').not.toContain(erased);
      const survivor = tombstone === kept ? gone : kept;
      const mine = made.filter((d) => d.ruleId === own.id).map((d) => d.deliveryId);
      expect(mine.length, 'this rule made deliveries, so the sweep was not empty').toBeGreaterThan(
        0,
      );
      expect(about, 'the member the merge kept is still posted about').toContain(survivor);
    });

    it('announces nothing that moved while the rule was off or watching another segment', async () => {
      const rule = await t.db.tenant(ws, async (tx) => {
        for (const name of ['quiet-check', 'quiet-other']) {
          await createTag(tx, { name });
          await createSegment(tx, {
            name: `Segment ${name}`,
            definition: { filter: { field: 'contact.tags', op: 'any_of', value: [name] } },
          });
        }
        return createRoutingRule(tx, {
          name: 'Quiet check → #quiet',
          eventTypes: ['segment.entered'],
          filter: { segment: 'Segment quiet-check' },
          destinationConnectionId: slack,
          destinationChannelId: 'C0QUIET',
        });
      });
      const [whileOff, other, afterOn] = await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx, 'github');
        const out: string[] = [];
        for (let n = 0; n < 3; n += 1) out.push((await seedIdentity(tx, connection)).memberId);
        return out as [string, string, string];
      });
      const mine = async () =>
        (await t.db.tenant(ws, (tx) => sweepSegmentRoutes(tx))).filter((d) => d.ruleId === rule.id);
      await t.db.tenant(ws, (tx) => updateRoutingRule(tx, { rule: rule.id, enabled: false }));
      await t.db.tenant(ws, (tx) => tagMember(tx, { memberId: whileOff, tag: 'quiet-check' }));
      await t.db.tenant(ws, (tx) => tagMember(tx, { memberId: other, tag: 'quiet-other' }));
      await t.db.tenant(ws, (tx) => updateRoutingRule(tx, { rule: rule.id, enabled: true }));
      expect(await mine(), 'entered while the rule was off').toEqual([]);
      await t.db.tenant(ws, (tx) =>
        updateRoutingRule(tx, { rule: rule.id, filter: { segment: 'Segment quiet-other' } }),
      );
      expect(await mine(), 'entered the other segment before the rule watched it').toEqual([]);
      await t.db.tenant(ws, (tx) => tagMember(tx, { memberId: afterOn, tag: 'quiet-other' }));
      expect(await mine(), 'entered after the rule watched it').toHaveLength(1);
    });

    it('previews the people the table shows, not an erased member’s retained account', async () => {
      // An erasure leaves the member `active` and its account in place, so the
      // compiled filter admits it; the table and the materialiser do not.
      const erased = await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx, 'github');
        return (await seedIdentity(tx, connection)).memberId;
      });
      await redactMember(t.db, ws, { memberId: erased, reason: 'erasure request' });
      await t.db.tenant(ws, async (tx) => {
        const tree: SegmentFilter = { field: 'contact.sources', op: 'any_of', value: ['github'] };
        const preview = await previewSegment(tx, { filter: tree });
        const listed = await listMembers(tx, { filter: tree, limit: 200 });
        expect(listed.members.map((m) => m.memberId)).not.toContain(erased);
        expect(preview.count).toBe(listed.total);
        expect(preview.sample.map((m) => m.memberId)).not.toContain(erased);
      });
    });
  });

  describe('custom fields as columns (decision 10) and update_tag', () => {
    it('returns custom-field values by key when asked', async () => {
      await t.db.tenant(ws, async (tx) => {
        await setCustomField(tx, {
          memberId: member.get('UHAL002') as string,
          field: 'region',
          value: 'EMEA',
        });
        const listed = await listMembers(tx, { include: ['custom'], query: 'Hal' });
        expect(listed.members[0]?.customFields).toEqual({ region: 'EMEA' });
      });
    });

    it('renames a tag and refuses to rename team', async () => {
      await t.db.tenant(ws, async (tx) => {
        const renamed = await updateTag(tx, {
          tag: 'champion',
          name: 'Champion',
          description: 'x',
        });
        expect(renamed.name).toBe('Champion');
        await expect(updateTag(tx, { tag: 'team', name: 'staff' })).rejects.toBeInstanceOf(
          ReservedTagError,
        );
      });
    });
  });
});

describe.skipIf(databaseUrl() === null)('community parity: merge_members (decision 8)', () => {
  let t: TestDatabase;
  let ws: string;
  let slack: string;
  let csv: string;
  const member = new Map<string, string>();
  const actor = { type: 'user' as const, id: 'ada@lattice.com' };

  const memberOf = async (externalId: string): Promise<string> =>
    t.db.tenant(ws, async (tx) => {
      const rows = await tx.execute<{ member_id: string }>(
        sql`select member_id from identities where external_id = ${externalId}`,
      );
      return rows.rows[0]?.member_id as string;
    });

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      slack = await seedConnection(tx, 'slack');
      csv = await seedConnection(tx, 'csv');
      for (const [connectionId, source, rows] of [
        [
          slack,
          'slack',
          [
            ['UADA', 'name', 'Ada Lovelace'],
            ['UADB', 'name', 'Augusta Ada King'],
            ['UNEG', 'name', 'Nora Negated'],
            ['UNEH', 'name', 'Nell Negated'],
            ['UUNDO', 'name', 'Una Undo'],
            ['UUNDP', 'name', 'Uri Undo'],
            ...Array.from({ length: 4 }, (_, n) => [
              `UNOREASON${n}`,
              'name',
              `Optional Person ${n}`,
            ]),
            ...Array.from({ length: 9 }, (_, n) => [`UCAP${n}`, 'name', `Cap Person ${n}`]),
          ],
        ],
        [
          csv,
          'csv',
          [
            ['row-1', 'email', 'events@shared.example'],
            ['row-1', 'name', 'Row One'],
            ['row-2', 'email', 'events@shared.example'],
            ['row-2', 'name', 'Row Two'],
          ],
        ],
      ] as const) {
        const run = await seedIngestRun(tx, connectionId);
        await ingest(tx, {
          connectionId,
          ingestRunId: run,
          fragments: rows.map(([externalId, field, value]) => ({
            source: source as 'slack' | 'csv',
            connectionId,
            externalId,
            field: field as ObservationField,
            value,
            observedAt: ago(3),
            verified: false,
            ingestRunId: run,
          })),
          activities: [],
        });
      }
      const rows = await tx.execute<{ external_id: string; member_id: string }>(
        sql`select external_id, member_id from identities`,
      );
      for (const r of rows.rows) member.set(r.external_id, r.member_id);
      await recomputeProfiles(tx, [...member.values()]);
    });
  });

  afterAll(async () => {
    await t?.close();
  });

  it('writes one pinned manual link with the reason, the actor and member.merged', async () => {
    const result = await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, {
        memberId: member.get('UADA') as string,
        otherMemberId: member.get('UADB') as string,
        reason: 'Same person: confirmed on a call',
        actor,
      }),
    );
    expect(result).toMatchObject({ method: 'manual', pinned: true, alreadyMerged: false });
    expect(result.linkId).toBeDefined();
    expect(await memberOf('UADA')).toBe(await memberOf('UADB'));
    await t.db.tenant(ws, async (tx) => {
      const link = await tx.execute<{
        method: string;
        pinned: boolean;
        confidence: number;
        evidence: { reason?: string };
        created_by_type: string;
        created_by_id: string;
      }>(
        sql`select method, pinned, confidence, evidence, created_by_type, created_by_id from links where id = ${result.linkId}`,
      );
      expect(link.rows[0]).toMatchObject({
        method: 'manual',
        pinned: true,
        confidence: 1,
        created_by_type: 'user',
        created_by_id: 'ada@lattice.com',
      });
      expect(link.rows[0]?.evidence.reason).toBe('Same person: confirmed on a call');
      const audit = await tx.execute<{ reason: string; actor_id: string }>(
        sql`select reason, actor_id from audit_events where action = 'members.merged'`,
      );
      expect(audit.rows).toEqual([
        { reason: 'Same person: confirmed on a call', actor_id: 'ada@lattice.com' },
      ]);
      const events = await tx.execute<{ payload: Record<string, unknown> }>(
        sql`select payload from outbound_events where topic = 'member.merged'`,
      );
      expect(events.rows).toHaveLength(1);
      expect(JSON.stringify(events.rows[0]?.payload)).toContain('"manual"');
    });
    // Merging the same two again is a no-op, not a second link:
    // nothing is written and nothing is refused.
    const counts = () =>
      t.db.tenant(ws, async (tx) => {
        const rows = await tx.execute<{ links: number; audits: number; events: number }>(sql`
          select (select count(*)::int from links) as links,
                 (select count(*)::int from audit_events) as audits,
                 (select count(*)::int from outbound_events) as events
        `);
        return rows.rows[0];
      });
    const before = await counts();
    const again = await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, {
        memberId: member.get('UADA') as string,
        otherMemberId: member.get('UADB') as string,
        reason: 'again',
        actor,
      }),
    );
    expect(again).toMatchObject({ alreadyMerged: true, auditIds: [] });
    expect(await counts(), 'no link, no audit row, no event').toEqual(before);
  });

  it.each([undefined, '   '])(
    'accepts an omitted or blank reason (%s) and retains attribution',
    async (reason) => {
      const n = reason === undefined ? 0 : 2;
      const now = new Date();
      const result = await t.db.tenant(ws, (tx) =>
        mergeMembers(tx, {
          memberId: member.get(`UNOREASON${n}`) as string,
          otherMemberId: member.get(`UNOREASON${n + 1}`) as string,
          ...(reason === undefined ? {} : { reason }),
          actor,
          now,
        }),
      );
      expect(result).toMatchObject({ method: 'manual', pinned: true, alreadyMerged: false });
      await t.db.tenant(ws, async (tx) => {
        const [link] = await tx
          .select()
          .from(schema.links)
          .where(eq(schema.links.id, result.linkId as string));
        expect(link).toMatchObject({
          createdByType: 'user',
          createdById: actor.id,
          createdAt: now,
        });
        expect(link?.evidence).not.toHaveProperty('reason');
        const rows = await tx
          .select()
          .from(schema.auditEvents)
          .where(
            and(
              inArray(schema.auditEvents.id, result.auditIds),
              eq(schema.auditEvents.action, 'members.merged'),
            ),
          );
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          reason: null,
          actorType: 'user',
          actorId: actor.id,
          createdAt: now,
        });
      });
    },
  );

  it('refuses across a "not the same" unless overridden, and then revokes rather than deletes it', async () => {
    const [a, b] = [await memberOf('UNEG'), await memberOf('UNEH')];
    await t.db.tenant(ws, async (tx) => {
      const ids = await tx.execute<{ id: string }>(
        sql`select id from identities where external_id in ('UNEG', 'UNEH') order by id`,
      );
      const [x, y] = ids.rows.map((r) => r.id);
      await tx.insert(schema.negativeAssertions).values({
        aIdentityId: x as string,
        bIdentityId: y as string,
        authorType: 'user',
        groupId: crypto.randomUUID(),
        reason: 'different people',
      });
    });
    await expect(
      t.db.tenant(ws, (tx) =>
        mergeMembers(tx, { memberId: a, otherMemberId: b, reason: 'they are one', actor }),
      ),
    ).rejects.toBeInstanceOf(MergeMembersConflictError);
    const overridden = await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, {
        memberId: a,
        otherMemberId: b,
        reason: 'the earlier "not the same" was a mistake',
        overrideAssertion: true,
        actor,
      }),
    );
    expect(overridden.assertionsRevoked).toBe(1);
    await t.db.tenant(ws, async (tx) => {
      const rows = await tx.execute<{ revoked_at: Date | null }>(
        sql`select revoked_at from negative_assertions`,
      );
      expect(rows.rows).toHaveLength(1);
      expect(rows.rows[0]?.revoked_at).not.toBeNull();
    });
  });

  it('is undone by unmerge_link only with admin and a reason, which records "not the same"', async () => {
    const merged = await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, {
        memberId: member.get('UUNDO') as string,
        otherMemberId: member.get('UUNDP') as string,
        reason: 'looked the same',
        actor,
      }),
    );
    const linkId = merged.linkId as string;
    await expect(
      t.db.tenant(ws, (tx) => unmergeLink(tx, linkId, { by: actor, reason: 'no' })),
    ).rejects.toBeInstanceOf(PinnedLinkError);
    await expect(
      t.db.tenant(ws, (tx) => unmergeLink(tx, linkId, { by: actor, allowPinned: true })),
    ).rejects.toBeInstanceOf(PinnedLinkError);
    const undone = await t.db.tenant(ws, (tx) =>
      unmergeLink(tx, linkId, { by: actor, allowPinned: true, reason: 'two different people' }),
    );
    expect(undone.members).toHaveLength(2);
    expect(undone.negativeGroupId).toBeDefined();
  });

  it('merges nine accounts without applying the automatic matcher cap', async () => {
    const cap = (n: number) => member.get(`UCAP${n}`) as string;
    await t.db.tenant(ws, async (tx) => {
      for (const n of [1, 2, 3, 4]) {
        await mergeMembers(tx, { memberId: cap(0), otherMemberId: cap(n), reason: 'one', actor });
      }
      for (const n of [6, 7, 8]) {
        await mergeMembers(tx, { memberId: cap(5), otherMemberId: cap(n), reason: 'two', actor });
      }
    });
    const merged = await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, { memberId: cap(0), otherMemberId: cap(5), actor }),
    );
    expect(merged).toMatchObject({ pinned: true, alreadyMerged: false });
    for (let n = 0; n < 9; n++) expect(await memberOf(`UCAP${n}`)).toBe(merged.memberId);
    const again = await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, { memberId: cap(0), otherMemberId: cap(5), actor }),
    );
    expect(again).toMatchObject({ alreadyMerged: true, auditIds: [] });
  });

  it('leaves ADR 0008 alone: a manual link is not evidence the matcher acts on', async () => {
    const before = await t.db.tenant(ws, (tx) => matchIdentities(tx, 'all'));
    // Two CSV rows share an unverified address: never an auto-link.
    expect(await memberOf('row-1')).not.toBe(await memberOf('row-2'));
    await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, {
        memberId: member.get('row-1') as string,
        otherMemberId: member.get('UADA') as string,
        reason: 'the row is Ada',
        actor,
      }),
    );
    const after = await t.db.tenant(ws, (tx) => matchIdentities(tx, 'all'));
    expect(await memberOf('row-1')).not.toBe(await memberOf('row-2'));
    const auto = (r: typeof after) =>
      Object.entries(r.links.byMethod)
        .filter(([method]) => method !== 'manual')
        .reduce((n, [, count]) => n + count, 0);
    expect(auto(before)).toBe(0);
    expect(auto(after)).toBe(0);
  });
});
