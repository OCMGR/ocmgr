/**
 * The Members table: one page, three statements; four with activity.
 *
 * The screen shows, per person: their name and title, the organisation they
 * belong to, a chip per source account plus "+1 to review" when the matcher is
 * still proposing one, their tags, a twelve-week activity histogram with a
 * count, and when they were last seen. That is six different aggregates over
 * four tables, and the obvious implementation — page the members, then ask six
 * questions per row — would issue 151 queries for a 25-row page.
 *
 * The default page is **three** statements regardless of page size: the workspace
 * settings (which decide what "team" means), a bounded `count(*)` for the total, and
 * one `WITH` whose CTEs each group *once* over the page's member ids.
 * `test/screens.test.ts` counts the statements a page issues and asserts the
 * number rather than a bound, because this is the kind of thing that regresses
 * quietly the next time a column is added. Activity projections and sorts add
 * one erasure-constant read per page. Capped unfiltered views also read their
 * hourly size by workspace primary key. Passing `settingsIn` removes one read.
 * Nonempty activity sorts and profile-dependent counts/pages inspect the workspace's
 * estimated size. A severe statistics underestimate temporarily changes the
 * page's join policy, then restores the caller's settings.
 *
 * Unfiltered most-active ranking reads the hourly per-member index. Its order
 * (including the last_seen tie-break) can lag activity by one refresh interval;
 * missing members follow ranked rows, and a cold workspace uses live ranking.
 * Explicit filters and impact still aggregate live. Histograms and displayed
 * counts always read the chosen page's live events.
 *
 * Nothing here returns message text or an address. The chips are source names,
 * the histogram is counts, and `title` — the only personal field on the screen
 * — is behind `include`, like every other opt-in projection in this API.
 */
import { preciseIsoTimestamp, type SegmentFilter, type SourceKind } from '@ocmgr/core';
import {
  anyEstimateDisproved,
  lockWorkspace,
  schema,
  type TenantTx,
  withPlanRecovery,
} from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { contributedSinceSql } from './activity-types.js';
import { activityWindow } from './activity-window.js';
import { assertPersonalSelectionAllowed } from './agent-privacy.js';
import { RECORDED_MILESTONE_SQL } from './analytics-contribution.js';
import { boundPage } from './bound-cursor.js';
import {
  accountCountSql,
  accountLinkSql,
  accountSourcesSql,
  carrierConnectionSql,
  carrierIdentitySql,
  memberSourceSql,
} from './carriers.js';
import { hasAvatarSql } from './entity-images.js';
import {
  notErasedActivitySetSql,
  notErasedActivitySql,
  notErasureTombstoneSql,
} from './erasedGuard.js';
import { SegmentStatusError } from './errors.js';
import { impactWeight, impactWindow } from './impact.js';
import { memberTimestamp, parseInstantBound } from './instant.js';
import { workspaceMemberEstimate, workspaceMemberWitness } from './member-plan-estimate.js';
import {
  type MemberFilterRecovery,
  memberFilterRecovery,
  memberTagFilter,
} from './membership-filter.js';
import { resolvedOrganisationKeySql } from './organisation-alias-resolution.js';
import { type MemberSummary, underestimatedReviewRelations } from './query.js';
import { SourceFilterValidation } from './query-enums.js';
import {
  clampLimit,
  decodeKeysetCursor,
  decodeMemberSortCursor,
  encodeKeysetCursor,
  encodeMemberSortCursor,
  likeEscape,
  memberSearchSql,
} from './query-helpers.js';
import { maskEmailsIn, shownExternalId } from './review-export.js';
import { segmentPredicate } from './segment-filter.js';
import { getSegment } from './segment-store.js';
import {
  getWorkspaceSettings,
  isOutsideCommunitySetSql,
  isTeamMemberSetSql,
  teamFlagSql,
  type WorkspaceSettingsView,
} from './team-state.js';

const {
  activityEvents,
  identities,
  links,
  memberProfiles,
  members,
  memberTags,
  organisationMembers,
  organisations,
  reviewItems,
  segmentMemberships,
  segments,
  tags,
  customFields,
  memberCustomValues,
} = schema;

/** Twelve weeks, the width of the histogram and of the growth window. */
export const HISTOGRAM_WEEKS = 12;

/** Maximum exact list total; matches the web selection limit. Never cached. */
export const MEMBER_TOTAL_CAP = 10_000;

/**
 * `first_seen` is "Newest": the member whose earliest account arrived most
 * recently first. It is the sort the "New this month" view is read in, and the
 * one a community manager reaches for on a Monday to see who turned up.
 */
export const MEMBER_SORTS = ['last_seen', 'most_active', 'name', 'first_seen', 'impact'] as const;
export type MemberSort = (typeof MEMBER_SORTS)[number];

export const MEMBER_INCLUDES = [
  'activity',
  'accounts',
  'organisation',
  'tags',
  'segments',
  'review',
  'title',
  /** With `segment`: each row's status in it (ADR 0036, decision 6). */
  'status',
  /** Custom-field values, by key (ADR 0036, decision 10). Values somebody asserted. */
  'custom',
] as const;
export type MemberInclude = (typeof MEMBER_INCLUDES)[number];

export interface ListMembersOptions {
  /** Internal test seam, never exposed through a tool or route schema. */
  totalCapForTest?: number;
  hasNotes?: boolean;
  query?: string;
  source?: SourceKind;
  /**
   * Only members with an account on this connection, by id: two connections of
   * one kind (two generic webhooks) are two filters, not one.
   */
  connection?: string;
  company?: string;
  /** Only members seen at or after this instant. */
  seenSince?: string;
  /** At least one activity initiated by the member since this instant. */
  contributedSince?: string;
  tags?: readonly string[];
  /** An organisation, by key (`domain:acme.io`) or id. */
  organisation?: string;
  /**
   * `false` excludes the customer's own staff, which is what every count on
   * the screen means by "people". Omitted means everybody.
   */
  team?: boolean;
  /**
   * Only the people in this segment now, by id or by name (ADR 0036).
   *
   * Read off the materialised membership — the open `segment_memberships`
   * rows — rather than by compiling the segment's filter again, so the table
   * a segment's Members tab shows is exactly the set its `memberCount`
   * counts, explicit adds included. A segment not walked yet is the set the
   * write paths have materialised so far, which is what its count says too.
   */
  segment?: string;
  /**
   * A filter tree in the segment language (ADR 0025), compiled by
   * `segmentPredicate` — the one compiler — and `and`-ed with everything
   * above. An invalid tree is refused with the path of the problem.
   */
  filter?: SegmentFilter | Record<string, unknown>;
  /** Only these members — an explicit selection, for "Export selected" (ADR 0036). */
  memberIds?: readonly string[];
  /**
   * With `segment`: only the people whose status in it is this key — the
   * segment Members tab's status chip (ADR 0036, decision 6).
   */
  segmentStatus?: string;
  showSnoozed?: boolean;
  sort?: MemberSort;
  include?: readonly MemberInclude[];
  limit?: number;
  cursor?: string;
}

export interface MemberAccountView {
  identityId: string;
  source: SourceKind;
  /** The account id at the source; the chip's label is the source name. */
  externalId: string;
  /** The connection's display name. */
  connectionName?: string;
}

