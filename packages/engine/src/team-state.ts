/**
 * Who counts as the team, and therefore who counts as the community.
 *
 * Every headline number on every screen is a count of *people*, and "people"
 * means the community without the customer's own staff in it. A workspace whose
 * five founders are in Slack should not read "18,407 people"; it should read
 * "18,402 people", and the five should be findable rather than deleted.
 *
 * Two ways in, deliberately:
 *
 * - **A verified email on one of the workspace's own domains.** Verified, not
 *   merely observed: anybody can put `@acme.io` in a GitHub bio, and a
 *   community member who once wrote your domain in a profile field is not on
 *   your payroll. The connectors set `verified` where the source actually
 *   asserted the address (a Slack profile email, a GitHub verified email), and
 *   that is the bar.
 * - **The reserved `team` tag.** Because the contractor on gmail, the founder
 *   whose GitHub is personal, and the person who has not linked an address yet
 *   are all real, and a domain list cannot reach any of them. It is an ordinary
 *   tag (ADR 0023) with a reserved name, so it is applied, removed and audited
 *   like every other label — there is no second mechanism to learn.
 *
 * Neither is a matcher signal. Being on staff says nothing about whether two
 * accounts are one person, and letting it leak into scoring would merge
 * colleagues who share a domain.
 */
import { asciiDnsSeparators, emailDomain, stripTrailingCharacters } from '@ocmgr/core';
import { anyEstimateDisproved, readBillingFamily, schema, type TenantTx } from '@ocmgr/db';
import { INCLUDE_PERSONAL_DATA_KEY } from '@ocmgr/events';
import { and, eq, inArray, isNull, type SQL, sql } from 'drizzle-orm';
import type { AgentPrivacyMode } from './agent-privacy.js';
import { chunk } from './chunk.js';
import { TEAM_TAG } from './constants.js';
import {
  type EmailTrustReading,
  emailTrustConnectionsSql,
  emailTrustFromConnections,
  emailTrustIsPlain,
  readEmailTrust,
  verifiedSightingSql,
} from './email-trust.js';
import { EnrichmentCaps } from './enrichment-state.js';
import { RequestRefusedError } from './errors.js';
import { emailDomainSql } from './normalise.js';

/*
 * The readers: settings as they are, and who is team. Kept apart from the
 * settings writer in `team.ts`, which invalidates segment membership and so
 * imports `segment-membership.ts`; everything segment membership reads comes
 * from here, so the two never import each other.
 */

const { identities, memberTags, nonPersonAccounts, observations, tags, workspaceSettings } = schema;

/** Four hours: the default the Activity feed calls a question unanswered after. */
export const DEFAULT_REPLY_SLA_HOURS = 4;

/**
 * A year: the longest reply window a workspace may set. Beyond it "needs a
 * reply" means "never flagged", which is the feature switched off by a typo.
 * The value reaches Postgres as `make_interval(hours => n::int)`, so an
 * unbounded integer could overflow and fail every feed read. Every surface
 * refuses a larger one as USAGE.
 */
export const MAX_REPLY_SLA_HOURS = 8760;

export interface WorkspaceSettingsView {
  requireTwoFactor: boolean;
  ssoDefaultRole: 'member' | 'viewer';
  agent_privacy: AgentPrivacyMode;
  usageCapEvents?: number | null;
  usageAlertFraction?: number;
  /** The customer's own email domains, lowercased, without `@`. */
  teamDomains: string[];
  /** Hours before an unanswered question is flagged in the feed. */
  replySlaHours: number;
  /**
   * Whether outbound event bodies may carry email addresses, profile URLs and
   * avatar URLs (ADR 0017). Off by default; `packages/events/src/settings.ts`
   * has the reasoning, which is worth reading before turning it on.
   */
  eventsIncludePersonalData: boolean;
  enrichmentCaps: { pdl: number; apollo: number; mcp: number };
  /** Customer opt-out for both instance judgment purposes. */
  judgmentEnabled: boolean;
  toneEvaluatedAt: string | null;
}

export const DEFAULT_WORKSPACE_SETTINGS: WorkspaceSettingsView = {
  requireTwoFactor: false,
  ssoDefaultRole: 'member',
  agent_privacy: 'standard',
  usageCapEvents: null,
  usageAlertFraction: 0.8,
  teamDomains: [],
  replySlaHours: DEFAULT_REPLY_SLA_HOURS,
  eventsIncludePersonalData: false,
  enrichmentCaps: { pdl: 0, apollo: 0, mcp: 0 },
  toneEvaluatedAt: null,
  judgmentEnabled: true,
};

