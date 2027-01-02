import { activityWindow } from './activity-window.js';
import { boundPage } from './bound-cursor.js';
import { carrierIdentitySql } from './carriers.js';
import { hasLogoSql } from './entity-images.js';
import {
  excludedOrganisationSql,
  listedOrganisationSql,
  organisationExclusion,
} from './organisation-exclusion-state.js';
import { maskEmailsIn } from './review-export.js';
/**
 * Organisations: who the community's people work for, derived and materialised.
 *
 * Nothing in any source says "organisation". What the sources say is an email
 * address and a GitHub org membership, and those are the two derivations:
 *
 * - a **corporate email domain** on a member's non-enrichment addresses — freemail and
 *   relay domains excluded by `isFreemailDomain`, because `gmail.com` is not an
 *   employer and an organisation called "Gmail" with four thousand members is
 *   the single most embarrassing thing this screen could show;
 * - a **GitHub org login**, from verified `github_org` observations emitted
 *   by the org-members endpoint and bound to that connection’s `config.org`.
 *
 * A member can be in several: a contractor with two work addresses works for
 * two companies, and picking one would be a guess presented as a fact.
 *
 * The whole thing is materialised into `organisations` / `organisation_members`
 * (see the schema comment for why a view will not do), rebuilt whole by
 * `rebuildOrganisations` and incrementally by `refreshOrganisationsFor` when a
 * member's profile is recomputed. Both are grouped statements over the whole
 * workspace; neither loops over members.
 *
 * `employees` is the one column nothing here computes. A headcount comes from
 * a BYO enrichment provider or it does not exist, and a
 * number derived from member count would read exactly like a real one while
 * being wrong for every company whose community is not its payroll. The rebuild
 * preserves whatever is there and `recordOrganisationEnrichment` is the only
 * writer — called from the enrichment workflow, and from nowhere else.
 */

import {
  type Actor,
  type LinkSettings,
  type OrganisationLinkRow,
  organisationLegacyToFilter,
  percentChange,
  preciseIsoTimestamp,
  type SourceKind,
} from '@ocmgr/core';
import {
  anyEstimateDisproved,
  lockWorkspace,
  plannerSettings,
  requireGraphFence,
  schema,
  type TenantTx,
  withPlanRecovery,
} from '@ocmgr/db';
import { EnrichmentDomain } from '@ocmgr/enrichment-core';
import type { RecordEventInput } from '@ocmgr/events';
import { and, eq, inArray, or, type SQL, sql } from 'drizzle-orm';
import { NON_CONTRIBUTION_SQL } from './analytics-contribution.js';
import { chunk } from './chunk.js';
import { observationRetractedSql } from './crm-field-states.js';
import { csvCell } from './csv.js';
import { auditDecision } from './decision-audit.js';
import {
  erasedGuard,
  memberNotErasedSql,
  notErasedActivitySql,
  notErasedIdentitySql,
} from './erasedGuard.js';
import {
  BulkLimitError,
  InvalidCursorError,
  OrganisationNotFoundError,
  RequestRefusedError,
  TagNotFoundError,
} from './errors.js';
import { impactWeight, impactWindow } from './impact.js';
import { memberTimestamp } from './instant.js';
import { UUID } from './label-helpers.js';
import { organisationLinks } from './link-reads.js';
import { needsBoundedMemberLookup } from './member-plan-estimate.js';
import { migrationOrganisationAssertions } from './migration/organization-assertions.js';
import { corporateDomainSql, emailDomainSql } from './normalise.js';
import {
  resolveOrganisationKey,
  resolveOrganisationKeys,
} from './organisation-alias-resolution.js';
import {
  organisationReadySql,
  recentOrganisationActivity,
  staffOnlyOrganisationSql,
} from './organisation-community.js';
import { organisationCustomFields } from './organisation-custom-fields.js';
import {
  deleteAllOrphanedOrganisations,
  deleteOrphanedOrganisations,
  dissolvedEvents,
  dissolveOrphanedOrganisations,
  withOrphanSearchRecovery,
} from './organisation-dissolution.js';
import { organisationPredicate, organisationStaticFilter } from './organisation-filter.js';
import { recordOrganisationEvents } from './organisation-privacy.js';
import { organisationCommunitySample } from './organisation-send.js';
import {
  evaluateOrganisationSetsFor,
  organisationSetTagAvailabilityChanged,
} from './organisation-sets.js';
import { organisationTagsChanged } from './organisation-tags-changed.js';
import { organisationNameFromDomain } from './provenance.js';
import { clampLimit, decodeCursor, encodeCursor } from './query-helpers.js';
import {
  evaluateCoworkers,
  evaluateSegmentsFor,
  INLINE_MEMBER_LIMIT,
  markSegmentsStale,
} from './segment-membership.js';
import {
  getWorkspaceSettings,
  isOutsideCommunitySetSql,
  isTeamMemberSetSql,
  outsideCommunityFlagSql,
  teamFlagSql,
  type WorkspaceSettingsView,
} from './team-state.js';

const {
  memberProfiles,
  members,
  organisationMembers,
  organisationTags,
  organisations,
  tags: tagsTable,
} = schema;

/** Twelve weeks, in days: the growth window, and the one before it. */
const GROWTH_DAYS = 84;

// Share the same windows across rebuilds, incremental refreshes and live community reads.
// A transaction may already see imports committed after it began, so use the statement clock.
const growthCounts = sql`count(*) filter (
    where first_seen >= statement_timestamp() - interval '${sql.raw(String(GROWTH_DAYS))} days'
      and first_seen <= statement_timestamp()
  )::int as new12,
  count(*) filter (
    where first_seen >= statement_timestamp() - interval '${sql.raw(String(GROWTH_DAYS * 2))} days'
      and first_seen < statement_timestamp() - interval '${sql.raw(String(GROWTH_DAYS))} days'
  )::int as prev12`;

/** Connections created before GitHub membership evidence shipped keep the legacy rule. */
const LEGACY_GITHUB_ORG_BEFORE = '2026-11-14T00:00:00Z';

/**
 * Every (member, organisation-key) the graph implies, as SQL.
 *
 * `scope` narrows it to a set of members for the incremental refresh; `null` is
 * the whole workspace. Only *active* members are in it — a tombstone's
 * identities live on its survivor, and counting both would double every
 * merged person. A GitHub connection also reads outside stargazers and authors,
 * so its org config is not membership: only the members endpoint observation
 * establishes that relationship. Until a connection completes its
 * first evidence-producing members walk, retain its legacy config.org rule so
 * background recomputes cannot dissolve real companies during an upgrade —
 * but only for a connection that predates membership evidence. A connection
 * made since then, especially a webhook-only one that never walks members,
 * would otherwise count every author and commenter as an organisation member.
 * An erased person's GitHub account that an erasure redacted
 * on a live member (`twinIdentityIds`) restates nothing: its
 * addresses are already gone, and its org membership goes with them.
 *
 * Current derivation leaves out an address its CRM source has explicitly
 * cleared on an opted-in connection, the same projection the golden record uses,
 * or a member's domain would outlive the profile it came from. `before` asks
 * what was already true then, so it reads the history as it stands.
 */
function rawDerivationSql(scope: readonly string[] | null, before?: string) {
  // An exclusion can refresh a whole company. Bind the scope as one array:
  // it appears in both branches and can exceed PostgreSQL's parameter limit.
  const memberScope =
    scope === null ? sql`` : sql`and i.member_id = any(${sql.param([...scope])}::uuid[])`;
  const domain = emailDomainSql(sql`o.value_norm`);
  return sql`
    select i.member_id,
           'domain:' || ${domain} as key,
           'email_domain' as kind,
           ${domain} as domain,
           null::text as github_login
    from observations o
    join identities i on i.id = o.identity_id
    join members m on m.id = i.member_id and m.status = 'active'
    where o.field in ('email', 'commit_email')
      and i.source_kind <> 'enrichment'
      and o.redacted_at is null
      ${before === undefined ? sql`` : sql`and o.observed_at < ${before}::timestamptz`}
      and o.value_norm like '%@%'
      and ${domain} is not null
      and ${domain} <> ''
      and ${corporateDomainSql(domain)}
      ${before === undefined ? sql`and not ${observationRetractedSql(sql`o`)}` : sql``}
      ${memberScope}
    union
    select i.member_id,
           'github:' || lower(c.config->>'org') as key,
           'github_org' as kind,
           null::text as domain,
           lower(c.config->>'org') as github_login
    from identities i
    join connections c on c.id = i.connection_id
    join members m on m.id = i.member_id and m.status = 'active'
    where i.source_kind = 'github' and coalesce(c.config->>'org', '') <> ''
      and (
        ${
          before === undefined
            ? sql`(c.created_at < ${LEGACY_GITHUB_ORG_BEFORE}::timestamptz and not exists (select 1 from piece_store readiness
          where readiness.connection_id = c.id
            and readiness.key = 'github:membershipEvidenceOrg'
            and readiness.value = to_jsonb(lower(c.config->>'org'))))`
            : sql`false`
        }
        or exists (select 1 from observations membership
          where membership.identity_id = i.id
            and membership.field = 'github_org' and membership.verified
            and membership.redacted_at is null
            ${before === undefined ? sql`` : sql`and membership.observed_at < ${before}::timestamptz`}
            and membership.value_norm = lower(c.config->>'org'))
      )
      and not exists (select 1 from audit_events r
        where r.action = 'member.redacted' and r.subjects -> 'twinIdentityIds' ? i.id::text)
      ${memberScope}
  `;
}

/** Members whose current source evidence can restore an excluded key, including aliases. */
export async function organisationEvidenceMembers(tx: TenantTx, key: string): Promise<string[]> {
  const rows = await tx.execute<{ member_id: string }>(sql`
    select distinct d.member_id from (${rawDerivationSql(null)}) d
    where d.key = ${key} or d.key in (
      select alias_key from organisation_aliases where canonical_key = ${key} and removed_at is null
    )`);
  return rows.rows.map((row) => row.member_id);
}

/** Resolve links before grouping: a person on two aliases still counts once. */
export function derivationSql(scope: readonly string[] | null, before?: string) {
  return sql`select distinct d.member_id, k.key,
    case when k.key like 'domain:%' then 'email_domain' else 'github_org' end as kind,
    case when k.key like 'domain:%' then substring(k.key from 8) end as domain,
    case when k.key like 'github:%' then substring(k.key from 8) end as github_login
    from (${rawDerivationSql(scope, before)}) d
    left join organisation_aliases a on a.alias_key = d.key and a.removed_at is null
    cross join lateral (select coalesce(a.canonical_key, d.key) as key) k
    where ${memberNotErasedSql(sql`d.member_id`)}
      and not ${excludedOrganisationSql(sql`d.key`)}
      and not ${excludedOrganisationSql(sql`k.key`)}`;
}

/**
 * Current relationships backed by pre-period evidence, using the same domain,
 * GitHub-membership, erasure and alias rules as the real rebuild. Account age
 * and legacy config.org fallback cannot establish when a relationship existed.
 */
export function organisationRelationshipsBeforeSql(before: string) {
  return derivationSql(null, before);
}

export interface RebuildOrganisationsResult {
  organisations: number;
  memberships: number;
  /** Rows dropped because nobody is in them any more and nothing tags them. */
  removed: number;
}

