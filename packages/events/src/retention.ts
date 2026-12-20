/** Bounded retention of the delivery ledger, never the community's activity history. */
import type { TenantDb, Tx } from '@ocmgr/db';
import { defineSystemJob } from '@ocmgr/jobs';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { PUBLISH_OWNER_STALE_MINUTES } from './log.js';

export const EVENTS_RETENTION_CRON = '23 * * * *';
export const LEDGER_RETENTION_BATCH = 1000;
export const LEDGER_RETENTION_BATCHES = 20;
const RUN_BUDGET_MS = 240_000;
type Log = (message: string, fields?: Record<string, unknown>) => void;

// sync.sweep processes disabled and archived sinks too. A null watermark has
// passed nothing; a non-null one also covers pre-commit-order (NULL commit) rows.
// A disabled sink can advance its sequence while scanning cleanup topics alone.
// Its subscribed backlog still needs the body when the sink is enabled again.
const behindSink = sql`(s.swept_through_seq is null or c.seq > s.swept_through_seq
  or (not coalesce(e.topic = any(s.swept_topics), false) and (
    (s.deleted_at is null and e.created_at >= s.created_at and e.topic = any(s.topics))
    -- Cleanup-only scans of disabled member sinks leave their derived
    -- activity backlog unread. An active scan with member.updated but without
    -- activity.created has opted out of all activity fields.
    or (s.deleted_at is null and e.created_at >= s.created_at and e.topic='activity.created'
        and s.subject='member' and s.kind <> 'analytics' and 'member.updated' = any(s.topics)
        and not coalesce('member.updated' = any(s.swept_topics),false))
    or (e.topic = 'member.redacted' and (s.kind = 'analytics' or s.subject <> 'organisation'))
    or (e.topic = 'organisation.dissolved' and (s.kind = 'analytics' or s.subject = 'organisation'))
  )))`;
const erasureTopic = sql`e.topic in ('member.redacted', 'organisation.dissolved')`;

/** Exposed so EXPLAIN tests exercise the production selection under sweeper RLS. */
export function ledgerRetentionCandidates(workspaceId: string, ids?: string[]) {
  return sql`
    select e.id, e.commit_id from outbound_events e
    left join event_commits c on c.workspace_id = e.workspace_id and c.id = e.commit_id
    where e.workspace_id = ${workspaceId}::uuid
      and e.created_at < now() - interval '90 days'
      ${ids ? sql`and e.id = any(${sql.param(ids)}::uuid[])` : sql``}
      and exists (select 1 from outbound_publications p
        where p.workspace_id = e.workspace_id and p.id = e.id
          and p.status in ('published', 'unpublished', 'failed')
          -- Publication (including explicit replay of unpublished history) can
          -- finish long after event creation. Keep the body for the full
          -- seven-day usage collection/retry window (USAGE_ATTEMPT_WINDOW_DAYS
          -- in cli/src/usage.ts), before any success receipt has been imported.
          and (p.published_at is null or p.published_at < now() - interval '7 days')
          and (p.publish_job_id is null or
            coalesce(p.publish_claimed_at, p.created_at) < now() -
              make_interval(mins => ${PUBLISH_OWNER_STALE_MINUTES})))
      and (not (${erasureTopic}) and e.created_at < now() - interval '180 days'
        or not exists (select 1 from sinks s
          where s.workspace_id = e.workspace_id and ${behindSink}))
      and not exists (select 1 from mcp_event_deliveries d
        where d.workspace_id = e.workspace_id and d.event_id = e.id
          and d.published_at is null and d.failed_at is null)
      and not exists (select 1 from routine_deliveries d
        where d.workspace_id = e.workspace_id and d.event_id = e.id::text
          and d.status in ('pending', 'sending'))
      and not exists (select 1 from deliveries d
        where d.workspace_id = e.workspace_id and d.event_id = e.id and d.status = 'pending')
      -- Rechecked under the event lock. A late dispatch still needs the event
      -- for erasure, even after the publication's usage window closes.
      and not exists (select 1 from workflow_dispatches w
        where w.workspace_id = e.workspace_id and w.event_key in (e.id::text, e.id::text || '.commonroom'))
      -- Holds are closed to the sweeper; a fixed definer helper answers per row
      -- (COST 1000 encourages cheaper predicates to filter first).
      and not public.ledger_retention_held(e.workspace_id, e.id)
      -- Usage receipts are kept 90 days by sent_at (ADR 0057), which also
      -- covers the three-day rollup window. Once imported, a late success
      -- keeps its event beyond the publication collection window above.
      and not exists (select 1 from destination_usage_receipts r
        where r.workspace_id = e.workspace_id and r.event_id = e.id
          and r.sent_at >= now() - interval '90 days')
    order by e.created_at, e.id limit ${LEDGER_RETENTION_BATCH}`;
}

