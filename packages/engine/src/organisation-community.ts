/**
 * Who an organisation is to the community, staff left out (ADR 0036).
 *
 * The materialised `organisations` row counts everybody derived into it,
 * staff included: it is a derivation over addresses. Every surface that shows
 * or sends an organisation as a fact about *the community* reads it through
 * here instead — an organisation sink's subject and filter, and the
 * enrichment headcount announcement.
 * Kept apart from `organisations.ts` so a sink renderer can read it without
 * importing the rebuild and everything that imports.
 */

import { schema, type TenantTx } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { activityWindow } from './activity-window.js';
import { RECORDED_MILESTONE_SQL } from './analytics-contribution.js';
import { notErasedActivitySql, notErasureTombstoneSql } from './erasedGuard.js';
import { organisationReadySql } from './organisation-erasure.js';
import { excludedOrganisationSql } from './organisation-exclusion-state.js';
import {
  getWorkspaceSettings,
  isOutsideCommunitySetSql,
  type WorkspaceSettingsView,
} from './team-state.js';

const { organisationMembers, organisations } = schema;

export { organisationReadySql } from './organisation-erasure.js';

/**
 * An activity `a` an organisation's ninety-day count includes. The rebuild, the
 * live lists, the sinks' recount and the saved sets all read this one, so a
 * company cannot show one number in Datum and another in a CRM. The window ends
 * now: an activity dated in the future has not happened yet.
 */
export function recentOrganisationActivity(activityErasure?: SQL): SQL {
  return sql`a.type not in ${RECORDED_MILESTONE_SQL}
    and ${activityWindow(sql`interval '90 days'`, sql`statement_timestamp()`).includes(sql`a.occurred_at`)}
    ${activityErasure ? sql`and ${activityErasure}` : sql``}`;
}

/**
 * `org` is an organisation only the workspace's own staff are in (ADR 0036): at
 * least one membership, and every one of them team. No list shows it unless
 * `team: true` is asked for, no organisation sink sends it, and a sink that
 * already holds it is sent `dissolve`.
 *
 * Read from the membership rows rather than from `member_count`, so a tagged
 * organisation kept at zero — no rows at all — is not staff-only:
 * it is a company somebody decided to track, with nobody in it.
 */
export function staffOnlyOrganisationSql(settings: WorkspaceSettingsView, org = sql`o`): SQL {
  return sql`(exists (select 1 from ${organisationMembers} sto
      where sto.organisation_id = ${org}.id and ${isOutsideCommunitySetSql(settings, sql`sto.member_id`)})
    and not exists (select 1 from ${organisationMembers} stc
      where stc.organisation_id = ${org}.id and not ${isOutsideCommunitySetSql(settings, sql`stc.member_id`)}))`;
}

/** Of these organisations, the ones only the workspace's staff are in. */
export async function staffOnlyOrganisationIds(
  tx: TenantTx,
  ids: readonly string[],
  settingsIn?: WorkspaceSettingsView,
): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const settings = settingsIn ?? (await getWorkspaceSettings(tx));
  const rows = await tx.execute<{ id: string }>(sql`
    select o.id from ${organisations} o
    where o.id = any(${sql.param([...new Set(ids)])}::uuid[]) and ${staffOnlyOrganisationSql(settings)}
  `);
  return new Set(rows.rows.map((row) => row.id));
}

/**
 * The organisations an organisation sink sees, as SQL a caller names `o`
 * (ADR 0036).
 *
 * The same columns as the table, with the staff left out of every count a
 * mapping can send or a sink filter can name: `member_count`, `activity_90d`,
 * `first_seen` and `last_seen` are recounted over the members who are not team
 * — for an organisation that has any staff in it. One with none keeps the
 * materialised row as the rebuild wrote it, which is the same numbers without
 * a recount. An organisation only staff are in is not in the relation at all:
 * it is not sent, and `enqueueSinkDeliveries` dissolves one a sink already
 * holds.
 *
 * `only` narrows every grouped read to those organisations, for a renderer
 * holding a page of ids; without it the staff and their recounts are worked
 * out once for the workspace, which is what a filter over every organisation
 * (a backfill walk) needs. Bounded sweep groups pass their candidate IDs.
 */
