/**
 * Batched reads the compatibility surfaces need and the native ones do not.
 *
 * `/api/v2` pages up to 200 rows at a time and its optional columns are the
 * expensive ones: a segment's `entityCount` is a saved filter evaluated, and a
 * contact's `activityCount*` windows are six trailing counts and a total.
 * Asked for one row at a time those are fine; asked for a page they are the
 * difference between one statement and six hundred.
 *
 * Both functions here take the whole page and answer for the whole page, in one
 * statement.
 */
import { schema, type TenantTx } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { RECORDED_MILESTONE_SQL } from './analytics-contribution.js';
import { notErasureTombstoneSql } from './erasedGuard.js';
import { needsBoundedMemberLookup } from './member-plan-estimate.js';
import { activityFrom, underestimatedActivityRelations } from './query.js';
import { type SegmentDefinition, segmentPredicate } from './segment-filter.js';

const { activityEvents, identities, members, memberProfiles, segmentMembers } = schema;

/** A segment from `listSegments`: no second read to do this. */
export interface SegmentCountInput {
  id: string;
  definition: SegmentDefinition;
}

/**
 * A segment's saved filter as a WHERE fragment over `m` and `p`, or `null` when
 * the segment has no filter at all.
 *
 * `null` rather than `true` is the whole point: a compiled filter opens with
 * `m.status = 'active'`, which on its own selects *everybody*, and a caller
 * that dropped that into an `or` would turn a segment of three explicit people
 * into a segment of the entire community. Every caller has to answer "and if
 * there is no filter?" out loud.
 *
 * Exported so the two places that evaluate a segment's membership — the counts
 * below and `/api/v2/contacts?segmentId=` — cannot disagree about what a
 * definition means: `entityCount` must count the members the listing returns.
 *
 * It delegates to `segmentPredicate` (ADR 0025), the *only* compiler: the SQL
 * here, the ids `segmentStatus` lists, and the
 * membership the materialiser writes are one filter compiled once, so a field
 * added to the language cannot be honoured by one surface and ignored by
 * another. It takes a transaction for the same reason `segmentPredicate` does —
 * a filter may name a tag, a custom field or another segment, and names resolve
 * to ids inside a workspace.
 */
export async function segmentFilterSql(
  tx: TenantTx,
  definition: SegmentDefinition | null | undefined,
): Promise<SQL | null> {
  return segmentPredicate(tx, definition);
}

/**
 * How many members each segment holds, for a whole page of segments at once.
 *
 * A segment's membership is the explicit list unioned with whatever the saved
 * filter matches, which is what `segmentStatus` computes — three statements
 * apiece, so a page of 200 segments would cost six hundred round trips and two
 * hundred member scans. This is one statement: a `union` of every segment's two
 * branches, tagged with the segment it came from, counted by group. `union`
 * rather than `union all` is what deduplicates a member who is both explicitly
 * added and matched by the filter, exactly as the set union in `segmentStatus`
 * does.
 *
 * Ids missing from the returned map have no members; a caller reading a count
 * off it should default to zero rather than treat absence as an error.
 */
