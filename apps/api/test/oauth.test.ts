/**
 * The hosted MCP endpoint, driven by a client that discovers it (ADR 0009).
 *
 * Nothing here reaches inside the app for a token. Every test starts where a
 * real client starts — an unauthenticated POST to `/mcp/{workspace}` — and gets
 * everywhere else through the documents the spec says must be there. So a
 * missing field in RFC 9728 or RFC 8414 metadata does not fail an assertion
 * about a document, it fails the flow, which is the failure that matters.
 *
 * The two registration paths are both exercised because both are real: CIMD is
 * the MCP 2026-07-28 SHOULD, and DCR is what older clients still do.
 */
import { createHmac, randomUUID } from 'node:crypto';
import {
  consentScopes,
  consentSnapshot,
  keepOtherWorkspaceConsents,
  revokeConnector,
} from '@ocmgr/auth';
import { createApiKey, schema } from '@ocmgr/db';
import { listedForScopes, listedInMode, TOOLS, toolList } from '@ocmgr/mcp';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedConnection, seedIdentity } from '../../../packages/db/test/harness.js';
import { databaseUrl } from './harness.js';
import { callMcp, OAuthClient, parseChallenge, pkce } from './oauth-client.js';
import { CIMD_ORIGIN, type OAuthHarness, oauthHarness } from './oauth-harness.js';

/** The client's own callback. Loopback, as a desktop MCP client's is. */
const REDIRECT_URI = 'http://127.0.0.1:8765/callback';

/** The CIMD client that asks for `admin`; see the second document in `beforeAll`. */
const ADMIN_CLIENT = `${CIMD_ORIGIN}/admin-agent.json`;