/**
 * One organisation as the life-cycle topics see it.
 *
 * Exactly the attributes a sink's organisation subject can carry, minus the two
 * ids that cannot change — so "did anything a mapping sends change?" is one
 * comparison of two of these rather than a question asked per surface. `tags`
 * is flattened to a sorted string because the only thing anybody asks of it
 * here is whether it is the same as last time.
 */
/** Every snapshot attribute a segment filter's `organisation.*` fields read. */
const SEGMENT_READABLE = [
  'key',
  'kind',
  'name',
  'domain',
  'employees',
  'members',
  'first_seen',
  'last_seen',
  'tags',
] as const satisfies readonly (keyof OrganisationSnapshot)[];

interface OrganisationSnapshot {
  id: string;
  key: string;
  kind: string;
  name: string;
  domain: string | null;
  github_login: string | null;
  employees: number | null;
  members: number;
  activity_90d: number;
  first_seen: string | null;
  last_seen: string | null;
  tags: string;
}

/**
 * The attributes compared, in the order `changed` reports them.
 *
 * Keys of the organisation sink subject (`SINK_ORGANISATION_SUBJECT_FIELDS`)
 * and of the `organisation.updated` payload, which is the point: a subscriber
 * reading `changed` is reading field names it can look up in the same table it
 * maps from.
 */
const ORGANISATION_TRACKED = [
  'name',
  'kind',
  'domain',
  'github_login',
  'employees',
  'members',
  'activity_90d',
  'first_seen',
  'last_seen',
  'tags',
] as const;

/**
 * Read the organisations a rebuild is about to touch, or has just touched.
 *
 * `scope` is `null` for the whole workspace and `{keys, ids}` for the
 * incremental path — the organisations these members are being derived into
 * *and* the ones they were in before, which is the same set whose counts are
 * recomputed. Called twice per rebuild, before and after, and the difference is
 * what `organisation.updated` carries.
 */
async function organisationSnapshots(
  tx: TenantTx,
  scope: { keys: ReadonlySet<string>; ids: ReadonlySet<string> } | null,
): Promise<Map<string, OrganisationSnapshot>> {
  const out = new Map<string, OrganisationSnapshot>();
  if (scope !== null && scope.keys.size === 0 && scope.ids.size === 0) return out;
  const where =
    scope === null
      ? sql`true`
      : sql`(${sql.join(
          [
            scope.keys.size === 0
              ? sql`false`
              : sql`o.key = any(${sql.param([...scope.keys])}::text[])`,
            scope.ids.size === 0
              ? sql`false`
              : sql`o.id = any(${sql.param([...scope.ids])}::uuid[])`,
          ],
          sql` or `,
        )})`;
  const rows = await tx.execute<{
    id: string;
    key: string;
    kind: string;
    name: string;
    domain: string | null;
    github_login: string | null;
    employees: number | null;
    members: number;
    activity_90d: number;
    first_seen: Date | string | null;
    last_seen: Date | string | null;
    tags: string;
  }>(sql`
    select o.id, o.key, o.kind, o.name, o.domain, o.github_login, o.employees,
           o.member_count as members, o.activity_90d, o.first_seen, o.last_seen,
           coalesce((select string_agg(t.name, ',' order by lower(t.name))
                       from ${organisationTags} ot join ${tagsTable} t on t.id = ot.tag_id
                      where ot.organisation_id = o.id and t.deleted_at is null), '') as tags
    from ${organisations} o
    where ${where}
  `);
  for (const row of rows.rows) {
    out.set(row.id, {
      ...row,
      first_seen: iso(row.first_seen) ?? null,
      last_seen: iso(row.last_seen) ?? null,
    });
  }
  return out;
}

/**
 * Rebuild the aggregate.
 *
 * `scope` is a list of member ids for the incremental path and `'all'` for the
 * job. The incremental path rewrites only those members' memberships and then
 * recounts the organisations they touched — before *and* after, so a member who
 * left Acme decrements Acme as well as incrementing wherever they went.
 */
export interface RebuildOrganisationsOptions {
  /** profile.derived only: shared graph, derived mutex and locked active members. */
  sharedDerived?: boolean;
  /**
   * Re-evaluate segment membership for the members whose organisations moved.
   * Default true.
   *
   * `recomputeProfiles` passes `false`: it calls `refreshOrganisationsFor` once
   * per hundred-member slice and then evaluates the whole pass once at the end,
   * collecting coworkers in `coworkers` so that the final evaluation reaches
   * people outside the profile pass's own scope, against the segments an
   * employer can move.
   */
  evaluateSegments?: boolean;
  /**
   * Accumulator for a caller that evaluates once after several batches: the
   * active members of every organisation that moved, other than the scope.
   */
  coworkers?: Set<string>;
  /** The subset whose employer was renamed, so searches can change too. */
  renamedCoworkers?: Set<string>;
  /** Alias decisions precede the snapshots, so the attribute diff cannot see them. */
  aliasChangedKeys?: readonly string[];
  /** Collect the lifecycle topics written inside a preview savepoint. */
  eventTopics?: Set<string> | undefined;
  /** Historical imports derive organizations without announcing old facts. */
  historical?: boolean;
}

type OrganisationJoinSettings = { jit: string; nestloop: string };

async function organisationJoinSettings(
  tx: TenantTx,
): Promise<OrganisationJoinSettings | undefined> {
  return plannerSettings(tx);
}

/** One statement under proven join recovery; `previous` is read once per rebuild. */
async function executeOrganisationJoin<
  Row extends Record<string, unknown> = Record<string, unknown>,
>(tx: TenantTx, query: SQL, previous: OrganisationJoinSettings | undefined) {
  return withPlanRecovery(
    tx,
    previous !== undefined && 'joins',
    () => tx.execute<Row>(query),
    previous ?? {},
  );
}

