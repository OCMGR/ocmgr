/**
 * Read-side queries behind `GET /v1/members`, `ocmgr members …` and the
 * MCP read tools: member search, one member, activity, and "why is this member
 * one person" (`explainLink`).
 *
 * Two rules shape every shape returned here:
 *
 * - **Compact by default.** A summary carries what identifies a member (name,
 *   handle, sources, when it was seen, how many identities and links) and
 *   nothing else. Emails, URLs and the rest of the golden record are behind an
 *   explicit `fields` opt-in, because the default result of a search is what a
 *   client ends up holding for every member in a workspace.
 * - **No message text.** Only named metadata fields from
 *   `activity_events.payload` are returned (ADR 0007), so a connector that stores
 *   richer content cannot leak it through this surface by accident.
 *
 * Tombstoned members are followed to their survivor (`merged_into`) rather than
 * returned, so an id an agent cached before a merge keeps working.
 */
import type {
  FirstCameVia,
  GamificationView,
  LinkSettings,
  LinkVia,
  QuizResultsView,
  ReportedSource,
  SourceKind,
} from '@ocmgr/core';
import { compareInstants, compareStrings, preciseIsoTimestamp } from '@ocmgr/core';
import {
  anyEstimateDisproved,
  estimateDisproved,
  schema,
  type TenantTx,
  withFreshPlan,
} from '@ocmgr/db';
import { type EnrichmentObservation, EnrichmentProvenance } from '@ocmgr/enrichment-core';
import { and, eq, getTableColumns, inArray, isNull, or, type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import { ActivityReadValidation } from './activity-read.js';
import { activityRoutingDraft } from './activity-routing-draft.js';
import {
  activityPageTagsSql,
  activityTaggedWithSql,
  activityTagIds,
  activityTagSubjectsSql,
} from './activity-tags.js';
import {
  contributedSinceSql,
  initiatedByMemberSql,
  PASSIVE_EVENT_TYPES,
} from './activity-types.js';
import { activityWindow } from './activity-window.js';
import { assertPersonalSelectionAllowed } from './agent-privacy.js';
import { isContributionSql, RECORDED_MILESTONE_SQL } from './analytics-contribution.js';
import { boundPage } from './bound-cursor.js';
import {
  accountCountSql,
  accountLinkSql,
  accountSourcesSql,
  carrierConnectionSql,
  carrierIdentitySql,
  memberSourceSql,
} from './carriers.js';
import { chunk } from './chunk.js';
import { maskEmailValues } from './email-masking.js';
import { hasAvatarSql } from './entity-images.js';
import {
  erasedIdentities,
  memberErasedAt,
  notErasedActivitySql,
  notErasureTombstoneSql,
} from './erasedGuard.js';
import { InvalidCursorError } from './errors.js';
import { readGamification } from './gamification.js';
import { instantKey, memberTimestamp, parseInstantBound } from './instant.js';
import { displayedJudgments } from './judgment.js';
import type { JudgmentEvidence } from './judgment-state.js';
import { memberLabels, NO_LABELS } from './labels.js';
import { activityLinkVia, activityReportedSources, memberFirstCameVia } from './link-reads.js';
import { needsBoundedMemberLookup } from './member-plan-estimate.js';
import { resolveMemberId } from './member-resolution.js';
import { memberTagFilter, underestimatedMembership } from './membership-filter.js';
import { resolveOrganisationKey } from './organisation-alias-resolution.js';
import { organisationsForMember } from './organisations.js';
import { memberEnrichmentRows, memberProvenance, type ProvenanceRow } from './provenance.js';
import { ReviewFilterValidation, SourceFilterValidation } from './query-enums.js';
import {
  clampLimit,
  decodeKeysetCursor,
  decodeThreadCursor,
  encodeKeysetCursor,
  encodeThreadCursor,
  likeEscape,
  memberSearchSql,
  threadPosition,
} from './query-helpers.js';
import { readQuizResults } from './quiz-results.js';
import { accountLabel, maskEmail, maskEmailsIn, shownExternalId } from './review-export.js';
import { activityTitleContains } from './segment-filter.js';
import { type MemberSegmentView, segmentsForMembers } from './segment-membership.js';
import { getSegment } from './segments.js';
import {
  getWorkspaceSettings,
  isOutsideCommunitySetSql,
  isTeamMemberSetSql,
  outsideCommunityFlagSql,
  teamFlagSql,
  teamMemberIds,
  type WorkspaceSettingsView,
} from './team-state.js';
import {
  conversationTypeSql,
  type ReplyClock,
  threadKeySql,
  threadMatchesSql,
  threadReplyContributionSql,
  unansweredThreadSql,
} from './thread-activity.js';
import { discordThreadTitleSql, titleWithFactSql } from './thread-facts.js';
import { databaseTimeZone } from './time-zones.js';
import { type ShownToneLabel, shownToneSql, type ToneLabel, toneSureSql } from './tone-state.js';
import { trimmedTextSql } from './trim-sql.js';

const { activityEvents, identities, links, memberProfiles, members, reviewItems } = schema;

export interface MemberFilters {
  /** Only members with at least one identity from this source. */
  source?: SourceKind;
  /** Substring match on the golden record's `company`. */
  company?: string;
  /** Only members seen (any identity's `last_seen`) at or after this instant. */
  seenSince?: string;
  /** At least one activity initiated by the member since this instant. */
  contributedSince?: string;
  /**
   * Only members carrying at least one of these tags, by name or id (ADR 0023).
   * A filter, never a signal: tags do not reach the matcher.
   */
  tags?: readonly string[];
}

export interface SearchMembersOptions extends MemberFilters {
  /** Free text over name, handle, company and email. */
  query?: string;
  limit?: number;
  /** Opaque cursor from a previous page's `nextCursor`. */
  cursor?: string;
}

export interface MemberSummary {
  hasAvatar?: boolean;
  memberId: string;
  name?: string;
  handle?: string;
  /** Distinct source kinds across the member's identities, sorted. */
  sources: SourceKind[];
  identityCount: number;
  /** Open links between the member's identities: what holds it together. */
  linkCount: number;
  firstSeen?: string;
  lastSeen?: string;
}

export interface SearchMembersResult {
  members: MemberSummary[];
  /** Active members matching the filters, before the limit. */
  total: number;
  limit: number;
  /** Present only when more rows match; pass it back as `cursor`. */
  nextCursor?: string;
}

interface MemberRow {
  [column: string]: unknown;
  member_id: string;
  identity_count: number;
  sources: string[] | null;
  first_seen: string | null;
  last_seen: string | null;
  attrs: Record<string, string | string[]> | null;
}

function iso(v: Date | string | null): string | undefined {
  if (v === null) return undefined;
  return v instanceof Date ? v.toISOString() : new Date(v).toISOString();
}

function first(v: string | string[] | undefined): string | undefined {
  if (v === undefined) return undefined;
  return Array.isArray(v) ? v[0] : v;
}

function list(v: string | string[] | undefined): string[] {
  if (v === undefined) return [];
  return Array.isArray(v) ? v : [v];
}

/**
 * The WHERE fragments common to search, count and export.
 *
 * Exported for parity checks against the segment compiler; search and its ID
 * export use the same predicate and the same measured membership recovery.
 */
export function memberFilters(options: SearchMembersOptions, boundedTags = false) {
  SourceFilterValidation.parse(options);
  // Exclude erased members and holders tombstoned with them.
  const parts = [sql`m.status = 'active' and ${notErasureTombstoneSql(sql`m.id`)}`];
  if (options.source !== undefined) {
    parts.push(memberSourceSql([options.source]));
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
    parts.push(memberTagFilter(options.tags, boundedTags));
  }
  const q = options.query?.trim();
  if (q) parts.push(memberSearchSql(q));
  return sql.join(parts, sql` and `);
}

/** Open links whose two identities sit in the given members. */
async function linkCounts(
  tx: TenantTx,
  memberIds: readonly string[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (memberIds.length === 0) return out;
  // Accounts and links can be analyzed independently. Only a disproved
  // whole-tenant estimate enables the same page-scoped probes as listMembers;
  // otherwise retain the planner's ordinary join and aggregation choices.
  const bounded = await anyEstimateDisproved(tx, [
    { select: sql`select workspace_id from ${identities}`, label: 'member_link_relation_sample' },
    { select: sql`select workspace_id from ${links}`, label: 'member_link_relation_sample' },
  ]);
  for (const slice of chunk([...new Set(memberIds)])) {
    const rows = bounded
      ? (
          await tx.execute<{ memberId: string; n: number }>(sql`
          with wanted_links as materialized (
            select unnest(${sql.param(slice)}::uuid[]) as id, ${tx.workspaceId}::uuid as workspace_id
          )
          select i.member_id as "memberId", count(*)::int as n
          from wanted_links m
          cross join lateral (
            select i.id, i.member_id, i.workspace_id from ${identities} i
            where i.workspace_id = m.workspace_id and i.member_id = m.id offset 0
          ) i
          cross join lateral (
            select l.id from ${links} l
            where l.workspace_id = i.workspace_id and l.a_identity_id = i.id
              and l.removed_at is null and ${accountLinkSql(sql`l`)} offset 0
          ) l
          group by i.member_id
        `)
        ).rows
      : await tx
          .select({ memberId: identities.memberId, n: sql<number>`count(*)::int` })
          .from(links)
          .innerJoin(identities, eq(identities.id, links.aIdentityId))
          .where(
            and(
              isNull(links.removedAt),
              inArray(identities.memberId, slice),
              accountLinkSql(sql`${links}`),
            ),
          )
          .groupBy(identities.memberId);
    for (const r of rows) out.set(r.memberId, r.n);
  }
  return out;
}

function summaryOf(row: MemberRow, linkCount: number): MemberSummary {
  const attrs = row.attrs ?? {};
  const name = first(attrs.name);
  const handle = first(attrs.handle);
  const firstSeen = row.first_seen === null ? undefined : preciseIsoTimestamp(row.first_seen);
  const lastSeen = row.last_seen === null ? undefined : preciseIsoTimestamp(row.last_seen);
  return {
    memberId: row.member_id,
    hasAvatar: row.has_avatar === true,
    ...(name !== undefined ? { name: maskEmailsIn(name) } : {}),
    ...(handle !== undefined ? { handle: maskEmailsIn(handle) } : {}),
    sources: [...new Set(row.sources ?? [])].sort() as SourceKind[],
    identityCount: row.identity_count,
    linkCount,
    ...(firstSeen !== undefined ? { firstSeen } : {}),
    ...(lastSeen !== undefined ? { lastSeen } : {}),
  };
}

/**
 * Active members matching the filters, most recently seen first.
 *
 * The ordering is `last_seen desc nulls last, member_id`, so a page is stable
 * for as long as nothing is ingested; `nextCursor` is present only when the
 * count says more rows match.
 */
export async function searchMembers(
  tx: TenantTx,
  options: SearchMembersOptions = {},
): Promise<SearchMembersResult> {
  SourceFilterValidation.parse(options);
  if (options.query?.trim()) assertPersonalSelectionAllowed(tx, 'contact.search');
  const limit = clampLimit(options.limit);
  const cursor = decodeKeysetCursor(options.cursor, 'member');
  const offset = 'offset' in cursor ? cursor.offset : 0;
  const after =
    'offset' in cursor
      ? sql`true`
      : cursor.time === null
        ? sql`m.last_seen is null and m.id > ${cursor.id}::uuid`
        : sql`(m.last_seen < ${cursor.time}::timestamptz or
        (m.last_seen = ${cursor.time}::timestamptz and m.id > ${cursor.id}::uuid) or m.last_seen is null)`;
  const boundedTags =
    !!options.tags?.some((tag) => tag.trim()) && (await underestimatedMembership(tx, 'tags'));
  const where = memberFilters(options, boundedTags);
  const bounded =
    Boolean(options.query?.trim() || options.company) && (await needsBoundedMemberLookup(tx));
  const profiles = bounded
    ? sql`left join lateral (select p.* from ${memberProfiles} p
        where p.workspace_id = m.workspace_id and p.member_id = m.id offset 0) p on true`
    : sql`left join ${memberProfiles} p on p.member_id = m.id`;
  const [count] = (
    await tx.execute<{ n: number }>(sql`
      select count(*)::int as n
      from ${members} m
      ${profiles}
      where ${where}
    `)
  ).rows;
  const total = count?.n ?? 0;
  const fetched = (
    await tx.execute<MemberRow>(sql`
      with page as materialized (
        select m.id, m.workspace_id, m.last_seen from ${members} m
        ${profiles}
        where ${where} and (${after})
        order by m.last_seen desc nulls last, m.id
        limit ${limit + 1} offset ${offset}
      )
      select m.id as member_id, ${hasAvatarSql(sql`m.id`)} as has_avatar,
             ${accountCountSql()} as identity_count,
             ${accountSourcesSql()} as sources,
             ${memberTimestamp(sql`min(i.first_seen)`)} as first_seen,
             ${memberTimestamp(sql`m.last_seen`)} as last_seen,
             p.attrs as attrs
      from page m
      -- The materialized page holds at most MAX_LIMIT + 1 members. Correlate
      -- both composite keys so stale tenant estimates cannot scan the whole
      -- workspace's accounts or profiles once for every page member.
      left join lateral (
        select i.* from ${identities} i
        where i.workspace_id = m.workspace_id and i.member_id = m.id offset 0
      ) i on true
      left join lateral (
        select p.* from ${memberProfiles} p
        where p.workspace_id = m.workspace_id and p.member_id = m.id offset 0
      ) p on true
      group by m.id, m.last_seen, p.attrs
      order by m.last_seen desc nulls last, m.id
    `)
  ).rows;
  const rows = fetched.slice(0, limit);
  const counts = await linkCounts(
    tx,
    rows.map((r) => r.member_id),
  );
  const result: SearchMembersResult = {
    members: rows.map((r) => summaryOf(r, counts.get(r.member_id) ?? 0)),
    total,
    limit,
  };
  const last = rows.at(-1);
  if (fetched.length > limit && last) {
    result.nextCursor = encodeKeysetCursor('member', last.last_seen, last.member_id);
  }
  return result;
}

/** Every active member matching the filters, as ids, for the export path. */
export async function searchMemberIds(
  tx: TenantTx,
  options: MemberFilters & { query?: string } = {},
): Promise<string[]> {
  SourceFilterValidation.parse(options);
  if (options.query?.trim()) assertPersonalSelectionAllowed(tx, 'contact.search');
  const boundedTags =
    !!options.tags?.some((tag) => tag.trim()) && (await underestimatedMembership(tx, 'tags'));
  const bounded =
    Boolean(options.query?.trim() || options.company) && (await needsBoundedMemberLookup(tx));
  const profiles = bounded
    ? sql`left join lateral (select p.* from ${memberProfiles} p
        where p.workspace_id = m.workspace_id and p.member_id = m.id offset 0) p on true`
    : sql`left join ${memberProfiles} p on p.member_id = m.id`;
  const rows = (
    await tx.execute<{ member_id: string }>(sql`
      select m.id as member_id
      from ${members} m
      ${profiles}
      where ${memberFilters(options, boundedTags)}
      order by m.created_at, m.id
    `)
  ).rows;
  return rows.map((r) => r.member_id);
}

// ---------------------------------------------------------------------------
// One member
// ---------------------------------------------------------------------------

/** Extra field groups `getMember` will return when asked for them. */
export const MemberFieldGroupSchema = z.enum([
  'emails',
  'emails_masked',
  'masked_emails',
  'urls',
  'profile',
  'custom',
  'provenance',
  'enrichment',
  'gamification',
  'quizResults',
]);
export const MEMBER_FIELD_GROUPS = MemberFieldGroupSchema.options;
export type MemberFieldGroup = z.infer<typeof MemberFieldGroupSchema>;

export interface MemberIdentityView {
  /** Current source-account totals, only with fields:[gamification]. */
  gamification?: GamificationView;
  /** Latest observed source-account quiz results, only with fields:[quizResults]. */
  quizResults?: QuizResultsView;
  identityId: string;
  source: SourceKind;
  externalId: string;
  connectionId: string;
  /**
   * The connection's display name, so two connections of one kind (two
   * generic webhooks, both "Push API") can be told apart.
   */
  connectionName?: string;
  /** `source:externalId`, the label used in evidence and the review queue. */
  label: string;
  firstSeen?: string;
  lastSeen?: string;
  /**
   * True for a row that only carries facts somebody added — a profile
   * correction, an agent or enrichment fragment, or manual activity
   * (`carriers.ts`) — rather than an account the person holds. Listed last,
   * and not counted in `identityCount` or `sources`.
   */
  carrier?: true;
}

export interface MemberView extends MemberSummary {
  /** The id asked for, when it differed (a tombstone followed to its survivor). */
  requestedMemberId?: string;
  /** When this member's personal data was erased; absent for everybody else. */
  erasedAt?: string;
  identities: MemberIdentityView[];
  activityCount: number;
  contributionCount: number;
  /** Only with `fields: ['emails']` (whole) or `['masked_emails']`. */
  emails?: string[];
  /** Only with `fields: ['emails_masked']`; always masked, even alongside emails. */
  emailsMasked?: string[];
  /** Only with `fields: ['urls']`. */
  urls?: string[];
  /** Only with `fields: ['profile']`: the whole golden record. */
  profile?: Record<string, string | string[]>;
  /**
   * Tags on the member (ADR 0023). Always present: a tag is the community's own
   * label, not the person's data, and it is what most callers came for.
   */
  tags: string[];
  tagAssignments: z.infer<typeof TagAssignment>[];
  /**
   * Segments the member is in, and since when.
   *
   * Read from `segment_memberships` so filter segments are included: they have
   * no explicit row in `segment_members`. Objects carry the join dates as well
   * as the names.
   */
  segments: MemberSegmentView[];
  /**
   * The same segments as bare names, in the same order.
   *
   * Callers rendering a list of chips need only the names. A caller that wants
   * the join date reads `segments`.
   */
  segmentNames: string[];
  /**
   * Only with `fields: ['custom']`. Custom-field values are data a caller
   * asserted about a real person, so they follow the same opt-in as emails.
   */
  customFields?: { key: string; name: string; valueType: string; value: string | null }[];
  /**
   * Organisations this member belongs to, derived from non-enrichment corporate email domains
   * and GitHub org memberships. Always present, because it is not the person's
   * data — it is what the graph worked out — and it is what the member page's
   * header line is built from.
   */
  organisations: { id: string; key: string; name: string; kind: string; members: number }[];
  /** Only with `fields: ['provenance']`: one sentence per Profile row. */
  provenance?: ProvenanceRow[];
  enrichment?: EnrichmentObservation[];
  /** How they first came: their oldest conversion with a known source (ADR 0046). */
  firstCameVia?: FirstCameVia;
  /** True when a team domain or the `team` tag says this is one of ours. */
  team: boolean;
}

/**
 * The identity's connection name, correlated on the connection's primary key
 * (and the workspace), so it costs no statement of its own. A carrier's
 * connection (`manual`, `api:<client>`) is bookkeeping, not a name to show.
 */
function connectionNameSql(alias: SQL = sql`${identities}`): SQL<string | null> {
  return sql<string | null>`(select cn.name from ${schema.connections} cn
    where cn.workspace_id = ${alias}.workspace_id and cn.id = ${alias}.connection_id
      and not coalesce(${carrierConnectionSql(sql`cn`)}, false))`;
}

// Read PostgreSQL text before the driver can round either bound to milliseconds.
const identityTimes = {
  firstSeen: memberTimestamp(sql`${identities.firstSeen}`),
  lastSeen: memberTimestamp(sql`${identities.lastSeen}`),
};

/** One account as a member read shows it, its id masked unless asked otherwise. */
function identityView(
  i: {
    id: string;
    source: SourceKind;
    externalId: string;
    connectionId: string;
    connectionName?: string | null;
    firstSeen: string | null;
    lastSeen: string | null;
  },
  masking: boolean,
  carrier = false,
): MemberIdentityView {
  return {
    ...(carrier ? { carrier: true as const } : {}),
    identityId: i.id,
    source: i.source,
    externalId: shownExternalId(i.externalId, masking),
    connectionId: i.connectionId,
    ...(i.connectionName && !carrier ? { connectionName: i.connectionName } : {}),
    label: accountLabel(i.source, i.externalId, masking),
    ...(i.firstSeen !== null ? { firstSeen: preciseIsoTimestamp(i.firstSeen) } : {}),
    ...(i.lastSeen !== null ? { lastSeen: preciseIsoTimestamp(i.lastSeen) } : {}),
  };
}

export const TagAssignment = z.object({
  name: z.string(),
  addedAt: z.iso.datetime(),
  addedBy: z
    .object({
      type: z.enum(['user', 'api_key', 'system', 'operator']),
      name: z
        .string()
        .optional()
        .describe(
          'Display name of the workspace user who added the tag, never an address or an id. Omitted at a terminal, for somebody who has left, and for viewers unless it is their own.',
        ),
    })
    .optional(),
});

export interface GetMemberOptions {
  /** Field groups to add to the compact projection. */
  fields?: readonly MemberFieldGroup[];
  /** The tracked-links switch (ADR 0046): `firstCameVia` is read only while it is on. */
  links?: LinkSettings;
}

export async function getMember(
  tx: TenantTx,
  memberId: string,
  options: GetMemberOptions = {},
): Promise<MemberView> {
  return (await getMemberWithTaggers(tx, memberId, options)).member;
}

/**
 * The member, and beside it the workspace user behind each of its
 * `tagAssignments`, in the same order. People's names live with sign-in, which
 * no tenant transaction reads, so the caller looks them up after this one ends.
 * The ids stay out of the member itself: one can be an address.
 */
export async function getMemberWithTaggers(
  tx: TenantTx,
  memberId: string,
  options: GetMemberOptions = {},
): Promise<{ member: MemberView; taggers: (string | null)[] }> {
  const resolved = await resolveMemberId(tx, memberId);
  const identityRows = await tx
    .select({
      id: identities.id,
      source: identities.sourceKind,
      externalId: identities.externalId,
      connectionId: identities.connectionId,
      connectionName: connectionNameSql(),
      ...identityTimes,
      carrier: carrierIdentitySql(sql`${identities}`),
    })
    .from(identities)
    .where(eq(identities.memberId, resolved))
    .orderBy(identities.sourceKind, identities.externalId);
  // Accounts first: the first row is the one every surface shows as the anchor,
  // and a correction's carrier row must never be it.
  const isCarrier = (row: { carrier: boolean }) => row.carrier === true;
  identityRows.sort((a, b) => Number(isCarrier(a)) - Number(isCarrier(b)));
  const accountRows = identityRows.filter((row) => !isCarrier(row));
  const [profile] = await tx
    .select({ attrs: memberProfiles.attrs })
    .from(memberProfiles)
    .where(eq(memberProfiles.memberId, resolved))
    .limit(1);
  const activityErasure = await notErasedActivitySql(tx);
  const [activity] = (
    await tx.execute<{ n: number; contributions: number }>(sql`
    select count(*)::int as n,
           count(*) filter (where ${isContributionSql(sql`a.type`)})::int as contributions
    ${activityFrom(await underestimatedActivityRelations(tx), true)}
    where i.member_id = ${resolved}::uuid and a.type not in ${RECORDED_MILESTONE_SQL}
      and ${activityErasure ?? sql`true`}
  `)
  ).rows;
  const counts = await linkCounts(tx, [resolved]);

  let earliest: string | null = null;
  let latest: string | null = null;
  for (const identity of identityRows) {
    for (const at of [identity.firstSeen, identity.lastSeen]) {
      if (at === null) continue;
      if (earliest === null || compareInstants(at, earliest) < 0) earliest = at;
      if (latest === null || compareInstants(at, latest) > 0) latest = at;
    }
  }
  const row: MemberRow = {
    member_id: resolved,
    identity_count: accountRows.length,
    sources: accountRows.map((i) => i.source),
    first_seen: earliest,
    last_seen: latest,
    attrs: profile?.attrs ?? null,
  };
  const attrs = profile?.attrs ?? {};
  const wanted = new Set(options.fields ?? []);
  // An account id can be an address (`primary_email:ada@acme.io`); it is shown
  // whole only to the caller that asked for this member's addresses.
  const masking = !wanted.has('emails');
  /*
   * Except an erased account's: an email-keyed tombstone keeps the address in
   * `identities.external_id` by design (ADR 0016) and it is never shown,
   * whatever was asked for.
   */
  const erased =
    masking && !wanted.has('gamification') && !wanted.has('quizResults')
      ? new Set<string>()
      : await erasedIdentities(
          tx,
          identityRows.map((i) => i.id),
        );
  const view: MemberView = {
    tags: [],
    tagAssignments: [],
    segments: [],
    segmentNames: [],
    organisations: [],
    team: false,
    ...summaryOf(row, counts.get(resolved) ?? 0),
    hasAvatar:
      (
        await tx.execute<{ present: boolean }>(
          sql`select ${hasAvatarSql(sql`${resolved}::uuid`)} as present`,
        )
      ).rows[0]?.present ?? false,
    ...(resolved !== memberId.toLowerCase() ? { requestedMemberId: memberId } : {}),
    identities: identityRows
      .filter((i) => !isCarrier(i))
      .map((i) => identityView(i, masking || erased.has(i.id))),
    activityCount: activity?.n ?? 0,
    contributionCount: activity?.contributions ?? 0,
  };
  if (wanted.has('gamification')) {
    const snapshots = await readGamification(
      tx,
      identityRows.filter((i) => !erased.has(i.id)).map((i) => i.id),
    );
    for (const identity of view.identities) {
      const snapshot = snapshots.get(identity.identityId);
      if (snapshot) identity.gamification = snapshot;
    }
  }
  if (wanted.has('quizResults')) {
    const snapshots = await readQuizResults(
      tx,
      identityRows.filter((identity) => !erased.has(identity.id)).map((identity) => identity.id),
    );
    for (const identity of view.identities) {
      const snapshot = snapshots.get(identity.identityId);
      if (snapshot) identity.quizResults = snapshot;
    }
  }
  if (wanted.has('emails') || wanted.has('masked_emails') || wanted.has('emails_masked')) {
    const emails = [...new Set([...list(attrs.email), ...list(attrs.commit_email)])];
    if (wanted.has('emails') || wanted.has('masked_emails'))
      view.emails = masking ? emails.map(maskEmail) : emails;
    if (wanted.has('emails_masked')) view.emailsMasked = emails.map(maskEmail);
  }
  if (wanted.has('urls')) {
    view.urls = [...new Set([...list(attrs.profile_url), ...list(attrs.url), ...list(attrs.xref)])];
  }
  if (wanted.has('profile')) {
    view.profile = { ...attrs };
    // Known address fields also mask non-public or incomplete domains.
    if (masking)
      for (const field of ['email', 'commit_email']) {
        const value = attrs[field];
        if (value !== undefined)
          view.profile[field] = Array.isArray(value) ? value.map(maskEmail) : maskEmail(value);
      }
  }
  const erasedAt = await memberErasedAt(tx, resolved);
  if (erasedAt !== undefined) view.erasedAt = erasedAt.toISOString();
  const labels = (await memberLabels(tx, [resolved])).get(resolved) ?? NO_LABELS;
  // Reuse the protected label read: a second join can be quadratic under stale
  // tenant statistics. Both arrays share its order and snapshot. Actor ids can
  // be addresses, so the view carries only the actor type, never the id.
  view.tags = labels.tags.map((assignment) => assignment.name);
  view.tagAssignments = labels.tags.map((assignment) => ({
    name: assignment.name,
    addedAt: assignment.createdAt.toISOString(),
    // Imports are automated assignments; the public vocabulary calls them system.
    addedBy: {
      type:
        assignment.createdByType === 'api'
          ? 'api_key'
          : assignment.createdByType === 'import' || assignment.createdByType === 'scim'
            ? 'system'
            : assignment.createdByType,
    },
  }));
  view.segments = (await segmentsForMembers(tx, [resolved])).get(resolved) ?? [];
  view.segmentNames = view.segments.map((s) => s.name);
  if (wanted.has('custom')) {
    view.customFields = labels.customFields.map((f) => ({
      key: f.key,
      name: f.name,
      valueType: f.valueType,
      value: f.value,
    }));
  }
  view.organisations = await organisationsForMember(tx, resolved);
  if (options.links) {
    const first = await memberFirstCameVia(tx, resolved, options.links);
    if (first) view.firstCameVia = first;
  }
  view.team = (await teamMemberIds(tx, [resolved])).has(resolved);
  if (wanted.has('enrichment')) {
    const rows = await memberEnrichmentRows(tx, resolved);
    view.enrichment = [
      ...new Map(
        rows.flatMap((row) => {
          const parsed = EnrichmentProvenance.safeParse(row.provenance.enrichment);
          if (!parsed.success) return [];
          const item = { ...parsed.data, observedAt: row.at.toISOString() };
          return [[JSON.stringify(item), item] as const];
        }),
      ).values(),
    ];
  }
  if (wanted.has('provenance')) {
    view.provenance = (await memberProvenance(tx, resolved)).rows.map((row) =>
      masking && (row.field === 'email' || row.field === 'commit_email')
        ? { ...row, value: row.value.map(maskEmail) }
        : row,
    );
  }
  // Profile, provenance, custom values and URLs can also carry addresses.
  // Mask the complete projection so choosing another field group cannot bypass it.
  return {
    member: masking ? maskEmailValues(view) : view,
    taggers: labels.tags.map((assignment) => assignment.createdByUserId),
  };
}

// ---------------------------------------------------------------------------
// Activity
// ---------------------------------------------------------------------------

export const ACTIVITY_INCLUDES = ['actor', 'status', 'daily', 'routing_draft'] as const;
export type ActivityInclude = (typeof ACTIVITY_INCLUDES)[number];

export interface ListActivityOptions {
  /**
   * Any of these tones, as they are read: a label under `TONE_CONFIDENT` is
   * selected by `unclear` and never by its raw label.
   */
  tone?: readonly ShownToneLabel[];
  segment?: string;
  actorTags?: readonly string[];
  tags?: readonly string[];
  excludeActivityTags?: readonly string[];
  isContribution?: boolean;
  firstContribution?: boolean;
  until?: string;
  sort?: 'newest' | 'oldest';
  tz?: string;
  days?: number;
  /** One member's activity (merges followed), or the whole workspace's. */
  memberId?: string;
  source?: SourceKind;
  /** Connector-specific event type, e.g. `message`, `commit`, `post`. */
  type?: string;
  /** Only events at or after this instant. */
  since?: string;
  /** `false` drops the customer's own staff from the feed. */
  team?: boolean;
  /** `true` drops reactions, stars and other responses to somebody else's thing. */
  initiatedByMember?: boolean;
  /**
   * Only the activity of people in this organisation, by key (`domain:acme.io`)
   * or id — the organisation page's Activity tab (ADR 0036).
   */
  organisation?: string;
  /**
   * `true` is only the questions `needsReply` would mark (ADR 0036, decision
   * 4): a thread's root, from outside the team, in a place, of a question
   * type, older than the reply window, with nothing landed after it. `false`
   * is everything else. The rule is `addStatus`'s, said in SQL — the same six
   * clauses — so the marker on a row and the filter that finds it cannot
   * disagree.
   */
  needsReply?: boolean;
  /**
   * A substring of the thread's **title** (`payload.title`), case-insensitive —
   * the predicate the segment field `activity.title` compiles to. Never message
   * text: the words are not stored (ADR 0007), so there is nothing else to
   * search.
   */
  title?: string;
  /** `actor` adds the person's name, title, organisation and tags; `status` adds the two markers. */
  include?: readonly ActivityInclude[];
  limit?: number;
  cursor?: string;
}

export interface ActivityView {
  /** Source delivery provenance; identifiers mask embedded email addresses. */
  connectionId?: string;
  sourceEventId?: string;
  ingestedAt?: string;
  tone: { label: ToneLabel; confidence: number } | null;
  toneCalibrated: boolean;
  tags: string[];
  id: string;
  memberId: string;
  identityId: string;
  /** `source:externalId` of the identity that performed it. */
  actor: string;
  connectionName?: string;
  source: SourceKind;
  type: string;
  occurredAt: string;
  /** URL, channel, repo — whatever locates it on its source. */
  ref?: string;
  /**
   * The title of the thing — a pull request's, an issue's, a forum topic's.
   * A title is metadata the source publishes about a thread; message *text*
   * never appears here (ADR 0007): titles only, never summaries.
   */
  title?: string;
  /** A source permalink, recorded thread URL, or a link derived from a Slack thread. */
  url?: string;
  /** The conversation, when the connector recorded one. */
  threadRef?: string;
  /** Only with `include: ["actor"]`. The member's name, or their handle when no name is known. */
  actorName?: string;
  actorTitle?: string;
  actorOrganisation?: string;
  actorTags?: string[];
  /** Only with `include: ["actor"]`: whether the actor is one of ours. */
  team?: boolean;
  /** Only with `include: ["status"]`: open review items proposing another account for the actor. */
  pendingReview?: number;
  /**
   * Only with `include: ["status"]`. A question from outside the team that
   * nothing has landed after since the workspace's reply window. False — never
   * absent — when the connector recorded no thread: "we cannot tell" must not
   * render as "nobody answered".
   */
  needsReply?: boolean;
  /** Only with status: earliest observed initiated event, across current identities, excluding team. */
  firstContribution?: boolean;
  /** The tracked link a conversion is credited to (ADR 0046), only while links are on. */
  attribution?: LinkVia;
  /** Where the source said a conversion came from, when no tracked link is credited. */
  reportedSource?: ReportedSource;
}

export interface ListActivityResult {
  routingDraft?: ReturnType<typeof activityRoutingDraft>;
  events: ActivityView[];
  limit: number;
  nextCursor?: string;
  /** Total events in the workspace, and how many landed in the last 28 days. */
  total?: number;
  last28Days?: number;
  daily?: { date: string; count: number }[];
}

/** `https://…` is a link; `#support` is not. */
export function activityRefUrl(ref: string | null): string | undefined {
  if (ref === null) return undefined;
  return /^https?:\/\//i.test(ref) ? ref : undefined;
}

/** Known source references only; fixture repo names and opaque IDs are not URLs. */
function activityLink(
  source: string,
  ref: string | null,
  thread: string | null,
  recorded: string | null,
): { url?: string } {
  const explicit = activityRefUrl(recorded) ?? activityRefUrl(ref);
  if (explicit) return { url: explicit };
  const slack =
    source === 'slack' && thread ? /^slack:([A-Z0-9]+):(\d+\.\d{6})$/.exec(thread) : null;
  return slack
    ? { url: `https://slack.com/archives/${slack[1]}/p${slack[2]?.replace('.', '')}` }
    : {};
}

/**
 * The title the source published for the thread, out of the event payload.
 *
 * Only `title` is read, and only as a string. `payload` is where a connector
 * puts whatever it has, including — where an operator has switched it on —
 * message text; reading one named key rather than the blob is what keeps a
 * future connector from leaking something through this surface by accident.
 */
function titleOf(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const t = (payload as { title?: unknown }).title;
  return typeof t === 'string' && t.trim() !== '' ? t : undefined;
}

interface ActivityRow {
  tone: ActivityView['tone'];
  [column: string]: unknown;
  id: string;
  member_id: string;
  identity_id: string;
  source_kind: SourceKind;
  external_id: string;
  source_event_id: string;
  ingested_at: Date | string;
  type: string;
  occurred_at: Date | string;
  ref: string | null;
  thread_ref: string | null;
  payload: unknown;
  tags: string[];
}

/**
 * Activity, most recent first. `payload` is read for one key — the title — and
 * never returned: the activity surface is "who did something, where, when and
 * what it was called", never what was said.
 *
 * With `include`, the page is enriched by **two** further grouped queries (the
 * actors, and the reply/review status), never one per row. Without it, no
 * actor or status enrichment is requested.
 */
async function listActivityPage(
  tx: TenantTx,
  options: ListActivityOptions & {
    /** Existing snapshot readers have inclusive ends; never exposed by list_activity. */
    untilInclusive?: boolean;
    activeOnly?: boolean;
    ids?: readonly string[];
  } = {},
): Promise<ListActivityResult> {
  const limit = clampLimit(options.limit);
  ActivityReadValidation.parse(options);
  const sort = options.sort ?? 'newest';
  const direction = sort === 'oldest' ? sql`asc` : sql`desc`;
  const cursor = decodeKeysetCursor(options.cursor, 'activity', sort);
  const offset = 'offset' in cursor ? cursor.offset : 0;
  const settings = await getWorkspaceSettings(tx);
  if (options.ids !== undefined && options.ids.length === 0) return { events: [], limit };
  const where = await activityWhere(tx, options, settings);
  const boundedActivity = await underestimatedActivityRelations(tx);
  const boundedTone = await underestimatedTone(tx);
  // Activity and its assignments can have different statistics. Preserve the
  // inexpensive ordinary join for a tiny/current tag table even if activity
  // itself needs recovery.
  const boundedAssignments = await estimateDisproved(tx, {
    select: sql`select activity_event_id from activity_tags`,
    label: 'activity_tag_assignment_sample',
  });
  const pageSize = limit + 1;
  const selectPage = (after: SQL, take: number | SQL) => sql`
      select a.workspace_id, a.connection_id, a.id, i.member_id, a.identity_id, i.source_kind, i.external_id,
             a.external_id as source_event_id, a.created_at as ingested_at,
             a.type, a.occurred_at, a.occurred_at::text as cursor_occurred_at, a.ref, a.thread_ref,
             jsonb_build_object('title', a.payload->'title') as payload,
             (select tf.url from thread_facts tf where tf.workspace_id = a.workspace_id
               and tf.connection_id = a.connection_id and tf.thread_ref = a.thread_ref
               and tf.redacted_at is null) as thread_url,
             (select jsonb_build_object('label', t.label, 'confidence', t.confidence) from activity_tone t where t.activity_event_id=a.id and t.redacted_at is null
               ${boundedTone ? sql`and t.workspace_id = a.workspace_id` : sql``}) as tone
      ${activityFrom(boundedActivity, options.memberId !== undefined && options.ids === undefined, sql`${where} and (${after})`)}
      where ${where} and (${after})
      order by a.occurred_at ${direction} nulls last, a.id
      limit ${take} offset ${offset}`;
  // Oldest-first uses the (time, id) index in ascending order for both keys.
  // Newest-first sorts time descending but ID ascending. Seek the two disjoint
  // ranges separately, including when thousands of imports share a timestamp.
  // LIMIT 0 keeps the earlier-time scan idle when peers fill the whole page.
  const pageQuery =
    'offset' in cursor
      ? selectPage(sql`true`, pageSize)
      : sort === 'oldest'
        ? selectPage(
            sql`(a.occurred_at, a.id) > (${cursor.time}::timestamptz, ${cursor.id}::uuid)`,
            pageSize,
          )
        : sql`with peers as materialized (
          ${selectPage(sql`a.occurred_at = ${cursor.time}::timestamptz and a.id > ${cursor.id}::uuid`, pageSize)}
        )
        select * from peers
        union all (
          ${selectPage(sql`a.occurred_at < ${cursor.time}::timestamptz`, sql`(${pageSize}::int - (select count(*) from peers))`)}
        )`;
  const rows = (
    await tx.execute<
      ActivityRow & {
        connection_id: string;
        connection_name: string | null;
        cursor_occurred_at: string;
        thread_url: string | null;
      }
    >(sql`
      with activity_page as materialized (
        ${pageQuery}
      ), activity_tag_subjects as materialized (${activityTagSubjectsSql(boundedActivity, boundedAssignments)}),
      activity_page_tags as (${activityPageTagsSql()})
      -- Resolve a reply's inherited title only after the indexed page is bounded.
      select a.*, jsonb_build_object('title', ${titleWithFactSql('a', boundedActivity)}) as payload,
             (select c.name from connections c where c.id = a.connection_id) as connection_name, coalesce(t.tags, array[]::text[]) as tags
      from activity_page a left join activity_page_tags t on t.id = a.id
      order by a.occurred_at ${direction} nulls last, a.id
    `)
  ).rows;
  const page = rows.slice(0, limit);
  const events: ActivityView[] = page.map((r) => ({
    id: r.id,
    tags: r.tags,
    tone: r.tone,
    toneCalibrated: settings.toneEvaluatedAt !== null,
    memberId: r.member_id,
    identityId: r.identity_id,
    actor: accountLabel(r.source_kind, r.external_id),
    connectionId: r.connection_id,
    sourceEventId: maskEmailsIn(r.source_event_id),
    ingestedAt: iso(r.ingested_at) ?? '',
    ...(r.connection_name === null ? {} : { connectionName: r.connection_name }),
    source: r.source_kind,
    type: r.type,
    occurredAt: preciseIsoTimestamp(r.cursor_occurred_at, iso(r.occurred_at)),
    ...(r.ref !== null ? { ref: r.ref } : {}),
    ...activityLink(r.source_kind, r.ref, r.thread_ref, r.thread_url),
    ...(r.thread_ref !== null ? { threadRef: r.thread_ref } : {}),
    ...(titleOf(r.payload) !== undefined ? { title: titleOf(r.payload) as string } : {}),
  }));

  const want = new Set(options.include ?? []);
  if (options.needsReply !== undefined || options.firstContribution !== undefined)
    want.add('status');
  if (want.has('actor') && events.length > 0) await addActors(tx, events, settings);
  if (want.has('status') && events.length > 0)
    await addStatus(tx, events, settings, boundedActivity);

  const result: ListActivityResult = { events, limit };
  if (want.has('daily')) result.daily = await activityDaily(tx, options);
  if (want.has('routing_draft')) result.routingDraft = activityRoutingDraft(options);
  const last = page.at(-1);
  if (rows.length > limit && last)
    result.nextCursor = encodeKeysetCursor('activity', last.cursor_occurred_at, last.id, sort);
  return result;
}

export async function underestimatedActivityRelations(tx: TenantTx): Promise<boolean> {
  return anyEstimateDisproved(
    tx,
    [identities, activityEvents].map((relation) => ({
      select: sql`select id from ${relation}`,
      label: 'activity_relation_sample',
    })),
  );
}

/** Tone is populated independently from the activity it decorates. */
async function underestimatedTone(tx: TenantTx): Promise<boolean> {
  return estimateDisproved(tx, {
    select: sql`select workspace_id from activity_tone`,
    label: 'activity_tone_sample',
  });
}

/** Start a member selection from its accounts, otherwise from activity.
 * Correlate the workspace as well as the key; stale estimates otherwise
 * choose a whole-workspace scan on the other side. The member
 * branch must apply its event window inside the barrier too, so a one-day
 * request does not first read that member's complete history. */
export function activityFrom(bounded: boolean, memberFirst: boolean, filter?: SQL): SQL {
  return !bounded
    ? sql`from ${activityEvents} a join ${identities} i on i.id = a.identity_id`
    : memberFirst
      ? sql`from ${identities} i cross join lateral (
        select a.* from ${activityEvents} a
        where a.workspace_id = i.workspace_id and a.identity_id = i.id
          ${filter ? sql`and (${filter})` : sql``} offset 0
      ) a`
      : sql`from ${activityEvents} a cross join lateral (
        select i.* from ${identities} i
        where i.workspace_id = a.workspace_id and i.id = a.identity_id offset 0
      ) i`;
}

/** The shared unanswered-thread rule plus the feed's community-only boundary. */
export async function needsReplySql(
  tx: TenantTx,
  settings: WorkspaceSettingsView,
  team = isOutsideCommunitySetSql(settings, sql`i.member_id`),
  bounded = false,
  now?: ReplyClock,
): Promise<SQL> {
  return sql`(not ${team} and ${await unansweredThreadSql(tx, settings.replySlaHours, sql`i.source_kind`, bounded, now)})`;
}

/** First observed contribution across the member’s current accounts: the
 * earliest row `initiatedByMemberSql` admits, so reactions, stars, forks and
 * account events never qualify. Home's first-time contributors and New members
 * count the same definition. */
export async function firstContributionSql(
  tx: TenantTx,
  settings: WorkspaceSettingsView,
  team = isOutsideCommunitySetSql(settings, sql`i.member_id`),
): Promise<SQL> {
  const erased = await notErasedActivitySql(tx, {
    memberId: sql`fi.member_id`,
    identityId: sql`fa.identity_id`,
  });
  // identities_member_idx + activity_events_identity_occurred_idx probe each current account.
  // Do not restrict history by the page's source, date, type or tags. Equal
  // timestamps use the event id to choose exactly one first contribution.
  return sql`(${initiatedByMemberSql(sql`a.type`)}
    and not ${team}
    and not exists (
      select 1 from identities fi cross join lateral (
        select fa.id from activity_events fa
        where fa.workspace_id = fi.workspace_id and fa.identity_id = fi.id
          and (fa.occurred_at, fa.id) < (a.occurred_at, a.id)
          and ${initiatedByMemberSql(sql`fa.type`)} ${erased ? sql`and ${erased}` : sql``}
        limit 1
      ) earlier
      where fi.workspace_id = i.workspace_id and fi.member_id = i.member_id
    ))`;
}

/** Context for the brush: one grouped query, local calendar days, zero filled. */
export async function activityDaily(
  tx: TenantTx,
  options: ListActivityOptions = {},
  asOf?: Date,
): Promise<{ date: string; count: number }[]> {
  ActivityReadValidation.parse(options);
  const {
    since: _since,
    until: _until,
    needsReply: _reply,
    firstContribution: _first,
    excludeActivityTags: _excluded,
    ...base
  } = options;
  const tz = databaseTimeZone(options.tz ?? 'UTC');
  const days = options.days ?? 30;
  const settings = await getWorkspaceSettings(tx);
  const where = await activityWhere(tx, base, settings);
  const bounded = await underestimatedActivityRelations(tx);
  const clock = asOf === undefined ? sql`now()` : sql`${asOf.toISOString()}::timestamptz`;
  const today = sql`(${clock} at time zone ${tz})::date`;
  // A repeated local midnight resolves to the later instant. Also consider
  // midnight using the preceding day's offset. The date join drops any
  // earlier rows, and on ordinary days the indexed range stays unchanged.
  const first = sql`(${today} - ${days - 1}::int)`;
  const start = sql`least(
      ${first}::timestamp at time zone ${tz},
      ((${first} - 1)::timestamp at time zone ${tz}) + interval '24 hours'
    )`;
  const window = activityWindow({ since: start }, clock).includes(sql`a.occurred_at`);
  return (
    await tx.execute<{ date: string; count: number }>(sql`
    with counts as (
      select (a.occurred_at at time zone ${tz})::date as day, count(*)::int as count
      ${activityFrom(bounded, options.memberId !== undefined, sql`${where} and ${window}`)}
      where ${where} and ${window} group by 1
    )
    select to_char(${today} - d.n, 'YYYY-MM-DD') as date, coalesce(c.count, 0)::int as count
    from generate_series(${days - 1}::int, 0, -1) d(n)
    left join counts c on c.day = ${today} - d.n order by date
  `)
  ).rows;
}

/** The shared filter for activity pages, totals, busy threads and exports. */
export async function activityWhere(
  tx: TenantTx,
  options: ListActivityOptions & {
    untilInclusive?: boolean;
    activeOnly?: boolean;
    ids?: readonly string[];
  },
  settings: WorkspaceSettingsView,
  replyClock?: ReplyClock,
): Promise<SQL> {
  ActivityReadValidation.parse(options);
  const parts = [sql`true`];
  /*
   * Not an erased member's retained activity, nor a redacted twin's on a live
   * holder: valueless rows that would show with an empty actor,
   * or under somebody else's name.
   */
  const erased = await notErasedActivitySql(tx);
  if (erased !== undefined) parts.push(erased);
  if (options.tone?.length) {
    const boundedTone = await underestimatedTone(tx);
    parts.push(
      sql`exists (select 1 from activity_tone t where t.activity_event_id=a.id and t.redacted_at is null
        ${boundedTone ? sql`and t.workspace_id = a.workspace_id` : sql``} and ${shownToneSql('t')} in (${sql.join(
          options.tone.map((label) => sql`${label}`),
          sql`, `,
        )}))`,
    );
  }
  if (options.memberId !== undefined) {
    parts.push(sql`i.member_id = ${await resolveMemberId(tx, options.memberId)}`);
  }
  if (options.source !== undefined) parts.push(sql`i.source_kind = ${options.source}`);
  if (options.type !== undefined) parts.push(sql`a.type = ${options.type}`);
  const { since, until, untilInclusive } = options;
  if (since !== undefined && until !== undefined && untilInclusive) {
    parts.push(
      activityWindow(
        { since: sql`${parseInstantBound('since', since)}::timestamptz` },
        sql`${parseInstantBound('until', until)}::timestamptz`,
      ).includes(sql`a.occurred_at`),
    );
  } else {
    if (since !== undefined)
      parts.push(sql`a.occurred_at >= ${parseInstantBound('since', since)}::timestamptz`);
    if (until !== undefined)
      parts.push(
        sql`a.occurred_at ${untilInclusive ? sql`<=` : sql`<`} ${parseInstantBound(untilInclusive ? 'until' : 'since', until, 'until')}::timestamptz`,
      );
  }
  if (options.ids !== undefined) {
    parts.push(
      options.ids.length === 0
        ? sql`false`
        : sql`a.id in (${sql.join(
            options.ids.map((id) => sql`${id}::uuid`),
            sql`, `,
          )})`,
    );
  }
  if (options.activeOnly === true) {
    // A selected member reduces the parent check to one PK lookup. Broad
    // reads need the set shape only when the tenant's member estimate is
    // disproved: otherwise a small activity selection should keep that lookup.
    const boundedMembers = options.memberId === undefined && (await needsBoundedMemberLookup(tx));
    parts.push(
      boundedMembers
        ? options.ids !== undefined
          ? sql`exists (select 1 from ${members} m
              where m.workspace_id = i.workspace_id and m.id = i.member_id
                and m.status = 'active' offset 0)`
          : // The non-null tenant-local member FK makes excluding inactive
            // parents equivalent to finding an active parent. With disproved
            // estimates this hashes one set instead of scanning per event.
            sql`i.member_id not in (select m.id from ${members} m where m.status <> 'active')`
        : sql`exists (select 1 from ${members} m where m.id = i.member_id and m.status = 'active')`,
    );
  }
  if (options.isContribution !== undefined)
    parts.push(isContributionSql(sql`a.type`, options.isContribution));
  if (options.initiatedByMember === true) {
    parts.push(initiatedByMemberSql());
  }
  if (options.team === false) {
    parts.push(sql`not ${isOutsideCommunitySetSql(settings, sql`i.member_id`)}`);
  } else if (options.team === true) {
    parts.push(isTeamMemberSetSql(settings, sql`i.member_id`));
  }
  if (options.organisation !== undefined && options.organisation.trim() !== '') {
    const key = await resolveOrganisationKey(tx, options.organisation);
    const bounded = await underestimatedMembership(tx, 'organisation', true);
    const from = bounded
      ? sql`from lateral (
      select aom.* from organisation_members aom
      where aom.workspace_id=i.workspace_id and aom.member_id=i.member_id offset 0
    ) aom cross join lateral (
      select aog.* from organisations aog
      where aog.workspace_id=aom.workspace_id and aog.id=aom.organisation_id offset 0
    ) aog`
      : sql`from organisation_members aom join organisations aog on aog.id=aom.organisation_id`;
    parts.push(sql`exists (
      select 1 ${from}
      where aom.member_id = i.member_id and not aom.erasure_pending and (aog.key = ${key} or aog.id::text = ${key})
    )`);
  }
  if (options.segment !== undefined) {
    const segment = await getSegment(tx, options.segment);
    const bounded = await underestimatedMembership(tx, 'segment', true);
    // Keep the segment restriction outside the member probe: with stale stats
    // the open-by-segment index otherwise scans all members once per event.
    parts.push(
      bounded
        ? sql`exists (select 1 from lateral (
          select sm.segment_id from segment_memberships sm
          where sm.workspace_id = i.workspace_id and sm.member_id = i.member_id
            and sm.left_at is null offset 0
        ) sm where sm.segment_id = ${segment.id}::uuid)`
        : sql`exists (select 1 from segment_memberships sm
          where sm.member_id = i.member_id and sm.segment_id = ${segment.id}::uuid and sm.left_at is null)`,
    );
  }
  for (const [path, names] of [
    ['tags', options.tags],
    ['actor_tags', options.actorTags],
  ] as const) {
    if (names === undefined || names.length === 0) continue;
    const ids = await activityTagIds(tx, names, `filters.${path}`);
    const wanted = sql.join(
      ids.map((id) => sql`${id}::uuid`),
      sql`, `,
    );
    const boundedActorTags =
      path === 'actor_tags' && (await underestimatedMembership(tx, 'tags', true));
    parts.push(
      path === 'tags'
        ? activityTaggedWithSql(wanted)
        : sql`exists (select 1 from member_tags mt where mt.member_id = i.member_id and mt.tag_id in (${wanted}) ${boundedActorTags ? sql`and mt.workspace_id=i.workspace_id offset 0` : sql``})`,
    );
  }
  if (options.excludeActivityTags?.length) {
    const ids = await activityTagIds(
      tx,
      options.excludeActivityTags,
      'filters.exclude_activity_tags',
      true,
    );
    if (ids.length)
      parts.push(
        sql`not ${activityTaggedWithSql(
          sql.join(
            ids.map((id) => sql`${id}::uuid`),
            sql`, `,
          ),
        )}`,
      );
  }
  if (options.firstContribution !== undefined) {
    const first = await firstContributionSql(tx, settings);
    parts.push(options.firstContribution ? first : sql`not ${first}`);
  }
  if (options.needsReply !== undefined) {
    const unanswered = await needsReplySql(tx, settings, undefined, false, replyClock);
    parts.push(options.needsReply ? unanswered : sql`not ${unanswered}`);
  }
  const title = options.title?.trim();
  if (title !== undefined && title !== '') {
    // One named key of `payload`, never the blob (ADR 0007), through the very
    // helper `activity.title contains` compiles to.
    parts.push(activityTitleContains(title));
  }
  return sql.join(parts, sql` and `);
}

/**
 * The header line: every event the filters select, and the ones in the last
 * 28 days. The filters are the feed's own — a header that counted the whole
 * workspace above a feed narrowed to one organisation's unanswered questions
 * would be a number about something else.
 */
export async function activityTotals(
  tx: TenantTx,
  options: Omit<ListActivityOptions, 'include' | 'limit' | 'cursor'> = {},
): Promise<{ total: number; last28Days: number }> {
  ActivityReadValidation.parse(options);
  const settings = await getWorkspaceSettings(tx);
  const where = await activityWhere(tx, options, settings);
  const boundedActivity = await underestimatedActivityRelations(tx);
  const [row] = (
    await tx.execute<{ total: number; recent: number }>(sql`
      select count(*)::int as total,
             count(*) filter (where ${activityWindow(sql`interval '28 days'`).includes(sql`a.occurred_at`)})::int as recent
      ${activityFrom(boundedActivity, options.memberId !== undefined, where)}
      where ${where}
    `)
  ).rows;
  return { total: row?.total ?? 0, last28Days: row?.recent ?? 0 };
}

/** Name, title, organisation and tags for the page's actors, in one query. */
async function addActors(
  tx: TenantTx,
  events: ActivityView[],
  settings: WorkspaceSettingsView,
): Promise<void> {
  const boundedProfiles =
    (await needsBoundedMemberLookup(tx)) ||
    (await estimateDisproved(tx, {
      select: sql`select workspace_id from ${memberProfiles}`,
      label: 'actor_profile_sample',
    }));
  const profiles = boundedProfiles
    ? sql`left join lateral (select p.* from ${memberProfiles} p
        where p.workspace_id = m.workspace_id and p.member_id = m.id offset 0) p on true`
    : sql`left join ${memberProfiles} p on p.member_id = m.id`;
  // Optional decorations have their own statistics. A healthy activity/member
  // estimate does not prove that a newly populated metadata table is healthy.
  const boundedTags = await anyEstimateDisproved(
    tx,
    [schema.memberTags, schema.tags].map((relation) => ({
      select: sql`select workspace_id from ${relation}`,
      label: 'actor_tag_sample',
    })),
  );
  const boundedOrganisations = await anyEstimateDisproved(
    tx,
    [schema.organisationMembers, schema.organisations].map((relation) => ({
      select: sql`select workspace_id from ${relation}`,
      label: 'actor_organisation_sample',
    })),
  );
  const tagRows = boundedTags
    ? sql`(select mt.* from member_tags mt
        where mt.workspace_id = m.workspace_id and mt.member_id = m.id offset 0) mt
      join lateral (select t.* from tags t
        where t.workspace_id = mt.workspace_id and t.id = mt.tag_id offset 0) t on true`
    : sql`member_tags mt join tags t on t.id = mt.tag_id`;
  const organisationRows = boundedOrganisations
    ? sql`(select om.* from organisation_members om
        where om.workspace_id = m.workspace_id and om.member_id = m.id offset 0) om
      join lateral (select o.* from organisations o
        where o.workspace_id = om.workspace_id and o.id = om.organisation_id offset 0) o on true`
    : sql`organisation_members om join organisations o on o.id = om.organisation_id`;
  const memberIds = [...new Set(events.map((e) => e.memberId))];
  const byMember = new Map<
    string,
    { name?: string; title?: string; organisation?: string; tags: string[]; team: boolean }
  >();
  for (const slice of chunk(memberIds)) {
    const ids = sql.join(
      slice.map((id) => sql`${id}::uuid`),
      sql`, `,
    );
    const rows = (
      await tx.execute<{
        member_id: string;
        name: string | null;
        title: string | null;
        organisation: string | null;
        tag_names: string[] | null;
        is_team: boolean;
      }>(sql`
        select m.id as member_id,
               coalesce(nullif(btrim(p.attrs->>'name'), ''), nullif(btrim(p.attrs->>'handle'), '')) as name,
               p.attrs->>'title' as title,
               (select o.name from ${organisationRows}
                 where om.member_id = m.id and not om.erasure_pending
                 order by (o.kind = 'email_domain') desc, o.member_count desc, o.name
                 limit 1) as organisation,
               (select array_agg(t.name order by lower(t.name))
                  from ${tagRows}
                 where mt.member_id = m.id and t.deleted_at is null) as tag_names,
               ${await teamFlagSql(tx, settings)} as is_team
        from ${members} m
        ${profiles}
        where m.id in (${ids})
      `)
    ).rows;
    for (const r of rows) {
      byMember.set(r.member_id, {
        ...(r.name !== null ? { name: r.name } : {}),
        ...(r.title !== null ? { title: r.title } : {}),
        ...(r.organisation !== null ? { organisation: r.organisation } : {}),
        tags: r.tag_names ?? [],
        team: r.is_team,
      });
    }
  }
  for (const e of events) {
    const actor = byMember.get(e.memberId);
    if (actor === undefined) continue;
    if (actor.name !== undefined) e.actorName = maskEmailsIn(actor.name);
    if (actor.title !== undefined) e.actorTitle = maskEmailsIn(actor.title);
    if (actor.organisation !== undefined) e.actorOrganisation = maskEmailsIn(actor.organisation);
    e.actorTags = actor.tags.map(maskEmailsIn);
    e.team = actor.team;
  }
}

/**
 * The two right-hand markers, in one query each.
 *
 * `needsReply` is computed at read time rather than stored: the answer changes
 * as the clock moves and as replies land, and a stored flag would be wrong
 * within the hour. It asks one question of each conversation — when did it
 * start, and when did anything last land in it — over the partial
 * `activity_events_thread_idx`, and answers both halves of the rule from that:
 * a candidate is a **root** (nothing in its thread is older) that nothing has
 * landed after.
 *
 * Both halves have to be per event rather than per thread. A reply carries its
 * parent's `thread_ref`, so a thread's root and every answer to it are one
 * group; comparing the group's last event against *an arbitrary member of the
 * group* would make an answered question read as unanswered whenever that
 * event is a reply, as it commonly is in a feed ordered newest-first.
 */
async function addStatus(
  tx: TenantTx,
  events: ActivityView[],
  settings: WorkspaceSettingsView,
  boundedActivity: boolean,
): Promise<void> {
  const memberIds = [...new Set(events.map((e) => e.memberId))];
  const pending = new Map<string, number>();
  // The OR join can otherwise compare every account with every proposal in
  // an unseen tenant. Endpoint probes still count one proposal only once when
  // both accounts already belong to the same member.
  const boundedReviews = await underestimatedReviewRelations(tx);
  for (const slice of chunk(memberIds)) {
    const rows = await tx.execute<{ member_id: string; n: number }>(sql`
      select i.member_id, count(distinct r.id)::int as n
      ${
        boundedReviews
          ? sql`from ${identities} i cross join lateral (
        select r.id from ${reviewItems} r
        where r.workspace_id = i.workspace_id
          and (r.a_identity_id = i.id or r.b_identity_id = i.id)
          and r.status in ('open', 'skipped') offset 0
      ) r where`
          : sql`from ${reviewItems} r
        join ${identities} i on i.id = r.a_identity_id or i.id = r.b_identity_id
        where r.status in ('open', 'skipped') and`
      }
        i.member_id in (${sql.join(
          slice.map((id) => sql`${id}::uuid`),
          sql`, `,
        )})
      group by i.member_id
    `);
    for (const r of rows.rows) pending.set(r.member_id, r.n);
  }

  // Use the same scoped predicate as the feed filter, so the marker cannot
  // disagree with the filter when another connection has the same thread id.
  const needing = new Set<string>();
  const first = new Set<string>();
  // A bounded page retains the statistics-aware team lookup; the feed filter
  // still uses the set predicate for its unbounded search. Both markers must
  // use it: a first-contribution marker must not scan every tenant address. It asks
  // what the filter asks, so a classified bot is marked as `needs_reply` would find it.
  const team = await outsideCommunityFlagSql(tx, settings, sql`i.member_id`);
  const firstPredicate = await firstContributionSql(tx, settings, team);
  const predicate = await needsReplySql(tx, settings, team, boundedActivity);
  for (const slice of chunk(events.map((e) => e.id))) {
    const rows = await tx.execute<{
      id: string;
      needs_reply: boolean;
      first_contribution: boolean;
    }>(sql`
      select a.id, ${predicate} as needs_reply, ${firstPredicate} as first_contribution ${activityFrom(boundedActivity, false)}
      where a.id in (${sql.join(
        slice.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})
    `);
    for (const row of rows.rows) {
      if (row.needs_reply) needing.add(row.id);
      if (row.first_contribution) first.add(row.id);
    }
  }
  for (const e of events) {
    e.pendingReview = pending.get(e.memberId) ?? 0;
    e.needsReply = needing.has(e.id);
    e.firstContribution = first.has(e.id);
  }
}

// ---------------------------------------------------------------------------
// Explain
// ---------------------------------------------------------------------------

export interface LinkExplanation {
  /** Member ids explicitly named when a manual link was made. */
  members?: string[];
  linkId: string;
  a: string;
  b: string;
  /** `source:externalId` for each side. */
  aLabel: string;
  bLabel: string;
  confidence: number;
  method: string;
  pinned: boolean;
  createdBy: { type: string; id?: string };
  createdAt: string;
  removedAt?: string;
  removedBy?: { type: string; id?: string };
  reason?: string;
  mergeReason?: string;
  removalReason?: string;
  /** One line per fact the scorer recorded when the link was made. */
  evidence: string[];
  /** Per-signal contributions as they stood at link time. */
  signals: { signal: string; variant?: string; outcome: string; weight: number }[];
  /** Gate rules that moved the decision away from what `p` alone implied. */
  gate: string[];
  /** Deterministic rules that matched but were blocked, with the guard named. */
  guards: string[];
  tier?: string;
  rule?: string;
  /**
   * What a judgment provider said about this pair, with its provenance
   * (ADR 0035).
   *
   * Present only on a link whose pair a provider was actually asked about —
   * which means, in practice, links made while a workspace had one switched on.
   * It is **not** a reason the link exists: the matcher does not act on a
   * judgment, and `method`, `confidence` and `evidence` are the matcher's.
   * It is here so that a person asking "why are these one person?" can also
   * see what the model thought, and when, rather than finding a number in
   * another table with nothing to tie it to.
   */
  judgment?: {
    provider: string;
    model: string;
    question: string;
    probability: number;
    confidence: number | null;
    at: string;
    /** False once the evidence moved (or an erasure cleared the hash). */
    current: boolean;
  };
}

export interface ExplainMemberResult {
  memberId: string;
  requestedMemberId?: string;
  identities: MemberIdentityView[];
  links: LinkExplanation[];
  /** Open review items still proposing to attach something to this member. */
  openReviewItems: { id: string; a: string; b: string; score: number; status: string }[];
}

interface LinkEvidenceBlob {
  p?: number;
  tier?: string;
  rule?: string;
  evidence?: unknown;
  gate?: unknown;
  guards?: unknown;
  signals?: unknown;
  [key: string]: unknown;
}

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

function signalsOf(v: unknown): LinkExplanation['signals'] {
  if (!Array.isArray(v)) return [];
  const out: LinkExplanation['signals'] = [];
  for (const raw of v) {
    if (typeof raw !== 'object' || raw === null) continue;
    const s = raw as Record<string, unknown>;
    if (typeof s.signal !== 'string') continue;
    out.push({
      signal: s.signal,
      ...(typeof s.variant === 'string' ? { variant: s.variant } : {}),
      outcome: typeof s.outcome === 'string' ? s.outcome : 'agree',
      weight: typeof s.weight === 'number' ? s.weight : 0,
    });
  }
  return out;
}

/**
 * Every link that holds a member together, with the evidence behind it.
 *
 * Removed links are included: "why is this one person" is often really "why is
 * this *not* one person any more", and a removed link with its reason and the
 * actor who removed it answers that. `gate` comes from the breakdown the
 * matcher stored on the link; when absent it falls back to the review item
 * for the same pair, which keeps the full breakdown.
 */
export async function explainMember(tx: TenantTx, memberId: string): Promise<ExplainMemberResult> {
  const resolved = await resolveMemberId(tx, memberId);
  const identityRows = await tx
    .select({
      id: identities.id,
      source: identities.sourceKind,
      externalId: identities.externalId,
      connectionId: identities.connectionId,
      connectionName: connectionNameSql(),
      ...identityTimes,
    })
    .from(identities)
    .where(
      and(eq(identities.memberId, resolved), sql`not ${carrierIdentitySql(sql`${identities}`)}`),
    )
    .orderBy(identities.sourceKind, identities.externalId);
  const labels = new Map(identityRows.map((i) => [i.id, accountLabel(i.source, i.externalId)]));
  const ids = identityRows.map((i) => i.id);
  if (ids.length === 0) {
    return { memberId: resolved, identities: [], links: [], openReviewItems: [] };
  }

  // An edge whose ends occur in different chunks is returned by both reads.
  // Key by row id, not pair: removed links for the same pair remain history.
  type HistoryLink = Omit<typeof links.$inferSelect, 'createdAt' | 'removedAt'> & {
    createdAt: string;
    removedAt: string | null;
  };
  const linksById = new Map<string, HistoryLink>();
  for (const slice of chunk(ids)) {
    const rows = await tx
      .select({
        ...getTableColumns(links),
        createdAt: instantKey(sql`${links.createdAt}`),
        removedAt: instantKey(sql`${links.removedAt}`),
      })
      .from(links)
      .where(
        and(
          or(inArray(links.aIdentityId, slice), inArray(links.bIdentityId, slice)),
          accountLinkSql(sql`${links}`),
        ),
      );
    for (const row of rows) linksById.set(row.id, row);
  }
  const linkRows = [...linksById.values()];
  const reviewsById = new Map<string, typeof reviewItems.$inferSelect>();
  for (const slice of chunk(ids)) {
    const rows = await tx
      .select()
      .from(reviewItems)
      .where(or(inArray(reviewItems.aIdentityId, slice), inArray(reviewItems.bIdentityId, slice)));
    for (const row of rows) reviewsById.set(row.id, row);
  }
  const reviewRows = [...reviewsById.values()];
  /*
   * Shadow judgments for every pair this member's links join, keyed the same
   * way. One query for the whole member, because `explain_link` is read by a
   * person looking at one person.
   */
  const breakdowns = new Map(
    reviewRows.map((r) => [
      `${r.aIdentityId}|${r.bIdentityId}`,
      r.breakdown as unknown as JudgmentEvidence & { gate?: unknown; guards?: unknown },
    ]),
  );
  const judgments = await displayedJudgments(
    tx,
    linkRows.map((l) => ({
      a: l.aIdentityId,
      b: l.bIdentityId,
      breakdown:
        breakdowns.get(`${l.aIdentityId}|${l.bIdentityId}`) ??
        (l.evidence as unknown as JudgmentEvidence),
    })),
  );
  // Labels for the far side of a link that reaches outside this member (a
  // removed link, or one to an identity that has since moved).
  const outside = new Set<string>();
  for (const l of linkRows) {
    if (!labels.has(l.aIdentityId)) outside.add(l.aIdentityId);
    if (!labels.has(l.bIdentityId)) outside.add(l.bIdentityId);
  }
  for (const slice of chunk([...outside])) {
    if (slice.length === 0) continue;
    const rows = await tx
      .select({
        id: identities.id,
        source: identities.sourceKind,
        externalId: identities.externalId,
      })
      .from(identities)
      .where(inArray(identities.id, slice));
    for (const r of rows) labels.set(r.id, accountLabel(r.source, r.externalId));
  }
  /*
   * A link's stored evidence quotes the values it was made on ("verified
   * email ada@example.com on …"). Erasure clears those lines in the row
   * (migration 0159, ADR 0016), and once either end is an erased account they
   * are withheld here as well; the signals, method, actor and dates stay, as
   * the rest of the link does.
   */
  const erased = await erasedIdentities(
    tx,
    linkRows.flatMap((l) => [l.aIdentityId, l.bIdentityId]),
  );

  const explanations: LinkExplanation[] = linkRows
    .sort(
      (x, y) =>
        compareInstants(x.createdAt, y.createdAt) ||
        compareStrings(x.createdAt, y.createdAt) ||
        compareStrings(x.id, y.id),
    )
    .map((l) => {
      const blob = (l.evidence ?? {}) as LinkEvidenceBlob;
      const fallback = breakdowns.get(`${l.aIdentityId}|${l.bIdentityId}`);
      const withheld = erased.has(l.aIdentityId) || erased.has(l.bIdentityId);
      const explanation: LinkExplanation = {
        linkId: l.id,
        a: l.aIdentityId,
        b: l.bIdentityId,
        aLabel: labels.get(l.aIdentityId) ?? l.aIdentityId,
        bLabel: labels.get(l.bIdentityId) ?? l.bIdentityId,
        confidence: l.confidence,
        method: l.method,
        ...(l.method === 'manual' ? { members: strings(blob.members) } : {}),
        pinned: l.pinned,
        createdBy: {
          type: l.createdByType,
          ...(l.createdById !== null ? { id: l.createdById } : {}),
        },
        createdAt: preciseIsoTimestamp(l.createdAt),
        // The lines quote the values the link was made on ("verified email
        // ada@example.com on …"): masked here, so every surface that reads
        // this (the CLI's `members explain` included) shows what the tool does.
        evidence: withheld ? [] : strings(blob.evidence).map(maskEmailsIn),
        signals: signalsOf(blob.signals),
        gate: withheld ? [] : strings(blob.gate ?? fallback?.gate),
        guards: strings(blob.guards ?? fallback?.guards),
        ...(typeof blob.tier === 'string' ? { tier: blob.tier } : {}),
        ...(typeof blob.rule === 'string' ? { rule: blob.rule } : {}),
      };
      const judgment = judgments.get(
        l.aIdentityId <= l.bIdentityId
          ? `${l.aIdentityId}|${l.bIdentityId}`
          : `${l.bIdentityId}|${l.aIdentityId}`,
      );
      if (judgment !== undefined) {
        explanation.judgment = {
          provider: judgment.provider,
          model: judgment.model,
          question: judgment.question,
          probability: judgment.probability,
          confidence: judgment.confidence,
          at: judgment.createdAt,
          current: judgment.current,
        };
      }
      if (l.removedAt !== null) {
        explanation.removedAt = preciseIsoTimestamp(l.removedAt);
        if (l.removedByType !== null) {
          explanation.removedBy = {
            type: l.removedByType,
            ...(l.removedById !== null ? { id: l.removedById } : {}),
          };
        }
      }
      if (!withheld && typeof blob.reason === 'string') {
        explanation.mergeReason = maskEmailsIn(blob.reason);
        explanation.reason = explanation.mergeReason;
      }
      if (!withheld && l.reason !== null) {
        explanation.removalReason = maskEmailsIn(l.reason);
        explanation.reason = explanation.removalReason;
      }
      return explanation;
    });

  return {
    memberId: resolved,
    ...(resolved !== memberId.toLowerCase() ? { requestedMemberId: memberId } : {}),
    identities: identityRows.map((i) => identityView(i, true)),
    links: explanations,
    openReviewItems: reviewRows
      .filter((r) => r.status === 'open' || r.status === 'skipped')
      .map((r) => ({
        id: r.id,
        a: r.aIdentityId,
        b: r.bIdentityId,
        score: r.score,
        status: r.status,
      })),
  };
}

// ---------------------------------------------------------------------------
// Review items for one member
// ---------------------------------------------------------------------------

export interface MemberReviewItemView {
  id: string;
  status: string;
  score: number;
  /** The account being proposed — the side that is *not* this member. */
  candidateIdentityId: string;
  candidateLabel: string;
  candidateSource: SourceKind;
  candidateMemberId: string;
  /** The account on this member's side of the pair. */
  mineIdentityId: string;
  createdAt: string;
}

export interface ListMemberReviewResult {
  memberId: string;
  items: MemberReviewItemView[];
  total: number;
}

/** The two inputs can acquire tenant rows independently between ANALYZE runs. */
export async function underestimatedReviewRelations(tx: TenantTx): Promise<boolean> {
  return anyEstimateDisproved(
    tx,
    [identities, reviewItems].map((relation) => ({
      select: sql`select workspace_id from ${relation}`,
      label: 'activity_review_relation_sample',
    })),
  );
}

/**
 * The matcher's proposals with one foot in this member.
 *
 * `explainMember` already returns the ids of the open ones, and that is the
 * right shape for "why is this one person". This is the other question — "what
 * is still waiting on a decision about them" — and it needs the far side named:
 * a row that says "Discourse · 87% match" cannot be drawn from an id.
 *
 * The pair is stored `a < b` by id, so which side is *this* member is a
 * property of the data rather than of the column, and it is resolved here so
 * that no caller has to know that.
 */
export async function listMemberReviewItems(
  tx: TenantTx,
  memberId: string,
  options: { status?: string; limit?: number } = {},
): Promise<ListMemberReviewResult> {
  ReviewFilterValidation.parse(options);
  const resolved = await resolveMemberId(tx, memberId);
  const limit = clampLimit(options.limit);
  const statuses = options.status === undefined ? ['open', 'skipped'] : [options.status];
  const statusSql = sql`r.status in (${sql.join(
    statuses.map((s) => sql`${s}`),
    sql`, `,
  )})`;
  const bounded = await underestimatedReviewRelations(tx);
  const rows = (
    await tx.execute<{
      id: string;
      status: string;
      score: number;
      created_at: Date | string;
      a_identity_id: string;
      b_identity_id: string;
      a_member: string;
      b_member: string;
      a_external_id: string;
      b_external_id: string;
      a_source: SourceKind;
      b_source: SourceKind;
      total: number;
    }>(sql`
      ${
        bounded
          ? sql`with selected_reviews as materialized (
        select distinct on (r.id) r.id, r.workspace_id, r.status, r.score,
          r.created_at, r.a_identity_id, r.b_identity_id from ${identities} mi
        cross join lateral (
          select r.* from ${reviewItems} r
          where r.workspace_id = mi.workspace_id
            and (r.a_identity_id = mi.id or r.b_identity_id = mi.id)
            and ${statusSql} offset 0
        ) r
        where mi.member_id = ${resolved}::uuid
        order by r.id
      )`
          : sql``
      }
      select r.id, r.status, r.score, r.created_at,
             -- Every matching item, counted before the limit: the total is how
             -- many match, not how many fit on this page.
             count(*) over ()::int as total,
             r.a_identity_id, r.b_identity_id,
             ia.member_id as a_member, ib.member_id as b_member,
             ia.external_id as a_external_id, ib.external_id as b_external_id,
             ia.source_kind as a_source, ib.source_kind as b_source
      ${
        bounded
          ? sql`from selected_reviews r
        cross join lateral (
          select ia.* from ${identities} ia
          where ia.workspace_id = r.workspace_id and ia.id = r.a_identity_id offset 0
        ) ia
        cross join lateral (
          select ib.* from ${identities} ib
          where ib.workspace_id = r.workspace_id and ib.id = r.b_identity_id offset 0
        ) ib`
          : sql`from ${reviewItems} r
        join ${identities} ia on ia.id = r.a_identity_id
        join ${identities} ib on ib.id = r.b_identity_id
        where ${statusSql}
          -- Resolve the member's accounts once before hydrating both endpoints.
          and (r.a_identity_id = any(array(select id from ${identities} where member_id = ${resolved}::uuid))
            or r.b_identity_id = any(array(select id from ${identities} where member_id = ${resolved}::uuid)))`
      }

      order by r.score desc, r.id
      limit ${limit}
    `)
  ).rows;
  const items = rows.map((r) => {
    const mineIsA = r.a_member === resolved;
    return {
      id: r.id,
      status: r.status,
      score: r.score,
      candidateIdentityId: mineIsA ? r.b_identity_id : r.a_identity_id,
      candidateLabel: mineIsA
        ? accountLabel(r.b_source, r.b_external_id)
        : accountLabel(r.a_source, r.a_external_id),
      candidateSource: mineIsA ? r.b_source : r.a_source,
      candidateMemberId: mineIsA ? r.b_member : r.a_member,
      mineIdentityId: mineIsA ? r.a_identity_id : r.b_identity_id,
      createdAt: iso(r.created_at) ?? '',
    };
  });
  return { memberId: resolved, items, total: rows[0]?.total ?? 0 };
}

export interface BusyThread {
  /** The latest judged label as it is read: `unclear` when it is not sure. */
  tone: ShownToneLabel | null;
  negative: number;
  connectionId: string;
  threadRef: string;
  source: SourceKind;
  ref?: string;
  replies: number;
  participants: number;
  lastActivityAt: string;
  /** The root's title, else the thread fact's; absent when neither has one. */
  title?: string;
  /** A thread fact says an answer was chosen. Who is waiting is unchanged. */
  answered: boolean;
  needsReply: boolean;
}

/**
 * Replies after the first observed contribution, never inferred message contents.
 * Discord's thread-created metadata and same-id starter message describe one
 * opening, not replies. Keep both in history and root/title selection.
 *
 * Two things about the read:
 *
 * - **Roots are found for the threads the filters selected, and only those.**
 *   The root is still the thread's earliest non-passive contribution by
 *   anybody — the filters narrow what is counted, not where a thread starts —
 *   but it is looked up per matched thread through `activity_events_thread_idx`
 *   rather than by sorting every threaded event in the workspace on every call.
 * - **The cursor is a keyset, pinned to the walk's first page.** An offset
 *   into a ranking that moves while somebody pages would repeat a thread when
 *   one above it gains a reply and skip one when a thread above it goes away.
 *   The cursor carries the last row's whole sort key and the instant the
 *   first page was read, and every page of the walk counts only the activity
 *   with created_at at or before that instant. Later-started ingestion waits
 *   for the next walk. Current membership/filter changes and earlier-started
 *   transactions that commit mid-walk can still move the ranking; this is not
 *   a historical graph snapshot (see https://ocmgr.com/docs/agents/mcp#read-only-code-exploration).
 */
async function listBusyThreadsPage(
  tx: TenantTx,
  options: Omit<ListActivityOptions, 'include'> = {},
) {
  ActivityReadValidation.parse(options);
  const settings = await getWorkspaceSettings(tx);
  // Healthy large root sets retain their spill-capable join. A disproved
  // near-empty estimate instead needs root-id exclusion, because the planner
  // would repeatedly scan the materialized roots for each matched event.
  // The same guard correlates each identity, root and title lookup with its
  // outer row's workspace so a one-row tenant estimate cannot turn it into
  // another scan of all tenant rows.
  // A root is the earliest non-passive event by (occurred_at,id), so every
  // other non-passive contribution can be a reply. Discord's duplicate opening
  // representations are excluded below by provider IDs, not timestamp ties.
  // Event IDs are globally unique.
  const boundedRoots =
    (await needsBoundedMemberLookup(tx)) || (await underestimatedActivityRelations(tx));
  const passive = sql.join(
    [...PASSIVE_EVENT_TYPES].map((type) => sql`${type}`),
    sql`, `,
  );
  // Signups alone make no thread; comments on an event still do.
  // Including passive participants admits reactions, but the activity copies of
  // Circle and Tightknit milestones neither participate nor name a discussion.
  const conversation = sql`a.thread_ref is not null and a.type not in ${RECORDED_MILESTONE_SQL}
    and ${conversationTypeSql(sql`a.type`)}`;
  /*
   * Scoped to one member, `matched` holds only that person's events, so the
   * latest label and the negative count are their judged events per
   * conversation. That is the product (ADR 0038):
   * a label describes an event, and the same event reads the same whichever
   * filter reached it.
   */
  const boundedTone = await underestimatedTone(tx);
  const toneScope = boundedTone ? sql`and t.workspace_id = a.workspace_id` : sql``;
  const eventTone = sql`(select ${shownToneSql('t')} from activity_tone t where t.activity_event_id=a.id and t.redacted_at is null ${toneScope})`;
  /** Negative and at least `TONE_CONFIDENT` sure: what `negative` counts. */
  const eventNegative = sql`exists (select 1 from activity_tone t where t.activity_event_id=a.id and t.redacted_at is null
          and t.label='negative' and ${toneSureSql('t')} ${toneScope})`;
  const limit = clampLimit(options.limit);
  const cursor = decodeThreadCursor(options.cursor);
  const offset = 'offset' in cursor ? cursor.offset : 0;
  const key = 'keyset' in cursor ? cursor.keyset : undefined;
  let threadRef = key?.threadRef;
  if (key && typeof threadRef === 'object') {
    const [event] = await tx
      .select({ ref: threadKeySql(sql`${activityEvents.threadRef}`).mapWith(String) })
      .from(activityEvents)
      .where(
        and(
          eq(activityEvents.connectionId, key.connectionId),
          eq(activityEvents.id, threadRef.eventId),
        ),
      )
      .limit(1);
    if (!event?.ref)
      throw new InvalidCursorError(options.cursor ?? '', 'Thread changed. Restart pagination.');
    threadRef = event.ref;
  }
  const asOf =
    key?.asOf ??
    (await tx.execute<{ t: string }>(sql`select now()::text as t`)).rows[0]?.t ??
    new Date().toISOString();
  const where = await activityWhere(
    tx,
    { team: false, initiatedByMember: true, ...options, activeOnly: true },
    settings,
    { asOf },
  );
  const after =
    key === undefined
      ? sql`true`
      : sql`(replies < ${key.replies} or (replies = ${key.replies} and (
          participants < ${key.participants} or (participants = ${key.participants} and (
            last_at < ${key.lastAt}::timestamptz or (last_at = ${key.lastAt}::timestamptz and
              (connection_id, thread_ref) > (${key.connectionId}::uuid, ${threadRef})))))))`;
  // Planned afresh each time. Reused without its parameters, this statement
  // gets a plan that compares every event with every root.
  const rows = (
    await tx.execute<{
      connection_id: string;
      cursor_event_id: string;
      thread_ref: string;
      source: SourceKind;
      ref: string | null;
      replies: number;
      participants: number;
      last_at: Date | string;
      last_at_text: string;
      tone: ShownToneLabel | null;
      negative: number;
      title: string | null;
      answered: boolean;
      root_id: string | null;
      original_ref: string | null;
    }>(
      withFreshPlan(sql`
    with matched as (
      select a.workspace_id, a.connection_id, ${threadKeySql(sql`a.thread_ref`)} as thread_ref, a.occurred_at, a.id, a.ref, a.type,
             i.source_kind, i.member_id,
             ${threadReplyContributionSql(sql`i.source_kind`, sql`a.type`, sql`a.external_id`, sql`a.thread_ref`)} as reply_contribution,
             ${eventTone} as tone, ${eventNegative} as negative_tone
      ${activityFrom(boundedRoots, options.memberId !== undefined, sql`${where} and ${conversation} and a.created_at <= ${asOf}::timestamptz`)}
      where ${where} and ${conversation} and a.created_at <= ${asOf}::timestamptz
    ),
    roots as (
      select t.workspace_id, t.connection_id, t.thread_ref, fr.occurred_at, fr.id, fr.thread_ref as original_ref
      from (select distinct workspace_id, connection_id, thread_ref from matched) t
      left join lateral (
        select e.occurred_at, e.id, e.thread_ref from ${activityEvents} e
        where ${threadMatchesSql(sql`e.thread_ref`, sql`t.thread_ref`)} and e.connection_id = t.connection_id
          ${boundedRoots ? sql`and e.workspace_id = t.workspace_id` : sql``}
          and e.type not in (${passive}) and ${conversationTypeSql(sql`e.type`)}
          and e.created_at <= ${asOf}::timestamptz
        order by e.occurred_at, e.id
        limit 1
      ) fr on true
    ),
    ranked as (
      select m.connection_id, m.thread_ref, m.source_kind as source,
        -- Any matched event identifies this exact thread. Its root can be
        -- outside the filters or absent altogether on passive-only threads.
        any_value(m.id) as cursor_event_id,
        (array_agg(m.ref order by m.occurred_at, m.id) filter (where m.ref is not null))[1] as ref,
        count(*) filter (where m.type not in (${passive}) and m.reply_contribution
          and ${boundedRoots ? sql`m.id not in (select id from roots where id is not null)` : sql`(m.occurred_at, m.id) > (r.occurred_at, r.id)`})::int as replies,
        count(distinct m.member_id)::int as participants, max(m.occurred_at) as last_at,
        (array_agg(m.tone order by m.occurred_at desc, m.id) filter (where m.tone is not null))[1] as tone,
        count(*) filter (where m.negative_tone)::int as negative
      from matched m
      ${boundedRoots ? sql`` : sql`join roots r on r.connection_id = m.connection_id and r.thread_ref = m.thread_ref`}
      group by m.connection_id, m.thread_ref, m.source_kind
    )
    -- The root id is looked up after the limit: a cheap-looking scalar subquery
    -- is projected below the sort, scanning roots once per ranked thread.
    select page.*, r.id as root_id, r.original_ref
    from (
    select connection_id, thread_ref, cursor_event_id, source, ref, replies, participants, last_at, tone, negative,
           last_at::text as last_at_text,
           -- Prefer the root title, including Discord's separate opening
           -- metadata. Then try a thread fact or an event signup.
           coalesce(
             (select nullif(${trimmedTextSql(sql`e.payload->>'title'`)}, '') from roots r
               ${
                 boundedRoots
                   ? sql`cross join lateral (
                 select e.payload from ${activityEvents} e
                 where e.workspace_id = r.workspace_id and e.id = r.id offset 0
               ) e`
                   : sql`join ${activityEvents} e on e.id = r.id`
}
              where r.connection_id = ranked.connection_id and r.thread_ref = ranked.thread_ref),
             ${discordThreadTitleSql(sql`ranked.connection_id`, sql`ranked.thread_ref`, sql`${asOf}`)},
             (select nullif(${trimmedTextSql(sql`tf.title`)}, '') from thread_facts tf
              where tf.connection_id = ranked.connection_id and tf.thread_ref = ranked.thread_ref),
             (select nullif(${trimmedTextSql(sql`e.payload->>'title'`)}, '') from ${activityEvents} e
              where e.thread_ref = ranked.thread_ref and e.connection_id = ranked.connection_id
                ${boundedRoots ? sql`and e.workspace_id = ${tx.workspaceId}::uuid` : sql``}
                and not (${conversationTypeSql(sql`e.type`)}) and e.created_at <= ${asOf}::timestamptz
                and nullif(${trimmedTextSql(sql`e.payload->>'title'`)}, '') is not null
              order by e.occurred_at desc, e.id desc limit 1)
           ) as title,
           exists (select 1 from thread_facts tf
                    where tf.connection_id = ranked.connection_id and tf.thread_ref = ranked.thread_ref
                      and tf.answered_at is not null) as answered
    from ranked
    where ${after}
    order by replies desc, participants desc, last_at desc, connection_id, thread_ref
    limit ${limit + 1} offset ${offset}
    ) page
    left join roots r on r.connection_id = page.connection_id and r.thread_ref = page.thread_ref
    order by page.replies desc, page.participants desc, page.last_at desc, page.connection_id, page.thread_ref
  `),
    )
  ).rows;
  const page = rows.slice(0, limit);
  // Enrich only this bounded page, using the feed's exact needs-reply predicate.
  const rootIds = page.flatMap((row) => (row.root_id === null ? [] : [row.root_id]));
  const needing = new Set<string>();
  if (rootIds.length > 0) {
    const team = await outsideCommunityFlagSql(tx, settings, sql`i.member_id`);
    const predicate = await needsReplySql(tx, settings, team, boundedRoots, { asOf });
    const states = await tx.execute<{ id: string }>(sql`
      select a.id ${activityFrom(boundedRoots, false)}
      where a.id in (${sql.join(
        rootIds.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})
        and ${predicate}
    `);
    for (const row of states.rows) needing.add(row.id);
  }
  const threads: BusyThread[] = page.map((row) => ({
    tone: row.tone,
    negative: row.negative,
    connectionId: row.connection_id,
    threadRef: row.original_ref ?? row.thread_ref,
    source: row.source,
    ...(row.ref === null ? {} : { ref: row.ref }),
    replies: row.replies,
    participants: row.participants,
    lastActivityAt: preciseIsoTimestamp(row.last_at_text, iso(row.last_at)),
    ...(row.title === null ? {} : { title: row.title }),
    answered: row.answered === true,
    needsReply: row.root_id !== null && needing.has(row.root_id),
  }));
  const last = page.at(-1);
  return {
    threads,
    limit,
    ...(rows.length > limit && last !== undefined
      ? {
          nextCursor: encodeThreadCursor({
            asOf,
            replies: last.replies,
            participants: last.participants,
            lastAt: last.last_at_text,
            connectionId: last.connection_id,
            threadRef: threadPosition(last.thread_ref, last.cursor_event_id),
          }),
        }
      : {}),
  };
}

export { PASSIVE_EVENT_TYPES, QUESTION_EVENT_TYPES } from './activity-types.js';
export { InvalidCursorError, MemberNotFoundError } from './errors.js';
export { resolveMemberId, resolveMemberIds } from './member-resolution.js';
export {
  clampLimit,
  DEFAULT_LIMIT,
  decodeCursor,
  decodeKeysetCursor,
  encodeCursor,
  encodeKeysetCursor,
  likeEscape,
  MAX_LIMIT,
} from './query-helpers.js';

export async function listActivity(
  tx: TenantTx,
  options: NonNullable<Parameters<typeof listActivityPage>[1]> & {
    /** The tracked-links switch (ADR 0046): a conversion row names its link while it is on. */
    links?: LinkSettings;
  } = {},
) {
  const { links, ...rest } = options;
  const page = await boundPage(
    tx.workspaceId,
    'listActivity',
    rest,
    (bound) => listActivityPage(tx, bound),
    // Local calendar settings only decorate the page with daily counts.
    ({ tz: _tz, days: _days, sort, ...filters }) =>
      sort === 'oldest' ? { ...filters, sort } : filters,
  );
  if (!links?.enabled) return page;
  const via = await activityLinkVia(
    tx,
    page.events.map((e) => e.id),
    links,
  );
  const reported = await activityReportedSources(
    tx,
    page.events.flatMap((e) => (via.has(e.id) ? [] : [e.id])),
    links,
  );
  for (const event of page.events) {
    const attribution = via.get(event.id);
    if (attribution) event.attribution = attribution;
    const reportedSource = reported.get(event.id);
    if (reportedSource) event.reportedSource = reportedSource;
  }
  return page;
}

export function listBusyThreads(
  tx: TenantTx,
  options: NonNullable<Parameters<typeof listBusyThreadsPage>[1]> = {},
) {
  return boundPage(
    tx.workspaceId,
    'listBusyThreads',
    {
      ...options,
      team: options.team ?? false,
      initiatedByMember: options.initiatedByMember ?? true,
    },
    (page) => listBusyThreadsPage(tx, page),
  );
}