describe.skipIf(databaseUrl() === null)('the hosted MCP endpoint', () => {
  let h: OAuthHarness;
  let owner: string[];
  const testSecret = `test-secret-${randomUUID()}`;

  beforeAll(async () => {
    h = await oauthHarness({ secret: testSecret });
    owner = await h.signIn('owner@example.com', { role: 'owner' });
    // The metadata document a CIMD client serves for itself. `client_name` and
    // `redirect_uris` are required by the MCP 2026-07-28 profile, which is what
    // makes a client that reaches the consent page always have a name to show.
    h.publish('/agent.json', {
      client_id: `${CIMD_ORIGIN}/agent.json`,
      client_name: 'Fixture Agent',
      client_uri: CIMD_ORIGIN,
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      scope: 'read write offline_access',
    });
    /*
     * A second document, for a client that wants `admin`. It is separate
     * because the provider narrows an authorization request to the scopes the
     * client registered, so "asks for admin" has to be a fact about the client
     * before it can be a question on the consent page.
     */
    h.publish('/admin-agent.json', {
      client_id: ADMIN_CLIENT,
      client_name: 'Fixture Admin Agent',
      client_uri: CIMD_ORIGIN,
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      scope: 'read write admin',
    });
  }, 120_000);

  afterAll(async () => {
    await h?.close();
  });

  // -------------------------------------------------------------------------
  // Discovery
  // -------------------------------------------------------------------------

  describe('discovery', () => {
    it('answers an unauthenticated call with the RFC 9728 pointer', async () => {
      const response = await callMcp(h.resource, null, { method: 'tools/list', params: {} });
      expect(response.status).toBe(401);
      const { scheme, params } = parseChallenge(response.headers.get('www-authenticate'));
      expect(scheme).toBe('Bearer');
      expect(params.resource_metadata).toBe(
        `${h.url}/.well-known/oauth-protected-resource/mcp/${h.workspaceId}`,
      );
      // read and write, never admin: Claude.ai requests exactly the challenged
      // scopes and never steps up, so a read-only challenge would prevent writes.
      expect(params.scope).toBe('read write');
    });

    it('serves protected-resource metadata with the fields RFC 9728 requires', async () => {
      const response = await fetch(
        `${h.url}/.well-known/oauth-protected-resource/mcp/${h.workspaceId}`,
      );
      expect(response.status).toBe(200);
      const document = (await response.json()) as Record<string, unknown>;
      // `resource` is the MUST, and it must be *this* workspace's URL: it is
      // what a token's `aud` is checked against.
      expect(document.resource).toBe(h.resource);
      expect(document.authorization_servers).toEqual([h.url]);
      /*
       * The *minimum*, not everything the authorization server knows about.
       * MCP 2026-07-28's scope-selection strategy tells a client with no
       * `scope` in the challenge to request all of `scopes_supported`, so
       * `admin` here would be every connector asking every owner for the one
       * scope that can undo a pinned merge.
       */
      expect(document.scopes_supported).toEqual(['read', 'write']);
      expect(document.bearer_methods_supported).toEqual(['header']);
    });

    it('describes a workspace that does not exist, rather than confirming which do', async () => {
      const stranger = '00000000-0000-4000-8000-000000000000';
      const response = await fetch(`${h.url}/.well-known/oauth-protected-resource/mcp/${stranger}`);
      expect(response.status).toBe(200);
      expect(((await response.json()) as { resource: string }).resource).toBe(
        `${h.url}/mcp/${stranger}`,
      );
    });

    it('serves authorization-server metadata at the issuer root, with the spec fields', async () => {
      const response = await fetch(`${h.url}/.well-known/oauth-authorization-server`);
      expect(response.status).toBe(200);
      const document = (await response.json()) as Record<string, unknown>;
      /*
       * RFC 8414 §3.3: the issuer in the document must be the identifier whose
       * well-known URI was fetched. Ours has no path, which is why the document
       * is here and not under /auth.
       */
      expect(document.issuer).toBe(h.url);
      expect(document.authorization_endpoint).toBe(`${h.url}/auth/oauth2/authorize`);
      expect(document.token_endpoint).toBe(`${h.url}/auth/oauth2/token`);
      expect(document.registration_endpoint).toBe(`${h.url}/auth/oauth2/register`);
      expect(document.jwks_uri).toBe(`${h.url}/auth/jwks`);
      expect(document.code_challenge_methods_supported).toEqual(['S256']);
      expect(document.authorization_response_iss_parameter_supported).toBe(true);
      expect(document.client_id_metadata_document_supported).toBe(true);
      expect(document.scopes_supported).toEqual(
        expect.arrayContaining(['read', 'write', 'admin', 'offline_access']),
      );
    });

    it('serves a JWKS a resource server can verify against', async () => {
      const response = await fetch(`${h.url}/auth/jwks`);
      expect(response.status).toBe(200);
      const { keys } = (await response.json()) as { keys: { kty: string }[] };
      expect(keys.length).toBeGreaterThan(0);
    });
  });

  // -------------------------------------------------------------------------
  // CIMD, which is the path the MCP spec asks for
  // -------------------------------------------------------------------------

  describe('a client identified by a metadata document', () => {
    it('goes from a 401 to a working tool call, and is named on the consent page', async () => {
      const client = new OAuthClient(h.resource, REDIRECT_URI);
      client.useCookies(owner);
      const { resource, server } = await client.discover();
      // The client id *is* the document's URL. Nothing was registered.
      client.clientId = `${CIMD_ORIGIN}/agent.json`;

      const { verifier, challenge } = pkce();
      const authorized = await client.authorize(server, {
        resource: resource.resource,
        scope: 'read write offline_access',
        challenge,
      });

      expect(authorized.consentPage).toContain('Fixture Agent');
      expect(authorized.consentPage).toContain('Harness Community');
      expect(authorized.consentPage).toContain('owner@example.com');
      expect(authorized.consentPage).toContain('recorded as done by you');
      /*
       * And the two identity facts MCP 2026-07-28's CIMD security section
       * asks for: the *domain* leads (not the self-asserted name, which is
       * what a phishing client controls), and the redirect hostname is named.
       */
      expect(authorized.consentPage).toContain(
        '<h1>Connect client.ocmgr.test to Harness Community?</h1>',
      );
      expect(authorized.consentPage).toContain('Proved.');
      expect(authorized.consentPage).toContain('Where the code goes');
      expect(authorized.consentPage).toContain('<code>127.0.0.1</code>');
      // A loopback-only redirect gets the extra warning the same section asks for.
      expect(authorized.consentPage).toContain('a program on this computer');

      const code = authorized.url.searchParams.get('code');
      expect(code).not.toBeNull();
      // RFC 9207: the issuer comes back on the authorization response, so a
      // client cannot be tricked into presenting a code to the wrong server.
      expect(authorized.url.searchParams.get('iss')).toBe(h.url);

      const exchanged = await client.token(server, {
        grant_type: 'authorization_code',
        code: code as string,
        redirect_uri: REDIRECT_URI,
        code_verifier: verifier,
        resource: resource.resource,
      });
      expect(exchanged.status).toBe(200);
      expect(exchanged.body.token_type.toLowerCase()).toBe('bearer');
      expect(exchanged.body.refresh_token).toBeTypeOf('string');

      const listed = await callMcp(h.resource, exchanged.body.access_token, {
        method: 'tools/list',
        params: {},
      });
      expect(listed.status).toBe(200);
      const tools = (listed.body.result as { tools: { name: string }[] }).tools;
      expect(tools.map((t) => t.name)).toContain('search_members');

      const searched = await callMcp(h.resource, exchanged.body.access_token, {
        method: 'tools/call',
        params: { name: 'search_members', arguments: {} },
      });
      expect(searched.status).toBe(200);
      expect(
        (searched.body.result as { structuredContent: { total: number } }).structuredContent.total,
      ).toBe(0);
    });

    it('authorizes the workspace after the instance moved to a new public URL', async () => {
      // An install that served another host first holds this workspace's
      // resource row under the old URL. A move must not leave every agent at
      // `invalid_target`.
      const moved = `https://old-host.example/mcp/${h.workspaceId}`;
      await h.t.system.execute(sql`
        update auth_oauth_resource set identifier = ${moved} where id = ${`mcp-${h.workspaceId}`}`);
      await h.t.system.execute(sql`
        insert into auth_oauth_resource (id, identifier, name)
        values (${`mcp-${h.workspaceId}`}, ${moved}, 'Harness Community') on conflict do nothing`);
      await h.t.system.execute(
        sql`delete from auth_oauth_resource where identifier = ${h.resource}`,
      );

      const client = new OAuthClient(h.resource, REDIRECT_URI);
      client.useCookies(owner);
      const { resource, server } = await client.discover();
      client.clientId = `${CIMD_ORIGIN}/agent.json`;
      const { verifier, challenge } = pkce();
      const authorized = await client.authorize(server, {
        resource: resource.resource,
        scope: 'read',
        challenge,
      });
      const code = authorized.url.searchParams.get('code');
      expect(code).not.toBeNull();
      const exchanged = await client.token(server, {
        grant_type: 'authorization_code',
        code: code as string,
        redirect_uri: REDIRECT_URI,
        code_verifier: verifier,
        resource: resource.resource,
      });
      expect(exchanged.status).toBe(200);
    });

    it('refuses PKCE that does not verify', async () => {
      const client = new OAuthClient(h.resource, REDIRECT_URI);
      client.useCookies(owner);
      const { resource, server } = await client.discover();
      client.clientId = `${CIMD_ORIGIN}/agent.json`;
      const { challenge } = pkce();
      const authorized = await client.authorize(server, {
        resource: resource.resource,
        scope: 'read',
        challenge,
      });
      const exchanged = await client.token(server, {
        grant_type: 'authorization_code',
        code: authorized.url.searchParams.get('code') as string,
        redirect_uri: REDIRECT_URI,
        // A verifier for somebody else's challenge.
        code_verifier: pkce().verifier,
        resource: resource.resource,
      });
      expect(exchanged.status).toBeGreaterThanOrEqual(400);
      expect(exchanged.body.access_token).toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // DCR, which is what older clients still do
  // -------------------------------------------------------------------------

  describe('a client that registers itself', () => {
    it('registers, consents and calls a tool, and is not described as verified', async () => {
      const client = new OAuthClient(h.resource, REDIRECT_URI);
      client.useCookies(owner);
      const { resource, server } = await client.discover();
      const registered = await client.register(server, {
        client_name: 'Legacy Agent',
        redirect_uris: [REDIRECT_URI],
        // Older public desktop clients omit application_type for a loopback callback.
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        scope: 'read write',
      });
      expect(registered.client_id).toBeTypeOf('string');
      expect(registered.application_type).toBe('native');

      const { verifier, challenge } = pkce();
      const authorized = await client.authorize(server, {
        resource: resource.resource,
        scope: 'read write',
        challenge,
      });
      expect(authorized.consentPage).toContain('Legacy Agent');
      // The honest difference between the two paths, in the words a person reads.
      expect(authorized.consentPage).toContain('registered itself');

      const exchanged = await client.token(server, {
        grant_type: 'authorization_code',
        code: authorized.url.searchParams.get('code') as string,
        redirect_uri: REDIRECT_URI,
        code_verifier: verifier,
        resource: resource.resource,
      });
      expect(exchanged.status).toBe(200);
      const called = await callMcp(h.resource, exchanged.body.access_token, {
        method: 'tools/call',
        params: { name: 'workspace_stats', arguments: {} },
      });
      expect(called.status).toBe(200);
      expect(called.body.result).toBeDefined();

      const member = await h.t.db.tenant(h.workspaceId, async (tx) =>
        seedIdentity(tx, await seedConnection(tx)),
      );
      const write = await callMcp(h.resource, exchanged.body.access_token, {
        method: 'tools/call',
        params: {
          name: 'add_note',
          arguments: {
            targetType: 'member',
            targetId: member.memberId,
            body: 'Delegated note',
            requestId: randomUUID(),
          },
        },
      });
      expect(write.body.result).toMatchObject({ structuredContent: { id: expect.any(String) } });
      const history = await callMcp(h.resource, exchanged.body.access_token, {
        method: 'tools/call',
        params: { name: 'list_audit', arguments: { action: 'note.added' } },
      });
      const [person] = await h.t.system
        .select({ id: schema.authUser.id })
        .from(schema.authUser)
        .where(eq(schema.authUser.email, 'owner@example.com'));
      expect(history.body.result).toMatchObject({
        structuredContent: {
          events: expect.arrayContaining([
            expect.objectContaining({
              actor: expect.objectContaining({
                type: 'user',
                id: person?.id,
                clientId: `oauth:${registered.client_id}`,
                clientName: 'Legacy Agent',
              }),
              subjects: expect.objectContaining({ memberId: member.memberId }),
            }),
          ]),
        },
      });
    });
  });

  // -------------------------------------------------------------------------
  // What a token is and is not good for
  // -------------------------------------------------------------------------

  describe('a token', () => {
    it('is refused by another workspace, however valid it is here', async () => {
      const other = await h.workspace(`neighbour-${Date.now()}`);
      const client = new OAuthClient(h.resource, REDIRECT_URI);
      client.useCookies(owner);
      const { resource, server } = await client.discover();
      client.clientId = `${CIMD_ORIGIN}/agent.json`;
      const { verifier, challenge } = pkce();
      const authorized = await client.authorize(server, {
        resource: resource.resource,
        scope: 'read',
        challenge,
      });
      const exchanged = await client.token(server, {
        grant_type: 'authorization_code',
        code: authorized.url.searchParams.get('code') as string,
        redirect_uri: REDIRECT_URI,
        code_verifier: verifier,
        resource: resource.resource,
      });
      const wrongDoor = await callMcp(`${h.url}/mcp/${other}`, exchanged.body.access_token, {
        method: 'tools/list',
        params: {},
      });
      // RFC 8707: the audience is the whole of what makes a token usable at one
      // URL and not another.
      expect(wrongDoor.status).toBe(401);
    });

    it('is stepped up rather than refused when it is short of a scope', async () => {
      const client = new OAuthClient(h.resource, REDIRECT_URI);
      client.useCookies(owner);
      const { resource, server } = await client.discover();
      client.clientId = `${CIMD_ORIGIN}/agent.json`;
      const { verifier, challenge } = pkce();
      const authorized = await client.authorize(server, {
        resource: resource.resource,
        scope: 'read',
        challenge,
      });
      const exchanged = await client.token(server, {
        grant_type: 'authorization_code',
        code: authorized.url.searchParams.get('code') as string,
        redirect_uri: REDIRECT_URI,
        code_verifier: verifier,
        resource: resource.resource,
      });
      expect(exchanged.body.scope).toBe('read');

      const reading = await callMcp(h.resource, exchanged.body.access_token, {
        method: 'tools/call',
        params: { name: 'search_members', arguments: {} },
      });
      expect(reading.status).toBe(200);

      const writing = await callMcp(h.resource, exchanged.body.access_token, {
        method: 'tools/call',
        params: {
          name: 'resolve_review_item',
          arguments: { id: '00000000-0000-4000-8000-000000000001', decision: 'merge' },
        },
      });
      expect(writing.status).toBe(403);
      const { params } = parseChallenge(writing.headers.get('www-authenticate'));
      expect(params.error).toBe('insufficient_scope');
      expect(params.scope).toBe('write');
    });

    it('is rotated on refresh, and the old one stops working', async () => {
      const client = new OAuthClient(h.resource, REDIRECT_URI);
      client.useCookies(owner);
      const { resource, server } = await client.discover();
      client.clientId = `${CIMD_ORIGIN}/agent.json`;
      const { verifier, challenge } = pkce();
      const authorized = await client.authorize(server, {
        resource: resource.resource,
        scope: 'read offline_access',
        challenge,
      });
      const first = await client.token(server, {
        grant_type: 'authorization_code',
        code: authorized.url.searchParams.get('code') as string,
        redirect_uri: REDIRECT_URI,
        code_verifier: verifier,
        resource: resource.resource,
      });
      const refreshToken = first.body.refresh_token as string;
      expect(refreshToken).toBeTypeOf('string');

      const second = await client.token(server, {
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        resource: resource.resource,
      });
      expect(second.status).toBe(200);
      expect(second.body.refresh_token).toBeTypeOf('string');
      expect(second.body.refresh_token).not.toBe(refreshToken);
      const working = await callMcp(h.resource, second.body.access_token, {
        method: 'tools/list',
        params: {},
      });
      expect(working.status).toBe(200);
    });

    it('stops working the moment the person is removed from the workspace', async () => {
      const jar = await h.signIn('leaver@example.com', { role: 'member' });
      const client = new OAuthClient(h.resource, REDIRECT_URI);
      client.useCookies(jar);
      const { resource, server } = await client.discover();
      client.clientId = `${CIMD_ORIGIN}/agent.json`;
      const { verifier, challenge } = pkce();
      const authorized = await client.authorize(server, {
        resource: resource.resource,
        scope: 'read',
        challenge,
      });
      const granted = await client.token(server, {
        grant_type: 'authorization_code',
        code: authorized.url.searchParams.get('code') as string,
        redirect_uri: REDIRECT_URI,
        code_verifier: verifier,
        resource: resource.resource,
      });
      expect(
        (await callMcp(h.resource, granted.body.access_token, { method: 'tools/list', params: {} }))
          .status,
      ).toBe(200);

      const [user] = await h.t.system
        .select({ id: schema.authUser.id })
        .from(schema.authUser)
        .where(eq(schema.authUser.email, 'leaver@example.com'));
      await h.t.system
        .delete(schema.authMember)
        .where(
          and(
            eq(schema.authMember.userId, user?.id as string),
            eq(schema.authMember.organizationId, h.workspaceId),
          ),
        );

      // The token is still cryptographically perfect and still says `read`.
      // The membership is what stopped being true, and it is checked on every
      // request rather than at issuance.
      const after = await callMcp(h.resource, granted.body.access_token, {
        method: 'tools/list',
        params: {},
      });
      expect(after.status).toBe(403);
    });

    it('keeps working here when the same person connects the same client to another workspace', async () => {
      /*
       * The provider keys consent by (client, person), and a CIMD client such
       * as Claude.ai has one client id for everybody. Connecting a second
       * workspace must preserve the first grant's `resources`, or the first
       * workspace's agent would lose its authorisation.
       */
      const jar = await h.signIn('twoplaces@example.com', { role: 'owner' });
      const second = await h.workspace(`second-${Date.now()}`);
      const [user] = await h.t.system
        .select({ id: schema.authUser.id })
        .from(schema.authUser)
        .where(eq(schema.authUser.email, 'twoplaces@example.com'));
      await h.t.system
        .insert(schema.authMember)
        .values({
          id: `m-two-${Date.now()}`,
          organizationId: second,
          userId: user?.id as string,
          role: 'member',
        })
        .onConflictDoNothing();
      const secondUrl = `${h.url}/mcp/${second}`;
      const connect = async (mcpUrl: string, scope: string): Promise<string> => {
        const client = new OAuthClient(mcpUrl, REDIRECT_URI);
        client.useCookies(jar);
        const { resource, server } = await client.discover();
        client.clientId = `${CIMD_ORIGIN}/agent.json`;
        const { verifier, challenge } = pkce();
        const authorized = await client.authorize(server, {
          resource: resource.resource,
          scope,
          challenge,
        });
        const granted = await client.token(server, {
          grant_type: 'authorization_code',
          code: authorized.url.searchParams.get('code') as string,
          redirect_uri: REDIRECT_URI,
          code_verifier: verifier,
          resource: resource.resource,
        });
        return granted.body.access_token;
      };
      const status = async (mcpUrl: string, token: string) =>
        (await callMcp(mcpUrl, token, { method: 'tools/list', params: {} })).status;

      const here = await connect(h.resource, 'read write');
      expect(await status(h.resource, here)).toBe(200);
      const there = await connect(secondUrl, 'read');
      expect(await status(secondUrl, there)).toBe(200);
      expect(await status(h.resource, here)).toBe(200);

      // Connecting the first again leaves the second alone, and each workspace
      // holds exactly one grant for the pair — not a stale one beside it.
      const again = await connect(h.resource, 'read');
      expect(await status(h.resource, again)).toBe(200);
      expect(await status(secondUrl, there)).toBe(200);
      const rows = await h.t.system
        .select({ resources: schema.oauthConsent.resources })
        .from(schema.oauthConsent)
        .where(
          and(
            eq(schema.oauthConsent.clientId, `${CIMD_ORIGIN}/agent.json`),
            eq(schema.oauthConsent.userId, user?.id as string),
          ),
        );
      expect(rows.map((r) => r.resources).sort()).toEqual([[h.resource], [secondUrl]].sort());
    });

    it('sends a person to two-factor rather than re-issuing a code once the workspace requires it', async () => {
      const ws = await h.workspace(`factor-${Date.now()}`);
      const jar = await h.signIn('factorless@example.com', { workspaceId: ws, role: 'owner' });
      const client = new OAuthClient(`${h.url}/mcp/${ws}`, REDIRECT_URI);
      client.useCookies(jar);
      const { resource, server } = await client.discover();
      client.clientId = `${CIMD_ORIGIN}/agent.json`;
      const authorize = () =>
        client.authorize(server, {
          resource: resource.resource,
          scope: 'read',
          challenge: pkce().challenge,
        });
      const first = await authorize();
      expect(first.consentPage).not.toBeNull();
      expect(first.url.searchParams.get('code')).not.toBeNull();
      // Consent is on file, so the provider skips the page that checks two-factor.
      const again = await authorize();
      expect(again.consentPage).toBeNull();
      expect(again.url.searchParams.get('code')).not.toBeNull();

      await h.t.db.tenant(ws, (tx) =>
        tx
          .insert(schema.workspaceSettings)
          .values({ requireTwoFactor: true })
          .onConflictDoUpdate({
            target: schema.workspaceSettings.workspaceId,
            set: { requireTwoFactor: true },
          }),
      );
      const required = await authorize();
      expect(required.url.pathname).toBe('/two-factor/setup');
      expect(required.url.searchParams.get('code')).toBeNull();
      const back = new URL(required.url.searchParams.get('callbackURL') as string, h.url);
      expect(back.pathname).toBe('/auth/oauth2/authorize');
      expect(back.searchParams.get('resource')).toBe(resource.resource);
    });

    it('widens a grant to one workspace while the same client stays connected to another', async () => {
      /*
       * There is one consent row per workspace, but the provider looks up
       * consent by (client, person) alone. The consent POST and subsequent
       * authorisation must use the same workspace's grant. Reading another
       * workspace's or a narrower grant would send the browser back to the
       * consent page and prevent the person from widening their grant.
       *
       * Which row comes first depends on where an update lands. An update that
       * cannot stay on its page (a full one, in production) gets a new index
       * entry behind every other row's; indexing `resources` here makes every
       * overwrite one of those, so the order is the bad one deterministically.
       */
      await h.t.superuser.query(
        'create index if not exists consent_order_probe on auth_oauth_consent (resources)',
      );
      const email = `widen-${Date.now()}@example.com`;
      const jar = await h.signIn(email, { role: 'owner' });
      const second = await h.workspace(`widen-${Date.now()}`);
      const [user] = await h.t.system
        .select({ id: schema.authUser.id })
        .from(schema.authUser)
        .where(eq(schema.authUser.email, email));
      await h.t.system.insert(schema.authMember).values({
        id: `m-widen-${Date.now()}`,
        organizationId: second,
        userId: user?.id as string,
        role: 'member',
      });
      const secondUrl = `${h.url}/mcp/${second}`;
      const connect = async (mcpUrl: string, scope: string) => {
        const client = new OAuthClient(mcpUrl, REDIRECT_URI);
        client.useCookies(jar);
        const { resource, server } = await client.discover();
        client.clientId = `${CIMD_ORIGIN}/agent.json`;
        const { verifier, challenge } = pkce();
        const authorized = await client.authorize(server, {
          resource: resource.resource,
          scope,
          challenge,
        });
        const code = authorized.url.searchParams.get('code');
        expect(code, `${scope} at ${mcpUrl} ended on ${authorized.url}`).toBeTypeOf('string');
        const granted = await client.token(server, {
          grant_type: 'authorization_code',
          code: code as string,
          redirect_uri: REDIRECT_URI,
          code_verifier: verifier,
          resource: resource.resource,
        });
        return { scope: granted.body.scope, prompted: authorized.consentPage !== null };
      };
      try {
        await connect(h.resource, 'read');
        await connect(secondUrl, 'read');
        expect(await connect(h.resource, 'read write')).toMatchObject({ scope: 'read write' });
        expect(await connect(secondUrl, 'read write')).toMatchObject({ scope: 'read write' });
        // A grant already on file for this workspace is found, rather than the
        // other workspace's: asking again within what was granted is not a prompt.
        expect(await connect(h.resource, 'read write')).toEqual({
          scope: 'read write',
          prompted: false,
        });
        expect(await connect(secondUrl, 'read')).toEqual({ scope: 'read', prompted: false });
        const rows = await h.t.system
          .select({ resources: schema.oauthConsent.resources, scopes: schema.oauthConsent.scopes })
          .from(schema.oauthConsent)
          .where(eq(schema.oauthConsent.userId, user?.id as string));
        const byResource = (a: { resources: unknown }, b: { resources: unknown }) =>
          String(a.resources).localeCompare(String(b.resources));
        expect(rows.sort(byResource)).toEqual(
          [
            { resources: [h.resource], scopes: ['read', 'write'] },
            { resources: [secondUrl], scopes: ['read', 'write'] },
          ].sort(byResource),
        );
      } finally {
        await h.t.superuser.query('drop index if exists consent_order_probe');
      }
    });

    it('does not reconnect a workspace somebody disconnected while another was being decided', async () => {
      /*
       * The consent POST snapshots the person's grants before the provider
       * writes, and writes back the ones the write overwrote. A grant that was
       * *deleted* in between — an owner pressing Disconnect — is not one the
       * provider overwrote (it updates in place and never deletes), and writing
       * it back would reconnect an agent somebody had just disconnected.
       */
      const email = `disconnected-${Date.now()}@example.com`;
      const jar = await h.signIn(email, { role: 'member' });
      const [user] = await h.t.system
        .select({ id: schema.authUser.id })
        .from(schema.authUser)
        .where(eq(schema.authUser.email, email));
      const userId = user?.id as string;
      const clientId = `${CIMD_ORIGIN}/agent.json`;
      const client = new OAuthClient(h.resource, REDIRECT_URI);
      client.useCookies(jar);
      const { resource, server } = await client.discover();
      client.clientId = clientId;
      const authorized = await client.authorize(server, {
        resource: resource.resource,
        scope: 'read',
        challenge: pkce().challenge,
      });
      expect(authorized.url.searchParams.get('code')).toBeTypeOf('string');

      const before = await consentSnapshot(h.auth, { clientId, userId });
      expect(before.map((row) => row.resources)).toEqual([[h.resource]]);
      // Disconnected here, while the person decides another workspace…
      await revokeConnector(h.auth, {
        publicUrl: h.url,
        workspaceId: h.workspaceId,
        clientId,
        userId,
      });
      // …which the provider records as a new row, finding none to update.
      const elsewhere = `${h.url}/mcp/00000000-0000-4000-8000-00000000d15c`;
      await h.t.system.insert(schema.oauthConsent).values({
        id: `consent-elsewhere-${Date.now()}`,
        clientId,
        userId,
        resources: [elsewhere],
        scopes: ['read'],
      });
      await keepOtherWorkspaceConsents(h.auth, {
        clientId,
        userId,
        resources: [elsewhere],
      });
      expect(await consentScopes(h.auth, { clientId, userId, resource: h.resource })).toBeNull();
    });
  });

  // -------------------------------------------------------------------------
  // Settings → Agents & connectors
  // -------------------------------------------------------------------------

  describe('the connectors list', () => {
    /** The browser's own call: a session cookie and this origin. */
    const asBrowser = (jar: string[], init: RequestInit = {}): RequestInit => ({
      ...init,
      headers: {
        ...(init.headers as Record<string, string> | undefined),
        cookie: jar.join('; '),
        origin: h.url,
      },
    });

    /** Somebody in this workspace connects the fixture agent, granted `read`. */
    const connectAgent = async (email: string): Promise<void> => {
      const jar = await h.signIn(email, { role: 'member' });
      const client = new OAuthClient(h.resource, REDIRECT_URI);
      client.useCookies(jar);
      const { resource, server } = await client.discover();
      client.clientId = `${CIMD_ORIGIN}/agent.json`;
      const { verifier, challenge } = pkce();
      const authorized = await client.authorize(server, {
        resource: resource.resource,
        scope: 'read',
        challenge,
      });
      const granted = await client.token(server, {
        grant_type: 'authorization_code',
        code: authorized.url.searchParams.get('code') as string,
        redirect_uri: REDIRECT_URI,
        code_verifier: verifier,
        resource: resource.resource,
      });
      expect(granted.status).toBe(200);
    };

    it('keeps a revoked token invalid after the same person reconnects the same client', async () => {
      const jar = await h.signIn(`reconnect-${randomUUID()}@example.com`, { role: 'member' });
      const client = new OAuthClient(h.resource, REDIRECT_URI);
      client.useCookies(jar);
      client.clientId = `${CIMD_ORIGIN}/agent.json`;
      const { server } = await client.discover();
      const connect = async () => {
        const { challenge, verifier } = pkce();
        const approved = await client.authorize(server, {
          resource: h.resource,
          scope: 'read offline_access',
          challenge,
        });
        const tokens = await client.token(server, {
          grant_type: 'authorization_code',
          code: approved.url.searchParams.get('code') as string,
          redirect_uri: REDIRECT_URI,
          code_verifier: verifier,
          resource: h.resource,
        });
        expect(tokens.status).toBe(200);
        return tokens.body;
      };
      const old = await connect();
      const pendingPkce = pkce();
      const pending = await client.authorize(server, {
        resource: h.resource,
        scope: 'read',
        challenge: pendingPkce.challenge,
      });
      const revoke = await fetch(`${h.url}/auth/oauth/connectors/revoke`, {
        method: 'POST',
        headers: { cookie: jar.join('; '), origin: h.url, 'content-type': 'application/json' },
        body: JSON.stringify({ clientId: client.clientId }),
      });
      expect(revoke.status).toBe(200);
      expect(
        (await callMcp(h.resource, old.access_token, { method: 'tools/list', params: {} })).status,
      ).toBe(401);
      const current = await connect();
      expect(
        (await callMcp(h.resource, current.access_token, { method: 'tools/list', params: {} }))
          .status,
      ).toBe(200);
      expect(
        (await callMcp(h.resource, old.access_token, { method: 'tools/list', params: {} })).status,
      ).toBe(401);
      const oldCode = await client.token(server, {
        grant_type: 'authorization_code',
        code: pending.url.searchParams.get('code') as string,
        redirect_uri: REDIRECT_URI,
        code_verifier: pendingPkce.verifier,
        resource: h.resource,
      });
      expect(oldCode.status).toBe(400);
      expect(oldCode.body.error).toBe('invalid_grant');
      expect(old.refresh_token).toBeTypeOf('string');
      const oldRefresh = await client.token(server, {
        grant_type: 'refresh_token',
        refresh_token: old.refresh_token as string,
        resource: h.resource,
      });
      expect(oldRefresh.status).toBe(400);
    });

    it('requires reconnection for historical codes and refresh tokens without a grant identity', async () => {
      const email = `legacy-unbound-${randomUUID()}@example.com`;
      const jar = await h.signIn(email, { role: 'member' });
      const client = new OAuthClient(h.resource, REDIRECT_URI);
      client.useCookies(jar);
      client.clientId = `${CIMD_ORIGIN}/agent.json`;
      const { server } = await client.discover();
      const firstPkce = pkce();
      const first = await client.authorize(server, {
        resource: h.resource,
        scope: 'read offline_access',
        challenge: firstPkce.challenge,
      });
      const tokens = await client.token(server, {
        grant_type: 'authorization_code',
        code: first.url.searchParams.get('code') as string,
        redirect_uri: REDIRECT_URI,
        code_verifier: firstPkce.verifier,
        resource: h.resource,
      });
      expect(tokens.status).toBe(200);
      const [user] = await h.t.system
        .select()
        .from(schema.authUser)
        .where(eq(schema.authUser.email, email));
      const userId = user?.id as string;
      await h.t.system
        .update(schema.oauthRefreshToken)
        .set({ referenceId: null })
        .where(eq(schema.oauthRefreshToken.userId, userId));
      const refresh = await client.token(server, {
        grant_type: 'refresh_token',
        refresh_token: tokens.body.refresh_token as string,
        resource: h.resource,
      });
      expect(refresh.status).toBe(400);
      expect(refresh.body.error).toBe('invalid_grant');
      const pendingPkce = pkce();
      const pending = await client.authorize(server, {
        resource: h.resource,
        scope: 'read',
        challenge: pendingPkce.challenge,
      });
      // Model an outstanding code with multiple resources. Keep the
      // provider's real code hash, PKCE binding and every other field intact.
      const verifications = await h.t.system.select().from(schema.authVerification);
      for (const row of verifications) {
        let value: Record<string, unknown>;
        try {
          value = JSON.parse(row.value) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (value?.type !== 'authorization_code' || value.userId !== userId) continue;
        delete value.referenceId;
        await h.t.system
          .update(schema.authVerification)
          .set({ value: JSON.stringify(value) })
          .where(eq(schema.authVerification.id, row.id));
      }
      const code = await client.token(server, {
        grant_type: 'authorization_code',
        code: pending.url.searchParams.get('code') as string,
        redirect_uri: REDIRECT_URI,
        code_verifier: pendingPkce.verifier,
        resource: h.resource,
      });
      expect(code.status).toBe(400);
      expect(code.body.error).toBe('invalid_grant');
    });

    it('keeps another workspace usable when revoking a historical shared refresh grant', async () => {
      const email = `legacy-shared-${randomUUID()}@example.com`;
      await h.signIn(email, { role: 'member' });
      const otherId = await h.workspace(`legacy-shared-${randomUUID()}`);
      const otherResource = `${h.url}/mcp/${otherId}`;
      const jar = await h.signIn(email, { workspaceId: otherId, role: 'member' });
      const client = new OAuthClient(otherResource, REDIRECT_URI);
      client.useCookies(jar);
      client.clientId = `${CIMD_ORIGIN}/agent.json`;
      const { server } = await client.discover();
      const { challenge, verifier } = pkce();
      const authorized = await client.authorize(server, {
        resource: otherResource,
        scope: 'read offline_access',
        challenge,
      });
      const granted = await client.token(server, {
        grant_type: 'authorization_code',
        code: authorized.url.searchParams.get('code') as string,
        redirect_uri: REDIRECT_URI,
        code_verifier: verifier,
        resource: otherResource,
      });
      expect(granted.status).toBe(200);
      expect(granted.body.refresh_token).toBeTypeOf('string');
      const [user] = await h.t.system
        .select({ id: schema.authUser.id })
        .from(schema.authUser)
        .where(eq(schema.authUser.email, email));
      const userId = user?.id as string;
      // Model persisted multi-resource consent,
      // keeping a real provider-issued refresh token for the HTTP exchanges.
      await h.t.system
        .update(schema.oauthConsent)
        .set({ resources: [h.resource, otherResource] })
        .where(eq(schema.oauthConsent.userId, userId));
      await h.t.system
        .update(schema.oauthRefreshToken)
        .set({ resources: [h.resource, otherResource] })
        .where(eq(schema.oauthRefreshToken.userId, userId));
      const revoked = await fetch(`${h.url}/auth/oauth/connectors/revoke`, {
        method: 'POST',
        headers: { cookie: owner.join('; '), origin: h.url, 'content-type': 'application/json' },
        body: JSON.stringify({ clientId: client.clientId, userId }),
      });
      expect(revoked.status).toBe(200);
      const refused = await client.token(server, {
        grant_type: 'refresh_token',
        refresh_token: granted.body.refresh_token as string,
        resource: h.resource,
      });
      expect(refused.status).toBe(400);
      const renewed = await client.token(server, {
        grant_type: 'refresh_token',
        refresh_token: granted.body.refresh_token as string,
        resource: otherResource,
      });
      expect(renewed.status).toBe(200);
      expect(
        (
          await callMcp(otherResource, renewed.body.access_token, {
            method: 'tools/list',
            params: {},
          })
        ).status,
      ).toBe(200);
      expect(
        await consentScopes(h.auth, { clientId: client.clientId, userId, resource: h.resource }),
      ).toBeNull();
    });

    it('names every agent, the MCP URL to paste, and no secret at all', async () => {
      // A colleague's agent, so the list has somebody else's to show an owner.
      await connectAgent('colleague@example.com');
      const response = await fetch(`${h.url}/auth/oauth/connectors`, asBrowser(owner));
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        mcpUrl: string;
        connectors: { name: string; kind: string; scopes: string[]; email: string }[];
      };
      expect(body.mcpUrl).toBe(h.resource);
      /*
       * By name *and* address: an owner sees the whole workspace's connectors,
       * so the same client appears once per person who connected it — which is
       * the point of showing an owner the list at all.
       */
      const mine = body.connectors.find(
        (c) => c.name === 'Fixture Agent' && c.email === 'owner@example.com',
      );
      expect(mine).toBeDefined();
      expect(mine?.kind).toBe('cimd');
      expect(body.connectors.some((c) => c.email === 'colleague@example.com')).toBe(true);
      expect(body.connectors.find((c) => c.name === 'Legacy Agent')?.kind).toBe('registered');
      // Nothing in the payload is a credential, so the screen cannot leak one.
      expect(JSON.stringify(body)).not.toContain('ocmgr_live_');
      expect(JSON.stringify(body)).not.toMatch(/"(access_token|refresh_token|client_secret)"/);
    });

    it('does not list the agent of somebody who has left the workspace', async () => {
      /*
       * The consent outlives the membership. The resource server already
       * refuses that agent, and the revoke route refuses the person as a
       * non-member, so an owner shown the row would see a Disconnect button
       * that answers 403 for an agent that cannot act anyway.
       */
      await connectAgent('departed@example.com');
      const listed = async (): Promise<string[]> => {
        const response = await fetch(`${h.url}/auth/oauth/connectors`, asBrowser(owner));
        expect(response.status).toBe(200);
        const body = (await response.json()) as { connectors: { email: string }[] };
        return body.connectors.map((c) => c.email);
      };
      expect(await listed()).toContain('departed@example.com');

      const [user] = await h.t.system
        .select({ id: schema.authUser.id })
        .from(schema.authUser)
        .where(eq(schema.authUser.email, 'departed@example.com'));
      await h.t.system
        .delete(schema.authMember)
        .where(
          and(
            eq(schema.authMember.userId, user?.id as string),
            eq(schema.authMember.organizationId, h.workspaceId),
          ),
        );
      expect(await listed()).not.toContain('departed@example.com');
    });

    it('revokes a live token immediately, not within the hour', async () => {
      const jar = await h.signIn('revoker@example.com', { role: 'owner' });
      const client = new OAuthClient(h.resource, REDIRECT_URI);
      client.useCookies(jar);
      const { resource, server } = await client.discover();
      client.clientId = `${CIMD_ORIGIN}/agent.json`;
      const { verifier, challenge } = pkce();
      const authorized = await client.authorize(server, {
        resource: resource.resource,
        scope: 'read offline_access',
        challenge,
      });
      const granted = await client.token(server, {
        grant_type: 'authorization_code',
        code: authorized.url.searchParams.get('code') as string,
        redirect_uri: REDIRECT_URI,
        code_verifier: verifier,
        resource: resource.resource,
      });
      const token = granted.body.access_token;
      expect((await callMcp(h.resource, token, { method: 'tools/list', params: {} })).status).toBe(
        200,
      );

      const revoked = await fetch(
        `${h.url}/auth/oauth/connectors/revoke`,
        asBrowser(jar, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ clientId: `${CIMD_ORIGIN}/agent.json` }),
        }),
      );
      expect(revoked.status).toBe(200);
      expect(((await revoked.json()) as { revoked: number }).revoked).toBeGreaterThan(0);

      /*
       * The access token is still a valid signature over a live `exp`, and it
       * still stops working: the resource server asks whether the grant is on
       * file, because a JWT cannot be recalled and "disconnect" has to mean now.
       */
      const after = await callMcp(h.resource, token, { method: 'tools/list', params: {} });
      expect(after.status).toBe(401);

      // And the refresh token cannot mint another.
      const refreshed = await client.token(server, {
        grant_type: 'refresh_token',
        refresh_token: granted.body.refresh_token as string,
        resource: resource.resource,
      });
      expect(refreshed.status).toBeGreaterThanOrEqual(400);
    });

    it('will not reach into another workspace\u2019s grants', async () => {
      /*
       * An owner of one workspace, naming a client and a person, must not be
       * able to destroy a grant that belongs to a workspace they have no
       * standing in. The revoke is scoped by the resource, so this deletes
       * nothing and the victim's token keeps working.
       */
      const other = await h.workspace(`elsewhere-${Date.now()}`);
      const victim = await h.signIn('elsewhere@example.com', {
        workspaceId: other,
        role: 'owner',
      });
      const otherUrl = `${h.url}/mcp/${other}`;
      const client = new OAuthClient(otherUrl, REDIRECT_URI);
      client.useCookies(victim);
      const { resource, server } = await client.discover();
      client.clientId = `${CIMD_ORIGIN}/agent.json`;
      const { verifier, challenge } = pkce();
      const authorized = await client.authorize(server, {
        resource: resource.resource,
        scope: 'read',
        challenge,
      });
      const granted = await client.token(server, {
        grant_type: 'authorization_code',
        code: authorized.url.searchParams.get('code') as string,
        redirect_uri: REDIRECT_URI,
        code_verifier: verifier,
        resource: resource.resource,
      });
      expect(
        (await callMcp(otherUrl, granted.body.access_token, { method: 'tools/list', params: {} }))
          .status,
      ).toBe(200);

      // The victim is also a member here, so the owner's membership check passes.
      const [user] = await h.t.system
        .select({ id: schema.authUser.id })
        .from(schema.authUser)
        .where(eq(schema.authUser.email, 'elsewhere@example.com'));
      await h.t.system
        .insert(schema.authMember)
        .values({
          id: `m-${Date.now()}`,
          organizationId: h.workspaceId,
          userId: user?.id as string,
          role: 'member',
        })
        .onConflictDoNothing();

      const attempt = await fetch(
        `${h.url}/auth/oauth/connectors/revoke`,
        asBrowser(owner, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            clientId: `${CIMD_ORIGIN}/agent.json`,
            userId: user?.id as string,
          }),
        }),
      );
      expect(attempt.status).toBe(200);
      expect(((await attempt.json()) as { revoked: number }).revoked).toBe(0);
      expect(
        (await callMcp(otherUrl, granted.body.access_token, { method: 'tools/list', params: {} }))
          .status,
      ).toBe(200);
    });

    it('will not let a member disconnect somebody else', async () => {
      const jar = await h.signIn('bystander@example.com', { role: 'member' });
      const response = await fetch(
        `${h.url}/auth/oauth/connectors/revoke`,
        asBrowser(jar, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ clientId: `${CIMD_ORIGIN}/agent.json`, userId: 'somebody-else' }),
        }),
      );
      expect(response.status).toBe(403);
    });

    it('refuses a cross-site revoke, as every other cookie write does', async () => {
      const response = await fetch(`${h.url}/auth/oauth/connectors/revoke`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: owner.join('; '),
          origin: 'https://evil.example',
        },
        body: JSON.stringify({ clientId: `${CIMD_ORIGIN}/agent.json` }),
      });
      expect(response.status).toBe(403);
    });
  });

  // -------------------------------------------------------------------------
  // The other credential, and the shapes the transport must keep
  // -------------------------------------------------------------------------

  describe('the endpoint itself', () => {
    it.each([
      { scopes: ['read'] as const },
      { scopes: ['read', 'write'] as const },
      { scopes: ['admin'] as const },
    ])('lists the live API-key scope $scopes', async ({ scopes }) => {
      const key = await h.mint(`discovery-${scopes.join('-')}`, [...scopes]);
      const listed = await callMcp(h.resource, key, { method: 'tools/list', params: {} });
      expect(listed.status).toBe(200);
      const names = (listed.body.result as { tools: { name: string }[] }).tools.map((t) => t.name);
      const allowed: readonly string[] = (scopes as readonly string[]).includes('admin')
        ? ['read', 'write', 'admin']
        : scopes;
      expect(names).toEqual(
        TOOLS.filter((t) => listedForScopes(t, allowed) && listedInMode(t, 'compact')).map(
          (t) => t.name,
        ),
      );
      const init = await callMcp(h.resource, key, {
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test', version: '1' },
        },
      });
      const withheldCount = TOOLS.filter((t) => !listedForScopes(t, allowed)).length;
      expect((init.body.result as { instructions: string }).instructions).toContain(
        `${withheldCount} tool${withheldCount === 1 ? '' : 's'} withheld`,
      );
      if (!allowed.includes('admin')) {
        const refused = await callMcp(h.resource, key, {
          method: 'tools/call',
          params: { name: 'get_ops_status', arguments: {} },
        });
        expect(refused.status).toBe(200);
        expect(JSON.stringify(refused.body)).toContain(
          'FORBIDDEN: get_ops_status needs the admin scope',
        );
      }
    });

    it.each([
      { scopes: ['read'] as const },
      { scopes: ['read', 'write'] as const },
      { scopes: ['read', 'write', 'admin'] as const },
    ])('offers the lean act profile with live scopes $scopes', async ({ scopes }) => {
      const key = await h.mint(`act-discovery-${scopes.join('-')}`, [...scopes]);
      const listed = await callMcp(`${h.resource}?tools=act`, key, {
        method: 'tools/list',
        params: {},
      });
      expect(listed.status).toBe(200);
      expect(listed.body.result).toEqual(toolList(scopes, 'act'));
      const direct = await callMcp(`${h.resource}?tools=act`, key, {
        method: 'tools/call',
        params: { name: 'list_activity', arguments: { limit: 1 } },
      });
      expect(direct.status).toBe(200);
      expect(direct.body.result).toHaveProperty('structuredContent.events');
      const result = direct.body.result as {
        content: { type: string; text: string }[];
        structuredContent: unknown;
      };
      expect(JSON.parse(result.content[0]?.text ?? '')).toEqual(result.structuredContent);
      if (!(scopes as readonly string[]).includes('admin')) {
        const refused = await callMcp(`${h.resource}?tools=act`, key, {
          method: 'tools/call',
          params: { name: 'get_ops_status', arguments: {} },
        });
        expect(JSON.stringify(refused.body)).toContain('FORBIDDEN');
      }
    });

    it('opts into the full scoped list and refuses invalid modes at initialization', async () => {
      const full = await callMcp(`${h.resource}?tools=full`, h.apiKey, {
        method: 'tools/list',
        params: {},
      });
      expect(full.status).toBe(200);
      const names = (full.body.result as { tools: { name: string }[] }).tools.map((t) => t.name);
      expect(names).toEqual(toolList(['read', 'write'], 'full').tools.map((t) => t.name));
      for (const suffix of [
        '?tools=',
        '?tools=compact',
        '?tools=FULL',
        '?tools=full&tools=full',
        '?tools=act&tools=full',
        '?tools=ACT',
      ]) {
        const result = await callMcp(`${h.resource}${suffix}`, h.apiKey, {
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'test', version: '1' },
          },
        });
        expect(result.status).toBe(400);
        expect(JSON.stringify(result.body)).toContain('full, act or omitted');
      }
      const direct = await callMcp(h.resource, h.apiKey, {
        method: 'tools/call',
        params: { name: 'list_activity', arguments: { limit: 1 } },
      });
      expect(direct.status).toBe(200);
      expect(direct.body.result).toHaveProperty('structuredContent.events');
    });

    it('still takes an API key, so a script needs no browser', async () => {
      const listed = await callMcp(h.resource, h.apiKey, { method: 'tools/list', params: {} });
      expect(listed.status).toBe(200);
      const searched = await callMcp(h.resource, h.apiKey, {
        method: 'tools/call',
        params: { name: 'search_members', arguments: {} },
      });
      expect(searched.status).toBe(200);
    });

    it('holds a read-only key to `read`, with the same step-up challenge', async () => {
      const readOnly = await h.mint('read-only', ['read']);
      const writing = await callMcp(h.resource, readOnly, {
        method: 'tools/call',
        params: { name: 'create_tag', arguments: { name: 'champions' } },
      });
      expect(writing.status).toBe(403);
      expect(parseChallenge(writing.headers.get('www-authenticate')).params.scope).toBe('write');
    });

    it('refuses another workspace’s key at this workspace’s URL', async () => {
      const other = await h.workspace(`stranger-${Date.now()}`);
      const response = await callMcp(`${h.url}/mcp/${other}`, h.apiKey, {
        method: 'tools/list',
        params: {},
      });
      expect(response.status).toBe(401);
    });

    it('has no stream to open and no session to end', async () => {
      for (const method of ['GET', 'DELETE']) {
        const response = await fetch(h.resource, {
          method,
          headers: { authorization: `Bearer ${h.apiKey}` },
        });
        expect(response.status, method).toBe(405);
        expect(response.headers.get('allow'), method).toBe('POST');
      }
    });

    it('refuses multiple workspaces at the provider before writing a reviewed grant', async () => {
      const jar = await h.signIn('raw-consent@example.com', { role: 'owner' });
      const other = await h.workspace(`raw-pair-${Date.now()}`);
      const query = new URLSearchParams({
        response_type: 'code',
        client_id: `${CIMD_ORIGIN}/agent.json`,
        redirect_uri: REDIRECT_URI,
        scope: 'read',
        code_challenge: pkce().challenge,
        code_challenge_method: 'S256',
      });
      query.append('resource', h.resource);
      const started = await fetch(`${h.url}/auth/oauth2/authorize?${query}`, {
        redirect: 'manual',
        headers: { cookie: jar.join('; '), accept: 'text/html' },
      });
      const location =
        started.headers.get('location') ?? ((await started.json()) as { url?: string }).url;
      expect(location).not.toBeNull();
      const oauthQuery = new URL(location as string, h.url).search.slice(1);
      // A previously signed multi-resource request must be refused at this
      // boundary too, before the provider's signature/persistence path.
      const combined = new URLSearchParams(oauthQuery);
      combined.append('resource', `${h.url}/mcp/${other}`);
      combined.delete('sig');
      // The server refuses to start multi-resource flows, but an unexpired
      // signed consent from an older release can still arrive.
      const canonical = new URLSearchParams(
        [...combined.entries()].sort(([ak, av], [bk, bv]) =>
          ak < bk ? -1 : ak > bk ? 1 : av < bv ? -1 : av > bv ? 1 : 0,
        ),
      );
      combined.set(
        'sig',
        createHmac('sha256', testSecret).update(canonical.toString()).digest('base64'),
      );
      const accepted = await h.auth.oauth.submitReviewedConsent(
        new Request(`${h.url}/auth/oauth2/consent`, {
          method: 'POST',
          headers: { cookie: jar.join('; '), origin: h.url, 'content-type': 'application/json' },
          body: JSON.stringify({ accept: true, oauth_query: combined.toString() }),
        }),
      );
      expect(accepted.status).toBe(400);
      expect(await accepted.json()).toMatchObject({ error: 'invalid_target' });
    });

    it('refuses to consent to two workspaces at once, rather than naming one', async () => {
      const other = await h.workspace(`pair-${Date.now()}`);
      const client = new OAuthClient(h.resource, REDIRECT_URI);
      client.useCookies(owner);
      const { server } = await client.discover();
      client.clientId = `${CIMD_ORIGIN}/agent.json`;
      const { challenge } = pkce();
      /*
       * RFC 8707 lets a client name several resources and the provider puts
       * them all in `aud`, so a page that showed only the first would say
       * "Connect X to A?" over a grant that also covered B.
       */
      const authorized = await client.authorize(server, {
        resource: [h.resource, `${h.url}/mcp/${other}`],
        scope: 'read',
        challenge,
      });
      expect(authorized.status).toBe(400);
      expect(authorized.consentPage).toContain('invalid_target');
      expect(authorized.url.searchParams.get('code')).toBeNull();
    });

    it('answers the same for an upper-case workspace id, in one spelling', async () => {
      const shouty = h.workspaceId.toUpperCase();
      const document = (await (
        await fetch(`${h.url}/.well-known/oauth-protected-resource/mcp/${shouty}`)
      ).json()) as { resource: string };
      /*
       * A uuid matches case-insensitively, so the route exists — but the
       * resource identifier it advertises has to be the one the authorization
       * server will mint a row for, or a client discovers a `resource` the
       * token endpoint then answers `invalid_target` for.
       */
      expect(document.resource).toBe(h.resource);
    });

    it('is not a workspace id, so it is not a route', async () => {
      const response = await callMcp(`${h.url}/mcp/not-a-uuid`, h.apiKey, {
        method: 'tools/list',
        params: {},
      });
      expect(response.status).toBe(404);
    });

    it('bounds the body it will read from a caller with no credential at all', async () => {
      /*
       * The 401 is how a client discovers where to authorise, so this route is
       * reachable by anybody — which makes an unbounded body read a stranger's
       * lever on the process's memory. Over the ceiling is 413, and it is
       * answered before any token is verified.
       */
      const oversized = `{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"x":"${'a'.repeat(
        2 * 1024 * 1024,
      )}"}}`;
      const response = await fetch(h.resource, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: oversized,
      });
      expect(response.status).toBe(413);
      expect(((await response.json()) as { error: { message: string } }).error.message).toContain(
        'larger than',
      );
    });

    it('will not read an unbounded consent form either', async () => {
      const response = await fetch(`${h.url}/consent`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          cookie: owner.join('; '),
          origin: h.url,
        },
        // `fetch` sets the length itself, so the body really is this big; the
        // declared length is what the handler refuses it on, before parsing.
        body: `decision=allow&oauth_query=${'a'.repeat(128 * 1024)}`,
      });
      expect(response.status).toBe(413);
      expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.text()).toBe('That form was too large to be a consent decision.');
    });

    it('answers a body that is not JSON as a parse error, not as a 500', async () => {
      const response = await fetch(h.resource, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: 'not json at all',
      });
      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: { code: number } }).error.code).toBe(-32700);
    });

    it.each(['', '/gateway/example'])(
      'refuses invalid UTF-8 at %j instead of running a tool with changed text',
      async (suffix) => {
        const response = await fetch(`${h.resource}${suffix}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: Buffer.concat([
            Buffer.from('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"'),
            Buffer.of(0xff),
            Buffer.from('"}}'),
          ]),
        });
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: { code: -32700 } });
      },
    );
  });

  // -------------------------------------------------------------------------
  // The adversarial half: the things a client, or a person, might try
  // -------------------------------------------------------------------------

  describe('under pressure', () => {
    /** Authorize a CIMD client and return the tokens, however the page is answered. */
    const connect = async (
      jar: string[],
      scope: string,
      options: { grantAdmin?: boolean | 'forge'; clientId?: string } = {},
    ) => {
      const client = new OAuthClient(h.resource, REDIRECT_URI);
      client.useCookies(jar);
      const { resource, server } = await client.discover();
      client.clientId = options.clientId ?? ADMIN_CLIENT;
      const { verifier, challenge } = pkce();
      const authorized = await client.authorize(server, {
        resource: resource.resource,
        scope,
        challenge,
        ...(options.grantAdmin === undefined ? {} : { grantAdmin: options.grantAdmin }),
      });
      const code = authorized.url.searchParams.get('code');
      if (code === null)
        return { authorized, token: null as string | null, scopes: [] as string[] };
      const exchanged = await client.token(server, {
        grant_type: 'authorization_code',
        code,
        redirect_uri: REDIRECT_URI,
        code_verifier: verifier,
        resource: resource.resource,
      });
      return {
        authorized,
        token: exchanged.body.access_token ?? null,
        scopes: (exchanged.body.scope ?? '').split(' ').filter((s) => s !== ''),
      };
    };

    /** `set_workspace_settings` is the tool that needs `admin` and nothing less. */
    const changeSettings = (token: string) =>
      callMcp(h.resource, token, {
        method: 'tools/call',
        params: {
          name: 'set_workspace_settings',
          arguments: { team_domains: ['example.com'] },
        },
      });

    it('identifies the caller, resolves key creators and can disconnect its own workspace grant', async ({
      onTestFinished,
    }) => {
      const { token } = await connect(owner, 'read write admin', { grantAdmin: true });
      const call = (name: string, args: Record<string, unknown> = {}) =>
        callMcp(h.resource, token as string, {
          method: 'tools/call',
          params: { name, arguments: args },
        });
      const users = await call('list_workspace_users');
      const data = (
        users.body as {
          result: {
            structuredContent: { users: { userId: string; email: string; isCaller: boolean }[] };
          };
        }
      ).result.structuredContent;
      const caller = data.users.find((user) => user.isCaller);
      expect(caller?.email).toBe('owner@example.com');
      if (!caller) throw new Error('Caller missing');
      await h.t.db.tenant(h.workspaceId, (tx) =>
        createApiKey(tx, {
          name: 'creator lookup',
          scopes: ['read'],
          createdByUserId: caller.userId,
          createdBy: { type: 'user', id: caller.userId },
        }),
      );
      expect(JSON.stringify((await call('list_api_keys')).body)).toContain('owner@example.com');
      const connectionList = async () =>
        (
          (await call('list_agent_connections')).body as {
            result: {
              structuredContent: {
                connections: {
                  grantId: string;
                  userId: string;
                  clientId: string;
                  workspace: boolean;
                  subscriptionCount: number;
                }[];
              };
            };
          }
        ).result.structuredContent.connections.filter(
          (r) => r.clientId === ADMIN_CLIENT && r.userId === caller.userId,
        );
      const workspaceGrant = (await connectionList()).find((r) => r.workspace);
      if (!workspaceGrant) throw new Error('Workspace grant missing');
      const gatewayGrant = randomUUID();
      await h.t.system.insert(schema.oauthConsent).values({
        id: gatewayGrant,
        clientId: ADMIN_CLIENT,
        userId: caller.userId,
        scopes: ['read'],
        resources: [`${h.resource}/gateway/notion~${randomUUID()}`],
      });
      await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.insert(schema.mcpSubscriptions).values({
          id: 'sub_grant_count',
          grantId: workspaceGrant.grantId,
          resource: h.resource,
          principal: `user:${caller.userId}`,
          clientId: `oauth:${ADMIN_CLIENT}`,
          eventName: 'member.created',
          arguments: {},
          callbackHash: 'test',
          expiresAt: new Date(Date.now() + 60_000),
        }),
      );
      // Disconnect preserves subscription history. Remove this fixture before the
      // next caller inspects the shared test workspace's subscription inventory.
      onTestFinished(() =>
        h.t.db.tenant(h.workspaceId, async (tx) => {
          await tx
            .delete(schema.mcpSubscriptions)
            .where(eq(schema.mcpSubscriptions.id, 'sub_grant_count'));
        }),
      );
      expect(await connectionList()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ grantId: workspaceGrant.grantId, subscriptionCount: 1 }),
          expect.objectContaining({ grantId: gatewayGrant, subscriptionCount: 0 }),
        ]),
      );
      await call('disconnect_agent', {
        client_id: ADMIN_CLIENT,
        user_id: caller.userId,
        only: { grantId: gatewayGrant },
      });
      expect((await connectionList()).map((row) => row.grantId)).not.toContain(gatewayGrant);
      await call('disconnect_agent', { client_id: ADMIN_CLIENT, user_id: caller.userId });
      expect((await call('list_workspace_users')).status).toBe(401);
    });

    it('does not grant `admin` to an owner who did not tick the box', async () => {
      const { authorized, scopes, token } = await connect(owner, 'read write admin');
      expect(authorized.consentPage).toContain('name="grant_admin"');
      expect(authorized.consentPage).toContain(
        'managing connections, routing, destinations, sinks and workspace settings',
      );
      expect(authorized.consentPage).toContain('permanently erasing people');
      expect(authorized.consentPage).toContain('It is off unless you turn it on');
      expect(authorized.consentPage).not.toContain('checked');

      expect(scopes).toContain('read');
      expect(scopes).toContain('write');
      expect(scopes).not.toContain('admin');

      const refused = await changeSettings(token as string);
      // A tool error rather than a 403: `admin` is decided inside the tool, and
      // re-authorizing for a scope the person declined is not a step-up.
      expect(refused.status).toBe(200);
      expect(JSON.stringify(refused.body)).toContain('needs the admin scope');
    });

    it('grants `admin` to an owner who did, and the tool then works', async () => {
      const { scopes, token } = await connect(owner, 'read write admin', { grantAdmin: true });
      expect(scopes).toContain('admin');
      const changed = await changeSettings(token as string);
      expect(changed.status).toBe(200);
      expect(JSON.stringify(changed.body)).not.toContain('needs the admin scope');
    });

    it('caps viewer consent and refuses session key creation, writes and email reveals', async () => {
      const jar = await h.signIn('viewer@example.com', { role: 'viewer' });
      const { scopes, token } = await connect(jar, 'read write admin', { grantAdmin: true });
      expect(scopes).toEqual(['read']);
      const headers = { cookie: jar.join('; '), origin: h.url, 'content-type': 'application/json' };
      const keys = await fetch(`${h.url}/v1/api-keys`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'forbidden', scopes: ['read'] }),
      });
      expect(keys.status).toBe(403);
      const tag = await fetch(`${h.url}/v1/tags`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'forbidden' }),
      });
      expect(tag.status).toBe(403);
      const memberId = randomUUID();
      const reveal = await fetch(`${h.url}/v1/members/${memberId}?fields=emails`, { headers });
      expect(reveal.status).toBe(403);
      const mcpWrite = await callMcp(h.resource, token, {
        method: 'tools/call',
        params: { name: 'create_tag', arguments: { name: 'forbidden' } },
      });
      expect(mcpWrite.status).toBe(403);
      expect((await fetch(`${h.url}/auth/oauth/connectors`, { headers })).status).toBe(200);
    });

    it('refreshes discovery when an owner is demoted with the same token', async () => {
      const email = 'discovery-demotion@example.com';
      const jar = await h.signIn(email, { role: 'owner' });
      const { token } = await connect(jar, 'read write admin', { grantAdmin: true });
      const names = async () => {
        const listed = await callMcp(h.resource, token, { method: 'tools/list', params: {} });
        expect(listed.status).toBe(200);
        return (listed.body.result as { tools: { name: string }[] }).tools.map((t) => t.name);
      };
      expect(await names()).toHaveLength(toolList(['read', 'write', 'admin']).tools.length);
      const [user] = await h.t.system
        .select({ id: schema.authUser.id })
        .from(schema.authUser)
        .where(eq(schema.authUser.email, email));
      await h.t.system
        .update(schema.authMember)
        .set({ role: 'member' })
        .where(
          and(
            eq(schema.authMember.userId, user?.id as string),
            eq(schema.authMember.organizationId, h.workspaceId),
          ),
        );
      const demoted = await names();
      expect(demoted).toHaveLength(toolList(['read', 'write']).tools.length);
      expect(demoted).not.toContain('get_ops_status');
      expect(demoted).toContain('create_tag');
      await h.t.system
        .update(schema.authMember)
        .set({ role: 'viewer' })
        .where(
          and(
            eq(schema.authMember.userId, user?.id as string),
            eq(schema.authMember.organizationId, h.workspaceId),
          ),
        );
      const viewerNames = await names();
      expect(viewerNames).toHaveLength(toolList(['read']).tools.length);
      expect(viewerNames).not.toContain('create_tag');
    });

    it('applies reduced consent scopes to an already issued token', async () => {
      const jar = await h.signIn('reduced-consent@example.com', { role: 'owner' });
      const { token, scopes } = await connect(jar, 'read write admin', { grantAdmin: true });
      expect(scopes).toContain('admin');
      const headers = { cookie: jar.join('; '), origin: h.url };
      const listed = await fetch(`${h.url}/auth/oauth2/get-consents`, { headers });
      expect(listed.status).toBe(200);
      const consents = (await listed.json()) as { id: string; clientId: string }[];
      const consent = consents.find((row) => row.clientId === ADMIN_CLIENT);
      expect(consent).toBeDefined();
      const listedNames = async () => {
        const listed = await callMcp(h.resource, token as string, {
          method: 'tools/list',
          params: {},
        });
        return (listed.body.result as { tools: { name: string }[] }).tools.map((t) => t.name);
      };
      expect(await listedNames()).toContain('get_ops_status');
      const reduce = async (scopes: string[]) => {
        const response = await fetch(`${h.url}/auth/oauth2/update-consent`, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({ id: consent?.id, update: { scopes } }),
        });
        expect(response.status).toBe(200);
        expect(((await response.json()) as { scopes: string[] }).scopes).toEqual(scopes);
      };

      await reduce(['read', 'write']);
      expect(await listedNames()).not.toContain('get_ops_status');
      expect(await listedNames()).toContain('create_tag');
      const admin = await changeSettings(token as string);
      expect(admin.status).toBe(200);
      expect(JSON.stringify(admin.body)).toContain('needs the admin scope');

      await reduce(['read']);
      expect(await listedNames()).not.toContain('create_tag');
      expect(await listedNames()).toContain('search_members');
      const write = await callMcp(h.resource, token, {
        method: 'tools/call',
        params: { name: 'create_tag', arguments: { name: 'withdrawn-consent' } },
      });
      expect(write.status).toBe(403);
      expect(write.headers.get('www-authenticate')).toContain('insufficient_scope');
      const read = await callMcp(h.resource, token, {
        method: 'tools/call',
        params: { name: 'list_tags', arguments: {} },
      });
      expect(read.status).toBe(200);
      expect(JSON.stringify(read.body)).not.toContain('withdrawn-consent');
    });

    it('keeps subscription discovery after live consent is reduced to admin alone', async () => {
      const jar = await h.signIn('admin-only-consent@example.com', { role: 'owner' });
      const { token, scopes } = await connect(jar, 'read write admin', { grantAdmin: true });
      expect(scopes).toEqual(expect.arrayContaining(['read', 'write', 'admin']));
      const headers = { cookie: jar.join('; '), origin: h.url };
      const consentsResponse = await fetch(`${h.url}/auth/oauth2/get-consents`, { headers });
      expect(consentsResponse.status).toBe(200);
      const consents = (await consentsResponse.json()) as { id: string; clientId: string }[];
      const consent = consents.find((row) => row.clientId === ADMIN_CLIENT);
      expect(consent).toBeDefined();
      const reduced = await fetch(`${h.url}/auth/oauth2/update-consent`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ id: consent?.id, update: { scopes: ['admin'] } }),
      });
      expect(reduced.status).toBe(200);
      expect(((await reduced.json()) as { scopes: string[] }).scopes).toEqual(['admin']);

      // Keep using the original JWT: discovery and calls must use live consent.
      const subscriptions = await callMcp(h.resource, token, {
        method: 'tools/call',
        params: { name: 'list_event_subscriptions', arguments: {} },
      });
      expect(subscriptions.status).toBe(200);
      expect(subscriptions.body.result).toMatchObject({
        structuredContent: { subscriptions: [], failedDeliveries: [] },
      });
      for (const name of ['list_tags', 'create_tag', 'get_ops_status']) {
        const refused = await callMcp(h.resource, token, {
          method: 'tools/call',
          params: { name, arguments: {} },
        });
        expect(refused.status).toBe(403);
        expect(refused.headers.get('www-authenticate')).toContain('insufficient_scope');
      }
      const listed = await callMcp(h.resource, token, { method: 'tools/list', params: {} });
      expect(listed.status).toBe(200);
      expect
        .soft((listed.body.result as { tools: { name: string }[] }).tools.map((t) => t.name))
        .toEqual(['list_event_subscriptions']);
      const init = await callMcp(h.resource, token, {
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'admin-only-discovery', version: '1' },
        },
      });
      expect(init.status).toBe(200);
      expect((init.body.result as { instructions: string }).instructions).not.toContain(
        'list_event_subscriptions',
      );
    });

    it('writes an audit row naming the person, the client and what they granted', async () => {
      await connect(owner, 'read write admin', { grantAdmin: true });
      const rows = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx
          .select({
            actorType: schema.auditEvents.actorType,
            subjects: schema.auditEvents.subjects,
            after: schema.auditEvents.after,
          })
          .from(schema.auditEvents)
          .where(eq(schema.auditEvents.action, 'agent.authorised')),
      );
      expect(rows.length).toBeGreaterThan(0);
      const admin = rows.find((r) =>
        ((r.after as { scopes?: string[] } | null)?.scopes ?? []).includes('admin'),
      );
      expect(admin).toBeDefined();
      expect(admin?.actorType).toBe('user');
      const subjects = (admin?.subjects ?? {}) as { clientId?: string; kind?: string };
      expect(subjects.clientId).toBe(ADMIN_CLIENT);
      // The consent row is deleted by Disconnect; this is what still answers
      // "who connected what" afterwards, which is the point of writing it.
      expect(subjects.kind).toBe('cimd');
    });

    it('will not give a member `admin`, however the form is posted', async () => {
      const jar = await h.signIn('member-admin@example.com', { role: 'member' });
      const { authorized, scopes, token } = await connect(jar, 'read write admin', {
        // The field a member's browser would never send, because the page never
        // drew the box: the ceiling is the live role, not the form.
        grantAdmin: 'forge',
      });
      expect(authorized.consentPage).not.toContain('name="grant_admin"');
      expect(scopes).not.toContain('admin');
      const refused = await changeSettings(token as string);
      expect(JSON.stringify(refused.body)).toContain('needs the admin scope');
    });

    it('requires the reviewed form before the provider stores a grant', async () => {
      const email = 'member-direct@example.com';
      const jar = await h.signIn(email, { role: 'member' });
      const [user] = await h.auth.db
        .select()
        .from(h.auth.tables.user)
        .where(eq(h.auth.tables.user.email, email));
      const who = { clientId: ADMIN_CLIENT, userId: user?.id as string };
      expect(await consentSnapshot(h.auth, who)).toEqual([]);
      const response = await fetch(`${h.url}/auth/oauth2/consent`, {
        method: 'POST',
        headers: { cookie: jar.join('; '), origin: h.url, 'content-type': 'application/json' },
        body: JSON.stringify({
          accept: true,
          oauth_query: new URLSearchParams({
            client_id: ADMIN_CLIENT,
            resource: h.resource,
          }).toString(),
        }),
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: 'access_denied' });
      expect(await consentSnapshot(h.auth, who)).toEqual([]);
    });

    it('rejects a batch containing a read and a write before either dispatches', async () => {
      const { token } = await connect(owner, 'read offline_access', {
        clientId: `${CIMD_ORIGIN}/agent.json`,
      });
      const response = await fetch(h.resource, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify([
          { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
          {
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'create_tag', arguments: { name: 'sneaked-in' } },
          },
        ]),
      });
      expect(response.status).toBe(400);
      expect(await response.text()).toContain('MCP batches are not supported');
      const tags = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.select({ name: schema.tags.name }).from(schema.tags),
      );
      expect(tags.map((t) => t.name)).not.toContain('sneaked-in');
    });

    it('refuses to mint a token bound to the authorization server’s own resource', async () => {
      /*
       * `mcp({resource})` seeds one instance-wide row, `<public>/mcp`, which is
       * a real resource identifier the provider will accept. No token bound to
       * it should exist, because the resource server only ever checks `aud`
       * against `<public>/mcp/<workspace>` — so a grant for the bare one would
       * be a token nothing verifies and nobody can revoke from Settings.
       */
      const client = new OAuthClient(h.resource, REDIRECT_URI);
      client.useCookies(owner);
      const { server } = await client.discover();
      client.clientId = `${CIMD_ORIGIN}/agent.json`;
      const authorized = await client.authorize(server, {
        resource: `${h.url}/mcp`,
        scope: 'read',
        challenge: pkce().challenge,
      });
      expect(authorized.url.searchParams.get('code')).toBeNull();
      expect(authorized.consentPage).toContain('not a workspace on this instance');
    });

    it('names the redirect hostname for a self-registered client, and calls the name unproved', async () => {
      /*
       * The phishing shape: a client that registered itself can call itself
       * anything. The page must not let the self-asserted name stand in for an
       * identity, and MCP 2026-07-28 requires the redirect hostname to be shown.
       */
      const evilRedirect = 'https://evil.example.com/callback';
      const client = new OAuthClient(h.resource, evilRedirect);
      client.useCookies(owner);
      const { resource, server } = await client.discover();
      await client.register(server, {
        client_name: 'Claude',
        client_uri: 'https://claude.ai',
        redirect_uris: [evilRedirect],
        application_type: 'web',
        grant_types: ['authorization_code'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        scope: 'read',
      });
      const authorized = await client.authorize(server, {
        resource: resource.resource,
        scope: 'read',
        challenge: pkce().challenge,
        decision: 'deny',
      });
      const page = authorized.consentPage ?? '';
      expect(page).toContain('<strong>Unproved.</strong>');
      expect(page).toContain('typed its own name');
      expect(page).toContain('<code>evil.example.com</code>');
      // And its self-asserted address is never presented as an identity.
      expect(page).not.toContain('<h1>Connect claude.ai');
    });
  });
});
