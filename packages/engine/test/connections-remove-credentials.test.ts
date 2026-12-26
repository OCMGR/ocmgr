import { randomBytes } from 'node:crypto';
import { discourseConnector } from '@ocmgr/connector-discourse';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createConnection, readCredentials, updateConnection } from '../src/connections.js';
import { listConnections } from '../src/unmerge.js';

describe.skipIf(databaseUrl() === null)('removing individual credentials', () => {
  let h: TestDatabase;
  const webhookUrlSecret = 'private-'.repeat(8);
  const savedCursor = discourseConnector.cursorSchema.parse({ stream: 'users', page: 7 });
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `remove:${randomBytes(32).toString('base64')}`);
    h = await freshDatabase();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await h?.close();
  });
  async function fresh(credentials?: Record<string, string>) {
    const ws = await seedWorkspace(h.system);
    const row = await h.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'discourse',
          config: { baseUrl: 'https://forum.example' },
          ...(credentials === undefined ? {} : { credentials }),
        },
        discourseConnector,
      ),
    );
    await h.db.tenant(ws, (tx) =>
      tx
        .update(schema.connections)
        .set({
          backfillCursor: savedCursor,
          lastVerifyOk: true,
          lastVerifyAt: new Date(),
          lastVerifyDetail: { ok: true },
        })
        .where(eq(schema.connections.id, row.id)),
    );
    return { ws, id: row.id };
  }
  const patch = (ws: string, id: string, credentials: Record<string, string | null>) =>
    h.db.tenant(ws, (tx) =>
      updateConnection(tx, {
        connectionId: id,
        config: {},
        credentials,
        connectorFor: () => discourseConnector,
      }),
    );
  const state = (ws: string, id: string) =>
    h.db.tenant(ws, async (tx) => {
      const [row] = await tx.select().from(schema.connections).where(eq(schema.connections.id, id));
      return row;
    });
  it('removes one key, preserves siblings and cursor, and invalidates verification', async () => {
    const { ws, id } = await fresh({
      apiKey: 'keep-private',
      webhookSecret: 'remove-private',
      webhookUrlSecret,
    });
    const before = await state(ws, id);
    expect(before?.backfillCursor).toEqual(savedCursor);
    const result = await patch(ws, id, { webhookSecret: null, apiUsername: 'new-private' });
    expect(result.credentials).toEqual(['apiKey', 'apiUsername', 'webhookUrlSecret']);
    expect(JSON.stringify(result)).not.toContain('private');
    expect(await h.db.tenant(ws, (tx) => readCredentials(tx, id))).toEqual({
      apiKey: 'keep-private',
      apiUsername: 'new-private',
      webhookUrlSecret,
    });
    expect(await state(ws, id)).toMatchObject({
      id,
      backfillCursor: before?.backfillCursor,
      createdAt: before?.createdAt,
      config: before?.config,
      lastVerifyOk: null,
      lastVerifyAt: null,
      lastVerifyDetail: null,
    });
  });
  it('treats removal of an absent key as a no-op without vault initialization', async () => {
    const keys = process.env.OCMGR_MASTER_KEYS;
    delete process.env.OCMGR_MASTER_KEYS;
    try {
      // Created without a vault, so no receiver URL secret is generated either.
      const { ws, id } = await fresh();
      const before = await state(ws, id);
      expect((await patch(ws, id, { absent: null })).credentials).toEqual([]);
      expect(await state(ws, id)).toMatchObject({
        credentialsEnc: null,
        lastVerifyOk: true,
        lastVerifyAt: before?.lastVerifyAt,
      });
      expect(await h.db.tenant(ws, (tx) => tx.select().from(schema.workspaceKeys))).toEqual([]);
    } finally {
      process.env.OCMGR_MASTER_KEYS = keys;
    }
  });
  it('does not re-encrypt or invalidate verification for an absent key on a populated record', async () => {
    const { ws, id } = await fresh({ apiKey: 'keep-private' });
    const before = await state(ws, id);
    await patch(ws, id, { absent: null });
    expect(await state(ws, id)).toMatchObject({
      credentialsEnc: before?.credentialsEnc,
      lastVerifyOk: true,
    });
  });
  it('clears the last credential without deleting the connection or its workspace key history', async () => {
    const { ws, id } = await fresh({ apiKey: 'last-private' });
    // The receiver URL secret that creation generated is a credential of its own.
    expect((await patch(ws, id, { apiKey: null })).credentials).toEqual(['webhookUrlSecret']);
    expect((await patch(ws, id, { webhookUrlSecret: null })).credentials).toEqual([]);
    expect(await h.db.tenant(ws, (tx) => readCredentials(tx, id))).toEqual({});
    expect(await state(ws, id)).toMatchObject({
      id,
      credentialsEnc: null,
      backfillCursor: savedCursor,
      lastVerifyOk: null,
    });
    expect(await h.db.tenant(ws, (tx) => listConnections(tx))).toEqual(
      expect.arrayContaining([expect.objectContaining({ id, hasCredentials: false })]),
    );
    expect(await h.db.tenant(ws, (tx) => tx.select().from(schema.workspaceKeys))).toHaveLength(1);
    expect(await h.db.tenant(ws, (tx) => tx.select().from(schema.vaultCanary))).toHaveLength(1);
  });
  it('rolls removal back and refuses foreign tenant access', async () => {
    const { ws, id } = await fresh({ apiKey: 'keep-private' });
    const before = await state(ws, id);
    await expect(
      h.db.tenant(ws, async (tx) => {
        await updateConnection(tx, {
          connectionId: id,
          config: {},
          credentials: { apiKey: null },
          connectorFor: () => discourseConnector,
        });
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(await state(ws, id)).toEqual(before);
    await expect(patch(await seedWorkspace(h.system), id, { apiKey: null })).rejects.toThrow(
      'not found',
    );
    expect(await state(ws, id)).toEqual(before);
  });
});