export async function rebuildOrganisations(
  tx: TenantTx,
  scope: readonly string[] | 'all' = 'all',
  options: RebuildOrganisationsOptions = {},
): Promise<RebuildOrganisationsResult> {
  if (options.sharedDerived && scope !== 'all') await requireGraphFence(tx, 'profile.derived');
  else await lockWorkspace(tx, 'exclusive', 'organisation.rebuild');
  let ids = scope === 'all' ? null : [...new Set(scope)];
  /** The members asked about, before the walk adds merged-away ancestors. */
  const requested = ids === null ? null : [...ids];
  if (ids !== null && ids.length === 0) {
    return { organisations: 0, memberships: 0, removed: 0 };
  }
  // Older installs may predate durable connector state. The same refresh
  // that protects their legacy memberships must also make collection eligible
  // for the normal poll sweep; existing clocks and paused choices stay intact.
  await tx.execute(sql`
    insert into piece_states(connection_id)
    select c.id from connections c
    where c.kind = 'github' and coalesce(c.config->>'org', '') <> ''
      and not exists (select 1 from piece_states s where s.connection_id = c.id)
    on conflict (workspace_id, connection_id) do nothing
  `);
  if (ids !== null) {
    // A merge refreshes the survivor's profile, but its predecessors may still
    // hold organisation memberships. Clear those in the same derivation and
    // recount as the survivor, so a company keeps its id and announces only
    // the final count. The indexed reverse walk also covers queued chains of
    // merges whose intermediate members never received a profile refresh.
    ids = (
      await tx.execute<{ id: string }>(sql`
        with recursive affected(id) as (
          select unnest(${sql.param(ids)}::uuid[])
          union
          select m.id from members m join affected a on m.merged_into = a.id
        )
        select id from affected
      `)
    ).rows.map((row) => row.id);
  }

  /*
   * The organisation life cycle, as events (ADR 0017, and ADR 0031's
   * organisation amendment). `organisation.created` for one that did not exist
   * before, `organisation.updated` for one whose attributes moved, and
   * `organisation.dissolved` for one that stopped being derived. Recorded at
   * the end, in one insert, inside this same transaction — a rebuild that rolls
   * back must not have announced anything.
   */
  const created: RecordEventInput[] = [];
  const lifecycle: RecordEventInput[] = [];

  // Organisations these members were in before, so a departure is recounted too.
  const touchedIds = new Set<string>();
  // Those an unfinished erasure was hiding (`organisationReadySql`): until this
  // rebuild, every segment read them as if they were not there.
  const hiddenIds = new Set<string>();
  if (ids !== null) {
    for (const slice of chunk(ids)) {
      const rows = await tx
        .select({
          id: organisationMembers.organisationId,
          hidden: organisationMembers.erasurePending,
        })
        .from(organisationMembers)
        .where(inArray(organisationMembers.memberId, slice));
      for (const r of rows) {
        touchedIds.add(r.id);
        if (r.hidden) hiddenIds.add(r.id);
      }
    }
  }

  // 1. The organisations themselves. Names are computed here rather than in SQL
  //    because "acme-labs.co.uk" → "Acme Labs" is display logic, and a display
  //    rule expressed twice is a display rule that disagrees with itself.
  // Member and identity statistics refresh independently. An unseen identity
  // estimate can repeat the email-observation join even when members are current.
  // Keep normal plans unless a bounded tenant witness disproves either estimate.
  const recoverDerivation =
    (await needsBoundedMemberLookup(tx)) ||
    (await underestimatedOrganisationRelation(tx, [schema.identities]));
  const derivationSettings = recoverDerivation ? await organisationJoinSettings(tx) : undefined;
  const derived = (
    await executeOrganisationJoin<{
      key: string;
      kind: string;
      domain: string | null;
      github_login: string | null;
    }>(
      tx,
      sql`
      select distinct key, kind, domain, github_login from (${derivationSql(ids)}) d
    `,
      derivationSettings,
    )
  ).rows;

  /*
   * What these organisations looked like before this rebuild ran.
   *
   * Taken here rather than at the top because the scope is the keys this
   * rebuild derives *and* the organisations these members were already in —
   * which is only known once `derived` is. A full rebuild snapshots every row,
   * because every row's twelve-week window and ninety-day count have moved.
   */
  const derivedKeys = new Set(derived.map((d) => d.key));
  const snapshotScope = ids === null ? null : { keys: derivedKeys, ids: touchedIds };
  const before = await organisationSnapshots(tx, snapshotScope);
  const eventSettings =
    options.historical || !before.size ? undefined : await getWorkspaceSettings(tx);
  const beforeRemoval = eventSettings?.eventsIncludePersonalData
    ? await organisationCommunitySample(tx, [...before.keys()], eventSettings)
    : undefined;

  for (const slice of chunk(derived, 200)) {
    if (slice.length === 0) continue;
    const values = sql.join(
      slice.map(
        (d) =>
          sql`(${d.key}, ${d.kind}, ${
            d.kind === 'github_org'
              ? (d.github_login ?? d.key)
              : organisationNameFromDomain(d.domain ?? d.key)
          }, ${d.domain}, ${d.github_login})`,
      ),
      sql`, `,
    );
    /*
     * `xmax = 0` is Postgres's own answer to "was this row inserted or
     * updated?" on an upsert, and it is why `organisation.created` can be a
     * first-seen event rather than a rebuild firing one per organisation every
     * night. A full `rebuildOrganisations` re-upserts every row it derives;
     * only the ones that did not exist come back with `inserted`.
     */
    const upserted = await tx.execute<{
      id: string;
      key: string;
      kind: string;
      name: string;
      domain: string | null;
      github_login: string | null;
      inserted: boolean;
    }>(sql`
      insert into ${organisations} (key, kind, name, domain, github_login)
      values ${values}
      on conflict (workspace_id, key) do update
        set kind = excluded.kind,
            name = excluded.name,
            domain = excluded.domain,
            github_login = excluded.github_login
      returning id, key, kind, name, domain, github_login, (xmax = 0) as inserted
    `);
    for (const row of upserted.rows) {
      if (row.inserted !== true) continue;
      created.push({
        topic: 'organisation.created',
        data: {
          organisation_id: row.id,
          key: row.key,
          kind: row.kind,
          name: row.name,
          domain: row.domain,
          github_login: row.github_login,
        },
      });
    }
  }

  // 2. The memberships, in one INSERT…SELECT. The scoped path clears only those
  //    members' rows first, so a domain somebody dropped stops counting.
  if (ids === null) {
    await tx.execute(sql`delete from ${organisationMembers}`);
  } else {
    for (const slice of chunk(ids)) {
      await tx.delete(organisationMembers).where(inArray(organisationMembers.memberId, slice));
    }
  }
  // Materialize the small derived relation before joining identity timestamps.
  // In a bulk import, inlining the UNION can produce a nested-loop plan that
  // repeatedly scans the workspace for each scoped member.
  const inserted = await executeOrganisationJoin(
    tx,
    sql`
    with derived as materialized (${derivationSql(ids)}),
    member_times as materialized (
      select i.member_id,min(i.first_seen) first_seen,max(i.last_seen) last_seen
      from identities i
      where ${ids === null ? sql`true` : sql`i.member_id = any(${sql.param(ids)}::uuid[])`}
      group by i.member_id
    )
    insert into ${organisationMembers} (organisation_id, member_id, first_seen, last_seen)
    select o.id, d.member_id, t.first_seen, t.last_seen
    from derived d
    join ${organisations} o on o.key = d.key
    join member_times t on t.member_id = d.member_id
    on conflict (workspace_id, organisation_id, member_id) do update
      set first_seen = excluded.first_seen, last_seen = excluded.last_seen
  `,
    derivationSettings,
  );

  // 3. The counts. One UPDATE…FROM over three grouped CTEs; `employees` is not
  //    in the SET list, which is how it survives a rebuild.
  //
  //    The incremental path narrows the UPDATE to the organisations these
  //    members left and the ones they joined; a full rebuild updates every row,
  //    because every row's twelve-week window has moved since the last one.
  const scopeCounts =
    ids === null
      ? sql``
      : sql`and (${sql.join(
          [
            derivedKeys.size === 0
              ? sql`false`
              : sql`o.key = any(${sql.param([...derivedKeys])}::text[])`,
            touchedIds.size === 0
              ? sql`false`
              : sql`o.id = any(${sql.param([...touchedIds])}::uuid[])`,
          ],
          sql` or `,
        )})`;
  // A small profile slice can recount a company spanning the whole workspace.
  // Its joins use the same base relations as the read aggregate below; recover
  // only when a bounded tenant-visible witness disproves their tiny estimates.
  const hasAffectedOrganisations =
    derivedKeys.size > 0 || touchedIds.size > 0 || (ids === null && before.size > 0);
  const recoverCounts =
    hasAffectedOrganisations &&
    (recoverDerivation || (await underestimatedOrganisationRelation(tx)));
  const countSettings = recoverCounts
    ? (derivationSettings ?? (await organisationJoinSettings(tx)))
    : undefined;
  const activityErasure = await notErasedActivitySql(tx, {
    memberId: sql`i.member_id`,
    identityId: sql`i.id`,
  });
  const recentActivity = recentOrganisationActivity(activityErasure);
  // A slice's companies, their memberships, accounts and each account's
  // ninety days, are read one probe at a time. Recovery turns nested loops
  // off, and as joins these became hash joins over every membership, account
  // and ninety days of activity in the workspace: for a three-person company,
  // 57k blocks and 1.4 s on 200k members and 2.2M events (113k blocks and
  // 4.6 s on average on the load-test cell). A lateral reference runs only as
  // a nested loop, so the probes stay on the organisation_members key,
  // identities_member_idx and activity_events_identity_occurred_idx whatever
  // recovery says: 49 blocks. A company of a fifth of the workspace costs one
  // probe per account, the plan ordinary statistics already choose for it
  // (486k buffer hits, about 0.5 s warm, against 2.5 s for the hash joins).
  // The full rebuild reads every row and keeps its hash joins.
  const accounts =
    ids === null
      ? sql`join identities i on i.member_id = om.member_id`
      : sql`cross join lateral (
          select i.id, i.member_id, i.workspace_id, i.source_kind, i.connection_id from identities i
          where i.workspace_id = om.workspace_id and i.member_id = om.member_id offset 0
        ) i`;
  const activity =
    ids === null
      ? sql`select om.organisation_id, count(*)::int as n
      from scoped om
      ${accounts}
      join activity_events a on a.identity_id = i.id
      where ${recentActivity}
      group by om.organisation_id`
      : sql`select om.organisation_id, sum(a.n)::int as n
      from scoped om
      ${accounts}
      cross join lateral (
        select count(*) as n from activity_events a
        where a.workspace_id = i.workspace_id and a.identity_id = i.id and ${recentActivity}
      ) a
      group by om.organisation_id`;
  await executeOrganisationJoin(
    tx,
    sql`
    with affected as materialized (
      select o.id, o.workspace_id from ${organisations} o where true ${scopeCounts}
    ), scoped as materialized (
      ${
        ids === null
          ? sql`select om.* from ${organisationMembers} om
      join affected x on x.id = om.organisation_id`
          : sql`select om.* from affected x cross join lateral (
        select om.* from ${organisationMembers} om
        where om.workspace_id = x.workspace_id and om.organisation_id = x.id offset 0
      ) om`
      }
    ), agg as (
      select om.organisation_id,
             count(*)::int as n,
             ${growthCounts},
             min(om.first_seen) as first_seen,
             max(om.last_seen) as last_seen
      from scoped om
      group by om.organisation_id
    ),
    src as (
      select organisation_id, jsonb_object_agg(source_kind, c) as counts
      from (
        select om.organisation_id, i.source_kind::text as source_kind,
               count(distinct om.member_id)::int as c
        from scoped om
        ${accounts}
        where not ${carrierIdentitySql(sql`i`)}
        group by 1, 2
      ) s
      group by organisation_id
    ),
    act as (${activity})
    update ${organisations} o
       set member_count = agg.n,
           new_members_12w = agg.new12,
           prev_members_12w = agg.prev12,
           first_seen = agg.first_seen,
           last_seen = agg.last_seen,
           source_counts = coalesce(src.counts, '{}'::jsonb),
           activity_90d = coalesce(act.n, 0),
           rebuilt_at = now()
      from agg
      left join src on src.organisation_id = agg.organisation_id
      left join act on act.organisation_id = agg.organisation_id
     where o.id = agg.organisation_id
       ${scopeCounts}
  `,
    countSettings,
  );

  // 4. Anything nobody is in any more, unless somebody tagged it — a tag is a
  //    person's own opinion and deleting it because a domain went quiet would
  //    lose work nobody asked us to lose.
  //
  //    So a tagged organisation is *kept at zero* rather than dissolved,
  //    and that is the answer on purpose: the row is still one
  //    this workspace decided to track, its id and key are still valid, and
  //    what a sink then sends is `organisation.updated` with `members: 0`
  //    rather than `organisation.dissolved`. Zero people from this community
  //    work there is a true sentence; a Company record whose key property was
  //    cleared because somebody had labelled it "customer" would not be.
  // An incremental refresh can orphan only companies these members left.
  // Unrelated cleanup belongs to a full rebuild; scanning the whole workspace
  // here would make one unaffiliated member's profile cost every company. The
  // other way a company becomes an orphan is its last protection going, and
  // `untagOrganisation` and `deleteTag` dissolve those themselves.
  //
  // The full rebuild's delete is the whole-workspace anti join the hourly sweep
  // runs, so it goes behind the sweep's estimate and witness. A
  // workspace with no organisations at all has nothing to delete and asks
  // nothing.
  const removed =
    ids === null && hasAffectedOrganisations
      ? await deleteAllOrphanedOrganisations(tx)
      : await deleteOrphanedOrganisations(tx, scopeCounts);

  /*
   * …and the survivors of that delete are the tagged ones, whose counts have to
   * be *said* to be zero.
   *
   * Step 3 is an UPDATE…FROM over a grouped `organisation_members`, so it
   * reaches an organisation somebody is still in and no other kind. A tagged
   * row that lost its last member is therefore left holding the fourteen it had
   * last month — and a row nobody corrects is the whole reason the life-cycle
   * topics exist. The diff below then has something to publish, and what
   * reaches a Company record is a community headcount of zero rather than
   * silence. `employees` is not in the SET list, for step 3's reason: a
   * provider's headcount is a fact about the company, not about our members.
   *
   * `source_counts` *is* in it, and it is the sixth derived count rather than a
   * seventh field. Step 3 writes it beside `member_count` from
   * the same grouped relation, so a row left holding `{"slack": 3}` under a
   * headcount of zero is `ocmgr organisations`, `list_organisations` and the
   * chips on the organisations screen saying both things at once. Zeroing five
   * counts and leaving the sixth is a row that contradicts itself.
   */
  //
  // Correlated, so an incremental refresh reads only its own organisations'
  // rows. An uncorrelated `NOT IN` would read every membership on every refresh,
  // and past hash_mem (about 210,000 memberships at the default
  // work_mem) Postgres stops hashing it and rescans the list per organisation.
  // The full rebuild's whole-workspace version goes behind the orphan delete's
  // guard instead (ADR 0039; organisation-zero-count-plans.test.ts).
  const zeroCounts = () =>
    tx.execute(sql`
    update ${organisations} o
       set member_count = 0, new_members_12w = 0, prev_members_12w = 0,
           activity_90d = 0, source_counts = '{}'::jsonb,
           first_seen = null, last_seen = null, rebuilt_at = now()
     where not exists (select 1 from ${organisationMembers} om
             where om.organisation_id = o.id)
       and (o.member_count <> 0 or o.new_members_12w <> 0 or o.prev_members_12w <> 0
            or o.activity_90d <> 0 or o.source_counts <> '{}'::jsonb
            or o.first_seen is not null or o.last_seen is not null)
       ${scopeCounts}
  `);
  if (ids === null && hasAffectedOrganisations) await withOrphanSearchRecovery(tx, zeroCounts);
  else await zeroCounts();

  /*
   * `organisation.dissolved`, one per row that stopped being derived.
   *
   * It is the delete above, said out loud. Nobody asked for it — the last
   * member left, or the derivation no longer produces it — and it matters
   * because a Company record somewhere else goes on claiming a community that
   * is not there until something tells it otherwise. A row created and removed
   * inside this same transaction is not announced twice: it never existed as
   * far as anything outside is concerned.
   */
  const born = new Set(created.map((e) => String(e.data.organisation_id ?? '')));
  lifecycle.push(...dissolvedEvents(removed.filter((row) => !born.has(row.id))));

  /*
   * `organisation.updated`, one per row whose attributes moved.
   *
   * The same snapshot query as `before`, taken after the counts and the
   * removals, so what is compared is the whole of what a mapping can send. A
   * rebuild that changed nothing publishes nothing: that is the property the
   * whole diff exists for, because `refreshOrganisationsFor` runs on every
   * profile recompute and an event per organisation per recompute would be a
   * CRM upsert per organisation per recompute.
   */
  const after = await organisationSnapshots(tx, snapshotScope);
  const liveAliasKeys = new Set(
    (
      await tx.execute<{ alias_key: string }>(
        sql`select alias_key from organisation_aliases where removed_at is null
          union select key as alias_key from organisation_exclusions where ended_at is null`,
      )
    ).rows.map((r) => r.alias_key),
  );
  for (const [id, now] of after) {
    if (liveAliasKeys.has(now.key)) continue;
    const was = before.get(id);
    if (was === undefined) continue;
    const changed: string[] = ORGANISATION_TRACKED.filter((field) => was[field] !== now[field]);
    if (options.aliasChangedKeys?.includes(now.key)) changed.push('aliases');
    if (changed.length === 0) continue;
    lifecycle.push({
      topic: 'organisation.updated',
      data: {
        organisation_id: id,
        key: now.key,
        kind: now.kind,
        name: now.name,
        domain: now.domain,
        github_login: now.github_login,
        changed,
        members: now.members,
        employees: now.employees,
      },
    });
  }

  if (!options.historical) {
    const recorded = await recordOrganisationEvents(
      tx,
      [...created, ...lifecycle],
      eventSettings,
      beforeRemoval,
    );
    if (options.eventTopics) for (const event of recorded) options.eventTopics.add(event.topic);
  }

  /*
   * An organisation is a thing a filter can name ("works at a company with more
   * than fifty people here"), so a member whose employer changed may have
   * entered or left a segment.
   *
   * The scope is the members of every organisation this rebuild touched, before
   * and after — the same set the counts were recomputed over — because a person
   * *joining* Acme can change whether somebody already in Acme matches. A full
   * rebuild has no bounded scope at all and marks the segments stale instead:
   * `segment.refresh` walks each one in ranges rather than this transaction
   * carrying the whole community.
   */
  if (options.evaluateSegments !== false || options.coworkers !== undefined) {
    if (ids === null) await markSegmentsStale(tx, { by: 'organisations.rebuild' });
    else {
      const scoped = new Set(requested ?? []);
      const coworkers = options.coworkers ?? new Set<string>();
      // Coworkers matter only where an organisation a filter can read moved:
      // a count, a first or last seen, a name, or the organisation appearing
      // or going. `touchedIds` names previous employers and the final
      // snapshots newly joined ones; of those, an organisation that came out
      // of this rebuild as it went in changes nobody's membership. Reading
      // its coworkers anyway would turn every profile write at a large employer
      // into a coworker scan, and past INLINE_MEMBER_LIMIT into marking every
      // filter segment stale, on each recompute of a backfill. One that was
      // hidden comes out unchanged and is still news to whoever was looked at
      // meanwhile.
      const renamed: string[] = [];
      const moved: string[] = [];
      for (const id of new Set([...touchedIds, ...after.keys(), ...before.keys()])) {
        const was = before.get(id);
        const now = after.get(id);
        if (was && now && was.name !== now.name) renamed.push(id);
        else if (
          !was ||
          !now ||
          hiddenIds.has(id) ||
          SEGMENT_READABLE.some((field) => was[field] !== now[field])
        )
          moved.push(id);
      }
      // Bound the two lookups separately: a large count change must neither
      // hide a rename nor send unrelated searches to the sweep.
      const renamedCoworkers = options.renamedCoworkers ?? new Set<string>();
      const collect = async (organisationIds: string[], target: Set<string>) => {
        for (const slice of chunk(organisationIds)) {
          // One extra id is enough to request the deferred refresh of the
          // segments a coworker can move. A large employer must not turn a
          // one-member profile write into an unbounded coworker read.
          if (target.size > INLINE_MEMBER_LIMIT) break;
          if (slice.length === 0) continue;
          // Active members only: the merged-away ancestors the walk above added
          // are nobody's coworkers.
          const rows = await tx
            .selectDistinct({ memberId: organisationMembers.memberId })
            .from(organisationMembers)
            .innerJoin(
              members,
              and(
                eq(members.workspaceId, organisationMembers.workspaceId),
                eq(members.id, organisationMembers.memberId),
              ),
            )
            .where(
              and(inArray(organisationMembers.organisationId, slice), eq(members.status, 'active')),
            )
            // The scope's own rows come back too and are not coworkers.
            .limit(INLINE_MEMBER_LIMIT + 1 + scoped.size);
          for (const row of rows) if (!scoped.has(row.memberId)) target.add(row.memberId);
        }
      };
      if (renamed.length) {
        await collect(renamed, renamedCoworkers);
        for (const id of renamedCoworkers) coworkers.add(id);
      }
      await collect(moved, coworkers);
      if (options.evaluateSegments !== false) {
        // The members asked about against every segment, always inline; their
        // coworkers only against the segments an employer can move, deferred
        // past the bound.
        await evaluateSegmentsFor(tx, [...scoped], { by: 'organisations.refresh' });
        await evaluateCoworkers(tx, coworkers, renamedCoworkers, { by: 'organisations.refresh' });
      }
    }
  }

  if (!options.historical)
    await evaluateOrganisationSetsFor(tx, [...new Set([...before.keys(), ...after.keys()])], {
      sharedDerived: options.sharedDerived,
    });
  return {
    organisations: derived.length,
    memberships: inserted.rowCount ?? 0,
    removed: removed.length,
  };
}

