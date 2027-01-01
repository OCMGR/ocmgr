/**
 * `ops.backup_runs` — what happened the last time this instance tried to make a
 * backup, and the last time anybody proved one could be restored (ADR 0014).
 *
 * **Why it is not in `public`.** Every table there belongs to exactly one
 * workspace, forces row-level security and carries a `tenant_isolation` policy;
 * three separate checks assert it (`packages/db/test/migrations.test.ts`,
 * `isolation.test.ts` and `doctor`'s `rls`), and the allowlist that excuses the
 * `auth_*` tables is asserted equal to `schema.AUTH_TABLES` so it cannot grow
 * by accident (including the IdP trust/replay pair in ADR 0056). A backup spans
 * every workspace at once, so this row has no `workspace_id`. A separate schema,
 * like pg-boss's, avoids another exemption list in all three checkers.
 *
 * A schema of its own wins on more than tidiness. The row counts in a backup
 * manifest are counts of `public`, and `restore-test` compares them against the
 * restored database — so a `public.backup_runs` would be a table that *writes
 * itself* while the check that reads it is running, and the yardstick would
 * wobble by one row every night for no reason anybody would enjoy diagnosing.
 * Out here it is neither dumped as tenant data nor counted.
 *
 * The boundary is grants, as it is for the `auth_*` tables: `ocmgr_app`
 * may SELECT (that is `GET /v1/ops`) and nothing more, and the writer is the
 * migrator-owned connection the backup itself already holds. A tenant
 * transaction can read that a backup happened; it cannot invent one.
 *
 * Rows are append-only by convention rather than by trigger: a restore test is
 * its own row, not an update to the backup it read, so "the last backup" and
 * "the last restore test" are two reads of the same small table and neither
 * rewrites history.
 */
import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgSchema,
  text,
  uuid,
} from 'drizzle-orm/pg-core';
import { timestamptz } from './tenant.js';
import { bytea } from './vault.js';

/** As `tables.ts` defines it: a JSON object, not any JSON value. */
type Json = Record<string, unknown>;

export const opsSchema = pgSchema('ops');

/** What one run was: the two backups ADR 0014 asks for, and the proof. */
export const BACKUP_RUN_KINDS = ['full', 'decisions', 'restore_test'] as const;
export type BackupRunKind = (typeof BACKUP_RUN_KINDS)[number];

/**
 * `skipped` is not a failure and matters as much as the other two: an instance
 * with no bucket and no writable `/data` has nothing to back up *to*, and the
 * nightly job saying so every night is the honest report. A `failed` row is a
 * backup that was configured and did not happen.
 */
export const BACKUP_RUN_STATUSES = ['ok', 'failed', 'skipped'] as const;
export type BackupRunStatus = (typeof BACKUP_RUN_STATUSES)[number];

export const backupRuns = opsSchema.table(
  'backup_runs',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    kind: text('kind').notNull(),
    status: text('status').notNull(),
    startedAt: timestamptz('started_at').notNull().defaultNow(),
    finishedAt: timestamptz('finished_at').notNull().defaultNow(),
    /** The dump's file name, or the one a restore test read. */
    file: text('file'),
    /** Of the file as written — the ciphertext when it is encrypted. */
    bytes: bigint('bytes', { mode: 'number' }),
    sha256: text('sha256'),
    /** `s3://bucket/key` when it left the machine, else the local directory. */
    target: text('target'),
    /** Whether an off-machine copy was made *and* read back with a HEAD. */
    offMachine: boolean('off_machine').notNull().default(false),
    encrypted: boolean('encrypted').notNull().default(false),
    /** The whole manifest, or a restore test's checks. Never a credential. */
    details: jsonb('details').$type<Json>().notNull().default({}),
    /** Why it failed, in the failing tool's words. */
    error: text('error'),
  },
  (t) => [
    check('backup_runs_kind_check', sql`${t.kind} in ('full', 'decisions', 'restore_test')`),
    check('backup_runs_status_check', sql`${t.status} in ('ok', 'failed', 'skipped')`),
    /** Every read of this table is "the newest of this kind". */
    index('backup_runs_kind_finished_idx').on(t.kind, t.finishedAt.desc()),
  ],
);