export interface MemberRowView extends MemberSummary {
  /** Only with `include: ["title"]`. The golden record's job title. */
  title?: string;
  /** Only with `include: ["organisation"]`. */
  organisation?: { id: string; key: string; name: string };
  /** Only with `include: ["accounts"]`. */
  accounts?: MemberAccountView[];
  /** Only with `include: ["tags"]`. */
  tags?: string[];
  /**
   * Only with `include: ["segments"]`: the segments this member is in now.
   *
   * From the materialised table, so it covers filter membership as well as
   * explicit adds — and it is one CTE joined to the page, like every other
   * projection here, rather than a filter evaluated per row.
   */
  segments?: string[];
  /** Only with `include: ["activity"]`: twelve weekly counts, oldest first. */
  activity12w?: number[];
  /** Only with `include: ["activity"]`: the sum of those twelve weeks. */
  activityCount?: number;
  /** Only with `include: ["review"]`: open review items proposing another account. */
  pendingReview?: number;
  /** Only with `segment` and `include: ["status"]`: the status in that segment. */
  segmentStatus?: string;
  segmentStatusSetByType?: string;
  snoozedUntil?: string;
  /** Only with `include: ["custom"]`: custom-field values by key. */
  customFields?: Record<string, string>;
  /** True when a team domain or the `team` tag says this is one of ours. */
  team?: boolean;
}

export interface ListMembersResult {
  members: MemberRowView[];
  total: number;
  totalCapped: boolean;
  estimatedTotal?: number;
  estimatedAt?: string;
  limit: number;
  nextCursor?: string;
  /** The sort that was applied, echoed so a client can render the control. */
  sort: MemberSort;
}

interface Row {
  has_avatar?: boolean;
  [column: string]: unknown;
  member_id: string;
  identity_count: number;
  link_count: number;
  sources: string[] | null;
  first_seen: string | null;
  last_seen: string | null;
  name: string | null;
  handle: string | null;
  title: string | null;
  accounts:
    | (Omit<MemberAccountView, 'connectionName'> & { connectionName?: string | null })[]
    | null;
  tag_names: string[] | null;
  segment_names: string[] | null;
  organisation_id: string | null;
  organisation_key: string | null;
  organisation_name: string | null;
  weeks: number[] | null;
  activity_count: number | null;
  pending_review: number | null;
  is_team: boolean | null;
  segment_status: string | null;
  segment_status_set_by_type: string | null;
  snoozed_until: Date | string | null;
  custom_values: Record<string, string> | null;
}

// Count calendar days from the first Monday, including the current partial
// week. A week spanning a clock change need not be exactly 604800 seconds.
const FIRST_MONDAY = sql`(date_trunc('week', now())::date - ${sql.raw(String(7 * (HISTOGRAM_WEEKS - 1)))})`;
const inActivityWindow = activityWindow({ since: sql`${FIRST_MONDAY}::timestamptz` }).includes(
  sql`a.occurred_at`,
);

/**
 * The WHERE for the member set, shared by the count and the page.
 *
 * `m` is `members`, `p` is `member_profiles`. Every clause is an `exists` over
 * an indexed column rather than a join, so adding a filter cannot multiply rows
 * and make `count(*)` lie.
 */
export function memberListFilters(
  options: ListMembersOptions,
  settings: WorkspaceSettingsView,
  extra: readonly SQL[] = [],
  recovery: MemberFilterRecovery = {},
): SQL {
  return sql.join(memberListFilterParts(options, settings, extra, recovery), sql` and `);
}

function memberListFilterParts(
  options: ListMembersOptions,
  settings: WorkspaceSettingsView,
  extra: readonly SQL[] = [],
  recovery: MemberFilterRecovery = {},
): SQL[] {
  SourceFilterValidation.parse(options);
  // Exclude both erased members and holders tombstoned with them.
  const parts = [sql`m.status = 'active' and ${notErasureTombstoneSql(sql`m.id`)}`, ...extra];
  if (options.memberIds !== undefined) {
    parts.push(
      options.memberIds.length === 0
        ? sql`false`
        : sql`m.id in (${sql.join(
            options.memberIds.map((id) => sql`${id}::uuid`),
            sql`, `,
          )})`,
    );
  }
  if (options.source !== undefined) {
    parts.push(memberSourceSql([options.source]));
  }
  if (options.connection !== undefined) {
    parts.push(
      sql`exists (select 1 from ${identities} sc where sc.member_id = m.id and sc.connection_id = ${options.connection}::uuid)`,
    );
  }
  if (options.company !== undefined && options.company !== '') {
    parts.push(sql`p.attrs->>'company' ilike ${`%${likeEscape(options.company)}%`}`);
  }
  if (options.seenSince !== undefined) {
    parts.push(
      sql`exists (select 1 from ${identities} ai where ai.member_id = m.id and ai.last_seen >= ${parseInstantBound('since', options.seenSince)}::timestamptz)`,
    );
  }
  if (options.contributedSince !== undefined)
    parts.push(contributedSinceSql(options.contributedSince));
  if (options.tags !== undefined && options.tags.length > 0) {
    parts.push(memberTagFilter(options.tags, recovery.tags));
  }
  if (options.organisation !== undefined && options.organisation.trim() !== '') {
    // The same normalisation every other surface applies to a caller's key
    // (`organisationKeyOf`), so `domain:Acme.io` is one organisation here too
    // — and a live alias, or the id of an aliased row, is its canonical
    // company, whose memberships are the only ones it has (ADR 0037).
    const key = resolvedOrganisationKeySql(options.organisation);
    parts.push(sql`exists (
      select 1 ${
        recovery.organisation
          ? sql`from lateral (
        select om.* from ${organisationMembers} om
        where om.workspace_id=m.workspace_id and om.member_id=m.id offset 0
      ) om cross join lateral (
        select og.* from ${organisations} og
        where og.workspace_id=om.workspace_id and og.id=om.organisation_id offset 0
      ) og`
          : sql`from ${organisationMembers} om join ${organisations} og on og.id=om.organisation_id`
      }
      where om.member_id = m.id and not om.erasure_pending and og.key = ${key}
    )`);
  }
  if (options.team === false) parts.push(sql`not ${isOutsideCommunitySetSql(settings)}`);
  else if (options.team === true) parts.push(isTeamMemberSetSql(settings));
  const q = options.query?.trim();
  if (q !== undefined && q !== '') {
    parts.push(memberSearchSql(q, { consideredHandles: true }));
  }
  return parts;
}

/**
 * The two clauses that need the database before they can be written: a
 * segment named by name, and a filter tree whose tags, segments and custom
 * fields resolve to ids inside this workspace.
 *
 * Neither is compiled here. The segment is its materialised membership, and
 * the tree goes through `segmentPredicate`, which is the only thing in the
 * product allowed to turn the language into SQL (ADR 0025, ADR 0036).
 */
