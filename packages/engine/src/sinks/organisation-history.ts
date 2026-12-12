import type { TenantTx } from '@ocmgr/db';
import { loadSinkCatalogue, type SinkMapping, sinkMappingById } from '@ocmgr/pieces-host';
import { and, eq, sql } from 'drizzle-orm';
import { ORGANISATION_NAME_PERSONAL_AT_MOST } from '../organisation-privacy-threshold.js';
import { possibleSinkCopy } from './copy-evidence.js';
import { sinks } from './shared.js';

/**
 * Whether the far side may hold a one-person organisation's name: the latest
 * upsert this sink sent for it with anybody in it had at most
 * `ORGANISATION_NAME_PERSONAL_AT_MOST` people in the community, or an upsert
 * attempted since then (which may have reached it) did.
 *
 * A headcount of 0 says nothing about whose name it is — a tagged company
 * nobody is left at is upserted with `members: 0` and may have had fourteen —
 * so those are passed over for the one before. Read from
 * `organisation_headcount`, which the claim records on every organisation
 * upsert; a row sent before that column existed falls back to the headcount it
 * recorded in `sent_fields`, and one whose headcount the sink's field
 * allow-list kept out tells us nothing. Without an answer it is not personal:
 * blanking a real company's name in somebody's CRM on a guess is the wrong way
 * round.
 */
export async function lastSentOrganisationWasPersonal(
  tx: TenantTx,
  mapping: SinkMapping,
  sinkId: string,
  organisationId: string,
  beforeSequence: number,
): Promise<boolean> {
  const members = mapping.fields.find((f) => f.from.replace(/^\//, '') === 'members')?.to;
  // Filter out inconclusive rows before taking the newest decision. Repeated
  // backfills of a tagged, empty organisation can produce any number of them.
  const legacyCount = sql`d.sent_fields ->> ${members ?? null}::text`;
  const result = await tx.execute<{ personal: boolean }>(sql`
    select headcount <= ${ORGANISATION_NAME_PERSONAL_AT_MOST} as personal
    from (
      select d.sequence, d.status, coalesce(d.organisation_headcount,
        case when d.status = 'sent' and (${legacyCount}) ~ '^[0-9]{1,10}$'
          then (${legacyCount})::bigint end) as headcount
      from sink_deliveries d
      where d.sink_id = ${sinkId}::uuid and d.organisation_id = ${organisationId}::uuid
        and d.sequence < ${beforeSequence} and d.action = 'upsert' and ${possibleSinkCopy('d')}
    ) history
    where headcount > 0 and (status = 'sent' or headcount <= ${ORGANISATION_NAME_PERSONAL_AT_MOST})
    order by sequence desc limit 1
  `);
  return result.rows[0]?.personal ?? false;
}

// Mappings ship with the process. A graph edit can queue thousands of
// dissolutions inside one transaction, so read the catalogue only once.
let catalogue: ReturnType<typeof loadSinkCatalogue> | undefined;

/**
 * Clear local history as soon as a dissolution is owed, even if the remote
 * account is disconnected or already removed the record. Retain only the
 * mapped legacy count when the dedicated count column is missing: retries
 * still need to know which remote fields to clear.
 */
export async function scrubPersonalOrganisationReceipts(
  tx: TenantTx,
  sinkId: string,
  organisationId: string,
  beforeSequence: number,
) {
  const [sink] = await tx
    .select({ mapping: sinks.mapping })
    .from(sinks)
    .where(and(eq(sinks.id, sinkId), eq(sinks.subject, 'organisation')));
  if (!sink) return;
  catalogue ??= loadSinkCatalogue();
  const mapping = sinkMappingById(sink.mapping, catalogue);
  if (!(await lastSentOrganisationWasPersonal(tx, mapping, sinkId, organisationId, beforeSequence)))
    return;
  const members = mapping.fields.find((f) => f.from.replace(/^\//, '') === 'members')?.to;
  const legacyCount = sql`sent_fields ->> ${members ?? null}::text`;
  // Retain numeric evidence only. Lock even an empty pending receipt so its
  // completion and the later-dissolution check see the same commit order.
  await tx.execute(sql`
    update sink_deliveries set sent_fields = case
      when action = 'upsert' and status = 'sent' and organisation_headcount is null
        and (${legacyCount}) ~ '^[0-9]{1,10}$'
        then jsonb_build_object(${members ?? null}::text, (${legacyCount})::bigint)
      else '{}'::jsonb end
    where sink_id = ${sinkId}::uuid and organisation_id = ${organisationId}::uuid
      and sequence < ${beforeSequence}
  `);
}
