/** Organisation cleanup can be committed by graph writers without loading the delivery runtime. */

import { randomUUID } from 'node:crypto';
import type { TenantTx } from '@ocmgr/db';
import { and, desc, eq, sql } from 'drizzle-orm';
import { staffOnlyOrganisationIds } from '../organisation-community.js';
import { possibleSinkCopy } from './copy-evidence.js';
import { type EnqueuedSinkDelivery, insertSinkDeliveries } from './queue.js';
import {
  SINK_ERASURE_CLOSED_ERROR,
  SINK_SWEEP_BATCH,
  SINK_SWEEP_LOCK_CLASS,
  sinkDeliveries,
  sinks,
} from './shared.js';

/**
 * Whether this sink's copy of an organisation is still a claim over there: the
 * latest delivery that reached (or may have reached) it is not a `dissolve`,
 * and no `dissolve` is already waiting. A company that stays staff-only
 * through ten more updates is dissolved once. A `dissolve` an owner closed counts
 * as one, with its attempts refunded or not: making another would be refused and
 * held all over again.
 */
export async function organisationCopyIsLive(
  tx: TenantTx,
  sinkId: string,
  organisationId: string,
): Promise<boolean> {
  const [latest] = await tx
    .select({ action: sinkDeliveries.action })
    .from(sinkDeliveries)
    .where(
      and(
        eq(sinkDeliveries.sinkId, sinkId),
        eq(sinkDeliveries.organisationId, organisationId),
        sql`(${possibleSinkCopy()}
             or (${sinkDeliveries.action} = 'dissolve' and (${sinkDeliveries.status} = 'pending'
               or ${sinkDeliveries.lastError} = ${SINK_ERASURE_CLOSED_ERROR})))`,
      ),
    )
    .orderBy(desc(sinkDeliveries.sequence))
    .limit(1);
  return latest !== undefined && latest.action !== 'dissolve';
}

/** Take before locking a sink row: delivery inserts need its foreign-key key-share lock. */
export async function lockSinkReconciliation(tx: TenantTx, sinkId: string): Promise<void> {
  await tx.execute(
    sql`select pg_catalog.pg_advisory_xact_lock(${SINK_SWEEP_LOCK_CLASS}, pg_catalog.hashtext(${sinkId}))`,
  );
}

/**
 * Commit staff-only cleanup with a team edit, or reconcile a backfill page.
 * Same holders and one-time guard as event selection, including disabled and
 * archived sinks. The sweep lock serializes the guard with event selection;
 * pending rows are picked up by sync.retry after commit, even without a queue
 * handle in the caller. Page the history so no workspace-sized ID array is built.
 */
export async function reconcileStaffOnlyCopies(
  tx: TenantTx,
  options: {
    memberIds?: readonly string[];
    organisationIds?: readonly string[];
    sinkId?: string;
    usageBackfill?: boolean;
  } = {},
): Promise<EnqueuedSinkDelivery[]> {
  if (options.memberIds?.length === 0 || options.organisationIds?.length === 0) return [];
  const holders = await tx
    .select()
    .from(sinks)
    .where(
      and(
        eq(sinks.subject, 'organisation'),
        options.sinkId === undefined ? undefined : eq(sinks.id, options.sinkId),
      ),
    )
    .orderBy(sinks.id);
  const out: EnqueuedSinkDelivery[] = [];
  for (const sink of holders) {
    await lockSinkReconciliation(tx, sink.id);
    let cursor: string | undefined;
    for (;;) {
      const page = await tx.execute<{ id: string }>(sql`
        select distinct d.organisation_id as id from sink_deliveries d
        where d.sink_id = ${sink.id}::uuid and d.organisation_id is not null
          and ${possibleSinkCopy('d')}
          ${cursor === undefined ? sql`` : sql`and d.organisation_id > ${cursor}::uuid`}
          ${options.organisationIds === undefined ? sql`` : sql`and d.organisation_id = any(${sql.param([...options.organisationIds])}::uuid[])`}
          ${
            options.memberIds === undefined
              ? sql``
              : sql`and exists (
            select 1 from organisation_members om where om.organisation_id = d.organisation_id
              and om.member_id = any(${sql.param([...options.memberIds])}::uuid[]))`
          }
        order by d.organisation_id limit ${SINK_SWEEP_BATCH}
      `);
      // The page's sent/attempted predicate is the organisation sinkHasCopy check.
      const staffOnly = await staffOnlyOrganisationIds(
        tx,
        page.rows.map((r) => r.id),
      );
      for (const id of staffOnly) {
        if (!(await organisationCopyIsLive(tx, sink.id, id))) continue;
        out.push(
          ...(await insertSinkDeliveries(tx, [
            {
              sinkId: sink.id,
              eventId: randomUUID(),
              usageBackfill: options.usageBackfill ?? false,
              subjectKind: 'organisation',
              subjectId: id,
              organisationId: id,
              action: 'dissolve',
            },
          ])),
        );
      }
      if (page.rows.length < SINK_SWEEP_BATCH) break;
      cursor = page.rows.at(-1)?.id;
    }
  }
  return out;
}
