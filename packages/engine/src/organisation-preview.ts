import type { TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { organisationKeyOf } from './organisation-key.js';
import { possibleSinkCopy } from './sinks/copy-evidence.js';

export const OrganisationChangeEffects = z.object({
  summary: z.string(),
  sinks: z.array(
    z.object({ id: z.uuid(), name: z.string(), enabled: z.boolean(), archived: z.boolean() }),
  ),
  eventTopics: z.array(z.string()),
});

/** Includes disabled and archived copy holders, which list_sinks deliberately omits.
 * Match sinksHoldingOrganisationCopies: an attempted delivery may have reached the CRM.
 */
export async function organisationChangeEffects(tx: TenantTx, keyOrId: string, alias = false) {
  keyOrId = organisationKeyOf(keyOrId);
  const sinks = await tx.execute<{
    id: string;
    name: string;
    enabled: boolean;
    archived: boolean;
  }>(sql`
    select s.id, s.name, s.enabled, s.deleted_at is not null as archived from sinks s
    where exists (select 1 from sink_deliveries d join organisations o on o.id = d.organisation_id
      where d.sink_id = s.id and (o.key = ${keyOrId} or o.id::text = ${keyOrId})
        and ${possibleSinkCopy('d')})
    order by s.name, s.id
  `);
  return {
    summary:
      'Existing CRM and warehouse copies will have their Datum key cleared and headcount set to 0, including copies at disabled and archived destinations. Connected event subscribers will be notified.' +
      (alias
        ? ' The canonical company’s records will be updated at subscribed, enabled destinations.'
        : ''),
    sinks: sinks.rows,
    eventTopics: alias
      ? ['organisation.dissolved', 'organisation.updated']
      : ['organisation.dissolved'],
  };
}
