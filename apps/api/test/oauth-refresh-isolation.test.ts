import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { and, eq, sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { databaseUrl } from './harness.js';
import { OAuthClient, pkce } from './oauth-client.js';
import { CIMD_ORIGIN, type OAuthHarness, oauthHarness } from './oauth-harness.js';

describe.skipIf(databaseUrl() === null)('refresh grant isolation', () => {
  let h: OAuthHarness;
  beforeAll(async () => {
    h = await oauthHarness();
  }, 120_000);
  afterAll(async () => {
    await h?.close();
  });
  const grantIds = async (email: string, clientId: string) =>
    (
      await h.t.system
        .select({ id: schema.oauthConsent.id })
        .from(schema.oauthConsent)
        .innerJoin(schema.authUser, eq(schema.authUser.id, schema.oauthConsent.userId))
        .where(and(eq(schema.authUser.email, email), eq(schema.oauthConsent.clientId, clientId)))
    )
      .map((row) => row.id)
      .sort();
  const userClient = async (name: string) => {
    const callback = 'http://127.0.0.1:8765/callback';
    const clientId = `${CIMD_ORIGIN}/replay.json`;
    h.publish('/replay.json', {
      client_id: clientId,
      client_name: 'Replay fixture',
      redirect_uris: [callback],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      scope: 'read offline_access',
    });
    const email = `${name}-${randomUUID()}@example.com`;
    const jar = await h.signIn(email, { role: 'member' });
    const client = new OAuthClient(h.resource, callback);
    client.useCookies(jar);
    client.clientId = clientId;
    const { server } = await client.discover();
    const connect = async () => {
      const { verifier, challenge } = pkce();
      const allowed = await client.authorize(server, {
        resource: h.resource,
        scope: 'read offline_access',
        challenge,
      });
      const tokens = await client.token(server, {
        grant_type: 'authorization_code',
        code: allowed.url.searchParams.get('code') as string,
        redirect_uri: callback,
        code_verifier: verifier,
        resource: h.resource,
      });
      expect(tokens.status).toBe(200);
      return tokens.body.refresh_token as string;
    };
    const refresh = (token: string, scope?: string) =>
      client.token(server, {
        grant_type: 'refresh_token',
        refresh_token: token,
        ...(scope ? { scope } : {}),
        resource: h.resource,
      });
    return { client, jar, email, connect, refresh };
  };
  it('keeps only offline refresh tokens usable after browser sign-out', async () => {
    const user = await userClient('logout');
    const offline = await user.connect();
    const narrowed = await user.refresh(await user.connect(), 'read');
    expect(narrowed.status).toBe(200);
    expect(narrowed.body.scope).toBe('read');
    expect.assert(narrowed.body.refresh_token);
    const out = await fetch(`${h.url}/auth/sign-out`, {
      method: 'POST',
      headers: { cookie: user.jar.join('; '), origin: h.url, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(out.status).toBe(200);
    expect(await user.refresh(narrowed.body.refresh_token)).toMatchObject({
      status: 400,
      body: { error: 'invalid_grant' },
    });
    expect((await user.refresh(offline)).status).toBe(200);
  });
  it('invalidates a replayed grant successor while a concurrent unrelated refresh survives', async () => {
    const a = await userClient('replay-a');
    const b = await userClient('replay-b');
    const initialA = await a.connect();
    const initialB = await b.connect();
    const nextA = await a.refresh(initialA);
    expect(nextA.status).toBe(200);
    // MCP deliberately permits an identical retry for 30 seconds. Exercise
    // replay-family shutdown after that grace without a timing-dependent sleep.
    expect((await a.refresh(initialA)).status).toBe(200);
    const [person] = await h.t.system
      .select()
      .from(schema.authUser)
      .where(eq(schema.authUser.email, a.email));
    await h.t.system
      .update(schema.oauthRefreshToken)
      .set({ rotationReplayExpiresAt: new Date(0) })
      .where(eq(schema.oauthRefreshToken.userId, person?.id as string));
    const [replayedA, nextB] = await Promise.all([a.refresh(initialA), b.refresh(initialB)]);
    expect(replayedA.status).toBe(400);
    expect(nextB.status).toBe(200);
    expect(h.logs).toContainEqual({
      message: 'oauth refresh token replay ended a connector grant',
      fields: expect.objectContaining({ user_id: person?.id }),
    });
    expect((await a.refresh(nextA.body.refresh_token as string)).status).toBe(400);
    expect((await b.refresh(nextB.body.refresh_token as string)).status).toBe(200);
  });
  it('ends a replayed grant even when the token cleanup fails', async () => {
    const user = await userClient('cleanup-fails');
    const initial = await user.connect();
    const next = await user.refresh(initial);
    expect(next.status).toBe(200);
    const [person] = await h.t.system
      .select()
      .from(schema.authUser)
      .where(eq(schema.authUser.email, user.email));
    await h.t.system
      .update(schema.oauthRefreshToken)
      .set({ rotationReplayExpiresAt: new Date(0) })
      .where(eq(schema.oauthRefreshToken.userId, person?.id as string));
    const query = pg.Client.prototype.query;
    let failed = 0;
    const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
      this: pg.Client,
      ...args: unknown[]
    ) {
      const [first] = args;
      const statement = typeof first === 'string' ? first : (first as { text?: string })?.text;
      if (statement?.startsWith('delete from "auth_oauth_access_token"')) {
        failed++;
        const text = 'select 1 / 0';
        args[0] = typeof first === 'string' ? text : { ...(first as object), text };
      }
      return (query as (...a: unknown[]) => unknown).apply(this, args);
    } as typeof query);
    try {
      // Not `user.refresh`: a failed request has no JSON body to read.
      const { server } = await user.client.discover();
      const replay = await fetch(server.token_endpoint, {
        method: 'POST',
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: user.client.clientId as string,
          refresh_token: initial,
          resource: h.resource,
        }),
      });
      expect(replay.status).toBe(500);
    } finally {
      spy.mockRestore();
    }
    expect(failed).toBe(1);
    expect(await grantIds(user.email, user.client.clientId as string)).toEqual([]);
    expect((await user.refresh(next.body.refresh_token as string)).status).toBe(400);
  });
  it('preserves a new consent lifetime after reconnecting the same client and workspace', async () => {
    const user = await userClient('reconnected');
    const old = await user.connect();
    const previousGrant = await grantIds(user.email, user.client.clientId as string);
    const revoked = await fetch(`${h.url}/auth/oauth/connectors/revoke`, {
      method: 'POST',
      headers: { cookie: user.jar.join('; '), origin: h.url, 'content-type': 'application/json' },
      body: JSON.stringify({ clientId: user.client.clientId }),
    });
    expect(revoked.status).toBe(200);
    const current = await user.connect();
    const currentGrant = await grantIds(user.email, user.client.clientId as string);
    expect(currentGrant).toHaveLength(1);
    expect(currentGrant).not.toEqual(previousGrant);
    expect((await user.refresh(old)).status).toBe(400);
    expect(await grantIds(user.email, user.client.clientId as string)).toEqual(currentGrant);
    expect((await user.refresh(current)).status).toBe(200);
  });
  it('does not revive a replay-invalidated grant through an in-flight successor insert', async () => {
    const user = await userClient('rotation-race');
    const initial = await user.connect();
    const rotated = await user.refresh(initial);
    expect(rotated.status).toBe(200);
    const [person] = await h.t.system
      .select()
      .from(schema.authUser)
      .where(eq(schema.authUser.email, user.email));
    await h.t.system
      .update(schema.oauthRefreshToken)
      .set({ rotationReplayExpiresAt: new Date(0) })
      .where(eq(schema.oauthRefreshToken.userId, person?.id as string));

    let signalReached!: () => void;
    const reached = new Promise<void>((resolve) => {
      signalReached = resolve;
    });
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const query = pg.Client.prototype.query;
    let held = false;
    // Pause only the successor INSERT: the real provider already committed
    // its compare-and-set on the previous refresh row. No timing sleeps.
    const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
      this: pg.Client,
      ...args: unknown[]
    ) {
      const statement =
        typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string })?.text;
      if (!held && statement?.startsWith('insert into "auth_oauth_refresh_token"')) {
        held = true;
        signalReached();
        const invoke = () => (query as (...a: unknown[]) => unknown).apply(this, args);
        if (typeof args.at(-1) === 'function') {
          void barrier.then(invoke);
          return;
        }
        return barrier.then(invoke);
      }
      return (query as (...a: unknown[]) => unknown).apply(this, args);
    } as typeof query);
    let pending: ReturnType<typeof user.refresh> | undefined;
    try {
      pending = user.refresh(rotated.body.refresh_token as string);
      await Promise.race([
        reached,
        pending.then(() => {
          throw new Error('rotation missed insert barrier');
        }),
      ]);
      expect((await user.refresh(initial)).status).toBe(400);
      release();
      const successor = await pending;
      if (successor.status === 200) {
        const reused = await user.refresh(successor.body.refresh_token as string);
        const mcp = await fetch(h.resource, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${successor.body.access_token}`,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
        });
        expect.soft(reused.status).toBe(400);
        expect.soft(mcp.status).toBe(401);
      } else expect(successor.status).toBe(400);
    } finally {
      release();
      await pending;
      spy.mockRestore();
    }
  });
  it('does not widen invalidation for a legacy revoked token without a consent identity', async () => {
    const user = await userClient('legacy');
    const old = await user.connect();
    const [person] = await h.t.system
      .select()
      .from(schema.authUser)
      .where(eq(schema.authUser.email, user.email));
    await h.t.system
      .update(schema.oauthRefreshToken)
      .set({ referenceId: null, revoked: new Date() })
      .where(eq(schema.oauthRefreshToken.userId, person?.id as string));
    const current = await user.connect();
    expect((await user.refresh(old)).status).toBe(400);
    expect((await user.refresh(current)).status).toBe(200);
  });
  it('does not let a revoked token from one client destroy another client refresh grant', async () => {
    const callback = 'http://127.0.0.1:8765/callback';
    const email = `client-victim-${randomUUID()}@example.com`;
    const victim = await h.signIn(email, { role: 'member' });
    const connect = async (name: string) => {
      const clientId = `${CIMD_ORIGIN}/${name}.json`;
      h.publish(`/${name}.json`, {
        client_id: clientId,
        client_name: name,
        redirect_uris: [callback],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        scope: 'read offline_access',
      });
      const client = new OAuthClient(h.resource, callback);
      client.useCookies(victim);
      client.clientId = clientId;
      const { server } = await client.discover();
      const { verifier, challenge } = pkce();
      const allowed = await client.authorize(server, {
        resource: h.resource,
        scope: 'read offline_access',
        challenge,
      });
      const tokens = await client.token(server, {
        grant_type: 'authorization_code',
        code: allowed.url.searchParams.get('code') as string,
        redirect_uri: callback,
        code_verifier: verifier,
        resource: h.resource,
      });
      expect(tokens.status).toBe(200);
      return { client, server, token: tokens.body.refresh_token as string };
    };
    const a = await connect('client-a');
    const b = await connect('client-b');
    const grants = await grantIds(email, b.client.clientId as string);
    expect(grants).toHaveLength(1);
    const revoke = (clientId: string, token: string) =>
      fetch(`${h.url}/auth/oauth2/revoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: clientId, token, token_type_hint: 'refresh_token' }),
      });
    expect((await revoke(a.client.clientId as string, a.token)).status).toBe(200);
    await revoke(b.client.clientId as string, a.token);
    expect(await grantIds(email, b.client.clientId as string)).toEqual(grants);
    const refreshed = await b.client.token(b.server, {
      grant_type: 'refresh_token',
      refresh_token: b.token,
      resource: h.resource,
    });
    expect(refreshed.status).toBe(200);
  });
  it('preserves B after an A owner revokes A and the agent retries A refresh', async () => {
    const callback = 'http://127.0.0.1:8765/callback';
    const clientId = `${CIMD_ORIGIN}/isolation.json`;
    h.publish('/isolation.json', {
      client_id: clientId,
      client_name: 'Isolation',
      redirect_uris: [callback],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      scope: 'read offline_access',
    });
    const b = await h.workspace(`other-${randomUUID()}`);
    const email = `victim-${randomUUID()}@example.com`;
    const victim = await h.signIn(email, { role: 'member' });
    const [user] = await h.t.system
      .select()
      .from(schema.authUser)
      .where(eq(schema.authUser.email, email));
    await h.t.system
      .insert(schema.authMember)
      .values({ id: randomUUID(), organizationId: b, userId: user?.id as string, role: 'owner' });
    const owner = await h.signIn(`owner-${randomUUID()}@example.com`, { role: 'owner' });
    const client = new OAuthClient(h.resource, callback);
    client.useCookies(victim);
    client.clientId = clientId;
    const { server } = await client.discover();
    const connect = async (resource: string) => {
      const { verifier, challenge } = pkce();
      const allowed = await client.authorize(server, {
        resource,
        scope: 'read offline_access',
        challenge,
      });
      const tokens = await client.token(server, {
        grant_type: 'authorization_code',
        code: allowed.url.searchParams.get('code') as string,
        redirect_uri: callback,
        code_verifier: verifier,
        resource,
      });
      expect(tokens.status).toBe(200);
      return tokens.body.refresh_token as string;
    };
    const tokenA = await connect(h.resource);
    const resourceB = `${h.url}/mcp/${b}`;
    const tokenB = await connect(resourceB);
    // The MCP tokens are JWTs. A refresh family can also hold opaque access
    // tokens, which the provider ends by client and person, not by grant.
    const opaque = async (resource: string, legacy = false) => {
      const [refresh] = await h.t.system
        .select()
        .from(schema.oauthRefreshToken)
        .where(
          and(
            eq(schema.oauthRefreshToken.userId, user?.id as string),
            sql`${schema.oauthRefreshToken.resources} @> ${JSON.stringify([resource])}::jsonb`,
          ),
        );
      expect.assert(refresh);
      const id = randomUUID();
      await h.t.system.insert(schema.oauthAccessToken).values({
        id,
        token: id,
        clientId,
        userId: refresh.userId,
        referenceId: legacy ? null : refresh.referenceId,
        refreshId: refresh.id,
        scopes: refresh.scopes,
        expiresAt: new Date(Date.now() + 60_000),
      });
      return id;
    };
    const opaqueA = await opaque(h.resource);
    // The foreign key identifies the parent even when the access row has no grant ID.
    const linkedA = await opaque(h.resource, true);
    const opaqueB = await opaque(resourceB);
    const linkedB = await opaque(resourceB, true);
    const revoked = await fetch(`${h.url}/auth/oauth/connectors/revoke`, {
      method: 'POST',
      headers: { cookie: owner.join('; '), origin: h.url, 'content-type': 'application/json' },
      body: JSON.stringify({ clientId, userId: user?.id as string }),
    });
    expect(revoked.status).toBe(200);
    const failedA = await client.token(server, {
      grant_type: 'refresh_token',
      refresh_token: tokenA,
      resource: h.resource,
    });
    expect(failedA.status).toBe(400);
    const refreshedB = await client.token(server, {
      grant_type: 'refresh_token',
      refresh_token: tokenB,
      resource: resourceB,
    });
    expect(refreshedB.status).toBe(200);
    const left = await h.t.system
      .select({ id: schema.oauthAccessToken.id })
      .from(schema.oauthAccessToken)
      .where(eq(schema.oauthAccessToken.userId, user?.id as string));
    const ids = left.map((row) => row.id);
    expect(ids).toContain(opaqueB);
    expect(ids).toContain(linkedB);
    expect(ids).not.toContain(opaqueA);
    expect(ids).not.toContain(linkedA);
  });
});
