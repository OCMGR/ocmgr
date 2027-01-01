/**
 * Three shared reads for the segment surfaces.
 *
 * `/v1/segments`, `ocmgr segments …` and MCP share these engine calls so the
 * API and CLI do not duplicate SQL, which neither package is allowed to hold.
 *
 * 1. **`previewSegment`** — what a filter would select, before anybody saves
 *    it. It compiles through `segmentPredicate` like every other evaluation, so
 *    the number the filter builder shows and the number `segments status`
 *    reports afterwards come from one compiler (ADR 0025).
 * 2. **`segmentHistoryFor`** — `segmentHistory` addressed by name as well as by
 *    id, with each member's name attached. A feed of forty uuids is not a feed
 *    anybody reads, and looking the names up one row at a time on a surface is
 *    how a page of history becomes forty round trips.
 * 3. **`materialisedSegmentCounts`** — the open-membership count for a *page*
 *    of segments in one statement. `segmentMembershipCounts` answers for one
 *    segment; `/api/v2/segments?cols=entityCount` needs two hundred, without
 *    re-evaluating every filter on the page.
 *
 * Nothing here writes.
 */
import {
  ActivityWhere,
  describeDefinition,
  preciseIsoTimestamp,
  type SegmentFilter,
  type SourceKind,
} from '@ocmgr/core';
import { anyEstimateDisproved, schema, type TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { NON_CONTRIBUTION_TYPES } from './analytics-contribution.js';
import { accountCountSql, accountLinkSql, accountSourcesSql } from './carriers.js';
import { chunk } from './chunk.js';
import { notErasedActivitySql, notErasureTombstoneSql } from './erasedGuard.js';
import { memberTimestamp } from './instant.js';
import { needsBoundedMemberLookup } from './member-plan-estimate.js';
import { maskEmailsIn } from './review-export.js';
import { type SegmentDefinition, segmentFields, segmentPredicate } from './segment-filter.js';
import { filterReferences } from './segment-filter-references.js';
import {
  type SegmentHistoryOptions,
  type SegmentHistoryResult,
  type SegmentTransitionRow,
  segmentHistory,
} from './segment-membership.js';
import {
  getWorkspaceSettings,
  isOutsideCommunitySetSql,
  isTeamMemberSetSql,
} from './team-state.js';

const { identities, links, memberProfiles, members, segmentMemberships } = schema;

/** How many people a preview shows. Small on purpose: it is a sample, not a page. */
export const PREVIEW_SAMPLE = 10;

interface PreviewRow {
  [column: string]: unknown;
  member_id: string;
  identity_count: number;
  link_count: number;
  sources: string[] | null;
  first_seen: string | null;
  last_seen: string | null;
  attrs: Record<string, string | string[]> | null;
}

function first(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

/**
 * The compact member shape, built here rather than through `searchMembers`.
 *
 * `searchMembers` takes `MemberFilters` — the five legacy keys — and there is
 * no way to hand it a compiled predicate, so a preview that went through it
 * would be a preview of a different language than the one being saved.
 */
export interface PreviewSegmentResult {
  sentence: string;
  teamExcluded?: number;
  /** Everybody the filter selects, not just the sample. */
  count: number;
  /** At most {@link PREVIEW_SAMPLE} of them, most recently seen first. */
  sample: {
    organisation?: { id: string; key: string; name: string };
    memberId: string;
    name?: string;
    handle?: string;
    sources: SourceKind[];
    identityCount: number;
    linkCount: number;
    firstSeen?: string;
    lastSeen?: string;
  }[];
}

/**
 * What a filter would select, without saving it.
 *
 * No addresses and no golden record: the same projection `search_members`
 * returns, for the same reason (AGENTS.md, "reads are minimal by default"). A
 * filter builder needs to know *whether it has the right people*, which names
 * and handles answer, and a preview is the one call somebody makes over and
 * over while typing.
 *
 * A filter that compiles to nothing — which `parseSegmentFilter` refuses before
 * this is reached, and which a definition with no `filter` key would be — is
 * `{count: 0, sample: []}` rather than the whole community. `segmentPredicate`
 * returns `null` for it and the alternative is the mistake that file warns
 * about at length.
 */
export async function previewSegment(
  tx: TenantTx,
  definition: SegmentDefinition | { filter: SegmentFilter },
  options: { limit?: number; team?: boolean } = {},
): Promise<PreviewSegmentResult> {
  const referenceLabels: Record<string, string> = {};
  const resolved = await filterReferences(tx, 'legacy', referenceLabels)(definition);
  const compiled = await segmentPredicate(tx, resolved as SegmentDefinition);
  const sentence = describeDefinition(resolved, await segmentFields(tx), referenceLabels);
  if (compiled === null)
    return {
      count: 0,
      sample: [],
      sentence,
      ...(options.team === true ? {} : { teamExcluded: 0 }),
    };
  /*
   * Not an erased member, nor a holder tombstoned with one: their status stays
   * `active`, so the compiled filter admits them, while the Members table this
   * is compared with and the membership a saved segment materialises both leave
   * them out. Keeping them in the preview would count people neither shows.
   */
  // Headline counts default to community; Save as segment can explicitly preview everyone.
  const community =
    options.team === true
      ? sql`true`
      : sql`not ${isOutsideCommunitySetSql(await getWorkspaceSettings(tx), sql`m.id`)}`;
  const predicate = sql`(${compiled} and ${notErasureTombstoneSql(sql`m.id`)} and ${community})`;
  // A newly ingested tenant can be estimated as one row. Member, profile and
  // account statistics refresh independently; healthy joins retain their plans.
  const bounded = await needsBoundedMemberLookup(tx);
  const boundedProfiles =
    bounded ||
    (await anyEstimateDisproved(tx, [
      {
        select: sql`select workspace_id from ${memberProfiles}`,
        label: 'segment_preview_profile_sample',
      },
    ]));
  const profiles = boundedProfiles
    ? sql`left join lateral (select p.* from ${memberProfiles} p
        where p.workspace_id = m.workspace_id and p.member_id = m.id offset 0) p on true`
    : sql`left join ${memberProfiles} p on p.member_id = m.id`;
  const limit = Math.min(Math.max(options.limit ?? PREVIEW_SAMPLE, 1), PREVIEW_SAMPLE);
  const [counted] = (
    await tx.execute<{ n: number; team_excluded: number }>(sql`
      select count(*) filter (where ${community})::int as n,
        count(*) filter (where ${isTeamMemberSetSql(await getWorkspaceSettings(tx), sql`m.id`)})::int as team_excluded
      from ${members} m
      ${profiles}
      where ${compiled} and ${notErasureTombstoneSql(sql`m.id`)}
    `)
  ).rows;
  const count = counted?.n ?? 0;
  const scope = options.team === true ? {} : { teamExcluded: counted?.team_excluded ?? 0 };
  if (count === 0) return { count: 0, sample: [], sentence, ...scope };
  const boundedAccounts =
    bounded ||
    (await anyEstimateDisproved(tx, [
      {
        select: sql`select workspace_id from ${identities}`,
        label: 'member_link_relation_sample',
      },
    ]));
  const accounts = boundedAccounts
    ? sql`left join lateral (select i.* from ${identities} i
        where i.workspace_id = m.workspace_id and i.member_id = m.id offset 0) i on true`
    : sql`left join ${identities} i on i.member_id = m.id`;
  // Link history and account statistics refresh independently. The sample is
  // small, but a stale scalar join can scan every link once per sample row.
  const boundedLinks = await anyEstimateDisproved(tx, [
    { select: sql`select workspace_id from ${identities}`, label: 'member_link_relation_sample' },
    { select: sql`select workspace_id from ${links}`, label: 'member_link_relation_sample' },
  ]);
  const linkCount = boundedLinks
    ? sql`select count(*)::int from ${identities} li
        cross join lateral (
          select l.id from ${links} l
          where l.workspace_id = li.workspace_id and l.a_identity_id = li.id
            and l.removed_at is null and ${accountLinkSql(sql`l`)} offset 0
        ) l
        where li.workspace_id = m.workspace_id and li.member_id = m.id`
    : sql`select count(*)::int from ${links} l
        join ${identities} li on li.id = l.a_identity_id
        where l.removed_at is null and ${accountLinkSql(sql`l`)} and li.member_id = m.id`;
  const rows = (
    await tx.execute<PreviewRow>(sql`
      select m.id as member_id,
             ${accountCountSql()} as identity_count,
             ${accountSourcesSql()} as sources,
             ${memberTimestamp(sql`min(i.first_seen)`)} as first_seen,
             ${memberTimestamp(sql`max(i.last_seen)`)} as last_seen,
             p.attrs as attrs,
             (${linkCount}) as link_count
      from ${members} m
      ${accounts}
      ${profiles}
      where ${predicate}
      group by m.id, p.attrs
      order by max(i.last_seen) desc nulls last, m.id
      limit ${limit}
    `)
  ).rows;
  // Same survivorship as search_members: corporate domain first, then size/name.
  // Only the ten selected members are read; no address fields leave this call.
  const organisations = (
    await tx.execute<{ member_id: string; id: string; key: string; name: string }>(sql`
    select distinct on (om.member_id) om.member_id, o.id, o.key, o.name
    from ${schema.organisationMembers} om join ${schema.organisations} o on o.id = om.organisation_id
    where om.member_id = any(${sql.param(rows.map((row) => row.member_id))}::uuid[]) and not om.erasure_pending
    order by om.member_id, (o.kind = 'email_domain') desc, o.member_count desc, o.name
  `)
  ).rows;
  const byMember = new Map(
    organisations.map(({ member_id, ...organisation }) => [member_id, organisation]),
  );
  return {
    count,
    sentence,
    ...scope,
    sample: rows.map((row) => {
      const organisation = byMember.get(row.member_id);
      const attrs = row.attrs ?? {};
      const name = first(attrs.name);
      const handle = first(attrs.handle);
      const firstSeen = row.first_seen === null ? undefined : preciseIsoTimestamp(row.first_seen);
      const lastSeen = row.last_seen === null ? undefined : preciseIsoTimestamp(row.last_seen);
      return {
        memberId: row.member_id,
        ...(organisation === undefined ? {} : { organisation }),
        ...(name !== undefined ? { name } : {}),
        ...(handle !== undefined ? { handle } : {}),
        sources: [...new Set(row.sources ?? [])].sort() as SourceKind[],
        identityCount: row.identity_count,
        linkCount: row.link_count,
        ...(firstSeen !== undefined ? { firstSeen } : {}),
        ...(lastSeen !== undefined ? { lastSeen } : {}),
      };
    }),
  };
}

export interface NamedSegmentTransition extends SegmentTransitionRow {
  /** The member's name, when the golden record has one. */
  name?: string;
  title?: string;
  organisation?: { id: string; name: string };
}

export interface NamedSegmentHistory extends Omit<SegmentHistoryResult, 'transitions'> {
  transitions: NamedSegmentTransition[];
}

/**
 * A segment's arrivals and departures with the people named.
 *
 * One extra statement for the whole page — the names of the members on it —
 * rather than a lookup per transition. A feed is the one shape where the
 * per-row read is most tempting and most expensive.
 */
export async function segmentHistoryFor(
  tx: TenantTx,
  segmentId: string,
  options: SegmentHistoryOptions = {},
): Promise<NamedSegmentHistory> {
  const page = await segmentHistory(tx, segmentId, options);
  const ids = [...new Set(page.transitions.map((t) => t.memberId))];
  const want = new Set(options.include ?? []);
  const people = new Map<string, Pick<NamedSegmentTransition, 'name' | 'title' | 'organisation'>>();
  for (const slice of chunk(ids)) {
    if (slice.length === 0) continue;
    const rows = (
      await tx.execute<{
        member_id: string;
        name: string | null;
        title: string | null;
        organisation_id: string | null;
        organisation_name: string | null;
      }>(sql`
      select m.id as member_id, p.attrs->>'name' as name,
        ${want.has('title') ? sql`p.attrs->>'title'` : sql`null::text`} as title,
        ${want.has('organisation') ? sql`o.id` : sql`null::uuid`} as organisation_id,
        ${want.has('organisation') ? sql`o.name` : sql`null::text`} as organisation_name
      from ${members} m
      left join ${memberProfiles} p on p.member_id = m.id
      ${
        want.has('organisation')
          ? sql`left join lateral (
        select o.id, o.name from ${schema.organisationMembers} om
        join ${schema.organisations} o on o.id = om.organisation_id
        where om.member_id = m.id and not om.erasure_pending
        order by (o.kind = 'email_domain') desc, o.member_count desc, o.name, o.id
        limit 1
      ) o on true`
          : sql``
      }
      where m.id in (${sql.join(
        slice.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})
        and ${notErasureTombstoneSql(sql`m.id`)}
    `)
    ).rows;
    for (const row of rows)
      people.set(row.member_id, {
        ...(row.name ? { name: maskEmailsIn(row.name) } : {}),
        ...(row.title ? { title: maskEmailsIn(row.title) } : {}),
        ...(row.organisation_id
          ? {
              organisation: {
                id: row.organisation_id,
                name: maskEmailsIn(row.organisation_name ?? ''),
              },
            }
          : {}),
      });
  }
  return {
    ...page,
    transitions: page.transitions.map((t) => ({ ...t, ...people.get(t.memberId) })),
  };
}

/**
 * Open memberships per segment, for a page of segments, in one statement.
 *
 * The materialised count — the number `segmentStatus` reports, the number the
 * transition events fired on and the number the member page agrees with — as
 * opposed to `segmentMemberCounts`, which re-evaluates each saved filter. Both
 * exist and they answer different questions: this one says what the graph
 * currently records, and it is what `/api/v2`'s `entityCount` should be, so
 * that the count on a list and the count on the segment itself cannot differ by
 * however long it has been since the last sweep.
 *
 * A segment with no row in the map has no open memberships, which is not the
 * same fact as "not walked yet"; `segments.evaluated_at` is where that lives.
 */
export async function materialisedSegmentCounts(
  tx: TenantTx,
  segmentIds: readonly string[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const ids = [...new Set(segmentIds)];
  if (ids.length === 0) return out;
  for (const slice of chunk(ids)) {
    if (slice.length === 0) continue;
    const rows = (
      await tx.execute<{ segment_id: string; n: number }>(sql`
        select sm.segment_id, count(*)::int as n
        from ${segmentMemberships} sm
        where sm.left_at is null
          and sm.segment_id in (${sql.join(
            slice.map((id) => sql`${id}::uuid`),
            sql`, `,
          )})
        group by sm.segment_id
      `)
    ).rows;
    for (const row of rows) out.set(row.segment_id, row.n);
  }
  return out;
}

/** Workspace filter vocabulary and observed activity types; no event bodies or profiles. */
export async function segmentFieldCatalogue(tx: TenantTx) {
  const guard = await notErasedActivitySql(tx);
  const activityTypes = (
    await tx.execute<{ source: string; types: string[] }>(sql`
    select i.source_kind::text as source, array_agg(distinct a.type order by a.type) as types
    from activity_events a join identities i on i.id = a.identity_id
    where ${guard ?? sql`true`} group by i.source_kind order by i.source_kind::text
  `)
  ).rows;
  return {
    fields: await segmentFields(tx),
    activityWhere: z.toJSONSchema(ActivityWhere.unwrap()),
    activityTypes: activityTypes.map((row) => ({
      ...row,
      lifecycleTypes: row.types.filter((type) =>
        (NON_CONTRIBUTION_TYPES as readonly string[]).includes(type),
      ),
    })),
  };
}
