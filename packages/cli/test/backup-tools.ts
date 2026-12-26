/**
 * Are `pg_dump`, `pg_restore` and `age` reachable, and if not, are they simply
 * somewhere unusual?
 *
 * The backup suites drive the real binaries — a mocked `pg_dump` would prove
 * nothing about a restore — so they skip themselves when the tools are absent,
 * the same way the database suites skip without Docker. `OCMGR_REQUIRE_
 * BACKUP_TOOLS=1` turns the skip into a failure, which is what CI sets: a
 * backup suite that quietly disappears from a green run is worse than a red one.
 *
 * The PATH search exists because of Homebrew. `brew install libpq` is the macOS
 * way to get `pg_dump`, and libpq is keg-only, so the binaries land in
 * `/opt/homebrew/opt/libpq/bin` and on nobody's PATH. Debian puts them in
 * `/usr/lib/postgresql/<major>/bin` when `postgresql-client-common`'s wrapper is
 * not installed. Looking in both is the difference between a suite that runs on
 * a developer's machine and one that always skips there.
 */
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';

import { ageReadsPostQuantum } from '../src/commands/backup.js';

// Public half only. A plausible prefix cannot exercise age's recipient parser.
export const pqRecipient = readFileSync(
  new URL('./fixtures/backup-pq-recipient.txt', import.meta.url),
  'utf8',
).trim();

/** Independent manifest-authentication keys shared by the backup/restore fixtures. */
const manifestKeys = generateKeyPairSync('ed25519');
export const backupSigningKey = Buffer.from(
  manifestKeys.privateKey.export({ format: 'der', type: 'pkcs8' }),
).toString('base64');
export const backupVerifyKey = Buffer.from(
  manifestKeys.publicKey.export({ format: 'der', type: 'spki' }),
).toString('base64');

/**
 * Whether the installed age reads `age1pq1…` recipients (1.3+). The suites
 * that need it return early without one, so under OCMGR_REQUIRE_BACKUP_TOOLS=1
 * (what CI sets) an old age is a failure rather than a quietly green run.
 */
export function hasPostQuantumAge(): boolean {
  ensureBackupToolsOnPath();
  const version = spawnSync('age', ['--version'], { encoding: 'utf8' });
  const ok = version.status === 0 && ageReadsPostQuantum(version.stdout);
  if (!ok && process.env.OCMGR_REQUIRE_BACKUP_TOOLS === '1') {
    throw new Error(
      `OCMGR_REQUIRE_BACKUP_TOOLS=1 but age ${version.stdout?.trim() || 'is missing'} cannot read post-quantum recipients; install age 1.3 or later (brew upgrade age)`,
    );
  }
  return ok;
}

const CANDIDATES = [
  '/opt/homebrew/opt/libpq/bin',
  '/usr/local/opt/libpq/bin',
  '/usr/lib/postgresql',
  '/opt/homebrew/bin',
  '/usr/local/bin',
];

function onPath(tool: string): boolean {
  return spawnSync(tool, ['--version'], { stdio: 'ignore' }).status === 0;
}

/** Put Homebrew's and Debian's usual hiding places on PATH, newest major first. */
export function ensureBackupToolsOnPath(): void {
  const extra: string[] = [];
  for (const dir of CANDIDATES) {
    if (!existsSync(dir)) continue;
    if (dir === '/usr/lib/postgresql') {
      const majors = readdirSync(dir)
        .filter((n) => /^\d+$/.test(n))
        .sort((a, b) => Number(b) - Number(a));
      extra.push(...majors.map((m) => join(dir, m, 'bin')));
      continue;
    }
    extra.push(dir);
  }
  const path = process.env.PATH ?? '';
  const missing = extra.filter((d) => !path.split(delimiter).includes(d));
  // An explicit prefix (for example PostgreSQL 17 beside libpq 18) wins.
  // These are fallbacks, not permission to replace the caller's chosen tools.
  if (missing.length > 0) process.env.PATH = [path, ...missing].join(delimiter);
}

export interface BackupTools {
  pgDump: boolean;
  pgRestore: boolean;
  age: boolean;
  all: boolean;
}

/** What is actually reachable, after the search above. */
export function backupTools(): BackupTools {
  ensureBackupToolsOnPath();
  const tools = {
    pgDump: onPath('pg_dump'),
    pgRestore: onPath('pg_restore'),
    age: onPath('age'),
  };
  const all = tools.pgDump && tools.pgRestore && tools.age;
  if (!all && process.env.OCMGR_REQUIRE_BACKUP_TOOLS === '1') {
    throw new Error(
      `OCMGR_REQUIRE_BACKUP_TOOLS=1 but ${Object.entries(tools)
        .filter(([, ok]) => !ok)
        .map(([name]) => name)
        .join(', ')} could not be run. Install postgresql-client-17 and age.`,
    );
  }
  return { ...tools, all };
}

/** A version 1 sidecar without remote-copy, snapshot or decision-archive fields. */
export function legacyManifest(bytes: Buffer) {
  return {
    version: 1,
    startedAt: '2026-10-02T03:00:00Z',
    finishedAt: '2026-10-02T03:00:01Z',
    file: 'original.dump',
    bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    encrypted: false,
    recipient: null,
    source: 'localhost:5432/db',
    serverVersion: '17.1',
    migrations: 3,
    rows: { members: 2 },
    excludedTableData: ['pgboss.archive'],
  };
}
