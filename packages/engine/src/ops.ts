import { SAFE_IMPORT_ERROR } from './run-error.js';
/**
 * "Is this workspace's pipeline moving?" — the half of the ops report that is
 * about a tenant rather than about the instance (ADR 0003).
 *
 * The queue's own state lives in `@ocmgr/jobs` and is instance-wide; this
 * is what a workspace can be asked through `db.tenant`: when each connection
 * last heard anything, how its last ingest ended, and whether routing is
 * getting its messages out. Together they answer the question somebody actually
 * has at 9am, which is never "how deep is `route.deliver`" but "has anything
 * arrived since yesterday, and did it reach the channel".
 *
 * Everything here is a count or a timestamp. No member, no address, no title —
 * an ops report is the one read that an operator makes about a community they
 * may have no business reading, and it should stay boring enough that nobody
 * has to think about that.
 */

import type { TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { z } from 'zod';

const CallTotals = z.object({ calls: z.number(), refunded: z.number() });
export const InstanceJudgmentUsage = z.object({
  month: z.string(),
  calls: z.number(),
  refunded: z.number(),
  optedOutWorkspaces: z.number(),
  match: CallTotals,
  tone: CallTotals,
});
export type InstanceJudgmentUsage = z.infer<typeof InstanceJudgmentUsage>;

import { getJudgmentUsage, type JudgmentUsageView } from './judgment.js';
import { type KeyVersionStatus, keyVersionStatus } from './key-version.js';

export interface OpsConnection {
  id: string;
  name: string;
  kind: string;
  status: string;
  /** The newest activity this connection has ever carried. */
  lastEventAt: string | null;
  /** When an ingest last finished cleanly. */
  lastSuccessAt: string | null;
  /** How the most recent run went, whatever its outcome. */
  lastRun: {
    kind: string;
    status: string;
    startedAt: string;
    finishedAt: string | null;
    /** The failure, when there was one. */
    error: string | null;
  } | null;
}

export interface OpsRouting {
  rules: number;
  enabledRules: number;
  /** Deliveries made and not yet posted: the queue's work, seen from the graph. */
  pending: number;
  sent: number;
  /** A rule that cannot post — a scope, a channel, a bot nobody invited. */
  skipped: number;
  failed: number;
  /** The newest card actually posted, which is what "routing works" looks like. */
  lastPostedAt: string | null;
}

/** Shared history must not relay provider text, including previously stored errors. */
export const SAFE_BACKUP_ERROR =
  'The backup operation did not complete. Ask the instance operator to check the backup configuration and retry.';

/** Provider manifests and restored database errors are not shared diagnostics. */
const RestoreHistoryDetails = z.object({
  checks: z
    .array(
      z.object({
        name: z.enum(['migrations', 'row_counts', 'rls', 'tenant_read', 'vault', 'decisions']),
        ok: z.boolean(),
        status: z.enum(['ok', 'failed', 'skipped']).optional(),
      }),
    )
    .max(6),
  seconds: z.number().finite().nonnegative().optional(),
});

/** The only manifest fields admitted to instance-wide restore history. */
export const RestoreHistoryMetadata = z.object({
  bytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable().catch(null),
  encrypted: z.boolean().catch(false),
});

/** Project at both write and read boundaries, including historical rows. */
export function safeRestoreDetails(value: unknown) {
  const parsed = RestoreHistoryDetails.safeParse(value);
  if (!parsed.success) return null;
  return {
    ...parsed.data,
    checks: parsed.data.checks.map((check) => ({
      ...check,
      detail:
        check.status === 'skipped'
          ? 'This verification check did not apply.'
          : check.ok
            ? 'Verification passed.'
            : 'Verification failed. Ask the instance operator to inspect the restore-test report.',
    })),
  };
}

/** One row of `ops.backup_runs`, as the ops report renders it. */
export interface OpsBackupRun {
  kind: string;
  status: string;
  at: string;
  file: string | null;
  bytes: number | null;
  target: string | null;
  /** The copy reached a bucket *and* a HEAD read it back. */
  offMachine: boolean;
  encrypted: boolean;
  error: string | null;
}

export interface OpsBackups {
  /** The newest run of any kind, whether it worked or not. */
  last: OpsBackupRun | null;
  /** Hours since the newest run that *succeeded*; `null` when none ever has. */
  ageHours: number | null;
  /** The last time anybody proved a dump restores, and what it found. */
  lastRestoreTest: (OpsBackupRun & { checks: unknown }) | null;
  /**
   * `false` on an instance whose migrations predate `ops.backup_runs`, or where
   * the app role cannot read it. Distinguishes "no backup has ever run" from
   * "this surface cannot see whether one has", which are not the same news.
   */
  known: boolean;
}

export const PublicationsBackfillStatus = z.object({
  /** `contended`: the last pages rolled back on busy rows; the cursor has not moved since `busySince`. */
  state: z.enum(['not_started', 'running', 'contended', 'complete']),
  rowsScanned: z.number().int().nonnegative(),
  rowsCopied: z.number().int().nonnegative(),
  busyPages: z.number().int().nonnegative(),
  busySince: z.string().nullable(),
  deferredUntil: z.string().nullable(),
  updatedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
});

export interface WorkspaceOps {
  publicationsBackfill: z.infer<typeof PublicationsBackfillStatus>;
  usage: {
    lastRollupAt: string | null;
    lastSyncAt: string | null;
    /**
     * Whether this workspace's cap can be evaluated at all.
     *
     * `unknown` means it has a cap and no `plan_included_events`, which is a
     * reconcile of ours that has not run or has failed. Nothing is paused for
     * it — which is exactly why an operator has to be able to
     * see it here, since the customer will not notice anything at all.
     */
    allowance: 'known' | 'unknown' | 'not_applicable';
  };
  connections: OpsConnection[];
  routing: OpsRouting;
  /**
   * The instance judgment provider (ADR 0035): whether one is switched
   * on, whether a key is stored, and how many calls this month has spent
   * against the cap.
   *
   * A count and a cap, like everything else here. It is on the ops report
   * rather than on a screen of its own because the two questions an operator
   * has about it — "is this workspace sending anything to a third party?" and
   * "has it run out?" — are ops questions, and the second is invisible
   * otherwise: a workspace over its cap simply stops getting judgments, which
   * is by design and looks exactly like a workspace that never had any.
   */
  judgment: JudgmentUsageView;
  /**
   * The workspace's stored blocking keys against the key version this code
   * writes. `behind` is a workspace whose `keys.rebuild` has not finished,
   * whose matches are deferring themselves meanwhile; `staleKeys` of
   * `totalKeys` is the rebuild's progress.
   */
  keys: KeyVersionStatus;
}

const iso = (v: Date | string | null): string | null =>
  v === null ? null : v instanceof Date ? v.toISOString() : new Date(v).toISOString();

interface ConnectionRow {
  [column: string]: unknown;
  id: string;
  name: string;
  kind: string;
  status: string;
  last_event_at: Date | string | null;
  last_success_at: Date | string | null;
  run_kind: string | null;
  run_status: string | null;
  run_started_at: Date | string | null;
  run_finished_at: Date | string | null;
  run_error: string | null;
}

interface RoutingRow {
  [column: string]: unknown;
  rules: number | string;
  enabled_rules: number | string;
  pending: number | string;
  sent: number | string;
  skipped: number | string;
  failed: number | string;
  last_posted_at: Date | string | null;
}

/**
 * Every connection with its last run, in one query.
 *
 * A lateral join rather than a second round trip per connection: a workspace has
 * a handful of connections and thousands of runs, and
 * `ingest_runs_connection_started_idx` makes each side of it an index read.
 */
export async function workspaceOps(tx: TenantTx): Promise<WorkspaceOps> {
  const connections = (
    await tx.execute<ConnectionRow>(sql`
      select c.id, c.name, c.kind::text as kind, c.status::text as status,
             c.last_event_at, c.last_success_at,
             r.kind::text as run_kind, r.status::text as run_status,
             r.started_at as run_started_at, r.finished_at as run_finished_at,
             r.error as run_error
      from connections c
      left join lateral (
        select ir.kind, ir.status, ir.started_at, ir.finished_at, ir.error
        from ingest_runs ir
        where ir.connection_id = c.id
        order by ir.started_at desc
        limit 1
      ) r on true
      order by c.kind, c.name
    `)
  ).rows;

  const [routing] = (
    await tx.execute<RoutingRow>(sql`
      select
        (select count(*) from routing_rules where deleted_at is null)::int as rules,
        (select count(*) from routing_rules where deleted_at is null and enabled)::int
          as enabled_rules,
        (select count(*) from deliveries where status = 'pending')::int as pending,
        (select count(*) from deliveries where status = 'sent')::int as sent,
        (select count(*) from deliveries where status = 'skipped')::int as skipped,
        (select count(*) from deliveries where status = 'failed')::int as failed,
        (select max(posted_at) from deliveries) as last_posted_at
    `)
  ).rows;

  const usage = (
    await tx.execute<{ rollup: Date | null; sync: Date | null }>(
      sql`select max(rolled_up_at) as rollup, max(billed_at) as sync from usage_days`,
    )
  ).rows[0];
  const plan = (
    await tx.execute<{ included: number | null; cap: number | null }>(
      sql`select plan_included_events as included, usage_cap_events as cap from workspace_settings limit 1`,
    )
  ).rows[0];
  const judgment = await getJudgmentUsage(tx);
  const keys = await keyVersionStatus(tx);
  const progress = (
    await tx.execute<{
      rows_scanned: string;
      rows_copied: string;
      updated_at: Date;
      completed_at: Date | null;
      busy_count: number;
      busy_since: Date | null;
      deferred_until: Date | null;
    }>(sql`select rows_scanned, rows_copied, updated_at, completed_at,
      busy_count, busy_since, deferred_until
    from ops.outbound_publications_backfill where workspace_id = ${tx.workspaceId}::uuid`)
  ).rows[0];
  return {
    publicationsBackfill: {
      state: !progress
        ? 'not_started'
        : progress.completed_at
          ? 'complete'
          : progress.busy_count >= 3
            ? 'contended'
            : 'running',
      rowsScanned: Number(progress?.rows_scanned ?? 0),
      rowsCopied: Number(progress?.rows_copied ?? 0),
      busyPages: Number(progress?.busy_count ?? 0),
      busySince: iso(progress?.busy_since ?? null),
      deferredUntil: iso(progress?.deferred_until ?? null),
      updatedAt: iso(progress?.updated_at ?? null),
      completedAt: iso(progress?.completed_at ?? null),
    },
    judgment,
    keys,
    usage: {
      lastRollupAt: iso(usage?.rollup ?? null),
      lastSyncAt: iso(usage?.sync ?? null),
      allowance:
        plan?.cap == null
          ? ('not_applicable' as const)
          : plan.included == null
            ? ('unknown' as const)
            : ('known' as const),
    },
    connections: connections.map((c) => ({
      id: c.id,
      name: c.name,
      kind: c.kind,
      status: c.status,
      lastEventAt: iso(c.last_event_at),
      lastSuccessAt: iso(c.last_success_at),
      lastRun:
        c.run_status === null
          ? null
          : {
              kind: c.run_kind ?? 'backfill',
              status: c.run_status,
              startedAt: iso(c.run_started_at) as string,
              finishedAt: iso(c.run_finished_at),
              error: c.run_error === null ? null : SAFE_IMPORT_ERROR,
            },
    })),
    routing: {
      rules: Number(routing?.rules ?? 0),
      enabledRules: Number(routing?.enabled_rules ?? 0),
      pending: Number(routing?.pending ?? 0),
      sent: Number(routing?.sent ?? 0),
      skipped: Number(routing?.skipped ?? 0),
      failed: Number(routing?.failed ?? 0),
      lastPostedAt: iso(routing?.last_posted_at ?? null),
    },
  };
}

interface BackupRunRow {
  [column: string]: unknown;
  kind: string;
  status: string;
  finished_at: Date | string;
  file: string | null;
  bytes: string | number | null;
  target: string | null;
  off_machine: boolean;
  encrypted: boolean;
  details: unknown;
  error: string | null;
}

const backupRun = (r: BackupRunRow): OpsBackupRun => ({
  kind: r.kind,
  status: r.status,
  at: iso(r.finished_at) as string,
  // Restore manifests and bucket listing keys are provider-controlled. They
  // must not become arbitrary strings visible to every workspace on the host.
  file: r.kind === 'restore_test' ? null : r.file,
  bytes:
    r.kind === 'restore_test'
      ? RestoreHistoryMetadata.parse({ bytes: r.bytes === null ? null : Number(r.bytes) }).bytes
      : r.bytes === null
        ? null
        : Number(r.bytes),
  target: r.kind === 'restore_test' ? null : r.target,
  offMachine: r.off_machine,
  encrypted:
    r.kind === 'restore_test'
      ? RestoreHistoryMetadata.parse({ encrypted: r.encrypted }).encrypted
      : r.encrypted,
  error: r.error === null ? null : SAFE_BACKUP_ERROR,
});

/**
 * "Is this instance backing itself up, and has anybody proved it?" (ADR 0014).
 *
 * Instance-wide rather than per-workspace — a backup covers every tenant at
 * once — which is why it is read from `ops.backup_runs` rather than from a
 * table with a `workspace_id`, and why `ocmgr_app` is granted SELECT on it
 * and nothing else (migration 0041). It is reported beside the queue for the
 * same reason the queue is: both are facts about the installation that the
 * person holding the admin scope is the one who has to act on.
 *
 * A database migrated before that table existed answers `known: false` rather
 * than raising, because "this surface cannot see" and "no backup has ever
 * happened" are different news and only one of them is an emergency.
 */
export async function backupOps(tx: TenantTx): Promise<OpsBackups> {
  let rows: BackupRunRow[];
  try {
    // Pick the latest run and success for each backup kind in the same snapshot
    // as the last restore test. Hourly attempts can outnumber weekly proofs.
    rows = (
      await tx.execute<BackupRunRow>(sql`
        select r.kind, r.status, r.finished_at, r.file, r.bytes, r.target, r.off_machine,
               r.encrypted, r.details, r.error
          from (values ('restore_test', false), ('full', false), ('decisions', false),
                       ('full', true), ('decisions', true)) as wanted(kind, success_only)
          cross join lateral (
            select * from ops.backup_runs
             where kind = wanted.kind and (not wanted.success_only or status = 'ok')
             order by finished_at desc nulls last, id desc
             limit 1
          ) r
         order by r.finished_at desc, r.id desc
      `)
    ).rows;
  } catch {
    return { last: null, ageHours: null, lastRestoreTest: null, known: false };
  }
  const backups = rows.filter((r) => r.kind !== 'restore_test');
  const succeeded = backups.find((r) => r.status === 'ok');
  const test = rows.find((r) => r.kind === 'restore_test');
  const at = succeeded === undefined ? null : new Date(succeeded.finished_at).getTime();
  return {
    last: backups[0] === undefined ? null : backupRun(backups[0]),
    ageHours: at === null ? null : Math.max(0, Math.round((Date.now() - at) / 36e5)),
    lastRestoreTest:
      test === undefined ? null : { ...backupRun(test), checks: safeRestoreDetails(test.details) },
    known: true,
  };
}

/**
 * Instance judgment totals for this UTC month: an operator's number, not a
 * workspace's. One aggregate read on the sweeper, whose grant on
 * `judgment_usage` is its counters and on `workspace_settings` the opt-out flag
 * (migration 0152); no workspace id leaves the query. Reached only from the
 * terminal (`ocmgr jobs status`; a stdio MCP server refuses `get_ops_status`,
 * which needs admin), never from a hosted
 * workspace's REST or MCP surface, where it would tell one tenant about the
 * others.
 */
export async function instanceJudgmentUsage(
  db: Pick<import('@ocmgr/db').TenantDb, 'sweeper'>,
  now = new Date(),
): Promise<InstanceJudgmentUsage> {
  const month = now.toISOString().slice(0, 7);
  const [row] = await db.sweeper(
    async (tx) =>
      (
        await tx.execute<{
          match_calls: string;
          match_refunded: string;
          tone_calls: string;
          tone_refunded: string;
          opted_out: string;
        }>(sql`
          select
            coalesce(sum(calls) filter (where purpose = 'match'), 0)::text as match_calls,
            coalesce(sum(refunded) filter (where purpose = 'match'), 0)::text as match_refunded,
            coalesce(sum(calls) filter (where purpose = 'tone'), 0)::text as tone_calls,
            coalesce(sum(refunded) filter (where purpose = 'tone'), 0)::text as tone_refunded,
            (select count(*) from workspace_settings where judgment_enabled = false)::text as opted_out
          from judgment_usage
          where provider = 'jev' and month = ${month}
        `)
      ).rows,
  );
  const match = {
    calls: Number(row?.match_calls ?? 0),
    refunded: Number(row?.match_refunded ?? 0),
  };
  const tone = { calls: Number(row?.tone_calls ?? 0), refunded: Number(row?.tone_refunded ?? 0) };
  return {
    month,
    calls: match.calls + tone.calls,
    refunded: match.refunded + tone.refunded,
    optedOutWorkspaces: Number(row?.opted_out ?? 0),
    match,
    tone,
  };
}
