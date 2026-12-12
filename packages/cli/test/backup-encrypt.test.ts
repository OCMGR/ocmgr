/**
 * What happens when the encryption half dies (ADR 0014).
 *
 * `pg_dump | age > file` has two processes whose exit statuses must both be
 * checked. `age` ending its stdout ends the pipeline even if it is killed
 * partway through. Hashing, uploading and verifying the length of that short
 * file cannot prove that the encrypted dump can be restored.
 *
 * A stand-in `age` on PATH writes some bytes and exits non-zero, modelling
 * an out-of-memory kill without depending on the kernel to produce one.
 */
import { chmod, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { databaseUrl, freshDatabase, type TestDatabase } from '../../db/test/harness.js';
import { ageReadsPostQuantum, isPostQuantumRecipient, runBackup } from '../src/commands/backup.js';
import { backupTargetCheck } from '../src/doctor/checks.js';
import { backupTools, pqRecipient } from './backup-tools.js';

const tempDirs: string[] = [];
afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

const tools = backupTools();

/** An `age` that answers `--version`, writes a little, and then falls over. */
async function stubAge(behaviour: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'cf-fake-age-'));
  tempDirs.push(dir);
  const path = join(dir, 'age');
  await writeFile(
    path,
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo "1.1.1"; exit 0; fi
${behaviour}
`,
  );
  await chmod(path, 0o755);
  return dir;
}

/**
 * A post-quantum key (`age1pq1…`, age 1.3+) is what `doctor` asks for, and an
 * older age refuses it with a parse error that names neither the key type nor
 * the fix. The version gate turns that into a sentence before any dump starts.
 */
describe('post-quantum age keys', () => {
  it.each([
    ['1.1.1', false],
    ['v1.2.1', false],
    ['v1.3.0', true],
    ['1.3.1', true],
    ['v1.4.0', true],
    ['v2.0.0', true],
    ['(devel)', true],
  ])('age %s reads post-quantum recipients: %s', (version, expected) => {
    expect(ageReadsPostQuantum(version)).toBe(expected);
  });

  it('tells a post-quantum recipient from a classic one', () => {
    expect(isPostQuantumRecipient(`age1pq1${'q'.repeat(58)}`)).toBe(true);
    expect(isPostQuantumRecipient(`age1${'q'.repeat(58)}`)).toBe(false);
  });
});

describe.skipIf(databaseUrl() === null || !tools.pgDump)('a dump whose encryption fails', () => {
  let t: TestDatabase;
  let url: string;
  let dir: string;
  const realPath = process.env.PATH ?? '';

  beforeAll(async () => {
    t = await freshDatabase();
    const cluster = new URL(databaseUrl() as string);
    cluster.pathname = `/${t.name}`;
    url = cluster.toString();
    dir = await mkdtemp(join(tmpdir(), 'cf-backup-enc-'));
    tempDirs.push(dir);
  }, 300_000);
  afterAll(async () => {
    process.env.PATH = realPath;
    await t?.close();
  });

  it('is a failure, and leaves nothing behind that looks like a backup', async () => {
    // Some plausible bytes, then a non-zero exit: a file with a length, a
    // SHA-256 and no way back to a database.
    const fake = await stubAge('cat > /dev/null; printf "age-encryption.org/v1\\n"; exit 137');
    process.env.PATH = [fake, realPath].join(delimiter);
    try {
      const recipient = `age1${'q'.repeat(58)}`;
      await expect(runBackup(url, { dir, recipient, s3: null })).rejects.toThrow(
        /age exited 137 while encrypting/,
      );
      // The file is the point. A partial dump left in the directory is worse
      // than none: `prune` ages it out on its own schedule, `doctor`'s
      // staleness check counts it as a recent backup, and a listing cannot tell
      // it from a good one.
      expect((await readdir(dir)).filter((n) => n.startsWith('ocmgr-'))).toEqual([]);
    } finally {
      process.env.PATH = realPath;
    }
  }, 300_000);

  it('refuses a post-quantum key before dumping when age is too old to read it', async () => {
    // The stub answers 1.1.1, Debian bookworm's version, and would "encrypt"
    // anything: the refusal has to come from the version, not from age.
    const fake = await stubAge('cat > /dev/null; exit 0');
    process.env.PATH = [fake, realPath].join(delimiter);
    try {
      const recipient = pqRecipient;
      await expect(runBackup(url, { dir, recipient, s3: null })).rejects.toThrow(
        /post-quantum key and age 1\.1\.1 cannot encrypt to it/,
      );
      expect((await readdir(dir)).filter((n) => n.startsWith('ocmgr-'))).toEqual([]);
      const check = await backupTargetCheck({
        OCMGR_BACKUP_DIR: dir,
        OCMGR_BACKUP_PUBKEY: recipient,
      });
      expect(check.status).toBe('failed');
      expect(check.detail).toContain('age 1.1.1 cannot encrypt');
    } finally {
      process.env.PATH = realPath;
    }
  }, 300_000);

  it('still reports pg_dump’s own failure when age is the one that survives', async () => {
    // The dump failure must take precedence: `age` exits 0 on the empty stream
    // a dead pg_dump leaves it, so the reported failure must be the database's.
    const fake = await stubAge('cat > /dev/null; exit 0');
    process.env.PATH = [fake, realPath].join(delimiter);
    try {
      const cluster = new URL(url);
      cluster.pathname = '/no_such_database_here';
      const recipient = `age1${'q'.repeat(58)}`;
      await expect(runBackup(cluster.toString(), { dir, recipient, s3: null })).rejects.toThrow(
        /no_such_database_here|does not exist|pg_dump exited/,
      );
    } finally {
      process.env.PATH = realPath;
    }
  }, 300_000);
});