export async function memberListExtras(
  tx: TenantTx,
  options: Pick<
    ListMembersOptions,
    'segment' | 'filter' | 'segmentStatus' | 'hasNotes' | 'showSnoozed'
  >,
): Promise<SQL[]> {
  const extra: SQL[] = [];
  /*
   * A status is somebody's status *in one segment*, so a status with no
   * segment names nothing to read it in. Refuse it as USAGE on every surface:
   * ignoring it would return everybody to a caller asking for "contacted".
   */
  const wantsStatus = options.segmentStatus !== undefined && options.segmentStatus.trim() !== '';
  if (wantsStatus && (options.segment === undefined || options.segment.trim() === '')) {
    throw new SegmentStatusError(
      'segment_status needs segment: a status is a member’s status in one segment.',
    );
  }
  if (options.segment !== undefined && options.segment.trim() !== '') {
    const segment = await getSegment(tx, options.segment.trim());
    extra.push(sql`exists (
      select 1 from ${segmentMemberships} smx
      where smx.member_id = m.id and smx.segment_id = ${segment.id}::uuid and smx.left_at is null
    )`);
    if (!options.showSnoozed)
      extra.push(sql`not ${statusInSegmentSql(segment.id, sql`snoozed_until > now()`)}`);
    if (wantsStatus) {
      extra.push(statusInSegmentSql(segment.id, sql`status = ${options.segmentStatus?.trim()}`));
    }
  }
  if (options.hasNotes !== undefined) {
    extra.push(
      (await segmentPredicate(tx, {
        filter: { field: 'contact.has_notes', op: 'is', value: options.hasNotes },
      })) ?? sql`false`,
    );
  }
  if (options.filter !== undefined) {
    const predicate = await segmentPredicate(tx, { filter: options.filter as SegmentFilter });
    // A tree always compiles to something; `null` is "no filter at all",
    // which a present `filter` cannot be — but it must never widen, so it is
    // the empty set rather than everybody.
    extra.push(predicate ?? sql`false`);
  }
  return extra;
}

/**
 * Whether the status `m` has in one segment answers `condition`, by the
 * precedence of `segmentStatusSql`. Inside `coalesce` Postgres may hash the
 * segment once instead of looking each member up. Until a large change reaches
 * the statistics, each lookup could read the whole segment.
 */
function statusInSegmentSql(segmentId: string, condition: SQL): SQL {
  const explicit = (member: SQL) => sql`select from segment_members e
    where e.segment_id = ${segmentId}::uuid and e.member_id = ${member}`;
  return sql`coalesce(exists (${explicit(sql`m.id`)} and ${condition}) or exists (
    select from segment_memberships f
    where f.segment_id = ${segmentId}::uuid and f.member_id = m.id and f.left_at is null
      and ${condition} and not coalesce(exists (${explicit(sql`f.member_id`)}), false)
  ), false)`;
}

/**
 * A member's status in one segment, as a scalar over `m`: the explicit row's,
 * then the open membership's — the same precedence `getSegmentMemberStatus`
 * reads with.
 */
function segmentStatusSql(
  segmentId: string,
  member: SQL,
  field: 'status' | 'set_by_type' | 'snoozed_until' = 'status',
): SQL {
  return sql`(select ${sql.identifier(field)} from (
    select status, set_by_type, snoozed_until, 0 as rank from segment_members where segment_id = ${segmentId}::uuid and member_id = ${member}
    union all
    select status, set_by_type, snoozed_until, 1 as rank from segment_memberships where segment_id = ${segmentId}::uuid and member_id = ${member} and left_at is null
  ) status_row order by rank limit 1)`;
}

/** Fold the already counted weeks into a fixed twelve-cell histogram. */
function weekBuckets() {
  const cells = [];
  for (let k = 0; k < HISTOGRAM_WEEKS; k += 1) {
    cells.push(sql`coalesce(sum(e.n) filter (where e.bucket = ${k}), 0)::int`);
  }
  return sql`array[${sql.join(cells, sql`, `)}]`;
}

/**
 * Per-member activity for the window, as a CTE.
 *
 * `scope` is the SQL that limits which members it aggregates: the page for
 * every sort but "most active first", which needs the counts before it can
 * choose a page at all.
 *
 * `erasure` is `notErasedActivitySql` over `i.member_id` and `i.id`, and
 * applies to each account before anything is counted, on every path: inside
 * the bounded identity lateral (so an erased account's events are never
 * probed), and on the joined rows of the grouped scan. It is `undefined` when
 * nothing has been erased, so no erasure predicate is needed.
 */
function activityCte(
  scope: SQL | null,
  erasure: SQL | undefined,
  histogram = true,
  bounded = false,
) {
  // A known small selection is a point read even without usable statistics.
  // Correlate both index keys rather than re-reading a tenant's event range
  // for each selected account. Broad sorts retain the grouped scan.
  const window = sql`
    ${
      bounded && scope !== null
        ? sql`from ${members} am
      cross join lateral (
        select i.id, i.member_id, i.workspace_id from ${identities} i
        where i.workspace_id = am.workspace_id and i.member_id = am.id
          ${erasure ? sql`and ${erasure}` : sql``}
        offset 0
      ) i
      cross join lateral (
        select a.occurred_at, a.type from ${activityEvents} a
        where a.workspace_id = i.workspace_id and a.identity_id = i.id
          and ${inActivityWindow}
        offset 0
      ) a`
        : sql`from ${activityEvents} a join ${identities} i on i.id = a.identity_id`
    }
    where a.type not in ${RECORDED_MILESTONE_SQL} and ${inActivityWindow}
      ${scope === null ? sql`` : bounded ? sql`and am.id in ${scope}` : sql`and i.member_id in ${scope}`}
      ${erasure && !(bounded && scope !== null) ? sql`and ${erasure}` : sql``}
  `;
  if (!histogram)
    return sql`select i.member_id, null::int[] as weeks, count(*)::int as n
      ${window} group by i.member_id`;
  // Count each member/week first. An inlined bucket expression inside twelve
  // FILTERs repeats timestamp arithmetic twelve times for every event. The
  // second aggregate sees at most twelve rows per member, regardless of
  // their activity volume. Keep empty cells for weeks without events.
  return sql`
    select e.member_id, ${weekBuckets()} as weeks, sum(e.n)::int as n
    from (
      select i.member_id,
        (a.occurred_at::date - ${FIRST_MONDAY}) / 7 as bucket,
        count(*)::int as n
      ${window}
      group by i.member_id, bucket
    ) e
    group by e.member_id
  `;
}

