import { randomBytes, randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createVault, rotateWorkspace } from '../src/index.js';

describe.skipIf(databaseUrl() === null)('rotation without a workspace key', () => {
  let h: TestDatabase;
  const masterKeys = `test:${randomBytes(32).toString('base64')}`;
  beforeAll(async () => {
    h = await freshDatabase();
  });
  afterAll(async () => h?.close());
  it('rejects a nonexistent workspace rather than reporting an empty rotation', async () => {
    // Another real workspace must not satisfy the tenant-scoped existence check.
    await seedWorkspace(h.system);
    const missing = randomUUID();
    await expect(
      h.db.tenant(missing, (tx) => rotateWorkspace(tx, masterKeys)),
    ).rejects.toMatchObject({
      name: 'VaultWorkspaceNotFoundError',
      code: 'NOT_FOUND',
      message: `Workspace ${missing} not found`,
    });
    await h.db.tenant(missing, async (tx) => {
      expect(await tx.select().from(schema.workspaces)).toEqual([]);
      expect(await tx.select().from(schema.workspaceKeys)).toEqual([]);
      expect(await tx.select().from(schema.vaultCanary)).toEqual([]);
    });
  });
  it('returns zero values for a real workspace even before its first connection', async () => {
    const ws = await seedWorkspace(h.system);
    expect(await h.db.tenant(ws, (tx) => rotateWorkspace(tx, masterKeys))).toEqual({
      workspaceId: ws,
      active: 'test',
      values: 0,
    });
  });
  it('returns zero values without creating key or canary rows for an unused workspace', async () => {
    const ws = await seedWorkspace(h.system);
    await h.db.tenant(ws, async (tx) => {
      await seedConnection(tx);
      for (let i = 0; i < 2; i++) {
        expect(await rotateWorkspace(tx, masterKeys)).toEqual({
          workspaceId: ws,
          active: 'test',
          values: 0,
        });
      }
      expect(await tx.select().from(schema.workspaceKeys)).toEqual([]);
      expect(await tx.select().from(schema.vaultCanary)).toEqual([]);
      expect(
        await tx.select({ value: schema.connections.credentialsEnc }).from(schema.connections),
      ).toEqual([{ value: null }]);
    });
  });
  it('still rejects a lost key when stored credentials survive without a canary', async () => {
    const ws = await seedWorkspace(h.system);
    const vault = createVault({ masterKeys });
    const ciphertext = await h.db.tenant(ws, async (tx) => {
      const id = await seedConnection(tx);
      const v = await vault.forWorkspace(tx);
      const value = v.encrypt('connections', 'credentials_enc', id, Buffer.from('fixture'));
      await tx
        .update(schema.connections)
        .set({ credentialsEnc: value })
        .where(eq(schema.connections.id, id));
      return value;
    });
    await h.superuser.query('delete from vault_canary where workspace_id = $1', [ws]);
    await h.superuser.query('delete from workspace_keys where workspace_id = $1', [ws]);
    await expect(h.db.tenant(ws, (tx) => rotateWorkspace(tx, masterKeys))).rejects.toThrow(
      'Workspace key is missing for stored credentials',
    );
    expect(
      await h.db.tenant(ws, (tx) =>
        tx.select({ value: schema.connections.credentialsEnc }).from(schema.connections),
      ),
    ).toEqual([{ value: ciphertext }]);
  });
  it('still rejects a lost key when only the canary survives', async () => {
    const ws = await seedWorkspace(h.system);
    await h.db.tenant(ws, (tx) => createVault({ masterKeys }).forWorkspace(tx));
    await h.superuser.query('delete from workspace_keys where workspace_id = $1', [ws]);
    await expect(h.db.tenant(ws, (tx) => rotateWorkspace(tx, masterKeys))).rejects.toThrow(
      'Workspace key is missing for stored credentials',
    );
  });
});
