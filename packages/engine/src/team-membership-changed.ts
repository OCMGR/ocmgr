/** Team changes also change the community count at each coworker's employer. */
import type { TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { evaluateOrganisationSetsFor, ORGANISATION_SET_INLINE_LIMIT } from './organisation-sets.js';
import { evaluateSegmentsFor, INLINE_MEMBER_LIMIT } from './segment-membership.js';
import { reconcileStaffOnlyCopies } from './sinks/organisation-cleanup.js';

/** Caller holds the workspace fence; all consequences commit with the team edit. */
export async function teamMembershipChanged(
  tx: TenantTx,
  memberIds: readonly string[],
  options: { deferredCoworkers?: Set<string> } = {},
) {
  if (memberIds.length === 0) return [];
  const dissolves = await reconcileStaffOnlyCopies(tx, { memberIds });
  const organisations = await tx.execute<{ id: string }>(sql`
    select distinct organisation_id as id from organisation_members
    where member_id = any(${sql.param([...memberIds])}::uuid[])
    limit ${ORGANISATION_SET_INLINE_LIMIT + 1}`);
  await evaluateOrganisationSetsFor(
    tx,
    organisations.rows.map((r) => r.id),
    { sharedDerived: options.deferredCoworkers !== undefined },
  );
  if (options.deferredCoworkers && options.deferredCoworkers.size > INLINE_MEMBER_LIMIT)
    return dissolves;
  const coworkers = await tx.execute<{ member_id: string }>(sql`
    select distinct om.member_id from organisation_members om
    where om.organisation_id in (
      select changed.organisation_id from organisation_members changed
      where changed.member_id = any(${sql.param([...memberIds])}::uuid[])
    ) and not (om.member_id = any(${sql.param([...memberIds])}::uuid[]))
    limit ${INLINE_MEMBER_LIMIT + 1}
  `);
  if (options.deferredCoworkers) {
    for (const row of coworkers.rows) options.deferredCoworkers.add(row.member_id);
    return dissolves;
  }
  await evaluateSegmentsFor(
    tx,
    coworkers.rows.map((row) => row.member_id),
    {
      by: 'team.changed',
      organisationOnly: true,
    },
  );
  return dissolves;
}
