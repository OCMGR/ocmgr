import { createHash } from 'node:crypto';
import type { TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { staffOnlyOrganisationSql } from '../organisation-community.js';
import { canonicalJson } from '../segment-store.js';
import { getWorkspaceSettings } from '../team-state.js';
import { audience } from './activity-backfill.js';
import { organisationSinkPredicate, sinkPredicate } from './configuration.js';
import { memberBackfillPredicate, possibleSinkCopy } from './copy-evidence.js';
import { SinkFilter, type SinkRow } from './shared.js';

/** The walk also visits staff-only copies that may need cleanup. */
export async function organisationBackfillPredicate(tx: TenantTx, sink: SinkRow) {
  const predicate = await organisationSinkPredicate(tx, SinkFilter.parse(sink.filter));
  const staffOnly = staffOnlyOrganisationSql(await getWorkspaceSettings(tx));
  return sql`(${predicate} or (${staffOnly} and exists (
    select 1 from sink_deliveries d where d.sink_id = ${sink.id}::uuid
      and d.organisation_id = o.id and ${possibleSinkCopy('d')})))`;
}

/** Only reads. Starting a backfill already holds the sink row, so never
 * acquire the reconciliation mutex or a workspace lock here. */
export async function backfillScopeVersion(tx: TenantTx, sink: SinkRow) {
  const {
    id,
    subject,
    kind,
    connectionId,
    mapping,
    mappingVersion,
    filter,
    config,
    fields,
    topics,
  } = sink;
  const selection =
    subject === 'organisation'
      ? sql`select o.id from organisations o where ${await organisationBackfillPredicate(tx, sink)}`
      : sql`select m.id from members m left join member_profiles p on p.member_id = m.id
        where ${
          kind === 'analytics' || subject === 'activity'
            ? await audience(tx, sink)
            : memberBackfillPredicate(sink, await sinkPredicate(tx, SinkFilter.parse(filter)))
        }`;
  // Four exact numeric sums retain all 256 bits of each ID hash without
  // sorting or accumulating the audience in memory. Repeats add, never XOR.
  const sums = [1, 17, 33, 49].map(
    (start) => sql`
    sum(('x' || substr(digest, ${start}::int, 16))::bit(64)::bigint)::text as ${sql.identifier(`sum${start}`)}`,
  );
  const result = await tx.execute(sql`
    select count(*)::text as n, ${sql.join(sums, sql`, `)}
    from (select encode(sha256(uuid_send(id)), 'hex') as digest
      from (${selection}) selected offset 0) hashes`);
  return createHash('sha256')
    .update(
      canonicalJson({
        id,
        subject,
        kind,
        connectionId,
        mapping,
        mappingVersion,
        filter,
        config,
        fields,
        topics,
        audience: result.rows[0],
      }),
    )
    .digest('hex');
}
