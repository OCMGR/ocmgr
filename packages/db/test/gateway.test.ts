import { randomBytes } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createVault } from '../../vault/src/index.js';
import { schema } from '../src/index.js';
import {
  asAppRoleWithoutTenant,
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from './harness.js';

describe.skipIf(databaseUrl() === null)('gateway tenant storage', () => {
  let t: TestDatabase;
  let oldKey: string | undefined;
  beforeAll(async () => {
    oldKey = process.env.OCMGR_MASTER_KEYS;
    process.env.OCMGR_MASTER_KEYS = `test:${randomBytes(32).toString('base64')}`;
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    if (oldKey === undefined) delete process.env.OCMGR_MASTER_KEYS;
    else process.env.OCMGR_MASTER_KEYS = oldKey;
  });
  it('forces tenant isolation, denies physical deletion, encrypts credentials and retains soft-deleted config', async () => {
    const a = await seedWorkspace(t.system),
      b = await seedWorkspace(t.system);
    const id = await t.db.tenant(a, async (tx) => {
      const [row] = await tx
        .insert(schema.gatewayServers)
        .values({
          slug: 'vendor',
          displayName: 'Vendor',
          url: 'https://vendor.example/mcp',
          authMode: 'oauth2',
          createdByType: 'system',
        })
        .returning();
      if (!row) throw new Error('missing gateway');
      const vault = await createVault().forWorkspace(tx);
      const value = Buffer.from(JSON.stringify({ mcp_tokens: 'test-secret' }));
      const encrypted = vault.encrypt('gateway_servers', 'credentials_enc', row.id, value);
      expect(encrypted.includes(Buffer.from('test-secret'))).toBe(false);
      expect(vault.decrypt('gateway_servers', 'credentials_enc', row.id, encrypted)).toEqual(value);
      await tx
        .update(schema.gatewayServers)
        .set({ credentialsEnc: encrypted })
        .where(eq(schema.gatewayServers.id, row.id));
      return row.id;
    });
    expect(await t.db.tenant(b, (tx) => tx.select().from(schema.gatewayServers))).toEqual([]);
    await t.db.tenant(b, (tx) =>
      tx
        .update(schema.gatewayServers)
        .set({ displayName: 'Wrong tenant' })
        .where(eq(schema.gatewayServers.id, id)),
    );
    expect(
      await asAppRoleWithoutTenant(
        t.pool,
        async (client) => (await client.query('select id from gateway_servers')).rows,
      ),
    ).toEqual([]);
    await expect(
      t.db.tenant(a, (tx) => tx.execute(sql`delete from gateway_servers where id=${id}::uuid`)),
    ).rejects.toMatchObject({
      cause: { code: '42501', message: expect.stringMatching(/permission denied/) },
    });
    await t.db.tenant(a, async (tx) => {
      await tx
        .update(schema.gatewayServers)
        .set({ deletedAt: new Date(), credentialsEnc: null })
        .where(eq(schema.gatewayServers.id, id));
      const [row] = await tx.select().from(schema.gatewayServers);
      expect(row).toMatchObject({ id, displayName: 'Vendor', credentialsEnc: null });
      expect(row?.deletedAt).not.toBeNull();
      await tx.insert(schema.gatewayServers).values({
        slug: 'vendor',
        displayName: 'Replacement',
        url: 'https://vendor.example/mcp',
        authMode: 'none',
        createdByType: 'system',
      });
    });
    const result = await t.superuser.query(
      "select relrowsecurity, relforcerowsecurity from pg_class where relname='gateway_servers'",
    );
    expect(result.rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
  });
});
