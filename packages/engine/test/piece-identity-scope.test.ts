/**
 * Piece connectors declare `identityScopeKeys` so a PostHog project or
 * region, or a HubSpot portal, cannot be changed as an ordinary config edit.
 * Otherwise the next page would land another population's person and
 * contact ids on the existing identities.
 */
import { randomBytes } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { createPieceConnector, pieceMapping } from '@ocmgr/pieces-host';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { posthogAnalyticsConnector } from '../../connectors/registry/src/analytics.js';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  ConnectionScopeChangeError,
  createConnection,
  updateConnection,
} from '../src/connections.js';

describe.skipIf(databaseUrl() === null)('piece connection identity scope', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `scope:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  async function connection(
    kind: 'piece:postgres' | 'piece:posthog' | 'piece:hubspot' | 'piece:calendly',
    config: Record<string, unknown>,
  ) {
    const ws = await seedWorkspace(t.system);
    const connector = createPieceConnector(pieceMapping(kind), {}) as unknown as Connector;
    const row = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind,
          config: { connector: kind, ...config },
          ...(kind === 'piece:postgres'
            ? { credentials: { user: 'warehouse_user', password: 'test-password' } }
            : {}),
        },
        connector,
      ),
    );
    const update = (
      patch: Record<string, unknown>,
      replace = false,
      credentials?: Record<string, string>,
    ) =>
      t.db.tenant(ws, (tx) =>
        updateConnection(tx, {
          connectionId: row.id,
          connectorFor: () => connector,
          config: patch,
          replace,
          ...(credentials ? { credentials } : {}),
        }),
      );
    return { update };
  }

  it('pins the Postgres target but allows table changes and the default port', async () => {
    const original = { host: 'warehouse.example', database: 'community', port: '5432' };
    const { update } = await connection('piece:postgres', original);
    for (const patch of [{ host: 'other.example' }, { port: '6432' }, { database: 'other' }]) {
      await expect(update(patch)).rejects.toBeInstanceOf(ConnectionScopeChangeError);
      await expect(update({ ...original, ...patch }, true)).rejects.toBeInstanceOf(
        ConnectionScopeChangeError,
      );
    }
    await expect(
      update({ host: 'other.example' }, false, { user: 'new_user' }),
    ).rejects.toBeInstanceOf(ConnectionScopeChangeError);
    await update({}, false, { password: 'rotated-password' });
    expect((await update({ table: 'members' })).config).toMatchObject({
      ...original,
      table: 'members',
    });
    expect(
      (await update({ host: original.host, database: original.database }, true)).config,
    ).toMatchObject(original);
  });

  it('asks for the PostHog Analytics keys again when the host changes', async () => {
    const ws = await seedWorkspace(t.system);
    const connector = posthogAnalyticsConnector as unknown as Connector;
    const kind = 'posthog-analytics';
    const keys = { projectApiKey: 'phc_test', personalApiKey: 'phx_test' };
    const custom = { region: 'custom', host: 'https://posthog.example' };
    const row = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        { kind, config: { connector: kind, projectId: '1' }, credentials: keys },
        connector,
      ),
    );
    const update = (config: Record<string, unknown>, credentials?: Record<string, string>) =>
      t.db.tenant(ws, (tx) =>
        updateConnection(tx, {
          connectionId: row.id,
          connectorFor: () => connector,
          config,
          ...(credentials ? { credentials } : {}),
        }),
      );
    await update({ region: 'eu' });
    await expect(update(custom)).rejects.toThrow(/requires both API keys/);
    await expect(update(custom, { projectApiKey: 'phc_new' })).rejects.toThrow(
      /requires both API keys/,
    );
    expect((await update(custom, keys)).config).toMatchObject(custom);
    await update({ host: 'https://posthog.example/', projectId: '2' });
    await expect(update({ host: 'https://other.example' })).rejects.toThrow(
      /requires both API keys/,
    );
    await expect(update({ region: 'us', host: null })).rejects.toThrow(/requires both API keys/);
  });

  it('refuses moving a PostHog connection to another project or region', async () => {
    const { update } = await connection('piece:posthog', { projectId: '12345' });
    await expect(update({ projectId: '67890' })).rejects.toBeInstanceOf(ConnectionScopeChangeError);
    await expect(update({ region: 'eu' })).rejects.toBeInstanceOf(ConnectionScopeChangeError);
    // Anything else about the connection is still an edit.
    expect((await update({ presenceEnabled: true })).config).toMatchObject({
      projectId: '12345',
      presenceEnabled: true,
    });
  });

  it.each([true, false])(
    'pins the Calendly organization while preserving changes to the selected hosts (pending consent=%s)',
    async (pending) => {
      const organization = 'https://api.calendly.com/organizations/first';
      const user = 'https://api.calendly.com/users/host';
      const { update } = await connection(
        'piece:calendly',
        pending ? { app: 'instance' } : { organization, user },
      );
      if (pending)
        expect((await update({ organization, user })).config).toMatchObject({ organization, user });
      expect((await update({ scope: 'organization' })).config).toMatchObject({
        organization,
        scope: 'organization',
      });
      expect((await update({ scope: 'user' })).config).toMatchObject({
        organization,
        scope: 'user',
      });
      await expect(
        update({ organization: 'https://api.calendly.com/organizations/second' }),
      ).rejects.toBeInstanceOf(ConnectionScopeChangeError);
      await expect(update({ organization: null })).rejects.toThrow();
    },
  );

  it('lets a HubSpot portal be pinned once, then refuses moving or clearing it', async () => {
    const { update } = await connection('piece:hubspot', {});
    expect((await update({ hubspotPortalId: '123456' })).config).toMatchObject({
      hubspotPortalId: '123456',
    });
    await expect(update({ hubspotPortalId: '999999' })).rejects.toBeInstanceOf(
      ConnectionScopeChangeError,
    );
    await expect(update({ hubspotPortalId: null })).rejects.toBeInstanceOf(
      ConnectionScopeChangeError,
    );
  });
});
