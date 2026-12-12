import { randomUUID } from 'node:crypto';
import { resolveSession } from '@ocmgr/auth';
import { createApiKey, schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type AuthHarness,
  authHarness,
  databaseUrl,
  jar,
  PUBLIC_URL,
} from '../../../packages/auth/test/harness.js';
import { emailSignIn, enroll } from '../../../packages/auth/test/two-factor-helpers.js';
import { createApp } from '../src/app.js';
import { RateLimiter } from '../src/rate-limit.js';

describe.skipIf(databaseUrl() === null)('two-factor across served surfaces', () => {
  let h: AuthHarness;
  let app: ReturnType<typeof createApp>;
  let workspaceId: string;
  beforeAll(async () => {
    h = await authHarness();
    workspaceId = await h.workspace('Factor API');
    app = createApp({
      db: h.t.db,
      auth: h.auth,
      publicUrl: PUBLIC_URL,
      limiter: new RateLimiter({ limit: 1000, intervalSeconds: 60 }),
    });
  });
  afterAll(async () => {
    await h?.close();
  });
  const request = (path: string, cookies: string[], body?: unknown, bearer?: string) =>
    app.request(`${PUBLIC_URL}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        cookie: cookies.join('; '),
        origin: PUBLIC_URL,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  async function member(email: string, role: 'owner' | 'member' = 'owner') {
    await emailSignIn(h, email);
    const userId = await h.joinWorkspace(email, workspaceId, role);
    const cookies = jar([], (await emailSignIn(h, email)).cookies);
    return { userId, cookies };
  }

  it('a challenge alone reaches neither graph, auth session, consent nor private images', async () => {
    const user = await member('isolated@example.test');
    await enroll(h, user.cookies);
    const cookies = jar([], (await emailSignIn(h, 'isolated@example.test')).cookies);
    for (const path of [
      '/v1/stats',
      '/v1/members/00000000-0000-4000-8000-000000000001/avatar',
      '/v1/organisations/00000000-0000-4000-8000-000000000001/logo',
    ])
      expect((await request(path, cookies)).status, path).toBe(401);
    expect(await (await request('/auth/get-session', cookies)).json()).toBeNull();
    expect(await (await request('/auth/context', cookies)).json()).toMatchObject({
      signedIn: false,
    });
    expect((await request('/consent?client_id=test', cookies)).status).toBe(302);
    expect((await request('/consent', cookies, {})).status).toBe(401);
  });

  it('requires enrollment for session access, permits setup, exempts SSO and keys, and records the settings audit', async () => {
    const user = await member('required@example.test');
    const settings = await app.request(`${PUBLIC_URL}/v1/settings`, {
      method: 'PATCH',
      headers: {
        cookie: user.cookies.join('; '),
        origin: PUBLIC_URL,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ requireTwoFactor: true }),
    });
    expect(settings.status).toBe(200);
    const denied = await request('/v1/stats', user.cookies);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ error: { code: 'TWO_FACTOR_REQUIRED' } });
    expect(await (await request('/auth/context', user.cookies)).json()).toMatchObject({
      twoFactorRequired: true,
    });
    for (const [path, body] of [
      ['/auth/oauth/connectors', undefined],
      ['/auth/oauth/connectors/revoke', { clientId: 'unavailable-client' }],
    ] as const) {
      const response = await request(path, user.cookies, body);
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: { code: 'TWO_FACTOR_REQUIRED' } });
    }
    const key = await h.t.db.tenant(workspaceId, (tx) =>
      createApiKey(tx, { name: 'factor-test', scopes: ['read'], createdBy: { type: 'user' } }),
    );
    expect((await request('/v1/stats', [], undefined, key.token)).status).toBe(200);
    const sso = await member('sso-exempt@example.test');
    await h.auth.db
      .update(schema.authSession)
      .set({ authMethod: 'sso', ssoWorkspaceId: workspaceId })
      .where(eq(schema.authSession.userId, sso.userId));
    expect((await request('/v1/stats', sso.cookies)).status).toBe(200);
    expect((await request('/auth/organization/list-members', user.cookies)).status).toBe(403);
    // Every member's agents and addresses, and the button that disconnects them.
    const connectors = await request('/auth/oauth/connectors', user.cookies);
    expect(connectors.status).toBe(403);
    expect(await connectors.json()).toMatchObject({ error: { code: 'TWO_FACTOR_REQUIRED' } });
    const revoke = await request('/auth/oauth/connectors/revoke', user.cookies, {
      clientId: 'any-client',
    });
    expect(revoke.status).toBe(403);
    expect(await revoke.json()).toMatchObject({ error: { code: 'TWO_FACTOR_REQUIRED' } });
    expect((await request('/auth/oauth/connectors', sso.cookies)).status).toBe(200);
    const earlier = jar([], (await emailSignIn(h, 'required@example.test')).cookies);
    const factor = await enroll(h, user.cookies);
    expect((await request('/v1/stats', earlier)).status).toBe(403);
    expect((await request('/v1/stats', factor.cookies)).status).toBe(200);
    expect((await request('/auth/oauth/connectors', factor.cookies)).status).toBe(200);
    const audit = await h.t.db.tenant(workspaceId, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'settings.require_two_factor')),
    );
    expect(audit).toHaveLength(1);
    await h.t.db.tenant(workspaceId, (tx) =>
      tx.update(schema.workspaceSettings).set({ requireTwoFactor: false }),
    );
  });

  it('checks the consent target even when the active workspace makes enrollment optional', async () => {
    const email = 'consent-target@example.test';
    const user = await member(email);
    const target = await h.workspace('Required consent target');
    await h.joinWorkspace(email, target);
    await h.t.db.tenant(target, (tx) =>
      tx
        .insert(schema.workspaceSettings)
        .values({ requireTwoFactor: true })
        .onConflictDoUpdate({
          target: schema.workspaceSettings.workspaceId,
          set: { requireTwoFactor: true },
        }),
    );
    await h.auth.db
      .update(schema.authSession)
      .set({ authMethod: 'sso', ssoWorkspaceId: workspaceId })
      .where(eq(schema.authSession.userId, user.userId));
    expect((await request('/v1/stats', user.cookies)).status).toBe(200);
    expect(
      (await request(`/auth/organization/list-members?organizationId=${target}`, user.cookies))
        .status,
    ).toBe(403);
    const query = new URLSearchParams({
      client_id: 'test',
      scope: 'read',
      resource: `${PUBLIC_URL}/mcp/${target}`,
    }).toString();
    const page = await request(`/consent?${query}`, user.cookies);
    expect(page.status).toBe(302);
    expect(page.headers.get('location')).toContain('/two-factor/setup');
    const session = await resolveSession(h.auth, new Headers({ cookie: user.cookies.join('; ') }));
    expect.assert(session);
    const csrf = h.auth.formCsrf.issue({ sessionId: session.sessionId, payload: query });
    const decision = await app.request(`${PUBLIC_URL}/consent`, {
      method: 'POST',
      headers: {
        cookie: user.cookies.join('; '),
        origin: PUBLIC_URL,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ decision: 'allow', oauth_query: query, csrf }).toString(),
    });
    expect(decision.status).toBe(403);
    expect(await decision.json()).toMatchObject({ error: { code: 'TWO_FACTOR_REQUIRED' } });
  });

  it('only a human owner can reset a workspace member; records an audit and ends sessions', async () => {
    const owner = await member('reset-owner@example.test');
    const target = await member('reset-target@example.test', 'member');
    const factor = await enroll(h, target.cookies);
    await h.auth.db.insert(schema.authPasskey).values({
      id: randomUUID(),
      userId: target.userId,
      publicKey: 'public-fixture',
      credentialID: randomUUID(),
      counter: 0,
      deviceType: 'singleDevice',
      backedUp: false,
    });
    const key = await h.t.db.tenant(workspaceId, (tx) =>
      createApiKey(tx, { name: 'reset-key', scopes: ['admin'], createdBy: { type: 'user' } }),
    );
    const path = '/auth/two-factor/reset';
    expect((await request(path, factor.cookies, { userId: owner.userId })).status).toBe(403);
    expect((await request(path, owner.cookies, { userId: target.userId }, key.token)).status).toBe(
      403,
    );
    expect(
      (await request(path, owner.cookies, { userId: target.userId }, 'agent-token')).status,
    ).toBe(403);
    const ownerSession = await resolveSession(
      h.auth,
      new Headers({ cookie: owner.cookies.join('; ') }),
    );
    expect.assert(ownerSession);
    await h.auth.db
      .update(schema.authSession)
      .set({ createdAt: new Date(Date.now() - 11 * 60_000) })
      .where(eq(schema.authSession.id, ownerSession.sessionId));
    expect((await request(path, owner.cookies, { userId: target.userId })).status).toBe(403);
    owner.cookies = jar([], (await emailSignIn(h, 'reset-owner@example.test')).cookies);
    const shared = await h.workspace('Shared account');
    await h.joinWorkspace('reset-target@example.test', shared);
    expect((await request(path, owner.cookies, { userId: target.userId })).status).toBe(403);
    expect((await request('/v1/stats', factor.cookies)).status).toBe(200);
    await h.joinWorkspace('reset-owner@example.test', shared, 'owner');
    expect((await request(path, owner.cookies, { userId: target.userId })).status).toBe(200);
    expect((await request('/v1/stats', factor.cookies)).status).toBe(401);
    const audit = await h.t.db.tenant(workspaceId, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'workspace_user.two_factor_reset')),
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      actorId: owner.userId,
      subjects: { userId: target.userId },
      after: { passkeysRemoved: 1 },
    });
    expect(
      await h.auth.db
        .select()
        .from(schema.authPasskey)
        .where(eq(schema.authPasskey.userId, target.userId)),
    ).toEqual([]);
  });
});
