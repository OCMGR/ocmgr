/** ADR 0034: derived counts, never a hot-path counter. */
import { RECORDED_MILESTONE_TYPES } from '@ocmgr/core';
import { sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import { estimateDisproved, setRole } from './plan-recovery.js';
import { INGEST_RUN_KINDS } from './schema/enums.js';
import { USAGE_METRICS, usageDays } from './schema/usage.js';
import { createSystemDb } from './system.js';
import {
  APP_ROLE,
  createDb,
  isWorkspaceId,
  type TenantDb,
  type TenantTx,
  type Tx,
} from './tenant.js';

/**
 * Destination usage receipts are kept 90 days (ADR 0057); `usage_days` keeps
 * the counts they produced for 25 months. A rollup prunes at most
 * {@link USAGE_RECEIPT_PRUNE_BATCHES} batches per workspace per run.
 */
export const USAGE_RECEIPT_RETENTION_DAYS = 90;
export const USAGE_RECEIPT_PRUNE_BATCH = 1000;
export const USAGE_RECEIPT_PRUNE_BATCHES = 20;

// Outpost filters by event time. Allow for retries days after publication.
// A rolling seven-day scan can change counts on eight distinct UTC dates.
export const USAGE_ATTEMPT_WINDOW_DAYS = 7;
const FULL_ROLLUP_DAYS = 3;

/** Every new run kind must explicitly choose its usage boundary (ADR 0034). */
export const INGEST_USAGE_CLASSIFICATION = {
  backfill: 'completion',
  webhook: 'live',
  import: 'completion',
  poll: 'completion',
  push: 'live',
} satisfies Record<(typeof INGEST_RUN_KINDS)[number], 'live' | 'completion'>;
const LIVE_INGEST_KINDS = INGEST_RUN_KINDS.filter(
  (kind) => INGEST_USAGE_CLASSIFICATION[kind] === 'live',
);

export type UsageMetric = (typeof USAGE_METRICS)[number];
export type UsageCount = { metric: UsageMetric; count: number };

/** Run history can be underestimated independently of the day's incoming rows. */
async function underestimatedUsageRuns(tx: TenantTx): Promise<boolean> {
  return estimateDisproved(tx, {
    select: sql`select id from ingest_runs`,
    label: 'usage_run_sample',
  });
}

function outgoingMovement(ws: string, start: string, end: string) {
  return sql`
      select 'events_out' as metric, d.posted_at as sent_at from deliveries d
      where d.workspace_id = ${ws}::uuid and d.status = 'sent'
        and d.posted_at >= ${start}::timestamptz and d.posted_at < ${end}::timestamptz
      union all
      select 'events_out', a.created_at from audit_events a
      where a.workspace_id = ${ws}::uuid and a.action = 'routing.card_sent'
        and a.created_at >= ${start}::timestamptz and a.created_at < ${end}::timestamptz
      union all
      select case when coalesce(d.usage_backfill, not exists (
        select 1 from outbound_events e where e.workspace_id = d.workspace_id and e.id = d.event_id
      )) then 'events_out_backfill' else 'events_out' end, d.sent_at
      from sink_deliveries d where d.workspace_id = ${ws}::uuid and d.status = 'sent'
        and d.sent_at >= ${start}::timestamptz and d.sent_at < ${end}::timestamptz
      union all
      select 'events_out', d.sent_at from destination_usage_receipts d
      where d.workspace_id = ${ws}::uuid
        and d.sent_at >= ${start}::timestamptz and d.sent_at < ${end}::timestamptz
  `;
}

export async function countUsageDay(tx: TenantTx, day: string): Promise<UsageCount[]> {
  const start = `${day}T00:00:00.000Z`;
  const end = new Date(new Date(start).getTime() + 86400000).toISOString();
  const ws = tx.workspaceId;
  const boundedRuns = await underestimatedUsageRuns(tx);
  // Keep ordinary set joins for current statistics. A disproven near-empty run
  // estimate otherwise permits scanning the tenant's history per incoming row.
  const activityRuns = boundedRuns
    ? sql`left join lateral (
        select kind from ingest_runs ar
        where ar.workspace_id = a.workspace_id and ar.id = a.ingest_run_id offset 0
      ) ar on true`
    : sql`left join ingest_runs ar on ar.workspace_id = a.workspace_id and ar.id = a.ingest_run_id`;
  const observationRuns = boundedRuns
    ? sql`join lateral (
        select connection_id, kind from ingest_runs r
        where r.workspace_id = o.workspace_id and r.id = o.ingest_run_id offset 0
      ) r on true`
    : sql`join ingest_runs r on r.workspace_id = o.workspace_id and r.id = o.ingest_run_id`;
  const rows = await tx.execute<{ metric: UsageMetric; count: string }>(sql`
    with boundaries as materialized (
      select c.id, c.kind, c.config, first_run.id as first_run_id, first_run.finished_at as completed_at
      from connections c
      left join lateral (
        select r.id, r.finished_at from ingest_runs r
        where r.workspace_id = c.workspace_id and r.connection_id = c.id
          and r.status = 'succeeded' and r.completed_ingest and r.finished_at is not null
        order by r.finished_at, r.started_at, r.id limit 1
      ) first_run on true
      where c.workspace_id = ${ws}::uuid
    ), incoming as (
      select a.created_at, a.connection_id, a.ingest_run_id, ar.kind as run_kind
      from activity_events a
      ${activityRuns}
      where a.workspace_id = ${ws}::uuid and a.created_at >= ${start}::timestamptz and a.created_at < ${end}::timestamptz
        and not (a.type = any(${sql.param([...RECORDED_MILESTONE_TYPES])}::text[])
          and coalesce(a.payload->>'historical', 'false') = 'true')
      union all
      select o.created_at, r.connection_id, o.ingest_run_id, r.kind as run_kind from observations o
      ${observationRuns}
      where o.workspace_id = ${ws}::uuid and o.created_at >= ${start}::timestamptz and o.created_at < ${end}::timestamptz
        -- avatars.hash writes these against the source connection's own run,
        -- but no connector ever sends them: they are derived here, like
        -- matching, and derived rows are not data a source moved (ADR 0034).
        and o.field not in ('avatar_hash','avatar_kind')
    ), movement as (
      /*
       * Free is *history*, and history has a shape: a paged walk backwards
       * through what a source already holds, or a file, or the migration
       * engine. It is not "anything that arrived before the first backfill
       * finished": under that rule a generic push endpoint that never ran a
       * paged ingest would move every event for nothing, for ever, and a
       * signed GitHub webhook would be free for as long as somebody left the
       * first backfill open.
       *
       * So the run's own kind decides. A webhook run (the signed receivers, a
       * push that said it was live, manual activity) and a push run (any other
       * generic or compatibility push, apps/api/src/compat/push.ts included)
       * are live movement from the first event. A backfill run (a paged walk),
       * a poll run (a scheduled or piece-trigger poll, counted exactly as a
       * backfill run) and an import run (CSV, a Slack export ZIP, the Common
       * Room migration engine) stay free until the connection's first complete
       * ingest.
       */
      select case
        when exists (select 1 from migration_runs m where m.workspace_id = ${ws}::uuid and m.ingest_run_id = i.ingest_run_id)
          then 'events_in_backfill'
        when i.run_kind in (${sql.join(
          LIVE_INGEST_KINDS.map((kind) => sql`${kind}`),
          sql`, `,
        )}) then 'events_in'
        -- A run's JS finish timestamp can round down past its own last PostgreSQL write.
        when b.config->>'connector' = 'commonroom' or b.completed_at is null
          or i.ingest_run_id = b.first_run_id or i.created_at <= b.completed_at
          then 'events_in_backfill'
        else 'events_in' end as metric
      from incoming i join boundaries b on b.id = i.connection_id
      where b.kind <> 'enrichment' and not (b.config ? 'provenance')
      union all
      select metric from (${outgoingMovement(ws, start, end)}) outgoing
    ) select metric, count(*)::text as count from movement group by metric
  `);
  return USAGE_METRICS.map((metric) => ({
    metric,
    count: Number(rows.rows.find((r) => r.metric === metric)?.count ?? 0),
  }));
}

/**
 * The rollup's `db.tenant`, on the owner transaction that already holds the
 * workspace's rollup lock. Reusing the locked connection matters: another
 * checkout can deadlock when concurrent rollups occupy every pool slot waiting
 * for this lock. Like workspace initialization, graph reads stay behind the
 * app role (`ocmgr_app`, RLS on) while the enclosing owner transaction writes
 * the derived usage rows.
 *
 * `run` sees `ocmgr_app` with a 30 s statement timeout; the role and timeout
 * the caller held are restored before this returns, and before a JavaScript
 * error propagates, so nothing after it in the same transaction runs as the
 * app role, nor as anyone but the caller. After a SQL error the transaction
 * is aborted and refuses the restore; that refusal is swallowed so the
 * original error surfaces, and the rollback discards the `SET LOCAL`s instead.
 *
 * @internal Exported for the restoration test.
 */
export function usageRollupTenant(tx: Tx, workspaceId: string): Pick<TenantDb, 'tenant'> {
  return {
    async tenant(id, run) {
      if (id !== workspaceId) throw new Error('Usage rollup cannot switch tenant');
      // The role and timeout are read first and put back exactly as they were
      // found; the time zone stays on UTC, which every caller uses. `none` is
      // the owner's usual role, but not the only one a caller can hold:
      // resetting to it would hand back the session user's privileges to a
      // caller that had narrowed them.
      const [previous] = (
        await tx.execute<{ role: string; timeout: string }>(
          sql`select current_setting('role') as role,
            current_setting('statement_timeout') as timeout`,
        )
      ).rows;
      if (previous === undefined) throw new Error('Usage rollup could not read its settings');
      await setRole(tx, APP_ROLE);
      await tx.execute(sql`set local statement_timeout = '30s'`);
      const restore = async () => {
        await setRole(tx, previous.role);
        await tx.execute(sql`select set_config('statement_timeout', ${previous.timeout}, true)`);
      };
      let result: Awaited<ReturnType<typeof run>>;
      try {
        result = await run(Object.assign(tx, { workspaceId }) as TenantTx);
      } catch (error) {
        await restore().catch(() => undefined);
        throw error;
      }
      await restore();
      return result;
    },
  };
}

const utcDay = (today: number, offset: number) =>
  new Date(today - offset * 86400000).toISOString().slice(0, 10);

// A late first success can move a receipt between two already rolled-up days.
// Recheck both sides from durable evidence, including days left with zero sends.
// Only live outgoing totals can change this way. Avoid scanning old ingests.
async function outgoingCorrections(tx: TenantTx, today: number) {
  const ws = tx.workspaceId;
  const from = utcDay(today, USAGE_ATTEMPT_WINDOW_DAYS);
  const until = utcDay(today, FULL_ROLLUP_DAYS - 1);
  const start = `${from}T00:00:00Z`;
  const end = `${until}T00:00:00Z`;
  const { rows } = await tx.execute<{ day: string; n: string }>(sql`
    with actual as (
      select (sent_at at time zone 'UTC')::date as day, count(*) as n
      from (${outgoingMovement(ws, start, end)}) movement
      where metric = 'events_out'
      group by 1
    ), previous as (
      select day, count as n from usage_days
      where workspace_id = ${ws}::uuid and metric = 'events_out'
        and day >= ${from}::date and day < ${until}::date
    )
    select day::text, coalesce(actual.n, 0)::text as n
    from actual full join previous using (day)
    where coalesce(actual.n, 0) <> coalesce(previous.n, 0)
      and exists (select 1 from destination_usage_receipts
        where workspace_id = ${ws}::uuid
          and sent_at >= ${start}::timestamptz and sent_at < ${end}::timestamptz)
  `);
  return rows.map(({ day, n }) => ({
    day,
    counts: [{ metric: 'events_out' as const, count: Number(n) }],
  }));
}

export function createUsageWriter(pool: Pool) {
  const owner = createSystemDb(pool);
  const db = createDb(pool);
  const scoped = <T>(workspaceId: string, fn: (tx: Tx) => Promise<T>) => {
    if (!isWorkspaceId(workspaceId)) throw new TypeError('Invalid workspace id');
    return owner.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.workspace_id', ${workspaceId}, true)`);
      await tx.execute(sql`select pg_advisory_xact_lock(20260917, hashtext(${workspaceId}))`);
      return fn(tx);
    });
  };
  return {
    async rollup(workspaceId: string, now = new Date()) {
      const today = Date.parse(`${now.toISOString().slice(0, 10)}T00:00:00Z`);
      // Serialize the count and upsert together, so overlapping runs cannot
      // overwrite a newer snapshot with an older one.
      await scoped(workspaceId, async (tx) => {
        const db = usageRollupTenant(tx, workspaceId);
        const days = await db.tenant(workspaceId, async (inner) => {
          const days: { day: string; counts: UsageCount[] }[] = await outgoingCorrections(
            inner,
            today,
          );
          for (let offset = FULL_ROLLUP_DAYS - 1; offset >= 0; offset--) {
            const day = utcDay(today, offset);
            days.push({ day, counts: await countUsageDay(inner, day) });
          }
          return days;
        });
        for (const { day, counts } of days) {
          for (const item of counts)
            await tx
              .insert(usageDays)
              .values({ workspaceId, day, ...item, rolledUpAt: now })
              .onConflictDoUpdate({
                target: [usageDays.workspaceId, usageDays.day, usageDays.metric],
                set: { count: item.count, rolledUpAt: now },
              });
        }
        // Counts and opaque delivery evidence only; never graph/audit history.
        await tx.execute(
          sql`delete from usage_days where workspace_id = ${workspaceId}::uuid and day < (now() at time zone 'UTC')::date - interval '25 months'`,
        );
      });
      // Commit the counts before pruning evidence. Each restricted transaction
      // commits one bounded batch, so a failure loses only that batch and the
      // next run resumes. The database clock, never the rollup's caller-supplied
      // `now`, sets the cutoff; restrictive RLS independently enforces it.
      for (let batch = 0; batch < USAGE_RECEIPT_PRUNE_BATCHES; batch++) {
        const removed = await db.sweeper((tx) =>
          tx.execute(sql`
          delete from destination_usage_receipts r
          using (
            select workspace_id, event_id, destination_id from destination_usage_receipts
            where workspace_id = ${workspaceId}::uuid
              and sent_at < now() - make_interval(days => ${USAGE_RECEIPT_RETENTION_DAYS})
            order by sent_at
            limit ${USAGE_RECEIPT_PRUNE_BATCH}
          ) old
          where r.workspace_id = old.workspace_id and r.event_id = old.event_id
            and r.destination_id = old.destination_id`),
        );
        if ((removed.rowCount ?? 0) < USAGE_RECEIPT_PRUNE_BATCH) break;
      }
    },
    /**
     * One transaction per page of attempts, not one per attempt: the rollup
     * sweeps a window of Outpost attempts, and a workspace advisory lock taken
     * once per receipt turns a page into hundreds of serialized transactions.
     */
    async recordDestinationSuccesses(
      workspaceId: string,
      rows: { eventId: string; destinationId: string; sentAt: Date }[],
    ) {
      const usable = rows.filter(
        (r) => isWorkspaceId(r.eventId) && r.destinationId && Number.isFinite(r.sentAt.getTime()),
      );
      if (!usable.length) return;
      await scoped(workspaceId, async (tx) => {
        // A page can repeat the same successful delivery. Collapse those keys
        // before UPSERT (Postgres cannot update one conflict twice), retaining
        // the earliest success across retries. The join checks
        // ownership for the whole page without a query per receipt.
        await tx.execute(sql`
          insert into destination_usage_receipts (workspace_id,event_id,destination_id,sent_at)
          select ${workspaceId}::uuid, r."eventId", r."destinationId", min(r."sentAt")
          from jsonb_to_recordset(${JSON.stringify(usable)}::jsonb)
            as r("eventId" uuid, "destinationId" text, "sentAt" timestamptz)
          join outbound_events e on e.workspace_id = ${workspaceId}::uuid and e.id = r."eventId"
          group by r."eventId", r."destinationId"
          on conflict (workspace_id,event_id,destination_id) do update
          set sent_at = least(destination_usage_receipts.sent_at, excluded.sent_at)
          -- The seven-day collection window replays successes twice daily.
          -- Only an earlier success changes the receipt or the day it counts on.
          where excluded.sent_at < destination_usage_receipts.sent_at
        `);
      });
    },
    async recordDestinationSuccess(
      workspaceId: string,
      eventId: string,
      destinationId: string,
      sentAt: Date,
    ) {
      await this.recordDestinationSuccesses(workspaceId, [{ eventId, destinationId, sentAt }]);
    },
  };
}
export async function usageWorkspaces(db: TenantDb): Promise<string[]> {
  return db.sweeper(async (tx) =>
    (await tx.execute<{ id: string }>(sql`select id from workspaces order by id`)).rows.map(
      (r) => r.id,
    ),
  );
}
