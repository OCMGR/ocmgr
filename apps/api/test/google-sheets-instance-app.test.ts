import { randomBytes } from 'node:crypto';
import { CONNECTORS, connectorForConnection, describeConnector } from '@ocmgr/connectors';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import {
  createConnection,
  missingSetupInputs,
  readCredentials,
  resolveConnectionCredentials,
  setCredentials,
  updateConnection,
} from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

vi.mock('@ocmgr/egress', async (original) => {
  const actual = await original<typeof import('@ocmgr/egress')>();
  return {
    ...actual,
    policyFetch: (...args: Parameters<typeof fetch>) => globalThis.fetch(...args),
  };
});

const KIND = 'piece:google-sheets';
const CLIENT_ID = 'instance-client.apps.googleusercontent.com';
const CLIENT_SECRET = 'GOCSPX-instance-client-secret';

/** Google's token endpoint, asserting body authentication with the expected client. */
function google(clientId = CLIENT_ID, clientSecret = CLIENT_SECRET) {
  return async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    expect(url.origin + url.pathname).toBe('https://oauth2.googleapis.com/token');
    const body = new URLSearchParams(String(init?.body ?? ''));
    expect(body.get('client_id')).toBe(clientId);
    expect(body.get('client_secret')).toBe(clientSecret);
    const grant = body.get('grant_type');
    if (grant === 'authorization_code') expect(body.get('code_verifier')).toBeTruthy();
    return Response.json({
      access_token: `access-${grant}`,
      // Google returns a refresh token on consent only, not on refresh.
      ...(grant === 'authorization_code' ? { refresh_token: 'refresh-consent' } : {}),
      expires_in: 3599,
      scope: 'https://www.googleapis.com/auth/drive.file',
      token_type: 'Bearer',
    });
  };
}

