import { randomBytes } from 'node:crypto';
import { auth } from '@modelcontextprotocol/sdk/client/auth.js';
import { InvalidGrantError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { schema } from '@ocmgr/db';
import { lockWorkspace } from '@ocmgr/vault';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import { ConnectionConfigChangedError } from '../src/errors.js';
import {
  createGatewayServer,
  gatewayServerRow,
  readGatewayCredentials,
  saveGatewayCredentials,
  updateGatewayServer,
} from '../src/gateway.js';
import {
  finishGatewayMcpOAuth,
  gatewayUpstreamToken,
  startGatewayMcpOAuth,
} from '../src/gateway-auth.js';

import { ephemeralRow, storeEphemeralReferences } from '../src/gateway-ephemeral.js';
import { findReferences } from '../src/gateway-resolve.js';

vi.mock('@modelcontextprotocol/sdk/client/auth.js', () => ({ auth: vi.fn() }));
const mocked = vi.mocked(auth);
describe.skipIf(databaseUrl() === null)('gateway OAuth state and encrypted grants', () => {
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
  beforeEach(() => mocked.mockReset());
  async function setup(mode: 'none' | 'oauth2' | 'cimd' = 'oauth2') {
    const ws = await seedWorkspace(t.system);
    const server = await t.db.tenant(ws, (tx) =>
      createGatewayServer(
        tx,
        {
          slug: 'vendor',
          display_name: 'Vendor',
          url: 'https://vendor.example/mcp',
          auth_mode: mode,
          ...(mode === 'oauth2'
            ? { credentials: { clientId: 'client', clientSecret: 'client-secret' } }
            : {}),
        },
        userActor,
      ),
    );
    return { ws, id: server.id };
  }
  async function start(ws: string, id: string) {
    mocked.mockImplementationOnce(async (provider) => {
      expect(provider.redirectUrl).toBe('https://datum.example/connect/gateway/callback');
      expect(provider.clientMetadata.client_name).toBe('Datum gateway');
      await provider.saveCodeVerifier('test-pkce-verifier');
      const url = new URL('https://vendor.example/authorize');
      url.searchParams.set('state', (await provider.state?.()) ?? '');
      url.searchParams.set('client_id', provider.clientMetadataUrl ?? 'client');
      await provider.redirectToAuthorization(url);
      return 'REDIRECT';
    });
    const url = await startGatewayMcpOAuth(t.db, ws, id, 'session', 'https://datum.example');
    return new URL(url).searchParams.get('state') as string;
  }
  it.each(['oauth2', 'cimd'] as const)(
    'connects %s with session-bound one-use PKCE and encrypted credentials',
    async (mode) => {
      const s = await setup(mode);
      const state = await start(s.ws, s.id);
      const [attempt] = await t.db.tenant(s.ws, (tx) => tx.select().from(schema.oauthStates));
      expect(attempt).toMatchObject({
        connectionId: null,
        gatewayServerId: s.id,
        kind: 'gateway',
        consumedAt: null,
      });
      expect(attempt?.verifierEnc?.includes(Buffer.from('test-pkce-verifier'))).toBe(false);
      await expect(
        finishGatewayMcpOAuth(t.db, s.ws, 'other', 'https://datum.example', {
          state,
          code: 'code',
        }),
      ).rejects.toMatchObject({ reason: 'session' });
      mocked.mockImplementationOnce(async (provider, options) => {
        expect(options.authorizationCode).toBe('code');
        expect(await provider.codeVerifier()).toBe('test-pkce-verifier');
        await provider.saveTokens({
          access_token: 'access-test',
          token_type: 'Bearer',
          refresh_token: 'refresh-test',
          expires_in: 3600,
        });
        return 'AUTHORIZED';
      });
      expect(
        await finishGatewayMcpOAuth(t.db, s.ws, 'session', 'https://datum.example', {
          state,
          code: 'code',
          connectedBy: { userId: 'admin' },
        }),
      ).toEqual({ connectionId: s.id, denied: false });
      expect(await gatewayUpstreamToken(t.db, s.ws, s.id)).toBe('access-test');
      await t.db.tenant(s.ws, async (tx) => {
        const row = await gatewayServerRow(tx, s.id);
        expect(row.status).toBe('connected');
        expect(row.credentialsEnc?.includes(Buffer.from('access-test'))).toBe(false);
        const [used] = await tx.select().from(schema.oauthStates);
        expect(used?.verifierEnc).toBeNull();
        expect(used?.consumedAt).not.toBeNull();
        const audits = await tx
          .select()
          .from(schema.auditEvents)
          .where(eq(schema.auditEvents.action, 'gateway_server.connected'));
        expect(audits).toMatchObject([{ actorId: 'admin', subjects: { serverId: s.id } }]);
        expect(JSON.stringify(audits)).not.toMatch(/access-test|refresh-test|client-secret/);
      });
      await expect(
        finishGatewayMcpOAuth(t.db, s.ws, 'session', 'https://datum.example', {
          state,
          code: 'code',
        }),
      ).rejects.toMatchObject({ reason: 'not_found' });
    },
  );
  it('retires the previous grant and its ephemeral tokens on fresh authorization', async () => {
    const s = await setup();
    const token = await t.db.tenant(s.ws, async (tx) => {
      const row = await gatewayServerRow(tx, s.id);
      await saveGatewayCredentials(tx, s.id, {
        ...(await readGatewayCredentials(tx, row)),
        mcp_tokens: JSON.stringify({
          access_token: 'previous',
          refresh_token: 'previous-refresh',
          token_type: 'Bearer',
        }),
      });
      const tokens = await storeEphemeralReferences(tx, row, [
        { kind: 'email', value: 'contact@example.test' },
      ]);
      return findReferences([...tokens.values()][0])[0]?.token as string;
    });
    const state = await start(s.ws, s.id);
    mocked.mockImplementationOnce(async (provider) => {
      await provider.saveTokens({ access_token: 'new-account', token_type: 'Bearer' });
      return 'AUTHORIZED';
    });
    await finishGatewayMcpOAuth(t.db, s.ws, 'session', 'https://datum.example', {
      state,
      code: 'code',
    });
    await t.db.tenant(s.ws, async (tx) => {
      const credentials = await readGatewayCredentials(tx, await gatewayServerRow(tx, s.id));
      expect(JSON.parse(credentials.mcp_tokens ?? '{}')).toEqual({
        access_token: 'new-account',
        token_type: 'Bearer',
      });
      await expect(ephemeralRow(tx, s.id, token)).rejects.toThrow('expired');
    });
  });
  it('refuses a stale authorization after a configuration replacement', async () => {
    const s = await setup();
    const state = await start(s.ws, s.id);
    await t.db.tenant(s.ws, (tx) =>
      updateGatewayServer(tx, { id: s.id, url: 'https://replacement.example/mcp' }, userActor),
    );
    await expect(
      finishGatewayMcpOAuth(t.db, s.ws, 'session', 'https://datum.example', {
        state,
        code: 'code',
      }),
    ).rejects.toThrow('changed');
    expect(mocked).toHaveBeenCalledTimes(1);
  });
  it('refreshes through the provider and persists needs_auth on invalid grants', async () => {
    const s = await setup();
    const expired = async () =>
      t.db.tenant(s.ws, async (tx) => {
        await lockWorkspace(tx);
        const credentials = await readGatewayCredentials(tx, await gatewayServerRow(tx, s.id));
        await saveGatewayCredentials(tx, s.id, {
          ...credentials,
          mcp_public_url: 'https://datum.example',
          mcp_expires_at: '0',
          mcp_tokens: JSON.stringify({
            access_token: 'old',
            refresh_token: 'refresh',
            token_type: 'Bearer',
          }),
        });
      });
    await expired();
    mocked.mockImplementationOnce(async (provider) => {
      expect(await provider.tokens()).toMatchObject({ refresh_token: 'refresh' });
      await provider.saveTokens({ access_token: 'new', token_type: 'Bearer', expires_in: 3600 });
      return 'AUTHORIZED';
    });
    expect(await gatewayUpstreamToken(t.db, s.ws, s.id)).toBe('new');
    await expired();
    mocked.mockRejectedValueOnce(new InvalidGrantError('fixture'));
    await expect(gatewayUpstreamToken(t.db, s.ws, s.id)).rejects.toMatchObject({
      reason: 'invalid_grant',
    });
    expect(await t.db.tenant(s.ws, (tx) => gatewayServerRow(tx, s.id))).toMatchObject({
      status: 'needs_auth',
    });
  });
  it('does not save a refresh onto an address changed while it was saving', async () => {
    const s = await setup();
    await t.db.tenant(s.ws, async (tx) => {
      const row = await gatewayServerRow(tx, s.id);
      await saveGatewayCredentials(tx, s.id, {
        ...(await readGatewayCredentials(tx, row)),
        mcp_public_url: 'https://datum.example',
        mcp_expires_at: '0',
        mcp_tokens: JSON.stringify({
          access_token: 'old',
          refresh_token: 'refresh',
          token_type: 'Bearer',
        }),
      });
    });
    let edited = () => {};
    const release = new Promise<void>((resolve) => {
      edited = resolve;
    });
    let edit: Promise<unknown> = Promise.resolve();
    mocked.mockImplementationOnce(async (provider) => {
      await provider.tokens();
      // An address-only edit is under way, uncommitted, when the refresh saves.
      await new Promise<void>((started) => {
        edit = t.db.tenant(s.ws, async (tx) => {
          await updateGatewayServer(tx, { id: s.id, url: 'https://other.example/mcp' }, userActor);
          started();
          await release;
        });
      });
      const saving = provider.saveTokens({ access_token: 'new', token_type: 'Bearer' });
      setTimeout(edited, 300);
      await saving;
      return 'AUTHORIZED';
    });
    await expect(gatewayUpstreamToken(t.db, s.ws, s.id)).rejects.toThrow(
      ConnectionConfigChangedError,
    );
    await edit;
    expect(await t.db.tenant(s.ws, (tx) => gatewayServerRow(tx, s.id))).toMatchObject({
      url: 'https://other.example/mcp',
      status: 'pending',
      credentialsEnc: null,
    });
  });
  it('none returns no token; a missing OAuth grant persists needs_auth', async () => {
    const open = await setup('none');
    expect(await gatewayUpstreamToken(t.db, open.ws, open.id)).toBe('');
    const locked = await setup();
    await expect(gatewayUpstreamToken(t.db, locked.ws, locked.id)).rejects.toMatchObject({
      reason: 'invalid_grant',
    });
    expect(await t.db.tenant(locked.ws, (tx) => gatewayServerRow(tx, locked.id))).toMatchObject({
      status: 'needs_auth',
    });
    expect(mocked).not.toHaveBeenCalled();
  });
});
