import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

/** startedAt is the backup transaction's UTC ISO timestamp, with PostgreSQL precision. */
export function backupName(startedAt: string, label: string, encrypted: boolean): string {
  const stamp = startedAt.replace(/[-:]/g, '');
  const id = randomUUID().replaceAll('-', '');
  return `ocmgr-${label ? `${label}-` : ''}${stamp}-${id}.dump${encrypted ? '.age' : ''}`;
}

/** Older archives have a whole-second UTC stamp and no run id. */
export function backupNameMatcher(label = ''): (name: string) => boolean {
  const prefix = label ? `${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-` : '';
  const pattern = new RegExp(
    `^ocmgr-${prefix}\\d{8}T\\d{6}(?:Z|\\.\\d{1,6}Z-[0-9a-f]{32})\\.dump(?:\\.age)?$`,
  );
  // A malformed stamp must never displace a usable dump in retention or restore.
  return (name) => pattern.test(name) && Number.isFinite(backupSnapshotTime(name));
}

/** Compare managed names by snapshot time, regardless of completion, copying or storage prefix. */
export function compareBackupNames(left: string, right: string): number {
  return (
    recoveryKey(left).localeCompare(recoveryKey(right), 'en') || left.localeCompare(right, 'en')
  );
}

function recoveryKey(path: string): string {
  return path
    .slice(path.lastIndexOf('/') + 1)
    .replace(
      /(\d{8}T\d{6})(?:\.(\d+))?Z/,
      (_match, second: string, fraction = '') => `${second}.${fraction.padEnd(6, '0')}Z`,
    );
}

const snapshotStamp = z.iso.datetime();

/** Managed full archives carry the database snapshot time even after a file is copied. */
export function backupSnapshotTime(name: string): number {
  const iso = name.replace(
    /^ocmgr-(?:.*-)?(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\.\d+)?Z.*$/,
    '$1-$2-$3T$4:$5:$6$7Z',
  );
  return snapshotStamp.safeParse(iso).success ? Date.parse(iso) : Number.NaN;
}

/** Only whole-second names predate publication of a manifest with each dump. */
export function isLegacyDump(name: string): boolean {
  return /\d{8}T\d{6}Z\.dump(?:\.age)?$/.test(name);
}

async function backupFile(path: string) {
  return stat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
}

/** An interrupted publication cannot satisfy automatic restore or the retention count. */
export async function localDumpPublication(dir: string, name: string) {
  const archive = await backupFile(join(dir, name));
  if (!archive?.isFile() || !archive.size) return 'incomplete';
  const sidecar = await backupFile(join(dir, `${name}.manifest.json`));
  if (!sidecar && isLegacyDump(name)) return 'legacy';
  return sidecar?.isFile() && sidecar.size > 0 ? 'complete' : 'incomplete';
}

/** Prefer published pairs. An older installation may have only archives without a manifest. */
export async function newestLocalDump(dir: string, entries: string[]): Promise<string | undefined> {
  const isFull = backupNameMatcher();
  const names = new Set(entries);
  const archives = entries
    .filter((name) => isFull(name) && !names.has(`${name}.partial`))
    .sort((a, b) => compareBackupNames(b, a));
  let fallback: string | undefined;
  for (const name of archives) {
    const state = await localDumpPublication(dir, name);
    if (state === 'complete') return name;
    if (state === 'legacy') fallback ??= name;
  }
  return fallback;
}
