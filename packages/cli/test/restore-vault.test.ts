import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, schema } from '@ocmgr/db';
import { createVault } from '@ocmgr/vault';
import { eq } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { runBackup } from '../src/commands/backup.js';
import { type RestoreTestResult, runRestoreTest } from '../src/commands/restore.js';
import { backupTools } from './backup-tools.js';

const tools = backupTools();
const BIN = join(import.meta.dirname, '..', 'dist', 'bin.js');

// Real ciphertext in a real encrypted dump: age success alone says nothing
// about whether the independently backed-up vault master keys still match.
describe.skipIf(databaseUrl() === null || !tools.all)('restored vault credentials', () => {
  let t: TestDatabase;
  let url: string;
  let dir: string;
  let dump: string;
  let identity: string;
  let workspaceId: string;
  let connectionId: string;
  const master = randomBytes(32).toString('base64');
  const wrong = randomBytes(32).toString('base64');
  const keys = `restore-key:${master}`;
  const credential = randomBytes(32);

  beforeAll(async () => {
    t = await freshDatabase();
    const cluster = new URL(databaseUrl() as string);
    cluster.pathname = `/${t.name}`;
    url = cluster.toString();
    dir = await mkdtemp(join(tmpdir(), 'cf-restore-vault-'));
    workspaceId = await seedWorkspace(t.system);
    await t.db.tenant(workspaceId, async (tx) => {
      connectionId = await seedConnection(tx);
      await seedIdentity(tx, connectionId, { externalId: 'restore-canary' });
      const vault = await createVault({ masterKeys: keys }).forWorkspace(tx);
      await tx
        .update(schema.connections)
        .set({
          credentialsEnc: vault.encrypt('connections', 'credentials_enc', connectionId, credential),
        })
        .where(eq(schema.connections.id, connectionId));
    });
    const pair = spawnSync('age-keygen', { encoding: 'utf8' });
    // Never quote keygen output in a failed assertion.
    expect(pair.status).toBe(0);
    identity = /^AGE-SECRET-KEY-\S+$/m.exec(pair.stdout)?.[0] ?? '';
    const recipient = /age1[0-9a-z]{20,}/.exec(`${pair.stdout}${pair.stderr}`)?.[0];
    if (!identity || !recipient) throw new Error('age-keygen did not produce a key pair');
    const backup = await runBackup(url, { dir, recipient, s3: null });
    expect(backup.manifest.encrypted).toBe(true);
    expect(backup.manifest.rows.workspace_keys).toBe(1);
    dump = backup.path;
  }, 300_000);

  afterAll(async () => {
    await t?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  function assertNoSecrets(output: string) {
    for (const secret of [
      master,
      wrong,
      identity,
      credential.toString('base64'),
      credential.toString('hex'),
    ]) {
      expect(output.includes(secret)).toBe(false);
    }
  }

  async function assertDropped(scratch: string) {
    const result = await t.superuser.query('select 1 from pg_database where datname = $1', [
      scratch,
    ]);
    expect(result.rows.length).toBe(0);
  }

  it('checks the scratch vault and decrypts its restored credential with the original keys', async () => {
    const result = await runRestoreTest(
      url,
      { spec: dump, privkey: identity, keepScratch: true },
      {
        OCMGR_MASTER_KEYS: keys,
      },
    );
    const scratch = new URL(url);
    scratch.pathname = `/${result.scratch}`;
    const pool = new pg.Pool({ connectionString: scratch.toString() });
    // Pool.end() resolves before its sockets close, so the `drop database …
    // with (force)` below can terminate one still closing; without a listener
    // that 57P01 is an unhandled error that fails the run after every test passed.
    pool.on('error', () => {});
    try {
      expect(result.ok).toBe(true);
      expect(result.checks.map((c) => c.name)).toEqual([
        'migrations',
        'row_counts',
        'rls',
        'tenant_read',
        'vault',
      ]);
      expect(result.checks.find((c) => c.name === 'vault')?.detail).toMatch(/1 workspaces/);
      await createDb(pool).tenant(workspaceId, async (tx) => {
        const [row] = await tx
          .select()
          .from(schema.connections)
          .where(eq(schema.connections.id, connectionId));
        if (!row?.credentialsEnc) throw new Error('Restored credential ciphertext is missing');
        const vault = await createVault({ masterKeys: keys }).forWorkspace(tx);
        const plaintext = vault.decrypt(
          'connections',
          'credentials_enc',
          connectionId,
          row.credentialsEnc,
        );
        expect(plaintext.equals(credential)).toBe(true);
      });
      assertNoSecrets(JSON.stringify(result));
    } finally {
      await pool.end();
      await t.superuser.query(`drop database if exists "${result.scratch}" with (force)`);
    }
    await assertDropped(result.scratch);
  });

  it.each([
    ['missing', undefined],
    ['wrong bytes, same ID', `restore-key:${wrong}`],
    ['missing original ID', `other-key:${master}`],
    ['malformed', 'not-a-key'],
  ])(
    'fails only the vault check with %s master keys and drops scratch',
    async (_label, masterKeys) => {
      const result = await runRestoreTest(
        url,
        { spec: dump, privkey: identity },
        {
          OCMGR_MASTER_KEYS: masterKeys,
        },
      );
      // Assert cleanup even if the restore unexpectedly succeeds.
      await assertDropped(result.scratch);
      assertNoSecrets(JSON.stringify(result));
      expect(result.ok).toBe(false);
      expect(result.checks.filter((c) => !c.ok).map((c) => c.name)).toEqual(['vault']);
      expect(result.checks.find((c) => c.name === 'vault')?.hint).toContain('OCMGR_MASTER_KEYS');
      expect(result.checks).toHaveLength(5);
    },
  );

  it.each([
    ['original', keys, 0],
    ['missing', undefined, 1],
    ['wrong', `restore-key:${wrong}`, 1],
  ])('CLI reports five checks and exits %s keys correctly', async (_label, masterKeys, exit) => {
    const child = spawnSync(process.execPath, [BIN, 'restore-test', dump, '--json'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        DATABASE_URL: url,
        OCMGR_BACKUP_PRIVKEY: identity,
        OCMGR_MASTER_KEYS: masterKeys,
      },
    });
    assertNoSecrets(`${child.stdout}${child.stderr}`);
    const report = JSON.parse(child.stdout) as RestoreTestResult;
    await assertDropped(report.scratch);
    expect(child.status).toBe(exit);
    expect(report.ok).toBe(exit === 0);
    expect(report.checks).toHaveLength(5);
    expect(report.checks.find((c) => c.name === 'vault')?.ok).toBe(exit === 0);
    const recorded = await t.superuser.query<{ status: string; details: { checks: unknown[] } }>(
      `select status, details from ops.backup_runs where kind = 'restore_test' order by started_at desc limit 1`,
    );
    expect(recorded.rows[0]?.status).toBe(exit === 0 ? 'ok' : 'failed');
    expect(recorded.rows[0]?.details.checks).toHaveLength(5);
    assertNoSecrets(JSON.stringify(recorded.rows));
  });
});