/** The incremental path, called after a profile recompute touches these members. */
export async function refreshOrganisationsFor(
  tx: TenantTx,
  memberIds: readonly string[],
  options: RebuildOrganisationsOptions = {},
): Promise<RebuildOrganisationsResult> {
  return rebuildOrganisations(tx, memberIds, options);
}

/**
 * Of these organisations, the ones nothing outside the product should hear
 * about: a live alias (ADR 0037), whose canonical organisation speaks for it,
 * and one only the workspace's own staff are in (ADR 0036), which no list
 * shows and no sink sends.
 */
async function unlistedOrganisationIds(tx: TenantTx, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const settings = await getWorkspaceSettings(tx);
  const rows = await tx.execute<{ id: string }>(sql`
    select o.id from ${organisations} o
    where o.id = any(${sql.param([...ids])}::uuid[])
      and (exists (select 1 from organisation_aliases a
                   where a.alias_key = o.key and a.removed_at is null)
           or ${excludedOrganisationSql(sql`o.key`)}
           or ${staffOnlyOrganisationSql(settings)})
  `);
  return new Set(rows.rows.map((row) => row.id));
}

/**
 * Headcount from a BYO enrichment provider. The only writer of `employees`,
 * never inferred from the number of community members at that employer.
 *
 * The guard is the reason this is a function rather than an UPDATE at the call
 * site: a provider answers about the person, and the domain it names is only
 * this organisation's headcount if the member it answered about is *already* a
 * member of it by the rules `derivationSql` applies. A domain the provider
 * volunteered, matching nothing we derived, writes nothing.
 *
 * It publishes `organisation.updated` with `changed: ['employees']` when, and
 * only when, the stored headcount actually moves — null to a number, or one
 * number to another — so a provider re-reporting the number already stored
 * sends nothing to a CRM. The rebuild cannot do it: `before` is read at the
 * start of a rebuild, so a headcount
 * written between two rebuilds is on both sides of that diff.
 * An organisation only the workspace's own staff are in is not announced, nor
 * one whose key is a live alias: neither is a company the product lists or a
 * sink sends (ADR 0036, ADR 0037).
 * Segment transitions are evaluated immediately after the headcount write.
 */
export async function recordOrganisationEnrichment(
  tx: TenantTx,
  input: { domain: string; memberId: string; employees: unknown },
): Promise<void> {
  await lockWorkspace(tx, 'exclusive', 'organisation.enrichment');
  if ((await erasedGuard(tx, [input.memberId], 'drop')).has(input.memberId)) return;
  const employees = Number(input.employees);
  if (!Number.isSafeInteger(employees) || employees <= 0) return;
  const domain = EnrichmentDomain.safeParse(input.domain).data;
  if (!domain) return;
  // IDNA can fold a Unicode spelling to plain ASCII. Walk this member's
  // memberships first and probe each organisation by key, even with stale estimates.
  const memberships = await tx.execute<{ id: string; domain: string }>(sql`
    select o.id, o.domain from organisation_members om
    cross join lateral (select id, domain from organisations
      where workspace_id = om.workspace_id and id = om.organisation_id and domain is not null offset 0) o
    where om.member_id = ${input.memberId}::uuid and not om.erasure_pending`);
  const matches = memberships.rows
    .filter((row) => EnrichmentDomain.safeParse(row.domain).data === domain)
    .map((row) => row.id);
  if (!matches.length) return;
  const changed = await tx
    .update(organisations)
    .set({ employees })
    .where(
      and(
        sql`${organisations.id} = any(${sql.param(matches)}::uuid[])`,
        sql`${organisations.employees} is distinct from ${employees}`,
        sql`exists(select 1 from ${organisationMembers} om where om.organisation_id=${organisations.id} and om.member_id=${input.memberId} and not om.erasure_pending)`,
      ),
    )
    .returning({
      id: organisations.id,
      key: organisations.key,
      kind: organisations.kind,
      name: organisations.name,
      domain: organisations.domain,
      githubLogin: organisations.githubLogin,
      memberCount: organisations.memberCount,
      employees: organisations.employees,
    });
  if (changed.length === 0) return;
  const unlisted = await unlistedOrganisationIds(
    tx,
    changed.map((row) => row.id),
  );
  await recordOrganisationEvents(
    tx,
    changed
      .filter((row) => !unlisted.has(row.id))
      .map((row) => ({
        topic: 'organisation.updated',
        data: {
          organisation_id: row.id,
          key: row.key,
          kind: row.kind,
          name: row.name,
          domain: row.domain,
          github_login: row.githubLogin,
          changed: ['employees'],
          members: row.memberCount,
          employees: row.employees,
        },
      })),
  );
  // Enrichment writes headcount after its fragments recompute the profile.
  // Every coworker's company-size predicate now needs the final headcount,
  // with the same bounded/deferred evaluation as other organisation changes.
  const affected = await tx
    .selectDistinct({ memberId: organisationMembers.memberId })
    .from(organisationMembers)
    .where(
      inArray(
        organisationMembers.organisationId,
        changed.map((row) => row.id),
      ),
    )
    .limit(INLINE_MEMBER_LIMIT + 1);
  await evaluateSegmentsFor(
    tx,
    affected.map((row) => row.memberId),
    {
      by: 'organisation.enrichment',
    },
  );
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export { organisationKeyOf } from './organisation-key.js';

export const ORGANISATION_SORTS = [
  'members',
  'growth',
  'activity',
  'name',
  'impact',
  'warming',
] as const;
export type OrganisationSort = (typeof ORGANISATION_SORTS)[number];

/** Quiet takes precedence over the other engagement thresholds. */
export const ORGANISATION_ENGAGEMENT = {
  minimumActive: 2,
  minimumShare: 0.1,
  minimumChange: 2,
  warmingRatio: 1.25,
  coolingRatio: 0.8,
} as const;
export type OrganisationEngagement = 'warming' | 'active' | 'cooling' | 'quiet';

export function organisationEngagement(a: number, p: number, m: number): OrganisationEngagement {
  const cut = ORGANISATION_ENGAGEMENT;
  if (a < Math.max(cut.minimumActive, Math.ceil(cut.minimumShare * m))) return 'quiet';
  if (a - p >= cut.minimumChange && a >= cut.warmingRatio * p) return 'warming';
  if (p - a >= cut.minimumChange && a <= cut.coolingRatio * p) return 'cooling';
  return 'active';
}

function warmingSql(): SQL {
  const cut = ORGANISATION_ENGAGEMENT;
  return sql`o.active_members_90d >= greatest(${cut.minimumActive}, ceil(${cut.minimumShare}::numeric * o.member_count))
    and o.active_members_90d - o.active_members_prev_90d >= ${cut.minimumChange}
    and o.active_members_90d >= ${cut.warmingRatio}::numeric * o.active_members_prev_90d`;
}

type WarmingCursor = { delta: number; active: number; name: string; id: string };
function warmingCursor(cursor: string | undefined): WarmingCursor | undefined {
  if (cursor === undefined) return undefined;
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (
      !Number.isSafeInteger(value.delta) ||
      Math.abs(value.delta) > 2147483647 ||
      !Number.isSafeInteger(value.active) ||
      value.active < 0 ||
      value.active > 2147483647 ||
      typeof value.name !== 'string' ||
      typeof value.id !== 'string' ||
      !UUID.test(value.id)
    )
      throw new Error('tuple');
    return value;
  } catch {
    throw new InvalidCursorError(cursor);
  }
}

