/**
 * `system.backup` and `system.backup_decisions` — the two schedules ADR 0014
 * asks for, as jobs on the one queue this project has (ADR 0003).
 *
 * **Nightly, the whole database.** 03:00, because that is when a dump can hold
 * a snapshot open for a while without anybody noticing.
 *
 * **Hourly, decision/configuration tables.** These include authored notes,
 * reports, labels and keys, plus membership history because filter-selected
 * members' human statuses and snoozes live on those same rows. The archive is
 * data-only rescue material requiring the original graph/auth references;
 * `ocmgr restore --decisions` applies it on top of the nightly dump it follows
 * (`restore-decisions.ts`). Observations and activity, including manual additions
 * that cannot be fetched again, stay covered by full backups or provider PITR.
 *
 * Three properties they share, and each is a deliberate choice:
 *
 * - **Singleton queues, and a lock underneath them.** `policy: 'singleton'`
 *   stops each of these overlapping *itself*. It does nothing about the pair,
 *   because they are different queues — and 03:00 plus 03:17 means any full
 *   dump that runs longer than seventeen minutes has the hourly one starting
 *   underneath it, two `pg_dump`s reading the same database and competing for
 *   the same disk. So `backupAndRecord` takes an advisory lock in the database
 *   itself, which is the one thing every dump has in common: the second one
 *   records `skipped` and goes away, including an operator's `ocmgr
 *   backup` run by hand at the wrong moment.
 * - **They are `defineSystemJob`, and they must be.** A backup spans every
 *   workspace at once, so there is no `workspaceId` to open a tenant
 *   transaction for — and `db.tenant` would be the wrong handle anyway, since
 *   `ocmgr_app` cannot read past the row-level security a dump has to see
 *   through. They talk to Postgres as the process's own `DATABASE_URL`.
 * - **Nowhere to write is `skipped`, not failed.** An instance with no bucket
 *   and no writable `/data` is a supported way to run this — a laptop, a trial
 *   — and a job that failed every night on it would train whoever *is* watching
 *   to ignore the one night it means something. The row says `skipped`;
 *   `doctor`'s backup_target check is where an instance with no second copy is
 *   argued about, at install time, once.
 *
 * `/healthz?deep=1` is unaffected by either: it reads the canary and the queue's
 * ages, and these queues are `retryLimit: 0` with an expiry longer than any
 * plausible dump, so a slow backup is never a stuck queue.
 */
import { defineSystemJob } from '@ocmgr/jobs';
import { z } from 'zod';
import { backupAndRecord } from './backup.js';

/** 03:00 UTC every day: pg-boss reads a schedule with no zone as UTC. */
export const BACKUP_CRON = '0 3 * * *';
/**
 * Seventeen minutes past, every hour. Not on the hour: everything else in every
 * cron on every host in the world is on the hour, and a mini-dump is not worth
 * queueing behind all of it.
 */
export const BACKUP_DECISIONS_CRON = '17 * * * *';

/** Long enough for a dump of a large community, short enough to notice a hang. */
const FULL_EXPIRY_SECONDS = 6 * 60 * 60;
const DECISIONS_EXPIRY_SECONDS = 30 * 60;

export interface BackupJobOptions {
  /** The same URL the process migrates and serves with. */
  connectionString: string;
  env?: NodeJS.ProcessEnv;
}

const payload = z.object({}).loose();

/**
 * The pair, built for a process that holds a database URL.
 *
 * `retryLimit: 0` on both. A failed backup is worth a row, an alert and a look;
 * it is not worth three more attempts in the next twenty minutes against a
 * bucket that is refusing the credential, and the next scheduled run is an hour
 * or a day away in any case.
 */
export function backupJobs(options: BackupJobOptions) {
  const env = options.env ?? process.env;

  const run = async (decisions: boolean, log: (message: string) => void): Promise<void> => {
    const outcome = await backupAndRecord(
      options.connectionString,
      { decisions, ...(decisions ? { keep: 24 } : {}) },
      env,
    );
    if (outcome.status === 'skipped' || outcome.result === null) {
      log(`backup skipped: ${outcome.skipReason}`);
      return;
    }
    const { manifest, upload } = outcome.result;
    log(
      `backup ok: ${manifest.file}, ${manifest.bytes} bytes, ${
        upload === null ? 'local only' : `uploaded to ${upload.url}, verified=${upload.verified}`
      }`,
    );
  };

  return {
    nightly: defineSystemJob({
      name: 'system.backup',
      schema: payload,
      queue: { policy: 'singleton', retryLimit: 0, expireInSeconds: FULL_EXPIRY_SECONDS },
      work: { localConcurrency: 1 },
      run: async (_p, ctx) => run(false, (m) => ctx.log(m)),
    }),
    decisions: defineSystemJob({
      name: 'system.backup_decisions',
      schema: payload,
      queue: { policy: 'singleton', retryLimit: 0, expireInSeconds: DECISIONS_EXPIRY_SECONDS },
      work: { localConcurrency: 1 },
      /*
       * `keep: 24` rather than the default 14: these are small — a few tables,
       * not a community — and a day of hourly restore points is what makes the
       * mini-dump worth having at all. It does not touch the nightly dumps in
       * the same directory: `prune` counts each label's own files, which is
       * what stops the most frequent job's retention winning over the one that
       * matters.
       */
      run: async (_p, ctx) => run(true, (m) => ctx.log(m)),
    }),
  };
}
