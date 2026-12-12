import { spawnSync } from 'node:child_process';
import { erasedGuard } from '@ocmgr/engine';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';

const BIN = new URL('../dist/bin.js', import.meta.url).pathname;
describe.skipIf(databaseUrl() === null)('guarded CLI member erasure', () => {
  let t: TestDatabase;
  let ws: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
  });
  afterAll(async () => {
    await t?.close();
  });
  const cli = (args: string[]) =>
    spawnSync(process.execPath, [BIN, ...args, '--json'], {
      encoding: 'utf8',
      env: { ...process.env, DATABASE_URL: t.url, OCMGR_WORKSPACE: ws },
    });
  it('previews by default and with dry-run, refuses a stale scope, then erases only after confirmation', async () => {
    const target = await t.db.tenant(ws, async (tx) => seedIdentity(tx, await seedConnection(tx)));
    const args = ['members', 'redact', target.memberId];
    const first = cli(args);
    expect(first.status, first.stderr).toBe(0);
    const preview = JSON.parse(first.stdout) as {
      status: string;
      preview: { scopeVersion: string };
    };
    expect(preview.status).toBe('preview');
    const dry = cli([...args, '--confirm', '--dry-run']);
    expect(dry.status, dry.stderr).toBe(0);
    expect(JSON.parse(dry.stdout).status).toBe('preview');
    const stale = cli([
      ...args,
      '--confirm',
      '--scope-version',
      '0'.repeat(64),
      '--reason',
      'request-1',
    ]);
    expect(stale.status).not.toBe(0);
    const before = await t.db.tenant(ws, (tx) => erasedGuard(tx, [target.memberId], 'drop'));
    expect(before.size).toBe(0);
    const done = cli([
      ...args,
      '--confirm',
      '--scope-version',
      preview.preview.scopeVersion,
      '--reason',
      'request-1',
    ]);
    expect(done.status, done.stderr).toBe(0);
    expect(JSON.parse(done.stdout).status).toBe('erased');
  });
});
