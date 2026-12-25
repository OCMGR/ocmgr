import { randomBytes, randomUUID } from 'node:crypto';
import * as dns from 'node:dns/promises';
import { schema } from '@ocmgr/db';
import { configureEgress } from '@ocmgr/egress';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { readCredentials, setCredentials } from '../src/connections.js';
import {
  commonRoomFetch,
  commonRoomOAuthProvider,
  commonRoomSourceForConnection,
  finishCommonRoomOAuth,
  startCommonRoomOAuth,
} from '../src/migration/oauth.js';

const publicUrl = 'https://community.example.test';
function vendor() {
  const requests: { url: string; body: string }[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    requests.push({ url, body: String(init?.body ?? '') });
    if (url.includes('oauth-protected-resource'))
      return Response.json({
        resource: 'https://mcp.commonroom.io/mcp',
        authorization_servers: ['https://login.commonroom.io/'],
        scopes_supported: ['openid', 'profile', 'email', 'offline_access'],
      });
    if (url.includes('.well-known'))
      return Response.json({
        issuer: 'https://login.commonroom.io/',
        authorization_endpoint: 'https://login.commonroom.io/authorize',
        token_endpoint: 'https://login.commonroom.io/oauth/token',
        registration_endpoint: 'https://login.commonroom.io/oidc/register',
        response_types_supported: ['code'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        client_id_metadata_document_supported: true,
      });
    if (url.endsWith('/oauth/token'))
      return Response.json({
        access_token: 'private-access-token',
        refresh_token: 'private-refresh-token',
        token_type: 'Bearer',
        expires_in: 3600,
      });
    throw new Error('Unexpected vendor endpoint');
  };
  return { fetcher, requests };
}
describe.skipIf(databaseUrl() === null)('Common Room OAuth security', () => {
  let t: TestDatabase, oldKey: string | undefined;
  beforeAll(async () => {
    oldKey = process.env.OCMGR_MASTER_KEYS;
    process.env.OCMGR_MASTER_KEYS = `test:${randomBytes(32).toString('base64')}`;
    t = await freshDatabase();
  });
  afterAll(async () => {
    if (oldKey === undefined) delete process.env.OCMGR_MASTER_KEYS;
    else process.env.OCMGR_MASTER_KEYS = oldKey;
    await t?.close();
  });
  async function setup() {
    const ws = await seedWorkspace(t.system);
    const id = await t.db.tenant(ws, async (tx) => {
      const id = await seedConnection(tx, 'csv');
      await tx
        .update(schema.connections)
        .set({ config: { connector: 'commonroom', sourceWorkspace: 'room' } })
        .where(eq(schema.connections.id, id));
      await setCredentials(tx, id, { apiToken: 'separate-rest-token' });
      return id;
    });
    return { ws, id, session: randomUUID() };
  }
  async function expectScrubbed(ws: string) {
    const [row] = await t.db.tenant(ws, (tx) => tx.select().from(schema.oauthStates));
    expect(row?.consumedAt).toBeInstanceOf(Date);
    expect(row?.verifierEnc).toBeNull();
  }
  it('explains a missing REST token with an agent action before any provider call', async () => {
    const { ws, id } = await setup();
    await t.db.tenant(ws, (tx) => setCredentials(tx, id, {}));
    await expect(
      commonRoomSourceForConnection(t.db, ws, id, 'rest', publicUrl),
    ).rejects.toMatchObject({
      message: 'No Common Room API token is stored on this connection.',
      hint: expect.stringContaining('update_connection credentials.apiToken'),
    });
  });
  it('applies runtime DNS policy to default Common Room OAuth transports', async () => {
    const { ws, id, session } = await setup();
    const v = vendor();
    const redirect = new URL(
      await startCommonRoomOAuth(t.db, ws, id, session, publicUrl, v.fetcher),
    );
    const request = commonRoomFetch();
    // The vendor origin is fixed, but its current DNS answers must still obey
    // deny. No request leaves the test: the private answer is refused first.
    // Egress uses a c-ares `Resolver` rather than `dns.lookup`, so plant both
    // address-family answers there to avoid reaching a real name server.
    const lookup = vi.spyOn(dns.Resolver.prototype, 'resolve4').mockResolvedValue(['127.0.0.1']);
    vi.spyOn(dns.Resolver.prototype, 'resolve6').mockResolvedValue([]);
    const raw = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('raw fetch bypass'));
    configureEgress('deny');
    try {
      await expect(request('https://mcp.commonroom.io/mcp')).rejects.toThrow(
        'Private or unresolved egress destination denied',
      );
      await expect(startCommonRoomOAuth(t.db, ws, id, session, publicUrl)).rejects.toThrow();
      await expect(
        finishCommonRoomOAuth(t.db, ws, session, publicUrl, {
          state: redirect.searchParams.get('state') ?? '',
          code: 'one-time-code',
        }),
      ).rejects.toThrow();
      expect(lookup).toHaveBeenCalled();
      expect(raw).not.toHaveBeenCalled();
    } finally {
      configureEgress('allow');
      vi.restoreAllMocks();
    }
  });
  it('uses CIMD and S256, saves tokens in the vault, and consumes callbacks once', async () => {
    const { ws, id, session } = await setup(),
      v = vendor();
    const redirect = new URL(
      await startCommonRoomOAuth(t.db, ws, id, session, publicUrl, v.fetcher),
    );
    expect(redirect.origin).toBe('https://login.commonroom.io');
    expect(redirect.searchParams.get('redirect_uri')).toBe(
      `${publicUrl}/connect/commonroom/callback`,
    );
    expect(redirect.searchParams.get('client_id')).toBe(
      `${publicUrl}/connect/commonroom/client-metadata.json`,
    );
    expect(redirect.searchParams.get('code_challenge_method')).toBe('S256');
    const state = redirect.searchParams.get('state') as string;
    expect(
      await finishCommonRoomOAuth(
        t.db,
        ws,
        session,
        publicUrl,
        {
          state,
          code: 'one-time-code',
          connectedBy: { userId: 'user-ada', clientIp: '203.0.113.7' },
        },
        v.fetcher,
      ),
    ).toEqual({ connectionId: id, denied: false });
    await expectScrubbed(ws);
    // Record who connected it and from where, as the generic callback does.
    const [connected] = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'connection.connected')),
    );
    expect(connected).toMatchObject({
      actorType: 'user',
      actorId: 'user-ada',
      subjects: { connectionId: id, kind: 'commonroom', clientIp: '203.0.113.7' },
    });
    const lateProvider = await commonRoomOAuthProvider(t.db, ws, id, publicUrl, {
      state,
      authorization: true,
    });
    await expect(lateProvider.saveCodeVerifier('late-verifier')).rejects.toThrow();
    await expectScrubbed(ws);
    const saved = await t.db.tenant(ws, (tx) => readCredentials(tx, id));
    expect(saved.apiToken).toBe('separate-rest-token');
    expect(JSON.parse(saved.mcp_tokens as string).refresh_token).toBe('private-refresh-token');
    const exchange = v.requests.find((r) => r.url.endsWith('/oauth/token'));
    expect(new URLSearchParams(exchange?.body).get('code_verifier')).toMatch(
      /^[A-Za-z0-9._~-]{43,128}$/,
    );
    const count = v.requests.length;
    await expect(
      finishCommonRoomOAuth(t.db, ws, session, publicUrl, { state, code: 'replay' }, v.fetcher),
    ).rejects.toThrow();
    expect(v.requests).toHaveLength(count);
  });
  it('rejects another session and tenant before exchanging a code; denial consumes state', async () => {
    const { ws, id, session } = await setup(),
      v = vendor();
    const state = new URL(
      await startCommonRoomOAuth(t.db, ws, id, session, publicUrl, v.fetcher),
    ).searchParams.get('state') as string;
    const other = await seedWorkspace(t.system);
    const count = v.requests.length;
    await expect(
      finishCommonRoomOAuth(t.db, other, session, publicUrl, { state, code: 'x' }, v.fetcher),
    ).rejects.toThrow();
    await expect(
      finishCommonRoomOAuth(t.db, ws, randomUUID(), publicUrl, { state, code: 'x' }, v.fetcher),
    ).rejects.toThrow();
    expect(v.requests).toHaveLength(count);
    await expect(
      finishCommonRoomOAuth(t.db, ws, session, publicUrl, { state, denied: true }, v.fetcher),
    ).resolves.toEqual({ connectionId: id, denied: true });
    await expectScrubbed(ws);
    expect(v.requests).toHaveLength(count);
  });
  it('rejects workspace changes without a token request', async () => {
    const { ws, id, session } = await setup(),
      v = vendor();
    const state = new URL(
      await startCommonRoomOAuth(t.db, ws, id, session, publicUrl, v.fetcher),
    ).searchParams.get('state') as string;
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.connections)
        .set({ config: { connector: 'commonroom', sourceWorkspace: 'different' } })
        .where(eq(schema.connections.id, id)),
    );
    const count = v.requests.length;
    await expect(
      finishCommonRoomOAuth(t.db, ws, session, publicUrl, { state, code: 'x' }, v.fetcher),
    ).rejects.toThrow();
    expect(v.requests).toHaveLength(count);
    await expect(
      finishCommonRoomOAuth(t.db, ws, session, publicUrl, { state, code: 'x' }, v.fetcher),
    ).rejects.toThrow();
  });
  it.each(['provider failure', 'missing code'] as const)(
    'keeps consumption scrubbed after %s',
    async (failure) => {
      const { ws, id, session } = await setup();
      const v = vendor();
      const state = new URL(
        await startCommonRoomOAuth(t.db, ws, id, session, publicUrl, v.fetcher),
      ).searchParams.get('state') as string;
      let exchanged = false;
      const request: typeof fetch = async (input, init) => {
        if (String(input).endsWith('/oauth/token')) {
          await expectScrubbed(ws);
          exchanged = true;
          return Response.json({ error: 'invalid_grant' }, { status: 400 });
        }
        return v.fetcher(input, init);
      };
      await expect(
        finishCommonRoomOAuth(
          t.db,
          ws,
          session,
          publicUrl,
          { state, ...(failure === 'provider failure' ? { code: 'bad-code' } : {}) },
          request,
        ),
      ).rejects.toThrow();
      expect(exchanged).toBe(failure === 'provider failure');
      await expectScrubbed(ws);
      await expect(
        finishCommonRoomOAuth(t.db, ws, session, publicUrl, { state, code: 'replay' }, request),
      ).rejects.toThrow();
    },
  );
  /*
   * A token refresh outside an authorisation keeps the connection’s
   * verification, so migration cutover can still recognise a verified source.
   * A new authorisation’s tokens invalidate verification.
   */
  it('keeps the connection verified across a token refresh, not across a new authorization', async () => {
    const { ws, id } = await setup();
    const verified = () =>
      t.db.tenant(ws, async (tx) => {
        await tx
          .update(schema.connections)
          .set({ lastVerifyAt: new Date(), lastVerifyOk: true })
          .where(eq(schema.connections.id, id));
      });
    const lastVerifyOk = async () =>
      (
        await t.db.tenant(ws, (tx) =>
          tx.select().from(schema.connections).where(eq(schema.connections.id, id)),
        )
      )[0]?.lastVerifyOk;
    await verified();
    const refreshing = await commonRoomOAuthProvider(t.db, ws, id, publicUrl);
    await refreshing.saveTokens({ access_token: 'refreshed', token_type: 'Bearer' });
    expect(await lastVerifyOk()).toBe(true);
    const authorizing = await commonRoomOAuthProvider(t.db, ws, id, publicUrl, {
      authorization: true,
    });
    await authorizing.saveTokens({ access_token: 'new-grant', token_type: 'Bearer' });
    expect(await lastVerifyOk()).toBeNull();
  });
  it('never overwrites a newer grant after a concurrent refresh', async () => {
    const { ws, id } = await setup();
    const a = await commonRoomOAuthProvider(t.db, ws, id, publicUrl),
      b = await commonRoomOAuthProvider(t.db, ws, id, publicUrl);
    await a.saveTokens({ access_token: 'newer', refresh_token: 'rotated', token_type: 'Bearer' });
    await expect(b.saveTokens({ access_token: 'stale', token_type: 'Bearer' })).rejects.toThrow();
    expect((await a.tokens())?.access_token).toBe('newer');
    await a.saveTokens({ access_token: 'refreshed', token_type: 'Bearer' });
    expect((await a.tokens())?.refresh_token).toBe('rotated');
  });
  it('hands the SDK one bounded buffer for fragmented JSON, and refuses an oversized body', async () => {
    const json = JSON.stringify({ issuer: 'https://login.commonroom.io', pad: 'x'.repeat(4096) });
    let offset = 0;
    const fragmented = commonRoomFetch(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(c) {
              if (offset === json.length) c.close();
              else c.enqueue(Uint8Array.of(json.charCodeAt(offset++)));
            },
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
    );
    const response = await fragmented('https://login.commonroom.io/.well-known/openid');
    const reader = response.body?.getReader();
    const first = await reader?.read();
    expect(first?.value?.byteLength).toBe(json.length);
    reader?.releaseLock();

    let pulled = 0;
    let cancelled = false;
    const oversized = commonRoomFetch(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(c) {
              pulled += 1;
              c.enqueue(new Uint8Array(1024 * 1024));
            },
            cancel() {
              cancelled = true;
            },
          }),
        ),
    );
    await expect(oversized('https://mcp.commonroom.io/mcp')).rejects.toMatchObject({
      kind: 'contract',
    });
    expect(pulled).toBeLessThan(20);
    expect(cancelled).toBe(true);

    // An event stream is still handed over open, not buffered to its end.
    const sse = commonRoomFetch(
      async () =>
        new Response(new ReadableStream<Uint8Array>(), {
          headers: { 'content-type': 'text/event-stream' },
        }),
    );
    const open = await sse('https://mcp.commonroom.io/mcp');
    expect(open.headers.get('content-type')).toBe('text/event-stream');
    await open.body?.cancel();
  });
  it('blocks arbitrary discovery hosts and redirects before network access', async () => {
    let calls = 0;
    const request = commonRoomFetch(async () => {
      calls++;
      return Response.json({});
    });
    await expect(request('http://127.0.0.1/secrets')).rejects.toThrow();
    await expect(request('https://attacker.example.test/token')).rejects.toThrow();
    await expect(request('https://user:password@login.commonroom.io/token')).rejects.toThrow();
    expect(calls).toBe(0);
    const { ws, id } = await setup();
    const provider = await commonRoomOAuthProvider(t.db, ws, id, publicUrl);
    await expect(
      provider.redirectToAuthorization(new URL('https://attacker.example.test/authorize')),
    ).rejects.toThrow();
  });
});