/** One grouped contribution read, including all accounts but counting each person once.
 * The selected relation carries the existing filters and community recount. */
function withOrganisationActivity(
  relation: SQL,
  settings: WorkspaceSettingsView | undefined,
  team: boolean | undefined,
  erasure: SQL | undefined,
  predicate: SQL | undefined,
  scope: 'accounts' | 'single' | 'selection' | 'workspace',
): SQL {
  // A single organisation can carry its id through the aggregate without
  // multiplying events. Joining its members again afterwards can produce a
  // quadratic nested loop when its membership is much larger than average.
  // For broad lists, aggregate once per person before expanding memberships.
  const byOrganisation = scope === 'accounts' || scope === 'single';
  const group = byOrganisation ? sql`om.organisation_id, i.member_id` : sql`i.member_id`;
  const window = activityWindow(sql`interval '180 days'`).includes(sql`a.occurred_at`);
  const split = activityWindow(sql`interval '90 days'`).start;
  // Most of a community can belong to no organisation. Read activity only for
  // people who can appear in the result, on the full list too.
  const selectedPeople = byOrganisation
    ? sql``
    : sql`and m.id in (select sm.member_id from organisation_members sm
        ${scope === 'selection' ? sql`join selected so on so.id = sm.organisation_id` : sql``})`;
  const people = byOrganisation
    ? sql`from selected o join organisation_members om on om.organisation_id = o.id
      join members m on m.id = om.member_id`
    : sql`from members m`;
  // Fence the account probes only for small selections or stale statistics.
  const accounts =
    scope === 'accounts'
      ? sql`cross join lateral (
        select i.id, i.member_id, i.workspace_id from identities i
        where i.workspace_id = m.workspace_id and i.member_id = m.id offset 0
      ) i
      cross join lateral (
        select a.occurred_at, a.type from activity_events a
        where a.workspace_id = i.workspace_id and a.identity_id = i.id
          and ${window}
        offset 0
      ) a`
      : sql`join identities i on i.member_id = m.id
      join activity_events a on a.identity_id = i.id and ${window}`;
  return sql`(
    with selected as materialized (select * from ${relation} o ${predicate ? sql`where ${predicate}` : sql``}),
    contributions as materialized (
      select ${group},
        bool_or(a.occurred_at >= ${split}) as recent,
        bool_or(a.occurred_at < ${split}) as previous
      ${people} ${accounts}
      where m.status = 'active' and a.type not in ${NON_CONTRIBUTION_SQL}
        ${selectedPeople}
        ${erasure ? sql`and ${erasure}` : sql``}
        ${team === false && settings ? sql`and not ${isOutsideCommunitySetSql(settings, sql`m.id`)}` : sql``}
      group by ${group}
    ), active as (
      select organisation_id,
        count(*) filter (where recent)::int as active_now,
        count(*) filter (where previous)::int as active_before
      from contributions c
      ${
        byOrganisation
          ? sql``
          : sql`join organisation_members om on om.member_id=c.member_id
        join selected o on o.id=om.organisation_id`
      }
      group by organisation_id
    )
    select o.*, coalesce(active.active_now, 0) as active_members_90d,
      coalesce(active.active_before, 0) as active_members_prev_90d
    from selected o left join active on active.organisation_id = o.id
  )`;
}

/** A bounded page reads twelve weeks together, with the same live team policy as its counts. */
async function organisationTrends(
  tx: TenantTx,
  ids: string[],
  settings: WorkspaceSettingsView,
): Promise<Map<string, number[]>> {
  if (ids.length === 0) return new Map();
  const rows = await tx.execute<{ organisation_id: string; trend: number[] }>(sql`
    with weeks as (select generate_series(
      date_trunc('week', now() at time zone 'UTC')::date - 77,
      date_trunc('week', now() at time zone 'UTC')::date, interval '1 week')::date as week),
    selected as (select unnest(${sql.param(ids)}::uuid[]) as id),
    community as (
      select w.organisation_id, w.week_start, count(distinct w.member_id)::int as active_members
      from analytics_private.organisation_activity_weeks w
      join selected s on s.id = w.organisation_id
      where not ${isOutsideCommunitySetSql(settings, sql`w.member_id`)}
      group by w.organisation_id, w.week_start
    )
    select s.id as organisation_id, array_agg(coalesce(w.active_members, 0) order by weeks.week) as trend
    from selected s cross join weeks
    left join community w
      on w.organisation_id = s.id and w.week_start = weeks.week
    group by s.id
  `);
  return new Map(rows.rows.map((r) => [r.organisation_id, r.trend]));
}

export interface ListOrganisationsOptions {
  organisationIds?: readonly string[];
  filter?: unknown;
  query?: string;
  /** Only organisations with at least this many members ("2 or more members"). */
  minMembers?: number;
  /** `false` drops `email_domain` rows whose domain is freemail — always true today. */
  corporateOnly?: boolean;
  tags?: readonly string[];
  /**
   * `false` counts the community only (ADR 0036, decision 7): every number on
   * a row — members, growth, per-source presence, ninety-day activity, first
   * and last seen — is recomputed over the organisation's members who are not
   * the workspace's own staff, and an organisation *only* staff are in (the
   * customer's own company, usually) is left out. Omitted means everybody,
   * which is the materialised row as the rebuild wrote it.
   */
  team?: boolean;
  sort?: OrganisationSort;
  limit?: number;
  cursor?: string;
}

export interface OrganisationView {
  hasLogo?: boolean;
  id: string;
  key: string;
  kind: 'email_domain' | 'github_org';
  name: string;
  domain?: string;
  githubLogin?: string;
  /** Only ever from enrichment. Absent means nobody has told us. */
  employees?: number;
  members: number;
  /** Members whose first_seen falls in the last twelve weeks. */
  growth12w: number;
  /** The change against the twelve weeks before, as a percentage; absent when there is no prior. */
  growthPercent?: number;
  /** `{"github": 12, "slack": 9}` — how many of them are on each source. */
  sources: Record<string, number>;
  activity90d: number;
  activeMembers90d: number;
  activeMembersPrev90d: number;
  activeTrend12w: number[];
  engagement: OrganisationEngagement;
  firstSeen?: string;
  lastSeen?: string;
  tags: string[];
}

export interface ListOrganisationsResult {
  organisations: OrganisationView[];
  total: number;
  limit: number;
  nextCursor?: string;
  sort: OrganisationSort;
  /** New organisations first seen this calendar month, for the header line. */
  newThisMonth: number;
  warmingCount: number;
}

interface OrgRow {
  [column: string]: unknown;
  id: string;
  key: string;
  kind: string;
  name: string;
  domain: string | null;
  github_login: string | null;
  employees: number | null;
  member_count: number;
  new_members_12w: number;
  prev_members_12w: number;
  activity_90d: number;
  source_counts: Record<string, number> | null;
  first_seen: Date | string | null;
  last_seen: Date | string | null;
  tag_names: string[] | null;
  active_members_90d?: number;
  active_members_prev_90d?: number;
}

function iso(v: Date | string | null): string | undefined {
  if (v === null) return undefined;
  return v instanceof Date ? v.toISOString() : new Date(v).toISOString();
}

function orgView(r: OrgRow, trend: number[] = Array(12).fill(0)): OrganisationView {
  const firstSeen = iso(r.first_seen);
  const lastSeen = iso(r.last_seen);
  const growthPercent = percentChange(r.new_members_12w, r.prev_members_12w);
  return {
    id: r.id,
    hasLogo: r.has_logo === true,
    key: r.key,
    kind: r.kind === 'github_org' ? 'github_org' : 'email_domain',
    name: r.name,
    ...(r.domain !== null ? { domain: r.domain } : {}),
    ...(r.github_login !== null ? { githubLogin: r.github_login } : {}),
    ...(r.employees !== null ? { employees: r.employees } : {}),
    members: r.member_count,
    growth12w: r.new_members_12w,
    // No prior joiners means no percentage — "+5 (+∞%)" is not a number a
    // person can act on, and "+5 (+100%)" would be a lie about the denominator.
    ...(growthPercent === null ? {} : { growthPercent }),
    sources: r.source_counts ?? {},
    activity90d: r.activity_90d,
    activeMembers90d: r.active_members_90d ?? 0,
    activeMembersPrev90d: r.active_members_prev_90d ?? 0,
    activeTrend12w: trend,
    engagement: organisationEngagement(
      r.active_members_90d ?? 0,
      r.active_members_prev_90d ?? 0,
      r.member_count,
    ),
    ...(firstSeen !== undefined ? { firstSeen } : {}),
    ...(lastSeen !== undefined ? { lastSeen } : {}),
    tags: r.tag_names ?? [],
  };
}

/**
 * The organisations relation a list or a detail reads, as SQL named `o`.
 *
 * With no team scope it is the materialised table itself. Scoped to the
 * community (`team: false`) it is the same columns recomputed — in one grouped
 * statement over `organisation_members`, never a query per row — from the
 * members who are not staff, with the same windows the rebuild uses
 * (`GROWTH_DAYS`, ninety days of activity). `all_members` keeps the unscoped
 * count beside it, so an organisation somebody tagged and nobody is in any
 * more (kept at zero on purpose) is still listed while one whose
 * only people are staff is not.
 *
 * `only` narrows it to one organisation by id, and it is applied to the
 * member subquery rather than after it: the organisation page
 * reads one row, and recounting every organisation in the workspace to show it
 * would charge a detail read the cost of a full list.
 */
