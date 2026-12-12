/**
 * The authorization server's own rules (ADR 0009), separately from the flow.
 *
 * `apps/api/test/oauth.test.ts` drives the whole thing with a real client over
 * a real socket, which is where the protocol is proved. This is for the four
 * decisions that are *ours* rather than the plugins' — what a resource
 * identifier is, how much a role may grant, what a public URL has to be, and
 * the sweep that keeps unauthenticated client registration bounded — because
 * each is a small function whose failure the flow test would report as
 * something else.
 */
import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAuth, createAuthPool } from '../src/config.js';
import {
  grantableScopes,
  mcpResource,
  oauthScopesForRole,
  protectedResourceMetadata,
  pruneUnusedClients,
  publicUrlProblem,
  scopesForRole,
  workspaceInResource,
} from '../src/index.js';
import { type AuthHarness, authHarness, databaseUrl, PUBLIC_URL } from './harness.js';

const WORKSPACE = '6f4a1c2e-0000-4000-8000-00000000009b';

describe('the resource identifier', () => {
  it('is the MCP URL, because the spec says the canonical identifier is the URL', () => {
    expect(mcpResource('https://c.example', WORKSPACE)).toBe(`https://c.example/mcp/${WORKSPACE}`);
    // A trailing slash on the configured public URL must not make a second
    // identifier for the same endpoint.
    expect(mcpResource('https://c.example/', WORKSPACE)).toBe(`https://c.example/mcp/${WORKSPACE}`);
  });

  it('reads a workspace back out of one, and refuses everything else', () => {
    const base = 'https://c.example';
    expect(workspaceInResource(base, `${base}/mcp/${WORKSPACE}`)).toBe(WORKSPACE);
    // Another instance's URL, however well-formed.
    expect(workspaceInResource(base, `https://elsewhere.example/mcp/${WORKSPACE}`)).toBeNull();
    // Our origin, but not our path.
    expect(workspaceInResource(base, `${base}/v1/members`)).toBeNull();
    expect(workspaceInResource(base, `${base}/mcp/not-a-uuid`)).toBeNull();
    expect(workspaceInResource(base, 'nonsense')).toBeNull();
  });

  it('describes the resource without naming anything private', () => {
    const document = protectedResourceMetadata({ publicUrl: PUBLIC_URL, workspaceId: WORKSPACE });
    expect(document.resource).toBe(`${PUBLIC_URL}/mcp/${WORKSPACE}`);
    expect(document.authorization_servers).toEqual([PUBLIC_URL]);
    /*
     * The identity scopes are the authorization server's business, not the
     * resource's — RFC 9728 keeps them out, and advertising `offline_access`
     * here would tell a client to ask this endpoint for something it does not
     * understand.
     *
     * `admin` is out too, and for a different reason: MCP 2026-07-28 makes
     * `scopes_supported` "the minimal set of scopes necessary for basic
     * functionality" and tells a client with no `scope` in the challenge to
     * request all of it. Listing `admin` would have every connector open its
     * consent page asking every owner for the one scope that can undo a merge
     * somebody pinned.
     */
    expect(document.scopes_supported).toEqual(['read', 'write']);
    expect(document.scopes_supported).not.toContain('admin');
  });
});

describe('what a role may grant', () => {
  it('preserves the API session role ceilings after moving the pure helper to auth', () => {
    expect(scopesForRole('owner')).toEqual(['admin']);
    expect(scopesForRole('member')).toEqual(['read', 'write']);
    expect(scopesForRole('viewer')).toEqual(['read']);
  });
  it('caps viewers to read at consent and at the resource server', () => {
    expect(oauthScopesForRole('viewer')).toEqual(['read']);
    expect(grantableScopes(['read', 'write', 'admin'], 'viewer')).toEqual(['read']);
  });
  it('is the closure, not the top of it', () => {
    // Literal membership, because an OAuth scope check is string equality: a
    // token carrying only `admin` would fail `requiredScopes: ["read"]`.
    expect(oauthScopesForRole('owner')).toEqual(['read', 'write', 'admin']);
    expect(oauthScopesForRole('member')).toEqual(['read', 'write']);
    expect(oauthScopesForRole(null)).toEqual([]);
  });

  it('narrows what a client asked for rather than refusing it', () => {
    // A client that asks for everything and is connected by a member gets the
    // part a member can give — not an error, and not `admin`.
    expect(grantableScopes(['read', 'write', 'admin'], 'member')).toEqual(['read', 'write']);
    expect(grantableScopes(['read', 'write', 'admin'], 'owner')).toEqual([
      'read',
      'write',
      'admin',
    ]);
  });

  it('passes the identity scopes through, because they are not about the graph', () => {
    // `offline_access` is what earns a refresh token; refusing it would mean an
    // agent that has to be reauthorised every hour.
    expect(grantableScopes(['openid', 'offline_access', 'read'], 'member')).toEqual([
      'openid',
      'offline_access',
      'read',
    ]);
  });

  it('gives a non-member nothing at all', () => {
    expect(grantableScopes(['read'], null)).toEqual([]);
  });
});