/** Latest ranking only; histogram/count projections remain live. Call in a fresh tenant transaction. */
export async function refreshMemberActivityRanks(tx: TenantTx): Promise<void> {
  // Erasure and graph rewrites take exclusive. Ingest can continue under shared.
  await lockWorkspace(tx, 'shared');
  // A dedicated two-integer namespace serializes rank refreshes per workspace.
  await tx.execute(sql`select pg_advisory_xact_lock(20261216, hashtext(${tx.workspaceId}))`);
  const erasure = await notErasedActivitySql(tx, {
    memberId: sql`i.member_id`,
    identityId: sql`i.id`,
  });
  // Compute the positive-count set once. The DELETE and UPSERT touch disjoint
  // keys, so both can share this statement's snapshot and materialized result.
  // Skip unchanged candidates before ON CONFLICT to avoid even locking them;
  // the conflict predicate also prevents no-op updates at the write boundary.
  // A big import can reach the hourly refresh before autoanalyze; a disproved
  // estimate must not turn the full-workspace aggregate into repeated nested loops.
  await withPlanRecovery(
    tx,
    (await underestimatedMemberActivity(tx, true)) && 'joins',
    async () => {
      await tx.execute(sql`
      with next_ranks as materialized (
        select m.workspace_id, m.id as member_id, a.n, m.last_seen
        from (${activityCte(null, erasure, false)}) a join members m on m.id = a.member_id
        where a.n > 0 and m.status = 'active' and ${notErasureTombstoneSql(sql`m.id`)}
      ), removed as (
        delete from member_activity_ranks r
        where not exists (select 1 from next_ranks nr
          where nr.workspace_id = r.workspace_id and nr.member_id = r.member_id)
      )
      insert into member_activity_ranks as r (workspace_id, member_id, n, last_seen)
      select nr.workspace_id, nr.member_id, nr.n, nr.last_seen
      from next_ranks nr left join member_activity_ranks prior
        on prior.workspace_id = nr.workspace_id and prior.member_id = nr.member_id
      where prior.member_id is null
        or (prior.n, prior.last_seen) is distinct from (nr.n, nr.last_seen)
      on conflict (workspace_id, member_id) do update
        set n = excluded.n, last_seen = excluded.last_seen
        where (r.n, r.last_seen) is distinct from (excluded.n, excluded.last_seen)
    `);
    },
  );
}

/**
 * How much of a name the `name` sort orders on (and its cursor carries): at
 * most 2,048 UTF-16 units, inside `decodeMemberSortCursor`'s 4,096.
 */
const NAME_SORT_CHARS = 1024;

// Aggregate inputs can retain old tenant statistics after members are analyzed.
// Probe base relations, without candidate/cursor/window selectivity; at most 80
// rows establish that a near-empty estimate is wrong. Ordinary sorts skip this.
async function underestimatedMemberActivity(
  tx: TenantTx,
  includeMembers = false,
): Promise<boolean> {
  return anyEstimateDisproved(
    tx,
    // The refresh also joins members; list reads already check their member scope.
    [...(includeMembers ? [members] : []), identities, activityEvents].map((relation) => ({
      select: sql`select id from ${relation}`,
      label: 'member_activity_sample',
    })),
  );
}

/**
 * Whether this tenant's identities are underestimated, for a page that is not
 * an aggregate sort.
 *
 * Every page decorates its members by joining them to their identities, and
 * counts their links through those identities. A one-row tenant estimate can
 * cause nested loops to scan the whole tenant per page row. Disabling nested
 * loops avoids those repeated scans. Link decoration also correlates each
 * picked row's workspace so lateral probes use composite indexes; constant
 * workspace correlation leaves index selection to the stale estimate.
 * The probe is `teamFlagSql`'s identities question, which the same page asks
 * whenever team domains are set, so a transaction asks it once.
 */
async function underestimatedPageIdentities(tx: TenantTx): Promise<boolean> {
  return anyEstimateDisproved(tx, [
    { select: sql`select workspace_id from ${identities}`, label: 'team_flag_relation_sample' },
  ]);
}