describe.skipIf(databaseUrl() === null)('the instance Google Sheets app', () => {
  let h: ApiHarness;
  let owner: string[];
  const provider = vi.fn<typeof fetch>();

  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `instance:${randomBytes(32).toString('base64')}`);
    for (const [name, value] of Object.entries({
      OCMGR_GOOGLE_SHEETS_APP_CLIENT_ID: CLIENT_ID,
      OCMGR_GOOGLE_SHEETS_APP_CLIENT_SECRET: CLIENT_SECRET,
      OCMGR_AUTH_SECRET: randomBytes(32).toString('base64'),
    }))
      vi.stubEnv(name, value);
    vi.stubGlobal('fetch', provider);
    h = await apiHarness({ auth: true });
    owner = (await h.signIn?.('sheets-instance-owner@example.test', { role: 'owner' })) ?? [];
  });
  beforeEach(() => {
    provider.mockReset();
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await h?.close();
  });

  const run = <T>(fn: Parameters<typeof h.t.db.tenant<T>>[1]) => h.t.db.tenant(h.workspaceId, fn);
  const create = (credentials: Record<string, string> = {}) =>
    run((tx) =>
      createConnection(tx, { kind: KIND, config: {}, credentials }, CONNECTORS[KIND] as Connector),
    ).then((row) => row.id);
  const connection = async (id: string) => {
    const [row] = await run((tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, id)),
    );
    if (!row) throw new Error('missing connection');
    return row;
  };

  async function authorize(id: string, clientId = CLIENT_ID) {
    const start = await h.request(`/connect/${KIND}/start?connection=${id}`, { cookies: owner });
    expect(start.status).toBe(302);
    const consent = new URL(start.headers.get('location') ?? '');
    expect(consent.origin + consent.pathname).toBe('https://accounts.google.com/o/oauth2/auth');
    expect(consent.searchParams.get('client_id')).toBe(clientId);
    expect(consent.searchParams.get('redirect_uri')).toBe(
      'https://ocmgr.test/connect/piece%3Agoogle-sheets/callback',
    );
    expect(consent.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/drive.file');
    expect(consent.searchParams.get('access_type')).toBe('offline');
    expect(consent.searchParams.get('prompt')).toBe('consent');
    expect(consent.searchParams.has('include_granted_scopes')).toBe(false);
    expect(consent.searchParams.get('code_challenge_method')).toBe('S256');
    return consent.searchParams.get('state') ?? '';
  }
  const callback = (state: string) =>
    h.request(`/connect/${KIND}/callback?code=consent-code&state=${state}`, { cookies: owner });

  it('connects through the instance app and stores a grant, never the client secret', async () => {
    const id = await create();
    const state = await authorize(id);
    provider.mockImplementation(google());
    expect((await callback(state)).status).toBe(302);
    expect((await connection(id)).config).toMatchObject({ app: 'instance' });
    const stored = await run((tx) => readCredentials(tx, id));
    expect(stored).toMatchObject({
      access_token: 'access-authorization_code',
      refresh_token: 'refresh-consent',
      app_owner: 'instance',
    });
    expect(stored.instance_grant).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(stored.clientId).toBeUndefined();
    expect(JSON.stringify(stored)).not.toContain(CLIENT_SECRET);
  });

  it('refreshes with the instance secret and keeps the consent refresh token', async () => {
    const id = await create();
    const state = await authorize(id);
    provider.mockImplementation(google());
    expect((await callback(state)).status).toBe(302);
    const grant = (await run((tx) => readCredentials(tx, id))).instance_grant;
    await run(async (tx) =>
      setCredentials(tx, id, {
        ...(await readCredentials(tx, id)),
        expires_at: new Date(0).toISOString(),
      }),
    );
    provider.mockReset().mockImplementation(google());
    const refreshed = await resolveConnectionCredentials(
      run,
      await connection(id),
      connectorForConnection,
    );
    expect(refreshed.accessToken).toBe('access-refresh_token');
    expect(provider).toHaveBeenCalledTimes(1);
    const saved = await run((tx) => readCredentials(tx, id));
    expect(saved).toMatchObject({ refresh_token: 'refresh-consent', app_owner: 'instance' });
    expect(saved.instance_grant).toBe(grant);
    expect(JSON.stringify(saved)).not.toContain(CLIENT_SECRET);
  });

  it('keeps a connection with its own Google client on that client', async () => {
    const id = await create({ clientId: 'own-client', clientSecret: 'own-secret' });
    const state = await authorize(id, 'own-client');
    provider.mockImplementation(google('own-client', 'own-secret'));
    expect((await callback(state)).status).toBe(302);
    const stored = await run((tx) => readCredentials(tx, id));
    expect(stored).toMatchObject({ clientId: 'own-client', clientSecret: 'own-secret' });
    expect(stored.app_owner).toBeUndefined();
  });

  it.each(['instance', 'customer'] as const)(
    'requires new consent when switching from the %s app and retains the spreadsheet',
    async (from) => {
      const id = await create(
        from === 'customer' ? { clientId: 'own-client', clientSecret: 'own-secret' } : {},
      );
      const state = await authorize(id, from === 'customer' ? 'own-client' : CLIENT_ID);
      provider.mockImplementation(
        from === 'customer' ? google('own-client', 'own-secret') : google(),
      );
      expect((await callback(state)).status).toBe(302);
      const spreadsheet = 'existing-spreadsheet-id-12345';
      await run((tx) =>
        updateConnection(tx, {
          connectionId: id,
          config: { spreadsheet_id: spreadsheet },
          connectorFor: connectorForConnection,
        }),
      );
      const to = from === 'instance' ? 'customer' : 'instance';
      const updated = await run((tx) =>
        updateConnection(tx, {
          connectionId: id,
          config: { app: to },
          ...(to === 'customer'
            ? { credentials: { clientId: 'own-client', clientSecret: 'own-secret' } }
            : {}),
          connectorFor: connectorForConnection,
        }),
      );
      expect(updated.status).toBe('needs_reauth');
      expect(updated.config).toMatchObject({ app: to, spreadsheet_id: spreadsheet });
      const cleared = await run((tx) => readCredentials(tx, id));
      for (const key of ['access_token', 'refresh_token', 'app_owner', 'instance_grant'])
        expect(cleared[key]).toBeUndefined();
      provider.mockReset();
      await expect(
        resolveConnectionCredentials(run, await connection(id), connectorForConnection),
      ).rejects.toThrow();
      expect(provider).not.toHaveBeenCalled();
      const next = await authorize(id, to === 'customer' ? 'own-client' : CLIENT_ID);
      provider.mockImplementation(
        to === 'customer' ? google('own-client', 'own-secret') : google(),
      );
      expect((await callback(next)).status).toBe(302);
      const saved = await run((tx) => readCredentials(tx, id));
      expect(saved.app_owner).toBe(to === 'instance' ? 'instance' : undefined);
      expect(JSON.stringify(saved)).not.toContain(CLIENT_SECRET);
    },
  );

  it('keeps customer tokens on secret rotation, but clears them on client replacement', async () => {
    const id = await create({ clientId: 'own-client', clientSecret: 'own-secret' });
    const state = await authorize(id, 'own-client');
    provider.mockImplementation(google('own-client', 'own-secret'));
    expect((await callback(state)).status).toBe(302);
    const update = (credentials: Record<string, string | null>) =>
      run((tx) =>
        updateConnection(tx, {
          connectionId: id,
          config: {},
          credentials,
          connectorFor: connectorForConnection,
        }),
      );
    await update({ clientSecret: 'rotated-secret' });
    expect((await run((tx) => readCredentials(tx, id))).refresh_token).toBe('refresh-consent');
    await expect(update({ clientId: 'replacement' })).rejects.toThrow(
      'client ID and client secret',
    );
    expect(
      (await update({ clientId: 'replacement', clientSecret: 'replacement-secret' })).status,
    ).toBe('needs_reauth');
    const saved = await run((tx) => readCredentials(tx, id));
    expect(saved).toMatchObject({ clientId: 'replacement', clientSecret: 'replacement-secret' });
    expect(saved.refresh_token).toBeUndefined();
    expect(saved.access_token).toBeUndefined();
  });

  it('asks only for approval when the instance app is configured', () => {
    const setup = describeConnector(KIND, 'https://ocmgr.test');
    expect(setup?.inputs.some((input) => ['clientId', 'clientSecret'].includes(input.name))).toBe(
      false,
    );
    expect(setup?.humanSteps[0]?.what_to_say).toContain('approve Datum in Google');
    const connector = CONNECTORS[KIND] as Connector;
    const row = { kind: KIND, name: 'Google Sheets', status: 'active', config: {} };
    expect(missingSetupInputs(row, connector, {})).toEqual(['authorization']);
  });
});
