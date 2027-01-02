/**
 * Which organisations may be sent somewhere by hand — to Slack as a card
 * (`send_organisation_card`) or to an agent (`send_organisation_to_agent`) —
 * and what a send is allowed to say about one.
 *
 * The rule is the organisation sink's (ADR 0036): a
 * send is a fact about *the community*, so the workspace's own staff are left
 * out of every count and every name, and an organisation that is not part of
 * the community is refused rather than sent:
 *
 * - one that dissolved is gone (`NOT_FOUND`): a derived row is deleted when
 *   nobody is in it and nothing protects it;
 * - one only the workspace's own staff are in is the customer's own company,
 *   which no list shows without `team: true` and no sink sends (`CONFLICT`);
 * - one an admin excluded is hidden from every community surface (`CONFLICT`).
 *
 * `sendableOrganisation` is the cheap half, the one a send runs under the
 * workspace lock beside its cooldown claim: a key lookup, one exclusion probe
 * and a staff-only probe that stops at the first member who is not staff. The
 * headcount (`communityHeadcount`) walks the whole membership and is read
 * outside the lock, once per card.
 */
import type { TenantTx } from '@ocmgr/db';
import { schema } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { chunk } from './chunk.js';
import { memberNotErasedSql } from './erasedGuard.js';
import { OrganisationNotFoundError, RequestRefusedError } from './errors.js';
import { resolveOrganisationKey } from './organisation-alias-resolution.js';
import { communityOrganisationsRelation, organisationReadySql } from './organisation-community.js';
import { excludedOrganisationSql } from './organisation-exclusion-state.js';
import { organisationKeyOf } from './organisation-key.js';
import { ORGANISATION_NAME_PERSONAL_AT_MOST } from './organisation-privacy-threshold.js';
import {
  getWorkspaceSettings,
  isOutsideCommunitySetSql,
  type WorkspaceSettingsView,
} from './team-state.js';

const { organisations } = schema;

/**
 * An organisation this small may be one person (a vanity domain becomes
 * "Ada Lovelace"), so its name is treated as personal data: an agent, an
 * `organisation.*` event and an organisation sink are told it only when the
 * workspace includes personal data in events (`organisation-privacy.ts`). Above
 * it, a company name is a fact about a company.
 */
export { ORGANISATION_NAME_PERSONAL_AT_MOST };

export interface SendableOrganisation {
  id: string;
  key: string;
  kind: string;
  name: string;
  domain: string | null;
  githubLogin: string | null;
  /** Only ever from BYO enrichment. */
  employees: number | null;
}

/**
 * Resolve an organisation by id or key (aliases followed, as `get_organisation`
 * does) and refuse one that may not be sent. Cheap enough to run under the
 * workspace lock; reads only.
 */
export async function sendableOrganisation(
  tx: TenantTx,
  organisation: string,
  settingsIn?: WorkspaceSettingsView,
): Promise<SendableOrganisation> {
  const reference = await resolveOrganisationKey(tx, organisation);
  const [row] = (
    await tx.execute<{
      id: string;
      key: string;
      kind: string;
      name: string;
      domain: string | null;
      github_login: string | null;
      employees: number | null;
      excluded: boolean;
    }>(sql`
      select o.id, o.key, o.kind, o.name, o.domain, o.github_login, o.employees,
             ${excludedOrganisationSql(sql`o.key`)} as excluded
      from ${organisations} o
      where (o.key = ${organisationKeyOf(reference)} or o.id::text = ${reference})
        and ${organisationReadySql(sql`o.id`)}
      limit 1
    `)
  ).rows;
  if (row === undefined) throw new OrganisationNotFoundError(organisation);
  if (row.excluded)
    throw new RequestRefusedError(
      'CONFLICT',
      // The caller's own reference, never the stored name: an excluded
      // organisation can be one person's vanity domain, and this message
      // reaches agents whatever their privacy mode (ADR 0047).
      `Organisation ${organisation} is excluded from this community's organisations, so it is not sent anywhere.`,
      'Restore it with restore_organisation (CLI: `ocmgr organisations restore`) first, if that was a mistake.',
    );
  const settings = settingsIn ?? (await getWorkspaceSettings(tx));
  /*
   * `staffOnlyOrganisationSql`, with the probe that ends early first: almost
   * every organisation has a member who is not staff, and finding one answers
   * the question without reading the rest of a company that may hold the whole
   * tenant.
   */
  const team = (member: SQL) => isOutsideCommunitySetSql(settings, member);
  const [probe] = (
    await tx.execute<{ staff_only: boolean }>(sql`
      select (not exists (select 1 from organisation_members stc
                where stc.organisation_id = ${row.id}::uuid and not ${team(sql`stc.member_id`)})
          and exists (select 1 from organisation_members sto
                where sto.organisation_id = ${row.id}::uuid and ${team(sql`sto.member_id`)})) as staff_only
    `)
  ).rows;
  if (probe?.staff_only)
    throw new RequestRefusedError(
      'CONFLICT',
      `Only your own team is in organisation ${organisation}, so it is not part of the community and is not sent.`,
      'Team is decided by workspace_settings.team_domains and the reserved team tag.',
    );
  return {
    id: row.id,
    key: row.key,
    kind: row.kind,
    name: row.name,
    domain: row.domain,
    githubLogin: row.github_login,
    employees: row.employees,
  };
}