/**
 * `value.replace(/\/.*$/, '')` in one pass: cut at the first `/` after the last
 * line terminator (`.` does not cross one, and `$` is the end of the value).
 */
function withoutPath(value: string): string {
  let lineStart = 0;
  for (let i = value.length - 1; i >= 0; i -= 1) {
    if ('\n\r\u2028\u2029'.includes(value[i] as string)) {
      lineStart = i + 1;
      break;
    }
  }
  const slash = value.indexOf('/', lineStart);
  return slash === -1 ? value : value.slice(0, slash);
}

/**
 * A domain as it is stored: lowercased, without a leading `@` or a scheme, and
 * without a trailing dot. `@Acme.IO` and `acme.io` are the same setting, and a
 * list where they are two entries is a list that silently half-works.
 */
export function normaliseTeamDomain(raw: string): string | null {
  // Linear passes only: unanchored `\/.*$` and `\.+$` would rescan every run
  // of slashes or dots, quadratic on a 40k-character paste.
  const trimmed = storedTeamDomain(
    withoutPath(
      raw
        .trim()
        .replace(/^@+/, '')
        .replace(/^https?:\/\//i, ''),
    ),
  );
  if (trimmed === '' || !trimmed.includes('.') || trimmed.includes(' ') || trimmed.includes('@'))
    return null;
  return trimmed;
}

function storedTeamDomain(domain: string): string {
  return stripTrailingCharacters(asciiDnsSeparators(domain.toLowerCase()), '.');
}

// A verified address may include the DNS root. Accept precisely one terminal
// dot and compare whole domains; the individual labels retain their spelling.
function teamDomainSpellings(domains: readonly string[]): string[] {
  return domains.flatMap((domain) => {
    const bare = storedTeamDomain(domain);
    return [bare, `${bare}.`];
  });
}

function teamEmailDomainMatches(domains: readonly string[]): SQL {
  return sql`translate(${emailDomainSql(sql`tob.value_norm`)}, '。．｡', '...') = any(${sql.param(teamDomainSpellings(domains))}::text[])`;
}

export async function getWorkspaceSettings(
  tx: TenantTx,
  billing: 'off' | 'polar' = 'off',
): Promise<WorkspaceSettingsView> {
  const [row] = await tx
    .select({
      requireTwoFactor: workspaceSettings.requireTwoFactor,
      ssoDefaultRole: workspaceSettings.ssoDefaultRole,
      agent_privacy: workspaceSettings.agentPrivacy,
      ...(billing === 'polar' ? { billingWorkspaceId: workspaceSettings.billingWorkspaceId } : {}),
      usageCapEvents: workspaceSettings.usageCapEvents,
      usageAlertFraction: workspaceSettings.usageAlertFraction,
      teamDomains: workspaceSettings.teamDomains,
      replySlaHours: workspaceSettings.replySlaHours,
      privacy: workspaceSettings.privacy,
      enrichmentCaps: workspaceSettings.enrichmentCaps,
      toneEvaluatedAt: workspaceSettings.toneEvaluatedAt,
      judgmentEnabled: workspaceSettings.judgmentEnabled,
      present: workspaceSettings.workspaceId,
      // Read connections affected by email trust in this statement: the team
      // tests use them in TypeScript, and pages count on one settings read.
      trustConnections: emailTrustConnectionsSql(),
      anyNonPerson: sql<boolean>`exists (select 1 from ${nonPersonAccounts} anp
        where anp.classified_at is not null and anp.cleared_at is null and anp.redacted_at is null)`,
    })
    .from(sql`(select 1) as settings_row`)
    .leftJoin(workspaceSettings, sql`true`)
    .limit(1);
  const trust = emailTrustFromConnections(
    (row?.trustConnections ?? []) as Parameters<typeof emailTrustFromConnections>[0],
  );
  const reading = (settings: WorkspaceSettingsView) => {
    if (row?.anyNonPerson === false) NON_PERSONS_ABSENT_FROM.add(settings);
    return withEmailTrust(settings, trust);
  };
  if (row === undefined || row.present === null) return reading({ ...DEFAULT_WORKSPACE_SETTINGS });
  const rootPolicy = row.billingWorkspaceId ? (await readBillingFamily(tx)).policy : undefined;
  return reading({
    requireTwoFactor: row.requireTwoFactor ?? false,
    ssoDefaultRole: row.ssoDefaultRole ?? 'member',
    agent_privacy: row.agent_privacy ?? 'standard',
    usageCapEvents: rootPolicy ? rootPolicy.cap : (row.usageCapEvents ?? null),
    usageAlertFraction: rootPolicy?.fraction ?? row.usageAlertFraction ?? 0.8,
    enrichmentCaps: EnrichmentCaps.parse(row.enrichmentCaps),
    toneEvaluatedAt: row.toneEvaluatedAt?.toISOString() ?? null,
    // Not null on a row that is present; the left join only types them so.
    judgmentEnabled: row.judgmentEnabled ?? DEFAULT_WORKSPACE_SETTINGS.judgmentEnabled,
    teamDomains: [...new Set((row.teamDomains ?? []).map(storedTeamDomain))].sort(),
    replySlaHours: row.replySlaHours ?? DEFAULT_WORKSPACE_SETTINGS.replySlaHours,
    /*
     * Outbound events' one setting (ADR 0017), read here rather than through a
     * second surface: a workspace has one settings object, and a switch that
     * decides whether a person's email address leaves this instance in a
     * webhook body should be beside the one that decides who counts as the
     * team, not somewhere a reader has to know to look.
     */
    eventsIncludePersonalData:
      ((row.privacy ?? {}) as Record<string, unknown>)[INCLUDE_PERSONAL_DATA_KEY] === true,
  });
}

/**
 * Settings read from a workspace with no account classified as a bot can skip
 * the bot lookup. Settings built anywhere else must check.
 */
const NON_PERSONS_ABSENT_FROM = new WeakSet<WorkspaceSettingsView>();

/**
 * Members whose every account is one Slack's own list says is a bot
 * (`non-person-accounts.ts`). Read from the accounts they hold now, so a merge with
 * a human account brings them back on its own. Not staff: "team" keeps meaning the
 * customer's own people to anything that asks who may receive a card, or who a
 * `contact.is_team` filter finds. The `isOutsideCommunity` tests below add these
 * members to staff for whatever counts the community.
 */
const nonPersonMemberIdsQuery = () => {
  // Written so that no estimate can make it a join: the classified
  // accounts are an array read once, and each one's member is then asked by index
  // about their other accounts. On unseen statistics the plain NOT EXISTS pairs every
  // classified account with a scan of the tenant's accounts and of this table.
  const classified = sql`array(
    select nci.id from ${nonPersonAccounts} ncp
    join ${identities} nci on nci.connection_id = ncp.connection_id and nci.external_id = ncp.external_id
    where ncp.classified_at is not null and ncp.cleared_at is null and ncp.redacted_at is null
      and ncp.evidence = 'bot'
  )`;
  return sql`
    select distinct npi.member_id from ${identities} npi
    where npi.id = any(${classified}) and not exists (
      select 1 from ${identities} noi
      where noi.workspace_id = npi.workspace_id and noi.member_id = npi.member_id
        and noi.id <> all(${classified}) offset 0
    )`;
};

/**
 * Which connections' stored email verifications the team tests re-read
 * (`readEmailTrust`), carried beside a settings object `getWorkspaceSettings`
 * built rather than on it: the view is what `get_workspace_settings` returns,
 * and connection ids are not a setting. `isTeamMemberSql` and
 * `isTeamMemberSetSql` decide their SQL from it; a settings object built
 * anywhere else has none, and they decide in SQL instead, which is correct
 * and slower.
 */
const EMAIL_TRUST = new WeakMap<WorkspaceSettingsView, EmailTrustReading>();

function withEmailTrust(
  settings: WorkspaceSettingsView,
  trust: EmailTrustReading,
): WorkspaceSettingsView {
  EMAIL_TRUST.set(settings, trust);
  return settings;
}

/** The reading `getWorkspaceSettings` took with these settings, or `null`. */
export function emailTrustOf(settings: WorkspaceSettingsView): EmailTrustReading | null {
  return EMAIL_TRUST.get(settings) ?? null;
}

/**
 * The set of members who are team, out of the ones asked about.
 *
 * Two reads, both bounded by the batch: the verified addresses on those
 * members' identities, and the `team` tag. It is a set rather than a per-member
 * call because every caller has a page of members in hand; asking about each
 * member separately would cause N+1 queries.
 */
export async function teamMemberIds(
  tx: TenantTx,
  memberIds: readonly string[],
  settings?: WorkspaceSettingsView,
): Promise<Set<string>> {
  const out = new Set<string>();
  const ids = [...new Set(memberIds)];
  if (ids.length === 0) return out;
  const resolved = settings ?? (await getWorkspaceSettings(tx));

  if (resolved.teamDomains.length > 0) {
    const domains = new Set(teamDomainSpellings(resolved.teamDomains));
    for (const slice of chunk(ids)) {
      const rows = await tx
        .select({ memberId: identities.memberId, value: observations.valueNorm })
        .from(observations)
        .innerJoin(identities, eq(identities.id, observations.identityId))
        .where(
          and(
            inArray(identities.memberId, slice),
            verifiedSightingSql(
              emailTrustOf(resolved) ?? (await readEmailTrust(tx)),
              sql`${observations}`,
              sql`${identities.connectionId}`,
              eq(observations.verified, true) as SQL,
            ),
            isNull(observations.redactedAt),
            inArray(observations.field, ['email', 'commit_email']),
          ),
        );
      for (const r of rows) {
        const domain = r.value === null ? null : emailDomain(r.value);
        if (domain !== null && domains.has(asciiDnsSeparators(domain))) out.add(r.memberId);
      }
    }
  }

  for (const slice of chunk(ids)) {
    const rows = await tx
      .select({ memberId: memberTags.memberId })
      .from(memberTags)
      .innerJoin(tags, eq(tags.id, memberTags.tagId))
      .where(
        and(
          inArray(memberTags.memberId, slice),
          isNull(tags.deletedAt),
          sql`lower(${tags.name}) = ${TEAM_TAG}`,
        ),
      );
    for (const r of rows) out.add(r.memberId);
  }
  return out;
}

/**
 * The same question as a SQL fragment, for the filters that need it inside a
 * query rather than after one — `team=false` on the members list, on the
 * activity feed, and on the organisations rollup.
 *
 * `m` is the alias the caller gave `members`. The fragment is `exists(...)`
 * over the two ways in, so `not (...)` is the exclusion and both read the same.
 */
export function isTeamMemberSql(
  settings: WorkspaceSettingsView,
  memberIdSql = sql`m.id`,
  boundedTags = false,
) {
  const parts = [
    boundedTags
      ? sql`exists (select 1 from ${memberTags} tmt
          where tmt.member_id = ${memberIdSql} and tmt.tag_id = any(array(
            select ttg.id from ${tags} ttg
            where ttg.deleted_at is null and lower(ttg.name) = ${TEAM_TAG}
          )) offset 0)`
      : sql`exists (
      select 1 from ${memberTags} tmt
      join ${tags} ttg on ttg.id = tmt.tag_id
      where tmt.member_id = ${memberIdSql} and ttg.deleted_at is null
        and lower(ttg.name) = ${TEAM_TAG}
    )`,
  ];
  if (settings.teamDomains.length > 0) {
    parts.push(sql`exists (
      select 1 from ${identities} ti
      join ${observations} tob on tob.identity_id = ti.id
      where ti.member_id = ${memberIdSql}
        and ${verifiedSightingSql(emailTrustOf(settings), sql`tob`, sql`ti.connection_id`, sql`tob.verified`)} and tob.redacted_at is null
        and tob.field in ('email', 'commit_email')
        and ${teamEmailDomainMatches(settings.teamDomains)}
    )`);
  }
  return sql`(${sql.join(parts, sql` or `)})`;
}

/** Shared non-null staff ID queries; no active/member-status filter applies. */
function teamMemberSetQueries(settings: WorkspaceSettingsView): SQL[] {
  const parts = [
    sql`
      select tmt.member_id from ${memberTags} tmt
      where tmt.tag_id = any(array(
        select ttg.id from ${tags} ttg where ttg.deleted_at is null and lower(ttg.name) = ${TEAM_TAG}
      ))
    `,
  ];
  if (settings.teamDomains.length > 0) {
    // RLS keeps the domain expression out of any index condition, so on its
    // own this reads every observation in the workspace (1-4 s at 2.3M rows).
    // The definer looks the same expression up in observations_team_domain_idx
    // for ids only; the predicate here stays the recheck and decides who is team.
    // On unseen statistics Postgres prices identities at one row and nests
    // observations inside it, so an `= any(array)` on observations became a
    // per-row index condition: quadratic when most of the community is on a
    // team domain (300,000 candidates timed out at 30 s). The uncorrelated
    // candidate array is an InitPlan; its ScalarArrayOp stays on the outer
    // observation scan. The account's connection is read through a fenced
    // LATERAL (OFFSET 0 prevents join flattening and reversal), allowing one
    // (workspace_id, id) index probe per candidate sighting. Correlate the
    // tenant too, as email-trust.ts does, or RLS alone can walk accounts.
    // The fence does not force index access: a scan with ANY as a row filter
    // can still compare the candidate array per row. Plan tests must bound
    // actual work, including when most accounts are candidates.
    const inCandidates = sql`tob.identity_id = any(array(select public.team_email_candidates(
            ${sql.param(teamDomainSpellings(settings.teamDomains))}::text[])))`;
    // Only connections affected by email trust need the account's connection
    // to re-evaluate their sightings.
    const trust = emailTrustOf(settings);
    const verified =
      trust !== null && emailTrustIsPlain(trust)
        ? sql`select tob.identity_id from ${observations} tob
        where tob.verified and tob.redacted_at is null
          and ${inCandidates}`
        : sql`select tob.identity_id from ${observations} tob
        cross join lateral (select tid.connection_id from ${identities} tid
          where tid.workspace_id = tob.workspace_id and tid.id = tob.identity_id offset 0) tid
        where ${verifiedSightingSql(trust, sql`tob`, sql`tid.connection_id`, sql`tob.verified`)} and tob.redacted_at is null
          and ${inCandidates}`;
    parts.push(sql`
      select ti.member_id from ${identities} ti
      where ti.id = any(array(
        ${verified}
          and tob.field in ('email', 'commit_email')
          and ${teamEmailDomainMatches(settings.teamDomains)}
      ))
    `);
  }
  return parts;
}

/** The non-null staff member IDs, shared by statements with several counters. */
export function teamMemberIdsSql(settings: WorkspaceSettingsView): SQL {
  return sql.join(teamMemberSetQueries(settings), sql` union `);
}

/**
 * {@link isTeamMemberSql}'s whole-community form, building candidate arrays
 * independently of the member being tested.
 *
 * The correlated form leaves the planner to decide how the address half joins
 * a member's accounts to their observations. On a tenant no ANALYZE has seen,
 * both relations are estimated at a row or so, and the plan it picks pairs
 * every account with a scan of every observation: 144 million index rows at
 * 4,000 members, past a 60-second timeout at 100,000. Here each uncorrelated
 * `array(…)` is built once per occurrence: the verified addresses on the
 * workspace's domains (indexed candidates followed by the full recheck), then
 * the accounts holding them by id, then a membership test against that set. The
 * fenced connection lookup keeps observations outside the identity probes;
 * index selection and membership costs still depend on the plan.
 *
 * For a statement that asks it of the whole community. A caller asking about a
 * single member keeps the correlated form, and a page of members asks
 * {@link teamFlagSql}, which picks between the two.
 */
export function isTeamMemberSetSql(settings: WorkspaceSettingsView, memberIdSql = sql`m.id`) {
  const parts = teamMemberSetQueries(settings).map((query) => sql`${memberIdSql} in (${query})`);
  // Like EXISTS, an absent member is never staff (including a LEFT JOIN gap).
  return sql`coalesce((${sql.join(parts, sql` or `)}), false)`;
}

/**
 * The team flag for a page of members a statement already holds: the members
 * list, an organisation's people, activity actors.
 *
 * The two forms trade the other way round from a whole-community filter. On
 * healthy statistics the correlated form reads only the page's own accounts
 * (about 1 ms for 25 members of a 50,000-member tenant) where the set form
 * reads and rechecks team-domain candidates across the workspace. On a tenant
 * no ANALYZE has seen, the correlated form scans the tenant's observations once
 * per account. So the set form is
 * the reaction to a disproved identity or observation estimate, as ADR 0039
 * asks of any shape change, and healthy tenants keep their plan.
 */
export async function teamFlagSql(
  tx: TenantTx,
  settings: WorkspaceSettingsView,
  memberIdSql = sql`m.id`,
): Promise<SQL> {
  // Address recovery and tag recovery are independent: stale tag assignments
  // must not turn a healthy page's address probes into a whole-tenant scan.
  if (
    settings.teamDomains.length > 0 &&
    (await anyEstimateDisproved(
      tx,
      [identities, observations].map((relation) => ({
        select: sql`select workspace_id from ${relation}`,
        label: 'team_flag_relation_sample',
      })),
    ))
  )
    return isTeamMemberSetSql(settings, memberIdSql);
  const boundedTags = await anyEstimateDisproved(
    tx,
    [memberTags, tags].map((relation) => ({
      select: sql`select workspace_id from ${relation}`,
      label: 'team_tag_relation_sample',
    })),
  );
  // Resolve the reserved tag once, then probe each page member. With stale
  // assignment statistics the ordinary join can scan all tags per assignment.
  return isTeamMemberSql(settings, memberIdSql, boundedTags);
}

/**
 * Not the community: staff, or a member classified as a bot. What every headline
 * count leaves out, where the `isTeamMember` tests answer who is staff. A caller
 * asking who is excluded uses these; one asking who is one of the customer's own,
 * as a DM gate must, stays on those. A settings object from `getWorkspaceSettings`
 * for a workspace with nothing classified gets the team test unchanged.
 */
export function isOutsideCommunitySql(
  settings: WorkspaceSettingsView,
  memberIdSql = sql`m.id`,
  boundedTags = false,
) {
  const team = isTeamMemberSql(settings, memberIdSql, boundedTags);
  return NON_PERSONS_ABSENT_FROM.has(settings)
    ? team
    : sql`(${team} or coalesce(${memberIdSql} in (${nonPersonMemberIdsQuery()}), false))`;
}

/** {@link isOutsideCommunitySql} as {@link isTeamMemberSetSql} is read: once per statement. */
export function isOutsideCommunitySetSql(settings: WorkspaceSettingsView, memberIdSql = sql`m.id`) {
  const team = isTeamMemberSetSql(settings, memberIdSql);
  return NON_PERSONS_ABSENT_FROM.has(settings)
    ? team
    : sql`(${team} or coalesce(${memberIdSql} in (${nonPersonMemberIdsQuery()}), false))`;
}

/**
 * For a statement with several counters: `staff` read once, and a set of classified
 * bots only where a workspace has any, avoiding a bot lookup where none exist.
 * Who counts asks {@link notInStaffSetsSql}; `staff` alone is the number said to be staff.
 */
export function staffSetCtes(settings: WorkspaceSettingsView): SQL {
  const staff = sql`staff as materialized (${teamMemberIdsSql(settings)})`;
  return NON_PERSONS_ABSENT_FROM.has(settings)
    ? staff
    : sql`${staff}, non_person as materialized (${nonPersonMemberIdsQuery()})`;
}

/** Whether a member is in the community, over the sets {@link staffSetCtes} makes. */
export function notInStaffSetsSql(settings: WorkspaceSettingsView, memberIdSql: SQL): SQL {
  const notStaff = sql`${memberIdSql} not in (select member_id from staff)`;
  return NON_PERSONS_ABSENT_FROM.has(settings)
    ? notStaff
    : sql`(${notStaff} and ${memberIdSql} not in (select member_id from non_person))`;
}

/** The classified bots as a set of IDs, for a statement that also counts staff apart. */
export function nonPersonMemberIdsSql(settings: WorkspaceSettingsView): SQL {
  return NON_PERSONS_ABSENT_FROM.has(settings)
    ? sql`select null::uuid as member_id where false`
    : nonPersonMemberIdsQuery();
}

/** The non-null member IDs outside the community, for statements with several counters. */
export function outsideCommunityIdsSql(settings: WorkspaceSettingsView): SQL {
  const team = teamMemberIdsSql(settings);
  return NON_PERSONS_ABSENT_FROM.has(settings)
    ? team
    : sql`${team} union ${nonPersonMemberIdsQuery()}`;
}

/** {@link teamFlagSql}'s adaptive form of {@link isOutsideCommunitySql}, for a page of members. */
export async function outsideCommunityFlagSql(
  tx: TenantTx,
  settings: WorkspaceSettingsView,
  memberIdSql = sql`m.id`,
): Promise<SQL> {
  const team = await teamFlagSql(tx, settings, memberIdSql);
  return NON_PERSONS_ABSENT_FROM.has(settings)
    ? team
    : sql`(${team} or coalesce(${memberIdSql} in (${nonPersonMemberIdsQuery()}), false))`;
}

/** The identity bound to this tenant transaction, shared by every read surface. */
export async function getWorkspaceIdentity(tx: TenantTx, publicUrl?: string) {
  const [workspace] = await tx
    .select({ id: schema.workspaces.id, name: schema.workspaces.name })
    .from(schema.workspaces)
    .where(eq(schema.workspaces.id, tx.workspaceId));
  if (!workspace) throw new RequestRefusedError('NOT_FOUND', 'Workspace not found.');
  return {
    workspaceId: workspace.id,
    workspaceName: workspace.name,
    mcpUrl: publicUrl ? new URL(`/mcp/${workspace.id}`, publicUrl).href : null,
  };
}
