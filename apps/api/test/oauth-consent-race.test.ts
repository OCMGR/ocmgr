import { randomUUID } from 'node:crypto';
import {
  consentScopes,
  consentSnapshot,
  keepOtherWorkspaceConsents,
  revokeConnector,
} from '@ocmgr/auth';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { databaseUrl } from './harness.js';
import { callMcp, OAuthClient, pkce } from './oauth-client.js';
import { CIMD_ORIGIN, type OAuthHarness, oauthHarness } from './oauth-harness.js';

const REDIRECT = 'http://127.0.0.1:8765/callback';
describe.skipIf(databaseUrl() === null)('legacy OAuth consent and revocation', () => {
  let h: OAuthHarness;
  beforeAll(async () => {
    h = await oauthHarness();
    h.publish('/race.json', {
      client_id: `${CIMD_ORIGIN}/race.json`,
      client_name: 'Race probe',
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      scope: 'read write offline_access',
    });
  }, 120000);
  afterAll(async () => {
    await h?.close();
  });
  it('does not restore a revoked resource during another workspace consent', async () => {
    const email = `race-${randomUUID()}@example.com`;
    await h.signIn(email, { role: 'member' });
    const bId = await h.workspace(`b-${randomUUID()}`);
    const b = `${h.url}/mcp/${bId}`;
    const jar = await h.signIn(email, { workspaceId: bId, role: 'member' });
    const client = new OAuthClient(b, REDIRECT);
    client.useCookies(jar);
    client.clientId = `${CIMD_ORIGIN}/race.json`;
    const { server } = await client.discover();
    const first = await client.authorize(server, {
      resource: b,
      scope: 'read',
      challenge: pkce().challenge,
    });
    expect(first.url.searchParams.get('code')).toBeTypeOf('string');
    const [user] = await h.t.system
      .select({ id: schema.authUser.id })
      .from(schema.authUser)
      .where(eq(schema.authUser.email, email));
    if (!user) throw new Error('missing fixture user');
    const userId = user.id;
    await h.t.system
      .update(schema.oauthConsent)
      .set({ resources: [h.resource, b] })
      .where(eq(schema.oauthConsent.userId, userId));
    // The browser begins consent(B), then owner(A) disconnects the legacy shared grant.
    expect(
      (await consentSnapshot(h.auth, { clientId: client.clientId, userId }))[0]?.resources,
    ).toEqual([h.resource, b]);
    await revokeConnector(h.auth, {
      publicUrl: h.url,
      workspaceId: h.workspaceId,
      clientId: client.clientId,
      userId,
    });
    expect(
      await consentScopes(h.auth, { clientId: client.clientId, userId, resource: h.resource }),
    ).toBeNull();
    // Provider's B write leaves the surviving B row; browser's post-processing follows.
    await keepOtherWorkspaceConsents(h.auth, { clientId: client.clientId, userId, resources: [b] });
    expect(
      await consentScopes(h.auth, { clientId: client.clientId, userId, resource: h.resource }),
    ).toBeNull();
    const { challenge, verifier } = pkce();
    const again = await client.authorize(server, {
      resource: h.resource,
      scope: 'read',
      challenge,
    });
    // The helper approves the prompt; that new decision must be required.
    expect(again.consentPage).not.toBeNull();
    const granted = await client.token(server, {
      grant_type: 'authorization_code',
      code: again.url.searchParams.get('code') as string,
      redirect_uri: REDIRECT,
      code_verifier: verifier,
      resource: h.resource,
    });
    expect(granted.status).toBe(200);
    expect(
      (await callMcp(h.resource, granted.body.access_token, { method: 'tools/list', params: {} }))
        .status,
    ).toBe(200);
  });

  it('preserves the other legacy resource when a real consent creates a single-workspace grant', async () => {
    const email = `preserve-${randomUUID()}@example.com`;
    const jar = await h.signIn(email, { role: 'member' });
    const bId = await h.workspace(`preserve-b-${randomUUID()}`);
    const b = `${h.url}/mcp/${bId}`;
    await h.signIn(email, { workspaceId: bId, role: 'member' });
    const client = new OAuthClient(h.resource, REDIRECT);
    client.useCookies(jar);
    client.clientId = `${CIMD_ORIGIN}/race.json`;
    const { server } = await client.discover();
    await client.authorize(server, {
      resource: h.resource,
      scope: 'read',
      challenge: pkce().challenge,
    });
    const [user] = await h.t.system
      .select({ id: schema.authUser.id })
      .from(schema.authUser)
      .where(eq(schema.authUser.email, email));
    if (!user) throw new Error('missing fixture user');
    const [legacy] = await h.t.system
      .update(schema.oauthConsent)
      .set({ resources: [h.resource, b] })
      .where(eq(schema.oauthConsent.userId, user.id))
      .returning({ id: schema.oauthConsent.id });
    const { challenge, verifier } = pkce();
    const consentB = await client.authorize(server, {
      resource: b,
      scope: 'read write',
      challenge,
    });
    expect(consentB.consentPage).not.toBeNull();
    const token = await client.token(server, {
      grant_type: 'authorization_code',
      code: consentB.url.searchParams.get('code') as string,
      redirect_uri: REDIRECT,
      code_verifier: verifier,
      resource: b,
    });
    expect(token.status).toBe(200);
    expect(
      (await callMcp(b, token.body.access_token, { method: 'tools/list', params: {} })).status,
    ).toBe(200);
    const rows = await consentSnapshot(h.auth, { clientId: client.clientId, userId: user.id });
    expect(rows.find((row) => row.id === legacy?.id)).toMatchObject({
      resources: [h.resource],
      scopes: ['read'],
    });
    expect(rows.find((row) => row.resources?.includes(b))).toMatchObject({
      resources: [b],
      scopes: ['read', 'write'],
    });
  });

  // The real page: the browser session, the reviewed consent and its own write.
  describe.each([
    ['this workspace', true],
    ['another workspace', false],
  ] as const)('Allow while the person is removed, with the browser on %s', (_name, here) => {
    it.each(['auth_organization', 'auth_user'] as const)(
      'connects nothing, and both finish (they meet at %s)',
      async (table) => {
        const workspaceId = await h.workspace(`allow-${randomUUID()}`);
        const elsewhere = await h.workspace(`elsewhere-${randomUUID()}`);
        const resource = `${h.url}/mcp/${workspaceId}`;
        const ada = await h.signIn(`ada-${randomUUID()}@example.com`, {
          workspaceId,
          role: 'owner',
        });
        const email = `bo-${randomUUID()}@example.com`;
        await h.signIn(email, { workspaceId: here ? elsewhere : workspaceId, role: 'member' });
        const bo = await h.signIn(email, {
          workspaceId: here ? workspaceId : elsewhere,
          role: 'member',
        });
        const [user] = await h.t.system
          .select({ id: schema.authUser.id })
          .from(schema.authUser)
          .where(eq(schema.authUser.email, email));
        expect.assert(user);
        const activate = await fetch(`${h.url}/auth/organization/set-active`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: h.url, cookie: bo.join('; ') },
          body: JSON.stringify({ organizationId: here ? workspaceId : elsewhere }),
        });
        expect(activate.status).toBe(200);
        const client = new OAuthClient(resource, REDIRECT);
        client.useCookies(bo);
        client.clientId = `${CIMD_ORIGIN}/race.json`;
        const { server } = await client.discover();
        const holder = await h.t.superuser.connect();
        const waiting = (n: number) =>
          vi.waitFor(
            async () => {
              const { rowCount } = await h.t.superuser.query(
                "select 1 from pg_stat_activity where datname=current_database() and wait_event_type='Lock'",
              );
              expect(rowCount).toBe(n);
            },
            { timeout: 10_000, interval: 25 },
          );
        let removed: Promise<Response> | undefined;
        let allowed: ReturnType<OAuthClient['authorize']> | undefined;
        try {
          await holder.query('begin');
          await holder.query(`select 1 from ${table} where id=$1 for update`, [
            table === 'auth_user' ? user.id : workspaceId,
          ]);
          removed = fetch(`${h.url}/auth/organization/remove-member`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: h.url, cookie: ada.join('; ') },
            body: JSON.stringify({ organizationId: workspaceId, memberIdOrEmail: email }),
          });
          await waiting(1);
          allowed = client.authorize(server, {
            resource,
            scope: 'read',
            challenge: pkce().challenge,
          });
          allowed.catch(() => {});
          await waiting(2);
        } finally {
          await holder.query('rollback');
          holder.release();
          await Promise.allSettled([removed, allowed]);
        }
        expect((await removed)?.status).toBe(200);
        const answer = await allowed;
        expect(answer?.url.searchParams.get('code')).toBeNull();
        expect(answer?.status).toBeLessThan(500);
        await h.signIn(email, { workspaceId, role: 'member' });
        expect(
          await consentScopes(h.auth, { clientId: client.clientId, userId: user.id, resource }),
        ).toBeNull();
      },
    );
  });
});
