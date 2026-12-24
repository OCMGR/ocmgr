import { z } from 'zod';
import {
  getSmallObject,
  keyFor,
  listCommonPrefixes,
  type S3Target,
  s3Request,
} from './commands/backup-s3.js';
import { parseLsn } from './restore-projection.js';

/** No input or native URL-parser errors may escape this credential boundary. */
function catalogTarget(value: string): S3Target | undefined {
  try {
    const url = new URL(value);
    const [bucket, ...directory] = url.pathname.slice(1).split('/').map(decodeURIComponent);
    if (
      url.protocol !== 'https:' ||
      !url.username ||
      !url.password ||
      !url.hostname ||
      url.search ||
      url.hash ||
      !bucket ||
      !/^[a-zA-Z0-9._-]+$/.test(bucket)
    )
      return;
    return {
      endpoint: url.origin,
      bucket,
      prefix: directory.join('/').replace(/\/+$/, ''),
      accessKeyId: decodeURIComponent(url.username),
      secretAccessKey: decodeURIComponent(url.password),
      region: 'auto',
      sessionToken: null,
    };
  } catch {
    return;
  }
}

export const BarmanCatalogUrl = z.string().refine((value) => catalogTarget(value) !== undefined, {
  message: 'must be an https URL with a username, password and bucket path',
});

export const BACKUP_INFO_MAX_BYTES = 64 * 1024;

const catalogTimestamp = z.iso.datetime({ offset: true });

/** Barman timestamps include microseconds and a timezone; never infer a local timezone. */
function timestamp(value: string | undefined): number | undefined {
  if (!value || !/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)$/.test(value))
    return;
  const iso = value.replace(' ', 'T');
  if (!catalogTimestamp.safeParse(iso).success) return;
  const time = Date.parse(iso);
  return Number.isFinite(time) ? time : undefined;
}

export interface BackupInfo {
  status: string;
  beginTime?: number | undefined;
  endTime?: number | undefined;
  /** begin_xlog: the LSN a point-in-time restore from this base replays from. */
  beginLsn?: bigint | undefined;
  systemId?: string | undefined;
}

export function parseBackupInfo(text: string): BackupInfo {
  if (Buffer.byteLength(text) > BACKUP_INFO_MAX_BYTES)
    throw new Error('Catalog object exceeds 64 KiB');
  const fields = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(status|begin_time|end_time|begin_xlog|systemid)\s*=(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1] ?? '';
    if (fields.has(key)) throw new Error('Duplicate catalog field');
    let value = (match[2] ?? '').trim();
    if (
      (value.startsWith("'") && value.endsWith("'")) ||
      (value.startsWith('"') && value.endsWith('"'))
    )
      value = value.slice(1, -1);
    fields.set(key, value);
  }
  const status = fields.get('status');
  if (!status || !/^[A-Z_]+$/.test(status) || status === 'NONE')
    throw new Error('Missing or invalid catalog status');
  return {
    status,
    beginTime: timestamp(fields.get('begin_time')),
    endTime: timestamp(fields.get('end_time')),
    beginLsn: parseLsn(fields.get('begin_xlog')),
    systemId: fields.get('systemid'),
  };
}

function idTime(id: string): number | undefined {
  return timestamp(id.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)$/, '$1-$2-$3T$4:$5:$6Z'));
}

/** Statuses barman-cloud writes while a base is still being taken. */
const IN_PROGRESS = new Set(['EMPTY', 'STARTED', 'WAITING_FOR_WALS', 'SYNCING']);

/** An attempt still in progress after this long is treated as failed. */
export const BASE_BACKUP_STALE_MS = 2 * 60 * 60_000;

export interface CatalogEntry {
  status: string;
  /** begin_time, or the time in the entry's ID when begin_time is absent. */
  beginTime?: number | undefined;
}

export interface CatalogSnapshot {
  endTime?: number | undefined;
  /** The newest DONE base's start LSN; absent when that backup.info lacks one. */
  beginLsn?: bigint | undefined;
  systemId?: string | undefined;
  /**
   * Readable entries newer than the newest DONE base, newest first. When no
   * DONE base is among the entries read, every readable entry read.
   */
  sinceDone: CatalogEntry[];
  partial: boolean;
}

/**
 * Whether base backups are failing: any entry newer than the newest DONE base
 * that ended without DONE (FAILED or another terminal status), or that has been
 * in progress for more than two hours. postgres-flex retries a failed base
 * within the hour, so the newest entry alone is usually a young attempt even
 * while every base before it failed; one young attempt by itself is not a
 * failure.
 */
export function baseBackupFailing(sinceDone: readonly CatalogEntry[], now: number): boolean {
  return sinceDone.some(
    (entry) =>
      !IN_PROGRESS.has(entry.status) ||
      (entry.beginTime !== undefined && now - entry.beginTime > BASE_BACKUP_STALE_MS),
  );
}

/** The caller supplies one ten-second signal for listing, GETs and retry waits. */
export async function readBarmanCatalog(
  value: string,
  signal: AbortSignal,
  request = s3Request,
): Promise<CatalogSnapshot> {
  const target = catalogTarget(value);
  if (!target) throw new Error('Invalid barman catalog configuration');
  const prefix = keyFor(target, 'base/');
  const listing = await listCommonPrefixes(target, prefix, signal, request);
  const ids = listing.prefixes.flatMap((path) => {
    const id = path.startsWith(prefix) ? path.slice(prefix.length, -1) : '';
    return path.endsWith('/') && /^\d{8}T\d{6}$/.test(id) && idTime(id) !== undefined ? [id] : [];
  });
  const result: CatalogSnapshot = {
    sinceDone: [],
    partial: listing.partial || ids.length !== listing.prefixes.length,
  };
  const newest = [...new Set(ids)].sort().reverse().slice(0, 5);
  for (const id of newest) {
    try {
      signal.throwIfAborted();
      const info = parseBackupInfo(
        await getSmallObject(
          target,
          `${prefix}${id}/backup.info`,
          signal,
          BACKUP_INFO_MAX_BYTES,
          request,
        ),
      );
      if (info.status !== 'DONE') {
        result.sinceDone.push({ status: info.status, beginTime: info.beginTime ?? idTime(id) });
        continue;
      }
      result.endTime = info.endTime;
      result.beginLsn = info.beginLsn;
      result.systemId = info.systemId;
      if (info.endTime === undefined) result.partial = true;
      break;
    } catch {
      result.partial = true;
      if (signal.aborted) break;
    }
  }
  if (result.endTime === undefined) result.partial = true;
  return result;
}
