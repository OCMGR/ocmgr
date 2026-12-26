import { randomBytes } from 'node:crypto';
import { discourseConnector } from '@ocmgr/connector-discourse';
import { schema } from '@ocmgr/db';
import { workspaceHasCiphertext } from '@ocmgr/vault';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  createConnection,
  readCredentials,
  setCredentials,
  updateConnection,
} from '../src/connections.js';
import { listConnections } from '../src/unmerge.js';

describe.skipIf(databaseUrl() === null)('empty credential patches', () => {
  let h: TestDatabase;
  const before = process.env.OCMGR_MASTER_KEYS;
  const keys = `empty-patch:${randomBytes(32).toString('base64')}`;
  beforeAll(async () => {
    process.env.OCMGR_MASTER_KEYS = keys;
    h = await freshDatabase();
  });
  afterAll(async () => {
    if (before === undefined) delete process.env.OCMGR_MASTER_KEYS;
    else process.env.OCMGR_MASTER_KEYS = before;
    await h?.close();
  });
  async function freshConnection() {
    const ws = await seedWorkspace(h.system);
    // With a master key set, creation stores a generated receiver URL secret.
    // These cases are about a connection that holds no credential at all.
    delete process.env.OCMGR_MASTER_KEYS;
    try {
      const row = await h.db.tenant(ws, (tx) =>
        createConnection(
          tx,
          {
            kind: 'discourse',
            config: { baseUrl: 'https://forum.example' },
          },
          discourseConnector,
        ),
      );
      return { ws, id: row.id };
    } finally {
      process.env.OCMGR_MASTER_KEYS = keys;
    }
  }
  const patch = (ws: string, id: string, credentials: Record<string, string> = {}) =>
    h.db.tenant(ws, (tx) =>
      updateConnection(tx, {
        connectionId: id,
        config: {},
        credentials,
        connectorFor: () => discourseConnector,
      }),
    );
  const credentialState = (ws: string, id: string) =>
    h.db.tenant(ws, async (tx) => ({
      rows: await tx
        .select({
          ciphertext: schema.connections.credentialsEnc,
          verified: schema.connections.lastVerifyOk,
        })
        .from(schema.connections)
        .where(eq(schema.connections.id, id)),
      keys: await tx.select().from(schema.workspaceKeys),
      canaries: await tx.select().from(schema.vaultCanary),
      hasCiphertext: await workspaceHasCiphertext(tx),
      listed: (await listConnections(tx)).find((row) => row.id === id)?.hasCredentials,
    }));

  it.each([true, false])(
    'does not create ciphertext or keys (master key configured: %s)',
    async (configured) => {
      const { ws, id } = await freshConnection();
      const initial = await credentialState(ws, id);
      expect(initial).toEqual({
        rows: [{ ciphertext: null, verified: null }],
        keys: [],
        canaries: [],
        hasCiphertext: false,
        listed: false,
      });
      if (!configured) delete process.env.OCMGR_MASTER_KEYS;
      try {
        const result = await patch(ws, id);
        expect(result.changed).toEqual([]);
        expect(result.credentials).toEqual([]);
        expect(await credentialState(ws, id)).toEqual(initial);
      } finally {
        process.env.OCMGR_MASTER_KEYS = keys;
      }
    },
  );

  it('preserves existing ciphertext, key/canary and verification without removing credentials', async () => {
    const { ws, id } = await freshConnection();
    await h.db.tenant(ws, async (tx) => {
      await setCredentials(tx, id, {
        token: 'keep-private-token',
        apiUsername: 'keep-private-user',
      });
      await tx
        .update(schema.connections)
        .set({ lastVerifyOk: true })
        .where(eq(schema.connections.id, id));
    });
    const initial = await credentialState(ws, id);
    const result = await patch(ws, id);
    expect(result.credentials).toEqual(['apiUsername', 'token']);
    expect(JSON.stringify(result)).not.toContain('keep-private');
    expect(await credentialState(ws, id)).toEqual(initial);
    expect(await h.db.tenant(ws, (tx) => readCredentials(tx, id))).toEqual({
      token: 'keep-private-token',
      apiUsername: 'keep-private-user',
    });
    const updated = await patch(ws, id, { token: 'replacement-private-token' });
    expect(updated.credentials).toEqual(['apiUsername', 'token']);
    expect(await h.db.tenant(ws, (tx) => readCredentials(tx, id))).toEqual({
      token: 'replacement-private-token',
      apiUsername: 'keep-private-user',
    });
  });

  it('still refuses a connection owned by another tenant', async () => {
    const { ws, id } = await freshConnection();
    const other = await seedWorkspace(h.system);
    const initial = await credentialState(ws, id);
    await expect(patch(other, id)).rejects.toThrow('not found');
    expect(await credentialState(ws, id)).toEqual(initial);
    expect((await credentialState(other, id)).keys).toEqual([]);
  });
});
