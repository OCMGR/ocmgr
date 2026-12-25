import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { discourseConnector } from '@ocmgr/connector-discourse';
import { schema } from '@ocmgr/db';
import { createPieceConnector, pieceMapping } from '@ocmgr/pieces-host';
import { rotateWorkspace } from '@ocmgr/vault';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCircleConnector } from '../../connectors/circle/src/index.js';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  createConnection,
  prepareConnectionCreate,
  readCredentials,
  setCredentials,
  updateConnection,
} from '../src/connections.js';
import { classifyError } from '../src/errors.js';

describe.skipIf(databaseUrl() === null)('encrypted connection credentials', () => {
  let h: TestDatabase;
  let ws: string;
  let other: string;
  let id: string;
  const before = process.env.OCMGR_MASTER_KEYS;
  beforeAll(async () => {
    process.env.OCMGR_MASTER_KEYS = `test:${randomBytes(32).toString('base64')}`;
    h = await freshDatabase();
    ws = await seedWorkspace(h.system);
    other = await seedWorkspace(h.system);
    id = (
      await h.db.tenant(ws, (tx) =>
        createConnection(
          tx,
          {
            kind: 'discourse',
            config: { baseUrl: 'https://forum.example' },
          },
          discourseConnector,
        ),
      )
    ).id;
  });
  afterAll(async () => {
    if (before === undefined) delete process.env.OCMGR_MASTER_KEYS;
    else process.env.OCMGR_MASTER_KEYS = before;
    await h?.close();
  });
  it('holds only its generated receiver URL secret until provider credentials are stored', async () => {
    expect(await h.db.tenant(ws, (tx) => readCredentials(tx, id))).toEqual({
      webhookUrlSecret: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
  });
  it('creates a credential-free HubSpot connection without vault keys but refuses explicit secrets', async () => {
    const keys = process.env.OCMGR_MASTER_KEYS;
    delete process.env.OCMGR_MASTER_KEYS;
    try {
      const connector = createPieceConnector(pieceMapping('hubspot'));
      const prepared = await prepareConnectionCreate(
        { kind: connector.name, config: {} },
        connector,
      );
      const created = await h.db.tenant(ws, (tx) => createConnection(tx, prepared, connector));
      expect(created.credentials).toEqual([]);
      expect(await h.db.tenant(ws, (tx) => readCredentials(tx, created.id))).toEqual({});
      await expect(
        h.db.tenant(ws, (tx) =>
          createConnection(tx, { ...prepared, credentials: { secret: 'a'.repeat(64) } }, connector),
        ),
      ).rejects.toThrow('OCMGR_MASTER_KEYS');
    } finally {
      process.env.OCMGR_MASTER_KEYS = keys;
    }
  });
  it('reports rejected Circle setup as configuration without storing a connection or exposing provider data', async () => {
    const before = await h.db.tenant(ws, (tx) => tx.select().from(schema.connections));
    const connector = createCircleConnector({
      fetch: async () => new Response('secret-token private@example.test', { status: 403 }),
    });
    const error = await prepareConnectionCreate(
      {
        kind: 'circle',
        config: { monthlyRequestBudget: 1000 },
        credentials: { token: 'secret-token' },
      },
      connector,
    ).catch((e: Error) => e);
    const classified = classifyError(error);
    expect(classified).toMatchObject({ kind: 'connector_setup', code: 'USAGE' });
    expect(classified.message).toContain('Admin API v2 token');
    expect(JSON.stringify(classified)).not.toMatch(/secret-token|private@example/);
    expect(await h.db.tenant(ws, (tx) => tx.select().from(schema.connections))).toEqual(before);
  });
  it('pins a discovered Circle community while keeping its token only in the vault', async () => {
    const connector = createCircleConnector({ fetch: async () => Response.json({ id: 123 }) });
    const prepared = await prepareConnectionCreate(
      {
        kind: 'circle',
        config: { monthlyRequestBudget: 1000 },
        credentials: { token: 'circle-private' },
      },
      connector,
    );
    const created = await h.db.tenant(ws, (tx) => createConnection(tx, prepared, connector));
    expect(created.config).toMatchObject({ communityId: '123', monthlyRequestBudget: 1000 });
    const saved = await h.db.tenant(ws, (tx) => readCredentials(tx, created.id));
    expect(saved).toEqual({
      token: 'circle-private',
      secret: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(JSON.stringify(created)).not.toContain('circle-private');
    expect(JSON.stringify(created)).not.toContain(saved.secret);
    await expect(h.db.tenant(other, (tx) => readCredentials(tx, created.id))).rejects.toThrow(
      'not found',
    );
  });
  it('generates independent webhook secrets in the vault and never rotates them on update', async () => {
    const connector = createPieceConnector(pieceMapping('calendly'));
    const prepared = await prepareConnectionCreate(
      {
        kind: connector.name,
        config: {
          user: 'https://api.calendly.com/users/u1',
          organization: 'https://api.calendly.com/organizations/o1',
        },
        credentials: { apiKey: 'provider-token' },
      },
      connector,
    );
    const created = await h.db.tenant(ws, (tx) => createConnection(tx, prepared, connector));
    const saved = await h.db.tenant(ws, (tx) => readCredentials(tx, created.id));
    expect(saved.apiKey).toBe('provider-token');
    expect(saved.secret).toMatch(/^[0-9a-f]{64}$/);
    expect(saved.webhookSigningKey).toMatch(/^[0-9a-f]{64}$/);
    expect(saved.secret).not.toBe(saved.webhookSigningKey);
    expect(JSON.stringify(created)).not.toContain(saved.secret);
    await h.db.tenant(ws, (tx) =>
      updateConnection(tx, {
        connectionId: created.id,
        config: { scope: 'user' },
        connectorFor: () => connector,
      }),
    );
    expect(await h.db.tenant(ws, (tx) => readCredentials(tx, created.id))).toEqual(saved);
    await expect(h.db.tenant(other, (tx) => readCredentials(tx, created.id))).rejects.toThrow(
      'not found',
    );
    const explicit = {
      apiKey: 'provider-token',
      secret: 'a'.repeat(64),
      webhookSigningKey: 'b'.repeat(64),
    };
    const second = await h.db.tenant(ws, (tx) =>
      createConnection(tx, { ...prepared, credentials: explicit }, connector),
    );
    expect(await h.db.tenant(ws, (tx) => readCredentials(tx, second.id))).toEqual(explicit);
  });
  it('drops a Zoom grant when its client ID is removed, then replaced in a second call', async () => {
    const connector = createPieceConnector(pieceMapping('zoom'));
    const zoom = (
      await h.db.tenant(ws, (tx) =>
        createConnection(
          tx,
          {
            kind: 'piece:zoom',
            config: {},
            credentials: {
              clientId: 'old-app',
              clientSecret: 'old-secret',
              access_token: 'old-access',
              refresh_token: 'old-refresh',
              expires_at: new Date(Date.now() + 86_400_000).toISOString(),
              scope: 'webinar:read:list_webinars',
            },
          },
          connector,
        ),
      )
    ).id;
    const update = (credentials: Record<string, string | null>) =>
      h.db.tenant(ws, (tx) =>
        updateConnection(tx, {
          connectionId: zoom,
          config: {},
          credentials,
          connectorFor: () => connector,
        }),
      );
    const removed = await update({ clientId: null });
    expect(removed.status).toBe('needs_reauth');
    // The secret goes with its app, so no later call can pair it with a new ID.
    expect(await h.db.tenant(ws, (tx) => readCredentials(tx, zoom))).toEqual({});
    const replaced = await update({ clientId: 'new-app', clientSecret: 'new-secret' });
    expect(replaced.status).toBe('needs_reauth');
    expect(await h.db.tenant(ws, (tx) => readCredentials(tx, zoom))).toEqual({
      clientId: 'new-app',
      clientSecret: 'new-secret',
    });
    const [row] = await h.db.tenant(ws, (tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, zoom)),
    );
    expect(row?.status).toBe('needs_reauth');
  });

  it('keeps a Zoom grant through a same-app secret rotation and refuses a bare ID swap', async () => {
    const connector = createPieceConnector(pieceMapping('zoom'));
    const zoom = (
      await h.db.tenant(ws, (tx) =>
        createConnection(
          tx,
          {
            kind: 'piece:zoom',
            config: {},
            credentials: { clientId: 'app', clientSecret: 'one', access_token: 'grant' },
          },
          connector,
        ),
      )
    ).id;
    const update = (credentials: Record<string, string | null>) =>
      h.db.tenant(ws, (tx) =>
        updateConnection(tx, {
          connectionId: zoom,
          config: {},
          credentials,
          connectorFor: () => connector,
        }),
      );
    const rotated = await update({ clientSecret: 'two' });
    expect(rotated.status).not.toBe('needs_reauth');
    expect(await h.db.tenant(ws, (tx) => readCredentials(tx, zoom))).toMatchObject({
      access_token: 'grant',
      clientSecret: 'two',
    });
    await expect(update({ clientId: 'other-app' })).rejects.toThrow(/client ID and client secret/);
    expect(await h.db.tenant(ws, (tx) => readCredentials(tx, zoom))).toMatchObject({
      clientId: 'app',
      access_token: 'grant',
    });
  });

  it('refuses a Zoom client ID swap without its secret before any grant exists', async () => {
    const connector = createPieceConnector(pieceMapping('zoom'));
    const zoom = (
      await h.db.tenant(ws, (tx) =>
        createConnection(
          tx,
          {
            kind: 'piece:zoom',
            config: {},
            credentials: { clientId: 'app', clientSecret: 'one' },
          },
          connector,
        ),
      )
    ).id;
    const update = (credentials: Record<string, string | null>) =>
      h.db.tenant(ws, (tx) =>
        updateConnection(tx, {
          connectionId: zoom,
          config: {},
          credentials,
          connectorFor: () => connector,
        }),
      );
    await expect(update({ clientId: 'other-app' })).rejects.toThrow(/client ID and client secret/);
    expect(await h.db.tenant(ws, (tx) => readCredentials(tx, zoom))).toEqual({
      clientId: 'app',
      clientSecret: 'one',
    });
    // Nothing was granted, so a swap with its secret is no re-authorization.
    const swapped = await update({ clientId: 'other-app', clientSecret: 'two' });
    expect(swapped.status).not.toBe('needs_reauth');
    // Removing the ID first is no way around the same pairing.
    await update({ clientId: null });
    await update({ clientId: 'third-app' });
    expect(await h.db.tenant(ws, (tx) => readCredentials(tx, zoom))).toEqual({
      clientId: 'third-app',
    });
  });

  it('creates a Meetup source with only a token, but refuses half an OAuth client pair (F-sources-1)', async () => {
    const { meetupConnector } = await import('../../connectors/meetup/src/index.js');
    const create = (credentials: Record<string, string>) =>
      h.db.tenant(ws, (tx) =>
        createConnection(
          tx,
          { kind: 'meetup', config: { urlname: 'test-group' }, credentials },
          meetupConnector,
        ),
      );
    const created = await create({ accessToken: 'meetup-test-token' });
    expect(created.credentials).toEqual(['accessToken']);
    const refusal = await create({ clientId: 'test-client-id' }).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(Error);
    expect((refusal as Error).message).toMatch(/clientId was given without clientSecret/);
    expect(classifyError(refusal).code).toBe('USAGE');
  });

  it('stores ciphertext only and returns names from writes', async () => {
    expect(
      await h.db.tenant(ws, (tx) => setCredentials(tx, id, { token: 'private-token' })),
    ).toEqual(['token']);
    const [row] = await h.db.tenant(ws, (tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, id)),
    );
    expect(row?.credentials).toBeNull();
    expect(row?.credentialsEnc?.toString()).not.toContain('private-token');
    expect(await h.db.tenant(ws, (tx) => readCredentials(tx, id))).toEqual({
      token: 'private-token',
    });
    await expect(h.db.tenant(other, (tx) => readCredentials(tx, id))).rejects.toThrow('not found');
  });
  it('reads and writes through an upper-case workspace or connection id', async () => {
    // Nothing between `OCMGR_WORKSPACE`, `--workspace <id>`, `/v1/connections/{id}`
    // and `/mcp/{workspace}` lowercases a uuid, and Postgres does not care.
    expect(await h.db.tenant(ws.toUpperCase(), (tx) => readCredentials(tx, id))).toEqual({
      token: 'private-token',
    });
    expect(await h.db.tenant(ws, (tx) => readCredentials(tx, id.toUpperCase()))).toEqual({
      token: 'private-token',
    });
    await h.db.tenant(ws.toUpperCase(), (tx) =>
      setCredentials(tx, id.toUpperCase(), { token: 'private-token' }),
    );
    expect(await h.db.tenant(ws, (tx) => readCredentials(tx, id))).toEqual({
      token: 'private-token',
    });
  });
  it('fails closed without a master key and preserves writes on rollback', async () => {
    const keys = process.env.OCMGR_MASTER_KEYS;
    delete process.env.OCMGR_MASTER_KEYS;
    await expect(h.db.tenant(ws, (tx) => readCredentials(tx, id))).rejects.toThrow(
      'OCMGR_MASTER_KEYS',
    );
    process.env.OCMGR_MASTER_KEYS = keys;
    await expect(
      h.db.tenant(ws, async (tx) => {
        await setCredentials(tx, id, { token: 'replacement' });
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(await h.db.tenant(ws, (tx) => readCredentials(tx, id))).toEqual({
      token: 'private-token',
    });
  });
  it('orders config/credential updates and key rotation without a deadlock', async () => {
    let releaseUpdate: () => void = () => {};
    let updated: () => void = () => {};
    let started: (pid: number) => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseUpdate = resolve;
    });
    const ready = new Promise<void>((resolve) => {
      updated = resolve;
    });
    const running = new Promise<number>((resolve) => {
      started = resolve;
    });
    const update = h.db.tenant(ws, async (tx) => {
      await updateConnection(tx, {
        connectionId: id,
        config: { profiles: false },
        connectorFor: () => discourseConnector,
      });
      updated();
      await gate;
      await setCredentials(tx, id, { token: 'after-concurrent-update' });
    });
    // Observe which lock blocks rotation before letting the config writer proceed.
    // Fail with the setup error if updateConnection rejects before reaching the gate.
    await Promise.race([ready, update]);
    const rotation = h.db.tenant(ws, async (tx) => {
      const pid = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      started(pid.rows[0]?.pid ?? 0);
      return rotateWorkspace(tx);
    });
    const pid = await running;
    let blocked = false;
    try {
      for (let tries = 0; tries < 100; tries++) {
        const result = await h.superuser.query<{ waiting: boolean }>(
          "select wait_event_type = 'Lock' as waiting from pg_stat_activity where pid = $1",
          [pid],
        );
        if (result.rows[0]?.waiting) {
          blocked = true;
          break;
        }
        await delay(10);
      }
    } finally {
      releaseUpdate();
    }
    await Promise.all([update, rotation]);
    expect(blocked).toBe(true);
    expect(await h.db.tenant(ws, (tx) => readCredentials(tx, id))).toEqual({
      token: 'after-concurrent-update',
    });
  });
});