async function listMembersPage(
  tx: TenantTx,
  options: ListMembersOptions = {},
  settingsIn?: WorkspaceSettingsView,
): Promise<ListMembersResult> {
  SourceFilterValidation.parse(options);
  if (options.query?.trim()) assertPersonalSelectionAllowed(tx, 'contact.search');
  if (options.sort === 'name') assertPersonalSelectionAllowed(tx, 'contact.name');
  const settings = settingsIn ?? (await getWorkspaceSettings(tx));
  const limit = clampLimit(options.limit);
  const sort: MemberSort = options.sort ?? 'last_seen';
  /*
   * Every sort pages a keyset: the last row's whole sort key. An offset would
   * re-sort and walk past everything before the page, and move whenever a
   * member arrived above it. Each sort carries its own cursor shape; legacy
   * offset cursors are also accepted.
   */
  /** "After (time, id)" for a `desc nulls last, id` ordering on `column`. */
  const afterTime = (column: SQL, time: string | null, id: string) =>
    time === null
      ? sql`(${column} is null and m.id > ${id}::uuid)`
      : sql`(${column} < ${time}::timestamptz or
       (${column} = ${time}::timestamptz and m.id > ${id}::uuid) or ${column} is null)`;
  /*
   * The name sort's key is its first NAME_SORT_CHARS characters. The key rides
   * in the next page's cursor, and the cursor decoder refuses a name longer than
   * 4096 UTF-16 units, while a profile name is whatever a source sent — the
   * Common Room push alone takes 8,192 characters. Unbounded, a member with a
   * longer name would end the walk at the page they closed with an
   * InvalidCursorError. Names sharing their first NAME_SORT_CHARS characters
   * are ordered by id instead, which nobody reading a list can tell apart.
   */
  const nameKey = sql`left(lower(coalesce(p.attrs->>'name', p.attrs->>'handle', '')), ${sql.raw(String(NAME_SORT_CHARS))})`;
  const activityCount = sql`coalesce(act_all.n, 0)`;
  const impact = sql`coalesce(impact_totals.n, 0)`;
  let impactAnchor: string | undefined;
  let rankAfter: SQL = sql`true`;
  let unrankedAfter: SQL = sql`true`;
  let offset = 0;
  let after: SQL = sql`true`;
  if (sort === 'last_seen') {
    const cursor = decodeKeysetCursor(options.cursor, 'member');
    if ('offset' in cursor) offset = cursor.offset;
    else after = afterTime(sql`m.last_seen`, cursor.time, cursor.id);
  } else {
    const cursor = decodeMemberSortCursor(options.cursor, sort);
    if ('offset' in cursor) offset = cursor.offset;
    else {
      const key = cursor.keyset;
      if (key.sort === 'impact') impactAnchor = key.id;
      if (key.sort === 'most_active') {
        rankAfter =
          key.count <= 0
            ? sql`false`
            : sql`(r.n < ${key.count} or
          (r.n = ${key.count} and ${afterTime(sql`r.last_seen`, key.time, key.id)}))`;
        // Legacy live cursors use zero for the same zero-count tail.
        unrankedAfter = key.count <= 0 ? afterTime(sql`m.last_seen`, key.time, key.id) : sql`true`;
      }
      after =
        key.sort === 'impact'
          ? sql`(${impact} < (select coalesce(max(n), 0) from impact_totals where member_id = ${key.id}::uuid) or (${impact} = (select coalesce(max(n), 0) from impact_totals where member_id = ${key.id}::uuid) and m.id > ${key.id}::uuid))`
          : key.sort === 'first_seen'
            ? afterTime(sql`fsk.first_seen`, key.time, key.id)
            : key.sort === 'name'
              ? sql`(${nameKey} > ${key.name} or (${nameKey} = ${key.name} and m.id > ${key.id}::uuid))`
              : sql`(${activityCount} < ${key.count} or (${activityCount} = ${key.count} and ${afterTime(
                  sql`m.last_seen`,
                  key.time,
                  key.id,
                )}))`;
    }
  }
  const want = new Set(options.include ?? []);
  const filterParts = memberListFilterParts(
    options,
    settings,
    await memberListExtras(tx, options),
    await memberFilterRecovery(tx, options),
  );
  const where = sql.join(filterParts, sql` and `);
  // Scope explicit selections so they can use the per-identity activity index.
  // The count below decides whether to materialize them: a broad source filter
  // can select everyone, and materializing it prevents parallel aggregation.
  // `memberListFilterParts` always adds active status and adds exactly one
  // further predicate for team:false; neither alone narrows a typical workspace.
  const scopedActivity =
    sort === 'most_active' && filterParts.length > (options.team === false ? 2 : 1);
  // A cold/empty or zero-activity workspace keeps pass 1's live order. Presence is checked in
  // this transaction, never cached; deleting the last row also restores fallback.
  const rollupRank =
    sort === 'most_active' &&
    !scopedActivity &&
    Boolean((await tx.execute(sql`select 1 from member_activity_ranks limit 1`)).rows.length);
  // The segment the status column is about, when there is one.
  const statusSegment =
    want.has('status') && options.segment !== undefined && options.segment.trim() !== ''
      ? (await getSegment(tx, options.segment.trim())).id
      : undefined;

  const profileFilter =
    (options.query !== undefined && options.query.trim() !== '') ||
    (options.company !== undefined && options.company !== '') ||
    options.filter !== undefined;
  const aggregateSort = sort === 'impact' || (sort === 'most_active' && !rollupRank);
  const profilePreflight = profileFilter || sort === 'name';
  // Profile-dependent counts can encounter the same repeated scan before we
  // know their exact result size. Confirm tiny-estimate failure with a bounded
  // witness first. Healthy workspaces retain filter-first/hash profile plans;
  // forcing PK lookups there materially regresses large name/search pages.
  let workspaceEstimate = profilePreflight ? await workspaceMemberEstimate(tx) : undefined;
  let workspaceWitness: number | undefined;
  if (profilePreflight && workspaceEstimate !== undefined && workspaceEstimate < 10)
    workspaceWitness = await workspaceMemberWitness(tx, workspaceEstimate);
  const boundedProfiles =
    workspaceEstimate !== undefined &&
    workspaceWitness !== undefined &&
    workspaceWitness >= workspaceEstimate * 8;
  const profileLookup = sql`left join lateral (
        select p.* from ${memberProfiles} p
        where p.workspace_id = m.workspace_id and p.member_id = m.id offset 0
      ) p on true`;
  const countProfiles =
    boundedProfiles && profileFilter
      ? profileLookup
      : sql`left join ${memberProfiles} p on p.member_id = m.id`;
  const pickedProfiles =
    boundedProfiles && (sort === 'name' || (profileFilter && !aggregateSort))
      ? profileLookup
      : sql`left join ${memberProfiles} p on p.member_id = m.id`;
  // Count in this transaction, never from a process cache: filters depend on
  // live erasure, graph, classification and connection-trust state, and a
  // cache would outlive those changes (and rollbacks). Bounded at the cap, so
  // it stops once cap + 1 matches are found. Sparse filters may still scan more rows.
  const cap = options.totalCapForTest ?? MEMBER_TOTAL_CAP;
  if (!Number.isSafeInteger(cap) || cap < 1) throw new RangeError('Invalid member total cap');
  const [countRow] = (
    await tx.execute<{ n: number; jit: string; nestloop: string }>(sql`
      select count(*)::int as n, current_setting('jit') as jit,
             current_setting('enable_nestloop') as nestloop
      from (
        select 1 from ${members} m
        ${countProfiles}
        where ${where}
        limit ${cap + 1}
      ) capped_members
    `)
  ).rows;
  const observed = countRow?.n ?? 0;
  const totalCapped = observed > cap;
  const total = Math.min(observed, cap);
  if (aggregateSort && total > 0) {
    // A selective filter's estimate cannot establish tenant-statistics failure;
    // compare its observed lower bound with the *whole workspace* estimate instead.
    if (!profilePreflight) workspaceEstimate = await workspaceMemberEstimate(tx);
    if (
      workspaceEstimate !== undefined &&
      workspaceEstimate < 10 &&
      observed < workspaceEstimate * 8 &&
      workspaceWitness === undefined
    )
      workspaceWitness = await workspaceMemberWitness(tx, workspaceEstimate);
  }
  const recoverJoins = aggregateSort
    ? (workspaceEstimate !== undefined &&
        Math.max(observed, workspaceWitness ?? 0) >= workspaceEstimate * 8) ||
      (total > 0 && (await underestimatedMemberActivity(tx)))
    : total > 0 && (await underestimatedPageIdentities(tx));
  const boundedReviews =
    want.has('review') && total > 0 && (await underestimatedReviewRelations(tx));
  // Broad impact filters benefit from parallel aggregation. Keep the indexed,
  // materialized candidate path for intermediate selections, and be conservative
  // when statistics overestimate this workspace. Neither estimate freezes ids.
  // Capping must never classify a broad selection as small. Statistics guide
  // query shape only; they are not evidence for plan recovery (ADR 0039).
  const broadSize = totalCapped ? Math.max(cap + 1, workspaceEstimate ?? 0) : total;
  const smallSelection = !totalCapped && total <= 500;
  const inlineImpact =
    !recoverJoins &&
    workspaceEstimate !== undefined &&
    (totalCapped || broadSize > 500) &&
    broadSize >= workspaceEstimate * 0.8;

  // For near-workspace activity sorts the candidate join before grouping
  // repeats the filter and can spill a sort of every event. Apply it only
  // to the ranked members. A capped count proves only its observed minimum.
  const allActivity =
    !smallSelection &&
    !recoverJoins &&
    workspaceEstimate !== undefined &&
    observed >= workspaceEstimate * 0.9;

  // Live ranking (filtered or cold) needs scalar counts before choosing the
  // page. Warm unfiltered ranking uses the hourly index instead. Every sort
  // still scopes its exact twelve-week histogram to the chosen page ids.
  const sortsOnActivity = sort === 'most_active';
  const activityErasure =
    sortsOnActivity || want.has('activity')
      ? await notErasedActivitySql(tx, {
          memberId: sql`i.member_id`,
          identityId: sql`i.id`,
        })
      : undefined;
  const pageScope = sql`(select member_id from page)`;
  const boundedCustom =
    want.has('custom') &&
    (await anyEstimateDisproved(
      tx,
      [memberCustomValues, customFields].map((relation) => ({
        select: sql`select workspace_id from ${relation}`,
        label: 'member_custom_relation_sample',
      })),
    ));
  /**
   * The ordering, used twice: once as the `ORDER BY` that chooses the page and
   * once as a `row_number()` window so the outer select can put the rows back
   * in that order after the joins. A bare `row_number() over ()` would take
   * whatever order the executor happened to produce, which is stable right up
   * until a plan changes.
   */
  const orderBy =
    sort === 'impact'
      ? sql`${impact} desc, m.id`
      : sort === 'name'
        ? sql`${nameKey} asc nulls last, m.id`
        : sort === 'first_seen'
          ? // The member row has no first_seen; its earliest account does.
            sql`fsk.first_seen desc nulls last, m.id`
          : sort === 'most_active'
            ? sql`${activityCount} desc, m.last_seen desc nulls last, m.id`
            : sql`m.last_seen desc nulls last, m.id`;
  /** The sort key's value on each picked row, for the next page's cursor. */
  const sortKey =
    sort === 'first_seen'
      ? sql`fsk.first_seen as sort_time, null::text as sort_name, null::int as sort_count`
      : sort === 'name'
        ? sql`null::timestamptz as sort_time, ${nameKey} as sort_name, null::int as sort_count`
        : sort === 'most_active'
          ? sql`null::timestamptz as sort_time, null::text as sort_name, ${activityCount}::int as sort_count`
          : sql`null::timestamptz as sort_time, null::text as sort_name, null::int as sort_count`;

  // Materialize one aggregate for the filtered candidates and cursor anchor.
  // The anchor may no longer match the filters; its private ordering still
  // determines where the next page starts. Nothing puts that number on a row.
  const preCtes =
    sort === 'impact'
      ? sql`impact_candidates as ${inlineImpact ? sql`not materialized` : sql`materialized`} (
        select m.id, m.workspace_id from ${members} m left join ${memberProfiles} p on p.member_id = m.id
        where ${where}
      ), impact_scope as (
        select id, workspace_id from impact_candidates
        ${impactAnchor ? sql`union select id, workspace_id from ${members} where id = ${impactAnchor}::uuid` : sql``}
      ), impact_totals as materialized (
        select ai.member_id, sum(${impactWeight()}) as n
        from impact_scope s
        ${
          smallSelection
            ? sql`cross join lateral (
          select ai.id, ai.member_id, ai.workspace_id, ai.source_kind from identities ai
          where ai.workspace_id = s.workspace_id and ai.member_id = s.id offset 0
        ) ai cross join lateral (
          select ae.type, ae.occurred_at from activity_events ae
          where ae.workspace_id = ai.workspace_id and ae.identity_id = ai.id
            and ${impactWindow}
          offset 0
        ) ae`
            : sql`join identities ai on ai.member_id = s.id
        join activity_events ae on ae.identity_id = ai.id`
        }
        where ${impactWindow}
        and ${notErasedActivitySetSql(sql`ai.member_id`, sql`ai.id`)}
        group by ai.member_id
      ),`
      : scopedActivity
        ? sql`activity_candidates as ${smallSelection ? sql`materialized` : sql`not materialized`} (
          select m.id from ${members} m left join ${memberProfiles} p on p.member_id = m.id
          where ${where}
        ), act_all as (${activityCte(allActivity ? null : sql`(select id from activity_candidates)`, activityErasure, false, smallSelection)}),`
        : sortsOnActivity && !rollupRank
          ? sql`act_all as (${activityCte(null, activityErasure, false)}),`
          : sql``;

  const rollupPicked = sql`
    ranked_page as materialized (
      select m.id, m.workspace_id, m.last_seen, r.last_seen as sort_time,
             null::text as sort_name, r.n as sort_count
      from member_activity_ranks r
      cross join lateral (
        select m.* from members m
        where m.workspace_id = r.workspace_id and m.id = r.member_id offset 0
      ) m
      where ${where} and ${rankAfter}
      order by r.n desc nulls last, r.last_seen desc nulls last, r.member_id
      limit ${offset + limit + 1}
    ), unranked_page as (
      select m.id, m.workspace_id, m.last_seen, m.last_seen as sort_time,
             null::text as sort_name, -1::int as sort_count
      from members m
      where (select count(*) from ranked_page) < ${offset + limit + 1}
        and ${where} and ${unrankedAfter}
        and not exists (select 1 from member_activity_ranks r
          where r.workspace_id = m.workspace_id and r.member_id = m.id)
      order by m.last_seen desc nulls last, m.id
      limit greatest(0, ${offset + limit + 1} - (select count(*) from ranked_page))
    ), picked as materialized (
      select chosen.*, row_number() over (
        order by sort_count desc, sort_time desc nulls last, id
      ) as ord from (
        select * from (select * from ranked_page union all select * from unranked_page) candidates
        order by sort_count desc, sort_time desc nulls last, id
        limit ${limit + 1} offset ${offset}
      ) chosen
    ),`;

  // Correction and manual-activity carriers are not linked accounts.
  // The count read the caller's settings; they are restored whatever happens.
  const fetched = await withPlanRecovery(
    tx,
    recoverJoins && 'joins',
    async () =>
      (
        await tx.execute<
          Row & {
            sort_time: string | null;
            sort_name: string | null;
            sort_count: number | null;
          }
        >(sql`
      with ${
        rollupRank
          ? rollupPicked
          : sql`${preCtes}
      picked as materialized (
        ${
          // A WindowAgg before LIMIT requires sorting every candidate. Rank
          // only the chosen rows, allowing the inner sort to use top-N heapsort.
          sortsOnActivity
            ? sql`select ranked.*, row_number() over (
            order by ranked.sort_count desc, ranked.last_seen desc nulls last, ranked.id
          ) as ord from (`
            : sql``
        }
        select m.id, m.workspace_id, m.last_seen, ${sortKey}
        ${sortsOnActivity ? sql`` : sql`, row_number() over (order by ${orderBy}) as ord`}
        from ${members} m
        ${pickedProfiles}
        ${scopedActivity ? sql`join activity_candidates ac on ac.id = m.id` : sql``}
        ${sortsOnActivity ? sql`left join act_all on act_all.member_id = m.id` : sql``}
        ${sort === 'impact' ? sql`join impact_candidates ic on ic.id = m.id left join impact_totals on impact_totals.member_id = m.id` : sql``}
        ${
          sort === 'first_seen'
            ? sql`left join lateral (
          select min(fi.first_seen) as first_seen from ${identities} fi where fi.member_id = m.id
        ) fsk on true`
            : sql``
        }
        where ${sort === 'impact' || scopedActivity ? sql`true` : where} and (${after})
        order by ${orderBy}
        limit ${limit + 1} offset ${offset}
        ${sortsOnActivity ? sql`) ranked` : sql``}
      ),`
      }
      page as (
        select m.id as member_id, ${hasAvatarSql(sql`m.id`)} as has_avatar,
               ${accountCountSql()} as identity_count,
               ${accountSourcesSql()} as sources,
               ${memberTimestamp(sql`min(i.first_seen)`)} as first_seen,
               ${memberTimestamp(sql`m.last_seen`)} as last_seen,
               p.attrs->>'name' as name,
               p.attrs->>'handle' as handle,
               ${want.has('title') ? sql`p.attrs->>'title'` : sql`null::text`} as title,
               ${await teamFlagSql(tx, settings)} as is_team,
               m.ord, ${memberTimestamp(sql`m.sort_time`)} as sort_time, m.sort_name, m.sort_count
        from picked m
        left join ${identities} i on i.member_id = m.id
        left join ${memberProfiles} p on p.member_id = m.id
        group by m.id, m.last_seen, m.ord, m.sort_time, m.sort_name, m.sort_count, p.attrs
      ),
      lnk as (
        select i.member_id, count(*)::int as n
        ${
          recoverJoins
            ? // Keep the page's identities ahead of links. A plain join can
              // read every tenant identity and link before applying the page.
              // Per-row workspace correlation preserves composite index probes
              // even when the tenant estimate is one row.
              sql`from picked pm
                cross join lateral (
                  select i.id, i.member_id, i.workspace_id from ${identities} i
                  where i.workspace_id = pm.workspace_id and i.member_id = pm.id offset 0
                ) i
                cross join lateral (
                  select l.id from ${links} l
                  where l.workspace_id = i.workspace_id and l.a_identity_id = i.id
                    and l.removed_at is null and ${accountLinkSql(sql`l`)} offset 0
                ) l`
            : sql`from ${links} l join ${identities} i on i.id = l.a_identity_id
                where l.removed_at is null and ${accountLinkSql(sql`l`)} and i.member_id in ${pageScope}`
        }
        group by i.member_id
      )
      ${
        want.has('accounts')
          ? sql`, acct as (
        select i.member_id,
               jsonb_agg(jsonb_build_object(
                 'identityId', i.id, 'source', i.source_kind, 'externalId', i.external_id,
                 'connectionName', (select cn.name from ${schema.connections} cn
                   where cn.workspace_id = i.workspace_id and cn.id = i.connection_id
                     and not coalesce(${carrierConnectionSql(sql`cn`)}, false))
               ) order by i.source_kind, i.external_id) as accounts
        from ${identities} i where i.member_id in ${pageScope} and not ${carrierIdentitySql(sql`i`)} group by i.member_id
      )`
          : sql``
      }
      ${
        want.has('tags')
          ? sql`, tg as (
        select mt.member_id, array_agg(t.name order by lower(t.name)) as tag_names
        from ${memberTags} mt join ${tags} t on t.id = mt.tag_id
        where t.deleted_at is null and mt.member_id in ${pageScope}
        group by mt.member_id
      )`
          : sql``
      }
      ${
        want.has('segments')
          ? sql`, seg as (
        select sm.member_id, array_agg(sg.name order by lower(sg.name)) as segment_names
        from ${segmentMemberships} sm join ${segments} sg on sg.id = sm.segment_id
        where sm.left_at is null and sg.deleted_at is null and sm.member_id in ${pageScope}
        group by sm.member_id
      )`
          : sql``
      }
      ${
        want.has('organisation')
          ? sql`, org as (
        select distinct on (om.member_id)
               om.member_id, o.id as organisation_id, o.key as organisation_key, o.name as organisation_name
        from ${organisationMembers} om join ${organisations} o on o.id = om.organisation_id
        where om.member_id in ${pageScope} and not om.erasure_pending
        order by om.member_id, (o.kind = 'email_domain') desc, o.member_count desc, o.name
      )`
          : sql``
      }
      ${
        want.has('review')
          ? sql`, rev as (
        select i.member_id, count(distinct r.id)::int as n
        ${
          boundedReviews
            ? sql`from picked pm
          cross join lateral (
            select i.id, i.member_id, i.workspace_id from ${identities} i
            where i.workspace_id = pm.workspace_id and i.member_id = pm.id offset 0
          ) i
          cross join lateral (
            select r.id from ${reviewItems} r
            where r.workspace_id = i.workspace_id
              and (r.a_identity_id = i.id or r.b_identity_id = i.id)
              and r.status in ('open', 'skipped') offset 0
          ) r`
            : sql`from ${reviewItems} r
          join ${identities} i on i.id = r.a_identity_id or i.id = r.b_identity_id
          where r.status in ('open', 'skipped') and i.member_id in ${pageScope}`
        }
        group by i.member_id
      )`
          : sql``
      }
      ${
        want.has('activity')
          ? sql`, act as (${activityCte(pageScope, activityErasure, true, true)})`
          : sql``
      }
      ${
        want.has('custom')
          ? sql`, cust as (
        select mcv.member_id, jsonb_object_agg(cf.key, mcv.value) as custom_values
        ${
          boundedCustom
            ? sql`from picked pm
        cross join lateral (
          select mcv.* from ${memberCustomValues} mcv
          where mcv.workspace_id = pm.workspace_id and mcv.member_id = pm.id
            and mcv.value is not null offset 0
        ) mcv cross join lateral (
          select cf.key from ${customFields} cf
          where cf.workspace_id = mcv.workspace_id and cf.id = mcv.field_id offset 0
        ) cf`
            : sql`from ${memberCustomValues} mcv join ${customFields} cf on cf.id = mcv.field_id
        where mcv.member_id in ${pageScope} and mcv.value is not null`
        }
        group by mcv.member_id
      )`
          : sql``
      }
      select page.*,
             coalesce(lnk.n, 0) as link_count
             ${want.has('accounts') ? sql`, acct.accounts` : sql`, null::jsonb as accounts`}
             ${want.has('tags') ? sql`, tg.tag_names` : sql`, null::text[] as tag_names`}
             ${want.has('segments') ? sql`, seg.segment_names` : sql`, null::text[] as segment_names`}
             ${
               want.has('organisation')
                 ? sql`, org.organisation_id, org.organisation_key, org.organisation_name`
                 : sql`, null::uuid as organisation_id, null::text as organisation_key, null::text as organisation_name`
}
             ${want.has('review') ? sql`, rev.n as pending_review` : sql`, null::int as pending_review`}
             ${
               statusSegment !== undefined
                 ? sql`, ${segmentStatusSql(statusSegment, sql`page.member_id`)} as segment_status, ${segmentStatusSql(statusSegment, sql`page.member_id`, 'set_by_type')}::text as segment_status_set_by_type, ${segmentStatusSql(statusSegment, sql`page.member_id`, 'snoozed_until')} as snoozed_until`
                 : sql`, null::text as segment_status, null::text as segment_status_set_by_type, null::timestamptz as snoozed_until`
}
             ${want.has('custom') ? sql`, cust.custom_values` : sql`, null::jsonb as custom_values`}
             ${
               want.has('activity')
                 ? sql`, act.weeks, act.n as activity_count`
                 : sql`, null::int[] as weeks, null::int as activity_count`
}
      from page
      left join lnk on lnk.member_id = page.member_id
      ${want.has('accounts') ? sql`left join acct on acct.member_id = page.member_id` : sql``}
      ${want.has('tags') ? sql`left join tg on tg.member_id = page.member_id` : sql``}
      ${want.has('segments') ? sql`left join seg on seg.member_id = page.member_id` : sql``}
      ${want.has('organisation') ? sql`left join org on org.member_id = page.member_id` : sql``}
      ${want.has('review') ? sql`left join rev on rev.member_id = page.member_id` : sql``}
      ${want.has('custom') ? sql`left join cust on cust.member_id = page.member_id` : sql``}
      ${want.has('activity') ? sql`left join act on act.member_id = page.member_id` : sql``}
      order by page.ord
    `)
      ).rows,
    { jit: countRow?.jit, nestloop: countRow?.nestloop },
  );

  const rows = fetched.slice(0, limit);
  const result: ListMembersResult = {
    members: rows.map((r) => view(r, want)),
    total,
    totalCapped,
    limit,
    sort,
  };
  if (totalCapped && isUnfilteredMemberView(options)) {
    const [size] = (
      await tx.execute<{
        everyone: number;
        community: number;
        team: number;
        computed_at: Date | string;
      }>(sql`
      select everyone, community, team, computed_at
      from analytics_private.member_view_sizes where workspace_id = ${tx.workspaceId}::uuid
    `)
    ).rows;
    if (size) {
      result.estimatedTotal =
        options.team === false ? size.community : options.team === true ? size.team : size.everyone;
      result.estimatedAt = new Date(size.computed_at).toISOString();
    }
  }
  const last = rows.at(-1);
  if (fetched.length > limit && last) {
    result.nextCursor =
      sort === 'impact'
        ? encodeMemberSortCursor({ sort, id: last.member_id })
        : sort === 'last_seen'
          ? encodeKeysetCursor('member', last.last_seen, last.member_id)
          : sort === 'first_seen'
            ? encodeMemberSortCursor({ sort, time: last.sort_time, id: last.member_id })
            : sort === 'name'
              ? encodeMemberSortCursor({ sort, name: last.sort_name ?? '', id: last.member_id })
              : encodeMemberSortCursor({
                  sort,
                  count: last.sort_count ?? 0,
                  time: rollupRank ? last.sort_time : last.last_seen,
                  id: last.member_id,
                });
  }
  return result;
}

