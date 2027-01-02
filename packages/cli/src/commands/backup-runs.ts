/**
 * Writing to `ops.backup_runs` — the record of whether this instance is
 * actually backing itself up (ADR 0014).
 *
 * A JSON file beside the dump is enough for `restore-test`, but invisible to
 * `GET /v1/ops`; on the hosted stack its directory does not survive the next
 * deploy. Recording runs in the database makes the last success visible without
 * searching a bucket listing.
 *
 * Two decisions.
 *
 * **Failures are rows too.** A table of successes cannot distinguish "backed up
 * at 03:00 as always" from "has not run since Tuesday and nobody noticed",
 * which is the failure mode of every backup system there has ever been. So the
 * command records what happened either way and then re-throws.
 *
 * **Recording never fails the run.** A backup that reached the bucket and then
 * could not write its own history is a successful backup, and turning it into a
 * failed one would be the bookkeeping deciding the fact. The write is best
 * effort, and what went wrong comes back to the caller to print rather than
 * disappearing.
 *
 * The connection is a short-lived `pg.Client` on the same URL the dump was
 * taken from, deliberately not `@ocmgr/db`'s tenant handle: this row
 * belongs to the instance, `ocmgr_app` may only read it (migration 0041),
 * and the process writing it already holds exactly the credential the table's
 * owner uses.
 */

import type { schema } from '@ocmgr/db';
import { databaseClient } from '@ocmgr/db';

type BackupRunKind = (typeof schema.BACKUP_RUN_KINDS)[number];
type BackupRunStatus = (typeof schema.BACKUP_RUN_STATUSES)[number];

export interface BackupRunRecord {
  kind: BackupRunKind;
  status: BackupRunStatus;
  startedAt: Date;
  finishedAt?: Date;
  file?: string | null;
  bytes?: number | null;
  sha256?: string | null;
  /** `s3://bucket/key`, or the directory the dump was written to. */
  target?: string | null;
  /** The copy left the machine *and* a HEAD read it back. */
  offMachine?: boolean;
  encrypted?: boolean;
  /** The manifest, or a restore test's checks. Never a credential. */
  details?: Record<string, unknown>;
  error?: string | null;
}

export interface RecordOutcome {
  id: string | null;
  /** Why the row could not be written, when it could not. */
  error: string | null;
}

export async function recordBackupRun(url: string, run: BackupRunRecord): Promise<RecordOutcome> {
  const client = databaseClient({ connectionString: url, connectionTimeoutMillis: 10_000 });
  // An ended session is an `error` event as well as a rejected query; unheard,
  // it would crash the worker this runs in. The query's rejection is the answer.
  client.on('error', () => undefined);
  try {
    await client.connect();
    const { rows } = await client.query<{ id: string }>(
      `insert into ops.backup_runs
         (kind, status, started_at, finished_at, file, bytes, sha256, target,
          off_machine, encrypted, details, error)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12)
       returning id`,
      [
        run.kind,
        run.status,
        run.startedAt,
        run.finishedAt ?? new Date(),
        run.file ?? null,
        run.bytes ?? null,
        run.sha256 ?? null,
        run.target ?? null,
        run.offMachine ?? false,
        run.encrypted ?? false,
        JSON.stringify(run.details ?? {}),
        run.error ?? null,
      ],
    );
    return { id: rows[0]?.id ?? null, error: null };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      id: null,
      error: /relation "ops.backup_runs" does not exist|schema "ops" does not exist/.test(message)
        ? 'ops.backup_runs does not exist yet — run `ocmgr migrate`'
        : message,
    };
  } finally {
    await client.end().catch(() => undefined);
  }
}