/** Instance registration of successful delivery, shared by sweep and explicit recovery. */
export const eventsDeliveryState = opsSchema.table(
  'events_delivery_state',
  {
    singleton: boolean('singleton').primaryKey().default(true),
    availableSince: timestamptz('available_since').notNull().defaultNow(),
  },
  (t) => [check('events_delivery_state_singleton', sql`${t.singleton} = true`)],
);

/**
 * What the hosted control plane last said about this instance's subscription. One
 * row, or none on a self-hosted install. The app role reads it and cannot write it:
 * only the signed `/webhooks/control/hosting` route does, as the owner role.
 */
export const hostingState = opsSchema.table(
  'hosting_state',
  {
    singleton: boolean('singleton').primaryKey().default(true),
    status: text('status').notNull(),
    /** From here every write is refused; `null` while nothing is owed. */
    readOnlyAt: timestamptz('read_only_at'),
    /** From here ingest and background jobs stop too. */
    pausedAt: timestamptz('paused_at'),
    /** When a cancelled subscription that still works will end. It stops nothing by itself. */
    endsAt: timestamptz('ends_at'),
    /** Where the customer manages payment. */
    manageUrl: text('manage_url'),
    /** When the control plane signed this state; an older one never replaces it. */
    sentAt: timestamptz('sent_at').notNull(),
    receivedAt: timestamptz('received_at').notNull().defaultNow(),
  },
  (t) => [
    check('hosting_state_singleton', sql`${t.singleton} = true`),
    check('hosting_state_status_check', sql`${t.status} in ('active', 'past_due', 'canceled')`),
    check(
      'hosting_state_order_check',
      sql`${t.pausedAt} is null or (${t.readOnlyAt} is not null and ${t.pausedAt} >= ${t.readOnlyAt})`,
    ),
  ],
);

/**
 * The day's salt for tracked-link visitor and network hashes (ADR 0046), shared so
 * a restart or a second Machine does not make one browser look like several. No
 * role reads this: `ops.link_day_salt()` draws today's and destroys every other.
 */
export const linkDaySalts = opsSchema.table('link_day_salts', {
  day: date('day').primaryKey(),
  salt: bytea('salt').notNull(),
});

/** Durable, instance-owned progress for the Release A publication copy. No event payloads. */
export const outboundPublicationsBackfill = opsSchema.table('outbound_publications_backfill', {
  workspaceId: uuid('workspace_id').primaryKey(),
  lastCreatedAt: timestamptz('last_created_at'),
  lastId: uuid('last_id'),
  rowsScanned: bigint('rows_scanned', { mode: 'number' }).notNull().default(0),
  rowsCopied: bigint('rows_copied', { mode: 'number' }).notNull().default(0),
  startedAt: timestamptz('started_at').notNull().defaultNow(),
  updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  nextBatchAt: timestamptz('next_batch_at').notNull().defaultNow(),
  lastLoggedAt: timestamptz('last_logged_at'),
  /** Consecutive pages rolled back on a busy row; reset by the next copied page. */
  busyCount: integer('busy_count').notNull().default(0),
  busySince: timestamptz('busy_since'),
  /** A contended workspace waits so the others keep copying. */
  deferredUntil: timestamptz('deferred_until'),
  /** Busy pages at the floor in this streak; each doubles the next wait. */
  deferrals: integer('deferrals').notNull().default(0),
  /** Rows per page: halved by a busy page (floor 50), doubled by a copied one. */
  pageSize: integer('page_size').notNull().default(1000),
  completedAt: timestamptz('completed_at'),
});
