import { randomBytes } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { createPieceConnector, pieceMapping } from '@ocmgr/pieces-host';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createConnection, readCredentials, updateConnection } from '../src/connections.js';

describe.skipIf(databaseUrl() === null)('saved Zoom app replacement', () => {
  let h: TestDatabase;
  let ws: string;
  const originalKeys = process.env.OCMGR_MASTER_KEYS;
  const connector = createPieceConnector(pieceMapping('zoom'));
  const grant = {
    clientId: 'old-app',
    clientSecret: 'old-secret',
    access_token: 'old-access',
    refresh_token: 'old-refresh',
    expires_at: new Date(Date.now() + 86400_000).toISOString(),
    scope: 'webinar:read:list_webinars',
    token_type: 'Bearer',
    accessToken: 'old-alias',
    token: 'legacy-alias',
    unrelated: 'preserve-me',
  };
  beforeAll(async () => {
    process.env.OCMGR_MASTER_KEYS = `test:${randomBytes(32).toString('base64')}`;
    h = await freshDatabase();
    ws = await seedWorkspace(h.system);
  });
  afterAll(async () => {
    if (originalKeys === undefined) delete process.env.OCMGR_MASTER_KEYS;
    else process.env.OCMGR_MASTER_KEYS = originalKeys;
    await h?.close();
  });
  const create = (product = 'webinars') =>
    h.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        { kind: 'piece:zoom', config: { product }, credentials: grant },
        connector,
      ),
    );
  const replace = (id: string, credentials: Record<string, string | null>) =>
    h.db.tenant(ws, (tx) =>
      updateConnection(tx, {
        connectionId: id,
        config: {},
        credentials,
        connectorFor: () => connector,
      }),
    );

  it('clears only the replaced app grant, preserving history, cursor and the Events source', async () => {
    const webinar = await create();
    const events = await create('events');
    const before = await h.db.tenant(ws, async (tx) => {
      await seedIdentity(tx, webinar.id, { activity: 2 });
      await tx
        .update(schema.connections)
        .set({ backfillCursor: { page: 'keep-checkpoint' }, lastVerifyOk: true })
        .where(eq(schema.connections.id, webinar.id));
      return {
        identities: await tx.select().from(schema.identities),
        activities: await tx.select().from(schema.activityEvents),
      };
    });
    const result = await replace(webinar.id, {
      clientId: 'new-app',
      clientSecret: 'new-secret',
      access_token: 'must-not-resurrect-old-grant',
    });
    expect(result.status).toBe('needs_reauth');
    expect(result.config).toMatchObject({ product: 'webinars', _reauthPriorStatus: 'active' });
    expect(await h.db.tenant(ws, (tx) => readCredentials(tx, webinar.id))).toEqual({
      clientId: 'new-app',
      clientSecret: 'new-secret',
      unrelated: 'preserve-me',
    });
    expect(await h.db.tenant(ws, (tx) => readCredentials(tx, events.id))).toEqual(grant);
    await h.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .select()
        .from(schema.connections)
        .where(eq(schema.connections.id, webinar.id));
      expect(row).toMatchObject({
        status: 'needs_reauth',
        backfillCursor: { page: 'keep-checkpoint' },
        lastVerifyOk: null,
      });
      expect(await tx.select().from(schema.identities)).toEqual(before.identities);
      expect(await tx.select().from(schema.activityEvents)).toEqual(before.activities);
      const [other] = await tx
        .select()
        .from(schema.connections)
        .where(eq(schema.connections.id, events.id));
      expect(other?.status).toBe('active');
      expect(JSON.stringify(await tx.select().from(schema.auditEvents))).not.toMatch(
        /new-secret|old-secret|old-access|old-refresh/,
      );
    });
    expect(JSON.stringify(result)).not.toMatch(/new-secret|new-app|old-access/);
  });

  it('refuses an app change without its replacement secret and rolls back', async () => {
    const c = await create();
    await expect(replace(c.id, { clientId: 'new-app' })).rejects.toThrow(
      'client ID and client secret together',
    );
    expect(await h.db.tenant(ws, (tx) => readCredentials(tx, c.id))).toEqual(grant);
  });

  it.each([
    {},
    { unrelated: 'new-value' },
    { clientId: 'old-app', clientSecret: 'rotated-secret' },
    { clientSecret: 'rotated-secret' },
  ])('retains a grant for unchanged app credentials: %j', async (patch) => {
    const c = await create();
    expect((await replace(c.id, patch)).status).toBe('active');
    expect(await h.db.tenant(ws, (tx) => readCredentials(tx, c.id))).toEqual({
      ...grant,
      ...patch,
    });
  });

  it('preserves the prior paused status while requiring authorization', async () => {
    const c = await create();
    await h.db.tenant(ws, (tx) =>
      tx
        .update(schema.connections)
        .set({ status: 'paused' })
        .where(eq(schema.connections.id, c.id)),
    );
    const result = await replace(c.id, { clientId: 'new-app', clientSecret: 'new-secret' });
    expect(result).toMatchObject({
      status: 'needs_reauth',
      config: { _reauthPriorStatus: 'paused' },
    });
  });
});