export async function segmentMemberCounts(
  tx: TenantTx,
  segments: readonly SegmentCountInput[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (segments.length === 0) return out;
  const branches: SQL[] = [];
  let profiles: SQL | undefined;
  for (const segment of segments) {
    const id = sql`${segment.id}::uuid`;
    branches.push(sql`
      select ${id} as segment_id, sm.member_id as member_id
      from ${segmentMembers} sm
      where sm.segment_id = ${id}`);
    const saved = await segmentFilterSql(tx, segment.definition);
    if (saved === null) continue;
    profiles ??= (await needsBoundedMemberLookup(tx))
      ? sql`left join lateral (select p.* from ${memberProfiles} p
          where p.workspace_id = m.workspace_id and p.member_id = m.id offset 0) p on true`
      : sql`left join ${memberProfiles} p on p.member_id = m.id`;
    branches.push(sql`
      select ${id} as segment_id, m.id as member_id
      from ${members} m
      ${profiles}
      where ${saved}`);
  }
  const rows = (
    await tx.execute<{ segment_id: string; n: number }>(sql`
      select u.segment_id, count(*)::int as n
      from (${sql.join(branches, sql` union `)}) u
      group by u.segment_id
    `)
  ).rows;
  for (const row of rows) out.set(row.segment_id, row.n);
  return out;
}

/**
 * Not activity an erasure left behind: an erased member's retained rows, nor
 * an account an erasure redacted as a twin on a live member.
 * `contacts.ts` leaves both out of a contact's `recentActivities`, as the feed
 * does, so the counts must exclude them too. Static, rather than the feed's
 * constants, so the joined form below can carry it too; each subquery is
 * evaluated once per statement through the partial index on
 * `member.redacted`. Aliases `a` and `i`.
 */
const notErasedActivity = sql`${notErasureTombstoneSql(sql`i.member_id`)}
  and a.identity_id not in (
    select t.id::uuid from audit_events tomb
    cross join lateral jsonb_array_elements_text(
      case when jsonb_typeof(tomb.subjects -> 'twinIdentityIds') = 'array'
        then tomb.subjects -> 'twinIdentityIds' else '[]'::jsonb end
    ) t(id)
    where tomb.action = 'member.redacted' and t.id is not null
  )`;

/** The trailing windows `/api/v2`'s `activityCount*` columns name. */
export const ACTIVITY_WINDOWS = {
  activityCount7d: '7 days',
  activityCount28d: '28 days',
  activityCount8w: '8 weeks',
  activityCount12w: '12 weeks',
  activityCount6m: '6 months',
  activityCount1y: '1 year',
} as const;

export type ActivityWindowColumn = keyof typeof ACTIVITY_WINDOWS;

export interface MemberActivityCounts {
  activityCount7d: number;
  activityCount28d: number;
  activityCount8w: number;
  activityCount12w: number;
  activityCount6m: number;
  activityCount1y: number;
  activityCountAll: number;
}

/**
 * The seven counts for the members on one page.
 *
 * One grouped pass over `activity_events` restricted to those members, with a
 * `filter` per window — Postgres computes all seven in the same aggregate.
 *
 * The counts and nothing else: `activityCountsJoin` below also computes a
 * `last_activity`, because `sort=latest_activity` orders by it.
 *
 * A disproved activity/account estimate uses bounded account-to-event lookups
 * for the selected page. Lifetime counts deliberately retain the full history.
 *
 * Only call this when a column that needs it was asked for: the cheapest page
 * of contacts is the one that never touches the activity table.
 */
export async function memberActivityCounts(
  tx: TenantTx,
  memberIds: readonly string[],
): Promise<Map<string, MemberActivityCounts>> {
  const out = new Map<string, MemberActivityCounts>();
  const ids = [...new Set(memberIds)];
  if (ids.length === 0) return out;
  const windows = sql.join(
    Object.entries(ACTIVITY_WINDOWS).map(
      ([column, interval]) => sql`
        count(*) filter (where a.occurred_at >= now() - interval '${sql.raw(interval)}')::int
          as ${sql.raw(`"${column}"`)}`,
    ),
    sql`, `,
  );
  const rows = (
    await tx.execute<Record<string, unknown> & { member_id: string }>(sql`
      select i.member_id, ${windows},
             count(*)::int as "activityCountAll"
      ${activityFrom(await underestimatedActivityRelations(tx), true)}
      where i.member_id in (${sql.join(
        ids.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})
        and ${notErasedActivity} and a.type not in ${RECORDED_MILESTONE_SQL}
      group by i.member_id
    `)
  ).rows;
  for (const row of rows) {
    out.set(row.member_id, {
      activityCount7d: (row.activityCount7d as number) ?? 0,
      activityCount28d: (row.activityCount28d as number) ?? 0,
      activityCount8w: (row.activityCount8w as number) ?? 0,
      activityCount12w: (row.activityCount12w as number) ?? 0,
      activityCount6m: (row.activityCount6m as number) ?? 0,
      activityCount1y: (row.activityCount1y as number) ?? 0,
      activityCountAll: (row.activityCountAll as number) ?? 0,
    });
  }
  return out;
}

/**
 * The same seven numbers as columns on a members query — and `last_activity`
 * beside them, which is this join's alone — for the one case a second statement
 * cannot serve: `sort=activity_count_28d` and `sort=latest_activity`, where the
 * ORDER BY needs the value before the page has been chosen.
 *
 * Still one grouped pass over `activity_events` — a join to an aggregate, not
 * eight correlated subqueries — so the cost is a single scan rather than eight
 * per row.
 */
export const activityCountsJoin = sql`
  left join (
    select i.member_id,
           ${sql.join(
             Object.entries(ACTIVITY_WINDOWS).map(
               ([column, interval]) => sql`
                 count(*) filter (where a.occurred_at >= now() - interval '${sql.raw(interval)}')::int
                   as ${sql.raw(`"${column}"`)}`,
             ),
             sql`, `,
           )},
           count(*)::int as "activityCountAll",
           max(a.occurred_at) as last_activity
    from ${activityEvents} a
    join ${identities} i on i.id = a.identity_id
    where ${notErasedActivity} and a.type not in ${RECORDED_MILESTONE_SQL}
    group by i.member_id
  ) ac on ac.member_id = m.id`;