function organisationsRelation(
  settings: WorkspaceSettingsView | undefined,
  team: boolean | undefined,
  only?: string,
  prefilter?: SQL,
  activityErasure?: SQL,
  boundedDetail = false,
): SQL {
  if (team !== false || settings === undefined) {
    return sql`(select o.*, o.member_count as all_members from ${organisations} o
      where ${organisationReadySql(sql`o.id`)} ${prefilter ? sql`and ${prefilter}` : sql``})`;
  }
  const community = sql`not ${isOutsideCommunitySetSql(settings, sql`omc.member_id`)}`;
  const recentActivity = recentOrganisationActivity(activityErasure);
  const oneMember = only === undefined ? sql`` : sql`and omc.organisation_id = ${only}::uuid`;
  const oneOrg = only === undefined ? sql`` : sql`and org.id = ${only}::uuid`;
  const accounts = boundedDetail
    ? sql`cross join lateral (
        select i.id, i.member_id, i.workspace_id, i.source_kind, i.connection_id from identities i
        where i.workspace_id = om_c.workspace_id and i.member_id = om_c.member_id offset 0
      ) i`
    : sql`join identities i on i.member_id = om_c.member_id`;
  return sql`(
    with ${
      prefilter
        ? sql`selected_organisations as materialized (
      select o.* from ${organisations} o where ${prefilter}
    ),`
        : sql``
    } om_c as (
      select ${boundedDetail ? sql`omc.workspace_id,` : sql``} omc.organisation_id, omc.member_id, omc.first_seen, omc.last_seen
      from ${organisationMembers} omc
      ${prefilter ? sql`join selected_organisations selected on selected.id = omc.organisation_id` : sql``}
      where ${community} ${oneMember}
    ),
    agg as (
      select organisation_id,
             count(*)::int as n,
             ${growthCounts},
             min(first_seen) as first_seen,
             max(last_seen) as last_seen
      from om_c group by organisation_id
    ),
    src as (
      select organisation_id, jsonb_object_agg(source_kind, c) as counts
      from (
        select om_c.organisation_id, i.source_kind::text as source_kind,
               count(distinct om_c.member_id)::int as c
        from om_c ${accounts}
        where not ${carrierIdentitySql(sql`i`)}
        group by 1, 2
      ) s
      group by organisation_id
    ),
    act as (
      select om_c.organisation_id, ${prefilter ? sql`sum(a.n)` : sql`count(*)`}::int as n
      from om_c
      ${accounts}
      ${
        boundedDetail
          ? sql`cross join lateral (
        select a.id from activity_events a
        where a.workspace_id = i.workspace_id and a.identity_id = i.id
          and ${recentActivity}
        offset 0
      ) a`
          : prefilter
            ? sql`cross join lateral (
        select count(*)::int as n from activity_events a
        where a.workspace_id = i.workspace_id and a.identity_id = i.id
          and ${recentActivity}
      ) a`
            : sql`join activity_events a on a.identity_id = i.id
      where ${recentActivity}`
      }
      group by om_c.organisation_id
    )
    select org.id, org.workspace_id, org.key, org.kind, org.name, org.domain, org.github_login,
           org.employees,
           coalesce(agg.n, 0) as member_count,
           coalesce(agg.new12, 0) as new_members_12w,
           coalesce(agg.prev12, 0) as prev_members_12w,
           coalesce(act.n, 0) as activity_90d,
           coalesce(src.counts, '{}'::jsonb) as source_counts,
           agg.first_seen, agg.last_seen,
           org.member_count as all_members
    from ${prefilter ? sql`selected_organisations` : organisations} org
    left join agg on agg.organisation_id = org.id
    left join src on src.organisation_id = org.id
    left join act on act.organisation_id = org.id
    where ${organisationReadySql(sql`org.id`)} and (coalesce(agg.n, 0) > 0 or org.member_count = 0) ${oneOrg}
  )`;
}

// Organisation and aggregate-relation statistics refresh independently. A
// near-empty estimate can repeat whole-tenant joins even when members are current.
async function underestimatedOrganisationRelation(
  tx: TenantTx,
  relations: readonly (
    | typeof organisations
    | typeof organisationMembers
    | typeof schema.identities
    | typeof schema.activityEvents
  )[] = [organisations, organisationMembers, schema.identities, schema.activityEvents],
): Promise<boolean> {
  // Same tenant-visible relation, without filter/cardinality distortion.
  // A bounded witness keeps genuinely empty or tiny tenants on normal plans.
  return anyEstimateDisproved(
    tx,
    relations.map((relation) => ({
      select: sql`select workspace_id from ${relation}`,
      label: 'organisation_relation_sample',
    })),
  );
}

async function listOrganisationsPage(
  tx: TenantTx,
  options: ListOrganisationsOptions = {},
  settingsIn?: WorkspaceSettingsView,
  pageSize?: number,
): Promise<ListOrganisationsResult> {
  const limit = pageSize ?? clampLimit(options.limit);
  const sort: OrganisationSort = options.sort ?? 'members';
  const after = sort === 'warming' ? warmingCursor(options.cursor) : undefined;
  const offset = sort === 'warming' ? 0 : decodeCursor(options.cursor);
  const settings = settingsIn ?? (await getWorkspaceSettings(tx));
  const activityErasure = await notErasedActivitySql(tx, {
    memberId: sql`i.member_id`,
    identityId: sql`i.id`,
  });

  const parts = [listedOrganisationSql(sql`o.key`)];
  let selection: SQL | undefined;
  if (options.organisationIds !== undefined) {
    const keys = await resolveOrganisationKeys(tx, options.organisationIds);
    selection = sql`(o.id::text = any(${sql.param(keys)}::text[]) or o.key = any(${sql.param(keys)}::text[]))`;
    parts.push(selection);
  }
  const filter = organisationLegacyToFilter(options);
  const predicate = await organisationPredicate(tx, filter);
  if (predicate) parts.push(predicate);
  const where = sql.join(parts, sql` and `);
  // Static conjuncts narrow the community recount; the complete predicate runs
  // after recounting but before either count or page reads contribution events.
  const staticFilter = organisationStaticFilter(filter);
  const staticWhere =
    staticFilter === filter ? predicate : await organisationPredicate(tx, staticFilter);
  const prefilter =
    selection && staticWhere ? sql`${selection} and (${staticWhere})` : (selection ?? staticWhere);
  const filtered = predicate !== null || selection !== undefined;
  const relation = organisationsRelation(
    settings,
    options.team,
    undefined,
    prefilter ?? undefined,
    activityErasure,
  );

  // Even name and member-count pages now compute live engagement for the
  // warming total. A newly imported event table can otherwise be scanned
  // once per account, even when the organisation totals are up to date.
  const recovery = await underestimatedOrganisationRelation(tx);
  const pageRows = await withPlanRecovery(tx, recovery && 'joins', async () => {
    // Only a filtered page can switch to account probes. Stop sizing
    // once the selection is too large, and never expose these estimates
    // as totals. The next statement can see a different snapshot.
    const sizing = filtered
      ? (
          await tx.execute<{ n: number; memberships: string; jit: string }>(sql`
        select count(*)::int as n, coalesce(sum(sample.member_count), 0)::bigint as memberships,
               current_setting('jit') as jit
        from (select o.member_count from ${relation} o where ${where} limit 501) sample
      `)
        ).rows[0]
      : undefined;
    const smallSelection =
      sizing !== undefined && sizing.n <= 500 && Number(sizing.memberships) <= 500;
    const smallCommunitySelection = options.team === false && prefilter != null && smallSelection;
    // The count needs no contribution windows. Read them once for the page
    // and its warming total, using account probes only for small selections.
    const pageRelation = withOrganisationActivity(
      relation,
      settings,
      options.team,
      activityErasure,
      where,
      smallSelection
        ? 'accounts'
        : sizing?.n === 1
          ? 'single'
          : filtered
            ? 'selection'
            : 'workspace',
    );

    const order =
      sort === 'warming'
        ? sql`(o.active_members_90d - o.active_members_prev_90d) desc, o.active_members_90d desc, o.name, o.id`
        : sort === 'impact'
          ? sql`impact_score desc, o.id`
          : sort === 'growth'
            ? sql`o.new_members_12w desc, o.member_count desc, o.name, o.id`
            : sort === 'activity'
              ? sql`o.activity_90d desc, o.member_count desc, o.name, o.id`
              : sort === 'name'
                ? sql`lower(o.name), o.id`
                : sql`o.member_count desc, o.name, o.id`;

    const scopedImpact = sort === 'impact' && smallSelection;
    const candidates = scopedImpact ? sql`impact_candidates` : sql`candidates`;
    const impactCte =
      sort === 'impact'
        ? sql`, impact_totals as materialized (
    select oi.organisation_id, sum(${impactWeight()}) as n
    from organisation_members oi
    ${scopedImpact ? sql`join impact_candidates ic on ic.id = oi.organisation_id` : sql``}
    join members im on im.id = oi.member_id and im.status = 'active'
    join identities ai on ai.member_id = oi.member_id
    ${
      scopedImpact
        ? sql`cross join lateral (
      select ae.type from activity_events ae
      where ae.workspace_id=ai.workspace_id and ae.identity_id=ai.id
        and ${impactWindow}
      offset 0
    ) ae`
        : sql`join activity_events ae on ae.identity_id = ai.id
      and ${impactWindow}`
    }
    where ${notErasedIdentitySql(sql`ai.id`)}
      ${options.team === false && settings ? sql`and not ${isOutsideCommunitySetSql(settings, sql`oi.member_id`)}` : sql``}
    group by oi.organisation_id
  )`
        : sql``;
    // RLS hides a selective text filter's true cardinality from the planner.
    // Its inflated estimates can spend far longer compiling this bounded page
    // than reading it. Broad pages keep the caller's configured JIT policy.
    // The sizing query captured this setting on this transaction, and no SQL
    // runs between it and this page. Already-disabled JIT needs no extra calls.
    return withPlanRecovery(
      tx,
      (smallCommunitySelection || scopedImpact) && 'jit',
      async () =>
        (
          await tx.execute<
            OrgRow & { warming_count: number; total: number; new_this_month: number }
          >(sql`
      with ${candidates} as materialized (select * from ${pageRelation} o)
      ${impactCte}, page as (
      select o.* ${sort === 'impact' ? sql`, coalesce(impact_totals.n, 0) as impact_score` : sql``}
      from ${candidates} o
      ${sort === 'impact' ? sql`left join impact_totals on impact_totals.organisation_id = o.id` : sql``}
      ${
        after
          ? sql`where (-(o.active_members_90d - o.active_members_prev_90d), -o.active_members_90d, o.name, o.id)
        > (${-after.delta}, ${-after.active}, ${after.name}, ${after.id}::uuid)`
          : sql``
      }
      order by ${order}
      limit ${sort === 'warming' ? limit + 1 : limit} offset ${offset}
      )
      select o.*, totals.total, totals.new_this_month, totals.warming_count, ${hasLogoSql(sql`o.key`, settings)} as has_logo,
             (select array_agg(t.name order by lower(t.name))
                from ${organisationTags} ot join ${tagsTable} t on t.id = ot.tag_id
               where ot.organisation_id = o.id and t.deleted_at is null) as tag_names
      from (select count(*)::int as total,
                   count(*) filter (where o.first_seen >= date_trunc('month', statement_timestamp())
                     and o.first_seen <= statement_timestamp())::int as new_this_month,
                   count(*) filter (where ${warmingSql()})::int as warming_count
            from ${candidates} o) totals
      left join page o on true
      order by ${order}
    `)
        ).rows,
      { jit: sizing?.jit },
    );
  });
  // A cursor beyond the last row still returns the full set's header.
  const header = pageRows[0];
  const total = header?.total ?? 0;
  const rows = pageRows.filter((row) => row.id !== null);
  const hasMore = sort === 'warming' ? rows.length > limit : offset + rows.length < total;
  const page = rows.slice(0, limit);
  const trends = await organisationTrends(
    tx,
    page.map((r) => r.id),
    settings,
  );
  const result: ListOrganisationsResult = {
    organisations: page.map((r) => orgView(r, trends.get(r.id))),
    total,
    limit,
    sort,
    newThisMonth: header?.new_this_month ?? 0,
    warmingCount: header?.warming_count ?? 0,
  };
  const last = page.at(-1);
  if (hasMore && last) {
    result.nextCursor =
      sort === 'warming'
        ? Buffer.from(
            JSON.stringify({
              delta: (last.active_members_90d ?? 0) - (last.active_members_prev_90d ?? 0),
              active: last.active_members_90d ?? 0,
              name: last.name,
              id: last.id,
            }),
          ).toString('base64url')
        : encodeCursor(offset + page.length);
  }
  return result;
}

