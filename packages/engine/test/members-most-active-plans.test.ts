import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TenantTx } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { boundPage } from '../src/bound-cursor.js';
import { notErasedActivitySql } from '../src/erasedGuard.js';
import {
  type ListMembersOptions,
  listMembers,
  memberListFilters,
  refreshMemberActivityRanks,
} from '../src/members-list.js';
import { encodeCursor, encodeMemberSortCursor } from '../src/query-helpers.js';
import { getWorkspaceSettings } from '../src/team-state.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const start = sql`date_trunc('week', now()) - interval '11 weeks'`;
const includes = [
  'title',
  'organisation',
  'accounts',
  'review',
  'tags',
  'segments',
  'activity',
] as const;
type Expected = {
  id: string;
  n: number;
  weeks: number[];
  last_seen: string | null;
};

/** The former workspace-wide two-stage histogram, independent of the new count path. */
async function legacy(tx: TenantTx, options: ListMembersOptions): Promise<Expected[]> {
  const erasure = await notErasedActivitySql(tx, {
    memberId: sql`i.member_id`,
    identityId: sql`i.id`,
  });
  const cells = Array.from(
    { length: 12 },
    (_, bucket) => sql`coalesce(sum(e.n) filter(where e.bucket = ${bucket}), 0)::int`,
  );
  const filter = memberListFilters(options, await getWorkspaceSettings(tx));
  return (
    await tx.execute<Expected>(sql`
      with act_all as materialized (
        select e.member_id, array[${sql.join(cells, sql`, `)}] as weeks, sum(e.n)::int as n
        from (
          select i.member_id, floor(extract(epoch from (a.occurred_at - (${start}))) / 604800)::int as bucket,
                 count(*)::int as n
          from activity_events a join identities i on i.id = a.identity_id
          where a.occurred_at >= (${start}) and a.occurred_at < (${start}) + interval '12 weeks'
            ${erasure ? sql`and ${erasure}` : sql``}
          group by i.member_id, bucket
        ) e group by e.member_id
      )
      select m.id, coalesce(act_all.n, 0)::int as n, m.last_seen::text,
             coalesce(act_all.weeks, array_fill(0, array[12])) as weeks
      from members m left join member_profiles p on p.member_id = m.id
      left join act_all on act_all.member_id = m.id
      where ${filter}
      order by coalesce(act_all.n, 0) desc, m.last_seen desc nulls last, m.id
    `)
  ).rows;
}

interface Plan {
  'Node Type': string;
  'Relation Name'?: string;
  'Group Key'?: string[];
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Disk Usage'?: number;
  'Sort Space Type'?: string;
  Plans?: Plan[];
}
const nodes = (p: Plan): Plan[] => [p, ...(p.Plans ?? []).flatMap(nodes)];

