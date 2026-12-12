import { randomBytes } from 'node:crypto';
import { createVault } from '@ocmgr/vault';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { vaultCheck } from '../src/doctor/checks.js';

describe.skipIf(databaseUrl() === null)('doctor vault check', () => {
  let h: TestDatabase;
  const key = `one:${randomBytes(32).toString('base64')}`;
  beforeAll(async () => {
    h = await freshDatabase();
  });
  afterAll(async () => h?.close());
  it('skips only when no keys and no encrypted workspaces exist', async () => {
    expect(await vaultCheck(h.pool, {})).toMatchObject({ status: 'skipped', ok: true });
    expect(await vaultCheck(h.pool, { OCMGR_MASTER_KEYS: key })).toMatchObject({
      status: 'ok',
      ok: true,
    });
  });
  it('checks canaries and diagnoses missing and changed material by ID', async () => {
    const ws = await seedWorkspace(h.system);
    await h.db.tenant(ws, (tx) => createVault({ masterKeys: key }).forWorkspace(tx));
    expect(await vaultCheck(h.pool, { OCMGR_MASTER_KEYS: key })).toMatchObject({ status: 'ok' });
    expect(await vaultCheck(h.pool, {})).toMatchObject({
      status: 'failed',
      detail: expect.stringContaining('one'),
    });
    expect(
      await vaultCheck(h.pool, { OCMGR_MASTER_KEYS: `one:${randomBytes(32).toString('base64')}` }),
    ).toMatchObject({ status: 'failed' });
    expect(JSON.stringify(await vaultCheck(h.pool, { OCMGR_MASTER_KEYS: key }))).not.toContain(key);
  });
});