export type LedgerRetentionCounts = {
  outbound_events: number;
  outbound_publications: number;
  destination_usage_receipts: number;
  event_commits: number;
};
const emptyCounts = (): LedgerRetentionCounts => ({
  outbound_events: 0,
  outbound_publications: 0,
  destination_usage_receipts: 0,
  event_commits: 0,
});

/**
 * The candidate guard must see a workspace's recent usage receipts, which the
 * sweeper's own receipt policy (migration 0339) deliberately hides: it reads
 * only rows past 90 days. Scope the selection to the workspace through the
 * tenant GUC, then clear it, so every delete below still passes only the
 * sweeper's narrow RESTRICTIVE policies.
 */
async function selectCandidates(tx: Tx, workspaceId: string, ids?: string[]) {
  await tx.execute(sql`select set_config('app.workspace_id', ${workspaceId}, true)`);
  const candidates = await tx.execute<{ id: string; commit_id: string | null }>(
    ledgerRetentionCandidates(workspaceId, ids),
  );
  await tx.execute(sql`select set_config('app.workspace_id', '', true)`);
  return candidates;
}

export async function pruneLedgerBatch(
  tx: Tx,
  workspaceId: string,
): Promise<LedgerRetentionCounts> {
  await tx.execute(sql`set local statement_timeout = '30s'`);
  await tx.execute(sql`set local lock_timeout = '2s'`);
  let candidates = await selectCandidates(tx, workspaceId);
  if (!candidates.rows.length) return emptyCounts();
  const locked = await tx.execute<{
    ids: string[];
  }>(sql`select public.lock_ledger_retention_batch(${workspaceId}::uuid,
    ${sql.param(candidates.rows.map((r) => r.id))}::uuid[]) as ids`);
  const idsToRecheck = locked.rows[0]?.ids;
  if (!idsToRecheck?.length) return emptyCounts();
  // Recheck only rows we own, in a fresh snapshot after both sets of locks.
  candidates = await selectCandidates(tx, workspaceId, idsToRecheck);
  if (!candidates.rows.length) return emptyCounts();
  const ids = candidates.rows.map((r) => r.id);
  const commits = [...new Set(candidates.rows.flatMap((r) => (r.commit_id ? [r.commit_id] : [])))];
  const receipts = await tx.execute(sql`delete from destination_usage_receipts
    where workspace_id = ${workspaceId}::uuid and event_id = any(${sql.param(ids)}::uuid[]) returning event_id`);
  const publications = await tx.execute(sql`delete from outbound_publications
    where workspace_id = ${workspaceId}::uuid and id = any(${sql.param(ids)}::uuid[])
      and status in ('published', 'unpublished', 'failed')
    returning id`);
  // Never commit a partial ledger delete if a policy or state check disagrees
  // with the locked selection; the next hourly run can retry the whole batch.
  if (publications.rowCount !== ids.length) throw new Error('Ledger retention publication changed');
  const events = await tx.execute(sql`delete from outbound_events
    where workspace_id = ${workspaceId}::uuid and id = any(${sql.param(ids)}::uuid[]) returning id`);
  if (events.rowCount !== ids.length) throw new Error('Ledger retention event changed');
  const removedCommits = commits.length
    ? await tx.execute(sql`delete from event_commits c
        where c.workspace_id = ${workspaceId}::uuid and c.id = any(${sql.param(commits)}::uuid[])
          and not exists (select 1 from outbound_events e
            where e.workspace_id = c.workspace_id and e.commit_id = c.id)
        returning id`)
    : undefined;
  return {
    outbound_events: events.rowCount ?? 0,
    outbound_publications: publications.rowCount ?? 0,
    destination_usage_receipts: receipts.rowCount ?? 0,
    event_commits: removedCommits?.rowCount ?? 0,
  };
}