describe.skipIf(databaseUrl() === null)('most-active ranking before page histograms', () => {
  let t: TestDatabase;
  let ws: string;
  let ids: string[];
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx, 'slack');
      const run = await seedIngestRun(tx, c);
      await tx.execute(sql`insert into members(id, last_seen)
        select md5(${ws} || ':' || n)::uuid,
          case when n % 4 = 0 then null else now() - (n % 3) * interval '1 second' end
        from generate_series(1, 40) n`);
      ids = (
        await tx.execute<{ id: string }>(sql`
          select md5(${ws} || ':' || n)::uuid as id from generate_series(1, 40) n order by n`)
      ).rows.map((r) => r.id);
      await tx.execute(sql`insert into identities(connection_id, source_kind, external_id, member_id)
        select ${c}::uuid, 'slack', n || ':' || account, md5(${ws} || ':' || n)::uuid
        from generate_series(1, 40) n cross join generate_series(1, 2) account`);
      await tx.execute(sql`insert into member_profiles(member_id, attrs)
        select id, jsonb_build_object('name', 'Member', 'title', 'Engineer') from members`);
      // Ties at several counts, two accounts per person, zero-activity members,
      // every bucket, and exact half-open boundaries. Lifecycle events count too.
      await tx.execute(sql`insert into activity_events(connection_id, external_id, identity_id, type, occurred_at)
        select ${c}::uuid, i.external_id || ':' || bucket || ':' || n, i.id,
          case when n = 1 then 'membership' else 'message' end,
          (${start}) + bucket * interval '1 week'
        from identities i cross join generate_series(-1, 12) bucket
        cross join lateral generate_series(1, split_part(i.external_id, ':', 1)::int % 5) n`);
      // A retained erased twin's events must not count for its live holder.
      await tx.execute(sql`insert into audit_events(actor_type, action, subjects)
        select 'system', 'member.redacted', jsonb_build_object('memberId', ${ids[4]}::text,
          'twinIdentityIds', jsonb_build_array(id::text)) from identities where external_id = '6:2'`);
      // Match primary-email-plans: a retained legacy account on a valid merged
      // tombstone tests exclusion without manufacturing an invalid member row.
      await tx.execute(sql`update members set status = 'tombstone', merged_into = ${ids[0]}::uuid
        where id = ${ids[6]}::uuid`);
      await tx.execute(sql`insert into tags(name) values ('team')`);
      await tx.execute(sql`insert into member_tags(member_id, tag_id)
        select ${ids[1]}::uuid, id from tags where name = 'team'`);
      await tx.execute(sql`insert into workspace_settings(team_domains) values (array['staff.example'])
        on conflict(workspace_id) do update set team_domains = excluded.team_domains`);
      await tx.execute(sql`insert into observations(identity_id, ingest_run_id, field, value, value_norm, verified, observed_at)
        select id, ${run}::uuid, 'email', 'staff@staff.example', 'staff@staff.example', true, now()
        from identities where external_id = '3:1'`);
      await tx.execute(sql`insert into non_person_accounts(connection_id, external_id, evidence, evidence_at, classified_at)
        select ${c}::uuid, external_id, 'bot', now(), now() from identities
        where member_id = ${ids[3]}::uuid or external_id = '8:1'`);
      // A manual carrier contributes activity but must not become an account
      // chip. A source filter selects people, not just that source's events.
      const manual = await seedConnection(tx, 'generic');
      await tx.execute(
        sql`update connections set config = '{"manual":true}'::jsonb where id = ${manual}::uuid`,
      );
      await tx.execute(sql`insert into identities(connection_id, source_kind, external_id, member_id)
        values (${manual}::uuid, 'generic', ${`manual:${ids[38]}`}, ${ids[38]}::uuid)`);
      await tx.execute(sql`insert into activity_events(connection_id, external_id, identity_id, type, occurred_at)
        select ${manual}::uuid, 'manual-talk', id, 'talk', now()
        from identities where connection_id = ${manual}::uuid`);
    });
    // An unrelated tenant with a larger count must never leak into either stage.
    const other = await seedWorkspace(t.system);
    await t.db.tenant(other, async (tx) => {
      const c = await seedConnection(tx, 'slack');
      await tx.execute(sql`with m as (insert into members default values returning id)
        insert into identities(connection_id, source_kind, external_id, member_id)
        select ${c}::uuid, 'slack', 'outsider', id from m`);
      await tx.execute(sql`insert into activity_events(connection_id, external_id, identity_id, type, occurred_at)
        select ${c}::uuid, n::text, id, 'message', now() from identities cross join generate_series(1, 500) n`);
    });
    await t.superuser.query('analyze');
  });
  afterAll(async () => t?.close());

  it.each([false, true])(
    'matches the former histogram and ordering through every page, projection and offset (refreshed: %s)',
    async (refreshed) => {
      await t.db.tenant(ws, async (tx) => {
        if (refreshed) await refreshMemberActivityRanks(tx);
        for (const filter of [
          { team: false },
          { team: false, source: 'slack' },
          { team: false, memberIds: ids.slice(0, 12) },
          { team: true },
          {},
        ] as const) {
          const options: ListMembersOptions = { sort: 'most_active', ...filter };
          const usesRollup =
            refreshed &&
            options.team !== true &&
            options.source === undefined &&
            options.memberIds === undefined;
          const expected = await legacy(tx, options);
          const expectedIds = expected.map((m) => m.id);
          for (const id of [ids[4], ids[6]]) expect(expectedIds).not.toContain(id);
          if (options.team === false) {
            expect(expected.some((m) => m.n === 0)).toBe(true);
            for (const id of [ids[1], ids[2], ids[3]]) expect(expectedIds).not.toContain(id);
            expect(expected.find((m) => m.id === ids[5])?.n).toBe(12);
            expect(expected.find((m) => m.id === ids[7])?.n).toBe(72);
            // Both half-open boundaries, all event types and zero-filled buckets.
            expect(expected.find((m) => m.id === ids[5])?.weeks).toEqual(Array(12).fill(1));
            expect(expected.find((m) => m.id === ids[9])?.weeks).toEqual(Array(12).fill(0));
          } else if (options.team === true) {
            expect([...expectedIds].sort()).toEqual([ids[1], ids[2]].sort());
          } else {
            for (const id of [ids[1], ids[2], ids[3]]) expect(expectedIds).toContain(id);
          }
          for (const include of [[], includes] as const) {
            let cursor: string | undefined;
            const seen: string[] = [];
            for (let at = 0; at < expected.length; at += 3) {
              const page = await listMembers(tx, {
                ...options,
                include,
                limit: 3,
                ...(cursor ? { cursor } : {}),
              });
              const slice = expected.slice(at, at + 3);
              expect(page.members.map((m) => m.memberId)).toEqual(slice.map((m) => m.id));
              expect(page.total).toBe(expected.length);
              for (const [n, member] of page.members.entries()) {
                expect(member.activityCount).toEqual(include.length ? slice[n]?.n : undefined);
                expect(member.activity12w).toEqual(include.length ? slice[n]?.weeks : undefined);
                if (include.length && member.memberId === ids[38]) {
                  expect(member.identityCount).toBe(2);
                  expect(member.sources).toEqual(['slack']);
                }
              }
              seen.push(...page.members.map((m) => m.memberId));
              const last = slice.at(-1);
              if (!last) throw Error('missing reference row');
              // Positive-count cursors keep the live shape; omitted zeros use the
              // unranked tag, with the same order, timestamp precision and nulls.
              const reference = await boundPage(
                ws,
                'listMembers',
                { ...options, limit: 3 },
                async () =>
                  at + 3 < expected.length
                    ? {
                        nextCursor: encodeMemberSortCursor({
                          sort: 'most_active',
                          count: usesRollup && last.n === 0 ? -1 : last.n,
                          time: last.last_seen,
                          id: last.id,
                        }),
                      }
                    : {},
              );
              if (usesRollup && last.n === 0) {
                const legacyZero = await boundPage(
                  ws,
                  'listMembers',
                  { ...options, limit: 3 },
                  async () => ({
                    nextCursor: encodeMemberSortCursor({
                      sort: 'most_active',
                      count: 0,
                      time: last.last_seen,
                      id: last.id,
                    }),
                  }),
                );
                const resumed = await listMembers(tx, {
                  ...options,
                  include,
                  limit: 3,
                  cursor: legacyZero.nextCursor,
                });
                expect(resumed.members.map((m) => m.memberId)).toEqual(
                  expected.slice(at + 3, at + 6).map((m) => m.id),
                );
              }
              expect(page.nextCursor).toBe(reference.nextCursor);
              cursor = page.nextCursor;
            }
            expect(new Set(seen).size).toBe(expected.length);
            const offset = await boundPage(
              ws,
              'listMembers',
              { ...options, limit: 3 },
              async () => ({
                nextCursor: encodeCursor(4),
              }),
            );
            const page = await listMembers(tx, {
              ...options,
              include,
              limit: 3,
              cursor: offset.nextCursor,
            });
            expect(page.members.map((m) => m.memberId)).toEqual(
              expected.slice(4, 7).map((m) => m.id),
            );
          }
        }
        if (refreshed) await tx.execute(sql`delete from member_activity_ranks`);
      });
    },
  );

  it('immediately ranks new activity, historical backfills and reassigned accounts like the old query', async () => {
    await t.db.tenant(ws, async (tx) => {
      const options = { sort: 'most_active', team: false, include: includes, limit: 100 } as const;
      const assertLive = async () => {
        const expected = await legacy(tx, options);
        const page = await listMembers(tx, options);
        expect(page.members.map((m) => [m.memberId, m.activityCount, m.activity12w])).toEqual(
          expected.map((m) => [m.id, m.n, m.weeks]),
        );
        return page;
      };
      await assertLive();
      const c = await seedConnection(tx, 'slack');
      await tx.execute(sql`with m as (insert into members default values returning id)
        insert into identities(connection_id, source_kind, external_id, member_id)
        select ${c}::uuid, 'slack', 'new-winner', id from m`);
      await tx.execute(sql`insert into activity_events(connection_id, external_id, identity_id, type, occurred_at)
        select ${c}::uuid, n::text, id, 'message', now() from identities
        cross join generate_series(1, 500) n where external_id = 'new-winner'`);
      const winner = (
        await tx.execute<{ member_id: string }>(
          sql`select member_id from identities where external_id = 'new-winner'`,
        )
      ).rows[0]?.member_id;
      if (!winner) throw Error('missing new member');
      const live = await assertLive();
      expect(live.members[0]?.memberId).toBe(winner);
      expect(live.members[0]?.activityCount).toBe(500);
      // Late historical events change ranking immediately, even for a member
      // that had no activity. No analytics refresh is part of any fixture.
      await tx.execute(sql`insert into activity_events(connection_id, external_id, identity_id, type, occurred_at)
        select connection_id, 'late-history', id, 'membership', (${start}) + interval '1 day'
        from identities where external_id = '10:1'`);
      const backfilled = await assertLive();
      expect(backfilled.members.find((m) => m.memberId === ids[9])?.activityCount).toBe(1);
      // Merges/splits change account ownership without rewriting events.
      await tx.execute(
        sql`update identities set member_id = ${ids[9]}::uuid where external_id = '9:1'`,
      );
      const moved = await assertLive();
      expect(moved.members.find((m) => m.memberId === ids[9])?.activityCount).toBe(49);
      expect(moved.members.find((m) => m.memberId === ids[8])?.activityCount).toBe(48);
    });
  });

  it('reads histograms only for the selected page and sorts counts with LIMIT before numbering', async () => {
    const size = benchmark ? 20_000 : 300;
    const big = await seedWorkspace(t.system);
    await t.db.tenant(big, async (tx) => {
      if (benchmark) await tx.execute(sql`set local statement_timeout = '120s'`);
      const c = await seedConnection(tx, 'slack');
      await tx.execute(sql`with m as (
        insert into members(id) select gen_random_uuid() from generate_series(1, ${size}) returning id
      ) insert into identities(connection_id, source_kind, external_id, member_id)
        select ${c}::uuid, 'slack', id || ':' || n, id from m cross join generate_series(1, 2) n`);
      await tx.execute(sql`insert into activity_events(connection_id, external_id, identity_id, type, occurred_at)
        select ${c}::uuid, id || ':' || bucket, id, 'message', (${start}) + bucket * interval '1 week'
        from identities cross join generate_series(0, 11) bucket`);
    });
    await t.superuser.query('analyze');
    await t.db.tenant(big, async (tx) => {
      await tx.execute(sql`set local work_mem = '4MB'`);
      const capture = vi.spyOn(tx, 'execute');
      let queries: SQL[];
      try {
        const page = await listMembers(tx, {
          sort: 'most_active',
          team: false,
          include: includes,
          limit: 25,
        });
        expect(page.members).toHaveLength(25);
        expect(page.members.every((m) => m.activityCount === 24)).toBe(true);
        expect(page.members.every((m) => m.activity12w?.every((n) => n === 2))).toBe(true);
        queries = capture.mock.calls.map(([q]) =>
          typeof q === 'string' ? sql.raw(q) : q.getSQL(),
        );
      } finally {
        capture.mockRestore();
      }
      const query = queries.find((q) =>
        new PgDialect().sqlToQuery(q).sql.includes('picked as materialized'),
      );
      if (!query) throw Error('missing page SQL');
      const text = new PgDialect().sqlToQuery(query).sql;
      // Always-on shape check; the actual row and spill bounds are performance-only.
      expect(text.slice(0, text.indexOf('picked as materialized'))).not.toContain(
        'filter (where e.bucket',
      );
      expect(text).toContain('am.id in (select member_id from page)');
      expect(text).toContain('order by ranked.sort_count desc');
      const ranking = text.slice(0, text.indexOf('picked as materialized'));
      expect(ranking).toContain('count(*)::int as n');
      expect(ranking).toContain('activity_events');
      expect(text).toContain('a.occurred_at::date');
      expect(ranking).not.toContain('a.occurred_at::date');
      expect(text).not.toContain('analytics_private');
      if (!benchmark) return;
      const explained = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
        sql`explain(analyze, buffers, verbose, format json) ${query}`,
      );
      const root = explained.rows[0]?.['QUERY PLAN'][0]?.Plan;
      if (!root) throw Error('missing plan');
      writeFileSync(
        join(tmpdir(), 'ocmgr-members-most-active-plan.json'),
        JSON.stringify(root, null, 2),
      );
      // Ranking still aggregates workspace-wide live activity. Bound only the
      // bucket aggregate and its raw reads; a whole-statement bound would reject
      // pass 1's intentional scalar count. A global histogram must fail below.
      const histogram = nodes(root).filter((n) =>
        n['Group Key']?.some((key) => /bucket|occurred_at\)?::date/.test(key)),
      );
      expect(histogram.length).toBeGreaterThan(0);
      for (const aggregate of histogram) {
        expect(aggregate['Actual Rows'] * aggregate['Actual Loops']).toBeLessThanOrEqual(26 * 12);
        const reads = nodes(aggregate).filter((n) => n['Relation Name'] === 'activity_events');
        expect(reads.length).toBeGreaterThan(0);
        expect(
          reads.reduce(
            (sum, read) =>
              sum +
              (read['Actual Rows'] + (read['Rows Removed by Filter'] ?? 0)) * read['Actual Loops'],
            0,
          ),
        ).toBeLessThanOrEqual(26 * 24);
        for (const node of nodes(aggregate)) expect(node['Sort Space Type']).not.toBe('Disk');
        // Disk Usage is this hash aggregate's own spill, whereas buffer totals
        // can include the scalar ranking CTE when this branch first reads page.
        expect(aggregate['Disk Usage'] ?? 0).toBe(0);
      }
      const windows = nodes(root).filter((n) => n['Node Type'] === 'WindowAgg');
      expect(windows).toHaveLength(1);
      for (const window of windows) {
        expect(window['Actual Rows'] * window['Actual Loops']).toBe(26);
        expect(
          nodes(window).some((n) => n['Node Type'] === 'Limit' && n['Actual Rows'] === 26),
        ).toBe(true);
      }
    });
  }, 600_000);
});
