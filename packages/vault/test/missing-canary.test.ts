import { randomBytes } from 'node:crypto';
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
import { checkCanaries, createVault } from '../src/index.js';

describe.skipIf(databaseUrl() === null)('missing canary recovery', () => {
  let h: TestDatabase;
  const masterKeys = `test:${randomBytes(32).toString('base64')}`;
  const vault = createVault({ masterKeys });
  beforeAll(async () => {
    h = await freshDatabase();
  });
  afterAll(async () => h?.close());
  const rows = (ws: string) => h.db.tenant(ws, (tx) => tx.select().from(schema.vaultCanary));
  const setup = async () => {
    const ws = await seedWorkspace(h.system);
    const stored = await h.db.tenant(ws, async (tx) => {
      const id = await seedConnection(tx);
      const v = await vault.forWorkspace(tx);
      const ciphertext = v.encrypt('connections', 'credentials_enc', id, Buffer.from('fixture'));
      await tx
        .update(schema.connections)
        .set({ credentialsEnc: ciphertext })
        .where(eq(schema.connections.id, id));
      return { id, ciphertext };
    });
    return { ws, ...stored };
  };
  it('rebuilds an absent canary without changing the key or stored credential', async () => {
    const { ws, id, ciphertext } = await setup();
    const keyBefore = await h.db.tenant(ws, (tx) => tx.select().from(schema.workspaceKeys));
    await h.superuser.query('delete from vault_canary where workspace_id = $1', [ws]);
    expect((await checkCanaries(h.db, masterKeys))[0]).toMatchObject({ ok: false, failed: 1 });
    // Doctor remains read-only; ordinary vault access repairs the absent row.
    expect(await rows(ws)).toEqual([]);
    await h.db.tenant(ws, async (tx) => {
      const v = await vault.forWorkspace(tx);
      expect(v.decrypt('connections', 'credentials_enc', id, ciphertext)).toEqual(
        Buffer.from('fixture'),
      );
    });
    expect(await rows(ws)).toHaveLength(1);
    expect(await h.db.tenant(ws, (tx) => tx.select().from(schema.workspaceKeys))).toEqual(
      keyBefore,
    );
    expect(
      await h.db.tenant(ws, (tx) =>
        tx.select({ value: schema.connections.credentialsEnc }).from(schema.connections),
      ),
    ).toEqual([{ value: ciphertext }]);
    expect((await checkCanaries(h.db, masterKeys))[0]).toMatchObject({ ok: true, failed: 0 });
    const repaired = await rows(ws);
    await h.db.tenant(ws, (tx) => vault.forWorkspace(tx));
    expect(await rows(ws)).toEqual(repaired);
  });
  it('does not overwrite a present corrupt canary', async () => {
    const { ws } = await setup();
    await h.db.tenant(ws, (tx) =>
      tx.update(schema.vaultCanary).set({ ciphertext: Buffer.from('corrupt') }),
    );
    const before = await rows(ws);
    await h.db.tenant(ws, (tx) => vault.forWorkspace(tx));
    expect(await rows(ws)).toEqual(before);
    expect((await checkCanaries(h.db, masterKeys))[0]).toMatchObject({ ok: false });
  });
  it('requires an authenticated existing key and rolls repair back with the transaction', async () => {
    const { ws } = await setup();
    await h.superuser.query('delete from vault_canary where workspace_id = $1', [ws]);
    const wrong = createVault({ masterKeys: `test:${randomBytes(32).toString('base64')}` });
    await expect(h.db.tenant(ws, (tx) => wrong.forWorkspace(tx))).rejects.toThrow();
    expect(await rows(ws)).toEqual([]);
    await expect(
      h.db.tenant(ws, async (tx) => {
        await vault.forWorkspace(tx);
        expect(await tx.select().from(schema.vaultCanary)).toHaveLength(1);
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(await rows(ws)).toEqual([]);
  });
});