export interface OrganisationMemberView {
  memberId: string;
  name?: string;
  handle?: string;
  title?: string;
  firstSeen?: string;
  lastSeen?: string;
  team: boolean;
}

export interface GetOrganisationResult extends OrganisationView {
  exclusion?: NonNullable<Awaited<ReturnType<typeof organisationExclusion>>>;
  customFields: Awaited<ReturnType<typeof organisationCustomFields>>;
  aliases: string[];
  sourceAssertions: import('./migration/organization-assertions.js').MigrationOrganisationAssertion[];
  /** Everybody in it, the workspace's own staff included. */
  members: number;
  /**
   * How many people `team` selected — the number `people` is a page of.
   *
   * Not the same as `members` whenever `team` is passed. Paging against
   * `members` would offer empty next pages because that total includes people
   * the filter removes.
   */
  peopleTotal: number;
  teamExcluded: number;
  /** One page of the people in it, most recently seen first. */
  people: OrganisationMemberView[];
  limit: number;
  nextCursor?: string;
  /**
   * The tracked links that brought its people in (ADR 0046), team left out
   * unless `team: true`. On the first page of people, only while links are on;
   * absent otherwise.
   */
  links?: OrganisationLinkRow[];
}

/** One organisation, by id or by key (`domain:acme.io`), with a page of its people. */
export async function getOrganisation(
  tx: TenantTx,
  organisation: string,
  options: { limit?: number; cursor?: string; team?: boolean; links?: LinkSettings } = {},
  settingsIn?: WorkspaceSettingsView,
): Promise<GetOrganisationResult> {
  const settings = settingsIn ?? (await getWorkspaceSettings(tx));
  const limit = clampLimit(options.limit);
  const offset = decodeCursor(options.cursor);
  const reference = await resolveOrganisationKey(tx, organisation);
  const exclusion = await organisationExclusion(tx, reference);
  // One logo needs at most two community members. Like the people page, keep
  // healthy address probes correlated and recover only on disproved estimates.
  const logoMemberIsTeam = await outsideCommunityFlagSql(tx, settings, sql`lm.member_id`);
  const read = (relation: SQL) =>
    tx.execute<OrgRow>(sql`
      select o.*, ${hasLogoSql(sql`o.key`, settings, logoMemberIsTeam)} as has_logo,
             (select array_agg(t.name order by lower(t.name))
                from ${organisationTags} ot join ${tagsTable} t on t.id = ot.tag_id
               where ot.organisation_id = o.id and t.deleted_at is null) as tag_names
      from ${relation} o
      where o.key = ${reference} or o.id::text = ${reference}
      limit 1
    `);
  // Headline counts always describe the community; team scopes only the people list.
  const [unscoped] = (await read(organisationsRelation(settings, undefined))).rows;
  if (unscoped === undefined) throw new OrganisationNotFoundError(organisation);
  const activityErasure = await notErasedActivitySql(tx, {
    memberId: sql`i.member_id`,
    identityId: sql`i.id`,
  });
  // A single organisation may contain the whole tenant. Its scoped recount
  // still needs bounded account/event probes when these relations were
  // ingested after ANALYZE; healthy details retain their ordinary joins.
  const boundedDetail = await underestimatedOrganisationRelation(tx, [
    organisationMembers,
    schema.identities,
    schema.activityEvents,
  ]);
  const row = (
    await read(
      organisationsRelation(
        settings,
        false,
        unscoped.id,
        undefined,
        activityErasure,
        boundedDetail,
      ),
    )
  ).rows[0] ?? {
    ...unscoped,
    member_count: 0,
    new_members_12w: 0,
    prev_members_12w: 0,
    activity_90d: 0,
    source_counts: {},
    first_seen: null,
    last_seen: null,
  };

  const teamFilter =
    options.team === false
      ? sql`and not ${isOutsideCommunitySetSql(settings, sql`om.member_id`)}`
      : options.team === true
        ? sql`and ${isTeamMemberSetSql(settings, sql`om.member_id`)}`
        : sql``;

  // The page's own total, so a `team` filter cannot offer a page that is not
  // there. Skipped when there is no filter, because `member_count` is already
  // exactly this number and the rebuild keeps it current.
  const peopleCounts =
    options.team === undefined
      ? undefined
      : (
          await tx.execute<{ n: number; team_excluded: number }>(sql`
      select count(*) filter (where ${options.team === false ? sql`not ${isOutsideCommunitySetSql(settings, sql`om.member_id`)}` : isTeamMemberSetSql(settings, sql`om.member_id`)})::int as n,
        count(*) filter (where ${isTeamMemberSetSql(settings, sql`om.member_id`)})::int as team_excluded
      from ${organisationMembers} om
      join members m on m.id = om.member_id and m.status = 'active'
      where om.organisation_id = ${row.id} and ${memberNotErasedSql(sql`m.id`)}
    `)
        ).rows[0];
  const peopleTotal = options.team === undefined ? unscoped.member_count : (peopleCounts?.n ?? 0);

  const profiles = (await needsBoundedMemberLookup(tx))
    ? sql`left join lateral (select p.* from ${memberProfiles} p
        where p.workspace_id = om.workspace_id and p.member_id = om.member_id offset 0) p on true`
    : sql`left join ${memberProfiles} p on p.member_id = om.member_id`;
  const people = (
    await tx.execute<{
      member_id: string;
      name: string | null;
      handle: string | null;
      title: string | null;
      first_seen: string | null;
      last_seen: string | null;
      is_team: boolean;
    }>(sql`
      select om.member_id,
             p.attrs->>'name' as name,
             p.attrs->>'handle' as handle,
             p.attrs->>'title' as title,
             ${memberTimestamp(sql`om.first_seen`)} as first_seen, ${memberTimestamp(sql`om.last_seen`)} as last_seen,
             ${await teamFlagSql(tx, settings, sql`om.member_id`)} as is_team
      from ${organisationMembers} om
      ${profiles}
      where om.organisation_id = ${row.id} ${teamFilter}
      order by om.last_seen desc nulls last, om.member_id
      limit ${limit} offset ${offset}
    `)
  ).rows;

  const [active] = (
    await tx.execute<OrgRow>(
      sql`select o.* from ${withOrganisationActivity(
        sql`(select * from organisations where id = ${row.id}::uuid)`,
        settings,
        false,
        activityErasure,
        undefined,
        boundedDetail || unscoped.member_count <= 500 ? 'accounts' : 'single',
      )} o`,
    )
  ).rows;
  const trends = await organisationTrends(tx, [row.id], settings);
  const view = orgView(
    {
      ...row,
      active_members_90d: active?.active_members_90d ?? 0,
      active_members_prev_90d: active?.active_members_prev_90d ?? 0,
    },
    trends.get(row.id),
  );
  const result: GetOrganisationResult = {
    ...view,
    ...(exclusion ? { exclusion } : {}),
    aliases: (
      await tx.execute<{ alias_key: string }>(
        sql`select alias_key from organisation_aliases where canonical_key = ${view.key} and removed_at is null order by alias_key`,
      )
    ).rows.map((r) => r.alias_key),
    customFields: await organisationCustomFields(tx, view.id),
    sourceAssertions: await migrationOrganisationAssertions(tx, view.domain),
    peopleTotal,
    teamExcluded: options.team === false ? (peopleCounts?.team_excluded ?? 0) : 0,
    people: people.map((p) => ({
      memberId: p.member_id,
      ...(p.name !== null ? { name: maskEmailsIn(p.name) } : {}),
      ...(p.handle !== null ? { handle: maskEmailsIn(p.handle) } : {}),
      ...(p.title !== null ? { title: maskEmailsIn(p.title) } : {}),
      ...(p.first_seen !== null ? { firstSeen: preciseIsoTimestamp(p.first_seen) } : {}),
      ...(p.last_seen !== null ? { lastSeen: preciseIsoTimestamp(p.last_seen) } : {}),
      team: p.is_team,
    })),
    limit,
  };
  if (offset + people.length < peopleTotal && people.length > 0) {
    result.nextCursor = encodeCursor(offset + people.length);
  }
  // A rollup about the organisation, not the page: the first page carries it.
  if (options.links?.enabled && options.cursor === undefined) {
    const links = await organisationLinks(tx, view.id, options.links, {
      ...(options.team === true ? { team: true } : {}),
    });
    if (links) result.links = links;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Tags on organisations (ADR 0023, same tag rows as members)
// ---------------------------------------------------------------------------

async function organisationRow(tx: TenantTx, organisation: string) {
  const reference = await resolveOrganisationKey(tx, organisation);
  const [row] = await tx
    .select({ id: organisations.id, key: organisations.key, name: organisations.name })
    .from(organisations)
    .where(
      and(
        organisationReadySql(sql`${organisations.id}`),
        or(eq(organisations.key, reference), sql`${organisations.id}::text = ${reference}`),
      ),
    )
    .limit(1);
  if (row === undefined) throw new OrganisationNotFoundError(organisation);
  return row;
}

export interface TagOrganisationResult {
  organisationId: string;
  tagId: string;
  name: string;
  created: boolean;
}

/**
 * Apply a tag to an organisation, creating the tag if the name is new — the
 * same behaviour `tagMember` has, so a person does not have to know whether a
 * label exists before using it. The tag's `entity_types` gains `organization`
 * so `list_tags` can say what it may be put on.
 */
export async function tagOrganisation(
  tx: TenantTx,
  input: { organisation: string; tag: string; actor?: Actor; audit?: boolean },
): Promise<TagOrganisationResult> {
  organisationTagName(input.tag);
  await lockWorkspace(tx, 'exclusive', 'organisation.tag');
  const affected = new Set<string>();
  const { revived, ...result } = await applyOrganisationTag(tx, input, affected);
  if (revived) await organisationSetTagAvailabilityChanged(tx, result.tagId);
  await evaluateSegmentsFor(tx, [...affected], { by: 'organisation.tagged' });
  return result;
}

/**
 * The tag a caller named, refused when it is blank — `createTag`'s rule. The
 * schemas take `min(1)`, so "  " reaches here, and this path creates the tag
 * when the name is new: without trimming, it would store an empty tag name.
 */
function organisationTagName(tag: string): string {
  const name = tag.trim();
  if (name.length === 0) throw new RequestRefusedError('USAGE', 'a tag needs a name');
  return name;
}

/** `tagOrganisation` without the segment evaluation, which the bulk path does once. */
async function applyOrganisationTag(
  tx: TenantTx,
  input: { organisation: string; tag: string; actor?: Actor; audit?: boolean },
  affected: Set<string>,
): Promise<TagOrganisationResult & { revived: boolean }> {
  const name = organisationTagName(input.tag);
  const org = await organisationRow(tx, input.organisation);
  /*
   * Soft-deleted tags included, and revived, as `createTag` does: the name is
   * unique whether or not the row is deleted, so inserting a second one for a
   * label somebody deleted would cause a CONFLICT when putting it on a company.
   */
  const [existing] = await tx
    .select({
      id: tagsTable.id,
      name: tagsTable.name,
      entityTypes: tagsTable.entityTypes,
      deletedAt: tagsTable.deletedAt,
    })
    .from(tagsTable)
    .where(
      or(
        sql`lower(${tagsTable.name}) = lower(${name}::text)`,
        sql`${tagsTable.id}::text = ${name.toLowerCase()}`,
      ),
    )
    // The id first, as `findTagRow` decides it: a tag *named* like another
    // tag's id must not take its place.
    .orderBy(
      sql`(${tagsTable.id}::text = ${name.toLowerCase()}) desc`,
      sql`${tagsTable.deletedAt} is not null`,
    )
    .limit(1);
  // A uuid that names no tag is a stale or mistyped id, refused as
  // `tagMember` refuses it, not a new tag called that uuid.
  if (existing === undefined && UUID.test(name)) throw new TagNotFoundError(name);
  let tagId = existing?.id;
  let tagName = existing?.name ?? name;
  if (tagId === undefined) {
    const [created] = await tx
      .insert(tagsTable)
      .values({ name, entityTypes: ['organization'] })
      .returning({ id: tagsTable.id, name: tagsTable.name });
    tagId = created?.id as string;
    tagName = created?.name ?? name;
  } else if (
    existing?.deletedAt !== null ||
    !existing?.entityTypes.includes('organization') ||
    existing?.entityTypes.includes('organisation')
  ) {
    const entityTypes = [
      ...new Set(
        (existing?.entityTypes ?? []).map((type) =>
          type === 'organisation' ? 'organization' : type,
        ),
      ),
    ];
    await tx
      .update(tagsTable)
      .set({
        deletedAt: null,
        entityTypes: entityTypes.includes('organization')
          ? entityTypes
          : [...entityTypes, 'organization'],
        updatedAt: new Date(),
      })
      .where(eq(tagsTable.id, tagId));
  }
  const inserted = await tx
    .insert(organisationTags)
    .values({ organisationId: org.id, tagId })
    .onConflictDoNothing()
    .returning({ tagId: organisationTags.tagId });
  if (inserted.length > 0) {
    await organisationTagsChanged(tx, org.id, affected);
    // One row per change; the bulk form records its own (`tagOrganisations`).
    if (input.audit !== false)
      await auditDecision(
        tx,
        'organisation.tagged',
        { organisationId: org.id, tagId, name: tagName },
        input.actor !== undefined ? { actor: input.actor } : {},
      );
  }
  return {
    organisationId: org.id,
    tagId,
    name: tagName,
    revived: existing?.deletedAt != null,
    created: inserted.length > 0,
  };
}

export async function untagOrganisation(
  tx: TenantTx,
  input: { organisation: string; tag: string; actor?: Actor },
): Promise<Omit<TagOrganisationResult, 'tagId'> & { tagId: string | null; removed: boolean }> {
  await lockWorkspace(tx, 'exclusive', 'organisation.untag');
  const org = await organisationRow(tx, input.organisation);
  const name = input.tag.trim();
  const [tag] = await tx
    .select({ id: tagsTable.id, name: tagsTable.name })
    .from(tagsTable)
    .where(
      or(
        sql`lower(${tagsTable.name}) = lower(${name}::text)`,
        sql`${tagsTable.id}::text = ${name.toLowerCase()}`,
      ),
    )
    .orderBy(
      sql`(${tagsTable.id}::text = ${name.toLowerCase()}) desc`,
      sql`${tagsTable.deletedAt} is not null`,
    )
    .limit(1);
  if (tag === undefined) {
    return { organisationId: org.id, tagId: null, name, created: false, removed: false };
  }
  const removed = await tx
    .delete(organisationTags)
    .where(and(eq(organisationTags.organisationId, org.id), eq(organisationTags.tagId, tag.id)))
    .returning({ tagId: organisationTags.tagId });
  if (removed.length > 0) {
    await auditDecision(
      tx,
      'organisation.untagged',
      { organisationId: org.id, tagId: tag.id, name: tag.name },
      input.actor !== undefined ? { actor: input.actor } : {},
    );
    // The tag may have been all that kept a memberless company alive.
    await dissolveOrphanedOrganisations(tx, [org.id]);
    const affected = new Set<string>();
    await organisationTagsChanged(tx, org.id, affected);
    await evaluateSegmentsFor(tx, [...affected], { by: 'organisation.untagged' });
  }
  return {
    organisationId: org.id,
    tagId: tag.id,
    name: tag.name,
    created: false,
    removed: removed.length > 0,
  };
}

/**
 * Organisations a member belongs to, for the member page. `members` is the
 * community headcount, team and non-persons left out as on every other
 * organisation read (ADR 0036), not the materialised `member_count`.
 */
export async function organisationsForMember(
  tx: TenantTx,
  memberId: string,
): Promise<{ id: string; key: string; name: string; kind: string; members: number }[]> {
  const settings = await getWorkspaceSettings(tx);
  const community = sql<number>`(select count(*)::int from ${organisationMembers} omc
    where omc.organisation_id = ${organisations.id}
      and not ${isOutsideCommunitySetSql(settings, sql`omc.member_id`)})`;
  const rows = await tx
    .select({
      id: organisations.id,
      key: organisations.key,
      name: organisations.name,
      kind: organisations.kind,
      members: community,
    })
    .from(organisationMembers)
    .innerJoin(organisations, eq(organisations.id, organisationMembers.organisationId))
    .where(
      and(
        eq(organisationMembers.memberId, memberId),
        organisationReadySql(sql`${organisations.id}`),
      ),
    )
    .orderBy(
      sql`(${organisations.kind} = 'email_domain') desc`,
      sql`${community} desc`,
      organisations.name,
      organisations.id,
    );
  return rows;
}

export type { SourceKind };

/**
 * The organisations export's columns. The same renderer serves the CLI and the
 * MCP tool, so a spreadsheet an agent produced and one a person produced are
 * the same file — which is the only reason `csvCell` is shared rather than
 * re-implemented here.
 */
export const ORGANISATION_CSV_COLUMNS = [
  'key',
  'name',
  'kind',
  'domain',
  'github_login',
  'employees',
  'members',
  'growth_12w',
  'growth_percent',
  'activity_90d',
  'active_members_90d',
  'active_members_prev_90d',
  'engagement',
  'sources',
  'first_seen',
  'last_seen',
  'tags',
] as const;

export function organisationsToCsv(rows: readonly OrganisationView[]): string {
  const lines = [ORGANISATION_CSV_COLUMNS.join(',')];
  for (const o of rows) {
    const row: Record<(typeof ORGANISATION_CSV_COLUMNS)[number], unknown> = {
      key: o.key,
      name: o.name,
      kind: o.kind,
      domain: o.domain,
      github_login: o.githubLogin,
      // Empty, not zero: nobody has told us the headcount, and a 0 in a
      // spreadsheet column is a number somebody will sum.
      employees: o.employees,
      members: o.members,
      growth_12w: o.growth12w,
      growth_percent: o.growthPercent,
      activity_90d: o.activity90d,
      active_members_90d: o.activeMembers90d,
      active_members_prev_90d: o.activeMembersPrev90d,
      engagement: o.engagement,
      sources: Object.entries(o.sources)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([k, v]) => `${k}:${v}`),
      first_seen: o.firstSeen,
      last_seen: o.lastSeen,
      tags: o.tags,
    };
    lines.push(ORGANISATION_CSV_COLUMNS.map((c) => csvCell(row[c])).join(','));
  }
  return `${lines.join('\n')}\n`;
}

export { OrganisationNotFoundError } from './errors.js';

/** A bounded bulk assignment is one audited action, including unchanged rows. */
export async function tagOrganisations(
  tx: TenantTx,
  input: { organisations: readonly string[]; tag: string; actor?: Actor },
) {
  if (input.organisations.length > 500)
    throw new BulkLimitError(input.organisations.length, 500, 'tag_organisations');
  organisationTagName(input.tag);
  await lockWorkspace(tx, 'exclusive', 'organisation.tags');
  const ids = new Set<string>();
  const changed: string[] = [];
  const affected = new Set<string>();
  let revivedTagId: string | undefined;
  for (const key of input.organisations) {
    const row = await organisationRow(tx, key);
    if (ids.has(row.id)) continue;
    ids.add(row.id);
    // Each one that changed records its own `organisation.updated`; the bulk
    // form records its own audit row below.
    const result = await applyOrganisationTag(
      tx,
      { organisation: row.id, tag: input.tag, audit: false },
      affected,
    );
    if (result.created) changed.push(row.id);
    if (result.revived) revivedTagId = result.tagId;
  }
  // Evaluate once after the last assignment so a negated set never sees a partial batch.
  if (revivedTagId) await organisationSetTagAvailabilityChanged(tx, revivedTagId);
  const [audit] = await tx
    .insert(schema.auditEvents)
    .values({
      actorType: input.actor?.type ?? 'user',
      actorId: input.actor?.id ?? null,
      action: 'organisation.tagged_bulk',
      subjects: { organisationIds: [...ids] },
      after: { tag: input.tag, changed },
    })
    .returning({ id: schema.auditEvents.id });
  await evaluateSegmentsFor(tx, [...affected], { by: 'organisation.tagged' });
  return {
    organisationIds: [...ids],
    changed: changed.length,
    unchanged: ids.size - changed.length,
    auditId: audit?.id as string,
  };
}

/**
 * The list's own pages for a reader that walks all of them. Every page recounts
 * every matching organisation, so an export takes far fewer, larger ones than a
 * screen does.
 */
export const ORGANISATION_EXPORT_PAGE = 5_000;
export function listOrganisationsForExport(
  tx: TenantTx,
  options: ListOrganisationsOptions,
  pageSize: number,
) {
  return listOrganisationsPage(tx, options, undefined, pageSize);
}

export function listOrganisations(
  tx: TenantTx,
  options: NonNullable<Parameters<typeof listOrganisationsPage>[1]> = {},
  settingsIn?: WorkspaceSettingsView,
) {
  return boundPage(
    tx.workspaceId,
    'listOrganisations',
    { ...options, sort: options.sort ?? 'members' },
    (page) => listOrganisationsPage(tx, page, settingsIn),
  );
}