export async function communityOrganisationsRelation(
  tx: TenantTx,
  settings: WorkspaceSettingsView,
  only?: readonly string[],
): Promise<SQL> {
  const activityErasure = await notErasedActivitySql(tx);
  const scope = (column: SQL) =>
    only === undefined ? sql`true` : sql`${column} = any(${sql.param([...only])}::uuid[])`;
  const team = (member: SQL) => isOutsideCommunitySetSql(settings, member);
  return sql`(
    with staffed as materialized (
      select som.organisation_id from ${organisationMembers} som
      where ${scope(sql`som.organisation_id`)} and ${team(sql`som.member_id`)}
      group by som.organisation_id
    ), community as materialized (
      select cm.organisation_id, cm.member_id, cm.first_seen, cm.last_seen
      from ${organisationMembers} cm
      join staffed s on s.organisation_id = cm.organisation_id
      where ${scope(sql`cm.organisation_id`)} and not ${team(sql`cm.member_id`)}
    ), counts as (
      select organisation_id, count(*)::int as n,
             min(first_seen) as first_seen, max(last_seen) as last_seen
      from community group by organisation_id
    ), activity as (
      select c.organisation_id, count(*)::int as n
      from community c
      join ${schema.identities} i on i.member_id = c.member_id
      join ${schema.activityEvents} a on a.identity_id = i.id
      where ${recentOrganisationActivity(activityErasure)}
      group by c.organisation_id
    )
    select org.id, org.workspace_id, org.key, org.kind, org.name, org.domain,
           org.github_login, org.employees,
           case when s.organisation_id is null then org.member_count
                else coalesce(c.n, 0) end as member_count,
           case when s.organisation_id is null then org.activity_90d
                else coalesce(ac.n, 0) end as activity_90d,
           case when s.organisation_id is null then org.first_seen
                else c.first_seen end as first_seen,
           case when s.organisation_id is null then org.last_seen
                else c.last_seen end as last_seen
    from ${organisations} org
    left join staffed s on s.organisation_id = org.id
    left join counts c on c.organisation_id = org.id
    left join activity ac on ac.organisation_id = org.id
    where not ${excludedOrganisationSql(sql`org.key`)} and ${scope(sql`org.id`)} and (s.organisation_id is null or c.n > 0)
  )`;
}

/**
 * The rows `organisation.member_count` reads in a segment filter: a member's
 * organisations, each beside how many of its people are staff, so the field
 * is `og.member_count - coalesce(ogs.n, 0)` — the community at that company,
 * staff left out (ADR 0036). The staff counts are one grouped read per
 * statement, not one per member evaluated.
 *
 * Shaped as the `base` of the segment compiler's `existsCondition`: it ends in
 * a WHERE the comparison is appended to with `and`.
 */
export function communityOrganisationMembershipFrom(settings: WorkspaceSettingsView): SQL {
  return sql`with org_staff as materialized (
      select som.organisation_id, count(*)::int as n from ${organisationMembers} som
      where ${isOutsideCommunitySetSql(settings, sql`som.member_id`)}
      group by som.organisation_id
    )
    select 1 from ${organisationMembers} om
    join ${organisations} og on og.id = om.organisation_id
    left join org_staff ogs on ogs.organisation_id = og.id
    where om.member_id = m.id and ${organisationReadySql(sql`og.id`)}`;
}

/** The community count over {@link communityOrganisationMembershipFrom}'s rows. */
export const COMMUNITY_MEMBER_COUNT = sql`(og.member_count - coalesce(ogs.n, 0))`;

/** Logo eligibility is identical for discovery, presence flags and binary reads.
 * GitHub organisations still need a live community member: a protected empty
 * organisation must not refetch a sole erased member's logo.
 * The bounded non-staff count also excludes staff-only organisations.
 * A single-organisation reader can supply an adaptive team flag for lm.member_id;
 * workspace-wide callers keep the set predicate.
 */
export function logoEligibleOrganisationSql(
  settings: WorkspaceSettingsView,
  org = sql`o`,
  memberIsTeam = isOutsideCommunitySetSql(settings, sql`lm.member_id`),
): SQL {
  return sql`not ${excludedOrganisationSql(sql`${org}.key`)}
    and (select count(*) from (select 1 from organisation_members lm join members mm on mm.id = lm.member_id
      where lm.organisation_id = ${org}.id and mm.status = 'active'
        and ${notErasureTombstoneSql(sql`mm.id`)}
        and not ${memberIsTeam}
      limit case when ${org}.kind = 'github_org' then 1 else 2 end) logo_members) >=
      case when ${org}.kind = 'github_org' then 1 else 2 end`;
}