function view(r: Row, want: Set<MemberInclude>): MemberRowView {
  const firstSeen = r.first_seen === null ? undefined : preciseIsoTimestamp(r.first_seen);
  const lastSeen = r.last_seen === null ? undefined : preciseIsoTimestamp(r.last_seen);
  const row: MemberRowView = {
    memberId: r.member_id,
    hasAvatar: r.has_avatar === true,
    ...(r.name !== null ? { name: maskEmailsIn(r.name) } : {}),
    ...(r.handle !== null ? { handle: maskEmailsIn(r.handle) } : {}),
    sources: [...new Set(r.sources ?? [])].sort() as SourceKind[],
    identityCount: r.identity_count,
    linkCount: r.link_count,
    ...(firstSeen !== undefined ? { firstSeen } : {}),
    ...(lastSeen !== undefined ? { lastSeen } : {}),
    team: r.is_team === true,
  };
  if (want.has('title') && r.title !== null) row.title = maskEmailsIn(r.title);
  // An account id can be an address (`primary_email:ada@acme.io`); the list is
  // a default read, so it is masked as `get_member` masks it.
  if (want.has('accounts')) {
    row.accounts = (r.accounts ?? []).map(({ connectionName, ...a }) => ({
      ...a,
      ...(connectionName ? { connectionName } : {}),
      externalId: shownExternalId(a.externalId),
    }));
  }
  if (want.has('tags')) row.tags = r.tag_names ?? [];
  if (want.has('segments')) row.segments = r.segment_names ?? [];
  if (want.has('organisation') && r.organisation_id !== null) {
    row.organisation = {
      id: r.organisation_id,
      key: r.organisation_key ?? '',
      name: r.organisation_name ?? '',
    };
  }
  if (want.has('review')) row.pendingReview = r.pending_review ?? 0;
  if (r.snoozed_until != null) row.snoozedUntil = new Date(r.snoozed_until).toISOString();
  if (r.segment_status_set_by_type !== null)
    row.segmentStatusSetByType = r.segment_status_set_by_type;
  if (r.segment_status !== null) row.segmentStatus = r.segment_status;
  if (want.has('custom'))
    row.customFields = Object.fromEntries(
      Object.entries(r.custom_values ?? {}).map(([key, value]) => [
        key,
        typeof value === 'string' ? maskEmailsIn(value) : value,
      ]),
    );
  if (want.has('activity')) {
    // A member with no activity in the window gets twelve zeroes rather than
    // nothing: the histogram is a fixed twelve columns, and a short array would
    // draw a bar in the wrong week.
    row.activity12w = r.weeks ?? new Array<number>(HISTOGRAM_WEEKS).fill(0);
    row.activityCount = r.activity_count ?? 0;
  }
  return row;
}

