import type { TenantDb, TenantTx, Tx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { possibleSinkCopy } from './copy-evidence.js';

export const SINK_DELIVERY_RETENTION_DAYS = 90;
export const SINK_DELIVERY_PRUNE_BATCH = 1000;
export const SINK_DELIVERY_PRUNE_PASSES = 20;

const PRUNE_BUDGET_MS = 30_000;

export type SinkDeliveryPruneCandidate = {
  id: string;
  delivery_version: string;
  sink_version: string;
  successor_id: string;
  successor_version: string;
};

// Kept in step with the restrictive policy. Selected-send retry keys have no
// expiry, so their uniqueness receipts must survive too. There is currently no
// typed closed deletion state: accepting it here also permits legacy closed rows.
const terminal = sql`d.action = 'upsert' and d.status in ('sent', 'skipped', 'failed')
  and (d.deletion is null or d.deletion->>'state' = 'closed')
  and d.idempotency_key is null and d.leased_until is null`;
const successor = sql`n.workspace_id = d.workspace_id and n.sink_id = d.sink_id
  and n.subject_kind = d.subject_kind and n.sequence > d.sequence
  and case d.subject_kind
    when 'member' then n.member_id = d.member_id
    when 'organisation' then n.organisation_id = d.organisation_id
    when 'activity' then n.activity_id = d.activity_id and n.member_id = d.member_id
    else false end
  and (d.far_id is null or n.far_id = d.far_id)
  and n.action = 'upsert' and n.status in ('sent', 'skipped', 'failed')
  and (n.deletion is null or n.deletion->>'state' = 'closed')`;

/**
 * Plan under tenant RLS; the restricted sweeper only receives row identifiers
 * and short-lived PostgreSQL row versions. Some delivery updates leave updated_at untouched.
 *
 * A newer failed/skipped row is not evidence that an earlier copy was sent.
 * Successful replacements preserve both "ever sent" and latest sent_fields.
 * Retain spans across membership edits: sinkHasCopy uses delivery timestamps
 * when attributing a far record after an undone merge. Also retain analytics'
 * first sticky identity, organisation headcount evidence, and history before
 * cleanup actions whose rendering reads with a beforeSequence fence.
 */
export async function planSinkDeliveryPrune(tx: TenantTx): Promise<SinkDeliveryPruneCandidate[]> {
  const result = await tx.execute<SinkDeliveryPruneCandidate>(sql`
    select d.id, d.xmin::text as delivery_version, s.xmin::text as sink_version,
      n.id as successor_id, n.version as successor_version
    from sink_deliveries d
    join sinks s on s.workspace_id = d.workspace_id and s.id = d.sink_id
    cross join lateral (
      select n.*, n.xmin::text as version from sink_deliveries n where ${successor}
        and (n.status = 'sent' or not ${possibleSinkCopy('d')})
        -- Activity and segment events depend on proof of a successful identify.
        and (s.kind <> 'analytics' or d.subject_kind <> 'member' or d.analytics_event is not null
          or n.analytics_event is null)
        -- Only replace evidence by the latest settled row for this far record.
      order by n.sequence desc limit 1
    ) n
    where ${terminal}
      -- Test event numbers must stay contiguous across backfills and corrections.
      -- Erasure removes caseId. The delete rechecks this row's xmin.
      and d.analytics_event->>'caseId' is null
      -- Every run transition and outreach change has its own destination key.
      and not coalesce(d.analytics_event ? 'workflow', false)
      -- Each S3 write has its own object key. A later delivery never
      -- supersedes the address needed to scrub an older copy on erasure.
      and (s.mapping not in ('s3', 's3-activities', 's3-organisations') or not ${possibleSinkCopy('d')})
      and d.updated_at < now() - ${SINK_DELIVERY_RETENTION_DAYS}::integer * interval '1 day'
      and (
        exists (select 1 from outbound_events e
          join event_commits c on c.workspace_id = e.workspace_id and c.id = e.commit_id
          where e.workspace_id = d.workspace_id and e.id = d.event_id
            and c.seq <= s.swept_through_seq and e.topic = any(s.swept_topics))
        or (not exists (select 1 from outbound_events e
              where e.workspace_id = d.workspace_id and e.id = d.event_id)
          -- Missing ledger rows and synthetic backfills share event_id. Keep
          -- both while any backfill is unfinished, even before its first page.
          and (s.backfill_started_at is null or s.backfill_completed_at is not null)
          and (s.backfill_cursor is null or s.backfill_completed_at is not null))
      )
      and (d.member_id is null or not exists (
        select 1 from audit_events a
        where a.workspace_id = d.workspace_id
          and a.action in ('member.merged', 'member.split', 'identity.split', 'cache.rebuilt')
          and a.created_at >= least(d.created_at, n.created_at) - interval '100 milliseconds'
          and a.created_at <= greatest(coalesce(d.sent_at, d.updated_at),
            coalesce(n.sent_at, n.updated_at)) + interval '100 milliseconds'
          -- UUID text also finds nested moves and legacy from/to arrays. A
          -- legacy rebuild can name only accounts, so conservatively keep it.
          and (a.subjects::text like '%' || d.member_id::text || '%'
            or (a.action = 'cache.rebuilt' and not (a.subjects ? 'moves')))
      ))
      and not (s.kind = 'analytics' and d.member_id is not null and d.far_id is not null and not exists (
        select 1 from sink_deliveries first_copy
        where first_copy.workspace_id = d.workspace_id and first_copy.sink_id = d.sink_id
          and first_copy.member_id = d.member_id and first_copy.far_id is not null
          and first_copy.sequence < d.sequence
      ))
      and (d.subject_kind <> 'organisation'
        or (d.organisation_headcount is null and d.sent_fields = '{}'::jsonb)
        or (d.organisation_headcount = 0)
        or (d.organisation_headcount > 0 and n.organisation_headcount > 0 and n.status = 'sent'))
      and not exists (select 1 from sink_deliveries cleanup
        where cleanup.workspace_id = d.workspace_id and cleanup.sink_id = d.sink_id
          and cleanup.subject_kind = d.subject_kind
          and coalesce(cleanup.member_id, cleanup.organisation_id) = coalesce(d.member_id, d.organisation_id)
          and cleanup.action in ('redact', 'merge', 'dissolve')
          and cleanup.sequence > d.sequence and cleanup.sequence < n.sequence)
    order by d.updated_at, d.id limit ${SINK_DELIVERY_PRUNE_BATCH}
  `);
  return result.rows;
}

/** Recheck mutable delivery state after planning; the DB independently bounds age. */
export async function deleteSinkDeliveries(
  tx: Tx,
  workspaceId: string,
  candidates: readonly SinkDeliveryPruneCandidate[],
): Promise<number> {
  if (candidates.length === 0) return 0;
  const result = await tx.execute<{ id: string }>(sql`
    delete from sink_deliveries d
    using jsonb_to_recordset(${JSON.stringify(candidates.slice(0, SINK_DELIVERY_PRUNE_BATCH))}::jsonb)
      as p(id uuid, delivery_version text, sink_version text, successor_id uuid, successor_version text),
      sink_deliveries n, sinks s
    where d.workspace_id = ${workspaceId}::uuid and d.id = p.id and d.xmin::text = p.delivery_version
      and n.id = p.successor_id and n.xmin::text = p.successor_version
      and s.workspace_id = d.workspace_id and s.id = d.sink_id and s.xmin::text = p.sink_version
      and ${terminal} and ${successor}
    returning d.id
  `);
  return result.rows.length;
}

// Both transactions share the hourly sweep's wall-clock budget, including
// time spent waiting for a connection before either statement starts.
async function hasPruneTime(tx: Tx, deadline: number, signal?: AbortSignal) {
  const remaining = Math.floor(deadline - performance.now());
  if (remaining <= 0 || signal?.aborted) return false;
  await tx.execute(sql`select set_config('statement_timeout', ${String(remaining)}, true),
    set_config('lock_timeout', '2s', true)`);
  return true;
}

/** Twenty independent batches per hourly sync.sweep; interruption is resumable. */
export async function pruneSinkDeliveries(
  db: TenantDb,
  workspaceId: string,
  signal?: AbortSignal,
): Promise<number> {
  const deadline = performance.now() + PRUNE_BUDGET_MS;
  let removed = 0;
  for (let pass = 0; pass < SINK_DELIVERY_PRUNE_PASSES; pass += 1) {
    if (signal?.aborted || performance.now() >= deadline) break;
    const candidates = await db.tenant(workspaceId, async (tx) =>
      (await hasPruneTime(tx, deadline, signal)) ? planSinkDeliveryPrune(tx) : [],
    );
    if (candidates.length === 0) break;
    const count = await db.sweeper(async (tx) =>
      (await hasPruneTime(tx, deadline, signal))
        ? deleteSinkDeliveries(tx, workspaceId, candidates)
        : 0,
    );
    removed += count;
    if (candidates.length < SINK_DELIVERY_PRUNE_BATCH || count === 0) break;
  }
  return removed;
}
