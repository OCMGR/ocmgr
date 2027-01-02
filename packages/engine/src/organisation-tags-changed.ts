/**
 * An organisation's tags moved: say so, and collect its people for segments.
 *
 * `tags` is a field an organisation sink maps and `organisation.tags` one a
 * member filter reads, and nothing else would notice the change: a rebuild's
 * diff starts after the tag is already there, and the sweep re-walks a segment
 * only within the hour. Both single and bulk tag changes use this hook. The
 * people are bounded the way `recordOrganisationEnrichment`'s are.
 *
 * Its own module because `deleteTag` (labels.ts) takes tags off organisations
 * too, and organisations.ts already reaches labels.ts through the custom-field
 * module.
 */
import { schema, type TenantTx } from '@ocmgr/db';
import { eq, getTableColumns, sql } from 'drizzle-orm';
import { listedOrganisationSql } from './organisation-exclusion-state.js';
import { recordOrganisationEvents } from './organisation-privacy.js';
import { evaluateOrganisationSetsFor } from './organisation-sets.js';
import { INLINE_MEMBER_LIMIT } from './segment-membership.js';

const { organisationMembers, organisations } = schema;

export async function organisationTagsChanged(
  tx: TenantTx,
  organisationId: string,
  affected: Set<string>,
): Promise<void> {
  const [row] = await tx
    .select({
      ...getTableColumns(organisations),
      listed: listedOrganisationSql(sql`organisations.key`),
    })
    .from(organisations)
    .where(eq(organisations.id, organisationId));
  // Dissolved by the untag that called this: `organisation.dissolved` said so.
  if (row === undefined) return;
  if (row.listed)
    await recordOrganisationEvents(tx, [
      {
        topic: 'organisation.updated',
        data: {
          organisation_id: row.id,
          key: row.key,
          kind: row.kind,
          name: row.name,
          domain: row.domain,
          github_login: row.githubLogin,
          members: row.memberCount,
          employees: row.employees,
          changed: ['tags'],
        },
      },
    ]);
  await evaluateOrganisationSetsFor(tx, [organisationId]);
  if (affected.size > INLINE_MEMBER_LIMIT) return;
  const people = await tx
    .selectDistinct({ memberId: organisationMembers.memberId })
    .from(organisationMembers)
    .where(eq(organisationMembers.organisationId, organisationId))
    .limit(INLINE_MEMBER_LIMIT + 1);
  for (const person of people) affected.add(person.memberId);
}