/** Every member id matching the filters, for the export path. */
export async function listMemberIds(
  tx: TenantTx,
  options: ListMembersOptions = {},
  settingsIn?: WorkspaceSettingsView,
  maximum?: number,
): Promise<string[]> {
  SourceFilterValidation.parse(options);
  if (options.query?.trim()) assertPersonalSelectionAllowed(tx, 'contact.search');
  const settings = settingsIn ?? (await getWorkspaceSettings(tx));
  const where = memberListFilters(
    options,
    settings,
    await memberListExtras(tx, options),
    await memberFilterRecovery(tx, options),
  );
  const rows = (
    await tx.execute<{ member_id: string }>(sql`
      select m.id as member_id
      from ${members} m
      left join ${memberProfiles} p on p.member_id = m.id
      where ${where}
      order by m.created_at, m.id
      ${maximum === undefined ? sql`` : sql`limit ${maximum}`}
    `)
  ).rows;
  return rows.map((r) => r.member_id);
}

export function listMembers(
  tx: TenantTx,
  options: NonNullable<Parameters<typeof listMembersPage>[1]> = {},
  settingsIn?: WorkspaceSettingsView,
) {
  return boundPage(
    tx.workspaceId,
    'listMembers',
    { ...options, sort: options.sort ?? 'last_seen' },
    (page) => listMembersPage(tx, page, settingsIn),
  );
}

