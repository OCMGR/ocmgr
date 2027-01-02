import { schema, type TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { getWorkspaceSettings, isOutsideCommunitySql } from '../team-state.js';
import { sinkPredicate } from './configuration.js';
import { possibleSinkCopy } from './copy-evidence.js';
import { SinkFilter, type SinkRow } from './shared.js';

/*
 * One delivery row per (sink, activity), so an activity whose upsert ended
 * skipped (a vendor refusal, a bad credential, a row coalesced away) would
 * never go again: a backfill's insert meets the unique key and does nothing.
 * Warehouse and analytics activity walks re-arm those rows as they would
 * create new ones. Sent rows are untouched, and so are upserts that an erasure
 * or dissolve superseded.
 */

/**
 * The delivery row an activity backfill would re-arm rather than skip, for the
 * activity's current member. A row that may already have written a remote copy
 * keeps its original owner for erasure, so it re-arms only for that member.
 */
export function rearmableActivityDelivery(alias: 'd', memberId: ReturnType<typeof sql>) {
  const d = sql.identifier(alias);
  return sql`(${d}.action = 'upsert' and ${d}.status = 'skipped'
    and coalesce(${d}.last_error, '') not like 'superseded by redact%'
    and coalesce(${d}.last_error, '') not like 'superseded by dissolve%'
    and (${d}.member_id = ${memberId} or not ${possibleSinkCopy(alias)}))`;
}

/** The page has already passed the caller's audience and erasure guards. */
export async function rearmDeliveries(
  tx: TenantTx,
  sinkId: string,
  page: readonly { id: string; member_id: string }[],
  now: Date,
  /** What the page's IDs name. */
  by: 'activity_id' | 'event_id' = 'activity_id',
): Promise<{ id: string; ref: string }[]> {
  if (!page.length) return [];
  const ref = sql.identifier(by);
  const rearmed = (
    await tx.execute<{ id: string; ref: string; attempts: number }>(sql`
    with candidates as (
      select d.id, d.attempts, page.member_id from sink_deliveries d
      join unnest(${sql.param(page.map((a) => a.id))}::uuid[],
                  ${sql.param(page.map((a) => a.member_id))}::uuid[]) page(ref, member_id)
        on d.${ref} = page.ref
      where d.sink_id = ${sinkId}::uuid
        and ${rearmableActivityDelivery('d', sql`page.member_id`)}
      order by d.id for update of d
    )
    update sink_deliveries d set status = 'pending', attempts = 0,
      last_error = case when d.last_error = 'BigQuery query is still running' then d.last_error end,
      next_attempt_at = null, leased_until = null, usage_backfill = true,
      member_id = c.member_id, updated_at = clock_timestamp()
    from candidates c where d.id = c.id
    returning d.id, d.${ref} as ref, c.attempts
  `)
  ).rows;
  // Resetting attempts gives a fresh retry budget. Preserve evidence of
  // possible vendor writes for erasure, just like an operator-initiated retry.
  const attempted = rearmed.filter((d) => d.attempts > 0);
  if (attempted.length)
    await tx.insert(schema.auditEvents).values(
      attempted.map((d) => ({
        actorType: 'system' as const,
        action: 'sink.delivery_requeued',
        subjects: { sinkId, deliveryId: d.id },
        after: { action: 'upsert', attempts: d.attempts },
        createdAt: now,
      })),
    );
  return rearmed.map(({ id, ref }) => ({ id, ref }));
}

export async function audience(tx: TenantTx, sink: SinkRow) {
  const filter = await sinkPredicate(tx, SinkFilter.parse(sink.filter));
  const outside = isOutsideCommunitySql(await getWorkspaceSettings(tx));
  return sql`m.status = 'active' and not ${outside} and ${filter ?? sql`true`}
    and not exists (select 1 from audit_events e where e.action = 'member.redacted' and e.subjects->>'memberId' = m.id::text)`;
}