/** The community in it, staff left out, as the organisation sink counts it. Not cheap. */
export async function communityHeadcount(
  tx: TenantTx,
  organisationId: string,
  settings: WorkspaceSettingsView,
): Promise<number> {
  const relation = await communityOrganisationsRelation(tx, settings, [organisationId]);
  const [row] = (
    await tx.execute<{ member_count: number }>(
      sql`select o.member_count from ${relation} o where o.id = ${organisationId}::uuid`,
    )
  ).rows;
  return Number(row?.member_count ?? 0);
}

/**
 * Whether at most `k` live, unerased people who are not staff are in it: a
 * bounded probe (it reads at most `k + 1` of them), cheap enough for the lock.
 */
export async function communityAtMost(
  tx: TenantTx,
  organisationId: string,
  settings: WorkspaceSettingsView,
  k: number = ORGANISATION_NAME_PERSONAL_AT_MOST,
): Promise<boolean> {
  return (await communityAtMostAmong(tx, [organisationId], settings, k)).has(organisationId);
}

/**
 * `communityAtMost` for a page of organisations: the ones among `organisationIds`
 * with at most `k` people in the community. The same bounded probe per
 * organisation (it reads at most `k + 1` of each one's people), so a rebuild
 * announcing five hundred organisations does not walk five hundred memberships.
 * An id with nobody left in it (a dissolved row) is in the answer.
 */
export async function communityAtMostAmong(
  tx: TenantTx,
  organisationIds: readonly string[],
  settings: WorkspaceSettingsView,
  k: number = ORGANISATION_NAME_PERSONAL_AT_MOST,
): Promise<Set<string>> {
  const members = await organisationCommunitySample(tx, organisationIds, settings, k + 1);
  return new Set([...members].filter(([, sample]) => sample.length <= k).map(([id]) => id));
}

// The outer organisation is o. Stop as soon as the sample proves the threshold.
function communityMembersSql(settings: WorkspaceSettingsView) {
  return sql`select om.member_id from organisation_members om
        join members m on m.id = om.member_id and m.status = 'active'
        where om.organisation_id = o.id and ${organisationReadySql(sql`o.id`)}
          and not ${isOutsideCommunitySetSql(settings, sql`om.member_id`)}
          and ${memberNotErasedSql(sql`om.member_id`)}`;
}

/** Apply the renderer's community size rule without loading every organisation into memory. */
export function organisationExportableSql(settings: WorkspaceSettingsView) {
  return settings.eventsIncludePersonalData
    ? sql`true`
    : sql`exists (${communityMembersSql(settings)} offset ${ORGANISATION_NAME_PERSONAL_AT_MOST})`;
}

/** Bound each membership probe. A singleton identifies the subject of a personal event. */
export async function organisationCommunitySample(
  tx: TenantTx,
  organisationIds: readonly string[],
  settings: WorkspaceSettingsView,
  limit = ORGANISATION_NAME_PERSONAL_AT_MOST + 1,
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  for (const slice of chunk([...new Set(organisationIds)])) {
    const rows = await tx.execute<{ id: string; members: string[] }>(sql`
      select o.id, array(
        ${communityMembersSql(settings)}
        limit ${limit}
      ) as members from (values ${sql.join(
        slice.map((id) => sql`(${id}::uuid)`),
        sql`, `,
      )}) o(id)
    `);
    for (const row of rows.rows) out.set(row.id, row.members);
  }
  return out;
}
