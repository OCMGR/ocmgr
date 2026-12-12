/**
 * Restore-time (RTO) and data-loss (RPO) arithmetic for the telemetry sampler.
 *
 * A point-in-time restore fetches the newest completed base backup and then
 * replays every WAL byte written after it began. The base's start LSN is
 * Barman's `begin_xlog` in that backup's `backup.info`, which is the exact point
 * replay starts from; nothing inside Postgres records it reliably (backup
 * history files are removed from pg_wal once archived, and a non-exclusive
 * backup leaves no backup_label in the data directory).
 */

/** The launch gate's F10 measurement: 12.7 MiB/s, about 48 sixteen-MiB segments a minute. */
export const DEFAULT_WAL_REPLAY_BYTES_PER_SECOND = Math.round(12.7 * 2 ** 20);

/** Doctor validates the variable; the sampler falls back to the default rather than failing. */
export function walReplayRate(env: NodeJS.ProcessEnv): number {
  const raw = env.OCMGR_WAL_REPLAY_BYTES_PER_SECOND?.trim();
  const rate = raw ? Number(raw) : Number.NaN;
  return Number.isFinite(rate) && rate > 0 ? rate : DEFAULT_WAL_REPLAY_BYTES_PER_SECOND;
}

/** PostgreSQL's `X/Y` text form: two 32-bit hexadecimal halves. */
export function parseLsn(value: unknown): bigint | undefined {
  if (typeof value !== 'string') return;
  const match = /^([0-9A-Fa-f]{1,8})\/([0-9A-Fa-f]{1,8})$/.exec(value.trim());
  if (!match) return;
  return (BigInt(`0x${match[1]}`) << 32n) + BigInt(`0x${match[2]}`);
}

/**
 * Bytes a restore from `begin` would replay to reach `current`. A current
 * position before the base (another cluster's catalog, a rewound primary) is
 * unknown rather than zero, so an alert cannot read it as "nothing to replay".
 */
export function walBytesSince(
  current: bigint | undefined,
  begin: bigint | undefined,
): number | undefined {
  if (current === undefined || begin === undefined || current < begin) return;
  return Number(current - begin);
}

export function projectedReplaySeconds(bytes: number, bytesPerSecond: number): number {
  return bytes / bytesPerSecond;
}

export interface ArchiverSample {
  enabled: boolean;
  failed: number;
  /** Epoch seconds of pg_stat_archiver.last_archived_time / last_failed_time. */
  archivedTime: number | null;
  failedTime: number | null;
  /** stats_reset and postmaster start: either changing invalidates a baseline. */
  reset: number | null;
  start: number;
}

export interface ArchiveSuccessBaseline {
  failed: number;
  archivedTime: number | null;
  reset: number | null;
  start: number;
}

/**
 * pg_stat_archiver keeps a cumulative failure count and the time of the last
 * success and the last failure, but not the count at the last success. The
 * sampler remembers it: whenever the newest event is a success, every counted
 * failure precedes it. While failing, the count since that success is the
 * difference, provided the success, the stats epoch and the postmaster are
 * unchanged; otherwise it is unknown until the next clean read.
 */
export function failuresSinceSuccess(
  sample: ArchiverSample,
  previous: ArchiveSuccessBaseline | undefined,
): { value: number | undefined; baseline: ArchiveSuccessBaseline | undefined } {
  if (!sample.enabled) return { value: undefined, baseline: undefined };
  const failing =
    sample.failedTime != null &&
    (sample.archivedTime == null || sample.failedTime > sample.archivedTime);
  const baseline: ArchiveSuccessBaseline = {
    failed: sample.failed,
    archivedTime: sample.archivedTime,
    reset: sample.reset,
    start: sample.start,
  };
  if (!failing) return { value: 0, baseline };
  // Nothing archived since the counters began: every counted failure is since.
  if (sample.archivedTime == null) return { value: sample.failed, baseline: undefined };
  if (
    previous &&
    previous.archivedTime === sample.archivedTime &&
    previous.reset === sample.reset &&
    previous.start === sample.start &&
    sample.failed >= previous.failed
  )
    return { value: sample.failed - previous.failed, baseline: previous };
  return { value: undefined, baseline: undefined };
}