export async function sweepLedgerRetention(db: TenantDb, log: Log) {
  const totals = emptyCounts();
  const deadline = Date.now() + RUN_BUDGET_MS;
  let batches = 0;
  let after = '00000000-0000-0000-0000-000000000000';
  let capped = false;
  // pg_stat_archiver is public metadata; a failed archive not followed by a
  // success is a cheap, conservative signal to leave WAL headroom this hour.
  const archive = await db.sweeper((tx) =>
    tx.execute<{ behind: boolean }>(sql`
    select last_failed_time is not null and
      (last_archived_time is null or last_failed_time > last_archived_time) as behind
    from pg_catalog.pg_stat_archiver`),
  );
  if (archive.rows[0]?.behind) {
    log('events: ledger retention', { ...totals, capped: false, skipped: 'archiver behind' });
    return totals;
  }
  try {
    outer: for (;;) {
      const workspaces = await db.sweeper((tx) =>
        tx.execute<{ id: string }>(sql`
        select w.id from workspaces w where w.id > ${after}::uuid
          and exists (select 1 from outbound_events e where e.workspace_id = w.id
            and e.created_at < now() - interval '90 days') order by w.id limit 100`),
      );
      for (const { id } of workspaces.rows) {
        if (batches >= LEDGER_RETENTION_BATCHES || Date.now() >= deadline) {
          capped = true;
          break outer;
        }
        const held = await db.sweeper(async (tx) => {
          await tx.execute(sql`set local statement_timeout = '30s'`);
          return tx.execute<{ id: string }>(sql`
            select s.id from sinks s where s.workspace_id = ${id}::uuid
              and exists (select 1 from outbound_events e
                left join event_commits c on c.workspace_id = e.workspace_id and c.id = e.commit_id
                where e.workspace_id = s.workspace_id and e.created_at < now() - interval '90 days'
                  and (${erasureTopic} or e.created_at >= now() - interval '180 days')
                  and ${behindSink})`);
        });
        for (const sink of held.rows)
          log(`events: ledger retention held by sink ${sink.id}`, { workspaceId: id });
        for (;;) {
          if (batches >= LEDGER_RETENTION_BATCHES || Date.now() >= deadline) {
            capped = true;
            break outer;
          }
          const counts = await db.sweeper((tx) => pruneLedgerBatch(tx, id));
          if (counts.outbound_events > 0) batches++;
          for (const key of Object.keys(totals) as (keyof LedgerRetentionCounts)[])
            totals[key] += counts[key];
          if (counts.outbound_events < LEDGER_RETENTION_BATCH) break;
        }
      }
      if (workspaces.rows.length < 100) break;
      after = workspaces.rows.at(-1)?.id ?? after;
    }
  } finally {
    log('events: ledger retention', { ...totals, capped, batches });
  }
  return totals;
}

export const ledgerRetentionJob = defineSystemJob({
  name: 'events.retention',
  schema: z.object({}),
  queue: { policy: 'singleton', retryLimit: 0, expireInSeconds: 300 },
  sendOptions: () => ({ singletonKey: 'events.retention' }),
  work: { localConcurrency: 1 },
  run: async (_payload, ctx) => {
    await sweepLedgerRetention(ctx.db, ctx.log);
  },
});
