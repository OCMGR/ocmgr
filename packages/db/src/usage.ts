/** ADR 0034: derived counts, never a hot-path counter. */
import { sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import { PLAN_LAPSE_DAYS } from './billing.js';
import { readBillingFamily } from './billing-family.js';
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
      select c.id, c.kind, c.config,
        (select min(r.finished_at) from ingest_runs r
         where r.workspace_id = ${ws}::uuid and r.connection_id = c.id
           and r.status = 'succeeded' and r.completed_ingest) as completed_at
      from connections c where c.workspace_id = ${ws}::uuid
    ), incoming as (
      select a.created_at, a.connection_id, a.ingest_run_id, ar.kind as run_kind
      from activity_events a
      ${activityRuns}
      where a.workspace_id = ${ws}::uuid and a.created_at >= ${start}::timestamptz and a.created_at < ${end}::timestamptz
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
        when b.config->>'connector' = 'commonroom' or b.completed_at is null or i.created_at <= b.completed_at
          then 'events_in_backfill'
        else 'events_in' end as metric
      from incoming i join boundaries b on b.id = i.connection_id
      where b.kind <> 'enrichment' and not (b.config ? 'provenance')
      union all
      select 'events_out' from deliveries d
      where d.workspace_id = ${ws}::uuid and d.status = 'sent'
        and d.posted_at >= ${start}::timestamptz and d.posted_at < ${end}::timestamptz
      union all
      select 'events_out' from audit_events a
      where a.workspace_id = ${ws}::uuid and a.action = 'routing.card_sent'
        and a.created_at >= ${start}::timestamptz and a.created_at < ${end}::timestamptz
      union all
      select case when coalesce(d.usage_backfill, not exists (
        select 1 from outbound_events e where e.workspace_id = d.workspace_id and e.id = d.event_id
      )) then 'events_out_backfill' else 'events_out' end
      from sink_deliveries d where d.workspace_id = ${ws}::uuid and d.status = 'sent'
        and d.sent_at >= ${start}::timestamptz and d.sent_at < ${end}::timestamptz
      union all
      select 'events_out' from destination_usage_receipts d
      where d.workspace_id = ${ws}::uuid
        and d.sent_at >= ${start}::timestamptz and d.sent_at < ${end}::timestamptz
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
    /** Freeze the exact retry payload before contacting Polar. */
    async prepareSubmission(workspaceId: string, now = new Date()) {
      const today = now.toISOString().slice(0, 10);
      return scoped(workspaceId, async (tx) => {
        const pending = await tx.execute<{
          day: string;
          metric: 'events_in' | 'events_out';
          count: string;
        }>(sql`
          select day::text, metric, coalesce(submitted_count,count)::text as count
          from usage_days where workspace_id=${workspaceId}::uuid and billed_at is null
          and day < ${today}::date and metric in ('events_in','events_out')
          order by day,metric limit 500 for update`);
        if (!pending.rows.length) return [];
        const fresh =
          await tx.execute(sql`select 1 from usage_days where workspace_id=${workspaceId}::uuid
          and rolled_up_at >= ${`${today}T00:00:00Z`}::timestamptz limit 1`);
        if (!fresh.rowCount) throw new Error('Usage sync requires a successful rollup today');
        await tx.execute(sql`update usage_days set submitted_count=coalesce(submitted_count,count)
          where workspace_id=${workspaceId}::uuid and (day,metric) in (${sql.join(
            pending.rows.map((row) => sql`(${row.day}::date,${row.metric}::text)`),
            sql`, `,
          )})`);
        return pending.rows.map((row) => ({ ...row, count: Number(row.count) }));
      });
    },
    /**
     * Whether this row's `billed_at` was actually written.
     *
     * `false` is not an error and is not nothing: the row stays pending, so
     * the caller would prepare the same batch again on its next pass. It is
     * what stops that from becoming a loop.
     */
    async acknowledgeSubmission(
      workspaceId: string,
      row: { day: string; metric: 'events_in' | 'events_out'; count: number },
      now = new Date(),
    ): Promise<boolean> {
      return scoped(workspaceId, async (tx) => {
        const done =
          await tx.execute(sql`update usage_days set billed_at=${now.toISOString()}::timestamptz
          where workspace_id=${workspaceId}::uuid and day=${row.day}::date and metric=${row.metric}
          and submitted_count=${row.count} and billed_at is null`);
        return (done.rowCount ?? 0) > 0;
      });
    },
    async rollup(workspaceId: string, now = new Date()) {
      const today = Date.parse(`${now.toISOString().slice(0, 10)}T00:00:00Z`);
      // Serialize the count and upsert together, so overlapping runs cannot
      // overwrite a newer snapshot with an older one.
      await scoped(workspaceId, async (tx) => {
        const db = usageRollupTenant(tx, workspaceId);
        const days = await db.tenant(workspaceId, async (inner) => {
          const days: { day: string; counts: UsageCount[] }[] = [];
          for (let offset = 2; offset >= 0; offset--) {
            const day = new Date(today - offset * 86400000).toISOString().slice(0, 10);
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
          -- Only an earlier success changes the receipt or its billing day.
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

/** Off is checked before any settings read, including on a migrated self-host database. */
export async function readUsageLimit(tx: TenantTx, billing: 'off' | 'polar', now = new Date()) {
  if (billing === 'off') return null;
  const month = now.toISOString().slice(0, 7);
  // Standalone workspaces retain the one-query hot path. The indexed family
  // existence probe runs in this same statement, without role/GUC changes.
  const own = (
    await tx.execute<{
      included: number | null;
      cap: number | null;
      fraction: number;
      parent: string | null;
      has_children: boolean;
      used: string;
      plan_status: string | null;
      plan_ends_at: Date | string | null;
    }>(sql`
    select s.plan_included_events as included, s.usage_cap_events as cap,
      s.plan_status, s.plan_ends_at,
      s.usage_alert_fraction as fraction, s.billing_workspace_id as parent,
      case when s.billing_workspace_id is null then exists (
        select 1 from public.billing_family_members() f where f.id <> s.workspace_id
      ) else false end as has_children,
      (select coalesce(sum(count), 0)::text from usage_days
       where workspace_id = s.workspace_id and metric in ('events_in', 'events_out')
         and day >= ${`${month}-01`}::date
         and day < (${`${month}-01`}::date + interval '1 month')) as used
    from workspace_settings s where s.workspace_id = ${tx.workspaceId}::uuid
  `)
  ).rows[0];
  const shared = own?.parent || own?.has_children ? await readBillingFamily(tx, now) : null;
  const row = shared?.policy ?? own;
  const used = shared ? shared.family.eventsIn + shared.family.eventsOut : Number(own?.used ?? 0),
    included = row?.included ?? null,
    cap = row?.cap ?? null;
  // A plan that ended PLAN_LAPSE_DAYS ago pauses the queues the same way a
  // reached cap does. Extra workspaces carry their root's mirrored plan columns.
  const endsAt = own?.plan_ends_at ? new Date(own.plan_ends_at) : null;
  const lapsed =
    own?.plan_status !== undefined &&
    own.plan_status !== null &&
    own.plan_status !== 'none' &&
    endsAt !== null &&
    now.getTime() > endsAt.getTime() + PLAN_LAPSE_DAYS * 86_400_000;
  const overCap = cap !== null && included !== null && used >= included + cap;
  return {
    month,
    used,
    included,
    cap,
    fraction: row?.fraction ?? 0.8,
    overage: included === null ? null : Math.max(0, used - included),
    /**
     * Whether the plan's included allowance has been read back from Polar.
     * `unknown` is *our* failure — reconcile has not run, or it failed — and
     * never a fact about what the customer has spent.
     */
    allowance: included === null ? ('unknown' as const) : ('known' as const),
    /*
     * A cap counts events *beyond* the allowance, so with no allowance there is
     * no cap to be over: the comparison cannot be made, and the state is `open`.
     *
     * Answering `capped` would pause every queue because our reconciliation
     * has not supplied an allowance. `get_usage` says `allowance: unknown`,
     * `get_ops_status` carries it, and one audit row a month records that a
     * workspace with a cap was evaluated without an allowance.
     */
    state: overCap || lapsed ? ('capped' as const) : ('open' as const),
    /** Why the queues are paused: the usage cap, or a plan that ended long ago. */
    pausedBy: lapsed ? ('plan_lapsed' as const) : overCap ? ('cap' as const) : null,
  };
}