/** Only these three whole-workspace views have an hourly size. Paging and
 * projections do not narrow the view; even empty explicit filters opt out. */
export function isUnfilteredMemberView(options: ListMembersOptions): boolean {
  return [
    options.query,
    options.source,
    options.connection,
    options.company,
    options.seenSince,
    options.contributedSince,
    options.tags,
    options.organisation,
    options.segment,
    options.filter,
    options.memberIds,
    options.segmentStatus,
    options.hasNotes,
  ].every((value) => value === undefined);
}

/** An as-of, non-personal aggregate: an erased member can remain in it until
 * the next hourly refresh. No member ids or values are retained here. */
export async function refreshMemberViewSizes(tx: TenantTx): Promise<void> {
  const settings = await getWorkspaceSettings(tx);
  // Three exact counts over every active member: seconds at ~500k members, so
  // this statement gets more than the request budget, and the caller's own
  // timeout is restored afterwards for whatever its transaction does next.
  const [budget] = (
    await tx.execute<{ previous: string }>(
      sql`select current_setting('statement_timeout') as previous, set_config('statement_timeout', '5min', true)`,
    )
  ).rows;
  await tx.execute(sql`
    insert into analytics_private.member_view_sizes as sizes (workspace_id, everyone, community, team, computed_at)
    select ${tx.workspaceId}::uuid, count(*)::int,
      count(*) filter (where ${memberListFilters({ team: false }, settings)})::int,
      count(*) filter (where ${memberListFilters({ team: true }, settings)})::int,
      statement_timestamp()
    from ${members} m where ${memberListFilters({}, settings)}
    on conflict (workspace_id) do update set everyone = excluded.everyone,
      community = excluded.community, team = excluded.team, computed_at = excluded.computed_at
    where sizes.computed_at <= excluded.computed_at
  `);
  if (budget)
    await tx.execute(sql`select set_config('statement_timeout', ${budget.previous}, true)`);
}