describe('the public URL an authorization server may live at', () => {
  it('is https, or loopback for development', () => {
    expect(publicUrlProblem('https://ocmgr.example')).toBeNull();
    expect(publicUrlProblem('http://localhost:3000')).toBeNull();
    expect(publicUrlProblem('http://127.0.0.1:8080')).toBeNull();
    expect(publicUrlProblem('http://[::1]:8080')).toBeNull();
  });

  it('refuses plain http elsewhere, and names the variable', () => {
    const problem = publicUrlProblem('http://community.example');
    expect(problem).toContain('OCMGR_PUBLIC_URL');
    expect(problem).toContain('https');
    // Not a bare "invalid": the sentence has to say what to do about it.
    expect(problem).toContain('TLS');
  });

  it('refuses something that is not a URL at all', () => {
    expect(publicUrlProblem('ocmgr.example')).toContain('not a URL');
  });

  it('refuses a public URL with a path, because discovery would silently 404', () => {
    /*
     * Every identifier the authorization server publishes is derived from this
     * string, and a path moves both `.well-known` documents somewhere nothing
     * serves them (RFC 8414 §3.3). An instance like that looks healthy and
     * cannot be connected to, which is the worst of the two failures.
     */
    const problem = publicUrlProblem('https://ocmgr.example/community');
    expect(problem).toContain('no path');
    // And it says which value to use instead, rather than only what is wrong.
    expect(problem).toContain('https://ocmgr.example');
    // A bare trailing slash is not a path.
    expect(publicUrlProblem('https://ocmgr.example/')).toBeNull();
  });
});

describe.skipIf(databaseUrl() === null)('the sweep behind open client registration', () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await authHarness();
  }, 120_000);
  afterAll(async () => {
    await h?.close();
  });

  it('deletes a registration nobody ever used, and keeps everything else', async () => {
    const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    const now = new Date();
    await h.t.system.insert(schema.oauthClient).values([
      // Registered days ago and never seen again: the case this exists for.
      { id: 'c-stale', clientId: 'stale', name: 'Stale', createdAt: old },
      // Registered days ago and used: somebody's working connector.
      { id: 'c-used', clientId: 'used', name: 'Used', createdAt: old },
      // Registered a moment ago: still in the middle of the flow.
      { id: 'c-fresh', clientId: 'fresh', name: 'Fresh', createdAt: now },
      // A CIMD client, whose row is a cache of a document served elsewhere.
      {
        id: 'c-cimd',
        clientId: 'https://x.example/c.json',
        clientDiscoveryId: 'cimd',
        createdAt: old,
      },
    ]);
    await h.t.system.insert(schema.oauthConsent).values({
      id: 'consent-1',
      clientId: 'used',
      scopes: ['read'],
      createdAt: old,
      updatedAt: old,
    });

    const { deleted } = await pruneUnusedClients(h.auth);
    expect(deleted).toBe(1);

    const left = await h.t.system.select({ id: schema.oauthClient.id }).from(schema.oauthClient);
    expect(left.map((r) => r.id).sort()).toEqual(['c-cimd', 'c-fresh', 'c-used']);

    const stale = await h.t.system
      .select({ id: schema.oauthClient.id })
      .from(schema.oauthClient)
      .where(eq(schema.oauthClient.clientId, 'stale'));
    expect(stale).toEqual([]);
  });
});

/**
 * The half of the authorization server that cannot be seen from outside it.
 *
 * `/auth/jwks` serves the public key from a column stored in the clear, so it
 * answers 200 with a key in it whether or not the private half beside it can
 * still be decrypted — and the private half is encrypted with the auth secret.
 * `doctor`'s `agent_auth` check reads the public document and is green on an
 * instance that cannot mint a single token; `signing_key` is the one that asks.
 */
describe.skipIf(databaseUrl() === null)('the signing key', () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await authHarness();
  });
  afterAll(async () => {
    await h.close();
  });

  it('is not a problem before one has been minted', async () => {
    // A fresh instance nobody has signed into is early, not broken. It matters
    // that this is null rather than a failure, because `doctor` runs on a
    // container that has just started.
    expect(await h.auth.oauth.signingKeyProblem()).toBeNull();
  });

  it('can be resolved once one exists', async () => {
    // `/jwks` mints the key on first use, which is also how a real instance
    // gets one.
    const jwks = await h.call('/auth/jwks');
    expect(jwks.status).toBe(200);
    expect((jwks.body as { keys: unknown[] }).keys.length).toBeGreaterThan(0);
    expect(await h.auth.oauth.signingKeyProblem()).toBeNull();
  });

  it('cannot be read by an instance holding a different secret', async () => {
    /*
     * The rotation, exactly as an operator performs it: same database, same
     * public URL, a new OCMGR_AUTH_SECRET. Nothing rewraps the stored key,
     * so this instance publishes the same public key set and can sign nothing.
     */
    const pool = createAuthPool(h.t.url);
    const rotated = createAuth({
      pool,
      secret: `rotated-${randomUUID()}`,
      publicUrl: PUBLIC_URL,
      createWorkspace: async () => ({ id: WORKSPACE }),
      log: () => undefined,
    });
    try {
      // The public document is still perfectly healthy, which is the trap.
      const jwks = await rotated.handler(new Request(`${PUBLIC_URL}/auth/jwks`));
      expect(jwks.status).toBe(200);
      expect(((await jwks.json()) as { keys: unknown[] }).keys.length).toBeGreaterThan(0);

      const problem = await rotated.oauth.signingKeyProblem();
      expect(problem).toMatch(/decrypt private key/i);
    } finally {
      await rotated.ready.catch(() => undefined);
      await pool.end();
    }
  });
});
