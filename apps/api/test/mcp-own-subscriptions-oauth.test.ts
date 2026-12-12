import { randomBytes } from 'node:crypto';
import type { EventsClient } from '@ocmgr/events';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { databaseUrl } from './harness.js';
import { OAuthClient, pkce } from './oauth-client.js';
import { CIMD_ORIGIN, type OAuthHarness, oauthHarness } from './oauth-harness.js';

vi.mock('../../../packages/events/src/mcp-callback.js', async (original) => ({
  ...(await original<typeof import('../../../packages/events/src/mcp-callback.js')>()),
  verifyMcpCallback: vi.fn(async () => {}),
}));

describe.skipIf(databaseUrl() === null)('own subscriptions over real OAuth', () => {
  let h: OAuthHarness;
  beforeAll(async () => {
    h = await oauthHarness({
      eventsClient: () =>
        ({
          upsertMcpDestination: async () => {},
          attempts: async () => ({ attempts: [] }),
        }) as unknown as EventsClient,
    });
  });
  afterAll(async () => {
    await h?.close();
  });
  it('matches the subscribing user and client and exposes expiry with read scope', async () => {
    const redirect = 'http://127.0.0.1:8765/callback';
    const owner = await h.signIn('subscriptions@example.com');
    const other = await h.signIn('other-subscriber@example.com');
    const token = async (name: string, cookies: string[], scope = 'read') => {
      h.publish(`/${name}.json`, {
        client_id: `${CIMD_ORIGIN}/${name}.json`,
        client_name: name,
        redirect_uris: [redirect],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code'],
        response_types: ['code'],
        scope: 'read write admin',
      });
      const client = new OAuthClient(h.resource, redirect);
      client.clientId = `${CIMD_ORIGIN}/${name}.json`;
      client.useCookies(cookies);
      const { server } = await client.discover();
      const proof = pkce();
      const grant = await client.authorize(server, {
        resource: h.resource,
        scope,
        challenge: proof.challenge,
        grantAdmin: scope.includes('admin'),
      });
      const result = await client.token(server, {
        grant_type: 'authorization_code',
        code: grant.url.searchParams.get('code') as string,
        redirect_uri: redirect,
        code_verifier: proof.verifier,
        resource: h.resource,
      });
      expect(result.status).toBe(200);
      return result.body.access_token;
    };
    const own = await token('chatgpt', owner);
    const sameUserOtherClient = await token('other-client', owner, 'read write');
    const otherUser = await token('chatgpt', other);
    const writeOnly = await token('writer', owner, 'write');
    const admin = await token('admin-client', owner, 'read write admin');
    const rpc = async (access: string, method: string, params: unknown) => {
      const response = await fetch(h.resource, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${access}`,
          'mcp-protocol-version': '2026-07-28',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      expect(response.status).toBe(200);
      return (
        (await response.json()) as {
          result: {
            id: string;
            refreshBefore: string;
            structuredContent: { subscriptions: Record<string, unknown>[] };
          };
        }
      ).result;
    };
    const secret = `whsec_${randomBytes(32).toString('base64')}`;
    const subscription = await rpc(own, 'events/subscribe', {
      name: 'activity.created',
      arguments: { purpose: 'Draft a welcome note' },
      delivery: { mode: 'webhook', url: 'https://receiver.example/oauth', secret },
    });
    expect(subscription.id).toMatch(/^sub_/);
    const list = (access: string, args = {}) =>
      rpc(access, 'tools/call', { name: 'list_event_subscriptions', arguments: args });
    const result = (await list(own)).structuredContent;
    expect(result.subscriptions).toHaveLength(1);
    expect(result.subscriptions[0]).toMatchObject({
      id: subscription.id,
      expiresAt: subscription.refreshBefore,
      purpose: 'Draft a welcome note',
    });
    expect(result.subscriptions[0]).not.toHaveProperty('principal');
    for (const access of [sameUserOtherClient, otherUser, writeOnly])
      expect((await list(access)).structuredContent.subscriptions).toEqual([]);
    const all = (await list(admin, { all: true })).structuredContent;
    expect(all.subscriptions[0]?.principal).toMatch(/^user:/);
    expect(JSON.stringify(await list(own, { all: true }))).toContain('FORBIDDEN');
    const otherClientSubscription = await rpc(sameUserOtherClient, 'events/subscribe', {
      name: 'member.created',
      arguments: { purpose: 'Review new members' },
      delivery: { mode: 'webhook', url: 'https://receiver.example/other-client', secret },
    });
    expect(
      (await list(sameUserOtherClient)).structuredContent.subscriptions.map((row) => row.id),
    ).toEqual([otherClientSubscription.id]);
    expect((await list(own)).structuredContent.subscriptions.map((row) => row.id)).toEqual([
      subscription.id,
    ]);
    // OAuth tokens are accepted only at the workspace MCP endpoint.
    const rest = await fetch(`${h.url}/v1/events/subscriptions`, {
      headers: { authorization: `Bearer ${own}` },
    });
    expect(rest.status).toBe(401);
    // A browser member owns their grants across clients; this never widens an OAuth token.
    const memberCookies = await h.signIn('browser-member@example.com', { role: 'member' });
    const memberAccess = await token('member-client', memberCookies);
    const memberSubscription = await rpc(memberAccess, 'events/subscribe', {
      name: 'activity.created',
      arguments: { purpose: 'Review activity' },
      delivery: { mode: 'webhook', url: 'https://receiver.example/member', secret },
    });
    const memberOtherAccess = await token('member-other-client', memberCookies);
    const memberOtherSubscription = await rpc(memberOtherAccess, 'events/subscribe', {
      name: 'member.created',
      arguments: { purpose: 'Review new members' },
      delivery: { mode: 'webhook', url: 'https://receiver.example/member-other', secret },
    });
    for (const [access, id] of [
      [memberAccess, memberSubscription.id],
      [memberOtherAccess, memberOtherSubscription.id],
    ] as const) {
      if (access === undefined) throw new Error('member access token missing');
      expect((await list(access)).structuredContent.subscriptions.map((row) => row.id)).toEqual([
        id,
      ]);
    }
    const browser = await fetch(`${h.url}/v1/events/subscriptions`, {
      headers: { cookie: memberCookies.join('; ') },
    });
    expect(browser.status).toBe(200);
    expect(
      ((await browser.json()) as { subscriptions: { id: string }[] }).subscriptions.map(
        (row) => row.id,
      ),
    ).toEqual([memberSubscription.id, memberOtherSubscription.id]);
    const viewerCookies = await h.signIn('viewer-subscriber@example.com', { role: 'viewer' });
    const viewerAccess = await token('viewer-client', viewerCookies);
    const viewerSubscription = await rpc(viewerAccess, 'events/subscribe', {
      name: 'activity.created',
      arguments: {},
      delivery: { mode: 'webhook', url: 'https://receiver.example/viewer', secret },
    });
    expect(viewerSubscription.id).toMatch(/^sub_/);
    expect((await list(viewerAccess)).structuredContent.subscriptions.map((row) => row.id)).toEqual(
      [viewerSubscription.id],
    );
    const text = JSON.stringify([result, all]);
    for (const value of [
      secret,
      'https://receiver.example/oauth',
      'callbackHash',
      'verificationHash',
    ])
      expect(text).not.toContain(value);
  }, 120_000);
});
