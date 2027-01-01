import { schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { InvalidCursorError } from '../src/errors.js';
import { listMembers, type MemberSort, refreshMemberActivityRanks } from '../src/members-list.js';
import { getOrganisation } from '../src/organisations.js';
import {
  decodeKeysetCursor,
  encodeCursor,
  encodeKeysetCursor,
  getMember,
  searchMemberIds,
  searchMembers,
} from '../src/query.js';
import { likeEscape, profileSearchSql } from '../src/query-helpers.js';
import { segmentPredicate } from '../src/segment-filter.js';
import { previewSegment } from '../src/segment-surface.js';

it('keeps exact timestamp text and accepts legacy offsets', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const time = '2026-09-01 10:00:00.123456+00';
  expect(decodeKeysetCursor(encodeKeysetCursor('member', time, id), 'member')).toEqual({
    time,
    id,
  });
  expect(decodeKeysetCursor(encodeCursor(20), 'member')).toEqual({ offset: 20 });
  expect(() => decodeKeysetCursor(encodeKeysetCursor('activity', time, id), 'member')).toThrow();
});

describe.skipIf(databaseUrl() === null)('member search keysets', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('finds the people at a company worked out from an email domain or a GitHub org', async () => {
    const ws = await seedWorkspace(t.system);
    const other = await seedWorkspace(t.system);
    const seedCompanies = (workspace: string) =>
      t.db.tenant(workspace, async (tx) => {
        const connection = await seedConnection(tx);
        const member = async (attrs: Record<string, unknown>) => {
          const { memberId } = await seedIdentity(tx, connection);
          await tx.execute(sql`insert into member_profiles(member_id,attrs)
            values (${memberId}::uuid, ${JSON.stringify(attrs)}::jsonb)`);
          return memberId;
        };
        const company = async (key: string, kind: string, name: string, people: string[]) => {
          const [row] = (
            await tx.execute<{ id: string }>(sql`insert into organisations(key,kind,name)
              values (${key}, ${kind}, ${name}) returning id`)
          ).rows;
          for (const id of people)
            await tx.execute(sql`insert into organisation_members(organisation_id,member_id)
              values (${row?.id}::uuid, ${id}::uuid)`);
          return row?.id as string;
        };
        const inferred = await member({ name: 'Ada' });
        const both = await member({ name: 'Grace', company: 'Zephyr Labs' });
        const org = await member({ name: 'Edsger' });
        const erased = await member({ name: 'Barbara' });
        const none = await member({ name: 'Alan', email: ['alan@zephyr-labs.example'] });
        const { memberId: noProfile } = await seedIdentity(tx, connection);
        // An erasure takes away its own membership, not a coworker's: the members
        // list goes on showing the company beside them.
        const labs = await company('domain:zephyr-labs.example', 'email_domain', 'Zephyr Labs', [
          inferred,
          both,
          noProfile,
          erased,
        ]);
        await company('github:zephyr', 'github_org', 'zephyr', [org, both]);
        await tx.execute(sql`update organisation_members set erasure_pending = true
          where organisation_id = ${labs}::uuid and member_id = ${erased}::uuid`);
        return { inferred, both, org, none, noProfile, erased };
      });
    const mine = await seedCompanies(ws);
    const theirs = await seedCompanies(other);
    await t.db.tenant(ws, async (tx) => {
      const cases: [string, string[]][] = [
        ['zephyr', [mine.inferred, mine.both, mine.org, mine.noProfile]],
        ['ZEPHYR labs', [mine.inferred, mine.both, mine.noProfile]],
        // Whole words, as for a company somebody stated.
        ['zeph', []],
        // A domain is not a name; contact.email_domain is the condition for one.
        ['zephyr-labs.example', []],
      ];
      for (const [query, people] of cases) {
        const wanted = [...people].sort();
        const listed = await listMembers(tx, { query });
        expect(listed.members.map((m) => m.memberId).sort(), query).toEqual(wanted);
        expect(listed.total, query).toBe(wanted.length);
        const found = await searchMembers(tx, { query });
        expect(found.members.map((m) => m.memberId).sort(), query).toEqual(wanted);
        expect(found.total, query).toBe(wanted.length);
        expect((await searchMemberIds(tx, { query })).sort(), query).toEqual(wanted);
        // Saving the search as a segment has to keep the same people.
        // Membership tests a few named members, which is compiled differently.
        for (const [not, fewMembers] of [
          [false, false],
          [true, false],
          [false, true],
          [true, true],
        ]) {
          const condition = { field: 'contact.search', op: 'contains', value: query } as const;
          const predicate = await segmentPredicate(
            tx,
            { filter: not ? { not: condition } : condition },
            undefined,
            { fewMembers: fewMembers === true },
          );
          if (!predicate) throw new Error('missing search predicate');
          const ids = (
            await tx.execute<{ id: string }>(sql`select m.id from members m
              left join member_profiles p on p.member_id = m.id
              where m.status = 'active' and ${predicate}`)
          ).rows.map((r) => r.id);
          for (const id of Object.values(mine))
            expect(ids.includes(id), `${not ? 'NOT ' : ''}${query}`).toBe(
              people.includes(id) !== not,
            );
          expect(ids).not.toContain(theirs.inferred);
        }
      }
    });
  });

  it('rechecks indexed candidates with the original search semantics on every surface', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const fixtures = [
        { attrs: { name: 'Tiny Qx' } },
        { attrs: { name: 'Literal%Percent' } },
        { attrs: { name: 'Literal_Underscore' } },
        { attrs: { name: 'Literal\\Backslash' } },
        { attrs: { name: 'Ordinary', handle: ['needle-current'] } },
        { attrs: { company: 'vectorcompany' } },
        { attrs: { email: ['first@example.test', 'Needle+whole@example.test'] } },
        { attrs: { email: 'legacy@example.test' } },
        { attrs: { email: ['a_b%z@example.test'] } },
        { attrs: { email: ['axbZZz@example.test'] } },
        {
          attrs: {},
          why: { handle: { considered: [{ value: 'needle-former', lost_on: 'priority' }] } },
        },
        {
          attrs: {},
          why: { handle: { considered: [{ value: 'needle-cleared', lost_on: 'source_cleared' }] } },
        },
        { attrs: {}, why: { handle: { considered: [{ value: 'needle-missing-reason' }] } } },
        {
          attrs: {},
          why: {
            handle: {
              considered: [
                { value: 'joinedleft', lost_on: 'priority' },
                { value: 'joinedright', lost_on: 'priority' },
              ],
            },
          },
        },
      ];
      const ids: string[] = [];
      for (const fixture of fixtures) {
        const member = await seedIdentity(tx, connection);
        ids.push(member.memberId);
        await tx.execute(sql`insert into member_profiles(member_id,attrs,why)
          values (${member.memberId}::uuid, ${JSON.stringify(fixture.attrs)}::jsonb,
            ${JSON.stringify('why' in fixture ? fixture.why : {})}::jsonb)`);
      }
      // Include a member without a profile to exercise the existing LEFT JOIN.
      await seedIdentity(tx, connection);
      const cases: [string, number[], number[]?][] = [
        ['Q', [0]],
        ['qx', [0]],
        ['%', [1]],
        ['_', [2]],
        ['\\', [3]],
        ['needle-current', [4]],
        ['vectorcompany', [5]],
        ['needle+whole@EXAMPLE.test', [6]],
        ['legacy@example.test', [7]],
        ['a_b%z@example.test', [8]],
        ['example.test', []],
        ['needle-former', [], [10]],
        ['needle-cleared', []],
        ['needle-missing-reason', []],
        // Candidate joined text matches; no original per-element value does.
        ['joinedleft\njoinedright', []],
      ];
      for (const [query, expected, richExpected = expected] of cases) {
        const old = profileSearchSql(query);
        const oldRich = sql`(${old} or exists (
          select 1 from jsonb_array_elements(coalesce(p.why->'handle'->'considered', '[]'::jsonb)) candidate
          where candidate->>'lost_on' <> 'source_cleared' and candidate->>'value' ilike ${`%${likeEscape(query)}%`}
        ))`;
        const before = async (predicate: typeof old) =>
          (
            await tx.execute<{ id: string }>(sql`select m.id from members m
            left join member_profiles p on p.member_id=m.id
            where m.status='active' and ${predicate} order by m.id`)
          ).rows.map((r) => r.id);
        const wanted = expected.map((n) => ids[n]).sort();
        const richWanted = richExpected.map((n) => ids[n]).sort();
        expect(await before(old), query).toEqual(wanted);
        expect(await before(oldRich), query).toEqual(richWanted);
        const legacy = await searchMembers(tx, { query });
        expect(legacy.total, query).toBe(wanted.length);
        expect(legacy.members.map((m) => m.memberId).sort(), query).toEqual(wanted);
        expect((await searchMemberIds(tx, { query })).sort(), query).toEqual(wanted);
        const rich = await listMembers(tx, { query });
        expect(rich.total, query).toBe(richWanted.length);
        expect(rich.members.map((m) => m.memberId).sort(), query).toEqual(richWanted);
        const segment = await segmentPredicate(tx, { query });
        if (!segment) throw new Error('missing query predicate');
        expect(await before(segment), query).toEqual(wanted);
        const negated = await segmentPredicate(tx, {
          filter: { not: { field: 'contact.search', op: 'contains', value: query } },
        });
        if (!negated) throw new Error('missing negated search predicate');
        // The segment compiler makes every leaf two-valued (coalesce(leaf, false)),
        // so NOT keeps members whose original predicate was unknown.
        expect(await before(negated), `NOT ${query}`).toEqual(
          await before(sql`not coalesce((${old}), false)`),
        );
      }
      // Count and picked/page must both retain the guard when paging a broad hit.
      const first = await listMembers(tx, { query: 'Literal', limit: 1 });
      expect(first.total).toBe(3);
      if (!first.nextCursor) throw new Error('missing search cursor');
      const next = await listMembers(tx, { query: 'Literal', limit: 1, cursor: first.nextCursor });
      expect(next.total).toBe(3);
      expect(next.members[0]?.memberId).not.toBe(first.members[0]?.memberId);
    });
  });

  it('masks an address-shaped handle in member summaries', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const identity = await seedIdentity(tx, connection);
      await tx
        .insert(schema.memberProfiles)
        .values({ memberId: identity.memberId, attrs: { handle: ['ada@example.com'] } })
        .onConflictDoUpdate({
          target: [schema.memberProfiles.workspaceId, schema.memberProfiles.memberId],
          set: { attrs: { handle: ['ada@example.com'] } },
        });
      const page = await searchMembers(tx, {});
      expect(page.members[0]?.handle).toBe('a***@example.com');
    });
  });
  it('uses the same inclusive cutoff for live and refreshed activity and contributed-since filters', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx);
      const present = await seedIdentity(tx, c);
      const future = await seedIdentity(tx, c);
      await tx.execute(sql`insert into activity_events(connection_id, identity_id, external_id, type, occurred_at)
        values (${c}, ${present.id}, 'now', 'reply', now()),
          (${c}, ${future.id}, 'later', 'reply', now() + interval '1 microsecond'),
          (${c}, ${future.id}, 'again', 'reply', now() + interval '2 microseconds')`);
      const filter = { contributedSince: '2020-01-01T00:00:00Z' };
      expect(await searchMemberIds(tx, filter)).toEqual([present.memberId]);
      expect((await listMembers(tx, filter)).members.map((m) => m.memberId)).toEqual([
        present.memberId,
      ]);
      for (const phase of ['cold', 'refreshed', 'filtered'] as const) {
        if (phase === 'refreshed') await refreshMemberActivityRanks(tx);
        const page = await listMembers(tx, {
          sort: 'most_active',
          include: ['activity'],
          ...(phase === 'filtered' ? { source: 'github' as const } : {}),
        });
        expect(page.members, phase).toMatchObject([
          { memberId: present.memberId, activityCount: 1 },
          { memberId: future.memberId, activityCount: 0, activity12w: Array(12).fill(0) },
        ]);
        expect(page.members[0]?.activity12w?.at(-1)).toBe(1);
      }
    });
  });

  it('keeps late Sunday activity in its calendar week across a clock change', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      // Force a fall-back on the first Sunday of last month in any season.
      await tx.execute(sql`select set_config('TimeZone',
        'STD0DST,M' || extract(month from now()-interval '7 months') || '.1.0,M' ||
        extract(month from now()-interval '1 month') || '.1.0',true)`);
      const c = await seedConnection(tx);
      const actor = await seedIdentity(tx, c);
      await tx.execute(sql`insert into activity_events(connection_id,identity_id,external_id,type,occurred_at)
        values (${c},${actor.id},'sunday','reply',date_trunc('week',now())-interval '15 minutes'),
               (${c},${actor.id},'monday','reply',date_trunc('week',now()))`);
      const page = await listMembers(tx, { include: ['activity'] });
      expect(page.members[0]?.activity12w).toEqual([...Array(10).fill(0), 1, 1]);
    });
  });

  it('continues search and activity cursors across database date formats', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx);
      const expected = [];
      for (const us of [4, 3, 2, 1]) {
        const actor = await seedIdentity(tx, c);
        expected.push(actor.memberId);
        const at = `2025-02-19T12:34:56.12345${us}Z`;
        await tx.execute(sql`update identities set first_seen=${at}::timestamptz,last_seen=${at}::timestamptz
          where id=${actor.id}::uuid`);
        if (us > 2)
          await tx.execute(sql`insert into activity_events(connection_id,identity_id,external_id,type,occurred_at)
          values (${c},${actor.id},${String(us)},'reply',now())`);
      }
      await refreshMemberActivityRanks(tx);
      for (const sort of ['search', 'first_seen', 'last_seen', 'most_active'] as const) {
        let cursor: string | undefined;
        const seen: string[] = [];
        for (const style of ['SQL, DMY', 'German, DMY', 'Postgres, MDY', 'ISO, MDY']) {
          await tx.execute(sql`select set_config('DateStyle',${style},true)`);
          const options = { limit: 1, ...(cursor ? { cursor } : {}) };
          const page =
            sort === 'search'
              ? await searchMembers(tx, options)
              : await listMembers(tx, { ...options, sort });
          seen.push(...page.members.map((m) => m.memberId));
          cursor = page.nextCursor;
          if (!cursor) break;
        }
        expect(seen, sort).toEqual(expected);
        expect(cursor).toBeUndefined();
      }
    });
  });

  it('preserves the earliest and latest microseconds across accounts in search and detail', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const first = await seedIdentity(tx, await seedConnection(tx));
      const slack = await seedConnection(tx, 'slack');
      await tx.insert(schema.identities).values({
        connectionId: slack,
        sourceKind: 'slack',
        externalId: 'other',
        memberId: first.memberId,
      });
      const early = '2026-09-01T10:00:00.100Z';
      const late = '2026-09-01T10:00:00.100002Z';
      await tx.execute(sql`update identities set
        first_seen = case when id = ${first.id}::uuid then ${late}::timestamptz else ${early}::timestamptz end,
        last_seen = case when id = ${first.id}::uuid then ${late}::timestamptz else ${early}::timestamptz end
        where member_id = ${first.memberId}::uuid`);
      await tx.execute(sql`set local datestyle = 'SQL, DMY'`);
      const bounds = { firstSeen: early, lastSeen: late };
      const detail = await getMember(tx, first.memberId);
      expect(detail).toMatchObject(bounds);
      expect(detail.identities).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ firstSeen: early, lastSeen: early }),
          expect.objectContaining({ firstSeen: late, lastSeen: late }),
        ]),
      );
      expect((await searchMembers(tx, {})).members).toMatchObject([bounds]);
      // Every list that shows a member agrees with the member's own page.
      expect((await listMembers(tx)).members).toMatchObject([bounds]);
      expect((await previewSegment(tx, { source: 'slack' }, { team: true })).sample).toMatchObject([
        bounds,
      ]);
      const [company] = (
        await tx.execute<{ id: string }>(sql`insert into organisations(key,kind,name)
          values ('domain:precise.example', 'email_domain', 'Precise') returning id`)
      ).rows;
      await tx.execute(sql`insert into organisation_members(organisation_id,member_id,first_seen,last_seen)
        values (${company?.id}::uuid, ${first.memberId}::uuid, ${early}::timestamptz, ${late}::timestamptz)`);
      expect((await getOrganisation(tx, company?.id as string)).people).toMatchObject([bounds]);
    });
  });
  it('pages microseconds and nulls before hydrating, and accepts an old offset', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx);
      const a = await seedIdentity(tx, c);
      const b = await seedIdentity(tx, c);
      const n = await seedIdentity(tx, c);
      const [empty] = await tx.insert(schema.members).values({}).returning();
      if (!empty) throw new Error('missing member');
      await tx.execute(sql`update identities set last_seen = case id
        when ${a.id}::uuid then '2026-09-01 10:00:00.100002+00'::timestamptz
        when ${b.id}::uuid then '2026-09-01 10:00:00.100001+00'::timestamptz
        else null end`);
      const wanted = [a.memberId, b.memberId, ...[n.memberId, empty.id].sort()];
      let cursor: string | undefined;
      const seen: string[] = [];
      for (;;) {
        const page = await searchMembers(tx, { limit: 1, ...(cursor ? { cursor } : {}) });
        expect(page.total).toBe(4);
        seen.push(...page.members.map((m) => m.memberId));
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      expect(seen).toEqual(wanted);
      const richSeen: string[] = [];
      cursor = undefined;
      for (;;) {
        const page = await listMembers(tx, {
          limit: 1,
          ...(cursor ? { cursor } : {}),
          include: ['accounts'],
        });
        richSeen.push(...page.members.map((m) => m.memberId));
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      expect(richSeen).toEqual(wanted);
      expect(
        (await searchMembers(tx, { limit: 1, cursor: encodeCursor(1) })).members[0]?.memberId,
      ).toBe(b.memberId);
    });
  });

  it('pages past a source timestamp beyond the four-digit year range', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const expected: string[] = [];
      for (const time of [
        '10001-01-01 00:00:00.123456+00',
        '10000-01-01 00:00:00+00',
        '2026-01-01 00:00:00+00',
      ]) {
        const identity = await seedIdentity(tx, connection);
        expected.push(identity.memberId);
        await tx.execute(sql`update identities set first_seen = ${time}::timestamptz,
          last_seen = ${time}::timestamptz where id = ${identity.id}::uuid`);
      }
      for (const sort of ['first_seen', 'last_seen', 'most_active'] as const) {
        const seen: string[] = [];
        let cursor: string | undefined;
        for (let n = 0; n < 4; n++) {
          const page = await listMembers(tx, { sort, limit: 1, ...(cursor ? { cursor } : {}) });
          seen.push(...page.members.map((member) => member.memberId));
          if (!page.nextCursor) break;
          cursor = page.nextCursor;
        }
        expect(seen, sort).toEqual(expected);
      }
    });
  });

  it('ranks a filtered activity list across all of each member’s accounts, including zero activity', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const github = await seedConnection(tx);
      const slack = await seedConnection(tx, 'slack');
      const first = await seedIdentity(tx, github);
      const second = await seedIdentity(tx, github);
      const quiet = await seedIdentity(tx, github);
      const outside = await seedIdentity(tx, github);
      const [account] = await tx
        .insert(schema.identities)
        .values({
          connectionId: slack,
          sourceKind: 'slack',
          externalId: 'other-account',
          memberId: first.memberId,
        })
        .returning();
      if (!account) throw new Error('missing account');
      // Use the same snapshot as the read. The JS clock is already past now().
      for (const [identity, count] of [
        [first, 2],
        [second, 4],
        [outside, 20],
        [account, 3],
      ] as const) {
        await tx.execute(sql`insert into activity_events(connection_id,identity_id,external_id,type,occurred_at)
          select ${identity.connectionId}, ${identity.id}, ${identity.id}::text || '-' || n, 'message', now()
          from generate_series(1,${count}) n`);
      }
      for (const member of [first, second, quiet, outside]) {
        await tx.insert(schema.memberProfiles).values({
          memberId: member.memberId,
          attrs: { company: member === outside ? 'Elsewhere' : 'Selected' },
          version: 1,
        });
      }
      for (const include of [[], ['activity']] as const) {
        const seen: string[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < 4; page++) {
          const result = await listMembers(tx, {
            sort: 'most_active',
            source: 'github',
            company: 'Selected',
            limit: 1,
            include: [...include],
            ...(cursor ? { cursor } : {}),
          });
          expect(result.total).toBe(3);
          const member = result.members[0];
          if (!member) throw new Error('missing page');
          seen.push(member.memberId);
          if (include.length > 0) {
            expect(member.activityCount).toBe([5, 4, 0][page]);
            expect(member.activity12w?.reduce((sum, n) => sum + n, 0)).toBe(member.activityCount);
          }
          if (!result.nextCursor) break;
          cursor = result.nextCursor;
        }
        expect(seen).toEqual([first.memberId, second.memberId, quiet.memberId]);
      }
    });
  });

  /*
   * Each sort pages its own keyset. Offset paging would re-sort preceding
   * rows and repeat a row if a member arrived above the current page. Ties
   * and nulls deliberately exercise keyset boundaries.
   */
  it('walks first_seen, name and most_active by keyset, ties and nulls included', async () => {
    const ws = await seedWorkspace(t.system);
    const run = <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
    const people = [
      { name: 'Ada', first: '2026-01-01 00:00:00.000002+00', activity: 3 },
      { name: 'ada', first: '2026-01-01 00:00:00.000002+00', activity: 3 },
      { name: 'Babbage', first: '2026-02-01 00:00:00+00', activity: 1 },
      { name: null, first: null, activity: 0 },
      { name: 'Curie', first: null, activity: 0 },
      { name: 'Dijkstra', first: '2026-01-01 00:00:00.000001+00', activity: 5 },
      { name: 'Babbage', first: '2025-12-01 00:00:00+00', activity: 1 },
    ];
    await run(async (tx) => {
      const c = await seedConnection(tx);
      for (const p of people) {
        const seeded = await seedIdentity(tx, c, { activity: p.activity });
        await tx.execute(
          sql`update identities set first_seen = ${p.first}::timestamptz where id = ${seeded.id}::uuid`,
        );
        if (p.name !== null)
          await tx
            .insert(schema.memberProfiles)
            .values({ memberId: seeded.memberId, attrs: { name: p.name }, version: 1 });
      }
    });
    const walk = async (sort: MemberSort, arrive?: () => Promise<void>) => {
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let page = 0; ; page += 1) {
        const got = await run((tx) =>
          listMembers(tx, { sort, limit: 2, ...(cursor ? { cursor } : {}) }),
        );
        seen.push(...got.members.map((m) => m.memberId));
        if (page === 0 && arrive !== undefined) await arrive();
        if (!got.nextCursor) break;
        cursor = got.nextCursor;
      }
      return seen;
    };
    for (const sort of ['first_seen', 'name', 'most_active'] as const) {
      const whole = (await run((tx) => listMembers(tx, { sort, limit: 200 }))).members.map(
        (m) => m.memberId,
      );
      expect(whole).toHaveLength(people.length);
      expect(await walk(sort), sort).toEqual(whole);
    }
    // Somebody arrives above the walk after its first page. An offset would
    // hand the second page's reader the first page's last row again.
    const before = (await run((tx) => listMembers(tx, { sort: 'name', limit: 200 }))).members.map(
      (m) => m.memberId,
    );
    const seen = await walk('name', async () => {
      await run(async (tx) => {
        const c = await seedConnection(tx);
        const early = await seedIdentity(tx, c);
        await tx
          .insert(schema.memberProfiles)
          .values({ memberId: early.memberId, attrs: { name: 'Aaron' }, version: 1 });
      });
    });
    expect(seen).toEqual(before);
    expect(new Set(seen).size).toBe(seen.length);
    // A cursor from one ordering is not a position in another.
    const named = await run((tx) => listMembers(tx, { sort: 'name', limit: 1 }));
    await expect(
      run((tx) =>
        listMembers(tx, { sort: 'first_seen', limit: 1, cursor: named.nextCursor as string }),
      ),
    ).rejects.toBeInstanceOf(InvalidCursorError);
    // Unbound historical cursors are refused.
    await expect(
      run((tx) => listMembers(tx, { sort: 'name', limit: 1, cursor: encodeCursor(1) })),
    ).rejects.toBeInstanceOf(InvalidCursorError);
  });

  /*
   * A profile name can contain 8,192 characters, but the cursor decoder
   * refuses more than 4,096. Bound the name sort key so long names cannot
   * stop a name-sorted walk.
   */
  it('pages a name sort past a member whose name is longer than a cursor may carry', async () => {
    const ws = await seedWorkspace(t.system);
    const run = <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
    const ids = await run(async (tx) => {
      const c = await seedConnection(tx);
      const out: string[] = [];
      for (const name of ['a'.repeat(5000), `${'a'.repeat(5000)}b`, 'é'.repeat(8192), 'Zed']) {
        const seeded = await seedIdentity(tx, c);
        await tx
          .insert(schema.memberProfiles)
          .values({ memberId: seeded.memberId, attrs: { name }, version: 1 });
        out.push(seeded.memberId);
      }
      return out;
    });
    const seen: string[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await run((tx) =>
        listMembers(tx, { sort: 'name', limit: 1, ...(cursor ? { cursor } : {}) }),
      );
      seen.push(...page.members.map((m) => m.memberId));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    expect(seen).toHaveLength(ids.length);
    expect(new Set(seen)).toEqual(new Set(ids));
    // The two long `a` names share their sort key, so they are ordered by id;
    // both come before `é…` and `Zed` (whose order is the collation's).
    expect(new Set(seen.slice(0, 2))).toEqual(new Set(ids.slice(0, 2)));
  });
});
